"use strict";

// В функцию передаются только штатный клиент запросов и актуальный scope.
async function saveSelectedChat({ scope, auth, request, selection, bridge, notify, now = Date.now }) {
  let ticket;
  let controller;
  let unsubscribe;
  let stage = "IDENTITY_READ";
  let principal;
  function same(a, b) { return a?.accountId === b?.accountId && a?.userId === b?.userId; }
  const owner = () => ({
    accountId: scope.get(auth.chatGptAuthenticatedAccountId$),
    userId: scope.get(auth.chatGptAuthenticatedUserId$),
  });

  const chat = selection.conversation;
  const conversationId = selection.conversationId;
  const projectId = selection.projectId ?? null;
  function reject(code) { throw Object.assign(new Error(code), { code }); }
  function check() {
    controller?.signal.throwIfAborted();
    if (!same(principal, owner())) reject("ACCOUNT_CHANGED");
  }
  try {
    principal = owner();
    if (!bridge || typeof principal.accountId !== "string" || !principal.accountId ||
        typeof principal.userId !== "string" || !principal.userId ||
        !chat || chat.id !== conversationId || typeof conversationId !== "string" ||
        chat.is_temporary_chat === true || chat.is_do_not_remember === true ||
        ["tpp", "flora"].includes(selection.conversationOrigin) ||
        (projectId !== null && !projectId.startsWith("g-p-")) ||
        (chat.owner?.user_id != null && chat.owner.user_id !== principal.userId)) reject("INELIGIBLE_CHAT");
    stage = "IDENTITY_WATCH";
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 150000);
    unsubscribe = () => clearTimeout(timeout);
    if (typeof scope.watch !== "function") reject("AUTH_SCOPE_WATCH_UNAVAILABLE");
    const stop = scope.watch(({ get }) => {
      if (!same(principal, { accountId: get(auth.chatGptAuthenticatedAccountId$),
        userId: get(auth.chatGptAuthenticatedUserId$) })) controller.abort();
    });
    if (typeof stop !== "function") reject("AUTH_SCOPE_WATCH_CONTRACT");
    unsubscribe = () => { clearTimeout(timeout); stop(); };
    check();
    stage = "IPC_BEGIN";
    const started = await bridge.begin({ ...principal, conversationId, projectId });
    if (!started.ok) {
      if (started.code !== "CANCELLED") notify(false, started.code, started.stage ?? stage);
      return false;
    }
    ticket = started.ticket;
    check();
    const headers = projectId === null ? undefined : {
      "chatgpt-project-id": projectId,
      ...(chat.owner?.user_id ? { "chatgpt-conv-owner-id": chat.owner.user_id } : {}),
    };
    const options = { signal: controller.signal, expectedIdentity: principal, assertRequestCurrent: check,
      retry: "never", additionalHeaders: headers, parameters: { path: { conversation_id: conversationId } } };
    // Полный GET, не paginated endpoint. Никаких токенов вне штатного Request.
    stage = "FETCH_HISTORY";
    const startedAt = now();
    const payload = await request.safeGet("/conversation/{conversation_id}", options);
    check();
    if (payload?.conversation_id !== conversationId || payload.pagination != null ||
        payload.page_info != null || !payload.mapping || payload.is_temporary_chat === true ||
        payload.is_do_not_remember === true || payload.is_read_only === true ||
        ["tpp", "flora"].includes(payload.conversation_origin)) reject("INELIGIBLE_CHAT");
    if (typeof payload.gizmo_id === "string" && payload.gizmo_id.startsWith("g-p-") ?
        payload.gizmo_id !== projectId : projectId !== null) reject("PROJECT_MISMATCH");
    // Повторная проверка состояния не раньше чем через секунду после начала GET.
    if ([3, 5, 6, 7].includes(payload.async_status) ||
        Object.values(payload.mapping).some(node => node?.message?.status === "in_progress")) reject("STREAMING_OR_UNKNOWN");
    const remaining = Math.max(0, 1000 - (now() - startedAt));
    if (remaining) await new Promise(resolve => setTimeout(resolve, remaining));
    check();
    stage = "FETCH_STATUS";
    const status = await request.safeGet("/conversation/{conversation_id}/stream_status", options);
    check();
    if (!["COMPLETE", "FAILURE"].includes(status?.status)) reject("STREAMING_OR_UNKNOWN");
    // Не доверяем ревизиям до реальной приемки облачной схемы.
    stage = "SERIALIZE";
    const detail = { conversationId, projectId, completeness: "full", temporary: false, streaming: false,
      revisionTrusted: false, revision: null, streamStatus: status.status, payload };
    const json = JSON.stringify(detail);
    if (new TextEncoder().encode(json).length > 64 * 1024 * 1024) reject("PAYLOAD_LIMIT");
    check();
    stage = "IPC_COMMIT";
    const result = await bridge.commit(ticket, json);
    ticket = null;
    if (!result.ok) { notify(false, result.code, result.stage ?? stage); return false; }
    notify(true, result.derivedReady ? (result.changed ? "SAVED" : "UNCHANGED") : "DERIVED_PENDING");
    return true;
  } catch (error) {
    const http = error?.responseStatus ?? error?.status;
    const code = ["ACCOUNT_CHANGED", "INELIGIBLE_CHAT", "PROJECT_MISMATCH", "STREAMING_OR_UNKNOWN",
      "PAYLOAD_LIMIT", "AUTH_UNAVAILABLE", "AUTH_SCOPE_WATCH_UNAVAILABLE", "AUTH_SCOPE_WATCH_CONTRACT"].includes(error?.code) ? error.code :
      Number.isInteger(http) && http >= 400 && http <= 599 ? "HTTP_" + http :
      error?.name === "AbortError" ? "CANCELLED" : "SAVE_FAILED";
    notify(false, code, stage);
    return false;
  } finally {
    controller?.abort();
    try { unsubscribe?.(); } catch {}
    if (ticket) { try { await bridge.cancel(ticket); } catch {} }
  }
}

module.exports = { saveSelectedChat };
