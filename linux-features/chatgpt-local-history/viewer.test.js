"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const m = require("./archive-model.js");
const { ArchiveStore } = require("./archive-store.js");
const { createArchiveWorkerStore } = require("./archive-worker.js");
const { workerSource, applyPreload } = require("./patch.js");
const { catalog, conversationPage, messageView } = require("./viewer-model.js");
const { createViewerService, allowedUrl, ORIGIN, CSP } = require("./viewer-service.js");
const { viewerScript } = require("./viewer-ui.js");

const identity = { accountId: "test-account", userId: "test-user" };
const other = { ...identity, userId: "other-user" };
function detail(id = "chat") {
  return { conversationId: id, projectId: "g-p-regular", completeness: "full",
    temporary: false, streaming: false, payload: { conversation_id: id, title: "Тестовая беседа",
      gizmo_id: "g-p-regular", current_node: "a", mapping: {
        root: { id: "root", parent: null, children: ["u"], message: null },
        u: { id: "u", parent: "root", children: ["tool", "b"], message: { id: "u", author: { role: "user" },
          content: { content_type: "multimodal_text", parts: ["Вопрос", { asset_pointer: "remote-image" }] } } },
        tool: { id: "tool", parent: "u", children: ["a"], message: { id: "tool", author: { role: "tool" },
          content: { content_type: "code", text: "" } } },
        a: { id: "a", parent: "tool", children: [], message: { id: "a", author: { role: "assistant" },
          content: { content_type: "text", parts: ["Сырая разметка"] },
          metadata: { model_dil_v2: { fallbackMarkdownVersion: 1, fallbackMarkdown: "**Ответ**",
            code: "throw new Error('нельзя выполнять')" } } } },
        b: { id: "b", parent: "u", children: [], message: { id: "b", author: { role: "assistant" },
          content: { content_type: "text", parts: ["Альтернативный ответ"] } } },
      } } };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-viewer-"));
  const store = new ArchiveStore({ root });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store, key: m.hash("chat"), canonical: path.join(root, "v1", "accounts", m.identityKey(identity),
    "conversations", m.hash("chat"), "conversation.json") };
}

