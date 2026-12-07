"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { isDeepStrictEqual } = require("node:util");
const m = require("./archive-model.js");

const uid = process.getuid();
const noFollow = fs.constants.O_NOFOLLOW;
const privateDir = 0o700;
const privateFile = 0o600;

function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function ensureDirectory(dir, isPrivate) {
  let stat = lstat(dir);
  if (!stat) {
    try { fs.mkdirSync(dir, { mode: privateDir }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    stat = fs.lstatSync(dir);
  }
  if (!stat.isDirectory() || (isPrivate && (stat.uid !== uid || (stat.mode & 0o777) !== privateDir))) {
    m.fail("UNSAFE_DIRECTORY");
  }
}

function ensureRoot(root) {
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) m.fail("UNSAFE_ROOT");
  const parts = resolved.slice(1).split(path.sep);
  let current = path.sep;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    ensureDirectory(current, i === parts.length - 1);
  }
  return resolved;
}

function safeFile(stat) {
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== privateFile || stat.nlink !== 1) {
    m.fail("UNSAFE_FILE");
  }
  if (stat.size > m.MAX_BYTES) m.fail("PAYLOAD_LIMIT");
}

function readFile(file) {
  const stat = lstat(file);
  if (!stat) return null;
  safeFile(stat);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow);
  try {
    safeFile(fs.fstatSync(fd));
    const data = fs.readFileSync(fd);
    if (data.length > m.MAX_BYTES) m.fail("PAYLOAD_LIMIT");
    return data;
  } finally { fs.closeSync(fd); }
}

function parse(data) {
  try { return JSON.parse(data.toString("utf8")); }
  catch { m.fail("INVALID_ARCHIVE_JSON"); }
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | noFollow);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, bytes, beforePublish = () => {}) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length > m.MAX_BYTES) m.fail("PAYLOAD_LIMIT");
  const existing = lstat(file);
  if (existing) safeFile(existing);
  const temporary = path.join(path.dirname(file), ".tmp-" + crypto.randomUUID());
  let fd;
  let created = false;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, privateFile);
    created = true;
    fs.fchmodSync(fd, privateFile);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    beforePublish();
    fs.renameSync(temporary, file);
    created = false;
    syncDirectory(path.dirname(file));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) fs.unlinkSync(temporary);
  }
}

function json(value) { return JSON.stringify(value) + "\n"; }

function defaultRoot() {
  const dataHome = process.env.XDG_DATA_HOME;
  return path.join(dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), ".local", "share"),
    "chatgpt-community", "local-history");
}

