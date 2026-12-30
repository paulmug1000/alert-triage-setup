/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): GOOGLE SHEET BRIDGE WINDOW SERVICE
 * ============================================================================
 * Manages the sliding 3-FY Google Sheet Bridge window (`sheet_fy_start_date`,
 * written to `KeyInfo!B2`) relative to Pulse's continuous multi-year origin
 * (`fy_start_date`), including:
 *   - `shiftSheetMonthlyFormulaForWindow`: shifts column coordinates cleanly and
 *     flags references that fall outside the 36-month / 3-FY Sheet window
 *   - `getClientHorizonSummary`: summarizes Pulse & Sheet FY calendars
 *   - `previewRollClientSheetWindow`: read-only dry-run impact & cash carryover preview
 *   - `executeRollClientSheetWindow`: locked, dry-run-by-default rollover that
 *     flushes inbound Sheet edits, backfills YYYY-MM keys, carries closing cash
 *     into `Cash!R4`, advances `sheet_fy_start_date`, recalculates, and pushes
 *     the new 3-FY window out to the paired Client Google Sheet.
 *
 * Strictly server-only (`AGENTS.md` Rules 14, 15, 17).
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { deriveCalendarFyLabelFromEndYm } from "../../utils/fyLabelHelper.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  colLetterToIdx0,
  colIdx0ToLetter,
} from "../masterEngineCore.js";
import {
  computeFyCalendar,
  computeDualFyCalendars,
  computeDerivedKeyInfoFields,
  checkHorizonSchemaStatus,
  loadTenantKeyInfo,
  upsertTenantKeyInfo,
} from "../tenantKeyInfoService.js";
import {
  loadPureRelationalInputs,
  recalculateClientPureRelational,
  computeClientRollingHorizonModel,
} from "../calcEngine/pureRelationalCalcEngine.js";
import {
  MONTHLY_48_COLS,
  OUTGOINGS_TOTAL_COLS,
  convertColMapToYmMap,
  convertYmMapToColMap,
  convertSalariesColMapToSemanticMap,
  convertSalariesSemanticMapToColMap,
  isCanonicalPositionalMonthlyFormula,
  splitEntityFormulasAndNotes,
  buildClientHeaderYmLookups,
} from "../phase8BridgeLayoutService.js";
import {
  isBudgetPerFyEnabled,
  isBudgetSalaryTemplateFormula,
  isPerFyBudgetSection,
} from "../../utils/budgetCalcHelper.js";
import { loadTenantFinancialTabMeta, patchTenantFinancialTabMeta } from "../stage6SchemaStatus.js";
import { compileA1FormulaToSemantic } from "../semanticFormulaService.js";
import { isCanonicalCashBlueprintFormula } from "../calcEngine/statementsCalc.js";
import {
  acquireRedisBridgeLock_,
  releaseRedisBridgeLock_,
  runWithBridgeLockHeldContext,
  isBridgeLockHeldInContext,
  normalizeKey_,
  checkAndSyncClientSheetBridge,
  pushSupabaseClientToSheet,
} from "../clientSheetBridgeService.js";
import { redisClient } from "../redisClient.js";
import { logPmaActivity } from "../pmaLogger.js";

async function acquireRolloverBridgeLock_(clientName, { failClosed = true, ttlSecs = 180, maxWaitMs = 30000 } = {}) {
  const key = normalizeKey_(clientName);
  if (!key || isBridgeLockHeldInContext(clientName)) {
    return { token: "inherited-context", release: async () => {} };
  }
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  let token = null;
  while (true) {
    token = await acquireRedisBridgeLock_(key, ttlSecs, { failClosed });
    if (token) break;
    if (failClosed && !redisClient?.isOpen) break;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!token && (redisClient?.isOpen || failClosed)) {
    const busyErr = new Error(
      !redisClient?.isOpen
        ? `Sheet Bridge lock unavailable (Redis offline) for "${clientName}"; aborting to prevent concurrent sheet corruption.`
        : `Sheet Bridge lock busy for "${clientName}"; please retry in a moment.`
    );
    /** @type {any} */ (busyErr).statusCode = 409;
    /** @type {any} */ (busyErr).code = "BRIDGE_LOCK_BUSY";
    throw busyErr;
  }
  let released = false;
  return {
    token,
    release: async () => {
      if (released) return;
      released = true;
      if (token && token !== "no-redis" && token !== "inherited-context") {
        await releaseRedisBridgeLock_(key, token);
      }
    },
  };
}

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeWindowService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const THREE_BAND_TABS = new Set([
  "Outgoings",
  "OutgNotes",
  "NBtoFind",
  "Budget",
  "Performance",
  "Dashboard",
  "GPbyPL",
  "VAT",
]);
const CASH_SHEET_MONTH_COLS = 36; // B (1) .. AK (36)
const MONTHS_PER_YEAR = 12;
const SALARIES_SUBCOL_KEYS_WIN = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];
const PERF_EDITABLE_ROW_NUMS = [2, 8, 9, 16, 17, 24, 25, 32, 42, 55, 72];
const PERF_MANUAL_VALUE_ROW_NUMS = [8, 9, 16, 17, 24, 25, 32, 42];
const BUDGET_PER_FY_EXTRA_SCALAR_COLS = new Set([20, 35, 67, 68, 69, 70, 72, 73, 74, 75]);
const BUDGET_FIELD_TO_BASE_COL = new Map([
  ["name", 0],
  ["equiv_or_pct", 1],
  ["start_date", 2],
  ["end_date", 3],
  ["delivery_pct", 4],
]);
const OUTGOING_FIELD_TO_BASE_COL = new Map([
  ["name", 0],
  ["vat_applicable", 1],
  ["invoice_timing", 2],
  ["payment_timing", 3],
  ["delivery_pct", 4],
  ["extra_col_5", 5],
]);
const SALARIES_FIELD_TO_BASE_COL = new Map([
  ["employee_name", 0],
  ["role_title", 1],
  ["fte_salary", 2],
  ["fte", 3],
  ["start_date", 4],
  ["end_date", 5],
  ["delivery_pct", 6],
  ["student_loan_plan", 7],
  ["pension_pct", 8],
]);
const NBTF_KEY_TO_ROW0 = {
  manual_revenue_targets: 2,
  manual_direct_costs: 4,
  total_income_targets: 9,
  budget_targets: 11,
  dc_calc_row: 19,
  use_nb_flags: 24,
};

function monthsDiffBetweenIsoDates_(fromIso, toIso) {
  const f = computeFyCalendar(fromIso, { fyCount: 1 });
  const t = computeFyCalendar(toIso, { fyCount: 1 });
  if (!f || !t) return null;
  return (t.fyStartYear - f.fyStartYear) * 12 + (t.fyStartMonth1 - f.fyStartMonth1);
}

function addMonthsToYm_(ym, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(deltaMonths || 0);
  const y = Math.floor(total / 12);
  const mo = ((total % 12) + 12) % 12;
  return `${String(y).padStart(4, "0")}-${String(mo + 1).padStart(2, "0")}`;
}

function addYearsToIsoDate_(isoDate, yearsDelta) {
  const s = String(isoDate || "").trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return "";
  const y = Number(m[1]) + Number(yearsDelta || 0);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (mo === 2 && d === 29 && dt.getUTCMonth() + 1 !== 2) {
    // Leap-day clamp to Feb 28 on non-leap target years
    return `${String(y).padStart(4, "0")}-02-28`;
  }
  return dt.toISOString().slice(0, 10);
}

function summarizeFyLabels_(fyCalendar) {
  const months = fyCalendar?.months || [];
  const fyCount = fyCalendar?.fyCount || Math.floor(months.length / 12);
  const labels = [];
  for (let fy = 0; fy < fyCount; fy++) {
    const first = months[fy * 12];
    const last = months[fy * 12 + 11];
    if (!first || !last) continue;
    labels.push({
      fyIndex: fy,
      fyNumber: fy + 1,
      label: deriveCalendarFyLabelFromEndYm(last.ym, `FY${fy + 1}`),
      startYm: first.ym,
      endYm: last.ym,
      rangeLabel: `${first.label} - ${last.label}`,
    });
  }
  return labels;
}

function resolveFormulaCellTabAndShift_(targetTab, colIdx, deltaMonths) {
  const cleanTab = String(targetTab || "").trim().replace(/^'+|'+$/g, "");
  if (cleanTab === "Cash") {
    if (colIdx >= 1 && colIdx <= CASH_SHEET_MONTH_COLS) {
      const nextCol = colIdx - deltaMonths;
      if (nextCol < 1 || nextCol > CASH_SHEET_MONTH_COLS) {
        return { outOfWindow: true, nextCol: null };
      }
      return { outOfWindow: false, nextCol };
    }
    return { outOfWindow: false, nextCol: colIdx };
  }

  if (THREE_BAND_TABS.has(cleanTab)) {
    const mIdx = MONTHLY_48_COLS.indexOf(colIdx);
    if (mIdx >= 0) {
      const nextM = mIdx - deltaMonths;
      if (nextM < 0 || nextM >= MONTHLY_48_COLS.length) {
        return { outOfWindow: true, nextCol: null };
      }
      return { outOfWindow: false, nextCol: MONTHLY_48_COLS[nextM] };
    }
    const totIdx = OUTGOINGS_TOTAL_COLS.indexOf(colIdx);
    if (totIdx >= 0) {
      if (deltaMonths % MONTHS_PER_YEAR !== 0) {
        return { outOfWindow: true, nextCol: null, fyBoundarySpan: true };
      }
      const nextTotIdx = totIdx - deltaMonths / MONTHS_PER_YEAR;
      if (nextTotIdx < 0 || nextTotIdx >= OUTGOINGS_TOTAL_COLS.length) {
        return { outOfWindow: true, nextCol: null };
      }
      return { outOfWindow: false, nextCol: OUTGOINGS_TOTAL_COLS[nextTotIdx] };
    }
    return { outOfWindow: false, nextCol: colIdx };
  }

  if (cleanTab === "Salaries") {
    if (colIdx >= 11) {
      const rel = colIdx - 11;
      const mIdx = Math.floor(rel / 7);
      const sub = rel % 7;
      if (mIdx >= 0 && mIdx < 36) {
        const nextM = mIdx - deltaMonths;
        if (nextM < 0 || nextM >= 36) {
          return { outOfWindow: true, nextCol: null };
        }
        return { outOfWindow: false, nextCol: 11 + nextM * 7 + sub };
      }
    }
    return { outOfWindow: false, nextCol: colIdx };
  }

  return { outOfWindow: false, nextCol: colIdx };
}

/**
 * Pure formula shifter for 3-year Sheet Bridge rollovers and non-12-month FY re-anchors.
 * Accepts either integer `deltaYears` (`-10..10`) or `{ deltaMonths }` (`-120..120`).
 * Shifts monthly column references on `Cash`, 3-band tabs (`Outgoings`,
 * `OutgNotes`, `NBtoFind`, `Budget`, `Performance`, `Dashboard`, `GPbyPL`, `VAT`),
 * and `Salaries` by `-deltaMonths`, preserving `$` anchors and string literals
 * while reporting any cell reference that falls outside the target 3-FY Sheet window.
 */
/**
 * @param {any} formulaStr
 * @param {string} [tabName]
 * @param {number | { deltaMonths: number } | null} [deltaYearsOrOpts]
 */
export function shiftSheetMonthlyFormulaForWindow(formulaStr, tabName = "Cash", deltaYearsOrOpts = 1) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) {
    return { ok: true, shiftedFormula: formulaStr, inWindow: true, warnings: [] };
  }
  let deltaMonths = 0;
  if (deltaYearsOrOpts && typeof deltaYearsOrOpts === "object") {
    const opts = deltaYearsOrOpts;
    deltaMonths = Number(opts.deltaMonths);
    if (!Number.isInteger(deltaMonths) || deltaMonths < -120 || deltaMonths > 120) {
      throw new Error(`Invalid deltaMonths "${opts.deltaMonths}". Expected integer in -120..120.`);
    }
  } else {
    const dy = Number(deltaYearsOrOpts);
    if (!Number.isInteger(dy) || dy < -10 || dy > 10) {
      throw new Error(`Invalid deltaYears "${deltaYearsOrOpts}". Expected integer in -10..10.`);
    }
    deltaMonths = dy * MONTHS_PER_YEAR;
  }
  if (deltaMonths === 0) {
    return { ok: true, shiftedFormula: formulaStr, inWindow: true, warnings: [] };
  }

  const warnings = [];
  let inWindow = true;
  const segments = formulaStr.split(/("(?:[^"]|"")*")/);
  const cellRefRe = /((?:'[^']+'|[A-Za-z_][A-Za-z0-9_ ]*)!)?(\$?)([A-Za-z]{1,3})(\$?)([0-9]{1,5})\b/g;

  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i];
    if (!seg) continue;
    segments[i] = seg.replace(cellRefRe, (full, prefix = "", colDollar, colLetters, rowDollar, rowDigits, offset, str) => {
      // Skip function names or identifiers immediately preceding '(' or attached to word chars
      if (offset > 0 && /[A-Za-z0-9_]/.test(str[offset - 1]) && !prefix) return full;
      const afterIdx = offset + full.length;
      if (afterIdx < str.length && str[afterIdx] === "(") return full;

      const targetTab = prefix ? prefix.slice(0, -1) : tabName;
      const cleanTargetTab = targetTab.replace(/^'|'$/g, "").trim();
      if (tabName === "Cash" && cleanTargetTab === "Calcs" && deltaMonths !== 0) {
        const calcsRow = parseInt(rowDigits, 10);
        if (Number.isInteger(calcsRow) && calcsRow >= 2 && calcsRow <= 37) {
          const nextRow = calcsRow - deltaMonths;
          if (nextRow < 2 || nextRow > 37) {
            inWindow = false;
            warnings.push(`Formula reference "${full}" falls outside the target 3-year window.`);
            return full;
          }
          return `${prefix || ""}${colDollar}${colLetters}${rowDollar}${nextRow}`;
        }
      }

      const colIdx = colLetterToIdx0(colLetters);
      if (colIdx < 0) return full;

      const res = resolveFormulaCellTabAndShift_(targetTab, colIdx, deltaMonths);
      if (res.outOfWindow) {
        inWindow = false;
        warnings.push(
          res.fyBoundarySpan
            ? `Formula reference "${full}" targets a 12-month FY total column across a changed FY boundary.`
            : `Formula reference "${full}" falls outside the target 3-year window.`
        );
        return full;
      }
      if (res.nextCol === colIdx) return full;
      const nextLetters = colIdx0ToLetter(res.nextCol);
      return `${prefix || ""}${colDollar}${nextLetters}${rowDollar}${rowDigits}`;
    });
  }

  return {
    ok: true,
    shiftedFormula: segments.join(""),
    inWindow,
    warnings,
  };
}

/**
 * Returns Pulse continuous multi-year & Sheet Bridge window summary for `clientName`.
 */
export async function getClientHorizonSummary({ clientName = undefined, supabase: sbOverride = null } = {}) {
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" not found.`);
  }
  const tki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true });
  if (!tki?.fy_start_date) {
    throw new Error(`Tenant KeyInfo missing fy_start_date for "${ctx.clientName}".`);
  }

  const [dual, horizonSchemaStatus] = await Promise.all([
    Promise.resolve(computeDualFyCalendars(tki)),
    checkHorizonSchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      tenantKeyInfoHorizonReady: false,
      statementsHorizonReady: false,
      vatHorizonReady: false,
      scenariosTableReady: false,
    })),
  ]);

  return {
    ok: true,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    pulseFyStartDate: dual.pulseFyCalendar.fyStartIso,
    sheetFyStartDate: dual.bridgeFyCalendar.fyStartIso,
    fyCount: dual.fyCount,
    bridgeOffsetYears: dual.bridgeOffsetYears,
    pulseFyLabels: summarizeFyLabels_(dual.pulseFyCalendar),
    bridgeFyLabels: summarizeFyLabels_(dual.bridgeFyCalendar),
    sheetBridgeMode: String(ctx.sheetBridgeMode || "off").toLowerCase(),
    hasClientSheet: Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)),
    horizonSchemaStatus,
  };
}

