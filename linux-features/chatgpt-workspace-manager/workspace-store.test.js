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
    const v=a.continuationView("flow");a.transact({revision:2,commands:[{type:"capsule_save",id:"cap",threadId:"flow",threadRevision:v.source.threadRevision,
      conversationRevision:v.source.conversationRevision,answerKey:null,reason:"manual",fields:{goal:"Цель",decisions:"",done:"",remaining:"",constraints:"",next:"Шаг"},
      sourceUrl:v.suggestedUrl,at:"2026-12-06T09:00:00Z"}]});
  }finally{a.close();}
  a=f.open();try{
    const v=a.continuationView("flow");assert.equal(v.draft.id,"cap");
    const x=a.continuationTarget("flow","new");
    a.transact({revision:v.revision,commands:[{type:"continuation_link",id:"cap",threadId:"flow",targetRef:next,targetRevision:x.entityRevision,confirmed:true,at:"2026-12-06T10:00:00Z"}]});
  }finally{a.close();}
  a=f.open();try{assert.equal(a.continuationView("flow").generations.length,2);assert.equal(a.capsuleDetail("flow","cap").capsule.state,"linked");}finally{a.close();}
});
