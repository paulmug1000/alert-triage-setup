import test from "node:test";
import assert from "node:assert/strict";

import { compileRetainerContractTimeline } from "../../utils/retainerLifecycleEngine.js";
import { computeScheduledBookedTotalsForJob } from "../../utils/bookingAdjustmentsEngine.js";
import {
  isOverridableJobCostingDefaultFormula_,
  isJobCostingFormulaColumnFormula_,
} from "../../services/formulaOverrideHelper.js";
import {
  isWave10GrossAutoColKFormula,
  isWave10GrossEquivColNFormula,
} from "../../services/sheetBridge/wave10SheetFormulas.js";
import { valuesAreDifferent_ } from "../../services/nativeCrmAutomatorService.js";
import { consolidateSingletonAlertCandidates } from "../../services/relationalAlertsIdentityService.js";
import {
  buildBlankPoolRowMoveRequest,
  normalizeJobTabStructuralOpForPool,
} from "../../services/sheetBridge/sheetBridgeStructuralRowPool.js";
import { computeInlineStringDiffSegments } from "../../components/triage/triageFieldDiffUtils.js";
import {
  compileSearchQuery,
  matchesCompiledSearchQuery,
  findSearchHighlightRanges,
} from "../../utils/searchHelpers.js";
import { normalizeOutgoingGridValue } from "../../utils/portalGridHelpers.js";
import { parseMoney } from "../../utils/formatMoney.js";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const WAVE10_TKI = {
  use_direct_contractor_costs: "Yes",
  use_direct_passthrough_costs: "Yes",
  job_costing_pct: 0.5,
  revenue_or_income_mode: "Revenue",
  key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
};

const LEGACY_TKI = {
  use_direct_contractor_costs: "No",
  use_direct_passthrough_costs: "No",
  job_costing_pct: 0,
  revenue_or_income_mode: "Revenue",
  key_info_extra: {},
};

test("Cat281.1 — Wave 10 bookings & retainer timeline deduct only pass-through costs from income", () => {
  const baseJob = {
    id: "j-w10-book",
    job_type: "Retainer",
    start_date: "2026-04-01",
    end_date: "2026-06-30",
    revenue: 10000,
    direct_costs: 4000,
    jc_contractor_costs: 2500,
    jc_external_costs: 1500,
  };

  const w10Booked = computeScheduledBookedTotalsForJob({
    job: baseJob,
    tenantKeyInfo: WAVE10_TKI,
    asOfDate: "2026-04-01",
  });
  assert.equal(w10Booked.monthlyIncome, 8500);
  assert.equal(w10Booked.income, 25500);

  const legacyBooked = computeScheduledBookedTotalsForJob({
    job: baseJob,
    tenantKeyInfo: LEGACY_TKI,
    asOfDate: "2026-04-01",
  });
  assert.equal(legacyBooked.monthlyIncome, 6000);
  assert.equal(legacyBooked.income, 18000);

  const timeline = compileRetainerContractTimeline({
    series: {
      id: "ser-1",
      start_date: "2026-04-01",
      end_date: "2026-05-31",
      base_revenue: 10000,
      base_direct_costs: 4000,
      base_contractor_costs: 2500,
      base_passthrough_costs: 1500,
      billing_interval_months: 1,
    },
    job: baseJob,
    existingPeriods: [],
    invoices: [],
    expenses: [],
    todayYm: "2026-04",
  });
  assert.equal(timeline.periods.length, 2);
  assert.equal(timeline.periods[0].monthlyRevenue, 10000);
  assert.equal(timeline.periods[0].monthlyDirectCosts, 4000);
});

