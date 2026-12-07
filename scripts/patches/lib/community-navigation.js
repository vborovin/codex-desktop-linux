"use strict";
const fs=require("node:fs"),path=require("node:path");
const {rspackModules,moduleRequireBindings}=require("./general-settings.js");
const {listWebviewScriptAssets}=require("./assets.js");
const {javascriptSourceParses}=require("./javascript-syntax.js");
const ID="[A-Za-z_$][\\w$]*";
const MARKERS=["communityHistoryNavV1","communityAutomationNavV1","communityWorkspaceNavV1"];
const NEEDLES=['id:"sidebarElectron.chatHistoryNavigation"','id:"sidebarElectron.homeNavigation"','"data-sidebar-navigation-root"','"in-data-[app-shell-floating-left-panel]:gap-1"'];
function uniqueMatches(source,re){const a=[...source.matchAll(re)];return a.length===1?a[0]:null;}
function navigationContract(source){
  if(!NEEDLES.every(v=>source.includes(v)))return null;
  const p=new RegExp("\\(0,("+ID+")\\.jsxs\\)\\("+ID+"\\."+ID+",\\{className:\"in-data-\\[app-shell-floating-left-panel\\]:gap-1\",scrolled:"+ID+",children:\\["+ID+","+ID+"(?=,|\\])","g");
  const anchor=uniqueMatches(source,p);if(!anchor)return null;
  const owner=rspackModules(source).find(x=>x.start<anchor.index&&anchor.index<x.end);
  if(!owner||owner.params.length!==3)return null;
  const body=source.slice(owner.start,owner.end),bindings=moduleRequireBindings(body,owner.params[2]);
  const react=new Set([...body.matchAll(new RegExp("\\(0,("+ID+")\\.useState\\)\\(","g"))].map(m=>m[1]));
  const dom=new Set([...body.matchAll(new RegExp("\\(0,("+ID+")\\.flushSync\\)\\(","g"))].map(m=>m[1]));
  if(react.size!==1||dom.size!==1)return null;
  const [r]=react,[d]=dom;
  if(![anchor[1],r,d].every(v=>bindings.has(v)))return null;
  // Реальный штатный Button: действие повторной загрузки проектов в sidebar.
  // Не фиксируем номер модуля или имя minified export между релизами.
  const nativeButton=uniqueMatches(body,new RegExp("\\(0,"+anchor[1]+"\\.jsx\\)\\(("+ID+"\\."+ID+"|"+ID+"),\\{color:\"secondary\",size:\"actionSm\",loading:"+ID+"\\."+ID+",onClick:"+ID+"\\."+ID+",children:\\(0,"+anchor[1]+"\\.jsx\\)\\("+ID+"\\."+ID+",\\{id:\"sidebarElectron.projectsRetry\"","g"));
  if(!nativeButton||!bindings.has(nativeButton[1].split(".")[0]))return null;
  const at=anchor.index+anchor[0].length;
  // Допускаются только уже внедренные, известные компоненты в этом массиве.
  let tail=source.slice(at,at+500),added=[];
  // Формат вызова jsx(Component,{}) проверяется целиком.
  const call=new RegExp("^,\\(0,"+anchor[1]+"\\.jsx\\)\\(("+MARKERS.join("|")+"),\\{\\}\\)");
  while(tail.startsWith(",")){const m=call.exec(tail);if(!m||added.includes(m[1]))return null;added.push(m[1]);tail=tail.slice(m[0].length);}
  if(!tail.startsWith("]}"))return null;
  return {jsx:anchor[1],react:r,dom:d,button:nativeButton[1],at,end:owner.end-1,added};
}

// Основной контейнер штатного shell и узкий viewport - разные элементы.
// Header/toolbar тоже имеет focus-area="main", но не является областью чата.
function selectNativeTarget(doc,style){
  const excluded='[hidden],[inert],[aria-hidden="true"],[data-app-shell-active-page="false"],[data-sidebar-navigation-root],[data-community-page]';
  const page='[data-app-shell-active-page="true"]';
  const visible=n=>{
    if(!n.isConnected||n.closest(excluded))return null;
    const r=n.getBoundingClientRect(),s=style(n);
    if(r.width<120||r.height<120||s.display==="none"||s.visibility==="hidden"||s.visibility==="collapse")return null;
    return r.width*r.height;
  };
  const main=[...doc.querySelectorAll('[data-app-shell-focus-area="main"]')];
  const viewport=[...doc.querySelectorAll('[data-app-shell-pane-content-viewport]')];
  const groups=[main,viewport];
  for(const group of groups){
    const candidates=group.map(node=>({node,area:visible(node),active:!!(node.closest(page)||node.querySelector(page))}))
      .filter(x=>x.area!==null);
    if(!candidates.length)continue;
    const active=candidates.filter(x=>x.active),pool=active.length?active:candidates;
    // Вложенные focus-areas и viewport не считаются отдельными панелями.
    // Предпочитаем крупнейший видимый контейнер основного содержимого.
    pool.sort((a,b)=>b.area-a.area);
    return pool[0].node;
  }
  return null;
}

