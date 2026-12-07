"use strict";
// Чистые операции над черновиком. Источник истины - compileWorkflow на доверенной стороне.
const copy=v=>JSON.parse(JSON.stringify(v));
const labels={action:"Действие",sequence:"Последовательность",if:"Условие",switch:"Выбор",parallel:"Параллельные ветви",
  set:"Переменная",delay:"Задержка",wait_event:"Ожидание события",approval:"Подтверждение",stop:"Остановка"};
function groups(n){
  switch(n.type){
    case "sequence":return [{label:"Шаги",path:["steps"],items:n.steps}];
    case "if":return [{label:"Если",path:["then"],items:n.then},{label:"Иначе",path:["else"],items:n.else}];
    case "switch":return [...n.cases.map((c,i)=>({label:"Значение "+JSON.stringify(c.match),path:["cases",i,"steps"],items:c.steps})),
      {label:"По умолчанию",path:["default"],items:n.default}];
    case "parallel":return n.branches.map((b,i)=>({label:"Ветвь "+(i+1),path:["branches",i],items:b}));
    default:return [];
  }
}
function at(root,path){
  let x=root;
  for(const k of path){
    if(["__proto__","prototype","constructor"].includes(String(k))||x===null||typeof x!=="object"||!Object.hasOwn(x,k))throw Error("INVALID_PATH");
    x=x[k];
  }
  return x;
}
function walk(def){
  const nodes=[],lists=new Set(),ids=new Set();
  function visit(list,path,depth){
    if(!Array.isArray(list)||depth>8)throw Error("WORKFLOW_LIMIT");
    lists.add(JSON.stringify(path));
    list.forEach((n,i)=>{
      if(!n||typeof n!=="object"||Array.isArray(n)||typeof n.id!=="string"||!Object.hasOwn(labels,n.type))throw Error("INVALID_WORKFLOW");
      if(nodes.length>=64)throw Error("WORKFLOW_LIMIT");
      if(ids.has(n.id))throw Error("INVALID_WORKFLOW");ids.add(n.id);
      const p=[...path,i];nodes.push({id:n.id,path:p});
      for(const g of groups(n))visit(g.items,[...p,...g.path],depth+1);
    });
  }
  visit(def.steps,["steps"],1);return {nodes,lists};
}
function template(type,id,child){
  switch(type){
    case "action":return {id,type,method:"app.focus",params:{}};
    case "sequence":return {id,type,steps:[{id:child(),type:"action",method:"app.focus",params:{}}]};
    case "if":return {id,type,condition:{op:"eq",left:{literal:true},right:{literal:true}},then:[],else:[]};
    case "switch":return {id,type,value:{literal:"a"},cases:[{match:"a",steps:[]}],default:[]};
    case "parallel":return {id,type,maxConcurrency:2,branches:[[{id:child(),type:"action",method:"app.focus",params:{}}],[{id:child(),type:"action",method:"app.focus",params:{}}]]};
    case "set":return {id,type,variable:"value",value:{literal:true}};
    case "delay":return {id,type,ms:60000};
    case "wait_event":return {id,type,name:"file.changed",tag:null,timeoutMs:60000};
    case "approval":return {id,type,label:"Подтвердить продолжение",timeoutMs:60000};
    case "stop":return {id,type};
    default:throw Error("INVALID_STEP");
  }
}
function newDefinition(){return {version:2,id:"new-workflow",trigger:{type:"manual"},variables:[],steps:[{id:"step-1",type:"action",method:"app.focus",params:{}}]};}
function edit(def,op,path,value){
  const next=copy(def),info=walk(next);
  const known=info.nodes.some(n=>JSON.stringify(n.path)===JSON.stringify(path));
  if(op==="add"){
    if(!info.lists.has(JSON.stringify(path)))throw Error("INVALID_PATH");
    const used=new Set(info.nodes.map(n=>n.id));
    const child=()=>{let i=1;while(used.has("step-"+i))i++;const id="step-"+i;used.add(id);return id;};
    at(next,path).push(template(value,child(),child));
  }else{
    if(!known)throw Error("INVALID_PATH");
    const list=at(next,path.slice(0,-1)),i=path.at(-1);
    if(op==="remove")list.splice(i,1);
    else if(op==="move"){
      if(value!==1&&value!==-1)throw Error("INVALID_STEP");
      if(i+value>=0&&i+value<list.length)[list[i],list[i+value]]=[list[i+value],list[i]];
    }else if(op==="replace"){
      // Редактор JSON узла не меняет его ID неявно.
      if(!value||value.id!==list[i].id)throw Error("INVALID_STEP");
      list[i]=copy(value);
    }else throw Error("INVALID_STEP");
  }
  walk(next);return next;
}
function trigger(type){
  switch(type){
    case "manual":return {type};
    case "event":return {type,name:"file.changed",tag:null};
    case "interval":return {type,everyMs:60000};
    case "calendar":return {type,cron:"0 9 * * 1-5",timeZone:"UTC",misfire:"coalesce"};
    default:throw Error("INVALID_TRIGGER");
  }
}
module.exports={labels,groups,walk,edit,newDefinition,trigger};
