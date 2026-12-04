"use strict";

const crypto = require("node:crypto");
const m = require("./archive-model.js");
const { createArchiveWorkerStore } = require("./archive-worker.js");
const { HTML, CSS, viewerScript } = require("./viewer-ui.js");
const { localExpressions } = require("./viewer-expressions.js");
const { localInteractive } = require("./viewer-interactive.js");
const { checklistRuntime } = require("./viewer-checklist.js");
const { safeSvgAttribute } = require("./viewer-visuals.js");

const ORIGIN = "https://local-history.invalid";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; " +
  "base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; frame-ancestors 'none'";
const ERRORS = new Set(["ACCOUNT_CHANGED", "INDEX_UNAVAILABLE", "INVALID_PAGE", "INVALID_QUERY", "INVALID_BRANCH",
  "INVALID_ARCHIVE_ENTRY", "CHAT_NOT_FOUND", "ARCHIVE_INTEGRITY", "INVALID_SNAPSHOT", "UNSAFE_DIRECTORY",
  "UNSAFE_FILE", "PAYLOAD_LIMIT", "ARCHIVE_WORKER_FAILED", "INVALID_OPERATION", "EACCES"]);

function response(body, type, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": type, "Content-Security-Policy": CSP,
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } });
}
function json(value, status = 200) { return response(JSON.stringify(value), "application/json; charset=utf-8", status); }
function allowedUrl(value) {
  try {
    if (typeof value !== "string" || value.length > 8192) return false;
    const url = new URL(value);
    return url.origin === ORIGIN && !url.username && !url.password &&
      ["/", "/viewer.js", "/viewer.css", "/api/catalog", "/api/page"].includes(url.pathname);
  } catch { return false; }
}

function same(a, b) { return a?.accountId === b?.accountId && a?.userId === b?.userId; }

