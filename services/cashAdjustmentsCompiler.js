// @ts-check
/**
 * ============================================================================
 * COMPOSABLE CASH ADJUSTMENTS COMPILER (`services/cashAdjustmentsCompiler.js`)
 * ============================================================================
 * Pure deterministic compiler that turns individual `pulse_cash_adjustment_items`
 * (and optional `pulse_tax_bills` desired projections) into `pulse_cash_adjustments`
 * row payloads (`primary` Rows 7..30 and, only when pipeline scopes diverge,
 * `secondary` Rows 49..72), plus multi-line itemized cell notes for outbound
 * Google Sheet Bridge visibility.
 *
 * Strictly zero `sheetsClient` / `googleapis` imports and strictly server-only.
 * ============================================================================
 */

import { colIndexToLetter } from "./sheetUtils.js";
import { evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashAdjustmentsCompiler.js must never run in browser code."
  );
}

export const YM_RE = /^\d{4}-\d{2}$/;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

export const CASH_COMPOSABLE_CATEGORIES = Object.freeze([
  Object.freeze({
    targetRowKey: "cash_incoming_adjustment",
    label: "Cash incoming",
    lineKey: "Cash incoming adjustment",
    primaryAdjRow: 7,
    primaryBaseRow: 6,
    primaryBaseSemanticKey: "primary.confirmed_cash_incoming",
    secondaryAdjRow: 49,
    secondaryBaseRow: 47,
    secondaryBaseSemanticKey: "secondary.confirmed_cash_incoming",
    secondaryIncludesPipelineRow: 48,
    categoryKey: "cashConfInflow",
    isSensitive: false,
    defaultDirection: "inflow",
  }),
  Object.freeze({
    targetRowKey: "salaries_adjustment",
    label: "Salaries",
    lineKey: "Salaries adjustment",
    primaryAdjRow: 9,
    primaryBaseRow: 8,
    primaryBaseSemanticKey: "primary.salaries_outgoing",
    secondaryAdjRow: 51,
    secondaryBaseRow: 50,
    secondaryBaseSemanticKey: "secondary.salaries_outgoing",
    categoryKey: "cashSalaries",
    isSensitive: true,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "dividends_adjustment",
    label: "Dividends",
    lineKey: "Dividends adjustment",
    primaryAdjRow: 11,
    primaryBaseRow: 10,
    primaryBaseSemanticKey: "primary.dividends_outgoing",
    secondaryAdjRow: 53,
    secondaryBaseRow: 52,
    secondaryBaseSemanticKey: "secondary.dividends_outgoing",
    categoryKey: "dividends",
    isSensitive: true,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "contractors_adjustment",
    label: "Contractors",
    lineKey: "Contractors adjustment",
    primaryAdjRow: 13,
    primaryBaseRow: 12,
    primaryBaseSemanticKey: "primary.contractors_outgoing",
    secondaryAdjRow: 55,
    secondaryBaseRow: 54,
    secondaryBaseSemanticKey: "secondary.contractors_outgoing",
    categoryKey: "cashContractors",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "direct_costs_adjustment",
    label: "Direct costs",
    lineKey: "Direct costs adjustment",
    primaryAdjRow: 15,
    primaryBaseRow: 14,
    primaryBaseSemanticKey: "primary.direct_costs_outgoing",
    secondaryAdjRow: 57,
    secondaryBaseRow: 56,
    secondaryBaseSemanticKey: "secondary.direct_costs_outgoing",
    categoryKey: "dirCosts",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "other_expenses_adjustment",
    label: "Other expenses",
    lineKey: "Other expenses adjustment",
    primaryAdjRow: 17,
    primaryBaseRow: 16,
    primaryBaseSemanticKey: "primary.other_expenses_outgoing",
    secondaryAdjRow: 59,
    secondaryBaseRow: 58,
    secondaryBaseSemanticKey: "secondary.other_expenses_outgoing",
    categoryKey: "cashOutgoings",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "corporation_tax_adjustment",
    label: "Corporation tax",
    lineKey: "Corporation tax adjustment",
    primaryAdjRow: 20,
    primaryBaseRow: 19,
    primaryBaseSemanticKey: "primary.corporation_tax",
    secondaryAdjRow: 62,
    secondaryBaseRow: 61,
    secondaryBaseSemanticKey: "secondary.corporation_tax",
    categoryKey: "taxCash",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "vat_adjustment",
    label: "VAT",
    lineKey: "VAT adjustment",
    primaryAdjRow: 22,
    primaryBaseRow: 21,
    primaryBaseSemanticKey: "primary.vat",
    secondaryAdjRow: 64,
    secondaryBaseRow: 63,
    secondaryBaseSemanticKey: "secondary.vat",
    categoryKey: "vatCash",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "non_operating_income_adjustment",
    label: "Non-operating income",
    lineKey: "Non-operating income adjustment",
    primaryAdjRow: 25,
    primaryBaseRow: 24,
    primaryBaseSemanticKey: "primary.non_operating_income",
    secondaryAdjRow: 67,
    secondaryBaseRow: 66,
    secondaryBaseSemanticKey: "secondary.non_operating_income",
    categoryKey: "nonOpIncCash",
    isSensitive: false,
    defaultDirection: "inflow",
  }),
  Object.freeze({
    targetRowKey: "non_operating_expenses_adjustment",
    label: "Non-operating expenses",
    lineKey: "Non-operating expenses adjustment",
    primaryAdjRow: 27,
    primaryBaseRow: 26,
    primaryBaseSemanticKey: "primary.non_operating_expenses",
    secondaryAdjRow: 69,
    secondaryBaseRow: 68,
    secondaryBaseSemanticKey: "secondary.non_operating_expenses",
    categoryKey: "nonOpExpCash",
    isSensitive: false,
    defaultDirection: "outflow",
  }),
  Object.freeze({
    targetRowKey: "other_cash_movements",
    label: "Other cash movements",
    lineKey: "Other cash movements",
    primaryAdjRow: 29,
    primaryBaseRow: null,
    primaryBaseSemanticKey: null,
    secondaryAdjRow: 71,
    secondaryBaseRow: null,
    secondaryBaseSemanticKey: null,
    categoryKey: "otherMoveCash",
    isSensitive: false,
    defaultDirection: "inflow",
  }),
  Object.freeze({
    targetRowKey: "other_adjustments",
    label: "Other adjustments",
    lineKey: "Other adjustments",
    primaryAdjRow: 30,
    primaryBaseRow: null,
    primaryBaseSemanticKey: null,
    secondaryAdjRow: 72,
    secondaryBaseRow: null,
    secondaryBaseSemanticKey: null,
    categoryKey: "otherMoveCash",
    isSensitive: false,
    defaultDirection: "inflow",
  }),
]);

