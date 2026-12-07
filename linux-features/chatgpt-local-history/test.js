"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const m = require("./archive-model.js");
const { ArchiveStore } = require("./archive-store.js");
const { SyncEngine } = require("./sync-engine.js");

const identity = { accountId: "account-a", userId: "user-a" };
const other = { accountId: "account-a", userId: "user-b" };
const fixed = () => new Date("2026-12-04T10:00:00Z");
function detail(id = "chat-1", options = {}) {
  const { projectId = null, title = "Пример", revision = "r1", ...rest } = options;
  return { conversationId: id, projectId, completeness: "full", temporary: false,
    streaming: false, revisionTrusted: true, revision,
    payload: { conversation_id: id, title, gizmo_id: projectId, current_node: "a",
      mapping: {
        root: { id: "root", parent: null, children: ["u"], message: null },
        u: { id: "u", parent: "root", children: ["a", "b"], message: {
          id: "u", author: { role: "user" }, content: { content_type: "text", parts: ["Вопрос"] },
        } },
        a: { id: "a", parent: "u", children: [], message: {
          id: "a", author: { role: "assistant" }, content: { content_type: "text", parts: ["Ответ"] },
        } },
        b: { id: "b", parent: "u", children: [], message: {
          id: "b", author: { role: "assistant" }, content: { content_type: "text", parts: ["Другая ветка"] },
        } },
      },
    }, ...rest };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-history-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new ArchiveStore({ root, now: fixed });
  const account = (owner = identity) => path.join(root, "v1", "accounts", m.identityKey(owner));
  const chat = (id = "chat-1", owner = identity) => path.join(account(owner), "conversations", m.hash(id));
  return { root, store, account, chat };
}

function http(status, extra = {}) { return Object.assign(new Error("Конфиденциальная диагностическая строка"), { status, ...extra }); }

function fake(overrides = {}) {
  let owner = identity;
  const listeners = new Set();
  const calls = [];
  let time = Date.parse("2026-12-04T10:00:00Z");
  const adapter = {
    currentIdentity: () => owner,
    watchIdentity: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    listConversations: async (offset, filter) => ({ items: filter.archived ? [] : [{ id: "chat-1" }], nextOffset: null }),
    listProjects: async () => ({ items: [], nextCursor: null }),
    listProjectConversations: async () => ({ items: [], nextCursor: null }),
    getConversation: async id => detail(id),
    ...overrides,
  };
  for (const name of ["listConversations", "listProjects", "listProjectConversations", "getConversation"]) {
    const fn = adapter[name];
    adapter[name] = (...args) => { calls.push({ name, time, args: args.slice(0, -1) }); return fn(...args); };
  }
  return { adapter, calls, clock: () => time, sleep: async ms => { time += ms; },
    advance: ms => { time += ms; }, switchTo: next => { owner = next; for (const fn of [...listeners]) fn(); },
    listenerCount: () => listeners.size };
}

function engine(t, overrides = {}, options = {}) {
  const files = fixture(t);
  const cloud = fake(overrides);
  const sync = new SyncEngine({ adapter: cloud.adapter, store: files.store, clock: cloud.clock, sleep: cloud.sleep, ...options });
  sync.enable();
  return { ...files, ...cloud, sync };
}

async function finish(sync) {
  let status = await sync.run();
  for (let i = 0; status.state === "paused" && !status.lastError && status.retryAt === null && i < 100; i++) status = await sync.run({ resume: true });
  return status;
}

test("полное дерево и активная ветка сохраняются раздельно", () => {
  const s = m.makeSnapshot(identity, detail(), fixed);
  const md = m.renderMarkdown(s, "hash");
  assert.match(md, /Вопрос/);
  assert.match(md, /Ответ/);
  assert.doesNotMatch(md, /Другая ветка/);
  assert.equal(s.payload.mapping.b.message.content.parts[0], "Другая ветка");
  assert.equal(s.completeness, "full");
  assert.equal(s.identityKey, m.identityKey(identity));
});

