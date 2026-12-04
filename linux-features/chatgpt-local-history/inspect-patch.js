"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const patch = require("./patch.js");

const root = process.argv[2] ?? "target/research";
const plan = patch.planPatches(path.join(root, "official-app"), path.join(root, "official-webview"));
for (const item of plan) {
  assert.notEqual(item.source, item.output);
  console.log(path.basename(item.file) + ": патч применим, синтаксис проверен");
  if (item.file.endsWith("preload.js")) assert.equal(patch.applyPreload(item.output), item.output);
  else if (item.file.includes("early-bootstrap")) assert.equal(patch.applyMain(item.output), item.output);
  else if (item.output.includes("communityLocalHistorySettingsV11")) assert.equal(patch.applySettings(item.output), item.output);
  else assert.equal(patch.applyMenu(item.output, {}), item.output);
}
console.log("Всего проверено файлов: " + plan.length);
