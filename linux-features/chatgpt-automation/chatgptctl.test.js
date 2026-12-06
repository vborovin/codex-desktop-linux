"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const {startServer}=require("./server.js");
const {createDispatcher}=require("./protocol.js");
const {openJobs}=require("./jobs.js");
const {jobHandlers}=require("./jobs-api.js");
const {discover,call,parseArgs}=require("./chatgptctl.js");
const linux={skip:process.platform!=="linux"};
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"cgctl-"));const clean=[];
  t.after(async()=>{try{for(const close of clean.reverse())await close();}finally{await fs.rm(root,{recursive:true,force:true});}});
  async function start(dispatcher=createDispatcher()){
    const s=await startServer({runtimeDir:root,dispatcher,enabled:true});clean.push(()=>s.close());return s;
  }
  async function cli(args,input=""){
    const child=spawn(process.execPath,[path.join(__dirname,"chatgptctl.js"),...args],{env:{...process.env,XDG_RUNTIME_DIR:root},stdio:["pipe","pipe","pipe"]});
    let stdout="",stderr="";child.stdout.on("data",b=>stdout+=b);child.stderr.on("data",b=>stderr+=b);
    child.stdin.on("error",()=>{});child.stdin.end(input);
    const [exit]=await once(child,"close");return {exit,stdout,stderr};
  }
  return {root,start,cli,clean};
}
const name=s=>path.basename(path.dirname(s.socketPath));
test("парсер принимает только известные команды и ограниченные параметры",()=>{
  assert.deepEqual(parseArgs(["--json","jobs","submit","key","open","chat-1"]),{json:true,method:"job.submit",params:{idempotencyKey:"key",method:"chat.open",params:{conversationId:"chat-1"}}});
  assert.deepEqual(parseArgs(["jobs","events","12","4"]).params,{after:12,limit:4});
  for(const args of [["eval"],["chat","open","../x"],["chat","draft","id","secret"],["jobs","runNext"],["jobs","list","0","51"],["jobs","events","-1"],["--instance","../x","status"],["--token","x","status"],["--json","--json","status"]])assert.throws(()=>parseArgs(args));
});
test("discovery и CLI с настоящим сокетом, несколько экземпляров не выбираются автоматически",linux,async t=>{
  const f=await fixture(t);assert.deepEqual(discover(f.root),[]);
  const a=await f.start();const token=(await fs.readFile(a.tokenPath,"utf8")).trim();
  const status=await f.cli(["--json","status"]);assert.equal(status.exit,0);assert.equal(JSON.parse(status.stdout).state,"ready");assert.equal(status.stderr,"");
  const b=await f.start();assert.deepEqual(discover(f.root),[name(a),name(b)].sort());
  const ambiguous=await f.cli(["--json","status"]);assert.equal(ambiguous.exit,3);assert.equal(JSON.parse(ambiguous.stderr).error.code,"AMBIGUOUS_INSTANCE");
  const selected=await f.cli(["--json","--instance",name(a),"capabilities"]);assert.equal(selected.exit,0);assert.match(selected.stdout,/bridge.status/);
  const instances=await f.cli(["--json","instances"]);assert.deepEqual(JSON.parse(instances.stdout).instances,[name(a),name(b)].sort());
  assert.ok(!JSON.stringify([status,ambiguous,selected,instances]).includes(token));
});
test("небезопасные права и symlink токена или каталога не принимаются",linux,async t=>{
  const f=await fixture(t),s=await f.start();await fs.chmod(s.tokenPath,0o644);
  assert.deepEqual(discover(f.root),[]);await assert.rejects(call({root:f.root,instance:name(s),method:"bridge.status",params:{}}),{code:"UNSAFE_INSTANCE"});
  await fs.chmod(s.tokenPath,0o600);await fs.rename(s.tokenPath,s.tokenPath+".old");await fs.symlink(s.tokenPath+".old",s.tokenPath);
  assert.deepEqual(discover(f.root),[]);await fs.symlink(path.dirname(s.socketPath),path.join(f.root,"cg-auto-ABC123"));
  assert.deepEqual(discover(f.root),[]);await fs.chmod(f.root,0o755);assert.throws(()=>discover(f.root),{code:"UNSAFE_RUNTIME_DIR"});
});
test("черновик через stdin, не передается в argv и не выводится клиентом",linux,async t=>{
  const f=await fixture(t),seen=[];await f.start(createDispatcher({grants:["ui.draft"],handlers:{"chat.draft":p=>{seen.push(p);return {staged:true};}}}));
  const r=await f.cli(["--json","chat","draft","chat-1"],"Приватный текст\n");assert.equal(r.exit,0);assert.deepEqual(seen,[{conversationId:"chat-1",text:"Приватный текст\n"}]);assert.doesNotMatch(r.stdout+r.stderr,/Приватный/);
  const bad=await f.cli(["--json","chat","draft","chat-1"],"x".repeat(8193));assert.equal(bad.exit,2);assert.equal(seen.length,1);
});
test("очередь через CLI: постановка, повтор, статус, список, события и отмена",linux,async t=>{
  const f=await fixture(t),store=path.join(f.root,"jobs");await fs.mkdir(store,{mode:0o700});let executed=0;
  const jobs=openJobs({root:store,principal:{accountId:"account",userId:"user"},authorize:()=>true,execute:async()=>{executed++;return {requested:true};}});f.clean.push(()=>jobs.close());
  await f.start(createDispatcher({handlers:jobHandlers({jobs,guard:()=>{}}),grants:["jobs.read","jobs.write"]}));
  async function run(...args){const r=await f.cli(["--json",...args]);assert.equal(r.exit,0,r.stderr);return JSON.parse(r.stdout);}
  const a=await run("jobs","submit","key","focus");assert.equal(a.state,"queued");assert.equal((await run("jobs","submit","key","focus")).id,a.id);
  assert.equal((await run("jobs","status",a.id)).state,"queued");assert.equal((await run("jobs","list")).total,1);
  assert.equal((await run("jobs","events","0","1")).cursor,1);assert.equal((await run("jobs","cancel",a.id)).state,"cancelled");
  assert.equal((await run("jobs","result",a.id)).result,null);assert.equal(executed,0);
});
test("удаленный отказ, локальный таймаут без повтора",linux,async t=>{
  const f=await fixture(t);let calls=0;await f.start(createDispatcher({grants:["ui.navigate"],handlers:{"app.focus":(_,ctx)=>{calls++;return new Promise(resolve=>{const timer=setTimeout(()=>resolve({requested:true}),250);ctx.signal.addEventListener("abort",()=>{clearTimeout(timer);resolve({requested:true});},{once:true});});}}}));
  const denied=await f.cli(["--json","status"]);assert.equal(denied.exit,5);assert.equal(JSON.parse(denied.stderr).error.code,"PERMISSION_DENIED");
  const timed=await f.cli(["--json","--timeout","50","focus"]);assert.equal(timed.exit,6);assert.equal(JSON.parse(timed.stderr).error.code,"TIMEOUT");assert.equal(calls,1);
});
test("неверный ID ответа и превышение лимита отклоняются",linux,async t=>{
  const f=await fixture(t),dir=path.join(f.root,"cg-auto-ABC123");await fs.mkdir(dir,{mode:0o700});await fs.writeFile(path.join(dir,"token"),"a".repeat(64)+"\n",{mode:0o600});
  const socketPath=path.join(dir,"bridge.sock");let payload=JSON.stringify({v:1,id:"wrong",ok:true,result:{}})+"\n";
  const server=net.createServer({allowHalfOpen:true},socket=>{socket.on("error",()=>{});socket.once("data",()=>socket.end(payload));});
  await new Promise(resolve=>server.listen(socketPath,resolve));f.clean.push(()=>new Promise(resolve=>server.close(resolve)));await fs.chmod(socketPath,0o600);
  const opts={root:f.root,method:"bridge.status",params:{}};await assert.rejects(call(opts),{code:"INVALID_RESPONSE"});
  payload="x".repeat(65537);await assert.rejects(call(opts),{code:"INVALID_RESPONSE"});
});


