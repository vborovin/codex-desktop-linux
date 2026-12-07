"use strict";

const crypto = require("node:crypto");
const { ArchiveStore } = require("./archive-store.js");
const model = require("./archive-model.js");
const { createBulkService } = require("./bulk-service.js");
const { createViewerService } = require("./viewer-service.js");

const CHANNEL = "community:local-history-v1";
const TTL = 180000;

function sameIdentity(a, b) {
  return typeof a?.accountId === "string" && typeof a?.userId === "string" &&
    a.accountId === b?.accountId && a.userId === b?.userId;
}

function safeSelection(value) {
  if (!model.record(value)) model.fail("INVALID_SELECTION");
  const accountId = model.id(value.accountId);
  const userId = model.id(value.userId);
  const conversationId = model.id(value.conversationId);
  const projectId = value.projectId == null ? null : model.id(value.projectId);
  if (projectId !== null && !projectId.startsWith("g-p-")) model.fail("INVALID_SELECTION");
  return { accountId, userId, conversationId, projectId };
}

const {assertEligible}=require("./eligibility.js");
const {saveNative,autoTargets,autoBaseline,MAX_DELTA_BYTES,MAX_INITIAL_BYTES}=require("./native-archive-append.js");
const {createArchiveWorkerStore}=require("./archive-worker.js");

