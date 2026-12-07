"use strict";

const crypto = require("node:crypto");

const SCHEMA_VERSION = 1;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_NODES = 100000;
const transportKeys = new Set([
  "authorization", "cookie", "cookies", "set-cookie", "headers", "request_headers",
  "response_headers", "access_token", "refresh_token", "id_token", "session_token",
  "api_key", "client_secret", "auth_token", "bearer_token", "credentials",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function id(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 1024) fail("INVALID_ID");
  return value;
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function identityKey(identity) {
  if (!record(identity)) fail("INVALID_IDENTITY");
  return hash(JSON.stringify([SCHEMA_VERSION, id(identity.accountId), id(identity.userId)]));
}

// Принимаем только JSON-данные. Текст сообщений не фильтруем по ключевым словам.
function cleanJson(value) {
  let count = 0;
  let bytes = 0;
  function visit(item, depth) {
    if (++count > 3000000 || depth > 80) fail("PAYLOAD_LIMIT");
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item === "string") {
      bytes += Buffer.byteLength(item);
      if (bytes > MAX_BYTES) fail("PAYLOAD_LIMIT");
      return item;
    }
    if (Array.isArray(item)) return item.map(v => visit(v, depth + 1));
    if (!record(item)) fail("INVALID_JSON");
    const result = Object.create(null);
    for (const key of Object.keys(item).sort()) {
      const val = item[key];
      bytes += Buffer.byteLength(key);
      if (bytes > MAX_BYTES) fail("PAYLOAD_LIMIT");
      if (transportKeys.has(key.toLowerCase().replace(/-/g, "_")) ||
          transportKeys.has(key.toLowerCase()) ||
          ["__proto__", "constructor", "prototype"].includes(key)) continue;
      result[key] = visit(val, depth + 1);
    }
    return result;
  }
  return visit(value, 0);
}

function validateTree(payload, conversationId) {
  if (!record(payload) || payload.conversation_id !== conversationId) fail("CONVERSATION_MISMATCH");
  if (payload.pagination != null || payload.page_info != null || Array.isArray(payload.messages)) fail("PARTIAL_HISTORY");
  if (!record(payload.mapping)) fail("INVALID_TREE");
  const nodes = Object.entries(payload.mapping);
  if (!nodes.length || nodes.length > MAX_NODES) fail("INVALID_TREE");
  const map = new Map(nodes);
  const roots = [];
  for (const [key, node] of nodes) {
    id(key);
    if (key.startsWith("paginated-root:")) fail("PARTIAL_HISTORY");
    if (!record(node) || node.id !== key || !Array.isArray(node.children) ||
        !(node.parent === null || typeof node.parent === "string") ||
        !(node.message === null || record(node.message))) fail("INVALID_NODE");
    if (node.message !== null) {
      id(node.message.id);
      if (!record(node.message.author) || typeof node.message.author.role !== "string") fail("INVALID_MESSAGE");
    }
    if (node.parent === null) roots.push(key);
    else if (!map.has(node.parent)) fail("BROKEN_PARENT");
    if (new Set(node.children).size !== node.children.length) fail("DUPLICATE_CHILD");
    for (const child of node.children) {
      if (typeof child !== "string" || map.get(child)?.parent !== key) fail("BROKEN_CHILD");
    }
  }
  if (roots.length !== 1 || !map.has(payload.current_node)) fail("INVALID_TREE");
  const stack = [roots[0]];
  const seen = new Set();
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key)) fail("TREE_CYCLE");
    seen.add(key);
    for (const child of map.get(key).children) stack.push(child);
  }
  if (seen.size !== map.size) fail("DISCONNECTED_TREE");
  const branch = [];
  for (let key = payload.current_node; key !== null; key = map.get(key).parent) branch.push(map.get(key));
  return branch.reverse();
}

function revision(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !value.length || value.length > 1024) fail("INVALID_REVISION");
  return value;
}

function makeSnapshot(identity, detail, now = () => new Date()) {
  if (!record(detail) || detail.completeness !== "full") fail("PARTIAL_HISTORY");
  if (detail.temporary !== false) fail("TEMPORARY_OR_UNKNOWN");
  if (detail.streaming !== false) fail("STREAMING_OR_UNKNOWN");
  const conversationId = id(detail.conversationId);
  const projectId = detail.projectId == null ? null : id(detail.projectId);
  const payload = cleanJson(detail.payload);
  if (!record(payload)) fail("INVALID_JSON");
  if (payload.is_temporary_chat === true || payload.is_do_not_remember === true || payload.is_temporary === true ||
      payload.is_ephemeral === true || payload.history_off === true) fail("TEMPORARY_OR_UNKNOWN");
  if (typeof payload.gizmo_id === "string" && payload.gizmo_id.startsWith("g-p-") &&
      payload.gizmo_id !== projectId) fail("PROJECT_MISMATCH");
  validateTree(payload, conversationId);
  const result = {
    schemaVersion: SCHEMA_VERSION, source: "chatgpt-cloud", identityKey: identityKey(identity),
    conversationId, projectId, capturedAt: now().toISOString(), completeness: "full",
    revision: detail.revisionTrusted === true ? revision(detail.revision) : null, payload,
  };
  // Диагностика наблюдения при архивировании, не доказательство завершения конкретного turn.
  if (detail.streamStatus !== undefined) {
    if (!["COMPLETE", "FAILURE"].includes(detail.streamStatus)) fail("STREAM_STATUS_UNKNOWN");
    result.streamStatus = detail.streamStatus;
  }
  if (detail.captureSource !== undefined) {
    if (!["native-cache-append","native-cache-initial"].includes(detail.captureSource)) fail("INVALID_SNAPSHOT");
    result.captureSource = detail.captureSource;
  }
  result.contentSha256 = contentDigest(result);
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) fail("PAYLOAD_LIMIT");
  return result;
}

