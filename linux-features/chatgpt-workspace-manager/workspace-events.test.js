"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const w=require("./workspace-model.js"),m=require("../chatgpt-local-history/archive-model.js");
const {registration,createWorkspaceObserver,createWorkspaceEventPump}=require("./workspace-bridge.js");
const identity={accountId:"account",userId:"user"},owner=w.ownerKey(identity),k=id=>w.chatKey(owner,id);
const date=i=>new Date(Date.UTC(2026,11,6,9,0,i)).toISOString(),F="\x60\x60\x60";
const wsp=status=>"Ответ\n\n"+F+"work-status-v1\n"+JSON.stringify({wsp:1,status,summary:"Сводка",next:null,progress:null})+"\n"+F;
function observation(i,status="continue",transport="completed",answer=i){
  const u="u"+answer,a="a"+answer;
  return {conversationId:"chat",projectId:null,eligible:true,temporary:false,completeness:"full",branchHeadId:a,
    messageId:a,textComplete:true,transport,observedAt:date(i),payload:{conversation_id:"chat",title:"CORE",current_node:a,mapping:{
      [u]:{id:u,parent:null,children:[a],message:{id:u,author:{role:"user"},content:{content_type:"text",parts:["Вопрос"]}}},
      [a]:{id:a,parent:u,children:[],message:{id:a,author:{role:"assistant"},content:{content_type:"text",parts:[wsp(status)]}}}}}};
}
function fixture(){
  let s=w.initial(owner),revoked=false,failAck=false,epoch=0;
  const guard=()=>{if(revoked)m.fail("SESSION_CHANGED");};
  const store={ownerKey:owner,detail:(kind,id)=>w.detail(s,kind,id),eventOutbox:()=>w.eventOutbox(s),inspectEvent:e=>w.inspectEvent(s,e),
    transact({revision,commands}){guard();if(failAck&&commands[0].type==="workspace_event_ack"){failAck=false;m.fail("REVISION_CONFLICT");}
      s=w.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const tx=(...commands)=>store.transact({revision:s.revision,commands});
  tx({type:"register",conversationId:"chat",projectId:null,title:"CORE",folderId:null});
  tx({type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:k("chat"),conversationRevision:0});
  let observer;
  const restart=()=>{observer?.close();observer=createWorkspaceObserver({identity,workspace:store,guard,makeEpoch:()=>"epoch-"+(++epoch)});};
  restart();
  return {store,guard,tx,state:()=>s,restart,failAck:()=>{failAck=true;},revoke:()=>{revoked=true;},
    observe:(seq,o,mode=seq===0?"baseline":"delta")=>observer.observe({threadId:"flow",mode,sequence:seq,observation:o})};
}
function fakeBus(){
  const all=[];let last=0;
  return {ownerKey:m.hash(JSON.stringify([identity.accountId,identity.userId])),
    sourceStatus:()=>({last}),publisher(id){assert.equal(id,"workspace");return {publish(input){
      assert.deepEqual(Object.keys(input),["sourceSeq","name","tag"]);
      if(input.sourceSeq<=last){const old=all.find(x=>x.sourceSeq===input.sourceSeq);if(!old)m.fail("EVENT_EXPIRED");
        if(old.name!==input.name||old.tag!==input.tag)m.fail("EVENT_CONFLICT");return old;}
      if(input.sourceSeq!==last+1)m.fail("SOURCE_GAP");
      const e={seq:++last,source:id,...input,at:1};all.push(e);return e;
    }};},read(after,limit){return {cursor:Math.min(last,after+limit),head:last,oldest:1,gap:false,hasMore:after+limit<last,events:all.filter(e=>e.seq>after).slice(0,limit)};},
    all,lose(){all.length=0;},gap(){this.read=()=>({gap:true,events:[]});},advance(){last+=2;}};
}
const pump=(f,b,enabled=true)=>createWorkspaceEventPump({enabled,identity,workspace:f.store,bus:b,guard:f.guard});
test("W07: baseline, дубликат, generating и новый ответ; только переходы наблюдения",()=>{
  const f=fixture();f.observe(0,observation(0));assert.equal(f.store.eventOutbox().pending,0);
  f.observe(1,observation(1,"continue","generating",1));assert.equal(f.store.eventOutbox().pending,0);
  const o=observation(2,"needs_context","completed",1);f.observe(2,o);const revision=f.state().revision;
  f.observe(2,o);assert.equal(f.state().revision,revision);
  assert.deepEqual(f.state().events.pending.map(x=>x.name),registration().names.slice(0,3));
  f.observe(3,observation(3,"needs_context","completed",1));assert.equal(f.store.eventOutbox().pending,3);
  f.observe(4,observation(4,"continue","failed",2));f.observe(5,observation(5,"continue","failed",2));
  assert.equal(f.store.eventOutbox().pending,4);
  f.restart();f.observe(0,observation(6,"continue","completed",3));assert.equal(f.store.eventOutbox().pending,4);
  assert.throws(()=>f.observe(2,observation(7)),{code:"OBSERVATION_GAP"});
  assert.equal(f.store.eventOutbox().pending,4);
});
test("W07: импорт, ручные статусы и обычный ingest не создают события",()=>{
  const f=fixture();f.observe(0,observation(0));
  const d=f.store.detail("thread","flow");f.tx({type:"override",id:d.chat.id,revision:d.chat.revision,answerKey:d.chat.projection.answer.key,status:"needs_context"});
  assert.equal(f.store.eventOutbox().pending,0);
  f.tx({type:"ingest",projection:{...d.chat.projection,observedAt:date(1)}});
  assert.equal(f.store.eventOutbox().pending,0);
  assert.throws(()=>f.observe(1,observation(2)),{code:"OBSERVATION_GAP"});
});
test("W07: потерянный ack, идентичный повтор, receipt и проверка актуальности",()=>{
  const f=fixture(),b=fakeBus(),p=pump(f,b);
  f.observe(0,observation(0));f.observe(1,observation(1));
  f.failAck();assert.throws(()=>p.drainOne(),{code:"REVISION_CONFLICT"});
  assert.equal(b.all.length,1);assert.equal(f.store.eventOutbox().acked,0);
  p.close();const q=pump(f,b);assert.equal(q.drainOne().acked,1);assert.equal(b.all.length,1);
  assert.equal(q.drainOne().state,"idle");
  const event=q.read().events[0],intent=q.inspect(event);
  assert.equal(intent.candidate,"continue");assert.equal(intent.reason,"LIVE_ADAPTER_UNAVAILABLE");assert.equal(intent.actionable,false);
  assert.equal(intent.intentKey.length,64);
  const d=f.store.detail("thread","flow");f.tx({type:"override",id:d.chat.id,revision:d.chat.revision,answerKey:d.chat.projection.answer.key,status:"needs_build"});
  assert.equal(q.inspect(event).reason,"STALE_EVENT");
  assert.throws(()=>q.inspect({...event,tag:"other"}),{code:"WORKSPACE_EVENT_RECEIPT_MISMATCH"});
});
test("W07: несовпадение владельца, разрыв sourceSeq, просроченная квитанция и event gap",()=>{
  const f=fixture(),b=fakeBus();
  assert.throws(()=>pump(f,b,false),{code:"WORKSPACE_BRIDGE_DISABLED"});
  assert.throws(()=>pump(f,{...b,ownerKey:owner}),{code:"OWNER_MISMATCH"});
  f.observe(0,observation(0));f.observe(1,observation(1));
  const p=pump(f,b);f.failAck();assert.throws(()=>p.drainOne(),{code:"REVISION_CONFLICT"});b.lose();
  assert.throws(()=>p.drainOne(),{code:"EVENT_EXPIRED"});assert.equal(p.status().blocked,"EVENT_EXPIRED");
  const b2=fakeBus();b2.advance();const q=pump(f,b2);
  assert.throws(()=>q.drainOne(),{code:"WORKSPACE_SOURCE_GAP"});
  const b3=fakeBus(),r=pump(f,b3);b3.gap();assert.throws(()=>r.read(),{code:"EVENT_GAP"});
  assert.throws(()=>r.drainOne(),{code:"EVENT_GAP"});
  f.revoke();assert.throws(()=>r.status(),{code:"SESSION_CHANGED"});
});
test("W07: политика и состояние потока проверяются повторно, неизвестный эффект не исполняется",()=>{
  const f=fixture(),b=fakeBus(),p=pump(f,b);
  f.tx({type:"policy_set",scope:"global",id:null,policy:{statuses:[],templates:[],automationDisabled:true,maxContinuations:0}});
  f.observe(0,observation(0));f.observe(1,observation(1));p.drainOne();
  assert.equal(p.inspect(b.all[0]).reason,"POLICY_BLOCKED");
  f.tx({type:"policy_set",scope:"global",id:null,policy:null});assert.equal(p.inspect(b.all[0]).reason,"STALE_EVENT");
  assert.equal(p.inspect(b.all[0]).actionable,false);
});
test("W07: старые индексы без events, поврежденная очередь и повтор старой ветки",()=>{
  const f=fixture();assert.equal(f.state().events,undefined);w.validate(f.state(),owner);
  f.observe(0,observation(0));f.observe(1,observation(1));f.observe(2,observation(2,"continue","completed",0));
  assert.equal(f.store.eventOutbox().pending,1);
  const s=JSON.parse(JSON.stringify(f.state()));s.events.pending[0].sourceSeq=9;
  assert.throws(()=>w.validate(s,owner),{code:"INVALID_WORKSPACE_EVENTS"});
});
module.exports={fixture,observation};

test("W07: повторный baseline и смена ревизии потока обесценивают старую квитанцию",()=>{
  const f=fixture(),b=fakeBus(),p=pump(f,b);
  f.observe(0,observation(0));const o=observation(1);f.observe(1,o);p.drainOne();
  assert.equal(p.inspect(b.all[0]).candidate,"continue");
  f.restart();f.observe(0,o);
  assert.equal(p.inspect(b.all[0]).reason,"STALE_EVENT");
  f.observe(1,observation(2));p.drainOne();
  assert.equal(p.inspect(b.all[1]).candidate,"continue");
  const t=f.state().threads[0];
  f.tx({type:"thread_update",id:t.id,revision:t.revision,title:t.title,folderId:null,lifecycle:"paused"});
  const paused=f.state().threads[0];
  f.tx({type:"thread_update",id:t.id,revision:paused.revision,title:t.title,folderId:null,lifecycle:"open"});
  assert.equal(p.inspect(b.all[1]).reason,"STALE_EVENT");
});
