"use strict";

const fs=require("node:fs"),path=require("node:path");
const {spawnSync}=require("node:child_process");
const {randomUUID}=require("node:crypto");

// Тот же протокол, что в chatgpt-automation. Фича workspace не требует ее установки.
const MARKER="community-flock-v1\n";

// Стабильный inode сохраняется после освобождения. Старый клиент по-прежнему
// видит EEXIST, а новый отличает старый пустой lock от нового протокола.
// flock на унаследованном дескрипторе удерживается открытым описанием файла,
// а не короткоживущим процессом flock.
function acquireStoreLock(file,fail,busy,unavailable){
  const flags=fs.constants.O_RDWR|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
  let fd;
  try{
    try{fd=fs.openSync(file,flags);}
    catch(e){
      if(e.code!=="ENOENT")throw e;
      // Полностью записанный marker публикуется без замены существующего inode.
      const tmp=path.join(path.dirname(file),".lock-init-"+randomUUID());
      let init,created=false;
      try{
        init=fs.openSync(tmp,"wx",0o600);created=true;
        fs.writeFileSync(init,MARKER);fs.fsyncSync(init);
        fs.closeSync(init);init=undefined;
        try{fs.linkSync(tmp,file);}catch(err){if(err.code!=="EEXIST")throw err;}
      }finally{if(init!==undefined)fs.closeSync(init);if(created)fs.unlinkSync(tmp);}
      fd=fs.openSync(file,flags);
    }
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600)fail(unavailable);
    if(st.size===0)fail("LEGACY_STORE_LOCK");
    if(st.size!==Buffer.byteLength(MARKER))fail(unavailable);
    const bytes=Buffer.alloc(Buffer.byteLength(MARKER));
    if(fs.readSync(fd,bytes,0,bytes.length,0)!==bytes.length||bytes.toString()!==MARKER)fail(unavailable);
    const result=spawnSync("flock",["--nonblock","--conflict-exit-code","75","3"],{
      stdio:["ignore","ignore","ignore",fd],timeout:5000,windowsHide:true
    });
    if(result.status===75)fail(busy);
    if(result.error||result.status!==0)fail(unavailable);
    const actual=fs.lstatSync(file);
    if(actual.dev!==st.dev||actual.ino!==st.ino||!actual.isFile())fail(unavailable);
    let closed=false;
    const held=fd;fd=undefined;
    return ()=>{if(!closed){closed=true;fs.closeSync(held);}};
  }finally{if(fd!==undefined)fs.closeSync(fd);}
}

module.exports={acquireStoreLock,MARKER};
