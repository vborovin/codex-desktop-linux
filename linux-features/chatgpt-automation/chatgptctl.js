#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const {randomUUID,createHash} = require("node:crypto");
const {VERSION,MAX_REQUEST,MAX_RESPONSE,BridgeError,errorCode,parseRequest} = require("./protocol.js");

const INSTANCE = /^cg-auto-[A-Za-z0-9]{6}$/;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
class CliError extends Error {
  constructor(code,exit=2){super(code);this.code=code;this.exit=exit;}
}
const fail=(code,exit)=>{throw new CliError(code,exit);};
const exact=(v,keys)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function privateStat(st,mode,type){
  return st.uid===process.getuid()&&(st.mode&0o777)===mode&&st[type]();
}
function directory(dir){
  if(typeof dir!=="string"||!path.isAbsolute(dir)||process.platform!=="linux"||
      !privateStat(fs.lstatSync(dir),0o700,"isDirectory")||fs.realpathSync(dir)!==dir)
    fail("UNSAFE_RUNTIME_DIR",3);
}
function endpoint(root,name){
  if(!INSTANCE.test(name))fail("INVALID_INSTANCE");
  const dir=path.join(root,name);directory(dir);
  const socketPath=path.join(dir,"bridge.sock"),tokenPath=path.join(dir,"token");
  if(Buffer.byteLength(socketPath)>107||!privateStat(fs.lstatSync(socketPath),0o600,"isSocket")||
      !privateStat(fs.lstatSync(tokenPath),0o600,"isFile"))fail("UNSAFE_INSTANCE",3);
  return {name,socketPath,tokenPath};
}
function discover(root=process.env.XDG_RUNTIME_DIR){
  try{
    directory(root);
    const names=[];
    for(const name of fs.readdirSync(root)){
      if(!INSTANCE.test(name))continue;
      try{endpoint(root,name);names.push(name);}catch{}
      if(names.length>256)fail("TOO_MANY_INSTANCES",3);
    }
    return names.sort();
  }catch(e){if(e instanceof CliError)throw e;fail("BRIDGE_UNAVAILABLE",3);}
}
function select(root,name){
  if(name===undefined){const names=discover(root);if(!names.length)fail("BRIDGE_UNAVAILABLE",3);
    if(names.length!==1)fail("AMBIGUOUS_INSTANCE",3);name=names[0];}
  try{directory(root);return endpoint(root,name);}catch(e){if(e instanceof CliError)throw e;fail("BRIDGE_UNAVAILABLE",3);}
}
function readToken(file){
  let fd;
  try{
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);
    if(!privateStat(st,0o600,"isFile")||st.size!==65)fail("UNSAFE_TOKEN",3);
    const buf=Buffer.alloc(66);let size=0;
    while(size<buf.length){const n=fs.readSync(fd,buf,size,buf.length-size,null);if(!n)break;size+=n;}
    const text=buf.subarray(0,size).toString("latin1");
    if(!/^[a-f0-9]{64}\n$/.test(text))fail("UNSAFE_TOKEN",3);
    return text.slice(0,64);
  }catch(e){if(e instanceof CliError)throw e;fail("UNSAFE_TOKEN",3);}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}
