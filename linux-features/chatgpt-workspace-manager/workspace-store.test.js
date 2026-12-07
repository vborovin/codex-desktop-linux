"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {openWorkspace}=require("./workspace-store.js");
const {ownerKey}=require("./workspace-model.js");
const identity={accountId:"a",userId:"u"},linux={skip:process.platform!=="linux"};
const folder={type:"folder_create",id:"work",parentId:null,name:"Работа",order:0};
function fixture(t){const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-store-")),root=path.join(parent,"index");t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));return {root,open:extra=>openWorkspace({root,identity,guard(){},...extra}),file:name=>path.join(root,ownerKey(identity),name)};}
test("реальная ФС: CAS, блокировка, сохранение, повторное открытие и изоляция аккаунтов",linux,t=>{
  const f=fixture(t),a=f.open();try{
    assert.equal(a.transact({revision:0,commands:[folder]}).revision,1);
    assert.throws(()=>f.open(),{code:"WORKSPACE_BUSY"});
    assert.equal(fs.statSync(f.file("workspace.json")).mode&0o777,0o600);
    assert.throws(()=>a.transact({revision:0,commands:[folder]}),{code:"REVISION_CONFLICT"});
  }finally{a.close();}
  const b=f.open();try{assert.equal(b.organization().folders[0].name,"Работа");assert.equal(b.metadata().revision,1);}finally{b.close();}
  const other=f.open({identity:{accountId:"a",userId:"other"}});try{assert.equal(other.metadata().counts.folders,0);}finally{other.close();}
});
test("поврежденный снимок и stale lock не приводят к автоматическому сбросу",linux,t=>{
  const f=fixture(t),a=f.open();a.close();const file=f.file("workspace.json");
  const raw=fs.readFileSync(file,"utf8");fs.writeFileSync(file,raw.replace('"revision":0','"revision":1'));
  assert.throws(()=>f.open(),{code:"INVALID_INDEX"});assert.ok(fs.readFileSync(file,"utf8").includes('"revision":1'));
  fs.writeFileSync(file,raw);fs.writeFileSync(f.file(".writer.lock"),"",{mode:0o600});
  assert.throws(()=>f.open(),{code:"WORKSPACE_BUSY"});
});
test("отзыв guard до публикации не меняет снимок",linux,t=>{
  const f=fixture(t);let revoked=false,calls=0;
  const a=f.open({guard(){if(revoked&&++calls>=4)throw Object.assign(Error("revoked"),{code:"SESSION_CHANGED"});}});
  try{revoked=true;assert.throws(()=>a.transact({revision:0,commands:[folder]}),{code:"SESSION_CHANGED"});}
  finally{a.close();}
  const b=f.open();try{assert.equal(b.metadata().revision,0);}finally{b.close();}
});

test("пропавший индекс существующего аккаунта не заменяется пустым",linux,t=>{
  const f=fixture(t),a=f.open();a.close();fs.unlinkSync(f.file("workspace.json"));
  assert.throws(()=>f.open(),{code:"INVALID_INDEX"});assert.equal(fs.existsSync(f.file("workspace.json")),false);
});

test("реальная ФС: политика сохраняется после повторного открытия",linux,t=>{
  const f=fixture(t),a=f.open();
  try{a.transact({revision:0,commands:[{type:"policy_set",scope:"global",id:null,
    policy:{statuses:[],templates:[{status:"continue",text:"Следующий шаг"}],automationDisabled:true,maxContinuations:2}}]});}
  finally{a.close();}
  const b=f.open();try{const p=b.settings("global",null);assert.equal(p.effective.automationDisabled,true);
    assert.equal(p.effective.statuses.find(x=>x.id==="continue").template,"Следующий шаг");}finally{b.close();}
});

test("W06 реальная ФС: черновик и связь поколений сохраняются после открытия",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),f=fixture(t),owner=ownerKey(identity),old=chatKey(owner,"old"),next=chatKey(owner,"new");
  let a=f.open();
  try{
    a.transact({revision:0,commands:["old","new"].map(conversationId=>({type:"register",conversationId,projectId:null,title:conversationId,folderId:null}))});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:old,conversationRevision:0}]});
    a.transact({revision:2,commands:[{type:"conversation_closed",id:old,revision:1,reason:"context_exhausted",at:"2026-12-06T08:00:00Z"}]});
    const v=a.continuationView("flow");a.transact({revision:v.revision,commands:[{type:"capsule_save",id:"cap",threadId:"flow",threadRevision:v.source.threadRevision,
      conversationRevision:v.source.conversationRevision,answerKey:null,reason:"manual",fields:{goal:"Цель",decisions:"",done:"",remaining:"",constraints:"",next:"Шаг"},
      sourceUrl:v.suggestedUrl,at:"2026-12-06T09:00:00Z"}]});
  }finally{a.close();}
  a=f.open();try{
    const v=a.continuationView("flow");assert.equal(v.draft.id,"cap");
    const x=a.continuationTarget("flow","new");
    a.transact({revision:v.revision,commands:[{type:"continuation_link",id:"cap",threadId:"flow",targetRef:next,targetRevision:x.entityRevision,confirmed:true,at:"2026-12-06T10:00:00Z"}]});
  }finally{a.close();}
  a=f.open();try{assert.equal(a.continuationView("flow").generations.length,2);assert.equal(a.capsuleDetail("flow","cap").capsule.state,"linked");assert.equal(a.page({kind:"thread"}).items[0].closure,null);}finally{a.close();}
});

