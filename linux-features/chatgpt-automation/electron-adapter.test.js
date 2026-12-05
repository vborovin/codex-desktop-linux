"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {bindWindow,createElectronBridge}=require("./electron-adapter.js");
const {createDispatcher}=require("./protocol.js");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");

function fixture(){
  const app=new EventEmitter(),window=new EventEmitter(),contents=new EventEmitter();
  let principal={accountId:"account",userId:"user"},generation=0,watcher=null;
  let trusted=true,focused=true,destroyed=false,url="app://-/chat";
  let composer={conversationId:"chat-1",revision:"r1",empty:true,busy:false};
  const calls=[];
  Object.assign(contents,{mainFrame:{},isDestroyed:()=>destroyed,getURL:()=>url});
  Object.assign(window,{webContents:contents,isDestroyed:()=>destroyed,isFocused:()=>focused,
    isMinimized:()=>false,restore:()=>calls.push("restore"),show:()=>calls.push("show"),focus:()=>calls.push("focus")});
  const host={isTrustedWindow:w=>trusted&&w===window,getPrincipal:()=>principal,
    captureLifetime:()=>{const value=generation;return ()=>{if(value!==generation)throw Error("STALE");};},
    watchPrincipal:fn=>{watcher=fn;return ()=>{watcher=null;};},
    isAllowedConversation:id=>id==="chat-1",
    openConversation:({conversationId})=>{calls.push(["open",conversationId]);return true;},
    getComposerState:()=>({...composer}),
    stageDraft:({conversationId,text,expectedRevision})=>{
      if(!composer.empty||composer.busy||composer.conversationId!==conversationId||
          composer.revision!==expectedRevision)return false;
      composer.empty=false;calls.push(["draft",text]);return true;
    }};
  const electron={app,dialog:{showMessageBox:async()=>({response:0})}};
  const bind=(grants=["bridge.read","ui.navigate","ui.draft"])=>bindWindow({window,host,app,grants});
  return {app,window,contents,host,electron,bind,calls,
    changePrincipal(notify=true){principal={accountId:"other",userId:"user"};if(notify)watcher?.();},
    changeLifetime(){generation++;},
    changeComposer(value){composer={...composer,...value};},
    setTrusted(v){trusted=v;},setFocused(v){focused=v;},setUrl(v){url=v;},
    setDestroyed(v){destroyed=v;}};
}
const request=(method,params={})=>({id:"test",method,params});
const denied=code=>({code});

test("адаптер фокусирует только связанное окно и открывает только известный чат",async()=>{
  const f=fixture(),b=f.bind();
  const d=createDispatcher({handlers:b.handlers,grants:["ui.navigate"]});
  assert.deepEqual(await d.dispatch(request("app.focus")),{requested:true});
  assert.deepEqual(await d.dispatch(request("chat.open",{conversationId:"chat-1"})),{accepted:true});
  await assert.rejects(d.dispatch(request("chat.open",{conversationId:"other"})),denied("PERMISSION_DENIED"));
  assert.deepEqual(f.calls,["show","focus",["open","chat-1"]]);
  b.revoke();
});

test("черновик не перезаписывается, чужой чат и генерация исключены",async()=>{
  const f=fixture(),b=f.bind(),d=createDispatcher({handlers:b.handlers,grants:["ui.draft"]});
  const req=request("chat.draft",{conversationId:"chat-1",text:"Тест"});
  f.changeComposer({conversationId:"other"});
  await assert.rejects(d.dispatch(req),denied("TARGET_CHANGED"));
  f.changeComposer({conversationId:"chat-1",busy:true});
  await assert.rejects(d.dispatch(req),denied("DRAFT_CONFLICT"));
  f.changeComposer({busy:false});
  assert.deepEqual(await d.dispatch(req),{staged:true});
  await assert.rejects(d.dispatch(req),denied("DRAFT_CONFLICT"));
  assert.deepEqual(f.calls,[["draft","Тест"]]);
  b.revoke();
});

test("CAS редактора отклоняет изменившуюся ревизию",async()=>{
  const f=fixture();
  const original=f.host.stageDraft;
  f.host.stageDraft=p=>{f.changeComposer({revision:"r2"});return original(p);};
  const b=f.bind(),d=createDispatcher({handlers:b.handlers,grants:["ui.draft"]});
  await assert.rejects(d.dispatch(request("chat.draft",{conversationId:"chat-1",text:"Тест"})),denied("DRAFT_CONFLICT"));
  assert.deepEqual(f.calls,[]);
  b.revoke();
});

