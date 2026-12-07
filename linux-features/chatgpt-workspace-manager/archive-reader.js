"use strict";
const m=require("../chatgpt-local-history/archive-model.js");
const {ArchiveStore}=require("../chatgpt-local-history/archive-store.js");
const {projectArchive}=require("./conversation-state.js");
const {createStatusCatalog}=require("./status-catalog.js");
const {extractTransfer}=require("./transfer-context.js");
const HEX=/^[a-f0-9]{64}$/;
const hex=v=>typeof v==="string"&&HEX.test(v);
const validTime=v=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const MAX_ROWS=10000,MAX_PAGE=50;
const known=new Set(["CHAT_NOT_FOUND","INVALID_ARCHIVE_ENTRY","INVALID_SNAPSHOT","ARCHIVE_INTEGRITY","UNSAFE_DIRECTORY","UNSAFE_FILE",
  "PAYLOAD_LIMIT","INVALID_ARCHIVE_JSON","INELIGIBLE_CONTEXT","INVALID_TREE","PARTIAL_HISTORY","CONVERSATION_MISMATCH"]);
function row(key,x){
  if(!hex(key)||!m.record(x)||x.schemaVersion!==m.SCHEMA_VERSION||typeof x.conversationId!=="string"||
    !x.conversationId.trim()||x.conversationId.length>1024||m.hash(x.conversationId)!==key||
    !(x.projectId===null||typeof x.projectId==="string"&&x.projectId.length<=1024&&x.projectId.trim())||
    !validTime(x.capturedAt)||!hex(x.canonicalSha256))m.fail("INDEX_UNAVAILABLE");
  return {key,conversationId:x.conversationId,projectId:x.projectId,title:m.titleText(x.title),
    capturedAt:x.capturedAt,canonicalSha256:x.canonicalSha256};
}
// Создание только в доверенном worker. read-only методы ArchiveStore не создают
// каталоги и не восстанавливают индекс. Нет собственных сетевых запросов.
function createArchiveReader({identity,guard,root,store,catalog=createStatusCatalog()}={}){
  if(typeof guard!=="function")m.fail("INVALID_READER");
  const principal=Object.freeze({accountId:m.id(identity?.accountId),userId:m.id(identity?.userId)});
  const account=m.identityKey(principal);
  const source=store??new ArchiveStore({root});
  if(typeof source.viewerIndex!=="function"||typeof source.viewerSnapshotEntry!=="function")m.fail("INVALID_READER");
  let closed=false;
  function check(){if(closed)m.fail("SESSION_CHANGED");try{guard();}catch{closed=true;m.fail("SESSION_CHANGED");}}
  function scan(){
    check();
    const index=source.viewerIndex(principal);check();
    if(!m.record(index)||!m.record(index.conversations)||!m.record(index.projects))m.fail("INDEX_UNAVAILABLE");
    const keys=Object.keys(index.conversations);
    if(index.identityKey!==account&&!(index.identityKey===undefined&&keys.length===0&&Object.keys(index.projects).length===0))
      m.fail("INDEX_UNAVAILABLE");
    if(keys.length>MAX_ROWS)m.fail("INDEX_LIMIT");
    const rows=keys.sort().map(k=>row(k,index.conversations[k]));
    const rev=m.hash(JSON.stringify(rows));
    check();return {revision:rev,rows};
  }
  function list({offset=0,limit=MAX_PAGE,revision=null}={}){
    check();
    if(!Number.isSafeInteger(offset)||offset<0||offset>MAX_ROWS||!Number.isInteger(limit)||limit<1||limit>MAX_PAGE||
       !(revision===null||hex(revision))||(offset!==0&&revision===null))m.fail("INVALID_PAGE");
    const {revision:rev,rows}=scan();
    if(revision!==null&&revision!==rev)m.fail("STALE_CURSOR");
    check();
    const items=rows.slice(offset,offset+limit);
    return {revision:rev,total:rows.length,items,nextOffset:offset+items.length<rows.length?offset+items.length:null};
  }
  function lookup(conversationId){
    check();const key=m.hash(m.id(conversationId)),index=source.viewerIndex(principal);check();
    if(!m.record(index)||!m.record(index.conversations)||
      index.identityKey!==account&&!(index.identityKey===undefined&&Object.keys(index.conversations).length===0))m.fail("INDEX_UNAVAILABLE");
    const item=index.conversations[key];return item===undefined?null:row(key,item);
  }
  function read({key,canonicalSha256}={},effectiveCatalog=catalog){
    check();if(!hex(key)||!hex(canonicalSha256))m.fail("INVALID_ARCHIVE_ENTRY");
    let result;
    try{
      const entry=source.viewerSnapshotEntry(principal,key);check();
      if(entry.canonicalSha256!==canonicalSha256)result={ok:false,code:"STALE_SNAPSHOT",key};
      else result={ok:true,projection:projectArchive({identity:principal,key,entry,catalog:effectiveCatalog})};
    }catch(e){check();result={ok:false,key,code:known.has(e?.code)?e.code:"ARCHIVE_UNAVAILABLE"};}
    check();return result;
  }
  function closure(conversationId,projectId,meta){
    check();if(!meta||meta.conversationId!==conversationId||meta.projectId!==projectId)return null;
    const entry=source.viewerSnapshotEntry(principal,meta.key);check();
    if(entry.canonicalSha256!==meta.canonicalSha256||entry.snapshot.projectId!==projectId)m.fail("STALE_SNAPSHOT");
    projectArchive({identity:principal,key:meta.key,entry,catalog});
    return entry.snapshot.payload.is_read_only===true?"read_only":null;
  }
  function transfer(conversationId,projectId){
    check();
    const meta=lookup(conversationId);if(!meta||meta.projectId!==projectId)return null;
    const entry=source.viewerSnapshotEntry(principal,meta.key);check();
    if(entry.canonicalSha256!==meta.canonicalSha256||entry.snapshot.projectId!==projectId)m.fail("STALE_SNAPSHOT");
    // Проверяем принадлежность и допустимость через обычную проекцию архива.
    projectArchive({identity:principal,key:meta.key,entry,catalog});
    const result=extractTransfer(m.validateTree(entry.snapshot.payload,conversationId),{source:"archive"});
    check();return result?{...result,capturedAt:meta.capturedAt}:null;
  }
  function projects(){
    check();const index=source.viewerIndex(principal);check();
    if(!m.record(index)||!m.record(index.projects)||!m.record(index.conversations)||
      index.identityKey!==account&&!(index.identityKey===undefined&&Object.keys(index.projects).length===0&&Object.keys(index.conversations).length===0))m.fail("INDEX_UNAVAILABLE");
    const values=Object.entries(index.projects);
    if(values.length>MAX_ROWS)m.fail("INDEX_LIMIT");
    const result=values.map(([key,p])=>{
      if(!m.record(p)||p.identityKey!==account||typeof p.projectId!=="string"||p.projectId.length>1024||m.hash(p.projectId)!==key)m.fail("INDEX_UNAVAILABLE");
      return {id:p.projectId,title:m.titleText(p.title)};
    });
    check();return result.slice(0,2000);
  }
  return Object.freeze({list,scan,lookup,read,closure,transfer,projects,close(){closed=true;}});
}
module.exports={createArchiveReader,MAX_ROWS,MAX_PAGE};
