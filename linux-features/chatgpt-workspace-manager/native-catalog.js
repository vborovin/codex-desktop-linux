"use strict";
// Только подтвержденные обычные беседы. Диагностика не содержит ID, текста или токенов.
function discoverNativeChats({scope,selectors,get=scope.get.bind(scope),pathname="",diagnose=()=>{}}){
  if(!selectors.regular||!selectors.recent){diagnose("SELECTORS_UNAVAILABLE");return [];}
  const valid=v=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
  const recent=get(selectors.recent),route=pathname.match(/^\/(?:g\/(g-p-[a-zA-Z0-9_-]+)\/)?c\/([a-zA-Z0-9_-]+)\/?$/);
  const items=new Map(),keys=new Set([...(Array.isArray(recent)?recent.slice(0,100):[]),...(route?[route[2]]:[])]);
  if(!keys.size)diagnose("NO_ACTIVE_CHAT");
  for(const k of keys){
    const active=k===route?.[2],report=code=>{if(active||!route)diagnose(code);};
    try{
      const id=get(selectors.serverId,k);
      if(!valid(id)||get(selectors.serverId,id)!==id){report("SERVER_ID_UNKNOWN");continue;}
      const p=scope.query?.getData(selectors.query,id);
      if(p&&p.conversation_id!==id){report("CACHE_ID_MISMATCH");continue;}
      const rawProject=typeof p?.gizmo_id==="string"&&p.gizmo_id.startsWith("g-p-")?p.gizmo_id:null;
      const projectId=get(selectors.projectId,id)??rawProject;
      if(active&&route[1]&&route[1]!==projectId){report("PROJECT_MISMATCH");continue;}
      const loaded=get(selectors.loaded,id)===true;
      if(!loaded&&!p){report("CHAT_NOT_LOADED");continue;}
      const draft=selectors.draftInfo?get(selectors.draftInfo,id):null,temp=selectors.temporary?get(selectors.temporary,id):false;
      if(temp===true||draft?.isTemporaryChat===true||p?.is_temporary_chat===true||p?.is_temporary||p?.is_ephemeral||
        get(selectors.hidden,id)!==false||get(selectors.noRemember,id)!==false||p?.history_off||p?.is_do_not_remember){report("PRIVATE_OR_TEMPORARY");continue;}
      if(!(get(selectors.regular,id)===true||draft?.isTemporaryChat===false||p?.is_temporary_chat===false)){report("CHAT_TYPE_UNKNOWN");continue;}
      if(projectId!==null&&!/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(projectId)){report("PROJECT_UNKNOWN");continue;}
      const origin=get(selectors.origin,id)??p?.conversation_origin??null;
      if(typeof origin!=="string"&&origin!==null||["tpp","flora"].includes(origin)||p&&(
        ["tpp","flora"].includes(p.conversation_origin)||p.owner?.user_id!=null&&p.owner.user_id!==get(selectors.user)||
        p.context_scopes!=null&&(!Array.isArray(p.context_scopes)||p.context_scopes.some(x=>x!=="GLOBAL"))||
        ((typeof p.gizmo_id==="string"&&p.gizmo_id.startsWith("g-p-"))?p.gizmo_id:null)!==projectId)){report("INELIGIBLE_CONTEXT");continue;}
      const rawTitle=get(selectors.title,id)??p?.title;
      const title=Array.from((typeof rawTitle==="string"?rawTitle:"").replace(/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu," ").trim()).slice(0,120).join("")||"Новая беседа";
      items.set(id,{conversationId:id,projectId,title});report("DISCOVERED");
    }catch{report("CACHE_SELECTOR_ERROR");}
  }
  return [...items.values()];
}
module.exports={discoverNativeChats};
