"use strict";
const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
const m=require("../chatgpt-local-history/archive-model.js");
const model=require("./workspace-model.js");
const {acquireStoreLock}=require("./store-lock.js");
const fail=m.fail,copy=v=>JSON.parse(JSON.stringify(v)),uid=()=>process.getuid();
function dirCheck(dir,create=false){
  let created=false;
  if(create)try{fs.mkdirSync(dir,{mode:0o700});created=true;}catch(e){if(e.code!=="EEXIST")throw e;}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.uid!==uid()||(st.mode&0o777)!==0o700||fs.realpathSync(dir)!==dir)fail("UNSAFE_DIRECTORY");
  return created;
}
function syncDir(dir){const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function fileCheck(st){if(!st.isFile()||st.uid!==uid()||(st.mode&0o777)!==0o600||st.nlink!==1||st.size>model.LIMITS.bytes+1024)fail("UNSAFE_FILE");}
function read(file,owner){
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==="ENOENT")return null;throw e;}
  try{
    const st=fs.fstatSync(fd);fileCheck(st);const b=Buffer.alloc(st.size+1);let n=0;
    while(n<b.length){const count=fs.readSync(fd,b,n,b.length-n,null);if(!count)break;n+=count;}
    if(n!==st.size)fail("INVALID_INDEX");
    let x;try{x=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(b.subarray(0,n)));}catch{fail("INVALID_INDEX");}
    if(!m.record(x)||Object.keys(x).length!==4||x.version!==1||x.owner!==owner||
      x.digest!==m.hash(JSON.stringify(x.data)))fail("INVALID_INDEX");
    model.validate(x.data,owner);if(Buffer.byteLength(JSON.stringify(x.data))>model.LIMITS.bytes)fail("INDEX_LIMIT");return x.data;
  }finally{fs.closeSync(fd);}
}
function openWorkspace({root,identity,guard}={}){
  if(typeof guard!=="function"||typeof root!=="string"||!path.isAbsolute(root)||path.resolve(root)!==root||
    fs.realpathSync(path.dirname(root))!==path.dirname(root))fail("INVALID_WORKSPACE");
  guard();const owner=model.ownerKey(identity);dirCheck(root,true);syncDir(path.dirname(root));
  const dir=path.join(root,owner),newAccount=dirCheck(dir,true);syncDir(root);
  const lock=path.join(dir,".writer.lock"),file=path.join(dir,"workspace.json");
  // Фоновый worker держит блокировку весь сеанс. Ядро освобождает ее
  // при аварийном завершении процесса; старый пустой lock не удаляем.
  let release;try{release=acquireStoreLock(lock,fail,"WORKSPACE_BUSY","WORKSPACE_UNAVAILABLE");}
  catch(e){if(e.code==="LEGACY_STORE_LOCK")fail("WORKSPACE_BUSY");throw e;}
  let data,closed=false,poisoned=false,revoked=false;
  function check(){if(closed||revoked)fail("SESSION_CHANGED");if(poisoned)fail("WORKSPACE_UNAVAILABLE");try{guard();}catch{revoked=true;fail("SESSION_CHANGED");}}
  function commit(next){
    const raw=JSON.stringify(next),text=JSON.stringify({version:1,owner,data:next,digest:m.hash(raw)});
    if(Buffer.byteLength(raw)>model.LIMITS.bytes)fail("INDEX_LIMIT");
    const tmp=path.join(dir,".pending-"+randomUUID());let out,created=false;
    try{
      check();out=fs.openSync(tmp,"wx",0o600);created=true;fs.writeFileSync(out,text);fs.fsyncSync(out);fs.closeSync(out);out=undefined;
      check();fs.renameSync(tmp,file);created=false;syncDir(dir);data=next;
    }catch(e){poisoned=true;throw e;}
    finally{if(out!==undefined)fs.closeSync(out);if(created)fs.unlinkSync(tmp);}
  }
  function close(){if(closed)return;closed=true;release();}
  try{
    check();data=read(file,owner);
    if(data===null){
      // Не создавать пустой индекс поверх следов незавершенной публикации.
      if(!newAccount||fs.readdirSync(dir).some(n=>n!==".writer.lock"))fail("INVALID_INDEX");
      commit(model.initial(owner));
    }else if(fs.readdirSync(dir).some(n=>![".writer.lock","workspace.json"].includes(n)))fail("INVALID_INDEX");
    check();
  }catch(e){close();throw e;}
  return Object.freeze({
    ownerKey:owner,
    transact({revision,commands}){check();const next=model.apply(data,owner,commands,revision);check();if(next!==data)commit(next);check();return {revision:data.revision};},
    page(request){check();const p=model.page(data,request);check();return copy(p);},
    detail(kind,id){check();const v=model.detail(data,kind,id);check();return v;},
    autoView(id){check();const v=model.autoView(data,id);check();return v;},
    eventOutbox(){check();const v=model.eventOutbox(data);check();return v;},
    inspectEvent(event){check();const v=model.inspectEvent(data,event);check();return v;},
    continuationView(id){check();const v=model.continuationView(data,id);check();return v;},
    pendingTransfers(){check();const v=model.pendingTransfers(data);check();return v;},
    continuationTarget(id,conversationId){check();const v=model.continuationTarget(data,id,conversationId);check();return v;},
    capsuleDetail(threadId,id){check();const v=model.capsuleDetail(data,threadId,id);check();return v;},
    settings(scope,id){check();const v=model.settings(data,scope,id);check();return v;},
    archiveContexts(rows){check();const items=model.archiveContexts(data,rows);check();return {revision:data.revision,items};},
    archiveDigests(ids){check();if(!Array.isArray(ids)||ids.length>model.LIMITS.chats||ids.some(x=>typeof x!=="string"||!x.trim()||x.length>1024))fail("INVALID_PAGE");
      const wanted=new Set(ids),items=data.chats.filter(c=>wanted.has(c.conversationId)).map(c=>({
        conversationId:c.conversationId,canonicalSha256:c.projection?.archive?.canonicalSha256??null,
        observed:c.projection?.freshness==="observed"}));check();return {revision:data.revision,items};},
    metadata(){check();const result={revision:data.revision,counts:{chats:data.chats.length,threads:data.threads.length,folders:data.folders.length,projects:data.projects.length}};check();return result;},
    // Доверенный worker, не напрямую renderer. Папки и проекты ограничены квотой.
    organization(){check();const projects=new Set(data.chats.map(c=>c.cloudProjectId).filter(x=>x!==null));
      const ids=[...projects].sort(),v=copy({revision:data.revision,folders:data.folders,projects:data.projects,
        observedProjects:ids.slice(0,2000),projectLimit:ids.length>2000,statuses:model.statusOptions(data)});check();return v;},
    close
  });
}
module.exports={openWorkspace};
