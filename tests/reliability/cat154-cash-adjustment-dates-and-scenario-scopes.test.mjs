import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  compileCategoryMonthProjection,
  resolveEffectiveScenarioScope,
  normalizePortalAdjustmentItem_,
} from "../../services/cashAdjustmentsCompiler.js";
import {
  computeCashBasisSeries,
  formatCashAdjustmentDisplayMeta,
} from "../../utils/cashflowHorizonAndBasisHelper.js";
import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat154.1: compileCategoryMonthProjection excludes nb_only without triggering hasScopedSplit", () => {
  const nbOnlyItem = {
    id: "it_nb_1",
    target_row_key: "cash_incoming_adjustment",
    period_ym: "2027-01",
    pipeline_scope: "incl_only",
    effect_mode: "delta",
    amount: 12000,
    title: "NB target stretch",
    is_active: true,
    metadata: { scenarioScope: "nb_only", expectedDateYmd: "2027-01-20" },
  };
  const bothItem = {
    id: "it_both_1",
    target_row_key: "cash_incoming_adjustment",
    period_ym: "2027-01",
    pipeline_scope: "both",
    effect_mode: "delta",
    amount: 3000,
    title: "Confirmed bonus",
    is_active: true,
    metadata: { expectedDateYmd: "2027-01-08" },
  };

  assert.equal(resolveEffectiveScenarioScope(nbOnlyItem), "nb_only");
  assert.equal(resolveEffectiveScenarioScope(bothItem), "both");

  const compiled = compileCategoryMonthProjection({
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2027-01",
    activeItems: [bothItem, nbOnlyItem],
  });

  assert.equal(compiled.hasScopedSplit, false, "nb_only alone must not create secondary row split");
  assert.equal(compiled.secondary, null);
  assert.equal(compiled.primary.numeric_value, 3000, "primary row must only include non-nb_only items");

  const normPortal = normalizePortalAdjustmentItem_(nbOnlyItem);
  assert.equal(normPortal.pipelineScope, "nb_only");
  assert.equal(normPortal.expectedDateYmd, "2027-01-20");

  const disp = formatCashAdjustmentDisplayMeta(normPortal);
  assert.ok(disp.sourceBadge.includes("20-Jan-27"), `expected formatted date in badge, got: ${disp.sourceBadge}`);
});

test("Cat154.2: computeCashBasisSeries applies nb_only strictly to full_plan* and keeps high_prob scoped deltas consistent", () => {
  const slicedData = {
    rollingMonthKeys: ["2027-01", "2027-02"],
    treasuryMeta: {
      highConfidencePipelineByYm: {
        "2027-01": { cashIn: 5000, directCostsOut: -1000, netDelta: 4000 },
        "2027-02": { cashIn: 0, directCostsOut: 0, netDelta: 0 },
      },
    },
    nbCashSeries: {
      months: ["2027-01", "2027-02"],
      series: {
        nb_cash_in: [10000, 0],
        nb_direct_costs_out: [-2000, 0],
        nb_vat_delta: [0, 0],
        nb_net_cash_delta: [8000, 0],
      },
    },
    adjustmentItemsByMonth: {
      "2027-01": {
        cashConfInflow: [
          {
            id: "a_excl",
            amount: 1000,
            effectMode: "delta",
            pipelineScope: "excl_only",
            isActive: true,
          },
          {
            id: "a_incl",
            amount: 2500,
            effectMode: "delta",
            pipelineScope: "incl_only",
            isActive: true,
          },
          {
            id: "a_nb",
            amount: 4000,
            effectMode: "delta",
            pipelineScope: "nb_only",
            isActive: true,
          },
        ],
      },
    },
  };

  // Base excl includes excl_only (+1000) -> net 1000, closing 1000
  // Base incl includes incl_only (+2500) -> net 5500, closing 5500 (say weighted pipe +3000)
  const baseArgs = {
    slicedData,
    exclOpeningNums: [0, 1000],
    exclNetNums: [1000, 0],
    exclClosingNums: [1000, 1000],
    inclOpeningNums: [0, 5500],
    inclNetNums: [5500, 0],
    inclClosingNums: [5500, 5500],
    hasActualClosingForLatest: false,
  };

  const hp = computeCashBasisSeries({ ...baseArgs, basisKey: "high_prob" });
  // high_prob = excl(1000) + hpDelta(4000) + (inclOnly(2500) - exclOnly(1000)) = 6500
  assert.equal(hp.netNums[0], 6500);
  assert.equal(hp.closingNums[0], 6500);
  assert.equal(hp.closingNums[1], 6500);
  assert.ok(hp.extraRows.some((r) => r.label === "Pipeline-scoped forecast adjustments"));

  const fpWeighted = computeCashBasisSeries({ ...baseArgs, basisKey: "full_plan", pipelineBasisKey: "weighted" });
  // full_plan weighted = incl(5500) + nbDelta(8000) + nbOnly(4000) = 17500
  assert.equal(fpWeighted.netNums[0], 17500);
  assert.equal(fpWeighted.closingNums[0], 17500);
  assert.ok(fpWeighted.extraRows.some((r) => r.label === "New business forecast adjustments"));

  const fpHp = computeCashBasisSeries({ ...baseArgs, basisKey: "full_plan_high_prob", pipelineBasisKey: "high_prob" });
  // full_plan_high_prob = hp(6500) + nbDelta(8000) + nbOnly(4000) = 18500
  assert.equal(fpHp.netNums[0], 18500);
  assert.equal(fpHp.closingNums[0], 18500);
  assert.ok(fpHp.extraRows.some((r) => r.label === "New business forecast adjustments"));
});

