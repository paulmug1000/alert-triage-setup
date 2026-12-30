// @ts-check
/**
 * ============================================================================
 * ACTUAL TAX BILLS SERVICE (`services/taxBillsService.js`)
 * ============================================================================
 * Manages first-class confirmed actual VAT and Corporation Tax bills
 * (`public.pulse_tax_bills`), including single, moved, and multi-instalment
 * payment schedules, Transfers-mode tax pot variance & optional rebalance
 * schedules, and deterministic projection onto `public.pulse_cash_adjustments`
 * (Rows 20 and 22) for both pure-relational compute and the live Google Sheet
 * Bridge (`AGENTS.md` Rule 17).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` or
 * `googleapis` imports (Stage 7D firewall compliant).
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { isMissingStage7RpcError } from "./stage7SchemaStatus.js";
import { checkTaxBillsSchemaStatus } from "./taxBillsSchemaStatus.js";
import { checkCashAdjustmentsSchemaStatus } from "./cashAdjustmentsSchemaStatus.js";
import { compileCategoryMonthProjection } from "./cashAdjustmentsCompiler.js";
import { loadTenantKeyInfo, computeDualFyCalendars, monthYmToCashColIdx } from "./tenantKeyInfoService.js";
import {
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
  sliceFinancialTabValues,
} from "./relationalFinancialViewHelper.js";
import { computeVatQuarterIndex } from "./calcEngine/statementsCalc.js";
import { buildCashSemanticKeys_ } from "./relationalInputsService.js";
import { checkPhase8efSchemaStatus } from "./phase8BridgeLayoutService.js";
import { checkPhase9FoundationSchemaStatus } from "./tenantKeyInfoService.js";
import {
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { extractSheetIdFromUrl, colIndexToLetter } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { loadClientContinuousMetricSeries } from "./metricSeriesService.js";
import { buildUnifiedCorpTaxByFyFromSeries, normalizeCorpTaxConfig } from "../utils/corpTaxCalcHelper.js";
import { deriveCalendarFyLabelFromEndYm, sanitizeInternalFyPeriodLabel } from "../utils/fyLabelHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/taxBillsService.js must never run in browser code.");
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_TAX_TYPES = new Set(["vat", "corp_tax"]);
const VALID_CASHFLOW_MODES = new Set(["standard", "transfers_pot_only", "transfers_rebalance"]);
const VALID_STATUSES = new Set(["confirmed", "paid"]);
const MAX_SCHEDULE_ENTRIES = 24;
const YM_RE = /^\d{4}-\d{2}$/;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toFiniteNumOrNull(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseYmParts(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  return { year, month1, absMonth: year * 12 + (month1 - 1) };
}

export function addMonthsToYm(ym, deltaMonths) {
  const p = parseYmParts(ym);
  if (!p) return "";
  const abs = p.absMonth + Number(deltaMonths || 0);
  const year = Math.floor(abs / 12);
  const month0 = ((abs % 12) + 12) % 12;
  return `${year}-${String(month0 + 1).padStart(2, "0")}`;
}

export function formatYmLabel(ym) {
  const p = parseYmParts(ym);
  if (!p) return String(ym || "");
  return `${SHORT_MONTHS[p.month1 - 1]} ${String(p.year).slice(-2)}`;
}

function formatVatQuarterLabel(startYm, endYm) {
  const s = parseYmParts(startYm);
  const e = parseYmParts(endYm);
  if (!s || !e) return `${startYm} – ${endYm}`;
  const sy = String(s.year).slice(-2);
  const ey = String(e.year).slice(-2);
  if (s.year === e.year) return `${SHORT_MONTHS[s.month1 - 1]}–${SHORT_MONTHS[e.month1 - 1]} ${ey}`;
  return `${SHORT_MONTHS[s.month1 - 1]} ${sy}–${SHORT_MONTHS[e.month1 - 1]} ${ey}`;
}

function getRowNumForTaxType(taxType) {
  if (taxType === "vat") {
    return {
      adjRowNum: 22,
      baseRowNum: 21,
      adjLineKey: "VAT adjustment",
      baseSemanticKey: "primary.vat",
    };
  }
  return {
    adjRowNum: 20,
    baseRowNum: 19,
    adjLineKey: "Corporation tax adjustment",
    baseSemanticKey: "primary.corporation_tax",
  };
}

function normalizeScheduleEntries(rawEntries, { allowEmpty = false, defaultYm = "", fallbackAmount = 0 } = {}) {
  const list = Array.isArray(rawEntries) ? rawEntries : [];
  const cleaned = [];
  for (let i = 0; i < Math.min(list.length, MAX_SCHEDULE_ENTRIES); i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const paymentYm = String(item.payment_ym || item.paymentYm || "").trim();
    if (!YM_RE.test(paymentYm) || !parseYmParts(paymentYm)) {
      throw new Error(`Invalid payment month "${paymentYm}". Expected YYYY-MM.`);
    }
    const amt = toFiniteNumOrNull(item.amount);
    if (amt === null) {
      throw new Error(`Invalid payment amount for ${paymentYm}.`);
    }
    cleaned.push({
      id: String(item.id || `inst_${i + 1}`).slice(0, 64),
      payment_ym: paymentYm,
      amount: round2(amt),
      note: String(item.note || "").trim().slice(0, 300),
      ...(item.paid_at ? { paid_at: String(item.paid_at) } : {}),
      ...(item.reconciled_ym ? { reconciled_ym: String(item.reconciled_ym) } : {}),
    });
  }
  if (cleaned.length === 0 && !allowEmpty) {
    if (!YM_RE.test(defaultYm)) {
      throw new Error("A valid payment month is required.");
    }
    return [
      {
        id: "inst_1",
        payment_ym: defaultYm,
        amount: round2(fallbackAmount),
        note: "",
      },
    ];
  }
  return cleaned;
}

function parseFormulaNumberArg_(formulaStr, isCorpTax = false) {
  const str = String(formulaStr || "").trim();
  if (!str) return { isFormula: false, num: null, isPlaceholder: false };
  if (!str.startsWith("=")) {
    const n = toFiniteNumOrNull(str);
    if (n === null) return { isFormula: false, num: null, isPlaceholder: false };
    const isPh = isCorpTax ? Math.abs(n + 1000000) < 0.01 : Math.abs(n - 50000) < 0.01;
    return { isFormula: false, num: n, isPlaceholder: isPh };
  }
  const m = /=\s*if\s*\([^,]+,\s*[^,]+,\s*([-+]?\d+(?:\.\d+)?)\s*\)/i.exec(str);
  if (m) {
    const num = Number(m[1]);
    if (Number.isFinite(num)) {
      const isPh = isCorpTax ? Math.abs(num + 1000000) < 0.01 : Math.abs(num - 50000) < 0.01;
      return { isFormula: true, num, isPlaceholder: isPh };
    }
  }
  return { isFormula: true, num: null, isPlaceholder: false };
}

function normalizeBillRow_(row) {
  if (!row || typeof row !== "object") return null;
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: row.client_name || "",
    taxType: row.tax_type,
    periodKey: row.period_key,
    periodStartYm: row.period_start_ym,
    periodEndYm: row.period_end_ym,
    periodLabel:
      row.tax_type === "corp_tax"
        ? sanitizeInternalFyPeriodLabel(row.period_label || "", {
            periodStartYm: row.period_start_ym,
            periodEndYm: row.period_end_ym,
          })
        : row.period_label || "",
    defaultDueYm: row.default_due_ym,
    actualAmount: round2(Number(row.actual_amount) || 0),
    modelledAmountSnapshot:
      row.modelled_amount_snapshot !== null && row.modelled_amount_snapshot !== undefined
        ? round2(Number(row.modelled_amount_snapshot))
        : null,
    cashflowMode: row.cashflow_mode || "standard",
    paymentSchedule: Array.isArray(row.payment_schedule) ? row.payment_schedule : [],
    rebalanceSchedule: Array.isArray(row.rebalance_schedule) ? row.rebalance_schedule : [],
    status: row.status || "confirmed",
    source: row.source || "Client",
    reference: row.reference || "",
    notes: row.notes || "",
    confirmedBy: row.confirmed_by || "",
    confirmedAt: row.confirmed_at || null,
    paidAt: row.paid_at || null,
    updatedAt: row.updated_at || null,
  };
}

function buildInstallmentCashNote_(bill, entry, index, totalCount, isRebalance = false) {
  const typeLabel = bill.taxType === "vat" ? "VAT" : "Corporation tax";
  const prefix = isRebalance
    ? `Tax pot rebalance (${typeLabel}, ${bill.periodLabel || bill.periodKey})`
    : totalCount > 1
      ? `Confirmed ${typeLabel} instalment ${index + 1} of ${totalCount} (${bill.periodLabel || bill.periodKey})`
      : `Confirmed ${typeLabel} bill (${bill.periodLabel || bill.periodKey})`;
  const amtNum = Number(entry.amount) || 0;
  const amtStr = amtNum < 0 ? `-£${Math.abs(amtNum).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `£${amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const extras = [bill.source ? `Source: ${bill.source}` : "", bill.reference ? `Ref: ${bill.reference}` : "", entry.note || bill.notes || ""]
    .filter(Boolean)
    .join(" • ");
  return extras ? `${prefix}: ${amtStr} — ${extras}` : `${prefix}: ${amtStr}`;
}

function hasNonEmptyManualAdjustment_(ex) {
  if (!ex) return false;
  if (String(ex.formula || "").trim()) return true;
  if (String(ex.semantic_formula || "").trim()) return true;
  const n = toFiniteNumOrNull(ex.numeric_value);
  return n !== null && Math.abs(n) > 0.005;
}

/**
 * Pure deterministic Cash adjustment planner for a single `taxType` (`vat` | `corp_tax`).
 * Computes the desired `pulse_cash_adjustments` state across all months affected by
 * confirmed bills and identifies any previously managed months that should be cleared.
 */
/**
 * @param {object} [params]
 * @param {string} [params.taxType]
 * @param {any[]} [params.bills]
 * @param {boolean} [params.isTransfersMode]
 * @param {import("../types/pulse-domain.js").FyCalendar | null} [params.fyCalendar]
 * @param {import("../types/pulse-domain.js").FyCalendar | null} [params.bridgeFyCalendar]
 * @param {any[]} [params.existingAdjustments]
 * @param {boolean} [params.y0BaseIsPlaceholder]
 * @param {Set<string>} [params.initialVatPlaceholderYms]
 */
export function computeExpectedCashAdjustmentsForTaxType({
  taxType = "",
  bills = [],
  isTransfersMode = false,
  fyCalendar = null,
  bridgeFyCalendar = null,
  existingAdjustments = [],
  y0BaseIsPlaceholder = false,
  initialVatPlaceholderYms = new Set(),
} = {}) {
  const { adjRowNum, baseRowNum, adjLineKey, baseSemanticKey } = getRowNumForTaxType(taxType);
  const pulseMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const bridgeMonths = Array.isArray(bridgeFyCalendar?.months) ? bridgeFyCalendar.months : pulseMonths.slice(0, 36);
  const bridgeYmToColIdx = new Map();
  for (let i = 0; i < Math.min(36, bridgeMonths.length); i++) {
    if (bridgeMonths[i]?.ym) bridgeYmToColIdx.set(bridgeMonths[i].ym, i + 1);
  }
  const pulseYmToColIdx = new Map();
  for (let i = 0; i < Math.min(240, pulseMonths.length); i++) {
    if (pulseMonths[i]?.ym) pulseYmToColIdx.set(pulseMonths[i].ym, i + 1);
  }

  const activeBills = (bills || [])
    .map((b) => (b?.taxType ? b : normalizeBillRow_(b)))
    .filter((b) => b && b.taxType === taxType);

  const suppressedDefaultYms = new Set();
  const outflowByYm = new Map();
  const billIdsByYm = new Map();
  const notesByYm = new Map();

  for (const bill of activeBills) {
    const mode = bill.cashflowMode || "standard";
    const schedule =
      mode === "transfers_rebalance"
        ? bill.rebalanceSchedule || []
        : mode === "standard" && !isTransfersMode
          ? (bill.paymentSchedule && bill.paymentSchedule.length > 0
            ? bill.paymentSchedule
            : [{ id: "inst_1", payment_ym: bill.defaultDueYm, amount: bill.actualAmount, note: "" }])
          : [];

    // Every Standard-mode bill deterministically projects onto Row 20 / Row 22 (`managed_by_tax_bills = true`)
    // via a self-adjusting formula `=<cash_outflow>-@{cash.primary...}`. Initial placeholders (-1,000,000 CT
    // and +50,000 VAT) are zeroed in base cells during sync so Cash rows remain clean and immune to drift.
    if (mode === "standard" && !isTransfersMode && YM_RE.test(bill.defaultDueYm)) {
      suppressedDefaultYms.add(bill.defaultDueYm);
      if (!outflowByYm.has(bill.defaultDueYm)) outflowByYm.set(bill.defaultDueYm, 0);
      if (!billIdsByYm.has(bill.defaultDueYm)) billIdsByYm.set(bill.defaultDueYm, new Set());
      billIdsByYm.get(bill.defaultDueYm).add(bill.id);
      if (schedule.length !== 1 || schedule[0]?.payment_ym !== bill.defaultDueYm) {
        if (!notesByYm.has(bill.defaultDueYm)) notesByYm.set(bill.defaultDueYm, []);
        notesByYm
          .get(bill.defaultDueYm)
          .push(`Modelled ${taxType === "vat" ? "VAT" : "Corporation tax"} (${bill.periodLabel || bill.periodKey}) moved/split`);
      }
    }

    for (let i = 0; i < schedule.length; i++) {
      const entry = schedule[i];
      const ym = String(entry?.payment_ym || "").trim();
      if (!YM_RE.test(ym)) continue;
      // Cash convention: positive owed/top-up => negative cash outflow
      const cashDelta = round2(-(Number(entry.amount) || 0));
      outflowByYm.set(ym, round2((outflowByYm.get(ym) || 0) + cashDelta));
      if (!billIdsByYm.has(ym)) billIdsByYm.set(ym, new Set());
      billIdsByYm.get(ym).add(bill.id);
      if (!notesByYm.has(ym)) notesByYm.set(ym, []);
      notesByYm.get(ym).push(buildInstallmentCashNote_(bill, entry, i, schedule.length, mode === "transfers_rebalance"));
    }
  }

  const desiredByYm = new Map();
  for (const [ym, cashVal] of outflowByYm.entries()) {
    const suppressBase = suppressedDefaultYms.has(ym);
    const bridgeColIdx = bridgeYmToColIdx.get(ym) ?? null;
    const pulseColIdx = pulseYmToColIdx.get(ym) ?? null;
    const colLetter = bridgeColIdx ? colIndexToLetter(bridgeColIdx + 1) : "";
    const semanticRef = `@{cash.${baseSemanticKey}}`;

    let formula = "";
    let semanticFormula = "";
    /** @type {number | null} */
    let numericValue = round2(cashVal);
    /** @type {number | string} */
    let rawValue = round2(cashVal);

    if (suppressBase) {
      if (Math.abs(cashVal) < 0.005) {
        semanticFormula = `=-${semanticRef}`;
        formula = colLetter ? `=-${colLetter}${baseRowNum}` : semanticFormula;
      } else {
        semanticFormula = `=${round2(cashVal).toFixed(2)}-${semanticRef}`;
        formula = colLetter ? `=${round2(cashVal).toFixed(2)}-${colLetter}${baseRowNum}` : semanticFormula;
      }
      numericValue = null;
      rawValue = "";
    }

    desiredByYm.set(ym, {
      action: "upsert",
      periodYm: ym,
      sheetRowNum: adjRowNum,
      sheetColIdx: bridgeColIdx || pulseColIdx,
      bridgeColIdx,
      lineKey: adjLineKey,
      formula,
      semanticFormula,
      numericValue,
      rawValue,
      cellNote: [...new Set(notesByYm.get(ym) || [])].join(" | ").slice(0, 1000),
      billIds: [...(billIdsByYm.get(ym) || [])],
    });
  }

  const secondaryDesiredByYm = new Map();
  if (taxType === "vat" && !isTransfersMode) {
    for (const [ym, cashVal] of outflowByYm.entries()) {
      if (!suppressedDefaultYms.has(ym)) continue;
      const bridgeColIdx = bridgeYmToColIdx.get(ym) ?? null;
      const pulseColIdx = pulseYmToColIdx.get(ym) ?? null;
      const colLetter = bridgeColIdx ? colIndexToLetter(bridgeColIdx + 1) : "";
      const secRef = "@{cash.secondary.vat_incl_pipeline}";
      const secSemanticFormula =
        Math.abs(cashVal) < 0.005
          ? `=-${secRef}`
          : `=${round2(cashVal).toFixed(2)}-${secRef}`;
      const secFormula = colLetter
        ? (Math.abs(cashVal) < 0.005 ? `=-${colLetter}63` : `=${round2(cashVal).toFixed(2)}-${colLetter}63`)
        : secSemanticFormula;
      secondaryDesiredByYm.set(ym, {
        action: "upsert",
        periodYm: ym,
        sheetRowNum: 64,
        sheetColIdx: bridgeColIdx || pulseColIdx,
        bridgeColIdx,
        lineKey: "VAT incl pipeline adjustment",
        formula: secFormula,
        semanticFormula: secSemanticFormula,
        numericValue: null,
        rawValue: "",
        cellNote: [...new Set(notesByYm.get(ym) || [])].join(" | ").slice(0, 1000),
        billIds: [...(billIdsByYm.get(ym) || [])],
      });
    }
  }

  // Track existing adjustments on adjRowNum to clean up obsolete managed rows or detect conflicts
  const existingAdjByYm = new Map();
  const obsoleteManagedYms = [];
  const existingSecondaryAdjByYm = new Map();
  const obsoleteSecondaryManagedYms = [];
  for (const ex of existingAdjustments || []) {
    if (!ex) continue;
    const rn = Number(ex.sheet_row_num);
    const ym = String(ex.period_ym || "").trim();
    if (!YM_RE.test(ym)) continue;
    if (rn === adjRowNum) {
      existingAdjByYm.set(ym, ex);
      if (ex.managed_by_tax_bills === true && !desiredByYm.has(ym)) {
        obsoleteManagedYms.push(ym);
      }
    } else if (taxType === "vat" && rn === 64) {
      existingSecondaryAdjByYm.set(ym, ex);
      if (ex.managed_by_tax_bills === true && !secondaryDesiredByYm.has(ym)) {
        obsoleteSecondaryManagedYms.push(ym);
      }
    }
  }

  return {
    adjRowNum,
    baseRowNum,
    desiredByYm,
    obsoleteManagedYms,
    existingAdjByYm,
    secondaryAdjRowNum: taxType === "vat" ? 64 : null,
    secondaryDesiredByYm,
    obsoleteSecondaryManagedYms,
    existingSecondaryAdjByYm,
  };
}

