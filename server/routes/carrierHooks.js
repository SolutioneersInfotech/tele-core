const { signed, detail, validId } = require('../services/carriers');
const { phoneVault } = require('../services/phoneVault');
const { resolvePublicBaseUrl } = require('../services/telephonyService');
const { createConversationEngine } = require('../engine/conversationEngine');
const xml = text => String(text ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
module.exports = (router,deps) => {
  const {sessionStore:store,saasStore:saas}=deps;
  const multipart=require('express').raw({type:'multipart/form-data',limit:'32kb'});
  router.post('/carriers/:provider/:id/:step',multipart,async(req,res)=>{
    const {provider,id,step}=req.params;
    const deny=()=>res.sendStatus(403);
    try {
      if (!validId(id) || !['plivo','exotel'].includes(provider)) return deny();
      const s=await store.getSession(id);
      if (s?.carrier!==provider || !s.privateProvider || !s.providerCallSid) return deny();
      const c=await (deps.vault || phoneVault).callback(id);
      if (c?.provider!==provider) return deny();
      const base=resolvePublicBaseUrl();
      let callStatus,durationSeconds,carrierCost,carrierLeg,missingStream=false;
      if (provider==='exotel') {
        // Trust the authenticated carrier record only.
        if (step!=='end') return deny();
        const sid=Buffer.isBuffer(req.body)
          ? (await new Response(req.body,{headers:{'Content-Type':req.get('Content-Type')}}).formData()).get('CallSid')
          : req.body?.CallSid;
        if (sid!==s.providerCallSid) return deny();
        const row=await detail(c,s.providerCallSid);
        callStatus=row.status;
        missingStream=Boolean(c.streamHash && !s.carrierLeg && callStatus==='completed');
        durationSeconds=row.duration;
        carrierCost=row.carrierCost;
      } else {
        if (!signed(req,base+req.originalUrl,c.authToken) || (step!=='turn' && req.body.RequestUUID!==s.providerCallSid) || (step==='turn' && !s.carrierLeg) ||
          !validId(req.body.CallUUID) || (s.carrierLeg && s.carrierLeg!==req.body.CallUUID)) return deny();
        carrierLeg=req.body.CallUUID;
        if (step!=='end') {
          if (!['answer','turn'].includes(step) || s.status==='ended') return deny();
          if (!await phoneVault.claim(id,req.get('X-Plivo-Signature-V3-Nonce'))) return deny();
          const engine=deps.conversationEngine || createConversationEngine(deps);
          const agent=s.metadata?.agentSnapshot || (s.agentId ? await saas.getAgent(s.agentId) : null);
          const template=s.metadata?.templateSnapshot || (s.templateId ? await saas.getTemplate(s.templateId) : null);
          const args={session:{...s,remoteSpeech:true},agent,template};
          await store.updateSession(id,{carrierLeg,callStatus:'in-progress'});
          if (step==='answer' && deps.onEvent) {
            deps.onEvent('call.answered',{appId:s.appId,orgId:s.orgId,voiceSessionId:id,campaignId:s.campaignId,toNumber:s.toNumber});
          }
          const turn=step==='answer' ? await engine.startSessionGreeting(args)
            : await engine.processTurn({...args,userText:req.body.Speech || ''});
          if (turn.action==='hangup' && turn.outcome) await store.updateSession(id,{outcome:turn.outcome});
          const lang=xml(s.language || 'en-IN');
          const speak='<Speak language="'+lang+'">'+xml(turn.text ?? turn.reply)+'</Speak>';
          const url=xml(base+'/api/carriers/plivo/'+id+'/turn');
          const output=turn.action==='hangup' ? speak+'<Hangup/>' :
            '<GetInput action="'+url+'" method="POST" inputType="speech" language="'+lang+'">'+speak+'</GetInput><Hangup/>';
          return res.type('text/xml').send('<Response>'+output+'</Response>');
        }
        callStatus=req.body.CallStatus;
        durationSeconds=Number(req.body.Duration)||0;
      }
      if (!['completed','failed','busy','no-answer','canceled'].includes(callStatus)) return res.sendStatus(409);
      const ended=await store.terminateSession(id,{callStatus,durationSeconds,
        outcome:s.outcome || (missingStream ? 'voicebot_not_connected' : callStatus),
        ...(missingStream ? {failureReason:'No authenticated Exotel audio stream. Check the saved Voicebot URL and flow.'} : {}),
        carrierLeg:carrierLeg || s.carrierLeg,carrierCost});
      if (ended?.justEnded) {
        await saas.releaseCallSlot(s.appId,s.orgId,durationSeconds);
        if (deps.campaignWorker) {
          await deps.campaignWorker.handleCallTerminalOutcome({
            voiceSessionId: id,
            callStatus,
            durationSeconds,
            outcome: ended.outcome || callStatus,
            carrierCost: ended.carrierCost || carrierCost || null,
          }).catch(() => {});
        }
        if (deps.intelligenceService) {
          const latestForIntel = await store.getSession(id);
          void deps.intelligenceService.processSessionIntelligence(latestForIntel || ended).catch(() => {});
        }
        if (deps.onEvent) {
          deps.onEvent(callStatus==='completed' ? 'call.completed' : 'call.failed',{
            appId:s.appId,orgId:s.orgId,voiceSessionId:id,campaignId:s.campaignId,callStatus,durationSeconds
          });
          deps.onEvent('transcript.ready',{appId:s.appId,orgId:s.orgId,voiceSessionId:id,campaignId:s.campaignId});
        }
      }
      if (ended?.justEnded && provider==='plivo' && carrierLeg) {
        const row=await detail(c,carrierLeg).catch(()=>null);
        if (row?.carrierCost) await store.updateSession(id,{carrierCost:row.carrierCost});
      }
      res.sendStatus(204);
    } catch { res.sendStatus(503); }
  });
};
