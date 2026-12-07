"use strict";
const m=require("./archive-model.js");
const {assertEligible}=require("./eligibility.js");
const MAX_DELTA_BYTES=8*1024*1024;
const MAX_INITIAL_BYTES=m.MAX_BYTES;

// Только добавление к уже существующему полному снимку. Не подменяем
// историю снимком renderer, не удаляем старые ветки и не меняем старые реплики.
function appendNative({store,identity,selection,request,guard}){
  guard();
  if(!m.record(request)||!Array.isArray(request.nodes)||request.nodes.length<1||request.nodes.length>4096||
    typeof request.digest!=="string"||!/^[a-f0-9]{64}$/.test(request.digest)||
    Buffer.byteLength(JSON.stringify(request))>MAX_DELTA_BYTES)m.fail("INVALID_SELECTION");
  const entry=store.viewerSnapshotEntry(identity,m.hash(selection.conversationId)),prior=entry.snapshot;
  if(entry.canonicalSha256!==request.digest)m.fail("STALE_SNAPSHOT");
  if(prior.projectId!==selection.projectId)m.fail("PROJECT_MISMATCH");
  assertEligible(prior.payload,selection,{checkStreaming:false});
  assertEligible(request.context,selection,{checkStreaming:false});
  const payload=JSON.parse(JSON.stringify(prior.payload)),mapping=payload.mapping;
  const anchor=payload.current_node;
  // Ветка должна продолжать именно сохраненную активную ветку.
  if(request.anchor!==anchor||!mapping[anchor])m.fail("PARTIAL_HISTORY");
  if(request.context.is_read_only===true)payload.is_read_only=true;
  const nodes=request.nodes,ids=new Set(Object.values(mapping).map(n=>n.message?.id).filter(Boolean));
  let parent=anchor,visible=false;
  for(let i=0;i<nodes.length;i++){
    const n=nodes[i];
    if(!m.record(n)||typeof n.id!=="string"||!n.id||n.id.startsWith("paginated-root:")||Object.hasOwn(mapping,n.id)||
       n.parent!==parent||!Array.isArray(n.children)||!(n.message===null||m.record(n.message)))m.fail("PARTIAL_HISTORY");
    if(n.message){
      if(typeof n.message.id!=="string"||ids.has(n.message.id)||n.message.status==="in_progress"||
        !m.record(n.message.author)||typeof n.message.author.role!=="string")m.fail("STREAMING_OR_UNKNOWN");
      ids.add(n.message.id);visible=visible||m.visibleMessage(n.message);
    }
    const next=nodes[i+1]?.id;
    if(next!==undefined&&!n.children.includes(next))m.fail("PARTIAL_HISTORY");
    // Не утверждаем, что получены непоказанные боковые ветки.
    mapping[parent].children.push(n.id);
    Object.defineProperty(mapping,n.id,{value:{id:n.id,parent,children:[],message:n.message},enumerable:true,writable:true,configurable:true});
    parent=n.id;
  }
  if(parent!==request.head||!visible)m.fail("PARTIAL_HISTORY");
  payload.current_node=parent;
  m.validateTree(payload,selection.conversationId);
  guard();
  return store.saveConversation(identity,{conversationId:selection.conversationId,projectId:selection.projectId,
    completeness:"full",temporary:false,streaming:false,revisionTrusted:false,revision:null,captureSource:"native-cache-append",payload},
    guard,{expectedCanonicalSha256:request.digest});
}
function autoTargets(store,identity){
  const index=store.viewerIndex(identity);
  return Object.values(index.conversations).slice(0,10000).map(x=>({conversationId:m.id(x.conversationId),
    projectId:x.projectId??null,digest:x.canonicalSha256??null}));
}
function autoBaseline(store,identity,selection){
  const entry=store.viewerSnapshotEntry(identity,m.hash(selection.conversationId));
  if(entry.snapshot.projectId!==selection.projectId)m.fail("PROJECT_MISMATCH");
  assertEligible(entry.snapshot.payload,selection,{checkStreaming:false});
  return {digest:entry.canonicalSha256,head:entry.snapshot.payload.current_node};
}
// Первичная запись только при отсутствии канонического снимка. CAS под
// общим lock защищает ручное/массовое сохранение, даже если индекс устарел.
function createNative({store,identity,selection,request,guard}){
  guard();
  if(!m.record(request)||Object.keys(request).length!==2||request.digest!==null||
     !m.record(request.payload)||Buffer.byteLength(JSON.stringify(request))>MAX_INITIAL_BYTES)m.fail("INVALID_SELECTION");
  const payload=request.payload;
  if(payload.is_temporary_chat!==false||payload.is_do_not_remember!==false||payload.history_off!==false)m.fail("TEMPORARY_OR_UNKNOWN");
  assertEligible(payload,selection);
  const branch=m.validateTree(payload,selection.conversationId);
  const ids=new Set();
  for(const n of Object.values(payload.mapping)){
    if(n.isOptimistic===true||n.message?.status==="in_progress"||n.message?.metadata?.isOptimistic===true||
       n.message?.metadata?.clientOnlyMessage!=null)m.fail("STREAMING_OR_UNKNOWN");
    if(n.message){if(ids.has(n.message.id))m.fail("INVALID_MESSAGE");ids.add(n.message.id);}
  }
  if(!branch.some(n=>m.visibleMessage(n.message)&&n.message.author.role==="user"))m.fail("PARTIAL_HISTORY");
  guard();
  return store.saveConversation(identity,{conversationId:selection.conversationId,projectId:selection.projectId,
    completeness:"full",temporary:false,streaming:false,revisionTrusted:false,revision:null,captureSource:"native-cache-initial",payload},
    guard,{expectedCanonicalSha256:null});
}
function saveNative(args){return args.request?.digest===null?createNative(args):appendNative(args);}
module.exports={appendNative,createNative,saveNative,autoTargets,autoBaseline,MAX_DELTA_BYTES,MAX_INITIAL_BYTES};