/**
 * Builds the unified VAT & Corporation Tax obligation schedule across all
 * financial years in the client's horizon, combining live modelled figures
 * with persisted `pulse_tax_bills` records and Cash sync status.
 */
/**
 * @param {object} [params]
 * @param {import("../types/pulse-domain.js").TenantKeyInfoHydrated} [params.tenantKeyInfo]
 * @param {import("../types/pulse-domain.js").FyCalendar | null} [params.fyCalendar]
 * @param {import("../types/pulse-domain.js").FyCalendar | null} [params.bridgeFyCalendar]
 * @param {any[]} [params.vatValues]
 * @param {any[]} [params.perfValues]
 * @param {any[]} [params.cashValues]
 * @param {any} [params.finBundle]
 * @param {any} [params.series]
 * @param {any[]} [params.cashAdjustments]
 * @param {any[]} [params.composableItems]
 * @param {any[]} [params.taxBills]
 * @param {Record<string, any> | null} [params.unifiedCorpTaxByFy]
 */
export function buildClientTaxObligationPeriods({
  tenantKeyInfo = {},
  fyCalendar = null,
  bridgeFyCalendar = null,
  vatValues = [],
  perfValues = [],
  cashValues = [],
  finBundle = null,
  series = null,
  cashAdjustments = [],
  composableItems = [],
  taxBills = [],
  unifiedCorpTaxByFy = null,
} = {}) {
  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const totalMonths = months.length || 36;
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const bridgeOffsetMonths = Math.max(
    0,
    bridgeFyCalendar?.months?.[0]?.ym && fyCalendar?.monthByYm?.has(bridgeFyCalendar.months[0].ym)
      ? fyCalendar.monthByYm.get(bridgeFyCalendar.months[0].ym).index
      : 0
  );

  const taxPaymentMethod = String(tenantKeyInfo?.tax_payment_method || "Standard").trim() || "Standard";
  const isTransfersMode = taxPaymentMethod.toLowerCase().startsWith("transfer");
  const initialTaxState =
    tenantKeyInfo?.key_info_extra?.initialTaxState &&
    typeof tenantKeyInfo.key_info_extra.initialTaxState === "object" &&
    !Array.isArray(tenantKeyInfo.key_info_extra.initialTaxState)
      ? tenantKeyInfo.key_info_extra.initialTaxState
      : {};
  const vatScheme = String(tenantKeyInfo?.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash")
    ? "Cash"
    : "Accrual";
  const vatQuarters = String(tenantKeyInfo?.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim();
  const vatQIdx = computeVatQuarterIndex(tenantKeyInfo, fyCalendar);

  const normalizedBills = (taxBills || []).map(normalizeBillRow_).filter(Boolean);
  const billByKey = new Map();
  for (const b of normalizedBills) {
    billByKey.set(`${b.taxType}::${b.periodKey}`, b);
  }

  const adjByRowYm = new Map();
  for (const a of cashAdjustments || []) {
    if (!a) continue;
    const rn = toPositiveRowNum(a.sheet_row_num);
    const ym = String(a.period_ym || "").trim();
    if (rn !== null && YM_RE.test(ym)) {
      adjByRowYm.set(`${rn}:${ym}`, a);
    }
  }

  // Index N-FY relational rows (finBundle) so FY4+ months never return null
  const vatRowByIdx = new Map();
  for (const r of finBundle?.vatRows || []) {
    if (r?.row_index != null) vatRowByIdx.set(Number(r.row_index), r);
  }
  const perfRowByIdx = new Map();
  for (const r of finBundle?.statementRowsByType?.get?.("performance") || []) {
    if (r?.row_index != null) perfRowByIdx.set(Number(r.row_index), r);
  }
  const cashRowByIdx = new Map();
  for (const r of finBundle?.cashflowRows || []) {
    if (r?.row_index != null) cashRowByIdx.set(Number(r.row_index), r);
  }
  const readSeriesMonthVal_ = (scopeName, row1, m) => {
    const arr = series?.scopes?.[scopeName]?.rowsByKey?.[`R${row1}`];
    if (Array.isArray(arr) && m >= 0 && m < arr.length) {
      return toFiniteNumOrNull(arr[m]);
    }
    return null;
  };
  const readSeriesFyTotal_ = (scopeName, row1, fyIdx) => {
    const tot = series?.scopes?.[scopeName]?.fyTotalsByFy?.[fyIdx]?.[`R${row1}`];
    return toFiniteNumOrNull(tot);
  };
  const readBundleMonthVal_ = (rowMap, row1, m) => {
    const rec = rowMap.get(Number(row1));
    if (!rec || m < 0) return null;
    const fyIdx = Math.floor(m / 12);
    const moInFy = m % 12;
    const byIdx = rec.fy_months_by_index && typeof rec.fy_months_by_index === "object"
      ? rec.fy_months_by_index[String(fyIdx)]
      : null;
    if (Array.isArray(byIdx) && moInFy < byIdx.length) {
      const n = toFiniteNumOrNull(byIdx[moInFy]);
      if (n !== null) return n;
    }
    const legacyCol = fyIdx === 0 ? rec.fy1_months : fyIdx === 1 ? rec.fy2_months : fyIdx === 2 ? rec.fy3_months : null;
    if (Array.isArray(legacyCol) && moInFy < legacyCol.length) {
      return toFiniteNumOrNull(legacyCol[moInFy]);
    }
    return null;
  };
  const readBundleFyTotal_ = (rowMap, row1, fyIdx) => {
    const rec = rowMap.get(Number(row1));
    if (!rec || fyIdx < 0) return null;
    const byIdx = rec.fy_months_by_index && typeof rec.fy_months_by_index === "object"
      ? rec.fy_months_by_index[String(fyIdx)]
      : null;
    if (Array.isArray(byIdx) && byIdx.length > 0) {
      let sum = 0;
      let any = false;
      for (const v of byIdx) {
        const n = toFiniteNumOrNull(v);
        if (n !== null) {
          sum += n;
          any = true;
        }
      }
      if (any) return round2(sum);
    }
    if (fyIdx === 0) return toFiniteNumOrNull(rec.fy1_total);
    if (fyIdx === 1) return toFiniteNumOrNull(rec.fy2_total);
    if (fyIdx === 2) return toFiniteNumOrNull(rec.fy3_total);
    return null;
  };

  // Helper to read a statement tab cell (`VAT` / `Performance` / `Cash`) by global month index `m`
  // Preserves exact 3-FY bridge grid values inside 0..35, and falls through to N-FY series/finBundle outside.
  const readStmtTabVal = (grid, row1, m) => {
    const bm = m - bridgeOffsetMonths;
    if (bm >= 0 && bm < 36) {
      const fyBand = Math.floor(bm / 12);
      const col0 = (fyBand === 0 ? 6 : fyBand === 1 ? 21 : 36) + (bm % 12);
      const gVal = toFiniteNumOrNull(grid?.[row1 - 1]?.[col0]);
      if (gVal !== null) return gVal;
    }
    if (grid === vatValues) {
      const sVal = readSeriesMonthVal_("vat", row1, m);
      return sVal !== null ? sVal : readBundleMonthVal_(vatRowByIdx, row1, m);
    }
    if (grid === perfValues) {
      const sVal = readSeriesMonthVal_("performance", row1, m);
      return sVal !== null ? sVal : readBundleMonthVal_(perfRowByIdx, row1, m);
    }
    return null;
  };
  const readStmtFyTotal = (grid, row1, fyIdx) => {
    const bf = fyIdx - Math.floor(bridgeOffsetMonths / 12);
    if (bf >= 0 && bf <= 2) {
      const totalCol = bf === 0 ? 19 : bf === 1 ? 34 : 49;
      const gVal = toFiniteNumOrNull(grid?.[row1 - 1]?.[totalCol]);
      if (gVal !== null) return gVal;
    }
    if (grid === perfValues) {
      const sVal = readSeriesFyTotal_("performance", row1, fyIdx);
      return sVal !== null ? sVal : readBundleFyTotal_(perfRowByIdx, row1, fyIdx);
    }
    return null;
  };
  const readCashTabVal = (row1, m) => {
    const bm = m - bridgeOffsetMonths;
    if (bm >= 0 && bm < 36) {
      const gVal = toFiniteNumOrNull(cashValues?.[row1 - 1]?.[1 + bm]);
      if (gVal !== null) return gVal;
    }
    const sVal = readSeriesMonthVal_("cashflow", row1, m);
    return sVal !== null ? sVal : readBundleMonthVal_(cashRowByIdx, row1, m);
  };

  // Detect placeholders in initial VAT slots (m < 4) & Year 0 CT (m = 8)
  const initialVatPlaceholderYms = new Set();
  const vatSchedRow = vatScheme === "Cash" ? 34 : 32;
  for (let m = 0; m < Math.min(4, totalMonths); m++) {
    const slotQ = (m % 3) + 1;
    if (vatQIdx !== slotQ) continue;
    const vSched = readStmtTabVal(vatValues, vatSchedRow, m);
    if (vSched !== null && Math.abs(vSched - 50000) < 0.01 && months[m]?.ym) {
      initialVatPlaceholderYms.add(months[m].ym);
    }
  }

  let y0BaseIsPlaceholder = false;
  if (totalMonths >= 9 && months[8]?.ym) {
    const j19Adj = adjByRowYm.get(`19:${months[8].ym}`);
    if (j19Adj) {
      const parsed = parseFormulaNumberArg_(j19Adj.formula || j19Adj.raw_value || j19Adj.numeric_value, true);
      y0BaseIsPlaceholder = parsed.isPlaceholder;
    } else {
      const c19Val = readCashTabVal(19, 8);
      if (c19Val !== null && Math.abs(c19Val + 1000000) < 0.01) {
        y0BaseIsPlaceholder = true;
      }
    }
  }

  // Precompute expected Cash adjustments to check sync status per bill
  const vatPlan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "vat",
    bills: normalizedBills,
    isTransfersMode,
    fyCalendar,
    bridgeFyCalendar,
    existingAdjustments: cashAdjustments,
    y0BaseIsPlaceholder,
    initialVatPlaceholderYms,
  });
  const ctPlan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "corp_tax",
    bills: normalizedBills,
    isTransfersMode,
    fyCalendar,
    bridgeFyCalendar,
    existingAdjustments: cashAdjustments,
    y0BaseIsPlaceholder,
    initialVatPlaceholderYms,
  });

  const composableDeltaByRowYm = new Map();
  for (const ci of composableItems || []) {
    if (!ci || ci.is_active === false || ci.isActive === false) continue;
    const trk = String(ci.target_row_key || ci.targetRowKey || "").trim();
    const ym = String(ci.period_ym || ci.periodYm || "").trim();
    const mode = String(ci.effect_mode || ci.effectMode || "delta");
    if (!YM_RE.test(ym) || mode !== "delta") continue;
    const scope = String(ci.pipeline_scope || ci.pipelineScope || "both");
    if (scope === "incl_only") continue;
    const rn = trk === "vat_adjustment" ? 22 : trk === "corporation_tax_adjustment" ? 20 : 0;
    if (!rn) continue;
    const k = `${rn}:${ym}`;
    composableDeltaByRowYm.set(k, round2((composableDeltaByRowYm.get(k) || 0) + (Number(ci.amount) || 0)));
  }

  const computeBillSyncStatus = (bill, plan, { modelledAmount = null, isStaticBasePeriod = false } = {}) => {
    if (!bill) return "unconfirmed";
    if (bill.cashflowMode === "transfers_pot_only") return "synced";
    const schedule =
      bill.cashflowMode === "transfers_rebalance"
        ? bill.rebalanceSchedule || []
        : bill.paymentSchedule && bill.paymentSchedule.length > 0
          ? bill.paymentSchedule
          : [{ payment_ym: bill.defaultDueYm, amount: bill.actualAmount }];
    const yms = new Set(schedule.map((s) => s?.payment_ym).filter(Boolean));
    if (bill.cashflowMode === "standard" && !isTransfersMode && bill.defaultDueYm) {
      yms.add(bill.defaultDueYm);
    }
    let hasReconciledOverride = false;
    for (const ym of yms) {
      const desired = plan.desiredByYm.get(ym);
      if (!desired) continue;
      const existing = plan.existingAdjByYm.get(ym);
      if (!existing) {
        const matchesStaticBase =
          isStaticBasePeriod &&
          bill.cashflowMode === "standard" &&
          !isTransfersMode &&
          schedule.length === 1 &&
          schedule[0]?.payment_ym === bill.defaultDueYm &&
          modelledAmount !== null &&
          Math.abs(bill.actualAmount - modelledAmount) < 0.01;
        if (matchesStaticBase) continue;
        return "out_of_sync";
      }
      const extraDelta = composableDeltaByRowYm.get(`${plan.adjRowNum}:${ym}`) || 0;
      if (existing.managed_by_tax_bills === false && hasNonEmptyManualAdjustment_(existing)) {
        hasReconciledOverride = true;
      } else if (Math.abs(extraDelta) > 0.004) {
        // Composable delta items are layered cleanly onto the tax bill projection
        continue;
      } else if (
        desired.formula
          ? String(existing.formula || "").trim() !== desired.formula &&
            String(existing.semantic_formula || "").trim() !== desired.semanticFormula
          : Math.abs((Number(existing.numeric_value) || 0) - (Number(desired.numericValue) || 0)) > 0.02
      ) {
        return "out_of_sync";
      }
    }
    return hasReconciledOverride ? "reconciled_override" : "synced";
  };

  // ── 1. BUILD VAT QUARTERS ACROSS FULL HORIZON ─────────────────────────────
  const vatBills = [];
  const netConfRow = vatScheme === "Cash" ? 22 : 8;
  const netTotRow = vatScheme === "Cash" ? 29 : 15;

  for (let m = 0; m < totalMonths; m++) {
    const slotQ = (m % 3) + 1;
    if (vatQIdx !== slotQ) continue;
    const dueYm = months[m]?.ym || "";
    if (!dueYm) continue;
    const periodStartYm = addMonthsToYm(dueYm, -4);
    const periodEndYm = addMonthsToYm(dueYm, -2);
    const periodKey = `${periodStartYm}..${periodEndYm}`;
    const periodLabel = formatVatQuarterLabel(periodStartYm, periodEndYm);
    const isInitialSlot = m < 4;

    let modelledAmount = null;
    let isPlaceholder = false;
    let pipelineVatDiff = 0;
    let transfersSetAside = null;

    if (isInitialSlot) {
      const schedVal = readStmtTabVal(vatValues, vatSchedRow, m);
      if (schedVal !== null) {
        if (Math.abs(schedVal - 50000) < 0.01) {
          isPlaceholder = true;
          modelledAmount = null;
        } else {
          modelledAmount = round2(-schedVal);
        }
      }
    } else {
      const v0 = readStmtTabVal(vatValues, netConfRow, m - 4);
      const v1 = readStmtTabVal(vatValues, netConfRow, m - 3);
      const v2 = readStmtTabVal(vatValues, netConfRow, m - 2);
      if (v0 !== null && v1 !== null && v2 !== null) {
        modelledAmount = round2(v0 + v1 + v2);
        const t0 = readStmtTabVal(vatValues, netTotRow, m - 4) ?? v0;
        const t1 = readStmtTabVal(vatValues, netTotRow, m - 3) ?? v1;
        const t2 = readStmtTabVal(vatValues, netTotRow, m - 2) ?? v2;
        pipelineVatDiff = round2((t0 + t1 + t2) - modelledAmount);
      }
    }

    const monthlyAccrualsByYm = {};
    if (!isInitialSlot) {
      for (const qYm of [periodStartYm, addMonthsToYm(periodStartYm, 1), periodEndYm]) {
        const qIdx = fyCalendar?.monthByYm?.get(qYm)?.index;
        if (Number.isInteger(qIdx)) {
          const val = readStmtTabVal(vatValues, netConfRow, qIdx);
          if (val !== null) monthlyAccrualsByYm[qYm] = round2(val);
        }
      }
    }

    if (isTransfersMode) {
      let sumTransfers = 0;
      let hasAny = false;
      for (const qYm of [periodStartYm, addMonthsToYm(periodStartYm, 1), periodEndYm]) {
        const qIdx = fyCalendar?.monthByYm?.get(qYm)?.index;
        if (Number.isInteger(qIdx)) {
          const val = readStmtTabVal(vatValues, netConfRow, qIdx);
          if (val !== null) {
            sumTransfers += val;
            hasAny = true;
          }
        }
      }
      if (hasAny) transfersSetAside = round2(sumTransfers);
    }

    const existingBill = billByKey.get(`vat::${periodKey}`) || null;
    const vatInitState =
      isInitialSlot && initialTaxState?.vat && typeof initialTaxState.vat === "object"
        ? initialTaxState.vat[periodKey] || null
        : null;
    const vat22Adj = isInitialSlot ? adjByRowYm.get(`22:${dueYm}`) : null;
    const hasVat22Manual = Boolean(vat22Adj && Math.abs(toFiniteNumOrNull(vat22Adj.numeric_value) || 0) > 0.01);
    const hasVatSchedExplicit =
      isInitialSlot &&
      !isPlaceholder &&
      modelledAmount !== null &&
      Math.abs(modelledAmount) > 0.01 &&
      vatInitState?.status !== "estimated";
    const isConfirmedInitial = Boolean(
      !isInitialSlot ||
      isTransfersMode ||
      existingBill ||
      vatInitState?.status === "confirmed" ||
      hasVatSchedExplicit ||
      hasVat22Manual
    );
    const needsInitialConfirmation = Boolean(!isTransfersMode && isInitialSlot && !isConfirmedInitial);
    const initialTaxStatus = !isInitialSlot
      ? null
      : isConfirmedInitial
        ? "confirmed"
        : vatInitState?.status === "estimated"
          ? "estimated"
          : "unconfigured";
    const initialTaxBasis = isInitialSlot ? (existingBill ? "actual_bill" : vatInitState?.basis || null) : null;
    const effectiveModelled = existingBill?.modelledAmountSnapshot ?? modelledAmount;
    const variance =
      existingBill && modelledAmount !== null
        ? round2(existingBill.actualAmount - modelledAmount)
        : null;
    const variancePct =
      variance !== null && modelledAmount !== null && Math.abs(modelledAmount) > 0.01
        ? round2((variance / Math.abs(modelledAmount)) * 100)
        : null;
    const potVariance =
      existingBill && transfersSetAside !== null
        ? round2(existingBill.actualAmount - transfersSetAside)
        : null;

    const endFyIdx = fyCalendar?.monthByYm?.get(periodEndYm)?.fyIndex ?? (isInitialSlot ? -1 : Math.floor(m / 12));
    const dueFyIdx = Math.floor(m / 12);

    vatBills.push({
      taxType: "vat",
      periodKey,
      periodStartYm,
      periodEndYm,
      periodLabel,
      defaultDueYm: dueYm,
      defaultDueLabel: formatYmLabel(dueYm),
      dueMonthIndex: m,
      fyIndex: endFyIdx,
      fyId: endFyIdx >= 0 ? `fy${endFyIdx + 1}` : "year0",
      dueFyId: `fy${dueFyIdx + 1}`,
      isInitialSlot,
      isPlaceholder,
      needsInitialConfirmation,
      initialTaxStatus,
      initialTaxBasis,
      modelledAmount,
      snapshotModelledAmount: effectiveModelled,
      pipelineVatDiff: Math.abs(pipelineVatDiff) >= 0.01 ? pipelineVatDiff : 0,
      transfersSetAside,
      potVariance,
      monthlyAccrualsByYm,
      existingBill,
      variance,
      variancePct,
      syncStatus: computeBillSyncStatus(existingBill, vatPlan, { modelledAmount, isStaticBasePeriod: isInitialSlot }),
    });
  }

  // ── 2. BUILD CORPORATION TAX PERIODS (YEAR 0 + FY1..FYN) ──────────────────
  const corpTaxBills = [];
  const fyStartYm = months[0]?.ym || "";

  for (let fyIdx = -1; fyIdx < fyCount; fyIdx++) {
    const isYear0 = fyIdx === -1;
    const periodStartYm = isYear0 ? addMonthsToYm(fyStartYm, -12) : months[fyIdx * 12]?.ym || "";
    const periodEndYm = isYear0 ? addMonthsToYm(fyStartYm, -1) : months[fyIdx * 12 + 11]?.ym || "";
    if (!periodStartYm || !periodEndYm) continue;

    const periodKey = `${periodStartYm}..${periodEndYm}`;
    const fyShort = deriveCalendarFyLabelFromEndYm(periodEndYm, isYear0 ? "Prior FY" : `FY${fyIdx + 1}`);
    const periodLabel = `${fyShort} (${formatYmLabel(periodStartYm)} – ${formatYmLabel(periodEndYm)})`;
    const dueMonthIdx = (fyIdx + 1) * 12 + 8; // Month 9 of the following FY (Cash Row 19)
    const defaultDueYm = months[dueMonthIdx]?.ym || addMonthsToYm(periodEndYm, 9);

    let modelledAmount = null;
    let isPlaceholder = false;
    let ukTieredAmount = null;
    let taxableProfit = null;
    let transfersSetAside = null;
    let effectiveRatePct = null;
    let rateMode = null;
    let rateBasis = null;

    const unifiedEntry =
      unifiedCorpTaxByFy && typeof unifiedCorpTaxByFy === "object"
        ? unifiedCorpTaxByFy[isYear0 ? "year0" : `fy${fyIdx + 1}`] || unifiedCorpTaxByFy[periodStartYm] || null
        : null;

    if (isYear0) {
      const j19Adj = adjByRowYm.get(`19:${defaultDueYm}`);
      if (j19Adj) {
        const parsed = parseFormulaNumberArg_(j19Adj.formula || j19Adj.raw_value || j19Adj.numeric_value, true);
        if (parsed.isPlaceholder) {
          isPlaceholder = true;
          modelledAmount = null;
        } else if (parsed.num !== null) {
          modelledAmount = round2(-parsed.num);
        }
      } else {
        const c19Val = dueMonthIdx < totalMonths ? readCashTabVal(19, dueMonthIdx) : null;
        if (c19Val !== null) {
          if (Math.abs(c19Val + 1000000) < 0.01) {
            isPlaceholder = true;
            modelledAmount = null;
          } else {
            modelledAmount = round2(-c19Val);
          }
        }
      }
      if (!isPlaceholder && unifiedEntry) {
        modelledAmount = round2(unifiedEntry.modelledTaxTotal);
        taxableProfit = round2(unifiedEntry.taxableProfitTotal);
        effectiveRatePct = unifiedEntry.effectiveRatePct;
        rateMode = unifiedEntry.rateMode;
        rateBasis = unifiedEntry.rateBasis;
      }
    } else {
      const ctExclPipe = readStmtFyTotal(perfValues, 63, fyIdx);
      const ctTiered = readStmtFyTotal(perfValues, 66, fyIdx);
      const profitExDiv = readStmtFyTotal(perfValues, 57, fyIdx);
      const ctInclPipe = readStmtFyTotal(perfValues, 58, fyIdx);
      if (unifiedEntry) {
        modelledAmount = round2(unifiedEntry.modelledTaxTotal);
        ukTieredAmount = round2(unifiedEntry.modelledTaxTotal);
        taxableProfit = round2(unifiedEntry.taxableProfitTotal);
        effectiveRatePct = unifiedEntry.effectiveRatePct;
        rateMode = unifiedEntry.rateMode;
        rateBasis = unifiedEntry.rateBasis;
      } else {
        if (ctExclPipe !== null) modelledAmount = round2(ctExclPipe);
        if (ctTiered !== null) ukTieredAmount = round2(ctTiered);
        if (profitExDiv !== null) taxableProfit = round2(profitExDiv);
      }
      if (isTransfersMode && ctExclPipe !== null) {
        transfersSetAside = round2(ctExclPipe);
      } else if (isTransfersMode && ctInclPipe !== null) {
        transfersSetAside = round2(ctInclPipe);
      }
    }

    const existingBill = billByKey.get(`corp_tax::${periodKey}`) || null;
    const ctInitState =
      isYear0 && initialTaxState?.corpTax && typeof initialTaxState.corpTax === "object"
        ? initialTaxState.corpTax
        : null;
    const ct20Adj = isYear0 ? adjByRowYm.get(`20:${defaultDueYm}`) : null;
    const hasCt20Manual = Boolean(ct20Adj && Math.abs(toFiniteNumOrNull(ct20Adj.numeric_value) || 0) > 0.01);
    const hasCt19Explicit =
      isYear0 &&
      !isPlaceholder &&
      modelledAmount !== null &&
      Math.abs(modelledAmount) > 0.01 &&
      ctInitState?.status !== "estimated";
    const isConfirmedCtInitial = Boolean(
      !isYear0 ||
      isTransfersMode ||
      existingBill ||
      (ctInitState?.status === "confirmed" && (!ctInitState.periodKey || ctInitState.periodKey === periodKey)) ||
      hasCt19Explicit ||
      hasCt20Manual
    );
    const needsInitialConfirmation = Boolean(!isTransfersMode && isYear0 && !isConfirmedCtInitial);
    const initialTaxStatus = !isYear0
      ? null
      : isConfirmedCtInitial
        ? "confirmed"
        : ctInitState?.status === "estimated"
          ? "estimated"
          : "unconfigured";
    const initialTaxBasis = isYear0 ? (existingBill ? "actual_bill" : ctInitState?.basis || null) : null;
    const variance =
      existingBill && modelledAmount !== null
        ? round2(existingBill.actualAmount - modelledAmount)
        : null;
    const variancePct =
      variance !== null && modelledAmount !== null && Math.abs(modelledAmount) > 0.01
        ? round2((variance / Math.abs(modelledAmount)) * 100)
        : null;
    const impliedEffectiveRatePct =
      existingBill && taxableProfit !== null && taxableProfit > 0.01
        ? round2((existingBill.actualAmount / taxableProfit) * 100)
        : null;
    const potVariance =
      existingBill && transfersSetAside !== null
        ? round2(existingBill.actualAmount - transfersSetAside)
        : null;

    const ctMonthlyAccrualsByYm = {};
    if (!isYear0) {
      for (let mo = 0; mo < 12; mo++) {
        const mIdx = fyIdx * 12 + mo;
        const mYm = months[mIdx]?.ym || "";
        if (!mYm) continue;
        const mv = readStmtTabVal(perfValues, 63, mIdx);
        if (mv !== null) ctMonthlyAccrualsByYm[mYm] = round2(mv);
      }
    }

    corpTaxBills.push({
      taxType: "corp_tax",
      periodKey,
      periodStartYm,
      periodEndYm,
      periodLabel,
      defaultDueYm,
      defaultDueLabel: formatYmLabel(defaultDueYm),
      dueMonthIndex: dueMonthIdx,
      fyIndex: fyIdx,
      fyId: isYear0 ? "year0" : `fy${fyIdx + 1}`,
      dueFyId: `fy${fyIdx + 2}`,
      isYear0,
      isPlaceholder,
      needsInitialConfirmation,
      initialTaxStatus,
      initialTaxBasis,
      modelledAmount,
      ukTieredAmount,
      taxableProfit,
      effectiveRatePct,
      rateMode,
      rateBasis,
      impliedEffectiveRatePct,
      transfersSetAside,
      potVariance,
      monthlyAccrualsByYm: ctMonthlyAccrualsByYm,
      existingBill,
      variance,
      variancePct,
      syncStatus: computeBillSyncStatus(existingBill, ctPlan, { modelledAmount, isStaticBasePeriod: isYear0 }),
    });
  }

  return {
    taxPaymentMethod,
    isTransfersMode,
    vatScheme,
    vatQuarters,
    vatQuarterIndex: vatQIdx,
    vatBills,
    corpTaxBills,
    horizonMonths: months.map((m) => ({ ym: m.ym, label: formatYmLabel(m.ym), fyIndex: m.fyIndex })),
  };
}

