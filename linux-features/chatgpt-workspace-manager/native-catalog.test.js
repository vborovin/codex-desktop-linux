"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {discoverNativeChats}=require("./native-catalog.js");
const {startBackgroundObserver}=require("./background-observer.js");
const {createDashboardController}=require("./dashboard-controller.js");
const model=require("./workspace-model.js");
test("открытие и новый server ID: локальная регистрация без архива и без диспетчера",async()=>{
  const owner=model.ownerKey({accountId:"account",userId:"user"});
  let s=model.initial(owner),route="/c/opened",recent=["draft","temporary","hidden","forgotten","special","unloaded"],draft=null,user="user",title="Первое название";
  const selectors=Object.fromEntries(["account","user","recent","serverId","projectId","loaded","regular","hidden","noRemember","origin","query","title"].map(x=>[x,x]));
  const get=(k,id)=>({account:"account",user,recent,serverId:id==="draft"?draft:id,projectId:id==="new"?"g-p-project":null,
    loaded:typeof id==="string"&&id!=="unloaded",regular:id!=="temporary",hidden:id==="hidden",noRemember:id==="forgotten",
    origin:id==="special"?"tpp":null,title:id==="opened"?title:"Новое поколение"})[k];
  const watches=new Set(),scope={get,query:{getData:()=>null},watch(fn){watches.add(fn);fn({get});return()=>watches.delete(fn);}};
  const workspace={page:p=>model.page(s,p),metadata:()=>({revision:s.revision}),pendingTransfers:()=>[],
    transact:({revision,commands})=>{s=model.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const controller=createDashboardController({workspace,guard(){}});
  const calls=[],timers=new Map();let seq=0,routeChanged,archiveChanged,enabled=false;
  const nativeCache={snapshot:()=>({rows:{},enabled}),replaceTargets(){},setEnabled(v){enabled=v;},subscribe(){return()=>{};}};
  const bridge={backgroundOpen:async()=>({ok:true,token:"background"}),invoke:async(_t,a,p)=>{calls.push(a);return user==="user"?controller.invoke(a,p):{ok:true,result:{targets:[]}};},close:async()=>{},onRevoked:()=>()=>{},onArchiveChanged:fn=>{archiveChanged=fn;return()=>{archiveChanged=null;};}};
  const bg=startBackgroundObserver({scope,selectors,nativeCache,bridge,discoverChats:discoverNativeChats,pathname:()=>route,
    routeSubscribe:fn=>{routeChanged=fn;return()=>{routeChanged=null;};},schedule:fn=>{timers.set(++seq,fn);return seq;},cancel:id=>timers.delete(id)});
  async function flush(){for(let i=0;i<20;i++){const f=[...timers.values()];timers.clear();for(const fn of f)fn();await new Promise(r=>setImmediate(r));if(!timers.size)return;}assert.fail("Не завершилась локальная очередь");}
  const fire=()=>{for(const fn of [...watches])fn({get});};
  try{
    await flush();assert.deepEqual(s.chats.map(c=>c.conversationId),["opened"]);
    assert.equal(s.chats[0].projection,null);
    const revision=s.revision;fire();await flush();assert.equal(s.revision,revision);
    title="Уточненное название";fire();await flush();assert.equal(s.chats[0].title,title);
    draft="new";fire();await flush();assert.equal(s.chats[1].cloudProjectId,"g-p-project");
    route="/c/another";routeChanged();await flush();assert.equal(s.chats.length,3);
    archiveChanged("new");await flush();assert.equal(calls.filter(a=>a==="nativeArchiveChanged").length,1);
    assert.ok(!calls.some(a=>["syncArchive","liveStep","livePoll","send"].includes(a)));
    user="other";route="/";recent=[];fire();await flush();assert.equal(s.chats.length,3);
  }finally{bg.close();}
  assert.equal(watches.size,0);assert.equal(routeChanged,null);assert.equal(archiveChanged,null);
});

test("маршрут React Router и сырые метаданные подтверждают обычный проектный чат до инициализации нормализованных селекторов",()=>{
  const selectors=Object.fromEntries(["user","recent","serverId","projectId","loaded","regular","temporary","draftInfo","hidden","noRemember","origin","query","title"].map(x=>[x,x]));
  let meta={conversation_id:"chat",is_temporary_chat:false,gizmo_id:"g-p-project",title:"Чат из кеша"},temp=false,draft=null,regular=false,loaded=false;
  const get=(k,id)=>({user:"user",recent:[],serverId:id,projectId:null,loaded,regular,temporary:temp,draftInfo:draft,
    hidden:false,noRemember:false,origin:undefined,title:null})[k];
  const scope={get,query:{getData:()=>meta}};
  let reason;
  const scan=()=>discoverNativeChats({scope,selectors,pathname:"/g/g-p-project/c/chat",diagnose:v=>{reason=v;}});
  assert.deepEqual(scan(),[{conversationId:"chat",projectId:"g-p-project",title:"Чат из кеша"}]);
  assert.equal(reason,"DISCOVERED");
  temp=true;assert.deepEqual(scan(),[]);assert.equal(reason,"PRIVATE_OR_TEMPORARY");temp=false;
  meta={...meta,is_temporary_chat:true};assert.deepEqual(scan(),[]);
  meta={...meta,is_temporary_chat:undefined};assert.deepEqual(scan(),[]);assert.equal(reason,"CHAT_TYPE_UNKNOWN");
  draft={isTemporaryChat:false};assert.equal(scan().length,1);
  draft={isTemporaryChat:true};assert.deepEqual(scan(),[]);
  draft={isTemporaryChat:false};meta={...meta,gizmo_id:"g-p-other"};assert.deepEqual(scan(),[]);assert.equal(reason,"PROJECT_MISMATCH");
});
