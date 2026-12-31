const test = require('node:test');
const assert = require('node:assert/strict');
const { createVault, verifyNumber } = require('../server/services/phoneVault');
const ctx = { flow: 'user', appId: 'app', orgId: 'org', userId: 'owner' };
const input = { provider: 'twilio', accountSid: 'AC'+'a'.repeat(32), authToken: 'b'.repeat(32),
  apiKey: 'SK'+'e'.repeat(32), apiSecret: 'f'.repeat(32), from: '+15005550006' };

test('credential verification, encryption, isolation, expiry, disconnect and callback rotation', async () => {
  process.env.TELECORE_PROVIDER_KEY = require('node:crypto').randomBytes(32).toString('hex');
  const rows = new Map();
  const db = {
    findOne: q => rows.get(q._id),
    replaceOne: (q, row) => rows.set(q._id, row),
    deleteOne: q => rows.delete(q._id),
  };
  let checks = 0;
  const vault = createVault(async () => db, c => verifyNumber(c, async url => {
    checks++;
    assert.equal(url.host, 'api.twilio.com');
    return { ok: true, json: async () => ({ incoming_phone_numbers: [{ phone_number: input.from, capabilities: { voice: true } }] }) };
  }));
  await assert.rejects(vault.save(ctx, { ...input, mode: 'tab', from: 'invalid' }));
  for (const mode of ['database', 'tab', 'memory']) {
    const status = await vault.save(ctx, { ...input, mode });
    const c = await vault.resolve(ctx, status.ref);
    assert.equal(c.apiSecret, input.apiSecret);
    for (const secret of Object.values(input).slice(1)) {
      assert.equal(JSON.stringify([status, ...rows.values()]).includes(secret), false);
    }
    for (const name of ['orgId', 'userId', 'appId']) {
      const other = { ...ctx, [name]: 'other' };
      if (status.ref) await assert.rejects(vault.resolve(other, status.ref));
      else assert.equal(await vault.resolve(other), null);
    }
    await vault.bind('one', c, 60);
    await vault.remove(ctx, status.ref);
    assert.equal((await vault.callback('one')).authToken, input.authToken);
    if (status.ref) await assert.rejects(vault.resolve(ctx, status.ref));
    else assert.equal(await vault.resolve(ctx), null);
  }
  assert.equal(checks, 6);
  const { ref } = await vault.save(ctx, { ...input, mode: 'tab' });
  const now = Date.now;
  try {
    Date.now = () => now() + 31 * 60000;
    await assert.rejects(vault.resolve(ctx, ref));
  } finally { Date.now = now; }
  await assert.rejects(verifyNumber(input, async () => ({ ok: false })));
});

test('a saved provider uses its own signed callback, rejects mismatched account and call', async t => {
  const { phoneVault } = require('../server/services/phoneVault');
  const { verifyTwilioWebhook } = require('../server/auth/twilioWebhook');
  const twilio = require('twilio');
  t.mock.method(phoneVault, 'callback', async () => input);
  const store = { async getSession() { return { privateProvider: true, providerCallSid: 'CA1' }; } };
  const req = { query: { sessionId: 'vs_one' }, protocol: 'https', get: () => 'example.org',
    originalUrl: '/api/twilio/voice?sessionId=vs_one', headers: {},
    body: { AccountSid: input.accountSid, CallSid: 'CA1' } };
  const invoke = async token => {
    req.headers['x-twilio-signature'] = twilio.getExpectedTwilioSignature(token, 'https://example.org' + req.originalUrl, req.body);
    return verifyTwilioWebhook(req, { status: code => ({ json: () => code }) }, () => 200, store);
  };
  assert.equal(await invoke(input.authToken), 200);
  assert.equal(await invoke('wrong'), 403);
  req.body.CallSid = 'CA2';
  assert.equal(await invoke(input.authToken), 403);
  req.body.CallSid = 'CA1';
  req.body.AccountSid = 'AC2';
  assert.equal(await invoke(input.authToken), 403);
});

