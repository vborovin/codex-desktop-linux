"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const { javascriptSourceParses, patchBreaksJavaScriptSyntax } = require("../patches/lib/javascript-syntax.js");

const features = [
  ["history", require("../../linux-features/chatgpt-local-history/patch.js")],
  ["automation", require("../../linux-features/chatgpt-automation/patch.js")],
  ["workspace", require("../../linux-features/chatgpt-workspace-manager/patch.js")],
];
const hash = source => crypto.createHash("sha256").update(source).digest("hex");

// Проверка без записи: исходники и результаты патчей остаются в памяти.
// Не загружает код приложения и не запускает Electron.
function inspect(appDir, webviewDir, log = console.log) {
  const sources = new Map(), plans = new Map(), operations = new Map();
  for (const [id, feature] of features) {
    const plan = feature.planPatches(appDir, webviewDir);
    assert.ok(plan.length > 0, id);
    plans.set(id, plan);
    const files = new Set();
    for (const item of plan) {
      assert.ok(!files.has(item.file), "Повтор файла в плане: " + id);
      files.add(item.file);
      assert.notEqual(item.source, item.output, "Ожидается исходный bundle: " + id);
      if (sources.has(item.file)) assert.equal(hash(sources.get(item.file)), hash(item.source));
      else sources.set(item.file, item.source);
      const kind = item.kind ?? (path.basename(item.file) === "preload.js" ? "applyPreload" :
        item.file.includes(path.sep + ".vite" + path.sep) ? "applyMain" :
        id === "history" && !item.output.includes("communityLocalHistorySettingsV11") ? "applyMenu" : "applySettings");
      assert.equal(typeof feature[kind], "function");
      operations.set(id + ":" + item.file, kind);
      assert.equal(feature[kind](item.output, item.patchOptions??{}), item.output, id + " " + kind + " не идемпотентен");
    }
    log(JSON.stringify({ kind: "individual", feature: id, files: plan.length, result: "PASS" }));
  }

  for (const ids of [[], ["history"], ["automation"], ["history", "workspace"], ["history", "automation", "workspace"]]) {
    const current = new Map(sources), affected = new Set();
    for (const id of ids) {
      const feature = features.find(x => x[0] === id)[1];
      for (const item of plans.get(id)) {
        const previous = current.get(item.file), kind = operations.get(id + ":" + item.file);
        // Для меню используется уже проверенный план с найденными импортами.
        // Остальные патчи накладываются на результат предыдущей feature.
        const output = previous === item.source ? item.output : feature[kind](previous,item.patchOptions??{});
        assert.notEqual(previous, output, id + ": " + path.basename(item.file));
        current.set(item.file, output);
        affected.add(item.file);
      }
    }
    for (const file of affected) {
      const output = current.get(file);
      assert.ok(javascriptSourceParses(output), "Синтаксис: " + path.basename(file));
      assert.ok(!patchBreaksJavaScriptSyntax(sources.get(file), output), "Изменена грамматика: " + path.basename(file));
      for (const id of ids) {
        const kind = operations.get(id + ":" + file);
        if (!kind) continue;
        const feature = features.find(x => x[0] === id)[1];
        const options=plans.get(id).find(x=>x.file===file)?.patchOptions??{};
        assert.equal(feature[kind](output, options), output, "Повторное применение: " + id + " " + path.basename(file));
      }
    }
    for (const [file, source] of sources)
      if (!affected.has(file)) assert.equal(current.get(file), source);
    log(JSON.stringify({ kind: "matrix", features: ids, changedFiles: affected.size, result: "PASS" }));
  }
  return { files: sources.size };
}
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2) throw Error("Использование: node scripts/ci/community-inspect-patches.js <official-app> <official-webview>");
    const result = inspect(path.resolve(args[0]), path.resolve(args[1]));
    console.log(JSON.stringify({ kind: "summary", ...result, result: "PASS", mode: "in-memory" }));
  } catch (e) {
    // Не выводим содержимое minified bundle при ошибке assert.
    console.error("FAIL: " + (e.code === "ERR_ASSERTION" ? String(e.message).split("\n")[0].slice(0, 300) : String(e.message).slice(0, 300)));
    process.exitCode = 1;
  }
}
module.exports = { inspect };
