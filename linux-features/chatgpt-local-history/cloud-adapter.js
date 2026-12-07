"use strict";

const { setTimeout: delay } = require("node:timers/promises");
const m = require("./archive-model.js");

function same(a, b) {
  return typeof a?.accountId === "string" && typeof a?.userId === "string" &&
    a.accountId === b?.accountId && a.userId === b?.userId;
}

function cursor(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !value || value.length > 4096) m.fail("INVALID_PAGE");
  return value;
}

function routeId(value) {
  const id = m.id(value);
  // Не допускаем неоднозначную нормализацию сегментов URL.
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(id)) m.fail("INVALID_ID");
  return id;
}

function query(route, values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value != null) params.set(key, String(value));
  return route + "?" + params.toString();
}

function restricted(item) {
  return item.is_temporary_chat === true || item.is_temporary === true ||
    item.is_ephemeral === true || item.history_off === true || item.is_do_not_remember === true ||
    ["tpp", "flora"].includes(item.conversation_origin) ||
    (item.context_scopes != null && (!Array.isArray(item.context_scopes) ||
      item.context_scopes.some(scope => scope !== "GLOBAL")));
}

function listChats(items, projectId, identity) {
  if (!Array.isArray(items)) m.fail("INVALID_PAGE");
  let excluded = 0;
  const result = [];
  for (const item of items) {
    if (!m.record(item)) m.fail("INVALID_LIST_ITEM");
    const id = m.id(item.id);
    if (restricted(item) || (item.owner?.user_id != null && item.owner.user_id !== identity.userId)) {
      excluded++;
      continue;
    }
    const sourceProject = typeof item.gizmo_id === "string" && item.gizmo_id.startsWith("g-p-") ? item.gizmo_id : null;
    if (projectId !== null && sourceProject !== null && sourceProject !== projectId) m.fail("PROJECT_MISMATCH");
    result.push({ id, projectId: projectId ?? sourceProject,
      revision: typeof item.update_time === "string" ? item.update_time : null,
      // update_time используется штатным каталогом, но его гарантии еще не приняты.
      revisionTrusted: false });
  }
  return { items: result, excluded };
}

function listProjects(items) {
  if (!Array.isArray(items)) m.fail("INVALID_PAGE");
  const projects = [];
  let excluded = 0;
  for (const item of items) {
    const g = item?.gizmo?.gizmo;
    if (!m.record(g)) m.fail("INVALID_PROJECT");
    const id = m.id(g.id);
    if (!id.startsWith("g-p-") || g.gizmo_snorlax_type != null || g.first_party_project_type != null) {
      excluded++;
      continue;
    }
    projects.push({ id, title: typeof g.display?.name === "string" ? g.display.name : null,
      updatedAt: typeof g.updated_at === "string" ? g.updated_at : null });
  }
  return { items: projects, excluded };
}

function retryAfter(response, now) {
  const value = response.headers?.get("retry-after");
  if (value == null) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? ms : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now()) : undefined;
}

async function readJson(response, signal) {
  const length = response.headers?.get("content-length");
  if (length != null && Number(length) > m.MAX_BYTES) {
    await response.body?.cancel();
    m.fail("PAYLOAD_LIMIT");
  }
  if (!response.body?.getReader) m.fail("INVALID_RESPONSE");
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > m.MAX_BYTES) m.fail("PAYLOAD_LIMIT");
      chunks.push(Buffer.from(part.value));
    }
    signal.throwIfAborted();
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { m.fail("INVALID_JSON"); }
  } catch (error) {
    try { await reader.cancel(); } catch {}
    throw error;
  } finally { reader.releaseLock(); }
}

