import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  doesCashPayloadUseNbToFind,
  getAvailableCashScenarioOptions,
} from "../../utils/cashflowHorizonAndBasisHelper.js";
import { buildPortalCashPayloadFromSeries } from "../../services/metricSeriesService.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

function makeMinimalSeries({
  useTargets = "No",
  dashR6 = [],
  dashFyR6 = 0,
  nbR10 = [],
  nbR12 = [],
  nbR18 = [],
  nbR23 = [],
  nbHasAnyNb = false,
} = {}) {
  const months = Array.from({ length: 36 }, (_, i) => {
    const y = 2026 + Math.floor((3 + i) / 12);
    const m = ((3 + i) % 12) + 1;
    return { ym: `${y}-${String(m).padStart(2, "0")}` };
  });
  return {
    fyCount: 3,
    fyCalendar: { months },
    bridgeOffsetYears: 0,
    tenantKeyInfo: {
      currency_symbol: "£",
      thousands_separator: ",",
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
    },
    scopes: {
      cashflow: {
        labelsByKey: {},
        rowsByKey: {
          R4: new Array(36).fill(10000),
          R32: new Array(36).fill(0),
          R34: new Array(36).fill(10000),
          R45: new Array(36).fill(10000),
          R74: new Array(36).fill(0),
          R76: new Array(36).fill(10000),
        },
      },
      dashboard: {
        rowsByKey: { R6: dashR6 },
        fyTotalsByFy: [{ R6: dashFyR6 }],
      },
      nb_to_find: {
        rowsByKey: {
          R10: nbR10,
          R12: nbR12,
          R18: nbR18,
          R23: nbR23,
        },
      },
    },
    nbCashSeries: {
      hasAnyNb: nbHasAnyNb,
      months: months.map((m) => m.ym),
      series: {
        nb_cash_in: new Array(36).fill(0),
        nb_direct_costs_out: new Array(36).fill(0),
        nb_vat_delta: new Array(36).fill(0),
        nb_net_cash_delta: new Array(36).fill(0),
      },
    },
    inputs: {
      cashAdjustments: [],
      nbToFindRow: { use_targets: useTargets },
    },
  };
}

test("Cat163.1: doesCashPayloadUseNbToFind and getAvailableCashScenarioOptions handle explicit flags, cached series, and active nb_only adjustments", () => {
  assert.equal(doesCashPayloadUseNbToFind(null), false);
  assert.equal(doesCashPayloadUseNbToFind({}), false);

  assert.equal(
    doesCashPayloadUseNbToFind({ hasNBToFind: false, nbCashSeries: { hasAnyNb: true } }),
    false,
    "explicit hasNBToFind=false takes precedence over nbCashSeries when no nb_only adjustments exist"
  );
  assert.equal(
    doesCashPayloadUseNbToFind({ hasNBToFind: true, nbCashSeries: { hasAnyNb: false } }),
    true
  );

  // Warm cached payload without explicit hasNBToFind
  assert.equal(
    doesCashPayloadUseNbToFind({ nbCashSeries: { hasAnyNb: false, series: { nb_net_cash_delta: [0, 0] } } }),
    false
  );
  assert.equal(
    doesCashPayloadUseNbToFind({ nbCashSeries: { hasAnyNb: true } }),
    true
  );
  assert.equal(
    doesCashPayloadUseNbToFind({ nbCashSeries: { hasAnyNb: false, series: { nb_net_cash_delta: [0, 1250] } } }),
    true
  );

  // Active vs inactive/superseded nb_only adjustments
  assert.equal(
    doesCashPayloadUseNbToFind({
      hasNBToFind: false,
      adjustmentItemsByMonth: {
        "2027-01": {
          cashConfInflow: [{ pipelineScope: "nb_only", isActive: false, amount: 5000 }],
        },
      },
    }),
    false
  );
  assert.equal(
    doesCashPayloadUseNbToFind({
      hasNBToFind: false,
      adjustmentItemsByMonth: {
        "2027-01": {
          cashConfInflow: [{ pipelineScope: "nb_only", supersededByRecon: true, amount: 5000 }],
        },
      },
    }),
    false
  );
  assert.equal(
    doesCashPayloadUseNbToFind({
      hasNBToFind: false,
      adjustmentItemsByMonth: {
        "2027-01": {
          cashConfInflow: [{ pipelineScope: "nb_only", isActive: true, amount: 5000 }],
        },
      },
    }),
    true
  );

  // Selector options
  assert.deepEqual(
    getAvailableCashScenarioOptions(true).map((o) => o.key),
    ["excl_pipeline", "incl_pipeline", "incl_new_business"]
  );
  assert.deepEqual(
    getAvailableCashScenarioOptions(false).map((o) => o.key),
    ["excl_pipeline", "incl_pipeline"]
  );
});

