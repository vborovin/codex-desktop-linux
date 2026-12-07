"use strict";

const { BridgeError, createDispatcher } = require("./protocol.js");
const { startServer } = require("./server.js");

const fail = code => { throw new BridgeError(code); };
const scopes = new Set(["bridge.read", "ui.navigate", "ui.draft"]);
const samePrincipal = (a,b) => !!a && !!b &&
  typeof a.accountId === "string" && a.accountId.length > 0 &&
  typeof a.userId === "string" && a.userId.length > 0 &&
  a.accountId === b.accountId && a.userId === b.userId;

function appUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "app:" && url.hostname === "-" &&
      !url.port && !url.username && !url.password;
  } catch { return false; }
}

// host - доверенный адаптер main, не объект, полученный по IPC.
// Контракты навигации и редактора намеренно не привязаны к неподтвержденному ASAR.
function bindWindow({window, host, app, grants}) {
  const contents = window?.webContents;
  if (!contents || !app || typeof host?.isTrustedWindow !== "function" ||
      typeof host.getPrincipal !== "function" || typeof host.captureLifetime !== "function" ||
      typeof host.watchPrincipal !== "function") fail("UNAVAILABLE");
  if (!Array.isArray(grants) || !grants.length || grants.some(s=>!scopes.has(s)) ||
      new Set(grants).size !== grants.length) fail("INVALID_PARAMS");

  const frame = contents.mainFrame;
  const initial = host.getPrincipal();
  if (!frame || !samePrincipal(initial,initial)) fail("UNAVAILABLE");
  const principal = Object.freeze({accountId:initial.accountId,userId:initial.userId});
  const lifetime = host.captureLifetime();
  if (typeof lifetime !== "function") fail("UNAVAILABLE");

  let revoked = false, listener = null, unsubscribe = null;
  const removers = [];
  function revoke() {
    if (revoked) return;
    revoked = true;
    for (const remove of removers.splice(0)) {
      try {remove();} catch {}
    }
    try {unsubscribe?.();} catch {}
    try {listener?.();} catch {}
  }
  function guard(signal) {
    if (signal?.aborted || revoked) fail("CANCELLED");
    try {
      lifetime();
      if (window.isDestroyed() || contents.isDestroyed() ||
          window.webContents !== contents || contents.mainFrame !== frame ||
          !appUrl(contents.getURL()) || !host.isTrustedWindow(window) ||
          !samePrincipal(principal,host.getPrincipal())) throw Error("SESSION_CHANGED");
    } catch {revoke();fail("SESSION_CHANGED");}
  }
  function on(target,name,fn) {
    target.on(name,fn);
    removers.push(()=>target.removeListener(name,fn));
  }
  try {
    guard();
    on(window,"closed",revoke);
    on(contents,"destroyed",revoke);
    on(contents,"render-process-gone",revoke);
    on(contents,"did-start-navigation",(_e,_url,inPlace,mainFrame)=>{
      if(mainFrame && !inPlace)revoke();
    });
    on(app,"before-quit",revoke);
    const stop = host.watchPrincipal(revoke);
    if(typeof stop!=="function")fail("UNAVAILABLE");
    unsubscribe=stop;
    // Подписчик может отозвать сеанс синхронно при регистрации.
    if(revoked){unsubscribe();unsubscribe=null;fail("CANCELLED");}
    guard();
  } catch(error){revoke();throw error;}

  function verifiedConversation(id,signal) {
    guard(signal);
    if(host.isAllowedConversation(id,principal)!==true)fail("PERMISSION_DENIED");
    guard(signal);
  }

  const handlers = {};
  if(grants.includes("ui.navigate")){
    handlers["app.focus"] = (_, {signal}) => {
      guard(signal);
      if(window.isMinimized()){window.restore();guard(signal);}
      window.show();guard(signal);
      window.focus();
      return {requested:true};
    };
    if(typeof host.isAllowedConversation==="function" && typeof host.openConversation==="function"){
      handlers["chat.open"] = ({conversationId}, {signal}) => {
        verifiedConversation(conversationId,signal);
        // Только синхронное принятие команды доверенным навигатором, не гарантия загрузки.
        const accepted=host.openConversation({conversationId,principal,signal});
        if(accepted!==true)fail("UNAVAILABLE");
        return {accepted:true};
      };
    }
  }
  if(grants.includes("ui.draft") && typeof host.isAllowedConversation==="function" &&
      typeof host.getComposerState==="function" && typeof host.stageDraft==="function"){
    handlers["chat.draft"] = ({conversationId,text}, {signal}) => {
      verifiedConversation(conversationId,signal);
      const state=host.getComposerState();
      if(!state || state.conversationId!==conversationId)fail("TARGET_CHANGED");
      if(state.busy!==false || state.empty!==true)fail("DRAFT_CONFLICT");
      if(typeof state.revision!=="string" || !state.revision || state.revision.length>128)
        fail("UNAVAILABLE");
      guard(signal);
      // CAS выполняется в доверенном редакторе: повторная проверка principal,
      // целевого чата, ревизии, пустого поля и отсутствия генерации в момент записи.
      // Никакой отправки, выбора другого чата или перезаписи текста.
      const accepted=host.stageDraft({conversationId,text,expectedRevision:state.revision,principal,signal});
      if(accepted!==true)fail("DRAFT_CONFLICT");
      return {staged:true};
    };
  }
  return {handlers,guard,revoke,onRevoke(fn){
    listener=fn;
    if(revoked)fn();
  }};
}