test("неполная, временная и потоковая история не публикуются", () => {
  for (const options of [{ completeness: "partial" }, { temporary: true }, { temporary: undefined }, { streaming: true }, { streaming: undefined }]) {
    assert.throws(() => m.makeSnapshot(identity, detail("chat-1", options)));
  }
  const d = detail();
  d.payload.pagination = { cursor: null };
  assert.throws(() => m.makeSnapshot(identity, d), { code: "PARTIAL_HISTORY" });
  delete d.payload.pagination;
  d.payload.history_off = true;
  assert.throws(() => m.makeSnapshot(identity, d), { code: "TEMPORARY_OR_UNKNOWN" });
});

test("граф отвергает несвязность, неверные ссылки, дубли и чужой ID", () => {
  const variants = [
    d => { d.payload.mapping.a.parent = "missing"; },
    d => { d.payload.mapping.u.children.push("a"); },
    d => { d.payload.mapping.u.children = ["a"]; },
    d => { d.payload.current_node = "missing"; },
    d => { d.payload.mapping.a.id = "different"; },
    d => { d.payload.conversation_id = "another"; },
    d => { d.payload.mapping.a.children = ["root"]; d.payload.mapping.root.parent = "a"; },
    d => { d.payload.gizmo_id = "g-p-foreign"; },
  ];
  for (const mutate of variants) {
    const d = detail();
    mutate(d);
    assert.throws(() => m.makeSnapshot(identity, d));
  }
});

test("служебные поля исключаются, неизвестные данные и пользовательский текст сохраняются", () => {
  const d = detail();
  d.payload.headers = { Authorization: "credential" };
  d.payload.extra = { refresh_token: "credential", custom: { future: 42 } };
  d.payload.mapping.u.message.content.parts = ["api_key=мой текст", { asset_pointer: "file", custom: 7 }];
  d.payload.mapping.a.message.metadata = { is_visually_hidden_from_conversation: true };
  const s = m.makeSnapshot(identity, d, fixed);
  assert.doesNotMatch(JSON.stringify(s), /credential/);
  assert.equal(s.payload.extra.custom.future, 42);
  const md = m.renderMarkdown(s, "hash");
  assert.match(md, /api_key=мой текст/);
  assert.match(md, /Нетекстовая часть/);
  assert.doesNotMatch(md, /Ответ/);
});

test("сохранение атомарно, повторный снимок не переписывает JSON, смена проекта не создает дубль", t => {
  const { store, chat, account } = fixture(t);
  const id = "../../опасное имя";
  assert.deepEqual(store.saveConversation(identity, detail(id)), { changed: true, derivedReady: true });
  const file = path.join(chat(id), "conversation.json");
  const initial = fs.readFileSync(file);
  const ino = fs.statSync(file).ino;
  assert.equal(store.saveConversation(identity, detail(id)).changed, false);
  assert.equal(fs.statSync(file).ino, ino);
  assert.deepEqual(fs.readFileSync(file), initial);
  assert.equal(store.saveConversation(identity, detail(id, { projectId: "g-p-new", title: "Новый" })).changed, true);
  assert.deepEqual(fs.readdirSync(path.join(account(), "conversations")), [m.hash(id)]);
  assert.equal(JSON.parse(fs.readFileSync(file)).projectId, "g-p-new");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(chat(id)).mode & 0o777, 0o700);
  assert.equal(store.getRevision(identity, id).projectId, "g-p-new");
});

test("одинаковый чат в разных аккаунтах изолирован", t => {
  const { store, chat } = fixture(t);
  store.saveConversation(identity, detail());
  store.saveConversation(other, detail("chat-1", { title: "Другой аккаунт" }));
  assert.notEqual(chat(), chat("chat-1", other));
  assert.equal(JSON.parse(fs.readFileSync(path.join(chat(), "conversation.json"))).payload.title, "Пример");
  assert.equal(JSON.parse(fs.readFileSync(path.join(chat("chat-1", other), "conversation.json"))).payload.title, "Другой аккаунт");
});