test("Cat163.2: buildPortalCashPayloadFromSeries emits accurate hasNBToFind for non-NB, manual-NB, and target-NB clients", () => {
  const nonNbPayload = buildPortalCashPayloadFromSeries({
    series: makeMinimalSeries({ useTargets: "No" }),
    now: new Date("2026-06-15T12:00:00Z"),
  });
  assert.equal(nonNbPayload.hasNBToFind, false);

  const manualNbPayload = buildPortalCashPayloadFromSeries({
    series: makeMinimalSeries({
      useTargets: "No",
      dashR6: [0, 0, 5000],
      nbR18: [0, 0, 5000],
      nbHasAnyNb: true,
    }),
    now: new Date("2026-06-15T12:00:00Z"),
  });
  assert.equal(manualNbPayload.hasNBToFind, true);

  const targetNbPayload = buildPortalCashPayloadFromSeries({
    series: makeMinimalSeries({
      useTargets: "Yes",
      nbR10: [0, 10000],
    }),
    now: new Date("2026-06-15T12:00:00Z"),
  });
  assert.equal(targetNbPayload.hasNBToFind, true);

  const targetZeroPayload = buildPortalCashPayloadFromSeries({
    series: makeMinimalSeries({
      useTargets: "Yes",
      nbR10: [0, 0],
      nbR12: [0, 0],
      nbR18: [0, 0],
    }),
    now: new Date("2026-06-15T12:00:00Z"),
  });
  assert.equal(targetZeroPayload.hasNBToFind, false);

  const adjNbPayload = buildPortalCashPayloadFromSeries({
    series: makeMinimalSeries({ useTargets: "No" }),
    adjustmentItemsByMonth: {
      "2026-08": {
        cashConfInflow: [{ pipelineScope: "nb_only", isActive: true, amount: 2000 }],
      },
    },
    now: new Date("2026-06-15T12:00:00Z"),
  });
  assert.equal(adjNbPayload.hasNBToFind, true);
});

test("Cat163.3: CashflowView, CashRoleExtensions, and CashAdjustmentModal gate NB selector, chart elements, and modal scope option on usesNbToFind", () => {
  const cashflowSrc = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");
  const roleExtSrc = fs.readFileSync(path.join(ROOT, "components/cash/CashRoleExtensions.jsx"), "utf8");
  const modalSrc = fs.readFileSync(path.join(ROOT, "components/cash/CashAdjustmentModal.jsx"), "utf8");

  assert.ok(cashflowSrc.includes("const usesNbToFind = doesCashPayloadUseNbToFind(data);"));
  assert.ok(cashflowSrc.includes("const availableScenarioOptions = getAvailableCashScenarioOptions(usesNbToFind);"));
  assert.ok(cashflowSrc.includes("availableScenarioOptions.map("));
  assert.ok(cashflowSrc.includes('!usesNbToFind && scenarioKey === "incl_new_business" ? "incl_pipeline" : scenarioKey'));
  assert.ok(cashflowSrc.includes("...(usesNbToFind ? chartNbNums : []),"));
  assert.ok(cashflowSrc.includes("...(usesNbToFind && hasMonthlySandbox ? fullPlanBasis.closingNums : []),"));
  assert.ok(cashflowSrc.includes("{usesNbToFind && hasNewBusinessSeriesDiff && nbArea"));
  assert.ok(cashflowSrc.includes("{usesNbToFind && baselineNbPath && ("));
  assert.ok(cashflowSrc.includes("const hoverY = usesNbToFind ? Math.min(cyEx, cyIn, cyNb) : Math.min(cyEx, cyIn);"));
  assert.ok(cashflowSrc.includes("usesNbToFind={usesNbToFind}"));
  assert.ok(!cashflowSrc.includes('width: "max-content"'), "must not introduce width: max-content");

  assert.ok(roleExtSrc.includes("usesNbToFind = true"));
  assert.ok(roleExtSrc.includes("usesNbToFind={usesNbToFind}"));

  assert.ok(modalSrc.includes("usesNbToFind = true"));
  assert.ok(modalSrc.includes('{(usesNbToFind || pipelineScope === "nb_only") && ('));
  assert.ok(modalSrc.includes("Including pipeline only"));

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(cashflowSrc), false);
  assert.equal(emojiRe.test(roleExtSrc), false);
  assert.equal(emojiRe.test(modalSrc), false);
});
