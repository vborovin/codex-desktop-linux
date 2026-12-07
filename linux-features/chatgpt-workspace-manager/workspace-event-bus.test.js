"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {openEventBus}=require("../chatgpt-automation/event-bus.js");
const {openWorkspace}=require("./workspace-store.js");
const {chatKey}=require("./workspace-model.js");
const {registration,createWorkspaceEventPump}=require("./workspace-bridge.js");
test("W07 реальная ФС: outbox и Event Bus, повтор после потери ack", {skip:process.platform!=="linux"},t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"workspace-events-")),identity={accountId:"account",userId:"user"},guard=()=>{};
  const busRoot=path.join(root,"bus"),wsRoot=path.join(root,"workspace");fs.mkdirSync(busRoot,{mode:0o700});
  let workspace=openWorkspace({root:wsRoot,identity,guard}),bus=openEventBus({root:busRoot,principal:identity,sources:[registration()],guard});
  t.after(()=>{workspace.close();bus.close();fs.rmSync(root,{recursive:true,force:true});});
  const owner=workspace.ownerKey,ref=chatKey(owner,"chat");
  workspace.transact({revision:0,commands:[{type:"register",conversationId:"chat",projectId:null,title:"CORE",folderId:null}]});
  workspace.transact({revision:1,commands:[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:ref,conversationRevision:0}]});
  const {hash}=require("../chatgpt-local-history/archive-model.js");
  function obs(i){const textDigest=hash("answer"+i),messageId="a"+i,userMessageId="u"+i,branchHeadId=messageId;
    return {ownerKey:owner,conversationId:"chat",projectId:null,title:"CORE",branchHeadId,observedAt:new Date(1000+i*1000).toISOString(),
      freshness:"observed",transport:"completed",archive:null,answer:{messageId,userMessageId,textDigest,format:"text_parts",
      key:hash(JSON.stringify([owner,"chat",null,branchHeadId,userMessageId,messageId,textDigest]))},
      semantic:{kind:"classified",reason:null,status:"continue",parserVersion:1,summary:"Готово",next:null,progress:null},actionable:false};}
  for(let i=0;i<2;i++)workspace.transact({revision:2+i,commands:[{type:"workspace_observe",threadId:"flow",epoch:"fixture",sequence:i,mode:i?"delta":"baseline",projection:obs(i)}]});
  const out=workspace.eventOutbox();assert.equal(out.pending,1);
  const receipt=bus.publisher("workspace").publish(out.next);workspace.close();bus.close();
  workspace=openWorkspace({root:wsRoot,identity,guard});bus=openEventBus({root:busRoot,principal:identity,sources:[registration()],guard});
  const pump=createWorkspaceEventPump({enabled:true,identity,workspace,bus,guard});
  assert.equal(pump.drainOne().acked,1);assert.deepEqual(bus.read().events,[receipt]);assert.equal(pump.inspect(receipt).actionable,false);
});
