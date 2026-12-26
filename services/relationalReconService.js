/**
 * ============================================================================
 * PULSE PHASE 4C: RELATIONAL BANK RECONCILIATION SERVICE
 * ============================================================================
 * Replaces virtual Recon Sheet grids (`YYMM` tabs like `2610`, `PLAdds`, `Data`,
 * `KeyInfo`, `Template`) and TF-IDF category learning with normalized Postgres
 * tables (`bank_recon_periods`, `bank_recon_items`, `bank_recon_learning_map`,
 * `pulse_recon_configs`) + 100% lossless cell-for-cell reconstruction.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { waitUntil } from "@vercel/functions";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  applyWriteToGrid2D_,
  clearRangeInGrid2D_,
  recomputeReconTabFormulasSync_,
  bumpCrossInstanceTabRevision_,
  commitDirectRelationalProjectionToEngine_,
  hashTabNameToSheetId_,
} from "./masterEngineService.js";
import {
  loadTenantConnectorConfig,
  loadTenantReconMeta,
  patchTenantReconMeta,
} from "./stage6SchemaStatus.js";
import { compactGrid2D, pickTypedOverRawValue, ymdToSerial } from "./utils/sheetPrimitives.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { checkStage4SchemaStatus } from "./stage4SchemaStatus.js";
import { checkBankReconRulesAndSplitsSchemaStatus } from "./bankReconRulesAndSplitsSchemaStatus.js";
import {
  listBankReconRules,
  listBankReconSplitsForClient,
  reconcileMonthBankReconSplitsAfterItemSync,
} from "./bankReconRulesAndSplitsService.js";
import {
  buildContextualLearningRows,
  indexLearningRowsIntoMap,
  isSplitReconCategory,
} from "../utils/bankReconRulesAndLearningEngine.js";
import { tokenizeText, VALID_RECON_CATEGORIES } from "./bankTransactionsService.js";
import { resolveTargetBankTxnRow, sanitizeExpectedBankTxn } from "./reconTransactionsMerge.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered } from "./userPermissions.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import {
  sanitizeReconTemplateCloneGrid,
  hydrateLiveReconPeriodGridForClient,
} from "./relationalReconLiveService.js";
import {
  CASHFLOW_ONLY_RECON_CATEGORIES,
  isInvalidPlExpenseLabel,
} from "./utils/plCategoryHelpers.js";

export const RECON_CONFIG_TABS = ["PLAdds", "Data", "KeyInfo", "Template"];

export function isReconMonthTab(tabName) {
  return /^\d{4}$/.test(String(tabName || "").trim());
}

export function isHistoricalReconMonthTab(tabName, nowDate = new Date()) {
  const clean = String(tabName || "").trim();
  if (!/^\d{4}$/.test(clean)) return false;
  const yy = Number(clean.slice(0, 2));
  const mm = Number(clean.slice(2, 4));
  if (mm < 1 || mm > 12) return false;
  const nextMonth = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1));
  const maxAllowed = (nextMonth.getUTCFullYear() % 100) * 100 + (nextMonth.getUTCMonth() + 1);
  return yy * 100 + mm <= maxAllowed;
}

export function isManagedReconTab(tabName) {
  const clean = String(tabName || "").trim();
  return isReconMonthTab(clean) || RECON_CONFIG_TABS.includes(clean);
}

/**
 * Returns true if a recon period row/record is marked reconciled & complete (CR2 = TRUE / is_complete = true).
 */
export function isReconPeriodComplete(period) {
  if (!period || typeof period !== "object") return false;
  if (period.is_complete === true) return true;
  if (
    period.completion_value !== undefined &&
    period.completion_value !== null &&
    String(period.completion_value).trim().toUpperCase() === "TRUE"
  ) {
    return true;
  }
  const raw = period.raw_cr2 && typeof period.raw_cr2 === "object" ? period.raw_cr2.value : period.raw_cr2;
  return raw === true || String(raw ?? "").trim().toUpperCase() === "TRUE";
}

let _cachedMigration0015Sql = null;
let _schemaReadyCache = { ready: null, checkedAt: 0 };
const _reconBundleCache = createBoundedMap(15, {
  isExpired: (e) => !e || e.expiresAt <= Date.now(),
});
const RECON_BUNDLE_TTL_MS = 15000;
const _pendingReconReconcileByClient = new Map();
const _inFlightReconReconcileByClient = new Map();

export function readMigration0015Sql() {
  if (_cachedMigration0015Sql !== null) return _cachedMigration0015Sql;
  try {
    const candidates = [
      path.join(process.cwd(), "supabase", "migrations", "0015_phase4c_bank_reconciliation.sql"),
      path.join(process.cwd(), "pulse-management-system", "supabase", "migrations", "0015_phase4c_bank_reconciliation.sql"),
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../supabase/migrations/0015_phase4c_bank_reconciliation.sql"),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    _cachedMigration0015Sql = found ? fs.readFileSync(found, "utf8") : "";
  } catch {
    _cachedMigration0015Sql = "";
  }
  return _cachedMigration0015Sql;
}

export function invalidateClientRelationalReconCache(clientName) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key) {
    _reconBundleCache.clear();
    return;
  }
  _reconBundleCache.delete(key);
  _reconBundleCache.delete(`${key}::pi`);
}

/**
 * Mirrors cash (`KeyInfo!H12:I21`) and non-cash (`KeyInfo!H23:I28`) bank account
 * lists into `pulse_recon_configs.key_info_grid` when a Recon config row exists.
 */
export async function syncBankAccountsToReconKeyInfoGrid(
  supabase,
  clientId,
  { cashDetails = null, nonCashDetails = null, clientName = "" } = {}
) {
  if (!supabase || !clientId) return { updated: false };
  const reconMeta = await loadTenantReconMeta(clientId, { supabase }).catch(() => ({}));
  if (!Array.isArray(reconMeta?.key_info_grid) || reconMeta.key_info_grid.length === 0) {
    return { updated: false };
  }

  const grid = reconMeta.key_info_grid.map((r) => (Array.isArray(r) ? [...r] : []));
  while (grid.length < 28) grid.push([]);
  for (let r = 11; r <= 27; r++) {
    while (grid[r].length < 9) grid[r].push("");
  }

  if (Array.isArray(cashDetails)) {
    for (let i = 0; i < 10; i++) {
      const item = cashDetails[i];
      const name = String(item?.name || "").trim();
      const id = String(item?.id || "").trim();
      grid[11 + i][7] = name;
      grid[11 + i][8] = name ? id : "";
    }
  }

  if (Array.isArray(nonCashDetails)) {
    for (let i = 0; i < 6; i++) {
      const item = nonCashDetails[i];
      const name = String(item?.name || "").trim();
      const id = String(item?.id || "").trim();
      grid[22 + i][7] = name;
      grid[22 + i][8] = name ? id : "";
    }
  }

  const patchPayload = { key_info_grid: grid };
  if (Array.isArray(cashDetails) || Array.isArray(nonCashDetails)) {
    const prevMeta = reconMeta?.bank_accounts_meta && typeof reconMeta.bank_accounts_meta === "object"
      ? reconMeta.bank_accounts_meta
      : {};
    patchPayload.bank_accounts_meta = {
      cashDetails: Array.isArray(cashDetails) ? cashDetails : (Array.isArray(prevMeta.cashDetails) ? prevMeta.cashDetails : []),
      nonCashDetails: Array.isArray(nonCashDetails) ? nonCashDetails : (Array.isArray(prevMeta.nonCashDetails) ? prevMeta.nonCashDetails : []),
    };
  }

  await patchTenantReconMeta(clientId, patchPayload, { supabase, clientName });

  if (clientName) {
    invalidateClientRelationalReconCache(clientName);
    invalidateMasterEngineCache(clientName, "recon", ["KeyInfo"]);
  }
  return { updated: true };
}

// ============================================================================
// 1. PRIMITIVES & PAGINATED DB HELPERS
// ============================================================================

function str_(v) {
  return String(v ?? "").trim();
}

function num_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = str_(val).replace(/[£$€,\s]/g, "");
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function isRowEmpty_(row) {
  if (!Array.isArray(row)) return true;
  for (let c = 0; c < row.length; c++) {
    const v = row[c];
    if (v !== "" && v !== null && v !== undefined) return false;
  }
  return true;
}

function trimTrailingEmptyCells_(row) {
  if (!Array.isArray(row)) return [];
  let last = -1;
  for (let c = row.length - 1; c >= 0; c--) {
    const v = row[c];
    if (v !== "" && v !== null && v !== undefined) {
      last = c;
      break;
    }
  }
  return last >= 0 ? row.slice(0, last + 1) : [];
}

function isGreenShaded_(rgb) {
  if (!rgb || typeof rgb !== "object") return false;
  const r = rgb.red ?? 0;
  const g = rgb.green ?? 0;
  const b = rgb.blue ?? 0;
  return g > 0.85 && r < 0.92 && b < 0.92 && g > r && g > b;
}

async function fetchAllRowsByClientId_(supabase, table, clientId, orderCol = "row_index") {
  const all = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select("*").eq("client_id", clientId);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    q = q.order("id", { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return all;
}

async function fetchAllSelectByClientId_(supabase, table, selectCols, clientId, extraFilters = {}) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    for (const [k, v] of Object.entries(extraFilters || {})) {
      if (Array.isArray(v)) q = q.in(k, v);
      else q = q.eq(k, v);
    }
    q = q.order("id", { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return all;
}

async function upsertInChunks_(supabase, table, rows, onConflict) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict });
    if (error) throw new Error(`${table} upsert failed: ${error.message}`);
  }
}

// ============================================================================
// 2. LOSSLESS YYMM PARSER, PROJECTOR & LEARNING MAP COMPUTER
// ============================================================================

export function parseReconPeriodTab({
  clientId,
  clientName,
  monthKey,
  grid = [],
  notesGrid = {},
}) {
  const cleanMonthKey = str_(monthKey);
  const yy = cleanMonthKey.slice(0, 2);
  const mm = cleanMonthKey.slice(2, 4);
  const isoMonth = /^\d{4}$/.test(cleanMonthKey) ? `20${yy}-${mm}` : "";

  const da1Cell = grid[0]?.[104];
  const hasDa1 = da1Cell !== undefined && da1Cell !== null && String(da1Cell) !== "";
  const rawDa1 = hasDa1 ? String(da1Cell).trim() : "";
  const accountingPlatform = rawDa1.toLowerCase().includes("quick") ? "Quickbooks" : "Xero";
  const isQb = accountingPlatform.toLowerCase().includes("quick");

  const cr2Cell = grid[1]?.[95];
  const rawCr2 = cr2Cell === undefined ? null : cr2Cell;
  const isComplete = Boolean(rawCr2 === true || str_(rawCr2).toUpperCase() === "TRUE");

  // 1. Actuals summary U3:X16 (rows 2..15, cols 20..23)
  const actualsSummary = {};
  for (let r = 2; r <= 15 && r < grid.length; r++) {
    const label = str_(grid[r]?.[20]);
    if (!label || label.toLowerCase() === "total") continue;
    actualsSummary[label] = {
      out: String(grid[r]?.[21] ?? ""),
      in: String(grid[r]?.[22] ?? ""),
      net: num_(grid[r]?.[23]),
      formattedNet: String(grid[r]?.[23] ?? "£0.00"),
    };
  }

  // 2. Comparisons U20:X65 (rows 19..64, cols 20..23)
  const comparisonsJson = [];
  for (let r = 19; r <= 64 && r < grid.length; r++) {
    const row = grid[r] || [];
    const slice = [row[20] ?? "", row[21] ?? "", row[22] ?? "", row[23] ?? ""];
    if (!isRowEmpty_(slice)) {
      comparisonsJson.push({ rowNum: r + 1, cells: slice });
    }
  }

  // 3. Breakdowns (Revenue Z4:AR.., Contractors AT4:BL44, Direct Costs AT48:BK..)
  const extractRangeSlice = (rStart, rEnd, cStart, cEnd) => {
    const out = [];
    for (let r = rStart; r <= rEnd && r < grid.length; r++) {
      const row = grid[r] || [];
      const slice = [];
      for (let c = cStart; c <= cEnd; c++) slice.push(row[c] ?? "");
      if (!isRowEmpty_(slice)) {
        out.push({ rowNum: r + 1, cells: trimTrailingEmptyCells_(slice) });
      }
    }
    return out;
  };
  const revEndR = Math.max(103, grid.length - 1);
  const dcEndR = Math.max(87, grid.length - 1);
  const fullRevenueBreakdowns = extractRangeSlice(3, revEndR, 25, 43);
  const fullContractorsBreakdowns = extractRangeSlice(3, 43, 45, 63);
  const fullDirectCostsBreakdowns = extractRangeSlice(47, dcEndR, 45, 62);
  const breakdownsJson = {
    revenue: fullRevenueBreakdowns,
    contractors: fullContractorsBreakdowns,
    directCosts: fullDirectCostsBreakdowns,
  };

  // 4. P&L Adds CZ3:DA.. (rows 2..119+, cols 103..104)
  const plAddsEndR = Math.max(119, grid.length - 1);
  const plAddsJson = [];
  for (let r = 2; r <= plAddsEndR && r < grid.length; r++) {
    const row = grid[r] || [];
    const acc = str_(row[103]);
    const amt = row[104] ?? "";
    if (acc || (amt !== "" && amt !== null && amt !== undefined)) {
      plAddsJson.push({ rowNum: r + 1, accountName: acc, amount: amt });
    }
  }

  // 5. Frame outside reconciled (A..Q, r>=2) & unreconciled (CD..CN, r>=3) regions
  const headerRows = [
    trimTrailingEmptyCells_(grid[0] || []),
    trimTrailingEmptyCells_(grid[1] || []),
  ];
  const sparseCells = [];
  let maxCols = Math.max(headerRows[0].length, headerRows[1].length);
  for (let r = 2; r < grid.length; r++) {
    const row = grid[r];
    if (!Array.isArray(row)) continue;
    if (row.length > maxCols) maxCols = row.length;
    for (let c = 0; c < row.length; c++) {
      if (r >= 2 && c >= 0 && c <= 16) continue;
      if (r >= 3 && c >= 81 && c <= 91) continue;
      const v = row[c];
      if (v !== "" && v !== null && v !== undefined) {
        sparseCells.push([r, c, v]);
      }
    }
  }

  const nowIso = new Date().toISOString();
  const safeNotes = /** @type {Record<string, any>} */ (notesGrid && typeof notesGrid === "object" && !Array.isArray(notesGrid) ? notesGrid : {});
  const bgColors = safeNotes.__bg_colors && typeof safeNotes.__bg_colors === "object" ? safeNotes.__bg_colors : {};

  // 6. Bank reconciliation items (reconciled A3:Q.. and unreconciled CD4:CN..)
  const items = [];
  for (let r = 2; r < grid.length; r++) {
    const row = Array.isArray(grid[r]) ? grid[r] : [];
    const rawRec = trimTrailingEmptyCells_(row.slice(0, 17));
    if (!isRowEmpty_(rawRec)) {
      const dateRaw = row[1] !== "" && row[1] !== undefined && row[1] !== null ? row[1] : row[0];
      let txnDate = "";
      try {
        txnDate = dateRaw !== "" && dateRaw !== undefined && dateRaw !== null
          ? String(formatCellForDisplay("recon", cleanMonthKey, r, 1, dateRaw, grid) ?? "").trim()
          : "";
      } catch {
        txnDate = str_(dateRaw);
      }
      const outAmt = num_(row[8]);
      const inAmt = num_(row[9]);
      const isNew = isGreenShaded_(bgColors[`${r}:1`]);
      items.push({
        client_id: clientId,
        client_name: clientName,
        month_key: cleanMonthKey,
        item_type: "reconciled",
        row_index: r + 1,
        is_reconciled: true,
        txn_date: txnDate,
        account_name: str_(row[2]),
        payee: str_(row[3] || row[4]),
        particulars: str_(row[4]),
        reference: str_(row[6] || row[5]),
        out_amount: outAmt,
        in_amount: inAmt,
        net_amount: Math.round((inAmt - outAmt) * 100) / 100,
        vat_amount: 0,
        category: str_(row[16]),
        vat_applies: "No",
        is_new: isNew,
        is_excluded: false,
        is_non_cash: false,
        cp_flag_value: null,
        matched_cell_coord: "",
        is_resolved: false,
        metadata: {},
        raw_row: rawRec,
        raw_cp: { value: null },
        updated_at: nowIso,
      });
    }

    if (r >= 3) {
      const rawUnrec = trimTrailingEmptyCells_(row.slice(81, 92));
      if (!isRowEmpty_(rawUnrec)) {
        const hasCfDate = row[83] !== "" && row[83] !== undefined && row[83] !== null;
        const rawCdStr = str_(row[81]);
        const cdLooksLikeLegacyDate =
          !hasCfDate &&
          (typeof row[81] === "number" ||
            /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$|^\d{4}-\d{2}-\d{2}$|^\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4}$/.test(rawCdStr));
        const dateVal = hasCfDate ? row[83] : (cdLooksLikeLegacyDate ? row[81] : "");
        const accountNameVal = cdLooksLikeLegacyDate ? "" : rawCdStr;
        const isNonCashFlag = str_(row[82]).toLowerCase() === "non-cash";
        let txnDate = "";
        try {
          txnDate = dateVal !== "" && dateVal !== undefined && dateVal !== null
            ? String(formatCellForDisplay("recon", cleanMonthKey, r, 83, dateVal, grid) ?? "").trim()
            : "";
        } catch {
          txnDate = str_(dateVal);
        }
        const rawAmt = num_(row[86]);
        const isOutflow = isQb ? rawAmt > 0 : rawAmt < 0;
        const absAmt = Math.abs(rawAmt);
        const vatApplies = str_(row[91]) || "No";
        const vatAmt =
          vatApplies.toLowerCase() === "yes" ? Math.round(absAmt * (20 / 120) * 100) / 100 : 0;
        const netAmt = Math.round((absAmt - vatAmt) * 100) / 100;
        const rawCpVal = row[93];
        items.push({
          client_id: clientId,
          client_name: clientName,
          month_key: cleanMonthKey,
          item_type: "unreconciled",
          row_index: r + 1,
          is_reconciled: false,
          txn_date: txnDate,
          account_name: accountNameVal,
          payee: str_(row[84]),
          particulars: str_(row[85]),
          reference: "",
          out_amount: isOutflow ? absAmt : 0,
          in_amount: !isOutflow ? absAmt : 0,
          net_amount: netAmt,
          vat_amount: vatAmt,
          category: str_(row[90]),
          vat_applies: vatApplies,
          is_new: false,
          is_excluded: false,
          is_non_cash: Boolean(isNonCashFlag),
          cp_flag_value: rawCpVal !== undefined && rawCpVal !== "" && rawCpVal !== null ? String(rawCpVal) : null,
          matched_cell_coord: "",
          is_resolved: false,
          metadata: isNonCashFlag ? { isNonCash: true } : {},
          raw_row: rawUnrec,
          raw_cp: { value: rawCpVal !== undefined && rawCpVal !== "" && rawCpVal !== null ? rawCpVal : null },
          updated_at: nowIso,
        });
      }
    }
  }

  const periodRow = {
    client_id: clientId,
    client_name: clientName,
    month_key: cleanMonthKey,
    iso_month: isoMonth,
    accounting_platform: accountingPlatform,
    is_complete: isComplete,
    platform_tag: rawDa1 || null,
    completion_value: rawCr2 !== undefined && rawCr2 !== null && rawCr2 !== "" ? String(rawCr2) : null,
    header_meta: {
      hasDa1,
      headerRows,
    },
    actuals_summary: actualsSummary,
    comparisons_json: comparisonsJson,
    breakdowns_json: breakdownsJson,
    pl_adds_json: plAddsJson,
    row_count: grid.length,
    col_count: maxCols,
    raw_da1: rawDa1,
    raw_cr2: { value: rawCr2 ?? null },
    period_frame: {
      hasDa1,
      headerRows,
      sparseCells,
    },
    notes_grid: safeNotes,
    updated_at: nowIso,
  };

  const breakdownRows = [];
  const pushBdKind = (kind, arr) => {
    for (let i = 0; i < (arr || []).length; i++) {
      const entry = arr[i];
      breakdownRows.push({
        client_id: clientId,
        client_name: clientName,
        month_key: cleanMonthKey,
        breakdown_kind: kind,
        line_order: i,
        source_row_num: Number.isInteger(Number(entry?.rowNum)) ? Number(entry.rowNum) : null,
        cells_json: Array.isArray(entry?.cells) ? entry.cells : [],
        updated_at: nowIso,
      });
    }
  };
  pushBdKind("revenue", fullRevenueBreakdowns);
  pushBdKind("contractors", fullContractorsBreakdowns);
  pushBdKind("direct_costs", fullDirectCostsBreakdowns);

  const periodYm = /^\d{4}-\d{2}/.test(isoMonth) ? isoMonth.slice(0, 7) : "";
  const plAdjustmentRows = plAddsJson.map((entry, idx) => ({
    client_id: clientId,
    client_name: clientName,
    month_key: cleanMonthKey,
    period_ym: periodYm,
    line_order: idx,
    account_name: String(entry?.accountName ?? "").trim(),
    amount: Math.round(num_(entry?.amount) * 100) / 100,
    raw_amount: entry?.amount ?? null,
    updated_at: nowIso,
  }));

  return { periodRow, items, breakdownRows, plAdjustmentRows };
}

