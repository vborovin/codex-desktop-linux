"use strict";
const {createAutomationCenter}=require("./automation-ui.js");
function createAutomationSettings(React){
  const h=React.createElement,Center=createAutomationCenter(React);
  return function AutomationSettings(){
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
    async function command(open){
      if(locked.current)return;locked.current=true;setBusy(true);setError(null);
      try{
        const r=open?await api.start({profile}):await api.close(session);
        if(live.current){if(r?.ok)setSession(open?r.sessionKey:null);else setError(r?.code??"UNAVAILABLE");}
      }catch{if(live.current)setError("UNAVAILABLE");}finally{locked.current=false;if(live.current)setBusy(false);}
    }
    const bridge=React.useMemo(()=>session&&api?{invoke:(action,params)=>api.invoke(session,action,params)}:null,[session,api]);
    if(!api)return h("p",null,"Автоматизация недоступна в этой сборке.");
    return h("section",{style:{display:"grid",gap:10,padding:12}},
      h("strong",null,"Локальная автоматизация"),
      h("p",null,"Открытие сессии не запускает сценарии. Доступно только управление фокусом окна."),
      error&&h("p",{role:"alert"},error),
      session?h(React.Fragment,null,h("button",{type:"button",disabled:busy,onClick:()=>void command(false)},"Закрыть сессию"),
        h(Center,{bridge,sessionKey:session})):
        h(React.Fragment,null,h("label",null,"Внешний доступ ",h("select",{value:profile,disabled:busy,onChange:e=>setProfile(e.target.value)},
          ...[["local","Только локальный UI"],["read","Чтение"],["run","Чтение и запуск"],["manage","Управление сценариями"]].map(([v,t])=>h("option",{key:v,value:v},t)))),
          h("button",{type:"button",disabled:busy||other,onClick:()=>void command(true)},"Открыть сессию"),other&&h("p",null,"Другая сессия еще активна.")));
  };
}
module.exports={createAutomationSettings};
