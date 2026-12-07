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

test("быстрое обновление читает индекс один раз, обрабатывает только изменения и сохраняет состояние потоков",()=>{
  const {createIncrementalImporter}=require("./workspace-import.js");
  let a=tx(init(),ingest(p("same")),ingest(p("changed")),ingest(p("live","continue",date,"observed")));
  a=tx(a,thread(a,"flow","changed"));
  const old=a.chats.find(x=>x.id===k("changed"));
  a=tx(a,{type:"seen",id:old.id,revision:old.revision,answerKey:old.projection.answer.key});
  const later="2026-12-06T10:00:00Z";
  const snapshots=[p("same"),p("changed","needs_build",later,"archive_only","new-answer"),p("live"),
    p("new"),p("bad")];
  const rows=snapshots.map(x=>({conversationId:x.conversationId,projectId:null,key:x.archive.key,canonicalSha256:x.archive.canonicalSha256,capturedAt:x.observedAt}));
  let scans=0;const reads=[];
  const reader={scan(){scans++;return {rows};},read({key}){
    reads.push(key);return key===m.hash("bad")?{ok:false,code:"STALE_SNAPSHOT"}:{ok:true,projection:snapshots.find(x=>x.archive.key===key)};
  }};
  const workspace={archiveDigests(ids){return {revision:a.revision,items:a.chats.filter(c=>ids.includes(c.conversationId)).map(c=>({
    conversationId:c.conversationId,canonicalSha256:c.projection?.archive?.canonicalSha256??null,observed:c.projection?.freshness==="observed"}))};},
    archiveContexts(items){return {revision:a.revision,items:w.archiveContexts(a,items)};},
    metadata(){return {revision:a.revision};},
    transact({revision,commands}){a=w.apply(a,owner,commands,revision);return {revision:a.revision};}};
  const step=createIncrementalImporter({workspace,reader,guard(){},limit:1});
  assert.throws(()=>step(false),{code:"INVALID_IMPORT"});
  const first=step(true);assert.equal(first.total,5);assert.equal(first.unchanged,2);assert.equal(first.remaining,2);
  assert.equal(first.submitted,1);assert.deepEqual(reads,[m.hash("changed")]);
  assert.equal(w.page(a,{kind:"thread"}).items[0].status,"needs_build");
  assert.equal(w.page(a,{kind:"thread"}).items[0].unread,true);
  const rest=[step(false),step(false)];assert.equal(scans,1);assert.equal(rest[1].remaining,0);
  assert.equal(rest.reduce((n,r)=>n+r.submitted,0),1);
  assert.equal(rest.flatMap(r=>r.errors)[0].code,"STALE_SNAPSHOT");
  assert.ok(!reads.includes(m.hash("same")));assert.ok(!reads.includes(m.hash("live")));
  assert.throws(()=>step(false),{code:"INVALID_IMPORT"});
  rows.splice(rows.findIndex(x=>x.conversationId==="bad"),1);
  const before=a.revision,n=reads.length,done=step(true);
  assert.equal(done.remaining,0);assert.equal(done.unchanged,4);assert.equal(done.processed,0);
  assert.equal(a.revision,before);assert.equal(reads.length,n);assert.equal(scans,2);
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
  const old=init();delete old.policies;delete old.capsules;w.validate(old,owner);
  const a=tx(old,setPolicy("global",null,blank()));assert.equal(a.policies.length,1);assert.equal(old.policies,undefined);
});

const capsuleFields={goal:"Продолжить разработку",decisions:"Rust",done:"Готова модель",remaining:"Тесты",constraints:"Без сборки",next:"Проверить изменения"};
const registered=(conversationId,projectId=null)=>({type:"register",conversationId,projectId,title:conversationId,folderId:null});
const draftCmd=(a,patch={})=>{const v=w.continuationView(a,"flow");return {type:"capsule_save",id:v.draft?.id??"capsule-1",threadId:"flow",
  threadRevision:v.source.threadRevision,conversationRevision:v.source.conversationRevision,answerKey:v.source.answerKey,
  reason:"manual",fields:capsuleFields,sourceUrl:v.suggestedUrl,at:date,...patch};};
const linkCmd=(a,id="next",patch={})=>{const x=w.continuationTarget(a,"flow",id);return {type:"continuation_link",id:"capsule-1",threadId:"flow",
  targetRef:x.ref,targetRevision:x.entityRevision,confirmed:true,at:date,...patch};};
