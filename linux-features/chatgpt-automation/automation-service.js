"use strict";

const fs=require("node:fs"),path=require("node:path");
const {createHash}=require("node:crypto");
const {openJobs}=require("./jobs.js");
const {MIN_BUDGET,MAX_BUDGET}=require("./archive.js");
const {openEventBus}=require("./event-bus.js");
const {openEventSource,sourceRegistration}=require("./event-sources.js");
const {openWorkflowRuntime}=require("./workflow-runtime.js");
const {jobHandlers}=require("./jobs-api.js");
const {workflowHandlers}=require("./workflow-api.js");
const {createDispatcher,BridgeError}=require("./protocol.js");

const SCOPES=new Set(["bridge.read","ui.navigate","jobs.read","jobs.write",
  "workflow.read","workflow.manage","workflow.run","workflow.approve"]);
const MAX_SOURCES=8;
const key=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const hash=v=>createHash("sha256").update(v).digest("hex");
const copy=v=>structuredClone(v);
const fail=code=>{throw new BridgeError(code);};
const sourceCodes=new Set(["SOURCE_BUSY","SOURCE_UNAVAILABLE","SOURCE_CONFIG_CHANGED","SOURCE_SEQUENCE_MISMATCH",
  "SOURCE_RECEIPT_MISMATCH","SOURCE_CHANGED_DURING_READ","SOURCE_TOO_LARGE","UNSAFE_SOURCE_PATH","INVALID_MAILBOX_SNAPSHOT",
  "GIT_SOURCE_UNAVAILABLE","INVALID_GIT_ROOT","INVALID_GIT_HEAD","EVENT_EXPIRED","EVENT_CONFLICT","EVENT_STORE_FULL",
  "EVENT_STORE_UNAVAILABLE","PERMISSION_DENIED","SOURCE_GAP"]);
const cycleCodes=new Set(["EVENT_GAP","WORKFLOW_STORE_FULL","WORKFLOW_UNAVAILABLE","WORKFLOW_PAUSED","WORKFLOW_BUSY",
  "WORKFLOW_SLOT_CONFLICT","CALENDAR_SEARCH_LIMIT","INVALID_CLOCK","JOB_STORE_UNAVAILABLE","PERMISSION_DENIED","BUSY",
  "SESSION_CHANGED","CANCELLED","LEGACY_SCHEDULER_BUSY","ARCHIVE_FULL","ARCHIVE_UNAVAILABLE","INVALID_ARCHIVE","ARCHIVE_REQUIRED"]);
const safe=(e,allowed,fallback)=>allowed.has(e?.code)?e.code:fallback;

