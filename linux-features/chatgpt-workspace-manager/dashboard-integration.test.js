"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),{EventEmitter}=require("node:events");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createDashboardService,ORIGIN,allowedRequest,requestBody}=require("./dashboard-service.js");
const {createDashboardWorker}=require("./dashboard-worker.js");
const identity={accountId:"account",userId:"user"};
function fixture(t,opts={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"dashboard-host-"));
  const app=new EventEmitter(),sender=new EventEmitter(),parent=new EventEmitter(),windows=[];
  let principal=identity,epoch=0,trust=true,focused=true,allowed=true,session,store;
  const identities=new Set(),connections=new Set();
  const subscribe=set=>fn=>{set.add(fn);return()=>set.delete(fn);};
  const client={getCachedAuthenticatedPrincipal:()=>principal,captureRequestLifetime(){const before=epoch;return()=>{if(before!==epoch)throw Error("stale");};},
    registerInternalAuthenticatedPrincipalChangeHandler:subscribe(identities),registerInternalConnectionStateHandler:subscribe(connections)};
  Object.assign(sender,{mainFrame:{},isDestroyed:()=>false,getURL:()=>"app://-/settings"});
  Object.assign(parent,{webContents:sender,isDestroyed:()=>false,isFocused:()=>focused});
  app.getPath=()=>root;
  class Window extends EventEmitter{
    constructor(options){super();this.options=options;this.destroyed=false;this.webContents=new EventEmitter();
      this.webContents.setWindowOpenHandler=fn=>{this.openHandler=fn;};windows.push(this);}
    static fromWebContents(wc){return wc===sender?parent:null;}
    isDestroyed(){return this.destroyed;}
    destroy(){if(this.destroyed)return;this.destroyed=true;this.emit("closed");}
    async loadURL(url){this.url=url;}
    show(){this.shown=true;}
    focus(){this.focused=true;}
  }
  const electron={app,BrowserWindow:Window,dialog:{showMessageBox:async()=>opts.confirm?opts.confirm():{response:allowed?0:1}},
    session:{fromPartition(name,options){
      session=new EventEmitter();Object.assign(session,{name,options,
        setPermissionRequestHandler(fn){this.permission=fn;},setPermissionCheckHandler(fn){this.permissionCheck=fn;},
        webRequest:{onBeforeRequest(fn){session.filter=fn;}},
        protocol:{handle(_scheme,fn){session.handler=fn;},unhandle(){session.handler=null;}},
        async clearStorageData(){session.cleared=true;}});return session;
    }}};
  const service=createDashboardService({electron,trusted:()=>trust,contextFor:()=>({getLocalAppServerClient:()=>client}),workerSource:"fixture",
    makeStore:({guard})=>{
      let resolveExit;const exited=new Promise(r=>{resolveExit=r;});
      store={started:Promise.resolve(),exited,closed:false,calls:[],
        async invoke(a,p){guard();this.calls.push([a,p]);return opts.invoke?opts.invoke(a,p):{ok:true,result:{action:a}};},
        close(){this.closed=true;resolveExit();return exited;}};return store;
    }});
  const event={sender,senderFrame:sender.mainFrame};
  const handle=(a="open",p,e=event)=>service.handle(e,a,p);
  t.after(async()=>{for(const win of windows)win.destroy();await Promise.resolve();await Promise.resolve();fs.rmSync(root,{recursive:true,force:true});});
  return {handle,event,windows,session:()=>session,store:()=>store,
    trust:v=>{trust=v;},focus:v=>{focused=v;},allow:v=>{allowed=v;},
    switchAccount(){principal={...identity,userId:"other"};epoch++;for(const fn of [...identities])fn();},
    disconnect(){for(const fn of [...connections])fn("disconnected");},
    subscriptions:()=>identities.size+connections.size};
}
async function token(s){
  const r=await s.handler(new Request(ORIGIN+"/dashboard.js"));const source=await r.text();
  const match=/'X-Workspace-Session':"([^"]+)"/.exec(source);assert.ok(match);return match[1];
}
function request(t,action="organization",params={},origin=ORIGIN){
  return new Request(ORIGIN+"/api/invoke",{method:"POST",headers:{"Content-Type":"application/json","X-Workspace-Session":t,Origin:origin},
    body:JSON.stringify({action,params})});
}
test("изолированный origin: только три GET ресурса и один POST endpoint",()=>{
  for(const p of ["/","/dashboard.js","/dashboard.css"])assert.equal(allowedRequest(ORIGIN+p,"GET"),true);
  assert.equal(allowedRequest(ORIGIN+"/api/invoke","POST"),true);
  for(const [url,method] of [[ORIGIN+"/api/invoke","GET"],[ORIGIN+"/","POST"],[ORIGIN+"/?x=1","GET"],
    ["https://example.com/","GET"],["file:///etc/passwd","GET"],[ORIGIN+"/other","GET"]])assert.equal(allowedRequest(url,method),false);
});
test("тело запроса ограничено, неизвестные действия и лишние поля запрещены",async()=>{
  assert.equal((await requestBody(request("token"))).action,"organization");
  await assert.rejects(requestBody(request("token","send",{})),{code:"INVALID_PARAMS"});
  await assert.rejects(requestBody(request("token","page",{search:"x".repeat(20000)})),{code:"INVALID_PARAMS"});
  await assert.rejects(requestBody(new Request(ORIGIN+"/api/invoke",{method:"POST",body:"x"})),{code:"INVALID_PARAMS"});
});
test("отказ пользователя, чужой frame и нефокусированное окно не создают worker",async t=>{
  const f=fixture(t);f.trust(false);assert.equal((await f.handle()).code,"UNTRUSTED_WINDOW");
  f.trust(true);assert.equal((await f.handle("open",undefined,{...f.event,senderFrame:{}})).code,"UNTRUSTED_WINDOW");
  f.focus(false);assert.equal((await f.handle()).code,"UNTRUSTED_WINDOW");
  f.focus(true);f.allow(false);assert.equal((await f.handle()).code,"CANCELLED");assert.equal(f.store(),undefined);
  assert.equal(f.subscriptions(),0);
  assert.equal((await f.handle("invoke",{})).code,"INVALID_OPERATION");
});
test("окно без preload и Node, запрет сети, clipboard только запись, запросы с токеном",async t=>{
  const f=fixture(t);assert.equal((await f.handle()).ok,true);
  const win=f.windows[0],s=f.session(),w=f.store(),opts=win.options.webPreferences;
  assert.equal(opts.sandbox,true);assert.equal(opts.contextIsolation,true);assert.equal(opts.nodeIntegration,false);
  assert.equal(opts.preload,undefined);assert.equal(win.openHandler().action,"deny");
  assert.ok(!s.name.startsWith("persist:"));assert.equal(s.permissionCheck(win.webContents,"clipboard-read"),false);
  assert.equal(s.permissionCheck(win.webContents,"clipboard-sanitized-write"),true);assert.equal(s.permissionCheck(f.event.sender,"clipboard-sanitized-write"),false);
  const tkn=await token(s);
  assert.equal((await s.handler(request("wrong"))).status,403);
  assert.equal((await s.handler(request(tkn,"organization",{},"https://other.invalid"))).status,403);
  assert.equal((await s.handler(request(tkn,"send",{}))).status,400);
  const valid=await s.handler(request(tkn));assert.equal((await valid.json()).result.action,"organization");
  assert.equal(w.calls.length,1);assert.equal((await f.handle()).ok,true);assert.equal(f.windows.length,1);
  win.destroy();assert.equal(w.closed,true);assert.equal(f.subscriptions(),0);
});
test("отзыв во время запроса не возвращает данные другого аккаунта",async t=>{
  let finish,entered;const started=new Promise(r=>{entered=r;});
  const f=fixture(t,{invoke:()=>new Promise(r=>{finish=r;entered();})});
  await f.handle();const s=f.session(),tkn=await token(s),pending=s.handler(request(tkn));await started;
  assert.equal((await s.handler(request(tkn))).status,429);
  f.switchAccount();assert.equal(f.store().closed,true);finish({ok:true,result:{private:"secret"}});
  const r=await pending;assert.equal((await r.json()).code,"SESSION_CHANGED");assert.equal(f.subscriptions(),0);
});
test("отзыв во время нативного диалога не открывает окно",async t=>{
  let finish,entered;const started=new Promise(r=>{entered=r;});
  const f=fixture(t,{confirm:()=>new Promise(r=>{finish=r;entered();})});
  const pending=f.handle();await started;f.disconnect();finish({response:0});
  assert.equal((await pending).code,"SESSION_CHANGED");assert.equal(f.windows.length,0);assert.equal(f.store(),undefined);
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
