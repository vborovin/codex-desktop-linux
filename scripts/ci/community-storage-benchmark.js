"use strict";
// Синтетический benchmark, отдельный от регрессий. Не принимает реальные архивы.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const assert=require("node:assert/strict");
const {performance}=require("node:perf_hooks");
const m=require("../../linux-features/chatgpt-local-history/archive-model.js");
const {ArchiveStore}=require("../../linux-features/chatgpt-local-history/archive-store.js");
const {createArchiveReader}=require("../../linux-features/chatgpt-workspace-manager/archive-reader.js");
const {openWorkspace}=require("../../linux-features/chatgpt-workspace-manager/workspace-store.js");
const {importArchivePage}=require("../../linux-features/chatgpt-workspace-manager/workspace-import.js");
const {projectArchive,ownerKey}=require("../../linux-features/chatgpt-workspace-manager/conversation-state.js");
const identity={accountId:"synthetic-benchmark",userId:"synthetic-user"},guard=()=>{};
const F="\x60\x60\x60",now=()=>new Date("2026-12-06T09:00:00Z");
const round=x=>Math.round(x*100)/100;
function mem(){const x=process.memoryUsage();return {rssMiB:round(x.rss/1048576),heapUsedMiB:round(x.heapUsed/1048576),
  maxRssMiB:round(process.resourceUsage().maxRSS/1024)};}
