"use strict";
const {randomUUID}=require("node:crypto"),path=require("node:path"),fs=require("node:fs");
const {createDashboardWorker}=require("./dashboard-worker.js");
const {HTML,CSS,dashboardScript}=require("./dashboard-ui.js");
const m=require("../chatgpt-local-history/archive-model.js");
const CHANNEL="community:workspace-v1",ORIGIN="https://community-workspace.invalid",MAX_REQUEST=16384;
const CSP="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; frame-ancestors 'none'";
const actions=new Set(["organization","page","detail","instructions","import","folderCreate","folderUpdate","folderRemove","projectLink",
  "chatRegister","chatSettings","threadCreate","threadUpdate","seen","override","preview","policyGet","policySet","reclassify","continuationView","continuationTarget","capsuleDetail","capsuleSave","capsuleDiscard","continuationLink","autoView","autoConfig","autoPause","autoStop","autoReconcile"]);
const errors=new Set(["SESSION_CHANGED","UNTRUSTED_WINDOW","AUTH_UNAVAILABLE","BUSY","CANCELLED","WORKSPACE_BUSY",
  "INVALID_INDEX","UNSAFE_DIRECTORY","UNSAFE_FILE","INVALID_WORKSPACE","WORKSPACE_UNAVAILABLE","INVALID_OPERATION","INVALID_PARAMS"]);
const safe=e=>errors.has(e?.code)?e.code:"WORKSPACE_UNAVAILABLE";
function response(body,type,status=200){return new Response(body,{status,headers:{"Content-Type":type,"Content-Security-Policy":CSP,
  "Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"}});}