export const COMPOSABLE_BY_TARGET_KEY = new Map(
  CASH_COMPOSABLE_CATEGORIES.map((c) => [c.targetRowKey, c])
);

export const COMPOSABLE_BY_PRIMARY_ROW = new Map(
  CASH_COMPOSABLE_CATEGORIES.map((c) => [c.primaryAdjRow, c])
);

export const COMPOSABLE_BY_SECONDARY_ROW = new Map(
  CASH_COMPOSABLE_CATEGORIES.map((c) => [c.secondaryAdjRow, c])
);

export const SENSITIVE_CASH_CATEGORY_KEYS = new Set(["cashSalaries", "dividends"]);
export const SENSITIVE_TARGET_ROW_KEYS = new Set(["salaries_adjustment", "dividends_adjustment"]);

const CATEGORY_KEY_ALIASES = new Map([
  ["cashconfinflow", "cash_incoming_adjustment"],
  ["cash_incoming_adjustment", "cash_incoming_adjustment"],
  ["revenue_adj", "cash_incoming_adjustment"],
  ["revenue", "cash_incoming_adjustment"],
  ["cashpipeinflow", "cash_incoming_adjustment"],
  ["cashsalaries", "salaries_adjustment"],
  ["salaries_adjustment", "salaries_adjustment"],
  ["salaries_adj", "salaries_adjustment"],
  ["salaries", "salaries_adjustment"],
  ["dividends", "dividends_adjustment"],
  ["dividends_adjustment", "dividends_adjustment"],
  ["dividends_adj", "dividends_adjustment"],
  ["cashcontractors", "contractors_adjustment"],
  ["contractors_adjustment", "contractors_adjustment"],
  ["contractors_adj", "contractors_adjustment"],
  ["contractors", "contractors_adjustment"],
  ["dircosts", "direct_costs_adjustment"],
  ["direct_costs_adjustment", "direct_costs_adjustment"],
  ["direct_costs_adj", "direct_costs_adjustment"],
  ["directcosts", "direct_costs_adjustment"],
  ["cashoutgoings", "other_expenses_adjustment"],
  ["other_expenses_adjustment", "other_expenses_adjustment"],
  ["expenses_adj", "other_expenses_adjustment"],
  ["expenses", "other_expenses_adjustment"],
  ["taxcash", "corporation_tax_adjustment"],
  ["corporation_tax_adjustment", "corporation_tax_adjustment"],
  ["corp_tax_adj", "corporation_tax_adjustment"],
  ["corptax", "corporation_tax_adjustment"],
  ["vatcash", "vat_adjustment"],
  ["vat_adjustment", "vat_adjustment"],
  ["vat_adj", "vat_adjustment"],
  ["vat", "vat_adjustment"],
  ["nonopinccash", "non_operating_income_adjustment"],
  ["non_operating_income_adjustment", "non_operating_income_adjustment"],
  ["nonopexpcash", "non_operating_expenses_adjustment"],
  ["non_operating_expenses_adjustment", "non_operating_expenses_adjustment"],
  ["othermovecash", "other_cash_movements"],
  ["other_cash_movements", "other_cash_movements"],
  ["other_adjustments", "other_adjustments"],
  ["othercash", "other_cash_movements"],
]);

/**
 * Resolves a canonical category metadata object from target_row_key, alias,
 * `deepDiveHelper` categoryKey, or 1-indexed Cash row number (`7..30` / `49..72`).
 */
