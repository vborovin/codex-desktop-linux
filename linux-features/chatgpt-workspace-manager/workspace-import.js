"use strict";
const {LIMITS}=require("./workspace-model.js");
const {catalogFor}=require("./workspace-policy.js");
const {fail}=require("../chatgpt-local-history/archive-model.js");
// Одна страница на вызов. Вызывающий worker управляет темпом, отменой и cursor.
// Никакой сети, автоматического цикла или удаления отсутствующих чатов.
function importArchivePage({workspace,reader,offset=0,limit=LIMITS.page,revision=null,guard,reclassify=false}={}){
  if(typeof guard!=="function"||typeof reclassify!=="boolean")fail("INVALID_IMPORT");
  guard();const page=reader.list({offset,limit,revision});guard();
  const result=importRows({workspace,reader,items:page.items,guard,reclassify});
  return {archiveRevision:page.revision,nextOffset:page.nextOffset,...result};
}
function importRows({workspace,reader,items,guard,reclassify=false}){
  guard();
  const current=workspace.archiveContexts(items);
  const existing=new Map(current.items.map(x=>[x.conversationId,x]));
  const commands=[],errors=[];let skipped=0;
  for(const item of items){
    guard();const old=existing.get(item.conversationId);
    const unchanged=old?.canonicalSha256===item.canonicalSha256;
    if(old?.observed||unchanged&&!reclassify){skipped++;continue;}
    const r=reader.read({key:item.key,canonicalSha256:item.canonicalSha256},catalogFor(old.effective));guard();
    if(!r.ok){errors.push({key:item.key,code:r.code});continue;}
    if(r.projection.conversationId!==item.conversationId||r.projection.projectId!==item.projectId||r.projection.archive?.canonicalSha256!==item.canonicalSha256)
      fail("INVALID_IMPORT");
    commands.push({type:unchanged?"reclassify":"ingest",projection:r.projection});
  }
  guard();const result=commands.length?workspace.transact({revision:current.revision,commands}):{revision:current.revision};
  guard();
  return {workspaceRevision:result.revision,processed:items.length,submitted:commands.length,skipped,errors};
}

// План живет только внутри текущего доверенного worker.
// Индекс читается один раз на проход, тело неизмененных чатов не открывается.
// При изменении снимка reader.read отклоняет несовпадающий digest.
function createIncrementalImporter({workspace,reader,guard,limit=10}){
  let plan=null;
  return function step(start){
    guard();if(typeof start!=="boolean")fail("INVALID_IMPORT");
    if(start){
      plan=null;
      const {rows}=reader.scan();guard();
      const current=workspace.archiveDigests(rows.map(r=>r.conversationId));
      const known=new Map(current.items.map(r=>[r.conversationId,r]));
      const pending=rows.filter(r=>{
        const old=known.get(r.conversationId);
        return !old?.observed&&old?.canonicalSha256!==r.canonicalSha256;
      });
      // Свежие снимки первыми, чтобы новые сохранения становились видны быстрее.
      pending.sort((a,b)=>Date.parse(b.capturedAt)-Date.parse(a.capturedAt)||a.key.localeCompare(b.key));
      plan={pending,offset:0,total:rows.length,unchanged:rows.length-pending.length};
    }
    if(!plan)fail("INVALID_IMPORT");
    const {pending,offset,total,unchanged}=plan;
    const items=pending.slice(offset,offset+limit);
    const result=items.length?importRows({workspace,reader,items,guard}):
      {workspaceRevision:workspace.metadata().revision,processed:0,submitted:0,skipped:0,errors:[]};
    guard();plan.offset+=items.length;
    const remaining=pending.length-plan.offset;
    if(!remaining)plan=null;
    return {...result,total,unchanged,remaining};
  };
}
module.exports={importArchivePage,createIncrementalImporter,importRows};
