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

// Разрешен только явно выбранный чат. Ограничения проверяются и в main.
function assertEligible(payload, selection) {
  if (!model.record(payload) || payload.conversation_id !== selection.conversationId ||
      payload.is_temporary_chat === true || payload.is_temporary === true ||
      payload.is_ephemeral === true || payload.history_off === true ||
      payload.is_do_not_remember === true || payload.is_read_only === true ||
      ["tpp", "flora"].includes(payload.conversation_origin) ||
      (payload.context_scopes != null && (!Array.isArray(payload.context_scopes) ||
        payload.context_scopes.some(scope => scope !== "GLOBAL"))) ||
      (payload.owner?.user_id != null && payload.owner.user_id !== selection.userId)) model.fail("INELIGIBLE_CHAT");
  const projectId = typeof payload.gizmo_id === "string" && payload.gizmo_id.startsWith("g-p-") ? payload.gizmo_id : null;
  if (projectId !== selection.projectId) model.fail("PROJECT_MISMATCH");
  if ([3, 5, 6, 7].includes(payload.async_status) ||
      Object.values(payload.mapping ?? {}).some(node => node?.message?.status === "in_progress")) model.fail("STREAMING_OR_UNKNOWN");
}

function createHistoryService({ electron, trusted, contextFor, store = new ArchiveStore(), clock = Date.now, workerSource, makeStore, makeAdapter, sleep, makeViewerStore }) {
  const tickets = new Map();
  let active = false;
  const bulk = createBulkService({ electron, verifySender, contextFor, manualBusy: () => active || tickets.size > 0,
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
    if (active || tickets.size || bulk.busy()) model.fail("ARCHIVE_BUSY");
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
      const result = store.saveConversation(ticket.selection, detail, () => current(event, ticket));
      return { ok: true, changed: result.changed, derivedReady: result.derivedReady };
    } finally { discard(ticket); }
  }

  async function handle(event, operation, value) {
    try {
      const client = verifySender(event);
      if (["syncStatus", "syncStart", "syncMissing", "syncRestore", "syncPause", "syncResume", "syncResumeAll", "syncDefer", "syncCancel"].includes(operation)) return await bulk.handle(event, client, operation);
      if (operation === "openViewer") return await viewer.open(event, client);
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
        "ENOSPC", "EACCES", "EDQUOT", "INVALID_TREE", "INVALID_NODE", "INVALID_MESSAGE",
        "BROKEN_PARENT", "BROKEN_CHILD", "DUPLICATE_CHILD", "TREE_CYCLE", "DISCONNECTED_TREE",
        "CONVERSATION_MISMATCH", "INVALID_ID", "INVALID_JSON", "INVALID_SNAPSHOT", "EPERM", "EROFS",
      ].includes(code) ? code : error?.name === "AbortError" ? "ACCOUNT_CHANGED" : "SAVE_FAILED",
        stage: operation === "begin" ? "MAIN_BEGIN" : operation === "commit" ? "MAIN_COMMIT" :
          typeof operation === "string" && operation.startsWith("sync") ? "MAIN_SYNC" : "MAIN_IPC" };
    }
  }

  return { handle };
}

module.exports = { CHANNEL, createHistoryService, assertEligible, sameIdentity };