test("каталог без записи, поиск, проекты, изоляция и проверка канонического снимка", t => {
  const f = fixture(t);
  assert.equal(catalog(f.store.viewerIndex(identity)).total, 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
  f.store.saveConversation(identity, detail());
  f.store.saveProject(identity, { id: "g-p-regular", title: "Проект" });
  assert.equal(catalog(f.store.viewerIndex(other)).total, 0);
  assert.equal(catalog(f.store.viewerIndex(identity), { search: "тестовая" }).items[0].project, "Проект");
  assert.equal(catalog(f.store.viewerIndex(identity), { project: "none" }).total, 0);
  assert.equal(catalog(f.store.viewerIndex(identity), { project: "g-p-regular" }).total, 1);
  assert.equal(catalog(f.store.viewerIndex(identity), { offset: 50 }).items.length, 0);
  assert.throws(() => f.store.viewerSnapshot(other, f.key), { code: "CHAT_NOT_FOUND" });
  assert.throws(() => f.store.viewerSnapshot(identity, "../"), { code: "INVALID_ARCHIVE_ENTRY" });
  assert.throws(() => catalog(f.store.viewerIndex(identity), { offset: -1 }), { code: "INVALID_PAGE" });
  const raw = fs.readFileSync(f.canonical);
  const original = JSON.parse(raw);
  assert.equal(f.store.viewerSnapshot(identity, f.key).conversationId, "chat");
  assert.deepEqual(fs.readFileSync(f.canonical), raw);
  original.payload.title = "Подмена";
  fs.writeFileSync(f.canonical, JSON.stringify(original));
  assert.throws(() => f.store.viewerSnapshot(identity, f.key), { code: "ARCHIVE_INTEGRITY" });
});

test("выбор ветки не изменяет current_node, данные сложного ответа не исполняются", () => {
  const snapshot = m.makeSnapshot(identity, detail());
  const page = conversationPage(snapshot);
  assert.equal(page.total, 2);
  assert.equal(page.branchCount, 2);
  assert.equal(page.messages[0].attachments, 1);
  assert.equal(page.messages[1].text, "**Ответ**");
  assert.equal(page.messages[1].structured, true);
  assert.equal(page.missingTools, 1);
  assert.doesNotMatch(JSON.stringify(page), /нельзя выполнять|remote-image|Сырая разметка/);
  const alternate = conversationPage(snapshot, { branch: "b" });
  assert.equal(alternate.messages[1].text, "Альтернативный ответ");
  assert.equal(alternate.tools, 0);
  assert.equal(snapshot.payload.current_node, "a");
  assert.throws(() => conversationPage(snapshot, { branch: "root" }), { code: "INVALID_BRANCH" });
  assert.throws(() => conversationPage(snapshot, { branch: "__proto__" }), { code: "INVALID_BRANCH" });
});

test("постраничная выдача длинной ветки и ограничение текста", () => {
  const d = detail();
  for (let i = 0; i < 50; i++) {
    const parent = d.payload.current_node;
    const id = "long-" + i;
    d.payload.mapping[parent].children.push(id);
    d.payload.mapping[id] = { id, parent, children: [], message: { id, author: { role: "assistant" },
      content: { content_type: "text", parts: ["Текст " + i] } } };
    d.payload.current_node = id;
  }
  const s = m.makeSnapshot(identity, d);
  const first = conversationPage(s), next = conversationPage(s, { offset: first.pageSize });
  assert.equal(first.total, 52);
  assert.equal(first.messages.length, 15);
  assert.equal(next.messages[0].text, "Текст 13");
  const huge = messageView({ author: { role: "user" }, content: {
    content_type: "text", parts: ["x".repeat(65535), "не помещается"] } });
  assert.equal(huge.truncated, true);
  assert.ok(huge.text.length <= 65536);
});

test("read-only worker не может писать и возвращает только страницу", async t => {
  const f = fixture(t);
  f.store.saveConversation(identity, detail());
  const worker = createArchiveWorkerStore({ identity, root: f.root, source: workerSource(), readOnly: true });
  t.after(() => worker.close());
  const result = await worker.viewerPage(identity, { key: f.key });
  assert.equal(result.total, 2);
  assert.equal(result.messages[1].text, "**Ответ**");
  await assert.rejects(worker.saveConversation(identity, detail("new")), { code: "INVALID_OPERATION" });
  await assert.rejects(worker.viewerCatalog(other, {}), { code: "ACCOUNT_CHANGED" });
  assert.equal(f.store.getRevision(identity, "new").exists, false);
  worker.revoke();
  await assert.rejects(worker.viewerPage(identity, { key: f.key }), { code: "ACCOUNT_CHANGED" });
});

test("изолированный сеанс обслуживает только локальные GET и закрывается при смене аккаунта", async t => {
  let protocolHandler, networkHandler, options, window;
  const f = fixture(t);
  f.store.saveConversation(identity, detail());
  const session = new EventEmitter();
  Object.assign(session, { setPermissionRequestHandler(fn) { this.permission = fn; },
    setPermissionCheckHandler(fn) { this.check = fn; },
    webRequest: { onBeforeRequest(fn) { networkHandler = fn; } },
    protocol: { handle(scheme, fn) { assert.equal(scheme, "https"); protocolHandler = fn; },
      unhandle() { protocolHandler = null; } },
    clearStorageData: async () => {} });
  class BrowserWindow extends EventEmitter {
    static fromWebContents() { return { isFocused: () => true }; }
    constructor(opts) {
      super(); options = opts; window = this;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = fn => { this.openHandler = fn; };
      this.dead = false;
    }
    isDestroyed() { return this.dead; }
    destroy() { this.dead = true; this.emit("closed"); }
    async loadURL(url) { assert.equal(url, ORIGIN + "/"); }
    show() {}
    focus() {}
  }
  const sender = new EventEmitter();
  sender.mainFrame = {}; sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let owner = identity, changed;
  const client = {
    captureRequestLifetime: () => () => {},
    getCachedAuthenticatedPrincipal: () => owner,
    registerInternalAuthenticatedPrincipalChangeHandler: fn => { changed = fn; return () => { changed = null; }; },
  };
  const service = createViewerService({ electron: { BrowserWindow,
    session: { fromPartition(partition) { assert.ok(!partition.startsWith("persist:")); return session; } } },
    verifySender: () => client, workerSource: workerSource(),
    makeStore: args => createArchiveWorkerStore({ ...args, root: f.root }) });
  t.after(async () => { window?.destroy(); await delay(50); });
  assert.deepEqual(await service.open(event, client), { ok: true });
  assert.equal(options.webPreferences.sandbox, true);
  assert.equal(options.webPreferences.nodeIntegration, false);
  assert.equal(options.webPreferences.preload, undefined);
  assert.equal(session.check(), false);
  assert.equal(session.check(window.webContents, "clipboard-read"), false);
  assert.equal(session.check(window.webContents, "clipboard-sanitized-write"), true);
  assert.equal(session.check({}, "clipboard-sanitized-write"), false);
  assert.deepEqual(window.openHandler(), { action: "deny" });
  const block = (url, method = "GET") => { let result; networkHandler({ url, method }, v => { result = v.cancel; }); return result; };
  assert.equal(block("https://example.org/"), true);
  assert.equal(block("file:///etc/passwd"), true);
  assert.equal(block(ORIGIN + "/api/page", "POST"), true);
  assert.equal(block(ORIGIN + "/api/page"), false);
  assert.equal(allowedUrl("https://local-history.invalid.evil.example/api/page"), false);
  const html = await protocolHandler(new Request(ORIGIN + "/"));
  assert.equal(html.headers.get("content-security-policy"), CSP);
  assert.match(await html.text(), /Локальная история ChatGPT/);
  const page = await protocolHandler(new Request(ORIGIN + "/api/page?key=" + f.key));
  assert.equal((await page.json()).value.messages[1].text, "**Ответ**");
  assert.equal((await protocolHandler(new Request("https://example.org/"))).status, 403);
  const old = protocolHandler;
  owner = other; changed();
  assert.equal(window.dead, true);
  assert.equal((await old(new Request(ORIGIN + "/api/catalog"))).status, 403);
});

test("код интерфейса синтаксически корректен и не содержит HTML-инъекции", () => {
  const script = viewerScript.toString();
  assert.doesNotThrow(() => new Function("(" + script + ")"));
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|eval\(/);
  assert.match(script, /textContent/);
  const preload = applyPreload('e.contextBridge.exposeInMainWorld("codexWindowType",t),e.contextBridge.exposeInMainWorld("electronBridge",n)');
  assert.match(preload, /openViewer:\(\)=>e\.ipcRenderer\.invoke\("community:local-history-v1","openViewer"\)/);
});


test("статические карточки и SVG читаются как дерево данных, без исполнения JS", () => {
  const { staticVisuals } = require("./viewer-visuals.js");
  const source = 'Текст\n<card gap={3}>\n<title size="lg">Заголовок</title>\n<row align="center"><badge color="success">Готово</badge><spacer/><box width="80%" height={3} background="#289458" radius="full"/></row>\n<svg viewBox="0 0 320 60" width="100%"><rect x={10} y={5} width="100" height={20} fill="#289458"/><text x="15" y="18" fill="currentColor">Число</text></svg>\n</card>\nТекст после';
  const blocks = staticVisuals([source]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].tag, "card");
  assert.equal(blocks[0].props.gap, 3);
  assert.equal(blocks[0].children[2].tag, "svg");
  assert.equal(blocks[0].children[2].children[0].props.x, 10);
  const d = detail();
  d.payload.mapping.a.message.content.parts = [source];
  const result = conversationPage(m.makeSnapshot(identity, d));
  assert.equal(result.messages[1].text, "**Ответ**");
  assert.equal(result.messages[1].visuals.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /нельзя выполнять/);
});

