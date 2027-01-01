const crypto = require('node:crypto');
const failure = (status,code,message) => Object.assign(new Error(message),{status,code});
const validId = value => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
const trimmed = value => typeof value === 'string' ? value.trim() : value;
const invalid = message => { throw failure(400,'invalid_provider',message); };

async function api(c,path,data,request=fetch) {
  const root = {
    exotel: 'https://api.' + (c.region === 'in' ? 'in.' : '') + 'exotel.com/v1/Accounts/',
    plivo: 'https://api.plivo.com/v1/Account/',
    twilio: 'https://api.twilio.com/2010-04-01/Accounts/',
  }[c.provider];
  const headers = {Authorization:'Basic '+Buffer.from((c.apiKey || c.accountSid)+':'+(c.apiSecret || c.authToken)).toString('base64')};
  const opts = {headers,redirect:'error',signal:AbortSignal.timeout(8000)};
  if (data) {
    opts.method='POST';
    if (c.provider==='exotel') opts.body=new URLSearchParams(data);
    else {
      headers['Content-Type']='application/json';
      opts.body=JSON.stringify(data);
    }
  }
  const response=await request(root+c.accountSid+'/'+path,opts);
  if (!response.ok) throw new Error('Carrier rejected request');
  return response.json();
}

function carrier(provider) {
  const ex=provider==='exotel';
  return {
    id:provider, configured:()=>false, binding:c=>c,
    validate({accountSid,authToken,apiKey,from,flowId,region,mode,streamPassword}) {
      if (ex) {
        accountSid=trimmed(accountSid); apiKey=trimmed(apiKey); authToken=trimmed(authToken); flowId=trimmed(flowId);
        if (streamPassword != null && (typeof streamPassword !== 'string' || !/^[a-f0-9]{64}$/.test(streamPassword))) invalid('Generate a new Voicebot connection.');
        if (!validId(accountSid)) invalid('Enter the Exotel Account SID from API Settings, not the dashboard URL.');
        // Basic-auth usernames cannot contain a colon; keys are not URL path segments.
        if (typeof apiKey!=='string' || !/^[!-~]{1,160}$/.test(apiKey) || apiKey.includes(':')) invalid('Enter the API key from the Exotel API credentials row.');
        if (typeof authToken!=='string' || !/^[!-~]{8,160}$/.test(authToken)) invalid('Enter the API token from the same Exotel credentials row.');
        if (!['in','sg'].includes(region)) invalid('Select the region of your Exotel account.');
        if (typeof from === 'string' && /^[+\d\s()-]{1,80}$/.test(from)) from=from.replace(/[\s()-]/g,'');
        if (typeof from!=='string' || !/^\+?\d{7,15}$/.test(from)) invalid('Enter your assigned ExoPhone as a phone number (7–15 digits, optional + country code).');
        if (!validId(flowId)) invalid('Enter only the App Bazaar hosted flow ID, not the full flow URL.');
        if (!['memory','tab','database'].includes(mode)) invalid('Select how long to remember the connection.');
      } else if (!validId(accountSid) || typeof authToken!=='string' || !/^[!-~]{8,160}$/.test(authToken) ||
        !['memory','tab','database'].includes(mode) || typeof from!=='string' ||
        !/^\+[1-9]\d{6,14}$/.test(from)) {
        throw failure(400,'invalid_provider','Check the account, token, caller number and provider settings.');
      }
      return {provider,accountSid,authToken,from,mode,...(ex ? {apiKey,flowId,region,
        ...(streamPassword ? {streamHash:require('../exotelMedia').passwordHash(streamPassword)} : {})} : {})};
    },
    async verify(c,request) {
      try {
        const record=await api(c,ex?'Calls.json?PageSize=1':'',null,request);
        if (ex ? !Array.isArray(record.Calls) : record.auth_id!==c.accountSid) throw Error();
      } catch {
        throw failure(422,'verification_failed','Check provider credentials, region and read permissions.');
      }
    },
    async dial(service,{credentials:c,publicBase,id,to,timeLimit},request) {
      const url=publicBase+'/api/carriers/'+provider+'/'+encodeURIComponent(id);
      const result=ex ? await api(c,'Calls/connect.json',{
        From:to,CallerId:c.from,Url:'https://my.exotel.com/'+c.accountSid+'/exoml/start_voice/'+c.flowId,
        StatusCallback:url+'/end',TimeLimit:String(timeLimit),
      },request) : await api(c,'Call/',{
        from:c.from.slice(1),to:to.slice(1),answer_url:url+'/answer',answer_method:'POST',
        hangup_url:url+'/end',hangup_method:'POST',time_limit:timeLimit,
      },request);
      const providerCallSid=ex ? result.Call?.Sid : result.request_uuid;
      if (!validId(providerCallSid)) throw Error();
      return {providerCallSid,from:c.from,status:'initiated'};
    },
    failureMessage:()=> 'Call unconfirmed. Check provider logs and destination permissions before switching or retrying.',
  };
}

function signed(req,url,token) {
  const nonce=req.get('X-Plivo-Signature-V3-Nonce');
  if (!nonce || !req.body || Object.values(req.body).some(v=>typeof v!=='string')) return false;
  const params=Object.keys(req.body).sort().map(k=>k+req.body[k]).join('');
  const mac=crypto.createHmac('sha256',token).update(url+'.'+params+'.'+nonce).digest();
  return (req.get('X-Plivo-Signature-V3')||'').split(',').some(s=>{
    const supplied=Buffer.from(s,'base64');
    return supplied.length===mac.length && crypto.timingSafeEqual(mac,supplied);
  });
}

async function detail(c,id,request) {
  if (!validId(id)) throw Error();
  const ex=c.provider==='exotel', pl=c.provider==='plivo';
  const raw=await api(c,pl?'Call/'+id+'/':'Calls/'+id+'.json',null,request);
  const row=ex?raw.Call:raw;
  if ((ex?row.Sid:pl?row.call_uuid:row.sid)!==id) throw Error();
  const amount=ex?row.Price:pl?row.total_amount:row.price;
  const currency=ex?row.Currency:pl?row.currency:row.price_unit;
  return {status:row.Status,duration:Number(row.Duration)||0,
    carrierCost: amount!=null && /^-?\d+(\.\d+)?$/.test(String(amount))
      ? {amount:Math.abs(Number(amount)),currency:/^[A-Z]{3}$/.test(currency)?currency:null} : null};
}
module.exports={exotel:carrier('exotel'),plivo:carrier('plivo'),signed,detail,validId};
