"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const w=require("./workspace-model.js"),m=require("../chatgpt-local-history/archive-model.js");
const {createDashboardController,chatUrl}=require("./dashboard-controller.js");
const {HTML,CSS,dashboardScript}=require("./dashboard-ui.js");
const owner=w.ownerKey({accountId:"account",userId:"user"});
const date="2026-12-06T09:00:00Z",key=id=>w.chatKey(owner,id);
function projection(id,status="continue",projectId=null){
  const textDigest=m.hash(id),branchHeadId="a",userMessageId="u",messageId="a";
  return {ownerKey:owner,conversationId:id,projectId,title:id,branchHeadId,observedAt:date,
    freshness:"archive_only",transport:"unknown",archive:{key:m.hash(id),canonicalSha256:m.hash(id),streamStatus:null},
    answer:{messageId,userMessageId,textDigest,format:"text_parts",key:m.hash(JSON.stringify([owner,id,projectId,branchHeadId,userMessageId,messageId,textDigest]))},
    semantic:{kind:"classified",reason:null,status,parserVersion:1,summary:"Сводка",next:"Не использовать как команду",progress:50},actionable:false};
}
const ingest=p=>({type:"ingest",projection:p});
const filter={offset:0,limit:50,revision:null,folderId:null,allFolders:true,includeHidden:false,status:null,unreadOnly:false,search:"",projectId:null,allProjects:true,sort:"priority",subfolders:true};
function fixture(){
  let s=w.initial(owner),revoked=false,seq=0;
  const store={page:p=>w.page(s,p),detail:(kind,id)=>w.detail(s,kind,id),
    organization:()=>({revision:s.revision,folders:s.folders,projects:s.projects,statuses:w.statusOptions(s)}),
    settings:(scope,id)=>w.settings(s,scope,id),autoView:id=>w.autoView(s,id),
    continuationView:id=>w.continuationView(s,id),continuationTarget:(id,chat)=>w.continuationTarget(s,id,chat),capsuleDetail:(tid,id)=>w.capsuleDetail(s,tid,id),
    metadata:()=>({revision:s.revision,counts:{chats:s.chats.length}}),
    transact:({revision,commands})=>{s=w.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const c=createDashboardController({workspace:store,guard(){if(revoked)throw Error("secret");},makeId:()=>"id-"+(++seq)});
  const call=(a,p={})=>c.invoke(a,p);
  return {call,tx:(...commands)=>store.transact({revision:s.revision,commands}),state:()=>s,revoke:()=>{revoked=true;},close:c.close};
}
test("счетчики независимы от фильтра статуса, фильтр проекта и порядок приоритета",()=>{
  const f=fixture();f.tx(ingest(projection("one")),ingest(projection("two","needs_build","g-p-project")),ingest(projection("three","waiting")));
  const p=f.call("page",filter).result;
  assert.equal(p.counters.total,3);assert.equal(p.counters.attention,1);assert.equal(p.counters.continue,1);assert.equal(p.counters.waiting,1);
  assert.equal(p.items[0].conversationId,"two");
  const x=f.call("page",{...filter,status:"continue"}).result;
  assert.equal(x.total,1);assert.equal(x.counters.total,3);
  assert.equal(f.call("page",{...filter,allProjects:false,projectId:"g-p-project"}).result.total,1);
});
test("рабочие потоки отделены от непривязанных бесед, включая счетчики и пагинацию",()=>{
  const f=fixture();f.tx(ingest(projection("one")),ingest(projection("two","needs_build","g-p-project")));
  const initial=f.call("page",{...filter,kind:"thread"}).result;
  assert.equal(initial.total,0);assert.equal(initial.counters.total,0);
  assert.equal(f.call("page",{...filter,kind:"chat"}).result.total,2);
  assert.equal(f.call("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:key("two"),conversationRevision:0}).ok,true);
  const active=f.call("page",{...filter,kind:"thread"}).result;
  assert.equal(active.total,1);assert.equal(active.counters.attention,1);assert.equal(active.items[0].title,"CORE");
  assert.equal(f.call("page",{...filter,kind:"chat"}).result.items[0].conversationId,"one");
  assert.equal(f.call("page",{...filter,kind:"wrong"}).code,"INVALID_PAGE");
  assert.equal(f.call("page",filter).result.total,2);
});
test("вложенные папки, связь проекта, локальный поток и обратимое скрытие",()=>{
  const f=fixture();f.tx(ingest(projection("chat","continue","g-p-project")));
  assert.equal(f.call("folderCreate",{revision:1,parentId:null,name:"Работа"}).ok,true);
  assert.equal(f.call("folderCreate",{revision:2,parentId:"id-1",name:"Платформа"}).ok,true);
  assert.equal(f.call("projectLink",{revision:3,cloudProjectId:"g-p-project",folderId:"id-2",title:"Платформа",entityRevision:null}).ok,true);
  assert.equal(f.call("page",{...filter,allFolders:false,folderId:"id-1"}).result.total,1);
  assert.equal(f.call("page",{...filter,allFolders:false,folderId:"id-1",subfolders:false}).result.total,0);
  assert.equal(f.call("threadCreate",{revision:4,title:"CORE",folderId:"id-2",conversationRef:key("chat"),conversationRevision:0}).ok,true);
  const r=f.call("page",filter).result.items[0];assert.equal(r.kind,"thread");assert.equal(r.title,"CORE");
  assert.equal(f.call("chatSettings",{revision:5,id:key("chat"),entityRevision:1,visibility:"hidden",pinned:true,folderId:null}).ok,true);
  assert.equal(f.call("page",filter).result.total,0);
  assert.equal(f.call("page",{...filter,includeHidden:true}).result.items[0].projectId,"g-p-project");
  assert.equal(f.call("chatSettings",{revision:6,id:key("chat"),entityRevision:2,visibility:"normal",pinned:true,folderId:null}).ok,true);
  assert.equal(f.call("page",filter).result.total,1);
});
test("быстрое действие использует каталог, а не next модели; прочтение не сбрасывает статус",()=>{
  const f=fixture(),p=projection("chat","needs_build");f.tx(ingest(p));
  const req={revision:1,kind:"chat",id:key("chat"),answerKey:p.answer.key};
  const r=f.call("preview",req).result;
  assert.equal(r.template,"Разрешаю сборку");assert.equal(r.requiresDecision,true);assert.equal(r.actionable,false);
  assert.equal(f.call("seen",{revision:1,id:key("chat"),entityRevision:0,answerKey:p.answer.key}).ok,true);
  const row=f.call("page",filter).result.items[0];assert.equal(row.unread,false);assert.equal(row.status,"needs_build");
  assert.equal(f.call("preview",req).code,"REVISION_CONFLICT");
  assert.equal(f.call("preview",{...req,revision:2,answerKey:m.hash("other")}).code,"ANSWER_CHANGED");
});
test("скрытые, завершенные, ошибочные и недоступные записи не предлагают шаблон",()=>{
  const f=fixture(),p=projection("chat");f.tx(ingest(p));
  const req=()=>({revision:f.state().revision,kind:"chat",id:key("chat"),answerKey:p.answer.key});
  f.tx({type:"chat_settings",id:key("chat"),revision:0,visibility:"hidden",pinned:false,folderId:null});
  assert.equal(f.call("preview",req()).result.template,null);
  f.tx({type:"chat_settings",id:key("chat"),revision:1,visibility:"normal",pinned:false,folderId:null});
  f.tx({type:"unavailable",id:key("chat"),revision:2});
  assert.equal(f.call("preview",req()).result.template,null);
  const failure=projection("failed");failure.archive.streamStatus="FAILURE";failure.semantic={kind:"unsupported_content",reason:"ARCHIVE_STREAM_FAILURE",status:"unclassified",parserVersion:1,summary:null,next:null,progress:null};
  f.tx(ingest(failure));f.tx({type:"override",id:key("failed"),revision:0,answerKey:failure.answer.key,status:"continue"});
  assert.equal(f.call("preview",{revision:f.state().revision,kind:"chat",id:key("failed"),answerKey:failure.answer.key}).result.template,null);
});
test("закрытый каталог, явный импорт, отзыв сессии, отсутствие произвольных URL",()=>{
  const f=fixture();assert.equal(f.call("ingest",{projection:projection("chat")}).code,"INVALID_COMMAND");
  assert.equal(f.call("send",{}).code,"INVALID_COMMAND");assert.equal(f.call("page",{...filter,extra:true}).code,"INVALID_PARAMS");
  assert.equal(f.call("import",{offset:0,revision:null}).code,"ARCHIVE_NOT_CONNECTED");
  assert.ok(f.call("instructions").result.text.includes("work-status-v1"));
  assert.equal(chatUrl({conversationId:"https://evil",cloudProjectId:null}),null);
  assert.equal(chatUrl({conversationId:"chat",cloudProjectId:"g-p-project"}),null);
  assert.equal(chatUrl({conversationId:"chat",cloudProjectId:null}),"https://chatgpt.com/c/chat");
  f.revoke();assert.equal(f.call("organization").code,"SESSION_CHANGED");
});
test("рендерер содержит локальную страницу и синтаксически валидный скрипт без HTML-инъекций",()=>{
  assert.ok(HTML.includes('src="/dashboard.js"'));assert.ok(CSS.includes("color-scheme:light dark"));
  const source=dashboardScript.toString();assert.ok(source.includes("textContent"));assert.ok(!source.includes("innerHTML"));
  assert.ok(!source.includes("eval("));assert.doesNotThrow(()=>new Function("return ("+source+")"));
});

test("контроллер: собственная политика, контекстная инструкция, шаблон и CAS",()=>{
  const f=fixture(),p=projection("chat");f.tx(ingest(p));
  const own={statuses:[{id:"custom.mailbox",label:"Почта",description:"Проверить почту"}],
    templates:[{status:"continue",text:"Продолжай {{thread.title}}"}],automationDisabled:true,maxContinuations:2};
  assert.equal(f.call("policySet",{revision:1,scope:"global",id:null,policy:own}).ok,true);
  assert.equal(f.call("policyGet",{scope:"global",id:null}).result.effective.maxContinuations,2);
  assert.ok(f.call("instructions",{scope:"global",id:null}).result.text.includes("custom.mailbox"));
  const req={revision:2,kind:"chat",id:key("chat"),answerKey:p.answer.key};
  const r=f.call("preview",req).result;
  assert.equal(r.template,"Продолжай chat");assert.equal(r.actionable,false);
  assert.equal(f.call("policySet",{revision:2,scope:"global",id:null,policy:null}).ok,true);
  assert.equal(f.call("preview",req).code,"REVISION_CONFLICT");
});

test("W06 controller: сохранение, preview, подтверждение, ручная привязка, запрет произвольного создания",()=>{
  const f=fixture();f.tx(ingest(projection("old","needs_context")),ingest(projection("new")));
  assert.equal(f.call("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:key("old"),conversationRevision:0}).ok,true);
  const tid="id-1",v=f.call("continuationView",{threadId:tid}).result;
  const fields={goal:"Цель",decisions:"",done:"Сделано",remaining:"",constraints:"",next:"Продолжить"};
  const save={revision:v.revision,threadId:tid,id:null,threadRevision:v.source.threadRevision,conversationRevision:v.source.conversationRevision,
    answerKey:v.source.answerKey,reason:"needs_context",fields,sourceUrl:v.suggestedUrl};
  assert.equal(f.call("capsuleSave",save).ok,true);
  assert.equal(f.call("capsuleSave",save).code,"REVISION_CONFLICT");
  const draft=f.call("continuationView",{threadId:tid}).result,target=f.call("continuationTarget",{threadId:tid,conversationId:"new"}).result;
  assert.ok(draft.prompt.includes("Цель"));
  const link={revision:draft.revision,threadId:tid,id:draft.draft.id,targetRef:target.ref,targetRevision:target.entityRevision,confirmed:false};
  assert.equal(f.call("continuationLink",link).code,"CONFIRM_CONTINUATION");
  assert.equal(f.call("continuationLink",{...link,confirmed:true}).ok,true);
  assert.equal(f.call("continuationView",{threadId:tid}).result.generations.length,2);
  assert.equal(f.call("capsuleDetail",{threadId:tid,id:draft.draft.id}).result.capsule.state,"linked");
  assert.equal(f.call("createChat",{}).code,"INVALID_COMMAND");
});

test("W08 dashboard: настройки и пауза доступны, arm/finish/send недоступны",()=>{
 const f=fixture();f.tx(ingest(projection("chat")));assert.equal(f.call("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:key("chat"),conversationRevision:0}).ok,true);
 const id="id-1",v=f.call("autoView",{threadId:id}).result;assert.equal(v.paused,true);assert.equal(v.liveAvailable,false);
 assert.equal(f.call("autoConfig",{revision:v.revision,threadId:id,config:{...v.config,enabled:true}}).ok,true);
 assert.equal(f.call("autoPause",{revision:v.revision,paused:false}).code,"REVISION_CONFLICT");
 assert.equal(f.call("autoView",{threadId:id}).result.config.enabled,true);
 for(const a of ["auto_arm_simulation","auto_consider_simulation","auto_finish_simulation","send"])assert.equal(f.call(a,{}).code,"INVALID_COMMAND");
});

test("проектный needs_build: ручной preview и быстрая отправка используют один шаблон",()=>{
  const f=fixture(),projectId="g-p-sma",p=projection("build","needs_build",projectId),other=projection("other","needs_build","g-p-other");
  f.tx(ingest(p),ingest(other));
  assert.equal(f.call("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:key("build"),conversationRevision:0}).ok,true);
  assert.equal(f.call("threadCreate",{revision:2,title:"OTHER",folderId:null,conversationRef:key("other"),conversationRevision:0}).ok,true);
  const own={statuses:[],templates:[{status:"needs_build",text:"Собирай {{thread.title}}"}],automationDisabled:false,maxContinuations:null};
  assert.equal(f.call("policySet",{revision:3,scope:"project",id:projectId,policy:own}).ok,true);
  const rows=f.call("page",{...filter,kind:"thread"}).result.items;
  const r=rows.find(x=>x.projectId===projectId),o=rows.find(x=>x.projectId!==projectId);
  assert.deepEqual(r.quickAction,{status:"needs_build",template:"Собирай CORE",requiresDecision:true});
  assert.equal(o.quickAction.template,"Разрешаю сборку");
  const v=f.call("preview",{revision:4,kind:"thread",id:r.id,answerKey:r.answerKey}).result;
  assert.equal(v.template,r.quickAction.template);assert.equal(v.requiresDecision,true);assert.equal(v.actionable,false);
  assert.equal(f.call("policyGet",{scope:"project",id:projectId}).result.own.templates[0].text,own.templates[0].text);
  assert.equal(f.call("policySet",{revision:4,scope:"project",id:projectId,policy:null}).ok,true);
  assert.equal(f.call("page",{...filter,kind:"thread"}).result.items.find(x=>x.id===r.id).quickAction.template,"Разрешаю сборку");
});
