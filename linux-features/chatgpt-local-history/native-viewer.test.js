"use strict";

const test=require("node:test"),assert=require("node:assert/strict");
const {createNativeViewer}=require("./native-viewer.js");
const {createMessageRenderer}=require("./viewer-ui.js");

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
  const found=[];function visit(n){if(!n||typeof n!=="object")return;if(predicate(n))found.push(n);for(const child of n.children??[])visit(child);}visit(tree);return found;
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test("нативная история: IPC открывается один раз, каталог и кнопки используют React, отзыв очищает экран",async t=>{
  const shell=hooks(),calls=[],cleanup=[];
  let revoke;
  function Button(){}
  const rows={total:51,offset:0,pageSize:50,items:[{key:"archive-a",title:"Название <script>",project:"Проект",capturedAt:"2026-01-01"}],projects:[{id:"project-id",title:"Проект"}]};
  const page={title:"Архив",capturedAt:"2026-01-01",branches:[{id:"b",label:"Активная ветка"}],branch:"b",branchCount:1,
    messages:[{role:"user",format:"text",text:"Вопрос"},{role:"assistant",format:"markdown",text:"Ответ"}],total:17,offset:0,pageSize:15,tools:1,missingTools:0};
  const bridge={async open(){calls.push(["open"]);return {ok:true,token:"token"};},
    async status(token){calls.push(["status",token]);return {ok:true};},
    async close(token){cleanup.push(token);},
    onRevoked(fn){revoke=fn;return()=>cleanup.push("unsubscribed");},
    async invoke(token,action,params){calls.push([token,action,params]);return {ok:true,value:action==="catalog"?{...rows,offset:params.offset}:page};}};
  const Panel=createNativeViewer(shell.React,{Button},{bridge:()=>bridge});
  const props={inline:true,onClose:()=>{}};
  let tree=shell.render(Panel,props);shell.flush();t.after(()=>shell.dispose());
  assert.equal(find(tree,n=>n.type==="dialog").length,0);
  await settle();
  tree=shell.render(Panel,props);
  const component=tree.children[0];assert.equal(typeof component.type,"function");
  // React использует отдельное состояние для вложенного компонента.
  const viewer=hooks();
  const nativeHooks=shell.React;
  const methods=["useState","useRef","useEffect","useLayoutEffect"];
  const original=Object.fromEntries(methods.map(k=>[k,nativeHooks[k]]));
  for(const name of methods)nativeHooks[name]=viewer.React[name];
  try{
    let loaded=viewer.render(component.type,component.props);viewer.flush();await settle();
    loaded=viewer.render(component.type,component.props);
    let buttons=find(loaded,n=>n.type===Button);
    const row=buttons.find(b=>b.props.color==="ghost");
    assert.ok(row);
    assert.equal(find(row,n=>n.type==="span")[0].children[0],"Название <script>");
    row.props.onClick();await settle();
    loaded=viewer.render(component.type,component.props);
    buttons=find(loaded,n=>n.type===Button);
    assert.ok(buttons.some(b=>b.props["aria-current"]==="true"));
    assert.equal(find(loaded,n=>n.type==="select").length,2);
    assert.equal(find(loaded,n=>n.type==="button").length,0);
    const messages=find(loaded,n=>typeof n.type==="function"&&n.props.message);
    assert.equal(messages.length,2);
    const messageHooks=hooks();
    nativeHooks.useState=messageHooks.React.useState;
    const user=messageHooks.render(messages[0].type,messages[0].props);
    nativeHooks.useState=viewer.React.useState;
    assert.equal(user.props["aria-label"],"Пользователь");
    assert.equal(user.children[0].props.style.width,"fit-content");
    assert.match(user.children[0].props.style.background,/--community-user-bg/);
    const copy=find(user,n=>n.type===Button);
    assert.equal(copy.length,1);assert.equal(copy[0].props["aria-label"],"Копировать");
    const next=buttons.find(b=>b.children[0]==="Далее"&&!b.props.disabled);
    assert.ok(next);next.props.onClick();await settle();
    assert.deepEqual(calls.filter(c=>c[1]==="catalog").map(c=>c[2].offset),[0,50]);
    assert.deepEqual(calls.find(c=>c[1]==="page"),["token","page",{key:"archive-a",offset:0}]);
    viewer.dispose();
  }finally{Object.assign(nativeHooks,original);}
  revoke("token");
  tree=shell.render(Panel,props);
  assert.equal(tree.children[0].props.role,"alert");
  assert.deepEqual(calls.filter(c=>c[0]==="open"),[["open"]]);
  assert.ok(cleanup.includes("token"));
});
test("рендерер убирает Markdown escapes, но не изменяет код и обычный текст",t=>{
  class Node {
    constructor(tag,value=""){this.tag=tag;this.value=value;this.children=[];}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    addEventListener(){}
    set textContent(value){this.value=String(value);this.children=[];}
    get textContent(){return this.value+this.children.map(n=>n.textContent).join("");}
  }
  const previous=global.document;
  global.document={createElement:tag=>new Node(tag),createTextNode:value=>new Node("#text",value)};
  t.after(()=>{global.document=previous;});
  const root=new Node("root");
  createMessageRenderer(null,null)(root,[
    {role:"assistant",format:"markdown",text:"gm\\_construct, 1\\., \\~93,6\n**a\\_b**\n`gm\\_construct`\n```\n\\path\n```"},
    {role:"user",format:"text",text:"gm\\_construct"}
  ]);
  assert.match(root.children[0].textContent,/gm_construct, 1\., ~93,6a_b/);
  const nodes=root.children[0].children;
  assert.equal(nodes.find(n=>n.tag==="pre").textContent,"\\path");
  assert.equal(nodes.filter(n=>n.tag==="p").at(-1).textContent,"gm\\_construct");
  assert.match(root.children[1].textContent,/gm\\_construct/);
  createMessageRenderer(null,null)(root,[{role:"user",format:"text",text:"Вопрос"}],{contentOnly:true});
  assert.equal(root.children[0].textContent,"Вопрос");
  assert.equal(root.children[0].children.some(n=>n.tag==="header"),false);
});