const json=(value,status=200)=>response(JSON.stringify(value),"application/json; charset=utf-8",status);
function allowedRequest(value,method){
  try{
    if(typeof value!=="string"||value.length>2048)return false;
    const u=new URL(value);if(u.origin!==ORIGIN||u.username||u.password||u.search||u.hash)return false;
    return method==="GET"&&["/","/dashboard.js","/dashboard.css"].includes(u.pathname)||method==="POST"&&u.pathname==="/api/invoke";
  }catch{return false;}
}
async function requestBody(request){
  if(request.headers.get("content-type")!=="application/json"||!request.body)m.fail("INVALID_PARAMS");
  const reader=request.body.getReader(),chunks=[];let size=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
      if(size>MAX_REQUEST){await reader.cancel();m.fail("INVALID_PARAMS");}chunks.push(Buffer.from(value));}
    let body;try{body=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}catch{m.fail("INVALID_PARAMS");}
    if(!m.record(body)||Object.keys(body).length!==2||!Object.hasOwn(body,"action")||!Object.hasOwn(body,"params")||
      !actions.has(body.action)||!m.record(body.params))m.fail("INVALID_PARAMS");
    return body;
  }finally{reader.releaseLock();}
}
const same=(a,b)=>typeof a?.accountId==="string"&&typeof a?.userId==="string"&&a.accountId===b?.accountId&&a.userId===b?.userId;
function createDashboardService({electron,trusted,contextFor,workerSource,makeStore=createDashboardWorker}){
  let active=null,opening=false;
  function verify(event){
    if(!trusted(event)||!event.senderFrame||event.senderFrame!==event.sender?.mainFrame||event.sender.isDestroyed()||
      !event.sender.getURL().startsWith("app://-/"))m.fail("UNTRUSTED_WINDOW");
    const client=contextFor(event.sender)?.getLocalAppServerClient?.();
    if(!client||!["captureRequestLifetime","getCachedAuthenticatedPrincipal","registerInternalAuthenticatedPrincipalChangeHandler",
      "registerInternalConnectionStateHandler"].every(k=>typeof client[k]==="function"))m.fail("AUTH_UNAVAILABLE");
    const parent=electron.BrowserWindow.fromWebContents(event.sender);
    if(!parent||parent.isDestroyed()||parent.webContents!==event.sender)m.fail("UNTRUSTED_WINDOW");
    return {client,parent};
  }
  function check(s){
    if(s.closed||active!==s||s.sender.isDestroyed()||s.parent.isDestroyed()||s.sender.mainFrame!==s.frame||
       !s.sender.getURL().startsWith("app://-/")||contextFor(s.sender)?.getLocalAppServerClient?.()!==s.client||
       !same(s.identity,s.client.getCachedAuthenticatedPrincipal()))m.fail("SESSION_CHANGED");
    try{s.lifetime();}catch{m.fail("SESSION_CHANGED");}
  }
  function listen(s,target,name,fn){target.on(name,fn);s.removers.push(()=>target.removeListener(name,fn));}
  function dispose(s){
    if(s.disposal)return s.disposal;
    s.closed=true;
    // Отзыв worker происходит синхронно, до закрытия окна и до await.
    let stopped;try{stopped=s.store?.close();}catch{}
    for(const fn of s.removers.splice(0))try{fn();}catch{}
    s.disposal=Promise.resolve().then(async()=>{
      if(s.win&&!s.win.isDestroyed())s.win.destroy();
      try{await stopped;}catch{}
      try{s.session?.webRequest.onBeforeRequest((_d,cb)=>cb({cancel:true}));}catch{}
      try{await s.session?.protocol.unhandle("https");}catch{}
      try{await s.session?.clearStorageData();}catch{}
      if(active===s)active=null;
    });
    return s.disposal;
  }
  const revoke=s=>{void dispose(s).catch(()=>{});};
  async function serve(s,request){
    if(!allowedRequest(request.url,request.method))return json({ok:false,code:"INVALID_OPERATION"},403);
    try{check(s);}catch{revoke(s);return json({ok:false,code:"SESSION_CHANGED"},403);}
    const pathname=new URL(request.url).pathname;
    if(pathname==="/")return response(HTML,"text/html; charset=utf-8");
    if(pathname==="/dashboard.css")return response(CSS,"text/css; charset=utf-8");
    if(pathname==="/dashboard.js"){
      const script="("+dashboardScript.toString()+")(async(action,params)=>{const r=await fetch('/api/invoke',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Session':"+JSON.stringify(s.token)+"},body:JSON.stringify({action,params})});return r.json();});";
      return response(script,"text/javascript; charset=utf-8");
    }
    if(request.headers.get("x-workspace-session")!==s.token||request.headers.get("origin")!==ORIGIN)
      return json({ok:false,code:"INVALID_OPERATION"},403);
    if(s.busy)return json({ok:false,code:"BUSY"},429);
    s.busy=true;
    try{
      const body=await requestBody(request);check(s);
      const result=await s.store.invoke(body.action,body.params);check(s);
      if(result?.code==="SESSION_CHANGED"){revoke(s);return json({ok:false,code:"SESSION_CHANGED"},403);}
      return json(result);
    }catch(e){const code=safe(e);if(code==="SESSION_CHANGED")revoke(s);return json({ok:false,code},400);}
    finally{s.busy=false;}
  }
  async function open(event){
    const {client,parent}=verify(event);
    if(opening) m.fail("BUSY");
    if(active){
      if(active.closed||!active.win||active.win.isDestroyed())m.fail("BUSY");
      if(active.sender!==event.sender||active.frame!==event.senderFrame||active.client!==client)m.fail("BUSY");
      check(active);active.win.focus();return {ok:true};
    }
    if(!parent.isFocused())m.fail("UNTRUSTED_WINDOW");
    const principal=client.getCachedAuthenticatedPrincipal();
    const identity={accountId:m.id(principal?.accountId),userId:m.id(principal?.userId)};
    opening=true;let s;
    try{
      s={sender:event.sender,frame:event.senderFrame,client,parent,identity,lifetime:client.captureRequestLifetime(),
        token:randomUUID(),removers:[],closed:false,busy:false};active=s;check(s);
      const stop=()=>revoke(s);
      listen(s,s.sender,"destroyed",stop);listen(s,s.sender,"render-process-gone",stop);
      listen(s,s.sender,"did-start-navigation",(_e,_url,inPlace,mainFrame)=>{if(mainFrame&&!inPlace)stop();});
      listen(s,parent,"closed",stop);listen(s,electron.app,"before-quit",stop);
      for(const register of [fn=>client.registerInternalAuthenticatedPrincipalChangeHandler(fn),
        fn=>client.registerInternalConnectionStateHandler(state=>{if(state!=="connected")fn();})]){
        const un=register(stop);if(typeof un!=="function")m.fail("AUTH_UNAVAILABLE");
        if(s.closed){un();m.fail("SESSION_CHANGED");}s.removers.push(un);
      }
      check(s);if(!parent.isFocused())m.fail("UNTRUSTED_WINDOW");
      const consent=await electron.dialog.showMessageBox(parent,{type:"question",title:"ChatGPT Community - рабочие потоки",
        message:"Открыть локальный диспетчер рабочих потоков?",detail:"Метаданные, сводки и настройки сохраняются локально без шифрования. Импорт архива запускается вручную. Облачные чаты не изменяются.",
        buttons:["Открыть","Отмена"],defaultId:1,cancelId:1,noLink:true});
      check(s);if(consent.response!==0)m.fail("CANCELLED");
      const root=path.join(fs.realpathSync(electron.app.getPath("userData")),"community-workspace-v1");
      s.store=makeStore({source:workerSource,identity,root,guard:()=>check(s)});
      await s.store.started;check(s);
      // Не позволяем зависшему/аварийному worker оставить активную карточку.
      void s.store.exited.then(()=>revoke(s));
      s.session=electron.session.fromPartition("community-workspace-"+randomUUID(),{cache:false});
      function clipboard(wc,permission){
        if(permission!=="clipboard-sanitized-write"||!s.win||wc!==s.win.webContents)return false;
        try{check(s);return true;}catch{return false;}
      }
      s.session.setPermissionRequestHandler((wc,p,cb)=>cb(clipboard(wc,p)));
      s.session.setPermissionCheckHandler((wc,p)=>clipboard(wc,p));
      s.session.on("will-download",e=>e.preventDefault());
      s.session.webRequest.onBeforeRequest((d,cb)=>cb({cancel:!allowedRequest(d.url,d.method)}));
      await s.session.protocol.handle("https",request=>serve(s,request));check(s);
      s.win=new electron.BrowserWindow({width:1280,height:840,minWidth:680,minHeight:420,show:false,title:"Рабочие потоки - ChatGPT Community",
        autoHideMenuBar:true,webPreferences:{session:s.session,sandbox:true,contextIsolation:true,nodeIntegration:false,
          nodeIntegrationInSubFrames:false,nodeIntegrationInWorker:false,webSecurity:true,webviewTag:false,devTools:false,spellcheck:false,navigateOnDragDrop:false}});
      const wc=s.win.webContents;wc.setWindowOpenHandler(()=>({action:"deny"}));
      for(const name of ["will-navigate","will-redirect","will-attach-webview"])wc.on(name,e=>e.preventDefault());
      wc.on("render-process-gone",stop);s.win.once("closed",stop);
      await s.win.loadURL(ORIGIN+"/");check(s);s.win.show();return {ok:true};
    }catch(e){if(s)await dispose(s);throw e;}finally{opening=false;}
  }
  async function handle(event,operation,params){
    try{if(operation!=="open"||params!==undefined)m.fail("INVALID_OPERATION");return await open(event);}
    catch(e){if(e?.code==="SESSION_CHANGED"&&active&&active.sender===event.sender)revoke(active);return {ok:false,code:safe(e)};}
  }
  return {handle};
}
module.exports={CHANNEL,ORIGIN,CSP,allowedRequest,requestBody,createDashboardService};
