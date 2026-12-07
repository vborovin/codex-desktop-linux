"use strict";
const fs=require("node:fs"),path=require("node:path");
const {openAutomationService}=require("./automation-service.js");
const {BridgeError,errorCode,storageStartupCode}=require("./protocol.js");
function privateRoot(root){
  if(typeof root!=="string"||!path.isAbsolute(root)||fs.realpathSync(path.dirname(root))!==path.dirname(root))throw new BridgeError("UNAVAILABLE");
  try{fs.mkdirSync(root,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}
  const st=fs.lstatSync(root);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(root)!==root)throw new BridgeError("UNAVAILABLE");
}
async function workerMain({parentPort,workerData}){
  const flag=new Int32Array(workerData.revocation);
  let service,initializing=true,closing=false,watcher=null,serial=0,localBusy=false,closePromise;
  const waiting=new Map();
  function guard(){if(closing||Atomics.load(flag,0)!==0)throw new BridgeError("SESSION_CHANGED");}
  function ask(kind,value,signal){
    guard();
    if(signal?.aborted)return Promise.reject(new BridgeError("CANCELLED"));
    const id=++serial;
    return new Promise((resolve,reject)=>{
      const abort=()=>{waiting.delete(id);reject(new BridgeError("CANCELLED"));};
      waiting.set(id,{resolve,reject,cleanup:()=>signal?.removeEventListener("abort",abort)});
      signal?.addEventListener("abort",abort,{once:true});
      try{parentPort.postMessage({kind,id,value});}catch{abort();}
    });
  }
  async function close(){
    if(closePromise)return closePromise;
    closing=true;Atomics.store(flag,0,1);
    for(const entry of waiting.values()){entry.cleanup();entry.reject(new BridgeError("SESSION_CHANGED"));}
    waiting.clear();
    // Инициализатор сам завершит хранилища, если отзыв пришел до возврата openAutomationService.
    if(initializing)return;
    closePromise=Promise.resolve().then(async()=>{
      try{watcher?.();await service?.close();}finally{parentPort.close();}
    });
    return closePromise;
  }
  parentPort.on("message",async m=>{
    if(m?.kind==="revoke"){await close().catch(()=>{});return;}
    if(m?.kind==="reply"){
      const entry=waiting.get(m.id);if(!entry)return;
      waiting.delete(m.id);entry.cleanup();
      if(m.ok===true)entry.resolve(m.value);else entry.reject(new BridgeError("CANCELLED"));return;
    }
    if(m?.kind!=="invoke")return;
    let result;
    try{
      guard();if(!service||localBusy)throw new BridgeError("BUSY");
      localBusy=true;
      try{result=await service.ownerConsole.invoke(m.action,m.params);guard();}finally{localBusy=false;}
    }catch(e){result={ok:false,code:errorCode(e)};}
    if(!closing)parentPort.postMessage({kind:"result",id:m.id,result});
  });
  try{
    guard();privateRoot(workerData.root);guard();
    service=await openAutomationService({enabled:true,root:workerData.root,principal:workerData.principal,
      grants:workerData.grants,serve:workerData.serve,runtimeDir:workerData.runtimeDir,
      retention:{},sources:[],jobMethods:["app.focus"],guard,watchRevoke:fn=>{watcher=fn;return()=>{watcher=null;};},
      authorize:c=>c?.method==="app.focus",
      execute:(c,{signal})=>{if(c.method!=="app.focus")throw new BridgeError("PERMISSION_DENIED");return ask("focus",null,signal);},
      ownerUi:{confirm:info=>ask("confirm",info)}});
    initializing=false;
    if(closing||Atomics.load(flag,0)!==0){await close();return;}
    parentPort.postMessage({kind:"ready"});
  }catch(e){initializing=false;try{if(!closing)parentPort.postMessage({kind:"failed",code:storageStartupCode(e)});}finally{await close().catch(()=>{});}}
}
module.exports={workerMain};
