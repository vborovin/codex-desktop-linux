"use strict";
const nativeNavigation = require("../../scripts/patches/lib/community-navigation.js");
const fs=require("node:fs"),path=require("node:path");
const {findMainProcessChunks,listWebviewScriptAssets}=require("../../scripts/patches/lib/assets.js");
const {javascriptSourceParses}=require("../../scripts/patches/lib/javascript-syntax.js");
const {GENERAL_SETTINGS_NEEDLES,settingsContract,rspackModules,moduleRequireBindings}=require("../../scripts/patches/lib/general-settings.js");
const {staticBody}=require("../chatgpt-local-history/embedded-panel.js");
const {HTML:dashboardHTML,CSS:dashboardCSS,dashboardScript}=require("./dashboard-ui.js");
const {createNativeDashboard}=require("./native-dashboard.js");
const {startBackgroundObserver}=require("./background-observer.js");
const {findNativeTransfer}=require("./native-transfer.js");
const {discoverNativeChats}=require("./native-catalog.js");
const {createNativeQuickSend}=require("./native-quick-send.js");
const {nativeObservationContract}=require("../chatgpt-local-history/native-cache-contract.js");
const {record,visibleMessage}=require("../chatgpt-local-history/archive-model.js");
const CHANNEL="community:workspace-v1",ID="[A-Za-z_$][\\w$]*";
const MAIN="communityWorkspaceMainV1",PRELOAD="communityWorkspacePreloadV1",SETTINGS="communityWorkspaceSettingsV1";
const needles=["getContextForWebContents:","isTrustedIpcEvent:","requestDevRelaunch:","captureRequestLifetime()","getCachedAuthenticatedPrincipal()",
  "getLocalAppServerClient()","registerInternalAuthenticatedPrincipalChangeHandler","registerInternalConnectionStateHandler"];
function one(a,label){if(a.length!==1)throw Error("Workspace: expected one "+label+", found "+a.length);return a[0];}
const count=(s,v)=>s.split(v).length-1;
function bundle(names,entry){
  const modules=names.map(n=>JSON.stringify(n)+":function(module,exports,require){\n"+fs.readFileSync(path.join(__dirname,n),"utf8")+"\n}").join(",");
  return "(function(nativeRequire){const factories={"+modules+"},cache=new Map();function load(name){if(!Object.hasOwn(factories,name))throw Error('Missing bundled module');if(cache.has(name))return cache.get(name).exports;const m={exports:{}};cache.set(name,m);factories[name](m,m.exports,request=>{if(request.startsWith('node:'))return nativeRequire(request);if(request.startsWith('../chatgpt-local-history/'))return load(request);if(request.startsWith('./'))return load((name.startsWith('../chatgpt-local-history/')?'../chatgpt-local-history/':'')+request.slice(2));throw Error('Unsupported module');});return m.exports;}return load("+JSON.stringify(entry)+");})(require)";
}
const shared=["store-lock.js","../chatgpt-local-history/archive-model.js","../chatgpt-local-history/archive-store.js","../chatgpt-local-history/eligibility.js","status-catalog.js","work-status.js","conversation-state.js",
  "archive-reader.js","workspace-policy.js","continuation.js","transfer-context.js","workspace-events.js","auto-policy.js","workspace-model.js","workspace-store.js","workspace-import.js","dashboard-controller.js","dashboard-worker.js"];