test("смена principal, lifetime, frame, URL и доверия блокирует действия",async()=>{
  for(const change of [f=>f.changePrincipal(false),f=>f.changeLifetime(),f=>{f.contents.mainFrame={};},
      f=>f.setUrl("https://example.org"),f=>f.setTrusted(false),f=>f.setDestroyed(true)]){
    const f=fixture(),b=f.bind(),d=createDispatcher({handlers:b.handlers,grants:["ui.navigate"]});
    change(f);
    await assert.rejects(d.dispatch(request("app.focus")),denied("SESSION_CHANGED"));
    await assert.rejects(d.dispatch(request("app.focus")),denied("CANCELLED"));
    assert.deepEqual(f.calls,[]);
    assert.equal(f.contents.listenerCount("destroyed"),0);
  }
});

test("события жизненного цикла отзывают сеанс, отмена не вызывает действий",async()=>{
  for(const trigger of [f=>f.changePrincipal(),f=>f.window.emit("closed"),
    f=>f.contents.emit("render-process-gone"),f=>f.app.emit("before-quit"),
    f=>f.contents.emit("did-start-navigation",{},"app://-/new",false,true)]){
    const f=fixture(),b=f.bind(),d=createDispatcher({handlers:b.handlers,grants:["ui.navigate"]});
    const controller=new AbortController();controller.abort();
    await assert.rejects(d.dispatch(request("app.focus"),controller.signal),denied("CANCELLED"));
    trigger(f);
    await assert.rejects(d.dispatch(request("app.focus")),denied("CANCELLED"));
    assert.equal(f.app.listenerCount("before-quit"),0);
    assert.deepEqual(f.calls,[]);
  }
});

test("неподключенные возможности отсутствуют в каталоге",async()=>{
  const f=fixture();delete f.host.openConversation;delete f.host.stageDraft;
  const b=f.bind(),d=createDispatcher({handlers:b.handlers,grants:["bridge.read","ui.navigate","ui.draft"]});
  assert.deepEqual((await d.dispatch(request("bridge.capabilities"))).methods,
    ["bridge.status","bridge.capabilities","app.focus"]);
  b.revoke();
});

test("нативное согласие обязательно и привязано к исходному сеансу",async()=>{
  for(const mode of ["denied","background","changed"]){
    const f=fixture();let dialogs=0;
    f.electron.dialog.showMessageBox=async()=>{
      dialogs++;
      if(mode==="changed")f.changePrincipal();
      return {response:mode==="denied"?1:0};
    };
    if(mode==="background")f.setFocused(false);
    const bridge=createElectronBridge({electron:f.electron,window:f.window,host:f.host});
    await assert.rejects(bridge.start(["ui.navigate"]),denied(mode==="changed"?"CANCELLED":"PERMISSION_DENIED"));
    assert.equal(dialogs,mode==="background"?0:1);
    assert.equal(f.app.listenerCount("before-quit"),0);
  }
});

test("нативное согласие запускает сокет, смена аккаунта удаляет его",{
  skip:process.platform!=="linux"
},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"cga2-"));
  await fs.chmod(root,0o700);
  const f=fixture(),bridge=createElectronBridge({electron:f.electron,window:f.window,host:f.host,runtimeDir:root});
  t.after(async()=>{try{await bridge.stop();}finally{await fs.rm(root,{recursive:true,force:true});}});
  const session=await bridge.start(["bridge.read","ui.navigate"]);
  await assert.rejects(bridge.start(["bridge.read"]),denied("BUSY"));
  const token=(await fs.readFile(session.tokenPath,"utf8")).trim();
  const result=await new Promise((resolve,reject)=>{
    const socket=net.createConnection(session.socketPath);let data="";
    socket.on("error",reject);
    socket.on("connect",()=>socket.write(JSON.stringify({v:1,id:"test",token,method:"app.focus",params:{}})+"\n"));
    socket.on("data",chunk=>{data+=chunk;});
    socket.on("end",()=>{socket.destroy();try{resolve(JSON.parse(data));}catch(e){reject(e);}});
  });
  assert.equal(result.ok,true);
  assert.deepEqual(f.calls,["show","focus"]);
  f.changePrincipal();
  await session.stop();
  await assert.rejects(fs.stat(session.socketPath),{code:"ENOENT"});
});
