#!/usr/bin/env node
"use strict";
const {bindClient}=require("./chatgptctl.js");
const {selectTools,describe,argumentsFor}=require("./mcp-tools.js");
const {BridgeError,errorCode}=require("./protocol.js");
const VERSIONS=Object.freeze(["2025-11-25","2025-06-18","2025-03-26","2024-11-05"]);
const MAX_FRAME=65536,MAX_OUTPUT=512*1024;
const groupsAllowed=new Set(["read","jobs","run","manage"]);
const clientCodes=new Set(["BRIDGE_UNAVAILABLE","AMBIGUOUS_INSTANCE","INVALID_INSTANCE","UNSAFE_RUNTIME_DIR",
  "UNSAFE_INSTANCE","UNSAFE_TOKEN","INSTANCE_CHANGED","INVALID_RESPONSE","OUTCOME_UNKNOWN","TIMEOUT","INVALID_REQUEST"]);
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,ks)=>record(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const fields=(v,required,optional=[])=>record(v)&&required.every(k=>Object.hasOwn(v,k))&&
  Object.keys(v).every(k=>required.includes(k)||optional.includes(k));
const validId=v=>typeof v==="string"&&v.length<=128||Number.isSafeInteger(v);
const response=(id,result)=>({jsonrpc:"2.0",id,result});
const rpcError=(id,code,message)=>({jsonrpc:"2.0",id,error:{code,message}});
const toolError=code=>({content:[{type:"text",text:JSON.stringify({error:{code}})}],isError:true});
const safeError=e=>clientCodes.has(e?.code)?e.code:errorCode(new BridgeError(e?.code));
function createMcpSession({invoke,groups=["read"]}={}){
  if(typeof invoke!=="function"||!Array.isArray(groups)||!groups.length||groups.some(g=>!groupsAllowed.has(g))||
      new Set(groups).size!==groups.length)throw Error("INVALID_MCP_CONFIG");
  const policy=[...groups];let phase="new",busy=false,tools=null;
  // Возможности фиксируются на время сеанса. Повторная проверка перед каждым вызовом
  // не дает старому каталогу обойти отзыв разрешений на стороне сервиса.
  async function discover(){
    const r=await invoke("bridge.capabilities",{});
    if(!record(r)||r.protocol!==1||!Array.isArray(r.methods)||r.methods.length>128||
        r.methods.some(m=>typeof m!=="string"||m.length>64))throw new BridgeError("UNAVAILABLE");
    // Старый ответ без списка поддержанных команд не подтверждает ни один вид задания.
    const jobs=r.jobMethods??[];
    if(!Array.isArray(jobs)||jobs.some(m=>!["app.focus","chat.open"].includes(m))||new Set(jobs).size!==jobs.length)
      throw new BridgeError("UNAVAILABLE");
    return selectTools(policy,r.methods,jobs);
  }
  async function handle(msg){
    const id=validId(msg?.id)?msg.id:null;
    if(!fields(msg,["jsonrpc","method"],["id","params"])||msg.jsonrpc!=="2.0"||typeof msg.method!=="string"||
        (Object.hasOwn(msg,"id")&&!validId(msg.id)))return rpcError(id,-32600,"Invalid Request");
    const notification=!Object.hasOwn(msg,"id");
    const p=Object.hasOwn(msg,"params")?msg.params:{};
    if(notification){
      if(msg.method==="notifications/initialized"&&phase==="initializing"&&fields(p,[],["_meta"]))phase="ready";
      // Нет фоновых операций MCP. Уведомления не инициируют команды и не отменяют уже совершенные эффекты.
      return null;
    }
    if(!record(p))return rpcError(id,-32602,"Invalid params");
    if(busy)return rpcError(id,-32000,"Busy");
    if(msg.method==="ping")return fields(p,[],["_meta"])?response(id,{}):rpcError(id,-32602,"Invalid params");
    if(msg.method==="initialize"){
      if(phase!=="new")return rpcError(id,-32600,"Already initialized");
      if(!fields(p,["protocolVersion","capabilities","clientInfo"],["_meta"])||
        typeof p.protocolVersion!=="string"||!record(p.capabilities)||!record(p.clientInfo)||
        typeof p.clientInfo.name!=="string"||typeof p.clientInfo.version!=="string")return rpcError(id,-32602,"Invalid params");
      phase="initializing";
      return response(id,{protocolVersion:VERSIONS.includes(p.protocolVersion)?p.protocolVersion:VERSIONS[0],
        capabilities:{tools:{listChanged:false}},serverInfo:{name:"chatgpt-community-automation",version:"0.1.0"}});
    }
    if(phase!=="ready")return rpcError(id,-32000,"Not initialized");
    if(msg.method==="tools/list"){
      if(!fields(p,[],["cursor","_meta"])||Object.hasOwn(p,"cursor"))return rpcError(id,-32602,"Invalid params");
      busy=true;
      try{
        const current=await discover();
        if(tools===null)tools=current;
        const names=new Set(current.map(t=>t.name));
        return response(id,{tools:tools.filter(t=>names.has(t.name)).map(describe)});
      }catch(e){return rpcError(id,-32000,safeError(e));}
      finally{busy=false;}
    }
    if(msg.method==="tools/call"){
      if(!fields(p,["name"],["arguments","_meta"])||typeof p.name!=="string"||
          (Object.hasOwn(p,"arguments")&&!record(p.arguments)))return rpcError(id,-32602,"Invalid params");
      busy=true;
      try{
        const current=await discover();
        if(tools===null)tools=current;
        const t=tools.find(t=>t.name===p.name);
        if(!t||!current.some(c=>c.name===p.name))return rpcError(id,-32602,"Unknown tool");
        const args=argumentsFor(t,p.arguments??{});
        if(args===null)return response(id,toolError("INVALID_PARAMS"));
        // Одна передача. Таймаут и потеря ответа никогда не ведут к автоматическому повтору.
        const result=await invoke(t.method,args);
        if(!record(result))return response(id,toolError("INVALID_RESPONSE"));
        const text=JSON.stringify(result);
        if(Buffer.byteLength(text)>65536)return response(id,toolError("RESULT_TOO_LARGE"));
        return response(id,{content:[{type:"text",text}],isError:false});
      }catch(e){return response(id,toolError(safeError(e)));}
      finally{busy=false;}
    }
    return rpcError(id,-32601,"Method not found");
  }
  return Object.freeze({handle});
}
// Строго построчный stdio. Не накапливаем очередь запросов и не пишем диагностику в stdout.
async function serveStdio({input,output,session}){
  let pending=Buffer.alloc(0);
  async function send(value){
    if(value===null)return;
    const line=JSON.stringify(value)+"\n";
    if(Buffer.byteLength(line)>MAX_OUTPUT)throw Error("MCP_OUTPUT_TOO_LARGE");
    await new Promise((resolve,reject)=>output.write(line,e=>e?reject(e):resolve()));
  }
  async function frame(bytes){
    let msg;try{msg=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}
    catch{await send(rpcError(null,-32700,"Parse error"));return;}
    await send(await session.handle(msg));
  }
  for await(const raw of input){
    const chunk=Buffer.from(raw);let start=0;
    for(let i=0;i<chunk.length;i++)if(chunk[i]===10){
      if(pending.length+i-start>MAX_FRAME)throw Error("MCP_FRAME_TOO_LARGE");
      await frame(Buffer.concat([pending,chunk.subarray(start,i)]));pending=Buffer.alloc(0);start=i+1;
    }
    if(pending.length+chunk.length-start>MAX_FRAME)throw Error("MCP_FRAME_TOO_LARGE");
    if(start<chunk.length)pending=Buffer.concat([pending,chunk.subarray(start)]);
  }
  if(pending.length)throw Error("MCP_TRUNCATED_FRAME");
}
function parseArgs(argv){
  const groups=["read"],seen=new Set();let instance,timeout=15000;
  for(let i=0;i<argv.length;i++){
    const a=argv[i];if(seen.has(a))throw Error("INVALID_MCP_CONFIG");seen.add(a);
    if(a==="--instance"){instance=argv[++i];if(!/^cg-auto-[A-Za-z0-9]{6}$/.test(instance??""))throw Error("INVALID_MCP_CONFIG");}
    else if(a==="--timeout"){const v=argv[++i];if(!/^\d+$/.test(v??"")||!Number.isSafeInteger(Number(v))||Number(v)<50||Number(v)>65000)throw Error("INVALID_MCP_CONFIG");timeout=Number(v);}
    else if(a==="--allow-jobs")groups.push("jobs");
    else if(a==="--allow-run")groups.push("run");
    else if(a==="--allow-manage")groups.push("manage");
    else throw Error("INVALID_MCP_CONFIG");
  }
  return {groups,instance,timeout};
}
async function main(argv,{input=process.stdin,output=process.stdout,err=process.stderr,root=process.env.XDG_RUNTIME_DIR}={}){
  try{
    const options=parseArgs(argv),invoke=bindClient({...options,root});
    await serveStdio({input,output,session:createMcpSession({invoke,groups:options.groups})});return 0;
  }catch(e){
    const code=["INVALID_MCP_CONFIG","MCP_FRAME_TOO_LARGE","MCP_TRUNCATED_FRAME","MCP_OUTPUT_TOO_LARGE"].includes(e?.message)?e.message:safeError(e);
    err.write(code+"\n");return 1;
  }
}
if(require.main===module)main(process.argv.slice(2)).then(code=>{process.exitCode=code;});
module.exports={createMcpSession,serveStdio,parseArgs,main,VERSIONS,MAX_FRAME};
