"use strict";
const {Worker}=require("node:worker_threads");
const {fail}=require("../chatgpt-local-history/archive-model.js");

function workerMain({parentPort,workerData}){

  const flag=new Int32Array(workerData.revoked);
  let workspace,reader,controller,closed=false;
  function guard(){if(closed||Atomics.load(flag,0))fail("SESSION_CHANGED");}
  function close(){
    if(closed)return;closed=true;Atomics.store(flag,0,1);
    try{controller?.close();reader?.close();workspace?.close();}finally{parentPort.close();}
  }
  parentPort.on("message",m=>{
    if(m?.type==="close"){close();return;}
    if(m?.type!=="invoke"||!Number.isSafeInteger(m.seq))return;
    let result;
    try{guard();result=controller.invoke(m.action,m.params);guard();}
    catch{result={ok:false,code:"SESSION_CHANGED"};}
    parentPort.postMessage({type:"result",seq:m.seq,result});
  });
  try{
    const {openWorkspace}=require("./workspace-store.js");
    const {createArchiveReader}=require("./archive-reader.js");
    const {ArchiveStore}=require("../chatgpt-local-history/archive-store.js");
    const {createDashboardController}=require("./dashboard-controller.js");
    guard();workspace=openWorkspace({root:workerData.root,identity:workerData.identity,guard});
    const archiveStore=new ArchiveStore();
    reader=createArchiveReader({identity:workerData.identity,guard,store:archiveStore});
    controller=createDashboardController({workspace,reader,archiveStore,identity:workerData.identity,guard});guard();parentPort.postMessage({type:"ready"});
  }catch(e){
    const code=["WORKSPACE_BUSY","INVALID_INDEX","UNSAFE_DIRECTORY","UNSAFE_FILE","INVALID_WORKSPACE","SESSION_CHANGED","EACCES","EPERM","ENOSPC","EDQUOT","EROFS","ENOENT","ERR_MODULE_NOT_FOUND","MODULE_NOT_FOUND"].includes(e?.code)?e.code:"WORKSPACE_UNAVAILABLE";
    try{parentPort.postMessage({type:"failed",code});}finally{close();}
  }
}
function createDashboardWorker({source,identity,root,guard,makeWorker=(s,data)=>new Worker(s,{eval:true,workerData:data})}){
  const flag=new Int32Array(new SharedArrayBuffer(4));
  const worker=makeWorker(source,{identity,root,revoked:flag.buffer});
  let pending=null,seq=0,closing=false,ended=false,ready=false,closePromise;
  let readyResolve,readyReject,exitResolve;
  const started=new Promise((a,b)=>{readyResolve=a;readyReject=b;});started.catch(()=>{});
  const exited=new Promise(r=>{exitResolve=r;});
  function reject(code){readyReject(Object.assign(Error(code),{code}));if(pending){pending.resolve({ok:false,code});pending=null;}}
  function current(){if(closing||ended||Atomics.load(flag,0))fail("SESSION_CHANGED");guard();}
  worker.on("message",m=>{
    if(closing)return;
    if(m?.type==="ready"){try{current();ready=true;readyResolve();}catch{reject("SESSION_CHANGED");void close();}return;}
    if(m?.type==="failed"){reject(typeof m.code==="string"?m.code:"WORKSPACE_UNAVAILABLE");void close();return;}
    if(m?.type!=="result"||pending?.seq!==m.seq)return;
    const p=pending;pending=null;
    try{current();p.resolve(m.result);}catch{p.resolve({ok:false,code:"SESSION_CHANGED"});void close();}
  });
  worker.on("error",()=>{reject("WORKSPACE_UNAVAILABLE");void close();});
  worker.once("exit",()=>{ended=true;Atomics.store(flag,0,1);reject(closing?"SESSION_CHANGED":"WORKSPACE_UNAVAILABLE");exitResolve();});
  function close(){
    if(closePromise)return closePromise;
    closing=true;Atomics.store(flag,0,1);reject("SESSION_CHANGED");
    if(!ended)try{worker.postMessage({type:"close"});}catch{}
    // Не убивать поток посередине fsync/rename. Закрытие ожидает выхода.
    closePromise=exited;return closePromise;
  }
  async function invoke(action,params){
    try{current();}catch{return {ok:false,code:"SESSION_CHANGED"};}
    if(!ready||pending)return {ok:false,code:"BUSY"};
    return new Promise(resolve=>{
      const id=++seq;pending={seq:id,resolve};
      try{worker.postMessage({type:"invoke",seq:id,action,params});}
      catch{pending=null;resolve({ok:false,code:"WORKSPACE_UNAVAILABLE"});void close();}
    });
  }
  return {started,invoke,close,exited};
}
module.exports={workerMain,createDashboardWorker};
