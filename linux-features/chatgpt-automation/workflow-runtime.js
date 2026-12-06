"use strict";

const fs=require("node:fs"),path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const {compileWorkflow,initialContext,selectBranch,resolveAction,applyAssignment}=require("./workflow-model.js");
const {isCalendarSlot,nextCalendarSlot,calendarDue}=require("./calendar.js");
const {openArchive}=require("./archive.js");

const MAX_RULES=8,MAX_RUNS=32,MAX_BYTES=1024*1024,MAX_WAIT=30*86400000;
const KEY=/^[A-Za-z0-9_-]{1,128}$/;
const key=v=>typeof v==="string"&&KEY.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash("sha256").update(v).digest("hex"),copy=v=>structuredClone(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};
const terminals=new Set(["succeeded","failed","unknown","cancelled","stopped"]);
const outcomes=new Set(["failed","unknown","cancelled","stopped"]);
const reasons=new Set(["STOP_REQUESTED","STOP_STEP","APPROVAL_REJECTED","APPROVAL_TIMEOUT","EVENT_TIMEOUT","EVENT_GAP",
  "INVALID_TARGET","PERMISSION_DENIED","JOB_FAILED","JOB_CANCELLED","JOB_UNKNOWN","JOB_MISMATCH","JOB_RETIRED","JOB_NOT_FOUND","IDEMPOTENCY_CONFLICT"]);