test("ошибка непосредственно перед публикацией оставляет старую версию и очищает временный файл", t => {
  const { store, chat } = fixture(t);
  store.saveConversation(identity, detail());
  const file = path.join(chat(), "conversation.json");
  const previous = fs.readFileSync(file);
  let checks = 0;
  assert.throws(() => store.saveConversation(identity, detail("chat-1", { title: "Новый" }), () => {
    if (++checks === 3) throw new Error("cancel");
  }), /cancel/);
  assert.deepEqual(fs.readFileSync(file), previous);
  assert.equal(fs.readdirSync(chat()).filter(n => n.startsWith(".tmp-")).length, 0);
});

test("восстановление Markdown, индекса и метаданных из канонического JSON", t => {
  const { store, chat, account } = fixture(t);
  store.saveConversation(identity, detail());
  store.saveProject(identity, { id: "g-p-1", title: "Проект", instructions: "не сохранять в P1" });
  fs.unlinkSync(path.join(chat(), "conversation.md"));
  fs.writeFileSync(path.join(chat(), "metadata.json"), "invalid");
  fs.writeFileSync(path.join(account(), "index.json"), "{}");
  assert.deepEqual(store.recover(identity), { conversations: 1, projects: 1 });
  const canonical = fs.readFileSync(path.join(chat(), "conversation.json"));
  const md = fs.readFileSync(path.join(chat(), "conversation.md"), "utf8");
  const index = JSON.parse(fs.readFileSync(path.join(account(), "index.json")));
  assert.ok(md.includes(m.hash(canonical)));
  assert.equal(index.conversations[m.hash("chat-1")].canonicalSha256, m.hash(canonical));
  assert.equal(index.projects[m.hash("g-p-1")].title, "Проект");
  assert.equal(index.projects[m.hash("g-p-1")].instructions, undefined);
});

test("отказ производного файла не отменяет JSON, следующий recover исправляет состояние", t => {
  const { store, chat } = fixture(t);
  store.saveConversation(identity, detail());
  const md = path.join(chat(), "conversation.md");
  fs.unlinkSync(md);
  fs.symlinkSync("conversation.json", md);
  assert.deepEqual(store.saveConversation(identity, detail("chat-1", { title: "Новый" })), { changed: true, derivedReady: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(chat(), "conversation.json"))).payload.title, "Новый");
  assert.throws(() => store.recover(identity), { code: "UNSAFE_FILE" });
  fs.unlinkSync(md);
  assert.equal(store.recover(identity).conversations, 1);
});

test("симлинки, лишние права, hardlink и чужая блокировка не принимаются", t => {
  const { store, chat, account, root } = fixture(t);
  store.recover(identity);
  const target = path.join(root, "outside");
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, chat());
  assert.throws(() => store.saveConversation(identity, detail()), { code: "UNSAFE_DIRECTORY" });
  fs.unlinkSync(chat());
  assert.equal(fs.readdirSync(target).length, 0);
  store.saveConversation(identity, detail());
  const canonical = path.join(chat(), "conversation.json");
  fs.chmodSync(canonical, 0o644);
  assert.throws(() => store.getRevision(identity, "chat-1"), { code: "UNSAFE_FILE" });
  fs.chmodSync(canonical, 0o600);
  const hard = path.join(target, "linked");
  fs.linkSync(canonical, hard);
  assert.throws(() => store.getRevision(identity, "chat-1"), { code: "UNSAFE_FILE" });
  fs.unlinkSync(hard);
  const lock = path.join(account(), ".writer.lock");
  fs.writeFileSync(lock, "", { mode: 0o600 });
  assert.throws(() => store.saveConversation(identity, detail()), { code: "ARCHIVE_BUSY" });
  assert.ok(fs.existsSync(lock));
});

test("поврежденный канонический JSON не заменяется автоматически", t => {
  const { store, chat } = fixture(t);
  store.saveConversation(identity, detail());
  const file = path.join(chat(), "conversation.json");
  const s = JSON.parse(fs.readFileSync(file));
  s.payload.title = "Подмена";
  fs.writeFileSync(file, JSON.stringify(s));
  assert.throws(() => store.recover(identity), { code: "ARCHIVE_INTEGRITY" });
  assert.throws(() => store.saveConversation(identity, detail()), { code: "ARCHIVE_INTEGRITY" });
});

