/**
 * ============================================================================
 * CAT274: P0/P1 AUTOMATED PREVENTION GUARDRAILS & 4-ARCHETYPE MATRIX (`v3.241`)
 * ============================================================================
 * Regression coverage for the systemic guardrails added following the
 * full-day `2026-12-31` root-cause post-mortem (`RC1`–`RC11`):
 *   1. In-memory Supabase Postgres fidelity (`23502` batch-key union + single-row
 *      explicit `null`, `23514` `CHECK (col IN (...))`, `42P10` partial unique
 *      index `ON CONFLICT`, `57014` 8,000-row RPC cap on `commit_recalc_core_outputs_tx`)
 *   2. Static & AST prevention guards (`detectRpcDroppedInsertColumns`,
 *      coupled `direct_costs` / FX `.select(...)`, partial-index `onConflict`,
 *      interactive API sync recalc, discarded `withDeferredClientCommit`,
 *      duplicate active fleet `cellRef`, direct `pulse_jobs.delete()`)
 *   3. Scalar, formula-safe money & cache-immutability helpers
 *      (`asCleanString`, `parseMoney("=...")`, `BoundedLruMap` freeze/clone)
 *   4. 4-Archetype Vertical Feature Contract Matrix across Wave 10 modes
 *      (`Revenue+Contractors`, `Revenue+Dual+Auto%`, `Income+Passthrough`, `No/No`)
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { fileURLToPath } from "node:url";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  detectRpcDroppedInsertColumns,
  parseSupabaseMigrationsSchema,
} from "../../scripts/lib/supabaseSchemaParser.mjs";
import { scanCoupledSelectAndPartialConflictGuards } from "../../scripts/lib/sqlAndRpcStaticGuards.mjs";
import {
  scanDiscardedDeferredCommitResult,
  scanDuplicateActiveFleetCellRefs,
  scanInteractiveApiSyncRecalc,
  scanUnsafePulseJobsDirectDelete,
} from "../../scripts/lib/astSweepPreventionGuards.mjs";
import { asCleanString } from "../../utils/helpers.js";
import { parseMoney as parseMoneyFast } from "../../utils/formatMoney.js";
import { parseMoney as parseMoneyDeepDive } from "../../services/deepDiveHelper.js";
import { createBoundedMap } from "../../utils/boundedLruMap.js";
import { resolveDirectCostsSettings } from "../../services/calcEngine/wave10DirectCostsVersion.js";
import { extractWave10JobModalFieldsFromRelJob } from "../../services/directCostsV2JobReadWriteHelpers.js";
import { FLEET_SETTINGS_BY_ID } from "../../utils/fleetClientSettingsCatalog.js";
import {
  buildNbToFindNetIncomeState,
  resolveNbToFindDualBucketState,
} from "../../components/nbtofind/nbToFindDualModeHelpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

test("Cat274.1 — In-memory Supabase enforces 23502, 23514, 42P10, batch null-fill & 57014 RPC cap", async () => {
  const sb = createInMemorySupabase({}, { strictSchema: true });

  // Batch upsert omitting NOT NULL field_notes on row 2 -> 23502
  const batchNotNull = await sb.from("pulse_job_expenses").upsert(
    [
      { id: "e1", client_id: "c1", client_name: "Test Co", job_id: "j1", field_notes: {}, description: "A" },
      { id: "e2", client_id: "c1", client_name: "Test Co", job_id: "j1", description: "B" },
    ],
    { onConflict: "id" }
  );
  assert.equal(batchNotNull.error?.code, "23502", "Missing NOT NULL key in batch upsert must fail with 23502");

  // Single-row explicit null on NOT NULL column -> 23502
  const singleNull = await sb.from("pulse_job_expenses").insert({
    id: "e3",
    client_id: "c1",
    client_name: "Test Co",
    job_id: "j1",
    field_notes: null,
    description: "C",
  });
  assert.equal(singleNull.error?.code, "23502", "Explicit null on NOT NULL column must fail with 23502");

  // Batch insert fills omitted nullable keys with null (PostgREST parity)
  const batchFill = await sb.from("pulse_job_expenses").insert([
    { id: "e4", client_id: "c1", client_name: "Test Co", job_id: "j1", field_notes: {}, description: "Row1", days_to_pay: 30 },
    { id: "e5", client_id: "c1", client_name: "Test Co", job_id: "j1", field_notes: {}, description: "Row2" },
  ]);
  assert.equal(batchFill.error, null);
  const storedE5 = sb.__getRows("pulse_job_expenses").find((r) => r.id === "e5");
  assert.equal(storedE5?.days_to_pay, null, "Omitted nullable batch key must be stored as null");

  // CHECK (series_type IN ('fixed', 'variable')) -> 23514 on 'unified'
  const badCheck = await sb.from("pulse_retainer_series").insert({
    id: "s-bad",
    client_id: "c1",
    client_name: "Test Co",
    tab_type: "confirmed",
    series_type: "unified",
    series_key: "sk-bad",
  });
  assert.equal(badCheck.error?.code, "23514", "series_type='unified' must fail CHECK constraint 23514");

  const goodCheck = await sb.from("pulse_retainer_series").insert({
    id: "s-ok",
    client_id: "c1",
    client_name: "Test Co",
    tab_type: "confirmed",
    series_type: "fixed",
    series_key: "sk-ok",
  });
  assert.equal(goodCheck.error, null);

  // Partial unique index ON CONFLICT -> 42P10
  const partialUpsert = await sb.from("pulse_retainer_periods").upsert(
    { id: "p1", client_id: "c1", tab_type: "confirmed", job_id: "j1", period_ym: "2026-04" },
    { onConflict: "job_id,period_ym" }
  );
  assert.equal(partialUpsert.error?.code, "42P10", "Upsert on partial unique index must fail with 42P10");

  const pkUpsert = await sb.from("pulse_retainer_periods").upsert(
    { id: "p1", client_id: "c1", tab_type: "confirmed", job_id: "j1", period_ym: "2026-04" },
    { onConflict: "id" }
  );
  assert.equal(pkUpsert.error, null);

  // commit_recalc_core_outputs_tx > 8,000 rows -> 57014
  const rpcOverflow = await sb.rpc("commit_recalc_core_outputs_tx", {
    p_series_upserts: new Array(8001).fill({}),
  });
  assert.equal(rpcOverflow.error?.code, "57014", "RPC payload > 8000 rows must return 57014");
});

test("Cat274.2 — Static & AST prevention guards detect every targeted bug class", () => {
  const schema = parseSupabaseMigrationsSchema();

  // detectRpcDroppedInsertColumns catches 0096 dropping 0094's original_received_date
  const dropped = detectRpcDroppedInsertColumns(
    "INSERT INTO public.pulse_job_expenses (id, received_date, original_received_date) VALUES (1, '2026-01-01', '2026-01-01');",
    "INSERT INTO public.pulse_job_expenses (id, received_date) VALUES (1, '2026-01-01');",
    schema.columnTypes
  );
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].droppedColumn, "original_received_date");

  // Coupled direct_costs select guard
  const badDcSel = `const r = await sb.from("pulse_jobs").select("id, revenue, direct_costs").eq("client_id", cid);`;
  assert.equal(
    scanCoupledSelectAndPartialConflictGuards(badDcSel, "services/sample.js", schema).some((v) => v.rule === "COUPLED_DIRECT_COSTS_SELECT_MISSING"),
    true
  );

  // Coupled FX select guard (both missing and single column omission)
  const badFxSel = `const r = await sb.from("accounting_invoices").select("id, sub_total").eq("client_id", cid);`;
  assert.equal(
    scanCoupledSelectAndPartialConflictGuards(badFxSel, "services/sample.js", schema).some((v) => v.rule === "COUPLED_FX_COLUMNS_SELECT_MISSING"),
    true
  );
  const badFxSingleOmit = `const r = await sb.from("accounting_invoices").select("id, sub_total, currency_code").eq("client_id", cid);`;
  assert.equal(
    scanCoupledSelectAndPartialConflictGuards(badFxSingleOmit, "services/sample.js", schema).some((v) => v.rule === "COUPLED_FX_COLUMNS_SELECT_MISSING"),
    true
  );

  // Partial unique index onConflict guard
  const badConflict = `const r = await sb.from("pulse_retainer_periods").upsert(rows, { onConflict: "job_id,period_ym" });`;
  assert.equal(
    scanCoupledSelectAndPartialConflictGuards(badConflict, "services/sample.js", schema).some((v) => v.rule === "PARTIAL_UNIQUE_INDEX_ON_CONFLICT"),
    true
  );

  // Interactive API sync recalc guard
  assert.equal(
    scanInteractiveApiSyncRecalc(`await recalculateClientPureRelational({ clientId: "c1" });`, "pages/api/portal/demo.js").length,
    1
  );

  // Discarded withDeferredClientCommit return guard
  const badCommitSrc = `async function run(ctx) { await withDeferredClientCommit(ctx, async () => { return { success: false, statusCode: 400 }; }); }`;
  const badCommitSf = ts.createSourceFile("services/sample.js", badCommitSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  assert.equal(scanDiscardedDeferredCommitResult(badCommitSf, "services/sample.js").length, 1);

  // Duplicate active cellRef guard
  const dupCellSrc = `export const DEFS = [{ id: "a", cellRef: "KeyInfo!D8" }, { id: "b", cellRef: "KeyInfo!D8" }];`;
  assert.equal(scanDuplicateActiveFleetCellRefs(dupCellSrc, "utils/fleetClientSettingsCoreDefs.js").length, 1);

  // Direct pulse_jobs delete outside sanctioned helpers
  assert.equal(
    scanUnsafePulseJobsDirectDelete(`await sb.from("pulse_jobs").delete().eq("id", jid);`, "services/newFeature.js").length,
    1
  );

  // Verify real fleet defs have zero duplicate active cellRefs
  const realDefsSrc = fs.readFileSync(path.join(APP_ROOT, "utils/fleetClientSettingsCoreDefs.js"), "utf8");
  assert.deepEqual(scanDuplicateActiveFleetCellRefs(realDefsSrc, "utils/fleetClientSettingsCoreDefs.js"), []);
});

test("Cat274.3 — asCleanString, BoundedLruMap immutability & live Chrome v3.240 UI regression guards", () => {
  assert.equal(asCleanString(["victim-uuid"]), "");
  assert.equal(asCleanString({ id: "victim-uuid" }), "");
  assert.equal(asCleanString(123), "");
  assert.equal(asCleanString("  hello  "), "hello");
  assert.equal(parseMoneyFast("=IF(AG34=0,0,MAX(0,AG34-N(Q34))*KeyInfo!D12)"), 0);
  assert.equal(parseMoneyDeepDive("=IF(AG34=0,0,MAX(0,AG34-N(Q34))*KeyInfo!D12)"), 0);

  // Chrome v3.240 follow-up checks: CRM drives optionLabels, ssrSession wave10DirectCostsActive, Portal Col K/Q hidden
  assert.equal(FLEET_SETTINGS_BY_ID["crm.crmDrives"].optionLabels?.PipeAndConf, "From CRM and confirmed");
  assert.equal(FLEET_SETTINGS_BY_ID["crm.crmDrives"].optionLabels?.NA, "Not used");
  const ssrSrc = fs.readFileSync(path.join(APP_ROOT, "services/ssrSession.js"), "utf8");
  assert.ok(ssrSrc.includes("wave10DirectCostsActive: isDualDirectCostsV2"), "ssrSession must expose wave10DirectCostsActive");
  const dcSectionSrc = fs.readFileSync(path.join(APP_ROOT, "components/portal/jobs/PortalJobDirectCostsSection.jsx"), "utf8");
  assert.ok(dcSectionSrc.includes("{isSysAdmin && pmaMode ?") && !dcSectionSrc.includes("{isSysAdmin ? <span"), "Col K / Col Q badges must never appear in client-facing /pulse modal");

  const cache = createBoundedMap(10, { cloneOnRead: true, freezeInTests: true });
  const original = { clientId: "c1", nested: { flag: true } };
  cache.set("k", original);
  original.nested.flag = false;

  const read1 = cache.get("k");
  assert.equal(read1.nested.flag, true, "Caller mutating original object must not poison cached entry");
  read1.nested.flag = false;
  const read2 = cache.get("k");
  assert.equal(read2.nested.flag, true, "Caller mutating returned copy must not poison cached entry");
  const internalVal = [...cache._map.values()][0];
  assert.equal(Object.isFrozen(internalVal), true, "Stored cache value must be frozen in test mode");
});

test("Cat274.4 — 4-Archetype Vertical Feature Contract Matrix (Wave 10)", () => {
  const archetypes = [
    {
      name: "A1: Revenue + Contractors only",
      tki: {
        revenue_or_income_mode: "Revenue",
        use_direct_contractor_costs: true,
        use_direct_passthrough_costs: false,
        job_costing_pct: 0,
        key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "10.0" },
      },
      expectContr: true,
      expectPt: false,
      expectAutoDc: "",
    },
    {
      name: "A2: Revenue + Dual + 25% Auto-%",
      tki: {
        revenue_or_income_mode: "Revenue",
        use_direct_contractor_costs: true,
        use_direct_passthrough_costs: true,
        job_costing_pct: 0.25,
        key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "10.0" },
      },
      expectContr: true,
      expectPt: true,
      expectAutoDc: "2500",
    },
    {
      name: "A3: Income + Pass-through (4% NBtoFind)",
      tki: {
        revenue_or_income_mode: "Income",
        use_direct_contractor_costs: false,
        use_direct_passthrough_costs: true,
        job_costing_pct: 0,
        key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "10.0" },
      },
      expectContr: false,
      expectPt: true,
      expectAutoDc: "",
    },
    {
      name: "A4: Revenue + No/No",
      tki: {
        revenue_or_income_mode: "Revenue",
        use_direct_contractor_costs: false,
        use_direct_passthrough_costs: false,
        job_costing_pct: 0,
        key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "10.0" },
      },
      expectContr: false,
      expectPt: false,
      expectAutoDc: "",
    },
  ];

  for (const arch of archetypes) {
    const dcCfg = resolveDirectCostsSettings(arch.tki);
    assert.equal(dcCfg.useDirectContractorCosts, arch.expectContr, `${arch.name}: contractor flag`);
    assert.equal(dcCfg.useDirectPassthroughCosts, arch.expectPt, `${arch.name}: passthrough flag`);

    const cells = [];
    cells[10] = '=IF(AG34="","",AG34*KeyInfo!$D$12)';
    cells[32] = "10000";
    cells[33] = "";
    const jobFields = extractWave10JobModalFieldsFromRelJob(
      { revenue: 10000, direct_costs: 0, jc_contractor_costs: null, jc_external_costs: null, job_costing_opt_out: false },
      cells,
      arch.tki
    );
    assert.equal(jobFields.contractorCosts, "", `${arch.name}: raw formula stripped`);
    if (arch.expectAutoDc) {
      assert.equal(jobFields.directCosts, arch.expectAutoDc, `${arch.name}: auto-% directCosts`);
    }

    const isRevenueMode = arch.tki.revenue_or_income_mode === "Revenue";
    const nbState = resolveNbToFindDualBucketState({
      activeDetail: {
        useDirectContractorCosts: dcCfg.useDirectContractorCosts,
        useDirectPassthroughCosts: dcCfg.useDirectPassthroughCosts,
        contractorPctRatio: arch.name.startsWith("A2") ? 0.15 : 0,
        passthroughPctRatio: arch.expectPt ? 0.04 : 0,
        directContractorCostsPct: arch.name.startsWith("A2") ? "15%" : "0%",
        directPassthroughCostsPct: arch.expectPt ? "4%" : "0%",
      },
      isRevenueMode,
      isPassThroughCosts: arch.expectPt && !arch.expectContr,
      parsedDirectCostsPct: arch.name.startsWith("A2") ? 19 : arch.expectPt ? 4 : 0,
      directCostsPctStr: arch.name.startsWith("A2") ? "19%" : arch.expectPt ? "4%" : "0%",
      dcTerm: arch.expectPt && !arch.expectContr ? "pass-through costs" : "contractor costs",
    });

    if (arch.name.startsWith("A2")) {
      assert.equal(nbState.rowDPillText, "15% contractor + 4% pass-through (19% total)");
    }
    if (arch.name.startsWith("A3")) {
      const netState = buildNbToFindNetIncomeState({
        isRevenueMode: false,
        useDirectPassthroughCosts: true,
        passthroughPctRatio: 0.04,
        isPassThroughOnly: true,
        dcTerm: "pass-through costs",
        monthHeaders: ["Apr 26"],
        monthActiveFlags: [{ value: "Yes" }],
        nbOutputMonths: [{ value: "£22,324", numericValue: 22324 }],
        directCostMonths: [{ value: "£893", numericValue: 893 }],
        thousandsSeparator: ",",
        formatGBP: (n) => `£${Math.round(n).toLocaleString("en-GB")}`,
        parseNbAmount: (s) => Number(String(s || "").replace(/[^0-9.-]/g, "")) || 0,
        activeMode: "auto",
        fyRow18: { numericTotal: 22324 },
        nbOutputTotal: "£22,324",
        isDcManualMode: false,
        fyRow23: { numericTotal: 893 },
        directCostTotal: "£893",
      });
      assert.equal(netState.isIncomeWithPassthrough, true);
      assert.equal(netState.nbNetIncomeRow.numericTotal, 21431);
      assert.equal(netState.nbNetIncomeRow.total, "£21,431");
    }

    // Verify budgetPmaShared -> viewsService -> computeBudgetViewModel -> BudgetAssumptionsBar contract chain
    if (arch.name.startsWith("A1")) {
      const bVmSrc = fs.readFileSync(path.join(APP_ROOT, "components/budget/computeBudgetViewModel.js"), "utf8");
      assert.ok(bVmSrc.includes("useDirectContractorCosts: Boolean(budgetData?.useDirectContractorCosts)"));
      assert.ok(bVmSrc.includes("useDirectPassthroughCosts: Boolean(budgetData?.useDirectPassthroughCosts)"));
    }
  }
});
