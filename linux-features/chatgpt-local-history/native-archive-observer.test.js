"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {ArchiveStore}=require("./archive-store.js"),m=require("./archive-model.js");
const {appendNative,createNative,saveNative,autoTargets,autoBaseline}=require("./native-archive-append.js"),{startNativeArchiveObserver}=require("./native-archive-observer.js");
const identity={accountId:"account",userId:"user"},selection={...identity,conversationId:"chat",projectId:null};
const node=(id,parent,children,role,text,status="finished_successfully")=>({id,parent,children,message:role?{id,author:{role},status,end_turn:role==="assistant",content:{content_type:"text",parts:[text]}}:null});
const snapshot=()=>({conversationId:"chat",projectId:null,completeness:"full",temporary:false,streaming:false,streamStatus:"COMPLETE",
  payload:{conversation_id:"chat",title:"История",current_node:"a",mapping:{
    root:node("root",null,["u","old"],null),u:node("u","root",["a"],"user","Привет"),
    a:node("a","u",[],"assistant","Ответ"),old:node("old","root",[],"assistant","Старая ветка")}}});
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"native-archive-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const store=new ArchiveStore({root:path.join(root,"archive")});store.saveConversation(identity,snapshot());
  const entry=()=>store.viewerSnapshotEntry(identity,m.hash("chat"));
  return {store,entry};
}
test("реальная ФС: дополнение существующего архива, CAS, старые ветки и запрет неполного снимка",t=>{
  const {store,entry}=fixture(t),before=entry();
  const request={digest:before.canonicalSha256,anchor:"a",head:"a2",context:{conversation_id:"chat"},
    nodes:[node("u2","a",["a2"],"user","Следующая команда"),node("a2","u2",[],"assistant","Новый ответ")]};
  const append=(req,sel=selection)=>appendNative({store,identity,selection:sel,request:req,guard(){}});
  assert.throws(()=>append({...request,anchor:"old"}),{code:"PARTIAL_HISTORY"});
  assert.throws(()=>append({...request,context:{conversation_id:"chat",is_temporary_chat:true}}),{code:"INELIGIBLE_CHAT"});
  assert.throws(()=>append({...request,nodes:[request.nodes[0],node("a2","u2",[],"assistant","Новый ответ","in_progress")]}),{code:"STREAMING_OR_UNKNOWN"});
  assert.throws(()=>append(request,{...selection,conversationId:"missing"}),{code:"CHAT_NOT_FOUND"});
  assert.equal(append(request).changed,true);
  const after=entry();assert.equal(after.snapshot.captureSource,"native-cache-append");
  assert.equal(after.snapshot.streamStatus,undefined);
  assert.equal(after.snapshot.payload.current_node,"a2");
  assert.deepEqual(after.snapshot.payload.mapping.old,before.snapshot.payload.mapping.old);
  assert.deepEqual(after.snapshot.payload.mapping.a.message,before.snapshot.payload.mapping.a.message);
  assert.match(m.renderMarkdown(after.snapshot,after.canonicalSha256),/Новый ответ/);
  assert.throws(()=>append(request),{code:"STALE_SNAPSHOT"});
  assert.equal(entry().canonicalSha256,after.canonicalSha256);
});
test("наблюдатель: открытый архив и новый ответ записываются без панели, генерация и повтор не записываются",async t=>{
  const {store,entry}=fixture(t);
  let user="user",state="idle",head="a",mapping=snapshot().payload.mapping;
  const selectors=Object.fromEntries(["account","user","serverId","projectId","status","loaded","current","mapping","query"].map(x=>[x,x]));
  const get=(k,id)=>({account:"account",user,serverId:id,projectId:null,status:state,loaded:id==="chat",current:head,mapping})[k];
  const watches=new Set(),scope={get,query:{getData:()=>({conversation_id:"chat"})},watch(fn){watches.add(fn);fn({get});return()=>watches.delete(fn);}};
  const fire=()=>{for(const fn of [...watches])fn({get});};
  const calls=[],timers=new Map();let seq=0,repeatFn;
  const bridge={async autoTargets(who){calls.push("targets");return {ok:true,targets:who.userId==="user"?[{conversationId:"chat",projectId:null,digest:entry().canonicalSha256}]:[]};},
    async autoBaseline(sel){calls.push("baseline");assert.equal(sel.userId,"user");const x=entry();return {ok:true,digest:x.canonicalSha256,head:x.snapshot.payload.current_node};},
    async autoAppend(sel,json){calls.push("append");return {ok:true,...appendNative({store,identity,selection:sel,request:JSON.parse(json),guard(){}})};}};
  const observer=startNativeArchiveObserver({scope,selectors,bridge,schedule:fn=>{timers.set(++seq,fn);return seq;},cancel:id=>timers.delete(id),
    repeat:fn=>{repeatFn=fn;return 1;},clearRepeat:()=>{repeatFn=null;}});
  async function flush(){for(let i=0;i<20;i++){const f=[...timers.values()];timers.clear();for(const fn of f)fn();await new Promise(r=>setImmediate(r));if(!timers.size)return;}assert.fail("Не завершилась локальная очередь");}
  try{
    await flush();assert.equal(calls.filter(x=>x==="append").length,0);
    state="streaming";mapping={...mapping,a:{...mapping.a,children:["u2"]},u2:node("u2","a",["a2"],"user","Команда"),
      a2:node("a2","u2",[],"assistant","Ответ 2","in_progress")};head="a2";fire();await flush();
    assert.equal(calls.filter(x=>x==="append").length,0);
    state="idle";mapping={...mapping,a2:node("a2","u2",[],"assistant","Ответ 2")};fire();await flush();
    assert.equal(calls.filter(x=>x==="append").length,1);assert.equal(entry().snapshot.payload.current_node,"a2");
    const digest=entry().canonicalSha256;fire();await flush();repeatFn();await flush();
    assert.equal(calls.filter(x=>x==="append").length,1);assert.equal(entry().canonicalSha256,digest);
    user="other";fire();await flush();assert.equal(calls.filter(x=>x==="append").length,1);
  }finally{observer.close();}
  assert.equal(watches.size,0);
});

