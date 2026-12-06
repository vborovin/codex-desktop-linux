"use strict";
const {randomUUID}=require("node:crypto");
const {fail,hash}=require("../chatgpt-local-history/archive-model.js");
const {ownerKey}=require("./workspace-model.js");
// Явный локальный стенд. Не принимает executor и не подключен к renderer.
// Нет таймеров, очереди отправки, вызовов облачных методов.
function createSimulationSession({identity,workspace,bus,guard,clock=Date.now,makeId=randomUUID,enabled=false}={}){
 if(enabled!==true||typeof guard!=="function")fail("AUTO_DISARMED");
 const session=makeId(),who=Object.freeze({...identity}),armed=new Map();let closed=false;
 function check(){if(closed)fail("AUTO_DISARMED");guard();
   if(workspace.ownerKey!==ownerKey(who)||bus.ownerKey!==hash(JSON.stringify([who.accountId,who.userId])))fail("OWNER_MISMATCH");}
 function tx(threadId,command){check();const v=workspace.autoView(threadId);const r=workspace.transact({revision:v.revision,commands:[command]});check();return r;}
 function arm(threadId,confirmed){
   check();if(confirmed!==true)fail("AUTO_NOT_AVAILABLE");
   const head=bus.read(0,1).head,out=workspace.eventOutbox();
   // Не включать сеанс при непубликовавшемся backlog.
   if(out.pending!==0||bus.sourceStatus("workspace").last!==out.acked)fail("AUTO_BACKLOG");
   const id=makeId();
   tx(threadId,{type:"auto_arm_simulation",threadId,session,id,after:head,at:clock(),confirmed});
   armed.set(threadId,{cursor:head,id});return workspace.autoView(threadId);
 }
 function step(threadId){
   check();const local=armed.get(threadId);if(!local)fail("AUTO_DISARMED");
   const v=workspace.autoView(threadId);
   if(v.lastRun?.id!==local.id||v.lastRun.state!=="simulation_session_required"){armed.delete(threadId);fail("AUTO_DISARMED");}
   const page=bus.read(local.cursor,64);
   if(page.gap){stop(threadId);fail("EVENT_GAP");}
   // Один ответ на вызов. Старые события других потоков и производные status.changed
   // не являются самостоятельными командами продолжения.
   for(const event of page.events){
     if(event.source!=="workspace"||event.tag!==threadId||!["conversation.answer.completed","conversation.observation.failed"].includes(event.name)){
       local.cursor=event.seq;continue;
     }
     tx(threadId,{type:"auto_consider_simulation",session,event,at:clock()});local.cursor=event.seq;
     return workspace.autoView(threadId);
   }
   local.cursor=page.cursor;return workspace.autoView(threadId);
 }
 function finish(threadId,id,outcome){
   check();const local=armed.get(threadId);if(!local)fail("AUTO_DISARMED");
   const v=workspace.autoView(threadId);if(!v.unresolved.some(i=>i.id===id&&i.runId===local.id))fail("INVALID_AUTO_INTENT");
   tx(threadId,{type:"auto_finish_simulation",id,session,outcome,at:clock()});return workspace.autoView(threadId);
 }
 function stop(threadId){check();tx(threadId,{type:"auto_stop",threadId});armed.delete(threadId);}
 check();return Object.freeze({arm,step,finish,stop,close(){closed=true;armed.clear();}});
}
module.exports={createSimulationSession};