/**
 * Resolves a canonical category metadata object from target_row_key, alias,
 * `deepDiveHelper` categoryKey, or 1-indexed Cash row number (`7..30` / `49..72`).
 * @param {string | number | null | undefined} keyOrRowNum
 * @returns {Record<string, any> | null}
 */
export function resolveComposableCategoryMeta(keyOrRowNum) {
  if (typeof keyOrRowNum === "number" || /^\d+$/.test(String(keyOrRowNum ?? "").trim())) {
    const rn = Number(keyOrRowNum);
    return /** @type {Map<number, Record<string, any>>} */ (COMPOSABLE_BY_PRIMARY_ROW).get(rn) ||
      /** @type {Map<number, Record<string, any>>} */ (COMPOSABLE_BY_SECONDARY_ROW).get(rn) ||
      null;
  }
  const clean = String(keyOrRowNum || "").trim();
  if (!clean) return null;
  const byKey = /** @type {Map<string, Record<string, any>>} */ (COMPOSABLE_BY_TARGET_KEY);
  if (byKey.has(clean)) return byKey.get(clean) || null;
  const aliased = /** @type {Map<string, string>} */ (CATEGORY_KEY_ALIASES).get(clean.toLowerCase());
  if (aliased && byKey.has(aliased)) {
    return byKey.get(aliased) || null;
  }
  return null;
}

export function sanitizeNoteLineText_(text, maxLen = 220) {
  const cleaned = String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const safe = sanitizeFormulaInput(cleaned);
  return String(safe).slice(0, maxLen);
}

function formatSignedNoteAmount_(amount, currencySymbol = "£") {
  const n = round2(amount);
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: Math.abs(n % 1) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `-${currencySymbol}${abs}` : `+${currencySymbol}${abs}`;
}

export function sanitizeClientPortalCashCellNote(rawNote = "") {
  const normalized = String(rawNote || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const strippedInternal = normalized
    .replace(/(?:^|\n)\s*\[(?:pulse\s+internal|internal(?:\s+note)?)\s*:?\s*\][\s\S]*$/i, "")
    .trim();
  if (!strippedInternal) return "";

  if (!/^•\s+/.test(strippedInternal) && /\[Note:\s*[\s\S]*?\]/i.test(strippedInternal)) {
    const blocks = [];
    const noteRe = /\[Note:\s*([\s\S]*?)\]/gi;
    let match;
    while ((match = noteRe.exec(strippedInternal)) !== null) {
      const inner = String(match[1] || "").trim();
      if (inner) blocks.push(`[Note: ${inner}]`);
    }
    return blocks.join("\n");
  }

  return strippedInternal;
}

export function formatItemizedCellNote_({ items = [], taxBillNote = "", currencySymbol = "£" } = {}) {
  const active = (items || []).filter((it) => it && it.is_active !== false && it.isActive !== false);
  const reconPinItem = active.find((it) => String(it.effect_mode || it.effectMode || "") === "recon_pin");
  const hasReconPin = Boolean(reconPinItem);
  const ordered = hasReconPin
    ? [reconPinItem, ...active.filter((it) => it !== reconPinItem)]
    : active;

  const lines = [];
  if (!hasReconPin && taxBillNote && String(taxBillNote).trim()) {
    lines.push(sanitizeNoteLineText_(taxBillNote, 360));
  }
  for (const item of ordered) {
    const title = sanitizeNoteLineText_(item.title || "Forecast adjustment", 120);
    const mode = String(item.effect_mode || item.effectMode || "delta");
    const amt = round2(item.amount ?? 0);
    const note = sanitizeNoteLineText_(item.client_note ?? item.clientNote ?? "", 180);
    let amtText = formatSignedNoteAmount_(amt, currencySymbol);
    if (mode === "pin_total" || mode === "recon_pin") {
      const absPin = Math.abs(amt).toLocaleString("en-GB", {
        minimumFractionDigits: Math.abs(amt % 1) < 0.005 ? 0 : 2,
        maximumFractionDigits: 2,
      });
      amtText = `set to ${amt < 0 ? `-${currencySymbol}${absPin}` : `${currencySymbol}${absPin}`}`;
    } else if (mode === "formula") {
      amtText = "custom formula";
    }
    const supersededSuffix = hasReconPin && mode !== "recon_pin" ? " (superseded by bank reconciliation)" : "";
    const baseLine = `• ${title}: ${amtText}${supersededSuffix}`;
    lines.push(note ? `${baseLine} — ${note}` : baseLine);
  }
  return lines.join("\n").slice(0, 1000);
}

function buildPinBaseRefs_(meta, section, colLetter, { isReconPin = false, reconKind = "" } = {}) {
  if (isReconPin && reconKind === "transfer_recon") {
    if (section === "secondary") {
      const semRef = "(@{cash.secondary.corporation_tax}+@{cash.secondary.corporation_tax_adjustment}+@{cash.secondary.vat})";
      const a1Ref = colLetter ? `SUM(${colLetter}61:${colLetter}63)` : semRef;
      return { semRef, a1Ref };
    }
    const semRef = "(@{cash.primary.corporation_tax}+@{cash.primary.corporation_tax_adjustment}+@{cash.primary.vat})";
    const a1Ref = colLetter ? `SUM(${colLetter}19:${colLetter}21)` : semRef;
    return { semRef, a1Ref };
  }
  if (isReconPin && meta.targetRowKey === "other_adjustments") {
    if (section === "secondary") {
      const semRef = "@{cash.secondary.other_cash_movements}";
      const a1Ref = colLetter ? `${colLetter}71` : semRef;
      return { semRef, a1Ref };
    }
    const semRef = "@{cash.primary.other_cash_movements}";
    const a1Ref = colLetter ? `${colLetter}29` : semRef;
    return { semRef, a1Ref };
  }
  if (!meta.primaryBaseRow) return { semRef: "", a1Ref: "" };
  if (section === "secondary") {
    const baseRow = meta.secondaryBaseRow;
    const baseSem = `@{cash.${meta.secondaryBaseSemanticKey}}`;
    if (meta.secondaryIncludesPipelineRow) {
      const semRef = `(${baseSem}+@{cash.secondary.pipeline_cash_incoming})`;
      const a1Ref = colLetter
        ? `(${colLetter}${baseRow}+${colLetter}${meta.secondaryIncludesPipelineRow})`
        : semRef;
      return { semRef, a1Ref };
    }
    return {
      semRef: baseSem,
      a1Ref: colLetter ? `${colLetter}${baseRow}` : baseSem,
    };
  }
  const semRef = `@{cash.${meta.primaryBaseSemanticKey}}`;
  const a1Ref = colLetter ? `${colLetter}${meta.primaryBaseRow}` : semRef;
  return { semRef, a1Ref };
}

function parseTaxBillPinTarget_(taxBillDesired) {
  if (!taxBillDesired) return { isPin: false, targetVal: 0 };
  const semF = String(taxBillDesired.semanticFormula || taxBillDesired.semantic_formula || "").trim();
  const a1F = String(taxBillDesired.formula || "").trim();
  const expr = semF || a1F;
  if (!expr.startsWith("=")) {
    return { isPin: false, targetVal: round2(taxBillDesired.numericValue ?? taxBillDesired.numeric_value ?? 0) };
  }
  // Matches `=-@{...}`, `=-123.45-@{...}`, `=123.45-@{...}`, `=-J21`, `=-123.45-J21`
  const negOnlyMatch = /^=\s*-\s*(?:@\{[^}]+\}|[A-Z]{1,3}\d+)$/i.exec(expr);
  if (negOnlyMatch) return { isPin: true, targetVal: 0 };
  const pinMatch = /^=\s*([+-]?\d+(?:\.\d+)?)\s*-\s*(?:@\{[^}]+\}|[A-Z]{1,3}\d+)$/i.exec(expr);
  if (pinMatch) return { isPin: true, targetVal: round2(parseFloat(pinMatch[1])) };
  return { isPin: false, targetVal: round2(taxBillDesired.numericValue ?? taxBillDesired.numeric_value ?? 0) };
}

