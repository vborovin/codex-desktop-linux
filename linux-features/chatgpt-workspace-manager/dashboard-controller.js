"use strict";
const {randomUUID}=require("node:crypto");
const {createStatusCatalog,plainText}=require("./status-catalog.js");
const {importArchivePage}=require("./workspace-import.js");
const {createProjectInstructions}=require("./work-status.js");
const {catalogFor,renderTemplate}=require("./workspace-policy.js");
const {fail}=require("../chatgpt-local-history/archive-model.js");
const catalog=createStatusCatalog();
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,ks)=>record(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const errors=new Set(["INVALID_AUTO_CONFIG","AUTO_LIMIT","INVALID_AUTO_INTENT","AUTO_CLOCK_ROLLBACK","CAPSULE_LIMIT","INVALID_CAPSULE","INVALID_CAPSULE_URL","CAPSULE_EXISTS","CAPSULE_STALE","CONTINUATION_UNAVAILABLE","CONFIRM_CONTINUATION","INVALID_CONTINUATION_TARGET","PROJECT_MISMATCH","INVALID_POLICY","INVALID_POLICY_SCOPE","POLICY_LIMIT","SESSION_CHANGED","ALREADY_EXISTS","WORKSPACE_UNAVAILABLE","REVISION_CONFLICT","ANSWER_CHANGED","NOT_FOUND",
  "INVALID_PAGE","INVALID_FOLDER","INVALID_CHAT","INVALID_THREAD","INVALID_COMMAND","INVALID_OVERRIDE","INDEX_LIMIT",
  "FOLDER_CYCLE","FOLDER_DEPTH","STALE_CURSOR","STALE_SNAPSHOT","INDEX_UNAVAILABLE","CONFIRM_MOVE_CONTENTS",
  "CHAT_ALREADY_BOUND","OBSERVATION_CONFLICT","INVALID_IMPORT","ARCHIVE_UNAVAILABLE","INVALID_INDEX","BUSY","INVALID_PARAMS",
  "ARCHIVE_NOT_CONNECTED","ACTION_UNAVAILABLE","CANCELLED"]);
const safe=e=>errors.has(e?.code)?e.code:"WORKSPACE_UNAVAILABLE";
const key=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
const project=v=>typeof v==="string"&&/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(v);
function chatUrl(c){
  if(typeof c.conversationId!=="string"||!/^[a-zA-Z0-9_-]{1,128}$/.test(c.conversationId))return null;
  if(c.cloudProjectId===null)return "https://chatgpt.com/c/"+c.conversationId;
  // Проектный URL не угадываем: нужен подтвержденный slug/маршрут.
  return null;
}
function createDashboardController({workspace,reader=null,guard,makeId=randomUUID,clock=()=>new Date()}={}){
  if(!workspace||typeof guard!=="function")fail("INVALID_PARAMS");
  let closed=false,busy=false;
  function check(){if(closed)fail("SESSION_CHANGED");try{guard();}catch{closed=true;fail("SESSION_CHANGED");}}
  function params(p,ks){if(!exact(p,ks))fail("INVALID_PARAMS");}
  function tx(revision,command){return workspace.transact({revision,commands:[command]});}
  // Только узкие команды. ingest/ActionIntent/произвольные RPC не принимаются.
  function invoke(action,p={}){
    try{
      check();if(busy)fail("BUSY");busy=true;
    }catch(e){return {ok:false,code:safe(e)};}
    try{
      let result;
      switch(action){
        case "page":
          params(p,["offset","limit","revision","folderId","allFolders","includeHidden","status","unreadOnly","search","projectId","allProjects","sort","subfolders"]);
          result=workspace.page(p);break;
        case "organization":{
          params(p,[]);
          const o=workspace.organization();
          // Список папок ограничен W03; передаем только метаданные.
          result={...o,metadata:workspace.metadata(),archiveConnected:!!reader,statuses:o.statuses??catalog.list().map(({id,label})=>({id,label}))};break;
        }
        case "instructions":{
          if(exact(p,[]))result={text:createProjectInstructions(workspace.settings?catalogFor(workspace.settings("global",null).effective):catalog)};
          else{params(p,["scope","id"]);result={text:createProjectInstructions(catalogFor(workspace.settings(p.scope,p.id).effective))};}
          break;
        }
        case "policyGet":params(p,["scope","id"]);result=workspace.settings(p.scope,p.id);break;
        case "policySet":
          params(p,["revision","scope","id","policy"]);result=tx(p.revision,{type:"policy_set",scope:p.scope,id:p.id,policy:p.policy});break;
        case "detail":
          params(p,["kind","id"]);if(!["chat","thread"].includes(p.kind)||!key(p.id))fail("INVALID_PARAMS");
          result=workspace.detail(p.kind,p.id);break;
        case "reclassify":
        case "import":
          params(p,["offset","revision"]);if(!reader)fail("ARCHIVE_NOT_CONNECTED");
          result=importArchivePage({workspace,reader,guard:check,offset:p.offset,revision:p.revision,limit:10,reclassify:action==="reclassify"});break;
        case "folderCreate":
          params(p,["revision","parentId","name"]);result=tx(p.revision,{type:"folder_create",id:makeId(),parentId:p.parentId,name:p.name,order:0});break;
        case "folderUpdate":
          params(p,["revision","id","entityRevision","parentId","name","order"]);
          result=tx(p.revision,{type:"folder_update",id:p.id,revision:p.entityRevision,parentId:p.parentId,name:p.name,order:p.order});break;
        case "folderRemove":
          params(p,["revision","id","entityRevision","moveContents"]);
          result=tx(p.revision,{type:"folder_remove",id:p.id,revision:p.entityRevision,moveContents:p.moveContents});break;
        case "projectLink":
          params(p,["revision","cloudProjectId","folderId","title","entityRevision"]);
          if(!project(p.cloudProjectId))fail("INVALID_PARAMS");
          result=tx(p.revision,{type:"project_link",cloudProjectId:p.cloudProjectId,folderId:p.folderId,title:p.title,revision:p.entityRevision});break;
        case "chatRegister":
          params(p,["revision","conversationId","projectId","title","folderId"]);
          if(!key(p.conversationId)||p.projectId!==null&&!project(p.projectId)||!plainText(p.title,120))fail("INVALID_PARAMS");
          result=tx(p.revision,{type:"register",conversationId:p.conversationId,projectId:p.projectId,title:p.title,folderId:p.folderId});break;
        case "chatSettings":
          params(p,["revision","id","entityRevision","visibility","pinned","folderId"]);
          result=tx(p.revision,{type:"chat_settings",id:p.id,revision:p.entityRevision,visibility:p.visibility,pinned:p.pinned,folderId:p.folderId});break;
        case "threadCreate":
          params(p,["revision","title","folderId","conversationRef","conversationRevision"]);
          result=tx(p.revision,{type:"thread_create",id:makeId(),title:p.title,folderId:p.folderId,conversationRef:p.conversationRef,conversationRevision:p.conversationRevision});break;
        case "threadUpdate":
          params(p,["revision","id","entityRevision","title","folderId","lifecycle"]);
          result=tx(p.revision,{type:"thread_update",id:p.id,revision:p.entityRevision,title:p.title,folderId:p.folderId,lifecycle:p.lifecycle});break;
        case "seen":
          params(p,["revision","id","entityRevision","answerKey"]);
          result=tx(p.revision,{type:"seen",id:p.id,revision:p.entityRevision,answerKey:p.answerKey});break;
        case "override":
          params(p,["revision","id","entityRevision","answerKey","status"]);
          result=tx(p.revision,{type:"override",id:p.id,revision:p.entityRevision,answerKey:p.answerKey,status:p.status});break;
        case "autoView":params(p,["threadId"]);result=workspace.autoView(p.threadId);break;
        case "autoConfig":params(p,["revision","threadId","config"]);result=tx(p.revision,{type:"auto_config",threadId:p.threadId,config:p.config});break;
        case "autoPause":params(p,["revision","paused"]);result=tx(p.revision,{type:"auto_pause",paused:p.paused});break;
        case "autoStop":params(p,["revision","threadId"]);result=tx(p.revision,{type:"auto_stop",threadId:p.threadId});break;
        case "autoReconcile":params(p,["revision","id","confirmed"]);result=tx(p.revision,{type:"auto_reconcile",id:p.id,confirmed:p.confirmed,at:clock().getTime()});break;
        case "continuationView":
          params(p,["threadId"]);if(!key(p.threadId))fail("INVALID_PARAMS");result=workspace.continuationView(p.threadId);break;
        case "continuationTarget":
          params(p,["threadId","conversationId"]);if(!key(p.threadId)||!key(p.conversationId))fail("INVALID_PARAMS");
          result=workspace.continuationTarget(p.threadId,p.conversationId);break;
        case "capsuleDetail":
          params(p,["threadId","id"]);if(!key(p.threadId)||!key(p.id))fail("INVALID_PARAMS");
          result=workspace.capsuleDetail(p.threadId,p.id);break;
        case "capsuleSave":{
          params(p,["revision","threadId","id","threadRevision","conversationRevision","answerKey","reason","fields","sourceUrl"]);
          if(!key(p.threadId)||p.id!==null&&!key(p.id))fail("INVALID_PARAMS");
          const {revision,id,...data}=p;
          result=tx(revision,{type:"capsule_save",id:id??makeId(),...data,at:clock().toISOString()});break;
        }
        case "capsuleDiscard":
          params(p,["revision","id","threadId"]);result=tx(p.revision,{type:"capsule_discard",id:p.id,threadId:p.threadId});break;
        case "continuationLink":
          params(p,["revision","threadId","id","targetRef","targetRevision","confirmed"]);
          result=tx(p.revision,{type:"continuation_link",threadId:p.threadId,id:p.id,targetRef:p.targetRef,
            targetRevision:p.targetRevision,confirmed:p.confirmed,at:clock().toISOString()});break;
        case "preview":{
          params(p,["revision","kind","id","answerKey"]);
          if(!["chat","thread"].includes(p.kind)||!key(p.id))fail("INVALID_PARAMS");
          const d=workspace.detail(p.kind,p.id),c=d.chat;
          if(d.revision!==p.revision)fail("REVISION_CONFLICT");
          const a=c.projection?.answer;
          if((a?.key??null)!==p.answerKey)fail("ANSWER_CHANGED");
          const available=d.effectivePolicy.statuses;
          const entry=available.find(x=>x.id===(c.override?c.override.status:c.projection?.semantic.status));
          const status=entry?.id??"unclassified";
          const template=renderTemplate(entry?.template??null,{title:d.thread?.title??c.title,url:chatUrl(c)});
          const eligible=c.availability!=="unavailable"&&c.visibility==="normal"&&(!d.thread||d.thread.lifecycle==="open")&&
            !!a&&(c.projection?.freshness==="archive_only"&&c.projection.archive?.streamStatus!=="FAILURE"||c.projection?.transport==="completed")&&!!entry;
          // Даже для архивного статуса только подсказка для ручного копирования.
          // Никогда не используем next модели как инструкцию/шаблон.
          result={status,label:entry?.label??"Не классифицирован",answerKey:a?.key??null,
            freshness:c.projection?.freshness??"stale",url:chatUrl(c),kind:eligible?entry.kind:"open_chat",
            template:eligible?template:null,requiresDecision:!!entry?.requiresDecision,
            warning:"Проверь актуальный чат перед действием. Это только подготовка текста, не отправка.",
            actionable:false};break;
        }
        default:fail("INVALID_COMMAND");
      }
      check();return {ok:true,result};
    }catch(e){return {ok:false,code:safe(e)};}finally{busy=false;}
  }
  return Object.freeze({invoke,close(){closed=true;}});
}
module.exports={createDashboardController,chatUrl};
