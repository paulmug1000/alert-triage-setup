import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  normalizeJobCostingPct,
  parseJobCostingPctInput,
  formatJobCostingPctDisplay,
} from "../../services/calcEngine/wave10DirectCostsVersion.js";
import { formatFleetJobCostingPercentCanonical } from "../../utils/fleetClientSettingsCatalog.js";
import { resolveDirectCostsUiState, computeAutoContractorCost } from "../../utils/directCostsUiVisibility.js";
import {
  normalizeScenarioYearAdjs,
  normalizeScenarioAdjsByYear,
  resolveScenarioDualFlags,
  filterJobExpensesForBucket,
} from "../../utils/scenarioDualDirectCostsHelper.js";
import { redactScenarioRowForUser } from "../../services/portalScenariosService.js";
import { applyClearedBillBudgetFormulas } from "../../services/directCostsV2JobReadWriteHelpers.js";
import { buildFixedPoolTailExpansionRequests, normalizeJobTabStructuralOpForPool } from "../../services/sheetBridge/sheetBridgeStructuralRowPool.js";
import { PulseMath, DeepDiveEngine } from "../../services/deepDiveHelper.js";
import { buildDeepDiveData } from "../../services/deepDiveBuilderAndScenariosHelper.js";
import { resolveRetainerCommissionPassthroughCosts } from "../../services/commissionsScheduleEngine.js";
import { normalizeCrmOverrideScalarValue } from "../../services/crmOverridesService.js";
import { parseAnyJobDateToSerial, resolveJobDisplayDates } from "../../utils/pipelineDateShiftHelpers.js";
import { parsePortalJobsFromFormattedRows } from "../../services/relationalJobsReadAndParityService.js";

const APP_ROOT = process.cwd();

test("cat283 #1: pre-Wave-10 saved scenarios hydrate passthrough 12-month vectors without crashing", () => {
  const legacyCfg = {
    adjsByYear: {
      1: {
        nbChecked: [true, false],
        rev: [100],
        delStaff: [200],
        delExp: [50],
        nonDelStaff: [0],
        nonDelExp: [10],
      },
    },
  };
  const norm = normalizeScenarioAdjsByYear(legacyCfg.adjsByYear);
  assert.equal(norm[1].passthrough.length, 12);
  assert.ok(norm[1].passthrough.every((v) => v === 0));
  assert.equal(norm[1].rev[0], 100);
  assert.equal(normalizeScenarioYearAdjs(null).passthrough.length, 12);

  const redactedAdmin = redactScenarioRowForUser(
    { id: "s1", name: "Old", config: legacyCfg },
    { role: "Admin", isAdmin: true }
  );
  assert.equal(redactedAdmin.config.adjsByYear[1].passthrough.length, 12);
  const redactedSenior = redactScenarioRowForUser(
    { id: "s2", name: "Old", config: legacyCfg },
    { role: "Senior (Restricted)", isAdmin: false }
  );
  assert.equal(redactedSenior.config.adjsByYear[1].passthrough.length, 12);
});