export function projectReconPeriodToGrid(period, items = []) {
  if (!period) return [];
  const frame = period.period_frame && typeof period.period_frame === "object" ? period.period_frame : {};
  const headerRows =
    Array.isArray(frame.headerRows) && frame.headerRows.length > 0
      ? frame.headerRows
      : Array.isArray(period.header_meta?.headerRows)
        ? period.header_meta.headerRows
        : [];
  const sparseCells = Array.isArray(frame.sparseCells) ? frame.sparseCells : [];

  let maxRow = Math.max(Number(period.row_count) || 0, headerRows.length, 2);
  for (const entry of sparseCells) {
    if (Array.isArray(entry) && Number.isInteger(entry[0]) && entry[0] + 1 > maxRow) {
      maxRow = entry[0] + 1;
    }
  }
  for (const it of items || []) {
    if (Number(it.row_index) > maxRow) maxRow = Number(it.row_index);
  }

  const grid = Array.from({ length: maxRow }, () => []);
  for (let r = 0; r < headerRows.length; r++) {
    grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
  }

  for (const entry of sparseCells) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const [r, c, v] = entry;
    while (grid.length <= r) grid.push([]);
    while (grid[r].length <= c) grid[r].push("");
    grid[r][c] = v;
  }

  if (period.platform_tag && (!grid[0] || grid[0][104] === undefined || grid[0][104] === "")) {
    while (grid.length <= 0) grid.push([]);
    while (grid[0].length <= 104) grid[0].push("");
    grid[0][104] = period.platform_tag;
  }
  if (
    (period.completion_value !== undefined && period.completion_value !== null && period.completion_value !== "") ||
    period.is_complete !== undefined
  ) {
    while (grid.length <= 1) grid.push([]);
    while (grid[1].length <= 95) grid[1].push("");
    if (grid[1][95] === undefined || grid[1][95] === "") {
      grid[1][95] =
        period.completion_value ??
        (period.raw_cr2 && Object.prototype.hasOwnProperty.call(period.raw_cr2, "value")
          ? period.raw_cr2.value
          : Boolean(period.is_complete));
    }
  }

  for (const it of items || []) {
    const r0 = Number(it.row_index) - 1;
    if (!Number.isInteger(r0) || r0 < 0) continue;
    const hasRaw = Array.isArray(it.raw_row) && it.raw_row.length > 0;
    if (it.item_type === "reconciled" && r0 >= 2) {
      const raw = hasRaw ? [...it.raw_row] : new Array(17).fill("");
      while (raw.length < 17) raw.push("");
      const overlay = (idx, typedVal, isDateCol = false) => {
        if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
          raw[idx] = pickTypedOverRawValue({ typedVal, rawVal: raw[idx], hasRaw: raw[idx] !== "" && raw[idx] != null, isDateCol });
        }
      };
      overlay(1, it.txn_date, true);
      overlay(2, it.account_name);
      overlay(3, it.payee);
      overlay(4, it.particulars);
      overlay(6, it.reference);
      if (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) raw[8] = Number(it.out_amount);
      else if (!hasRaw) raw[8] = "";
      if (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) raw[9] = Number(it.in_amount);
      else if (!hasRaw) raw[9] = "";
      overlay(16, it.category);
      while (grid.length <= r0) grid.push([]);
      for (let c = 0; c < raw.length && c <= 16; c++) {
        while (grid[r0].length <= c) grid[r0].push("");
        grid[r0][c] = raw[c];
      }
    } else if (it.item_type === "unreconciled" && r0 >= 3) {
      const isQbPeriod = /quickbooks/i.test(String(period?.platform_tag || period?.accounting_platform || ""));
      const raw = hasRaw ? [...it.raw_row] : new Array(11).fill("");
      while (raw.length < 11) raw.push("");
      const overlay = (idx, typedVal, isDateCol = false) => {
        if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
          raw[idx] = pickTypedOverRawValue({ typedVal, rawVal: raw[idx], hasRaw: raw[idx] !== "" && raw[idx] != null, isDateCol });
        }
      };
      overlay(0, it.account_name);
      if (it.is_non_cash || it.metadata?.isNonCash) raw[1] = "Non-cash";
      overlay(2, it.txn_date, true);
      overlay(3, it.payee);
      overlay(4, it.particulars);
      if (
        (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) ||
        (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) ||
        !hasRaw
      ) {
        raw[5] = isQbPeriod
          ? (Number(it.out_amount) || 0) - (Number(it.in_amount) || 0)
          : (Number(it.in_amount) || 0) - (Number(it.out_amount) || 0);
      }
      overlay(9, it.category);
      overlay(10, it.vat_applies || (!hasRaw ? "No" : ""));
      while (grid.length <= r0) grid.push([]);
      for (let c = 0; c < raw.length && c <= 10; c++) {
        const destC = 81 + c;
        while (grid[r0].length <= destC) grid[r0].push("");
        grid[r0][destC] = raw[c];
      }
      const cpFlag = it.cp_flag_value ?? it.raw_cp?.value;
      if (cpFlag !== undefined && cpFlag !== null && cpFlag !== "" && (!hasRaw || it.raw_row.length <= 12)) {
        while (grid[r0].length <= 93) grid[r0].push("");
        grid[r0][93] = cpFlag;
      }
    }
  }

  return compactGrid2D(grid);
}

/**
 * Mirrors buildLearningMapFromReconSheet (services/bankTransactionsService.js:1145-1204)
 * 100% verbatim using the latest 6 YYMM tabs for single-word tokens, plus optional
 * Phase 6 contextual phrase + P&L/VAT learning across up to 12 completed months.
 */
export function computeReconLearningMapFromItems({
  clientId,
  clientName,
  periodMonthKeys = [],
  completedMonthKeys = null,
  reconciledItems = [],
  unreconciledItems = [],
  includeContextual = false,
}) {
  const candidateMonthKeys = Array.isArray(completedMonthKeys)
    ? completedMonthKeys
    : periodMonthKeys;
  const sortedValidMonths = [...new Set((candidateMonthKeys || []).filter((t) => isHistoricalReconMonthTab(t)))]
    .sort((a, b) => String(b).localeCompare(String(a)));
  const latest6Tabs = sortedValidMonths.slice(0, 6);
  const latestSet = new Set(latest6Tabs);

  const wordCategoryCounts = new Map();
  const wordTotalCounts = new Map();

  for (const it of reconciledItems || []) {
    if (!latestSet.has(str_(it.month_key))) continue;
    if (it.item_type && it.item_type !== "reconciled") continue;
    const rowIdx = Number(it.row_index) || 0;
    if (rowIdx < 3) continue; // Phase 12 Stage 6: uncapped beyond row 150

    const r = Array.isArray(it.raw_row) ? it.raw_row : [];
    const cat = String(
      pickTypedOverRawValue({
        typedVal: it.category,
        rawVal: r.length > 16 ? r[16] : "",
      }) || ""
    ).trim();
    if (!cat || isSplitReconCategory(cat) || !VALID_RECON_CATEGORIES.includes(cat)) continue;

    const rawOut = r.length > 8 && r[8] !== "" && r[8] !== undefined ? parseFloat(r[8]) || 0 : 0;
    const rawIn = r.length > 9 && r[9] !== "" && r[9] !== undefined ? parseFloat(r[9]) || 0 : 0;
    const outVal = it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0
      ? Number(it.out_amount)
      : rawOut;
    const inVal = it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0
      ? Number(it.in_amount)
      : rawIn;
    if (outVal === 0 && inVal === 0) continue;
    if (outVal > 0 && inVal === 0 && cat === "Revenue") continue;
    if (
      inVal > 0 &&
      outVal === 0 &&
      !["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)
    ) {
      continue;
    }

    const txnDateStr = pickTypedOverRawValue({ typedVal: it.txn_date, rawVal: r[1], isDateCol: true });
    const payeeStr = pickTypedOverRawValue({ typedVal: it.payee, rawVal: r[3] });
    const partStr = pickTypedOverRawValue({ typedVal: it.particulars, rawVal: r[4] });
    const refExtraStr = r[5] || "";
    const refStr = pickTypedOverRawValue({ typedVal: it.reference, rawVal: r[6] });
    const text = `${txnDateStr || ""} ${payeeStr || ""} ${partStr || ""} ${refExtraStr} ${refStr || ""}`;
    const tokens = tokenizeText(text);

    for (const word of tokens) {
      wordTotalCounts.set(word, (wordTotalCounts.get(word) || 0) + 1);
      if (!wordCategoryCounts.has(word)) wordCategoryCounts.set(word, new Map());
      const catMap = wordCategoryCounts.get(word);
      catMap.set(cat, (catMap.get(cat) || 0) + 1);
    }
  }

  const nowIso = new Date().toISOString();
  const rows = [];
  for (const [word, totalCount] of wordTotalCounts.entries()) {
    if (totalCount < 2) continue;
    const catMap = wordCategoryCounts.get(word);
    let bestCat = null;
    let maxCatCount = 0;
    for (const [cat, count] of catMap.entries()) {
      if (count > maxCatCount) {
        maxCatCount = count;
        bestCat = cat;
      }
    }
    const probability = maxCatCount / totalCount;
    if (probability >= 0.70 && bestCat) {
      rows.push({
        client_id: clientId,
        client_name: clientName,
        match_pattern: word,
        category: bestCat,
        confidence_count: maxCatCount,
        total_occurrences: totalCount,
        probability: Math.round(probability * 10000) / 10000,
        updated_at: nowIso,
        ...(includeContextual
          ? {
              pattern_kind: "token",
              direction: "any",
              account_name: "",
              pl_category: "",
              vat_applies: "",
            }
          : {}),
      });
    }
  }

  if (includeContextual) {
    const ctxRows = buildContextualLearningRows({
      clientId,
      clientName,
      completedMonthKeys: sortedValidMonths.slice(0, 12),
      reconciledItems,
      unreconciledItems,
      validCategories: VALID_RECON_CATEGORIES,
      nowIso,
    });
    rows.push(...ctxRows);
  }

  return rows;
}

export async function loadRelationalLearningMap(ctxOrClientName, { source = "db" } = {}) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  const map = new Map();
  if (!ctx?.clientId) return map;

  const supabase = getSupabaseAdmin();
  if (!supabase) return map;
  const p6Schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  const learnCols = p6Schema.learningExtendedColsReady
    ? "pattern_kind, direction, account_name, match_pattern, category, pl_category, vat_applies, probability, total_occurrences"
    : "match_pattern, category, probability";
  const [rows, rules] = await Promise.all([
    fetchAllSelectByClientId_(supabase, "bank_recon_learning_map", learnCols, ctx.clientId),
    p6Schema.rulesTableReady ? listBankReconRules(supabase, ctx.clientId) : Promise.resolve([]),
  ]);
  if (p6Schema.learningExtendedColsReady || rules.length > 0) {
    return indexLearningRowsIntoMap(rows, rules);
  }
  for (const r of rows) {
    map.set(r.match_pattern, { category: r.category, probability: Number(r.probability) || 1 });
  }
  return map;
}

// ============================================================================
// 3. SCHEMA STATUS & OVERVIEW TELEMETRY
// ============================================================================

export async function checkPhase4ReconSchemaStatus({ forceRefresh = false } = {}) {
  if (!isSupabaseConfigured()) {
    return { schemaReady: false, reason: "Supabase not configured" };
  }
  if (!forceRefresh && _schemaReadyCache.ready && Date.now() - _schemaReadyCache.checkedAt < 60000) {
    return { schemaReady: true };
  }
  const supabase = getSupabaseAdmin();
  try {
    const checks = await Promise.all([
      supabase.from("tenant_key_info").select("client_id").limit(1),
      supabase.from("bank_recon_periods").select("period_frame, notes_grid, raw_da1, raw_cr2").limit(1),
      supabase.from("bank_recon_items").select("period_id, raw_row, raw_cp").limit(1),
      supabase.from("bank_recon_learning_map").select("probability, total_occurrences").limit(1),
    ]);
    const failed = checks.find((c) => Boolean(c.error));
    if (failed) {
      return { schemaReady: false, reason: failed.error.message };
    }
    _schemaReadyCache = { ready: true, checkedAt: Date.now() };
    return { schemaReady: true };
  } catch (err) {
    return { schemaReady: false, reason: err.message };
  }
}

export async function getPhase4ReconOverviewStats() {
  const migrationSql = readMigration0015Sql();
  const status = await checkPhase4ReconSchemaStatus();
  if (!status.schemaReady) {
    return {
      schemaReady: false,
      migrationSql,
      reason: status.reason || "Migration 0015 required",
      totalPeriods: 0,
      completedPeriods: 0,
      totalReconciledItems: 0,
      totalUnreconciledItems: 0,
      totalLearningRules: 0,
      totalReconConfigs: 0,
    };
  }
  const supabase = getSupabaseAdmin();
  const [perCnt, compCnt, recItemCnt, unrecItemCnt, learnCnt, cfgCnt] = await Promise.all([
    supabase.from("bank_recon_periods").select("id", { count: "exact", head: true }),
    supabase.from("bank_recon_periods").select("id", { count: "exact", head: true }).eq("is_complete", true),
    supabase.from("bank_recon_items").select("id", { count: "exact", head: true }).eq("item_type", "reconciled"),
    supabase.from("bank_recon_items").select("id", { count: "exact", head: true }).eq("item_type", "unreconciled"),
    supabase.from("bank_recon_learning_map").select("id", { count: "exact", head: true }),
    supabase.from("tenant_key_info").select("client_id", { count: "exact", head: true }),
  ]);

  return {
    schemaReady: true,
    migrationSql,
    totalPeriods: perCnt.count || 0,
    completedPeriods: compCnt.count || 0,
    totalReconciledItems: recItemCnt.count || 0,
    totalUnreconciledItems: unrecItemCnt.count || 0,
    totalLearningRules: learnCnt.count || 0,
    totalReconConfigs: cfgCnt.count || 0,
  };
}

// ============================================================================
// 4. IDEMPOTENT RECONCILE, BACKFILL & DELETE HELPERS
// ============================================================================

