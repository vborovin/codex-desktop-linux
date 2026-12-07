"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { createHistoryService, assertEligible } = require("./ipc-adapter.js");
const { createCloudAdapter, listChats, listProjects } = require("./cloud-adapter.js");
const { createArchiveWorkerStore } = require("./archive-worker.js");
const { workerSource } = require("./patch.js");
const { ArchiveStore } = require("./archive-store.js");
const { identityKey, hash } = require("./archive-model.js");

const identity = { accountId: "test-account", userId: "test-user" };
const projectId = "g-p-regular";
function conversation(id, project = null, extra = {}) {
  return { conversation_id: id, title: "Тест", current_node: "a", gizmo_id: project, mapping: {
    root: { id: "root", parent: null, children: ["a"], message: null },
    a: { id: "a", parent: "root", children: [], message: {
      id: "a", author: { role: "user" }, content: { content_type: "text", parts: ["Синтетическое сообщение"] },
    } },
  }, ...extra };
}
function project(id = projectId, extra = {}) {
  return { gizmo: { gizmo: { id, display: { name: "Обычный проект" }, ...extra } }, conversations: [] };
}
function response(data, status = 200, headers = {}) {
  return { response: new Response(JSON.stringify(data), { status, headers }), signal: new AbortController().signal };
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-history-bulk-"));
  const fileStore = new ArchiveStore({ root });
  let owner = identity, generation = 0, time = Date.parse("2026-12-04T10:00:00Z");
  const principals = new Set(), connections = new Set(), calls = [];
  let dialogs = 0, workers = 0, approved = options.approved !== false;
  const client = {
    captureRequestLifetime() {
      const expected = generation;
      return () => { if (expected !== generation) throw new DOMException("retired", "AbortError"); };
    },
    getAuthenticatedPrincipal: async () => owner,
    getCachedAuthenticatedPrincipal: () => owner,
    registerInternalAuthenticatedPrincipalChangeHandler: fn => { principals.add(fn); return () => principals.delete(fn); },
    registerInternalConnectionStateHandler: fn => { connections.add(fn); return () => connections.delete(fn); },
  };
  function makeWindow() {
    const sender = new EventEmitter();
    Object.assign(sender, { mainFrame: {}, isDestroyed: () => false, getURL: () => "app://-/settings/general" });
    return { sender, senderFrame: sender.mainFrame };
  }
  const event = makeWindow(), other = makeWindow();
  async function fetchResponse(route, opts) {
    calls.push({ route, method: opts.method, time, headers: opts.headers });
    assert.deepEqual(opts.expectedPrincipal, identity);
    assert.equal(opts.method, "GET");
    assert.equal(opts.headers["ChatGPT-Account-ID"], identity.accountId);
    opts.signal.throwIfAborted();
    if (options.fetch) {
      const result = await options.fetch(route, opts);
      if (result !== undefined) return result;
    }
    const url = new URL(route, "https://example.invalid");
    if (url.pathname === "/conversations") {
      const archived = url.searchParams.get("is_archived") === "true";
      const items = archived ? [{ id: "archived" }] : [
        ...Array.from({ length: 12 }, (_, i) => ({ id: "chat-" + i })),
        { id: "special", context_scopes: ["HEALTH"] },
      ];
      return response({ items, offset: Number(url.searchParams.get("offset")), limit: 50, total: items.length });
    }
    if (url.pathname === "/gizmos/snorlax/sidebar") return response({
      items: [project(), project("g-p-locked", { gizmo_snorlax_type: "locked_chats" })], cursor: null,
    });
    if (url.pathname === "/gizmos/" + projectId + "/conversations") return response({
      items: [{ id: "chat-0" }, { id: "project-only" }], cursor: null,
    });
    const id = decodeURIComponent(url.pathname.split("/")[2]);
    if (url.pathname.endsWith("/stream_status")) return response({ status: "COMPLETE" });
    return response(conversation(id, ["chat-0", "project-only"].includes(id) ? projectId : null));
  }
  const context = { getLocalAppServerClient: () => client, fetchWrapper: { fetchAuthenticatedResponse: fetchResponse } };
  const electron = { BrowserWindow: { fromWebContents: () => ({ isFocused: () => true }) },
    dialog: { showMessageBox: async () => { dialogs++; return { response: approved ? 0 : 1 }; } } };
  const createService = () => createHistoryService({ electron, trusted: () => true, contextFor: () => context,
    workerSource: workerSource(), clock: () => time, sleep: async ms => { time += ms; },
    makeStore: args => { workers++; return createArchiveWorkerStore({ ...args, root }); } });
  let store = createService();
  const call = (operation, ev = event, value) => store.handle(ev, operation, value);
  const account = path.join(root, "v1", "accounts", identityKey(identity));
  async function until(predicate, ev = event) {
    for (let i = 0; i < 500; i++) {
      const value = (await call("syncStatus", ev)).status;
      if (predicate(value)) return value;
      await delay(5);
    }
    assert.fail("Истек срок ожидания состояния");
  }
  t.after(async () => {
    await call("syncCancel").catch(() => {});
    await until(s => !s.running && !s.starting).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, account, event, other, calls, client, call, until, fileStore, dialogs: () => dialogs, workers: () => workers,
    restart: () => { store = createService(); },
    approve: value => { approved = value; }, advance: ms => { time += ms; },
    switchTo: next => { owner = next; generation++; for (const fn of [...principals]) fn({ current: next }); } };
}

test("массовая синхронизация: согласие, обычные/архивные/проектные списки, worker, порции и повторы", async t => {
  const f = fixture(t);
  assert.equal((await f.call("syncStatus")).status.state, "idle");
  assert.equal(f.calls.length, 0);
  assert.equal(f.workers(), 0);
  assert.equal((await f.call("syncStart")).ok, true);
  let s = await f.until(value => !value.running && value.state === "paused");
  assert.equal(s.processed, 10);
  assert.equal(s.listed, 14);
  assert.equal(s.projects, 1);
  assert.equal(s.excluded, 2);
  assert.equal(s.saved, 10);
  assert.equal(s.verifiedComplete, false);
  assert.equal((await f.call("syncStatus", f.other)).status.anotherWindow, true);
  assert.equal((await f.call("syncResume", f.other)).ok, false);
  assert.equal((await f.call("begin", f.event, { ...identity, conversationId: "manual", projectId: null })).code, "ARCHIVE_BUSY");
  assert.equal((await f.call("syncResumeAll")).ok, true);
  s = await f.until(value => !value.running && value.scanFinished);
  assert.equal(s.saved, 14);
  assert.equal(s.processed, 14);
  assert.equal(s.skipped, 0);
  assert.equal(f.dialogs(), 1);
  assert.equal(f.fileStore.getRevision(identity, "chat-0").projectId, projectId);
  assert.equal(f.fileStore.getRevision(identity, "special").exists, false);
  assert.equal(fs.existsSync(path.join(f.account, "projects", hash("g-p-locked"))), false);
  assert.equal(fs.readdirSync(path.join(f.account, "conversations")).length, 14);
  for (let i = 1; i < f.calls.length; i++) assert.ok(f.calls[i].time - f.calls[i - 1].time >= 1000);
  assert.ok(f.calls.some(c => c.route === "/conversation/project-only" && c.headers["chatgpt-project-id"] === projectId));
  assert.equal((await f.call("syncStart")).ok, true);
  s = await f.until(value => !value.running && value.state === "paused");
  assert.equal(s.unchanged, 10);
  await f.call("syncResumeAll");
  s = await f.until(value => !value.running && value.scanFinished);
  assert.equal(s.saved, 0);
  assert.equal(s.unchanged, 14);
  assert.equal(fs.readdirSync(path.join(f.account, "conversations")).length, 14);
});

test("массовая синхронизация: отказ от диалога не открывает worker и не отправляет запросов", async t => {
  const f = fixture(t, { approved: false });
  assert.equal((await f.call("syncStart")).code, "CANCELLED");
  assert.equal(f.calls.length, 0);
  assert.equal(f.workers(), 0);
  assert.equal(fs.readdirSync(f.root).length, 0);
});

test("массовая синхронизация: Retry-After нельзя обойти отменой и новым запуском", async t => {
  let first = true;
  const f = fixture(t, { fetch: async route => {
    if (first && route.startsWith("/conversations?")) {
      first = false;
      return response({}, 429, { "Retry-After": "30" });
    }
  } });
  await f.call("syncStart");
  const s = await f.until(value => !value.running && value.state === "paused");
  assert.equal(s.lastError, "RATE_LIMITED");
  const count = f.calls.length;
  assert.equal((await f.call("syncResume")).code, "RATE_LIMITED");
  assert.equal(f.calls.length, count);
  await f.call("syncCancel");
  await f.until(value => !value.running);
  assert.equal((await f.call("syncStart")).code, "RATE_LIMITED");
  assert.equal(f.calls.length, count);
  f.advance(60000);
  assert.equal((await f.call("syncStart")).ok, true);
  await f.until(value => !value.running && value.state === "paused");
});

test("массовая синхронизация: смена аккаунта во время запроса отменяет проход и не пишет чужую копию", async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { fetch: async route => {
    if (route.startsWith("/conversation/chat-0")) {
      started();
      await held;
      return response(conversation("chat-0", projectId));
    }
  } });
  await f.call("syncStart");
  await ready;
  f.switchTo({ ...identity, userId: "other" });
  f.switchTo(identity);
  release();
  const s = await f.until(value => !value.running && value.state === "cancelled");
  assert.equal(s.lastError, "ACCOUNT_CHANGED");
  assert.equal(f.fileStore.getRevision(identity, "chat-0").exists, false);
  assert.equal((await f.call("syncResume")).ok, false);
});

