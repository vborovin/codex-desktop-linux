"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),{EventEmitter}=require("node:events");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createDashboardService}=require("./dashboard-service.js");
const {createDashboardWorker}=require("./dashboard-worker.js");
const identity={accountId:"account",userId:"user"};
function fixture(t,opts={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"dashboard-host-"));
  const app=new EventEmitter(),sender=new EventEmitter(),parent=new EventEmitter(),notices=[];
  let principal=identity,epoch=0,trust=true,focused=true,store;
  const identities=new Set(),connections=new Set(),subscribe=set=>fn=>{set.add(fn);return()=>set.delete(fn);};
  const client={getCachedAuthenticatedPrincipal:()=>principal,captureRequestLifetime(){const before=epoch;return()=>{if(before!==epoch)throw Error("stale");};},
    registerInternalAuthenticatedPrincipalChangeHandler:subscribe(identities),registerInternalConnectionStateHandler:subscribe(connections)};
  Object.assign(sender,{mainFrame:{},isDestroyed:()=>false,getURL:()=>"app://-/settings",send:(...x)=>notices.push(x)});
  Object.assign(parent,{webContents:sender,isDestroyed:()=>false,isFocused:()=>focused});
  app.getPath=()=>root;
  const electron={app,BrowserWindow:{fromWebContents:wc=>wc===sender?parent:null},
    dialog:{showMessageBox:async()=>assert.fail("Лишний диалог")}};
  const service=createDashboardService({electron,trusted:()=>trust,contextFor:()=>({getLocalAppServerClient:()=>client}),workerSource:"fixture",
    makeStore:({guard})=>{
      if(opts.workerError)throw opts.workerError;
      let resolveExit;const exited=new Promise(r=>{resolveExit=r;});
      store={started:opts.started?opts.started():Promise.resolve(),exited,closed:false,calls:[],
        async invoke(a,p){guard();this.calls.push([a,p]);return opts.invoke?opts.invoke(a,p):{ok:true,result:{action:a}};},
        close(){this.closed=true;resolveExit();return exited;}};return store;
    }});
  const event={sender,senderFrame:sender.mainFrame};
  const handle=(a="open",p,e=event)=>service.handle(e,a,p);
  let token;const open=async()=>{const r=await handle();if(r.ok)token=r.token;return r;};
  const invoke=(action,params={},e=event)=>handle("invoke",{token,action,params},e);
  t.after(async()=>{if(token)await handle("close",{token});fs.rmSync(root,{recursive:true,force:true});});
  return {handle,event,open,invoke,token:()=>token,notices,store:()=>store,trust:v=>{trust=v;},focus:v=>{focused=v;},
    switchAccount(){principal={...identity,userId:"other"};epoch++;for(const fn of [...identities])fn();},
    disconnect(){for(const fn of [...connections])fn("disconnected");},
    subscriptions:()=>identities.size+connections.size};
}
test("доверенный frame и фокус проверяются до создания worker",async t=>{
  const f=fixture(t);f.trust(false);assert.equal((await f.open()).code,"UNTRUSTED_WINDOW");
  f.trust(true);assert.equal((await f.handle("open",undefined,{...f.event,senderFrame:{}})).code,"UNTRUSTED_WINDOW");
  f.focus(false);assert.equal((await f.open()).code,"UNTRUSTED_WINDOW");
  f.focus(true);
  assert.equal(f.store(),undefined);assert.equal(f.subscriptions(),0);
  assert.equal((await f.handle("open",{})).code,"INVALID_PARAMS");
});
test("встроенный IPC: token, узкий каталог, размер запроса, нет отдельного окна",async t=>{
  const f=fixture(t);assert.equal((await f.open()).ok,true);const token=f.token();
  assert.equal((await f.handle("status",{token})).ok,true);
  assert.equal((await f.handle("status",{token:"x".repeat(36)})).code,"SESSION_CHANGED");
  assert.equal((await f.handle("status",{token,other:1})).code,"INVALID_PARAMS");
  assert.equal((await f.invoke("send")).code,"INVALID_OPERATION");
  assert.equal((await f.invoke("liveTarget",{threadId:"flow"})).code,"INVALID_OPERATION");
  assert.equal((await f.invoke("liveObserve",{target:{},detail:{}})).code,"INVALID_OPERATION");
  assert.equal((await f.invoke("liveStep",{threadId:"flow"})).code,"AUTH_UNAVAILABLE");
  assert.equal((await f.invoke("page",{search:"x".repeat(20000)})).code,"INVALID_PARAMS");
  assert.equal((await f.invoke("organization",{}, {...f.event,senderFrame:{}})).code,"UNTRUSTED_WINDOW");
  assert.equal((await f.invoke("organization")).result.action,"organization");
  // Локальное состояние можно разрешить без сетевого адаптера.
  assert.deepEqual(f.store().calls,[["liveTarget",{threadId:"flow"}],["organization",{}]]);
  assert.equal((await f.handle("open")).code,"BUSY");
  assert.equal((await f.handle("close",{token})).ok,true);assert.equal(f.store().closed,true);
  assert.deepEqual(f.notices.at(-1),["community:workspace-v1:revoked",token]);assert.equal(f.subscriptions(),0);
  assert.equal((await f.open()).ok,true);assert.notEqual(f.token(),token);
});
test("отзыв во время запроса: поздние данные не выдаются",async t=>{
  let finish,entered;const started=new Promise(r=>{entered=r;});
  const f=fixture(t,{invoke:()=>new Promise(r=>{finish=r;entered();})});
  await f.open();const pending=f.invoke("organization");await started;
  assert.equal((await f.invoke("organization")).code,"BUSY");f.switchAccount();assert.equal(f.store().closed,true);
  finish({ok:true,result:{private:"secret"}});assert.equal((await pending).code,"SESSION_CHANGED");assert.equal(f.subscriptions(),0);
});
test("отзыв во время запуска закрывает worker и не выдает token",async t=>{
  let finish,entered;const started=new Promise(r=>{entered=r;});
  const f=fixture(t,{started:()=>new Promise(r=>{finish=r;entered();})});
  const pending=f.open();await started;f.disconnect();finish();
  assert.equal((await pending).code,"SESSION_CHANGED");assert.equal(f.store().closed,true);assert.equal(f.subscriptions(),0);
});
test("ошибка создания worker не раскрывает приватные данные",async t=>{
  const f=fixture(t,{workerError:new TypeError("secret account/path")});
  assert.deepEqual(await f.open(),{ok:false,code:"WORKSPACE_UNAVAILABLE"});assert.equal(f.subscriptions(),0);
});
test("worker client: одно действие, синхронный флаг отзыва и ожидание exit",async()=>{
  class Fake extends EventEmitter{constructor(data){super();this.data=data;this.messages=[];}postMessage(m){this.messages.push(m);}}
  let w;const s=createDashboardWorker({source:"test",identity,root:"/unused",guard(){},makeWorker:(_s,data)=>w=new Fake(data)});
  w.emit("message",{type:"ready"});await s.started;
  const p=s.invoke("organization",{});assert.equal((await s.invoke("organization",{})).code,"BUSY");
  const closing=s.close();assert.equal(Atomics.load(new Int32Array(w.data.revoked),0),1);
  assert.equal((await p).code,"SESSION_CHANGED");assert.equal(w.messages.at(-1).type,"close");
  w.emit("message",{type:"result",seq:1,result:{ok:true,result:"late"}});w.emit("exit",0);await closing;
  assert.equal((await s.invoke("organization",{})).code,"SESSION_CHANGED");
});

test("фон живет без панели, общий worker и ограниченный токен",async t=>{
  const f=fixture(t);
  f.focus(false);
  const bg=await f.handle("backgroundOpen");assert.equal(bg.ok,true);
  const invoke=(action,params={})=>f.handle("invoke",{token:bg.token,action,params});
  assert.equal((await invoke("nativeTargets")).ok,true);
  assert.equal((await invoke("rememberNative",{})).ok,true);
  for(const action of ["preview","threadCreate","liveStep","organization","send"])
    assert.equal((await invoke(action)).code,"INVALID_OPERATION");
  f.focus(true);assert.equal((await f.open()).ok,true);
  const store=f.store();assert.equal((await f.handle("close",{token:f.token()})).ok,true);
  assert.equal(store.closed,false);
  assert.equal((await invoke("nativeTargets")).ok,true);
  assert.equal((await f.open()).ok,true);assert.equal(f.store(),store);
  f.switchAccount();assert.equal(store.closed,true);
  assert.equal((await invoke("nativeTargets")).code,"SESSION_CHANGED");
  assert.ok(f.notices.some(x=>x[1]===bg.token));
});
