"use strict";

const STATUS_ID=/^(?:[a-z][a-z0-9_]*|custom\.[a-z][a-z0-9_]*)$/;
const CUSTOM_ID=/^custom\.[a-z][a-z0-9_]*$/;
// Запрещены управляющие символы, переносы, bidi-маркеры и непарные surrogate.
const UNSAFE=/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
function plainText(v,max,{nonempty=true}={}){
  return typeof v==="string"&&v.length<=max*2&&(!nonempty||v.trim().length>0)&&
    !UNSAFE.test(v)&&Array.from(v).length<=max;
}
const builtin=[
  ["continue","Можно продолжать","Есть следующий рабочий шаг","prepare_message","Давай дальше"],
  ["needs_context","Нужен новый чат","Требуется перенос контекста","prepare_continuation",null],
  ["needs_review","Ручная проверка","Нужна проверка результата владельцем","open_chat",null],
  ["needs_build","Требуется сборка","Нужна сборка или разрешение на нее","prepare_message","Разрешаю сборку"],
  ["needs_tests","Требуются тесты","Нужен запуск тестов или разрешение на него","prepare_message","Разрешаю тестирование"],
  ["needs_decision","Нужно решение","Нужен выбор пользователя","open_chat",null],
  ["needs_permission","Нужно разрешение","Требуется явное решение о полномочиях","open_chat",null],
  ["waiting","Ожидание","Ожидание зависимости или согласования","prepare_message","Проверь почту"],
  ["blocked","Блокер","Работа не может продолжаться без устранения препятствия","open_chat",null],
  ["completed","Завершено","Работа завершена по оценке ассистента","review_completion",null]
].map(([id,label,description,kind,template])=>Object.freeze({id,label,description,
  action:Object.freeze({kind,template,requiresDecision:["needs_build","needs_tests","needs_permission"].includes(id)}),
  automatic:false}));
const BUILTIN_STATUSES=Object.freeze(builtin);
function statusId(v){return typeof v==="string"&&v.length<=64&&STATUS_ID.test(v);}
function createStatusCatalog(custom=[]){
  if(!Array.isArray(custom)||custom.length>64)throw Error("INVALID_STATUS_CATALOG");
  const map=new Map(builtin.map(s=>[s.id,s]));
  for(const x of custom){
    if(!x||typeof x!=="object"||Array.isArray(x)||Object.keys(x).length!==3||
       !["id","label","description"].every(k=>Object.hasOwn(x,k))||!statusId(x.id)||!CUSTOM_ID.test(x.id)||
       map.has(x.id)||!plainText(x.label,80)||!plainText(x.description,240))throw Error("INVALID_STATUS_CATALOG");
    map.set(x.id,Object.freeze({id:x.id,label:x.label,description:x.description,
      action:Object.freeze({kind:"open_chat",template:null,requiresDecision:true}),automatic:false}));
  }
  return Object.freeze({has:id=>map.has(id),get:id=>map.get(id)??null,list:()=>Object.freeze([...map.values()])});
}
module.exports={BUILTIN_STATUSES,createStatusCatalog,statusId,plainText};
