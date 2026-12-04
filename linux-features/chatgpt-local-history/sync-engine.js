"use strict";

const { setTimeout: delay } = require("node:timers/promises");
const m = require("./archive-model.js");

// В статус не попадают произвольные сообщения или коды ошибок внешнего адаптера.
const statusCodes = new Set([
  "ACCOUNT_CHANGED", "RATE_LIMITED", "NO_RESUMABLE_SCAN", "INVALID_ID", "INVALID_IDENTITY",
  "INVALID_ADAPTER", "INVALID_LIST_ITEM", "INVALID_PAGE", "PAGINATION_STALLED",
  "RECORD_LIMIT", "PAGE_LIMIT", "INVALID_REVISION", "INVALID_PROJECT",
  "ARCHIVE_BUSY", "UNSAFE_ROOT", "UNSAFE_DIRECTORY", "UNSAFE_FILE", "PAYLOAD_LIMIT",
  "INVALID_ARCHIVE_ENTRY", "INVALID_ARCHIVE_JSON", "INVALID_SNAPSHOT", "ARCHIVE_INTEGRITY",
  "INVALID_TREE", "INVALID_NODE", "INVALID_MESSAGE", "BROKEN_PARENT", "BROKEN_CHILD",
  "DUPLICATE_CHILD", "TREE_CYCLE", "DISCONNECTED_TREE", "CONVERSATION_MISMATCH",
  "PARTIAL_HISTORY", "PROJECT_MISMATCH", "INVALID_JSON", "TEMPORARY_OR_UNKNOWN",
  "STREAMING_OR_UNKNOWN", "STREAMING_ACTIVE", "STREAM_STATUS_UNKNOWN", "STREAM_STATUS_UNAVAILABLE",
  "INELIGIBLE_CHAT", "INELIGIBLE_TEMPORARY", "INELIGIBLE_CONTEXT", "INELIGIBLE_READ_ONLY", "INELIGIBLE_OWNER", "INELIGIBLE_PROJECT", "INELIGIBLE_HTTP_404", "INELIGIBLE_HTTP_423",
  "INVALID_CHECKPOINT", "CHECKPOINT_WRITE_FAILED", "DEFERRED_SERVER_ERROR", "FETCH_FAILED", "FETCH_TIMEOUT", "BODY_READ_FAILED", "INVALID_RESPONSE", "AUTH_UNAVAILABLE", "ARCHIVE_WORKER_FAILED", "EACCES", "EPERM", "ENOSPC", "EDQUOT", "EIO", "EROFS",
]);
function safeCode(error) {
  if (statusCodes.has(error?.code)) return error.code;
  const status = httpStatus(error);
  return status >= 400 && status <= 599 ? "HTTP_" + status : "SYNC_ERROR";
}

function httpStatus(error) {
  return Number.isInteger(error?.status) ? error.status : null;
}

function positive(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) m.fail(name);
  return value;
}

function blankStatus() {
  return { state: "idle", pages: 0, listed: 0, projects: 0, fetched: 0,
    saved: 0, unchanged: 0, revisionSkipped: 0, alreadyPresent: 0, missingOnly: false, skipped: 0, derivedErrors: 0,
    listGaps: 0, excluded: 0, processed: 0, skipReasons: {}, scanFinished: false, verifiedComplete: false, lastError: null,
    retryAt: null, lastSuccessfulAt: null, errorStage: null, requestIntervalMs: 3000, deferred: 0 };
}

function phase(kind, projectId = null) {
  return { kind, projectId, position: kind === "ordinary" || kind === "archived" ? 0 : null,
    seen: new Set(), lastPage: null };
}