test("массовая синхронизация: пауза завершает текущую операцию, не теряя очередь", async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { fetch: async route => {
    if (route === "/conversation/chat-0") {
      started();
      await held;
      return response(conversation("chat-0", projectId));
    }
  } });
  await f.call("syncStart");
  await ready;
  assert.equal((await f.call("syncPause")).ok, true);
  release();
  let s = await f.until(value => !value.running && value.state === "paused");
  assert.equal(s.processed, 1);
  assert.equal(s.saved, 1);
  await f.call("syncResumeAll");
  s = await f.until(value => !value.running && value.scanFinished);
  assert.equal(s.saved, 14);
});

test("облачный адаптер: исключения, несовместимая пагинация и неизвестный статус не принимаются", async () => {
  assert.equal(listChats([{ id: "normal" }, { id: "private", is_temporary_chat: true }], null, identity).excluded, 1);
  assert.equal(listProjects([project("g-p-special", { first_party_project_type: "health" })]).items.length, 0);
  let time = 0;
  let mode = "page";
  const adapter = createCloudAdapter({ identity, lifetime() {}, assertEligible,
    client: { getCachedAuthenticatedPrincipal: () => identity, registerInternalAuthenticatedPrincipalChangeHandler: () => () => {} },
    clock: () => time, sleep: async ms => { time += ms; },
    fetchResponse: async route => {
      if (mode === "page") return response({ items: [], offset: 1, total: 0, limit: 50 });
      return route.endsWith("/stream_status") ? response({ status: "IS_STREAMING" }) : response(conversation("normal"));
    } });
  const signal = new AbortController().signal;
  await assert.rejects(adapter.listConversations(0, { archived: false }, signal), { code: "INVALID_PAGE" });
  mode = "stream";
  await assert.rejects(adapter.getConversation("normal", { projectId: null, forceFull: true }, signal), { code: "STREAMING_ACTIVE" });
  await assert.rejects(adapter.getConversation("normal", { projectId: "g-p-unknown", forceFull: true }, signal), { code: "INELIGIBLE_PROJECT" });
});

