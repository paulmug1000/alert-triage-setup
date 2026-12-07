/**
 * ============================================================================
 * PULSE CLI — SURGICAL REPAIR FOR BEYOND THE BLUEPRINT (CONFIRMED & PIPELINE)
 * ============================================================================
 * Strictly defaults to `--dry-run` (zero DB/Sheet/Redis mutations).
 * Pass `--apply` explicitly to repair `Beyond the Blueprint`.
 *
 * Restores:
 *   1. Supabase Jobs domain tables (`pulse_retainer_series`, `pulse_jobs`,
 *      `pulse_retainer_periods`, `pulse_job_invoices`, `pulse_job_expenses`,
 *      `pulse_sheet_bridge_layout_map` for Confirmed/Pipeline) & CRM bridge
 *      config/deals from the clean 2026-12-06T00:00:23Z Format v2 snapshot.
 *   2. Google Client Sheet `Confirmed!A2:DC800` and `Pipeline!A3:DD1000` with
 *      exact Dec 6 job data, custom formulas, static overrides, 316 Confirmed
 *      cell notes, slot formatting, row groups, AND full canonical formulas on
 *      every active and blank row (healing the 34 broken active Confirmed rows,
 *      the 25 shifted Pipeline rows, and the 430 Confirmed / 800 Pipeline wiped
 *      tail rows).
 *   3. Recomputes Pure Relational financials (`recalculateClientPureRelational`),
 *      native Master comparisons, and cleanly re-anchors the live Sheet Bridge.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-btb-confirmed-and-pipeline.mjs
 *   node --env-file=.env.local scripts/repair-btb-confirmed-and-pipeline.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { getSupabaseAdmin } from "../services/supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  invalidateMasterEngineCache,
  colIdx0ToLetter,
} from "../services/masterEngineService.js";
import {
  projectPhase8ModelToTabGrid,
  buildCanonicalJobTabHeaderRow,
} from "../services/relationalJobsService.js";
import { invalidateClientRelationalMasterCache } from "../services/relationalMasterService.js";
import { invalidateClientRelationalFinancialsCache } from "../services/relationalFinancialsService.js";
import { saveConnectorConfigPatch } from "../services/nativeConnectorUtils.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../services/relationalJobFormulaSyncService.js";
import { repackClientBridgeLayoutMap } from "../services/phase8BridgeLayoutService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { computeAndPersistNativeMasterComparisons } from "../services/nativeMasterComparisonService.js";
import {
  setClientSheetBridgeMode,
  pushSupabaseClientToSheet,
  checkAndSyncClientSheetBridge,
  clearPendingStructuralOpsById_,
  isBridgeTextOnlyCell_,
} from "../services/clientSheetBridgeService.js";
import {
  buildOutboundSlotFormattingRequests,
  buildJobRowGroupSyncRequests,
} from "../services/sheetBridge/sheetBridgeFormattingSync.js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { invalidateAlertMemoryCache } from "../services/alertMemory.js";
import { redisClient } from "../services/redisClient.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered } from "../utils/helpers.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";
const BTB_CLIENT_SHEET_ID = "1MNsDQzTSuVylNCL2MUTqLjmQfd1NtkLhWsmrebyyqhE";
const DEC6_SNAPSHOT_PATH =
  "snapshots/Beyond_the_Blueprint/2026-12-06T00-00-23-614Z_snap_1796515223614_906b6de8.json.gz";
const INCIDENT_GUARD_SINCE_ISO = "2026-12-06T00:00:00Z";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PAGE_SIZE = 1000;
const CHUNK_SIZE = 200;

const CONF_WRITE_END_ROW = 800; // Covers A2:DC800 (R801..R5002 already intact)
const CONF_COL_COUNT = 107; // A..DC (0..106)
const PIPE_WRITE_END_ROW = 1000; // Covers A3:DD1000
const PIPE_COL_COUNT = 108; // A..DD (0..107)

// Historical static Confirmed rows (verified identical in Nov 25, Nov 30, and Dec 6 snapshots)
const CONF_HISTORICAL_STATIC_ROWS = new Set([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 40, 41,
]);

const CONF_JC_FORMULA_COLS = [10, 12, 13, 14, 20, 32, 33, 37, 38, 40, 74, 106];
const PIPE_JC_FORMULA_COLS = [32, 33, 37, 38, 40, 74, 106];

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const force = argv.includes("--force");
  return { apply, dryRun: !apply, force };
}

function sanitizeRow(row) {
  const clean = Object.create(null);
  for (const [k, v] of Object.entries(row || {})) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

async function fetchPaginated(buildQueryFn) {
  const out = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQueryFn()
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Paginated query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) out.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return out;
}

async function deleteByIdsInChunks(supabase, table, clientId, ids = []) {
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    let q = supabase.from(table).delete().in("id", chunk);
    if (clientId) q = q.eq("client_id", clientId);
    const { error } = await q;
    if (error) throw new Error(`Failed deleting ${table}: ${error.message}`);
  }
}

async function insertInChunks(supabase, table, rows = []) {
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const { error } = await supabase.from(table).insert(chunk);
    if (error) throw new Error(`Failed inserting ${table} chunk [${i}]: ${error.message}`);
  }
}

async function downloadSnapshot(supabase, snapshotPath) {
  const { data: blob, error } = await supabase.storage.from("pulse-backups").download(snapshotPath);
  if (error || !blob) {
    throw new Error(`Failed downloading snapshot ${snapshotPath}: ${error?.message || "empty"}`);
  }
  const buf = Buffer.from(await blob.arrayBuffer());
  const parsed = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
  if (parsed?.formatVersion !== 2 || !parsed?.tables) {
    throw new Error(`Snapshot ${snapshotPath} is not Format v2.`);
  }
  return parsed;
}

function mkMapByJobId(arr) {
  const m = new Map();
  for (const x of arr || []) {
    if (!x?.job_id) continue;
    if (!m.has(x.job_id)) m.set(x.job_id, []);
    m.get(x.job_id).push(x);
  }
  return m;
}

function buildLayoutMapForTab(layoutRows = [], tabName) {
  const m = new Map();
  for (const r of layoutRows || []) {
    if (r?.tab_name !== tabName) continue;
    m.set(`${r.entity_type}:${r.entity_id}`, r);
  }
  return m;
}

function rewriteFormulaRowNumber(templateFormula, fromRow1, targetRow1) {
  const f = String(templateFormula || "").trim();
  if (!f.startsWith("=")) return "";
  const re = new RegExp(`(?<![A-Za-z0-9_$])${fromRow1}(?![0-9])`, "g");
  return f.replace(re, String(targetRow1));
}

function canonicalConfirmedFormula(col0, row1, { bwTmpl, dcTmpl }) {
  switch (col0) {
    case 10:
      return `=M${row1}*KeyInfo!$D$13`;
    case 12:
      return `=I${row1}/KeyInfo!$D$12`;
    case 13:
      return `=M${row1}*KeyInfo!$D$13`;
    case 14:
      return `=N${row1}-K${row1}`;
    case 20:
      return `=(I${row1}-Q${row1})*T${row1}`;
    case 32:
      return `=if(I${row1}=0,"",I${row1})`;
    case 33:
      return `=if(K${row1}+Q${row1}+U${row1}=0,"",K${row1}+Q${row1}+U${row1})`;
    case 37:
      return `=F${row1}`;
    case 38:
      return `=G${row1}`;
    case 40:
      return `=if(AL${row1}>AM${row1},"Err","")`;
    case 74:
      return rewriteFormulaRowNumber(bwTmpl.formula, bwTmpl.row1, row1);
    case 106:
      return rewriteFormulaRowNumber(dcTmpl.formula, dcTmpl.row1, row1);
    default:
      return "";
  }
}

function canonicalPipelineFormula(col0, row1, { bwTmpl, dcTmpl }) {
  switch (col0) {
    case 32:
      return `=I${row1}`;
    case 33:
      return `=if(AG${row1}="","",((AG${row1}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${row1}*0.1))`;
    case 37:
      return `=F${row1}`;
    case 38:
      return `=G${row1}`;
    case 40:
      return `=if(AL${row1}>AM${row1},"Err","")`;
    case 74:
      return rewriteFormulaRowNumber(bwTmpl.formula, bwTmpl.row1, row1);
    case 106:
      return rewriteFormulaRowNumber(dcTmpl.formula, dcTmpl.row1, row1);
    default:
      return "";
  }
}

function formatCellForUserEntered(tabName, row0, col0, val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" || typeof val === "boolean") return val;
  const s = String(val);
  if (isBridgeTextOnlyCell_(tabName, row0, col0)) {
    return formatTextForSheetUserEntered(s);
  }
  return s.trim() === "-" ? "-" : sanitizeFormulaInput(s);
}

function isRowPopulatedDec6(vRow = [], fRow = []) {
  for (const c of [0, 1, 2, 5, 6, 8, 17, 32, 33, 37, 38, 41, 48, 55, 75, 76, 82, 83, 89, 90]) {
    const v = vRow[c];
    const f = fRow[c];
    if (v !== "" && v !== null && v !== undefined) return true;
    if (typeof f === "string" && f.startsWith("=")) return true;
  }
  return false;
}

function buildConfirmedRepairMatrix(projConf, { bwTmpl, dcTmpl }) {
  const matrix = [];
  const pVals = projConf.valuesGrid || [];
  const pForms = projConf.formulasGrid || [];

  for (let r1 = 2; r1 <= CONF_WRITE_END_ROW; r1++) {
    const r0 = r1 - 1;
    const vr = pVals[r0] || [];
    const fr = pForms[r0] || [];
    const isHistStatic = CONF_HISTORICAL_STATIC_ROWS.has(r1);
    const isRowPop = isRowPopulatedDec6(vr, fr);
    const rowOut = new Array(CONF_COL_COUNT).fill("");

    for (let c0 = 0; c0 < CONF_COL_COUNT; c0++) {
      const f = fr[c0];
      const v = vr[c0];
      const hasFormula = typeof f === "string" && f.trim().startsWith("=");

      // Always write canonical AO / BW / DC formulas on every row 2..800
      if (c0 === 40 || c0 === 74 || c0 === 106) {
        rowOut[c0] = canonicalConfirmedFormula(c0, r1, { bwTmpl, dcTmpl });
        continue;
      }

      if (isHistStatic) {
        rowOut[c0] = hasFormula ? f.trim() : formatCellForUserEntered("Confirmed", r0, c0, v);
        continue;
      }

      if (c0 === 10) {
        if (hasFormula) {
          rowOut[c0] = f.trim();
        } else if (isRowPop && v !== "" && v !== null && v !== undefined) {
          rowOut[c0] = formatCellForUserEntered("Confirmed", r0, c0, v);
        } else {
          rowOut[c0] = canonicalConfirmedFormula(10, r1, { bwTmpl, dcTmpl });
        }
        continue;
      }

      if ([12, 13, 14, 20, 32, 33, 37, 38].includes(c0)) {
        rowOut[c0] = hasFormula ? f.trim() : canonicalConfirmedFormula(c0, r1, { bwTmpl, dcTmpl });
        continue;
      }

      rowOut[c0] = hasFormula ? f.trim() : formatCellForUserEntered("Confirmed", r0, c0, v);
    }
    matrix.push(rowOut);
  }
  return matrix;
}

function buildPipelineRepairMatrix(projPipe, { bwTmpl, dcTmpl }) {
  const matrix = [];
  const pVals = projPipe.valuesGrid || [];
  const pForms = projPipe.formulasGrid || [];

  for (let r1 = 3; r1 <= PIPE_WRITE_END_ROW; r1++) {
    const r0 = r1 - 1;
    const vr = pVals[r0] || [];
    const fr = pForms[r0] || [];
    const isRowPop = isRowPopulatedDec6(vr, fr);
    const rowOut = new Array(PIPE_COL_COUNT).fill("");

    for (let c0 = 0; c0 < PIPE_COL_COUNT; c0++) {
      const f = fr[c0];
      const v = vr[c0];
      const hasFormula = typeof f === "string" && f.trim().startsWith("=");

      if (c0 === 40 || c0 === 74 || c0 === 106) {
        rowOut[c0] = canonicalPipelineFormula(c0, r1, { bwTmpl, dcTmpl });
        continue;
      }

      if ([32, 33, 37, 38].includes(c0)) {
        if (hasFormula) {
          rowOut[c0] = f.trim();
        } else if (isRowPop && v !== "" && v !== null && v !== undefined) {
          // Preserve historical static Pipeline values on rows like R3..R9, R11..R14, etc.
          rowOut[c0] = formatCellForUserEntered("Pipeline", r0, c0, v);
        } else if (isRowPop && (c0 === 32 || c0 === 33) && v === 0) {
          rowOut[c0] = 0;
        } else {
          rowOut[c0] = canonicalPipelineFormula(c0, r1, { bwTmpl, dcTmpl });
        }
        continue;
      }

      rowOut[c0] = hasFormula ? f.trim() : formatCellForUserEntered("Pipeline", r0, c0, v);
    }
    matrix.push(rowOut);
  }
  return matrix;
}

function validateMatrix(tabName, matrix, startRow1) {
  const errors = [];
  for (let i = 0; i < matrix.length; i++) {
    const r1 = startRow1 + i;
    const row = matrix[i] || [];
    for (let c0 = 0; c0 < row.length; c0++) {
      const cell = row[c0];
      if (typeof cell === "string") {
        if (/^#(REF|ERROR|NAME\?|VALUE!|DIV\/0!|N\/A)/.test(cell.trim())) {
          errors.push(`${tabName}!${colIdx0ToLetter(c0)}${r1} error literal: ${cell}`);
        }
        if (cell.startsWith("=") && /#REF!/i.test(cell)) {
          errors.push(`${tabName}!${colIdx0ToLetter(c0)}${r1} formula #REF!: ${cell}`);
        }
      }
    }
  }
  return errors;
}

function countLiveMissingFormulas(liveForms, liveVals, cols, { startRow1 = 2, endRow1 = 800 } = {}) {
  let popRows = 0;
  const missByCol = Object.create(null);
  for (const c of cols) missByCol[colIdx0ToLetter(c)] = 0;
  let blankRowsMissingFormula = 0;

  for (let r1 = startRow1; r1 <= endRow1; r1++) {
    const r0 = r1 - 1;
    const fr = liveForms[r0] || [];
    const vr = liveVals[r0] || [];
    const isPop = isRowPopulatedDec6(vr, fr);
    if (isPop) popRows++;
    let anyBlankMiss = false;
    for (const c of cols) {
      const isF = typeof fr[c] === "string" && fr[c].trim().startsWith("=");
      if (!isF) {
        if (isPop) missByCol[colIdx0ToLetter(c)]++;
        else anyBlankMiss = true;
      }
    }
    if (!isPop && anyBlankMiss) blankRowsMissingFormula++;
  }
  return { popRows, missByCol, blankRowsMissingFormula };
}

async function runBatchUpdateChunked(rawSheets, spreadsheetId, requests, chunkSize = 350) {
  for (let i = 0; i < requests.length; i += chunkSize) {
    const chunk = requests.slice(i, i + chunkSize);
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: chunk },
      })
    );
  }
}

async function main() {
  loadEnvLocalIfNeeded();
  const { apply, dryRun, force } = parseCliArgs();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName: BTB_CLIENT_NAME });
  if (!ctx || ctx.clientId !== BTB_CLIENT_ID || ctx.clientSheetId !== BTB_CLIENT_SHEET_ID) {
    throw new Error(
      `Client context mismatch: expected ${BTB_CLIENT_ID} / ${BTB_CLIENT_SHEET_ID}, got ${ctx?.clientId} / ${ctx?.clientSheetId}`
    );
  }
  if (isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    throw new Error("Unexpected virtual clientSheetId.");
  }

  console.log("================================================================");
  console.log(`Beyond the Blueprint Surgical Repair (${dryRun ? "DRY-RUN PREVIEW" : "LIVE APPLY"})`);
  console.log(`Client: ${ctx.clientName} (${ctx.clientId})`);
  console.log(`Sheet:  ${ctx.clientSheetId} | Bridge Mode: ${ctx.sheetBridgeMode}`);
  console.log(`Snap:   ${DEC6_SNAPSHOT_PATH}`);
  console.log("================================================================");

  // 1. Preflight safety checks
  const [snap, recentAccInvs, recentAccDirs, recentActLogs, liveNotes, liveJobs, liveInvs, liveExps, liveSeries, livePeriods, liveLayoutJobs, liveDeals, liveDiscrepancies] =
    await Promise.all([
      downloadSnapshot(supabase, DEC6_SNAPSHOT_PATH),
      fetchPaginated(() =>
        supabase
          .from("accounting_invoices")
          .select("id")
          .eq("client_id", BTB_CLIENT_ID)
          .gte("created_at", INCIDENT_GUARD_SINCE_ISO)
      ),
      fetchPaginated(() =>
        supabase
          .from("accounting_direct_costs")
          .select("id")
          .eq("client_id", BTB_CLIENT_ID)
          .gte("created_at", INCIDENT_GUARD_SINCE_ISO)
      ),
      fetchPaginated(() =>
        supabase
          .from("activity_logs")
          .select("id, action, category, summary, user_email, logged_at")
          .eq("client_name", BTB_CLIENT_NAME)
          .gte("logged_at", INCIDENT_GUARD_SINCE_ISO)
      ),
      fetchPaginated(() =>
        supabase.from("pulse_notes").select("id, job_id").eq("client_id", BTB_CLIENT_ID).not("job_id", "is", null)
      ),
      fetchPaginated(() => supabase.from("pulse_jobs").select("id, tab_type").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() => supabase.from("pulse_job_invoices").select("id").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() => supabase.from("pulse_job_expenses").select("id").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() => supabase.from("pulse_retainer_series").select("id").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() => supabase.from("pulse_retainer_periods").select("id").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() =>
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("id, tab_name")
          .eq("client_id", BTB_CLIENT_ID)
          .in("tab_name", ["Confirmed", "Pipeline"])
      ),
      fetchPaginated(() => supabase.from("crm_deals_raw").select("id").eq("client_id", BTB_CLIENT_ID)),
      fetchPaginated(() =>
        supabase
          .from("pulse_discrepancies")
          .select("id, job_id, job_invoice_id, job_expense_id, retainer_period_id, crm_deal_id")
          .eq("client_id", BTB_CLIENT_ID)
      ),
    ]);

  const userMutationLogs = recentActLogs.filter((l) => {
    const act = String(l.action || "").trim();
    const cat = String(l.category || "").trim();
    if (act === "PORTAL_ENTERED" || (cat === "PORTAL" && act === "PORTAL_ENTERED")) return false;
    if (act === "Auto Reconcile Bank Feeds" && cat === "CASH_RECON") return false;
    return true;
  });

  const safetyViolations = [];
  if (recentAccInvs.length > 0) safetyViolations.push(`recentAccountingInvoices=${recentAccInvs.length}`);
  if (recentAccDirs.length > 0) safetyViolations.push(`recentAccountingDirectCosts=${recentAccDirs.length}`);
  if (userMutationLogs.length > 0) safetyViolations.push(`recentActivityLogs=${userMutationLogs.length}`);

  console.log("\n[1] Preflight Safety Check:", {
    recentAccountingInvoices: recentAccInvs.length,
    recentAccountingDirectCosts: recentAccDirs.length,
    recentUserActivityLogs: userMutationLogs.length,
    liveJobNotes: liveNotes.length,
    blocked: safetyViolations.length > 0 && !force,
  });
  if (safetyViolations.length > 0 && !force) {
    throw new Error(`SAFETY ABORT: post-Dec-6 activity detected (${safetyViolations.join(", ")}).`);
  }

  // 2. Inspect live Google Sheet + extract canonical BW/DC templates
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Google Sheets client unavailable.");

  const [metaRes, liveBatchFormRes, liveBatchValRes] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        fields: "sheets(properties(sheetId,title,gridProperties),rowGroups)",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        ranges: ["Confirmed!A1:DC805", "Pipeline!A1:DD1000"],
        valueRenderOption: "FORMULA",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        ranges: ["Confirmed!A1:DC805", "Pipeline!A1:DD1000"],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
  ]);

  const liveConfForms = liveBatchFormRes.data.valueRanges?.[0]?.values || [];
  const livePipeForms = liveBatchFormRes.data.valueRanges?.[1]?.values || [];
  const liveConfVals = liveBatchValRes.data.valueRanges?.[0]?.values || [];
  const livePipeVals = liveBatchValRes.data.valueRanges?.[1]?.values || [];

  const confBw2 = String(liveConfForms[1]?.[74] || "").trim();
  const confDc2 = String(liveConfForms[1]?.[106] || "").trim();
  const pipeBw50 = String(livePipeForms[49]?.[74] || "").trim();
  const pipeDc50 = String(livePipeForms[49]?.[106] || "").trim();
  if (!confBw2.startsWith('=IF(OR(A2="", B2=""), "-",') || !confDc2.startsWith('=IF(OR(A2="", B2=""), "-",')) {
    throw new Error("Live Confirmed!BW2 / Confirmed!DC2 canonical template mismatch.");
  }
  if (!pipeBw50.startsWith('=IF(OR(A50="", B50=""), "-",') || !pipeDc50.startsWith('=IF(OR(A50="", B50=""), "-",')) {
    throw new Error("Live Pipeline!BW50 / Pipeline!DC50 canonical template mismatch.");
  }

  console.log("\n[2] Live Sheet Before Repair:");
  console.log(
    "  Confirmed R2..R800:",
    JSON.stringify(countLiveMissingFormulas(liveConfForms, liveConfVals, CONF_JC_FORMULA_COLS, { startRow1: 2, endRow1: 800 }))
  );
  console.log(
    "  Pipeline  R3..R1000:",
    JSON.stringify(countLiveMissingFormulas(livePipeForms, livePipeVals, PIPE_JC_FORMULA_COLS, { startRow1: 3, endRow1: 1000 }))
  );

  // 3. Project Dec 6 snapshot models
  const t = snap.tables;
  const snapSeries = Array.isArray(t.pulse_retainer_series) ? t.pulse_retainer_series : [];
  const snapJobs = Array.isArray(t.pulse_jobs) ? t.pulse_jobs : [];
  const snapInvoices = Array.isArray(t.pulse_job_invoices) ? t.pulse_job_invoices : [];
  const snapExpenses = Array.isArray(t.pulse_job_expenses) ? t.pulse_job_expenses : [];
  const snapPeriods = Array.isArray(t.pulse_retainer_periods) ? t.pulse_retainer_periods : [];
  const snapLayoutJobRows = (Array.isArray(t.pulse_sheet_bridge_layout_map) ? t.pulse_sheet_bridge_layout_map : []).filter(
    (r) => r.tab_name === "Confirmed" || r.tab_name === "Pipeline"
  );
  const snapDeals = Array.isArray(t.crm_deals_raw) ? t.crm_deals_raw : [];
  const snapSyncCfg = Array.isArray(t.pulse_master_sync_configs) ? t.pulse_master_sync_configs[0] : null;
  if (snapJobs.length === 0 || !snapSyncCfg) {
    throw new Error("Dec 6 snapshot missing pulse_jobs or pulse_master_sync_configs.");
  }

  const invByJob = mkMapByJobId(snapInvoices);
  const expByJob = mkMapByJobId(snapExpenses);
  const perByJob = mkMapByJobId(snapPeriods);
  const confHdr = [buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true })];
  const pipeHdr = [buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true })];

  const projConf = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: snapJobs.filter((j) => j.tab_type === "confirmed"),
    invoicesByJobId: invByJob,
    expensesByJobId: expByJob,
    retainerPeriodsByJobId: perByJob,
    bridgeLayoutByEntityKey: buildLayoutMapForTab(snapLayoutJobRows, "Confirmed"),
    baseValuesGrid: confHdr,
    baseFormulasGrid: confHdr,
    baseNotesGrid: {},
  });

  const projPipe = projectPhase8ModelToTabGrid({
    tabName: "Pipeline",
    jobs: snapJobs.filter((j) => j.tab_type === "pipeline"),
    invoicesByJobId: invByJob,
    expensesByJobId: expByJob,
    retainerPeriodsByJobId: perByJob,
    bridgeLayoutByEntityKey: buildLayoutMapForTab(snapLayoutJobRows, "Pipeline"),
    baseValuesGrid: pipeHdr,
    baseFormulasGrid: pipeHdr,
    baseNotesGrid: {},
  });

  const confMatrix = buildConfirmedRepairMatrix(projConf, {
    bwTmpl: { row1: 2, formula: confBw2 },
    dcTmpl: { row1: 2, formula: confDc2 },
  });
  const pipeMatrix = buildPipelineRepairMatrix(projPipe, {
    bwTmpl: { row1: 50, formula: pipeBw50 },
    dcTmpl: { row1: 50, formula: pipeDc50 },
  });

  const validationErrors = [
    ...validateMatrix("Confirmed", confMatrix, 2),
    ...validateMatrix("Pipeline", pipeMatrix, 3),
  ];
  if (validationErrors.length > 0) {
    throw new Error(`Target matrix validation failed:\n${validationErrors.slice(0, 10).join("\n")}`);
  }

  // Verify sentinel formulas & custom formulas in built matrices
  const confSentinel = (r1, c0) => confMatrix[r1 - 2]?.[c0];
  const pipeSentinel = (r1, c0) => pipeMatrix[r1 - 3]?.[c0];
  const confNotesCount = Object.keys(projConf.notesGrid || {}).filter((k) => !k.startsWith("__")).length;

  console.log("\n[3] Target Repair Matrix Summary:");
  console.log(`  Confirmed matrix: ${confMatrix.length} rows x ${CONF_COL_COUNT} cols (A2:DC800), notes=${confNotesCount}`);
  console.log(`  Pipeline matrix:  ${pipeMatrix.length} rows x ${PIPE_COL_COUNT} cols (A3:DD1000)`);
  console.log("  Sentinel checks:");
  console.log(`    Conf R51  AG=${confSentinel(51, 32)} AL=${confSentinel(51, 37)} K=${confSentinel(51, 10)}`);
  console.log(`    Conf R76  AP=${confSentinel(76, 41)} K=${confSentinel(76, 10)}`);
  console.log(`    Conf R89  U=${confSentinel(89, 20)} K=${confSentinel(89, 10)}`);
  console.log(`    Conf R102 K=${confSentinel(102, 10)} AG=${confSentinel(102, 32)} AL=${confSentinel(102, 37)}`);
  console.log(`    Conf R118 U=${confSentinel(118, 20)} K=${confSentinel(118, 10)}`);
  console.log(`    Conf R119 U=${confSentinel(119, 20)} K=${confSentinel(119, 10)}`);
  console.log(`    Conf R155 K=${confSentinel(155, 10)} AG=${confSentinel(155, 32)} AL=${confSentinel(155, 37)}`);
  console.log(`    Conf R500 K=${confSentinel(500, 10)} AG=${confSentinel(500, 32)} AO=${confSentinel(500, 40)}`);
  console.log(`    Pipe R3   A=${pipeSentinel(3, 0)} I=${pipeSentinel(3, 8)} AG=${pipeSentinel(3, 32)}`);
  console.log(`    Pipe R72  A=${pipeSentinel(72, 0)} I=${pipeSentinel(72, 8)} AG=${pipeSentinel(72, 32)} AL=${pipeSentinel(72, 37)}`);
  console.log(`    Pipe R500 AG=${pipeSentinel(500, 32)} AO=${pipeSentinel(500, 40)}`);

  if (confSentinel(89, 20) !== "=((I89-Q89)*T89)+CM91") throw new Error("Conf R89 U formula mismatch!");
  if (confSentinel(118, 20) !== "=(I118-Q118)*T118") throw new Error("Conf R118 U formula mismatch!");
  if (confSentinel(119, 20) !== "=BY120+CF119") throw new Error("Conf R119 U formula mismatch!");
  if (confSentinel(76, 41) !== "=AG76") throw new Error("Conf R76 AP formula mismatch!");

  if (dryRun) {
    console.log("\n[DRY-RUN] Preview complete. Pass --apply to execute live repair.");
    return;
  }

  // ============================================================================
  // LIVE APPLY
  // ============================================================================
  console.log("\n[APPLY 1] Pausing Sheet Bridge and clearing pending structural ops...");
  await setClientSheetBridgeMode(rawSheets, BTB_CLIENT_NAME, "off");
  await clearPendingStructuralOpsById_("beyond_the_blueprint", null, { clientName: BTB_CLIENT_NAME }).catch(() => {});

  console.log("[APPLY 2] Restoring Supabase Jobs & CRM Bridge state from Dec 6 snapshot...");
  const [liveAccInvs, liveAccDirs] = await Promise.all([
    fetchPaginated(() => supabase.from("accounting_invoices").select("id").eq("client_id", BTB_CLIENT_ID)),
    fetchPaginated(() => supabase.from("accounting_direct_costs").select("id").eq("client_id", BTB_CLIENT_ID)),
  ]);
  const liveAccInvIds = new Set(liveAccInvs.map((r) => r.id));
  const liveAccDirIds = new Set(liveAccDirs.map((r) => r.id));
  const snapJobIds = new Set(snapJobs.map((r) => r.id));
  const snapSeriesIds = new Set(snapSeries.map((r) => r.id));
  const snapPeriodIds = new Set(snapPeriods.map((r) => r.id));

  const preservedNotes = liveNotes.map((n) => ({ id: n.id, job_id: n.job_id }));
  for (let i = 0; i < preservedNotes.length; i += CHUNK_SIZE) {
    const ids = preservedNotes.slice(i, i + CHUNK_SIZE).map((n) => n.id);
    const { error } = await supabase
      .from("pulse_notes")
      .update({ job_id: null })
      .eq("client_id", BTB_CLIENT_ID)
      .in("id", ids);
    if (error) throw new Error(`Failed clearing pulse_notes.job_id: ${error.message}`);
  }

  const discFkIds = liveDiscrepancies
    .filter((d) => d.job_id || d.job_invoice_id || d.job_expense_id || d.retainer_period_id || d.crm_deal_id)
    .map((d) => d.id);
  for (let i = 0; i < discFkIds.length; i += CHUNK_SIZE) {
    const { error } = await supabase
      .from("pulse_discrepancies")
      .update({
        job_id: null,
        job_invoice_id: null,
        job_expense_id: null,
        retainer_period_id: null,
        crm_deal_id: null,
      })
      .eq("client_id", BTB_CLIENT_ID)
      .in("id", discFkIds.slice(i, i + CHUNK_SIZE));
    if (error) throw new Error(`Failed clearing discrepancy FKs: ${error.message}`);
  }
  if (liveDeals.length > 0) {
    const { error } = await supabase.from("crm_deals_raw").update({ matched_job_id: null }).eq("client_id", BTB_CLIENT_ID);
    if (error) throw new Error(`Failed clearing crm_deals_raw.matched_job_id: ${error.message}`);
  }

  await deleteByIdsInChunks(supabase, "pulse_sheet_bridge_layout_map", BTB_CLIENT_ID, liveLayoutJobs.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_retainer_periods", BTB_CLIENT_ID, livePeriods.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_job_expenses", BTB_CLIENT_ID, liveExps.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_job_invoices", BTB_CLIENT_ID, liveInvs.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_jobs", BTB_CLIENT_ID, liveJobs.map((r) => r.id));
  await deleteByIdsInChunks(supabase, "pulse_retainer_series", BTB_CLIENT_ID, liveSeries.map((r) => r.id));

  await insertInChunks(
    supabase,
    "pulse_retainer_series",
    snapSeries.map((r) => ({ ...sanitizeRow(r), client_id: BTB_CLIENT_ID, client_name: BTB_CLIENT_NAME }))
  );
  await insertInChunks(
    supabase,
    "pulse_jobs",
    snapJobs.map((r) => {
      const row = sanitizeRow(r);
      row.client_id = BTB_CLIENT_ID;
      row.client_name = BTB_CLIENT_NAME;
      if (row.retainer_series_id && !snapSeriesIds.has(row.retainer_series_id)) row.retainer_series_id = null;
      return row;
    })
  );
  await insertInChunks(
    supabase,
    "pulse_retainer_periods",
    snapPeriods.map((r) => {
      const row = sanitizeRow(r);
      row.client_id = BTB_CLIENT_ID;
      row.client_name = BTB_CLIENT_NAME;
      if (row.job_id && !snapJobIds.has(row.job_id)) row.job_id = null;
      if (row.retainer_series_id && !snapSeriesIds.has(row.retainer_series_id)) row.retainer_series_id = null;
      return row;
    })
  );
  await insertInChunks(
    supabase,
    "pulse_job_invoices",
    snapInvoices.map((r) => {
      const row = sanitizeRow(r);
      row.client_id = BTB_CLIENT_ID;
      row.client_name = BTB_CLIENT_NAME;
      if (row.accounting_invoice_id && !liveAccInvIds.has(row.accounting_invoice_id)) row.accounting_invoice_id = null;
      if (row.retainer_period_id && !snapPeriodIds.has(row.retainer_period_id)) row.retainer_period_id = null;
      return row;
    })
  );
  await insertInChunks(
    supabase,
    "pulse_job_expenses",
    snapExpenses.map((r) => {
      const row = sanitizeRow(r);
      row.client_id = BTB_CLIENT_ID;
      row.client_name = BTB_CLIENT_NAME;
      if (row.accounting_direct_cost_id && !liveAccDirIds.has(row.accounting_direct_cost_id)) {
        row.accounting_direct_cost_id = null;
      }
      if (row.retainer_period_id && !snapPeriodIds.has(row.retainer_period_id)) row.retainer_period_id = null;
      return row;
    })
  );
  await insertInChunks(
    supabase,
    "pulse_sheet_bridge_layout_map",
    snapLayoutJobRows.map((r) => ({ ...sanitizeRow(r), client_id: BTB_CLIENT_ID, client_name: BTB_CLIENT_NAME }))
  );

  for (const note of preservedNotes) {
    if (note.job_id && snapJobIds.has(note.job_id)) {
      await supabase.from("pulse_notes").update({ job_id: note.job_id }).eq("id", note.id);
    }
  }

  const cfgPatch = {};
  if (Array.isArray(snapSyncCfg.crm_raw_headers)) cfgPatch.crm_raw_headers = snapSyncCfg.crm_raw_headers;
  if (Array.isArray(snapSyncCfg.crm_excel_bridge_grid)) cfgPatch.crm_excel_bridge_grid = snapSyncCfg.crm_excel_bridge_grid;
  if (Array.isArray(snapSyncCfg.crm_excel_copy_grid)) cfgPatch.crm_excel_copy_grid = snapSyncCfg.crm_excel_copy_grid;
  if (Object.keys(cfgPatch).length > 0) await saveConnectorConfigPatch(ctx, cfgPatch);

  await deleteByIdsInChunks(supabase, "crm_deals_raw", BTB_CLIENT_ID, liveDeals.map((r) => r.id));
  await insertInChunks(
    supabase,
    "crm_deals_raw",
    snapDeals.map((r, idx) => {
      const row = sanitizeRow(r);
      row.client_id = BTB_CLIENT_ID;
      row.client_name = BTB_CLIENT_NAME;
      if (row.matched_job_id && !snapJobIds.has(row.matched_job_id)) row.matched_job_id = null;
      if (!Number.isFinite(Number(row.sort_order))) row.sort_order = Number(row.sheet_row_num) || idx + 2;
      return row;
    })
  );

  await syncRelationalJobCustomFormulasDirect_(supabase, ctx, ["Confirmed", "Pipeline"]).catch((err) => {
    console.warn("[APPLY 2] Formula sync warning:", err?.message || err);
  });
  await repackClientBridgeLayoutMap(
    { ...ctx, _suppressBridgeOutbound: true },
    { tabNames: ["Confirmed", "Pipeline"], recompute: false, forceForOffBridge: true }
  );

  // Verify Pipeline min row stayed 3 and Confirmed max row stayed 155
  const verifyJobsAfterRepack = await fetchPaginated(() =>
    supabase
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, sheet_child_row_count")
      .eq("client_id", BTB_CLIENT_ID)
  );
  const pipeMinRow = Math.min(
    ...(verifyJobsAfterRepack || []).filter((j) => j.tab_type === "pipeline").map((j) => Number(j.sheet_row_num) || 999)
  );
  const confMaxRow = Math.max(
    ...(verifyJobsAfterRepack || [])
      .filter((j) => j.tab_type === "confirmed")
      .map((j) => (Number(j.sheet_row_num) || 0) + (Number(j.sheet_child_row_count) || 0))
  );
  if (pipeMinRow !== 3 || confMaxRow !== 155) {
    throw new Error(`Unexpected row bounds after repack: pipeMinRow=${pipeMinRow} (expected 3), confMaxRow=${confMaxRow} (expected 155)`);
  }

  console.log("[APPLY 3] Writing clean Confirmed!A2:DC800 and Pipeline!A3:DD1000 to Google Sheet...");
  await withRetry(() =>
    rawSheets.spreadsheets.values.batchUpdate({
      spreadsheetId: BTB_CLIENT_SHEET_ID,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: [
          { range: `Confirmed!A2:DC${CONF_WRITE_END_ROW}`, values: confMatrix },
          { range: `Pipeline!A3:DD${PIPE_WRITE_END_ROW}`, values: pipeMatrix },
        ],
      },
    })
  );

  console.log("[APPLY 4] Restoring Confirmed cell notes, row unhide, slot formatting, and rowGroups...");
  const sheetsList = metaRes.data?.sheets || [];
  const confSheetMeta = sheetsList.find((s) => s.properties?.title === "Confirmed");
  const pipeSheetMeta = sheetsList.find((s) => s.properties?.title === "Pipeline");
  if (!confSheetMeta?.properties || !pipeSheetMeta?.properties) {
    throw new Error("Confirmed or Pipeline sheetId missing.");
  }
  const confSheetId = confSheetMeta.properties.sheetId;
  const pipeSheetId = pipeSheetMeta.properties.sheetId;

  const noteRequests = [
    {
      updateDimensionProperties: {
        range: { sheetId: confSheetId, dimension: "ROWS", startIndex: 24, endIndex: 200 },
        properties: { hiddenByUser: false },
        fields: "hiddenByUser",
      },
    },
    {
      updateCells: {
        range: {
          sheetId: confSheetId,
          startRowIndex: 1,
          endRowIndex: 220,
          startColumnIndex: 0,
          endColumnIndex: 98,
        },
        fields: "note",
      },
    },
  ];
  for (const [k, noteText] of Object.entries(projConf.notesGrid || {})) {
    if (k.startsWith("__") || !String(noteText ?? "").trim()) continue;
    const m = /^(\d+)[:,](\d+)$/.exec(k);
    if (!m) continue;
    const r0 = Number(m[1]);
    const c0 = Number(m[2]);
    if (r0 < 1 || r0 >= 220 || c0 < 0 || c0 >= 98) continue;
    noteRequests.push({
      updateCells: {
        range: {
          sheetId: confSheetId,
          startRowIndex: r0,
          endRowIndex: r0 + 1,
          startColumnIndex: c0,
          endColumnIndex: c0 + 1,
        },
        rows: [{ values: [{ note: String(noteText) }] }],
        fields: "note",
      },
    });
  }

  // Rebuild slot formatting on populated Confirmed & Pipeline rows
  const confSlotCells = [];
  for (let r0 = 1; r0 < 160; r0++) {
    for (const c0 of [41, 48, 55, 75, 82, 89]) {
      confSlotCells.push({ tabName: "Confirmed", row0: r0, col0: c0 });
    }
  }
  const pipeSlotCells = [];
  for (let r0 = 2; r0 < 80; r0++) {
    for (const c0 of [41, 48, 55, 75, 82, 89]) {
      pipeSlotCells.push({ tabName: "Pipeline", row0: r0, col0: c0 });
    }
  }
  const fmtRequests = [
    ...buildOutboundSlotFormattingRequests({
      tabName: "Confirmed",
      sheetId: confSheetId,
      outboundCellChanges: confSlotCells,
      supaValues: projConf.valuesGrid || [],
    }),
    ...buildOutboundSlotFormattingRequests({
      tabName: "Pipeline",
      sheetId: pipeSheetId,
      outboundCellChanges: pipeSlotCells,
      supaValues: projPipe.valuesGrid || [],
    }),
  ];

  // Reconcile row groups cleanly on Confirmed and Pipeline
  const confGroupReqs = buildJobRowGroupSyncRequests({
    tabName: "Confirmed",
    sheetId: confSheetId,
    jobs: snapJobs.filter((j) => j.tab_type === "confirmed"),
    bridgeLayoutByEntityKey: buildLayoutMapForTab(snapLayoutJobRows, "Confirmed"),
    supaValues: projConf.valuesGrid || [],
    liveRowGroups: confSheetMeta.rowGroups || [],
    fullSweep: true,
  });
  const pipeGroupReqs = buildJobRowGroupSyncRequests({
    tabName: "Pipeline",
    sheetId: pipeSheetId,
    jobs: snapJobs.filter((j) => j.tab_type === "pipeline"),
    bridgeLayoutByEntityKey: buildLayoutMapForTab(snapLayoutJobRows, "Pipeline"),
    supaValues: projPipe.valuesGrid || [],
    liveRowGroups: pipeSheetMeta.rowGroups || [],
    fullSweep: true,
  });

  await runBatchUpdateChunked(rawSheets, BTB_CLIENT_SHEET_ID, [...noteRequests, ...fmtRequests]);
  if (confGroupReqs.length > 0 || pipeGroupReqs.length > 0) {
    // Delete any stale groups before adding clean ones (non-fatal if group doesn't exist)
    try {
      await runBatchUpdateChunked(rawSheets, BTB_CLIENT_SHEET_ID, [...confGroupReqs, ...pipeGroupReqs]);
    } catch (grpErr) {
      console.warn("[APPLY 4] Non-fatal rowGroup sync warning:", grpErr?.message || grpErr);
    }
  }

  console.log("[APPLY 5] Performing hard read-back verification on live Google Sheet...");
  const [rbFormRes, rbValRes, rbErrRes] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        ranges: [`Confirmed!A1:DC${CONF_WRITE_END_ROW}`, `Pipeline!A1:DD${PIPE_WRITE_END_ROW}`],
        valueRenderOption: "FORMULA",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        ranges: [`Confirmed!A1:DC${CONF_WRITE_END_ROW}`, `Pipeline!A1:DD${PIPE_WRITE_END_ROW}`],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: BTB_CLIENT_SHEET_ID,
        range: "ErrorCheck!A1:D9",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
  ]);

  const rbConfF = rbFormRes.data.valueRanges?.[0]?.values || [];
  const rbPipeF = rbFormRes.data.valueRanges?.[1]?.values || [];
  const rbConfV = rbValRes.data.valueRanges?.[0]?.values || [];
  const rbPipeV = rbValRes.data.valueRanges?.[1]?.values || [];
  const errCheck = rbErrRes.data.values || [];

  const evalErrors = [];
  for (const [label, grid] of [["Confirmed", rbConfV], ["Pipeline", rbPipeV]]) {
    for (let r0 = 0; r0 < grid.length; r0++) {
      for (let c0 = 0; c0 < (grid[r0] || []).length; c0++) {
        const v = grid[r0][c0];
        if (typeof v === "string" && /^#(REF|ERROR|NAME\?|VALUE!|DIV\/0!|N\/A)/.test(v.trim())) {
          evalErrors.push(`${label}!${colIdx0ToLetter(c0)}${r0 + 1}=${v}`);
        }
      }
    }
  }
  if (evalErrors.length > 0) {
    throw new Error(`Post-write spreadsheet errors found: ${evalErrors.slice(0, 10).join(", ")}`);
  }

  // Assert 0 missing formulas in R42..R800 (and R2, R26, R36, R38) on Confirmed & R3..R1000 AO/BW/DC on Pipeline
  const confCheck = countLiveMissingFormulas(rbConfF, rbConfV, [12, 13, 14, 20, 32, 33, 37, 38, 40, 74, 106], {
    startRow1: 42,
    endRow1: CONF_WRITE_END_ROW,
  });
  const confAllRowCheck = countLiveMissingFormulas(rbConfF, rbConfV, [40, 74, 106], {
    startRow1: 2,
    endRow1: CONF_WRITE_END_ROW,
  });
  const pipeAllRowCheck = countLiveMissingFormulas(rbPipeF, rbPipeV, [40, 74, 106], {
    startRow1: 3,
    endRow1: PIPE_WRITE_END_ROW,
  });

  console.log("  Confirmed R42..800 check:", JSON.stringify(confCheck));
  console.log("  Confirmed R2..800 AO/BW/DC:", JSON.stringify(confAllRowCheck));
  console.log("  Pipeline R3..1000 AO/BW/DC:", JSON.stringify(pipeAllRowCheck));
  console.log("  ErrorCheck!B3:B4:", [errCheck[2]?.[1], errCheck[3]?.[1]]);

  const missValues = [
    ...Object.values(confCheck.missByCol),
    confCheck.blankRowsMissingFormula,
    ...Object.values(confAllRowCheck.missByCol),
    confAllRowCheck.blankRowsMissingFormula,
    ...Object.values(pipeAllRowCheck.missByCol),
    pipeAllRowCheck.blankRowsMissingFormula,
  ];
  if (missValues.some((n) => n !== 0)) {
    throw new Error("Post-write formula completeness check failed!");
  }
  if (errCheck[2]?.[1] !== "No" || errCheck[3]?.[1] !== "No") {
    throw new Error(`ErrorCheck reported an error: ${JSON.stringify(errCheck)}`);
  }

  // Sentinel evaluated values
  const vConf = (r1, c0) => rbConfV[r1 - 1]?.[c0];
  const vPipe = (r1, c0) => rbPipeV[r1 - 1]?.[c0];
  const assertClose = (label, actual, expected) => {
    if (Math.abs(Number(actual) - Number(expected)) > 0.02) {
      throw new Error(`Sentinel mismatch ${label}: expected ${expected}, got ${actual}`);
    }
  };
  assertClose("Conf R51 AG", vConf(51, 32), 55000);
  assertClose("Conf R51 U", vConf(51, 20), 5500);
  assertClose("Conf R51 AH", vConf(51, 33), 44892.84);
  assertClose("Conf R51 AL", vConf(51, 37), 45992);
  assertClose("Conf R51 AM", vConf(51, 38), 46022);
  assertClose("Conf R76 AG", vConf(76, 32), 2406.25);
  assertClose("Conf R76 AP", vConf(76, 41), 2406.25);
  assertClose("Conf R89 U", vConf(89, 20), 240);
  assertClose("Conf R89 AH", vConf(89, 33), 2642.18);
  assertClose("Conf R102 K", vConf(102, 10), 12000);
  assertClose("Conf R102 U", vConf(102, 20), 1650);
  assertClose("Conf R102 AG", vConf(102, 32), 16500);
  assertClose("Conf R102 AH", vConf(102, 33), 13650);
  assertClose("Conf R118 U", vConf(118, 20), 450);
  assertClose("Conf R119 U", vConf(119, 20), 2834);
  assertClose("Conf R119 AG", vConf(119, 32), 25000);
  assertClose("Conf R121 AG", vConf(121, 32), 55000);
  assertClose("Conf R121 AH", vConf(121, 33), 50686);
  assertClose("Conf R155 K", vConf(155, 10), 72727.27);
  assertClose("Conf R155 AG", vConf(155, 32), 100000);
  assertClose("Conf R155 AH", vConf(155, 33), 72727.27);
  assertClose("Conf R155 AL", vConf(155, 37), 46357);
  assertClose("Conf R155 AM", vConf(155, 38), 46539);
  assertClose("Pipe R3 AG", vPipe(3, 32), 50000);
  assertClose("Pipe R72 AG", vPipe(72, 32), 50000);
  console.log("  All 25 sentinel evaluated values verified exact!");

  console.log("\n[APPLY 6] Recomputing Pure Relational financials & native Master comparisons...");
  invalidateMasterEngineCache(BTB_CLIENT_NAME, null, null, { invalidateSheetContext: true });
  invalidateClientRelationalMasterCache(BTB_CLIENT_NAME);
  invalidateClientRelationalFinancialsCache(BTB_CLIENT_NAME);

  await recalculateClientPureRelational({
    clientId: BTB_CLIENT_ID,
    clientName: BTB_CLIENT_NAME,
    persist: true,
  });

  await computeAndPersistNativeMasterComparisons(ctx, {
    domains: ["crm", "invoices", "expenses"],
  }).catch((err) => {
    console.warn("[APPLY 6] Native comparison warning:", err?.message || err);
  });

  const { data: perfRevRow } = await supabase
    .from("pulse_financial_statements")
    .select("fy1_total, fy2_total, fy3_total")
    .eq("client_id", BTB_CLIENT_ID)
    .eq("statement_type", "performance")
    .eq("row_index", 5)
    .maybeSingle();
  console.log("  Restored Performance Confirmed Revenue:", JSON.stringify(perfRevRow));

  console.log("\n[APPLY 7] Re-enabling Sheet Bridge ('live'), re-anchoring baseline, and verifying 0 diffs...");
  await setClientSheetBridgeMode(rawSheets, BTB_CLIENT_NAME, "live");
  const pushRes = await pushSupabaseClientToSheet(BTB_CLIENT_NAME);
  console.log("  pushSupabaseClientToSheet:", pushRes.summary);

  const checkRes = await checkAndSyncClientSheetBridge(BTB_CLIENT_NAME, { direction: "both", force: true });
  console.log("  Post-repair bridge sync check:", {
    inboundCount: checkRes.inboundCount ?? 0,
    outboundCount: checkRes.outboundCount ?? 0,
    conflictCount: checkRes.conflictCount ?? 0,
    summary: checkRes.summary,
  });

  await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId || null, ["all"]).catch(() => {});
  await invalidateAlertMemoryCache().catch(() => {});
  if (redisClient?.isOpen) {
    await redisClient.del("triage_precomputed").catch(() => {});
  }

  console.log("\n[SUCCESS] Beyond the Blueprint Confirmed & Pipeline fully repaired and verified!");
}

main()
  .catch((err) => {
    console.error("Repair failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (redisClient?.isOpen) {
      await redisClient.quit().catch(() => {});
    }
  });
