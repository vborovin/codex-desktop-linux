"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {applyMain,applyPreload,applySettings,workerSource}=require("./patch.js");
const main='function register(e){let{getContextForWebContents:c,getPrimaryWindow:d,isTrustedIpcEvent:a,requestDevRelaunch:b}=e;td.ipcMain.handle("existing",()=>{});}';
const preload='n.contextBridge.exposeInMainWorld("codexWindowType",f),n.contextBridge.exposeInMainWorld("electronBridge",M);';
test("main и preload патчатся только при единственном контракте, повтор не меняет исходник",()=>{
  for(const [apply,source] of [[applyMain,main],[applyPreload,preload]]){
    const output=apply(source);assert.notEqual(output,source);assert.equal(apply(output),output);
    assert.doesNotThrow(()=>new Function(output));assert.throws(()=>apply(source+source),/expected one/);
  }
  assert.throws(()=>applyMain("/*communityAutomationMainV1*/"),/partial/);
  assert.throws(()=>applyPreload("/*communityAutomationPreloadV1*/"),/partial/);
  assert.doesNotThrow(()=>new Function(workerSource()));
});
test("порядок после локальной истории не удаляет ее main и preload",()=>{
  const history=require("../chatgpt-local-history/patch.js");
  for(const [apply,previous,source,marker] of [[applyMain,history.applyMain,main,"communityLocalHistoryMainV11"],
    [applyPreload,history.applyPreload,preload,"communityLocalHistoryPreloadV11"]]){
    const before=previous(source),after=apply(before);
    assert.ok(after.includes(marker));assert.equal(apply(after),after);
    assert.doesNotThrow(()=>new Function(after));
  }
});

const general="var __webpack_modules__={123(e,t,a){var r=a(\"react\"),j=a(\"jsx\"),ph=a(\"platform\"),iu=a(\"intl\"),hook=a(\"hook\"),cfg=a(\"cfg\"),Row=a(\"row\"),B=a(\"button\"),S=a(\"section\"),I=a(\"text\"),St=a(\"stack\"),Pg=a(\"page\");function M(e){let{platform:p}=ph(),v=hook(cfg.macMenuBarEnabled);if(\"macOS\"!==p)return null;let k=iu(),d=k.formatMessage({id:\"settings.general.macMenuBar.ariaLabel\"}),c=v;return(0,j.jsx)(Row,{entry:cfg.macMenuBarEnabled,description:d,control:c})}function L(){let x=\"settings.openSourceLicenses.view\";return(0,j.jsx)(B,{color:\"secondary\",size:\"toolbar\",onClick:fn,children:x})}function G(){let [n,b]=(0,r.useState)(\"name\");return(0,j.jsxs)(S,{children:[(0,j.jsx)(S.Header,{title:(0,j.jsx)(I,{id:\"settings.general.groupTitle\"})}),(0,j.jsx)(S.Content,{children:(0,j.jsxs)(St,{children:[(0,j.jsx)(M,{appName:n})]})})]})}function P(){let route={slug:\"general-settings\"},ttl=\"settings.general.macMenuBar.description\";return(0,j.jsxs)(Pg,{title:ttl,children:[(0,j.jsx)(G,{})]})}}};";
test("General settings: общий контракт, совместимость с локальной историей и идемпотентность",()=>{
  const history=require("../chatgpt-local-history/patch.js");
  const own=applySettings(general);assert.notEqual(own,general);assert.equal(applySettings(own),own);
  const both=applySettings(history.applySettings(general));
  assert.ok(both.includes("communityLocalHistorySettingsV11"));
  assert.ok(both.includes("communityAutomationSettingsV1"));
  assert.equal(applySettings(both),both);assert.equal(history.applySettings(both),both);
  assert.doesNotThrow(()=>new Function(both));
  assert.throws(()=>applySettings(general.replace("slug:\"general-settings\"","slug:\"other\"")),/contract/);
});
