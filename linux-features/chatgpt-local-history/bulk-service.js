"use strict";

const m = require("./archive-model.js");
const { setTimeout: delay } = require("node:timers/promises");
const { SyncEngine, validateCheckpoint } = require("./sync-engine.js");
const { createCloudAdapter } = require("./cloud-adapter.js");
const { createArchiveWorkerStore } = require("./archive-worker.js");

function matches(a, b) {
  return typeof a?.accountId === "string" && typeof a?.userId === "string" &&
    a.accountId === b?.accountId && a.userId === b?.userId;
}

function createBulkService({ electron, verifySender, contextFor, manualBusy, assertEligible, workerSource,
  makeStore = createArchiveWorkerStore, makeAdapter = createCloudAdapter, clock = Date.now, sleep = (ms, signal) => delay(ms, undefined, { signal }) }) {
  let session = null;
  let starting = false;
  let cooldown = 0;

  function busy() { return starting || Boolean(session && !session.finished); }

  function assertSession(entry) {
    if (entry.revoked || session !== entry || entry.sender.isDestroyed() ||
        entry.sender.mainFrame !== entry.frame || !entry.sender.getURL().startsWith("app://-/")) m.fail("ACCOUNT_CHANGED");
    try { entry.lifetime(); } catch { m.fail("ACCOUNT_CHANGED"); }
    if (!matches(entry.identity, entry.client.getCachedAuthenticatedPrincipal()) ||
        contextFor(entry.sender)?.getLocalAppServerClient?.() !== entry.client) m.fail("ACCOUNT_CHANGED");
  }

  function authorized(event, client, entry) {
    return entry && entry.sender === event.sender && entry.frame === event.senderFrame &&
      entry.client === client && matches(entry.identity, client.getCachedAuthenticatedPrincipal());
  }

  function status(event, client) {
    if (authorized(event, client, session)) {
      const current = session.revoked ? { ...session.engine.status, skipReasons: { ...session.engine.status.skipReasons } } : session.engine.getStatus();
      return { ...current, running: Boolean(session.run || session.closing || session.checkpointing),
        pauseRequested: session.pauseRequested && Boolean(session.run), starting, ownsSession: true };
    }
    return { state: "idle", running: false, starting, ownsSession: false,
      anotherWindow: busy(), retryAt: cooldown > clock() ? cooldown : null };
  }

  async function finalize(entry) {
    if (entry.finished || entry.closing) return;
    entry.closing = true;
    for (const stop of [entry.stopPrincipal, entry.stopConnection]) {
      if (typeof stop === "function") { try { stop(); } catch {} }
    }
    entry.sender.removeListener("destroyed", entry.onDestroyed);
    entry.sender.removeListener("did-start-navigation", entry.onNavigation);
    try { await entry.store.close?.(); } finally {
      entry.closing = false;
      entry.finished = true;
    }
  }

  function revoke(entry, accountChanged = false) {
    if (!entry || entry.finished || entry.revoked) return;
    entry.revoked = true;
    entry.accountChanged = accountChanged;
    entry.waitController?.abort();
    entry.store.revoke?.();
    entry.engine.cancel();
    if (accountChanged) entry.engine.status.lastError = "ACCOUNT_CHANGED";
    if (!entry.run && !entry.checkpointing) void finalize(entry).catch(() => {});
  }

  function launch(entry, resume, continuous = false) {
    assertSession(entry);
    if (entry.run || entry.closing || entry.finished || entry.checkpointing) m.fail("ARCHIVE_BUSY");
    // Run starts synchronously, but IPC returns immediately. Progress is
    // exposed only through the dedicated status command.
    entry.pauseRequested = false;
    async function runBatches() {
      let result = await entry.engine.run({ resume, missingOnly: entry.missingOnly });
      cooldown = Math.max(cooldown, result.retryAt ?? 0);
      let attempts = 0, lastProcessed = result.processed, totalRetries = 0;
      while (continuous && !entry.revoked && !entry.pauseRequested && result.state === "paused") {
        if (result.processed > lastProcessed) { attempts = 0; lastProcessed = result.processed; }
        if (result.lastError) {
          const retryable = result.lastError === "RATE_LIMITED" || /^HTTP_5\d\d$/.test(result.lastError) ||
            ["FETCH_FAILED","FETCH_TIMEOUT","BODY_READ_FAILED","HTTP_408"].includes(result.lastError);
          if (!retryable || attempts >= 2 || totalRetries >= 12) break;
          attempts++; totalRetries++;
          const wait = Math.max(result.retryAt ?? 0, clock() + (result.lastError === "RATE_LIMITED" ? 60000 : 30000 * 2 ** (attempts - 1)));
          // Длительный Retry-After остается ручной паузой, не сокращается.
          if (wait - clock() > 600000) break;
          cooldown = Math.max(cooldown, wait);
          entry.engine.retryAt = wait;
          entry.engine.status.retryAt = wait;
          await entry.engine.checkpoint();
          if (entry.revoked || entry.pauseRequested) break;
          const controller = new AbortController();
          entry.waitController = controller;
          try { await sleep(Math.max(0,wait-clock()),controller.signal); }
          catch (error) { if (!controller.signal.aborted) throw error; }
          finally { entry.waitController = null; }
        } else {
          await new Promise(resolve => setImmediate(resolve));
        }
        if (entry.revoked || entry.pauseRequested) break;
        assertSession(entry);
        result = await entry.engine.run({ resume: true });
        cooldown = Math.max(cooldown, result.retryAt ?? 0);
      }
    }
    entry.run = runBatches().catch(error => {
      entry.engine.status.state = entry.revoked ? "cancelled" : "failed";
      entry.engine.status.lastError = entry.accountChanged ? "ACCOUNT_CHANGED" : error?.code === "CHECKPOINT_WRITE_FAILED" ? "CHECKPOINT_WRITE_FAILED" : "SYNC_ERROR";
      entry.revoked = true;
      entry.store.revoke?.();
    }).finally(async () => {
      entry.run = null;
      if (entry.accountChanged) entry.engine.status.lastError = "ACCOUNT_CHANGED";
      if (entry.revoked || !entry.engine.plan) await finalize(entry);
    });
    // The finalizer also may fail. Never leak raw errors into upstream logs.
    void entry.run.catch(() => {});
  }

  async function start(event, client, missingOnly = false, restore = false) {
    if (busy() || manualBusy()) m.fail("ARCHIVE_BUSY");
    if (!restore && cooldown > clock()) m.fail("RATE_LIMITED");
    if (typeof workerSource !== "string" && makeStore === createArchiveWorkerStore) m.fail("ARCHIVE_WORKER_FAILED");
    const context = contextFor(event.sender);
    const fetch = context?.fetchWrapper?.fetchAuthenticatedResponse;
    if (typeof fetch !== "function" || typeof client.registerInternalAuthenticatedPrincipalChangeHandler !== "function" ||
        typeof client.registerInternalConnectionStateHandler !== "function") m.fail("AUTH_UNAVAILABLE");
    starting = true;
    let entry;
    try {
      const lifetime = client.captureRequestLifetime();
      const principal = await client.getAuthenticatedPrincipal();
      if (!principal || typeof principal.accountId !== "string" || typeof principal.userId !== "string") m.fail("AUTH_UNAVAILABLE");
      const identity = { accountId: m.id(principal.accountId), userId: m.id(principal.userId) };
      lifetime();
      if (!matches(identity, client.getCachedAuthenticatedPrincipal()) || verifySender(event) !== client) m.fail("ACCOUNT_CHANGED");
      const parent = electron.BrowserWindow.fromWebContents(event.sender);
      if (!parent || !parent.isFocused()) m.fail("UNTRUSTED_WINDOW");
      const answer = await electron.dialog.showMessageBox(parent, {
        type: "question", buttons: ["Начать", "Отмена"], defaultId: 1, cancelId: 1, noLink: true,
        title: "Локальная история ChatGPT",
        message: restore ? "Восстановить сохраненную очередь текущего аккаунта?" : missingOnly ? "Дозагрузить отсутствующие беседы текущего аккаунта?" : "Начать синхронизацию истории текущего аккаунта?",
        detail: (restore ? "Будет восстановлена локальная очередь. Сетевые запросы начнутся только после явного продолжения. " : "Новый проход заменит старую очередь этого аккаунта, но не удалит сохраненные беседы. ") +
          "Будут прочитаны обычные и архивированные чаты, проекты и полные беседы. " +
          "Копии хранятся на этом компьютере без шифрования. Облачные данные не изменятся. " +
          (missingOnly ? "Уже сохраненные и проверенные локальные снимки в том же проекте не скачиваются повторно. Их актуальность не проверяется. " : "") +
          "Первый проход выполняется порциями до 25 страниц и 10 бесед. При выборе продолжения до конца временные сбои повторяются ограниченно с паузой.",
      });
      if (answer.response !== 0) return { ok: false, code: "CANCELLED" };
      lifetime();
      if (!matches(identity, client.getCachedAuthenticatedPrincipal()) || verifySender(event) !== client || manualBusy()) m.fail("ACCOUNT_CHANGED");
      entry = { identity, client, lifetime, sender: event.sender, frame: event.senderFrame,
        revoked: false, finished: false, closing: false, run: null, missingOnly };
      session = entry;
      const adapter = makeAdapter({ client, fetchResponse: fetch.bind(context.fetchWrapper), identity,
        lifetime: () => assertSession(entry), assertEligible, clock, sleep });
      entry.store = makeStore({ identity, source: workerSource, assertCurrent: () => assertSession(entry) });
      entry.engine = new SyncEngine({ adapter, store: entry.store, pageBudget: 25, fetchBudget: 10, maxRetries: 0, clock, sleep });
      entry.engine.enable();
      entry.onDestroyed = () => revoke(entry, true);
      entry.onNavigation = (_event, _url, isInPlace, isMainFrame) => { if (!isInPlace && isMainFrame) revoke(entry, true); };
      event.sender.once("destroyed", entry.onDestroyed);
      event.sender.on("did-start-navigation", entry.onNavigation);
      entry.stopPrincipal = client.registerInternalAuthenticatedPrincipalChangeHandler(() => revoke(entry, true));
      entry.stopConnection = client.registerInternalConnectionStateHandler(state => {
        if (state !== "connected") revoke(entry, true);
      });
      if (typeof entry.stopPrincipal !== "function" || typeof entry.stopConnection !== "function") m.fail("AUTH_UNAVAILABLE");
      // Чтение только после подтверждения владельца и через его worker.
      entry.checkpointing = true;
      let saved;
      try { saved = await entry.store.loadCheckpoint(identity); }
      finally { entry.checkpointing = false; }
      assertSession(entry);
      if (saved) {
        const checked = validateCheckpoint(saved);
        cooldown = Math.max(cooldown, checked.retryAt ?? 0);
        adapter.restoreInterval?.(checked.interval);
      }
      if (restore) {
        if (!saved) m.fail("NO_RESUMABLE_SCAN");
        entry.engine.restore(saved, identity);
        entry.missingOnly = entry.engine.status.missingOnly;
        entry.engine.status.retryAt = entry.engine.retryAt = Math.max(cooldown, entry.engine.retryAt ?? 0) || null;
      } else {
        if (cooldown > clock()) m.fail("RATE_LIMITED");
        launch(entry, false);
      }
      return { ok: true, status: status(event, client) };
    } catch (error) {
      if (entry) {
        if (entry.engine && entry.store && entry.onDestroyed) {
          revoke(entry, true);
          if (!entry.run && !entry.checkpointing) await finalize(entry);
        }
        else if (entry.store) await entry.store.close?.();
        if (!entry.run) session = null;
      }
      throw error;
    } finally { starting = false; }
  }

  async function handle(event, client, operation) {
    if (operation === "syncStatus") return { ok: true, status: status(event, client) };
    if (["syncStart","syncMissing","syncRestore"].includes(operation)) return start(event, client, operation === "syncMissing", operation === "syncRestore");
    const entry = session;
    if (!authorized(event, client, entry) || entry.finished) m.fail("NO_RESUMABLE_SCAN");
    if (entry.checkpointing) m.fail("ARCHIVE_BUSY");
    if (operation === "syncCancel") {
      cooldown = Math.max(cooldown, entry.engine.status.retryAt ?? 0);
      revoke(entry);
    } else {
      assertSession(entry);
      if (operation === "syncPause") {
        entry.pauseRequested = true;
        entry.waitController?.abort();
        entry.engine.requestPause();
      } else if (operation === "syncDefer") {
        if (entry.run || cooldown > clock()) m.fail("ARCHIVE_BUSY");
        entry.checkpointing = true;
        try { await entry.engine.deferCurrent(); }
        catch (error) { revoke(entry); throw error; }
        finally { entry.checkpointing = false; if (entry.revoked) await finalize(entry); }
      } else if (operation === "syncResume" || operation === "syncResumeAll") {
        if (entry.engine.status.state !== "paused" || entry.run) m.fail("NO_RESUMABLE_SCAN");
        if (cooldown > clock()) m.fail("RATE_LIMITED");
        launch(entry, true, operation === "syncResumeAll");
      } else m.fail("INVALID_OPERATION");
    }
    return { ok: true, status: status(event, client) };
  }

  return { busy, handle };
}

module.exports = { createBulkService };
