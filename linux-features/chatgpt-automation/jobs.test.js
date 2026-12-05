"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {spawnSync}=require("node:child_process");
const {openJobs,MAX_JOBS,MAX_EVENTS}=require("./jobs.js");
const principal={accountId:"account",userId:"user"};
const focus=k=>({idempotencyKey:k,method:"app.focus",params:{}});
const open=k=>({idempotencyKey:k,method:"chat.open",params:{conversationId:"chat-1"}});
const result=c=>c.method==="app.focus"?{requested:true}:{accepted:true};
const linux={skip:process.platform!=="linux"};
function fixture(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cga3-"));const instances=[];
  t.after(async()=>{try{for(const instance of instances)await instance.close();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  function start(extra={}){const j=openJobs({root,principal,authorize:()=>true,execute:async c=>result(c),...options,...extra});instances.push(j);return j;}
  return {root,start,dir:()=>path.join(root,fs.readdirSync(root)[0])};
}
test("FIFO, явный запуск, неизменяемые снимки и идемпотентность",linux,async t=>{
  const calls=[],f=fixture(t,{execute:async c=>{calls.push(c.method);return result(c);}}),j=f.start();
  const a=j.submit(focus("a")),b=j.submit(open("b"));a.state="succeeded";
  assert.equal(j.status(a.id).state,"queued");assert.equal(j.submit(focus("a")).id,a.id);
  assert.throws(()=>j.submit(open("a")),{code:"IDEMPOTENCY_CONFLICT"});assert.deepEqual(calls,[]);
  assert.equal((await j.runNext()).id,a.id);assert.equal((await j.runNext()).id,b.id);
  assert.equal(await j.runNext(),null);assert.deepEqual(calls,["app.focus","chat.open"]);
  assert.equal(j.status(b.id).state,"succeeded");assert.equal(j.events(0).cursor,6);
  assert.deepEqual(j.events(3).events.map(e=>e.type),["succeeded","running","succeeded"]);
});
test("закрытие и восстановление: очередь, результаты, ключи и права",linux,async t=>{
  const f=fixture(t),a=f.start();const done=a.submit(focus("done")),pending=a.submit(open("pending"));
  await a.runNext();await a.close();const b=f.start();
  assert.equal(b.submit(focus("done")).id,done.id);assert.equal(b.status(done.id).state,"succeeded");
  assert.equal(b.status(pending.id).state,"queued");assert.equal((await b.runNext()).id,pending.id);
  assert.equal(fs.statSync(f.dir()).mode&0o777,0o700);assert.equal(fs.statSync(path.join(f.dir(),"jobs.json")).mode&0o777,0o600);
  assert.equal(fs.statSync(path.join(f.dir(),".writer.lock")).mode&0o777,0o600);
});
test("авторизация повторяется, произвольные команды не допускаются",linux,async t=>{
  let allowed=true,calls=0;const f=fixture(t,{authorize:()=>allowed,execute:async c=>{calls++;return result(c);}}),j=f.start();
  const a=j.submit(open("a"));allowed=false;
  assert.throws(()=>j.submit(focus("b")),{code:"PERMISSION_DENIED"});
  await assert.rejects(j.runNext(),{code:"PERMISSION_DENIED"});assert.equal(j.status(a.id).state,"queued");
  allowed=true;
  for(const method of ["chat.send","chat.draft","eval","job.submit"])assert.throws(()=>j.submit({idempotencyKey:"x",method,params:{}}),{code:"INVALID_JOB"});
  assert.throws(()=>j.submit({idempotencyKey:"x",method:"chat.open",params:{conversationId:"../x"}}),{code:"INVALID_JOB"});
  assert.equal(calls,0);
});
test("отмена queued не исполняет задачу, отмена running оставляет неизвестный исход",linux,async t=>{
  let finish,signal;const f=fixture(t,{execute:(_,ctx)=>{signal=ctx.signal;return new Promise(r=>{finish=r;});}}),j=f.start();
  const a=j.submit(focus("a")),b=j.submit(focus("b"));assert.equal(j.cancel(a.id).state,"cancelled");
  const run=j.runNext();await Promise.resolve();assert.equal(j.status(b.id).state,"running");
  await assert.rejects(j.runNext(),{code:"BUSY"});assert.equal(j.cancel(b.id).cancelRequested,true);assert.equal(signal.aborted,true);
  finish({requested:true});assert.equal((await run).state,"unknown");assert.equal(await j.runNext(),null);
  assert.equal(j.submit(focus("b")).state,"unknown");
});
test("ошибка исполнителя не раскрывается и не повторяется",linux,async t=>{
  const f=fixture(t,{execute:async()=>{throw Error("PRIVATE DATA");}}),j=f.start();const a=j.submit(focus("a"));
  const r=await j.runNext();assert.equal(r.error,"OUTCOME_UNKNOWN");assert.equal(r.state,"unknown");
  assert.equal(await j.runNext(),null);assert.doesNotMatch(fs.readFileSync(path.join(f.dir(),"jobs.json"),"utf8"),/PRIVATE DATA/);
  assert.equal(j.status(a.id).result,null);
});
test("конкурирующий писатель и изоляция аккаунтов",linux,async t=>{
  const f=fixture(t),a=f.start();const job=a.submit(focus("same"));
  assert.throws(()=>f.start(),{code:"JOB_STORE_BUSY"});const b=f.start({principal:{...principal,userId:"other"}});
  assert.deepEqual(b.list(),[]);assert.throws(()=>b.status(job.id),{code:"JOB_NOT_FOUND"});
  assert.notEqual(b.submit(focus("same")).id,job.id);
});
test("авария после записи running: следующий процесс не переигрывает действие",linux,async t=>{
  const f=fixture(t);const source=`const {openJobs}=require(${JSON.stringify(require.resolve("./jobs.js"))}); const j=openJobs({root:process.argv[1],principal:${JSON.stringify(principal)},authorize:()=>true,execute:()=>process.exit(42)}); j.submit(${JSON.stringify(focus("crash"))});j.submit(${JSON.stringify(focus("next"))});j.runNext();`;
  const child=spawnSync(process.execPath,["-e",source,f.root],{timeout:10000});assert.equal(child.status,42);
  assert.throws(()=>f.start(),{code:"JOB_STORE_BUSY"});
  // PID дочернего процесса уже завершен. Снимаем stale lock только в тестовом каталоге.
  fs.unlinkSync(path.join(f.dir(),".writer.lock"));const j=f.start();
  assert.deepEqual(j.list().map(x=>x.state),["unknown","queued"]);assert.equal((await j.runNext()).key,"next");
  assert.equal(j.submit(focus("crash")).state,"unknown");
});
test("поврежденный снимок отклоняется без перезаписи",linux,async t=>{
  const f=fixture(t),j=f.start();j.submit(focus("a"));await j.close();
  const file=path.join(f.dir(),"jobs.json"),value=JSON.parse(fs.readFileSync(file,"utf8"));value.data.jobs[0].state="succeeded";
  const changed=JSON.stringify(value);fs.writeFileSync(file,changed);
  assert.throws(()=>f.start(),{code:"INVALID_JOB_STORE"});assert.equal(fs.readFileSync(file,"utf8"),changed);
});
test("ограничение очереди и усечение событий с явным gap",linux,async t=>{
  const f=fixture(t),j=f.start();for(let i=0;i<MAX_JOBS;i++)j.submit(focus("k"+i));
  assert.throws(()=>j.submit(focus("overflow")),{code:"JOB_STORE_FULL"});
  for(let i=0;i<MAX_JOBS;i++)await j.runNext();const page=j.events(0);
  assert.equal(page.events.length,MAX_EVENTS);assert.equal(page.gap,true);assert.equal(page.cursor,MAX_JOBS*3);
  assert.deepEqual(j.events(page.cursor).events,[]);
});
test("ошибка публикации running не позволяет вызвать исполнитель",linux,async t=>{
  let calls=0;const f=fixture(t,{execute:async c=>{calls++;return result(c);}}),j=f.start();j.submit(focus("a"));
  const file=path.join(f.dir(),"jobs.json");fs.renameSync(file,file+".backup");fs.mkdirSync(file);
  await assert.rejects(j.runNext(),{code:"JOB_STORE_UNAVAILABLE"});assert.equal(calls,0);
  assert.throws(()=>j.list(),{code:"JOB_STORE_UNAVAILABLE"});
});
test("небезопасный корневой каталог и symlink снимка отклоняются",linux,async t=>{
  const f=fixture(t),j=f.start();await j.close();const file=path.join(f.dir(),"jobs.json");
  fs.renameSync(file,file+".backup");fs.symlinkSync(file+".backup",file);
  assert.throws(()=>f.start(),{code:"ELOOP"});
  fs.chmodSync(f.root,0o755);assert.throws(()=>f.start(),{code:"UNSAFE_JOB_STORE"});
});
