"use strict";
const {BridgeError,errorCode}=require("./protocol.js");
const {compileWorkflow}=require("./workflow-model.js");
const {randomUUID}=require("node:crypto");
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,k)=>record(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const key=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const digest=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const fail=c=>{throw new BridgeError(c);};
const methods=Object.freeze({
  "overview":"automation.status","definitions":"workflow.list","runs":"workflow.runs","runHistory":"workflow.history",
  "runDetail":"workflow.run.status","jobs":"job.list","jobHistory":"job.history","jobDetail":"job.status",
  "jobEvents":"job.events","cancelJob":"job.cancel","enable":"workflow.enable","remove":"workflow.remove",
  "start":"workflow.start","stop":"workflow.stop"
});
const extraCodes=new Set(["LEGACY_SCHEDULER_BUSY","RETENTION_FULL","INVALID_RETENTION","INVALID_CLOCK"]);
const safe=e=>extraCodes.has(e?.code)?e.code:errorCode(new BridgeError(e?.code));
// Только main/worker. confirm - доверенный нативный диалог, не renderer callback.
// Не регистрирует IPC и не передает renderer сервис, токен или диспетчер.
function createOwnerConsole({guard,dispatch,runtime,control,confirm,externalGrants,externalEnabled}){
  if(typeof guard!=="function"||typeof dispatch!=="function"||typeof confirm!=="function")fail("INVALID_PARAMS");
  const grants=[...externalGrants];let active=false,disposed=false;
  function check(){if(disposed)fail("SESSION_CHANGED");guard();}
  async function rpc(method,params={}){check();const result=await dispatch({method,params});check();return result;}
  async function consent(info){check();const answer=await confirm(Object.freeze({...info}));check();if(answer!==true)fail("CANCELLED");}
  async function invoke(action,params={}){
    try{
      check();if(active)fail("BUSY");
      if(typeof action!=="string"||!record(params))fail("INVALID_PARAMS");
      params=structuredClone(params);active=true;
    }catch(e){return {ok:false,code:safe(e)};}
    try{
      let result;
      if(action==="permissions"){
        if(!exact(params,[]))fail("INVALID_PARAMS");
        const capabilities=await rpc("bridge.capabilities");
        result={externalEnabled,grants:[...grants],jobMethods:capabilities.jobMethods??[],approval:"native-dialog",changes:"reopen-session"};
      }else if(action==="newRequest"){
        if(!exact(params,[]))fail("INVALID_PARAMS");
        result={requestId:randomUUID()};
      }else if(action==="loadDefinition"){
        if(!exact(params,["id"])||!key(params.id))fail("INVALID_PARAMS");
        result=runtime.definition(params.id);
      }else if(action==="validateDefinition"||action==="saveDefinition"){
        if(!exact(params,action==="saveDefinition"?["text","expectedDigest"]:["text"])||
            typeof params.text!=="string"||(action==="saveDefinition"&&params.expectedDigest!==null&&!digest(params.expectedDigest)))fail("INVALID_PARAMS");
        const p=compileWorkflow(params.text);
        result=action==="validateDefinition"?{definition:p.definition,digest:p.digest,nodeCount:p.nodeCount}:
          runtime.importDefinition(JSON.stringify(p.definition),params.expectedDigest);
      }else if(action==="arm"){
        if(!exact(params,["interval"])||!Number.isInteger(params.interval)||params.interval<1000||params.interval>60000)fail("INVALID_PARAMS");
        await consent({kind:"arm",interval:params.interval});
        if(control.status().state!=="paused"||control.status().busy)fail("BUSY");
        control.arm();
        try{result=control.startPolling(params.interval);}catch(e){control.pause();throw e;}
      }else if(action==="pause"){
        if(!exact(params,[]))fail("INVALID_PARAMS");result=control.pause();
      }else if(action==="approval"){
        if(!exact(params,["id","stepId","decision"])||!key(params.id)||typeof params.stepId!=="string"||
            !/^[A-Za-z0-9_-]{1,64}$/.test(params.stepId)||typeof params.decision!=="boolean")fail("INVALID_PARAMS");
        const first=await rpc("workflow.run.status",{id:params.id});
        const step=first.steps.find(s=>s.id===params.stepId&&s.phase==="active"&&typeof s.label==="string");
        if(first.state!=="active"||!step||step.decision!==null)fail("APPROVAL_NOT_PENDING");
        await consent({kind:"approval",runId:first.id,workflowId:first.workflowId,digest:first.digest,
          stepId:step.id,label:step.label,deadline:step.deadline,decision:params.decision});
        const current=await rpc("workflow.run.status",{id:params.id});
        const pending=current.steps.find(s=>s.id===step.id);
        if(current.state!=="active"||current.digest!==first.digest||!pending||
           pending.phase!=="active"||pending.decision!==null||pending.label!==step.label||pending.deadline!==step.deadline)fail("APPROVAL_NOT_PENDING");
        // Синхронный Runtime повторно проверяет срок и состояние. Нет внешнего approval RPC.
        check();const approved=runtime.approve(params.id,params.stepId,params.decision);
        result={id:approved.id,state:approved.state,reason:approved.reason};
      }else if(Object.hasOwn(methods,action)){
        result=await rpc(methods[action],params);
      }else fail("METHOD_NOT_FOUND");
      check();return {ok:true,result:structuredClone(result)};
    }catch(e){return {ok:false,code:safe(e)};}
    finally{active=false;}
  }
  return Object.freeze({invoke,dispose(){disposed=true;}});
}
module.exports={createOwnerConsole};