test("workflow через реальный сокет: импорт stdin, экспорт, запуск и отдельное подтверждение",linux,async t=>{
  const {openEventBus}=require("./event-bus.js");
  const {openWorkflowRuntime}=require("./workflow-runtime.js");
  const {workflowHandlers}=require("./workflow-api.js");
  const f=await fixture(t),store=path.join(f.root,"workflow-store");
  await fs.mkdir(store,{mode:0o700});
  const principal={accountId:"account",userId:"user"},guard=()=>{},authorize=()=>true;
  const jobs=openJobs({root:store,principal,authorize,execute:async()=>({requested:true})});f.clean.push(()=>jobs.close());
  const bus=openEventBus({root:store,principal,guard,sources:[]});f.clean.push(()=>bus.close());
  const runtime=openWorkflowRuntime({root:store,principal,jobs,bus,guard,authorize});f.clean.push(()=>runtime.close());
  const definition={version:2,id:"wf",trigger:{type:"manual"},variables:[],
    steps:[{id:"confirm",type:"approval",label:"Подтвердить",timeoutMs:60000},{id:"focus",type:"action",method:"app.focus",params:{}}]};
  await f.start(createDispatcher({handlers:workflowHandlers({runtime,guard}),grants:["workflow.read","workflow.manage","workflow.run","workflow.approve"]}));
  async function cli(args,input=""){
    const r=await f.cli(["--json","workflow",...args],input);
    assert.equal(r.exit,0,r.stderr);return JSON.parse(r.stdout);
  }
  const imported=await cli(["import"],JSON.stringify(definition));
  assert.equal(imported.enabled,false);
  assert.deepEqual(await cli(["export","wf"]),definition);
  runtime.arm();const run=await cli(["start","wf","request"]);runtime.tick();
  const waiting=await cli(["run-status",run.id]);assert.equal(waiting.steps[0].label,"Подтвердить");
  await cli(["approve",run.id,"confirm"]);runtime.tick();assert.equal(jobs.list().length,1);
  await cli(["stop",run.id]);assert.equal(jobs.list()[0].state,"cancelled");
  assert.equal((await cli(["run-status",run.id])).state,"stopped");
  const large={...definition,id:"large",steps:Array.from({length:40},(_,i)=>({
    id:"a"+i,type:"approval",label:"🙂".repeat(60),timeoutMs:60000}))};
  runtime.importDefinition(JSON.stringify(large));
  assert.deepEqual(await cli(["export","large"]),large);
  const denied=await f.cli(["--json","workflow","import"],"x".repeat(12001));
  assert.equal(denied.exit,2);assert.equal(JSON.parse(denied.stderr).error.code,"WORKFLOW_TOO_LARGE");
});