test("реальная ФС: исчерпание контекста сохраняется по поколению после перезапуска",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),ref=chatKey(ownerKey(identity),"closed"),a=f.open();
  try{
    a.transact({revision:0,commands:[{type:"register",conversationId:"closed",projectId:null,title:"Закрытый чат",folderId:null}]});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:ref,conversationRevision:0}]});
    const c=createDashboardController({workspace:a,guard(){},clock:()=>new Date("2026-12-07T04:00:00Z")});
    assert.equal(c.invoke("rememberContext",{threadId:"flow",conversationRef:"other"}).ok,false);
    assert.deepEqual(c.invoke("rememberContext",{threadId:"flow",conversationRef:ref}),{ok:true,result:{changed:true}});
    assert.deepEqual(c.invoke("rememberContext",{threadId:"flow",conversationRef:ref}),{ok:true,result:{changed:false}});
  }finally{a.close();}
  const b=f.open();try{
    const row=b.page({kind:"thread"}).items[0];
    assert.equal(row.closure.reason,"context_exhausted");assert.equal(row.group,"attention");
    const c=createDashboardController({workspace:b,guard(){}});
    assert.equal(c.invoke("liveTarget",{threadId:"flow"}).result.closure.reason,"context_exhausted");
    assert.equal(c.invoke("preview",{revision:b.metadata().revision,kind:"thread",id:"flow",answerKey:null}).code,"CONTINUATION_UNAVAILABLE");
    assert.equal(b.metadata().revision,3);
  }finally{b.close();}
  const other=f.open({identity:{accountId:"a",userId:"other"}});
  try{assert.equal(other.page({kind:"thread"}).items.length,0);}finally{other.close();}
});

test("реальная ФС: новый WSP штатного кеша сохраняется без доверенной проекции и повторной записи",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),ref=chatKey(ownerKey(identity),"native"),a=f.open();
  const answer={messageId:"answer",record:{wsp:1,status:"waiting",summary:"Ожидаем согласования",next:"Проверь почту",progress:95}};
  try{
    a.transact({revision:0,commands:[{type:"register",conversationId:"native",projectId:null,title:"Чат",folderId:null}]});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:ref,conversationRevision:0}]});
    const c=createDashboardController({workspace:a,guard(){}});
    const params={threadId:"flow",conversationRef:ref,transport:"idle",answer};
    assert.equal(c.invoke("rememberNative",{...params,conversationRef:"other"}).ok,false);
    assert.equal(c.invoke("rememberNative",{...params,answer:{...answer,record:{...answer.record,progress:101}}}).ok,false);
    assert.deepEqual(c.invoke("rememberNative",params),{ok:true,result:{changed:true}});
    assert.deepEqual(c.invoke("rememberNative",params),{ok:true,result:{changed:false}});
    assert.equal(a.metadata().revision,3);
  }finally{a.close();}
  const b=f.open();try{
    const row=b.page({kind:"thread"}).items[0];
    assert.equal(row.localKnown,true);assert.equal(row.status,"waiting");assert.equal(row.group,"waiting");
    assert.deepEqual(row.nativeObservation.answer,answer);assert.equal(row.answerKey,null);
    assert.equal(b.detail("thread","flow").chat.projection,null);
    const c=createDashboardController({workspace:b,guard(){}});
    const target=c.invoke("liveTarget",{threadId:"flow"}).result;
    assert.equal(target.localKnown,true);
    assert.equal(c.invoke("preview",{revision:b.metadata().revision,kind:"thread",id:"flow",answerKey:null}).code,"ANSWER_CHANGED");
    const req={revision:b.metadata().revision,kind:"thread",id:"flow",answerKey:null,nativeAnswer:answer};
    const preview=c.invoke("preview",req).result;
    assert.equal(preview.template,"Проверь почту");assert.equal(preview.freshness,"native_cache");assert.equal(preview.actionable,false);
    assert.equal(c.invoke("preview",{...req,nativeAnswer:{...answer,messageId:"other"}}).code,"ANSWER_CHANGED");
    assert.equal(c.invoke("preview",{...req,nativeAnswer:{...answer,record:{...answer.record,status:"needs_build"}}}).code,"ANSWER_CHANGED");
    const build={messageId:"build",record:{...answer.record,status:"needs_build",next:"Разрешаю все изменения"}};
    assert.equal(c.invoke("rememberNative",{threadId:"flow",conversationRef:ref,transport:"idle",answer:build}).ok,true);
    const buildPreview=c.invoke("preview",{...req,revision:b.metadata().revision,nativeAnswer:build}).result;
    assert.equal(buildPreview.template,"Разрешаю сборку");assert.equal(buildPreview.requiresDecision,true);assert.equal(buildPreview.actionable,false);
    assert.equal(c.invoke("preview",{...req,revision:b.metadata().revision}).code,"ANSWER_CHANGED");
    assert.equal(c.invoke("rememberNative",{threadId:"flow",conversationRef:ref,transport:"idle",answer:{reason:"AMBIGUOUS_ASSISTANT_TURN"}}).result.changed,true);
    const next=b.page({kind:"thread"}).items[0];
    assert.equal(next.status,"unclassified");assert.deepEqual(next.nativeObservation.lastWsp,build.record);
  }finally{b.close();}
});

