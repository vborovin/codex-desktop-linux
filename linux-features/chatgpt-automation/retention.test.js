"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto");
const {openJobs,MAX_RETIRED}=require("./jobs.js");
const {openScheduler}=require("./scheduler.js");
const {jobHandlers}=require("./jobs-api.js");
const {errorCode}=require("./protocol.js");
const linux={skip:process.platform!=="linux"};
const focus=idempotencyKey=>({idempotencyKey,method:"app.focus",params:{}});
const open=idempotencyKey=>({idempotencyKey,method:"chat.open",params:{conversationId:"chat-1"}});
const refs={ids:[],keys:[]};
const hash=s=>createHash("sha256").update(s).digest("hex");
function fixture(t,execute=async c=>c.method==="app.focus"?{requested:true}:{accepted:true}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"job-retention-"));
  const principal={accountId:"account",userId:"user"};let time=100,calls=0;
  const jobs=[],schedulers=[];
  const authorize=()=>true,clock=()=>time;
  function start(){const j=openJobs({root,principal,authorize,clock,execute:async c=>{calls++;return execute(c);}});jobs.push(j);return j;}
  function scheduler(j){const s=openScheduler({root,principal,jobs:j,authorize,guard:()=>{},clock});schedulers.push(s);return s;}
  t.after(async()=>{for(const s of schedulers)s.close();for(const j of jobs)await j.close();fs.rmSync(root,{recursive:true,force:true});});
  return {start,scheduler,advance:()=>++time,calls:()=>calls,file:()=>path.join(root,hash(JSON.stringify(["account","user"])),"jobs.json")};
}
test("retention освобождает очередь, сохраняет курсор и запрещает повтор после перезапуска",linux,async t=>{
  const f=fixture(t),j=f.start();
  const a=j.submit(focus("a")),b=j.submit(open("b"));
  await j.runNext();await j.runNext();const page=j.events(0);
  assert.deepEqual(j.archiveCompleted({before:100,references:refs}).retiredIds,[]);
  f.advance();
  assert.deepEqual(j.archiveCompleted({before:101,limit:1,references:refs}).retiredIds,[a.id]);
  assert.deepEqual(j.list().map(x=>x.id),[b.id]);assert.deepEqual(j.events(0),page);
  assert.throws(()=>j.status(a.id),{code:"JOB_RETIRED"});
  assert.throws(()=>j.cancel(a.id),{code:"JOB_RETIRED"});
  assert.throws(()=>j.submit(open("a")),{code:"IDEMPOTENCY_CONFLICT"});
  await j.close();const k=f.start();
  assert.throws(()=>k.submit(focus("a")),{code:"JOB_RETIRED"});
  assert.throws(()=>k.submit(open("a")),{code:"IDEMPOTENCY_CONFLICT"});
  assert.deepEqual(k.events(0),page);assert.equal(await k.runNext(),null);
  assert.equal(f.calls(),2);
  assert.equal(k.submit(focus("new")).state,"queued");
});
test("защищенные ссылки, очередь и unknown не очищаются",linux,async t=>{
  const f=fixture(t,async c=>{if(c.method==="chat.open")throw Error("unknown");return {requested:true};}),j=f.start();
  const a=j.submit(focus("id")),b=j.submit(focus("key")),u=j.submit(open("unknown")),c=j.submit(focus("cancelled")),q=j.submit(focus("queued"));
  await j.runNext();await j.runNext();await j.runNext();j.cancel(c.id);f.advance();
  assert.throws(()=>j.archiveCompleted({before:101}),{code:"INVALID_RETENTION"});
  assert.throws(()=>j.archiveCompleted({before:101,references:{ids:[null],keys:[]}}),{code:"INVALID_RETENTION"});
  const r=j.archiveCompleted({before:101,references:{ids:[a.id],keys:[b.key]}});
  assert.deepEqual(r.retiredIds,[c.id]);
  assert.equal(j.status(u.id).state,"unknown");assert.equal(j.status(q.id).state,"queued");
  assert.equal(j.status(a.id).state,"succeeded");assert.equal(j.status(b.id).state,"succeeded");
});
test("Scheduler защищает ключ и ID, включая потерю ответа submit",linux,async t=>{
  const f=fixture(t),j=f.start();let lost=true;
  const proxy={...j,submit(p){const v=j.submit(p);if(lost){lost=false;throw Error("lost");}return v;}};
  const s=f.scheduler(proxy);
  s.add({id:"rule",trigger:{type:"event",name:"mailbox.changed",tag:null},steps:[{method:"app.focus",params:{}}]});
  s.enable("rule",true);s.arm();s.tick([{seq:1,name:"mailbox.changed",tag:null}]);
  const pending=j.list()[0];assert.equal(s.snapshot().rules[0].run.jobId,null);
  assert.deepEqual(s.retentionReferences(),{ids:[],keys:[pending.key]});
  await j.runNext();f.advance();
  assert.deepEqual(j.archiveCompleted({before:101,references:s.retentionReferences()}).retiredIds,[]);
  s.tick();assert.equal(s.snapshot().rules[0].last.state,"succeeded");
  assert.deepEqual(s.retentionReferences(),refs);
  assert.deepEqual(j.archiveCompleted({before:101,references:s.retentionReferences()}).retiredIds,[pending.id]);
  assert.equal(f.calls(),1);
  s.tick([{seq:2,name:"mailbox.changed",tag:null}]);
  const active=j.list()[0];assert.deepEqual(s.retentionReferences(),{ids:[active.id],keys:[active.key]});
});
test("миграция v1 не теряет живые задания и события",linux,async t=>{
  const f=fixture(t),j=f.start();const a=j.submit(focus("old"));await j.runNext();
  const events=j.events(0);await j.close();
  const value=JSON.parse(fs.readFileSync(f.file(),"utf8"));delete value.data.retired;value.version=1;
  value.digest=hash(JSON.stringify(value.data));fs.writeFileSync(f.file(),JSON.stringify(value));
  const k=f.start();assert.equal(k.submit(focus("old")).id,a.id);assert.deepEqual(k.events(0),events);
  const migrated=JSON.parse(fs.readFileSync(f.file(),"utf8"));assert.equal(migrated.version,2);assert.deepEqual(migrated.data.retired,[]);
});
test("исчерпание tombstone-квоты не разрешает повторное исполнение",linux,async t=>{
  const f=fixture(t),j=f.start(),a=j.submit(focus("live"));await j.runNext();await j.close();
  const value=JSON.parse(fs.readFileSync(f.file(),"utf8"));
  value.data.retired=Array.from({length:MAX_RETIRED},(_,i)=>({id:"old-"+i,keyHash:hash("old-"+i),
    commandHash:hash(JSON.stringify({method:"app.focus",params:{}})),state:"succeeded",updatedAt:1}));
  value.digest=hash(JSON.stringify(value.data));fs.writeFileSync(f.file(),JSON.stringify(value));
  const k=f.start();f.advance();assert.throws(()=>k.archiveCompleted({before:101,references:refs}),{code:"RETENTION_FULL"});
  assert.equal(k.status(a.id).state,"succeeded");assert.throws(()=>k.submit(focus("old-0")),{code:"JOB_RETIRED"});
  assert.equal(k.list().length,1);assert.equal(f.calls(),1);
});
test("публичный read/status сохраняет диагностический код, очистка не экспортируется",linux,async t=>{
  const f=fixture(t),j=f.start(),a=j.submit(focus("done"));await j.runNext();f.advance();
  j.archiveCompleted({before:101,references:refs});
  const handlers=jobHandlers({jobs:j,guard:()=>{}});
  assert.throws(()=>handlers["job.status"]({id:a.id},{}),e=>errorCode(e)==="JOB_RETIRED");
  assert.equal(handlers["job.archiveCompleted"],undefined);
  assert.equal(handlers["job.list"]({offset:0,limit:20},{}).total,0);
});