function chain(){let a=tx(init(),ingest(p("chat","needs_context")),registered("next"),registered("third"));return tx(a,thread(a,"flow","chat"));}
test("W06: черновик не переключает активный чат, link атомарно добавляет поколение",()=>{
  let a=chain();const before=w.continuationView(a,"flow");
  assert.equal(before.currentStatus,"needs_context");assert.equal(before.seed.done,"Сводка");
  a=tx(a,draftCmd(a,{reason:"needs_context"}));
  const saved=w.continuationView(a,"flow");assert.equal(saved.generations.length,1);assert.equal(saved.draft.state,"draft");
  assert.ok(saved.prompt.includes("https://chatgpt.com/c/chat"));assert.ok(saved.prompt.includes("Проверить изменения"));
  assert.equal(a.threads[0].activeConversationRef,k("chat"));
  assert.throws(()=>tx(a,linkCmd(a,"next",{confirmed:false})),{code:"CONFIRM_CONTINUATION"});
  const b=tx(a,linkCmd(a));assert.equal(b.threads[0].activeConversationRef,k("next"));
  assert.equal(b.chats.find(x=>x.id===k("chat")).visibility,"superseded");
  assert.equal(a.chats.find(x=>x.id===k("chat")).visibility,"normal");
  const v=w.continuationView(b,"flow");assert.equal(v.generations.length,2);assert.equal(v.draft,null);
  assert.equal(v.generations[1].capsuleId,"capsule-1");assert.equal(w.capsuleDetail(b,"flow","capsule-1").prompt,saved.prompt);
  assert.equal(w.page(b).total,2);assert.equal(w.page(b,{includeHidden:true}).total,2);
  assert.equal(w.page(b).items.find(x=>x.kind==="thread").generation,2);
  assert.throws(()=>tx(b,linkCmd(a)),{code:"NOT_FOUND"});
});
test("W06: старые чаты в цепочке не становятся самостоятельными потоками и не могут быть целью",()=>{
  let a=chain();a=tx(a,draftCmd(a));a=tx(a,linkCmd(a));
  assert.throws(()=>w.continuationTarget(a,"flow","chat"),{code:"INVALID_CONTINUATION_TARGET"});
  assert.throws(()=>tx(a,thread(a,"other","chat")),{code:"CHAT_ALREADY_BOUND"});
  a=tx(a,draftCmd(a,{id:"capsule-2",reason:"historical"}));
  a=tx(a,linkCmd(a,"third",{id:"capsule-2"}));
  const v=w.continuationView(a,"flow");
  assert.deepEqual(v.generations.map(x=>x.conversationId),["chat","next","third"]);
  assert.equal(v.generations[2].reason,"historical");assert.equal(w.page(a).total,1);
});
test("W06: устаревшая капсула блокируется при новом ответе, повторное сохранение явно обновляет источник",()=>{
  let a=chain();a=tx(a,draftCmd(a));
  a=tx(a,ingest(p("chat","continue","2026-12-06T11:00:00Z","archive_only","new")));
  const v=w.continuationView(a,"flow");assert.equal(v.draftStale,true);assert.equal(v.prompt,null);
  assert.throws(()=>tx(a,linkCmd(a)),{code:"CAPSULE_STALE"});
  a=tx(a,draftCmd(a));assert.equal(w.continuationView(a,"flow").draftStale,false);
  a=tx(a,linkCmd(a));assert.equal(a.threads[0].activeConversationRef,k("next"));
});
test("W06: другой проект, скрытый чат, чужая привязка и устаревшая ревизия отклоняются",()=>{
  let a=chain();a=tx(a,registered("project","g-p-project"),draftCmd(a));
  assert.throws(()=>w.continuationTarget(a,"flow","project"),{code:"PROJECT_MISMATCH"});
  const x=linkCmd(a);a=tx(a,{type:"chat_settings",id:k("next"),revision:0,visibility:"hidden",pinned:false,folderId:null});
  assert.throws(()=>tx(a,x),{code:"REVISION_CONFLICT"});
  assert.throws(()=>w.continuationTarget(a,"flow","next"),{code:"INVALID_CONTINUATION_TARGET"});
  assert.throws(()=>tx(a,{...x,targetRef:k("project"),targetRevision:0}),{code:"PROJECT_MISMATCH"});
  assert.equal(a.threads[0].activeConversationRef,k("chat"));
});
test("W06: точная схема, лимит капсулы, ссылка только на исходный чат и удаление черновика",()=>{
  let a=chain();
  for(const fields of [{...capsuleFields,goal:" "},{...capsuleFields,done:"x".repeat(3001)},{...capsuleFields,secret:"x"},
    {...capsuleFields,done:"я".repeat(3000),remaining:"я".repeat(3000)}])
    assert.throws(()=>tx(a,draftCmd(a,{fields})),{code:"INVALID_CAPSULE"});
  for(const sourceUrl of ["https://evil.invalid/c/chat","https://chatgpt.com/c/other","https://chatgpt.com/c/chat?token=x"])
    assert.throws(()=>tx(a,draftCmd(a,{sourceUrl})),{code:"INVALID_CAPSULE_URL"});
  a=tx(a,draftCmd(a));
  assert.throws(()=>tx(a,draftCmd(a,{id:"other"})),{code:"CAPSULE_EXISTS"});
  a=tx(a,{type:"capsule_discard",id:"capsule-1",threadId:"flow"});
  assert.equal(w.continuationView(a,"flow").draft,null);assert.equal(a.threads[0].generations.length,1);
});
test("W06: зарегистрированные чаты и историческая ссылка на проект, без доказательства доступа",()=>{
  let a=tx(init(),registered("old","g-p-project"),registered("new","g-p-project"));
  a=tx(a,thread(a,"flow","old"));
  const v=w.continuationView(a,"flow");assert.equal(v.suggestedUrl,null);assert.equal(v.source.answerKey,null);
  assert.throws(()=>tx(a,draftCmd(a,{reason:"needs_context"})),{code:"INVALID_CAPSULE"});
  a=tx(a,draftCmd(a,{reason:"historical",sourceUrl:"https://chatgpt.com/g/g-p-project-slug/c/old"}));
  assert.equal(w.continuationTarget(a,"flow","new").availability,"unknown");
  a=tx(a,linkCmd(a,"new"));
  assert.equal(a.capsules[0].reason,"historical");assert.equal(a.chats.find(x=>x.id===k("new")).availability,"unknown");
});
test("W06: старые индексы с policies без capsules совместимы, потерянный receipt отклоняется",()=>{
  const a=chain();delete a.capsules;w.validate(a,owner);
  const b=tx(a,draftCmd(a)),c=tx(b,linkCmd(b));c.capsules=[];
  assert.throws(()=>w.validate(c,owner),{code:"INVALID_CAPSULE"});
});