test("Cat281.2 — formulaOverrideHelper accepts both N(Q) and clamped MAX(0,N(Q)) Wave 10 formulas", () => {
  const kLegacy = '=IF(AG5="","",MAX(0,AG5-N(Q5))*KeyInfo!$D$12)';
  const kClamped = '=IF(AG5="","",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)';
  const nLegacy = '=IF(OR(AG5="",KeyInfo!$D$12=0),"",MAX(0,AG5-N(Q5))*KeyInfo!$D$12)';
  const nClamped = '=IF(OR(AG5="",KeyInfo!$D$12=0),"",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)';

  assert.equal(isOverridableJobCostingDefaultFormula_("Confirmed", 10, kLegacy, true), true);
  assert.equal(isOverridableJobCostingDefaultFormula_("Confirmed", 10, kClamped, true), true);
  assert.equal(isJobCostingFormulaColumnFormula_("K", kClamped, "Confirmed"), true);
  assert.equal(isJobCostingFormulaColumnFormula_("N", nLegacy, "Confirmed"), true);
  assert.equal(isJobCostingFormulaColumnFormula_("N", nClamped, "Confirmed"), true);
  assert.equal(isOverridableJobCostingDefaultFormula_("Confirmed", 10, "=BY5+10", true), false);

  assert.equal(isWave10GrossAutoColKFormula('=IF(AG5="","",AG5*KeyInfo!$D$12)'), true);
  assert.equal(isWave10GrossAutoColKFormula(kLegacy), true);
  assert.equal(isWave10GrossAutoColKFormula(kClamped), false);
  assert.equal(isWave10GrossAutoColKFormula("=BY5"), false);

  assert.equal(isWave10GrossEquivColNFormula('=IF(OR(AG5="",KeyInfo!$D$12=0),"",AG5*KeyInfo!$D$12)'), true);
  assert.equal(isWave10GrossEquivColNFormula(nLegacy), true);
  assert.equal(isWave10GrossEquivColNFormula(nClamped), false);
  assert.equal(isWave10GrossEquivColNFormula("=BY5"), false);
});

test("Cat281.3 — valuesAreDifferent_ distinguishes serial-date mode vs numericOnly mode", () => {
  assert.equal(valuesAreDifferent_(46322, 46322.5), false);
  assert.equal(valuesAreDifferent_("17-Jun-26", 46190.98, "Europe/London"), false);
  assert.equal(valuesAreDifferent_(46322, 46322.5, "Europe/London", { numericOnly: true }), true);
  assert.equal(valuesAreDifferent_(1000, 1000.001, "Europe/London", { numericOnly: true }), false);
});

test("Cat281.4 — consolidateSingletonAlertCandidates ranks unsorted handled state and marks _consolidatedDirty", () => {
  const canonicalRow = {
    id: "alert-canonical",
    subject_key: "cash_dip:client",
    status: "active",
    first_seen_at: "2026-12-01T10:00:00.000Z",
    last_seen_at: "2026-12-10T10:00:00.000Z",
    history: [],
  };
  const legacyIgnoredRow = {
    id: "alert-legacy",
    subject_key: "cash_dip:client:legacy_hash",
    status: "ignored",
    ignore_reason: "Already mitigated",
    first_seen_at: "2026-11-20T10:00:00.000Z",
    last_seen_at: "2026-12-05T10:00:00.000Z",
    history: [],
  };

  const { winner, extraSuperseded } = consolidateSingletonAlertCandidates({
    alertType: "sub_zero_cash_dip",
    canonicalSubjectKey: "cash_dip:client",
    candidates: [canonicalRow, legacyIgnoredRow],
    nowIso: "2026-12-31T12:00:00.000Z",
  });

  assert.equal(winner.subject_key, "cash_dip:client");
  assert.equal(winner.status, "ignored");
  assert.equal(winner.ignore_reason, "Already mitigated");
  assert.equal(winner._consolidatedDirty, true);
  assert.equal(extraSuperseded.length, 1);
  assert.equal(extraSuperseded[0].id, "alert-legacy");
});