function createHistoryService({ electron, trusted, contextFor, store = new ArchiveStore(), clock = Date.now, workerSource, makeStore, makeAdapter, sleep, makeViewerStore }) {
  const tickets = new Map();
  let active = false, autoWrites=0;
  const autoSessions=new WeakMap();
  const bulk = createBulkService({ electron, verifySender, contextFor, manualBusy: () => active || tickets.size > 0 || autoWrites>0,
    assertEligible, workerSource, makeStore, makeAdapter, clock, sleep });
  const viewer = createViewerService({ electron, verifySender, workerSource, makeStore: makeViewerStore });
  function verifySender(event) {
    if (!trusted(event) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        event.sender.isDestroyed() || !event.sender.getURL().startsWith("app://-/")) model.fail("UNTRUSTED_WINDOW");
    const context = contextFor(event.sender);
    if (!context) model.fail("UNTRUSTED_WINDOW");
    // Реестр исполнителей содержит фасад, а не соединение с методами principal.
    // Штатный local accessor возвращает объект из appServerConnectionRegistry.
    if (typeof context.getLocalAppServerClient !== "function") model.fail("AUTH_LOCAL_ACCESSOR_UNAVAILABLE");
    const client = context.getLocalAppServerClient();
    if (!client || typeof client.captureRequestLifetime !== "function" ||
        typeof client.getAuthenticatedPrincipal !== "function" ||
        typeof client.getCachedAuthenticatedPrincipal !== "function") model.fail("AUTH_LOCAL_CONNECTION_UNAVAILABLE");
    return client;
  }

  function discard(ticket) {
    if (tickets.get(ticket.sender) !== ticket) return;
    tickets.delete(ticket.sender);
    ticket.sender.removeListener("destroyed", ticket.onDestroyed);
    ticket.sender.removeListener("did-start-navigation", ticket.onNavigation);
    clearTimeout(ticket.timer);
  }

  function current(event, ticket) {
    if (tickets.get(event.sender) !== ticket || ticket.expires <= clock() ||
        event.senderFrame !== ticket.frame || verifySender(event) !== ticket.client) model.fail("EXPIRED_SELECTION");
    ticket.lifetime();
    if (!sameIdentity(ticket.selection, ticket.client.getCachedAuthenticatedPrincipal())) model.fail("ACCOUNT_CHANGED");
  }

  async function begin(event, selection) {
    const client = verifySender(event);
    const chosen = safeSelection(selection);
    if (active || tickets.size || bulk.busy() || autoWrites) model.fail("ARCHIVE_BUSY");
    active = true;
    try {
      const lifetime = client.captureRequestLifetime();
      const principal = await client.getAuthenticatedPrincipal();
      lifetime();
      if (!sameIdentity(chosen, principal) || verifySender(event) !== client) model.fail("ACCOUNT_CHANGED");
      const parent = electron.BrowserWindow.fromWebContents(event.sender);
      if (!parent || !parent.isFocused()) model.fail("UNTRUSTED_WINDOW");
      const answer = await electron.dialog.showMessageBox(parent, {
        type: "question", buttons: ["Сохранить", "Отмена"], defaultId: 1, cancelId: 1,
        title: "Локальная история ChatGPT",
        message: "Сохранить выбранный чат на этом компьютере?",
        detail: "JSON и Markdown будут записаны в локальный незашифрованный архив. Облачный чат не изменится.",
        noLink: true,
      });
      if (answer.response !== 0) return { ok: false, code: "CANCELLED" };
      lifetime();
      if (verifySender(event) !== client || !sameIdentity(chosen, client.getCachedAuthenticatedPrincipal())) model.fail("ACCOUNT_CHANGED");
      const ticket = { sender: event.sender, frame: event.senderFrame, client, lifetime, selection: chosen,
        token: crypto.randomUUID(), expires: clock() + TTL };
      ticket.onDestroyed = () => discard(ticket);
      ticket.onNavigation = (_event, _url, isInPlace, isMainFrame) => { if (!isInPlace && isMainFrame) discard(ticket); };
      ticket.timer = setTimeout(() => discard(ticket), TTL);
      ticket.timer.unref?.();
      tickets.set(event.sender, ticket);
      event.sender.once("destroyed", ticket.onDestroyed);
      event.sender.on("did-start-navigation", ticket.onNavigation);
      return { ok: true, ticket: ticket.token };
    } finally { active = false; }
  }

  function notifyArchive(event,id,result){
    if(result.derivedReady)try{event.sender.send?.("community:history:archive-changed",id);}catch{/* Локальная запись уже завершена. */}
  }
  function commit(event, request) {
    const ticket = tickets.get(event.sender);
    if (!ticket || request?.ticket !== ticket.token) model.fail("EXPIRED_SELECTION");
    try {
      current(event, ticket);
      if (typeof request.json !== "string" || Buffer.byteLength(request.json) > model.MAX_BYTES) model.fail("PAYLOAD_LIMIT");
      let detail;
      try { detail = JSON.parse(request.json); } catch { model.fail("INVALID_JSON"); }
      if (!model.record(detail) || detail.conversationId !== ticket.selection.conversationId ||
          detail.projectId !== ticket.selection.projectId) model.fail("INVALID_SELECTION");
      assertEligible(detail.payload, ticket.selection);
      if (detail.payload.is_read_only === true && !["COMPLETE", "FAILURE"].includes(detail.streamStatus)) model.fail("STREAMING_OR_UNKNOWN");
      const result = store.saveConversation(ticket.selection, detail, () => current(event, ticket));
      current(event,ticket);notifyArchive(event,ticket.selection.conversationId,result);
      return { ok: true, changed: result.changed, derivedReady: result.derivedReady };
    } finally { discard(ticket); }
  }

  // Запись архива и чтение большого JSON выполняются вне Electron Main.
  // Один узкий worker на аутентифицированный renderer, независимый от viewer.
  async function autoRun(event,client,identity,operation,selection,request,guard){
    if(!workerSource){
      if(operation==="autoTargets")return autoTargets(store,identity);
      if(operation==="autoBaseline")return autoBaseline(store,identity,selection);
      return saveNative({store,identity,selection,request,guard});
    }
    let s=autoSessions.get(event.sender);
    if(s&&(!sameIdentity(s.identity,identity)||s.client!==client||s.frame!==event.senderFrame)){s.stop();s=null;}
    if(!s){
      const lifetime=client.captureRequestLifetime();
      const check=()=>{lifetime();if(verifySender(event)!==client||!sameIdentity(identity,client.getCachedAuthenticatedPrincipal()))model.fail("ACCOUNT_CHANGED");};
      s={identity,client,frame:event.senderFrame,removers:[],pending:null,closed:false};
      const current=s;
      s.worker=createArchiveWorkerStore({identity,source:workerSource,root:store.root,autoOnly:true,assertCurrent:check});
      s.stop=()=>{
        if(current.closed)return;current.closed=true;
        if(autoSessions.get(event.sender)===current)autoSessions.delete(event.sender);
        current.worker.revoke();
        for(const remove of current.removers.splice(0))try{remove();}catch{}
        void Promise.resolve(current.pending).catch(()=>{}).then(()=>current.worker.close()).catch(()=>{});
      };
      autoSessions.set(event.sender,s);
      const listen=(target,name,fn)=>{target?.on(name,fn);current.removers.push(()=>target?.removeListener(name,fn));};
      try{
        listen(event.sender,"destroyed",s.stop);listen(event.sender,"render-process-gone",s.stop);
        listen(event.sender,"did-start-navigation",(_e,_url,inPlace,mainFrame)=>{if(mainFrame&&!inPlace)s.stop();});
        listen(electron.app,"before-quit",s.stop);
        for(const register of [fn=>client.registerInternalAuthenticatedPrincipalChangeHandler(fn),
          fn=>client.registerInternalConnectionStateHandler(state=>{if(state!=="connected")fn();})]){
          const off=register(s.stop);if(typeof off!=="function")model.fail("AUTH_UNAVAILABLE");
          if(s.closed){off();model.fail("ACCOUNT_CHANGED");}s.removers.push(off);
        }
        check();
      }catch(e){s.stop();throw e;}
    }
    if(s.closed||s.pending)model.fail("ARCHIVE_BUSY");
    guard();
    const work=operation==="autoTargets"?s.worker.autoTargets(identity):operation==="autoBaseline"?
      s.worker.autoBaseline(identity,selection):s.worker.autoAppend(identity,selection,request);
    s.pending=work;
    try{const result=await work;guard();return result;}
    catch(e){if(["ACCOUNT_CHANGED","ARCHIVE_WORKER_FAILED"].includes(e?.code))s.stop();throw e;}
    finally{if(s.pending===work)s.pending=null;}
  }

  async function handle(event, operation, value) {
    try {
      const client = verifySender(event);
      if (["syncStatus", "syncStart", "syncMissing", "syncRestore", "syncPause", "syncResume", "syncResumeAll", "syncDefer", "syncCancel"].includes(operation)) return await bulk.handle(event, client, operation);
      if (["openViewer","viewerInvoke","viewerStatus","closeViewer"].includes(operation))
        return await viewer.handle(event, {openViewer:"open",viewerInvoke:"invoke",viewerStatus:"status",closeViewer:"close"}[operation], value);
      // Автосохранение штатного кеша текущего аккаунта. Первичная запись
      // только с CAS=null; существующая история дополняется, не заменяется.
      if (["autoTargets","autoBaseline","autoAppend"].includes(operation)) {
        const principal=client.getCachedAuthenticatedPrincipal(),identity={accountId:model.id(principal?.accountId),userId:model.id(principal?.userId)},
          lifetime=client.captureRequestLifetime();
        const guard=()=>{lifetime();if(verifySender(event)!==client||!sameIdentity(identity,client.getCachedAuthenticatedPrincipal()))model.fail("ACCOUNT_CHANGED");};
        if(!sameIdentity(identity,value))model.fail("ACCOUNT_CHANGED");guard();
        if(operation==="autoTargets")return {ok:true,targets:await autoRun(event,client,identity,operation,null,null,guard)};
        const selection=safeSelection(value);
        if(operation==="autoBaseline")return {ok:true,...await autoRun(event,client,identity,operation,selection,null,guard)};
        if(active||tickets.size||bulk.busy()||autoWrites)model.fail("ARCHIVE_BUSY");
        if(typeof value.json!=="string"||Buffer.byteLength(value.json)>MAX_INITIAL_BYTES)model.fail("PAYLOAD_LIMIT");
        let request;try{request=JSON.parse(value.json);}catch{model.fail("INVALID_JSON");}
        if(request?.digest!==null&&Buffer.byteLength(value.json)>MAX_DELTA_BYTES)model.fail("PAYLOAD_LIMIT");
        autoWrites++;
        try{
          const result=await autoRun(event,client,identity,operation,selection,request,guard);
          guard();notifyArchive(event,selection.conversationId,result);
          return {ok:true,changed:result.changed,derivedReady:result.derivedReady};
        }finally{autoWrites--;}
      }
      if (operation === "begin") return await begin(event, value);
      if (operation === "commit") return commit(event, value);
      if (operation === "cancel") {
        const ticket = tickets.get(event.sender);
        if (ticket && value === ticket.token) discard(ticket);
        return { ok: true };
      }
      return { ok: false, code: "INVALID_OPERATION" };
    } catch (error) {
      const code = error?.code;
      return { ok: false, code: [
        "ACCOUNT_CHANGED", "EXPIRED_SELECTION", "ARCHIVE_BUSY", "UNTRUSTED_WINDOW", "AUTH_UNAVAILABLE",
        "AUTH_LOCAL_ACCESSOR_UNAVAILABLE", "AUTH_LOCAL_CONNECTION_UNAVAILABLE", "NO_RESUMABLE_SCAN",
        "RATE_LIMITED", "ARCHIVE_WORKER_FAILED", "INVALID_OPERATION", "SYNC_ERROR", "VIEWER_BUSY",
        "INVALID_CHECKPOINT", "CHECKPOINT_WRITE_FAILED", "INVALID_ARCHIVE_JSON", "INVALID_SELECTION", "INELIGIBLE_CHAT", "PROJECT_MISMATCH", "PAYLOAD_LIMIT", "PARTIAL_HISTORY",
        "STREAMING_OR_UNKNOWN", "TEMPORARY_OR_UNKNOWN", "UNSAFE_DIRECTORY", "UNSAFE_FILE", "ARCHIVE_INTEGRITY",
        "STALE_SNAPSHOT", "CHAT_NOT_FOUND", "INDEX_UNAVAILABLE", "ENOSPC", "EACCES", "EDQUOT", "INVALID_TREE", "INVALID_NODE", "INVALID_MESSAGE",
        "BROKEN_PARENT", "BROKEN_CHILD", "DUPLICATE_CHILD", "TREE_CYCLE", "DISCONNECTED_TREE",
        "CONVERSATION_MISMATCH", "INVALID_ID", "INVALID_JSON", "INVALID_SNAPSHOT", "EPERM", "EROFS",
      ].includes(code) ? code : error?.name === "AbortError" ? "ACCOUNT_CHANGED" : operation === "openViewer" ? "VIEWER_OPEN_FAILED" : "SAVE_FAILED",
        stage: operation === "begin" ? "MAIN_BEGIN" : operation === "commit" ? "MAIN_COMMIT" :
          typeof operation === "string" && operation.startsWith("sync") ? "MAIN_SYNC" : "MAIN_IPC" };
    }
  }

  return { handle };
}

module.exports = { CHANNEL, createHistoryService, assertEligible, sameIdentity };
