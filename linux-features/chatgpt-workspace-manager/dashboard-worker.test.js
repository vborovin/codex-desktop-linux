"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createDashboardWorker}=require("./dashboard-worker.js");
const {workerSource}=require("./patch.js");
const {ownerKey}=require("./workspace-model.js");
test("реальный worker сохраняет индекс и освобождает lock",{skip:process.platform!=="linux",timeout:15000},async t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"dashboard-worker-")),root=path.join(parent,"index"),identity={accountId:"account",userId:"user"};
  const open=()=>createDashboardWorker({source:workerSource(),identity,root,guard(){}});
  let s=open();
  t.after(async()=>{await s.close();fs.rmSync(parent,{recursive:true,force:true});});
  await s.started;
  const o=await s.invoke("organization",{});assert.equal(o.ok,true);assert.equal(o.result.metadata.revision,0);
  assert.equal((await s.invoke("folderCreate",{revision:0,parentId:null,name:"Работа"})).ok,true);
  await s.close();
  assert.equal(fs.readFileSync(path.join(root,ownerKey(identity),".writer.lock"),"utf8"),"community-flock-v1\n");
  s=open();await s.started;
  assert.equal((await s.invoke("organization",{})).result.folders[0].name,"Работа");await s.close();
});
