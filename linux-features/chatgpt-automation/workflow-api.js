"use strict";
const {BridgeError,errorCode}=require("./protocol.js");
const runSummary=r=>({id:r.id,workflowId:r.workflowId,digest:r.digest,state:r.state,reason:r.reason,
  startedAt:r.startedAt,updatedAt:r.updatedAt});
function approvalLabels(definition){
  const labels=new Map();
  function walk(steps){for(const s of steps){
    if(s.type==="approval")labels.set(s.id,s.label);
    if(s.type==="sequence")walk(s.steps);
    if(s.type==="if"){walk(s.then);walk(s.else);}
    if(s.type==="switch"){for(const c of s.cases)walk(c.steps);walk(s.default);}
    if(s.type==="parallel")for(const b of s.branches)walk(b);
  }}
  walk(definition.steps);return labels;
}
// Только доверенный владелец связывает runtime и guard одного principal.
// Выдача workflow.approve означает полномочия подтверждать действия, а не доказательство присутствия человека.
function workflowHandlers({runtime,guard}={}){
  if(typeof guard!=="function"||!["snapshot","status","definition","importDefinition","removeDefinition","enable","start","stop","approve","history"]
    .every(k=>typeof runtime?.[k]==="function"))throw TypeError("Требуется связанный runtime");
  function operation(fn){return (params,{signal})=>{
    try{
      guard(signal);if(signal?.aborted)throw new BridgeError("CANCELLED");
      return fn(params);
    }catch(e){
      throw new BridgeError(errorCode(new BridgeError(e?.code)));
    }
  };}
  function detail(r){
    const labels=approvalLabels(runtime.definition(r.workflowId).definition);
    return {...runSummary(r),outcome:r.outcome,steps:r.steps.map(s=>({...s,
      ...(labels.has(s.id)?{label:labels.get(s.id)}:{})}))};
  }
  return {
    "workflow.status":operation(()=>{
      const s=runtime.snapshot();return {armed:s.armed,cursor:s.cursor,definitions:s.rules.length,
        runs:s.runs.length,active:s.runs.filter(r=>r.state==="active").length,stopping:s.runs.filter(r=>r.state==="stopping").length};
    }),
    "workflow.list":operation(()=>({items:runtime.snapshot().rules.map(r=>({...r,trigger:runtime.definition(r.id).definition.trigger}))})),
    "workflow.export":operation(({id,offset,limit})=>{
      const d=runtime.definition(id),chars=Array.from(JSON.stringify(d.definition));
      if(offset>chars.length)throw new BridgeError("INVALID_PARAMS");
      const end=Math.min(offset+limit,chars.length);
      return {id,digest:d.digest,offset,text:chars.slice(offset,end).join(""),nextOffset:end<chars.length?end:null};
    }),
    "workflow.runs":operation(({offset,limit})=>{
      const all=runtime.snapshot().runs,items=all.slice(offset,offset+limit).map(runSummary);
      return {items,total:all.length,nextOffset:offset+items.length<all.length?offset+items.length:null};
    }),
    "workflow.history":operation(({offset,limit})=>{const p=runtime.history(offset,limit);return {...p,items:p.items.map(runSummary)};}),
    "workflow.run.status":operation(p=>detail(runtime.status(p.id))),
    "workflow.import":operation(p=>runtime.importDefinition(p.text,p.expectedDigest)),
    "workflow.remove":operation(p=>runtime.removeDefinition(p.id,p.expectedDigest)),
    "workflow.enable":operation(p=>runtime.enable(p.id,p.enabled)),
    "workflow.start":operation(p=>runSummary(runtime.start(p.id,p.requestId))),
    "workflow.stop":operation(p=>runSummary(runtime.stop(p.id))),
    "workflow.approve":operation(p=>runSummary(runtime.approve(p.id,p.stepId,p.decision)))
  };
}
module.exports={workflowHandlers};
