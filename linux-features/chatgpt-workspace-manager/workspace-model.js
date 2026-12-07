"use strict";
const m=require("../chatgpt-local-history/archive-model.js");
const {ownerKey,TRANSPORT}=require("./conversation-state.js");
const {statusId,plainText}=require("./status-catalog.js");
const policy=require("./workspace-policy.js");
const continuation=require("./continuation.js");
const events=require("./workspace-events.js");
const auto=require("./auto-policy.js");
const LIMITS=Object.freeze({chats:10000,threads:1000,folders:2000,projects:2000,depth:16,bytes:32*1024*1024,batch:500,page:50});
const copy=v=>JSON.parse(JSON.stringify(v));
const fail=m.fail,rec=m.record,hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==="string"&&v.length>0&&v.length<=1024&&!!v.trim()&&!/[\x00-\x1f\x7f]/.test(v);
const projectId=v=>typeof v==="string"&&/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(v);
const local=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v)&&!["__proto__","constructor","prototype"].includes(v);
const rev=v=>Number.isSafeInteger(v)&&v>=0;
const time=v=>typeof v==="string"&&v.length<=64&&Number.isFinite(Date.parse(v));
const nullable=(v,f)=>v===null||f(v);
const exact=(v,ks)=>rec(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const vis=["normal","inactive","superseded","hidden"],life=["open","paused","completed"];
const freshness=["archive_only","observed","stale","unavailable"];
const kinds=["classified","missing","invalid","unsupported_version","unknown_status","unsupported_content"];
const reason=v=>typeof v==="string"&&/^[A-Z_]{1,80}$/.test(v);
const title=v=>typeof v==="string"&&v.length<=500&&!!v.trim();
const emptySemantic=()=>({kind:"unsupported_content",reason:"NO_CURRENT_ANSWER",status:"unclassified",parserVersion:1,summary:null,next:null,progress:null});
const chatKey=(owner,conversationId)=>m.hash(JSON.stringify([owner,conversationId]));
function initial(owner){if(!hex(owner))fail("INVALID_OWNER");return {owner,revision:0,folders:[],projects:[],chats:[],threads:[],policies:[],capsules:[]};}
function unique(list,key,limit){if(!Array.isArray(list)||list.length>limit)fail("INDEX_LIMIT");const map=new Map();for(const item of list){if(!rec(item)||map.has(item[key]))fail("INVALID_INDEX");map.set(item[key],item);}return map;}
function sem(s){
  if(!exact(s,["kind","reason","status","parserVersion","summary","next","progress"])||!kinds.includes(s.kind)||s.parserVersion!==1)fail("INVALID_PROJECTION");
  if(s.kind==="classified"){
    if(s.reason!==null||!statusId(s.status)||s.status==="unclassified"||!plainText(s.summary,240)||
       !nullable(s.next,v=>plainText(v,500,{nonempty:false}))||!nullable(s.progress,v=>Number.isInteger(v)&&v>=0&&v<=100))fail("INVALID_PROJECTION");
  }else if(s.status!=="unclassified"||!reason(s.reason)||s.summary!==null||s.next!==null||s.progress!==null)fail("INVALID_PROJECTION");
}
// Наблюдение штатного renderer хранится отдельно от доверенной проекции.
function nativeRecord(r){
  if(!exact(r,["wsp","status","summary","next","progress"])||r.wsp!==1||!statusId(r.status)||r.status==="unclassified"||
    !plainText(r.summary,240)||!nullable(r.next,v=>plainText(v,500,{nonempty:false}))||
    !nullable(r.progress,v=>Number.isInteger(v)&&v>=0&&v<=100))fail("INVALID_PROJECTION");
}
function nativeObservation(n){
  if(!exact(n,["transport","answer","at","lastWsp"])||!["idle","failed"].includes(n.transport)||!time(n.at))fail("INVALID_PROJECTION");
  if(n.lastWsp!==null)nativeRecord(n.lastWsp);
  if(n.answer!==null){
    if(n.transport!=="idle")fail("INVALID_PROJECTION");
    if(exact(n.answer,["messageId","record"])&&id(n.answer.messageId))nativeRecord(n.answer.record);
    else if(!rec(n.answer)||!exact(n.answer,["reason",...(Object.hasOwn(n.answer,"messageId")?["messageId"]:[])])||
      !reason(n.answer.reason)||Object.hasOwn(n.answer,"messageId")&&!id(n.answer.messageId))fail("INVALID_PROJECTION");
  }
}
function nativeMatchesProjection(n,p){
  const a=n?.answer,w=a?.record,s=p?.semantic;
  return n?.transport==="idle"&&!!w&&a.messageId===p?.answer?.messageId&&s?.kind==="classified"&&
    ["status","summary","next","progress"].every(k=>w[k]===s[k]);
}
function localKnown(c){
  const p=c.projection;
  return !!(c.closure||c.nativeObservation||p?.semantic.kind==="classified"||
    ["completed","failed","interrupted"].includes(p?.transport)||["COMPLETE","FAILURE"].includes(p?.archive?.streamStatus));
}
function projection(p,owner){
  if(!exact(p,["ownerKey","conversationId","projectId","title","branchHeadId","observedAt","freshness","transport","archive","answer","semantic","actionable"])||
    p.ownerKey!==owner||!id(p.conversationId)||!nullable(p.projectId,id)||!title(p.title)||!id(p.branchHeadId)||
    !time(p.observedAt)||!["archive_only","observed"].includes(p.freshness)||!TRANSPORT.includes(p.transport)||p.actionable!==false)fail("INVALID_PROJECTION");
  sem(p.semantic);
  if(p.archive!==null&&(!exact(p.archive,["key","canonicalSha256","streamStatus"])||p.archive.key!==m.hash(p.conversationId)||
     !hex(p.archive.canonicalSha256)||![null,"COMPLETE","FAILURE"].includes(p.archive.streamStatus)))fail("INVALID_PROJECTION");
  if(p.freshness==="archive_only"?(p.archive===null||p.transport!=="unknown"):p.archive!==null)fail("INVALID_PROJECTION");
  if(p.answer!==null){
    const a=p.answer;
    if(!exact(a,["messageId","userMessageId","textDigest","format","key"])||!id(a.messageId)||!id(a.userMessageId)||
      !hex(a.textDigest)||!["text_parts","fallback_markdown"].includes(a.format)||
      a.key!==m.hash(JSON.stringify([owner,p.conversationId,p.projectId,p.branchHeadId,a.userMessageId,a.messageId,a.textDigest])))fail("INVALID_PROJECTION");
  }
  if(p.semantic.kind==="classified"&&(!p.answer||p.archive?.streamStatus==="FAILURE"||
    p.freshness==="observed"&&p.transport!=="completed"))fail("INVALID_PROJECTION");
}
function validate(s,owner){
  if(!rec(s))fail("INVALID_INDEX");
  const {events:optionalEvents,automation:optionalAutomation,...core}=s;
  if(!(exact(core,["owner","revision","folders","projects","chats","threads"])||(exact(core,["owner","revision","folders","projects","chats","threads","policies"])||exact(core,["owner","revision","folders","projects","chats","threads","policies","capsules"])&&Array.isArray(s.capsules))&&Array.isArray(s.policies))||s.owner!==owner||!hex(owner)||!rev(s.revision))fail("INVALID_INDEX");
  const folders=unique(s.folders,"id",LIMITS.folders),projects=unique(s.projects,"cloudProjectId",LIMITS.projects),
    chats=unique(s.chats,"id",LIMITS.chats),threads=unique(s.threads,"id",LIMITS.threads);
  const folder=v=>v===null||folders.has(v);
  for(const f of folders.values()){
    if(!exact(f,["id","parentId","name","order","revision",...(Object.hasOwn(f,"projectId")?["projectId"]:[])])||!local(f.id)||!folder(f.parentId)||
      !plainText(f.name,120)||!rev(f.order)||!rev(f.revision))fail("INVALID_FOLDER");
    if(Object.hasOwn(f,"projectId")&&!projectId(f.projectId))fail("INVALID_FOLDER");
    if(f.parentId!==null&&(folders.get(f.parentId).projectId??null)!==(f.projectId??null))fail("PROJECT_MISMATCH");
    let depth=1,p=f.parentId;const seen=new Set([f.id]);
    while(p!==null){if(seen.has(p))fail("FOLDER_CYCLE");seen.add(p);if(++depth>LIMITS.depth)fail("FOLDER_DEPTH");p=folders.get(p)?.parentId;if(p===undefined)fail("INVALID_FOLDER");}
  }
  for(const p of projects.values())if(!exact(p,["cloudProjectId","folderId","title","revision"])||!id(p.cloudProjectId)||
    !folder(p.folderId)||folders.get(p.folderId)?.projectId||!title(p.title)||!rev(p.revision))fail("INVALID_PROJECT");
  const members=new Map();
  for(const t of threads.values()){
    if(!exact(t,["id","title","folderId","lifecycle","generations","activeConversationRef","revision",...(Object.hasOwn(t,"generationStart")?["generationStart"]:[])])||
      !local(t.id)||!plainText(t.title,120)||!folder(t.folderId)||!life.includes(t.lifecycle)||!rev(t.revision)||
      !Array.isArray(t.generations)||t.generations.length<1||t.generations.length>continuation.LIMITS.generations||t.activeConversationRef!==t.generations.at(-1))fail("INVALID_THREAD");
    if(t.generationStart!==undefined&&(!Number.isSafeInteger(t.generationStart)||t.generationStart<1||t.generationStart>1000000))fail("INVALID_THREAD");
    if(folders.get(t.folderId)?.projectId&&folders.get(t.folderId).projectId!==chats.get(t.activeConversationRef)?.cloudProjectId)fail("PROJECT_MISMATCH");
    for(const ref of t.generations){const c=chats.get(ref);if(!c||members.has(ref)||(ref!==t.activeConversationRef?c.visibility!=="superseded":c.visibility==="superseded"))fail("INVALID_THREAD");members.set(ref,t.id);}
  }
  for(const c of chats.values()){
    if(!exact(c,["id","conversationId","cloudProjectId","folderId","title","availability","projection","visibility","pinned","lastSeenAnswerKey","override","revision",...(Object.hasOwn(c,"closure")?["closure"]:[]),...(Object.hasOwn(c,"nativeObservation")?["nativeObservation"]:[]),...(Object.hasOwn(c,"nativeCatalogAt")?["nativeCatalogAt"]:[])])||
      !id(c.conversationId)||c.id!==chatKey(owner,c.conversationId)||!nullable(c.cloudProjectId,id)||!folder(c.folderId)||
      !title(c.title)||!["unknown","available","unavailable"].includes(c.availability)||!vis.includes(c.visibility)||typeof c.pinned!=="boolean"||
      !nullable(c.lastSeenAnswerKey,hex)||!rev(c.revision)||members.has(c.id)&&c.folderId!==null)fail("INVALID_CHAT");
    if(folders.get(c.folderId)?.projectId&&folders.get(c.folderId).projectId!==c.cloudProjectId)fail("PROJECT_MISMATCH");
    if(c.projection!==null){projection(c.projection,owner);if(c.projection.conversationId!==c.conversationId||
      c.projection.projectId!==c.cloudProjectId||c.projection.title!==c.title)fail("INVALID_CHAT");}
    if(c.nativeCatalogAt!==undefined&&!time(c.nativeCatalogAt))fail("INVALID_CHAT");
    if(c.nativeObservation!==undefined)nativeObservation(c.nativeObservation);
    if(c.closure!==undefined){
      if(!exact(c.closure,["reason","at",...(Object.hasOwn(c.closure??{},"lastWsp")?["lastWsp"]:[])])||!["context_exhausted","read_only"].includes(c.closure.reason)||!time(c.closure.at))fail("INVALID_CHAT");
      if(c.closure.lastWsp!==undefined){sem(c.closure.lastWsp);if(c.closure.lastWsp.kind!=="classified")fail("INVALID_CHAT");}
    }
    if(c.override!==null&&(!exact(c.override,["answerKey","status"])||!hex(c.override.answerKey)||
      c.override.answerKey!==c.projection?.answer?.key||(!statusId(c.override.status)||c.override.status==="unclassified")))fail("INVALID_OVERRIDE");
  }
  const ix={folders,projects,chats,threads,members};policy.validatePolicies(s,ix);continuation.validate(s,ix);events.validate(s,ix);auto.validate(s,ix);return ix;
}
function bump(x){if(x.revision===Number.MAX_SAFE_INTEGER)fail("REVISION_LIMIT");x.revision++;}
function apply(s,owner,commands,expectedRevision){
  if(expectedRevision!==s.revision)fail("REVISION_CONFLICT");
  if(!Array.isArray(commands)||!commands.length||commands.length>LIMITS.batch)fail("INVALID_BATCH");
  const d=copy(s),ix=validate(d,owner);d.policies??=[];d.capsules??=[];
  const get=(map,k,r)=>{const x=map.get(k);if(!x)fail("NOT_FOUND");if(x.revision!==r)fail("REVISION_CONFLICT");return x;};
  const add=(map,list,k,x,limit)=>{if(map.has(k))fail("ALREADY_EXISTS");if(list.length>=limit)fail("INDEX_LIMIT");map.set(k,x);list.push(x);};
  const expect=(c,keys)=>{if(!exact(c,["type",...keys]))fail("INVALID_COMMAND");};
  const parent=v=>{if(v!==null&&!ix.folders.has(v))fail("INVALID_FOLDER");};
  const placement=(v,p)=>{parent(v);const f=ix.folders.get(v);if(f?.projectId&&f.projectId!==p)fail("PROJECT_MISMATCH");};
  function ingestProjection(p){projection(p,owner);const k=chatKey(owner,p.conversationId),old=ix.chats.get(k);
        if(!old){add(ix.chats,d.chats,k,{id:k,conversationId:p.conversationId,cloudProjectId:p.projectId,folderId:null,title:p.title,
          availability:p.freshness==="observed"?"available":"unknown",projection:copy(p),visibility:"normal",pinned:false,lastSeenAnswerKey:null,override:null,revision:0},LIMITS.chats);return true;}
        const prior=old.projection;
        // Время записи архива не является временем живого turn.
        // Архив не вытесняет observed даже при более позднем capturedAt.
        if(prior&&(Date.parse(p.observedAt)<Date.parse(prior.observedAt)||
          p.freshness==="archive_only"&&prior.freshness==="observed"))return false;
        const availability=p.freshness==="observed"?"available":old.availability==="unavailable"?"unavailable":"unknown";
        if(prior&&JSON.stringify(prior)===JSON.stringify(p)&&old.availability===availability)return false;
        if(prior&&p.freshness===prior.freshness&&Date.parse(p.observedAt)===Date.parse(prior.observedAt)&&
          JSON.stringify(prior)!==JSON.stringify(p))fail("OBSERVATION_CONFLICT");
        if(old.nativeObservation&&(nativeMatchesProjection(old.nativeObservation,p)||p.freshness==="observed"&&Date.parse(p.observedAt)>=Date.parse(old.nativeObservation.at)||
          p.semantic.kind==="classified"&&Date.parse(p.observedAt)>Date.parse(old.nativeObservation.at)))delete old.nativeObservation;
        // При облачном переносе не применяем политику чужого подпроекта.
        const t=ix.threads.get(ix.members.get(old.id)),holder=t?.activeConversationRef===old.id?t:old;
        if(ix.folders.get(holder.folderId)?.projectId&&ix.folders.get(holder.folderId).projectId!==p.projectId){
          holder.folderId=null;if(holder!==old)bump(holder);
        }
        old.projection=copy(p);old.cloudProjectId=p.projectId;old.title=p.title;old.availability=availability;
        if(old.override?.answerKey!==p.answer?.key)old.override=null;bump(old);return true;
  }
  let changed=false;
  for(const c of commands){
    if(!rec(c))fail("INVALID_COMMAND");
    switch(c.type){
      case "ingest":
        expect(c,["projection"]);if(ingestProjection(c.projection))changed=true;break;
      case "native_observation":{
        expect(c,["id","revision","transport","answer","at"]);const x=get(ix.chats,c.id,c.revision);
        const prior=x.nativeObservation,answer=c.answer;
        const n={transport:c.transport,answer,at:c.at,lastWsp:answer?.record??prior?.lastWsp??null};
        nativeObservation(n);
        if(x.closure)break;
        // Тот же WSP/состояние не переписываем на каждом тике.
        if(prior&&JSON.stringify({...prior,at:null})===JSON.stringify({...n,at:null}))break;
        if(!prior&&nativeMatchesProjection(n,x.projection))break;
        x.nativeObservation=copy(n);bump(x);changed=true;break;
      }
      case "conversation_closed":{
        expect(c,["id","revision","reason","at"]);const x=get(ix.chats,c.id,c.revision);
        if(!["context_exhausted","read_only"].includes(c.reason)||!time(c.at))fail("INVALID_CHAT");
        // Закрытие относится к поколению и не сбрасывается импортом.
        if(!x.closure||x.closure.reason==="read_only"&&c.reason==="context_exhausted"){
          const lastWsp=x.projection?.semantic.kind==="classified"?x.projection.semantic:x.closure?.lastWsp;
          x.closure={reason:c.reason,at:c.at,...(lastWsp?{lastWsp:copy(lastWsp)}:{})};bump(x);changed=true;
        }break;
      }
      case "workspace_observe":
        expect(c,["threadId","epoch","sequence","mode","projection"]);
        projection(c.projection,owner);
        if(events.observe(d,ix,c,ingestProjection,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread)))changed=true;break;
      case "auto_config":
        expect(c,["threadId","config"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_pause":
        expect(c,["paused"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_stop":
        expect(c,["threadId"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_arm_simulation":
        expect(c,["threadId","session","id","after","at","confirmed"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_consider_simulation":
        expect(c,["session","event","at"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_finish_simulation":
        expect(c,["id","session","outcome","at"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "auto_reconcile":
        expect(c,["id","confirmed","at"]);auto.change(d,ix,c,(chat,thread)=>policy.makeResolver(d,ix).forChat(chat,thread));changed=true;break;
      case "workspace_event_ack":
        expect(c,["receipt"]);events.ack(d,c.receipt);changed=true;break;
      case "reclassify":{
        expect(c,["projection"]);const p=c.projection;projection(p,owner);const old=ix.chats.get(chatKey(owner,p.conversationId)),prior=old?.projection;
        if(!prior||prior.freshness!=="archive_only"||p.freshness!=="archive_only"||
           prior.archive.canonicalSha256!==p.archive.canonicalSha256)fail("OBSERVATION_CONFLICT");
        // Переклассификация того же снимка. Разрешаем также разрешить прежнюю
        // неоднозначность выбора ответа, но только если ключа ответа раньше не было.
        const repair=prior.answer===null&&["AMBIGUOUS_ASSISTANT_TURN","CONFLICTING_TEXT_PROJECTIONS"].includes(prior.semantic.reason)&&p.answer!==null;
        const {semantic:previous,...a}=prior,{semantic:next,...b}=p;
        if(repair){delete a.answer;delete b.answer;}
        if(JSON.stringify(a)!==JSON.stringify(b))fail("OBSERVATION_CONFLICT");
        if(repair||JSON.stringify(previous)!==JSON.stringify(next)){prior.semantic=copy(next);if(repair)prior.answer=copy(p.answer);bump(old);changed=true;}break;
      }
      case "policy_set":{
        expect(c,["scope","id","policy"]);
        policy.makeResolver(d,ix).resolve(c.scope,c.id);
        if(c.policy!==null)policy.validatePolicy(c.policy);
        const i=d.policies.findIndex(x=>x.scope===c.scope&&x.id===c.id);
        if(i>=0)d.policies.splice(i,1);
        if(c.policy!==null)d.policies.push({scope:c.scope,id:c.id,policy:copy(c.policy)});
        changed=true;break;
      }
      case "native_catalog":{
        expect(c,["items","at"]);if(!time(c.at)||!Array.isArray(c.items)||c.items.length>50)fail("INVALID_PAGE");
        for(const v of c.items){
          if(!exact(v,["conversationId","projectId","title"])||!id(v.conversationId)||!nullable(v.projectId,id)||!title(v.title))fail("INVALID_CHAT");
          const k=chatKey(owner,v.conversationId);
          const old=ix.chats.get(k);
          if(old){
            // Название черновика может смениться после первого ответа.
            if(old.nativeCatalogAt&&!old.projection&&old.cloudProjectId===v.projectId&&old.title!==v.title){old.title=v.title;bump(old);changed=true;}
            continue;
          }
          add(ix.chats,d.chats,k,{id:k,conversationId:v.conversationId,cloudProjectId:v.projectId,folderId:null,
            title:v.title,availability:"unknown",projection:null,visibility:"normal",pinned:false,lastSeenAnswerKey:null,override:null,revision:0,nativeCatalogAt:c.at},LIMITS.chats);
          changed=true;
        }break;
      }
      case "register":{
        expect(c,["conversationId","projectId","title","folderId"]);if(!id(c.conversationId)||!nullable(c.projectId,id)||!title(c.title))fail("INVALID_CHAT");placement(c.folderId,c.projectId);
        const k=chatKey(owner,c.conversationId);add(ix.chats,d.chats,k,{id:k,conversationId:c.conversationId,cloudProjectId:c.projectId,folderId:c.folderId,
          title:c.title,availability:"unknown",projection:null,visibility:"normal",pinned:false,lastSeenAnswerKey:null,override:null,revision:0},LIMITS.chats);changed=true;break;
      }
      case "chat_settings":{
        expect(c,["id","revision","visibility","pinned","folderId"]);const x=get(ix.chats,c.id,c.revision);
        if(x.visibility==="superseded"||!vis.includes(c.visibility)||c.visibility==="superseded"||typeof c.pinned!=="boolean"||ix.members.has(c.id)&&c.folderId!==null)fail("INVALID_CHAT");
        placement(c.folderId,x.cloudProjectId);Object.assign(x,{visibility:c.visibility,pinned:c.pinned,folderId:c.folderId});bump(x);changed=true;break;
      }
      case "seen":{
        expect(c,["id","revision","answerKey"]);const x=get(ix.chats,c.id,c.revision);
        if(!hex(c.answerKey)||x.projection?.answer?.key!==c.answerKey)fail("ANSWER_CHANGED");
        if(x.lastSeenAnswerKey!==c.answerKey){x.lastSeenAnswerKey=c.answerKey;bump(x);changed=true;}break;
      }
      case "override":{
        expect(c,["id","revision","answerKey","status"]);const x=get(ix.chats,c.id,c.revision);
        if(!hex(c.answerKey)||x.projection?.answer?.key!==c.answerKey)fail("ANSWER_CHANGED");
        if(c.status!==null&&!policy.makeResolver(d,ix).forChat(x,ix.threads.get(ix.members.get(x.id))).statuses.some(s=>s.id===c.status))fail("INVALID_OVERRIDE");
        x.override=c.status===null?null:{answerKey:c.answerKey,status:c.status};bump(x);changed=true;break;
      }
      case "unavailable":{
        expect(c,["id","revision"]);const x=get(ix.chats,c.id,c.revision);
        if(x.availability!=="unavailable"){x.availability="unavailable";bump(x);changed=true;}break;
      }
      case "folder_create":{
        expect(c,["id","parentId","name","order",...(Object.hasOwn(c,"projectId")?["projectId"]:[])]);parent(c.parentId);
        add(ix.folders,d.folders,c.id,{id:c.id,parentId:c.parentId,name:c.name,order:c.order,revision:0,...(Object.hasOwn(c,"projectId")?{projectId:c.projectId}:{})},LIMITS.folders);changed=true;break;
      }
      case "folder_update":{
        expect(c,["id","revision","parentId","name","order"]);const x=get(ix.folders,c.id,c.revision);parent(c.parentId);
        Object.assign(x,{parentId:c.parentId,name:c.name,order:c.order});bump(x);changed=true;break;
      }
      case "folder_remove":{
        expect(c,["id","revision","moveContents"]);const x=get(ix.folders,c.id,c.revision);
        if(c.moveContents!==true)fail("CONFIRM_MOVE_CONTENTS");
        for(const [list,field] of [[d.folders,"parentId"],[d.projects,"folderId"],[d.chats,"folderId"],[d.threads,"folderId"]])
          for(const y of list)if(y[field]===x.id){y[field]=x.parentId;bump(y);}
        d.folders.splice(d.folders.indexOf(x),1);ix.folders.delete(x.id);d.policies=d.policies.filter(p=>p.scope!=="folder"||p.id!==x.id);changed=true;break;
      }
      case "project_link":{
        expect(c,["cloudProjectId","folderId","title","revision"]);parent(c.folderId);if(ix.folders.get(c.folderId)?.projectId)fail("PROJECT_MISMATCH");
        const x=ix.projects.get(c.cloudProjectId);
        if(!x){if(c.revision!==null)fail("REVISION_CONFLICT");add(ix.projects,d.projects,c.cloudProjectId,{cloudProjectId:c.cloudProjectId,folderId:c.folderId,title:c.title,revision:0},LIMITS.projects);}
        else{get(ix.projects,c.cloudProjectId,c.revision);Object.assign(x,{folderId:c.folderId,title:c.title});bump(x);}changed=true;break;
      }
      case "thread_create":{
        expect(c,["id","title","folderId","conversationRef","conversationRevision"]);parent(c.folderId);
        const x=get(ix.chats,c.conversationRef,c.conversationRevision);placement(c.folderId,x.cloudProjectId);if(ix.members.has(x.id)||x.visibility==="superseded")fail("CHAT_ALREADY_BOUND");
        add(ix.threads,d.threads,c.id,{id:c.id,title:c.title,folderId:c.folderId,lifecycle:"open",generations:[x.id],activeConversationRef:x.id,revision:0},LIMITS.threads);
        ix.members.set(x.id,c.id);x.folderId=null;bump(x);changed=true;break;
      }
      case "thread_update":{
        expect(c,["id","revision","title","folderId","lifecycle",...(Object.hasOwn(c,"generation")?["generation"]:[])]);const x=get(ix.threads,c.id,c.revision);parent(c.folderId);
        if(Object.hasOwn(c,"generation")){
          if(!Number.isSafeInteger(c.generation)||c.generation<x.generations.length||c.generation>1000000)fail("INVALID_THREAD");
          x.generationStart=c.generation-x.generations.length+1;
        }
        placement(c.folderId,ix.chats.get(x.activeConversationRef).cloudProjectId);Object.assign(x,{title:c.title,folderId:c.folderId,lifecycle:c.lifecycle});bump(x);changed=true;break;
      }
      case "native_transfer_prepare":{
        expect(c,["id","threadId","conversationRef","sourceUrl","at"]);
        const t=ix.threads.get(c.threadId),old=t&&ix.chats.get(t.activeConversationRef);
        if(!t||!old||old.id!==c.conversationRef)fail("CAPSULE_STALE");
        continuation.checkSource(t,old);
        if(t.generations.length>=continuation.LIMITS.generations)fail("CAPSULE_LIMIT");
        if(d.capsules.some(x=>x.id===c.id||x.threadId===t.id&&x.state==="draft"))fail("CAPSULE_EXISTS");
        // Сохраняем намерение до открытия нового чата. ID также связывает
        // первую отправленную пользователем реплику с этой капсулой.
        d.capsules.push({id:c.id,threadId:t.id,source:continuation.source(t,old),reason:"manual",
          fields:{goal:"Продолжение рабочего потока",decisions:"",done:"",remaining:"",
            constraints:"Старые разрешения не являются новыми полномочиями.",next:"Восстановить контекст и продолжить"},
          sourceUrl:continuation.sourceUrl(old,c.sourceUrl),createdAt:c.at,state:"draft",targetRef:null,linkedAt:null,nativeTransfer:true});
        changed=true;break;
      }
      case "native_transfer_link":{
        expect(c,["id","threadId","conversationId","projectId","firstMessageId","at"]);
        const x=d.capsules.find(x=>x.id===c.id&&x.threadId===c.threadId&&x.nativeTransfer===true),t=ix.threads.get(c.threadId);
        if(!x||!t)fail("NOT_FOUND");
        const ref=chatKey(owner,c.conversationId);
        if(x.state==="linked"){if(x.targetRef!==ref)fail("INVALID_CONTINUATION_TARGET");break;}
        const old=ix.chats.get(t.activeConversationRef);
        if(!old||x.source.conversationRef!==old.id||x.source.projectId!==old.cloudProjectId)fail("CAPSULE_STALE");
        continuation.checkSource(t,old);
        if(!local(c.conversationId)||!id(c.firstMessageId)||c.projectId!==old.cloudProjectId||ref===old.id)fail("INVALID_CONTINUATION_TARGET");
        if(t.generations.length>=continuation.LIMITS.generations)fail("CAPSULE_LIMIT");
        let target=ix.chats.get(ref);
        if(target&&(ix.members.has(ref)||target.visibility!=="normal"||target.availability==="unavailable"||target.cloudProjectId!==c.projectId))fail("INVALID_CONTINUATION_TARGET");
        if(!target){target={id:ref,conversationId:c.conversationId,cloudProjectId:c.projectId,folderId:null,
          title:t.title,availability:"unknown",projection:null,visibility:"normal",pinned:false,lastSeenAnswerKey:null,override:null,revision:0};
          add(ix.chats,d.chats,ref,target,LIMITS.chats);}
        // Одна транзакция: новое поколение регистрируется даже без архива.
        target.pinned=target.pinned||old.pinned;old.pinned=false;old.visibility="superseded";bump(old);
        target.folderId=null;bump(target);ix.members.set(ref,t.id);
        t.generations.push(ref);t.activeConversationRef=ref;bump(t);
        x.state="linked";x.targetRef=ref;x.linkedAt=c.at;changed=true;break;
      }
      case "capsule_save":{
        expect(c,["id","threadId","threadRevision","conversationRevision","answerKey","reason","fields","sourceUrl","at"]);
        const t=get(ix.threads,c.threadId,c.threadRevision),old=get(ix.chats,t.activeConversationRef,c.conversationRevision);
        continuation.checkSource(t,old);
        if((old.projection?.answer?.key??null)!==c.answerKey)fail("ANSWER_CHANGED");
        if(c.reason==="needs_context"&&(old.override?.status??old.projection?.semantic.status)!=="needs_context")fail("INVALID_CAPSULE");
        if(t.generations.length>=continuation.LIMITS.generations)fail("CAPSULE_LIMIT");
        const prior=d.capsules.find(x=>x.threadId===t.id&&x.state==="draft");
        if(prior&&(prior.id!==c.id||prior.nativeTransfer)||d.capsules.some(x=>x.id===c.id&&x!==prior))fail("CAPSULE_EXISTS");
        const x={id:c.id,threadId:t.id,source:continuation.source(t,old),reason:c.reason,
          fields:copy(continuation.fields(c.fields)),sourceUrl:continuation.sourceUrl(old,c.sourceUrl),createdAt:c.at,
          state:"draft",targetRef:null,linkedAt:null};
        if(prior)d.capsules.splice(d.capsules.indexOf(prior),1,x);else d.capsules.push(x);
        changed=true;break;
      }
      case "capsule_discard":{
        expect(c,["id","threadId"]);const x=d.capsules.find(x=>x.id===c.id&&x.threadId===c.threadId&&x.state==="draft");
        if(!x)fail("NOT_FOUND");d.capsules.splice(d.capsules.indexOf(x),1);changed=true;break;
      }
      case "continuation_link":{
        expect(c,["id","threadId","targetRef","targetRevision","confirmed","at"]);
        const x=d.capsules.find(x=>x.id===c.id&&x.threadId===c.threadId&&x.state==="draft"),t=ix.threads.get(c.threadId);
        if(!x||!t)fail("NOT_FOUND");
        if(x.nativeTransfer)fail("INVALID_CONTINUATION_TARGET");
        const old=ix.chats.get(t.activeConversationRef);
        if(!continuation.sameSource(x.source,t,old))fail("CAPSULE_STALE");
        continuation.checkSource(t,old);
        if(c.confirmed!==true)fail("CONFIRM_CONTINUATION");
        const target=get(ix.chats,c.targetRef,c.targetRevision);
        if(ix.members.has(target.id)||target.visibility!=="normal"||target.availability==="unavailable"||target.closure||target.projection?.transport==="generating")fail("INVALID_CONTINUATION_TARGET");
        if(target.cloudProjectId!==old.cloudProjectId)fail("PROJECT_MISMATCH");
        if(t.generations.length>=continuation.LIMITS.generations)fail("CAPSULE_LIMIT");
        target.pinned=target.pinned||old.pinned;old.pinned=false;old.visibility="superseded";bump(old);
        target.folderId=null;bump(target);ix.members.set(target.id,t.id);
        t.generations.push(target.id);t.activeConversationRef=target.id;bump(t);
        x.state="linked";x.targetRef=target.id;x.linkedAt=c.at;changed=true;break;
      }
      default:fail("INVALID_COMMAND");
    }
    auto.invalidate(d,ix,c);
  }
  if(!changed)return s;
  bump(d);validate(d,owner);if(Buffer.byteLength(JSON.stringify(d))>LIMITS.bytes)fail("INDEX_LIMIT");
  return d;
}
function page(s,{offset=0,limit=50,revision=null,folderId=null,allFolders=true,includeHidden=false,status=null,unreadOnly=false,search="",projectId=null,allProjects=true,sort="recent",subfolders=true,kind=null}={}){
  if(!rev(offset)||offset>LIMITS.chats||!Number.isInteger(limit)||limit<1||limit>LIMITS.page||
    !(revision===null||rev(revision))||offset>0&&revision===null||!nullable(folderId,local)||typeof allFolders!=="boolean"||
    typeof includeHidden!=="boolean"||typeof unreadOnly!=="boolean"||typeof allProjects!=="boolean"||!nullable(projectId,id)||!["recent","oldest","priority"].includes(sort)||typeof subfolders!=="boolean"||!nullable(status,statusId)||typeof search!=="string"||search.length>200||![null,"chat","thread"].includes(kind))fail("INVALID_PAGE");
  if(revision!==null&&revision!==s.revision)fail("STALE_CURSOR");
  const ix=validate(s,s.owner),resolver=policy.makeResolver(s,ix),rows=[],query=search.trim().toLowerCase();
  if(folderId!==null&&!ix.folders.has(folderId))fail("INVALID_FOLDER");
  const counters={total:0,generating:0,continue:0,attention:0,waiting:0,completed:0,unknown:0,unread:0};
  const attention=new Set(["needs_context","needs_review","needs_build","needs_tests","needs_decision","needs_permission","blocked"]);
  function inFolder(value){
    if(allFolders)return true;
    if(value===folderId)return true;
    if(!subfolders||folderId===null)return false;
    while(value!==null){value=ix.folders.get(value)?.parentId??null;if(value===folderId)return true;}
    return false;
  }
  function push(c,t){
    if(kind!==null&&kind!==(t?"thread":"chat"))return;
    const p=c.projection,assigned=t?t.folderId:c.folderId,folder=assigned??ix.projects.get(c.cloudProjectId)?.folderId??null;
    const groupFolder=ix.projects.get(c.cloudProjectId)?.folderId??null;
    const visible=c.visibility==="normal"&&(!t||t.lifecycle!=="completed");
    if(!includeHidden&&!visible||!inFolder(folder)&&!(allProjects&&folderId!==null&&!ix.folders.get(folderId)?.projectId&&inFolder(groupFolder))||!allProjects&&c.cloudProjectId!==projectId)return;
    const effective=resolver.forChat(c,t),known=v=>effective.statuses.find(x=>x.id===v);
    const modelStatus=known(p?.semantic.status)?p.semantic.status:"unclassified";
    const override=known(c.override?.status)?c.override.status:null;
    const n=c.nativeObservation,w=n?.answer?.record,nativeStatus=known(w?.status)?w.status:"unclassified";
    const currentStatus=c.availability==="unavailable"?"unclassified":n&&!nativeMatchesProjection(n,p)?nativeStatus:c.override?override??"unclassified":modelStatus;
    const unread=!!p?.answer&&p.answer.key!==c.lastSeenAnswerKey;
    const title=t?.title??c.title;
    if(query&&!(title+" "+c.title+" "+(w?.summary??p?.semantic.summary??"")).toLowerCase().includes(query))return;
    const group=t?.lifecycle==="completed"?"completed":c.availability==="unavailable"?"unknown":c.closure?"attention":
      n?.transport==="failed"?"unknown":!n&&p?.transport==="generating"?"generating":!n&&["failed","interrupted","unavailable"].includes(p?.transport)?"unknown":currentStatus==="continue"?"continue":currentStatus==="waiting"?"waiting":
      currentStatus==="completed"?"completed":attention.has(currentStatus)||currentStatus.startsWith("custom.")?"attention":"unknown";
    counters.total++;counters[group]++;if(unread)counters.unread++;
    if(status!==null&&status!==currentStatus||unreadOnly&&!unread)return;
    const action=known(currentStatus);
    const quickTemplate=visible&&t?.lifecycle==="open"&&!c.closure&&c.availability!=="unavailable"&&action?.template?
      policy.renderTemplate(action.template,{title,url:c.cloudProjectId===null&&/^[a-zA-Z0-9_-]{1,128}$/.test(c.conversationId)?"https://chatgpt.com/c/"+c.conversationId:null}):null;
    rows.push({quickAction:quickTemplate?{status:currentStatus,template:quickTemplate,requiresDecision:!!action.requiresDecision}:null,group,generation:t?(t.generationStart??1)+t.generations.length-1:null,id:t?.id??c.id,kind:t?"thread":"chat",threadRevision:t?.revision??null,conversationRef:c.id,conversationId:c.conversationId,
      conversationRevision:c.revision,title,chatTitle:c.title,folderId:folder,assignedFolderId:assigned,projectId:c.cloudProjectId,lifecycle:t?.lifecycle??null,
      visibility:c.visibility,pinned:c.pinned,unread,availability:c.availability,status:currentStatus,
      modelStatus,statusLabel:known(currentStatus)?.label??"Не классифицирован",manualOverride:override!==null,summary:p?.semantic.summary??null,
      transport:c.availability==="unavailable"?"unavailable":p?.transport??"unknown",
      freshness:c.availability==="unavailable"?"unavailable":p?.freshness??"stale",observedAt:p?.observedAt??c.nativeCatalogAt??null,
      answerKey:p?.answer?.key??null,answerMessageId:p?.answer?.messageId??null,
      next:p?.semantic.next??null,progress:p?.semantic.progress??null,closure:c.closure??null,
      nativeObservation:c.nativeObservation??null,nativeCatalogAt:c.nativeCatalogAt??null,archivePresent:!!p?.archive,localKnown:localKnown(c),actionable:false});
  }
  for(const t of s.threads)push(ix.chats.get(t.activeConversationRef),t);
  for(const c of s.chats)if(!ix.members.has(c.id))push(c,null);
  const priorities={attention:0,continue:1,generating:2,waiting:3,unknown:4,completed:5};
  rows.sort((a,b)=>Number(b.pinned)-Number(a.pinned)||(sort==="priority"?priorities[a.group]-priorities[b.group]:0)||
    (sort==="oldest"?1:-1)*((Date.parse(a.observedAt??"1970-01-01"))-(Date.parse(b.observedAt??"1970-01-01")))||
    a.kind.localeCompare(b.kind)||a.id.localeCompare(b.id));
  const items=rows.slice(offset,offset+limit);
  return {revision:s.revision,counters,total:rows.length,items,nextOffset:offset+items.length<rows.length?offset+items.length:null};
}
function detail(s,kind,id){
  const ix=validate(s,s.owner);
  const t=kind==="thread"?ix.threads.get(id):null;
  const c=kind==="thread"?ix.chats.get(t?.activeConversationRef):kind==="chat"?ix.chats.get(id):null;
  if(!c||kind==="chat"&&ix.members.has(c.id))fail("NOT_FOUND");
  return copy({revision:s.revision,thread:t,chat:c,effectivePolicy:policy.makeResolver(s,ix).forChat(c,t)});
}
function settings(s,scope,id){
  const ix=validate(s,s.owner),r=policy.makeResolver(s,ix),effective=r.resolve(scope,id);
  const inherited=policy.makeResolver({...s,policies:(s.policies??[]).filter(p=>p.scope!==scope||p.id!==id)},ix).resolve(scope,id);
  return copy({revision:s.revision,scope,id,own:r.own(scope,id),effective,inherited});
}
function archiveContexts(s,rows){
  const ix=validate(s,s.owner),r=policy.makeResolver(s,ix);
  if(!Array.isArray(rows)||rows.length>LIMITS.page)fail("INVALID_PAGE");
  return rows.map(row=>{if(!rec(row)||!id(row.conversationId)||!nullable(row.projectId,id))fail("INVALID_PAGE");
    const c=ix.chats.get(chatKey(s.owner,row.conversationId));
    return {conversationId:row.conversationId,canonicalSha256:c?.projection?.archive?.canonicalSha256??null,
      observed:c?.projection?.freshness==="observed",effective:r.forArchive(row)};});
}
function statusOptions(s){
  const list=policy.catalogFor(settings(s,"global",null).effective).list().map(({id,label})=>({id,label}));
  const map=new Map(list.map(x=>[x.id,x]));
  for(const p of s.policies??[])for(const v of p.policy.statuses)if(!map.has(v.id))map.set(v.id,{id:v.id,label:v.id});
  return [...map.values()];
}
function continuationView(s,id){return continuation.view(s,validate(s,s.owner),id);}
function pendingTransfers(s){
  validate(s,s.owner);return copy((s.capsules??[]).filter(x=>x.nativeTransfer===true&&x.state==="draft").map(x=>({id:x.id,threadId:x.threadId,sourceId:x.source.conversationId,projectId:x.source.projectId})));
}
function continuationTarget(s,threadId,conversationId){
  const ix=validate(s,s.owner),t=ix.threads.get(threadId);
  if(!t||!id(conversationId))fail("INVALID_CHAT");
  const old=ix.chats.get(t.activeConversationRef),c=ix.chats.get(chatKey(s.owner,conversationId));
  if(!c)fail("NOT_FOUND");
  if(ix.members.has(c.id)||c.visibility!=="normal"||c.availability==="unavailable"||c.closure||c.projection?.transport==="generating")fail("INVALID_CONTINUATION_TARGET");
  if(old.cloudProjectId!==c.cloudProjectId)fail("PROJECT_MISMATCH");
  return copy({revision:s.revision,ref:c.id,entityRevision:c.revision,conversationId:c.conversationId,title:c.title,projectId:c.cloudProjectId,availability:c.availability});
}
function capsuleDetail(s,threadId,id){
  validate(s,s.owner);const x=(s.capsules??[]).find(x=>x.threadId===threadId&&x.id===id);
  if(!x)fail("NOT_FOUND");return copy({capsule:x,prompt:x.state==="linked"?continuation.prompt(x):null});
}
function eventOutbox(s){validate(s,s.owner);return events.outbox(s);}
function inspectEvent(s,event){const ix=validate(s,s.owner),r=policy.makeResolver(s,ix);return events.inspect(s,ix,event,(c,t)=>r.forChat(c,t));}
function autoView(s,id){const ix=validate(s,s.owner),r=policy.makeResolver(s,ix);return auto.view(s,ix,id,(c,t)=>r.forChat(c,t));}
module.exports={LIMITS,ownerKey,chatKey,initial,validate,apply,page,detail,settings,archiveContexts,statusOptions,continuationView,pendingTransfers,continuationTarget,capsuleDetail,eventOutbox,inspectEvent,autoView};
