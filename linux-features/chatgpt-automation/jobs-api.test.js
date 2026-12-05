"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {openJobs}=require("./jobs.js");
const {jobHandlers}=require("./jobs-api.js");
const {createDispatcher,BridgeError}=require("./protocol.js");
const linux={skip:process.platform!=="linux"};
const request=(method,params={})=>({id:"test",method,params});
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cga-api-"));let jobs,current=true,authorized=true,calls=0;
  t.after(async()=>{try{await jobs?.close();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  jobs=openJobs({root,principal:{accountId:"account",userId:"user"},authorize:()=>current&&authorized,
    execute:async()=>{calls++;return {requested:true};}});
  const handlers=jobHandlers({jobs,guard:()=>{if(!current)throw new BridgeError("SESSION_CHANGED");}});
  const dispatcher=grants=>createDispatcher({handlers,grants});
  return {jobs,dispatcher,revoke(){current=false;},deny(){authorized=false;},calls:()=>calls};
}
const submit=k=>({method:"app.focus",params:{},idempotencyKey:k});
test("job.*: явная регистрация, области доступа и безопасная схема",linux,async t=>{
  const f=fixture(t),ro=f.dispatcher(["jobs.read"]),rw=f.dispatcher(["jobs.read","jobs.write"]);
  await assert.rejects(ro.dispatch(request("job.submit",submit("a"))),{code:"PERMISSION_DENIED"});
  const a=await rw.dispatch(request("job.submit",submit("a")));
  assert.equal(a.state,"queued");assert.equal(a.key,undefined);assert.equal(f.calls(),0);
  assert.deepEqual(await ro.dispatch(request("job.status",{id:a.id})),a);
  await assert.rejects(ro.dispatch(request("job.cancel",{id:a.id})),{code:"PERMISSION_DENIED"});
  await assert.rejects(rw.dispatch(request("job.submit",{...submit("x"),method:"chat.draft"})),{code:"INVALID_PARAMS"});
  await assert.rejects(rw.dispatch(request("job.runNext",{})),{code:"METHOD_NOT_FOUND"});
  assert.equal((await rw.dispatch(request("job.cancel",{id:a.id}))).state,"cancelled");
  await assert.rejects(createDispatcher({grants:["jobs.read"]}).dispatch(request("job.list",{offset:0,limit:10})),{code:"METHOD_NOT_FOUND"});
});
test("проверка сеанса на каждой операции, постановка не обходит разрешение UI",linux,async t=>{
  const f=fixture(t),d=f.dispatcher(["jobs.read","jobs.write"]);f.deny();
  await assert.rejects(d.dispatch(request("job.submit",submit("a"))),{code:"PERMISSION_DENIED"});
  f.revoke();await assert.rejects(d.dispatch(request("job.list",{offset:0,limit:10})),{code:"SESSION_CHANGED"});
  assert.equal(f.calls(),0);
});
test("пагинация событий и списка, результат и повторный ключ",linux,async t=>{
  const f=fixture(t),d=f.dispatcher(["jobs.read","jobs.write"]);
  const a=await d.dispatch(request("job.submit",submit("a")));const b=await d.dispatch(request("job.submit",submit("b")));
  const list=await d.dispatch(request("job.list",{offset:0,limit:1}));assert.equal(list.nextOffset,1);assert.equal(list.total,2);
  assert.equal((await d.dispatch(request("job.list",{offset:1,limit:1}))).items[0].id,b.id);
  await f.jobs.runNext();assert.equal(f.calls(),1);
  assert.deepEqual((await d.dispatch(request("job.result",{id:a.id}))).result,{requested:true});
  assert.equal((await d.dispatch(request("job.submit",submit("a")))).id,a.id);
  const e=await d.dispatch(request("job.events",{after:0,limit:2}));assert.equal(e.cursor,2);assert.equal(e.hasMore,true);
  const next=await d.dispatch(request("job.events",{after:e.cursor,limit:2}));assert.equal(next.cursor,4);assert.equal(next.hasMore,false);
  await assert.rejects(d.dispatch(request("job.events",{after:0,limit:101})),{code:"INVALID_PARAMS"});
  await assert.rejects(d.dispatch(request("job.status",{id:"missing"})),{code:"JOB_NOT_FOUND"});
  await assert.rejects(d.dispatch(request("job.submit",{idempotencyKey:"a",method:"chat.open",params:{conversationId:"x"}})),{code:"IDEMPOTENCY_CONFLICT"});
});