test("первичная запись: полноценное дерево, CAS при гонке и исключение временных/частичных чатов",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"native-initial-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const store=new ArchiveStore({root:path.join(root,"archive")});
  const payload={...snapshot().payload,is_temporary_chat:false,is_do_not_remember:false,history_off:false};
  const save=p=>createNative({store,identity,selection,request:{digest:null,payload:p},guard(){}});
  assert.throws(()=>save({...payload,is_temporary_chat:true}),{code:"TEMPORARY_OR_UNKNOWN"});
  assert.throws(()=>save({...payload,is_temporary_chat:undefined}),{code:"TEMPORARY_OR_UNKNOWN"});
  assert.throws(()=>save({...payload,context_scopes:["PRIVATE"]}),{code:"INELIGIBLE_CHAT"});
  assert.throws(()=>save({...payload,page_info:{}}),{code:"PARTIAL_HISTORY"});
  assert.throws(()=>save({...payload,mapping:{...payload.mapping,a:{...payload.mapping.a,parent:"missing"}}}),{code:"BROKEN_CHILD"});
  assert.throws(()=>save({...payload,mapping:{...payload.mapping,a:{...payload.mapping.a,isOptimistic:true}}}),{code:"STREAMING_OR_UNKNOWN"});
  assert.equal(autoTargets(store,identity).length,0);
  assert.equal(save(payload).changed,true);
  const entry=store.viewerSnapshotEntry(identity,m.hash("chat"));
  assert.equal(entry.snapshot.captureSource,"native-cache-initial");
  assert.equal(entry.snapshot.streamStatus,undefined);
  assert.ok(entry.snapshot.payload.mapping.old);
  assert.match(m.renderMarkdown(entry.snapshot,entry.canonicalSha256),/Первичный снимок из штатного кеша/);
  assert.throws(()=>save({...payload,title:"Не перезаписывать"}),{code:"STALE_SNAPSHOT"});
  assert.equal(store.viewerSnapshotEntry(identity,m.hash("chat")).canonicalSha256,entry.canonicalSha256);
});
test("новая беседа без архива: маршрут и draft с новым server ID, затем автодополнение",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"native-auto-create-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const store=new ArchiveStore({root:path.join(root,"archive")}),calls=[];
  let user="user",route="/c/chat",recent=[],draftId=null,regular=true,hidden=false,noRemember=false,origin=null,state="idle",raw=snapshot().payload;
  let head="a",mapping=snapshot().payload.mapping;
  const selectors=Object.fromEntries(["account","user","serverId","projectId","status","loaded","current","mapping","query","recent","regular","hidden","noRemember","origin","title"].map(x=>[x,x]));
  const get=(k,id)=>({account:"account",user,serverId:id==="draft"?draftId:id,projectId:id==="next"?"g-p-project":null,
    status:state,loaded:["chat","next","temp","partial"].includes(id),current:head,mapping,recent,regular,hidden,noRemember,origin,title:"Название"})[k];
  const watches=new Set(),scope={get,query:{getData:()=>raw},watch(fn){watches.add(fn);fn({get});return()=>watches.delete(fn);}};
  const fire=()=>{for(const fn of [...watches])fn({get});};
  let routeChanged,seq=0;const timers=new Map();
  const bridge={async autoTargets(who){return {ok:true,targets:autoTargets(store,who)};},
    async autoBaseline(sel){try{return {ok:true,...autoBaseline(store,sel,sel)};}catch(e){return {ok:false,code:e.code};}},
    async autoAppend(sel,json){calls.push([sel.conversationId,JSON.parse(json).digest]);try{return {ok:true,...saveNative({store,identity:sel,selection:sel,request:JSON.parse(json),guard(){}})};}catch(e){return {ok:false,code:e.code};}}};
  const observer=startNativeArchiveObserver({scope,selectors,bridge,pathname:()=>route,routeSubscribe:fn=>{routeChanged=fn;return()=>{routeChanged=null;};},
    schedule:fn=>{timers.set(++seq,fn);return seq;},cancel:id=>timers.delete(id),repeat:()=>1,clearRepeat(){}});
  async function flush(){for(let i=0;i<30;i++){const f=[...timers.values()];timers.clear();for(const fn of f)fn();await new Promise(r=>setImmediate(r));if(!timers.size)return;}assert.fail("Не завершилась локальная очередь");}
  const entry=id=>store.viewerSnapshotEntry(identity,m.hash(id));
  try{
    await flush();assert.equal(entry("chat").snapshot.captureSource,"native-cache-initial");
    assert.equal(calls.length,1);fire();await flush();assert.equal(calls.length,1);
    // Новое поколение в проекте еще не имеет сырого GET и server ID.
    route="/";recent=["draft"];raw=null;state="streaming";routeChanged();await flush();
    assert.equal(calls.length,1);
    draftId="next";fire();await flush();assert.equal(calls.length,1);
    state="idle";fire();await flush();
    assert.equal(entry("next").snapshot.projectId,"g-p-project");
    assert.equal(entry("next").snapshot.captureSource,"native-cache-initial");
    // Повторная генерация добавляет узлы, но не создает архив заново.
    mapping={...mapping,a:{...mapping.a,children:["u2"]},u2:node("u2","a",["a2"],"user","Команда"),
      a2:node("a2","u2",[],"assistant","Ответ нового поколения")};head="a2";fire();await flush();
    assert.equal(entry("next").snapshot.payload.current_node,"a2");
    assert.equal(entry("next").snapshot.captureSource,"native-cache-append");
    assert.equal(calls.filter(x=>x[0]==="next"&&x[1]===null).length,1);
    // Открытие временного, скрытого и усеченного чата не создает архив.
    recent=[];route="/c/temp";regular=false;routeChanged();await flush();assert.throws(()=>entry("temp"),{code:"CHAT_NOT_FOUND"});
    regular=true;hidden=true;fire();await flush();assert.throws(()=>entry("temp"),{code:"CHAT_NOT_FOUND"});
    hidden=false;noRemember=true;fire();await flush();assert.throws(()=>entry("temp"),{code:"CHAT_NOT_FOUND"});
    noRemember=false;origin="tpp";fire();await flush();assert.throws(()=>entry("temp"),{code:"CHAT_NOT_FOUND"});
    origin=null;route="/c/partial";raw={conversation_id:"partial",page_info:{}};routeChanged();await flush();assert.throws(()=>entry("partial"),{code:"CHAT_NOT_FOUND"});
    user="other";route="/";recent=[];fire();await flush();assert.equal(autoTargets(store,{...identity,userId:"other"}).length,0);
  }finally{observer.close();}
  assert.equal(watches.size,0);assert.equal(routeChanged,null);
});