function enumerateYmRange_(startYm, endYm) {
  const out = [];
  if (!/^\d{4}-\d{2}$/.test(startYm || "") || !/^\d{4}-\d{2}$/.test(endYm || "")) return out;
  let cur = startYm;
  for (let i = 0; i < 60 && cur <= endYm; i++) {
    out.push(cur);
    cur = addMonthsToYm(cur, 1);
  }
  return out;
}

/**
 * Compares the client's saved Tax reserve pot balance against accrued unpaid
 * VAT and Corporation Tax liabilities up to `asOfYm` (defaulting to previous calendar month).
 */
export function computeTaxPotAdequacySummary({
  taxSchedule = null,
  asOfYm = "",
  taxReserveCash = 0,
  hasTaxReserveAccount = false,
  postAsOfTransfersTotal = 0,
  pendingTransferTotal = 0,
} = {}) {
  const londonParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const londonYear = Number(londonParts.find((p) => p.type === "year")?.value || new Date().getUTCFullYear());
  const londonMonth1 = Number(londonParts.find((p) => p.type === "month")?.value || new Date().getUTCMonth() + 1);
  const prevCal = new Date(Date.UTC(londonYear, londonMonth1 - 2, 1));
  const fallbackAsOf = `${prevCal.getUTCFullYear()}-${String(prevCal.getUTCMonth() + 1).padStart(2, "0")}`;
  const effectiveAsOfYm = /^\d{4}-\d{2}$/.test(String(asOfYm || "").trim())
    ? String(asOfYm).trim()
    : fallbackAsOf;

  const cleanReserve = round2(Number(taxReserveCash) || 0);
  const cleanPostTransfers = round2(Math.max(0, Number(postAsOfTransfersTotal) || 0));
  const cleanPendingTransfers = round2(Math.max(0, Number(pendingTransferTotal) || 0));
  let paidAfterAsOfOutflow = 0;
  const accruedItems = [];
  const fmtYmShort_ = (ym) => {
    const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
    if (!m) return String(ym || "").trim() || "—";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const idx = parseInt(m[2], 10) - 1;
    return idx >= 0 && idx < 12 ? `${months[idx]} ${m[1].slice(-2)}` : ym;
  };
  const asOfLabel = fmtYmShort_(effectiveAsOfYm);

  const computeUnpaidForList = (bills = [], taxType = "vat") => {
    let unpaid = 0;
    for (const bill of bills || []) {
      if (!bill || bill.isPlaceholder) continue;
      const startYm = String(bill.periodStartYm || "").trim();
      const endYm = String(bill.periodEndYm || "").trim();
      const isCorpTax = taxType === "corp_tax";
      const rawCashDueYm = String(bill.existingBill?.defaultDueYm || bill.defaultDueYm || "").trim();
      const statutoryCorpTaxDueYm = isCorpTax
        ? (/^\d{4}-\d{2}$/.test(endYm)
            ? addMonthsToYm(endYm, 10)
            : /^\d{4}-\d{2}$/.test(rawCashDueYm)
              ? addMonthsToYm(rawCashDueYm, 1)
              : "")
        : "";
      const dueYm = isCorpTax ? (statutoryCorpTaxDueYm || rawCashDueYm) : rawCashDueYm;
      if (!startYm || startYm > effectiveAsOfYm) continue;

      const periodKey = String(bill.periodKey || startYm);
      const rawPeriodLabel = String(bill.periodLabel || `${fmtYmShort_(startYm)}${endYm && endYm !== startYm ? `–${fmtYmShort_(endYm)}` : ""}`);
      const periodLabel =
        isCorpTax
          ? sanitizeInternalFyPeriodLabel(rawPeriodLabel, { periodStartYm: startYm, periodEndYm: endYm })
          : rawPeriodLabel;
      const dueLabel =
        isCorpTax && dueYm
          ? fmtYmShort_(dueYm)
          : String(bill.defaultDueLabel || (dueYm ? fmtYmShort_(dueYm) : "—"));

      if (bill.existingBill) {
        const status = String(bill.existingBill.status || "").trim().toLowerCase();
        if (status === "paid") {
          const sched = Array.isArray(bill.existingBill.paymentSchedule)
            ? bill.existingBill.paymentSchedule
            : [];
          if (sched.length > 0) {
            for (const leg of sched) {
              const rawLegYm = String(leg?.payment_ym || "").trim();
              const legDueYm =
                isCorpTax && sched.length === 1 && (!rawLegYm || rawLegYm === rawCashDueYm) && statutoryCorpTaxDueYm
                  ? statutoryCorpTaxDueYm
                  : rawLegYm || dueYm;
              const settledYm =
                String(leg?.reconciled_ym || "").trim() ||
                (leg?.paid_at && rawLegYm ? rawLegYm : "");
              if (legDueYm && legDueYm > effectiveAsOfYm && (!settledYm || settledYm > effectiveAsOfYm)) {
                paidAfterAsOfOutflow = round2(paidAfterAsOfOutflow + Math.max(0, Number(leg?.amount) || 0));
              }
            }
          } else {
            const paidAtRaw = String(bill.existingBill.paidAt || "").trim();
            const paidYm = /^\d{4}-\d{2}/.test(paidAtRaw) ? paidAtRaw.slice(0, 7) : "";
            if (dueYm && dueYm > effectiveAsOfYm && (!paidYm || paidYm > effectiveAsOfYm)) {
              paidAfterAsOfOutflow = round2(paidAfterAsOfOutflow + Math.max(0, Number(bill.existingBill.actualAmount) || 0));
            }
          }
          continue;
        }
        const sched = Array.isArray(bill.existingBill.paymentSchedule)
          ? bill.existingBill.paymentSchedule
          : [];
        let itemAmt = 0;
        let nextDueYm = dueYm;
        const breakdownLines = [];
        let breakdownNote = "";
        const totalBillAmt = round2(Math.max(0, Number(bill.existingBill.actualAmount) || 0));
        if (sched.length > 0) {
          let futureSum = 0;
          const futureYms = [];
          for (const leg of sched) {
            const rawLegYm = String(leg?.payment_ym || "").trim();
            const pYm =
              isCorpTax && sched.length === 1 && (!rawLegYm || rawLegYm === rawCashDueYm) && statutoryCorpTaxDueYm
                ? statutoryCorpTaxDueYm
                : rawLegYm;
            const amt = Number(leg?.amount) || 0;
            if (pYm && pYm > effectiveAsOfYm && amt > 0) {
              const rAmt = round2(amt);
              futureSum += rAmt;
              futureYms.push(pYm);
              breakdownLines.push({
                label: sched.length > 1 ? `Instalment due ${fmtYmShort_(pYm)}` : `Confirmed bill (due ${fmtYmShort_(pYm)})`,
                amount: rAmt,
                ym: pYm,
              });
            }
          }
          itemAmt = round2(futureSum);
          if (futureYms.length > 0) {
            futureYms.sort();
            nextDueYm = futureYms[0];
          }
          if (itemAmt <= 0.005 && isCorpTax) {
            breakdownNote = "Confirmed corporation tax liability for this period is zero.";
            breakdownLines.push({
              label: `Confirmed corporation tax bill (${periodLabel})`,
              amount: 0,
              ym: nextDueYm || dueYm,
            });
          } else if (itemAmt < totalBillAmt - 0.005) {
            breakdownNote = "Shows remaining unpaid instalments only.";
          }
        } else if (dueYm && dueYm > effectiveAsOfYm) {
          itemAmt = totalBillAmt;
          breakdownLines.push({
            label: `Confirmed ${isCorpTax ? "corporation tax" : "VAT"} bill (${periodLabel})`,
            amount: itemAmt,
            ym: nextDueYm,
          });
          if (itemAmt <= 0.005 && isCorpTax) {
            breakdownNote = "Confirmed corporation tax liability for this period is zero.";
          }
        }
        if (itemAmt > 0.005 || (isCorpTax && Boolean(nextDueYm && nextDueYm > effectiveAsOfYm))) {
          unpaid += itemAmt;
          accruedItems.push({
            taxType,
            periodKey,
            periodLabel,
            dueYm: nextDueYm,
            dueLabel: nextDueYm ? fmtYmShort_(nextDueYm) : dueLabel,
            status: "actual_unpaid",
            accruedAmount: itemAmt,
            totalBillAmount: totalBillAmt,
            basisLabel: "Confirmed bill",
            breakdownLines,
            ...(breakdownNote ? { breakdownNote } : {}),
          });
        }
        continue;
      }

      if (endYm && endYm <= effectiveAsOfYm) {
        if (dueYm && dueYm > effectiveAsOfYm) {
          const itemAmt = round2(Math.max(0, Number(bill.modelledAmount) || 0));
          if (itemAmt > 0.005 || isCorpTax) {
            const monthlyMap = bill.monthlyAccrualsByYm && typeof bill.monthlyAccrualsByYm === "object"
              ? bill.monthlyAccrualsByYm
              : null;
            const periodYms = enumerateYmRange_(startYm, endYm);
            const breakdownLines = [];
            let breakdownNote = "";
            let rawAccruedTotal = null;
            if (monthlyMap && periodYms.some((ym) => Object.prototype.hasOwnProperty.call(monthlyMap, ym))) {
              let sumMonthly = 0;
              for (const ym of periodYms) {
                if (Object.prototype.hasOwnProperty.call(monthlyMap, ym)) {
                  const mv = round2(Number(monthlyMap[ym]) || 0);
                  sumMonthly += mv;
                  breakdownLines.push({
                    label: fmtYmShort_(ym),
                    amount: mv,
                    ym,
                  });
                }
              }
              sumMonthly = round2(sumMonthly);
              if (Math.abs(sumMonthly - itemAmt) > 0.01) {
                if (itemAmt <= 0.005 && isCorpTax) {
                  if (sumMonthly < -0.005) rawAccruedTotal = sumMonthly;
                  breakdownNote = "Full-year corporation tax liability for this period is zero.";
                } else {
                  breakdownLines.push({
                    label: isCorpTax ? "Annual rate / tier adjustment" : "Period adjustment",
                    amount: round2(itemAmt - sumMonthly),
                  });
                }
              }
            } else {
              breakdownLines.push({
                label: `${isCorpTax ? "Full-year liability" : "VAT return"} (${periodLabel})`,
                amount: itemAmt,
              });
              if (itemAmt <= 0.005 && isCorpTax) {
                breakdownNote = "No corporation tax liability due for this period.";
              }
            }
            unpaid += itemAmt;
            accruedItems.push({
              taxType,
              periodKey,
              periodLabel,
              dueYm,
              dueLabel,
              status: "completed_unpaid",
              accruedAmount: itemAmt,
              totalBillAmount: itemAmt,
              basisLabel: "Completed period (not yet due)",
              breakdownLines,
              ...(rawAccruedTotal !== null ? { rawAccruedTotal } : {}),
              ...(breakdownNote ? { breakdownNote } : {}),
            });
          }
        }
      } else if (startYm <= effectiveAsOfYm && (!endYm || effectiveAsOfYm < endYm)) {
        const monthlyMap = bill.monthlyAccrualsByYm && typeof bill.monthlyAccrualsByYm === "object"
          ? bill.monthlyAccrualsByYm
          : null;
        const elapsedYms = enumerateYmRange_(startYm, effectiveAsOfYm);
        let itemAmt = 0;
        let basisLabel = `Accrued to ${asOfLabel}`;
        const breakdownLines = [];
        let breakdownNote = "";
        let rawAccruedTotal = null;
        if (monthlyMap && elapsedYms.some((ym) => Object.prototype.hasOwnProperty.call(monthlyMap, ym))) {
          let rawAcc = 0;
          for (const ym of elapsedYms) {
            if (Object.prototype.hasOwnProperty.call(monthlyMap, ym)) {
              const mv = round2(Number(monthlyMap[ym]) || 0);
              rawAcc += mv;
              breakdownLines.push({
                label: fmtYmShort_(ym),
                amount: mv,
                ym,
              });
            }
          }
          rawAcc = round2(rawAcc);
          itemAmt = round2(Math.max(0, rawAcc));
          if (rawAcc < -0.005) {
            rawAccruedTotal = rawAcc;
            breakdownNote = "Cumulative monthly accruals are net negative, so zero is required in the tax savings account.";
          } else if (itemAmt <= 0.005 && isCorpTax) {
            breakdownNote = "No corporation tax liability accrued to date for this period.";
          }
        } else if (endYm && Number.isFinite(Number(bill.modelledAmount)) && Number(bill.modelledAmount) > 0) {
          const fullAmt = round2(Number(bill.modelledAmount));
          const totalMonthsInPeriod = Math.max(1, enumerateYmRange_(startYm, endYm).length);
          const ratio = Math.min(1, elapsedYms.length / totalMonthsInPeriod);
          itemAmt = round2(Math.max(0, fullAmt * ratio));
          basisLabel = `Pro-rated to ${asOfLabel} (${elapsedYms.length}/${totalMonthsInPeriod} mo)`;
          breakdownLines.push(
            {
              label: `Full-period forecast (${periodLabel})`,
              amount: fullAmt,
              isInfo: true,
            },
            {
              label: `Pro-rated (${elapsedYms.length} of ${totalMonthsInPeriod} months to ${asOfLabel})`,
              amount: itemAmt,
            }
          );
        } else if (isCorpTax) {
          breakdownLines.push({
            label: `Accrued to ${asOfLabel}`,
            amount: 0,
          });
          breakdownNote = "No corporation tax liability accrued to date for this period.";
        }
        if (itemAmt > 0.005 || isCorpTax) {
          unpaid += itemAmt;
          accruedItems.push({
            taxType,
            periodKey,
            periodLabel,
            dueYm,
            dueLabel,
            status: "accruing",
            accruedAmount: itemAmt,
            totalBillAmount: Number.isFinite(Number(bill.modelledAmount)) ? round2(Math.max(0, Number(bill.modelledAmount))) : null,
            basisLabel,
            breakdownLines,
            ...(rawAccruedTotal !== null ? { rawAccruedTotal } : {}),
            ...(breakdownNote ? { breakdownNote } : {}),
          });
        }
      }
    }
    return round2(unpaid);
  };

  const accruedUnpaidVat = computeUnpaidForList(taxSchedule?.vatBills || [], "vat");
  const accruedUnpaidCorpTax = computeUnpaidForList(taxSchedule?.corpTaxBills || [], "corp_tax");
  accruedItems.sort((a, b) => {
    const dueA = a.dueYm || "9999-99";
    const dueB = b.dueYm || "9999-99";
    if (dueA !== dueB) return dueA.localeCompare(dueB);
    if (a.taxType !== b.taxType) return a.taxType === "vat" ? -1 : 1;
    return String(a.periodKey || "").localeCompare(String(b.periodKey || ""));
  });
  const accruedUnpaidTotal = round2(accruedUnpaidVat + accruedUnpaidCorpTax);
  const effectiveReserve = round2(cleanReserve + cleanPostTransfers - paidAfterAsOfOutflow);
  const surplusOrShortfall = round2(effectiveReserve - accruedUnpaidTotal);
  const coverRatioPct =
    accruedUnpaidTotal > 0.01
      ? Math.round((effectiveReserve / accruedUnpaidTotal) * 100)
      : effectiveReserve >= 0
        ? 100
        : 0;
  const status =
    accruedUnpaidTotal <= 0.01
      ? "clear"
      : surplusOrShortfall >= -0.5
        ? "funded"
        : "shortfall";

  return {
    adequacySchemaVersion: 3,
    asOfYm: effectiveAsOfYm,
    taxReserveCash: effectiveReserve,
    closingTaxReserveCash: cleanReserve,
    postAsOfTransfersTotal: cleanPostTransfers,
    pendingTransferTotal: cleanPendingTransfers,
    paidAfterAsOfOutflow,
    hasTaxReserveAccount: Boolean(hasTaxReserveAccount || Math.abs(effectiveReserve) > 0.005),
    accruedUnpaidVat,
    accruedUnpaidCorpTax,
    accruedUnpaidTotal,
    surplusOrShortfall,
    coverRatioPct,
    status,
    accruedItems,
  };
}

