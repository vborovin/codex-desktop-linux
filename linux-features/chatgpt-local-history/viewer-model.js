"use strict";

const m = require("./archive-model.js");
const { staticVisuals } = require("./viewer-visuals.js");
const { compileInteractive } = require("./viewer-interactive.js");
const { compileChecklist } = require("./viewer-checklist.js");
const CATALOG_PAGE = 50;
const MESSAGE_PAGE = 15;
const MESSAGE_LIMIT = 65536;
const BRANCH_LIMIT = 200;

function offset(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100000) m.fail("INVALID_PAGE");
  return value;
}

function catalog(index, request = {}) {
  const start = offset(request.offset ?? 0);
  const search = request.search ?? "";
  if (typeof search !== "string" || search.length > 200) m.fail("INVALID_QUERY");
  const filter = request.project ?? "";
  if (typeof filter !== "string" || filter.length > 1024) m.fail("INVALID_QUERY");
  const projects = new Map();
  for (const [key, project] of Object.entries(index.projects)) {
    if (!m.record(project) || typeof project.projectId !== "string" ||
        m.hash(project.projectId) !== key || project.identityKey !== index.identityKey) m.fail("INDEX_UNAVAILABLE");
    projects.set(project.projectId, m.titleText(project.title));
  }
  const query = search.trim().toLocaleLowerCase();
  const rows = [];
  for (const [key, item] of Object.entries(index.conversations)) {
    if (!m.record(item) || typeof item.conversationId !== "string" ||
        m.hash(item.conversationId) !== key ||
        !(item.projectId === null || typeof item.projectId === "string") ||
        !Number.isFinite(Date.parse(item.capturedAt))) m.fail("INDEX_UNAVAILABLE");
    const title = m.titleText(item.title);
    const project = item.projectId === null ? "" : (projects.get(item.projectId) ?? "Проект без метаданных");
    if (filter === "none" && item.projectId !== null || filter !== "" && filter !== "none" && item.projectId !== filter) continue;
    if (query && !(title + " " + project).toLocaleLowerCase().includes(query)) continue;
    rows.push({ key, title, project, capturedAt: item.capturedAt });
  }
  rows.sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt) || a.key.localeCompare(b.key));
  return { total: rows.length, offset: start, pageSize: CATALOG_PAGE, items: rows.slice(start, start + CATALOG_PAGE),
    projects: [...projects].slice(0, 1000).map(([id, title]) => ({ id, title })) };
}

function messageView(message) {
  const content = message.content;
  const fallback = message.author.role === "assistant" ? message.metadata?.model_dil_v2 : null;
  let text = "", format = message.author.role === "assistant" ? "markdown" : "text";
  let attachments = 0, unsupported = false, clippedParts = false;
  if (m.record(content) && Array.isArray(content.parts)) {
    attachments = content.parts.filter(part => typeof part !== "string").length;
  }
  if (fallback?.fallbackMarkdownVersion === 1 && typeof fallback.fallbackMarkdown === "string" &&
      fallback.fallbackMarkdown.trim()) text = fallback.fallbackMarkdown;
  else if (m.record(content) && ["text", "multimodal_text"].includes(content.content_type) && Array.isArray(content.parts)) {
    // Собираем только ограниченный объем текста, не создавая копию многомегабайтного сообщения.
    const parts = [];
    let length = 0;
    for (const part of content.parts) {
      if (typeof part !== "string") continue;
      const separator = parts.length ? 2 : 0;
      const remaining = MESSAGE_LIMIT + 1 - length - separator;
      if (remaining <= 0) { if (part.length || separator) clippedParts = true; break; }
      const clipped = part.slice(0, remaining);
      parts.push(clipped);
      length += clipped.length + separator;
      if (clipped.length < part.length) { clippedParts = true; break; }
    }
    text = parts.join("\n\n");
  } else unsupported = true;
  const truncated = clippedParts || text.length > MESSAGE_LIMIT;
  return { role: message.author.role, format, text: text.slice(0, MESSAGE_LIMIT), truncated, attachments, unsupported,
    structured: Boolean(fallback), visuals: fallback?.fallbackMarkdownVersion === 1 ? staticVisuals(content?.parts) : [],
    interactive: fallback?.fallbackMarkdownVersion === 1 ? compileInteractive(content?.parts) : null,
    checklist: fallback?.fallbackMarkdownVersion === 1 ? compileChecklist(content?.parts) : null };
}

function conversationPage(snapshot, request = {}) {
  const payload = snapshot.payload;
  const active = m.validateTree(payload, snapshot.conversationId);
  const selected = request.branch ?? payload.current_node;
  const node = payload.mapping[selected];
  if (typeof selected !== "string" || !Object.hasOwn(payload.mapping, selected) || !node ||
      (selected !== payload.current_node && node.children.length !== 0)) m.fail("INVALID_BRANCH");
  const nodes = selected === payload.current_node ? active : [];
  if (selected !== payload.current_node) {
    for (let cursor = node; cursor; cursor = cursor.parent === null ? null : payload.mapping[cursor.parent]) nodes.push(cursor);
    nodes.reverse();
  }
  const messages = nodes.map(n => n.message).filter(m.visibleMessage);
  const tools = nodes.filter(n => n.message?.author?.role === "tool");
  const missingTools = tools.filter(n => {
    const c = n.message.content;
    return !c || (c.content_type === "code" && (typeof c.text !== "string" || !c.text.trim())) ||
      (c.content_type === "text" && (!Array.isArray(c.parts) || !c.parts.some(part => typeof part === "string" && part.trim())));
  }).length;
  const leaves = Object.values(payload.mapping).filter(n => n.children.length === 0);
  const alternatives = leaves.filter(n => n.id !== payload.current_node);
  const branches = [{ id: payload.current_node, label: "Активная ветка" }];
  for (const [i, branch] of alternatives.slice(0, BRANCH_LIMIT - 1).entries()) {
    branches.push({ id: branch.id, label: "Альтернативная ветка " + (i + 1) });
  }
  const start = offset(request.offset ?? 0);
  return { title: m.titleText(payload.title), capturedAt: snapshot.capturedAt, branch: selected,
    branches, branchCount: alternatives.length + 1, total: messages.length, offset: start,
    pageSize: MESSAGE_PAGE, tools: tools.length, missingTools,
    messages: messages.slice(start, start + MESSAGE_PAGE).map(messageView) };
}

module.exports = { catalog, conversationPage, messageView };
