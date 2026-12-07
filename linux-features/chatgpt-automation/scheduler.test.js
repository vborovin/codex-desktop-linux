"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {openJobs}=require("./jobs.js"),{openScheduler,MIN_INTERVAL}=require("./scheduler.js");
const principal={accountId:"account",userId:"user"};
const focus={method:"app.focus",params:{}},open={method:"chat.open",params:{conversationId:"chat-1"}};
const interval=(id="rule",steps=[focus])=>({id,trigger:{type:"interval",everyMs:MIN_INTERVAL},steps});
const event=(id="event",steps=[open])=>({id,trigger:{type:"event",name:"mailbox.changed",tag:"COORD"},steps});
const signal=(seq,tag="COORD")=>({seq,name:"mailbox.changed",tag});
const linux={skip:process.platform!=="linux"};
function fixture(t,opts={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cg-sched-"));let time=1000000,allowed=true,current=true,calls=0;
  const instances=[];const jobs=openJobs({root,principal,authorize:()=>allowed&&current,clock:()=>time,execute:async c=>{calls++;return c.method==="app.focus"?{requested:true}:{accepted:true};},...opts.jobs});
  t.after(async()=>{try{for(const s of instances)s.close();await jobs.close();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  function start(extra={}){const s=openScheduler({root,principal,jobs,guard:()=>{if(!current)throw Error("ACCOUNT_CHANGED");},authorize:()=>allowed,clock:()=>time,...extra});instances.push(s);return s;}
  return {root,jobs,start,advance:ms=>{time+=ms;},now:()=>time,allow:v=>{allowed=v;},revoke:()=>{current=false;},calls:()=>calls,dir:()=>path.join(root,jobs.ownerKey)};
}
test("интервал требует включения правила и arm; пропущенные периоды объединяются",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(interval());assert.throws(()=>s.tick(),{code:"SCHEDULER_PAUSED"});s.arm();f.advance(MIN_INTERVAL*10);s.tick();assert.equal(f.jobs.list().length,0);
  s.enable("rule",true);f.advance(MIN_INTERVAL*4+10);const first=s.tick();assert.equal(first.rules[0].run.slot,f.now()-10);assert.equal(f.jobs.list().length,1);s.tick();assert.equal(f.jobs.list().length,1);assert.equal(f.calls(),0);
  f.advance(MIN_INTERVAL*5);s.tick();assert.equal(f.jobs.list().length,1);await f.jobs.runNext();s.tick();assert.equal(s.snapshot().rules[0].last.state,"succeeded");s.tick();assert.equal(f.jobs.list().length,1);
});
test("последовательность только после успеха; повторный tick не дублирует шаг",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(interval("chain",[focus,open]));s.enable("chain",true);s.arm();f.advance(MIN_INTERVAL);s.tick();s.tick();assert.equal(f.jobs.list().length,1);
  await f.jobs.runNext();s.tick();assert.equal(s.snapshot().rules[0].run.step,1);assert.equal(f.jobs.list().length,1);s.tick();assert.equal(f.jobs.list().length,2);assert.equal(f.jobs.list()[1].method,"chat.open");
  await f.jobs.runNext();s.tick();assert.equal(s.snapshot().rules[0].run,null);assert.equal(s.snapshot().rules[0].last.state,"succeeded");assert.equal(f.calls(),2);
});
test("события: условия, дедупликация, gap и постоянный курсор",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(event());s.enable("event",true);s.arm();
  assert.throws(()=>s.tick([signal(1,"B01"),signal(3)]),{code:"EVENT_GAP"});assert.equal(s.snapshot().cursor,0);assert.equal(f.jobs.list().length,0);
  s.tick([signal(1,"B01"),signal(2),signal(3)]);assert.equal(s.snapshot().cursor,3);assert.equal(s.snapshot().rules[0].run.slot,2);assert.equal(f.jobs.list().length,1);
  s.close();const r=f.start();assert.equal(r.snapshot().armed,false);r.arm();r.tick([signal(2),signal(3)]);assert.equal(f.jobs.list().length,1);await f.jobs.runNext();r.tick();r.tick([signal(4)]);assert.equal(f.jobs.list().length,2);
});
test("потерянный ответ submit восстанавливается по ключу без дубля",linux,async t=>{
  const f=fixture(t);let first=true;const proxy={ownerKey:f.jobs.ownerKey,status:f.jobs.status,submit:p=>{const j=f.jobs.submit(p);if(first){first=false;throw Error("lost response");}return j;}};
  const s=f.start({jobs:proxy});s.add(event());s.enable("event",true);s.arm();assert.equal(s.tick([signal(1)]).blocked[0].code,"JOB_UNAVAILABLE");assert.equal(f.jobs.list().length,1);assert.equal(s.snapshot().rules[0].run.jobId,null);
  s.close();const r=f.start();r.arm();r.tick();assert.equal(f.jobs.list().length,1);assert.equal(r.snapshot().rules[0].run.jobId,f.jobs.list()[0].id);
});
test("unknown останавливает цепочку, отключение не отменяет уже поставленное задание",linux,async t=>{
  const f=fixture(t,{jobs:{execute:async()=>{throw Error("PRIVATE");}}}),s=f.start();s.add(event("chain",[focus,open]));s.enable("chain",true);s.arm();s.tick([signal(1)]);await f.jobs.runNext();s.tick();assert.equal(s.snapshot().rules[0].last.state,"unknown");s.tick();assert.equal(f.jobs.list().length,1);
  s.tick([signal(2)]);s.enable("chain",false);assert.equal(s.snapshot().rules[0].last.state,"stopped");assert.equal(f.jobs.list()[1].state,"queued");s.tick([signal(3)]);assert.equal(f.jobs.list().length,2);
});
test("проверка аккаунта, полномочий, допустимых действий и конкурентного писателя",linux,async t=>{
  const f=fixture(t);assert.throws(()=>f.start({principal:{...principal,userId:"other"}}),{code:"ACCOUNT_MISMATCH"});const s=f.start();assert.throws(()=>f.start(),{code:"SCHEDULER_BUSY"});
  assert.throws(()=>s.add(interval("bad",[{method:"chat.send",params:{}}])),{code:"INVALID_RULE"});assert.throws(()=>s.add({...interval(),trigger:{type:"interval",everyMs:1}}),{code:"INVALID_RULE"});
  s.add(event());s.enable("event",true);s.arm();f.allow(false);assert.equal(s.tick([signal(1)]).blocked[0].code,"PERMISSION_DENIED");assert.equal(f.jobs.list().length,0);f.allow(true);s.tick();assert.equal(f.jobs.list().length,1);f.revoke();assert.throws(()=>s.tick(),/ACCOUNT_CHANGED/);
});
test("постоянное состояние имеет приватные права, повреждение не перезаписывается",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(event());const file=path.join(f.dir(),"scheduler.json");assert.equal(fs.statSync(file).mode&0o777,0o600);s.close();const original=JSON.parse(fs.readFileSync(file,"utf8"));original.data.cursor=7;const changed=JSON.stringify(original);fs.writeFileSync(file,changed);assert.throws(()=>f.start(),{code:"INVALID_SCHEDULER_STORE"});assert.equal(fs.readFileSync(file,"utf8"),changed);
});
test("отказ сохранения слота блокирует enqueue, экземпляр нельзя продолжать",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(event());s.enable("event",true);s.arm();const file=path.join(f.dir(),"scheduler.json");fs.renameSync(file,file+".backup");fs.mkdirSync(file);assert.throws(()=>s.tick([signal(1)]),{code:"SCHEDULER_UNAVAILABLE"});assert.equal(f.jobs.list().length,0);assert.throws(()=>s.tick(),{code:"SCHEDULER_UNAVAILABLE"});
});
test("таймер только после arm, остановка не запускает исполнитель",linux,async t=>{
  const f=fixture(t),s=f.start();s.add(interval());s.enable("rule",true);assert.throws(()=>s.startPolling(),{code:"SCHEDULER_PAUSED"});s.arm();f.advance(MIN_INTERVAL);s.startPolling(1000);assert.throws(()=>s.startPolling(1000),{code:"SCHEDULER_BUSY"});
  const end=Date.now()+5000;while(!f.jobs.list().length&&Date.now()<end)await new Promise(r=>setTimeout(r,50));s.pause();assert.equal(f.jobs.list().length,1);assert.equal(f.calls(),0);assert.throws(()=>s.tick(),{code:"SCHEDULER_PAUSED"});
});
