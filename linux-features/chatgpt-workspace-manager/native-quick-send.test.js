"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createNativeObserver}=require("./native-observer.js");
const {createNativeQuickSend}=require("./native-quick-send.js");
const F="\x60\x60\x60";
function fixture(submit){
  const target={id:"flow",kind:"thread",conversationId:"chat",conversationRef:"ref",projectId:"g-p-project",lifecycle:"open",visibility:"normal",availability:"available"};
  const selectors=Object.fromEntries(["account","user","serverId","projectId","status","loaded","unread","current","mapping","error","query","regular","temporary","steering","draftInfo","origin","hidden","noRemember"].map(x=>[x,x]));
  const state={account:"account",user:"user",serverId:"chat",projectId:target.projectId,status:"idle",loaded:true,unread:false,
    current:"a",error:null,regular:true,temporary:false,steering:null,draftInfo:null,origin:null,hidden:false,noRemember:false};
  const record={wsp:1,status:"continue",summary:"Готово",next:"Не использовать как команду",progress:95};
  const metadata={conversation_id:"chat",gizmo_id:target.projectId,is_temporary_chat:false,is_read_only:false};
  const content=()=>F+"work-status-v1\n"+JSON.stringify(record)+"\n"+F;
  const mapping={u:{id:"u",parent:null,children:["a"],message:{id:"u",author:{role:"user"}}},
    a:{id:"a",parent:"u",children:[],message:{id:"a",author:{role:"assistant"},status:"finished_successfully",end_turn:true,content:{content_type:"text",parts:[content()]}}}};
  const get=(k,id)=>k==="mapping"?mapping:state[k];let watch;
  const scope={get,query:{getData:()=>metadata},watch(fn){watch=fn;fn({get});return()=>{watch=null;};}};
  const cache=createNativeObserver({scope,selectors});cache.replaceTargets([target]);cache.setEnabled(true);
  const control=createNativeQuickSend({scope,nativeCache:cache,submit,makeId:()=>"own-user-id"}),fire=()=>watch?.({get}),current=()=>cache.snapshot().rows.flow?.answer;
  return {state,record,metadata,mapping,target,scope,cache,control,fire,current,content};
}
test("штатный follow-up: явное нажатие, точный чат и шаблон, без повторной отправки или изменения draft",async()=>{
  let dispatch,resolve,calls=0;
  const f=fixture(async(scope,opts)=>{
    assert.equal(scope,f.scope);calls++;
    assert.equal(opts.conversationId,"chat");assert.equal(opts.prompt,"Давай дальше");
    assert.equal(opts.userInitiated,true);assert.equal(opts.requireDispatchAcceptance,true);
    assert.equal(opts.isTemporaryChat,false);assert.equal(opts.isSubmissionCurrent(),true);
    assert.equal(opts.parentMessageId,"a");assert.equal(opts.userMessageId,"own-user-id");assert.equal(opts.allowUnsentRetry,undefined);
    dispatch=opts;return new Promise(r=>resolve=r);
  });
  const c=f.control.capture(f.target,f.current());assert.ok(c);
  const p=f.control.send(c,"Давай дальше",()=>true);
  assert.equal(f.control.capture(f.target,f.current()),null);
  await assert.rejects(f.control.send(c,"Давай дальше",()=>true),/ANSWER_CHANGED/);
  dispatch.onDispatchAccepted();resolve(true);assert.deepEqual(await p,{accepted:true});assert.equal(calls,1);
  // Новая реплика снимает ограничение прежнего ответа, не меняет шаблон.
  f.mapping.a2={...f.mapping.a,id:"a2",message:{...f.mapping.a.message,id:"a2"}};f.state.current="a2";f.fire();
  assert.ok(f.control.capture(f.target,f.current()));f.cache.close();
});
test("отправка запрещена при неизвестном состоянии, смене ветки, аккаунта, проекта или закрытии",async()=>{
  let calls=0;const f=fixture(async()=>{calls++;return true;});
  let c=f.control.capture(f.target,f.current());assert.ok(c);
  f.state.status="streaming";assert.equal(f.control.capture(f.target,c.answer),null);
  await assert.rejects(f.control.send(c,"Давай дальше",()=>true),/ANSWER_CHANGED/);
  f.state.status="idle";f.state.steering="task";assert.equal(f.control.capture(f.target,c.answer),null);f.state.steering=null;
  f.state.temporary=true;assert.equal(f.control.capture(f.target,c.answer),null);f.state.temporary=false;
  f.metadata.is_read_only=true;assert.equal(f.control.capture(f.target,c.answer),null);f.metadata.is_read_only=false;
  f.state.projectId="g-p-other";assert.equal(f.control.capture(f.target,c.answer),null);f.state.projectId=f.target.projectId;
  f.record.summary="Другой ответ";f.mapping.a.message.content.parts=[f.content()];
  await assert.rejects(f.control.send(c,"Давай дальше",()=>true),/ANSWER_CHANGED/);
  f.fire();c=f.control.capture(f.target,f.current());assert.ok(c);
  await assert.rejects(f.control.send(c,"Давай дальше",()=>false),/ANSWER_CHANGED/);
  f.state.user="other";await assert.rejects(f.control.send(c,"Давай дальше",()=>true),/ANSWER_CHANGED/);
  assert.equal(calls,0);f.cache.close();
});
test("неподтвержденная отправка не повторяется автоматически; guard проверяется самим native helper",async()=>{
  let calls=0;
  const f=fixture(async(_scope,opts)=>{calls++;f.state.current="unknown";assert.equal(opts.isSubmissionCurrent(),false);return false;});
  const c=f.control.capture(f.target,f.current());
  await assert.rejects(f.control.send(c,"Разрешаю сборку",()=>true),/SEND_NOT_ACCEPTED/);
  f.state.current="a";assert.equal(f.control.capture(f.target,f.current()),null);
  assert.equal(calls,1);f.cache.close();
});

