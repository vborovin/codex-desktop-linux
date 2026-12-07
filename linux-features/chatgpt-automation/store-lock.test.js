"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Worker}=require("node:worker_threads");
const {acquireStoreLock,MARKER}=require("./store-lock.js");
const fail=code=>{throw Object.assign(Error(code),{code});};
const linux={skip:process.platform!=="linux",timeout:15000};
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"community-lock-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return path.join(dir,".writer.lock");
}
const acquire=file=>acquireStoreLock(file,fail,"BUSY","UNAVAILABLE");
test("один писатель, стабильный inode и повторное открытие",linux,t=>{
  const file=fixture(t),release=acquire(file);t.after(release);
  const ino=fs.statSync(file).ino;
  assert.equal(fs.readFileSync(file,"utf8"),MARKER);
  assert.throws(()=>acquire(file),{code:"BUSY"});
  release();release();
  const again=acquire(file);t.after(again);
  assert.equal(fs.statSync(file).ino,ino);
  assert.throws(()=>fs.openSync(file,"wx",0o600),{code:"EEXIST"});
});
test("пустая блокировка старого формата не меняется",linux,t=>{
  const file=fixture(t);fs.writeFileSync(file,"",{mode:0o600});
  assert.throws(()=>acquire(file),{code:"LEGACY_STORE_LOCK"});
  assert.equal(fs.readFileSync(file,"utf8"),"");
});
test("аварийное завершение worker освобождает дескриптор",linux,async t=>{
  const file=fixture(t);
  const worker=new Worker(`const {parentPort,workerData}=require("node:worker_threads");
    const {acquireStoreLock}=require(workerData.module);
    acquireStoreLock(workerData.file,code=>{throw Error(code);},"BUSY","UNAVAILABLE");
    parentPort.postMessage("ready");parentPort.on("message",()=>{});`,
    {eval:true,workerData:{module:require.resolve("./store-lock.js"),file}});
  t.after(()=>worker.terminate());
  await new Promise((resolve,reject)=>{worker.once("message",resolve);worker.once("error",reject);});
  assert.throws(()=>acquire(file),{code:"BUSY"});
  await worker.terminate();
  const release=acquire(file);t.after(release);
});
