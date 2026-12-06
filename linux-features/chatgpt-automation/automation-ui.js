"use strict";

const editor=require("./editor-model.js");
// Компонент не получает Electron, токен, файловый путь или универсальный RPC.
// bridge.invoke связывается только с ownerConsole через проверенный IPC в A02b.
function createAutomationCenter(React){
  const h=React.createElement;
  const {useState,useEffect,useRef}=React;
  const styles={
    root:{display:"grid",gap:14,padding:16,maxWidth:1120,margin:"0 auto",fontSize:14,lineHeight:1.45},
    card:{border:"1px solid var(--border-light, #8885)",borderRadius:10,padding:12,display:"grid",gap:9,minWidth:0},
    row:{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"},
    grid:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(210px,1fr))",gap:10},
    muted:{opacity:.72,fontSize:12},button:{padding:"6px 10px",border:"1px solid var(--border-light, #8886)",borderRadius:7,background:"transparent",color:"inherit",cursor:"pointer"},
    input:{border:"1px solid var(--border-light, #8886)",borderRadius:6,padding:7,color:"inherit",background:"transparent",minWidth:0,maxWidth:"100%"},
    code:{fontFamily:"monospace",fontSize:12,overflowWrap:"anywhere",whiteSpace:"pre-wrap",margin:0},
    tree:{display:"grid",gap:8,borderLeft:"1px solid var(--border-light, #8886)",paddingLeft:12},
    label:{display:"grid",gap:4,minWidth:0}
  };
  const names={paused:"На паузе",armed:"Активен",closed:"Закрыт",closing:"Закрывается",revoked:"Отозван",
    active:"Выполняется",stopping:"Останавливается",succeeded:"Успешно",failed:"Ошибка",cancelled:"Отменено",
    stopped:"Остановлено",unknown:"Исход неизвестен",queued:"В очереди",running:"Выполняется",
    baseline:"Начальный снимок",published:"Событие опубликовано",unchanged:"Без изменений",error:"Ошибка",
    "not-polled":"Не опрашивался",manual:"Ручной",event:"По событию",interval:"Интервал",calendar:"Календарь",
    done:"Завершен",abandoned:"Прерван"};
  const state=v=>names[v]??String(v??"Нет данных");
  const date=v=>Number.isSafeInteger(v)?new Date(v).toLocaleString("ru-RU"):"-";
  const json=v=>JSON.stringify(v,null,2);
  const items=p=>Array.isArray(p?.items)?p.items:[];
  const btn=(label,fn,disabled=false,extra={})=>h("button",{type:"button",style:styles.button,disabled,onClick:fn,...extra},label);
  const row=(...children)=>h("div",{style:styles.row},...children);
  const card=(title,...children)=>h("section",{style:styles.card},h("strong",null,title),...children);
  const small=v=>h("span",{style:styles.muted},v);
  const code=v=>h("pre",{style:styles.code},typeof v==="string"?v:json(v));
  const field=(label,value,onChange,{type="text",disabled=false,...props}={})=>h("label",{style:styles.label},small(label),
    h("input",{style:styles.input,type,value,disabled,onChange:e=>onChange(e.target.value),...props}));
  const select=(label,value,onChange,options,disabled=false)=>h("label",{style:styles.label},small(label),
    h("select",{style:styles.input,value,onChange:e=>onChange(e.target.value),disabled},
      ...options.map(([v,t])=>h("option",{key:v,value:v},t))));
  const textarea=(label,value,onChange,rows=7)=>h("label",{style:styles.label},small(label),
    h("textarea",{style:{...styles.input,...styles.code,resize:"vertical",width:"100%",boxSizing:"border-box"},rows,value,onChange:e=>onChange(e.target.value),spellCheck:false}));
  function pager(p,offset,limit,change,busy){
    return row(small("Записей: "+(p?.total??0)),
      btn("Назад",()=>change(Math.max(0,offset-limit)),busy||offset===0),
      btn("Далее",()=>change(p.nextOffset),busy||p?.nextOffset===null||p?.nextOffset===undefined));
  }
  function Tree({definition,onEdit,selected,onSelect,disabled}){
    function list(nodes,path,depth){
      return h("div",{style:styles.tree},
        ...nodes.map((n,i)=>{
          const p=[...path,i],id=JSON.stringify(p),chosen=selected&&JSON.stringify(selected)===id;
          return h("div",{key:n.id,style:{...styles.card,...(chosen?{outline:"2px solid #8889"}:{})}},
            row(h("strong",null,editor.labels[n.type]),small(n.id),
              btn("Параметры",()=>onSelect(p),disabled,{"aria-pressed":!!chosen}),
              btn("Вверх",()=>onEdit("move",p,-1),disabled||i===0),
              btn("Вниз",()=>onEdit("move",p,1),disabled||i===nodes.length-1),
              btn("Удалить",()=>onEdit("remove",p),disabled)),
            ...editor.groups(n).map(g=>h("div",{key:JSON.stringify(g.path)},small(g.label),list(g.items,[...p,...g.path],depth+1))));
        }),
        depth<8&&h(AddStep,{path,onEdit,disabled}));
    }
    return list(definition.steps,["steps"],1);
  }
  function AddStep({path,onEdit,disabled}){
    const [type,setType]=useState("action");
    return row(select("Добавить шаг",type,setType,Object.entries(editor.labels),disabled),
      btn("Добавить",()=>onEdit("add",path,type),disabled));
  }
  function NodePanel({node,onApply,disabled}){
    const [text,setText]=useState(json(node)),[error,setError]=useState(null);
    const apply=()=>{try{onApply(JSON.parse(text));setError(null);}catch{setError("INVALID_STEP");}};
    return card("Параметры шага "+node.id,
      small("JSON одного узла. Выражения и вложенные ветви сохраняются без упрощения."),
      textarea("Параметры",text,setText,9),error&&h("span",{role:"alert"},error),btn("Применить к черновику",apply,disabled));
  }
  function Editor({draft,setDraft,onSave,onValidate,onExit,busy}){
    const [mode,setMode]=useState("tree"),[raw,setRaw]=useState(""),[selected,setSelected]=useState(null),
      [variables,setVariables]=useState(json(draft.definition.variables)),[error,setError]=useState(null);
    const d=draft.definition,t=d.trigger;
    const change=next=>{setDraft({...draft,definition:next});setError(null);};
    const setTrigger=patch=>change({...d,trigger:{...t,...patch}});
    function edit(op,path,value){try{change(editor.edit(d,op,path,value));setSelected(null);}catch(e){setError(["WORKFLOW_LIMIT","INVALID_STEP","INVALID_PATH"].includes(e?.message)?e.message:"INVALID_WORKFLOW");}}
    let node=null;
    if(selected){try{node=selected.reduce((x,k)=>x[k],d);}catch{}}
    function text(){return mode==="raw"?raw:JSON.stringify(d);}
    async function applyRaw(){
      const r=await onValidate(raw);if(!r)return;
      change(r.definition);setVariables(json(r.definition.variables));setSelected(null);setMode("tree");
    }
    function applyVariables(){try{const v=JSON.parse(variables);if(!Array.isArray(v))throw Error();change({...d,variables:v});}catch{setError("INVALID_WORKFLOW");}}
    return card(draft.digest?"Редактирование "+d.id:"Новый сценарий",
      row(btn("Визуальный редактор",()=>{if(mode==="raw")void applyRaw();},busy||mode==="tree",{"aria-pressed":mode==="tree"}),
        btn("JSON",()=>{setRaw(json(d));setMode("raw");},busy||mode==="raw",{"aria-pressed":mode==="raw"}),
        btn("Закрыть редактор",onExit,busy)),
      mode==="raw"?textarea("Определение workflow v2",raw,setRaw,22):
        h("div",{style:{display:"grid",gap:12}},
          field("ID сценария",d.id,v=>change({...d,id:v}),{disabled:!!draft.digest}),
          select("Триггер",t.type,v=>change({...d,trigger:editor.trigger(v)}),
            [["manual","Ручной"],["event","Событие"],["interval","Интервал"],["calendar","Календарь"]]),
          t.type==="interval"&&field("Интервал, мс (минимум 60000)",String(t.everyMs),v=>setTrigger({everyMs:Number(v)}),{type:"number",min:60000}),
          t.type==="calendar"&&h("div",{style:styles.grid},
            field("Cron (минуты, часы, * * дни недели)",t.cron,v=>setTrigger({cron:v})),
            field("Часовой пояс IANA",t.timeZone,v=>setTrigger({timeZone:v})),
            select("Пропущенные запуски",t.misfire,v=>setTrigger({misfire:v}),[["skip","Пропустить"],["coalesce","Последний пропущенный"]])),
          t.type==="event"&&h("div",{style:styles.grid},
            field("Имя события",t.name,v=>setTrigger({name:v})),field("Тег (пусто - любой)",t.tag??"",v=>setTrigger({tag:v||null})),
            field("Источник (пусто - любой)",t.source??"",v=>{const next={...t};if(v)next.source=v;else delete next.source;change({...d,trigger:next});})),
          card("Переменные",textarea("Типизированные переменные JSON",variables,setVariables,3),
            btn("Применить переменные",applyVariables,busy)),
          card("Шаги",h(Tree,{definition:d,selected,onSelect:setSelected,onEdit:edit,disabled:busy}),
            node&&h(NodePanel,{key:JSON.stringify(node),node,onApply:n=>{const next=editor.edit(d,"replace",selected,n);change(next);},disabled:busy}))),
      error&&h("p",{role:"alert"},error),
      small("Сохранение меняет определение, но не запускает сценарий. Существующее правило должно быть выключено и не иметь горячей истории."),
      row(btn("Проверить",()=>void onValidate(text()),busy),btn("Сохранить",()=>void onSave(text(),draft.digest,draft.originalId),busy)));
  }
  function CenterSession({bridge}){
    const [tab,setTab]=useState("overview"),[data,setData]=useState(null),[offset,setOffset]=useState(0),
      [busy,setBusy]=useState(false),[error,setError]=useState(null),[notice,setNotice]=useState(null),
      [draft,setDraft]=useState(null),[detail,setDetail]=useState(null),[interval,setIntervalValue]=useState("1000"),
      [request,setRequest]=useState(null),[sessionLost,setSessionLost]=useState(false);
    const alive=useRef(false),locked=useRef(false),lost=useRef(false);
    useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
    async function invoke(action,params={}){
      const r=await bridge.invoke(action,params);
      if(!alive.current)throw Error("CANCELLED");
      if(!r?.ok)throw Error(typeof r?.code==="string"&&/^[A-Z_]{1,64}$/.test(r.code)?r.code:"UNAVAILABLE");
      return r.result;
    }
    async function perform(fn,{quiet=false}={}){
      if(locked.current||lost.current)return null;locked.current=true;setBusy(true);if(!quiet){setError(null);setNotice(null);}
      try{return await fn();}
      catch(e){if(alive.current){
        const c=/^[A-Z_]{1,64}$/.test(e?.message??"")?e.message:"UNAVAILABLE";setError(c);
        if(c==="SESSION_CHANGED"){lost.current=true;setSessionLost(true);setData(null);setDraft(null);setDetail(null);setRequest(null);}
      }return null;}
      finally{locked.current=false;if(alive.current)setBusy(false);}
    }
    async function refresh(which=tab,at=offset){
      const overview=await invoke("overview");
      let page=null,permissions=null;
      if(which==="workflows")page=await invoke("definitions");
      else if(["runs","runHistory"].includes(which))page=await invoke(which,{offset:at,limit:20});
      else if(["jobs","jobHistory"].includes(which))page=await invoke(which,{offset:at,limit:20});
      else if(which==="events")page=await invoke("jobEvents",{after:at,limit:50});
      else if(which==="permissions")permissions=await invoke("permissions");
      if(alive.current)setData({tab:which,overview,page,permissions});
    }
    useEffect(()=>{void perform(()=>refresh(tab,offset));},[tab,offset]);
    useEffect(()=>{
      if(tab!=="overview")return;
      const timer=setInterval(()=>{if(!locked.current)void perform(()=>refresh("overview",0),{quiet:true});},3000);
      return()=>clearInterval(timer);
    },[tab]);
    function changeTab(v){if(locked.current||v===tab)return;setTab(v);setOffset(0);setData(null);setDetail(null);setDraft(null);}
    function changePage(v){if(locked.current||v===offset)return;setOffset(v);setDetail(null);setData(null);}
    function action(name,params={},reload=true){return perform(async()=>{
      const r=await invoke(name,params);if(reload)await refresh();return r;
    });}
    function showDetail(id,isRun){return perform(async()=>{const r=await invoke(isRun?"runDetail":"jobDetail",{id});setDetail({isRun,value:r});});}
    function decision(step,yes){return perform(async()=>{
      const r=await invoke("approval",{id:detail.value.id,stepId:step.id,decision:yes});
      setNotice("Состояние после решения: "+state(r.state));setDetail({isRun:true,value:await invoke("runDetail",{id:detail.value.id})});await refresh();
    });}
    function validate(text){return perform(async()=>{const r=await invoke("validateDefinition",{text});setNotice("Определение корректно. Шагов: "+r.nodeCount);return r;});}
    function save(text,expectedDigest,originalId){return perform(async()=>{
      const p=await invoke("validateDefinition",{text});
      if(originalId&&p.definition.id!==originalId)throw Error("INVALID_WORKFLOW");
      await invoke("saveDefinition",{text:JSON.stringify(p.definition),expectedDigest});
      setDraft(null);await refresh();setNotice("Определение сохранено");
    });}
    function openEditor(id){return perform(async()=>{const r=await invoke("loadDefinition",{id});setDraft({definition:r.definition,digest:r.digest,originalId:id});});}
    function manual(id){return perform(async()=>{
      const req=request?.workflowId===id?request.requestId:(await invoke("newRequest")).requestId;
      setRequest({workflowId:id,requestId:req});
      const r=await invoke("start",{id,requestId:req});setNotice("Запуск: "+r.id);await refresh();
    });}
    const o=data?.overview,p=data?.page,permissions=data?.permissions;
    const tabs=[["overview","Обзор"],["workflows","Сценарии"],["runs","Запуски"],["jobs","Очередь"],
      ["runHistory","Архив запусков"],["jobHistory","Архив заданий"],["events","События"],["permissions","Разрешения"]];
    const runRows=(archive)=>items(p).map(r=>card(r.workflowId+" - "+state(r.state),
      small(date(r.updatedAt)),code(r.id),r.reason&&small(r.reason),
      !archive&&row(btn("Подробнее",()=>showDetail(r.id,true),busy),
        btn("Остановить",()=>action("stop",{id:r.id}),busy||!["active","stopping"].includes(r.state)))));
    const jobRows=(archive)=>items(p).map(j=>card((j.method??"Задание")+" - "+state(j.state),
      small(date(j.updatedAt)),code(j.id),!archive&&row(btn("Подробнее",()=>showDetail(j.id,false),busy),
        btn("Отменить",()=>action("cancelJob",{id:j.id}),busy||!["queued","running"].includes(j.state)))));
    if(sessionLost)return h("p",{role:"alert"},"Сессия отозвана. Откройте новую доверенную сессию.");
    return h("main",{style:styles.root},
      row(h("h2",{style:{margin:0,flex:1,fontSize:20}},"Автоматизация"),btn("Обновить",()=>perform(()=>refresh()),busy)),
      h("p",{style:styles.muted},"ChatGPT Community. Локальное управление. Отправка сообщений не поддерживается."),
      row(...tabs.map(([v,label])=>btn(label,()=>changeTab(v),busy, {key:v,"aria-pressed":tab===v}))),
      h("div",{role:"status","aria-live":"polite"},busy?"Выполняется операция...":notice??(o?state(o.state):"Нет данных")),
      error&&h("div",{role:"alert"}, "Ошибка: "+error),
      data?.tab===tab&&tab==="overview"&&h("div",{style:{display:"grid",gap:12}},
        h("div",{style:styles.grid},card("Сервис",state(o.state),small(o.polling?"Периодический опрос":"Опрос остановлен"),o.lastError&&code(o.lastError)),
          card("Последний цикл",small(date(o.lastCycle?.at)),o.lastCycle?code(o.lastCycle):"Еще не запускался"),
          card("Хранилище",o.retention?code(o.retention):"Архивирование не включено")),
        card("Управление",small("Запуск обрабатывает и ранее сохраненную очередь. Требуется отдельное подтверждение."),
          row(field("Период опроса, мс",interval,setIntervalValue,{type:"number",min:1000,max:60000,step:1000}),
            btn("Запустить",()=>action("arm",{interval:Number(interval)}),busy||o.state!=="paused"||o.busy),
            btn("Пауза",()=>action("pause"),busy||o.state!=="armed"))),
        card("Источники событий",...(o.sources??[]).map(s=>row(h("strong",{key:s.id},s.id),small(s.type),state(s.state),s.code&&code(s.code))),
          !(o.sources??[]).length&&small("Нет настроенных источников. Конфигурация задается владельцем до открытия сервиса."))),
      data?.tab===tab&&tab==="workflows"&&(draft?h(Editor,{key:draft.originalId??"new",draft,setDraft,onSave:save,onValidate:validate,onExit:()=>setDraft(null),busy}):
        h("div",{style:{display:"grid",gap:10}},row(btn("Новый сценарий",()=>setDraft({definition:editor.newDefinition(),digest:null,originalId:null}),busy)),
          request&&card("Последний ключ ручного запуска",code(request.requestId),small("Повтор использует тот же ключ. Для нового намерения сбросьте ключ явно."),
            btn("Новый ключ для следующего запуска",()=>setRequest(null),busy)),
          ...items(p).map(r=>card(r.id,
            row(small(state(r.trigger.type)),small(r.enabled?"Включен":"Выключен"),small("Следующий запуск: "+date(r.nextAt))),
            code(r.trigger),
            row(btn("Редактировать",()=>openEditor(r.id),busy),
              r.trigger.type==="manual"?btn("Запустить",()=>manual(r.id),busy||o.state!=="armed"):
                btn(r.enabled?"Выключить":"Включить",()=>action("enable",{id:r.id,enabled:!r.enabled}),busy),
              btn("Удалить",()=>action("remove",{id:r.id,expectedDigest:r.digest}),busy||r.enabled)))))),
      data?.tab===tab&&["runs","runHistory"].includes(tab)&&h("div",{style:{display:"grid",gap:9}},...runRows(tab==="runHistory"),pager(p,offset,20,changePage,busy)),
      data?.tab===tab&&["jobs","jobHistory"].includes(tab)&&h("div",{style:{display:"grid",gap:9}},...jobRows(tab==="jobHistory"),pager(p,offset,20,changePage,busy)),
      data?.tab===tab&&tab==="events"&&card("Журнал очереди",p?.gap&&h("p",{role:"alert"},"Часть старых событий вытеснена."),
        ...((p?.events??[]).map(e=>row(small("#"+e.seq),e.type,small(date(e.at)),code(e.id)))),
        row(btn("Сначала",()=>changePage(0),busy||offset===0),btn("Следующая страница",()=>changePage(p.cursor),busy||!p?.hasMore))),
      data?.tab===tab&&tab==="permissions"&&permissions&&card("Внешние агенты",
        permissions.externalEnabled?"Локальный RPC включен":"Внешний RPC отключен",
        ...permissions.grants.map(g=>code(g)),small("Поддержанные задания текущего исполнителя: "+((permissions.jobMethods??[]).join(", ")||"нет")),small("MCP дополнительно ограничен флагами процесса. Изменение grants требует закрытия и нового подтверждения сессии."),
        small("Approval доступен только через доверенный диалог владельца. Токены, пути и секреты не показываются.")),
      detail&&card(detail.isRun?"Шаги запуска":"Детали задания",row(btn("Закрыть",()=>setDetail(null),busy),
        btn("Обновить детали",()=>showDetail(detail.value.id,detail.isRun),busy)),
        code(detail.isRun?{id:detail.value.id,state:detail.value.state,reason:detail.value.reason}:detail.value),
        ...(detail.isRun?(detail.value.steps??[]).map(s=>card(s.id+" - "+state(s.phase),s.label&&h("span",null,s.label),
          s.deadline!==null&&small("Срок: "+date(s.deadline)),
          detail.value.state==="active"&&s.phase==="active"&&s.decision===null&&typeof s.label==="string"&&row(
            btn("Подтвердить",()=>decision(s,true),busy),btn("Отклонить",()=>decision(s,false),busy)))):[])));
  }
  // Новый sessionKey обязателен при замене ownerConsole, чтобы React уничтожил старое состояние.
  return function AutomationCenter({bridge,sessionKey}){
    if(!bridge||typeof bridge.invoke!=="function"||typeof sessionKey!=="string"||!sessionKey)
      return h("p",{role:"status"},"Центр автоматизации недоступен. Требуется подключение доверенной сессии.");
    return h(CenterSession,{key:sessionKey,bridge});
  };
}
module.exports={createAutomationCenter};