test("до явного включения и запуска нет запросов", async t => {
  const { sync, calls } = engine(t);
  sync.disable();
  assert.equal((await sync.run()).state, "disabled");
  sync.enable();
  assert.equal(calls.length, 0);
});

test("пагинация всех списков, дедупликация, лимиты прохода и продолжение", async t => {
  const { sync, calls, store, account } = engine(t, {
    listConversations: async (offset, { archived }) => archived
      ? { items: [{ id: "old" }], nextOffset: null }
      : offset === 0 ? { items: [{ id: "chat-1" }], nextOffset: 1 } : { items: [{ id: "second" }], nextOffset: null },
    listProjects: async cursor => cursor === null
      ? { items: [{ id: "g-p-1", title: "Первый" }], nextCursor: "more" }
      : { items: [{ id: "g-p-2", title: "Второй" }], nextCursor: null },
    listProjectConversations: async (id, cursor) => id === "g-p-1" && cursor === null
      ? { items: [{ id: "chat-1" }], nextCursor: "next" }
      : id === "g-p-1" ? { items: [{ id: "project-only" }], nextCursor: null }
      : { items: [], nextCursor: null },
    getConversation: async (id, context) => detail(id, { projectId: context.projectId }),
  }, { pageBudget: 2, fetchBudget: 1 });
  const s = await finish(sync);
  assert.equal(s.scanFinished, true);
  assert.equal(s.verifiedComplete, false);
  assert.equal(s.projects, 2);
  assert.equal(s.fetched, 4);
  assert.equal(s.saved, 4);
  assert.equal(s.pages, 8);
  assert.equal(store.getRevision(identity, "chat-1").projectId, "g-p-1");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(account(), "index.json"))).conversations).length, 4);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].time - calls[i - 1].time >= 1000);
  assert.ok(calls.filter(c => c.name === "getConversation").every(c => c.args[1].forceFull));
});

test("инкрементальная ревизия, повторная сверка неизвестной и отсутствие удаления", async t => {
  let items = [{ id: "chat-1", revision: "r1", revisionTrusted: true }, { id: "other" }];
  const { sync, store, calls } = engine(t, {
    listConversations: async (_, { archived }) => ({ items: archived ? [] : items, nextOffset: null }),
  });
  assert.equal((await finish(sync)).saved, 2);
  const count = calls.length;
  assert.equal((await finish(sync)).revisionSkipped, 1);
  assert.equal(calls.slice(count).filter(c => c.name === "getConversation").length, 1);
  items = [];
  await finish(sync);
  assert.equal(store.getRevision(identity, "chat-1").exists, true);
  assert.equal(store.getRevision(identity, "other").exists, true);
});

test("частичная загрузка, активная генерация и временный чат не заменяют полную копию", async t => {
  let options = {};
  const { sync, chat } = engine(t, { getConversation: async id => detail(id, options) });
  await finish(sync);
  const file = path.join(chat(), "conversation.json");
  const old = fs.readFileSync(file);
  for (const update of [{ completeness: "partial" }, { streaming: true }, { temporary: true }]) {
    options = update;
    const s = await finish(sync);
    assert.equal(s.skipped, 1);
    assert.equal(s.saved, 0);
    assert.deepEqual(fs.readFileSync(file), old);
  }
});

test("повтор cursor или offset не зацикливает сканирование", async t => {
  const { sync } = engine(t, { listProjects: async () => ({ items: [], nextCursor: "same" }) });
  assert.equal((await finish(sync)).lastError, "PAGINATION_STALLED");
  const second = engine(t, { listConversations: async offset => ({ items: [], nextOffset: offset }) });
  assert.equal((await finish(second.sync)).state, "failed");
});

test("401/403 останавливают проход, 404/423 не обходятся", async t => {
  for (const code of [401, 403, 404, 423]) {
    const { sync, calls } = engine(t, { getConversation: async () => { throw http(code); } });
    const s = await finish(sync);
    assert.equal(calls.filter(c => c.name === "getConversation").length, 1);
    if (code < 404) assert.equal(s.lastError, "AUTH_REQUIRED");
    else assert.equal(s.skipped, 1);
  }
});