async function fetchClientTaxBillsRows_(supabase, clientId) {
  const status = await checkTaxBillsSchemaStatus(supabase);
  if (!status.taxBillsTableReady) {
    return { schemaStatus: status, rows: [] };
  }
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_tax_bills")
      .select("*")
      .eq("client_id", clientId)
      .order("default_due_ym", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed loading pulse_tax_bills: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return { schemaStatus: status, rows };
}

async function fetchClientCashAdjustmentsRows_(supabase, clientId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_cash_adjustments")
      .select("*")
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed loading pulse_cash_adjustments: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

/**
 * Loads the full VAT & Corporation Tax obligation schedule for PMA Taxes view.
 */
export async function loadClientTaxBillsSchedule({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  bypassSeriesCache = false,
} = {}) {
  const cleanSheetId = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: cleanSheetId,
    clientName,
  }).catch(() => null);

  if (!sbCtx?.clientId || !isSupabaseConfigured()) {
    return {
      success: true,
      schemaReady: false,
      taxPaymentMethod: "Standard",
      isTransfersMode: false,
      vatScheme: "Accrual",
      vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      currencySymbol: "£",
      thousandsSeparator: ",",
      vatBills: [],
      corpTaxBills: [],
      horizonMonths: [],
      corpTaxConfig: normalizeCorpTaxConfig(null),
      unifiedCorpTaxByFy: {},
    };
  }

  const supabase = getSupabaseAdmin();
  const [tki, finRes, billsWrap, adjRows, series, compSchema] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase, bypassCache: Boolean(bypassSeriesCache) }).catch(() => null),
    loadRelationalFinancialGrids(sbCtx, ["VAT", "Performance", "Cash"], { includeCashAdjustments: false }).catch(() => ({ bundle: null, tabs: {} })),
    fetchClientTaxBillsRows_(supabase, sbCtx.clientId),
    fetchClientCashAdjustmentsRows_(supabase, sbCtx.clientId).catch(() => []),
    loadClientContinuousMetricSeries(sbCtx, { bypassCache: Boolean(bypassSeriesCache) }).catch(() => null),
    checkCashAdjustmentsSchemaStatus(supabase).catch(() => ({ itemsTableReady: false })),
  ]);
  let composableItems = [];
  if (compSchema?.itemsTableReady) {
    const { data: compRows } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("id, target_row_key, period_ym, pipeline_scope, effect_mode, amount, is_active")
        .eq("client_id", sbCtx.clientId)
        .in("target_row_key", ["vat_adjustment", "corporation_tax_adjustment"])
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (Array.isArray(compRows)) composableItems = compRows;
  }

  const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: finRes?.bundle }).catch(() => null);
  const dual = tki ? computeDualFyCalendars(tki) : null;
  const fyCalendar = dual?.pulseFyCalendar || tki?.fyCalendar || null;
  const bridgeFyCalendar = dual?.bridgeFyCalendar || tki?.bridgeFyCalendar || null;

  const vatValues = finRes?.tabs?.VAT
    ? sliceFinancialTabValues(finRes.tabs.VAT, "VAT", { startRow0: 0, endRow0: 34, startCol0: 0, endCol0: 49, formatted: false })
    : [];
  const perfValues = finRes?.tabs?.Performance
    ? sliceFinancialTabValues(finRes.tabs.Performance, "Performance", { startRow0: 0, endRow0: 82, startCol0: 0, endCol0: 49, formatted: false })
    : [];
  const cashValues = finRes?.tabs?.Cash
    ? sliceFinancialTabValues(finRes.tabs.Cash, "Cash", { startRow0: 0, endRow0: 75, startCol0: 0, endCol0: 36, formatted: false })
    : [];

  const unifiedRes = series
    ? buildUnifiedCorpTaxByFyFromSeries({
        series,
        tenantKeyInfo: tki || series.tenantKeyInfo || {},
        corpTaxBills: billsWrap.rows || [],
      })
    : { byKey: {} };

  const schedule = buildClientTaxObligationPeriods({
    tenantKeyInfo: tki || {},
    fyCalendar,
    bridgeFyCalendar,
    vatValues,
    perfValues,
    cashValues,
    finBundle: finRes?.bundle || null,
    series: series || null,
    cashAdjustments: adjRows,
    composableItems,
    taxBills: billsWrap.rows,
    unifiedCorpTaxByFy: unifiedRes.byKey,
  });

  return {
    success: true,
    schemaReady: billsWrap.schemaStatus.schemaReady,
    taxBillsTableReady: billsWrap.schemaStatus.taxBillsTableReady,
    cashManagedColsReady: billsWrap.schemaStatus.cashManagedColsReady,
    currencySymbol: kiCtx?.currencySymbol || tki?.currency_symbol || "£",
    thousandsSeparator: kiCtx?.thousandsSeparator || tki?.thousands_separator || ",",
    corpTaxConfig: normalizeCorpTaxConfig(tki?.key_info_extra?.corpTaxConfig),
    unifiedCorpTaxByFy: unifiedRes.byKey || {},
    ...schedule,
  };
}

