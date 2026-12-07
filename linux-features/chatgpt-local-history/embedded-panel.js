"use strict";

// Парсится исключительно статический HTML исходного кода feature во время сборки.
// Renderer получает готовое дерево фиксированных элементов, не HTML из архива.
function staticBody(html){
  const body=/<body>([\s\S]*)<\/body>/.exec(html)?.[1];
  if(!body)throw Error("Отсутствует статическая разметка панели");
  const tags=new Set(["header","strong","span","main","aside","form","label","div","input","button","select","option","nav","section","h1","h2","p","small","dialog"]);
  const attrs=new Set(["id","class","for","maxlength","placeholder","value","type","role","aria-live","hidden"]);
  const root=[],stack=[{tag:null,children:root}];
  const parts=body.match(/<[^<>]+>|[^<>]+/g)||[];
  if(parts.join("")!==body)throw Error("Неподдержанная разметка");
  for(const part of parts){
    const parent=stack.at(-1);
    if(!part.startsWith("<")){parent.children.push(part);continue;}
    const close=/^<\/([a-z0-9]+)>$/.exec(part);
    if(close){if(parent.tag!==close[1])throw Error("Непарный тег панели");stack.pop();continue;}
    const open=/^<([a-z0-9]+)([^<>]*)>$/.exec(part);
    if(!open||!tags.has(open[1]))throw Error("Недопустимый тег панели");
    const a=Object.create(null);let tail=open[2];
    while(tail){
      const attr=/^\s+([a-z-]+)(?:="([^"]*)")?/.exec(tail);
      if(!attr||!attrs.has(attr[1])||Object.hasOwn(a,attr[1])||
        (attr[2]===undefined&&attr[1]!=="hidden"))throw Error("Недопустимый атрибут панели");
      a[attr[1]]=attr[2]??"";tail=tail.slice(attr[0].length);
    }
    const node={tag:open[1],attrs:a,children:[]};
    parent.children.push(node);
    if(open[1]!=="input")stack.push(node);
  }
  if(stack.length!==1)throw Error("Незакрытый тег панели");return root;
}