function resolveWindowOpeningCashCarry_(rolling, tki, nextOffset) {
  const baseOpen = Math.round((Number(tki?.opening_cash_balance) || 0) * 100) / 100;
  if (!(nextOffset > 0)) {
    return {
      sourceClosingYm: null,
      usedActualClosing: false,
      primaryValue: baseOpen,
      secondaryValue: baseOpen,
    };
  }
  const prevIdx = nextOffset * 12 - 1;
  const prevMonth = rolling?.fyCalendar?.months?.[prevIdx];
  const r36Actual = rolling?.result?.cashResult?.rows?.R36?.[prevIdx];
  const r34Closing = rolling?.result?.cashResult?.rows?.R34?.[prevIdx];
  const r76Closing = rolling?.result?.cashResult?.rows?.R76?.[prevIdx];
  const hasActual =
    r36Actual !== "" && r36Actual !== null && r36Actual !== undefined && Number.isFinite(Number(r36Actual));
  const round2 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : baseOpen);
  const primaryValue = hasActual ? round2(Number(r36Actual)) : round2(r34Closing);
  const secondaryValue = hasActual ? round2(Number(r36Actual)) : round2(r76Closing);
  return {
    sourceClosingYm: prevMonth?.ym || null,
    usedActualClosing: hasActual,
    primaryValue,
    secondaryValue,
  };
}

function collectFormulaShiftWarnings_(items = [], tabName, colToYm, newBridgeCal, deltaMonths) {
  const warnings = [];
  for (const item of items || []) {
    const cf = item?.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
    for (const [k, fVal] of Object.entries(cf)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_") || typeof fVal !== "string" || !fVal.trim().startsWith("=")) continue;
      if (isCanonicalPositionalMonthlyFormula(tabName, item, k, fVal)) continue;
      const rawColStr = k.startsWith("fg:") ? k.slice(3) : k;
      const colon = rawColStr.indexOf(":");
      const colNum = parseInt(colon >= 0 ? rawColStr.slice(colon + 1) : rawColStr, 10);
      if (!Number.isInteger(colNum)) continue;
      const ymOrKey = colToYm instanceof Map ? colToYm.get(colNum) : null;
      const ym = ymOrKey ? String(ymOrKey).slice(0, 7) : null;
      if (ym && !newBridgeCal.monthByYm.has(ym)) continue; // Moving out of window
      const shifted = shiftSheetMonthlyFormulaForWindow(fVal, tabName, { deltaMonths });
      if (!shifted.inWindow) {
        warnings.push(...shifted.warnings.map((w) => `${tabName} (${ym || `col ${colNum}`}): ${w}`));
      }
    }
  }
  return warnings;
}

/**
 * Strictly read-only preview of rolling the Client Google Sheet 3-FY Bridge
 * window forward (`deltaYears = 1`) or back (`deltaYears = -1`).
 */
export async function previewRollClientSheetWindow({
  clientName = undefined,
  deltaYears = 1,
  supabase: sbOverride = null,
} = {}) {
  const dy = Number(deltaYears);
  if (!Number.isInteger(dy) || (dy !== 1 && dy !== -1)) {
    throw new Error(`deltaYears must be 1 or -1 (received "${deltaYears}").`);
  }

  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  const tki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true });
  if (!tki?.fy_start_date) {
    throw new Error(`Tenant KeyInfo missing fy_start_date for "${ctx.clientName}".`);
  }

  const dual = computeDualFyCalendars(tki);
  const currentOffset = dual.bridgeOffsetYears;
  const nextOffset = currentOffset + dy;
  if (nextOffset < 0) {
    return {
      ok: true,
      canRoll: false,
      blockedReason: "Sheet Bridge window is already aligned with the Pulse start date and cannot roll earlier.",
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      currentOffsetYears: currentOffset,
      targetOffsetYears: nextOffset,
      currentSheetFyStartDate: dual.bridgeFyCalendar.fyStartIso,
      pulseFyStartDate: dual.pulseFyCalendar.fyStartIso,
    };
  }

  const targetSheetStartIso = addYearsToIsoDate_(dual.pulseFyCalendar.fyStartIso, nextOffset);
  const newBridgeCal = computeFyCalendar(targetSheetStartIso, { fyCount: 3 });
  if (!newBridgeCal) {
    throw new Error(`Failed to compute target 3-FY Bridge calendar for ${targetSheetStartIso}.`);
  }

  const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
  const rolling = await computeClientRollingHorizonModel(inputs);

  const oldBridgeCal = dual.bridgeFyCalendar;
  const leavingYms = oldBridgeCal.months.map((m) => m.ym).filter((ym) => !newBridgeCal.monthByYm.has(ym));
  const enteringYms = newBridgeCal.months.map((m) => m.ym).filter((ym) => !oldBridgeCal.monthByYm.has(ym));
  const leavingSet = new Set(leavingYms);

  let cashAdjustmentsLeaving = 0;
  let cashAdjustmentsStaying = 0;
  const formulaWarnings = [];
  for (const adj of inputs.cashAdjustments || []) {
    const cleanYm = String(adj.period_ym || "").trim();
    const ym = /^\d{4}-\d{2}$/.test(cleanYm)
      ? cleanYm
      : oldBridgeCal.months[(Number(adj.sheet_col_idx) || 0) - 1]?.ym || "";
    if (!ym) continue;
    if (leavingSet.has(ym)) {
      cashAdjustmentsLeaving++;
    } else if (newBridgeCal.monthByYm.has(ym)) {
      cashAdjustmentsStaying++;
      if (
        typeof adj.formula === "string" &&
        adj.formula.trim().startsWith("=") &&
        !isCanonicalCashBlueprintFormula(adj.formula, adj.sheet_row_num)
      ) {
        const res = shiftSheetMonthlyFormulaForWindow(adj.formula, "Cash", dy);
        if (!res.inWindow) {
          formulaWarnings.push(...res.warnings.map((w) => `Cash R${adj.sheet_row_num} (${ym}): ${w}`));
        }
      }
    }
  }

  let outgNotesLeaving = 0;
  for (const entry of inputs.contractorEntries || []) {
    const cleanYm = String(entry.period_ym || "").trim();
    const mIdx = MONTHLY_48_COLS.indexOf(Number(entry.sheet_col_idx));
    const ym = /^\d{4}-\d{2}$/.test(cleanYm) ? cleanYm : oldBridgeCal.months[mIdx]?.ym || "";
    if (ym && leavingSet.has(ym)) outgNotesLeaving++;
  }

  const ymLookups = buildClientHeaderYmLookups({ rollups: {
    _outgoingsRollups: inputs.nbToFindRow?.outgoings_rollups,
    _budgetRollups: inputs.nbToFindRow?.budget_rollups,
    _salariesRollups: inputs.nbToFindRow?.salaries_rollups,
    ...(inputs.nbToFindRow?.reconciled_rollups || {}),
  } });
  formulaWarnings.push(
    ...collectFormulaShiftWarnings_(inputs.outgoingItems, "Outgoings", ymLookups.Outgoings?.colToYm, newBridgeCal, dy * MONTHS_PER_YEAR),
    ...collectFormulaShiftWarnings_(inputs.budgetItems, "Budget", ymLookups.Budget?.colToYm, newBridgeCal, dy * MONTHS_PER_YEAR),
    ...collectFormulaShiftWarnings_(inputs.employees, "Salaries", ymLookups.Salaries?.colToKey, newBridgeCal, dy * MONTHS_PER_YEAR)
  );

  // Opening cash carry from Pulse month immediately preceding `newBridgeCal.months[0].ym` (`Cash!R36` actual or `R34`/`R76` closing)
  const cashCarry = resolveWindowOpeningCashCarry_(rolling, tki, nextOffset);
  const openingCashCarryValue = cashCarry.primaryValue;
  const openingCashSourceYm = cashCarry.sourceClosingYm;

  // Month-9 Corp Tax lags inside new 3-FY window
  const corpTaxLagsInWindow = [];
  for (let m = 0; m < rolling.fyCalendar.months.length; m++) {
    if (m >= 20 && (m - 8) % 12 === 0) {
      const mInfo = rolling.fyCalendar.months[m];
      if (mInfo && newBridgeCal.monthByYm.has(mInfo.ym)) {
        corpTaxLagsInWindow.push({
          ym: mInfo.ym,
          label: mInfo.label,
          row19ExcludingPipeline: rolling.result?.cashResult?.rows?.R19?.[m] ?? 0,
          row61IncludingPipeline: rolling.result?.cashResult?.rows?.R61?.[m] ?? 0,
        });
      }
    }
  }

  return {
    ok: true,
    canRoll: true,
    dryRun: true,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    deltaYears: dy,
    currentOffsetYears: currentOffset,
    targetOffsetYears: nextOffset,
    pulseFyStartDate: dual.pulseFyCalendar.fyStartIso,
    currentSheetFyStartDate: oldBridgeCal.fyStartIso,
    targetSheetFyStartDate: newBridgeCal.fyStartIso,
    currentBridgeFyLabels: summarizeFyLabels_(oldBridgeCal),
    targetBridgeFyLabels: summarizeFyLabels_(newBridgeCal),
    leavingYms,
    enteringYms,
    counts: {
      cashAdjustmentsLeaving,
      cashAdjustmentsStaying,
      outgNotesLeaving,
      outgoingItemsTotal: (inputs.outgoingItems || []).length,
      budgetItemsTotal: (inputs.budgetItems || []).length,
      employeesTotal: (inputs.employees || []).length,
    },
    openingCashCarry: {
      targetYm: newBridgeCal.months[0]?.ym || null,
      sourceClosingYm: openingCashSourceYm,
      usedActualClosing: cashCarry.usedActualClosing,
      value: openingCashCarryValue,
      secondaryValue: cashCarry.secondaryValue,
    },
    corpTaxLagsInWindow,
    formulaWarnings: formulaWarnings.slice(0, 50),
    hasClientSheet: Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)),
    sheetBridgeMode: String(ctx.sheetBridgeMode || "off").toLowerCase(),
  };
}

function buildOldBridgeColToYm_(oldBridgeCal) {
  const stdColToYm = new Map();
  for (let bm = 0; bm < 36; bm++) {
    const ym = oldBridgeCal.months?.[bm]?.ym;
    const c = MONTHLY_48_COLS[bm];
    if (ym && Number.isInteger(c)) stdColToYm.set(c, ym);
  }
  const salColToKey = new Map();
  for (let bm = 0; bm < 36; bm++) {
    const ym = oldBridgeCal.months?.[bm]?.ym;
    if (!ym) continue;
    const base = 11 + bm * 7;
    for (let s = 0; s < 7; s++) {
      salColToKey.set(base + s, `${ym}:${SALARIES_SUBCOL_KEYS_WIN[s]}`);
    }
  }
  return { stdColToYm, salColToKey };
}

function resolveBoundaryCashCarryTargets_({
  rolling,
  tki,
  inputs,
  targetStartGlobalIdx,
  newBridgeCal,
  cashCarry,
}) {
  const round2 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
  const newWinStartYm = newBridgeCal?.months?.[0]?.ym;
  if (!(targetStartGlobalIdx > 0) || !newWinStartYm) return [];

  const rows = rolling?.result?.cashResult?.rows || {};
  const isTransfers = String(tki?.tax_payment_method || "Standard").trim().toLowerCase() === "transfers";
  const existingAdjByKey = new Map();
  const existingAdjByRow = new Map();
  for (const a of inputs?.cashAdjustments || []) {
    const sk = a.section_key || (Number(a.sheet_row_num) >= 43 ? "secondary" : "primary");
    const ym = String(a.period_ym || "").trim();
    const sem = String(a.semantic_line_key || a.line_key || "").trim();
    if (ym && sem) existingAdjByKey.set(`${sk}\u0000${ym}\u0000${sem}`, a);
    if (!existingAdjByRow.has(Number(a.sheet_row_num))) existingAdjByRow.set(Number(a.sheet_row_num), a);
  }
  const existingRowMetaByIdx = new Map((inputs?.existingCashRows || []).map((r) => [Number(r.row_index), r]));
  const DEFAULT_LABELS = {
    4: "Opening balance",
    8: "Salaries outgoing",
    12: "Contractors outgoing",
    16: "Other expenses outgoing",
    19: "Corporation tax",
    21: "VAT",
    45: "Opening balance",
    61: "Corporation tax",
    63: "VAT",
  };

  const targets = [];
  const pushTarget = (rowNum, colIdx, ym, val, autoNote) => {
    if (!ym || !Number.isFinite(Number(val))) return;
    const sectionKey = rowNum >= 43 ? "secondary" : "primary";
    const rowMeta = existingRowMetaByIdx.get(rowNum);
    const prevByRow = existingAdjByRow.get(rowNum);
    const lineLabel = prevByRow?.line_key || rowMeta?.line_label || DEFAULT_LABELS[rowNum] || `Row ${rowNum}`;
    const semanticLineKey = prevByRow?.semantic_line_key || lineLabel;
    const existing = existingAdjByKey.get(`${sectionKey}\u0000${ym}\u0000${semanticLineKey}`) || null;
    targets.push({
      rowNum,
      colIdx,
      sectionKey,
      periodYm: ym,
      lineLabel,
      semanticLineKey,
      value: round2(Number(val)),
      autoNote,
      existing,
    });
  };

  const prevLabel = rolling?.fyCalendar?.months?.[targetStartGlobalIdx - 1]?.label || "prior month";
  pushTarget(
    4,
    1,
    newWinStartYm,
    cashCarry.primaryValue,
    `Carried forward automatically on Sheet Bridge window shift from closing cash (${prevLabel}).`
  );
  if (!cashCarry.usedActualClosing && Math.abs(cashCarry.secondaryValue - cashCarry.primaryValue) > 0.005) {
    pushTarget(
      45,
      1,
      newWinStartYm,
      cashCarry.secondaryValue,
      `Carried forward automatically on Sheet Bridge window shift from secondary closing cash (${prevLabel}).`
    );
  }

  for (const rn of [6, 8, 12, 16, 19, 21, 54, 61, 63]) {
    const v = rows[`R${rn}`]?.[targetStartGlobalIdx];
    if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) {
      pushTarget(
        rn,
        1,
        newWinStartYm,
        Number(v),
        `Carried forward automatically for Month 1 (${newWinStartYm}) on Sheet Bridge window shift.`
      );
    }
  }

  if (!isTransfers) {
    const m9Idx = targetStartGlobalIdx + 8;
    const m9Ym = newBridgeCal?.months?.[8]?.ym;
    if (m9Ym && m9Idx < (rolling?.fyCalendar?.months?.length || 0)) {
      for (const rn of [19, 61]) {
        const v = rows[`R${rn}`]?.[m9Idx];
        if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) {
          pushTarget(
            rn,
            9,
            m9Ym,
            Number(v),
            `Carried forward automatically for Month 9 Corporation Tax lag (${m9Ym}).`
          );
        }
      }
    }
    for (const cOff of [1, 2, 3]) {
      const cYm = newBridgeCal?.months?.[cOff]?.ym;
      const gIdx = targetStartGlobalIdx + cOff;
      if (!cYm || gIdx >= (rolling?.fyCalendar?.months?.length || 0)) continue;
      const v21 = rows.R21?.[gIdx];
      if (v21 !== "" && v21 !== null && v21 !== undefined && Number.isFinite(Number(v21))) {
        pushTarget(
          21,
          cOff + 1,
          cYm,
          Number(v21),
          `Carried forward automatically for Month ${cOff + 1} VAT lag (${cYm}).`
        );
      }
      const v63 = rows.R63?.[gIdx];
      if (v63 !== "" && v63 !== null && v63 !== undefined && Number.isFinite(Number(v63))) {
        pushTarget(
          63,
          cOff + 1,
          cYm,
          Number(v63),
          `Carried forward automatically for Month ${cOff + 1} VAT lag (${cYm}).`
        );
      }
    }
  }

  return targets;
}