test("cat283 #2 & #21: migration 0100 & in-memory allocate_supplier_bill_tx persist formulas, signed net, and 6 FK checks", async () => {
  const migSql = fs.readFileSync(
    path.join(APP_ROOT, "supabase/migrations/0100_allocate_supplier_bill_tx_formulas_and_signed_net.sql"),
    "utf8"
  );
  assert.match(migSql, /field_formulas\s*=/);
  assert.match(migSql, /semantic_formulas\s*=/);
  assert.match(migSql, /custom_formulas\s*=/);
  assert.match(migSql, /raw_scalars\s*=/);
  assert.match(migSql, /ABS\(v_existing_alloc_sum\s*\+\s*v_new_alloc_sum\)/);
  assert.match(migSql, /SET search_path = public, pg_temp/);
  assert.match(migSql, /REVOKE ALL ON FUNCTION public\.allocate_supplier_bill_tx/);

  const cleared = applyClearedBillBudgetFormulas(
    {
      id: "j1",
      field_formulas: { jc_contractor_costs: "=IF(AG2=\"\",\"\",AG2*0.5)", other: "=1+1" },
      semantic_formulas: { jc_contractor_costs: "=...", _computed: { jc_contractor_costs: 500 }, _exact: { jc_contractor_costs: 500 } },
      custom_formulas: { "0:10": "=IF(AG2=\"\",\"\",AG2*0.5)", "0:33": "=N(K2)+N(Q2)" },
      raw_scalars: { "10": 500, "33": 500 },
    },
    {},
    {
      clearFormulaKeys: ["jc_contractor_costs", "direct_costs"],
      nextContr: 800,
      nextPt: null,
      nextDc: 800,
      patch: { id: "j1", direct_costs: 800, jc_contractor_costs: 800, jc_external_costs: null },
    }
  );
  assert.equal(cleared.field_formulas.jc_contractor_costs, undefined);
  assert.equal(cleared.field_formulas.other, "=1+1");
  assert.equal(cleared.custom_formulas["0:10"], undefined);
  assert.equal(cleared.custom_formulas["0:33"], undefined);
  assert.equal(cleared.semantic_formulas._computed.jc_contractor_costs, undefined);
  assert.equal(cleared.raw_scalars["10"], 800);
  assert.equal(cleared.raw_scalars["33"], 800);

  const c1 = "11111111-1111-4111-8111-111111111111";
  const c2 = "22222222-2222-4222-8222-222222222222";
  const billId = "33333333-3333-4333-8333-333333333333";
  const job1 = "44444444-4444-4444-8444-444444444444";
  const job2 = "55555555-5555-4555-8555-555555555555";
  const outg2 = "66666666-6666-4666-8666-666666666666";

  const sb = createInMemorySupabase({
    accounting_direct_costs: [{ id: billId, client_id: c1, net_amount: 800 }],
    pulse_jobs: [
      { id: job1, client_id: c1, direct_costs: 500, jc_contractor_costs: 500, custom_formulas: { "0:10": "=auto" } },
      { id: job2, client_id: c2, direct_costs: 100 },
    ],
    pulse_outgoing_items: [{ id: outg2, client_id: c2, section: "contractor" }],
  });

  // Mixed-sign +1000 / -200 on an 800 net bill succeeds and persists cleared custom_formulas
  const okRes = await sb.rpc("allocate_supplier_bill_tx", {
    p_client_id: c1,
    p_accounting_direct_cost_id: billId,
    p_max_abs_net_gbp: 800,
    p_allocations: [
      { target_domain: "job_expense", net_amount: 1000 },
      { target_domain: "job_expense", net_amount: -200 },
    ],
    p_job_budget_patches: [{ ...cleared, id: job1 }],
  });
  assert.equal(okRes.error, null);
  const updatedJob = sb.__getRows("pulse_jobs").find((r) => r.id === job1);
  assert.equal(updatedJob.direct_costs, 800);
  assert.equal(updatedJob.custom_formulas["0:10"], undefined);

  // Cross-tenant job_id rejected
  const crossJob = await sb.rpc("allocate_supplier_bill_tx", {
    p_client_id: c1,
    p_accounting_direct_cost_id: billId,
    p_job_expenses: [{ job_id: job2, amount: 100 }],
  });
  assert.match(crossJob.error?.message || "", /Cross-tenant or missing job_id/);

  // Cross-tenant outgoing_item_id in allocations rejected
  const crossOutg = await sb.rpc("allocate_supplier_bill_tx", {
    p_client_id: c1,
    p_accounting_direct_cost_id: billId,
    p_allocations: [{ target_domain: "outgoing_overhead", outgoing_item_id: outg2, net_amount: 100 }],
  });
  assert.match(crossOutg.error?.message || "", /Cross-tenant or missing outgoing_item_id/);
});

test("cat283 #3: fixed-pool tail expansion restores occupied final row and seeds ConfCalcs formulas cols >= 108", () => {
  const exp = buildFixedPoolTailExpansionRequests({
    realGid: 10,
    curRows: 1000,
    neededRows: 1015,
    calcTabMeta: { sheetId: 20, rowCount: 1020 },
    isLastRowOccupied: true,
    calcMaxColCount: 280,
  });
  assert.ok(exp.requests.some((r) => r.insertDimension?.range?.sheetId === 10 && r.insertDimension.range.startIndex === 999));
  assert.ok(exp.requests.some((r) => r.copyPaste?.source?.sheetId === 10 && r.copyPaste.source.startRowIndex === 1014 && r.copyPaste.destination.startRowIndex === 999));
  assert.ok(exp.requests.some((r) => r.repeatCell?.range?.sheetId === 10 && r.repeatCell.range.startRowIndex === 1014));
  const calcPaste = exp.requests.find((r) => r.copyPaste?.source?.sheetId === 20);
  assert.ok(calcPaste, "ConfCalcs/PipeCalcs formula copyPaste must be emitted");
  assert.equal(calcPaste.copyPaste.pasteType, "PASTE_FORMULA");
  assert.equal(calcPaste.copyPaste.source.startColumnIndex, 108);
  assert.deepEqual(exp.formulaSeedRange, { startIndex: 1000, endIndex: 1015 });

  const norm = normalizeJobTabStructuralOpForPool({
    op: { tabName: "Pipeline", req: { insertDimension: { range: { dimension: "ROWS", startIndex: 1000, endIndex: 1010 } } } },
    rewrittenReq: { insertDimension: { range: { sheetId: 10, dimension: "ROWS", startIndex: 1000, endIndex: 1010 } } },
    realGid: 10,
    curRows: 1000,
    lastPopulatedRow0: 999,
    calcTabMeta: { sheetId: 20, rowCount: 1000 },
  });
  assert.deepEqual(norm.preMoveFormulaSeedRanges, [{ startIndex: 1000, endIndex: 1010 }]);
});

