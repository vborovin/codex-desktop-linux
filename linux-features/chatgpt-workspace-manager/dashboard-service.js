"use strict";
const fs=require("node:fs"),path=require("node:path");
const m=require("../chatgpt-local-history/archive-model.js");
const {createEmbeddedHost}=require("../chatgpt-local-history/embedded-host.js");
const {createDashboardWorker}=require("./dashboard-worker.js");
const {createLiveReader}=require("./live-status.js");
const CHANNEL="community:workspace-v1";
const actions=new Set(["organization","page","nativeTargets","nativeCatalog","nativeArchiveChanged","rememberContext","rememberNative","detail","instructions","import","syncArchive","folderCreate","folderUpdate","folderRemove","projectLink",
  "chatRegister","chatSettings","threadCreate","threadUpdate","seen","override","preview","policyGet","policySet","reclassify","continuationView","transferContext","nativeTransferPrepare","nativeTransferLink","existingContinuation","continuationTarget","capsuleDetail","capsuleSave","capsuleDiscard","continuationLink","autoView","autoConfig","autoPause","autoStop","autoReconcile"]);
function createDashboardService({electron,trusted,contextFor,workerSource,makeStore=createDashboardWorker}){
  // Пауза между запросами сохраняется и при переоткрытии диспетчера.
  const throttle={until:0};
  return createEmbeddedHost({electron,revokedChannel:"community:workspace-v1:revoked",
    backgroundActions:new Set(["nativeTargets","nativeCatalog","nativeArchiveChanged","rememberNative","rememberContext","nativeTransferLink"]),
    verifySender(event){
      if(!trusted(event)||!event.senderFrame||event.senderFrame!==event.sender?.mainFrame||event.sender.isDestroyed()||
        !event.sender.getURL().startsWith("app://-/"))m.fail("UNTRUSTED_WINDOW");
      const client=contextFor(event.sender)?.getLocalAppServerClient?.();
      if(!client)m.fail("AUTH_UNAVAILABLE");return client;
    },
    createResource({identity,guard,client,lifetime,sender}){
      const root=path.join(fs.realpathSync(electron.app.getPath("userData")),"community-workspace-v1");
      const store=makeStore({source:workerSource,identity,root,guard});
      const context=contextFor(sender),fetch=context?.fetchWrapper?.fetchAuthenticatedResponse;
      const live=createLiveReader({store,client,identity,lifetime,guard,throttle,
        fetchResponse:typeof fetch==="function"?fetch.bind(context.fetchWrapper):null});
      return {started:store.started,exited:store.exited,async invoke(action,params){
        const r=await store.invoke(action,params);
        if(r?.ok&&["threadCreate","threadUpdate","chatSettings","continuationLink","existingContinuation","nativeTransferPrepare","nativeTransferLink","capsuleDiscard","chatRegister","folderRemove"].includes(action)){
          guard();sender.send?.("community:workspace-v1:targets-changed");
        }return r;
      },
        liveStep:live.step,livePoll:live.poll,liveCancel:live.cancel,revoke(){live.revoke();void store.close();},close:()=>store.close()};
    },
    invokeResource(store,_identity,action,params){
      if(action==="liveStep")return store.liveStep(params);
      if(action==="livePoll")return store.livePoll(params);
      if(action==="liveCancel"){
        if(Object.keys(params).length)m.fail("INVALID_PARAMS");
        store.liveCancel();return {ok:true,result:{}};
      }
      if(!actions.has(action))m.fail("INVALID_OPERATION");
      return store.invoke(action,params);
    }});
}
module.exports={CHANNEL,createDashboardService};