function compileSectionProjection_({
  meta,
  section,
  periodYm,
  items = [],
  taxBillDesired = null,
  bridgeColIdx = null,
  pulseColIdx = null,
  currencySymbol = "£",
}) {
  const activeItems = (items || []).filter((it) => it && it.is_active !== false && it.isActive !== false);
  const hasTax = Boolean(taxBillDesired);
  if (activeItems.length === 0 && !hasTax) {
    return null;
  }

  const adjRowNum = section === "secondary" ? meta.secondaryAdjRow : meta.primaryAdjRow;
  const colIdx = bridgeColIdx !== null && bridgeColIdx >= 1 && bridgeColIdx <= 36 ? bridgeColIdx : null;
  const colLetter = colIdx ? colIndexToLetter(colIdx + 1) : "";
  const { semRef, a1Ref } = buildPinBaseRefs_(meta, section, colLetter);

  const reconPinItem = activeItems.find((it) => (it.effect_mode || it.effectMode) === "recon_pin");
  const forecastPinItem = activeItems.find((it) => (it.effect_mode || it.effectMode) === "pin_total");
  const formulaItem = activeItems.find((it) => (it.effect_mode || it.effectMode) === "formula");
  const deltaItems = activeItems.filter((it) => (it.effect_mode || it.effectMode || "delta") === "delta");
  const sumDeltas = round2(deltaItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));

  const cellNote = formatItemizedCellNote_({
    items: activeItems,
    taxBillNote: taxBillDesired?.cellNote || "",
    currencySymbol,
  });

  // Top precedence: Closed-month bank reconciliation pin (`recon_pin`).
  // Overrides pre-close tax-bill projections and pre-close forecast deltas
  // strictly to the reconciled bank actual without double-counting them.
  if (reconPinItem) {
    const reconKind = String(reconPinItem?.metadata?.reconKind || reconPinItem?.reconKind || "").trim();
    const { semRef: reconSemRef, a1Ref: reconA1Ref } = buildPinBaseRefs_(meta, section, colLetter, {
      isReconPin: true,
      reconKind,
    });
    const targetTotal = round2(Number(reconPinItem.amount) || 0);
    if (reconSemRef) {
      const semanticFormula =
        Math.abs(targetTotal) < 0.005 ? `=-${reconSemRef}` : `=${targetTotal.toFixed(2)}-${reconSemRef}`;
      const formula = colLetter
        ? Math.abs(targetTotal) < 0.005
          ? `=-${reconA1Ref}`
          : `=${targetTotal.toFixed(2)}-${reconA1Ref}`
        : semanticFormula;
      return {
        section_key: section,
        sheet_row_num: adjRowNum,
        sheet_col_idx: colIdx ?? pulseColIdx ?? null,
        period_ym: periodYm,
        line_key: meta.lineKey,
        semantic_line_key: meta.lineKey,
        formula,
        semantic_formula: semanticFormula,
        numeric_value: null,
        raw_value: "",
        cell_note: cellNote,
        managed_by_tax_bills: false,
        managed_tax_bill_ids: [],
      };
    }
    return {
      section_key: section,
      sheet_row_num: adjRowNum,
      sheet_col_idx: colIdx ?? pulseColIdx ?? null,
      period_ym: periodYm,
      line_key: meta.lineKey,
      semantic_line_key: meta.lineKey,
      formula: "",
      semantic_formula: "",
      numeric_value: targetTotal,
      raw_value: targetTotal,
      cell_note: cellNote,
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    };
  }

  // Case A: Confirmed tax bill present on this category-month
  if (hasTax) {
    const tb = parseTaxBillPinTarget_(taxBillDesired);
    if (tb.isPin && semRef) {
      const targetTotal = round2(tb.targetVal + sumDeltas);
      const semanticFormula =
        Math.abs(targetTotal) < 0.005 ? `=-${semRef}` : `=${targetTotal.toFixed(2)}-${semRef}`;
      const formula = colLetter
        ? Math.abs(targetTotal) < 0.005
          ? `=-${a1Ref}`
          : `=${targetTotal.toFixed(2)}-${a1Ref}`
        : semanticFormula;
      return {
        section_key: section,
        sheet_row_num: adjRowNum,
        sheet_col_idx: colIdx ?? pulseColIdx ?? null,
        period_ym: periodYm,
        line_key: meta.lineKey,
        semantic_line_key: meta.lineKey,
        formula,
        semantic_formula: semanticFormula,
        numeric_value: null,
        raw_value: "",
        cell_note: cellNote,
        managed_by_tax_bills: true,
        managed_tax_bill_ids: Array.isArray(taxBillDesired.billIds) ? [...taxBillDesired.billIds] : [],
      };
    }
    const combinedDelta = round2(tb.targetVal + sumDeltas);
    return {
      section_key: section,
      sheet_row_num: adjRowNum,
      sheet_col_idx: colIdx ?? pulseColIdx ?? null,
      period_ym: periodYm,
      line_key: meta.lineKey,
      semantic_line_key: meta.lineKey,
      formula: "",
      semantic_formula: "",
      numeric_value: combinedDelta,
      raw_value: combinedDelta,
      cell_note: cellNote,
      managed_by_tax_bills: true,
      managed_tax_bill_ids: Array.isArray(taxBillDesired.billIds) ? [...taxBillDesired.billIds] : [],
    };
  }

  // Case B: Active forecast pin_total item present (no confirmed tax bill or recon_pin)
  if (forecastPinItem && semRef) {
    const targetTotal = round2((Number(forecastPinItem.amount) || 0) + sumDeltas);
    const semanticFormula =
      Math.abs(targetTotal) < 0.005 ? `=-${semRef}` : `=${targetTotal.toFixed(2)}-${semRef}`;
    const formula = colLetter
      ? Math.abs(targetTotal) < 0.005
        ? `=-${a1Ref}`
        : `=${targetTotal.toFixed(2)}-${a1Ref}`
      : semanticFormula;
    return {
      section_key: section,
      sheet_row_num: adjRowNum,
      sheet_col_idx: colIdx ?? pulseColIdx ?? null,
      period_ym: periodYm,
      line_key: meta.lineKey,
      semantic_line_key: meta.lineKey,
      formula,
      semantic_formula: semanticFormula,
      numeric_value: null,
      raw_value: "",
      cell_note: cellNote,
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    };
  }

  // Case C: Legacy custom formula expression preserved verbatim + any delta items
  if (formulaItem) {
    const baseF = String(formulaItem.formula_expr ?? formulaItem.formulaExpr ?? "").trim();
    const baseSemF = String(formulaItem.semantic_formula ?? formulaItem.semanticFormula ?? "").trim();
    const suffix =
      Math.abs(sumDeltas) < 0.005
        ? ""
        : sumDeltas > 0
          ? `+${sumDeltas.toFixed(2)}`
          : `-${Math.abs(sumDeltas).toFixed(2)}`;
    const formula = baseF && baseF.startsWith("=") ? `${baseF}${suffix}` : baseF;
    const semanticFormula = baseSemF && baseSemF.startsWith("=") ? `${baseSemF}${suffix}` : baseSemF;
    return {
      section_key: section,
      sheet_row_num: adjRowNum,
      sheet_col_idx: colIdx ?? pulseColIdx ?? null,
      period_ym: periodYm,
      line_key: meta.lineKey,
      semantic_line_key: meta.lineKey,
      formula,
      semantic_formula: semanticFormula,
      numeric_value: null,
      raw_value: "",
      cell_note: cellNote,
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    };
  }

  // Case D: Pure delta items (including standalone pin on Rows 29/30 with no base row)
  const pinWithoutBase = forecastPinItem ? round2(Number(forecastPinItem.amount) || 0) : 0;
  const totalDelta = round2(pinWithoutBase + sumDeltas);
  return {
    section_key: section,
    sheet_row_num: adjRowNum,
    sheet_col_idx: colIdx ?? pulseColIdx ?? null,
    period_ym: periodYm,
    line_key: meta.lineKey,
    semantic_line_key: meta.lineKey,
    formula: "",
    semantic_formula: "",
    numeric_value: totalDelta,
    raw_value: totalDelta,
    cell_note: cellNote,
    managed_by_tax_bills: false,
    managed_tax_bill_ids: [],
  };
}

