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
  const js = await protocolHandler(new Request(ORIGIN + "/viewer.js"));
  const script = await js.text();
  assert.equal(js.headers.get("content-security-policy"), CSP);
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /function localExpressions\(/);
  assert.match(script, /function localInteractive\(/);
  assert.match(script, /function checklistRuntime\(/);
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


const { compileInteractive, localInteractive } = require("./viewer-interactive.js");
const { localExpressions } = require("./viewer-expressions.js");
const { safeSvgAttribute } = require("./viewer-visuals.js");
const local = localInteractive(localExpressions(), safeSvgAttribute);

const modelSource = [
  "Пример расчетной модели.",
  "{@body const [rate,setRate]=DIL.useState(7)}",
  "{@body const [ticks,setTicks]=DIL.useState(60)}",
  "{@body const vals=Array.from({length:60},(_,i)=>Math.floor((i+1)*rate/60)-Math.floor(i*rate/60))}",
  '<card gap={3}>',
  '<row><label>Расход</label><spacer/>**{rate} ед.**</row>',
  '<slider min={1} max={60} step={1} value={rate} onChange={setRate}/>',
  '<slider min={0} max={60} value={ticks} onChange={setTicks}/>',
  '<svg viewBox="0 0 320 66" width="100%">',
  '{#each vals as v,i}',
  '<rect x={5+i*5.2} y={17} width="4" height="28" rx="1" fill={i>=ticks?"#94a3b8":v>0?"#16a34a":"#64748b"} opacity={i>=ticks?.15:v>0?1:.22}/>',
  '{/each}',
  '<text x="5" y="61" fill="currentColor">0</text>',
  '<path d={' + "\x60M\x24{5+ticks*5.2} 7 V49\x60" + '} stroke="currentColor" strokeWidth="1.5"/>',
  '</svg>',
  '<grid columns={2}><grid-item><title>{Math.floor(rate*ticks/60)} ед.</title></grid-item>',
  '<grid-item><title>{rate*ticks%60}/60</title></grid-item></grid>',
  '</card>',
].join("\n");
function flatten(nodes) {
  return nodes.flatMap(n=>typeof n==="string"?[n]:[n,...flatten(n.children)]);
}

test("локальная модель расхода: два ползунка, вычисления и 60 динамических фигур", () => {
  const program=compileInteractive([modelSource]);
  assert.ok(program);
  const state=local.initial(program);
  const first=flatten(local.render(program,state));
  assert.equal(first.filter(n=>n.tag==="rect").length,60);
  assert.equal(first.filter(n=>n.tag==="rect"&&n.props.fill==="#16a34a").length,7);
  assert.equal(first.find(n=>n.tag==="path").props.d,"M317 7 V49");
  assert.ok(first.includes("7 ед."));
  const next=flatten(local.render(program,{rate:13,ticks:29}));
  assert.ok(next.includes("6 ед."));
  assert.ok(next.includes("17/60"));
  assert.equal(next.filter(n=>n.tag==="rect"&&n.props.fill==="#16a34a").length,6);
  assert.equal(next.find(n=>n.tag==="path").props.d,"M155.8 7 V49");
  assert.deepEqual({...state},{rate:7,ticks:60});
  assert.equal(next.filter(n=>n.tag==="slider")[0].props.binding,"rate");
  assert.throws(()=>local.render(program,{rate:100,ticks:29}));
});

test("логическое состояние переключателя и вычисляемая подпись", () => {
  const program=compileInteractive(['{@body const [enabled,setEnabled]=DIL.useState(false)}\n<card><checkbox checked={enabled} onChange={setEnabled}>Режим</checkbox><title>{enabled?"Вкл":"Выкл"}</title></card>']);
  assert.ok(program);
  assert.ok(flatten(local.render(program,local.initial(program))).includes("Выкл"));
  assert.ok(flatten(local.render(program,{enabled:true})).includes("Вкл"));
  assert.throws(()=>local.render(program,{enabled:1}));
});

test("worker передает ограниченное дерево, а не сохраненный программный код", async t => {
  const f=fixture(t),d=detail();
  d.payload.mapping.a.message.content.parts=[modelSource];
  f.store.saveConversation(identity,d);
  const worker=createArchiveWorkerStore({identity,root:f.root,source:workerSource(),readOnly:true});
  t.after(()=>worker.close());
  const page=await worker.viewerPage(identity,{key:f.key});
  const program=page.messages[1].interactive;
  assert.ok(program);
  assert.doesNotMatch(JSON.stringify(program),/DIL\.useState|=>|нельзя выполнять/);
  assert.equal(flatten(local.render(program,local.initial(program))).filter(n=>n.tag==="rect").length,60);
});

test("грамматика не допускает произвольный JS, свойства объектов и внешние действия", () => {
  const expr=localExpressions(),names=new Set(["rate"]);
  for(const s of ["fetch('https://example.org')","window.location","rate.constructor","Math.random()","Math['floor'](1)","rate=1","(()=>1)()","Array.from({length:1})","rate[0]","new Date()","1;2","1**2","globalThis","this","1/0"]) {
    assert.throws(()=>expr.evaluate(expr.parse(s,names),{rate:7},{steps:500}),undefined,s);
  }
  for(const input of [
    modelSource.replace("onChange={setRate}","onChange={v=>setRate(v)}"),
    modelSource.replace("onChange={setRate}","onChange={setTicks}"),
    modelSource.replace("length:60","length:121"),
    modelSource.replace('fill={i>=ticks?"#94a3b8":v>0?"#16a34a":"#64748b"}','fill={"url(https://example.org/x)"}'),
    modelSource.replace("<slider min={1}","<slider min={1} onClick={setRate}"),
    modelSource.replace("DIL.useState(7)","DIL.useState({})"),
    modelSource.replace("step={1}","step={0}"),
    "~~~html\n"+modelSource+"\n~~~",
  ]) assert.equal(compileInteractive([input]),null,input.slice(0,100));
});

test("ограничены глубина, объем вывода и число вычислительных операций", () => {
  const e=localExpressions();
  assert.throws(()=>e.parse("(".repeat(60)+"1"+")".repeat(60)));
  assert.throws(()=>e.evaluate(e.parse("1+2+3"),{}, {steps:2}));
  const huge=modelSource.replace("{/each}","{/each}".repeat(1)).replace("length:60","length:120")
    .replace("<rect x=", "<rect/><rect/><rect/><rect x=");
  assert.equal(compileInteractive([huge]),null);
  const failLater=compileInteractive(["{@body const [n,setN]=DIL.useState(1)}\n<card><slider min={0} max={10} value={n} onChange={setN}/><title>{1/n}</title></card>"]);
  assert.ok(failLater);
  assert.throws(()=>local.render(failLater,{n:0}));
});


const {compileChecklist,checklistRuntime}=require("./viewer-checklist.js");
const checklistSource=[
  "{@body const groups=[{name:\"Раздел A\",items:[\"Первый пункт\",\"Второй пункт\"]},{name:\"Раздел B\",items:[\"Третий пункт\"]}]}",
  "{@body const [done,setDone]=DIL.useState({})}",
  "<card gap={3}>",
  "<row>**Проверка**<spacer/><caption>{Object.values(done).filter(Boolean).length}/3</caption></row>",
  "{#each groups as group,i}",
  '<text weight="medium">{group.name}</text>',
  "{#each group.items as item,j}",
  '<checkbox checked={!!done['+"\x60\x24{i}-\x24{j}\x60"+']} onChange={v=>setDone(old=>({...old,['+"\x60\x24{i}-\x24{j}\x60"+']:v}))}>{item}</checkbox>',
  "{/each}",
  "{#if i===0}<divider/>{/if}",
  "{/each}",
  '<button block variant="outline" onClick={()=>GenUI.copy(groups.map((g,i)=>g.name+"\\n"+g.items.map((s,j)=>(done['+"\x60\x24{i}-\x24{j}\x60"+']?"OK: ":"Не проверено: ")+s).join("\\n")).join("\\n\\n"))}><icon name="copy" size="sm"/> Копировать результаты</button>',
  "</card>",
].join("\n");

test("сгруппированный чек-лист: независимые отметки и точный формат копирования",()=>{
  const model=compileChecklist([checklistSource]);
  assert.ok(model);
  assert.equal(model.total,3);
  assert.equal(model.title,"**Проверка**");
  const runtime=checklistRuntime(),state=runtime.initial(model);
  assert.deepEqual(runtime.progress(model,state),{done:0,total:3});
  state[0][1]=true;state[1][0]=true;
  assert.deepEqual(runtime.progress(model,state),{done:2,total:3});
  assert.equal(runtime.copyText(model,state),"Раздел A\nНе проверено: Первый пункт\nOK: Второй пункт\n\nРаздел B\nOK: Третий пункт");
  assert.deepEqual(runtime.initial(model),[[false,false],[false]]);
  assert.doesNotMatch(JSON.stringify(model),/GenUI|useState|=>/);
});

test("чек-лист без кнопки, независимые состояния и отказ произвольных действий",()=>{
  const model=compileChecklist([checklistSource.replace(/<button[^\n]+>\n/,"")]);
  assert.ok(model);assert.equal(model.copy,null);
  for(const s of [
    checklistSource.replace("GenUI.copy","GenUI.issueNewTurn"),
    checklistSource.replace("...old","...globalThis"),
    checklistSource.replace("]:v","]:true"),
    checklistSource.replace("filter(Boolean)","filter(fetch)"),
    checklistSource.replace("length}/3","length}/4"),
    checklistSource.replace("group.items as item,j","group.items as item,i"),
    checklistSource.replace('name:"Раздел A"','name:fetch("https://example.org")'),
    checklistSource.replace("onClick={()=>","onClick={()=>alert(1)||"),
    checklistSource.replace("DIL.useState({})","DIL.useState({x:true})"),
    "~~~html\n"+checklistSource+"\n~~~",
  ])assert.equal(compileChecklist([s]),null,s.slice(0,200));
});

test("read-only worker передает данные чек-листа без архивных callback",async t=>{
  const f=fixture(t),d=detail();
  d.payload.mapping.a.message.content.parts=[checklistSource];
  f.store.saveConversation(identity,d);
  const worker=createArchiveWorkerStore({identity,root:f.root,source:workerSource(),readOnly:true});
  t.after(()=>worker.close());
  const page=await worker.viewerPage(identity,{key:f.key}),model=page.messages[1].checklist;
  assert.equal(model.total,3);
  assert.equal(page.messages[1].interactive,null);
  assert.doesNotMatch(JSON.stringify(model),/GenUI|useState|=>|нельзя выполнять/);
});