test("политика проекта: приоритет над фактической папкой, изоляция и контекст архивов",()=>{
  const projectId="g-p-sma",other="g-p-other";
  let a=tx(init(),folder("root"),folder("different"),{type:"project_link",cloudProjectId:projectId,folderId:"root",title:"SMA",revision:null});
  a=tx(a,setPolicy("global",null,conf({templates:[tpl("needs_build","Общее")],maxContinuations:4})),
    setPolicy("folder","root",conf({templates:[tpl("needs_build","Папка")],maxContinuations:2})),
    setPolicy("folder","different",conf({templates:[tpl("needs_build","Другая папка")],automationDisabled:true})),
    setPolicy("project",projectId,conf({statuses:[custom],templates:[tpl("needs_build","Сборка SMA"),tpl(custom.id,"Проверь почту")],maxContinuations:3})));
  const register=(conversationId,projectId,folderId=null)=>({type:"register",conversationId,projectId,title:conversationId,folderId});
  a=tx(a,register("old",projectId),register("next",projectId),register("another",other,"root"),register("free",projectId,"different"),register("outside",null));
  a=tx(a,thread(a,"flow","old","different"),thread(a,"other-flow","another","root"));
  const get=(e,id="needs_build")=>e.statuses.find(x=>x.id===id);
  const scope=()=>w.settings(a,"project",projectId).effective;
  assert.equal(get(scope()).template,"Сборка SMA");assert.equal(get(scope()).source.scope,"project");
  assert.equal(scope().maxContinuations,2);
  assert.equal(get(w.detail(a,"thread","flow").effectivePolicy).template,"Сборка SMA");
  assert.equal(w.detail(a,"thread","flow").effectivePolicy.automationDisabled,true);
  assert.equal(get(w.detail(a,"thread","other-flow").effectivePolicy).template,"Папка");
  assert.equal(get(w.detail(a,"chat",k("free")).effectivePolicy).template,"Сборка SMA");
  assert.equal(get(w.detail(a,"chat",k("outside")).effectivePolicy).template,"Общее");
  const archived=w.archiveContexts(a,[{conversationId:"unseen",projectId}])[0].effective;
  assert.equal(get(archived).template,"Сборка SMA");assert.equal(catalogFor(archived).has(custom.id),true);
  a=tx(a,setPolicy("thread","flow",conf({templates:[tpl("needs_build","Индивидуально")]})));
  assert.equal(get(w.settings(a,"thread","flow").effective).template,"Индивидуально");
  a=tx(a,setPolicy("thread","flow",null),setPolicy("project",projectId,conf({templates:[tpl("needs_build",null)]})));
  assert.equal(get(w.settings(a,"thread","flow").effective).template,null);
  a=tx(a,setPolicy("project",projectId,null));
  assert.equal(get(w.settings(a,"thread","flow").effective).template,"Другая папка");
  assert.equal(get(scope()).template,"Папка");
  assert.throws(()=>tx(a,setPolicy("project",null,blank())),{code:"INVALID_POLICY_SCOPE"});
  assert.throws(()=>tx(a,setPolicy("project","not-project",blank())),{code:"INVALID_POLICY_SCOPE"});
});