class ArchiveStore {
  constructor({ root = defaultRoot(), now = () => new Date() } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) m.fail("UNSAFE_ROOT");
    this.root = path.resolve(root);
    this.now = now;
  }

  account(identity) {
    return this.accountByKey(m.identityKey(identity));
  }

  accountByKey(key, existingOnly = false) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ACCOUNT_KEY");
    if (existingOnly && !lstat(path.join(this.root, "v1", "accounts", key))) m.fail("ACCOUNT_NOT_FOUND");
    const root = ensureRoot(this.root);
    const version = path.join(root, "v1");
    const accounts = path.join(version, "accounts");
    const account = path.join(accounts, key);
    for (const dir of [version, accounts, account, path.join(account, "conversations"), path.join(account, "projects")]) {
      ensureDirectory(dir, true);
    }
    return { key, account };
  }

  // Читатель не создает каталогов и не восстанавливает индекс автоматически.
  // Все пути ниже корня проверяются так же, как при записи.
  readAccount(identity) {
    return this.readAccountByKey(m.identityKey(identity));
  }

  readAccountByKey(key) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ACCOUNT_KEY");
    const account = path.join(this.root, "v1", "accounts", key);
    const parts = account.slice(1).split(path.sep);
    let current = path.sep;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = lstat(current);
      if (!stat) return null;
      const isPrivate = current === this.root || current.startsWith(this.root + path.sep);
      if (!stat.isDirectory() || (isPrivate && (stat.uid !== uid || (stat.mode & 0o777) !== privateDir))) m.fail("UNSAFE_DIRECTORY");
    }
    return { key, account };
  }

  loadCheckpoint(identity) {
    const context = this.readAccount(identity);
    if (!context) return null;
    const bytes = readFile(path.join(context.account, "sync-checkpoint.json"));
    if (!bytes) return null;
    const envelope = parse(bytes);
    if (!m.record(envelope) || envelope.version !== 1 || envelope.identityKey !== context.key ||
        !m.record(envelope.data) || envelope.digest !== m.hash(JSON.stringify(envelope.data))) m.fail("INVALID_CHECKPOINT");
    return envelope.data;
  }

  saveCheckpoint(identity, data, assertCurrent = () => {}) {
    assertCurrent();
    return this.withLock(identity, context => {
      const envelope = {version: 1, identityKey: context.key, data, digest: m.hash(JSON.stringify(data))};
      atomicWrite(path.join(context.account, "sync-checkpoint.json"), json(envelope), assertCurrent);
    });
  }

  viewerIndex(identity) {
    const context = this.readAccount(identity);
    if (!context) return { conversations: {}, projects: {} };
    const index = this.readIndex(context);
    if (!index) m.fail("INDEX_UNAVAILABLE");
    return index;
  }

  viewerSnapshot(identity, key) {
    return this.viewerSnapshotEntry(identity, key).snapshot;
  }

  viewerSnapshotEntry(identity, key) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ARCHIVE_ENTRY");
    const context = this.readAccount(identity);
    if (!context) m.fail("CHAT_NOT_FOUND");
    const dir = path.join(context.account, "conversations");
    for (const entry of [dir, path.join(dir, key)]) {
      const stat = lstat(entry);
      if (!stat) m.fail("CHAT_NOT_FOUND");
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== privateDir) m.fail("UNSAFE_DIRECTORY");
    }
    const bytes = readFile(path.join(dir, key, "conversation.json"));
    if (!bytes) m.fail("CHAT_NOT_FOUND");
    return { snapshot: m.validateSnapshot(parse(bytes), context.key, key), canonicalSha256: m.hash(bytes) };
  }

  withLock(identity, work) {
    return this.withAccountLock(this.account(identity), work);
  }

  withAccountLock(context, work) {
    const lock = path.join(context.account, ".writer.lock");
    let fd;
    try {
      fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, privateFile);
    } catch (error) {
      if (error.code === "EEXIST") m.fail("ARCHIVE_BUSY");
      throw error;
    }
    try { return work(context); }
    finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }

  readSnapshot(context, key) {
    const dir = path.join(context.account, "conversations", key);
    if (!lstat(dir)) return null;
    ensureDirectory(dir, true);
    const bytes = readFile(path.join(dir, "conversation.json"));
    if (!bytes) return null;
    return { dir, bytes, snapshot: m.validateSnapshot(parse(bytes), context.key, key) };
  }

  getRevision(identity, conversationId) {
    const context = this.account(identity);
    const saved = this.readSnapshot(context, m.hash(m.id(conversationId)));
    return saved ? { exists: true, revision: saved.snapshot.revision, projectId: saved.snapshot.projectId } : { exists: false, revision: null, projectId: null };
  }

  derive(saved, assertCurrent = () => {}) {
    const { dir, bytes, snapshot } = saved;
    const digest = m.hash(bytes);
    const meta = {
      schemaVersion: m.SCHEMA_VERSION, conversationId: snapshot.conversationId,
      projectId: snapshot.projectId, title: m.titleText(snapshot.payload.title),
      capturedAt: snapshot.capturedAt, revision: snapshot.revision, canonicalSha256: digest,
    };
    const markdown = m.renderMarkdown(snapshot, digest);
    for (const [name, content] of [["conversation.md", markdown], ["metadata.json", json(meta)]]) {
      assertCurrent();
      const file = path.join(dir, name);
      const old = readFile(file);
      if (!old || !old.equals(Buffer.from(content))) atomicWrite(file, content, assertCurrent);
    }
    return meta;
  }

  readIndex(context) {
    const bytes = readFile(path.join(context.account, "index.json"));
    if (!bytes) return null;
    let value;
    try { value = parse(bytes); } catch { return null; }
    if (!m.record(value) || value.schemaVersion !== m.SCHEMA_VERSION ||
        value.identityKey !== context.key || !m.record(value.conversations) ||
        !m.record(value.projects)) return null;
    return value;
  }

  writeIndex(context, index, assertCurrent = () => {}) {
    const file = path.join(context.account, "index.json");
    const bytes = json(index);
    const old = readFile(file);
    if (!old || !old.equals(Buffer.from(bytes))) atomicWrite(file, bytes, assertCurrent);
  }

  rebuild(context, assertCurrent = () => {}) {
    const index = { schemaVersion: m.SCHEMA_VERSION, identityKey: context.key,
      conversations: Object.create(null), projects: Object.create(null) };
    for (const key of fs.readdirSync(path.join(context.account, "conversations")).sort()) {
      assertCurrent();
      if (!/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ARCHIVE_ENTRY");
      const saved = this.readSnapshot(context, key);
      if (saved) index.conversations[key] = this.derive(saved, assertCurrent);
    }
    for (const key of fs.readdirSync(path.join(context.account, "projects")).sort()) {
      assertCurrent();
      if (!/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ARCHIVE_ENTRY");
      const dir = path.join(context.account, "projects", key);
      ensureDirectory(dir, true);
      const bytes = readFile(path.join(dir, "project.json"));
      if (!bytes) continue;
      const project = parse(bytes);
      if (!m.record(project) || project.schemaVersion !== m.SCHEMA_VERSION ||
          project.identityKey !== context.key || m.hash(m.id(project.projectId)) !== key) m.fail("INVALID_PROJECT");
      index.projects[key] = project;
    }
    this.writeIndex(context, index, assertCurrent);
    return index;
  }

  recover(identity, assertCurrent = () => {}) {
    assertCurrent();
    return this.withLock(identity, context => {
      const index = this.rebuild(context, assertCurrent);
      return { conversations: Object.keys(index.conversations).length, projects: Object.keys(index.projects).length };
    });
  }

  // Проверка без записи, только для остановленного приложения.
  // Не захватывает и не удаляет lock, не чинит небезопасные файлы.
  inspectDerived(accountKey, progress = () => {}) {
    const context = this.readAccountByKey(accountKey);
    if (!context) m.fail("ACCOUNT_NOT_FOUND");
    const lock = path.join(context.account, ".writer.lock");
    const check = () => { if (lstat(lock)) m.fail("ARCHIVE_BUSY"); };
    const privateDirectory = dir => {
      const st = lstat(dir);
      if (!st || !st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== privateDir) m.fail("UNSAFE_DIRECTORY");
    };
    check();
    const indexPath = path.join(context.account, "index.json");
    const before = readFile(indexPath);
    const index = this.readIndex(context);
    const result = { healthy: false, indexState: index ? "present" : before ? "invalid" : "missing",
      conversations: 0, projects: 0, incompleteDirectories: 0, missingIndexEntries: 0,
      mismatchedIndexEntries: 0, orphanIndexEntries: 0, missingMetadata: 0,
      mismatchedMetadata: 0, missingMarkdown: 0, mismatchedMarkdown: 0 };
    const remaining = { conversations: new Set(Object.keys(index?.conversations ?? {})),
      projects: new Set(Object.keys(index?.projects ?? {})) };
    function compareIndex(kind, key, expected) {
      remaining[kind].delete(key);
      const table = index?.[kind];
      if (!table || !Object.hasOwn(table, key)) result.missingIndexEntries++;
      else if (!isDeepStrictEqual(table[key], expected)) result.mismatchedIndexEntries++;
    }
    let processed=0;
    for (const kind of ["conversations", "projects"]) {
      const dir = path.join(context.account, kind);
      privateDirectory(dir);
      for (const key of fs.readdirSync(dir).sort()) {
        check();
        if (!/^[a-f0-9]{64}$/.test(key)) m.fail("INVALID_ARCHIVE_ENTRY");
        const entry = path.join(dir,key);
        privateDirectory(entry);
        const bytes=readFile(path.join(entry,kind==="conversations"?"conversation.json":"project.json"));
        if (!bytes) { result.incompleteDirectories++; continue; }
        if (kind==="conversations") {
          const snapshot=m.validateSnapshot(parse(bytes),context.key,key),digest=m.hash(bytes);
          const expected={schemaVersion:m.SCHEMA_VERSION,conversationId:snapshot.conversationId,
            projectId:snapshot.projectId,title:m.titleText(snapshot.payload.title),capturedAt:snapshot.capturedAt,
            revision:snapshot.revision,canonicalSha256:digest};
          result.conversations++;compareIndex(kind,key,expected);
          const meta=readFile(path.join(entry,"metadata.json"));
          if(!meta)result.missingMetadata++;
          else { let equal=false;try{equal=isDeepStrictEqual(parse(meta),expected);}catch{} if(!equal)result.mismatchedMetadata++; }
          const md=readFile(path.join(entry,"conversation.md"));
          if(!md)result.missingMarkdown++;
          else if(!md.equals(Buffer.from(m.renderMarkdown(snapshot,digest))))result.mismatchedMarkdown++;
        } else {
          const project=parse(bytes);
          if(!m.record(project)||project.schemaVersion!==m.SCHEMA_VERSION||
            project.identityKey!==context.key||m.hash(m.id(project.projectId))!==key)m.fail("INVALID_PROJECT");
          result.projects++;compareIndex(kind,key,project);
        }
        if(++processed%50===0)progress(processed);
      }
    }
    result.orphanIndexEntries=remaining.conversations.size+remaining.projects.size;
    check();const after=readFile(indexPath);check();
    if(Boolean(before)!==Boolean(after)||(before&&!before.equals(after)))m.fail("ARCHIVE_CHANGED");
    result.healthy=result.indexState==="present"&&["incompleteDirectories","missingIndexEntries","mismatchedIndexEntries",
      "orphanIndexEntries","missingMetadata","mismatchedMetadata","missingMarkdown","mismatchedMarkdown"].every(k=>result[k]===0);
    return result;
  }

  // Явная локальная операция для владельца файлов. Не принимает облачные
  // учетные данные и не читает другие области. Использует тот же writer lock.
  rebuildDerived(accountKey) {
    return this.withAccountLock(this.accountByKey(accountKey, true), context => {
      const index = this.rebuild(context);
      return { conversations: Object.keys(index.conversations).length, projects: Object.keys(index.projects).length };
    });
  }

  saveConversation(identity, detail, assertCurrent = () => {}, {expectedCanonicalSha256} = {}) {
    assertCurrent();
    let snapshot;
    try { snapshot = m.makeSnapshot(identity, detail, this.now); }
    catch (error) { error.archiveInput = true; throw error; }
    return this.withLock(identity, context => {
      const key = m.hash(snapshot.conversationId);
      const previous = this.readSnapshot(context, key);
      // Живой опрос не должен затереть снимок, записанный другим проходом
      // после начала сетевого чтения. Сверка выполняется под общим writer lock.
      if (expectedCanonicalSha256 !== undefined &&
          (previous ? m.hash(previous.bytes) : null) !== expectedCanonicalSha256) m.fail("STALE_SNAPSHOT");
      const changed = !previous || m.contentDigest(previous.snapshot) !== m.contentDigest(snapshot);
      const dir = path.join(context.account, "conversations", key);
      ensureDirectory(dir, true);
      const bytes = changed ? Buffer.from(json(snapshot)) : previous.bytes;
      assertCurrent();
      if (changed) atomicWrite(path.join(dir, "conversation.json"), bytes, assertCurrent);
      // После публикации JSON ошибки представлений не отменяют каноническую запись.
      try {
        const meta = this.derive({ dir, bytes, snapshot: changed ? snapshot : previous.snapshot }, assertCurrent);
        const index = this.readIndex(context) ?? this.rebuild(context, assertCurrent);
        index.conversations[key] = meta;
        this.writeIndex(context, index, assertCurrent);
        return { changed, derivedReady: true,
          ...(expectedCanonicalSha256!==undefined?{canonicalSha256:m.hash(bytes)}:{}) };
      } catch {
        return { changed, derivedReady: false,
          ...(expectedCanonicalSha256!==undefined?{canonicalSha256:m.hash(bytes)}:{}) };
      }
    });
  }

  saveProject(identity, project, assertCurrent = () => {}) {
    assertCurrent();
    const value = m.makeProject(identity, project);
    return this.withLock(identity, context => {
      const key = m.hash(value.projectId);
      const dir = path.join(context.account, "projects", key);
      ensureDirectory(dir, true);
      const file = path.join(dir, "project.json");
      const bytes = Buffer.from(json(value));
      const old = readFile(file);
      const changed = !old || !old.equals(bytes);
      assertCurrent();
      if (changed) atomicWrite(file, bytes, assertCurrent);
      try {
        const index = this.readIndex(context) ?? this.rebuild(context, assertCurrent);
        index.projects[key] = value;
        this.writeIndex(context, index, assertCurrent);
        return { changed, derivedReady: true };
      } catch { return { changed, derivedReady: false }; }
    });
  }
}

module.exports = { ArchiveStore, defaultRoot };