/**
 * Synchronizes `pulse_tax_bills` for a given `taxType` onto `pulse_cash_adjustments`,
 * respecting bank-reconciled or manually edited Cash cells (`managed_by_tax_bills = false`)
 * unless `forceReapply = true`.
 */
async function prepareTaxBillsCashSyncPlan_(
  supabase,
  sbCtx,
  taxType,
  {
    forceReapply = false,
    tki = null,
    finRes = null,
    allBills = null,
  } = {}
) {
  const schemaStatus = await checkTaxBillsSchemaStatus(supabase);
  if (!schemaStatus.taxBillsTableReady) {
    return {
      skippedMonths: [],
      vatPlaceholderTouched: false,
      vatPayload: [],
      toDeleteIds: [],
      toUpsert: [],
      toInsert: [],
      changedCount: 0,
    };
  }

  const [resolvedTki, resolvedFin, billsWrap, existingAdjustments, schema8ef, schema9] = await Promise.all([
    tki ? Promise.resolve(tki) : loadTenantKeyInfo(sbCtx.clientId, { supabase }),
    finRes ? Promise.resolve(finRes) : loadRelationalFinancialGrids(sbCtx, ["VAT", "Cash"], { includeCashAdjustments: false }).catch(() => ({ tabs: {} })),
    allBills ? Promise.resolve({ rows: allBills }) : fetchClientTaxBillsRows_(supabase, sbCtx.clientId),
    fetchClientCashAdjustmentsRows_(supabase, sbCtx.clientId),
    checkPhase8efSchemaStatus(),
    checkPhase9FoundationSchemaStatus({ supabase }),
  ]);

  const dual = resolvedTki ? computeDualFyCalendars(resolvedTki) : null;
  const fyCalendar = dual?.pulseFyCalendar || resolvedTki?.fyCalendar || null;
  const bridgeFyCalendar = dual?.bridgeFyCalendar || resolvedTki?.bridgeFyCalendar || null;
  const isTransfersMode = String(resolvedTki?.tax_payment_method || "Standard").trim().toLowerCase().startsWith("transfer");
  const vatScheme = String(resolvedTki?.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash")
    ? "Cash"
    : "Accrual";
  const vatQIdx = computeVatQuarterIndex(resolvedTki || {}, fyCalendar);
  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];

  const vatValues = resolvedFin?.tabs?.VAT
    ? sliceFinancialTabValues(resolvedFin.tabs.VAT, "VAT", { startRow0: 0, endRow0: 34, startCol0: 0, endCol0: 49, formatted: false })
    : [];
  const cashValues = resolvedFin?.tabs?.Cash
    ? sliceFinancialTabValues(resolvedFin.tabs.Cash, "Cash", { startRow0: 0, endRow0: 75, startCol0: 0, endCol0: 36, formatted: false })
    : [];

  // Check & handle Year 0 CT placeholder (-1,000,000) and Initial VAT placeholders (50,000)
  const normBills = (billsWrap.rows || []).map(normalizeBillRow_).filter((b) => b && b.taxType === taxType);
  const initialVatPlaceholderYms = new Set();
  const vatSchedRow = vatScheme === "Cash" ? 34 : 32;
  const bridgeOffsetMonths = Math.max(
    0,
    bridgeFyCalendar?.months?.[0]?.ym && fyCalendar?.monthByYm?.has(bridgeFyCalendar.months[0].ym)
      ? fyCalendar.monthByYm.get(bridgeFyCalendar.months[0].ym).index
      : 0
  );
  const readVatSched = (m) => {
    const bm = m - bridgeOffsetMonths;
    if (bm < 0 || bm >= 12) return null;
    return toFiniteNumOrNull(vatValues?.[vatSchedRow - 1]?.[6 + bm]);
  };
  for (let m = 0; m < Math.min(4, months.length); m++) {
    if (vatQIdx !== (m % 3) + 1) continue;
    const sv = readVatSched(m);
    if (sv !== null && Math.abs(sv - 50000) < 0.01 && months[m]?.ym) {
      initialVatPlaceholderYms.add(months[m].ym);
    }
  }

  let y0BaseIsPlaceholder = false;
  const y0DueYm = months[8]?.ym || "";
  const existingJ19 = y0DueYm
    ? existingAdjustments.find((a) => Number(a.sheet_row_num) === 19 && String(a.period_ym || "").trim() === y0DueYm)
    : null;
  if (y0DueYm) {
    if (existingJ19) {
      const parsed = parseFormulaNumberArg_(existingJ19.formula || existingJ19.raw_value || existingJ19.numeric_value, true);
      y0BaseIsPlaceholder = parsed.isPlaceholder;
    } else if (bridgeOffsetMonths === 0) {
      const c19Val = toFiniteNumOrNull(cashValues?.[18]?.[9]);
      if (c19Val !== null && Math.abs(c19Val + 1000000) < 0.01) {
        y0BaseIsPlaceholder = true;
      }
    }
  }

  let vatPlaceholderTouched = false;
  const vatPayload = [];
  const extraUpserts = [];
  const extraInserts = [];

  // Handle Year 0 CT placeholder replacement cleanly when saving Year 0 bill
  if (taxType === "corp_tax" && y0BaseIsPlaceholder && !isTransfersMode && y0DueYm) {
    const y0StartYm = addMonthsToYm(months[0]?.ym || "", -12);
    const y0EndYm = addMonthsToYm(months[0]?.ym || "", -1);
    const y0Bill = normBills.find((b) => b.periodKey === `${y0StartYm}..${y0EndYm}`);
    if (y0Bill && y0Bill.cashflowMode === "standard") {
      // Eliminate the -1,000,000 placeholder in Cash!J19/J61 so Row 20 carries the clean self-adjusting formula
      const baseSigned = 0;
      const bridgeColIdx = monthYmToCashColIdx(y0DueYm, bridgeFyCalendar);
      const colIdxVal = bridgeColIdx > 0 ? bridgeColIdx : 9;

      for (const [rNum, lKey, perfCell] of [
        [19, "Corporation tax", "N63"],
        [61, "Corporation tax incl pipeline", "N58"],
      ]) {
        const ex = existingAdjustments.find((a) => Number(a.sheet_row_num) === rNum && String(a.period_ym || "").trim() === y0DueYm);
        const sem = buildCashSemanticKeys_({ rowNum: rNum, colIdx: colIdxVal, lineKey: ex?.line_key || lKey, periodYm: y0DueYm });
        const rec = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          sheet_row_num: rNum,
          sheet_col_idx: colIdxVal,
          period_ym: y0DueYm,
          line_key: ex?.line_key || lKey,
          ...(schema8ef?.cashReady ? { section_key: sem.section_key, semantic_line_key: ex?.semantic_line_key || sem.semantic_line_key } : {}),
          formula: `=if(KeyInfo!$B$10="Transfers",-Performance!${perfCell},${baseSigned})`,
          raw_value: baseSigned,
          numeric_value: baseSigned,
          cell_note: ex?.cell_note || "",
        };
        if (ex?.id) extraUpserts.push({ id: ex.id, ...rec });
        else extraInserts.push(rec);
      }
    }
  }

  // Handle initial VAT slot placeholder replacement (`50000`) when saving an initial VAT bill
  if (taxType === "vat" && initialVatPlaceholderYms.size > 0 && !isTransfersMode) {
    const vatTargetsToWrite = [];
    for (let m = 0; m < Math.min(4, months.length); m++) {
      const ym = months[m]?.ym || "";
      if (!initialVatPlaceholderYms.has(ym)) continue;
      const pKey = `${addMonthsToYm(ym, -4)}..${addMonthsToYm(ym, -2)}`;
      const matchingBill = normBills.find((b) => b.periodKey === pKey);
      if (!matchingBill || matchingBill.cashflowMode !== "standard") continue;
      // Eliminate the +50,000 placeholder in VAT!G32:J35 so Row 22 carries the clean self-adjusting formula
      const nextSlotVal = 0;
      vatTargetsToWrite.push({ m, nextSlotVal });
    }
    if (vatTargetsToWrite.length > 0) {
      const { data: existingVatRows } = await supabase
        .from("pulse_vat_schedules")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("row_index", [32, 33, 34, 35]);
      const vatByRow = new Map((existingVatRows || []).map((r) => [Number(r.row_index), r]));
      for (const rNum of [32, 33, 34, 35]) {
        const cur = vatByRow.get(rNum);
        const fy1 = Array.isArray(cur?.fy1_months) ? [...cur.fy1_months] : Array(12).fill(0);
        while (fy1.length < 12) fy1.push(0);
        const rawRow = Array.isArray(cur?.raw_row) ? [...cur.raw_row] : Array(50).fill("");
        while (rawRow.length < 50) rawRow.push("");
        for (const { m, nextSlotVal } of vatTargetsToWrite) {
          fy1[m] = nextSlotVal;
          rawRow[6 + m] = nextSlotVal;
        }
        const rowOut = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          row_index: rNum,
          scheme: cur?.scheme || (rNum <= 33 ? "accrual" : "cash"),
          line_label: cur?.line_label || `VAT payment schedule (row ${rNum})`,
          fy1_months: fy1,
          fy2_months: cur?.fy2_months || Array(12).fill(0),
          fy3_months: cur?.fy3_months || Array(12).fill(0),
          fy_months_by_index: {
            ...(cur?.fy_months_by_index && typeof cur.fy_months_by_index === "object" ? cur.fy_months_by_index : {}),
            0: [...fy1],
          },
          raw_row: rawRow,
        };
        vatPayload.push(rowOut);
      }
      vatPlaceholderTouched = true;
    }
  }

  const plan = computeExpectedCashAdjustmentsForTaxType({
    taxType,
    bills: normBills.map((b) => {
      const mIdx = fyCalendar?.monthByYm?.get(b.defaultDueYm)?.index;
      return { ...b, fyIndex: mIdx === 8 ? -1 : b.fyIndex };
    }),
    isTransfersMode,
    fyCalendar,
    bridgeFyCalendar,
    existingAdjustments,
    y0BaseIsPlaceholder,
    initialVatPlaceholderYms,
  });

  /** @type {Record<string, any>[]} */
  const toUpsert = [...extraUpserts];
  /** @type {Record<string, any>[]} */
  const toInsert = [...extraInserts];
  const toDeleteIds = [];
  const skippedMonths = [];

  // Preserve composable cash adjustment items (0056) layered on top of confirmed tax bills
  const targetRowKeyForTax = taxType === "vat" ? "vat_adjustment" : "corporation_tax_adjustment";
  const compSchema = await checkCashAdjustmentsSchemaStatus(supabase);
  const compItemsByYm = new Map();
  if (compSchema.itemsTableReady) {
    const { data: compRows } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_cash_adjustment_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("target_row_key", targetRowKeyForTax)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const cr of compRows || []) {
      const cYm = String(cr.period_ym || "").trim();
      if (!YM_RE.test(cYm)) continue;
      if (!compItemsByYm.has(cYm)) compItemsByYm.set(cYm, []);
      compItemsByYm.get(cYm).push(cr);
    }
  }
  const currencySymbol = String(resolvedTki?.currency_symbol || tki?.currency_symbol || "£").trim() || "£";
  const bridgeYmToColIdx = new Map();
  const bMonths = Array.isArray(bridgeFyCalendar?.months) ? bridgeFyCalendar.months : (fyCalendar?.months || []).slice(0, 36);
  for (let i = 0; i < Math.min(36, bMonths.length); i++) {
    if (bMonths[i]?.ym) bridgeYmToColIdx.set(bMonths[i].ym, i + 1);
  }
  const pulseYmToColIdx = new Map();
  const pMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  for (let i = 0; i < Math.min(240, pMonths.length); i++) {
    if (pMonths[i]?.ym) pulseYmToColIdx.set(pMonths[i].ym, i + 1);
  }

  for (const [ym, desired] of plan.desiredByYm.entries()) {
    const ex = plan.existingAdjByYm.get(ym);
    const activeCompItems = compItemsByYm.get(ym) || [];
    if (activeCompItems.length > 0) {
      const compiled = compileCategoryMonthProjection({
        targetRowKey: targetRowKeyForTax,
        periodYm: ym,
        activeItems: activeCompItems,
        taxBillDesired: desired,
        bridgeColIdx: bridgeYmToColIdx.get(ym) ?? null,
        pulseColIdx: pulseYmToColIdx.get(ym) ?? null,
        currencySymbol,
      });
      if (compiled.primary) {
        const lineKey = ex?.line_key || compiled.primary.line_key;
        const primaryManaged = Boolean(compiled.primary.managed_by_tax_bills);
        const rec = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          sheet_row_num: compiled.primary.sheet_row_num,
          sheet_col_idx: compiled.primary.sheet_col_idx ?? (ex?.sheet_col_idx ?? null),
          period_ym: ym,
          line_key: lineKey,
          ...(schema8ef?.cashReady
            ? { section_key: "primary", semantic_line_key: ex?.semantic_line_key || compiled.primary.semantic_line_key }
            : {}),
          formula: compiled.primary.formula,
          ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: compiled.primary.semantic_formula } : {}),
          numeric_value: compiled.primary.numeric_value,
          raw_value: compiled.primary.raw_value,
          cell_note: compiled.primary.cell_note,
          ...(schemaStatus.cashManagedColsReady
            ? { managed_by_tax_bills: primaryManaged, managed_tax_bill_ids: primaryManaged ? desired.billIds : [] }
            : {}),
        };
        if (ex?.id) toUpsert.push({ id: ex.id, ...rec });
        else toInsert.push(rec);
      }
      if (compiled.secondary && (taxType === "vat" || taxType === "corp_tax")) {
        const secDesired = taxType === "vat" ? plan.secondaryDesiredByYm?.get(ym) : null;
        const secRowNum = taxType === "vat" ? 64 : 62;
        const secEx = plan.existingSecondaryAdjByYm?.get(ym);
        const secManaged = Boolean(compiled.secondary.managed_by_tax_bills);
        const secRec = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          sheet_row_num: compiled.secondary.sheet_row_num || secRowNum,
          sheet_col_idx: compiled.secondary.sheet_col_idx ?? (secEx?.sheet_col_idx ?? null),
          period_ym: ym,
          line_key: secEx?.line_key || compiled.secondary.line_key,
          ...(schema8ef?.cashReady
            ? { section_key: "secondary", semantic_line_key: secEx?.semantic_line_key || compiled.secondary.semantic_line_key }
            : {}),
          formula: compiled.secondary.formula,
          ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: compiled.secondary.semantic_formula } : {}),
          numeric_value: compiled.secondary.numeric_value,
          raw_value: compiled.secondary.raw_value,
          cell_note: compiled.secondary.cell_note,
          ...(schemaStatus.cashManagedColsReady
            ? {
                managed_by_tax_bills: secManaged,
                managed_tax_bill_ids: secManaged ? (secDesired?.billIds || desired.billIds) : [],
              }
            : {}),
        };
        if (secEx?.id) toUpsert.push({ id: secEx.id, ...secRec });
        else toInsert.push(secRec);
      }
      continue;
    }
    if (ex && schemaStatus.cashManagedColsReady && ex.managed_by_tax_bills === false && hasNonEmptyManualAdjustment_(ex) && !forceReapply) {
      skippedMonths.push(ym);
      continue;
    }
    const lineKey = ex?.line_key || desired.lineKey;
    const sem = buildCashSemanticKeys_({
      rowNum: desired.sheetRowNum,
      colIdx: desired.sheetColIdx ?? 0,
      lineKey,
      periodYm: ym,
    });
    /** @type {Record<string, any>} */
    const rec = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      sheet_row_num: desired.sheetRowNum,
      sheet_col_idx: desired.bridgeColIdx || (ex?.sheet_col_idx ?? null),
      period_ym: ym,
      line_key: lineKey,
      ...(schema8ef?.cashReady ? { section_key: sem.section_key, semantic_line_key: ex?.semantic_line_key || sem.semantic_line_key } : {}),
      formula: desired.formula,
      ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: desired.semanticFormula } : {}),
      numeric_value: desired.numericValue,
      raw_value: desired.rawValue,
      cell_note: desired.cellNote,
      ...(schemaStatus.cashManagedColsReady
        ? { managed_by_tax_bills: true, managed_tax_bill_ids: desired.billIds }
        : {}),
    };
    if (ex?.id) toUpsert.push({ id: ex.id, ...rec });
    else toInsert.push(rec);
  }

  for (const obsYm of plan.obsoleteManagedYms) {
    const ex = plan.existingAdjByYm.get(obsYm);
    const activeCompItems = compItemsByYm.get(obsYm) || [];
    if (activeCompItems.length > 0 && ex?.id) {
      // Tax bill removed, but keep composable adjustments active!
      const compiled = compileCategoryMonthProjection({
        targetRowKey: targetRowKeyForTax,
        periodYm: obsYm,
        activeItems: activeCompItems,
        taxBillDesired: null,
        bridgeColIdx: bridgeYmToColIdx.get(obsYm) ?? null,
        pulseColIdx: pulseYmToColIdx.get(obsYm) ?? null,
        currencySymbol,
      });
      if (compiled.primary) {
        toUpsert.push({
          id: ex.id,
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          sheet_row_num: compiled.primary.sheet_row_num,
          sheet_col_idx: compiled.primary.sheet_col_idx ?? (ex.sheet_col_idx ?? null),
          period_ym: obsYm,
          line_key: ex.line_key || compiled.primary.line_key,
          ...(schema8ef?.cashReady
            ? { section_key: "primary", semantic_line_key: ex.semantic_line_key || compiled.primary.semantic_line_key }
            : {}),
          formula: compiled.primary.formula,
          ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: compiled.primary.semantic_formula } : {}),
          numeric_value: compiled.primary.numeric_value,
          raw_value: compiled.primary.raw_value,
          cell_note: compiled.primary.cell_note,
          ...(schemaStatus.cashManagedColsReady
            ? { managed_by_tax_bills: false, managed_tax_bill_ids: [] }
            : {}),
        });
      } else {
        toDeleteIds.push(ex.id);
      }
      continue;
    }
    if (ex?.id) toDeleteIds.push(ex.id);
  }

  // B01-02: Keep Cash Table 2 Row 64 paired with Standard-mode confirmed VAT bills so pipeline VAT never leaks
  if (taxType === "vat" && plan.secondaryDesiredByYm instanceof Map) {
    for (const [ym, desired] of plan.secondaryDesiredByYm.entries()) {
      // Skip YMs already compiled via `compItemsByYm` in the primary loop above
      if ((compItemsByYm.get(ym) || []).length > 0 && plan.desiredByYm.has(ym)) continue;
      const ex = plan.existingSecondaryAdjByYm?.get(ym);
      const activeSecCompItems = compItemsByYm.get(ym) || [];
      if (activeSecCompItems.length > 0) {
        const compiledSec = compileCategoryMonthProjection({
          targetRowKey: targetRowKeyForTax,
          periodYm: ym,
          activeItems: activeSecCompItems,
          taxBillDesired: plan.desiredByYm.get(ym) || desired,
          bridgeColIdx: bridgeYmToColIdx.get(ym) ?? null,
          pulseColIdx: pulseYmToColIdx.get(ym) ?? null,
          currencySymbol,
        });
        if (compiledSec.secondary) {
          const secManaged = Boolean(compiledSec.secondary.managed_by_tax_bills);
          const rec = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName || "",
            sheet_row_num: compiledSec.secondary.sheet_row_num || 64,
            sheet_col_idx: compiledSec.secondary.sheet_col_idx ?? (ex?.sheet_col_idx ?? null),
            period_ym: ym,
            line_key: ex?.line_key || compiledSec.secondary.line_key,
            ...(schema8ef?.cashReady
              ? { section_key: "secondary", semantic_line_key: ex?.semantic_line_key || compiledSec.secondary.semantic_line_key }
              : {}),
            formula: compiledSec.secondary.formula,
            ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: compiledSec.secondary.semantic_formula } : {}),
            numeric_value: compiledSec.secondary.numeric_value,
            raw_value: compiledSec.secondary.raw_value,
            cell_note: compiledSec.secondary.cell_note,
            ...(schemaStatus.cashManagedColsReady
              ? { managed_by_tax_bills: secManaged, managed_tax_bill_ids: secManaged ? desired.billIds : [] }
              : {}),
          };
          if (ex?.id) toUpsert.push({ id: ex.id, ...rec });
          else toInsert.push(rec);
        }
        continue;
      }
      if (ex && schemaStatus.cashManagedColsReady && ex.managed_by_tax_bills === false && hasNonEmptyManualAdjustment_(ex) && !forceReapply) {
        continue;
      }
      const lineKey = ex?.line_key || desired.lineKey;
      const sem = buildCashSemanticKeys_({
        rowNum: 64,
        colIdx: desired.sheetColIdx ?? 0,
        lineKey,
        periodYm: ym,
      });
      /** @type {Record<string, any>} */
      const rec = {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        sheet_row_num: 64,
        sheet_col_idx: desired.bridgeColIdx || (ex?.sheet_col_idx ?? null),
        period_ym: ym,
        line_key: lineKey,
        ...(schema8ef?.cashReady ? { section_key: sem.section_key, semantic_line_key: ex?.semantic_line_key || sem.semantic_line_key } : {}),
        formula: desired.formula,
        ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: desired.semanticFormula } : {}),
        numeric_value: desired.numericValue,
        raw_value: desired.rawValue,
        cell_note: desired.cellNote,
        ...(schemaStatus.cashManagedColsReady
          ? { managed_by_tax_bills: true, managed_tax_bill_ids: desired.billIds }
          : {}),
      };
      if (ex?.id) toUpsert.push({ id: ex.id, ...rec });
      else toInsert.push(rec);
    }
    for (const obsYm of plan.obsoleteSecondaryManagedYms || []) {
      const ex = plan.existingSecondaryAdjByYm?.get(obsYm);
      const activeSecCompItems = compItemsByYm.get(obsYm) || [];
      if (activeSecCompItems.length > 0 && ex?.id) {
        const compiledSec = compileCategoryMonthProjection({
          targetRowKey: targetRowKeyForTax,
          periodYm: obsYm,
          activeItems: activeSecCompItems,
          taxBillDesired: null,
          bridgeColIdx: bridgeYmToColIdx.get(obsYm) ?? null,
          pulseColIdx: pulseYmToColIdx.get(obsYm) ?? null,
          currencySymbol,
        });
        if (compiledSec.secondary) {
          toUpsert.push({
            id: ex.id,
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName || "",
            sheet_row_num: compiledSec.secondary.sheet_row_num || 64,
            sheet_col_idx: compiledSec.secondary.sheet_col_idx ?? (ex.sheet_col_idx ?? null),
            period_ym: obsYm,
            line_key: ex.line_key || compiledSec.secondary.line_key,
            ...(schema8ef?.cashReady
              ? { section_key: "secondary", semantic_line_key: ex.semantic_line_key || compiledSec.secondary.semantic_line_key }
              : {}),
            formula: compiledSec.secondary.formula,
            ...(schema9?.cashSemanticFormulaReady ? { semantic_formula: compiledSec.secondary.semantic_formula } : {}),
            numeric_value: compiledSec.secondary.numeric_value,
            raw_value: compiledSec.secondary.raw_value,
            cell_note: compiledSec.secondary.cell_note,
            ...(schemaStatus.cashManagedColsReady
              ? { managed_by_tax_bills: false, managed_tax_bill_ids: [] }
              : {}),
          });
        } else {
          toDeleteIds.push(ex.id);
        }
        continue;
      }
      if (ex?.id) toDeleteIds.push(ex.id);
    }
  }

  return {
    skippedMonths,
    vatPlaceholderTouched,
    vatPayload,
    toDeleteIds,
    toUpsert,
    toInsert,
    changedCount: toDeleteIds.length + toUpsert.length + toInsert.length,
  };
}