test("native submit: проверка проходит после штатного добавления собственной команды до dispatch",async()=>{
  let calls=0;
  const f=fixture(async(_scope,opts)=>{
    calls++;
    assert.equal(opts.isSubmissionCurrent(),true);
    // В официальном клиенте eg(...) устанавливает currentNode в ID
    // добавленной команды и status=streaming, затем guard вызывается снова.
    const id=opts.userMessageId;
    f.mapping.a.children=[id];
    f.mapping[id]={id,parent:opts.parentMessageId,children:[],message:{id,author:{role:"user"},
      content:{content_type:"text",parts:[opts.prompt]}}};
    f.state.current=id;f.state.status="streaming";f.fire();
    assert.equal(opts.isSubmissionCurrent(),true);
    assert.equal(f.control.capture(f.target,{messageId:"a",record:f.record}),null);
    f.mapping[id].message.content.parts=["Чужая команда"];
    assert.equal(opts.isSubmissionCurrent(),false);
    f.mapping[id].message.content.parts=[opts.prompt];
    f.mapping[id].parent="u";assert.equal(opts.isSubmissionCurrent(),false);f.mapping[id].parent="a";
    f.state.user="other";assert.equal(opts.isSubmissionCurrent(),false);f.state.user="user";
    f.state.projectId="g-p-other";assert.equal(opts.isSubmissionCurrent(),false);f.state.projectId=f.target.projectId;
    f.state.current="u";assert.equal(opts.isSubmissionCurrent(),false);f.state.current=id;
    f.metadata.is_read_only=true;assert.equal(opts.isSubmissionCurrent(),false);f.metadata.is_read_only=false;
    assert.equal(opts.isSubmissionCurrent(),true);
    opts.onDispatchAccepted();return true;
  });
  const c=f.control.capture(f.target,f.current());
  assert.deepEqual(await f.control.send(c,"Собрал",()=>true),{accepted:true});
  assert.equal(calls,1);f.cache.close();
});
test("чужая optimistic реплика и откат своего turn не разрешают dispatch",async()=>{
  const f=fixture(async(_scope,opts)=>{
    const id=opts.userMessageId;
    f.mapping.a.children=["foreign"];
    f.mapping.foreign={id:"foreign",parent:"a",children:[],message:{id:"foreign",author:{role:"user"},content:{content_type:"text",parts:[opts.prompt]}}};
    f.state.status="streaming";f.state.current="foreign";
    assert.equal(opts.isSubmissionCurrent(),false);
    f.mapping.a.children=[id];f.mapping[id]={id,parent:"a",children:[],message:{id,author:{role:"user"},content:{content_type:"text",parts:[opts.prompt]}}};
    f.state.current=id;assert.equal(opts.isSubmissionCurrent(),true);
    delete f.mapping[id];f.mapping.a.children=[];f.state.current="a";f.state.status="idle";
    assert.equal(opts.isSubmissionCurrent(),false);return false;
  });
  const c=f.control.capture(f.target,f.current());
  await assert.rejects(f.control.send(c,"Собрал",()=>true),/SEND_NOT_ACCEPTED/);
  assert.equal(f.control.capture(f.target,f.current()),null);f.cache.close();
});
