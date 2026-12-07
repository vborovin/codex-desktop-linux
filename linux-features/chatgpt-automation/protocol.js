"use strict";

const { timingSafeEqual } = require("node:crypto");

const VERSION = 1;
const MAX_REQUEST = 16384;
const MAX_RESPONSE = 65536;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => own(value, key));

class BridgeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new BridgeError(code); };
const CODES = new Set(["INVALID_REQUEST", "UNSUPPORTED_VERSION", "UNAUTHORIZED", "METHOD_NOT_FOUND",
  "INVALID_PARAMS", "PERMISSION_DENIED", "BUSY", "TIMEOUT", "CANCELLED", "UNAVAILABLE",
  "RESULT_TOO_LARGE", "INTERNAL_ERROR", "SESSION_CHANGED", "TARGET_CHANGED", "DRAFT_CONFLICT",
  "INVALID_JOB", "JOB_NOT_FOUND", "JOB_RETIRED", "IDEMPOTENCY_CONFLICT", "JOB_STORE_FULL", "JOB_STORE_UNAVAILABLE",
  "INVALID_WORKFLOW", "WORKFLOW_LIMIT", "INVALID_WORKFLOW_CONFIG", "WORKFLOW_EXISTS", "WORKFLOW_IN_USE",
  "WORKFLOW_NOT_FOUND", "RUN_NOT_FOUND", "WORKFLOW_DEFINITION_CHANGED", "WORKFLOW_DEFINITIONS_REQUIRED",
  "WORKFLOW_STORE_FULL", "WORKFLOW_BUSY", "WORKFLOW_PAUSED", "WORKFLOW_UNAVAILABLE", "WORKFLOW_SLOT_CONFLICT",
  "INVALID_TRIGGER", "INVALID_APPROVAL", "APPROVAL_NOT_PENDING", "CALENDAR_SEARCH_LIMIT", "INVALID_CLOCK", "ARCHIVE_FULL", "ARCHIVE_REQUIRED", "ARCHIVE_UNAVAILABLE", "INVALID_ARCHIVE", "INVALID_RETENTION", "RUN_RETIRED",
  "JOB_STORE_BUSY", "EVENT_STORE_BUSY", "EVENT_STORE_UNAVAILABLE", "LEGACY_SCHEDULER_BUSY", "LEGACY_STORE_LOCK",
  "INVALID_JOB_STORE", "INVALID_WORKFLOW_STORE", "INVALID_EVENT_STORE", "STORAGE_ACCESS_DENIED", "STORAGE_FULL", "STORAGE_READ_ONLY"]);

function errorCode(error) {
  return error instanceof BridgeError && CODES.has(error.code) ? error.code : "INTERNAL_ERROR";
}
// Только startup локальных хранилищ: доменные ошибки и errno не
// являются BridgeError. Не передаем произвольные сообщения или пути.
function storageStartupCode(error){
  if(error instanceof BridgeError)return errorCode(error);
  if(["JOB_STORE_BUSY","EVENT_STORE_BUSY","WORKFLOW_BUSY","LEGACY_SCHEDULER_BUSY","LEGACY_STORE_LOCK","INVALID_JOB_STORE",
    "INVALID_WORKFLOW_STORE","INVALID_EVENT_STORE","JOB_STORE_UNAVAILABLE","EVENT_STORE_UNAVAILABLE",
    "WORKFLOW_UNAVAILABLE","ARCHIVE_UNAVAILABLE","ARCHIVE_REQUIRED","INVALID_ARCHIVE","ARCHIVE_FULL"].includes(error?.code))return error.code;
  if(["EACCES","EPERM"].includes(error?.code))return "STORAGE_ACCESS_DENIED";
  if(["ENOSPC","EDQUOT"].includes(error?.code))return "STORAGE_FULL";
  if(error?.code==="EROFS")return "STORAGE_READ_ONLY";
  return "INTERNAL_ERROR";
}

