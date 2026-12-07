"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeCalendar,isCalendarSlot,nextCalendarSlot,calendarDue}=require("./calendar.js");
const {compileWorkflow}=require("./workflow-model.js");
const ts=s=>Date.parse(s);
const rule=(cron,timeZone="UTC",misfire="coalesce")=>({type:"calendar",cron,timeZone,misfire});
test("недельный cron: списки, диапазоны, шаги, воскресенье и стабильный digest",()=>{
  const a=rule("*/15 9-10 * * 1-5,7");
  assert.deepEqual(normalizeCalendar(a),rule("0,15,30,45 9,10 * * 0,1,2,3,4,5"));
  const def=trigger=>JSON.stringify({version:2,id:"wf",trigger,variables:[],steps:[{id:"s",type:"stop"}]});
  assert.equal(compileWorkflow(def(a)).digest,compileWorkflow(def(normalizeCalendar(a))).digest);
  assert.equal(nextCalendarSlot(a,ts("2026-12-04T10:45:00Z")),ts("2026-12-06T09:00:00Z"));
  assert.equal(nextCalendarSlot(a,ts("2026-12-06T09:00:00Z")),ts("2026-12-06T09:15:00Z"));
  assert.equal(isCalendarSlot(ts("2026-12-06T09:00:01Z")),false);
});
test("невалидные расписания и зоны отклоняются при компиляции",()=>{
  for(const cron of ["* * * *","* * 1 * *","* * * 12 *","60 9 * * *","0 24 * * *","0 9 * * 8",
    "*/0 9 * * *","0 10-9 * * *","0 9 * * MON","0 9 * * 1,","0 9 * * 1/2","0 9 * * 1\n"]){
    assert.throws(()=>normalizeCalendar(rule(cron)),{code:"INVALID_WORKFLOW"});
  }
  for(const zone of ["","Mars/Olympus","+02:00",null])assert.throws(()=>normalizeCalendar(rule("0 9 * * *",zone)),{code:"INVALID_WORKFLOW"});
  assert.throws(()=>normalizeCalendar(rule("0 9 * * *","UTC","all")),{code:"INVALID_WORKFLOW"});
  assert.throws(()=>normalizeCalendar({...rule("0 9 * * *"),extra:true}),{code:"INVALID_WORKFLOW"});
});
test("часовой пояс влияет на UTC-слот и переход через местную полночь",()=>{
  const t=rule("0 0 * * 1","Asia/Kathmandu");
  assert.equal(nextCalendarSlot(t,ts("2026-12-06T00:00:00Z")),ts("2026-12-06T18:15:00Z"));
  assert.equal(nextCalendarSlot(rule("0 9 * * *","Europe/Tallinn"),ts("2026-12-05T12:00:00Z")),ts("2026-12-06T07:00:00Z"));
  assert.equal(nextCalendarSlot(rule("0 9 * * *","Europe/Tallinn"),ts("2026-06-05T12:00:00Z")),ts("2026-06-06T06:00:00Z"));
});
test("DST: отсутствующий час пропускается, повторный час дает два UTC-слота",()=>{
  const t=rule("30 2 * * 0","Europe/Berlin");
  assert.equal(nextCalendarSlot(t,ts("2026-03-29T00:00:00Z")),ts("2026-04-05T00:30:00Z"));
  const first=nextCalendarSlot(t,ts("2026-10-25T00:00:00Z"));
  const second=nextCalendarSlot(t,first);
  assert.equal(first,ts("2026-10-25T00:30:00Z"));assert.equal(second,ts("2026-10-25T01:30:00Z"));
  assert.equal(nextCalendarSlot(t,second),ts("2026-11-01T01:30:00Z"));
});
test("misfire skip допускает текущую минуту, coalesce берет последний слот после долгого простоя",()=>{
  const start=ts("2026-01-01T09:00:00Z"),now=ts("2026-12-06T09:00:59Z"),next=ts("2026-12-07T09:00:00Z");
  const skip=rule("0 9 * * *","UTC","skip"),coalesce=rule("0 9 * * *");
  assert.deepEqual(calendarDue(skip,start,now),{slot:ts("2026-12-06T09:00:00Z"),nextAt:next});
  assert.deepEqual(calendarDue(skip,start,now+1000),{slot:null,nextAt:next});
  assert.deepEqual(calendarDue(coalesce,start,now+1000),{slot:ts("2026-12-06T09:00:00Z"),nextAt:next});
  assert.deepEqual(calendarDue(coalesce,next,now),{slot:null,nextAt:next});
});
test("поиск ограничен допустимыми датами и не зацикливается",()=>{
  assert.throws(()=>nextCalendarSlot(rule("* * * * *"),-1),{code:"INVALID_CLOCK"});
  assert.throws(()=>nextCalendarSlot(rule("* * * * *"),Date.UTC(9999,11,31,23,59)),{code:"CALENDAR_SEARCH_LIMIT"});
});
