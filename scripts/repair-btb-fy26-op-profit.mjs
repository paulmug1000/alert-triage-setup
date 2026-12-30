/**
 * ============================================================================
 * BEYOND THE BLUEPRINT (BTB) FY26 OP-PROFIT & COMMISSIONS REPAIR SCRIPT
 * ============================================================================
 * Repairs 3 issues observed after the initial BtB Commissions cutover:
 *   1. Restores 14 custom column `K` / `U` cell formulas on BtB's Google Sheet
 *      `Confirmed` tab (`Rows 43, 65, 75, 84, 86, 91, 99, 114, 138, 141, 154, 167`)
 *      whose slot coordinates shifted when `403` win-fee slots were detached,
 *      pulling the evaluated totals cleanly into Supabase via inbound Bridge sync.
 *   2. Removes the 24 duplicate CRM-created Confirmed commission agreements
 *      generated before `_commissionCrmSkip` was preserved across Sheet Bridge
 *      syncs, and re-stamps `_commissionCrmSkip: true` on non-seeded historical
 *      Confirmed jobs (`Rows 27..177`).
 *   3. Clears stale `PL_TXN_FINGERPRINTS` and backfills exact Xero `403`
 *      (`Successful proposal development fees`) closed-month actuals (`2025-01`..
 *      `2026-11`) onto `Outgoings Row 153`, then re-runs Commissions + pure
 *      relational recalculation + outbound Google Sheet Bridge sync and
 *      verifies Pulse vs Google Sheet P&L parity & CrossCheck alignment.
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`): zero DB or Google Sheet writes.
 *   - Requires explicit `--apply` flag to mutate live state.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import { invalidateTenantKeyInfoCache, loadTenantKeyInfo } from "../services/tenantKeyInfoService.js";
import {
  checkAndSyncClientSheetBridge,
  waitForPendingOutboundSheetBridge,
} from "../services/clientSheetBridgeService.js";
import { syncClientCommissionsBeforeRecalc } from "../services/commissionsService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { evaluateClientAccountingCrossCheck } from "../services/accountingCrossCheckService.js";
import { del2TierCache, invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";
const BTB_CLIENT_SHEET_ID = "1MNsDQzTSuVylNCL2MUTqLjmQfd1NtkLhWsmrebyyqhE";
const BTB_OUTGOING_PROPOSAL_ID = "e64a6e56-870e-4b95-9c5f-cd868d4ae547";
const PL_ARCHIVE_KEY = `cross_check_pl_archive:${BTB_CLIENT_ID}`;

const SEEDED_CONFIRMED_ROWS = new Set([104, 108, 114, 117, 132, 145, 149, 152, 154, 167, 172, 173, 175, 177]);

const EXPECTED_FY25_403_TOTAL = 64924.38;
const EXPECTED_FY26_JAN_NOV_403_TOTAL = 37855.72;

const CONFIRMED_STATIC_FY25_ROWS = [27, 28, 29, 30, 32, 33, 34, 39, 40, 41];
const PIPELINE_ZERO_ROWS = [3, 4, 5];
const PIPELINE_ALIGN_ROWS = [6, 7, 8, 9, 11, 12, 13, 14];
const DASHBOARD_PARITY_ROWS = [9, 12, 13, 16, 18, 26, 30];

const CONFIRMED_FORMULA_REPAIRS = [
  { row: 43, colLetter: "K", range: "Confirmed!K43", formula: "=BY43+CF43+CM43+BY44+CF44", expected: 22000 },
  { row: 65, colLetter: "K", range: "Confirmed!K65", formula: "=BY65+CF65", expected: 6000 },
  { row: 75, colLetter: "K", range: "Confirmed!K75", formula: "=BY75", expected: 3750 },
  { row: 84, colLetter: "K", range: "Confirmed!K84", formula: "=BY84", expected: 2000 },
  { row: 86, colLetter: "K", range: "Confirmed!K86", formula: "=BY86+CF86+CM86+BY87+CF87", expected: 23271.25 },
  { row: 91, colLetter: "K", range: "Confirmed!K91", formula: "=BY91+CF91+CM91+BY92", expected: 15937.5 },
  { row: 99, colLetter: "K", range: "Confirmed!K99", formula: "=BY99+CF99+CM99+BY100+CF100+CM100", expected: 2052.18 },
  { row: 99, colLetter: "U", range: "Confirmed!U99", formula: "=(I99-Q99)*T99", expected: 0 },
  { row: 114, colLetter: "K", range: "Confirmed!K114", formula: "=BY114+CF114", expected: 3790 },
  { row: 138, colLetter: "K", range: "Confirmed!K138", formula: "=BY138+CF138+CM138+BY139", expected: 20564.75 },
  { row: 138, colLetter: "U", range: "Confirmed!U138", formula: "=(I138-Q138)*T138", expected: 0 },
  { row: 141, colLetter: "K", range: "Confirmed!K141", formula: "=BY141+CF141+CM141+BY142", expected: 47936 },
  { row: 154, colLetter: "K", range: "Confirmed!K154", formula: "=BY154+CF154+CM154+BY155+CF155", expected: 14114.06 },
  { row: 167, colLetter: "K", range: "Confirmed!K167", formula: "=BY167+CF167+CM167+BY168+CF168", expected: 42005.01 },
];

const COMMISSION_NOTE_MARKER = "[Auto Commission]";

function round2(n) {
  const num = Number(n) || 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function fmtMoney(n) {
  const v = round2(n);
  return `${v < 0 ? "-" : ""}£${Math.abs(v).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function stripAutoCommissionNote(existingNote) {
  const raw = String(existingNote || "");
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let inCommBlock = false;
  for (const ln of lines) {
    if (ln.includes(COMMISSION_NOTE_MARKER)) {
      inCommBlock = true;
      continue;
    }
    if (inCommBlock) {
      if (/^\s{2,}-\s+/.test(ln)) continue;
      inCommBlock = false;
    }
    kept.push(ln);
  }
  return kept.join("\n").trim();
}

function outgoingsColForYm(ym) {
  const [yStr, mStr] = String(ym).split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (y === 2025 && m >= 1 && m <= 12) return 5 + m; // 6..17
  if (y === 2026 && m >= 1 && m <= 12) return 20 + m; // 21..32
  if (y === 2027 && m >= 1 && m <= 12) return 35 + m; // 36..47
  return null;
}

function monthRange(startY, startM, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(startY, startM - 1 + i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

async function run() {
  const applyMode = new Set(process.argv.slice(2)).has("--apply");
  if (!isSupabaseConfigured()) throw new Error("Supabase environment variables are not configured.");

  const liveSb = getSupabaseAdmin();
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Google Sheets service account client unavailable.");

  console.log(`\n========================================================================`);
  console.log(`Beyond the Blueprint FY26 Op-Profit & Commissions Repair (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"})`);
  console.log(`========================================================================`);

  // 1. Load pre-flight state
  const [
    tki,
    archiveRes,
    pl26Res,
    jobsRes,
    expsRes,
    agrsRes,
    out153Res,
    sheetFRes,
    sheetVRes,
    pipeFRes,
    pipeVRes,
  ] = await Promise.all([
    loadTenantKeyInfo(BTB_CLIENT_ID, { bypassCache: true, supabase: liveSb }),
    liveSb.from("system_config").select("value").eq("key", PL_ARCHIVE_KEY).maybeSingle(),
    fetchAllPagedRows(() =>
      liveSb
        .from("accounting_pl_lines")
        .select("id, source_tab, sheet_row_num, account_name, monthly_amounts")
        .eq("client_id", BTB_CLIENT_ID)
        .eq("source_tab", "PLFromApp").order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      liveSb
        .from("pulse_jobs")
        .select(
          "id, tab_type, sheet_row_num, customer_name, job_name, revenue, jc_job_revenue, direct_costs, jc_contractor_costs, jc_external_costs, jc_prop_succ_fee_pct, raw_scalars, custom_formulas, field_formulas, semantic_formulas, extra_fields"
        )
        .eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      liveSb
        .from("pulse_job_expenses")
        .select("id, job_id, amount, is_placeholder, raw_cells")
        .eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      liveSb
        .from("pulse_job_commissions")
        .select("id, client_id, job_id, tab_type, payee_display_name, rate_pct, source, crm_locked")
        .eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    liveSb.from("pulse_outgoing_items").select("*").eq("client_id", BTB_CLIENT_ID).eq("id", BTB_OUTGOING_PROPOSAL_ID).single(),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      range: "Confirmed!A2:EA187",
      valueRenderOption: "FORMULA",
    }),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      range: "Confirmed!A2:EA187",
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      range: "Pipeline!A2:AI80",
      valueRenderOption: "FORMULA",
    }),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      range: "Pipeline!A2:AI80",
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
  ]);

  if (pl26Res?.error) throw new Error(`Failed loading BtB accounting_pl_lines: ${pl26Res.error.message || pl26Res.error}`);
  if (jobsRes?.error) throw new Error(`Failed loading BtB pulse_jobs: ${jobsRes.error.message || jobsRes.error}`);
  if (expsRes?.error) throw new Error(`Failed loading BtB pulse_job_expenses: ${expsRes.error.message || expsRes.error}`);
  if (agrsRes?.error) throw new Error(`Failed loading BtB pulse_job_commissions: ${agrsRes.error.message || agrsRes.error}`);
  if (!tki) throw new Error("PRE-FLIGHT ABORT: BtB tenant_key_info not found.");
  if (!out153Res.data) throw new Error("PRE-FLIGHT ABORT: BtB Outgoings Row 153 not found.");

  // Parse FY25 403 actuals from archive
  const archiveParsed =
    typeof archiveRes.data?.value === "string"
      ? JSON.parse(archiveRes.data.value)
      : archiveRes.data?.value || null;
  const archive403Row = (archiveParsed?.rows || []).find((r) =>
    /successful proposal development fees/i.test(String(r?.account_name || ""))
  );
  if (!archive403Row || !Array.isArray(archive403Row.monthly_amounts) || archive403Row.monthly_amounts.length < 12) {
    throw new Error("PRE-FLIGHT ABORT: Archived FY25 403 row not found in cross_check_pl_archive.");
  }

  // Parse FY26 Jan-Nov 403 actuals from accounting_pl_lines (PLFromApp)
  const pl26403Row = (pl26Res.data || []).find((r) =>
    /successful proposal development fees/i.test(String(r?.account_name || ""))
  );
  if (!pl26403Row || !Array.isArray(pl26403Row.monthly_amounts) || pl26403Row.monthly_amounts.length < 11) {
    throw new Error("PRE-FLIGHT ABORT: FY26 PLFromApp 403 row not found.");
  }

  const closed403ByYm = {};
  const fy25Months = monthRange(2025, 1, 12);
  let fy25Sum = 0;
  for (let i = 0; i < 12; i++) {
    const val = round2(archive403Row.monthly_amounts[i] || 0);
    closed403ByYm[fy25Months[i]] = val;
    fy25Sum = round2(fy25Sum + val);
  }
  const fy26ClosedMonths = monthRange(2026, 1, 11); // Jan..Nov 2026
  let fy26JanNovSum = 0;
  for (let i = 0; i < 11; i++) {
    const val = round2(pl26403Row.monthly_amounts[i] || 0);
    closed403ByYm[fy26ClosedMonths[i]] = val;
    fy26JanNovSum = round2(fy26JanNovSum + val);
  }

  if (fy25Sum !== EXPECTED_FY25_403_TOTAL) {
    throw new Error(`PRE-FLIGHT ABORT: FY25 403 sum mismatch. Expected ${EXPECTED_FY25_403_TOTAL}, got ${fy25Sum}`);
  }
  if (fy26JanNovSum !== EXPECTED_FY26_JAN_NOV_403_TOTAL) {
    throw new Error(
      `PRE-FLIGHT ABORT: FY26 Jan-Nov 403 sum mismatch. Expected ${EXPECTED_FY26_JAN_NOV_403_TOTAL}, got ${fy26JanNovSum}`
    );
  }

  const allJobs = jobsRes.data || [];
  const confirmedJobs = allJobs.filter((j) => j.tab_type === "confirmed");
  const pipelineJobs = allJobs.filter((j) => j.tab_type === "pipeline");
  const confJobByRow = new Map(confirmedJobs.map((j) => [Number(j.sheet_row_num), j]));
  const pipeJobByRow = new Map(pipelineJobs.map((j) => [Number(j.sheet_row_num), j]));
  const jobById = new Map(confirmedJobs.map((j) => [j.id, j]));

  // Identify duplicate CRM agreements on historical Confirmed rows (< 178)
  const duplicateAgrs = (agrsRes.data || []).filter((a) => {
    if (a.tab_type !== "confirmed" || a.source !== "crm" || a.crm_locked) return false;
    const job = jobById.get(a.job_id);
    return job && Number(job.sheet_row_num) > 0 && Number(job.sheet_row_num) < 178;
  });
  for (const d of duplicateAgrs) {
    const job = jobById.get(d.job_id);
    if (SEEDED_CONFIRMED_ROWS.has(Number(job?.sheet_row_num))) {
      throw new Error(`SAFETY ABORT: Duplicate CRM agreement ${d.id} overlaps seeded row ${job?.sheet_row_num}`);
    }
  }
  if (duplicateAgrs.length !== 24 && duplicateAgrs.length !== 0) {
    throw new Error(`PRE-FLIGHT ABORT: Expected 24 (or 0 if already cleaned) duplicate CRM agreements, found ${duplicateAgrs.length}`);
  }

  // Jobs to ensure _commissionCrmSkip = true
  const jobsToStampSkip = confirmedJobs.filter((j) => {
    const r = Number(j.sheet_row_num);
    return r >= 27 && r < 178 && !SEEDED_CONFIRMED_ROWS.has(r) && j.extra_fields?._commissionCrmSkip !== true;
  });

  // Compute pending Sheet & DB repairs
  const fRows = sheetFRes.data.values || [];
  const vRows = sheetVRes.data.values || [];
  const pipeFRows = pipeFRes.data.values || [];
  const pipeVRows = pipeVRes.data.values || [];

  const pendingSheetUpdates = []; // { range, value, desc }
  const pendingDbJobUpdates = []; // { jobId, tabType, rowNum, label, patch }
  const pendingPlaceholderDeletes = []; // expense IDs on Pipeline 3..5

  // (a) Confirmed K/U Sheet formula repairs
  const pendingFormulaRepairs = [];
  for (const rep of CONFIRMED_FORMULA_REPAIRS) {
    const rIdx = rep.row - 2;
    const cIdx = rep.colLetter === "U" ? 20 : 10;
    const curForm = String(fRows[rIdx]?.[cIdx] ?? "");
    const curVal = round2(vRows[rIdx]?.[cIdx] ?? 0);
    if (curForm !== rep.formula) {
      pendingFormulaRepairs.push({ ...rep, curForm, curVal });
      pendingSheetUpdates.push({
        range: rep.range,
        value: rep.formula,
        desc: `${rep.range}: '${curForm}' (${fmtMoney(curVal)}) -> '${rep.formula}' (${fmtMoney(rep.expected)})`,
      });
    }
  }

  // (b) Confirmed 12 repaired rows DB sync
  for (const rep of CONFIRMED_FORMULA_REPAIRS) {
    if (rep.colLetter !== "K") continue;
    const job = confJobByRow.get(rep.row);
    if (!job) throw new Error(`PRE-FLIGHT ABORT: Confirmed job row ${rep.row} not found in DB.`);
    const expectedK = round2(rep.expected);
    const extCosts = round2(job.jc_external_costs || 0);
    const newDc = round2(expectedK + extCosts);
    const uFormula = `=(I${rep.row}-Q${rep.row})*T${rep.row}`;

    const needsDbSync =
      round2(job.jc_contractor_costs) !== expectedK ||
      round2(job.direct_costs) !== newDc ||
      String(job.custom_formulas?.["0:10"] || "") !== rep.formula ||
      String(job.custom_formulas?.["0:20"] || "") !== uFormula;

    if (needsDbSync) {
      const nextRaw = { ...(job.raw_scalars || {}) };
      nextRaw["10"] = expectedK;
      nextRaw["20"] = 0;
      nextRaw["33"] = newDc === 0 ? "" : newDc;
      delete nextRaw["19"];
      delete nextRaw["21"];
      if (Number.isFinite(Number(nextRaw["13"]))) {
        nextRaw["14"] = Number(nextRaw["13"]) - expectedK;
      }

      const nextCf = { ...(job.custom_formulas || {}) };
      nextCf["0:10"] = rep.formula;
      nextCf["0:20"] = uFormula;

      const nextFf = { ...(job.field_formulas || {}) };
      if (Object.prototype.hasOwnProperty.call(nextFf, "jc_contractor_costs") && nextFf.jc_contractor_costs) {
        nextFf.jc_contractor_costs = rep.formula;
      }

      const nextSf = { ...(job.semantic_formulas || {}) };
      if (nextSf._computed && typeof nextSf._computed === "object") {
        const nextComp = { ...nextSf._computed, jc_prop_succ_fee_amt: 0 };
        if (Number.isFinite(Number(nextComp.jc_equiv_contractor_costs))) {
          nextComp.jc_contractor_costs_check = Number(nextComp.jc_equiv_contractor_costs) - expectedK;
        }
        nextSf._computed = nextComp;
      }
      if (nextSf._exact && typeof nextSf._exact === "object") {
        nextSf._exact = {
          ...nextSf._exact,
          jc_contractor_costs: expectedK,
          direct_costs: newDc,
        };
      }

      pendingDbJobUpdates.push({
        jobId: job.id,
        tabType: "confirmed",
        rowNum: rep.row,
        label: `Confirmed Row ${rep.row} (${job.job_name}): K ${fmtMoney(job.jc_contractor_costs)} -> ${fmtMoney(expectedK)}, DC ${fmtMoney(job.direct_costs)} -> ${fmtMoney(newDc)}`,
        patch: {
          jc_contractor_costs: expectedK,
          direct_costs: newDc,
          jc_prop_succ_fee_pct: null,
          jc_prop_succ_fee_rec: "",
          raw_scalars: nextRaw,
          custom_formulas: nextCf,
          field_formulas: nextFf,
          semantic_formulas: nextSf,
        },
      });
    }
  }

  // (c) Confirmed FY25 static U/AH rows on Google Sheet (and K32 rounding)
  for (const r of CONFIRMED_STATIC_FY25_ROWS) {
    const job = confJobByRow.get(r);
    if (!job) throw new Error(`PRE-FLIGHT ABORT: Confirmed FY25 job row ${r} not found in DB.`);
    const targetDc = round2(job.direct_costs);
    const targetK = round2(job.jc_contractor_costs);
    if (targetDc !== targetK) {
      throw new Error(`PRE-FLIGHT ABORT: Confirmed row ${r} DB direct_costs (${targetDc}) !== jc_contractor_costs (${targetK})`);
    }
    const rIdx = r - 2;
    const curFormU = String(fRows[rIdx]?.[20] ?? "");
    const curValU = round2(vRows[rIdx]?.[20] ?? 0);
    if (curFormU !== "" || curValU !== 0) {
      pendingSheetUpdates.push({
        range: `Confirmed!U${r}`,
        value: "",
        desc: `Confirmed!U${r}: '${curFormU}' (${fmtMoney(curValU)}) -> ""`,
      });
    }
    const curValAH = round2(vRows[rIdx]?.[33] ?? 0);
    if (curValAH !== targetDc) {
      pendingSheetUpdates.push({
        range: `Confirmed!AH${r}`,
        value: targetDc,
        desc: `Confirmed!AH${r}: ${fmtMoney(curValAH)} -> ${fmtMoney(targetDc)}`,
      });
    }
    if (r === 32) {
      const curK32Raw = vRows[rIdx]?.[10] ?? "";
      const curK32Num = round2(curK32Raw || 0);
      if (curK32Num !== 30456.12 || String(curK32Raw) !== "30456.12") {
        pendingSheetUpdates.push({
          range: "Confirmed!K32",
          value: 30456.12,
          desc: `Confirmed!K32: ${curK32Raw} -> 30456.12`,
        });
      }
      if (job.raw_scalars?.["10"] !== 30456.12) {
        pendingDbJobUpdates.push({
          jobId: job.id,
          tabType: "confirmed",
          rowNum: 32,
          label: `Confirmed Row 32 raw_scalars["10"]: ${job.raw_scalars?.["10"]} -> 30456.12`,
          patch: {
            raw_scalars: { ...(job.raw_scalars || {}), "10": 30456.12 },
          },
        });
      }
    }
  }

  // (d) Pipeline Sheet & DB alignment
  for (let i = 0; i < pipeFRows.length; i++) {
    const r = i + 2;
    const fAH = String(pipeFRows[i]?.[33] ?? "");
    if (fAH.includes("0.1")) {
      const cleanFormula = `=if(AG${r}="","",((AG${r}/KeyInfo!$D$12)*KeyInfo!$D$13))`;
      pendingSheetUpdates.push({
        range: `Pipeline!AH${r}`,
        value: cleanFormula,
        desc: `Pipeline!AH${r}: strip +(AG${r}*0.1) -> '${cleanFormula}'`,
      });
    }
  }

  const expsByJobId = new Map();
  for (const e of expsRes.data || []) {
    if (!e.job_id) continue;
    const arr = expsByJobId.get(e.job_id) || [];
    arr.push(e);
    expsByJobId.set(e.job_id, arr);
  }

  for (const r of PIPELINE_ZERO_ROWS) {
    const rIdx = r - 2;
    const curValU = String(pipeVRows[rIdx]?.[20] ?? "");
    const curFormU = String(pipeFRows[rIdx]?.[20] ?? "");
    if (curValU !== "" || curFormU !== "") {
      pendingSheetUpdates.push({
        range: `Pipeline!U${r}`,
        value: "",
        desc: `Pipeline!U${r}: '${curFormU || curValU}' -> ""`,
      });
    }
    const curValAH = String(pipeVRows[rIdx]?.[33] ?? "");
    const curFormAH = String(pipeFRows[rIdx]?.[33] ?? "");
    if (curValAH !== "" || curFormAH !== "") {
      pendingSheetUpdates.push({
        range: `Pipeline!AH${r}`,
        value: "",
        desc: `Pipeline!AH${r}: '${curFormAH || curValAH}' -> ""`,
      });
    }

    const pj = pipeJobByRow.get(r);
    if (pj) {
      const pjPhIds = (expsByJobId.get(pj.id) || []).filter((e) => e.is_placeholder).map((e) => e.id);
      for (const phId of pjPhIds) pendingPlaceholderDeletes.push(phId);

      const hasFormulaOrAmt =
        round2(pj.direct_costs) !== 0 ||
        (pj.raw_scalars?.["33"] !== "" && pj.raw_scalars?.["33"] !== undefined) ||
        Boolean(pj.custom_formulas?.["0:33"]) ||
        Boolean(pj.field_formulas?.direct_costs) ||
        Boolean(pj.semantic_formulas?.direct_costs);

      if (hasFormulaOrAmt) {
        const nextRaw = { ...(pj.raw_scalars || {}), "33": "" };
        delete nextRaw["19"];
        delete nextRaw["20"];
        delete nextRaw["21"];

        const nextCf = { ...(pj.custom_formulas || {}) };
        delete nextCf["0:33"];

        const nextFf = { ...(pj.field_formulas || {}) };
        delete nextFf.direct_costs;

        const nextSf = { ...(pj.semantic_formulas || {}) };
        delete nextSf.direct_costs;
        if (nextSf._exact && typeof nextSf._exact === "object") {
          nextSf._exact = { ...nextSf._exact, direct_costs: 0 };
        }

        pendingDbJobUpdates.push({
          jobId: pj.id,
          tabType: "pipeline",
          rowNum: r,
          label: `Pipeline Row ${r} (${pj.job_name}): direct_costs ${fmtMoney(pj.direct_costs)} -> £0.00 (placeholders to delete: ${pjPhIds.length})`,
          patch: {
            direct_costs: 0,
            raw_scalars: nextRaw,
            custom_formulas: nextCf,
            field_formulas: nextFf,
            semantic_formulas: nextSf,
          },
        });
      }
    }
  }

  for (const r of PIPELINE_ALIGN_ROWS) {
    const pj = pipeJobByRow.get(r);
    if (!pj) throw new Error(`PRE-FLIGHT ABORT: Pipeline job row ${r} not found in DB.`);
    const targetPipeDc = round2(pj.direct_costs);
    const rIdx = r - 2;
    const curValU = String(pipeVRows[rIdx]?.[20] ?? "");
    const curFormU = String(pipeFRows[rIdx]?.[20] ?? "");
    if (curValU !== "" || curFormU !== "") {
      pendingSheetUpdates.push({
        range: `Pipeline!U${r}`,
        value: "",
        desc: `Pipeline!U${r}: '${curFormU || curValU}' -> ""`,
      });
    }
    const curValAH = round2(pipeVRows[rIdx]?.[33] ?? 0);
    if (curValAH !== targetPipeDc) {
      pendingSheetUpdates.push({
        range: `Pipeline!AH${r}`,
        value: targetPipeDc,
        desc: `Pipeline!AH${r}: ${fmtMoney(curValAH)} -> ${fmtMoney(targetPipeDc)}`,
      });
    }
  }

  console.log(`\nPre-flight checks passed:`);
  console.log(`  - Sheet cell updates queued: ${pendingSheetUpdates.length} (${pendingFormulaRepairs.length} Confirmed formula repairs)`);
  for (const u of pendingSheetUpdates) {
    console.log(`      ${u.desc}`);
  }
  console.log(`  - DB pulse_jobs updates queued: ${pendingDbJobUpdates.length}`);
  for (const dj of pendingDbJobUpdates) {
    console.log(`      ${dj.label}`);
  }
  console.log(`  - Pipeline rows 3..5 placeholders to delete: ${pendingPlaceholderDeletes.length}`);
  console.log(`  - Duplicate CRM agreements (< row 178) to delete: ${duplicateAgrs.length}`);
  console.log(`  - Non-seeded historical Confirmed jobs (rows 27..177) to stamp _commissionCrmSkip: ${jobsToStampSkip.length}`);
  console.log(`  - Closed Xero 403 P&L actuals to backfill onto Outgoings Row 153:`);
  console.log(`      FY25 (2025-01..2025-12): ${fmtMoney(fy25Sum)}`);
  console.log(`      FY26 (2026-01..2026-11): ${fmtMoney(fy26JanNovSum)}`);

  if (!applyMode) {
    console.log(`\nDRY-RUN COMPLETE: 0 live DB/Sheet writes executed. Pass --apply to execute.\n`);
    setTimeout(() => process.exit(0), 150);
    return;
  }

  // ========================================================================
  // LIVE --apply EXECUTION
  // ========================================================================
  // Step A: Write all queued Confirmed & Pipeline updates directly to Google Sheet
  if (pendingSheetUpdates.length > 0) {
    for (let i = 0; i < pendingSheetUpdates.length; i += 200) {
      const chunk = pendingSheetUpdates.slice(i, i + 200);
      await rawSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: chunk.map((u) => ({
            range: u.range,
            values: [[u.value]],
          })),
        },
      });
    }
    console.log(`\nWrote ${pendingSheetUpdates.length} cell updates to Google Sheet (Confirmed & Pipeline).`);
  }

  // Step B: Apply queued pulse_jobs updates & Pipeline 3..5 placeholder deletions
  for (const dj of pendingDbJobUpdates) {
    const { error: jobUpdErr } = await liveSb
      .from("pulse_jobs")
      .update(dj.patch)
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", dj.jobId);
    if (jobUpdErr) {
      throw new Error(`Failed updating ${dj.tabType} row ${dj.rowNum} (${dj.jobId}): ${jobUpdErr.message}`);
    }
  }
  if (pendingDbJobUpdates.length > 0) {
    console.log(`Applied ${pendingDbJobUpdates.length} pulse_jobs updates in Supabase.`);
  }
  if (pendingPlaceholderDeletes.length > 0) {
    for (let i = 0; i < pendingPlaceholderDeletes.length; i += 200) {
      const { error: delPhErr } = await liveSb
        .from("pulse_job_expenses")
        .delete()
        .eq("client_id", BTB_CLIENT_ID)
        .in("id", pendingPlaceholderDeletes.slice(i, i + 200));
      if (delPhErr) throw new Error(`Failed deleting Pipeline 3..5 placeholders: ${delPhErr.message}`);
    }
    console.log(`Deleted ${pendingPlaceholderDeletes.length} placeholders on Pipeline rows 3..5.`);
  }

  // Step C: Delete duplicate CRM Confirmed agreements & stamp _commissionCrmSkip on historical rows
  if (duplicateAgrs.length > 0) {
    const dupIds = duplicateAgrs.map((d) => d.id);
    const { data: dupInsts, error: dupInstErr } = await fetchAllPagedRows(() =>
      liveSb
        .from("pulse_job_commission_instalments")
        .select("id")
        .eq("client_id", BTB_CLIENT_ID)
        .in("commission_id", dupIds).order("id", { ascending: true })
    );
    if (dupInstErr) throw new Error(`Failed loading duplicate commission instalments: ${dupInstErr.message}`);
    const dupInstIds = (dupInsts || []).map((i) => i.id).filter(Boolean);
    if (dupInstIds.length > 0) {
      for (let i = 0; i < dupInstIds.length; i += 200) {
        const { error: delCeErr } = await liveSb
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", BTB_CLIENT_ID)
          .in("commission_instalment_id", dupInstIds.slice(i, i + 200));
        if (delCeErr) throw new Error(`Failed clearing duplicate contractor entries: ${delCeErr.message}`);
      }
      for (let i = 0; i < dupInstIds.length; i += 200) {
        const { error: delInstErr } = await liveSb
          .from("pulse_job_commission_instalments")
          .delete()
          .eq("client_id", BTB_CLIENT_ID)
          .in("id", dupInstIds.slice(i, i + 200));
        if (delInstErr) throw new Error(`Failed deleting duplicate instalments: ${delInstErr.message}`);
      }
    }
    const { error: delAgrErr } = await liveSb
      .from("pulse_job_commissions")
      .delete()
      .eq("client_id", BTB_CLIENT_ID)
      .in("id", dupIds);
    if (delAgrErr) throw new Error(`Failed deleting duplicate CRM agreements: ${delAgrErr.message}`);
    console.log(`Deleted ${dupIds.length} duplicate historical CRM commission agreements (${dupInstIds.length} instalments).`);
  }

  // Re-fetch confirmed jobs to stamp _commissionCrmSkip cleanly without clobbering prior updates
  const { data: freshJobs, error: freshJobsErr } = await fetchAllPagedRows(() =>
    liveSb
      .from("pulse_jobs")
      .select("id, sheet_row_num, extra_fields")
      .eq("client_id", BTB_CLIENT_ID)
      .eq("tab_type", "confirmed").order("id", { ascending: true })
  );
  if (freshJobsErr) throw new Error(`Failed loading confirmed jobs for _commissionCrmSkip stamp: ${freshJobsErr.message}`);
  let stampedSkipCount = 0;
  for (const fj of freshJobs || []) {
    const r = Number(fj.sheet_row_num);
    if (r < 27 || r >= 178 || SEEDED_CONFIRMED_ROWS.has(r)) continue;
    if (fj.extra_fields?._commissionCrmSkip === true) continue;
    const { error: stampErr } = await liveSb
      .from("pulse_jobs")
      .update({ extra_fields: { ...(fj.extra_fields || {}), _commissionCrmSkip: true } })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", fj.id);
    if (stampErr) throw new Error(`Failed stamping _commissionCrmSkip on job ${fj.id}: ${stampErr.message}`);
    stampedSkipCount++;
  }
  console.log(`Stamped _commissionCrmSkip: true on ${stampedSkipCount} non-seeded historical Confirmed jobs.`);

  // Step D: Clear stale PL_TXN_FINGERPRINTS on tenant_key_info
  const nextConnState = structuredClone(tki.connector_state || {});
  let clearedFp = false;
  if (nextConnState.script_properties && typeof nextConnState.script_properties === "object") {
    if (Object.prototype.hasOwnProperty.call(nextConnState.script_properties, "PL_TXN_FINGERPRINTS")) {
      delete nextConnState.script_properties.PL_TXN_FINGERPRINTS;
      clearedFp = true;
    }
  }
  if (nextConnState.script_props && typeof nextConnState.script_props === "object") {
    if (Object.prototype.hasOwnProperty.call(nextConnState.script_props, "PL_TXN_FINGERPRINTS")) {
      delete nextConnState.script_props.PL_TXN_FINGERPRINTS;
      clearedFp = true;
    }
  }
  if (clearedFp) {
    const { error: tkiErr } = await liveSb
      .from("tenant_key_info")
      .update({ connector_state: nextConnState })
      .eq("client_id", BTB_CLIENT_ID);
    if (tkiErr) throw new Error(`Failed clearing PL_TXN_FINGERPRINTS: ${tkiErr.message}`);
    console.log(`Cleared stale PL_TXN_FINGERPRINTS in tenant_key_info.`);
  }

  // Step E: Backfill closed Xero 403 actuals (2025-01..2026-11) onto Outgoings Row 153
  const outRow = out153Res.data;
  const nextYmAmounts = { ...(outRow.monthly_ym_amounts || {}) };
  const nextColAmounts = { ...(outRow.monthly_amounts || {}) };
  const nextRawScalars = { ...(outRow.raw_scalars || {}) };
  const nextFieldNotes = { ...(outRow.field_notes || {}) };
  const nextCellNotes = { ...(outRow.cell_notes || {}) };

  const prevProj =
    nextRawScalars._commissionProjectedByYm && typeof nextRawScalars._commissionProjectedByYm === "object"
      ? { ...nextRawScalars._commissionProjectedByYm }
      : {};

  for (const [ym, val] of Object.entries(closed403ByYm)) {
    nextYmAmounts[ym] = round2(val);
    const col = outgoingsColForYm(ym);
    if (col !== null) nextColAmounts[String(col)] = round2(val);
    delete prevProj[ym];

    const prevFNote = String(nextFieldNotes[`ym:${ym}`] || "");
    const strippedFNote = stripAutoCommissionNote(prevFNote);
    if (strippedFNote) nextFieldNotes[`ym:${ym}`] = strippedFNote;
    else delete nextFieldNotes[`ym:${ym}`];

    if (col !== null) {
      const prevCNote = String(nextCellNotes[String(col)] || "");
      const strippedCNote = stripAutoCommissionNote(prevCNote);
      if (strippedCNote) nextCellNotes[String(col)] = strippedCNote;
      else delete nextCellNotes[String(col)];
    }
  }
  if (Object.keys(prevProj).length > 0) nextRawScalars._commissionProjectedByYm = prevProj;
  else delete nextRawScalars._commissionProjectedByYm;

  const fy1Sum = round2(monthRange(2025, 1, 12).reduce((s, ym) => s + (Number(nextYmAmounts[ym]) || 0), 0));
  const fy2Sum = round2(monthRange(2026, 1, 12).reduce((s, ym) => s + (Number(nextYmAmounts[ym]) || 0), 0));
  const fy3Sum = round2(monthRange(2027, 1, 12).reduce((s, ym) => s + (Number(nextYmAmounts[ym]) || 0), 0));
  const nextFyTotals = { ...(outRow.fy_totals || {}), 1: fy1Sum, 2: fy2Sum, 3: fy3Sum };

  const { error: outUpdErr } = await liveSb
    .from("pulse_outgoing_items")
    .update({
      monthly_ym_amounts: nextYmAmounts,
      monthly_amounts: nextColAmounts,
      raw_scalars: nextRawScalars,
      field_notes: nextFieldNotes,
      cell_notes: nextCellNotes,
      fy_totals: nextFyTotals,
    })
    .eq("client_id", BTB_CLIENT_ID)
    .eq("id", BTB_OUTGOING_PROPOSAL_ID);
  if (outUpdErr) throw new Error(`Failed backfilling Outgoings Row 153 actuals: ${outUpdErr.message}`);
  console.log(`Backfilled Outgoings Row 153 closed Xero 403 actuals (2025-01..2026-11).`);

  // Step F: Sync Commissions + Recalculate Pure Relational (with persist: true!)
  console.log(`\nRunning syncClientCommissionsBeforeRecalc + recalculateClientPureRelational (persist: true)...`);
  await syncClientCommissionsBeforeRecalc(liveSb, BTB_CLIENT_ID, { clientName: BTB_CLIENT_NAME });
  await recalculateClientPureRelational({
    clientId: BTB_CLIENT_ID,
    clientName: BTB_CLIENT_NAME,
    persist: true,
    forceRefreshHeaders: true,
  });

  // Step G: Cache invalidation & bidirectional Google Sheet Bridge sync
  const cacheDelRes = await del2TierCache(`pma:commissions:${BTB_CLIENT_ID}`);
  void cacheDelRes;
  await Promise.all([
    invalidateTenantKeyInfoCache(BTB_CLIENT_ID),
    invalidatePmaClientCache(BTB_CLIENT_SHEET_ID, null, ["all"]),
  ]);
  clearPortalFeatureFlagsMemoryCache(BTB_CLIENT_ID);

  const bridgeRes = await checkAndSyncClientSheetBridge(BTB_CLIENT_NAME, { direction: "both", force: true });
  await waitForPendingOutboundSheetBridge(BTB_CLIENT_NAME);
  console.log(`Bidirectional Google Sheet Bridge synced and flushed:`, {
    inboundChanged: Boolean(bridgeRes?.inboundChanged),
    outboundChanged: Boolean(bridgeRes?.outboundChanged),
    conflicts: bridgeRes?.conflicts?.length || 0,
  });
  if (bridgeRes?.inboundChanged) {
    console.log(`Re-running recalculateClientPureRelational (persist: true) after inbound Bridge changes...`);
    await recalculateClientPureRelational({
      clientId: BTB_CLIENT_ID,
      clientName: BTB_CLIENT_NAME,
      persist: true,
      forceRefreshHeaders: true,
    });
  }

  // Step H: Post-apply Pulse vs Google Sheet & CrossCheck audit
  const [postStmtsRes, postOut153Res, postAgrsRes, dashSheetRes, crossCheck] = await Promise.all([
    liveSb
      .from("pulse_financial_statements")
      .select("row_index, line_label, fy1_total, fy2_total, fy3_total")
      .eq("client_id", BTB_CLIENT_ID)
      .eq("statement_type", "dashboard")
      .in("row_index", DASHBOARD_PARITY_ROWS)
      .order("row_index"),
    liveSb
      .from("pulse_outgoing_items")
      .select("monthly_ym_amounts, fy_totals")
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", BTB_OUTGOING_PROPOSAL_ID)
      .single(),
    fetchAllPagedRows(() =>
      liveSb
        .from("pulse_job_commissions")
        .select("id, tab_type")
        .eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      range: "Dashboard!T1:AX31",
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
    evaluateClientAccountingCrossCheck(BTB_CLIENT_ID, { supabase: liveSb }),
  ]);
  if (postAgrsRes?.error) throw new Error(`Failed loading post-apply pulse_job_commissions: ${postAgrsRes.error.message}`);

  const dashRows = dashSheetRes.data.values || [];
  // T = col 19 (0 in T1:AX31), AI = col 34 (15 in T1:AX31), AX = col 49 (30 in T1:AX31)
  const colT = 0;
  const colAI = 15;
  const colAX = 30;
  console.log(`\n==================== POST-APPLY PULSE vs SHEET PARITY ====================`);
  console.log(`Active Commissions agreements total: ${(postAgrsRes.data || []).length}`);
  console.log(`Outgoings Row 153 fy_totals:`, postOut153Res.data?.fy_totals);

  const parityFailures = [];
  for (const st of postStmtsRes.data || []) {
    const sheetRow = dashRows[st.row_index - 1] || [];
    const sFy25 = round2(sheetRow[colT]);
    const sFy26 = round2(sheetRow[colAI]);
    const sFy27 = round2(sheetRow[colAX]);
    const pFy25 = round2(st.fy1_total);
    const pFy26 = round2(st.fy2_total);
    const pFy27 = round2(st.fy3_total);
    console.log(
      `  R${st.row_index} ${st.line_label}: ` +
        `FY25 Pulse=${fmtMoney(pFy25)} Sheet=${fmtMoney(sFy25)} | ` +
        `FY26 Pulse=${fmtMoney(pFy26)} Sheet=${fmtMoney(sFy26)} | ` +
        `FY27 Pulse=${fmtMoney(pFy27)} Sheet=${fmtMoney(sFy27)}`
    );
    if (
      Math.abs(pFy25 - sFy25) > 0.05 ||
      Math.abs(pFy26 - sFy26) > 0.05 ||
      Math.abs(pFy27 - sFy27) > 0.05
    ) {
      parityFailures.push(
        `R${st.row_index} ${st.line_label}: FY25(${pFy25} vs ${sFy25}), FY26(${pFy26} vs ${sFy26}), FY27(${pFy27} vs ${sFy27})`
      );
    }
  }

  console.log(`\nCrossCheck closed months (direct_costs_billed & operating_profit_residual):`);
  for (const m of crossCheck?.months || []) {
    if (!m.hasPl || m.ym < "2025-09") continue;
    console.log(
      `  ${m.ym}: dcPulse=${m.cells?.direct_costs_billed?.pulseAmount}, dcAcct=${m.cells?.direct_costs_billed?.accountingAmount}, dcVar=${m.cells?.direct_costs_billed?.variance}, opResidualVar=${m.cells?.operating_profit_residual?.variance}`
    );
  }

  if ((postStmtsRes.data || []).length !== DASHBOARD_PARITY_ROWS.length || parityFailures.length > 0) {
    throw new Error(`PARITY CHECK FAILED:\n  - ${parityFailures.join("\n  - ")}`);
  }

  console.log(`\nREPAIR COMPLETE & VERIFIED (All ${DASHBOARD_PARITY_ROWS.length} P&L rows matched within £0.05 across FY25/FY26/FY27)!\n`);
  setTimeout(() => process.exit(0), 250);
}

run().catch((err) => {
  console.error("\nFATAL:", err);
  setTimeout(() => process.exit(1), 250);
});
