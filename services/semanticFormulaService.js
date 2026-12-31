/**
 * ============================================================================
 * PULSE PHASE 9.0: COORDINATE-FREE SEMANTIC FORMULA SERVICE
 * ============================================================================
 * Compiles legacy A1 / IMPORTRANGE / cross-tab formulas into coordinate-free
 * semantic metric expressions (`@{namespace.key:qualifier}`), evaluates them
 * safely over relational data with cycle & resource limits, and renders them
 * losslessly back to A1 notation for the Two-Way Google Sheet Bridge.
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Max length 4096 chars, max tokens 512, max AST depth 64.
 *   - Rejects `__proto__`, `constructor`, `prototype` in any token/ref.
 *   - Cycle detection (`CYCLE_DETECTED`) across recursive metric lookups.
 * ============================================================================
 */

import { monthlyTabColIdxToYm, monthYmToCashColIdx, ymToMonthlyTabColIdx } from "./tenantKeyInfoService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/semanticFormulaService.js must never run in browser code.");
}

export const MAX_FORMULA_LENGTH = 4096;
export const MAX_TOKEN_COUNT = 512;
export const MAX_AST_DEPTH = 64;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Authoritative 1-based row <-> semantic key map matching `pulse_cashflow_lines.row_index`
 * and Google Sheets `Cash!A1:AK76`.
 */
export const CASH_ROW_TO_SEMANTIC = Object.freeze({
  // Primary (Excluding pipeline: Rows 4..37)
  4: { section: "primary", lineKey: "opening_balance" },
  6: { section: "primary", lineKey: "confirmed_cash_incoming" },
  7: { section: "primary", lineKey: "cash_incoming_adjustment" },
  8: { section: "primary", lineKey: "salaries_outgoing" },
  9: { section: "primary", lineKey: "salaries_adjustment" },
  10: { section: "primary", lineKey: "dividends_outgoing" },
  11: { section: "primary", lineKey: "dividends_adjustment" },
  12: { section: "primary", lineKey: "contractors_outgoing" },
  13: { section: "primary", lineKey: "contractors_adjustment" },
  14: { section: "primary", lineKey: "direct_costs_outgoing" },
  15: { section: "primary", lineKey: "direct_costs_adjustment" },
  16: { section: "primary", lineKey: "other_expenses_outgoing" },
  17: { section: "primary", lineKey: "other_expenses_adjustment" },
  19: { section: "primary", lineKey: "corporation_tax" },
  20: { section: "primary", lineKey: "corporation_tax_adjustment" },
  21: { section: "primary", lineKey: "vat" },
  22: { section: "primary", lineKey: "vat_adjustment" },
  24: { section: "primary", lineKey: "non_operating_income" },
  25: { section: "primary", lineKey: "non_operating_income_adjustment" },
  26: { section: "primary", lineKey: "non_operating_expenses" },
  27: { section: "primary", lineKey: "non_operating_expenses_adjustment" },
  29: { section: "primary", lineKey: "other_cash_movements" },
  30: { section: "primary", lineKey: "other_adjustments" },
  32: { section: "primary", lineKey: "net_cash_movement" },
  34: { section: "primary", lineKey: "closing_balance" },
  36: { section: "primary", lineKey: "actual_closing_balance" },
  37: { section: "primary", lineKey: "difference" },
  // Secondary (Including pipeline: Rows 45..76)
  45: { section: "secondary", lineKey: "opening_balance" },
  47: { section: "secondary", lineKey: "confirmed_cash_incoming" },
  48: { section: "secondary", lineKey: "pipeline_cash_incoming" },
  49: { section: "secondary", lineKey: "cash_incoming_adjustment" },
  50: { section: "secondary", lineKey: "salaries_outgoing" },
  51: { section: "secondary", lineKey: "salaries_adjustment" },
  52: { section: "secondary", lineKey: "dividends_outgoing" },
  53: { section: "secondary", lineKey: "dividends_adjustment" },
  54: { section: "secondary", lineKey: "contractors_outgoing" },
  55: { section: "secondary", lineKey: "contractors_adjustment" },
  56: { section: "secondary", lineKey: "direct_costs_outgoing" },
  57: { section: "secondary", lineKey: "direct_costs_adjustment" },
  58: { section: "secondary", lineKey: "other_expenses_outgoing" },
  59: { section: "secondary", lineKey: "other_expenses_adjustment" },
  61: { section: "secondary", lineKey: "corporation_tax" },
  62: { section: "secondary", lineKey: "corporation_tax_adjustment" },
  63: { section: "secondary", lineKey: "vat" },
  64: { section: "secondary", lineKey: "vat_adjustment" },
  66: { section: "secondary", lineKey: "non_operating_income" },
  67: { section: "secondary", lineKey: "non_operating_income_adjustment" },
  68: { section: "secondary", lineKey: "non_operating_expenses" },
  69: { section: "secondary", lineKey: "non_operating_expenses_adjustment" },
  71: { section: "secondary", lineKey: "other_cash_movements" },
  72: { section: "secondary", lineKey: "other_adjustments" },
  74: { section: "secondary", lineKey: "net_cash_movement" },
  76: { section: "secondary", lineKey: "closing_balance" },
});

const SEMANTIC_TO_CASH_ROW = new Map(
  Object.entries(CASH_ROW_TO_SEMANTIC).map(([rStr, info]) => [
    `${info.section}.${info.lineKey}`,
    Number(rStr),
  ])
);

const CASH_LINE_ORDER_BY_SECTION = Object.freeze({
  primary: Object.entries(CASH_ROW_TO_SEMANTIC)
    .filter(([, info]) => info.section === "primary")
    .map(([rStr, info]) => ({ rowNum: Number(rStr), lineKey: info.lineKey }))
    .sort((a, b) => a.rowNum - b.rowNum),
  secondary: Object.entries(CASH_ROW_TO_SEMANTIC)
    .filter(([, info]) => info.section === "secondary")
    .map(([rStr, info]) => ({ rowNum: Number(rStr), lineKey: info.lineKey }))
    .sort((a, b) => a.rowNum - b.rowNum),
});

/**
 * Calcs column letter <-> semantic metric mapping (rows 2..37 = months 0..35).
 */
export const CALCS_COL_TO_METRIC = Object.freeze({
  Q: "pipeline_cash_in",
  R: "confirmed_cash_in",
  AA: "pipeline_direct_costs_out",
  AB: "confirmed_direct_costs_out",
});

const METRIC_TO_CALCS_COL = new Map(
  Object.entries(CALCS_COL_TO_METRIC).map(([col, metric]) => [metric, col])
);

/**
 * Outgoings known total row <-> semantic key mapping (monthly cols `6..17`, `21..32`, `36..47`).
 */
export const OUTGOINGS_ROW_TO_METRIC = Object.freeze({
  8: "salaries_total",
  118: "dividends_total",
  242: "contractors_forecast_total",
  243: "contractors_notes_total",
  246: "contractors_ex_pipe_forecast_total",
  247: "contractors_ex_pipe_notes_total",
  250: "other_expenses_total",
  273: "non_operating_income_total",
  293: "non_operating_expenses_total",
});

