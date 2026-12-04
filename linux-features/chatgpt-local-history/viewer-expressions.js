"use strict";

// Одна и та же ограниченная грамматика для компиляции в worker и вычисления
// в изолированном окне. Архивные строки никогда не передаются JS-движку как код.
function localExpressions() {
  const ID = /^[A-Za-z_$][A-Za-z0-9_$]*/;
  const MAX = 4096;
  const forbidden = new Set(["__proto__", "prototype", "constructor", "Math", "Array", "DIL", "undefined", "null", "true", "false"]);
  const math = Object.freeze({ floor: Math.floor, ceil: Math.ceil, round: Math.round, abs: Math.abs, min: Math.min, max: Math.max, trunc: Math.trunc });
  const precedence = { "||":1, "&&":2, "===":3, "!==":3, "<":4, ">":4, "<=":4, ">=":4, "+":5, "-":5, "*":6, "/":6, "%":6 };
  const fail = () => { throw Error("LOCAL_EXPRESSION"); };
  const validName = s => typeof s === "string" && s.length <= 48 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) && !forbidden.has(s);
  function checked(v) {
    if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e15 ||
        typeof v === "boolean" || typeof v === "string" && v.length <= 8192) return v;
    fail();
  }
  // Находит закрывающую фигурную скобку, учитывая строки и шаблоны.
  // Вложенные фигурные скобки и шаблоны ограничены по глубине и длине.
  function brace(source, start, depth = 0) {
    if (source[start] !== "{" || depth > 16) fail();
    const limit = Math.min(source.length, start + MAX);
    let i = start + 1;
    while (i < limit) {
      const c = source[i++];
      if (c === "}") return i - 1;
      if (c === "{") { i = brace(source, i - 1, depth + 1) + 1; continue; }
      if (c === '"' || c === "'" || c === "\x60") {
        let closed = false;
        while (i < limit) {
          const t = source[i++];
          if (t === "\\") { i++; continue; }
          if (t === c) { closed = true; break; }
          if (c === "\x60" && t === "$" && source[i] === "{") i = brace(source, i, depth + 1) + 1;
        }
        if (!closed) fail();
      }
    }
    fail();
  }
  function parse(source, names = new Set(), depth = 0) {
    if (typeof source !== "string" || source.length > MAX || depth > 8) fail();
    let i = 0, count = 0;
    function space() { while (/\s/.test(source[i] || "") && i < source.length) i++; }
    function consume(s) { space(); if (!source.startsWith(s, i)) return false; i += s.length; return true; }
    function need(s) { if (!consume(s)) fail(); }
    function name() { space(); const m = ID.exec(source.slice(i)); if (!m) fail(); i += m[0].length; return m[0]; }
    function node(...args) { if (++count > 160) fail(); return args; }
    function primary(level) {
      if (level > 24) fail();
      space();
      const c = source[i];
      if (consume("(")) { const v = expr(0, level+1); need(")"); return v; }
      if (c === "!" || c === "-" || c === "+") { i++; return node("un", c, primary(level+1)); }
      if (c === '"' || c === "'") {
        i++; const end = source.indexOf(c, i);
        if (end < 0 || source.slice(i,end).includes("\\")) fail();
        const value = source.slice(i,end); i = end+1;
        return node("lit", checked(value));
      }
      if (c === "\x60") {
        i++; let start = i; const pieces = [];
        while (i < source.length) {
          if (source[i] === "\\") fail();
          if (source[i] === "\x60") { pieces.push(node("lit",source.slice(start,i))); i++; return node("template",pieces); }
          if (source.startsWith("\x24{",i)) {
            pieces.push(node("lit",source.slice(start,i)));
            const end = brace(source,i+1);
            pieces.push(parse(source.slice(i+2,end),names,depth+1));
            i = end+1; start=i;
          } else i++;
        }
        fail();
      }
      const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
      if (num) { i+=num[0].length; return node("lit",checked(Number(num[0]))); }
      const n = name();
      if (n === "true" || n === "false") return node("lit",n === "true");
      if (n === "Math") {
        need("."); const method=name(); if (!Object.hasOwn(math,method)) fail();
        need("("); const args=[expr(0,level+1)];
        while (consume(",")) { if (args.length >= 8) fail(); args.push(expr(0,level+1)); }
        need(")");
        if (!["min","max"].includes(method) && args.length!==1) fail();
        return node("math",method,args);
      }
      if (!validName(n) || !names.has(n)) fail();
      return node("var",n);
    }
    function expr(min,level) {
      if (level>24) fail();
      let left=primary(level+1);
      while (true) {
        space();
        const op=["===","!==","<=",">=","&&","||","+","-","*","/","%","<",">"].find(s=>source.startsWith(s,i));
        if (!op || precedence[op]<min) break;
        i+=op.length; left=node("bin",op,left,expr(precedence[op]+1,level+1));
      }
      if (min===0 && consume("?")) { const yes=expr(0,level+1); need(":"); left=node("if",left,yes,expr(0,level+1)); }
      return left;
    }
    const result=expr(0,0); space(); if (i!==source.length) fail(); return result;
  }
  function evaluate(ast, scope, budget, depth=0) {
    if (--budget.steps<0 || depth>48 || !Array.isArray(ast)) fail();
    const get=a=>evaluate(a,scope,budget,depth+1);
    const [kind,a,b,c]=ast;
    switch(kind) {
      case "lit": return checked(a);
      case "var": if (!validName(a) || !Object.hasOwn(scope,a)) fail(); return checked(scope[a]);
      case "un": {
        const v=get(b);
        if (a==="!") return !v;
        if (typeof v!=="number") fail();
        if (a==="+") return v;
        if (a==="-") return checked(-v);
        fail(); break;
      }
      case "if": return get(a)?get(b):get(c);
      case "template": {
        if (!Array.isArray(a) || a.length>160) fail();
        let s=""; for (const piece of a) s=checked(s+String(get(piece))); return s;
      }
      case "math": {
        if (!Object.hasOwn(math,a) || !Array.isArray(b) || b.length<1 || b.length>8) fail();
        const args=b.map(get); if (args.some(v=>typeof v!=="number")) fail();
        return checked(math[a](...args));
      }
      case "bin": {
        const x=get(b);
        if (a==="&&") return x?get(c):x;
        if (a==="||") return x?x:get(c);
        const y=get(c);
        if (a==="===") return x===y;
        if (a==="!==") return x!==y;
        if (a==="+" && (typeof x==="string" || typeof y==="string")) return checked(String(x)+String(y));
        if (typeof x!=="number" || typeof y!=="number") fail();
        switch(a) {
          case "+":return checked(x+y);
          case "-":return checked(x-y);
          case "*":return checked(x*y);
          case "/":return checked(x/y);
          case "%":return checked(x%y);
          case "<":return x<y;
          case ">":return x>y;
          case "<=":return x<=y;
          case ">=":return x>=y;
          default:fail();
        }
        break;
      }
      default:fail();
    }
  }
  return { parse, brace, evaluate, validName };
}

module.exports = { localExpressions };
