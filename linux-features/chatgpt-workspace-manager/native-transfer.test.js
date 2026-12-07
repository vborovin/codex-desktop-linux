"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {findNativeTransfer}=require("./native-transfer.js");
const {startBackgroundObserver}=require("./background-observer.js");
const {createNativeObserver}=require("./native-observer.js");
const {createDashboardController}=require("./dashboard-controller.js");
const model=require("./workspace-model.js");
const projectId="g-p-project",transfer={id:"handoff",threadId:"flow",sourceId:"old",projectId};
const marker="Идентификатор переноса рабочего потока: handoff";
function fixture(){
  const selectors=Object.fromEntries(["account","user","serverId","projectId","loaded","mapping","current","query","status","unread","error"].map(k=>[k,k]));
  let route="/g/"+projectId+"/c/new",draft="new",project=projectId,loaded=true,head="u",user="u",state="idle";
  let metadata={conversation_id:"new",gizmo_id:projectId},mapping={root:{id:"root",parent:null,children:["u"],message:null},
    u:{id:"u",parent:"root",children:[],message:{id:"u",author:{role:"user"},status:"finished_successfully",content:{content_type:"text",parts:["Перенос\n\n"+marker]}}}};
  const get=(k,id)=>({account:"a",user,serverId:id==="draft"?draft:id,projectId:project,loaded,mapping,current:head,status:state,unread:false,error:null})[k];
  const watches=new Set(),scope={get,query:{getData:()=>metadata},watch(fn){watches.add(fn);fn({get});return()=>watches.delete(fn);}};
  return {scope,selectors,mapping,get,pathname:()=>route,fire:()=>{for(const fn of [...watches])fn({get});},
    find:draftId=>findNativeTransfer({scope,selectors,transfer,draftId,pathname:route}),
    setRoute:v=>route=v,setDraft:v=>draft=v,setProject:v=>project=v,setLoaded:v=>loaded=v,setHead:v=>head=v,
    setMetadata:v=>metadata=v,setUser:v=>user=v,setState:v=>state=v};
}
test("свежий draft и восстановление по маршруту: только первая подтвержденная реплика с маркером и правильный проект",()=>{
  const f=fixture(),expected={id:"handoff",threadId:"flow",conversationId:"new",projectId,firstMessageId:"u"};
  assert.deepEqual(f.find(),expected);
  f.setRoute("/");assert.deepEqual(f.find("draft"),expected);assert.equal(f.find(),null);
  f.setDraft(null);assert.equal(f.find("draft"),null);f.setDraft("new");
  f.setLoaded(false);assert.equal(f.find("draft"),null);f.setLoaded(true);
  f.mapping.u.isOptimistic=true;assert.equal(f.find("draft"),null);delete f.mapping.u.isOptimistic;
  f.setProject("g-p-other");assert.equal(f.find("draft"),null);f.setProject(projectId);
  f.setMetadata({conversation_id:"new",gizmo_id:projectId,is_temporary_chat:true});assert.equal(f.find("draft"),null);
  f.setMetadata({conversation_id:"new",gizmo_id:projectId,owner:{user_id:"other"}});assert.equal(f.find("draft"),null);
  f.setMetadata({conversation_id:"new",gizmo_id:projectId});
  f.mapping.u.message.content.parts=["Не тот текст"];assert.equal(f.find("draft"),null);
  f.mapping.u.children=["later"];f.mapping.later={id:"later",parent:"u",children:[],message:{id:"later",author:{role:"user"},content:{content_type:"text",parts:[marker]}}};
  f.setHead("later");assert.equal(f.find("draft"),null);
  f.mapping.u.message.content.parts=[marker];f.mapping.root.parent="missing";assert.equal(f.find("draft"),null);
  f.mapping.root.parent=null;assert.deepEqual(f.find("draft"),expected);
});
test("фон после перезапуска: связывает новый чат по намерению из индекса и не вызывает сеть",async()=>{
  const owner=model.ownerKey({accountId:"a",userId:"u"}),ref=model.chatKey(owner,"old");
  let s=model.apply(model.initial(owner),owner,[{type:"register",conversationId:"old",projectId,title:"Старый",folderId:null}],0);
  s=model.apply(s,owner,[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:ref,conversationRevision:0}],1);
  s=model.apply(s,owner,[{type:"native_transfer_prepare",id:"handoff",threadId:"flow",conversationRef:ref,
    sourceUrl:"https://chatgpt.com/g/"+projectId+"/c/old",at:"2026-12-07T04:00:00Z"}],2);
  const workspace={page:p=>model.page(s,p),detail:(k,id)=>model.detail(s,k,id),pendingTransfers:()=>model.pendingTransfers(s),
    transact:({revision,commands})=>{s=model.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const controller=createDashboardController({workspace,guard(){}});
  const f=fixture(),cache=createNativeObserver({scope:f.scope,selectors:f.selectors}),calls=[],timers=new Map();let seq=0;
  f.setState("streaming");
  const bridge={backgroundOpen:async()=>({ok:true,token:"background"}),invoke:async(_t,action,params)=>{calls.push(action);return controller.invoke(action,params);},close:async()=>{},onRevoked:()=>()=>{}};
  const bg=startBackgroundObserver({scope:f.scope,selectors:f.selectors,nativeCache:cache,bridge,findTransfer:findNativeTransfer,pathname:f.pathname,
    schedule:fn=>{timers.set(++seq,fn);return seq;},cancel:id=>timers.delete(id)});
  async function step(){const fns=[...timers.values()];timers.clear();for(const fn of fns)fn();await new Promise(r=>setImmediate(r));}
  try{
    for(let i=0;i<8;i++)await step();
    assert.equal(s.threads[0].activeConversationRef,model.chatKey(owner,"new"));
    assert.deepEqual(model.pendingTransfers(s),[]);
    assert.equal(s.threads.length,1);assert.equal(s.threads[0].generations.length,2);
    assert.equal(calls.filter(x=>x==="nativeTransferLink").length,1);
    assert.ok(!calls.some(x=>["liveStep","livePoll","send"].includes(x)));
    assert.equal(cache.snapshot().rows.flow.transport,"generating");
  }finally{bg.close();cache.close();}
});