const METRIC_TO_OUTGOINGS_ROW = new Map(
  Object.entries(OUTGOINGS_ROW_TO_METRIC).map(([rStr, metric]) => [metric, Number(rStr)])
);

export const KEYINFO_CELL_TO_FIELD = Object.freeze({
  B2: "fy_start_date",
  B8: "vat_payment_scheme",
  B9: "vat_rate",
  B10: "tax_payment_method",
  B15: "revenue_or_income_mode",
  B17: "primary_currency",
  B20: "cashflow_contractors_method",
  D8: "direct_costs_mode",
  D11: "job_costing_style",
  D12: "standard_charge_out_rate",
  D13: "contractor_day_rate",
  D15: "revenue_spread_method",
  D16: "uneven_split",
  D18: "no_end_date_retainer_months",
  D21: "recharged_expenses_delivery_pct",
  F11: "profit_share_pct",
  G1: "recon_sheet_url",
});

/** @type {Map<string, string>} */
const FIELD_TO_KEYINFO_CELL = new Map(
  Object.entries(KEYINFO_CELL_TO_FIELD).map(([cellRef, field]) => [field, cellRef])
);
FIELD_TO_KEYINFO_CELL.set("use_direct_contractor_costs", "D8");
FIELD_TO_KEYINFO_CELL.set("use_direct_passthrough_costs", "D11");
FIELD_TO_KEYINFO_CELL.set("job_costing_pct", "D12");

export function colLetterToIdx0(letter) {
  const clean = String(letter || "").replace(/\$/g, "").trim().toUpperCase();
  if (!clean || !/^[A-Z]{1,3}$/.test(clean)) return -1;
  let idx = 0;
  for (let i = 0; i < clean.length; i++) {
    idx = idx * 26 + (clean.charCodeAt(i) - 64);
  }
  return idx - 1;
}

