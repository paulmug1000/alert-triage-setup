import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CLIENT_SETTINGS_SEARCH_INDEX } from "../../config/clientSettingsSearchIndex.js";
import { MASTER_SHEET_SETTING_NOTES } from "../../config/masterSheetSettingNotes.js";
import { INVOICE_SYNC_RULE_CATALOG, EXPENSE_SYNC_RULE_CATALOG } from "../../utils/crmSyncPermissions.js";
import {
  PMA_HELP_CATEGORIES,
  PMA_SETTING_HELP,
  PMA_HELP_ARTICLES,
  resolvePmaContextKeys,
  getPmaContextLabel,
  getPmaVisibleCategories,
  getPmaVisibleArticles,
  getPmaContextualArticles,
  getPmaSettingHelp,
  getPmaVisibleSettings,
  searchPmaHelp,
} from "../../config/pmaHelpContent.js";
import {
  PORTAL_HELP_CATEGORIES,
  PORTAL_HELP_ARTICLES,
  getPortalVisibleCategories,
  getPortalVisibleArticles,
  getPortalContextualArticles,
  getPortalContextLabel,
  searchPortalHelp,
} from "../../config/portalHelpContent.js";
import { getPmaPageTitle } from "../../utils/pmaPageTitle.js";
import { normalizePortalViewSlug, VIEW_ALLOWED_PARAM_KEYS } from "../../utils/portalUrlState.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const FORBIDDEN_SPREADSHEET_RE =
  /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|static sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|importrange|open in sheets|cell ref)\b|![A-Z]+\d+/i;

function flattenStrings(obj) {
  const out = [];
  if (typeof obj === "string") {
    out.push(obj);
  } else if (Array.isArray(obj)) {
    for (const item of obj) out.push(...flattenStrings(item));
  } else if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "legacyNoteKey" || k === "settingId" || k === "id" || k === "articleId") continue;
      out.push(...flattenStrings(v));
    }
  }
  return out;
}

test("Cat109.1: 100% of CLIENT_SETTINGS_SEARCH_INDEX settings have matching PMA_SETTING_HELP entries", () => {
  const helpEntries = Object.values(PMA_SETTING_HELP);

  for (const idxItem of CLIENT_SETTINGS_SEARCH_INDEX) {
    const matching = helpEntries.filter((h) => h.settingId === idxItem.id);
    assert.ok(
      matching.length > 0,
      `Missing PMA_SETTING_HELP coverage for CLIENT_SETTINGS_SEARCH_INDEX id: ${idxItem.id}`
    );
    if (idxItem.adminOnly) {
      for (const h of matching) {
        assert.equal(
          h.adminOnly,
          true,
          `Setting ${idxItem.id} is adminOnly in search index so PMA_SETTING_HELP entry must also be adminOnly: true`
        );
      }
    }
  }
});

test("Cat109.2: Cross-reference integrity across PMA and Portal help registries", () => {
  const pmaArticleIds = new Set(PMA_HELP_ARTICLES.map((a) => a.id));
  const pmaCategoryIds = new Set(PMA_HELP_CATEGORIES.map((c) => c.id));
  const pmaSettingKeys = new Set(Object.keys(PMA_SETTING_HELP));

  for (const [key, item] of Object.entries(PMA_SETTING_HELP)) {
    if (item.articleId) {
      assert.ok(pmaArticleIds.has(item.articleId), `PMA_SETTING_HELP["${key}"].articleId "${item.articleId}" not found`);
    }
  }

  for (const art of PMA_HELP_ARTICLES) {
    assert.ok(pmaCategoryIds.has(art.category), `PMA article "${art.id}" has unknown category "${art.category}"`);
    for (const relId of art.relatedArticles || []) {
      assert.ok(pmaArticleIds.has(relId), `PMA article "${art.id}" references missing relatedArticle "${relId}"`);
    }
    for (const stKey of art.relatedSettings || []) {
      assert.ok(pmaSettingKeys.has(stKey), `PMA article "${art.id}" references missing relatedSetting "${stKey}"`);
    }
  }

  const portalArticleIds = new Set(PORTAL_HELP_ARTICLES.map((a) => a.id));
  const portalCategoryIds = new Set(PORTAL_HELP_CATEGORIES.map((c) => c.id));

  for (const art of PORTAL_HELP_ARTICLES) {
    assert.ok(portalCategoryIds.has(art.category), `Portal article "${art.id}" has unknown category "${art.category}"`);
    for (const relId of art.relatedArticles || []) {
      assert.ok(portalArticleIds.has(relId), `Portal article "${art.id}" references missing relatedArticle "${relId}"`);
    }
  }
});