function headerCellToMonthKey_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val >= 25000 && val <= 80000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(dt.getTime())) {
      return `${String(dt.getUTCFullYear()).slice(-2)}${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{4}$/.test(s)) return s;
  const iso = s.match(/^(\d{4})[-/](\d{1,2})/);
  if (iso) return `${iso[1].slice(-2)}${String(iso[2]).padStart(2, "0")}`;
  const monthNames3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const m = s.match(/^([A-Za-z]{3})[a-z]*[\s\-']*(\d{2,4})$/);
  if (m) {
    const mi = monthNames3.indexOf(m[1].toLowerCase());
    if (mi >= 0) {
      let yr = parseInt(m[2], 10);
      if (yr >= 2000) yr -= 2000;
      else if (yr >= 100) yr %= 100;
      return `${String(yr).padStart(2, "0")}${String(mi + 1).padStart(2, "0")}`;
    }
  }
  return "";
}

/**
 * Returns true if `grid` has a valid PLAdds row-0 header with at least one
 * recognizable month column at index >= 1.
 */
export function hasValidPlAddsHeaderRow(grid) {
  if (!Array.isArray(grid) || grid.length === 0 || !Array.isArray(grid[0])) return false;
  const headerRow = grid[0];
  for (let c = 1; c < headerRow.length; c++) {
    if (headerCellToMonthKey_(headerRow[c])) return true;
  }
  return false;
}

/**
 * Rebuilds the `PLAdds` summary grid from `bank_recon_periods.pl_adds_json` (`CZ3:DA120`).
 * Only overwrites month columns whose period row has populated `pl_adds_json` or `col_count >= 104`,
 * preserving legacy pre-CZ:DA (`col_count < 104` with `pl_adds_json = []`) columns intact.
 * If `plAddsGrid` is empty or has a broken/missing header row (e.g. `#REF!`), synthesizes a
 * clean `PLAdds` grid from valid non-zero `pl_adds_json` entries across `periods`.
 */
export function rebuildReconPlAddsGridFromPeriods({
  plAddsGrid = [],
  dataGrid = [],
  periods = [],
} = {}) {
  const baseGrid = Array.isArray(plAddsGrid) ? plAddsGrid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];

  const periodByMonth = new Map();
  for (const p of periods || []) {
    const mk = str_(p?.month_key);
    if (mk) periodByMonth.set(mk, p);
  }

  const headerRow = baseGrid[0] || [];
  const colToMonth = new Map();
  const seenMonths = new Set();
  for (let c = 1; c < headerRow.length; c++) {
    const mk = headerCellToMonthKey_(headerRow[c]);
    if (mk) {
      colToMonth.set(c, mk);
      seenMonths.add(mk);
    }
  }
  if (colToMonth.size > 0) {
    const missingMonths = [...periodByMonth.keys()]
      .filter((mk) => /^\d{4}$/.test(mk) && !seenMonths.has(mk))
      .sort();
    for (const mk of missingMonths) {
      const p = periodByMonth.get(mk);
      const hasModernPlAdds =
        (Array.isArray(p?.pl_adds_json) && p.pl_adds_json.length > 0) ||
        Number(p?.col_count || 0) >= 104;
      if (!hasModernPlAdds) continue;
      const yy = Number(mk.slice(0, 2));
      const mm = Number(mk.slice(2, 4));
      const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
      const serial = ymdToSerial(fullYear, mm, 1);
      const newCol = headerRow.length;
      headerRow.push(serial);
      colToMonth.set(newCol, mk);
      seenMonths.add(mk);
      for (let r = 1; r < baseGrid.length; r++) {
        while (baseGrid[r].length <= newCol) baseGrid[r].push("");
      }
    }
    baseGrid[0] = headerRow;
  }
  if (colToMonth.size === 0) {
    const byMonth = new Map();
    for (const [mk, p] of periodByMonth.entries()) {
      if (!/^\d{4}$/.test(mk)) continue;
      const hasModernPlAdds =
        (Array.isArray(p?.pl_adds_json) && p.pl_adds_json.length > 0) ||
        Number(p?.col_count || 0) >= 104;
      if (!hasModernPlAdds) continue;
      for (const entry of p?.pl_adds_json || []) {
        const cat = str_(entry?.accountName);
        if (!cat || cat.startsWith("#") || isInvalidPlExpenseLabel(cat)) continue;
        const low = cat.toLowerCase();
        if (CASHFLOW_ONLY_RECON_CATEGORIES.has(low)) continue;
        const amt = num_(entry?.amount);
        if (Math.abs(amt) <= 1e-9) continue;
        if (!byMonth.has(mk)) byMonth.set(mk, []);
        byMonth.get(mk).push({ accountName: cat, amount: amt });
      }
    }
    if (byMonth.size > 0) {
      const allMonths = [...byMonth.keys()].sort();
      /** @type {any[]} */
      const synthHeader = ["Category"];
      for (const mk of allMonths) {
        const yy = Number(mk.slice(0, 2));
        const mm = Number(mk.slice(2, 4));
        const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
        synthHeader.push(ymdToSerial(fullYear, mm, 1));
      }
      const orderedCats = [];
      const catLowerSet = new Set();
      for (const mk of allMonths) {
        for (const e of byMonth.get(mk) || []) {
          const low = e.accountName.toLowerCase();
          if (catLowerSet.has(low)) continue;
          catLowerSet.add(low);
          orderedCats.push(e.accountName);
        }
      }
      if (orderedCats.length > 0) {
        const synthGrid = [synthHeader];
        const colSums = new Array(allMonths.length).fill(0);
        for (const cat of orderedCats) {
          /** @type {any[]} */
          const row = [cat];
          const catLow = cat.toLowerCase();
          for (let mIdx = 0; mIdx < allMonths.length; mIdx++) {
            let sum = 0;
            for (const e of byMonth.get(allMonths[mIdx]) || []) {
              if (e.accountName.toLowerCase() === catLow) sum += e.amount;
            }
            const rounded = Math.round(sum * 100) / 100;
            row.push(rounded);
            colSums[mIdx] += rounded;
          }
          synthGrid.push(row);
        }
        synthGrid.push(["[Total for month]", ...colSums.map((s) => Math.round(s * 100) / 100)]);
        return compactGrid2D(synthGrid);
      }
    }
    return baseGrid.length === 0 ? [] : compactGrid2D(baseGrid);
  }

  let totalRowIdx = -1;
  const existingCatRows = new Set();
  for (let r = 1; r < baseGrid.length; r++) {
    const cat = str_(baseGrid[r]?.[0]);
    if (!cat) continue;
    const low = cat.toLowerCase();
    if (low === "[total for month]") {
      totalRowIdx = r;
    } else {
      existingCatRows.add(low);
    }
  }

  const extraCatsToAdd = [];
  for (const [, p] of periodByMonth.entries()) {
    const hasModernPlAdds =
      (Array.isArray(p?.pl_adds_json) && p.pl_adds_json.length > 0) ||
      Number(p?.col_count || 0) >= 104;
    if (!hasModernPlAdds) continue;
    for (const entry of p?.pl_adds_json || []) {
      const cat = str_(entry?.accountName);
      if (!cat) continue;
      const low = cat.toLowerCase();
      if (low === "[total for month]" || existingCatRows.has(low)) continue;
      if (Math.abs(num_(entry?.amount)) > 1e-9) {
        existingCatRows.add(low);
        extraCatsToAdd.push(cat);
      }
    }
  }
  for (const cat of extraCatsToAdd) {
    const newRow = new Array(headerRow.length).fill("");
    newRow[0] = cat;
    if (totalRowIdx >= 0) {
      baseGrid.splice(totalRowIdx, 0, newRow);
      totalRowIdx++;
    } else {
      baseGrid.push(newRow);
    }
  }
  void dataGrid;

  for (const [colIdx, mKey] of colToMonth.entries()) {
    const period = periodByMonth.get(mKey);
    if (!period) continue;
    const hasModernPlAdds =
      (Array.isArray(period.pl_adds_json) && period.pl_adds_json.length > 0) ||
      Number(period.col_count || 0) >= 104;
    if (!hasModernPlAdds) continue;

    const amtByCatLower = new Map();
    for (const entry of period.pl_adds_json || []) {
      const accLower = str_(entry?.accountName).toLowerCase();
      if (!accLower) continue;
      amtByCatLower.set(accLower, (amtByCatLower.get(accLower) || 0) + num_(entry?.amount));
    }

    let colSum = 0;
    for (let r = 1; r < baseGrid.length; r++) {
      if (r === totalRowIdx) continue;
      const cat = str_(baseGrid[r]?.[0]);
      if (!cat) continue;
      const val = Math.round((amtByCatLower.get(cat.toLowerCase()) || 0) * 100) / 100;
      while (baseGrid[r].length <= colIdx) baseGrid[r].push("");
      baseGrid[r][colIdx] = val;
      colSum += val;
    }
    if (totalRowIdx >= 0) {
      while (baseGrid[totalRowIdx].length <= colIdx) baseGrid[totalRowIdx].push("");
      baseGrid[totalRowIdx][colIdx] = Math.round(colSum * 100) / 100;
    }
  }

  return compactGrid2D(baseGrid);
}

/**
 * Reconstructs the 2D `PLAdds` matrix purely from normalized `pulse_pl_adjustments`
 * rows when `plAddsGridFallback` (`pulse_recon_configs.pl_adds_grid`) is empty, or
 * merges normalized periods cleanly on top of any existing `PLAdds` grid.
 */
export function buildPlAddsGridFromAdjustments({
  plAdjustments = [],
  plAddsGridFallback = [],
  dataGrid = [],
  periods = [],
} = {}) {
  const byMonth = new Map();
  for (const adj of plAdjustments || []) {
    const mk = str_(adj?.month_key);
    if (!mk) continue;
    if (!byMonth.has(mk)) byMonth.set(mk, []);
    byMonth.get(mk).push({
      accountName: str_(adj?.account_name),
      amount: adj?.raw_amount !== null && adj?.raw_amount !== undefined ? adj.raw_amount : (adj?.amount ?? 0),
    });
  }

  if (Array.isArray(plAddsGridFallback) && plAddsGridFallback.length > 0) {
    const mergedPeriods = new Map();
    for (const p of periods || []) {
      const mk = str_(p?.month_key);
      if (mk) {
        mergedPeriods.set(mk, {
          ...p,
          pl_adds_json: byMonth.get(mk) || [],
          col_count: Math.max(Number(p?.col_count) || 0, 105),
        });
      }
    }
    for (const [mk, entries] of byMonth.entries()) {
      if (!mergedPeriods.has(mk)) {
        mergedPeriods.set(mk, { month_key: mk, pl_adds_json: entries, col_count: 105 });
      }
    }
    return rebuildReconPlAddsGridFromPeriods({
      plAddsGrid: plAddsGridFallback,
      dataGrid,
      periods: [...mergedPeriods.values()],
    });
  }

  const allMonths = [...new Set([...byMonth.keys(), ...(periods || []).map((p) => str_(p?.month_key)).filter(Boolean)])]
    .filter((mk) => /^\d{4}$/.test(mk))
    .sort();
  if (allMonths.length === 0 || byMonth.size === 0) return [];

  /** @type {any[]} */
  const headerRow = ["Category"];
  for (const mk of allMonths) {
    const yy = Number(mk.slice(0, 2));
    const mm = Number(mk.slice(2, 4));
    const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
    headerRow.push(ymdToSerial(fullYear, mm, 1));
  }

  const orderedCats = [];
  const catLowerSet = new Set();
  for (const mk of allMonths) {
    for (const e of byMonth.get(mk) || []) {
      const cat = str_(e.accountName);
      if (!cat) continue;
      const low = cat.toLowerCase();
      if (low === "[total for month]" || catLowerSet.has(low)) continue;
      catLowerSet.add(low);
      orderedCats.push(cat);
    }
  }
  if (orderedCats.length === 0) return [];

  const grid = [headerRow];
  const colSums = new Array(allMonths.length).fill(0);
  for (const cat of orderedCats) {
    /** @type {any[]} */
    const row = [cat];
    const catLow = cat.toLowerCase();
    for (let mIdx = 0; mIdx < allMonths.length; mIdx++) {
      let sum = 0;
      for (const e of byMonth.get(allMonths[mIdx]) || []) {
        if (str_(e.accountName).toLowerCase() === catLow) sum += num_(e.amount);
      }
      const rounded = Math.round(sum * 100) / 100;
      row.push(rounded);
      colSums[mIdx] += rounded;
    }
    grid.push(row);
  }
  grid.push(["[Total for month]", ...colSums.map((s) => Math.round(s * 100) / 100)]);
  return compactGrid2D(grid);
}

async function runSingleReconReconcilePass_(ctx, tabNames = null, options = {}) {
  const schema = await checkPhase4ReconSchemaStatus();
  if (!schema.schemaReady) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const recordsOverride =
    options?.recordsOverride && typeof options.recordsOverride === "object"
      ? options.recordsOverride
      : null;
  const byTab = new Map();
  let reconRows = [];
  let loadedBundle = null;

  const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
  loadedBundle = bundle;
  if (bundle) {
    for (const mKey of bundle.periodByMonth?.keys?.() || []) {
      const rec = reconstructRelationalReconTabFromBundle(bundle, mKey);
      if (rec) byTab.set(mKey, rec);
    }
    for (const cfgTab of RECON_CONFIG_TABS) {
      const rec = reconstructRelationalReconTabFromBundle(bundle, cfgTab);
      if (rec) byTab.set(cfgTab, rec);
    }
  }
  if (recordsOverride) {
    for (const [tName, ov] of Object.entries(recordsOverride)) {
      if (!tName || tName === "__proto__" || tName === "constructor" || tName === "prototype") continue;
      if (!ov || !Array.isArray(ov.values_grid)) continue;
      byTab.set(tName, {
        tab_name: tName,
        row_count: ov.row_count ?? ov.values_grid.length,
        col_count:
          ov.col_count ??
          ov.values_grid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: ov.values_grid,
        formulas_grid: ov.formulas_grid || ov.values_grid,
        notes_grid: ov.notes_grid || {},
        updated_at: ov.updated_at || new Date().toISOString(),
      });
    }
  }
  reconRows = [...byTab.values()];

  const targetAllMonths =
    tabNames === null || tabNames === undefined || Boolean(options.forceFullUpsert);
  const requestedSet = new Set(Array.isArray(tabNames) ? tabNames : []);

  // 1. Sync targeted (or all) YYMM periods and items FIRST so pl_adds_json is fresh before rebuilding PLAdds
  const allMonthTabs = reconRows.map((r) => r.tab_name).filter((t) => isReconMonthTab(t));
  const targetMonths = targetAllMonths
    ? allMonthTabs
    : allMonthTabs.filter((t) => requestedSet.has(t));

  let totalReconciled = 0;
  let totalUnreconciled = 0;
  const updatedPeriodByMonth = new Map();
  for (const p of loadedBundle?.periods || []) {
    if (p?.month_key) updatedPeriodByMonth.set(p.month_key, p);
  }

  const s4Status = await checkStage4SchemaStatus({ supabase });

  if (targetMonths.length > 0) {
    const periodRows = [];
    const parsedByMonth = new Map();
    const bdByMonth = new Map();
    const plAdjByMonth = new Map();
    for (const mKey of targetMonths) {
      const rec = byTab.get(mKey);
      const parsed = parseReconPeriodTab({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        monthKey: mKey,
        grid: Array.isArray(rec?.values_grid) ? compactGrid2D(rec.values_grid) : [],
        notesGrid: rec?.notes_grid || {},
      });
      if (s4Status?.reconNormalizedReady) {
        periodRows.push(parsed.periodRow);
      } else {
        const {
          platform_tag: _pt,
          completion_value: _cv,
          header_meta: _hm,
          ...legacyPeriodRow
        } = parsed.periodRow;
        periodRows.push(legacyPeriodRow);
      }
      updatedPeriodByMonth.set(mKey, parsed.periodRow);
      parsedByMonth.set(mKey, parsed.items);
      bdByMonth.set(mKey, parsed.breakdownRows || []);
      plAdjByMonth.set(mKey, parsed.plAdjustmentRows || []);
    }

    const periodIdByMonth = new Map();
    for (let i = 0; i < periodRows.length; i += 25) {
      const chunk = periodRows.slice(i, i + 25);
      const { data: upsertedPeriods, error: perErr } = await supabase
        .from("bank_recon_periods")
        .upsert(chunk, { onConflict: "client_id,month_key" })
        .select("id, month_key");
      if (perErr) throw new Error(`bank_recon_periods upsert failed: ${perErr.message}`);
      for (const p of upsertedPeriods || []) {
        periodIdByMonth.set(p.month_key, p.id);
      }
    }

    const itemsToUpsert = [];
    const keepItemKeysByMonth = new Map();
    for (const mKey of targetMonths) {
      const pid = periodIdByMonth.get(mKey) || null;
      const keepSet = new Set();
      for (const it of parsedByMonth.get(mKey) || []) {
        const rowPayload = s4Status?.reconNormalizedReady
          ? { ...it, period_id: pid }
          : (() => {
              const {
                is_non_cash: _inc,
                cp_flag_value: _cpv,
                matched_entity_type: _met,
                matched_entity_id: _mei,
                matched_metric_key: _mmk,
                matched_period_ym: _mpy,
                ...legacyIt
              } = it;
              return { ...legacyIt, period_id: pid };
            })();
        itemsToUpsert.push(rowPayload);
        keepSet.add(`${it.item_type}::${it.row_index}`);
        if (it.item_type === "reconciled") totalReconciled++;
        else totalUnreconciled++;
      }
      keepItemKeysByMonth.set(mKey, keepSet);
    }

    await upsertInChunks_(
      supabase,
      "bank_recon_items",
      itemsToUpsert,
      "client_id,month_key,item_type,row_index"
    );

    const existingItems = await fetchAllSelectByClientId_(
      supabase,
      "bank_recon_items",
      "id, month_key, item_type, row_index",
      ctx.clientId,
      { month_key: targetMonths }
    );
    const staleItemIds = existingItems
      .filter((r) => {
        const keep = keepItemKeysByMonth.get(r.month_key);
        return !keep || !keep.has(`${r.item_type}::${r.row_index}`);
      })
      .map((r) => r.id);
    for (let i = 0; i < staleItemIds.length; i += 200) {
      const { error: delErr } = await supabase
        .from("bank_recon_items")
        .delete()
        .in("id", staleItemIds.slice(i, i + 200));
      if (delErr) throw new Error(`bank_recon_items delete failed: ${delErr.message}`);
    }

    if (s4Status?.reconNormalizedReady) {
      await syncNormalizedBreakdownsAndPlAdjustments_({
        supabase,
        clientId: ctx.clientId,
        targetMonths,
        periodIdByMonth,
        bdByMonth,
        plAdjByMonth,
      });
    }
  }

  // 2. Refresh pulse_recon_configs when configs or any YYMM period changed (recomputing PLAdds from updated periods)
  const shouldSyncConfig =
    targetAllMonths ||
    RECON_CONFIG_TABS.some((t) => requestedSet.has(t)) ||
    reconRows.some((r) => isReconMonthTab(r.tab_name) && requestedSet.has(r.tab_name));

  if (shouldSyncConfig) {
    if (!loadedBundle) {
      const dbPeriods = await fetchAllRowsByClientId_(supabase, "bank_recon_periods", ctx.clientId, "month_key").catch(() => []);
      for (const p of dbPeriods) {
        if (p?.month_key && !updatedPeriodByMonth.has(p.month_key)) {
          updatedPeriodByMonth.set(p.month_key, p);
        }
      }
    }
    const plAddsRec = byTab.get("PLAdds");
    const dataRec = byTab.get("Data");
    const kiRec = byTab.get("KeyInfo");
    const tplRec = byTab.get("Template");
    const rawPlAddsGrid = Array.isArray(plAddsRec?.values_grid)
      ? plAddsRec.values_grid
      : Array.isArray(loadedBundle?.config?.pl_adds_grid)
        ? loadedBundle.config.pl_adds_grid
        : [];
    const dataGrid = Array.isArray(dataRec?.values_grid) ? compactGrid2D(dataRec.values_grid) : [];
    const rebuiltPlAddsGrid = rebuildReconPlAddsGridFromPeriods({
      plAddsGrid: rawPlAddsGrid,
      dataGrid,
      periods: [...updatedPeriodByMonth.values()],
    });
    await patchTenantReconMeta(
      ctx,
      {
        pl_adds_grid: rebuiltPlAddsGrid,
        data_grid: dataGrid,
        key_info_grid: Array.isArray(kiRec?.values_grid) ? compactGrid2D(kiRec.values_grid) : [],
        template_meta: tplRec
          ? {
            row_count: tplRec.row_count || 0,
            col_count: tplRec.col_count || 0,
            values_grid: Array.isArray(tplRec.values_grid) ? compactGrid2D(tplRec.values_grid) : [],
            formulas_grid: Array.isArray(tplRec.formulas_grid) ? compactGrid2D(tplRec.formulas_grid) : [],
            notes_grid: tplRec.notes_grid || {},
          }
          : {},
        tab_list: reconRows.map((r) => ({
          tab_name: r.tab_name,
          row_count: r.row_count || 0,
          col_count: r.col_count || 0,
        })),
      },
      { supabase, clientName: ctx.clientName }
    );

    if (
      (ctx.masterComputeMode === "native" ||
        ctx.masterComputeMode === "shadow" ||
        ctx.comparisonExecMode === "relational") &&
      rebuiltPlAddsGrid.length > 0 &&
      !options.skipNativeCompRefresh
    ) {
      try {
        const {
          syncMasterContextGridsToConfig,
          invalidateClientNativeMasterCompCache,
          computeAndPersistNativeMasterComparisons,
        } = await import("./nativeMasterComparisonService.js");
        await syncMasterContextGridsToConfig(ctx, { PLAdds: rebuiltPlAddsGrid });
        invalidateClientNativeMasterCompCache(ctx.clientName);
        await computeAndPersistNativeMasterComparisons(ctx, { source: "db", domains: ["pl"] });
      } catch (compErr) {
        console.warn(`[relationalReconService] Native comparison refresh warning (${ctx.clientName}):`, compErr?.message);
      }
    }
  }

  // Prune periods removed from recon workbook when running full sync
  if (targetAllMonths) {
    const keepMonthSet = new Set(allMonthTabs);
    const existingPeriods = await fetchAllSelectByClientId_(
      supabase,
      "bank_recon_periods",
      "id, month_key",
      ctx.clientId
    );
    const stalePeriodIds = existingPeriods
      .filter((p) => !keepMonthSet.has(p.month_key))
      .map((p) => p.id);
    for (let i = 0; i < stalePeriodIds.length; i += 200) {
      const { error: delErr } = await supabase
        .from("bank_recon_periods")
        .delete()
        .in("id", stalePeriodIds.slice(i, i + 200));
      if (delErr) throw new Error(`bank_recon_periods delete failed: ${delErr.message}`);
    }
  }

  // 3. Recompute & sync bank_recon_learning_map whenever YYMM tabs changed (or full backfill)
  let learningRulesCount = 0;
  if (targetAllMonths || targetMonths.length > 0) {
    const learnRes = await refreshClientReconLearningMap(ctx, { invalidateCache: false });
    learningRulesCount = learnRes.learningRulesCount;
  }

  invalidateClientRelationalReconCache(ctx.clientName);
  if (!options.skipCashRecompute && (targetAllMonths || targetMonths.length > 0)) {
    await recomputeCashIfReconReferenced_(supabase, ctx, targetAllMonths ? null : targetMonths);
  }

  const summary = {
    clientName: ctx.clientName,
    periodsCount: targetAllMonths ? allMonthTabs.length : targetMonths.length,
    totalPeriodsCount: allMonthTabs.length,
    reconciledItemsCount: totalReconciled,
    unreconciledItemsCount: totalUnreconciled,
    learningRulesCount,
  };

  if (options.updateBackfillTimestamp) {
    const { data: cRow, error: cErr } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", ctx.clientId)
      .maybeSingle();
    if (!cErr && cRow) {
      const nextMeta = {
        ...(cRow.metadata || {}),
        relational_recon_state: {
          lastBackfilledAt: new Date().toISOString(),
          ...summary,
        },
      };
      const { error: metaUpdErr } = await supabase.from("clients").update({ metadata: nextMeta }).eq("id", ctx.clientId);
      if (metaUpdErr) {
        throw new Error(`Failed updating relational_recon_state for ${ctx.clientName}: ${metaUpdErr.message}`);
      }
    }
  }

  return summary;
}

