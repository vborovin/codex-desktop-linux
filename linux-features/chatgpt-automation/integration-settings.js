"use strict";
const {createAutomationCenter}=require("./automation-ui.js");
function createAutomationSettings(React,ui={}){
  const h=React.createElement,Center=createAutomationCenter(React,ui),Button=ui.Button??"button";
  return function AutomationSettings({inline=false}={}){
    const api=window.communityAutomation;
    const [session,setSession]=React.useState(null),[profile,setProfile]=React.useState("local"),
      [busy,setBusy]=React.useState(false),[error,setError]=React.useState(null),[other,setOther]=React.useState(false);
    const live=React.useRef(false),locked=React.useRef(false);
    async function refresh(){
      if(locked.current||!api)return;
      locked.current=true;
      try{const r=await api.status();if(live.current){setSession(r?.ok?r.sessionKey:null);setOther(!!r?.busy);if(!r?.ok)setError(r?.code??"UNAVAILABLE");}}
      catch{if(live.current){setSession(null);setError("UNAVAILABLE");}}finally{locked.current=false;}
    }
    React.useEffect(()=>{live.current=true;void refresh();const t=setInterval(refresh,2000);return()=>{live.current=false;clearInterval(t);};},[api]);
    async function command(open,selectedProfile="local"){
      if(locked.current)return;locked.current=true;setBusy(true);setError(null);
      try{
        const r=open?await api.start({profile:selectedProfile}):await api.close(session);
        if(live.current){if(r?.ok)setSession(open?r.sessionKey:null);else setError(r?.code??"UNAVAILABLE");}
      }catch{if(live.current)setError("UNAVAILABLE");}finally{locked.current=false;if(live.current)setBusy(false);}
    }
    const bridge=React.useMemo(()=>session&&api?{invoke:(action,params)=>api.invoke(session,action,params)}:null,[session,api]);
    if(!api)return h("p",null,"Автоматизация недоступна в этой сборке.");
    const muted={color:"var(--text-secondary,GrayText)",fontSize:13,margin:0};
    const button={font:"inherit",padding:"7px 12px",border:"1px solid var(--border-light,rgba(127,127,127,.25))",
      borderRadius:8,background:"transparent",color:"inherit",cursor:"pointer",justifySelf:"start"};
    const buttonProps=ui.Button?{color:"secondary",size:"actionSm",className:"justify-self-start"}:{style:button};
    const legacy=error==="LEGACY_STORE_LOCK";
    const blocked=["JOB_STORE_BUSY","EVENT_STORE_BUSY","WORKFLOW_BUSY","LEGACY_SCHEDULER_BUSY"].includes(error);
    return h("section",{style:{display:"grid",gap:12,padding:16,alignContent:"start"}},
      !inline&&h("strong",null,"Локальная автоматизация"),
      error&&h("div",{role:"alert",style:{display:"grid",gap:6,padding:12,border:"1px solid var(--border-light,rgba(127,127,127,.25))",borderRadius:8}},
        h("strong",null,legacy?"Требуется однократное восстановление блокировки":blocked?"Хранилище автоматизации занято":"Не удалось выполнить операцию"),
        h("p",{style:muted},legacy?"Обнаружена пустая блокировка старого формата. Полностью останови все экземпляры приложения и сервисы автоматизации, проверь отсутствие писателей и переименуй только старые пустые lock-файлы. Данные очереди сохраняются.":blocked?"Другая сессия использует хранилище. Закрой ее и повтори попытку. Не удаляй lock-файлы нового формата: они остаются на диске после освобождения.":error),
        (blocked||legacy)&&h("code",{style:muted},error)),
      session?h(React.Fragment,null,
        h("div",{style:{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,flexWrap:"wrap"}},
          h("span",{style:muted},"Локальная сессия подключена"),h(Button,{type:"button",...buttonProps,disabled:busy,onClick:()=>void command(false)},"Закрыть сессию")),
        h(Center,{bridge,sessionKey:session})):
        h("div",{style:{display:"grid",gap:12,maxWidth:560}},
          h("p",{style:muted},"Создавай сценарии, просматривай очередь и историю запусков. Открытие редактора не запускает сценарии."),
          h(Button,{type:"button",...buttonProps,disabled:busy||other,onClick:()=>void command(true,"local")},busy?"Подключение...":"Открыть редактор сценариев"),
          other&&h("p",{style:muted},"Другая сессия еще активна."),
          h("details",null,h("summary",{style:{cursor:"pointer",fontSize:13}},"Внешнее управление (CLI / MCP)"),
            h("div",{style:{display:"grid",gap:8,paddingTop:10}},
              h("p",{style:muted},"Не требуется для обычной работы. В этой версии доступное действие приложения - фокус окна."),
              h("label",{style:{display:"grid",gap:6}},"Разрешения внешнего клиента",h("select",{value:profile==="local"?"read":profile,disabled:busy,onChange:e=>setProfile(e.target.value),style:{...button,width:"100%"}},
                ...[["read","Только чтение"],["run","Чтение и запуск"],["manage","Управление сценариями"]].map(([v,t])=>h("option",{key:v,value:v},t)))),
              h(Button,{type:"button",...buttonProps,disabled:busy||other,onClick:()=>void command(true,profile==="local"?"read":profile)},"Подключить с внешним доступом")))));
  };
}
module.exports={createAutomationSettings};