async function applyTaxBillsCashSyncPlan_(supabase, sbCtx, syncPlan) {
  if (syncPlan.vatPayload.length > 0) {
    const { error: vatErr } = await supabase
      .from("pulse_vat_schedules")
      .upsert(syncPlan.vatPayload, { onConflict: "client_id,row_index" });
    if (vatErr) throw new Error(`Failed updating initial VAT schedule placeholder: ${vatErr.message}`);
  }
  if (syncPlan.toDeleteIds.length > 0) {
    const { error } = await supabase
      .from("pulse_cash_adjustments")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", syncPlan.toDeleteIds);
    if (error) throw new Error(`Failed clearing obsolete tax-bill Cash adjustments: ${error.message}`);
  }
  if (syncPlan.toUpsert.length > 0) {
    const { error } = await supabase.from("pulse_cash_adjustments").upsert(syncPlan.toUpsert, { onConflict: "id" });
    if (error) throw new Error(`Failed updating tax-bill Cash adjustments: ${error.message}`);
  }
  if (syncPlan.toInsert.length > 0) {
    const { error } = await supabase.from("pulse_cash_adjustments").insert(syncPlan.toInsert);
    if (error) throw new Error(`Failed inserting tax-bill Cash adjustments: ${error.message}`);
  }
}