test("429 соблюдает задержку и продолжает с прежнего места", async t => {
  let first = true;
  const { sync, calls, advance } = engine(t, {
    getConversation: async id => {
      if (first) { first = false; throw http(429, { retryAfterMs: 20000 }); }
      return detail(id);
    },
  });
  const s = await sync.run();
  assert.equal(s.state, "paused");
  assert.equal(s.lastError, "RATE_LIMITED");
  const count = calls.length;
  assert.equal((await sync.run({ resume: true })).state, "paused");
  assert.equal(calls.length, count);
  advance(20000);
  assert.equal((await sync.run({ resume: true })).saved, 1);
  assert.equal(calls.length, count + 1);
});

test("временная ошибка повторяется ограниченно, upstream retry не дублируется", async t => {
  let attempts = 0;
  const a = engine(t, { getConversation: async id => {
    if (++attempts < 3) throw http(503);
    return detail(id);
  } });
  assert.equal((await finish(a.sync)).saved, 1);
  assert.equal(attempts, 3);
  const b = engine(t, { getConversation: async () => { throw http(503, { upstreamRetried: true }); } });
  const s = await finish(b.sync);
  assert.equal(s.state, "paused");
  assert.equal(s.lastError, "HTTP_503");
  assert.equal(b.calls.filter(c => c.name === "getConversation").length, 1);
  assert.doesNotMatch(JSON.stringify(s), /Конфиденциальная/);
});

test("смена аккаунта во время запроса, даже с возвратом, запрещает публикацию", async t => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const e = engine(t, { getConversation: async id => {
    entered();
    await new Promise(resolve => { release = resolve; });
    return detail(id);
  } });
  const pending = e.sync.run();
  await started;
  e.switchTo(other);
  e.switchTo(identity);
  release();
  const s = await pending;
  assert.equal(s.state, "cancelled");
  assert.equal(s.lastError, "ACCOUNT_CHANGED");
  assert.equal(e.store.getRevision(identity, "chat-1").exists, false);
  assert.equal(e.listenerCount(), 0);
});

test("смена аккаунта между порциями запрещает resume, отключение очищает план", async t => {
  const e = engine(t, {}, { pageBudget: 1 });
  assert.equal((await e.sync.run()).state, "paused");
  e.switchTo(other);
  assert.equal(e.sync.getStatus().state, "cancelled");
  assert.equal((await e.sync.run({ resume: true })).lastError, "NO_RESUMABLE_SCAN");
  e.sync.disable();
  assert.equal(e.listenerCount(), 0);
  assert.equal((await e.sync.run()).state, "disabled");
});

test("внешняя отмена и повторный параллельный запуск", async t => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const controller = new AbortController();
  const e = engine(t, { getConversation: async id => {
    entered(); await new Promise(resolve => { release = resolve; }); return detail(id);
  } });
  const pending = e.sync.run({ signal: controller.signal });
  await started;
  await assert.rejects(e.sync.run(), { code: "SYNC_BUSY" });
  controller.abort();
  release();
  assert.equal((await pending).state, "cancelled");
  assert.equal(e.store.getRevision(identity, "chat-1").exists, false);
});

test("проект с неоднозначной принадлежностью не публикуется", async t => {
  const e = engine(t, {
    listProjects: async () => ({ items: [{ id: "g-p-1" }, { id: "g-p-2" }], nextCursor: null }),
    listProjectConversations: async () => ({ items: [{ id: "chat-1" }], nextCursor: null }),
  });
  const s = await finish(e.sync);
  assert.equal(s.skipped, 1);
  assert.equal(s.fetched, 0);
});

test("два писателя не публикуют одновременно в одной области", t => {
  const { root, store, chat } = fixture(t);
  const second = new ArchiveStore({ root, now: fixed });
  let calls = 0;
  store.saveConversation(identity, detail(), () => {
    if (++calls === 3) {
      assert.throws(() => second.saveConversation(identity, detail()), { code: "ARCHIVE_BUSY" });
    }
  });
  assert.ok(calls >= 3);
  assert.ok(fs.existsSync(path.join(chat(), "conversation.json")));
  assert.equal(second.saveConversation(identity, detail()).changed, false);
});

