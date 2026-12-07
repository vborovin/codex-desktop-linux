"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {spawnSync}=require("node:child_process");
const {openEventBus}=require("./event-bus.js");
const {openEventSource,sourceRegistration,MAX_FILE}=require("./event-sources.js");
const {openJobs}=require("./jobs.js");
const {openWorkflowRuntime}=require("./workflow-runtime.js");
const {compileWorkflow,initialContext}=require("./workflow-model.js");
const linux={skip:process.platform!=="linux"};
function fixture(t,configs,extraSources=[]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"event-sources-")),principal={accountId:"account",userId:"user"};
  const guard=()=>{},clean=[];
  const normalized=configs.map(c=>({...c,path:path.join(root,c.path)}));
  const bus=openEventBus({root,principal,guard,sources:[...normalized.map(sourceRegistration),...extraSources]});
  clean.push(()=>bus.close());
  function source(i=0,extra={}){const s=openEventSource({root,principal,guard,bus,config:normalized[i],...extra});clean.push(()=>s.close());return s;}
  t.after(async()=>{for(const close of clean.reverse())await close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,principal,guard,bus,configs:normalized,source,clean};
}
const file={id:"files",type:"file",path:"watched.txt",tag:"project"};
const mailbox={id:"mailbox",type:"mailbox",path:"mailbox.json",tag:"COORD"};
test("файл: baseline, изменение, удаление, повторное создание и перезапуск",linux,t=>{
  const f=fixture(t,[file]),p=f.configs[0].path,s=f.source();
  assert.equal(s.poll().state,"baseline");assert.equal(f.bus.read().head,0);
  fs.writeFileSync(p,"first");assert.equal(s.poll().event.sourceSeq,1);
  fs.writeFileSync(p,"first");assert.equal(s.poll().state,"unchanged");
  fs.writeFileSync(p,"second");assert.equal(s.poll().event.name,"file.changed");
  s.close();const k=f.source();assert.equal(k.poll().state,"unchanged");
  fs.unlinkSync(p);assert.equal(k.poll().event.sourceSeq,3);
  fs.writeFileSync(p,"second");assert.equal(k.poll().event.sourceSeq,4);
  assert.deepEqual(f.bus.read().events.map(e=>e.tag),Array(4).fill("project"));
});
test("потерянный ответ publish восстанавливается по тому же номеру до новой выборки",linux,t=>{
  const f=fixture(t,[file]),p=f.configs[0].path;fs.writeFileSync(p,"base");
  const publisher=f.bus.publisher("files");
  const proxy={...f.bus,publisher:()=>({publish(v){publisher.publish(v);throw Error("lost");}})};
  const s=f.source(0,{bus:proxy});s.poll();fs.writeFileSync(p,"change");
  assert.throws(()=>s.poll(),/lost/);assert.equal(s.status().pending,true);assert.equal(f.bus.read().head,1);
  s.close();fs.writeFileSync(p,"newer");const k=f.source();
  assert.equal(k.poll().event.sourceSeq,1);assert.equal(f.bus.read().head,1);
  assert.equal(k.poll().event.sourceSeq,2);assert.equal(f.bus.read().head,2);
  assert.equal(k.poll().state,"unchanged");
});
test("сбой до публикации не теряет намерение и не создает разрыв счетчика",linux,t=>{
  const f=fixture(t,[file]),p=f.configs[0].path,s=f.source(0,{bus:{...f.bus,publisher:()=>({publish(){throw Error("offline");}})}});
  s.poll();fs.writeFileSync(p,"one");assert.throws(()=>s.poll(),/offline/);
  assert.equal(f.bus.read().head,0);s.close();const k=f.source();
  assert.equal(k.poll().event.sourceSeq,1);assert.equal(k.poll().state,"unchanged");
});
test("несовпадающий счетчик, конфигурация и второй писатель отклоняются",linux,t=>{
  const f=fixture(t,[file]),s=f.source();s.poll();
  assert.throws(()=>f.source(),{code:"SOURCE_BUSY"});
  f.bus.publisher("files").publish({sourceSeq:1,name:"file.changed",tag:"project"});
  assert.throws(()=>s.poll(),{code:"SOURCE_SEQUENCE_MISMATCH"});s.close();
  assert.throws(()=>f.source(0,{config:{...f.configs[0],tag:"other"}}),{code:"SOURCE_CONFIG_CHANGED"});
  assert.throws(()=>f.source(),{code:"SOURCE_SEQUENCE_MISMATCH"});
});
test("источник отклоняет symlink, слишком большой файл и неверный principal",linux,t=>{
  const f=fixture(t,[file]),p=f.configs[0].path,s=f.source();
  assert.throws(()=>f.source(0,{principal:{accountId:"other",userId:"user"}}),{code:"ACCOUNT_MISMATCH"});
  const other=path.join(f.root,"other");fs.writeFileSync(other,"private");fs.symlinkSync(other,p);
  assert.throws(()=>s.poll(),{code:"UNSAFE_SOURCE_PATH"});fs.unlinkSync(p);
  fs.writeFileSync(p,Buffer.alloc(MAX_FILE+1));assert.throws(()=>s.poll(),{code:"SOURCE_TOO_LARGE"});
  assert.equal(f.bus.read().head,0);
});
test("Mailbox: порядок не влияет, revision и состав влияют, неправильный recipient отклоняется",linux,t=>{
  const f=fixture(t,[mailbox]),p=f.configs[0].path,s=f.source();
  const a={id:"msg-1",revision:"r1"},b={id:"msg-2",revision:"r1"};
  const put=(messages,recipient="COORD")=>fs.writeFileSync(p,JSON.stringify({version:1,recipient,messages}));
  put([a,b]);assert.equal(s.poll().state,"baseline");put([b,a]);assert.equal(s.poll().state,"unchanged");
  put([a,{...b,revision:"r2"}]);assert.equal(s.poll().event.name,"mailbox.changed");
  put([a]);assert.equal(s.poll().event.tag,"COORD");
  put([a,a]);assert.throws(()=>s.poll(),{code:"INVALID_MAILBOX_SNAPSHOT"});
  put([a],"OTHER");assert.throws(()=>s.poll(),{code:"INVALID_MAILBOX_SNAPSHOT"});
  put([{...a,text:"private"}]);assert.throws(()=>s.poll(),{code:"INVALID_MAILBOX_SNAPSHOT"});
  assert.equal(f.bus.read().head,2);assert.doesNotMatch(JSON.stringify(f.bus.read()),/msg-1|private/);
});
test("Git: HEAD меняется при commit, но не при изменении рабочего дерева",
  {skip:process.platform!=="linux"||!fs.existsSync("/usr/bin/git")},t=>{
  const f=fixture(t,[{id:"git",type:"git",path:"repo",tag:"project"}]),p=f.configs[0].path;fs.mkdirSync(p);
  const git=(...args)=>{const r=spawnSync("/usr/bin/git",["-C",p,...args],{encoding:"utf8",env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"}});
    assert.equal(r.status,0,r.stderr);};
  git("init","-q");git("config","user.name","Test");git("config","user.email","test@example.invalid");
  const s=f.source();assert.throws(()=>s.poll(),{code:"GIT_SOURCE_UNAVAILABLE"});
  const target=path.join(p,"a");fs.writeFileSync(target,"one");git("add","a");git("commit","-qm","first");
  assert.equal(s.poll().state,"baseline");fs.writeFileSync(target,"two");assert.equal(s.poll().state,"unchanged");
  git("add","a");git("commit","-qm","second");assert.equal(s.poll().event.name,"git.head.changed");
  assert.equal(s.poll().state,"unchanged");s.close();const k=f.source();assert.equal(k.poll().state,"unchanged");
});
test("source селектор не меняет digest старых определений и проверяет контекст",()=>{
  const base={version:2,id:"wf",trigger:{type:"event",name:"mailbox.changed",tag:null},variables:[],
    steps:[{id:"a",type:"action",method:"app.focus",params:{}}]};
  const old=compileWorkflow(JSON.stringify(base));assert.deepEqual(old.definition,base);
  const p=compileWorkflow(JSON.stringify({...base,trigger:{...base.trigger,source:"mailbox"}}));
  assert.notEqual(p.digest,old.digest);
  assert.throws(()=>initialContext(p,{seq:1,name:"mailbox.changed",tag:"COORD",source:"other"}),{code:"INVALID_CONTEXT"});
  assert.equal(initialContext(p,{seq:1,name:"mailbox.changed",tag:"COORD",source:"mailbox"}).event.source,"mailbox");
});
test("реальный Runtime фильтрует источник при trigger и wait_event",linux,async t=>{
  const f=fixture(t,[mailbox],[{id:"other",names:["mailbox.changed"]}]),p=f.configs[0].path,s=f.source();
  const put=revision=>fs.writeFileSync(p,JSON.stringify({version:1,recipient:"COORD",messages:[{id:"msg",revision}]}));
  put("r1");s.poll();
  const jobs=openJobs({root:f.root,principal:f.principal,authorize:()=>true,execute:async()=>({requested:true})});f.clean.push(()=>jobs.close());
  const def={version:2,id:"wf",trigger:{type:"event",name:"mailbox.changed",tag:"COORD",source:"mailbox"},variables:[],
    steps:[{id:"wait",type:"wait_event",name:"mailbox.changed",tag:"COORD",timeoutMs:60000,source:"mailbox"},
      {id:"focus",type:"action",method:"app.focus",params:{}}]};
  const r=openWorkflowRuntime({root:f.root,principal:f.principal,guard:f.guard,authorize:()=>true,jobs,bus:f.bus,definitions:[JSON.stringify(def)]});
  f.clean.push(()=>r.close());r.enable("wf",true);r.arm();
  const other=f.bus.publisher("other");
  other.publish({sourceSeq:1,name:"mailbox.changed",tag:"COORD"});r.tick();assert.equal(r.snapshot().runs.length,0);
  put("r2");s.poll();r.tick();assert.equal(r.snapshot().runs.length,1);assert.equal(jobs.list().length,0);
  other.publish({sourceSeq:2,name:"mailbox.changed",tag:"COORD"});r.tick();assert.equal(jobs.list().length,0);
  put("r3");s.poll();r.tick();assert.equal(jobs.list().length,1);await jobs.runNext();r.tick();
  assert.equal(r.snapshot().runs[0].state,"succeeded");
});
