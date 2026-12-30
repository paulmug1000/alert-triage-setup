/**
 * ============================================================================
 * COMPOSABLE CASH ADJUSTMENTS SERVICE (`services/cashAdjustmentsService.js`)
 * ============================================================================
 * Full lifecycle CRUD, legacy cell auto-promotion, deterministic compilation
 * into `pulse_cash_adjustments` (coexisting with `pulse_tax_bills`), and
 * client-safe projection for `/api/portal/cash`.
 *
 * Pre-`0056` cutover safe: when Migration 0056 has not yet been applied in
 * Supabase, read paths degrade cleanly to synthesizing legacy
 * `pulse_cash_adjustments` and `pulse_tax_bills` rows with zero errors.
 *
 * Strictly zero `sheetsClient` / `googleapis` imports and strictly server-only.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { isMissingStage7RpcError } from "./stage7SchemaStatus.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { checkTaxBillsSchemaStatus } from "./taxBillsSchemaStatus.js";
import { checkPhase8efSchemaStatus } from "./phase8BridgeLayoutService.js";
import { checkPhase9FoundationSchemaStatus } from "./tenantKeyInfoService.js";
import { computeExpectedCashAdjustmentsForTaxType } from "./taxBillsService.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import {
  checkCashAdjustmentsSchemaStatus,
  isMissingCashAdjustmentsSchemaError,
} from "./cashAdjustmentsSchemaStatus.js";
import {
  CASH_COMPOSABLE_CATEGORIES,
  YM_RE,
  round2,
  resolveComposableCategoryMeta,
  resolveEffectiveScenarioScope,
  compileCategoryMonthProjection,
  generateScheduleMonths,
  parseLegacyCashAdjustmentRowToVirtualItem,
  normalizePortalAdjustmentItem_,
  sanitizeNoteLineText_,
  isPrototypeKey_,
} from "./cashAdjustmentsCompiler.js";
import { formatPulseDateDmy } from "../utils/cashflowHorizonAndBasisHelper.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashAdjustmentsService.js must never run in browser code."
  );
}

const MAX_ABS_AMOUNT = 100_000_000_000;
const VALID_SCOPES = new Set(["both", "excl_only", "incl_only", "nb_only"]);
const VALID_EFFECT_MODES = new Set(["delta", "pin_total", "recon_pin", "formula"]);
const VALID_FREQUENCIES = new Set(["once", "monthly", "quarterly", "annual"]);
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const COMPOSABLE_ROW_NUMS = CASH_COMPOSABLE_CATEGORIES.flatMap((c) => [
  c.primaryAdjRow,
  c.secondaryAdjRow,
]);

function assertFiniteBoundedAmount_(val, fieldLabel = "Amount") {
  if (val === null || val === undefined || val === "") {
    throw new Error(`${fieldLabel} must be a valid finite number.`);
  }
  const n = typeof val === "number" ? val : parseFloat(String(val).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(n) || Math.abs(n) > MAX_ABS_AMOUNT) {
    throw new Error(`${fieldLabel} must be a valid finite number within allowed bounds.`);
  }
  return round2(n);
}

function assertValidYm_(ym, fieldLabel = "Month") {
  const clean = String(ym || "").trim();
  if (!YM_RE.test(clean)) {
    throw new Error(`${fieldLabel} must be in YYYY-MM format.`);
  }
  const m = Number(clean.slice(5, 7));
  if (m < 1 || m > 12) {
    throw new Error(`${fieldLabel} must be a valid calendar month.`);
  }
  return clean;
}

function assertValidCategory_(targetRowKeyOrAlias) {
  const meta = resolveComposableCategoryMeta(targetRowKeyOrAlias);
  if (!meta) {
    throw new Error("Invalid cashflow category.");
  }
  return meta;
}

function normalizeScope_(scope) {
  const clean = String(scope || "both").trim().toLowerCase();
  return VALID_SCOPES.has(clean) ? clean : "both";
}

function splitScopeForDb_(rawScope) {
  const effectiveScope = normalizeScope_(rawScope);
  if (effectiveScope === "nb_only") {
    return {
      effectiveScope: "nb_only",
      dbPipelineScope: "incl_only",
      scenarioScopeMeta: "nb_only",
    };
  }
  return {
    effectiveScope,
    dbPipelineScope: effectiveScope,
    scenarioScopeMeta: null,
  };
}

function normalizeOptionalYmd_(raw, fieldLabel = "Date") {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (!YMD_RE.test(s)) {
    throw new Error(`${fieldLabel} must be in YYYY-MM-DD format.`);
  }
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  const maxDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > maxDay) {
    throw new Error(`${fieldLabel} must be a valid calendar date.`);
  }
  return s;
}

function normalizeDayOfMonth_(raw, fallback = 15) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const s = String(raw).trim().toLowerCase();
  if (s === "last") return "last";
  const n = Number(s);
  if (Number.isInteger(n) && n >= 1 && n <= 28) return n;
  if (Number.isInteger(n) && n >= 29 && n <= 31) return "last";
  return fallback;
}

/** @param {string | number} [dayOfMonth] */
function computeDateForYmAndDom_(ym, dayOfMonth = 15) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const maxDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const targetDay =
    dayOfMonth === "last"
      ? maxDay
      : Math.max(1, Math.min(maxDay, Number.isInteger(Number(dayOfMonth)) ? Number(dayOfMonth) : 15));
  return `${y}-${String(mo).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

function sanitizeTitle_(raw, fallback = "Forecast adjustment") {
  const s = sanitizeNoteLineText_(raw || "", 120);
  return s || fallback;
}

function sanitizeClientNote_(raw) {
  return sanitizeNoteLineText_(raw || "", 500);
}

function sanitizeInternalNote_(raw) {
  const s = String(raw ?? "").replace(/\r\n/g, "\n").trim();
  return s.slice(0, 1000);
}

async function resolveContextStrict_({ clientId = "", clientName = "", clientSheetId = "" }) {
  const cleanSheetId = clientSheetId
    ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim())
    : "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: String(clientId || "").trim(),
    spreadsheetId: cleanSheetId,
    clientName: String(clientName || "").trim(),
  }).catch(() => null);
  if (!sbCtx?.clientId) {
    throw new Error("Client could not be resolved.");
  }
  return sbCtx;
}

async function loadFyCalendars_(supabase, clientId) {
  const tki = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  let fyCalendar = tki?.fyCalendar || null;
  let bridgeFyCalendar = tki?.bridgeFyCalendar || null;
  if (!fyCalendar && tki?.fy_start_date) {
    try {
      fyCalendar = computeFyCalendar(tki.fy_start_date);
    } catch {
      fyCalendar = null;
    }
  }
  if (!bridgeFyCalendar && fyCalendar) {
    bridgeFyCalendar = fyCalendar;
  }
  return { tki, fyCalendar, bridgeFyCalendar };
}

function buildYmColLookups_(fyCalendar, bridgeFyCalendar) {
  const pulseMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const bridgeMonths = Array.isArray(bridgeFyCalendar?.months)
    ? bridgeFyCalendar.months
    : pulseMonths.slice(0, 36);
  const bridgeYmToColIdx = new Map();
  for (let i = 0; i < Math.min(36, bridgeMonths.length); i++) {
    if (bridgeMonths[i]?.ym) bridgeYmToColIdx.set(bridgeMonths[i].ym, i + 1);
  }
  const pulseYmToColIdx = new Map();
  for (let i = 0; i < Math.min(240, pulseMonths.length); i++) {
    if (pulseMonths[i]?.ym) pulseYmToColIdx.set(pulseMonths[i].ym, i + 1);
  }
  return { bridgeYmToColIdx, pulseYmToColIdx };
}

async function fetchRawCashAdjustmentsRows_(supabase, clientId, { includeTaxCols = false } = {}) {
  const cols = includeTaxCols
    ? "id, client_id, client_name, sheet_row_num, sheet_col_idx, section_key, semantic_line_key, period_ym, line_key, numeric_value, raw_value, formula, semantic_formula, cell_note, managed_by_tax_bills, managed_tax_bill_ids"
    : "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, numeric_value, raw_value, formula, cell_note";
  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_cash_adjustments")
      .select(cols)
      .eq("client_id", clientId)
      .in("sheet_row_num", COMPOSABLE_ROW_NUMS)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(`Failed loading cash adjustments: ${error.message}`);
  return Array.isArray(data) ? data : [];
}

async function fetchTaxBillRowsSafe_(supabase, clientId) {
  const tbStatus = await checkTaxBillsSchemaStatus(supabase);
  if (!tbStatus.taxBillsTableReady) return { tbStatus, rows: [] };
  const { data, error } = await supabase
    .from("pulse_tax_bills")
    .select("*")
    .eq("client_id", clientId)
    .limit(500);
  if (error) return { tbStatus, rows: [] };
  return { tbStatus, rows: Array.isArray(data) ? data : [] };
}

function normalizeDbItem_(row) {
  const meta = resolveComposableCategoryMeta(row.target_row_key);
  const metaObj =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? row.metadata
      : {};
  const effectiveScope = resolveEffectiveScenarioScope(row);
  const expectedDateYmd = YMD_RE.test(String(metaObj.expectedDateYmd || ""))
    ? String(metaObj.expectedDateYmd)
    : "";
  const dayOfMonth =
    metaObj.dayOfMonth !== undefined && metaObj.dayOfMonth !== null
      ? normalizeDayOfMonth_(metaObj.dayOfMonth, null)
      : null;
  return {
    id: row.id,
    clientId: row.client_id,
    scheduleId: row.schedule_id || null,
    targetRowKey: row.target_row_key,
    target_row_key: row.target_row_key,
    categoryKey: meta?.categoryKey || "",
    categoryLabel: meta?.label || row.target_row_key,
    periodYm: row.period_ym,
    period_ym: row.period_ym,
    pipelineScope: effectiveScope,
    pipeline_scope: effectiveScope,
    expectedDateYmd,
    dayOfMonth,
    effectMode: row.effect_mode || "delta",
    effect_mode: row.effect_mode || "delta",
    sourceKind: row.source_kind || "manual",
    source_kind: row.source_kind || "manual",
    legRole: row.leg_role || null,
    leg_role: row.leg_role || null,
    amount: round2(row.amount ?? 0),
    formulaExpr: row.formula_expr || "",
    formula_expr: row.formula_expr || "",
    semanticFormula: row.semantic_formula || "",
    semantic_formula: row.semantic_formula || "",
    title: row.title || "Forecast adjustment",
    clientNote: row.client_note || "",
    client_note: row.client_note || "",
    internalNote: row.internal_note || "",
    internal_note: row.internal_note || "",
    isActive: row.is_active !== false,
    is_active: row.is_active !== false,
    metadata: metaObj,
    sortOrder: Number(row.sort_order) || 0,
    sort_order: Number(row.sort_order) || 0,
    createdBy: row.created_by || "",
    updatedBy: row.updated_by || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function normalizeDbSchedule_(row) {
  const meta = resolveComposableCategoryMeta(row.target_row_key);
  const metaObj = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {};
  const effectiveScope = resolveEffectiveScenarioScope(row);
  const fromDateYmd = YMD_RE.test(String(metaObj.fromDateYmd || "")) ? String(metaObj.fromDateYmd) : "";
  const toDateYmd = YMD_RE.test(String(metaObj.toDateYmd || "")) ? String(metaObj.toDateYmd) : "";
  const dayOfMonth =
    metaObj.dayOfMonth !== undefined && metaObj.dayOfMonth !== null
      ? normalizeDayOfMonth_(metaObj.dayOfMonth, 15)
      : 15;
  return {
    id: row.id,
    clientId: row.client_id,
    scheduleType: row.schedule_type,
    targetRowKey: row.target_row_key,
    categoryKey: meta?.categoryKey || "",
    categoryLabel: meta?.label || row.target_row_key,
    title: row.title || "Adjustment schedule",
    pipelineScope: effectiveScope,
    frequency: row.frequency || "monthly",
    startYm: row.start_ym,
    endYm: row.end_ym || "",
    fromDateYmd,
    toDateYmd,
    dayOfMonth,
    defaultAmount: round2(row.default_amount ?? 0),
    totalAmount: row.total_amount !== null && row.total_amount !== undefined ? round2(row.total_amount) : null,
    clientNote: row.client_note || "",
    internalNote: row.internal_note || "",
    isActive: row.is_active !== false,
    metadata: metaObj,
    createdBy: row.created_by || "",
    updatedBy: row.updated_by || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function synthesizeTaxBillItems_(taxBillRows = []) {
  const out = [];
  for (const b of taxBillRows) {
    if (!b || b.cashflow_mode === "transfers_pot_only") continue;
    const isVat = b.tax_type === "vat";
    const targetRowKey = isVat ? "vat_adjustment" : "corporation_tax_adjustment";
    const categoryKey = isVat ? "vatCash" : "taxCash";
    const typeLabel = isVat ? "VAT" : "Corporation tax";
    const sched =
      b.cashflow_mode === "transfers_rebalance"
        ? Array.isArray(b.rebalance_schedule)
          ? b.rebalance_schedule
          : []
        : Array.isArray(b.payment_schedule) && b.payment_schedule.length > 0
          ? b.payment_schedule
          : [{ payment_ym: b.default_due_ym, amount: Number(b.actual_amount) || 0 }];
    for (let i = 0; i < sched.length; i++) {
      const entry = sched[i];
      const ym = String(entry?.payment_ym || "").trim();
      if (!YM_RE.test(ym)) continue;
      // Cash convention: positive tax payable => negative cash impact
      const cashImpact = round2(-(Number(entry?.amount) || 0));
      const periodLbl = b.period_label || b.period_key || "";
      const title =
        b.cashflow_mode === "transfers_rebalance"
          ? `Tax pot rebalance (${typeLabel}, ${periodLbl})`
          : sched.length > 1
            ? `Confirmed ${typeLabel} instalment ${i + 1} of ${sched.length} (${periodLbl})`
            : `Confirmed ${typeLabel} bill (${periodLbl})`;
      out.push({
        id: `taxbill_${b.id}_${i}`,
        taxBillId: b.id,
        taxType: b.tax_type,
        periodKey: b.period_key,
        targetRowKey,
        categoryKey,
        categoryLabel: typeLabel,
        periodYm: ym,
        pipelineScope: "both",
        effectMode: b.cashflow_mode === "transfers_rebalance" ? "delta" : "pin_total",
        sourceKind: "tax_bill",
        legRole: sched.length > 1 ? "instalment" : null,
        amount: cashImpact,
        title,
        clientNote: String(entry?.note || b.notes || "").trim(),
        internalNote: [b.source ? `Source: ${b.source}` : "", b.reference ? `Ref: ${b.reference}` : ""]
          .filter(Boolean)
          .join(" • "),
        isActive: true,
        readOnlyInAdjustments: true,
        sortOrder: -100 + i,
      });
    }
  }
  return out;
}

function synthesizeLegacyRows_(rawCashAdjs = [], coveredPrimaryPairs = new Set()) {
  const out = [];
  const primByKey = new Map();
  const secByKey = new Map();

  for (const adj of rawCashAdjs) {
    if (!adj || adj.managed_by_tax_bills === true) continue;
    const rn = Number(adj.sheet_row_num);
    const meta = resolveComposableCategoryMeta(rn);
    if (!meta) continue;
    const ym = String(adj.period_ym || "").trim();
    if (!YM_RE.test(ym)) continue;
    const pairKey = `${meta.targetRowKey}::${ym}`;
    if (coveredPrimaryPairs.has(pairKey)) continue;
    if (rn === meta.primaryAdjRow) {
      primByKey.set(pairKey, adj);
    } else if (rn === meta.secondaryAdjRow) {
      secByKey.set(pairKey, adj);
    }
  }

  for (const [pairKey, pAdj] of primByKey.entries()) {
    const sAdj = secByKey.get(pairKey);
    const pVirt = parseLegacyCashAdjustmentRowToVirtualItem(pAdj, {
      pipelineScope: sAdj ? "excl_only" : "both",
    });
    if (pVirt) out.push(pVirt);
    if (sAdj) {
      const sVirt = parseLegacyCashAdjustmentRowToVirtualItem(sAdj, { pipelineScope: "incl_only" });
      if (sVirt) out.push(sVirt);
      secByKey.delete(pairKey);
    }
  }

  for (const sAdj of secByKey.values()) {
    const sVirt = parseLegacyCashAdjustmentRowToVirtualItem(sAdj, { pipelineScope: "incl_only" });
    if (sVirt) out.push(sVirt);
  }

  return out;
}

/**
 * Loads all composable cashflow adjustment items, schedules, legacy cell
 * syntheses, and confirmed tax-bill entries for a client.
 */
export async function listClientCashAdjustments({
  supabase = null,
  clientId = "",
  clientName = "",
  clientSheetId = "",
} = {}) {
  if (!isSupabaseConfigured()) {
    return {
      schemaReady: false,
      clientId: "",
      clientName: "",
      items: [],
      schedules: [],
      categories: CASH_COMPOSABLE_CATEGORIES,
    };
  }
  const sb = supabase || getSupabaseAdmin();
  const sbCtx = clientId
    ? { clientId, clientName }
    : await resolveContextStrict_({ clientId, clientName, clientSheetId });

  const [schemaStatus, { tbStatus, rows: taxBillRows }] = await Promise.all([
    checkCashAdjustmentsSchemaStatus(sb),
    fetchTaxBillRowsSafe_(sb, sbCtx.clientId),
  ]);

  let dbSchedules = [];
  let dbItems = [];
  let rawCashAdjs = [];

  /** @type {Promise<any>[]} */
  const fetches = [
    fetchRawCashAdjustmentsRows_(sb, sbCtx.clientId, { includeTaxCols: tbStatus.cashManagedColsReady }),
  ];
  if (schemaStatus.schedulesTableReady) {
    fetches.push(
      sb
        .from("pulse_cash_adjustment_schedules")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("created_at", { ascending: false })
        .limit(1000)
    );
  }
  if (schemaStatus.itemsTableReady) {
    fetches.push(
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_cash_adjustment_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("period_ym", { ascending: true })
          .order("sort_order", { ascending: true })
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      )
    );
  }

  const results = await Promise.all(fetches);
  rawCashAdjs = results[0] || [];
  let idx = 1;
  if (schemaStatus.schedulesTableReady) {
    const sRes = results[idx++];
    if (!sRes?.error && Array.isArray(sRes?.data)) {
      dbSchedules = sRes.data.map(normalizeDbSchedule_);
    } else if (sRes?.error && !isMissingCashAdjustmentsSchemaError(sRes.error)) {
      throw new Error(`Failed loading cash adjustment schedules: ${sRes.error.message}`);
    }
  }
  if (schemaStatus.itemsTableReady) {
    const iRes = results[idx++];
    if (!iRes?.error && Array.isArray(iRes?.data)) {
      dbItems = iRes.data.map(normalizeDbItem_);
    } else if (iRes?.error && !isMissingCashAdjustmentsSchemaError(iRes.error)) {
      throw new Error(`Failed loading cash adjustment items: ${iRes.error.message}`);
    }
  }

  const coveredPairs = new Set();
  const reconPinnedPairs = new Set();
  for (const it of dbItems) {
    const pk = `${it.targetRowKey}::${it.periodYm}`;
    coveredPairs.add(pk);
    if (it.isActive !== false && it.effectMode === "recon_pin") {
      reconPinnedPairs.add(pk);
    }
  }

  const virtualLegacy = synthesizeLegacyRows_(rawCashAdjs, coveredPairs);
  const virtualTaxBills = synthesizeTaxBillItems_(taxBillRows);

  const items = [...virtualTaxBills, ...dbItems, ...virtualLegacy]
    .map((it) => {
      const pk = `${it.targetRowKey}::${it.periodYm}`;
      if (reconPinnedPairs.has(pk) && it.isActive !== false && it.effectMode !== "recon_pin") {
        return { ...it, supersededByRecon: true };
      }
      return it;
    })
    .sort((a, b) => {
    const ymCmp = String(a.periodYm || "").localeCompare(String(b.periodYm || ""));
    if (ymCmp !== 0) return ymCmp;
    const catCmp = String(a.categoryLabel || "").localeCompare(String(b.categoryLabel || ""));
    if (catCmp !== 0) return catCmp;
    return (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0);
  });

  return {
    schemaReady: schemaStatus.schemaReady,
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName || clientName || "",
    items,
    schedules: dbSchedules,
    categories: CASH_COMPOSABLE_CATEGORIES,
  };
}

/**
 * Builds the coordinate-free, client-safe itemized adjustment map attached to
 * `/api/portal/cash`:
 *   `{ [periodYm]: { [categoryKey]: [ { id, title, amount, effectMode, sourceKind, pipelineScope, legRole, scheduleId, targetRowKey, categoryKey, clientNote } ] } }`
 *
 * Excludes `internalNote`, `formulaExpr`, `sheetRow`, and `colLetter` so this
 * payload is completely safe for shared `portal_cash_*` caching.
 */
export async function buildPortalAdjustmentItemsByMonth(supabase, clientId) {
  const empty = Object.create(null);
  if (!supabase || !clientId) return empty;
  try {
    const { items } = await listClientCashAdjustments({ supabase, clientId });
    const byYm = Object.create(null);
    for (const it of items || []) {
      if (!it || it.isActive === false) continue;
      const ym = String(it.periodYm || "").trim();
      const catKey = String(it.categoryKey || "").trim();
      if (!YM_RE.test(ym) || !catKey || isPrototypeKey_(ym) || isPrototypeKey_(catKey)) continue;
      const safeItem = normalizePortalAdjustmentItem_(it);
      if (!safeItem) continue;
      if (!byYm[ym]) byYm[ym] = Object.create(null);
      if (!byYm[ym][catKey]) byYm[ym][catKey] = [];
      byYm[ym][catKey].push(safeItem);
    }
    return byYm;
  } catch {
    return empty;
  }
}

/**
 * Promotes any unmigrated legacy `pulse_cash_adjustments` row on
 * `(targetRowKey, periodYm)` into real `pulse_cash_adjustment_items` row(s)
 * before adding/editing items on that cell, ensuring zero silent clobbering.
 */
async function ensureLegacyCellPromoted_(supabase, sbCtx, targetRowKey, periodYm, userEmail = "") {
  const meta = resolveComposableCategoryMeta(targetRowKey);
  if (!meta) return;

  const { data: existingItems, error: exErr } = await supabase
    .from("pulse_cash_adjustment_items")
    .select("id")
    .eq("client_id", sbCtx.clientId)
    .eq("target_row_key", meta.targetRowKey)
    .eq("period_ym", periodYm)
    .limit(1);
  if (exErr) throw new Error(`Failed checking existing cash adjustment items: ${exErr.message}`);
  if (Array.isArray(existingItems) && existingItems.length > 0) return;

  const tbStatus = await checkTaxBillsSchemaStatus(supabase);
  const cols = tbStatus.cashManagedColsReady
    ? "id, sheet_row_num, sheet_col_idx, period_ym, numeric_value, raw_value, formula, semantic_formula, cell_note, managed_by_tax_bills"
    : "id, sheet_row_num, sheet_col_idx, period_ym, numeric_value, raw_value, formula, cell_note";
  const { data: rawRows, error: rErr } = await supabase
    .from("pulse_cash_adjustments")
    .select(cols)
    .eq("client_id", sbCtx.clientId)
    .eq("period_ym", periodYm)
    .in("sheet_row_num", [meta.primaryAdjRow, meta.secondaryAdjRow])
    .limit(10);
  if (rErr) throw new Error(`Failed checking legacy cash adjustments: ${rErr.message}`);

  const legacyVirt = synthesizeLegacyRows_(rawRows || [], new Set());
  if (legacyVirt.length === 0) return;

  const toInsert = legacyVirt.map((v, idx) => ({
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || "",
    schedule_id: null,
    target_row_key: meta.targetRowKey,
    period_ym: periodYm,
    pipeline_scope: v.pipelineScope || "both",
    effect_mode: v.effectMode || "delta",
    source_kind: "legacy_backfill",
    leg_role: null,
    amount: round2(v.amount ?? 0),
    formula_expr: v.formulaExpr || "",
    semantic_formula: v.semanticFormula || "",
    title: sanitizeTitle_(v.title, "Existing forecast adjustment"),
    client_note: sanitizeClientNote_(v.clientNote || ""),
    internal_note: "",
    is_active: true,
    sort_order: idx,
    created_by: userEmail || "system",
    updated_by: userEmail || "system",
  }));

  const { error: insErr } = await supabase.from("pulse_cash_adjustment_items").insert(toInsert);
  if (insErr) throw new Error(`Failed promoting existing cash adjustment: ${insErr.message}`);
}

/**
 * Recompiles one or more `(targetRowKey, periodYm)` pairs from
 * `pulse_cash_adjustment_items` + `pulse_tax_bills` into `pulse_cash_adjustments`,
 * commits the pure-relational recalculation + outbound Sheet Bridge sync, and
 * invalidates PMA + Portal caches.
 */
export async function recompileClientCashCells({
  supabase = undefined,
  sbCtx = undefined,
  pairs = [],
  commitEngine = true,
} = {}) {
  const uniquePairs = [];
  const seen = new Set();
  for (const p of pairs || []) {
    const meta = resolveComposableCategoryMeta(p?.targetRowKey);
    const ym = String(p?.periodYm || "").trim();
    if (!meta || !YM_RE.test(ym)) continue;
    const k = `${meta.targetRowKey}::${ym}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniquePairs.push({ targetRowKey: meta.targetRowKey, periodYm: ym, meta });
  }
  if (uniquePairs.length === 0) return { changedCount: 0 };

  const [
    { tki, fyCalendar, bridgeFyCalendar },
    { tbStatus, rows: taxBillRows },
    schema8ef,
    schema9,
  ] = await Promise.all([
    loadFyCalendars_(supabase, sbCtx.clientId),
    fetchTaxBillRowsSafe_(supabase, sbCtx.clientId),
    checkPhase8efSchemaStatus(),
    checkPhase9FoundationSchemaStatus({ supabase }),
  ]);

  const { bridgeYmToColIdx, pulseYmToColIdx } = buildYmColLookups_(fyCalendar, bridgeFyCalendar);
  const currencySymbol = String(tki?.currency_symbol || "£").trim() || "£";
  const isTransfersMode = String(tki?.tax_payment_method || "Standard")
    .trim()
    .toLowerCase()
    .startsWith("transfer");

  const affectedRowNums = [
    ...new Set(uniquePairs.flatMap((p) => [p.meta.primaryAdjRow, p.meta.secondaryAdjRow])),
  ];
  const affectedYms = [...new Set(uniquePairs.map((p) => p.periodYm))];
  const affectedTargetKeys = [...new Set(uniquePairs.map((p) => p.targetRowKey))];

  const [itemsRes, existingAdjRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("target_row_key", affectedTargetKeys)
        .in("period_ym", affectedYms)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustments")
        .select(
          tbStatus.cashManagedColsReady
            ? "id, sheet_row_num, sheet_col_idx, period_ym, line_key, semantic_line_key, section_key, managed_by_tax_bills, managed_tax_bill_ids"
            : "id, sheet_row_num, sheet_col_idx, period_ym, line_key"
        )
        .eq("client_id", sbCtx.clientId)
        .in("sheet_row_num", affectedRowNums)
        .in("period_ym", affectedYms)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (itemsRes.error) throw new Error(`Failed loading items for compile: ${itemsRes.error.message}`);
  if (existingAdjRes.error) throw new Error(`Failed loading cash adjustments for compile: ${existingAdjRes.error.message}`);

  const allItems = itemsRes.data || [];
  const existingAdjs = existingAdjRes.data || [];

  const itemsByPair = new Map();
  for (const it of allItems) {
    const k = `${it.target_row_key}::${it.period_ym}`;
    if (!itemsByPair.has(k)) itemsByPair.set(k, []);
    itemsByPair.get(k).push(it);
  }
  const adjByRowYm = new Map();
  for (const ex of existingAdjs) {
    adjByRowYm.set(`${Number(ex.sheet_row_num)}::${String(ex.period_ym || "").trim()}`, ex);
  }

  // Compute tax bill plans only if VAT or Corp Tax rows are touched
  const needsVatPlan = affectedTargetKeys.includes("vat_adjustment") && taxBillRows.length > 0;
  const needsCtPlan = affectedTargetKeys.includes("corporation_tax_adjustment") && taxBillRows.length > 0;
  const vatPlan = needsVatPlan
    ? computeExpectedCashAdjustmentsForTaxType({
        taxType: "vat",
        bills: taxBillRows,
        isTransfersMode,
        fyCalendar,
        bridgeFyCalendar,
        existingAdjustments: existingAdjs,
      })
    : null;
  const ctPlan = needsCtPlan
    ? computeExpectedCashAdjustmentsForTaxType({
        taxType: "corp_tax",
        bills: taxBillRows,
        isTransfersMode,
        fyCalendar,
        bridgeFyCalendar,
        existingAdjustments: existingAdjs,
      })
    : null;

  const toUpsert = [];
  const toInsert = [];
  const toDeleteIds = [];

  const queueProjection = (rowNum, periodYm, proj) => {
    const ex = adjByRowYm.get(`${rowNum}::${periodYm}`);
    if (!proj) {
      if (ex?.id) toDeleteIds.push(ex.id);
      return;
    }
    const rec = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      sheet_row_num: proj.sheet_row_num,
      sheet_col_idx: proj.sheet_col_idx,
      period_ym: proj.period_ym,
      line_key: ex?.line_key || proj.line_key,
      ...(schema8ef?.cashReady
        ? { section_key: proj.section_key, semantic_line_key: ex?.semantic_line_key || proj.semantic_line_key }
        : {}),
      formula: proj.formula,
      ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: proj.semantic_formula } : {}),
      numeric_value: proj.numeric_value,
      raw_value: proj.raw_value,
      cell_note: proj.cell_note,
      ...(tbStatus.cashManagedColsReady
        ? {
            managed_by_tax_bills: Boolean(proj.managed_by_tax_bills),
            managed_tax_bill_ids: Array.isArray(proj.managed_tax_bill_ids)
              ? proj.managed_tax_bill_ids
              : [],
          }
        : {}),
    };
    if (ex?.id) toUpsert.push({ id: ex.id, ...rec });
    else toInsert.push(rec);
  };

  for (const { targetRowKey, periodYm, meta } of uniquePairs) {
    const pairItems = itemsByPair.get(`${targetRowKey}::${periodYm}`) || [];
    const taxBillDesired =
      targetRowKey === "vat_adjustment"
        ? vatPlan?.desiredByYm?.get(periodYm) || null
        : targetRowKey === "corporation_tax_adjustment"
          ? ctPlan?.desiredByYm?.get(periodYm) || null
          : null;

    const compiled = compileCategoryMonthProjection({
      targetRowKey,
      periodYm,
      activeItems: pairItems,
      taxBillDesired,
      bridgeColIdx: bridgeYmToColIdx.get(periodYm) ?? null,
      pulseColIdx: pulseYmToColIdx.get(periodYm) ?? null,
      currencySymbol,
    });

    queueProjection(meta.primaryAdjRow, periodYm, compiled.primary);
    queueProjection(meta.secondaryAdjRow, periodYm, compiled.secondary);
  }

  let committedCompileViaRpc = false;
  if (
    (toDeleteIds.length > 0 || toUpsert.length > 0 || toInsert.length > 0) &&
    typeof supabase.rpc === "function"
  ) {
    const rpcRes = await supabase.rpc("compile_client_cash_cells_tx", {
      p_client_id: sbCtx.clientId,
      p_delete_ids: toDeleteIds,
      p_upserts: toUpsert,
      p_inserts: toInsert,
    });
    if (!rpcRes?.error && rpcRes?.data?.ok) {
      committedCompileViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed compiling cash adjustments atomically: ${rpcRes.error.message}`);
    }
  }

  if (!committedCompileViaRpc) {
    if (toDeleteIds.length > 0) {
      const { error } = await supabase
        .from("pulse_cash_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteIds);
      if (error) throw new Error(`Failed clearing compiled cash adjustments: ${error.message}`);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase
        .from("pulse_cash_adjustments")
        .upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating compiled cash adjustments: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_cash_adjustments").insert(toInsert);
      if (error) throw new Error(`Failed inserting compiled cash adjustments: ${error.message}`);
    }
  }

  if (commitEngine) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
      notesChangedTabs: ["Cash"],
      allowClearAllNotesTabs: ["Cash"],
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });

    const resolvedCleanId = unwrapSheetId(sbCtx.clientSheetId || "");
    if (resolvedCleanId) {
      const cacheKey = `pma_cash_${resolvedCleanId}`;
      memoryCache.del(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey).catch(() => {});
    }
    await invalidatePmaClientCache(resolvedCleanId || sbCtx.clientId, sbCtx.masterSheetId, [
      "cash",
      "views",
      "dashboard",
    ]).catch(() => {});
  }

  return {
    changedCount: toDeleteIds.length + toUpsert.length + toInsert.length,
  };
}

async function assertSchemaReady_(supabase) {
  const status = await checkCashAdjustmentsSchemaStatus(supabase);
  if (!status.schemaReady) {
    throw new Error(
      "Composable cash adjustments database migration (0056) has not been applied yet."
    );
  }
  return status;
}

async function ensureSingleActivePinConstraint_(
  supabase,
  clientId,
  targetRowKey,
  periodYm,
  excludeItemId = null
) {
  let q = supabase
    .from("pulse_cash_adjustment_items")
    .select("id, title, effect_mode")
    .eq("client_id", clientId)
    .eq("target_row_key", targetRowKey)
    .eq("period_ym", periodYm)
    .eq("is_active", true)
    .in("effect_mode", ["pin_total", "recon_pin"])
    .limit(5);
  if (excludeItemId) {
    q = q.neq("id", excludeItemId);
  }
  const { data } = await q;
  if (Array.isArray(data) && data.length > 0) {
    throw new Error(
      `Only one active pinned total is allowed per category and month. Edit or disable "${data[0].title}" first.`
    );
  }
}

function logCashAdjActivity_(sbCtx, userEmail, action, summary, details = {}) {
  logPmaActivity(null, {
    clientName: sbCtx.clientName || "Client",
    category: "CASHFLOW",
    action,
    summary,
    details,
    userEmail: userEmail || "PMA User",
  }).catch(() => {});
}

// ============================================================================
// MUTATIONS
// ============================================================================

export async function saveOneOffCashAdjustment({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  payload = /** @type {Record<string, any>} */ ({}),
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  const schemaStatus = await assertSchemaReady_(supabase);
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });

  const meta = assertValidCategory_(payload.targetRowKey || payload.categoryKey);
  const expectedDateYmdInput = normalizeOptionalYmd_(payload.expectedDateYmd, "Expected date");
  const periodYm = expectedDateYmdInput
    ? expectedDateYmdInput.slice(0, 7)
    : assertValidYm_(payload.periodYm || payload.monthKey, "Month");
  const expectedDateYmd = expectedDateYmdInput || computeDateForYmAndDom_(periodYm, 15);
  const { dbPipelineScope, scenarioScopeMeta } = splitScopeForDb_(payload.pipelineScope);
  if (scenarioScopeMeta === "nb_only" && !schemaStatus.itemsMetadataReady) {
    throw new Error("Scenario scope 'Including new business only' requires database migration 0057.");
  }
  const rawEffectMode = VALID_EFFECT_MODES.has(String(payload.effectMode || "delta"))
    ? String(payload.effectMode || "delta")
    : "delta";
  const effectMode = scenarioScopeMeta === "nb_only" ? "delta" : rawEffectMode;
  const amount = assertFiniteBoundedAmount_(payload.amount, "Amount");
  const title = sanitizeTitle_(payload.title, `${meta.label} adjustment`);
  const clientNote = sanitizeClientNote_(payload.clientNote);
  const internalNote = sanitizeInternalNote_(payload.internalNote);
  const isActive = payload.isActive !== false;
  const rawId = String(payload.id || "").trim();
  const isLegacyId = rawId.startsWith("legacy_");
  let existingDbId = rawId && !isLegacyId ? rawId : "";

  const affectedPairs = [{ targetRowKey: meta.targetRowKey, periodYm }];

  if (isLegacyId) {
    const legacyRawId = rawId.slice("legacy_".length);
    const { data: legacyRow, error: lErr } = await supabase
      .from("pulse_cash_adjustments")
      .select("id, sheet_row_num, period_ym")
      .eq("client_id", sbCtx.clientId)
      .eq("id", legacyRawId)
      .maybeSingle();
    if (lErr) throw new Error(`Failed loading legacy adjustment: ${lErr.message}`);
    const oldMeta = legacyRow?.sheet_row_num ? resolveComposableCategoryMeta(Number(legacyRow.sheet_row_num)) : null;
    const oldYm = String(legacyRow?.period_ym || "").trim();
    if (oldMeta && YM_RE.test(oldYm)) {
      await ensureLegacyCellPromoted_(supabase, sbCtx, oldMeta.targetRowKey, oldYm, userEmail);
      affectedPairs.push({ targetRowKey: oldMeta.targetRowKey, periodYm: oldYm });
    }
    if (!oldMeta || oldMeta.targetRowKey !== meta.targetRowKey || oldYm !== periodYm) {
      await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, periodYm, userEmail);
    }
    if (oldMeta && YM_RE.test(oldYm)) {
      const { data: promotedItems, error: pErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .select("id")
        .eq("client_id", sbCtx.clientId)
        .eq("target_row_key", oldMeta.targetRowKey)
        .eq("period_ym", oldYm)
        .eq("source_kind", "legacy_backfill")
        .order("is_active", { ascending: false })
        .order("sort_order", { ascending: true })
        .limit(1);
      if (pErr) throw new Error(`Failed resolving promoted legacy adjustment: ${pErr.message}`);
      if (promotedItems?.[0]?.id) {
        existingDbId = promotedItems[0].id;
      }
    }
  } else if (!existingDbId) {
    // Promote any unmigrated legacy cell before inserting a new item
    await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, periodYm, userEmail);
  }

  let savedRow = null;
  if (existingDbId) {
    const { data: prev, error: prevErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", existingDbId)
      .maybeSingle();
    if (prevErr) throw new Error(`Failed loading adjustment: ${prevErr.message}`);
    if (!prev?.id) throw new Error("Adjustment not found.");

    if (isActive && (effectMode === "pin_total" || effectMode === "recon_pin")) {
      await ensureSingleActivePinConstraint_(
        supabase,
        sbCtx.clientId,
        meta.targetRowKey,
        periodYm,
        prev.id
      );
    }

    affectedPairs.push({ targetRowKey: prev.target_row_key, periodYm: prev.period_ym });

    const prevMeta =
      prev.metadata && typeof prev.metadata === "object" && !Array.isArray(prev.metadata)
        ? { ...prev.metadata }
        : {};
    prevMeta.expectedDateYmd = expectedDateYmd;
    if (scenarioScopeMeta) {
      prevMeta.scenarioScope = scenarioScopeMeta;
    } else {
      delete prevMeta.scenarioScope;
    }

    const updatePayload = {
      target_row_key: meta.targetRowKey,
      period_ym: periodYm,
      pipeline_scope: dbPipelineScope,
      effect_mode: effectMode,
      amount,
      title,
      client_note: clientNote,
      internal_note: internalNote,
      is_active: isActive,
      updated_by: userEmail || "PMA User",
      ...(schemaStatus.itemsMetadataReady ? { metadata: prevMeta } : {}),
    };

    const { data: upd, error: updErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update(updatePayload)
      .eq("client_id", sbCtx.clientId)
      .eq("id", prev.id)
      .select("*")
      .single();
    if (updErr) throw new Error(`Failed updating adjustment: ${updErr.message}`);
    savedRow = upd;
  } else {
    if (isActive && (effectMode === "pin_total" || effectMode === "recon_pin")) {
      await ensureSingleActivePinConstraint_(supabase, sbCtx.clientId, meta.targetRowKey, periodYm);
    }
    const nextMeta = {
      expectedDateYmd,
      ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
    };
    const { data: ins, error: insErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        schedule_id: null,
        target_row_key: meta.targetRowKey,
        period_ym: periodYm,
        pipeline_scope: dbPipelineScope,
        effect_mode: effectMode,
        source_kind: "manual",
        leg_role: null,
        amount,
        formula_expr: "",
        semantic_formula: "",
        title,
        client_note: clientNote,
        internal_note: internalNote,
        is_active: isActive,
        sort_order: 10,
        created_by: userEmail || "PMA User",
        updated_by: userEmail || "PMA User",
        ...(schemaStatus.itemsMetadataReady ? { metadata: nextMeta } : {}),
      })
      .select("*")
      .single();
    if (insErr) throw new Error(`Failed creating adjustment: ${insErr.message}`);
    savedRow = ins;
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs });
  logCashAdjActivity_(
    sbCtx,
    userEmail,
    existingDbId ? "CASH_ADJUSTMENT_UPDATED" : "CASH_ADJUSTMENT_CREATED",
    `${existingDbId ? "Updated" : "Added"} cashflow adjustment "${title}" (${meta.label}, ${formatPulseDateDmy(expectedDateYmd)})`,
    { targetRowKey: meta.targetRowKey, periodYm, expectedDateYmd, amount, effectMode, pipelineScope: scenarioScopeMeta || dbPipelineScope }
  );

  return {
    success: true,
    item: normalizeDbItem_(savedRow),
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

export async function saveTimingShiftCashAdjustment({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  payload = /** @type {Record<string, any>} */ ({}),
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  const schemaStatus = await assertSchemaReady_(supabase);
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });

  const meta = assertValidCategory_(payload.targetRowKey || payload.categoryKey);
  const fromDateInput = normalizeOptionalYmd_(payload.fromDateYmd, "Move from date");
  const toDateInput = normalizeOptionalYmd_(payload.toDateYmd, "Move to date");
  const fromYm = fromDateInput ? fromDateInput.slice(0, 7) : assertValidYm_(payload.fromYm, "Move from month");
  const toYm = toDateInput ? toDateInput.slice(0, 7) : assertValidYm_(payload.toYm, "Move to month");
  const fromDateYmd = fromDateInput || computeDateForYmAndDom_(fromYm, 15);
  const toDateYmd = toDateInput || computeDateForYmAndDom_(toYm, 15);
  if (fromDateYmd === toDateYmd) {
    throw new Error(
      fromDateInput || toDateInput
        ? "Move from date and move to date must be different."
        : "Move from month and move to month must be different."
    );
  }
  const absAmount = Math.abs(assertFiniteBoundedAmount_(payload.amount, "Shift amount"));
  if (absAmount < 0.01) {
    throw new Error("Shift amount must be greater than zero.");
  }
  // `shiftDirection`: 'inflow' delays/moves cash receipt (from: -amt, to: +amt)
  // `outflow` delays/moves cash payment (from: +amt, to: -amt)
  const shiftDirection = String(payload.shiftDirection || meta.defaultDirection || "inflow").toLowerCase();
  const fromAmount = shiftDirection === "outflow" ? round2(absAmount) : round2(-absAmount);
  const toAmount = round2(-fromAmount);
  const { dbPipelineScope, scenarioScopeMeta } = splitScopeForDb_(payload.pipelineScope);
  if (scenarioScopeMeta === "nb_only" && !schemaStatus.itemsMetadataReady) {
    throw new Error("Scenario scope 'Including new business only' requires database migration 0057.");
  }
  const title = sanitizeTitle_(payload.title, `${meta.label} timing shift`);
  const clientNote = sanitizeClientNote_(payload.clientNote);
  const internalNote = sanitizeInternalNote_(payload.internalNote);
  const isActive = payload.isActive !== false;
  const existingScheduleId = String(payload.scheduleId || "").trim();

  const affectedPairs = [{ targetRowKey: meta.targetRowKey, periodYm: fromYm }];
  if (toYm !== fromYm) {
    affectedPairs.push({ targetRowKey: meta.targetRowKey, periodYm: toYm });
  }

  // Auto-promote unmigrated legacy cells on both legs (deduped for intra-month shifts)
  await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, fromYm, userEmail);
  if (toYm !== fromYm) {
    await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, toYm, userEmail);
  }

  const schedMeta = {
    shiftDirection,
    fromDateYmd,
    toDateYmd,
    ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
  };

  if (existingScheduleId) {
    const { data: oldItems } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym")
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", existingScheduleId)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const oi of oldItems || []) {
      affectedPairs.push({ targetRowKey: oi.target_row_key, periodYm: oi.period_ym });
    }
  }

  const fromLegMeta = {
    expectedDateYmd: fromDateYmd,
    ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
  };
  const toLegMeta = {
    expectedDateYmd: toDateYmd,
    ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
  };

  const shiftSchedRow = {
    ...(existingScheduleId ? {} : { client_id: sbCtx.clientId, client_name: sbCtx.clientName || "", schedule_type: "timing_shift", frequency: "once", created_by: userEmail || "PMA User" }),
    target_row_key: meta.targetRowKey,
    title,
    pipeline_scope: dbPipelineScope,
    start_ym: fromYm,
    end_ym: toYm,
    default_amount: absAmount,
    total_amount: 0,
    client_note: clientNote,
    internal_note: internalNote,
    is_active: isActive,
    metadata: schedMeta,
    updated_by: userEmail || "PMA User",
  };

  const buildShiftLegRows_ = (schedId) => [
    {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: schedId,
      target_row_key: meta.targetRowKey,
      period_ym: fromYm,
      pipeline_scope: dbPipelineScope,
      effect_mode: "delta",
      source_kind: "timing_shift",
      leg_role: "shift_from",
      amount: fromAmount,
      formula_expr: "",
      semantic_formula: "",
      title: `${title} (shifted to ${formatPulseDateDmy(toDateYmd)})`,
      client_note: clientNote,
      internal_note: internalNote,
      is_active: isActive,
      sort_order: 20,
      created_by: userEmail || "PMA User",
      updated_by: userEmail || "PMA User",
      ...(schemaStatus.itemsMetadataReady ? { metadata: fromLegMeta } : {}),
    },
    {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: schedId,
      target_row_key: meta.targetRowKey,
      period_ym: toYm,
      pipeline_scope: dbPipelineScope,
      effect_mode: "delta",
      source_kind: "timing_shift",
      leg_role: "shift_to",
      amount: toAmount,
      formula_expr: "",
      semantic_formula: "",
      title: `${title} (shifted from ${formatPulseDateDmy(fromDateYmd)})`,
      client_note: clientNote,
      internal_note: internalNote,
      is_active: isActive,
      sort_order: 21,
      created_by: userEmail || "PMA User",
      updated_by: userEmail || "PMA User",
      ...(schemaStatus.itemsMetadataReady ? { metadata: toLegMeta } : {}),
    },
  ];

  let scheduleRow = null;
  let savedShiftViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("save_cash_adjustment_schedule_tx", {
      p_client_id: sbCtx.clientId,
      p_mode: "upsert_replace_items",
      p_schedule_id: existingScheduleId || null,
      p_schedule_row: shiftSchedRow,
      p_item_rows: buildShiftLegRows_(existingScheduleId || null),
      p_is_active: isActive,
      p_updated_by: userEmail || "PMA User",
    });
    if (!rpcRes?.error && rpcRes?.data?.schedule) {
      scheduleRow = rpcRes.data.schedule;
      savedShiftViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed saving timing shift atomically: ${rpcRes.error.message}`);
    }
  }

  if (!savedShiftViaRpc) {
    if (existingScheduleId) {
      const { data: updSched, error: uErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .update({
          target_row_key: meta.targetRowKey,
          title,
          pipeline_scope: dbPipelineScope,
          start_ym: fromYm,
          end_ym: toYm,
          default_amount: absAmount,
          total_amount: 0,
          client_note: clientNote,
          internal_note: internalNote,
          is_active: isActive,
          metadata: schedMeta,
          updated_by: userEmail || "PMA User",
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", existingScheduleId)
        .select("*")
        .single();
      if (uErr) throw new Error(`Failed updating timing shift: ${uErr.message}`);
      scheduleRow = updSched;

      const { data: prevLegs, error: prevLegsErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", existingScheduleId)
        .limit(1000);
      if (prevLegsErr) throw new Error(`Failed reading prior timing shift legs: ${prevLegsErr.message}`);
      const { error: delLegsErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", existingScheduleId);
      if (delLegsErr) throw new Error(`Failed deleting prior timing shift legs: ${delLegsErr.message}`);
      scheduleRow._prevLegsBackup = prevLegs || [];
    } else {
      const { data: insSched, error: sErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          schedule_type: "timing_shift",
          target_row_key: meta.targetRowKey,
          title,
          pipeline_scope: dbPipelineScope,
          frequency: "once",
          start_ym: fromYm,
          end_ym: toYm,
          default_amount: absAmount,
          total_amount: 0,
          client_note: clientNote,
          internal_note: internalNote,
          is_active: isActive,
          metadata: schedMeta,
          created_by: userEmail || "PMA User",
          updated_by: userEmail || "PMA User",
        })
        .select("*")
        .single();
      if (sErr) throw new Error(`Failed creating timing shift: ${sErr.message}`);
      scheduleRow = insSched;
    }

    const legRows = buildShiftLegRows_(scheduleRow.id);
    const prevLegsBackup = scheduleRow._prevLegsBackup;
    delete scheduleRow._prevLegsBackup;
    const { error: legsErr } = await supabase.from("pulse_cash_adjustment_items").insert(legRows);
    if (legsErr) {
      const rollbackErrs = [];
      if (Array.isArray(prevLegsBackup) && prevLegsBackup.length > 0) {
        const { error: rbErr } = await supabase.from("pulse_cash_adjustment_items").insert(prevLegsBackup);
        if (rbErr) {
          console.error("[cashAdjustmentsService] Rollback insert timing shift legs failed:", rbErr.message);
          rollbackErrs.push(rbErr.message);
        }
      }
      const rbSuffix = rollbackErrs.length > 0 ? ` (rollback failed: ${rollbackErrs.join("; ")})` : "";
      throw new Error(`Failed inserting timing shift legs: ${legsErr.message}${rbSuffix}`);
    }
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs });
  logCashAdjActivity_(
    sbCtx,
    userEmail,
    "CASH_TIMING_SHIFT_SAVED",
    `Saved timing shift "${title}" (${meta.label}: ${formatPulseDateDmy(fromDateYmd)} -> ${formatPulseDateDmy(toDateYmd)}, ${absAmount})`,
    { scheduleId: scheduleRow.id, fromYm, toYm, fromDateYmd, toDateYmd, absAmount, shiftDirection, pipelineScope: scenarioScopeMeta || dbPipelineScope }
  );

  return {
    success: true,
    schedule: normalizeDbSchedule_(scheduleRow),
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

export async function saveRecurringCashAdjustment({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  payload = /** @type {Record<string, any>} */ ({}),
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  const schemaStatus = await assertSchemaReady_(supabase);
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });

  const meta = assertValidCategory_(payload.targetRowKey || payload.categoryKey);
  const frequency = VALID_FREQUENCIES.has(String(payload.frequency || "monthly"))
    ? String(payload.frequency || "monthly")
    : "monthly";
  const startYm = assertValidYm_(payload.startYm, "Start month");
  const endYm = assertValidYm_(payload.endYm || payload.startYm, "End month");
  const dayOfMonth = normalizeDayOfMonth_(payload.dayOfMonth, 15);
  const defaultAmount = assertFiniteBoundedAmount_(payload.amount ?? payload.defaultAmount, "Amount");
  const { dbPipelineScope, scenarioScopeMeta } = splitScopeForDb_(payload.pipelineScope);
  if (scenarioScopeMeta === "nb_only" && !schemaStatus.itemsMetadataReady) {
    throw new Error("Scenario scope 'Including new business only' requires database migration 0057.");
  }
  const title = sanitizeTitle_(payload.title, `${meta.label} recurring adjustment`);
  const clientNote = sanitizeClientNote_(payload.clientNote);
  const internalNote = sanitizeInternalNote_(payload.internalNote);
  const isActive = payload.isActive !== false;
  const existingScheduleId = String(payload.scheduleId || "").trim();

  const months = generateScheduleMonths({ startYm, endYm, frequency, maxOccurrences: 60 });
  if (months.length === 0) {
    throw new Error("End month must be on or after start month.");
  }

  const affectedPairs = months.map((ym) => ({ targetRowKey: meta.targetRowKey, periodYm: ym }));
  for (const ym of months) {
    await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, ym, userEmail);
  }

  const totalAmount = round2(defaultAmount * months.length);
  const schedMeta = {
    dayOfMonth,
    ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
  };
  let scheduleRow = null;

  if (existingScheduleId) {
    const { data: oldItems } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym")
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", existingScheduleId)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const oi of oldItems || []) {
      affectedPairs.push({ targetRowKey: oi.target_row_key, periodYm: oi.period_ym });
    }
  }

  const buildRecurringItemRows_ = (schedId) =>
    months.map((ym, idx) => ({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: schedId,
      target_row_key: meta.targetRowKey,
      period_ym: ym,
      pipeline_scope: dbPipelineScope,
      effect_mode: "delta",
      source_kind: "recurring",
      leg_role: "instalment",
      amount: defaultAmount,
      formula_expr: "",
      semantic_formula: "",
      title,
      client_note: clientNote,
      internal_note: internalNote,
      is_active: isActive,
      sort_order: 30 + idx,
      created_by: userEmail || "PMA User",
      updated_by: userEmail || "PMA User",
      ...(schemaStatus.itemsMetadataReady
        ? {
            metadata: {
              expectedDateYmd: computeDateForYmAndDom_(ym, dayOfMonth),
              dayOfMonth,
              ...(scenarioScopeMeta ? { scenarioScope: scenarioScopeMeta } : {}),
            },
          }
        : {}),
    }));

  const recSchedRow = {
    ...(existingScheduleId ? {} : { client_id: sbCtx.clientId, client_name: sbCtx.clientName || "", schedule_type: "recurring", created_by: userEmail || "PMA User" }),
    target_row_key: meta.targetRowKey,
    title,
    pipeline_scope: dbPipelineScope,
    frequency,
    start_ym: startYm,
    end_ym: endYm,
    default_amount: defaultAmount,
    total_amount: totalAmount,
    client_note: clientNote,
    internal_note: internalNote,
    is_active: isActive,
    metadata: schedMeta,
    updated_by: userEmail || "PMA User",
  };

  let savedRecViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("save_cash_adjustment_schedule_tx", {
      p_client_id: sbCtx.clientId,
      p_mode: "upsert_replace_items",
      p_schedule_id: existingScheduleId || null,
      p_schedule_row: recSchedRow,
      p_item_rows: buildRecurringItemRows_(existingScheduleId || null),
      p_is_active: isActive,
      p_updated_by: userEmail || "PMA User",
    });
    if (!rpcRes?.error && rpcRes?.data?.schedule) {
      scheduleRow = rpcRes.data.schedule;
      savedRecViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed saving recurring adjustment atomically: ${rpcRes.error.message}`);
    }
  }

  if (!savedRecViaRpc) {
    if (existingScheduleId) {
      const { data: updSched, error: uErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .update({
          target_row_key: meta.targetRowKey,
          title,
          pipeline_scope: dbPipelineScope,
          frequency,
          start_ym: startYm,
          end_ym: endYm,
          default_amount: defaultAmount,
          total_amount: totalAmount,
          client_note: clientNote,
          internal_note: internalNote,
          is_active: isActive,
          metadata: schedMeta,
          updated_by: userEmail || "PMA User",
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", existingScheduleId)
        .select("*")
        .single();
      if (uErr) throw new Error(`Failed updating recurring adjustment: ${uErr.message}`);
      scheduleRow = updSched;

      const { data: prevRecItems, error: prevRecErr } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_cash_adjustment_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("schedule_id", existingScheduleId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (prevRecErr) throw new Error(`Failed reading prior recurring occurrences: ${prevRecErr.message}`);
      const { error: delRecErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", existingScheduleId);
      if (delRecErr) throw new Error(`Failed deleting prior recurring occurrences: ${delRecErr.message}`);
      scheduleRow._prevItemsBackup = prevRecItems || [];
    } else {
      const { data: insSched, error: sErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          schedule_type: "recurring",
          target_row_key: meta.targetRowKey,
          title,
          pipeline_scope: dbPipelineScope,
          frequency,
          start_ym: startYm,
          end_ym: endYm,
          default_amount: defaultAmount,
          total_amount: totalAmount,
          client_note: clientNote,
          internal_note: internalNote,
          is_active: isActive,
          metadata: schedMeta,
          created_by: userEmail || "PMA User",
          updated_by: userEmail || "PMA User",
        })
        .select("*")
        .single();
      if (sErr) throw new Error(`Failed creating recurring adjustment: ${sErr.message}`);
      scheduleRow = insSched;
    }

    const itemRows = buildRecurringItemRows_(scheduleRow.id);
    const prevItemsBackup = scheduleRow._prevItemsBackup;
    delete scheduleRow._prevItemsBackup;
    const { error: insErr } = await supabase.from("pulse_cash_adjustment_items").insert(itemRows);
    if (insErr) {
      const rollbackErrs = [];
      if (Array.isArray(prevItemsBackup) && prevItemsBackup.length > 0) {
        for (let i = 0; i < prevItemsBackup.length; i += 200) {
          const { error: rbErr } = await supabase.from("pulse_cash_adjustment_items").insert(prevItemsBackup.slice(i, i + 200));
          if (rbErr) {
            console.error(`[cashAdjustmentsService] Rollback insert recurring chunk ${i} failed:`, rbErr.message);
            rollbackErrs.push(`chunk ${i}: ${rbErr.message}`);
          }
        }
      }
      const rbSuffix = rollbackErrs.length > 0 ? ` (rollback failed: ${rollbackErrs.join("; ")})` : "";
      throw new Error(`Failed creating recurring occurrences: ${insErr.message}${rbSuffix}`);
    }
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs });
  logCashAdjActivity_(
    sbCtx,
    userEmail,
    "CASH_RECURRING_SAVED",
    `Saved recurring adjustment "${title}" (${meta.label}, ${frequency}, ${months.length} months)`,
    { scheduleId: scheduleRow.id, startYm, endYm, frequency, defaultAmount }
  );

  return {
    success: true,
    schedule: normalizeDbSchedule_(scheduleRow),
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

export async function toggleCashAdjustmentActive({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  id = "",
  scheduleId = "",
  isActive = true,
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  await assertSchemaReady_(supabase);
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });
  const nextActive = Boolean(isActive);
  const affectedPairs = [];

  if (scheduleId) {
    const { data: items } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym")
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", scheduleId)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const it of items || []) {
      affectedPairs.push({ targetRowKey: it.target_row_key, periodYm: it.period_ym });
    }
    let toggledViaRpc = false;
    if (typeof supabase.rpc === "function") {
      const rpcRes = await supabase.rpc("save_cash_adjustment_schedule_tx", {
        p_client_id: sbCtx.clientId,
        p_mode: "toggle_active",
        p_schedule_id: scheduleId,
        p_schedule_row: null,
        p_item_rows: [],
        p_is_active: nextActive,
        p_updated_by: userEmail || "PMA User",
      });
      if (!rpcRes?.error && rpcRes?.data?.ok) {
        toggledViaRpc = true;
      } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
        throw new Error(`Failed updating adjustment schedule status atomically: ${rpcRes.error.message}`);
      }
    }
    if (!toggledViaRpc) {
      const { error: schedUpdErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .update({ is_active: nextActive, updated_by: userEmail || "PMA User" })
        .eq("client_id", sbCtx.clientId)
        .eq("id", scheduleId);
      if (schedUpdErr) {
        throw new Error(`Failed updating adjustment schedule status: ${schedUpdErr.message}`);
      }
      const { error: itemsUpdErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update({ is_active: nextActive, updated_by: userEmail || "PMA User" })
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", scheduleId);
      if (itemsUpdErr) {
        throw new Error(`Failed updating adjustment items status: ${itemsUpdErr.message}`);
      }
    }
  } else if (id && !String(id).startsWith("legacy_")) {
    const { data: target, error: fErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", id)
      .maybeSingle();
    if (fErr) throw new Error(`Failed loading adjustment: ${fErr.message}`);
    if (!target?.id) throw new Error("Adjustment not found.");

    if (nextActive && (target.effect_mode === "pin_total" || target.effect_mode === "recon_pin")) {
      await ensureSingleActivePinConstraint_(
        supabase,
        sbCtx.clientId,
        target.target_row_key,
        target.period_ym,
        target.id
      );
    }

    // Toggle both legs together for timing shifts so they stay balanced
    if (target.source_kind === "timing_shift" && target.schedule_id) {
      return await toggleCashAdjustmentActive({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        scheduleId: target.schedule_id,
        isActive: nextActive,
        userEmail,
      });
    }

    affectedPairs.push({ targetRowKey: target.target_row_key, periodYm: target.period_ym });
    const { error: uErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update({ is_active: nextActive, updated_by: userEmail || "PMA User" })
      .eq("client_id", sbCtx.clientId)
      .eq("id", target.id);
    if (uErr) throw new Error(`Failed toggling adjustment: ${uErr.message}`);
  } else {
    throw new Error("Adjustment id or scheduleId is required.");
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs });
  logCashAdjActivity_(
    sbCtx,
    userEmail,
    "CASH_ADJUSTMENT_TOGGLED",
    `${nextActive ? "Enabled" : "Paused"} cashflow adjustment`,
    { id, scheduleId, isActive: nextActive }
  );

  return {
    success: true,
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

export async function deleteCashAdjustment({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  id = "",
  scheduleId = "",
  deleteScope = "item",
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });
  const rawId = String(id || "").trim();
  const affectedPairs = [];

  // Allow deleting an unmigrated legacy pulse_cash_adjustments row cleanly
  if (rawId.startsWith("legacy_")) {
    const legacyId = rawId.slice("legacy_".length);
    const { data: legacyRow, error: lErr } = await supabase
      .from("pulse_cash_adjustments")
      .select("id, sheet_row_num, period_ym")
      .eq("client_id", sbCtx.clientId)
      .eq("id", legacyId)
      .maybeSingle();
    if (lErr) throw new Error(`Failed locating legacy adjustment: ${lErr.message}`);
    if (!legacyRow?.id) throw new Error("Adjustment not found.");
    const meta = resolveComposableCategoryMeta(Number(legacyRow.sheet_row_num));
    const { error: dErr } = await supabase
      .from("pulse_cash_adjustments")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", legacyRow.id);
    if (dErr) throw new Error(`Failed deleting legacy adjustment: ${dErr.message}`);
    if (meta && YM_RE.test(String(legacyRow.period_ym || ""))) {
      await recompileClientCashCells({
        supabase,
        sbCtx,
        pairs: [{ targetRowKey: meta.targetRowKey, periodYm: legacyRow.period_ym }],
      });
    } else {
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
        notesChangedTabs: ["Cash"],
        allowClearAllNotesTabs: ["Cash"],
        skipPrimaryRelationalInputsSync: true,
        deferComparisonRecompute: true,
      });
    }
    return {
      success: true,
      ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
    };
  }

  await assertSchemaReady_(supabase);

  if (scheduleId || deleteScope === "schedule") {
    const targetSchedId = String(scheduleId || "").trim();
    if (!targetSchedId) throw new Error("scheduleId is required.");
    const { data: items } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym")
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", targetSchedId)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const it of items || []) {
      affectedPairs.push({ targetRowKey: it.target_row_key, periodYm: it.period_ym });
    }
    let deletedViaRpc = false;
    if (typeof supabase.rpc === "function") {
      const rpcRes = await supabase.rpc("save_cash_adjustment_schedule_tx", {
        p_client_id: sbCtx.clientId,
        p_mode: "delete_schedule",
        p_schedule_id: targetSchedId,
        p_schedule_row: null,
        p_item_rows: [],
        p_is_active: false,
        p_updated_by: userEmail || "PMA User",
      });
      if (!rpcRes?.error && rpcRes?.data?.ok) {
        deletedViaRpc = true;
      } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
        throw new Error(`Failed deleting adjustment schedule atomically: ${rpcRes.error.message}`);
      }
    }
    if (!deletedViaRpc) {
      const { error: childDelErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("schedule_id", targetSchedId);
      if (childDelErr) throw new Error(`Failed deleting adjustment items: ${childDelErr.message}`);
      const { error: dErr } = await supabase
        .from("pulse_cash_adjustment_schedules")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", targetSchedId);
      if (dErr) throw new Error(`Failed deleting adjustment schedule: ${dErr.message}`);
    }
  } else if (rawId) {
    const { data: target, error: fErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", rawId)
      .maybeSingle();
    if (fErr) throw new Error(`Failed locating adjustment: ${fErr.message}`);
    if (!target?.id) throw new Error("Adjustment not found.");

    // Always delete both legs of a timing shift together so shifts stay zero-sum
    if (target.source_kind === "timing_shift" && target.schedule_id) {
      return await deleteCashAdjustment({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        scheduleId: target.schedule_id,
        deleteScope: "schedule",
        userEmail,
      });
    }

    affectedPairs.push({ targetRowKey: target.target_row_key, periodYm: target.period_ym });
    const { error: dErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", target.id);
    if (dErr) throw new Error(`Failed deleting adjustment: ${dErr.message}`);
  } else {
    throw new Error("Adjustment id or scheduleId is required.");
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs });
  logCashAdjActivity_(sbCtx, userEmail, "CASH_ADJUSTMENT_DELETED", "Deleted cashflow adjustment", {
    id: rawId,
    scheduleId,
  });

  return {
    success: true,
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

// ============================================================================
// PHASE 2: EOM RECON DECOUPLING (`recon_pin` & `recon_carryover`)
// ============================================================================

const SHORT_MONTH_NAMES_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatYmShortLabel_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return String(ym || "");
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return String(ym || "");
  return `${SHORT_MONTH_NAMES_[mo - 1]} ${m[1].slice(-2)}`;
}

function addOneMonthYm_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + 1, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function unwrapClientNoteTag_(raw = "") {
  const s = String(raw || "").trim();
  if (!s) return "";
  const fullMatch = /^\[Note:\s*([\s\S]*?)\]$/i.exec(s);
  if (fullMatch) return String(fullMatch[1] || "").trim();
  if (/\[Note:\s*[\s\S]*?\]/i.test(s) && !s.replace(/\[Note:\s*[\s\S]*?\]/gi, "").trim()) {
    const parts = [];
    const re = /\[Note:\s*([\s\S]*?)\]/gi;
    let m;
    while ((m = re.exec(s)) !== null) {
      const inner = String(m[1] || "").trim();
      if (inner) parts.push(inner);
    }
    return parts.join("; ");
  }
  return s;
}

const COMPILED_BULLET_LINE_RE_ = /^\s*•\s+.+:\s*(?:set to|[+-]?[£$€]|custom formula)/i;

/**
 * Splits a combined EoM recon note supporting both:
 *   1. `[Pulse internal]` / `[Internal]` markers (with optional `[Note: ...]` wrapper on client part)
 *   2. Legacy `CashflowReconTab` format (`<internal>\n[Note: <client>]` or `[Note: <client>]`)
 * so internal notes never leak into `client_note`.
 */
export function splitReconCombinedNote_(rawNote = "") {
  const str = String(rawNote || "").replace(/\r\n/g, "\n").trim();
  if (!str) return { clientNote: "", internalNote: "" };
  const markerRe = /(?:^|\n)\s*\[(?:pulse\s+internal|internal(?:\s+note)?)\s*:?\s*\]\s*/i;
  const match = markerRe.exec(str);
  if (match) {
    const clientPart = unwrapClientNoteTag_(str.slice(0, match.index).trim());
    const internalPart = str.slice(match.index + match[0].length).trim();
    return {
      clientNote: sanitizeClientNote_(clientPart),
      internalNote: sanitizeInternalNote_(internalPart),
    };
  }
  if (/\[Note:\s*[\s\S]*?\]/i.test(str)) {
    const clientParts = [];
    const noteRe = /\[Note:\s*([\s\S]*?)\]/gi;
    let nm;
    while ((nm = noteRe.exec(str)) !== null) {
      const inner = String(nm[1] || "").trim();
      if (inner) clientParts.push(inner);
    }
    const internalLines = str
      .replace(/\[Note:\s*[\s\S]*?\]/gi, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !COMPILED_BULLET_LINE_RE_.test(l));
    return {
      clientNote: sanitizeClientNote_(clientParts.join("; ")),
      internalNote: sanitizeInternalNote_(internalLines.join("\n")),
    };
  }
  return {
    clientNote: sanitizeClientNote_(str),
    internalNote: "",
  };
}

function isCarryoverItem_(item) {
  if (!item) return false;
  if (item.source_kind === "recon_carryover" || item.sourceKind === "recon_carryover") return true;
  if (
    (item.source_kind === "recon_override" || item.sourceKind === "recon_override") &&
    (item.effect_mode === "delta" || item.effectMode === "delta") &&
    /^carry-?over from\b/i.test(String(item.title || "").trim())
  ) {
    return true;
  }
  return false;
}

/**
 * Builds a lightweight map of active EoM carry-over items keyed by
 * `${targetRowKey}::${periodYm}` so CashflowReconTab can edit ONLY the
 * carry-over delta without touching unrelated M+1 forecast adjustments.
 */
export async function listClientCarryoverMap(supabase, clientId) {
  const map = Object.create(null);
  if (!supabase || !clientId) return map;
  try {
    const schema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (!schema.itemsTableReady) return map;
    const cols = schema.itemsMetadataReady
      ? "id, target_row_key, period_ym, amount, source_kind, effect_mode, title, client_note, internal_note, is_active, metadata"
      : "id, target_row_key, period_ym, amount, source_kind, effect_mode, title, client_note, internal_note, is_active";
    const { data, error } = await supabase
      .from("pulse_cash_adjustment_items")
      .select(cols)
      .eq("client_id", clientId)
      .eq("is_active", true)
      .in("source_kind", ["recon_carryover", "recon_override"])
      .limit(1000);
    if (error || !Array.isArray(data)) return map;

    const allRes = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym, amount, source_kind, effect_mode, title, is_active")
        .eq("client_id", clientId)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (allRes?.error) return map;
    const otherCountByPair = new Map();
    const otherSumByPair = new Map();
    for (const row of allRes?.data || []) {
      if (isCarryoverItem_(row)) continue;
      const pk = `${row.target_row_key}::${row.period_ym}`;
      otherCountByPair.set(pk, (otherCountByPair.get(pk) || 0) + 1);
      otherSumByPair.set(pk, round2((otherSumByPair.get(pk) || 0) + (Number(row.amount) || 0)));
    }

    for (const row of data) {
      if (!isCarryoverItem_(row)) continue;
      const pk = `${row.target_row_key}::${row.period_ym}`;
      if (isPrototypeKey_(row.target_row_key) || isPrototypeKey_(row.period_ym)) continue;
      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      map[pk] = {
        id: row.id,
        targetRowKey: row.target_row_key,
        periodYm: row.period_ym,
        amount: round2(row.amount ?? 0),
        title: row.title || "",
        clientNote: row.client_note || "",
        internalNote: row.internal_note || "",
        offsetMode: meta.offsetMode || "custom",
        sourcePeriodYm: meta.sourcePeriodYm || "",
        unreconciledCount: Array.isArray(meta.unreconciledFingerprints)
          ? meta.unreconciledFingerprints.length
          : 0,
        otherAdjustmentsCount: otherCountByPair.get(pk) || 0,
        otherAdjustmentsTotal: otherSumByPair.get(pk) || 0,
      };
    }
  } catch {
    return map;
  }
  return map;
}

/**
 * Upserts a closed-month bank reconciliation pin (`effect_mode = 'recon_pin'`,
 * `source_kind = 'recon_override'`), preserving pre-close forecast `delta` items
 * intact for variance attribution (marked superseded in read/UI payloads).
 *
 * Also cascades updated amounts to any linked `M+1` `recon_carryover` item whose
 * `metadata.sourcePeriodYm === periodYm && metadata.offsetMode === "linked"`.
 */
export async function upsertReconPinCashAdjustment({
  supabase = undefined,
  sbCtx = undefined,
  targetRowKey = undefined,
  periodYm = undefined,
  actualAmount = undefined,
  reconKind = "single_recon",
  note = undefined,
  metadata = {},
  userEmail = "system",
  commitEngine = true,
} = {}) {
  const schema = await checkCashAdjustmentsSchemaStatus(supabase);
  if (!schema.schemaReady) return { handled: false };

  const meta = assertValidCategory_(targetRowKey);
  const ym = assertValidYm_(periodYm);
  const amount = assertFiniteBoundedAmount_(actualAmount, "Reconciled amount");

  await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, ym, userEmail);

  // Deactivate any forecast `pin_total` on this pair; keep all `delta` items intact!
  const { error: deactPinErr } = await supabase
    .from("pulse_cash_adjustment_items")
    .update({ is_active: false, updated_by: userEmail || "system" })
    .eq("client_id", sbCtx.clientId)
    .eq("target_row_key", meta.targetRowKey)
    .eq("period_ym", ym)
    .eq("is_active", true)
    .eq("effect_mode", "pin_total");
  if (deactPinErr) {
    throw new Error(`Failed deactivating forecast pin adjustment: ${deactPinErr.message}`);
  }

  const { data: existingPins } = await supabase
    .from("pulse_cash_adjustment_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("target_row_key", meta.targetRowKey)
    .eq("period_ym", ym)
    .eq("effect_mode", "recon_pin")
    .limit(5);
  const existingPin = Array.isArray(existingPins) && existingPins.length > 0 ? existingPins[0] : null;

  const title =
    reconKind === "transfer_recon"
      ? "Bank reconciliation tax transfers"
      : "Bank reconciliation actual";
  const parsedNote = note !== undefined ? splitReconCombinedNote_(note) : null;
  const nextMeta = {
    ...(existingPin?.metadata && typeof existingPin.metadata === "object" ? existingPin.metadata : {}),
    ...(metadata && typeof metadata === "object" ? metadata : {}),
    reconKind,
  };

  let savedItem = null;
  if (existingPin?.id) {
    const patch = {
      amount,
      source_kind: "recon_override",
      pipeline_scope: "both",
      title,
      is_active: true,
      updated_by: userEmail || "system",
      ...(parsedNote
        ? { client_note: parsedNote.clientNote, internal_note: parsedNote.internalNote }
        : {}),
      ...(schema.itemsMetadataReady ? { metadata: nextMeta } : {}),
    };
    const { data: upd, error: uErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", existingPin.id)
      .select("*")
      .single();
    if (uErr) throw new Error(`Failed updating recon pin adjustment: ${uErr.message}`);
    savedItem = upd;
  } else {
    const insertRow = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: null,
      target_row_key: meta.targetRowKey,
      period_ym: ym,
      pipeline_scope: "both",
      effect_mode: "recon_pin",
      source_kind: "recon_override",
      leg_role: null,
      amount,
      formula_expr: "",
      semantic_formula: "",
      title,
      client_note: parsedNote ? parsedNote.clientNote : "",
      internal_note: parsedNote ? parsedNote.internalNote : "",
      is_active: true,
      sort_order: -50,
      created_by: userEmail || "system",
      updated_by: userEmail || "system",
      ...(schema.itemsMetadataReady ? { metadata: nextMeta } : {}),
    };
    const { data: ins, error: iErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .insert(insertRow)
      .select("*")
      .single();
    if (iErr) throw new Error(`Failed creating recon pin adjustment: ${iErr.message}`);
    savedItem = ins;
  }

  const affectedPairs = [{ targetRowKey: meta.targetRowKey, periodYm: ym }];

  // Cascade linked M+1 carry-over if present
  const nextYm = addOneMonthYm_(ym);
  if (nextYm && schema.itemsMetadataReady) {
    const { data: nextItems } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("target_row_key", meta.targetRowKey)
      .eq("period_ym", nextYm)
      .eq("is_active", true)
      .in("source_kind", ["recon_carryover", "recon_override"])
      .limit(10);
    for (const ni of nextItems || []) {
      const m = ni?.metadata && typeof ni.metadata === "object" ? ni.metadata : {};
      if (m.sourcePeriodYm === ym && m.offsetMode === "linked" && m.modelledBaseSnapshot !== undefined) {
        const baseSnap = Number(m.modelledBaseSnapshot) || 0;
        const permFx = Number(m.permanentFxImpact) || 0;
        const nextCarryAmt = round2(-(amount - baseSnap - permFx));
        const { error: carryUpdErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .update({
            amount: Math.abs(nextCarryAmt) < 0.005 ? 0 : nextCarryAmt,
            updated_by: userEmail || "system",
          })
          .eq("client_id", sbCtx.clientId)
          .eq("id", ni.id);
        if (carryUpdErr) {
          throw new Error(`Failed updating linked carry-over adjustment: ${carryUpdErr.message}`);
        }
        affectedPairs.push({ targetRowKey: meta.targetRowKey, periodYm: nextYm });
      }
    }
  }

  await recompileClientCashCells({ supabase, sbCtx, pairs: affectedPairs, commitEngine });
  return { handled: true, item: savedItem ? normalizeDbItem_(savedItem) : null, affectedPairs };
}

/**
 * Creates, updates, or clears an additive `M+1` carry-over adjustment item
 * (`source_kind = 'recon_carryover'`, `effect_mode = 'delta'`) without touching
 * any unrelated operational/manual/timing adjustments in `M+1`.
 */
export async function applyReconCarryoverCashAdjustment({
  supabase = undefined,
  sbCtx = undefined,
  targetRowKey = undefined,
  targetPeriodYm = undefined,
  nextPeriodYm = undefined,
  carryOverAmount = 0,
  clearOnly = false,
  offsetMode = "custom",
  nextNote = undefined,
  metadata = {},
  userEmail = "system",
  commitEngine = true,
} = {}) {
  const schema = await checkCashAdjustmentsSchemaStatus(supabase);
  if (!schema.schemaReady) return { handled: false };

  const meta = assertValidCategory_(targetRowKey);
  const cleanTargetYm = assertValidYm_(targetPeriodYm, "Target month");
  const cleanNextYm = assertValidYm_(nextPeriodYm, "Next month");
  const amount = clearOnly ? 0 : assertFiniteBoundedAmount_(carryOverAmount, "Carry-over amount");

  await ensureLegacyCellPromoted_(supabase, sbCtx, meta.targetRowKey, cleanNextYm, userEmail);

  const { data: existingRows } = await supabase
    .from("pulse_cash_adjustment_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("target_row_key", meta.targetRowKey)
    .eq("period_ym", cleanNextYm)
    .in("source_kind", ["recon_carryover", "recon_override"])
    .limit(20);
  const existingCarry = (existingRows || []).find((r) => isCarryoverItem_(r)) || null;

  if (clearOnly || Math.abs(amount) < 0.005) {
    if (existingCarry?.id) {
      const { error: delCarryErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", existingCarry.id);
      if (delCarryErr) {
        throw new Error(`Failed clearing carry-over adjustment: ${delCarryErr.message}`);
      }
    }
    await recompileClientCashCells({
      supabase,
      sbCtx,
      pairs: [{ targetRowKey: meta.targetRowKey, periodYm: cleanNextYm }],
      commitEngine,
    });
    return { handled: true, cleared: true, item: null };
  }

  const parsedNote = nextNote !== undefined ? splitReconCombinedNote_(nextNote) : null;
  const title = `Carry-over from ${formatYmShortLabel_(cleanTargetYm)} reconciliation`;
  const nextMeta = {
    ...(existingCarry?.metadata && typeof existingCarry.metadata === "object" ? existingCarry.metadata : {}),
    ...(metadata && typeof metadata === "object" ? metadata : {}),
    sourcePeriodYm: cleanTargetYm,
    offsetMode: offsetMode === "linked" ? "linked" : "custom",
  };
  const sourceKind = schema.itemsMetadataReady ? "recon_carryover" : "recon_override";

  let savedItem = null;
  if (existingCarry?.id) {
    const patch = {
      amount,
      source_kind: sourceKind,
      effect_mode: "delta",
      title,
      is_active: true,
      updated_by: userEmail || "system",
      ...(parsedNote
        ? { client_note: parsedNote.clientNote, internal_note: parsedNote.internalNote }
        : {}),
      ...(schema.itemsMetadataReady ? { metadata: nextMeta } : {}),
    };
    const { data: upd, error: uErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", existingCarry.id)
      .select("*")
      .single();
    if (uErr) throw new Error(`Failed updating recon carry-over: ${uErr.message}`);
    savedItem = upd;
  } else {
    const insertRow = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: null,
      target_row_key: meta.targetRowKey,
      period_ym: cleanNextYm,
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: sourceKind,
      leg_role: null,
      amount,
      formula_expr: "",
      semantic_formula: "",
      title,
      client_note: parsedNote ? parsedNote.clientNote : "",
      internal_note: parsedNote ? parsedNote.internalNote : "",
      is_active: true,
      sort_order: 20,
      created_by: userEmail || "system",
      updated_by: userEmail || "system",
      ...(schema.itemsMetadataReady ? { metadata: nextMeta } : {}),
    };
    const { data: ins, error: iErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .insert(insertRow)
      .select("*")
      .single();
    if (iErr) throw new Error(`Failed creating recon carry-over: ${iErr.message}`);
    savedItem = ins;
  }

  await recompileClientCashCells({
    supabase,
    sbCtx,
    pairs: [{ targetRowKey: meta.targetRowKey, periodYm: cleanNextYm }],
    commitEngine,
  });
  return { handled: true, cleared: false, item: savedItem ? normalizeDbItem_(savedItem) : null };
}

/**
 * Retires (deactivates) or partially reduces a `recon_carryover` adjustment
 * item — used by the one-click `stale_cash_recon_carryover` proactive alert action.
 */
export async function retireReconCarryoverAdjustment({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  itemId = "",
  newAmount = null,
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const supabase = getSupabaseAdmin();
  await assertSchemaReady_(supabase);
  const sbCtx = await resolveContextStrict_({ clientId, clientName, clientSheetId });
  const cleanId = String(itemId || "").trim();
  if (!cleanId) throw new Error("Carry-over adjustment id is required.");

  const { data: existing, error: fErr } = await supabase
    .from("pulse_cash_adjustment_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", cleanId)
    .maybeSingle();
  if (fErr) throw new Error(`Failed loading carry-over adjustment: ${fErr.message}`);
  if (!existing?.id) throw new Error("Carry-over adjustment not found.");
  if (!isCarryoverItem_(existing)) {
    throw new Error("Only reconciliation carry-over adjustments can be retired here.");
  }

  const isReducing = newAmount !== null && newAmount !== undefined && newAmount !== "";
  const patch = isReducing
    ? {
        amount: assertFiniteBoundedAmount_(newAmount, "Remaining carry-over amount"),
        updated_by: userEmail || "PMA User",
      }
    : {
        is_active: false,
        updated_by: userEmail || "PMA User",
      };

  const { error: uErr } = await supabase
    .from("pulse_cash_adjustment_items")
    .update(patch)
    .eq("client_id", sbCtx.clientId)
    .eq("id", existing.id);
  if (uErr) throw new Error(`Failed updating carry-over adjustment: ${uErr.message}`);

  await recompileClientCashCells({
    supabase,
    sbCtx,
    pairs: [{ targetRowKey: existing.target_row_key, periodYm: existing.period_ym }],
  });

  logCashAdjActivity_(
    sbCtx,
    userEmail,
    isReducing ? "CASH_CARRYOVER_REDUCED" : "CASH_CARRYOVER_RETIRED",
    isReducing
      ? `Reduced carry-over "${existing.title}" to ${round2(newAmount).toFixed(2)}`
      : `Retired cleared carry-over "${existing.title}"`,
    { itemId: existing.id, targetRowKey: existing.target_row_key, periodYm: existing.period_ym }
  );

  return {
    success: true,
    ...(await listClientCashAdjustments({ supabase, clientId: sbCtx.clientId, clientName: sbCtx.clientName })),
  };
}

/**
 * Builds a lightweight map of all active (non-`nb_only`) composable adjustment
 * stacks keyed by `${targetRowKey}::${periodYm}` so CashflowReconTab can
 * hydrate lossless notes and surface multi-item stack indicators additively.
 */
export async function listClientComposableReconMap(supabase, clientId) {
  const map = Object.create(null);
  if (!supabase || !clientId) return map;
  try {
    const schema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (!schema.itemsTableReady) return map;
    const cols = schema.itemsMetadataReady
      ? "id, schedule_id, target_row_key, period_ym, pipeline_scope, amount, source_kind, effect_mode, title, client_note, internal_note, is_active, sort_order, metadata"
      : "id, schedule_id, target_row_key, period_ym, pipeline_scope, amount, source_kind, effect_mode, title, client_note, internal_note, is_active, sort_order";
    const { data, error } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select(cols)
        .eq("client_id", clientId)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (error || !Array.isArray(data)) return map;

    const grouped = new Map();
    for (const row of data) {
      if (!row || row.is_active === false) continue;
      if (resolveEffectiveScenarioScope(row) === "nb_only") continue;
      const trk = String(row.target_row_key || "").trim();
      const ym = String(row.period_ym || "").trim();
      if (!trk || !YM_RE.test(ym) || isPrototypeKey_(trk) || isPrototypeKey_(ym)) continue;
      const pk = `${trk}::${ym}`;
      if (!grouped.has(pk)) grouped.set(pk, []);
      grouped.get(pk).push(row);
    }

    const protectedKinds = new Set(["recon_carryover", "timing_shift", "recurring", "commission_auto"]);
    for (const [pk, rows] of grouped.entries()) {
      rows.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
      const reconPinItem = rows.find((it) => String(it.effect_mode || "delta") === "recon_pin") || null;
      const carryoverItem = rows.find((it) => isCarryoverItem_(it)) || null;
      const primaryNoteItem = reconPinItem || carryoverItem || rows[0] || null;
      const [targetRowKey, periodYm] = pk.split("::");
      const items = rows.map((it) => ({
        id: it.id,
        title: it.title || "Forecast adjustment",
        amount: round2(it.amount ?? 0),
        effectMode: it.effect_mode || "delta",
        sourceKind: it.source_kind || "manual",
        pipelineScope: it.pipeline_scope || "both",
        scheduleId: it.schedule_id || null,
        clientNote: it.client_note || "",
        internalNote: it.internal_note || "",
        supersededByRecon: Boolean(
          reconPinItem && it !== reconPinItem && String(it.effect_mode || "delta") !== "recon_pin"
        ),
      }));
      map[pk] = {
        targetRowKey,
        periodYm,
        activeCount: items.filter((it) => !it.supersededByRecon).length,
        totalStackCount: items.length,
        hasReconPin: Boolean(reconPinItem),
        hasProtectedItems: rows.some(
          (it) => Boolean(it.schedule_id) || protectedKinds.has(String(it.source_kind || ""))
        ),
        primaryClientNote: primaryNoteItem?.client_note || "",
        primaryInternalNote: primaryNoteItem?.internal_note || "",
        items,
      };
    }
  } catch {
    return map;
  }
  return map;
}

/**
 * Mirrors a direct `saveCashflowReconCellsDirect` cell write on a composable
 * Cash adjustment row into `pulse_cash_adjustment_items` so L10 compiler
 * equivalence stays green across legacy & direct recon edits.
 */
export async function syncDirectReconCellToComposable_({
  supabase = undefined,
  sbCtx = undefined,
  rowNum = undefined,
  periodYm = undefined,
  rawFormula = "",
  compiledSemanticFormula = "",
  numericValue = null,
  cellNote = undefined,
  formulaSpec = null,
  isNoteOnly = false,
  userEmail = "eom_recon",
} = {}) {
  const schema = await checkCashAdjustmentsSchemaStatus(supabase);
  if (!schema.schemaReady) return { handled: false };
  const meta = resolveComposableCategoryMeta(Number(rowNum));
  if (!meta || !YM_RE.test(String(periodYm || "").trim())) return { handled: false };

  const ym = String(periodYm).trim();
  const scope = Number(rowNum) === meta.secondaryAdjRow ? "incl_only" : "both";
  const preserveExplicitSemantic_ = async () => {
    const sem = String(compiledSemanticFormula || "").trim();
    if (!sem.startsWith("=")) return;
    const { error: semErr } = await supabase
      .from("pulse_cash_adjustments")
      .update({ semantic_formula: sem })
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", Number(rowNum))
      .eq("period_ym", ym);
    if (semErr) {
      throw new Error(`Failed preserving semantic cash adjustment formula: ${semErr.message}`);
    }
  };

  const trimmedF = String(rawFormula || "").trim();
  const isPureNoteUpdate = Boolean(
    isNoteOnly || (cellNote !== undefined && numericValue === undefined && !trimmedF && !formulaSpec)
  );

  // Load existing items once and scope strictly (never touching `nb_only` scenario items)
  const { data: rawExistingItems } = await supabase
    .from("pulse_cash_adjustment_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("target_row_key", meta.targetRowKey)
    .eq("period_ym", ym)
    .limit(100);
  const scopedExistingItems = (rawExistingItems || []).filter((it) => {
    const effScope = resolveEffectiveScenarioScope(it);
    if (effScope === "nb_only") return false;
    if (scope === "incl_only") return effScope === "both" || effScope === "incl_only";
    return effScope === "both" || effScope === "excl_only";
  });
  const activeItems = scopedExistingItems.filter((it) => it.is_active !== false);

  // Handle note-only updates FIRST so recon_pin / delta amounts are never overwritten or re-pinned
  if (isPureNoteUpdate) {
    const parsedNote = splitReconCombinedNote_(cellNote);
    const targetItem =
      activeItems.find((it) => String(it.effect_mode || "delta") === "recon_pin") ||
      activeItems.find((it) => isCarryoverItem_(it)) ||
      activeItems[0] ||
      null;
    if (targetItem?.id) {
      const { error: noteUpdErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update({
          client_note: parsedNote.clientNote,
          internal_note: parsedNote.internalNote,
          updated_by: userEmail || "eom_recon",
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", targetItem.id);
      if (noteUpdErr) {
        throw new Error(`Failed updating cash adjustment note: ${noteUpdErr.message}`);
      }
      await recompileClientCashCells({
        supabase,
        sbCtx,
        pairs: [{ targetRowKey: meta.targetRowKey, periodYm: ym }],
        commitEngine: false,
      });
    }
    return { handled: true };
  }

  // Helper: deactivate both legs and schedule of any timing_shift being removed so L10 stays zero-sum
  const deactivateTimingShiftSchedulesForItems_ = async (itemsToDeactivate = [], affectedPairsOut = []) => {
    const shiftSchedIds = [
      ...new Set(
        (itemsToDeactivate || [])
          .filter((it) => it && it.source_kind === "timing_shift" && it.schedule_id)
          .map((it) => String(it.schedule_id))
      ),
    ];
    if (shiftSchedIds.length === 0) return;
    const { data: siblingLegs } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("id, target_row_key, period_ym, schedule_id")
      .eq("client_id", sbCtx.clientId)
      .in("schedule_id", shiftSchedIds)
      .limit(200);
    const siblingIds = (siblingLegs || []).map((l) => l.id).filter(Boolean);
    for (const l of siblingLegs || []) {
      if (l?.target_row_key && YM_RE.test(String(l.period_ym || ""))) {
        affectedPairsOut.push({ targetRowKey: l.target_row_key, periodYm: l.period_ym });
      }
    }
    if (siblingIds.length > 0) {
      const { error: sibErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update({ is_active: false, updated_by: userEmail || "eom_recon" })
        .eq("client_id", sbCtx.clientId)
        .in("id", siblingIds);
      if (sibErr) {
        throw new Error(`Failed deactivating timing shift legs: ${sibErr.message}`);
      }
    }
    const { error: shiftSchedErr } = await supabase
      .from("pulse_cash_adjustment_schedules")
      .update({ is_active: false, updated_by: userEmail || "eom_recon" })
      .eq("client_id", sbCtx.clientId)
      .in("id", shiftSchedIds);
    if (shiftSchedErr) {
      throw new Error(`Failed deactivating timing shift schedules: ${shiftSchedErr.message}`);
    }
  };

  // Recon pin formulaSpec -> first-class recon_pin item preserving pre-close deltas
  if (formulaSpec && (formulaSpec.kind === "single_recon" || formulaSpec.kind === "transfer_recon")) {
    const r = await upsertReconPinCashAdjustment({
      supabase,
      sbCtx,
      targetRowKey: meta.targetRowKey,
      periodYm: ym,
      actualAmount: Number(formulaSpec.actualAmount) || 0,
      reconKind: formulaSpec.kind,
      note: cellNote,
      metadata: {
        ...(formulaSpec.modelledBaseSnapshot !== undefined
          ? { modelledBaseSnapshot: round2(formulaSpec.modelledBaseSnapshot) }
          : {}),
      },
      userEmail,
      commitEngine: false,
    });
    await preserveExplicitSemantic_();
    return r;
  }

  // Raw recon formula pattern `=1234.56-ColRow` or `=1234.56-SUM(Col19:Col21)`
  const transferMatch = /^=\s*(-?\d+(?:\.\d+)?)\s*-\s*(?:SUM\(\$?[A-Z]{1,2}\$?(?:19|61):\$?[A-Z]{1,2}\$?(?:21|63)\)|\(\$?[A-Z]{1,2}\$?(?:19|61)\+\$?[A-Z]{1,2}\$?(?:20|62)\+\$?[A-Z]{1,2}\$?(?:21|63)\))$/i.exec(trimmedF);
  if (transferMatch && meta.targetRowKey === "vat_adjustment") {
    const r = await upsertReconPinCashAdjustment({
      supabase,
      sbCtx,
      targetRowKey: meta.targetRowKey,
      periodYm: ym,
      actualAmount: round2(parseFloat(transferMatch[1])),
      reconKind: "transfer_recon",
      note: cellNote,
      userEmail,
      commitEngine: false,
    });
    await preserveExplicitSemantic_();
    return r;
  }
  const singlePinMatch = /^=\s*(-?\d+(?:\.\d+)?)\s*-\s*\$?([A-Z]{1,2})\$?(\d+)$/i.exec(trimmedF);
  const negPinMatch = /^=\s*-\s*\$?([A-Z]{1,2})\$?(\d+)$/i.exec(trimmedF);
  const pinMatch = singlePinMatch || negPinMatch;
  if (pinMatch && meta.primaryBaseRow) {
    const refCol = String(pinMatch[singlePinMatch ? 2 : 1] || "").toUpperCase();
    const refRow = Number(pinMatch[singlePinMatch ? 3 : 2]);
    const expectedBaseRow =
      Number(rowNum) === meta.secondaryAdjRow ? meta.secondaryBaseRow : meta.primaryBaseRow;
    const isBaseRowMatch = Number.isInteger(expectedBaseRow) && refRow === expectedBaseRow;
    let isSameColMonth = true;
    const semTrim = String(compiledSemanticFormula || "").trim();
    if (semTrim) {
      const semYmMatch = /@(\d{4}-\d{2})\b/.exec(semTrim);
      if (semYmMatch && semYmMatch[1] !== ym) isSameColMonth = false;
    } else if (refCol) {
      const tkiForCol = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
      const bridgeCal =
        tkiForCol?.bridgeFyCalendar ||
        (tkiForCol?.fy_start_date ? computeFyCalendar(tkiForCol.fy_start_date, { fyCount: 3 }) : null);
      const ymIdx = bridgeCal?.monthByYm?.get(ym)?.index;
      if (Number.isInteger(ymIdx)) {
        let colNum1 = ymIdx + 2;
        let expectedCol = "";
        while (colNum1 > 0) {
          const rem = (colNum1 - 1) % 26;
          expectedCol = String.fromCharCode(65 + rem) + expectedCol;
          colNum1 = Math.floor((colNum1 - 1) / 26);
        }
        if (refCol !== expectedCol) isSameColMonth = false;
      }
    }
    if (isBaseRowMatch && isSameColMonth) {
      const targetAmt = singlePinMatch ? round2(parseFloat(singlePinMatch[1])) : 0;
      const r = await upsertReconPinCashAdjustment({
        supabase,
        sbCtx,
        targetRowKey: meta.targetRowKey,
        periodYm: ym,
        actualAmount: targetAmt,
        reconKind: "single_recon",
        note: cellNote,
        userEmail,
        commitEngine: false,
      });
      await preserveExplicitSemantic_();
      return r;
    }
  }

  const affectedPairs = [{ targetRowKey: meta.targetRowKey, periodYm: ym }];
  const isBlank =
    !trimmedF &&
    (numericValue === null || numericValue === undefined || numericValue === "" || Math.abs(Number(numericValue)) < 0.005);

  if (isBlank) {
    if (activeItems.length > 0) {
      const idsToDeactivate = activeItems.map((it) => it.id).filter(Boolean);
      if (idsToDeactivate.length > 0) {
        const { error: deactErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .update({ is_active: false, updated_by: userEmail || "eom_recon" })
          .eq("client_id", sbCtx.clientId)
          .in("id", idsToDeactivate);
        if (deactErr) {
          throw new Error(`Failed deactivating cleared cash adjustments: ${deactErr.message}`);
        }
      }
      await deactivateTimingShiftSchedulesForItems_(activeItems, affectedPairs);
      await recompileClientCashCells({
        supabase,
        sbCtx,
        pairs: affectedPairs,
        commitEngine: false,
      });
    }
    return { handled: true };
  }

  const parsedNote = cellNote !== undefined ? splitReconCombinedNote_(cellNote) : null;
  const isFormula = trimmedF.startsWith("=");

  if (isFormula) {
    const nextItemPayload = {
      effect_mode: "formula",
      source_kind: "manual",
      pipeline_scope: scope,
      amount: 0,
      formula_expr: trimmedF,
      semantic_formula: "",
      ...(parsedNote
        ? { client_note: parsedNote.clientNote, internal_note: parsedNote.internalNote }
        : {}),
      updated_by: userEmail || "eom_recon",
    };
    if (activeItems.length === 1 && !activeItems[0].schedule_id) {
      const { error: formUpdErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update(nextItemPayload)
        .eq("client_id", sbCtx.clientId)
        .eq("id", activeItems[0].id);
      if (formUpdErr) {
        throw new Error(`Failed updating formula cash adjustment: ${formUpdErr.message}`);
      }
    } else {
      if (activeItems.length > 0) {
        const idsToDeactivate = activeItems.map((it) => it.id).filter(Boolean);
        if (idsToDeactivate.length > 0) {
          const { error: deactErr } = await supabase
            .from("pulse_cash_adjustment_items")
            .update({ is_active: false, updated_by: userEmail || "eom_recon" })
            .eq("client_id", sbCtx.clientId)
            .in("id", idsToDeactivate);
          if (deactErr) {
            throw new Error(`Failed deactivating replaced cash adjustments: ${deactErr.message}`);
          }
        }
        await deactivateTimingShiftSchedulesForItems_(activeItems, affectedPairs);
      }
      const { error: formInsErr } = await supabase.from("pulse_cash_adjustment_items").insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        schedule_id: null,
        target_row_key: meta.targetRowKey,
        period_ym: ym,
        leg_role: null,
        title: "Forecast adjustment",
        client_note: parsedNote ? parsedNote.clientNote : "",
        internal_note: parsedNote ? parsedNote.internalNote : "",
        is_active: true,
        sort_order: 0,
        created_by: userEmail || "eom_recon",
        ...nextItemPayload,
      });
      if (formInsErr) {
        throw new Error(`Failed inserting formula cash adjustment: ${formInsErr.message}`);
      }
    }
    await recompileClientCashCells({
      supabase,
      sbCtx,
      pairs: affectedPairs,
      commitEngine: false,
    });
    return { handled: true };
  }

  // Plain numeric delta edit: deactivate any non-delta modes (recon_pin/pin_total/formula) first
  const targetVal = round2(Number(numericValue) || 0);
  const nonDeltaActive = activeItems.filter((it) => String(it.effect_mode || "delta") !== "delta");
  const remainingDeltas = activeItems.filter((it) => String(it.effect_mode || "delta") === "delta");
  if (nonDeltaActive.length > 0) {
    const nonDeltaIds = nonDeltaActive.map((it) => it.id).filter(Boolean);
    if (nonDeltaIds.length > 0) {
      const { error: deactNonDeltaErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update({ is_active: false, updated_by: userEmail || "eom_recon" })
        .eq("client_id", sbCtx.clientId)
        .in("id", nonDeltaIds);
      if (deactNonDeltaErr) {
        throw new Error(`Failed deactivating non-delta cash adjustments: ${deactNonDeltaErr.message}`);
      }
    }
    await deactivateTimingShiftSchedulesForItems_(nonDeltaActive, affectedPairs);
  }

  const singleSimpleManual =
    remainingDeltas.length === 1 &&
    !remainingDeltas[0].schedule_id &&
    ["manual", "legacy_cell", "legacy_backfill"].includes(String(remainingDeltas[0].source_kind || "manual"));

  if (remainingDeltas.length === 0) {
    const { error: insManualErr } = await supabase.from("pulse_cash_adjustment_items").insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      schedule_id: null,
      target_row_key: meta.targetRowKey,
      period_ym: ym,
      pipeline_scope: scope,
      effect_mode: "delta",
      source_kind: "manual",
      leg_role: null,
      amount: targetVal,
      formula_expr: "",
      semantic_formula: "",
      title: "Forecast adjustment",
      client_note: parsedNote ? parsedNote.clientNote : "",
      internal_note: parsedNote ? parsedNote.internalNote : "",
      is_active: true,
      sort_order: 0,
      created_by: userEmail || "eom_recon",
      updated_by: userEmail || "eom_recon",
    });
    if (insManualErr) {
      throw new Error(`Failed inserting manual cash adjustment: ${insManualErr.message}`);
    }
  } else if (singleSimpleManual) {
    const { error: updManualErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .update({
        effect_mode: "delta",
        source_kind: "manual",
        pipeline_scope: scope,
        amount: targetVal,
        formula_expr: "",
        semantic_formula: "",
        ...(parsedNote
          ? { client_note: parsedNote.clientNote, internal_note: parsedNote.internalNote }
          : {}),
        updated_by: userEmail || "eom_recon",
      })
      .eq("client_id", sbCtx.clientId)
      .eq("id", remainingDeltas[0].id);
    if (updManualErr) {
      throw new Error(`Failed updating manual cash adjustment: ${updManualErr.message}`);
    }
  } else {
    // Preserve multi-item / protected stacks by applying only the residual manual delta
    const residualItem =
      remainingDeltas.find(
        (it) =>
          !it.schedule_id &&
          String(it.source_kind || "") === "manual" &&
          (it.metadata?.isReconResidual === true || it.title === "Manual reconciliation adjustment")
      ) || null;
    const protectedDeltas = remainingDeltas.filter((it) => it !== residualItem);
    const protectedSum = round2(protectedDeltas.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));
    const residualDelta = round2(targetVal - protectedSum);

    if (Math.abs(residualDelta) < 0.005) {
      if (residualItem?.id) {
        const { error: deactResErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .update({ is_active: false, updated_by: userEmail || "eom_recon" })
          .eq("client_id", sbCtx.clientId)
          .eq("id", residualItem.id);
        if (deactResErr) {
          throw new Error(`Failed deactivating residual cash adjustment: ${deactResErr.message}`);
        }
      }
      if (parsedNote && protectedDeltas.length > 0) {
        const primaryProtected = protectedDeltas.find((it) => isCarryoverItem_(it)) || protectedDeltas[0];
        const { error: protNoteErr } = await supabase
          .from("pulse_cash_adjustment_items")
          .update({
            client_note: parsedNote.clientNote,
            internal_note: parsedNote.internalNote,
            updated_by: userEmail || "eom_recon",
          })
          .eq("client_id", sbCtx.clientId)
          .eq("id", primaryProtected.id);
        if (protNoteErr) {
          throw new Error(`Failed updating protected cash adjustment note: ${protNoteErr.message}`);
        }
      }
    } else if (residualItem?.id) {
      const { error: updResErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .update({
          amount: residualDelta,
          ...(parsedNote
            ? { client_note: parsedNote.clientNote, internal_note: parsedNote.internalNote }
            : {}),
          updated_by: userEmail || "eom_recon",
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", residualItem.id);
      if (updResErr) {
        throw new Error(`Failed updating residual cash adjustment: ${updResErr.message}`);
      }
    } else {
      const { error: insResErr } = await supabase.from("pulse_cash_adjustment_items").insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        schedule_id: null,
        target_row_key: meta.targetRowKey,
        period_ym: ym,
        pipeline_scope: scope,
        effect_mode: "delta",
        source_kind: "manual",
        leg_role: null,
        amount: residualDelta,
        formula_expr: "",
        semantic_formula: "",
        title: "Manual reconciliation adjustment",
        client_note: parsedNote ? parsedNote.clientNote : "",
        internal_note: parsedNote ? parsedNote.internalNote : "",
        is_active: true,
        sort_order: 30,
        created_by: userEmail || "eom_recon",
        updated_by: userEmail || "eom_recon",
        ...(schema.itemsMetadataReady ? { metadata: { isReconResidual: true } } : {}),
      });
      if (insResErr) {
        throw new Error(`Failed inserting residual cash adjustment: ${insResErr.message}`);
      }
    }
  }

  await recompileClientCashCells({
    supabase,
    sbCtx,
    pairs: affectedPairs,
    commitEngine: false,
  });
  return { handled: true };
}