export function resolveEffectiveScenarioScope(item) {
  const metaObj =
    item?.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? item.metadata
      : {};
  const metaScope = String(metaObj.scenarioScope || "").trim().toLowerCase();
  if (metaScope === "nb_only") return "nb_only";
  const colScope = String(item?.pipeline_scope || item?.pipelineScope || "both").trim().toLowerCase();
  if (colScope === "nb_only") return "nb_only";
  if (colScope === "excl_only" || colScope === "incl_only") return colScope;
  return "both";
}

/**
 * Compiles all active items (and optional confirmed tax bill projection) for a
 * single `(targetRowKey, periodYm)` into `{ primary, secondary }` records ready
 * to upsert/delete in `pulse_cash_adjustments`.
 *
 * `secondary` is `null` whenever every active item has `pipeline_scope === 'both'`,
 * allowing `statementsCalc.js` to keep its canonical mirror formula unchanged.
 * Items scoped to `'nb_only'` are excluded from both persisted projections so
 * they apply strictly in the synthetic "Including new business" overlays.
 */
/**
 * @param {object} [params]
 * @param {string} [params.targetRowKey]
 * @param {string} [params.periodYm]
 * @param {any[]} [params.activeItems]
 * @param {any} [params.taxBillDesired]
 * @param {number | null} [params.bridgeColIdx]
 * @param {number | null} [params.pulseColIdx]
 * @param {string} [params.currencySymbol]
 */
