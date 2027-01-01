const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { validId } = require('./services/carriers');

function passwordHash(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function preflight(credentials, agent) {
  if (!credentials?.streamHash || credentials.provider !== 'exotel') return;
  if (!agent || (agent.ttsProvider && agent.ttsProvider !== 'google')) {
    throw Error('Exotel Voicebot requires an agent using Google speech.');
  }
  let credentialsJson;
  try { credentialsJson = JSON.parse(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON); } catch {}
  if (!credentialsJson?.client_email || !credentialsJson.private_key) {
    throw Error('Configure Google Cloud speech recognition and synthesis before using Exotel Voicebot.');
  }
}

// Google returns a RIFF container. AgentStream accepts only the raw PCM data.
function pcm(wav) {
  if (!Buffer.isBuffer(wav) || wav.toString('ascii',0,4)!=='RIFF' || wav.toString('ascii',8,12)!=='WAVE') throw Error('Missing WAV');
  let compatible = false;
  for (let i=12; i+8<=wav.length;) {
    const kind = wav.toString('ascii',i,i+4);
    const size = wav.readUInt32LE(i+4);
    i += 8;
    if (i+size>wav.length) break;
    if (kind==='fmt ' && size>=16) {
      compatible = wav.readUInt16LE(i)===1 && wav.readUInt16LE(i+2)===1 &&
        wav.readUInt32LE(i+4)===8000 && wav.readUInt16LE(i+14)===16;
    }
    if (kind==='data' && compatible && size && !(size%2)) return wav.subarray(i,i+size);
    i += size + size%2;
  }
  throw Error('Unsupported audio');
}

async function recognize(audio, language) {
  const [result] = await require('./sttlogic').getSpeechClient().recognize({
    config: {encoding:'LINEAR16', sampleRateHertz:8000, languageCode:language==='hinglish'?'hi-IN':language||'en-IN'},
    audio:{content:audio},
  }, {timeout:10000});
  return (result.results || []).map(r=>r.alternatives?.[0]?.transcript).filter(Boolean).join(' ').slice(0,1500);
}

async function authorize(start, hash, {store, vault}) {
  if (!validId(start?.call_sid) || !validId(start.account_sid) || Number(start.media_format?.sample_rate)!==8000) return;
  const session = await store.findByProviderCallSid(start.call_sid);
  if (session?.carrier!=='exotel' || !session.privateProvider || session.direction!=='outbound' ||
      session.status!=='active' || !session.consentGranted || !session.agentId) return;
  const id = session.voiceSessionId;
  const binding = await vault.callback(id);
  if (binding?.provider!=='exotel' || binding.accountSid!==start.account_sid || !binding.streamHash ||
      !crypto.timingSafeEqual(Buffer.from(binding.streamHash,'hex'),Buffer.from(hash,'hex'))) return;
  if (!await vault.claim(id,'exotel-voicebot')) return;
  return session;
}

function attach(ws, hash, deps) {
  const {store,saas,engine,transcribe=recognize} = deps;
  let playback;
  let session, args, sid, sequence=0, chunk=0, busy=true, starting=false;
  let audio=[], bytes=0, quiet=0, silence, limit, failure=false;
  const abort = new AbortController();
  const open = () => ws.readyState===1 && !abort.signal.aborted;
  const setup = setTimeout(()=>ws.close(1008,'Setup timeout'),10000);
  ws.on('error',()=>ws.terminate());
  ws.once('close',()=>{
    abort.abort();
    playback?.finish(false);
    clearTimeout(setup);
    clearTimeout(silence);
    clearTimeout(limit);
    if (session) store.unregisterSocket(session.voiceSessionId,ws);
    // The authenticated carrier record owns final status, billing and slot release.
  });
  function fail() {
    if (failure || !open()) return;
    failure=true;
    ws.close(1011,'Voice processing unavailable');
    if (session) void store.updateSession(session.voiceSessionId,{outcome:'voice_error',
      failureReason:'Exotel Voicebot audio failed. Check speech services and stream settings.'}).catch(()=>{});
  }
  function listen() {
    audio=[]; bytes=quiet=0;
    busy=false;
    silence=setTimeout(()=>turn(null).catch(fail),9000);
  }
  async function play(result) {
    if (!open()) return;
    const data=pcm(result.tts?.audioBuffer);
    for (let i=0; i<data.length && open(); i+=3200) {
      if (ws.bufferedAmount>128000) throw Error('Slow connection');
      const frame=Buffer.alloc(3200);
      data.copy(frame,0,i,i+3200);
      ws.send(JSON.stringify({event:'media',stream_sid:sid,sequence_number:String(++sequence),
        media:{chunk:String(++chunk),timestamp:String((chunk-1)*200),payload:frame.toString('base64')}}));
      await delay(200);
    }
    if (!open()) return;
    // Sending the last packet does not mean the caller has heard it.
    const played=await new Promise(resolve=>{
      const name='played-'+sequence;
      const timeout=setTimeout(()=>finish(false),10000);
      function finish(ok) {
        clearTimeout(timeout);
        playback=undefined;
        resolve(ok);
      }
      playback={name,finish};
      ws.send(JSON.stringify({event:'mark',stream_sid:sid,mark:{name}}));
    });
    if (!open()) return;
    if (!played) return fail();
    if (result.action==='hangup') {
      await store.updateSession(session.voiceSessionId,{outcome:result.outcome||'completed'});
      ws.close(1000,'Conversation ended');
    } else listen();
  }
  async function turn(buffer) {
    if (!open() || busy) return;
    busy=true;
    clearTimeout(silence);
    const userText=buffer ? await transcribe(buffer,session.language) : '';
    if (!open()) return;
    const current=await store.getSession(session.voiceSessionId);
    if (!current || current.status==='ended') return ws.close();
    if (open()) await play(await engine.processTurn({...args,userText,signal:abort.signal}));
  }
  async function start(msg) {
    session=await authorize(msg.start,hash,deps);
    if (!session) return ws.close(1008,'Unknown call');
    if (!open()) return;
    clearTimeout(setup);
    limit=setTimeout(()=>ws.close(),(session.maxDurationSeconds||600)*1000);
    const id=session.voiceSessionId;
    store.registerSocket(id,ws);
    const ctx={flow:'user',isAdmin:true,appId:session.appId,orgId:session.orgId,userId:session.ownerUserId};
    const snapshots=session.campaignId ? session.metadata : null;
    const agent=snapshots?.agentSnapshot || await saas.getAgent(session.agentId,ctx);
    const template=snapshots?.templateSnapshot || (session.templateId ? await saas.getTemplate(session.templateId,ctx) : null);
    if (!agent || !open()) return fail();
    args={session:{...session,exotelPcm:true},agent,template};
    const current=await store.updateSession(id,{callStatus:'in-progress',carrierLeg:sid});
    if (current?.status==='ended') return ws.close();
    deps.onEvent?.('call.answered',{appId:session.appId,orgId:session.orgId,voiceSessionId:id,campaignId:session.campaignId});
    if (open()) await play(await engine.startSessionGreeting(args));
  }
  ws.on('message',(raw,binary)=>{
    try {
      if (binary || !open()) return ws.close(1003);
      const msg=JSON.parse(raw.toString());
      if (msg.event==='connected' && !starting) return;
      if (msg.event==='start' && !starting && validId(msg.stream_sid)) {
        starting=true;
        sid=msg.stream_sid;
        return void start(msg).catch(fail);
      }
      if (!starting || msg.stream_sid!==sid || msg.event==='start') return ws.close(1008);
      if (msg.event==='stop') return ws.close();
      if (msg.event==='mark' && playback && msg.mark?.name===playback.name) return playback.finish(true);
      if (busy || msg.event!=='media') return;
      const frame=Buffer.from(msg.media.payload,'base64');
      if (!frame.length || frame.length%2 || frame.length>100000) return ws.close(1007);
      // Bound utterances to 15 seconds, end on 600 ms of quiet.
      let sum=0;
      for (let i=0;i<frame.length;i+=2) sum+=frame.readInt16LE(i)**2;
      const voiced=sum/(frame.length/2)>350**2;
      if (!voiced && !bytes) return;
      clearTimeout(silence);
      quiet=voiced ? 0 : quiet+frame.length;
      bytes+=frame.length;
      audio.push(frame);
      if (quiet>=9600 || bytes>=240000) {
        const buffer=Buffer.concat(audio);
        audio=[]; bytes=quiet=0;
        void turn(buffer).catch(fail);
      } else silence=setTimeout(()=>turn(null).catch(fail),9000);
    } catch { ws.close(1007); }
  });
}

function upgradeHandler(deps) {
  const wss=new (require('ws').WebSocketServer)({noServer:true,maxPayload:140000,perMessageDeflate:false});
  return (req,socket,head)=>{
    const basic=/^Basic ([a-zA-Z0-9+/=]+)$/i.exec(req.headers.authorization||'');
    const match=basic && /^teleai:([a-f0-9]{64})$/.exec(Buffer.from(basic[1],'base64').toString());
    if (!match) return socket.destroy();
    const hash=passwordHash(match[1]);
    wss.handleUpgrade(req,socket,head,ws=>attach(ws,hash,deps));
  };
}
module.exports={upgradeHandler,attach,authorize,pcm,passwordHash,preflight};
