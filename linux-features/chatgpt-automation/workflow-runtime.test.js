"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto");
const {openJobs}=require("./jobs.js");
const {openEventBus}=require("./event-bus.js");
const {openWorkflowRuntime,MAX_RUNS}=require("./workflow-runtime.js");
const linux={skip:process.platform!=="linux"};
const focus=id=>({id,type:"action",method:"app.focus",params:{}});
const open=(id,conversationId)=>({id,type:"action",method:"chat.open",params:{conversationId}});
const delay=(id,ms=1000)=>({id,type:"delay",ms});
const approval=id=>({id,type:"approval",label:"Подтвердить",timeoutMs:1000});
const wait=id=>({id,type:"wait_event",name:"mailbox.changed",tag:"COORD",timeoutMs:1000});
const def=(steps,options={})=>JSON.stringify({version:2,id:"wf",trigger:{type:"manual"},variables:[],steps,...options});
function fixture(t,definitions,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-runtime-"));
  const principal={accountId:"account",userId:"user"};let time=100000,allowed=true,current=true,calls=0;
  const guard=()=>{if(!current)throw Error("ACCOUNT_CHANGED");},authorize=()=>allowed,clock=()=>time;
  const jobs=openJobs({root,principal,clock,authorize,execute:async(c,ctx)=>{
    calls++;return options.execute?options.execute(c,ctx):c.method==="app.focus"?{requested:true}:{accepted:true};
  }});
  const bus=openEventBus({root,principal,guard,clock,sources:[{id:"mailbox",names:["mailbox.changed"]}]});
  const publisher=bus.publisher("mailbox"),instances=[];let seq=0;
  function runtime(extra={}){const r=openWorkflowRuntime({root,principal,definitions,jobs,bus,guard,authorize,clock,...extra});instances.push(r);return r;}
  function emit(tag="COORD"){return publisher.publish({sourceSeq:++seq,name:"mailbox.changed",tag});}
  t.after(async()=>{for(const r of instances)r.close();bus.close();await jobs.close();fs.rmSync(root,{recursive:true,force:true});});
  return {runtime,jobs,bus,emit,advance:ms=>{time+=ms;},calls:()=>calls,allow:v=>{allowed=v;},revoke:()=>{current=false;},
    file:path.join(root,createHash("sha256").update(JSON.stringify(["account","user"])).digest("hex"),"workflows.json")};
}
test("последовательность, условия, переменные и восстановление по сохраненному digest",linux,async t=>{
  const definition=def([
    {id:"set",type:"set",variable:"target",value:{literal:"chat-2"}},
    {id:"if",type:"if",condition:{op:"eq",left:{var:"target"},right:{literal:"chat-2"}},then:[open("open",{var:"target"})],else:[focus("wrong")]},
    delay("delay"),{id:"seq",type:"sequence",steps:[focus("finish")]}
  ],{variables:[{name:"target",type:"string",initial:"chat-1"}]});
  const f=fixture(t,[definition]),r=f.runtime();
  assert.throws(()=>r.start("wf","request"),{code:"WORKFLOW_PAUSED"});
  r.arm();const id=r.start("wf","request").id;r.tick();
  assert.equal(f.jobs.list().length,1);assert.equal(f.jobs.list()[0].params.conversationId,"chat-2");
  r.close();const k=f.runtime();assert.equal(k.snapshot().armed,false);k.arm();
  assert.equal(k.start("wf","request").id,id);k.tick();assert.equal(f.jobs.list().length,1);
  await f.jobs.runNext();k.tick();assert.equal(k.status(id).context.variables.target,"chat-2");
  f.advance(999);k.tick();assert.equal(f.jobs.list().length,1);f.advance(1);k.tick();
  assert.equal(f.jobs.list().length,2);await f.jobs.runNext();k.tick();
  assert.equal(k.status(id).state,"succeeded");assert.equal(f.calls(),2);
  assert.equal(k.start("wf","request").state,"succeeded");
});
test("switch выбирает одну ветвь, stop завершает сценарий без последующих действий",linux,t=>{
  const f=fixture(t,[def([{id:"s",type:"switch",value:{literal:2},cases:[{match:1,steps:[focus("wrong")]},
    {match:2,steps:[{id:"stop",type:"stop"}]}],default:[focus("default")]},focus("after")])]);
  const r=f.runtime();r.arm();const id=r.start("wf","req").id;r.tick();
  assert.equal(r.status(id).state,"stopped");assert.equal(r.status(id).reason,"STOP_STEP");assert.deepEqual(f.jobs.list(),[]);
});
test("parallel ограничивает активные ветви и ждет завершения всех",linux,async t=>{
  const f=fixture(t,[def([{id:"p",type:"parallel",maxConcurrency:2,branches:[[focus("a")],[focus("b")],[focus("c")]]},focus("last")])]);
  const r=f.runtime();r.arm();const id=r.start("wf","req").id;r.tick();assert.equal(f.jobs.list().length,2);
  await f.jobs.runNext();r.tick();assert.equal(f.jobs.list().length,3);
  await f.jobs.runNext();r.tick();assert.equal(f.jobs.list().length,3);
  await f.jobs.runNext();r.tick();assert.equal(f.jobs.list().length,4);
  await f.jobs.runNext();r.tick();assert.equal(r.status(id).state,"succeeded");
});
test("одобрение и ожидание события переживают закрытие, старые события не подходят",linux,async t=>{
  const f=fixture(t,[def([approval("approve"),wait("wait"),focus("done")])]);
  f.emit();const r=f.runtime();r.arm();const id=r.start("wf","req").id;r.tick();
  r.approve(id,"approve",true);r.tick();assert.equal(f.jobs.list().length,0);
  r.close();const k=f.runtime();k.arm();k.tick();assert.equal(f.jobs.list().length,0);
  f.emit("B01");k.tick();assert.equal(f.jobs.list().length,0);f.emit();k.tick();
  assert.equal(f.jobs.list().length,1);await f.jobs.runNext();k.tick();assert.equal(k.status(id).state,"succeeded");
  assert.throws(()=>k.approve(id,"approve",true),{code:"APPROVAL_NOT_PENDING"});
});
test("отказ и истечение срока подтверждения не разрешают дальнейшие действия",linux,t=>{
  const f=fixture(t,[def([approval("a"),focus("next")])]),r=f.runtime();r.arm();
  const a=r.start("wf","a").id;r.tick();r.approve(a,"a",false);
  assert.equal(r.status(a).state,"cancelled");assert.equal(r.status(a).reason,"APPROVAL_REJECTED");
  const b=r.start("wf","b").id;r.tick();f.advance(1000);r.approve(b,"a",true);
  assert.equal(r.status(b).state,"failed");assert.equal(r.status(b).reason,"APPROVAL_TIMEOUT");assert.deepEqual(f.jobs.list(),[]);
});
test("событийный запуск не воспроизводит прошлое, интервал объединяет пропущенные слоты",linux,async t=>{
  const f=fixture(t,[def([focus("a")],{id:"event",trigger:{type:"event",name:"mailbox.changed",tag:"COORD"}}),
    def([focus("a")],{id:"interval",trigger:{type:"interval",everyMs:60000}})]);
  const r=f.runtime();f.emit();r.enable("event",true);r.enable("interval",true);r.arm();r.tick();
  assert.equal(r.snapshot().runs.length,0);f.emit("B01");f.emit();f.emit();f.advance(240000);r.tick();
  assert.equal(r.snapshot().runs.length,2);assert.equal(f.jobs.list().length,2);
  r.tick();assert.equal(f.jobs.list().length,2);await f.jobs.runNext();await f.jobs.runNext();r.tick();
  assert.ok(r.snapshot().runs.every(x=>x.state==="succeeded"));
  r.close();const k=f.runtime();k.arm();k.tick();assert.equal(k.snapshot().runs.length,2);
});
test("потерянный ответ submit защищен retention и восстанавливается без дубля",linux,async t=>{
  const f=fixture(t,[def([focus("a")])]);let lost=true;
  const proxy={...f.jobs,submit(p){const j=f.jobs.submit(p);if(lost){lost=false;throw Error("lost");}return j;}};
  const r=f.runtime({jobs:proxy});r.arm();const id=r.start("wf","req").id;
  assert.equal(r.tick().blocked[0].code,"JOB_UNAVAILABLE");
  const j=f.jobs.list()[0];assert.deepEqual(r.retentionReferences(),{ids:[],keys:[j.key]});
  await f.jobs.runNext();f.advance(1);
  assert.deepEqual(f.jobs.archiveCompleted({before:100001,references:r.retentionReferences()}).retiredIds,[]);
  r.close();const k=f.runtime();k.arm();k.tick();
  assert.equal(k.status(id).state,"succeeded");assert.equal(f.calls(),1);assert.equal(f.jobs.list().length,1);
  assert.deepEqual(k.retentionReferences(),{ids:[],keys:[]});
});
test("stop отменяет задание с потерянным ID и не создает новое",linux,async t=>{
  const f=fixture(t,[def([focus("a"),focus("b")])]);
  const r=f.runtime({jobs:{...f.jobs,submit(p){f.jobs.submit(p);throw Error("lost");}}});
  r.arm();const id=r.start("wf","req").id;r.tick();r.pause();r.stop(id);
  assert.equal(r.status(id).state,"stopped");assert.equal(f.jobs.list()[0].state,"cancelled");
  assert.equal(await f.jobs.runNext(),null);assert.equal(f.calls(),0);
});
test("остановка running сохраняет неопределенный исход и защищает ссылку до завершения",linux,async t=>{
  let finish;
  const f=fixture(t,[def([focus("a"),focus("b")])],{execute:()=>new Promise(resolve=>{finish=resolve;})});
  const r=f.runtime();r.arm();const id=r.start("wf","req").id;r.tick();
  const work=f.jobs.runNext();await Promise.resolve();assert.equal(typeof finish,"function");
  r.stop(id);assert.equal(r.status(id).state,"stopping");assert.equal(r.retentionReferences().ids.length,1);
  finish({requested:true});await work;r.tick();
  assert.equal(r.status(id).state,"unknown");assert.equal(f.jobs.list().length,1);
});
test("отказ полномочий, неизвестный исход и таймаут останавливают цепочку",linux,async t=>{
  const f=fixture(t,[def([focus("a"),focus("b")])],{execute:async()=>{throw Error("private");}});
  const r=f.runtime();r.arm();const a=r.start("wf","a").id;f.allow(false);r.tick();
  assert.equal(r.status(a).reason,"PERMISSION_DENIED");assert.equal(f.jobs.list().length,0);
  f.allow(true);const b=r.start("wf","b").id;r.tick();await f.jobs.runNext();r.tick();
  assert.equal(r.status(b).state,"unknown");assert.equal(f.jobs.list().length,1);
});
test("потеря истории ожидания и истечение срока не пропускают следующий шаг",linux,t=>{
  const f=fixture(t,[def([wait("w"),focus("a")])]),r=f.runtime();r.arm();
  const a=r.start("wf","a").id;r.tick();f.advance(1000);r.tick();assert.equal(r.status(a).reason,"EVENT_TIMEOUT");
  const b=r.start("wf","b").id;r.tick();for(let i=0;i<513;i++)f.emit("OTHER");
  r.tick();assert.equal(r.status(b).reason,"EVENT_GAP");assert.deepEqual(f.jobs.list(),[]);
});
test("смена principal, несовпадение определения и конкурирующий писатель отклоняются",linux,t=>{
  const definition=def([delay("a")]),f=fixture(t,[definition]),r=f.runtime();
  assert.throws(()=>f.runtime(),{code:"WORKFLOW_BUSY"});
  assert.throws(()=>f.runtime({jobs:{...f.jobs,ownerKey:"wrong"}}),{code:"ACCOUNT_MISMATCH"});
  r.arm();r.start("wf","req");r.tick();r.close();
  assert.throws(()=>f.runtime({definitions:[def([delay("changed")])]}),{code:"WORKFLOW_DEFINITION_CHANGED"});
  const k=f.runtime();f.revoke();assert.throws(()=>k.tick(),/ACCOUNT_CHANGED/);
});
test("поврежденный снимок не заменяется, отказ фиксации не вызывает submit",linux,t=>{
  const f=fixture(t,[def([focus("a")])]),r=f.runtime();r.arm();r.start("wf","req");
  fs.renameSync(f.file,f.file+".backup");fs.mkdirSync(f.file);
  assert.throws(()=>r.tick(),{code:"WORKFLOW_UNAVAILABLE"});assert.equal(f.jobs.list().length,0);
  r.close();fs.rmdirSync(f.file);fs.renameSync(f.file+".backup",f.file);
  const x=JSON.parse(fs.readFileSync(f.file,"utf8"));x.data.cursor++;const corrupted=JSON.stringify(x);fs.writeFileSync(f.file,corrupted);
  assert.throws(()=>f.runtime(),{code:"INVALID_WORKFLOW_STORE"});assert.equal(fs.readFileSync(f.file,"utf8"),corrupted);
});
test("квота запусков не забывает ручной ключ и не создает новый запуск",linux,t=>{
  const f=fixture(t,[def([{id:"stop",type:"stop"}])]),r=f.runtime();r.arm();
  const first=r.start("wf","req-0").id;r.tick();
  for(let i=1;i<MAX_RUNS;i++){r.start("wf","req-"+i);r.tick();}
  assert.throws(()=>r.start("wf","overflow"),{code:"WORKFLOW_STORE_FULL"});
  assert.equal(r.start("wf","req-0").id,first);assert.equal(f.jobs.list().length,0);
});