// Встраивается как статический компонент React. Никакого eval, iframe,
// BrowserWindow или HTTP. Shadow DOM ограничивает стили, не является
// границей безопасности: данные доступны только доверенному main renderer.
function renderEmbeddedPanel(React,cfg,{onClose,inline=false}){
  const h=React.createElement,dialog=React.useRef(null),host=React.useRef(null);
  const [error,setError]=React.useState(null),[loading,setLoading]=React.useState(true);
  React.useEffect(()=>{
    const d=dialog.current,container=host.current,bridge=cfg.bridge();
    const root=container.shadowRoot??container.attachShadow({mode:"open"});
    let disposed=false,token=null,timer=null,unsubscribe=null,polling=false;
    const closeToken=t=>{if(t)void Promise.resolve(bridge.close(t)).catch(()=>{});};
    function wipe(){
      for(const nested of root.querySelectorAll("dialog[open]"))nested.close();
      root.replaceChildren();
    }
    function revoked(){
      if(disposed)return;disposed=true;clearInterval(timer);unsubscribe?.();wipe();
      const t=token;token=null;closeToken(t);setLoading(false);setError("Локальная сессия закрыта. Открой панель снова.");
    }
    async function rpc(action,params){
      if(disposed||!token)return {ok:false,code:"SESSION_CHANGED"};
      const r=await bridge.invoke(token,action,params);
      if(disposed)return {ok:false,code:"SESSION_CHANGED"};
      if(["SESSION_CHANGED","ACCOUNT_CHANGED","AUTH_UNAVAILABLE","UNTRUSTED_WINDOW"].includes(r?.code))revoked();
      return disposed?{ok:false,code:"SESSION_CHANGED"}:r;
    }
    function build(parent,nodes){
      for(const n of nodes){
        if(typeof n==="string"){parent.append(document.createTextNode(n));continue;}
        const node=document.createElement(n.tag);
        for(const [k,v] of Object.entries(n.attrs))node.setAttribute(k,v);
        build(node,n.children);parent.append(node);
      }
    }
    async function start(){
      try{
        if(disposed)return;
        if(!bridge||!["open","invoke","status","close","onRevoked"].every(k=>typeof bridge[k]==="function"))throw Error("IPC_UNAVAILABLE");
        unsubscribe=bridge.onRevoked(t=>{if(token&&t===token)revoked();});
        const r=await bridge.open();
        if(disposed){if(r?.ok)closeToken(r.token);return;}
        if(!r?.ok){if(r?.code==="CANCELLED"){onClose();return;}throw Error(r?.code??"OPEN_FAILED");}
        if(typeof r.token!=="string")throw Error("OPEN_FAILED");
        token=r.token;
        // Проверка после подписки исключает потерянное уведомление при открытии.
        const current=await bridge.status(token);
        if(disposed)return;
        if(!current?.ok){revoked();return;}
        const css=new CSSStyleSheet();
        css.replaceSync(cfg.css.replace(":root",":host").replace("body{",".community-body{")
          .replace(/\bCanvasText\b/g,"var(--community-content-fg,var(--color-text))").replace(/\bCanvas\b/g,"var(--community-content-bg,var(--color-surface))")+
          ":host{display:block;height:100%;min-height:0;min-width:0;color-scheme:inherit;font:inherit;--line:var(--border-light,rgba(127,127,127,.2));--muted:var(--text-secondary,GrayText);--surface:var(--surface-tertiary,rgba(127,127,127,.08));--panel:var(--surface);-webkit-app-region:no-drag}"+
          ".community-body{height:100%;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:hidden}"+
          ".community-body>header{height:auto;min-height:0;flex-shrink:0;flex-wrap:wrap;gap:8px;align-items:center;padding:8px 16px}"+
          ".community-body>header>div{min-width:0;max-width:100%}#toolbar{display:flex;flex-wrap:wrap;min-width:0;max-width:100%;justify-content:flex-start}"+
          ".community-body>main{height:auto;flex:1;min-height:0;min-width:0;overflow:auto}"+
          "#workspace,#reader,#tree,#detail{min-width:0;overflow-wrap:anywhere}button,input,select,textarea,dialog{pointer-events:auto;-webkit-app-region:no-drag}"+
          "button,input,select,textarea{font:inherit;border-radius:8px;padding:5px 10px}button:hover:not(:disabled){background:var(--surface)}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid currentColor;outline-offset:2px}"+
          ".counters{grid-template-columns:repeat(auto-fit,minmax(min(100%,110px),1fr))}"+
          (inline?".community-body>header:has(>strong){display:none}.community-body>header>div:has(>h1){display:none}":"")+
          "@media(max-width:850px){.community-body>main{display:block;overflow:auto}.community-body>main>aside{width:auto;max-height:300px}#workspace,#reader{overflow:visible}}");
        root.adoptedStyleSheets=[css];const body=document.createElement("div");body.className="community-body";
        build(body,cfg.tree);root.append(body);setLoading(false);cfg.mount(root,rpc);
        timer=setInterval(async()=>{
          if(disposed||polling||!token)return;polling=true;
          try{if(!(await bridge.status(token))?.ok)revoked();}catch{revoked();}finally{polling=false;}
        },1000);
      }catch(e){
        if(disposed)return;wipe();const t=token;token=null;closeToken(t);unsubscribe?.();unsubscribe=null;
        setLoading(false);setError(/^[A-Z_]{1,80}$/.test(e?.message??"")?e.message:"Не удалось открыть встроенную панель.");
      }
    }
    function cancel(e){e.preventDefault();onClose();}
    if(!inline){d.addEventListener("cancel",cancel);d.showModal();}
    // При повторном монтировании React StrictMode отменяем первый effect до IPC.
    void Promise.resolve().then(start);
    return ()=>{
      disposed=true;clearInterval(timer);unsubscribe?.();wipe();closeToken(token);token=null;
      if(!inline){d.removeEventListener("cancel",cancel);if(d.open)d.close();}
    };
  },[]);
  const pageStyle={display:"flex",flexDirection:"column",width:"100%",height:"100%",minWidth:0,minHeight:0,overflow:"hidden",
    background:"var(--community-content-bg,var(--color-surface))",color:"var(--community-content-fg,var(--color-text))",boxSizing:"border-box",WebkitAppRegion:"no-drag",pointerEvents:"auto"};
  return h(inline?"section":"dialog",{ref:dialog,"aria-label":cfg.title,style:inline?pageStyle:{...pageStyle,position:"fixed",inset:"8px",margin:"auto",
    width:"calc(100vw - 16px)",height:"calc(100dvh - 16px)",maxWidth:"none",maxHeight:"none",padding:0,
    border:"1px solid color-mix(in srgb,CanvasText 15%,Canvas)",borderRadius:12}},
    !inline&&h("div",{style:{display:"flex",flexShrink:0,alignItems:"center",justifyContent:"space-between",gap:12,padding:"8px 16px",borderBottom:"1px solid color-mix(in srgb,CanvasText 15%,Canvas)",WebkitAppRegion:"no-drag"}},
      h("strong",null,cfg.title),h("button",{type:"button",onClick:onClose,style:{padding:"6px 12px",border:"1px solid currentColor",borderRadius:8,cursor:"pointer",WebkitAppRegion:"no-drag"}},"Вернуться")),
    loading&&h("p",{style:{padding:16},role:"status"},"Подключение локальной сессии..."),
    error&&h("p",{style:{padding:16},role:"alert"},error),h("div",{ref:host,style:{flex:1,minHeight:0,minWidth:0,overflow:"hidden"}}));
}
module.exports={staticBody,renderEmbeddedPanel};
