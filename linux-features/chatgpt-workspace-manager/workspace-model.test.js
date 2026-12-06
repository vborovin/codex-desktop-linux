"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const m=require("../chatgpt-local-history/archive-model.js");
const w=require("./workspace-model.js");
const owner=w.ownerKey({accountId:"account",userId:"user"});
const k=id=>w.chatKey(owner,id),date="2026-12-06T09:00:00.000Z";
const init=()=>w.initial(owner),tx=(s,...commands)=>w.apply(s,owner,commands,s.revision);
function p(id="chat",status="continue",at=date,source="archive_only",text="answer"){
  const textDigest=m.hash(text),messageId="a",userMessageId="u",branchHeadId="a",projectId=null;
  return {ownerKey:owner,conversationId:id,projectId,title:id,branchHeadId,observedAt:at,freshness:source,
    transport:source==="observed"?"completed":"unknown",archive:source==="observed"?null:{key:m.hash(id),canonicalSha256:m.hash(text),streamStatus:null},
    answer:{messageId,userMessageId,textDigest,format:"text_parts",key:m.hash(JSON.stringify([owner,id,projectId,branchHeadId,userMessageId,messageId,textDigest]))},
    semantic:{kind:"classified",reason:null,status,parserVersion:1,summary:"Сводка",next:null,progress:null},actionable:false};
}
const ingest=projection=>({type:"ingest",projection});
const folder=(id,parentId=null)=>({type:"folder_create",id,parentId,name:id,order:0});
const thread=(s,id,chat,folderId=null)=>({type:"thread_create",id,title:id,folderId,conversationRef:k(chat),conversationRevision:s.chats.find(x=>x.id===k(chat)).revision});
test("импорт, прочитанность, ручной статус и повтор без сброса меток",()=>{
  const a=tx(init(),ingest(p())),chat=a.chats[0],key=chat.projection.answer.key;
  const b=tx(a,{type:"seen",id:chat.id,revision:0,answerKey:key},{type:"override",id:chat.id,revision:1,answerKey:key,status:"needs_review"});
  assert.equal(w.page(b).items[0].unread,false);assert.equal(w.page(b).items[0].status,"needs_review");
  assert.equal(w.page(b).items[0].modelStatus,"continue");assert.equal(tx(b,ingest(p())),b);
  const c=tx(b,ingest(p("chat","needs_build","2026-12-06T10:00:00Z","archive_only","new")));
  assert.equal(c.chats[0].override,null);assert.equal(w.page(c).items[0].unread,true);assert.equal(w.page(c).items[0].status,"needs_build");
  assert.throws(()=>tx(c,{type:"seen",id:chat.id,revision:3,answerKey:key}),{code:"ANSWER_CHANGED"});
  assert.equal(a.chats[0].lastSeenAnswerKey,null);
});
test("старое архивное наблюдение не вытесняет более новое; unavailable сохраняет метаданные",()=>{
  const a=tx(init(),ingest(p("chat","needs_review","2026-12-06T10:00:00Z","observed")));
  assert.equal(tx(a,ingest(p())),a);
  const b=tx(a,{type:"unavailable",id:k("chat"),revision:0});
  assert.equal(w.page(b).items[0].status,"unclassified");assert.equal(w.page(b).items[0].transport,"unavailable");
  assert.equal(b.chats[0].projection.semantic.status,"needs_review");
});
test("CAS всего индекса и сущности, пакет атомарен при ошибке",()=>{
  const a=tx(init(),folder("root"));
  assert.throws(()=>w.apply(a,owner,[folder("other")],0),{code:"REVISION_CONFLICT"});
  assert.throws(()=>tx(a,folder("other"),{type:"folder_update",id:"root",revision:9,parentId:null,name:"x",order:0}),{code:"REVISION_CONFLICT"});
  assert.equal(a.folders.length,1);
});
test("дерево папок, цикл, максимальная глубина и перенос содержимого при удалении",()=>{
  let a=tx(init(),folder("root"),folder("child","root"),ingest(p()));
  assert.throws(()=>tx(a,{type:"folder_update",id:"root",revision:0,parentId:"child",name:"root",order:0}),{code:"FOLDER_CYCLE"});
  a=tx(a,thread(a,"flow","chat","child"));
  a=tx(a,{type:"project_link",cloudProjectId:"g-p-project",folderId:"child",title:"Проект",revision:null});
  a=tx(a,{type:"folder_remove",id:"child",revision:0,moveContents:true});
  assert.equal(a.threads[0].folderId,"root");assert.equal(a.projects[0].folderId,"root");assert.equal(a.chats.length,1);
  let d=init();for(let i=0;i<16;i++)d=tx(d,folder("f"+i,i?"f"+(i-1):null));
  assert.throws(()=>tx(d,folder("too-deep","f15")),{code:"FOLDER_DEPTH"});
});
test("одна строка на поток, скрытие обратимо, облачный проект не меняется",()=>{
  let a=tx(init(),ingest(p()),folder("work"));a=tx(a,thread(a,"flow","chat","work"));
  assert.equal(w.page(a).total,1);assert.equal(w.page(a).items[0].kind,"thread");
  assert.throws(()=>tx(a,thread(a,"other","chat")),{code:"CHAT_ALREADY_BOUND"});
  a=tx(a,{type:"chat_settings",id:k("chat"),revision:1,visibility:"hidden",pinned:true,folderId:null});
  assert.equal(w.page(a).total,0);assert.equal(w.page(a,{includeHidden:true}).items[0].pinned,true);
  a=tx(a,{type:"chat_settings",id:k("chat"),revision:2,visibility:"normal",pinned:true,folderId:null});
  assert.equal(w.page(a).items[0].projectId,null);assert.equal(w.page(a,{allFolders:false,folderId:"work"}).total,1);
});
test("строгая проекция, чужой владелец, запрет actionable и произвольных полей",()=>{
  for(const patch of [{ownerKey:m.hash("other")},{actionable:true},{payload:{}},{freshness:"live_verified"},{answer:null}]){
    assert.throws(()=>tx(init(),ingest({...p(),...patch})),{code:"INVALID_PROJECTION"});
  }
  assert.throws(()=>tx(init(),{type:"arbitrary"}),{code:"INVALID_COMMAND"});
});
test("порции и фильтры, устаревший cursor",()=>{
  const a=tx(init(),ingest(p("one")),ingest(p("two","needs_build")),ingest(p("three")));
  const first=w.page(a,{limit:1});assert.equal(first.total,3);assert.equal(first.nextOffset,1);
  assert.equal(w.page(a,{offset:1,revision:first.revision,limit:1}).items.length,1);
  assert.equal(w.page(a,{status:"needs_build"}).total,1);
  const b=tx(a,folder("new"));assert.throws(()=>w.page(b,{offset:1,revision:first.revision}),{code:"STALE_CURSOR"});
});
test("нагрузочная модель: 10000 чатов и 1000 потоков, квота и ограниченная страница",()=>{
  let s=init();
  for(let i=0;i<10000;i+=500)s=w.apply(s,owner,Array.from({length:500},(_,j)=>ingest(p("chat-"+(i+j)))),s.revision);
  for(let i=0;i<1000;i+=500)s=w.apply(s,owner,Array.from({length:500},(_,j)=>({type:"thread_create",id:"flow-"+(i+j),title:"Поток "+(i+j),
    folderId:null,conversationRef:k("chat-"+(i+j)),conversationRevision:0})),s.revision);
  const page=w.page(s);assert.equal(page.total,10000);assert.equal(page.items.length,50);
  assert.ok(Buffer.byteLength(JSON.stringify(s))<w.LIMITS.bytes);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<128*1024);
  assert.throws(()=>tx(s,ingest(p("overflow"))),{code:"INDEX_LIMIT"});
});