test("Cat109.3: Rule 13 zero spreadsheet awareness across non-admin PMA help and all Portal help", () => {
  for (const [key, item] of Object.entries(PMA_SETTING_HELP)) {
    if (item.adminOnly) continue;
    for (const text of flattenStrings(item)) {
      assert.equal(
        FORBIDDEN_SPREADSHEET_RE.test(text),
        false,
        `Non-admin PMA_SETTING_HELP["${key}"] leaked spreadsheet term in: "${text}"`
      );
    }
  }

  for (const art of PMA_HELP_ARTICLES) {
    if (art.adminOnly) continue;
    for (const text of flattenStrings(art)) {
      assert.equal(
        FORBIDDEN_SPREADSHEET_RE.test(text),
        false,
        `Non-admin PMA article "${art.id}" leaked spreadsheet term in: "${text}"`
      );
    }
  }

  for (const art of PORTAL_HELP_ARTICLES) {
    for (const text of flattenStrings(art)) {
      assert.equal(
        FORBIDDEN_SPREADSHEET_RE.test(text),
        false,
        `Portal article "${art.id}" leaked spreadsheet term in: "${text}"`
      );
    }
  }
});

test("Cat109.4: Role and capability filtering enforces Admin/ClientManager and Senior/feature-flag boundaries", () => {
  // PMA non-admin filtering
  const nonAdminCats = getPmaVisibleCategories({ isAdmin: false });
  assert.equal(nonAdminCats.some((c) => c.adminOnly), false);

  const nonAdminArts = getPmaVisibleArticles({ isAdmin: false });
  assert.equal(nonAdminArts.some((a) => a.adminOnly), false);

  const nonAdminSettings = getPmaVisibleSettings({ isAdmin: false });
  assert.equal(nonAdminSettings.some((s) => s.adminOnly), false);

  assert.equal(getPmaSettingHelp("main.pulseStartDate", { isAdmin: false }), null);
  assert.ok(getPmaSettingHelp("main.pulseStartDate", { isAdmin: true }));
  assert.ok(getPmaSettingHelp("customisation.makingUpCos", { isAdmin: false }));

  const adminSearch = searchPmaHelp("cross-check", { isAdmin: true });
  const managerSearch = searchPmaHelp("cross-check", { isAdmin: false });
  assert.ok(adminSearch.articles.length > 0);
  assert.equal(managerSearch.articles.some((a) => a.adminOnly), false);
  assert.equal(managerSearch.settings.some((s) => s.adminOnly), false);

  const eomAdminArts = getPmaContextualArticles({ activeNav: "tools", eomSubView: "reporting" }, { isAdmin: true });
  const eomManagerArts = getPmaContextualArticles({ activeNav: "tools", eomSubView: "reporting" }, { isAdmin: false });
  assert.ok(eomAdminArts.some((a) => a.id === "pma-eom-time-and-reporting"));
  assert.equal(eomManagerArts.some((a) => a.id === "pma-eom-time-and-reporting"), false);

  // Portal capability & Senior (Restricted) filtering
  const seniorArts = getPortalVisibleArticles({
    hasCash: true,
    hasBudget: true,
    hasLeadSourceAnalysis: true,
    hasCommissions: true,
    isPassThroughMode: true,
    isSeniorRestricted: true,
  });
  assert.equal(seniorArts.some((a) => a.id === "portal-salaries-dividends"), false);
  assert.equal(seniorArts.some((a) => a.id === "portal-commissions"), false);

  const minimalCaps = {
    hasCash: false,
    hasBudget: false,
    hasLeadSourceAnalysis: false,
    hasCommissions: false,
    isPassThroughMode: false,
    isSeniorRestricted: false,
  };
  const minimalCats = getPortalVisibleCategories(minimalCaps);
  assert.equal(minimalCats.some((c) => c.id === "cash"), false);

  const minimalArts = getPortalVisibleArticles(minimalCaps);
  for (const hiddenId of ["portal-cashflow", "portal-budget", "portal-bookings-pipeline", "portal-commissions", "portal-passthrough"]) {
    assert.equal(minimalArts.some((a) => a.id === hiddenId), false, `Expected ${hiddenId} to be hidden`);
  }

  const seniorSalaryCtx = getPortalContextualArticles("salaries", { isSeniorRestricted: true });
  assert.equal(seniorSalaryCtx.some((a) => a.id === "portal-salaries-dividends"), false);
  assert.equal(searchPortalHelp("salaries", { isSeniorRestricted: true }).articles.length, 0);
});