test("жесткие лимиты страниц и записей останавливают незавершенный проход", async t => {
  const a = engine(t, { listConversations: async offset => ({ items: [{ id: String(offset) }], nextOffset: offset + 1 }) }, { maxTotalPages: 2 });
  const first = await finish(a.sync);
  assert.equal(first.lastError, "PAGE_LIMIT");
  assert.equal(first.scanFinished, false);
  assert.equal(first.saved, 0);
  const b = engine(t, { listConversations: async () => ({ items: [{ id: "a" }, { id: "b" }], nextOffset: null }) }, { maxRecords: 1 });
  const second = await finish(b.sync);
  assert.equal(second.state, "failed");
  assert.equal(second.scanFinished, false);
});

test("429 без Retry-After выдерживает безопасную паузу", async t => {
  const e = engine(t, { getConversation: async () => { throw http(429); } });
  const first = await e.sync.run();
  assert.equal(first.retryAt - e.clock(), 60000);
  const count = e.calls.length;
  e.advance(59999);
  assert.equal((await e.sync.run({ resume: true })).lastError, "RATE_LIMITED");
  assert.equal(e.calls.length, count);
});

test("статус другой учетной записи и произвольный код ошибки не раскрываются", async t => {
  const e = engine(t);
  assert.equal((await finish(e.sync)).saved, 1);
  e.switchTo(other);
  assert.equal(e.sync.getStatus().saved, 0);
  assert.equal(e.sync.getStatus().lastSuccessfulAt, null);
  const f = engine(t, { getConversation: async () => { throw Object.assign(new Error("secret"), { code: "PRIVATE_VALUE" }); } });
  assert.equal((await finish(f.sync)).lastError, "SYNC_ERROR");
});

test("сохранение той же ревизии в новом проекте требует повторной загрузки", async t => {
  let projectId = "g-p-1";
  const e = engine(t, {
    listConversations: async (_, { archived }) => ({ items: archived ? [] : [{ id: "chat-1", projectId, revision: "r1", revisionTrusted: true }], nextOffset: null }),
    getConversation: async (id, context) => detail(id, { projectId: context.projectId }),
  });
  assert.equal((await finish(e.sync)).saved, 1);
  projectId = "g-p-2";
  assert.equal((await finish(e.sync)).saved, 1);
  assert.equal(e.store.getRevision(identity, "chat-1").projectId, "g-p-2");
});

test("порядок полей облачного JSON не влияет на дедупликацию", t => {
  const { store } = fixture(t);
  const original = detail();
  store.saveConversation(identity, original);
  const reordered = detail();
  reordered.payload = Object.fromEntries(Object.entries(reordered.payload).reverse());
  assert.equal(store.saveConversation(identity, reordered).changed, false);
});


test("экспорт использует штатный текст сложного ответа без выполнения кода", () => {
  const d = detail();
  const a = d.payload.mapping.a.message;
  a.content.parts = ["<card>Сырая разметка</card>"];
  a.metadata = { model_dil_v2: { fallbackMarkdownVersion: 1, fallbackMarkdown: "**Читаемый ответ**",
    code: "throw new Error('нельзя выполнять')" } };
  const s = m.makeSnapshot(identity, d, fixed);
  const md = m.renderMarkdown(s, "hash");
  assert.match(md, /\*\*Читаемый ответ\*\*/);
  assert.doesNotMatch(md, /Сырая разметка|нельзя выполнять/);
  assert.equal(s.payload.mapping.a.message.metadata.model_dil_v2.code, a.metadata.model_dil_v2.code);
  a.metadata.model_dil_v2.fallbackMarkdownVersion = 2;
  assert.match(m.renderMarkdown(m.makeSnapshot(identity, d, fixed), "hash"), /Сырая разметка/);
});

