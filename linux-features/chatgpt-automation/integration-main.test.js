"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createAutomationIntegration}=require("./integration-main.js");
const identity={accountId:"account",userId:"user"};
function fixture(t,opts={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"automation-integration-"));
  const sender=new EventEmitter(),window=new EventEmitter(),app=new EventEmitter();
  Object.assign(sender,{mainFrame:{},isDestroyed:()=>false,getURL:()=>"app://-/settings"});
  let principal=identity,epoch=0,focused=true,trusted=true,allow=true,focuses=0,dialogs=0;
  let worker=null;const principalListeners=new Set(),connectionListeners=new Set();
  const subscribe=set=>fn=>{set.add(fn);return()=>set.delete(fn);};
  const client={captureRequestLifetime(){const before=epoch;return()=>{if(before!==epoch)throw Error("changed");};},
    getAuthenticatedPrincipal:async()=>principal,getCachedAuthenticatedPrincipal:()=>principal,
    registerInternalAuthenticatedPrincipalChangeHandler:subscribe(principalListeners),
    registerInternalConnectionStateHandler:subscribe(connectionListeners)};
  Object.assign(window,{webContents:sender,isDestroyed:()=>false,isFocused:()=>focused,isMinimized:()=>false,
    show(){},focus(){focuses++;}});
  app.getPath=()=>root;let quitCalls=0;app.quit=()=>{quitCalls++;};
  const electron={app,BrowserWindow:{fromWebContents:()=>window},dialog:{showMessageBox:async(_w,info)=>{
    dialogs++;return opts.dialog?opts.dialog(info,dialogs):{response:allow?0:1};
  }}};
  class FakeWorker extends EventEmitter{
    constructor(source,data){super();this.data=data;this.sent=[];this.stopped=false;
      Promise.resolve().then(()=>this.emit("message",{kind:"ready"}));}
    postMessage(m){this.sent.push(m);
      if(m.kind==="revoke"){this.stopped=true;Promise.resolve().then(()=>this.emit("exit",0));}
      if(m.kind==="invoke"&&!opts.pending)Promise.resolve().then(()=>this.emit("message",{kind:"result",id:m.id,result:{ok:true,result:{action:m.action}}}));
    }
  }
  const integration=createAutomationIntegration({electron,trusted:()=>trusted,contextFor:()=>({getLocalAppServerClient:()=>client}),
    workerSource:"worker",makeWorker:(source,data)=>worker=new FakeWorker(source,data)});
  const event={sender,senderFrame:sender.mainFrame},handle=(op,p,e=event)=>integration.handle(e,op,p);
  t.after(()=>{sender.emit("destroyed");fs.rmSync(root,{recursive:true,force:true});});
  return {handle,event,sender,window,app,quitCalls:()=>quitCalls,worker:()=>worker,focuses:()=>focuses,dialogs:()=>dialogs,
    allow:v=>{allow=v;},trust:v=>{trusted=v;},focus:v=>{focused=v;},
    switchTo:p=>{principal=p;epoch++;for(const fn of [...principalListeners])fn();},
    connection:v=>{for(const fn of [...connectionListeners])fn(v);},
    listeners:()=>principalListeners.size+connectionListeners.size};
}
const start=(f,profile="local")=>f.handle("start",{profile});
const invoke=(f,s,action,params={})=>f.handle("invoke",{sessionKey:s.sessionKey,action,params});
test("IPC: явная сессия, локальный профиль, закрытый каталог и отзыв ключа",async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.handle("status"),{ok:true,sessionKey:null});
  const s=await start(f);assert.equal(s.ok,true);assert.equal(f.dialogs(),0);
  assert.equal(f.worker().data.serve,false);assert.deepEqual(f.worker().data.grants,["ui.navigate"]);
  assert.equal((await start(f)).code,"BUSY");
  assert.equal((await invoke(f,s,"overview")).result.action,"overview");
  for(const action of ["job.submit","workflow.approve","eval","focus","runNext"])
    assert.equal((await invoke(f,s,action)).code,"INVALID_PARAMS");
  assert.equal((await invoke(f,{sessionKey:"old"},"overview")).code,"INVALID_PARAMS");
  assert.equal((await f.handle("close",{sessionKey:s.sessionKey})).ok,true);
  assert.equal(Atomics.load(new Int32Array(f.worker().data.revocation),0),1);
  assert.equal(f.listeners(),0);assert.equal((await invoke(f,s,"overview")).code,"SESSION_CHANGED");
});
test("IPC: отказ, чужой frame, неизвестный профиль и недоверенный sender не создают worker",async t=>{
  const f=fixture(t);f.allow(false);
  assert.equal((await start(f,"read")).code,"CANCELLED");assert.equal(f.worker(),null);
  f.allow(true);f.trust(false);assert.equal((await start(f)).code,"PERMISSION_DENIED");
  f.trust(true);assert.equal((await f.handle("start",{profile:"local"},{...f.event,senderFrame:{}})).code,"PERMISSION_DENIED");
  assert.equal((await start(f,"all")).code,"INVALID_PARAMS");
  f.focus(false);assert.equal((await start(f)).code,"PERMISSION_DENIED");
  assert.equal(f.worker(),null);assert.equal(f.listeners(),0);
});
test("профиль внешнего доступа не выдает approval и не запускает сценарии",async t=>{
  const f=fixture(t),s=await start(f,"manage");assert.equal(s.ok,true);assert.equal(f.dialogs(),1);
  assert.equal(f.worker().data.serve,true);
  assert.ok(f.worker().data.grants.includes("workflow.manage"));assert.ok(!f.worker().data.grants.includes("workflow.approve"));
  assert.equal(f.worker().sent.length,0);
  await f.handle("close",{sessionKey:s.sessionKey});
});
test("смена аккаунта, навигация и отключение связи отзывают worker и ожидающий IPC",async t=>{
  for(const revoke of [f=>f.switchTo({...identity,userId:"other"}),f=>f.connection("disconnected"),
    f=>f.sender.emit("did-start-navigation",{},"app://-/other",false,true)]){
    const f=fixture(t,{pending:true}),s=await start(f);
    const pending=invoke(f,s,"overview");assert.equal((await invoke(f,s,"overview")).code,"BUSY");
    revoke(f);assert.deepEqual(await pending,{ok:false,code:"SESSION_CHANGED"});
    assert.equal(Atomics.load(new Int32Array(f.worker().data.revocation),0),1);
    assert.equal(f.listeners(),0);assert.equal((await invoke(f,s,"overview")).code,"SESSION_CHANGED");
  }
});
test("worker может запросить только фокус или нативный диалог, отзыв отменяет позднее решение",async t=>{
  let resolve,entered;const shown=new Promise(r=>{entered=r;});
  const f=fixture(t,{dialog:()=>new Promise(r=>{resolve=r;entered();})});
  const s=await start(f);const w=f.worker();
  w.emit("message",{kind:"focus",id:1,value:null});
  assert.equal(f.focuses(),1);
  w.emit("message",{kind:"unknown",id:2,value:null});
  assert.equal(f.focuses(),1);
  w.emit("message",{kind:"confirm",id:3,value:{kind:"arm",interval:1000}});await shown;
  f.switchTo({...identity,userId:"other"});resolve({response:0});await Promise.resolve();await Promise.resolve();
  assert.ok(!w.sent.some(m=>m.kind==="reply"&&m.id===3&&m.ok===true));
  assert.equal((await invoke(f,s,"overview")).code,"SESSION_CHANGED");
});

test("штатный quit дожидается worker даже после закрытия окна",async t=>{
  const f=fixture(t),s=await start(f);assert.equal(s.ok,true);
  f.window.emit("closed");let prevented=0;f.app.emit("before-quit",{preventDefault(){prevented++;}});
  assert.equal(prevented,1);assert.equal(f.quitCalls(),0);
  await Promise.resolve();await Promise.resolve();await Promise.resolve();
  assert.equal(f.quitCalls(),1);assert.equal(f.app.listenerCount("before-quit"),0);
});
