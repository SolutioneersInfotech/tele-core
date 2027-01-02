const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { attach, authorize, pcm, passwordHash, preflight } = require('../server/exotelMedia');
const { exotel, detail } = require('../server/services/carriers');
const streamPassword='f'.repeat(64);
const c=exotel.validate({accountSid:'account',apiKey:'key',authToken:'fake-token',from:'08000000000',
  region:'in',flowId:'123',mode:'database',streamPassword});
const session={voiceSessionId:'vs_1',carrier:'exotel',direction:'outbound',status:'active',
  privateProvider:true,agentId:'agent1',consentGranted:true,appId:'app',orgId:'org'};
const start={account_sid:'account',call_sid:'abc',media_format:{sample_rate:'8000'}};
test('Exotel setup validates individual fields without echoing input and accepts copied formatting',async()=>{
  const input={accountSid:'account',apiKey:'test.key',authToken:'fake-token',from:'08000000000',region:'in',flowId:'123',mode:'memory'};
  const malformed=[['accountSid','https://my.exotel.com/account',/Account SID/],['apiKey','wrong:key',/API key/],['authToken','short',/API token/],['from','not-a-phone',/ExoPhone/],['region','unknown-region',/region/],['flowId','https://my.exotel.com/account/exoml/start_voice/123',/flow ID/],['mode','unknown-mode',/remember/]];
  for(const [field,value,message] of malformed) assert.throws(()=>exotel.validate({...input,[field]:value}),err=>{
    assert.equal(err.code,'invalid_provider');assert.equal(err.status,400);assert.match(err.message,message);
    assert.ok(!err.message.includes(value));return true;
  });
  const copied=exotel.validate({...input,accountSid:' account ',apiKey:' test.key ',authToken:' fake-token ',from:'+91 (80000) 00000',flowId:' 123 '});
  assert.equal(copied.from,'+918000000000');assert.equal(copied.accountSid,input.accountSid);assert.equal(copied.flowId,input.flowId);
  assert.equal(copied.apiKey,input.apiKey);assert.equal(copied.authToken,input.authToken);
  await exotel.verify(copied,async(url,opts)=>{
    assert.equal(url,'https://api.in.exotel.com/v1/Accounts/account/Calls.json?PageSize=1');
    assert.equal(opts.method,undefined);assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Basic '+Buffer.from('test.key:fake-token').toString('base64'));
    return {ok:true,json:async()=>({Calls:[]})};
  });
  await assert.rejects(exotel.verify(copied,async()=>({ok:false})),{code:'verification_failed',status:422});
});
function fixture(){
  const updates=[];
  let claimed=false;
  return {updates,store:{getSession:async()=>session,findByProviderCallSid:async id=>id==='abc'?session:null,
    registerSocket(){},unregisterSocket(){},updateSession:async(id,patch)=>{updates.push(patch);return session;}},
    vault:{callback:async()=>c,claim:async()=>{if(claimed)return false;claimed=true;return true;}}};
}
test('India dial, no stream password in provider request, CDR reconciliation', async()=>{
  assert.equal(c.streamPassword,undefined);
  assert.throws(()=>preflight(c,{ttsProvider:'sarvam'}));
  const result=await exotel.dial(null,{credentials:c,id:'vs_1',publicBase:'https://voice.example',timeLimit:60,to:'+919000000000'},async(url,{body})=>{
    assert.equal(url,'https://api.in.exotel.com/v1/Accounts/account/Calls/connect.json');
    assert.equal(body.get('Url'),'https://my.exotel.com/account/exoml/start_voice/123');
    assert.equal(body.get('StatusCallback'),'https://voice.example/api/carriers/exotel/vs_1/end');
    assert.ok(!body.toString().includes(streamPassword));
    return {ok:true,json:()=>({Call:{Sid:'abc'}})};
  });
  assert.equal(result.providerCallSid,'abc');
  const record=await detail(c,'abc',async()=>({ok:true,json:()=>({Call:{Sid:'abc',Status:'completed',Duration:'20',Price:'1.5',Currency:'INR'}})}));
  assert.equal(record.duration,20);
  assert.equal(record.carrierCost.amount,1.5);
});
test('deny wrong credentials, account, call, media rate and replay',async()=>{
  const deps=fixture();
  for(const diff of [{account_sid:'other'},{call_sid:'other'},{media_format:{sample_rate:16000}}])
    assert.equal(await authorize({...start,...diff},c.streamHash,deps),undefined);
  assert.equal(await authorize(start,passwordHash('incorrect'),deps),undefined);
  assert.equal(await authorize(start,c.streamHash,deps),session);
  assert.equal(await authorize(start,c.streamHash,deps),undefined);
});
function wav(){
  const b=Buffer.alloc(364);
  b.write('RIFF');b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);
  b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(320,40);
  return b;
}
test('authorized greeting, speech, reply and hangup without carrier traffic',{timeout:3500},async()=>{
  assert.throws(()=>pcm(Buffer.alloc(12)));
  const deps=fixture(), sent=[], turns=[];
  const ws=Object.assign(new EventEmitter(),{readyState:1,send(s){
    const msg=JSON.parse(s);
    if(msg.event==='mark'){
      assert.equal(this.readyState,1);
      setImmediate(()=>this.emit('message',s,false));
    } else sent.push(msg);
  },
    close(code){this.readyState=3;this.emit('close',code);}});
  const tts={audioBuffer:wav()};
  attach(ws,c.streamHash,{...deps,saas:{getAgent:async()=>({ttsProvider:'google'})},
    transcribe:async()=> 'bye',engine:{startSessionGreeting:async()=>({tts}),
      processTurn:async({userText})=>{turns.push(userText);return {tts,action:'hangup',outcome:'user_ended'};}}});
  const send=msg=>ws.emit('message',JSON.stringify({...msg,stream_sid:'s'}),false);
  const closed=once(ws,'close');
  send({event:'start',start});
  await new Promise(resolve=>setTimeout(resolve,300));
  for(const b of [Buffer.alloc(3200,22),Buffer.alloc(9600)])send({event:'media',media:{payload:b.toString('base64')}});
  assert.deepEqual(await closed,[1000]);
  assert.deepEqual(turns,['bye']);
  assert.equal(sent.length,2);
  assert.equal(Buffer.from(sent[0].media.payload,'base64').length,3200);
  assert.deepEqual(deps.updates.at(-1),{outcome:'user_ended'});
});

