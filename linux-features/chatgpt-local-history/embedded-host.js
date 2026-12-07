"use strict";
const {randomUUID}=require("node:crypto");
const m=require("./archive-model.js");
const codes=new Set(["SESSION_CHANGED","ACCOUNT_CHANGED","UNTRUSTED_WINDOW","AUTH_UNAVAILABLE","BUSY","CANCELLED","WORKSPACE_BUSY",
  "INVALID_INDEX","UNSAFE_DIRECTORY","UNSAFE_FILE","INVALID_WORKSPACE","WORKSPACE_UNAVAILABLE","INVALID_OPERATION","INVALID_PARAMS",
  "INDEX_UNAVAILABLE","INVALID_PAGE","INVALID_QUERY","INVALID_BRANCH","INVALID_ARCHIVE_ENTRY","CHAT_NOT_FOUND","ARCHIVE_INTEGRITY",
  "INVALID_SNAPSHOT","PAYLOAD_LIMIT","ARCHIVE_WORKER_FAILED","EACCES","EPERM","ENOSPC","EDQUOT","EROFS","ENOENT"]);
const same=(a,b)=>a?.accountId===b?.accountId&&a?.userId===b?.userId;
const exact=(v,keys)=>m.record(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function createEmbeddedHost({electron,verifySender,revokedChannel,createResource,invokeResource,backgroundActions=null,unavailable="WORKSPACE_UNAVAILABLE"}){
  let active=null,opening=false;
  const code=e=>codes.has(e?.code)?e.code:unavailable;
  function verify(event){
    const client=verifySender(event);
    if(!client||!event.senderFrame||event.senderFrame!==event.sender?.mainFrame||event.sender.isDestroyed()||
      !event.sender.getURL().startsWith("app://-/"))m.fail("UNTRUSTED_WINDOW");
    if(!["getCachedAuthenticatedPrincipal","captureRequestLifetime","registerInternalAuthenticatedPrincipalChangeHandler",
      "registerInternalConnectionStateHandler"].every(k=>typeof client[k]==="function"))m.fail("AUTH_UNAVAILABLE");
    const parent=electron.BrowserWindow.fromWebContents(event.sender);
    if(!parent||parent.isDestroyed()||parent.webContents!==event.sender)m.fail("UNTRUSTED_WINDOW");
    return {client,parent};
  }
  function check(s){
    if(s.closed||active!==s||s.sender.isDestroyed()||s.parent.isDestroyed()||s.frame!==s.sender.mainFrame||
      !same(s.identity,s.client.getCachedAuthenticatedPrincipal()))m.fail("SESSION_CHANGED");
    try{if(verify(s.event).client!==s.client)m.fail("SESSION_CHANGED");s.lifetime();}
    catch{m.fail("SESSION_CHANGED");}
  }
  function listen(s,target,name,fn){target.on(name,fn);s.removers.push(()=>target.removeListener(name,fn));}
  function dispose(s){
    if(s.disposal)return s.disposal;
    s.closed=true;
    // Отзыв синхронный. Не отдавать результаты уже начатого запроса после смены principal.
    try{s.resource?.revoke?.();}catch{}
    let stopping;
    if(s.resource&&!s.resource.revoke)try{stopping=s.resource.close();}catch{}
    for(const f of s.removers.splice(0))try{f();}catch{}
    try{if(!s.sender.isDestroyed()&&s.sender.mainFrame===s.frame){for(const token of [s.token,s.backgroundToken])if(token)s.sender.send?.(revokedChannel,token);}}catch{}
    s.disposal=Promise.resolve().then(async()=>{
      try{await s.pending;}catch{}
      try{if(s.resource?.revoke)await s.resource.close();else await stopping;}catch{}
      if(active===s)active=null;
    });
    return s.disposal;
  }
  const revoke=s=>{void dispose(s).catch(()=>{});};
  async function open(event,value,background=false){
    if(value!==undefined)m.fail("INVALID_PARAMS");
    const {client,parent}=verify(event);
    if(background&&!backgroundActions)m.fail("INVALID_OPERATION");
    if(!background&&!parent.isFocused())m.fail("UNTRUSTED_WINDOW");
    if(opening)m.fail("BUSY");
    const lease=background?"backgroundToken":"token";
    if(active){
      const s=active;if(s.sender!==event.sender||s.frame!==event.senderFrame||s.client!==client||s[lease])m.fail("BUSY");
      check(s);s[lease]=randomUUID();return {ok:true,token:s[lease]};
    }
    const principal=client.getCachedAuthenticatedPrincipal();
    const identity={accountId:m.id(principal?.accountId),userId:m.id(principal?.userId)};
    opening=true;let s;
    try{
      s={event,sender:event.sender,frame:event.senderFrame,parent,client,identity,lifetime:client.captureRequestLifetime(),
        token:null,backgroundToken:null,[lease]:randomUUID(),closed:false,removers:[],pending:null};active=s;check(s);
      const stop=()=>revoke(s);
      listen(s,s.sender,"destroyed",stop);listen(s,s.sender,"render-process-gone",stop);
      listen(s,s.sender,"did-start-navigation",(_e,_url,inPlace,mainFrame)=>{if(mainFrame&&!inPlace)stop();});
      listen(s,parent,"closed",stop);listen(s,electron.app,"before-quit",stop);
      for(const register of [fn=>client.registerInternalAuthenticatedPrincipalChangeHandler(fn),
        fn=>client.registerInternalConnectionStateHandler(state=>{if(state!=="connected")fn();})]){
        const un=register(stop);if(typeof un!=="function")m.fail("AUTH_UNAVAILABLE");
        if(s.closed){un();m.fail("SESSION_CHANGED");}s.removers.push(un);
      }
      check(s);if(!background&&!parent.isFocused())m.fail("UNTRUSTED_WINDOW");
      // Открытие локальной панели не запускает сценарии и не меняет облачные данные.
      // Доверенный renderer инициирует открытие без повторного диалога.
      check(s);
      s.resource=createResource({identity,guard:()=>check(s),client,lifetime:s.lifetime,sender:s.sender});
      await s.resource.started;check(s);
      if(s.resource.exited)void s.resource.exited.then(stop,stop);
      return {ok:true,token:s[lease]};
    }catch(e){if(s)await dispose(s);throw e;}finally{opening=false;}
  }
  async function handle(event,operation,value){
    let s;
    try{
      if(operation==="open"||operation==="backgroundOpen")return await open(event,value,operation==="backgroundOpen");
      if(!["invoke","status","close"].includes(operation))m.fail("INVALID_OPERATION");
      if(!exact(value,operation==="invoke"?["token","action","params"]:["token"])||typeof value.token!=="string"||value.token.length!==36)m.fail("INVALID_PARAMS");
      const {client}=verify(event);s=active;
      if(!s||(s.token!==value.token&&s.backgroundToken!==value.token)||s.sender!==event.sender||s.frame!==event.senderFrame||s.client!==client)m.fail("SESSION_CHANGED");
      check(s);
      const isBackground=s.backgroundToken===value.token;
      if(operation==="close"){
        if(isBackground?s.token:s.backgroundToken){
          if(isBackground)s.backgroundToken=null;else{s.token=null;s.resource?.liveCancel?.();}
          return {ok:true};
        }
        await dispose(s);return {ok:true};
      }
      if(operation==="status")return {ok:true};
      if(isBackground&&!backgroundActions?.has(value.action))m.fail("INVALID_OPERATION");
      if(s.pending)m.fail("BUSY");
      if(typeof value.action!=="string"||value.action.length>80||!m.record(value.params)||
        Buffer.byteLength(JSON.stringify(value.params))>16384)m.fail("INVALID_PARAMS");
      const work=Promise.resolve().then(()=>{check(s);return invokeResource(s.resource,s.identity,value.action,value.params);});
      s.pending=work;
      try{const result=await work;check(s);if(s.token!==value.token&&s.backgroundToken!==value.token)m.fail("SESSION_CHANGED");return result;}
      finally{if(s.pending===work)s.pending=null;}
    }catch(e){if(s&&s.sender===event.sender&&(s.token===value?.token||s.backgroundToken===value?.token)&&e?.code==="SESSION_CHANGED")revoke(s);
      return {ok:false,code:code(e)};}
  }
  return {handle};
}
module.exports={createEmbeddedHost,exact};
