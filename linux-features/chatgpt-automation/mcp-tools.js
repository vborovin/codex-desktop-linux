"use strict";
// Закрытый каталог. Никаких универсальных RPC, файловых путей или подтверждения approval.
const key={type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$",maxLength:128};
const digest={type:"string",pattern:"^[a-f0-9]{64}$",maxLength:64};
const integer=max=>({type:"integer",minimum:0,maximum:max});
const page=(max,offset="offset")=>({[offset]:integer(Number.MAX_SAFE_INTEGER),limit:{type:"integer",minimum:1,maximum:max}});
const id={id:key};
const object=properties=>({type:"object",properties,required:Object.keys(properties),additionalProperties:false});
const tool=(name,method,group,description,properties={},map=x=>x)=>({
  name,method,group,map,description,inputSchema:object(properties)
});
const catalog=[
  tool("automation_status","automation.status","read","Состояние локального сервиса, очереди и источников."),
  tool("workflow_status","workflow.status","read","Сводка исполнителя сценариев."),
  tool("workflow_list","workflow.list","read","Список определений и расписаний."),
  tool("workflow_runs","workflow.runs","read","Текущая история запусков.",page(32)),
  tool("workflow_history","workflow.history","read","Архив завершенных запусков.",page(32)),
  tool("workflow_run_status","workflow.run.status","read","Состояние шагов конкретного запуска.",id),
  tool("jobs_list","job.list","read","Список текущих заданий.",page(50)),
  tool("jobs_history","job.history","read","Архив завершенных заданий.",page(50)),
  tool("job_status","job.status","read","Состояние задания.",id),
  tool("job_result","job.result","read","Результат завершенного задания.",id),
  tool("job_events","job.events","read","Страница событий очереди.",page(100,"after")),
  tool("workflow_export","workflow.export","read","Страница JSON определения. Может содержать пользовательские строки и идентификаторы.",{id:key,offset:integer(65536),limit:{type:"integer",minimum:1,maximum:4096}}),
  tool("job_focus","job.submit","jobs","Поставить фокус окна в очередь. Повторять только с тем же ключом.",{idempotencyKey:key},p=>({idempotencyKey:p.idempotencyKey,method:"app.focus",params:{}})),
  tool("job_open_chat","job.submit","jobs","Поставить открытие известного чата в очередь. Не отправляет сообщения.",{idempotencyKey:key,conversationId:key},p=>({idempotencyKey:p.idempotencyKey,method:"chat.open",params:{conversationId:p.conversationId}})),
  tool("job_cancel","job.cancel","jobs","Отменить задание. Уже совершенный эффект не откатывается.",id),
  tool("workflow_start","workflow.start","run","Запустить ручной сценарий с постоянным ключом запроса.",{id:key,requestId:key}),
  tool("workflow_stop","workflow.stop","run","Остановить сценарий и его незавершенные задания.",id),
  tool("workflow_import","workflow.import","manage","Импортировать выключенное определение. Для замены нужен предыдущий digest.",{text:{type:"string",minLength:1,maxLength:12000},expectedDigest:{anyOf:[digest,{type:"null"}]}}),
  tool("workflow_enable","workflow.enable","manage","Включить или выключить будущие запуски правила.",{id:key,enabled:{type:"boolean"}}),
  tool("workflow_remove","workflow.remove","manage","Удалить допустимое выключенное определение по digest.",{id:key,expectedDigest:digest})
];
function record(v){return v!==null&&typeof v==="object"&&!Array.isArray(v);}
function valid(schema,v){
  if(schema.anyOf)return schema.anyOf.some(s=>valid(s,v));
  switch(schema.type){
    case "null":return v===null;
    case "boolean":return typeof v==="boolean";
    case "string":return typeof v==="string"&&v.length<=(schema.maxLength??Infinity)&&v.length>=(schema.minLength??0)&&
      (!schema.pattern||new RegExp(schema.pattern).test(v));
    case "integer":return Number.isSafeInteger(v)&&v>=schema.minimum&&v<=schema.maximum;
    case "object":return record(v)&&Object.keys(v).length===schema.required.length&&
      schema.required.every(k=>Object.hasOwn(v,k)&&valid(schema.properties[k],v[k]));
    default:return false;
  }
}
function selectTools(groups,methods,jobMethods=[]){
  const allowed=new Set(groups),available=new Set(methods),jobs=new Set(jobMethods);
  return catalog.filter(t=>allowed.has(t.group)&&available.has(t.method)&&
    (t.name!=="job_focus"||jobs.has("app.focus"))&&(t.name!=="job_open_chat"||jobs.has("chat.open")));
}
function describe(t){
  return {name:t.name,description:t.description,inputSchema:structuredClone(t.inputSchema),
    annotations:{readOnlyHint:t.group==="read",destructiveHint:t.group!=="read",
      idempotentHint:t.group==="read",openWorldHint:false}};
}
function argumentsFor(t,args){
  if(!valid(t.inputSchema,args))return null;
  if(t.method==="workflow.import"&&Buffer.byteLength(JSON.stringify(args.text))>12000)return null;
  return t.map(structuredClone(args));
}
module.exports={selectTools,describe,argumentsFor};
