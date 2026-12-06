"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createHistoryService } = require("./ipc-adapter.js");
const { saveSelectedChat } = require("./manual-adapter.js");

const identity = { accountId: "account-a", userId: "user-a" };
const selection = { ...identity, conversationId: "chat-1", projectId: null };

function conversation(extra = {}) {
  return { conversation_id: "chat-1", title: "Тест", current_node: "root",
    mapping: { root: { id: "root", parent: null, children: [], message: null } }, ...extra };
}
function snapshot(extra = {}) {
  return { conversationId: "chat-1", projectId: null, completeness: "full",
    temporary: false, streaming: false, revisionTrusted: false, revision: null, payload: conversation(), ...extra };
}

function fixture(t, options = {}) {
  let principal = identity;
  let generation = 0;
  let approved = true;
  let trusted = true;
  let now = 100;
  let saved = [];
  let dialogs = 0;
  const sender = new EventEmitter();
  Object.assign(sender, { mainFrame: {}, isDestroyed: () => false, getURL: () => "app://-/c/chat-1" });
  const event = { sender, senderFrame: sender.mainFrame };
  const client = {
    captureRequestLifetime() {
      const expected = generation;
      return () => { if (expected !== generation) throw Object.assign(new Error("changed"), { code: "ACCOUNT_CHANGED" }); };
    },
    getAuthenticatedPrincipal: async () => principal,
    getCachedAuthenticatedPrincipal: () => principal,
  };
  const electron = { BrowserWindow: { fromWebContents: () => ({ isFocused: () => true }) },
    dialog: { showMessageBox: async () => { dialogs++; return { response: approved ? 0 : 1 }; } } };
  const service = createHistoryService({ electron, trusted: () => trusted, contextFor: () => ({ getAppServerClient: () => ({}), ...(options.noLocalAccessor ? {} : { getLocalAppServerClient: () => options.badLocalConnection ? {} : client }) }),
    clock: () => now,
    store: { saveConversation(owner, detail, check) { check(); saved.push({ owner, detail }); return { changed: true, derivedReady: true }; } } });
  t.after(() => sender.emit("destroyed"));
  const begin = () => service.handle(event, "begin", selection);
  const commit = (ticket, detail = snapshot()) => service.handle(event, "commit", { ticket, json: JSON.stringify(detail) });
  return { service, sender, event, saved, begin, commit, dialogCount: () => dialogs,
    approve: value => { approved = value; }, trust: value => { trusted = value; },
    advance: ms => { now += ms; },
    switchTo: next => { principal = next; generation++; } };
}

test("IPC: подтверждение, одноразовое разрешение и запись только выбранного чата", async t => {
  const f = fixture(t);
  const start = await f.begin();
  assert.equal(start.ok, true);
  assert.equal(f.dialogCount(), 1);
  assert.equal((await f.begin()).code, "ARCHIVE_BUSY");
  assert.equal((await f.commit(start.ticket)).ok, true);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].owner.accountId, identity.accountId);
  assert.equal((await f.commit(start.ticket)).ok, false);
});

test("IPC: отказ пользователя и недоверенный frame не разрешают публикацию", async t => {
  const f = fixture(t);
  f.approve(false);
  assert.equal((await f.begin()).code, "CANCELLED");
  f.trust(false);
  assert.equal((await f.begin()).code, "UNTRUSTED_WINDOW");
  f.trust(true);
  assert.equal((await f.service.handle({ ...f.event, senderFrame: {} }, "begin", selection)).code, "UNTRUSTED_WINDOW");
  assert.equal(f.saved.length, 0);
});

test("IPC: смена аккаунта с возвратом и истекший срок запрещают запись", async t => {
  const f = fixture(t);
  let start = await f.begin();
  f.switchTo({ ...identity, userId: "other" });
  f.switchTo(identity);
  assert.equal((await f.commit(start.ticket)).code, "ACCOUNT_CHANGED");
  start = await f.begin();
  f.advance(180001);
  assert.equal((await f.commit(start.ticket)).code, "EXPIRED_SELECTION");
  assert.equal(f.saved.length, 0);
});

test("IPC: чужой чат, другой проект и специальные чаты отклоняются", async t => {
  const f = fixture(t);
  for (const detail of [
    snapshot({ conversationId: "other" }),
    snapshot({ payload: conversation({ gizmo_id: "g-p-1" }) }),
    snapshot({ payload: conversation({ is_temporary_chat: true }) }),
    snapshot({ payload: conversation({ context_scopes: ["HEALTH"] }) }),
    snapshot({ payload: conversation({ owner: { user_id: "other" } }) }),
    snapshot({ payload: conversation({ is_read_only: true }) }),
    snapshot({ payload: conversation({ async_status: 3 }) }),
  ]) {
    const start = await f.begin();
    assert.equal(start.ok, true);
    assert.equal((await f.commit(start.ticket, detail)).ok, false);
  }
  assert.equal(f.saved.length, 0);
});

