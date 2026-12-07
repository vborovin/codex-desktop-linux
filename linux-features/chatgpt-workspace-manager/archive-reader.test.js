"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {ArchiveStore}=require("../chatgpt-local-history/archive-store.js");
const m=require("../chatgpt-local-history/archive-model.js");
const {createArchiveReader}=require("./archive-reader.js");
const {openWorkspace}=require("./workspace-store.js");
const {createDashboardController}=require("./dashboard-controller.js");
const identity={accountId:"account",userId:"user"},key=m.hash("chat");
const F="\x60\x60\x60";
function detail(streamStatus){
  return {conversationId:"chat",projectId:null,completeness:"full",temporary:false,streaming:false,streamStatus,payload:{
    conversation_id:"chat",current_node:"a",title:"Чат",mapping:{
      u:{id:"u",parent:null,children:["a"],message:{id:"u",author:{role:"user"},content:{content_type:"text",parts:["Вопрос"]}}},
      a:{id:"a",parent:"u",children:[],message:{id:"a",author:{role:"assistant"},content:{content_type:"text",parts:[
        F+"work-status-v1\n"+JSON.stringify({wsp:1,status:"continue",summary:"Готово",next:null,progress:null})+"\n"+F]}}}
    }}};
}
test("реальная ФС: читатель не создает архив, сохраняет старые снимки и сверяет hash канонических байтов",{skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-archive-")),root=path.join(parent,"archive");
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const store=new ArchiveStore({root}),reader=createArchiveReader({identity,root,guard(){}});
  assert.equal(reader.list().total,0);assert.equal(fs.existsSync(root),false);
  store.saveConversation(identity,detail(undefined));
  store.saveProject(identity,{id:"g-p-project",title:"Outside Sol"});
  assert.deepEqual(reader.projects(),[{id:"g-p-project",title:"Outside Sol"}]);
  const row=reader.list().items[0],query={key,canonicalSha256:row.canonicalSha256};
  assert.equal(reader.read(query).projection.semantic.status,"continue");
  assert.equal(store.viewerSnapshot(identity,key).streamStatus,undefined);
  const file=path.join(root,"v1","accounts",m.identityKey(identity),"conversations",key,"conversation.json");
  const original=fs.readFileSync(file);
  reader.read(query);assert.deepEqual(fs.readFileSync(file),original);
  store.saveConversation(identity,detail("FAILURE"));
  assert.equal(reader.read(query).code,"STALE_SNAPSHOT");
  const next=reader.list().items[0];
  assert.equal(reader.read({key,canonicalSha256:next.canonicalSha256}).projection.semantic.reason,"ARCHIVE_STREAM_FAILURE");
  fs.appendFileSync(file," ");
  assert.equal(reader.read({key,canonicalSha256:next.canonicalSha256}).code,"STALE_SNAPSHOT");
  reader.close();assert.throws(()=>reader.list(),{code:"SESSION_CHANGED"});
});
test("реальная ФС: новый архив автоматически доступен диспетчеру, обновляется существующий поток", {skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-sync-"));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  let time=Date.parse("2026-12-06T09:00:00Z");
  const root=path.join(parent,"archive"),store=new ArchiveStore({root,now:()=>new Date(time)});
  const reader=createArchiveReader({identity,root,guard(){}});
  const workspace=openWorkspace({identity,root:path.join(parent,"workspace"),guard(){}});
  try{
    const c=createDashboardController({workspace,reader,guard(){},makeId:()=>"flow"});
    store.saveConversation(identity,detail("COMPLETE"));
    let r=c.invoke("syncArchive",{start:true});assert.equal(r.ok,true);assert.equal(r.result.submitted,1);
    const item=workspace.page({kind:"chat"}).items[0];
    assert.equal(c.invoke("threadCreate",{revision:r.result.workspaceRevision,title:"CORE",folderId:null,
      conversationRef:item.conversationRef,conversationRevision:item.conversationRevision}).ok,true);
    const first=workspace.page({kind:"thread"}).items[0];
    const transfer=detail("FAILURE");
    transfer.payload.mapping.a.message.status="finished_successfully";transfer.payload.mapping.a.message.end_turn=true;
    transfer.payload.mapping.a.children=["u2"];
    transfer.payload.mapping.u2={id:"u2",parent:"a",children:["a2"],message:{id:"u2",author:{role:"user"},content:{content_type:"text",parts:["Последняя команда"]}}};
    transfer.payload.mapping.a2={id:"a2",parent:"u2",children:[],message:{id:"a2",author:{role:"assistant"},status:"in_progress",content:{content_type:"text",parts:["Обрывок"]}}};
    transfer.payload.current_node="a2";transfer.payload.is_read_only=true;
    store.saveConversation(identity,transfer);
    const captured=c.invoke("transferContext",{threadId:"flow",conversationRef:first.conversationRef});
    assert.equal(captured.ok,true);assert.equal(captured.result.source,"archive");
    assert.equal(captured.result.command.text,"Последняя команда");assert.equal(captured.result.fragment.text,"Пользователь (последняя команда):\nПоследняя команда\n\nАссистент:\nОбрывок");
    assert.match(captured.result.previous.text,/work-status-v1/);
    assert.equal(c.invoke("transferContext",{threadId:"flow",conversationRef:"other"}).code,"CONTINUATION_UNAVAILABLE");
    assert.equal(c.invoke("seen",{revision:workspace.metadata().revision,id:first.conversationRef,
      entityRevision:first.conversationRevision,answerKey:first.answerKey}).ok,true);
    const next=detail("COMPLETE");next.payload.is_read_only=true;
    next.payload.mapping.a.message.content.parts=[F+"work-status-v1\n"+JSON.stringify({wsp:1,status:"needs_review",summary:"Новый ответ",next:null,progress:null})+"\n"+F];
    time+=1000;
    store.saveConversation(identity,next);
    r=c.invoke("syncArchive",{start:true});assert.equal(r.ok,true);assert.equal(r.result.submitted,1);
    const latest=workspace.page({kind:"thread"}).items[0];
    assert.equal(latest.id,"flow");assert.equal(latest.status,"needs_review");assert.equal(latest.unread,true);
    const revision=workspace.metadata().revision;
    assert.equal(c.invoke("syncArchive",{start:true}).result.submitted,0);
    assert.equal(workspace.metadata().revision,revision);
  }finally{reader.close();workspace.close();}
});
test("живое чтение: только финальная реплика обновляет поток, повтор не сбрасывает прочитанность",{skip:process.platform!=="linux"},t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-live-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const workspace=openWorkspace({identity,root,guard(){}});
  try{
    workspace.transact({revision:0,commands:[{type:"register",conversationId:"chat",projectId:null,title:"Чат",folderId:null}]});
    const item=workspace.page({kind:"chat"}).items[0];
    const c=createDashboardController({workspace,identity,guard(){},makeId:()=>"flow",clock:()=>new Date("2026-12-06T11:00:00Z")});
    assert.equal(c.invoke("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:item.conversationRef,conversationRevision:0}).ok,true);
    let target=c.invoke("liveTarget",{threadId:"flow"}).result;
    const x=detail("COMPLETE"),observedAt="2026-12-06T11:00:00Z";
    assert.equal(c.invoke("liveObserve",{target,detail:x,observedAt}).result.reason,"MESSAGE_NOT_FINISHED");
    x.payload.mapping.a.message.status="finished_successfully";x.payload.mapping.a.message.end_turn=false;
    assert.equal(c.invoke("liveObserve",{target,detail:x,observedAt}).result.reason,"TURN_NOT_FINISHED");
    delete x.payload.mapping.a.message.end_turn;
    const first=c.invoke("liveObserve",{target,detail:x,observedAt});
    assert.deepEqual(first,{ok:true,result:{changed:true,answerChecked:true,closed:false}});
    const row=workspace.page({kind:"thread"}).items[0];
    assert.equal(row.status,"continue");assert.equal(row.transport,"completed");assert.equal(row.freshness,"observed");
    assert.equal(row.actionable,false);assert.equal(row.unread,true);
    assert.equal(c.invoke("liveObserve",{target,detail:x,observedAt}).code,"REVISION_CONFLICT");
    assert.equal(c.invoke("seen",{revision:workspace.metadata().revision,id:row.conversationRef,entityRevision:row.conversationRevision,answerKey:row.answerKey}).ok,true);
    target=c.invoke("liveTarget",{threadId:"flow"}).result;
    const rev=workspace.metadata().revision;
    assert.equal(c.invoke("liveObserve",{target,detail:x,observedAt}).result.changed,false);
    assert.equal(workspace.metadata().revision,rev);assert.equal(workspace.page({kind:"thread"}).items[0].unread,false);
    x.payload.is_read_only=true;
    assert.deepEqual(c.invoke("liveObserve",{target,detail:x,observedAt}).result,{changed:true,answerChecked:false,closed:true});
    assert.equal(workspace.page({kind:"thread"}).items[0].closure.reason,"read_only");
    assert.equal(workspace.metadata().revision,rev+1);
  }finally{workspace.close();}
});
test("завершенный ответ сохраняется в общий архив, CAS защищает чужую свежую запись",{skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-live-save-"));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,"archive"),store=new ArchiveStore({root});
  const reader=createArchiveReader({identity,root,guard(){}});
  const workspace=openWorkspace({identity,root:path.join(parent,"workspace"),guard(){}});
  try{
    workspace.transact({revision:0,commands:[{type:"register",conversationId:"chat",projectId:null,title:"Чат",folderId:null}]});
    const item=workspace.page({kind:"chat"}).items[0];
    const make=()=>createDashboardController({workspace,reader,archiveStore:store,identity,guard(){},makeId:()=>"flow"});
    let c=make();
    assert.equal(c.invoke("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:item.conversationRef,conversationRevision:0}).ok,true);
    const x=detail("COMPLETE"),observedAt=new Date().toISOString();
    x.payload.mapping.a.message.status="finished_successfully";x.payload.mapping.a.message.end_turn=true;
    let target=c.invoke("liveTarget",{threadId:"flow"}).result;
    assert.equal(target.archiveBaseline.digest,null);
    const r=c.invoke("liveObserve",{target,detail:x,observedAt});
    assert.equal(r.ok,true);assert.equal(r.result.archiveSaved,true);
    const meta=reader.lookup("chat");
    assert.equal(meta.canonicalSha256,r.result.archiveDigest);
    assert.equal(store.viewerSnapshot(identity,key).streamStatus,"COMPLETE");
    assert.equal(reader.read(meta).projection.semantic.status,"continue");
    c.close();c=make();
    target=c.invoke("liveTarget",{threadId:"flow"}).result;
    assert.equal(target.archiveBaseline.matchesProjection,true);
    const newer=detail("COMPLETE");
    newer.payload.mapping.a.message.content.parts=["Новый сохраненный ответ"];
    store.saveConversation(identity,newer);
    assert.equal(c.invoke("liveObserve",{target,detail:x,observedAt}).code,"STALE_SNAPSHOT");
    assert.equal(store.viewerSnapshot(identity,key).payload.mapping.a.message.content.parts[0],"Новый сохраненный ответ");
    assert.equal(c.invoke("liveTarget",{threadId:"flow"}).result.archiveBaseline.matchesProjection,false);
  }finally{reader.close();workspace.close();}
});
for(const reason of ["AMBIGUOUS_ASSISTANT_TURN","CONFLICTING_TEXT_PROJECTIONS"])
test("прежний отказ "+reason+" исправляется из того же архивного снимка без сети",{skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-repair-"));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,"archive"),store=new ArchiveStore({root});
  const reader=createArchiveReader({identity,root,guard(){}});
  const workspace=openWorkspace({identity,root:path.join(parent,"workspace"),guard(){}});
  try{
    const x=detail("COMPLETE"),a=x.payload.mapping.a;
    if(reason==="AMBIGUOUS_ASSISTANT_TURN"){
      a.message.end_turn=false;a.children=["final"];
      x.payload.current_node="final";
      x.payload.mapping.final={id:"final",parent:"a",children:[],message:{...a.message,id:"final",status:"finished_successfully",end_turn:true}};
    }else{
      a.message.metadata={model_dil_v2:{fallbackMarkdownVersion:1,fallbackMarkdown:"**Отчет**\n\n"+a.message.content.parts[0]}};
    }
    store.saveConversation(identity,x);
    const meta=reader.list().items[0],p=reader.read(meta).projection;
    const old={...p,answer:null,semantic:{kind:"unsupported_content",reason,status:"unclassified",
      parserVersion:1,summary:null,next:null,progress:null}};
    workspace.transact({revision:0,commands:[{type:"ingest",projection:old}]});
    const item=workspace.page({kind:"chat"}).items[0];
    const c=createDashboardController({workspace,reader,identity,guard(){},makeId:()=>"flow"});
    assert.equal(c.invoke("threadCreate",{revision:1,title:"CORE",folderId:null,conversationRef:item.conversationRef,conversationRevision:0}).ok,true);
    const target=c.invoke("liveTarget",{threadId:"flow"}).result;
    assert.equal(target.localChanged,true);assert.equal(target.cachedAnswer.classified,true);
    assert.equal(target.cachedAnswer.key,p.answer.key);
    const row=workspace.page({kind:"thread"}).items[0];
    assert.equal(row.status,"continue");assert.equal(row.freshness,"archive_only");assert.equal(row.unread,true);
    assert.equal(c.invoke("liveTarget",{threadId:"flow"}).result.localChanged,false);
  }finally{reader.close();workspace.close();}
});

test("старый архив read-only восстанавливает закрытое поколение без облачного запроса",{skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-restore-closure-"));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,"archive"),store=new ArchiveStore({root}),reader=createArchiveReader({identity,root,guard(){}});
  const workspace=openWorkspace({identity,root:path.join(parent,"workspace"),guard(){}});
  try{
    const x=detail("FAILURE");x.payload.is_read_only=true;
    store.saveConversation(identity,x);
    const c=createDashboardController({workspace,reader,archiveStore:store,identity,guard(){},makeId:()=>"flow"});
    assert.equal(c.invoke("syncArchive",{start:true}).ok,true);
    const row=workspace.page({kind:"chat"}).items[0];
    assert.equal(c.invoke("threadCreate",{revision:workspace.metadata().revision,title:"CORE",folderId:null,
      conversationRef:row.conversationRef,conversationRevision:row.conversationRevision}).ok,true);
    const v=c.invoke("liveTarget",{threadId:"flow"});
    assert.equal(v.ok,true);assert.equal(v.result.localChanged,true);assert.equal(v.result.closure.reason,"read_only");
    assert.equal(workspace.page({kind:"thread"}).items[0].closure.reason,"read_only");
    assert.equal(c.invoke("liveTarget",{threadId:"flow"}).result.localChanged,false);
  }finally{reader.close();workspace.close();}
});

test("событие записи архива обновляет каталог без общего импорта", {skip:process.platform!=="linux"},t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-archive-event-"));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  let time=Date.parse("2026-12-07T04:00:00Z");
  const root=path.join(parent,"archive"),store=new ArchiveStore({root,now:()=>new Date(time)});
  const reader=createArchiveReader({identity,root,guard(){}});
  const workspace=openWorkspace({identity,root:path.join(parent,"workspace"),guard(){}});
  try{
    const c=createDashboardController({workspace,reader,guard(){}});
    assert.equal(c.invoke("nativeCatalog",{items:[{conversationId:"chat",projectId:null,title:"Чат из кеша"}]}).ok,true);
    assert.equal(workspace.page({kind:"chat"}).items[0].archivePresent,false);
    assert.deepEqual(c.invoke("nativeArchiveChanged",{conversationId:"chat"}),{ok:true,result:{changed:false}});
    store.saveConversation(identity,detail("COMPLETE"));
    assert.deepEqual(c.invoke("nativeArchiveChanged",{conversationId:"chat"}),{ok:true,result:{changed:true}});
    assert.equal(workspace.page({kind:"chat"}).items[0].archivePresent,true);
    assert.equal(workspace.page({kind:"chat"}).items[0].status,"continue");
    assert.deepEqual(c.invoke("nativeArchiveChanged",{conversationId:"chat"}),{ok:true,result:{changed:false}});
    const next=detail("COMPLETE");
    next.payload.mapping.a.message.content.parts=[F+"work-status-v1\n"+JSON.stringify({wsp:1,status:"waiting",summary:"Ожидаем",next:null,progress:null})+"\n"+F];
    time+=1000;store.saveConversation(identity,next);
    assert.deepEqual(c.invoke("nativeArchiveChanged",{conversationId:"chat"}),{ok:true,result:{changed:true}});
    assert.equal(workspace.page({kind:"chat"}).items[0].status,"waiting");
  }finally{reader.close();workspace.close();}
});
