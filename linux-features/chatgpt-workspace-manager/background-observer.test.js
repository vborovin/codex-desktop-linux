"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {startBackgroundObserver}=require("./background-observer.js");
const {createNativeObserver}=require("./native-observer.js");
const {createDashboardController}=require("./dashboard-controller.js");
const model=require("./workspace-model.js");
test("фон без диспетчера: сохранение финального WSP, закрытия, дедупликация и смена principal",async()=>{
  const identity={accountId:"a",userId:"u"},owner=model.ownerKey(identity),ref=model.chatKey(owner,"chat");
  let s=model.apply(model.initial(owner),owner,[{type:"register",conversationId:"chat",projectId:null,title:"Чат",folderId:null}],0);
  s=model.apply(s,owner,[{type:"thread_create",id:"flow",title:"CORE",folderId:null,conversationRef:ref,conversationRevision:0}],1);
  const workspace={page:p=>model.page(s,p),detail:(k,id)=>model.detail(s,k,id),
    transact:({revision,commands})=>{s=model.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const controller=createDashboardController({workspace,guard(){}});
  let user="u",state="streaming",error=null,head="a";
  const fence="\x60\x60\x60",wsp=fence+"work-status-v1\n"+JSON.stringify({wsp:1,status:"waiting",summary:"Ожидаем",next:"Проверь почту",progress:95})+"\n"+fence;
  const mapping={u:{id:"u",parent:null,children:["a"],message:{id:"u",author:{role:"user"}}},
    a:{id:"a",parent:"u",children:[],message:{id:"a",author:{role:"assistant"},status:"finished_successfully",end_turn:true,content:{content_type:"text",parts:[wsp]}}}};
  const selectors=Object.fromEntries(["account","user","serverId","projectId","status","loaded","unread","current","mapping","error"].map(x=>[x,x]));
  const get=(k,id)=>({account:"a",user,serverId:id,projectId:null,status:state,loaded:true,unread:true,current:head,mapping,error})[k];
  const watches=new Set(),scope={get,watch(fn){watches.add(fn);fn({get});return()=>watches.delete(fn);}};
  const fire=()=>{for(const fn of [...watches])fn({get});};
  const nativeCache=createNativeObserver({scope,selectors});
  const calls=[],timers=new Map();let seq=0,token=0,revoked;
  const bridge={async backgroundOpen(){calls.push(["open",user]);return {ok:true,token:String(++token)};},
    async invoke(_t,action,params){calls.push([action,params]);return user==="u"?controller.invoke(action,params):{ok:true,result:{targets:[]}};},
    async close(t){calls.push(["close",t]);},onRevoked(fn){revoked=fn;return()=>{revoked=null;};}};
  const bg=startBackgroundObserver({scope,selectors,nativeCache,bridge,schedule:fn=>{timers.set(++seq,fn);return seq;},cancel:id=>timers.delete(id)});
  async function flush(){for(let i=0;i<20;i++){const f=[...timers.values()];timers.clear();for(const fn of f)fn();await new Promise(r=>setImmediate(r));if(!timers.size)return;}assert.fail("Не завершилась локальная очередь");}
  try{
    await flush();assert.equal(nativeCache.snapshot().rows.flow.transport,"generating");assert.equal(s.revision,2);
    state="idle";fire();await flush();
    assert.equal(s.chats[0].nativeObservation.answer.record.status,"waiting");const revision=s.revision;
    fire();await flush();assert.equal(s.revision,revision);
    state="error";error={message:"Вы достигли максимальной длины этого обсуждения, но можете продолжить обсуждение, начав новый чат."};
    fire();await flush();assert.equal(s.chats[0].closure.reason,"context_exhausted");
    assert.ok(!calls.some(c=>["liveStep","livePoll","send"].includes(c[0])));
    user="other";fire();await flush();assert.deepEqual(nativeCache.snapshot().rows,{});
    assert.ok(calls.some(c=>c[0]==="close"));assert.ok(calls.some(c=>c[0]==="open"&&c[1]==="other"));
  }finally{bg.close();nativeCache.close();}
  assert.equal(watches.size,0);
});