const archivable=r=>terminals.has(r.state)&&r.state!=="unknown";
const receiptOf=r=>({id:r.id,workflowId:r.workflowId,digest:r.digest,slot:typeof r.slot==="number"?r.slot:null,state:r.state,reason:r.reason,startedAt:r.startedAt,updatedAt:r.updatedAt});
const validReceipt=r=>exact(r,["id","workflowId","digest","slot","state","reason","startedAt","updatedAt"])&&key(r.id)&&key(r.workflowId)&&typeof r.digest==="string"&&/^[0-9a-f]{64}$/.test(r.digest)&&(r.slot===null||num(r.slot))&&archivable(r)&&(r.state==="succeeded"?r.reason===null:reasons.has(r.reason))&&num(r.startedAt)&&num(r.updatedAt);
const jobTerminal=new Set(["succeeded","failed","cancelled","unknown"]);
const live=r=>r.state==="active"||r.state==="stopping";
const branchLists=n=>n.type==="if"?[n.then,n.else]:[...n.cases.map(c=>c.steps),n.default];
function nodeIndex(plan){
  const nodes=new Map();
  function walk(list){for(const n of list){nodes.set(n.id,n);
    if(n.type==="sequence")walk(n.steps);
    if(n.type==="if"||n.type==="switch")for(const b of branchLists(n))walk(b);
    if(n.type==="parallel")for(const b of n.branches)walk(b);
  }}
  walk(plan.definition.steps);return nodes;
}
function runId(owner,plan,slot){return "wf-"+hash(JSON.stringify([owner,plan.definition.id,plan.digest,plan.definition.trigger.type,slot]));}
function jobKey(run,stepId){return "wfjob-"+hash(JSON.stringify([run.id,stepId]));}
function stateOf(run,id){return run.steps.find(s=>s.id===id);}
function validContext(plan,ctx){
  if(!exact(ctx,["variables","event"])||!exact(ctx.variables,plan.definition.variables.map(v=>v.name)))return false;
  try{initialContext(plan,ctx.event);}catch{return false;}
  return plan.definition.variables.every(v=>{
    const x=ctx.variables[v.name];
    return v.type==="string"?typeof x==="string"&&Buffer.byteLength(x)<=256:
      v.type==="integer"?Number.isSafeInteger(x):typeof x==="boolean";
  });
}
function compileDefinitions(definitions){
  if(!Array.isArray(definitions)||definitions.length>MAX_RULES)fail("INVALID_WORKFLOW_CONFIG");
  const plans=new Map();
  for(const text of definitions){const plan=compileWorkflow(text),id=plan.definition.id;
    if(plans.has(id))fail("WORKFLOW_EXISTS");plans.set(id,{plan,nodes:nodeIndex(plan)});
  }
  return plans;
}
const definitionTexts=plans=>[...plans.values()].map(({plan})=>JSON.stringify(plan.definition));
const disabledRule=plan=>({id:plan.definition.id,digest:plan.digest,enabled:false,nextAt:null,eventAfter:0});
function validate(data,plans,owner){
  const bad=()=>fail("INVALID_WORKFLOW_STORE");
  if(!exact(data,["cursor","rules","runs","definitions"])||!num(data.cursor)||!Array.isArray(data.rules)||
      data.rules.length!==plans.size||!Array.isArray(data.runs)||data.runs.length>MAX_RUNS||
      !Array.isArray(data.definitions)||JSON.stringify(data.definitions)!==JSON.stringify(definitionTexts(plans)))bad();
  const ruleIds=new Set(),runIds=new Set(),activeIds=new Set();
  for(const r of data.rules){
    if(!exact(r,["id","digest","enabled","nextAt","eventAfter"])||ruleIds.has(r.id)||typeof r.enabled!=="boolean")bad();
    const p=plans.get(r.id);if(!p||r.digest!==p.plan.digest)fail("WORKFLOW_DEFINITION_CHANGED");
    const type=p.plan.definition.trigger.type;
    if(type==="manual"&&r.enabled)bad();
    if((type==="interval"||type==="calendar")&&r.enabled?
        (type==="calendar"?!isCalendarSlot(r.nextAt):!num(r.nextAt)):r.nextAt!==null)bad();
    if(type==="event"? !num(r.eventAfter):r.eventAfter!==0)bad();
    ruleIds.add(r.id);
  }
  for(const r of data.runs){
    if(!exact(r,["id","workflowId","digest","slot","context","state","outcome","reason","startedAt","updatedAt","steps"])||
        runIds.has(r.id)||!num(r.startedAt)||!num(r.updatedAt)||(!live(r)&&!terminals.has(r.state))||
        (r.state==="stopping"?!outcomes.has(r.outcome):r.outcome!==null)||
        (r.state==="active"||r.state==="succeeded"?r.reason!==null:!reasons.has(r.reason)))bad();
    const p=plans.get(r.workflowId);if(!p||r.digest!==p.plan.digest)fail("WORKFLOW_DEFINITION_CHANGED");
    const type=p.plan.definition.trigger.type;
    if((type==="manual"?!key(r.slot):type==="calendar"?!isCalendarSlot(r.slot):!num(r.slot))||r.id!==runId(owner,p.plan,r.slot)||!validContext(p.plan,r.context)||
        (type==="event"&&r.context.event.seq!==r.slot)||!Array.isArray(r.steps)||r.steps.length>p.plan.nodeCount)bad();
    if(live(r)){if(activeIds.has(r.workflowId))bad();activeIds.add(r.workflowId);}
    runIds.add(r.id);const ids=new Set();
    for(const s of r.steps){
      if(!exact(s,["id","phase","branch","deadline","cursor","jobId","decision"])||ids.has(s.id)||
          !["active","done","abandoned"].includes(s.phase)||(!live(r)&&s.phase==="active")||
          (r.state==="active"&&s.phase==="abandoned"))bad();
      const n=p.nodes.get(s.id);if(!n)bad();ids.add(s.id);
      if(["if","switch"].includes(n.type)?!num(s.branch)||s.branch>=branchLists(n).length:s.branch!==null)bad();
      if(["delay","wait_event","approval"].includes(n.type)?!num(s.deadline):s.deadline!==null)bad();
      if(n.type==="wait_event"?!num(s.cursor):s.cursor!==null)bad();
      if(n.type==="action"?(s.jobId!==null&&!key(s.jobId))||(s.phase==="done"&&s.jobId===null):s.jobId!==null)bad();
      if(n.type==="approval"?(s.decision!==null&&typeof s.decision!=="boolean")||
          (s.phase==="done"&&s.decision!==true):s.decision!==null)bad();
    }
  }
  return data;
}
function privateDir(dir,create=false){
  if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("UNSAFE_WORKFLOW_STORE");
}
function read(file,owner,archive){
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==="ENOENT")return null;throw e;}
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_BYTES)fail("UNSAFE_WORKFLOW_STORE");
    const b=Buffer.alloc(MAX_BYTES+1);let n=0;
    while(n<b.length){const size=fs.readSync(fd,b,n,b.length-n,null);if(!size)break;n+=size;}
    let x;try{if(n>MAX_BYTES)throw Error();x=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,n)));}
    catch{fail("INVALID_WORKFLOW_STORE");}
    const v3=x?.version===3;if(v3&&!archive)fail("ARCHIVE_REQUIRED");
    if(v3&&!x.checkpoint)fail("INVALID_ARCHIVE");
    if(!exact(x,v3?["version","owner","data","checkpoint","digest"]:["version","owner","data","digest"])||
      ![1,2,3].includes(x.version)||x.owner!==owner||x.digest!==hash(JSON.stringify(v3?[x.data,x.checkpoint]:x.data)))fail("INVALID_WORKFLOW_STORE");
    return x;
  }finally{fs.closeSync(fd);}
}
function write(dir,file,owner,data,archive){
  const checkpoint=archive?.checkpoint();
  const text=JSON.stringify(archive?{version:3,owner,data,checkpoint,digest:hash(JSON.stringify([data,checkpoint]))}:
    {version:2,owner,data,digest:hash(JSON.stringify(data))});
  if(Buffer.byteLength(text)>MAX_BYTES)fail("WORKFLOW_STORE_FULL");
  const tmp=path.join(dir,".workflow-"+randomUUID());let fd,created=false;
  try{
    fd=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,file);const d=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}

