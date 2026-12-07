"use strict";

// Основной диспетчер: только явные пользовательские действия, узкий IPC.
// Отправка сообщений, выдача разрешений и фоновая генерация не реализуются здесь.
function createNativeDashboard(React,ui,config){
  const h=React.createElement,Button=ui.Button;
  const border="border-token-border-default",muted="text-xs text-secondary";
  const fieldClass="min-w-0 rounded-lg border "+border+" bg-transparent px-2 py-1.5 text-sm";
  const button=(label,onClick,disabled=false,extra={})=>h(Button,{type:"button",color:"secondary",size:"actionSm",onClick,disabled,...extra},label);
  const option=(value,label)=>h("option",{key:value,value},label);
  const errors={BUSY:"Дождись завершения текущей операции.",SESSION_CHANGED:"Локальная сессия закрыта.",
    REVISION_CONFLICT:"Запись изменилась. Обнови список.",STALE_CURSOR:"Список изменился. Обнови его.",
    ANSWER_CHANGED:"Ответ изменился. Обнови список.",SEND_NOT_ACCEPTED:"Отправка не подтверждена. Проверь чат перед повторной попыткой.",ARCHIVE_NOT_CONNECTED:"Локальный архив не подключен.",
    STALE_SNAPSHOT:"Архив изменился. Повтори обновление.",WORKSPACE_BUSY:"Хранилище рабочих потоков занято.",
    INVALID_INDEX:"Не удалось прочитать локальный индекс.",INDEX_UNAVAILABLE:"Индекс архива недоступен.",
    CHAT_ALREADY_BOUND:"Беседа уже входит в рабочий поток.",INVALID_THREAD:"Проверь название и настройки потока."};
  const date=value=>value?new Date(value).toLocaleString("ru-RU",{dateStyle:"short",timeStyle:"short"}):"Нет снимка";
  const initialFilter=()=>({offset:0,limit:50,revision:null,folderId:null,allFolders:true,includeHidden:false,status:null,
    unreadOnly:false,search:"",projectId:null,allProjects:true,sort:"priority",subfolders:true,kind:"thread"});
  const statusColor={continue:"var(--color-text-success,#289458)",attention:"var(--color-text-warning,#b87b27)",generating:"var(--color-text-accent,#468acf)"};
  function projectNames(org,rows){
    const map=new Map();
    for(const p of org?.archiveProjects??[])map.set(p.id,p.title);
    for(const p of org?.projects??[])map.set(p.cloudProjectId,p.title);
    const ids=new Set([...(org?.observedProjects??[]),...(org?.folders??[]).map(f=>f.projectId).filter(Boolean),...rows.map(r=>r.projectId).filter(Boolean)]);
    let missing=0;for(const id of ids)if(!map.has(id))map.set(id,"Проект без названия "+(++missing));
    return map;
  }
  function folders(org){
    const list=org?.folders??[],result=[];
    function walk(parent,depth){for(const f of list.filter(x=>x.parentId===parent).sort((a,b)=>a.order-b.order||a.name.localeCompare(b.name))){
      result.push({...f,depth});walk(f.id,depth+1);
    }}
    walk(null,0);return result;
  }
  function label(text,node){return h("label",{className:"flex min-w-0 flex-col gap-1 text-xs text-secondary"},text,node);}
  function select(value,change,options,disabled,extra={}){return h("select",{className:fieldClass,value,disabled,onChange:e=>change(e.target.value),...extra},...options.map(([v,t])=>option(v,t)));}
  function field(value,change,disabled,extra={}){return h("input",{className:fieldClass,value,disabled,onChange:e=>change(e.target.value),...extra});}
  function Checkbox({text,value,change,disabled}){return h("label",{className:"flex items-center gap-1.5 text-sm text-secondary"},h("input",{type:"checkbox",checked:value,disabled,onChange:e=>change(e.target.checked)}),text);}
  function Advanced({invoke,initial,onBack}){
    const host=React.useRef(null);
    const [error,setError]=React.useState(null),[pending,setPending]=React.useState(false);
    React.useLayoutEffect(()=>{
      const root=host.current.shadowRoot??host.current.attachShadow({mode:"open"});
      let dispose,stopped=false;
      async function rpc(action,params){
        if(stopped)return {ok:false,code:"SESSION_CHANGED"};
        setPending(true);
        try{return await invoke(action,params);}finally{if(!stopped)setPending(false);}
      }
      function build(parent,nodes){for(const n of nodes){if(typeof n==="string"){parent.append(document.createTextNode(n));continue;}
        const node=document.createElement(n.tag);for(const [k,v] of Object.entries(n.attrs))node.setAttribute(k,v);
        build(node,n.children);parent.append(node);}}
      try{
        const css=new CSSStyleSheet();css.replaceSync(config.advancedCss);root.adoptedStyleSheets=[css];
        const body=document.createElement("div");body.className="community-body"+(initial?.view?" community-focused":"");build(body,config.advancedTree);root.append(body);
        void Promise.resolve().then(()=>{if(!stopped)dispose=config.mountAdvanced(rpc,root,initial);}).catch(()=>{
          if(!stopped)setError("Не удалось открыть расширенное управление.");
        });
      }catch{root.replaceChildren();setError("Не удалось открыть расширенное управление.");}
      return()=>{stopped=true;dispose?.();root.replaceChildren();};
    },[invoke,initial]);
    return h("div",{className:"flex h-full min-h-0 flex-col"},
      h("div",{className:"flex items-center gap-3 border-b p-2 "+border},button("К списку потоков",onBack,pending),h("span",{className:muted},initial?.view==="continuation"?"Поколения и перенос":initial?.view==="automation"?"Автопродолжение":"Организация (временный редактор)")),
      error&&h("p",{role:"alert",className:"p-3 text-sm"},error),h("div",{ref:host,className:"flex-1 min-h-0 overflow-hidden"}));
  }
  function Dashboard({invoke,navigate,makeRoute,onClose,nativeCache,background,startNewChat,quickSend}){
    const [org,setOrg]=React.useState(null),[page,setPage]=React.useState(null),[filter,setFilter]=React.useState(initialFilter),
      [search,setSearch]=React.useState(""),[detail,setDetail]=React.useState(null),[preview,setPreview]=React.useState(null),
      [busy,setBusy]=React.useState(false),[error,setError]=React.useState(null),[notice,setNotice]=React.useState(null),
      [advanced,setAdvanced]=React.useState(null),[edit,setEdit]=React.useState(null),[folderName,setFolderName]=React.useState(null),[nodeEdit,setNodeEdit]=React.useState(null),[promoting,setPromoting]=React.useState(null),[collapsed,setCollapsed]=React.useState({}),
      [importing,setImporting]=React.useState(false),[register,setRegister]=React.useState(null),[instructions,setInstructions]=React.useState(null),
      [liveEnabled,setLiveEnabled]=React.useState(true),[liveMap,setLiveMap]=React.useState({}),[liveNotice,setLiveNotice]=React.useState(null),
      [liveProgress,setLiveProgress]=React.useState(null),[policy,setPolicy]=React.useState(null),[transfer,setTransfer]=React.useState(null),[link,setLink]=React.useState(null),
      [nativeState,setNativeState]=React.useState(()=>nativeCache?.snapshot()??{enabled:false,rows:{}}),[catalogDiagnostic,setCatalogDiagnostic]=React.useState(null);
    const alive=React.useRef(false),locked=React.useRef(false),stopImport=React.useRef(false),
      liveTick=React.useRef(null),liveCursor=React.useRef(0),livePause=React.useRef(0),liveNext=React.useRef(0),liveWait=React.useRef(null),livePending=React.useRef(null),nativeSaved=React.useRef(new Map());
    const reset=f=>({...f,offset:0,revision:null});
    async function rpc(action,params={}){
      if(!alive.current)throw Error("SESSION_CHANGED");
      const r=await invoke(action,params);
      if(!alive.current)throw Error("SESSION_CHANGED");
      if(!r?.ok)throw Error(r?.code??"WORKSPACE_UNAVAILABLE");return r.result;
    }
    function clearDetail(){setDetail(null);setPreview(null);setEdit(null);setInstructions(null);setPolicy(null);setTransfer(null);setLink(null);setNodeEdit(null);setFolderName(null);setPromoting(null);}
    async function refresh(f=filter){
      const o=await rpc("organization");
      if(f.folderId!==null&&!o.folders.some(x=>x.id===f.folderId))f=reset({...f,folderId:null,allFolders:true});
      const p=await rpc("page",f);
      if(p.revision!==o.revision)throw Error("STALE_CURSOR");
      setOrg(o);setPage(p);setFilter(f);
      if(background)background.refresh();
      else if(nativeCache){
        const n=await rpc("nativeTargets");nativeCache.replaceTargets(n.targets);
        if(!nativeCache.snapshot().enabled)nativeCache.setEnabled(true);
      }
      return o;
    }
    async function run(work){
      // Не теряем нажатие, пришедшее во время короткого локального IPC опроса.
      if(locked.current&&liveWait.current)await liveWait.current;
      if(!alive.current||locked.current)return;
      locked.current=true;setBusy(true);setError(null);setNotice(null);
      try{await work();}catch(e){if(alive.current)setError(errors[e.message]??("Операция: "+e.message));}
      finally{locked.current=false;if(alive.current)setBusy(false);}
    }
    React.useEffect(()=>{
      alive.current=true;let cancelled=false;
      void Promise.resolve().then(()=>{if(!cancelled)void run(async()=>{
        const f=initialFilter(),o=await refresh(f);
        if(o.archiveConnected)await importArchive(f,true);
      });});
      return()=>{cancelled=true;alive.current=false;stopImport.current=true;};
    },[invoke]);
    React.useEffect(()=>{
      if(!nativeCache)return;
      setNativeState(nativeCache.snapshot());
      return nativeCache.subscribe(()=>setNativeState(nativeCache.snapshot()));
    },[nativeCache]);
    const backgroundChanged=React.useRef(false);
    React.useEffect(()=>background?.subscribe(()=>{backgroundChanged.current=true;}),[background]);
    const remembered=React.useRef(new Set());
    async function rememberClosures(){
      const snapshot=nativeCache?.snapshot();if(!snapshot?.enabled)return false;
      let changed=false;
      for(const [threadId,n] of Object.entries(snapshot.rows)){
        if(!["context_exhausted","read_only"].includes(n.transport)||remembered.current.has(n.conversationRef+":"+n.transport))continue;
        try{
          const r=await rpc("rememberContext",{threadId,conversationRef:n.conversationRef,reason:n.transport});
          remembered.current.add(n.conversationRef+":"+n.transport);changed=changed||r.changed;
        }catch(e){if(!["ACTION_UNAVAILABLE","NOT_FOUND"].includes(e.message))throw e;remembered.current.add(n.conversationRef+":"+n.transport);}
      }
      return changed;
    }
    async function rememberNativeStates(){
      const snapshot=nativeCache?.snapshot();if(!snapshot?.enabled)return false;
      let changed=false;
      for(const [threadId,n] of Object.entries(snapshot.rows)){
        if(!["idle","failed"].includes(n.transport)||n.transport==="idle"&&!n.answer)continue;
        const answer=n.transport==="idle"?n.answer:null,signature=JSON.stringify([n.transport,answer]);
        if(nativeSaved.current.get(n.conversationRef)===signature)continue;
        try{
          const r=await rpc("rememberNative",{threadId,conversationRef:n.conversationRef,transport:n.transport,answer});
          nativeSaved.current.set(n.conversationRef,signature);changed=changed||r.changed;
        }catch(e){if(!["ACTION_UNAVAILABLE","NOT_FOUND"].includes(e.message))throw e;nativeSaved.current.set(n.conversationRef,signature);}
      }
      return changed;
    }
    function storedNative(r){
      const n=r.nativeObservation;
      return n?{transport:n.transport,answer:n.answer,checkedAt:n.at,stored:true,lastAnswer:n.lastWsp?{record:n.lastWsp}:null}:null;
    }
    function displayNative(r){return nativeFor(r)??storedNative(r);}
    function closureFor(r){
      if(r.closure?.reason==="context_exhausted"||nativeFor(r)?.transport==="context_exhausted")return "Контекст исчерпан";
      if(r.closure||nativeFor(r)?.transport==="read_only"||liveFor(r)?.state==="closed")return "Чат только для чтения";
      return null;
    }
    function nativeFor(r){
      const n=nativeState.rows[r.id];
      return nativeState.enabled&&n?.conversationRef===r.conversationRef?n:null;
    }
    function sameNativeAnswer(r,n){
      const a=n?.answer,w=a?.record;
      return n?.transport==="idle"&&!!w&&a.messageId===r.answerMessageId&&
        w.status===r.modelStatus&&w.summary===r.summary&&w.next===r.next&&w.progress===r.progress;
    }
    function sameAnswer(a,b){return !!a?.record&&!!b?.record&&a.messageId===b.messageId&&["wsp","status","summary","next","progress"].every(k=>a.record[k]===b.record[k]);}
    function validPreview(v,row,n){
      if(!v||closureFor(row)||v.answerKey!==(row.answerKey??null))return false;
      if(v.nativeAnswer)return n?.transport==="idle"&&sameAnswer(v.nativeAnswer,n.answer);
      return !n||sameNativeAnswer(row,n);
    }
    function nativeLabel(r,n,statuses=org?.statuses){
      if(n.transport==="generating")return "Генерирует";
      if(n.transport==="context_exhausted")return "Контекст исчерпан";
      if(n.transport==="failed")return "Ошибка генерации";
      if(n.answer?.record){
        if(r.manualOverride&&sameNativeAnswer(r,n))return r.statusLabel;
        const status=n.answer.record.status;
        return statuses?.find(x=>x.id===status)?.label??"Не классифицирован";
      }
      return n.answer?.reason==="NO_BLOCK"?"Завершено, нет WSP":n.answer?.reason==="AMBIGUOUS_ASSISTANT_TURN"?"Завершено, неоднозначный ответ":n.answer?"Не классифицирован":"Завершено, ответ не проверен";
    }
    React.useEffect(()=>{
      if(!preview||!detail)return;
      const c=detail.data.chat,p=c.projection,row={...detail.row,closure:c.closure??null,nativeObservation:c.nativeObservation??null,answerKey:p?.answer?.key??null,
        answerMessageId:p?.answer?.messageId,modelStatus:p?.semantic.status,summary:p?.semantic.summary,next:p?.semantic.next,progress:p?.semantic.progress};
      if(!validPreview(preview,row,displayNative(row)))setPreview(null);
    },[nativeState,detail,preview]);
    // Опрос только пока виден диспетчер, без фонового обхода облачного архива.
    // На каждом тике одна активная строка. Редактирование и просмотр деталей
    // имеют приоритет, а запросы сериализованы с остальными действиями.
    liveTick.current=async()=>{
      if(!alive.current||locked.current||advanced)return;
      const diag=background?.diagnostics?.();
      if(diag)setCatalogDiagnostic(old=>JSON.stringify(old)===JSON.stringify(diag)?old:diag);
      // Сначала сохраняем локальные признаки закрытия независимо от сетевой паузы.
      const candidates=(page?.items??[]).filter(r=>r.kind==="thread"&&r.lifecycle==="open"&&r.visibility==="normal"&&r.availability!=="unavailable"&&!closureFor(r)&&!nativeFor(r)&&!r.localKnown&&!liveFor(r));
      // Сетевой опрос не меняет disabled у элементов всего диспетчера.
      locked.current=true;
      let release;liveWait.current=new Promise(resolve=>{release=resolve;});
      try{
        const closedChanged=background?false:await rememberClosures(),nativeChanged=background?false:await rememberNativeStates();
        if(closedChanged||nativeChanged||backgroundChanged.current&&!edit&&!preview&&!policy&&!transfer&&!link){
          backgroundChanged.current=false;
          await refresh(reset(filter));
          if(detail){const d=await rpc("detail",{kind:detail.row.kind,id:detail.row.id});setDetail({...detail,data:d});}
        }
        if(filter.kind!=="thread"||!liveEnabled||Date.now()<livePause.current)return;
        if(edit||preview||policy||transfer||link){setLiveProgress("Опрос на паузе: открыто редактирование или подготовка действия");return;}
        if(livePending.current&&nativeCache?.snapshot().rows[livePending.current.id]?.conversationRef===livePending.current.conversationRef){
          const pending=livePending.current;
          await rpc("liveCancel");livePending.current=null;
          setLiveMap(old=>{
            if(old[pending.id]?.state!=="reading"||old[pending.id]?.conversationRef!==pending.conversationRef)return old;
            const next={...old};delete next[pending.id];return next;
          });
        }
        if(!livePending.current&&!candidates.length){setLiveProgress("Состояния известны локально");return;}
        let r=livePending.current?await rpc("livePoll"):{state:"idle"};
        if(r.state==="idle"){
          if(!candidates.length){setLiveProgress("Все доступные потоки проверены или генерируют");return;}
          if(Date.now()<liveNext.current){setLiveProgress("Ожидание следующей проверки");return;}
          const row=candidates[liveCursor.current++%candidates.length];
          liveNext.current=Date.now()+8000;
          if(nativeCache?.snapshot().rows[row.id]?.conversationRef===row.conversationRef)return;
          r=await rpc("liveStep",{threadId:row.id});
          if(r.state==="checking")livePending.current={id:row.id,conversationRef:row.conversationRef};
        }
        if(!alive.current)return;
        if(r.changed){
          await refresh(reset(filter));
          if(detail){
            const d=await rpc("detail",{kind:detail.row.kind,id:detail.row.id});
            setDetail({...detail,data:d});
          }
        }
        if(r.state!=="checking")livePending.current=null;
        if(r.state==="checking"){
          const title=candidates.find(x=>x.id===r.threadId)?.title??"Поток";
          const phase={projects:"Получение списка проектов",status:"Проверка генерации",history:"Чтение завершенного ответа",archive:"Ожидание записи в архив"}[r.phase]??"Проверка";
          if(r.phase==="history"||r.phase==="archive"){
            const row=candidates.find(x=>x.id===r.threadId);
            if(row)setLiveMap(old=>old[r.threadId]?.state==="reading"?old:{...old,[r.threadId]:{
              state:"reading",conversationRef:row.conversationRef,checkedAt:Date.now(),answerChecked:false}});
          }
          setLiveProgress(phase+": "+title+" ("+Math.max(0,Math.floor((Date.now()-(r.startedAt??Date.now()))/1000))+" с)");
          return;
        }
        if(r.state==="cooldown"){
          livePause.current=r.retryAt;setLiveNotice("Пауза запросов до "+date(r.retryAt));setLiveProgress(null);return;
        }
        setLiveMap(old=>({...old,[r.threadId]:r}));
        setLiveNotice(null);
        setLiveProgress("Последняя проверка: "+(candidates.find(x=>x.id===r.threadId)?.title??"Поток")+" / "+date(r.checkedAt));
      }catch(e){
        if(!alive.current)return;
        setLiveNotice(errors[e.message]??("Живые статусы: "+e.message));setLiveProgress(null);
        if(e.message==="AUTH_UNAVAILABLE"||e.message==="SESSION_CHANGED"){setLiveEnabled(false);setLiveMap({});}
        else livePause.current=Date.now()+15000;
      }finally{locked.current=false;liveWait.current=null;release();}
    };
    React.useEffect(()=>{
      if(advanced)return;
      let cancelled=false;
      void Promise.resolve().then(()=>{if(!cancelled)void liveTick.current?.();});
      const timer=setInterval(()=>{if(!cancelled)void liveTick.current?.();},1000);
      return()=>{cancelled=true;clearInterval(timer);};
    },[invoke,liveEnabled,!!advanced,filter.kind]);
    function liveFor(r){
      const v=liveMap[r.id];
      return r.lifecycle==="open"&&v?.conversationRef===r.conversationRef?v:null;
    }
    function canPrepare(r){
      const n=displayNative(r);
      if(closureFor(r)||r.visibility!=="normal"||r.availability==="unavailable"||r.kind==="thread"&&r.lifecycle!=="open")return false;
      if(n)return n.transport==="idle"&&!!n.answer?.record;
      const v=liveFor(r);
      return r.kind!=="thread"||r.lifecycle!=="open"||sameNativeAnswer(r,n)||(!n&&r.localKnown&&r.status!=="unclassified")||v?.state==="complete"&&(v.answerChecked||v.answerKey===r.answerKey&&r.status!=="unclassified");
    }
    function quickCandidate(r){
      if(!quickSend||!r.quickAction||!canPrepare(r)||!route(r))return null;
      const n=nativeFor(r);
      // Не отправляем по историческому статусу или по старой политике.
      if(n?.transport!=="idle"||!n.answer?.record||
        !(r.nativeObservation?sameAnswer(n.answer,r.nativeObservation.answer):sameNativeAnswer(r,n)))return null;
      return quickSend.capture(r,n.answer);
    }
    function quickLabel(action){
      const text=action.template.replace(/\s+/g," ").trim();
      return "Отправить: "+(text.length<=42?text:text.slice(0,39)+"...");
    }
    async function sendQuick(r){
      const candidate=quickCandidate(r);
      if(!candidate)throw Error("ANSWER_CHANGED");
      const d=await rpc("detail",{kind:r.kind,id:r.id}),fresh=await resolvePreview(r,d);
      if(fresh.v.status!==r.quickAction.status||fresh.v.template!==r.quickAction.template||
        fresh.v.requiresDecision!==r.quickAction.requiresDecision)throw Error("ANSWER_CHANGED");
      const result=await quickSend.send(candidate,fresh.v.template,()=>alive.current);
      if(!result?.accepted)throw Error("SEND_NOT_ACCEPTED");
      setPreview(null);setNotice("Сообщение принято штатным клиентом: "+r.title);
    }
    function actionHint(r){
      if(canPrepare(r))return "Подготовить ручное действие по последнему WSP";
      if(closureFor(r))return "Чат закрыт";
      if(r.visibility!=="normal"||r.availability==="unavailable"||r.kind==="thread"&&r.lifecycle!=="open")return "Поток неактивен или недоступен";
      if(displayNative(r)?.transport==="generating"||liveFor(r)?.state==="generating")return "Ответ еще генерируется";
      if(displayNative(r)?.transport==="failed")return "Генерация завершилась ошибкой";
      return "Нет классифицированного завершенного WSP";
    }
    function liveLabel(r,v){
      if(!v)return liveEnabled&&r.kind==="thread"&&r.lifecycle==="open"&&!r.localKnown&&r.status==="unclassified"?"Ожидает проверки":null;
      if(v.state==="generating")return "Генерация (последняя проверка)";
      if(v.state==="reading")return "Завершено";
      if(v.state==="failed")return "Ошибка генерации";
      if(v.state==="closed")return "Чат закрыт";
      if(v.state==="unknown")return "Статус неизвестен";
      if(v.state==="complete"&&v.reason==="NO_BLOCK"&&!r.manualOverride)return "Завершено, нет WSP";
      if(v.state==="complete"&&v.reason)return r.status!=="unclassified"?r.statusLabel:"Завершено";
      if(v.state==="complete"&&!v.answerChecked)return r.status!=="unclassified"?r.statusLabel:"Завершено, WSP не проверен";
      return r.statusLabel;
    }
    function liveInfo(r,v){
      if(!v)return r.lifecycle==="paused"?"На паузе":r.freshness==="archive_only"?"Снимок":r.freshness==="observed"?"Последнее наблюдение":"Нет данных";
      if(v.state==="reading")return "Получение снимка";
      if(v.archiveReason)return "Архив: "+v.archiveReason;
      if(v.state==="complete"&&!v.answerChecked&&r.status!=="unclassified")
        return "Последний WSP: "+(r.freshness==="archive_only"?"архив":"наблюдение");
      return "Проверено "+date(v.checkedAt);
    }
    function change(p){const next=reset({...filter,...p});clearDetail();void run(async()=>{
      if(liveEnabled&&next.kind!=="thread"){await rpc("liveCancel");livePending.current=null;setLiveMap({});setLiveNotice(null);}
      await refresh(next);
    });}
    async function mutate(action,params,{next=reset(filter),keep=null}={}){
      await rpc(action,params);clearDetail();await refresh(next);
      if(keep)await openDetail(keep);
    }
    async function openDetail(r,prepare=false){
      const d=await rpc("detail",{kind:r.kind,id:r.id});
      if(!d?.chat)throw Error("NOT_FOUND");
      setDetail({row:r,data:d});setPreview(null);setEdit(null);setTransfer(null);setLink(null);
      if(prepare)await prepareAction(r,d);
    }
    function currentNative(r,d){
      const cache=nativeCache?.snapshot(),n=cache?.enabled?cache.rows[r.id]:null;
      return n?.conversationRef===r.conversationRef?n:storedNative({nativeObservation:d.chat.nativeObservation});
    }
    async function resolvePreview(r,d){
      if(d.chat.id!==r.conversationRef||d.chat.closure||d.chat.visibility!=="normal"||d.chat.availability==="unavailable"||d.thread&&d.thread.lifecycle!=="open")throw Error("CONTINUATION_UNAVAILABLE");
      const n=currentNative(r,d);
      if(n){
        if(n.transport!=="idle"||!n.answer?.record)throw Error("ANSWER_CHANGED");
        const p=d.chat.projection;
        const matching=sameNativeAnswer({answerMessageId:p?.answer?.messageId,modelStatus:p?.semantic.status,summary:p?.semantic.summary,
          next:p?.semantic.next,progress:p?.semantic.progress},n);
        if((!matching||d.chat.nativeObservation)&&!sameAnswer(n.answer,d.chat.nativeObservation?.answer)){
          // Сохраняем именно наблюдение, не скачиваем историю и не выдаем разрешения.
          if(r.kind!=="thread")throw Error("ANSWER_CHANGED");
          await rpc("rememberNative",{threadId:r.id,conversationRef:r.conversationRef,transport:"idle",answer:n.answer});
          d=await rpc("detail",{kind:r.kind,id:r.id});
          if(d.chat.id!==r.conversationRef||d.chat.closure)throw Error("ANSWER_CHANGED");
        }
        const now=currentNative(r,d);
        if(now?.transport!=="idle"||!sameAnswer(n.answer,now.answer))throw Error("ANSWER_CHANGED");
      }
      const p=d.chat.projection,matching=n&&sameNativeAnswer({answerMessageId:p?.answer?.messageId,modelStatus:p?.semantic.status,
        summary:p?.semantic.summary,next:p?.semantic.next,progress:p?.semantic.progress},n);
      const v=await rpc("preview",{revision:d.revision,kind:r.kind,id:r.id,answerKey:p?.answer?.key??null,
        ...(n&&!matching?{nativeAnswer:n.answer}:{})});
      const now=currentNative(r,d);
      if(n&&(now?.transport!=="idle"||!sameAnswer(n.answer,now.answer))||!n&&now)throw Error("ANSWER_CHANGED");
      return {v,d};
    }
    async function prepareAction(r,d){
      const result=await resolvePreview(r,d);
      setDetail({row:r,data:result.d});setPreview(result.v);
    }
    async function copyPreview(r,v,open=false){
      const d=await rpc("detail",{kind:r.kind,id:r.id});
      const fresh=await resolvePreview(r,d);
      if(fresh.v.answerKey!==v.answerKey||fresh.v.template!==v.template||fresh.v.status!==v.status||
        !!fresh.v.nativeAnswer!==!!v.nativeAnswer||v.nativeAnswer&&!sameAnswer(v.nativeAnswer,fresh.v.nativeAnswer))throw Error("ANSWER_CHANGED");
      await copy(v.template);if(open)await openChat(r);
    }
    function route(r){
      if(typeof navigate!=="function"||typeof makeRoute!=="function"||
        typeof r.conversationId!=="string"||!/^[a-zA-Z0-9_-]{1,128}$/.test(r.conversationId)||
        !(r.projectId===null||typeof r.projectId==="string"&&/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(r.projectId)))return null;
      const expected=r.projectId===null?"/c/"+r.conversationId:"/g/"+r.projectId+"/c/"+r.conversationId;
      try{const actual=makeRoute(r.conversationId,{gizmoId:r.projectId});return actual===expected?actual:null;}catch{return null;}
    }
    async function openChat(r){
      const target=route(r);if(!target)throw Error("ACTION_UNAVAILABLE");
      // Открываем только выбранный чат. Никаких вставок и отправок.
      await navigate(target);if(alive.current)onClose();
    }
    async function openTransfer(r){
      if(r.kind!=="thread")throw Error("CONTINUATION_UNAVAILABLE");
      const d=await rpc("detail",{kind:"thread",id:r.id}),c=d.chat;
      if(c.id!==r.conversationRef||d.thread.lifecycle!=="open"||c.visibility!=="normal"||c.availability==="unavailable")
        throw Error("CONTINUATION_UNAVAILABLE");
      const n=nativeCache?.snapshot()?.rows[r.id];
      if(n?.conversationRef===c.id&&n.transport==="generating")throw Error("CONTINUATION_UNAVAILABLE");
      if(n?.conversationRef===c.id&&["context_exhausted","read_only"].includes(n.transport)&&!remembered.current.has(c.id+":"+n.transport)){
        await rpc("rememberContext",{threadId:r.id,conversationRef:c.id,reason:n.transport});remembered.current.add(c.id+":"+n.transport);
      }
      const id=c.conversationId,project=c.cloudProjectId;
      if(!/^[a-zA-Z0-9_-]{1,128}$/.test(id)||!(project===null||/^g-p-[a-zA-Z0-9_-]{1,128}$/.test(project)))
        throw Error("INVALID_CAPSULE_URL");
      const url="https://chatgpt.com"+(project?"/g/"+project:"")+"/c/"+id;
      let context=nativeCache?.captureTransfer?.(r.id,c.id)??null;
      if(!context)context=await rpc("transferContext",{threadId:r.id,conversationRef:c.id});
      const section=(name,value)=>name+":\n"+(value??"[Не найдено в доступной истории]");
      const prompt=["Восстанови контекст и продолжи работу в рамках рабочего потока: "+d.thread.title,
        "Предыдущий чат: "+url,
        "Ниже материалы предыдущего поколения. Проверь актуальное состояние проекта и не считай старые разрешения новыми полномочиями. Обрывок ответа не означает, что описанная работа завершена.",
        section("Последнее полное сообщение ассистента с WSP",context?.previous?.text),
        section("Сохранившийся ход работы после последнего WSP (команды и ответы по порядку)",context?.fragment?.text),
        ...(!context?.commandInFragment?[section("Последняя команда пользователя, сохранившаяся в истории",context?.command?.text)]:[]),
        "Восстанови контекст и продолжи. Учитывай последнее фактическое состояние и сохраняй формат WSP."].join("\n\n");
      const v=await rpc("continuationView",{threadId:r.id});
      clearDetail();setTransfer({row:{...r,conversationId:id,projectId:project,title:d.thread.title},context,url,prompt,draft:v.draft,revision:v.revision});
    }
    async function loadLink(r,query="",offset=0,revision=null){
      const v=await rpc("continuationView",{threadId:r.id});
      if(v.source.conversationRef!==r.conversationRef||!v.available)throw Error("CONTINUATION_UNAVAILABLE");
      const p=await rpc("page",{...initialFilter(),kind:"chat",projectId:v.source.projectId,allProjects:false,search:query,sort:"recent",offset,limit:50,revision});
      if(p.revision!==v.revision)throw Error("STALE_CURSOR");
      clearDetail();setLink({row:r,query,page:p,draft:v.draft,offset});
    }
    function linkPane(){
      const l=link;
      return h("aside",{className:"flex min-h-0 flex-col overflow-y-auto border-l p-3 gap-3 "+border,style:{width:"clamp(320px,45%,650px)",flexShrink:0}},
        h("div",{className:"flex items-center gap-2"},h("strong",{className:"flex-1"},"Продолжение: "+l.row.title),button("Закрыть",()=>setLink(null),busy)),
        h("p",{className:muted},"Выбери уже существующий чат того же проекта. Он станет активным поколением, старый сохранится в истории."),
        l.draft&&h("p",{className:muted},"Выбор заменит незавершенный черновик переноса."),
        h("form",{className:"flex gap-2",onSubmit:e=>{e.preventDefault();void run(()=>loadLink(l.row,l.query));}},
          field(l.query,v=>setLink({...l,query:v}),busy,{placeholder:"Название нового чата",type:"search",maxLength:200,"aria-label":"Поиск продолжения"}),
          h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Найти")),
        !l.page.items.length&&h("p",{className:muted},"Нет свободных бесед в этом проекте. Открой нужный чат в штатном клиенте и вернись сюда."),
        ...l.page.items.map(r=>h("div",{key:r.id,className:"flex items-center justify-between gap-2 border-b py-2 "+border},
          h("div",{className:"min-w-0 flex-1"},h("div",{className:"break-words text-sm"},r.title),
            h("small",{className:muted},date(r.observedAt)+(r.archivePresent?" / Архив":" / Локальный каталог"))),
          button("Сделать продолжением",()=>void run(async()=>{
            await rpc("existingContinuation",{threadId:l.row.id,conversationRef:l.row.conversationRef,targetId:r.conversationId});
            clearDetail();await refresh(reset(filter));setNotice("Продолжение привязано. Старый чат сохранен как поколение.");
          }),busy||r.availability==="unavailable"||!!r.closure||r.transport==="generating"))),
        h("div",{className:"flex items-center gap-2"},button("Назад",()=>void run(()=>loadLink(l.row,l.query,Math.max(0,l.offset-50),l.page.revision)),busy||l.offset===0),
          button("Далее",()=>void run(()=>loadLink(l.row,l.query,l.page.nextOffset,l.page.revision)),busy||l.page.nextOffset===null)));
    }
    async function createSuccessor(t){
      if(!background||typeof startNewChat!=="function"||t.draft||!t.prompt.trim())throw Error("CONTINUATION_UNAVAILABLE");
      const p=await rpc("nativeTransferPrepare",{threadId:t.row.id,conversationRef:t.row.conversationRef,sourceUrl:t.url});
      // Маркер нужен только для автоматической привязки после обычной отправки.
      const prompt=t.prompt.trim()+"\n\nИдентификатор переноса рабочего потока: "+p.id;
      setTransfer({...t,draft:{id:p.id,nativeTransfer:true},revision:p.revision});
      background.refresh();
      await startNewChat(t.row.projectId,prompt,draft=>background.trackDraft(p.id,draft));
      if(alive.current)onClose();
    }
    function transferPane(){
      const t=transfer,c=t.context;
      const source=c?.source==="native_cache"?"Кеш приложения":c?.source==="archive"?"Локальный архив / "+date(c.capturedAt):"История недоступна";
      // Ручной путь остается для случая несовместимого или недоступного кеша.
      const newRoute=t.row.projectId===null?"/":"/g/"+t.row.projectId+"/project";
      return h("aside",{className:"flex min-h-0 flex-col overflow-y-auto border-l p-3 gap-3 "+border,style:{width:"clamp(320px,45%,650px)",flexShrink:0}},
        h("div",{className:"flex items-center gap-2"},h("h2",{className:"flex-1 font-semibold"},"Перенос: "+t.row.title),button("Закрыть",()=>setTransfer(null),busy)),
        h("p",{className:muted},source),
        (!c||!c.previous||!c.command?.text||!c.completeBranch||c.truncated||c.source==="archive")&&
          h("p",{className:"text-sm"},"Проверь полноту перед отправкой: отсутствующие фрагменты отмечены в тексте. Архив может быть старее текущей беседы."),
        h("p",{className:muted},background&&startNewChat?"Новый чат откроется с заполненным контекстом. После штатной отправки он автоматически заменит активное поколение.":"Скопируй подготовленное сообщение в новый чат того же проекта. Затем свяжи его с рабочим потоком."),
        t.draft&&h("p",{className:muted},"У потока уже есть незавершенный перенос. Можно отменить привязку и подготовить новую."),
        h("textarea",{className:fieldClass,value:t.prompt,rows:18,"aria-label":"Контекст для нового чата",onChange:e=>setTransfer({...t,prompt:e.target.value})}),
        h("div",{className:"flex flex-wrap gap-2"},
          background&&startNewChat&&button("Создать новый чат",()=>void run(()=>createSuccessor(t)),busy||!!t.draft||!t.prompt.trim()),
          t.draft&&button("Отменить незавершенный перенос",()=>void run(async()=>{
            const v=await rpc("continuationView",{threadId:t.row.id});
            if(v.draft?.id!==t.draft.id)throw Error("CAPSULE_STALE");
            const r=await rpc("capsuleDiscard",{revision:v.revision,id:t.draft.id,threadId:t.row.id});
            background?.refresh();setTransfer({...t,draft:null,revision:r.revision});
          }),busy),
          button("Копировать перенос",()=>void run(()=>copy(t.prompt)),busy||!t.prompt.trim()),
          button(t.row.projectId===null?"Копировать и открыть новый чат":"Копировать и открыть проект",()=>void run(async()=>{
            await copy(t.prompt);await navigate(newRoute);if(alive.current)onClose();
          }),busy||typeof navigate!=="function"||!t.prompt.trim()),
          button("Выбрать существующее продолжение",()=>void run(()=>loadLink(t.row)),busy),
          button("Поколения и связь чатов",()=>showAdvanced(t.row,"continuation"),busy),
          button("Открыть предыдущий чат",()=>void run(()=>openChat(t.row)),busy||!route(t.row))));
    }
    async function copy(text){await navigator.clipboard.writeText(text);if(alive.current)setNotice("Скопировано. Проверь актуальный чат перед отправкой.");}
    async function showInstructions(scope="global",id=null){
      const r=await rpc("instructions",{scope,id});setInstructions(r.text);
    }
    function promote(r){
      const title=Array.from(r.title.trim()).slice(0,120).join("")||"Рабочий поток",folderId=r.assignedFolderId??null;
      if(r.projectId&&fs.some(f=>f.projectId===r.projectId)){setPromoting({r,title,folderId});return;}
      void run(()=>createFlow(r,title,folderId));
    }
    async function createFlow(r,title,folderId){
      await mutate("threadCreate",{revision:page.revision,title,folderId,conversationRef:r.conversationRef,conversationRevision:r.conversationRevision});
      setNotice("Поток создан. Он доступен на вкладке «Потоки».");
    }
    function promoteForm(){
      if(!promoting)return null;const p=promoting;
      return h("form",{className:"flex flex-wrap gap-2 items-end",onSubmit:e=>{e.preventDefault();void run(()=>createFlow(p.r,p.title,p.folderId));}},
        label("Название потока",field(p.title,v=>setPromoting({...p,title:v}),busy,{maxLength:120,required:true})),
        label("Подпроект",select(p.folderId??"",v=>setPromoting({...p,folderId:v||null}),assignmentOptions(p.r.projectId,p.folderId),busy)),
        h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Создать поток"),button("Отмена",()=>setPromoting(null),busy));
    }
    function markSeen(r){
      void run(()=>mutate("seen",{revision:page.revision,id:r.conversationRef,entityRevision:r.conversationRevision,answerKey:r.answerKey}));
    }
    async function importArchive(f=reset(filter),quiet=false){
      clearDetail();stopImport.current=false;setImporting(true);
      let start=true,remaining=0,processed=0,submitted=0,skipped=0,errors=0,unchanged=0;
      try{
        do{
          const r=await rpc("syncArchive",{start});start=false;remaining=r.remaining;unchanged=r.unchanged;
          processed+=r.processed;submitted+=r.submitted;skipped+=r.skipped;errors+=r.errors.length;
          if(remaining){
            setNotice("Локальный архив: "+submitted+" обновлено, "+remaining+" осталось.");
            await new Promise(resolve=>setTimeout(resolve,0));
          }
        }while(remaining>0&&!stopImport.current&&alive.current);
        if(!quiet||submitted>0)await refresh(reset(f));
        if(!quiet||submitted>0||errors>0||remaining>0)
          setNotice("Локальный архив: "+submitted+" обновлено, "+(unchanged+skipped)+" без изменений, "+errors+" ошибок."+(remaining>0?" Остановлено.":""));
      }finally{if(alive.current)setImporting(false);}
    }
    const items=page?.items??[],names=projectNames(org,items),fs=folders(org);
    const projectLabel=id=>id===null?"Вне проектов":names.get(id)??"Проект без названия";
    const folderLabel=id=>fs.find(f=>f.id===id)?.name;
    const projectOptions=[["*","Все проекты"],["","Вне проектов"],...[...names].sort((a,b)=>a[1].localeCompare(b[1]))];
    const groups=fs.filter(f=>!f.projectId),folderById=new Map(fs.map(f=>[f.id,f]));
    const groupFor=id=>org?.projects?.find(p=>p.cloudProjectId===id)?.folderId??null;
    const projectIds=[...names.keys()].sort((a,b)=>projectLabel(a).localeCompare(projectLabel(b)));
    function pathNames(id){
      const parts=[],seen=new Set();while(id!==null&&folderById.has(id)&&!seen.has(id)){
        seen.add(id);const f=folderById.get(id);parts.unshift(f.name);id=f.parentId;
      }return parts;
    }
    function breadcrumb(r){
      const group=groupFor(r.projectId),assigned=folderById.get(r.assignedFolderId);
      const parts=r.projectId?[...pathNames(group),projectLabel(r.projectId),
        ...(assigned&&assigned.id!==group?pathNames(assigned.id):[])]:[projectLabel(null),...pathNames(r.assignedFolderId)];
      return parts.filter((x,i)=>i===0||x!==parts[i-1]).join(" / ");
    }
    function assignmentOptions(projectId,current){
      const allowed=fs.filter(f=>projectId?f.projectId===projectId||!f.projectId&&f.id===current:!f.projectId);
      return [["",projectId?"В корне проекта":"Без группы"],...allowed.map(f=>[f.id,pathNames(f.id).join(" / ")+(projectId&&!f.projectId?" (старая папка)":"")])];
    }
    const selectNode=(projectId,folderId,allProjects)=>change({projectId,folderId,allProjects,allFolders:folderId===null,subfolders:true});
    function hierarchy(){
      const selected=(p,f,all)=>filter.allProjects===all&&filter.projectId===p&&filter.folderId===f&&filter.allFolders===(f===null);
      const nodes=[];
      function node(key,title,depth,children,active,onClick){
        const shut=!!collapsed[key];
        nodes.push(h("div",{key,className:"flex items-center gap-1",style:{paddingLeft:depth*12}},
          children?button(shut?"▸":"▾",()=>setCollapsed(old=>({...old,[key]:!shut})),false,{color:"ghost","aria-label":(shut?"Развернуть ":"Свернуть ")+title}):h("span",{style:{width:24}}),
          button(title,onClick,busy,{color:active?"secondary":"ghost","aria-pressed":active,title,className:"min-w-0 flex-1 truncate",style:{textAlign:"left",justifyContent:"flex-start"}})));
        return !shut;
      }
      function subprojects(project,parent,depth){
        for(const f of fs.filter(x=>x.projectId===project&&x.parentId===parent)){
          const children=fs.some(x=>x.projectId===project&&x.parentId===f.id);
          if(node("sub:"+f.id,f.name,depth,children,selected(project,f.id,false),()=>selectNode(project,f.id,false)))subprojects(project,f.id,depth+1);
        }
      }
      function projects(parent,depth){
        for(const id of projectIds.filter(id=>groupFor(id)===parent)){
          const children=fs.some(f=>f.projectId===id);
          if(node("project:"+id,projectLabel(id),depth,children,selected(id,null,false),()=>selectNode(id,null,false)))subprojects(id,null,depth+1);
        }
      }
      function walk(parent,depth){
        for(const f of groups.filter(x=>x.parentId===parent)){
          const children=groups.some(x=>x.parentId===f.id)||projectIds.some(id=>groupFor(id)===f.id);
          if(node("group:"+f.id,f.name,depth,children,selected(null,f.id,true),()=>selectNode(null,f.id,true))){walk(f.id,depth+1);projects(f.id,depth+1);}
        }
      }
      node("all","Все проекты и беседы",0,false,selected(null,null,true),()=>selectNode(null,null,true));
      walk(null,0);projects(null,0);
      node("outside","Вне проектов",0,false,selected(null,null,false),()=>selectNode(null,null,false));
      return h("nav",{className:"flex flex-col gap-1 overflow-y-auto border-r p-2 "+border,style:{width:"clamp(160px,21%,235px)",flexShrink:0},"aria-label":"Иерархия проектов"},...nodes);
    }
    function editNode(){
      if(selectedFolder){
        const f=folderById.get(filter.folderId);
        if(f)setNodeEdit({kind:"folder",id:f.id,name:f.name,parentId:f.parentId,revision:f.revision,order:f.order,projectId:f.projectId??null});
      }else if(selectedProject){
        const p=org.projects.find(x=>x.cloudProjectId===filter.projectId);
        setNodeEdit({kind:"project",id:filter.projectId,name:projectLabel(filter.projectId),parentId:p?.folderId??null,revision:p?.revision??null});
      }
    }
    function nodeEditor(){
      if(!nodeEdit)return null;const e=nodeEdit;
      const candidates=e.kind==="project"?groups:fs.filter(f=>(f.projectId??null)===e.projectId&&f.id!==e.id);
      const allowed=candidates.filter(f=>{let p=f.parentId;while(p!==null){if(p===e.id)return false;p=folderById.get(p)?.parentId??null;}return true;});
      return h("form",{className:"flex flex-wrap gap-2 items-end",onSubmit:ev=>{ev.preventDefault();void run(()=>e.kind==="project"?
        mutate("projectLink",{revision:org.revision,cloudProjectId:e.id,folderId:e.parentId,title:e.name,entityRevision:e.revision}):
        mutate("folderUpdate",{revision:org.revision,id:e.id,entityRevision:e.revision,parentId:e.parentId,name:e.name,order:e.order}));}},
        label("Название",field(e.name,v=>setNodeEdit({...e,name:v}),busy,{maxLength:120,required:true})),
        label(e.kind==="project"?"Группа проекта":"Родитель",select(e.parentId??"",v=>setNodeEdit({...e,parentId:v||null}),[["","В корне"],...allowed.map(f=>[f.id,pathNames(f.id).join(" / ")])],busy)),
        h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Сохранить"),button("Отмена",()=>setNodeEdit(null),busy));
    }
    const tab=(kind,text)=>button(text,()=>change({kind,status:null,unreadOnly:false}),busy,{color:filter.kind===kind?"secondary":"ghost",
      "aria-pressed":filter.kind===kind,style:{backgroundColor:filter.kind===kind?"var(--color-background-secondary-ghost-hover)":undefined}});
    const showAdvanced=(r=null,view=null)=>{
      if(liveEnabled)void run(async()=>{await rpc("liveCancel");setLiveMap({});setLiveNotice(null);clearDetail();setAdvanced({row:r,view});});
      else{clearDetail();setAdvanced({row:r,view});}
    };
    const selectedProject=!filter.allProjects&&filter.projectId!==null;
    const selectedFolder=!filter.allFolders&&filter.folderId!==null;
    const selectedScope=selectedFolder?["folder",filter.folderId]:selectedProject?["project",filter.projectId]:["global",null];
    const selectedSubproject=selectedFolder&&!!folderById.get(filter.folderId)?.projectId;
    async function openPolicy(scope,id){
      const p=await rpc("policyGet",{scope,id});
      setPolicy({...p,draft:JSON.parse(JSON.stringify(p.own)),reset:false});
      setDetail(null);setPreview(null);setEdit(null);setInstructions(null);
    }
    function policyPane(){
      if(!policy)return null;
      const p=policy,d=p.draft,dirty=JSON.stringify(d)!==JSON.stringify(p.own);
      const update=patch=>setPolicy({...p,reset:false,draft:{...d,...patch}});
      const changeItem=(list,i,patch)=>update({[list]:d[list].map((x,j)=>j===i?{...x,...patch}:x)});
      const removeItem=(list,i)=>update({[list]:d[list].filter((_x,j)=>j!==i)});
      const available=new Map(p.effective.statuses.map(x=>[x.id,x.label]));
      for(const x of d.statuses)available.set(x.id,x.label||x.id);
      const templateStatuses=[...available].filter(([id])=>!["needs_context","completed"].includes(id));
      const inherited=new Map((p.inherited?.statuses??p.effective.statuses).map(x=>[x.id,x.template]));
      const overrideTemplate=(id,text)=>update({templates:[...d.templates.filter(x=>x.status!==id),{status:id,text}]});
      const scopeLabel=p.scope==="global"?"Общие настройки":p.scope==="folder"?(folderById.get(p.id)?.projectId?"Подпроект: ":"Группа: ")+(folderLabel(p.id)??"Без названия"):p.scope==="project"?"Проект: "+projectLabel(p.id):"Поток: "+(detail?.data.thread?.title??items.find(r=>r.id===p.id)?.title??"Выбранный поток");
      const save=async value=>{
        await rpc("policySet",{revision:p.revision,scope:p.scope,id:p.id,policy:value});
        await refresh(reset(filter));await openPolicy(p.scope,p.id);
        setNotice("Настройки сохранены.");
      };
      return h("aside",{className:"flex min-h-0 flex-col overflow-y-auto border-l p-3 gap-3 "+border,style:{width:"clamp(300px,38%,480px)",flexShrink:0}},
        h("div",{className:"sticky top-0 z-10 flex flex-col gap-2 border-b pb-2 "+border,style:{background:"var(--community-content-bg,var(--color-background))"}},
          h("div",{className:"flex items-start gap-2"},h("h2",{className:"flex-1 text-base font-semibold"},"Статусы и шаблоны"),button("Закрыть",()=>setPolicy(null),busy,{color:"ghost"})),
          h("div",{className:"flex items-center gap-2"},button("Сохранить",()=>void run(()=>save(d)),busy||!dirty),h("span",{className:muted},dirty?"Есть несохраненные изменения":"Нет изменений"))),
        h("p",{className:muted},scopeLabel+". Локальные настройки наследуются. Облачные инструкции не меняются."),
        p.scope==="project"&&h("p",{className:muted},"Настройки проекта наследуются подпроектами и потоками. Шаблон подпроекта или потока может их переопределить."),
        h("h3",{className:"font-medium text-sm"},"Собственные категории"),
        ...d.statuses.map((x,i)=>h("div",{key:i,className:"flex flex-col gap-2 rounded-lg border p-2 "+border},
          label("ID custom.*",field(x.id,v=>changeItem("statuses",i,{id:v}),busy,{maxLength:64})),
          label("Название",field(x.label,v=>changeItem("statuses",i,{label:v}),busy,{maxLength:80})),
          label("Описание для модели",field(x.description,v=>changeItem("statuses",i,{description:v}),busy,{maxLength:240})),
          button("Удалить категорию",()=>removeItem("statuses",i),busy,{color:"ghost"}))),
        button("Добавить категорию",()=>update({statuses:[...d.statuses,{id:"custom.",label:"",description:""}]}),busy||d.statuses.length>=64),
        h("h3",{className:"font-medium text-sm"},"Шаблоны действий"),
        h("p",{className:muted},"Редактируй нужную команду прямо в списке. Пустой текст отключает шаблон. Подстановки: {{thread.title}}, {{conversation.url}}."),
        ...[...templateStatuses,...d.templates.filter(x=>!available.has(x.status)).map(x=>[x.status,x.status])].map(([id,name])=>{
          const i=d.templates.findIndex(x=>x.status===id),own=i>=0,value=own?d.templates[i].text:inherited.get(id)??null;
          return h("div",{key:id,className:"flex flex-col gap-1 border-b pb-2 "+border},
            h("div",{className:"flex items-center justify-between gap-2"},h("strong",{className:"text-sm"},name),h("span",{className:muted},own?"Переопределен":"Наследуется")),
            h("span",{className:muted},id),
            h("textarea",{className:fieldClass,value:value??"",placeholder:"Без шаблона",maxLength:1000,rows:2,disabled:busy,"aria-label":"Шаблон "+id,onChange:e=>overrideTemplate(id,e.target.value||null)}),
            h("div",{className:"flex gap-2"},button("Вернуть наследуемое",()=>removeItem("templates",i),busy||!own,{color:"ghost"}),
              button("Отключить",()=>overrideTemplate(id,null),busy||own&&value===null,{color:"ghost"})));
        }),
        h("h3",{className:"font-medium text-sm"},"Ограничения автоматизации"),
        h(Checkbox,{text:"Запретить автоматизацию",value:d.automationDisabled,change:v=>update({automationDisabled:v}),disabled:busy}),
        label("Максимум последовательных продолжений",select(d.maxContinuations===null?"":String(d.maxContinuations),
          v=>update({maxContinuations:v===""?null:Number(v)}),[["","Наследовать"],...Array.from({length:6},(_,i)=>[String(i),String(i)])],busy)),
        h("div",{className:"flex flex-wrap gap-2"},
          button(p.reset?"Подтвердить сброс":"Сбросить настройки",()=>p.reset?void run(()=>save(null)):setPolicy({...p,reset:true}),busy,{color:"ghost"})),
        p.reset&&h("p",{className:muted},"Будут действовать наследуемые настройки."),
        h("h3",{className:"font-medium text-sm"},"Действующие ограничения до сохранения"),
        h("p",{className:muted},"Запрет автоматизации: "+(p.effective.automationDisabled?"да":"нет")+". Лимит: "+p.effective.maxContinuations),

        button("Инструкция WSP для этой области",()=>void run(()=>showInstructions(p.scope,p.id)),busy));
    }
    function editor(d,r){
      const t=d.thread,c=d.chat;
      if(edit?.type!=="thread"&&edit?.type!=="chat")return null;
      const e=edit,update=p=>setEdit({...e,...p});
      const folderOpts=assignmentOptions(c.cloudProjectId,e.folderId);
      return h("form",{className:"flex flex-col gap-2 rounded-lg border p-3 "+border,onSubmit:ev=>{
        ev.preventDefault();void run(()=>t&&e.type==="thread"?
          mutate("threadUpdate",{revision:d.revision,id:t.id,entityRevision:t.revision,title:e.title,folderId:e.folderId,lifecycle:e.lifecycle,generation:Number(e.generation)},{keep:r}):
          mutate("chatSettings",{revision:d.revision,id:c.id,entityRevision:c.revision,visibility:e.visibility,pinned:e.pinned,folderId:t?null:e.folderId},{keep:r}));
      }},
        e.type==="thread"?h(React.Fragment,null,
          label("Название",field(e.title,v=>update({title:v}),busy,{maxLength:120,required:true})),
          label("Номер активного поколения",field(e.generation,v=>update({generation:v}),busy,{type:"number",min:t.generations.length,max:1000000,step:1,required:true})),
          h("p",{className:muted},"Нумерация предыдущих поколений пересчитывается. Например, 14 для двух чатов даст 13 и 14."),
          label(c.cloudProjectId?"Подпроект":"Группа",select(e.folderId??"",v=>update({folderId:v||null}),folderOpts,busy)),
          label("Состояние",select(e.lifecycle,v=>update({lifecycle:v}),[["open","Открыт"],["paused","На паузе"],["completed","Завершен"]],busy))):
        h(React.Fragment,null,label("Видимость",select(e.visibility,v=>update({visibility:v}),[["normal","Активный"],["inactive","Неактивный"],["hidden","Скрытый"]],busy)),
          h(Checkbox,{text:"Закрепить",value:e.pinned,change:v=>update({pinned:v}),disabled:busy}),
          !t&&label(c.cloudProjectId?"Подпроект":"Группа",select(e.folderId??"",v=>update({folderId:v||null}),folderOpts,busy))),
        h("div",{className:"flex gap-2"},h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Сохранить"),button("Отмена",()=>setEdit(null),busy)));
    }
    function detailPane(){
      if(!detail)return null;
      const {row:r,data:d}=detail,c=d.chat,t=d.thread,p=c.projection,a=p?.answer,base={revision:d.revision,id:c.id,entityRevision:c.revision};
      const current=c.override?.status??p?.semantic.status??"unclassified";
      const row={...r,closure:c.closure??null,nativeObservation:c.nativeObservation??null,answerKey:a?.key??null,localKnown:!!(c.nativeObservation||p?.semantic.kind==="classified"||["completed","failed","interrupted"].includes(p?.transport)||["COMPLETE","FAILURE"].includes(p?.archive?.streamStatus)),answerMessageId:a?.messageId??null,modelStatus:p?.semantic.status??"unclassified",
        summary:p?.semantic.summary??null,next:p?.semantic.next??null,progress:p?.semantic.progress??null,
        manualOverride:!!c.override,statusLabel:d.effectivePolicy.statuses.find(x=>x.id===current)?.label??"Не классифицирован"};
      const native=displayNative(row),cached=native?.answer?.record,matching=sameNativeAnswer(row,native);
      // Один источник текущей сводки. При новом turn не показываем старый WSP
      // как актуальный, даже если его категория совпала с новой.
      const closed=closureFor(row);
      const historical=!closed&&native&&!cached&&(!!native.lastAnswer?.record||p?.semantic.kind==="classified");
      const displayed=closed?(native?.lastAnswer?.record??c.nativeObservation?.lastWsp??(p?.semantic.kind==="classified"?p.semantic:c.closure?.lastWsp)??p?.semantic):native?(cached??(historical?(native.lastAnswer?.record??p?.semantic):null)):p?.semantic;
      const currentPreview=validPreview(preview,row,native)?preview:null;
      return h("aside",{className:"flex min-h-0 flex-col overflow-y-auto border-l p-3 gap-3 "+border,style:{width:"clamp(270px,32%,380px)",flexShrink:0}},
        h("div",{className:"flex items-start gap-2"},h("h2",{className:"min-w-0 flex-1 break-words text-base font-semibold"},t?.title??c.title),button("Закрыть",clearDetail,busy,{color:"ghost"})),
        h("span",{className:muted},projectLabel(c.cloudProjectId)),
        h("span",{className:"text-sm"},closed??(native?nativeLabel(row,native,d.effectivePolicy.statuses):row.statusLabel)),
        h("p",{className:muted},row.closure?"Закрытие сохранено локально / "+date(row.closure.at):native?(native.stored?"Последнее состояние из локального индекса.":matching?"Кеш приложения и сохраненный WSP совпадают.":"Кеш приложения. Архив еще не подтверждает текущий ответ.")+
          (native.checkedAt?" / Проверено "+date(native.checkedAt):""):
          (p?.freshness==="observed"?"Наблюдение":p?.freshness==="archive_only"?"Локальный снимок":"Нет актуального снимка")+
          (p?.observedAt?" / "+date(p.observedAt):"")),
        closed&&h("p",{className:muted},"Продолжение в этом чате недоступно. Последний известный WSP:"),
        historical&&h("p",{className:muted},"Последний сохраненный WSP (текущий ответ не подтвержден):"),
        displayed?.summary&&h("p",{className:"whitespace-pre-wrap break-words text-sm"},displayed.summary),
        displayed?.next&&h("div",{className:muted},(closed||historical?"Предыдущий следующий шаг: ":"Предложение модели: ")+displayed.next),
        !closed&&native?.answer?.reason&&h("p",{className:muted},native.answer.reason),
        native&&!matching&&!closed&&h("p",{className:muted},"Последний локальный WSP доступен для ручного действия. Полный архив для подготовки шаблона не требуется."),
        h("div",{className:"flex flex-wrap gap-2"},
          button("Открыть чат",()=>void run(()=>openChat(r)),busy||!route(r)||c.availability==="unavailable"),
          closed&&t?button("Подготовить перенос",()=>void run(()=>openTransfer(r)),busy):
            button("Подготовить действие",()=>void run(()=>prepareAction(row,d)),busy||!canPrepare(row),{title:actionHint(row)}),
          !t&&button("Создать поток",()=>promote(r),busy||c.visibility!=="normal"),
          closed&&t&&button("Выбрать существующее продолжение",()=>void run(()=>loadLink(r)),busy)),
        currentPreview&&h("div",{className:"flex flex-col gap-2 rounded-lg border p-3 "+border},
          h("strong",{className:"text-sm"},preview.label),h("p",{className:muted},preview.warning),
          preview.requiresDecision&&h("p",{className:"text-sm"},"Требуется твое явное решение."),
          preview.template?h(React.Fragment,null,h("pre",{className:"whitespace-pre-wrap break-words rounded-lg p-2 text-sm",style:{background:"var(--color-background-secondary-ghost-hover)"}},preview.template),
            button("Копировать текст",()=>void run(()=>copyPreview(r,preview)),busy),
            button("Копировать и открыть чат",()=>void run(()=>copyPreview(r,preview,true)),busy||!route(r)||c.availability==="unavailable")):
          h("p",{className:muted},preview.kind==="prepare_continuation"?"Подготовь перенос в новый чат.":"Нет готового шаблона."),
          preview.kind==="prepare_continuation"&&t&&button("Подготовить перенос",()=>void run(()=>openTransfer(r)),busy)),
        a&&(!native||matching)&&h(React.Fragment,null,label("Ручной статус",select(c.override?.status??"",v=>void run(()=>mutate("override",{...base,answerKey:a.key,status:v||null},{keep:r})),
          [["","Статус модели"],...d.effectivePolicy.statuses.map(x=>[x.id,x.label])],busy)),
          button("Отметить прочитанным",()=>void run(()=>mutate("seen",{...base,answerKey:a.key},{keep:r})),busy||a.key===c.lastSeenAnswerKey)),
        h("div",{className:"flex flex-wrap gap-2"},
          t&&button("Настроить поток",()=>setEdit({type:"thread",title:t.title,folderId:t.folderId,lifecycle:t.lifecycle,generation:String((t.generationStart??1)+t.generations.length-1)}),busy),
          button("Видимость и закрепление",()=>setEdit({type:"chat",visibility:c.visibility,pinned:c.pinned,folderId:c.folderId}),busy)),
        editor(d,r),
        t&&h("div",{className:"flex flex-wrap gap-2"},
          button("Поколения и перенос",()=>showAdvanced(r,"continuation"),busy),
          button("Статусы и шаблоны",()=>void run(()=>openPolicy("thread",t.id)),busy),
          button("Автопродолжение",()=>showAdvanced(r,"automation"),busy)));
    }
    if(advanced)return h(Advanced,{invoke,initial:advanced,onBack:()=>{setAdvanced(null);void run(()=>refresh(reset(filter)));}});
    return h("div",{className:"flex h-full min-h-0 min-w-0 flex-col"},
      h("div",{className:"flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 "+border},
        h("div",{className:"flex items-center gap-1"},tab("thread","Потоки "+(org?.metadata?.counts?.threads??"")),tab("chat","Беседы")),
        h("div",{className:"flex flex-wrap gap-2"},

          button("Обновить",()=>{clearDetail();void run(()=>org?.archiveConnected?importArchive():refresh(reset(filter)));},busy,{title:"Обновить список из локального архива"}),
          importing&&button("Остановить",()=>{stopImport.current=true;},false),
          button("Инструкция статусов",()=>void run(()=>showInstructions(...selectedScope)),busy||!org,{color:"ghost"}),
          button("Статусы и шаблоны",()=>void run(()=>openPolicy(...selectedScope)),busy||!org,{color:"ghost",title:selectedSubproject?"Настройки подпроекта":selectedFolder?"Настройки группы":selectedProject?"Настройки проекта: "+projectLabel(filter.projectId):"Общие настройки"}),
          selectedSubproject&&button("Настройки проекта",()=>void run(()=>openPolicy("project",filter.projectId)),busy||!org,{color:"ghost"}),
          button("Дополнительно",()=>showAdvanced(),busy,{color:"ghost",title:"Расширенное управление и прежняя организация"}))),
      error&&h("p",{role:"alert",className:"px-3 py-2 text-sm"},error),
      (liveEnabled||liveNotice)&&h("p",{role:"status",className:"px-3 py-1 truncate "+muted,style:{minHeight:"24px"}},liveNotice??liveProgress??"Ожидание проверки"),
      nativeState.enabled&&h("p",{className:"px-3 py-1 "+muted},"Автообновление: "+Object.keys(nativeState.rows).length+" потоков в кеше приложения"),
      filter.kind==="chat"&&h("p",{className:"px-3 py-1 "+muted},catalogDiagnostic?"Обнаружение бесед: "+catalogDiagnostic.diagnostic+" / обработано "+catalogDiagnostic.registered+" / в очереди "+catalogDiagnostic.pending+(catalogDiagnostic.lastError?" / "+catalogDiagnostic.lastError:""):"Обнаружение бесед: "+(background?"Запуск наблюдателя":"Фоновый наблюдатель недоступен")),
      notice&&h("p",{role:"status",className:"px-3 py-1 "+muted},notice),
      instructions&&h("div",{className:"flex flex-col gap-2 border-b p-3 "+border},
        h("p",{className:muted},"Добавь инструкцию в рабочий проект или беседу. Статусы считываются при обновлении локального архива."),
        h("textarea",{readOnly:true,value:instructions,rows:5,className:fieldClass,"aria-label":"Инструкция WSP"}),
        h("div",{className:"flex gap-2"},button("Копировать инструкцию",()=>void run(()=>copy(instructions)),busy),button("Закрыть",()=>setInstructions(null),busy))),
      h("div",{className:"flex flex-1 min-h-0 min-w-0 overflow-hidden"},
        hierarchy(),
        h("section",{className:"flex flex-1 min-w-0 min-h-0 flex-col"},
          h("div",{className:"flex flex-col gap-2 border-b p-3 "+border},
            h("div",{className:"flex flex-wrap items-center gap-2"},
              ...[["total","Всего"],["continue","Продолжать"],["attention","Внимание"],["unread","Непрочитано"]].map(([key,title])=>
                h("span",{key,className:"text-sm text-secondary tabular-nums"},title+" "+(page?.counters[key]??0))),
              liveEnabled&&h("span",{className:"text-sm text-secondary tabular-nums"},"Генерация (на странице) "+items.filter(r=>nativeFor(r)?.transport==="generating").length),
              h("span",{className:"flex-1"}),button(selectedProject?"Новый подпроект":"Новая группа",()=>{setNodeEdit(null);setFolderName("");},busy||!org,{color:"ghost"}),
              (selectedFolder||selectedProject)&&button("Настроить узел",editNode,busy||!org,{color:"ghost"}),
              button("Добавить чат",()=>setRegister({id:"",projectId:selectedProject?filter.projectId:"",title:""}),busy||!org,{color:"ghost"})),
            folderName!==null&&h("form",{className:"flex gap-2",onSubmit:e=>{e.preventDefault();void run(async()=>{await mutate("folderCreate",{revision:org.revision,parentId:filter.allFolders?null:filter.folderId,name:folderName,...(selectedProject?{projectId:filter.projectId}:{})});setFolderName(null);});}},
              field(folderName,setFolderName,busy,{placeholder:selectedProject?"Название подпроекта":"Название группы",maxLength:120,required:true}),
              h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Создать"),button("Отмена",()=>setFolderName(null),busy)),
            nodeEditor(),promoteForm(),
            register&&h("form",{className:"flex flex-wrap gap-2",onSubmit:e=>{e.preventDefault();void run(async()=>{await mutate("chatRegister",{revision:org.revision,conversationId:register.id.trim(),projectId:register.projectId||null,title:register.title,folderId:selectedSubproject&&register.projectId!==filter.projectId?null:filter.allFolders?null:filter.folderId},{next:reset({...filter,kind:"chat",search:"",status:null,unreadOnly:false})});setSearch("");setRegister(null);});}},
              field(register.id,v=>setRegister({...register,id:v}),busy,{placeholder:"ID чата",maxLength:128,required:true}),
              field(register.title,v=>setRegister({...register,title:v}),busy,{placeholder:"Название",maxLength:120,required:true}),
              select(register.projectId,v=>setRegister({...register,projectId:v}),projectOptions.filter(([v])=>v!=="*"),busy,{"aria-label":"Проект нового чата"}),
              h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Добавить"),button("Отмена",()=>setRegister(null),busy)),
            h("form",{className:"flex flex-wrap items-center gap-2",onSubmit:e=>{e.preventDefault();change({search});}},
              field(search,setSearch,busy,{type:"search",placeholder:"Найти поток или чат",maxLength:200,"aria-label":"Поиск",style:{flex:"1 1 160px"}}),
              h(Button,{type:"submit",color:"secondary",size:"actionSm",disabled:busy},"Найти"),

              select(filter.status??"",v=>change({status:v||null}),[["","Все статусы"],["unclassified","Не классифицирован"],...(org?.statuses??[]).map(x=>[x.id,x.label])],busy,{"aria-label":"Статус",style:{maxWidth:180}}),
              select(filter.sort,v=>change({sort:v}),[["priority","Приоритет"],["recent","Новые"],["oldest","Старые"]],busy,{"aria-label":"Сортировка"})),
            h("div",{className:"flex flex-wrap gap-3"},h(Checkbox,{text:"Непрочитанные",value:filter.unreadOnly,change:v=>change({unreadOnly:v}),disabled:busy}),
              h(Checkbox,{text:"Скрытые и завершенные",value:filter.includeHidden,change:v=>change({includeHidden:v}),disabled:busy}),
              h(Checkbox,{text:"Вложенные разделы",value:filter.subfolders,change:v=>change({subfolders:v}),disabled:busy}))),
          h("div",{className:"flex-1 min-h-0 overflow-y-auto","aria-label":filter.kind==="thread"?"Рабочие потоки":"Беседы вне потоков"},
            !page?h("p",{className:"p-4 text-sm text-secondary",role:"status"},busy?"Загрузка...":"Обнови список."):
            !items.length?h("div",{className:"flex flex-col items-center gap-2 p-8 text-sm text-secondary"},
              filter.kind==="thread"?"Нет потоков с выбранными фильтрами. Создай поток из существующей беседы.":"Нет бесед с выбранными фильтрами.",
              filter.kind==="thread"&&button("Выбрать беседу",()=>change({kind:"chat",status:null,unreadOnly:false}),busy)):
            items.map(r=>h("div",{key:r.kind+":"+r.id,className:"flex flex-wrap items-center gap-2 border-b px-3 py-2 "+border,
              style:{backgroundColor:detail?.row.id===r.id?"var(--color-background-secondary-ghost-hover)":undefined}},
              h(Button,{type:"button",color:"ghost",size:"actionSm",disabled:busy,onClick:()=>void run(()=>openDetail(r)),
                className:"min-w-0 flex-1 justify-start text-start",style:{height:"auto",minWidth:140,color:"var(--community-content-fg,var(--color-text))"}},
                h("div",{className:"flex min-w-0 flex-col items-start text-start gap-0.5"},
                  h("span",{className:"block max-w-full truncate text-sm text-default",title:r.title},(r.unread?"● ":"")+(r.pinned?"★ ":"")+r.title+(r.generation>1?" ["+r.generation+"]":"")),
                  h("span",{className:"block max-w-full truncate "+muted},[breadcrumb(r),date(displayNative(r)?.checkedAt??r.observedAt)].filter(Boolean).join(" / ")))),
              h("div",{className:"flex flex-col items-start gap-0.5",style:{minWidth:108,maxWidth:155}},
                h("span",{className:"text-xs",style:{color:statusColor[nativeFor(r)?.transport==="generating"?"generating":r.group]??"var(--color-text-secondary)"}},
                  closureFor(r)??(displayNative(r)?nativeLabel(r,displayNative(r)):liveLabel(r,liveFor(r))??r.statusLabel)),
                h("span",{className:muted,title:liveFor(r)?.reason??undefined},r.closure?"Сохранено локально":nativeFor(r)?"Кеш приложения":r.nativeObservation?"Последнее состояние: локально":r.nativeCatalogAt&&!r.archivePresent?"Кеш / архив не сверялся":liveInfo(r,liveFor(r))),
                !closureFor(r)&&(displayNative(r)?.answer?.reason??liveFor(r)?.reason)&&h("span",{className:muted,style:{overflowWrap:"anywhere"}},displayNative(r)?.answer?.reason??liveFor(r)?.reason)),
              h("div",{className:"flex flex-wrap items-center gap-1"},
                button("Открыть",()=>void run(()=>openChat(r)),busy||!route(r)||r.availability==="unavailable"),
                r.kind==="chat"?button("В поток",()=>promote(r),busy||r.visibility!=="normal"):
                  closureFor(r)?
                    button("Перенос",()=>void run(()=>openTransfer(r)),busy):
                    button("Действие",()=>void run(()=>openDetail(r,true)),busy||!canPrepare(r),{title:actionHint(r)}),
                r.kind==="thread"&&quickSend&&r.quickAction&&!closureFor(r)&&button(quickLabel(r.quickAction),()=>void run(()=>sendQuick(r)),busy||!quickCandidate(r),{title:"Отправить сообщение в этот чат: "+r.quickAction.template}),
                r.unread&&r.answerKey&&(!displayNative(r)||sameNativeAnswer(r,displayNative(r)))&&button("Прочитано",()=>markSeen(r),busy,{color:"ghost"}))))),
          h("div",{className:"flex items-center justify-between gap-2 border-t p-2 "+border},
            button("Назад",()=>{clearDetail();void run(()=>refresh({...filter,offset:Math.max(0,filter.offset-filter.limit),revision:page.revision}));},busy||!page||filter.offset===0),
            h("span",{className:muted},page?.total?(filter.offset+1)+"-"+Math.min(filter.offset+items.length,page.total)+" из "+page.total:"0"),
            button("Далее",()=>{clearDetail();void run(()=>refresh({...filter,offset:page.nextOffset,revision:page.revision}));},busy||!page||page.nextOffset===null))),
        link?linkPane():transfer?transferPane():policy?policyPane():detailPane()));
  }
  return function NativeDashboard({onClose,inline=false,navigate,makeRoute,nativeCache,background,startNewChat,quickSend}){
    const [invoke,setInvoke]=React.useState(null),[error,setError]=React.useState(null);
    const dialog=React.useRef(null);
    React.useEffect(()=>{
      const bridge=config.bridge(),d=dialog.current;
      let stopped=false,token=null,timer=null,unsubscribe=null,polling=false;
      const close=t=>{if(t)void Promise.resolve(bridge.close(t)).catch(()=>{});};
      function release(){clearInterval(timer);unsubscribe?.();unsubscribe=null;const t=token;token=null;close(t);}
      function revoked(){if(stopped)return;stopped=true;release();setInvoke(null);setError("Локальная сессия закрыта. Открой диспетчер снова.");}
      async function rpc(action,params){
        if(stopped||!token)return {ok:false,code:"SESSION_CHANGED"};
        let r;
        for(let attempt=0;attempt<8&&!stopped;attempt++){
          r=await bridge.invoke(token,action,params);if(r?.code!=="BUSY")break;
          await new Promise(resolve=>setTimeout(resolve,80));
        }
        if(stopped)return {ok:false,code:"SESSION_CHANGED"};
        if(["SESSION_CHANGED","ACCOUNT_CHANGED","AUTH_UNAVAILABLE","UNTRUSTED_WINDOW"].includes(r?.code))revoked();
        return stopped?{ok:false,code:"SESSION_CHANGED"}:r;
      }
      async function start(){
        try{
          if(stopped)return;
          if(!bridge||!["open","invoke","status","close","onRevoked"].every(k=>typeof bridge[k]==="function"))throw Error("IPC_UNAVAILABLE");
          unsubscribe=bridge.onRevoked(t=>{if(token&&t===token)revoked();});
          let r;
          // При быстром возврате из чата старый worker может еще закрываться.
          for(let attempt=0;attempt<6&&!stopped;attempt++){
            r=await bridge.open();if(r?.code!=="BUSY")break;
            if(attempt<5)await new Promise(resolve=>setTimeout(resolve,150));
          }
          if(stopped){if(r?.ok)close(r.token);return;}
          if(!r?.ok){if(r?.code==="CANCELLED"){onClose();return;}throw Error(r?.code??"OPEN_FAILED");}
          if(typeof r.token!=="string")throw Error("OPEN_FAILED");
          token=r.token;const current=await bridge.status(token);
          if(stopped)return;if(!current?.ok){revoked();return;}
          setInvoke(()=>rpc);
          timer=setInterval(async()=>{if(stopped||polling||!token)return;polling=true;
            try{if(!(await bridge.status(token))?.ok)revoked();}catch{revoked();}finally{polling=false;}},1000);
        }catch(e){if(!stopped){release();stopped=true;setInvoke(null);setError(errors[e.message]??(/^[A-Z_]{1,80}$/.test(e?.message??"")?e.message:"Не удалось открыть диспетчер."));}}
      }
      function cancel(e){e.preventDefault();onClose();}
      if(!inline){d.addEventListener("cancel",cancel);d.showModal();}
      void Promise.resolve().then(start);
      return()=>{stopped=true;release();if(!inline){d.removeEventListener("cancel",cancel);if(d.open)d.close();}};
    },[]);
    const content=invoke?h(Dashboard,{invoke,navigate,makeRoute,onClose,nativeCache,background,startNewChat,quickSend}):h("p",{className:"p-4 text-sm text-secondary",role:error?"alert":"status"},error??"Подключение рабочих потоков...");
    if(inline)return h("div",{className:"h-full min-h-0 min-w-0"},content);
    return h("dialog",{ref:dialog,className:"fixed inset-2 m-auto flex flex-col overflow-hidden rounded-xl border "+border,
      style:{width:"calc(100vw - 16px)",height:"calc(100dvh - 16px)",maxWidth:"none",maxHeight:"none",color:"var(--color-text)",background:"var(--color-surface)"}},
      h("header",{className:"flex items-center justify-between border-b p-3 "+border},h("strong",null,"Рабочие потоки"),button("Вернуться",onClose)),
      h("div",{className:"flex-1 min-h-0 overflow-hidden"},content));
  };
}
module.exports={createNativeDashboard};