test("IPC: навигация уничтожает разрешение", async t => {
  const f = fixture(t);
  const start = await f.begin();
  f.sender.emit("did-start-navigation", {}, "app://-/settings", false, true);
  assert.equal((await f.commit(start.ticket)).ok, false);
  assert.equal(f.saved.length, 0);
});

function renderer(t, options = {}) {
  const f = fixture(t);
  const auth = { chatGptAuthenticatedAccountId$: "accountId", chatGptAuthenticatedUserId$: "userId" };
  let owner = identity;
  const watchers = new Set();
  const scope = { get: key => owner[key], watch: fn => { watchers.add(fn); fn({ get: key => owner[key] }); return () => watchers.delete(fn); } };
  const notices = [];
  const routes = [];
  const bridge = {
    begin: value => f.service.handle(f.event, "begin", value),
    commit: (ticket, json) => f.service.handle(f.event, "commit", { ticket, json }),
    cancel: ticket => f.service.handle(f.event, "cancel", ticket),
  };
  let clock = 0;
  const input = {
    scope, auth, bridge, now: () => { clock += 1000; return clock; },
    selection: { conversationId: "chat-1", projectId: null, conversation: { id: "chat-1" } },
    request: { safeGet: async (route, args) => {
      routes.push(route);
      assert.deepEqual(args.expectedIdentity, identity);
      args.assertRequestCurrent();
      return route.endsWith("/stream_status") ? { status: options.status ?? "COMPLETE" } : conversation(options.payload);
    } },
    notify: (ok, code, stage) => notices.push(stage ? { ok, code, stage } : { ok, code }),
  };
  return { ...f, input, routes, notices, watchers,
    switchRenderer: next => { owner = next; for (const fn of [...watchers]) fn({ get: key => owner[key] }); } };
}

test("renderer -> main: выбранная история загружается штатными GET и публикуется", async t => {
  const f = renderer(t);
  assert.equal(await saveSelectedChat(f.input), true);
  assert.deepEqual(f.routes, ["/conversation/{conversation_id}", "/conversation/{conversation_id}/stream_status"]);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].detail.revisionTrusted, false);
  assert.equal(f.saved[0].detail.streamStatus, "COMPLETE");
  assert.deepEqual(f.notices, [{ ok: true, code: "SAVED" }]);
  assert.equal(f.watchers.size, 0);
});

test("renderer: отмена до запроса и активная генерация не сохраняются", async t => {
  const a = renderer(t);
  a.approve(false);
  assert.equal(await saveSelectedChat(a.input), false);
  assert.equal(a.routes.length, 0);
  const b = renderer(t, { status: "IS_STREAMING" });
  assert.equal(await saveSelectedChat(b.input), false);
  assert.equal(b.saved.length, 0);
  assert.equal(b.notices[0].code, "STREAMING_OR_UNKNOWN");
  assert.equal(b.watchers.size, 0);
});

test("renderer: смена identity во время GET отменяет разрешение", async t => {
  const f = renderer(t);
  f.input.request.safeGet = async () => {
    f.switchRenderer({ ...identity, userId: "other" });
    f.switchRenderer(identity);
    return conversation();
  };
  assert.equal(await saveSelectedChat(f.input), false);
  assert.equal(f.saved.length, 0);
  assert.equal(f.watchers.size, 0);
  assert.equal((await f.begin()).ok, true);
});

test("renderer: частичная история и признаки активного async_status не проходят", async t => {
  for (const payload of [{ pagination: { cursor: null } }, { async_status: 3 }]) {
    const f = renderer(t, { payload });
    assert.equal(await saveSelectedChat(f.input), false);
    assert.equal(f.saved.length, 0);
  }
});

test("патч preload требует единственный полный контракт и идемпотентен", () => {
  const { applyPreload } = require("./patch.js");
  const source = 'n.contextBridge.exposeInMainWorld("codexWindowType",f),n.contextBridge.exposeInMainWorld("electronBridge",M);';
  const output = applyPreload(source);
  assert.notEqual(source, output);
  assert.equal(applyPreload(output), output);
  assert.throws(() => applyPreload(source + source), /expected one/);
  assert.throws(() => applyPreload(source.replace("electronBridge", "otherBridge")), /expected one/);
  assert.throws(() => applyPreload(output.replace("'commit'", "'invalid'").replace("community:local-history-v1", "other")), /partial/);
});

test("патч main отклоняет неоднозначный и неполный контракт", () => {
  const { applyMain } = require("./patch.js");
  const source = 'function register(e){let{getContextForWebContents:c,getPrimaryWindow:d,isTrustedIpcEvent:a,requestDevRelaunch:b}=e;td.ipcMain.handle("existing",()=>{});}';
  const output = applyMain(source);
  assert.notEqual(source, output);
  assert.equal(applyMain(output), output);
  assert.throws(() => applyMain(source + source), /expected one/);
  assert.throws(() => applyMain(source.replace("isTrustedIpcEvent", "other")), /expected one/);
  assert.throws(() => applyMain("/*communityLocalHistoryMainV11*/"), /partial/);
});

