"use strict";

const { localExpressions } = require("./viewer-expressions.js");
const { parseAt, safeSvgAttribute } = require("./viewer-visuals.js");

// Данные программы состоят только из имен, примитивов и AST ограниченной
// грамматики. Ни code, ни constants сохраненного runtime не используются.
function localInteractive(expr, validateSvg) {
  function fail() { throw Error("LOCAL_INTERACTIVE"); }
  function initial(program) {
    const state=Object.create(null);
    for(const entry of program.states) state[entry.name]=entry.initial;
    return state;
  }
  function render(program, state) {
    const scope=Object.create(null), arrays=Object.create(null);
    const budget={steps:20000,nodes:320,chars:65536};
    const types=Object.create(null);
    for(const entry of program.states) {
      const value=state[entry.name];
      if(typeof value!==typeof entry.initial || typeof value==="number" &&
        (!Number.isFinite(value)||Math.abs(value)>1e12)) fail();
      scope[entry.name]=value;types[entry.name]=typeof value;
    }
    const get=(ast,env=scope)=>expr.evaluate(ast,env,budget);
    for(const entry of program.derived) {
      if(entry.array) {
        const list=[];
        for(let i=0;i<entry.length;i++) {
          const env=Object.assign(Object.create(null),scope);
          env[entry.item]=undefined;env[entry.index]=i;
          list.push(get(entry.ast,env));
        }
        arrays[entry.name]=list;
      } else scope[entry.name]=get(entry.ast);
    }
    function walk(nodes,env,inSvg,depth) {
      if(depth>32) fail();
      const out=[];
      function add(value) {
        if(typeof value==="string") {
          budget.chars-=value.length;if(budget.chars<0) fail();
          if(typeof out.at(-1)==="string") out[out.length-1]+=value;
          else out.push(value);
        } else out.push(value);
      }
      for(const node of nodes) {
        if(--budget.nodes<0 || --budget.steps<0)fail();
        if(typeof node==="string"){add(node);continue;}
        if(node.expr){add(String(get(node.expr,env)));continue;}
        if(node.loop){
          if(!Object.hasOwn(arrays,node.loop))fail();
          for(const [index,value] of arrays[node.loop].entries()){
            const local=Object.assign(Object.create(null),env);
            local[node.item]=value;if(node.index)local[node.index]=index;
            for(const result of walk(node.children,local,inSvg,depth+1)) {
              // Строки уже учтены в бюджете дочернего обхода.
              out.push(result);
            }
          }
          continue;
        }
        const props=Object.create(null),svg=inSvg||node.tag==="svg";
        const control=["slider","checkbox"].includes(node.tag);
        for(const [key,value] of Object.entries(node.props)){
          if(key==="onChange"){
            if(!control||!value||!Object.hasOwn(types,value.setter))fail();
            props.binding=value.setter;continue;
          }
          const result=value?.expr?get(value.expr,env):value;
          if(!["string","number","boolean"].includes(typeof result))fail();
          if(typeof result==="string"){budget.chars-=result.length;if(budget.chars<0)fail();}
          if(svg&&!validateSvg(key,result))fail();
          if(!svg&&typeof result==="string"&&result.length>256)fail();
          props[key]=result;
        }
        if(control){
          const key=node.tag==="slider"?"value":"checked";
          // Только прямая двусторонняя привязка к одному локальному состоянию.
          const binding=node.props[key]?.expr;
          if(!props.binding||binding?.[0]!=="var"||binding[1]!==props.binding)fail();
          if(node.tag==="slider"){
            props.min=props.min??0;props.max=props.max??100;props.step=props.step??1;
            if([props.min,props.max,props.step,props.value].some(v=>typeof v!=="number"||!Number.isFinite(v))||
                props.min>=props.max||props.step<=0||Math.abs(props.min)>1e12||Math.abs(props.max)>1e12||
                (props.max-props.min)/props.step>1000000||props.value<props.min||props.value>props.max)fail();
          } else if(typeof props.checked!=="boolean")fail();
        }
        add({tag:node.tag,props,children:walk(node.children,env,svg,depth+1)});
      }
      return out;
    }
    return walk(program.blocks,scope,false,0);
  }
  return {initial,render};
}

