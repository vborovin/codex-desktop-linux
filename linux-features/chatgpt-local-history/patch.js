"use strict";

const nativeNavigation = require("../../scripts/patches/lib/community-navigation.js");
const fs = require("node:fs");
const path = require("node:path");
const { findMatchingBrace, escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { findMainProcessChunks, listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { saveSelectedChat } = require("./manual-adapter.js");
const { nativeObservationContract } = require("./native-cache-contract.js");
const { startNativeArchiveObserver } = require("./native-archive-observer.js");
const { CHANNEL } = require("./ipc-adapter.js");
const { archiveWorkerMain } = require("./archive-worker.js");
const { renderHistorySettings } = require("./settings-ui.js");
const { CSS:viewerCSS,createMessageRenderer } = require("./viewer-ui.js");
const { createNativeViewer } = require("./native-viewer.js");
const { localExpressions } = require("./viewer-expressions.js");
const { localInteractive } = require("./viewer-interactive.js");
const { checklistRuntime } = require("./viewer-checklist.js");
const { safeSvgAttribute } = require("./viewer-visuals.js");
const { GENERAL_SETTINGS_NEEDLES, settingsContract } = require("../../scripts/patches/lib/general-settings.js");

const ID = "[A-Za-z_$][\\w$]*";
const MAIN = "communityLocalHistoryMainV11";
const PRELOAD = "communityLocalHistoryPreloadV11";
const SETTINGS = "communityLocalHistorySettingsV11";
const MENU = "communityLocalHistoryMenuV11";
const DEPENDENCIES = "communityLocalHistoryDependenciesV11";
const MENU_NEEDLES = ['id:"archive-chatgpt-conversation"', 'id:"locked-chat-action"', '"header-actions-separator"', 'chatgptConversations.sidebar.deleteMenuItem'];
const MAIN_NEEDLES = ["getContextForWebContents:", "isTrustedIpcEvent:", "requestDevRelaunch:", "captureRequestLifetime()", "getCachedAuthenticatedPrincipal()"];

function one(matches, label) {
  if (matches.length !== 1) throw Error("Local history: expected one " + label + ", found " + matches.length);
  return matches[0];
}

function count(source, text) { return source.split(text).length - 1; }

function moduleBundle(names, entry) {
  // Фиксированный исходный код, собираемый только из файлов модуля.
  const modules = names.map(name => JSON.stringify("./" + name) + ":function(module,exports,require){\n" +
    fs.readFileSync(path.join(__dirname, name), "utf8") + "\n}").join(",");
  return "(function(nativeRequire){const factories={" + modules + "},cache=new Map();" +
    "function load(name){if(!Object.hasOwn(factories,name))return nativeRequire(name);" +
    "if(cache.has(name))return cache.get(name).exports;const module={exports:{}};" +
    "cache.set(name,module);factories[name](module,module.exports,load);return module.exports;}" +
    "return load(" + JSON.stringify("./" + entry) + ");})(require)";
}

function workerSource() {
  return "const {parentPort,workerData}=require('node:worker_threads');const {ArchiveStore}=" +
    moduleBundle(["archive-model.js", "archive-store.js"], "archive-store.js") + ";const viewer=" +
    moduleBundle(["archive-model.js", "viewer-expressions.js", "viewer-visuals.js", "viewer-interactive.js", "viewer-checklist.js", "viewer-model.js"], "viewer-model.js") + ";(" +
    archiveWorkerMain.toString() + ")({parentPort,workerData,ArchiveStore,viewer,nativeArchive:"+
    moduleBundle(["archive-model.js","eligibility.js","native-archive-append.js"],"native-archive-append.js")+"});";
}
function runtimeSource() {
  return moduleBundle(["archive-model.js", "archive-store.js", "sync-engine.js", "cloud-adapter.js",
    "archive-worker.js", "bulk-service.js", "embedded-host.js", "viewer-service.js", "eligibility.js", "native-archive-append.js", "ipc-adapter.js"], "ipc-adapter.js");
}

function applyMain(source) {
  const pattern = new RegExp(
    "getContextForWebContents:(?<context>" + ID + "),getPrimaryWindow:" + ID +
    ",[\\s\\S]{0,900}?isTrustedIpcEvent:(?<trusted>" + ID + "),requestDevRelaunch:" + ID +
    "\\}=" + ID + ";(?<electron>" + ID + ")\\.ipcMain\\.handle\\(", "g");
  if (source.includes(MAIN)) {
    if (count(source, MAIN) !== 1 || count(source, JSON.stringify(CHANNEL)) !== 2 ||
        !source.includes("createHistoryService({electron:")) throw Error("Local history: partial main patch");
    return source;
  }
  if (/communityLocalHistoryMainV(?:[1-9]|10)\b/.test(source)) throw Error("Local history: stale main patch");
  const match = one([...source.matchAll(pattern)], "trusted IPC owner");
  const { context, trusted, electron } = match.groups;
  const anchor = electron + ".ipcMain.handle(";
  const index = match.index + match[0].length - anchor.length;
  const code = "/*" + MAIN + "*/" + electron + ".ipcMain.handle(" + JSON.stringify(CHANNEL) + "," +
    runtimeSource() + ".createHistoryService({electron:" + electron + ",trusted:" + trusted + ",contextFor:" + context + ",workerSource:" + JSON.stringify(workerSource()) + "}).handle);";
  return source.slice(0, index) + code + source.slice(index);
}

function applyPreload(source) {
  if (source.includes(PRELOAD)) {
    if (count(source, PRELOAD) !== 1 || count(source, "'communityLocalHistory'") !== 1 ||
        count(source, JSON.stringify(CHANNEL)) !== 19) throw Error("Local history: partial preload patch");
    return source;
  }
  const pattern = new RegExp("(?<electron>" + ID + ")\\.contextBridge\\.exposeInMainWorld\\(\"codexWindowType\"," + ID +
    "\\),\\k<electron>\\.contextBridge\\.exposeInMainWorld\\(\"electronBridge\"," + ID + "\\)", "g");
  if (/communityLocalHistoryPreloadV(?:[1-9]|10)\b/.test(source)) throw Error("Local history: stale preload patch");
  const match = one([...source.matchAll(pattern)], "preload bridge");
  const e = match.groups.electron;
  const channel = JSON.stringify(CHANNEL);
  const added = "/*" + PRELOAD + "*/," + e + ".contextBridge.exposeInMainWorld('communityLocalHistory',{" +
    "begin:value=>" + e + ".ipcRenderer.invoke(" + channel + ",'begin',{" +
    "accountId:value?.accountId,userId:value?.userId,conversationId:value?.conversationId,projectId:value?.projectId})," +
    "commit:(ticket,json)=>typeof ticket==='string'&&typeof json==='string'&&json.length<=67108864?" +
    e + ".ipcRenderer.invoke(" + channel + ",'commit',{ticket,json}):Promise.resolve({ok:false,code:'PAYLOAD_LIMIT'})," +
    "cancel:ticket=>" + e + ".ipcRenderer.invoke(" + channel + ",'cancel',ticket)," +
    "autoTargets:value=>"+e+".ipcRenderer.invoke("+channel+",'autoTargets',value),"+
    "autoBaseline:value=>"+e+".ipcRenderer.invoke("+channel+",'autoBaseline',value),"+
    "autoAppend:(value,json)=>typeof json==='string'&&json.length<=67108864?"+e+".ipcRenderer.invoke("+channel+",'autoAppend',{...value,json}):Promise.resolve({ok:false,code:'PAYLOAD_LIMIT'}),"+
    ["syncStatus", "syncStart", "syncMissing", "syncRestore", "syncPause", "syncResume", "syncResumeAll", "syncDefer", "syncCancel", "openViewer"].map(name =>
      name + ":()=>" + e + ".ipcRenderer.invoke(" + channel + "," + JSON.stringify(name) + ")").join(",") +
    ",viewerInvoke:(token,action,params)=>"+e+".ipcRenderer.invoke("+channel+",'viewerInvoke',{token,action,params}),"+
    "viewerStatus:token=>"+e+".ipcRenderer.invoke("+channel+",'viewerStatus',{token}),"+
    "closeViewer:token=>"+e+".ipcRenderer.invoke("+channel+",'closeViewer',{token}),"+
    "onViewerRevoked:fn=>{const listener=(_event,token)=>{if(typeof token==='string'&&token.length===36)fn(token)};"+
    e+".ipcRenderer.on('community:local-history-v1:revoked',listener);return ()=>"+e+".ipcRenderer.removeListener('community:local-history-v1:revoked',listener)}"+
    "})";
  const index = match.index + match[0].length;
  return source.slice(0, index) + added + source.slice(index);
}

// Находим фабрику, владеющую функцией меню, по ее структурному заголовку.
function factoryAt(source, index) {
  const pattern = new RegExp("(?:[,{])(?:[A-Za-z0-9_$]+|\"[^\"]+\")(?::\\(function\\((" + ID + "),(" + ID + "),(" + ID +
    ")\\)|\\((" + ID + "),(" + ID + "),(" + ID + ")\\))\\{", "g");
  let owner = null;
  for (const match of source.matchAll(pattern)) {
    if (match.index >= index) break;
    owner = match;
  }
  if (!owner) throw Error("Local history: no menu factory");
  const open = owner.index + owner[0].length - 1;
  const end = findMatchingBrace(source, open);
  if (end < index) throw Error("Local history: menu outside factory");
  return { require: owner[3] ?? owner[6], start: open + 1, end };
}

function discoverRequest(source) {
  const pattern = new RegExp(
    "var (?<alias>" + ID + ")=(?<require>" + ID + ")\\(\"(?<module>[^\"]+)\"\\);" +
    "\\k<require>\\.d\\(" + ID + ",\\{\\},\\{" + ID + ":function\\(" + ID +
    ",\\{query:" + ID + ",\\.\\.\\." + ID + "\\}=\\{\\}\\)\\{return \\k<alias>\\.Request\\.safeGet\\(\"/conversation/\\{conversation_id\\}\"", "g");
  return [...source.matchAll(pattern)].map(match => match.groups.module);
}

function discoverIdentity(source) {
  const pattern = new RegExp("(?:[,{])(?<module>[A-Za-z0-9_$]+)(?::\\(function\\(" + ID + "," + ID + "," + ID +
    "\\)|\\(" + ID + "," + ID + "," + ID + "\\))\\{"+ID+"\\.d\\("+ID+",\\{[^}]{0,1800}chatGptAuthenticatedAccountId\\$:[^}]{0,1800}chatGptAuthenticatedUserId\\$:[^}]{0,1800}\\}", "g");
  return [...source.matchAll(pattern)].map(match => match.groups.module);
}

function menuContract(source) {
  const pattern = new RegExp("function " + ID + "\\((?<scope>" + ID + "),(?<props>" + ID +
    ")\\)\\{let " + ID + "," + ID + "=null==\\k<props>\\.projectId\\?void 0:\\k<scope>\\.query\\.getData\\([^;]{0,300}?\\)," +
    "(?<locked>" + ID + ")=\\(0," + ID + "\\." + ID + "\\)\\(\\k<props>\\.conversation\\?\\.context_scopes,\\{projectType:[^;]{0,400}?lockedProjectId:[^;]{0,180}?\\}\\)", "g");
  const match = one([...source.matchAll(pattern)], "conversation menu owner");
  const { scope, props, locked } = match.groups;
  const open = source.indexOf("{", match.index);
  const end = findMatchingBrace(source, open);
  if (end < open) throw Error("Local history: invalid menu body");
  const body = source.slice(open + 1, end);
  if (!MENU_NEEDLES.every(needle => body.includes(needle))) throw Error("Local history: menu contract drift");
  const p = escapeRegExp(props);
  const health = one([...body.matchAll(new RegExp(
    "(?<health>" + ID + ")=\"header\"===" + p + "\\.surface\\?" + ID + "\\?\\.context_scopes\\?\\.includes\\(\"HEALTH\"\\)===!0:\\(0," +
    ID + "\\." + ID + "\\)\\(" + p + "\\.conversation\\?\\.context_scopes_v2\\)", "g"))], "restricted chat guard").groups.health;
  const intl = one([...body.matchAll(new RegExp("message:\\(0,(?<intl>" + ID + ")\\.zR\\)\\(\\{id:\"chatgptConversations\\.sidebar\\.deleteMenuItem\"", "g"))],
    "menu localization").groups.intl;
  const ret = one([...body.matchAll(new RegExp("return (?<items>" + ID + ")\\.map\\((" + ID + ")=>\\(0," + ID +
    "\\.dk\\)\\(" + escapeRegExp(scope) + ",\\2\\)\\)$", "g"))], "menu result");
  const factory = factoryAt(source, match.index);
  if (end > factory.end) throw Error("Local history: menu exceeds module");
  return { ...match.groups, health, intl, items: ret.groups.items, require: factory.require,
    insert: open + 1 + ret.index, factoryEnd: factory.end };
}

function applyMenu(source, modules) {
  if (source.includes(MENU)) {
    if (count(source, MENU) !== 1 || count(source, DEPENDENCIES) !== 2 || count(source, '"community-save-local-chat"') !== 1) throw Error("Local history: partial menu patch");
    return source;
  }
  if (source.includes("communityLocalHistoryMenuV1") || source.includes("communityLocalHistoryMenuV2") || source.includes("communityLocalHistoryMenuV3") || source.includes("communityLocalHistoryMenuV4") || source.includes("communityLocalHistoryMenuV5") || source.includes("communityLocalHistoryMenuV6") || source.includes("communityLocalHistoryMenuV7") || source.includes("communityLocalHistoryMenuV8") || source.includes("communityLocalHistoryMenuV9") || source.includes("communityLocalHistoryMenuV10") || source.includes(DEPENDENCIES)) throw Error("Local history: stale menu patch");
  const c = menuContract(source);
  const { scope, props, locked, health, intl, items, require: req } = c;
  const notice = "(ok,code,stage)=>{const label=stage||'RESULT';console.info('[local-history-v11]',ok?'OK':'ERROR',label,code);window.alert('[v11 '+label+'] '+(ok?'Локальная история: ':'Не удалось сохранить чат: ')+({" +
    "SAVED:'чат сохранен',UNCHANGED:'чат уже актуален',DERIVED_PENDING:'JSON сохранен, индекс требует восстановления'," +
    "ACCOUNT_CHANGED:'сменился аккаунт',STREAMING_OR_UNKNOWN:'в дереве истории остались признаки генерации'," +
    "STREAMING_ACTIVE:'сервер подтверждает активную генерацию',STREAM_STATUS_UNKNOWN:'сервер не подтвердил завершение генерации'," +
    "INELIGIBLE_CHAT:'этот чат не поддерживается',ARCHIVE_BUSY:'другая операция уже выполняется'," +
    "HISTORY_INVALID_RESPONSE:'неожиданный формат ответа истории',HISTORY_ID_MISSING:'ответ не содержит ID беседы'," +
    "HISTORY_ID_MISMATCH:'ID полученной беседы не совпадает с выбранным',HISTORY_MAPPING_MISSING:'ответ не содержит дерево сообщений'," +
    "PARTIAL_HISTORY:'получена неполная история',INELIGIBLE_TEMPORARY:'временная беседа или история отключена'," +
    "INELIGIBLE_READ_ONLY:'сервер пометил беседу как доступную только для чтения',INELIGIBLE_ORIGIN:'неподдерживаемый тип беседы'," +
    "INELIGIBLE_CONTEXT:'ограниченный контекст беседы',INELIGIBLE_OWNER:'беседа принадлежит другому пользователю'," +
    "PROJECT_MISMATCH:'проект полученной беседы не совпадает с выбранным'," +
    "PAYLOAD_LIMIT:'чат превышает ограничение размера'}[code]??code)+(!ok?' ('+code+')':''))}";
  const code = "/*" + MENU + "*/if(!" + locked + "&&!" + health + "&&" + props + ".surface==='sidebar'&&" +
    props + ".conversation?.id===" + props + ".conversationId&&typeof " + props + ".conversationId==='string'&&" +
    "typeof window.communityLocalHistory?.begin==='function')" + items + ".push({id:\"community-save-local-chat\"," +
    "message:(0," + intl + ".zR)({id:'community.localHistory.saveChat.v11',defaultMessage:'Сохранить чат локально [v11]'})," +
    "onSelect:()=>{const notify=" + notice + ";try{void (" + saveSelectedChat.toString() + ")({" +
    "scope:" + scope + ",..." + DEPENDENCIES + "(),selection:" + props +
    ",bridge:window.communityLocalHistory,notify}).catch(()=>notify(false,'SAVE_FAILED','RENDERER_TASK'))}catch{notify(false,'SAVE_FAILED','DEPENDENCY_LOAD')}}});";
  // Загрузчик фабрики может быть затенен локальной переменной меню (в том числе n).
  // Функция объявляется в лексическом окружении самой фабрики, а не функции меню.
  const dependencies = ";function " + DEPENDENCIES + "(){return {auth:" + req +
    "(" + JSON.stringify(modules.identity) + "),request:" + req + "(" + JSON.stringify(modules.request) + ").Request}}";
  return source.slice(0, c.insert) + code + source.slice(c.insert, c.factoryEnd) +
    dependencies + source.slice(c.factoryEnd);
}

// CSS применяется только к архивным сообщениям, не к React-каталогу.
function panelConfig(){
  const css=viewerCSS.replace(":root",":host").replace(/\bCanvasText\b/g,"currentColor").replace(/\bCanvas\b/g,"var(--community-content-bg,var(--color-surface))")+
    ":host{display:block;color-scheme:inherit;font:inherit;line-height:inherit;--line:var(--color-border,rgba(127,127,127,.2));--muted:var(--color-text-secondary,GrayText);--surface:var(--community-code-bg,var(--color-surface-elevated))}"+
    "article,article.user,article.assistant{margin:0;padding:0;max-width:none;background:transparent;border-radius:0;color:inherit}article p:first-child{margin-top:0}article p:last-child{margin-bottom:0}article header{display:flex}pre{white-space:pre;max-width:100%;border:0;border-radius:16px;padding:16px;background:var(--surface)}article h2,article h3,article h4{font-weight:600}article p{margin:0.65em 0;line-height:inherit}article.user p{margin:0}";
  return "{messageCss:"+JSON.stringify(css)+
    ",bridge:()=>{const b=window.communityLocalHistory;return b&&{open:b.openViewer,invoke:b.viewerInvoke,status:b.viewerStatus,close:b.closeViewer,onRevoked:b.onViewerRevoked}}"+
    ",renderMessages:("+createMessageRenderer.toString()+")(("+localInteractive.toString()+")(("+localExpressions.toString()+")(),("+safeSvgAttribute.toString()+")),("+checklistRuntime.toString()+")())}";
}
function nativePanel(c,panel){
  const factory=panel+"Factory";
  return ";var "+factory+";function "+panel+"(props){const C="+factory+"??("+factory+"=("+createNativeViewer.toString()+")("+c.react+",{Button:"+c.button+"},"+panelConfig()+"));return "+c.react+".createElement(C,props)}";
}
function applyNavigation(source){
  const marker="communityHistoryNavV1",panel=marker+"Page";
  return nativeNavigation.applyNavigation(source,marker,c=>{
    const obs=nativeObservationContract(source,c);if(!obs)throw Error("Local history: неоднозначный контракт кеша чатов");
    const selectors="{account:"+obs.account+",user:"+obs.user+",serverId:"+obs.serverId+",projectId:"+obs.projectId+
      ",status:"+obs.status+",loaded:"+obs.loaded+",current:"+obs.module+".Od,mapping:"+obs.module+".Jv,query:"+obs.query+
      ",recent:"+obs.module+".mD,regular:"+obs.module+".RN,temporary:"+obs.module+".yq,draftInfo:"+obs.module+".fY,origin:"+obs.module+".uh,hidden:"+obs.module+".zz,noRemember:"+obs.module+".Ik,title:"+obs.module+".bu}";
    return nativePanel(c,panel)+
    ";function "+marker+"(){const scope="+obs.scope+",location=(0,"+obs.location+")(),routeRef="+c.react+".useRef(location.pathname),observerRef="+c.react+".useRef(null);"+c.react+".useEffect(()=>{if(!window.communityLocalHistory)return;const observer=("+startNativeArchiveObserver.toString()+")({scope,selectors:"+selectors+",bridge:window.communityLocalHistory,pathname:()=>routeRef.current});observerRef.current=observer;return()=>{observerRef.current=null;observer.close()}},[scope]);"+c.react+".useEffect(()=>{routeRef.current=location.pathname;observerRef.current?.routeChanged()},[location.pathname]);return ("+nativeNavigation.renderNativeEntry.toString()+")("+c.react+","+c.dom+",{id:"+JSON.stringify("history")+",title:"+JSON.stringify("Локальная история")+",subtitle:"+JSON.stringify("Только чтение - локальные данные")+",icon:"+JSON.stringify("▤")+",available:()=>!!window.communityLocalHistory,Button:"+c.button+",selectTarget:("+nativeNavigation.selectNativeTarget.toString()+"),appearance:("+nativeNavigation.readNativeAppearance.toString()+"),Page:"+panel+"})}";});
}
function applySettings(source) {
  if (/communityLocalHistorySettingsV(?:[1-9]|10)\b/.test(source)) throw Error("Local history: stale settings patch");
  const c = settingsContract(source);
  if (!c) throw Error("Local history: General settings contract missing or ambiguous");
  const panel=SETTINGS+"Panel";
  const component=nativePanel(c,panel)+
    ";function "+SETTINGS+"(){return ("+renderHistorySettings.toString()+
    ")({React:"+c.react+",Section:"+c.section+",Stack:"+c.stack+",Button:"+c.button+",Panel:"+panel+"})}";
  const render = "(0," + c.jsx + ".jsx)(" + SETTINGS + ",{})";
  if (source.includes(SETTINGS)) {
    if (count(source, component) !== 1 || count(source, render) !== 1 ||
        !source.includes(render + ",")) throw Error("Local history: partial settings patch");
    return source;
  }
  return source.slice(0, c.renderInsertAt) + render + "," + source.slice(c.renderInsertAt, c.componentInsertAt) +
    component + source.slice(c.componentInsertAt);
}

function planPatches(appDir, webviewDir = appDir) {
  const main = findMainProcessChunks(appDir);
  if (!main) throw Error("Local history: missing main bundle");
  const mainCandidates = main.chunks.map(name => {
    const file = path.join(main.buildDir, name);
    return { file, source: fs.readFileSync(file, "utf8") };
  }).filter(({ source }) => MAIN_NEEDLES.every(needle => source.includes(needle)));
  const mainFile = one(mainCandidates, "main bundle");
  const preloadFile = path.join(main.buildDir, "preload.js");
  const preload = fs.readFileSync(preloadFile, "utf8");
  const menus = [];
  const settings = [];
  const identities = new Set();
  const requests = new Set();
  const cloudRoutes = new Set();
  const requiredRoutes = ["/conversations", "/gizmos/snorlax/sidebar", "/gizmos/{gizmo_id}/conversations", "/conversation/{conversation_id}/stream_status"];
  const assets = path.join(webviewDir, "webview", "assets");
  for (const name of listWebviewScriptAssets(webviewDir)) {
    const file = path.join(assets, name);
    const source = fs.readFileSync(file, "utf8");
    if (MENU_NEEDLES.every(needle => source.includes(needle))) menus.push({ file, source });
    if (GENERAL_SETTINGS_NEEDLES.every(needle => source.includes(needle))) settings.push({ file, source });
    if (source.includes("chatGptAuthenticatedAccountId$:") && source.includes("chatGptAuthenticatedUserId$:")) {
      for (const id of discoverIdentity(source)) identities.add(id);
    }
    for (const route of requiredRoutes) if (source.includes("Request.safeGet(" + JSON.stringify(route))) cloudRoutes.add(route);
    if (source.includes('Request.safeGet("/conversation/{conversation_id}"')) {
      for (const id of discoverRequest(source)) requests.add(id);
    }
  }
  if (!menus.length) throw Error("Local history: no conversation menus");
  if (cloudRoutes.size !== requiredRoutes.length) throw Error("Local history: cloud route contract drift");
  const settingsFile = one(settings, "General settings asset");
  if (menus.some(menu => menu.file === settingsFile.file)) throw Error("Local history: overlapping assets");
  if (!["async fetchAuthenticatedResponse(", "getLocalAppServerClient()", "registerInternalAuthenticatedPrincipalChangeHandler", "registerInternalConnectionStateHandler"].every(needle => mainFile.source.includes(needle))) throw Error("Local history: cloud adapter contract drift");
  const modules = { identity: one([...identities], "identity module"), request: one([...requests], "request module") };
  const writes = [
    { ...mainFile, output: applyMain(mainFile.source) },
    { file: preloadFile, source: preload, output: applyPreload(preload) },
    ...menus.map(menu => ({ ...menu, output: applyMenu(menu.source, modules) })),
    { ...settingsFile, output: applySettings(settingsFile.source) },
    nativeNavigation.navigationPlan(webviewDir,applyNavigation),
  ];
  const changed = writes.filter(item => item.source !== item.output);
  if (changed.length && changed.length !== writes.length) throw Error("Local history: partial integration");
  for (const item of changed) {
    if (!javascriptSourceParses(item.output)) throw Error("Local history: invalid patched JavaScript: " + path.basename(item.file));
  }
  return writes;
}

function patchExtracted(extractedDir) {
  const writes = planPatches(extractedDir);
  const changed = writes.filter(item => item.source !== item.output);
  for (const item of changed) fs.writeFileSync(item.file, item.output, "utf8");
  return { changed: changed.length > 0 };
}

module.exports = {
  applyMain, applyPreload, applyMenu, applySettings, applyNavigation, workerSource, planPatches, discoverIdentity, discoverRequest,
  descriptors: [{ id: "local-history-manual-save", phase: "extracted-app:pre-webview", order: 21000,
    ciPolicy: "opt-in", apply: patchExtracted }],
};
