"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const {openArchive}=require("./archive.js");

const MAX_JOBS = 256, MAX_EVENTS = 512, MAX_RETIRED = 1024, MAX_BYTES = 1024 * 1024;
const RETIRABLE = new Set(["succeeded", "failed", "cancelled"]);
const HEX = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
const STATES = new Set(["queued", "running", "succeeded", "failed", "cancelled", "unknown"]);
const hash = value => createHash("sha256").update(value).digest("hex");
const exact = (v, keys) => v !== null && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const key = v => typeof v === "string" && KEY.test(v);
const number = v => Number.isSafeInteger(v) && v >= 0;
const copy = v => structuredClone(v);
class JobError extends Error { constructor(code) { super(code); this.code = code; } }
const fail = code => { throw new JobError(code); };

// Только явно перечисленные локальные операции. Текст черновика не сохраняется.
function command(method, params) {
  if (method === "app.focus" && exact(params, [])) return {method, params:{}};
  if (method === "chat.open" && exact(params, ["conversationId"]) && key(params.conversationId))
    return {method, params:{conversationId:params.conversationId}};
  fail("INVALID_JOB");
}
function validResult(method, value) {
  const field = method === "app.focus" ? "requested" : "accepted";
  return exact(value, [field]) && value[field] === true;
}
const receiptOf=j=>({id:j.id,keyHash:hash(j.key),commandHash:hash(JSON.stringify(command(j.method,j.params))),state:j.state,updatedAt:j.updatedAt});
const validReceipt=r=>exact(r,["id","keyHash","commandHash","state","updatedAt"])&&key(r.id)&&
  typeof r.keyHash==="string"&&HEX.test(r.keyHash)&&typeof r.commandHash==="string"&&HEX.test(r.commandHash)&&RETIRABLE.has(r.state)&&number(r.updatedAt);
function validate(data,archive) {
  const bad = () => fail("INVALID_JOB_STORE");
  if (!exact(data,["seq","jobs","events","retired"]) || !number(data.seq) || !Array.isArray(data.jobs) ||
      data.jobs.length > MAX_JOBS || !Array.isArray(data.events) || data.events.length > MAX_EVENTS ||
      !Array.isArray(data.retired) || data.retired.length > MAX_RETIRED) bad();
  const ids = new Set(), keys = new Set();
  let running = 0;
  for (const j of data.jobs) {
    if (!exact(j,["id","key","method","params","state","createdAt","updatedAt","cancelRequested","result","error"]) ||
        !key(j.id) || !key(j.key) || ids.has(j.id) || keys.has(hash(j.key)) || !STATES.has(j.state) ||
        !number(j.createdAt) || !number(j.updatedAt) || typeof j.cancelRequested !== "boolean") bad();
    try { command(j.method,j.params); } catch { bad(); }
    if (j.state === "succeeded" ? !validResult(j.method,j.result) : j.result !== null) bad();
    const expected = j.state === "unknown" ? "OUTCOME_UNKNOWN" : j.state === "failed" ? "PERMISSION_DENIED" : null;
    if (j.error !== expected || (j.state === "queued" && j.cancelRequested)) bad();
    if (j.state === "running" && ++running > 1) bad();
    ids.add(j.id);keys.add(hash(j.key));
  }
  for (const r of data.retired) {
    if (!exact(r,["id","keyHash","commandHash","state","updatedAt"]) || !key(r.id) || ids.has(r.id) ||
        typeof r.keyHash !== "string" || !HEX.test(r.keyHash) || keys.has(r.keyHash) ||
        typeof r.commandHash !== "string" || !HEX.test(r.commandHash) || !RETIRABLE.has(r.state) || !number(r.updatedAt)) bad();
    ids.add(r.id);keys.add(r.keyHash);
  }
  let seq = data.seq - data.events.length;
  if (seq < 0 || data.events.length !== Math.min(data.seq,MAX_EVENTS)) bad();
  for (const e of data.events) {
    if (!exact(e,["seq","id","type","at"]) || e.seq !== ++seq || (!ids.has(e.id)&&!archive?.byId(e.id)) || !number(e.at) ||
        !(STATES.has(e.type) || e.type === "cancel_requested")) bad();
  }
  return data;
}
function privateDir(dir, create = false) {
  if (create) { try {fs.mkdirSync(dir,{mode:0o700});} catch(e){if(e.code!=="EEXIST")throw e;} }
  const st=fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o777)!==0o700 || fs.realpathSync(dir)!==dir)
    fail("UNSAFE_JOB_STORE");
}
function readState(file, owner, archive) {
  let fd;
  try {fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==="ENOENT")return {data:{seq:0,jobs:[],events:[],retired:[]},checkpoint:null};throw e;}
  try {
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_BYTES)fail("UNSAFE_JOB_STORE");
    const buf=Buffer.alloc(MAX_BYTES+1);let size=0;
    while(size<buf.length){const n=fs.readSync(fd,buf,size,buf.length-size,null);if(!n)break;size+=n;}
    if(size>MAX_BYTES)fail("INVALID_JOB_STORE");
    let envelope;
    try{envelope=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buf.subarray(0,size)));}catch{fail("INVALID_JOB_STORE");}
    const v3=envelope?.version===3;
    if(v3&&!archive)fail("ARCHIVE_REQUIRED");
    if(v3&&!envelope.checkpoint)fail("INVALID_ARCHIVE");
    if(!exact(envelope,v3?["version","owner","data","checkpoint","digest"]:["version","owner","data","digest"])||
        ![1,2,3].includes(envelope.version)||envelope.owner!==owner||
        !exact(envelope.data,envelope.version===1?["seq","jobs","events"]:["seq","jobs","events","retired"])||
        envelope.digest!==hash(JSON.stringify(v3?[envelope.data,envelope.checkpoint]:envelope.data)))fail("INVALID_JOB_STORE");
    return {data:validate(envelope.version===1?{...envelope.data,retired:[]}:envelope.data,archive),checkpoint:v3?envelope.checkpoint:null};
  }finally{fs.closeSync(fd);}
}
function writeState(dir,file,owner,data,archive) {
  validate(data,archive);
  const checkpoint=archive?.checkpoint();
  const text=JSON.stringify(archive?{version:3,owner,data,checkpoint,digest:hash(JSON.stringify([data,checkpoint]))}:
    {version:2,owner,data,digest:hash(JSON.stringify(data))});
  if(Buffer.byteLength(text)>MAX_BYTES)fail("JOB_STORE_FULL");
  const tmp=path.join(dir,".pending-"+randomUUID());
  let fd,created=false;
  try{
    fd=fs.openSync(tmp,"wx",0o600);created=true;
    fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,file);
    const d=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}

