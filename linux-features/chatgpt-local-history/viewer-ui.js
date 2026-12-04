"use strict";

const HTML = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Локальная история ChatGPT</title><link rel="stylesheet" href="/viewer.css"><script defer src="/viewer.js"></script></head><body><header><strong>Локальная история ChatGPT</strong><span>Только чтение - локальные данные</span></header><main><aside><form id="filters"><label for="search">Поиск по названию</label><div class="row"><input id="search" maxlength="200" placeholder="Найти чат"><button>Найти</button></div><label for="project">Проект</label><select id="project"><option value="">Все проекты</option><option value="none">Вне проектов</option></select></form><div id="catalog-status" role="status"></div><nav id="catalog"></nav><div class="row paging"><button id="catalog-prev">Назад</button><button id="catalog-next">Далее</button><button id="refresh">Обновить</button></div></aside><section id="reader"><div id="empty">Выбери беседу в списке слева.</div><div id="chat" hidden><div class="chat-head"><h1 id="title"></h1><p id="details"></p><label for="branch">Ветка беседы</label><select id="branch"></select><p id="branch-note"></p><div class="row paging"><button id="prev">Назад</button><span id="position"></span><button id="next">Далее</button></div></div><div id="messages"></div><div class="row paging"><button id="prev-bottom">Назад</button><button id="next-bottom">Далее</button></div></div><div id="error" role="alert"></div></section></main></body></html>';

const CSS = ':root{color-scheme:light dark;font:15px/1.6 system-ui,sans-serif;--line:color-mix(in srgb,CanvasText 15%,Canvas);--muted:color-mix(in srgb,CanvasText 65%,Canvas);--surface:color-mix(in srgb,CanvasText 5%,Canvas)}*{box-sizing:border-box}body{margin:0;background:Canvas;color:CanvasText}header{height:56px;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line);gap:10px}header span,#details,#branch-note,#catalog-status{font-size:13px;color:var(--muted)}main{display:grid;grid-template-columns:minmax(240px,28%) minmax(0,1fr);height:calc(100vh - 56px)}aside{border-right:1px solid var(--line);padding:16px;display:flex;flex-direction:column;min-height:0;gap:12px}form{display:grid;gap:7px}label{font-size:13px;color:var(--muted)}.row{display:flex;gap:8px;align-items:center}.row input{min-width:0;flex:1}button,input,select{font:inherit;color:inherit;background:Canvas;border:1px solid var(--line);border-radius:8px;padding:6px 10px}select{max-width:100%}button{cursor:pointer}button:disabled{opacity:.45;cursor:default}button:hover:not(:disabled),button[aria-current=true]{background:var(--surface)}nav{overflow:auto;flex:1}nav button{display:block;width:100%;text-align:left;border:0;margin:2px 0;overflow-wrap:anywhere}nav small{display:block;color:var(--muted);font-size:12px}#reader{overflow:auto;min-width:0;padding:24px clamp(16px,4vw,70px)}.chat-head{border-bottom:1px solid var(--line);padding-bottom:14px}h1{font-size:23px;margin:0 0 6px;overflow-wrap:anywhere}h2,h3,h4{line-height:1.35}article{margin:24px 0;overflow-wrap:anywhere}article.user{background:var(--surface);border-radius:14px;padding:14px 18px;margin-left:12%}article.assistant{padding:0 4px}article header{height:auto;justify-content:space-between;padding:0 0 6px;border:0;font-size:12px;color:var(--muted)}article p{margin:8px 0;white-space:pre-wrap}pre{overflow:auto;white-space:pre-wrap;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:12px}code{font:0.91em ui-monospace,monospace;background:var(--surface);border-radius:4px}pre code{background:none}table{border-collapse:collapse;display:block;max-width:100%;overflow:auto;margin:12px 0}td,th{border:1px solid var(--line);padding:7px 10px;text-align:left}blockquote{border-left:3px solid var(--line);padding-left:12px;margin:8px 0;color:var(--muted)}.notice{color:var(--muted);font-size:13px}#error{color:#c24c45;margin:12px 0;white-space:pre-wrap}.paging{flex-wrap:wrap}#position{font-size:13px;color:var(--muted)}[hidden]{display:none!important}';

