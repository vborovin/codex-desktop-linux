"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createNativeObserver}=require("./native-observer.js");
const F="\x60\x60\x60";
const wsp=status=>"Отчет\n\n"+F+"work-status-v1\n"+JSON.stringify({wsp:1,status,summary:"Сводка",next:null,progress:null})+"\n"+F;
test("реактивный кеш: ранее открытый чат, генерация и финальный WSP без сети",()=>{
  const selectors=Object.fromEntries(["account","user","serverId","projectId","status","loaded","unread","current","mapping","error","query"].map(x=>[x,x]));
  let account="a",state="streaming",loaded=true,head="a",record=wsp("continue"),unread=false,error=null,metadata=null;
  const get=(s,id)=>{
    if(s==="account")return account;if(s==="user")return "u";
    assert.equal(id,"chat");
    switch(s){case"serverId":return "chat";case"projectId":return "g-p-example";case"status":return state;
      case"loaded":return loaded;case"unread":return unread;case"current":return head;case"error":return error;
      case"mapping":return {u:{id:"u",parent:null,children:["a"],message:{id:"u",author:{role:"user"}}},
        a:{id:"a",parent:"u",children:[],message:{id:"a",author:{role:"assistant"},status:"finished_successfully",end_turn:true,
          content:{content_type:"text",parts:[record]}}}};}
  };
  let watch=null,stops=0,notices=0;
  const scope={get,query:{getData:()=>metadata},watch(fn){watch=fn;fn({get});return()=>{watch=null;stops++;};}};
  const observer=createNativeObserver({scope,selectors,clock:()=>1000});
  const target={id:"flow",kind:"thread",conversationId:"chat",conversationRef:"ref",projectId:"g-p-example",lifecycle:"open",visibility:"normal",availability:"available"};
  observer.replaceTargets([target]);assert.equal(watch,null);
  const off=observer.subscribe(()=>notices++);
  observer.setEnabled(true);assert.equal(observer.snapshot().rows.flow.transport,"generating");
  assert.equal(observer.snapshot().rows.flow.answer,null);
  off(); // диспетчер закрыт, observer остается в sidebar
  const previous=notices;state="idle";unread=true;watch({get});
  assert.equal(observer.snapshot().rows.flow.answer.record.status,"continue");assert.equal(notices,previous);
  record=wsp("needs_review");watch({get});assert.equal(observer.snapshot().rows.flow.answer.record.status,"needs_review");
  state="error";error={message:"Something went wrong. Please try again"};watch({get});
  assert.equal(observer.snapshot().rows.flow.transport,"failed");
  error={message:"Вы достигли максимальной длины этого обсуждения, но можете продолжить обсуждение, начав новый чат."};watch({get});
  assert.equal(observer.snapshot().rows.flow.transport,"context_exhausted");
  assert.equal(observer.snapshot().rows.flow.answer,null);
  assert.equal(observer.snapshot().rows.flow.lastAnswer.record.status,"needs_review");
  const transfer=observer.captureTransfer("flow","ref");
  assert.equal(transfer.command.messageId,"u");assert.equal(transfer.previous.text,record);
  assert.equal(transfer.source,"native_cache");
  assert.equal(observer.captureTransfer("flow","other"),null);
  error={message:"You've reached the maximum length for this conversation, but you can keep talking by starting a new chat."};watch({get});
  assert.equal(observer.snapshot().rows.flow.transport,"context_exhausted");
  state="idle";error=null;
  loaded=false;watch({get});assert.equal(observer.snapshot().rows.flow.transport,"context_exhausted");
  // После исчезновения временной ошибки закрытие сохраняется до смены поколения.
  observer.setEnabled(false);observer.setEnabled(true);assert.equal(observer.snapshot().rows.flow,undefined);
  loaded=true;head="not-cached";watch({get});assert.equal(observer.snapshot().rows.flow.answer,null);
  head="a";watch({get});
  metadata={conversation_id:"chat",gizmo_id:"g-p-other",is_read_only:true};watch({get});assert.equal(observer.snapshot().rows.flow.transport,"idle");
  metadata={conversation_id:"chat",gizmo_id:"g-p-example",is_read_only:true};watch({get});assert.equal(observer.snapshot().rows.flow.transport,"read_only");
  account="other";watch({get});
  assert.equal(observer.snapshot().enabled,false);assert.deepEqual(observer.snapshot().rows,{});
  observer.close();assert.ok(stops>=1);
});
