"use strict";

const fs=require("node:fs"),path=require("node:path");
const {settingsContract,rspackModules}=require("../patches/lib/general-settings.js");
const {navigationContract}=require("../patches/lib/community-navigation.js");
const {listWebviewScriptAssets}=require("../patches/lib/assets.js");

function importedComponent(source,owner,reference){
  const [binding,...members]=reference.split(".");
  const body=source.slice(owner.start,owner.end);
  const esc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const matches=[...body.matchAll(new RegExp("[{};,]\\s*(?:var |let |const )?"+esc(binding)+"="+esc(owner.params[2])+"\\((?:\"([^\"]+)\"|(\\d+))\\)(?=[,;])","g"))];
  if(matches.length!==1)return null;
  return {moduleId:matches[0][1]??matches[0][2],members};
}

function inspect(webviewDir){
  const files=listWebviewScriptAssets(webviewDir).map(n=>({file:n,source:fs.readFileSync(path.join(webviewDir,"webview","assets",n),"utf8")}));
  const settings=files.filter(f=>f.source.includes("settings.general.macMenuBar.description")).map(f=>({...f,c:settingsContract(f.source)})).filter(f=>f.c);
  const nav=files.filter(f=>f.source.includes("sidebarElectron.chatHistoryNavigation")).map(f=>({...f,c:navigationContract(f.source)})).filter(f=>f.c);
  if(settings.length!==1||nav.length!==1)throw Error("Не найден однозначный контракт настроек и навигации");
  const s=settings[0],n=nav[0],sm=rspackModules(s.source).find(m=>m.end-1===s.c.componentInsertAt),
    nm=rspackModules(n.source).find(m=>m.end-1===n.c.end);
  const refs=Object.fromEntries(["button","row","section","stack"].map(name=>[name,importedComponent(s.source,sm,s.c[name])]));
  const button=refs.button;
  const sidebarButton=importedComponent(n.source,nm,n.c.button);
  if(!button||!sidebarButton||JSON.stringify(button)!==JSON.stringify(sidebarButton))
    throw Error("Штатные кнопки настроек и sidebar имеют разные контракты");
  const owners=button?files.flatMap(f=>{if(!f.source.includes(button.moduleId))return [];return rspackModules(f.source).filter(m=>m.id.replace(/^"|"$/g,"")===button.moduleId).map(m=>({file:f.file,size:m.end-m.start}));}):[];
  return {settings:s.file,navigation:n.file,settingsModule:sm.id,navigationModule:nm.id,refs,
    sidebarButton:{reference:n.c.button,...sidebarButton},owners,result:"PASS"};
}
if(require.main===module)console.log(JSON.stringify(inspect(path.resolve(process.argv[2])),null,2));
module.exports={inspect,importedComponent};