export function colIdx0ToLetter(colIdx) {
  const n0 = Number(colIdx);
  if (!Number.isInteger(n0) || n0 < 0 || n0 > 18278) return "";
  let n = n0 + 1;
  let letter = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

function hasUnsafePrototypeSegment_(refKey) {
  const parts = String(refKey || "").split(/[:.]/);
  return parts.some((p) => PROTOTYPE_KEYS.has(p));
}

function splitFormulaSegmentsPreservingQuotes_(formula) {
  const str = String(formula || "");
  const segments = [];
  let i = 0;
  let buf = "";
  let inQuotes = false;

  while (i < str.length) {
    const ch = str[i];
    if (ch === '"') {
      if (inQuotes && str[i + 1] === '"') {
        buf += '""';
        i += 2;
        continue;
      }
      if (inQuotes) {
        buf += '"';
        segments.push({ quoted: true, text: buf });
        buf = "";
        inQuotes = false;
      } else {
        if (buf) segments.push({ quoted: false, text: buf });
        buf = '"';
        inQuotes = true;
      }
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  if (buf) segments.push({ quoted: inQuotes, text: buf });
  return segments;
}

/**
 * Compiles an A1 / IMPORTRANGE / cross-tab formula string into a coordinate-free
 * semantic formula (`@{namespace.key:qualifier}`), classifying its pattern type.
 */
export function compileA1FormulaToSemantic(
  rawFormula,
  { contextTab = "Cash", fyCalendar = null, rowIndex1 = null, colIndex0 = null } = {}
) {
  const raw = String(rawFormula ?? "").trim();
  if (!raw.startsWith("=")) {
    return {
      ok: true,
      kind: "literal",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
      templateName: null,
    };
  }
  if (raw.length > MAX_FORMULA_LENGTH) {
    return {
      ok: false,
      kind: "invalid",
      error: "FORMULA_TOO_LONG",
      rawFormula: raw,
      semanticFormula: "",
      refs: [],
      unresolvedRefs: [],
      templateName: null,
    };
  }

  // Known complex/system templates preserved declaratively
  const compact = raw.replace(/\s+/g, " ").trim();
  if (/^=-?LET\(/i.test(compact) && /Confirmed!\$AV\$2/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "outgoings_recharged_expenses_let",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=IF\(KeyInfo!\$?D\$?21=""\s*,\s*1\s*,\s*KeyInfo!\$?D\$?21\)$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "outgoings_recharged_delivery_pct",
      rawFormula: raw,
      semanticFormula: '=IF(@{keyinfo.recharged_expenses_delivery_pct}="", 1, @{keyinfo.recharged_expenses_delivery_pct})',
      refs: ["keyinfo.recharged_expenses_delivery_pct"],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(KeyInfo!\$?B\$?10="Transfers"/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "cash_system_tax_schedule",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(KeyInfo!\$?B\$?15="Income"\s*,\s*Performance!A\d+/i.test(compact) || /^=Performance!A\d+$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "budget_label_sync",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(\$?A\d+="Yes"\s*,\s*Budget![A-Z]+\d+\s*,\s*""\)$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "nbt_budget_target_link",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(\$?A\d+=0\s*,\s*""\s*,\s*[A-Z]+\d+\*\$?A\d+\)$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "nbt_dc_pct_calc",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(\$?B\d+=0\s*,\s*""\s*,\s*if\(AND\(\$?C\d+<=[A-Z]+\$?1\s*,\s*OR\(\$?D\d+>[A-Z]+\$?1\s*,\s*\$?D\d+=""\)\)\s*,\s*\$?F\d+\s*,\s*""\)\)$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "budget_schedule_spread",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=[A-Z]+\$?7-[A-Z]+\$?15$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "budget_nb_to_find_income",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\(KeyInfo!\$?B\$?15="Income",\s*if\(\([A-Z]+\$?26\*\$?B\$?142\)-[A-Z]+\$?30-/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "budget_making_up_cos",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (
    /^=IF\(AND\(Performance![A-Z]+\$?2="Forecast",\s*[A-Z]+\$?300=""\),\s*-[A-Z]+\d+,\s*0\)$/i.test(compact) ||
    (contextTab === "Outgoings" && /^=E\d+$/i.test(compact))
  ) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "outgoings_recharged_offset",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (
    /^=\s*If\(A112=0,"",\s*(?:CONCATENATE\("Making up CoS to ",A112\*100,"%"\)|"Yes"|"Curr"|"Next"|100%)\)$/i.test(compact) ||
    /^=\s*if\(\$?A\$?112=0,"",\s*if\([A-Z]+112="ZERO",0,\s*if\s*\(\(\(Dashboard![A-Z]+\$?9\*\$?A\$?112\)-Dashboard![A-Z]+\$?13-/i.test(compact)
  ) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "outgoings_making_up_cos",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }
  if (/^=if\([A-Z]+11-Dashboard![A-Z]+4-Dashboard![A-Z]+5<0,0,[A-Z]+11-Dashboard![A-Z]+4-Dashboard![A-Z]+5\)$/i.test(compact)) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "nbt_gap_calc",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [],
    };
  }

  const refs = [];
  const unresolvedRefs = [];
  let hadSemanticRewrite = false;
  let templateHint = null;

  // Step 1: Handle IMPORTRANGE(KeyInfo!$G$1, "'2610'!X4") inside full formula string first
  // since its second argument is inside quotes!
  let working = raw;
  const IMPORTRANGE_RE =
    /IMPORTRANGE\s*\(\s*(?:KeyInfo!\$?G\$?1|"[^"]*")\s*,\s*"'?([A-Za-z0-9 _-]+?)'?!\$?([A-Z]{1,3})\$?(\d+)"\s*\)/gi;

  working = working.replace(IMPORTRANGE_RE, (fullMatch, sheetName, colLet, rowStr) => {
    const cleanSheet = String(sheetName || "").trim();
    const cellCoord = `${colLet.toUpperCase()}${rowStr}`;
    if (/^\d{4}$/.test(cleanSheet)) {
      const token = `recon.${cleanSheet}.cell:${cellCoord}`;
      if (!hasUnsafePrototypeSegment_(token)) {
        refs.push(token);
        hadSemanticRewrite = true;
        return `@{${token}}`;
      }
    }
    unresolvedRefs.push(fullMatch);
    return fullMatch;
  });

  // Step 2: Walk unquoted segments for Calcs!, Outgoings!, KeyInfo!, other Sheet!, and same-tab A1 refs
  const segments = splitFormulaSegmentsPreservingQuotes_(working);
  const rewrittenSegments = segments.map((seg) => {
    if (seg.quoted) return seg.text;

    let chunk = seg.text;

    // Cross-tab Calcs!$AB$28
    chunk = chunk.replace(/\bCalcs!\$?([A-Z]{1,3})\$?(\d+)\b/gi, (m, colLet, rowStr) => {
      const colUpper = colLet.toUpperCase();
      const r1 = parseInt(rowStr, 10);
      const metric = CALCS_COL_TO_METRIC[colUpper];
      const monthIdx = r1 - 2;
      if (metric && monthIdx >= 0 && monthIdx < 36 && fyCalendar?.months?.[monthIdx]) {
        const ym = fyCalendar.months[monthIdx].ym;
        const token = `calcs.${metric}:${ym}`;
        refs.push(token);
        hadSemanticRewrite = true;
        if (contextTab === "Cash" && rowIndex1 === 14) templateHint = "cash_direct_costs_outgoing";
        return `@{${token}}`;
      }
      unresolvedRefs.push(m);
      return m;
    });

    // Cross-tab Outgoings!G$250
    chunk = chunk.replace(/\bOutgoings!\$?([A-Z]{1,3})\$?(\d+)\b/gi, (m, colLet, rowStr) => {
      const c0 = colLetterToIdx0(colLet);
      const r1 = parseInt(rowStr, 10);
      const ym = monthlyTabColIdxToYm(c0, fyCalendar);
      if (ym && r1 > 0) {
        const metric = OUTGOINGS_ROW_TO_METRIC[r1] || `row_${r1}`;
        const token = `outgoings.${metric}:${ym}`;
        if (!hasUnsafePrototypeSegment_(token)) {
          refs.push(token);
          hadSemanticRewrite = true;
          if (contextTab === "Cash" && (rowIndex1 === 8 || rowIndex1 === 16)) {
            templateHint = rowIndex1 === 8 ? "cash_salaries_outgoing" : "cash_other_expenses_outgoing";
          }
          return `@{${token}}`;
        }
      }
      unresolvedRefs.push(m);
      return m;
    });

    // Cross-tab KeyInfo!$B$10
    chunk = chunk.replace(/\bKeyInfo!\$?([A-Z]{1,3})\$?(\d+)\b/gi, (m, colLet, rowStr) => {
      const cellCoord = `${colLet.toUpperCase()}${rowStr}`;
      const field = KEYINFO_CELL_TO_FIELD[cellCoord];
      const token = field ? `keyinfo.${field}` : `keyinfo.cell:${cellCoord}`;
      if (!hasUnsafePrototypeSegment_(token)) {
        refs.push(token);
        hadSemanticRewrite = true;
        return `@{${token}}`;
      }
      unresolvedRefs.push(m);
      return m;
    });

    // Any remaining cross-tab Sheet!Ref (exclude already converted @{...})
    chunk = chunk.replace(/([A-Za-z0-9_]+!\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)/g, (m) => {
      unresolvedRefs.push(m);
      return m;
    });

    // Same-tab single-column vertical Cash ranges (e.g. X19:X21 -> @{cash.primary.corporation_tax..vat:2026-10})
    chunk = chunk.replace(/(?<![A-Za-z0-9_!:{."@])(\$?[A-Za-z]{1,3}\$?\d+):(\$?[A-Za-z]{1,3}\$?\d+)(?![A-Za-z0-9_(])/g, (m, leftRef, rightRef) => {
      if (contextTab === "Cash") {
        const lm = leftRef.match(/^\$?([A-Za-z]{1,3})\$?(\d+)$/);
        const rm = rightRef.match(/^\$?([A-Za-z]{1,3})\$?(\d+)$/);
        if (lm && rm && lm[1].toUpperCase() === rm[1].toUpperCase()) {
          const c0 = colLetterToIdx0(lm[1]);
          const rStart = parseInt(lm[2], 10);
          const rEnd = parseInt(rm[2], 10);
          const startMeta = CASH_ROW_TO_SEMANTIC[rStart];
          const endMeta = CASH_ROW_TO_SEMANTIC[rEnd];
          if (
            startMeta &&
            endMeta &&
            startMeta.section === endMeta.section &&
            rStart <= rEnd &&
            c0 >= 1 &&
            c0 <= 36 &&
            fyCalendar?.months?.[c0 - 1]
          ) {
            const ym = fyCalendar.months[c0 - 1].ym;
            const token = `cash.${startMeta.section}.${startMeta.lineKey}..${endMeta.lineKey}:${ym}`;
            refs.push(token);
            hadSemanticRewrite = true;
            return `@{${token}}`;
          }
        }
      }
      unresolvedRefs.push(m);
      return m;
    });

    // Same-tab single A1 coordinate refs (e.g. O16, $H$19, P6, K8, Budget AK5, Salaries C5)
    chunk = chunk.replace(/(?<![A-Za-z0-9_!:{."@])(\$?[A-Za-z]{1,3}\$?\d+)(?![A-Za-z0-9_(])/g, (m) => {
      const match = m.match(/^\$?([A-Za-z]{1,3})\$?(\d+)$/);
      if (!match) {
        unresolvedRefs.push(m);
        return m;
      }
      const colLet = match[1].toUpperCase();
      const r1 = parseInt(match[2], 10);
      const c0 = colLetterToIdx0(colLet);

      if (contextTab === "Cash") {
        const rowMeta = CASH_ROW_TO_SEMANTIC[r1];
        if (!rowMeta || c0 < 1 || c0 > 36 || !fyCalendar?.months?.[c0 - 1]) {
          unresolvedRefs.push(m);
          return m;
        }
        const ym = fyCalendar.months[c0 - 1].ym;
        const token = `cash.${rowMeta.section}.${rowMeta.lineKey}:${ym}`;
        refs.push(token);
        hadSemanticRewrite = true;
        return `@{${token}}`;
      }

      if (contextTab === "Budget") {
        const ym = monthlyTabColIdxToYm(c0, fyCalendar);
        if (ym && r1 > 0) {
          const token = `budget.row_${r1}:${ym}`;
          refs.push(token);
          hadSemanticRewrite = true;
          return `@{${token}}`;
        }
      }

      if (contextTab === "Salaries" && colLet === "C" && (!rowIndex1 || r1 === rowIndex1)) {
        const token = "employee.fte_salary";
        refs.push(token);
        hadSemanticRewrite = true;
        return `@{${token}}`;
      }

      unresolvedRefs.push(m);
      return m;
    });

    return chunk;
  });

  const semanticFormula = rewrittenSegments.join("");

  if (unresolvedRefs.length > 0) {
    return {
      ok: true,
      kind: "unclassified",
      templateName: null,
      rawFormula: raw,
      semanticFormula: raw,
      refs,
      unresolvedRefs: Array.from(new Set(unresolvedRefs)),
    };
  }

  // Check for standard single-ref templates (Cash Row 14 `=-@{calcs.confirmed_direct_costs_out:...}`)
  if (
    templateHint === "cash_direct_costs_outgoing" &&
    /^=-\s*@\{calcs\.confirmed_direct_costs_out:\d{4}-\d{2}\}$/.test(semanticFormula)
  ) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: "cash_direct_costs_outgoing",
      rawFormula: raw,
      semanticFormula,
      refs,
      unresolvedRefs: [],
    };
  }
  if (
    (templateHint === "cash_salaries_outgoing" || templateHint === "cash_other_expenses_outgoing") &&
    /^=-\s*@\{outgoings\.(?:salaries_total|other_expenses_total):\d{4}-\d{2}\}$/.test(semanticFormula)
  ) {
    return {
      ok: true,
      kind: "standard_template",
      templateName: templateHint,
      rawFormula: raw,
      semanticFormula,
      refs,
      unresolvedRefs: [],
    };
  }

  // Validate pure arithmetic vs semantic_ref
  if (!hadSemanticRewrite) {
    const parsedCheck = evaluateSemanticFormula(semanticFormula, () => 1);
    if (parsedCheck.ok || parsedCheck.error === "DIV_BY_ZERO") {
      return {
        ok: true,
        kind: "pure_arithmetic",
        templateName: null,
        rawFormula: raw,
        semanticFormula: raw,
        refs: [],
        unresolvedRefs: [],
      };
    }
    return {
      ok: true,
      kind: "unclassified",
      templateName: null,
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
      unresolvedRefs: [parsedCheck.error || "UNPARSED_FUNCTION"],
    };
  }

  // Confirm rewritten semantic formula parses & evaluates safely
  const syntaxCheck = evaluateSemanticFormula(semanticFormula, () => 1);
  if (!syntaxCheck.ok && syntaxCheck.error !== "DIV_BY_ZERO") {
    return {
      ok: true,
      kind: "unclassified",
      templateName: null,
      rawFormula: raw,
      semanticFormula: raw,
      refs,
      unresolvedRefs: [syntaxCheck.error || "SYNTAX_ERROR"],
    };
  }

  return {
    ok: true,
    kind: "semantic_ref",
    templateName: null,
    rawFormula: raw,
    semanticFormula,
    refs: Array.from(new Set(refs)),
    unresolvedRefs: [],
  };
}

/**
 * Renders a semantic formula (`@{namespace.key:qualifier}`) back into standard
 * Google Sheets A1 notation using the tenant's 36-month FY calendar.
 */
export function renderSemanticFormulaToA1(
  semanticFormula,
  { contextTab = "Cash", fyCalendar = null, rowIndex1 = null, entityRowByUuid = null } = {}
) {
  const raw = String(semanticFormula ?? "").trim();
  if (!raw) return { ok: true, a1Formula: "", unresolvedTokens: [] };
  if (!raw.includes("@{")) return { ok: true, a1Formula: raw, unresolvedTokens: [] };

  const unresolvedTokens = [];
  const segments = splitFormulaSegmentsPreservingQuotes_(raw);
  const rendered = segments
    .map((seg) => {
      if (seg.quoted) return seg.text;
      return seg.text.replace(/@\{([A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?)\}/g, (full, tokenBody) => {
        if (hasUnsafePrototypeSegment_(tokenBody)) {
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 1a. cash.<section>.<startLineKey>..<endLineKey>:<ym>
        const cashRangeMatch = tokenBody.match(/^cash\.(primary|secondary)\.([a-z0-9_]+)\.\.([a-z0-9_]+):(\d{4}-\d{2})$/);
        if (cashRangeMatch) {
          const [, section, startKey, endKey, ym] = cashRangeMatch;
          const rStart = SEMANTIC_TO_CASH_ROW.get(`${section}.${startKey}`);
          const rEnd = SEMANTIC_TO_CASH_ROW.get(`${section}.${endKey}`);
          const cIdx = monthYmToCashColIdx(ym, fyCalendar);
          if (rStart && rEnd && rStart <= rEnd && cIdx >= 1 && cIdx <= 36) {
            const colLet = colIdx0ToLetter(cIdx);
            const prefix = contextTab === "Cash" ? "" : "Cash!";
            return `${prefix}${colLet}${rStart}:${colLet}${rEnd}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 1b. cash.<section>.<line_key>:<ym>
        const cashMatch = tokenBody.match(/^cash\.(primary|secondary)\.([a-z0-9_]+):(\d{4}-\d{2})$/);
        if (cashMatch) {
          const [, section, lineKey, ym] = cashMatch;
          const r1 = SEMANTIC_TO_CASH_ROW.get(`${section}.${lineKey}`);
          const cIdx = monthYmToCashColIdx(ym, fyCalendar);
          if (r1 && cIdx >= 1 && cIdx <= 36) {
            const colLet = colIdx0ToLetter(cIdx);
            return contextTab === "Cash" ? `${colLet}${r1}` : `Cash!${colLet}${r1}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 1c. budget.row_<N>:<ym>
        const budgetMatch = tokenBody.match(/^budget\.row_(\d+):(\d{4}-\d{2})$/);
        if (budgetMatch && fyCalendar?.monthByYm) {
          const [, rowStr, ym] = budgetMatch;
          const colIdx = ymToMonthlyTabColIdx(ym, fyCalendar);
          if (colIdx >= 0) {
            const colLet = colIdx0ToLetter(colIdx);
            return contextTab === "Budget" ? `${colLet}${rowStr}` : `Budget!${colLet}${rowStr}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 1d. employee.fte_salary
        if (tokenBody === "employee.fte_salary") {
          const targetRow = Number(rowIndex1) > 0 ? Number(rowIndex1) : 5;
          return contextTab === "Salaries" ? `C${targetRow}` : `Salaries!C${targetRow}`;
        }

        // 2. calcs.<metric>:<ym>
        const calcsMatch = tokenBody.match(/^calcs\.([a-z0-9_]+):(\d{4}-\d{2})$/);
        if (calcsMatch && fyCalendar?.monthByYm) {
          const [, metric, ym] = calcsMatch;
          const colLet = METRIC_TO_CALCS_COL.get(metric);
          const mEntry = fyCalendar.monthByYm.get(ym);
          if (colLet && mEntry) {
            return `Calcs!$${colLet}$${mEntry.index + 2}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 2b. self:<ym>
        const selfMatch = tokenBody.match(/^self:(\d{4}-\d{2})$/);
        if (selfMatch && fyCalendar?.monthByYm) {
          const [, ym] = selfMatch;
          const rSelf = Number(rowIndex1);
          const colIdx = ymToMonthlyTabColIdx(ym, fyCalendar);
          if (Number.isInteger(rSelf) && rSelf > 0 && colIdx >= 0) {
            const colLet = colIdx0ToLetter(colIdx);
            return `${colLet}${rSelf}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 2c. outgoings.item.<uuid>:<ym> & budget.item.<uuid>:<ym>
        const itemMatch = tokenBody.match(/^(outgoings|budget)\.item\.([0-9a-fA-F-]{36}):(\d{4}-\d{2})$/);
        if (itemMatch && fyCalendar?.monthByYm) {
          const [, domain, itemUuid, ym] = itemMatch;
          const targetTab = domain === "budget" ? "Budget" : "Outgoings";
          const colIdx = ymToMonthlyTabColIdx(ym, fyCalendar);
          const r1 = entityRowByUuid instanceof Map ? Number(entityRowByUuid.get(itemUuid)) : NaN;
          if (Number.isInteger(r1) && r1 > 0 && colIdx >= 0) {
            const colLet = colIdx0ToLetter(colIdx);
            return contextTab === targetTab ? `${colLet}${r1}` : `${targetTab}!${colLet}$${r1}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 3. outgoings.<metric|row_N>:<ym>
        const outMatch = tokenBody.match(/^outgoings\.([a-z0-9_]+):(\d{4}-\d{2})$/);
        if (outMatch && fyCalendar?.monthByYm) {
          const [, metric, ym] = outMatch;
          const colIdx = ymToMonthlyTabColIdx(ym, fyCalendar);
          let r1 = METRIC_TO_OUTGOINGS_ROW.get(metric);
          if (!r1) {
            const rowNumMatch = metric.match(/^row_(\d+)$/);
            if (rowNumMatch) r1 = parseInt(rowNumMatch[1], 10);
          }
          if (r1 && colIdx >= 0) {
            const colLet = colIdx0ToLetter(colIdx);
            return `Outgoings!${colLet}$${r1}`;
          }
          unresolvedTokens.push(tokenBody);
          return full;
        }

        // 4. recon.<YYMM>.cell:<CELL>
        const reconMatch = tokenBody.match(/^recon\.(\d{4})\.cell:([A-Z]{1,3}\d+)$/);
        if (reconMatch) {
          const [, monthKey, cellCoord] = reconMatch;
          return `IMPORTRANGE(KeyInfo!$G$1, "'${monthKey}'!${cellCoord}")`;
        }

        // 5. keyinfo.<field> or keyinfo.cell:<CELL>
        if (tokenBody.startsWith("keyinfo.cell:")) {
          const cellCoord = tokenBody.slice("keyinfo.cell:".length);
          const m = cellCoord.match(/^([A-Z]{1,3})(\d+)$/);
          if (m) return `KeyInfo!$${m[1]}$${m[2]}`;
        } else if (tokenBody.startsWith("keyinfo.")) {
          const field = tokenBody.slice("keyinfo.".length);
          const cellRef = FIELD_TO_KEYINFO_CELL.get(field);
          if (cellRef) {
            const m = cellRef.match(/^([A-Z]+)(\d+)$/);
            if (m) return `KeyInfo!$${m[1]}$${m[2]}`;
          }
        }

        unresolvedTokens.push(tokenBody);
        return full;
      });
    })
    .join("");

  return {
    ok: unresolvedTokens.length === 0,
    a1Formula: rendered,
    unresolvedTokens,
  };
}

// ----------------------------------------------------------------------------
// Safe Tokenizer, Recursive-Descent Parser & Evaluator
// ----------------------------------------------------------------------------

function tokenizeSemanticExpr_(expr) {
  const tokens = [];
  const s = String(expr || "");
  let i = 0;

  while (i < s.length) {
    if (tokens.length >= MAX_TOKEN_COUNT) {
      return { ok: false, error: "MAX_TOKENS_EXCEEDED" };
    }
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Semantic ref @{...}
    if (ch === "@" && s[i + 1] === "{") {
      const closeIdx = s.indexOf("}", i + 2);
      if (closeIdx < 0) return { ok: false, error: "UNTERMINATED_REF" };
      const refBody = s.slice(i + 2, closeIdx).trim();
      if (!/^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?$/.test(refBody) || hasUnsafePrototypeSegment_(refBody)) {
        return { ok: false, error: "INVALID_REF" };
      }
      tokens.push({ type: "REF", value: refBody });
      i = closeIdx + 1;
      continue;
    }

    // String literal "..."
    if (ch === '"') {
      let val = "";
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        val += s[i];
        i++;
      }
      if (!closed) return { ok: false, error: "UNTERMINATED_STRING" };
      tokens.push({ type: "STR", value: val });
      continue;
    }

    // Number literal
    if (/\d/.test(ch) || (ch === "." && /\d/.test(s[i + 1] || ""))) {
      let start = i;
      while (i < s.length && /[\d.]/.test(s[i])) i++;
      if ((s[i] === "e" || s[i] === "E") && /[+\-\d]/.test(s[i + 1] || "")) {
        i++;
        if (s[i] === "+" || s[i] === "-") i++;
        while (i < s.length && /\d/.test(s[i])) i++;
      }
      const num = Number(s.slice(start, i));
      if (!Number.isFinite(num)) return { ok: false, error: "INVALID_NUMBER" };
      tokens.push({ type: "NUM", value: num });
      continue;
    }

    // Multi-char comparison operators
    const two = s.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>" || two === "!=" || two === "==") {
      tokens.push({ type: "OP", value: two === "==" ? "=" : two === "!=" ? "<>" : two });
      i += 2;
      continue;
    }

    // Single-char operators & punctuation
    if ("+-*/^%()=,<>;&".includes(ch)) {
      tokens.push({ type: ch === ";" ? "," : "(),".includes(ch) ? ch : ch === "%" ? "PCT" : "OP", value: ch });
      i++;
      continue;
    }

    // Identifiers (function names or TRUE/FALSE)
    if (/[A-Za-z_]/.test(ch)) {
      let start = i;
      while (i < s.length && /[A-Za-z0-9_.]/.test(s[i])) i++;
      const ident = s.slice(start, i).toUpperCase();
      if (ident === "TRUE") tokens.push({ type: "BOOL", value: true });
      else if (ident === "FALSE") tokens.push({ type: "BOOL", value: false });
      else tokens.push({ type: "IDENT", value: ident });
      continue;
    }

    return { ok: false, error: `UNEXPECTED_CHAR:${ch}` };
  }

  return { ok: true, tokens };
}

const SEMANTIC_EPOCH_UTC_MS_ = Date.UTC(1899, 11, 30);
const SEMANTIC_MS_PER_DAY_ = 86400000;
const SEMANTIC_MONTH_ABBR_ = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseFormulaDateSerial_(v) {
  if (typeof v === "number") {
    return Number.isFinite(v) ? Math.floor(v) : null;
  }
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    return Math.round((Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) - SEMANTIC_EPOCH_UTC_MS_) / SEMANTIC_MS_PER_DAY_);
  }
  const dmy = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (dmy) {
    const mIdx = SEMANTIC_MONTH_ABBR_[dmy[2].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = Number(dmy[3]);
      if (yr < 100) yr += 2000;
      return Math.round((Date.UTC(yr, mIdx, Number(dmy[1])) - SEMANTIC_EPOCH_UTC_MS_) / SEMANTIC_MS_PER_DAY_);
    }
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return Math.round(
      (Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()) - SEMANTIC_EPOCH_UTC_MS_) /
        SEMANTIC_MS_PER_DAY_
    );
  }
  return null;
}

function serialToUtcDate_(serial) {
  return new Date(SEMANTIC_EPOCH_UTC_MS_ + Math.trunc(serial) * SEMANTIC_MS_PER_DAY_);
}

function datePartsToSerial_(year, monthZeroBased, day) {
  return Math.round((Date.UTC(year, monthZeroBased, day) - SEMANTIC_EPOCH_UTC_MS_) / SEMANTIC_MS_PER_DAY_);
}

function eomonthFormulaSerial_(startVal, monthsOffset) {
  const ser = parseFormulaDateSerial_(startVal);
  if (ser === null) return 0;
  const d = serialToUtcDate_(ser);
  const off = Math.trunc(toEvalNum_(monthsOffset));
  return datePartsToSerial_(d.getUTCFullYear(), d.getUTCMonth() + off + 1, 0);
}

function edateFormulaSerial_(startVal, monthsOffset) {
  const ser = parseFormulaDateSerial_(startVal);
  if (ser === null) return 0;
  const d = serialToUtcDate_(ser);
  const off = Math.trunc(toEvalNum_(monthsOffset));
  const targetFirst = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + off, 1));
  const lastDayOfTargetMonth = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)).getUTCDate();
  return datePartsToSerial_(
    targetFirst.getUTCFullYear(),
    targetFirst.getUTCMonth(),
    Math.min(d.getUTCDate(), lastDayOfTargetMonth)
  );
}

function toConcatString_(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  return String(v);
}

function toEvalNum_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

function isEvalTruthy_(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  const s = String(v ?? "").trim().toUpperCase();
  if (!s || s === "FALSE" || s === "0") return false;
  return true;
}

function compareValues_(a, b) {
  const isNullishA = a === null || a === undefined;
  const isNullishB = b === null || b === undefined;
  const isBlankA = isNullishA || a === "";
  const isBlankB = isNullishB || b === "";
  if (isBlankA && isBlankB) return 0;
  if (isNullishA && typeof b === "number") {
    return 0 === b ? 0 : 0 < b ? -1 : 1;
  }
  if (isNullishB && typeof a === "number") {
    return a === 0 ? 0 : a < 0 ? -1 : 1;
  }
  if (isNullishA && typeof b === "boolean") {
    return b === false ? 0 : -1;
  }
  if (isNullishB && typeof a === "boolean") {
    return a === false ? 0 : 1;
  }
  if (isBlankA || isBlankB) {
    return String(a ?? "").toLowerCase().localeCompare(String(b ?? "").toLowerCase());
  }
  if (typeof a === "string" && typeof b === "string") {
    return a.toLowerCase().localeCompare(b.toLowerCase());
  }
  const na = typeof a === "number" ? a : Number(a);
  const nb = typeof b === "number" ? b : Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) {
    return na === nb ? 0 : na < nb ? -1 : 1;
  }
  return String(a ?? "").toLowerCase().localeCompare(String(b ?? "").toLowerCase());
}

/**
 * Safely evaluates a semantic or pure-arithmetic formula string.
 *
 * Note on `options.strictNoSheetCoords`: The tokenizer never recognizes bare A1
 * sheet coordinates (e.g. `A1`, `Sheet1!B2`, `$C$4`), so raw spreadsheet
 * coordinates are always rejected regardless of this flag. Explicit `@{...}`
 * references (including `recon.MMYY.cell:A1` resolved by `statementsCalc.js`)
 * are passed through to `resolveMetricFn`.
 *
 * `resolveMetricFn(refKey, visiting)` may return:
 *   - a number / string / boolean
 *   - `null` / `undefined` (treated as `0` in numeric expressions)
 *   - a `{ value, formula }` object or a nested formula string starting with `=`
 *
 * @param {string} expr
 * @param {((refKey: string, visiting: Set<string>) => any) | null} [resolveMetricFn=null]
 * @param {{ visiting?: Set<string>, strictNoSheetCoords?: boolean }} [options={}]
 */
export function evaluateSemanticFormula(expr, resolveMetricFn = null, options = {}) {
  const raw = String(expr ?? "").trim();
  if (!raw) return { ok: true, value: 0, refsEvaluated: [] };
  if (raw.length > MAX_FORMULA_LENGTH) {
    return { ok: false, error: "FORMULA_TOO_LONG", value: null };
  }

  const stripped = raw.startsWith("=") ? raw.slice(1).trim() : raw;
  if (!stripped) return { ok: true, value: 0, refsEvaluated: [] };

  const tokRes = tokenizeSemanticExpr_(stripped);
  if (!tokRes.ok) {
    return { ok: false, error: tokRes.error, value: null };
  }

  const tokens = tokRes.tokens;
  const visiting = options.visiting instanceof Set ? options.visiting : new Set();
  // Bare A1 sheet coords are always rejected by tokenizeSemanticExpr_; reading the flag preserves the caller option contract.
  void options.strictNoSheetCoords;
  const refsEvaluated = [];
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const next = () => tokens[pos++] || null;

  const resolveRefValue = (refKey) => {
    const cashRangeMatch = refKey.match(/^cash\.(primary|secondary)\.([a-z0-9_]+)\.\.([a-z0-9_]+):(\d{4}-\d{2})$/);
    if (cashRangeMatch) {
      const [, section, startKey, endKey, ym] = cashRangeMatch;
      const rStart = SEMANTIC_TO_CASH_ROW.get(`${section}.${startKey}`);
      const rEnd = SEMANTIC_TO_CASH_ROW.get(`${section}.${endKey}`);
      if (!rStart || !rEnd || rStart > rEnd) return 0;
      const items = (CASH_LINE_ORDER_BY_SECTION[section] || []).filter(
        (it) => it.rowNum >= rStart && it.rowNum <= rEnd
      );
      let sum = 0;
      for (const it of items) {
        sum += toEvalNum_(resolveRefValue(`cash.${section}.${it.lineKey}:${ym}`));
      }
      return sum;
    }

    if (visiting.has(refKey)) {
      throw Object.assign(new Error("CYCLE_DETECTED"), { code: "CYCLE_DETECTED" });
    }
    refsEvaluated.push(refKey);
    if (typeof resolveMetricFn !== "function") return 0;

    visiting.add(refKey);
    try {
      const resolved = resolveMetricFn(refKey, visiting);
      if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
        if (typeof resolved.formula === "string" && resolved.formula.trim().startsWith("=")) {
          const sub = evaluateSemanticFormula(resolved.formula, resolveMetricFn, { visiting });
          if (!sub.ok) throw Object.assign(new Error(sub.error), { code: sub.error });
          return sub.value;
        }
        return resolved.value === undefined ? null : resolved.value;
      }
      if (typeof resolved === "string" && resolved.trim().startsWith("=")) {
        const sub = evaluateSemanticFormula(resolved, resolveMetricFn, { visiting });
        if (!sub.ok) throw Object.assign(new Error(sub.error), { code: sub.error });
        return sub.value;
      }
      return resolved === undefined ? null : resolved;
    } finally {
      visiting.delete(refKey);
    }
  };

  const callFunction = (name, argNodes, depth) => {
    const evalArg = (node) => evalAst(node, depth + 1);
    switch (name) {
      case "SUM":
        return argNodes.reduce((sum, n) => sum + toEvalNum_(evalArg(n)), 0);
      case "AVERAGE":
      case "AVG": {
        if (argNodes.length === 0) return 0;
        const vals = [];
        for (const n of argNodes) {
          const v = evalArg(n);
          if (v === null || v === undefined || v === "") continue;
          vals.push(toEvalNum_(v));
        }
        if (vals.length === 0) return 0;
        const total = vals.reduce((sum, x) => sum + x, 0);
        return total / vals.length;
      }
      case "ROUND": {
        const num = toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        const digits = Math.trunc(toEvalNum_(argNodes[1] ? evalArg(argNodes[1]) : 0));
        if (!Number.isFinite(num) || num === 0) return 0;
        const sign = num < 0 ? -1 : 1;
        const absNum = Math.abs(num);
        if (Math.abs(digits) <= 12) {
          const shifted = Number(`${absNum}e${digits}`);
          if (Number.isFinite(shifted)) {
            const rounded = Number(`${Math.round(shifted)}e${-digits}`);
            if (Number.isFinite(rounded)) return rounded === 0 ? 0 : sign * rounded;
          }
        }
        const factor = Math.pow(10, digits);
        if (!Number.isFinite(factor) || factor === 0) return num;
        return sign * (Math.round(absNum * factor) / factor);
      }
      case "ROUNDUP": {
        const num = toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        const digits = Math.trunc(toEvalNum_(argNodes[1] ? evalArg(argNodes[1]) : 0));
        const factor = Math.pow(10, digits);
        return (num >= 0 ? Math.ceil(num * factor) : Math.floor(num * factor)) / factor;
      }
      case "ROUNDDOWN": {
        const num = toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        const digits = Math.trunc(toEvalNum_(argNodes[1] ? evalArg(argNodes[1]) : 0));
        const factor = Math.pow(10, digits);
        return Math.trunc(num * factor) / factor;
      }
      case "MAX": {
        if (argNodes.length === 0) return 0;
        return Math.max(...argNodes.map((n) => toEvalNum_(evalArg(n))));
      }
      case "MIN": {
        if (argNodes.length === 0) return 0;
        return Math.min(...argNodes.map((n) => toEvalNum_(evalArg(n))));
      }
      case "ABS":
        return Math.abs(toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 0));
      case "IF": {
        const cond = argNodes[0] ? isEvalTruthy_(evalArg(argNodes[0])) : false;
        if (cond) return argNodes[1] ? evalArg(argNodes[1]) : true;
        return argNodes[2] ? evalArg(argNodes[2]) : false;
      }
      case "IFERROR": {
        try {
          return argNodes[0] ? evalArg(argNodes[0]) : 0;
        } catch (err) {
          if (err?.code === "CYCLE_DETECTED") throw err;
          return argNodes[1] ? evalArg(argNodes[1]) : 0;
        }
      }
      case "AND":
        return argNodes.every((n) => isEvalTruthy_(evalArg(n)));
      case "OR":
        return argNodes.some((n) => isEvalTruthy_(evalArg(n)));
      case "NOT":
        return !(argNodes[0] ? isEvalTruthy_(evalArg(argNodes[0])) : false);
      case "ISNUMBER": {
        const v = argNodes[0] ? evalArg(argNodes[0]) : null;
        return typeof v === "number" && Number.isFinite(v);
      }
      case "ISBLANK": {
        const v = argNodes[0] ? evalArg(argNodes[0]) : "";
        return v === null || v === undefined || v === "";
      }
      case "IFNA": {
        try {
          const val = argNodes[0] ? evalArg(argNodes[0]) : 0;
          if (typeof val === "string" && val.trim().toUpperCase() === "#N/A") {
            return argNodes[1] ? evalArg(argNodes[1]) : 0;
          }
          return val;
        } catch (err) {
          if (err?.code === "CYCLE_DETECTED") throw err;
          return argNodes[1] ? evalArg(argNodes[1]) : 0;
        }
      }
      case "EOMONTH": {
        const start = argNodes[0] ? evalArg(argNodes[0]) : 0;
        const off = argNodes[1] ? evalArg(argNodes[1]) : 0;
        return eomonthFormulaSerial_(start, off);
      }
      case "EDATE": {
        const start = argNodes[0] ? evalArg(argNodes[0]) : 0;
        const off = argNodes[1] ? evalArg(argNodes[1]) : 0;
        return edateFormulaSerial_(start, off);
      }
      case "DATE": {
        const y = Math.trunc(toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 1900));
        const m = Math.trunc(toEvalNum_(argNodes[1] ? evalArg(argNodes[1]) : 1));
        const d = Math.trunc(toEvalNum_(argNodes[2] ? evalArg(argNodes[2]) : 1));
        const yr = y >= 0 && y < 1900 ? 1900 + y : y;
        return datePartsToSerial_(yr, m - 1, d);
      }
      case "YEAR": {
        const ser = parseFormulaDateSerial_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        if (ser === null) return 1900;
        return serialToUtcDate_(ser).getUTCFullYear();
      }
      case "MONTH": {
        const ser = parseFormulaDateSerial_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        if (ser === null) return 1;
        return serialToUtcDate_(ser).getUTCMonth() + 1;
      }
      case "DAY": {
        const ser = parseFormulaDateSerial_(argNodes[0] ? evalArg(argNodes[0]) : 0);
        if (ser === null) return 1;
        return serialToUtcDate_(ser).getUTCDate();
      }
      case "TODAY": {
        const nowStr = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
        return parseFormulaDateSerial_(nowStr) || 0;
      }
      case "CONCAT":
      case "CONCATENATE":
        return argNodes.map((n) => toConcatString_(evalArg(n))).join("");
      case "N":
        return toEvalNum_(argNodes[0] ? evalArg(argNodes[0]) : 0);
      default:
        throw Object.assign(new Error(`UNSUPPORTED_FN:${name}`), { code: `UNSUPPORTED_FN:${name}` });
    }
  };

  // Parse into lightweight AST first so IF / IFERROR can short-circuit cleanly
  const parseCompare = (depth) => {
    if (depth > MAX_AST_DEPTH) throw Object.assign(new Error("MAX_DEPTH_EXCEEDED"), { code: "MAX_DEPTH_EXCEEDED" });
    let left = parseConcat(depth + 1);
    while (peek()?.type === "OP" && ["=", "<>", "<", "<=", ">", ">="].includes(String(peek().value))) {
      const op = next().value;
      const right = parseConcat(depth + 1);
      left = { type: "CMP", op, left, right };
    }
    return left;
  };

  const parseConcat = (depth) => {
    let left = parseAddSub(depth + 1);
    while (peek()?.type === "OP" && peek().value === "&") {
      next();
      const right = parseAddSub(depth + 1);
      left = { type: "CONCAT", left, right };
    }
    return left;
  };

  const parseAddSub = (depth) => {
    let left = parseMulDiv(depth + 1);
    while (peek()?.type === "OP" && (peek().value === "+" || peek().value === "-")) {
      const op = next().value;
      const right = parseMulDiv(depth + 1);
      left = { type: "BIN", op, left, right };
    }
    return left;
  };

  const parseMulDiv = (depth) => {
    let left = parsePow(depth + 1);
    while (peek()?.type === "OP" && (peek().value === "*" || peek().value === "/")) {
      const op = next().value;
      const right = parsePow(depth + 1);
      left = { type: "BIN", op, left, right };
    }
    return left;
  };

  const parsePow = (depth) => {
    let left = parseUnary(depth + 1);
    while (peek()?.type === "OP" && peek().value === "^") {
      next();
      const right = parseUnary(depth + 1);
      left = { type: "BIN", op: "^", left, right };
    }
    return left;
  };

  const parseUnary = (depth) => {
    if (depth > MAX_AST_DEPTH) throw Object.assign(new Error("MAX_DEPTH_EXCEEDED"), { code: "MAX_DEPTH_EXCEEDED" });
    if (peek()?.type === "OP" && (peek().value === "+" || peek().value === "-")) {
      const op = next().value;
      const arg = parseUnary(depth + 1);
      return { type: "UNARY", op, arg };
    }
    return parsePostfix(depth + 1);
  };

  const parsePostfix = (depth) => {
    let node = parsePrimary(depth + 1);
    while (peek()?.type === "PCT") {
      next();
      node = { type: "PCT", arg: node };
    }
    return node;
  };

  const parsePrimary = (depth) => {
    if (depth > MAX_AST_DEPTH) throw Object.assign(new Error("MAX_DEPTH_EXCEEDED"), { code: "MAX_DEPTH_EXCEEDED" });
    const tok = peek();
    if (!tok) throw Object.assign(new Error("UNEXPECTED_EOF"), { code: "UNEXPECTED_EOF" });

    if (tok.type === "NUM" || tok.type === "STR" || tok.type === "BOOL") {
      next();
      return { type: "LIT", value: tok.value };
    }
    if (tok.type === "REF") {
      next();
      return { type: "REF", refKey: tok.value };
    }
    if (tok.type === "(") {
      next();
      const inner = parseCompare(depth + 1);
      if (peek()?.type !== ")") throw Object.assign(new Error("MISSING_RPAREN"), { code: "MISSING_RPAREN" });
      next();
      return inner;
    }
    if (tok.type === "IDENT") {
      const name = next().value;
      if (peek()?.type !== "(") {
        throw Object.assign(new Error(`UNKNOWN_IDENT:${name}`), { code: `UNKNOWN_IDENT:${name}` });
      }
      next(); // (
      const args = [];
      if (peek()?.type !== ")") {
        while (true) {
          const nextTok = peek();
          if (nextTok?.type === "," || nextTok?.type === ")") {
            args.push({ type: "LIT", value: null });
          } else {
            args.push(parseCompare(depth + 1));
          }
          if (peek()?.type === ",") {
            next();
            if (peek()?.type === ")") {
              args.push({ type: "LIT", value: null });
              break;
            }
            continue;
          }
          break;
        }
      }
      if (peek()?.type !== ")") throw Object.assign(new Error("MISSING_RPAREN"), { code: "MISSING_RPAREN" });
      next();
      return { type: "CALL", name, args };
    }
    throw Object.assign(new Error(`UNEXPECTED_TOKEN:${tok.type}`), { code: `UNEXPECTED_TOKEN:${tok.type}` });
  };

  const evalAst = (node, depth = 0) => {
    if (depth > MAX_AST_DEPTH) throw Object.assign(new Error("MAX_DEPTH_EXCEEDED"), { code: "MAX_DEPTH_EXCEEDED" });
    switch (node.type) {
      case "LIT":
        return node.value;
      case "REF":
        return resolveRefValue(node.refKey);
      case "UNARY": {
        const v = toEvalNum_(evalAst(node.arg, depth + 1));
        return node.op === "-" ? -v : v;
      }
      case "PCT":
        return toEvalNum_(evalAst(node.arg, depth + 1)) / 100;
      case "CONCAT":
        return toConcatString_(evalAst(node.left, depth + 1)) + toConcatString_(evalAst(node.right, depth + 1));
      case "CMP": {
        const cmp = compareValues_(evalAst(node.left, depth + 1), evalAst(node.right, depth + 1));
        if (node.op === "=") return cmp === 0;
        if (node.op === "<>") return cmp !== 0;
        if (node.op === "<") return cmp < 0;
        if (node.op === "<=") return cmp <= 0;
        if (node.op === ">") return cmp > 0;
        if (node.op === ">=") return cmp >= 0;
        return false;
      }
      case "BIN": {
        const l = toEvalNum_(evalAst(node.left, depth + 1));
        const r = toEvalNum_(evalAst(node.right, depth + 1));
        if (node.op === "+") return l + r;
        if (node.op === "-") return l - r;
        if (node.op === "*") return l * r;
        if (node.op === "/") {
          if (r === 0) throw Object.assign(new Error("DIV_BY_ZERO"), { code: "DIV_BY_ZERO" });
          return l / r;
        }
        if (node.op === "^") return Math.pow(l, r);
        return 0;
      }
      case "CALL":
        return callFunction(node.name, node.args, depth + 1);
      default:
        return 0;
    }
  };

  try {
    const ast = parseCompare(0);
    if (pos < tokens.length) {
      return { ok: false, error: `TRAILING_TOKEN:${tokens[pos]?.type}`, value: null };
    }
    const rawVal = evalAst(ast, 0);
    const val = rawVal === null || rawVal === undefined ? 0 : rawVal;
    return {
      ok: true,
      value: typeof val === "number" ? (Object.is(val, -0) ? 0 : val) : val,
      refsEvaluated: Array.from(new Set(refsEvaluated)),
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || err?.message || "EVAL_ERROR",
      value: null,
    };
  }
}
