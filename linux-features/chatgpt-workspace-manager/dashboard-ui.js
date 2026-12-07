"use strict";
const HTML='<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Рабочие потоки</title><link rel="stylesheet" href="/dashboard.css"><script defer src="/dashboard.js"></script></head><body><header><div><h1>Рабочие потоки</h1><small>ChatGPT Community - локальные данные</small></div><div id="toolbar" class="row"></div></header><main><aside id="tree"></aside><section id="workspace"><p id="notice" role="status" aria-live="polite"></p><p id="error" role="alert"></p><div id="counters" class="counters"></div><div id="filters"></div><div id="rows"></div><div id="paging" class="row"></div></section><aside id="detail" hidden></aside></main><dialog id="dialog"><form id="form"><h2 id="dialog-title"></h2><div id="fields" class="stack"></div><div class="row"><button id="cancel" type="button">Отмена</button><button type="submit">Применить</button></div></form></dialog></body></html>';
const CSS=':root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif;--line:color-mix(in srgb,CanvasText 15%,Canvas);--muted:color-mix(in srgb,CanvasText 65%,Canvas);--panel:color-mix(in srgb,CanvasText 5%,Canvas)}*{box-sizing:border-box}body{margin:0;background:Canvas;color:CanvasText}header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 20px;border-bottom:1px solid var(--line);flex-wrap:wrap}h1{font-size:22px;margin:0}h2{font-size:17px;margin:8px 0}h3{font-size:15px;margin:0}small,label,.muted{color:var(--muted);font-size:12px}main{display:flex;height:calc(100vh - 80px);min-height:300px}aside{width:240px;flex-shrink:0;overflow:auto;padding:16px;border-right:1px solid var(--line)}#workspace{min-width:0;flex:1;overflow:auto;padding:18px}#detail{width:320px;border-left:1px solid var(--line);border-right:0;overflow-wrap:anywhere}button,input,select,textarea{font:inherit;color:inherit;background:Canvas;border:1px solid var(--line);border-radius:7px;padding:7px 10px;max-width:100%}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}button:hover:not(:disabled),button[aria-current=true]{background:var(--panel)}button[aria-current=true]{outline:1px solid #339563}input,textarea{width:100%;min-width:0}textarea{resize:vertical;min-height:70px}label{display:grid;gap:4px}label.check{display:flex;align-items:center;gap:6px}label.check input{width:auto}.row{display:flex;flex-wrap:wrap;gap:7px;align-items:center}.stack{display:grid;gap:8px}.counters{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:8px;margin:12px 0}.counter{border:1px solid var(--line);border-radius:10px;padding:10px;display:grid;gap:3px}.counter strong{font-size:22px;font-variant-numeric:tabular-nums}.tree{display:grid;gap:3px}.tree button{text-align:left;overflow-wrap:anywhere;width:100%;border:0}.item{border:1px solid var(--line);border-radius:10px;margin:8px 0;padding:12px;display:grid;gap:7px;overflow-wrap:anywhere}.head{display:flex;align-items:center;justify-content:space-between;gap:8px}.head h3{flex:1}.state{font-size:12px;font-weight:600}.state[data-group=continue]{color:#339563}.state[data-group=attention]{color:#b87b27}.state[data-group=generating]{color:#468acf}.dot{width:8px;height:8px;background:#468acf;border-radius:50%;display:inline-block}.tag{border:1px solid var(--line);border-radius:5px;padding:2px 6px;font-size:12px}.summary{white-space:pre-wrap;overflow-wrap:anywhere}.section{border-top:1px solid var(--line);padding-top:10px;margin-top:10px}.filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px;align-items:end}#notice{min-height:18px;color:var(--muted)}#error{color:#c24c45}dialog{border:1px solid var(--line);border-radius:12px;background:Canvas;color:CanvasText;width:min(560px,90vw);padding:20px}dialog::backdrop{background:#0007}#fields{margin:12px 0}[hidden]{display:none!important}@media(max-width:850px){main{height:auto;display:block}aside,#detail{width:auto;max-height:420px;border-bottom:1px solid var(--line)}#workspace{overflow:visible}}';