test("длительная блокировка фонового worker освобождается при выходе процесса",linux,t=>{
  const f=fixture(t),a=f.open();a.close();
  const {spawnSync}=require("node:child_process"),modulePath=require.resolve("./workspace-store.js");
  const child=spawnSync(process.execPath,["-e","require("+JSON.stringify(modulePath)+").openWorkspace("+JSON.stringify({root:f.root,identity}) .slice(0,-1)+",guard(){}});process.exit(0)"],{encoding:"utf8"});
  assert.equal(child.status,0,child.stderr);
  const reopened=f.open();try{assert.equal(reopened.metadata().revision,0);}finally{reopened.close();}
});

test("перенос без скачивания истории: намерение переживает перезапуск, новый чат становится поколением атомарно",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),owner=ownerKey(identity),old=chatKey(owner,"old"),next=chatKey(owner,"new"),projectId="g-p-project";
  let a=f.open();
  const controller=()=>createDashboardController({workspace:a,guard(){},makeId:()=>"transfer-1",clock:()=>new Date("2026-12-07T04:00:00Z")});
  try{
    a.transact({revision:0,commands:[{type:"folder_create",id:"folder",parentId:null,name:"Работа",order:0},
      {type:"register",conversationId:"old",projectId,title:"Старый чат",folderId:null}]});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:"folder",conversationRef:old,conversationRevision:0}]});
    let d=a.detail("thread","flow");
    a.transact({revision:d.revision,commands:[{type:"chat_settings",id:old,revision:d.chat.revision,visibility:"normal",pinned:true,folderId:null}]});
    d=a.detail("thread","flow");
    a.transact({revision:d.revision,commands:[{type:"conversation_closed",id:old,revision:d.chat.revision,reason:"context_exhausted",at:"2026-12-07T03:00:00Z"}]});
    const p={threadId:"flow",conversationRef:old,sourceUrl:"https://chatgpt.com/g/"+projectId+"/c/old"};
    const c=controller(),prepared=c.invoke("nativeTransferPrepare",p);
    assert.equal(prepared.ok,true);assert.equal(prepared.result.id,"transfer-1");
    assert.equal(c.invoke("nativeTransferPrepare",p).code,"CAPSULE_EXISTS");
    assert.equal(a.detail("thread","flow").chat.id,old);
    assert.equal(a.metadata().counts.chats,1);
  }finally{a.close();}
  a=f.open();
  try{
    const c=controller(),pending=c.invoke("nativeTargets",{}).result.pendingTransfers;
    assert.deepEqual(pending,[{id:"transfer-1",threadId:"flow",sourceId:"old",projectId}]);
    const p={id:"transfer-1",threadId:"flow",conversationId:"new",projectId,firstMessageId:"u-new"};
    const rev=a.metadata().revision;
    assert.equal(c.invoke("nativeTransferLink",{...p,projectId:"g-p-other"}).code,"INVALID_CONTINUATION_TARGET");
    assert.equal(c.invoke("nativeTransferLink",{...p,conversationId:"old"}).code,"INVALID_CONTINUATION_TARGET");
    assert.equal(a.metadata().revision,rev);assert.equal(a.metadata().counts.chats,1);
    assert.deepEqual(c.invoke("nativeTransferLink",p),{ok:true,result:{changed:true}});
    assert.deepEqual(c.invoke("nativeTransferLink",p),{ok:true,result:{changed:false}});
    assert.equal(c.invoke("nativeTransferLink",{...p,conversationId:"other"}).code,"INVALID_CONTINUATION_TARGET");
    const d=a.detail("thread","flow");
    assert.equal(d.thread.id,"flow");assert.equal(d.thread.title,"CORE");assert.equal(d.thread.folderId,"folder");
    assert.deepEqual(d.thread.generations,[old,next]);assert.equal(d.chat.id,next);assert.equal(d.chat.pinned,true);
    assert.equal(d.chat.closure,undefined);assert.equal(d.chat.projection,null);
    assert.equal(a.continuationView("flow").generations[0].visibility,"superseded");
    assert.equal(a.page({kind:"thread"}).items.length,1);assert.equal(a.page({kind:"chat"}).items.length,0);
    assert.deepEqual(a.pendingTransfers(),[]);
    assert.equal(a.continuationView("flow").generations[1].capsuleId,"transfer-1");
  }finally{a.close();}
  a=f.open();try{assert.equal(a.detail("thread","flow").chat.id,next);assert.equal(a.metadata().counts.threads,1);}finally{a.close();}
});