test("worker: отмена до записи и чужая identity не принимаются", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-worker-"));
  const store = createArchiveWorkerStore({ root, identity, source: workerSource() });
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const value = { conversationId: "chat", projectId: null, completeness: "full", temporary: false,
    streaming: false, payload: conversation("chat"), revisionTrusted: false };
  await assert.rejects(store.saveConversation({ ...identity, userId: "other" }, value), { code: "ACCOUNT_CHANGED" });
  store.revoke();
  await assert.rejects(store.saveConversation(identity, value), { code: "ACCOUNT_CHANGED" });
  assert.equal(fs.readdirSync(root).length, 0);
});


test("массовый проход: HTTP 500 на stream_status сохраняет очередь, продолжение повторяет только текущий чат", async t=>{
  let failed=false;
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-3/stream_status"&&!failed){failed=true;return response({},500);}
  }});
  await f.call("syncStart");
  let s=await f.until(v=>!v.running&&v.state==="paused");
  assert.equal(s.lastError,"HTTP_500");
  assert.equal(s.errorStage,"STREAM_STATUS");
  assert.equal(s.saved,3);
  assert.equal(s.processed,3);
  assert.equal((await f.call("syncResumeAll")).ok,true);
  s=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(s.saved,14);
  assert.equal(f.calls.filter(c=>c.route==="/conversation/chat-0").length,1);
  assert.equal(f.calls.filter(c=>c.route==="/conversation/chat-3").length,2);
});

