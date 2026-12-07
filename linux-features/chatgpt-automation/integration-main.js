"use strict";
const {Worker}=require("node:worker_threads"),path=require("node:path"),fs=require("node:fs");
const {randomUUID}=require("node:crypto");
const {BridgeError,errorCode}=require("./protocol.js");
const CHANNEL="community:automation-v1";
const fail=c=>{throw new BridgeError(c);};
const same=(a,b)=>typeof a?.accountId==="string"&&typeof a?.userId==="string"&&a.accountId===b?.accountId&&a.userId===b?.userId;
const key=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const exact=(v,k)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const allowedActions=new Set(["overview","definitions","runs","runHistory","runDetail","jobs","jobHistory","jobDetail","jobEvents",
  "cancelJob","enable","remove","start","stop","permissions","newRequest","loadDefinition","validateDefinition","saveDefinition","arm","pause","approval"]);
const profiles=Object.freeze({
  local:[],read:["bridge.read","jobs.read","workflow.read"],
  run:["bridge.read","jobs.read","workflow.read","jobs.write","workflow.run"],
  manage:["bridge.read","jobs.read","workflow.read","jobs.write","workflow.run","workflow.manage"]
});
const safeCode=e=>errorCode(new BridgeError(e?.code));
function createAutomationIntegration({electron,trusted,contextFor,workerSource,makeWorker=(source,data)=>new Worker(source,{eval:true,workerData:data})}){
  let active=null,opening=false,quitting=false;
  function beforeQuit(event){
    const s=active;if(!s)return;
    event.preventDefault();
    if(quitting)return;quitting=true;
    void revoke(s).then(()=>{quitting=false;electron.app.quit();},()=>{quitting=false;});
  }
  function verify(event){
    if(!trusted(event)||!event.senderFrame||event.senderFrame!==event.sender?.mainFrame||event.sender.isDestroyed()||
      !event.sender.getURL().startsWith("app://-/"))fail("PERMISSION_DENIED");
    const client=contextFor(event.sender)?.getLocalAppServerClient?.();
    if(!client||!["captureRequestLifetime","getAuthenticatedPrincipal","getCachedAuthenticatedPrincipal",
      "registerInternalAuthenticatedPrincipalChangeHandler","registerInternalConnectionStateHandler"].every(k=>typeof client[k]==="function"))fail("UNAVAILABLE");
    const window=electron.BrowserWindow.fromWebContents(event.sender);
    if(!window||window.isDestroyed()||window.webContents!==event.sender)fail("PERMISSION_DENIED");
    return {client,window};
  }
  function guard(s){
    if(s.revoked||active!==s)fail("SESSION_CHANGED");
    try{
      s.lifetime();
      if(s.window.isDestroyed()||s.sender.isDestroyed()||s.window.webContents!==s.sender||
          s.sender.mainFrame!==s.frame||!s.sender.getURL().startsWith("app://-/")||
          contextFor(s.sender)?.getLocalAppServerClient?.()!==s.client||
          !same(s.identity,s.client.getCachedAuthenticatedPrincipal()))fail("SESSION_CHANGED");
    }catch{revoke(s);fail("SESSION_CHANGED");}
  }
  function release(s){for(const stop of s.removers.splice(0))try{stop();}catch{}}
  function finish(s,code="SESSION_CHANGED"){
    s.revoked=true;Atomics.store(s.flag,0,1);release(s);
    s.readyReject(new BridgeError(code));
    if(s.pending){s.pending.resolve({ok:false,code});s.pending=null;}
    electron.app.removeListener("before-quit",beforeQuit);
    if(active===s)active=null;
    s.exitResolve();
  }
  function revoke(s){
    if(s.revoked)return s.exited;
    s.revoked=true;Atomics.store(s.flag,0,1);release(s);
    s.readyReject(new BridgeError("SESSION_CHANGED"));
    if(s.pending){s.pending.resolve({ok:false,code:"SESSION_CHANGED"});s.pending=null;}
    if(s.worker){try{s.worker.postMessage({kind:"revoke"});}catch{}}
    else finish(s);
    return s.exited;
  }
  function listen(s,target,name,fn){target.on(name,fn);s.removers.push(()=>target.removeListener(name,fn));}
  async function confirm(s,info){
    guard(s);if(!s.window.isFocused()||s.dialog)fail("PERMISSION_DENIED");
    let message,detail;
    if(info?.kind==="arm"&&Number.isInteger(info.interval)&&info.interval>=1000&&info.interval<=60000){
      message="Запустить автоматизацию?";
      detail="Будет обрабатываться и ранее сохраненная очередь. Интервал опроса: "+info.interval+" мс.";
    }else if(info?.kind==="approval"&&key(info.runId)&&key(info.workflowId)&&key(info.stepId)&&
      typeof info.label==="string"&&info.label.length<=256&&typeof info.decision==="boolean"){
      message=info.decision?"Подтвердить ожидающий шаг?":"Отклонить ожидающий шаг?";
      detail="Сценарий: "+info.workflowId+"\nЗапуск: "+info.runId+"\nШаг: "+info.stepId+"\nОписание шага: "+info.label;
    }else fail("INVALID_PARAMS");
    s.dialog=true;
    try{
      const answer=await electron.dialog.showMessageBox(s.window,{type:"question",title:"ChatGPT Community - автоматизация",
        message,detail,buttons:["Подтвердить","Отмена"],defaultId:1,cancelId:1,noLink:true});
      guard(s);return answer.response===0;
    }finally{s.dialog=false;}
  }
  async function fromWorker(s,m){
    if(m?.kind==="ready"){try{guard(s);s.readyResolve();}catch{revoke(s);}return;}
    if(m?.kind==="failed"){s.readyReject(new BridgeError(safeCode({code:m.code})));revoke(s);return;}
    if(m?.kind==="result"){
      if(s.pending?.id!==m.id)return;
      const p=s.pending;s.pending=null;
      try{guard(s);p.resolve(m.result);}catch{p.resolve({ok:false,code:"SESSION_CHANGED"});}return;
    }
    if(!["confirm","focus"].includes(m?.kind)||!Number.isSafeInteger(m.id))return;
    let ok=false,value;
    try{
      guard(s);
      if(m.kind==="confirm")value=await confirm(s,m.value);
      else{
        // Единственное подтвержденное действие main. Нет URL, навигации и произвольного IPC.
        if(s.window.isMinimized()){s.window.restore();guard(s);}
        s.window.show();guard(s);s.window.focus();value={requested:true};
      }
      guard(s);ok=true;
    }catch{}
    if(!s.revoked)try{s.worker.postMessage({kind:"reply",id:m.id,ok,value});}catch{revoke(s);}
  }
  async function start(event,params){
    if(!exact(params,["profile"])||!Object.hasOwn(profiles,params.profile))fail("INVALID_PARAMS");
    if(active||opening||quitting)fail("BUSY");
    opening=true;let s;
    try{
      const {client,window}=verify(event);
      if(!window.isFocused())fail("PERMISSION_DENIED");
      const lifetime=client.captureRequestLifetime(),identity=await client.getAuthenticatedPrincipal();
      lifetime();
      if(!key(identity?.accountId)||!key(identity?.userId)||verify(event).client!==client||
        !same(identity,client.getCachedAuthenticatedPrincipal()))fail("SESSION_CHANGED");
      const profile=params.profile,serve=profile!=="local",grants=["ui.navigate",...profiles[profile]];
      const buffer=new SharedArrayBuffer(4);
      s={sender:event.sender,frame:event.senderFrame,client,window,lifetime,identity:{accountId:identity.accountId,userId:identity.userId},
        flag:new Int32Array(buffer),revoked:false,removers:[],dialog:false,pending:null,seq:0,key:randomUUID(),worker:null,started:false};
      const ready=new Promise((resolve,reject)=>{s.readyResolve=resolve;s.readyReject=reject;});ready.catch(()=>{});
      s.exited=new Promise(resolve=>{s.exitResolve=resolve;});active=s;
      const stop=()=>{void revoke(s);};
      listen(s,window,"closed",stop);listen(s,s.sender,"destroyed",stop);listen(s,s.sender,"render-process-gone",stop);
      listen(s,s.sender,"did-start-navigation",(_e,_url,inPlace,mainFrame)=>{if(mainFrame&&!inPlace)stop();});
      electron.app.on("before-quit",beforeQuit);
      for(const register of [fn=>client.registerInternalAuthenticatedPrincipalChangeHandler(fn),
        fn=>client.registerInternalConnectionStateHandler(state=>{if(state!=="connected")fn();})]){
        const un=register(stop);if(typeof un!=="function")fail("UNAVAILABLE");
        if(s.revoked){un();fail("SESSION_CHANGED");}s.removers.push(un);
      }
      guard(s);if(!window.isFocused())fail("PERMISSION_DENIED");
      // Локальный UI открывается на паузе, подтверждение нужно только для внешнего доступа.
      if(serve){
        const answer=await electron.dialog.showMessageBox(window,{type:"question",title:"ChatGPT Community - автоматизация",
        message:"Открыть локальную сессию автоматизации?",
        detail:"Сценарии и история хранятся локально без шифрования. "+(serve?"Внешний Unix-сокет: "+profiles[profile].join(", "):"Внешний доступ выключен.")+
          "\nРазрешен только фокус окна. Отправка сообщений и открытие чатов не подключены. Исполнение остается на паузе.",
        buttons:["Открыть","Отмена"],defaultId:1,cancelId:1,noLink:true});
        guard(s);if(answer.response!==0)fail("CANCELLED");
      }
      guard(s);
      const root=path.join(fs.realpathSync(electron.app.getPath("userData")),"community-automation-v1");
      s.worker=makeWorker(workerSource,{root,principal:s.identity,grants,serve,runtimeDir:process.env.XDG_RUNTIME_DIR,revocation:buffer});
      s.worker.on("message",m=>{void fromWorker(s,m).catch(()=>revoke(s));});
      s.worker.on("error",()=>{revoke(s);});s.worker.once("exit",()=>finish(s,"UNAVAILABLE"));
      await ready;guard(s);s.started=true;
      return {ok:true,sessionKey:s.key};
    }catch(e){if(s)await revoke(s);throw e;}finally{opening=false;}
  }
  async function handle(event,operation,params){
    try{
      const {client}=verify(event);
      if(operation==="status"&&params===undefined){
        if(!active)return {ok:true,sessionKey:null};
        if(active.sender!==event.sender||active.frame!==event.senderFrame||active.client!==client)return {ok:true,sessionKey:null,busy:true};
        guard(active);return {ok:true,sessionKey:active.started?active.key:null,busy:!active.started};
      }
      if(operation==="start")return await start(event,params);
      const s=active;
      if(!s||s.sender!==event.sender||s.frame!==event.senderFrame||s.client!==client)fail("SESSION_CHANGED");
      if(operation==="close"&&exact(params,["sessionKey"])&&params.sessionKey===s.key){await revoke(s);return {ok:true};}
      guard(s);
      if(operation!=="invoke"||!exact(params,["sessionKey","action","params"])||params.sessionKey!==s.key||
        !allowedActions.has(params.action)||!params.params||typeof params.params!=="object"||Array.isArray(params.params)||
        Buffer.byteLength(JSON.stringify(params.params))>131072)fail("INVALID_PARAMS");
      if(!s.started||s.pending)fail("BUSY");
      const input=JSON.parse(JSON.stringify(params.params));
      return await new Promise(resolve=>{
        const id=++s.seq;s.pending={id,resolve};
        try{s.worker.postMessage({kind:"invoke",id,action:params.action,params:input});}
        catch{s.pending=null;resolve({ok:false,code:"UNAVAILABLE"});revoke(s);}
      });
    }catch(e){return {ok:false,code:safeCode(e)};}
  }
  return {handle};
}
module.exports={CHANNEL,createAutomationIntegration};