function decodeResponse(bytes,id){
  let r;
  try{
    if(bytes.length>MAX_RESPONSE||bytes.at(-1)!==10||bytes.indexOf(10)!==bytes.length-1)throw Error();
    r=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    if(r?.v!==VERSION||typeof r.ok!=="boolean")throw Error();
    if(r.ok){if(!exact(r,["v","id","ok","result"])||r.id!==id||!r.result||typeof r.result!=="object"||Array.isArray(r.result))throw Error();return r.result;}
    if(!exact(r,["v","id","ok","error"])||!(r.id===id||r.id===null)||!exact(r.error,["code"])||
        typeof r.error.code!=="string"||errorCode(new BridgeError(r.error.code))!==r.error.code)throw Error();
  }catch{fail("INVALID_RESPONSE",4);}
  fail(r.error.code,r.error.code==="TIMEOUT"?6:5);
}
async function call({root=process.env.XDG_RUNTIME_DIR,instance,method,params,timeout=15000,expectedTokenHash}){
  const ep=select(root,instance),token=readToken(ep.tokenPath),id=randomUUID();
  if(expectedTokenHash!==undefined&&createHash("sha256").update(token).digest("hex")!==expectedTokenHash)fail("INSTANCE_CHANGED",3);
  if(!Number.isInteger(timeout)||timeout<50||timeout>65000)fail("INVALID_TIMEOUT");
  const bytes=Buffer.from(JSON.stringify({v:VERSION,id,token,method,params}));
  if(bytes.length>MAX_REQUEST)fail("INVALID_REQUEST");
  try{parseRequest(bytes,token);}catch{fail("INVALID_REQUEST");}
  return new Promise((resolve,reject)=>{
    let buffer=Buffer.alloc(0),settled=false,sent=false;
    const socket=net.createConnection(ep.socketPath);
    const timer=setTimeout(()=>finish(new CliError("TIMEOUT",sent?6:3)),timeout);
    function finish(error,value){if(settled)return;settled=true;clearTimeout(timer);socket.destroy();error?reject(error):resolve(value);}
    socket.on("connect",()=>{sent=true;socket.end(Buffer.concat([bytes,Buffer.from("\n")]));});
    socket.on("data",chunk=>{if(buffer.length+chunk.length>MAX_RESPONSE){finish(new CliError("INVALID_RESPONSE",4));return;}buffer=Buffer.concat([buffer,chunk]);});
    socket.on("end",()=>{try{finish(null,decodeResponse(buffer,id));}catch(e){finish(e);}});
    socket.on("error",()=>finish(new CliError(sent?"OUTCOME_UNKNOWN":"BRIDGE_UNAVAILABLE",sent?6:3)));
    socket.on("close",()=>{if(!settled)finish(new CliError(sent?"OUTCOME_UNKNOWN":"BRIDGE_UNAVAILABLE",sent?6:3));});
  });
}
// Привязка на весь lifetime внешнего клиента. Смена токена или экземпляра требует переподключения.
function bindClient({root=process.env.XDG_RUNTIME_DIR,instance,timeout=15000}={}){
  const ep=select(root,instance),expectedTokenHash=createHash("sha256").update(readToken(ep.tokenPath)).digest("hex");
  return (method,params)=>call({root,instance:ep.name,expectedTokenHash,timeout,method,params});
}
const HELP=`chatgptctl [--json] [--instance NAME] [--timeout MS] COMMAND
  instances | status | capabilities | focus
  automation status
  chat open ID | chat draft ID (текст через stdin)
  jobs submit KEY focus | jobs submit KEY open ID
  jobs status ID | jobs result ID | jobs cancel ID
  jobs list [OFFSET [LIMIT]] | jobs history [OFFSET [LIMIT]] | jobs events [AFTER [LIMIT]]
  workflow status | workflow list | workflow runs [OFFSET [LIMIT]] | workflow history [OFFSET [LIMIT]]
  workflow import [EXPECTED_DIGEST] (JSON через stdin)
  workflow export ID | workflow remove ID EXPECTED_DIGEST
  workflow enable ID | workflow disable ID
  workflow start ID REQUEST_ID | workflow run-status RUN_ID | workflow stop RUN_ID
  workflow approve RUN_ID STEP_ID | workflow reject RUN_ID STEP_ID
  help
`;
function parseArgs(argv){
  const a=[...argv],opts={json:false};const seen=new Set();
  const integer=(s,max)=>{if(!/^\d+$/.test(s??"")||!Number.isSafeInteger(Number(s))||Number(s)>max)fail("INVALID_ARGUMENT");return Number(s);};
  while(a[0]?.startsWith("--")){
    const opt=a.shift();if(seen.has(opt))fail("INVALID_ARGUMENT");seen.add(opt);
    if(opt==="--json")opts.json=true;
    else if(opt==="--instance"){opts.instance=a.shift();if(!INSTANCE.test(opts.instance??""))fail("INVALID_INSTANCE");}
    else if(opt==="--timeout"){opts.timeout=integer(a.shift(),65000);if(opts.timeout<50)fail("INVALID_TIMEOUT");}
    else fail("INVALID_ARGUMENT");
  }
  const [group,sub,...rest]=a, valid=v=>{if(!KEY.test(v??""))fail("INVALID_ARGUMENT");return v;};
  const cmd=(method,params={})=>({...opts,method,params});
  if(a.length===1){const methods={status:"bridge.status",capabilities:"bridge.capabilities",focus:"app.focus"};
    if(Object.hasOwn(methods,group))return cmd(methods[group]);
    if(group==="instances"||group==="help")return {...opts,local:group};}
  if(group==="automation"&&sub==="status"&&!rest.length)return cmd("automation.status");
  if(group==="chat"&&rest.length===1){if(sub==="open")return cmd("chat.open",{conversationId:valid(rest[0])});
    if(sub==="draft")return {...cmd("chat.draft",{conversationId:valid(rest[0])}),stdin:true};}
  if(group==="jobs"){
    if(["status","result","cancel"].includes(sub)&&rest.length===1)return cmd("job."+sub,{id:valid(rest[0])});
    if(sub==="submit"){
      if(rest.length===2&&rest[1]==="focus")return cmd("job.submit",{idempotencyKey:valid(rest[0]),method:"app.focus",params:{}});
      if(rest.length===3&&rest[1]==="open")return cmd("job.submit",{idempotencyKey:valid(rest[0]),method:"chat.open",params:{conversationId:valid(rest[2])}});}
    if(["list","history","events"].includes(sub)&&rest.length<=2){const max=sub==="events"?100:50;
      const limit=integer(rest[1]??String(max),max);if(!limit)fail("INVALID_ARGUMENT");
      return cmd("job."+sub,{[sub==="events"?"after":"offset"]:integer(rest[0]??"0",Number.MAX_SAFE_INTEGER),limit});}
  }
  if(group==="workflow"){
    const digest=s=>{if(typeof s!=="string"||!/^[0-9a-f]{64}$/.test(s))fail("INVALID_ARGUMENT");return s;};
    if(["status","list"].includes(sub)&&!rest.length)return cmd("workflow."+sub);
    if(["runs","history"].includes(sub)&&rest.length<=2){
      const limit=integer(rest[1]??"32",32);if(!limit)fail("INVALID_ARGUMENT");
      return cmd("workflow."+sub,{offset:integer(rest[0]??"0",Number.MAX_SAFE_INTEGER),limit});
    }
    if(sub==="import"&&rest.length<=1)return {...cmd("workflow.import",{expectedDigest:rest.length?digest(rest[0]):null}),stdin:"workflow"};
    if(sub==="export"&&rest.length===1)return {...cmd("workflow.export",{id:valid(rest[0]),offset:0,limit:4096}),exportWorkflow:true};
    if(sub==="remove"&&rest.length===2)return cmd("workflow.remove",{id:valid(rest[0]),expectedDigest:digest(rest[1])});
    if(["enable","disable"].includes(sub)&&rest.length===1)return cmd("workflow.enable",{id:valid(rest[0]),enabled:sub==="enable"});
    if(sub==="start"&&rest.length===2)return cmd("workflow.start",{id:valid(rest[0]),requestId:valid(rest[1])});
    if(["run-status","stop"].includes(sub)&&rest.length===1)return cmd(sub==="stop"?"workflow.stop":"workflow.run.status",{id:valid(rest[0])});
    if(["approve","reject"].includes(sub)&&rest.length===2&&rest[1].length<=64)return cmd("workflow.approve",{id:valid(rest[0]),stepId:valid(rest[1]),decision:sub==="approve"});
  }
  fail("INVALID_ARGUMENT");
}
async function workflowText(input){
  let bytes=Buffer.alloc(0);
  for await(const chunk of input){const b=Buffer.from(chunk);if(bytes.length+b.length>12000)fail("WORKFLOW_TOO_LARGE");bytes=Buffer.concat([bytes,b]);}
  let text;try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{fail("INVALID_WORKFLOW");}
  if(!text.trim())fail("INVALID_WORKFLOW");
  if(Buffer.byteLength(JSON.stringify(text))>12000)fail("WORKFLOW_TOO_LARGE");
  return text;
}
async function exportWorkflow(args,root){
  const instance=select(root,args.instance).name;
  let offset=0,digest=null,text="";
  for(let page=0;page<17;page++){
    const r=await call({...args,root,instance,params:{...args.params,offset}});
    if(r.id!==args.params.id||r.offset!==offset||typeof r.digest!=="string"||!/^[0-9a-f]{64}$/.test(r.digest)||
        (digest!==null&&digest!==r.digest)||typeof r.text!=="string")fail("INVALID_RESPONSE",4);
    digest=r.digest;const length=Array.from(r.text).length;
    if(length>4096||offset+length>65536)fail("INVALID_RESPONSE",4);
    text+=r.text;
    if(r.nextOffset===null){
      if(createHash("sha256").update(text).digest("hex")!==digest)fail("INVALID_RESPONSE",4);
      try{return JSON.parse(text);}catch{fail("INVALID_RESPONSE",4);}
    }
    if(length===0||r.nextOffset!==offset+length)fail("INVALID_RESPONSE",4);
    offset=r.nextOffset;
  }
  fail("INVALID_RESPONSE",4);
}
async function draftText(input){
  let bytes=Buffer.alloc(0);
  for await(const chunk of input){const b=Buffer.from(chunk);if(bytes.length+b.length>8192)fail("DRAFT_TOO_LARGE");bytes=Buffer.concat([bytes,b]);}
  let text;try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{fail("INVALID_DRAFT");}
  if(!text.trim())fail("INVALID_DRAFT");return text;
}
async function main(argv,{input=process.stdin,out=process.stdout,err=process.stderr,root=process.env.XDG_RUNTIME_DIR}={}){
  const json=argv.includes("--json");
  try{
    const args=parseArgs(argv);
    if(args.local==="help"){out.write(json?JSON.stringify({help:HELP})+"\n":HELP);return 0;}
    if(args.stdin)args.params.text=await (args.stdin==="workflow"?workflowText(input):draftText(input));
    const result=args.local==="instances"?{instances:discover(root)}:args.exportWorkflow?await exportWorkflow(args,root):await call({...args,root});
    out.write(JSON.stringify(result,null,json?0:2)+"\n");return 0;
  }catch(e){const error=e instanceof CliError?e:new CliError("CLIENT_ERROR",4);
    err.write(json?JSON.stringify({error:{code:error.code}})+"\n":error.code+"\n");return error.exit;}
}
if(require.main===module)main(process.argv.slice(2)).then(code=>{process.exitCode=code;});
module.exports={discover,select,call,bindClient,parseArgs,main};
