"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const {once} = require("node:events");
const {MAX_REQUEST, createDispatcher, parseRequest, encodeResponse} = require("./protocol.js");
const {startServer} = require("./server.js");

const token = "a".repeat(64);
const request = (method="bridge.status", params={}, extra={}) =>
  ({v:1,id:"test-1",token,method,params,...extra});
const bytes = value => Buffer.from(JSON.stringify(value));
const parse = value => parseRequest(bytes(value),token);
const code = expected => ({code:expected});
const linux = {skip:process.platform!=="linux"};

async function fixture(t, options={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"cga-"));
  await fs.chmod(root,0o700);
  let server;
  t.after(async()=>{try{await server?.close();}finally{await fs.rm(root,{recursive:true,force:true});}});
  const dispatcher=options.dispatcher??createDispatcher();
  server=await startServer({runtimeDir:root,enabled:true,dispatcher,...options});
  return {root,server,async call(method,params,extra={}){
    const secret=(await fs.readFile(server.tokenPath,"utf8")).trim();
    return exchange(server.socketPath,bytes(request(method,params,{token:secret,...extra})));
  }};
}

async function exchange(socketPath,payload,{fragment=false,terminator=true}={}) {
  const socket=net.createConnection(socketPath);
  const chunks=[];
  socket.on("data",chunk=>chunks.push(chunk));
  const ended=new Promise((resolve,reject)=>{
    socket.once("end",resolve);
    socket.once("error",reject);
    socket.once("close",()=>chunks.length?resolve():reject(Error("NO_RESPONSE")));
  });
  // Сразу присоединяем обработчик, даже если connect завершится ошибкой.
  ended.catch(()=>{});
  try {
    await once(socket,"connect");
    if(fragment){
      socket.write(payload.subarray(0,5));
      await new Promise(resolve=>setImmediate(resolve));
      socket.write(payload.subarray(5));
    }else socket.write(payload);
    if(terminator)socket.write("\n");
    await ended;
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }finally{socket.destroy();}
}

test("строгая схема и удаление токена",()=>{
  assert.deepEqual(parse(request()),{id:"test-1",method:"bridge.status",params:{}});
  for(const [extra,expected] of [
    [{v:2},"UNSUPPORTED_VERSION"],[{token:"b".repeat(64)},"UNAUTHORIZED"],
    [{token:123},"UNAUTHORIZED"],[{id:"x\n"},"INVALID_REQUEST"],
    [{params:[]},"INVALID_REQUEST"],[{extra:true},"INVALID_REQUEST"],
  ]) assert.throws(()=>parse(request("bridge.status",{},extra)),code(expected));
  assert.throws(()=>parseRequest(Buffer.from([0xff]),token),code("INVALID_REQUEST"));
  assert.throws(()=>parseRequest(Buffer.alloc(MAX_REQUEST+1),token),code("INVALID_REQUEST"));
});

test("доступны только зарегистрированные и разрешенные команды",async()=>{
  const audit=[];
  let calls=0;
  const handlers={"chat.open":()=>{calls++;return {opened:true};}};
  const d=createDispatcher({handlers,audit:e=>audit.push(e)});
  assert.deepEqual(await d.dispatch(parse(request("bridge.capabilities"))),{
    protocol:1,methods:["bridge.status","bridge.capabilities"]});
  await assert.rejects(d.dispatch(parse(request("chat.open",{conversationId:"chat-1"}))),code("PERMISSION_DENIED"));
  await assert.rejects(d.dispatch(parse(request("chat.send",{}))),code("METHOD_NOT_FOUND"));
  assert.equal(calls,0);
  assert.throws(()=>createDispatcher({handlers:{"eval":()=>({})}}),TypeError);
  const allowed=createDispatcher({handlers,grants:["ui.navigate"]});
  await assert.rejects(allowed.dispatch(parse(request("chat.open",{conversationId:"../x"}))),code("INVALID_PARAMS"));
  await assert.rejects(allowed.dispatch(parse(request("chat.open",{conversationId:"chat-1",url:"https://example.org"}))),code("INVALID_PARAMS"));
  assert.deepEqual(await allowed.dispatch(parse(request("chat.open",{conversationId:"chat-1"}))),{opened:true});
  assert.equal(calls,1);
  assert.deepEqual(audit.at(-1),{method:"unknown",code:"METHOD_NOT_FOUND"});
});

