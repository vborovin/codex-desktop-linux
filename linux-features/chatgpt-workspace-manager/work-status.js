"use strict";

const {createStatusCatalog,statusId,plainText}=require("./status-catalog.js");
const PARSER_VERSION=1,MAX_BLOCK_BYTES=4096,MAX_TEXT_BYTES=8*1024*1024;
const FENCE="\x60\x60\x60",MARKER="work-status-v1";
const fields=["wsp","status","summary","next","progress"];
const defaultCatalog=createStatusCatalog();
const unclassified=(kind,reason)=>({kind,reason,status:"unclassified",parserVersion:PARSER_VERSION,record:null,range:null});

// Ограниченная грамматика плоского JSON. JSON.parse всего объекта скрывает повторные ключи.
function flatJson(text){
  let i=0;
  const ws=()=>{while(i<text.length&&/[ \t\r\n]/.test(text[i]))i++;};
  const expect=c=>{ws();if(text[i++]!==c)throw Error("INVALID_JSON");};
  const string=()=>{
    ws();const re=/"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    re.lastIndex=i;const m=re.exec(text);if(!m)throw Error("INVALID_JSON");
    i=re.lastIndex;return JSON.parse(m[0]);
  };
  const scalar=()=>{
    ws();if(text[i]==='"')return string();
    const re=/(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
    re.lastIndex=i;const m=re.exec(text);if(!m)throw Error("INVALID_JSON");
    i=re.lastIndex;return JSON.parse(m[0]);
  };
  const obj=Object.create(null);expect("{");ws();
  if(text[i]!=="}"){
    for(;;){
      const k=string();if(Object.hasOwn(obj,k))throw Error("DUPLICATE_KEY");
      expect(":");obj[k]=scalar();ws();
      if(text[i]!==",")break;i++;
    }
  }
  expect("}");ws();if(i!==text.length)throw Error("INVALID_JSON");
  return obj;
}

// Консервативный сканер Markdown, не рендерер. Только собственный канонический
// fence в колонке 0 может классифицировать ответ. Остальные fences и HTML
// считаются непрозрачными контейнерами. При неоднозначности лучше пропустить.
const htmlTags="address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const blockTag=new RegExp("^</?(?:"+htmlTags+")(?=[\\s/>]|$)","i");
function htmlStart(line){
  const s=line.trimStart();
  const raw=/^<(script|pre|style|textarea)(?=[\s/>]|$)/i.exec(s);
  if(raw)return {end:new RegExp("</"+raw[1]+">","i")};
  if(s.startsWith("<!--"))return {end:/-->/};
  if(s.startsWith("<?"))return {end:/\?>/};
  if(s.startsWith("<![CDATA["))return {end:/\]\]>/};
  if(/^<![A-Z]/.test(s))return {end:/>/};
  if(blockTag.test(s)||/^<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)/.test(s))return {end:null};
  return null;
}
function columns(s){
  let n=0;for(const c of s)n+=c==="\t"?4-n%4:1;return n;
}
function fenceStart(line){
  // Включая вложенные fences в списках, чтобы не извлечь статус из примера.
  const prefix=/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(line)?.[0]??"";
  const m=/^([ \t]*)(\x60{3,}|~{3,})(.*)$/.exec(line.slice(prefix.length));
  if(!m||(m[2][0]==="\x60"&&m[3].includes("\x60")))return null;
  const indent=columns(prefix+m[1]);
  // Корневой fence не закрывается отступом в четыре колонки и более.
  // Вложенный fence консервативно закрывается только в его области отступа.
  return {char:m[2][0],count:m[2].length,info:m[3].trim(),
    minCloseIndent:prefix||indent>=4?indent:0,maxCloseIndent:prefix||indent>=4?indent+3:3};
}
function fenceEnd(line,f){
  const m=/^([ \t]*)(\x60{3,}|~{3,})[ \t]*$/.exec(line);
  if(!m)return false;
  const indent=columns(m[1]);
  return indent>=f.minCloseIndent&&indent<=f.maxCloseIndent&&m[2][0]===f.char&&m[2].length>=f.count;
}
function scan(text){
  let pos=0,previousBlank=true,fence=null,html=null;
  const candidates=[];
  // Отступы не удаляются, а CRLF уже нормализован. Диапазон в UTF-16.
  for(const line of text.split("\n")){
    const start=pos,end=start+line.length;pos=end+1;
    const blank=/^[ \t]*$/.test(line);
    if(fence){
      if(fenceEnd(line,fence)){
        if(fence.candidate){fence.candidate.closeStart=start;fence.candidate.end=end;
          fence.candidate.canonicalClose=line===FENCE;}
        fence=null;
      }
    }else if(html){
      if(html.end?html.end.test(line):blank)html=null;
    }else if(/^[ \t]*>/.test(line)){
      // Цитата не является верхнеуровневой репликой модели.
    }else{
      const f=fenceStart(line);
      if(f){
        const marker=/^work-status-v([0-9]+)$/.exec(f.info);
        // Только верхнеуровневые fences учитываются как кандидаты.
        if(marker&&!/^[ \t]/.test(line)&&line.startsWith(f.char.repeat(f.count))){
          f.candidate={version:marker[1],start,bodyStart:end+1,end:null,closeStart:null,
            canonicalOpen:previousBlank&&line===FENCE+f.info,canonicalClose:false};
          candidates.push(f.candidate);
          if(candidates.length>1)return {kind:"invalid",reason:"MULTIPLE_BLOCKS"};
        }
        fence=f;
      }else{
        const h=htmlStart(line);if(h&&(!h.end||!h.end.test(line)))html=h;
      }
    }
    previousBlank=blank;
  }
  if(!candidates.length)return {kind:"missing",reason:"NO_BLOCK"};
  const c=candidates[0];
  if(c.end===null)return {kind:"invalid",reason:"UNCLOSED_BLOCK"};
  if(!/^[ \t\n]*$/.test(text.slice(c.end)))return {kind:"invalid",reason:"TRAILING_CONTENT"};
  if(!c.canonicalOpen||!c.canonicalClose)return {kind:"invalid",reason:"NON_CANONICAL_FENCE"};
  if(c.version!=="1")return {kind:"unsupported_version",reason:"UNSUPPORTED_MARKER_VERSION"};
  return {kind:"candidate",body:text.slice(c.bodyStart,c.closeStart),range:{start:c.start,end:c.end}};
}

