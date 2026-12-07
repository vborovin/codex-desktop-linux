"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createLiveReader}=require("./live-status.js");
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  let now=100000,status="IS_STREAMING",detailCount=0,revoked=false,blocked=null,archiveBusy=0,readOnly=false;
  const calls=[],throttle={until:0},target={threadId:"flow",conversationId:"chat",projectId:"g-p-project",conversationRef:"ref",entityRevision:1};
  const store={async invoke(action,params){
    calls.push([action,params]);
    if(action==="liveTarget")return {ok:true,result:target};
    if(action==="liveObserve"){
      if(archiveBusy>0){archiveBusy--;return {ok:false,code:"ARCHIVE_BUSY"};}
      target.archiveBaseline={digest:"saved-digest",capturedAt:new Date(now).toISOString(),matchesProjection:true};
      target.cachedAnswer={key:"saved-answer",classified:true,source:"observed",observedAt:new Date(now).toISOString()};target.localKnown=true;
      if(params.detail.payload.is_read_only)target.closure={reason:"read_only"};
      return {ok:true,result:{closed:!!target.closure,changed:true,answerChecked:!target.closure,archiveSaved:true,archiveDigest:"saved-digest"}};
    }
    assert.fail(action);
  }};
  const adapter={async refreshProjects(){calls.push(["projects"]);},
    async getStreamStatus(id,opts,signal){
      assert.equal(id,"chat");assert.deepEqual(opts,{projectId:"g-p-project"});
      calls.push(["status"]);if(blocked)await blocked(signal);
      if(status instanceof Error)throw status;
      return status;
    },
    async getConversation(id,opts){assert.equal(id,"chat");assert.deepEqual(opts,{projectId:"g-p-project",forceFull:true});detailCount++;
      return {streamStatus:status==="FAILURE"?"FAILURE":"COMPLETE",payload:{title:"PRIVATE RESPONSE",is_read_only:readOnly}};},
    slowDown(){calls.push(["slowDown"]);}};
  const make=()=>createLiveReader({store,client:{},fetchResponse:()=>{},identity:{accountId:"a",userId:"u"},
    lifetime(){},guard(){if(revoked)throw Object.assign(Error("SESSION_CHANGED"),{code:"SESSION_CHANGED"});},
    throttle,clock:()=>now,makeAdapter:()=>adapter});
  return {make,throttle,calls,advance:ms=>{now+=ms;},status:v=>{status=v;},now:()=>now,detailCount:()=>detailCount,
    block:fn=>{blocked=fn;},cached:value=>{target.cachedAnswer=value;target.localKnown=true;target.archiveBaseline={
      digest:"local-digest",capturedAt:new Date(now).toISOString(),matchesProjection:true};},
    busy:n=>{archiveBusy=n;},readOnly:v=>{readOnly=v;},revoke:()=>{revoked=true;}};
}
test("локальный WSP не требует ни stream_status, ни чтения истории, в том числе после перезапуска",async()=>{
  const f=fixture();f.cached({key:"local-answer",classified:true,source:"archive_only"});
  for(const status of ["COMPLETE","IS_STREAMING","FAILURE"]){
    f.status(status);const reader=f.make();
    const r=await reader.step({threadId:"flow"});
    assert.equal(r.result.state,"complete");assert.equal(r.result.answerChecked,false);
    assert.equal(r.result.source,"archive_only");assert.equal(r.result.answerKey,"local-answer");
    f.advance(3600000);
    assert.equal((await reader.step({threadId:"flow"})).result.state,"complete");
    assert.equal((await reader.poll({})).result.state,"idle");reader.revoke();
  }
  assert.equal(f.detailCount(),0);assert.equal(f.calls.filter(c=>["status","projects"].includes(c[0])).length,0);
});
test("неизвестный поток: начальная проверка не блокирует UI, обнаруженная генерация не опрашивается повторно",async()=>{
  const f=fixture(),reader=f.make();
  assert.equal((await reader.poll({})).result.state,"idle");
  assert.equal((await reader.step({threadId:"flow",route:"/other"})).code,"INVALID_PARAMS");
  let release;
  f.block(()=>new Promise(r=>{release=r;}));
  assert.equal((await reader.step({threadId:"flow"})).result.state,"checking");await settle();
  const pending=await reader.poll({});assert.equal(pending.result.state,"checking");
  assert.equal(pending.result.phase,"status");assert.equal(pending.result.startedAt,f.now());
  assert.equal((await reader.step({threadId:"flow"})).code,"BUSY");
  release();await settle();
  const first=(await reader.poll({})).result;
  assert.equal(first.state,"generating");assert.equal(f.detailCount(),0);
  for(let i=0;i<3;i++){f.advance(3600000);f.status("COMPLETE");
    const r=(await reader.step({threadId:"flow"})).result;
    assert.equal(r.state,"generating");assert.equal(r.checkedAt,first.checkedAt);
  }
  assert.equal(f.calls.filter(c=>c[0]==="status").length,1);assert.equal(f.detailCount(),0);
  reader.revoke();
});
test("неизвестный завершенный поток: один снимок, повторные проверки и новый сеанс без сети",async()=>{
  const f=fixture(),reader=f.make();f.status("COMPLETE");f.busy(1);
  await reader.step({threadId:"flow"});await settle();
  assert.equal(f.calls.filter(c=>c[0]==="liveObserve").length,0);
  assert.equal((await reader.poll({})).result.phase,"archive");
  const completed=(await reader.poll({})).result;
  assert.equal(completed.state,"complete");assert.equal(completed.archiveSaved,true);
  assert.equal(completed.answerChecked,true);assert.doesNotMatch(JSON.stringify(completed),/PRIVATE RESPONSE/);
  assert.equal(f.detailCount(),1);
  f.advance(3600000);assert.equal((await reader.step({threadId:"flow"})).result.state,"complete");
  reader.revoke();const next=f.make();
  const local=(await next.step({threadId:"flow"})).result;
  assert.equal(local.answerChecked,false);assert.equal(local.answerKey,"saved-answer");assert.equal(f.detailCount(),1);
  assert.equal(f.calls.filter(c=>c[0]==="status").length,1);next.revoke();
});
test("429 и Retry-After: пауза сохраняется между сеансами, неизвестный статус не считается завершенным",async()=>{
  const f=fixture(),reader=f.make();
  f.status(Object.assign(Error("PRIVATE ERROR"),{status:429,retryAfterMs:120000}));
  await reader.step({threadId:"flow"});await settle();
  const r=await reader.poll({});assert.equal(r.result.state,"cooldown");assert.equal(r.result.retryAt,f.now()+120000);
  assert.doesNotMatch(JSON.stringify(r),/PRIVATE ERROR/);
  reader.revoke();const next=f.make();
  assert.equal((await next.step({threadId:"flow"})).result.state,"cooldown");
  f.advance(120001);f.status(Object.assign(Error("PRIVATE ERROR"),{code:"STREAM_STATUS_UNKNOWN"}));
  await next.step({threadId:"flow"});await settle();
  assert.equal((await next.poll({})).result.state,"unknown");assert.equal(f.detailCount(),0);
  next.revoke();
});
test("отключение и отзыв отменяют запрос, поздний результат не публикуется",async()=>{
  const f=fixture(),reader=f.make();f.status("COMPLETE");
  let signal,release;
  f.block(s=>{signal=s;return new Promise(r=>{release=r;});});
  await reader.step({threadId:"flow"});await settle();reader.cancel();assert.equal(signal.aborted,true);
  release();await settle();assert.equal((await reader.poll({})).result.state,"idle");assert.equal(f.detailCount(),0);
  f.advance(8000);await reader.step({threadId:"flow"});await settle();f.revoke();reader.revoke();
  assert.equal(signal.aborted,true);release();await settle();
  await assert.rejects(reader.poll({}),{code:"SESSION_CHANGED"});
  assert.equal(f.calls.filter(c=>c[0]==="liveObserve").length,0);
});

test("FAILURE с read-only подтверждает закрытие, повторные проверки не обращаются к сети",async()=>{
  const f=fixture(),reader=f.make();f.status("FAILURE");f.readOnly(true);
  await reader.step({threadId:"flow"});await settle();
  assert.equal((await reader.poll({})).result.state,"closed");
  assert.equal(f.detailCount(),1);
  const count=f.calls.filter(c=>c[0]==="status").length;
  f.advance(8000);
  assert.equal((await reader.step({threadId:"flow"})).result.state,"closed");
  assert.equal(f.calls.filter(c=>c[0]==="status").length,count);
  reader.revoke();
});
test("прежний принудительный опрос не поддерживается",async()=>{
  const f=fixture(),reader=f.make();
  assert.equal((await reader.step({threadId:"flow",forceDetail:true})).code,"INVALID_PARAMS");
  assert.equal(f.calls.length,0);reader.revoke();
});
