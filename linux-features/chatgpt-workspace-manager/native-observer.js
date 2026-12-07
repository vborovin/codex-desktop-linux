"use strict";
const {selectAnswer,textProjection}=require("./conversation-state.js");
const {parseWorkStatus}=require("./work-status.js");
const {visibleMessage}=require("../chatgpt-local-history/archive-model.js");
const {extractTransfer}=require("./transfer-context.js");

// Не классифицируем произвольный текст модели как ошибку транспорта.
// Только штатное сообщение об ошибке исчерпания длины беседы.
function contextLimit(error){
  if(typeof error?.message!=="string")return false;
  const message=error.message.trim();
  return /^(?:You(?:'ve|’ve| have) reached the maximum length (?:for|of) this conversation|Вы достигли максимальной длины этого обсуждения)(?:[,.!\s]|$)/iu.test(message);
}

// Читаем исключительно штатный реактивный кеш. Не вызываем query.fetch и
// не выдаем полученные из renderer данные за подтвержденный облачный архив.
function createNativeObserver({scope,selectors,clock=Date.now}){
  let enabled=false,closed=false,unsubscribe=null,principal=null,targets=[],rows={};
  const listeners=new Set();
  const lastAnswers=new Map(),exhausted=new Set(),readOnly=new Set();
  const identity=get=>{
    const a=get(selectors.account),u=get(selectors.user);
    return typeof a==="string"&&a&&typeof u==="string"&&u?JSON.stringify([a,u]):null;
  };
  function notify(){for(const fn of listeners)fn();}
  function stop(){unsubscribe?.();unsubscribe=null;}
  function snapshot(){return {enabled,rows};}
  function publish(next){
    if(JSON.stringify(rows)!==JSON.stringify(next)){rows=next;notify();}
  }
  function answer(get,id,head=get(selectors.current,id)){
    const mapping=get(selectors.mapping,id);
    if(typeof head!=="string"||!mapping||typeof mapping!=="object")return null;
    // Достаточно активной ветки последнего turn. Не читаем и не сохраняем
    // все дерево, скрытый reasoning и альтернативные ветки.
    let cursor=head;const branch=[],seen=new Set();
    while(typeof cursor==="string"&&branch.length<512){
      if(seen.has(cursor))return null;seen.add(cursor);
      const n=mapping[cursor];if(!n||n.id!==cursor)return null;
      branch.unshift(n);
      const msg=n.message;
      if(msg?.author?.role==="user"&&visibleMessage(msg))break;
      cursor=n.parent;
    }
    const selected=selectAnswer(branch),msg=selected.message;
    if(!msg)return {reason:selected.reason??"NO_CURRENT_ANSWER"};
    if(msg.status!=="finished_successfully"||!(msg.end_turn==null||msg.end_turn===true))return {messageId:msg.id,reason:"TURN_NOT_FINISHED"};
    const projected=textProjection(msg);
    if(!Object.hasOwn(projected,"text"))return {messageId:msg.id,reason:projected.reason};
    const parsed=parseWorkStatus({text:projected.text,role:"assistant",visible:true,complete:true,truncated:false},
      {catalog:{has:()=>true}});
    return parsed.kind==="classified"?{messageId:msg.id,record:parsed.record}:{messageId:msg.id,reason:parsed.reason};
  }
  function observe({get}){
    if(closed||!enabled)return;
    const who=identity(get);
    if(!who||who!==principal){enabled=false;principal=null;targets=[];lastAnswers.clear();exhausted.clear();readOnly.clear();publish({});notify();return;}
    const next={};
    for(const t of targets){
      try{
        const id=t.conversationId;
        if(get(selectors.serverId,id)!==id||(get(selectors.projectId,id)??null)!==t.projectId)continue;
        const state=get(selectors.status,id);
        if(state==="error"&&selectors.error&&contextLimit(get(selectors.error,id)))exhausted.add(t.conversationRef);
        const metadata=selectors.query?scope.query?.getData(selectors.query,id):null;
        if(metadata?.conversation_id===id&&metadata.is_read_only===true&&((typeof metadata.gizmo_id==="string"&&metadata.gizmo_id.startsWith("g-p-"))?metadata.gizmo_id:null)===t.projectId)readOnly.add(t.conversationRef);
        const transport=exhausted.has(t.conversationRef)?"context_exhausted":readOnly.has(t.conversationRef)?"read_only":["streaming","active-async-turn","active-tpp-turn"].includes(state)?"generating":
          state==="error"?(selectors.error&&contextLimit(get(selectors.error,id))?"context_exhausted":"failed"):state==="idle"?"idle":null;
        if(!transport)continue;
        const cached=get(selectors.loaded,id)===true;
        if(!cached&&transport==="idle")continue;
        const unread=get(selectors.unread,id)===true;
        const current=transport==="idle"&&cached?answer(get,id):null;
        if(current?.record)lastAnswers.set(t.conversationRef,current);
        const item={conversationRef:t.conversationRef,transport,unread,answer:current,
          ...(["context_exhausted","read_only"].includes(transport)?{lastAnswer:lastAnswers.get(t.conversationRef)??null}:{})};
        const old=rows[t.id];
        next[t.id]=old&&JSON.stringify({...old,checkedAt:0})===JSON.stringify({...item,checkedAt:0})?
          old:{...item,checkedAt:clock()};
      }catch{/* При несовместимом или неполном кеше нет наблюдения. */}
    }
    publish(next);
  }
  function restart(){
    stop();if(!enabled||closed)return;
    try{unsubscribe=scope.watch(observe);if(typeof unsubscribe!=="function")throw Error("INVALID_NATIVE_SCOPE");}
    catch{enabled=false;principal=null;publish({});notify();}
  }
  function replaceTargets(list){
    if(closed)return;
    const who=identity(scope.get.bind(scope));
    if(!who||principal&&principal!==who){setEnabled(false);targets=[];return;}
    principal=who;
    targets=(Array.isArray(list)?list:[]).filter(t=>t?.kind==="thread"&&t.lifecycle==="open"&&t.visibility==="normal"&&t.availability!=="unavailable"&&
      typeof t.id==="string"&&typeof t.conversationId==="string"&&typeof t.conversationRef==="string").slice(0,2000)
      .map(({id,conversationId,conversationRef,projectId})=>({id,conversationId,conversationRef,projectId}));
    const refs=new Set(targets.map(t=>t.conversationRef));for(const ref of lastAnswers.keys())if(!refs.has(ref))lastAnswers.delete(ref);
    for(const ref of exhausted)if(!refs.has(ref))exhausted.delete(ref);
    for(const ref of readOnly)if(!refs.has(ref))readOnly.delete(ref);
    restart();
  }
  function setEnabled(value){
    if(closed)return;
    enabled=value===true;principal=enabled?identity(scope.get.bind(scope)):null;
    if(!principal)enabled=false;
    if(!enabled){lastAnswers.clear();exhausted.clear();readOnly.clear();publish({});}
    restart();notify();
  }
  function captureTransfer(threadId,conversationRef){
    if(closed||!enabled)return null;
    const get=scope.get.bind(scope),t=targets.find(x=>x.id===threadId&&x.conversationRef===conversationRef);
    if(!t||!principal||identity(get)!==principal)return null;
    try{
      const id=t.conversationId;
      if(get(selectors.serverId,id)!==id||(get(selectors.projectId,id)??null)!==t.projectId||
        get(selectors.loaded,id)!==true||!["idle","error"].includes(get(selectors.status,id)))return null;
      const mapping=get(selectors.mapping,id),head=get(selectors.current,id),branch=[],seen=new Set();
      let cursor=head;
      while(typeof cursor==="string"&&branch.length<4096){
        const n=mapping?.[cursor];
        if(!n||n.id!==cursor||seen.has(cursor))break;
        seen.add(cursor);branch.push(n);cursor=n.parent;
      }
      if(!branch.length)return null;
      return extractTransfer(branch.reverse(),{source:"native_cache",completeBranch:cursor===null});
    }catch{return null;}
  }
  function captureSend(threadId,conversationRef,pending=null){
    if(closed||!enabled)return null;
    const get=scope.get.bind(scope),t=targets.find(x=>x.id===threadId&&x.conversationRef===conversationRef);
    if(!t||!principal||identity(get)!==principal||exhausted.has(conversationRef)||readOnly.has(conversationRef))return null;
    try{
      const id=t.conversationId,p=scope.query?.getData(selectors.query,id),draft=selectors.draftInfo?get(selectors.draftInfo,id):null;
      if(get(selectors.serverId,id)!==id||(get(selectors.projectId,id)??null)!==t.projectId||
        get(selectors.loaded,id)!==true||
        !selectors.regular||!selectors.hidden||!selectors.noRemember||!selectors.temporary||!selectors.steering||
        get(selectors.hidden,id)!==false||get(selectors.noRemember,id)!==false||get(selectors.temporary,id)===true||
        get(selectors.steering,id)!=null||draft?.isTemporaryChat===true||
        !(get(selectors.regular,id)===true||draft?.isTemporaryChat===false||p?.is_temporary_chat===false)||
        ["tpp","flora"].includes(get(selectors.origin,id))||
        p&&(p.conversation_id!==id||p.is_read_only||p.is_temporary_chat||p.is_temporary||p.is_ephemeral||p.history_off||p.is_do_not_remember||
          ["tpp","flora"].includes(p.conversation_origin)||p.owner?.user_id!=null&&p.owner.user_id!==get(selectors.user)||
          p.context_scopes!=null&&(!Array.isArray(p.context_scopes)||p.context_scopes.some(x=>x!=="GLOBAL"))||
          ((typeof p.gizmo_id==="string"&&p.gizmo_id.startsWith("g-p-"))?p.gizmo_id:null)!==t.projectId))return null;
      const current=get(selectors.current,id),mapping=get(selectors.mapping,id),state=get(selectors.status,id);
      let head=current,phase="initial";
      if(pending&&state==="streaming"&&current===pending.messageId){
        // Штатный submit добавляет именно эту пользовательскую реплику до
        // последней проверки isSubmissionCurrent и начала сетевого запроса.
        // Это не смена целевого ответа. Любая другая ветка остается запретом.
        const n=mapping?.[current],m=n?.message,parent=mapping?.[pending.head];
        if(n?.id!==pending.messageId||n.parent!==pending.head||m?.id!==pending.messageId||
          m.author?.role!=="user"||!visibleMessage(m)||!["text","multimodal_text"].includes(m.content?.content_type)||
          !Array.isArray(m.content.parts)||!m.content.parts.every(x=>typeof x==="string")||
          m.content.parts.join("\n")!==pending.prompt||!parent?.children?.includes(current))return null;
        head=pending.head;phase="own_submission";
      }else if(state!=="idle"||pending&&(current!==pending.head||Object.hasOwn(mapping??{},pending.messageId)))return null;
      const a=answer(get,id,head);
      // Проверяем тот же завершенный ответ, даже после локального добавления
      // собственной команды. Не принимаем чужой streaming как разрешение.
      if(!a?.record||mapping?.[head]?.message?.id!==a.messageId||mapping[head].isOptimistic===true)return null;
      return {threadId,conversationRef,conversationId:id,projectId:t.projectId,principal,head,answer:a,phase};
    }catch{return null;}
  }
  return {snapshot,replaceTargets,setEnabled,captureTransfer,captureSend,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    close(){closed=true;stop();enabled=false;targets=[];rows={};lastAnswers.clear();exhausted.clear();readOnly.clear();listeners.clear();}};
}
module.exports={createNativeObserver};
