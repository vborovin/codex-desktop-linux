"use strict";
const {fail,hash,record}=require("../chatgpt-local-history/archive-model.js");
const events=require("./workspace-events.js");
const LIMITS=Object.freeze({threads:128,intents:4096,bytes:3*1024*1024,maxChain:5,minIntervalMs:30000,hourly:10,maxDurationMs:86400000,eventAgeMs:60000});
const exact=(v,k)=>record(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const key=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const bounded=(v,a,b)=>num(v)&&v>=a&&v<=b;
const copy=v=>JSON.parse(JSON.stringify(v));
const initial=()=>({paused:true,revision:0,clock:0,configs:[],runs:[],intents:[]});
const state=s=>Object.hasOwn(s,"automation")?s.automation:initial();
const defaultConfig=()=>({enabled:false,maxChain:5,intervalMs:30000,hourly:10,durationMs:3600000});
function configValid(c){return exact(c,["enabled","maxChain","intervalMs","hourly","durationMs"])&&typeof c.enabled==="boolean"&&
 bounded(c.maxChain,1,5)&&bounded(c.intervalMs,30000,3600000)&&bounded(c.hourly,1,10)&&bounded(c.durationMs,60000,LIMITS.maxDurationMs);}
const unresolved=i=>["reserved","unknown"].includes(i.state);
function validate(s,ix){
 const a=state(s);
 if(!exact(a,["paused","revision","clock","configs","runs","intents"])||typeof a.paused!=="boolean"||!num(a.revision)||!num(a.clock)||
 !Array.isArray(a.configs)||a.configs.length>LIMITS.threads||!Array.isArray(a.runs)||a.runs.length>LIMITS.threads||
 !Array.isArray(a.intents)||a.intents.length>LIMITS.intents||Buffer.byteLength(JSON.stringify(a))>LIMITS.bytes)fail("INVALID_AUTO_STATE");
 const cs=new Set(),rs=new Set(),ids=new Set(),pending=new Set();
 for(const c of a.configs){if(!exact(c,["threadId","config"])||!ix.threads.has(c.threadId)||cs.has(c.threadId)||!configValid(c.config))fail("INVALID_AUTO_STATE");cs.add(c.threadId);}
 for(const r of a.runs){if(!exact(r,["threadId","session","id","epoch","ref","threadRevision","policyDigest","configDigest","after","cursor","startedAt","expiresAt","count","state","reason"])||
 !cs.has(r.threadId)||rs.has(r.threadId)||!key(r.session)||!key(r.id)||!key(r.epoch)||!ix.threads.get(r.threadId)?.generations.includes(r.ref)||
 !num(r.threadRevision)||!hex(r.policyDigest)||!hex(r.configDigest)||!num(r.after)||!num(r.cursor)||r.cursor<r.after||
 !num(r.startedAt)||!num(r.expiresAt)||r.expiresAt<=r.startedAt||r.expiresAt-r.startedAt>LIMITS.maxDurationMs||!bounded(r.count,0,5)||
 !["armed","stopped"].includes(r.state)||!(r.reason===null||key(r.reason))||(r.state==="armed")!==(r.reason===null))fail("INVALID_AUTO_STATE");rs.add(r.threadId);}
 let last=0;
 for(const i of a.intents){if(!exact(i,["id","threadId","runId","session","answerKey","sourceSeq","busSeq","ref","conversationRevision","threadRevision","policyDigest","templateDigest","at","state","finishedAt"])||
 !hex(i.id)||ids.has(i.id)||!ix.threads.get(i.threadId)?.generations.includes(i.ref)||!key(i.runId)||!key(i.session)||!hex(i.answerKey)||
 i.id!==hash(JSON.stringify([s.owner,i.threadId,i.answerKey,"continue"]))||!bounded(i.sourceSeq,1,Number.MAX_SAFE_INTEGER)||!bounded(i.busSeq,1,Number.MAX_SAFE_INTEGER)||
 !num(i.conversationRevision)||!num(i.threadRevision)||!hex(i.policyDigest)||!hex(i.templateDigest)||!num(i.at)||i.at<last||i.at>a.clock||
 !["reserved","simulated","cancelled","unknown","reconciled"].includes(i.state)||
 (i.state==="reserved"?i.finishedAt!==null:!num(i.finishedAt)||i.finishedAt<i.at||i.finishedAt>a.clock))fail("INVALID_AUTO_STATE");
 if(unresolved(i)){if(pending.has(i.threadId))fail("INVALID_AUTO_STATE");pending.add(i.threadId);}
 ids.add(i.id);last=i.at;}
}
function stop(r,reason){if(r?.state==="armed"){r.state="stopped";r.reason=reason;}}
function change(s,ix,c,policyFor){
 const a=state(s);
 const find=id=>a.configs.find(x=>x.threadId===id);
 const run=id=>a.runs.find(x=>x.threadId===id);
 const thread=id=>{const t=ix.threads.get(id);if(!t)fail("NOT_FOUND");return t;};
 const stamp=at=>{if(!num(at)||at<a.clock)fail("AUTO_CLOCK_ROLLBACK");a.clock=at;};
 const put=()=>{if(a.revision===Number.MAX_SAFE_INTEGER)fail("AUTO_LIMIT");a.revision++;s.automation=a;};
 const info=id=>{const t=thread(id),chat=ix.chats.get(t.activeConversationRef),p=policyFor(chat,t),cfg=find(id)?.config??defaultConfig(),
 track=events.state(s).tracks.find(x=>x.threadId===id);return {t,chat,p,cfg,track};};
 switch(c.type){
 case "auto_config":{
   thread(c.threadId);if(!configValid(c.config))fail("INVALID_AUTO_CONFIG");
   const x=find(c.threadId);if(!x&&a.configs.length>=LIMITS.threads)fail("AUTO_LIMIT");
   if(x)x.config=copy(c.config);else a.configs.push({threadId:c.threadId,config:copy(c.config)});
   stop(run(c.threadId),"CONFIG_CHANGED");break;
 }
 case "auto_pause":{
   if(typeof c.paused!=="boolean")fail("INVALID_AUTO_CONFIG");
   a.paused=c.paused;if(c.paused)for(const r of a.runs)stop(r,"GLOBAL_PAUSE");break;
 }
 case "auto_stop":thread(c.threadId);stop(run(c.threadId),"USER_STOP");break;
 case "auto_arm_simulation":{
   stamp(c.at);const {t,chat,p,cfg,track}=info(c.threadId);
   if(a.paused||!cfg.enabled||p.automationDisabled||p.maxContinuations===0||t.lifecycle!=="open"||chat.visibility!=="normal"||
    chat.availability!=="available"||chat.closure||chat.nativeObservation||!track||track.ref!==chat.id||track.digest!==hash(JSON.stringify(chat.projection))||
    chat.projection?.freshness!=="observed"||chat.projection.transport!=="completed"||chat.override!==null||
    chat.projection.semantic.kind!=="classified"||chat.projection.semantic.status!=="continue"||!p.statuses.find(x=>x.id==="continue")?.template||!key(c.session)||!key(c.id)||!num(c.after)||
    c.confirmed!==true||a.intents.some(i=>i.threadId===t.id&&unresolved(i)))fail("AUTO_NOT_AVAILABLE");
   if(a.runs.some(r=>r.id===c.id))fail("AUTO_NOT_AVAILABLE");
   // Только новый явно разрешенный сеанс симуляции. Накопленные события не обрабатываем.
   const old=run(t.id);if(old)a.runs.splice(a.runs.indexOf(old),1);
   a.runs.push({threadId:t.id,session:c.session,id:c.id,epoch:track.epoch,ref:chat.id,threadRevision:t.revision,
     policyDigest:p.digest,configDigest:hash(JSON.stringify(cfg)),after:c.after,cursor:c.after,startedAt:c.at,
     expiresAt:c.at+cfg.durationMs,count:0,state:"armed",reason:null});break;
 }
 case "auto_consider_simulation":{
   stamp(c.at);const {t,chat,p,cfg,track}=info(c.event?.tag),r=run(t.id);
   if(!r||r.state!=="armed"||r.session!==c.session)fail("AUTO_DISARMED");
   const event=c.event;
   if(!num(event.seq)||event.seq<=r.cursor)fail("AUTO_EVENT_REPLAY");
   if(![events.NAMES[0],events.NAMES[3]].includes(event.name))fail("INVALID_AUTO_EVENT");
   r.cursor=event.seq;
   const candidate=events.inspect(s,ix,event,policyFor);
   const template=p.statuses.find(x=>x.id==="continue")?.template;
   let reason=null;
   if(a.paused||!cfg.enabled||p.automationDisabled||p.maxContinuations===0)reason="POLICY_BLOCKED";
   else if(c.at>=r.expiresAt)reason="EXPIRED";
   else if(r.epoch!==track?.epoch||r.ref!==chat.id||r.threadRevision!==t.revision||r.policyDigest!==p.digest||r.configDigest!==hash(JSON.stringify(cfg)))reason="SOURCE_CHANGED";
   else if(r.count>=Math.min(cfg.maxChain,p.maxContinuations))reason="CHAIN_LIMIT";
   else if(candidate.reason!=="LIVE_ADAPTER_UNAVAILABLE"||!template||/[{}]/.test(template))reason=candidate.reason==="LIVE_ADAPTER_UNAVAILABLE"?"TEMPLATE_REQUIRES_REVIEW":candidate.reason;
   else if(!num(event.at)||event.at<r.startedAt||event.at>c.at||c.at-event.at>LIMITS.eventAgeMs||
     Date.parse(chat.projection.observedAt)>c.at||c.at-Date.parse(chat.projection.observedAt)>LIMITS.eventAgeMs)reason="STALE_EVENT";
   else if(a.intents.some(i=>i.id===candidate.intentKey||i.threadId===t.id&&unresolved(i)))reason="ALREADY_RESERVED";
   else if(a.intents.length>=LIMITS.intents)reason="JOURNAL_FULL";
   else if(a.intents.length&&c.at-a.intents.at(-1).at<Math.max(LIMITS.minIntervalMs,cfg.intervalMs))reason="INTERVAL_LIMIT";
   else if(a.intents.filter(i=>i.at>c.at-3600000).length>=Math.min(cfg.hourly,LIMITS.hourly))reason="HOURLY_LIMIT";
   if(reason){stop(r,reason);break;}
   a.intents.push({id:candidate.intentKey,threadId:t.id,runId:r.id,session:r.session,answerKey:candidate.answerKey,
     sourceSeq:event.sourceSeq,busSeq:event.seq,ref:chat.id,conversationRevision:chat.revision,threadRevision:t.revision,policyDigest:p.digest,
     templateDigest:hash(template),at:c.at,state:"reserved",finishedAt:null});r.count++;break;
 }
 case "auto_finish_simulation":{
   stamp(c.at);const i=a.intents.find(x=>x.id===c.id),r=i&&run(i.threadId);
   if(!i||i.state!=="reserved"||i.session!==c.session||!["simulated","cancelled","unknown"].includes(c.outcome))fail("INVALID_AUTO_INTENT");
   // Это результат тестовой модели, а не квитанция отправки.
   if(c.outcome==="simulated"){
     const {t,chat,p,track}=info(i.threadId);
     if(a.paused||r?.state!=="armed"||r.id!==i.runId||r.epoch!==track?.epoch||c.at>=r.expiresAt||p.digest!==i.policyDigest||
       t.revision!==i.threadRevision||chat.id!==i.ref||chat.revision!==i.conversationRevision)fail("AUTO_DISARMED");
   }
   i.state=c.outcome;i.finishedAt=c.at;
   if(c.outcome!=="simulated")stop(r,c.outcome==="unknown"?"UNKNOWN_RESULT":"CANCELLED");
   else {const {cfg,p}=info(i.threadId);if(r.count>=Math.min(cfg.maxChain,p.maxContinuations))stop(r,"CHAIN_LIMIT");}
   break;
 }
 case "auto_reconcile":{
   stamp(c.at);const i=a.intents.find(x=>x.id===c.id);
   if(!i||!unresolved(i)||c.confirmed!==true)fail("INVALID_AUTO_INTENT");
   i.state="reconciled";i.finishedAt=c.at;stop(run(i.threadId),"MANUAL_RECONCILIATION");break;
 }
 default:fail("INVALID_COMMAND");
 }
 put();
}
function view(s,ix,id,policyFor){
 const a=state(s),t=ix.threads.get(id);if(!t)fail("NOT_FOUND");
 const p=policyFor(ix.chats.get(t.activeConversationRef),t),r=a.runs.find(x=>x.threadId===id);
 return copy({revision:s.revision,paused:a.paused,config:a.configs.find(x=>x.threadId===id)?.config??defaultConfig(),
 inherited:{disabled:p.automationDisabled,maxContinuations:p.maxContinuations},lastRun:r?{...r,state:r.state==="armed"?"simulation_session_required":r.state}:null,
 unresolved:a.intents.filter(i=>i.threadId===id&&unresolved(i)),history:a.intents.filter(i=>i.threadId===id).slice(-20).reverse(),
 journalCount:a.intents.length,liveAvailable:false});
}
// Любое изменение контекста или политики отзывает разрешение.
// Временная смена и восстановление настройки в одном batch не возобновляет сеанс.
function invalidate(s,ix,c){
 if(!Object.hasOwn(s,"automation"))return;
 const a=s.automation;
 if(["policy_set","folder_update","folder_remove","project_link"].includes(c.type)){
   for(const r of a.runs)stop(r,"POLICY_CHANGED");return;
 }
 if(["thread_update","continuation_link","native_transfer_prepare","native_transfer_link"].includes(c.type)){
   for(const r of a.runs)if(r.threadId===(c.threadId??c.id))stop(r,"SOURCE_CHANGED");return;
 }
 if(["override","chat_settings","unavailable","reclassify"].includes(c.type)){
   const ref=c.id;
   for(const r of a.runs)if(r.ref===ref||c.type==="reclassify"&&ix.chats.get(r.ref)?.conversationId===c.projection?.conversationId)stop(r,"SOURCE_CHANGED");return;
 }
 if(c.type==="ingest"){
   for(const r of a.runs)if(ix.chats.get(r.ref)?.conversationId===c.projection.conversationId)stop(r,"SOURCE_CHANGED");return;
 }
 if(c.type==="workspace_observe"&&c.mode==="baseline"){
   for(const r of a.runs)if(r.threadId===c.threadId)stop(r,"SOURCE_CHANGED");
 }
}
module.exports={LIMITS,state,validate,change,view,invalidate};