test("единое дерево: группа, проект, вложенный подпроект и поток наследуют правила по порядку",()=>{
  const projectId="g-p-sma",other="g-p-other",sub=(id,parentId=null,p=projectId)=>({...folder(id,parentId),projectId:p});
  let a=tx(init(),folder("work"),folder("team","work"),sub("visual"),sub("shaders","visual"),sub("other-sub",null,other),
    {type:"project_link",cloudProjectId:projectId,folderId:"team",title:"SMA",revision:null});
  a=tx(a,registered("old",projectId),registered("next",projectId),registered("root-chat",projectId),registered("other",other));
  a=tx(a,thread(a,"flow","old","shaders"),thread(a,"root-flow","root-chat"),thread(a,"other-flow","other","other-sub"));
  const get=(s,id)=>w.settings(s,"thread",id).effective.statuses.find(x=>x.id==="needs_build").template;
  a=tx(a,setPolicy("global",null,conf({templates:[tpl("needs_build","Общее")]})),
    setPolicy("folder","work",conf({templates:[tpl("needs_build","Работа")],maxContinuations:2})),
    setPolicy("project",projectId,conf({templates:[tpl("needs_build","SMA")],maxContinuations:4})),
    setPolicy("folder","visual",conf({templates:[tpl("needs_build","Визуал")],automationDisabled:true})),
    setPolicy("folder","shaders",conf({templates:[tpl("needs_build","Шейдеры")]})));
  assert.equal(get(a,"flow"),"Шейдеры");assert.equal(get(a,"root-flow"),"SMA");assert.equal(get(a,"other-flow"),"Общее");
  assert.equal(w.settings(a,"folder","shaders").inherited.statuses.find(x=>x.id==="needs_build").template,"Визуал");
  assert.equal(w.settings(a,"thread","flow").effective.maxContinuations,2);
  assert.equal(w.settings(a,"thread","flow").effective.automationDisabled,true);
  const ids=f=>w.page(a,{kind:"thread",...f}).items.map(x=>x.id).sort();
  assert.deepEqual(ids({allFolders:false,folderId:"work"}),["flow","root-flow"]);
  assert.deepEqual(ids({allProjects:false,projectId}),["flow","root-flow"]);
  assert.deepEqual(ids({allProjects:false,projectId,allFolders:false,folderId:"visual"}),["flow"]);
  assert.deepEqual(ids({allProjects:false,projectId,allFolders:false,folderId:"visual",subfolders:false}),[]);
  assert.throws(()=>tx(a,sub("bad","visual",other)),{code:"PROJECT_MISMATCH"});
  assert.throws(()=>tx(a,sub("bad","work")),{code:"PROJECT_MISMATCH"});
  assert.throws(()=>tx(a,{type:"project_link",cloudProjectId:other,folderId:"visual",title:"Other",revision:null}),{code:"PROJECT_MISMATCH"});
  assert.throws(()=>tx(a,thread(a,"bad","next","other-sub")),{code:"PROJECT_MISMATCH"});
  const f=a.threads.find(t=>t.id==="flow");
  assert.throws(()=>tx(a,{type:"thread_update",id:f.id,revision:f.revision,title:f.title,folderId:"other-sub",lifecycle:"open"}),{code:"PROJECT_MISMATCH"});
  a=tx(a,setPolicy("thread","flow",conf({templates:[tpl("needs_build","Поток")]})));assert.equal(get(a,"flow"),"Поток");
  a=tx(a,setPolicy("thread","flow",null));assert.equal(get(a,"flow"),"Шейдеры");
  a=tx(a,{type:"folder_remove",id:"shaders",revision:0,moveContents:true});assert.equal(a.threads.find(t=>t.id==="flow").folderId,"visual");assert.equal(get(a,"flow"),"Визуал");
  a=tx(a,{type:"project_link",cloudProjectId:projectId,folderId:null,title:"SMA",revision:0});
  assert.deepEqual(ids({allFolders:false,folderId:"work"}),[]);
  assert.equal(get(a,"flow"),"Визуал");assert.equal(w.settings(a,"thread","flow").effective.maxContinuations,4);
});