test("cat283 #4: supabaseBackupService ALLOWED_TENANT_KEY_INFO_FIELDS includes Wave 10 columns", () => {
  const src = fs.readFileSync(path.join(APP_ROOT, "services/supabaseBackupService.js"), "utf8");
  assert.match(src, /"use_direct_contractor_costs"/);
  assert.match(src, /"use_direct_passthrough_costs"/);
  assert.match(src, /"job_costing_pct"/);
});

test("cat283 #5: jobCostingPct > 100% (1.0..10.0) ratios and unsuffixed strings parse/format consistently", () => {
  assert.equal(parseJobCostingPctInput("125%"), 1.25);
  assert.equal(normalizeJobCostingPct(1.25), 1.25);
  assert.equal(normalizeJobCostingPct("1.25"), 1.25);
  assert.equal(normalizeJobCostingPct("50"), 0.5);
  assert.equal(formatJobCostingPctDisplay(1.25), "125%");
  assert.equal(formatJobCostingPctDisplay("50"), "50%");
  assert.equal(formatFleetJobCostingPercentCanonical(1.25), "125%");
  assert.equal(formatFleetJobCostingPercentCanonical("125%"), "125%");
  assert.equal(formatFleetJobCostingPercentCanonical("50"), "50%");
  assert.equal(computeAutoContractorCost(1000, 200, 1.25, false, true), 1000);
  assert.equal(computeAutoContractorCost(1000, 200, "50", false, true), 400);
  const ui = resolveDirectCostsUiState({ isDualDirectCostsV2: true, useDirectContractorCosts: true, jobCostingPct: 1.25 });
  assert.equal(ui.useContr, true);
});

