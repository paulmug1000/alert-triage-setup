/**
 * ============================================================================
 * CATEGORY 84: DASHBOARD ROW 58+ & LEGACY TABS CLEANUP INVARIANTS
 * ============================================================================
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  DASHBOARD_KEEP_ROW_COUNT,
  parseCliArgs,
  stripHighDashboardCurrencyRules,
  planSpreadsheetCleanup,
} from "../../scripts/cleanup-dashboard-and-legacy-tabs.mjs";
import {
  DASH_CHECK_ROWS,
  DASH_RATIO_ROWS,
} from "../../services/phase9BurnInWatchdogService.js";
import { CLIENT_KEY_INFO_STATIC_TEMPLATE } from "../../services/sheetBridge/clientKeyInfoStaticTemplateData.js";

const ORIGINAL_D6 =
  "Dashboard | G4:AX18 | 0, Dashboard | G23:AX26 | 0, Dashboard | G30:AX30 | 0, Dashboard | G37:AX40 | 0, Dashboard | G44:AX45 | 0, Dashboard | G47:AX47 | 0, Dashboard | G50:AX50 | 0, Dashboard | G54:AX54 | 0, Dashboard | G63:AX67 | 0, Dashboard | G71:AX73 | 0, Dashboard | G88:AX98 | 0, Dashboard | G106:AX108 | 0, Dashboard | G111:AX113 | 0, Dashboard | G119:AX123 | 0, Dashboard | G127:AX131 | 0, Dashboard | G135:AX139 | 0, Dashboard | G143:AX147 | 0, Dashboard | G155:AX162 | 0, Dashboard | G166:AX166 | 0, Dashboard | G170:AX182 | 0, Dashboard | G186:AX186 | 0, Dashboard | G190:AX202 | 0, Dashboard | G206:AX206 | 0, Dashboard | G210:AX213 | 0, Cash | B6:AK76 | 0, Confirmed | BI2:BI5002 | 2, Confirmed | BB2:BB5002 | 2, Confirmed | AU2:AU5002 | 2, Confirmed | R2:R5002 | 2, Confirmed | AG2:AH5002 | 2, Confirmed | AP2:AP5002 | 2, Confirmed | AW2:AW5002 | 2, Confirmed | BD2:BD5002 | 2, Confirmed | BY2:BY5002 | 2, Confirmed | CF2:CF5002 | 2, Confirmed | CM2:CM5002 | 2, Pipeline | AG2:AH1000 | 2, Pipeline | AP2:AP1000 | 2, Pipeline | AW2:AW1000 | 2, Pipeline | BD2:BD1000 | 2, Pipeline | BY2:BY1000 | 2, Pipeline | CF2:CF1000 | 2, Pipeline | CM2:CM1000 | 2, NBtoFind | G3:AX5 | 0, Outgoings | G13:AX293 | 0, Salaries | C4:C358 | 2, Salaries | L4:JC358 | 2, InvoicesSent | E6:G216 | 2, RevenueConf | D6:F216 | 2, RevenuePipe | D6:F216 | 2, CashIncomingConf | E6:E216 | 2, CashIncomingPipe | E6:E216 | 2, ContrPayments | B6:D216 | 2";

function makeValidColA() {
  const arr = new Array(75).fill("");
  arr[53] = "Net profit (excl divs as sal)";
  return arr;
}

function makeBaseSheetsMeta({ dashRows = 1122, withFormCheck = true, withCopyMgmt = false, canEdit = true } = {}) {
  const sheets = [
    {
      properties: { sheetId: 1541991498, title: "Dashboard", gridProperties: { rowCount: dashRows } },
      protectedRanges: [{ requestingUserCanEdit: canEdit }],
    },
    { properties: { sheetId: 2, title: "KeyInfo", gridProperties: { rowCount: 200 } } },
  ];
  if (withFormCheck) {
    sheets.push({ properties: { sheetId: 99, title: "FormCheck", hidden: true, gridProperties: { rowCount: 500 } } });
  }
  if (withCopyMgmt) {
    sheets.push({ properties: { sheetId: 100, title: "Copy of MgmtRep", hidden: true, gridProperties: { rowCount: 3000 } } });
  }
  return sheets;
}

test("Cat84 (1): parseCliArgs defaults strictly to dryRun=true unless --apply is set", () => {
  const def = parseCliArgs([]);
  assert.equal(def.dryRun, true);
  assert.equal(def.apply, false);
  assert.equal(def.template, false);
  assert.equal(def.allClients, false);
  assert.equal(def.clientName, "");

  const clientDry = parseCliArgs(["--client", "APPTEST"]);
  assert.equal(clientDry.dryRun, true);
  assert.equal(clientDry.apply, false);
  assert.equal(clientDry.clientName, "APPTEST");

  const applyAll = parseCliArgs(["--template", "--all-clients", "--apply"]);
  assert.equal(applyAll.dryRun, false);
  assert.equal(applyAll.apply, true);
  assert.equal(applyAll.template, true);
  assert.equal(applyAll.allClients, true);

  const resetDry = parseCliArgs(["--apply", "--dry-run", "--client=Incredibble"]);
  assert.equal(resetDry.dryRun, true);
  assert.equal(resetDry.apply, false);
  assert.equal(resetDry.clientName, "Incredibble");
});

test("Cat84 (2): stripHighDashboardCurrencyRules removes 16 high Dashboard rules, keeps 8 low rules + others, and is idempotent", () => {
  const res1 = stripHighDashboardCurrencyRules(ORIGINAL_D6, DASHBOARD_KEEP_ROW_COUNT);
  assert.equal(res1.changed, true);
  assert.equal(res1.removedRules.length, 16);
  assert.match(res1.nextValue, /^Dashboard \| G4:AX18 \| 0, .*Dashboard \| G54:AX54 \| 0, Cash \| B6:AK76 \| 0/);
  assert.match(res1.nextValue, /ContrPayments \| B6:D216 \| 2$/);
  for (const high of ["G63:AX67", "G88:AX98", "G155:AX162", "G210:AX213"]) {
    assert.equal(res1.nextValue.includes(high), false);
  }

  const res2 = stripHighDashboardCurrencyRules(res1.nextValue, DASHBOARD_KEEP_ROW_COUNT);
  assert.equal(res2.changed, false);
  assert.equal(res2.removedRules.length, 0);
  assert.equal(res2.nextValue, res1.nextValue);
});

test("Cat84 (3): planSpreadsheetCleanup plans deleteDimension, legacy tabs, KeyInfo!D6, and baseline updates with client scoping", () => {
  const incredPlan = planSpreadsheetCleanup({
    targetName: "Incredibble",
    isTemplate: false,
    sheetsMeta: makeBaseSheetsMeta({ dashRows: 1122, withFormCheck: true, withCopyMgmt: true }),
    dashboardColA: makeValidColA(),
    keyInfoD6: ORIGINAL_D6,
    baselineTabs: {
      KeyInfo: { values: [[], [], [], [], [], ["", "", "", ORIGINAL_D6]] },
      FormCheck: { values: [] },
      "Copy of MgmtRep": { values: [] },
    },
  });
  assert.equal(incredPlan.blockedReason, null);
  assert.deepEqual(incredPlan.deleteDimensionRange, {
    sheetId: 1541991498,
    dimension: "ROWS",
    startIndex: 57,
    endIndex: 1122,
  });
  assert.deepEqual(
    incredPlan.tabsToDelete.map((t) => t.title),
    ["FormCheck", "Copy of MgmtRep"]
  );
  assert.equal(incredPlan.batchRequests.length, 3);
  assert.equal(incredPlan.keyInfoD6Changed, true);
  assert.equal(incredPlan.keyInfoD6RemovedRules.length, 16);
  assert.equal(incredPlan.baselineNeedsUpdate, true);
  assert.deepEqual(incredPlan.baselineRemovedTabKeys, ["FormCheck", "Copy of MgmtRep"]);
  assert.equal(
    stripHighDashboardCurrencyRules(incredPlan.baselineNextD6, 57).changed,
    false
  );

  // Non-Incredibble client does NOT delete Copy of MgmtRep even if present
  const otherPlan = planSpreadsheetCleanup({
    targetName: "APPTEST",
    isTemplate: false,
    sheetsMeta: makeBaseSheetsMeta({ dashRows: 1122, withFormCheck: true, withCopyMgmt: true }),
    dashboardColA: makeValidColA(),
    keyInfoD6: ORIGINAL_D6,
  });
  assert.deepEqual(
    otherPlan.tabsToDelete.map((t) => t.title),
    ["FormCheck"]
  );
});

test("Cat84 (4): planSpreadsheetCleanup fails closed on anchor/protection mismatch and is idempotent when clean", () => {
  const badAnchor = makeValidColA();
  badAnchor[53] = "Something else";
  const anchorBlocked = planSpreadsheetCleanup({
    targetName: "APPTEST",
    sheetsMeta: makeBaseSheetsMeta({ dashRows: 1122 }),
    dashboardColA: badAnchor,
    keyInfoD6: ORIGINAL_D6,
  });
  assert.match(anchorBlocked.blockedReason || "", /anchor mismatch/i);

  const protBlocked = planSpreadsheetCleanup({
    targetName: "APPTEST",
    sheetsMeta: makeBaseSheetsMeta({ dashRows: 1122, canEdit: false }),
    dashboardColA: makeValidColA(),
    keyInfoD6: ORIGINAL_D6,
  });
  assert.match(protBlocked.blockedReason || "", /requestingUserCanEdit/i);

  const trimmedD6 = stripHighDashboardCurrencyRules(ORIGINAL_D6, 57).nextValue;
  const cleanPlan = planSpreadsheetCleanup({
    targetName: "Incredibble",
    sheetsMeta: makeBaseSheetsMeta({ dashRows: 57, withFormCheck: false, withCopyMgmt: false }),
    dashboardColA: makeValidColA(),
    keyInfoD6: trimmedD6,
    baselineTabs: { KeyInfo: { values: [[], [], [], [], [], ["", "", "", trimmedD6]] } },
  });
  assert.equal(cleanPlan.blockedReason, null);
  assert.equal(cleanPlan.batchRequests.length, 0);
  assert.equal(cleanPlan.keyInfoD6Changed, false);
  assert.equal(cleanPlan.baselineNeedsUpdate, false);
});

test("Cat84 (5): regression guards for watchdog Dashboard rows <= 54 and static KeyInfo D6 templates", () => {
  assert.ok(DASH_CHECK_ROWS.length > 0);
  assert.ok(Math.max(...DASH_CHECK_ROWS) <= 54);
  assert.ok(DASH_RATIO_ROWS.size > 0);
  assert.ok(Math.max(...DASH_RATIO_ROWS) <= 54);

  const jsonPath = path.resolve(
    process.cwd(),
    "services/sheetBridge/clientKeyInfoStaticTemplate.json"
  );
  const jsonTemplate = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const jsonD6 = jsonTemplate?.values_grid?.[5]?.[3];
  const jsD6 = CLIENT_KEY_INFO_STATIC_TEMPLATE?.values_grid?.[5]?.[3];
  assert.equal(typeof jsonD6, "string");
  assert.equal(jsonD6, jsD6);
  assert.equal(stripHighDashboardCurrencyRules(jsonD6, 57).changed, false);
});