function validateCheckpoint(data) {
  const fail=()=>m.fail("INVALID_CHECKPOINT");
  if(!m.record(data) || !(data.retryAt===null || Number.isSafeInteger(data.retryAt)&&data.retryAt>=0) ||
     ![3000,6000,12000,24000,30000].includes(data.interval))fail();
  if(data.queue===null)return {queue:null,retryAt:data.retryAt,interval:data.interval};
  if(!Array.isArray(data.queue)||data.queue.length>100000||!m.record(data.status)||
      !Number.isSafeInteger(data.position)||data.position<0||data.position>data.queue.length)fail();
  const ids=new Set();
  const queue=data.queue.map(item=>{
    if(!m.record(item)||typeof item.id!=="string"||! /^[A-Za-z0-9_-]{1,256}$/.test(item.id)||ids.has(item.id)||
        !(item.projectId===null||typeof item.projectId==="string"&&/^g-p-[A-Za-z0-9_-]{1,252}$/.test(item.projectId))||
        !(item.revision===null||typeof item.revision==="string"&&item.revision.length<=1024)||
        typeof item.ambiguousProject!=="boolean")fail();
    ids.add(item.id);
    return {id:item.id,projectId:item.projectId,revision:item.revision,ambiguousProject:item.ambiguousProject};
  });
  const status=blankStatus();
  for(const key of ["pages","listed","projects","fetched","saved","unchanged","revisionSkipped","alreadyPresent","skipped","derivedErrors","listGaps","excluded","processed","deferred"]){
    const value=data.status[key];
    if(!Number.isSafeInteger(value)||value<0||value>1000000000)fail();
    status[key]=value;
  }
  if(status.pages>20000||status.listed!==queue.length||status.processed!==data.position||
      status.saved+status.unchanged+status.revisionSkipped+status.alreadyPresent+status.skipped!==status.processed||
      status.deferred>status.skipped||typeof data.status.missingOnly!=="boolean"||
      !m.record(data.status.skipReasons))fail();
  status.missingOnly=data.status.missingOnly;
  let sum=0;
  for(const [code,count] of Object.entries(data.status.skipReasons)){
    if(!(statusCodes.has(code)||code==="SYNC_ERROR")||!Number.isSafeInteger(count)||count<=0)fail();
    sum+=count;status.skipReasons[code]=count;
  }
  if(sum!==status.skipped)fail();
  const err=data.status.lastError;
  if(err!==null && !(statusCodes.has(err)||err==="SYNC_ERROR"||/^HTTP_[45]\d\d$/.test(err)))fail();
  status.lastError=err;
  if(data.status.errorStage!==null&&!["LIST","DETAIL","STREAM_STATUS","RECOVER","COMMIT"].includes(data.status.errorStage))fail();
  status.errorStage=data.status.errorStage;
  status.state="paused";status.retryAt=data.retryAt;status.requestIntervalMs=data.interval;
  return {queue,position:data.position,status,retryAt:data.retryAt,interval:data.interval};
}

