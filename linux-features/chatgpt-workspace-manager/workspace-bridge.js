"use strict";
const {randomUUID}=require("node:crypto");
const {fail,hash,id}=require("../chatgpt-local-history/archive-model.js");
const {ownerKey,projectObservation}=require("./conversation-state.js");
const {catalogFor}=require("./workspace-policy.js");
const {SOURCE,registration}=require("./workspace-events.js");
const exact=(v,k)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
function bind({identity,workspace,guard}){
  if(typeof guard!=="function")fail("INVALID_WORKSPACE_BRIDGE");
  const who=Object.freeze({accountId:id(identity?.accountId),userId:id(identity?.userId)});
  function check(){guard();if(workspace.ownerKey!==ownerKey(who))fail("OWNER_MISMATCH");}
  check();return {who,check};
}
// Только доверенный host. Нормализованные наблюдения W02 остаются observed.
// Ни renderer, ни CLI/MCP не получают этот интерфейс.
function createWorkspaceObserver({identity,workspace,guard,makeEpoch=randomUUID}={}){
  const {who,check}=bind({identity,workspace,guard}),epoch=makeEpoch();
  let closed=false;
  function observe(input){
    check();if(closed)fail("SESSION_CHANGED");
    if(!exact(input,["threadId","mode","sequence","observation"]))fail("INVALID_OBSERVATION");
    const {threadId,mode,sequence,observation}=input,d=workspace.detail("thread",threadId);
    if(observation?.conversationId!==d.chat.conversationId||observation?.projectId!==d.chat.cloudProjectId)fail("OBSERVATION_UNAVAILABLE");
    const projection=projectObservation({identity:who,observation,catalog:catalogFor(d.effectivePolicy)});
    check();
    const r=workspace.transact({revision:d.revision,commands:[{type:"workspace_observe",threadId,epoch,sequence,mode,projection}]});
    check();return r;
  }
  return Object.freeze({observe,close(){closed=true;}});
}
// Явное подключение владельцем. Не запускает таймер, workflow или job.
// Дренирование после перезапуска допускается только явным вызовом доверенного host;
// автоматическая реакция на backlog остается запрещенной до W08.
function createWorkspaceEventPump({enabled=false,identity,workspace,bus,guard}={}){
  if(enabled!==true)fail("WORKSPACE_BRIDGE_DISABLED");
  const {who,check:workspaceCheck}=bind({identity,workspace,guard});
  const busOwner=hash(JSON.stringify([who.accountId,who.userId]));
  let closed=false,busy=false,blocked=null;
  function check(){if(closed)fail("SESSION_CHANGED");workspaceCheck();if(bus.ownerKey!==busOwner)fail("OWNER_MISMATCH");}
  check();const publisher=bus.publisher(SOURCE);
  function drainOne(){
    check();if(busy)fail("BUSY");if(blocked)fail(blocked);busy=true;
    try{
      const out=workspace.eventOutbox(),last=bus.sourceStatus(SOURCE).last;
      if(last!==out.acked&&!(out.next&&last===out.acked+1))fail("WORKSPACE_SOURCE_GAP");
      if(!out.next)return {state:"idle",pending:0,acked:out.acked};
      check();
      // При потере ack повторяем только идентичный sourceSeq. Event Bus сверяет
      // name/tag и возвращает прежнюю квитанцию либо EVENT_EXPIRED/CONFLICT.
      const receipt=publisher.publish(out.next);check();
      workspace.transact({revision:out.revision,commands:[{type:"workspace_event_ack",receipt}]});check();
      return {state:"published",pending:out.pending-1,acked:receipt.sourceSeq};
    }catch(e){
      if(["WORKSPACE_SOURCE_GAP","EVENT_EXPIRED","EVENT_CONFLICT","SOURCE_GAP","WORKSPACE_EVENT_RECEIPT_MISMATCH"].includes(e?.code))blocked=e.code;
      throw e;
    }finally{busy=false;}
  }
  function read(after=0,limit=64){
    check();if(blocked)fail(blocked);const batch=bus.read(after,limit);check();
    if(batch.gap){blocked="EVENT_GAP";fail("EVENT_GAP");}
    return {...batch,events:batch.events.filter(e=>e.source===SOURCE)};
  }
  function inspect(event){
    check();if(blocked)fail(blocked);
    if(!Number.isSafeInteger(event?.seq)||event.seq<1)fail("INVALID_WORKSPACE_EVENT");
    const batch=bus.read(event.seq-1,1);
    if(batch.gap){blocked="EVENT_GAP";fail("EVENT_GAP");}
    const actual=batch.events[0];
    if(!actual||JSON.stringify(actual)!==JSON.stringify(event))fail("WORKSPACE_EVENT_RECEIPT_MISMATCH");
    const result=workspace.inspectEvent(actual);check();return result;
  }
  return Object.freeze({drainOne,read,inspect,status(){check();return {...workspace.eventOutbox(),blocked};},close(){closed=true;}});
}
module.exports={registration,createWorkspaceObserver,createWorkspaceEventPump};
