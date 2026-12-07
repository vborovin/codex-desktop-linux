"use strict";
const {fail,record}=require("../chatgpt-local-history/archive-model.js");
const {plainText}=require("./status-catalog.js");
const LIMITS=Object.freeze({generations:64,capsules:2000,bytes:4*1024*1024,capsuleBytes:8000});
const FIELDS=["goal","decisions","done","remaining","constraints","next"];
const exact=(v,k)=>record(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const key=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const rev=v=>Number.isSafeInteger(v)&&v>=0;
const time=v=>typeof v==="string"&&v.length<=64&&Number.isFinite(Date.parse(v));
const copy=x=>JSON.parse(JSON.stringify(x));
function sourceUrl(c,url){
  if(url===null)return null;
  if(typeof url!=="string"||url.length>512||!key(c.conversationId))fail("INVALID_CAPSULE_URL");
  const prefix="https://chatgpt.com/";
  if(!url.startsWith(prefix))fail("INVALID_CAPSULE_URL");
  const p=url.slice(prefix.length).split("/");
  if(c.cloudProjectId===null&&p.length===2&&p[0]==="c"&&p[1]===c.conversationId)return url;
  // Введенный владельцем маршрут, не результат discovery или проверки доступа.
  if(typeof c.cloudProjectId==="string"&&key(c.cloudProjectId)&&p.length===4&&p[0]==="g"&&p[2]==="c"&&p[3]===c.conversationId&&
     key(p[1])&&(p[1]===c.cloudProjectId||p[1].startsWith(c.cloudProjectId+"-")))return url;
  fail("INVALID_CAPSULE_URL");
}
function fields(value){
  if(!exact(value,FIELDS))fail("INVALID_CAPSULE");
  for(const k of FIELDS)if(typeof value[k]!=="string"||value[k].length>3000||
    !value[k].split("\n").every(s=>plainText(s,3000,{nonempty:false})))fail("INVALID_CAPSULE");
  if(!value.goal.trim()||!value.next.trim()||Buffer.byteLength(JSON.stringify(value))>LIMITS.capsuleBytes)fail("INVALID_CAPSULE");
  return value;
}
function source(t,c){return {threadRevision:t.revision,threadTitle:t.title,conversationRef:c.id,conversationId:c.conversationId,
  projectId:c.cloudProjectId,conversationRevision:c.revision,answerKey:c.projection?.answer?.key??null};}
function sameSource(x,t,c){return JSON.stringify(x)===JSON.stringify(source(t,c));}
function validateSource(x){
  if(!exact(x,["threadRevision","threadTitle","conversationRef","conversationId","projectId","conversationRevision","answerKey"])||
    !plainText(x.threadTitle,120)||!rev(x.threadRevision)||!rev(x.conversationRevision)||!hex(x.conversationRef)||
    typeof x.conversationId!=="string"||!x.conversationId.trim()||x.conversationId.length>1024||
    !(x.projectId===null||typeof x.projectId==="string"&&x.projectId.length<=1024&&x.projectId.trim())||
    !(x.answerKey===null||hex(x.answerKey)))fail("INVALID_CAPSULE");
}
function validate(s,ix){
  const list=s.capsules??[];
  if(!Array.isArray(list)||list.length>LIMITS.capsules||Buffer.byteLength(JSON.stringify(list))>LIMITS.bytes)fail("CAPSULE_LIMIT");
  const ids=new Set(),drafts=new Set(),edges=new Set();
  for(const x of list){
    if(!exact(x,["id","threadId","source","reason","fields","sourceUrl","createdAt","state","targetRef","linkedAt",...(Object.hasOwn(x,"nativeTransfer")?["nativeTransfer"]:[])])||
      !key(x.id)||ids.has(x.id)||!["manual","needs_context","historical"].includes(x.reason)||!time(x.createdAt)||
      !["draft","linked"].includes(x.state))fail("INVALID_CAPSULE");
    if(Object.hasOwn(x,"nativeTransfer")&&x.nativeTransfer!==true)fail("INVALID_CAPSULE");
    ids.add(x.id);validateSource(x.source);fields(x.fields);
    const t=ix.threads.get(x.threadId),c=ix.chats.get(x.source.conversationRef);
    if(!t||!c||c.conversationId!==x.source.conversationId||!t.generations.includes(c.id))fail("INVALID_CAPSULE");
    sourceUrl({conversationId:x.source.conversationId,cloudProjectId:x.source.projectId},x.sourceUrl);
    if(x.state==="draft"){
      if(drafts.has(t.id)||c.id!==t.activeConversationRef||x.targetRef!==null||x.linkedAt!==null)fail("INVALID_CAPSULE");drafts.add(t.id);
    }else{
      const n=t.generations.indexOf(c.id),edge=t.id+":"+x.targetRef;
      if(!hex(x.targetRef)||t.generations[n+1]!==x.targetRef||!time(x.linkedAt)||edges.has(edge))fail("INVALID_CAPSULE");
      edges.add(edge);
    }
  }
  for(const t of ix.threads.values())for(const k of t.generations.slice(1))
    if(!edges.has(t.id+":"+k))fail("INVALID_CAPSULE");
}
function checkSource(t,c){
  if(t.lifecycle!=="open"||c.visibility!=="normal"||c.availability==="unavailable"||
    !c.closure&&c.projection?.transport==="generating")fail("CONTINUATION_UNAVAILABLE");
}
function seed(t,c){
  const p=c.projection?.semantic;
  return {goal:"",decisions:"",done:p?.summary??"",remaining:"",constraints:"",next:p?.next??""};
}
function prompt(x){
  const title=x.source.threadTitle;
  const labels={goal:"Цель",decisions:"Принятые решения",done:"Выполнено",remaining:"Оставшиеся работы",constraints:"Ограничения",next:"Следующий шаг"};
  const lines=["Продолжи работу в рамках рабочего потока: "+title,
    "Предыдущий чат: "+(x.sourceUrl??"ID "+x.source.conversationId),
    "Облачный проект: "+(x.source.projectId??"вне проекта"),
    "Ниже капсула, подготовленная пользователем. Ссылка сама по себе не гарантирует доступ к прошлой переписке. Проверь актуальное состояние перед изменениями."];
  for(const k of FIELDS)if(x.fields[k].trim())lines.push("",labels[k]+":",x.fields[k]);
  return lines.join("\n");
}
function view(s,ix,id){
  const t=ix.threads.get(id);if(!t)fail("NOT_FOUND");
  const c=ix.chats.get(t.activeConversationRef),draft=(s.capsules??[]).find(x=>x.threadId===id&&x.state==="draft")??null;
  const receipts=new Map((s.capsules??[]).filter(x=>x.threadId===id&&x.state==="linked").map(x=>[x.targetRef,x]));
  return copy({revision:s.revision,threadId:id,threadRevision:t.revision,source:source(t,c),
    available:t.lifecycle==="open"&&c.visibility==="normal"&&c.availability!=="unavailable"&&(c.closure||c.projection?.transport!=="generating")&&t.generations.length<LIMITS.generations,
    seed:seed(t,c),currentStatus:c.override?.status??c.projection?.semantic.status??"unclassified",suggestedUrl:c.cloudProjectId===null&&key(c.conversationId)?"https://chatgpt.com/c/"+c.conversationId:null,
    draft,draftStale:!!draft&&!sameSource(draft.source,t,c),prompt:draft&&sameSource(draft.source,t,c)?prompt(draft):null,
    generations:t.generations.map((ref,i)=>{const a=ix.chats.get(ref),receipt=receipts.get(ref);return {number:(t.generationStart??1)+i,ref,conversationId:a.conversationId,
      projectId:a.cloudProjectId,title:a.title,visibility:a.visibility,active:ref===t.activeConversationRef,
      capsuleId:receipt?.id??null,reason:receipt?.reason??null,linkedAt:receipt?.linkedAt??null};})});
}
module.exports={LIMITS,FIELDS,fields,sourceUrl,source,sameSource,validate,checkSource,view,prompt};
