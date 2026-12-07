"use strict";
const nativeNavigation = require("../../scripts/patches/lib/community-navigation.js");
const fs=require("node:fs"),path=require("node:path");
const {findMainProcessChunks,listWebviewScriptAssets}=require("../../scripts/patches/lib/assets.js");
const {javascriptSourceParses}=require("../../scripts/patches/lib/javascript-syntax.js");
const {GENERAL_SETTINGS_NEEDLES,settingsContract}=require("../../scripts/patches/lib/general-settings.js");
const {CHANNEL}=require("./integration-main.js");
const ID="[A-Za-z_$][\\w$]*";
const MAIN="communityAutomationMainV1",PRELOAD="communityAutomationPreloadV1",SETTINGS="communityAutomationSettingsV1";
const needles=["getContextForWebContents:","isTrustedIpcEvent:","requestDevRelaunch:","captureRequestLifetime()","getCachedAuthenticatedPrincipal()",
  "getLocalAppServerClient()","registerInternalAuthenticatedPrincipalChangeHandler","registerInternalConnectionStateHandler"];
function one(a,label){if(a.length!==1)throw Error("Automation: expected one "+label+", found "+a.length);return a[0];}
function count(s,v){return s.split(v).length-1;}
function bundle(names,entry,native="require"){
  const modules=names.map(n=>JSON.stringify("./"+n)+":function(module,exports,require){\n"+fs.readFileSync(path.join(__dirname,n),"utf8")+"\n}").join(",");
  return "(function(nativeRequire){const factories={"+modules+"},cache=new Map();function load(name){if(!Object.hasOwn(factories,name))return nativeRequire(name);if(cache.has(name))return cache.get(name).exports;const m={exports:{}};cache.set(name,m);factories[name](m,m.exports,load);return m.exports;}return load("+JSON.stringify("./"+entry)+");})("+native+")";
}
function workerSource(){
  return "const {parentPort,workerData}=require('node:worker_threads');"+bundle(["service-worker.js","automation-service.js","archive.js","store-lock.js","jobs.js","event-bus.js","event-sources.js","workflow-model.js","workflow-runtime.js","calendar.js","jobs-api.js","workflow-api.js","owner-console.js","protocol.js","server.js"],"service-worker.js")+".workerMain({parentPort,workerData});";
}
function applyMain(source){
  if(source.includes(MAIN)){if(count(source,MAIN)!==1||count(source,JSON.stringify(CHANNEL))!==2||!source.includes(".createAutomationIntegration("))throw Error("Automation: partial main patch");return source;}
  const p=new RegExp("getContextForWebContents:(?<context>"+ID+"),getPrimaryWindow:"+ID+",[\\s\\S]{0,900}?isTrustedIpcEvent:(?<trusted>"+ID+"),requestDevRelaunch:"+ID+"\\}="+ID+";(?<previous>/\\*(?:communityLocalHistoryMainV11)\\*/)?(?<electron>"+ID+")\\.ipcMain\\.handle\\(","g");
  const m=one([...source.matchAll(p)],"trusted IPC owner"),{context,trusted,electron}=m.groups;
  const i=m.index+m[0].length-(electron+".ipcMain.handle(").length-(m.groups.previous?.length??0);
  // Сохраняем маркер предыдущей feature вместе с ее регистрацией.
  if(m.groups.previous){
    const channel=m.groups.previous==="/*communityLocalHistoryMainV11*/"?"community:local-history-v1":"community:automation-v1";
    if(!source.startsWith(m.groups.previous+electron+".ipcMain.handle("+JSON.stringify(channel)+",",i))
      throw Error("Несогласованный маркер предыдущего main-патча");
  }
  const code="/*"+MAIN+"*/"+electron+".ipcMain.handle("+JSON.stringify(CHANNEL)+","+bundle(["integration-main.js","protocol.js"],"integration-main.js")+
    ".createAutomationIntegration({electron:"+electron+",trusted:"+trusted+",contextFor:"+context+",workerSource:"+JSON.stringify(workerSource())+"}).handle);";
  return source.slice(0,i)+code+source.slice(i);
}
function applyPreload(source){
  if(source.includes(PRELOAD)){if(count(source,PRELOAD)!==1||count(source,"'communityAutomation'")!==1||count(source,JSON.stringify(CHANNEL))!==4)throw Error("Automation: partial preload patch");return source;}
  const p = new RegExp("(?<electron>" + ID + ")\\.contextBridge\\.exposeInMainWorld\\(\"codexWindowType\"," + ID +
    "\\),\\k<electron>\\.contextBridge\\.exposeInMainWorld\\(\"electronBridge\"," + ID + "\\)", "g");
  const m=one([...source.matchAll(p)],"preload bridge"),e=m.groups.electron,c=JSON.stringify(CHANNEL);
  const added="/*"+PRELOAD+"*/,"+e+".contextBridge.exposeInMainWorld('communityAutomation',{status:()=>"+e+".ipcRenderer.invoke("+c+",'status'),"+
    "start:value=>"+e+".ipcRenderer.invoke("+c+",'start',{profile:value?.profile}),close:sessionKey=>"+e+".ipcRenderer.invoke("+c+",'close',{sessionKey}),"+
    "invoke:(sessionKey,action,params)=>"+e+".ipcRenderer.invoke("+c+",'invoke',{sessionKey,action,params})})";
  const i=m.index+m[0].length;return source.slice(0,i)+added+source.slice(i);
}
function applyNavigation(source){
  const marker="communityAutomationNavV1",panel=marker+"Page",factory=marker+"Factory";
  return nativeNavigation.applyNavigation(source,marker,c=>";var "+factory+";function "+panel+"(props){const C="+factory+"??("+factory+"="+
    bundle(["editor-model.js","automation-ui.js","integration-settings.js"],"integration-settings.js","(name=>{throw Error('Unavailable module')})")+
    ".createAutomationSettings("+c.react+",{Button:"+c.button+"}));return "+c.react+".createElement('section',{style:{display:'flex',flexDirection:'column',height:'100%',minWidth:0,minHeight:0,overflow:'auto',WebkitAppRegion:'no-drag'}},"+c.react+".createElement(C,{inline:true}))}"+
    ";function "+marker+"(){return ("+nativeNavigation.renderNativeEntry.toString()+")("+c.react+","+c.dom+",{id:'automation',title:'Автоматизация',icon:'◷',available:()=>!!window.communityAutomation,Button:"+c.button+",selectTarget:("+nativeNavigation.selectNativeTarget.toString()+"),appearance:("+nativeNavigation.readNativeAppearance.toString()+"),Page:"+panel+"})}");
}
function applySettings(source){
  const c=settingsContract(source);if(!c)throw Error("Automation: General settings contract missing or ambiguous");
  const init=SETTINGS+"Factory";
  const component=";var "+init+";function "+SETTINGS+"(){const C="+init+"??("+init+"="+
    bundle(["editor-model.js","automation-ui.js","integration-settings.js"],"integration-settings.js","(name=>{throw Error('Unavailable module')})")+
    ".createAutomationSettings("+c.react+",{Button:"+c.button+"}));return "+c.react+".createElement(C)}";
  const render="(0,"+c.jsx+".jsx)("+SETTINGS+",{})";
  if(source.includes(SETTINGS)){if(count(source,component)!==1||count(source,render)!==1||!source.includes(render+","))throw Error("Automation: partial settings patch");return source;}
  return source.slice(0,c.renderInsertAt)+render+","+source.slice(c.renderInsertAt,c.componentInsertAt)+component+source.slice(c.componentInsertAt);
}
function planPatches(appDir,webviewDir=appDir){
  const main=findMainProcessChunks(appDir);if(!main)throw Error("Automation: missing main bundle");
  const files=main.chunks.map(n=>{const file=path.join(main.buildDir,n);return {file,source:fs.readFileSync(file,"utf8")};});
  const m=one(files.filter(x=>needles.every(n=>x.source.includes(n))),"main bundle");
  const preload=path.join(main.buildDir,"preload.js"),p={file:preload,source:fs.readFileSync(preload,"utf8")};
  const settings=one(listWebviewScriptAssets(webviewDir).map(n=>{const file=path.join(webviewDir,"webview","assets",n);return {file,source:fs.readFileSync(file,"utf8")};})
    .filter(x=>GENERAL_SETTINGS_NEEDLES.every(n=>x.source.includes(n))),"General settings asset");
  const writes=[{...m,output:applyMain(m.source)},{...p,output:applyPreload(p.source)},{...settings,output:applySettings(settings.source)},nativeNavigation.navigationPlan(webviewDir,applyNavigation)];
  const changed=writes.filter(x=>x.source!==x.output);
  if(changed.length&&changed.length!==writes.length)throw Error("Automation: partial integration");
  for(const x of changed)if(!javascriptSourceParses(x.output))throw Error("Automation: invalid patched JavaScript: "+path.basename(x.file));
  return writes;
}
function patchExtracted(dir){const changed=planPatches(dir).filter(x=>x.source!==x.output);for(const x of changed)fs.writeFileSync(x.file,x.output,"utf8");return {changed:changed.length>0};}
module.exports={workerSource,applyMain,applyPreload,applySettings,applyNavigation,planPatches,descriptors:[{id:"automation-center",phase:"extracted-app:pre-webview",order:21010,ciPolicy:"opt-in",apply:patchExtracted}]};