test('HTTP upgrade delivers only authenticated audio and rejects a second stream',{timeout:5000},async t=>{
  const WebSocket=require('ws');
  const server=require('node:http').createServer();
  const deps=fixture();
  const {upgradeHandler}=require('../server/exotelMedia');
  const upgrade=upgradeHandler({...deps,saas:{getAgent:async()=>({ttsProvider:'google'})},
    engine:{startSessionGreeting:async()=>({tts:{audioBuffer:wav()}})}});
  server.on('upgrade',upgrade);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url='ws://127.0.0.1:'+server.address().port+'/exotel/voicebot';
  const noAuth=new WebSocket(url);
  await once(noAuth,'error');
  async function connect(){
    const socket=new WebSocket(url,{headers:{Authorization:'Basic '+Buffer.from('teleai:'+streamPassword).toString('base64')}});
    t.after(()=>socket.terminate());
    await once(socket,'open');
    socket.send(JSON.stringify({event:'connected'}));
    socket.send(JSON.stringify({event:'start',start,stream_sid:'test_stream'}));
    return socket;
  }
  const first=await connect();
  const [raw]=await once(first,'message');
  assert.equal(JSON.parse(raw.toString()).stream_sid,'test_stream');
  const second=await connect();
  assert.equal((await once(second,'close'))[0],1008);
  first.send(JSON.stringify({event:'stop',stream_sid:'test_stream'}));
  await once(first,'close');
});

test('Singapore dialing gives actionable redacted errors without redialing',async()=>{
  const secret='PRIVATE-1234567890';
  for (const [status,message,expected] of [
    [400,'Invalid CallerId',/ExoPhone/],[403,'trial account',/KYC/],
    [400,'invalid flow',/App Bazaar/],[401,'',/API key/],[429,'',/limit/],
    [500,'',/duplicate/],[408,'',/duplicate/],[200,'',/call ID/],
    [0,'',/timed out/],[400,'bad data',/HTTP 400, code 12345/]
  ]) {
    let calls=0;
    await assert.rejects(exotel.dial(null,{credentials:{...c,region:'sg'},id:'vs_1',
      publicBase:'https://voice.example',timeLimit:60,to:'+919000000000'},async(url,opts)=>{
      calls++;
      assert.equal(url,'https://api.exotel.com/v1/Accounts/account/Calls/connect.json');
      assert.equal(opts.body.get('From'),'+919000000000');
      assert.equal(opts.body.get('CallerId'),c.from);
      if (!status) throw new DOMException(secret,'TimeoutError');
      return Response.json({RestException:{Code:12345,Message:message+' '+secret}},{status});
    }),err=>{
      assert.equal(err.ambiguous,[0,200,408,500].includes(status));
      const text=exotel.failureMessage(err);
      assert.match(text,expected);
      assert.ok(!text.includes(secret));
      return true;
    });
    assert.equal(calls,1);
  }
  assert.ok(!exotel.failureMessage(new Error(secret)).includes(secret));
});
