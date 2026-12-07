"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const m=require("../chatgpt-local-history/archive-model.js");
const {projectArchive,projectObservation}=require("./conversation-state.js");
const {createArchiveReader}=require("./archive-reader.js");
const identity={accountId:"account",userId:"user"},other={accountId:"account",userId:"other"};
const date="2026-12-06T09:00:00.000Z",fixed=()=>new Date(date),key=m.hash("chat");
const F="\x60\x60\x60";
const wsp=status=>"Ответ\n\n"+F+"work-status-v1\n"+JSON.stringify({wsp:1,status,summary:"Сводка",next:null,progress:null})+"\n"+F;
const message=(id,role,text)=>({id,author:{role},content:{content_type:"text",parts:[text]}});
function detail(){
  return {conversationId:"chat",projectId:null,completeness:"full",temporary:false,streaming:false,payload:{
    conversation_id:"chat",title:"Пример",current_node:"a",mapping:{
      root:{id:"root",parent:null,children:["u"],message:null},
      u:{id:"u",parent:"root",children:["a","b"],message:message("u","user",wsp("completed"))},
      a:{id:"a",parent:"u",children:[],message:message("a","assistant",wsp("continue"))},
      b:{id:"b",parent:"u",children:[],message:message("b","assistant",wsp("needs_review"))}
    }}};
}
function append(d,parent,id,msg){const nodes=d.payload.mapping;nodes[parent].children.push(id);nodes[id]={id,parent,children:[],message:msg};d.payload.current_node=id;}
function entry(d=detail(),who=identity){const snapshot=m.makeSnapshot(who,d,fixed);return {snapshot,canonicalSha256:m.hash(JSON.stringify(snapshot)+"\n")};}
const archive=(d=detail())=>projectArchive({identity,key,entry:entry(d)});
function observe(d=detail(),patch={}){
  return projectObservation({identity,observation:{conversationId:d.conversationId,projectId:d.projectId,payload:d.payload,
    eligible:true,temporary:false,completeness:"full",branchHeadId:d.payload.current_node,messageId:"a",
    textComplete:true,transport:"completed",observedAt:date,...patch}});
}
test("архив: только активная ветка, стабильный ключ, без transport-доказательства и полных ответов",()=>{
  const d=detail(),a=archive(d);
  assert.equal(a.semantic.status,"continue");assert.equal(a.answer.messageId,"a");assert.equal(a.freshness,"archive_only");
  assert.equal(a.transport,"unknown");assert.equal(a.actionable,false);
  assert.equal(archive(d).answer.key,a.answer.key);
  d.payload.current_node="b";const b=archive(d);
  assert.equal(b.semantic.status,"needs_review");assert.notEqual(b.answer.key,a.answer.key);
  d.payload.current_node="a";d.payload.mapping.a.message.content.parts=[wsp("needs_build")];
  assert.notEqual(archive(d).answer.key,a.answer.key);
  assert.equal(Object.hasOwn(a,"payload"),false);assert.equal(Object.hasOwn(a.answer,"text"),false);
});
test("новый user turn, скрытые записи и инструменты не подменяют актуальную реплику",()=>{
  const d=detail();
  append(d,"a","hidden",{...message("hidden","assistant",wsp("completed")),metadata:{is_hidden:true}});
  append(d,"hidden","tool",message("tool","tool",wsp("completed")));
  assert.equal(archive(d).semantic.status,"continue");
  append(d,"tool","u2",message("u2","user",wsp("continue")));
  assert.equal(archive(d).semantic.reason,"NO_CURRENT_ANSWER");
  append(d,"u2","reasoning",{...message("reasoning","assistant",wsp("continue")),channel:"analysis"});
  assert.equal(archive(d).answer,null);
});
test("несколько видимых assistant после user и повтор message ID не склеиваются",()=>{
  const d=detail();append(d,"a","a2",message("a2","assistant",wsp("continue")));
  assert.equal(archive(d).semantic.reason,"AMBIGUOUS_ASSISTANT_TURN");
  d.payload.mapping.a2.message.id="a";
  assert.equal(archive(d).semantic.reason,"AMBIGUOUS_MESSAGE_ID");
});
test("финальная реплика после промежуточного отчета определяется без склейки",()=>{
  const d=detail();
  d.payload.mapping.a.message.end_turn=false;
  const final={...message("a2","assistant",wsp("needs_review")),status:"finished_successfully",end_turn:true};
  append(d,"a","a2",final);
  assert.equal(archive(d).semantic.status,"needs_review");
  assert.equal(archive(d).answer.messageId,"a2");
  assert.equal(observe(d,{messageId:"a2"}).semantic.status,"needs_review");
  d.payload.mapping.a.message.end_turn=true;
  assert.equal(archive(d).semantic.reason,"AMBIGUOUS_ASSISTANT_TURN");
});
test("полные текстовые parts и fallback: конфликт не классифицируется",()=>{
  const d=detail(),a=d.payload.mapping.a.message;
  a.content.parts=["Введение",wsp("continue")];assert.equal(archive(d).semantic.status,"continue");
  a.metadata={model_dil_v2:{fallbackMarkdownVersion:1,fallbackMarkdown:wsp("needs_review")}};
  assert.equal(archive(d).semantic.reason,"CONFLICTING_TEXT_PROJECTIONS");
  a.content={content_type:"dil",parts:[{kind:"block"}]};
  assert.equal(archive(d).semantic.status,"needs_review");
  a.metadata.model_dil_v2.fallbackMarkdownVersion=2;
  assert.equal(archive(d).semantic.reason,"UNSUPPORTED_FALLBACK");
  delete a.metadata;a.content={content_type:"multimodal_text",parts:[wsp("continue"),{asset_pointer:"file"}]};
  assert.equal(archive(d).semantic.reason,"UNSUPPORTED_CONTENT");
});
test("разное оформление DIL и Markdown не конфликтует при совпадающем WSP",()=>{
  const d=detail(),a=d.payload.mapping.a.message;
  const raw=wsp("needs_review"),fallback=raw.replace("Ответ","**Ответ**");
  a.content.parts=[raw];a.metadata={model_dil_v2:{fallbackMarkdownVersion:1,fallbackMarkdown:fallback}};
  assert.equal(archive(d).semantic.status,"needs_review");
  assert.equal(observe(d).semantic.status,"needs_review");
  const key=archive(d).answer.key;
  a.content.parts=["Представление без WSP"];
  assert.equal(archive(d).answer.key,key);
  assert.equal(archive(d).semantic.status,"needs_review");
  a.content.parts=[raw];a.metadata.model_dil_v2.fallbackMarkdown="Представление без WSP";
  assert.equal(archive(d).semantic.status,"needs_review");
  a.content.parts=["Обычный ответ"];
  assert.equal(archive(d).semantic.reason,"NO_BLOCK");
  a.content.parts=[raw];a.metadata.model_dil_v2.fallbackMarkdown=wsp("needs_review").replace("Сводка","Другая сводка");
  assert.equal(archive(d).semantic.reason,"CONFLICTING_TEXT_PROJECTIONS");
  a.metadata.model_dil_v2.fallbackMarkdown=wsp("needs_review").replace('"wsp":1','"wsp":2');
  assert.equal(archive(d).semantic.reason,"CONFLICTING_TEXT_PROJECTIONS");
});
test("старые снимки совместимы, FAILURE сохраняется и блокирует классификацию",()=>{
  const d=detail();assert.equal(archive(d).archive.streamStatus,null);
  d.streamStatus="COMPLETE";assert.equal(archive(d).semantic.status,"continue");assert.equal(archive(d).transport,"unknown");
  d.streamStatus="FAILURE";const f=archive(d);assert.equal(f.archive.streamStatus,"FAILURE");
  assert.equal(f.semantic.reason,"ARCHIVE_STREAM_FAILURE");assert.equal(f.actionable,false);
  d.streamStatus="IS_STREAMING";assert.throws(()=>archive(d),{code:"STREAM_STATUS_UNKNOWN"});
});
test("нормализованное наблюдение разделяет транспорт и WSP, но не выдает разрешение",()=>{
  assert.equal(observe().semantic.status,"continue");assert.equal(observe().freshness,"observed");
  assert.equal(observe().actionable,false);
  for(const transport of ["unknown","idle","generating","failed","interrupted","unavailable"]){
    const p=observe(detail(),{transport});assert.equal(p.transport,transport);assert.equal(p.semantic.status,"unclassified");
  }
  assert.equal(observe(detail(),{messageId:"b"}).semantic.reason,"ANSWER_MISMATCH");
  assert.equal(observe(detail(),{textComplete:false}).semantic.reason,"UNCONFIRMED_TEXT");
  assert.throws(()=>observe(detail(),{branchHeadId:"b"}),{code:"INVALID_OBSERVATION"});
  assert.throws(()=>observe(detail(),{eligible:false}),{code:"INVALID_OBSERVATION"});
});
test("проверка аккаунта, целостности, проекта и ограничений",()=>{
  assert.throws(()=>projectArchive({identity:other,key,entry:entry()}),{code:"INVALID_SNAPSHOT"});
  const e=entry();e.snapshot.payload.title="Подмена";
  assert.throws(()=>projectArchive({identity,key,entry:e}),{code:"ARCHIVE_INTEGRITY"});
  const d=detail();d.payload.is_read_only=true;
  const archived=archive(d);
  assert.equal(archived.semantic.status,"continue");assert.equal(archived.actionable,false);
  assert.equal(archived.freshness,"archive_only");
  assert.throws(()=>observe(d),{code:"INELIGIBLE_CONTEXT"});
  d.payload.owner={user_id:"other"};
  assert.throws(()=>archive(d),{code:"INELIGIBLE_CONTEXT"});
});
function fixture(){
  let current=true,reads=0,e=entry();
  const index={identityKey:m.identityKey(identity),conversations:{},projects:{}};
  const meta=(id,digest)=>({schemaVersion:1,conversationId:id,projectId:null,title:id,capturedAt:date,canonicalSha256:digest});
  index.conversations[key]=meta("chat",e.canonicalSha256);
  const store={viewerIndex(who){assert.deepEqual(who,identity);return index;},
    viewerSnapshotEntry(who,k){assert.deepEqual(who,identity);assert.equal(k,key);reads++;return e;}};
  const reader=createArchiveReader({identity,store,guard(){if(!current)throw Error("private diagnostic");}});
  return {reader,index,meta,reads:()=>reads,revoke:()=>{current=false;},change:()=>{const d=detail();d.payload.title="Новый";e=entry(d);}};
}
test("индекс читается порциями без загрузки снимков, cursor привязан к ревизии",()=>{
  const f=fixture(),k=m.hash("second");f.index.conversations[k]=f.meta("second",m.hash("bytes"));
  const p=f.reader.list({limit:1});assert.equal(p.total,2);assert.equal(p.nextOffset,1);assert.equal(f.reads(),0);
  assert.equal(f.reader.list({offset:1,limit:1,revision:p.revision}).items.length,1);
  f.index.conversations[k].title="Изменен";
  assert.throws(()=>f.reader.list({offset:1,revision:p.revision}),{code:"STALE_CURSOR"});
  assert.throws(()=>f.reader.list({offset:1}),{code:"INVALID_PAGE"});
  assert.equal(f.reads(),0);
});
test("чтение выбранного снимка, гонка индекса и отозванная сессия",()=>{
  const f=fixture(),row=f.reader.list().items[0],query={key:row.key,canonicalSha256:row.canonicalSha256};
  assert.equal(f.reader.read(query).projection.semantic.status,"continue");assert.equal(f.reads(),1);
  f.change();assert.deepEqual(f.reader.read(query),{ok:false,code:"STALE_SNAPSHOT",key});
  f.revoke();assert.throws(()=>f.reader.read(query),{code:"SESSION_CHANGED"});assert.equal(f.reads(),2);
});
test("поврежденный или чужой индекс не читается",()=>{
  const f=fixture();f.index.identityKey=m.identityKey(other);
  assert.throws(()=>f.reader.list(),{code:"INDEX_UNAVAILABLE"});
  f.index.identityKey=m.identityKey(identity);f.index.conversations[key].conversationId="other";
  assert.throws(()=>f.reader.list(),{code:"INDEX_UNAVAILABLE"});
});

test("ограниченные области истории не становятся источником статусов",()=>{
  for(const patch of [{conversation_origin:"tpp"},{conversation_origin:"flora"},{context_scopes:["PRIVATE"]},{context_scopes:"GLOBAL"}]){
    const d=detail();Object.assign(d.payload,patch);
    assert.throws(()=>archive(d),{code:"INELIGIBLE_CONTEXT"});
    assert.throws(()=>observe(d),{code:"INELIGIBLE_CONTEXT"});
  }
  const d=detail();d.payload.context_scopes=["GLOBAL"];
  assert.equal(archive(d).semantic.status,"continue");
});