test("черновики ограничены длиной и не раскрываются в журнале или ошибке",async()=>{
  const events=[];
  const d=createDispatcher({grants:["ui.draft"],handlers:{"chat.draft":()=>{throw Error("PRIVATE_TEXT");}},audit:e=>events.push(e)});
  await assert.rejects(d.dispatch(parse(request("chat.draft",{conversationId:"c",text:"x".repeat(8193)}))),code("INVALID_PARAMS"));
  await assert.rejects(d.dispatch(parse(request("chat.draft",{conversationId:"c",text:"PRIVATE_TEXT"}))),code("INTERNAL_ERROR"));
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE_TEXT|aaaa|test-1/);
  assert.equal(JSON.parse(encodeResponse("x",{data:"x".repeat(70000)})).error.code,"RESULT_TOO_LARGE");
});

test("единственная операция и отмена не освобождают слот до завершения адаптера",async()=>{
  let finish;
  const d=createDispatcher({grants:["ui.navigate"],handlers:{"app.focus":()=>new Promise(resolve=>{finish=resolve;})}});
  const controller=new AbortController();
  const first=d.dispatch(parse(request("app.focus")),controller.signal);
  controller.abort();
  await assert.rejects(d.dispatch(parse(request("app.focus"))),code("BUSY"));
  finish({ok:true});
  await assert.rejects(first,code("CANCELLED"));
  const next=d.dispatch(parse(request("app.focus")));
  finish({ok:true});
  assert.deepEqual(await next,{ok:true});
});

test("сервер выключен по умолчанию, небезопасный runtime отклоняется",linux,async t=>{
  await assert.rejects(startServer(),/BRIDGE_DISABLED/);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"cga-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.chmod(root,0o755);
  await assert.rejects(startServer({runtimeDir:root,dispatcher:createDispatcher(),enabled:true}),/UNSAFE_RUNTIME_DIR/);
});

test("реальный Unix socket: права, фрагментация, авторизация и cleanup",linux,async t=>{
  const f=await fixture(t);
  const {socketPath,tokenPath}=f.server;
  assert.equal((await fs.stat(path.dirname(socketPath))).mode&0o777,0o700);
  assert.equal((await fs.stat(socketPath)).mode&0o777,0o600);
  assert.equal((await fs.stat(tokenPath)).mode&0o777,0o600);
  const secret=(await fs.readFile(tokenPath,"utf8")).trim();
  assert.match(secret,/^[a-f0-9]{64}$/);
  const good=await exchange(socketPath,bytes(request("bridge.status",{},{token:secret})),{fragment:true});
  assert.equal(good.ok,true);
  assert.equal(good.result.adapter,"core");
  const bad=await f.call("bridge.status",{}, {token:"b".repeat(64)});
  assert.equal(bad.error.code,"UNAUTHORIZED");
  assert.doesNotMatch(JSON.stringify(bad),new RegExp(secret));
  await f.server.close();
  await assert.rejects(fs.stat(socketPath),{code:"ENOENT"});
});

test("превышение лимита и несколько запросов в одном фрейме",linux,async t=>{
  const f=await fixture(t);
  const secret=(await fs.readFile(f.server.tokenPath,"utf8")).trim();
  const valid=bytes(request("bridge.status",{},{token:secret}));
  const combined=Buffer.concat([valid,Buffer.from("\n"),valid]);
  assert.equal((await exchange(f.server.socketPath,combined)).error.code,"INVALID_REQUEST");
  assert.equal((await exchange(f.server.socketPath,Buffer.alloc(MAX_REQUEST+1,65))).error.code,"INVALID_REQUEST");
});

test("таймаут прерывает сигнал адаптера, не выполняет запрос повторно",linux,async t=>{
  let calls=0,aborted=false;
  const dispatcher=createDispatcher({grants:["ui.navigate"],handlers:{"app.focus":(_,ctx)=>new Promise(resolve=>{
    calls++;
    ctx.signal.addEventListener("abort",()=>{aborted=true;resolve({});},{once:true});
  })}});
  const f=await fixture(t,{dispatcher,timeoutMs:100});
  const result=await f.call("app.focus");
  assert.equal(result.error.code,"TIMEOUT");
  assert.equal(calls,1);
  assert.equal(aborted,true);
});

test("таймаут неполного фрейма и отдельные секреты экземпляров",linux,async t=>{
  const f=await fixture(t,{timeoutMs:100});
  const g=await fixture(t,{timeoutMs:100});
  const secret=(await fs.readFile(f.server.tokenPath,"utf8")).trim();
  const other=(await fs.readFile(g.server.tokenPath,"utf8")).trim();
  assert.notEqual(secret,other);
  const incomplete=await exchange(f.server.socketPath,Buffer.from("{"),{terminator:false});
  assert.equal(incomplete.error.code,"TIMEOUT");
  const foreign=await g.call("bridge.status",{},{token:secret});
  assert.equal(foreign.error.code,"UNAUTHORIZED");
});
