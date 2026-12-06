"use strict";
const {LIMITS}=require("./workspace-model.js");
const {catalogFor}=require("./workspace-policy.js");
const {fail}=require("../chatgpt-local-history/archive-model.js");
// Одна страница на вызов. Вызывающий worker управляет темпом, отменой и cursor.
// Никакой сети, автоматического цикла или удаления отсутствующих чатов.
function importArchivePage({workspace,reader,offset=0,limit=LIMITS.page,revision=null,guard,reclassify=false}={}){
  if(typeof guard!=="function"||typeof reclassify!=="boolean")fail("INVALID_IMPORT");
  guard();const page=reader.list({offset,limit,revision});guard();
  const current=workspace.archiveContexts(page.items);
  const existing=new Map(current.items.map(x=>[x.conversationId,x]));
  const commands=[],errors=[];let skipped=0;
  for(const item of page.items){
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
  return {archiveRevision:page.revision,nextOffset:page.nextOffset,workspaceRevision:result.revision,
    processed:page.items.length,submitted:commands.length,skipped,errors};
}
module.exports={importArchivePage};
