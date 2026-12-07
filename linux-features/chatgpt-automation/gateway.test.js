"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),http=require("node:http");
const {startGateway,registry,requestBody}=require("./gateway.js");
const msg={model:"local",messages:[{role:"user",content:"Привет"}]};
const response={choices:[{index:0,message:{role:"assistant",content:"Ответ",reasoning_content:"PRIVATE"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}};
async function fixture(t,handler,options={}){
  const calls=[];
  const upstream=http.createServer(async(req,res)=>{
    try{let body="";for await(const b of req)body+=b;calls.push({url:req.url,headers:req.headers,body:JSON.parse(body)});await handler(req,res);}catch{res.destroy();}
  });
  await new Promise(resolve=>upstream.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{upstream.close(resolve);upstream.closeAllConnections();}));
  const gateway=await startGateway({enabled:true,models:[{id:"local",model:"upstream-model",provider:"llama.cpp",port:upstream.address().port,maxTokens:2048,apiKey:"upstream-secret"}],...options});
  t.after(()=>gateway.close());
  const call=(route="/chat/completions",body=msg,headers={})=>fetch(gateway.baseUrl+route,{method:body===null?"GET":"POST",headers:{Authorization:"Bearer "+gateway.token,"Content-Type":"application/json",...headers},...(body===null?{}:{body:JSON.stringify(body)})});
  return {calls,gateway,call};
}
function json(res,value=response){res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(value));}
const event=v=>"data: "+(typeof v==="string"?v:JSON.stringify(v))+"\r\n\r\n";
const chunk=(delta,reason=null)=>({choices:[{index:0,delta,finish_reason:reason}]});
test("конфигурация закрыта, официальный API использует собственный ключ и store=false",async()=>{
  await assert.rejects(startGateway(),{code:"gateway_disabled"});
  const map=registry([{id:"cloud",model:"gpt-example",provider:"openai",maxTokens:1234,apiKey:"test-key",url:"https://evil.invalid"}]);
  const {m,body}=requestBody({...msg,model:"cloud",max_tokens:50},map);
  assert.equal(m.url,"https://api.openai.com/v1/chat/completions");assert.equal(body.store,false);assert.equal(body.max_completion_tokens,50);assert.equal(body.model,"gpt-example");
  assert.throws(()=>registry([{id:"cloud",model:"x",provider:"openai",maxTokens:1}]),{code:"invalid_config"});
  assert.throws(()=>registry([{id:12,model:"x",provider:"llama.cpp",port:8080,maxTokens:1}]),{code:"invalid_config"});
});
test("каталог, авторизация, обычный ответ и разделение ключей",async t=>{
  const f=await fixture(t,(_,res)=>json(res));
  const denied=await f.call("/models",null,{Authorization:"Bearer wrong"});assert.equal(denied.status,401);
  assert.equal((await f.call("/models",null,{Origin:"https://example.org"})).status,403);
  const models=await (await f.call("/models",null)).json();assert.deepEqual(models.data.map(m=>m.id),["local"]);assert.doesNotMatch(JSON.stringify(models),/upstream-secret/);
  const res=await f.call();assert.equal(res.status,200);const data=await res.json();assert.equal(data.model,"local");assert.equal(data.choices[0].message.content,"Ответ");assert.equal(data.usage.total_tokens,5);assert.doesNotMatch(JSON.stringify(data),/PRIVATE|upstream-model/);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].url,"/v1/chat/completions");assert.equal(f.calls[0].headers.authorization,"Bearer upstream-secret");assert.equal(f.calls[0].body.max_tokens,1024);
});
test("отклонение неизвестной модели, инструментов, URL и превышения лимита",async t=>{
  const f=await fixture(t,(_,res)=>json(res));
  for(const [body,status] of [[{...msg,model:"https://example.org"},404],[{...msg,tools:[]},400],[{...msg,url:"http://example.org"},400],[{...msg,max_tokens:2049},400],[{...msg,max_tokens:null},400],[{...msg,messages:[{role:"user",content:[{type:"image_url"}]}]},400],[{...msg,messages:[{role:"user",content:"x".repeat(132000)}]},413]])assert.equal((await f.call(undefined,body)).status,status);
  assert.equal(f.calls.length,0);
});
test("SSE с фрагментацией UTF-8, финальным событием и фильтрацией полей",async t=>{
  const f=await fixture(t,async(_,res)=>{
    res.writeHead(200,{"Content-Type":"text/event-stream"});const bytes=Buffer.from(event(chunk({role:"assistant"}))+event(chunk({content:"Привет",reasoning_content:"PRIVATE"}))+event(chunk({},"stop"))+event("[DONE]"));
    const split=bytes.indexOf(Buffer.from("Привет"))+1;res.write(bytes.subarray(0,split));await new Promise(r=>setTimeout(r,10));res.end(bytes.subarray(split));
  });
  const res=await f.call(undefined,{...msg,stream:true});assert.equal(res.status,200);const text=await res.text();assert.match(text,/Привет/);assert.match(text,/data: \[DONE\]/);assert.doesNotMatch(text,/PRIVATE/);assert.equal(f.calls[0].body.stream,true);
});
test("оборванный SSE не объявляется успешным",async t=>{
  const f=await fixture(t,async(_,res)=>{res.writeHead(200,{"Content-Type":"text/event-stream"});res.write(event(chunk({content:"partial"})));await new Promise(r=>setTimeout(r,25));res.end();});
  const res=await f.call(undefined,{...msg,stream:true});assert.equal(res.status,200);const text=await res.text();assert.match(text,/stream_interrupted/);assert.doesNotMatch(text,/\[DONE\]/);
});
test("лимит конкурентных запросов и отмена при разрыве",async t=>{
  let entered,aborted;const started=new Promise(r=>entered=r),stopped=new Promise(r=>aborted=r);
  const f=await fixture(t,(_,res)=>{res.on("close",aborted);res.writeHead(200,{"Content-Type":"text/event-stream"});res.write(event(chunk({content:"partial"})));entered();});
  const controller=new AbortController();const first=fetch(f.gateway.baseUrl+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+f.gateway.token,"Content-Type":"application/json"},body:JSON.stringify({...msg,stream:true}),signal:controller.signal});
  await started;await first;const second=await f.call();assert.equal(second.status,429);controller.abort();await Promise.race([stopped,new Promise((_,reject)=>setTimeout(()=>reject(Error("not cancelled")),1500))]);assert.equal(f.calls.length,1);
});
test("ошибки провайдера и redirect не раскрывают содержимое, нет повторов",async t=>{
  let mode=429;const f=await fixture(t,(_,res)=>{res.writeHead(mode,mode===302?{Location:"http://127.0.0.1:1/private"}:{});res.end("PRIVATE upstream-secret");});
  for(const status of [429,500,302]){mode=status;const res=await f.call();assert.equal(res.status,status===429?429:502);assert.doesNotMatch(await res.text(),/PRIVATE|upstream-secret/);}
  assert.equal(f.calls.length,3);
});
test("общий таймаут ограничивает запрос к зависшему провайдеру",async t=>{
  const f=await fixture(t,()=>{}, {timeoutMs:150});const res=await f.call();assert.equal(res.status,504);assert.equal(f.calls.length,1);
});
