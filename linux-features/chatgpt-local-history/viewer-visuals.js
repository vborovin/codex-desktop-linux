"use strict";

// Ограниченный разбор исходной разметки, не компилятор и не JS runtime.
// Возвращает только дерево известных статических визуальных блоков.
const ROOTS = new Set(["card", "grid", "box", "row", "svg"]);
const LAYOUT = new Set(["card", "grid", "grid-item", "box", "row", "col", "text", "title", "caption",
  "label", "bold", "italic", "badge", "divider", "spacer", "icon", "svg"]);
const SHAPES = new Set(["svg", "g", "rect", "circle", "ellipse", "line", "path", "polyline", "polygon", "text"]);
const COMMON = new Set(["gap", "padding", "align", "justify", "direction", "flex", "width", "height",
  "size", "radius", "background", "border", "clip", "color", "weight", "textAlign", "tabularNums",
  "strong", "italic", "maxLines", "columns", "span", "rowSpan", "name", "variant", "label", "aspectRatio"]);
const SVG_ATTRS = new Set(["viewBox", "width", "height", "x", "y", "x1", "x2", "y1", "y2", "cx", "cy",
  "r", "rx", "ry", "d", "points", "fill", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin",
  "opacity", "fillOpacity", "strokeOpacity", "fontSize", "fontWeight", "textAnchor", "transform",
  "pathLength", "strokeDasharray", "strokeDashoffset", "preserveAspectRatio"]);
const MAX_SOURCE = 65536, MAX_NODES = 320, MAX_DEPTH = 16, MAX_BLOCKS = 12;
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

function literal(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  if (NUMBER.test(value) && Number.isFinite(Number(value))) return Number(value);
  throw Error("nonliteral");
}

function safeSvgAttribute(key, value) {
  const LENGTH = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:px|pt|rem|em|%)?$/;
  const NUMBERS = /^[\d\s.,+\-eE%]+$/;
  const PAINT = /^(?:none|currentColor|transparent|#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,24})$/;
  if (typeof value !== "string" && typeof value !== "number") return false;
  const s = String(value);
  if (s.length > (key === "d" || key === "points" ? 8192 : 256)) return false;
  if (key === "fill" || key === "stroke") return PAINT.test(s);
  if (key === "d") return /^[MmZzLlHhVvCcSsQqTtAa0-9\s.,+\-eE]+$/.test(s);
  if (key === "transform") return /^(?:(?:translate|rotate|scale|matrix|skewX|skewY)\([\d\s.,+\-eE]+\)\s*)+$/.test(s);
  if (key === "strokeLinecap") return ["butt", "round", "square"].includes(s);
  if (key === "strokeLinejoin") return ["miter", "round", "bevel"].includes(s);
  if (key === "textAnchor") return ["start", "middle", "end"].includes(s);
  if (key === "fontWeight") return /^(?:normal|bold|[1-9]00)$/.test(s);
  if (key === "preserveAspectRatio") return /^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?: (?:meet|slice))?)$/.test(s);
  if (["width", "height", "fontSize"].includes(key)) return LENGTH.test(s);
  return NUMBERS.test(s);
}