class SyncEngine {
  constructor({ adapter, store, pageBudget = 100, fetchBudget = 25,
    maxRecords = 100000, maxTotalPages = 20000, maxRetries = 2,
    clock = Date.now, sleep = (ms, signal) => delay(ms, undefined, { signal }) }) {
    if (!adapter || !store || typeof adapter.currentIdentity !== "function" ||
        typeof adapter.watchIdentity !== "function") m.fail("INVALID_ADAPTER");
    this.adapter = adapter;
    this.store = store;
    this.pageBudget = positive(pageBudget, "INVALID_PAGE_BUDGET");
    this.fetchBudget = positive(fetchBudget, "INVALID_FETCH_BUDGET");
    this.maxRecords = positive(maxRecords, "INVALID_RECORD_LIMIT");
    this.maxTotalPages = positive(maxTotalPages, "INVALID_PAGE_LIMIT");
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) m.fail("INVALID_RETRIES");
    this.maxRetries = maxRetries;
    this.clock = clock;
    this.sleep = sleep;
    this.status = blankStatus();
    this.statusKey = null;
    this.plan = null;
    this.running = false;
    this.pauseRequested = false;
    this.enabled = false;
    this.controller = null;
    this.lastRequestAt = -Infinity;
    this.retryAt = null;
    this.lastSuccessfulAt = new Map();
    this.stopWatching = null;
  }

  getStatus() {
    if (this.statusKey !== null) {
      let key = null;
      try { key = m.identityKey(this.adapter.currentIdentity()); } catch {}
      if (key !== this.statusKey) {
        return { ...blankStatus(), state: this.enabled ? "cancelled" : "disabled",
          lastError: this.enabled ? "ACCOUNT_CHANGED" : null };
      }
    }
    return { ...this.status, skipReasons: { ...this.status.skipReasons },
      running: this.running, pauseRequested: this.pauseRequested };
  }

  requestPause() { if (this.running) this.pauseRequested = true; }

  skip(code) {
    this.status.skipped++;
    const reason = safeCode({ code });
    this.status.skipReasons[reason] = (this.status.skipReasons[reason] ?? 0) + 1;
  }

  enable() {
    this.enabled = true;
    if (this.status.state === "disabled") this.status = blankStatus();
  }

  disable() {
    this.enabled = false;
    this.controller?.abort();
    this.plan = null;
    this.stopWatching?.();
    this.stopWatching = null;
    if (!this.running) this.status = { ...blankStatus(), state: "disabled" };
  }

  cancel() {
    this.controller?.abort();
    this.plan = null;
    this.stopWatching?.();
    this.stopWatching = null;
    if (!this.running) this.status = { ...this.status, state: "cancelled" };
  }

  newPlan(identity, missingOnly = false) {
    return { identity: { accountId: identity.accountId, userId: identity.userId },
      key: m.identityKey(identity), phase: phase("ordinary"), projects: new Map(),
      chats: new Map(), projectIds: null, projectIndex: 0, queue: null, queueIndex: 0,
      invalidated: false, missingOnly };
  }

  assertCurrent(plan, signal) {
    signal?.throwIfAborted();
    if (!this.enabled || plan.invalidated || this.plan !== plan) m.fail("ACCOUNT_CHANGED");
    let key;
    try { key = m.identityKey(this.adapter.currentIdentity()); }
    catch { m.fail("ACCOUNT_CHANGED"); }
    if (key !== plan.key) m.fail("ACCOUNT_CHANGED");
  }

  watch(plan) {
    this.stopWatching?.();
    this.stopWatching = this.adapter.watchIdentity(() => {
      // Любая смена поколения сессии отменяет план, даже если аккаунт вернулся обратно.
      plan.invalidated = true;
      this.controller?.abort();
      if (!this.running && this.plan === plan) {
        this.plan = null;
        this.status = { ...this.status, state: "cancelled", lastError: "ACCOUNT_CHANGED" };
        this.stopWatching?.();
        this.stopWatching = null;
      }
    });
    if (typeof this.stopWatching !== "function") m.fail("INVALID_ADAPTER");
  }

  async request(plan, signal, operation) {
    for (let attempt = 0; ; attempt++) {
      this.assertCurrent(plan, signal);
      const wait = Math.max(0, 1000 - (this.clock() - this.lastRequestAt));
      if (wait) await this.sleep(wait, signal);
      this.assertCurrent(plan, signal);
      this.lastRequestAt = this.clock();
      try {
        const result = await operation(signal);
        this.assertCurrent(plan, signal);
        return result;
      } catch (error) {
        this.assertCurrent(plan, signal);
        const status = httpStatus(error);
        if (status === 429) {
          const supplied = error.retryAfterMs;
          const waitMs = Number.isFinite(supplied) && supplied >= 0 ? Math.max(typeof this.adapter.slowDown === "function" ? 60000 : 1000, supplied) : 60000;
          this.retryAt = this.clock() + waitMs;
          throw Object.assign(new Error("RATE_LIMITED"), { code: "RATE_LIMITED", stage: error.stage });
        }
        if ([401, 403, 404, 423].includes(status)) throw error;
        if ((error?.transient === true || (status !== null && status >= 500 && status <= 599)) &&
            !error?.upstreamRetried && attempt < this.maxRetries) {
          await this.sleep(1000 * (2 ** attempt), signal);
          continue;
        }
        throw error;
      }
    }
  }

  nextPhase(plan) {
    const current = plan.phase.kind;
    if (current === "ordinary") plan.phase = phase("archived");
    else if (current === "archived") plan.phase = phase("projects");
    else {
      if (current === "projects") plan.projectIds = [...plan.projects.keys()];
      else plan.projectIndex++;
      if (plan.projectIndex < plan.projectIds.length) {
        plan.phase = phase("projectChats", plan.projectIds[plan.projectIndex]);
      } else {
        plan.phase = null;
        // Сначала элементы с подтвержденной ревизией; неизвестные сверяются после них.
        plan.queue = [...plan.chats.values()].sort((a, b) => Number(b.revision !== null) - Number(a.revision !== null));
      }
    }
  }

  mergeChat(plan, item, projectId) {
    if (!m.record(item)) m.fail("INVALID_LIST_ITEM");
    const id = m.id(item.id);
    if (item.temporary === true) return;
    const project = projectId ?? (item.projectId == null ? null : m.id(item.projectId));
    const rev = item.revisionTrusted === true ? m.revision(item.revision) : null;
    const existing = plan.chats.get(id);
    if (existing) {
      if (existing.projectId !== null && project !== null && existing.projectId !== project) {
        existing.ambiguousProject = true;
      }
      existing.projectId ??= project;
      if (existing.revision !== rev) existing.revision = null;
    } else {
      if (plan.chats.size >= this.maxRecords) m.fail("RECORD_LIMIT");
      plan.chats.set(id, { id, projectId: project, revision: rev, ambiguousProject: false });
      this.status.listed++;
    }
  }

  async listPage(plan, signal) {
    const p = plan.phase;
    if (this.status.pages >= this.maxTotalPages) m.fail("PAGE_LIMIT");
    const offsetMode = p.kind === "ordinary" || p.kind === "archived";
    let response;
    try {
      response = await this.request(plan, signal, sig => {
        if (offsetMode) return this.adapter.listConversations(p.position, { archived: p.kind === "archived" }, sig);
        if (p.kind === "projects") return this.adapter.listProjects(p.position, sig);
        return this.adapter.listProjectConversations(p.projectId, p.position, sig);
      });
    } catch (error) {
      if (p.kind === "projectChats" && [404, 423].includes(httpStatus(error))) {
        this.status.listGaps++;
        this.nextPhase(plan);
        return;
      }
      throw error;
    }
    const next = response?.[offsetMode ? "nextOffset" : "nextCursor"];
    if (!m.record(response) || !Array.isArray(response.items) || response.items.length > this.maxRecords ||
        !(next === null || (offsetMode ? Number.isSafeInteger(next) && next > p.position :
          typeof next === "string" && next.length > 0 && next.length <= 4096))) m.fail("INVALID_PAGE");
    if (next !== null && (next === p.position || p.seen.has(next))) m.fail("PAGINATION_STALLED");
    const pageSignature = JSON.stringify(response.items.map(item => m.id(item?.id)));
    if (response.items.length > 0 && next !== null && p.lastPage === pageSignature) m.fail("PAGINATION_STALLED");
    for (const item of response.items) {
      this.assertCurrent(plan, signal);
      if (p.kind === "projects") {
        const project = m.makeProject(plan.identity, item);
        if (!plan.projects.has(project.projectId)) {
          if (plan.projects.size >= this.maxRecords) m.fail("RECORD_LIMIT");
          const result = await this.store.saveProject(plan.identity, item, () => this.assertCurrent(plan, signal));
          this.assertCurrent(plan, signal);
          if (!result.derivedReady) this.status.derivedErrors++;
          plan.projects.set(project.projectId, item);
          this.status.projects++;
        }
      } else {
        this.mergeChat(plan, item, p.projectId);
      }
    }
    if (response.excluded !== undefined) {
      if (!Number.isSafeInteger(response.excluded) || response.excluded < 0 || response.excluded > this.maxRecords) m.fail("INVALID_PAGE");
      this.status.excluded += response.excluded;
    }
    this.status.pages++;
    p.seen.add(p.position);
    p.lastPage = pageSignature;
    if (next === null) this.nextPhase(plan);
    else p.position = next;
  }

  async fetchOne(plan, item, signal) {
    this.assertCurrent(plan, signal);
    if (item.ambiguousProject) {
      this.skip("PROJECT_MISMATCH");
      return;
    }
    if (plan.missingOnly || item.revision !== null) {
      const previous = await this.store.getRevision(plan.identity, item.id);
      this.assertCurrent(plan, signal);
      if (plan.missingOnly && previous.exists && previous.projectId === item.projectId) {
        this.status.alreadyPresent++;
        return;
      }
      if (item.revision !== null && previous.exists && previous.revision === item.revision && previous.projectId === item.projectId) {
        this.status.revisionSkipped++;
        return;
      }
    }
    let detail;
    try {
      detail = await this.request(plan, signal, sig => this.adapter.getConversation(item.id,
        { projectId: item.projectId, forceFull: true }, sig));
      this.status.fetched++;
    } catch (error) {
      if ([404, 423].includes(httpStatus(error))) {
        this.skip("INELIGIBLE_HTTP_" + httpStatus(error));
        return;
      }
      if (["PARTIAL_HISTORY", "PROJECT_MISMATCH", "INELIGIBLE_CHAT", "STREAMING_OR_UNKNOWN", "PAYLOAD_LIMIT",
        "TEMPORARY_OR_UNKNOWN", "STREAMING_ACTIVE", "STREAM_STATUS_UNKNOWN", "STREAM_STATUS_UNAVAILABLE",
        "INELIGIBLE_TEMPORARY", "INELIGIBLE_CONTEXT", "INELIGIBLE_READ_ONLY", "INELIGIBLE_OWNER", "INELIGIBLE_PROJECT"].includes(error?.code)) {
        this.skip(error.code);
        return;
      }
      throw error;
    }
    if (detail?.conversationId !== item.id) {
      this.skip("CONVERSATION_MISMATCH");
      return;
    }
    this.assertCurrent(plan, signal);
    this.status.state = "committing";
    let result;
    try {
      result = await this.store.saveConversation(plan.identity, detail, () => this.assertCurrent(plan, signal));
    } catch (error) {
      this.assertCurrent(plan, signal);
      if (!error?.archiveInput) throw error;
      this.skip(error.code);
      this.status.state = "fetching";
      return;
    }
    this.assertCurrent(plan, signal);
    this.status[result.changed ? "saved" : "unchanged"]++;
    if (!result.derivedReady) this.status.derivedErrors++;
    this.status.state = "fetching";
  }

  async checkpoint(plan = this.plan, finished = false, signal) {
    if(typeof this.store.saveCheckpoint !== "function" || !plan)return;
    this.assertCurrent(plan, signal);
    const data={queue:!finished&&plan.queue?plan.queue:null,position:plan.queueIndex,
      status:{...this.status,skipReasons:{...this.status.skipReasons}},retryAt:this.retryAt,
      interval:this.status.requestIntervalMs};
    try {
      await this.store.saveCheckpoint(plan.identity,data,()=>this.assertCurrent(plan,signal));
      this.assertCurrent(plan,signal);
    } catch(error) {
      this.assertCurrent(plan,signal);
      m.fail("CHECKPOINT_WRITE_FAILED");
    }
  }

  restore(data, identity) {
    const saved=validateCheckpoint(data);
    this.retryAt=saved.retryAt;
    this.adapter.restoreInterval?.(saved.interval);
    if(!saved.queue)m.fail("NO_RESUMABLE_SCAN");
    const plan=this.newPlan(identity,saved.status.missingOnly);
    plan.phase=null;plan.queue=saved.queue;plan.queueIndex=saved.position;
    plan.refreshProjects=true;
    plan.recoverOnResume=true;
    this.plan=plan;this.statusKey=plan.key;this.status=saved.status;
    this.watch(plan);
    return this.getStatus();
  }

  async deferCurrent() {
    const plan = this.plan;
    if (this.running || !plan?.queue || plan.queueIndex >= plan.queue.length ||
        this.status.state !== "paused" || !/^HTTP_5\d\d$/.test(this.status.lastError ?? "") ||
        !["DETAIL","STREAM_STATUS"].includes(this.status.errorStage)) m.fail("NO_RESUMABLE_SCAN");
    this.assertCurrent(plan);
    this.skip("DEFERRED_SERVER_ERROR");
    this.status.deferred++;
    plan.queueIndex++;
    this.status.processed++;
    this.status.lastError = null;
    this.status.errorStage = null;
    await this.checkpoint(plan);
  }

  async run({ resume = false, missingOnly = false, signal: external } = {}) {
    if (this.running) m.fail("SYNC_BUSY");
    if (!this.enabled) return { ...blankStatus(), state: "disabled" };
    if (this.retryAt !== null && this.clock() < this.retryAt) {
      return { ...this.getStatus(), state: "paused", retryAt: this.retryAt, lastError: this.status.lastError ?? "RATE_LIMITED" };
    }
    this.retryAt = null;
    this.running = true;
    this.pauseRequested = false;
    const controller = new AbortController();
    this.controller = controller;
    const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
    let plan;
    try {
      const identity = this.adapter.currentIdentity();
      const key = m.identityKey(identity);
      if (this.statusKey !== key) { this.status = blankStatus(); this.statusKey = key; }
      if (resume) {
        plan = this.plan;
        if (!plan || plan.key !== key || plan.invalidated || this.status.state !== "paused") m.fail("NO_RESUMABLE_SCAN");
      } else {
        this.plan = plan = this.newPlan(identity, missingOnly === true);
        this.status = blankStatus();
        this.statusKey = key;
        this.status.missingOnly = plan.missingOnly;
        this.status.requestIntervalMs = this.adapter.currentInterval?.() ?? 3000;
        this.status.lastSuccessfulAt = this.lastSuccessfulAt.get(key) ?? null;
        this.watch(plan);
        this.assertCurrent(plan, signal);
        await this.store.recover(plan.identity);
        await this.checkpoint(plan,false,signal);
      }
      this.assertCurrent(plan, signal);
      this.status.lastError = null;
      this.status.errorStage = null;
      this.status.retryAt = null;
      this.status.state = plan.phase || plan.refreshProjects ? "listing" : "fetching";
      if(plan.recoverOnResume){
        this.status.state="recovering";
        await this.store.recover(plan.identity);
        this.assertCurrent(plan,signal);
        plan.recoverOnResume=false;
        this.status.state="listing";
      }
      if(plan.refreshProjects){
        if(typeof this.adapter.refreshProjects!=="function")m.fail("INVALID_ADAPTER");
        await this.request(plan,signal,sig=>this.adapter.refreshProjects(sig));
        plan.refreshProjects=false;
      }
      for (let pages = 0; plan.phase && !this.pauseRequested && pages < this.pageBudget; pages++) await this.listPage(plan, signal);
      if (plan.phase) {
        this.status.state = "paused";
        return this.getStatus();
      }
      this.status.state = "fetching";
      await this.checkpoint(plan,false,signal);
      for (let count = 0; plan.queueIndex < plan.queue.length && !this.pauseRequested && count < this.fetchBudget; count++) {
        await this.fetchOne(plan, plan.queue[plan.queueIndex], signal);
        plan.queueIndex++;
        this.status.processed++;
        await this.checkpoint(plan,false,signal);
      }
      if (plan.queueIndex < plan.queue.length) {
        this.status.state = "paused";
        return this.getStatus();
      }
      await this.checkpoint(plan,true,signal);
      this.status.scanFinished = true;
      this.status.state = "idle";
      if (!plan.missingOnly && !this.status.skipped && !this.status.derivedErrors && !this.status.listGaps) {
        this.status.lastSuccessfulAt = new Date(this.clock()).toISOString();
        this.lastSuccessfulAt.set(plan.key, this.status.lastSuccessfulAt);
      }
      this.plan = null;
      return this.getStatus();
    } catch (error) {
      const status = httpStatus(error);
      const code = safeCode(error);
      const errorStage = ["LIST","DETAIL","STREAM_STATUS","RECOVER","COMMIT"].includes(error?.stage) ? error.stage :
        this.status.state === "committing" ? "COMMIT" : this.status.state === "listing" ? "LIST" :
        this.status.state === "fetching" ? "DETAIL" : "RECOVER";
      if (!this.enabled) {
        this.status = { ...blankStatus(), state: "disabled" };
        this.plan = null;
      } else if (signal.aborted || plan?.invalidated || code === "ACCOUNT_CHANGED") {
        this.status = { ...this.status, state: "cancelled", lastError: plan?.invalidated || code === "ACCOUNT_CHANGED" ? "ACCOUNT_CHANGED" : "CANCELLED" };
        this.plan = null;
      } else if (code === "RATE_LIMITED") {
        if (typeof this.adapter.slowDown === "function") this.status.requestIntervalMs = this.adapter.slowDown();
        this.status = { ...this.status, state: "paused", lastError: code, errorStage, retryAt: this.retryAt };
      } else if (plan && this.plan === plan && ![401, 403].includes(status) &&
          (["FETCH_FAILED", "FETCH_TIMEOUT", "BODY_READ_FAILED"].includes(code) ||
            status === 408 || status >= 500 && status <= 599 ||
            plan.queue !== null && (code === "SYNC_ERROR" || status >= 400 && status <= 499))) {
        if (typeof this.adapter.slowDown === "function" && (status >= 500 && status <= 599 || ["FETCH_FAILED","FETCH_TIMEOUT","BODY_READ_FAILED"].includes(code))) this.status.requestIntervalMs = this.adapter.slowDown();
        // Если сервер прислал Retry-After при 5xx, соблюдаем его и при ручном повторе.
        if (status >= 500 && status <= 599 && Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) {
          this.retryAt = this.clock() + Math.max(1000, error.retryAfterMs);
        }
        // Не теряем позицию и не обходим отказ доступа.
        this.status = { ...this.status, state: "paused", lastError: code, errorStage, retryAt: this.retryAt };
      } else {
        this.status = { ...this.status, state: "failed", lastError: [401, 403].includes(status) ? "AUTH_REQUIRED" : code, errorStage };
        this.plan = null;
      }
      if(this.plan===plan && plan && this.status.state==="paused"){
        try{await this.checkpoint(plan,false,signal);}catch{
          this.status={...this.status,state:signal.aborted||plan.invalidated?"cancelled":"failed",lastError:signal.aborted||plan.invalidated?"ACCOUNT_CHANGED":"CHECKPOINT_WRITE_FAILED"};this.plan=null;
        }
      }
      return this.getStatus();
    } finally {
      this.running = false;
      this.pauseRequested = false;
      this.controller = null;
      if (!this.plan) {
        this.stopWatching?.();
        this.stopWatching = null;
      }
    }
  }
}

module.exports = { SyncEngine, validateCheckpoint };
