"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createMcpSession,serveStdio,parseArgs,MAX_FRAME}=require("./automation-mcp.js");
const {openAutomationService}=require("./automation-service.js");
const {bindClient}=require("./chatgptctl.js");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const methods=["automation.status","job.list","job.submit","job.cancel","workflow.start","workflow.stop","workflow.import",
  "workflow.enable","workflow.remove","workflow.approve","app.focus","chat.open","chat.draft","workflow.export","workflow.history"];
const msg=(id,method,params={})=>({jsonrpc:"2.0",id,method,params});
const init=(s,version="2025-06-18")=>s.handle(msg(1,"initialize",{protocolVersion:version,clientInfo:{name:"test",version:"1"},capabilities:{}}));
async function ready(s){await init(s);await s.handle({jsonrpc:"2.0",method:"notifications/initialized"});}
const list=s=>s.handle(msg(2,"tools/list"));
const call=(s,name,args={})=>s.handle(msg(3,"tools/call",{name,arguments:args}));
const payload=r=>JSON.parse(r.result.content[0].text);
function fixture(groups=["read"]){
  const calls=[];let available=[...methods],failure=null,jobMethods=["app.focus","chat.open"];
  const invoke=async(method,params)=>{
    calls.push({method,params});
    if(method==="bridge.capabilities")return {protocol:1,methods:available,...(jobMethods===undefined?{}:{jobMethods})};
    if(failure)throw Object.assign(Error("PRIVATE VALUE"),{code:failure});
    return {ok:true};
  };
  return {s:createMcpSession({invoke,groups}),calls,setMethods:m=>{available=m;},setJobs:m=>{jobMethods=m;},fail:c=>{failure=c;}};
}
test("инициализация MCP, согласование версии и обязательное уведомление",async()=>{
  const {s,calls}=fixture();
  assert.equal((await list(s)).error.code,-32000);
  assert.equal((await init(s,"2025-11-25")).result.protocolVersion,"2025-11-25");
  assert.equal((await list(s)).error.code,-32000);
  assert.equal(await s.handle({jsonrpc:"2.0",method:"notifications/initialized",params:{_meta:{}}}),null);
  assert.ok((await list(s)).result.tools.length>0);
  assert.equal((await init(s)).error.code,-32600);
  assert.equal(calls.length,1);
  assert.equal((await init(fixture().s,"unknown")).result.protocolVersion,"2025-11-25");
});
test("read-only по умолчанию, даже если локальный сервис разрешает запись",async()=>{
  const {s,calls}=fixture();await ready(s);
  const tools=(await list(s)).result.tools;
  assert.ok(tools.every(t=>t.annotations.readOnlyHint&&t.inputSchema.additionalProperties===false));
  assert.ok(tools.some(t=>t.name==="jobs_list"));
  for(const name of ["job_focus","job_open_chat","workflow_start","workflow_approve","workflow_import","app_focus","chat_draft"])
    assert.equal((await call(s,name)).error.code,-32602);
  assert.ok(calls.every(c=>c.method==="bridge.capabilities"));
});
test("явные группы, пересечение grants и закрытая схема аргументов",async()=>{
  const f=fixture(["read","jobs","run","manage"]);await ready(f.s);
  const names=(await list(f.s)).result.tools.map(t=>t.name);
  assert.ok(names.includes("job_open_chat")&&names.includes("workflow_import")&&names.includes("workflow_start"));
  assert.ok(!names.includes("workflow_approve"));
  for(const args of [{idempotencyKey:"key",conversationId:"chat",method:"chat.draft"},{idempotencyKey:"bad key",conversationId:"chat"},{idempotencyKey:"key"}])
    assert.equal(payload(await call(f.s,"job_open_chat",args)).error.code,"INVALID_PARAMS");
  assert.equal(payload(await call(f.s,"workflow_import",{text:"я".repeat(7000),expectedDigest:null})).error.code,"INVALID_PARAMS");
  assert.equal(payload(await call(f.s,"job_open_chat",{idempotencyKey:"key",conversationId:"chat"})).ok,true);
  assert.deepEqual(f.calls.at(-1),{method:"job.submit",params:{idempotencyKey:"key",method:"chat.open",params:{conversationId:"chat"}}});
  f.setMethods(methods.filter(m=>m!=="job.submit"));
  assert.equal((await call(f.s,"job_open_chat",{idempotencyKey:"key",conversationId:"chat"})).error.code,-32602);
  assert.ok(!(await list(f.s)).result.tools.some(t=>t.name==="job_open_chat"));
});
test("после потери ответа нет автоматического повтора, ошибки не раскрывают данные",async()=>{
  const f=fixture(["read","run"]);await ready(f.s);f.fail("OUTCOME_UNKNOWN");
  const r=await call(f.s,"workflow_start",{id:"wf",requestId:"req"});
  assert.equal(r.result.isError,true);assert.equal(payload(r).error.code,"OUTCOME_UNKNOWN");
  assert.equal(f.calls.filter(c=>c.method==="workflow.start").length,1);
  f.fail("PRIVATE_CODE");
  assert.equal(payload(await call(f.s,"workflow_start",{id:"wf",requestId:"req"})).error.code,"INTERNAL_ERROR");
  assert.ok(!JSON.stringify(r).includes("PRIVATE"));
});
test("уведомления, batch и произвольный метод не вызывают локальные операции",async()=>{
  const f=fixture(["read","jobs"]);await ready(f.s);
  assert.equal(await f.s.handle({jsonrpc:"2.0",method:"tools/call",params:{name:"job_focus",arguments:{idempotencyKey:"a"}}}),null);
  assert.equal((await f.s.handle([msg(1,"tools/list")])).error.code,-32600);
  assert.equal((await f.s.handle(msg(1,"job.submit",{}))).error.code,-32601);
  assert.equal((await f.s.handle(msg(1,"tools/list",null))).error.code,-32602);
  assert.equal(f.calls.length,0);
});
test("каталог не расширяется в действующем сеансе при добавлении grants",async()=>{
  const f=fixture(["read","jobs"]);f.setMethods(["automation.status"]);await ready(f.s);
  assert.equal((await list(f.s)).result.tools.length,1);f.setMethods(methods);
  assert.equal((await list(f.s)).result.tools.length,1);
  assert.equal((await call(f.s,"job_focus",{idempotencyKey:"a"})).error.code,-32602);
});
test("локальные флаги не принимают произвольные полномочия",()=>{
  assert.deepEqual(parseArgs([]).groups,["read"]);
  assert.deepEqual(parseArgs(["--allow-run","--allow-jobs","--instance","cg-auto-Ab1234"]).groups,["read","run","jobs"]);
  for(const args of [["--allow-approve"],["--allow-all"],["--instance","bad"],["--timeout","49"],["--allow-run","--allow-run"]])
    assert.throws(()=>parseArgs(args));
});
test("stdio: фрагменты, несколько строк, UTF-8 и отсутствие ответа на уведомление",async()=>{
  const f=fixture();let output="";
  const text=[msg(1,"initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"тест",version:"1"}}),
    {jsonrpc:"2.0",method:"notifications/initialized"},msg(2,"tools/list")].map(x=>JSON.stringify(x)).join("\n")+"\n";
  const bytes=Buffer.from(text),cut=bytes.indexOf(Buffer.from("тест"))+1;
  await serveStdio({input:[bytes.subarray(0,cut),bytes.subarray(cut)],output:{write(s,cb){output+=s;cb();}},session:f.s});
  const replies=output.trim().split("\n").map(JSON.parse);
  assert.equal(replies.length,2);assert.equal(replies[0].id,1);assert.equal(replies[1].id,2);
});
test("stdio: ограничение фрейма, битый JSON и незавершенная строка",async()=>{
  const f=fixture();let output="";
  const out={write(s,cb){output+=s;cb();}};
  await serveStdio({input:[Buffer.from("{\n")],output:out,session:f.s});
  assert.equal(JSON.parse(output).error.code,-32700);
  await assert.rejects(serveStdio({input:[Buffer.alloc(MAX_FRAME+1,65)],output:out,session:f.s}),/MCP_FRAME_TOO_LARGE/);
  await assert.rejects(serveStdio({input:[Buffer.from("{}")],output:out,session:f.s}),/MCP_TRUNCATED_FRAME/);
});
test("реальный Unix socket: MCP не исполняет задания напрямую и не переключает экземпляр",{skip:process.platform!=="linux"},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"mcp-")),state=path.join(root,"state");
  fs.mkdirSync(state,{mode:0o700});let calls=0;
  const start=()=>openAutomationService({enabled:true,root:state,principal:{accountId:"account",userId:"user"},
    guard:()=>{},watchRevoke:()=>()=>{},authorize:()=>true,execute:async()=>{calls++;return {requested:true};},
    serve:true,runtimeDir:root,grants:["bridge.read","ui.navigate","jobs.read","jobs.write"]});
  let service=await start();t.after(async()=>{await service.close();fs.rmSync(root,{recursive:true,force:true});});
  const s=createMcpSession({invoke:bindClient({root}),groups:["read","jobs"]});await ready(s);
  const listed=(await list(s)).result.tools;
  assert.ok(listed.some(t=>t.name==="job_focus"));
  assert.ok(!listed.some(t=>t.name==="job_open_chat"));
  const r=payload(await call(s,"job_focus",{idempotencyKey:"req"}));assert.equal(r.state,"queued");assert.equal(calls,0);
  service.arm();await service.tick();assert.equal(calls,1);
  assert.equal(payload(await call(s,"job_status",{id:r.id})).state,"succeeded");
  await service.close();service=await start();
  const unavailable=await list(s);
  assert.deepEqual(unavailable,{jsonrpc:"2.0",id:2,error:{code:-32000,message:"BRIDGE_UNAVAILABLE"}});
  assert.equal(calls,1);
});

test("MCP: виды заданий пересекаются с каталогом host, старый host не подтверждает поддержку",async()=>{
  const f=fixture(["read","jobs"]);f.setJobs(["app.focus"]);await ready(f.s);
  const names=(await list(f.s)).result.tools.map(t=>t.name);
  assert.ok(names.includes("job_focus"));assert.ok(!names.includes("job_open_chat"));
  assert.equal((await call(f.s,"job_open_chat",{idempotencyKey:"key",conversationId:"chat"})).error.code,-32602);
  f.setJobs([]);assert.equal((await call(f.s,"job_focus",{idempotencyKey:"key"})).error.code,-32602);
  f.setJobs(["app.focus","chat.open"]);assert.ok(!(await list(f.s)).result.tools.some(t=>t.name==="job_open_chat"));
  const old=fixture(["read","jobs"]);old.setJobs(undefined);await ready(old.s);
  assert.ok(!(await list(old.s)).result.tools.some(t=>["job_open_chat","job_focus"].includes(t.name)));
  const bad=fixture(["read","jobs"]);bad.setJobs(["app.focus","unknown"]);await ready(bad.s);
  assert.deepEqual((await list(bad.s)).error,{code:-32000,message:"UNAVAILABLE"});
});
