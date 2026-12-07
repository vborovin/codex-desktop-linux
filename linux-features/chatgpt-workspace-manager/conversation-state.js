"use strict";

const m=require("../chatgpt-local-history/archive-model.js");
const {parseWorkStatus,PARSER_VERSION,MAX_TEXT_BYTES}=require("./work-status.js");
const {createStatusCatalog}=require("./status-catalog.js");
const TRANSPORT=Object.freeze(["unknown","idle","generating","completed","failed","interrupted","unavailable"]);
const defaultCatalog=createStatusCatalog();
const hash64=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const time=v=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const empty=(reason,kind="unsupported_content")=>({kind,reason,status:"unclassified",parserVersion:PARSER_VERSION,
  summary:null,next:null,progress:null});
const semantic=r=>r.kind==="classified"?{kind:r.kind,reason:null,status:r.status,parserVersion:r.parserVersion,
  summary:r.record.summary,next:r.record.next,progress:r.record.progress}:empty(r.reason,r.kind);

function ownerKey(identity){return m.hash(JSON.stringify(["workspace-v1",m.id(identity.accountId),m.id(identity.userId)]));}
function permitted(payload,projectId,identity,{archiveOnly=false}={}){
  if(payload.is_temporary_chat===true||payload.is_temporary===true||payload.is_ephemeral===true||
    payload.history_off===true||payload.is_do_not_remember===true||(!archiveOnly&&payload.is_read_only===true)||
    ["tpp","flora"].includes(payload.conversation_origin)||
    (payload.context_scopes!=null&&(!Array.isArray(payload.context_scopes)||payload.context_scopes.some(scope=>scope!=="GLOBAL")))||
    (payload.owner?.user_id!=null&&payload.owner.user_id!==identity.userId)||
    (typeof payload.gizmo_id==="string"&&payload.gizmo_id.startsWith("g-p-")&&payload.gizmo_id!==projectId))
    m.fail("INELIGIBLE_CONTEXT");
}
// Не читаем скрытые сообщения и инструментальные ответы. После последнего user
// допускается одна видимая реплика assistant либо явно финальная последняя
// реплика после промежуточных ответов. Не склеиваем разные реплики.
function selectAnswer(branch){
  let user=null,answers=[],duplicate=false;
  const ids=new Set();
  for(const node of branch){
    const msg=node.message;
    if(!m.visibleMessage(msg))continue;
    if(ids.has(msg.id))duplicate=true;
    ids.add(msg.id);
    if(msg.author.role==="user"){user=msg;answers=[];}
    else answers.push(msg);
  }
  if(duplicate)return {reason:"AMBIGUOUS_MESSAGE_ID"};
  if(!user)return {reason:"NO_USER_TURN"};
  if(!answers.length)return {reason:"NO_CURRENT_ANSWER"};
  if(answers.length!==1){
    const last=answers.at(-1);
    if(last.status!=="finished_successfully"||last.end_turn!==true||
      answers.slice(0,-1).some(a=>a.end_turn===true))return {reason:"AMBIGUOUS_ASSISTANT_TURN"};
  }
  return {message:answers.at(-1),userMessageId:user.id};
}
function withinLimit(text){return text.length<=MAX_TEXT_BYTES&&Buffer.byteLength(text)<=MAX_TEXT_BYTES;}
function textProjection(message){
  const c=message.content,f=message.metadata?.model_dil_v2;
  let plain=null;
  const hasParts=m.record(c)&&["text","multimodal_text"].includes(c.content_type)&&Array.isArray(c.parts);
  if(hasParts&&c.parts.length&&c.parts.every(p=>typeof p==="string")){
    let bytes=0;
    for(const part of c.parts){bytes+=Buffer.byteLength(part)+2;if(bytes>MAX_TEXT_BYTES+2)return {reason:"TEXT_LIMIT"};}
    // Та же граница частей, что в локальном viewer; не склеиваем слова.
    plain=c.parts.join("\n\n");
  }
  if(f!=null){
    if(f.fallbackMarkdownVersion!==1||typeof f.fallbackMarkdown!=="string"||!f.fallbackMarkdown.trim())
      return {reason:"UNSUPPORTED_FALLBACK"};
    const fallback=f.fallbackMarkdown;
    if(!withinLimit(fallback))return {reason:"TEXT_LIMIT"};
    if(plain!==null&&plain.trim()&&plain.replace(/\r\n/g,"\n")!==fallback.replace(/\r\n/g,"\n")){
      // DIL и Markdown могут отличаться оформлением или опускать блок кода.
      // Сопоставляем именно WSP, а не весь текст. Каталог применяется позже,
      // чтобы даже неизвестный пользовательский статус участвовал в сравнении.
      const parse=text=>parseWorkStatus({text,role:"assistant",visible:true,complete:true,truncated:false},
        {catalog:{has:()=>true}});
      const a=parse(plain),b=parse(fallback);
      if(a.kind==="classified"&&b.kind==="missing")return {text:plain,format:"text_parts"};
      if(b.kind==="classified"&&a.kind==="missing")return {text:fallback,format:"fallback_markdown"};
      if(a.kind==="classified"&&b.kind==="classified"&&JSON.stringify(a.record)===JSON.stringify(b.record))
        return {text:fallback,format:"fallback_markdown"};
      if(a.kind==="missing"&&b.kind==="missing")return {text:fallback,format:"fallback_markdown"};
      // Два разных блока или поврежденный конкурирующий блок не выбираем.
      return {reason:"CONFLICTING_TEXT_PROJECTIONS"};
    }
    return {text:fallback,format:"fallback_markdown"};
  }
  if(plain===null)return {reason:"UNSUPPORTED_CONTENT"};
  if(!withinLimit(plain))return {reason:"TEXT_LIMIT"};
  return {text:plain,format:"text_parts"};
}
function baseProjection({identity,conversationId,projectId,payload,observedAt,freshness,transport,archive}){
  return {ownerKey:ownerKey(identity),conversationId,projectId,title:m.titleText(payload.title),branchHeadId:payload.current_node,
    observedAt,freshness,transport,archive,answer:null,semantic:empty("NO_CURRENT_ANSWER"),actionable:false};
}
function classify(base,branch,catalog,{allowClassification=true,reason="UNCONFIRMED_TEXT",expectedMessageId=null,complete=true}={}){
  const selected=selectAnswer(branch);
  if(!selected.message)return {...base,semantic:empty(selected.reason)};
  const msg=selected.message;
  if(expectedMessageId!==null&&expectedMessageId!==msg.id)return {...base,semantic:empty("ANSWER_MISMATCH")};
  const text=textProjection(msg);
  if(!Object.hasOwn(text,"text"))return {...base,semantic:empty(text.reason)};
  const textDigest=m.hash(text.text.replace(/\r\n/g,"\n"));
  const answer={messageId:msg.id,userMessageId:selected.userMessageId,textDigest,format:text.format,
    // Ключ не меняется только из-за повторного сохранения архива или версии парсера.
    key:m.hash(JSON.stringify([base.ownerKey,base.conversationId,base.projectId,base.branchHeadId,selected.userMessageId,msg.id,textDigest]))};
  const value=allowClassification?semantic(parseWorkStatus({text:text.text,role:"assistant",visible:true,complete,truncated:false},{catalog})):empty(reason);
  return {...base,answer,semantic:value};
}
function projectArchive({identity,key,entry,catalog=defaultCatalog}){
  if(!hash64(key)||!hash64(entry?.canonicalSha256))m.fail("INVALID_ARCHIVE_ENTRY");
  const s=m.validateSnapshot(entry.snapshot,m.identityKey(identity),key);
  permitted(s.payload,s.projectId,identity,{archiveOnly:true});
  const branch=m.validateTree(s.payload,s.conversationId);
  const base=baseProjection({identity,conversationId:s.conversationId,projectId:s.projectId,payload:s.payload,
    observedAt:s.capturedAt,freshness:"archive_only",transport:"unknown",
    archive:{key,canonicalSha256:entry.canonicalSha256,streamStatus:s.streamStatus??null}});
  // COMPLETE был получен отдельно от дерева и не связан с конкретным turn.
  // FAILURE блокирует классификацию, но не доказывает ошибку выбранного turn.
  const selected=selectAnswer(branch).message;
  const nativeFinal=!["native-cache-append","native-cache-initial"].includes(s.captureSource)||selected?.status==="finished_successfully"&&(selected.end_turn==null||selected.end_turn===true);
  return classify(base,branch,catalog,{allowClassification:s.streamStatus!=="FAILURE"&&nativeFinal,
    reason:nativeFinal?"ARCHIVE_STREAM_FAILURE":"TURN_NOT_COMPLETED"});
}
// Контракт будущего доверенного адаптера, не IPC и не источник live_verified.
// Передача флагов из renderer запрещена. Пока нет подтвержденного upstream lifecycle,
// даже успешный normalized event не разрешает живые действия.
function projectObservation({identity,observation:o,catalog=defaultCatalog}){
  if(!m.record(o)||o.eligible!==true||o.temporary!==false||o.completeness!=="full"||
     !TRANSPORT.includes(o.transport)||!time(o.observedAt)||
     !(o.projectId===null||typeof o.projectId==="string")||!m.record(o.payload)||
     o.branchHeadId!==o.payload.current_node||typeof o.textComplete!=="boolean")m.fail("INVALID_OBSERVATION");
  m.id(o.conversationId);if(o.projectId!==null)m.id(o.projectId);
  permitted(o.payload,o.projectId,identity);
  const branch=m.validateTree(o.payload,o.conversationId);
  const base=baseProjection({identity,conversationId:o.conversationId,projectId:o.projectId,payload:o.payload,
    observedAt:o.observedAt,freshness:"observed",transport:o.transport,archive:null});
  if(o.transport!=="completed")return {...base,semantic:empty("TURN_NOT_COMPLETED")};
  if(typeof o.messageId!=="string"||!o.messageId.trim()||!o.textComplete)
    return {...base,semantic:empty("UNCONFIRMED_TEXT")};
  return classify(base,branch,catalog,{expectedMessageId:o.messageId,complete:o.textComplete});
}
module.exports={TRANSPORT,ownerKey,selectAnswer,textProjection,projectArchive,projectObservation};
