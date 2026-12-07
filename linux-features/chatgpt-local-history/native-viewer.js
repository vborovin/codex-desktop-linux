"use strict";

// Каталог и навигация работают в дереве React оригинального приложения.
// Архивные сообщения остаются в изолированном безопасном рендерере.
function createNativeViewer(React,ui,config){
  const h=React.createElement,Button=ui.Button;
  const muted="text-xs text-secondary";
  const border="border-token-border-default";
  const input="min-w-0 w-full rounded-lg border "+border+" bg-transparent px-2 py-1.5 text-sm";
  const button=(label,fn,disabled=false,extra={})=>h(Button,{type:"button",color:"secondary",size:"actionSm",onClick:fn,disabled,...extra},label);
  const date=value=>{const d=new Date(value);return Number.isNaN(d.getTime())?"":d.toLocaleString("ru-RU",{dateStyle:"medium",timeStyle:"short"});};
  const range=(p,empty)=>p?.total?(p.offset+1)+"-"+Math.min(p.offset+p.pageSize,p.total)+" из "+p.total:empty;
  const errors={INDEX_UNAVAILABLE:"Индекс отсутствует или поврежден.",CHAT_NOT_FOUND:"Снимок не найден. Обнови каталог.",
    ACCOUNT_CHANGED:"Аккаунт изменился.",ARCHIVE_INTEGRITY:"Контрольная сумма снимка не совпадает.",
    VIEWER_BUSY:"Дождись завершения текущего чтения.",PAYLOAD_LIMIT:"Превышен размер снимка.",
    SESSION_CHANGED:"Локальная сессия закрыта."};
  function MessageBody({message}){
    const ref=React.useRef(null);
    const [error,setError]=React.useState(null);
    React.useLayoutEffect(()=>{
      const host=ref.current,root=host.shadowRoot??host.attachShadow({mode:"open"});
      try{
        const css=new CSSStyleSheet();
        css.replaceSync(config.messageCss);
        root.adoptedStyleSheets=[css];config.renderMessages(root,[message],{contentOnly:true});setError(null);
      }catch{root.replaceChildren();setError("Не удалось отобразить сообщения.");}
      return()=>root.replaceChildren();
    },[message]);
    return h(React.Fragment,null,error&&h("p",{role:"alert"},error),h("div",{ref,className:"min-w-0 w-full"}));
  }
  function Message({message}){
    const user=message.role==="user";
    const [copied,setCopied]=React.useState(false);
    async function copy(){
      try{await navigator.clipboard.writeText(message.text);setCopied(true);}catch{setCopied(false);}
    }
    return h("div",{className:"group flex min-w-0 flex-col "+(user?"items-end":"items-start"),"aria-label":user?"Пользователь":"Ассистент"},
      h("div",{className:user?"min-w-0 overflow-hidden rounded-2xl":"w-full min-w-0",
        style:user?{maxWidth:"min(85%, var(--user-chat-width, 85%))",width:"fit-content",padding:"10px 16px",background:"var(--community-user-bg,var(--color-background-user-message))",color:"var(--community-user-fg,var(--color-text-user-message))"}:undefined},
        h(MessageBody,{message})),
      message.text&&h(Button,{type:"button",color:"ghost",size:"iconSm",onClick:copy,
        className:"opacity-0 group-hover:opacity-100 focus-visible:opacity-100",title:copied?"Скопировано":"Копировать","aria-label":copied?"Скопировано":"Копировать"},
        h("svg",{width:16,height:16,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.6,"aria-hidden":true},
          copied?h("path",{d:"m5 12 4 4L19 6"}):h(React.Fragment,null,h("rect",{x:8,y:8,width:12,height:12,rx:2}),h("path",{d:"M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"})))));
  }
  function Viewer({invoke}){
    const [catalog,setCatalog]=React.useState(null),[page,setPage]=React.useState(null),[selected,setSelected]=React.useState(null),
      [search,setSearch]=React.useState(""),[project,setProject]=React.useState(""),[applied,setApplied]=React.useState({search:"",project:""}),
      [busy,setBusy]=React.useState(false),[error,setError]=React.useState(null);
    const alive=React.useRef(false),locked=React.useRef(false),reader=React.useRef(null);
    async function get(action,params){
      const result=await invoke(action,params);
      if(!result?.ok)throw Error(errors[result?.code]??("Ошибка чтения: "+(result?.code??"UNAVAILABLE")));
      return result.value;
    }
    async function run(work){
      if(locked.current||!alive.current)return;
      locked.current=true;setBusy(true);setError(null);
      try{await work();}catch(e){if(alive.current)setError(e.message||"Не удалось прочитать архив.");}
      finally{locked.current=false;if(alive.current)setBusy(false);}
    }
    async function list(offset,filter){
      const result=await get("catalog",{offset,search:filter.search,project:filter.project});
      if(!alive.current)return;
      setCatalog(result);setApplied(filter);
    }
    async function read(key,branch,offset){
      const result=await get("page",branch?{key,branch,offset}:{key,offset});
      if(!alive.current)return;
      setSelected(key);setPage(result);
    }
    React.useEffect(()=>{
      alive.current=true;
      // Отложенный старт исключает дублирование IPC в StrictMode.
      let cancelled=false;
      void Promise.resolve().then(()=>{if(!cancelled)void run(()=>list(0,{search:"",project:""}));});
      return()=>{cancelled=true;alive.current=false;};
    },[invoke]);
    React.useLayoutEffect(()=>{if(reader.current)reader.current.scrollTop=0;},[page]);
    const filter=()=>({search,project});
    const apply=()=>void run(()=>list(0,filter()));
    const nextCatalog=offset=>void run(()=>list(offset,applied));
    const nextPage=offset=>void run(()=>read(selected,page.branch,offset));
    const option=(value,label)=>h("option",{key:value,value},label);
    const messagePager=()=>h("div",{className:"flex flex-wrap items-center gap-2"},
      button("Назад",()=>nextPage(Math.max(0,page.offset-page.pageSize)),busy||page.offset===0),
      h("span",{className:muted},range(page,"Нет видимых сообщений")),
      button("Далее",()=>nextPage(page.offset+page.pageSize),busy||page.offset+page.pageSize>=page.total));
    return h("div",{className:"flex h-full min-h-0 min-w-0 flex-col"},
      error&&h("div",{role:"alert",className:"px-4 py-2 text-sm border-b "+border},error),
      h("div",{className:"flex flex-1 min-h-0 min-w-0 overflow-hidden"},
        h("aside",{className:"flex min-h-0 flex-col border-r "+border,style:{width:"clamp(210px,29%,330px)",flexShrink:0}},
          h("form",{className:"flex flex-col gap-2 p-3 border-b "+border,onSubmit:e=>{e.preventDefault();apply();}},
            h("div",{className:"flex items-center gap-2"},
              h("input",{type:"search",className:input,placeholder:"Найти чат",maxLength:200,"aria-label":"Поиск по названию",value:search,disabled:busy,onChange:e=>setSearch(e.target.value)}),
              h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Найти")),
            h("select",{className:input,value:project,disabled:busy,"aria-label":"Проект",onChange:e=>{const value=e.target.value;setProject(value);void run(()=>list(0,{search,project:value}));}},
              option("","Все проекты"),option("none","Вне проектов"),...(catalog?.projects??[]).map(p=>option(p.id,p.title))),
            h("div",{className:"flex items-center justify-between gap-2"},
              h("span",{className:muted,role:"status"},busy?"Загрузка...":range(catalog,"Нет сохраненных бесед")),
              button("Обновить",apply,busy))),
          h("nav",{className:"min-h-0 flex-1 overflow-y-auto p-2","aria-label":"Сохраненные беседы"},
            ...(catalog?.items??[]).map(item=>h(Button,{key:item.key,type:"button",color:"ghost",size:"actionSm",disabled:busy,
              "aria-current":selected===item.key?"true":undefined,onClick:()=>void run(()=>read(item.key,"",0)),
              className:"w-full min-w-0 justify-start text-start",
              style:{height:"auto",minHeight:36,color:"var(--community-content-fg,var(--color-text))",backgroundColor:selected===item.key?"var(--color-background-secondary-ghost-hover)":undefined}},
              h("div",{className:"flex min-w-0 flex-col items-start gap-0.5 py-1 text-start"},
                h("span",{className:"block max-w-full truncate text-sm text-default",title:item.title},item.title),
                h("span",{className:"block max-w-full truncate "+muted},[item.project,date(item.capturedAt)].filter(Boolean).join(" / ")))))),
          h("div",{className:"flex flex-wrap justify-between gap-2 p-2 border-t "+border},
            button("Назад",()=>nextCatalog(Math.max(0,catalog.offset-catalog.pageSize)),busy||!catalog||catalog.offset===0),
            button("Далее",()=>nextCatalog(catalog.offset+catalog.pageSize),busy||!catalog||catalog.offset+catalog.pageSize>=catalog.total))),
        h("section",{ref:reader,className:"flex-1 min-w-0 overflow-y-auto"},
          !page?h("div",{className:"flex h-full items-center justify-center p-4 text-sm text-secondary"}, "Выбери беседу в списке слева."):
          h("div",{className:"mx-auto w-full px-6 py-5 flex flex-col gap-4",style:{maxWidth:"var(--thread-content-max-width, 48rem)"}},
            h("header",{className:"flex flex-col gap-2 border-b pb-3 "+border},
              h("h1",{className:"text-base font-medium break-words"},page.title),
              h("div",{className:"flex flex-wrap items-center gap-2"},
                page.branches.length>1&&h("label",{className:"text-sm text-secondary"},"Ветка беседы"),
                h("select",{className:input,style:{width:"auto",maxWidth:"100%",display:page.branches.length>1?undefined:"none"},value:page.branch,disabled:busy,
                  "aria-label":"Ветка беседы",onChange:e=>void run(()=>read(selected,e.target.value,0))},
                  ...page.branches.map(b=>option(b.id,b.label)))),
              page.branchCount>page.branches.length&&h("span",{className:muted},"Показано "+page.branches.length+" из "+page.branchCount+" веток."),
              h("details",{className:muted},h("summary",null,"Сведения о снимке"),
                h("p",null,"Снимок: "+date(page.capturedAt)),
                h("p",null,"Записи ответов инструментов: "+page.tools+", без текста результата: "+page.missingTools)),
              messagePager()),
            h("div",{className:"flex flex-col gap-4",style:{fontFamily:"var(--community-message-font,inherit)",fontSize:"var(--community-message-size,1rem)",lineHeight:"var(--community-message-leading,1.5)"}},
              ...page.messages.map((message,i)=>h(Message,{key:page.branch+":"+String(page.offset+i),message}))),messagePager()))));
  }
  return function NativeViewer({onClose,inline=false}){
    const [invoke,setInvoke]=React.useState(null),[error,setError]=React.useState(null);
    const dialog=React.useRef(null);
    React.useEffect(()=>{
      const bridge=config.bridge(),d=dialog.current;
      let stopped=false,token=null,timer=null,unsubscribe=null,polling=false;
      const close=t=>{if(t)void Promise.resolve(bridge.close(t)).catch(()=>{});};
      function release(){clearInterval(timer);unsubscribe?.();unsubscribe=null;const t=token;token=null;close(t);}
      function revoked(){
        if(stopped)return;stopped=true;release();setInvoke(null);setError("Локальная сессия закрыта. Открой историю снова.");
      }
      async function rpc(action,params){
        if(stopped||!token)return {ok:false,code:"SESSION_CHANGED"};
        const r=await bridge.invoke(token,action,params);
        if(stopped)return {ok:false,code:"SESSION_CHANGED"};
        if(["SESSION_CHANGED","ACCOUNT_CHANGED","AUTH_UNAVAILABLE","UNTRUSTED_WINDOW"].includes(r?.code))revoked();
        return stopped?{ok:false,code:"SESSION_CHANGED"}:r;
      }
      async function start(){
        try{
          if(stopped)return;
          if(!bridge||!["open","invoke","status","close","onRevoked"].every(k=>typeof bridge[k]==="function"))throw Error("IPC_UNAVAILABLE");
          unsubscribe=bridge.onRevoked(t=>{if(token&&t===token)revoked();});
          const r=await bridge.open();
          if(stopped){if(r?.ok)close(r.token);return;}
          if(!r?.ok){if(r?.code==="CANCELLED"){onClose();return;}throw Error(r?.code??"OPEN_FAILED");}
          if(typeof r.token!=="string")throw Error("OPEN_FAILED");
          token=r.token;
          const current=await bridge.status(token);
          if(stopped)return;
          if(!current?.ok){revoked();return;}
          setInvoke(()=>rpc);
          timer=setInterval(async()=>{
            if(stopped||polling||!token)return;polling=true;
            try{if(!(await bridge.status(token))?.ok)revoked();}catch{revoked();}finally{polling=false;}
          },1000);
        }catch(e){if(!stopped){release();stopped=true;setInvoke(null);setError(/^[A-Z_]{1,80}$/.test(e?.message??"")?e.message:"Не удалось открыть историю.");}}
      }
      function cancel(e){e.preventDefault();onClose();}
      if(!inline){d.addEventListener("cancel",cancel);d.showModal();}
      void Promise.resolve().then(start);
      return()=>{stopped=true;release();if(!inline){d.removeEventListener("cancel",cancel);if(d.open)d.close();}};
    },[]);
    const content=invoke?h(Viewer,{invoke}):h("p",{className:"p-4 text-sm text-secondary",role:error?"alert":"status"},error??"Подключение локальной истории...");
    if(inline)return h("div",{className:"h-full min-h-0 min-w-0"},content);
    return h("dialog",{ref:dialog,className:"fixed inset-2 m-auto flex flex-col overflow-hidden rounded-xl border "+border,
      style:{width:"calc(100vw - 16px)",height:"calc(100dvh - 16px)",maxWidth:"none",maxHeight:"none",color:"var(--text-primary)",background:"var(--main-surface-primary)"}},
      h("header",{className:"flex items-center justify-between gap-2 border-b p-3 "+border},h("strong",null,"Локальная история"),button("Вернуться",onClose)),
      h("div",{className:"flex-1 min-h-0 overflow-hidden"},content));
  };
}
module.exports={createNativeViewer};
