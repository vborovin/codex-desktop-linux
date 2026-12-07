"use strict";
const {visibleMessage}=require("../chatgpt-local-history/archive-model.js");
const {selectAnswer,textProjection}=require("./conversation-state.js");
const {parseWorkStatus}=require("./work-status.js");

const LIMIT=64000;
function textOf(msg,partial=false){
  const v=textProjection(msg);
  if(typeof v.text==="string")return v.text;
  // Незавершенный Markdown может не пройти проверку WSP. Для переноса
  // оставляем видимый текст как данные, не классифицируем его как статус.
  const c=msg.content;
  if(partial&&["text","multimodal_text"].includes(c?.content_type)&&Array.isArray(c.parts)&&c.parts.every(x=>typeof x==="string"))
    return c.parts.join("\n\n");
  return null;
}
function bounded(value){
  if(value===null||value.length<=LIMIT)return {text:value,truncated:false};
  return {text:value.slice(0,LIMIT/2)+"\n\n[Часть текста не включена: превышен лимит переноса]\n\n"+value.slice(-LIMIT/2),truncated:true};
}
function completeWsp(branch){
  const selected=selectAnswer(branch),msg=selected.message;
  if(!msg||msg.status!=="finished_successfully"||!(msg.end_turn==null||msg.end_turn===true))return null;
  const text=textOf(msg);
  if(text===null)return null;
  const parsed=parseWorkStatus({text,role:"assistant",visible:true,complete:true,truncated:false},{catalog:{has:()=>true}});
  return parsed.kind==="classified"?{messageId:msg.id,...bounded(text)}:null;
}
function extractTransfer(branch,{source,completeBranch=true}={}){
  const visible=branch.filter(n=>n?.message?.author&&visibleMessage(n.message));
  const ids=new Set();
  for(const n of visible){if(typeof n.message.id!=="string"||ids.has(n.message.id))return null;ids.add(n.message.id);}
  let last=-1;
  for(let i=visible.length-1;i>=0;i--)if(visible[i].message.author.role==="user"){last=i;break;}
  if(last<0)return null;
  const user=visible[last].message,command=bounded(textOf(user,true));
  let previous=null,end=visible.length;
  // Ищем последний завершенный WSP по turn, а не только по соседнему узлу.
  // Если последняя команда уже получила полный WSP, это и есть последняя
  // контрольная точка, повторно как обрывок ее не включаем.
  for(let i=last;i>=0;i--){
    if(visible[i].message.author.role!=="user")continue;
    previous=completeWsp(visible.slice(i,end));
    if(previous)break;
    end=i;
  }
  // Контрольная точка - последний WSP, а не последний user. Пользователь
  // мог написать "Продолжай" уже после незавершенного рабочего turn.
  // Все реплики между WSP и этой командой должны попасть в перенос.
  const checkpoint=previous?visible.findIndex(n=>n.message.id===previous.messageId):-1;
  const start=checkpoint>=0?checkpoint+1:last;
  const tail=visible.slice(start);
  const hasHistory=tail.some(n=>n.message.author.role==="assistant"||n.message.id!==user.id);
  const pieces=hasHistory?tail.map(n=>{
    const msg=n.message,text=textOf(msg,true);
    const label=msg.author.role==="user"?(msg.id===user.id?"Пользователь (последняя команда)":"Пользователь"):"Ассистент";
    return label+":\n"+(text?.trim()?text:"[Видимая реплика без доступного текстового представления]");
  }):[];
  const fragment=bounded(pieces.length?pieces.join("\n\n"):null);
  return {source,completeBranch,command:{messageId:user.id,...command},previous,fragment,
    commandInFragment:hasHistory&&tail.some(n=>n.message.id===user.id)&&!fragment.truncated,
    truncated:command.truncated||!!previous?.truncated||fragment.truncated};
}
module.exports={extractTransfer};