// Собственный ограниченный рендерер. Только textContent/createElement.
// Нет HTML из архива, внешних ссылок, загрузки медиа или исполнения компонентов.
function viewerScript() {
  const $ = id => document.getElementById(id);
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function inline(target, value) {
    // Ссылки отображаются текстом, в том числе URL. Не создаем активные href.
    const re = /(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|~~[^~\n]+~~)/g;
    let last = 0;
    for (const match of value.matchAll(re)) {
      target.append(document.createTextNode(value.slice(last, match.index)));
      const s = match[0];
      const width = s.startsWith("**") || s.startsWith("__") || s.startsWith("~~") ? 2 : 1;
      const tag = s.charCodeAt(0) === 96 ? "code" : s.startsWith("~~") ? "s" : width === 2 ? "strong" : "em";
      target.append(el(tag, s.slice(width, -width)));
      last = match.index + s.length;
    }
    target.append(document.createTextNode(value.slice(last)));
  }
  function markdown(target, value) {
    const lines = value.replace(/\r\n/g, "\n").split("\n");
    const tableRow = line => line.trim().replace(/^\||\|$/g, "").split("|").map(s => s.trim());
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const fence = line.match(/^\s{0,3}(\x60{3,}|~{3,})/);
      if (fence) {
        const body = [];
        const end = new RegExp("^\\s{0,3}" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
        i++;
        while (i < lines.length && !end.test(lines[i])) body.push(lines[i++]);
        if (i < lines.length) i++;
        const pre = el("pre"); pre.append(el("code", body.join("\n"))); target.append(pre); continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.+)$/);
      if (heading) {
        const h = el("h" + Math.min(6, heading[1].length + 1)); inline(h, heading[2]); target.append(h); i++; continue;
      }
      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { target.append(el("hr")); i++; continue; }
      if (line.includes("|") && i + 1 < lines.length &&
          /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i+1])) {
        const table = el("table"), head = el("thead"), row = el("tr"), body = el("tbody");
        for (const cell of tableRow(line)) { const th = el("th"); inline(th, cell); row.append(th); }
        head.append(row); table.append(head, body); i += 2;
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const tr = el("tr");
          for (const cell of tableRow(lines[i++])) { const td = el("td"); inline(td, cell); tr.append(td); }
          body.append(tr);
        }
        target.append(table); continue;
      }
      const list = line.match(/^\s*([-*+]|\d+[.)])\s+(.+)$/);
      if (list) {
        const ordered = /^\d/.test(list[1]);
        const root = el(ordered ? "ol" : "ul");
        while (i < lines.length) {
          const match = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.+)$/);
          if (!match || /^\d/.test(match[1]) !== ordered) break;
          const li = el("li"); inline(li, match[2]); root.append(li); i++;
        }
        target.append(root); continue;
      }
      if (/^\s*>/.test(line)) {
        const quote = el("blockquote");
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          const p = el("p"); inline(p, lines[i++].replace(/^\s*>\s?/, "")); quote.append(p);
        }
        target.append(quote); continue;
      }
      const p = el("p");
      inline(p, line); target.append(p); i++;
    }
  }
  let catalogOffset = 0, selected = null, page = null, busy = false, catalogData = null;
  function controls() {
    $("catalog-prev").disabled = busy || !catalogData || catalogOffset === 0;
    $("catalog-next").disabled = busy || !catalogData || catalogOffset + catalogData.pageSize >= catalogData.total;
    $("refresh").disabled = busy;
    $("project").disabled = busy; $("search").disabled = busy;
    $("branch").disabled = busy || !page;
    for (const id of ["prev","prev-bottom"]) $(id).disabled = busy || !page || page.offset === 0;
    for (const id of ["next","next-bottom"]) $(id).disabled = busy || !page || page.offset + page.pageSize >= page.total;
    for (const button of $("catalog").querySelectorAll("button")) button.disabled = busy;
  }
  const errors = {
    INDEX_UNAVAILABLE: "Индекс отсутствует или поврежден. Перестрой производные файлы после остановки синхронизации.",
    CHAT_NOT_FOUND: "Локальный снимок не найден. Обнови каталог.",
    ACCOUNT_CHANGED: "Аккаунт изменился. Окно закрывается.",
    ARCHIVE_INTEGRITY: "Контрольная сумма снимка не совпадает. Чтение отменено.",
    VIEWER_BUSY: "Дождись завершения текущего чтения.",
    PAYLOAD_LIMIT: "Превышено ограничение размера снимка.",
  };
  async function get(path, params) {
    const reply = await fetch(path + "?" + new URLSearchParams(params), { method: "GET", cache: "no-store", credentials: "omit" });
    const data = await reply.json();
    if (!data.ok) throw Error(errors[data.code] || ("Ошибка чтения: " + data.code));
    return data.value;
  }
  async function run(work) {
    if (busy) return;
    busy = true; $("error").textContent = ""; controls();
    try { await work(); }
    catch (error) { $("error").textContent = error.message || "Не удалось прочитать архив."; }
    finally { busy = false; controls(); }
  }
  function date(value) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("ru-RU");
  }
  async function list(offset) {
    const result = await get("/api/catalog", { offset, search: $("search").value, project: $("project").value });
    catalogData = result; catalogOffset = result.offset;
    const project = $("project").value;
    $("project").replaceChildren(el("option", "Все проекты"), el("option", "Вне проектов"));
    $("project").options[0].value = ""; $("project").options[1].value = "none";
    for (const row of result.projects) {
      const option = el("option", row.title); option.value = row.id; $("project").append(option);
    }
    if ([...$("project").options].some(o => o.value === project)) $("project").value = project;
    $("catalog-status").textContent = result.total ? (result.offset + 1) + "-" + Math.min(result.offset + result.pageSize, result.total) + " из " + result.total : "Нет сохраненных бесед";
    $("catalog").replaceChildren();
    for (const row of result.items) {
      const button = el("button", row.title);
      button.setAttribute("aria-current", String(row.key === selected));
      if (row.project) button.append(el("small", row.project));
      button.append(el("small", date(row.capturedAt)));
      button.addEventListener("click", () => void run(async () => {
        await read(row.key, "", 0);
        for (const node of $("catalog").querySelectorAll("button")) node.setAttribute("aria-current", String(node === button));
      }));
      $("catalog").append(button);
    }
  }
  async function read(key, branch, offset) {
    const result = await get("/api/page", branch ? { key, branch, offset } : { key, offset });
    selected = key; page = result; $("empty").hidden = true; $("chat").hidden = false;
    $("title").textContent = result.title;
    $("details").textContent = "Снимок: " + date(result.capturedAt) + " | Записи ответов инструментов: " + result.tools +
      ", без текста результата: " + result.missingTools;
    $("branch").replaceChildren();
    for (const row of result.branches) {
      const option = el("option", row.label); option.value = row.id; $("branch").append(option);
    }
    $("branch").value = result.branch;
    $("branch-note").textContent = result.branchCount > result.branches.length ?
      "Показано " + result.branches.length + " из " + result.branchCount + " веток." : "";
    $("position").textContent = result.total ? (result.offset + 1) + "-" + Math.min(result.offset + result.pageSize, result.total) + " из " + result.total : "Нет видимых сообщений";
    $("messages").replaceChildren();
    for (const message of result.messages) {
      const article = el("article", undefined, message.role);
      const head = el("header", message.role === "user" ? "Пользователь" : "Ассистент");
      if (message.text) {
        const copy = el("button", "Копировать");
        copy.addEventListener("click", async () => {
          try { await navigator.clipboard.writeText(message.text); copy.textContent = "Скопировано"; }
          catch { copy.textContent = "Выдели текст вручную"; }
        });
        head.append(copy);
      }
      article.append(head);
      if (message.format === "markdown") markdown(article, message.text);
      else article.append(el("p", message.text));
      if (message.structured) article.append(el("p", "Интерактивный ответ: текстовое представление.", "notice"));
      if (message.attachments) article.append(el("p", "Нетекстовые части: " + message.attachments + ". Данные ресурса в JSON.", "notice"));
      if (message.unsupported) article.append(el("p", "Тип содержимого пока не поддерживается.", "notice"));
      if (message.truncated) article.append(el("p", "Длинное сообщение сокращено при просмотре. Полный текст сохранен в JSON.", "notice"));
      $("messages").append(article);
    }
    $("reader").scrollTop = 0;
  }
  $("filters").addEventListener("submit", event => { event.preventDefault(); void run(() => list(0)); });
  $("project").addEventListener("change", () => void run(() => list(0)));
  $("refresh").addEventListener("click", () => void run(() => list(0)));
  $("catalog-prev").addEventListener("click", () => void run(() => list(Math.max(0,catalogOffset-catalogData.pageSize))));
  $("catalog-next").addEventListener("click", () => void run(() => list(catalogOffset+catalogData.pageSize)));
  $("branch").addEventListener("change", () => void run(() => read(selected, $("branch").value, 0)));
  for (const id of ["prev","prev-bottom"]) $(id).addEventListener("click", () => void run(() => read(selected, page.branch, Math.max(0,page.offset-page.pageSize))));
  for (const id of ["next","next-bottom"]) $(id).addEventListener("click", () => void run(() => read(selected, page.branch, page.offset+page.pageSize)));
  controls(); void run(() => list(0));
}

module.exports = { HTML, CSS, viewerScript };
