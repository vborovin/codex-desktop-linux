"use strict";
// Корреляция только по первой видимой реплике пользователя новой беседы.
// Никаких запросов, отправки текста, поиска по всем облачным чатам.
function findNativeTransfer({scope,selectors,transfer,draftId,pathname}){
  const valid=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
  const route=typeof pathname==="string"?pathname.match(/^\/(?:g\/(g-p-[a-zA-Z0-9_-]+)\/)?c\/([a-zA-Z0-9_-]+)\/?$/):null;
  const keys=[draftId,route?.[2]].filter(valid);
  const get=scope.get.bind(scope),user=get(selectors.user);
  for(const key of new Set(keys)){
    try{
      const id=get(selectors.serverId,key);
      if(!valid(id)||id===transfer.sourceId||get(selectors.serverId,id)!==id)continue;
      if((get(selectors.projectId,id)??null)!==transfer.projectId||get(selectors.loaded,id)!==true)continue;
      const metadata=selectors.query?scope.query?.getData(selectors.query,id):null;
      if(metadata&&(metadata.conversation_id!==id||
        ((typeof metadata.gizmo_id==="string"&&metadata.gizmo_id.startsWith("g-p-"))?metadata.gizmo_id:null)!==transfer.projectId||
        metadata.is_temporary_chat||metadata.is_temporary||metadata.is_ephemeral||metadata.history_off||metadata.is_do_not_remember||
        ["tpp","flora"].includes(metadata.conversation_origin)||metadata.owner?.user_id!=null&&metadata.owner.user_id!==user||
        metadata.context_scopes!=null&&(!Array.isArray(metadata.context_scopes)||metadata.context_scopes.some(x=>x!=="GLOBAL"))))continue;
      // Требуем начало ветки. При усеченном кеше нельзя доказать, что
      // коррелирующая реплика действительно была первой.
      const mapping=get(selectors.mapping,id),branch=[],seen=new Set();let cursor=get(selectors.current,id);
      while(typeof cursor==="string"&&branch.length<4096){
        const n=mapping?.[cursor];if(!n||n.id!==cursor||seen.has(cursor)||cursor.startsWith("paginated-root:"))break;
        branch.push(n);seen.add(cursor);cursor=n.parent;
      }
      if(cursor!==null||!branch.length)continue;
      const first=branch.reverse().find(n=>{const m=n.message,x=m?.metadata;return m&&["user","assistant"].includes(m.author?.role)&&
        !["thoughts","reasoning","reasoning_recap"].includes(m.content?.content_type)&&m.channel!=="analysis"&&
        x?.is_visually_hidden_from_conversation!==true&&x?.is_hidden!==true&&x?.visibility!=="hidden"&&m.visibility!=="hidden"&&
        (m.recipient==null||m.recipient==="all");});
      const msg=first?.message;
      if(!msg||first.isOptimistic===true||msg.author.role!=="user"||!valid(msg.id)||
        msg.status==="in_progress"||!["text","multimodal_text"].includes(msg.content?.content_type)||!Array.isArray(msg.content.parts)||
        !msg.content.parts.every(p=>typeof p==="string"))continue;
      const text=msg.content.parts.join("\n").trim();
      if(text.split(/\r?\n/).at(-1)!=="Идентификатор переноса рабочего потока: "+transfer.id)continue;
      return {id:transfer.id,threadId:transfer.threadId,conversationId:id,projectId:transfer.projectId,firstMessageId:msg.id};
    }catch{/* Несовместимый кеш не разрешает привязку. */}
  }
  return null;
}
module.exports={findNativeTransfer};