test("Cat109.5: Contextual routing, labels, page titles, and URL state behave safely", () => {
  assert.deepEqual(resolvePmaContextKeys({ activeNav: "tools", eomSubView: "cashflow_recon" }), [
    "tools:cashflow_recon",
    "tools",
  ]);
  assert.deepEqual(resolvePmaContextKeys({ activeNav: "settings", settingsMode: "client", settingsSection: "crm" }), [
    "settings:client:crm",
    "settings:client",
    "settings",
  ]);
  assert.equal(getPmaContextLabel({ activeNav: "tools", eomSubView: "cashflow_recon" }), "Cashflow recon");
  assert.equal(getPmaContextLabel({ activeNav: "settings", settingsMode: "global" }), "Global settings");
  assert.equal(getPmaContextLabel({ activeNav: "__proto__" }), "PMA");
  assert.equal(getPortalContextLabel("cash"), "Cash · Cashflow forecast");
  assert.equal(getPortalContextLabel("__proto__"), "Pulse");

  assert.equal(getPmaPageTitle({ activeNav: "help" }), "PMA - Help");
  assert.equal(normalizePortalViewSlug("help"), "help");
  assert.equal(normalizePortalViewSlug("help-centre"), "help");
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.help.includes("article"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.help.includes("category"));
});

test("Cat109.6: Server-only masterSheetSettingNotes never referenced in help content or contexts", () => {
  const filesToCheck = [
    path.join(ROOT, "config/pmaHelpContent.js"),
    path.join(ROOT, "config/portalHelpContent.js"),
    path.join(ROOT, "contexts/PmaHelpContext.jsx"),
    path.join(ROOT, "contexts/PortalHelpContext.jsx"),
    path.join(ROOT, "components/HelpTooltip.jsx"),
    path.join(ROOT, "components/help/HelpDrawer.jsx"),
    path.join(ROOT, "components/help/HelpArticleRenderer.jsx"),
    path.join(ROOT, "components/help/PmaHelpCentreView.jsx"),
    path.join(ROOT, "components/portal/PortalHelpCentreView.jsx"),
  ];

  for (const filePath of filesToCheck) {
    const src = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
    assert.equal(
      /masterSheetSettingNotes|MASTER_SHEET_SETTING_NOTES/.test(src),
      false,
      `Forbidden admin notes symbol or literal found in ${rel}`
    );
  }
});

test("Cat109.7: HelpDrawer mobile portrait bottom-sheet, safe-area insets, and unmistakable close controls", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/help/HelpDrawer.jsx"), "utf8");

  assert.ok(src.includes("env(safe-area-inset-top, 0px)"), "HelpDrawer must guard top safe-area inset");
  assert.ok(src.includes("env(safe-area-inset-bottom, 0px)"), "HelpDrawer must guard bottom safe-area inset");
  assert.ok(src.includes("const isMobilePortrait = Boolean(mobileVp && !mobileVp.isLandscape);"), "HelpDrawer must detect mobile portrait");
  assert.ok(src.includes('"16px 16px 0 0"'), "HelpDrawer must use rounded bottom-sheet framing on mobile portrait");
  assert.ok(src.includes('alignItems: isMobilePortrait ? "flex-end" : "stretch"'), "HelpDrawer must anchor sheet to bottom on mobile portrait");
  assert.equal(src.includes("100vw"), false, "HelpDrawer must avoid 100vw width overflow");
  assert.ok(src.includes('maxWidth: "min(210px, 100%)"'), "HelpDrawer must bound context pill width");
  assert.ok(src.includes('aria-label="Close help drawer"'), "HelpDrawer must render accessible header close button");
  assert.ok(src.includes("padding: 0,") && src.includes("flexShrink: 0,"), "HelpDrawer close button must set padding: 0 and flexShrink: 0");
  assert.ok(src.includes(">\n                Close\n              </button>"), "HelpDrawer must render mobile portrait footer Close button");
  assert.ok(src.includes('WebkitOverflowScrolling: "touch"'), "HelpDrawer body must enable touch momentum scrolling");
  assert.ok(src.includes('overscrollBehavior: "contain"'), "HelpDrawer body must contain overscroll");
});