// complete означает подтвержденную полноту выбранного видимого ответа,
// а не разрешение на действие и не успешный transport turn.
function parseWorkStatus(input,{catalog=defaultCatalog}={}){
  if(!input||input.role!=="assistant"||input.visible!==true||input.complete!==true||input.truncated!==false||
     typeof input.text!=="string")return unclassified("unsupported_content","UNCONFIRMED_TEXT");
  if(input.text.length>MAX_TEXT_BYTES||Buffer.byteLength(input.text)>MAX_TEXT_BYTES)
    return unclassified("unsupported_content","TEXT_LIMIT");
  const text=input.text.replace(/\r\n/g,"\n");
  if(text.includes("\r"))return unclassified("unsupported_content","UNSUPPORTED_LINE_ENDING");
  const found=scan(text);
  if(found.kind!=="candidate")return unclassified(found.kind,found.reason);
  if(Buffer.byteLength(found.body)>MAX_BLOCK_BYTES)return unclassified("invalid","BLOCK_LIMIT");
  let value;
  try{value=flatJson(found.body);}catch(e){return unclassified("invalid",e.message==="DUPLICATE_KEY"?"DUPLICATE_KEY":"INVALID_JSON");}
  if(Object.keys(value).length!==fields.length||!fields.every(k=>Object.hasOwn(value,k)))
    return unclassified("invalid","INVALID_FIELDS");
  if(!Number.isSafeInteger(value.wsp))return unclassified("invalid","INVALID_VERSION");
  if(value.wsp!==1)return unclassified("unsupported_version","UNSUPPORTED_SCHEMA_VERSION");
  if(!statusId(value.status)||!plainText(value.summary,240)||
     !(value.next===null||plainText(value.next,500,{nonempty:false}))||
     !(value.progress===null||Number.isInteger(value.progress)&&value.progress>=0&&value.progress<=100))
    return unclassified("invalid","INVALID_FIELDS");
  if(!catalog.has(value.status))return unclassified("unknown_status","UNKNOWN_STATUS");
  const record=Object.freeze({wsp:1,status:value.status,summary:value.summary,next:value.next,progress:value.progress});
  return {kind:"classified",reason:null,status:record.status,parserVersion:PARSER_VERSION,record,range:found.range};
}
function stripWorkStatus(text,parsed){
  // Повторно проверяем текущий блок и диапазон перед удалением из проекции.
  // Канонический архив не меняется. Функция не удостоверяет ревизию ответа.
  if(typeof text!=="string"||parsed?.kind!=="classified"||!parsed.range)return text;
  const normalized=text.replace(/\r\n/g,"\n");
  const checked=parseWorkStatus({text,role:"assistant",visible:true,complete:true,truncated:false},
    {catalog:{has:id=>id===parsed.status}});
  if(checked.kind!=="classified"||JSON.stringify(checked.record)!==JSON.stringify(parsed.record)||
     checked.range.start!==parsed.range.start||checked.range.end!==parsed.range.end)return text;
  return normalized.slice(0,checked.range.start).trimEnd();
}
function createProjectInstructions(catalog=defaultCatalog){
  const example={wsp:1,status:"needs_build",summary:"Реализация готова к проверке",next:"Собрать проект",progress:null};
  return [
    "В конце каждого содержательного рабочего ответа добавляй ровно один блок WSP v1.",
    "Оставь пустую строку перед блоком. Открывающая строка: "+FENCE+MARKER+". Закрывающая: "+FENCE+". Без отступов и текста после блока.",
    "Внутри только JSON с пятью обязательными полями: wsp=1, status, summary, next, progress. Без повторных ключей и дополнительных полей.",
    "summary - до 240 символов, next - до 500 или null, обе строки однострочные. progress - целое 0..100 или null, только оценка. Если оценка неизвестна, используй null.",
    "Допустимые статусы:",
    ...catalog.list().map(s=>"- "+s.id+": "+s.description),
    "Если требуются сборка, тесты, проверка или разрешение, не ставь continue. Если состояние неизвестно, используй blocked и опиши причину.",
    "Не выдавай разрешения от имени пользователя. Не оценивай точный остаток контекстного окна без достоверного источника. Статус не является разрешением на действие.",
    "Пример блока (в реальном ответе не помещай его в дополнительный Markdown fence):",
    "",FENCE+MARKER,JSON.stringify(example,null,2),FENCE
  ].join("\n");
}
module.exports={PARSER_VERSION,MAX_BLOCK_BYTES,MAX_TEXT_BYTES,parseWorkStatus,stripWorkStatus,createProjectInstructions};
