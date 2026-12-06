"use strict";

const fs=require("node:fs"),path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const {spawnSync}=require("node:child_process");
const MAX_FILE=1024*1024,MAX_MAILBOX=256*1024,MAX_MESSAGES=1024,MAX_STATE=16*1024;
const KEY=/^[A-Za-z0-9_-]{1,128}$/,HEX=/^[0-9a-f]{64}$/;
const NAMES=Object.freeze({file:"file.changed",git:"git.head.changed",mailbox:"mailbox.changed"});
const key=v=>typeof v==="string"&&KEY.test(v);
const digest=v=>typeof v==="string"&&HEX.test(v);
const num=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(v,ks)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash("sha256").update(v).digest("hex");
const copy=v=>structuredClone(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};
function canonical(p){
  return typeof p==="string"&&p.length<=4096&&path.isAbsolute(p)&&path.normalize(p)===p&&!p.includes("\0");
}
function privateDir(dir,create=false){
  if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=="EEXIST")throw e;}}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("UNSAFE_SOURCE_STORE");
}
function normalizeConfig(c){
  if(!exact(c,["id","type","path","tag"])||!key(c.id)||!Object.hasOwn(NAMES,c.type)||!canonical(c.path)||
      !(c.tag===null||key(c.tag))||(c.type==="mailbox"&&!key(c.tag)))fail("INVALID_SOURCE_CONFIG");
  return {id:c.id,type:c.type,path:c.path,tag:c.tag};
}
function sourceRegistration(config){const c=normalizeConfig(config);return {id:c.id,names:[NAMES[c.type]]};}
function sameStat(a,b){
  return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
}
function stableFile(file,max,missing=false){
  if(fs.realpathSync(path.dirname(file))!==path.dirname(file))fail("UNSAFE_SOURCE_PATH");
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==="ENOENT"&&missing)return null;if(e.code==="ELOOP")fail("UNSAFE_SOURCE_PATH");throw e;}
  try{
    const before=fs.fstatSync(fd,{bigint:true});
    if(!before.isFile()||before.size>BigInt(max))fail(before.isFile()?"SOURCE_TOO_LARGE":"UNSAFE_SOURCE_PATH");
    if(fs.realpathSync(file)!==file)fail("UNSAFE_SOURCE_PATH");
    const bytes=Buffer.alloc(max+1);let n=0;
    while(n<bytes.length){const size=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!size)break;n+=size;}
    if(n>max)fail("SOURCE_TOO_LARGE");
    const after=fs.fstatSync(fd,{bigint:true}),named=fs.lstatSync(file,{bigint:true});
    if(!sameStat(before,after)||!sameStat(after,named)||BigInt(n)!==after.size||!named.isFile()||
        fs.realpathSync(file)!==file)fail("SOURCE_CHANGED_DURING_READ");
    return bytes.subarray(0,n);
  }finally{fs.closeSync(fd);}
}
function json(bytes,code){
  try{return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}catch{fail(code);}
}
function mailboxFingerprint(c){
  // Это новый нормализованный контракт адаптера, а не схема внутреннего SDD Mailbox.
  const x=json(stableFile(c.path,MAX_MAILBOX),"INVALID_MAILBOX_SNAPSHOT");
  if(!exact(x,["version","recipient","messages"])||x.version!==1||x.recipient!==c.tag||
      !Array.isArray(x.messages)||x.messages.length>MAX_MESSAGES)fail("INVALID_MAILBOX_SNAPSHOT");
  const ids=new Set(),messages=[];
  for(const m of x.messages){
    if(!exact(m,["id","revision"])||!key(m.id)||!key(m.revision)||ids.has(m.id))fail("INVALID_MAILBOX_SNAPSHOT");
    ids.add(m.id);messages.push({id:m.id,revision:m.revision});
  }
  messages.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  return hash(JSON.stringify(["mailbox",messages]));
}
function gitFingerprint(c){
  if(fs.realpathSync(c.path)!==c.path||!fs.lstatSync(c.path).isDirectory())fail("UNSAFE_SOURCE_PATH");
  // Только фиксированный read-only вызов Git, без shell и наследования GIT_* окружения.
  const options={encoding:"utf8",timeout:3000,maxBuffer:16384,stdio:["ignore","pipe","pipe"],
    env:{PATH:"/usr/bin:/bin",LC_ALL:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",
      GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0",GIT_NO_REPLACE_OBJECTS:"1"}};
  const git=args=>{
    const r=spawnSync("/usr/bin/git",["--no-optional-locks","-C",c.path,"rev-parse",...args],options);
    if(r.error||r.status!==0||typeof r.stdout!=="string")fail("GIT_SOURCE_UNAVAILABLE");
    return r.stdout.replace(/\r?\n$/,"");
  };
  if(git(["--show-toplevel"])!==c.path)fail("INVALID_GIT_ROOT");
  const oid=git(["--verify","HEAD"]);
  if(!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))fail("INVALID_GIT_HEAD");
  return hash(JSON.stringify(["git",oid]));
}
function fingerprint(c){
  if(c.type==="git")return gitFingerprint(c);
  if(c.type==="mailbox")return mailboxFingerprint(c);
  const bytes=stableFile(c.path,MAX_FILE,true);
  return hash(JSON.stringify(bytes===null?["missing"]:["file",hash(bytes)]));
}
function validate(d){
  if(!exact(d,["last","baseline","pending"])||!num(d.last)||(d.baseline!==null&&!digest(d.baseline))||
      (d.baseline===null&&(d.last!==0||d.pending!==null)))fail("INVALID_SOURCE_STORE");
  if(d.pending!==null&&(!exact(d.pending,["seq","fingerprint"])||d.last===Number.MAX_SAFE_INTEGER||
      d.pending.seq!==d.last+1||!digest(d.pending.fingerprint)||d.pending.fingerprint===d.baseline))fail("INVALID_SOURCE_STORE");
  return d;
}
function read(file,owner,configHash){
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==="ENOENT")return {last:0,baseline:null,pending:null};throw e;}
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>MAX_STATE)fail("UNSAFE_SOURCE_STORE");
    const b=Buffer.alloc(MAX_STATE+1);let n=0;
    while(n<b.length){const size=fs.readSync(fd,b,n,b.length-n,null);if(!size)break;n+=size;}
    if(n>MAX_STATE)fail("INVALID_SOURCE_STORE");
    const x=json(b.subarray(0,n),"INVALID_SOURCE_STORE");
    if(!exact(x,["version","owner","config","data","digest"])||x.version!==1||x.owner!==owner||
        x.digest!==hash(JSON.stringify([x.config,x.data])))fail("INVALID_SOURCE_STORE");
    if(x.config!==configHash)fail("SOURCE_CONFIG_CHANGED");
    return validate(x.data);
  }finally{fs.closeSync(fd);}
}
function write(dir,file,owner,configHash,data){
  validate(data);
  const text=JSON.stringify({version:1,owner,config:configHash,data,digest:hash(JSON.stringify([configHash,data]))});
  const tmp=path.join(dir,".source-"+randomUUID());let fd,created=false;
  try{
    fd=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,file);const d=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
  }finally{if(fd!==undefined)fs.closeSync(fd);if(created)fs.rmSync(tmp,{force:true});}
}
// Один постоянный производитель на source ID. Внешних RPC, таймеров и команд записи нет.
function openEventSource({root,principal,config,bus,guard}={}){
  if(process.platform!=="linux"||!canonical(root)||!key(principal?.accountId)||!key(principal?.userId)||
      typeof guard!=="function"||typeof bus?.publisher!=="function"||typeof bus?.sourceStatus!=="function")fail("INVALID_SOURCE_CONFIG");
  const c=normalizeConfig(config),configHash=hash(JSON.stringify(c));
  const owner=hash(JSON.stringify([principal.accountId,principal.userId]));
  if(bus.ownerKey!==owner)fail("ACCOUNT_MISMATCH");
  guard();privateDir(root);const account=path.join(root,owner);privateDir(account,true);
  const dir=path.join(account,"sources");privateDir(dir,true);
  const stem=hash(c.id),file=path.join(dir,stem+".json"),lock=path.join(dir,stem+".lock");
  const publisher=bus.publisher(c.id);let fd;
  try{fd=fs.openSync(lock,"wx",0o600);}catch(e){if(e.code==="EEXIST")fail("SOURCE_BUSY");throw e;}
  let data,closed=false,poisoned=false,busy=false;
  function usable(){if(closed||poisoned)fail("SOURCE_UNAVAILABLE");guard();}
  function busLast(){usable();const last=bus.sourceStatus(c.id)?.last;if(!num(last))fail("SOURCE_SEQUENCE_MISMATCH");return last;}
  function checkSequence(){
    const last=busLast();
    if(last!==data.last&&last!==data.pending?.seq)fail("SOURCE_SEQUENCE_MISMATCH");
  }
  function commit(next){
    usable();try{write(dir,file,owner,configHash,next);data=next;}catch{poisoned=true;fail("SOURCE_UNAVAILABLE");}
  }
  try{data=read(file,owner,configHash);checkSequence();commit(data);}
  catch(e){fs.closeSync(fd);fs.unlinkSync(lock);throw e;}
  function status(){usable();return {id:c.id,type:c.type,last:data.last,initialized:data.baseline!==null,pending:data.pending!==null};}
  function flush(){
    const p=data.pending;
    if(!p)return null;
    checkSequence();usable();
    // Повторяем ровно тот же номер, даже если исходный файл уже изменился.
    const e=publisher.publish({sourceSeq:p.seq,name:NAMES[c.type],tag:c.tag});
    if(e?.source!==c.id||e.sourceSeq!==p.seq||e.name!==NAMES[c.type]||e.tag!==c.tag||!num(e.seq)||e.seq<1||
        busLast()!==p.seq)fail("SOURCE_RECEIPT_MISMATCH");
    commit({last:p.seq,baseline:p.fingerprint,pending:null});return copy(e);
  }
  function poll(){
    usable();if(busy)fail("SOURCE_BUSY");busy=true;
    try{
      checkSequence();
      if(data.pending)return {state:"published",event:flush()};
      const next=fingerprint(c);usable();
      if(data.baseline===null){commit({last:0,baseline:next,pending:null});return {state:"baseline",event:null};}
      if(next===data.baseline)return {state:"unchanged",event:null};
      if(data.last===Number.MAX_SAFE_INTEGER)fail("SOURCE_SEQUENCE_MISMATCH");
      commit({...data,pending:{seq:data.last+1,fingerprint:next}});
      return {state:"published",event:flush()};
    }finally{busy=false;}
  }
  function close(){if(closed)return;if(busy)fail("SOURCE_BUSY");closed=true;fs.closeSync(fd);fs.unlinkSync(lock);}
  return Object.freeze({ownerKey:owner,poll,status,close});
}
module.exports={openEventSource,sourceRegistration,MAX_FILE,MAX_MAILBOX,MAX_MESSAGES};
