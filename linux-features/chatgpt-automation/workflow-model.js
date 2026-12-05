"use strict";
const {createHash}=require("node:crypto");
const {normalizeCalendar}=require("./calendar.js");
const MAX_BYTES=64*1024,MAX_NODES=64,MAX_DEPTH=8,MAX_CONDITIONS=128,MAX_VARIABLES=16;
const MAX_WAIT=30*86400000;
const KEY=/^[A-Za-z0-9_-]{1,128}$/,STEP=/^[A-Za-z0-9_-]{1,64}$/,VAR=/^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const EVENT=/^[a-z][a-z0-9_.-]{0,63}$/;
const TYPES=new Set(["string","integer","boolean"]);
const reserved=new Set(["constructor","prototype","__proto__"]);
const plans=new WeakMap();
const own=(o,k)=>Object.hasOwn(o,k);
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,ks)=>record(v)&&Object.keys(v).length===ks.length&&ks.every(k=>own(v,k));
const key=v=>typeof v==="string"&&KEY.test(v);
const eventName=v=>typeof v==="string"&&EVENT.test(v);
const ms=(v,min)=>Number.isSafeInteger(v)&&v>=min&&v<=MAX_WAIT;
function fail(code="INVALID_WORKFLOW"){throw Object.assign(new Error(code),{code});}
function scalarType(v){
  if(v===null)return "null";
  if(typeof v==="boolean")return "boolean";
  if(typeof v==="number"&&Number.isSafeInteger(v))return "integer";
  if(typeof v==="string"&&Buffer.byteLength(v)<=256)return "string";
  fail();
}
function freeze(v){if(v&&typeof v==="object"){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
function parse(text){
  if(typeof text!=="string"||Buffer.byteLength(text)>MAX_BYTES)fail("WORKFLOW_LIMIT");
  try{return JSON.parse(text);}catch{fail();}
}
function trigger(v){
  if(v?.type==="calendar")return normalizeCalendar(v);
  if(exact(v,["type"])&&v.type==="manual")return {type:"manual"};
  if(exact(v,["type","everyMs"])&&v.type==="interval"&&ms(v.everyMs,60000))return {type:"interval",everyMs:v.everyMs};
  if((exact(v,["type","name","tag"])||exact(v,["type","name","tag","source"])&&key(v.source))&&
      v.type==="event"&&eventName(v.name)&&(v.tag===null||key(v.tag)))
    return {type:"event",name:v.name,tag:v.tag,...(own(v,"source")?{source:v.source}:{})};
  fail();
}
function compatible(a,b){return a===b||a==="nullable-string"&&["string","null"].includes(b)||b==="nullable-string"&&["string","null"].includes(a);}
function compileWorkflow(text){
  const value=parse(text);
  if(!exact(value,["version","id","trigger","variables","steps"])||value.version!==2||!key(value.id)||
      !Array.isArray(value.variables)||value.variables.length>MAX_VARIABLES)fail();
  const start=trigger(value.trigger),types=new Map(),index=new Map();let count=0,conditions=0;
  const variables=value.variables.map(v=>{
    if(!exact(v,["name","type","initial"])||typeof v.name!=="string"||!VAR.test(v.name)||reserved.has(v.name)||
        types.has(v.name)||!TYPES.has(v.type)||scalarType(v.initial)!==v.type)fail();
    types.set(v.name,v.type);return {name:v.name,type:v.type,initial:v.initial};
  });
  function expr(v){
    if(exact(v,["literal"]))return [{literal:v.literal},scalarType(v.literal)];
    if(exact(v,["var"])&&types.has(v.var))return [{var:v.var},types.get(v.var)];
    if(exact(v,["event"])&&start.type==="event"&&(["name","tag"].includes(v.event)||v.event==="source"&&own(start,"source")))
      return [{event:v.event},v.event==="name"?"string":"nullable-string"];
    fail();
  }
  function condition(v,depth=1){
    if(++conditions>MAX_CONDITIONS||depth>MAX_DEPTH)fail("WORKFLOW_LIMIT");
    if(!record(v))fail();
    if(["and","or"].includes(v.op)&&exact(v,["op","args"])&&Array.isArray(v.args)&&v.args.length>=2&&v.args.length<=8)
      return {op:v.op,args:v.args.map(x=>condition(x,depth+1))};
    if(v.op==="not"&&exact(v,["op","arg"]))return {op:"not",arg:condition(v.arg,depth+1)};
    if(["eq","ne","lt","lte","gt","gte"].includes(v.op)&&exact(v,["op","left","right"])){
      const [left,a]=expr(v.left),[right,b]=expr(v.right);
      if(["eq","ne"].includes(v.op)?!compatible(a,b):a!=="integer"||b!=="integer")fail();
      return {op:v.op,left,right};
    }
    fail();
  }
  function steps(list,depth,parallel=false,empty=false){
    if(depth>MAX_DEPTH||!Array.isArray(list)||list.length>MAX_NODES||(!empty&&!list.length))fail();
    return list.map(v=>{
      if(++count>MAX_NODES)fail("WORKFLOW_LIMIT");
      if(!record(v)||typeof v.id!=="string"||!STEP.test(v.id)||index.has(v.id))fail();
      const node={id:v.id,type:v.type};index.set(v.id,node);
      switch(v.type){
        case "action":{
          if(!exact(v,["id","type","method","params"]))fail();
          if(v.method==="app.focus"&&exact(v.params,[]))Object.assign(node,{method:v.method,params:{}});
          else if(v.method==="chat.open"&&exact(v.params,["conversationId"])){
            const [target,t]=expr(v.params.conversationId);
            if(t!=="string"||(own(target,"literal")&&!key(target.literal)))fail();
            Object.assign(node,{method:v.method,params:{conversationId:target}});
          }else fail();break;
        }
        case "sequence":
          if(!exact(v,["id","type","steps"]))fail();node.steps=steps(v.steps,depth+1,parallel);break;
        case "if":
          if(!exact(v,["id","type","condition","then","else"]))fail();
          node.condition=condition(v.condition);node.then=steps(v.then,depth+1,parallel,true);node.else=steps(v.else,depth+1,parallel,true);break;
        case "switch":{
          if(!exact(v,["id","type","value","cases","default"])||!Array.isArray(v.cases)||v.cases.length<1||v.cases.length>8)fail();
          const [e,t]=expr(v.value),seen=new Set();node.value=e;
          node.cases=v.cases.map(c=>{
            if(!exact(c,["match","steps"])||!compatible(t,scalarType(c.match))||seen.has(c.match))fail();seen.add(c.match);
            return {match:c.match,steps:steps(c.steps,depth+1,parallel,true)};
          });node.default=steps(v.default,depth+1,parallel,true);break;
        }
        case "parallel":
          if(!exact(v,["id","type","maxConcurrency","branches"])||!Array.isArray(v.branches)||v.branches.length<2||v.branches.length>4||
             !Number.isInteger(v.maxConcurrency)||v.maxConcurrency<1||v.maxConcurrency>v.branches.length)fail();
          node.maxConcurrency=v.maxConcurrency;node.branches=v.branches.map(b=>steps(b,depth+1,true));break;
        case "set":{
          if(parallel||!exact(v,["id","type","variable","value"])||!types.has(v.variable))fail();
          const [e,t]=expr(v.value);if(t!==types.get(v.variable))fail();node.variable=v.variable;node.value=e;break;
        }
        case "delay":
          if(!exact(v,["id","type","ms"])||!ms(v.ms,1000))fail();node.ms=v.ms;break;
        case "wait_event":
          if(!(exact(v,["id","type","name","tag","timeoutMs"])||
              exact(v,["id","type","name","tag","timeoutMs","source"])&&key(v.source))||
              !eventName(v.name)||!(v.tag===null||key(v.tag))||!ms(v.timeoutMs,1000))fail();
          Object.assign(node,{name:v.name,tag:v.tag,timeoutMs:v.timeoutMs,...(own(v,"source")?{source:v.source}:{})});break;
        case "approval":
          if(!exact(v,["id","type","label","timeoutMs"])||scalarType(v.label)!=="string"||!v.label.trim()||!ms(v.timeoutMs,1000))fail();
          Object.assign(node,{label:v.label,timeoutMs:v.timeoutMs});break;
        case "stop":if(parallel||!exact(v,["id","type"]))fail();break;
        default:fail();
      }
      return node;
    });
  }
  const definition=freeze({version:2,id:value.id,trigger:start,variables,steps:steps(value.steps,1)});
  const digest=createHash("sha256").update(JSON.stringify(definition)).digest("hex");
  const plan=Object.freeze({definition,digest,nodeCount:count});plans.set(plan,{index,types});return plan;
}
function migrateV1(text){
  const v=parse(text);
  if(!exact(v,["id","trigger","steps"])||!key(v.id)||!Array.isArray(v.steps)||!v.steps.length||v.steps.length>8||
      !["interval","event"].includes(v.trigger?.type))fail();
  const steps=v.steps.map((s,i)=>{
    if(!exact(s,["method","params"]))fail();
    const base={id:"step-"+(i+1),type:"action",method:s.method};
    if(s.method==="app.focus"&&exact(s.params,[]))return {...base,params:{}};
    if(s.method==="chat.open"&&exact(s.params,["conversationId"])&&key(s.params.conversationId))
      return {...base,params:{conversationId:{literal:s.params.conversationId}}};
    fail();
  });
  return compileWorkflow(JSON.stringify({version:2,id:v.id,trigger:v.trigger,variables:[],steps}));
}
function info(plan){const i=plans.get(plan);if(!i)fail("INVALID_PLAN");return i;}
function eventContext(plan,event){
  const t=plan.definition.trigger;
  if(t.type!=="event"){if(event!==null)fail("INVALID_CONTEXT");return null;}
  if(!exact(event,own(t,"source")?["seq","name","tag","source"]:["seq","name","tag"])||
      !Number.isSafeInteger(event.seq)||event.seq<1||event.name!==t.name||
      !(event.tag===null||key(event.tag))||(t.tag!==null&&event.tag!==t.tag)||
      (own(t,"source")&&event.source!==t.source))fail("INVALID_CONTEXT");
  return {seq:event.seq,name:event.name,tag:event.tag,...(own(t,"source")?{source:event.source}:{})};
}
function initialContext(plan,event=null){
  info(plan);return freeze({variables:Object.fromEntries(plan.definition.variables.map(v=>[v.name,v.initial])),event:eventContext(plan,event)});
}
function context(plan,ctx){
  const {types}=info(plan);
  if(!exact(ctx,["variables","event"])||!exact(ctx.variables,[...types.keys()]))fail("INVALID_CONTEXT");
  for(const [name,type] of types){let t;try{t=scalarType(ctx.variables[name]);}catch{fail("INVALID_CONTEXT");}if(t!==type)fail("INVALID_CONTEXT");}
  eventContext(plan,ctx.event);return ctx;
}
function node(plan,id,kind){const n=info(plan).index.get(id);if(!n||!kind.includes(n.type))fail("INVALID_STEP");return n;}
function read(e,ctx){if(own(e,"literal"))return e.literal;if(own(e,"var"))return ctx.variables[e.var];return ctx.event[e.event];}
function evaluate(c,ctx){
  if(c.op==="and")return c.args.every(x=>evaluate(x,ctx));if(c.op==="or")return c.args.some(x=>evaluate(x,ctx));
  if(c.op==="not")return !evaluate(c.arg,ctx);
  const a=read(c.left,ctx),b=read(c.right,ctx);
  switch(c.op){case "eq":return a===b;case "ne":return a!==b;case "lt":return a<b;case "lte":return a<=b;case "gt":return a>b;case "gte":return a>=b;default:fail();}
}
function selectBranch(plan,id,ctx){
  const n=node(plan,id,["if","switch"]);context(plan,ctx);
  if(n.type==="if")return evaluate(n.condition,ctx)?n.then:n.else;
  const v=read(n.value,ctx);return n.cases.find(c=>c.match===v)?.steps??n.default;
}
function resolveAction(plan,id,ctx){
  const n=node(plan,id,["action"]);context(plan,ctx);
  if(n.method==="app.focus")return {method:n.method,params:{}};
  const conversationId=read(n.params.conversationId,ctx);if(!key(conversationId))fail("INVALID_TARGET");
  // Это только подготовка данных. Runtime обязан проверить principal и разрешения.
  return {method:n.method,params:{conversationId}};
}
function applyAssignment(plan,id,ctx){
  const n=node(plan,id,["set"]);context(plan,ctx);
  return freeze({variables:{...ctx.variables,[n.variable]:read(n.value,ctx)},event:eventContext(plan,ctx.event)});
}
module.exports={compileWorkflow,migrateV1,initialContext,selectBranch,resolveAction,applyAssignment,MAX_NODES,MAX_DEPTH};
