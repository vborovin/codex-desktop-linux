"use strict";
const http=require("node:http");
const {timingSafeEqual,randomBytes,randomUUID}=require("node:crypto");
const MAX_INPUT=128*1024,MAX_OUTPUT=2*1024*1024;
const NAME=/^[A-Za-z0-9._:/-]{1,128}$/;
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
class GatewayError extends Error{constructor(code,status){super(code);this.code=code;this.status=status;}}
const fail=(code,status=400)=>{throw new GatewayError(code,status);};
function registry(models){
  if(!Array.isArray(models)||!models.length||models.length>32)fail("invalid_config");
  const map=new Map();
  for(const m of models){
    if(!record(m)||typeof m.id!=="string"||typeof m.model!=="string"||!NAME.test(m.id)||!NAME.test(m.model)||map.has(m.id)||
       !["openai","llama.cpp"].includes(m.provider)||!Number.isInteger(m.maxTokens)||m.maxTokens<1||m.maxTokens>32768)fail("invalid_config");
    const apiKey=m.apiKey;
    if((m.provider==="openai"||apiKey!==undefined)&&(typeof apiKey!=="string"||!/^\S{1,512}$/.test(apiKey)))fail("invalid_config");
    if(m.provider==="llama.cpp"&&(!Number.isInteger(m.port)||m.port<1||m.port>65535))fail("invalid_config");
    map.set(m.id,Object.freeze({id:m.id,model:m.model,provider:m.provider,maxTokens:m.maxTokens,apiKey,
      url:m.provider==="openai"?"https://api.openai.com/v1/chat/completions":`http://127.0.0.1:${m.port}/v1/chat/completions`}));
  }
  return map;
}
function requestBody(value,models){
  if(!record(value)||Object.keys(value).some(k=>!["model","messages","stream","max_tokens","max_completion_tokens"].includes(k))||
      typeof value.model!=="string"||!Array.isArray(value.messages)||!value.messages.length||value.messages.length>128||
      (value.stream!==undefined&&typeof value.stream!=="boolean"))fail("invalid_request");
  const m=models.get(value.model);if(!m)fail("model_not_found",404);
  if((value.max_tokens!==undefined&&!Number.isInteger(value.max_tokens))||
     (value.max_completion_tokens!==undefined&&!Number.isInteger(value.max_completion_tokens))||
     (value.max_tokens!==undefined&&value.max_completion_tokens!==undefined))fail("invalid_request");
  const limit=value.max_completion_tokens??value.max_tokens??Math.min(1024,m.maxTokens);
  if(!Number.isInteger(limit)||limit<1||limit>m.maxTokens)fail("invalid_request");
  const messages=value.messages.map(v=>{
    if(!record(v)||Object.keys(v).length!==2||!["system","user","assistant"].includes(v.role)||typeof v.content!=="string")fail("invalid_request");
    return {role:v.role,content:v.content};
  });
  const body={model:m.model,messages,stream:value.stream===true,[m.provider==="openai"?"max_completion_tokens":"max_tokens"]:limit};
  if(m.provider==="openai")body.store=false;
  return {m,body};
}
async function boundedBody(stream,limit,upstream=false){
  const chunks=[];let size=0;
  for await(const part of stream){const b=Buffer.from(part);size+=b.length;if(size>limit)fail(upstream?"upstream_limit":"body_too_large",upstream?502:413);chunks.push(b);}
  try{return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));}catch{fail("invalid_utf8",upstream?502:400);}
}
function parse(text,status=400){try{return JSON.parse(text);}catch{fail("invalid_json",status);}}
function finishReason(v){if(v===null||["stop","length","content_filter"].includes(v))return v;fail("invalid_upstream",502);}
function choice(v){if(!Array.isArray(v?.choices)||v.choices.length!==1||v.choices[0]?.index!==0)fail("invalid_upstream",502);return v.choices[0];}
function usage(v){
  if(!record(v))return undefined;
  const keys=["prompt_tokens","completion_tokens","total_tokens"];
  if(!keys.every(k=>Number.isSafeInteger(v[k])&&v[k]>=0))return undefined;
  return Object.fromEntries(keys.map(k=>[k,v[k]]));
}
function project(value,meta,stream){
  const c=choice(value),reason=finishReason(c.finish_reason),data=stream?c.delta:c.message;
  if(!record(data)||data.tool_calls||data.function_call||(!stream&&data.role!=="assistant")||
     (stream&&data.role!==undefined&&data.role!=="assistant"))fail("invalid_upstream",502);
  if(data.content!==undefined&&data.content!==null&&typeof data.content!=="string")fail("invalid_upstream",502);
  const out=stream?{}:{role:"assistant",content:data.content??null};
  if(stream&&data.role!==undefined)out.role="assistant";
  if(stream&&typeof data.content==="string")out.content=data.content;
  if(typeof data.refusal==="string")out.refusal=data.refusal;
  // Не передаем служебные поля, reasoning_content, инструменты или заголовки провайдера.
  const result={...meta,object:stream?"chat.completion.chunk":"chat.completion",choices:[{index:0,[stream?"delta":"message"]:out,finish_reason:reason}]};
  if(!stream){if(reason===null)fail("invalid_upstream",502);const u=usage(value.usage);if(u)result.usage=u;}
  return result;
}
async function* sse(body){
  const decoder=new TextDecoder("utf-8",{fatal:true});let pending="",size=0,data=[];
  for await(const part of body){size+=part.byteLength;if(size>MAX_OUTPUT)fail("upstream_limit",502);
    pending+=decoder.decode(part,{stream:true});let i;
    while((i=pending.indexOf("\n"))>=0){let line=pending.slice(0,i);pending=pending.slice(i+1);if(line.endsWith("\r"))line=line.slice(0,-1);
      if(!line){if(data.length){yield data.join("\n");data=[];}continue;}
      if(line.startsWith("data:"))data.push(line.slice(5).replace(/^ /,""));
      else if(!line.startsWith(":"))fail("invalid_upstream",502);
    }
  }
  pending+=decoder.decode();if(pending||data.length)fail("incomplete_stream",502);
}
const write=(res,text)=>new Promise((resolve,reject)=>{
  if(res.destroyed){reject(new GatewayError("cancelled",499));return;}
  res.write(text,e=>e?reject(e):resolve());
});
function authorized(header,token){const expected="Bearer "+token;return typeof header==="string"&&Buffer.byteLength(header)===expected.length&&timingSafeEqual(Buffer.from(header),Buffer.from(expected));}
async function startGateway({enabled=false,models,port=0,timeoutMs=120000,maxConcurrent=1}={}){
  if(enabled!==true)fail("gateway_disabled",403);
  if(!Number.isInteger(port)||port<0||port>65535||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>300000||
      !Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>4)fail("invalid_config");
  const map=registry(models),token=randomBytes(32).toString("hex");let active=0,closing=false;
  const controllers=new Set(),sockets=new Set();
  const server=http.createServer({maxHeaderSize:8192,requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    let controller,timer,slot=false;
    const reply=(status,data)=>{if(res.destroyed)return;res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","Connection":"close"});res.end(JSON.stringify(data));};
    try{
      if(closing)fail("gateway_closed",503);
      if(req.headers.host!==`127.0.0.1:${server.address().port}`||req.headers.origin!==undefined||req.headers["sec-fetch-site"]!==undefined)fail("forbidden",403);
      if(!authorized(req.headers.authorization,token))fail("unauthorized",401);
      if(req.method==="GET"&&req.url==="/v1/models")return reply(200,{object:"list",data:[...map.values()].map(m=>({id:m.id,object:"model",created:0,owned_by:m.provider}))});
      if(req.method!=="POST"||req.url!=="/v1/chat/completions")fail("not_found",404);
      if(req.headers["content-type"]?.split(";")[0].trim()!=="application/json"||req.headers["content-encoding"]!==undefined)fail("invalid_request");
      if(Number(req.headers["content-length"])>MAX_INPUT)fail("body_too_large",413);
      if(active>=maxConcurrent)fail("busy",429);
      active++;slot=true;controller=new AbortController();controllers.add(controller);
      const abort=()=>controller.abort();res.once("close",abort);req.once("aborted",abort);
      timer=setTimeout(()=>{abort();if(!req.complete||res.headersSent)res.destroy();},timeoutMs);
      const {m,body}=requestBody(parse(await boundedBody(req,MAX_INPUT)),map);
      const headers={"Content-Type":"application/json","Accept":body.stream?"text/event-stream":"application/json"};
      if(m.apiKey)headers.Authorization="Bearer "+m.apiKey;
      const upstream=await fetch(m.url,{method:"POST",headers,body:JSON.stringify(body),redirect:"error",signal:controller.signal});
      if(!upstream.ok){await upstream.body?.cancel();fail(upstream.status===429?"rate_limited":"upstream_error",upstream.status===429?429:502);}
      if(!upstream.body)fail("invalid_upstream",502);
      const meta={id:"chatcmpl-"+randomUUID(),created:Math.floor(Date.now()/1000),model:m.id};
      const type=upstream.headers.get("content-type")?.split(";")[0].trim();
      if(!body.stream){if(type!=="application/json")fail("invalid_upstream",502);return reply(200,project(parse(await boundedBody(upstream.body,MAX_OUTPUT,true),502),meta,false));}
      if(type!=="text/event-stream")fail("invalid_upstream",502);
      let done=false,finished=false;
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","Connection":"close"});
      for await(const item of sse(upstream.body)){
        if(item==="[DONE]"){if(!finished)fail("incomplete_stream",502);done=true;break;}
        if(finished)fail("invalid_upstream",502);
        const chunk=project(parse(item,502),meta,true);finished=chunk.choices[0].finish_reason!==null;
        await write(res,"data: "+JSON.stringify(chunk)+"\n\n");
      }
      if(!done)fail("incomplete_stream",502);res.end("data: [DONE]\n\n");
    }catch(error){if(res.destroyed)return;if(res.headersSent){res.end("data: "+JSON.stringify({error:{message:"stream_interrupted",type:"gateway_error",code:"stream_interrupted"}})+"\n\n");return;}
      const e=controller?.signal.aborted?new GatewayError("timeout_or_cancelled",504):error instanceof GatewayError?error:new GatewayError("upstream_error",502);
      reply(e.status,{error:{message:e.code,type:"gateway_error",code:e.code}});
    }finally{clearTimeout(timer);if(controller){controller.abort();controllers.delete(controller);}if(slot)active--;}
  });
  server.on("connection",s=>{sockets.add(s);s.on("close",()=>sockets.delete(s));});
  server.maxConnections=16;server.setTimeout(300000,s=>s.destroy());
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",()=>{server.removeListener("error",reject);resolve();});});
  let closePromise;function close(){if(closePromise)return closePromise;closing=true;for(const c of controllers)c.abort();for(const s of sockets)s.destroy();closePromise=new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));return closePromise;}
  server.on("error",()=>{close().catch(()=>{});});
  return Object.freeze({baseUrl:`http://127.0.0.1:${server.address().port}/v1`,token,close});
}
module.exports={startGateway,registry,requestBody};