// Доверенный владелец подтверждает конфигурацию и grants до вызова. Это не Electron adapter.
// Внешний каталог намеренно не содержит прямых UI-команд, arm, tick или runNext.
async function openAutomationService({enabled=false,root,principal,definitions,sources=[],grants=["bridge.read"],
  guard,watchRevoke,authorize,execute,jobMethods=["app.focus"],clock=Date.now,serve=false,runtimeDir,audit,retention,ownerUi}={}){
  if(enabled!==true)fail("PERMISSION_DENIED");
  if(process.platform!=="linux"||typeof root!=="string"||!path.isAbsolute(root)||!key(principal?.accountId)||!key(principal?.userId)||
      !Array.isArray(sources)||sources.length>MAX_SOURCES||!Array.isArray(grants)||!grants.length||
      grants.some(x=>!SCOPES.has(x))||new Set(grants).size!==grants.length||
      typeof guard!=="function"||typeof watchRevoke!=="function"||typeof authorize!=="function"||
      typeof execute!=="function"||typeof clock!=="function"||typeof serve!=="boolean")fail("INVALID_PARAMS");
  if(retention!==undefined&&(!retention||typeof retention!=="object"||Array.isArray(retention)||
      Object.keys(retention).some(k=>!["archiveBytes","keepJobs","keepRuns"].includes(k))))fail("INVALID_PARAMS");
  const policy=retention===undefined?null:{archiveBytes:retention.archiveBytes??64*1024*1024,keepJobs:retention.keepJobs??64,keepRuns:retention.keepRuns??16};
  if(policy&&(!Number.isSafeInteger(policy.archiveBytes)||policy.archiveBytes<MIN_BUDGET||policy.archiveBytes>MAX_BUDGET||
      !Number.isInteger(policy.keepJobs)||policy.keepJobs<0||policy.keepJobs>128||
      !Number.isInteger(policy.keepRuns)||policy.keepRuns<0||policy.keepRuns>16))fail("INVALID_PARAMS");
  if(ownerUi!==undefined&&(!ownerUi||typeof ownerUi.confirm!=="function"||
      Object.keys(ownerUi).length!==1||grants.includes("workflow.approve")))fail("INVALID_PARAMS");
  const confirmOwner=ownerUi?.confirm;
  const configs=copy(sources),registrations=configs.map(sourceRegistration);
  if(new Set(registrations.map(s=>s.id)).size!==registrations.length)fail("INVALID_PARAMS");
  if(!Array.isArray(jobMethods)||jobMethods.some(m=>!["app.focus","chat.open"].includes(m))||new Set(jobMethods).size!==jobMethods.length)fail("INVALID_PARAMS");
  const supported=Object.freeze([...jobMethods]);
  const approved=[...grants],allowed=new Set(approved);
  const identity=Object.freeze({accountId:principal.accountId,userId:principal.userId});
  const owner=hash(JSON.stringify([identity.accountId,identity.userId]));
  const account=path.join(root,owner);
  let jobs,bus,runtime,server,unsubscribe,consoleOwner,opening=true,revoked=false,closing=false,closed=false;
  let armed=false,polling=false,timer=null,cycle=null,closePromise=null,lastCycle=null,lastError=null;
  let pollingGeneration=0,lastRetention=null;
  const watchers=[];
  const health=new Map(configs.map(c=>[c.id,{id:c.id,type:c.type,state:"not-polled",code:null}]));
  function clearPolling(){polling=false;pollingGeneration++;if(timer!==null){clearTimeout(timer);timer=null;}}
  function disarm(){armed=false;clearPolling();}
  function revoke(){
    if(revoked||closed)return;
    revoked=true;disarm();
    // Не закрываем хранилище изнутри синхронного guard/commit.
    if(!opening)Promise.resolve().then(()=>close()).catch(()=>{});
  }
  function sessionGuard(signal){
    if(signal?.aborted)fail("CANCELLED");
    if(revoked)fail("SESSION_CHANGED");
    if(closing||closed)fail("CANCELLED");
    try{guard();}catch{revoke();fail("SESSION_CHANGED");}
    if(revoked)fail("SESSION_CHANGED");
  }
  function assertLegacyIdle(){
    if(fs.existsSync(path.join(account,".scheduler.lock")))fail("LEGACY_SCHEDULER_BUSY");
  }
  function commandAllowed(command,who){
    sessionGuard();
    if(who?.accountId!==identity.accountId||who?.userId!==identity.userId||
        !allowed.has("ui.navigate")||!supported.includes(command?.method))return false;
    return authorize(copy(command),identity)===true;
  }
  async function runCommand(command,{signal,principal:who}){
    sessionGuard(signal);
    if(!commandAllowed(command,who))fail("PERMISSION_DENIED");
    sessionGuard(signal);
    const result=await execute(copy(command),{signal,principal:identity});
    sessionGuard(signal);return result;
  }
  function diagnostics(){
    // Не выдаются пути, определения, токены, параметры заданий или произвольные ошибки.
    return {state:closed?"closed":closing?"closing":revoked?"revoked":armed?"armed":"paused",
      polling,busy:cycle!==null,lastCycle:copy(lastCycle),lastError,retention:copy(lastRetention),sources:[...health.values()].map(copy)};
  }
  async function close(){
    if(closePromise)return closePromise;
    closing=true;disarm();
    closePromise=Promise.resolve().then(async()=>{
      let failed=false;
      consoleOwner?.dispose();
      try{unsubscribe?.();}catch{failed=true;}
      unsubscribe=null;
      // Сначала закрываем вход и прерываем исполнителя, затем ждем завершения цикла.
      const pending=[];
      for(const obj of [server,jobs])if(obj){
        try{pending.push(Promise.resolve(obj.close()));}catch{failed=true;}
      }
      if(cycle)pending.push(cycle.catch(()=>{}));
      const results=await Promise.allSettled(pending);
      if(results.some(r=>r.status==="rejected"))failed=true;
      for(const obj of [runtime,...watchers.map(w=>w.source).reverse(),bus])if(obj){
        try{await obj.close();}catch{failed=true;}
      }
      closed=true;
      if(failed)fail("UNAVAILABLE");
    });
    return closePromise;
  }
  function arm(){
    sessionGuard();if(cycle)fail("BUSY");assertLegacyIdle();
    if(armed)return diagnostics();
    runtime.arm();armed=true;lastError=null;return diagnostics();
  }
  function pause(){
    sessionGuard();disarm();runtime.pause();return diagnostics();
  }
  function maintain(){
    if(!policy)return;
    sessionGuard();assertLegacyIdle();
    if(fs.existsSync(path.join(account,"scheduler.json")))fail("LEGACY_SCHEDULER_BUSY");
    // Высокая отметка не зависит от возраста и освобождает место перед новым запуском.
    const before=Number.MAX_SAFE_INTEGER;
    const runs=runtime.storage().live-policy.keepRuns;
    const count=jobs.storage().live-policy.keepJobs;
    if(runs>0)runtime.archiveCompleted({before,limit:Math.min(runs,32)});
    if(count>0)jobs.archiveCompleted({before,limit:Math.min(count,256),references:runtime.retentionReferences()});
    lastRetention={jobs:jobs.storage(),runs:runtime.storage()};
  }
  function tick(){
    sessionGuard();if(!armed)fail("WORKFLOW_PAUSED");if(cycle)fail("BUSY");
    cycle=Promise.resolve().then(async()=>{
      sessionGuard();if(!armed)return diagnostics();
      assertLegacyIdle();maintain();
      let published=0,sourceErrors=0;
      for(const {id,source} of watchers){
        sessionGuard();if(!armed)return diagnostics();
        try{
          const r=source.poll();if(r.state==="published")published++;
          health.set(id,{...health.get(id),state:r.state,code:null});
        }catch(e){
          sessionGuard();sourceErrors++;
          health.set(id,{...health.get(id),state:"error",code:safe(e,sourceCodes,"SOURCE_READ_FAILED")});
        }
      }
      sessionGuard();if(!armed)return diagnostics();
      const progress=runtime.tick();
      sessionGuard();if(!armed)return diagnostics();
      // Единственный драйвер FIFO. Вызов tick не выполняет прямые команды.
      const job=await jobs.runNext();
      if(closing||revoked||closed)return diagnostics();
      sessionGuard();
      lastCycle={at:clock(),published,sourceErrors,blocked:progress.blocked.length,job:job?.state??null};
      lastError=null;
      return diagnostics();
    }).catch(e=>{
      if(!closing&&!revoked&&!closed){
        disarm();lastError=safe(e,cycleCodes,"UNAVAILABLE");
        try{runtime.pause();}catch{}
      }
      fail(revoked?"SESSION_CHANGED":closing?"CANCELLED":lastError??"UNAVAILABLE");
    }).finally(()=>{cycle=null;});
    return cycle.then(()=>diagnostics());
  }
  function startPolling(ms=1000){
    sessionGuard();if(!armed)fail("WORKFLOW_PAUSED");
    if(polling||cycle)fail("BUSY");
    if(!Number.isSafeInteger(ms)||ms<1000||ms>60000)fail("INVALID_PARAMS");
    polling=true;const generation=++pollingGeneration;
    const valid=()=>polling&&armed&&!closing&&!revoked&&generation===pollingGeneration;
    function schedule(){
      if(!valid())return;
      timer=setTimeout(async()=>{
        if(!valid())return;
        timer=null;
        // Ручной tick может уже идти. Не запускаем второй цикл и не накапливаем таймеры.
        try{if(!cycle)await tick();}catch{
          if(valid()){disarm();try{runtime.pause();}catch{}}
        }
        schedule();
      },ms);timer.unref?.();
    }
    schedule();return diagnostics();
  }
  function stopPolling(){sessionGuard();clearPolling();return diagnostics();}
  function archiveCompleted({before,limit=64}={}){
    sessionGuard();if(cycle||armed)fail("BUSY");
    assertLegacyIdle();
    // Закрытый Scheduler v1 может иметь сохраненные ссылки. Без миграции их не удаляем.
    if(fs.existsSync(path.join(account,"scheduler.json")))fail("LEGACY_SCHEDULER_BUSY");
    const refs=runtime.retentionReferences();
    sessionGuard();return jobs.archiveCompleted({before,limit,references:refs});
  }
  try{
    sessionGuard();
    unsubscribe=watchRevoke(revoke);
    if(typeof unsubscribe!=="function")fail("INVALID_PARAMS");
    sessionGuard();assertLegacyIdle();
    if(policy&&fs.existsSync(path.join(account,"scheduler.json")))fail("LEGACY_SCHEDULER_BUSY");
    jobs=openJobs({root,principal:identity,authorize:commandAllowed,execute:runCommand,clock,archiveBytes:policy?.archiveBytes});
    bus=openEventBus({root,principal:identity,sources:registrations,guard:sessionGuard,clock});
    for(const config of configs){
      const source=openEventSource({root,principal:identity,config,bus,guard:sessionGuard});
      watchers.push({id:config.id,source});
    }
    runtime=openWorkflowRuntime({root,principal:identity,definitions,jobs,bus,guard:sessionGuard,
      authorize:commandAllowed,clock,archiveBytes:policy?.archiveBytes});
    if(policy)lastRetention={jobs:jobs.storage(),runs:runtime.storage()};
    const handlers={
      "automation.status":(_,ctx)=>{sessionGuard(ctx.signal);return diagnostics();},
      ...jobHandlers({jobs,guard:sessionGuard}),
      ...workflowHandlers({runtime,guard:sessionGuard})
    };
    const dispatcher=createDispatcher({grants:approved,audit,handlers,jobMethods:supported});
    if(confirmOwner){
      const {createOwnerConsole}=require("./owner-console.js");
      const local=createDispatcher({grants:["bridge.read","jobs.read","jobs.write","workflow.read","workflow.manage","workflow.run",...(allowed.has("ui.navigate")?["ui.navigate"]:[])],
        audit,handlers,jobMethods:supported});
      consoleOwner=createOwnerConsole({guard:sessionGuard,dispatch:local.dispatch,runtime,
        control:{arm,pause,startPolling,status:diagnostics},confirm:confirmOwner,externalGrants:approved,externalEnabled:serve});
    }
    // Даже встроенные bridge.status/capabilities привязаны к текущей сессии.
    const guardedDispatcher=Object.freeze({dispatch(request,signal){sessionGuard(signal);return dispatcher.dispatch(request,signal);}});
    if(serve){
      const {startServer}=require("./server.js");
      server=await startServer({runtimeDir,dispatcher:guardedDispatcher,enabled:true});
    }
    sessionGuard();opening=false;
    return Object.freeze({ownerKey:owner,dispatcher:guardedDispatcher,ownerConsole:consoleOwner??null,
      endpoint:server?Object.freeze({socketPath:server.socketPath,tokenPath:server.tokenPath}):null,
      arm,pause,tick,startPolling,stopPolling,archiveCompleted,status:diagnostics,close});
  }catch(e){
    opening=false;try{await close();}catch{}throw e;
  }
}
module.exports={openAutomationService,MAX_SOURCES};