function authenticate(expected, actual) {
  return typeof actual === "string" && TOKEN.test(actual) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

function parseRequest(bytes, token) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_REQUEST) fail("INVALID_REQUEST");
  let value;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { fail("INVALID_REQUEST"); }
  if (!exact(value, ["v", "id", "token", "method", "params"]) ||
      typeof value.id !== "string" || !ID.test(value.id)) fail("INVALID_REQUEST");
  if (!authenticate(token, value.token)) fail("UNAUTHORIZED");
  if (value.v !== VERSION) fail("UNSUPPORTED_VERSION");
  if (typeof value.method !== "string" || value.method.length > 64 || !record(value.params))
    fail("INVALID_REQUEST");
  // Токен не передается адаптеру или журналу.
  return { id: value.id, method: value.method, params: value.params };
}

const empty = p => exact(p, []);
const chat = p => exact(p, ["conversationId"]) && typeof p.conversationId === "string" &&
  /^[A-Za-z0-9_-]{1,128}$/.test(p.conversationId);
const draft = p => exact(p, ["conversationId", "text"]) && chat({conversationId:p.conversationId}) &&
  typeof p.text === "string" && p.text.trim().length > 0 && Buffer.byteLength(p.text) <= 8192;

const jobKey = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const jobId = p => exact(p,["id"]) && jobKey(p.id);
const jobSubmit = p => exact(p,["idempotencyKey","method","params"]) && jobKey(p.idempotencyKey) &&
  (p.method === "app.focus" && empty(p.params) || p.method === "chat.open" && chat(p.params));
const page = (p, key, max) => exact(p,[key,"limit"]) && Number.isSafeInteger(p[key]) && p[key]>=0 &&
  Number.isSafeInteger(p.limit) && p.limit>=1 && p.limit<=max;

const digest = v => typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const workflowImport = p => exact(p,["text","expectedDigest"]) && typeof p.text==="string" &&
  p.text.length>0 && Buffer.byteLength(JSON.stringify(p.text))<=12000 && (p.expectedDigest===null||digest(p.expectedDigest));
const workflowExport = p => exact(p,["id","offset","limit"]) && jobKey(p.id) &&
  Number.isSafeInteger(p.offset)&&p.offset>=0&&p.offset<=65536 && Number.isSafeInteger(p.limit)&&p.limit>=1&&p.limit<=4096;

// Каталог закрыт: нет универсального IPC, eval, URL, shell или отправки сообщения.
const definitions = Object.freeze({
  "bridge.status": {scope:"bridge.read", validate:empty},
  "bridge.capabilities": {scope:"bridge.read", validate:empty},
  "automation.status": {scope:"bridge.read", validate:empty},
  "app.focus": {scope:"ui.navigate", validate:empty},
  "chat.open": {scope:"ui.navigate", validate:chat},
  "chat.draft": {scope:"ui.draft", validate:draft},
  "job.submit": {scope:"jobs.write", validate:jobSubmit},
  "job.cancel": {scope:"jobs.write", validate:jobId},
  "job.status": {scope:"jobs.read", validate:jobId},
  "job.result": {scope:"jobs.read", validate:jobId},
  "job.list": {scope:"jobs.read", validate:p=>page(p,"offset",50)},
  "job.history": {scope:"jobs.read", validate:p=>page(p,"offset",50)},
  "job.events": {scope:"jobs.read", validate:p=>page(p,"after",100)},
  "workflow.status": {scope:"workflow.read",validate:empty},
  "workflow.list": {scope:"workflow.read",validate:empty},
  "workflow.export": {scope:"workflow.read",validate:workflowExport},
  "workflow.runs": {scope:"workflow.read",validate:p=>page(p,"offset",32)},
  "workflow.history": {scope:"workflow.read",validate:p=>page(p,"offset",32)},
  "workflow.run.status": {scope:"workflow.read",validate:jobId},
  "workflow.import": {scope:"workflow.manage",validate:workflowImport},
  "workflow.remove": {scope:"workflow.manage",validate:p=>exact(p,["id","expectedDigest"])&&jobKey(p.id)&&digest(p.expectedDigest)},
  "workflow.enable": {scope:"workflow.manage",validate:p=>exact(p,["id","enabled"])&&jobKey(p.id)&&typeof p.enabled==="boolean"},
  "workflow.start": {scope:"workflow.run",validate:p=>exact(p,["id","requestId"])&&jobKey(p.id)&&jobKey(p.requestId)},
  "workflow.stop": {scope:"workflow.run",validate:jobId},
  "workflow.approve": {scope:"workflow.approve",validate:p=>exact(p,["id","stepId","decision"])&&jobKey(p.id)&&
    typeof p.stepId==="string"&&/^[A-Za-z0-9_-]{1,64}$/.test(p.stepId)&&typeof p.decision==="boolean"},
});
for (const value of Object.values(definitions)) Object.freeze(value);

