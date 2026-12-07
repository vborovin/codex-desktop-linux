"use strict";
// Только явное нажатие в списке. Штатный follow-up не меняет composer draft.
// Нет фонового отправителя, IPC для send или автоматических повторов.
function createNativeQuickSend({scope,nativeCache,submit,makeId=()=>globalThis.crypto.randomUUID()}){
  const attempted=new Map();
  const same=(a,b)=>!!a?.record&&!!b?.record&&a.messageId===b.messageId&&
    ["wsp","status","summary","next","progress"].every(k=>a.record[k]===b.record[k]);
  const key=c=>JSON.stringify([c.principal,c.conversationRef,c.answer.messageId]);
  function capture(r,expected){
    if(typeof submit!=="function"||r.kind!=="thread"||r.lifecycle!=="open"||r.visibility!=="normal"||r.availability==="unavailable"||r.closure)return null;
    const c=nativeCache.captureSend(r.id,r.conversationRef);
    if(!c||c.conversationId!==r.conversationId||c.projectId!==r.projectId||
      !same(c.answer,expected)||attempted.get(c.conversationRef)===key(c))return null;
    return c;
  }
  async function send(c,prompt,isCurrent){
    if(!c||typeof prompt!=="string"||!prompt.trim()||prompt.length>4096||typeof isCurrent!=="function")throw Error("ACTION_UNAVAILABLE");
    const k=key(c),pending={head:c.head,messageId:makeId(),prompt:prompt.trim()};
    let ownStarted=false;
    function current(){
      if(!isCurrent())return false;
      const now=nativeCache.captureSend(c.threadId,c.conversationRef,pending);
      if(!now||now.principal!==c.principal||now.conversationId!==c.conversationId||now.projectId!==c.projectId||
        now.head!==c.head||!same(now.answer,c.answer)||ownStarted&&now.phase!=="own_submission")return false;
      if(now.phase==="own_submission")ownStarted=true;
      return true;
    }
    if(!current()||ownStarted||attempted.get(c.conversationRef)===k)throw Error("ANSWER_CHANGED");
    // Блокируем повтор этого ответа до появления другого завершенного WSP.
    // Не повторяем запрос и при неопределенном результате доставки.
    attempted.set(c.conversationRef,k);
    let accepted=false;
    try{
      const result=await submit(scope,{conversationId:c.conversationId,prompt:pending.prompt,parentMessageId:c.head,userMessageId:pending.messageId,isTemporaryChat:false,
        userInitiated:true,requireDispatchAcceptance:true,isSubmissionCurrent:current,onDispatchAccepted:()=>{accepted=true;}});
      if(result!==true&&!accepted)throw Error("SEND_NOT_ACCEPTED");
      return {accepted:true};
    }catch(e){if(accepted)return {accepted:true};throw Error("SEND_NOT_ACCEPTED");}
  }
  return {capture,send};
}
module.exports={createNativeQuickSend};