// Host передает узкий invoke. Без host не создается фиктивная сессия.
// Только текстовые DOM-операции: модельные строки не исполняются.
function dashboardScript(invoke,root,initial=null){
  const nodes=new Map(Array.from(root.querySelectorAll("[id]"),n=>[n.id,n]));
  const $=id=>nodes.get(id);
  const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);if(cls)n.className=cls;return n;};
  const group=(cls,...nodes)=>{const n=el("div",undefined,cls);n.append(...nodes.filter(Boolean));return n;};
  const row=(...n)=>group("row",...n);
  const state={org:null,page:null,detail:null,preview:null,instructions:null,policy:null,continuation:null,automation:null,busy:false,closed:false,stopImport:false,
    imported:{offset:0,revision:null,done:false,read:0,skipped:0,errors:0},
    filter:{offset:0,limit:50,revision:null,folderId:null,allFolders:true,includeHidden:false,status:null,unreadOnly:false,search:"",projectId:null,allProjects:true,sort:"priority",subfolders:true}};
  const labels={total:"Всего",generating:"Генерация",continue:"Можно продолжать",attention:"Нужно внимание",waiting:"Ожидание",completed:"Завершено",unknown:"Не определено",unread:"Непрочитано",
    archive_only:"Архив",observed:"Наблюдение",stale:"Устарело",unavailable:"Недоступно",idle:"Ожидание",failed:"Ошибка генерации",interrupted:"Прервано",
    normal:"Активный",hidden:"Скрытый",inactive:"Неактивный",superseded:"Предыдущее поколение",open:"Открыт",paused:"На паузе"};
  const name=v=>labels[v]??v??"Нет данных",status=v=>state.org?.statuses.find(x=>x.id===v)?.label??(v==="unclassified"?"Не классифицирован":v);
  const btn=(text,fn,disabled=false)=>{const b=el("button",text);b.type="button";b.onclick=fn;b.disabled=disabled||state.busy;return b;};
  const input=(v="",max=120)=>{const n=el("input");n.value=v;n.maxLength=max;return n;};
  function select(options,value){const s=el("select");for(const [v,t] of options){const o=el("option",t);o.value=v;s.append(o);}s.value=value;return s;}
  function field(text,n){const l=el("label",text);l.append(n);return l;}
  function check(text,v,fn){const n=el("label",undefined,"check"),i=el("input");i.type="checkbox";i.checked=v;i.onchange=()=>fn(i.checked);n.append(i,document.createTextNode(text));return n;}
  const dt=v=>v?new Date(v).toLocaleString("ru-RU"):"Нет наблюдения";
  function resetDetail(){state.detail=null;state.preview=null;state.instructions=null;state.policy=null;state.continuation=null;state.automation=null;}
  function resetPage(){state.filter.offset=0;state.filter.revision=null;resetDetail();}
  async function rpc(action,p={}){if(state.closed)throw Error("SESSION_CHANGED");const r=await invoke(action,p);if(state.closed)throw Error("SESSION_CHANGED");if(!r?.ok)throw Error(r?.code??"WORKSPACE_UNAVAILABLE");return r.result;}
  function clear(){state.closed=true;state.stopImport=true;state.org=null;state.page=null;resetDetail();
    for(const id of ["toolbar","tree","counters","filters","rows","paging","detail","fields"])$(id).replaceChildren();
    if($("dialog").open)$("dialog").close();$("detail").hidden=true;}
  async function run(fn){
    if(state.busy||state.closed)return;state.busy=true;$("error").textContent="";$("notice").textContent="Выполняется операция...";
    root.querySelectorAll("button,input,select,textarea").forEach(n=>n.disabled=true);
    try{await fn();$("notice").textContent="";}
    catch(e){const c=/^[A-Z_]{1,80}$/.test(e?.message??"")?e.message:"WORKSPACE_UNAVAILABLE";
      if(c==="SESSION_CHANGED"){clear();$("notice").textContent="Сессия закрыта.";}
      else if(["STALE_CURSOR","REVISION_CONFLICT","ANSWER_CHANGED","CAPSULE_STALE"].includes(c)){resetPage();state.page=null;$("error").textContent=c+" - обновите список.";}
      else $("error").textContent=c;}
    finally{state.busy=false;if(!state.closed)render();}
  }
  async function refresh(){
    const org=await rpc("organization");
    if(state.filter.folderId!==null&&!org.folders.some(f=>f.id===state.filter.folderId)){state.filter.folderId=null;state.filter.allFolders=true;resetPage();}
    const page=await rpc("page",state.filter);if(page.revision!==org.revision)throw Error("STALE_CURSOR");
    state.org=org;state.page=page;
  }
  function filter(p){if(state.busy)return;Object.assign(state.filter,p);resetPage();void run(refresh);}
  function folders(){
    const map=new Map(),flat=[];
    for(const f of state.org?.folders??[]){const a=map.get(f.parentId)??[];a.push(f);map.set(f.parentId,a);}
    function visit(id,depth){const a=map.get(id)??[];a.sort((x,y)=>x.order-y.order||x.name.localeCompare(y.name)||x.id.localeCompare(y.id));for(const f of a){flat.push({...f,depth});visit(f.id,depth+1);}}
    visit(null,0);return flat;
  }
  const folderSelect=v=>select([["","Корень"],...folders().map(f=>[f.id,"  ".repeat(f.depth)+f.name])],v??"");
  function dialog(title,fields,read,submit){
    if(state.busy||state.closed)return;const d=$("dialog"),form=$("form");$("dialog-title").textContent=title;$("fields").replaceChildren(...fields);
    $("cancel").disabled=false;$("cancel").onclick=()=>d.close();form.querySelector('button[type="submit"]').disabled=false;
    form.onsubmit=e=>{e.preventDefault();const p=read();d.close();void run(()=>submit(p));};d.showModal();
  }
  async function mutate(a,p){await rpc(a,p);resetPage();state.page=null;await refresh();}
  function folderEdit(f){
    const n=input(f?.name??""),parent=folderSelect(f?f.parentId:state.filter.folderId);
    dialog(f?"Изменить папку":"Новая папка",[field("Название",n),field("Родитель",parent)],()=>({name:n.value,parentId:parent.value||null}),
      p=>mutate(f?"folderUpdate":"folderCreate",f?{revision:state.org.revision,id:f.id,entityRevision:f.revision,order:f.order,...p}:{revision:state.org.revision,...p}));
  }
  function projectEdit(p=null){
    const id=input(p?.cloudProjectId??"",132),n=input(p?.title??""),parent=folderSelect(p?.folderId??state.filter.folderId);id.disabled=!!p;
    dialog("Связь облачного проекта",[field("ID проекта g-p-...",id),field("Название",n),field("Папка",parent)],
      ()=>({revision:state.org.revision,cloudProjectId:id.value,title:n.value,folderId:parent.value||null,entityRevision:p?.revision??null}),x=>mutate("projectLink",x));
  }
  function register(){
    const id=input(""),project=input("",132),n=input(""),parent=folderSelect(state.filter.folderId);
    dialog("Добавить чат",[el("p","Регистрация не подтверждает доступ к облаку."),field("ID чата",id),field("ID проекта (необязательно)",project),field("Название",n),field("Папка",parent)],
      ()=>({revision:state.org.revision,conversationId:id.value,projectId:project.value||null,title:n.value,folderId:parent.value||null}),p=>mutate("chatRegister",p));
  }
  function tree(){
    const box=$("tree"),f=state.filter,fs=folders(),nav=group("tree");
    const link=(label,id,all=false,depth=0)=>{const b=btn(label,()=>filter({folderId:id,allFolders:all,allProjects:true,projectId:null}));b.style.paddingLeft=(10+depth*12)+"px";
      b.setAttribute("aria-current",String(f.allFolders===all&&(all||f.folderId===id)));return b;};
    nav.append(link("Все потоки",null,true),link("Вне папок",null));
    for(const v of fs)nav.append(link(v.name,v.id,false,v.depth));
    box.replaceChildren(el("h2","Папки"),nav,btn("Новая папка",()=>folderEdit(null)));
    const chosen=fs.find(x=>!f.allFolders&&f.folderId===x.id);
    if(chosen)box.append(row(btn("Статусы и шаблоны",()=>run(()=>openPolicy("folder",chosen.id))),btn("Изменить",()=>folderEdit(chosen)),btn("Удалить",()=>dialog("Удалить папку",
      [el("p","Содержимое будет перенесено в родительскую папку. Чаты не удаляются.")],
      ()=>({revision:state.org.revision,id:chosen.id,entityRevision:chosen.revision,moveContents:true}),p=>mutate("folderRemove",p)))));
    box.append(el("h2","Облачные проекты"),btn("Добавить связь",()=>projectEdit()));
    for(const p of state.org.projects)box.append(row(btn(p.title,()=>filter({allFolders:true,folderId:null,allProjects:false,projectId:p.cloudProjectId})),btn("Настроить",()=>projectEdit(p)),btn("Статусы и шаблоны",()=>run(()=>openPolicy("project",p.cloudProjectId)))));
    if(state.org.projectLimit)box.append(el("small","Список обнаруженных проектов ограничен 2000 ID. Можно добавить связь вручную."));
    const linked=new Set(state.org.projects.map(p=>p.cloudProjectId));
    for(const id of (state.org.observedProjects??[]).filter(id=>!linked.has(id)))box.append(row(btn(id,()=>filter({allFolders:true,folderId:null,allProjects:false,projectId:id})),btn("Связать",()=>projectEdit({cloudProjectId:id,title:id,revision:null,folderId:null})),btn("Статусы и шаблоны",()=>run(()=>openPolicy("project",id)))));
  }
  function filters(){
    const f=state.filter,q=input(f.search,200),s=select([["","Все"],["unclassified","Не классифицирован"],...state.org.statuses.map(x=>[x.id,x.label])],f.status??""),
      sort=select([["priority","Приоритет"],["recent","Новые"],["oldest","Старые"]],f.sort);
    const projects=new Map((state.org.observedProjects??[]).map(id=>[id,id]));for(const p of state.org.projects)projects.set(p.cloudProjectId,p.title);
    for(const r of state.page.items)if(r.projectId&&!projects.has(r.projectId))projects.set(r.projectId,r.projectId);
    if(f.projectId&&!projects.has(f.projectId))projects.set(f.projectId,f.projectId);
    const project=select([["*","Все"],["","Вне проектов"],...projects],f.allProjects?"*":f.projectId??"");
    const search=()=>filter({search:q.value});q.onkeydown=e=>{if(e.key==="Enter")search();};
    s.onchange=()=>filter({status:s.value||null});sort.onchange=()=>filter({sort:sort.value});project.onchange=()=>filter({allProjects:project.value==="*",projectId:project.value==="*"||!project.value?null:project.value});
    $("filters").replaceChildren(group("filters",field("Поиск",row(q,btn("Найти",search))),field("Статус",s),field("Проект",project),field("Сортировка",sort)),
      row(check("Скрытые и завершенные",f.includeHidden,v=>filter({includeHidden:v})),check("Непрочитанные",f.unreadOnly,v=>filter({unreadOnly:v})),check("Вложенные папки",f.subfolders,v=>filter({subfolders:v}))));
  }
  async function openDetail(r,preview){
    resetDetail();const d=await rpc("detail",{kind:r.kind,id:r.id});
    if(d.revision!==state.page.revision)throw Error("STALE_CURSOR");
    state.detail=d;
    if(preview)state.preview=await rpc("preview",{revision:d.revision,kind:r.kind,id:r.id,answerKey:r.answerKey});
  }
  function rows(){
    const p=state.page,box=$("rows");box.replaceChildren();
    if(!p.items.length)box.append(el("p","Нет записей с выбранными фильтрами.","muted"));
    const fs=new Map(state.org.folders.map(f=>[f.id,f.name]));
    for(const r of p.items){
      const tag=el("span",r.statusLabel??status(r.status),"state");tag.dataset.group=r.group;
      const head=group("head",r.unread?el("span",undefined,"dot"):null,el("h3",r.title+(r.generation>1?" ["+r.generation+"]":"")),tag);
      const project=state.org.projects.find(x=>x.cloudProjectId===r.projectId)?.title??r.projectId;
      box.append(group("item",head,el("small",[fs.get(r.folderId),project,dt(r.observedAt)].filter(Boolean).join(" / ")),
        row(...[name(r.freshness),name(r.transport),r.pinned?"Закреплен":null,r.manualOverride?"Ручной статус":null,r.visibility!=="normal"?name(r.visibility):null,r.lifecycle?name(r.lifecycle):null].filter(Boolean).map(x=>el("span",x,"tag"))),
        r.summary?el("div",r.summary,"summary"):null,row(btn("Подробнее",()=>run(()=>openDetail(r,false))),btn("Подготовить действие",()=>run(()=>openDetail(r,true))))));
    }
    const go=o=>{state.filter.offset=o;state.filter.revision=p.revision;resetDetail();void run(refresh);};
    $("paging").replaceChildren(btn("Назад",()=>go(Math.max(0,state.filter.offset-50)),state.filter.offset===0),el("small",p.total?String(state.filter.offset+1)+"-"+String(state.filter.offset+p.items.length)+" / "+p.total:"0"),btn("Далее",()=>go(p.nextOffset),p.nextOffset===null));
  }
  function textBox(text){const n=el("textarea");n.value=text;n.readOnly=true;
    return group("stack",n,btn("Копировать",async()=>{if(state.closed||state.busy)return;try{await navigator.clipboard.writeText(text);$("notice").textContent="Скопировано.";}catch{n.focus();n.select();$("notice").textContent="Текст выделен. Нажмите Ctrl+C.";}}));}
  function detail(){
    const box=$("detail"),d=state.detail;box.replaceChildren();box.hidden=!d&&!state.instructions&&!state.policy&&!state.continuation&&!state.automation;
    if(state.automation){renderAuto(box);return;}
    if(state.continuation){renderContinuation(box);return;}
    if(state.policy){renderPolicy(box);return;}
    if(state.instructions){box.append(el("h2","Инструкции WSP"),textBox(state.instructions),btn("Закрыть",()=>{resetDetail();render();}));return;}
    if(!d)return;
    const c=d.chat,t=d.thread,p=c.projection,a=p?.answer,base={revision:d.revision,id:c.id,entityRevision:c.revision};
    box.append(el("h2",t?.title??c.title),btn("Закрыть",()=>{resetDetail();render();}),el("p","Чат: "+c.title),el("small","ID: "+c.conversationId),
      el("p","Модель: "+(d.effectivePolicy.statuses.find(x=>x.id===p?.semantic.status)?.label??"Не классифицирован")),el("p","Источник: "+name(p?.freshness??"stale")+" / "+name(p?.transport??"unknown")),
      el("p",p?.semantic.summary??"Нет сводки","summary"));
    if(p?.semantic.next)box.append(el("p","Предложение модели: "+p.semantic.next,"summary"));
    if(Number.isInteger(p?.semantic.progress))box.append(el("small","Оценка модели: "+p.semantic.progress+"%"));
    const threadEdit=()=>{const title=input(t?.title??c.title),parent=folderSelect(t?t.folderId:c.folderId),life=select([["open","Открыт"],["paused","На паузе"],["completed","Завершен"]],t?.lifecycle??"open"),generation=input(String(t?(t.generationStart??1)+t.generations.length-1:1));
      generation.type="number";generation.min=String(t?.generations.length??1);generation.max="1000000";generation.step="1";
      dialog(t?"Настройки потока":"Создать поток",[field("Название",title),field("Папка",parent),...(t?[field("Состояние",life),field("Номер активного поколения",generation)]:[])],
        ()=>t?{revision:d.revision,id:t.id,entityRevision:t.revision,title:title.value,folderId:parent.value||null,lifecycle:life.value,generation:Number(generation.value)}:
          {revision:d.revision,title:title.value,folderId:parent.value||null,conversationRef:c.id,conversationRevision:c.revision},p=>mutate(t?"threadUpdate":"threadCreate",p));};
    const chatEdit=()=>{const v=select([["normal","Активный"],["inactive","Неактивный"],["hidden","Скрытый"]],c.visibility),pin=select([["1","Да"],["0","Нет"]],c.pinned?"1":"0"),parent=folderSelect(c.folderId);
      dialog("Локальная видимость",[field("Видимость",v),field("Закрепить",pin),...(!t?[field("Папка",parent)]:[])],
        ()=>({...base,visibility:v.value,pinned:pin.value==="1",folderId:t?null:parent.value||null}),p=>mutate("chatSettings",p));};
    box.append(row(btn(t?"Настройки потока":"Создать поток",threadEdit),btn("Видимость",chatEdit),t?btn("Статусы и шаблоны",()=>run(()=>openPolicy("thread",t.id))):null,t?btn("Поколения и перенос",()=>run(()=>openContinuation(t.id))):null,t?btn("Автопродолжение",()=>run(()=>openAuto(t.id))):null));
    if(a){const s=select([["","Статус модели"],...d.effectivePolicy.statuses.map(x=>[x.id,x.label])],c.override?.status??"");
      box.append(field("Ручной статус",s),btn("Сохранить статус",()=>run(()=>mutate("override",{...base,answerKey:a.key,status:s.value||null}))),
        btn("Отметить прочитанным",()=>run(()=>mutate("seen",{...base,answerKey:a.key})),a.key===c.lastSeenAnswerKey));}
    box.append(btn("Подготовить действие",()=>run(async()=>{state.preview=await rpc("preview",{revision:d.revision,kind:t?"thread":"chat",id:t?.id??c.id,answerKey:a?.key??null});})));
    if(state.preview){const v=state.preview;box.append(group("section",el("strong",v.label),el("p",v.warning,"muted"),
      v.requiresDecision?el("p","Нужно явное решение пользователя.","muted"):null,v.template?textBox(v.template):el("small",v.kind==="prepare_continuation"?"Открой мастер переноса рабочего потока.":"Открой актуальный чат."),
      v.url?textBox(v.url):el("small","Маршрут проектного чата не подтвержден. Используй ID чата."),v.kind==="prepare_continuation"&&t?btn("Подготовить перенос",()=>run(()=>openContinuation(t.id))):null));}
  }
  async function openAuto(threadId){
    resetDetail();state.automation={threadId,v:await rpc("autoView",{threadId})};
  }
  function renderAuto(box){
    const {threadId,v}=state.automation,c={...v.config};
    box.append(el("h2","Автопродолжение"),btn("Закрыть",()=>{resetDetail();render();}),
      el("p","Настройки будущего режима. Живой адаптер отсутствует, сообщения не отправляются.","muted"),
      el("p",v.paused?"Глобальная пауза включена":"Глобальная пауза снята (не запуск)"),
      btn("Остановить все цепочки",()=>run(()=>mutate("autoPause",{revision:v.revision,paused:true}))),
      btn("Остановить этот поток",()=>run(()=>mutate("autoStop",{revision:v.revision,threadId}))),
      btn("Снять глобальную паузу в настройках",()=>dialog("Снять паузу",
        [el("p","Это только локальная настройка. Она не запускает сеанс и не разрешает отправку.")],
        ()=>({revision:v.revision,paused:false}),p=>mutate("autoPause",p)),!v.paused),
      check("Подготовить поток к автопродолжению",c.enabled,x=>c.enabled=x));
    for(const [k,l,min,max,step] of [["maxChain","Последовательных действий",1,5,1],["intervalMs","Интервал (мс)",30000,3600000,1000],
       ["hourly","Действий за час",1,10,1],["durationMs","Длительность сеанса (мс)",60000,86400000,60000]]){
      const n=input(String(c[k]));n.type="number";n.min=min;n.max=max;n.step=step;n.oninput=()=>c[k]=Number(n.value);box.append(field(l,n));
    }
    box.append(el("small","Наследуемый запрет: "+(v.inherited.disabled?"да":"нет")+". Лимит: "+v.inherited.maxContinuations),
      btn("Сохранить настройки",()=>run(()=>mutate("autoConfig",{revision:v.revision,threadId,config:c}))),
      el("h3","Журнал намерений"),el("small","Всего записей аккаунта: "+v.journalCount),
      el("small",v.lastRun?"Последний проверочный сеанс: "+v.lastRun.state+" / "+(v.lastRun.reason??"нет причины"):"Проверочные сеансы отсутствуют"));
    for(const i of v.history)box.append(group("section",el("strong",i.state),el("small",dt(new Date(i.at).toISOString())),el("small","Ответ: "+i.answerKey)));
    for(const i of v.unresolved)box.append(btn("Закрыть неопределенное намерение",()=>dialog("Ручная сверка",
      [el("p","Проверь запись. Закрытие не повторяет действие и не подтверждает отправку.")],
      ()=>({revision:v.revision,id:i.id,confirmed:true}),p=>mutate("autoReconcile",p))));
  }
  async function openContinuation(threadId){
    resetDetail();const v=await rpc("continuationView",{threadId});
    state.continuation={v,fields:JSON.parse(JSON.stringify(v.draft?.fields??v.seed)),
      sourceUrl:v.draft?v.draft.sourceUrl??"":v.suggestedUrl??"",
      reason:v.draft?.reason??(v.currentStatus==="needs_context"?"needs_context":"manual"),targetId:"",target:null,history:null};
  }
  async function reloadContinuation(threadId){
    state.page=null;state.filter.offset=0;state.filter.revision=null;
    await refresh();await openContinuation(threadId);
  }
  function renderContinuation(box){
    const c=state.continuation,v=c.v,tid=v.threadId;
    box.append(el("h2","Поколения и перенос"),btn("Закрыть",()=>{resetDetail();render();}),
      el("p","Рабочий поток сохраняется. Облачные чаты создаются и заполняются вручную.","muted"));
    for(const g of v.generations){
      const section=group("section",el("strong",String(g.number)+". "+g.title+(g.active?" - активный":" - предыдущий")),
        el("small",g.conversationId),el("small","Проект: "+(g.projectId??"вне проекта")));
      if(g.projectId===null&&/^[a-zA-Z0-9_-]{1,128}$/.test(g.conversationId))section.append(textBox("https://chatgpt.com/c/"+g.conversationId));
      if(g.capsuleId)section.append(el("small",g.reason==="historical"?"Историческая связь":"Перенос подтвержден вручную"),btn("Капсула переноса",()=>run(async()=>{c.history=await rpc("capsuleDetail",{threadId:tid,id:g.capsuleId});})));
      box.append(section);
    }
    if(c.history){box.append(group("section",el("strong","Сохраненная капсула"),textBox(c.history.prompt),btn("Закрыть капсулу",()=>{c.history=null;render();})));}
    if(v.draftStale)box.append(el("p","Источник изменился. Проверь капсулу заново и сохрани ее для текущей ревизии.","muted"));
    if(!v.available)box.append(el("p","Перенос сейчас недоступен. Проверь состояние потока и активного чата.","muted"));
    const labels={goal:"Цель",decisions:"Принятые решения",done:"Выполнено",remaining:"Оставшиеся работы",constraints:"Ограничения",next:"Следующий шаг"};
    box.append(el("h3","1. Подготовить капсулу"),el("small","Сводка и следующий шаг из WSP - только предложения. Проверь текст, заполни цель и следующий шаг. Не включай секреты и ненужные логи."));
    for(const [k,l] of Object.entries(labels)){
      const n=el("textarea");n.value=c.fields[k];n.maxLength=3000;n.rows=3;n.disabled=!v.available;
      n.oninput=()=>{c.fields[k]=n.value;dirty();};box.append(field(l,n));
    }
    const url=input(c.sourceUrl,512),reason=select([["manual","Ручной перенос"],["needs_context","Статус needs_context"],["historical","Связать существующие продолжения"]],c.reason);
    url.disabled=!v.available;reason.disabled=!v.available;
    url.oninput=()=>{c.sourceUrl=url.value;dirty();};reason.onchange=()=>{c.reason=reason.value;dirty();};
    box.append(field("Ссылка на предыдущий чат (необязательно)",url),field("Причина",reason));
    box.append(btn("Проверено. Сохранить капсулу",()=>run(async()=>{
      await rpc("capsuleSave",{revision:v.revision,threadId:tid,id:v.draft?.id??null,
        threadRevision:v.source.threadRevision,conversationRevision:v.source.conversationRevision,
        answerKey:v.source.answerKey,reason:c.reason,fields:c.fields,sourceUrl:c.sourceUrl||null});
      await reloadContinuation(tid);
    }),!v.available));
    if(v.draft)box.append(btn("Удалить черновик",()=>dialog("Удалить черновик",[el("p","Активный чат и история потока не изменятся.")],
      ()=>({revision:v.revision,id:v.draft.id,threadId:tid}),async p=>{await rpc("capsuleDiscard",p);await reloadContinuation(tid);})));
    const second=group("section");box.append(second);
    function dirty(){c.dirty=true;c.target=null;second.replaceChildren(el("p","Сохрани изменения перед копированием и привязкой.","muted"));}
    if(c.dirty){dirty();return;}
    if(!v.draft||v.draftStale||!v.available||!v.prompt)return;
    second.append(el("h3",v.draft.reason==="historical"?"2. Найти существующее продолжение":"2. Создать новый чат вручную"),textBox(v.prompt),
      el("p",v.draft.reason==="historical"?"Капсула здесь описывает историческую связь, не подтверждает отправку сообщения. Импортируй или зарегистрируй уже существующий чат и введи его ID.":"В том же облачном проекте создай чат, вставь капсулу и отправь ее вручную. Импортируй этот чат в локальный индекс или зарегистрируй через кнопку \"Добавить чат\". Затем введи ID."),
      el("h3","3. Проверить и привязать новый чат"));
    const target=input(c.targetId,128),targetBox=group("stack");
    target.oninput=()=>{c.targetId=target.value;c.target=null;targetBox.replaceChildren();};
    second.append(field("ID нового чата",target),btn("Проверить локальную запись",()=>run(async()=>{
      const x=await rpc("continuationTarget",{threadId:tid,conversationId:c.targetId});
      if(x.revision!==v.revision)throw Error("REVISION_CONFLICT");c.target=x;
    })),targetBox);
    if(c.target){
      const x=c.target;targetBox.append(el("strong",x.title),el("small","ID: "+x.conversationId),el("small","Проект: "+(x.projectId??"вне проекта")),
        el("small","Доступность: "+name(x.availability)+". Проверка только локального индекса."));
      const confirm=btn("Привязать поколение",()=>dialog("Подтвердить перенос",
        [el("p",v.draft.reason==="historical"?"Подтверждаю, что выбранный чат принадлежит моему аккаунту и тому же проекту и действительно продолжает работу. Отправка капсулы не утверждается.":"Подтверждаю, что новый чат принадлежит моему аккаунту и тому же проекту, капсула в нем отправлена. Старый чат станет предыдущим поколением только локально.")],
        ()=>({revision:v.revision,threadId:tid,id:v.draft.id,targetRef:x.ref,targetRevision:x.entityRevision,confirmed:true}),
        async p=>{await rpc("continuationLink",p);await reloadContinuation(tid);}),true);
      targetBox.append(check(v.draft.reason==="historical"?"Я проверил связь чатов":"Я проверил новый чат и перенос капсулы",false,value=>{confirm.disabled=!value;}),confirm);
    }
  }
  async function openPolicy(scope,id){
    resetDetail();const result=await rpc("policyGet",{scope,id});
    state.policy={...result,draft:JSON.parse(JSON.stringify(result.own))};
  }
  function renderPolicy(box){
    const p=state.policy,d=p.draft;
    const rerender=()=>{box.replaceChildren();renderPolicy(box);};
    box.append(el("h2","Статусы и шаблоны"),el("small",p.scope==="global"?"Общие настройки":p.scope==="folder"?"Папка":p.scope==="project"?"Проект":"Рабочий поток"),
      btn("Закрыть",()=>{resetDetail();render();}),el("p","Локальные настройки наследуются. Изменения не затрагивают облачные инструкции.","muted"),
      el("h3","Собственные категории"));
    for(const [i,x] of d.statuses.entries()){
      const id=input(x.id,64),label=input(x.label,80),desc=input(x.description,240);
      id.oninput=()=>x.id=id.value;label.oninput=()=>x.label=label.value;desc.oninput=()=>x.description=desc.value;
      box.append(group("section",field("ID custom.*",id),field("Название",label),field("Описание для модели",desc),
        btn("Удалить категорию",()=>{d.statuses.splice(i,1);rerender();})));
    }
    box.append(btn("Добавить категорию",()=>{d.statuses.push({id:"custom.",label:"",description:""});rerender();},d.statuses.length>=64),
      el("h3","Собственные шаблоны"),el("small","Отсутствие записи - наследование. Пустой текст - отключить шаблон. Подстановки: {{thread.title}}, {{conversation.url}}."));
    for(const [i,x] of d.templates.entries()){
      const id=input(x.status,64),text=el("textarea");text.value=x.text??"";text.maxLength=1000;
      id.oninput=()=>x.status=id.value;text.oninput=()=>x.text=text.value||null;
      box.append(group("section",field("ID статуса",id),field("Текст",text),btn("Наследовать",()=>{d.templates.splice(i,1);rerender();})));
    }
    box.append(btn("Добавить шаблон",()=>{d.templates.push({status:"continue",text:null});rerender();},d.templates.length>=74));
    const max=select([["","Наследовать"],...Array.from({length:6},(_,i)=>[String(i),String(i)])],d.maxContinuations===null?"":String(d.maxContinuations));
    max.onchange=()=>d.maxContinuations=max.value===""?null:Number(max.value);
    box.append(el("h3","Ограничения будущей автоматизации"),check("Запретить автоматизацию",d.automationDisabled,v=>d.automationDisabled=v),
      field("Максимум последовательных продолжений",max),el("small","Пока не запускают автоматизацию. Родительский запрет и меньший лимит сохраняются."),
      row(btn("Сохранить",()=>run(()=>mutate("policySet",{revision:p.revision,scope:p.scope,id:p.id,policy:d}))),
        btn("Сбросить локальные настройки",()=>dialog("Сброс настроек",[el("p","Будут действовать наследуемые настройки.")],
          ()=>({revision:p.revision,scope:p.scope,id:p.id,policy:null}),x=>mutate("policySet",x)))),
      el("h3","Действующие настройки (до сохранения)"),
      el("small","Запрет автоматизации: "+(p.effective.automationDisabled?"да":"нет")+". Лимит: "+p.effective.maxContinuations),
      ...p.effective.statuses.map(x=>group("section",el("strong",x.label),el("small",x.id),
        el("p",x.template??"Без шаблона","summary"),el("small",x.source?x.source.scope+": "+(x.source.id??"общие"):"Встроенное значение"))),
      btn("Инструкции WSP для этой области",()=>run(async()=>{const r=await rpc("instructions",{scope:p.scope,id:p.id});resetDetail();state.instructions=r.text;})));
  }
  async function importBatch(all,mode="import"){
    resetDetail();state.page=null;$("detail").replaceChildren();$("detail").hidden=true;
    if(state.imported.done||state.imported.mode!==mode)state.imported={offset:0,revision:null,done:false,read:0,skipped:0,errors:0,mode};
    state.stopImport=false;const i=state.imported,stop=el("button","Остановить после страницы");stop.onclick=()=>{state.stopImport=true;stop.disabled=true;};$("toolbar").append(stop);
    do{const r=await rpc(mode,{offset:i.offset,revision:i.revision});i.read+=r.submitted;i.skipped+=r.skipped;i.errors+=r.errors.length;i.revision=r.archiveRevision;i.done=r.nextOffset===null;i.offset=r.nextOffset??i.offset;
      $("notice").textContent="Импорт: "+i.read+", пропущено "+i.skipped+", ошибок "+i.errors;
      // Остановка между страницами; host выполняет чтение в worker.
      await new Promise(resolve=>setTimeout(resolve,0));
    }while(all&&!i.done&&!state.stopImport);
    resetPage();state.page=null;await refresh();
  }
  function render(){
    $("toolbar").replaceChildren(btn("Обновить",()=>run(async()=>{resetPage();await refresh();})));
    if(!state.org||!state.page){for(const id of ["tree","counters","filters","rows","paging","detail"])$(id).replaceChildren();$("detail").hidden=true;return;}
    $("toolbar").append(btn("Добавить чат",register),btn(state.imported.mode==="reclassify"&&!state.imported.done?"Продолжить переклассификацию":"Импорт архива",()=>run(()=>importBatch(true,state.imported.done?"import":state.imported.mode??"import")),!state.org.archiveConnected),
      btn("Следующие 10",()=>run(()=>importBatch(false,state.imported.mode??"import")),!state.org.archiveConnected),
      btn("С начала",()=>{state.imported={offset:0,revision:null,done:false,read:0,skipped:0,errors:0};void run(()=>importBatch(true));},!state.org.archiveConnected),
      btn("Общие статусы и шаблоны",()=>run(()=>openPolicy("global",null))),btn("Переклассифицировать архив",()=>{state.imported={offset:0,revision:null,done:false,read:0,skipped:0,errors:0};void run(()=>importBatch(true,"reclassify"));},!state.org.archiveConnected),btn("Инструкции WSP",()=>run(async()=>{resetDetail();state.instructions=(await rpc("instructions")).text;})));
    const i=state.imported;if(i.revision!==null)$("notice").textContent="Архив: обработано "+i.read+", пропущено "+i.skipped+", ошибок "+i.errors+(i.done?". Конец каталога.":". Можно продолжить.");
    $("counters").replaceChildren(...Object.entries(state.page.counters).map(([k,v])=>group("counter",el("strong",v),el("small",name(k)))));
    tree();filters();rows();detail();
  }
  if(typeof invoke!=="function"){$("error").textContent="Дэшборд не подключен к доверенной локальной сессии.";return;}
  void run(async()=>{
    await refresh();
    const r=initial?.row;
    if(!r)return;
    if(initial.view==="continuation"&&r.kind==="thread")await openContinuation(r.id);
    else if(initial.view==="automation"&&r.kind==="thread")await openAuto(r.id);
    else if(initial.view==="policy"&&r.kind==="thread")await openPolicy("thread",r.id);
    else await openDetail(r,false);
  });
  return clear;
}
module.exports={HTML,CSS,dashboardScript};
