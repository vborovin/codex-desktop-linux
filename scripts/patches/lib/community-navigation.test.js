"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {navigationContract,applyNavigation,renderNativeEntry,selectNativeTarget,readNativeAppearance}=require("./community-navigation.js");
const fixture='export const __webpack_modules__={nav(e,t,n){var r=n("jsx"),d=n("react"),l=n("dom"),b=n("button"),i=n("intl");function Sidebar(){const [v,s]=(0,d.useState)(0);(0,l.flushSync)(()=>{});return (0,r.jsxs)(r.Fragment,{children:[(0,r.jsxs)(x.Header,{className:"in-data-[app-shell-floating-left-panel]:gap-1",scrolled:v,children:[A,B]}),(0,r.jsx)("nav",{"data-sidebar-navigation-root":!0,children:[{id:"sidebarElectron.chatHistoryNavigation"},{id:"sidebarElectron.homeNavigation"},(0,r.jsx)(b.$,{color:"secondary",size:"actionSm",loading:p.loading,onClick:p.retry,children:(0,r.jsx)(i.A,{id:"sidebarElectron.projectsRetry"})})]})]})}}};';
const mark="communityHistoryNavV1",other="communityWorkspaceNavV1";
const component=id=>c=>";function "+id+"(){return "+c.react+".createElement('button',null,'Test')}";
test("native sidebar: композиция, привязка импортов и идемпотентность",()=>{
  const c=navigationContract(fixture);assert.ok(c);assert.equal(c.jsx,"r");assert.equal(c.react,"d");assert.equal(c.dom,"l");assert.equal(c.button,"b.$");
  const a=applyNavigation(fixture,mark,component(mark)),b=applyNavigation(a,other,component(other));
  assert.equal(applyNavigation(b,mark,component(mark)),b);assert.equal(applyNavigation(b,other,component(other)),b);
  assert.throws(()=>applyNavigation(fixture.replace("children:[A,B]","children:[A,B,C]"),mark,component(mark)),/контракт/);
  assert.throws(()=>applyNavigation(a.replace("function "+mark,"function damaged"),mark,component(mark)),/неполный/);
  assert.doesNotMatch(renderNativeEntry.toString(),/innerHTML|eval\(|showModal\(|BrowserWindow/);
});
test("native sidebar: текущий официальный fixture",{skip:!process.env.COMMUNITY_NATIVE_SIDEBAR_FIXTURE},()=>{
  const source=fs.readFileSync(process.env.COMMUNITY_NATIVE_SIDEBAR_FIXTURE,"utf8");
  const c=navigationContract(source);assert.ok(c,"Не найден контракт sidebar");console.log("NATIVE_CONTRACT",JSON.stringify(c));
  assert.ok(applyNavigation(source,mark,component(mark)).includes(mark));
});

test("выбор native shell: обычный чат без pane viewport, toolbar и скрытые страницы",()=>{
  function node(name,width,height,{active=false,hidden=false,display="block"}={}){
    return {name,isConnected:true,getBoundingClientRect:()=>({width,height}),
      closest:s=>s.includes("[hidden]")?(hidden?{}:null):active?{}:null,
      querySelector:()=>active?{}:null,display};
  }
  const main=node("main",1200,900,{active:true}),toolbar=node("toolbar",900,40),
    retained=node("retained",1500,1000,{hidden:true}),nested=node("nested",600,500,{active:true});
  const doc={querySelectorAll:s=>s.includes("focus-area")?[toolbar,retained,nested,main]:[]};
  const style=n=>({display:n.display,visibility:"visible"});
  assert.equal(selectNativeTarget(doc,style),main);
  // Наличие нескольких вложенных контейнеров не означает split view.
  const viewport=node("viewport",1000,800,{active:true});
  assert.equal(selectNativeTarget({querySelectorAll:s=>s.includes("focus-area")?[toolbar]:[nested,viewport]},style),viewport);
  assert.equal(selectNativeTarget({querySelectorAll:()=>[retained,toolbar]},style),null);
});

test("тема архива берется из активного штатного чата, а не глобального Canvas",()=>{
  const shell={style:{backgroundColor:"rgb(18, 18, 18)"}};
  const surface={parentElement:shell,style:{backgroundColor:"rgb(29, 32, 27)"}};
  const wrapper={parentElement:surface,style:{backgroundColor:"rgba(0, 0, 0, 0)"}};
  const turn={parentElement:wrapper};
  const code={style:{backgroundColor:"rgb(57, 59, 53)"}};
  const message=(community=false)=>({
    style:{color:"rgb(239, 240, 235)",fontFamily:"System",fontSize:"16px",lineHeight:"24px",visibility:"visible"},
    closest:selector=>selector.includes("data-community-page")?(community?{}:null):selector.includes("data-turn-key")?turn:null,
    getClientRects:()=>[{}],querySelector:()=>code
  });
  const bubble={...message(),style:{backgroundColor:"rgb(39, 42, 36)",color:"rgb(239, 240, 235)"}};
  const main={parentElement:shell,style:{color:"rgb(200, 200, 200)"},querySelectorAll:selector=>
    selector.includes("assistant-message")?[message(true),message()]:selector.includes("user-message-bubble")?[bubble]:[]};
  const result=readNativeAppearance(main,n=>n.style);
  assert.equal(result["--community-content-bg"],"rgb(29, 32, 27)");
  assert.equal(result["--community-message-size"],"16px");
  assert.equal(result["--community-message-leading"],"24px");
  assert.equal(result["--community-user-bg"],"rgb(39, 42, 36)");
  assert.equal(result["--community-code-bg"],"rgb(57, 59, 53)");
  surface.style.backgroundColor="rgb(250, 250, 248)";
  assert.equal(readNativeAppearance(main,n=>n.style)["--community-content-bg"],"rgb(250, 250, 248)");
});