function compileInteractive(parts) {
  if(!Array.isArray(parts))return null;
  let size=0;const strings=[];
  for(const part of parts){
    if(typeof part!=="string")continue;
    size+=part.length+1;if(size>65536)return null;
    strings.push(part);
  }
  const source=strings.join("\n");
  const expr=localExpressions();
  const names=new Set(),arrays=new Set(),setters=Object.create(null);
  const program={states:[],derived:[],blocks:[]};
  let pos=0, fence=null, start=-1;
  try {
    // Только объявления верхнего уровня подряд, за которыми идет один card.
    // Директивы до объявлений, вложенный HTML и кодовые примеры не компилируем.
    for(const line of source.split("\n")){
      const mark=/^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      if(mark){
        if(!fence)fence=mark;
        else if(mark[0]===fence[0]&&mark.length>=fence.length)fence=null;
      } else if(!fence){
        if(line.startsWith("{@body ")){start=pos;break;}
        if(/\{(?:@|#|:|\/)/.test(line))return null;
      }
      pos+=line.length+1;
    }
    if(start<0)return null;
    pos=start;
    function unique(n) {
      if(!expr.validName(n)||names.has(n)||arrays.has(n)||Object.hasOwn(setters,n))throw Error("name");
    }
    while(source.startsWith("{@body ",pos)){
      const end=expr.brace(source,pos), body=source.slice(pos+7,end).trim();
      const state=/^const\s+\[([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\]\s*=\s*DIL\.useState\(([^()]*)\)\s*;?$/.exec(body);
      if(state){
        if(program.states.length>=8)throw Error("state limit");
        unique(state[1]);unique(state[2]);if(state[1]===state[2])throw Error("name");
        const ast=expr.parse(state[3].trim());
        if(ast[0]!=="lit"||!["number","boolean"].includes(typeof ast[1]))throw Error("state");
        program.states.push({name:state[1],initial:ast[1]});names.add(state[1]);setters[state[2]]=state[1];
      } else {
        const decl=/^const\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+?)\s*;?$/.exec(body);
        if(!decl||program.derived.length>=12)throw Error("declaration");
        unique(decl[1]);
        const array=/^Array\.from\(\{\s*length\s*:\s*(\d{1,3})\s*\}\s*,\s*\(([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\)\s*=>\s*([\s\S]+)\)$/.exec(decl[2]);
        if(array){
          const length=Number(array[1]);
          if(length>120||!expr.validName(array[2])||!expr.validName(array[3])||
              array[2]===array[3]||names.has(array[2])||names.has(array[3]))throw Error("array");
          const env=new Set(names);env.add(array[3]); // Первый аргумент Array.from - undefined, читать его нельзя.
          program.derived.push({name:decl[1],array:true,length,item:array[2],index:array[3],ast:expr.parse(array[4],env)});
          arrays.add(decl[1]);
        } else {
          program.derived.push({name:decl[1],ast:expr.parse(decl[2],names)});
          names.add(decl[1]);
        }
      }
      pos=end+1;while(/\s/.test(source[pos]||"")&&pos<source.length)pos++;
    }
    if(!program.states.length||!/^<card(?=[\s>])/.test(source.slice(pos)))return null;
    const parsed=parseAt(source,pos,{count:0},{expr,names,arrays,setters});
    program.blocks=[parsed.node];
    // Не выдаем неработоспособную программу. Считаем начальное состояние
    // с теми же лимитами и проверками, что и при интерактивном просмотре.
    const runtime=localInteractive(expr,safeSvgAttribute);
    const rendered=runtime.render(program,runtime.initial(program));
    function hasControl(nodes){return nodes.some(n=>typeof n==="object"&&(["slider","checkbox"].includes(n.tag)||hasControl(n.children)));}
    if(!hasControl(rendered))return null;
    return program;
  }catch{return null;}
}

module.exports={compileInteractive,localInteractive};
