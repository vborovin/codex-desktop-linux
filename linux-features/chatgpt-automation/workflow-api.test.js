"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto");
const {openJobs}=require("./jobs.js");
const {openEventBus}=require("./event-bus.js");
const {openWorkflowRuntime}=require("./workflow-runtime.js");
const {workflowHandlers}=require("./workflow-api.js");
const {createDispatcher,encodeResponse}=require("./protocol.js");
const {parseArgs}=require("./chatgptctl.js");
const linux={skip:process.platform!=="linux"};
const focus=id=>({id,type:"action",method:"app.focus",params:{}});
const def=(id="wf",steps=[focus("a")],trigger={type:"manual"})=>JSON.stringify({version:2,id,trigger,variables:[],steps});
const hash=s=>createHash("sha256").update(s).digest("hex");
function fixture(t,definitions){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-api-")),principal={accountId:"account",userId:"user"};
  const jobs=openJobs({root,principal,authorize:()=>true,execute:async()=>({requested:true})});
  const bus=openEventBus({root,principal,guard:()=>{},sources:[]});const instances=[];let current=true;
  const guard=()=>{if(!current)throw Object.assign(Error("SESSION_CHANGED"),{code:"SESSION_CHANGED"});};
  function runtime(extra={}){const r=openWorkflowRuntime({root,principal,definitions,jobs,bus,guard,authorize:()=>true,...extra});instances.push(r);return r;}
  function dispatcher(r,grants){return createDispatcher({grants,handlers:workflowHandlers({runtime:r,guard})});}
  t.after(async()=>{for(const r of instances)r.close();bus.close();await jobs.close();fs.rmSync(root,{recursive:true,force:true});});
  return {runtime,dispatcher,jobs,revoke:()=>{current=false;},file:path.join(root,hash(JSON.stringify(["account","user"])),"workflows.json")};
}
const call=(d,method,params={})=>d.dispatch({method,params});
test("импорт, сохранение, экспорт и CAS обновление определения",linux,async t=>{
  const f=fixture(t),r=f.runtime(),d=f.dispatcher(r,["workflow.manage","workflow.read"]);
  const a=await call(d,"workflow.import",{text:def(),expectedDigest:null});assert.equal(a.enabled,false);
  assert.deepEqual(await call(d,"workflow.import",{text:def(),expectedDigest:null}),a);
  await assert.rejects(call(d,"workflow.import",{text:def("wf",[focus("new")]),expectedDigest:null}),{code:"WORKFLOW_DEFINITION_CHANGED"});
  const b=await call(d,"workflow.import",{text:def("wf",[focus("new")]),expectedDigest:a.digest});assert.notEqual(b.digest,a.digest);
  r.close();const k=f.runtime(),read=f.dispatcher(k,["workflow.read","workflow.manage"]);
  assert.equal((await call(read,"workflow.list")).items[0].digest,b.digest);
  const x=await call(read,"workflow.export",{id:"wf",offset:0,limit:4096});assert.equal(hash(x.text),b.digest);
  assert.equal(JSON.parse(x.text).steps[0].id,"new");
  await assert.rejects(call(read,"workflow.remove",{id:"wf",expectedDigest:a.digest}),{code:"WORKFLOW_DEFINITION_CHANGED"});
  assert.deepEqual(await call(read,"workflow.remove",{id:"wf",expectedDigest:b.digest}),{id:"wf",removed:true});
  assert.deepEqual((await call(read,"workflow.list")).items,[]);
});
test("v1 мигрирует только с исходным определением, управляемое определение переживает повторное открытие",linux,t=>{
  const original=def(),f=fixture(t,[original]),r=f.runtime();r.close();
  const x=JSON.parse(fs.readFileSync(f.file,"utf8"));delete x.data.definitions;x.version=1;x.digest=hash(JSON.stringify(x.data));fs.writeFileSync(f.file,JSON.stringify(x));
  assert.throws(()=>f.runtime({definitions:undefined}),{code:"WORKFLOW_DEFINITIONS_REQUIRED"});
  assert.throws(()=>f.runtime({definitions:[def("wf",[focus("changed")])]}),{code:"WORKFLOW_DEFINITION_CHANGED"});
  const k=f.runtime();k.importDefinition(def("extra"));k.close();
  const m=f.runtime({definitions:undefined});
  assert.deepEqual(m.snapshot().rules.map(v=>v.id),["wf","extra"]);
  assert.equal(JSON.parse(fs.readFileSync(f.file,"utf8")).version,2);
});
test("включенное правило и определения с историей защищены от замены и удаления",linux,t=>{
  const f=fixture(t,[def("manual"),def("timer",[focus("a")],{type:"interval",everyMs:60000})]),r=f.runtime();
  const timer=r.definition("timer").digest;r.enable("timer",true);
  assert.throws(()=>r.removeDefinition("timer",timer),{code:"WORKFLOW_IN_USE"});
  r.enable("timer",false);r.removeDefinition("timer",timer);
  r.arm();const run=r.start("manual","req");r.stop(run.id);const digest=r.definition("manual").digest;
  assert.throws(()=>r.removeDefinition("manual",digest),{code:"WORKFLOW_IN_USE"});
  assert.throws(()=>r.importDefinition(def("manual",[focus("b")]),digest),{code:"WORKFLOW_IN_USE"});
});
test("scope управления, запуска, чтения и подтверждения разделены",linux,async t=>{
  const f=fixture(t,[def("wf",[{id:"confirm",type:"approval",label:"Открыть чат",timeoutMs:10000},focus("a")])]),r=f.runtime();
  const read=f.dispatcher(r,["workflow.read"]),manage=f.dispatcher(r,["workflow.manage"]),runner=f.dispatcher(r,["workflow.run"]),approve=f.dispatcher(r,["workflow.approve"]);
  assert.equal((await call(read,"workflow.status")).armed,false);
  await assert.rejects(call(read,"workflow.import",{text:def("extra"),expectedDigest:null}),{code:"PERMISSION_DENIED"});
  await assert.rejects(call(manage,"workflow.start",{id:"wf",requestId:"req"}),{code:"PERMISSION_DENIED"});
  await assert.rejects(call(runner,"workflow.start",{id:"wf",requestId:"req"}),{code:"WORKFLOW_PAUSED"});
  r.arm();const a=await call(runner,"workflow.start",{id:"wf",requestId:"req"});r.tick();
  assert.equal((await call(runner,"workflow.start",{id:"wf",requestId:"req"})).id,a.id);
  const detail=await call(read,"workflow.run.status",{id:a.id});assert.equal(detail.steps[0].label,"Открыть чат");
  assert.equal(Object.hasOwn(detail,"context"),false);
  await assert.rejects(call(runner,"workflow.approve",{id:a.id,stepId:"confirm",decision:true}),{code:"PERMISSION_DENIED"});
  await call(approve,"workflow.approve",{id:a.id,stepId:"confirm",decision:true});
  assert.equal(f.jobs.list().length,0);r.tick();assert.equal(f.jobs.list().length,1);
  await call(runner,"workflow.stop",{id:a.id});assert.equal(f.jobs.list()[0].state,"cancelled");
  assert.equal((await call(read,"workflow.runs",{offset:0,limit:1})).items[0].state,"stopped");
  for(const method of ["workflow.arm","workflow.tick","workflow.pause","workflow.runNext"])await assert.rejects(call(manage,method),{code:"METHOD_NOT_FOUND"});
});
test("схема закрыта, ошибки не раскрывают текст, отзыв guard запрещает чтение",linux,async t=>{
  const f=fixture(t,[def()]),r=f.runtime(),d=f.dispatcher(r,["workflow.manage","workflow.read"]);
  await assert.rejects(call(d,"workflow.import",{text:"PRIVATE invalid JSON",expectedDigest:null}),{code:"INVALID_WORKFLOW"});
  await assert.rejects(call(d,"workflow.import",{text:"x".repeat(12000),expectedDigest:null}),{code:"INVALID_PARAMS"});
  await assert.rejects(call(d,"workflow.import",{text:def("new"),expectedDigest:null,extra:1}),{code:"INVALID_PARAMS"});
  await assert.rejects(call(d,"workflow.export",{id:"wf",offset:0,limit:4097}),{code:"INVALID_PARAMS"});
  f.revoke();await assert.rejects(call(d,"workflow.list"),{code:"SESSION_CHANGED"});
});
test("постраничный экспорт с Unicode, проверяемым digest и пределом ответа",linux,async t=>{
  const steps=Array.from({length:40},(_,i)=>({id:"a"+i,type:"approval",label:"🙂".repeat(60),timeoutMs:1000}));
  const f=fixture(t,[def("wf",steps)]),r=f.runtime(),d=f.dispatcher(r,["workflow.read"]);
  let text="",offset=0,digest=null,pages=0;
  do{const p=await call(d,"workflow.export",{id:"wf",offset,limit:4096});
    assert.ok(Buffer.byteLength(encodeResponse("id",p))<65536);
    if(digest!==null)assert.equal(p.digest,digest);digest=p.digest;text+=p.text;offset=p.nextOffset;pages++;
  }while(offset!==null);
  assert.ok(pages>1);assert.equal(hash(text),digest);assert.deepEqual(JSON.parse(text),JSON.parse(def("wf",steps)));
});
test("CLI принимает только узкие workflow-команды",()=>{
  assert.deepEqual(parseArgs(["workflow","import"]).params,{expectedDigest:null});
  assert.equal(parseArgs(["workflow","import"]).stdin,"workflow");
  assert.deepEqual(parseArgs(["workflow","reject","run","step"]).params,{id:"run",stepId:"step",decision:false});
  assert.equal(parseArgs(["workflow","export","wf"]).exportWorkflow,true);
  assert.equal(parseArgs(["workflow","disable","wf"]).params.enabled,false);
  for(const args of [["workflow","tick"],["workflow","arm"],["workflow","import","bad"],["workflow","remove","wf"],
      ["workflow","approve","run","a".repeat(65)],["workflow","runs","0","33"]])assert.throws(()=>parseArgs(args));
});