function validateSnapshot(snapshot, accountKey, conversationKey) {
  if (!record(snapshot) || snapshot.schemaVersion !== SCHEMA_VERSION ||
      snapshot.source !== "chatgpt-cloud" || snapshot.completeness !== "full" ||
      snapshot.identityKey !== accountKey || hash(id(snapshot.conversationId)) !== conversationKey ||
      typeof snapshot.capturedAt !== "string" || !Number.isFinite(Date.parse(snapshot.capturedAt))) fail("INVALID_SNAPSHOT");
  if (snapshot.projectId !== null) id(snapshot.projectId);
  revision(snapshot.revision);
  if (snapshot.captureSource !== undefined && !["native-cache-append","native-cache-initial"].includes(snapshot.captureSource)) fail("INVALID_SNAPSHOT");
  if (snapshot.streamStatus !== undefined && !["COMPLETE", "FAILURE"].includes(snapshot.streamStatus)) fail("INVALID_SNAPSHOT");
  validateTree(snapshot.payload, snapshot.conversationId);
  if (snapshot.contentSha256 !== contentDigest(snapshot)) fail("ARCHIVE_INTEGRITY");
  return snapshot;
}

function contentDigest(snapshot) {
  const { capturedAt, contentSha256, ...content } = snapshot;
  return hash(JSON.stringify(content));
}

function titleText(value) {
  return typeof value === "string" && value.trim() ? value.replace(/[\r\n]/g, " ").slice(0, 500) : "Без названия";
}

function visibleMessage(message) {
  if (!message || !["user", "assistant"].includes(message.author.role)) return false;
  const meta = message.metadata;
  // Служебные записи не являются репликами, даже если API пометил recipient=all.
  if (["thoughts", "reasoning_recap", "reasoning"].includes(message.content?.content_type) ||
      message.channel === "analysis") return false;
  return meta?.is_visually_hidden_from_conversation !== true && meta?.is_hidden !== true &&
    meta?.visibility !== "hidden" && message.visibility !== "hidden" &&
    (message.recipient == null || message.recipient === "all");
}

function renderMarkdown(snapshot, digest) {
  const branch = validateTree(snapshot.payload, snapshot.conversationId);
  const lines = ["<!-- archive-sha256: " + digest + " -->", "# " + titleText(snapshot.payload.title), ""];
  if(snapshot.captureSource==="native-cache-initial")lines.push("<!-- Первичный снимок из штатного кеша приложения, без повторного чтения облачной истории. -->","");
  if(snapshot.captureSource==="native-cache-append")lines.push("<!-- Новые узлы добавлены из кеша приложения, без повторного чтения облачной истории. -->","");
  for (const node of branch) {
    const message = node.message;
    if (!visibleMessage(message)) continue;
    lines.push(message.author.role === "user" ? "## Пользователь" : "## Ассистент", "");
    const content = message.content;
    // Штатное текстовое представление сложного ответа уже хранится в снимке.
    // Это данные для экспорта, а не исполняемый код. Исходный JSON не меняем.
    const structured = message.author.role === "assistant" ? message.metadata?.model_dil_v2 : null;
    if (structured?.fallbackMarkdownVersion === 1 &&
        typeof structured.fallbackMarkdown === "string" && structured.fallbackMarkdown.trim()) {
      lines.push(structured.fallbackMarkdown, "");
      continue;
    }
    if (record(content) && ["text", "multimodal_text"].includes(content.content_type) && Array.isArray(content.parts)) {
      for (const part of content.parts) {
        lines.push(typeof part === "string" ? part : "[Нетекстовая часть: см. JSON]", "");
      }
    } else {
      lines.push("[Неподдерживаемый тип содержимого: см. JSON]", "");
    }
  }
  return lines.join("\n") + "\n";
}

function makeProject(identity, project) {
  if (!record(project)) fail("INVALID_PROJECT");
  const projectId = id(project.id);
  return { schemaVersion: SCHEMA_VERSION, identityKey: identityKey(identity), projectId,
    title: titleText(project.title), updatedAt: typeof project.updatedAt === "string" ? project.updatedAt.slice(0, 1024) : null };
}

module.exports = { MAX_BYTES, SCHEMA_VERSION, fail, record, id, hash, identityKey,
  makeSnapshot, validateSnapshot, contentDigest, renderMarkdown, titleText, makeProject, revision, validateTree, visibleMessage };