export function compileCategoryMonthProjection({
  targetRowKey = "",
  periodYm = "",
  activeItems = [],
  taxBillDesired = null,
  bridgeColIdx = null,
  pulseColIdx = null,
  currencySymbol = "£",
} = {}) {
  const meta = resolveComposableCategoryMeta(targetRowKey);
  if (!meta) {
    throw new Error(`Unknown cash adjustment category: ${targetRowKey}`);
  }
  const cleanYm = String(periodYm || "").trim();
  if (!YM_RE.test(cleanYm)) {
    throw new Error(`Invalid periodYm: ${cleanYm}`);
  }

  const enabledItems = (activeItems || []).filter(
    (it) => it && it.is_active !== false && it.isActive !== false
  );
  const nonNbItems = enabledItems.filter((it) => resolveEffectiveScenarioScope(it) !== "nb_only");
  const hasScopedSplit = nonNbItems.some((it) => {
    const scope = resolveEffectiveScenarioScope(it);
    return scope === "excl_only" || scope === "incl_only";
  });

  const primaryItems = nonNbItems.filter((it) => {
    const scope = resolveEffectiveScenarioScope(it);
    return scope === "both" || scope === "excl_only";
  });

  const primary = compileSectionProjection_({
    meta,
    section: "primary",
    periodYm: cleanYm,
    items: primaryItems,
    taxBillDesired,
    bridgeColIdx,
    pulseColIdx,
    currencySymbol,
  });

  let secondary = null;
  if (hasScopedSplit) {
    const secondaryItems = nonNbItems.filter((it) => {
      const scope = resolveEffectiveScenarioScope(it);
      return scope === "both" || scope === "incl_only";
    });
    secondary = compileSectionProjection_({
      meta,
      section: "secondary",
      periodYm: cleanYm,
      items: secondaryItems,
      taxBillDesired,
      bridgeColIdx,
      pulseColIdx,
      currencySymbol,
    });
    if (!secondary && primary) {
      const colIdx = bridgeColIdx !== null && bridgeColIdx >= 1 && bridgeColIdx <= 36 ? bridgeColIdx : null;
      secondary = {
        section_key: "secondary",
        sheet_row_num: meta.secondaryAdjRow,
        sheet_col_idx: colIdx ?? pulseColIdx ?? null,
        period_ym: cleanYm,
        line_key: meta.lineKey,
        semantic_line_key: meta.lineKey,
        formula: "",
        semantic_formula: "",
        numeric_value: 0,
        raw_value: 0,
        cell_note: "",
        managed_by_tax_bills: false,
        managed_tax_bill_ids: [],
      };
    }
  }

  return {
    meta,
    periodYm: cleanYm,
    hasScopedSplit,
    primary,
    secondary,
  };
}

