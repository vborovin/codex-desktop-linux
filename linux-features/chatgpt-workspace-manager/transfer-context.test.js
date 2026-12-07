"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {extractTransfer}=require("./transfer-context.js");
const fence="\x60\x60\x60";
const wsp="Полный предыдущий отчет\n\n"+fence+"work-status-v1\n"+JSON.stringify({wsp:1,status:"continue",summary:"Готово",next:"Дальше",progress:40})+"\n"+fence;
const node=(id,role,text,extra={})=>({id,message:{id,author:{role},content:{content_type:"text",parts:[text]},...extra}});
test("перенос: предыдущий полный WSP, последняя команда и видимый обрывок без скрытых реплик",()=>{
  const branch=[node("u1","user","Предыдущая команда"),node("a1","assistant",wsp,{status:"finished_successfully",end_turn:true}),
    node("u2","user","Давай дальше"),node("hidden","assistant","Скрытая запись",{channel:"analysis"}),
    node("tool","tool","Инструментальный ответ"),node("a2","assistant","Начал исправление...",{status:"in_progress",end_turn:false})];
  const r=extractTransfer(branch,{source:"native_cache"});
  assert.equal(r.previous.text,wsp);assert.equal(r.command.text,"Давай дальше");assert.equal(r.fragment.text,"Пользователь (последняя команда):\nДавай дальше\n\nАссистент:\nНачал исправление...");
  assert.equal(r.commandInFragment,true);
  assert.equal(r.truncated,false);assert.doesNotMatch(JSON.stringify(r),/Скрытая запись|Инструментальный ответ/);
  const completed=extractTransfer(branch.slice(0,2),{source:"archive"});
  assert.equal(completed.previous.text,wsp);assert.equal(completed.fragment.text,null);
  assert.equal(extractTransfer(branch.slice(2),{source:"native_cache",completeBranch:false}).previous,null);
});
test("перенос: большой текст явно сокращается, дублирующий ID отклоняется",()=>{
  const command=node("u","user","a".repeat(65000)+"Конец"),fragment=node("a","assistant","Фрагмент",{status:"in_progress"});
  const r=extractTransfer([command,fragment],{source:"native_cache"});
  assert.equal(r.truncated,true);assert.match(r.command.text,/превышен лимит переноса/);assert.match(r.command.text,/Конец$/);
  assert.equal(extractTransfer([command,fragment,fragment],{source:"native_cache"}),null);
});

test("перенос VFX: новая команда после оборванного рабочего цикла не скрывает промежуточные ответы",()=>{
  const branch=[node("u1","user","Давай"),node("a1","assistant",wsp,{status:"finished_successfully",end_turn:true}),
    node("u2","user","Давай"),
    node("a2","assistant","Продолжу с FrameOffset.",{status:"finished_successfully",end_turn:false}),
    node("tool","tool","Служебное выполнение"),
    node("a3","assistant","Первые два Ring прошли 12/12 проверок.",{status:"finished_successfully",end_turn:false}),
    node("a4","assistant","Offline lowering: 33 Ring из 11 PSystem. Два уже проверены.",{status:"in_progress",end_turn:false}),
    node("u3","user","Продолжай")];
  for(const source of ["native_cache","archive"]){
    const r=extractTransfer(branch,{source});
    assert.equal(r.previous.text,wsp);assert.equal(r.command.text,"Продолжай");
    assert.equal(r.commandInFragment,true);
    assert.equal(r.fragment.text,["Пользователь:\nДавай","Ассистент:\nПродолжу с FrameOffset.",
      "Ассистент:\nПервые два Ring прошли 12/12 проверок.",
      "Ассистент:\nOffline lowering: 33 Ring из 11 PSystem. Два уже проверены.",
      "Пользователь (последняя команда):\nПродолжай"].join("\n\n"));
    assert.doesNotMatch(r.fragment.text,/Служебное выполнение/);
  }
});
