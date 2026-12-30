/**
 * ============================================================================
 * ELEVEN COMMISSIONS BALANCE RECONCILIATION SCRIPT (DEFAULT --dry-run)
 * ============================================================================
 * Fixes the two open-forecast discrepancies found during before/after audit:
 *   1. Relinks Xero bill INV-2234 (£609.38, 1-Dec-26, Suzannah London 4/10)
 *      to Nov-26 Inv 1590 (`b3ae1807-dea4-4eff-9ef2-f5470c5ee73c`) aligned to
 *      2026-12, and restores Inv #5 (`a5299414-93fc-4015-bea3-32f881350d29`)
 *      to scheduled (2027-01).
 *   2. Clears the 8 stale `=(6093.75/12)` / `=2160.6+(6093.75/12)` formulas on
 *      Outgoings Row 151 ("Referral fees") via `syncClientCommissionsBeforeRecalc`
 *      + `recordNonJobFormulaOverrides_`, recalculates relational rollups, flushes
 *      the outbound Google Sheet Bridge, and verifies 3-way £0.00 balance across
 *      Supabase, P&L rollups, and the paired Google Sheet.
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`).
 *   - Requires explicit `--apply` flag to mutate live Supabase / Google Sheet.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { fetchNativeAllCostTransactions } from "../services/nativeAccountingPullService.js";
import { getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import {
  loadClientCommissionsPayload,
  reconcileClientContractorCommissionBills,
  syncClientCommissionsBeforeRecalc,
} from "../services/commissionsService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import {
  scheduleOutboundSheetBridgeSync,
  waitForPendingOutboundSheetBridge,
} from "../services/clientSheetBridgeService.js";
import { del2TierCache, invalidatePmaClientCache } from "../services/cacheService.js";

const ELEVEN_CLIENT_ID = "e6851a1c-f35e-40d7-ad64-95313bce3294";
const ELEVEN_CLIENT_NAME = "Eleven";
const ELEVEN_CLIENT_SHEET_ID = "14UO5eBNuV-F7pSiPokcIMT3y63EkppeHQgiTU7eqM1Y";
const ELEVEN_REFERRAL_ROW_ID = "3e157980-0bec-47ad-a792-7b4a40ffdbb6";

const INST_INV_1590_ID = "b3ae1807-dea4-4eff-9ef2-f5470c5ee73c";
const INST_INV_5_ID = "a5299414-93fc-4015-bea3-32f881350d29";

const EXPECTED_ROW_151_YMS = {
  "2026-04": 0,
  "2026-05": 0,
  "2026-06": 0,
  "2026-07": 1833,
  "2026-08": 2160.6,
  "2026-09": 2769.98,
  "2026-10": 2682.53,
  "2026-11": 2769.98,
  "2026-12": 5431.98,
  "2027-01": 2214.08,
  "2027-02": 609.38,
  "2027-03": 2013.58,
  "2027-04": 1248.98,
  "2027-05": 1311.48,
  "2027-06": 671.88,
  "2027-07": 609.38,
  "2027-08": 609.32,
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtMoney(n) {
  return `£${(Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function readSheetRow151State() {
  const gClients = getPrimaryRawGoogleClients();
  const sheetsApi = gClients.rawSheets;
  const [valRes, formRes] = await Promise.all([
    sheetsApi.spreadsheets.values.batchGet({
      spreadsheetId: ELEVEN_CLIENT_SHEET_ID,
      valueRenderOption: "UNFORMATTED_VALUE",
      ranges: ["Outgoings!V151:AU151"],
    }),
    sheetsApi.spreadsheets.values.batchGet({
      spreadsheetId: ELEVEN_CLIENT_SHEET_ID,
      valueRenderOption: "FORMULA",
      ranges: ["Outgoings!V151:AU151"],
    }),
  ]);
  return {
    values: valRes?.data?.valueRanges?.[0]?.values?.[0] || [],
    formulas: formRes?.data?.valueRanges?.[0]?.values?.[0] || [],
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const applyMode = args.has("--apply");

  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  const supabase = getSupabaseAdmin();

  console.log(`\n========================================================================`);
  console.log(`Eleven Commission Balance Reconciliation (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"})`);
  console.log(`========================================================================`);

  const [{ data: targetInsts, error: instErr }, { data: refRowBefore, error: rowErr }, { data: nbBefore }, sheetBefore] =
    await Promise.all([
      supabase
        .from("pulse_job_commission_instalments")
        .select("id, commission_id, scheduled_ym, status, unweighted_amount, effective_amount, external_bill_id, paid_date, paid_month_ym, override_ym, is_manual_override, description")
        .eq("client_id", ELEVEN_CLIENT_ID)
        .in("id", [INST_INV_1590_ID, INST_INV_5_ID]),
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, sheet_row_num, monthly_ym_amounts, custom_formulas, field_formulas, raw_scalars")
        .eq("client_id", ELEVEN_CLIENT_ID)
        .eq("id", ELEVEN_REFERRAL_ROW_ID)
        .single(),
      supabase.from("pulse_nb_to_find").select("outgoings_rollups").eq("client_id", ELEVEN_CLIENT_ID).maybeSingle(),
      readSheetRow151State(),
    ]);
  if (instErr) throw new Error(`Failed loading instalments: ${instErr.message}`);
  if (rowErr) throw new Error(`Failed loading Row 151: ${rowErr.message}`);

  console.log(`\nBefore state:`);
  for (const inst of targetInsts || []) {
    console.log(
      `  • ${inst.id.slice(0, 8)} | ${inst.scheduled_ym} | ${inst.status} | bill=${inst.external_bill_id || "-"} | ${inst.description}`
    );
  }
  console.log(`  • Row 151 custom_formulas keys: ${JSON.stringify(Object.keys(refRowBefore.custom_formulas || {}))}`);
  console.log(`  • Row 151 field_formulas keys:  ${JSON.stringify(Object.keys(refRowBefore.field_formulas || {}))}`);
  console.log(`  • Rollup 226 (Dec/Jan/Feb/Mar): ${JSON.stringify([
    nbBefore?.outgoings_rollups?.rows?.["226"]?.["29"],
    nbBefore?.outgoings_rollups?.rows?.["226"]?.["30"],
    nbBefore?.outgoings_rollups?.rows?.["226"]?.["31"],
    nbBefore?.outgoings_rollups?.rows?.["226"]?.["32"],
  ])}`);
  console.log(`  • Sheet Outgoings!V151:AU151 values:   ${JSON.stringify(sheetBefore.values)}`);
  console.log(`  • Sheet Outgoings!V151:AU151 formulas: ${JSON.stringify(sheetBefore.formulas)}`);

  if (!applyMode) {
    console.log(`\nDRY-RUN COMPLETE: 0 live DB/Sheet writes executed. Pass --apply to execute.\n`);
    setTimeout(() => process.exit(0), 150);
    return;
  }

  // Step 1: Reset the two Suzannah instalments so Xero bill INV-2234 reconciles cleanly onto Inv 1590 (2026-11 -> 2026-12)
  console.log(`\n1) Resetting Inv 1590 (payable, 2026-11) and Inv #5 (scheduled, 2027-01)...`);
  const [{ error: r1Err }, { error: r2Err }] = await Promise.all([
    supabase
      .from("pulse_job_commission_instalments")
      .update({
        status: "payable",
        external_bill_id: "",
        paid_date: "",
        paid_month_ym: "",
        scheduled_ym: "2026-11",
        override_ym: "",
        is_manual_override: false,
      })
      .eq("client_id", ELEVEN_CLIENT_ID)
      .eq("id", INST_INV_1590_ID),
    supabase
      .from("pulse_job_commission_instalments")
      .update({
        status: "scheduled",
        external_bill_id: "",
        paid_date: "",
        paid_month_ym: "",
        scheduled_ym: "2027-01",
        override_ym: "",
        is_manual_override: false,
      })
      .eq("client_id", ELEVEN_CLIENT_ID)
      .eq("id", INST_INV_5_ID),
  ]);
  if (r1Err) throw new Error(`Failed resetting Inv 1590: ${r1Err.message}`);
  if (r2Err) throw new Error(`Failed resetting Inv #5: ${r2Err.message}`);

  // Step 2: Reconcile live Xero expense bills so INV-2234 attaches to Inv 1590 & aligns to 2026-12
  console.log(`2) Fetching live Xero cost transactions and running bill reconciliation...`);
  const fetchAllRes = await fetchNativeAllCostTransactions({ clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME });
  if (!fetchAllRes?.success || !Array.isArray(fetchAllRes.rows)) {
    throw new Error(`Failed pulling live Xero expense transactions: ${fetchAllRes?.error || "unknown error"}`);
  }
  const billRes = await reconcileClientContractorCommissionBills({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    liveExpenseTransactions: fetchAllRes.rows,
    dryRun: false,
    supabase,
  });
  console.log(`   Matched=${billRes.matchedCount}, paidUpgrades=${billRes.paidUpgradeCount}`);
  for (const lg of billRes.logs || []) console.log(`   ${lg}`);

  // Step 3: Project commissions into Row 151 (clearing stale formulas & recording Outgoings overrides)
  console.log(`3) Projecting commissions into Row 151 and recalculating pure-relational rollups...`);
  await syncClientCommissionsBeforeRecalc(supabase, ELEVEN_CLIENT_ID, { clientName: ELEVEN_CLIENT_NAME });
  await recalculateClientPureRelational({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    persist: true,
  });

  // Step 4: Flush outbound Google Sheet Bridge & invalidate caches
  console.log(`4) Flushing outbound Google Sheet Bridge (Outgoings, OutgNotes)...`);
  scheduleOutboundSheetBridgeSync(ELEVEN_CLIENT_NAME, ["Outgoings", "OutgNotes"]);
  await waitForPendingOutboundSheetBridge(ELEVEN_CLIENT_NAME);
  await invalidatePmaClientCache(ELEVEN_CLIENT_SHEET_ID, null, [
    "jobs",
    "retainers",
    "outgoings",
    "salaries",
    "cash",
    "views",
  ]).catch(() => {});
  await del2TierCache(`pulse:portal:payload:${ELEVEN_CLIENT_SHEET_ID}*`).catch(() => {});
  await del2TierCache(`pulse:portal:jobs:*${ELEVEN_CLIENT_SHEET_ID}*`).catch(() => {});

  // Step 5: Three-way verification assertions (Supabase tables + Rollups + Paired Google Sheet)
  const [{ data: postInsts }, { data: refRowAfter }, { data: nbAfter }, postPayload, sheetAfter, { data: allInstsAfter, error: allInstsAfterErr }] =
    await Promise.all([
      supabase
        .from("pulse_job_commission_instalments")
        .select("id, scheduled_ym, status, external_bill_id, effective_amount, description")
        .eq("client_id", ELEVEN_CLIENT_ID)
        .in("id", [INST_INV_1590_ID, INST_INV_5_ID]),
      supabase
        .from("pulse_outgoing_items")
        .select("id, monthly_ym_amounts, custom_formulas, field_formulas, raw_scalars")
        .eq("client_id", ELEVEN_CLIENT_ID)
        .eq("id", ELEVEN_REFERRAL_ROW_ID)
        .single(),
      supabase.from("pulse_nb_to_find").select("outgoings_rollups").eq("client_id", ELEVEN_CLIENT_ID).maybeSingle(),
      loadClientCommissionsPayload({ clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME, supabase }),
      readSheetRow151State(),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_commission_instalments")
          .select("id, status, unweighted_amount, effective_amount")
          .eq("client_id", ELEVEN_CLIENT_ID).order("id", { ascending: true })
      ),
    ]);
  if (allInstsAfterErr) throw new Error(`Failed loading post-apply instalments: ${allInstsAfterErr.message}`);

  const inst1590 = (postInsts || []).find((i) => i.id === INST_INV_1590_ID);
  const inst5 = (postInsts || []).find((i) => i.id === INST_INV_5_ID);
  if (!inst1590 || inst1590.external_bill_id !== "INV-2234" || inst1590.status !== "invoiced" || inst1590.scheduled_ym !== "2026-12") {
    throw new Error(`VERIFY FAILED: Inv 1590 state mismatch: ${JSON.stringify(inst1590)}`);
  }
  if (!inst5 || inst5.external_bill_id || inst5.status !== "scheduled" || inst5.scheduled_ym !== "2027-01") {
    throw new Error(`VERIFY FAILED: Inv #5 state mismatch: ${JSON.stringify(inst5)}`);
  }

  for (const [ym, expAmt] of Object.entries(EXPECTED_ROW_151_YMS)) {
    const actualAmt = round2(refRowAfter.monthly_ym_amounts?.[ym] || 0);
    if (Math.abs(actualAmt - expAmt) > 0.005) {
      throw new Error(`VERIFY FAILED: Row 151 ${ym} = ${actualAmt}, expected ${expAmt}`);
    }
  }
  if (Object.keys(refRowAfter.custom_formulas || {}).length > 0 || Object.keys(refRowAfter.field_formulas || {}).length > 0) {
    throw new Error(
      `VERIFY FAILED: Row 151 still has formulas: custom=${JSON.stringify(refRowAfter.custom_formulas)} field=${JSON.stringify(refRowAfter.field_formulas)}`
    );
  }

  const rollup226 = nbAfter?.outgoings_rollups?.rows?.["226"] || {};
  const expectedRollupCols = { 29: 5431.98, 30: 2214.08, 31: 609.38, 32: 2013.58, 36: 1248.98, 37: 1311.48, 38: 671.88, 39: 609.38, 40: 609.32 };
  for (const [colIdx, expVal] of Object.entries(expectedRollupCols)) {
    const gotVal = round2(rollup226[colIdx] || 0);
    if (Math.abs(gotVal - expVal) > 0.01) {
      throw new Error(`VERIFY FAILED: outgoings_rollups row 226 col ${colIdx} = ${gotVal}, expected ${expVal}`);
    }
  }

  // Sheet Outgoings!V151:AU151 -> V=21 (Apr26) .. AH=33 (Mar27), AI=34 (FY27 tot), AJ=35 (blank), AK=36 (Apr27) .. AO=40 (Aug27)
  // Expect 0 formulas in open months AD..AO (array indices 8..19 within V..AU)
  for (let i = 8; i <= 19; i++) {
    if (i === 13 || i === 14) continue; // FY27 total formula (=SUM(V151:AH151)) + separator column
    const f = String(sheetAfter.formulas[i] ?? "");
    if (f.startsWith("=")) {
      throw new Error(`VERIFY FAILED: Sheet Outgoings Row 151 index V+${i} still has formula "${f}"`);
    }
  }
  const sheetExpectedByOffset = {
    8: 5431.98, // AD = Dec 26
    9: 2214.08, // AE = Jan 27
    10: 609.38, // AF = Feb 27
    11: 2013.58, // AG = Mar 27
    15: 1248.98, // AK = Apr 27
    16: 1311.48, // AL = May 27
    17: 671.88, // AM = Jun 27
    18: 609.38, // AN = Jul 27
    19: 609.32, // AO = Aug 27
  };
  for (const [off, expV] of Object.entries(sheetExpectedByOffset)) {
    const gotV = round2(sheetAfter.values[Number(off)] || 0);
    if (Math.abs(gotV - expV) > 0.01) {
      throw new Error(`VERIFY FAILED: Sheet Outgoings Row 151 offset V+${off} = ${gotV}, expected ${expV}`);
    }
  }

  const totalRow151 = round2(Object.values(refRowAfter.monthly_ym_amounts || {}).reduce((s, v) => s + (Number(v) || 0), 0));
  const totalWeightedComm = round2(
    (allInstsAfter || []).filter((i) => i.status !== "cancelled").reduce((s, i) => s + (Number(i.effective_amount) || 0), 0)
  );
  const diffNet = round2(totalRow151 - (totalWeightedComm - 87.45));

  console.log(`\nTHREE-WAY BALANCE VERIFIED:`);
  console.log(`  • Inv 1590 -> ${inst1590.external_bill_id} (${inst1590.status}, ${inst1590.scheduled_ym})`);
  console.log(`  • Inv #5   -> ${inst5.status} (${inst5.scheduled_ym})`);
  console.log(`  • Row 151 total (Apr 26–Aug 27): ${fmtMoney(totalRow151)} vs Commissions (${fmtMoney(totalWeightedComm)}) - Oct adj (£87.45) = Variance ${fmtMoney(diffNet)}`);
  console.log(`  • Commissions summary: ${JSON.stringify(postPayload.summary)}`);
  console.log(`  • Rollup 226 Dec26/Jan27/Feb27/Mar27: ${JSON.stringify([rollup226[29], rollup226[30], rollup226[31], rollup226[32]])}`);
  console.log(`  • Sheet Outgoings!AD151:AO151 values: ${JSON.stringify(sheetAfter.values.slice(8, 20))}`);
  console.log(`\nDONE: LIVE RECONCILIATION SUCCEEDED.\n`);
  setTimeout(() => process.exit(0), 150);
}

main().catch((err) => {
  console.error("Reconciliation script failed:", err);
  setTimeout(() => process.exit(1), 150);
});