/**
 * Generates an ordered list of `YYYY-MM` period strings for recurring or
 * instalment schedules (`maxOccurrences` bounded to prevent runaway rows).
 */
export function generateScheduleMonths({
  startYm = "",
  endYm = "",
  frequency = "monthly",
  maxOccurrences = 60,
} = {}) {
  const s = /^(\d{4})-(\d{2})$/.exec(String(startYm || "").trim());
  if (!s) return [];
  const startAbs = Number(s[1]) * 12 + (Number(s[2]) - 1);
  let endAbs = startAbs;
  if (endYm) {
    const e = /^(\d{4})-(\d{2})$/.exec(String(endYm || "").trim());
    if (!e) return [];
    endAbs = Number(e[1]) * 12 + (Number(e[2]) - 1);
  }
  if (endAbs < startAbs) return [];
  const step =
    frequency === "annual" ? 12 : frequency === "quarterly" ? 3 : frequency === "once" ? 9999 : 1;
  const out = [];
  for (let cur = startAbs; cur <= endAbs && out.length < Math.max(1, Math.min(60, maxOccurrences)); cur += step) {
    const y = Math.floor(cur / 12);
    const m = (cur % 12) + 1;
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (frequency === "once") break;
  }
  return out;
}

/**
 * Converts a legacy/unmigrated `pulse_cash_adjustments` row (where
 * `!managed_by_tax_bills`) into a normalized composable adjustment item object.
 */
export function parseLegacyCashAdjustmentRowToVirtualItem(adjRow, { pipelineScope = "both" } = {}) {
  if (!adjRow || typeof adjRow !== "object") return null;
  const rn = Number(adjRow.sheet_row_num);
  const meta = resolveComposableCategoryMeta(rn);
  if (!meta) return null;
  const periodYm = String(adjRow.period_ym || "").trim();
  if (!YM_RE.test(periodYm)) return null;

  const rawFormula = String(adjRow.formula || "").trim();
  const rawSemFormula = String(adjRow.semantic_formula || "").trim();
  const numVal =
    adjRow.numeric_value !== null && adjRow.numeric_value !== undefined && adjRow.numeric_value !== ""
      ? Number(adjRow.numeric_value)
      : null;
  const noteStr = String(adjRow.cell_note || "").trim();
  const hasFormula = rawFormula.startsWith("=") || rawSemFormula.startsWith("=");
  const hasMeaningfulNum = numVal !== null && Number.isFinite(numVal) && Math.abs(numVal) > 0.004;

  if (!hasFormula && !hasMeaningfulNum) return null;

  const deriveTitle = (fallback = "Forecast adjustment") => {
    if (!noteStr) return fallback;
    const firstLine = noteStr.split(/[\r\n|]+/)[0].replace(/^[•\-*\s]+/, "").trim();
    if (!firstLine) return fallback;
    return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
  };

  let effectMode = "delta";
  let amount = hasMeaningfulNum ? round2(numVal) : 0;
  let formulaExpr = "";
  let semanticFormula = "";

  if (hasFormula) {
    const expr = rawSemFormula.startsWith("=") ? rawSemFormula : rawFormula;
    // Detect pin pattern ONLY when referencing THIS category's own base row in the SAME periodYm
    // (e.g. `=-@{cash.primary.vat:2026-10}` or `=1000-M21`). Cross-row/cross-month formulas like `=-M7`
    // or `=-U9` MUST remain `effect_mode: "formula"`.
    const matchesOwnBaseRef_ = (refToken) => {
      const tok = String(refToken || "").trim();
      const semMatch = /^@\{(cash\.[^:}]+)(?::([^}]+))?\}$/i.exec(tok);
      if (semMatch) {
        const refKey = semMatch[1].toLowerCase();
        const refPeriod = semMatch[2] ? String(semMatch[2]).trim() : "";
        if (refPeriod && refPeriod !== periodYm) return false;
        const allowedKeys = [meta.primaryBaseSemanticKey, meta.secondaryBaseSemanticKey]
          .filter(Boolean)
          .map((k) => `cash.${String(k).toLowerCase()}`);
        return allowedKeys.includes(refKey);
      }
      const cellMatch = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(tok);
      if (cellMatch) {
        const refRow = Number(cellMatch[2]);
        const allowedRows = [meta.primaryBaseRow, meta.secondaryBaseRow].filter(Boolean).map(Number);
        if (!allowedRows.includes(refRow)) return false;
        const colRef = String(cellMatch[1] || "").toUpperCase();
        const rawColIdx = Number(adjRow.sheet_col_idx);
        const expectedCol =
          adjRow.sheet_col_letter ||
          (Number.isInteger(rawColIdx) && rawColIdx >= 1 && rawColIdx <= 36
            ? colIndexToLetter(rawColIdx + 1)
            : "");
        if (expectedCol && colRef !== String(expectedCol).toUpperCase()) return false;
        return true;
      }
      return false;
    };
    const pinAtom = "(\\([^)]+\\)|@\\{cash\\.[^}]+\\}|\\$?[A-Z]{1,3}\\$?\\d+)";
    const negPin = new RegExp(`^=\\s*-\\s*${pinAtom}$`, "i").exec(expr);
    const valPin = new RegExp(`^=\\s*([+-]?\\d+(?:\\.\\d+)?)\\s*-\\s*${pinAtom}$`, "i").exec(expr);
    const isSecIncomingCombo = (tok) =>
      Number(meta?.secondaryIncludesPipelineRow) === 48 &&
      (/^\(\s*@\{cash\.secondary\.confirmed_cash_incoming(?::[^}]+)?\}\s*\+\s*@\{cash\.secondary\.pipeline_cash_incoming(?::[^}]+)?\}\s*\)$/i.test(tok) ||
        /^\(\s*\$?[A-Z]{1,3}\$?47\s*\+\s*\$?[A-Z]{1,3}\$?48\s*\)$/i.test(tok));
    const matchesPinRef = (tok) => isSecIncomingCombo(tok) || matchesOwnBaseRef_(tok);
    if (negPin && meta.primaryBaseRow && matchesPinRef(negPin[1])) {
      effectMode = "pin_total";
      amount = 0;
    } else if (valPin && meta.primaryBaseRow && matchesPinRef(valPin[2])) {
      effectMode = "pin_total";
      amount = round2(parseFloat(valPin[1]));
    } else {
      const arith = evalSafeArithmeticFormula_(rawFormula || rawSemFormula);
      if (arith !== null && Number.isFinite(arith)) {
        effectMode = "delta";
        amount = round2(arith);
      } else {
        effectMode = "formula";
        amount = hasMeaningfulNum ? round2(numVal) : 0;
        formulaExpr = rawFormula;
        semanticFormula = rawSemFormula;
      }
    }
  }

  return {
    id: `legacy_${adjRow.id || `${rn}_${periodYm}`}`,
    legacyAdjId: adjRow.id || null,
    target_row_key: meta.targetRowKey,
    targetRowKey: meta.targetRowKey,
    categoryKey: meta.categoryKey,
    period_ym: periodYm,
    periodYm,
    pipeline_scope: pipelineScope,
    pipelineScope,
    effect_mode: effectMode,
    effectMode,
    source_kind: "legacy_cell",
    sourceKind: "legacy_cell",
    leg_role: null,
    legRole: null,
    amount,
    formula_expr: formulaExpr,
    formulaExpr,
    semantic_formula: semanticFormula,
    semanticFormula,
    title: deriveTitle(effectMode === "pin_total" ? "Pinned forecast total" : "Forecast adjustment"),
    client_note: noteStr,
    clientNote: noteStr,
    internal_note: "",
    internalNote: "",
    is_active: true,
    isActive: true,
    isVirtualLegacy: true,
    sort_order: 0,
  };
}