test("архив не доказывает доступность, не оживляет unavailable и не вытесняет observed",()=>{
  let a=tx(init(),ingest(p()));assert.equal(w.page(a).items[0].availability,"unknown");
  a=tx(a,{type:"unavailable",id:k("chat"),revision:0});
  a=tx(a,ingest(p("chat","continue","2026-12-06T11:00:00Z","archive_only","new")));
  assert.equal(w.page(a).items[0].availability,"unavailable");
  a=tx(a,ingest(p("chat","needs_review","2026-12-06T12:00:00Z","observed","live")));
  assert.equal(w.page(a).items[0].availability,"available");
  assert.equal(tx(a,ingest(p("chat","continue","2026-12-06T13:00:00Z","archive_only","later"))),a);
  assert.throws(()=>tx(a,ingest(p("chat","continue","2026-12-06T12:00:00Z","observed","conflict"))),{code:"OBSERVATION_CONFLICT"});
});
test("пакетный импорт пропускает неизмененный архив, не загружает observed, сохраняет ошибки отдельно",()=>{
  const {importArchivePage}=require("./workspace-import.js");
  let a=tx(init(),ingest(p("same")),ingest(p("live","continue",date,"observed")));
  const rows=["same","live","new","bad"].map(id=>({conversationId:id,projectId:null,key:m.hash(id),canonicalSha256:m.hash("answer")}));
  let reads=0;
  const reader={list:()=>({revision:"archive",items:rows,nextOffset:null}),read({key}){
    reads++;return key===m.hash("bad")?{ok:false,code:"STALE_SNAPSHOT"}:{ok:true,projection:p("new")};
  }};
  const workspace={archiveContexts(rows){return {revision:a.revision,items:w.archiveContexts(a,rows)};},
    transact({revision,commands}){a=w.apply(a,owner,commands,revision);return {revision:a.revision};}};
  const r=importArchivePage({reader,workspace,guard(){}});
  assert.equal(r.submitted,1);assert.equal(r.skipped,2);assert.equal(r.errors[0].code,"STALE_SNAPSHOT");assert.equal(reads,2);assert.equal(a.chats.length,3);
});