function parseAt(source, start, budget, dynamic = null) {
  let i = start;
  function space() { while (i < source.length && /\s/.test(source[i])) i++; }
  function name() {
    const match = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(source.slice(i, i + 80));
    if (!match) throw Error("name");
    i += match[0].length;
    return match[0];
  }
  function value(key, names) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const end = source.indexOf(ch, i + 1);
      if (end < 0 || end - i > 8193) throw Error("quote");
      const result = source.slice(i + 1, end);
      i = end + 1;
      return result;
    }
    if (ch === "{") {
      if (dynamic) {
        const end = dynamic.expr.brace(source, i);
        const body = source.slice(i+1,end).trim();
        i=end+1;
        if (key === "onChange") {
          if (!Object.hasOwn(dynamic.setters,body)) throw Error("setter");
          return { setter: dynamic.setters[body] };
        }
        return { expr: dynamic.expr.parse(body,names) };
      }
      const end = source.indexOf("}", i + 1);
      if (end < 0 || end - i > 80) throw Error("expression");
      const result = literal(source.slice(i + 1, end).trim());
      i = end + 1;
      return result;
    }
    const match = /^[a-zA-Z0-9_#%.-]+/.exec(source.slice(i, i + 256));
    if (!match) throw Error("value");
    i += match[0].length;
    return match[0];
  }
  function element(depth, inSvg, names = dynamic?.names) {
    if (++budget.count > MAX_NODES || depth > MAX_DEPTH || source[i++] !== "<") throw Error("limit");
    const tag = name(), svg = inSvg || tag === "svg";
    const control = dynamic && !svg && ["slider","checkbox"].includes(tag);
    if (!(svg ? SHAPES : LAYOUT).has(tag) && !control) throw Error("unsupported");
    const props = Object.create(null);
    space();
    while (source[i] !== ">" && !source.startsWith("/>", i)) {
      const key = name();
      const allowed = control ? (tag==="slider" ? ["min","max","step","value","onChange"] : ["checked","onChange","label"]).includes(key) : (svg ? SVG_ATTRS : COMMON).has(key);
      if (!allowed || Object.hasOwn(props, key)) throw Error("attribute");
      space();
      let v = true;
      if (source[i] === "=") { i++; space(); v = value(key,names); }
      if (svg && !(dynamic && v?.expr) && !safeSvgAttribute(key, v)) throw Error("svg");
      if (!svg && typeof v === "string" && v.length > 256) throw Error("attribute limit");
      props[key] = v;
      space();
    }
    if (source.startsWith("/>", i)) { i += 2; return { tag, props, children: [] }; }
    if (source[i++] !== ">") throw Error("tag");
    return { tag, props, children: childrenOf(tag,depth,svg,names) };
  }
  function childrenOf(tag,depth,svg,names,each=false) {
    if (depth>MAX_DEPTH) throw Error("depth");
    const children=[];
    while (i<source.length) {
      if (each && source.startsWith("{/each}",i)) { i+=7; return children; }
      if (!each && source.startsWith("</", i)) {
        i+=2; if (name()!==tag) throw Error("closing");
        space(); if(source[i++]!==">") throw Error("closing");
        return children;
      }
      if (dynamic && source.startsWith("{#each ",i)) {
        const end=dynamic.expr.brace(source,i);
        const match=/^#each\s+([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*$/.exec(source.slice(i+1,end));
        if(!match || !dynamic.arrays.has(match[1]) || !dynamic.expr.validName(match[2]) ||
          (match[3] && !dynamic.expr.validName(match[3])) || match[2]===match[3] ||
          names.has(match[2]) || (match[3] && names.has(match[3]))) throw Error("each");
        i=end+1;
        const scope=new Set(names); scope.add(match[2]); if(match[3]) scope.add(match[3]);
        if (++budget.count>MAX_NODES) throw Error("limit");
        children.push({ loop:match[1], item:match[2], index:match[3]??null, children:childrenOf(tag,depth+1,svg,scope,true) });
        continue;
      }
      if (source[i]==="<") { children.push(element(depth+1,svg,names)); continue; }
      if (dynamic && source[i]==="{") {
        const end=dynamic.expr.brace(source,i);
        if(svg && tag!=="text") throw Error("svg text");
        if (++budget.count>MAX_NODES) throw Error("limit");
        children.push({ expr:dynamic.expr.parse(source.slice(i+1,end),names) });
        i=end+1; continue;
      }
      let end=source.indexOf("<",i);
      if(end<0)end=source.length;
      if(dynamic){const brace=source.indexOf("{",i);if(brace>=0)end=Math.min(end,brace);}
      const text=source.slice(i,end);
      if(/[{}]/.test(text))throw Error("expression");
      // Сохраняем пробелы вокруг выражений внутри строк, но не пустые
      // строки между элементами раскладки.
      if(text.trim() || dynamic && tag==="text" && svg) {
        if(svg && tag!=="text")throw Error("svg text");
        children.push(text);
      }
      i=end;
    }
    throw Error("unterminated");
  }
  const node = element(0, false, dynamic?.names);
  return { node, end: i };
}

function staticVisuals(parts) {
  if (!Array.isArray(parts)) return [];
  let total = 0;
  const strings = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    total += part.length + 1;
    if (total > MAX_SOURCE) return [];
    strings.push(part);
  }
  const source = strings.join("\n");
  // Не извлекаем разметку из примеров кода или ответов с управляющими
  // конструкциями: без интерпретатора нельзя определить фактическую ветвь.
  if (/\{(?:@|#|:|\/)/.test(source)) return [];
  const blocks = [];
  let fence = null, position = 0;
  const budget = { count: 0 };
  for (const line of source.split("\n")) {
    const start = position;
    position += line.length + 1;
    const mark = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    if (fence || start < (blocks.at(-1)?.end ?? 0)) continue;
    const match = /^ {0,3}<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(line);
    if (!match || !ROOTS.has(match[1])) continue;
    try {
      const block = parseAt(source, start + match[0].indexOf("<"), budget);
      blocks.push(block);
      if (blocks.length >= MAX_BLOCKS) break;
    } catch {
      // Не выдергиваем вложенные части из неподдержанного блока.
      return [];
    }
  }
  return blocks.map(block => block.node);
}

module.exports = { staticVisuals, safeSvgAttribute, parseAt };
