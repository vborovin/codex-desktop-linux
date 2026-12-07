"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const w=require("./workspace-model.js"),m=require("../chatgpt-local-history/archive-model.js");
const {createSimulationSession}=require("./auto-simulation.js");
const identity={accountId:"account",userId:"user"},owner=w.ownerKey(identity),start=Date.UTC(2026,11,6,9);
const cfg={enabled:true,maxChain:5,intervalMs:30000,hourly:10,durationMs:3600000};
function fixture(config=cfg){
 let s=w.initial(owner),now=start,seq=0,serial=0,revoked=false,gap=false;
 const all=[],guard=()=>{if(revoked)m.fail("SESSION_CHANGED");};
 const store={ownerKey:owner,autoView:id=>w.autoView(s,id),eventOutbox:()=>w.eventOutbox(s),transact({revision,commands}){guard();s=w.apply(s,owner,commands,revision);return {revision:s.revision};}};
 const tx=(...commands)=>store.transact({revision:s.revision,commands});
 const bus={ownerKey:m.hash(JSON.stringify([identity.accountId,identity.userId])),sourceStatus:()=>({last:all.length}),
   read(after,limit){const events=all.filter(e=>e.seq>after).slice(0,limit);return {head:all.length,gap,events,cursor:events.at(-1)?.seq??after};}};
 const make=()=>createSimulationSession({identity,workspace:store,bus,guard,clock:()=>now,makeId:()=>"id-"+(++serial),enabled:true});
 const observe=(status="continue",mode="delta",transport="completed")=>{
   const i=seq++,ref="chat",branchHeadId="a"+i,userMessageId="u"+i,messageId=branchHeadId,textDigest=m.hash("text"+i);
   const p={ownerKey:owner,conversationId:ref,projectId:null,title:"CORE",branchHeadId,observedAt:new Date(now).toISOString(),
     freshness:"observed",transport,archive:null,answer:transport==="completed"?{messageId,userMessageId,textDigest,format:"text_parts",
       key:m.hash(JSON.stringify([owner,ref,null,branchHeadId,userMessageId,messageId,textDigest]))}:null,
     semantic:transport==="completed"?{kind:"classified",reason:null,status,parserVersion:1,summary:"Сводка",next:null,progress:null}:
       {kind:"unsupported_content",reason:"TURN_NOT_COMPLETED",status:"unclassified",parserVersion:1,summary:null,next:null,progress:null},actionable:false};
   tx({type:"workspace_observe",threadId:"flow",epoch:mode==="baseline"&&i>0?"new":"epoch",sequence:mode==="baseline"?0:i,mode,projection:p});
 };
 const drain=()=>{while(store.eventOutbox().next){const out=store.eventOutbox(),receipt={seq:all.length+1,source:"workspace",...out.next,at:now};all.push(receipt);tx({type:"workspace_event_ack",receipt});}};
 tx({type:"register",conversationId:"chat",projectId:null,title:"CORE",folderId:null});
 tx({type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:w.chatKey(owner,"chat"),conversationRevision:0});
 observe("continue","baseline");tx({type:"auto_config",threadId:"flow",config});
 return {tx,make,observe,drain,view:()=>store.autoView("flow"),advance:n=>now+=n,now:()=>now,state:()=>s,
   unpause:()=>tx({type:"auto_pause",paused:false}),revoke:()=>{revoked=true;},gap:()=>{gap=true;}};
}
function ready(f){f.unpause();const session=f.make();session.arm("flow",true);return session;}
function answer(f,s,status="continue",ms=30000){f.advance(ms);f.observe(status);f.drain();return s.step("flow");}
function finish(f,s,outcome="simulated"){const i=f.view().unresolved[0];return s.finish("flow",i.id,outcome);}
test("W08: пауза по умолчанию, явный arm, старые события не исполняются",()=>{
 const f=fixture(),s=f.make();assert.equal(f.view().paused,true);assert.equal(f.view().liveAvailable,false);
 assert.throws(()=>s.arm("flow",true),{code:"AUTO_NOT_AVAILABLE"});f.unpause();
 assert.throws(()=>s.arm("flow",false),{code:"AUTO_NOT_AVAILABLE"});
 f.advance(30000);f.observe();assert.throws(()=>s.arm("flow",true),{code:"AUTO_BACKLOG"});f.drain();
 s.arm("flow",true);assert.equal(s.step("flow").history.length,0);
 const v=answer(f,s);assert.equal(v.unresolved.length,1);assert.equal(v.unresolved[0].state,"reserved");
 assert.equal(finish(f,s).history[0].state,"simulated");assert.equal(f.view().liveAvailable,false);
});
test("W08: наследуемый лимит, последовательный счетчик, без повтора ответа",()=>{
 const f=fixture();f.tx({type:"policy_set",scope:"global",id:null,policy:{statuses:[],templates:[],automationDisabled:false,maxContinuations:2}});
 const s=ready(f);answer(f,s);finish(f,s);answer(f,s);finish(f,s);
 assert.equal(f.view().lastRun.reason,"CHAIN_LIMIT");assert.equal(f.view().history.length,2);
 assert.throws(()=>s.step("flow"),{code:"AUTO_DISARMED"});
});
test("W08: интервал, ручные статусы и истечение срока останавливают цепочку",()=>{
 const f=fixture(),s=ready(f);answer(f,s);finish(f,s);answer(f,s,"continue",1000);assert.equal(f.view().lastRun.reason,"INTERVAL_LIMIT");
 const g=fixture(),t=ready(g);answer(g,t,"needs_build");assert.equal(g.view().lastRun.reason,"MANUAL_REQUIRED");assert.equal(g.view().history.length,0);
 const h=fixture({...cfg,durationMs:60000}),u=ready(h);answer(h,u,"continue",60000);assert.equal(h.view().lastRun.reason,"EXPIRED");
});
test("W08: неопределенный исход и потеря сеанса требуют ручной сверки",()=>{
 const f=fixture(),s=ready(f);answer(f,s);finish(f,s,"unknown");const i=f.view().unresolved[0];
 s.close();const t=f.make();assert.throws(()=>t.step("flow"),{code:"AUTO_DISARMED"});assert.throws(()=>t.arm("flow",true),{code:"AUTO_NOT_AVAILABLE"});
 f.tx({type:"auto_reconcile",id:i.id,at:f.now(),confirmed:true});assert.equal(f.view().history[0].state,"reconciled");
 t.arm("flow",true);assert.equal(t.step("flow").history.length,1);
});
test("W08: пауза, изменение политики, новый baseline и gap отзывают разрешение",()=>{
 const f=fixture(),s=ready(f);answer(f,s);f.tx({type:"auto_pause",paused:true});assert.throws(()=>finish(f,s),{code:"AUTO_DISARMED"});
 assert.equal(f.view().unresolved.length,1);
 const g=fixture(),t=ready(g);g.tx({type:"policy_set",scope:"global",id:null,policy:{statuses:[],templates:[],automationDisabled:true,maxContinuations:0}});
 assert.equal(g.view().lastRun.reason,"POLICY_CHANGED");assert.throws(()=>t.step("flow"),{code:"AUTO_DISARMED"});
 const h=fixture(),u=ready(h);h.advance(30000);h.observe("continue","baseline");assert.equal(h.view().lastRun.reason,"SOURCE_CHANGED");
 const j=fixture(),v=ready(j);j.gap();assert.throws(()=>v.step("flow"),{code:"EVENT_GAP"});assert.equal(j.view().lastRun.reason,"USER_STOP");
});
test("W08: часовой лимит, часы и отказ от расширенных шаблонов",()=>{
 const f=fixture({...cfg,hourly:1}),s=ready(f);answer(f,s);finish(f,s);answer(f,s);assert.equal(f.view().lastRun.reason,"HOURLY_LIMIT");
 const g=fixture(),t=ready(g);answer(g,t);g.advance(-1);assert.throws(()=>finish(g,t),{code:"AUTO_CLOCK_ROLLBACK"});
 const h=fixture();h.tx({type:"policy_set",scope:"global",id:null,policy:{statuses:[],templates:[{status:"continue",text:"Продолжай {{thread.title}}"}],automationDisabled:false,maxContinuations:5}});
 const u=ready(h);answer(h,u);assert.equal(h.view().lastRun.reason,"TEMPLATE_REQUIRES_REVIEW");
});
test("W08: завершение не подтверждает отправку, старый индекс и строгая схема",()=>{
 const f=fixture();assert.throws(()=>f.tx({type:"auto_config",threadId:"flow",config:{...cfg,maxChain:6}}),{code:"INVALID_AUTO_CONFIG"});
 const s=ready(f);answer(f,s);assert.throws(()=>finish(f,s,"sent"),{code:"INVALID_AUTO_INTENT"});assert.equal(finish(f,s).history[0].state,"simulated");
 f.revoke();assert.throws(()=>s.step("flow"),{code:"SESSION_CHANGED"});
 const old=w.initial(owner);w.validate(old,owner);
 const broken=JSON.parse(JSON.stringify(f.state()));broken.automation.intents[0].id=m.hash("wrong");assert.throws(()=>w.validate(broken,owner),{code:"INVALID_AUTO_STATE"});
});
