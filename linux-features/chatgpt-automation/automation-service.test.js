"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {openAutomationService}=require("./automation-service.js");
const {parseArgs}=require("./chatgptctl.js");
const {call}=require("./chatgptctl.js");
const linux={skip:process.platform!=="linux"};
const principal={accountId:"account",userId:"user"};
const focus={id:"focus",type:"action",method:"app.focus",params:{}};
const def=(id,trigger={type:"manual"},steps=[focus])=>JSON.stringify({version:2,id,trigger,variables:[],steps});
const grants=["bridge.read","ui.navigate","jobs.read","jobs.write","workflow.read","workflow.manage","workflow.run","workflow.approve"];
function fixture(t,opts={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"automation-service-"));
  const state=path.join(root,"state");fs.mkdirSync(state,{mode:0o700});
  let current=true,allowed=true,callback=null,calls=0,time=100000;
  const sessions=[];
  const guard=()=>{if(!current)throw Error("private session");};
  const watchRevoke=fn=>{callback=fn;return ()=>{if(callback===fn)callback=null;};};
  const authorize=()=>allowed;
  async function start(extra={}){
    const s=await openAutomationService({enabled:true,root:state,principal,guard,watchRevoke,authorize,grants,
      clock:()=>time,execute:async(c,ctx)=>{calls++;return opts.execute?opts.execute(c,ctx):{requested:true};},...opts.config,...extra});
    sessions.push(s);return s;
  }
  t.after(async()=>{for(const s of sessions)await s.close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,state,start,calls:()=>calls,allow:v=>{allowed=v;},advance:n=>{time+=n;},
    revoke:()=>{current=false;callback?.();},watched:()=>callback!==null};
}
const rpc=(s,method,params={})=>Promise.resolve().then(()=>s.dispatcher.dispatch({method,params}));
test("явный запуск, источник -> Event Bus -> workflow -> FIFO, повторное открытие без дубля",linux,async t=>{
  const f=fixture(t),watched=path.join(f.root,"watched");
  fs.writeFileSync(watched,"base");
  const config={sources:[{id:"file",type:"file",path:watched,tag:"project"}],
    definitions:[def("wf",{type:"event",name:"file.changed",tag:"project",source:"file"})]};
  const s=await f.start(config);
  assert.equal(s.status().state,"paused");assert.equal(f.calls(),0);
  assert.throws(()=>s.tick(),{code:"WORKFLOW_PAUSED"});
  await rpc(s,"workflow.enable",{id:"wf",enabled:true});
  s.arm();await s.tick();assert.equal(f.calls(),0);assert.equal(s.status().sources[0].state,"baseline");
  fs.writeFileSync(watched,"changed");assert.equal((await s.tick()).busy,false);assert.equal(f.calls(),1);
  assert.equal((await rpc(s,"workflow.runs",{offset:0,limit:10})).items[0].state,"active");
  await s.tick();assert.equal((await rpc(s,"workflow.runs",{offset:0,limit:10})).items[0].state,"succeeded");
  await s.close();const k=await f.start(config);k.arm();await k.tick();
  assert.equal(f.calls(),1);assert.equal((await rpc(k,"workflow.runs",{offset:0,limit:10})).total,1);
});
test("CLI scopes не дают прямого UI или запуска драйвера, очередь обрабатывается только после arm",linux,async t=>{
  const f=fixture(t),s=await f.start();
  for(const method of ["app.focus","chat.open","job.runNext","workflow.arm","workflow.tick"])
    await assert.rejects(rpc(s,method),{code:"METHOD_NOT_FOUND"});
  const p={idempotencyKey:"key",method:"app.focus",params:{}};
  const j=await rpc(s,"job.submit",p);
  assert.equal((await rpc(s,"job.submit",p)).id,j.id);assert.equal(f.calls(),0);
  s.arm();await s.tick();assert.equal(f.calls(),1);s.pause();
  assert.equal((await rpc(s,"job.status",{id:j.id})).state,"succeeded");
  assert.equal(s.status().state,"paused");
  await s.close();const k=await f.start({grants:["bridge.read","jobs.write"]});
  await assert.rejects(rpc(k,"job.submit",{...p,idempotencyKey:"new"}),{code:"PERMISSION_DENIED"});
});
test("один цикл, пауза не отменяет начатое действие и не запускает следующее",linux,async t=>{
  let finish,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const f=fixture(t,{execute:()=>new Promise(resolve=>{finish=resolve;entered();})}),s=await f.start();
  await rpc(s,"job.submit",{idempotencyKey:"a",method:"app.focus",params:{}});
  await rpc(s,"job.submit",{idempotencyKey:"b",method:"app.focus",params:{}});
  s.arm();const cycle=s.tick();await started;
  assert.throws(()=>s.tick(),{code:"BUSY"});s.pause();finish({requested:true});await cycle;
  assert.equal(f.calls(),1);assert.equal(s.status().state,"paused");
  assert.throws(()=>s.tick(),{code:"WORKFLOW_PAUSED"});
  assert.deepEqual((await rpc(s,"job.list",{offset:0,limit:10})).items.map(j=>j.state),["succeeded","queued"]);
});
test("отзыв сессии прерывает исполнитель, отзывает RPC и сохраняет unknown",linux,async t=>{
  let entered;const started=new Promise(resolve=>{entered=resolve;});
  const f=fixture(t,{execute:(_,ctx)=>new Promise(resolve=>{
    ctx.signal.addEventListener("abort",()=>resolve({requested:true}),{once:true});entered();
  })});
  const s=await f.start();
  const j=await rpc(s,"job.submit",{idempotencyKey:"a",method:"app.focus",params:{}});
  await rpc(s,"job.submit",{idempotencyKey:"b",method:"app.focus",params:{}});
  s.arm();const work=s.tick();await started;f.revoke();
  await assert.rejects(rpc(s,"bridge.status"),{code:"SESSION_CHANGED"});
  await work.catch(()=>{});await s.close();
  assert.equal(s.status().state,"closed");assert.equal(f.calls(),1);assert.equal(f.watched(),false);
  const {openJobs}=require("./jobs.js");
  const jobs=openJobs({root:f.state,principal,authorize:()=>true,execute:async()=>({requested:true})});
  try{assert.equal(jobs.status(j.id).state,"unknown");assert.equal(jobs.list()[1].state,"queued");}finally{await jobs.close();}
});
test("ошибки источника изолированы, отказ полномочий останавливает драйвер без исполнения",linux,async t=>{
  const f=fixture(t),s=await f.start({sources:[{id:"mail",type:"mailbox",tag:"COORD",path:path.join(f.root,"missing")}]});
  const j=await rpc(s,"job.submit",{idempotencyKey:"a",method:"app.focus",params:{}});
  s.arm();f.allow(false);await assert.rejects(s.tick(),{code:"PERMISSION_DENIED"});
  assert.equal(f.calls(),0);assert.equal(s.status().state,"paused");
  assert.equal(s.status().sources[0].code,"SOURCE_READ_FAILED");
  assert.equal((await rpc(s,"job.status",{id:j.id})).state,"queued");
  f.allow(true);s.arm();await s.tick();assert.equal(f.calls(),1);
});
test("retention только при паузе, защищает активное намерение workflow",linux,async t=>{
  const f=fixture(t),s=await f.start({definitions:[def("wf")]});
  s.arm();const r=await rpc(s,"workflow.start",{id:"wf",requestId:"req"});await s.tick();
  assert.throws(()=>s.archiveCompleted({before:100001}),{code:"BUSY"});
  s.pause();f.advance(1);
  assert.deepEqual(s.archiveCompleted({before:100001}).retiredIds,[]);
  s.arm();await s.tick();s.pause();
  assert.equal((await rpc(s,"workflow.run.status",{id:r.id})).state,"succeeded");
  assert.equal(s.archiveCompleted({before:100001}).retiredIds.length,1);
});
test("неуспешная инициализация освобождает блокировки, отключенный сервис не стартует",linux,async t=>{
  const f=fixture(t);
  await assert.rejects(f.start({enabled:false}),{code:"PERMISSION_DENIED"});
  await assert.rejects(f.start({definitions:["bad"]}),{code:"INVALID_WORKFLOW"});
  assert.equal(f.watched(),false);
  const s=await f.start();assert.equal(s.status().state,"paused");
  await s.close();assert.equal(f.watched(),false);
});
test("CLI диагностика, настоящий Unix socket и ограниченный таймер",linux,async t=>{
  const f=fixture(t),s=await f.start({serve:true,runtimeDir:f.root});
  assert.equal(parseArgs(["automation","status"]).method,"automation.status");
  assert.throws(()=>parseArgs(["automation","arm"]));
  assert.equal((await call({root:f.root,method:"automation.status",params:{}})).state,"paused");
  await call({root:f.root,method:"job.submit",params:{idempotencyKey:"a",method:"app.focus",params:{}}});
  s.arm();s.startPolling(1000);
  assert.throws(()=>s.startPolling(1000),{code:"BUSY"});
  const deadline=Date.now()+5000;while(!f.calls()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  s.stopPolling();assert.equal(f.calls(),1);assert.equal(s.status().polling,false);
  await s.close();assert.equal(fs.existsSync(s.endpoint.socketPath),false);
});


test("отзыв непосредственно при регистрации не открывает сервис",linux,async t=>{
  const f=fixture(t);let unsubscribed=false;
  await assert.rejects(f.start({watchRevoke:fn=>{fn();return ()=>{unsubscribed=true;};}}),{code:"SESSION_CHANGED"});
  assert.equal(unsubscribed,true);assert.equal(f.calls(),0);
  const s=await f.start();assert.equal(s.status().state,"paused");
});
test("старый Scheduler блокирует параллельный драйвер и небезопасную очистку",linux,async t=>{
  const f=fixture(t),s=await f.start(),account=path.join(f.state,s.ownerKey);
  const legacyLock=path.join(account,".scheduler.lock"),legacy=path.join(account,"scheduler.json");
  fs.writeFileSync(legacyLock,"");
  assert.throws(()=>s.arm(),{code:"LEGACY_SCHEDULER_BUSY"});
  fs.unlinkSync(legacyLock);
  s.arm();fs.writeFileSync(legacyLock,"");
  await assert.rejects(s.tick(),{code:"LEGACY_SCHEDULER_BUSY"});
  assert.equal(s.status().state,"paused");
  fs.unlinkSync(legacyLock);fs.writeFileSync(legacy,"{}");
  assert.throws(()=>s.archiveCompleted({before:100001}),{code:"LEGACY_SCHEDULER_BUSY"});
  fs.unlinkSync(legacy);assert.deepEqual(s.archiveCompleted({before:100001}).retiredIds,[]);
});

test("capabilities: поддержка задания не равна grants, неподдержанное задание отклоняется",linux,async t=>{
  const f=fixture(t),s=await f.start({jobMethods:["app.focus"]});
  assert.deepEqual((await rpc(s,"bridge.capabilities")).jobMethods,["app.focus"]);
  await assert.rejects(rpc(s,"job.submit",{idempotencyKey:"open",method:"chat.open",params:{conversationId:"chat"}}),{code:"PERMISSION_DENIED"});
  assert.equal(f.calls(),0);await s.close();
  const k=await f.start({jobMethods:["app.focus","chat.open"],grants:["bridge.read","jobs.write"]});
  assert.deepEqual((await rpc(k,"bridge.capabilities")).jobMethods,[]);
  await assert.rejects(rpc(k,"job.submit",{idempotencyKey:"focus",method:"app.focus",params:{}}),{code:"PERMISSION_DENIED"});
});