// Считываем параметры именно видимого штатного чата, включая его тему.
function readNativeAppearance(main,styleOf){
  const visible=n=>!n.closest("[data-community-page]")&&!n.closest('[hidden],[aria-hidden="true"],[data-app-shell-active-page="false"]')&&n.getClientRects().length&&styleOf(n).visibility!=="hidden";
  const painted=color=>Boolean(color&&color!=="transparent"&&!/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(color)&&! /\/\s*0(?:\.0+)?%?\s*\)$/.test(color));
  const native=[...main.querySelectorAll('[data-markdown-text-style="assistant-message"]')]
    .find(n=>visible(n));
  const turn=native?.closest('[data-chatgpt-conversation-turn="true"],[data-turn-key]');
  const active=[...main.querySelectorAll('[data-app-shell-active-page="true"]')]
    .find(n=>visible(n));
  let node=turn?.parentElement??active??native?.parentElement??main;
  let surface="";
  for(;node;node=node.parentElement){
    const color=styleOf(node).backgroundColor;
    if(painted(color)){surface=color;break;}
  }
  const style=styleOf(native??active??main);
  const bubble=[...main.querySelectorAll("[data-user-message-bubble]")].find(n=>visible(n));
  const code=native?.querySelector("pre");
  const codeColor=code&&styleOf(code).backgroundColor;
  const tokens={"--community-content-bg":surface||"var(--app-color-background-shell,var(--color-surface))",
    "--community-content-fg":style.color,"--community-message-font":style.fontFamily,
    "--community-message-size":style.fontSize,"--community-message-leading":style.lineHeight,
    "--community-user-bg":bubble?styleOf(bubble).backgroundColor:"var(--color-background-user-message)",
    "--community-user-fg":bubble?styleOf(bubble).color:"var(--color-text-user-message)",
    "--community-code-bg":painted(codeColor)?codeColor:"var(--color-surface-elevated)"};
  return tokens;
}

