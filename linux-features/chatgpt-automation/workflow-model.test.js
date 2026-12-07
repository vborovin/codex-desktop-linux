"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {compileWorkflow,migrateV1,initialContext,selectBranch,resolveAction,applyAssignment}=require("./workflow-model.js");
const focus=id=>({id,type:"action",method:"app.focus",params:{}});
const open=(id,conversationId)=>({id,type:"action",method:"chat.open",params:{conversationId}});
const literal=value=>({literal:value});
const variable=name=>({var:name});
const eq=(left,right)=>({op:"eq",left,right});
const base=steps=>({version:2,id:"workflow",trigger:{type:"manual"},variables:[],steps});
const compile=v=>compileWorkflow(JSON.stringify(v));
const invalid=v=>assert.throws(()=>compile(v),{code:"INVALID_WORKFLOW"});

test("нормализация, стабильный digest и неизменяемая модель",()=>{
  const a=compile(base([focus("a")]));const b=compileWorkflow('{"steps":[{"params":{},"method":"app.focus","type":"action","id":"a"}],"variables":[],"trigger":{"type":"manual"},"id":"workflow","version":2}');
  assert.equal(a.digest,b.digest);assert.equal(a.nodeCount,1);assert.throws(()=>{a.definition.steps[0].method="eval";},TypeError);
  assert.deepEqual(resolveAction(a,"a",initialContext(a)),{method:"app.focus",params:{}});
  assert.throws(()=>initialContext({...a}),{code:"INVALID_PLAN"});assert.notEqual(compile(base([focus("b")])).digest,a.digest);
});
test("переменные, условия, присваивания и разрешение цели",()=>{
  const v=base([{id:"update",type:"set",variable:"count",value:literal(2)},
    {id:"branch",type:"if",condition:{op:"and",args:[{op:"gte",left:variable("count"),right:literal(2)},{op:"not",arg:eq(variable("enabled"),literal(false))}]},then:[open("a",variable("chat"))],else:[focus("b")]}]);
  v.variables=[{name:"count",type:"integer",initial:1},{name:"enabled",type:"boolean",initial:true},{name:"chat",type:"string",initial:"chat-1"}];
  const p=compile(v),before=initialContext(p),after=applyAssignment(p,"update",before);
  assert.equal(before.variables.count,1);assert.equal(after.variables.count,2);assert.equal(selectBranch(p,"branch",before)[0].id,"b");
  assert.equal(selectBranch(p,"branch",after)[0].id,"a");assert.deepEqual(resolveAction(p,"a",after),{method:"chat.open",params:{conversationId:"chat-1"}});
  assert.throws(()=>resolveAction(p,"a",{...after,variables:{...after.variables,chat:"../bad"}}),{code:"INVALID_TARGET"});
  assert.throws(()=>selectBranch(p,"branch",{...after,variables:{...after.variables,count:"2"}}),{code:"INVALID_CONTEXT"});
});
test("событие привязано к trigger, switch поддерживает null и default",()=>{
  const v=base([{id:"route",type:"switch",value:{event:"tag"},cases:[{match:"COORD",steps:[focus("coord")]},{match:null,steps:[focus("untagged")]}],default:[focus("other")]}]);
  v.trigger={type:"event",name:"mailbox.changed",tag:null};const p=compile(v);
  for(const [tag,id] of [["COORD","coord"],[null,"untagged"],["B03","other"]])assert.equal(selectBranch(p,"route",initialContext(p,{seq:1,name:"mailbox.changed",tag}))[0].id,id);
  assert.throws(()=>initialContext(p,{seq:1,name:"wrong",tag:null}),{code:"INVALID_CONTEXT"});
  assert.throws(()=>initialContext(p),{code:"INVALID_CONTEXT"});
  v.trigger.tag="COORD";assert.throws(()=>initialContext(compile(v),{seq:2,name:"mailbox.changed",tag:"B03"}),{code:"INVALID_CONTEXT"});
});
test("ветки parallel не меняют общие переменные и не останавливают другие ветки",()=>{
  const v=base([{id:"p",type:"parallel",maxConcurrency:2,branches:[[focus("a")],[{id:"s",type:"sequence",steps:[{id:"delay",type:"delay",ms:1000},focus("b")]}]]}]);
  assert.equal(compile(v).nodeCount,5);v.variables=[{name:"flag",type:"boolean",initial:false}];
  v.steps[0].branches[1][0].steps.push({id:"set",type:"set",variable:"flag",value:literal(true)});invalid(v);
  v.steps[0].branches[1][0].steps.pop();v.steps[0].branches[1].push({id:"stop",type:"stop"});invalid(v);
});
test("структурные ожидания и подтверждения, без исполнения",()=>{
  const p=compile(base([{id:"wait",type:"wait_event",name:"chat.ready",tag:null,timeoutMs:1000},{id:"confirm",type:"approval",label:"Открыть чат",timeoutMs:60000},{id:"stop",type:"stop"}]));
  assert.equal(p.nodeCount,3);assert.throws(()=>resolveAction(p,"confirm",initialContext(p)),{code:"INVALID_STEP"});
  invalid(base([{id:"wait",type:"wait_event",name:"chat.ready",tag:null,timeoutMs:0}]));
  invalid(base([{id:"confirm",type:"approval",label:"",timeoutMs:1000}]));
});
test("отказ неизвестным действиям, полям и динамическим методам",()=>{
  for(const method of ["chat.send","chat.draft","eval","notify","job.runNext",{var:"method"}])invalid(base([{id:"x",type:"action",method,params:{}}]));
  invalid(base([{...focus("x"),url:"https://example.org"}]));invalid(base([open("x",literal("../x"))]));
  invalid(base([open("x",{event:"tag"})]));invalid(base([{id:"x",type:"script",source:"return 1"}]));
  invalid({...base([focus("a")]),enabled:true});invalid(base([focus("a"),{id:"b",type:"sequence",steps:[focus("a")]}]));
});
test("типы, неизвестные переменные, прототипы и дубликаты switch",()=>{
  for(const name of ["constructor","prototype","__proto__"]){const v=base([focus("a")]);v.variables=[{name,type:"string",initial:"x"}];invalid(v);}
  invalid(base([{id:"i",type:"if",condition:eq(variable("missing"),literal(1)),then:[],else:[]} ]));
  invalid(base([{id:"i",type:"if",condition:eq(literal("1"),literal(1)),then:[],else:[]} ]));
  invalid(base([{id:"i",type:"if",condition:{op:"gt",left:literal("a"),right:literal("b")},then:[],else:[]} ]));
  invalid(base([{id:"s",type:"switch",value:literal(1),cases:[{match:1,steps:[]},{match:1,steps:[]}],default:[]} ]));
});
test("ограничения размера, узлов, вложенности и количества условий",()=>{
  assert.throws(()=>compileWorkflow(" ".repeat(65537)),{code:"WORKFLOW_LIMIT"});
  assert.throws(()=>compile(base(Array.from({length:65},(_,i)=>focus("x"+i)))));
  let nested=[focus("a")];for(let i=0;i<8;i++)nested=[{id:"s"+i,type:"sequence",steps:nested}];invalid(base(nested));
  let c=eq(literal(1),literal(1));for(let i=0;i<7;i++)c={op:"and",args:[c,c]};assert.throws(()=>compile(base([{id:"i",type:"if",condition:c,then:[],else:[]} ])),{code:"WORKFLOW_LIMIT"});
});
test("миграция только определения v1, без автоматического восстановления активного запуска",()=>{
  const v={id:"coord",trigger:{type:"interval",everyMs:60000},steps:[{method:"app.focus",params:{}},{method:"chat.open",params:{conversationId:"chat-1"}}]};
  const p=migrateV1(JSON.stringify(v));assert.equal(p.definition.version,2);assert.deepEqual(p.definition.trigger,v.trigger);
  assert.deepEqual(p.definition.steps.map(s=>resolveAction(p,s.id,initialContext(p))),v.steps);
  assert.throws(()=>migrateV1(JSON.stringify({...v,enabled:true,run:{}})),{code:"INVALID_WORKFLOW"});
  assert.throws(()=>migrateV1(JSON.stringify({...v,steps:[{method:"chat.send",params:{}}]})),{code:"INVALID_WORKFLOW"});
});
