"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto");
const {openJobs,MAX_RETIRED}=require("./jobs.js");
const {openEventBus}=require("./event-bus.js");
const {openWorkflowRuntime}=require("./workflow-runtime.js");
const {openAutomationService}=require("./automation-service.js");
const {parseArgs}=require("./chatgptctl.js");
const linux={skip:process.platform!=="linux"};
const principal={accountId:"account",userId:"user"},hash=s=>createHash("sha256").update(s).digest("hex");
const owner=hash(JSON.stringify([principal.accountId,principal.userId]));
const refs={ids:[],keys:[]},budget=4*1024*1024;
const focus=idempotencyKey=>({idempotencyKey,method:"app.focus",params:{}});
const open=idempotencyKey=>({idempotencyKey,method:"chat.open",params:{conversationId:"chat-1"}});
const def=(id="wf",trigger={type:"manual"},steps=[{id:"a",type:"action",method:"app.focus",params:{}}])=>
  JSON.stringify({version:2,id,trigger,variables:[],steps});
function fixture(t,initial=100000){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"archive-test-")),dir=path.join(root,owner);
  const guard=()=>{},authorize=()=>true;let time=initial,calls=0;
  const clock=()=>time,execute=async()=>{calls++;return {requested:true};},clean=[];
  function jobs(extra={}){const j=openJobs({root,principal,authorize,execute,clock,...extra});clean.push(()=>j.close());return j;}
  function bus(){const b=openEventBus({root,principal,guard,sources:[],clock});clean.push(()=>b.close());return b;}
  function runtime(j,b,extra={}){const r=openWorkflowRuntime({root,principal,jobs:j,bus:b,guard,authorize,clock,...extra});clean.push(()=>r.close());return r;}
  async function service(extra={}){
    const s=await openAutomationService({enabled:true,root,principal,guard,watchRevoke:()=>()=>{},authorize,execute,clock,
      grants:["bridge.read","ui.navigate","jobs.read","jobs.write","workflow.read","workflow.manage","workflow.run"],
      ...extra});clean.push(()=>s.close());return s;
  }
  t.after(async()=>{for(const close of clean.reverse())await close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,dir,jobs,bus,runtime,service,calls:()=>calls,advance:n=>{time+=n;},set:n=>{time=n;},
    file:n=>path.join(dir,n)};
}
test("миграция полной старой квоты tombstone и новый ключ после нее",linux,async t=>{
  const f=fixture(t),j=f.jobs();await j.close();
  const file=f.file("jobs.json"),x=JSON.parse(fs.readFileSync(file,"utf8"));
  x.data.retired=Array.from({length:MAX_RETIRED},(_,i)=>({id:"old-"+i,keyHash:hash("old-"+i),
    commandHash:hash(JSON.stringify({method:"app.focus",params:{}})),state:"succeeded",updatedAt:1}));
  x.digest=hash(JSON.stringify(x.data));fs.writeFileSync(file,JSON.stringify(x));
  const k=f.jobs({archiveBytes:budget});
  assert.equal(k.history().total,MAX_RETIRED);
  assert.throws(()=>k.submit(focus("old-0")),{code:"JOB_RETIRED"});
  assert.throws(()=>k.submit(open("old-0")),{code:"IDEMPOTENCY_CONFLICT"});
  const a=k.submit(focus("new"));await k.runNext();
  assert.deepEqual(k.archiveCompleted({before:100001,references:refs}).retiredIds,[a.id]);
  assert.equal(k.history().total,MAX_RETIRED+1);assert.equal(k.list().length,0);
  assert.equal(JSON.parse(fs.readFileSync(file,"utf8")).version,3);
  await k.close();assert.throws(()=>f.jobs(),{code:"ARCHIVE_REQUIRED"});
  const r=f.jobs({archiveBytes:budget});assert.throws(()=>r.submit(focus("new")),{code:"JOB_RETIRED"});
  assert.equal(r.history(MAX_RETIRED,1).items[0].id,a.id);assert.equal(f.calls(),1);
});
test("сбой между записью job-архива и снимка: хвост восстанавливается, потеря хвоста блокирует открытие",linux,async t=>{
  const f=fixture(t),j=f.jobs({archiveBytes:budget}),a=j.submit(focus("a"));await j.runNext();
  const file=f.file("jobs.json"),prior=fs.readFileSync(file,"utf8");
  j.archiveCompleted({before:100001,references:refs});await j.close();
  fs.writeFileSync(file,prior);
  const k=f.jobs({archiveBytes:budget});assert.equal(k.list().length,0);assert.equal(k.history().total,1);
  assert.throws(()=>k.status(a.id),{code:"JOB_RETIRED"});assert.throws(()=>k.submit(focus("a")),{code:"JOB_RETIRED"});
  await k.close();
  fs.unlinkSync(path.join(f.file("jobs-archive"),"000000000001.json"));
  assert.throws(()=>f.jobs({archiveBytes:budget}),e=>["INVALID_ARCHIVE","INVALID_JOB_STORE"].includes(e.code));
});
test("бюджет архива: отказ не удаляет живую запись, увеличение позволяет продолжить",linux,async t=>{
  const f=fixture(t),j=f.jobs({archiveBytes:4096});let blocked=null;
  for(let i=0;i<32;i++){
    const a=j.submit(focus("key-"+i));await j.runNext();
    try{j.archiveCompleted({before:100001,references:refs});}catch(e){assert.equal(e.code,"ARCHIVE_FULL");blocked=a;break;}
  }
  assert.ok(blocked);assert.equal(j.status(blocked.id).state,"succeeded");const total=j.history().total;
  assert.ok(total>0);await j.close();
  const k=f.jobs({archiveBytes:budget});
  assert.deepEqual(k.archiveCompleted({before:100001,references:refs}).retiredIds,[blocked.id]);
  assert.equal(k.history().total,total+1);assert.throws(()=>k.submit(focus(blocked.key)),{code:"JOB_RETIRED"});
});
test("архив не удаляет queued, unknown и защищенные ссылки",linux,async t=>{
  const f=fixture(t),j=f.jobs({archiveBytes:budget,execute:async c=>{if(c.method==="chat.open")throw Error("unknown");return {requested:true};}});
  const a=j.submit(focus("id")),b=j.submit(focus("key")),u=j.submit(open("unknown")),c=j.submit(focus("done")),q=j.submit(focus("queued"));
  for(let i=0;i<4;i++)await j.runNext();
  assert.deepEqual(j.archiveCompleted({before:100001,references:{ids:[a.id],keys:[b.key]}}).retiredIds,[c.id]);
  assert.equal(j.status(u.id).state,"unknown");assert.equal(j.status(q.id).state,"queued");
  assert.equal(j.status(a.id).state,"succeeded");assert.equal(j.status(b.id).state,"succeeded");
});
test("архив запусков мигрирует v2, восстанавливает хвост и запрещает повтор manual после удаления определения",linux,async t=>{
  const f=fixture(t),j=f.jobs({archiveBytes:budget}),b=f.bus(),definition=def("wf",{type:"manual"},[{id:"s",type:"stop"}]);
  const r=f.runtime(j,b,{definitions:[definition]});r.arm();const a=r.start("wf","req");r.tick();r.close();
  const k=f.runtime(j,b,{definitions:[definition],archiveBytes:budget}),file=f.file("workflows.json");
  const prior=fs.readFileSync(file,"utf8");k.archiveCompleted({before:100001});k.close();fs.writeFileSync(file,prior);
  const m=f.runtime(j,b,{archiveBytes:budget});assert.equal(m.snapshot().runs.length,0);
  assert.equal(m.history().items[0].id,a.id);assert.equal(m.history().items[0].state,"stopped");
  assert.throws(()=>m.status(a.id),{code:"RUN_RETIRED"});m.arm();
  assert.throws(()=>m.start("wf","req"),{code:"RUN_RETIRED"});
  const digest=m.definition("wf").digest;m.removeDefinition("wf",digest);m.importDefinition(definition);
  assert.throws(()=>m.start("wf","req"),{code:"RUN_RETIRED"});m.close();
  assert.throws(()=>f.runtime(j,b),{code:"ARCHIVE_REQUIRED"});
  const n=f.runtime(j,b,{archiveBytes:budget});assert.equal(n.history().total,1);assert.equal(f.calls(),0);
});
test("повторное включение календаря и интервала при откате часов учитывает архивные слоты",linux,async t=>{
  const start=Date.parse("2026-12-06T09:00:00Z");
  const f=fixture(t,start),j=f.jobs({archiveBytes:budget}),b=f.bus(),r=f.runtime(j,b,{archiveBytes:budget,
    definitions:[def("cal",{type:"calendar",cron:"* * * * *",timeZone:"UTC",misfire:"coalesce"},[{id:"s",type:"stop"}]),
      def("interval",{type:"interval",everyMs:60000},[{id:"s",type:"stop"}])]});
  r.enable("cal",true);r.enable("interval",true);r.arm();f.advance(60000);r.tick();
  assert.equal(r.snapshot().runs.length,2);r.archiveCompleted({before:start+60001});
  assert.equal(r.snapshot().runs.length,0);assert.equal(r.history().total,2);
  r.enable("cal",false);r.enable("interval",false);f.set(start);r.enable("cal",true);r.enable("interval",true);
  assert.ok(r.snapshot().rules.every(v=>v.nextAt===start+120000));f.advance(60000);r.tick();
  assert.equal(r.snapshot().runs.length,0);f.advance(60000);r.tick();assert.equal(r.snapshot().runs.length,2);
});
const rpc=(s,method,params={})=>Promise.resolve().then(()=>s.dispatcher.dispatch({method,params}));
test("единый сервис выполняет больше 32 запусков без исчерпания горячей квоты и публикует только сводки",linux,async t=>{
  const f=fixture(t),policy={archiveBytes:budget,keepJobs:2,keepRuns:2};
  const s=await f.service({definitions:[def()],retention:policy});s.arm();
  for(let i=0;i<40;i++){
    await rpc(s,"workflow.start",{id:"wf",requestId:"req-"+i});f.advance(1);
    await s.tick();await s.tick();
  }
  await s.tick();
  const runs=await rpc(s,"workflow.history",{offset:0,limit:32}),jobs=await rpc(s,"job.history",{offset:0,limit:50});
  assert.equal(f.calls(),40);assert.equal(runs.total,38);assert.equal(jobs.total,38);
  assert.equal(runs.nextOffset,32);assert.equal(Object.hasOwn(runs.items[0],"context"),false);
  assert.equal(Object.hasOwn(jobs.items[0],"keyHash"),false);
  assert.equal((await rpc(s,"workflow.runs",{offset:0,limit:32})).total,2);
  await assert.rejects(rpc(s,"workflow.start",{id:"wf",requestId:"req-0"}),{code:"RUN_RETIRED"});
  await s.close();const k=await f.service({retention:policy});k.arm();await k.tick();
  assert.equal(f.calls(),40);assert.equal((await rpc(k,"workflow.history",{offset:32,limit:32})).items.length,6);
  assert.deepEqual(parseArgs(["jobs","history","3","4"]).params,{offset:3,limit:4});
  assert.equal(parseArgs(["workflow","history"]).method,"workflow.history");
});
test("сервис приостанавливается при исчерпании бюджета без удаления ключей",linux,async t=>{
  const f=fixture(t),s=await f.service({retention:{archiveBytes:4096,keepJobs:0,keepRuns:0}});s.arm();let stopped=false;
  for(let i=0;i<32;i++){
    await rpc(s,"job.submit",focus("key-"+i));await s.tick();
    try{await s.tick();}catch(e){assert.equal(e.code,"ARCHIVE_FULL");stopped=true;break;}
  }
  assert.ok(stopped);assert.equal(s.status().state,"paused");assert.equal(s.status().lastError,"ARCHIVE_FULL");
  assert.equal((await rpc(s,"job.list",{offset:0,limit:50})).total,1);
  await assert.rejects(rpc(s,"job.submit",focus("key-0")),{code:"JOB_RETIRED"});
});
