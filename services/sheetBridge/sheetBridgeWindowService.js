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

import { getSupabaseAdmin } from "../supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  colLetterToIdx0,
  colIdx0ToLetter,
} from "../masterEngineCore.js";
import {
  computeFyCalendar,
  computeDualFyCalendars,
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
  splitEntityFormulasAndNotes,
  buildClientHeaderYmLookups,
} from "../phase8BridgeLayoutService.js";
import { compileA1FormulaToSemantic } from "../semanticFormulaService.js";
import { isCanonicalCashBlueprintFormula } from "../calcEngine/statementsCalc.js";
import {
  checkAndSyncClientSheetBridge,
  pushSupabaseClientToSheet,
} from "../clientSheetBridgeService.js";
import { logPmaActivity } from "../pmaLogger.js";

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
      label: `FY${fy + 1}`,
      startYm: first.ym,
      endYm: last.ym,
      rangeLabel: `${first.label} - ${last.label}`,
    });
  }
  return labels;
}

function resolveFormulaCellTabAndShift_(targetTab, colIdx, deltaYears) {
  const cleanTab = String(targetTab || "").trim().replace(/^'+|'+$/g, "");
  if (cleanTab === "Cash") {
    if (colIdx >= 1 && colIdx <= CASH_SHEET_MONTH_COLS) {
      const nextCol = colIdx - MONTHS_PER_YEAR * deltaYears;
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
      const nextM = mIdx - MONTHS_PER_YEAR * deltaYears;
      if (nextM < 0 || nextM >= MONTHLY_48_COLS.length) {
        return { outOfWindow: true, nextCol: null };
      }
      return { outOfWindow: false, nextCol: MONTHLY_48_COLS[nextM] };
    }
    const totIdx = OUTGOINGS_TOTAL_COLS.indexOf(colIdx);
    if (totIdx >= 0) {
      const nextTotIdx = totIdx - deltaYears;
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
        const nextM = mIdx - MONTHS_PER_YEAR * deltaYears;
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
 * Pure formula shifter for 3-year Sheet Bridge rollovers.
 * Shifts monthly column references on `Cash`, 3-band tabs (`Outgoings`,
 * `OutgNotes`, `NBtoFind`, `Budget`, `Performance`, `Dashboard`, `GPbyPL`, `VAT`),
 * and `Salaries` by `-deltaYears` years, preserving `$` anchors and string literals
 * while reporting any cell reference that falls outside the target 3-FY Sheet window.
 */
export function shiftSheetMonthlyFormulaForWindow(formulaStr, tabName = "Cash", deltaYears = 1) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) {
    return { ok: true, shiftedFormula: formulaStr, inWindow: true, warnings: [] };
  }
  const dy = Number(deltaYears);
  if (!Number.isInteger(dy) || (dy !== 1 && dy !== -1 && dy !== 0)) {
    throw new Error(`Invalid deltaYears "${deltaYears}". Expected -1 or 1.`);
  }
  if (dy === 0) {
    return { ok: true, shiftedFormula: formulaStr, inWindow: true, warnings: [] };
  }

  const warnings = [];
  let inWindow = true;
  const segments = formulaStr.split(/("(?:[^"]|"")*")/);
  const cellRefRe = /((?:'[^']+'|[A-Za-z_][A-Za-z0-9_ ]*)!)?(\$?)([A-Z]{1,3})(\$?)([0-9]{1,5})\b/g;

  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i];
    if (!seg) continue;
    segments[i] = seg.replace(cellRefRe, (full, prefix = "", colDollar, colLetters, rowDollar, rowDigits, offset, str) => {
      // Skip function names or identifiers immediately preceding '(' or attached to word chars
      if (offset > 0 && /[A-Za-z0-9_]/.test(str[offset - 1]) && !prefix) return full;
      const afterIdx = offset + full.length;
      if (afterIdx < str.length && str[afterIdx] === "(") return full;

      const targetTab = prefix ? prefix.slice(0, -1) : tabName;
      const colIdx = colLetterToIdx0(colLetters);
      if (colIdx < 0) return full;

      const res = resolveFormulaCellTabAndShift_(targetTab, colIdx, dy);
      if (res.outOfWindow) {
        inWindow = false;
        warnings.push(
          `Formula reference "${full}" falls outside the target 3-year window.`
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
export async function getClientHorizonSummary({ clientName, supabase: sbOverride = null } = {}) {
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

function collectFormulaShiftWarnings_(items = [], tabName, colToYm, newBridgeCal, dy) {
  const warnings = [];
  for (const item of items || []) {
    const cf = item?.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
    for (const [k, fVal] of Object.entries(cf)) {
      if (PROTOTYPE_KEYS.has(k) || typeof fVal !== "string" || !fVal.trim().startsWith("=")) continue;
      const rawColStr = k.startsWith("fg:") ? k.slice(3) : k;
      const colon = rawColStr.indexOf(":");
      const colNum = parseInt(colon >= 0 ? rawColStr.slice(colon + 1) : rawColStr, 10);
      if (!Number.isInteger(colNum)) continue;
      const ym = colToYm instanceof Map ? colToYm.get(colNum) : null;
      if (ym && !newBridgeCal.monthByYm.has(ym)) continue; // Moving out of window
      const shifted = shiftSheetMonthlyFormulaForWindow(fVal, tabName, dy);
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
  clientName,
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
      if (typeof adj.formula === "string" && adj.formula.trim().startsWith("=")) {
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
    ...collectFormulaShiftWarnings_(inputs.outgoingItems, "Outgoings", ymLookups.Outgoings?.colToYm, newBridgeCal, dy),
    ...collectFormulaShiftWarnings_(inputs.budgetItems, "Budget", ymLookups.Budget?.colToYm, newBridgeCal, dy)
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
    const subs = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
    for (let s = 0; s < 7; s++) {
      salColToKey.set(base + s, `${ym}:${subs[s]}`);
    }
  }
  return { stdColToYm, salColToKey };
}

/**
 * Executes a 3-FY Google Sheet Bridge window rollover (`dryRun = true` by default).
 */
export async function executeRollClientSheetWindow({
  clientName,
  deltaYears = 1,
  dryRun = true,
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

  // 1. Flush pending inbound Google Sheet edits into Supabase BEFORE shifting the window
  const hasLiveSheet =
    Boolean(ctx.clientSheetId && !isVirtualSupabaseSheetId(ctx.clientSheetId)) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live";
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
  const secondaryOpeningCarry = cashCarry.secondaryValue;

  // 3. Backfill YYYY-MM maps, shift monthly formulas, and re-project positional maps onto the rolled Bridge window
  const rollingInputs = { ...inputs, cashAdjustments: inputs.cashAdjustments, existingCashRows: inputs.existingCashRows };
  await reprojectTenantBridgeInputsForCalendarChange({
    supabase,
    ctx,
    oldBridgeCal,
    newBridgeCal,
    dy,
    inputs: rollingInputs,
  });

  // 4. Carry forward opening cash (`Cash!R4` and, when different & forecast, `Cash!R45`) for first month of rolled Bridge window
  const nowIso = new Date().toISOString();
  const newWinStartYm = newBridgeCal.months[0]?.ym;
  if (nextOffset > 0 && newWinStartYm) {
    const existingR4Adj = (inputs.cashAdjustments || []).find((a) => Number(a?.sheet_row_num) === 4);
    const existingR4Row = (inputs.existingCashRows || []).find((r) => Number(r?.row_index) === 4);
    const lineLabel = existingR4Adj?.line_key || existingR4Row?.line_label || "Cash opening balance";
    const semanticLineKey = existingR4Adj?.semantic_line_key || lineLabel;
    const carryRows = [
      {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_row_num: 4,
        sheet_col_idx: 1,
        section_key: "primary",
        semantic_line_key: semanticLineKey,
        period_ym: newWinStartYm,
        line_key: lineLabel,
        numeric_value: openingCashCarryValue,
        raw_value: openingCashCarryValue,
        formula: "",
        cell_note: `Carried forward automatically on Sheet Bridge rollover from closing cash (${dual.pulseFyCalendar.months[nextOffset * 12 - 1]?.label || "prior month"}).`,
        updated_at: nowIso,
      },
    ];
    if (!cashCarry.usedActualClosing && Math.abs(secondaryOpeningCarry - openingCashCarryValue) > 0.005) {
      const existingR45Adj = (inputs.cashAdjustments || []).find((a) => Number(a?.sheet_row_num) === 45);
      const existingR45Row = (inputs.existingCashRows || []).find((r) => Number(r?.row_index) === 45);
      const secLabel = existingR45Adj?.line_key || existingR45Row?.line_label || "Cash opening balance (incl pipeline)";
      const secSemKey = existingR45Adj?.semantic_line_key || secLabel;
      carryRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_row_num: 45,
        sheet_col_idx: 1,
        section_key: "secondary",
        semantic_line_key: secSemKey,
        period_ym: newWinStartYm,
        line_key: secLabel,
        numeric_value: secondaryOpeningCarry,
        raw_value: secondaryOpeningCarry,
        formula: "",
        cell_note: `Carried forward automatically on Sheet Bridge rollover from secondary closing cash (${dual.pulseFyCalendar.months[nextOffset * 12 - 1]?.label || "prior month"}).`,
        updated_at: nowIso,
      });
    }
    const { error: r4Err } = await supabase
      .from("pulse_cash_adjustments")
      .upsert(carryRows, { onConflict: "client_id,section_key,period_ym,semantic_line_key" });
    if (r4Err) throw new Error(`Failed persisting opening cash carry-forward: ${r4Err.message}`);
  }

  // 5. Advance `sheet_fy_start_date` cleanly (Pulse `fy_start_date` stays unchanged)
  await upsertTenantKeyInfo(
    ctx,
    {
      ...tki,
      sheet_fy_start_date: targetSheetStartIso,
      fy_count: rolling.fyCount,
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
    import("../masterEngineService.js").then(({ invalidateMasterEngineCache }) =>
      invalidateMasterEngineCache(ctx.clientName, "client", null, { invalidateSheetContext: false })
    ),
    import("../nativeMasterComparisonService.js").then(
      async ({ invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons }) => {
        invalidateClientNativeMasterCompCache(ctx.clientName);
        if (
          ctx.masterComputeMode === "native" ||
          ctx.masterComputeMode === "shadow" ||
          ctx.comparisonExecMode === "relational"
        ) {
          await computeAndPersistNativeMasterComparisons(ctx, { source: "db" }).catch(() => {});
        }
      }
    ),
  ]);

  // 7. Push new 3-FY window out to paired Client Google Sheet & update baseline
  let outboundPush = null;
  if (hasLiveSheet) {
    outboundPush = await pushSupabaseClientToSheet(ctx.clientName);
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
  };
}

export async function reprojectTenantBridgeInputsForCalendarChange({
  supabase,
  ctx,
  oldBridgeCal,
  newBridgeCal,
  dy = 0,
  inputs = null,
} = {}) {
  const loadedInputs = inputs || (await loadPureRelationalInputs(supabase, ctx.clientId));
  const { stdColToYm, salColToKey } = buildOldBridgeColToYm_(oldBridgeCal);
  const { stdColToYm: newStdColToYm, salColToKey: newSalColToKey } = buildOldBridgeColToYm_(newBridgeCal);
  const newStdYmToCol = new Map([...newStdColToYm.entries()].map(([c, ym]) => [ym, c]));
  const newSalKeyToCol = new Map([...newSalColToKey.entries()].map(([c, k]) => [k, c]));
  const newSalLookup = { keyToCol: newSalKeyToCol };
  const shiftFormulaMap_ = (mapObj, tabName) => {
    const out = {};
    if (!mapObj || typeof mapObj !== "object") return out;
    for (const [k, v] of Object.entries(mapObj)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (dy && typeof v === "string" && v.trim().startsWith("=")) {
        const res = shiftSheetMonthlyFormulaForWindow(v, tabName, dy);
        out[k] = res.shiftedFormula;
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  const nowIso = new Date().toISOString();

  for (const item of loadedInputs.outgoingItems || []) {
    if (!item?.id) continue;
    const fromCol = convertColMapToYmMap(item.monthly_amounts || {}, stdColToYm);
    const prevYm = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const split = splitEntityFormulasAndNotes({ entityType: "outgoing_item", record: item, tabName: "Outgoings", colToYm: stdColToYm });
    const prevFf = item.field_formulas && typeof item.field_formulas === "object" ? item.field_formulas : {};
    const prevFn = item.field_notes && typeof item.field_notes === "object" ? item.field_notes : {};
    const nextFf = shiftFormulaMap_({ ...split.fieldFormulas, ...prevFf }, "Outgoings");
    const nextFn = { ...split.fieldNotes, ...prevFn };
    const nextMonthlyAmounts = convertYmMapToColMap(mergedYm, newStdYmToCol);
    const prevCustomF = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
    const nextCustomF = shiftFormulaMap_(prevCustomF, "Outgoings");
    if (
      Object.keys(mergedYm).length > Object.keys(prevYm).length ||
      JSON.stringify(nextMonthlyAmounts) !== JSON.stringify(item.monthly_amounts || {}) ||
      JSON.stringify(nextFf) !== JSON.stringify(prevFf) ||
      JSON.stringify(nextFn) !== JSON.stringify(prevFn) ||
      JSON.stringify(nextCustomF) !== JSON.stringify(prevCustomF)
    ) {
      const { error: uErr } = await supabase
        .from("pulse_outgoing_items")
        .update({
          monthly_ym_amounts: mergedYm,
          monthly_amounts: nextMonthlyAmounts,
          field_formulas: nextFf,
          field_notes: nextFn,
          custom_formulas: nextCustomF,
          updated_at: nowIso,
        })
        .eq("id", item.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`Failed backfilling outgoing item YYYY-MM: ${uErr.message}`);
    }
  }

  for (const bItem of loadedInputs.budgetItems || []) {
    if (!bItem?.id) continue;
    const fromCol = convertColMapToYmMap(bItem.monthly_values || {}, stdColToYm);
    const prevYm = bItem.monthly_ym_values && typeof bItem.monthly_ym_values === "object" ? bItem.monthly_ym_values : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const split = splitEntityFormulasAndNotes({ entityType: "budget_item", record: bItem, tabName: "Budget", colToYm: stdColToYm });
    const prevFf = bItem.field_formulas && typeof bItem.field_formulas === "object" ? bItem.field_formulas : {};
    const prevFn = bItem.field_notes && typeof bItem.field_notes === "object" ? bItem.field_notes : {};
    const nextFf = shiftFormulaMap_({ ...split.fieldFormulas, ...prevFf }, "Budget");
    const nextFn = { ...split.fieldNotes, ...prevFn };
    const nextMonthlyValues = convertYmMapToColMap(mergedYm, newStdYmToCol);
    const prevCustomF = bItem.custom_formulas && typeof bItem.custom_formulas === "object" ? bItem.custom_formulas : {};
    const nextCustomF = shiftFormulaMap_(prevCustomF, "Budget");
    if (
      Object.keys(mergedYm).length > Object.keys(prevYm).length ||
      JSON.stringify(nextMonthlyValues) !== JSON.stringify(bItem.monthly_values || {}) ||
      JSON.stringify(nextFf) !== JSON.stringify(prevFf) ||
      JSON.stringify(nextFn) !== JSON.stringify(prevFn) ||
      JSON.stringify(nextCustomF) !== JSON.stringify(prevCustomF)
    ) {
      const { error: uErr } = await supabase
        .from("pulse_budget_items")
        .update({
          monthly_ym_values: mergedYm,
          monthly_values: nextMonthlyValues,
          field_formulas: nextFf,
          field_notes: nextFn,
          custom_formulas: nextCustomF,
          updated_at: nowIso,
        })
        .eq("id", bItem.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`Failed backfilling budget item YYYY-MM: ${uErr.message}`);
    }
  }

  for (const emp of loadedInputs.employees || []) {
    if (!emp?.id) continue;
    const fromCol = convertSalariesColMapToSemanticMap(emp.monthly_overrides || {}, { colToKey: salColToKey });
    const prevYm = emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? emp.monthly_ym_overrides : {};
    const mergedYm = { ...fromCol, ...prevYm };
    const split = splitEntityFormulasAndNotes({ entityType: "employee", record: emp, tabName: "Salaries", colToYm: stdColToYm });
    const prevFf = emp.field_formulas && typeof emp.field_formulas === "object" ? emp.field_formulas : {};
    const prevFn = emp.field_notes && typeof emp.field_notes === "object" ? emp.field_notes : {};
    const nextFf = shiftFormulaMap_({ ...split.fieldFormulas, ...prevFf }, "Salaries");
    const nextFn = { ...split.fieldNotes, ...prevFn };
    const nextMonthlyOverrides = convertSalariesSemanticMapToColMap(mergedYm, newSalLookup);
    const prevCustomF = emp.custom_formulas && typeof emp.custom_formulas === "object" ? emp.custom_formulas : {};
    const nextCustomF = shiftFormulaMap_(prevCustomF, "Salaries");
    if (
      Object.keys(mergedYm).length > Object.keys(prevYm).length ||
      JSON.stringify(nextMonthlyOverrides) !== JSON.stringify(emp.monthly_overrides || {}) ||
      JSON.stringify(nextFf) !== JSON.stringify(prevFf) ||
      JSON.stringify(nextFn) !== JSON.stringify(prevFn) ||
      JSON.stringify(nextCustomF) !== JSON.stringify(prevCustomF)
    ) {
      const { error: uErr } = await supabase
        .from("pulse_employees")
        .update({
          monthly_ym_overrides: mergedYm,
          monthly_overrides: nextMonthlyOverrides,
          field_formulas: nextFf,
          field_notes: nextFn,
          custom_formulas: nextCustomF,
          updated_at: nowIso,
        })
        .eq("id", emp.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`Failed backfilling employee YYYY-MM: ${uErr.message}`);
    }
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
    const nextNbFf = shiftFormulaMap_({ ...nbSplit.fieldFormulas, ...prevNbFf }, "NBtoFind");
    const nextNbFn = { ...nbSplit.fieldNotes, ...prevNbFn };
    const nextNbCustomF = shiftFormulaMap_(nb.custom_formulas || {}, "NBtoFind");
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
      const { error: uErr } = await supabase
        .from("pulse_contractor_entries")
        .update({ period_ym: resolvedYm, sheet_col_idx: newColIdx, updated_at: nowIso })
        .eq("id", entry.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`Failed re-indexing contractor entry YYYY-MM: ${uErr.message}`);
    }
  }

  // Re-index Cash adjustments by YYYY-MM (`sheet_col_idx = 1..36` in window, `null` out of window)
  for (const adj of loadedInputs.cashAdjustments || []) {
    if (!adj?.id) continue;
    const existingYm = String(adj.period_ym || "").trim();
    const resolvedYm = /^\d{4}-\d{2}$/.test(existingYm)
      ? existingYm
      : oldBridgeCal.months[(Number(adj.sheet_col_idx) || 0) - 1]?.ym || "";
    if (!resolvedYm) continue;
    const inTarget = newBridgeCal.monthByYm.get(resolvedYm);
    const nextColIdx = inTarget ? inTarget.index + 1 : null;
    let nextFormula = adj.formula || "";
    let nextSemFormula = adj.semantic_formula || "";
    if (nextFormula && nextFormula.trim().startsWith("=")) {
      if (dy) {
        const shifted = shiftSheetMonthlyFormulaForWindow(nextFormula, "Cash", dy);
        if (shifted.inWindow) nextFormula = shifted.shiftedFormula;
      }
      if (inTarget && !isCanonicalCashBlueprintFormula(nextFormula, adj.sheet_row_num)) {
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
    }
    if (
      resolvedYm !== existingYm ||
      nextColIdx !== adj.sheet_col_idx ||
      nextFormula !== (adj.formula || "") ||
      nextSemFormula !== (adj.semantic_formula || "")
    ) {
      const { error: uErr } = await supabase
        .from("pulse_cash_adjustments")
        .update({
          period_ym: resolvedYm,
          sheet_col_idx: nextColIdx,
          formula: nextFormula,
          semantic_formula: nextSemFormula,
          updated_at: nowIso,
        })
        .eq("id", adj.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`Failed re-indexing cash adjustment YYYY-MM: ${uErr.message}`);
    }
  }
}