/**
 * Recomputes and syncs `bank_recon_learning_map` from completed (`is_complete = true` / `CR2 = TRUE`)
 * historical periods without touching `bank_recon_periods` or `bank_recon_items`.
 */
export async function refreshClientReconLearningMap(ctxOrClientName, { invalidateCache = true } = {}) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) {
    throw new Error(`Client context not found for learning map refresh (${ctxOrClientName})`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const [allPeriodsDb, p6Schema] = await Promise.all([
    fetchAllSelectByClientId_(
      supabase,
      "bank_recon_periods",
      "month_key, is_complete, raw_cr2",
      ctx.clientId
    ),
    checkBankReconRulesAndSplitsSchemaStatus({ supabase }),
  ]);
  const completedMonthKeysDb = allPeriodsDb.filter(isReconPeriodComplete).map((p) => p.month_key);
  const useCtx = Boolean(p6Schema.learningExtendedColsReady);
  const latestWindow = [...new Set(completedMonthKeysDb.filter((t) => isHistoricalReconMonthTab(t)))]
    .sort((a, b) => String(b).localeCompare(String(a)))
    .slice(0, useCtx ? 12 : 6);

  const [latestReconciledItems, latestUnreconItems] =
    latestWindow.length > 0
      ? await Promise.all([
          fetchAllSelectByClientId_(
            supabase,
            "bank_recon_items",
            "month_key, item_type, row_index, account_name, category, out_amount, in_amount, txn_date, payee, particulars, reference, raw_row",
            ctx.clientId,
            { month_key: latestWindow, item_type: "reconciled" }
          ),
          useCtx
            ? fetchAllSelectByClientId_(
                supabase,
                "bank_recon_items",
                "month_key, item_type, row_index, account_name, category, vat_applies, out_amount, in_amount, txn_date, payee, particulars, raw_row",
                ctx.clientId,
                { month_key: latestWindow, item_type: "unreconciled" }
              )
            : Promise.resolve([]),
        ])
      : [[], []];

  const learningRows = computeReconLearningMapFromItems({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    periodMonthKeys: completedMonthKeysDb,
    completedMonthKeys: completedMonthKeysDb,
    reconciledItems: latestReconciledItems,
    unreconciledItems: latestUnreconItems,
    includeContextual: useCtx,
  });

  const learnConflict = useCtx
    ? "client_id,pattern_kind,direction,account_name,match_pattern"
    : "client_id,match_pattern";
  await upsertInChunks_(supabase, "bank_recon_learning_map", learningRows, learnConflict);

  const learnKeyOf_ = (r) =>
    useCtx
      ? `${r.pattern_kind || "token"}::${r.direction || "any"}::${r.account_name || ""}::${r.match_pattern}`
      : r.match_pattern;
  const keepPatterns = new Set(learningRows.map(learnKeyOf_));
  const existingLearn = await fetchAllSelectByClientId_(
    supabase,
    "bank_recon_learning_map",
    useCtx ? "id, pattern_kind, direction, account_name, match_pattern" : "id, match_pattern",
    ctx.clientId
  );
  const staleLearnIds = existingLearn
    .filter((r) => !keepPatterns.has(learnKeyOf_(r)))
    .map((r) => r.id);
  for (let i = 0; i < staleLearnIds.length; i += 200) {
    const { error: delErr } = await supabase
      .from("bank_recon_learning_map")
      .delete()
      .in("id", staleLearnIds.slice(i, i + 200));
    if (delErr) throw new Error(`bank_recon_learning_map delete failed: ${delErr.message}`);
  }

  if (invalidateCache) {
    invalidateClientRelationalReconCache(ctx.clientName);
  }

  return {
    clientName: ctx.clientName,
    completedMonthsUsed: latestWindow,
    learningRulesCount: learningRows.length,
  };
}

export async function reconcileClientReconFromGrids(
  ctxOrClientName,
  tabNames = null,
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const isFullAll = tabNames === null || tabNames === undefined || Boolean(options.forceFullUpsert);
  const targetTabs = isFullAll
    ? null
    : [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => isManagedReconTab(t)))];
  if (!isFullAll && targetTabs.length === 0) return null;

  const key = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const pendingEntry = _pendingReconReconcileByClient.get(key) || {
    allTabs: false,
    tabs: new Set(),
    opts: {},
  };
  if (isFullAll) {
    pendingEntry.allTabs = true;
  } else {
    for (const t of targetTabs) pendingEntry.tabs.add(t);
  }
  const prevOpts = pendingEntry.opts || {};
  const mergedRecordsOverride =
    prevOpts.recordsOverride || options?.recordsOverride
      ? { ...(prevOpts.recordsOverride || {}), ...(options?.recordsOverride || {}) }
      : undefined;
  pendingEntry.opts = {
    ...prevOpts,
    ...options,
    forceFullUpsert: Boolean(prevOpts.forceFullUpsert || options?.forceFullUpsert),
    updateBackfillTimestamp: Boolean(prevOpts.updateBackfillTimestamp || options?.updateBackfillTimestamp),
    ...(mergedRecordsOverride ? { recordsOverride: mergedRecordsOverride } : {}),
  };
  _pendingReconReconcileByClient.set(key, pendingEntry);

  if (_inFlightReconReconcileByClient.has(key)) {
    return _inFlightReconReconcileByClient.get(key);
  }

  const runner = (async () => {
    let lastSummary = null;
    while (_pendingReconReconcileByClient.has(key)) {
      const next = _pendingReconReconcileByClient.get(key);
      _pendingReconReconcileByClient.delete(key);
      lastSummary = await runSingleReconReconcilePass_(
        ctx,
        next.allTabs ? null : [...next.tabs],
        next.opts
      );
    }
    return lastSummary;
  })();

  _inFlightReconReconcileByClient.set(key, runner);
  try {
    return await runner;
  } finally {
    if (_inFlightReconReconcileByClient.get(key) === runner) {
      _inFlightReconReconcileByClient.delete(key);
    }
  }
}

export async function deleteClientReconPeriod(ctxOrClientName, monthKey) {
  const cleanMonth = str_(monthKey);
  if (!isReconMonthTab(cleanMonth)) return null;
  const schema = await checkPhase4ReconSchemaStatus();
  if (!schema.schemaReady) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;
  const { error: delErr } = await supabase
    .from("bank_recon_periods")
    .delete()
    .eq("client_id", ctx.clientId)
    .eq("month_key", cleanMonth);
  if (delErr) {
    throw new Error(`bank_recon_periods delete failed (${ctx.clientName}/${cleanMonth}): ${delErr.message}`);
  }
  invalidateClientRelationalReconCache(ctx.clientName);
  await recomputeCashIfReconReferenced_(supabase, ctx, [cleanMonth]);

  return reconcileClientReconFromGrids(ctx, null, { forceFullUpsert: true });
}

export async function backfillClientRecon(clientName) {
  const schema = await checkPhase4ReconSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0015 must be applied in Supabase SQL Editor before backfilling bank reconciliation.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      periodsCount: 0,
      reconciledItemsCount: 0,
      unreconciledItemsCount: 0,
      learningRulesCount: 0,
    };
  }
  return reconcileClientReconFromGrids(ctx, null, {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
  });
}

export async function backfillAllClientsRecon() {
  const schema = await checkPhase4ReconSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0015 must be applied in Supabase SQL Editor before backfilling bank reconciliation.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    try {
      const s = await backfillClientRecon(cl.client_name);
      results.push({ ...s, error: null });
    } catch (err) {
      results.push({ clientName: cl.client_name, error: err.message });
    }
  }
  const succeededCount = results.filter((r) => !r.error).length;
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    clientsProcessed: succeededCount,
    succeededCount,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    periodsCount: results.reduce((a, r) => a + (r.periodsCount || 0), 0),
    reconciledItemsCount: results.reduce((a, r) => a + (r.reconciledItemsCount || 0), 0),
    unreconciledItemsCount: results.reduce((a, r) => a + (r.unreconciledItemsCount || 0), 0),
    learningRulesCount: results.reduce((a, r) => a + (r.learningRulesCount || 0), 0),
    results,
  };
}

// ============================================================================
// 5. RELATIONAL RECON BUNDLE LOADER & RECONSTRUCTOR
// ============================================================================