async function applyBoundaryCashCarryovers_({
  supabase,
  ctx,
  rolling,
  tki,
  inputs,
  targetStartGlobalIdx,
  newBridgeCal,
  cashCarry,
}) {
  const newWinStartYm = newBridgeCal?.months?.[0]?.ym;
  if (!(targetStartGlobalIdx > 0) || !newWinStartYm) return null;

  const targets = resolveBoundaryCashCarryTargets_({
    rolling,
    tki,
    inputs,
    targetStartGlobalIdx,
    newBridgeCal,
    cashCarry,
  });
  if (targets.length === 0) return null;

  const nowIso = new Date().toISOString();
  const upsertRows = [];
  const snapshotEntries = [];

  for (const t of targets) {
    const prev = t.existing;
    snapshotEntries.push({
      section_key: t.sectionKey,
      period_ym: t.periodYm,
      semantic_line_key: t.semanticLineKey,
      sheet_row_num: t.rowNum,
      sheet_col_idx: t.colIdx,
      existed: Boolean(prev?.id),
      prev_state: prev?.id
        ? {
            sheet_row_num: prev.sheet_row_num,
            sheet_col_idx: prev.sheet_col_idx,
            line_key: prev.line_key || t.lineLabel,
            numeric_value: prev.numeric_value,
            raw_value: prev.raw_value,
            formula: prev.formula || "",
            semantic_formula: prev.semantic_formula || "",
            cell_note: prev.cell_note || "",
          }
        : null,
    });

    const existingHumanNote = String(prev?.cell_note || "").trim();
    const nextNote = existingHumanNote || t.autoNote;
    upsertRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      sheet_row_num: t.rowNum,
      sheet_col_idx: t.colIdx,
      section_key: t.sectionKey,
      semantic_line_key: t.semanticLineKey,
      period_ym: t.periodYm,
      line_key: t.lineLabel,
      numeric_value: t.value,
      raw_value: t.value,
      formula: "",
      semantic_formula: "",
      cell_note: nextNote,
      updated_at: nowIso,
    });
  }

  const { error: upErr } = await supabase
    .from("pulse_cash_adjustments")
    .upsert(upsertRows, { onConflict: "client_id,section_key,period_ym,semantic_line_key" });
  if (upErr) throw new Error(`Failed persisting boundary cash carry-forward: ${upErr.message}`);

  return { winStartYm: newWinStartYm, entries: snapshotEntries };
}

async function restoreBoundaryCashCarryovers_({
  supabase,
  ctx,
  ledgerEntries = [],
  newBridgeCal,
}) {
  if (!Array.isArray(ledgerEntries) || ledgerEntries.length === 0) return;
  const nowIso = new Date().toISOString();
  const toRestore = [];
  const delTasks = [];
  for (const entry of ledgerEntries) {
    if (!entry?.section_key || !entry?.period_ym || !entry?.semantic_line_key) continue;
    if (!entry.existed || !entry.prev_state) {
      delTasks.push(() =>
        supabase
          .from("pulse_cash_adjustments")
          .delete()
          .eq("client_id", ctx.clientId)
          .eq("section_key", entry.section_key)
          .eq("period_ym", entry.period_ym)
          .eq("semantic_line_key", entry.semantic_line_key)
          .then(({ error: delErr }) => {
            if (delErr) throw new Error(`Failed removing synthetic cash carryover: ${delErr.message}`);
          })
      );
    } else {
      const inTarget = newBridgeCal?.monthByYm?.get(entry.period_ym);
      const colIdx = inTarget ? inTarget.index + 1 : null;
      toRestore.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_row_num: entry.prev_state.sheet_row_num ?? entry.sheet_row_num,
        sheet_col_idx: colIdx,
        section_key: entry.section_key,
        semantic_line_key: entry.semantic_line_key,
        period_ym: entry.period_ym,
        line_key: entry.prev_state.line_key,
        numeric_value: entry.prev_state.numeric_value,
        raw_value: entry.prev_state.raw_value,
        formula: entry.prev_state.formula || "",
        semantic_formula: entry.prev_state.semantic_formula || "",
        cell_note: entry.prev_state.cell_note || "",
        updated_at: nowIso,
      });
    }
  }
  for (let i = 0; i < delTasks.length; i += 10) {
    await Promise.all(delTasks.slice(i, i + 10).map((fn) => fn()));
  }
  if (toRestore.length > 0) {
    const { error: upErr } = await supabase
      .from("pulse_cash_adjustments")
      .upsert(toRestore, { onConflict: "client_id,section_key,period_ym,semantic_line_key" });
    if (upErr) throw new Error(`Failed restoring pre-rollover cash adjustment: ${upErr.message}`);
  }
}

/**
 * Executes a 3-FY Google Sheet Bridge window rollover (`dryRun = true` by default).
 */
export async function executeRollClientSheetWindow({
  clientName = undefined,
  deltaYears = 1,
  dryRun = true,
  deferOutboundPush = false,
  actorEmail = "",
} = {}) {
  if (dryRun !== false) {
    return {
      ...(await previewRollClientSheetWindow({ clientName, deltaYears })),
      applied: false,
      dryRun: true,
    };
  }

  const dy = Number(deltaYears);
  if (!Number.isInteger(dy) || (dy !== 1 && dy !== -1)) {
    throw new Error(`deltaYears must be 1 or -1 (received "${deltaYears}").`);
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  // 1. Hold Bridge lock continuously across inbound pre-flush, reprojection, carryover, recalc, and outbound push
  const hasLiveSheet =
    Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live";
  const rollLock = await acquireRolloverBridgeLock_(ctx.clientName, { failClosed: hasLiveSheet });
  let deferredLockHandoff = false;
  let rollState;

  try {
    rollState = await runWithBridgeLockHeldContext(ctx.clientName, async () => {
      /** @type {any} */
      let inboundPreFlush = null;
      if (hasLiveSheet) {
        inboundPreFlush = await checkAndSyncClientSheetBridge(ctx.clientName, {
          direction: "inbound",
          force: true,
        });
        if (inboundPreFlush?.skipped && inboundPreFlush?.lockUnavailable) {
          throw new Error(inboundPreFlush.reason || "Sheet Bridge lock unavailable; aborting rollover.");
        }
      }

      const tki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true });
      if (!tki?.fy_start_date) {
        throw new Error(`Tenant KeyInfo missing fy_start_date for "${ctx.clientName}".`);
      }
      const dual = computeDualFyCalendars(tki);
      const nextOffset = dual.bridgeOffsetYears + dy;
      if (nextOffset < 0) {
        throw new Error("Sheet Bridge window cannot roll before the tenant's Pulse fy_start_date.");
      }

      const oldBridgeCal = dual.bridgeFyCalendar;
      const targetSheetStartIso = addYearsToIsoDate_(dual.pulseFyCalendar.fyStartIso, nextOffset);
      const newBridgeCal = computeFyCalendar(targetSheetStartIso, { fyCount: 3 });

      // 2. Load relational inputs & compute continuous rolling model BEFORE mutating start date
      const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
      const rolling = await computeClientRollingHorizonModel(inputs);

      const cashCarry = resolveWindowOpeningCashCarry_(rolling, tki, nextOffset);
      const openingCashCarryValue = cashCarry.primaryValue;

      const existingExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? { ...tki.key_info_extra } : {};
      const carryoversMap =
        existingExtra.sheet_window_carryovers && typeof existingExtra.sheet_window_carryovers === "object"
          ? { ...existingExtra.sheet_window_carryovers }
          : {};

      // If rolling back, restore pre-rollover cash state for the window start being exited
      if (dy < 0 && oldBridgeCal?.months?.[0]?.ym && Array.isArray(carryoversMap[oldBridgeCal.months[0].ym])) {
        await restoreBoundaryCashCarryovers_({
          supabase,
          ctx,
          ledgerEntries: carryoversMap[oldBridgeCal.months[0].ym],
          newBridgeCal,
        });
        delete carryoversMap[oldBridgeCal.months[0].ym];
      }

      // 3. Backfill YYYY-MM maps, shift monthly formulas, and re-project positional maps onto the rolled Bridge window
      const freshInputsForReproject = await loadPureRelationalInputs(supabase, ctx.clientId);
      const reprojected = await reprojectTenantBridgeInputsForCalendarChange({
        supabase,
        ctx,
        oldBridgeCal,
        newBridgeCal,
        dy,
        deltaMonths: dy * MONTHS_PER_YEAR,
        inputs: freshInputsForReproject,
      });

      // 4. Carry forward boundary opening cash & Month-1/lag cells when offset > 0
      const newWinStartYm = newBridgeCal.months[0]?.ym;
      if (dy > 0 && nextOffset > 0 && newWinStartYm) {
        const freshAfterReproj = await loadPureRelationalInputs(supabase, ctx.clientId);
        const appliedCarry = await applyBoundaryCashCarryovers_({
          supabase,
          ctx,
          rolling,
          tki,
          inputs: freshAfterReproj,
          targetStartGlobalIdx: nextOffset * MONTHS_PER_YEAR,
          newBridgeCal,
          cashCarry,
        });
        if (appliedCarry?.winStartYm && Array.isArray(appliedCarry.entries)) {
          carryoversMap[appliedCarry.winStartYm] = appliedCarry.entries;
        }
      }

      // 5. Advance `sheet_fy_start_date` cleanly (Pulse `fy_start_date` stays unchanged)
      await upsertTenantKeyInfo(
        ctx,
        {
          ...tki,
          sheet_fy_start_date: targetSheetStartIso,
          fy_count: rolling.fyCount,
          key_info_extra: {
            ...existingExtra,
            sheet_window_carryovers: carryoversMap,
            _cashFormulaOrigins: reprojected?.cashFormulaOrigins || existingExtra._cashFormulaOrigins || {},
          },
        },
        { supabase }
      );

      // 6. Recalculate and persist relational tables aligned to new Bridge window
      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        persist: true,
        rollingHorizon: true,
        forceRefreshHeaders: true,
      });
      await Promise.allSettled([
        import("../relationalWorkspaceInputsService.js").then(({ invalidateClientYmLookupsCache }) =>
          invalidateClientYmLookupsCache(ctx.clientId)
        ),
        import("../masterEngineService.js").then(async ({ invalidateMasterEngineCache, markClientRecentDirectEdit }) => {
          invalidateMasterEngineCache(ctx.clientName, "client", null, { invalidateSheetContext: false });
          await markClientRecentDirectEdit(ctx.clientName).catch(() => {});
        }),
        import("../nativeMasterComparisonService.js").then(({ invalidateClientNativeMasterCompCache }) => {
          invalidateClientNativeMasterCompCache(ctx.clientName);
        }),
      ]);

      const shouldRefreshComp =
        ctx.masterComputeMode === "native" ||
        ctx.masterComputeMode === "shadow" ||
        ctx.comparisonExecMode === "relational";

      return {
        dual,
        oldBridgeCal,
        newBridgeCal,
        nextOffset,
        openingCashCarryValue,
        inboundPreFlush,
        shouldRefreshComp,
      };
    });
  } catch (err) {
    await rollLock.release();
    throw err;
  }

  const {
    dual,
    oldBridgeCal,
    newBridgeCal,
    nextOffset,
    openingCashCarryValue,
    inboundPreFlush,
    shouldRefreshComp,
  } = rollState;
  const runDeferredRolloverTasks_ = async () => {
    try {
      return await runWithBridgeLockHeldContext(ctx.clientName, async () => {
        if (shouldRefreshComp) {
          await import("../nativeMasterComparisonService.js")
            .then(({ computeAndPersistNativeMasterComparisons }) =>
              computeAndPersistNativeMasterComparisons(ctx, { source: "db" })
            )
            .catch(() => {});
        }
        if (hasLiveSheet) {
          return pushSupabaseClientToSheet(ctx.clientName).catch((err) => {
            console.warn(`[sheetBridgeWindow] Background rollover push failed (${ctx.clientName}):`, err?.message || err);
            return null;
          });
        }
        return null;
      });
    } finally {
      await rollLock.release();
    }
  };

  // 7. Push new 3-FY window out to paired Client Google Sheet & update baseline
  let outboundPush = null;
  if (deferOutboundPush && typeof waitUntil === "function") {
    const deferredPromise = runDeferredRolloverTasks_();
    try {
      deferredLockHandoff = true;
      waitUntil(deferredPromise);
    } catch {
      deferredLockHandoff = false;
      outboundPush = await deferredPromise;
    }
  } else {
    outboundPush = await runDeferredRolloverTasks_();
  }
  if (!deferredLockHandoff) {
    await rollLock.release();
  }

  await logPmaActivity({
    userEmail: actorEmail || "system",
    category: "SHEET_BRIDGE",
    action: "SHEET_BRIDGE_WINDOW_ROLL",
    clientName: ctx.clientName,
    summary: `Rolled Sheet Bridge window ${dy > 0 ? `+${dy}` : dy} year (${oldBridgeCal.fyStartIso} -> ${newBridgeCal.fyStartIso})`,
  }).catch(() => { });

  return {
    ok: true,
    applied: true,
    dryRun: false,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    deltaYears: dy,
    previousSheetFyStartDate: oldBridgeCal.fyStartIso,
    sheetFyStartDate: newBridgeCal.fyStartIso,
    pulseFyStartDate: dual.pulseFyCalendar.fyStartIso,
    bridgeOffsetYears: nextOffset,
    openingCashCarryValue,
    inboundPreFlush: inboundPreFlush ? { synced: !inboundPreFlush.skipped } : null,
    outboundPushed: Boolean(outboundPush?.ok || outboundPush?.pushed || outboundPush),
    ...(deferOutboundPush ? { outboundPushScheduled: Boolean(hasLiveSheet) } : {}),
  };
}

function buildReanchorPerFyPreviewMap_(budgetItems = [], oldPulseCal, newPulseCal, deltaMonths) {
  const mapping = [];
  const oldYms = [...new Set((budgetItems || []).map((b) => String(b?.fy_start_ym || "").trim()).filter((y) => /^\d{4}-\d{2}$/.test(y)))].sort();
  for (const oldYm of oldYms) {
    const newYm = addMonthsToYm_(oldYm, deltaMonths);
    const count = (budgetItems || []).filter((b) => String(b?.fy_start_ym || "").trim() === oldYm).length;
    mapping.push({ oldFyStartYm: oldYm, newFyStartYm: newYm, itemsCount: count });
  }
  return mapping;
}

function resolvePulseFyStartYmForCalendarMonth_(ym, pulseCal) {
  const entry = pulseCal?.monthByYm?.get(ym);
  if (entry) {
    const fyIdx = Math.floor(entry.index / MONTHS_PER_YEAR);
    return pulseCal.months?.[fyIdx * MONTHS_PER_YEAR]?.ym || "";
  }
  return "";
}