test("каталог без архива: регистрация, историческая связь одним действием и восстановление",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),owner=ownerKey(identity),projectId="g-p-project",old=chatKey(owner,"old"),next=chatKey(owner,"next");
  let a=f.open();
  try{
    const c=createDashboardController({workspace:a,guard(){},makeId:()=>"link",clock:()=>new Date("2026-12-07T04:00:00Z")});
    const items=[{conversationId:"old",projectId,title:"Старый"},{conversationId:"next",projectId,title:"Новый"},
      {conversationId:"other",projectId:"g-p-other",title:"Другой проект"}];
    assert.deepEqual(c.invoke("nativeCatalog",{items}),{ok:true,result:{changed:true}});
    assert.deepEqual(c.invoke("nativeCatalog",{items}),{ok:true,result:{changed:false}});
    assert.equal(a.page({kind:"chat"}).items.length,3);
    assert.ok(a.page({kind:"chat"}).items.every(r=>r.nativeCatalogAt&&!r.archivePresent));
    a.transact({revision:a.metadata().revision,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:old,conversationRevision:0}]});
    const d=a.detail("thread","flow");
    a.transact({revision:d.revision,commands:[{type:"conversation_closed",id:old,revision:d.chat.revision,reason:"context_exhausted",at:"2026-12-07T04:01:00Z"}]});
    const revision=a.metadata().revision;
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"other"}).code,"PROJECT_MISMATCH");
    assert.equal(a.metadata().revision,revision);
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"next"}).ok,true);
    assert.equal(a.metadata().revision,revision+1);
    assert.equal(a.detail("thread","flow").chat.id,next);
    assert.equal(a.continuationView("flow").generations[1].reason,"historical");
    assert.equal(a.page({kind:"chat"}).items.length,1);
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"other"}).code,"CONTINUATION_UNAVAILABLE");
    assert.equal(c.invoke("nativeCatalog",{items:[{conversationId:"next",projectId,title:"Уточненное название"}]}).result.changed,true);
    assert.equal(a.detail("thread","flow").chat.title,"Уточненное название");
    assert.equal(a.detail("thread","flow").thread.title,"CORE");
  }finally{a.close();}
  a=f.open();try{assert.equal(a.detail("thread","flow").chat.id,next);assert.equal(a.continuationView("flow").generations.length,2);}finally{a.close();}
});

