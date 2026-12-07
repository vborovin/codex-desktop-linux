"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const editor=require("./editor-model.js");
const {createAutomationCenter}=require("./automation-ui.js");
const {createOwnerConsole}=require("./owner-console.js");
const {compileWorkflow}=require("./workflow-model.js");
const {BridgeError}=require("./protocol.js");
const base=()=>editor.newDefinition();
const compile=v=>compileWorkflow(JSON.stringify(v));
test("визуальное дерево: добавление ветвей, перемещение и стабильные уникальные ID",()=>{
  const d=base(),a=editor.edit(d,"add",["steps"],"parallel");
  assert.equal(d.steps.length,1);assert.equal(a.steps.length,2);
  const b=editor.edit(a,"add",["steps",1,"branches",0],"delay");
  const c=editor.edit(b,"move",["steps",1,"branches",0,1],-1);
  assert.equal(c.steps[1].branches[0][0].type,"delay");
  const ids=editor.walk(c).nodes.map(n=>n.id);assert.equal(new Set(ids).size,ids.length);
  assert.equal(compile(c).nodeCount,5);
  assert.equal(editor.edit(c,"remove",["steps",1,"branches",0,0]).steps[1].branches[0].length,1);
});
test("условия, switch и последовательности сохраняют структуру модели",()=>{
  let d=editor.edit(base(),"add",["steps"],"if");
  d=editor.edit(d,"add",["steps",1,"then"],"switch");
  d=editor.edit(d,"add",["steps",1,"then",0,"cases",0,"steps"],"sequence");
  d=editor.edit(d,"add",["steps",1,"else"],"approval");
  assert.equal(compile(d).nodeCount,6);
  assert.equal(editor.groups(d.steps[1]).length,2);
  for(const type of ["manual","event","interval","calendar"])assert.equal(compile({...d,trigger:editor.trigger(type)}).definition.trigger.type,type);
});
test("редактор не меняет исходный объект, ID и произвольные пути",()=>{
  const d=base(),original=JSON.stringify(d);
  for(const [op,p,v] of [["add",["__proto__"],"delay"],["move",["steps",0],2],
    ["replace",["steps",0],{id:"other",type:"stop"}],["remove",["variables",0]]])
    assert.throws(()=>editor.edit(d,op,p,v));
  assert.equal(JSON.stringify(d),original);
  const changed=editor.edit(d,"replace",["steps",0],{id:"step-1",type:"action",method:"chat.open",params:{conversationId:{literal:"chat"}}});
  assert.equal(compile(changed).definition.steps[0].method,"chat.open");
  assert.throws(()=>compile(editor.edit(d,"add",["steps"],"set")),{code:"INVALID_WORKFLOW"});
});
test("лимит модели и повтор ID проверяются до визуализации",()=>{
  let d={...base(),steps:Array.from({length:64},(_,i)=>({id:"n"+i,type:"stop"}))};
  assert.throws(()=>editor.edit(d,"add",["steps"],"delay"),/WORKFLOW_LIMIT/);
  d={...base(),steps:[base().steps[0],base().steps[0]]};
  assert.throws(()=>editor.walk(d),/INVALID_WORKFLOW/);
});
test("React entrypoint не получает полномочий без привязки и sessionKey",()=>{
  const React={createElement:(type,props,...children)=>({type,props,children})};
  const Center=createAutomationCenter(React);
  assert.equal(Center({}).type,"p");
  const bridge={invoke:()=>{}};
  assert.equal(Center({bridge}).type,"p");
  const bound=Center({bridge,sessionKey:"session-a"});
  assert.equal(typeof bound.type,"function");assert.equal(bound.props.key,"session-a");
  assert.equal(Center({bridge,sessionKey:"session-b"}).props.key,"session-b");
});
test("центр использует переданный штатный Button, по умолчанию открывает сценарии",()=>{
  const React={createElement:(type,props,...children)=>({type,props,children}),
    useState:value=>[value,()=>{}],useRef:value=>({current:value}),useEffect:()=>{}};
  function NativeButton(){}
  const Center=createAutomationCenter(React,{Button:NativeButton});
  const bound=Center({bridge:{invoke:()=>{}},sessionKey:"test"});
  const tree=bound.type(bound.props);
  const buttons=[];
  function visit(n){if(!n||typeof n!=="object")return;if(n.type===NativeButton)buttons.push(n);for(const child of n.children??[])visit(child);}
  visit(tree);
  assert.ok(buttons.length>=8);
  assert.equal(buttons[0].children[0],"Сценарии");
  assert.equal(buttons[0].props["aria-pressed"],true);
  assert.equal(buttons[0].props.color,"secondary");
  assert.equal(buttons[0].props.style,undefined);
});
function fixture(opts={}){
  let current=true,armed=false,polling=false,runState="active",decision=null,label="Подтвердить",deadline=10000;
  let dialog,exec=0,approvals=0,submitted=0;const calls=[];
  const def=compile(base());
  const runtime={
    definition:id=>({id,digest:def.digest,definition:def.definition}),
    importDefinition:(text,expectedDigest)=>{submitted++;return {id:compileWorkflow(text).definition.id,expectedDigest};},
    approve:(id,stepId,yes)=>{approvals++;decision=yes;return {id,state:"active",reason:null};}
  };
  const dispatch=async({method,params})=>{
    calls.push({method,params});
    if(method==="workflow.run.status")return {id:params.id,workflowId:"wf",digest:def.digest,state:runState,
      steps:[{id:"a",label,deadline,phase:"active",decision}]};
    return {method,params};
  };
  const control={status:()=>({state:armed?"armed":"paused",busy:false}),arm(){armed=true;exec++;},
    startPolling(){if(opts.pollFailure)throw new BridgeError("BUSY");polling=true;return {state:"armed"};},
    pause(){armed=false;polling=false;return {state:"paused"};}};
  const c=createOwnerConsole({guard:()=>{if(!current)throw new BridgeError("SESSION_CHANGED");},dispatch,runtime,control,
    confirm:async info=>{dialog=info;return opts.confirm?opts.confirm(info):true;},externalGrants:["bridge.read"],externalEnabled:true});
  return {c,calls,dialog:()=>dialog,counts:()=>({exec,approvals,submitted}),state:()=>({armed,polling}),
    revoke:()=>{current=false;},change:()=>{label="Изменено";deadline++;},stop:()=>{runState="stopped";}};
}
test("owner console: закрытый каталог, проверка и сохранение с digest",async()=>{
  const f=fixture(),call=f.c.invoke;
  assert.deepEqual(await call("job.submit"),{ok:false,code:"METHOD_NOT_FOUND"});
  assert.deepEqual(await call("workflow.approve"),{ok:false,code:"METHOD_NOT_FOUND"});
  assert.equal((await call("permissions")).result.approval,"native-dialog");
  const r=await call("validateDefinition",{text:JSON.stringify(base())});assert.equal(r.result.nodeCount,1);
  assert.equal((await call("saveDefinition",{text:"bad",expectedDigest:null})).ok,false);
  assert.equal((await call("saveDefinition",{text:JSON.stringify(base()),expectedDigest:r.result.digest})).ok,true);
  assert.equal(f.counts().submitted,1);
  assert.equal((await call("saveDefinition",{text:JSON.stringify(base()),expectedDigest:"bad"})).ok,false);
  assert.equal(f.counts().submitted,1);
});
test("arm требует отдельного согласия, сбой таймера возвращает паузу",async()=>{
  const denied=fixture({confirm:()=>false});
  assert.deepEqual(await denied.c.invoke("arm",{interval:1000}),{ok:false,code:"CANCELLED"});
  assert.equal(denied.counts().exec,0);assert.equal(denied.dialog().kind,"arm");
  const failed=fixture({pollFailure:true});
  assert.deepEqual(await failed.c.invoke("arm",{interval:1000}),{ok:false,code:"BUSY"});
  assert.deepEqual(failed.state(),{armed:false,polling:false});
  const f=fixture();assert.equal((await f.c.invoke("arm",{interval:1000})).ok,true);
  assert.deepEqual(f.state(),{armed:true,polling:true});await f.c.invoke("pause");assert.equal(f.state().armed,false);
});
test("approval сверяет pending, показывает контекст и требует согласия даже для отклонения",async()=>{
  const denied=fixture({confirm:()=>false});
  assert.equal((await denied.c.invoke("approval",{id:"run",stepId:"a",decision:false})).code,"CANCELLED");
  assert.equal(denied.counts().approvals,0);
  const f=fixture();
  const r=await f.c.invoke("approval",{id:"run",stepId:"a",decision:true});
  assert.equal(r.ok,true);assert.equal(f.dialog().label,"Подтвердить");assert.equal(f.dialog().runId,"run");
  assert.equal(f.calls.filter(c=>c.method==="workflow.run.status").length,2);
  assert.equal(f.counts().approvals,1);
  assert.equal((await f.c.invoke("approval",{id:"run",stepId:"a",decision:true})).code,"APPROVAL_NOT_PENDING");
});
test("изменение pending, отзыв и закрытие во время диалога запрещают подтверждение",async()=>{
  for(const action of ["change","revoke","stop","dispose"]){
    let resolve,entered;const started=new Promise(r=>{entered=r;});
    const f=fixture({confirm:()=>new Promise(r=>{resolve=r;entered();})});
    const p=f.c.invoke("approval",{id:"run",stepId:"a",decision:true});await started;
    assert.equal((await f.c.invoke("overview")).code,"BUSY");
    if(action==="dispose")f.c.dispose();else f[action]();
    resolve(true);const r=await p;
    assert.equal(r.ok,false);assert.equal(r.code,["change","stop"].includes(action)?"APPROVAL_NOT_PENDING":"SESSION_CHANGED");
    assert.equal(f.counts().approvals,0);
  }
});
test("параметры фиксируются до диалога, отмена не превращается в согласие",async()=>{
  let release,entered;const started=new Promise(r=>{entered=r;});
  const f=fixture({confirm:()=>new Promise(r=>{release=r;entered();})});
  const params={id:"run",stepId:"a",decision:false},p=f.c.invoke("approval",params);
  await started;params.decision=true;release(false);
  assert.equal((await p).code,"CANCELLED");assert.equal(f.dialog().decision,false);assert.equal(f.counts().approvals,0);
});
