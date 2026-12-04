"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { GENERAL_SETTINGS_NEEDLES, settingsContract } = require("../../scripts/patches/lib/general-settings.js");
const { buildFeatureTree, renderCommunityFeaturesInGuiSettings } = require("./runtime.js");
const { buildCatalog, CATALOG_ASSET } = require("./catalog.js");
const { loadLocaleResources, createTranslator } = require("./i18n.js");
const { patchStatusFromChange } = require("../../scripts/lib/patch-report.js");
const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");

const UI = "codexLinuxCommunityFeaturesInGuiSettings";
function settingComponent(contract, catalog) {
  const { row, button, section, stack, react, platformHook, intlHook } = contract;
  const resources = loadLocaleResources();
  return `function ${UI}(){return(${renderCommunityFeaturesInGuiSettings.toString()})({React:${react},Row:${row},Button:${button},Section:${section},Stack:${stack},locale:${intlHook}().locale,platform:${platformHook}().platform,catalog:${JSON.stringify(catalog)},buildTree:(${buildFeatureTree.toString()}),resources:${JSON.stringify(resources)},translate:(${createTranslator.toString()})})}`;
}

function applySettingsPatch(extractedDir, context = {}) {
  const assetsDir = path.join(extractedDir, "webview/assets");
  const candidates = findWebviewAssetsContaining(extractedDir, GENERAL_SETTINGS_NEEDLES);
  if (candidates.length !== 1) throw Error("community-features-in-gui-settings: General settings asset missing or ambiguous");
  const [name] = candidates;
  const source = fs.readFileSync(path.join(assetsDir, name), "utf8");
  const contract = settingsContract(source);
  if (!contract) throw Error("community-features-in-gui-settings: native General settings contract missing or ambiguous");
  const catalogWarnings = [];
  const catalog = buildCatalog(context, (warning) => {
    catalogWarnings.push(warning);
    console.warn(warning);
  });
  const snapshot = `${JSON.stringify(catalog, null, 2)}\n`;
  const snapshotPath = path.join(extractedDir, CATALOG_ASSET);
  const component = `;${settingComponent(contract, catalog)}`;
  const render = `(0,${contract.jsx}.jsx)(${UI},{})`;
  if (source.includes(UI)) {
    if (source.split(component).length !== 2 || source.split(render).length !== 2 ||
        !source.startsWith(`${render},`, contract.renderInsertAt) ||
        !source.startsWith(component, contract.componentInsertAt - component.length) ||
        !fs.existsSync(snapshotPath) || fs.readFileSync(snapshotPath, "utf8") !== snapshot) {
      throw Error("community-features-in-gui-settings: incomplete or inconsistent settings patch");
    }
    return { changed: false, catalogWarnings };
  }
  if (fs.existsSync(snapshotPath)) throw Error("community-features-in-gui-settings: unexpected catalog asset");
  // The component is declared inside the settings module factory, after all
  // existing code, so it resolves the same module-level imports it captured.
  const patched = source.slice(0, contract.renderInsertAt) + `${render},` +
    source.slice(contract.renderInsertAt, contract.componentInsertAt) + component +
    source.slice(contract.componentInsertAt);
  // Resolve and validate every contract before writing either generated asset.
  fs.writeFileSync(snapshotPath, snapshot);
  fs.writeFileSync(path.join(assetsDir, name), patched);
  return { changed: true, catalogWarnings };
}

function settingsPatchStatus(result, warnings) {
  const catalogWarnings = new Set(result.catalogWarnings);
  return patchStatusFromChange(Boolean(result.changed), warnings.filter((warning) => !catalogWarnings.has(warning)));
}

module.exports = {
  UI, GENERAL_SETTINGS_NEEDLES, settingsContract, settingComponent, applySettingsPatch,
  descriptors: [{
    id: "general-list", phase: "extracted-app:post-webview", order: 20_990,
    ciPolicy: "optional", apply: applySettingsPatch, status: settingsPatchStatus,
  }],
};
