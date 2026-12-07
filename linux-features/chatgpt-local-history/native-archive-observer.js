"use strict";
// Смотрим на открытые/недавно активные беседы штатного клиента и уже имеющиеся архивы.
// query.getData не запускает fetch. Периодическое чтение касается только
// локального каталога (новые ручные/массовые сохранения могут появиться извне).
function startNativeArchiveObserver({scope,selectors,bridge,schedule=setTimeout,cancel=clearTimeout,
  repeat=setInterval,clearRepeat=clearInterval,pathname=()=>globalThis.location?.pathname??"",routeSubscribe=fn=>{
    const nav=globalThis.navigation;nav?.addEventListener("currententrychange",fn);globalThis.addEventListener?.("popstate",fn);
    return ()=>{nav?.removeEventListener("currententrychange",fn);globalThis.removeEventListener?.("popstate",fn);};
  }}){
  let closed=false,owner=null,targets=[],off=null,timer=null,running=false,refresh=true,dirty=false;
  const seen=new Map(),pending=new Map(),opened=new Map();
  function principal(get=scope.get.bind(scope)){
    const accountId=get(selectors.account),userId=get(selectors.user);
    return typeof accountId==="string"&&accountId&&typeof userId==="string"&&userId?{accountId,userId}:null;
  }
  const key=v=>v?JSON.stringify(v):null;
  function wake(delay=200){
    if(closed)return;dirty=true;if(running)return;
    if(timer!==null){if(delay)return;cancel(timer);}
    timer=schedule(()=>{timer=null;void drain();},delay);
  }
  function projectOf(id,get){
    const p=scope.query?.getData(selectors.query,id);
    return get(selectors.projectId,id)??(p?.conversation_id===id&&typeof p.gizmo_id==="string"&&p.gizmo_id.startsWith("g-p-")?p.gizmo_id:null);
  }
  function context(id,get){
    const p=scope.query?.getData(selectors.query,id);
    if(p&&p.conversation_id!==id)return null;
    // Штатные признаки проверяем и для новых чатов, для которых сырой GET
    // может еще отсутствовать: серверный ID уже выдан при отправке.
    const temp=selectors.temporary?get(selectors.temporary,id):false;
    const draft=selectors.draftInfo?get(selectors.draftInfo,id):null;
    const nativeKnown=selectors.regular&&temp!==true&&draft?.isTemporaryChat!==true&&
      (get(selectors.regular,id)===true||draft?.isTemporaryChat===false||p?.is_temporary_chat===false)&&
      get(selectors.hidden,id)===false&&get(selectors.noRemember,id)===false;
    if(selectors.regular&&!nativeKnown||!p&&!nativeKnown)return null;
    const c={conversation_id:id};
    if(nativeKnown){
      c.is_temporary_chat=false;c.is_do_not_remember=false;c.history_off=false;
      const origin=get(selectors.origin,id)??p?.conversation_origin??null,project=projectOf(id,get);
      if(origin!==null&&typeof origin!=="string")return null;
      c.conversation_origin=origin;if(project!=null)c.gizmo_id=project;
    }
    for(const k of ["gizmo_id","is_read_only","is_temporary_chat","is_temporary","is_ephemeral","history_off",
      "is_do_not_remember","conversation_origin","context_scopes"])if(p?.[k]!==undefined)c[k]=p[k];
    if(typeof p?.owner?.user_id==="string")c.owner={user_id:p.owner.user_id};
    if(c.is_temporary_chat||c.is_temporary||c.is_ephemeral||c.history_off||c.is_do_not_remember||
      ["tpp","flora"].includes(c.conversation_origin)||c.context_scopes!=null&&
      (!Array.isArray(c.context_scopes)||c.context_scopes.some(x=>x!=="GLOBAL")))return null;
    return {context:c,raw:p??null,nativeKnown};
  }
  function candidate(get,t){
    const id=t.conversationId;
    if(get(selectors.serverId,id)!==id||projectOf(id,get)!==t.projectId||
      get(selectors.loaded,id)!==true||get(selectors.status,id)!=="idle")return null;
    const head=get(selectors.current,id),mapping=get(selectors.mapping,id);
    if(typeof head!=="string"||!mapping||!mapping[head])return null;
    const meta=context(id,get);if(!meta)return null;
    return {head,mapping,...meta,title:selectors.title?get(selectors.title,id):null};
  }
  function discover(get){
    // Список недавно активных чатов штатного клиента содержит draft ID.
    // Сохраняем только подтвержденные серверные ID, не временные черновики.
    const route=pathname().match(/^\/(?:g\/(g-p-[a-zA-Z0-9_-]+)\/)?c\/([a-zA-Z0-9_-]+)\/?$/);
    const recent=selectors.recent?get(selectors.recent):[];
    const keys=[...(Array.isArray(recent)?recent.slice(0,100):[]),...(route?[route[2]]:[])];
    for(const k of keys){
      if(typeof k!=="string")continue;
      try{
        const id=get(selectors.serverId,k);
        if(typeof id!=="string"||! /^[a-zA-Z0-9_-]{1,128}$/.test(id)||get(selectors.serverId,id)!==id)continue;
        const projectId=projectOf(id,get);
        if(k===route?.[2]&&route[1]&&route[1]!==projectId)continue;
        if(projectId!==null&&(typeof projectId!=="string"||!projectId.startsWith("g-p-")))continue;
        if(!context(id,get)?.nativeKnown)continue;
        opened.set(id,{conversationId:id,projectId});
        if(opened.size>2000)opened.delete(opened.keys().next().value);
      }catch{/* Нет подтвержденного штатного состояния. */}
    }
  }
  function allTargets(){
    const all=new Map(targets.map(t=>[t.conversationId,t]));
    for(const [id,t] of opened)if(!all.has(id))all.set(id,t);
    return all.values();
  }
  function initialPayload(v,id){
    if(!v.nativeKnown)return null;
    const raw=v.raw;
    if(raw&&(raw.pagination!=null||raw.page_info!=null||Array.isArray(raw.messages)))return null;
    const entries=Object.entries(v.mapping);
    if(!entries.length||entries.length>100000)return null;
    // Штатная mapping может быть новее сырого снимка. Не теряем известные
    // ветки при первичном сохранении, даже если кеш был усечен.
    if(raw?.mapping&&Object.entries(raw.mapping).some(([k,n])=>
      !v.mapping[k]||v.mapping[k].parent!==n.parent||!Array.isArray(n.children)||
      n.children.some(child=>!v.mapping[k].children?.includes(child))))return null;
    const mapping=Object.create(null);
    for(const [k,n] of entries){
      if(!n||n.id!==k||k.startsWith("paginated-root:")||n.isOptimistic===true||
        n.message?.status==="in_progress"||n.message?.metadata?.isOptimistic===true||
        n.message?.metadata?.clientOnlyMessage!=null||!Array.isArray(n.children))return null;
      mapping[k]={id:k,parent:n.parent,children:n.children,message:n.message??null};
    }
    const p={...v.context,conversation_id:id,title:typeof v.title==="string"&&v.title?v.title:raw?.title??"Без названия",
      current_node:v.head,mapping};
    for(const k of ["create_time","update_time"])if(typeof raw?.[k]==="number")p[k]=raw[k];
    return p;
  }
  function scan({get}){
    if(closed)return;
    const who=key(principal(get));
    if(who!==owner){owner=who;targets=[];opened.clear();seen.clear();pending.clear();refresh=true;wake(0);return;}
    if(!who)return;
    discover(get);
    for(const t of allTargets()){
      try{
        const v=candidate(get,t);if(!v){pending.delete(t.conversationId);continue;}
        const old=seen.get(t.conversationId);
        if(old?.head===v.head&&(old.done||old.mapping===v.mapping))continue;
        pending.set(t.conversationId,{...t,...v});
      }catch{/* Несовместимый кеш не изменяет историю. */}
    }
    if(pending.size)wake();
  }
  function watch(){off?.();off=scope.watch(scan);}
  async function drain(){
    if(closed||running)return;running=true;dirty=false;let retry=false;
    try{
      const identity=principal(),who=key(identity);
      if(who!==owner){owner=who;targets=[];opened.clear();seen.clear();pending.clear();refresh=true;watch();}
      if(!who)return;
      if(refresh){
        refresh=false;
        let r;try{r=await bridge.autoTargets(identity);}catch(e){refresh=true;throw e;}if(closed||key(principal())!==who)return;
        if(!r?.ok){refresh=true;throw Error(r?.code??"INDEX_UNAVAILABLE");}
        const next=r.targets,old=new Map(targets.map(t=>[t.conversationId,t]));
        for(const t of next)if(old.get(t.conversationId)?.digest!==t.digest)seen.delete(t.conversationId);
        const ids=new Set([...next.map(t=>t.conversationId),...opened.keys()]);for(const id of seen.keys())if(!ids.has(id))seen.delete(id);
        targets=next;watch();
      }
      for(const [id,t] of [...pending]){
        if(closed||key(principal())!==who)return;
        pending.delete(id);
        try{
          const selection={...identity,conversationId:id,projectId:t.projectId};
          const b=await bridge.autoBaseline(selection);
          if(closed||key(principal())!==who)return;
          if(!b?.ok&&b?.code!=="CHAT_NOT_FOUND")throw Error(b?.code??"SAVE_FAILED");
          const v=candidate(scope.get.bind(scope),t);
          if(!v)continue;
          if(b?.ok&&v.head===b.head){seen.set(id,{head:v.head,done:true});continue;}
          const c=v.context;
          if(!c||((typeof c.gizmo_id==="string"&&c.gizmo_id.startsWith("g-p-"))?c.gizmo_id:null)!==t.projectId||
            c.owner?.user_id!=null&&c.owner.user_id!==identity.userId){seen.set(id,{head:v.head,mapping:v.mapping,done:false});continue;}
          if(!b?.ok){
            const payload=initialPayload(v,id);
            if(!payload){seen.set(id,{head:v.head,mapping:v.mapping,done:false});continue;}
            const json=JSON.stringify({digest:null,payload});
            if(new TextEncoder().encode(json).length>64*1024*1024){seen.set(id,{head:v.head,mapping:v.mapping,done:false});continue;}
            if(closed||key(principal())!==who||candidate(scope.get.bind(scope),t)?.head!==v.head)continue;
            const result=await bridge.autoAppend(selection,json);
            if(closed||key(principal())!==who)return;
            if(!result?.ok)throw Error(result?.code??"SAVE_FAILED");
            seen.set(id,{head:v.head,done:true});
            refresh=true;dirty=true;continue;
          }
          const nodes=[],visited=new Set();let cursor=v.head;
          while(cursor!==b.head&&nodes.length<4096){
            const n=v.mapping[cursor];
            if(!n||n.id!==cursor||visited.has(cursor)||n.isOptimistic===true||n.message?.status==="in_progress"||
              !Array.isArray(n.children))break;
            visited.add(cursor);nodes.push({id:n.id,parent:n.parent,children:n.children,message:n.message??null});cursor=n.parent;
          }
          if(cursor!==b.head||!nodes.length){seen.set(id,{head:v.head,mapping:v.mapping,done:false});continue;}
          const json=JSON.stringify({digest:b.digest,anchor:b.head,head:v.head,context:c,nodes:nodes.reverse()});
          if(new TextEncoder().encode(json).length>8*1024*1024){seen.set(id,{head:v.head,mapping:v.mapping,done:false});continue;}
          if(closed||key(principal())!==who||candidate(scope.get.bind(scope),t)?.head!==v.head)continue;
          const result=await bridge.autoAppend(selection,json);
          if(closed||key(principal())!==who)return;
          if(!result?.ok)throw Error(result?.code??"SAVE_FAILED");
          seen.set(id,{head:v.head,done:true});
        }catch(e){
          if(["ARCHIVE_BUSY","STALE_SNAPSHOT","INDEX_UNAVAILABLE","SAVE_FAILED","ARCHIVE_WORKER_FAILED"].includes(e.message)){pending.set(id,t);retry=true;}
          else seen.set(id,{head:t.head,mapping:t.mapping,done:false});
        }
      }
    }catch{retry=true;}
    finally{running=false;if(!closed&&(retry||dirty||pending.size))wake(retry?2000:0);}
  }
  watch();wake(0);
  const offRoute=routeSubscribe(()=>{if(!closed)watch();});
  const catalogTimer=repeat(()=>{refresh=true;wake();},30000);
  return {routeChanged(){if(!closed)watch();},close(){closed=true;if(timer!==null)cancel(timer);clearRepeat(catalogTimer);offRoute?.();off?.();pending.clear();seen.clear();opened.clear();}};
}
module.exports={startNativeArchiveObserver};