export async function preloadClientRelationalReconBundle(
  ctxOrClientName,
  { targetMonthKeys = null, periodsAndItemsOnly = false, source: _source = "" } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const cleanTargets = Array.isArray(targetMonthKeys)
    ? [...new Set(targetMonthKeys.map((t) => String(t || "").trim()).filter((t) => /^\d{4}$/.test(t)))]
    : [];
  const isScoped = cleanTargets.length > 0;

  const baseCacheKey = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const cachedFull = !isScoped ? _reconBundleCache.get(baseCacheKey) : null;
  if (cachedFull && cachedFull.expiresAt > Date.now()) {
    return cachedFull.bundle;
  }
  if (!isScoped && periodsAndItemsOnly) {
    const cachedPi = _reconBundleCache.get(`${baseCacheKey}::pi`);
    if (cachedPi && cachedPi.expiresAt > Date.now()) {
      return cachedPi.bundle;
    }
  }

  const supabase = getSupabaseAdmin();

  const [connCfg, periods, items, learningRows] = await Promise.all([
    periodsAndItemsOnly
      ? Promise.resolve(null)
      : loadTenantConnectorConfig(ctx, { supabase, throwOnError: true }),
    isScoped
      ? fetchAllSelectByClientId_(supabase, "bank_recon_periods", "*", ctx.clientId, { month_key: cleanTargets })
      : fetchAllRowsByClientId_(supabase, "bank_recon_periods", ctx.clientId, "month_key"),
    isScoped
      ? fetchAllSelectByClientId_(supabase, "bank_recon_items", "*", ctx.clientId, { month_key: cleanTargets })
      : fetchAllRowsByClientId_(supabase, "bank_recon_items", ctx.clientId, "row_index"),
    periodsAndItemsOnly
      ? Promise.resolve([])
      : fetchAllRowsByClientId_(supabase, "bank_recon_learning_map", ctx.clientId, "match_pattern"),
  ]);
  const reconMeta = connCfg?.recon_meta && typeof connCfg.recon_meta === "object" ? connCfg.recon_meta : {};
  const cfgRes = periodsAndItemsOnly
    ? {
        data: {
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          template_meta: {},
          data_grid: [],
          tab_list: periods.map((p) => ({ tab_name: p?.month_key })).filter((t) => Boolean(t.tab_name)),
          key_info_grid: [],
          pl_adds_grid: [],
          updated_at: null,
        },
      }
    : {
        data: {
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          template_meta: reconMeta.template_meta || {},
          data_grid: Array.isArray(reconMeta.data_grid) ? reconMeta.data_grid : [],
          tab_list: Array.isArray(reconMeta.tab_list) ? reconMeta.tab_list : [],
          key_info_grid: Array.isArray(reconMeta.key_info_grid) ? reconMeta.key_info_grid : [],
          pl_adds_grid: Array.isArray(reconMeta.pl_adds_grid) ? reconMeta.pl_adds_grid : [],
          updated_at: connCfg?.updated_at || null,
        },
      };

  const [s4Status, p6Schema] = await Promise.all([
    periodsAndItemsOnly ? Promise.resolve(null) : checkStage4SchemaStatus({ supabase }),
    checkBankReconRulesAndSplitsSchemaStatus({ supabase }),
  ]);

  const [splitsBundle, reconRules] = await Promise.all([
    p6Schema.splitsTableReady
      ? listBankReconSplitsForClient(supabase, ctx.clientId, {
          monthKeys: isScoped ? cleanTargets : null,
        })
      : Promise.resolve({ rows: [], byItemId: new Map(), byMonth: new Map() }),
    !periodsAndItemsOnly && p6Schema.rulesTableReady
      ? listBankReconRules(supabase, ctx.clientId)
      : Promise.resolve([]),
  ]);

  const loadPaginatedBreakdowns = async () => {
    if (!s4Status?.reconNormalizedReady) return [];
    const out = [];
    for (let from = 0; ; from += 1000) {
      let q = supabase
        .from("pulse_bank_recon_breakdowns")
        .select("*")
        .eq("client_id", ctx.clientId);
      if (isScoped) q = q.in("month_key", cleanTargets);
      const { data, error } = await q
        .order("line_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`pulse_bank_recon_breakdowns query failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  };

  const [breakdownRows, plAdjustmentRows] =
    !periodsAndItemsOnly && s4Status?.reconNormalizedReady
      ? await Promise.all([
          loadPaginatedBreakdowns(),
          isScoped
            ? fetchAllSelectByClientId_(supabase, "pulse_pl_adjustments", "*", ctx.clientId, { month_key: cleanTargets })
            : fetchAllRowsByClientId_(supabase, "pulse_pl_adjustments", ctx.clientId, "line_order"),
        ])
      : [[], []];

  const breakdownsByMonth = new Map();
  for (const b of breakdownRows || []) {
    if (!b?.month_key) continue;
    if (!breakdownsByMonth.has(b.month_key)) {
      breakdownsByMonth.set(b.month_key, { revenue: [], contractors: [], directCosts: [] });
    }
    const bucket = breakdownsByMonth.get(b.month_key);
    const kindKey =
      b.breakdown_kind === "direct_costs"
        ? "directCosts"
        : b.breakdown_kind === "contractors"
          ? "contractors"
          : "revenue";
    bucket[kindKey].push({
      rowNum: b.source_row_num ?? (Number(b.line_order) || 0) + 1,
      cells: Array.isArray(b.cells_json) ? b.cells_json : [],
    });
  }

  const plAdjustmentsByMonth = new Map();
  for (const adj of plAdjustmentRows || []) {
    if (!adj?.month_key) continue;
    if (!plAdjustmentsByMonth.has(adj.month_key)) plAdjustmentsByMonth.set(adj.month_key, []);
    plAdjustmentsByMonth.get(adj.month_key).push(adj);
  }

  const periodByMonth = new Map();
  for (const p of periods) {
    const bdNormalized = breakdownsByMonth.get(p.month_key);
    if (bdNormalized) {
      const existingBd = p.breakdowns_json && typeof p.breakdowns_json === "object" ? p.breakdowns_json : {};
      const nextBd = { ...existingBd };
      if (s4Status?.reconNormalizedReady || !Array.isArray(nextBd.revenue) || bdNormalized.revenue.length > nextBd.revenue.length) {
        nextBd.revenue = bdNormalized.revenue;
      }
      if (s4Status?.reconNormalizedReady || !Array.isArray(nextBd.contractors) || bdNormalized.contractors.length > nextBd.contractors.length) {
        nextBd.contractors = bdNormalized.contractors;
      }
      if (s4Status?.reconNormalizedReady || !Array.isArray(nextBd.directCosts) || bdNormalized.directCosts.length > nextBd.directCosts.length) {
        nextBd.directCosts = bdNormalized.directCosts;
      }
      p.breakdowns_json = nextBd;
    }
    const adjList = plAdjustmentsByMonth.get(p.month_key);
    if (adjList && (s4Status?.reconNormalizedReady || !Array.isArray(p.pl_adds_json) || p.pl_adds_json.length === 0)) {
      p.pl_adds_json = adjList.map((a, idx) => ({
        rowNum: (Number(a.line_order) || idx) + 3,
        accountName: a.account_name || "",
        amount: a.raw_amount !== null && a.raw_amount !== undefined ? a.raw_amount : (a.amount ?? 0),
      }));
    }
    periodByMonth.set(p.month_key, p);
  }
  const itemsByMonth = new Map();
  for (const it of items) {
    const withSplits =
      isSplitReconCategory(it?.category) && splitsBundle.byItemId.has(it.id)
        ? { ...it, splits: splitsBundle.byItemId.get(it.id) }
        : it;
    if (!itemsByMonth.has(withSplits.month_key)) itemsByMonth.set(withSplits.month_key, []);
    itemsByMonth.get(withSplits.month_key).push(withSplits);
  }

  const bundle = {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    source: "db",
    config: cfgRes.data || {},
    periods,
    periodByMonth,
    itemsByMonth,
    breakdownsByMonth,
    plAdjustmentsByMonth,
    plAdjustments: plAdjustmentRows || [],
    learningRows,
    splitsByItemId: splitsBundle.byItemId,
    splitsByMonth: splitsBundle.byMonth,
    rules: reconRules,
    rulesSchemaReady: p6Schema.schemaReady,
    reconstructedTabCache: new Map(),
  };

  if (!isScoped) {
    _reconBundleCache.set(periodsAndItemsOnly ? `${baseCacheKey}::pi` : baseCacheKey, {
      bundle,
      expiresAt: Date.now() + RECON_BUNDLE_TTL_MS,
    });
  }
  return bundle;
}

import {
  reconstructBridgeReconTabFromBundle as reconstructRelationalReconTabFromBundle,
} from "./sheetBridge/sheetBridgeTabReconstructor.js";
export { reconstructRelationalReconTabFromBundle };

export function getAvailableReconTabsFromBundle(bundle) {
  if (!bundle) return [];
  const cfgTabs = Array.isArray(bundle.config?.tab_list) ? bundle.config.tab_list : [];
  const periods = Array.isArray(bundle.periods) ? bundle.periods : [];
  const seen = new Set();
  const out = [];
  for (const entry of cfgTabs) {
    const name = str_(typeof entry === "string" ? entry : entry?.tab_name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  for (const p of periods) {
    const name = str_(p?.month_key);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function sliceReconTabValues(
  tabRec,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, formatted = true } = {}
) {
  const srcGrid = tabRec?.values_grid || [];
  const notesGrid = tabRec?.notes_grid || {};
  const maxR = endRow0 !== null && endRow0 !== undefined ? Math.min(endRow0, srcGrid.length - 1) : srcGrid.length - 1;
  const out = [];

  for (let r = startRow0; r <= maxR; r++) {
    const srcRow = Array.isArray(srcGrid[r]) ? srcGrid[r] : [];
    const maxC = endCol0 !== null && endCol0 !== undefined ? endCol0 : Math.max(srcRow.length - 1, 0);
    const rowOut = [];
    for (let c = startCol0; c <= maxC; c++) {
      const val = c < srcRow.length ? srcRow[c] : undefined;
      if (val === undefined || val === null) {
        rowOut.push("");
      } else if (!formatted) {
        rowOut.push(val);
      } else if (typeof val === "boolean") {
        rowOut.push(val ? "TRUE" : "FALSE");
      } else {
        const disp = formatCellForDisplay("recon", tabName, r, c, val, srcGrid, notesGrid);
        rowOut.push(disp !== "" ? disp : val === "" ? "" : String(val));
      }
    }
    let lastNonEmpty = rowOut.length - 1;
    while (lastNonEmpty >= 0 && (rowOut[lastNonEmpty] === "" || rowOut[lastNonEmpty] === null || rowOut[lastNonEmpty] === undefined)) {
      lastNonEmpty--;
    }
    out.push(lastNonEmpty >= 0 ? rowOut.slice(0, lastNonEmpty + 1) : []);
  }

  // Match Google Sheets API trailing empty row trimming at bottom of range
  let lastNonEmptyRow = out.length - 1;
  while (lastNonEmptyRow >= 0 && out[lastNonEmptyRow].length === 0) {
    lastNonEmptyRow--;
  }
  return lastNonEmptyRow >= 0 ? out.slice(0, lastNonEmptyRow + 1) : [];
}

// ============================================================================
// 6. MODE TOGGLES
// ============================================================================

export async function setClientReconMode(clientName, mode) {
  const cleanMode = str_(mode).toLowerCase();
  if (cleanMode !== "grid" && cleanMode !== "relational") {
    throw new Error("Invalid reconMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase4ReconSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0015 must be applied in Supabase SQL Editor first.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);
  if (cleanMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' recon_mode.`
    );
  }

  const nextMeta = { ...(cl.metadata || {}), recon_mode: cleanMode };
  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, metadata")
    .single();
  if (uErr) throw new Error(`Failed updating recon_mode: ${uErr.message}`);
  invalidateMasterEngineCache(clientName, "recon", null, { invalidateSheetContext: true });
  invalidateClientRelationalReconCache(clientName);
  return { ...upd, recon_mode: cleanMode, recon_read_mode: "relational" };
}

export async function setClientReconReadMode(clientName, mode) {
  const cleanMode = str_(mode).toLowerCase();
  if (cleanMode !== "grid" && cleanMode !== "relational") {
    throw new Error("Invalid reconReadMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase4ReconSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0015 must be applied in Supabase SQL Editor first.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);
  if (cleanMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' recon_read_mode.`
    );
  }

  const nextMeta = { ...(cl.metadata || {}), recon_read_mode: cleanMode };
  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, metadata")
    .single();
  if (uErr) throw new Error(`Failed updating recon_read_mode: ${uErr.message}`);
  invalidateMasterEngineCache(clientName, "recon", null, { invalidateSheetContext: true });
  invalidateClientRelationalReconCache(clientName);
  return { ...upd, recon_mode: "relational", recon_read_mode: cleanMode };
}

// ============================================================================
// 7. 100% CELL-FOR-CELL & LEARNING-MAP PARITY VERIFIERS
// ============================================================================

function normCell_(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return String(v);
    return Math.round(v * 1000000) / 1000000;
  }
  if (typeof v === "boolean") return v;
  return String(v);
}

function diff2DGrids_(tabName, gridA, gridB, maxSamples = 8) {
  const a = compactGrid2D(gridA || []);
  const b = compactGrid2D(gridB || []);
  const maxR = Math.max(a.length, b.length);
  const diffs = [];
  let mismatchCount = 0;

  for (let r = 0; r < maxR; r++) {
    const rowA = a[r] || [];
    const rowB = b[r] || [];
    const maxC = Math.max(rowA.length, rowB.length);
    for (let c = 0; c < maxC; c++) {
      const va = normCell_(rowA[c]);
      const vb = normCell_(rowB[c]);
      let same = va === vb;
      if (!same && typeof va === "number" && typeof vb === "number") {
        same = Math.abs(va - vb) <= 0.005;
      }
      if (!same) {
        mismatchCount++;
        if (diffs.length < maxSamples) {
          diffs.push({
            tab: tabName,
            tabName,
            row: r + 1,
            col: c + 1,
            cellKey: `R${r + 1}C${c + 1}`,
            grid: va,
            relational: vb,
            expected: va,
            actual: vb,
          });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

function compareLearningMaps_(expectedMap, actualMap, maxSamples = 6) {
  const diffs = [];
  let mismatchCount = 0;
  const allKeys = new Set([...expectedMap.keys(), ...actualMap.keys()]);
  for (const k of allKeys) {
    const a = expectedMap.get(k);
    const b = actualMap.get(k);
    const sameCat = (a?.category || "") === (b?.category || "");
    const sameProb =
      a && b
        ? Math.abs((Number(a.probability) || 0) - (Number(b.probability) || 0)) <= 0.001
        : false;
    if (!a || !b || !sameCat || !sameProb) {
      mismatchCount++;
      if (diffs.length < maxSamples) {
        diffs.push({
          tab: "LearningMap",
          tabName: "LearningMap",
          cellKey: k,
          grid: a ? `${a.category} (${Number(a.probability).toFixed(4)})` : "missing",
          relational: b ? `${b.category} (${Number(b.probability).toFixed(4)})` : "missing",
          expected: a ? `${a.category} (${Number(a.probability).toFixed(4)})` : "missing",
          actual: b ? `${b.category} (${Number(b.probability).toFixed(4)})` : "missing",
        });
      }
    }
  }
  return { mismatchCount, diffs };
}

export async function verifyRelationalReconParity({
  clientName = null,
  source = "auto",
  onlyReconEnabled = false,
  onlyActive = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase4ReconSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = { clientId: cl.id, clientName: cl.client_name };
      const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      let totalMismatchCount = 0;
      const sampleMismatches = [];

      // Zero-grid Phase 6E: self-consistency check across relational recon periods + learning map
      const periodKeys = (bundle?.periods || []).map((p) => p.month_key).filter(Boolean);
      for (const mKey of periodKeys) {
        const reconRec = reconstructRelationalReconTabFromBundle(bundle, mKey);
        if (!reconRec || !Array.isArray(reconRec.values_grid)) {
          totalMismatchCount++;
          if (sampleMismatches.length < 10) {
            sampleMismatches.push({ tab: mKey, tabName: mKey, cellKey: "grid", expected: "Array", actual: "null" });
          }
        }
      }
      const allBundleItems = [...(bundle?.itemsByMonth?.values() || [])].flat();
      const reconciledFromBundle = allBundleItems.filter((i) => i.item_type === "reconciled");
      const unreconciledFromBundle = allBundleItems.filter((i) => i.item_type === "unreconciled");
      const hasCtxDbRows = (bundle?.learningRows || []).some(
        (r) => r?.pattern_kind && r.pattern_kind !== "token"
      );
      const expectedLearningRows = computeReconLearningMapFromItems({
        clientId: cl.id,
        clientName: cl.client_name,
        periodMonthKeys: periodKeys,
        completedMonthKeys: (bundle?.periods || []).filter(isReconPeriodComplete).map((p) => p.month_key),
        reconciledItems: reconciledFromBundle,
        unreconciledItems: unreconciledFromBundle,
        includeContextual: hasCtxDbRows,
      });
      const learnKey_ = (r) =>
        hasCtxDbRows
          ? `${r.pattern_kind || "token"}::${r.direction || "any"}::${r.account_name || ""}::${r.match_pattern}`
          : r.match_pattern;
      const expectedMap = new Map(
        expectedLearningRows.map((r) => [learnKey_(r), { category: r.category, probability: r.probability }])
      );
      const actualMap = new Map(
        (bundle?.learningRows || []).map((r) => [
          learnKey_(r),
          { category: r.category, probability: Number(r.probability) || 1 },
        ])
      );
      const learnCmp = compareLearningMaps_(expectedMap, actualMap, 4);
      totalMismatchCount += learnCmp.mismatchCount;
      if (sampleMismatches.length < 10) sampleMismatches.push(...learnCmp.diffs);

      const allItems = [...(bundle?.itemsByMonth?.values() || [])].flat();
      return {
        clientName: cl.client_name,
        source: bundle?.source || "unknown",
        reconMode: "relational",
        periodsCount: bundle?.periods?.length || 0,
        reconciledItemsCount: allItems.filter((i) => i.item_type === "reconciled").length,
        unreconciledItemsCount: allItems.filter((i) => i.item_type === "unreconciled").length,
        learningRulesCount: (bundle?.learningRows || []).length,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        totalMismatchCount: 0,
        matched: false,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function verifyRelationalReconReadParity({
  clientName = null,
  source = "auto",
  onlyReadEnabled = false,
  onlyActive = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase4ReconSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = { clientId: cl.id, clientName: cl.client_name };
      const relBundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      let mismatchCount = 0;
      const sampleMismatches = [];

      const relMonthTabs = (relBundle?.periods || []).map((p) => p.month_key).sort();
      const actualLearning = await loadRelationalLearningMap(ctx, {
        source: "db",
      });

      for (const mKey of relMonthTabs) {
        const reconRec = reconstructRelationalReconTabFromBundle(relBundle, mKey);
        if (!reconRec || !Array.isArray(reconRec.values_grid)) {
          mismatchCount++;
          if (sampleMismatches.length < 10) {
            sampleMismatches.push({ tab: mKey, tabName: mKey, cellKey: "grid", expected: "Array", actual: "null" });
          }
        }
      }
      const allBundleItemsRead = [...(relBundle?.itemsByMonth?.values() || [])].flat();
      const reconciledFromBundle = allBundleItemsRead.filter((i) => i.item_type === "reconciled");
      const expectedLearningRows = computeReconLearningMapFromItems({
        clientId: cl.id,
        clientName: cl.client_name,
        periodMonthKeys: relMonthTabs,
        completedMonthKeys: (relBundle?.periods || []).filter(isReconPeriodComplete).map((p) => p.month_key),
        reconciledItems: reconciledFromBundle,
      });
      const expectedMap = new Map(
        expectedLearningRows.map((r) => [r.match_pattern, { category: r.category, probability: r.probability }])
      );
      const actualTokenOnly = new Map();
      for (const [k, v] of actualLearning.entries()) {
        if (String(k).startsWith("__ctx__::")) continue;
        actualTokenOnly.set(k, v);
      }
      const learnCmp = compareLearningMaps_(expectedMap, actualTokenOnly, 4);
      mismatchCount += learnCmp.mismatchCount;
      if (sampleMismatches.length < 10) sampleMismatches.push(...learnCmp.diffs);

      return {
        clientName: cl.client_name,
        source: relBundle?.source || "unknown",
        reconMode: "relational",
        reconReadMode: "relational",
        tabsChecked: relMonthTabs.length,
        periodsCount: relMonthTabs.length,
        learningRulesCount: actualLearning.size,
        matched: mismatchCount === 0,
        mismatchCount,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

// ============================================================================
// 5. STAGE 9B-2b: DIRECT RELATIONAL SQL RECON WRITERS (ZERO-SHEETS)
// ============================================================================

const PROTOTYPE_KEYS_RECON = new Set(["__proto__", "constructor", "prototype"]);
const RECON_NEW_GREEN_RGB = { red: 0.862745, green: 0.988235, blue: 0.905882 };
const _directReconWriteQueueByClient = new Map();

/**
 * Returns true when a tenant's Recon workbook runs purely against relational SQL
 * tables (no `master_sheet_grids` mirroring or live Google Recon Sheet writes needed).
 */
export function canUseDirectRelationalReconWrites_(ctx) {
  return Boolean(
    ctx?.clientId &&
      ctx.masterMode === "supabase" &&
      ctx.reconMode === "relational" &&
      ctx.reconReadMode === "relational" &&
      (ctx.syncOrchestratorMode === "native" ||
        ctx.phase9CalcMode === "pure_relational" ||
        ctx.gridStorageRetired)
  );
}

function runSerializedDirectReconWrite_(clientId, fn) {
  const key = String(clientId || "__default__");
  const prev = _directReconWriteQueueByClient.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next
    .then(
      () => {},
      () => {}
    )
    .finally(() => {
      if (_directReconWriteQueueByClient.get(key) === cleanup) {
        _directReconWriteQueueByClient.delete(key);
      }
    });
  _directReconWriteQueueByClient.set(key, cleanup);
  return next;
}

async function resolveDirectReconContext_({ reconSheetId = undefined, clientName = "" } = {}) {
  if (!isSupabaseConfigured()) return null;
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  if (cleanId === "__INVALID_WS_TOKEN__") {
    throw new Error("Invalid workspace token");
  }
  if (!cleanId && !clientName) return null;
  const ctx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanId || undefined,
    clientName: clientName || undefined,
  });
  return canUseDirectRelationalReconWrites_(ctx) ? ctx : null;
}

async function refreshReconPlAddsAndNativeMasterPl_(
  supabase,
  ctx,
  updatedPeriodRow,
  { prependTabMeta = null, deferNativeCompRefresh = true } = {}
) {
  const [periodMetaRows, cfg] = await Promise.all([
    fetchAllSelectByClientId_(
      supabase,
      "bank_recon_periods",
      "month_key, pl_adds_json, col_count",
      ctx.clientId
    ),
    loadTenantReconMeta(ctx, { supabase }).catch(() => ({})),
  ]);

  const periodsByMonth = new Map();
  for (const p of periodMetaRows || []) {
    if (p?.month_key) periodsByMonth.set(p.month_key, p);
  }
  if (updatedPeriodRow?.month_key) {
    periodsByMonth.set(updatedPeriodRow.month_key, {
      month_key: updatedPeriodRow.month_key,
      pl_adds_json: updatedPeriodRow.pl_adds_json || [],
      col_count: updatedPeriodRow.col_count || 0,
    });
  }

  const rawPlAddsGrid = Array.isArray(cfg?.pl_adds_grid) ? cfg.pl_adds_grid : [];
  const dataGrid = Array.isArray(cfg?.data_grid) ? cfg.data_grid : [];
  const rebuiltPlAddsGrid = rebuildReconPlAddsGridFromPeriods({
    plAddsGrid: rawPlAddsGrid,
    dataGrid,
    periods: [...periodsByMonth.values()],
  });

  const prevTabList = Array.isArray(cfg?.tab_list) ? cfg.tab_list : [];
  const nextTabList = prependTabMeta?.tab_name
    ? [
        prependTabMeta,
        ...prevTabList.filter((t) => t?.tab_name !== prependTabMeta.tab_name),
      ]
    : prevTabList;

  await patchTenantReconMeta(
    ctx,
    {
      pl_adds_grid: rebuiltPlAddsGrid,
      data_grid: dataGrid,
      tab_list: nextTabList,
    },
    { supabase, clientName: ctx.clientName }
  );

  if ((ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational") && (rebuiltPlAddsGrid.length > 0 || rawPlAddsGrid.length > 0)) {
    try {
      const {
        syncMasterContextGridsToConfig,
        invalidateClientNativeMasterCompCache,
        computeAndPersistNativeMasterComparisons,
      } = await import("./nativeMasterComparisonService.js");
      await syncMasterContextGridsToConfig(ctx, { PLAdds: rebuiltPlAddsGrid });
      invalidateClientNativeMasterCompCache(ctx.clientName);
      if (deferNativeCompRefresh && typeof waitUntil === "function") {
        const compPromise = computeAndPersistNativeMasterComparisons(ctx, {
          source: "db",
          domains: ["pl"],
        }).catch((compErr) => {
          console.warn(
            `[relationalReconService] Deferred comparison refresh warning (${ctx.clientName}):`,
            compErr?.message
          );
        });
        try {
          waitUntil(compPromise);
        } catch {
          await compPromise;
        }
      } else {
        await computeAndPersistNativeMasterComparisons(ctx, { source: "db", domains: ["pl"] });
      }
    } catch (compErr) {
      console.warn(
        `[relationalReconService] Native comparison refresh warning (${ctx.clientName}):`,
        compErr?.message
      );
    }
  }
}

function plAddsSignature_(entries = []) {
  return (Array.isArray(entries) ? entries : [])
    .map((e) => ({
      name: String(e?.accountName ?? e?.account_name ?? "").trim(),
      amt: Math.round(num_(e?.amount) * 100) / 100,
    }))
    .filter((e) => Math.abs(e.amt) >= 0.005 || e.name.startsWith("#"))
    .filter((e) => Math.abs(e.amt) >= 0.005)
    .map((e) => `${e.name.toLowerCase()}:${e.amt.toFixed(2)}`)
    .sort()
    .join("|");
}

async function syncPlAdjustmentsOnly_({
  supabase,
  clientId,
  targetMonths = [],
  plAdjByMonth = new Map(),
}) {
  if (!supabase || !clientId || !Array.isArray(targetMonths) || targetMonths.length === 0) return;

  const plAdjToUpsert = [];
  const keepPlAdjKeys = new Set();
  for (const mKey of targetMonths) {
    for (const adj of plAdjByMonth.get(mKey) || []) {
      plAdjToUpsert.push(adj);
      keepPlAdjKeys.add(`${adj.month_key}::${adj.line_order}`);
    }
  }

  if (plAdjToUpsert.length > 0) {
    await upsertInChunks_(
      supabase,
      "pulse_pl_adjustments",
      plAdjToUpsert,
      "client_id,month_key,line_order"
    );
  }
  const existingAdj = await fetchAllSelectByClientId_(
    supabase,
    "pulse_pl_adjustments",
    "id, month_key, line_order",
    clientId,
    { month_key: targetMonths }
  );
  const staleAdjIds = existingAdj
    .filter((r) => !keepPlAdjKeys.has(`${r.month_key}::${r.line_order}`))
    .map((r) => r.id);
  for (let i = 0; i < staleAdjIds.length; i += 200) {
    const { error: delAdjErr } = await supabase
      .from("pulse_pl_adjustments")
      .delete()
      .in("id", staleAdjIds.slice(i, i + 200));
    if (delAdjErr) throw new Error(`pulse_pl_adjustments delete failed: ${delAdjErr.message}`);
  }
}

async function syncNormalizedBreakdownsAndPlAdjustments_({
  supabase,
  clientId,
  targetMonths = [],
  periodIdByMonth = new Map(),
  bdByMonth = new Map(),
  plAdjByMonth = new Map(),
}) {
  if (!supabase || !clientId || !Array.isArray(targetMonths) || targetMonths.length === 0) return;

  const bdToUpsert = [];
  const keepBdKeys = new Set();

  for (const mKey of targetMonths) {
    const pid = periodIdByMonth.get(mKey) || null;
    for (const bd of bdByMonth.get(mKey) || []) {
      bdToUpsert.push({ ...bd, period_id: pid });
      keepBdKeys.add(`${bd.month_key}::${bd.breakdown_kind}::${bd.line_order}`);
    }
  }

  if (bdToUpsert.length > 0) {
    await upsertInChunks_(
      supabase,
      "pulse_bank_recon_breakdowns",
      bdToUpsert,
      "client_id,month_key,breakdown_kind,line_order"
    );
  }
  const existingBd = [];
  for (let from = 0; ; from += 1000) {
    const { data: bdPage, error: bdReadErr } = await supabase
      .from("pulse_bank_recon_breakdowns")
      .select("id, month_key, breakdown_kind, line_order")
      .eq("client_id", clientId)
      .in("month_key", targetMonths)
      .order("line_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (bdReadErr) throw new Error(`pulse_bank_recon_breakdowns query failed: ${bdReadErr.message}`);
    if (!Array.isArray(bdPage) || bdPage.length === 0) break;
    existingBd.push(...bdPage);
    if (bdPage.length < 1000) break;
  }
  const staleBdIds = existingBd
    .filter((r) => !keepBdKeys.has(`${r.month_key}::${r.breakdown_kind}::${r.line_order}`))
    .map((r) => r.id);
  for (let i = 0; i < staleBdIds.length; i += 200) {
    const { error: delBdErr } = await supabase
      .from("pulse_bank_recon_breakdowns")
      .delete()
      .in("id", staleBdIds.slice(i, i + 200));
    if (delBdErr) throw new Error(`pulse_bank_recon_breakdowns delete failed: ${delBdErr.message}`);
  }

  await syncPlAdjustmentsOnly_({
    supabase,
    clientId,
    targetMonths,
    plAdjByMonth,
  });
}

async function mutateReconPeriodGridDirect_(ctx, monthKey, mutateFn, options = {}) {
  const cleanTab = String(monthKey || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");

  return runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const [periodRes, existingItems] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab)
        .maybeSingle(),
      fetchAllSelectByClientId_(supabase, "bank_recon_items", "*", ctx.clientId, {
        month_key: cleanTab,
      }),
    ]);
    if (periodRes?.error) {
      throw new Error(`bank_recon_periods read failed: ${periodRes.error.message}`);
    }
    const period = periodRes?.data;
    if (!period) {
      throw new Error(`Reconciliation period '${cleanTab}' not found`);
    }

    let grid = projectReconPeriodToGrid(period, existingItems);
    const notesGrid =
      period.notes_grid && typeof period.notes_grid === "object"
        ? structuredClone(period.notes_grid)
        : {};

    const mutatedGrid = await mutateFn(grid, notesGrid, period, existingItems);
    if (Array.isArray(mutatedGrid)) grid = mutatedGrid;

    if (options.recomputeFormulas !== false) {
      recomputeReconTabFormulasSync_(grid);
    }

    const parsed = parseReconPeriodTab({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      monthKey: cleanTab,
      grid,
      notesGrid,
    });
    const nowIso = new Date().toISOString();

    const { data: upsertedPeriod, error: pErr } = await supabase
      .from("bank_recon_periods")
      .upsert({ ...parsed.periodRow, updated_at: nowIso }, { onConflict: "client_id,month_key" })
      .select("id")
      .single();
    if (pErr) {
      throw new Error(`bank_recon_periods upsert failed: ${pErr.message}`);
    }
    const periodId = upsertedPeriod?.id || period.id;

    if (Array.isArray(options.syncItemTypes) && options.syncItemTypes.length > 0) {
      const targetTypeSet = new Set(options.syncItemTypes);
      const onlyRowIdx =
        typeof options.syncOnlyRowIndex === "function"
          ? options.syncOnlyRowIndex()
          : options.syncOnlyRowIndex;
      const hasOnlyRowIdx = Number.isInteger(onlyRowIdx) && onlyRowIdx >= 1;
      const itemsToUpsert = parsed.items
        .filter((it) => targetTypeSet.has(it.item_type) && (!hasOnlyRowIdx || it.row_index === onlyRowIdx))
        .map((it) => ({
          ...it,
          period_id: periodId,
          updated_at: nowIso,
        }));
      await upsertInChunks_(
        supabase,
        "bank_recon_items",
        itemsToUpsert,
        "client_id,month_key,item_type,row_index"
      );

      if (!hasOnlyRowIdx) {
        const keepKeys = new Set(itemsToUpsert.map((it) => `${it.item_type}::${it.row_index}`));
        const staleIds = existingItems
          .filter((r) => targetTypeSet.has(r.item_type) && !keepKeys.has(`${r.item_type}::${r.row_index}`))
          .map((r) => r.id);
        for (let i = 0; i < staleIds.length; i += 200) {
          const { error: delErr } = await supabase
            .from("bank_recon_items")
            .delete()
            .in("id", staleIds.slice(i, i + 200));
          if (delErr) {
            throw new Error(`bank_recon_items delete failed: ${delErr.message}`);
          }
        }
      }
    }

    const prevPlLen = Array.isArray(period?.pl_adds_json) ? period.pl_adds_json.length : 0;
    const nextPlLen = Array.isArray(parsed.periodRow?.pl_adds_json) ? parsed.periodRow.pl_adds_json.length : 0;
    const plAddsChanged =
      prevPlLen !== nextPlLen ||
      plAddsSignature_(period?.pl_adds_json) !== plAddsSignature_(parsed.periodRow?.pl_adds_json);
    const shouldRefreshPlAdds = Boolean(options.refreshPlAdds || plAddsChanged);

    if (shouldRefreshPlAdds) {
      const s4Status = await checkStage4SchemaStatus({ supabase });
      if (s4Status?.reconNormalizedReady) {
        await syncNormalizedBreakdownsAndPlAdjustments_({
          supabase,
          clientId: ctx.clientId,
          targetMonths: [cleanTab],
          periodIdByMonth: new Map([[cleanTab, periodId]]),
          bdByMonth: new Map([[cleanTab, parsed.breakdownRows || []]]),
          plAdjByMonth: new Map([[cleanTab, parsed.plAdjustmentRows || []]]),
        });
      }
      await refreshReconPlAddsAndNativeMasterPl_(supabase, ctx, parsed.periodRow);
    }

    if (
      options.refreshLearningMap === "always" ||
      (options.refreshLearningMap === "if_complete" && isReconPeriodComplete(parsed.periodRow))
    ) {
      await refreshClientReconLearningMap(ctx, { invalidateCache: false });
    }

    invalidateClientRelationalReconCache(ctx.clientName);
    const affectedTabs = shouldRefreshPlAdds ? [cleanTab, "PLAdds"] : [cleanTab];
    invalidateMasterEngineCache(ctx.clientName, "recon", affectedTabs);
    await Promise.all(
      affectedTabs.map((t) => bumpCrossInstanceTabRevision_(ctx.clientName, "recon", t).catch(() => null))
    );
    await invalidatePmaClientCache(
      ctx.clientSheetId,
      ctx.masterSheetId,
      options.pmaCacheScopes || ["cash", "views"]
    ).catch(() => {});

    if (!options.skipCashRecompute) {
      await recomputeCashIfReconReferenced_(supabase, ctx, [cleanTab]);
    }

    return { periodRow: parsed.periodRow, items: parsed.items, ctx };
  });
}

async function recomputeCashIfReconReferenced_(supabase, ctx, cleanTabs = null) {
  if (!supabase || !ctx?.clientId) return;
  try {
    // bounded-select-ok: existence probe ending in .limit(1)
    let q = supabase
      .from("pulse_cash_adjustments")
      .select("id, formula, semantic_formula")
      .eq("client_id", ctx.clientId);
    const tabs = Array.isArray(cleanTabs) ? cleanTabs.filter((t) => /^\d{4}$/.test(String(t || ""))) : [];
    if (tabs.length === 1) {
      const t = tabs[0];
      q = q.or(`formula.ilike.%IMPORTRANGE%${t}%,semantic_formula.ilike.%recon.${t}.cell:%`);
    } else if (tabs.length > 1 && tabs.length <= 12) {
      const clauses = [];
      for (const t of tabs) {
        clauses.push(`formula.ilike.%IMPORTRANGE%${t}%`, `semantic_formula.ilike.%recon.${t}.cell:%`);
      }
      q = q.or(clauses.join(","));
    } else {
      q = q.or("formula.ilike.%IMPORTRANGE%,semantic_formula.ilike.%recon.%");
    }
    const { data: cashAdjRefs, error: refErr } = await q.limit(1);
    if (!refErr && Array.isArray(cashAdjRefs) && cashAdjRefs.length > 0) {
      const fullCtx =
        ctx.phase9CalcMode || ctx.sheetBridgeMode
          ? ctx
          : (await resolveSupabaseSheetContext({
              spreadsheetId: ctx.clientSheetId || ctx.reconSheetId,
              clientName: ctx.clientName,
            }).catch(() => null)) || ctx;
      if (fullCtx?.clientId) {
        await commitDirectRelationalProjectionToEngine_(fullCtx, ["Cash"], {
          skipPrimaryRelationalInputsSync: true,
          deferComparisonRecompute: true,
        });
      }
    }
  } catch (cashErr) {
    console.warn(`[relationalReconService] Cash recompute hook warning (${ctx.clientName}):`, cashErr?.message || cashErr);
  }
}

function parseNumericLocal_(val) {
  if (typeof val === "number") return val;
  if (!val) return 0;
  const num = parseFloat(String(val).replace(/[£,\s]/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

/**
 * Phase 12 Stage 6: Direct entity recomputation of `bank_recon_periods` summary
 * (`actuals_summary`, `pl_adds_json`, `plAdjustmentRows`, `period_frame` cells for
 * `U3:X17`, `CZ3:DA*`, `CR1`/`CR2`, `DA1`) and `cp_flag_value` on unreconciled items
 * without reconstructing/re-parsing a full 105-column 2D sheet grid.
 */
export function recomputeReconPeriodSummaryFromItems_({
  period = undefined,
  items = [],
  accountingPlatformOverride = null,
  completionOverride = undefined,
} = {}) {
  const cleanMonthKey = str_(period?.month_key);
  const isoMonth =
    str_(period?.iso_month) ||
    (/^\d{4}$/.test(cleanMonthKey) ? `20${cleanMonthKey.slice(0, 2)}-${cleanMonthKey.slice(2, 4)}` : "");
  const frame =
    period?.period_frame && typeof period.period_frame === "object"
      ? structuredClone(period.period_frame)
      : { hasDa1: false, headerRows: [[], []], sparseCells: [] };
  const headerRows = Array.isArray(frame.headerRows)
    ? frame.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
    : [[], []];
  while (headerRows.length < 2) headerRows.push([]);
  const sparseMap = new Map();
  for (const entry of Array.isArray(frame.sparseCells) ? frame.sparseCells : []) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    sparseMap.set(`${entry[0]}:${entry[1]}`, [entry[0], entry[1], entry[2]]);
  }
  const setSparse_ = (r0, c0, val) => {
    if (r0 < 2) {
      while (headerRows[r0].length <= c0) headerRows[r0].push("");
      headerRows[r0][c0] = val;
    } else if (val === "" || val === null || val === undefined) {
      sparseMap.delete(`${r0}:${c0}`);
    } else {
      sparseMap.set(`${r0}:${c0}`, [r0, c0, val]);
    }
  };
  const getSparse_ = (r0, c0) => {
    if (r0 < 2) return headerRows[r0]?.[c0] ?? "";
    const entry = sparseMap.get(`${r0}:${c0}`);
    return entry ? entry[2] : "";
  };

  let rawDa1 = str_(period?.raw_da1 || period?.platform_tag || headerRows[0]?.[104] || "");
  let hasDa1 = Boolean(rawDa1 || frame.hasDa1);
  if (accountingPlatformOverride !== null && accountingPlatformOverride !== undefined) {
    rawDa1 = String(accountingPlatformOverride).toLowerCase().includes("quick") ? "Quickbooks" : "Xero";
    hasDa1 = true;
    setSparse_(0, 104, rawDa1);
  }
  const accountingPlatform = rawDa1.toLowerCase().includes("quick") ? "Quickbooks" : "Xero";
  const isQb = accountingPlatform.toLowerCase().includes("quick");
  const mult = isQb ? -1 : 1;

  let isComplete = Boolean(period?.is_complete);
  let rawCr2Val =
    period?.raw_cr2 && Object.prototype.hasOwnProperty.call(period.raw_cr2, "value")
      ? period.raw_cr2.value
      : (period?.completion_value ?? headerRows[1]?.[95] ?? null);
  if (completionOverride !== undefined) {
    isComplete = Boolean(completionOverride);
    rawCr2Val = isComplete;
    setSparse_(0, 95, "Month ready:");
    setSparse_(1, 95, isComplete);
  }

  // 1. Reconciled totals -> actuals_summary + U3:X17 sparse cells (split-aware)
  const categoryTotals = new Map();
  for (const it of items || []) {
    if (it?.item_type !== "reconciled") continue;
    const raw = Array.isArray(it.raw_row) ? it.raw_row : [];
    const catRaw = String(pickTypedOverRawValue({ typedVal: it.category, rawVal: raw[16] }) || "").trim();
    const splitLegs =
      isSplitReconCategory(catRaw) && Array.isArray(it.splits) && it.splits.length > 0 ? it.splits : null;
    if (splitLegs) {
      for (const leg of splitLegs) {
        const legCat = String(leg?.cash_category || "").trim().toLowerCase();
        if (!legCat) continue;
        const gross = Number(leg?.gross_amount) || 0;
        const cur = categoryTotals.get(legCat) || { out: 0, in: 0 };
        if (gross < 0) cur.out += Math.abs(gross);
        else if (gross > 0) cur.in += gross;
        categoryTotals.set(legCat, cur);
      }
      continue;
    }
    const cat = catRaw.toLowerCase();
    if (!cat) continue;
    const outVal = it.out_amount !== undefined && it.out_amount !== null
      ? Number(it.out_amount) || 0
      : parseFloat(String(raw[8] || "0").replace(/[£,\s]/g, "")) || 0;
    const inVal = it.in_amount !== undefined && it.in_amount !== null
      ? Number(it.in_amount) || 0
      : parseFloat(String(raw[9] || "0").replace(/[£,\s]/g, "")) || 0;
    const cur = categoryTotals.get(cat) || { out: 0, in: 0 };
    cur.out += outVal;
    cur.in += inVal;
    categoryTotals.set(cat, cur);
  }

  const prevActuals = period?.actuals_summary && typeof period.actuals_summary === "object" ? period.actuals_summary : {};
  const nextActuals = {};
  let totalOut = 0;
  let totalIn = 0;
  let totalNet = 0;
  for (let r0 = 2; r0 <= 15; r0++) {
    const catName = str_(getSparse_(r0, 20));
    if (!catName || catName.toLowerCase() === "total") continue;
    const entry = categoryTotals.get(catName.toLowerCase()) || { out: 0, in: 0 };
    const outVal = Math.round(entry.out * 100) / 100;
    const inVal = Math.round(entry.in * 100) / 100;
    const netVal = Math.round((inVal - outVal) * 100) / 100;
    setSparse_(r0, 21, outVal);
    setSparse_(r0, 22, inVal);
    setSparse_(r0, 23, netVal);
    totalOut += outVal;
    totalIn += inVal;
    totalNet += netVal;
    nextActuals[catName] = {
      out: String(outVal),
      in: String(inVal),
      net: netVal,
      formattedNet: String(netVal),
    };
  }
  if (Object.keys(nextActuals).length === 0 && Object.keys(prevActuals).length > 0) {
    for (const catName of Object.keys(prevActuals)) {
      const entry = categoryTotals.get(catName.toLowerCase()) || { out: 0, in: 0 };
      const outVal = Math.round(entry.out * 100) / 100;
      const inVal = Math.round(entry.in * 100) / 100;
      const netVal = Math.round((inVal - outVal) * 100) / 100;
      totalOut += outVal;
      totalIn += inVal;
      totalNet += netVal;
      nextActuals[catName] = {
        out: String(outVal),
        in: String(inVal),
        net: netVal,
        formattedNet: String(netVal),
      };
    }
  }
  if (str_(getSparse_(16, 20)).toLowerCase() === "total" || (Number(period?.row_count) || 0) > 16) {
    setSparse_(16, 20, "Total");
    setSparse_(16, 21, Math.round(totalOut * 100) / 100);
    setSparse_(16, 22, Math.round(totalIn * 100) / 100);
    setSparse_(16, 23, Math.round(totalNet * 100) / 100);
  }

  // 2. Unreconciled cp_flag_value + CZ:DA P&L Adds (uncapped beyond row 120, split-aware)
  const plCategorySums = new Map();
  const origCatNameByLower = new Map();
  const updatedUnreconItems = [];
  for (const it of items || []) {
    if (it?.item_type !== "unreconciled") continue;
    const raw = Array.isArray(it.raw_row) ? it.raw_row : [];
    const origCat = String(pickTypedOverRawValue({ typedVal: it.category, rawVal: raw[9] }) || "").trim();
    const splitLegs =
      isSplitReconCategory(origCat) && Array.isArray(it.splits) && it.splits.length > 0 ? it.splits : null;
    if (splitLegs) {
      let totalCp = 0;
      for (const leg of splitLegs) {
        const gross = Number(leg?.gross_amount) || 0;
        const signedAmt = isQb ? -gross : gross;
        const legVat = String(leg?.vat_applies || "No").trim().toLowerCase();
        const legCp = Math.round(-(legVat === "yes" ? signedAmt / 1.2 : signedAmt) * 100) / 100;
        totalCp = Math.round((totalCp + legCp) * 100) / 100;
        const legPl = String(leg?.pl_category || "").trim();
        if (legPl) {
          const plLower = legPl.toLowerCase();
          if (!origCatNameByLower.has(plLower)) origCatNameByLower.set(plLower, legPl);
          plCategorySums.set(plLower, (plCategorySums.get(plLower) || 0) + legCp);
        }
      }
      const r0 = (Number(it.row_index) || 0) - 1;
      if (r0 >= 3) setSparse_(r0, 93, totalCp);
      if (String(it.cp_flag_value ?? "") !== String(totalCp)) {
        updatedUnreconItems.push({ ...it, cp_flag_value: String(totalCp), raw_cp: { value: totalCp } });
      }
      continue;
    }
    const catLower = origCat.toLowerCase();
    const rawAmtStr = raw.length > 5 ? String(raw[5] ?? "").trim() : "";
    const hasTypedAmt =
      (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) ||
      (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0);
    const signedAmt = rawAmtStr !== ""
      ? num_(rawAmtStr)
      : (isQb ? (Number(it.out_amount) || 0) - (Number(it.in_amount) || 0) : (Number(it.in_amount) || 0) - (Number(it.out_amount) || 0));
    if (!origCat && !rawAmtStr && !hasTypedAmt) {
      if (it.cp_flag_value !== null && it.cp_flag_value !== "") {
        updatedUnreconItems.push({ ...it, cp_flag_value: null, raw_cp: { value: null } });
      }
      continue;
    }
    const vatStr = String(pickTypedOverRawValue({ typedVal: it.vat_applies, rawVal: raw[10] }) || "").trim().toLowerCase();
    const cpVal = Math.round(-(vatStr === "yes" ? signedAmt / 1.2 : signedAmt) * 100) / 100;
    const r0 = (Number(it.row_index) || 0) - 1;
    if (r0 >= 3) setSparse_(r0, 93, cpVal);
    if (String(it.cp_flag_value ?? "") !== String(cpVal)) {
      updatedUnreconItems.push({ ...it, cp_flag_value: String(cpVal), raw_cp: { value: cpVal } });
    }
    if (catLower) {
      if (!origCatNameByLower.has(catLower)) origCatNameByLower.set(catLower, origCat);
      plCategorySums.set(catLower, (plCategorySums.get(catLower) || 0) + cpVal);
    }
  }

  const prevPlAdds = Array.isArray(period?.pl_adds_json) ? period.pl_adds_json : [];
  const existingCzRows = new Map();
  let maxCzR0 = Math.max(119, (Number(period?.row_count) || 0) - 1);
  for (const [k, entry] of sparseMap.entries()) {
    const [r0, c0, val] = entry;
    if (c0 === 103 && r0 >= 2 && str_(val)) {
      existingCzRows.set(r0, str_(val));
      if (r0 > maxCzR0) maxCzR0 = r0;
    }
    void k;
  }
  for (const entry of prevPlAdds) {
    const rn = Number(entry?.rowNum);
    const acc = str_(entry?.accountName);
    if (Number.isInteger(rn) && rn >= 3 && acc && !existingCzRows.has(rn - 1)) {
      existingCzRows.set(rn - 1, acc);
      if (rn - 1 > maxCzR0) maxCzR0 = rn - 1;
    }
  }

  const seenCzCats = new Set();
  for (const [r0, czCat] of [...existingCzRows.entries()].sort((a, b) => a[0] - b[0])) {
    const czLower = czCat.toLowerCase();
    seenCzCats.add(czLower);
    const daVal = Math.round((plCategorySums.get(czLower) || 0) * mult * 100) / 100;
    setSparse_(r0, 103, czCat);
    setSparse_(r0, 104, daVal);
  }
  for (const [catLower, sumCp] of plCategorySums.entries()) {
    if (seenCzCats.has(catLower) || Math.abs(sumCp) <= 1e-9) continue;
    let targetR0 = -1;
    for (let r0 = 2; r0 <= maxCzR0; r0++) {
      if (!existingCzRows.has(r0)) {
        targetR0 = r0;
        break;
      }
    }
    if (targetR0 === -1) {
      targetR0 = maxCzR0 + 1;
      maxCzR0 = targetR0;
    }
    const label = origCatNameByLower.get(catLower) || catLower;
    const daVal = Math.round(sumCp * mult * 100) / 100;
    existingCzRows.set(targetR0, label);
    setSparse_(targetR0, 103, label);
    setSparse_(targetR0, 104, daVal);
  }

  const plAddsJson = [...existingCzRows.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([r0, accountName]) => ({
      rowNum: r0 + 1,
      accountName,
      amount: getSparse_(r0, 104),
    }));

  const nowIso = new Date().toISOString();
  const periodYm = /^\d{4}-\d{2}/.test(isoMonth) ? isoMonth.slice(0, 7) : "";
  const plAdjustmentRows = plAddsJson.map((entry, idx) => ({
    client_id: period.client_id,
    client_name: period.client_name,
    month_key: cleanMonthKey,
    period_ym: periodYm,
    line_order: idx,
    account_name: String(entry?.accountName ?? "").trim(),
    amount: Math.round(num_(entry?.amount) * 100) / 100,
    raw_amount: entry?.amount ?? null,
    updated_at: nowIso,
  }));

  const nextSparse = [...sparseMap.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const nextPeriodRow = {
    ...period,
    accounting_platform: accountingPlatform,
    is_complete: isComplete,
    platform_tag: rawDa1 || null,
    completion_value: rawCr2Val !== undefined && rawCr2Val !== null && rawCr2Val !== "" ? String(rawCr2Val) : null,
    raw_da1: rawDa1,
    raw_cr2: { value: rawCr2Val ?? null },
    actuals_summary: nextActuals,
    pl_adds_json: plAddsJson,
    header_meta: { ...(period?.header_meta || {}), hasDa1, headerRows },
    period_frame: { hasDa1, headerRows, sparseCells: nextSparse },
    row_count: Math.max(Number(period?.row_count) || 0, maxCzR0 + 1),
    updated_at: nowIso,
  };

  return { periodRow: nextPeriodRow, updatedUnreconItems, plAdjustmentRows };
}

/**
 * Direct SQL writer for `updateReconTransactionCategory` (Phase 12 Stage 6: no 105-col 2D round-trip).
 */
export async function updateReconTransactionCategoryDirect({
  reconSheetId,
  tabName,
  rowNum,
  category,
  expectedTx = null,
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const cleanRow = parseInt(rowNum, 10);
  if (isNaN(cleanRow) || cleanRow < 3 || cleanRow > 100000) {
    throw new Error(`Invalid bank transaction row number: ${rowNum}`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");
  const safeExpectedTx = sanitizeExpectedBankTxn(expectedTx);
  const safeCat = sanitizeFormulaInput(category || "");

  return runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const [periodRes, existingItems, monthSplits] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab)
        .maybeSingle(),
      fetchAllSelectByClientId_(supabase, "bank_recon_items", "*", ctx.clientId, {
        month_key: cleanTab,
      }),
      listBankReconSplitsForClient(supabase, ctx.clientId, { monthKeys: [cleanTab] }),
    ]);
    if (periodRes?.error) {
      throw new Error(`bank_recon_periods read failed: ${periodRes.error.message}`);
    }
    const period = periodRes?.data;
    if (!period) {
      throw new Error(`Reconciliation period '${cleanTab}' not found`);
    }

    const recItems = (existingItems || []).filter((it) => it.item_type === "reconciled");
    let resolvedRowNum = cleanRow;
    let rowOrderChanged = false;
    if (safeExpectedTx) {
      const maxRow = recItems.reduce((mx, it) => Math.max(mx, Number(it.row_index) || 0), cleanRow);
      const lightweightRows = Array.from({ length: maxRow }, () => []);
      for (const it of recItems) {
        const r0 = (Number(it.row_index) || 0) - 1;
        if (r0 < 2) continue;
        const raw = Array.isArray(it.raw_row) && it.raw_row.length > 0 ? [...it.raw_row] : new Array(17).fill("");
        while (raw.length < 17) raw.push("");
        if (it.txn_date) raw[1] = pickTypedOverRawValue({ typedVal: it.txn_date, rawVal: raw[1], isDateCol: true });
        if (it.account_name) raw[2] = pickTypedOverRawValue({ typedVal: it.account_name, rawVal: raw[2] });
        if (it.payee) raw[3] = pickTypedOverRawValue({ typedVal: it.payee, rawVal: raw[3] });
        if (it.particulars) raw[4] = pickTypedOverRawValue({ typedVal: it.particulars, rawVal: raw[4] });
        if (it.reference) raw[6] = pickTypedOverRawValue({ typedVal: it.reference, rawVal: raw[6] });
        if (Number(it.out_amount) !== 0) raw[8] = Number(it.out_amount);
        if (Number(it.in_amount) !== 0) raw[9] = Number(it.in_amount);
        if (it.category) raw[16] = pickTypedOverRawValue({ typedVal: it.category, rawVal: raw[16] });
        lightweightRows[r0] = raw;
      }
      const resolution = resolveTargetBankTxnRow(lightweightRows, cleanRow, safeExpectedTx, {
        startRowNum: 1,
        minRowNum: 3,
      });
      if (resolution.conflict) {
        const err = new Error(
          "Transaction list changed in the background; please refresh before updating this category."
        );
        err.statusCode = 409;
        err.code = "RECON_ROW_MISMATCH";
        throw err;
      }
      resolvedRowNum = resolution.rowNum;
      rowOrderChanged = Boolean(resolution.rowOrderChanged);
    }

    const nowIso = new Date().toISOString();
    const targetItem = recItems.find((it) => Number(it.row_index) === resolvedRowNum) || null;
    let nextItems = (existingItems || []).map((it) =>
      monthSplits?.byItemId?.has(it.id)
        ? { ...it, splits: monthSplits.byItemId.get(it.id) }
        : it
    );
    if (targetItem) {
      if (isSplitReconCategory(targetItem.category) && !isSplitReconCategory(safeCat)) {
        const p6Schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
        if (p6Schema.splitsTableReady) {
          const { error: delSpErr } = await supabase
            .from("pulse_bank_recon_item_splits")
            .delete()
            .eq("client_id", ctx.clientId)
            .eq("bank_recon_item_id", targetItem.id);
          if (delSpErr) throw new Error(`pulse_bank_recon_item_splits delete failed: ${delSpErr.message}`);
        }
      }
      const nextRaw = Array.isArray(targetItem.raw_row) && targetItem.raw_row.length > 0
        ? [...targetItem.raw_row]
        : null;
      if (nextRaw) {
        while (nextRaw.length <= 16) nextRaw.push("");
        nextRaw[16] = safeCat;
      }
      const updatedItem = {
        ...targetItem,
        category: safeCat,
        splits: isSplitReconCategory(safeCat) ? (monthSplits?.byItemId?.get(targetItem.id) || []) : [],
        ...(nextRaw ? { raw_row: nextRaw } : {}),
        updated_at: nowIso,
      };
      const { error: itemErr } = await supabase
        .from("bank_recon_items")
        .update({
          category: safeCat,
          ...(nextRaw ? { raw_row: nextRaw } : {}),
          updated_at: nowIso,
        })
        .eq("id", targetItem.id);
      if (itemErr) {
        throw new Error(`bank_recon_items update failed: ${itemErr.message}`);
      }
      nextItems = nextItems.map((it) => (it.id === targetItem.id ? updatedItem : it));
    }

    const { periodRow: nextPeriod } = recomputeReconPeriodSummaryFromItems_({
      period,
      items: nextItems,
    });
    const { error: pErr } = await supabase
      .from("bank_recon_periods")
      .update({
        actuals_summary: nextPeriod.actuals_summary,
        period_frame: nextPeriod.period_frame,
        updated_at: nowIso,
      })
      .eq("id", period.id);
    if (pErr) {
      throw new Error(`bank_recon_periods update failed: ${pErr.message}`);
    }

    if (isReconPeriodComplete(nextPeriod)) {
      await refreshClientReconLearningMap(ctx, { invalidateCache: false });
    }
    invalidateClientRelationalReconCache(ctx.clientName);
    invalidateMasterEngineCache(ctx.clientName, "recon", [cleanTab]);
    await bumpCrossInstanceTabRevision_(ctx.clientName, "recon", cleanTab).catch(() => null);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["cash", "views"]).catch(() => {});
    await recomputeCashIfReconReferenced_(supabase, ctx, [cleanTab]);

    return {
      handled: true,
      success: true,
      tabName: cleanTab,
      rowNum: resolvedRowNum,
      requestedRowNum: cleanRow,
      rowOrderChanged,
      category,
      clientName: ctx.clientName,
    };
  });
}

/**
 * Direct SQL writer for `syncReconBankTransactions`.
 * Executes colors + clears + A:J/Q writes in a single atomic relational pass.
 */
export async function syncReconBankTransactionsDirect({
  reconSheetId,
  tabName,
  transactions = [],
  allowEmpty = false,
  learnPayeeRule = false,
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  if (transactions.length === 0 && !allowEmpty) {
    return { handled: true, success: true, count: 0, skipped: true, clientName: ctx.clientName };
  }

  const bankOnlyTxns = (transactions || []).filter(
    (tx) => tx.isReconciled !== false && !tx.unreconRowNum && tx.source !== "unreconciled_pasted"
  );

  const supabaseForSplits = getSupabaseAdmin();
  let previousItemsWithSplits = [];
  if (supabaseForSplits) {
    const prevSplits = await listBankReconSplitsForClient(supabaseForSplits, ctx.clientId, { monthKeys: [cleanTab] }).catch(() => null);
    if (prevSplits?.rows?.length > 0) {
      const prevItems = await fetchAllSelectByClientId_(supabaseForSplits, "bank_recon_items", "*", ctx.clientId, {
        month_key: cleanTab,
        item_type: "reconciled",
      }).catch(() => []);
      previousItemsWithSplits = prevItems
        .filter((it) => prevSplits.byItemId.has(it.id))
        .map((it) => ({ ...it, splits: prevSplits.byItemId.get(it.id) }));
    }
  }

  await mutateReconPeriodGridDirect_(
    ctx,
    cleanTab,
    (grid, notesGrid, _period, existingItems) => {
      const maxExistingRecRow = existingItems
        .filter((it) => it.item_type === "reconciled")
        .reduce((mx, it) => Math.max(mx, Number(it.row_index) || 0), 0);
      const clearEndRow = Math.max(200, maxExistingRecRow + 5, 2 + bankOnlyTxns.length + 5);

      if (bankOnlyTxns.length > 0 || transactions.length > 0 || allowEmpty) {
        const nextBg = Object.create(null);
        const prevBg =
          notesGrid.__bg_colors && typeof notesGrid.__bg_colors === "object"
            ? notesGrid.__bg_colors
            : {};
        for (const [k, v] of Object.entries(prevBg)) {
          if (PROTOTYPE_KEYS_RECON.has(k) || !v || typeof v !== "object") continue;
          const m = /^(\d+):(\d+)$/.exec(k);
          if (m) {
            const r0 = Number(m[1]);
            const c0 = Number(m[2]);
            if (r0 >= 2 && r0 < clearEndRow && c0 >= 1 && c0 <= 15) continue;
          }
          nextBg[k] = v;
        }
        bankOnlyTxns.forEach((tx, idx) => {
          if (!tx.isNew) return;
          const r0 = idx + 2;
          for (let c0 = 1; c0 <= 15; c0++) {
            nextBg[`${r0}:${c0}`] = { ...RECON_NEW_GREEN_RGB };
          }
        });
        if (Object.keys(nextBg).length > 0) {
          notesGrid.__bg_colors = nextBg;
        } else {
          delete notesGrid.__bg_colors;
        }
      }

      // Clear ONLY A3:J<clearEndRow> and Q3:Q<clearEndRow>, preserving K..P (cols 10..15) verbatim
      let nextGrid = clearRangeInGrid2D_(grid, {
        tabName: cleanTab,
        startRow0: 2,
        endRow0: clearEndRow - 1,
        startCol0: 0,
        endCol0: 9,
      });
      nextGrid = clearRangeInGrid2D_(nextGrid, {
        tabName: cleanTab,
        startRow0: 2,
        endRow0: clearEndRow - 1,
        startCol0: 16,
        endCol0: 16,
      });

      if (bankOnlyTxns.length === 0) return nextGrid;

      const rowsAJ = [];
      const rowsQ = [];
      for (const tx of bankOnlyTxns) {
        const date = tx.date || "";
        const payee = tx.payee || "";
        const particulars = tx.particulars || "";
        const ref = tx.reference || "";
        const outAmt = tx.outAmount ? String(tx.outAmount) : "";
        const inAmt = tx.inAmount ? String(tx.inAmount) : "";
        const inNum = parseFloat(String(inAmt).replace(/[£,\s]/g, "")) || 0;
        const cat = tx.category || tx.suggestedCategory || (inNum > 0 ? "Revenue" : "Outgoings");
        const accountName = tx.accountName || "";

        rowsAJ.push([
          sanitizeFormulaInput(date),
          sanitizeFormulaInput(date),
          formatTextForSheetUserEntered(accountName),
          formatTextForSheetUserEntered(payee),
          formatTextForSheetUserEntered(particulars),
          formatTextForSheetUserEntered(ref),
          "",
          "",
          sanitizeFormulaInput(outAmt),
          sanitizeFormulaInput(inAmt),
        ]);
        rowsQ.push([formatTextForSheetUserEntered(cat)]);
      }

      nextGrid = applyWriteToGrid2D_(
        nextGrid,
        {
          tabName: cleanTab,
          startRow0: 2,
          endRow0: 1 + rowsAJ.length,
          startCol0: 0,
          endCol0: 9,
        },
        rowsAJ,
        {
          sheetRole: "recon",
          tabName: cleanTab,
          valueInputOption: "USER_ENTERED",
          notesGrid,
        }
      );
      nextGrid = applyWriteToGrid2D_(
        nextGrid,
        {
          tabName: cleanTab,
          startRow0: 2,
          endRow0: 1 + rowsQ.length,
          startCol0: 16,
          endCol0: 16,
        },
        rowsQ,
        {
          sheetRole: "recon",
          tabName: cleanTab,
          valueInputOption: "USER_ENTERED",
          notesGrid,
        }
      );
      return nextGrid;
    },
    {
      recomputeFormulas: true,
      syncItemTypes: ["reconciled"],
      refreshPlAdds: false,
      refreshLearningMap: learnPayeeRule ? "always" : "if_complete",
      pmaCacheScopes: ["cash", "views"],
    }
  );

  if (supabaseForSplits) {
    await reconcileMonthBankReconSplitsAfterItemSync(supabaseForSplits, ctx, {
      monthKey: cleanTab,
      itemType: "reconciled",
      incomingPayloads: bankOnlyTxns,
      previousItemsWithSplits,
    }).catch((err) => {
      console.warn("[relationalReconService] split reconcile warning (reconciled):", err?.message || err);
    });
  }

  return {
    handled: true,
    success: true,
    count: bankOnlyTxns.length === 0 ? 0 : transactions.length,
    clientName: ctx.clientName,
  };
}

/**
 * Direct SQL writer for `syncReconUnreconciledItems`.
 * Executes clear + CD:CI/CM:CN writes + CP cleanup + PLAdds rebuild atomically.
 */
export async function syncReconUnreconciledItemsDirect({
  reconSheetId,
  tabName,
  unreconciledItems = [],
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  const supabaseForUnrecSplits = getSupabaseAdmin();
  let previousUnrecSplits = [];
  if (supabaseForUnrecSplits) {
    const prevSplits = await listBankReconSplitsForClient(supabaseForUnrecSplits, ctx.clientId, { monthKeys: [cleanTab] }).catch(() => null);
    if (prevSplits?.rows?.length > 0) {
      const prevItems = await fetchAllSelectByClientId_(supabaseForUnrecSplits, "bank_recon_items", "*", ctx.clientId, {
        month_key: cleanTab,
        item_type: "unreconciled",
      }).catch(() => []);
      previousUnrecSplits = prevItems
        .filter((it) => prevSplits.byItemId.has(it.id))
        .map((it) => ({ ...it, splits: prevSplits.byItemId.get(it.id) }));
    }
  }

  await mutateReconPeriodGridDirect_(
    ctx,
    cleanTab,
    (grid, notesGrid, period, existingItems) => {
      const da1Val = String(
        grid[0]?.[104] ?? period.raw_da1 ?? period.accounting_platform ?? ""
      )
        .trim()
        .toLowerCase();
      const isQbDa1 = da1Val.includes("quick");
      const maxExistingUnrecRow = existingItems
        .filter((it) => it.item_type === "unreconciled")
        .reduce((mx, it) => Math.max(mx, Number(it.row_index) || 0), 0);
      const clearEndRow = Math.max(100, maxExistingUnrecRow, 3 + unreconciledItems.length);

      // Clear ONLY CD4:CI<clearEndRow>, CM4:CN<clearEndRow>, and stale CP (col 93), preserving CJ..CL (87..89)
      let nextGrid = clearRangeInGrid2D_(grid, {
        tabName: cleanTab,
        startRow0: 3,
        endRow0: clearEndRow - 1,
        startCol0: 81,
        endCol0: 86,
      });
      nextGrid = clearRangeInGrid2D_(nextGrid, {
        tabName: cleanTab,
        startRow0: 3,
        endRow0: clearEndRow - 1,
        startCol0: 90,
        endCol0: 91,
      });
      nextGrid = clearRangeInGrid2D_(nextGrid, {
        tabName: cleanTab,
        startRow0: 3,
        endRow0: clearEndRow - 1,
        startCol0: 93,
        endCol0: 93,
      });

      if (unreconciledItems.length === 0) return nextGrid;

      const rowsCD = [];
      const rowsCM = [];
      for (const u of unreconciledItems) {
        const date = u.date || "";
        const payee = u.payee || "";
        const particulars = u.particulars || "";
        const rawNum = Math.abs(parseNumericLocal_(u.amount || u.outAmount || u.inAmount));
        const isOutflow =
          u.isNegative !== undefined
            ? Boolean(u.isNegative)
            : parseNumericLocal_(u.outAmount) > 0 || parseNumericLocal_(u.amount) < 0;
        let amt = "";
        if (rawNum > 0) {
          if (isQbDa1) {
            amt = isOutflow ? String(rawNum) : `-${rawNum}`;
          } else {
            amt = isOutflow ? `-${rawNum}` : String(rawNum);
          }
        }
        const rawPl = String(u.plCategory || "").trim();
        const rawCat = String(u.category || u.cashflowCategory || "").trim();
        let cat = isSplitReconCategory(rawCat) ? "[Split]" : (rawPl || rawCat || "");
        if (cat === "Outgoings" || cat === "Revenue") {
          cat = rawPl && rawPl !== "Outgoings" && rawPl !== "Revenue" ? rawPl : "";
        }
        const vat = u.vatApplies || "No";
        const accountName = String(u.accountName || "").trim();
        const isNonCash = Boolean(u.isNonCash);

        rowsCD.push([
          accountName ? formatTextForSheetUserEntered(accountName) : "",
          isNonCash ? "Non-cash" : "",
          sanitizeFormulaInput(date),
          formatTextForSheetUserEntered(payee),
          formatTextForSheetUserEntered(particulars),
          sanitizeFormulaInput(amt),
        ]);
        rowsCM.push([formatTextForSheetUserEntered(cat), formatTextForSheetUserEntered(vat)]);
      }

      nextGrid = applyWriteToGrid2D_(
        nextGrid,
        {
          tabName: cleanTab,
          startRow0: 3,
          endRow0: 2 + rowsCD.length,
          startCol0: 81,
          endCol0: 86,
        },
        rowsCD,
        {
          sheetRole: "recon",
          tabName: cleanTab,
          valueInputOption: "USER_ENTERED",
          notesGrid,
        }
      );
      nextGrid = applyWriteToGrid2D_(
        nextGrid,
        {
          tabName: cleanTab,
          startRow0: 3,
          endRow0: 2 + rowsCM.length,
          startCol0: 90,
          endCol0: 91,
        },
        rowsCM,
        {
          sheetRole: "recon",
          tabName: cleanTab,
          valueInputOption: "USER_ENTERED",
          notesGrid,
        }
      );
      return nextGrid;
    },
    {
      recomputeFormulas: true,
      syncItemTypes: ["unreconciled"],
      refreshPlAdds: true,
      refreshLearningMap: false,
      pmaCacheScopes: ["cash", "views"],
    }
  );

  if (supabaseForUnrecSplits) {
    await reconcileMonthBankReconSplitsAfterItemSync(supabaseForUnrecSplits, ctx, {
      monthKey: cleanTab,
      itemType: "unreconciled",
      incomingPayloads: unreconciledItems,
      previousItemsWithSplits: previousUnrecSplits,
    }).catch((err) => {
      console.warn("[relationalReconService] split reconcile warning (unreconciled):", err?.message || err);
    });
  }

  return {
    handled: true,
    success: true,
    count: unreconciledItems.length,
    clientName: ctx.clientName,
  };
}

/**
 * Direct SQL writer for `setReconDa1Platform` (Phase 12 Stage 6: direct entity fast path).
 */
export async function setReconDa1PlatformDirect({
  reconSheetId,
  tabName,
  platform,
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const cleanPlatform = String(platform || "").toLowerCase().includes("quick")
    ? "Quickbooks"
    : "Xero";
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");

  return runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const [periodRes, existingItems, monthSplits] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab)
        .maybeSingle(),
      fetchAllSelectByClientId_(supabase, "bank_recon_items", "*", ctx.clientId, {
        month_key: cleanTab,
      }),
      listBankReconSplitsForClient(supabase, ctx.clientId, { monthKeys: [cleanTab] }),
    ]);
    if (periodRes?.error) throw new Error(`bank_recon_periods read failed: ${periodRes.error.message}`);
    const period = periodRes?.data;
    if (!period) throw new Error(`Reconciliation period '${cleanTab}' not found`);

    const itemsWithSplits = (existingItems || []).map((it) =>
      monthSplits?.byItemId?.has(it.id)
        ? { ...it, splits: monthSplits.byItemId.get(it.id) }
        : it
    );
    const { periodRow: nextPeriod, updatedUnreconItems, plAdjustmentRows } =
      recomputeReconPeriodSummaryFromItems_({
        period,
        items: itemsWithSplits,
        accountingPlatformOverride: cleanPlatform,
      });
    const nowIso = new Date().toISOString();
    const { error: pErr } = await supabase
      .from("bank_recon_periods")
      .update({
        accounting_platform: nextPeriod.accounting_platform,
        platform_tag: nextPeriod.platform_tag,
        raw_da1: nextPeriod.raw_da1,
        header_meta: nextPeriod.header_meta,
        period_frame: nextPeriod.period_frame,
        pl_adds_json: nextPeriod.pl_adds_json,
        updated_at: nowIso,
      })
      .eq("id", period.id);
    if (pErr) throw new Error(`bank_recon_periods update failed: ${pErr.message}`);

    if (updatedUnreconItems.length > 0) {
      await upsertInChunks_(
        supabase,
        "bank_recon_items",
        updatedUnreconItems.map((it) => ({
          ...it,
          period_id: period.id,
          updated_at: nowIso,
        })),
        "client_id,month_key,item_type,row_index"
      );
    }

    const s4Status = await checkStage4SchemaStatus({ supabase });
    if (s4Status?.reconNormalizedReady) {
      await syncNormalizedBreakdownsAndPlAdjustments_({
        supabase,
        clientId: ctx.clientId,
        targetMonths: [cleanTab],
        periodIdByMonth: new Map([[cleanTab, period.id]]),
        bdByMonth: new Map(),
        plAdjByMonth: new Map([[cleanTab, plAdjustmentRows]]),
      });
    }
    await refreshReconPlAddsAndNativeMasterPl_(supabase, ctx, nextPeriod);

    invalidateClientRelationalReconCache(ctx.clientName);
    invalidateMasterEngineCache(ctx.clientName, "recon", [cleanTab, "PLAdds"]);
    await Promise.all([
      bumpCrossInstanceTabRevision_(ctx.clientName, "recon", cleanTab).catch(() => null),
      bumpCrossInstanceTabRevision_(ctx.clientName, "recon", "PLAdds").catch(() => null),
    ]);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["cash", "views"]).catch(() => {});
    await recomputeCashIfReconReferenced_(supabase, ctx, [cleanTab]);

    return {
      handled: true,
      success: true,
      platform: cleanPlatform,
      clientName: ctx.clientName,
    };
  });
}

/**
 * Direct SQL writer for `setReconMonthReadyStatus` (Phase 12 Stage 6: direct entity fast path).
 */
export async function setReconMonthReadyStatusDirect({
  reconSheetId,
  tabName,
  isComplete,
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const boolVal = Boolean(isComplete);
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");

  return runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const { data: period, error: pReadErr } = await supabase
      .from("bank_recon_periods")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanTab)
      .maybeSingle();
    if (pReadErr) throw new Error(`bank_recon_periods read failed: ${pReadErr.message}`);
    if (!period) throw new Error(`Reconciliation period '${cleanTab}' not found`);

    const frame =
      period.period_frame && typeof period.period_frame === "object"
        ? structuredClone(period.period_frame)
        : { hasDa1: false, headerRows: [[], []], sparseCells: [] };
    const headerRows = Array.isArray(frame.headerRows)
      ? frame.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
      : [[], []];
    while (headerRows.length < 2) headerRows.push([]);
    while (headerRows[0].length <= 95) headerRows[0].push("");
    while (headerRows[1].length <= 95) headerRows[1].push("");
    headerRows[0][95] = "Month ready:";
    headerRows[1][95] = boolVal;
    frame.headerRows = headerRows;

    const nowIso = new Date().toISOString();
    const { error: pErr } = await supabase
      .from("bank_recon_periods")
      .update({
        is_complete: boolVal,
        completion_value: String(boolVal),
        raw_cr2: { value: boolVal },
        header_meta: { ...(period.header_meta || {}), headerRows },
        period_frame: frame,
        updated_at: nowIso,
      })
      .eq("id", period.id);
    if (pErr) throw new Error(`bank_recon_periods update failed: ${pErr.message}`);

    await refreshClientReconLearningMap(ctx, { invalidateCache: false });
    invalidateClientRelationalReconCache(ctx.clientName);
    invalidateMasterEngineCache(ctx.clientName, "recon", [cleanTab]);
    await bumpCrossInstanceTabRevision_(ctx.clientName, "recon", cleanTab).catch(() => null);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["outgoings", "expenses", "cash", "views"]).catch(() => {});
    await recomputeCashIfReconReferenced_(supabase, ctx, [cleanTab]);

    return {
      handled: true,
      success: true,
      isComplete: boolVal,
      clientName: ctx.clientName,
    };
  });
}

/**
 * Direct SQL writer for `dismissNewBankTransactions`.
 */
export async function dismissNewBankTransactionsDirect({
  reconSheetId,
  tabName,
  clientName = "",
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(tabName || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");

  await runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const { data: period, error: pReadErr } = await supabase
      .from("bank_recon_periods")
      .select("id, notes_grid")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanTab)
      .maybeSingle();
    if (pReadErr) {
      throw new Error(`bank_recon_periods read failed: ${pReadErr.message}`);
    }
    if (!period) {
      throw new Error(`Reconciliation period '${cleanTab}' not found`);
    }

    const nextNotes =
      period.notes_grid && typeof period.notes_grid === "object"
        ? structuredClone(period.notes_grid)
        : {};
    if (nextNotes.__bg_colors && typeof nextNotes.__bg_colors === "object") {
      const nextBg = Object.create(null);
      for (const [k, v] of Object.entries(nextNotes.__bg_colors)) {
        if (PROTOTYPE_KEYS_RECON.has(k) || !v || typeof v !== "object") continue;
        const m = /^(\d+):(\d+)$/.exec(k);
        if (m) {
          const r0 = Number(m[1]);
          const c0 = Number(m[2]);
          if (r0 >= 2 && c0 >= 1 && c0 <= 15) continue;
        }
        nextBg[k] = v;
      }
      if (Object.keys(nextBg).length > 0) {
        nextNotes.__bg_colors = nextBg;
      } else {
        delete nextNotes.__bg_colors;
      }
    }

    const nowIso = new Date().toISOString();
    const [pUpdRes, itemsUpdRes] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .update({ notes_grid: nextNotes, updated_at: nowIso })
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab),
      supabase
        .from("bank_recon_items")
        .update({ is_new: false, updated_at: nowIso })
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab)
        .eq("item_type", "reconciled")
        .eq("is_new", true),
    ]);
    if (pUpdRes?.error) {
      throw new Error(`bank_recon_periods update failed: ${pUpdRes.error.message}`);
    }
    if (itemsUpdRes?.error) {
      throw new Error(`bank_recon_items update failed: ${itemsUpdRes.error.message}`);
    }

    invalidateClientRelationalReconCache(ctx.clientName);
    invalidateMasterEngineCache(ctx.clientName, "recon", [cleanTab]);
    await bumpCrossInstanceTabRevision_(ctx.clientName, "recon", cleanTab).catch(() => null);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["cash", "views"]).catch(() => {});
  });

  return {
    handled: true,
    success: true,
    clientName: ctx.clientName,
  };
}

/**
 * Direct SQL writer for `ensureReconTabExists` and `updateReconTabNative_`.
 * Clones `pulse_recon_configs.template_meta`, sets `A1` serial & optional `DA1`,
 * and creates the normalized `bank_recon_periods` + `bank_recon_items` rows directly.
 */
export async function ensureReconTabExistsDirect({
  reconSheetId,
  targetCode,
  rawDate,
  clientName = "Client",
  accountingPlatform = null,
}) {
  const ctx = await resolveDirectReconContext_({ reconSheetId, clientName });
  if (!ctx) return { handled: false };

  const cleanTab = String(targetCode || "").trim();
  if (!isReconMonthTab(cleanTab)) {
    throw new Error("Invalid recon tabName: must be 4 digits (MMYY).");
  }
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase client unavailable.");

  return runSerializedDirectReconWrite_(ctx.clientId, async () => {
    const [existingPeriodRes, reconMeta] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("id, month_key")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanTab)
        .maybeSingle(),
      loadTenantReconMeta(ctx, { supabase }).catch(() => ({})),
    ]);
    if (existingPeriodRes?.error) {
      throw new Error(`bank_recon_periods read failed: ${existingPeriodRes.error.message}`);
    }

    if (existingPeriodRes?.data) {
      return {
        handled: true,
        success: true,
        alreadyExists: true,
        created: false,
        tabName: cleanTab,
        sheetId: hashTabNameToSheetId_(cleanTab),
        clientName: clientName || ctx.clientName,
      };
    }

    void cleanId;
    const tplMeta = reconMeta?.template_meta && Array.isArray(reconMeta.template_meta?.values_grid) && reconMeta.template_meta.values_grid.length > 0
      ? reconMeta.template_meta
      : {
          values_grid: Array.from({ length: 120 }, (_, r) => {
            const row = new Array(106).fill("");
            if (r === 1) {
              row[0] = "Statement Balance";
              row[1] = "Date";
              row[2] = "Payee";
              row[3] = "Description";
              row[4] = "Reference";
              row[5] = "Amount";
              row[6] = "Bank";
              row[8] = "Category";
            }
            return row;
          }),
          notes_grid: {},
        };

    const grid = tplMeta.values_grid.map((r) => (Array.isArray(r) ? [...r] : []));
    const notesGrid =
      tplMeta.notes_grid && typeof tplMeta.notes_grid === "object"
        ? structuredClone(tplMeta.notes_grid)
        : {};
    if (notesGrid.__bg_colors && typeof notesGrid.__bg_colors === "object") {
      const cleanedBg = Object.create(null);
      for (const [k, v] of Object.entries(notesGrid.__bg_colors)) {
        if (PROTOTYPE_KEYS_RECON.has(k) || !v || typeof v !== "object") continue;
        const m = /^(\d+):(\d+)$/.exec(k);
        if (m) {
          const r0 = Number(m[1]);
          const c0 = Number(m[2]);
          if (r0 >= 2 && c0 >= 1 && c0 <= 15) continue;
        }
        cleanedBg[k] = v;
      }
      if (Object.keys(cleanedBg).length > 0) {
        notesGrid.__bg_colors = cleanedBg;
      } else {
        delete notesGrid.__bg_colors;
      }
    }

    while (grid.length < 1) grid.push([]);
    while (grid[0].length < 1) grid[0].push("");
    const effectiveRawDate =
      rawDate instanceof Date && !Number.isNaN(rawDate.getTime())
        ? rawDate
        : new Date(
            Date.UTC(
              2000 + parseInt(cleanTab.slice(0, 2), 10),
              parseInt(cleanTab.slice(2, 4), 10) - 1,
              1
            )
          );
    const serialDateDays = Math.floor(
      (effectiveRawDate.getTime() - Date.UTC(1899, 11, 30)) / 86400000
    );
    grid[0][0] = serialDateDays;

    if (accountingPlatform) {
      const cleanPlatform = String(accountingPlatform).toLowerCase().includes("quick")
        ? "Quickbooks"
        : "Xero";
      while (grid[0].length <= 104) grid[0].push("");
      grid[0][104] = cleanPlatform;
    }

    sanitizeReconTemplateCloneGrid(grid, cleanTab);
    recomputeReconTabFormulasSync_(grid);
    if (ctx.financialsReadMode === "relational" || ctx.clientMode === "supabase") {
      await hydrateLiveReconPeriodGridForClient(ctx, cleanTab, grid).catch((hErr) =>
        console.warn(`[relationalReconService] New period live hydration warning (${ctx.clientName}/${cleanTab}):`, hErr?.message)
      );
    }
    const parsed = parseReconPeriodTab({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      monthKey: cleanTab,
      grid,
      notesGrid,
    });
    const nowIso = new Date().toISOString();

    const { data: createdPeriod, error: insErr } = await supabase
      .from("bank_recon_periods")
      .upsert({ ...parsed.periodRow, updated_at: nowIso }, { onConflict: "client_id,month_key" })
      .select("id")
      .single();
    if (insErr) {
      throw new Error(`bank_recon_periods upsert failed: ${insErr.message}`);
    }
    const periodId = createdPeriod?.id;

    if (parsed.items.length > 0 && periodId) {
      const itemsWithPeriod = parsed.items.map((it) => ({
        ...it,
        period_id: periodId,
        updated_at: nowIso,
      }));
      await upsertInChunks_(
        supabase,
        "bank_recon_items",
        itemsWithPeriod,
        "client_id,month_key,item_type,row_index"
      );
    }

    const s4Status = await checkStage4SchemaStatus({ supabase });
    if (s4Status?.reconNormalizedReady && periodId) {
      await syncNormalizedBreakdownsAndPlAdjustments_({
        supabase,
        clientId: ctx.clientId,
        targetMonths: [cleanTab],
        periodIdByMonth: new Map([[cleanTab, periodId]]),
        bdByMonth: new Map([[cleanTab, parsed.breakdownRows || []]]),
        plAdjByMonth: new Map([[cleanTab, parsed.plAdjustmentRows || []]]),
      });
    }

    await refreshReconPlAddsAndNativeMasterPl_(supabase, ctx, parsed.periodRow, {
      prependTabMeta: {
        tab_name: cleanTab,
        row_count: parsed.periodRow.row_count || 0,
        col_count: parsed.periodRow.col_count || 0,
      },
    });

    invalidateClientRelationalReconCache(ctx.clientName);
    invalidateMasterEngineCache(ctx.clientName, "recon", [cleanTab, "PLAdds"]);
    await Promise.all([
      bumpCrossInstanceTabRevision_(ctx.clientName, "recon", cleanTab).catch(() => null),
      bumpCrossInstanceTabRevision_(ctx.clientName, "recon", "PLAdds").catch(() => null),
    ]);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["cash", "views"]).catch(() => {});

    return {
      handled: true,
      success: true,
      alreadyExists: false,
      created: true,
      tabName: cleanTab,
      sheetId: hashTabNameToSheetId_(cleanTab),
      clientName: clientName || ctx.clientName,
    };
  });
}