/**
 * Confirms or updates an actual VAT or Corporation Tax bill, projects its
 * self-adjusting Cash offsets, triggers pure-relational recalculation +
 * Sheet Bridge outbound sync, and invalidates PMA + Portal caches.
 */
/**
 * @param {object} [params]
 * @param {string} [params.clientId]
 * @param {string} [params.clientName]
 * @param {string} [params.clientSheetId]
 * @param {Record<string, any>} [params.payload]
 * @param {string} [params.userEmail]
 * @param {boolean} [params.forceReapply]
 */
export async function upsertClientTaxBill({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  payload = {},
  userEmail = "",
  forceReapply = false,
} = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Database is not configured.");
  }
  const cleanSheetId = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: cleanSheetId,
    clientName,
  }).catch(() => null);
  if (!sbCtx?.clientId) {
    throw new Error("Client could not be resolved.");
  }

  const supabase = getSupabaseAdmin();
  const schemaStatus = await checkTaxBillsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    throw new Error("Actual tax bills database migration (0044) has not been applied yet.");
  }

  const taxType = String(payload.taxType || payload.tax_type || "").trim().toLowerCase();
  if (!VALID_TAX_TYPES.has(taxType)) {
    throw new Error("Invalid tax type. Expected 'vat' or 'corp_tax'.");
  }

  const periodStartYm = String(payload.periodStartYm || payload.period_start_ym || "").trim();
  const periodEndYm = String(payload.periodEndYm || payload.period_end_ym || "").trim();
  const defaultDueYm = String(payload.defaultDueYm || payload.default_due_ym || "").trim();
  const periodKey = String(payload.periodKey || payload.period_key || `${periodStartYm}..${periodEndYm}`).trim();
  if (!YM_RE.test(periodStartYm) || !YM_RE.test(periodEndYm) || !YM_RE.test(defaultDueYm) || !periodKey) {
    throw new Error("Valid period bounds and due month (YYYY-MM) are required.");
  }

  const actualAmount = toFiniteNumOrNull(payload.actualAmount ?? payload.actual_amount);
  if (actualAmount === null) {
    throw new Error("Actual bill amount must be a valid finite number.");
  }
  const roundedActual = round2(actualAmount);

  const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
  const isTransfersMode = String(tki?.tax_payment_method || "Standard").trim().toLowerCase().startsWith("transfer");

  const requestedMode = String(payload.cashflowMode || payload.cashflow_mode || (isTransfersMode ? "transfers_pot_only" : "standard")).trim();
  if (!VALID_CASHFLOW_MODES.has(requestedMode)) {
    throw new Error("Invalid cashflow mode for tax bill.");
  }
  const cashflowMode = isTransfersMode
    ? requestedMode === "transfers_rebalance"
      ? "transfers_rebalance"
      : "transfers_pot_only"
    : "standard";

  let paymentSchedule = [];
  let rebalanceSchedule = [];
  if (cashflowMode === "standard") {
    paymentSchedule = normalizeScheduleEntries(payload.paymentSchedule ?? payload.payment_schedule, {
      allowEmpty: false,
      defaultYm: defaultDueYm,
      fallbackAmount: roundedActual,
    });
    const sumSched = round2(paymentSchedule.reduce((acc, s) => acc + s.amount, 0));
    if (Math.abs(sumSched - roundedActual) > 0.02) {
      throw new Error(
        `Instalment amounts (${sumSched.toFixed(2)}) must sum to the actual bill amount (${roundedActual.toFixed(2)}).`
      );
    }
  } else if (cashflowMode === "transfers_rebalance") {
    rebalanceSchedule = normalizeScheduleEntries(payload.rebalanceSchedule ?? payload.rebalance_schedule, {
      allowEmpty: false,
      defaultYm: defaultDueYm,
      fallbackAmount: toFiniteNumOrNull(payload.rebalanceAmount) ?? 0,
    });
  }

  const status = VALID_STATUSES.has(String(payload.status || "confirmed").trim())
    ? String(payload.status || "confirmed").trim()
    : "confirmed";
  const modelledSnapshot = toFiniteNumOrNull(payload.modelledAmountSnapshot ?? payload.modelled_amount_snapshot);
  const rawPeriodLabel = String(payload.periodLabel || payload.period_label || "").trim().slice(0, 120);
  const periodLabel =
    taxType === "corp_tax"
      ? sanitizeInternalFyPeriodLabel(rawPeriodLabel, { periodStartYm, periodEndYm }).slice(0, 120)
      : rawPeriodLabel;
  const source = String(payload.source || "Client").trim().slice(0, 80);
  const reference = String(payload.reference || "").trim().slice(0, 120);
  const notes = String(payload.notes || "").trim().slice(0, 1000);
  const nowIso = new Date().toISOString();

  const existingBillsWrap = await fetchClientTaxBillsRows_(supabase, sbCtx.clientId).catch(() => ({ rows: [] }));
  const existingMatchBill = (existingBillsWrap.rows || []).find(
    (r) => r.tax_type === taxType && r.period_key === periodKey
  );
  const billRowId = existingMatchBill?.id || crypto.randomUUID();
  const billRecord = {
    id: billRowId,
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || clientName || "",
    tax_type: taxType,
    period_key: periodKey,
    period_start_ym: periodStartYm,
    period_end_ym: periodEndYm,
    period_label: periodLabel,
    default_due_ym: defaultDueYm,
    actual_amount: roundedActual,
    modelled_amount_snapshot: modelledSnapshot !== null ? round2(modelledSnapshot) : null,
    cashflow_mode: cashflowMode,
    payment_schedule: paymentSchedule,
    rebalance_schedule: rebalanceSchedule,
    status,
    source,
    reference,
    notes,
    confirmed_by: String(userEmail || "PMA User").slice(0, 160),
    confirmed_at: nowIso,
    paid_at: status === "paid" ? nowIso : null,
  };
  const nextAllBills = [
    ...(existingBillsWrap.rows || []).filter((r) => !(r.tax_type === taxType && r.period_key === periodKey)),
    billRecord,
  ];
  const syncPlan = await prepareTaxBillsCashSyncPlan_(supabase, sbCtx, taxType, {
    forceReapply,
    tki,
    allBills: nextAllBills,
  });

  let savedRow = null;
  let committedBillViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("apply_tax_bill_and_cash_sync_tx", {
      p_client_id: sbCtx.clientId,
      p_op: "upsert_bill",
      p_tax_bill_row: billRecord,
      p_delete_bill_id: null,
      p_vat_rows: syncPlan.vatPayload,
      p_cash_delete_ids: syncPlan.toDeleteIds,
      p_cash_upserts: syncPlan.toUpsert,
      p_cash_inserts: syncPlan.toInsert,
    });
    if (!rpcRes?.error && rpcRes?.data?.ok) {
      savedRow = rpcRes.data.bill || billRecord;
      committedBillViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed saving actual tax bill atomically: ${rpcRes.error.message}`);
    }
  }

  let syncRes = {
    skippedMonths: syncPlan.skippedMonths,
    vatPlaceholderTouched: syncPlan.vatPlaceholderTouched,
    changedCount: syncPlan.changedCount,
  };
  if (!committedBillViaRpc) {
    const { data: upsertedRow, error: upsertErr } = await supabase
      .from("pulse_tax_bills")
      .upsert(billRecord, { onConflict: "client_id,tax_type,period_key" })
      .select("*")
      .single();
    if (upsertErr) {
      throw new Error(`Failed saving actual tax bill: ${upsertErr.message}`);
    }
    savedRow = upsertedRow;
    await applyTaxBillsCashSyncPlan_(supabase, sbCtx, syncPlan);
  }

  // Mirror confirmed Year 0 Corp Tax / Initial Quarter VAT into `initialTaxState` (covers £0 nil returns too)
  try {
    const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
    const fyStartYm = fyMonths[0]?.ym || "";
    const dueIdx = fyMonths.findIndex((m) => m?.ym === defaultDueYm);
    const isInitialCt = taxType === "corp_tax" && fyStartYm && periodEndYm === addMonthsToYm(fyStartYm, -1);
    const isInitialVat = taxType === "vat" && dueIdx >= 0 && dueIdx < 4;
    if (isInitialCt || isInitialVat) {
      const { persistInitialTaxState_ } = await import("./taxSetupService.js");
      await persistInitialTaxState_({
        supabase,
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName || clientName || "",
        corpTaxPatch: isInitialCt
          ? { periodKey, dueYm: defaultDueYm, status: "confirmed", amount: roundedActual, basis: "actual_bill", updatedAt: nowIso }
          : null,
        vatPatches: isInitialVat
          ? { [periodKey]: { periodKey, dueYm: defaultDueYm, status: "confirmed", amount: roundedActual, basis: "actual_bill", updatedAt: nowIso } }
          : null,
      });
    }
  } catch {
    // Non-fatal: `pulse_tax_bills` already persisted
  }

  const dirtyTabs = syncRes.vatPlaceholderTouched ? ["Cash", "VAT"] : ["Cash"];
  await commitDirectRelationalProjectionToEngine_(sbCtx, dirtyTabs, {
    notesChangedTabs: ["Cash"],
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const resolvedCleanId = unwrapSheetId(sbCtx.clientSheetId || cleanSheetId || "");
  await invalidatePmaClientCache(resolvedCleanId || sbCtx.clientId, sbCtx.masterSheetId, [
    "cash",
    "views",
    "dashboard",
    "performance",
  ]).catch(() => {});

  const typeLabel = taxType === "vat" ? "VAT" : "Corporation tax";
  logPmaActivity(null, {
    clientName: sbCtx.clientName || clientName || "Client",
    category: "TAXES",
    action: "ACTUAL_TAX_BILL_SAVED",
    summary: `Saved actual ${typeLabel} bill (${periodLabel || periodKey}): ${roundedActual.toFixed(2)}`,
    details: {
      taxType,
      periodKey,
      actualAmount: roundedActual,
      cashflowMode,
      instalmentCount: paymentSchedule.length || rebalanceSchedule.length || 0,
      status,
      skippedMonths: syncRes.skippedMonths,
    },
    userEmail: userEmail || "PMA User",
  }).catch(() => {});

  const schedule = await loadClientTaxBillsSchedule({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    clientSheetId: resolvedCleanId,
  });

  return {
    success: true,
    bill: normalizeBillRow_(savedRow),
    skippedMonths: syncRes.skippedMonths,
    schedule,
  };
}

/**
 * Re-applies an already saved bill's Cash projection (used when a user manually
 * edited Cash in PMA/Sheets and clicks "Re-apply to cash").
 */
export async function reapplyClientTaxBillToCash({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  taxType = "",
  userEmail = "",
} = {}) {
  const cleanType = String(taxType || "").trim().toLowerCase();
  if (!VALID_TAX_TYPES.has(cleanType)) {
    throw new Error("Invalid tax type.");
  }
  const cleanSheetId = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: cleanSheetId,
    clientName,
  }).catch(() => null);
  if (!sbCtx?.clientId) throw new Error("Client could not be resolved.");

  const supabase = getSupabaseAdmin();
  const reapplyPlan = await prepareTaxBillsCashSyncPlan_(supabase, sbCtx, cleanType, { forceReapply: true });
  let reappliedViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("apply_tax_bill_and_cash_sync_tx", {
      p_client_id: sbCtx.clientId,
      p_op: "reapply_cash_only",
      p_tax_bill_row: null,
      p_delete_bill_id: null,
      p_vat_rows: reapplyPlan.vatPayload,
      p_cash_delete_ids: reapplyPlan.toDeleteIds,
      p_cash_upserts: reapplyPlan.toUpsert,
      p_cash_inserts: reapplyPlan.toInsert,
    });
    if (!rpcRes?.error && rpcRes?.data?.ok) {
      reappliedViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed re-applying tax bills atomically: ${rpcRes.error.message}`);
    }
  }
  if (!reappliedViaRpc) {
    await applyTaxBillsCashSyncPlan_(supabase, sbCtx, reapplyPlan);
  }
  const syncRes = {
    skippedMonths: reapplyPlan.skippedMonths,
    vatPlaceholderTouched: reapplyPlan.vatPlaceholderTouched,
    changedCount: reapplyPlan.changedCount,
  };

  await commitDirectRelationalProjectionToEngine_(sbCtx, syncRes.vatPlaceholderTouched ? ["Cash", "VAT"] : ["Cash"], {
    notesChangedTabs: ["Cash"],
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const resolvedCleanId = unwrapSheetId(sbCtx.clientSheetId || cleanSheetId || "");
  await invalidatePmaClientCache(resolvedCleanId || sbCtx.clientId, sbCtx.masterSheetId, [
    "cash",
    "views",
    "dashboard",
  ]).catch(() => {});

  logPmaActivity(null, {
    clientName: sbCtx.clientName || clientName || "Client",
    category: "TAXES",
    action: "ACTUAL_TAX_BILL_REAPPLIED",
    summary: `Re-applied actual ${cleanType === "vat" ? "VAT" : "Corporation tax"} bills to cashflow`,
    details: { taxType: cleanType },
    userEmail: userEmail || "PMA User",
  }).catch(() => {});

  return await loadClientTaxBillsSchedule({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    clientSheetId: resolvedCleanId,
  });
}

/**
 * Deletes an actual tax bill (reverting the obligation to Pulse's modelled estimate)
 * and cleans up any managed Cash adjustments (preserving overlapping bills & recon overrides).
 */
export async function deleteClientTaxBill({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  billId = "",
  taxType = "",
  periodKey = "",
  userEmail = "",
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Database is not configured.");
  const cleanSheetId = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: cleanSheetId,
    clientName,
  }).catch(() => null);
  if (!sbCtx?.clientId) throw new Error("Client could not be resolved.");

  const supabase = getSupabaseAdmin();
  const schemaStatus = await checkTaxBillsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    throw new Error("Actual tax bills database migration (0044) has not been applied yet.");
  }

  let q = supabase.from("pulse_tax_bills").select("*").eq("client_id", sbCtx.clientId);
  if (billId) {
    q = q.eq("id", billId);
  } else {
    const cleanType = String(taxType || "").trim().toLowerCase();
    const cleanPeriod = String(periodKey || "").trim();
    if (!VALID_TAX_TYPES.has(cleanType) || !cleanPeriod) {
      throw new Error("billId or (taxType + periodKey) is required.");
    }
    q = q.eq("tax_type", cleanType).eq("period_key", cleanPeriod);
  }
  const { data: targetRow, error: findErr } = await q.maybeSingle();
  if (findErr) throw new Error(`Failed locating tax bill: ${findErr.message}`);
  if (!targetRow?.id) {
    throw new Error("Tax bill not found.");
  }

  const allBillsWrap = await fetchClientTaxBillsRows_(supabase, sbCtx.clientId).catch(() => ({ rows: [] }));
  const remainingBills = (allBillsWrap.rows || []).filter((r) => r.id !== targetRow.id);
  const delSyncPlan = await prepareTaxBillsCashSyncPlan_(supabase, sbCtx, targetRow.tax_type, {
    forceReapply: false,
    allBills: remainingBills,
  });

  let deletedBillViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("apply_tax_bill_and_cash_sync_tx", {
      p_client_id: sbCtx.clientId,
      p_op: "delete_bill",
      p_tax_bill_row: null,
      p_delete_bill_id: targetRow.id,
      p_vat_rows: delSyncPlan.vatPayload,
      p_cash_delete_ids: delSyncPlan.toDeleteIds,
      p_cash_upserts: delSyncPlan.toUpsert,
      p_cash_inserts: delSyncPlan.toInsert,
    });
    if (!rpcRes?.error && rpcRes?.data?.ok) {
      deletedBillViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed reverting tax bill atomically: ${rpcRes.error.message}`);
    }
  }
  if (!deletedBillViaRpc) {
    const { error: delErr } = await supabase
      .from("pulse_tax_bills")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetRow.id);
    if (delErr) throw new Error(`Failed reverting tax bill: ${delErr.message}`);
    await applyTaxBillsCashSyncPlan_(supabase, sbCtx, delSyncPlan);
  }

  // Revert matching initialTaxState entry when deleting an actual_bill so the slot isn't permanently stuck "confirmed"
  try {
    const tkiForDel = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
    const prevInit = tkiForDel?.key_info_extra?.initialTaxState;
    if (prevInit && typeof prevInit === "object") {
      const nowIsoDel = new Date().toISOString();
      if (targetRow.tax_type === "corp_tax" && prevInit.corpTax?.basis === "actual_bill" && (!prevInit.corpTax.periodKey || prevInit.corpTax.periodKey === targetRow.period_key)) {
        const { persistInitialTaxState_ } = await import("./taxSetupService.js");
        await persistInitialTaxState_({
          supabase,
          clientId: sbCtx.clientId,
          clientName: sbCtx.clientName,
          corpTaxPatch: { status: "unconfigured", basis: null, amount: null, updatedAt: nowIsoDel },
        });
      } else if (targetRow.tax_type === "vat" && prevInit.vat?.[targetRow.period_key]?.basis === "actual_bill") {
        const { persistInitialTaxState_ } = await import("./taxSetupService.js");
        await persistInitialTaxState_({
          supabase,
          clientId: sbCtx.clientId,
          clientName: sbCtx.clientName,
          vatPatches: {
            [targetRow.period_key]: { status: "unconfigured", basis: null, amount: null, updatedAt: nowIsoDel },
          },
        });
      }
    }
  } catch (initErr) {
    console.warn("[taxBillsService] Failed reverting initialTaxState on delete:", initErr?.message || initErr);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
    notesChangedTabs: ["Cash"],
    allowClearAllNotesTabs: ["Cash"],
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const resolvedCleanId = unwrapSheetId(sbCtx.clientSheetId || cleanSheetId || "");
  await invalidatePmaClientCache(resolvedCleanId || sbCtx.clientId, sbCtx.masterSheetId, [
    "cash",
    "views",
    "dashboard",
    "performance",
  ]).catch(() => {});

  logPmaActivity(null, {
    clientName: sbCtx.clientName || clientName || "Client",
    category: "TAXES",
    action: "ACTUAL_TAX_BILL_REVERTED",
    summary: `Reverted ${targetRow.tax_type === "vat" ? "VAT" : "Corporation tax"} bill (${targetRow.period_label || targetRow.period_key}) to modelled estimate`,
    details: { taxType: targetRow.tax_type, periodKey: targetRow.period_key },
    userEmail: userEmail || "PMA User",
  }).catch(() => {});

  return await loadClientTaxBillsSchedule({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    clientSheetId: resolvedCleanId,
  });
}

/**
 * Builds coordinate-free per-month tax bill metadata for Pulse Portal Cashflow
 * (`/api/portal/cash`), so Portal renders "VAT (confirmed bill — Jan–Mar 26)"
 * instead of stale modelled VAT + "Manual adjustment".
 */
export async function buildPortalTaxBillMetaByMonth(supabase, clientId) {
  const empty = Object.create(null);
  if (!supabase || !clientId) return empty;
  try {
    const { schemaStatus, rows } = await fetchClientTaxBillsRows_(supabase, clientId);
    if (!schemaStatus.taxBillsTableReady || rows.length === 0) return empty;

    const byYm = Object.create(null);
    for (const raw of rows) {
      const b = normalizeBillRow_(raw);
      if (!b || b.cashflowMode !== "standard") continue;
      const sched =
        b.paymentSchedule && b.paymentSchedule.length > 0
          ? b.paymentSchedule
          : [{ payment_ym: b.defaultDueYm, amount: b.actualAmount }];
      const slotKey = b.taxType === "vat" ? "vat" : "corpTax";
      for (let i = 0; i < sched.length; i++) {
        const ym = String(sched[i]?.payment_ym || "").trim();
        if (!YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym)) continue;
        if (!byYm[ym]) byYm[ym] = {};
        const prev = byYm[ym][slotKey];
        if (!prev) {
          byYm[ym][slotKey] = {
            isActual: true,
            periodLabel: b.periodLabel || b.periodKey,
            isSplit: sched.length > 1,
            instalmentIndex: i + 1,
            instalmentCount: sched.length,
            cashflowMode: b.cashflowMode,
            status: b.status,
          };
        } else {
          // Multiple instalments from different periods landing in the same month
          byYm[ym][slotKey] = {
            isActual: true,
            periodLabel: `${prev.periodLabel}, ${b.periodLabel || b.periodKey}`,
            isSplit: true,
            instalmentIndex: 1,
            instalmentCount: prev.instalmentCount + 1,
            cashflowMode: b.cashflowMode,
            status: b.status === "paid" && prev.status === "paid" ? "paid" : "confirmed",
          };
        }
      }
    }
    return byYm;
  } catch {
    return empty;
  }
}

/**
 * Loads tax bills landing in a specific `YYYY-MM` month for Cashflow Finalisation
 * (`CashflowReconTab`) badges and auto-paid tracking on reconciliation.
 */
export async function loadTaxBillsForReconMonth(supabase, clientId, targetYm) {
  const empty = { vat: [], corpTax: [] };
  if (!supabase || !clientId || !YM_RE.test(String(targetYm || ""))) return empty;
  try {
    const { schemaStatus, rows } = await fetchClientTaxBillsRows_(supabase, clientId);
    if (!schemaStatus.taxBillsTableReady || rows.length === 0) return empty;
    const out = { vat: [], corpTax: [] };
    for (const raw of rows) {
      const b = normalizeBillRow_(raw);
      if (!b) continue;
      const sched = b.cashflowMode === "transfers_rebalance" ? b.rebalanceSchedule : b.paymentSchedule;
      const list = sched && sched.length > 0 ? sched : (b.cashflowMode === "standard" ? [{ payment_ym: b.defaultDueYm, amount: b.actualAmount }] : []);
      for (let i = 0; i < list.length; i++) {
        if (list[i]?.payment_ym === targetYm) {
          const item = {
            billId: b.id,
            taxType: b.taxType,
            periodKey: b.periodKey,
            periodLabel: b.periodLabel || b.periodKey,
            amount: round2(Number(list[i]?.amount ?? b.actualAmount) || 0),
            totalBillAmount: b.actualAmount,
            instalmentIndex: i + 1,
            instalmentCount: list.length,
            isSplit: list.length > 1,
            cashflowMode: b.cashflowMode,
            status: b.status,
          };
          if (b.taxType === "vat") out.vat.push(item);
          else out.corpTax.push(item);
        }
      }
    }
    return out;
  } catch {
    return empty;
  }
}

/**
 * Marks any matching tax-bill instalments landing in `periodYm` as paid when
 * Bank Recon reconciles Cash row 20 (Corp Tax) or row 22 (VAT). Best-effort.
 */
/**
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ taxType?: string, periodYm?: string }} [params]
 */
export async function markTaxBillInstallmentsPaidForReconMonth(supabase, clientId, { taxType = "", periodYm = "" } = {}) {
  if (!supabase || !clientId || !VALID_TAX_TYPES.has(taxType) || !YM_RE.test(String(periodYm || ""))) {
    return 0;
  }
  try {
    const status = await checkTaxBillsSchemaStatus(supabase);
    if (!status.taxBillsTableReady) return 0;

    const { data: bills, error } = await supabase
      .from("pulse_tax_bills")
      .select("*")
      .eq("client_id", clientId)
      .eq("tax_type", taxType);
    if (error || !Array.isArray(bills) || bills.length === 0) return 0;

    const nowIso = new Date().toISOString();
    let updatedCount = 0;
    for (const bill of bills) {
      const isRebal = bill.cashflow_mode === "transfers_rebalance";
      const field = isRebal ? "rebalance_schedule" : "payment_schedule";
      const sched = Array.isArray(bill[field]) ? bill[field] : [];
      let changed = false;
      const nextSched = sched.map((entry) => {
        if (entry?.payment_ym === periodYm && !entry.paid_at) {
          changed = true;
          return { ...entry, paid_at: nowIso, reconciled_ym: periodYm };
        }
        return entry;
      });
      if (!changed) continue;
      const allPaid = nextSched.length > 0 && nextSched.every((e) => Boolean(e?.paid_at));
      const { error: updErr } = await supabase
        .from("pulse_tax_bills")
        .update({
          [field]: nextSched,
          ...(allPaid ? { status: "paid", paid_at: nowIso } : {}),
        })
        .eq("client_id", clientId)
        .eq("id", bill.id);
      if (!updErr) updatedCount++;
    }
    return updatedCount;
  } catch {
    return 0;
  }
}
