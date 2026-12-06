"use strict";
const fs=require("node:fs"),path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const MAX_RULES=32,MAX_STEPS=8,MAX_BYTES=256*1024,MIN_INTERVAL=60000,MAX_INTERVAL=30*86400000;
const KEY=/^[A-Za-z0-9_-]{1,128}$/, EVENT=/^[a-z][a-z0-9_.-]{0,63}$/;
const key=v=>typeof v==="string"&&KEY.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash("sha256").update(v).digest("hex");
const copy=v=>structuredClone(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};
function action(v){
  if(exact(v,["method","params"])&&v.method==="app.focus"&&exact(v.params,[]))return {method:v.method,params:{}};
  if(exact(v,["method","params"])&&v.method==="chat.open"&&exact(v.params,["conversationId"])&&key(v.params.conversationId))
    return {method:v.method,params:{conversationId:v.params.conversationId}};
  fail("INVALID_RULE");
}
function trigger(v){
  if(exact(v,["type","everyMs"])&&v.type==="interval"&&num(v.everyMs)&&v.everyMs>=MIN_INTERVAL&&v.everyMs<=MAX_INTERVAL)return copy(v);
  if(exact(v,["type","name","tag"])&&v.type==="event"&&typeof v.name==="string"&&EVENT.test(v.name)&&(v.tag===null||key(v.tag)))return copy(v);
  fail("INVALID_RULE");
}
function spec(v){
  if(!exact(v,["id","trigger","steps"])||!key(v.id)||!Array.isArray(v.steps)||!v.steps.length||v.steps.length>MAX_STEPS)fail("INVALID_RULE");
  return {id:v.id,trigger:trigger(v.trigger),steps:v.steps.map(action)};
}
const terminals=new Set(["succeeded","failed","cancelled","unknown","stopped"]);
function validRun(r,rule,last=false){
  return exact(r,last?["slot","step","state"]:["slot","step","jobId"])&&num(r.slot)&&num(r.step)&&r.step<rule.steps.length&&
    (last?terminals.has(r.state):(r.jobId===null||key(r.jobId)));
}
function validate(d){
  if(!exact(d,["cursor","rules"])||!num(d.cursor)||!Array.isArray(d.rules)||d.rules.length>MAX_RULES)fail("INVALID_SCHEDULER_STORE");
  const ids=new Set();
  for(const r of d.rules){
    if(!exact(r,["id","trigger","steps","enabled","nextAt","run","last"])||ids.has(r.id)||typeof r.enabled!=="boolean")fail("INVALID_SCHEDULER_STORE");
    try{spec({id:r.id,trigger:r.trigger,steps:r.steps});}catch{fail("INVALID_SCHEDULER_STORE");}
    if((r.trigger.type==="interval"?!num(r.nextAt):r.nextAt!==null)||
       (r.run!==null&&(!r.enabled||!validRun(r.run,r)))||(r.last!==null&&!validRun(r.last,r,true)))fail("INVALID_SCHEDULER_STORE");
    ids.add(r.id);
  }
  return d;
}
function privateDir(dir,create=false){
  if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("UNSAFE_SCHEDULER_STORE");
}
function read(file,owner){
  let fd;try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}catch(e){if(e.code==="ENOENT")return {cursor:0,rules:[]};throw e;}
  try{
    const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_BYTES)fail("UNSAFE_SCHEDULER_STORE");
    const b=Buffer.alloc(MAX_BYTES+1);let n=0;while(n<b.length){const size=fs.readSync(fd,b,n,b.length-n,null);if(!size)break;n+=size;}
    let x;try{if(n>MAX_BYTES)throw Error();x=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,n)));}catch{fail("INVALID_SCHEDULER_STORE");}
    if(!exact(x,["version","owner","data","digest"])||x.version!==1||x.owner!==owner||x.digest!==hash(JSON.stringify(x.data)))fail("INVALID_SCHEDULER_STORE");
    return validate(x.data);
  }finally{fs.closeSync(fd);}
}
function write(dir,file,owner,data){
  validate(data);const text=JSON.stringify({version:1,owner,data,digest:hash(JSON.stringify(data))});
  if(Buffer.byteLength(text)>MAX_BYTES)fail("SCHEDULER_STORE_FULL");
  const tmp=path.join(dir,".schedule-"+randomUUID());let fd,created=false;
  try{fd=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,file);const d=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}
