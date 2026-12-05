"use strict";
const fs=require("node:fs"),path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const MAX_EVENTS=512,MAX_SOURCES=32,MAX_NAMES=32,MAX_BYTES=512*1024;
const KEY=/^[A-Za-z0-9_-]{1,128}$/,NAME=/^[a-z][a-z0-9_.-]{0,63}$/;
const key=v=>typeof v==="string"&&KEY.test(v),name=v=>typeof v==="string"&&NAME.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash("sha256").update(v).digest("hex"),copy=v=>structuredClone(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};
function privateDir(dir,create=false){
  if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("UNSAFE_EVENT_STORE");
}
function validInput(e){return exact(e,["sourceSeq","name","tag"])&&num(e.sourceSeq)&&e.sourceSeq>0&&name(e.name)&&(e.tag===null||key(e.tag));}
function validate(d){
  if(!exact(d,["head","sources","events"])||!num(d.head)||!Array.isArray(d.sources)||d.sources.length>MAX_SOURCES||
      !Array.isArray(d.events)||d.events.length!==Math.min(d.head,MAX_EVENTS))fail("INVALID_EVENT_STORE");
  const sources=new Map(),seen=new Map();let total=0;
  for(const s of d.sources){if(!exact(s,["id","last"])||!key(s.id)||!num(s.last)||s.last<1||sources.has(s.id))fail("INVALID_EVENT_STORE");sources.set(s.id,s.last);total+=s.last;}
  if(total!==d.head)fail("INVALID_EVENT_STORE");
  let seq=d.head-d.events.length;
  for(const e of d.events){
    if(!exact(e,["seq","source","sourceSeq","name","tag","at"])||e.seq!==++seq||!sources.has(e.source)||!num(e.at)||
        !validInput({sourceSeq:e.sourceSeq,name:e.name,tag:e.tag})||e.sourceSeq>sources.get(e.source)||
        (seen.has(e.source)&&e.sourceSeq!==seen.get(e.source)+1))fail("INVALID_EVENT_STORE");
    seen.set(e.source,e.sourceSeq);
  }
  for(const [id,last] of seen)if(sources.get(id)!==last)fail("INVALID_EVENT_STORE");
  return d;
}
function load(file,owner){
  let fd;try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}catch(e){if(e.code==="ENOENT")return {head:0,sources:[],events:[]};throw e;}
  try{
    const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_BYTES)fail("UNSAFE_EVENT_STORE");
    const b=Buffer.alloc(MAX_BYTES+1);let n=0;while(n<b.length){const size=fs.readSync(fd,b,n,b.length-n,null);if(!size)break;n+=size;}
    let x;try{if(n>MAX_BYTES)throw Error();x=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,n)));}catch{fail("INVALID_EVENT_STORE");}
    if(!exact(x,["version","owner","data","digest"])||x.version!==1||x.owner!==owner||x.digest!==hash(JSON.stringify(x.data)))fail("INVALID_EVENT_STORE");
    return validate(x.data);
  }finally{fs.closeSync(fd);}
}
function save(dir,file,owner,data){
  validate(data);const text=JSON.stringify({version:1,owner,data,digest:hash(JSON.stringify(data))});
  if(Buffer.byteLength(text)>MAX_BYTES)fail("EVENT_STORE_FULL");
  const tmp=path.join(dir,".event-"+randomUUID());let fd,created=false;
  try{fd=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,file);const d=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}
