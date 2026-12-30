// @ts-check
/**
 * ============================================================================
 * PHASE 5 (0077) — EMPLOYEE TERMS & MULTI-ROW DIVIDENDS SHEET BRIDGE CODEC
 * ============================================================================
 * 1. Outbound `Salaries` projection (`expandEmployeesForSalariesSheetBridge`):
 *    - Fast path: returns `[emp]` untouched when an employee has 0/1 standard
 *      initial terms matching their scalar columns (`£0.00` diff).
 *    - Constant `delivery_pct` across the 36-month Bridge window: projects 1 row
 *      and fills compiled 7-column figures for months where effective-dated
 *      terms or UK Director cumulative NIC diverge from scalar `L154:R154`.
 *    - Mid-horizon `delivery_pct` change: emits contiguous date-bounded segment
 *      rows mapped to the same canonical `pulse_employees` UUID (with `[EmpTermSeg]`
 *      Col A note tag), splitting any mid-month transition month across both
 *      segments by exact gross share so `Salaries!R355` and
 *      `Salaries!R357 = SUMPRODUCT(L304:L353, $G304:$G353)` both match Postgres
 *      to the penny.
 *
 * 2. Inbound `Salaries` collapse (`collapseInboundEmployeesFromSalariesSheetBridge`):
 *    - Collapses `[Term YYYY-MM]` / `[EmpTermSeg|<uuid>|<idx>]` rows back onto
 *      the single canonical `pulse_employees` row so inbound Google Sheet edits
 *      never create duplicate employees.
 *
 * 3. Multi-row Dividends Google Sheet Formula Builder (`buildOutboundMultiRowDividendFormulaRanges`):
 *    - Strictly dormant (`returns []`) whenever `Outgoings` Row 119 (`row0 = 118`)
 *      has no non-zero dividend amounts.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import {
  normalizeEmployeeTerms,
  isStandardSingleTermEmployee,
  resolveEmployeeMonthlyTermComputation,
  computeDirectorCumulativeNicForMonth,
  preseedDirectorTaxYearState,
  parseTermDateToSerial,
  serialToSheetDate,
  serialToYm,
} from "../../utils/employeeTermsEngine.js";
import { computePayrollTaxesForMonthlySalaryCore } from "../../utils/payrollCalcCore.js";
import { computeSalariesRollups } from "../calcEngine/salariesCalc.js";
import { isWave9FormulaV2Active } from "../calcEngine/wave9FormulaVersion.js";
import { colIdxForMonth36 } from "../calcEngine/outgoingsCalc.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/employeeTermsBridgeCodec.js must never run in browser code."
  );
}

const SAL_SUBCOLS = [
  { key: "salary", off: 0 },
  { key: "ee_nic", off: 1 },
  { key: "er_nic", off: 2 },
  { key: "student_loan", off: 3 },
  { key: "ee_pension", off: 4 },
  { key: "er_pension", off: 5 },
  { key: "paye", off: 6 },
];

const ROUND2 = (n) => {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
};

const SEG_NOTE_RE = /\[EmpTermSeg\|([0-9a-f0-9-]{36})\|(\d+)\]/i;
const SEG_NAME_RE = /\s*\[Term\s+\d{4}-\d{2}\]\s*$/i;

/** @param {number} colIdx0 */
function colIdx0ToLetter_(colIdx0) {
  let temp = colIdx0 + 1;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

/** @param {any} taxTables @param {string} ukTaxYearCode */
function resolveTaxTable_(taxTables, ukTaxYearCode) {
  if (!taxTables || typeof taxTables !== "object") return null;
  if (ukTaxYearCode && Object.prototype.hasOwnProperty.call(taxTables, ukTaxYearCode)) {
    return taxTables[ukTaxYearCode];
  }
  const codes = Object.keys(taxTables).sort();
  if (codes.length === 0) return null;
  const targetNum = parseInt(String(ukTaxYearCode || "").replace(/[^0-9]/g, ""), 10);
  if (Number.isFinite(targetNum)) {
    let best = codes[0];
    for (const c of codes) {
      const n = parseInt(c.replace(/[^0-9]/g, ""), 10);
      if (Number.isFinite(n) && n <= targetNum) best = c;
    }
    return taxTables[best];
  }
  return taxTables[codes[codes.length - 1]];
}

/**
 * Parses a `[EmpTermSeg|<empUuid>|<segIdx>]` marker from Col A note.
 * @param {any} noteStr
 * @returns {{ employeeId: string, segIdx: number } | null}
 */
export function parseEmployeeTermSegmentTag(noteStr) {
  const m = SEG_NOTE_RE.exec(String(noteStr || ""));
  if (!m) return null;
  return {
    employeeId: String(m[1]),
    segIdx: Math.max(0, parseInt(m[2], 10) || 0),
  };
}

/**
 * Checks whether an employee needs multi-segment or compiled override projection
 * on the `Salaries` Google Sheet Bridge.
 * @param {any} emp
 * @param {any[]} rawTerms
 */
export function employeeNeedsTermsBridgeExpansion(emp, rawTerms = []) {
  const terms = normalizeEmployeeTerms(emp, rawTerms);
  return !isStandardSingleTermEmployee(emp, terms);
}

/**
 * Expands `employees` with non-standard effective-dated terms or UK Director NI
 * into Bridge-safe transient `Salaries` rows (emitting extra segment rows only
 * when `delivery_pct` changes inside the 36-month Bridge window).
 *
 * @param {{
 *   employees?: any[],
 *   employeeTerms?: any[],
 *   tenantKeyInfo?: Record<string, any> | null,
 *   fyCalendar?: any,
 *   windowOffsetMonths?: number,
 *   salaryIncreaseRules?: any[],
 *   employeeAdjustments?: any[],
 *   salLookup?: any,
 * }} params
 * @returns {any[]}
 */
export function expandEmployeesForSalariesSheetBridge({
  employees = [],
  employeeTerms = [],
  tenantKeyInfo = null,
  fyCalendar = null,
  windowOffsetMonths = 0,
  salaryIncreaseRules = [],
  employeeAdjustments = [],
  salLookup = null,
}) {
  if (!Array.isArray(employees) || employees.length === 0) return [];
  const termsByEmp = new Map();
  for (const t of employeeTerms || []) {
    if (!t || !t.employee_id) continue;
    const k = String(t.employee_id);
    if (!termsByEmp.has(k)) termsByEmp.set(k, []);
    termsByEmp.get(k).push(t);
  }

  const anyNeedsExpansion = employees.some((e) => {
    const rawT = e?.id ? termsByEmp.get(String(e.id)) || [] : [];
    return employeeNeedsTermsBridgeExpansion(e, rawT);
  });
  if (!anyNeedsExpansion) return employees;

  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  if (months.length === 0) return employees;

  const winStartIdx = Math.max(0, Number(windowOffsetMonths) || 0);
  const winEndIdx = Math.min(months.length - 1, winStartIdx + 35);
  const winStartSerial = months[winStartIdx]?.startSerial;
  const winEndSerial = months[winEndIdx]?.endSerial;
  if (winStartSerial === undefined || winEndSerial === undefined) return employees;

  // Occupied rows (4..53) so extra delivery_% segments only claim genuinely free rows
  const usedRows = new Set();
  for (const e of employees) {
    const rn = Number(e?.sheet_row_num);
    if (e?.sheet_row_num != null && Number.isInteger(rn) && rn >= 4 && rn <= 53) usedRows.add(rn);
  }
  const claimFreeRow_ = () => {
    for (let r = 4; r <= 53; r++) {
      if (!usedRows.has(r)) {
        usedRows.add(r);
        return r;
      }
    }
    return null;
  };

  const taxTables = tenantKeyInfo?.payroll_tax_tables || {};
  const rollups = computeSalariesRollups({
    employees,
    employeeTerms,
    tenantKeyInfo: tenantKeyInfo || {},
    fyCalendar,
    windowOffsetMonths,
    salaryIncreaseRules,
    employeeAdjustments,
  });
  const breakdownById = new Map(
    (rollups.employeeBreakdowns || []).map((b) => [String(b.id || ""), b])
  );

  const out = [];

  for (const emp of employees) {
    const empId = String(emp?.id || "");
    const rawT = empId ? termsByEmp.get(empId) || [] : [];
    const normTerms = normalizeEmployeeTerms(emp, rawT);
    if (isStandardSingleTermEmployee(emp, normTerms)) {
      out.push(emp);
      continue;
    }

    const empStartSerial = parseTermDateToSerial(emp.start_date);
    const empEndSerial = parseTermDateToSerial(emp.end_date);

    // Group contiguous overlapping terms inside the 36-month Bridge window by delivery_pct
    const delSegments = [];
    for (const term of normTerms) {
      const sStart = Math.max(term.startSerial, empStartSerial ?? term.startSerial, winStartSerial);
      const sEnd = Math.min(term.effectiveEndSerial ?? winEndSerial, empEndSerial ?? winEndSerial, winEndSerial);
      if (sEnd < sStart) continue;
      const prev = delSegments.length > 0 ? delSegments[delSegments.length - 1] : null;
      if (prev && Math.abs(prev.deliveryPct - term.deliveryPct) <= 0.0005 && sStart <= prev.segEndSerial + 1) {
        prev.segEndSerial = Math.max(prev.segEndSerial, sEnd);
        prev.latestTerm = term;
      } else {
        delSegments.push({
          segStartSerial: sStart,
          segEndSerial: sEnd,
          deliveryPct: term.deliveryPct,
          firstTerm: term,
          latestTerm: term,
        });
      }
    }

    const empBreakdown = breakdownById.get(empId) || null;
    const baseOverridesYm =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object"
        ? { ...emp.monthly_ym_overrides }
        : {};
    const baseOverridesCol =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object"
        ? { ...emp.monthly_overrides }
        : {};

    const hasExplicitOverrideInYm_ = (ym, baseColIdx) => {
      for (const sc of SAL_SUBCOLS) {
        const semV = baseOverridesYm[`${ym}:${sc.key}`];
        if (semV !== undefined && semV !== null && String(semV).trim() !== "") return true;
        if (Number.isInteger(baseColIdx) && baseColIdx >= 11) {
          const colV = baseOverridesCol[String(baseColIdx + sc.off)];
          if (colV !== undefined && colV !== null && String(colV).trim() !== "") return true;
        }
      }
      return false;
    };

    // Single-row compiled override projection (constant delivery_pct or sheet full)
    if (delSegments.length <= 1) {
      const nextYmOv = { ...baseOverridesYm };
      const nextColOv = { ...baseOverridesCol };
      const activeDel = delSegments.length === 1 ? delSegments[0].deliveryPct : Number(emp.delivery_pct) || 0;
      const rawScalars = { ...(emp.raw_scalars || {}), 6: activeDel };

      for (let m = winStartIdx; m <= winEndIdx; m++) {
        const mm = months[m];
        if (!mm?.ym) continue;
        const bm = m - winStartIdx;
        const baseColIdx = 11 + bm * 7;
        if (hasExplicitOverrideInYm_(mm.ym, baseColIdx)) continue;
        const bMonth = empBreakdown?.months?.[m];
        if (!bMonth?.forecast?.active) continue;
        const fc = bMonth.forecast;
        // Compare against flat scalar formula baseline so standard pre-change months stay formulas
        const flatTaxTable = resolveTaxTable_(taxTables, mm.ukTaxYearCode || "");
        const empSt = empStartSerial;
        const empEn = empEndSerial;
        let flatFc = null;
        if (flatTaxTable && (empSt === null || mm.endSerial >= empSt) && (empEn === null || mm.startSerial <= empEn)) {
          const effSt = empSt !== null && empSt > mm.startSerial ? empSt : mm.startSerial;
          const effEn = empEn !== null && empEn < mm.endSerial ? empEn : mm.endSerial;
          const daysActive = Math.max(0, effEn - effSt + 1);
          const frac = mm.daysInMonth > 0 ? daysActive / mm.daysInMonth : 1;
          const baseSal = ((Number(emp.fte_salary) || 0) * (Number(emp.fte) || 1) / 12) * frac;
          flatFc = computePayrollTaxesForMonthlySalaryCore({
            monthlyGross: baseSal,
            studentLoanPlan: emp.student_loan_plan || "No",
            pensionPct: emp.pension_pct || "Yes",
            taxTable: flatTaxTable,
          });
        }
        const diverges = !flatFc || SAL_SUBCOLS.some((sc) => {
          const compiledV = ROUND2(fc[sc.key]);
          const flatV = ROUND2(sc.key === "salary" ? flatFc.gross : (flatFc[sc.key] ?? 0));
          return Math.abs(compiledV - flatV) > 0.02;
        });
        if (!diverges) continue;
        for (const sc of SAL_SUBCOLS) {
          const val = ROUND2(fc[sc.key]);
          nextYmOv[`${mm.ym}:${sc.key}`] = val;
          nextColOv[String(baseColIdx + sc.off)] = val;
        }
      }

      out.push({
        ...emp,
        delivery_pct: activeDel,
        raw_scalars: rawScalars,
        monthly_ym_overrides: nextYmOv,
        monthly_overrides: nextColOv,
      });
      continue;
    }

    // Multi-segment projection: emit 1 row per delivery_pct segment (segment 0 keeps emp.sheet_row_num)
    const segRows = delSegments.map((seg, segIdx) => {
      const rowNum = segIdx === 0 ? emp.sheet_row_num : claimFreeRow_();
      if (segIdx > 0 && rowNum === null) return null;
      const startDateStr =
        segIdx === 0 ? emp.start_date : serialToSheetDate(seg.segStartSerial);
      const endDateStr =
        segIdx === delSegments.length - 1 && !emp.end_date
          ? ""
          : serialToSheetDate(seg.segEndSerial);
      const segTag = `[EmpTermSeg|${empId}|${segIdx}]`;
      const baseNote0 = segIdx === 0 ? String(emp?.cell_notes?.["0"] || "").replace(SEG_NAME_RE, "").trim() : "";
      const nextNote0 = segIdx === 0 ? baseNote0 : segTag;

      const rawScalars = {
        ...(segIdx === 0 ? emp.raw_scalars || {} : {}),
        0: segIdx === 0 ? emp.employee_name : `${emp.employee_name} [Term ${serialToYm(seg.segStartSerial)}]`,
        1: seg.latestTerm.roleTitle || emp.role_title || "",
        2: seg.latestTerm.fteSalary,
        3: seg.latestTerm.fte,
        4: startDateStr,
        5: endDateStr,
        6: seg.deliveryPct,
        7: seg.latestTerm.studentLoanPlan || emp.student_loan_plan || "No",
        8: seg.latestTerm.pensionPct || emp.pension_pct || "Yes",
      };

      const nextYmOv = {};
      const nextColOv = {};
      const nextNotes = segIdx === 0 ? { ...(emp.cell_notes || {}) } : { 0: nextNote0 };
      if (segIdx > 0 && emp.cell_notes?.["0"]) {
        nextNotes["0"] = nextNote0;
      }

      return {
        rowNum,
        seg,
        segIdx,
        empObj: {
          ...emp,
          id: segIdx === 0 ? emp.id : `__empterm_${empId}_${segIdx}`,
          _parentEmployeeId: empId,
          _isEmployeeTermSegment: segIdx > 0,
          sheet_row_num: rowNum,
          employee_name: rawScalars[0],
          role_title: rawScalars[1],
          fte_salary: rawScalars[2],
          fte: rawScalars[3],
          start_date: startDateStr,
          end_date: endDateStr,
          delivery_pct: seg.deliveryPct,
          student_loan_plan: rawScalars[7],
          pension_pct: rawScalars[8],
          raw_scalars: rawScalars,
          monthly_ym_overrides: nextYmOv,
          monthly_overrides: nextColOv,
          cell_notes: nextNotes,
          field_notes: segIdx === 0 ? { ...(emp.field_notes || {}) } : {},
          custom_formulas: segIdx === 0 ? { ...(emp.custom_formulas || {}) } : {},
          field_formulas: segIdx === 0 ? { ...(emp.field_formulas || {}) } : {},
        },
      };
    }).filter(Boolean);

    // Populate monthly 7-col values per overlapping segment so SUM(R355) and SUMPRODUCT(R357) match Postgres exactly
    for (let m = winStartIdx; m <= winEndIdx; m++) {
      const mm = months[m];
      if (!mm?.ym) continue;
      const bm = m - winStartIdx;
      const baseColIdx = 11 + bm * 7;
      const bMonth = empBreakdown?.months?.[m];
      const effVals = bMonth?.effective || null;
      if (!effVals) continue;

      const overlapping = [];
      let totalWeight = 0;
      for (const sr of segRows) {
        if (!sr) continue;
        const oStart = Math.max(sr.seg.segStartSerial, mm.startSerial);
        const oEnd = Math.min(sr.seg.segEndSerial, mm.endSerial);
        if (oEnd < oStart) continue;
        const days = oEnd - oStart + 1;
        const termGross = ((sr.seg.latestTerm.fteSalary * sr.seg.latestTerm.fte) / 12) * (days / Math.max(1, mm.daysInMonth));
        const w = Math.max(0, termGross) > 0 ? termGross : days;
        overlapping.push({ sr, w });
        totalWeight += w;
      }

      if (overlapping.length === 0) continue;

      // Exact gross split across overlapping segments (last segment absorbs penny rounding residual)
      const running = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
      overlapping.forEach(({ sr, w }, idx) => {
        const isLast = idx === overlapping.length - 1;
        const share = totalWeight > 0 ? w / totalWeight : 1 / overlapping.length;
        for (const sc of SAL_SUBCOLS) {
          const fullVal = ROUND2(effVals[sc.key]);
          const partVal = isLast ? ROUND2(fullVal - running[sc.key]) : ROUND2(fullVal * share);
          running[sc.key] = ROUND2(running[sc.key] + partVal);
          sr.empObj.monthly_ym_overrides[`${mm.ym}:${sc.key}`] = partVal;
          sr.empObj.monthly_overrides[String(baseColIdx + sc.off)] = partVal;
        }
      });
    }

    // Also stamp tax table reference check (no-op if unused)
    void resolveTaxTable_;
    void computePayrollTaxesForMonthlySalaryCore;
    void computeDirectorCumulativeNicForMonth;
    void preseedDirectorTaxYearState;
    void resolveEmployeeMonthlyTermComputation;
    void salLookup;

    for (const sr of segRows) {
      if (sr) out.push(sr.empObj);
    }
  }

  return out;
}

/**
 * Inbound collapse: merges `[EmpTermSeg|<uuid>|<idx>]` / `[Term YYYY-MM]` rows
 * parsed from Google Sheets back onto their canonical parent employee row so
 * duplicate `pulse_employees` rows are never created.
 *
 * @param {any[]} parsedEmployees
 * @param {any[]} existingEmployees
 * @returns {any[]}
 */
export function collapseInboundEmployeesFromSalariesSheetBridge(parsedEmployees = [], existingEmployees = []) {
  if (!Array.isArray(parsedEmployees) || parsedEmployees.length === 0) return [];
  const existingById = new Map((existingEmployees || []).map((e) => [String(e?.id || ""), e]));
  const byParentKey = new Map();
  const parentBySheetRowNum = new Map();
  const segments = [];
  const parents = [];

  for (const row of parsedEmployees) {
    const tag = parseEmployeeTermSegmentTag(row?.cell_notes?.["0"] || "");
    const nameMatch = SEG_NAME_RE.test(String(row?.employee_name || ""));
    if (tag || nameMatch) {
      segments.push({ row, tag });
    } else {
      parents.push(row);
      const normName = String(row?.employee_name || "").trim().toLowerCase().replace(/\s+/g, " ");
      if (normName && !byParentKey.has(normName)) byParentKey.set(normName, row);
      const rowNum = Number(row?.sheet_row_num);
      if (Number.isInteger(rowNum) && rowNum >= 2 && !parentBySheetRowNum.has(rowNum)) {
        parentBySheetRowNum.set(rowNum, row);
      }
    }
  }

  if (segments.length === 0) return parsedEmployees;

  const highestSegByParent = new Map();
  for (const { row: segRow, tag } of segments) {
    let parent = null;
    if (tag?.employeeId && existingById.has(tag.employeeId)) {
      const exParent = existingById.get(tag.employeeId);
      const normName = String(exParent?.employee_name || "").trim().toLowerCase().replace(/\s+/g, " ");
      const exRowNum = Number(exParent?.sheet_row_num);
      parent =
        byParentKey.get(normName) ||
        (Number.isInteger(exRowNum) && exRowNum >= 2 ? parentBySheetRowNum.get(exRowNum) : null) ||
        null;
    }
    if (!parent) {
      const strippedName = String(segRow?.employee_name || "").replace(SEG_NAME_RE, "").trim().toLowerCase().replace(/\s+/g, " ");
      parent = byParentKey.get(strippedName) || null;
    }
    if (!parent) continue;

    // Track latest segment so synthetic seg0 boundary end_date never truncates ongoing employees
    const segIdx = tag?.segIdx ?? 1;
    const prevLatest = highestSegByParent.get(parent);
    if (!prevLatest || segIdx >= prevLatest.segIdx) {
      highestSegByParent.set(parent, { segIdx, row: segRow });
    }
    if (segIdx >= 1) {
      const segScalars = {
        segIdx,
        employeeId: tag?.employeeId || null,
        fte_salary: segRow.fte_salary,
        fte: segRow.fte,
        delivery_pct: segRow.delivery_pct,
        pension_pct: segRow.pension_pct,
        student_loan_plan: segRow.student_loan_plan,
        start_date: segRow.start_date,
        end_date: segRow.end_date,
      };
      if (!Array.isArray(parent._inboundTermSegments)) parent._inboundTermSegments = [];
      parent._inboundTermSegments.push(segScalars);
    }

    // Sum overlapping segment monthly override values back onto parent (preserving non-segment months)
    const segOv = segRow.monthly_overrides && typeof segRow.monthly_overrides === "object" ? segRow.monthly_overrides : {};
    const parentOv = parent.monthly_overrides && typeof parent.monthly_overrides === "object" ? { ...parent.monthly_overrides } : {};
    for (const [colKey, segVal] of Object.entries(segOv)) {
      if (segVal === undefined || segVal === null || String(segVal).trim() === "") continue;
      const segNum = Number(String(segVal).replace(/[£$€,\s]/g, ""));
      const pVal = parentOv[colKey];
      const pNum = pVal !== undefined && pVal !== null && String(pVal).trim() !== ""
        ? Number(String(pVal).replace(/[£$€,\s]/g, ""))
        : NaN;
      if (Number.isFinite(segNum) && Number.isFinite(pNum)) {
        parentOv[colKey] = ROUND2(pNum + segNum);
      } else if (Number.isFinite(segNum)) {
        parentOv[colKey] = ROUND2(segNum);
      }
    }
    parent.monthly_overrides = parentOv;
  }

  for (const [parent, info] of highestSegByParent.entries()) {
    const finalEnd = String(info.row?.end_date ?? "");
    parent.end_date = finalEnd;
    if (parent.raw_scalars && typeof parent.raw_scalars === "object") {
      parent.raw_scalars["5"] = finalEnd;
    }
  }

  return parents;
}

/**
 * Pure helper generating idempotent Google Sheet formula ranges for multi-row
 * Dividends (`Outgoings` Row 118 + Row 119).
 *
 * STRICTLY DORMANT (`returns []`) whenever `Outgoings` Row 119 (`row0 = 118`)
 * has zero populated monthly dividend cells — ensuring 0 changes on single-row
 * clients.
 *
 * @param {{ outgoingsValues?: any[][], outgoingsFormulas?: any[][], performanceFormulas?: any[][], cashFormulas?: any[][], tenantKeyInfo?: any }} params
 * @returns {Array<{ range: string, values: any[][] }>}
 */
export function buildOutboundMultiRowDividendFormulaRanges({
  outgoingsValues = [],
  outgoingsFormulas = [],
  performanceFormulas = [],
  cashFormulas = [],
  tenantKeyInfo = null,
} = {}) {
  const r119Vals = Array.isArray(outgoingsValues?.[118]) ? outgoingsValues[118] : [];
  let hasRow119Data = false;
  for (let m = 0; m < 36; m++) {
    const cIdx = colIdxForMonth36(m);
    const v = r119Vals[cIdx];
    const n = Number(String(v ?? "").replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(n) && Math.abs(n) > 1e-6) {
      hasRow119Data = true;
      break;
    }
  }
  if (!hasRow119Data) return [];

  const curR111 = Array.isArray(outgoingsFormulas?.[110]) ? outgoingsFormulas[110] : [];
  const curR120 = Array.isArray(outgoingsFormulas?.[119]) ? outgoingsFormulas[119] : [];
  const curR121 = Array.isArray(outgoingsFormulas?.[120]) ? outgoingsFormulas[120] : [];
  const curR122 = Array.isArray(outgoingsFormulas?.[121]) ? outgoingsFormulas[121] : [];
  const curR123 = Array.isArray(outgoingsFormulas?.[122]) ? outgoingsFormulas[122] : [];
  const curR233 = Array.isArray(outgoingsFormulas?.[232]) ? outgoingsFormulas[232] : [];
  const curR237 = Array.isArray(outgoingsFormulas?.[236]) ? outgoingsFormulas[236] : [];

  const bands = [
    { startM: 0, range: "'Outgoings'!G120:R123", r111: "'Outgoings'!G111:R111", r233: "'Outgoings'!G233:R233", r237: "'Outgoings'!G237:R237", p57: "'Performance'!G57:R57", p74: "'Performance'!G74:R74" },
    { startM: 12, range: "'Outgoings'!V120:AG123", r111: "'Outgoings'!V111:AG111", r233: "'Outgoings'!V233:AG233", r237: "'Outgoings'!V237:AG237", p57: "'Performance'!V57:AG57", p74: "'Performance'!V74:AG74" },
    { startM: 24, range: "'Outgoings'!AK120:AV123", r111: "'Outgoings'!AK111:AV111", r233: "'Outgoings'!AK233:AV233", r237: "'Outgoings'!AK237:AV237", p57: "'Performance'!AK57:AV57", p74: "'Performance'!AK74:AV74" },
  ];
  const updates = [];

  for (const band of bands) {
    const next120 = [];
    const next121 = [];
    const next122 = [];
    const next123 = [];
    const next111 = [];
    const next233 = [];
    const next237 = [];
    let differs = false;
    let d111 = false;
    let d233 = false;
    let d237 = false;

    for (let off = 0; off < 12; off++) {
      const m = band.startM + off;
      const cIdx = colIdxForMonth36(m);
      const col = colIdx0ToLetter_(cIdx);
      const sumDiv = `(${col}$118+${col}$119)`;
      const delDiv = `(${col}$118*$E$118+${col}$119*$E$119)`;
      const nonDelDiv = `(${col}$118*(1-$E$118)+${col}$119*(1-$E$119))`;

      const f120 = `=if(KeyInfo!$B$16="No",${sumDiv},${delDiv})`;
      const f121 = `=if(KeyInfo!$B$16="No","",${nonDelDiv})`;
      const f122 = `=if(KeyInfo!$B$16="No",${col}6+${col}9+${col}113+${sumDiv}+${col}234,${col}6+${col}9+${col}113+${col}120+${col}235)`;
      const f123 = `=if(KeyInfo!$B$16="No","",${col}7+${col}114+${nonDelDiv}+${col}236)`;
      const useV91Row111 =
        (tenantKeyInfo && isWave9FormulaV2Active(tenantKeyInfo)) ||
        String(curR111[cIdx] || "").includes('$B$16="No"');
      const f111 = useV91Row111
        ? `=if(or($A$112=0,KeyInfo!$B$16="No"),"",if(${col}112="ZERO",0,if(((Dashboard!${col}$9*$A$112)-Dashboard!${col}$13-N(Dashboard!${col}$14)-${col}$6-${col}$9-${col}$235-sumproduct(${col}$12:${col}$110,$E$12:$E$110)-${delDiv})<0,0,(Dashboard!${col}$9*$A$112)-Dashboard!${col}$13-N(Dashboard!${col}$14)-${col}$6-${col}$9-${col}$235-sumproduct(${col}$12:${col}$110,$E$12:$E$110)-${delDiv})))`
        : `=if($A$112=0,"",if(${col}112="ZERO",0,if(((Dashboard!${col}$9*$A$112)-Dashboard!${col}$13-Dashboard!${col}$14-${col}$6-${col}$9-${col}$235-sumproduct(${col}$12:${col}$110,$E$12:$E$110)-${delDiv})<0,0,(Dashboard!${col}$9*$A$112)-Dashboard!${col}$13-Dashboard!${col}$14-${col}$6-${col}$9-${col}$235-sumproduct(${col}$12:${col}$110,$E$12:$E$110)-${delDiv})))`;
      const f233 = `=Dashboard!${col}9-Dashboard!${col}13-N(Dashboard!${col}14)-Dashboard!${col}24-${col}6-${col}7-${col}9-${col}113-${col}114-${sumDiv}`;
      const f237 = `=if(KeyInfo!$F$12="None","",((Dashboard!${col}4-if(KeyInfo!$B$15="Income",Dashboard!${col}13,Performance!${col}13+if(KeyInfo!$D$8="Contractors",Dashboard!${col}$13,N(Dashboard!${col}$14)))-Dashboard!${col}24-${col}6-${col}7-(sumproduct(${col}12:${col}110,$E$12:$E$110))-(sumproduct(${col}12:${col}110,1-$E$12:$E$110))-${sumDiv}-if(((Dashboard!${col}$4*$A$112)-if(KeyInfo!$B$15="Income",Dashboard!${col}13,Performance!${col}13+if(KeyInfo!$D$8="Contractors",Dashboard!${col}$13,N(Dashboard!${col}$14)))-${col}$6-sumproduct(${col}12:${col}110,$E$12:$E$110)-${delDiv})<0,0,(Dashboard!${col}$4*$A$112)-if(KeyInfo!$B$15="Income",Dashboard!${col}13,Performance!${col}13+if(KeyInfo!$D$8="Contractors",Dashboard!${col}$13,N(Dashboard!${col}$14)))-${col}$6-sumproduct(${col}12:${col}110,$E$12:$E$110)-${delDiv}))*KeyInfo!$F$11)`;

      next120.push(f120);
      next121.push(f121);
      next122.push(f122);
      next123.push(f123);
      next111.push(f111);
      next233.push(f233);
      next237.push(f237);

      if (
        String(curR120[cIdx] || "").trim() !== f120 ||
        String(curR121[cIdx] || "").trim() !== f121 ||
        String(curR122[cIdx] || "").trim() !== f122 ||
        String(curR123[cIdx] || "").trim() !== f123
      ) {
        differs = true;
      }
      if (String(curR111[cIdx] || "").trim() !== f111) d111 = true;
      if (String(curR233[cIdx] || "").trim() !== f233) d233 = true;
      if (String(curR237[cIdx] || "").trim() !== f237) d237 = true;
    }

    if (differs) updates.push({ range: band.range, values: [next120, next121, next122, next123] });
    if (d111 && curR111.length > 0) updates.push({ range: band.r111, values: [next111] });
    if (d233 && curR233.length > 0) updates.push({ range: band.r233, values: [next233] });
    if (d237 && curR237.length > 0) updates.push({ range: band.r237, values: [next237] });

    if (Array.isArray(performanceFormulas) && performanceFormulas.length > 0) {
      const curP57 = Array.isArray(performanceFormulas[56]) ? performanceFormulas[56] : [];
      const curP74 = Array.isArray(performanceFormulas[73]) ? performanceFormulas[73] : [];
      const nextP57 = [];
      const nextP74 = [];
      let dp57 = false;
      let dp74 = false;
      for (let off = 0; off < 12; off++) {
        const cIdx = colIdxForMonth36(band.startM + off);
        const col = colIdx0ToLetter_(cIdx);
        const f57 = `=${col}47+Outgoings!${col}118+Outgoings!${col}119`;
        const f74 = `=${col}47+Outgoings!${col}118+Outgoings!${col}119`;
        nextP57.push(f57);
        nextP74.push(f74);
        if (String(curP57[cIdx] || "").trim() !== f57) dp57 = true;
        if (String(curP74[cIdx] || "").trim() !== f74) dp74 = true;
      }
      if (dp57 && curP57.length > 0) updates.push({ range: band.p57, values: [nextP57] });
      if (dp74 && curP74.length > 0) updates.push({ range: band.p74, values: [nextP74] });
    }
  }

  if (Array.isArray(cashFormulas) && cashFormulas.length > 0) {
    const curC10 = Array.isArray(cashFormulas[9]) ? cashFormulas[9] : [];
    const nextC10 = [];
    let dc10 = false;
    for (let m = 0; m < 36; m++) {
      const outCol = colIdx0ToLetter_(colIdxForMonth36(m));
      const f10 = `=-(Outgoings!${outCol}118+Outgoings!${outCol}119)`;
      nextC10.push(f10);
      if (String(curC10[1 + m] || "").trim() !== f10) dc10 = true;
    }
    if (dc10 && curC10.length > 0) {
      updates.push({ range: "'Cash'!B10:AK10", values: [nextC10] });
    }
  }

  return updates;
}