// Выбор локальной страницы не меняет облачный маршрут. Нативный sidebar
// остается на месте, основная область получает React portal.
function renderNativeEntry(React,ReactDOM,cfg){
  const h=React.createElement,ref=React.useRef(null),[target,setTarget]=React.useState(null),[error,setError]=React.useState(null);
  function syncAppearance(main,portal){
    if(!portal)return;
    for(const [key,value] of Object.entries(cfg.appearance(main,getComputedStyle))){
      if(value&&portal.style.getPropertyValue(key)!==value)portal.style.setProperty(key,value);
    }
  }
  const marker="data-community-navigation",eventName="community:navigate-v1";
  React.useEffect(()=>{
    function change(e){if(e.detail!==cfg.id)setTarget(null);}
    function navigate(e){
      const path=e.composedPath?.()??[];
      if(path.some(n=>n?.hasAttribute?.(marker)))return;
      if(path.some(n=>n?.hasAttribute?.("data-sidebar-navigation-root"))&&
        path.some(n=>n?.matches?.("button,a,[role=button],[role=link]")))setTarget(null);
    }
    const close=()=>setTarget(null);
    window.addEventListener(eventName,change);window.addEventListener("popstate",close);window.addEventListener("hashchange",close);
    document.addEventListener("click",navigate,true);
    return()=>{window.removeEventListener(eventName,change);window.removeEventListener("popstate",close);
      window.removeEventListener("hashchange",close);document.removeEventListener("click",navigate,true);};
  },[]);
  React.useEffect(()=>{
    if(!target)return;
    const url=location.href;
    let lastAppearance=0;
    const id=setInterval(()=>{if(!target.isConnected||location.href!==url||!target.getClientRects().length)setTarget(null);
      else if(Date.now()-lastAppearance>=1000){lastAppearance=Date.now();syncAppearance(target,ref.current);}},250);
    return()=>clearInterval(id);
  },[target]);
  React.useLayoutEffect(()=>{
    const node=ref.current;if(!target||!node)return;
    syncAppearance(target,node);
    const positionMarker="data-community-position-owner";
    if(getComputedStyle(target).position==="static"){
      target.setAttribute(positionMarker,cfg.id);
      target.style.setProperty("position","relative");
    }else if(target.hasAttribute(positionMarker))target.setAttribute(positionMarker,cfg.id);
    const changed=new Set(),inertMarker="data-community-inert-owner";
    function hide(){for(const sibling of target.children){
      if(sibling===node||sibling.hasAttribute("data-community-page"))continue;
      if(!sibling.inert||sibling.hasAttribute(inertMarker)){
        sibling.inert=true;sibling.setAttribute(inertMarker,cfg.id);changed.add(sibling);
      }
    }}
    hide();const observer=new MutationObserver(hide);observer.observe(target,{childList:true});
    return()=>{
      observer.disconnect();
      for(const n of changed)if(n.getAttribute(inertMarker)===cfg.id){n.removeAttribute(inertMarker);n.inert=false;}
      if(target.getAttribute(positionMarker)===cfg.id){target.removeAttribute(positionMarker);if(target.style.getPropertyValue("position")==="relative")target.style.removeProperty("position");}
    };
  },[target]);
  function open(e){
    e.stopPropagation();setError(null);
    if(target){setTarget(null);return;}
    const main=cfg.selectTarget(document,getComputedStyle);
    if(!main){setError("Не найдена видимая основная область ChatGPT.");return;}
    window.dispatchEvent(new CustomEvent(eventName,{detail:cfg.id}));setTarget(main);
  }
  if(!cfg.available())return null;
  const btn=h("button",{type:"button",[marker]:cfg.id,onClick:open,"aria-pressed":!!target,
    className:"no-drag flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm text-default hover:bg-surface-tertiary",
    style:{cursor:"pointer",WebkitAppRegion:"no-drag",background:target?"var(--color-background-secondary-ghost-hover)":undefined}},
    h("span",{"aria-hidden":true,style:{display:"inline-grid",placeItems:"center",width:20,flexShrink:0}},cfg.icon),h("span",{className:"truncate"},cfg.title));
  const page=target&&ReactDOM.createPortal(h("section",{ref,"data-community-page":cfg.id,style:{position:"absolute",inset:0,zIndex:30,display:"flex",flexDirection:"column",minWidth:0,minHeight:0,overflow:"hidden",
    background:"var(--community-content-bg,var(--app-color-background-shell,var(--color-surface)))",color:"var(--community-content-fg,var(--color-text))",WebkitAppRegion:"no-drag",pointerEvents:"auto"}},
    h("header",{style:{display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,padding:"8px 16px",minHeight:48,flexShrink:0,borderBottom:"1px solid var(--border-light,rgba(127,127,127,.2))"}},
      h("div",{style:{display:"flex",alignItems:"baseline",flexWrap:"wrap",gap:8,minWidth:0}},h("strong",{style:{fontSize:15,fontWeight:600}},cfg.title),
        cfg.subtitle&&h("span",{className:"text-xs text-secondary"},cfg.subtitle)),
      h(cfg.Button,{type:"button",color:"secondary",size:"toolbar",className:"no-drag shrink-0",onClick:()=>setTarget(null)},"Вернуться")),
    h("div",{style:{flex:1,minWidth:0,minHeight:0,overflow:"hidden"}},h(cfg.Page,{...cfg.pageProps,inline:true,onClose:()=>setTarget(null)}))),target);
  return h(React.Fragment,null,h("div",{style:{minWidth:0},[marker]:cfg.id},btn,error&&h("small",{role:"alert"},error)),page);
}
function applyNavigation(source,marker,makeComponent){
  if(!MARKERS.includes(marker))throw Error("Неизвестный компонент навигации");
  const c=navigationContract(source);
  if(!c)throw Error("Community: неоднозначный контракт нативного sidebar");
  const component=makeComponent(c);
  const render=",(0,"+c.jsx+".jsx)("+marker+",{})";
  if(source.includes(marker)){
    if(!c.added.includes(marker)||source.split(component).length!==2||source.split(render).length!==2)
      throw Error("Community: неполный sidebar patch");
    return source;
  }
  return source.slice(0,c.at)+render+source.slice(c.at,c.end)+component+source.slice(c.end);
}
function navigationPlan(webviewDir,apply){
  const files=listWebviewScriptAssets(webviewDir).map(n=>path.join(webviewDir,"webview","assets",n))
    .map(file=>({file,source:fs.readFileSync(file,"utf8")})).filter(x=>NEEDLES.every(n=>x.source.includes(n)));
  if(files.length!==1)throw Error("Community: expected one native sidebar asset, found "+files.length);
  const item=files[0],output=apply(item.source);
  if(!javascriptSourceParses(output))throw Error("Community: invalid native sidebar patch");
  return {...item,output,kind:"applyNavigation"};
}
module.exports={navigationContract,selectNativeTarget,readNativeAppearance,renderNativeEntry,applyNavigation,navigationPlan};
