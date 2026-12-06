"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {ArchiveStore}=require("../chatgpt-local-history/archive-store.js");
const m=require("../chatgpt-local-history/archive-model.js");
const {createArchiveReader}=require("./archive-reader.js");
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