export function normalizePortalAdjustmentItem_(item) {
  if (!item) return null;
  const meta = resolveComposableCategoryMeta(item.target_row_key || item.targetRowKey);
  if (!meta) return null;
  const metaObj =
    item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? item.metadata
      : {};
  const title = sanitizeNoteLineText_(item.title || "Forecast adjustment", 120);
  const clientNote = sanitizeNoteLineText_(item.client_note ?? item.clientNote ?? "", 400);
  const expectedDateYmd =
    /^\d{4}-\d{2}-\d{2}$/.test(String(metaObj.expectedDateYmd || item.expectedDateYmd || ""))
      ? String(metaObj.expectedDateYmd || item.expectedDateYmd)
      : "";
  const rawDom = metaObj.dayOfMonth ?? item.dayOfMonth;
  const dayOfMonth =
    rawDom === "last"
      ? "last"
      : Number.isInteger(Number(rawDom)) && Number(rawDom) >= 1 && Number(rawDom) <= 31
        ? Number(rawDom)
        : null;
  return {
    id: String(item.id || ""),
    title,
    amount: round2(item.amount ?? 0),
    effectMode: String(item.effect_mode || item.effectMode || "delta"),
    sourceKind: String(item.source_kind || item.sourceKind || "manual"),
    pipelineScope: resolveEffectiveScenarioScope(item),
    legRole: item.leg_role || item.legRole || null,
    scheduleId: item.schedule_id || item.scheduleId || null,
    targetRowKey: meta.targetRowKey,
    categoryKey: meta.categoryKey,
    clientNote,
    ...(expectedDateYmd ? { expectedDateYmd } : {}),
    ...(dayOfMonth !== null ? { dayOfMonth } : {}),
    ...(item.supersededByRecon ? { supersededByRecon: true } : {}),
    ...(metaObj.sourcePeriodYm ? { sourcePeriodYm: String(metaObj.sourcePeriodYm) } : {}),
    ...(item.isVirtualLegacy ? { isVirtualLegacy: true } : {}),
    ...(item.readOnlyInAdjustments ? { readOnlyInAdjustments: true } : {}),
  };
}

export function isPrototypeKey_(k) {
  return PROTOTYPE_KEYS.has(String(k || ""));
}