test("служебные типы и анализ не попадают в читаемую историю", () => {
  for (const type of ["thoughts", "reasoning_recap", "reasoning"]) {
    const d = detail();
    d.payload.mapping.a.message.content = { content_type: type, text: "Служебное" };
    const s = m.makeSnapshot(identity, d, fixed);
    const md = m.renderMarkdown(s, "hash");
    assert.doesNotMatch(md, /Служебное|Неподдерживаемый тип|## Ассистент/);
    assert.equal(s.payload.mapping.a.message.content.text, "Служебное");
  }
  const d = detail();
  d.payload.mapping.a.message.channel = "analysis";
  assert.doesNotMatch(m.renderMarkdown(m.makeSnapshot(identity, d, fixed), "hash"), /Ответ/);
});

test("локальное перестроение представлений сохраняет байты JSON и изоляцию аккаунтов", t => {
  const { store, chat, account } = fixture(t);
  const d = detail();
  d.payload.mapping.a.message.metadata = { model_dil_v2: {
    fallbackMarkdownVersion: 1, fallbackMarkdown: "Новый экспорт",
  } };
  store.saveConversation(identity, d);
  store.saveConversation(other, detail());
  const canonical = path.join(chat(), "conversation.json");
  const original = fs.readFileSync(canonical);
  const inode = fs.statSync(canonical).ino;
  fs.writeFileSync(path.join(chat(), "conversation.md"), "Старый экспорт");
  const otherMd = path.join(chat("chat-1", other), "conversation.md");
  fs.writeFileSync(otherMd, "Другой аккаунт");
  const key = m.identityKey(identity);
  assert.deepEqual(store.rebuildDerived(key), { conversations: 1, projects: 0 });
  assert.match(fs.readFileSync(path.join(chat(), "conversation.md"), "utf8"), /Новый экспорт/);
  assert.equal(fs.readFileSync(otherMd, "utf8"), "Другой аккаунт");
  assert.deepEqual(fs.readFileSync(canonical), original);
  assert.equal(fs.statSync(canonical).ino, inode);
  assert.throws(() => store.rebuildDerived("../"), { code: "INVALID_ACCOUNT_KEY" });
  assert.throws(() => store.rebuildDerived("0".repeat(64)), { code: "ACCOUNT_NOT_FOUND" });
  fs.writeFileSync(path.join(account(), ".writer.lock"), "");
  assert.throws(() => store.rebuildDerived(key), { code: "ARCHIVE_BUSY" });
});

test("CLI перестроения принимает только ключ и не выводит содержимое ошибок", () => {
  const { main } = require("./rebuild-derived.js");
  const messages = [];
  const print = value => messages.push(value);
  let called = 0;
  const store = { rebuildDerived() { called++; throw new Error("Секретные данные"); } };
  assert.equal(main(["--account", "../"], { store, print, report: print }), 2);
  assert.equal(called, 0);
  assert.equal(main(["--account", "a".repeat(64)], { store, print, report: print }), 1);
  assert.equal(called, 1);
  assert.doesNotMatch(messages.join("\n"), /Секретные данные/);
});


test("ошибка HTTP сохраняет позицию после успешной записи и возобновляется явно", async t => {
  let failed = false;
  const e = engine(t, {
    listConversations: async (_, {archived}) => ({items: archived ? [] : [{id:"chat-1"},{id:"chat-2"},{id:"chat-3"}],nextOffset:null}),
    getConversation: async id => {
      if(id==="chat-2"&&!failed){failed=true;throw http(500,{upstreamRetried:true,stage:"DETAIL"});}
      return detail(id);
    }
  });
  const first=await finish(e.sync);
  assert.equal(first.state,"paused");
  assert.equal(first.lastError,"HTTP_500");
  assert.equal(first.errorStage,"DETAIL");
  assert.equal(first.processed,1);
  assert.equal(first.saved,1);
  const resumed=await e.sync.run({resume:true});
  assert.equal(resumed.scanFinished,true);
  assert.equal(resumed.saved,3);
  assert.equal(resumed.processed,3);
  assert.deepEqual(e.calls.filter(c=>c.name==="getConversation").map(c=>c.args[0]),["chat-1","chat-2","chat-2","chat-3"]);
});

test("дозагрузка без сверки не скачивает существующий снимок, но проверяет привязку проекта", async t => {
  const e=engine(t,{
    listConversations:async(_, {archived})=>({items:archived?[]:[{id:"chat-1"},{id:"chat-2",projectId:"g-p-new"},{id:"chat-3"}],nextOffset:null}),
    getConversation:async(id,context)=>detail(id,{projectId:context.projectId}),
  });
  e.store.saveConversation(identity,detail("chat-1"));
  e.store.saveConversation(identity,detail("chat-2",{projectId:"g-p-old"}));
  const result=await e.sync.run({missingOnly:true});
  assert.equal(result.scanFinished,true);
  assert.equal(result.alreadyPresent,1);
  assert.equal(result.saved,2);
  assert.equal(result.unchanged,0);
  assert.equal(result.lastSuccessfulAt,null);
  assert.deepEqual(e.calls.filter(c=>c.name==="getConversation").map(c=>c.args[0]),["chat-2","chat-3"]);
  assert.equal(e.store.getRevision(identity,"chat-2").projectId,"g-p-new");
});

test("локальная диагностика обнаруживает рассогласование и восстановление без изменения канонического JSON",t=>{
  const {store,account,chat}=fixture(t),key=m.identityKey(identity);
  store.saveConversation(identity,detail());
  const file=path.join(chat(),"conversation.json"),original=fs.readFileSync(file);
  assert.equal(store.inspectDerived(key).healthy,true);
  const indexFile=path.join(account(),"index.json"),index=JSON.parse(fs.readFileSync(indexFile));
  delete index.conversations[m.hash("chat-1")];
  index.conversations[m.hash("missing")]={title:"Устаревший"};
  fs.writeFileSync(indexFile,JSON.stringify(index));
  fs.unlinkSync(path.join(chat(),"metadata.json"));fs.writeFileSync(path.join(chat(),"conversation.md"),"Устаревшее представление");
  const indexBefore=fs.readFileSync(indexFile),r=store.inspectDerived(key);
  assert.equal(r.healthy,false);assert.equal(r.missingIndexEntries,1);assert.equal(r.orphanIndexEntries,1);
  assert.equal(r.missingMetadata,1);assert.equal(r.mismatchedMarkdown,1);
  assert.deepEqual(fs.readFileSync(indexFile),indexBefore);assert.deepEqual(fs.readFileSync(file),original);
  store.rebuildDerived(key);assert.equal(store.inspectDerived(key).healthy,true);assert.deepEqual(fs.readFileSync(file),original);
});
test("локальная диагностика не создает аккаунт, не удаляет lock и отклоняет поврежденный оригинал",t=>{
  const {store,root,account,chat}=fixture(t),key=m.identityKey(identity);
  assert.throws(()=>store.inspectDerived(key),{code:"ACCOUNT_NOT_FOUND"});assert.deepEqual(fs.readdirSync(root),[]);
  store.saveConversation(identity,detail());const lock=path.join(account(),".writer.lock");fs.writeFileSync(lock,"",{mode:0o600});
  assert.throws(()=>store.inspectDerived(key),{code:"ARCHIVE_BUSY"});assert.ok(fs.existsSync(lock));fs.unlinkSync(lock);
  const file=path.join(chat(),"conversation.json");const broken=JSON.parse(fs.readFileSync(file));broken.payload.title="Подмена";fs.writeFileSync(file,JSON.stringify(broken));
  assert.throws(()=>store.inspectDerived(key),{code:"ARCHIVE_INTEGRITY"});
});
test("CLI check сообщает только агрегаты и отдельный код рассогласования",()=>{
  const {main}=require("./rebuild-derived.js"),key="a".repeat(64),lines=[];
  const opts={store:{inspectDerived(k,progress){assert.equal(k,key);progress(50);return {healthy:false,missingIndexEntries:1};},
    rebuildDerived(){assert.fail("Запись в режиме проверки");}},print:x=>lines.push(x),report:x=>lines.push(x)};
  assert.equal(main(["--account",key,"--check"],opts),3);assert.deepEqual(lines,["Проверено записей: 50",JSON.stringify({healthy:false,missingIndexEntries:1})]);
});