function createDispatcher({ handlers = {}, grants = ["bridge.read"], audit = () => {}, jobMethods } = {}) {
  if (jobMethods !== undefined && (!Array.isArray(jobMethods) || jobMethods.some(m=>!["app.focus","chat.open"].includes(m)) ||
      new Set(jobMethods).size!==jobMethods.length)) throw new TypeError("Недопустимый каталог заданий");
  const supported = jobMethods === undefined ? null : Object.freeze([...jobMethods]);
  const permitted = new Set(grants);
  const routes = new Map();
  let active = false;
  const capabilities = () => [...routes.keys()].filter(name => permitted.has(definitions[name].scope));
  routes.set("bridge.status", () => ({protocol:VERSION, state:"ready", adapter:"core"}));
  routes.set("bridge.capabilities", () => ({protocol:VERSION, methods:capabilities(),
    ...(supported===null?{}:{jobMethods:capabilities().includes("job.submit")&&permitted.has("ui.navigate")?[...supported]:[]})}));
  for (const [name, handler] of Object.entries(handlers)) {
    if (!own(definitions,name) || routes.has(name) || typeof handler !== "function")
      throw new TypeError("Недопустимый обработчик");
    routes.set(name,handler);
  }

  async function dispatch(request, signal) {
    const {method, params} = request;
    let code = "OK", acquired = false;
    try {
      if (!routes.has(method)) fail("METHOD_NOT_FOUND");
      const def = definitions[method];
      if (!permitted.has(def.scope)) fail("PERMISSION_DENIED");
      if (!def.validate(params)) fail("INVALID_PARAMS");
      if (method==="job.submit"&&supported!==null&&(!permitted.has("ui.navigate")||!supported.includes(params.method))) fail("PERMISSION_DENIED");
      if (signal?.aborted) fail("CANCELLED");
      if (active) fail("BUSY");
      active = acquired = true;
      const result = await routes.get(method)(params, {signal});
      if (signal?.aborted) fail("CANCELLED");
      if (!record(result)) fail("INTERNAL_ERROR");
      return result;
    } catch (error) {
      code = errorCode(error);
      fail(code);
    } finally {
      if (acquired) active = false;
      // Неизвестные имена и пользовательские данные не журналируются.
      try { Promise.resolve(audit({method:own(definitions,method)?method:"unknown",code})).catch(()=>{}); } catch {}
    }
  }

  return {dispatch};
}

function encodeResponse(id, result, error) {
  const envelope = error ? {v:VERSION,id,ok:false,error:{code:errorCode(error)}} :
    {v:VERSION,id,ok:true,result};
  let text;
  try { text = JSON.stringify(envelope) + "\n"; }
  catch { return encodeResponse(id,null,new BridgeError("INTERNAL_ERROR")); }
  if (Buffer.byteLength(text) > MAX_RESPONSE)
    return encodeResponse(id,null,new BridgeError("RESULT_TOO_LARGE"));
  return text;
}

module.exports = { storageStartupCode, VERSION, MAX_REQUEST, MAX_RESPONSE, BridgeError, errorCode,
  parseRequest, createDispatcher, encodeResponse };
