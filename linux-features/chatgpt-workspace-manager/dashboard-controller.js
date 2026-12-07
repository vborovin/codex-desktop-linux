"use strict";
const {randomUUID}=require("node:crypto");
const {createStatusCatalog,plainText}=require("./status-catalog.js");
const {importArchivePage,createIncrementalImporter,importRows}=require("./workspace-import.js");
const {createProjectInstructions}=require("./work-status.js");
const {catalogFor,renderTemplate}=require("./workspace-policy.js");
const {fail,validateTree}=require("../chatgpt-local-history/archive-model.js");
const {projectObservation,selectAnswer}=require("./conversation-state.js");
const {assertEligible}=require("../chatgpt-local-history/eligibility.js");
const catalog=createStatusCatalog();
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,ks)=>record(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const errors=new Set(["INVALID_AUTO_CONFIG","AUTO_LIMIT","INVALID_AUTO_INTENT","AUTO_CLOCK_ROLLBACK","CAPSULE_LIMIT","INVALID_CAPSULE","INVALID_CAPSULE_URL","CAPSULE_EXISTS","CAPSULE_STALE","CONTINUATION_UNAVAILABLE","CONFIRM_CONTINUATION","INVALID_CONTINUATION_TARGET","PROJECT_MISMATCH","INVALID_POLICY","INVALID_POLICY_SCOPE","POLICY_LIMIT","SESSION_CHANGED","ALREADY_EXISTS","WORKSPACE_UNAVAILABLE","REVISION_CONFLICT","ANSWER_CHANGED","NOT_FOUND",
  "INVALID_PAGE","INVALID_FOLDER","INVALID_CHAT","INVALID_THREAD","INVALID_COMMAND","INVALID_OVERRIDE","INDEX_LIMIT",
  "FOLDER_CYCLE","FOLDER_DEPTH","STALE_CURSOR","STALE_SNAPSHOT","INDEX_UNAVAILABLE","CONFIRM_MOVE_CONTENTS",
  "CHAT_ALREADY_BOUND","OBSERVATION_CONFLICT","INVALID_IMPORT","ARCHIVE_UNAVAILABLE","INVALID_INDEX","BUSY","INVALID_PARAMS",
  "ARCHIVE_NOT_CONNECTED","ACTION_UNAVAILABLE","CANCELLED","INVALID_TREE","PARTIAL_HISTORY",
  "CONVERSATION_MISMATCH","INVALID_PROJECTION","INVALID_OBSERVATION","INELIGIBLE_CONTEXT","ARCHIVE_BUSY","INELIGIBLE_CHAT","PAYLOAD_LIMIT"]);
const safe=e=>errors.has(e?.code)?e.code:"WORKSPACE_UNAVAILABLE";
const key=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
const project=v=>typeof v==="string"&&/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(v);
function chatUrl(c){
  if(typeof c.conversationId!=="string"||!/^[a-zA-Z0-9_-]{1,128}$/.test(c.conversationId))return null;
  if(c.cloudProjectId===null)return "https://chatgpt.com/c/"+c.conversationId;
  // Проектный URL не угадываем: нужен подтвержденный slug/маршрут.
  return null;
}
function createDashboardController({workspace,reader=null,archiveStore=null,identity=null,guard,makeId=randomUUID,clock=()=>new Date()}={}){
  if(!workspace||typeof guard!=="function")fail("INVALID_PARAMS");
  let closed=false,busy=false;
  function check(){if(closed)fail("SESSION_CHANGED");try{guard();}catch{closed=true;fail("SESSION_CHANGED");}}
  function params(p,ks){if(!exact(p,ks))fail("INVALID_PARAMS");}
  function tx(revision,command){return workspace.transact({revision,commands:[command]});}
  const syncArchive=reader?createIncrementalImporter({workspace,reader,guard:check}):null;
  const rechecked=new Set();
  const archiveChecks=new Map(),closureChecks=new Map();
  function rememberClosed(d,reason){
    const c=d.chat;
    return tx(d.revision,{type:"conversation_closed",id:c.id,revision:c.revision,reason,at:clock().toISOString()}).revision!==d.revision;
  }
  // Только узкие команды. ingest/ActionIntent/произвольные RPC не принимаются.
  function invoke(action,p={}){
    try{
      check();if(busy)fail("BUSY");busy=true;
    }catch(e){return {ok:false,code:safe(e)};}
    try{
      let result;
      switch(action){
        // Внутренние команды worker. Не входят в разрешенный список renderer IPC.
        case "liveTarget":{
          params(p,["threadId"]);if(!key(p.threadId))fail("INVALID_PARAMS");
          let d=workspace.detail("thread",p.threadId),c=d.chat,localChanged=false;
          if(d.thread.lifecycle!=="open"||c.visibility!=="normal"||c.availability==="unavailable")fail("ACTION_UNAVAILABLE");
          const prior=c.projection;
          if(reader&&prior?.freshness==="archive_only"&&["AMBIGUOUS_ASSISTANT_TURN","CONFLICTING_TEXT_PROJECTIONS"].includes(prior.semantic.reason)){
            const attempt=c.id+":"+prior.archive.canonicalSha256;
            if(!rechecked.has(attempt)){
              rechecked.add(attempt);
              const v=reader.read(prior.archive,catalogFor(d.effectivePolicy));
              if(v.ok&&v.projection.answer){
                localChanged=tx(d.revision,{type:"reclassify",projection:v.projection}).revision!==d.revision;
                d=workspace.detail("thread",p.threadId);c=d.chat;
              }
            }
          }
          let archiveBaseline=null;
          if(archiveStore&&reader){
            try{
              const entry=reader.lookup(c.conversationId);
              if(!c.closure&&entry&&reader.closure&&closureChecks.get(c.id)!==entry.canonicalSha256){
                const reason=reader.closure(c.conversationId,c.cloudProjectId,entry);
                closureChecks.set(c.id,entry.canonicalSha256);
                if(reason){localChanged=rememberClosed(d,reason)||localChanged;d=workspace.detail("thread",p.threadId);c=d.chat;}
              }
              let matchesProjection=false;
              if(entry&&c.projection){
                if(c.projection.freshness==="archive_only"){
                  matchesProjection=c.projection.archive.canonicalSha256===entry.canonicalSha256;
                }else{
                  // Для observed проверяем связь с локальным снимком по содержимому,
                  // а не по времени записи. Полный локальный снимок читается один
                  // раз на digest и эффективную политику в пределах сеанса.
                  const key=JSON.stringify([entry.canonicalSha256,c.projection.answer?.key??null,
                    c.projection.branchHeadId,c.projection.semantic,d.effectivePolicy]);
                  const cached=archiveChecks.get(c.id);
                  if(cached?.key===key)matchesProjection=cached.matches;
                  else{
                    const v=reader.read(entry,catalogFor(d.effectivePolicy)),p=v.projection;
                    matchesProjection=v.ok&&p.branchHeadId===c.projection.branchHeadId&&
                      (p.answer?.key??null)===(c.projection.answer?.key??null)&&
                      JSON.stringify(p.semantic)===JSON.stringify(c.projection.semantic);
                    archiveChecks.set(c.id,{key,matches:matchesProjection});
                  }
                }
              }
              archiveBaseline={digest:entry?.canonicalSha256??null,capturedAt:entry?.capturedAt??null,matchesProjection};
            }catch(e){if(e?.code==="SESSION_CHANGED")throw e;}
          }
          result={threadId:p.threadId,conversationId:c.conversationId,projectId:c.cloudProjectId,conversationRef:c.id,entityRevision:c.revision,
            localChanged,closure:c.closure??null,localKnown:!!(c.nativeObservation||c.projection?.semantic.kind==="classified"||
              ["completed","failed","interrupted"].includes(c.projection?.transport)||["COMPLETE","FAILURE"].includes(c.projection?.archive?.streamStatus)),
            localState:c.nativeObservation?.transport==="failed"||!c.nativeObservation&&(c.projection?.transport==="failed"||c.projection?.archive?.streamStatus==="FAILURE")?"failed":"complete",
            archiveBaseline,
            cachedAnswer:c.projection?{key:c.projection.answer?.key??null,source:c.projection.freshness,
              classified:c.projection.semantic.kind==="classified",reason:c.projection.semantic.reason,
              observedAt:c.projection.observedAt,archiveDigest:c.projection.archive?.canonicalSha256??null}:null};break;
        }
        case "liveObserve":{
          params(p,["target","detail","observedAt"]);if(!identity||!key(p.target?.threadId)||typeof p.observedAt!=="string"||
            !Number.isFinite(Date.parse(p.observedAt)))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.target.threadId),c=d.chat,x=p.detail;
          if(d.thread.lifecycle!=="open"||c.visibility!=="normal"||c.id!==p.target.conversationRef||c.revision!==p.target.entityRevision||
            c.conversationId!==x?.conversationId||c.cloudProjectId!==x.projectId)fail("REVISION_CONFLICT");
          if(!(x.streamStatus==="COMPLETE"||x.streamStatus==="FAILURE"&&x.payload?.is_read_only===true)||x.completeness!=="full"||x.temporary!==false||x.streaming!==false)fail("INVALID_PARAMS");
          assertEligible(x.payload,{...identity,conversationId:c.conversationId,projectId:c.cloudProjectId},{checkStreaming:false});
          function saveArchive(){
            if(!archiveStore)return {};
            if(!p.target.archiveBaseline)return {archiveSaved:false,archiveReason:"INDEX_UNAVAILABLE"};
            const saved=archiveStore.saveConversation(identity,x,check,{expectedCanonicalSha256:p.target.archiveBaseline.digest});
            check();return {archiveSaved:true,archiveDigest:saved.canonicalSha256,
              ...(!saved.derivedReady?{archiveReason:"ARCHIVE_INDEX_PENDING"}:{})};
          }
          const branch=validateTree(x.payload,x.conversationId),selected=selectAnswer(branch);
          if(x.payload?.is_read_only===true){
            const archived=saveArchive(),changed=rememberClosed(d,"read_only");
            result={changed,answerChecked:false,closed:true,...archived};break;
          }
          if(c.closure){result={changed:false,answerChecked:false,closed:true};break;}
          // Отдельный stream_status не привязан атомарно к ответу.
          // У единственной завершенной видимой реплики end_turn может отсутствовать.
          // Явно незавершенный turn не принимаем; несколько реплик разрешает selectAnswer.
          if(!selected.message||selected.message.status!=="finished_successfully"||
             !(selected.message.end_turn==null||selected.message.end_turn===true)){
            result={changed:false,answerChecked:false,closed:false,reason:selected.reason??
              (selected.message.status!=="finished_successfully"?"MESSAGE_NOT_FINISHED":"TURN_NOT_FINISHED")};break;
          }
          const projection=projectObservation({identity,catalog:catalogFor(d.effectivePolicy),observation:{
            conversationId:x.conversationId,projectId:x.projectId,payload:x.payload,eligible:true,temporary:false,
            completeness:"full",branchHeadId:x.payload.current_node,messageId:selected.message.id,textComplete:true,
            transport:"completed",observedAt:p.observedAt}});
          // Канонический архив и индекс потоков имеют разные транзакции.
          // Сначала сохраняем проверенный снимок, затем обновляем WSP.
          const archived=saveArchive();
          const prior=c.projection;
          if(prior?.freshness==="observed"&&JSON.stringify({...prior,observedAt:projection.observedAt})===JSON.stringify(projection)){
            result={changed:false,answerChecked:true,closed:false,...archived,...(projection.semantic.reason?{reason:projection.semantic.reason}:{})};break;
          }
          const next=tx(d.revision,{type:"ingest",projection});
          result={changed:next.revision!==d.revision,answerChecked:true,closed:false,...archived,...(projection.semantic.reason?{reason:projection.semantic.reason}:{})};break;
        }
        case "page":
          params(p,["offset","limit","revision","folderId","allFolders","includeHidden","status","unreadOnly","search","projectId","allProjects","sort","subfolders",...(Object.hasOwn(p,"kind")?["kind"]:[])]);
          result=workspace.page(p);break;
        case "rememberNative":{
          params(p,["threadId","conversationRef","transport","answer"]);
          if(!key(p.threadId)||!key(p.conversationRef))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId),c=d.chat;
          if(c.id!==p.conversationRef||d.thread.lifecycle!=="open"||c.visibility!=="normal"||c.availability==="unavailable")fail("ACTION_UNAVAILABLE");
          result={changed:tx(d.revision,{type:"native_observation",id:c.id,revision:c.revision,transport:p.transport,
            answer:p.answer,at:clock().toISOString()}).revision!==d.revision};break;
        }
        case "rememberContext":{
          params(p,["threadId","conversationRef",...(Object.hasOwn(p,"reason")?["reason"]:[])]);if(!key(p.threadId)||!key(p.conversationRef)||
            !["context_exhausted","read_only"].includes(p.reason??"context_exhausted"))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId);
          if(d.chat.id!==p.conversationRef||d.thread.lifecycle!=="open"||d.chat.visibility!=="normal")fail("ACTION_UNAVAILABLE");
          // Наблюдение renderer может только запретить продолжение, не разрешить его.
          result={changed:rememberClosed(d,p.reason??"context_exhausted")};break;
        }
        case "nativeArchiveChanged":{
          params(p,["conversationId"]);if(!key(p.conversationId))fail("INVALID_PARAMS");
          const item=reader?.lookup?.(p.conversationId);
          if(!item){result={changed:false};break;}
          const before=workspace.metadata().revision;
          const imported=importRows({workspace,reader,items:[item],guard:check});
          if(imported.errors.length)fail(imported.errors[0].code);
          result={changed:imported.workspaceRevision!==before};break;
        }
        case "nativeCatalog":{
          params(p,["items"]);if(!Array.isArray(p.items)||p.items.length<1||p.items.length>50||
            p.items.some(v=>!exact(v,["conversationId","projectId","title"])||!key(v.conversationId)||
              !(v.projectId===null||project(v.projectId))||!plainText(v.title,120)))fail("INVALID_PARAMS");
          const revision=workspace.metadata().revision;
          result={changed:tx(revision,{type:"native_catalog",items:p.items,at:clock().toISOString()}).revision!==revision};break;
        }
        case "nativeTargets":{
          params(p,[]);const targets=[];let offset=0,revision=null;
          do{
            const page=workspace.page({kind:"thread",offset,limit:50,revision});
            revision=page.revision;offset=page.nextOffset;
            for(const r of page.items)if(r.lifecycle==="open"&&r.visibility==="normal"&&r.availability!=="unavailable"){
              const {id,kind,conversationId,conversationRef,projectId,lifecycle,visibility,availability}=r;
              targets.push({id,kind,conversationId,conversationRef,projectId,lifecycle,visibility,availability});
            }
            if(targets.length>2000)fail("INDEX_LIMIT");
          }while(offset!==null);
          result={targets,pendingTransfers:workspace.pendingTransfers?.()??[]};break;
        }
        case "organization":{
          params(p,[]);
          const o=workspace.organization();
          // Список папок ограничен W03; передаем только метаданные.
          let archiveProjects=[];
          // Метаданные архива необязательны, локальные связи имеют приоритет.
          try{archiveProjects=reader?.projects?.()??[];}catch(e){if(e?.code==="SESSION_CHANGED")throw e;}
          result={...o,archiveProjects,metadata:workspace.metadata(),archiveConnected:!!reader,statuses:o.statuses??catalog.list().map(({id,label})=>({id,label}))};break;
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
        case "syncArchive":
          params(p,["start"]);if(!syncArchive)fail("ARCHIVE_NOT_CONNECTED");
          result=syncArchive(p.start);break;
        case "reclassify":
        case "import":
          params(p,["offset","revision"]);if(!reader)fail("ARCHIVE_NOT_CONNECTED");
          result=importArchivePage({workspace,reader,guard:check,offset:p.offset,revision:p.revision,limit:10,reclassify:action==="reclassify"});break;
        case "folderCreate":
          params(p,["revision","parentId","name",...(Object.hasOwn(p,"projectId")?["projectId"]:[])]);result=tx(p.revision,{type:"folder_create",id:makeId(),parentId:p.parentId,name:p.name,order:0,...(Object.hasOwn(p,"projectId")?{projectId:p.projectId}:{})});break;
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
          params(p,["revision","id","entityRevision","title","folderId","lifecycle",...(Object.hasOwn(p,"generation")?["generation"]:[])]);
          result=tx(p.revision,{type:"thread_update",id:p.id,revision:p.entityRevision,title:p.title,folderId:p.folderId,lifecycle:p.lifecycle,...(Object.hasOwn(p,"generation")?{generation:p.generation}:{})});break;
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
        case "nativeTransferPrepare":{
          params(p,["threadId","conversationRef","sourceUrl"]);if(!key(p.threadId)||!key(p.conversationRef))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId),id=makeId();
          const r=tx(d.revision,{type:"native_transfer_prepare",id,...p,at:clock().toISOString()});
          result={...r,id};break;
        }
        case "nativeTransferLink":{
          params(p,["id","threadId","conversationId","projectId","firstMessageId"]);
          if(!key(p.id)||!key(p.threadId)||!key(p.conversationId)||!key(p.firstMessageId)||
             !(p.projectId===null||project(p.projectId)))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId);
          const r=tx(d.revision,{type:"native_transfer_link",...p,at:clock().toISOString()});
          result={changed:r.revision!==d.revision};break;
        }
        case "continuationView":
          params(p,["threadId"]);if(!key(p.threadId))fail("INVALID_PARAMS");result=workspace.continuationView(p.threadId);break;
        case "transferContext":{
          params(p,["threadId","conversationRef"]);if(!key(p.threadId)||!key(p.conversationRef))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId),c=d.chat;
          if(c.id!==p.conversationRef||d.thread.lifecycle!=="open"||c.visibility!=="normal"||c.availability==="unavailable"||
             !c.closure&&c.projection?.transport==="generating")fail("CONTINUATION_UNAVAILABLE");
          result=reader?.transfer?.(c.conversationId,c.cloudProjectId)??null;break;
        }
        case "existingContinuation":{
          params(p,["threadId","conversationRef","targetId"]);
          if(!key(p.threadId)||!key(p.conversationRef)||!key(p.targetId))fail("INVALID_PARAMS");
          const d=workspace.detail("thread",p.threadId),v=workspace.continuationView(p.threadId);
          if(d.chat.id!==p.conversationRef||!v.available)fail("CONTINUATION_UNAVAILABLE");
          const target=workspace.continuationTarget(p.threadId,p.targetId),id=makeId(),at=clock().toISOString();
          if(target.revision!==d.revision)fail("REVISION_CONFLICT");
          // Связь уже существующих чатов, без утверждения, что капсула отправлена.
          result=workspace.transact({revision:d.revision,commands:[
            ...(v.draft?[{type:"capsule_discard",id:v.draft.id,threadId:p.threadId}]:[]),
            {type:"capsule_save",id,threadId:p.threadId,threadRevision:d.thread.revision,conversationRevision:d.chat.revision,
              answerKey:d.chat.projection?.answer?.key??null,reason:"historical",
              fields:{goal:"Связать существующее продолжение",decisions:"",done:"",remaining:"",constraints:"",next:"Продолжить работу"},
              sourceUrl:null,at},
            {type:"continuation_link",id,threadId:p.threadId,targetRef:target.ref,targetRevision:target.entityRevision,confirmed:true,at}
          ]});break;
        }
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
          params(p,["revision","kind","id","answerKey",...(Object.hasOwn(p,"nativeAnswer")?["nativeAnswer"]:[])]);
          if(!["chat","thread"].includes(p.kind)||!key(p.id))fail("INVALID_PARAMS");
          const d=workspace.detail(p.kind,p.id),c=d.chat;
          if(d.revision!==p.revision)fail("REVISION_CONFLICT");
          if(c.closure)fail("CONTINUATION_UNAVAILABLE");
          const a=c.projection?.answer,n=c.nativeObservation,w=n?.answer?.record,s=c.projection?.semantic;
          const native=Object.hasOwn(p,"nativeAnswer");
          const matching=n?.transport==="idle"&&!!w&&n.answer.messageId===a?.messageId&&["status","summary","next","progress"].every(k=>w[k]===s?.[k]);
          if(native){
            // Локальное наблюдение дает право только показать ручной шаблон.
            // Не подменяем архивный answerKey и не создаем ActionIntent.
            if(n?.transport!=="idle"||!w||!exact(p.nativeAnswer,["messageId","record"])||p.nativeAnswer.messageId!==n.answer.messageId||
              !exact(p.nativeAnswer.record,["wsp","status","summary","next","progress"])||
              !["wsp","status","summary","next","progress"].every(k=>p.nativeAnswer.record[k]===w[k]))fail("ANSWER_CHANGED");
          }else if(n&&!matching)fail("ANSWER_CHANGED");
          if((a?.key??null)!==p.answerKey)fail("ANSWER_CHANGED");
          const available=d.effectivePolicy.statuses;
          const entry=available.find(x=>x.id===(native&&!matching?w.status:c.override?c.override.status:c.projection?.semantic.status));
          const status=entry?.id??"unclassified";
          const template=renderTemplate(entry?.template??null,{title:d.thread?.title??c.title,url:chatUrl(c)});
          const eligible=c.availability!=="unavailable"&&c.visibility==="normal"&&(!d.thread||d.thread.lifecycle==="open")&&
            (native||!!a&&(c.projection?.freshness==="archive_only"&&c.projection.archive?.streamStatus!=="FAILURE"||c.projection?.transport==="completed"))&&!!entry;
          // Даже для архивного статуса только подсказка для ручного копирования.
          // Никогда не используем next модели как инструкцию/шаблон.
          result={status,label:entry?.label??"Не классифицирован",answerKey:a?.key??null,
            ...(native?{nativeAnswer:n.answer}:{}),freshness:native?"native_cache":c.projection?.freshness??"stale",url:chatUrl(c),kind:eligible?entry.kind:"open_chat",
            template:eligible?template:null,requiresDecision:!!entry?.requiresDecision,
            warning:native?"Шаблон по последнему локальному WSP. Проверь актуальный чат перед действием. Это только подготовка текста, не отправка.":"Проверь актуальный чат перед действием. Это только подготовка текста, не отправка.",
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