test('provider registry dispatches trusted adapters and rejects unregistered names', async () => {
  const { registry, phoneProviders } = require('../server/services/phoneProviders');
  assert.throws(() => phoneProviders.resolve('unknown'), { code: 'invalid_provider' });
  const adapters = registry([{ id: 'test', dial: async () => 'ok' }], 'test');
  assert.equal(await adapters.resolve().dial(), 'ok');
  const result = await phoneProviders.resolve('twilio').dial({ createOutboundCall: async args => args },
    { publicBase: 'https://example.org', id: 'vs_one', to: input.from });
  assert.equal(result.voiceUrl, 'https://example.org/api/twilio/voice?sessionId=vs_one');
  assert.equal(result.to, input.from);
});

test('saved accounts stay scoped and carrier requests use fixed hosts', async () => {
  const {plivo,exotel,detail}=require('../server/services/carriers');
  const rows=new Map();
  const vault=createVault(async()=>({
    findOne:q=>rows.get(q._id), replaceOne:(q,row)=>rows.set(q._id,row),
    find:q=>({limit:()=>({toArray:()=>[...rows.values()].filter(r=>r.owner===q.owner)})}),
  }),async()=>{});
  for (const adapter of [plivo,exotel]) {
    const status=await vault.save(ctx,{...input,provider:adapter.id,flowId:'12',region:'in',mode:'database',label:adapter.id});
    const credentials=await vault.resolve(ctx,status.ref);
    assert.equal(status.expiresAt,null);
    const result=await adapter.dial(null,{credentials,publicBase:'https://example.org',id:'vs_1',to:input.from,timeLimit:30},async(url,opts)=>{
      assert.equal(new URL(url).hostname,adapter===plivo?'api.plivo.com':'api.in.exotel.com');
      assert.equal(opts.redirect,'error');
      return {ok:true,json:()=>({request_uuid:'p1',Call:{Sid:'e1'}})};
    });
    assert.equal(result.providerCallSid,adapter===plivo?'p1':'e1');
  }
  assert.equal((await vault.accounts(ctx)).length,2);
  assert.deepEqual(await vault.accounts({...ctx,userId:'other'}),[]);
  const record=await detail(input,'CA1',async()=>({ok:true,json:()=>({sid:'CA1',price:'-0.03',price_unit:'USD'})}));
  assert.deepEqual(record.carrierCost,{amount:0.03,currency:'USD'});
});

test('Plivo checks signatures and retains opt-out before hangup', async t => {
  const { phoneVault }=require('../server/services/phoneVault');
  const c={provider:'plivo',authToken:'dummy-test-token'};
  t.mock.method(phoneVault,'callback',async()=>c);
  t.mock.method(phoneVault,'claim',async()=>true);
  const s={carrier:'plivo',providerCallSid:'request',privateProvider:true,carrierLeg:'leg'};
  let handler,output;
  require('../server/routes/carrierHooks')({post:(path,parser,fn)=>{handler=fn;}},{
    sessionStore:{getSession:async()=>s,updateSession:async(id,patch)=>Object.assign(s,patch)},
    conversationEngine:{processTurn:async()=>({reply:'Goodbye',action:'hangup',outcome:'opted_out'})},
  });
  const originalUrl='/api/carriers/plivo/vs_one/turn';
  const headers={'X-Plivo-Signature-V3-Nonce':'123'};
  const req={params:{id:'vs_one',provider:'plivo',step:'turn'},originalUrl,
    body:{Speech:'stop',CallUUID:'leg'},get:name=>headers[name]};
  const res={sendStatus:code=>{output=code;},type:()=>res,send:data=>{output=data;}};
  await handler(req,res);
  assert.equal(output,403);
  const base=require('../server/services/telephonyService').resolvePublicBaseUrl();
  headers['X-Plivo-Signature-V3']=require('node:crypto').createHmac('sha256',c.authToken)
    .update(base+originalUrl+'.CallUUIDlegSpeechstop.123').digest('base64');
  await handler(req,res);
  assert.match(output,/<Hangup/);
  assert.equal(s.outcome,'opted_out');
});