function openScheduler({root,principal,jobs,guard,authorize,clock=Date.now}={}){
  if(process.platform!=="linux"||typeof root!=="string"||!path.isAbsolute(root)||!key(principal?.accountId)||!key(principal?.userId)||
      typeof guard!=="function"||typeof authorize!=="function"||typeof jobs?.submit!=="function"||typeof jobs?.status!=="function")fail("INVALID_SCHEDULER_STORE");
  const identity=Object.freeze({accountId:principal.accountId,userId:principal.userId});
  const owner=hash(JSON.stringify([identity.accountId,identity.userId]));if(jobs.ownerKey!==owner)fail("ACCOUNT_MISMATCH");
  guard();privateDir(root);const dir=path.join(root,owner);privateDir(dir,true);
  const file=path.join(dir,"scheduler.json"),lock=path.join(dir,".scheduler.lock");let fd;
  try{fd=fs.openSync(lock,"wx",0o600);}catch(e){if(e.code==="EEXIST")fail("SCHEDULER_BUSY");throw e;}
  let data,armed=false,closed=false,poisoned=false,timer=null;
  function usable(){if(closed||poisoned)fail("SCHEDULER_UNAVAILABLE");guard();}
  function now(){const t=clock();if(!num(t)||t>Number.MAX_SAFE_INTEGER-MAX_INTERVAL)fail("INVALID_CLOCK");return t;}
  function commit(next){usable();try{write(dir,file,owner,next);data=next;}catch{poisoned=true;pause();fail("SCHEDULER_UNAVAILABLE");}}
  try{data=read(file,owner);commit(data);}catch(e){fs.closeSync(fd);fs.unlinkSync(lock);throw e;}
  function permitted(c){return authorize(copy(c),identity)===true;}
  function find(id){const r=data.rules.find(x=>x.id===id);if(!r)fail("RULE_NOT_FOUND");return r;}
  function edit(id,fn){const next=copy(data),r=next.rules.find(x=>x.id===id);fn(r);commit(next);return copy(r);}
  function add(value){usable();const s=spec(value);if(data.rules.some(r=>r.id===s.id))fail("RULE_EXISTS");
    if(data.rules.length>=MAX_RULES)fail("SCHEDULER_STORE_FULL");if(!s.steps.every(permitted))fail("PERMISSION_DENIED");
    const r={...s,enabled:false,nextAt:s.trigger.type==="interval"?now()+s.trigger.everyMs:null,run:null,last:null};
    commit({...copy(data),rules:[...copy(data.rules),r]});return copy(r);}
  function finish(r,state){r.last={slot:r.run.slot,step:r.run.step,state};r.run=null;}
  function enable(id,value){usable();if(typeof value!=="boolean")fail("INVALID_RULE");const r=find(id);if(r.enabled===value)return copy(r);
    if(value&&!r.steps.every(permitted))fail("PERMISSION_DENIED");
    return edit(id,x=>{x.enabled=value;if(!value&&x.run)finish(x,"stopped");if(value&&x.trigger.type==="interval")x.nextAt=now()+x.trigger.everyMs;});}
  function snapshot(){usable();return {armed,...copy(data)};}
  function runKey(r){return "sched-"+hash(JSON.stringify([owner,r.id,r.trigger.type,r.run.slot,r.run.step]));}
  // Включает ключ до сохранения jobId: потерянный ответ submit не освобождает ссылку.
  function retentionReferences(){
    usable();const ids=[],keys=[];
    for(const r of data.rules)if(r.run){if(r.run.jobId!==null)ids.push(r.run.jobId);keys.push(runKey(r));}
    return {ids,keys};
  }
  function arm(){usable();armed=true;}
  function pause(){armed=false;if(timer!==null){clearInterval(timer);timer=null;}}
  function tick(batch=[]){
    usable();if(!armed)fail("SCHEDULER_PAUSED");if(!Array.isArray(batch)||batch.length>64)fail("INVALID_EVENT");
    const t=now(),next=copy(data);
    for(const e of batch){
      if(!exact(e,["seq","name","tag"])||!num(e.seq)||e.seq<1||typeof e.name!=="string"||!EVENT.test(e.name)||!(e.tag===null||key(e.tag)))fail("INVALID_EVENT");
      if(e.seq<=next.cursor)continue;if(e.seq!==next.cursor+1)fail("EVENT_GAP");next.cursor=e.seq;
      for(const r of next.rules)if(r.enabled&&!r.run&&r.trigger.type==="event"&&r.trigger.name===e.name&&(r.trigger.tag===null||r.trigger.tag===e.tag))r.run={slot:e.seq,step:0,jobId:null};
    }
    for(const r of next.rules)if(r.enabled&&r.trigger.type==="interval"&&r.nextAt<=t){
      const slot=r.nextAt+Math.floor((t-r.nextAt)/r.trigger.everyMs)*r.trigger.everyMs;
      r.nextAt=slot+r.trigger.everyMs;if(!r.run)r.run={slot,step:0,jobId:null};
    }
    if(JSON.stringify(next)!==JSON.stringify(data))commit(next);
    const blocked=[];
    // Не больше одного продвижения каждого правила за tick. Сначала фиксируется слот, затем submit.
    for(const id of data.rules.map(r=>r.id)){
      usable();if(!armed)break;const r=find(id);if(!r.enabled||!r.run)continue;
      const run=r.run,c=r.steps[run.step];if(!permitted(c)){blocked.push({id,code:"PERMISSION_DENIED"});continue;}
      const idem=runKey(r);
      let j;
      try{usable();j=run.jobId===null?jobs.submit({idempotencyKey:idem,...copy(c)}):jobs.status(run.jobId);}
      catch(e){blocked.push({id,code:["JOB_STORE_FULL","PERMISSION_DENIED","JOB_STORE_UNAVAILABLE","JOB_NOT_FOUND","JOB_RETIRED","IDEMPOTENCY_CONFLICT"].includes(e?.code)?e.code:"JOB_UNAVAILABLE"});continue;}
      if(!key(j?.id)||j.key!==idem||j.method!==c.method||JSON.stringify(j.params)!==JSON.stringify(c.params)||(run.jobId!==null&&j.id!==run.jobId))fail("JOB_MISMATCH");
      if(j.state==="queued"||j.state==="running"){if(run.jobId===null)edit(id,x=>{x.run.jobId=j.id;});continue;}
      if(!terminals.has(j.state)||j.state==="stopped")fail("JOB_MISMATCH");
      edit(id,x=>{if(j.state!=="succeeded"||x.run.step===x.steps.length-1)finish(x,j.state);else{x.run.step++;x.run.jobId=null;}});
    }
    return {blocked,...snapshot()};
  }
  // Таймер только после явного arm. Он ставит задания, но никогда не запускает executor.
  function startPolling(ms=1000,onError=()=>{}){usable();if(!armed)fail("SCHEDULER_PAUSED");if(timer!==null)fail("SCHEDULER_BUSY");
    if(!num(ms)||ms<1000||ms>60000||typeof onError!=="function")fail("INVALID_INTERVAL");
    timer=setInterval(()=>{try{tick();}catch(e){pause();try{Promise.resolve(onError(e?.code==="EVENT_GAP"?"EVENT_GAP":"SCHEDULER_STOPPED")).catch(()=>{});}catch{}}},ms);timer.unref?.();}
  function close(){if(closed)return;pause();closed=true;fs.closeSync(fd);fs.unlinkSync(lock);}
  return Object.freeze({add,enable,snapshot,retentionReferences,arm,pause,tick,startPolling,close});
}
module.exports={openScheduler,MAX_RULES,MAX_STEPS,MIN_INTERVAL};