test("ошибки запросов показывают этап и HTTP-код без исходных данных", async t => {
  const f = renderer(t);
  f.input.request.safeGet = async () => { throw Object.assign(new Error("секрет"), { responseStatus: 403 }); };
  assert.equal(await saveSelectedChat(f.input), false);
  assert.deepEqual(f.notices, [{ ok: false, code: "HTTP_403", stage: "FETCH_HISTORY" }]);
  assert.equal(f.saved.length, 0);
});

test("загрузчик фабрики не затеняется локальной переменной меню", async () => {
  const { applyMenu } = require("./patch.js");
  const vm = require("node:vm");
  const source = '({FljZ:(function(e,t,n){let a={jf:1},b={bQ:2},k={cz:3},o={O:()=>false},h={F:()=>false},i={zR:x=>x},q={dk:(_e,x)=>x};function z(e,t){let n,m=null==t.projectId?void 0:e.query.getData(a.jf,t.projectId)??e.get(b.bQ,t.projectId),f=(0,o.O)(t.conversation?.context_scopes,{projectType:m?.gizmo.gizmo_snorlax_type,projectId:t.projectId,lockedProjectId:e.get(k.cz)?.projectId}),y=t.conversation,H="header"===t.surface?y?.context_scopes?.includes("HEALTH")===!0:(0,h.F)(t.conversation?.context_scopes_v2),items=[{id:"archive-chatgpt-conversation"},{id:"locked-chat-action"},{id:"header-actions-separator"},{message:(0,i.zR)({id:"chatgptConversations.sidebar.deleteMenuItem"})}];return items.map(t=>(0,q.dk)(e,t))}e.exports=z})})';
  const output = applyMenu(source, { identity: "AUTH", request: "REQUEST" });
  assert.equal(applyMenu(output, {}), output);
  const loaded = [];
  const alerts = [];
  const fakeWindow = { communityLocalHistory: { begin: async () => ({ ok: false, code: "CANCELLED" }) }, alert: value => alerts.push(value) };
  const ctx = { window: fakeWindow, AbortController, setTimeout, clearTimeout };
  const factory = vm.runInNewContext(output, ctx).FljZ;
  const module = { exports: null };
  factory(module, {}, id => {
    loaded.push(id);
    return id === "AUTH" ? { chatGptAuthenticatedAccountId$: "account", chatGptAuthenticatedUserId$: "user" } : { Request: {} };
  });
  const scope = { get: key => ({ account: "a", user: "u" })[key], watch: () => () => {} };
  const menu = module.exports(scope, { surface: "sidebar", conversationId: "chat-1", conversation: { id: "chat-1" } });
  menu.find(item => item.id === "community-save-local-chat").onSelect();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loaded, ["AUTH", "REQUEST"]);
  assert.deepEqual(alerts, []);
});

test("IPC: используется локальное соединение, а не фасад реестра исполнителей", async t => {
  const f = fixture(t);
  const started = await f.begin();
  assert.equal(started.ok, true);
  assert.equal((await f.commit(started.ticket)).ok, true);
  const missing = fixture(t, { noLocalAccessor: true });
  assert.deepEqual(await missing.begin(), { ok: false, code: "AUTH_LOCAL_ACCESSOR_UNAVAILABLE", stage: "MAIN_BEGIN" });
  const invalid = fixture(t, { badLocalConnection: true });
  assert.deepEqual(await invalid.begin(), { ok: false, code: "AUTH_LOCAL_CONNECTION_UNAVAILABLE", stage: "MAIN_BEGIN" });
});

test("renderer: разные ошибки контракта подписки имеют разные коды", async t => {
  const f = renderer(t);
  f.input.scope.watch = undefined;
  assert.equal(await saveSelectedChat(f.input), false);
  assert.deepEqual(f.notices, [{ ok: false, code: "AUTH_SCOPE_WATCH_UNAVAILABLE", stage: "IDENTITY_WATCH" }]);
  const g = renderer(t);
  g.input.scope.watch = () => undefined;
  assert.equal(await saveSelectedChat(g.input), false);
  assert.deepEqual(g.notices, [{ ok: false, code: "AUTH_SCOPE_WATCH_CONTRACT", stage: "IDENTITY_WATCH" }]);
});

test("renderer: статус FAILURE сохраняется как техническая метка, а не COMPLETE", async t => {
  const f = renderer(t, { status: "FAILURE" });
  assert.equal(await saveSelectedChat(f.input), true);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].detail.streamStatus, "FAILURE");
});