test("Cat281.5 — sheetBridgeStructuralRowPool converts mid-sheet insert/delete to moveDimension", () => {
  const poolMove = buildBlankPoolRowMoveRequest({
    tabName: "Confirmed",
    sheetId: 42,
    destStartIndex0: 10,
    count: 2,
    maxActiveRow1: 50,
    sheetRowCount: 5002,
  });
  assert.ok(poolMove.moveDimension);
  assert.ok(poolMove.moveDimension.source.endIndex <= 5001);
  assert.equal(poolMove.moveDimension.destinationIndex, 10);

  const normIns = normalizeJobTabStructuralOpForPool({
    op: {
      tabName: "Confirmed",
      rawReq: { insertDimension: { range: { sheetId: 1, dimension: "ROWS", startIndex: 10, endIndex: 12 } } },
    },
    rewrittenReq: {
      insertDimension: { range: { sheetId: 42, dimension: "ROWS", startIndex: 10, endIndex: 12 } },
    },
    realGid: 42,
    curRows: 1000,
    lastPopulatedRow0: 50,
    calcTabMeta: { sheetId: 43, rowCount: 1050 },
  });
  assert.equal(normIns.nextCurRows, 1000);
  assert.ok(normIns.requests.every((r) => !r.insertDimension));
  assert.ok(normIns.requests.some((r) => r.moveDimension?.source?.endIndex === 999 && r.moveDimension.destinationIndex === 10));

  const normDel = normalizeJobTabStructuralOpForPool({
    op: {
      tabName: "Confirmed",
      rawReq: { deleteDimension: { range: { sheetId: 1, dimension: "ROWS", startIndex: 10, endIndex: 12 } } },
    },
    rewrittenReq: {
      deleteDimension: { range: { sheetId: 42, dimension: "ROWS", startIndex: 10, endIndex: 12 } },
    },
    realGid: 42,
    curRows: 1000,
    lastPopulatedRow0: 50,
    calcTabMeta: { sheetId: 43, rowCount: 1050 },
  });
  assert.equal(normDel.nextCurRows, 1000);
  assert.ok(normDel.requests.every((r) => !r.deleteDimension));
  assert.ok(normDel.requests.some((r) => Boolean(r.moveDimension)));
});

test("Cat281.6 — computeInlineStringDiffSegments preserves UTF-16 surrogate pairs", () => {
  const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  const d1 = computeInlineStringDiffSegments("GC \uD83D\uDE80 Alpha", "GC \uD83D\uDE80 Beta");
  assert.equal(d1.hasDiff, true);
  assert.equal(hasLoneSurrogate(d1.prefix), false);
  assert.equal(hasLoneSurrogate(d1.aMid), false);
  assert.equal(hasLoneSurrogate(d1.bMid), false);
  assert.equal(hasLoneSurrogate(d1.suffix), false);
  assert.equal(`${d1.prefix}${d1.aMid}${d1.suffix}`, "GC \uD83D\uDE80 Alpha");
  assert.equal(`${d1.prefix}${d1.bMid}${d1.suffix}`, "GC \uD83D\uDE80 Beta");

  const d2 = computeInlineStringDiffSegments("Item \uD83C\uDD70", "Item \uD83C\uDD71");
  assert.equal(d2.hasDiff, true);
  assert.equal(hasLoneSurrogate(d2.prefix), false);
  assert.equal(hasLoneSurrogate(d2.aMid), false);
  assert.equal(hasLoneSurrogate(d2.bMid), false);
  assert.equal(hasLoneSurrogate(d2.suffix), false);
  assert.equal(d2.aMid, "\uD83C\uDD70");
  assert.equal(d2.bMid, "\uD83C\uDD71");
});