test("ручная нумерация: два связанных чата становятся 13/14, следующее поколение 15, номер переживает перезапуск",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),owner=ownerKey(identity),old=chatKey(owner,"old"),next=chatKey(owner,"next");
  let a=f.open(),sequence=0;
  try{
    const c=createDashboardController({workspace:a,guard(){},makeId:()=>String(++sequence)});
    assert.equal(c.invoke("nativeCatalog",{items:["old","next","third"].map(conversationId=>({conversationId,projectId:null,title:conversationId}))}).ok,true);
    a.transact({revision:a.metadata().revision,commands:[{type:"thread_create",id:"flow",title:"GI+AA",folderId:null,conversationRef:old,conversationRevision:0}]});
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"next"}).ok,true);
    const d=a.detail("thread","flow");
    const params={revision:d.revision,id:"flow",entityRevision:d.thread.revision,title:"GI+AA",folderId:null,lifecycle:"open"};
    for(const generation of [1,0,14.5,1000001]){
      assert.equal(c.invoke("threadUpdate",{...params,generation}).code,"INVALID_THREAD");
      assert.equal(a.metadata().revision,d.revision);
    }
    assert.equal(c.invoke("threadUpdate",{...params,generation:14}).ok,true);
    assert.deepEqual(a.continuationView("flow").generations.map(g=>g.number),[13,14]);
    assert.equal(a.page({kind:"thread"}).items[0].generation,14);
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:next,targetId:"third"}).ok,true);
    assert.deepEqual(a.continuationView("flow").generations.map(g=>g.number),[13,14,15]);
  }finally{a.close();}
  a=f.open();try{
    assert.equal(a.page({kind:"thread"}).items[0].generation,15);
    assert.deepEqual(a.continuationView("flow").generations.map(g=>g.number),[13,14,15]);
  }finally{a.close();}
});

test("проектная политика сохраняется на диске и применяется к новому поколению",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),owner=ownerKey(identity),projectId="g-p-sma",old=chatKey(owner,"old");
  let a=f.open();
  const policy={statuses:[],templates:[{status:"needs_build",text:"Собирай SMA"}],automationDisabled:false,maxContinuations:null};
  try{
    a.transact({revision:0,commands:[{type:"policy_set",scope:"project",id:projectId,policy},
      ...["old","new"].map(conversationId=>({type:"register",conversationId,projectId,title:conversationId,folderId:null}))]});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:old,conversationRevision:0}]});
  }finally{a.close();}
  a=f.open();try{
    assert.deepEqual(a.settings("project",projectId).own,policy);
    const c=createDashboardController({workspace:a,guard(){},makeId:()=>"link"});
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"new"}).ok,true);
    assert.equal(a.detail("thread","flow").effectivePolicy.statuses.find(x=>x.id==="needs_build").template,"Собирай SMA");
    assert.equal(a.detail("thread","flow").chat.conversationId,"new");
  }finally{a.close();}
  const b=f.open({identity:{accountId:"a",userId:"other"}});
  try{assert.deepEqual(b.settings("project",projectId).own.templates,[]);}finally{b.close();}
});

test("единое дерево сохраняет группы, подпроекты, поток и политику после перезапуска",linux,t=>{
  const {chatKey}=require("./workspace-model.js"),{createDashboardController}=require("./dashboard-controller.js");
  const f=fixture(t),owner=ownerKey(identity),projectId="g-p-sma",old=chatKey(owner,"old");
  const templates=text=>({statuses:[],templates:[{status:"needs_build",text}],automationDisabled:false,maxContinuations:null});
  let a=f.open();
  try{
    a.transact({revision:0,commands:[
      {type:"folder_create",id:"work",parentId:null,name:"Работа",order:0},
      {type:"project_link",cloudProjectId:projectId,folderId:"work",title:"SMA",revision:null},
      {type:"folder_create",id:"visual",projectId,parentId:null,name:"Визуал",order:0},
      {type:"folder_create",id:"lighting",projectId,parentId:"visual",name:"Освещение",order:0},
      ...["old","new"].map(conversationId=>({type:"register",conversationId,projectId,title:conversationId,folderId:null})),
      {type:"policy_set",scope:"project",id:projectId,policy:templates("Сборка SMA")},
      {type:"policy_set",scope:"folder",id:"visual",policy:templates("Сборка визуала")}]});
    a.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"GI+AA",folderId:"lighting",conversationRef:old,conversationRevision:0}]});
  }finally{a.close();}
  a=f.open();try{
    assert.equal(a.organization().folders.find(x=>x.id==="lighting").projectId,projectId);
    assert.equal(a.organization().projects[0].folderId,"work");
    assert.equal(a.page({kind:"thread",allFolders:false,folderId:"work"}).items[0].assignedFolderId,"lighting");
    assert.equal(a.settings("folder","lighting").inherited.statuses.find(x=>x.id==="needs_build").template,"Сборка визуала");
    const c=createDashboardController({workspace:a,guard(){},makeId:()=>"link"});
    assert.equal(c.invoke("existingContinuation",{threadId:"flow",conversationRef:old,targetId:"new"}).ok,true);
    assert.equal(a.detail("thread","flow").thread.folderId,"lighting");
    assert.equal(a.detail("thread","flow").effectivePolicy.statuses.find(x=>x.id==="needs_build").template,"Сборка визуала");
  }finally{a.close();}
});