// root предоставляется доверенным владельцем, principal не поступает из запроса.
// Один писатель на аккаунт. Оставшийся после аварии lock не снимается автоматически.
function openJobs({root,principal,authorize,execute,clock=Date.now,archiveBytes}={}) {
  if(process.platform!=="linux"||typeof root!=="string"||!path.isAbsolute(root)||
      !principal||!key(principal.accountId)||!key(principal.userId)||typeof authorize!=="function"||typeof execute!=="function")
    fail("INVALID_JOB_STORE");
  const identity=Object.freeze({accountId:principal.accountId,userId:principal.userId});
  const owner=hash(JSON.stringify([identity.accountId,identity.userId]));
  privateDir(root);
  const dir=path.join(root,owner);privateDir(dir,true);
  const file=path.join(dir,"jobs.json"), lock=path.join(dir,".writer.lock");
  let lockFd;
  try{lockFd=fs.openSync(lock,"wx",0o600);}catch(e){if(e.code==="EEXIST")fail("JOB_STORE_BUSY");throw e;}
  let data,archive,poisoned=false,closed=false,closing=false,active=null,controller=null,closePromise;
  function usable(){if(poisoned||closed||closing)fail("JOB_STORE_UNAVAILABLE");}
  function event(next,j,type){
    const at=clock();if(!number(at)||next.seq===Number.MAX_SAFE_INTEGER)fail("INVALID_JOB_STORE");
    j.updatedAt=at;next.events.push({seq:++next.seq,id:j.id,type,at});
    if(next.events.length>MAX_EVENTS)next.events.shift();
  }
  function commit(next){
    if(poisoned)fail("JOB_STORE_UNAVAILABLE");
    try{writeState(dir,file,owner,next,archive);data=next;}catch{poisoned=true;controller?.abort();fail("JOB_STORE_UNAVAILABLE");}
  }
  function change(id,state,error=null,result=null){
    const next=copy(data),j=next.jobs.find(x=>x.id===id);
    j.state=state;j.error=error;j.result=result;event(next,j,state);commit(next);return copy(j);
  }
  function permitted(c){return authorize(copy(c),identity)===true;}
  function find(id){if(!key(id))fail("INVALID_JOB");const j=data.jobs.find(x=>x.id===id);if(!j)fail((data.retired.some(r=>r.id===id)||archive?.byId(id))?"JOB_RETIRED":"JOB_NOT_FOUND");return j;}
  try{
    if(archiveBytes!==undefined)archive=openArchive({parent:dir,owner,kind:"jobs",maxBytes:archiveBytes,valid:validReceipt,keyOf:r=>r.keyHash});
    const loaded=readState(file,owner,archive);data=loaded.data;
    const next=copy(data);
    if(archive){
      for(const j of next.jobs)if(!RETIRABLE.has(j.state)&&(archive.byId(j.id)||archive.byKey(hash(j.key))))fail("INVALID_ARCHIVE");
      archive.verify(loaded.checkpoint,[...next.retired,...next.jobs.filter(j=>RETIRABLE.has(j.state)).map(receiptOf)]);
      // Миграция старых tombstone. Хвост после сбоя повторно фиксируется без дублей.
      archive.append(next.retired);next.retired=[];
      next.jobs=next.jobs.filter(j=>!archive.byId(j.id));
    }
    for(const j of next.jobs)if(j.state==="running"){
      j.state="unknown";j.error="OUTCOME_UNKNOWN";event(next,j,"unknown");
    }
    commit(next);
  }catch(error){fs.closeSync(lockFd);fs.unlinkSync(lock);throw error;}

  function submit({idempotencyKey,method,params}={}){
    usable();if(!key(idempotencyKey))fail("INVALID_JOB");
    const c=command(method,params);if(!permitted(c))fail("PERMISSION_DENIED");
    const prior=data.jobs.find(j=>j.key===idempotencyKey);
    if(prior){if(JSON.stringify(command(prior.method,prior.params))!==JSON.stringify(c))fail("IDEMPOTENCY_CONFLICT");return copy(prior);}
    const receipt=data.retired.find(r=>r.keyHash===hash(idempotencyKey))??archive?.byKey(hash(idempotencyKey));
    if(receipt){
      if(receipt.commandHash!==hash(JSON.stringify(c)))fail("IDEMPOTENCY_CONFLICT");
      fail("JOB_RETIRED");
    }
    if(data.jobs.length>=MAX_JOBS)fail("JOB_STORE_FULL");
    const at=clock();if(!number(at))fail("INVALID_JOB_STORE");
    const next=copy(data),j={id:randomUUID(),key:idempotencyKey,...c,state:"queued",createdAt:at,updatedAt:at,
      cancelRequested:false,result:null,error:null};
    if(archive?.byId(j.id))fail("INVALID_ARCHIVE");
    next.jobs.push(j);event(next,j,"queued");commit(next);return copy(j);
  }
  // Только явная локальная операция доверенного владельца. Ссылки собираются
  // непосредственно перед синхронным вызовом, включая ключи еще не привязанных задач.
  function archiveCompleted({before,limit=64,references}={}){
    usable();
    const validRefs=a=>Array.isArray(a)&&a.length<=MAX_RETIRED&&a.every(key);
    if(!number(before)||!Number.isInteger(limit)||limit<1||limit>MAX_JOBS||
        !exact(references,["ids","keys"])||!validRefs(references.ids)||!validRefs(references.keys))
      fail("INVALID_RETENTION");
    const ids=new Set(references.ids),keys=new Set(references.keys);
    const candidates=data.jobs.filter(j=>RETIRABLE.has(j.state)&&j.updatedAt<before&&!ids.has(j.id)&&!keys.has(j.key))
      .sort((a,b)=>a.updatedAt-b.updatedAt);
    if(archive){
      const selected=candidates.slice(0,limit);
      if(selected.length){
        try{archive.append(selected.map(receiptOf));}catch(e){if(e?.code!=="ARCHIVE_FULL")poisoned=true;fail(e?.code==="ARCHIVE_FULL"?"ARCHIVE_FULL":"ARCHIVE_UNAVAILABLE");}
        const next=copy(data),ids=new Set(selected.map(j=>j.id));next.jobs=next.jobs.filter(j=>!ids.has(j.id));commit(next);
      }
      return {retiredIds:selected.map(j=>j.id),remainingCapacity:null,archive:archive.stats()};
    }
    const remaining=MAX_RETIRED-data.retired.length;
    if(candidates.length&&!remaining)fail("RETENTION_FULL");
    const selected=candidates.slice(0,Math.min(limit,remaining));
    if(!selected.length)return {retiredIds:[],remainingCapacity:remaining};
    const next=copy(data),selectedIds=new Set(selected.map(j=>j.id));
    for(const j of selected)next.retired.push({id:j.id,keyHash:hash(j.key),
      commandHash:hash(JSON.stringify(command(j.method,j.params))),state:j.state,updatedAt:j.updatedAt});
    next.jobs=next.jobs.filter(j=>!selectedIds.has(j.id));
    // События остаются непрерывными, их ссылки проверяются по jobs и retired.
    commit(next);
    return {retiredIds:[...selectedIds],remainingCapacity:MAX_RETIRED-next.retired.length};
  }
  // Внутренний read-only поиск для отмены после потерянного ответа submit.
  // Никогда не создает задание и не публикуется через RPC.
  function lookupKey(idempotencyKey){
    usable();if(!key(idempotencyKey))fail("INVALID_JOB");
    const j=data.jobs.find(x=>x.key===idempotencyKey);
    if(j)return copy(j);
    if(data.retired.some(r=>r.keyHash===hash(idempotencyKey))||archive?.byKey(hash(idempotencyKey)))fail("JOB_RETIRED");
    return null;
  }
  function history(offset=0,limit=50){
    usable();if(!number(offset)||!Number.isInteger(limit)||limit<1||limit>50)fail("INVALID_JOB");
    if(archive)return archive.page(offset,limit);
    const items=copy(data.retired.slice(offset,offset+limit));return {items,total:data.retired.length,nextOffset:offset+items.length<data.retired.length?offset+items.length:null};
  }
  function storage(){usable();return {live:data.jobs.length,archive:archive?.stats()??null};}
  function status(id){usable();return copy(find(id));}
  function list(){usable();return copy(data.jobs);}
  function events(after=0){
    usable();if(!number(after)||after>data.seq)fail("INVALID_JOB");
    return {cursor:data.seq,gap:after<data.seq-data.events.length,events:copy(data.events.filter(e=>e.seq>after))};
  }
  function cancel(id){
    usable();const j=find(id);
    if(j.state==="queued")return change(id,"cancelled");
    if(j.state!=="running"||j.cancelRequested)return copy(j);
    const next=copy(data),target=next.jobs.find(x=>x.id===id);
    target.cancelRequested=true;event(next,target,"cancel_requested");commit(next);controller?.abort();return copy(target);
  }
  async function runNext(){
    usable();if(active)fail("BUSY");
    const j=data.jobs.find(x=>x.state==="queued");if(!j)return null;
    const c=command(j.method,j.params);if(!permitted(c))fail("PERMISSION_DENIED");
    change(j.id,"running");controller=new AbortController();const signal=controller.signal;
    active=Promise.resolve().then(async()=>{
      if(signal.aborted)return change(j.id,"cancelled");
      // Повторная авторизация непосредственно перед вызовом. Отказ еще не имеет побочного эффекта.
      let allowed=false;try{allowed=permitted(c);}catch{}
      if(!allowed)return change(j.id,"failed","PERMISSION_DENIED");
      let result;
      try{result=await execute(copy(c),{signal,principal:identity});}catch{}
      // Не обещаем отсутствие эффекта после ошибки или отмены начатой операции.
      if(signal.aborted||!validResult(j.method,result))return change(j.id,"unknown","OUTCOME_UNKNOWN");
      return change(j.id,"succeeded",null,result);
    });
    try{return await active;}finally{active=null;controller=null;}
  }
  function close(){
    if(closePromise)return closePromise;
    closing=true;controller?.abort();
    closePromise=(async()=>{
      try{await active;}finally{closed=true;fs.closeSync(lockFd);fs.unlinkSync(lock);}
    })();return closePromise;
  }
  return Object.freeze({ownerKey:owner,submit,status,lookupKey,list,events,cancel,runNext,archiveCompleted,history,storage,close});
}
module.exports={openJobs,JobError,MAX_JOBS,MAX_EVENTS,MAX_RETIRED};