function workerSource(){return "const {parentPort,workerData}=require('node:worker_threads');"+bundle(shared,"dashboard-worker.js")+".workerMain({parentPort,workerData});";}
function applyMain(source){
  if(source.includes(MAIN)){if(count(source,MAIN)!==1||count(source,JSON.stringify(CHANNEL))!==2||!source.includes(".createDashboardService("))throw Error("Workspace: partial main patch");return source;}
  const p=new RegExp("getContextForWebContents:(?<context>"+ID+"),getPrimaryWindow:"+ID+",[\\s\\S]{0,900}?isTrustedIpcEvent:(?<trusted>"+ID+"),requestDevRelaunch:"+ID+"\\}="+ID+";(?<previous>/\\*(?:communityLocalHistoryMainV11|communityAutomationMainV1)\\*/)?(?<electron>"+ID+")\\.ipcMain\\.handle\\(","g");
  const m=one([...source.matchAll(p)],"trusted IPC owner"),{context,trusted,electron}=m.groups;
  const i=m.index+m[0].length-(electron+".ipcMain.handle(").length-(m.groups.previous?.length??0);
  // Сохраняем маркер предыдущей feature вместе с ее регистрацией.
  if(m.groups.previous){
    const channel=m.groups.previous==="/*communityLocalHistoryMainV11*/"?"community:local-history-v1":"community:automation-v1";
    if(!source.startsWith(m.groups.previous+electron+".ipcMain.handle("+JSON.stringify(channel)+",",i))
      throw Error("Несогласованный маркер предыдущего main-патча");
  }
  const code="/*"+MAIN+"*/"+electron+".ipcMain.handle("+JSON.stringify(CHANNEL)+","+bundle(["../chatgpt-local-history/archive-model.js","../chatgpt-local-history/embedded-host.js","../chatgpt-local-history/cloud-adapter.js","../chatgpt-local-history/eligibility.js","dashboard-worker.js","live-status.js","dashboard-service.js"],"dashboard-service.js")+
    ".createDashboardService({electron:"+electron+",trusted:"+trusted+",contextFor:"+context+",workerSource:"+JSON.stringify(workerSource())+"}).handle);";
  return source.slice(0,i)+code+source.slice(i);
}
function applyPreload(source){
  if(source.includes(PRELOAD)){if(count(source,PRELOAD)!==1||count(source,"'communityWorkspace'")!==1||count(source,JSON.stringify(CHANNEL))!==5)throw Error("Workspace: partial preload patch");return source;}
  const p=new RegExp("(?<electron>"+ID+")\\.contextBridge\\.exposeInMainWorld\\(\"codexWindowType\","+ID+"\\),\\k<electron>\\.contextBridge\\.exposeInMainWorld\\(\"electronBridge\","+ID+"\\)","g");
  const m=one([...source.matchAll(p)],"preload bridge"),e=m.groups.electron;
  const channel=JSON.stringify(CHANNEL);
  const code="/*"+PRELOAD+"*/,"+e+".contextBridge.exposeInMainWorld('communityWorkspace',{open:()=>"+e+".ipcRenderer.invoke("+channel+",'open'),"+
    "backgroundOpen:()=>"+e+".ipcRenderer.invoke("+channel+",'backgroundOpen'),"+
    "invoke:(token,action,params)=>"+e+".ipcRenderer.invoke("+channel+",'invoke',{token,action,params}),"+
    "status:token=>"+e+".ipcRenderer.invoke("+channel+",'status',{token}),"+
    "close:token=>"+e+".ipcRenderer.invoke("+channel+",'close',{token}),"+
    "onArchiveChanged:fn=>{const listener=(_event,id)=>{if(typeof id===\'string\'&&/^[a-zA-Z0-9_-]{1,128}$/.test(id))fn(id)};"+e+".ipcRenderer.on(\'community:history:archive-changed\',listener);return()=>"+e+".ipcRenderer.removeListener(\'community:history:archive-changed\',listener)},"+
    "onTargetsChanged:fn=>{const listener=()=>fn();"+e+".ipcRenderer.on('community:workspace-v1:targets-changed',listener);return()=>"+e+".ipcRenderer.removeListener('community:workspace-v1:targets-changed',listener)},"+
    "onRevoked:fn=>{const listener=(_event,token)=>{if(typeof token==='string'&&token.length===36)fn(token)};"+
    e+".ipcRenderer.on('community:workspace-v1:revoked',listener);return ()=>"+e+".ipcRenderer.removeListener('community:workspace-v1:revoked',listener)}})";
  const i=m.index+m[0].length;return source.slice(0,i)+code+source.slice(i);
}
function renderSettings(React,Panel,Button){
  const h=React.createElement,[open,setOpen]=React.useState(false);
  return h("section",{style:{display:"grid",gap:8,padding:12}},h("strong",null,"Рабочие потоки"),
    h("p",null,"Дэшборд, папки, локальные статусы и импорт истории. Не изменяет облачные чаты."),
    h(Button,{type:"button",color:"secondary",size:"toolbar",disabled:!window.communityWorkspace,onClick:()=>setOpen(true)},"Открыть диспетчер"),
    open&&h(Panel,{onClose:()=>setOpen(false)}));
}
function panelConfig(){
  const css=dashboardCSS.replace(":root",":host").replace("body{",".community-body{")
    .replace(/\bCanvasText\b/g,"var(--community-content-fg,var(--color-text))").replace(/\bCanvas\b/g,"var(--community-content-bg,var(--color-surface))")+
    ":host{display:block;height:100%;min-height:0;font:inherit;color-scheme:inherit;--line:var(--color-border);--muted:var(--color-text-secondary);--panel:var(--color-background-secondary-ghost-hover)}"+
    ".community-body{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden}.community-body>header{flex-shrink:0;padding:8px}.community-body>header>div:has(>h1){display:none}.community-body>main{flex:1;height:auto;min-height:0;min-width:0}aside{min-width:0;overflow-wrap:anywhere}"+
    ".community-focused>header,.community-focused #tree,.community-focused #counters,.community-focused #filters,.community-focused #rows,.community-focused #paging{display:none!important}.community-focused>main{display:flex;flex-direction:column;overflow:auto}.community-focused #workspace{flex:0 0 auto;padding:0 12px}.community-focused #notice:empty,.community-focused #error:empty{display:none}.community-focused #detail{width:auto;max-height:none;flex:1;overflow:auto;border:0;padding:12px 16px}";
  return "{advancedTree:"+JSON.stringify(staticBody(dashboardHTML))+",advancedCss:"+JSON.stringify(css)+
    ",bridge:()=>window.communityWorkspace,mountAdvanced:(invoke,root,initial)=>("+dashboardScript.toString()+")(invoke,root,initial)}";
}
function nativePanel(c,panel){
  const factory=panel+"Factory";
  return ";var "+factory+";function "+panel+"(props){const C="+factory+"??("+factory+"=("+createNativeDashboard.toString()+")("+c.react+",{Button:"+c.button+"},"+panelConfig()+"));return "+c.react+".createElement(C,props)}";
}
// В той же фабрике sidebar находим hook, используемый штатной строкой чата,
// и штатный построитель пути с gizmoId. Не фиксируем идентификаторы модулей.
function workspaceRouteContract(source,c=nativeNavigation.navigationContract(source)){
  if(!c)return null;
  const owner=rspackModules(source).find(m=>m.end-1===c.end);
  if(!owner)return null;
  const body=source.slice(owner.start,owner.end),bindings=moduleRequireBindings(body,owner.params[2]);
  const hook=[...body.matchAll(new RegExp("\\{content:"+ID+",isActive:"+ID+"\\}="+ID+",("+ID+")=\\(0,("+ID+"\\."+ID+")\\)\\(\\),("+ID+")=\\(0,"+ID+"\\."+ID+"\\)\\(\\1\\);","g"))].filter(m=>{
    const nearby=body.slice(m.index,m.index+900);
    return nearby.includes("rowProps:{...")&&nearby.includes("navigate:"+m[3]+",isRouteActive:");
  });
  if(hook.length!==1||!bindings.has(hook[0][2].split(".")[0]))return null;
  const routes=new Set([...body.matchAll(new RegExp("\\(0,("+ID+"\\."+ID+")\\)\\("+ID+",\\{gizmoId:"+ID+"\\}\\)","g"))].map(m=>m[1]));
  if(routes.size!==1)return null;
  const [route]=routes;
  if(!bindings.has(route.split(".")[0]))return null;
  const creators=new Set([...body.matchAll(new RegExp("\\(0,("+ID+"\\.startNewConversation)\\)\\(","g"))].map(m=>m[1]).filter(x=>bindings.has(x.split(".")[0])));
  if(creators.size!==1)return null;
  return {navigate:hook[0][2],route,startNew:[...creators][0]};
}
function browserObserverSource(){
  const modules=["status-catalog.js","work-status.js","conversation-state.js","transfer-context.js","native-observer.js"].map(n=>
    JSON.stringify("./"+n)+":function(module,exports,require){\n"+fs.readFileSync(path.join(__dirname,n),"utf8")+"\n}").join(",");
  // Только чистые функции чтения и классификации; Node crypto/FS в renderer не попадают.
  return "(function(){const Buffer={byteLength:s=>new TextEncoder().encode(s).length},factories={"+modules+
    "},cache=new Map(),archive={record:("+record.toString()+"),visibleMessage:("+visibleMessage.toString()+")};function load(n){if(n==='../chatgpt-local-history/archive-model.js')return archive;if(cache.has(n))return cache.get(n).exports;const m={exports:{}};cache.set(n,m);factories[n](m,m.exports,load);return m.exports;}return load('./native-observer.js').createNativeObserver;})()";
}
function nativeSubmitContract(source){
  const matches=[...source.matchAll(new RegExp("("+ID+"):\\(function\\("+ID+","+ID+","+ID+"\\)\\{[^{}]{0,800}\\{\\},\\{submitChatGptFollowUp:async function","g"))].filter(m=>{
    const body=source.slice(m.index,m.index+2400);return body.includes("requireDispatchAcceptance")&&body.includes("onDispatchAccepted")&&body.includes(".submitChatGPTCompletion")&&body.includes("isSubmissionCurrent");
  });
  return matches.length===1?matches[0][1]:null;
}
function applyNavigation(source,{submitModule=null}={}){
  const marker="communityWorkspaceNavV1",panel=marker+"Page";
  return nativeNavigation.applyNavigation(source,marker,c=>{
    const route=workspaceRouteContract(source,c);if(!route)throw Error("Workspace: неоднозначный контракт навигации чата");
    const obs=nativeObservationContract(source,c);if(!obs)throw Error("Workspace: неоднозначный контракт состояния чата");
    // Od/Jv - текущий узел и mapping штатного MrGp (проверены по потребителям
    // scope.get в текущем upstream). Если они недоступны, наблюдатель не читает текст.
    const owner=rspackModules(source).find(m=>m.end-1===c.end);
    if(!owner)throw Error("Workspace: missing sidebar owner");
    const nativeSubmit=submitModule?"(scope,options)=>(0,"+owner.params[2]+"("+JSON.stringify(submitModule)+").submitChatGptFollowUp)(scope,options)":"null";
    const selectors="{account:"+obs.account+",user:"+obs.user+",serverId:"+obs.serverId+",projectId:"+obs.projectId+
      ",status:"+obs.status+",unread:"+obs.unread+",loaded:"+obs.loaded+",current:"+obs.module+".Od,mapping:"+obs.module+".Jv,error:"+obs.module+".gh,query:"+obs.query+",recent:"+obs.module+".mD,regular:"+obs.module+".RN,temporary:"+obs.module+".yq,steering:"+obs.module+".SL,draftInfo:"+obs.module+".fY,origin:"+obs.module+".uh,hidden:"+obs.module+".zz,noRemember:"+obs.module+".Ik,title:"+obs.module+".bu}";
    return nativePanel(c,panel)+
    ";function "+marker+"(){const navigate=(0,"+route.navigate+")(),scope="+obs.scope+",location=(0,"+obs.location+")(),routeRef="+c.react+".useRef(location.pathname),nativeCache="+c.react+".useMemo(()=>("+browserObserverSource()+")({scope,selectors:"+selectors+"}),[scope]),quickSender="+c.react+".useMemo(()=>("+createNativeQuickSend.toString()+")({scope,nativeCache,submit:"+nativeSubmit+"}),[scope,nativeCache]);"+c.react+".useEffect(()=>()=>nativeCache.close(),[nativeCache]);const [background,setBackground]="+c.react+".useState(null);"+c.react+".useEffect(()=>{if(!window.communityWorkspace)return;const b=("+startBackgroundObserver.toString()+")({scope,selectors:"+selectors+",nativeCache,bridge:window.communityWorkspace,pathname:()=>routeRef.current,findTransfer:("+findNativeTransfer.toString()+"),discoverChats:("+discoverNativeChats.toString()+")});setBackground(b);return()=>b.close()},[scope,nativeCache]);"+c.react+".useEffect(()=>{routeRef.current=location.pathname;background?.routeChanged()},[location.pathname,background]);return ("+nativeNavigation.renderNativeEntry.toString()+")("+c.react+","+c.dom+",{id:"+JSON.stringify("workspace")+",title:"+JSON.stringify("Рабочие потоки")+",subtitle:"+JSON.stringify("Локальные данные")+",icon:"+JSON.stringify("▦")+",available:()=>!!window.communityWorkspace,Button:"+c.button+",selectTarget:("+nativeNavigation.selectNativeTarget.toString()+"),appearance:("+nativeNavigation.readNativeAppearance.toString()+"),pageProps:{navigate,makeRoute:"+route.route+",nativeCache,background,startNewChat:(projectId,prompt,onDraft)=>(0,"+route.startNew+")(scope,{freshDraft:true,codexAppMode:'chat',chatGptProjectId:projectId,prefillPrompt:prompt,prefillPromptFormat:'plain',onFreshChatDraftCreated:onDraft}),quickSend:quickSender},Page:"+panel+"})}";
  });
}
function applySettings(source){
  const c=settingsContract(source);if(!c)throw Error("Workspace: General settings contract missing or ambiguous");
  const panel=SETTINGS+"Panel";
  const component=nativePanel(c,panel)+
    ";function "+SETTINGS+"(){return ("+renderSettings.toString()+")("+c.react+","+panel+","+c.button+")}";
  const render="(0,"+c.jsx+".jsx)("+SETTINGS+",{})";
  if(source.includes(SETTINGS)){if(count(source,component)!==1||count(source,render)!==1||!source.includes(render+","))throw Error("Workspace: partial settings patch");return source;}
  return source.slice(0,c.renderInsertAt)+render+","+source.slice(c.renderInsertAt,c.componentInsertAt)+component+source.slice(c.componentInsertAt);
}
function planPatches(appDir,webviewDir=appDir){
  const main=findMainProcessChunks(appDir);if(!main)throw Error("Workspace: missing main bundle");
  const m=one(main.chunks.map(n=>{const file=path.join(main.buildDir,n);return {file,source:fs.readFileSync(file,"utf8")};}).filter(x=>needles.every(n=>x.source.includes(n))),"main bundle");
  const preload=path.join(main.buildDir,"preload.js"),p={file:preload,source:fs.readFileSync(preload,"utf8")};
  const settings=one(listWebviewScriptAssets(webviewDir).map(n=>{const file=path.join(webviewDir,"webview","assets",n);return {file,source:fs.readFileSync(file,"utf8")};})
    .filter(x=>GENERAL_SETTINGS_NEEDLES.every(n=>x.source.includes(n))),"General settings asset");
  const submit=one(listWebviewScriptAssets(webviewDir).map(n=>{
    const file=path.join(webviewDir,"webview","assets",n),source=fs.readFileSync(file,"utf8");
    return source.includes("submitChatGptFollowUp:async function")?nativeSubmitContract(source):null;
  }).filter(Boolean),"native follow-up contract");
  const writes=[{...m,output:applyMain(m.source)},{...p,output:applyPreload(p.source)},{...settings,output:applySettings(settings.source)},{...nativeNavigation.navigationPlan(webviewDir,source=>applyNavigation(source,{submitModule:submit})),patchOptions:{submitModule:submit}}];
  const changed=writes.filter(x=>x.source!==x.output);
  if(changed.length&&changed.length!==writes.length)throw Error("Workspace: partial integration");
  for(const x of changed)if(!javascriptSourceParses(x.output))throw Error("Workspace: invalid patched JavaScript: "+path.basename(x.file));
  return writes;
}
function patchExtracted(dir){const changed=planPatches(dir).filter(x=>x.source!==x.output);for(const x of changed)fs.writeFileSync(x.file,x.output,"utf8");return {changed:changed.length>0};}
module.exports={workerSource,applyMain,applyPreload,applySettings,applyNavigation,workspaceRouteContract,nativeObservationContract,nativeSubmitContract,planPatches,descriptors:[{id:"workspace-dashboard",phase:"extracted-app:pre-webview",order:21020,ciPolicy:"opt-in",apply:patchExtracted}]};
