"use strict";
const nativeNavigation=require("../../scripts/patches/lib/community-navigation.js");
const {rspackModules,moduleRequireBindings}=require("../../scripts/patches/lib/general-settings.js");
const ID="[A-Za-z_$][\\w$]*";
function nativeObservationContract(source,c=nativeNavigation.navigationContract(source)){
  if(!c)return null;
  const owner=rspackModules(source).find(m=>m.end-1===c.end);
  if(!owner)return null;
  const body=source.slice(owner.start,owner.end),bindings=moduleRequireBindings(body,owner.params[2]);
  const indicator=[...body.matchAll(new RegExp('function ('+ID+')\\(('+ID+'),('+ID+')\\)\\{switch\\(\\2\\)\\{case"active-async-turn":case"active-tpp-turn":case"streaming":return\\{type:"loading",unread:\\3\\};case"error":return\\{type:"error",unread:\\3\\};case"idle":return\\{type:"idle",unread:\\3\\}',"g"))];
  if(indicator.length!==1)return null;
  const name=indicator[0][1];
  const rows=[...body.matchAll(new RegExp("(?=("+ID+")=\\(0,("+ID+")\\.("+ID+")\\)\\(("+ID+")\\.("+ID+"),("+ID+")\\),("+ID+")=\\(0,\\2\\.\\3\\)\\(("+ID+")\\.("+ID+"),\\6\\))","g"))].filter(m=>{
    const tail=body.slice(m.index,m.index+1400);
    return tail.includes("="+name+"("+m[1]+","+m[7]+")")&&tail.includes("conversation_origin");
  });
  if(rows.length!==1)return null;
  const r=rows[0],root=r[4];
  const start=body.lastIndexOf("function ",r.index),before=body.slice(start,r.index);
  const server=[...before.matchAll(new RegExp("("+ID+")=\\(0,"+r[2]+"\\."+r[3]+"\\)\\("+root+"\\.("+ID+"),"+r[6]+"\\)","g"))];
  const tail=body.slice(r.index,r.index+1400);
  const serverId=server.filter(m=>tail.includes("{id:"+m[1]+",conversation_origin:"));
  const projectId=[...before.matchAll(new RegExp("("+ID+")=\\(0,"+r[2]+"\\."+r[3]+"\\)\\(("+ID+"\\."+ID+"),"+r[6]+"\\)","g"))]
    .filter(m=>tail.includes("gizmo_id:"+m[1]));
  const rowScopes=[...body.matchAll(new RegExp("function "+ID+"\\("+ID+"\\)\\{.{0,220}?\\{inlineRename:.{0,1600}?statusState:.{0,600}?=\\(0,"+r[2]+"\\.("+ID+")\\)\\(("+ID+"\\."+ID+")\\)","g"))];
  const auth=new Set([...body.matchAll(new RegExp("("+ID+")\\.chatGptAuthenticatedAccountId\\$","g"))].map(m=>m[1])
    .filter(v=>bindings.has(v)&&body.includes(v+".chatGptAuthenticatedUserId$")));
  if(serverId.length!==1||projectId.length!==1||rowScopes.length!==1||auth.size!==1||![root,r[2],r[8]].every(v=>bindings.has(v)))return null;
  const loaded=[...body.matchAll(new RegExp("\\(0,"+r[2]+"\\."+r[3]+"\\)\\(!!"+ID+"&&"+root+"\\.("+ID+"),"+ID+"\\.id\\)","g"))];
  if(loaded.length!==1)return null;
  const queries=new Set([...body.matchAll(new RegExp("("+ID+")\\.chatGptConversationQueryById\\$","g"))].map(m=>m[1]).filter(v=>bindings.has(v)));
  if(queries.size!==1)return null;
  // Штатный React Router: pathname из hook, не из window.location.
  const locationHooks=new Set([...body.matchAll(new RegExp("\\{pathname:"+ID+",state:"+ID+"\\}=\\(0,("+ID+"\\."+ID+")\\)\\(\\)","g"))].map(m=>m[1]).filter(x=>bindings.has(x.split(".")[0])));
  if(locationHooks.size!==1)return null;
  return {location:[...locationHooks][0],query:[...queries][0]+".chatGptConversationQueryById$",scope:"(0,"+r[2]+"."+rowScopes[0][1]+")("+rowScopes[0][2]+")",module:root,serverId:root+"."+serverId[0][2],status:root+"."+r[5],projectId:projectId[0][2],loaded:root+"."+loaded[0][1],
    unread:r[8]+"."+r[9],account:[...auth][0]+".chatGptAuthenticatedAccountId$",user:[...auth][0]+".chatGptAuthenticatedUserId$"};
}

module.exports={nativeObservationContract};
