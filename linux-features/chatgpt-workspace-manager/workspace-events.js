"use strict";
const {fail,hash,record}=require("../chatgpt-local-history/archive-model.js");
const {statusId}=require("./status-catalog.js");
const {TRANSPORT}=require("./conversation-state.js");
const SOURCE="workspace",NAMES=Object.freeze(["conversation.answer.completed","conversation.status.changed",
  "conversation.context.required","conversation.observation.failed"]);
const LIMITS=Object.freeze({tracks:128,seen:128,pending:512,receipts:512,bytes:2*1024*1024});
const exact=(v,k)=>record(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const key=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const copy=v=>JSON.parse(JSON.stringify(v));
const initial=()=>({acked:0,tracks:[],pending:[],receipts:[]});
const registration=()=>({id:SOURCE,names:[...NAMES]});
function state(s){return Object.hasOwn(s,"events")?s.events:initial();}
function validate(s,ix){
  const e=state(s);
  if(!exact(e,["acked","tracks","pending","receipts"])||!num(e.acked)||
    !Array.isArray(e.tracks)||e.tracks.length>LIMITS.tracks||
    !Array.isArray(e.pending)||e.pending.length>LIMITS.pending||
    !Array.isArray(e.receipts)||e.receipts.length!==Math.min(e.acked,LIMITS.receipts)||
    Buffer.byteLength(JSON.stringify(e))>LIMITS.bytes)fail("INVALID_WORKSPACE_EVENTS");
  const tracked=new Set();
  for(const t of e.tracks){
    if(!exact(t,["threadId","epoch","sequence","ref","projectId","digest","transport","lastStatus","seen"])||
      !key(t.threadId)||tracked.has(t.threadId)||!key(t.epoch)||!num(t.sequence)||!hex(t.digest)||
      !ix.threads.get(t.threadId)?.generations.includes(t.ref)||
      !(t.projectId===null||typeof t.projectId==="string"&&t.projectId.length<=1024)||
      !TRANSPORT.includes(t.transport)||!statusId(t.lastStatus)||
      !Array.isArray(t.seen)||t.seen.length>LIMITS.seen||t.seen.some(x=>!hex(x))||new Set(t.seen).size!==t.seen.length)
      fail("INVALID_WORKSPACE_EVENTS");
    tracked.add(t.threadId);
  }
  let seq=e.acked-e.receipts.length,lastBus=0;
  for(const r of [...e.receipts,...e.pending]){
    if(!exact(r,["sourceSeq","name","tag","ref","answerKey","conversationRevision","threadRevision","epoch","policyDigest","busSeq"])||
      r.sourceSeq!==++seq||!num(r.sourceSeq)||!NAMES.includes(r.name)||!key(r.tag)||
      !ix.threads.get(r.tag)?.generations.includes(r.ref)||!(r.answerKey===null||hex(r.answerKey))||
      !num(r.conversationRevision)||!num(r.threadRevision)||!key(r.epoch)||!hex(r.policyDigest))fail("INVALID_WORKSPACE_EVENTS");
    if(r.sourceSeq<=e.acked){
      if(!num(r.busSeq)||r.busSeq<=lastBus)fail("INVALID_WORKSPACE_EVENTS");lastBus=r.busSeq;
    }else if(r.busSeq!==null)fail("INVALID_WORKSPACE_EVENTS");
  }
}
function observe(s,ix,command,ingest,policyFor){
  const {threadId,epoch,sequence,mode,projection:p}=command;
  if(!key(threadId)||!key(epoch)||!num(sequence)||!["baseline","delta"].includes(mode)||
    (mode==="baseline"&&sequence!==0)||(mode==="delta"&&sequence===0))fail("INVALID_OBSERVATION");
  const t=ix.threads.get(threadId),c=ix.chats.get(t?.activeConversationRef);
  // Только зарегистрированный активный поток. Никакого массового наблюдения.
  if(!t||!c||t.lifecycle!=="open"||c.visibility!=="normal"||p?.freshness!=="observed"||
    p.conversationId!==c.conversationId||p.projectId!==c.cloudProjectId)fail("OBSERVATION_UNAVAILABLE");
  const e=state(s),prev=e.tracks.find(x=>x.threadId===threadId),digest=hash(JSON.stringify(p));
  if(prev&&prev.epoch===epoch&&prev.sequence===sequence){
    if(prev.digest!==digest)fail("OBSERVATION_CONFLICT");
    // Повтор предыдущего вызова не восстанавливает устаревшую проекцию.
    if(hash(JSON.stringify(c.projection))!==digest)fail("OBSERVATION_CONFLICT");
    return false;
  }
  if(mode==="baseline"){
    if(prev?.epoch===epoch)fail("OBSERVATION_GAP");
    if(!prev&&e.tracks.length>=LIMITS.tracks)fail("WORKSPACE_EVENT_LIMIT");
  }else if(!prev||prev.epoch!==epoch||prev.sequence+1!==sequence||prev.ref!==c.id||prev.projectId!==p.projectId||
    hash(JSON.stringify(c.projection))!==prev.digest)fail("OBSERVATION_GAP");
  if(c.projection&&Date.parse(p.observedAt)<Date.parse(c.projection.observedAt))fail("OBSERVATION_CONFLICT");
  // ingest проверяет строгую проекцию и владельца. Транзакция работает на копии.
  ingest(p);
  if(hash(JSON.stringify(c.projection))!==digest)fail("OBSERVATION_CONFLICT");
  const track={threadId,epoch,sequence,ref:c.id,projectId:p.projectId,digest,transport:p.transport,
    lastStatus:prev?.ref===c.id?prev.lastStatus:"unclassified",seen:prev?.ref===c.id?[...prev.seen]:[]};
  const answer=p.transport==="completed"?p.answer?.key??null:null;
  const effective=policyFor(c,t);
  const status=p.semantic.kind==="classified"&&effective.statuses.some(x=>x.id===p.semantic.status)?p.semantic.status:"unclassified";
  const names=[];
  if(answer!==null){
    const fresh=!track.seen.includes(answer);
    if(fresh){
      if(track.seen.length>=LIMITS.seen)fail("WORKSPACE_EVENT_LIMIT");
      track.seen.push(answer);
      if(mode==="delta"){
        names.push(NAMES[0]);
        if(track.lastStatus!==status)names.push(NAMES[1]);
        if(status==="needs_context")names.push(NAMES[2]);
      }
    }
    track.lastStatus=status;
  }
  if(mode==="delta"&&["failed","interrupted","unavailable"].includes(p.transport)&&prev.transport!==p.transport)
    names.push(NAMES[3]);
  if(e.pending.length+names.length>LIMITS.pending||e.acked+e.pending.length+names.length>Number.MAX_SAFE_INTEGER)
    fail("WORKSPACE_EVENT_LIMIT");
  for(const name of names)e.pending.push({sourceSeq:e.acked+e.pending.length+1,name,tag:threadId,ref:c.id,
    answerKey:answer,conversationRevision:c.revision,threadRevision:t.revision,epoch,policyDigest:effective.digest,busSeq:null});
  if(prev)e.tracks.splice(e.tracks.indexOf(prev),1,track);else e.tracks.push(track);
  s.events=e;return true;
}
function ack(s,receipt){
  const e=state(s),p=e.pending[0];
  if(!p||!exact(receipt,["seq","source","sourceSeq","name","tag","at"])||receipt.source!==SOURCE||
    !num(receipt.seq)||receipt.seq<1||!num(receipt.at)||
    receipt.sourceSeq!==p.sourceSeq||receipt.name!==p.name||receipt.tag!==p.tag||
    receipt.seq<=(e.receipts.at(-1)?.busSeq??0))fail("WORKSPACE_EVENT_RECEIPT_MISMATCH");
  e.pending.shift();e.acked=p.sourceSeq;e.receipts.push({...p,busSeq:receipt.seq});
  if(e.receipts.length>LIMITS.receipts)e.receipts.shift();
  s.events=e;
}
function outbox(s){const e=state(s),p=e.pending[0];return copy({revision:s.revision,acked:e.acked,pending:e.pending.length,
  next:p?{sourceSeq:p.sourceSeq,name:p.name,tag:p.tag}:null});}
// Событие не является разрешением на действие. Доступно только доверенному коду.
function inspect(s,ix,event,policyFor){
  const e=state(s);
  if(!exact(event,["seq","source","sourceSeq","name","tag","at"])||event.source!==SOURCE||!num(event.at))
    fail("INVALID_WORKSPACE_EVENT");
  const r=e.receipts.find(x=>x.sourceSeq===event.sourceSeq);
  if(!r||r.busSeq!==event.seq||r.name!==event.name||r.tag!==event.tag)fail("WORKSPACE_EVENT_RECEIPT_MISMATCH");
  const t=ix.threads.get(r.tag),c=ix.chats.get(t?.activeConversationRef);
  const effective=c&&t?policyFor(c,t):null,track=e.tracks.find(x=>x.threadId===r.tag);
  let reason="LIVE_ADAPTER_UNAVAILABLE";
  if(!c||c.id!==r.ref||t.revision!==r.threadRevision||track?.epoch!==r.epoch||c.revision!==r.conversationRevision||(c.projection?.answer?.key??null)!==r.answerKey||
    effective.digest!==r.policyDigest)reason="STALE_EVENT";
  else if(t.lifecycle!=="open"||c.visibility!=="normal"||c.availability!=="available"||c.closure||c.nativeObservation||
    effective.automationDisabled||effective.maxContinuations===0)reason="POLICY_BLOCKED";
  else if(event.name!==NAMES[0]||!c.projection||c.projection.transport!=="completed"||c.override!==null||
    c.projection.semantic.kind!=="classified"||c.projection.semantic.status!=="continue")reason="MANUAL_REQUIRED";
  else if(!effective.statuses.find(x=>x.id==="continue")?.template)reason="POLICY_BLOCKED";
  return {threadId:r.tag,answerKey:r.answerKey,candidate:reason==="LIVE_ADAPTER_UNAVAILABLE"?"continue":null,
    intentKey:reason==="LIVE_ADAPTER_UNAVAILABLE"?hash(JSON.stringify([s.owner,r.tag,r.answerKey,"continue"])):null,
    actionable:false,reason};
}
module.exports={SOURCE,NAMES,LIMITS,registration,state,validate,observe,ack,outbox,inspect};
