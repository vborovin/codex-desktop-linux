"use strict";
const fs=require("node:fs"),path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const hash=v=>createHash("sha256").update(v).digest("hex"),copy=v=>structuredClone(v);
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const fail=code=>{throw Object.assign(new Error(code),{code});};
const MAX_SEGMENT=1024*1024,MAX_BUDGET=256*1024*1024,MIN_BUDGET=4096;
const empty=()=>({segments:0,head:null});
function syncDir(dir){const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function readFile(file){
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_SEGMENT)fail("INVALID_ARCHIVE");
    const b=Buffer.alloc(st.size+1);let n=0;
    while(n<b.length){const size=fs.readSync(fd,b,n,b.length-n,null);if(!size)break;n+=size;}
    if(n!==st.size)fail("INVALID_ARCHIVE");
    try{return {value:JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,n))),bytes:n};}
    catch{fail("INVALID_ARCHIVE");}
  }finally{fs.closeSync(fd);}
}
// Один владелец, уже удерживающий блокировку соответствующего снимка.
// Сегмент фиксируется раньше удаления из снимка. Checkpoint защищает от потери хвоста.
function openArchive({parent,owner,kind,maxBytes,valid,keyOf=r=>r.id}){
  if(!["jobs","runs"].includes(kind)||!Number.isSafeInteger(maxBytes)||maxBytes<MIN_BUDGET||maxBytes>MAX_BUDGET)
    fail("INVALID_RETENTION");
  const dir=path.join(parent,kind+"-archive");
  try{fs.mkdirSync(dir,{mode:0o700});syncDir(parent);}catch(e){if(e.code!=="EEXIST")throw e;}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("INVALID_ARCHIVE");
  const records=[],ids=new Map(),keys=new Map(),slots=new Map(),heads=[null],ends=[0];let bytes=0,broken=false;
  const filename=n=>String(n).padStart(12,"0")+".json";
  function usable(){if(broken)fail("ARCHIVE_UNAVAILABLE");}
  function checkRecord(r,seenIds,seenKeys){
    if(!valid(r)||seenIds.has(r.id)||seenKeys.has(keyOf(r))||ids.has(r.id)||keys.has(keyOf(r)))fail("INVALID_ARCHIVE");
    seenIds.add(r.id);seenKeys.add(keyOf(r));
  }
  function accept(batch,head,size){
    for(const r of batch){records.push(r);ids.set(r.id,r);keys.set(keyOf(r),r);
      if(kind==="runs"&&typeof r.slot==="number"){const k=JSON.stringify([r.workflowId,r.digest]);slots.set(k,Math.max(slots.get(k)??0,r.slot));}
    }
    heads.push(head);ends.push(records.length);bytes+=size;
  }
  const names=fs.readdirSync(dir).sort();
  for(let i=0;i<names.length;i++){
    if(names[i]!==filename(i+1))fail("INVALID_ARCHIVE");
    const {value:x,bytes:size}=readFile(path.join(dir,names[i]));
    if(!exact(x,["version","owner","kind","index","previous","records","digest"])||x.version!==1||x.owner!==owner||
        x.kind!==kind||x.index!==i+1||x.previous!==heads.at(-1)||!Array.isArray(x.records)||!x.records.length||
        x.records.length>1024||x.digest!==hash(JSON.stringify([owner,kind,x.index,x.previous,x.records])))fail("INVALID_ARCHIVE");
    const a=new Set(),b=new Set();for(const r of x.records)checkRecord(r,a,b);
    accept(x.records,x.digest,size);
    if(bytes>maxBytes)fail("ARCHIVE_FULL");
  }
  function checkpoint(){usable();return {segments:heads.length-1,head:heads.at(-1)};}
  function verify(point,liveRecords){
    usable();const p=point??empty();
    if(!exact(p,["segments","head"])||!Number.isSafeInteger(p.segments)||p.segments<0||p.segments>=heads.length||
        heads[p.segments]!==p.head)fail("INVALID_ARCHIVE");
    // Незаписанный checkpoint допустим только для точных копий еще живых записей.
    const live=new Map(liveRecords.map(r=>[r.id,r]));
    for(let i=ends[p.segments];i<records.length;i++){
      const r=records[i];if(JSON.stringify(live.get(r.id))!==JSON.stringify(r))fail("INVALID_ARCHIVE");
    }
    for(const r of liveRecords){
      const old=ids.get(r.id),other=keys.get(keyOf(r));
      if((old&&JSON.stringify(old)!==JSON.stringify(r))||(other&&other.id!==r.id))fail("INVALID_ARCHIVE");
    }
  }
  function append(batch){
    usable();const fresh=[],a=new Set(),b=new Set();
    if(!Array.isArray(batch)||batch.length>1024)fail("INVALID_ARCHIVE");
    for(const r of batch){
      const old=ids.get(r.id);
      if(old){if(JSON.stringify(old)!==JSON.stringify(r))fail("INVALID_ARCHIVE");continue;}
      checkRecord(r,a,b);fresh.push(copy(r));
    }
    if(!fresh.length)return checkpoint();
    const index=heads.length,previous=heads.at(-1),digest=hash(JSON.stringify([owner,kind,index,previous,fresh]));
    const text=JSON.stringify({version:1,owner,kind,index,previous,records:fresh,digest}),size=Buffer.byteLength(text);
    if(size>MAX_SEGMENT||bytes+size>maxBytes)fail("ARCHIVE_FULL");
    const target=path.join(dir,filename(index)),tmp=path.join(dir,".pending-"+randomUUID());
    let fd,created=false;
    try{
      if(fs.existsSync(target))fail("INVALID_ARCHIVE");
      fd=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      fs.renameSync(tmp,target);syncDir(dir);accept(fresh,digest,size);
    }catch{broken=true;fail("ARCHIVE_UNAVAILABLE");}
    finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
    return checkpoint();
  }
  return Object.freeze({checkpoint,verify,append,
    byId(id){usable();return copy(ids.get(id)??null);},
    byKey(key){usable();return copy(keys.get(key)??null);},
    page(offset,limit){usable();const items=copy(records.slice(offset,offset+limit));return {items,total:records.length,
      nextOffset:offset+items.length<records.length?offset+items.length:null};},
    stats(){usable();return {records:records.length,bytes,maxBytes};},
    maxSlot(workflowId,digest){usable();return slots.get(JSON.stringify([workflowId,digest]))??0;}
  });
}
module.exports={openArchive,MIN_BUDGET,MAX_BUDGET};
