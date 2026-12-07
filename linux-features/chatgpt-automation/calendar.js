"use strict";

const MINUTE=60000,DAY=1440*MINUTE,SEARCH_MINUTES=16*1440;
const MAX_TIME=Date.UTC(9999,11,31,23,59);
const WEEKDAYS=Object.freeze({Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6});
const fail=code=>{throw Object.assign(new Error(code),{code});};
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const validTime=v=>Number.isSafeInteger(v)&&v>=0&&v<=MAX_TIME;
const isCalendarSlot=v=>validTime(v)&&v%MINUTE===0;
function parseField(text,max,week=false){
  const values=new Set();
  for(const item of text.split(",")){
    const m=/^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(item);
    if(!m)fail("INVALID_WORKFLOW");
    const range=m[1],step=m[2]===undefined?1:Number(m[2]);
    if(step<1||step>max+1)fail("INVALID_WORKFLOW");
    let start=0,end=max;
    if(range!=="*"){
      const parts=range.split("-").map(Number);start=parts[0];end=parts[1]??start;
      if(parts.length===1&&m[2]!==undefined)fail("INVALID_WORKFLOW");
    }
    if(start<0||end>max||start>end)fail("INVALID_WORKFLOW");
    for(let n=start;n<=end;n+=step)values.add(week&&n===7?0:n);
  }
  if(!values.size)fail("INVALID_WORKFLOW");
  return values;
}
function fieldText(set,count){return set.size===count?"*":[...set].sort((a,b)=>a-b).join(",");}
function parseCron(cron){
  if(typeof cron!=="string"||cron.length>256||/[\r\n]/.test(cron))fail("INVALID_WORKFLOW");
  const parts=cron.trim().split(/[ \t]+/);
  if(parts.length!==5||parts[2]!=="*"||parts[3]!=="*")fail("INVALID_WORKFLOW");
  return {minutes:parseField(parts[0],59),hours:parseField(parts[1],23),days:parseField(parts[4],7,true)};
}
function formatter(zone){
  if(typeof zone!=="string"||!/^[A-Za-z][A-Za-z0-9_+/-]{0,127}$/.test(zone))fail("INVALID_WORKFLOW");
  try{return new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn",{
    timeZone:zone,weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"
  });}catch{fail("INVALID_WORKFLOW");}
}
function normalizeCalendar(trigger){
  if(!exact(trigger,["type","cron","timeZone","misfire"])||trigger.type!=="calendar"||
      !["skip","coalesce"].includes(trigger.misfire))fail("INVALID_WORKFLOW");
  const {minutes,hours,days}=parseCron(trigger.cron);formatter(trigger.timeZone);
  return {type:"calendar",cron:[fieldText(minutes,60),fieldText(hours,24),"*","*",fieldText(days,7)].join(" "),
    timeZone:trigger.timeZone,misfire:trigger.misfire};
}
function matcher(trigger){
  const t=normalizeCalendar(trigger),{minutes,hours,days}=parseCron(t.cron),fmt=formatter(t.timeZone);
  return slot=>{
    if(!isCalendarSlot(slot))return false;
    const parts=fmt.formatToParts(new Date(slot));let weekday,hour,minute;
    for(const p of parts){
      if(p.type==="weekday")weekday=WEEKDAYS[p.value];
      else if(p.type==="hour")hour=Number(p.value);
      else if(p.type==="minute")minute=Number(p.value);
    }
    return days.has(weekday)&&hours.has(hour)&&minutes.has(minute);
  };
}
function nextWith(match,after){
  if(!validTime(after))fail("INVALID_CLOCK");
  const first=(Math.floor(after/MINUTE)+1)*MINUTE;
  for(let i=0;i<SEARCH_MINUTES;i++){
    const slot=first+i*MINUTE;if(!isCalendarSlot(slot))break;
    if(match(slot))return slot;
  }
  fail("CALENDAR_SEARCH_LIMIT");
}
// Слоты всегда UTC. Пропущенный местный час не имеет слота, повторный час имеет два.
function nextCalendarSlot(trigger,after){return nextWith(matcher(trigger),after);}
function calendarDue(trigger,nextAt,now){
  if(!isCalendarSlot(nextAt)||!validTime(now))fail("INVALID_CLOCK");
  if(nextAt>now)return {slot:null,nextAt};
  const match=matcher(trigger),minute=Math.floor(now/MINUTE)*MINUTE;
  const next=nextWith(match,now);
  if(trigger.misfire==="skip")return {slot:minute>=nextAt&&match(minute)?minute:null,nextAt:next};
  // Только последний подходящий слот, без накопления очереди после долгого простоя.
  const floor=Math.max(nextAt,minute-(SEARCH_MINUTES-1)*MINUTE);
  for(let slot=minute;slot>=floor;slot-=MINUTE)if(match(slot))return {slot,nextAt:next};
  if(floor>nextAt)fail("CALENDAR_SEARCH_LIMIT");
  return {slot:null,nextAt:next};
}
module.exports={normalizeCalendar,isCalendarSlot,nextCalendarSlot,calendarDue,MINUTE,MAX_TIME};
