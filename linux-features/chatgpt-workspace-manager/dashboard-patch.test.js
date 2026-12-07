"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const w=require("./patch.js"),history=require("../chatgpt-local-history/patch.js"),automation=require("../chatgpt-automation/patch.js");
const fs=require("node:fs");
const main='function register(e){let{getContextForWebContents:c,getPrimaryWindow:d,isTrustedIpcEvent:a,requestDevRelaunch:b}=e;td.ipcMain.handle("existing",()=>{});}';
const preload='n.contextBridge.exposeInMainWorld("codexWindowType",f),n.contextBridge.exposeInMainWorld("electronBridge",M);';
const general='var __webpack_modules__={123(e,t,a){var r=a("react"),j=a("jsx"),ph=a("platform"),iu=a("intl"),hook=a("hook"),cfg=a("cfg"),Row=a("row"),B=a("button"),S=a("section"),I=a("text"),St=a("stack"),Pg=a("page");function M(e){let{platform:p}=ph(),v=hook(cfg.macMenuBarEnabled);if("macOS"!==p)return null;let k=iu(),d=k.formatMessage({id:"settings.general.macMenuBar.ariaLabel"}),c=v;return(0,j.jsx)(Row,{entry:cfg.macMenuBarEnabled,description:d,control:c})}function L(){let x="settings.openSourceLicenses.view";return(0,j.jsx)(B,{color:"secondary",size:"toolbar",onClick:fn,children:x})}function G(){let [n,b]=(0,r.useState)("name");return(0,j.jsxs)(S,{children:[(0,j.jsx)(S.Header,{title:(0,j.jsx)(I,{id:"settings.general.groupTitle"})}),(0,j.jsx)(S.Content,{children:(0,j.jsxs)(St,{children:[(0,j.jsx)(M,{appName:n})]})})]})}function P(){let route={slug:"general-settings"},ttl="settings.general.macMenuBar.description";return(0,j.jsxs)(Pg,{title:ttl,children:[(0,j.jsx)(G,{})]})}}};';
test("патчи main, preload и settings совместимы с историей и автоматизацией",()=>{
  for(const [name,source] of [["applyMain",main],["applyPreload",preload],["applySettings",general]]){
    const a=history[name](source),b=automation[name](a),c=w[name](b);
    assert.notEqual(c,b);assert.equal(w[name](c),c);assert.equal(history[name](c),c);assert.equal(automation[name](c),c);
    assert.doesNotThrow(()=>new Function(c));
  }
  assert.throws(()=>w.applyMain(main+main),/expected one/);assert.throws(()=>w.applyPreload(preload+preload),/expected one/);
  assert.throws(()=>w.applyMain("/*communityWorkspaceMainV1*/"),/partial/);
  assert.doesNotThrow(()=>new Function(w.workerSource()));
});

test("main: известный маркер сохраняет связь с регистрацией, чужой или поврежденный маркер отклоняется",()=>{
  const a=history.applyMain(main),b=automation.applyMain(a),c=w.applyMain(b);
  for(const [marker,channel] of [["communityLocalHistoryMainV11","community:local-history-v1"],
    ["communityAutomationMainV1","community:automation-v1"],["communityWorkspaceMainV1","community:workspace-v1"]]){
    assert.ok(c.includes("/*"+marker+"*/td.ipcMain.handle("+JSON.stringify(channel)+","));
  }
  assert.throws(()=>automation.applyMain(main.replace(";td.ipcMain",";/*unknown*/td.ipcMain")),/expected one/);
  const damaged=a.replace('/*communityLocalHistoryMainV11*/td.ipcMain.handle("community:local-history-v1",',
    '/*communityLocalHistoryMainV11*/td.ipcMain.handle("other",');
  assert.throws(()=>automation.applyMain(damaged),/Несогласованный маркер/);
  const hw=w.applyMain(a);assert.equal(w.applyMain(hw),hw);assert.equal(history.applyMain(hw),hw);
  assert.doesNotThrow(()=>new Function(hw));
});
test("штатный маршрут чата: однозначный hook и построитель пути с проектом",{skip:!process.env.COMMUNITY_NATIVE_SIDEBAR_FIXTURE},()=>{
  const source=fs.readFileSync(process.env.COMMUNITY_NATIVE_SIDEBAR_FIXTURE,"utf8");
  const c=w.workspaceRouteContract(source);assert.ok(c);
  const native=w.nativeObservationContract(source);assert.ok(native,"Контракт штатного состояния чатов");
  const dir=require("node:path").dirname(process.env.COMMUNITY_NATIVE_SIDEBAR_FIXTURE);
  const contracts=fs.readdirSync(dir).filter(n=>n.endsWith(".js")).map(n=>{
    const src=fs.readFileSync(require("node:path").join(dir,n),"utf8");return src.includes("submitChatGptFollowUp:async function")?{src,id:w.nativeSubmitContract(src)}:null;
  }).filter(x=>x?.id);
  assert.equal(contracts.length,1);assert.ok(contracts[0].id);
  assert.equal(w.nativeSubmitContract(contracts[0].src.replace("submitChatGptFollowUp:async function","unknown:async function")),null);
  const patched=w.applyNavigation(source,{submitModule:contracts[0].id});
  assert.ok(patched.includes(".submitChatGptFollowUp)(scope,options)"));
  assert.ok(patched.includes("quickSend:quickSender"));
  assert.ok(patched.includes("pageProps:{navigate,makeRoute:"+c.route+",nativeCache,background,startNewChat:"));
  assert.ok(patched.includes("(0,"+c.startNew+")(scope,{freshDraft:true,codexAppMode:\'chat\',chatGptProjectId:projectId,prefillPrompt:prompt"));
  assert.equal(w.workspaceRouteContract(source.replace(/\.startNewConversation\)\(/g,".unknownCreator)(")),null);
  assert.ok(patched.includes("status:"+native.status+",unread:"+native.unread));
  for(const p of [patched,history.applyNavigation(source)]){
    assert.ok(p.includes("location=(0,"+native.location+")()"));
    assert.ok(p.includes("pathname:()=>routeRef.current"));
    assert.ok(p.includes("routeChanged()"));
    const checked=require("node:child_process").spawnSync(process.execPath,["--input-type=module","--check"],{input:p,encoding:"utf8"});
    assert.equal(checked.status,0,checked.stderr);
  }
  assert.equal(w.nativeObservationContract(source.replace(/case"active-async-turn":case"active-tpp-turn":case"streaming":return\{type:"loading",unread:/g,'case"unknown":return{type:"loading",unread:')),null);
  assert.equal(w.applyNavigation(patched,{submitModule:contracts[0].id}),patched);
  assert.equal(w.workspaceRouteContract(source.replace(/navigate:[\w$]+,isRouteActive:/g,"broken:ignored,isRouteActive:")),null);
});
