"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Worker}=require("node:worker_threads");
const {workerSource}=require("./patch.js");
test("реальный worker: локальный сервис, нативное согласие, фокус через main и чистое закрытие",
  {skip:process.platform!=="linux",timeout:15000},async t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"automation-worker-"));
  const root=path.join(parent,"state"),revocation=new SharedArrayBuffer(4);
  const w=new Worker(workerSource(),{eval:true,workerData:{root,principal:{accountId:"account",userId:"user"},
    revocation,serve:false,grants:["ui.navigate"]}});
  let seq=0,focus=0;const waiting=new Map();
  const exited=new Promise(resolve=>w.once("exit",resolve));
  t.after(async()=>{w.postMessage({kind:"revoke"});await exited;fs.rmSync(parent,{recursive:true,force:true});});
  let readyResolve,readyReject;
  const ready=new Promise((a,b)=>{readyResolve=a;readyReject=b;});
  w.on("error",readyReject);
  w.on("message",m=>{
    if(m.kind==="ready")readyResolve();
    if(m.kind==="failed")readyReject(Error(m.code));
    if(m.kind==="result"){waiting.get(m.id)?.(m.result);waiting.delete(m.id);}
    if(m.kind==="confirm")w.postMessage({kind:"reply",id:m.id,ok:true,value:true});
    if(m.kind==="focus"){focus++;w.postMessage({kind:"reply",id:m.id,ok:true,value:{requested:true}});}
  });
  const call=(action,params={})=>new Promise(resolve=>{const id=++seq;waiting.set(id,resolve);w.postMessage({kind:"invoke",id,action,params});});
  await ready;
  assert.equal((await call("overview")).result.state,"paused");
  assert.deepEqual((await call("permissions")).result.jobMethods,["app.focus"]);
  const text=JSON.stringify({version:2,id:"wf",trigger:{type:"manual"},variables:[],steps:[{id:"a",type:"action",method:"app.focus",params:{}}]});
  assert.equal((await call("saveDefinition",{text,expectedDigest:null})).ok,true);
  assert.equal((await call("arm",{interval:1000})).ok,true);
  assert.equal((await call("start",{id:"wf",requestId:"req"})).ok,true);
  const until=Date.now()+7000;let state;
  while(Date.now()<until){const r=await call("runs",{offset:0,limit:20});state=r.result?.items[0]?.state;if(state==="succeeded")break;
    await new Promise(resolve=>setTimeout(resolve,50));}
  assert.equal(state,"succeeded");assert.equal(focus,1);
  Atomics.store(new Int32Array(revocation),0,1);w.postMessage({kind:"revoke"});assert.equal(await exited,0);
  const account=fs.readdirSync(root)[0],names=fs.readdirSync(path.join(root,account));
  assert.deepEqual(names.filter(n=>n.endsWith(".lock")).sort(),[".events.lock",".workflows.lock",".writer.lock"]);
  const {acquireStoreLock}=require("./store-lock.js");
  for(const name of names.filter(n=>n.endsWith(".lock"))){
    const release=acquireStoreLock(path.join(root,account,name),code=>{throw Error(code);},"BUSY","UNAVAILABLE");
    release();
  }
});

test("реальный worker: старый writer lock возвращает точную причину и не удаляется",{skip:process.platform!=="linux",timeout:15000},async t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"automation-busy-")),root=path.join(parent,"state"),
    principal={accountId:"account",userId:"user"},owner=require("node:crypto").createHash("sha256").update(JSON.stringify([principal.accountId,principal.userId])).digest("hex");
  const dir=path.join(root,owner);fs.mkdirSync(root,{mode:0o700});fs.mkdirSync(dir,{mode:0o700});
  const lock=path.join(dir,".writer.lock");fs.writeFileSync(lock,"",{mode:0o600});
  const w=new Worker(workerSource(),{eval:true,workerData:{root,principal,revocation:new SharedArrayBuffer(4),serve:false,grants:["ui.navigate"]}});
  const exited=new Promise(r=>w.once("exit",r));t.after(async()=>{w.postMessage({kind:"revoke"});await exited;fs.rmSync(parent,{recursive:true,force:true});});
  const result=await new Promise((resolve,reject)=>{w.on("message",m=>{if(m.kind==="failed"||m.kind==="ready")resolve(m);});w.once("error",reject);});
  assert.deepEqual(result,{kind:"failed",code:"LEGACY_STORE_LOCK"});assert.equal(await exited,0);assert.ok(fs.existsSync(lock));
});