test("Cat281.7 — searchHelpers freezes cache, matches EUR/negative amounts, maps Unicode highlights, and rejects disallowed formulas", () => {
  const q1 = compileSearchQuery("Alpha Beta");
  assert.equal(Object.isFrozen(q1), true);
  assert.equal(Object.isFrozen(q1.tokens), true);

  assert.equal(matchesCompiledSearchQuery(["Acme invoice"], compileSearchQuery("-€1,250.50"), { numericAmounts: [-1250.5] }), true);
  assert.equal(matchesCompiledSearchQuery(["Acme invoice"], compileSearchQuery("€1250.50"), { numericAmounts: [1250.5] }), true);

  const uniText = "\u0130STANBUL Phase 2";
  const ranges = findSearchHighlightRanges(uniText, "phase");
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0][0] >= 0 && ranges[0][1] <= uniText.length);
  assert.equal(uniText.slice(ranges[0][0], ranges[0][1]), "Phase");

  assert.deepEqual(
    normalizeOutgoingGridValue("=100+200", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowFormula: false }),
    { valid: false }
  );
  assert.deepEqual(
    normalizeOutgoingGridValue("=100+200", { thousandsSeparator: ",", parseMoneyFn: parseMoney, allowFormula: true }),
    { valid: true, numeric: NaN, isFormula: true, raw: "=100+200" }
  );
});

test("Cat281.8 — in-memory Supabase strictSeedSchema and allocate_supplier_bill_tx Migration 0098 parity", async () => {
  assert.throws(
    () =>
      createInMemorySupabase(
        { clients: [{ id: makeSyntheticUuid(28101), client_name: "Bad", nonexistent_col: 1 }] },
        { strictSchema: true, strictSeedSchema: true }
      ),
    /nonexistent_col does not exist/
  );
  assert.throws(
    () =>
      createInMemorySupabase(
        { pulse_cash_adjustments: [{ id: makeSyntheticUuid(28102), client_id: makeSyntheticUuid(28101), section_key: "cash" }] },
        { strictSchema: true, strictSeedSchema: true }
      ),
    /23514/
  );

  const clientId = makeSyntheticUuid(28110);
  const billId = makeSyntheticUuid(28111);
  const jobId = makeSyntheticUuid(28112);
  const expId = makeSyntheticUuid(28113);
  const sb = createInMemorySupabase(
    {
      accounting_direct_costs: [{ id: billId, client_id: clientId, client_name: "W10 Co", net_amount: 100 }],
      pulse_jobs: [{ id: jobId, client_id: clientId, client_name: "W10 Co", tab_type: "confirmed", direct_costs: 0, jc_contractor_costs: 0, jc_external_costs: 0 }],
    },
    { strictSchema: true, strictSeedSchema: true }
  );

  const { error } = await sb.rpc("allocate_supplier_bill_tx", {
    p_client_id: clientId,
    p_accounting_direct_cost_id: billId,
    p_del_job_exp_ids: [],
    p_del_contr_ids: [],
    p_clear_prev_allocs: true,
    p_max_abs_net_gbp: 100,
    p_job_expenses: [
      {
        id: expId,
        client_name: "W10 Co",
        job_id: jobId,
        amount: 100,
        cost_category: "contractor",
        original_received_date: "2026-12-01",
        field_notes: { amount: "Allocated from split bill" },
      },
    ],
    p_contractor_entries: [],
    p_job_budget_patches: [{ id: jobId, direct_costs: 100, jc_contractor_costs: "", jc_external_costs: "" }],
    p_overhead_patches: [],
    p_touched_contractor_months: [],
    p_allocations: [],
  });
  assert.equal(error, null, error?.message || "");

  const { data: savedExps } = await sb.from("pulse_job_expenses").select("*").eq("client_id", clientId);
  assert.equal(savedExps.length, 1);
  assert.deepEqual(savedExps[0].field_notes, { amount: "Allocated from split bill" });
  assert.equal(savedExps[0].original_received_date, "2026-12-01");

  const { data: savedJob } = await sb.from("pulse_jobs").select("direct_costs, jc_contractor_costs, jc_external_costs").eq("id", jobId).single();
  assert.equal(savedJob.direct_costs, 100);
  assert.equal(savedJob.jc_contractor_costs, null);
  assert.equal(savedJob.jc_external_costs, null);
});
