/**
 * ============================================================================
 * CATEGORY 87: DELETE RETIRED & UNREFERENCED CLIENT SHEET TABS
 * ============================================================================
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  TARGET_DELETE_TABS,
  parseCliArgs,
  matchTabsToDelete,
  findIncomingTabReferences,
} from "../../scripts/delete-retired-client-tabs.mjs";
import { RETIRED_CLIENT_TABS } from "../../scripts/remove-client-year0-tab.mjs";

const CORE_KEEP_TABS = [
  "Dashboard",
  "Performance",
  "Cash",
  "Confirmed",
  "Pipeline",
  "Outgoings",
  "Salaries",
  "Budget",
  "NBtoFind",
  "KeyInfo",
  "ConfCalcs",
  "PipeCalcs",
  "Calcs",
  "VAT",
  "OutgNotes",
  "ErrorCheck",
];

test("Cat87 (1): CLI parser defaults strictly to dryRun=true unless --apply is passed", () => {
  const def = parseCliArgs([]);
  assert.equal(def.dryRun, true);
  assert.equal(def.apply, false);
  assert.equal(def.template, false);
  assert.equal(def.allClients, false);
  assert.equal(def.only, "");

  const onlyDry = parseCliArgs(["--only", "APPTEST"]);
  assert.equal(onlyDry.dryRun, true);
  assert.equal(onlyDry.apply, false);
  assert.equal(onlyDry.only, "APPTEST");

  const applyAll = parseCliArgs(["--template", "--all-clients", "--apply"]);
  assert.equal(applyAll.dryRun, false);
  assert.equal(applyAll.apply, true);
  assert.equal(applyAll.template, true);
  assert.equal(applyAll.allClients, true);

  const resetDry = parseCliArgs(["--apply", "--dry-run", "--only=Orinoco Communications"]);
  assert.equal(resetDry.dryRun, true);
  assert.equal(resetDry.apply, false);
  assert.equal(resetDry.only, "Orinoco Communications");
});

test("Cat87 (2): TARGET_DELETE_TABS contains exact 10 requested tabs and excludes Copy of Cash and all 16 core tabs", () => {
  const expected = [
    "Sessions",
    "AppLog",
    "GPbyPL",
    "MthlyClient",
    "Report-SSC",
    "ConfirmedUS",
    "PipelineUS",
    "OutgoingsUS",
    "Copy of Dashboard",
    "Copy of Outgoings",
  ];
  assert.equal(TARGET_DELETE_TABS.length, expected.length);
  for (const t of expected) {
    assert.ok(TARGET_DELETE_TABS.includes(t), `Missing ${t}`);
  }
  const lowerSet = new Set(TARGET_DELETE_TABS.map((t) => t.toLowerCase()));
  assert.equal(lowerSet.has("copy of cash"), false, "Must preserve Copy of Cash");
  for (const core of CORE_KEEP_TABS) {
    assert.equal(lowerSet.has(core.toLowerCase()), false, `Must preserve core tab ${core}`);
  }
});

test("Cat87 (3): matchTabsToDelete matches case-insensitively and preserves non-target tabs", () => {
  const sheets = [
    { properties: { sheetId: 1, title: "Dashboard", hidden: false } },
    { properties: { sheetId: 2, title: "gpbypl", hidden: true } },
    { properties: { sheetId: 3, title: "Applog", hidden: false } },
    { properties: { sheetId: 4, title: "sessions", hidden: false } },
    { properties: { sheetId: 5, title: "report-ssc", hidden: true } },
    { properties: { sheetId: 6, title: "copy of dashboard", hidden: false } },
    { properties: { sheetId: 7, title: "Copy of Cash", hidden: false } },
  ];
  const matched = matchTabsToDelete(sheets);
  assert.deepEqual(
    matched.map((m) => m.title),
    ["gpbypl", "Applog", "sessions", "report-ssc", "copy of dashboard"]
  );
});

test("Cat87 (4): findIncomingTabReferences catches direct, quoted, INDIRECT, chart, and namedRange references", () => {
  const targetTabs = [
    { sheetId: 10, title: "GPbyPL" },
    { sheetId: 20, title: "Copy of Dashboard" },
    { sheetId: 30, title: "Report-SSC" },
  ];

  const clean = findIncomingTabReferences({
    targetTabs,
    keptTabFormulasByTab: {
      Dashboard: [["=Performance!G5", "=Outgoings!G13"]],
      GPbyPL: [["=Performance!G5"]], // self-ref ignored
    },
    keptSheetsMeta: [{ properties: { sheetId: 1, title: "Dashboard" }, charts: [], conditionalFormats: [] }],
    namedRanges: [{ name: "KeepRange", range: { sheetId: 1 } }],
  });
  assert.equal(clean.blocked, false);
  assert.equal(clean.refs.length, 0);

  const dirty = findIncomingTabReferences({
    targetTabs,
    keptTabFormulasByTab: {
      Dashboard: [["=GPbyPL!A1", "='Copy of Dashboard'!G4", '=INDIRECT("Report-SSC"&"!A1")']],
    },
    keptSheetsMeta: [
      {
        properties: { sheetId: 1, title: "Dashboard" },
        charts: [{ spec: { series: [{ data: { sourceRange: { sources: [{ sheetId: 10 }] } } }] } }],
      },
    ],
    namedRanges: [{ name: "BadNamed", range: { sheetId: 20 } }],
  });
  assert.equal(dirty.blocked, true);
  assert.ok(dirty.refs.some((r) => r.kind === "formula" && r.targetTab === "GPbyPL"));
  assert.ok(dirty.refs.some((r) => r.kind === "formula" && r.targetTab === "Copy of Dashboard"));
  assert.ok(dirty.refs.some((r) => r.kind === "indirect" && r.targetTab === "Report-SSC"));
  assert.ok(dirty.refs.some((r) => r.kind === "charts" && r.targetTab === "GPbyPL"));
  assert.ok(dirty.refs.some((r) => r.kind === "namedRange" && r.targetTab === "Copy of Dashboard"));
});

test("Cat87 (5): RETIRED_CLIENT_TABS in remove-client-year0-tab.mjs includes Sessions, AppLog, and GPbyPL", () => {
  for (const t of ["Monthly", "Sessions", "AppLog", "GPbyPL"]) {
    assert.ok(RETIRED_CLIENT_TABS.includes(t), `RETIRED_CLIENT_TABS must include ${t}`);
  }
});