// Все запросы фиксированы в этом адаптере. Renderer не может задавать URL,
// заголовки, identity или содержимое записи. Авторизация принадлежит upstream.
function createCloudAdapter({ client, fetchResponse, identity, lifetime, assertEligible, clock = Date.now,
  sleep = (ms, signal) => delay(ms, undefined, { signal }) }) {
  if (typeof client.registerInternalAuthenticatedPrincipalChangeHandler !== "function" ||
      typeof fetchResponse !== "function") m.fail("AUTH_UNAVAILABLE");
  let lastRequest = -Infinity;
  let interval = 3000;
  const allowedProjects = new Set();
  function check(signal) {
    signal?.throwIfAborted();
    try { lifetime(); } catch { m.fail("ACCOUNT_CHANGED"); }
    if (!same(identity, client.getCachedAuthenticatedPrincipal())) m.fail("ACCOUNT_CHANGED");
  }
  async function get(route, signal, headers, stage = "LIST") {
    check(signal);
    const wait = Math.max(0, interval - (clock() - lastRequest));
    if (wait) await sleep(wait, signal);
    check(signal);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    lastRequest = clock();
    let result;
    try {
      result = await fetchResponse(route, {
        method: "GET", expectedPrincipal: identity, signal: requestSignal,
        headers: { "ChatGPT-Account-ID": identity.accountId, ...headers },
      });
    } catch (error) {
      check(signal);
      // Не выводим текст исключения upstream. Не превращаем отказ авторизации в повтор.
      const status = error?.status ?? error?.statusCode;
      if (Number.isInteger(status) && status >= 400 && status <= 599) {
        throw Object.assign(new Error("HTTP_ERROR"), { status, stage, upstreamRetried: true,
          retryAfterMs: Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : undefined });
      }
      throw Object.assign(new Error("FETCH_FAILED"), { code: requestSignal.aborted ? "FETCH_TIMEOUT" : "FETCH_FAILED", stage, upstreamRetried: true });
    }
    check(signal);
    if (!result?.response || !Number.isInteger(result.response.status)) throw Object.assign(new Error("INVALID_RESPONSE"), { code: "INVALID_RESPONSE", stage });
    const response = result.response;
    const bodySignal = result.signal ? AbortSignal.any([requestSignal, result.signal]) : requestSignal;
    if (!response.ok) {
      const error = Object.assign(new Error("HTTP_ERROR"), { status: response.status,
        retryAfterMs: retryAfter(response, clock), upstreamRetried: true, stage });
      try { await response.body?.cancel(); } catch {}
      throw error;
    }
    let value;
    try { value = await readJson(response, bodySignal); }
    catch (error) {
      check(signal);
      const code = ["PAYLOAD_LIMIT", "INVALID_JSON", "INVALID_RESPONSE"].includes(error?.code) ? error.code :
        requestSignal.aborted ? "FETCH_TIMEOUT" : "BODY_READ_FAILED";
      throw Object.assign(new Error(code), { code, stage, upstreamRetried: true });
    }
    check(signal);
    return value;
  }

  function conversationRoute(id,projectId){
    if(projectId!==null&&!allowedProjects.has(projectId))m.fail("INELIGIBLE_PROJECT");
    return {route:"/conversation/"+encodeURIComponent(routeId(id)),
      headers:projectId===null?{}:{"chatgpt-project-id":m.id(projectId)}};
  }
  async function getStreamStatus(id,{projectId},signal){
    const {route,headers}=conversationRoute(id,projectId);
    let status;
    try { status=await get(route+"/stream_status",signal,headers,"STREAM_STATUS"); }
    catch(error){if([404,423].includes(error?.status))m.fail("STREAM_STATUS_UNAVAILABLE");throw error;}
    if(!["COMPLETE","FAILURE","IS_STREAMING"].includes(status?.status))m.fail("STREAM_STATUS_UNKNOWN");
    return status.status;
  }
  return {
    getStreamStatus,
    currentInterval: () => interval,
    restoreInterval: value => { if (![3000,6000,12000,24000,30000].includes(value)) m.fail("INVALID_CHECKPOINT"); interval=value; },
    async refreshProjects(signal) {
      allowedProjects.clear();
      const seen=new Set();let next=null;
      for(let page=0;page<1000;page++){
        const data=await get(query("/gizmos/snorlax/sidebar",{cursor:next,limit:20,owned_only:false,conversations_per_gizmo:0}),signal);
        if(!m.record(data)||!Array.isArray(data.items)||data.items.length>20)m.fail("INVALID_PAGE");
        for(const project of listProjects(data.items).items)allowedProjects.add(project.id);
        next=cursor(data.cursor);if(next===null)return;
        if(seen.has(next))m.fail("PAGINATION_STALLED");seen.add(next);
      }
      m.fail("PAGE_LIMIT");
    },
    slowDown: () => { interval = Math.min(30000, interval * 2); return interval; },
    currentIdentity: () => { check(); return identity; },
    watchIdentity: listener => client.registerInternalAuthenticatedPrincipalChangeHandler(listener),
    async listConversations(offset, { archived }, signal) {
      const data = await get(query("/conversations", { offset, limit: 50, order: "updated",
        is_archived: archived, hide_snorlax: false, exclude_conversation_origin: "tpp" }), signal);
      if (!m.record(data) || data.offset !== offset || !Number.isSafeInteger(data.total) || data.total < 0 ||
          !Number.isSafeInteger(data.limit) || data.limit < 1 || data.limit > 50 ||
          !Array.isArray(data.items) || data.items.length > data.limit) m.fail("INVALID_PAGE");
      const next = offset + data.limit;
      if (!Number.isSafeInteger(next) || (!data.items.length && next < data.total)) m.fail("PAGINATION_STALLED");
      return { ...listChats(data.items, null, identity), nextOffset: next < data.total ? next : null };
    },
    async listProjects(next, signal) {
      const data = await get(query("/gizmos/snorlax/sidebar", { cursor: next,
        limit: 20, owned_only: false, conversations_per_gizmo: 0 }), signal);
      if (!m.record(data) || !Array.isArray(data.items) || data.items.length > 20) m.fail("INVALID_PAGE");
      const page = listProjects(data.items);
      for (const project of page.items) allowedProjects.add(project.id);
      return { ...page, nextCursor: cursor(data.cursor) };
    },
    async listProjectConversations(projectId, next, signal) {
      if (!m.id(projectId).startsWith("g-p-")) m.fail("INVALID_PROJECT");
      const data = await get(query("/gizmos/" + encodeURIComponent(routeId(projectId)) + "/conversations", {
        cursor: next, limit: 50, owned_only: false }), signal);
      if (!m.record(data) || !Array.isArray(data.items) || data.items.length > 50) m.fail("INVALID_PAGE");
      return { ...listChats(data.items, projectId, identity), nextCursor: cursor(data.cursor) };
    },
    async getConversation(id, { projectId, forceFull }, signal) {
      if (forceFull !== true) m.fail("PARTIAL_HISTORY");
      const {route,headers}=conversationRoute(id,projectId);
      const payload = await get(route, signal, headers, "DETAIL");
      if (!m.record(payload) || payload.conversation_id !== id || !m.record(payload.mapping) ||
          payload.pagination != null || payload.page_info != null) m.fail("PARTIAL_HISTORY");
      // Те же ограничения, но различимые причины отказа. Ничего не ослабляем.
      if (payload.is_temporary_chat === true || payload.is_temporary === true || payload.is_ephemeral === true ||
          payload.history_off === true || payload.is_do_not_remember === true) m.fail("INELIGIBLE_TEMPORARY");
      if (restricted(payload)) m.fail("INELIGIBLE_CONTEXT");
      if (payload.owner?.user_id != null && payload.owner.user_id !== identity.userId) m.fail("INELIGIBLE_OWNER");
      assertEligible(payload, { ...identity, conversationId: id, projectId });
      const status=await getStreamStatus(id,{projectId},signal);
      if (status === "IS_STREAMING") m.fail("STREAMING_ACTIVE");
      check(signal);
      return { conversationId: id, projectId, completeness: "full", temporary: false, streaming: false,
        revisionTrusted: false, revision: null, streamStatus: status, payload };
    },
  };
}

module.exports = { createCloudAdapter, listChats, listProjects, retryAfter };
