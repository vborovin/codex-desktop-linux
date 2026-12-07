"use strict";

const {createCloudAdapter}=require("../chatgpt-local-history/cloud-adapter.js");
const {assertEligible}=require("../chatgpt-local-history/eligibility.js");

// Renderer выбирает только зарегистрированный активный WorkThread.
// Сеть работает в Main, публикация проекции - в worker при получении результата.
function createLiveReader({store,client,fetchResponse,identity,lifetime,guard,throttle,clock=Date.now,makeAdapter=createCloudAdapter}){
  const cache=new Map();
  let adapter=null,projectsReady=false,closed=false,job=null;
  function check(signal){if(closed)throw Object.assign(Error("SESSION_CHANGED"),{code:"SESSION_CHANGED"});guard();signal?.throwIfAborted();}
  function result(target,state,extra={}){
    return {ok:true,result:{threadId:target.threadId,conversationRef:target.conversationRef,state,checkedAt:clock(),
      answerChecked:false,changed:false,...extra}};
  }
  async function read(target,signal,phase){
    let status=null;
    try{
      check(signal);
      adapter??=makeAdapter({client,fetchResponse,identity,lifetime,
        // Для чтения статуса старые in_progress в других ветках не блокируют
        // запрос. Актуальная реплика проверяется отдельно в worker.
        assertEligible:(payload,selection)=>assertEligible(payload,selection,{checkStreaming:false}),clock});
      if(target.projectId!==null&&!projectsReady){phase("projects");await adapter.refreshProjects(signal);check(signal);projectsReady=true;}
      phase("status");
      status=await adapter.getStreamStatus(target.conversationId,{projectId:target.projectId},signal);check(signal);
      if(status==="IS_STREAMING")return result(target,"generating");
      if(!["COMPLETE","FAILURE"].includes(status))return result(target,"unknown",{reason:"STREAM_STATUS_UNKNOWN"});
      // Только начальное разрешение неизвестного состояния, без периодической сверки.
      phase("history");
      const detail=await adapter.getConversation(target.conversationId,{projectId:target.projectId,forceFull:true},signal);
      check(signal);
      if(detail.streamStatus==="FAILURE"&&detail.payload?.is_read_only!==true)return result(target,"failed");
      if(!["COMPLETE","FAILURE"].includes(detail.streamStatus))return result(target,"unknown",{reason:"STREAM_STATUS_UNKNOWN"});
      // Полный ответ не возвращается в renderer. Доверенный worker сохраняет
      // канонический снимок и обновляет проекцию при получении результата.
      return {detail,observedAt:new Date(clock()).toISOString()};
    }catch(error){
      const http=error?.status,code=error?.code;
      if(http===429||http===503){
        const wait=Math.max(http===429?60000:30000,Number.isFinite(error.retryAfterMs)?error.retryAfterMs:0);
        throttle.until=Math.max(throttle.until,clock()+wait);adapter?.slowDown?.();
        check(signal);
        return result(target,"cooldown",{retryAt:throttle.until});
      }
      check(signal);
      if(code==="STREAMING_ACTIVE")return result(target,"generating");
      if(http===401||http===403||code==="ACCOUNT_CHANGED")return {ok:false,code:"AUTH_UNAVAILABLE"};
      const reason=["STREAM_STATUS_UNKNOWN","STREAM_STATUS_UNAVAILABLE","INELIGIBLE_PROJECT","STREAMING_OR_UNKNOWN","PAYLOAD_LIMIT","FETCH_TIMEOUT","FETCH_FAILED","PARTIAL_HISTORY","INELIGIBLE_CONTEXT","INELIGIBLE_OWNER","PROJECT_MISMATCH"].includes(code)?code:"FETCH_FAILED";
      if(status==="COMPLETE")return result(target,"complete",{reason});
      return result(target,"unknown",{reason});
    }finally{throttle.until=Math.max(throttle.until,clock()+3000);}
  }
  async function step(params){
    check();
    if(!params||Object.keys(params).length!==1||typeof params.threadId!=="string"||!/^[a-zA-Z0-9_-]{1,128}$/.test(params.threadId))
      return {ok:false,code:"INVALID_PARAMS"};
    if(job)return {ok:false,code:"BUSY"};
    const r=await store.invoke("liveTarget",{threadId:params.threadId});check();
    if(!r.ok)return r;
    const target=r.result,now=clock();
    if(target.closure)return result(target,"closed",{changed:!!target.localChanged});
    // Известный локальный результат не требует даже stream_status.
    if(target.localKnown)return result(target,target.localState??"complete",{changed:!!target.localChanged,source:target.cachedAnswer?.source,
      answerKey:target.cachedAnswer?.key??null,reason:target.cachedAnswer?.reason??undefined});
    const prior=cache.get(target.conversationRef);
    if(prior)return {ok:true,result:{...prior,changed:!!target.localChanged}};
    if(typeof fetchResponse!=="function")return {ok:false,code:"AUTH_UNAVAILABLE"};
    if(now<throttle.until)return result(target,"cooldown",{retryAt:throttle.until,changed:!!target.localChanged});
    throttle.until=now+3000;
    const current={target,abort:new AbortController(),done:false,value:null,cancelled:false,phase:"status",startedAt:now};
    job=current;
    current.promise=read(target,current.abort.signal,value=>{current.phase=value;}).then(value=>{if(!current.cancelled)current.value=value;},
      ()=>{if(!current.cancelled)current.value={ok:false,code:"SESSION_CHANGED"};}).finally(()=>{
      current.done=true;if(current.cancelled&&job===current)job=null;
    });
    return result(target,"checking",{changed:!!target.localChanged,phase:current.phase,startedAt:current.startedAt});
  }
  async function poll(params){
    check();
    if(!params||Object.keys(params).length)return {ok:false,code:"INVALID_PARAMS"};
    const current=job;
    if(!current)return {ok:true,result:{state:"idle"}};
    const {target}=current;
    if(!current.done)return result(target,"checking",{phase:current.phase,startedAt:current.startedAt});
    let retryArchive=false;
    try{
      if(current.cancelled)return {ok:true,result:{state:"idle"}};
      const value=current.value;
      if(!value?.detail){
        if(value?.ok&&["generating","complete","failed","closed"].includes(value.result?.state))cache.set(target.conversationRef,value.result);
        return value??{ok:false,code:"SESSION_CHANGED"};
      }
      // Пользователь мог открыть настройки и оставить результат на паузе.
      // Не выдаем старый снимок за только что полученное наблюдение.
      if(clock()-Date.parse(value.observedAt)>30000)return result(target,"unknown",{reason:"STALE_SNAPSHOT"});
      const applied=await store.invoke("liveObserve",{target,detail:value.detail,observedAt:value.observedAt});check(current.abort.signal);
      if(!applied.ok){
        // Не скачиваем ответ повторно, пока другой writer заканчивает запись.
        if((applied.code==="ARCHIVE_BUSY"||applied.code==="BUSY")&&(current.archiveRetries??0)<3){
          current.archiveRetries=(current.archiveRetries??0)+1;
          retryArchive=true;current.phase="archive";
          return result(target,"checking",{phase:"archive",startedAt:current.startedAt});
        }
        const failed=result(target,"complete",{reason:applied.code});cache.set(target.conversationRef,failed.result);return failed;
      }
      const {closed:readOnly,answerChecked,changed,reason,archiveSaved,archiveReason}=applied.result,state=readOnly?"closed":"complete";
      const completed=result(target,state,{answerChecked,reason,archiveSaved,archiveReason,changed});
      cache.set(target.conversationRef,completed.result);return completed;
    }finally{if(job===current&&!retryArchive)job=null;}
  }
  function cancel(){
    if(job){job.cancelled=true;job.value=null;job.abort.abort();if(job.done)job=null;}
  }
  return {step,poll,cancel,revoke(){closed=true;cancel();cache.clear();}};
}
module.exports={createLiveReader};
