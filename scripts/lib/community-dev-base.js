"use strict";
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const {enabledLinuxFeatureIds}=require("./linux-features.js");
const read=p=>JSON.parse(fs.readFileSync(p,"utf8"));
const sha=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
function equal(a,b,label){if(a!==b)throw Error("Dev ASAR: "+label);}
function verifyBase(base,metadata){
  const info=read(path.join(base,"resources/codex-linux-build-info.json")),report=read(path.join(base,".codex-linux/patch-report.json"));
  const upstream=info.upstreamLinuxPackage;
  equal(upstream.signatureVerification,"verified","исходная сборка не проверена");
  equal(metadata.signatureVerification,"verified","пакет не проверен");
  for(const k of ["sha256","version","architecture"])equal(upstream[k],metadata[k],"изменился upstream: "+k);
  equal(info.appIdentity.id,"codex-desktop","другой app ID");
  equal(info.appIdentity.displayName,"ChatGPT Community","другое имя приложения");
  equal(JSON.stringify([...info.linuxFeatures.enabled].sort()),JSON.stringify([...enabledLinuxFeatureIds()].sort()),"изменился набор features");
  for(const [name,output] of [["app",report.outputAppAsar],["webview",report.outputWebviewAsar]])
    equal(sha(path.join(base,"resources",name+".asar")),output?.sha256,"поврежден ASAR исходной сборки");
  return {info,report};
}
function verifyPristine(base,metadata,resources){
  const {report}=verifyBase(base,metadata);
  equal(sha(path.join(resources,"app.asar")),report.upstreamAppAsar.sha256,"не совпал чистый app.asar");
  equal(sha(path.join(resources,"webview.asar")),report.upstreamWebviewAsar.sha256,"не совпал чистый webview.asar");
}
function mark(base,dest){
  const original=read(path.join(base,"resources/codex-linux-build-info.json"));
  const file=path.join(dest,"resources/codex-linux-build-info.json"),info=read(file);
  info.developerAsarOnly={nonAsarSource:original.developerAsarOnly?.nonAsarSource??original.source,
    baseUpstreamSha256:original.upstreamLinuxPackage.sha256,releaseCandidate:false};
  fs.writeFileSync(file,JSON.stringify(info,null,2)+"\n");
}
if(require.main===module){
  const [op,base,third,fourth]=process.argv.slice(2);
  try{
    if(op==="base")verifyBase(base,read(third));
    else if(op==="pristine")verifyPristine(base,read(third),fourth);
    else if(op==="mark")mark(base,third);
    else throw Error("Неизвестная операция");
  }catch(e){console.error(e.message);process.exitCode=1;}
}
module.exports={verifyBase,verifyPristine,mark};