// Источники и разрешенные имена задает доверенный владелец, не отправитель события.
function openEventBus({root,principal,sources,guard,clock=Date.now}={}){
  if(process.platform!=="linux"||typeof root!=="string"||!path.isAbsolute(root)||!key(principal?.accountId)||!key(principal?.userId)||
      typeof guard!=="function"||!Array.isArray(sources)||sources.length>MAX_SOURCES)fail("INVALID_EVENT_CONFIG");
  const allowed=new Map();for(const s of sources){
    if(!exact(s,["id","names"])||!key(s.id)||allowed.has(s.id)||!Array.isArray(s.names)||!s.names.length||s.names.length>MAX_NAMES||
       s.names.some(n=>!name(n))||new Set(s.names).size!==s.names.length)fail("INVALID_EVENT_CONFIG");
    allowed.set(s.id,new Set(s.names));
  }
  const owner=hash(JSON.stringify([principal.accountId,principal.userId]));
  guard();privateDir(root);const dir=path.join(root,owner);privateDir(dir,true);
  const file=path.join(dir,"events.json"),lock=path.join(dir,".events.lock");let fd;
  try{fd=fs.openSync(lock,"wx",0o600);}catch(e){if(e.code==="EEXIST")fail("EVENT_STORE_BUSY");throw e;}
  let data,closed=false,poisoned=false;
  function usable(){if(closed||poisoned)fail("EVENT_STORE_UNAVAILABLE");guard();}
  function commit(next){usable();try{save(dir,file,owner,next);data=next;}catch{poisoned=true;fail("EVENT_STORE_UNAVAILABLE");}}
  try{data=load(file,owner);commit(data);}catch(e){fs.closeSync(fd);fs.unlinkSync(lock);throw e;}
  function publisher(source){
    usable();if(!allowed.has(source))fail("PERMISSION_DENIED");
    return Object.freeze({publish(input){
      usable();if(!validInput(input))fail("INVALID_EVENT");if(!allowed.get(source).has(input.name))fail("PERMISSION_DENIED");
      const previous=data.sources.find(s=>s.id===source),last=previous?.last??0;
      if(input.sourceSeq<=last){const old=data.events.find(e=>e.source===source&&e.sourceSeq===input.sourceSeq);
        if(!old)fail("EVENT_EXPIRED");if(old.name!==input.name||old.tag!==input.tag)fail("EVENT_CONFLICT");return copy(old);}
      if(input.sourceSeq!==last+1)fail("SOURCE_GAP");if(data.head===Number.MAX_SAFE_INTEGER||(!previous&&data.sources.length>=MAX_SOURCES))fail("EVENT_STORE_FULL");
      const at=clock();if(!num(at))fail("INVALID_CLOCK");const next=copy(data);
      const item=next.sources.find(s=>s.id===source);if(item)item.last=input.sourceSeq;else next.sources.push({id:source,last:input.sourceSeq});
      const event={seq:++next.head,source,sourceSeq:input.sourceSeq,name:input.name,tag:input.tag,at};next.events.push(event);
      if(next.events.length>MAX_EVENTS)next.events.shift();commit(next);return copy(event);
    }});
  }
  function read(after=0,limit=64){
    usable();if(!num(after)||after>data.head||!num(limit)||limit<1||limit>64)fail("INVALID_CURSOR");
    const floor=data.head-data.events.length,gap=after<floor;
    const events=gap?[]:copy(data.events.filter(e=>e.seq>after).slice(0,limit));const cursor=events.at(-1)?.seq??after;
    return {cursor,head:data.head,oldest:floor+1,gap,hasMore:cursor<data.head,events};
  }
  function sourceStatus(source){usable();if(!allowed.has(source))fail("PERMISSION_DENIED");return {last:data.sources.find(s=>s.id===source)?.last??0};}
  // Чистая проекция для Scheduler v1 / исходного контекста v2. Нет скрытого продвижения курсора.
  function schedulerBatch(after,limit=64){const page=read(after,limit);if(page.gap)fail("EVENT_GAP");return {...page,events:page.events.map(({seq,name,tag})=>({seq,name,tag}))};}
  function close(){if(closed)return;closed=true;fs.closeSync(fd);fs.unlinkSync(lock);}
  return Object.freeze({ownerKey:owner,publisher,sourceStatus,read,schedulerBatch,close});
}
module.exports={openEventBus,MAX_EVENTS,MAX_SOURCES};