/**
 * Compares `bank_recon_periods.pl_adds_json` against `pulse_pl_adjustments`
 * for a client and (when `dryRun === false`) repairs any drifted months
 * without touching `pulse_bank_recon_breakdowns`.
 */
export async function resyncDriftedPlAdjustmentsForClient(
  ctx,
  { supabase = null, dryRun = true } = {}
) {
  if (!ctx?.clientId) throw new Error("clientId is required.");
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase client unavailable.");

  const [periods, existingAdj] = await Promise.all([
    fetchAllSelectByClientId_(
      sb,
      "bank_recon_periods",
      "id, month_key, iso_month, pl_adds_json",
      ctx.clientId
    ),
    fetchAllSelectByClientId_(
      sb,
      "pulse_pl_adjustments",
      "id, month_key, account_name, amount",
      ctx.clientId
    ),
  ]);

  const adjByMonth = new Map();
  for (const r of existingAdj || []) {
    const mk = String(r?.month_key || "").trim();
    if (!mk) continue;
    if (!adjByMonth.has(mk)) adjByMonth.set(mk, []);
    adjByMonth.get(mk).push(r);
  }

  const driftedMonths = [];
  const plAdjByMonth = new Map();
  const nowIso = new Date().toISOString();

  for (const p of periods || []) {
    const mk = String(p?.month_key || "").trim();
    if (!mk || !Array.isArray(p?.pl_adds_json)) continue;
    const pSig = plAddsSignature_(p.pl_adds_json);
    const aSig = plAddsSignature_(adjByMonth.get(mk) || []);
    if (pSig === aSig) continue;

    driftedMonths.push({ monthKey: mk, periodSig: pSig, adjustmentSig: aSig });
    const yy = mk.slice(0, 2);
    const mm = mk.slice(2, 4);
    const isoMonth = /^\d{4}-\d{2}/.test(String(p.iso_month || ""))
      ? String(p.iso_month).slice(0, 7)
      : /^\d{4}$/.test(mk)
        ? `20${yy}-${mm}`
        : "";
    plAdjByMonth.set(
      mk,
      p.pl_adds_json.map((entry, idx) => ({
        client_id: ctx.clientId,
        client_name: ctx.clientName || "",
        month_key: mk,
        period_ym: isoMonth,
        line_order: idx,
        account_name: String(entry?.accountName ?? "").trim(),
        amount: Math.round(num_(entry?.amount) * 100) / 100,
        raw_amount: entry?.amount ?? null,
        updated_at: nowIso,
      }))
    );
  }

  if (!dryRun && driftedMonths.length > 0) {
    const targetMonths = driftedMonths.map((d) => d.monthKey);
    await syncPlAdjustmentsOnly_({
      supabase: sb,
      clientId: ctx.clientId,
      targetMonths,
      plAdjByMonth,
    });
    invalidateClientRelationalReconCache(ctx.clientName);
  }

  return {
    clientId: ctx.clientId,
    clientName: ctx.clientName || "",
    dryRun: Boolean(dryRun),
    driftedCount: driftedMonths.length,
    driftedMonths,
  };
}