async function reanchorPerformanceEditableRows_({
  supabase,
  ctx,
  oldPulseCal,
  newPulseCal,
  oldBridgeCal,
  newBridgeCal,
  deltaMonths,
  inputs,
  existingExtra,
}) {
  const perfRows = (inputs?.existingStatements || []).filter(
    (r) => r?.statement_type === "performance" && PERF_EDITABLE_ROW_NUMS.includes(Number(r.row_index))
  );
  const byR = new Map(perfRows.map((r) => [Number(r.row_index), r]));
  const siPrev = inputs?._dagState?.statement_inputs || {};
  const histPrev = existingExtra?.perf_editable_ym_history && typeof existingExtra.perf_editable_ym_history === "object"
    ? existingExtra.perf_editable_ym_history
    : {};

  // Build lossless YYYY-MM maps across existingStatements + DAG statement_inputs + history
  const actualByYm = { ...(histPrev.actualMonths || {}), ...(siPrev.actualMonths || {}) };
  const r2Row = byR.get(2);
  if (r2Row) {
    const oldMonths = oldPulseCal?.months || [];
    for (let m = 0; m < oldMonths.length; m++) {
      const fy = Math.floor(m / 12);
      const sub = m % 12;
      const arr = r2Row.fy_months_by_index?.[String(fy)];
      const raw = Array.isArray(arr) ? arr[sub] : (m < 36 ? [r2Row.fy1_months, r2Row.fy2_months, r2Row.fy3_months][fy]?.[sub] : undefined);
      if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
        actualByYm[oldMonths[m].ym] = String(raw).trim().toLowerCase() === "actual" ? "Actual" : "Forecast";
      }
    }
  }

  const manualByRowYm = {};
  for (const rn of PERF_MANUAL_VALUE_ROW_NUMS) {
    const rKey = `R${rn}`;
    const map = { ...(histPrev.perfManualByYm?.[rKey] || {}), ...(siPrev.perfManualByYm?.[rKey] || {}) };
    const rec = byR.get(rn);
    if (rec) {
      const oldMonths = oldPulseCal?.months || [];
      for (let m = 0; m < oldMonths.length; m++) {
        const fy = Math.floor(m / 12);
        const sub = m % 12;
        const arr = rec.fy_months_by_index?.[String(fy)];
        const raw = Array.isArray(arr) ? arr[sub] : (m < 36 ? [rec.fy1_months, rec.fy2_months, rec.fy3_months][fy]?.[sub] : undefined);
        if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
          map[oldMonths[m].ym] = raw;
        }
      }
    }
    manualByRowYm[rKey] = map;
  }

  const nextTotalMonths = newPulseCal?.months?.length || 36;
  const nextFyCount = Math.max(3, Math.floor(nextTotalMonths / 12));
  const newBridgeStartIdx = Math.max(
    0,
    Math.round((monthsDiffBetweenIsoDates_(newPulseCal.fyStartIso, newBridgeCal.fyStartIso) || 0) / 12)
  );
  const nowIso = new Date().toISOString();
  const upserts = [];

  for (const rn of PERF_EDITABLE_ROW_NUMS) {
    const existing = byR.get(rn);
    if (!existing) continue;
    if (rn === 55 || rn === 72) continue; // FY tax rates stay per-FY index

    const fyByIdx = {};
    for (let fy = 0; fy < nextFyCount; fy++) {
      const slice = [];
      for (let sub = 0; sub < 12; sub++) {
        const mInfo = newPulseCal.months[fy * 12 + sub];
        const ym = mInfo?.ym || "";
        if (rn === 2) {
          slice.push(ym && actualByYm[ym] ? actualByYm[ym] : "Forecast");
        } else {
          const val = ym ? manualByRowYm[`R${rn}`]?.[ym] : undefined;
          slice.push(val !== undefined && val !== null ? val : "");
        }
      }
      fyByIdx[String(fy)] = slice;
    }

    const fy1 = fyByIdx[String(newBridgeStartIdx)] || new Array(12).fill("");
    const fy2 = fyByIdx[String(newBridgeStartIdx + 1)] || new Array(12).fill("");
    const fy3 = fyByIdx[String(newBridgeStartIdx + 2)] || new Array(12).fill("");
    const nextRaw = Array.isArray(existing.raw_row) ? [...existing.raw_row] : new Array(50).fill("");
    while (nextRaw.length < 50) nextRaw.push("");
    for (let i = 0; i < 12; i++) {
      nextRaw[6 + i] = fy1[i] ?? "";
      nextRaw[21 + i] = fy2[i] ?? "";
      nextRaw[36 + i] = fy3[i] ?? "";
    }
    upserts.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      statement_type: "performance",
      row_index: rn,
      section: existing.section || "",
      line_label: existing.line_label || "",
      fy1_months: fy1,
      fy1_total: existing.fy1_total ?? null,
      fy2_months: fy2,
      fy2_total: existing.fy2_total ?? null,
      fy3_months: fy3,
      fy3_total: existing.fy3_total ?? null,
      fy_months_by_index: fyByIdx,
      raw_row: nextRaw,
      updated_at: nowIso,
    });
  }

  if (upserts.length > 0) {
    const { error: uErr } = await supabase
      .from("pulse_financial_statements")
      .upsert(upserts, { onConflict: "client_id,statement_type,row_index" });
    if (uErr) throw new Error(`Failed re-anchoring Performance editable rows: ${uErr.message}`);
  }

  // Shift any custom formulas in Performance tab_meta
  if (deltaMonths !== 0) {
    const finCfg = await loadTenantFinancialTabMeta(ctx, { supabase }).catch(() => null);
    const metaFormulas = finCfg?.tab_meta?.Performance?.formulas_grid;
    if (Array.isArray(metaFormulas) && metaFormulas.length > 0) {
      const nextGrid = metaFormulas.map((r) => (Array.isArray(r) ? [...r] : []));
      let changed = false;
      for (const rn of PERF_EDITABLE_ROW_NUMS) {
        const r0 = rn - 1;
        const row = nextGrid[r0];
        if (!Array.isArray(row)) continue;
        const oldColToVal = new Map();
        for (const c0 of MONTHLY_48_COLS) {
          const v = row[c0];
          const ym = oldBridgeCal?.months?.[MONTHLY_48_COLS.indexOf(c0)]?.ym;
          if (ym && typeof v === "string" && v.trim().startsWith("=")) {
            const shifted = shiftSheetMonthlyFormulaForWindow(v, "Performance", { deltaMonths });
            oldColToVal.set(ym, shifted.shiftedFormula);
          }
        }
        if (oldColToVal.size > 0) {
          changed = true;
          for (const c0 of MONTHLY_48_COLS) row[c0] = "";
          for (const [ym, fStr] of oldColToVal.entries()) {
            const mInfo = newBridgeCal?.monthByYm?.get(ym);
            if (mInfo && Number.isInteger(MONTHLY_48_COLS[mInfo.index])) {
              row[MONTHLY_48_COLS[mInfo.index]] = fStr;
            }
          }
        }
      }
      if (changed) {
        await patchTenantFinancialTabMeta(
          ctx,
          { tab_meta: { Performance: { formulas_grid: nextGrid } } },
          { supabase, clientName: ctx.clientName }
        ).catch(() => {});
      }
    }
  }

  return {
    actualMonths: actualByYm,
    perfManualByYm: manualByRowYm,
  };
}

/**
 * Strictly read-only dry-run preview for a full (including non-12-month)
 * Financial Year start-date change (`targetFyStartDate`, optional `targetSheetFyStartDate`).
 */
export async function previewReanchorClientFinancialYear({
  clientName = undefined,
  targetFyStartDate = undefined,
  targetSheetFyStartDate = null,
  supabase: sbOverride = null,
} = {}) {
  const cleanTargetFy = String(targetFyStartDate || "").trim().slice(0, 10);
  const targetPulseBase = computeFyCalendar(cleanTargetFy, { fyCount: 1 });
  if (!targetPulseBase) {
    throw new Error(`Invalid targetFyStartDate "${targetFyStartDate}". Expected YYYY-MM-DD.`);
  }

  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  const tki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true });
  if (!tki?.fy_start_date) {
    throw new Error(`Tenant KeyInfo missing fy_start_date for "${ctx.clientName}".`);
  }

  const dual = computeDualFyCalendars(tki);
  const oldPulseCal = dual.pulseFyCalendar;
  const oldBridgeCal = dual.bridgeFyCalendar;

  const cleanTargetSheet = targetSheetFyStartDate ? String(targetSheetFyStartDate).trim().slice(0, 10) : "";
  const resolvedSheetStartIso = cleanTargetSheet
    ? computeFyCalendar(cleanTargetSheet, { fyCount: 1 })?.fyStartIso || ""
    : addYearsToIsoDate_(targetPulseBase.fyStartIso, dual.bridgeOffsetYears);
  if (!resolvedSheetStartIso) {
    throw new Error(`Invalid targetSheetFyStartDate "${targetSheetFyStartDate}".`);
  }

  const sheetDiffFromPulse = monthsDiffBetweenIsoDates_(targetPulseBase.fyStartIso, resolvedSheetStartIso);
  if (sheetDiffFromPulse === null || sheetDiffFromPulse < 0 || sheetDiffFromPulse % MONTHS_PER_YEAR !== 0) {
    return {
      ok: true,
      canReanchor: false,
      blockedReason:
        "Google Sheet window start date must be equal to the Pulse financial year start date or a whole-year (+1y, +2y, ...) offset from it.",
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      currentPulseFyStartDate: oldPulseCal.fyStartIso,
      currentSheetFyStartDate: oldBridgeCal.fyStartIso,
      targetPulseFyStartDate: targetPulseBase.fyStartIso,
      targetSheetFyStartDate: resolvedSheetStartIso,
    };
  }

  const deltaMonths = monthsDiffBetweenIsoDates_(oldBridgeCal.fyStartIso, resolvedSheetStartIso) || 0;
  const pulseDeltaMonths = monthsDiffBetweenIsoDates_(oldPulseCal.fyStartIso, targetPulseBase.fyStartIso) || 0;
  const newPulseCal = computeFyCalendar(targetPulseBase.fyStartIso, { fyCount: oldPulseCal.fyCount });
  const newBridgeCal = computeFyCalendar(resolvedSheetStartIso, { fyCount: 3 });

  const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
  const rolling = await computeClientRollingHorizonModel(inputs);

  const leavingYms = oldBridgeCal.months.map((m) => m.ym).filter((ym) => !newBridgeCal.monthByYm.has(ym));
  const enteringYms = newBridgeCal.months.map((m) => m.ym).filter((ym) => !oldBridgeCal.monthByYm.has(ym));
  const leavingSet = new Set(leavingYms);

  const formulaWarnings = [];
  let cashAdjustmentsLeaving = 0;
  let cashAdjustmentsStaying = 0;
  for (const adj of inputs.cashAdjustments || []) {
    const cleanYm = String(adj.period_ym || "").trim();
    const ym = /^\d{4}-\d{2}$/.test(cleanYm)
      ? cleanYm
      : oldBridgeCal.months[(Number(adj.sheet_col_idx) || 0) - 1]?.ym || "";
    if (!ym) continue;
    if (leavingSet.has(ym)) cashAdjustmentsLeaving++;
    else if (newBridgeCal.monthByYm.has(ym)) {
      cashAdjustmentsStaying++;
      if (
        typeof adj.formula === "string" &&
        adj.formula.trim().startsWith("=") &&
        !isCanonicalCashBlueprintFormula(adj.formula, adj.sheet_row_num)
      ) {
        const res = shiftSheetMonthlyFormulaForWindow(adj.formula, "Cash", { deltaMonths });
        if (!res.inWindow) {
          formulaWarnings.push(...res.warnings.map((w) => `Cash R${adj.sheet_row_num} (${ym}): ${w}`));
        }
      }
    }
  }

  const ymLookups = buildClientHeaderYmLookups({
    rollups: {
      _outgoingsRollups: inputs.nbToFindRow?.outgoings_rollups,
      _budgetRollups: inputs.nbToFindRow?.budget_rollups,
      _salariesRollups: inputs.nbToFindRow?.salaries_rollups,
      ...(inputs.nbToFindRow?.reconciled_rollups || {}),
    },
  });
  formulaWarnings.push(
    ...collectFormulaShiftWarnings_(inputs.outgoingItems, "Outgoings", ymLookups.Outgoings?.colToYm, newBridgeCal, deltaMonths),
    ...collectFormulaShiftWarnings_(inputs.budgetItems, "Budget", ymLookups.Budget?.colToYm, newBridgeCal, deltaMonths),
    ...collectFormulaShiftWarnings_(inputs.employees, "Salaries", ymLookups.Salaries?.colToKey, newBridgeCal, deltaMonths)
  );

  const targetStartGlobalIdx = oldPulseCal.monthByYm.get(newBridgeCal.months[0]?.ym)?.index ?? -1;
  let openingCashCarry = {
    targetYm: newBridgeCal.months[0]?.ym || null,
    sourceClosingYm: null,
    usedActualClosing: false,
    value: Math.round((Number(tki?.opening_cash_balance) || 0) * 100) / 100,
    secondaryValue: Math.round((Number(tki?.opening_cash_balance) || 0) * 100) / 100,
  };
  if (targetStartGlobalIdx > 0) {
    const prevIdx = targetStartGlobalIdx - 1;
    const prevM = oldPulseCal.months[prevIdx];
    const r36 = rolling?.result?.cashResult?.rows?.R36?.[prevIdx];
    const r34 = rolling?.result?.cashResult?.rows?.R34?.[prevIdx];
    const r76 = rolling?.result?.cashResult?.rows?.R76?.[prevIdx];
    const hasAct = r36 !== "" && r36 !== null && r36 !== undefined && Number.isFinite(Number(r36));
    const round2 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : openingCashCarry.value);
    openingCashCarry = {
      targetYm: newBridgeCal.months[0]?.ym || null,
      sourceClosingYm: prevM?.ym || null,
      usedActualClosing: hasAct,
      value: hasAct ? round2(Number(r36)) : round2(r34),
      secondaryValue: hasAct ? round2(Number(r36)) : round2(r76),
    };
  }

  const perFyBudgetMapping = isBudgetPerFyEnabled(inputs.budgetItems, inputs.nbToFindRow?.budget_rollups)
    ? buildReanchorPerFyPreviewMap_(inputs.budgetItems, oldPulseCal, newPulseCal, pulseDeltaMonths)
    : [];

  return {
    ok: true,
    canReanchor: true,
    dryRun: true,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    deltaMonths,
    pulseDeltaMonths,
    currentPulseFyStartDate: oldPulseCal.fyStartIso,
    targetPulseFyStartDate: newPulseCal.fyStartIso,
    currentSheetFyStartDate: oldBridgeCal.fyStartIso,
    targetSheetFyStartDate: newBridgeCal.fyStartIso,
    targetBridgeOffsetYears: Math.round(sheetDiffFromPulse / MONTHS_PER_YEAR),
    currentPulseFyLabels: summarizeFyLabels_(oldPulseCal),
    targetPulseFyLabels: summarizeFyLabels_(newPulseCal),
    currentBridgeFyLabels: summarizeFyLabels_(oldBridgeCal),
    targetBridgeFyLabels: summarizeFyLabels_(newBridgeCal),
    leavingYms,
    enteringYms,
    counts: {
      cashAdjustmentsLeaving,
      cashAdjustmentsStaying,
      outgoingItemsTotal: (inputs.outgoingItems || []).length,
      budgetItemsTotal: (inputs.budgetItems || []).length,
      employeesTotal: (inputs.employees || []).length,
    },
    perFyBudgetMapping,
    openingCashCarry,
    formulaWarnings: formulaWarnings.slice(0, 50),
    hasClientSheet: Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)),
    sheetBridgeMode: String(ctx.sheetBridgeMode || "off").toLowerCase(),
  };
}

/**
 * Executes a full (including non-12-month) Financial Year re-anchor (`dryRun = true` by default),
 * shifting Pulse `fy_start_date` and Google Sheet `sheet_fy_start_date`, pooling & re-tagging
 * Per-FY Budget items, preserving Performance Actual/Forecast & manual rows by `YYYY-MM`,
 * shifting formulas & cell notes, carrying forward boundary Cash, and pushing to Google Sheets.
 */
