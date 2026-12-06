"use strict";
const {BridgeError}=require("./protocol.js");
const {JobError}=require("./jobs.js");
const codes=new Set(["INVALID_JOB","JOB_NOT_FOUND","JOB_RETIRED","IDEMPOTENCY_CONFLICT","JOB_STORE_FULL",
  "JOB_STORE_UNAVAILABLE","PERMISSION_DENIED","BUSY"]);
const view=j=>({id:j.id,method:j.method,params:j.params,state:j.state,createdAt:j.createdAt,
  updatedAt:j.updatedAt,cancelRequested:j.cancelRequested,error:j.error});

// Только доверенный владелец связывает очередь и guard одного principal.
// Драйвер runNext не является внешней командой. Он использует общий исполнитель UI.
function jobHandlers({jobs,guard}={}){
  if(typeof guard!=="function"||!["submit","status","list","cancel","events","history"].every(k=>typeof jobs?.[k]==="function"))
    throw TypeError("Требуется связанная очередь");
  function operation(fn){return (params,{signal})=>{
    guard(signal);
    if(signal?.aborted)throw new BridgeError("CANCELLED");
    try{return fn(params);}catch(error){
      if(error instanceof JobError&&codes.has(error.code))throw new BridgeError(error.code);
      throw new BridgeError("INTERNAL_ERROR");
    }
  };}
  return {
    "job.submit":operation(p=>view(jobs.submit(p))),
    "job.status":operation(p=>view(jobs.status(p.id))),
    "job.cancel":operation(p=>view(jobs.cancel(p.id))),
    "job.result":operation(p=>{const j=jobs.status(p.id);return {id:j.id,state:j.state,result:j.result,error:j.error};}),
    "job.list":operation(({offset,limit})=>{
      const all=jobs.list(),items=all.slice(offset,offset+limit).map(view);
      return {items,total:all.length,nextOffset:offset+items.length<all.length?offset+items.length:null};
    }),
    "job.history":operation(({offset,limit})=>{
      const p=jobs.history(offset,limit);return {...p,items:p.items.map(({id,state,updatedAt})=>({id,state,updatedAt}))};
    }),
    "job.events":operation(({after,limit})=>{
      const page=jobs.events(after),events=page.events.slice(0,limit);
      const cursor=events.length?events.at(-1).seq:page.cursor;
      return {events,cursor,gap:page.gap,hasMore:cursor<page.cursor};
    })
  };
}
module.exports={jobHandlers};
