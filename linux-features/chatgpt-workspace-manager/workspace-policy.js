"use strict";
const {fail,hash,record}=require("../chatgpt-local-history/archive-model.js");
const {createStatusCatalog,plainText,statusId}=require("./status-catalog.js");
const base=createStatusCatalog(),copy=x=>JSON.parse(JSON.stringify(x));
const exact=(v,k)=>record(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const scopeKey=(scope,id)=>scope+":"+String(id);
const reserved=new Set(["needs_context","completed"]);
const token=/\{\{(thread\.title|conversation\.url)\}\}/g;
const blank=()=>({statuses:[],templates:[],automationDisabled:false,maxContinuations:null});
function validTemplate(text){
  return typeof text==="string"&&text.length<=1000&&text.trim().length>0&&text.split("\n").every(s=>plainText(s,1000,{nonempty:false}))&&
    !/[{}]/.test(text.replace(token,""));
}
function validatePolicy(p){
  if(!exact(p,["statuses","templates","automationDisabled","maxContinuations"])||typeof p.automationDisabled!=="boolean"||
    !(p.maxContinuations===null||Number.isInteger(p.maxContinuations)&&p.maxContinuations>=0&&p.maxContinuations<=5)||
    !Array.isArray(p.templates)||p.templates.length>74||Buffer.byteLength(JSON.stringify(p))>12000)fail("INVALID_POLICY");
  try{createStatusCatalog(p.statuses);}catch{fail("INVALID_POLICY");}
  const keys=new Set();
  for(const t of p.templates){
    if(!exact(t,["status","text"])||!statusId(t.status)||reserved.has(t.status)||keys.has(t.status)||
      !(base.has(t.status)||t.status.startsWith("custom."))||!(t.text===null||validTemplate(t.text)))fail("INVALID_POLICY");
    keys.add(t.status);
  }
  return p;
}
// Проектная политика привязана к облачному ID, а не к имени или папке.
const projectId=v=>typeof v==="string"&&/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(v);
function folderChain(ix,id){
  const chain=[];let f=id;
  while(f!==null){const x=ix.folders.get(f);if(!x||chain.length>=16)fail("INVALID_POLICY_SCOPE");chain.unshift(["folder",f]);f=x.parentId;}
  chain.unshift(["global",null]);return chain;
}
function projectChain(ix,id){
  return [...folderChain(ix,ix.projects.get(id)?.folderId??null),["project",id]];
}
function chatChain(ix,c,t=null){
  const folder=t?t.folderId:c.folderId, f=ix.folders.get(folder);
  let chain;
  if(projectId(c.cloudProjectId)){
    chain=projectChain(ix,c.cloudProjectId);
    if(f?.projectId===c.cloudProjectId)chain.push(...folderChain(ix,folder).slice(1));
    else if(f&&!f.projectId){
      // Старые папки сохраняют прежний приоритет перед проектом.
      const legacy=folderChain(ix,folder).slice(1),project=chain.pop();
      for(const entry of legacy)if(!chain.some(x=>x[0]===entry[0]&&x[1]===entry[1]))chain.push(entry);
      chain.push(project);
    }
  }else chain=folderChain(ix,f?.projectId?null:folder);
  if(t)chain.push(["thread",t.id]);
  return chain;
}
function scopeChain(ix,scope,id){
  if(scope==="global"){if(id!==null)fail("INVALID_POLICY_SCOPE");return [["global",null]];}
  // Допускаем настройку проекта из локального каталога архивов до импорта бесед.
  if(scope==="project"){
    if(!projectId(id))fail("INVALID_POLICY_SCOPE");
    return projectChain(ix,id);
  }
  if(scope==="folder"){const f=ix.folders.get(id);if(!f)fail("INVALID_POLICY_SCOPE");return f.projectId?[...projectChain(ix,f.projectId),...folderChain(ix,id).slice(1)]:folderChain(ix,id);}
  if(scope==="thread"){
    const t=ix.threads.get(id);if(!t)fail("INVALID_POLICY_SCOPE");
    return chatChain(ix,ix.chats.get(t.activeConversationRef),t);
  }
  fail("INVALID_POLICY_SCOPE");
}
function makeResolver(s,ix){
  const map=new Map((s.policies??[]).map(x=>[scopeKey(x.scope,x.id),x.policy])),cache=new Map();
  function resolveChain(chain){
    const k=JSON.stringify(chain);if(cache.has(k))return cache.get(k);
    const defs=new Map(),templates=new Map(),sources=new Map();
    let automationDisabled=false,maxContinuations=5;
    for(const [kind,key] of chain){
      const p=map.get(scopeKey(kind,key));if(!p)continue;
      for(const v of p.statuses)defs.set(v.id,v);
      for(const t of p.templates){templates.set(t.status,t.text);sources.set(t.status,{scope:kind,id:key});}
      automationDisabled||=p.automationDisabled;
      if(p.maxContinuations!==null)maxContinuations=Math.min(maxContinuations,p.maxContinuations);
    }
    let catalog;try{catalog=createStatusCatalog([...defs.values()]);}catch{fail("POLICY_LIMIT");}
    const statuses=catalog.list().map(x=>{
      const template=templates.has(x.id)?templates.get(x.id):x.action.template;
      return {id:x.id,label:x.label,description:x.description,template,source:sources.get(x.id)??null,
        kind:template!==null?"prepare_message":x.action.kind==="prepare_message"?"open_chat":x.action.kind,
        requiresDecision:x.action.requiresDecision||x.id.startsWith("custom."),automatic:false};
    });
    const result={statuses,automationDisabled,maxContinuations,digest:hash(JSON.stringify([statuses,automationDisabled,maxContinuations]))};
    cache.set(k,result);return result;
  }
  function resolve(scope,id){return resolveChain(scopeChain(ix,scope,id));}
  function forChat(c,thread=null){return resolveChain(chatChain(ix,c,thread));}
  function forArchive(row){
    const c=ix.chats.get(hash(JSON.stringify([s.owner,row.conversationId])));
    const thread=c?ix.threads.get(ix.members.get(c.id)):null;
    return forChat({folderId:c?.folderId??null,cloudProjectId:row.projectId},thread??null);
  }
  return {resolve,forChat,forArchive,own:(scope,id)=>copy(map.get(scopeKey(scope,id))??blank())};
}
function validatePolicies(s,ix){
  const list=s.policies??[];
  if(!Array.isArray(list)||list.length>512||Buffer.byteLength(JSON.stringify(list))>1024*1024)fail("POLICY_LIMIT");
  const seen=new Set(),ids=new Set();
  for(const x of list){
    if(!exact(x,["scope","id","policy"]))fail("INVALID_POLICY");
    scopeChain(ix,x.scope,x.id);const k=scopeKey(x.scope,x.id);if(seen.has(k))fail("INVALID_POLICY");seen.add(k);
    validatePolicy(x.policy);for(const v of x.policy.statuses)ids.add(v.id);
  }
  if(ids.size>256)fail("POLICY_LIMIT");
  if(!list.length)return;
  const resolver=makeResolver(s,ix);resolver.resolve("global",null);
  for(const id of ix.folders.keys())resolver.resolve("folder",id);
  for(const x of list)if(x.scope==="project")resolver.resolve("project",x.id);
  for(const id of ix.threads.keys())resolver.resolve("thread",id);
  // Свободные беседы могут иметь собственную папку, отличную от папки проекта.
  for(const c of ix.chats.values())if(!ix.members.has(c.id))resolver.forChat(c);
}
function catalogFor(effective){
  return createStatusCatalog(effective.statuses.filter(x=>x.id.startsWith("custom.")).map(({id,label,description})=>({id,label,description})));
}
function renderTemplate(text,{title,url}){
  if(text===null)return null;
  let missing=false;
  const out=text.replace(token,(_m,k)=>{const v=k==="thread.title"?title:url;if(typeof v!=="string"||!plainText(v,1024)){missing=true;return "";}return v;});
  return missing||out.length>4096?null:out;
}
module.exports={blank,validatePolicy,validatePolicies,makeResolver,catalogFor,renderTemplate,scopeKey};