test("Cat154.3: compileWeeklyCashflowModel places exact dates, supports intra-month shifts, and scopes nb_only", () => {
  const cashAdjustmentItems = [
    {
      id: "shift_from",
      period_ym: "2027-01",
      target_row_key: "cash_incoming_adjustment",
      pipeline_scope: "both",
      effect_mode: "delta",
      amount: -5000,
      title: "Receipt delayed within Jan",
      is_active: true,
      metadata: { expectedDateYmd: "2027-01-05" },
    },
    {
      id: "shift_to",
      period_ym: "2027-01",
      target_row_key: "cash_incoming_adjustment",
      pipeline_scope: "both",
      effect_mode: "delta",
      amount: 5000,
      title: "Receipt delayed within Jan",
      is_active: true,
      metadata: { expectedDateYmd: "2027-01-25" },
    },
    {
      id: "rec_last",
      period_ym: "2027-02",
      target_row_key: "other_expenses_adjustment",
      pipeline_scope: "both",
      effect_mode: "delta",
      amount: -1200,
      title: "Month-end lease",
      is_active: true,
      metadata: { dayOfMonth: "last" },
    },
    {
      id: "nb_item",
      period_ym: "2027-01",
      target_row_key: "cash_incoming_adjustment",
      pipeline_scope: "incl_only",
      effect_mode: "delta",
      amount: 7500,
      title: "NB-only receipt",
      is_active: true,
      metadata: { scenarioScope: "nb_only", expectedDateYmd: "2027-01-18" },
    },
  ];

  const baseInput = {
    todayYmd: "2027-01-01",
    openingBalance: 10000,
    cashAdjustmentItems,
  };

  const confirmedModel = compileWeeklyCashflowModel({ ...baseInput, basisKey: "confirmed" });
  const weightedModel = compileWeeklyCashflowModel({ ...baseInput, basisKey: "weighted" });
  const fullPlanModel = compileWeeklyCashflowModel({ ...baseInput, basisKey: "full_plan_weighted" });

  const allConfirmedEvents = confirmedModel.weeks.flatMap((w) => w.items);
  const allWeightedEvents = weightedModel.weeks.flatMap((w) => w.items);
  const allFullPlanEvents = fullPlanModel.weeks.flatMap((w) => w.items);

  assert.equal(allConfirmedEvents.find((e) => e.id === "adj_shift_from")?.dateYmd, "2027-01-05");
  assert.equal(allConfirmedEvents.find((e) => e.id === "adj_shift_to")?.dateYmd, "2027-01-25");
  assert.equal(allConfirmedEvents.find((e) => e.id === "adj_rec_last")?.dateYmd, "2027-02-28");

  assert.equal(allConfirmedEvents.find((e) => e.id === "adj_nb_item"), undefined);
  assert.equal(allWeightedEvents.find((e) => e.id === "adj_nb_item"), undefined);
  const nbEvt = allFullPlanEvents.find((e) => e.id === "adj_nb_item");
  assert.ok(nbEvt, "nb_only adjustment must appear in full_plan_weighted");
  assert.equal(nbEvt.dateYmd, "2027-01-18");
  assert.equal(nbEvt.subLabel, "Adjustment (18-Jan-27)");
});

test("Cat154.4: CashAdjustmentModal & CashAdjustmentsDrawer enforce updated scopes, dates, checkbox removal, and drawer toggle", () => {
  const modalSrc = fs.readFileSync(path.join(ROOT, "components/cash/CashAdjustmentModal.jsx"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(ROOT, "components/cash/CashAdjustmentsDrawer.jsx"), "utf8");

  assert.ok(modalSrc.includes("Applies to scenarios"));
  assert.ok(modalSrc.includes("Including new business only"));
  assert.ok(modalSrc.includes("Including pipeline &amp; new business"));
  assert.ok(modalSrc.includes("Excluding pipeline only"));
  assert.ok(modalSrc.includes("Expected date ("));
  assert.ok(modalSrc.includes("Move from date ("));
  assert.ok(modalSrc.includes("Move to date ("));
  assert.ok(modalSrc.includes("Day of month"));
  assert.ok(modalSrc.includes("Last day of month"));
  assert.ok(!modalSrc.includes("Include in live cashflow forecast"), "live checkbox should be removed from modal");

  assert.ok(drawerSrc.includes("Including new business only"));
  assert.ok(drawerSrc.includes("Including pipeline &amp; new business"));
  assert.ok(drawerSrc.includes("Excluding pipeline only"));
  assert.ok(drawerSrc.includes("formatPulseDateDmy(it.expectedDateYmd)"));
  assert.ok(drawerSrc.includes("toggle_active"), "Pause/Enable toggle must stay in drawer");

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(modalSrc), false, "no decorative emojis in CashAdjustmentModal");
  assert.equal(emojiRe.test(drawerSrc), false, "no decorative emojis in CashAdjustmentsDrawer");
});