// Владелец передает неизменяемые определения, общий Job Engine и Event Bus одного principal.
// Никаких внешних обработчиков, таймеров, вызовов executor или автоматического arm.
function openWorkflowRuntime({root,principal,definitions,jobs,bus,guard,authorize,clock=Date.now,archiveBytes}={}){
  if(process.platform!=="linux"||typeof root!=="string"||!path.isAbsolute(root)||!key(principal?.accountId)||!key(principal?.userId)||
      (definitions!==undefined&&(!Array.isArray(definitions)||definitions.length>MAX_RULES))||typeof guard!=="function"||typeof authorize!=="function"||
      !["submit","status","lookupKey","cancel"].every(k=>typeof jobs?.[k]==="function")||typeof bus?.read!=="function")fail("INVALID_WORKFLOW_CONFIG");
  const identity=Object.freeze({accountId:principal.accountId,userId:principal.userId});
  const owner=hash(JSON.stringify([identity.accountId,identity.userId]));
  if(jobs.ownerKey!==owner||bus.ownerKey!==owner)fail("ACCOUNT_MISMATCH");
  let plans=compileDefinitions(definitions??[]);
  guard();privateDir(root);const dir=path.join(root,owner);privateDir(dir,true);
  const file=path.join(dir,"workflows.json"),lock=path.join(dir,".workflows.lock");let fd;
  try{fd=fs.openSync(lock,"wx",0o600);}catch(e){if(e.code==="EEXIST")fail("WORKFLOW_BUSY");throw e;}
  let data,archive,armed=false,closed=false,poisoned=false,busy=false;
  function usable(){if(closed||poisoned)fail("WORKFLOW_UNAVAILABLE");guard();}
  function operation(fn){usable();if(busy)fail("WORKFLOW_BUSY");busy=true;try{return fn();}finally{busy=false;}}
  function now(){const t=clock();if(!num(t)||t>Number.MAX_SAFE_INTEGER-MAX_WAIT)fail("INVALID_CLOCK");return t;}
  function head(){usable();const p=bus.read(0,1);if(!num(p.head))fail("INVALID_EVENT_PAGE");return p.head;}
  function commit(next,nextPlans=plans){
    usable();validate(next,nextPlans,owner);
    try{write(dir,file,owner,next,archive);data=next;plans=nextPlans;}catch{poisoned=true;armed=false;fail("WORKFLOW_UNAVAILABLE");}
  }
  function edit(fn){const next=copy(data);fn(next);commit(next);}
  function rule(id,d=data){const r=d.rules.find(x=>x.id===id);if(!r)fail("WORKFLOW_NOT_FOUND");return r;}
  function run(id,d=data){const r=d.runs.find(x=>x.id===id);if(!r)fail(archive?.byId(id)?"RUN_RETIRED":"RUN_NOT_FOUND");return r;}
  function planFor(r){return plans.get(r.workflowId).plan;}
  function editRun(id,fn){edit(d=>{const r=run(id,d);fn(r);r.updatedAt=now();});}
  function addRun(d,p,slot,event){
    if(d.runs.length>=MAX_RUNS)fail("WORKFLOW_STORE_FULL");
    const id=runId(owner,p,slot),t=now();
    if(d.runs.some(r=>r.id===id)||archive?.byId(id))fail("WORKFLOW_SLOT_CONFLICT");
    const r={id,workflowId:p.definition.id,digest:p.digest,slot,context:initialContext(p,event),state:"active",
      outcome:null,reason:null,startedAt:t,updatedAt:t,steps:[]};
    d.runs.push(r);return id;
  }
  function hasActive(d,id){return d.runs.some(r=>r.workflowId===id&&live(r));}
  function activeEventRules(d){return d.rules.filter(r=>r.enabled&&plans.get(r.id).plan.definition.trigger.type==="event");}
  try{
    if(archiveBytes!==undefined)archive=openArchive({parent:dir,owner,kind:"runs",maxBytes:archiveBytes,valid:validReceipt});
    const previous=read(file,owner,archive);
    function recover(next,nextPlans=plans){
      validate(next,nextPlans,owner);
      if(archive){
        for(const r of next.runs)if(!archivable(r)&&archive.byId(r.id))fail("INVALID_ARCHIVE");
        archive.verify(previous?.checkpoint??null,next.runs.filter(archivable).map(receiptOf));
        next.runs=next.runs.filter(r=>!archive.byId(r.id));
      }
      commit(next,nextPlans);
    }
    if(!previous){
      recover({cursor:head(),rules:[...plans.values()].map(({plan})=>disabledRule(plan)),runs:[],definitions:definitionTexts(plans)});
    }else if(previous.version===1){
      // Для v1 исходные определения обязательны: их digest сверяет validate.
      if(definitions===undefined)fail("WORKFLOW_DEFINITIONS_REQUIRED");
      if(!exact(previous.data,["cursor","rules","runs"]))fail("INVALID_WORKFLOW_STORE");
      recover({...previous.data,definitions:definitionTexts(plans)});
    }else{
      const stored=compileDefinitions(previous.data?.definitions);
      for(const [id,p] of plans)if(stored.get(id)?.plan.digest!==p.plan.digest)fail("WORKFLOW_DEFINITION_CHANGED");
      recover(previous.data,stored);
    }
  }catch(e){fs.closeSync(fd);fs.unlinkSync(lock);throw e;}

  function arm(){return operation(()=>{armed=true;});}
  function pause(){return operation(()=>{armed=false;});}
  function requireArmed(){if(!armed)fail("WORKFLOW_PAUSED");}
  function snapshot(){usable();const {cursor,rules,runs}=data;return {armed,cursor,rules:copy(rules),runs:copy(runs)};}
  function definition(id){
    usable();rule(id);const p=plans.get(id).plan;
    return {id,digest:p.digest,definition:copy(p.definition)};
  }
  function importDefinition(text,expectedDigest=null){return operation(()=>{
    if(expectedDigest!==null&&(typeof expectedDigest!=="string"||! /^[0-9a-f]{64}$/.test(expectedDigest)))fail("INVALID_WORKFLOW");
    const plan=compileWorkflow(text),id=plan.definition.id,old=plans.get(id)?.plan;
    // Идентичный повтор безопасен, в том числе после потерянного ответа.
    if(old?.digest===plan.digest)return copy(rule(id));
    if(old){
      if(expectedDigest!==old.digest)fail("WORKFLOW_DEFINITION_CHANGED");
      if(rule(id).enabled||data.runs.some(r=>r.workflowId===id))fail("WORKFLOW_IN_USE");
    }else{
      if(expectedDigest!==null)fail("WORKFLOW_NOT_FOUND");
      if(plans.size>=MAX_RULES)fail("WORKFLOW_STORE_FULL");
    }
    const nextPlans=new Map(plans);nextPlans.set(id,{plan,nodes:nodeIndex(plan)});
    const next=copy(data),r=disabledRule(plan);
    if(old)next.rules[next.rules.findIndex(x=>x.id===id)]=r;else next.rules.push(r);
    next.definitions=definitionTexts(nextPlans);commit(next,nextPlans);return copy(r);
  });}
  function removeDefinition(id,expectedDigest){return operation(()=>{
    const r=rule(id);
    if(expectedDigest!==r.digest)fail("WORKFLOW_DEFINITION_CHANGED");
    if(r.enabled||data.runs.some(x=>x.workflowId===id))fail("WORKFLOW_IN_USE");
    const nextPlans=new Map(plans);nextPlans.delete(id);
    const next=copy(data);next.rules=next.rules.filter(x=>x.id!==id);
    next.definitions=definitionTexts(nextPlans);commit(next,nextPlans);return {id,removed:true};
  });}
  function status(id){usable();return copy(run(id));}
  function enable(id,value){return operation(()=>{
    if(typeof value!=="boolean")fail("INVALID_WORKFLOW");
    const r=rule(id),p=plans.get(id).plan,t=p.definition.trigger;
    if(t.type==="manual")fail("INVALID_TRIGGER");if(r.enabled===value)return copy(r);
    const after=value&&t.type==="event"?head():0;
    let nextAt=null;
    const last=data.runs.filter(x=>x.workflowId===id).map(x=>typeof x.slot==="number"?x.slot:0);
    const floor=Math.max(now(),archive?.maxSlot(id,p.digest)??0,...last);
    if(value&&t.type==="interval")nextAt=floor+t.everyMs;
    if(value&&t.type==="calendar"){
      // При откате часов повторное включение не создает уже сохраненный слот.
      nextAt=nextCalendarSlot(t,floor);
    }
    edit(d=>{const x=rule(id,d);
      if(value&&t.type==="event"&&!activeEventRules(d).length)d.cursor=after;
      x.enabled=value;x.eventAfter=after;x.nextAt=nextAt;
    });return copy(rule(id));
  });}
  function start(id,requestId){return operation(()=>{
    requireArmed();rule(id);const p=plans.get(id).plan;
    if(p.definition.trigger.type!=="manual"||!key(requestId))fail("INVALID_TRIGGER");
    const rid=runId(owner,p,requestId),prior=data.runs.find(r=>r.id===rid);
    if(prior)return copy(prior);
    if(archive?.byId(rid))fail("RUN_RETIRED");
    if(hasActive(data,id))fail("WORKFLOW_BUSY");
    edit(d=>addRun(d,p,requestId,null));return copy(run(rid));
  });}
  function triggerEvents(){
    if(!activeEventRules(data).length)return;
    const page=bus.read(data.cursor,64);
    if(page.gap)fail("EVENT_GAP");
    if(!page.events.length)return;
    // Cursor и новые запуски фиксируются одной транзакцией. Переполнение не теряет события.
    edit(d=>{
      for(const e of page.events){
        if(e.seq!==d.cursor+1)fail("EVENT_GAP");d.cursor=e.seq;
        for(const r of activeEventRules(d)){
          const p=plans.get(r.id).plan,t=p.definition.trigger;
          if(e.seq<=r.eventAfter||e.name!==t.name||(t.tag!==null&&e.tag!==t.tag)||
            (t.source!==undefined&&e.source!==t.source)||hasActive(d,r.id))continue;
          addRun(d,p,e.seq,{seq:e.seq,name:e.name,tag:e.tag,...(t.source!==undefined?{source:e.source}:{})});
        }
      }
      if(d.cursor!==page.cursor)fail("INVALID_EVENT_PAGE");
    });
  }
  function triggerSchedules(){
    const t=now();
    if(!data.rules.some(r=>r.enabled&&r.nextAt!==null&&r.nextAt<=t))return;
    edit(d=>{
      for(const r of d.rules){
        if(!r.enabled||r.nextAt===null||r.nextAt>t)continue;
        const p=plans.get(r.id).plan,trigger=p.definition.trigger;
        let slot;
        if(trigger.type==="calendar"){
          const due=calendarDue(trigger,r.nextAt,t);slot=due.slot;r.nextAt=due.nextAt;
        }else{
          const every=trigger.everyMs;slot=r.nextAt+Math.floor((t-r.nextAt)/every)*every;r.nextAt=slot+every;
        }
        if(slot!==null&&!hasActive(d,r.id))addRun(d,p,slot,null);
      }
    });
  }
  function createStep(id,n,extra={}){
    editRun(id,r=>{r.steps.push({id:n.id,phase:"active",branch:null,deadline:null,cursor:null,jobId:null,decision:null,...extra});});
  }
  function stepEdit(id,stepId,fn){editRun(id,r=>fn(stateOf(r,stepId)));}
  function done(id,n,extra={}){stepEdit(id,n.id,s=>Object.assign(s,extra,{phase:"done"}));}
  function beginStop(id,outcome,reason){
    editRun(id,r=>{r.state="stopping";r.outcome=outcome;r.reason=reason;});
  }
  function validJob(j,r,n,c,bound){
    return j&&key(j.id)&&j.key===jobKey(r,n.id)&&j.method===c.method&&JSON.stringify(j.params)===JSON.stringify(c.params)&&
      (bound===null||j.id===bound)&&(["queued","running"].includes(j.state)||jobTerminal.has(j.state));
  }
  function action(id,n,blocked){
    const r=run(id),p=planFor(r);let c;
    try{c=resolveAction(p,n.id,r.context);}catch{beginStop(id,"failed","INVALID_TARGET");return false;}
    usable();
    let allowed=false;try{allowed=authorize(copy(c),identity)===true;}catch{}
    if(!allowed){beginStop(id,"failed","PERMISSION_DENIED");return false;}
    if(!stateOf(run(id),n.id))createStep(id,n); // Долговечное намерение до submit.
    const s=stateOf(run(id),n.id);let j;
    try{
      usable();
      j=s.jobId===null?jobs.submit({idempotencyKey:jobKey(r,n.id),...c}):jobs.status(s.jobId);
    }catch(e){
      if(e?.code==="PERMISSION_DENIED"){beginStop(id,"failed","PERMISSION_DENIED");return false;}
      if(["JOB_RETIRED","JOB_NOT_FOUND","IDEMPOTENCY_CONFLICT"].includes(e?.code)){beginStop(id,"unknown",e.code);return false;}
      blocked.push({runId:id,stepId:n.id,code:e?.code==="JOB_STORE_FULL"?"JOB_STORE_FULL":"JOB_UNAVAILABLE"});return false;
    }
    if(!validJob(j,r,n,c,s.jobId)){beginStop(id,"unknown","JOB_MISMATCH");return false;}
    if(s.jobId===null)stepEdit(id,n.id,x=>{x.jobId=j.id;});
    if(j.state==="succeeded"){done(id,n);return true;}
    if(j.state==="failed")beginStop(id,"failed","JOB_FAILED");
    else if(j.state==="cancelled")beginStop(id,"cancelled","JOB_CANCELLED");
    else if(j.state==="unknown")beginStop(id,"unknown","JOB_UNKNOWN");
    return false;
  }
  function listDone(id,list){return list.every(n=>stateOf(run(id),n.id)?.phase==="done");}
  function advanceList(id,list,blocked){
    for(const n of list){if(run(id).state!=="active"||!advance(id,n,blocked))return false;}
    return true;
  }
  function advance(id,n,blocked){
    let s=stateOf(run(id),n.id);
    if(s?.phase==="done")return true;
    if(n.type==="action")return action(id,n,blocked);
    if(!s){
      const p=planFor(run(id)),ctx=run(id).context;
      let extra={};
      if(n.type==="if"||n.type==="switch")extra.branch=branchLists(n).indexOf(selectBranch(p,n.id,ctx));
      if(n.type==="delay")extra.deadline=now()+n.ms;
      if(n.type==="wait_event"||n.type==="approval")extra.deadline=now()+n.timeoutMs;
      if(n.type==="wait_event")extra.cursor=head(); // Только события после регистрации.
      createStep(id,n,extra);s=stateOf(run(id),n.id);
    }
    switch(n.type){
      case "set":{
        // Присваивание и завершение шага атомарны.
        editRun(id,r=>{r.context=applyAssignment(planFor(r),n.id,r.context);stateOf(r,n.id).phase="done";});return true;
      }
      case "sequence":if(!advanceList(id,n.steps,blocked))return false;break;
      case "if":case "switch":if(!advanceList(id,branchLists(n)[s.branch],blocked))return false;break;
      case "parallel":{
        let slots=n.maxConcurrency;
        for(const b of n.branches){
          if(listDone(id,b))continue;
          if(slots===0)break;
          if(!advanceList(id,b,blocked))slots--;
          if(run(id).state!=="active")return false;
        }
        if(!n.branches.every(b=>listDone(id,b)))return false;break;
      }
      case "delay":if(now()<s.deadline)return false;break;
      case "approval":
        if(now()>=s.deadline)beginStop(id,"failed","APPROVAL_TIMEOUT");
        return false;
      case "wait_event":{
        if(now()>=s.deadline){beginStop(id,"failed","EVENT_TIMEOUT");return false;}
        const page=bus.read(s.cursor,64);
        if(page.gap){beginStop(id,"failed","EVENT_GAP");return false;}
        const found=page.events.find(e=>e.name===n.name&&(n.tag===null||e.tag===n.tag)&&
          (n.source===undefined||e.source===n.source));
        if(found){done(id,n,{cursor:found.seq});return true;}
        if(page.cursor!==s.cursor)stepEdit(id,n.id,x=>{x.cursor=page.cursor;});
        return false;
      }
      case "stop":
        editRun(id,r=>{stateOf(r,n.id).phase="done";r.state="stopping";r.outcome="stopped";r.reason="STOP_STEP";});return false;
      default:fail("INVALID_STEP");
    }
    done(id,n);return true;
  }
  function markAbandoned(id,n,j,unknownReason=null){
    editRun(id,r=>{
      const s=stateOf(r,n.id);s.phase="abandoned";if(j)s.jobId=j.id;
      if(unknownReason){r.outcome="unknown";r.reason=unknownReason;}
    });
  }
  function drain(id,blocked){
    // Состояние stopping уже опубликовано. Новые задачи после него не создаются.
    for(const entry of run(id).steps.filter(s=>s.phase==="active")){
      const r=run(id),n=plans.get(r.workflowId).nodes.get(entry.id);
      if(n.type!=="action")continue;
      let c,j;
      try{c=resolveAction(planFor(r),n.id,r.context);}catch{markAbandoned(id,n,null,"JOB_MISMATCH");continue;}
      try{
        usable();j=entry.jobId===null?jobs.lookupKey(jobKey(r,n.id)):jobs.status(entry.jobId);
        if(j===null&&entry.jobId===null){markAbandoned(id,n,null);continue;}
        if(!validJob(j,r,n,c,entry.jobId)){markAbandoned(id,n,null,"JOB_MISMATCH");continue;}
        if(entry.jobId===null)stepEdit(id,n.id,s=>{s.jobId=j.id;});
        if(j.state==="queued"||j.state==="running"){
          usable();j=jobs.cancel(j.id);
          if(!validJob(j,r,n,c,stateOf(run(id),n.id).jobId)){markAbandoned(id,n,null,"JOB_MISMATCH");continue;}
        }
      }catch(e){
        if(poisoned)throw e;
        if(["JOB_RETIRED","JOB_NOT_FOUND","IDEMPOTENCY_CONFLICT"].includes(e?.code)){markAbandoned(id,n,null,e.code);continue;}
        blocked.push({runId:id,stepId:n.id,code:"JOB_UNAVAILABLE"});continue;
      }
      if(jobTerminal.has(j.state))markAbandoned(id,n,j,j.state==="unknown"?"JOB_UNKNOWN":null);
    }
    const r=run(id),nodes=plans.get(r.workflowId).nodes;
    if(r.steps.some(s=>s.phase==="active"&&nodes.get(s.id).type==="action"))return;
    editRun(id,x=>{
      for(const s of x.steps)if(s.phase==="active")s.phase="abandoned";
      x.state=x.outcome;x.outcome=null;
    });
  }
  function approve(id,stepId,decision){return operation(()=>{
    requireArmed();if(typeof decision!=="boolean")fail("INVALID_APPROVAL");
    const r=run(id),n=plans.get(r.workflowId).nodes.get(stepId),s=stateOf(r,stepId);
    if(r.state!=="active"||n?.type!=="approval"||s?.phase!=="active")fail("APPROVAL_NOT_PENDING");
    if(now()>=s.deadline)beginStop(id,"failed","APPROVAL_TIMEOUT");
    else if(decision)done(id,n,{decision:true});
    else editRun(id,x=>{stateOf(x,stepId).decision=false;x.state="stopping";x.outcome="cancelled";x.reason="APPROVAL_REJECTED";});
    if(run(id).state==="stopping")drain(id,[]);
    return copy(run(id));
  });}
  function stop(id){return operation(()=>{
    const r=run(id);
    if(r.state==="active")beginStop(id,"stopped","STOP_REQUESTED");
    if(run(id).state==="stopping")drain(id,[]);
    return copy(run(id));
  });}
  function tick(){return operation(()=>{
    requireArmed();const blocked=[];
    for(const r of data.runs.filter(r=>r.state==="stopping"))drain(r.id,blocked);
    triggerEvents();triggerSchedules();
    for(const id of data.runs.filter(r=>r.state==="active").map(r=>r.id)){
      usable();const p=planFor(run(id));
      if(advanceList(id,p.definition.steps,blocked))editRun(id,r=>{r.state="succeeded";});
      else if(run(id).state==="stopping")drain(id,blocked);
    }
    return {blocked,...snapshot()};
  });}
  function archiveCompleted({before,limit=16}={}){return operation(()=>{
    if(!archive)fail("ARCHIVE_REQUIRED");
    if(!num(before)||!Number.isInteger(limit)||limit<1||limit>MAX_RUNS)fail("INVALID_RETENTION");
    const selected=data.runs.filter(r=>archivable(r)&&r.updatedAt<before).sort((a,b)=>a.updatedAt-b.updatedAt).slice(0,limit);
    if(selected.length){
      try{archive.append(selected.map(receiptOf));}catch(e){if(e?.code!=="ARCHIVE_FULL"){poisoned=true;armed=false;}throw e;}
      const ids=new Set(selected.map(r=>r.id));edit(d=>{d.runs=d.runs.filter(r=>!ids.has(r.id));});
    }
    return {retiredIds:selected.map(r=>r.id),archive:archive.stats()};
  });}
  function history(offset=0,limit=32){
    usable();if(!num(offset)||!Number.isInteger(limit)||limit<1||limit>32)fail("INVALID_WORKFLOW");
    return archive?archive.page(offset,limit):{items:[],total:0,nextOffset:null};
  }
  function storage(){usable();return {live:data.runs.length,archive:archive?.stats()??null};}
  function retentionReferences(){
    usable();const ids=[],keys=[];
    for(const r of data.runs.filter(live)){
      const nodes=plans.get(r.workflowId).nodes;
      for(const s of r.steps)if(s.phase==="active"&&nodes.get(s.id).type==="action"){
        if(s.jobId!==null)ids.push(s.jobId);keys.push(jobKey(r,s.id));
      }
    }
    return {ids,keys};
  }
  function close(){if(closed)return;if(busy)fail("WORKFLOW_BUSY");armed=false;closed=true;fs.closeSync(fd);fs.unlinkSync(lock);}
  return Object.freeze({ownerKey:owner,arm,pause,enable,start,tick,approve,stop,status,snapshot,definition,importDefinition,removeDefinition,archiveCompleted,history,storage,retentionReferences,close});
}
module.exports={openWorkflowRuntime,MAX_RULES,MAX_RUNS};
