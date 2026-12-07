"use strict";
const m=require("./archive-model.js");
const {createArchiveWorkerStore}=require("./archive-worker.js");
const {createEmbeddedHost,exact}=require("./embedded-host.js");

function createViewerService({electron,verifySender,workerSource,makeStore=createArchiveWorkerStore}){
  return createEmbeddedHost({electron,verifySender,revokedChannel:"community:local-history-v1:revoked",
    unavailable:"VIEWER_UNAVAILABLE",
    createResource:({identity,guard})=>makeStore({identity,source:workerSource,readOnly:true,assertCurrent:guard}),
    async invokeResource(store,identity,action,params){
      let value;
      if(action==="catalog"){
        if(!exact(params,["offset","search","project"]))m.fail("INVALID_PARAMS");
        value=await store.viewerCatalog(identity,params);
      }else if(action==="page"){
        if(!exact(params,["offset","key"])&&!exact(params,["offset","key","branch"]))m.fail("INVALID_PARAMS");
        value=await store.viewerPage(identity,params);
      }else m.fail("INVALID_OPERATION");
      return {ok:true,value};
    }});
}
module.exports={createViewerService};