test("неподдержанные, динамические и опасные блоки не извлекаются", () => {
  const { staticVisuals } = require("./viewer-visuals.js");
  const rejected = [
    '<card><text>{window.location}</text></card>',
    '<card><button onClick={()=>fetch("https://example.org")}>Кнопка</button></card>',
    '<card><text onClick="alert(1)">Текст</text></card>',
    '<card><svg><script>alert(1)</script></svg></card>',
    '<svg viewBox="0 0 10 10"><image href="https://example.org/x"/></svg>',
    '<svg viewBox="0 0 10 10"><rect fill="url(https://example.org/x)"/></svg>',
    '<svg><foreignObject>Текст</foreignObject></svg>',
    '<card style="background:url(https://example.org)">Текст</card>',
    '<card><text>Незакрытый</card>',
    '{@body const [n,setN]=DIL.useState(1)}\n<card><title>Статическое название</title></card>',
    '<card><row gap={2+3}>Значение</row></card>',
    '~~~html\n<card><title>Пример</title></card>\n~~~',
    '<card>\n' + '<box>'.repeat(20) + 'Глубоко' + '</box>'.repeat(20) + '\n</card>',
    '<card>' + '<box/>'.repeat(321) + '</card>',
    '<card>' + 'x'.repeat(65536) + '</card>',
  ];
  for (const value of rejected) assert.deepEqual(staticVisuals([value]), [], value.slice(0, 100));
});