test("Cat109.8: Client Settings screen moves all spreadsheet cell refs into admin-only help notes", () => {
  const stripJsComments = (code) =>
    code
      .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:\\])\/\/.*$/gm, "$1");

  const uiFiles = [
    "components/ClientSettingsView.jsx",
    "components/setup/ClientSettingsTabsSection.jsx",
    "components/setup/DirectCostsSettingsFields.jsx",
  ];
  const forbiddenInlineRefRe =
    /\b(?:showCellRefs(?!=\{false\})|renderCellRef)\b|Show cell refs|KeyInfo!|DataChgAlert!|CRMList!|InvAppList!|Outgoings!A112|DataFromCRM!|CZ4:DL|DU4:EG|\(DD2\)|\(DH2\)|\(DF2\)|\(EE2\)/;

  for (const rel of uiFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const stripped = stripJsComments(raw);
    const match = stripped.match(forbiddenInlineRefRe);
    assert.equal(
      match,
      null,
      `Found inline spreadsheet cell reference or toggle "${match?.[0]}" in ${rel}`
    );
  }

  const tabsSrc = fs.readFileSync(path.join(ROOT, "components/setup/ClientSettingsTabsSection.jsx"), "utf8");
  assert.match(tabsSrc, /<AutomationSettingsPanel[\s\S]*?showCellRefs=\{false\}/);
  assert.match(tabsSrc, /<InvoiceNumberFormattingControl[\s\S]*?showCellRef=\{false\}/);

  const invFmtSrc = fs.readFileSync(path.join(ROOT, "components/setup/InvoiceNumberFormattingControl.jsx"), "utf8");
  assert.doesNotMatch(invFmtSrc, /!showCellRef\s*\?\s*"\s*\(InvAppList!F1\)"/);

  // Every renderAdminNote/noteKey wired in Client Settings tabs, DirectCostsSettingsFields, and sync catalogs exists in PMA_SETTING_HELP
  const helpKeys = new Set(Object.keys(PMA_SETTING_HELP));
  const dcSrc = fs.readFileSync(path.join(ROOT, "components/setup/DirectCostsSettingsFields.jsx"), "utf8");
  for (const src of [tabsSrc, dcSrc]) {
    for (const m of src.matchAll(/renderAdminNote\s*\(\s*["']([^"']+)["']/g)) {
      assert.ok(helpKeys.has(m[1]), `renderAdminNote key "${m[1]}" missing from PMA_SETTING_HELP`);
    }
    for (const m of src.matchAll(/noteKey:\s*["']([^"']+)["']/g)) {
      assert.ok(helpKeys.has(m[1]), `noteKey "${m[1]}" missing from PMA_SETTING_HELP`);
    }
  }
  for (const row of [...INVOICE_SYNC_RULE_CATALOG, ...EXPENSE_SYNC_RULE_CATALOG]) {
    if (row.noteKey) {
      assert.ok(helpKeys.has(row.noteKey), `Sync rule catalog noteKey "${row.noteKey}" missing from PMA_SETTING_HELP`);
    }
  }

  // All moved spreadsheet cell references exist inside server-only MASTER_SHEET_SETTING_NOTES
  const allNotesText = JSON.stringify(MASTER_SHEET_SETTING_NOTES);
  const requiredCellRefs = [
    "KeyInfo!B2",
    "KeyInfo!B17",
    "KeyInfo!B6",
    "KeyInfo!B8",
    "KeyInfo!D8",
    "KeyInfo!D11",
    "KeyInfo!D12",
    "KeyInfo!Q4",
    "KeyInfo!X11",
    "KeyInfo!X33:X35",
    "DataChgAlert!Y2",
    "KeyInfo!A120:B140",
    "KeyInfo!H12:I21",
    "KeyInfo!H23:I28",
    "InvAppList!F1",
    "KeyInfo!AT4:AT22",
    "KeyInfo!AT24:AT40",
    "KeyInfo!BA2:BA17",
    "KeyInfo!BG2:BG",
    "DataFromCRM!A1:ZZ",
    "CRMList!AB2:AN3",
    "CRMList!CZ4:DL",
    "CRMList!DD2",
    "CRMList!DU4:EG",
    "KeyInfo!L32:N75",
    "KeyInfo!F15",
    "DataChgAlert!B32",
    "DataChgAlert!B39",
    "DataChgAlert!B42",
    "DataChgAlert!B111",
    "DataChgAlert!B116",
    "DataChgAlert!A59:C79",
    "KeyInfo!B143",
    "KeyInfo!B148",
  ];
  for (const ref of requiredCellRefs) {
    assert.ok(
      allNotesText.includes(ref),
      `Expected MASTER_SHEET_SETTING_NOTES to contain moved cell reference "${ref}"`
    );
  }
});