function createViewerService({ electron, verifySender, workerSource, makeStore = createArchiveWorkerStore }) {
  let entry = null;
  let opening = false;
  function check(item) {
    if (item.closed || entry !== item || item.sender.isDestroyed() ||
        item.sender.mainFrame !== item.frame || !same(item.identity, item.client.getCachedAuthenticatedPrincipal())) m.fail("ACCOUNT_CHANGED");
    try { item.lifetime(); } catch { m.fail("ACCOUNT_CHANGED"); }
  }
  async function dispose(item) {
    if (item.closed) return;
    item.closed = true;
    if (entry === item) entry = null;
    item.store?.revoke();
    try { item.stopPrincipal?.(); } catch {}
    if (item.onDestroyed) item.sender.removeListener("destroyed", item.onDestroyed);
    if (item.onNavigation) item.sender.removeListener("did-start-navigation", item.onNavigation);
    if (item.win && !item.win.isDestroyed()) item.win.destroy();
    // После закрытия запрещаем даже локальный origin и удаляем обработчик,
    // чтобы сеанс не удерживал снимок principal и worker.
    try { await item.inFlight; } catch {}
    try { await item.store?.close(); } catch {}
    try { item.session?.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true })); } catch {}
    try { item.session?.protocol.unhandle("https"); } catch {}
    try { await item.session?.clearStorageData(); } catch {}
  }
  function close(item) { void dispose(item).catch(() => {}); }
  async function serve(item, request) {
    if (!allowedUrl(request.url) || request.method !== "GET") return json({ ok: false, code: "INVALID_OPERATION" }, 403);
    try { check(item); } catch { close(item); return json({ ok: false, code: "ACCOUNT_CHANGED" }, 403); }
    const url = new URL(request.url);
    if (url.pathname === "/") return response(HTML, "text/html; charset=utf-8");
    if (url.pathname === "/viewer.css") return response(CSS, "text/css; charset=utf-8");
    if (url.pathname === "/viewer.js") return response("(" + viewerScript.toString() + ")((" + localInteractive.toString() + ")((" + localExpressions.toString() + ")(),(" + safeSvgAttribute.toString() + ")),(" + checklistRuntime.toString() + ")());", "text/javascript; charset=utf-8");
    if (item.inFlight) return json({ ok: false, code: "VIEWER_BUSY" }, 429);
    try {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (url.pathname === "/api/catalog") item.inFlight = item.store.viewerCatalog(item.identity, {
        offset, search: url.searchParams.get("search") ?? "", project: url.searchParams.get("project") ?? "",
      });
      else item.inFlight = item.store.viewerPage(item.identity, {
        offset, key: url.searchParams.get("key"), branch: url.searchParams.get("branch") ?? undefined,
      });
      const value = await item.inFlight;
      check(item);
      return json({ ok: true, value });
    } catch (error) {
      const code = ERRORS.has(error?.code) ? error.code : "VIEWER_FAILED";
      if (code === "ACCOUNT_CHANGED") close(item);
      return json({ ok: false, code }, 400);
    } finally { item.inFlight = null; }
  }

  async function open(event, client) {
    if (opening) m.fail("VIEWER_BUSY");
    if (entry && !entry.closed) {
      try {
        check(entry);
        if (entry.sender !== event.sender || entry.client !== client) m.fail("VIEWER_BUSY");
        entry.win.focus();
        return { ok: true };
      } catch (error) {
        if (error?.code === "VIEWER_BUSY") throw error;
        await dispose(entry);
      }
    }
    const principal = client.getCachedAuthenticatedPrincipal();
    if (typeof principal?.accountId !== "string" || typeof principal?.userId !== "string" ||
        typeof client.registerInternalAuthenticatedPrincipalChangeHandler !== "function") m.fail("AUTH_UNAVAILABLE");
    const parent = electron.BrowserWindow.fromWebContents(event.sender);
    if (!parent || !parent.isFocused()) m.fail("UNTRUSTED_WINDOW");
    const identity = { accountId: m.id(principal.accountId), userId: m.id(principal.userId) };
    opening = true;
    let item;
    try {
      const lifetime = client.captureRequestLifetime();
      item = { identity, client, lifetime, sender: event.sender, frame: event.senderFrame, closed: false, inFlight: null };
      entry = item;
      check(item);
      if (verifySender(event) !== client) m.fail("ACCOUNT_CHANGED");
      item.onDestroyed = () => close(item);
      item.onNavigation = (_event, _url, isInPlace, isMainFrame) => { if (!isInPlace && isMainFrame) close(item); };
      item.sender.once("destroyed", item.onDestroyed);
      item.sender.on("did-start-navigation", item.onNavigation);
      item.stopPrincipal = client.registerInternalAuthenticatedPrincipalChangeHandler(() => close(item));
      if (typeof item.stopPrincipal !== "function") m.fail("AUTH_UNAVAILABLE");
      check(item);
      item.store = makeStore({ identity, source: workerSource, readOnly: true, assertCurrent: () => check(item) });
      item.session = electron.session.fromPartition("community-local-history-" + crypto.randomUUID(), { cache: false });
      // Только запись обычного текста по кнопке копирования в нашем окне.
      // Чтение clipboard и все остальные разрешения запрещены.
      function clipboardAllowed(wc, permission) {
        if (permission !== "clipboard-sanitized-write" || !item.win || wc !== item.win.webContents) return false;
        try { check(item); return true; } catch { return false; }
      }
      item.session.setPermissionRequestHandler((wc, permission, callback) => callback(clipboardAllowed(wc, permission)));
      item.session.setPermissionCheckHandler((wc, permission) => clipboardAllowed(wc, permission));
      item.session.on("will-download", event => event.preventDefault());
      // Отдельный непостоянный session. HTTPS целиком перехватывается, запросы
      // к любому другому origin/схеме запрещены до создания окна.
      item.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedUrl(details.url) || details.method !== "GET" }));
      item.session.protocol.handle("https", request => serve(item, request));
      item.win = new electron.BrowserWindow({
        width: 1180, height: 820, minWidth: 680, minHeight: 420, show: false,
        title: "Локальная история ChatGPT", autoHideMenuBar: true,
        webPreferences: { session: item.session, sandbox: true, contextIsolation: true,
          nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
          webSecurity: true, webviewTag: false, devTools: false, spellcheck: false, navigateOnDragDrop: false },
      });
      const wc = item.win.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      for (const name of ["will-navigate", "will-redirect", "will-attach-webview"]) wc.on(name, event => event.preventDefault());
      wc.on("render-process-gone", () => close(item));
      item.win.once("closed", () => close(item));
      await item.win.loadURL(ORIGIN + "/");
      check(item);
      item.win.show();
      return { ok: true };
    } catch (error) {
      if (item) await dispose(item);
      throw error;
    } finally { opening = false; }
  }

  return { open };
}

module.exports = { createViewerService, allowedUrl, CSP, ORIGIN };
