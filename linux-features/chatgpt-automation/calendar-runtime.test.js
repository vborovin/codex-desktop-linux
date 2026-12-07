"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {openJobs}=require("./jobs.js");
const {openEventBus}=require("./event-bus.js");
const {openWorkflowRuntime}=require("./workflow-runtime.js");
const linux={skip:process.platform!=="linux"};
const ts=s=>Date.parse(s);
const def=(id,cron,timeZone,misfire,steps=[{id:"a",type:"action",method:"app.focus",params:{}}])=>
  JSON.stringify({version:2,id,trigger:{type:"calendar",cron,timeZone,misfire},variables:[],steps});
function fixture(t,definitions,start){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"calendar-runtime-")),principal={accountId:"account",userId:"user"};
  const guard=()=>{},authorize=()=>true;let time=start;const clock=()=>time,clean=[];
  const jobs=openJobs({root,principal,authorize,clock,execute:async()=>({requested:true})});clean.push(()=>jobs.close());
  const bus=openEventBus({root,principal,guard,sources:[],clock});clean.push(()=>bus.close());
  function runtime(){const r=openWorkflowRuntime({root,principal,jobs,bus,guard,authorize,clock,definitions});clean.push(()=>r.close());return r;}
  t.after(async()=>{for(const close of clean.reverse())await close();fs.rmSync(root,{recursive:true,force:true});});
  return {jobs,runtime,set:v=>{time=v;}};
}
test("календарь включается явно, сохраняет nextAt и восстанавливает запуск без дубля",linux,async t=>{
  const f=fixture(t,[def("wf","0 9 * * 1-5","Europe/Tallinn","coalesce")],ts("2026-12-06T12:00:00Z")),r=f.runtime();
  assert.equal(r.snapshot().rules[0].nextAt,null);
  assert.equal(r.enable("wf",true).nextAt,ts("2026-12-07T07:00:00Z"));r.arm();r.tick();assert.equal(r.snapshot().runs.length,0);
  f.set(ts("2026-12-08T07:10:00Z"));r.tick();assert.equal(r.snapshot().runs[0].slot,ts("2026-12-08T07:00:00Z"));
  const id=r.snapshot().runs[0].id;assert.equal(f.jobs.list().length,1);r.close();
  const k=f.runtime();assert.equal(k.snapshot().armed,false);k.arm();k.tick();assert.equal(f.jobs.list().length,1);
  await f.jobs.runNext();k.tick();assert.equal(k.status(id).state,"succeeded");
  assert.equal(k.snapshot().rules[0].nextAt,ts("2026-12-09T07:00:00Z"));k.tick();assert.equal(k.snapshot().runs.length,1);
});
test("skip и coalesce различаются после пропущенного запуска, активный workflow не копится",linux,async t=>{
  const f=fixture(t,[def("skip","0 9 * * *","UTC","skip"),def("latest","0 9 * * *","UTC","coalesce")],ts("2026-12-06T08:00:00Z")),r=f.runtime();
  r.enable("skip",true);r.enable("latest",true);r.arm();
  f.set(ts("2026-12-08T09:10:00Z"));r.tick();
  assert.deepEqual(r.snapshot().runs.map(x=>x.workflowId),["latest"]);
  f.set(ts("2026-12-09T09:00:10Z"));r.tick();assert.deepEqual(r.snapshot().runs.map(x=>x.workflowId),["latest","skip"]);
  assert.equal(r.snapshot().rules.find(x=>x.id==="latest").nextAt,ts("2026-12-10T09:00:00Z"));
  await f.jobs.runNext();await f.jobs.runNext();r.tick();assert.ok(r.snapshot().runs.every(x=>x.state==="succeeded"));
});
test("повторный час DST имеет разные runId, откат часов не дублирует слот",linux,async t=>{
  const first=ts("2026-10-25T00:30:00Z"),second=ts("2026-10-25T01:30:00Z");
  const f=fixture(t,[def("wf","30 2 * * 0","Europe/Berlin","coalesce")],first-60000),r=f.runtime();
  r.enable("wf",true);r.arm();f.set(first);r.tick();await f.jobs.runNext();r.tick();
  f.set(second);r.tick();await f.jobs.runNext();r.tick();
  const runs=r.snapshot().runs;assert.deepEqual(runs.map(x=>x.slot),[first,second]);assert.notEqual(runs[0].id,runs[1].id);
  r.enable("wf",false);f.set(first-60000);r.enable("wf",true);r.tick();
  f.set(second);r.tick();assert.equal(r.snapshot().runs.length,2);
});
