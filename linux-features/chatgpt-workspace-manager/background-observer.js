"use strict";
// Сессия принадлежит sidebar, а не панели. Сеть не используется.
function startBackgroundObserver({scope,selectors,nativeCache,bridge,findTransfer=null,discoverChats=null,pathname=()=>globalThis.location?.pathname??"",routeSubscribe=fn=>{const nav=globalThis.navigation;nav?.addEventListener("currententrychange",fn);globalThis.addEventListener?.("popstate",fn);return()=>{nav?.removeEventListener("currententrychange",fn);globalThis.removeEventListener?.("popstate",fn);};},schedule=setTimeout,cancel=clearTimeout}){
  let closed=false,token=null,owner=null,running=false,dirty=true,refresh=true,timer=null;
  const saved=new Map(),listeners=new Set(),drafts=new Map();let transfers=[];
  const catalogSaved=new Map(),catalogPending=new Map(),archivePending=new Set();let catalogOwner=null,diagnostic="STARTING",lastError=null,registered=0;
  const identity=()=>{const a=scope.get(selectors.account),u=scope.get(selectors.user);return a&&u?JSON.stringify([a,u]):null;};
  function wake(delay=0){
    if(closed)return;dirty=true;
    if(running)return;
    if(timer!==null){if(delay)return;cancel(timer);}
    timer=schedule(()=>{timer=null;void drain();},delay);
  }
  function release(){
    const t=token;token=null;owner=null;saved.clear();drafts.clear();transfers=[];refresh=true;
    nativeCache.setEnabled(false);if(t)void Promise.resolve(bridge.close(t)).catch(()=>{});
  }
  async function rpc(action,params){
    const t=token,who=owner;if(!t||closed||identity()!==who)throw Error("SESSION_CHANGED");
    const r=await bridge.invoke(t,action,params);
    if(closed||token!==t||identity()!==who)throw Error("SESSION_CHANGED");
    if(!r?.ok)throw Error(r?.code??"WORKSPACE_UNAVAILABLE");return r.result;
  }
  async function drain(){
    if(closed||running)return;running=true;dirty=false;let retry=false,changed=false;
    try{
      const who=identity();
      if(owner&&owner!==who)release();
      if(!who)return;
      if(!token){
        const r=await bridge.backgroundOpen();
        if(closed||identity()!==who){if(r?.ok)void bridge.close(r.token);return;}
        if(!r?.ok)throw Error(r?.code??"WORKSPACE_UNAVAILABLE");
        token=r.token;owner=who;refresh=true;
      }
      if(refresh){
        refresh=false;
        let r;try{r=await rpc("nativeTargets",{});}catch(e){refresh=true;throw e;}
        transfers=r.pendingTransfers??[];
        for(const id of drafts.keys())if(!transfers.some(t=>t.id===id))drafts.delete(id);
        nativeCache.replaceTargets(r.targets);if(!nativeCache.snapshot().enabled)nativeCache.setEnabled(true);
        const refs=new Set(r.targets.map(t=>t.conversationRef));for(const ref of saved.keys())if(!refs.has(ref))saved.delete(ref);
      }
      if(discoverChats&&catalogPending.size){
        const items=[...catalogPending.values()].slice(0,20);
        const r=await rpc("nativeCatalog",{items});
        for(const v of items){const sig=JSON.stringify(v);catalogSaved.set(v.conversationId,sig);
          if(JSON.stringify(catalogPending.get(v.conversationId))===sig)catalogPending.delete(v.conversationId);}
        registered=catalogSaved.size;lastError=null;changed=changed||r.changed;if(catalogPending.size)dirty=true;
      }
      if(archivePending.size){
        const id=archivePending.values().next().value;
        archivePending.delete(id);
        try{const r=await rpc("nativeArchiveChanged",{conversationId:id});changed=changed||r.changed;}
        catch(e){if(["BUSY","STALE_SNAPSHOT","INDEX_UNAVAILABLE"].includes(e.message)){archivePending.add(id);throw e;}}
        if(archivePending.size)dirty=true;
      }
      // Только пока существует явное незавершенное намерение: локально
      // следим за присвоением server ID новому draft и текущим маршрутом.
      if(findTransfer)for(const transfer of [...transfers]){
        const candidate=findTransfer({scope,selectors,transfer,draftId:drafts.get(transfer.id),pathname:pathname()});
        if(!candidate)continue;
        try{
          const r=await rpc("nativeTransferLink",candidate);
          changed=changed||r.changed;
          drafts.delete(transfer.id);transfers=transfers.filter(t=>t.id!==transfer.id);refresh=true;dirty=true;
        }catch(e){if(!["NOT_FOUND","CAPSULE_STALE","INVALID_CONTINUATION_TARGET","PROJECT_MISMATCH","CONTINUATION_UNAVAILABLE"].includes(e.message))throw e;
          drafts.delete(transfer.id);transfers=transfers.filter(t=>t.id!==transfer.id);}
      }
      for(const [threadId,n] of Object.entries(nativeCache.snapshot().rows)){
        if(n.transport==="generating"){saved.delete(n.conversationRef);continue;}
        if(!["context_exhausted","read_only","idle","failed"].includes(n.transport)||n.transport==="idle"&&!n.answer)continue;
        const answer=n.transport==="idle"?n.answer:null,signature=JSON.stringify([n.transport,answer]);
        if(saved.get(n.conversationRef)===signature)continue;
        let r;
        const isClosed=["context_exhausted","read_only"].includes(n.transport);
        try{r=await rpc(isClosed?"rememberContext":"rememberNative",
          {threadId,conversationRef:n.conversationRef,...(isClosed?{reason:n.transport}:{transport:n.transport,answer})});}
        catch(e){if(!["ACTION_UNAVAILABLE","NOT_FOUND"].includes(e.message))throw e;refresh=true;dirty=true;continue;}
        saved.set(n.conversationRef,signature);changed=changed||r.changed;
      }
    }catch(e){
      lastError=/^[A-Z_]{1,80}$/.test(e.message)?e.message:"BACKGROUND_ERROR";
      if(["SESSION_CHANGED","ACCOUNT_CHANGED","AUTH_UNAVAILABLE","UNTRUSTED_WINDOW"].includes(e.message))release();
      retry=true;
    }finally{
      running=false;if(changed)for(const fn of listeners)fn();
      if(!closed&&(retry||dirty||findTransfer&&transfers.length))wake(retry?1500:dirty?0:1000);
    }
  }
  const offCache=nativeCache.subscribe(()=>wake());
  function observeCatalog({get}){
    const who=JSON.stringify([get(selectors.account),get(selectors.user)]);
    if(catalogOwner!==who){catalogOwner=who;registered=0;diagnostic="STARTING";lastError=null;catalogSaved.clear();catalogPending.clear();archivePending.clear();}
    if(discoverChats&&get(selectors.account)&&get(selectors.user)){
      for(const v of discoverChats({scope,selectors,get,pathname:pathname(),diagnose:code=>{diagnostic=code;}}))
        if(catalogSaved.get(v.conversationId)!==JSON.stringify(v))catalogPending.set(v.conversationId,v);
    }
    wake();
  }
  let offAuth=scope.watch(observeCatalog);
  const offRoute=routeSubscribe(()=>{if(!closed){offAuth?.();offAuth=scope.watch(observeCatalog);}});
  const offRevoked=bridge.onRevoked(t=>{if(t===token){release();wake(1500);}});
  const offTargets=bridge.onTargetsChanged?.(()=>{refresh=true;wake();});
  const offArchive=bridge.onArchiveChanged?.(id=>{if(archivePending.size<2000)archivePending.add(id);wake();});
  wake();
  return {diagnostics(){return {diagnostic,lastError,registered,pending:catalogPending.size};},routeChanged(){if(!closed){offAuth?.();offAuth=scope.watch(observeCatalog);}},refresh(){refresh=true;wake();},trackDraft(id,draft){drafts.set(id,draft);refresh=true;wake();},subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    close(){closed=true;if(timer!==null)cancel(timer);offCache();offAuth();offRoute?.();offRevoked();offTargets?.();offArchive?.();listeners.clear();release();}};
}
module.exports={startBackgroundObserver};
