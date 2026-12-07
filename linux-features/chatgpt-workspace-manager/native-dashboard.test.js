"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createNativeDashboard}=require("./native-dashboard.js");
const {createDashboardController}=require("./dashboard-controller.js");
const model=require("./workspace-model.js"),m=require("../chatgpt-local-history/archive-model.js");
function hooks(){
  const state=[],refs=[],effects=[];
  let si=0,ri=0,ei=0;
  const React={Fragment:Symbol("fragment"),createElement:(type,props,...children)=>({type,props:props??{},children}),
    useState(initial){const i=si++;if(!(i in state))state[i]=typeof initial==="function"?initial():initial;return [state[i],value=>{state[i]=typeof value==="function"?value(state[i]):value;}];},
    useRef(initial){const i=ri++;return refs[i]??(refs[i]={current:initial});},
    useEffect(fn,deps){const i=ei++;const prev=effects[i];if(!prev||deps.some((v,j)=>v!==prev.deps[j])){prev?.cleanup?.();effects[i]={deps,fn,cleanup:null,pending:true};}},
    useLayoutEffect(){ei++;}};
  return {React,state,render(fn,props){si=ri=ei=0;return fn(props);},
    flush(){for(const e of effects)if(e?.pending){e.pending=false;e.cleanup=e.fn();}},
    dispose(){for(const e of effects)e?.cleanup?.();}};
}
function find(tree,predicate){
  const found=[];function visit(n){if(Array.isArray(n)){for(const child of n)visit(child);return;}if(!n||typeof n!=="object")return;if(predicate(n))found.push(n);for(const child of n.children??[])visit(child);}visit(tree);return found;
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test("быстрый цикл: импортированный чат -> поток -> действие -> штатное открытие, без отправки",async t=>{
  const owner=model.ownerKey({accountId:"account",userId:"user"});
  const id="chat-a",projectId="g-p-project",textDigest=m.hash(id),branchHeadId="a",userMessageId="u",messageId="a";
  const projection={ownerKey:owner,conversationId:id,projectId,title:"CORE",branchHeadId,observedAt:"2026-12-06T09:00:00Z",
    freshness:"archive_only",transport:"unknown",archive:{key:m.hash(id),canonicalSha256:m.hash(id),streamStatus:"COMPLETE"},
    answer:{messageId,userMessageId,textDigest,format:"text_parts",key:m.hash(JSON.stringify([owner,id,projectId,branchHeadId,userMessageId,messageId,textDigest]))},
    semantic:{kind:"classified",reason:null,status:"continue",parserVersion:1,summary:"Работа готова",next:"Не использовать как команду",progress:50},actionable:false};
  let s=model.apply(model.initial(owner),owner,[{type:"ingest",projection}],0),revoked=false;
  let archiveRows=[],updated=null,reads=0;
  const workspace={page:p=>model.page(s,p),detail:(kind,id)=>model.detail(s,kind,id),
    organization:()=>({revision:s.revision,folders:s.folders,projects:s.projects,observedProjects:[projectId],statuses:model.statusOptions(s)}),
    metadata:()=>({revision:s.revision,counts:{chats:s.chats.length,threads:s.threads.length}}),
    settings:(scope,id)=>model.settings(s,scope,id),
    continuationView:id=>model.continuationView(s,id),continuationTarget:(id,conversationId)=>model.continuationTarget(s,id,conversationId),pendingTransfers:()=>model.pendingTransfers(s),
    archiveContexts:rows=>({revision:s.revision,items:model.archiveContexts(s,rows)}),
    archiveDigests:()=>({revision:s.revision,items:s.chats.map(c=>({conversationId:c.conversationId,canonicalSha256:c.projection?.archive?.canonicalSha256??null,observed:false}))}),
    transact:({revision,commands})=>{s=model.apply(s,owner,commands,revision);return {revision:s.revision};}};
  const controller=createDashboardController({workspace,reader:{projects:()=>[{id:projectId,title:"Outside Sol"}],scan:()=>({rows:archiveRows}),
    read(){reads++;return {ok:true,projection:updated};}},
    guard(){if(revoked)throw Error("revoked");},makeId:(()=>{let n=0;return()=>{n++;return n===1?"thread-a":n===2||n===3?"handoff-a":"node-"+n;};})()});
  const shell=hooks(),calls=[],routes=[],copied=[],closed=[],created=[],tracked=[],sent=[];
  let notifyRevoked,livePhase="idle";
  function Button(){}
  const bridge={async open(){return {ok:true,token:"token"};},async status(){return {ok:true};},
    async close(){closed.push("token");},onRevoked(fn){notifyRevoked=fn;return()=>{};},
    async invoke(token,action,params){
      assert.equal(token,"token");calls.push([action,params]);
      if(action==="liveStep"){livePhase="checking";return {ok:true,result:{state:"checking",threadId:"thread-a",phase:"history",startedAt:Date.now()}};}
      if(action==="livePoll")return {ok:true,result:livePhase==="idle"?{state:"idle"}:
        {state:livePhase,threadId:"thread-a",conversationRef:s.chats[0].id,phase:"history",startedAt:Date.now(),checkedAt:Date.now(),answerChecked:true,changed:false}};
      if(action==="liveCancel"){livePhase="idle";return {ok:true,result:{}};}
      return controller.invoke(action,params);
    }};
  const Panel=createNativeDashboard(shell.React,{Button},{bridge:()=>bridge});
  let nativeEnabled=false,nativeRows={},nativeNotify=null,nativeTargets=[];
  const nativeCache={snapshot:()=>({enabled:nativeEnabled,rows:nativeRows}),replaceTargets(targets){
    const newTarget=!nativeTargets.some(t=>t.id==="thread-a")&&targets.some(t=>t.id==="thread-a");
    nativeTargets=targets;
      if(nativeEnabled&&newTarget&&!s.chats[0].closure)nativeRows={"thread-a":{conversationRef:s.chats[0].id,transport:"generating"}};
      nativeNotify?.();},setEnabled(value){
      nativeEnabled=value;nativeRows=value&&nativeTargets.some(t=>t.id==="thread-a")?{"thread-a":{conversationRef:s.chats[0].id,transport:"generating"}}:{};nativeNotify?.();
    },captureTransfer(threadId,ref){
      assert.equal(threadId,"thread-a");assert.equal(ref,s.chats[0].id);
      return {source:"native_cache",completeBranch:true,previous:{text:"Полный отчет с WSP"},command:{text:"Продолжай"},fragment:{text:"Пользователь:\nДавай дальше\n\nАссистент:\nОбрывок ответа\n\nПользователь (последняя команда):\nПродолжай"},commandInFragment:true};
    },subscribe(fn){nativeNotify=fn;return()=>{nativeNotify=null;};}};
  const background={refresh(){},trackDraft(id,draft){tracked.push([id,draft]);},subscribe(){return()=>{};}};
  const quickSend={capture(r,a){return a?.record&&!sent.some(x=>x.answer.messageId===a.messageId)?{row:r,answer:a}:null;},async send(c,prompt,isCurrent){assert.equal(isCurrent(),true);sent.push({...c,prompt});return {accepted:true};}};
  const props={inline:true,onClose:()=>closed.push("page"),navigate:route=>routes.push(route),nativeCache,background:null,quickSend,
    startNewChat:(project,prompt,onDraft)=>{created.push({project,prompt});onDraft("fresh-draft");},
    makeRoute:(id,{gizmoId})=>gizmoId?"/g/"+gizmoId+"/c/"+id:"/c/"+id};
  const old=Object.getOwnPropertyDescriptor(globalThis,"navigator");
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:async text=>copied.push(text)}}});
  t.after(()=>{if(old)Object.defineProperty(globalThis,"navigator",old);else delete globalThis.navigator;shell.dispose();});
  const initial=shell.render(Panel,props);assert.equal(find(initial,n=>n.type==="dialog").length,0);
  shell.flush();await settle();
  const component=shell.render(Panel,props).children[0];
  const viewer=hooks(),native=shell.React,methods=["useState","useRef","useEffect","useLayoutEffect"],saved=Object.fromEntries(methods.map(k=>[k,native[k]]));
  for(const name of methods)native[name]=viewer.React[name];
  let tick;
  const timerMock=t.mock.method(globalThis,"setInterval",fn=>{tick=fn;return 0;});
  try{
    let tree=viewer.render(component.type,component.props);viewer.flush();await settle();
    const render=()=>tree=viewer.render(component.type,component.props);
    render();
    const click=async title=>{
      const b=find(tree,n=>n.type===Button&&n.children[0]===title)[0];assert.ok(b,title);assert.equal(b.props.disabled,false,title);
      b.props.onClick();await settle();render();
    };
    assert.equal(calls.find(c=>c[0]==="page")[1].kind,"thread");
    assert.deepEqual(calls.filter(c=>c[0]==="syncArchive"),[["syncArchive",{start:true}]]);
    await click("Выбрать беседу");
    assert.equal(calls.filter(c=>c[0]==="page").at(-1)[1].kind,"chat");
    assert.ok(find(tree,n=>n.type===Button&&n.children[0]==="Outside Sol").length);
    assert.ok(!find(tree,n=>n.type==="option"&&n.children[0]===projectId).length);
    await click("В поток");assert.equal(s.threads.length,1);assert.equal(s.threads[0].title,"CORE");
    await click("Потоки 1");
    assert.equal(nativeEnabled,true);
    assert.ok(!find(tree,n=>n.type===Button&&typeof n.children[0]==="string"&&/^(Фоновый кеш|Живые статусы):/.test(n.children[0])).length);
    assert.ok(calls.some(c=>c[0]==="nativeTargets"));
    assert.ok(find(tree,n=>n.type==="span"&&n.children[0]==="Генерирует").length);
    assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Действие")[0].props.disabled,true);
    assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Отправить: Давай дальше")[0].props.disabled,true);
    viewer.flush();await settle();render();tick();await settle();render();
    assert.ok(!calls.some(c=>c[0]==="liveStep"));
    // Новая реплика с тем же статусом не должна смешиваться со старым WSP.
    nativeRows={"thread-a":{conversationRef:s.chats[0].id,transport:"idle",checkedAt:Date.now(),
      answer:{messageId:"a-new",record:{wsp:1,status:"continue",summary:"Новая сводка",next:"Новый следующий шаг",progress:95}}}};
    nativeNotify();render();
    find(tree,n=>n.type===Button&&n.props.className?.includes("justify-start"))[0].props.onClick();
    await settle();render();
    assert.ok(find(tree,n=>n.type==="p"&&n.children[0]==="Новая сводка").length===1);
    assert.ok(!find(tree,n=>n.type==="p"&&n.children[0]==="Работа готова").length);
    assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Подготовить действие")[0].props.disabled,false);
    assert.ok(!find(tree,n=>n.type===Button&&n.children[0]==="Отметить прочитанным").length);
    await click("Подготовить действие");
    assert.ok(find(tree,n=>n.type==="pre"&&n.children[0]==="Давай дальше").length);
    assert.equal(s.chats[0].nativeObservation.answer.messageId,"a-new");
    // Смена текста или ID инвалидирует уже подготовленное действие.
    nativeRows["thread-a"]={...nativeRows["thread-a"],answer:{messageId:"a-new",record:{wsp:1,status:"continue",
      summary:projection.semantic.summary,next:projection.semantic.next,progress:projection.semantic.progress}}};
    nativeNotify();render();
    assert.ok(!find(tree,n=>n.type==="pre"&&n.children[0]==="Давай дальше").length);
    assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Подготовить действие")[0].props.disabled,false);
    await click("Подготовить действие");
    const staleCopy=find(tree,n=>n.type===Button&&n.children[0]==="Копировать текст")[0];
    assert.ok(staleCopy);
    nativeRows["thread-a"]={conversationRef:s.chats[0].id,transport:"generating"};
    staleCopy.props.onClick();await settle();render();
    assert.equal(copied.length,0);
    nativeRows["thread-a"]={conversationRef:s.chats[0].id,transport:"idle",answer:{messageId:"a-new",record:{wsp:1,status:"continue",
      summary:projection.semantic.summary,next:projection.semantic.next,progress:projection.semantic.progress}}};
    nativeRows["thread-a"]={...nativeRows["thread-a"],answer:{...nativeRows["thread-a"].answer,messageId}};
    nativeNotify();render();
    assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Подготовить действие")[0].props.disabled,false);
    assert.equal(find(tree,n=>n.type==="p"&&n.children[0]==="Работа готова").length,1);
    await click("Закрыть");
    // Состояние из кеша сохранено; кнопка в строке отправляет выбранный шаблон, не открывая чат.
    tick();await settle();render();
    await click("Отправить: Давай дальше");
    assert.equal(sent.length,1);assert.equal(sent[0].row.conversationId,id);assert.equal(sent[0].prompt,"Давай дальше");
    assert.equal(routes.length,0);assert.equal(find(tree,n=>n.type===Button&&n.children[0]==="Отправить: Давай дальше")[0].props.disabled,true);
    await click("Действие");
    assert.ok(find(tree,n=>n.type==="pre"&&n.children[0]==="Давай дальше").length);
    await click("Отметить прочитанным");assert.equal(s.chats[0].lastSeenAnswerKey,projection.answer.key);
    const newDigest=m.hash("new-answer");
    updated={...projection,observedAt:"2026-12-06T10:00:00Z",archive:{...projection.archive,canonicalSha256:newDigest},
      answer:{...projection.answer,textDigest:newDigest,key:m.hash(JSON.stringify([owner,id,projectId,branchHeadId,userMessageId,messageId,newDigest]))}};
    archiveRows=[{conversationId:id,projectId,key:updated.archive.key,canonicalSha256:newDigest,capturedAt:updated.observedAt}];
    await click("Обновить");assert.equal(reads,1);assert.equal(s.chats[0].projection.answer.key,updated.answer.key);
    assert.equal(model.page(s,{kind:"thread"}).items[0].unread,true);
    await click("Обновить");assert.equal(reads,1);
    // Известный сохраненный WSP не требует сети даже без штатного кеша.
    nativeRows={};nativeNotify();render();
    viewer.flush();await settle();render();
    for(let i=0;i<4;i++){tick();await settle();render();}
    assert.ok(!calls.some(c=>c[0]==="liveStep"));
    assert.ok(!calls.some(c=>c[0]==="livePoll"));
    assert.ok(find(tree,n=>n.props.role==="status"&&String(n.children[0]).includes("Состояния известны локально")).length);
    await click("Статусы и шаблоны");
    assert.ok(find(tree,n=>n.type==="aside").length);
    assert.ok(find(tree,n=>n.type==="h2"&&n.children[0]==="Статусы и шаблоны").length);
    assert.ok(find(tree,n=>n.type==="textarea"&&n.props.value==="Давай дальше").length);
    const template=find(tree,n=>n.type==="textarea"&&n.props.value==="Давай дальше")[0];
    template.props.onChange({target:{value:"Продолжай работу"}});render();
    await click("Сохранить");
    assert.equal(model.settings(s,"thread","thread-a").effective.statuses.find(x=>x.id==="continue").template,"Продолжай работу");
    await click("Сбросить настройки");await click("Подтвердить сброс");
    assert.equal(model.settings(s,"thread","thread-a").effective.statuses.find(x=>x.id==="continue").template,"Давай дальше");
    await click("Закрыть");
    // Фильтр проекта выбирает отдельную область, не глобальную политику.
    await click("Outside Sol");
    await click("Статусы и шаблоны");
    assert.deepEqual(calls.filter(x=>x[0]==="policyGet").at(-1)[1],{scope:"project",id:projectId});
    assert.ok(find(tree,n=>n.type==="p"&&String(n.children[0]).startsWith("Проект: Outside Sol")).length);
    find(tree,n=>n.type==="textarea"&&n.props["aria-label"]==="Шаблон needs_build")[0].props.onChange({target:{value:"Собирай"}});render();
    assert.ok(find(tree,n=>n.type==="span"&&n.children[0]==="Есть несохраненные изменения").length);
    await click("Сохранить");
    assert.equal(model.settings(s,"thread","thread-a").effective.statuses.find(x=>x.id==="needs_build").template,"Собирай");
    assert.equal(model.settings(s,"global",null).effective.statuses.find(x=>x.id==="needs_build").template,"Разрешаю сборку");
    await click("Закрыть");
    await click("Действие");
    await click("Копировать и открыть чат");
    assert.deepEqual(copied,["Давай дальше"]);
    assert.deepEqual(routes,["/g/g-p-project/c/chat-a"]);
    assert.ok(closed.includes("page"));
    assert.ok(!calls.some(c=>["send","submit","run"].includes(c[0])));
    assert.equal(find(tree,n=>n.type==="button").length,0);
    nativeRows["thread-a"]={conversationRef:s.chats[0].id,transport:"idle",answer:{messageId:"new-final",record:{wsp:1,status:"waiting",summary:"Новый WSP из кеша",next:"Проверь почту",progress:95}}};
    nativeNotify();render();tick();await settle();render();
    assert.equal(s.chats[0].nativeObservation.answer.record.status,"waiting");
    assert.equal(model.page(s,{kind:"thread"}).items[0].status,"waiting");
    const savedRevision=s.revision;
    tick();await settle();render();assert.equal(s.revision,savedRevision);
    nativeRows={};nativeNotify();render();tick();await settle();render();
    assert.ok(find(tree,n=>n.type==="span"&&n.children[0]==="Ожидание").length);
    assert.ok(!calls.some(c=>c[0]==="liveStep"));
    nativeRows["thread-a"]={conversationRef:s.chats[0].id,transport:"context_exhausted",lastAnswer:{record:{...projection.semantic}},answer:null};
    nativeNotify();render();
    tick();await settle();render();
    assert.equal(s.chats[0].closure.reason,"context_exhausted");
    assert.ok(calls.some(c=>c[0]==="rememberContext"));
    nativeRows={};nativeNotify();render();
    find(tree,n=>n.type===Button&&n.props.className?.includes("justify-start"))[0].props.onClick();await settle();render();
    assert.ok(find(tree,n=>n.type==="span"&&n.children[0]==="Контекст исчерпан").length);
    assert.ok(find(tree,n=>n.type===Button&&n.children[0]==="Подготовить перенос").length);
    assert.ok(find(tree,n=>n.type===Button&&n.children[0]==="Перенос").length);
    assert.ok(!find(tree,n=>n.type===Button&&n.children[0]==="Подготовить действие").length);
    assert.equal(find(tree,n=>n.type==="p"&&n.children[0]==="Новый WSP из кеша").length,1);
    await click("Подготовить перенос");
    const prepared=find(tree,n=>n.type==="textarea"&&n.props["aria-label"]==="Контекст для нового чата")[0];
    assert.ok(prepared);assert.match(prepared.props.value,/https:\/\/chatgpt\.com\/g\/g-p-project\/c\/chat-a/);
    assert.match(prepared.props.value,/Полный отчет с WSP/);assert.match(prepared.props.value,/Давай дальше/);
    assert.match(prepared.props.value,/Обрывок ответа/);assert.match(prepared.props.value,/Восстанови контекст и продолжи/);
    assert.equal(prepared.props.value.match(/Продолжай/g).length,1);assert.doesNotMatch(prepared.props.value,/Не найдено в доступной истории/);
    await click("Копировать перенос");assert.equal(copied.pop(),prepared.props.value);
    // Фоновый worker уже есть, панель только инициирует штатный draft.
    component.props.background=background;render();
    await click("Создать новый чат");
    assert.equal(created.length,1);assert.equal(created[0].project,projectId);
    assert.equal(created[0].prompt,prepared.props.value+"\n\nИдентификатор переноса рабочего потока: handoff-a");
    assert.deepEqual(tracked,[["handoff-a","fresh-draft"]]);
    assert.equal(model.pendingTransfers(s).length,1);assert.equal(s.threads[0].generations.length,1);
    assert.equal(s.threads[0].activeConversationRef,s.chats[0].id);
    assert.ok(!calls.some(c=>["send","submit","run"].includes(c[0])));
    // Существующее продолжение выбирается из локального каталога, не из капсулы.
    assert.equal(controller.invoke("nativeCatalog",{items:[{conversationId:"next",projectId,title:"CORE - новое продолжение"},{conversationId:"other",projectId:"g-p-other",title:"Чужой проект"}]}).ok,true);
    await click("Выбрать существующее продолжение");
    assert.ok(find(tree,n=>n.type==="div"&&n.children[0]==="CORE - новое продолжение").length);
    assert.ok(!find(tree,n=>n.type==="div"&&n.children[0]==="Чужой проект").length);
    await click("Сделать продолжением");
    assert.equal(s.threads.length,1);assert.equal(s.threads[0].generations.length,2);
    assert.equal(s.threads[0].activeConversationRef,model.chatKey(owner,"next"));
    assert.equal(s.chats[0].visibility,"superseded");assert.equal(model.pendingTransfers(s).length,0);
    assert.equal(s.capsules[0].reason,"historical");

    // Единая навигация: группа -> проект -> подпроект -> существующий поток.
    await click("Все проекты и беседы");await click("Новая группа");
    find(tree,n=>n.type==="input"&&n.props.placeholder==="Название группы")[0].props.onChange({target:{value:"Работа"}});render();
    const submit=async title=>{const form=find(tree,n=>n.type==="form"&&find(n,x=>x.type===Button&&x.props.type==="submit"&&x.children[0]===title).length)[0];assert.ok(form,title);form.props.onSubmit({preventDefault(){}});await settle();render();};
    await submit("Создать");const group=s.folders.find(f=>f.name==="Работа");assert.ok(group);
    await click("Outside Sol");await click("Настроить узел");
    find(tree,n=>n.type==="select"&&find(n,x=>x.type==="option"&&x.props.value===group.id).length)[0].props.onChange({target:{value:group.id}});render();
    await submit("Сохранить");assert.equal(s.projects.find(x=>x.cloudProjectId===projectId).folderId,group.id);
    await click("Новый подпроект");find(tree,n=>n.type==="input"&&n.props.placeholder==="Название подпроекта")[0].props.onChange({target:{value:"Визуал"}});render();
    await submit("Создать");const sub=s.folders.find(f=>f.name==="Визуал");assert.equal(sub.projectId,projectId);
    find(tree,n=>n.type===Button&&n.props.className?.includes("justify-start"))[0].props.onClick();await settle();render();
    await click("Настроить поток");find(tree,n=>n.type==="select"&&find(n,x=>x.type==="option"&&x.props.value===sub.id).length)[0].props.onChange({target:{value:sub.id}});render();
    await submit("Сохранить");assert.equal(s.threads[0].folderId,sub.id);
    await click("Визуал");assert.equal(calls.filter(c=>c[0]==="page").at(-1)[1].folderId,sub.id);
    await click("Статусы и шаблоны");assert.deepEqual(calls.filter(c=>c[0]==="policyGet").at(-1)[1],{scope:"folder",id:sub.id});
    assert.equal(find(tree,n=>n.type==="textarea"&&n.props["aria-label"]==="Шаблон needs_build")[0].props.value,"Собирай");
    find(tree,n=>n.type==="textarea"&&n.props["aria-label"]==="Шаблон needs_build")[0].props.onChange({target:{value:"Собирай визуал"}});render();await click("Сохранить");
    assert.equal(model.settings(s,"thread","thread-a").effective.statuses.find(x=>x.id==="needs_build").template,"Собирай визуал");
    await click("Закрыть");await click("Работа");assert.equal(model.page(s,{kind:"thread",allFolders:false,folderId:group.id}).items.length,1);

    viewer.dispose();
  }finally{viewer.dispose();timerMock.mock.restore();Object.assign(native,saved);}
  revoked=true;notifyRevoked("token");
  assert.equal(shell.render(Panel,props).children[0].props.role,"alert");
});
