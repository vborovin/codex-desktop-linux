"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {openAutomationService}=require("./automation-service.js");
const linux={skip:process.platform!=="linux"};
const def=JSON.stringify({version:2,id:"wf",trigger:{type:"manual"},variables:[],
  steps:[{id:"approval",type:"approval",label:"Разрешить фокус",timeoutMs:60000},{id:"focus",type:"action",method:"app.focus",params:{}}]});
test("консоль владельца работает с отдельным каталогом, внешний RPC не получает approval",linux,async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"owner-console-"));let calls=0,consents=[];
  const config={enabled:true,root,principal:{accountId:"account",userId:"user"},guard:()=>{},watchRevoke:()=>()=>{},
    authorize:()=>true,execute:async()=>{calls++;return {requested:true};},grants:["bridge.read","ui.navigate"],
    ownerUi:{confirm:async info=>{consents.push(info);return true;}}};
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  await assert.rejects(openAutomationService({...config,grants:["bridge.read","workflow.approve"]}),{code:"INVALID_PARAMS"});
  const s=await openAutomationService(config);t.after(()=>s.close());
  try{
    const call=(action,params={})=>s.ownerConsole.invoke(action,params);
    const imported=await call("saveDefinition",{text:def,expectedDigest:null});assert.equal(imported.ok,true);
    const ext=method=>s.dispatcher.dispatch({method,params:{}});
    assert.ok(!(await ext("bridge.capabilities")).methods.includes("workflow.approve"));
    await assert.rejects(ext("workflow.approve"),{code:"PERMISSION_DENIED"});
    await assert.rejects(ext("owner.approval"),{code:"METHOD_NOT_FOUND"});
    assert.equal((await call("arm",{interval:60000})).ok,true);s.stopPolling();
    const started=await call("start",{id:"wf",requestId:"req"});assert.equal(started.ok,true);
    await s.tick();assert.equal(calls,0);
    const approved=await call("approval",{id:started.result.id,stepId:"approval",decision:true});
    assert.equal(approved.ok,true);await s.tick();await s.tick();assert.equal(calls,1);
    assert.deepEqual(consents.map(v=>v.kind),["arm","approval"]);
    assert.equal((await call("runDetail",{id:started.result.id})).result.state,"succeeded");
  }finally{await s.close();}
  assert.deepEqual(await s.ownerConsole.invoke("overview"),{ok:false,code:"SESSION_CHANGED"});
});
