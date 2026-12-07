"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createStatusCatalog,BUILTIN_STATUSES}=require("./status-catalog.js");
const {parseWorkStatus,stripWorkStatus,createProjectInstructions,MAX_TEXT_BYTES}=require("./work-status.js");
const F="\x60\x60\x60",open=F+"work-status-v1";
const good={wsp:1,status:"continue",summary:"Готово",next:"Продолжить",progress:50};
const frame=(body=JSON.stringify(good),start=open,end=F)=>start+"\n"+body+"\n"+end;
const input=text=>({text,role:"assistant",visible:true,complete:true,truncated:false});
const parse=(text,opts)=>parseWorkStatus(input(text),opts);
const invalid=(text,reason)=>{const r=parse(text);assert.equal(r.kind,"invalid");assert.equal(r.status,"unclassified");if(reason)assert.equal(r.reason,reason);assert.equal(r.record,null);};
test("все встроенные статусы классифицируются, каталог не дает автоматического разрешения",()=>{
  assert.equal(BUILTIN_STATUSES.length,10);
  for(const s of BUILTIN_STATUSES){
    const value={...good,status:s.id};const r=parse(frame(JSON.stringify(value)));
    assert.equal(r.kind,"classified");assert.deepEqual(r.record,value);assert.equal(s.automatic,false);
  }
  const catalog=createStatusCatalog();
  assert.equal(catalog.get("needs_build").action.requiresDecision,true);
  assert.equal(catalog.get("needs_tests").action.requiresDecision,true);
  assert.equal(catalog.get("needs_permission").action.requiresDecision,true);
});
test("полный ответ, CRLF, диапазон и удаление блока только из локальной проекции",()=>{
  const text="Результат\n\n"+frame()+"\n \t\n",r=parse(text.replace(/\n/g,"\r\n"));
  assert.equal(r.status,"continue");assert.equal(r.range.start,11);
  assert.equal(stripWorkStatus(text.replace(/\n/g,"\r\n"),r),"Результат");
  assert.equal(stripWorkStatus(text.replace("Готово","Изменено"),r),text.replace("Готово","Изменено"));
  assert.equal(stripWorkStatus("без блока",r),"без блока");
});
test("без полного видимого ответа ассистента классификация запрещена",()=>{
  for(const patch of [{role:"user"},{role:"tool"},{visible:false},{complete:false},{truncated:true},{truncated:undefined},{text:42}]){
    const r=parseWorkStatus({...input(frame()),...patch});
    assert.equal(r.kind,"unsupported_content");assert.equal(r.status,"unclassified");
  }
  assert.equal(parseWorkStatus(null).kind,"unsupported_content");
});
test("два блока, незакрытый блок, лишний текст и неканонические fences",()=>{
  invalid(frame()+"\n\n"+frame(),"MULTIPLE_BLOCKS");
  invalid(open+"\n"+JSON.stringify(good),"UNCLOSED_BLOCK");
  invalid(frame()+"\nНовый текст","TRAILING_CONTENT");
  invalid(frame(JSON.stringify(good),"~~~work-status-v1","~~~"),"NON_CANONICAL_FENCE");
  invalid(frame(JSON.stringify(good),open+" "),"NON_CANONICAL_FENCE");
  invalid("Текст\n"+frame(),"NON_CANONICAL_FENCE");
  invalid(frame(JSON.stringify(good),open,F+" "),"NON_CANONICAL_FENCE");
});
test("примеры внутри обычных fences, HTML, цитат, списков и отступов не классифицируются",()=>{
  const samples=[
    F+F[0]+"markdown\n"+frame()+"\n"+F+F[0],
    "~~~markdown\n"+frame()+"\n~~~",
    frame().split("\n").map(x=>"> "+x).join("\n"),
    frame().split("\n").map(x=>"    "+x).join("\n"),
    "- Пример\n\n"+frame().split("\n").map(x=>"  "+x).join("\n"),
    "<!--\n"+frame()+"\n-->",
    "<pre>\n"+frame()+"\n</pre>",
    "<script>\n"+frame()+"\n</script>",
    "<div>\n"+frame()+"\n</div>",
    "<?example\n"+frame()+"\n?>",
    "<![CDATA[\n"+frame()+"\n]]>"
  ];
  for(const s of samples)assert.equal(parse(s).kind,"missing",s);
  assert.equal(parse(samples[1]+"\n\n"+frame()).kind,"classified");
  assert.equal(parse(samples[5]+"\n\n"+frame()).kind,"classified");
  assert.equal(parse("обычный текст").kind,"missing");
  assert.equal(parse(frame(JSON.stringify(good),F+"WORK-STATUS-V1")).kind,"missing");
});
test("JSON: повторные ключи, в том числе escaped, лишние поля и вложенные значения",()=>{
  invalid(''+frame('{"wsp":1,"status":"continue","summary":"a","next":null,"progress":null,"status":"completed"}'),"DUPLICATE_KEY");
  invalid(frame('{"wsp":1,"status":"continue","summary":"a","next":null,"progress":null,"\\u0073tatus":"completed"}'),"DUPLICATE_KEY");
  invalid(frame(JSON.stringify({...good,extra:"x"})),"INVALID_FIELDS");
  invalid(frame(JSON.stringify({...good,next:{method:"anything"}})),"INVALID_JSON");
  invalid(frame(JSON.stringify({...good,next:[]})),"INVALID_JSON");
  invalid(frame(JSON.stringify(good).replace('"next":"Продолжить",',"")),"INVALID_FIELDS");
  invalid(frame(JSON.stringify(good).replace(/}$/ ,",}")),"INVALID_JSON");
  invalid(frame(JSON.stringify(good)+" {}"),"INVALID_JSON");
  invalid(frame(JSON.stringify(good).replace('"wsp":1','"wsp":01')),"INVALID_JSON");
});
test("типы, длины, Unicode, переносы и управляющие символы",()=>{
  for(const patch of [{progress:101},{progress:-1},{progress:1.5},{progress:"50"},{progress:true},
    {summary:" "},{summary:"а".repeat(241)},{next:"x".repeat(501)},{summary:"a\nb"},
    {summary:"a\u202eb"},{summary:"\ud800"},{summary:"\u0085"},{next:"a\u2028b"},
    {status:"Continue"},{status:"custom."},{status:"a".repeat(65)}])
    invalid(frame(JSON.stringify({...good,...patch})),"INVALID_FIELDS");
  assert.equal(parse(frame(JSON.stringify({...good,summary:"😀".repeat(240),next:null,progress:null}))).kind,"classified");
  assert.equal(parse(frame(JSON.stringify({...good,progress:0}))).kind,"classified");
  assert.equal(parse(frame(JSON.stringify({...good,progress:100}))).kind,"classified");
});
test("версии, неизвестный статус и локальный unclassified",()=>{
  assert.equal(parse(frame(JSON.stringify(good),F+"work-status-v2")).kind,"unsupported_version");
  assert.equal(parse(frame(JSON.stringify({...good,wsp:2}))).kind,"unsupported_version");
  invalid(frame(JSON.stringify({...good,wsp:"1"})),"INVALID_VERSION");
  for(const status of ["unknown","unclassified","custom.needs_acceptance"])
    assert.equal(parse(frame(JSON.stringify({...good,status}))).kind,"unknown_status");
});
test("пользовательский каталог: точное совпадение, отсутствие переопределения и мутаций",()=>{
  const custom={id:"custom.needs_acceptance",label:"Приемка",description:"Требуется ручная приемка"};
  const catalog=createStatusCatalog([custom]);custom.label="Другой";
  assert.equal(catalog.get(custom.id).label,"Приемка");assert.equal(catalog.get(custom.id).automatic,false);
  assert.equal(parse(frame(JSON.stringify({...good,status:custom.id})),{catalog}).status,custom.id);
  for(const items of [[{...custom,id:"continue"}],[custom,custom],[{...custom,automatic:true}],[{...custom,label:"x\n"}]])
    assert.throws(()=>createStatusCatalog(items),/INVALID_STATUS_CATALOG/);
  assert.throws(()=>{catalog.get(custom.id).label="Мутация";},TypeError);
});
test("ограничения размера полного текста и JSON-блока",()=>{
  assert.equal(parse("x".repeat(MAX_TEXT_BYTES+1)).reason,"TEXT_LIMIT");
  assert.equal(parse(frame(" ".repeat(4097)+JSON.stringify(good))).reason,"BLOCK_LIMIT");
  assert.equal(parse(frame().replace("\n","\r")).reason,"UNSUPPORTED_LINE_ENDING");
});
test("шаблон инструкций включает все статусы и машинно читаемый пример",()=>{
  const catalog=createStatusCatalog([{id:"custom.coord",label:"Координация",description:"Проверка координатором"}]);
  const instructions=createProjectInstructions(catalog);
  for(const s of catalog.list())assert.ok(instructions.includes("- "+s.id+":"));
  assert.equal(parse(instructions).status,"needs_build");
  assert.ok(instructions.includes("Статус не является разрешением на действие"));
});

test("ложное закрытие корневого fence с отступом не открывает вложенный WSP",()=>{
  for(const indent of ["    ","\t"," \t","        "]){
    const text=F+"markdown\n"+indent+F+"\n\n"+frame();
    assert.equal(parse(text).kind,"missing");
  }
  const ordinary=F+"markdown\nпример\n   "+F;
  assert.equal(parse(ordinary+"\n\n"+frame()).kind,"classified");
  const nested="- "+F+"markdown\n  пример\n  "+F;
  assert.equal(parse(nested+"\n\n"+frame()).kind,"classified");
});
