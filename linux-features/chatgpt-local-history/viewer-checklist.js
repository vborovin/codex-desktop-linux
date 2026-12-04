"use strict";

const { localExpressions } = require("./viewer-expressions.js");

// Распознаем ограниченный шаблон сгруппированного чек-листа.
// Это преобразование данных, а не исполнение объектного JavaScript.
function compileChecklist(parts) {
  if (!Array.isArray(parts)) return null;
  let length = 0;
  const strings = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    length += part.length + 1;
    if (length > 65536) return null;
    strings.push(part);
  }
  const source = strings.join("\n");
  const expr = localExpressions();
  const fail = () => { throw Error("LOCAL_CHECKLIST"); };
  const id = "[A-Za-z_$][\\w$]*";
  const quoted = /"(?:[^"\\\r\n]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/;
  const esc = s => s.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
  function string(raw, max) {
    const value = JSON.parse(raw);
    if (typeof value !== "string" || value.length > max) fail();
    return value;
  }
  // Нормализуем пробелы только вне строк. Не меняем текст результата.
  function compact(s) {
    let result = "", quote = "";
    for (let i=0; i<s.length; i++) {
      const c=s[i];
      if (quote) {
        result+=c;
        if(c==="\\") { if(++i>=s.length)fail();result+=s[i]; }
        else if(c===quote) quote="";
      } else if(c==='"'||c==="'"||c==="\x60") {quote=c;result+=c;}
      else if(!/\s/.test(c))result+=c;
    }
    if(quote)fail();
    return result;
  }
  function groupsFrom(text) {
    let i=0,count=0;
    const groups=[];
    function space(){while(i<text.length&&/\s/.test(text[i]))i++;}
    function take(re){space();const m=re.exec(text.slice(i));if(!m||m.index!==0)fail();i+=m[0].length;return m;}
    function token(s){space();if(!text.startsWith(s,i))fail();i+=s.length;}
    function peek(s){space();return text.startsWith(s,i);}
    function label(max){return string(take(new RegExp("^"+quoted.source))[0],max);}
    token("[");
    while(!peek("]")){
      if(groups.length>=16)fail();
      token("{");token("name");token(":");const name=label(256);
      token(",");token("items");token(":");token("[");
      const items=[];
      while(!peek("]")){
        if(++count>120)fail();
        const item=label(1024);
        if(!item.trim())fail();
        items.push(item);
        if(!peek("]"))token(",");
      }
      token("]");token("}");
      if(!name.trim()||!items.length)fail();
      groups.push({name,items});
      if(!peek("]"))token(",");
    }
    token("]");space();
    if(i!==text.length||!count)fail();
    return groups;
  }
  let pos=0, fence=null, start=-1;
  try {
    for(const line of source.split("\n")){
      const marker=/^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      if(marker) {
        if(!fence)fence=marker;
        else if(marker[0]===fence[0]&&marker.length>=fence.length)fence=null;
      } else if(!fence) {
        if(line.startsWith("{@body ")){start=pos;break;}
        if(/\{(?:@|#|:|\/)/.test(line))return null;
      }
      pos+=line.length+1;
    }
    if(start<0)return null;
    pos=start;
    function space(){while(pos<source.length&&/\s/.test(source[pos]))pos++;}
    function take(re){space();const m=re.exec(source.slice(pos));if(!m||m.index!==0)fail();pos+=m[0].length;return m;}
    function token(s){space();if(!source.startsWith(s,pos))fail();pos+=s.length;}
    function brace(){space();const end=expr.brace(source,pos);const v=source.slice(pos+1,end);pos=end+1;return v;}
    function until(s,max){const end=source.indexOf(s,pos);if(end<0||end-pos>max)fail();const value=source.slice(pos,end);pos=end;return value;}
    const groupsDecl=new RegExp("^@body\\s+const\\s+("+id+")\\s*=\\s*([\\s\\S]+?)\\s*;?\\s*$").exec(brace());
    if(!groupsDecl||!expr.validName(groupsDecl[1]))fail();
    const groups=groupsFrom(groupsDecl[2]);
    const total=groups.reduce((sum,g)=>sum+g.items.length,0);
    const state=new RegExp("^@body\\s+const\\s+\\[("+id+")\\s*,\\s*("+id+")\\]\\s*=\\s*DIL\\.useState\\(\\s*\\{\\s*\\}\\s*\\)\\s*;?\\s*$").exec(brace());
    if(!state||!expr.validName(state[1])||!expr.validName(state[2])||new Set([groupsDecl[1],state[1],state[2]]).size!==3)fail();
    const list=groupsDecl[1],done=state[1],setter=state[2];
    take(/^<card(?:\s+gap=\{\d{1,2}\})?\s*>/);
    token("<row>");
    const title=until("<spacer/>",512).trim();
    if(!title||/[<>{}]/.test(title))fail();
    token("<spacer/>");token("<caption>");
    if(compact(brace())!=="Object.values("+done+").filter(Boolean).length")fail();
    if(Number(take(/^\/\s*(\d{1,3})\s*/)[1])!==total)fail();
    token("</caption>");token("</row>");
    function each(value){
      const m=new RegExp("^#each\\s+"+esc(value)+"\\s+as\\s+("+id+")\\s*,\\s*("+id+")\\s*$").exec(brace());
      if(!m||!expr.validName(m[1])||!expr.validName(m[2])||m[1]===m[2])fail();
      return [m[1],m[2]];
    }
    const [group,i]=each(list);
    take(/^<text(?:\s+weight="(?:bold|semibold|medium)")?\s*>/);
    if(compact(brace())!==group+".name")fail();
    token("</text>");
    const [item,j]=each(group+".items");
    if(new Set([list,done,setter,group,i,item,j]).size!==7)fail();
    const key="\x60\x24{"+i+"}-\x24{"+j+"}\x60";
    take(/^<checkbox\s+checked=/);
    if(compact(brace())!=="!!"+done+"["+key+"]")fail();
    take(/^onChange=/);
    const change=compact(brace());
    const update=new RegExp("^("+id+")=>"+esc(setter)+"\\(("+id+")=>\\(\\{\\.\\.\\.\\2,\\["+esc(key)+"\\]:\\1\\}\\)\\)"+ "\x24").exec(change);
    if(!update||!expr.validName(update[1])||!expr.validName(update[2])||
       new Set([list,done,setter,group,i,item,j,update[1],update[2]]).size!==9)fail();
    token(">");
    if(compact(brace())!==item)fail();
    token("</checkbox>");token("{/each}");
    // Разделитель между группами является только оформлением.
    space();
    if(source.startsWith("{#if ",pos)){
      const condition=brace();
      if(compact(condition)!=="#if"+i+"===0")fail();
      token("<divider/>");token("{/if}");
    }
    token("{/each}");
    let copy=null;
    space();
    if(source.startsWith("<button",pos)){
      take(/^<button(?:\s+block)?(?:\s+variant="(?:outline|secondary|ghost)")?\s+onClick=/);
      const action=compact(brace());
      // Единственное разрешенное действие - построение текста из групп
      // и текущих отметок. Вызов GenUI из архива не исполняется.
      const q="("+quoted.source+")";
      const pattern="^\\(\\)=>GenUI\\.copy\\("+esc(list)+"\\.map\\(\\(("+id+"),("+id+")\\)=>"+
        "\\1\\.name\\+"+q+"\\+\\1\\.items\\.map\\(\\(("+id+"),("+id+")\\)=>\\("+esc(done)+
        "\\[\x60\\x24\\{\\2\\}-\\x24\\{\\5\\}\x60\\]\\?"+q+":"+q+"\\)\\+\\4\\)\\.join\\("+q+"\\)\\)\\.join\\("+q+"\\)\\)"+ "\x24";
      const match=new RegExp(pattern).exec(action);
      if(!match||![match[1],match[2],match[4],match[5]].every(expr.validName)||
         new Set([list,done,setter,match[1],match[2],match[4],match[5]]).size!==7)fail();
      token(">");
      space();
      if(source.startsWith("<icon",pos))take(/^<icon\s+name="copy"(?:\s+size="sm")?\s*\/>/);
      const label=until("</button>",256).trim();
      if(!label||/[<>{}]/.test(label))fail();
      token("</button>");
      copy={label,groupSeparator:string(match[3],64),yes:string(match[6],64),no:string(match[7],64),
        itemSeparator:string(match[8],64),betweenGroups:string(match[9],64)};
    }
    token("</card>");
    return {title,groups,total,copy};
  } catch {return null;}
}

// Фиксированная операция над ограниченным массивом. Нет callback из архива.
function checklistRuntime() {
  function progress(model,checked) {
    let done=0;
    for(const group of checked)for(const value of group)if(value===true)done++;
    return {done,total:model.total};
  }
  function initial(model){return model.groups.map(g=>g.items.map(()=>false));}
  function copyText(model,checked){
    if(!model.copy)return "";
    const c=model.copy;
    return model.groups.map((g,i)=>g.name+c.groupSeparator+
      g.items.map((s,j)=>(checked[i][j]?c.yes:c.no)+s).join(c.itemSeparator)).join(c.betweenGroups);
  }
  return {progress,initial,copyText};
}

module.exports={compileChecklist,checklistRuntime};