test("массовый проход: дозагрузка проверенного существующего архива не делает GET для старых бесед",async t=>{
  const f=fixture(t);
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  await f.call("syncCancel");
  await f.until(v=>!v.running);
  const count=f.calls.length;
  assert.equal((await f.call("syncMissing")).ok,true);
  let s=await f.until(v=>!v.running&&v.state==="paused");
  assert.equal(s.alreadyPresent,10);
  assert.equal(s.saved,0);
  await f.call("syncResumeAll");
  s=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(s.alreadyPresent,10);
  assert.equal(s.saved,4);
  assert.equal(s.lastSuccessfulAt,null);
  assert.ok(!f.calls.slice(count).some(c=>c.route==="/conversation/chat-0"));
});

test("массовый проход: причины пропусков различаются, сетевой сбой не раскрывает исходное исключение",async t=>{
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-0")return response(conversation("chat-0",projectId,{is_read_only:true,async_status:3}));
    if(route==="/conversation/chat-1/stream_status")return response({status:"IS_STREAMING"});
    if(route==="/conversation/chat-2/stream_status")return response({status:"unknown"});
    if(route==="/conversation/chat-3/stream_status")return response({},404);
    if(route==="/conversation/chat-4")throw Error("PRIVATE ERROR TEXT");
  }});
  await f.call("syncStart");
  const s=await f.until(v=>!v.running&&v.state==="paused");
  assert.deepEqual(s.skipReasons,{STREAMING_ACTIVE:1,STREAM_STATUS_UNKNOWN:1,STREAM_STATUS_UNAVAILABLE:1});
  assert.equal(s.saved,1);
  assert.equal(f.fileStore.viewerSnapshot(identity,hash("chat-0")).payload.is_read_only,true);
  assert.equal(f.fileStore.viewerSnapshot(identity,hash("chat-0")).payload.async_status,3);
  assert.equal(s.processed,4);
  assert.equal(s.lastError,"FETCH_FAILED");
  assert.equal(s.errorStage,"DETAIL");
  assert.doesNotMatch(JSON.stringify(s),/PRIVATE ERROR TEXT/);
});


test("непрерывный проход: 429 соблюдает паузу и замедляет запросы",async t=>{
  let limited=false;
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-10"&&!limited){limited=true;return response({},429,{"Retry-After":"90"});}
  }});
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  await f.call("syncResumeAll");
  const s=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(s.saved,14);
  assert.equal(s.requestIntervalMs,6000);
  const calls=f.calls.filter(c=>c.route==="/conversation/chat-10");
  assert.equal(calls.length,2);
  assert.ok(calls[1].time-calls[0].time>=90000);
  const next=f.calls.indexOf(calls[1])+1;
  assert.ok(f.calls[next].time-calls[1].time>=6000);
});

test("непрерывный проход: повторный HTTP 500 не зацикливается, чат можно отложить",async t=>{
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-10")return response({},500);
  }});
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  await f.call("syncResumeAll");
  let s=await f.until(v=>!v.running&&v.state==="paused");
  assert.equal(s.lastError,"HTTP_500");
  assert.equal(s.processed,10);
  assert.equal(s.requestIntervalMs,24000);
  const calls=f.calls.filter(c=>c.route==="/conversation/chat-10");
  assert.equal(calls.length,3);
  assert.ok(calls[1].time-calls[0].time>=30000);
  assert.ok(calls[2].time-calls[1].time>=60000);
  assert.equal((await f.call("syncDefer")).ok,true);
  await f.call("syncResumeAll");
  s=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(s.deferred,1);
  assert.equal(s.saved,13);
  assert.equal(s.skipReasons.DEFERRED_SERVER_ERROR,1);
});