export async function executeReanchorClientFinancialYear({
  clientName = undefined,
  targetFyStartDate = undefined,
  targetSheetFyStartDate = null,
  dryRun = true,
  deferOutboundPush = false,
  actorEmail = "",
} = {}) {
  if (dryRun !== false) {
    return {
      ...(await previewReanchorClientFinancialYear({
        clientName,
        targetFyStartDate,
        targetSheetFyStartDate,
      })),
      applied: false,
      dryRun: true,
    };
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  const hasLiveSheet =
    Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live";
  const reanchorLock = await acquireRolloverBridgeLock_(ctx.clientName, { failClosed: hasLiveSheet });
  let deferredReanchorLockHandoff = false;
  let reanchorState;

  try {
    reanchorState = await runWithBridgeLockHeldContext(ctx.clientName, async () => {
      /** @type {any} */
      let inboundPreFlush = null;
      if (hasLiveSheet) {
        inboundPreFlush = await checkAndSyncClientSheetBridge(ctx.clientName, {
          direction: "inbound",
          force: true,
        });
        if (inboundPreFlush?.skipped && inboundPreFlush?.lockUnavailable) {
          throw new Error(inboundPreFlush.reason || "Sheet Bridge lock unavailable; aborting financial year re-anchor.");
        }
      }

      const tki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true });
      if (!tki?.fy_start_date) {
        throw new Error(`Tenant KeyInfo missing fy_start_date for "${ctx.clientName}".`);
      }

      const preview = await previewReanchorClientFinancialYear({
        clientName: ctx.clientName,
        targetFyStartDate,
        targetSheetFyStartDate,
        supabase,
      });
      if (!preview.canReanchor) {
        throw new Error(preview.blockedReason || "Cannot re-anchor financial year with the specified dates.");
      }

      const dual = computeDualFyCalendars(tki);
      const oldPulseCal = dual.pulseFyCalendar;
      const oldBridgeCal = dual.bridgeFyCalendar;
      const newPulseCal = computeFyCalendar(preview.targetPulseFyStartDate, { fyCount: oldPulseCal.fyCount });
      const newBridgeCal = computeFyCalendar(preview.targetSheetFyStartDate, { fyCount: 3 });
      const deltaMonths = preview.deltaMonths;
      const pulseDeltaMonths = preview.pulseDeltaMonths;

      const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
      const rolling = await computeClientRollingHorizonModel(inputs);

      const existingExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? { ...tki.key_info_extra } : {};
      const carryoversMap =
        existingExtra.sheet_window_carryovers && typeof existingExtra.sheet_window_carryovers === "object"
          ? { ...existingExtra.sheet_window_carryovers }
          : {};
      const originHist =
        existingExtra.reanchor_origin_history && typeof existingExtra.reanchor_origin_history === "object"
          ? { ...existingExtra.reanchor_origin_history }
          : {};

      // Restore any synthetic boundary carryovers attached to the old Bridge window start before re-anchoring
      const oldWinStartYm = oldBridgeCal.months[0]?.ym;
      if (oldWinStartYm && Array.isArray(carryoversMap[oldWinStartYm])) {
        await restoreBoundaryCashCarryovers_({
          supabase,
          ctx,
          ledgerEntries: carryoversMap[oldWinStartYm],
          newBridgeCal,
        });
        delete carryoversMap[oldWinStartYm];
      }

      // Re-index Performance editable rows by YYYY-MM so Actual/Forecast & manual figures stay calendar-pinned
      const perfHistory = await reanchorPerformanceEditableRows_({
        supabase,
        ctx,
        oldPulseCal,
        newPulseCal,
        oldBridgeCal,
        newBridgeCal,
        deltaMonths,
        inputs,
        existingExtra,
      });

      // Re-project all operating inputs (Outgoings, Budget incl. Per-FY, Salaries, NBtoFind, OutgNotes, Cash)
      const freshInputs = await loadPureRelationalInputs(supabase, ctx.clientId);
      const reprojected = await reprojectTenantBridgeInputsForCalendarChange({
        supabase,
        ctx,
        oldBridgeCal,
        newBridgeCal,
        deltaMonths,
        pulseDeltaMonths,
        reanchorPerFyBudget: true,
        oldPulseCal,
        newPulseCal,
        inputs: freshInputs,
      });

      // Update opening cash balance & apply boundary carryovers if moving forward
      let nextOpeningCash = tki.opening_cash_balance;
      if (pulseDeltaMonths > 0) {
        if (!originHist[oldPulseCal.fyStartYm]) {
          originHist[oldPulseCal.fyStartYm] = {
            fyStartDate: oldPulseCal.fyStartIso,
            openingCashBalance: tki.opening_cash_balance ?? 0,
          };
        }
        const targetPulseStartIdx = oldPulseCal.monthByYm.get(newPulseCal.fyStartYm)?.index ?? -1;
        if (targetPulseStartIdx > 0) {
          const prevIdx = targetPulseStartIdx - 1;
          const r36 = rolling?.result?.cashResult?.rows?.R36?.[prevIdx];
          const r34 = rolling?.result?.cashResult?.rows?.R34?.[prevIdx];
          const hasAct = r36 !== "" && r36 !== null && r36 !== undefined && Number.isFinite(Number(r36));
          const carried = hasAct ? Number(r36) : Number(r34);
          if (Number.isFinite(carried)) {
            nextOpeningCash = Math.round(carried * 100) / 100;
          }
        }
      } else if (pulseDeltaMonths < 0 && originHist[newPulseCal.fyStartYm]) {
        nextOpeningCash = originHist[newPulseCal.fyStartYm].openingCashBalance;
        delete originHist[newPulseCal.fyStartYm];
      }

      const targetSheetIdxInOld = oldPulseCal.monthByYm.get(newBridgeCal.months[0]?.ym)?.index ?? -1;
      if (targetSheetIdxInOld > 0) {
        const freshAfterReproj = await loadPureRelationalInputs(supabase, ctx.clientId);
        const prevIdx = targetSheetIdxInOld - 1;
        const r36 = rolling?.result?.cashResult?.rows?.R36?.[prevIdx];
        const r34 = rolling?.result?.cashResult?.rows?.R34?.[prevIdx];
        const r76 = rolling?.result?.cashResult?.rows?.R76?.[prevIdx];
        const hasAct = r36 !== "" && r36 !== null && r36 !== undefined && Number.isFinite(Number(r36));
        const round2 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : nextOpeningCash || 0);
        const cashCarry = {
          usedActualClosing: hasAct,
          primaryValue: hasAct ? round2(Number(r36)) : round2(r34),
          secondaryValue: hasAct ? round2(Number(r36)) : round2(r76),
        };
        const appliedCarry = await applyBoundaryCashCarryovers_({
          supabase,
          ctx,
          rolling,
          tki,
          inputs: freshAfterReproj,
          targetStartGlobalIdx: targetSheetIdxInOld,
          newBridgeCal,
          cashCarry,
        });
        if (appliedCarry?.winStartYm && Array.isArray(appliedCarry.entries)) {
          carryoversMap[appliedCarry.winStartYm] = appliedCarry.entries;
        }
      }

      const derived = computeDerivedKeyInfoFields({
        fy_start_date: newPulseCal.fyStartIso,
        vat_quarters: tki.vat_quarters || "",
        revenue_or_income_mode: tki.revenue_or_income_mode || "Revenue",
        direct_costs_mode: tki.direct_costs_mode || "Contractors",
        existingCorpTaxDeadline: tki.corp_tax_deadline || "",
      });

      await upsertTenantKeyInfo(
        ctx,
        {
          ...tki,
          fy_start_date: newPulseCal.fyStartIso,
          sheet_fy_start_date: newBridgeCal.fyStartIso,
          fy_count: newPulseCal.fyCount,
          opening_cash_balance: nextOpeningCash,
          corp_tax_deadline: derived.corp_tax_deadline,
          vat_payment_months: derived.vat_payment_months,
          start_month_pattern: derived.start_month_pattern,
          key_info_extra: {
            ...existingExtra,
            fyStartSerial: derived.fyStartSerial,
            sheet_fy_start_date: newBridgeCal.fyStartIso,
            sheet_window_carryovers: carryoversMap,
            _cashFormulaOrigins: reprojected?.cashFormulaOrigins || existingExtra._cashFormulaOrigins || {},
            reanchor_origin_history: originHist,
            perf_editable_ym_history: perfHistory,
          },
        },
        { supabase }
      );

      // Persist updated statement_inputs into DAG state if present so next recalc preserves all historical months
      if (inputs._dagState?.id) {
        const prevSi = inputs._dagState.statement_inputs && typeof inputs._dagState.statement_inputs === "object"
          ? inputs._dagState.statement_inputs
          : {};
        const { error: dagUpdErr } = await supabase
          .from("pulse_calc_dag_states")
          .update({
            statement_inputs: {
              ...prevSi,
              actualMonths: { ...(prevSi.actualMonths || {}), ...(perfHistory.actualMonths || {}) },
              perfManualByYm: { ...(prevSi.perfManualByYm || {}), ...(perfHistory.perfManualByYm || {}) },
            },
            fy_start_date: newPulseCal.fyStartIso,
          })
          .eq("id", inputs._dagState.id)
          .eq("client_id", ctx.clientId);
        if (dagUpdErr) throw new Error(`Failed updating DAG state during window re-anchor: ${dagUpdErr.message}`);
      }

      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        persist: true,
        rollingHorizon: true,
        forceRefreshHeaders: true,
      });

      await Promise.allSettled([
        import("../relationalWorkspaceInputsService.js").then(({ invalidateClientYmLookupsCache }) =>
          invalidateClientYmLookupsCache(ctx.clientId)
        ),
        import("../masterEngineService.js").then(async ({ invalidateMasterEngineCache, markClientRecentDirectEdit }) => {
          invalidateMasterEngineCache(ctx.clientName, "client", null, { invalidateSheetContext: false });
          await markClientRecentDirectEdit(ctx.clientName).catch(() => {});
        }),
        import("../nativeMasterComparisonService.js").then(({ invalidateClientNativeMasterCompCache }) => {
          invalidateClientNativeMasterCompCache(ctx.clientName);
        }),
      ]);

      const shouldRefreshReanchorComp =
        ctx.masterComputeMode === "native" ||
        ctx.masterComputeMode === "shadow" ||
        ctx.comparisonExecMode === "relational";

      return {
        preview,
        oldPulseCal,
        oldBridgeCal,
        newPulseCal,
        newBridgeCal,
        deltaMonths,
        pulseDeltaMonths,
        nextOpeningCash,
        inboundPreFlush,
        shouldRefreshReanchorComp,
      };
    });
  } catch (err) {
    await reanchorLock.release();
    throw err;
  }

  const {
    preview,
    oldPulseCal,
    oldBridgeCal,
    newPulseCal,
    newBridgeCal,
    deltaMonths,
    pulseDeltaMonths,
    nextOpeningCash,
    inboundPreFlush,
    shouldRefreshReanchorComp,
  } = reanchorState;

  const runDeferredReanchorTasks_ = async () => {
    try {
      return await runWithBridgeLockHeldContext(ctx.clientName, async () => {
        if (shouldRefreshReanchorComp) {
          await import("../nativeMasterComparisonService.js")
            .then(({ computeAndPersistNativeMasterComparisons }) =>
              computeAndPersistNativeMasterComparisons(ctx, { source: "db" })
            )
            .catch(() => {});
        }
        if (hasLiveSheet) {
          return pushSupabaseClientToSheet(ctx.clientName).catch((err) => {
            console.warn(`[sheetBridgeWindow] Background FY re-anchor push failed (${ctx.clientName}):`, err?.message || err);
            return null;
          });
        }
        return null;
      });
    } finally {
      await reanchorLock.release();
    }
  };

  let outboundPush = null;
  if (deferOutboundPush && typeof waitUntil === "function") {
    const deferredPromise = runDeferredReanchorTasks_();
    try {
      deferredReanchorLockHandoff = true;
      waitUntil(deferredPromise);
    } catch {
      deferredReanchorLockHandoff = false;
      outboundPush = await deferredPromise;
    }
  } else {
    outboundPush = await runDeferredReanchorTasks_();
  }
  if (!deferredReanchorLockHandoff) {
    await reanchorLock.release();
  }

  await logPmaActivity({
    userEmail: actorEmail || "system",
    category: "SHEET_BRIDGE",
    action: "SHEET_BRIDGE_FY_REANCHOR",
    clientName: ctx.clientName,
    summary: `Re-anchored Financial Year ${deltaMonths > 0 ? `+${deltaMonths}` : deltaMonths}m (${oldPulseCal.fyStartIso} -> ${newPulseCal.fyStartIso}, Sheet ${oldBridgeCal.fyStartIso} -> ${newBridgeCal.fyStartIso})`,
  }).catch(() => {});

  return {
    ok: true,
    applied: true,
    dryRun: false,
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    deltaMonths,
    pulseDeltaMonths,
    previousPulseFyStartDate: oldPulseCal.fyStartIso,
    pulseFyStartDate: newPulseCal.fyStartIso,
    previousSheetFyStartDate: oldBridgeCal.fyStartIso,
    sheetFyStartDate: newBridgeCal.fyStartIso,
    ...(deferOutboundPush ? { outboundPushScheduled: Boolean(hasLiveSheet) } : {}),
    bridgeOffsetYears: preview.targetBridgeOffsetYears,
    openingCashCarryValue: preview.openingCashCarry?.value ?? nextOpeningCash,
    inboundPreFlush: inboundPreFlush ? { synced: !inboundPreFlush.skipped } : null,
    outboundPushed: Boolean(outboundPush?.ok || outboundPush?.pushed || outboundPush),
  };
}

function reprojectEntityNotesAndFormulas_({
  record,
  entityType,
  tabName,
  oldColToKey,
  newKeyToCol,
  newBridgeCal,
  oldBridgeCal,
  deltaMonths,
  fieldToBaseCol,
  monthlyColPredicate,
  scalarStripCols = null,
  isSalaryBudget = false,
}) {
  const split = splitEntityFormulasAndNotes({
    entityType,
    record,
    tabName,
    colToYm: oldColToKey,
  });
  const prevFf = record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : {};
  const prevFn = record.field_notes && typeof record.field_notes === "object" ? record.field_notes : {};
  const prevCustomF = record.custom_formulas && typeof record.custom_formulas === "object" ? record.custom_formulas : {};
  const prevCellNotes = record.cell_notes && typeof record.cell_notes === "object" ? record.cell_notes : {};

  // Merge field_notes: fresh split (current cell_notes + out-of-window prevFn) wins, plus scalar prevFn keys not overridden
  const nextFn = {};
  for (const [k, v] of Object.entries(prevFn)) {
    if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && String(v).trim() !== "") {
      nextFn[k] = String(v);
    }
  }
  for (const [k, v] of Object.entries(split.fieldNotes || {})) {
    if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && String(v).trim() !== "") {
      nextFn[k] = String(v);
    }
  }

  // Merge field_formulas (arithmetic/semantic only — coordinates never appear here)
  const nextFf = {};
  for (const [k, v] of Object.entries(prevFf)) {
    if (!PROTOTYPE_KEYS.has(k) && typeof v === "string" && v.trim().startsWith("=")) {
      nextFf[k] = v;
    }
  }
  for (const [k, v] of Object.entries(split.fieldFormulas || {})) {
    if (!PROTOTYPE_KEYS.has(k) && typeof v === "string" && v.trim().startsWith("=")) {
      nextFf[k] = v;
    }
  }

  // Re-project cell_notes: preserve non-monthly scalars, re-map in-window ym:* keys, clear vacated monthly coordinates
  const nextCellNotes = {};
  for (const [k, v] of Object.entries(prevCellNotes)) {
    if (PROTOTYPE_KEYS.has(k) || !v) continue;
    const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
    if (Number.isInteger(c)) {
      if (monthlyColPredicate(c)) continue;
      if (scalarStripCols && scalarStripCols.has(c)) continue;
    }
    nextCellNotes[k] = String(v);
  }
  for (const [semKey, nVal] of Object.entries(nextFn)) {
    if (PROTOTYPE_KEYS.has(semKey) || !nVal) continue;
    if (fieldToBaseCol && fieldToBaseCol.has(semKey)) {
      nextCellNotes[String(fieldToBaseCol.get(semKey))] = String(nVal);
      continue;
    }
    if (semKey.startsWith("ym:")) {
      const rest = semKey.slice(3);
      const targetCol = newKeyToCol.get(rest);
      if (Number.isInteger(targetCol)) {
        nextCellNotes[String(targetCol)] = String(nVal);
      }
    }
  }

  // Re-project custom_formulas preserving canonical positional templates, scalars, _ymFormulas, _ymFormulaOrigins, _ymFgOverrides
  const nextCustomF = {};
  const nextYmFormulas =
    prevCustomF._ymFormulas && typeof prevCustomF._ymFormulas === "object" && !Array.isArray(prevCustomF._ymFormulas)
      ? { ...prevCustomF._ymFormulas }
      : {};
  const nextYmOrigins =
    prevCustomF._ymFormulaOrigins &&
    typeof prevCustomF._ymFormulaOrigins === "object" &&
    !Array.isArray(prevCustomF._ymFormulaOrigins)
      ? { ...prevCustomF._ymFormulaOrigins }
      : {};
  const nextYmFg =
    prevCustomF._ymFgOverrides &&
    typeof prevCustomF._ymFgOverrides === "object" &&
    !Array.isArray(prevCustomF._ymFgOverrides)
      ? { ...prevCustomF._ymFgOverrides }
      : {};

  for (const [k, v] of Object.entries(prevCustomF)) {
    if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
    const isFg = k.startsWith("fg:");
    const rawColStr = isFg ? k.slice(3) : k;
    const c = /^\d+$/.test(rawColStr) ? parseInt(rawColStr, 10) : NaN;
    if (!Number.isInteger(c)) {
      nextCustomF[k] = v;
      continue;
    }
    if (!monthlyColPredicate(c)) {
      if (isSalaryBudget && (c === 5 || c === 71 || c === 76)) continue;
      if (scalarStripCols && scalarStripCols.has(c)) continue;
      nextCustomF[k] = v;
      continue;
    }
    if (isFg) {
      const ymKey = oldColToKey.get(c);
      if (ymKey) nextYmFg[ymKey] = v;
      continue;
    }
    if (isCanonicalPositionalMonthlyFormula(tabName, record, rawColStr, v)) {
      if (!isSalaryBudget) {
        nextCustomF[k] = v;
      }
      continue;
    }
    if (typeof v === "string" && v.trim().startsWith("=")) {
      const ymKey = oldColToKey.get(c);
      if (ymKey && (!Object.prototype.hasOwnProperty.call(nextYmOrigins, ymKey) || v !== nextYmFormulas[ymKey])) {
        nextYmOrigins[ymKey] = {
          formula: v,
          windowStartYm: oldBridgeCal.fyStartYm,
        };
      }
      if (ymKey) {
        nextYmFormulas[ymKey] = v;
      }
    }
  }

  for (const [ymKey, fVal] of Object.entries(nextYmFormulas)) {
    if (PROTOTYPE_KEYS.has(ymKey) || typeof fVal !== "string" || !fVal.trim().startsWith("=")) continue;
    const origin = nextYmOrigins[ymKey];
    let effectiveFormula = fVal;
    let formulaInWindow = true;
    if (origin?.formula && origin?.windowStartYm) {
      const netDm = monthsDiffBetweenIsoDates_(`${origin.windowStartYm}-01`, newBridgeCal.fyStartIso);
      if (Number.isInteger(netDm)) {
        const res = shiftSheetMonthlyFormulaForWindow(origin.formula, tabName, { deltaMonths: netDm });
        if (res.inWindow) effectiveFormula = res.shiftedFormula;
        else formulaInWindow = false;
      }
    } else if (deltaMonths !== 0) {
      const res = shiftSheetMonthlyFormulaForWindow(fVal, tabName, { deltaMonths });
      if (res.inWindow) effectiveFormula = res.shiftedFormula;
      else formulaInWindow = false;
    }
    if (!formulaInWindow) {
      // Preserve nextYmFormulas / origin for rollback restoration (cat106.2), but never emit unshifted A1 ref into nextCustomF (B04-07)
      continue;
    }
    nextYmFormulas[ymKey] = effectiveFormula;
    const targetCol = newKeyToCol.get(ymKey);
    if (Number.isInteger(targetCol)) {
      nextCustomF[String(targetCol)] = effectiveFormula;
    }
  }

  for (const [ymKey, fgVal] of Object.entries(nextYmFg)) {
    if (PROTOTYPE_KEYS.has(ymKey)) continue;
    const targetCol = newKeyToCol.get(ymKey);
    if (Number.isInteger(targetCol)) {
      nextCustomF[`fg:${targetCol}`] = fgVal;
    }
  }

  if (Object.keys(nextYmFormulas).length > 0) nextCustomF._ymFormulas = nextYmFormulas;
  if (Object.keys(nextYmOrigins).length > 0) nextCustomF._ymFormulaOrigins = nextYmOrigins;
  if (Object.keys(nextYmFg).length > 0) nextCustomF._ymFgOverrides = nextYmFg;

  return { nextFf, nextFn, nextCellNotes, nextCustomF };
}

