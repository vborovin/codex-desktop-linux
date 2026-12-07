"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {openEventBus,MAX_EVENTS}=require("./event-bus.js"),{openJobs}=require("./jobs.js"),{openScheduler}=require("./scheduler.js");
const principal={accountId:"account",userId:"user"},sources=[{id:"mailbox",names:["mailbox.changed"]},{id:"git",names:["git.changed"]}];
const input=(sourceSeq,tag="COORD",name="mailbox.changed")=>({sourceSeq,name,tag});
const linux={skip:process.platform!=="linux"};
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),"cg-events-"));const opened=[];let current=true;
  t.after(()=>{try{for(const b of opened)b.close();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  function start(extra={}){const b=openEventBus({root,principal,sources,guard:()=>{if(!current)throw Error("ACCOUNT_CHANGED");},clock:()=>1000,...extra});opened.push(b);return b;}
  return {root,start,revoke:()=>{current=false;}};
}
test("источники имеют независимые счетчики и общий порядок; повтор не создает запись",linux,t=>{
  const f=fixture(t),b=f.start(),m=b.publisher("mailbox"),g=b.publisher("git");
  const first=m.publish(input(1));assert.equal(first.seq,1);assert.equal(g.publish(input(1,null,"git.changed")).seq,2);
  assert.deepEqual(m.publish(input(1)),first);assert.throws(()=>m.publish(input(1,"B01")),{code:"EVENT_CONFLICT"});
  assert.throws(()=>m.publish(input(3)),{code:"SOURCE_GAP"});assert.equal(m.publish(input(2)).seq,3);
  const p=b.read(0,2);assert.equal(p.cursor,2);assert.equal(p.head,3);assert.equal(p.hasMore,true);assert.equal(b.read(p.cursor).events[0].seq,3);
  first.tag="changed";assert.equal(b.read(0).events[0].tag,"COORD");
});
test("разрешения источника и строгая схема, отзыв сеанса",linux,t=>{
  const f=fixture(t),b=f.start(),m=b.publisher("mailbox");assert.throws(()=>b.publisher("other"),{code:"PERMISSION_DENIED"});
  assert.throws(()=>m.publish(input(1,null,"git.changed")),{code:"PERMISSION_DENIED"});
  assert.throws(()=>m.publish({...input(1),source:"git"}),{code:"INVALID_EVENT"});assert.throws(()=>m.publish({...input(1),payload:"text"}),{code:"INVALID_EVENT"});
  assert.throws(()=>m.publish(input(0)),{code:"INVALID_EVENT"});assert.throws(()=>m.publish(input(1,"../x")),{code:"INVALID_EVENT"});
  assert.equal(b.read().head,0);f.revoke();assert.throws(()=>m.publish(input(1)),/ACCOUNT_CHANGED/);assert.throws(()=>b.read(),/ACCOUNT_CHANGED/);
});
test("перезапуск сохраняет курсор и дедупликацию даже при отключении источника",linux,t=>{
  const f=fixture(t),b=f.start(),a=b.publisher("mailbox").publish(input(1));b.close();const c=f.start({sources:[sources[1]]});
  assert.equal(c.read().head,1);assert.throws(()=>c.publisher("mailbox"),{code:"PERMISSION_DENIED"});c.close();const d=f.start();
  assert.equal(d.sourceStatus("mailbox").last,1);assert.deepEqual(d.publisher("mailbox").publish(input(1)),a);assert.equal(d.publisher("mailbox").publish(input(2)).seq,2);
});
test("усечение журнала не сбрасывает дедупликацию и не скрывает gap",linux,t=>{
  const f=fixture(t),b=f.start(),p=b.publisher("mailbox");for(let i=1;i<=MAX_EVENTS+1;i++)p.publish(input(i));
  assert.throws(()=>p.publish(input(1)),{code:"EVENT_EXPIRED"});assert.equal(b.sourceStatus("mailbox").last,MAX_EVENTS+1);
  assert.deepEqual(b.read(0),{cursor:0,head:MAX_EVENTS+1,oldest:2,gap:true,hasMore:true,events:[]});assert.throws(()=>b.schedulerBatch(0),{code:"EVENT_GAP"});
  const page=b.read(1);assert.equal(page.events[0].seq,2);assert.equal(page.cursor,65);assert.throws(()=>b.read(MAX_EVENTS+2),{code:"INVALID_CURSOR"});
});
test("раздельные аккаунты, единственный писатель, права и целостность",linux,t=>{
  const f=fixture(t),a=f.start();a.publisher("mailbox").publish(input(1));assert.throws(()=>f.start(),{code:"EVENT_STORE_BUSY"});
  const b=f.start({principal:{...principal,userId:"other"}});assert.equal(b.read().head,0);assert.notEqual(a.ownerKey,b.ownerKey);
  const dir=path.join(f.root,a.ownerKey),file=path.join(dir,"events.json");assert.equal(fs.statSync(dir).mode&0o777,0o700);assert.equal(fs.statSync(file).mode&0o777,0o600);
  a.close();const value=JSON.parse(fs.readFileSync(file,"utf8"));value.data.head=9;const changed=JSON.stringify(value);fs.writeFileSync(file,changed);
  assert.throws(()=>f.start(),{code:"INVALID_EVENT_STORE"});assert.equal(fs.readFileSync(file,"utf8"),changed);
});
test("отказ публикации блокирует экземпляр; повтор не подтверждается",linux,t=>{
  const f=fixture(t),b=f.start(),p=b.publisher("mailbox"),file=path.join(f.root,b.ownerKey,"events.json");fs.renameSync(file,file+".backup");fs.mkdirSync(file);
  assert.throws(()=>p.publish(input(1)),{code:"EVENT_STORE_UNAVAILABLE"});assert.throws(()=>b.read(),{code:"EVENT_STORE_UNAVAILABLE"});
});
test("проекция Scheduler v1 без пропуска неподходящих событий",linux,async t=>{
  const f=fixture(t),b=f.start(),jobs=openJobs({root:f.root,principal,authorize:()=>true,execute:async()=>({requested:true})});
  const s=openScheduler({root:f.root,principal,jobs,guard:()=>{},authorize:()=>true});
  try{s.add({id:"rule",trigger:{type:"event",name:"mailbox.changed",tag:"COORD"},steps:[{method:"app.focus",params:{}}]});s.enable("rule",true);s.arm();
    b.publisher("git").publish(input(1,null,"git.changed"));b.publisher("mailbox").publish(input(1));
    const page=b.schedulerBatch(s.snapshot().cursor);s.tick(page.events);assert.equal(s.snapshot().cursor,2);assert.equal(jobs.list().length,1);
    s.tick(page.events);assert.equal(jobs.list().length,1);assert.equal(jobs.list()[0].state,"queued");
  }finally{s.close();await jobs.close();}
});