const {blank,catalogFor,renderTemplate}=require("./workspace-policy.js");
const setPolicy=(scope,id,p)=>({type:"policy_set",scope,id,policy:p});
const custom={id:"custom.mailbox",label:"Почта",description:"Требуется проверка почты"};
const conf=(patch={})=>({...blank(),...patch});
const tpl=(status,text)=>({status,text});
test("политики: глобальная область, родитель, папка и поток; ограничения только ужесточаются",()=>{
  let a=tx(init(),folder("root"),folder("child","root"),ingest(p()));
  a=tx(a,thread(a,"flow","chat","child"));
  a=tx(a,setPolicy("global",null,conf({statuses:[custom],templates:[tpl("continue","Общее")],maxContinuations:4})),
    setPolicy("folder","root",conf({templates:[tpl("continue","Родитель"),tpl(custom.id,"Проверь почту")],automationDisabled:true,maxContinuations:2})),
    setPolicy("folder","child",conf({statuses:[{...custom,label:"Почта COORD"}],templates:[tpl("continue","Дочернее")]})),
    setPolicy("thread","flow",conf({templates:[tpl("continue","Давай дальше {{thread.title}}")],maxContinuations:5})));
  const e=w.settings(a,"thread","flow").effective,get=id=>e.statuses.find(x=>x.id===id);
  assert.equal(get("continue").template,"Давай дальше {{thread.title}}");assert.equal(get("continue").source.scope,"thread");
  assert.equal(get(custom.id).label,"Почта COORD");assert.equal(get(custom.id).template,"Проверь почту");assert.equal(get(custom.id).requiresDecision,true);
  assert.equal(e.automationDisabled,true);assert.equal(e.maxContinuations,2);
  assert.equal(get("continue").automatic,false);
  assert.equal(renderTemplate(get("continue").template,{title:"NETWORK",url:null}),"Давай дальше NETWORK");
  assert.equal(renderTemplate("Открой {{conversation.url}}",{title:"NETWORK",url:null}),null);
  a=tx(a,setPolicy("thread","flow",conf({templates:[tpl("continue",null)]})));
  assert.equal(w.settings(a,"thread","flow").effective.statuses.find(x=>x.id==="continue").template,null);
  a=tx(a,setPolicy("thread","flow",null));
  assert.equal(w.settings(a,"thread","flow").effective.statuses.find(x=>x.id==="continue").template,"Дочернее");
});
test("валидатор политик: область, встроенные определения, неизвестные шаблоны и повторные ID",()=>{
  const a=init();
  for(const policy of [
    conf({statuses:[{...custom,id:"continue"}]}),conf({statuses:[custom,custom]}),
    conf({templates:[tpl("completed","Давай")]}),conf({templates:[tpl("continue","{{next}}")]}),
    conf({templates:[tpl("unknown","x")]}),conf({templates:[tpl("continue","x"),tpl("continue","y")]}),
    conf({maxContinuations:6}),conf({automationDisabled:"true"}),{...blank(),autoSend:true}
  ])assert.throws(()=>tx(a,setPolicy("global",null,policy)),{code:"INVALID_POLICY"});
  assert.throws(()=>tx(a,setPolicy("folder","unknown",blank())),{code:"INVALID_POLICY_SCOPE"});
  const b=tx(a,setPolicy("global",null,blank()));
  assert.throws(()=>w.apply(b,owner,[setPolicy("global",null,null)],a.revision),{code:"REVISION_CONFLICT"});
});
test("перемещение и удаление папки меняет действующий каталог, не облачный проект",()=>{
  let a=tx(init(),folder("parent"),folder("child","parent"),ingest(p()));
  a=tx(a,thread(a,"flow","chat","child"),setPolicy("folder","parent",conf({statuses:[custom]})));
  assert.equal(catalogFor(w.settings(a,"thread","flow").effective).has(custom.id),true);
  a=tx(a,{type:"folder_remove",id:"parent",revision:0,moveContents:true});
  assert.equal(catalogFor(w.settings(a,"thread","flow").effective).has(custom.id),false);
  assert.equal(a.policies.length,0);assert.equal(a.chats[0].cloudProjectId,null);
});
test("удаленный custom override не превращается в continue и не стирается молча",()=>{
  let a=tx(init(),ingest(p()),setPolicy("global",null,conf({statuses:[custom]})));
  const key=a.chats[0].projection.answer.key;
  a=tx(a,{type:"override",id:k("chat"),revision:0,answerKey:key,status:custom.id});
  assert.equal(w.page(a).items[0].status,custom.id);
  a=tx(a,setPolicy("global",null,null));
  assert.equal(w.page(a).items[0].status,"unclassified");assert.equal(a.chats[0].override.status,custom.id);
  assert.throws(()=>tx(a,{type:"override",id:k("chat"),revision:1,answerKey:key,status:custom.id}),{code:"INVALID_OVERRIDE"});
});
test("переклассификация того же снимка сохраняет прочитанность, ответ и время",()=>{
  const original=p(),unknown={...original,semantic:{kind:"unknown_status",reason:"UNKNOWN_STATUS",status:"unclassified",parserVersion:1,summary:null,next:null,progress:null}};
  let a=tx(init(),ingest(unknown));const key=original.answer.key;
  a=tx(a,{type:"seen",id:k("chat"),revision:0,answerKey:key},setPolicy("global",null,conf({statuses:[custom]})));
  const updated={...original,semantic:{...original.semantic,status:custom.id}};
  a=tx(a,{type:"reclassify",projection:updated});
  assert.equal(w.page(a).items[0].status,custom.id);assert.equal(w.page(a).items[0].unread,false);
  assert.equal(a.chats[0].projection.answer.key,key);assert.equal(a.chats[0].projection.observedAt,original.observedAt);
  assert.equal(tx(a,{type:"reclassify",projection:updated}),a);
  assert.throws(()=>tx(a,{type:"reclassify",projection:{...updated,observedAt:"2026-12-06T12:00:00Z"}}),{code:"OBSERVATION_CONFLICT"});
});
test("повторный импорт выбирает каталог области и переклассифицирует только архив",()=>{
  const {importArchivePage}=require("./workspace-import.js");
  let a=tx(init(),folder("root"),ingest(p("chat")),ingest(p("live","continue",date,"observed")));
  a=tx(a,{type:"chat_settings",id:k("chat"),revision:0,visibility:"normal",pinned:false,folderId:"root"},
    setPolicy("folder","root",conf({statuses:[custom]})));
  const items=["chat","live"].map(id=>({conversationId:id,projectId:null,key:m.hash(id),canonicalSha256:m.hash("answer")}));
  let reads=0;
  const reader={list:()=>({revision:"archive",items,nextOffset:null}),read(q,catalog){
    reads++;assert.equal(catalog.has(custom.id),true);assert.equal(q.key,m.hash("chat"));
    return {ok:true,projection:p("chat",custom.id)};
  }};
  const workspace={archiveContexts(rows){return {revision:a.revision,items:w.archiveContexts(a,rows)};},
    transact({revision,commands}){a=w.apply(a,owner,commands,revision);return {revision:a.revision};}};
  const r=importArchivePage({reader,workspace,guard(){},reclassify:true});
  assert.equal(r.submitted,1);assert.equal(r.skipped,1);assert.equal(reads,1);
  assert.equal(w.page(a).items.find(x=>x.conversationId==="chat").status,custom.id);
});
test("старый индекс v1 без policies читается и получает поле при первой записи",()=>{
  const old=init();delete old.policies;w.validate(old,owner);
  const a=tx(old,setPolicy("global",null,blank()));assert.equal(a.policies.length,1);assert.equal(old.policies,undefined);
});