/**
 * @param {{
 *   supabase?: any,
 *   clientId?: string | null,
 *   clientName?: string,
 *   targetFirstYm?: string,
 *   prevDual?: any,
 *   newDual?: any,
 *   pulseDm?: number,
 *   tki?: any,
 *   prevOriginHist?: Record<string, any>,
 *   currentOpeningCash?: any,
 *   writeAnchoredRow?: boolean,
 * }} params
 */
export async function resolveAndApplyReanchorOpeningCash({
  supabase,
  clientId,
  clientName = "",
  targetFirstYm = "",
  prevDual = null,
  newDual = null,
  pulseDm = 0,
  tki = null,
  prevOriginHist = {},
  currentOpeningCash = null,
  writeAnchoredRow = true,
} = {}) {
  const originHist = prevOriginHist && typeof prevOriginHist === "object" ? { ...prevOriginHist } : {};
  const fallbackOpen = (() => {
    const direct = currentOpeningCash ?? tki?.opening_cash_balance ?? tki?.key_info_extra?.opening_cash_balance;
    return direct !== undefined && direct !== null && direct !== "" && Number.isFinite(Number(direct))
      ? Math.round(Number(direct) * 100) / 100
      : null;
  })();
  let nextOpeningCash = fallbackOpen;
  let resolvedFrom = "existing";

  if (!supabase || !clientId) {
    return { openingCashBalance: nextOpeningCash, prevOriginHist: originHist, resolvedFrom };
  }

  const effTargetYm = String(targetFirstYm || newDual?.pulseFyCalendar?.fyStartYm || "").trim();

  let existingR4Adj = null;
  if (pulseDm > 0 && prevDual?.pulseFyCalendar && effTargetYm) {
    if (!originHist[prevDual.pulseFyCalendar.fyStartYm]) {
      originHist[prevDual.pulseFyCalendar.fyStartYm] = {
        fyStartDate: prevDual.pulseFyCalendar.fyStartIso,
        openingCashBalance: tki?.opening_cash_balance ?? tki?.key_info_extra?.opening_cash_balance ?? 0,
      };
    }

    // 1. Prefer explicit M0 opening balance adjustment (Row 4 / Row 45) at targetFirstYm
    const { data: adjRows } = await supabase
      .from("pulse_cash_adjustments")
      .select("id, sheet_row_num, section_key, line_key, semantic_line_key, numeric_value, raw_value")
      .eq("client_id", clientId)
      .eq("period_ym", effTargetYm)
      .in("sheet_row_num", [4, 45])
      .limit(10);
    const adjByRow = new Map((adjRows || []).map((r) => [Number(r.sheet_row_num), r]));
    existingR4Adj = (adjRows || []).find((r) => Number(r.sheet_row_num) === 4 && String(r.section_key || "primary") === "primary") || adjByRow.get(4) || null;
    const adjR4 = existingR4Adj || adjByRow.get(45) || null;
    const adjVal = adjR4 ? (adjR4.numeric_value ?? adjR4.raw_value) : null;
    if (adjVal !== null && adjVal !== undefined && adjVal !== "" && Number.isFinite(Number(adjVal))) {
      nextOpeningCash = Math.round(Number(adjVal) * 100) / 100;
      resolvedFrom = "cash_adjustment_m0";
    } else {
      // 2. Fall back to closing balance in prevYm from pulse_cashflow_lines (array, map, or fy_months_by_index)
      const targetIdx = prevDual.pulseFyCalendar.monthByYm?.get(effTargetYm)?.index ?? -1;
      if (targetIdx > 0) {
        const prevIdx = targetIdx - 1;
        const prevYm = prevDual.pulseFyCalendar.months?.[prevIdx]?.ym || "";
        const pickLineVal_ = (lineRow) => {
          if (!lineRow) return NaN;
          const byIdx = lineRow.fy_months_by_index;
          if (byIdx && typeof byIdx === "object" && !Array.isArray(byIdx)) {
            const v = byIdx[String(prevIdx)] ?? (prevYm ? byIdx[prevYm] : undefined);
            if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) return Number(v);
          } else if (Array.isArray(byIdx) && byIdx[prevIdx] !== "" && byIdx[prevIdx] !== null && byIdx[prevIdx] !== undefined) {
            if (Number.isFinite(Number(byIdx[prevIdx]))) return Number(byIdx[prevIdx]);
          }
          const mv = lineRow.monthly_values;
          if (Array.isArray(mv)) {
            const v = mv[prevIdx];
            if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) return Number(v);
          } else if (mv && typeof mv === "object") {
            const v = (prevYm ? mv[prevYm] : undefined) ?? mv[String(prevIdx)];
            if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) return Number(v);
          }
          return NaN;
        };
        let cashRows = null;
        const cRes = await supabase
          .from("pulse_cashflow_lines")
          .select("row_index, monthly_values, fy_months_by_index")
          .eq("client_id", clientId)
          .in("row_index", [34, 36]);
        if (cRes.error && String(cRes.error.code || "").toUpperCase() === "42703") {
          const fbRes = await supabase
            .from("pulse_cashflow_lines")
            .select("row_index, monthly_values")
            .eq("client_id", clientId)
            .in("row_index", [34, 36]);
          cashRows = fbRes.data || [];
        } else {
          cashRows = cRes.data || [];
        }
        const byRow = new Map((cashRows || []).map((r) => [Number(r.row_index), r]));
        const r36 = pickLineVal_(byRow.get(36));
        const r34 = pickLineVal_(byRow.get(34));
        const carried = Number.isFinite(r36) ? r36 : r34;
        if (Number.isFinite(carried)) {
          nextOpeningCash = Math.round(carried * 100) / 100;
          resolvedFrom = Number.isFinite(r36) ? "cashflow_actual_r36" : "cashflow_forecast_r34";
        }
      }
    }
  } else if (pulseDm < 0 && effTargetYm && originHist[effTargetYm]) {
    nextOpeningCash = originHist[effTargetYm].openingCashBalance;
    delete originHist[effTargetYm];
    resolvedFrom = "origin_history";
  }

  // Persist opening_cash_balance into key_info_extra (+ top-level column with 42703 fallback)
  if (nextOpeningCash !== null && Number.isFinite(Number(nextOpeningCash))) {
    const cleanVal = Math.round(Number(nextOpeningCash) * 100) / 100;
    const baseExtra =
      tki?.key_info_extra && typeof tki.key_info_extra === "object"
        ? { ...tki.key_info_extra }
        : {};
    baseExtra.opening_cash_balance = cleanVal;
    const updPayload = { opening_cash_balance: cleanVal, key_info_extra: baseExtra };
    let { error: tkiErr } = await supabase
      .from("tenant_key_info")
      .update(updPayload)
      .eq("client_id", clientId);
    if (tkiErr) {
      const code = String(tkiErr.code || "").toUpperCase();
      const msg = String(tkiErr.message || "").toLowerCase();
      if (code === "42703" || code === "PGRST204" || msg.includes("opening_cash_balance")) {
        const { error: fbErr } = await supabase
          .from("tenant_key_info")
          .update({ key_info_extra: baseExtra })
          .eq("client_id", clientId);
        if (fbErr) console.warn(`[resolveAndApplyReanchorOpeningCash] Fallback tki update warning: ${fbErr.message}`);
      } else {
        console.warn(`[resolveAndApplyReanchorOpeningCash] tki update warning: ${tkiErr.message}`);
      }
    }

    if (writeAnchoredRow && effTargetYm && /^\d{4}-\d{2}$/.test(effTargetYm)) {
      if (!existingR4Adj) {
        const { data: curR4Rows, error: r4FetchErr } = await supabase
          .from("pulse_cash_adjustments")
          .select("id, line_key, semantic_line_key")
          .eq("client_id", clientId)
          .eq("section_key", "primary")
          .eq("sheet_row_num", 4)
          .eq("period_ym", effTargetYm)
          .limit(10);
        if (r4FetchErr) {
          console.warn(`[resolveAndApplyReanchorOpeningCash] M0 R4 lookup warning: ${r4FetchErr.message}`);
        } else if (Array.isArray(curR4Rows) && curR4Rows.length > 0) {
          existingR4Adj =
            curR4Rows.find((r) => String(r.semantic_line_key || "").trim() === "Opening balance") ||
            curR4Rows.find((r) => String(r.semantic_line_key || "").trim() !== "primary.opening_cash_balance") ||
            curR4Rows[0];
        }
      }
      const r4SemanticKey = String(existingR4Adj?.semantic_line_key || "").trim() || "Opening balance";
      const r4LineKey = String(existingR4Adj?.line_key || "").trim() || r4SemanticKey;
      const { error: upErr } = await supabase
        .from("pulse_cash_adjustments")
        .upsert(
          {
            client_id: clientId,
            client_name: clientName || tki?.client_name || "",
            sheet_row_num: 4,
            sheet_col_idx: 1,
            section_key: "primary",
            semantic_line_key: r4SemanticKey,
            period_ym: effTargetYm,
            line_key: r4LineKey,
            numeric_value: cleanVal,
            raw_value: cleanVal,
            formula: "",
            semantic_formula: "",
            cell_note: "",
            updated_at: new Date().toISOString(),
          },
          { onConflict: "client_id,section_key,period_ym,semantic_line_key" }
        );
      if (upErr) {
        console.warn(`[resolveAndApplyReanchorOpeningCash] M0 cash adj upsert warning: ${upErr.message}`);
      } else {
        const { error: dupDelErr } = await supabase
          .from("pulse_cash_adjustments")
          .delete()
          .eq("client_id", clientId)
          .eq("section_key", "primary")
          .eq("sheet_row_num", 4)
          .eq("period_ym", effTargetYm)
          .neq("semantic_line_key", r4SemanticKey);
        if (dupDelErr) {
          console.warn(`[resolveAndApplyReanchorOpeningCash] M0 duplicate R4 cleanup warning: ${dupDelErr.message}`);
        }
      }
    }
  }

  return { openingCashBalance: nextOpeningCash, prevOriginHist: originHist, resolvedFrom };
}