test("cat283 #6 & #7: Wave 10 per-bucket external links and net-of-passthrough formula in externalSheetLinksService", () => {
  const sectionSrc = fs.readFileSync(
    path.join(APP_ROOT, "components/portal/jobs/PortalJobDirectCostsSection.jsx"),
    "utf8"
  );
  assert.match(sectionSrc, /onOpenExternalFieldLink\("directContractorCosts"/);
  assert.match(sectionSrc, /onOpenExternalFieldLink\("directPassthroughCosts"/);
  assert.doesNotMatch(sectionSrc, /onOpenExternalFieldLink\("directCosts"/);

  const svcSrc = fs.readFileSync(path.join(APP_ROOT, "services/externalSheetLinksService.js"), "utf8");
  assert.match(svcSrc, /Math\.max\(0,\s*\(Number\(rev\)\s*\|\|\s*0\)\s*-\s*Math\.max\(0,\s*Number\(pt\)\s*\|\|\s*0\)\)\s*\*\s*linkDcCfg\.jobCostingPct/);
  assert.match(svcSrc, /Math\.max\(0,\s*effRev\s*-\s*Math\.max\(0,\s*Number\(res\.value\)\s*\|\|\s*0\)\)\s*\*\s*cDc\.jobCostingPct/);
});

test("cat283 #8, #9, #10, #19: Deep-Dive dual flags, null rate tiers, FX, untagged expense routing, and title", () => {
  const flags = resolveScenarioDualFlags({ isDualDirectCostsV2: true, useDirectContractorCosts: false, jobCostingPct: 0.5 }, null, true);
  assert.equal(flags.useContr, true);

  const untagged = [{ desc: "Bill", amount: 100 }];
  assert.equal(filterJobExpensesForBucket(untagged, "contractor", "contractor").length, 1);
  assert.equal(filterJobExpensesForBucket(untagged, "passthrough", "contractor").length, 0);
  assert.equal(filterJobExpensesForBucket(untagged, "contractor", "passthrough").length, 0);
  assert.equal(filterJobExpensesForBucket(untagged, "passthrough", "passthrough").length, 1);

  const retJob = {
    type: "Confirmed",
    projectRetainer: "Retainer",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    revenue: 10000,
    directCosts: 4000,
    fxMult: 1.5,
    isDualDirectCostsV2: true,
    useDirectContractorCosts: true,
    useDirectPassthroughCosts: true,
    retainerRateTiers: [
      { effective_from_ym: "2026-01", monthly_revenue: 10000, monthly_direct_costs: 4000, monthly_contractor_costs: null, monthly_passthrough_costs: null },
    ],
  };
  const tierDc = PulseMath.calcMonthly(retJob, new Date(2026, 2, 1), "contractorCosts", false, false, true, "EvenByMonth", ",", { isWave10: true, isRevMode: true, useContr: true, usePt: true, jobCostingPct: 0 });
  assert.equal(tierDc, 6000);

  const ptKeyData = {
    isDualDirectCostsV2: true,
    useDirectContractorCosts: false,
    useDirectPassthroughCosts: true,
    mode: "Revenue",
    directCostsMode: "Contractors",
    jobs: {
      confirmed: [{ id: "c1", client: "Acme", jobName: "Pt Job", type: "Confirmed", projectRetainer: "Project", startDate: "2026-01-01", endDate: "2026-01-31", revenue: 1000, directCosts: 300, externalCosts: 300 }],
      pipeline: [],
    },
  };
  const dd = buildDeepDiveData({ ddType: "dirCosts", periodLabel: "Jan 26", cellValue: "300", keyData: ptKeyData, yearIndex: 1, monthIndex: 0, targetDate: new Date(2026, 0, 1) });
  assert.equal(dd.title, "Direct pass-through costs");
  assert.equal(dd.items.some((i) => i.client === "Acme"), true);

  const nonScenPt = DeepDiveEngine.getJobsForMonth(ptKeyData.jobs.confirmed, new Date(2026, 0, 1), "passthroughCosts", false, false, null, true, "EvenByMonth", ",", ptKeyData);
  assert.equal(nonScenPt.length, 1);
  assert.equal(nonScenPt[0].amount, 300);
});

test("cat283 #12 & #13: Wave 10 retainer commission passthrough and CRM override contractorCosts normalization", () => {
  const ptNoYes = resolveRetainerCommissionPassthroughCosts({
    job: null,
    allDirectCosts: 1200,
    tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "No", use_direct_passthrough_costs: "Yes" },
  });
  assert.equal(ptNoYes, 1200);
  const ptYesYes = resolveRetainerCommissionPassthroughCosts({
    period: { passthrough_costs: 450 },
    job: null,
    allDirectCosts: 1200,
    tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes" },
  });
  assert.equal(ptYesYes, 450);

  assert.equal(normalizeCrmOverrideScalarValue("contractorCosts", "1,500.00"), 1500);
  assert.equal(normalizeCrmOverrideScalarValue("directContractorCosts", "£2,250.50"), 2250.5);
  assert.equal(normalizeCrmOverrideScalarValue("directPassthroughCosts", "300"), 300);
});

test("cat283 #14, #15, #17: strict date validation, isEndDatePushed guard, and blank job_type parity", () => {
  assert.equal(parseAnyJobDateToSerial("2026-02-31"), null);
  assert.equal(parseAnyJobDateToSerial("31/04/2026"), null);
  assert.equal(parseAnyJobDateToSerial("TBC 2025"), null);
  assert.equal(parseAnyJobDateToSerial("Q2 2025"), null);
  assert.notEqual(parseAnyJobDateToSerial("2026-02-28"), null);
  assert.notEqual(parseAnyJobDateToSerial("May 15, 2026"), null);

  const disp = resolveJobDisplayDates({
    isDatePushed: true,
    pushedStartDate: "2027-01-01",
    pushedEndDate: "",
    rawStartDate: "2025-10-01",
    rawEndDate: "TBC",
    startDate: "2025-10-01",
    endDate: "TBC",
  });
  assert.equal(disp.isStartDatePushed, true);
  assert.equal(disp.isEndDatePushed, false);

  const header = new Array(150).fill("");
  header[0] = "Client"; header[1] = "Job name"; header[32] = "Revenue"; header[35] = "Project / Retainer"; header[37] = "Start date"; header[38] = "End date"; header[39] = "Likelihood";
  const row = new Array(150).fill("");
  row[0] = "Acme"; row[1] = "Blank Type Deal"; row[32] = "5000"; row[35] = ""; row[37] = "2025-01-10"; row[38] = "2025-03-10"; row[39] = "0.5";
  const parsed = parsePortalJobsFromFormattedRows({
    rows: [header, row],
    jobType: "Pipeline",
    dateRules: { moveCrmDatesIfPast: "Yes - to curr month" },
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].isDatePushed, true);
  assert.equal(parsed[0].eqStartDate, parsed[0].pushedStartDate);
});
