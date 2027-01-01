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
function fixture(){
  const updates=[];
  let claimed=false;
  return {updates,store:{findByProviderCallSid:async id=>id==='abc'?session:null,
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
  const ws=Object.assign(new EventEmitter(),{readyState:1,send(s){sent.push(JSON.parse(s));},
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