export async function reprojectTenantBridgeInputsForCalendarChange({
  supabase = undefined,
  ctx = undefined,
  oldBridgeCal = undefined,
  newBridgeCal = undefined,
  dy = 0,
  deltaMonths = null,
  pulseDeltaMonths = null,
  reanchorPerFyBudget = false,
  oldPulseCal = null,
  newPulseCal = null,
  inputs = null,
} = {}) {
  const loadedInputs = inputs || (await loadPureRelationalInputs(supabase, ctx.clientId));
  const dm = Number.isInteger(deltaMonths) ? deltaMonths : Number(dy || 0) * MONTHS_PER_YEAR;
  const pdm = Number.isInteger(pulseDeltaMonths) ? pulseDeltaMonths : dm;
  const { stdColToYm, salColToKey } = buildOldBridgeColToYm_(oldBridgeCal);
  const { stdColToYm: newStdColToYm, salColToKey: newSalColToKey } = buildOldBridgeColToYm_(newBridgeCal);
  const newStdYmToCol = new Map([...newStdColToYm.entries()].map(([c, ym]) => [ym, c]));
  const newSalKeyToCol = new Map([...newSalColToKey.entries()].map(([c, k]) => [k, c]));
  const newSalLookup = { keyToCol: newSalKeyToCol };
  const stdMonthlySet = new Set(MONTHLY_48_COLS);
  const nowIso = new Date().toISOString();

  const outgoingUpdateTasks = [];
  for (const item of loadedInputs.outgoingItems || []) {
    if (!item?.id) continue;
    const fromCol = convertColMapToYmMap(item.monthly_amounts || {}, stdColToYm);
    const prevYm = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const { nextFf, nextFn, nextCellNotes, nextCustomF } = reprojectEntityNotesAndFormulas_({
      record: item,
      entityType: "outgoing_item",
      tabName: "Outgoings",
      oldColToKey: stdColToYm,
      newKeyToCol: newStdYmToCol,
      newBridgeCal,
      oldBridgeCal,
      deltaMonths: dm,
      fieldToBaseCol: OUTGOING_FIELD_TO_BASE_COL,
      monthlyColPredicate: (c) => stdMonthlySet.has(c),
    });
    const nextMonthlyAmounts = convertYmMapToColMap(mergedYm, newStdYmToCol);
    let nextFyTotals = item.fy_totals;
    if (Number(item.sheet_row_num) === 112 && dm !== 0) {
      const prevFt = item.fy_totals && typeof item.fy_totals === "object" ? item.fy_totals : {};
      if (dm % MONTHS_PER_YEAR === 0) {
        const dyShift = dm / MONTHS_PER_YEAR;
        const shiftedFt = {};
        for (const [k, v] of Object.entries(prevFt)) {
          if (PROTOTYPE_KEYS.has(k)) continue;
          const idxNum = Number(k);
          if (idxNum >= 1 && idxNum <= 3) {
            const targetIdx = idxNum - dyShift;
            if (targetIdx >= 1 && targetIdx <= 3) shiftedFt[String(targetIdx)] = v;
          } else {
            const totColIdx = OUTGOINGS_TOTAL_COLS.indexOf(idxNum);
            if (totColIdx >= 0) {
              const targetTotIdx = totColIdx - dyShift;
              if (targetTotIdx >= 0 && targetTotIdx < OUTGOINGS_TOTAL_COLS.length) {
                shiftedFt[String(OUTGOINGS_TOTAL_COLS[targetTotIdx])] = v;
              }
            } else {
              shiftedFt[k] = v;
            }
          }
        }
        nextFyTotals = shiftedFt;
        for (const tc of OUTGOINGS_TOTAL_COLS) {
          delete nextCustomF[String(tc)];
        }
        const prevCf = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
        for (let i = 0; i < OUTGOINGS_TOTAL_COLS.length; i++) {
          const oldTc = OUTGOINGS_TOTAL_COLS[i];
          const oldF = prevCf[String(oldTc)];
          if (typeof oldF !== "string" || !oldF.trim().startsWith("=")) continue;
          const targetIdx = i - dyShift;
          if (targetIdx < 0 || targetIdx >= OUTGOINGS_TOTAL_COLS.length) continue;
          const sh = shiftSheetMonthlyFormulaForWindow(oldF, "Outgoings", { deltaMonths: dm });
          if (sh.inWindow) {
            nextCustomF[String(OUTGOINGS_TOTAL_COLS[targetIdx])] = sh.shiftedFormula;
          }
        }
      } else {
        for (const tc of OUTGOINGS_TOTAL_COLS) {
          delete nextCustomF[String(tc)];
        }
      }
    }
    if (
      Object.keys(mergedYm).length > Object.keys(prevYm).length ||
      JSON.stringify(nextMonthlyAmounts) !== JSON.stringify(item.monthly_amounts || {}) ||
      JSON.stringify(nextFyTotals || {}) !== JSON.stringify(item.fy_totals || {}) ||
      JSON.stringify(nextFf) !== JSON.stringify(item.field_formulas || {}) ||
      JSON.stringify(nextFn) !== JSON.stringify(item.field_notes || {}) ||
      JSON.stringify(nextCellNotes) !== JSON.stringify(item.cell_notes || {}) ||
      JSON.stringify(nextCustomF) !== JSON.stringify(item.custom_formulas || {})
    ) {
      outgoingUpdateTasks.push(() =>
        supabase
          .from("pulse_outgoing_items")
          .update({
            monthly_ym_amounts: mergedYm,
            monthly_amounts: nextMonthlyAmounts,
            ...(Number(item.sheet_row_num) === 112 ? { fy_totals: nextFyTotals } : {}),
            field_formulas: nextFf,
            field_notes: nextFn,
            cell_notes: nextCellNotes,
            custom_formulas: nextCustomF,
            updated_at: nowIso,
          })
          .eq("id", item.id)
          .eq("client_id", ctx.clientId)
          .then(({ error: uErr }) => {
            if (uErr) throw new Error(`Failed backfilling outgoing item YYYY-MM: ${uErr.message}`);
          })
      );
    }
  }
  for (let i = 0; i < outgoingUpdateTasks.length; i += 10) {
    await Promise.all(outgoingUpdateTasks.slice(i, i + 10).map((fn) => fn()));
  }

  // Budget items (supporting shared rows AND Per-FY `fy_start_ym` rows)
  const rawBudgets = loadedInputs.budgetItems || [];
  const perFyBudgetEnabled = isBudgetPerFyEnabled(rawBudgets, loadedInputs.nbToFindRow?.budget_rollups);
  const reprojectedBudgets = [];
  for (const bItem of rawBudgets) {
    if (!bItem?.id) continue;
    const fromCol = convertColMapToYmMap(bItem.monthly_values || {}, stdColToYm);
    const prevYm = bItem.monthly_ym_values && typeof bItem.monthly_ym_values === "object" ? bItem.monthly_ym_values : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const rn = Number(bItem.sheet_row_num);
    const isSalBud = bItem.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
    const { nextFf, nextFn, nextCellNotes, nextCustomF } = reprojectEntityNotesAndFormulas_({
      record: bItem,
      entityType: "budget_item",
      tabName: "Budget",
      oldColToKey: stdColToYm,
      newKeyToCol: newStdYmToCol,
      newBridgeCal,
      oldBridgeCal,
      deltaMonths: dm,
      fieldToBaseCol: BUDGET_FIELD_TO_BASE_COL,
      monthlyColPredicate: (c) => stdMonthlySet.has(c),
      scalarStripCols: bItem.fy_start_ym ? BUDGET_PER_FY_EXTRA_SCALAR_COLS : null,
      isSalaryBudget: isSalBud,
    });
    reprojectedBudgets.push({
      orig: bItem,
      fy_start_ym: bItem.fy_start_ym || null,
      mergedYm,
      nextFf,
      nextFn,
      nextCellNotes,
      nextCustomF,
    });
  }

  // If non-12-month Financial Year re-anchor is active and Per-FY Budget is enabled, pool & redistribute across FY boundaries
  if (reanchorPerFyBudget && perFyBudgetEnabled && pdm !== 0 && pdm % MONTHS_PER_YEAR !== 0 && newPulseCal) {
    const groups = new Map();
    const occByFyAndName = new Map();
    for (const rb of reprojectedBudgets) {
      const rn = Number(rb.orig.sheet_row_num);
      const isPerFy = Boolean(rb.fy_start_ym) && isPerFyBudgetSection(rb.orig.section, Number.isInteger(rn) ? rn : null);
      if (!isPerFy) continue;
      const normName = String(rb.orig.name || "").trim().toLowerCase();
      let gKey;
      if (normName) {
        const occKey = `${rb.fy_start_ym}::${rb.orig.section}::${normName}`;
        const occIdx = occByFyAndName.get(occKey) || 0;
        occByFyAndName.set(occKey, occIdx + 1);
        gKey = `${rb.orig.section}::name:${normName}#${occIdx}`;
      } else {
        gKey = Number.isInteger(rn) ? `${rb.orig.section}::row:${rn}` : `${rb.orig.section}::id:${rb.orig.id}`;
      }
      if (!groups.has(gKey)) groups.set(gKey, []);
      groups.get(gKey).push(rb);
    }

    const extendedNewPulseCal = computeFyCalendar(newPulseCal.fyStartIso, {
      fyCount: Math.max(12, newPulseCal.fyCount + 4),
    });

    for (const grp of groups.values()) {
      const pooledValues = {};
      const pooledFn = {};
      const pooledFf = {};
      const pooledYmFormulas = {};
      const pooledYmOrigins = {};
      const pooledYmFg = {};

      for (const rb of grp) {
        for (const [ym, v] of Object.entries(rb.mergedYm || {})) {
          if (!PROTOTYPE_KEYS.has(ym) && v !== undefined && v !== null && v !== "") pooledValues[ym] = v;
        }
        for (const [k, v] of Object.entries(rb.nextFn || {})) {
          if (!PROTOTYPE_KEYS.has(k) && k.startsWith("ym:") && v) pooledFn[k] = v;
        }
        for (const [k, v] of Object.entries(rb.nextFf || {})) {
          if (!PROTOTYPE_KEYS.has(k) && k.startsWith("ym:") && v) pooledFf[k] = v;
        }
        for (const [k, v] of Object.entries(rb.nextCustomF?._ymFormulas || {})) {
          if (!PROTOTYPE_KEYS.has(k) && v) pooledYmFormulas[k] = v;
        }
        for (const [k, v] of Object.entries(rb.nextCustomF?._ymFormulaOrigins || {})) {
          if (!PROTOTYPE_KEYS.has(k) && v) pooledYmOrigins[k] = v;
        }
        for (const [k, v] of Object.entries(rb.nextCustomF?._ymFgOverrides || {})) {
          if (!PROTOTYPE_KEYS.has(k)) pooledYmFg[k] = v;
        }
        rb.fy_start_ym = addMonthsToYm_(rb.fy_start_ym, pdm);
        rb.mergedYm = {};
        for (const k of Object.keys(rb.nextFn)) {
          if (k.startsWith("ym:")) delete rb.nextFn[k];
        }
        for (const k of Object.keys(rb.nextFf)) {
          if (k.startsWith("ym:")) delete rb.nextFf[k];
        }
        for (const k of Object.keys(rb.nextCellNotes)) {
          if (/^\d+$/.test(k) && stdMonthlySet.has(parseInt(k, 10))) delete rb.nextCellNotes[k];
        }
        for (const k of Object.keys(rb.nextCustomF)) {
          if (!k.startsWith("_")) {
            const rawC = k.startsWith("fg:") ? k.slice(3) : k;
            if (/^\d+$/.test(rawC) && stdMonthlySet.has(parseInt(rawC, 10))) delete rb.nextCustomF[k];
          }
        }
        delete rb.nextCustomF._ymFormulas;
        delete rb.nextCustomF._ymFormulaOrigins;
        delete rb.nextCustomF._ymFgOverrides;
      }

      const byFyStart = new Map();
      const sortedGrp = [...grp].sort((a, b) => String(a.fy_start_ym || "").localeCompare(String(b.fy_start_ym || "")));
      for (const rb of sortedGrp) {
        if (rb.fy_start_ym) byFyStart.set(rb.fy_start_ym, rb);
      }
      const fallbackFirst = sortedGrp[0];
      const fallbackLast = sortedGrp[sortedGrp.length - 1];
      const pickOwnerForYm_ = (ym) => {
        const ownerFyYm = resolvePulseFyStartYmForCalendarMonth_(ym, extendedNewPulseCal);
        if (ownerFyYm && byFyStart.has(ownerFyYm)) return byFyStart.get(ownerFyYm);
        if (fallbackFirst?.fy_start_ym && ym < fallbackFirst.fy_start_ym) return fallbackFirst;
        return fallbackLast || fallbackFirst;
      };

      for (const [ym, v] of Object.entries(pooledValues)) {
        const target = pickOwnerForYm_(ym);
        if (target) target.mergedYm[ym] = v;
      }
      for (const [k, v] of Object.entries(pooledFn)) {
        const ym = k.slice(3, 10);
        const target = pickOwnerForYm_(ym);
        if (target) {
          target.nextFn[k] = v;
          const col = newStdYmToCol.get(ym);
          if (Number.isInteger(col)) target.nextCellNotes[String(col)] = String(v);
        }
      }
      for (const [k, v] of Object.entries(pooledFf)) {
        const ym = k.slice(3, 10);
        const target = pickOwnerForYm_(ym);
        if (target) target.nextFf[k] = v;
      }
      for (const [ym, fVal] of Object.entries(pooledYmFormulas)) {
        const target = pickOwnerForYm_(ym);
        if (!target) continue;
        if (!target.nextCustomF._ymFormulas) target.nextCustomF._ymFormulas = {};
        if (!target.nextCustomF._ymFormulaOrigins) target.nextCustomF._ymFormulaOrigins = {};
        const origin = pooledYmOrigins[ym];
        let effF = fVal;
        let formulaInWindow = true;
        if (origin?.formula && origin?.windowStartYm) {
          target.nextCustomF._ymFormulaOrigins[ym] = origin;
          const netDm = monthsDiffBetweenIsoDates_(`${origin.windowStartYm}-01`, newBridgeCal.fyStartIso);
          if (Number.isInteger(netDm)) {
            const sh = shiftSheetMonthlyFormulaForWindow(origin.formula, "Budget", { deltaMonths: netDm });
            if (sh.inWindow) effF = sh.shiftedFormula;
            else formulaInWindow = false;
          }
        }
        target.nextCustomF._ymFormulas[ym] = effF;
        if (!formulaInWindow) continue;
        const col = newStdYmToCol.get(ym);
        if (Number.isInteger(col)) target.nextCustomF[String(col)] = effF;
      }
      for (const [ym, fgVal] of Object.entries(pooledYmFg)) {
        const target = pickOwnerForYm_(ym);
        if (!target) continue;
        if (!target.nextCustomF._ymFgOverrides) target.nextCustomF._ymFgOverrides = {};
        target.nextCustomF._ymFgOverrides[ym] = fgVal;
        const col = newStdYmToCol.get(ym);
        if (Number.isInteger(col)) target.nextCustomF[`fg:${col}`] = fgVal;
      }
    }
  }

  const budgetUpdateTasks = [];
  for (const rb of reprojectedBudgets) {
    const bItem = rb.orig;
    const isPerFyItem = Boolean(rb.fy_start_ym) && isPerFyBudgetSection(bItem.section, Number(bItem.sheet_row_num));
    let itemYmToCol = newStdYmToCol;
    if (isPerFyItem) {
      const fIdx = [0, 12, 24].findIndex((off) => newBridgeCal.months?.[off]?.ym === rb.fy_start_ym);
      itemYmToCol = new Map();
      if (fIdx >= 0) {
        const startOff = fIdx * 12;
        for (let m = 0; m < 12; m++) {
          const ym = newBridgeCal.months?.[startOff + m]?.ym;
          const c = MONTHLY_48_COLS[startOff + m];
          if (ym && Number.isInteger(c)) itemYmToCol.set(ym, c);
        }
      }
      // Restrict per-FY item's projected cell_notes & monthly custom_formulas to its active FY band columns
      for (const k of Object.keys(rb.nextCellNotes)) {
        const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
        if (Number.isInteger(c) && stdMonthlySet.has(c)) delete rb.nextCellNotes[k];
      }
      for (const [semKey, nVal] of Object.entries(rb.nextFn)) {
        if (!semKey.startsWith("ym:") || !nVal) continue;
        const c = itemYmToCol.get(semKey.slice(3, 10));
        if (Number.isInteger(c)) rb.nextCellNotes[String(c)] = String(nVal);
      }
    }
    const nextMonthlyValues = convertYmMapToColMap(rb.mergedYm, itemYmToCol);
    if (
      String(rb.fy_start_ym || "") !== String(bItem.fy_start_ym || "") ||
      Object.keys(rb.mergedYm).length > Object.keys(bItem.monthly_ym_values || {}).length ||
      JSON.stringify(rb.mergedYm) !== JSON.stringify(bItem.monthly_ym_values || {}) ||
      JSON.stringify(nextMonthlyValues) !== JSON.stringify(bItem.monthly_values || {}) ||
      JSON.stringify(rb.nextFf) !== JSON.stringify(bItem.field_formulas || {}) ||
      JSON.stringify(rb.nextFn) !== JSON.stringify(bItem.field_notes || {}) ||
      JSON.stringify(rb.nextCellNotes) !== JSON.stringify(bItem.cell_notes || {}) ||
      JSON.stringify(rb.nextCustomF) !== JSON.stringify(bItem.custom_formulas || {})
    ) {
      budgetUpdateTasks.push(() =>
        supabase
          .from("pulse_budget_items")
          .update({
            ...(rb.fy_start_ym ? { fy_start_ym: rb.fy_start_ym } : {}),
            monthly_ym_values: rb.mergedYm,
            monthly_values: nextMonthlyValues,
            field_formulas: rb.nextFf,
            field_notes: rb.nextFn,
            cell_notes: rb.nextCellNotes,
            custom_formulas: rb.nextCustomF,
            updated_at: nowIso,
          })
          .eq("id", bItem.id)
          .eq("client_id", ctx.clientId)
          .then(({ error: uErr }) => {
            if (uErr) throw new Error(`Failed backfilling budget item YYYY-MM: ${uErr.message}`);
          })
      );
    }
  }
  for (let i = 0; i < budgetUpdateTasks.length; i += 10) {
    await Promise.all(budgetUpdateTasks.slice(i, i + 10).map((fn) => fn()));
  }

  const empUpdateTasks = [];
  for (const emp of loadedInputs.employees || []) {
    if (!emp?.id) continue;
    const fromCol = convertSalariesColMapToSemanticMap(emp.monthly_overrides || {}, { colToKey: salColToKey });
    const prevYm = emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? emp.monthly_ym_overrides : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const { nextFf, nextFn, nextCellNotes, nextCustomF } = reprojectEntityNotesAndFormulas_({
      record: emp,
      entityType: "employee",
      tabName: "Salaries",
      oldColToKey: salColToKey,
      newKeyToCol: newSalKeyToCol,
      newBridgeCal,
      oldBridgeCal,
      deltaMonths: dm,
      fieldToBaseCol: SALARIES_FIELD_TO_BASE_COL,
      monthlyColPredicate: (c) => c >= 11,
    });
    const nextMonthlyOverrides = convertSalariesSemanticMapToColMap(mergedYm, newSalLookup);
    if (
      Object.keys(mergedYm).length > Object.keys(prevYm).length ||
      JSON.stringify(nextMonthlyOverrides) !== JSON.stringify(emp.monthly_overrides || {}) ||
      JSON.stringify(nextFf) !== JSON.stringify(emp.field_formulas || {}) ||
      JSON.stringify(nextFn) !== JSON.stringify(emp.field_notes || {}) ||
      JSON.stringify(nextCellNotes) !== JSON.stringify(emp.cell_notes || {}) ||
      JSON.stringify(nextCustomF) !== JSON.stringify(emp.custom_formulas || {})
    ) {
      empUpdateTasks.push(() =>
        supabase
          .from("pulse_employees")
          .update({
            monthly_ym_overrides: mergedYm,
            monthly_overrides: nextMonthlyOverrides,
            field_formulas: nextFf,
            field_notes: nextFn,
            cell_notes: nextCellNotes,
            custom_formulas: nextCustomF,
            updated_at: nowIso,
          })
          .eq("id", emp.id)
          .eq("client_id", ctx.clientId)
          .then(({ error: uErr }) => {
            if (uErr) throw new Error(`Failed backfilling employee YYYY-MM: ${uErr.message}`);
          })
      );
    }
  }
  for (let i = 0; i < empUpdateTasks.length; i += 10) {
    await Promise.all(empUpdateTasks.slice(i, i + 10).map((fn) => fn()));
  }

  if (loadedInputs.nbToFindRow?.id) {
    const nb = loadedInputs.nbToFindRow;
    const mergeNbYm_ = (legKey, ymKey) => ({
      ...convertColMapToYmMap(nb[legKey] || {}, stdColToYm),
      ...(nb[ymKey] && typeof nb[ymKey] === "object" ? nb[ymKey] : {}),
    });
    const ymManualRev = mergeNbYm_("manual_revenue_targets", "ym_manual_revenue_targets");
    const ymManualDc = mergeNbYm_("manual_direct_costs", "ym_manual_direct_costs");
    const ymTotalInc = mergeNbYm_("total_income_targets", "ym_total_income_targets");
    const ymBudget = mergeNbYm_("budget_targets", "ym_budget_targets");
    const ymUseNb = mergeNbYm_("use_nb_flags", "ym_use_nb_flags");
    const nbSplit = splitEntityFormulasAndNotes({ entityType: "nb_to_find", record: nb, tabName: "NBtoFind", colToYm: stdColToYm });
    const prevNbFf = nb.field_formulas && typeof nb.field_formulas === "object" ? nb.field_formulas : {};
    const prevNbFn = nb.field_notes && typeof nb.field_notes === "object" ? nb.field_notes : {};
    const nextNbFf = { ...prevNbFf, ...nbSplit.fieldFormulas };
    const nextNbFn = { ...prevNbFn, ...nbSplit.fieldNotes };

    // Re-project NBtoFind cell_notes & raw_cells onto newStdYmToCol while keeping col 0 settings intact
    const nextNbCellNotes = {};
    for (const [k, v] of Object.entries(nb.cell_notes || {})) {
      if (PROTOTYPE_KEYS.has(k) || !v) continue;
      const colon = k.indexOf(":");
      const c0 = colon > 0 ? parseInt(k.slice(colon + 1), 10) : NaN;
      if (Number.isInteger(c0) && stdMonthlySet.has(c0)) continue;
      nextNbCellNotes[k] = String(v);
    }
    for (const [semKey, nVal] of Object.entries(nextNbFn)) {
      if (PROTOTYPE_KEYS.has(semKey) || !nVal) continue;
      const colon = semKey.indexOf(":");
      if (colon <= 0) continue;
      const rowKey = semKey.slice(0, colon);
      const ymPart = semKey.slice(colon + 1);
      const r0 = NBTF_KEY_TO_ROW0[rowKey];
      if (!Number.isInteger(r0)) continue;
      const c0 = ymPart === "setting" ? 0 : newStdYmToCol.get(ymPart);
      if (Number.isInteger(c0)) nextNbCellNotes[`${r0}:${c0}`] = String(nVal);
    }

    const nextNbRawCells = {};
    for (const [k, v] of Object.entries(nb.raw_cells || {})) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      const colon = k.indexOf(":");
      const c0 = colon > 0 ? parseInt(k.slice(colon + 1), 10) : NaN;
      if (Number.isInteger(c0) && stdMonthlySet.has(c0)) continue;
      nextNbRawCells[k] = v;
    }
    for (const [r0, ymMap] of [
      [2, ymManualRev],
      [4, ymManualDc],
      [9, ymTotalInc],
      [11, ymBudget],
      [24, ymUseNb],
    ]) {
      for (const [ym, v] of Object.entries(ymMap || {})) {
        const c0 = newStdYmToCol.get(ym);
        if (Number.isInteger(c0) && v !== undefined && v !== null && v !== "") {
          nextNbRawCells[`${r0}:${c0}`] = v;
        }
      }
    }

    const prevNbCustomF = nb.custom_formulas && typeof nb.custom_formulas === "object" ? nb.custom_formulas : {};
    const nextNbCustomF = {};
    const nbYmF = prevNbCustomF._ymFormulas && typeof prevNbCustomF._ymFormulas === "object" ? { ...prevNbCustomF._ymFormulas } : {};
    const nbYmOrig =
      prevNbCustomF._ymFormulaOrigins && typeof prevNbCustomF._ymFormulaOrigins === "object"
        ? { ...prevNbCustomF._ymFormulaOrigins }
        : {};
    for (const [k, v] of Object.entries(prevNbCustomF)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
      const isFg = k.startsWith("fg:");
      const cleanK = isFg ? k.slice(3) : k;
      const colon = cleanK.indexOf(":");
      const r0 = colon > 0 ? parseInt(cleanK.slice(0, colon), 10) : NaN;
      const c0 = colon > 0 ? parseInt(cleanK.slice(colon + 1), 10) : NaN;
      if (!Number.isInteger(r0) || !Number.isInteger(c0) || !stdMonthlySet.has(c0)) {
        nextNbCustomF[k] = v;
        continue;
      }
      if (!isFg && isCanonicalPositionalMonthlyFormula("NBtoFind", nb, cleanK, v)) {
        nextNbCustomF[k] = v;
        continue;
      }
      const ym = stdColToYm.get(c0);
      if (ym && !isFg && typeof v === "string" && v.trim().startsWith("=")) {
        const semKey = `${r0}:${ym}`;
        if (!Object.prototype.hasOwnProperty.call(nbYmOrig, semKey) || v !== nbYmF[semKey]) {
          nbYmOrig[semKey] = { formula: v, windowStartYm: oldBridgeCal.fyStartYm };
        }
        nbYmF[semKey] = v;
      }
    }
    for (const [semKey, fVal] of Object.entries(nbYmF)) {
      if (PROTOTYPE_KEYS.has(semKey) || typeof fVal !== "string" || !fVal.trim().startsWith("=")) continue;
      const colon = semKey.indexOf(":");
      const r0 = colon > 0 ? parseInt(semKey.slice(0, colon), 10) : NaN;
      const ym = colon > 0 ? semKey.slice(colon + 1) : "";
      if (!Number.isInteger(r0) || !ym) continue;
      const origin = nbYmOrig[semKey];
      let effF = fVal;
      let formulaInWindow = true;
      if (origin?.formula && origin?.windowStartYm) {
        const netDm = monthsDiffBetweenIsoDates_(`${origin.windowStartYm}-01`, newBridgeCal.fyStartIso);
        if (Number.isInteger(netDm)) {
          const sh = shiftSheetMonthlyFormulaForWindow(origin.formula, "NBtoFind", { deltaMonths: netDm });
          if (sh.inWindow) effF = sh.shiftedFormula;
          else formulaInWindow = false;
        }
      } else if (dm !== 0) {
        const sh = shiftSheetMonthlyFormulaForWindow(fVal, "NBtoFind", { deltaMonths: dm });
        if (sh.inWindow) effF = sh.shiftedFormula;
        else formulaInWindow = false;
      }
      nbYmF[semKey] = effF;
      if (!formulaInWindow) continue;
      const c0 = newStdYmToCol.get(ym);
      if (Number.isInteger(c0)) nextNbCustomF[`${r0}:${c0}`] = effF;
    }
    if (Object.keys(nbYmF).length > 0) nextNbCustomF._ymFormulas = nbYmF;
    if (Object.keys(nbYmOrig).length > 0) nextNbCustomF._ymFormulaOrigins = nbYmOrig;

    const nbPatch = {
      ym_manual_revenue_targets: ymManualRev,
      ym_manual_direct_costs: ymManualDc,
      ym_total_income_targets: ymTotalInc,
      ym_budget_targets: ymBudget,
      ym_use_nb_flags: ymUseNb,
      manual_revenue_targets: convertYmMapToColMap(ymManualRev, newStdYmToCol),
      manual_direct_costs: convertYmMapToColMap(ymManualDc, newStdYmToCol),
      total_income_targets: convertYmMapToColMap(ymTotalInc, newStdYmToCol),
      budget_targets: convertYmMapToColMap(ymBudget, newStdYmToCol),
      use_nb_flags: convertYmMapToColMap(ymUseNb, newStdYmToCol),
      raw_cells: nextNbRawCells,
      cell_notes: nextNbCellNotes,
      field_formulas: nextNbFf,
      field_notes: nextNbFn,
      custom_formulas: nextNbCustomF,
      updated_at: nowIso,
    };
    const { error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .update(nbPatch)
      .eq("id", nb.id)
      .eq("client_id", ctx.clientId);
    if (nbErr) throw new Error(`Failed backfilling NBtoFind YYYY-MM: ${nbErr.message}`);
  }

  const contractorUpdateTasks = [];
  for (const entry of loadedInputs.contractorEntries || []) {
    if (!entry?.id) continue;
    const existingYm = String(entry.period_ym || "").trim();
    const resolvedYm = /^\d{4}-\d{2}$/.test(existingYm)
      ? existingYm
      : oldBridgeCal.months[MONTHLY_48_COLS.indexOf(Number(entry.sheet_col_idx))]?.ym || "";
    if (!resolvedYm) continue;
    const newColIdx = newBridgeCal.monthByYm.has(resolvedYm)
      ? MONTHLY_48_COLS[newBridgeCal.monthByYm.get(resolvedYm).index]
      : null;
    if (resolvedYm !== existingYm || newColIdx !== entry.sheet_col_idx) {
      contractorUpdateTasks.push(() =>
        supabase
          .from("pulse_contractor_entries")
          .update({ period_ym: resolvedYm, sheet_col_idx: newColIdx, updated_at: nowIso })
          .eq("id", entry.id)
          .eq("client_id", ctx.clientId)
          .then(({ error: uErr }) => {
            if (uErr) throw new Error(`Failed re-indexing contractor entry YYYY-MM: ${uErr.message}`);
          })
      );
    }
  }
  for (let i = 0; i < contractorUpdateTasks.length; i += 10) {
    await Promise.all(contractorUpdateTasks.slice(i, i + 10).map((fn) => fn()));
  }

  // Re-index Cash adjustments by YYYY-MM (`sheet_col_idx = 1..36` in window, `null` out of window)
  const cashAdjs = loadedInputs.cashAdjustments || [];
  const tkiForCash = cashAdjs.length > 0 ? await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null) : null;
  const prevCashOrigins =
    tkiForCash?.key_info_extra?._cashFormulaOrigins &&
    typeof tkiForCash.key_info_extra._cashFormulaOrigins === "object" &&
    !Array.isArray(tkiForCash.key_info_extra._cashFormulaOrigins)
      ? tkiForCash.key_info_extra._cashFormulaOrigins
      : {};
  const nextCashOrigins = { ...prevCashOrigins };

  const cashAdjUpdateTasks = [];
  for (const adj of cashAdjs) {
    if (!adj?.id) continue;
    const existingYm = String(adj.period_ym || "").trim();
    const resolvedYm = /^\d{4}-\d{2}$/.test(existingYm)
      ? existingYm
      : oldBridgeCal.months[(Number(adj.sheet_col_idx) || 0) - 1]?.ym || "";
    if (!resolvedYm) continue;
    const inTarget = newBridgeCal.monthByYm.get(resolvedYm);
    const nextColIdx = inTarget ? inTarget.index + 1 : null;
    const prevFormula = adj.formula || "";
    let nextFormula = prevFormula;
    let nextSemFormula = adj.semantic_formula || "";
    const originKey = `${String(adj.section_key || "primary")}:${Number(adj.sheet_row_num) || 0}:${resolvedYm}`;

    if (prevFormula && prevFormula.trim().startsWith("=")) {
      const isCanonicalCash = isCanonicalCashBlueprintFormula(prevFormula, adj.sheet_row_num);
      const existingOrigin = nextCashOrigins[originKey];
      const origin =
        existingOrigin &&
        existingOrigin.formula &&
        existingOrigin.windowStartYm &&
        prevFormula === existingOrigin.lastProjectedFormula
          ? { ...existingOrigin }
          : {
              formula: prevFormula,
              windowStartYm: oldBridgeCal.fyStartYm,
              lastProjectedFormula: prevFormula,
            };
      const netDm = monthsDiffBetweenIsoDates_(`${origin.windowStartYm}-01`, newBridgeCal.fyStartIso);
      const effectiveDm = Number.isInteger(netDm) ? netDm : dm;
      const formulaToShift = Number.isInteger(netDm) ? origin.formula : prevFormula;
      const shifted = effectiveDm
        ? shiftSheetMonthlyFormulaForWindow(formulaToShift, "Cash", { deltaMonths: effectiveDm })
        : { ok: true, shiftedFormula: formulaToShift, inWindow: true, warnings: [] };

      if (shifted.inWindow) {
        nextFormula = shifted.shiftedFormula;
        origin.lastProjectedFormula = nextFormula;
        nextCashOrigins[originKey] = origin;
      } else if (isCanonicalCash && inTarget && !adj.cell_note) {
        if ((Number(adj.sheet_row_num) === 19 || Number(adj.sheet_row_num) === 61) && nextColIdx === 9) {
          nextFormula = shifted.shiftedFormula.replace(/,-Performance!\$[A-Z]+\$63\)/i, ",0)");
          nextSemFormula = "";
          origin.lastProjectedFormula = nextFormula;
          nextCashOrigins[originKey] = origin;
        } else if (nextColIdx >= 2) {
          nextFormula = "";
          nextSemFormula = "";
          delete nextCashOrigins[originKey];
        } else {
          nextCashOrigins[originKey] = origin;
        }
      } else {
        // Out of target window or note-pinned: keep origin intact so returning to window restores exact refs
        nextCashOrigins[originKey] = origin;
      }

      if (inTarget && nextFormula && !isCanonicalCashBlueprintFormula(nextFormula, adj.sheet_row_num)) {
        const comp = compileA1FormulaToSemantic(nextFormula, {
          contextTab: "Cash",
          fyCalendar: newBridgeCal,
          rowIndex1: Number(adj.sheet_row_num) || null,
          colIndex0: nextColIdx,
        });
        if (
          comp.ok &&
          comp.semanticFormula &&
          comp.semanticFormula.startsWith("=") &&
          comp.kind !== "literal" &&
          comp.kind !== "standard_template" &&
          Array.isArray(comp.unresolvedRefs) &&
          comp.unresolvedRefs.length === 0
        ) {
          nextSemFormula = comp.semanticFormula;
        }
      }
    } else if (Object.prototype.hasOwnProperty.call(nextCashOrigins, originKey)) {
      delete nextCashOrigins[originKey];
    }

    if (
      resolvedYm !== existingYm ||
      nextColIdx !== adj.sheet_col_idx ||
      nextFormula !== (adj.formula || "") ||
      nextSemFormula !== (adj.semantic_formula || "")
    ) {
      cashAdjUpdateTasks.push(() =>
        supabase
          .from("pulse_cash_adjustments")
          .update({
            period_ym: resolvedYm,
            sheet_col_idx: nextColIdx,
            formula: nextFormula,
            semantic_formula: nextSemFormula,
            updated_at: nowIso,
          })
          .eq("id", adj.id)
          .eq("client_id", ctx.clientId)
          .then(({ error: uErr }) => {
            if (uErr) throw new Error(`Failed re-indexing cash adjustment YYYY-MM: ${uErr.message}`);
          })
      );
    }
  }
  for (let i = 0; i < cashAdjUpdateTasks.length; i += 10) {
    await Promise.all(cashAdjUpdateTasks.slice(i, i + 10).map((fn) => fn()));
  }

  if (tkiForCash && JSON.stringify(nextCashOrigins) !== JSON.stringify(prevCashOrigins)) {
    const prevExtra =
      tkiForCash.key_info_extra && typeof tkiForCash.key_info_extra === "object"
        ? { ...tkiForCash.key_info_extra }
        : {};
    await upsertTenantKeyInfo(
      ctx,
      {
        ...tkiForCash,
        key_info_extra: {
          ...prevExtra,
          _cashFormulaOrigins: nextCashOrigins,
        },
      },
      { supabase }
    );
  }

  return { cashFormulaOrigins: nextCashOrigins };
}