function timed(fn){const start=performance.now(),value=fn();return {value,ms:performance.now()-start};}
function sample(fn,n=5){
  const values=[];for(let i=0;i<n;i++)values.push(timed(fn).ms);
  values.sort((a,b)=>a-b);return {n,medianMs:round(values[Math.floor(n/2)]),maxMs:round(values.at(-1))};
}
function detail(i,size){
  const id="synthetic-"+i,status=["continue","needs_review","waiting","completed"][i%4];
  return {conversationId:id,projectId:null,completeness:"full",temporary:false,streaming:false,streamStatus:"COMPLETE",
    payload:{conversation_id:id,title:"Synthetic conversation "+i,current_node:"a",mapping:{
      u:{id:"u",parent:null,children:["a"],message:{id:"u",author:{role:"user"},content:{content_type:"text",parts:["Synthetic question"]}}},
      a:{id:"a",parent:"u",children:[],message:{id:"a",author:{role:"assistant"},content:{content_type:"text",parts:[
        "x".repeat(size)+"\n\n"+F+"work-status-v1\n"+JSON.stringify({wsp:1,status,summary:"Synthetic summary "+i,next:"Check the synthetic result",progress:null})+"\n"+F]}}}
    }}};
}
function fixtures(root,count){
  const store=new ArchiveStore({root:path.join(root,"archive"),now}),context=store.account(identity);
  const index={schemaVersion:m.SCHEMA_VERSION,identityKey:context.key,conversations:{},projects:{}};
  const projections=new Map();let canonicalBytes=0,largeKey=null;
  // Подготовка вне измеряемого пути. Пишем валидные синтетические canonical JSON и
  // соответствующий index; Markdown/metadata не нужны для измерения чтения Workspace.
  for(let i=0;i<count;i++){
    const snapshot=m.makeSnapshot(identity,detail(i,i===0?1024*1024:4096),now),key=m.hash(snapshot.conversationId),
      dir=path.join(context.account,"conversations",key),bytes=Buffer.from(JSON.stringify(snapshot)+"\n"),canonicalSha256=m.hash(bytes);
    fs.mkdirSync(dir,{mode:0o700});fs.writeFileSync(path.join(dir,"conversation.json"),bytes,{mode:0o600});
    canonicalBytes+=bytes.length;if(i===0)largeKey=key;
    index.conversations[key]={schemaVersion:m.SCHEMA_VERSION,conversationId:snapshot.conversationId,projectId:null,title:snapshot.payload.title,
      capturedAt:snapshot.capturedAt,revision:snapshot.revision,canonicalSha256};
    const p=projectArchive({identity,key,entry:{snapshot,canonicalSha256}});
    assert.equal(p.semantic.kind,"classified");projections.set(key,p);
  }
  store.writeIndex(context,index);
  return {store,context,index,projections,canonicalBytes,largeKey,keys:Object.keys(index.conversations).sort()};
}
function runScenario(root,count){
  const prepared=timed(()=>fixtures(root,count)),f=prepared.value;
  const reader=createArchiveReader({identity,guard,store:f.store});
  const first=reader.list({limit:50}),rev=first.revision;
  const stats={count,fixtureMs:round(prepared.ms),canonicalBytes:f.canonicalBytes,indexBytes:fs.statSync(path.join(f.context.account,"index.json")).size,
    readerList:sample(()=>reader.list({offset:0,limit:10})),
    readerList50:sample(()=>reader.list({offset:count-50,limit:50,revision:rev})),
    smallSnapshot:sample(()=>{const key=f.keys.find(k=>k!==f.largeKey);assert.equal(reader.read({key,canonicalSha256:f.index.conversations[key].canonicalSha256}).ok,true);}),
    largeSnapshot:sample(()=>assert.equal(reader.read({key:f.largeKey,canonicalSha256:f.index.conversations[f.largeKey].canonicalSha256}).ok,true)),
    imports:[]};
  function open(name){return openWorkspace({root:path.join(root,name),identity,guard});}
  function instrument(workspace){
    const time={listMs:0,readMs:0,contextsMs:0,transactMs:0,listCalls:0,readCalls:0,transactions:0};
    const call=(k,fn)=>{const a=performance.now();try{return fn();}finally{time[k]+=performance.now()-a;}};
    const measuredReader={list(...args){time.listCalls++;return call("listMs",()=>reader.list(...args));},
      read(...args){time.readCalls++;return call("readMs",()=>reader.read(...args));}};
    const measuredWorkspace={archiveContexts(...args){return call("contextsMs",()=>workspace.archiveContexts(...args));},
      transact(...args){time.transactions++;return call("transactMs",()=>workspace.transact(...args));}};
    return {time,run:(offset,limit,revision,reclassify=false)=>importArchivePage({workspace:measuredWorkspace,reader:measuredReader,guard,offset,limit,revision,reclassify})};
  }
  function importRange(workspace,{offset=0,limit,until=count,label,reclassify=false}){
    const meter=instrument(workspace),started=performance.now();let submitted=0,processed=0,skipped=0,errors=0;
    while(offset!==null&&offset<until){
      const r=meter.run(offset,Math.min(limit,until-offset),offset===0?null:rev,reclassify);
      assert.equal(r.archiveRevision,rev);submitted+=r.submitted;processed+=r.processed;skipped+=r.skipped;errors+=r.errors.length;offset=r.nextOffset;
    }
    assert.equal(errors,0);
    return {label,limit,processed,submitted,skipped,totalMs:round(performance.now()-started),
      ...Object.fromEntries(Object.entries(meter.time).map(([k,v])=>[k,round(v)]))};
  }
  // Два независимых пустых индекса: полный импорт на 1000, без сравнения
  // времени разных размеров корпуса как прямого сравнения batch.
  if(count<=1000)for(const limit of [10,50]){
    const workspace=open("full-"+limit);
    try{const r=importRange(workspace,{limit,label:"full-import"});assert.equal(r.submitted,count);
      assert.equal(workspace.metadata().counts.chats,count);stats.imports.push(r);}
    finally{workspace.close();}
  }
  const workspace=open("steady");
  try{
    // Подготовка почти полного индекса вне замера, через штатные транзакции.
    const seed=timed(()=>{let revision=0;for(let i=0;i<count-100;i+=500){
      const commands=f.keys.slice(i,Math.min(i+500,count-100)).map(k=>({type:"ingest",projection:f.projections.get(k)}));
      revision=workspace.transact({revision,commands}).revision;
    }});
    stats.seedMs=round(seed.ms);
    for(const [offset,limit] of [[count-100,10],[count-50,50]]){
      const r=importRange(workspace,{offset,limit,until:offset+limit,label:"new-near-full"});
      assert.equal(r.submitted,limit);stats.imports.push(r);
    }
    // Заполняем оставшиеся 40 позиций, затем измеряем пропуски и повторный разбор.
    importRange(workspace,{offset:count-90,limit:50,until:count-50,label:"fill"});
    assert.equal(workspace.metadata().counts.chats,count);
    for(const limit of [10,50]){
      const r=importRange(workspace,{offset:0,limit,until:limit,label:"unchanged"});assert.equal(r.skipped,limit);stats.imports.push(r);
      const again=importRange(workspace,{offset:0,limit,until:limit,label:"reclassify",reclassify:true});assert.equal(again.submitted,limit);stats.imports.push(again);
    }
    stats.page=sample(()=>assert.equal(workspace.page({limit:50}).total,count));
    stats.search=sample(()=>workspace.page({limit:50,search:"Synthetic conversation 1",sort:"priority"}));
    stats.statusFilter=sample(()=>workspace.page({limit:50,status:"needs_review"}));
    stats.contexts50=sample(()=>workspace.archiveContexts(first.items));
    const selected=workspace.page({limit:1}).items[0];let pinned=selected.pinned;
    stats.settingsCommit=sample(()=>{
      const d=workspace.detail("chat",selected.id);
      pinned=!pinned;
      workspace.transact({revision:d.revision,commands:[{type:"chat_settings",id:d.chat.id,revision:d.chat.revision,
        visibility:d.chat.visibility,pinned,folderId:d.chat.folderId}]});
    });
    stats.workspaceBytes=fs.statSync(path.join(root,"steady",ownerKey(identity),"workspace.json")).size;
    stats.memory=mem();
  }finally{workspace.close();reader.close();}
  stats.reopen=sample(()=>{const w=open("steady");try{assert.equal(w.metadata().counts.chats,count);}finally{w.close();}},3);
  return stats;
}
function main(args){
  if(process.platform!=="linux")throw Error("Linux required");
  const scratch=args[0],sizes=args.length>1?args.slice(1).map(Number):[1000,5000,10000];
  if(!scratch||!path.isAbsolute(scratch)||!sizes.length||sizes.length>3||sizes.some(n=>!Number.isInteger(n)||n<100||n>10000)||new Set(sizes).size!==sizes.length)
    throw Error("Использование: node scripts/ci/community-storage-benchmark.js <абсолютный scratch> [1000 5000 10000]");
  const real=fs.realpathSync(scratch);
  if(real==="/tmp"||real.startsWith("/tmp/"))throw Error("Выберите scratch на диске, не /tmp");
  const root=fs.mkdtempSync(path.join(real,"community-storage-bench-"));
  try{
    console.log("BENCH_ENV "+JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,cpus:os.availableParallelism(),sizes,
      normalAssistantBytes:4096,largeAssistantBytes:1048576,cache:"warm/mixed",maxRss:"process cumulative",memory:mem()}));
    for(const count of sizes){
      const dir=path.join(root,String(count));fs.mkdirSync(dir,{mode:0o700});
      try{console.log("BENCH_RESULT "+JSON.stringify(runScenario(dir,count)));}
      finally{fs.rmSync(dir,{recursive:true,force:true});}
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)main(process.argv.slice(2));
module.exports={runScenario};
