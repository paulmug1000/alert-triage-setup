/**
 * ============================================================================
 * CAT272: LIVE E2E AUDIT REMEDIATION REGRESSION SUITE (`v3.239`)
 * ============================================================================
 * Covers all 8 genuine bugs caught during live end-to-end testing on
 * APPTEST and Ayefour Design, plus Wave 10 CoA auto-classification:
 *   1. Bug #1: `normalizeJobCostingPct` must not divide `%`-suffixed strings
 *      by 100 twice.
 *   2. Bug #2: `createBoundedSupabaseFetch_` skips retrying `57014` on
 *      `/rest/v1/rpc/commit_recalc_core_outputs_tx` while still retrying
 *      regular reads; `MAX_ATOMIC_RECALC_RPC_ROWS` is `8000`;
 *      `fleetClientSettingsService` defers Step 1 calc recompute when
 *      `nbToFind.*` is edited without `main.fyStartDate`.
 *   3. Bug #3: `persistSingleIsolatedJobGridDirect_` forwards
 *      `tenantKeyInfo`, `v10Schema`, `expenseMetaList`, and `jobCostingOptOut`
 *      to `persistIsolatedJobPureEntityAdapter_`, which uses
 *      `mergePreservedExpenseCategoryMeta_`.
 *   4. Bug #4: `relationalRetainersService.js` and `retainersFixedService.js`
 *      parse comma-formatted monetary strings via `parseMoneyStrict_`.
 *   5. Bug #5: `rewriteRowFormulasToTargetRow(..., { isWave10V2: true })`
 *      emits Wave 10 formulas (`out[12] = ""`, `out[13]` referencing
 *      `KeyInfo!$D$12`, `out[14]`, `out[33]`) and zero legacy
 *      `KeyInfo!$D$13` formulas, and all 6 call sites in
 *      `relationalPortalJobsService.js` pass `{ isWave10V2 }`.
 *   6. Bug #6: `saveNBToFindSettingsDirect` passes `existingContractorPct`
 *      and `existingPassthroughPct` into `resolveNbDualDirectCostsPctUpdate`.
 *   7. Bug #7: `generateCommissionInstalments` and `loadClientCommissionsPayload`
 *      pass `allDirectMargin` into `computeCommissionAgreementTotal`.
 *   8. Bug #8: `readRetainerPeriodLifecycle` keeps
 *      `wholePeriodManualOverride === false` when only `revenueOverridden`
 *      is true on an `is_manual_override = true` row.
 *   9. `resolveExpenseAutoCostCategoryForRepo` reclassifies a placeholder
 *      expense to `"passthrough"` when bill CoA matches
 *      `passthrough_categories`.
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatJobCostingPctDisplay,
  normalizeJobCostingPct,
} from "../../services/calcEngine/wave10DirectCostsVersion.js";
import { createBoundedSupabaseFetch_ } from "../../services/supabaseClient.js?real";
import { rewriteRowFormulasToTargetRow } from "../../utils/helpersJobsAndAlerts.js";
import {
  resolveExpenseAutoCostCategoryForRepo,
  resolveNbDualDirectCostsPctUpdate,
} from "../../services/directCostsV2JobReadWriteHelpers.js";
import {
  computeCommissionAgreementTotal,
  generateCommissionInstalments,
} from "../../services/commissionsScheduleEngine.js";
import { readRetainerPeriodLifecycle } from "../../utils/retainerLifecycleEngine.js";
import { parseAccountingFloat } from "../../utils/helpers.js";
import { consolidateLegacyVariableRetainerInPlaceImpl } from "../../services/unifiedRetainerConsolidationHelper.js";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

function readAppFile(relPath) {
  return fs.readFileSync(path.join(APP_ROOT, relPath), "utf8");
}

test("Cat272.1 — Bug #1: normalizeJobCostingPct does not double-divide percent strings", () => {
  assert.equal(normalizeJobCostingPct("72.727273%"), 0.72727273);
  assert.equal(normalizeJobCostingPct("12.5%"), 0.125);
  assert.equal(normalizeJobCostingPct("100%"), 1);
  assert.equal(normalizeJobCostingPct(72.727273), 0.72727273);
  assert.equal(normalizeJobCostingPct(0.72727273), 0.72727273);
  assert.equal(normalizeJobCostingPct("0.72727273"), 0.72727273);
  assert.equal(normalizeJobCostingPct("0%"), 0);
  assert.equal(normalizeJobCostingPct("0"), 0);
  for (const pctStr of ["0.5%", "1%", "125%"]) {
    const ratio = normalizeJobCostingPct(pctStr);
    assert.equal(formatJobCostingPctDisplay(ratio), pctStr, `Round-trip failed for ${pctStr}`);
  }
});

test("Cat272.2 — Bug #2: commit_recalc_core_outputs_tx 57014 skips retry & fleet defers Step 1 recalc", async () => {
  let rpcCalls = 0;
  const fetcherRpc = createBoundedSupabaseFetch_(15000, {
    maxRetries: 2,
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      rpcCalls += 1;
      return new Response(
        JSON.stringify({ code: "57014", message: "canceling statement due to statement timeout" }),
        { status: 500, headers: { "content-type": "application/json" } }
      );
    },
  });
  const rpcRes = await fetcherRpc("https://example.supabase.co/rest/v1/rpc/commit_recalc_core_outputs_tx", {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert.equal(rpcRes.status, 500);
  assert.equal(rpcCalls, 1, "Must not retry 57014 on commit_recalc_core_outputs_tx");

  let readCalls = 0;
  const fetcherRead = createBoundedSupabaseFetch_(15000, {
    maxRetries: 2,
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      readCalls += 1;
      if (readCalls === 1) {
        return new Response(
          JSON.stringify({ code: "57014", message: "canceling statement due to statement timeout" }),
          { status: 500, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const readRes = await fetcherRead("https://example.supabase.co/rest/v1/pulse_jobs?select=id", {
    method: "GET",
  });
  assert.equal(readRes.status, 200);
  assert.equal(readCalls, 2, "Regular GET 57014 must still retry");

  const runnerSrc = readAppFile("services/calcEngine/pureRelationalRecalcRunner.js");
  assert.match(runnerSrc, /const MAX_ATOMIC_RECALC_RPC_ROWS = 8000;/);

  const settingsSrc = readAppFile("services/clientSettingsService.js");
  assert.match(settingsSrc, /deferCalcRecompute\s*=\s*false/);
  assert.match(settingsSrc, /\(!deferCalcRecompute\s*\|\|\s*fyStartChanged\)/);

  const fleetSrc = readAppFile("services/fleetClientSettingsService.js");
  assert.match(fleetSrc, /const deferStep1Recalc = Boolean\(hasNbEdit && changes\["main\.fyStartDate"\] === undefined\);/);
  assert.match(fleetSrc, /deferCalcRecompute:\s*deferStep1Recalc/);
  assert.match(fleetSrc, /didRecalcInSaveClientSettings = !deferStep1Recalc;/);
});

test("Cat272.3 — Bug #3: persistSingleIsolatedJobGridDirect_ forwards Wave 10 context & preserves expense categories", () => {
  const portalSrc = readAppFile("services/relationalPortalJobsService.js");
  const fnIdx = portalSrc.indexOf("async function persistSingleIsolatedJobGridDirect_(");
  assert.ok(fnIdx >= 0, "persistSingleIsolatedJobGridDirect_ must exist");
  const fnBlock = portalSrc.slice(fnIdx, fnIdx + 2200);
  for (const key of ["tenantKeyInfo,", "v10Schema,", "expenseMetaList,", "jobCostingOptOut,"]) {
    assert.ok(fnBlock.includes(key), `persistSingleIsolatedJobGridDirect_ must forward ${key}`);
  }

  const writeSrc = readAppFile("services/relationalJobWriteEngine.js");
  const adIdx = writeSrc.indexOf("export async function persistIsolatedJobPureEntityAdapter_(");
  assert.ok(adIdx >= 0, "persistIsolatedJobPureEntityAdapter_ must exist");
  const sigBlock = writeSrc.slice(adIdx, adIdx + 1200);
  assert.match(sigBlock, /tenantKeyInfo:\s*preloadedTki/);
  assert.match(sigBlock, /v10Schema\s*=\s*null/);
  assert.match(sigBlock, /expenseMetaList\s*=\s*\[\]/);
  assert.match(sigBlock, /jobCostingOptOut\s*=\s*undefined/);
  assert.match(writeSrc, /import \{[^}]*\bapplyWave10ExpenseWriteCategory\b[^}]*\} from "\.\/directCostsV2JobReadWriteHelpers\.js";/);
  assert.match(writeSrc, /const payload = mergePreservedExpenseCategoryMeta_\(/);
});

test("Cat272.4 — Bug #4: retainer services use comma-safe parseMoneyStrict_ (no bare parseFloat)", () => {
  const parseMoneyStrict = (v) => {
    const n = parseAccountingFloat(v, { stripPercent: false, strict: true });
    return n === null ? NaN : n;
  };
  assert.equal(parseMoneyStrict("4,500.00"), 4500);
  assert.equal(parseMoneyStrict("£1,250.00"), 1250);
  assert.equal(parseMoneyStrict("0"), 0);
  assert.ok(Number.isNaN(parseMoneyStrict("not-a-number")));

  for (const rel of ["services/relationalRetainersService.js", "services/retainersFixedService.js"]) {
    const src = readAppFile(rel);
    assert.match(src, /const parseMoneyStrict_ = \(v\) => \{ const n = parseAccountingFloat\(v, \{ stripPercent: false, strict: true \}\); return n === null \? NaN : n; \};/);
    assert.doesNotMatch(src, /parseFloat\(\s*(?:String\()?\s*(?:newMonthlyAmount|newMonthlyDirectCosts|monthlyRevenue|monthlyDirectCosts|rechargedExpenses|contractorCosts)\b/);
  }
  const fixedSrc = readAppFile("services/retainersFixedService.js");
  assert.match(fixedSrc, /range:\s*`Confirmed!AG\$\{newParentRowNum\}`,\s*values:\s*\[\[parsedAmount\]\]/);
  assert.match(fixedSrc, /if \(colLetter === "AG"\) val = parsedAmount;/);
  assert.match(fixedSrc, /const newPerInvoiceAmount = parsedAmount \* \(intervalMonths \|\| 1\);/);
});

test("Cat272.5 — Bug #5: rewriteRowFormulasToTargetRow supports isWave10V2 and all 6 call sites pass it", () => {
  const srcRow = new Array(39).fill("");
  srcRow[12] = "=M10*KeyInfo!$D$13";
  srcRow[13] = "=AG10/KeyInfo!$D$12";
  srcRow[14] = "=N10-K10";
  srcRow[33] = "=K10+Q10";

  const outParent = rewriteRowFormulasToTargetRow(srcRow, 10, 42, "Confirmed", true, true, { isWave10V2: true });
  assert.equal(outParent[12], "");
  assert.equal(outParent[13], '=IF(OR(AG42="",KeyInfo!$D$12=0),"",MAX(0,AG42-MAX(0,N(Q42)))*KeyInfo!$D$12)');
  assert.equal(outParent[14], '=IF(AND(N42="",K42=""),"",N(N42)-N(K42))');
  assert.equal(outParent[33], '=IF(N(K42)+N(Q42)=0,"",N(K42)+N(Q42))');
  assert.ok(!outParent.some((cell) => String(cell).includes("$D$13")), "Wave 10 rewrite must never emit legacy KeyInfo!$D$13");

  const outChild = rewriteRowFormulasToTargetRow(srcRow, 10, 43, "Pipeline", true, false, { isWave10V2: true });
  assert.equal(outChild[12], "=M43*KeyInfo!$D$13", "Child rows only shift row refs without stamping Wave 10 parent formulas");
  assert.equal(outChild[13], "=AG43/KeyInfo!$D$12", "Child rows do not get overwritten by Wave 10 parent auto-cost formula");

  const portalSrc = readAppFile("services/relationalPortalJobsService.js");
  const matches = [...portalSrc.matchAll(/rewriteRowFormulasToTargetRow\(/g)];
  assert.equal(matches.length, 6, `Expected 6 rewriteRowFormulasToTargetRow call sites, found ${matches.length}`);
  for (const m of matches) {
    const snippet = portalSrc.slice(m.index, m.index + 260);
    assert.ok(snippet.includes("{ isWave10V2 }"), `Call site missing { isWave10V2 }: ${snippet}`);
  }
});

test("Cat272.6 — Bug #6: saveNBToFindSettingsDirect preserves sibling direct-cost percentage", () => {
  const cashSrc = readAppFile("services/relationalWorkspaceCashService.js");
  const fnIdx = cashSrc.indexOf("export async function saveNBToFindSettingsDirect(");
  assert.ok(fnIdx >= 0);
  const block = cashSrc.slice(fnIdx, fnIdx + 12000);
  assert.match(block, /existingContractorPct:\s*existingContrRatio !== undefined && existingContrRatio !== null \? Number\(existingContrRatio\) \* 100 : 0/);
  assert.match(block, /existingPassthroughPct:\s*existingPtRatio !== undefined && existingPtRatio !== null \? Number\(existingPtRatio\) \* 100 : 0/);

  const res = resolveNbDualDirectCostsPctUpdate({
    existingPct: "30%",
    existingContractorPct: 20,
    existingPassthroughPct: 10,
    directPassthroughCostsPct: 15,
  });
  assert.equal(res.contrRatio, 0.2);
  assert.equal(res.ptRatio, 0.15);
  assert.equal(res.nextDcPct, "35%");
});

test("Cat272.7 — Bug #7: commissions pass allDirectMargin so pct_all_direct_margin differs from pct_gross_margin", () => {
  const baseJob = {
    id: "j-comm-1",
    revenue: 10000,
    direct_costs: 3500,
    jc_contractor_costs: 1000,
    jc_external_costs: 2500,
    start_date: "1-Aug-2026",
    end_date: "31-Aug-2026",
    likelihood_pct: 100,
    tab_type: "confirmed",
  };
  const common = {
    job: baseJob,
    invoices: [{ id: "i-1", amount: 10000, of_which_recharged: 0, send_date: "1-Aug-2026", status: "Sent" }],
    tenantKeyInfo: {
      use_direct_contractor_costs: "Yes",
      use_direct_passthrough_costs: "Yes",
    },
    clientConfig: { enabled: true },
    todayYmd: "2026-08-01",
  };

  const feeInst = generateCommissionInstalments({
    ...common,
    agreement: {
      id: "a-fee",
      job_id: baseJob.id,
      calc_basis: "pct_fee_revenue",
      rate_pct: 0.1,
      payment_trigger: "on_confirmation",
      status: "active",
    },
  });
  const gmInst = generateCommissionInstalments({
    ...common,
    agreement: {
      id: "a-gm",
      job_id: baseJob.id,
      calc_basis: "pct_gross_margin",
      rate_pct: 0.1,
      payment_trigger: "on_confirmation",
      status: "active",
    },
  });
  const allDmInst = generateCommissionInstalments({
    ...common,
    agreement: {
      id: "a-adm",
      job_id: baseJob.id,
      calc_basis: "pct_all_direct_margin",
      rate_pct: 0.1,
      payment_trigger: "on_confirmation",
      status: "active",
    },
  });

  assert.equal(feeInst[0].unweighted_amount, 1000);
  assert.equal(gmInst[0].unweighted_amount, 750);
  assert.equal(allDmInst[0].unweighted_amount, 650);
  assert.equal(
    computeCommissionAgreementTotal({
      agreement: { calc_basis: "pct_all_direct_margin", rate_pct: 0.1 },
      feeRevenue: 10000,
      grossMargin: 9000,
      allDirectMargin: 6500,
    }),
    650
  );

  const crudSrc = readAppFile("services/commissionsCrudAndReconcileService.js");
  assert.match(crudSrc, /allDirectMargin:\s*round2\(toNum\(series\.base_revenue, 0\) - toNum\(series\?\.base_direct_costs, 0\)\)/);
  assert.match(crudSrc, /allDirectMargin:\s*feeCtx\.allDirectMargin/);
});

test("Cat272.8 — Bug #8: readRetainerPeriodLifecycle keeps wholePeriodManualOverride false for single-field overrides", () => {
  const revOnly = readRetainerPeriodLifecycle({
    is_manual_override: true,
    metadata: { revenueOverridden: true },
  });
  assert.equal(revOnly.wholePeriodManualOverride, false);
  assert.equal(revOnly.isManualOverride, true);

  const dcOnly = readRetainerPeriodLifecycle({
    is_manual_override: true,
    metadata: { directCostOverridden: true },
  });
  assert.equal(dcOnly.wholePeriodManualOverride, false);
  assert.equal(dcOnly.isManualOverride, true);

  const wholePeriod = readRetainerPeriodLifecycle({
    is_manual_override: true,
    metadata: {},
  });
  assert.equal(wholePeriod.wholePeriodManualOverride, true);
  assert.equal(wholePeriod.isManualOverride, true);
});

test("Cat272.9 — resolveExpenseAutoCostCategoryForRepo reclassifies matching CoA bill to passthrough", () => {
  const repo = {
    tenantKeyInfo: {
      use_direct_contractor_costs: "Yes",
      use_direct_passthrough_costs: "Yes",
      direct_costs_mode: "Contractors",
      contractor_categories: ["Contractors"],
      passthrough_categories: ["LT261231-PT-COA", "425"],
    },
  };
  const exp = {
    id: "e-ph-1",
    external_app_id: "PLACE-EXP-Aug-26-9991",
    description: "Placeholder - auto",
    status: "Placeholder",
    is_placeholder: true,
    cost_category: "contractor",
    field_notes: {},
    cell_notes: {},
  };
  const cat = resolveExpenseAutoCostCategoryForRepo(
    repo,
    { accountName: "LT261231-PT-COA", accountCode: "425" },
    exp,
    { jobExpensesReady: true }
  );
  assert.equal(cat, "passthrough");
  assert.equal(exp.cost_category, "passthrough");
});

test("Cat272.10 — Bug #10: unifiedRetainerService placeholder upserts always include NOT NULL field_notes & original_*_date", () => {
  const src = readAppFile("services/unifiedRetainerService.js");
  assert.doesNotMatch(src, /\.\.\.\(keepPhRolled && keepPh\?\.field_notes/);
  assert.doesNotMatch(src, /\.\.\.\(keepPhRolled && keepPh\?\.original_send_date/);
  assert.doesNotMatch(src, /\.\.\.\(keepExpRolled && keepExp\?\.field_notes/);
  assert.doesNotMatch(src, /\.\.\.\(keepExpRolled && keepExp\?\.original_received_date/);
  assert.match(src, /original_send_date:\s*keepPhRolled && keepPh\?\.original_send_date \? keepPh\.original_send_date : \(keepPh\?\.original_send_date \|\| ""\)/);
  assert.match(src, /original_received_date:\s*keepExpRolled && keepExp\?\.original_received_date \? keepExp\.original_received_date : \(keepExp\?\.original_received_date \|\| ""\)/);
  assert.match(src, /field_notes:\s*keepPh\?\.field_notes && typeof keepPh\.field_notes === "object" \? keepPh\.field_notes : \{\}/);
  assert.match(src, /field_notes:\s*keepExp\?\.field_notes && typeof keepExp\.field_notes === "object" \? keepExp\.field_notes : \{\}/);
});

test("Cat272.11 — Bug #11: consolidateLegacyVariableRetainerInPlaceImpl upgrades series_type to 'fixed' with retainerFlavor='variable'", async () => {
  const clientId = makeSyntheticUuid(27211);
  const seriesId = makeSyntheticUuid(27212);
  const anchorJobId = makeSyntheticUuid(27213);
  const sibJobId = makeSyntheticUuid(27214);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "Consolidate Fix Co",
    clientSheetId: "sb-client-consolidate_fix",
    masterSheetId: "sb-master-consolidate_fix",
    reconSheetId: "sb-recon-consolidate_fix",
  });
  const anchorJob = {
    id: anchorJobId,
    client_id: clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    customer_name: "Acme",
    job_name: "Var Ret (2026-01)",
    revenue: 1000,
    direct_costs: 0,
    start_date: "1-Jan-26",
    end_date: "31-Jan-26",
  };
  const sibJob = {
    ...anchorJob,
    id: sibJobId,
    job_name: "Var Ret (2026-02)",
    revenue: 1200,
    start_date: "1-Feb-26",
    end_date: "28-Feb-26",
  };
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_key: "acme::var::fix",
      series_type: "variable",
      customer_name: "Acme",
      series_name: "Var Ret",
      base_revenue: 1000,
      base_direct_costs: 0,
      start_date: "1-Jan-26",
      end_date: "28-Feb-26",
      metadata: {},
    },
  ];
  f.tables.pulse_jobs = [anchorJob, sibJob];
  const h = resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  await consolidateLegacyVariableRetainerInPlaceImpl({
    sessionUser: { email: "admin@test.local", role: "Admin", isAdmin: true },
    clientId,
    clientSheetId: "sb-client-consolidate_fix",
    clientName: f.clientName,
    jobId: anchorJobId,
    retainerSeriesId: seriesId,
    resolveContext_: async () => ({
      supabase: h.supabase,
      sbCtx: { clientId, clientName: f.clientName, clientSheetId: "sb-client-consolidate_fix", masterSheetId: "sb-master-consolidate_fix" },
    }),
    loadRetainerState_: async () => ({
      jobRow: anchorJob,
      seriesRow: f.tables.pulse_retainer_series[0],
      siblingVarJobs: [anchorJob, sibJob],
      rawTiers: [],
      status: { schemaReady: true },
      tki: f.tables.tenant_key_info[0],
    }),
    materializeCompiledSchedule_: async () => ({ compiledPeriods: [], totalChildRowCount: 0 }),
  });

  const serAfter = h.supabase.__getRows("pulse_retainer_series").find((r) => r.id === seriesId);
  assert.equal(serAfter?.series_type, "fixed", "Must comply with CHECK (series_type IN ('fixed', 'variable'))");
  assert.equal(serAfter?.metadata?.retainerFlavor, "variable", "Must preserve retainerFlavor='variable' in metadata");
});

test("Cat272.12 — Bug #12: fixed-retainer split routes direct costs via splitDcCols and stamps Wave 10 formulas", () => {
  const src = readAppFile("services/relationalRetainersService.js");
  assert.doesNotMatch(src, /if \(dirCostVal > 0\) writeVirtualGridCell_\(splitVGrid, splitFGrid, "Confirmed", 1, 10, dirCostVal\);/);
  assert.match(src, /const splitIsWave10 = isWave10DirectCostsV2Active\(splitTenantKeyInfo\);/);
  assert.match(src, /writeVirtualGridCell_\(splitVGrid, splitFGrid, "Confirmed", 1, 16, splitDcCols\.jc_external_costs\);/);
  assert.match(src, /const w10f = buildWave10JobRowFormulas\(newParentRowNum \?\? 2\);/);
});

test("Cat272.13 — Bug #13: updateFixedRetainerPeriodRevenueDirect never carves out unified anchor retainers & syncs is_manual_override", () => {
  const src = readAppFile("services/relationalVariableRetainersService.js");
  assert.match(src, /const isUnifiedAnchorRetainer = periodRows\.some\(\(p\) => p\?\.metadata\?\.unifiedPeriodAnchor === true\);/);
  assert.match(src, /if \(!resetToBase && !alignment\.aligned && !isUnifiedAnchorRetainer\)/);
  assert.match(src, /if \(resetToBase && isUnifiedAnchorRetainer && resolvedPeriodYm\)/);
  assert.match(src, /is_manual_override:\s*resetToBase \? Boolean\(nextMeta\.directCostOverridden\) : true/);
  assert.match(src, /is_manual_override:\s*resetToBase \? Boolean\(updPeriod\.metadata\?\.revenueOverridden\) : true/);
});
