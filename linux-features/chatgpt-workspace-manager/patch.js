"use strict";
const fs=require("node:fs"),path=require("node:path");
const {findMainProcessChunks,listWebviewScriptAssets}=require("../../scripts/patches/lib/assets.js");
const {javascriptSourceParses}=require("../../scripts/patches/lib/javascript-syntax.js");
const {GENERAL_SETTINGS_NEEDLES,settingsContract}=require("../../scripts/patches/lib/general-settings.js");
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
const shared=["../chatgpt-local-history/archive-model.js","../chatgpt-local-history/archive-store.js","status-catalog.js","work-status.js","conversation-state.js",
  "archive-reader.js","workspace-policy.js","continuation.js","workspace-events.js","auto-policy.js","workspace-model.js","workspace-store.js","workspace-import.js","dashboard-controller.js","dashboard-worker.js"];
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
  const code="/*"+MAIN+"*/"+electron+".ipcMain.handle("+JSON.stringify(CHANNEL)+","+bundle(["../chatgpt-local-history/archive-model.js","dashboard-worker.js","dashboard-service.js","dashboard-ui.js"],"dashboard-service.js")+
    ".createDashboardService({electron:"+electron+",trusted:"+trusted+",contextFor:"+context+",workerSource:"+JSON.stringify(workerSource())+"}).handle);";
  return source.slice(0,i)+code+source.slice(i);
}
function applyPreload(source){
  if(source.includes(PRELOAD)){if(count(source,PRELOAD)!==1||count(source,"'communityWorkspace'")!==1||count(source,JSON.stringify(CHANNEL))!==1)throw Error("Workspace: partial preload patch");return source;}
  const p=new RegExp("(?<electron>"+ID+")\\.contextBridge\\.exposeInMainWorld\\(\"codexWindowType\","+ID+"\\),\\k<electron>\\.contextBridge\\.exposeInMainWorld\\(\"electronBridge\","+ID+"\\)","g");
  const m=one([...source.matchAll(p)],"preload bridge"),e=m.groups.electron;
  const code="/*"+PRELOAD+"*/,"+e+".contextBridge.exposeInMainWorld('communityWorkspace',{open:()=>"+e+".ipcRenderer.invoke("+JSON.stringify(CHANNEL)+",'open')})";
  const i=m.index+m[0].length;return source.slice(0,i)+code+source.slice(i);
}
function renderSettings(React){
  const h=React.createElement,[busy,setBusy]=React.useState(false),[error,setError]=React.useState(null),locked=React.useRef(false);
  async function open(){if(locked.current)return;locked.current=true;setBusy(true);setError(null);
    try{const r=await window.communityWorkspace.open();if(!r?.ok&&r?.code!=="CANCELLED")setError(r?.code??"WORKSPACE_UNAVAILABLE");}
    catch{setError("WORKSPACE_UNAVAILABLE");}finally{locked.current=false;setBusy(false);}}
  return h("section",{style:{display:"grid",gap:8,padding:12}},h("strong",null,"Рабочие потоки"),
    h("p",null,"Дэшборд, папки, локальные статусы и импорт истории. Не изменяет облачные чаты."),
    h("button",{type:"button",disabled:busy||!window.communityWorkspace,onClick:()=>void open()},"Открыть диспетчер"),
    error&&h("p",{role:"alert"},error));
}
function applySettings(source){
  const c=settingsContract(source);if(!c)throw Error("Workspace: General settings contract missing or ambiguous");
  const component=";function "+SETTINGS+"(){return ("+renderSettings.toString()+")("+c.react+")}";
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
  const writes=[{...m,output:applyMain(m.source)},{...p,output:applyPreload(p.source)},{...settings,output:applySettings(settings.source)}];
  const changed=writes.filter(x=>x.source!==x.output);
  if(changed.length&&changed.length!==writes.length)throw Error("Workspace: partial integration");
  for(const x of changed)if(!javascriptSourceParses(x.output))throw Error("Workspace: invalid patched JavaScript: "+path.basename(x.file));
  return writes;
}
function patchExtracted(dir){const changed=planPatches(dir).filter(x=>x.source!==x.output);for(const x of changed)fs.writeFileSync(x.file,x.output,"utf8");return {changed:changed.length>0};}
module.exports={workerSource,applyMain,applyPreload,applySettings,planPatches,descriptors:[{id:"workspace-dashboard",phase:"extracted-app:pre-webview",order:21020,ciPolicy:"opt-in",apply:patchExtracted}]};
