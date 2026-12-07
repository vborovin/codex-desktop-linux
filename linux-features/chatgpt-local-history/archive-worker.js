"use strict";

const { Worker } = require("node:worker_threads");
const m = require("./archive-model.js");

// Рабочий поток получает только фиксированные операции и identity,
// установленную основным процессом. Отмена не прерывает fsync/rename.
function archiveWorkerMain({ parentPort, workerData, ArchiveStore, viewer, nativeArchive }) {
  const identity = workerData.identity;
  const revoked = new Int32Array(workerData.revoked);
  const store = new ArchiveStore(workerData.root ? { root: workerData.root } : {});
  function current() {
    if (Atomics.load(revoked, 0) !== 0) throw Object.assign(new Error("ACCOUNT_CHANGED"), { code: "ACCOUNT_CHANGED" });
  }
  parentPort.on("message", ({ seq, method, value }) => {
    try {
      current();
      let result;
      if(workerData.autoOnly){
        if(method==="autoTargets")result=nativeArchive.autoTargets(store,identity);
        else if(method==="autoBaseline")result=nativeArchive.autoBaseline(store,identity,{...value,...identity});
        else if(method==="autoAppend")result=nativeArchive.saveNative({store,identity,selection:{...value.selection,...identity},request:value.request,guard:current});
        else throw Object.assign(new Error("INVALID_OPERATION"),{code:"INVALID_OPERATION"});
        current();
      } else if (workerData.readOnly) {
        if (method === "viewerCatalog") result = viewer.catalog(store.viewerIndex(identity), value);
        else if (method === "viewerPage") result = viewer.conversationPage(store.viewerSnapshot(identity, value.key), value);
        else throw Object.assign(new Error("INVALID_OPERATION"), { code: "INVALID_OPERATION" });
      } else if (method === "recover") result = store.recover(identity, current);
      else if (method === "loadCheckpoint") result = store.loadCheckpoint(identity);
      else if (method === "saveCheckpoint") result = store.saveCheckpoint(identity, value, current);
      else if (method === "getRevision") result = store.getRevision(identity, value);
      else if (method === "saveProject") result = store.saveProject(identity, value, current);
      else if (method === "saveConversation") result = store.saveConversation(identity, value, current);
      else throw Object.assign(new Error("INVALID_OPERATION"), { code: "INVALID_OPERATION" });
      if (workerData.readOnly) current();
      parentPort.postMessage({ seq, ok: true, result });
    } catch (error) {
      // Не передаем stack, path, текст ошибки или содержимое данных.
      parentPort.postMessage({ seq, ok: false, code: error?.code, archiveInput: error?.archiveInput === true });
    }
  });
}

function createArchiveWorkerStore({ identity, source, root, readOnly = false, autoOnly = false, assertCurrent = () => {} }) {
  const revoked = new Int32Array(new SharedArrayBuffer(4));
  const pending = new Map();
  let seq = 0, closed = false, termination;
  const worker = new Worker(source, { eval: true, workerData: { identity, revoked: revoked.buffer, root, readOnly, autoOnly } });
  function failPending() {
    for (const { reject } of pending.values()) reject(Object.assign(new Error("ARCHIVE_WORKER_FAILED"), { code: "ARCHIVE_WORKER_FAILED" }));
    pending.clear();
  }
  worker.on("message", message => {
    const item = pending.get(message.seq);
    if (!item) return;
    pending.delete(message.seq);
    if (message.ok) item.resolve(message.result);
    else item.reject(Object.assign(new Error("ARCHIVE_WORKER_ERROR"), {
      code: message.code, archiveInput: message.archiveInput === true,
    }));
  });
  worker.on("error", () => { closed = true; failPending(); });
  worker.on("exit", () => { closed = true; failPending(); });
  function revoke() { Atomics.store(revoked, 0, 1); }
  async function invoke(owner, method, value, check = () => {}) {
    assertCurrent();
    check();
    if (m.identityKey(owner) !== m.identityKey(identity) || Atomics.load(revoked, 0)) m.fail("ACCOUNT_CHANGED");
    if (closed) m.fail("ARCHIVE_WORKER_FAILED");
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { worker.postMessage({ seq: id, method, value }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  function close() {
    revoke();
    if (!termination) {
      // Все операции последовательно ожидаются движком. Закрываем только
      // после их завершения, не убиваем поток посередине атомарной записи.
      if (pending.size) m.fail("ARCHIVE_WORKER_BUSY");
      closed = true;
      termination = worker.terminate();
    }
    return termination;
  }
  return {
    autoTargets: owner=>invoke(owner,"autoTargets"),
    autoBaseline:(owner,selection)=>invoke(owner,"autoBaseline",selection),
    autoAppend:(owner,selection,request)=>invoke(owner,"autoAppend",{selection,request}),
    recover: owner => invoke(owner, "recover"),
    loadCheckpoint: owner => invoke(owner, "loadCheckpoint"),
    saveCheckpoint: (owner, value, check) => invoke(owner, "saveCheckpoint", value, check),
    getRevision: (owner, id) => invoke(owner, "getRevision", id),
    saveProject: (owner, value, check) => invoke(owner, "saveProject", value, check),
    saveConversation: (owner, value, check) => invoke(owner, "saveConversation", value, check),
    viewerCatalog: (owner, request) => invoke(owner, "viewerCatalog", request),
    viewerPage: (owner, request) => invoke(owner, "viewerPage", request),
    revoke, close,
  };
}

module.exports = { createArchiveWorkerStore, archiveWorkerMain };