test("отложить нельзя беседу при ограничении частоты или отказе доступа",async t=>{
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-0")return response({},429,{"Retry-After":"60"});
  }});
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  f.advance(60000);
  assert.equal((await f.call("syncDefer")).ok,false);
  assert.equal((await f.call("syncStatus")).status.processed,0);
});


test("Retry-After при HTTP 503 соблюдается при автоматическом повторе",async t=>{
  let failed=false;
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-10"&&!failed){failed=true;return response({},503,{"Retry-After":"120"});}
  }});
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  await f.call("syncResumeAll");
  const s=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(s.saved,14);
  const calls=f.calls.filter(c=>c.route==="/conversation/chat-10");
  assert.equal(calls.length,2);
  assert.ok(calls[1].time-calls[0].time>=120000);
});


test("восстановление завершенной очереди после отмены и закрытия worker",async t=>{
  const f=fixture(t);
  await f.call("syncStart");
  const first=await f.until(v=>!v.running&&v.state==="paused");
  assert.equal(first.processed,10);
  const saved=f.fileStore.loadCheckpoint(identity);
  assert.equal(saved.position,10);
  assert.equal(saved.queue.length,14);
  assert.equal(fs.statSync(path.join(f.account,"sync-checkpoint.json")).mode&0o777,0o600);
  await f.call("syncCancel");
  await f.until(v=>!v.running);
  f.restart();
  const count=f.calls.length;
  assert.equal((await f.call("syncRestore")).ok,true);
  const restored=(await f.call("syncStatus")).status;
  assert.equal(restored.processed,10);
  assert.equal(restored.saved,10);
  assert.equal(restored.state,"paused");
  assert.equal(f.calls.length,count);
  await f.call("syncResumeAll");
  const result=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(result.saved,14);
  assert.equal(result.processed,14);
  assert.equal(f.fileStore.loadCheckpoint(identity).queue,null);
  assert.ok(f.calls.slice(count).every(c=>!c.route.startsWith("/conversations?")&&!c.route.startsWith("/gizmos/"+projectId+"/conversations")&&c.route!=="/conversation/chat-0"));
  assert.ok(f.calls.slice(count).some(c=>c.route.startsWith("/gizmos/snorlax/sidebar?")));
});

test("checkpoint сохраняет ограничение и интервал, возобновление не делает запросов до срока",async t=>{
  let limited=false;
  const f=fixture(t,{fetch:async route=>{
    if(route==="/conversation/chat-3"&&!limited){limited=true;return response({},429,{"Retry-After":"120"});}
  }});
  await f.call("syncStart");
  const first=await f.until(v=>!v.running&&v.state==="paused");
  assert.equal(first.processed,3);
  assert.equal(first.lastError,"RATE_LIMITED");
  const saved=f.fileStore.loadCheckpoint(identity);
  assert.equal(saved.interval,6000);
  assert.equal(saved.retryAt,first.retryAt);
  await f.call("syncCancel");
  await f.until(v=>!v.running);
  f.restart();
  assert.equal((await f.call("syncRestore")).ok,true);
  const count=f.calls.length;
  assert.equal((await f.call("syncResumeAll")).code,"RATE_LIMITED");
  assert.equal(f.calls.length,count);
  f.advance(120000);
  await f.call("syncResumeAll");
  const result=await f.until(v=>!v.running&&v.scanFinished);
  assert.equal(result.saved,14);
  assert.equal(result.requestIntervalMs,6000);
});

test("поврежденный checkpoint и другая учетная запись не принимаются",async t=>{
  const f=fixture(t);
  await f.call("syncStart");
  await f.until(v=>!v.running&&v.state==="paused");
  await f.call("syncCancel");
  await f.until(v=>!v.running);
  assert.equal(f.fileStore.loadCheckpoint({...identity,userId:"other"}),null);
  const file=path.join(f.account,"sync-checkpoint.json");
  const data=JSON.parse(fs.readFileSync(file,"utf8"));
  data.data.position=0;
  fs.writeFileSync(file,JSON.stringify(data));
  const count=f.calls.length;
  assert.equal((await f.call("syncRestore")).code,"INVALID_CHECKPOINT");
  assert.equal(f.calls.length,count);
});