// Вызывается только доверенным main-кодом по явному действию владельца.
// A02a не регистрирует IPC, не патчит upstream и не стартует при загрузке приложения.
function createElectronBridge({electron,host,window,runtimeDir,audit} = {}) {
  let active = null, starting = false;

  async function start(grants) {
    if(active || starting)fail("BUSY");
    if(!Array.isArray(grants))fail("INVALID_PARAMS");
    const approved=[...grants];
    starting=true;
    let binding, server, closeRequested=false;
    try {
      binding=bindWindow({window,host,app:electron?.app,grants:approved});
      const close=()=>{
        closeRequested=true;
        if(server) {
          const closing=server.close();
          closing.catch(()=>{});
          return closing;
        }
        return Promise.resolve();
      };
      binding.onRevoke(close);
      binding.guard();
      if(!window.isFocused())fail("PERMISSION_DENIED");
      const labels={"bridge.read":"Состояние локального моста",
        "ui.navigate":"Активация окна и открытие доступных чатов",
        "ui.draft":"Подготовка черновика без отправки"};
      const consent=await electron.dialog.showMessageBox(window,{
        type:"question",title:"ChatGPT Community - автоматизация",
        message:"Разрешить локальное управление этим окном?",
        detail:approved.map(s=>labels[s]).join("\n")+
          "\nДоступ получат локальные процессы с ключом этого сеанса. Отправка сообщений не разрешена.",
        buttons:["Разрешить","Отмена"],defaultId:1,cancelId:1,noLink:true
      });
      binding.guard();
      if(consent.response!==0)fail("PERMISSION_DENIED");
      const dispatcher=createDispatcher({handlers:binding.handlers,grants:approved,audit});
      server=await startServer({runtimeDir,dispatcher,enabled:true});
      if(closeRequested){await server.close();fail("CANCELLED");}
      binding.guard();
      // Не позволяем начать новую сессию до завершения очистки старого сокета.
      const session={socketPath:server.socketPath,tokenPath:server.tokenPath,
        async stop(){binding.revoke();await close();if(active===session)active=null;}};
      active=session;
      binding.onRevoke(()=>{close().then(()=>{if(active===session)active=null;},()=>{});});
      return session;
    } catch(error){
      binding?.revoke();
      if(server)await server.close();
      throw error;
    } finally {starting=false;}
  }
  return {start,async stop(){if(starting)fail("BUSY");await active?.stop();}};
}

module.exports={bindWindow,createElectronBridge};
