import { getSupabaseAdmin } from "./supabaseClient.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { stripSheetTextEscape, formatTextForSheetUserEntered } from "../utils/helpers.js";
import { resolveAuthoritativeInputAnchor } from "./relationalInputsService.js";
import { buildClientHeaderYmLookups, convertColMapToYmMap, convertYmMapToColMap, convertSalariesColMapToSemanticMap, convertSalariesSemanticMapToColMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import { readEntityMetaField } from "./phase12SchemaStatus.js";
import { upsertTenantKeyInfo, loadTenantKeyInfo, computeFyCalendar, computeDualFyCalendars, MONTHLY_36_BAND_COLS } from "./tenantKeyInfoService.js";
import { computePayrollTaxesForMonthlySalary, isEmployeeActiveInMonth } from "./calcEngine/salariesCalc.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { resolveEffectiveSalaryForMonth } from "../utils/budgetCalcHelper.js";
import { composeBonusCellNote, stripManagedBonusNoteLines } from "../utils/salaryBonusImport.js";
import { stripManagedAdjustmentNoteLines } from "../utils/salaryAdjustmentCore.js";
import { detectNonJobExternalFormulaConflicts_, recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import { checkOutgoingFyVisibilitySchemaStatus } from "./outgoingFyVisibilitySchemaStatus.js";
import { checkOutgoingsCashScheduleSchemaStatus, invalidateOutgoingsCashScheduleSchemaStatusCache, isMissingOutgoingsCashScheduleSchemaError } from "./outgoingsCashScheduleSchemaStatus.js";
import { buildOutgoingCashScheduleDbColumns, extractOutgoingCashSchedule, normalizeOutgoingCashSchedule } from "../utils/outgoingsCashScheduleHelpers.js";
import { ISO_FY_YM_RE, applyFyVisibilityPatch, extractOutgoingFyVisibility, isSystemManagedCommissionExpenseLabel, isSystemManagedCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import { OUTGOINGS_MONTHLY_COL_SET, PROTOTYPE_KEYS, UUID_REGEX, applyNormalizedCellWrite_, colIdxToLetter_, formatExcelSerialOrDateText_, isDirectRelationalWriteEnabled, mergePreservedOutOfWindowSalariesYmMap_, mergePreservedOutOfWindowYmMap_, parseDeliveryFraction_, parseNullableNumeric_, parseNumericOrDefault_, resolveDirectWriteContext_, tryAllocateTemplateSheetRow } from "./relationalWorkspaceCore.js";

import { matchJournalTransactionsForCategory_ } from "./plQuarantineService.js";

import { formatCellForDisplay } from "./utils/sheetValueUtils.js";

import { markClientRelationalInputsDirty } from "./calcEngine/pureRelationalCalcEngine.js";

import { scheduleBackgroundClientRecompute_ } from "./masterEngineRecomputeService.js";

import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";

import { buildOutgoingFyVisibilityDbColumns } from "./outgoingFyVisibilityService.js";

import {
  planOutgoingsContractorCategoryLayout_,
  applyContractorCategoryLayoutUpdates_,
} from "./contractorCategoriesService.js";
import { isContractorHeaderByLegacySignals } from "../utils/contractorCategoriesHelpers.js";

// ============================================================================
// SALARIES & DIVIDENDS DIRECT WRITERS
// ============================================================================

import { createBoundedMap } from "../utils/boundedLruMap.js";
const YM_LOOKUPS_CACHE_TTL_MS = 5 * 60 * 1000;
const _ymLookupsCache = createBoundedMap(250, {
  isExpired: (e) => !e || e.expiresAt <= Date.now(),
});

function buildOutgoingsHeaderRowFromLookups_(ymLookups) {
  const header = [];
  for (const [colIdx, ym] of (ymLookups?.Outgoings?.colToYm || new Map()).entries()) {
    header[colIdx] = ym;
  }
  return header;
}

const OUTGOINGS_FY_BANDS = [
  { fyKey: "1", startCol: 6, count: 12 },
  { fyKey: "2", startCol: 21, count: 12 },
  { fyKey: "3", startCol: 36, count: 12 },
];

export function computeOutgoingFyTotals_(monthlyAmounts, existingFyTotals = {}, sheetRowNum = null) {
  const prev = existingFyTotals && typeof existingFyTotals === "object" ? existingFyTotals : {};
  if (Number(sheetRowNum) === 112) {
    return { ...prev };
  }
  const src = monthlyAmounts && typeof monthlyAmounts === "object" ? monthlyAmounts : {};
  const out = {};
  for (const b of OUTGOINGS_FY_BANDS) {
    let sum = 0;
    let anyNum = false;
    for (let m = 0; m < b.count; m++) {
      const raw = src[String(b.startCol + m)];
      if (raw === "" || raw === null || raw === undefined) continue;
      const n = typeof raw === "number" ? raw : Number(raw);
      if (Number.isFinite(n)) {
        sum += n;
        anyNum = true;
      }
    }
    if (anyNum) {
      out[b.fyKey] = Math.round(sum * 100) / 100;
    }
  }
  return out;
}

export function invalidateClientYmLookupsCache(clientId = null) {
  if (!clientId) {
    _ymLookupsCache.clear();
    return;
  }
  _ymLookupsCache.delete(String(clientId));
}

export async function loadClientYmLookups_(sbCtx, supabase) {
  if (!supabase || !sbCtx?.clientId) return buildClientHeaderYmLookups({ rollups: {} });
  const cacheKey = String(sbCtx.clientId);
  const cached = _ymLookupsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.lookups;
  }
  const [nbRes, tki] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("reconciled_rollups, salaries_rollups, outgoings_rollups, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const nbRec = nbRes?.data || null;
  const baseRollups =
    nbRec?.reconciled_rollups && typeof nbRec.reconciled_rollups === "object"
      ? nbRec.reconciled_rollups
      : {};
  const rollups = {
    ...baseRollups,
    ...(nbRec?.salaries_rollups && Object.keys(nbRec.salaries_rollups).length > 0 ? { _salariesRollups: nbRec.salaries_rollups } : {}),
    ...(nbRec?.outgoings_rollups && Object.keys(nbRec.outgoings_rollups).length > 0 ? { _outgoingsRollups: nbRec.outgoings_rollups } : {}),
    ...(nbRec?.budget_rollups && Object.keys(nbRec.budget_rollups).length > 0 ? { _budgetRollups: nbRec.budget_rollups } : {}),
  };
  let lookups = buildClientHeaderYmLookups({ rollups });
  const isRolledBridge = Boolean(
    tki?.sheet_fy_start_date &&
      tki?.fy_start_date &&
      String(tki.sheet_fy_start_date).slice(0, 10) !== String(tki.fy_start_date).slice(0, 10)
  );
  const dual = tki && (tki.sheet_fy_start_date || tki.fy_start_date) ? computeDualFyCalendars(tki) : null;
  const bridgeCal = dual?.bridgeFyCalendar || null;
  const targetBridgeStartYm = bridgeCal?.months?.[0]?.ym || "";
  const storedOutStartYm = lookups.Outgoings.colToYm.values().next().value || "";
  const needsBridgeOverride = Boolean(
    isRolledBridge && targetBridgeStartYm && storedOutStartYm && storedOutStartYm !== targetBridgeStartYm
  );
  if (
    bridgeCal?.months?.length &&
    (needsBridgeOverride || lookups.Outgoings.colToYm.size === 0 || lookups.Salaries.baseColToYm.size === 0)
  ) {
    const stdRow0 = {};
    for (let i = 0; i < bridgeCal.months.length && i < MONTHLY_36_BAND_COLS.length; i++) {
      stdRow0[String(MONTHLY_36_BAND_COLS[i])] = bridgeCal.months[i].startSerial;
    }
    const salRow0 = {};
    for (let i = 0; i < bridgeCal.months.length && i < 36; i++) {
      salRow0[String(11 + i * 7)] = bridgeCal.months[i].startSerial;
    }
    if (needsBridgeOverride || lookups.NBtoFind.colToYm.size === 0) {
      rollups["0"] = { ...(rollups["0"] || {}), ...stdRow0 };
    }
    if (needsBridgeOverride || lookups.Outgoings.colToYm.size === 0) {
      rollups._outgoingsRollups = {
        ...(rollups._outgoingsRollups || {}),
        rows: {
          ...(rollups._outgoingsRollups?.rows || {}),
          "0": needsBridgeOverride ? stdRow0 : { ...(rollups._outgoingsRollups?.rows?.["0"] || {}), ...stdRow0 },
        },
      };
    }
    if (needsBridgeOverride || lookups.Budget.colToYm.size === 0) {
      rollups._budgetRollups = {
        ...(rollups._budgetRollups || {}),
        rows: {
          ...(rollups._budgetRollups?.rows || {}),
          "0": needsBridgeOverride ? stdRow0 : { ...(rollups._budgetRollups?.rows?.["0"] || {}), ...stdRow0 },
        },
      };
    }
    if (needsBridgeOverride || lookups.Salaries.baseColToYm.size === 0) {
      rollups._salariesRollups = {
        ...(rollups._salariesRollups || {}),
        rows: {
          ...(rollups._salariesRollups?.rows || {}),
          "0": needsBridgeOverride ? salRow0 : { ...(rollups._salariesRollups?.rows?.["0"] || {}), ...salRow0 },
        },
      };
    }
    lookups = buildClientHeaderYmLookups({ rollups });
  }
  if (lookups.Outgoings.colToYm.size > 0 || lookups.Salaries.baseColToYm.size > 0) {
    _ymLookupsCache.set(cacheKey, {
      expiresAt: Date.now() + YM_LOOKUPS_CACHE_TTL_MS,
      lookups,
    });
  }
  return lookups;
}

export function resolveMonthlyColIdx_(keyOrLetter, ymToColMap) {
  const clean = String(keyOrLetter || "").trim();
  if (!clean) return NaN;
  if (/^\d{4}-\d{2}$/.test(clean) && ymToColMap instanceof Map && ymToColMap.has(clean)) {
    return ymToColMap.get(clean);
  }
  const upper = clean.toUpperCase();
  if (/^[A-Z]{1,2}$/.test(upper)) {
    return colLetterToNum(upper) - 1;
  }
  return NaN;
}

/**
 * Resolves a monthly col-index map semantic-first (`monthly_ym_*` preferred over legacy positional map).
 */
export function resolveSemanticMonthlyColMap_(record, semanticField, legacyField, ymToColMap, options = {}) {
  const leg = record?.[legacyField] && typeof record[legacyField] === "object" ? { ...record[legacyField] } : {};
  const semRaw = record?.[semanticField];
  if (!semRaw || typeof semRaw !== "object" || Object.keys(semRaw).length === 0) return leg;
  if (ymToColMap instanceof Map && ymToColMap.size > 0) {
    let minInWindowYm = "";
    for (const ym of ymToColMap.keys()) {
      if (/^\d{4}-\d{2}$/.test(ym) && (!minInWindowYm || ym < minInWindowYm)) minInWindowYm = ym;
    }
    const hasPriorWindowSem =
      Boolean(options?.strictSemantic) ||
      Boolean(minInWindowYm && Object.keys(semRaw).some((k) => /^\d{4}-\d{2}$/.test(k) && k < minInWindowYm));
    if (hasPriorWindowSem) {
      for (const c of ymToColMap.values()) {
        delete leg[String(c)];
      }
    }
  }
  const converted = convertYmMapToColMap(semRaw, ymToColMap);
  return { ...leg, ...converted };
}

/**
 * Resolves a Salaries monthly col-index map semantic-first (`monthly_ym_*` preferred over legacy positional map).
 */
export function resolveSemanticSalariesColMap_(record, semanticField, legacyField, salariesLookup, options = {}) {
  const leg = record?.[legacyField] && typeof record[legacyField] === "object" ? { ...record[legacyField] } : {};
  const semRaw = record?.[semanticField];
  if (!semRaw || typeof semRaw !== "object" || Object.keys(semRaw).length === 0) return leg;
  if (salariesLookup?.colToKey instanceof Map && salariesLookup.colToKey.size > 0) {
    let minInWindowYm = "";
    for (const key of salariesLookup.colToKey.values()) {
      const ym = String(key || "").slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(ym) && (!minInWindowYm || ym < minInWindowYm)) minInWindowYm = ym;
    }
    const hasPriorWindowSem =
      Boolean(options?.strictSemantic) ||
      Boolean(minInWindowYm && Object.keys(semRaw).some((k) => /^\d{4}-\d{2}/.test(k) && k.slice(0, 7) < minInWindowYm));
    if (hasPriorWindowSem) {
      for (const c of salariesLookup.colToKey.keys()) {
        delete leg[String(c)];
      }
    }
  }
  const converted = convertSalariesSemanticMapToColMap(semRaw, salariesLookup);
  return { ...leg, ...converted };
}

const HYDRATE_EMP_FIELD_TO_COL = new Map([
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
const HYDRATE_OUTG_FIELD_TO_COL = new Map([
  ["name", 0],
  ["vat_applicable", 1],
  ["invoice_timing", 2],
  ["payment_timing", 3],
  ["delivery_pct", 4],
  ["extra_col_5", 5],
]);
const HYDRATE_BUD_FIELD_TO_COL = new Map([
  ["name", 0],
  ["equiv_or_pct", 1],
  ["start_date", 2],
  ["end_date", 3],
  ["delivery_pct", 4],
]);
const HYDRATE_NBTF_KEY_TO_ROW = new Map([
  ["manual_revenue_targets", 2],
  ["manual_direct_costs", 4],
  ["use_targets", 8],
  ["total_income_targets", 9],
  ["use_budget_for_targets_or_budget_targets", 11],
  ["dc_calc_row", 19],
  ["direct_costs_pct", 20],
  ["use_nb_flags", 24],
]);

export function hydrateEntityFormulasAndNotes_(record, { entityType = undefined, ymLookup = null } = {}) {
  const customFormulas =
    record?.custom_formulas && typeof record.custom_formulas === "object" ? { ...record.custom_formulas } : {};
  const cellNotes =
    record?.cell_notes && typeof record.cell_notes === "object" ? { ...record.cell_notes } : {};

  const fieldFormulas = record?.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : {};
  const fieldNotes = record?.field_notes && typeof record.field_notes === "object" ? record.field_notes : {};

  if (entityType === "nb_to_find") {
    const mapNbSemKey = (semKey) => {
      if (!semKey || PROTOTYPE_KEYS.has(semKey)) return null;
      const colon = semKey.indexOf(":");
      if (colon <= 0) return null;
      const r0 = HYDRATE_NBTF_KEY_TO_ROW.get(semKey.slice(0, colon));
      const ym = semKey.slice(colon + 1);
      if (r0 === undefined) return null;
      const colIdx = ym === "setting" ? 0 : ymLookup?.ymToCol instanceof Map ? ymLookup.ymToCol.get(ym) : null;
      return Number.isInteger(colIdx) ? `${r0}:${colIdx}` : null;
    };
    for (const [semKey, fVal] of Object.entries(fieldFormulas)) {
      const k = mapNbSemKey(semKey);
      if (k && typeof fVal === "string" && fVal.trim().startsWith("=") && !Object.prototype.hasOwnProperty.call(customFormulas, k)) {
        customFormulas[k] = fVal;
      }
    }
    for (const [semKey, nVal] of Object.entries(fieldNotes)) {
      const k = mapNbSemKey(semKey);
      if (k && nVal && !Object.prototype.hasOwnProperty.call(cellNotes, k)) {
        cellNotes[k] = String(nVal);
      }
    }
    return { customFormulas, cellNotes };
  }

  const fieldToCol =
    entityType === "employee"
      ? HYDRATE_EMP_FIELD_TO_COL
      : entityType === "budget_item"
        ? HYDRATE_BUD_FIELD_TO_COL
        : HYDRATE_OUTG_FIELD_TO_COL;

  const mapSemKey = (semKey) => {
    if (!semKey || PROTOTYPE_KEYS.has(semKey)) return null;
    if (fieldToCol.has(semKey)) return fieldToCol.get(semKey);
    if (semKey.startsWith("ym:") || semKey.startsWith("note:")) {
      const rest = semKey.slice(semKey.indexOf(":") + 1);
      if (entityType === "employee") {
        if (ymLookup?.keyToCol instanceof Map && ymLookup.keyToCol.has(rest)) {
          return ymLookup.keyToCol.get(rest);
        }
      } else if (ymLookup?.ymToCol instanceof Map && ymLookup.ymToCol.has(rest)) {
        return ymLookup.ymToCol.get(rest);
      }
    }
    return null;
  };

  for (const [semKey, fVal] of Object.entries(fieldFormulas)) {
    const colIdx = mapSemKey(semKey);
    if (Number.isInteger(colIdx) && typeof fVal === "string" && fVal.trim().startsWith("=") && !Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
      customFormulas[String(colIdx)] = fVal;
    }
  }
  for (const [semKey, nVal] of Object.entries(fieldNotes)) {
    const colIdx = mapSemKey(semKey);
    if (Number.isInteger(colIdx) && nVal && !Object.prototype.hasOwnProperty.call(cellNotes, String(colIdx))) {
      cellNotes[String(colIdx)] = String(nVal);
    }
  }
  return { customFormulas, cellNotes };
}

const YM_KEY_RE = /^\d{4}-\d{2}$/;
const SALARIES_FORECAST_SUBCOL_KEYS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];

export function readForecastOverrideMonths_(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_forecastOverrideMonths")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._forecastOverrideMonths : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (PROTOTYPE_KEYS.has(k) || !YM_KEY_RE.test(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

export function writeForecastOverrideMonths_(rawScalars, mapObj) {
  if (!rawScalars || typeof rawScalars !== "object") return;
  const clean = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (PROTOTYPE_KEYS.has(k) || !YM_KEY_RE.test(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      clean[k] = v;
    }
  }
  if (Object.keys(clean).length > 0) {
    rawScalars._forecastOverrideMonths = clean;
  } else {
    delete rawScalars._forecastOverrideMonths;
  }
}

function roundTwoDec_(val) {
  const r = Math.round((Number(val) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

export function buildAutoCalculatedSalaryAmounts_(
  salaryNum,
  { hasStudentLoan, hasPension, erPensionBaseSalary = null },
  payrollTaxTables,
  ukTaxYearCode
) {
  const res = computePayrollTaxesForMonthlySalary(
    salaryNum,
    { hasStudentLoan, hasPension, erPensionBaseSalary },
    payrollTaxTables,
    ukTaxYearCode
  );
  return [
    roundTwoDec_(res.salary),
    roundTwoDec_(res.ee_nic),
    roundTwoDec_(res.er_nic),
    roundTwoDec_(res.student_loan),
    roundTwoDec_(res.ee_pension),
    roundTwoDec_(res.er_pension),
    roundTwoDec_(res.paye),
  ];
}

export function cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym) {
  const colToKey = new Map(salLookup?.colToKey instanceof Map ? salLookup.colToKey : []);
  const keyToCol = new Map(salLookup?.keyToCol instanceof Map ? salLookup.keyToCol : []);
  const baseColToYm = new Map(salLookup?.baseColToYm instanceof Map ? salLookup.baseColToYm : []);
  const baseYmToCol = new Map(salLookup?.baseYmToCol instanceof Map ? salLookup.baseYmToCol : []);
  if (Number.isInteger(startColIdx) && startColIdx >= 11 && ym && YM_KEY_RE.test(ym)) {
    if (!baseColToYm.has(startColIdx)) baseColToYm.set(startColIdx, ym);
    if (!baseYmToCol.has(ym)) baseYmToCol.set(ym, startColIdx);
    for (let sub = 0; sub < SALARIES_FORECAST_SUBCOL_KEYS.length; sub++) {
      const semKey = `${ym}:${SALARIES_FORECAST_SUBCOL_KEYS[sub]}`;
      if (!colToKey.has(startColIdx + sub)) colToKey.set(startColIdx + sub, semKey);
      if (!keyToCol.has(semKey)) keyToCol.set(semKey, startColIdx + sub);
    }
  }
  return { colToKey, keyToCol, baseColToYm, baseYmToCol };
}

export function computeProratedMonthlySalaryForEmployee_(fteSalary, fte, startSerial, endSerial, mInfo) {
  const baseMonthly = ((Number(fteSalary) || 0) * (Number(fte) || 0)) / 12;
  if (baseMonthly <= 0 || !mInfo) return 0;
  const mStart = mInfo.startSerial;
  const mEnd = mInfo.endSerial;
  const daysInM = mInfo.daysInMonth || 30;
  if (startSerial <= mStart && (endSerial === null || endSerial >= mEnd)) {
    return baseMonthly;
  }
  if (startSerial < mStart && endSerial !== null && endSerial < mEnd) {
    return baseMonthly * ((endSerial - mStart + 1) / daysInM);
  }
  if (startSerial > mStart && (endSerial === null || endSerial > mEnd)) {
    return baseMonthly * ((mEnd - startSerial + 1) / daysInM);
  }
  if (endSerial !== null) {
    return baseMonthly * ((endSerial - startSerial + 1) / daysInM);
  }
  return baseMonthly;
}

/**
 * Synchronizes planned live salary increase rules (`salaries_rollups.salaryIncreaseRules`)
 * onto `pulse_employees` rule-managed forecast override cells (`managedBySalaryRules`)
 * so both Supabase and the Google Sheet Bridge `Salaries` tab reflect planned raises
 * without overwriting real payroll actuals, manual forecast overrides, or commissions.
 */
export async function syncLiveSalaryIncreaseRulesToEmployees_({
  supabase,
  sbCtx,
  employees = null,
  rules = [],
  ymLookups = null,
  tki = null,
  targetEmployeeIds = null,
}) {
  if (!supabase || !sbCtx?.clientId) return { updatedCount: 0 };

  const [empList, resolvedLookups, resolvedTki] = await Promise.all([
    Array.isArray(employees)
      ? Promise.resolve(employees)
      : supabase
          .from("pulse_employees")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("sheet_row_num", { ascending: true })
          .range(0, 999)
          .then((r) => {
            if (r.error) throw new Error(`Failed loading employees: ${r.error.message}`);
            return r.data || [];
          }),
    ymLookups ? Promise.resolve(ymLookups) : loadClientYmLookups_(sbCtx, supabase),
    tki ? Promise.resolve(tki) : loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const fyCalendar =
    computeDualFyCalendars(resolvedTki)?.pulseFyCalendar ||
    computeFyCalendar(resolvedTki?.fy_start_date);
  let salLookup = resolvedLookups?.Salaries;
  if (!salLookup) return { updatedCount: 0 };

  const targetIdSet = Array.isArray(targetEmployeeIds) && targetEmployeeIds.length > 0
    ? new Set(targetEmployeeIds.map(String))
    : null;
  const ruleList = Array.isArray(rules) ? rules : [];
  const nowIso = new Date().toISOString();
  let updatedCount = 0;

  for (const emp of empList || []) {
    if (!emp?.id) continue;
    if (targetIdSet && !targetIdSet.has(String(emp.id))) continue;
    if (emp.raw_scalars?._isSystemCommissionRow) continue;

    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const forecastMap = readForecastOverrideMonths_(rawScalars);
    const hasExistingManaged = Object.values(forecastMap).some((m) => m && m.managedBySalaryRules);
    if (ruleList.length === 0 && !hasExistingManaged) continue;

    let monthlyOverrides = resolveSemanticSalariesColMap_(emp, "monthly_ym_overrides", "monthly_overrides", salLookup);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(emp, {
      entityType: "employee",
      ymLookup: salLookup,
    });

    const fteSalaryVal = parseNumericOrDefault_(emp.fte_salary ?? rawScalars["2"], 0);
    const fteVal = parseNumericOrDefault_(emp.fte ?? rawScalars["3"], 1);
    const startSerial = parseDateToExcelSerial(emp.start_date ?? rawScalars["4"]);
    const endSerial = parseDateToExcelSerial(emp.end_date ?? rawScalars["5"]);
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";
    const rowNum = Number(emp.sheet_row_num);
    const r0 = Number.isInteger(rowNum) && rowNum >= 4 && rowNum <= 53 ? rowNum - 1 : 3;

    const candidateYms = new Set();
    if (salLookup.baseYmToCol instanceof Map) {
      for (const ym of salLookup.baseYmToCol.keys()) {
        if (YM_KEY_RE.test(ym)) candidateYms.add(ym);
      }
    }
    for (const m of fyCalendar?.months || []) {
      if (m?.ym && YM_KEY_RE.test(m.ym)) candidateYms.add(m.ym);
    }
    for (const ym of Object.keys(forecastMap)) {
      if (forecastMap[ym]?.managedBySalaryRules && YM_KEY_RE.test(ym)) candidateYms.add(ym);
    }

    let empDirty = false;
    const outOfWindowSemUpdates = {};
    const outOfWindowSemDeletes = [];
    const prevMonthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};

    for (const ym of [...candidateYms].sort()) {
      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      if (!mInfo) continue;
      const startColIdx =
        salLookup.baseYmToCol?.size > 0
          ? salLookup.baseYmToCol.get(ym)
          : Number.isInteger(mInfo?.index)
            ? 11 + mInfo.index * 7
            : undefined;
      const inSheetWindow = Number.isInteger(startColIdx) && startColIdx >= 11 && startColIdx + 6 <= 263;
      if (inSheetWindow) {
        salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);
      }

      const curMeta = forecastMap[ym] || null;
      const hasExistingOv = inSheetWindow
        ? SALARIES_FORECAST_SUBCOL_KEYS.some((_, k) => {
            const colKey = String(startColIdx + k);
            const v = monthlyOverrides[colKey];
            const f = customFormulas[colKey];
            return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
          })
        : SALARIES_FORECAST_SUBCOL_KEYS.some((sk) => {
            const v = prevMonthlyYmOverrides[`${ym}:${sk}`];
            return v !== undefined && v !== null && String(v).trim() !== "";
          });

      // Never overwrite real payroll actuals or manual/commission/one-off-bonus/temporary-adjustment overrides
      if (hasExistingOv && !curMeta) continue;
      if (curMeta && (!curMeta.managedBySalaryRules || curMeta.hasOneOffBonus || curMeta.managedByTemporaryAdjustment)) continue;

      const isActive =
        fteSalaryVal !== 0 &&
        startSerial !== null &&
        startSerial <= mInfo.endSerial &&
        (endSerial === null || (endSerial >= mInfo.startSerial && endSerial >= startSerial));

      let resolved = { effectiveSalary: fteSalaryVal, appliedRules: [], hasIncrease: false };
      if (isActive && ruleList.length > 0) {
        resolved = resolveEffectiveSalaryForMonth({
          baseEquivSalary: fteSalaryVal,
          employeeId: emp.id,
          sheetRow: Number.isInteger(rowNum) ? rowNum : null,
          monthStartSerial: mInfo.startSerial,
          rules: ruleList,
        });
      }

      if (isActive && resolved.hasIncrease) {
        const proratedSal = computeProratedMonthlySalaryForEmployee_(
          resolved.effectiveSalary,
          fteVal,
          startSerial,
          endSerial,
          mInfo
        );
        const amounts7 = buildAutoCalculatedSalaryAmounts_(
          proratedSal,
          { hasStudentLoan, hasPension },
          resolvedTki?.payroll_tax_tables || {},
          mInfo.ukTaxYearCode || ""
        );
        const appliedIds = resolved.appliedRules.map((r) => r.id).filter(Boolean);
        const alreadyMatches =
          curMeta?.managedBySalaryRules === true &&
          Math.abs(Number(curMeta?.effectiveFteSalary) - Number(resolved.effectiveSalary)) <= 0.005 &&
          JSON.stringify(curMeta?.appliedRuleIds || []) === JSON.stringify(appliedIds) &&
          amounts7.every((amt, k) => {
            const curV = inSheetWindow
              ? Number(monthlyOverrides[String(startColIdx + k)])
              : Number(prevMonthlyYmOverrides[`${ym}:${SALARIES_FORECAST_SUBCOL_KEYS[k]}`]);
            return Number.isFinite(curV) && Math.abs(curV - amt) <= 0.005;
          });

        if (!alreadyMatches) {
          if (inSheetWindow) {
            for (let k = 0; k < 7; k++) {
              const colIdx = startColIdx + k;
              applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
                preserveFormulaEscape: true,
              });
            }
          } else {
            for (let k = 0; k < 7; k++) {
              outOfWindowSemUpdates[`${ym}:${SALARIES_FORECAST_SUBCOL_KEYS[k]}`] = amounts7[k];
            }
          }
          forecastMap[ym] = {
            salary: amounts7[0],
            effectiveFteSalary: resolved.effectiveSalary,
            managedBySalaryRules: true,
            appliedRuleIds: appliedIds,
            updatedAt: nowIso,
          };
          empDirty = true;
        }
      } else if (curMeta?.managedBySalaryRules) {
        if (inSheetWindow) {
          for (let k = 0; k < 7; k++) {
            const colIdx = startColIdx + k;
            applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, "", {
              preserveFormulaEscape: true,
            });
          }
        } else {
          for (const sk of SALARIES_FORECAST_SUBCOL_KEYS) {
            outOfWindowSemDeletes.push(`${ym}:${sk}`);
          }
        }
        delete forecastMap[ym];
        empDirty = true;
      }
    }

    if (!empDirty) continue;

    writeForecastOverrideMonths_(rawScalars, forecastMap);
    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: emp.field_formulas,
        field_notes: emp.field_notes,
      },
      tabName: "Salaries",
      colToYm: salLookup.colToKey,
    });

    let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
      prevMonthlyYmOverrides,
      convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
      salLookup.baseYmToCol
    );
    for (const delK of outOfWindowSemDeletes) {
      delete nextMonthlyYmOverrides[delK];
    }
    nextMonthlyYmOverrides = { ...nextMonthlyYmOverrides, ...outOfWindowSemUpdates };

    const { error: updErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_overrides: monthlyOverrides,
        monthly_ym_overrides: nextMonthlyYmOverrides,
        raw_scalars: rawScalars,
        custom_formulas: customFormulas,
        field_formulas: split.fieldFormulas,
      })
      .eq("id", emp.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed syncing salary rules for ${emp.employee_name || emp.id}: ${updErr.message}`);
    updatedCount += 1;
  }

  let adjNotesChanged = false;
  let adjNotesCleared = false;
  try {
    const { syncEmployeeTemporaryAdjustmentsToEmployees_ } = await import("./employeeAdjustmentsService.js");
    const adjRes = await syncEmployeeTemporaryAdjustmentsToEmployees_({
      supabase,
      sbCtx,
      employees: updatedCount === 0 && Array.isArray(employees) ? employees : null,
      rules: ruleList,
      ymLookups: resolvedLookups,
      tki: resolvedTki,
      targetEmployeeIds,
    });
    adjNotesChanged = Boolean(adjRes?.notesChanged);
    adjNotesCleared = Boolean(adjRes?.notesCleared);
  } catch (adjErr) {
    console.warn("Salary rule -> temporary adjustment sync warning:", adjErr?.message);
  }

  let bonusNotesChanged = false;
  let bonusNotesCleared = false;
  try {
    const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
    const bonusRes = await syncEmployeeOneOffBonusesToEmployees_({
      supabase,
      sbCtx,
      employees: null,
      rules: ruleList,
      ymLookups: resolvedLookups,
      tki: resolvedTki,
      targetEmployeeIds,
    });
    bonusNotesChanged = Boolean(bonusRes?.notesChanged);
    bonusNotesCleared = Boolean(bonusRes?.notesCleared);
  } catch (bonusErr) {
    console.warn("Salary rule -> one-off bonus sync warning:", bonusErr?.message);
  }

  return { updatedCount, adjNotesChanged, adjNotesCleared, bonusNotesChanged, bonusNotesCleared };
}

export async function saveEmployeeDataDirect({
  masterSheetId = undefined,
  clientSheetId = undefined,
  clientName = undefined,
  sheetRow = undefined,
  employeeUuid = null,
  employeeData = undefined,
  thousandsSeparator = null,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  const supabase = getSupabaseAdmin();
  let existing = null;
  if (anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", anchor.entityUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee ${anchor.entityUuid}: ${error.message}`);
    existing = data;
  }
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  let rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if (!Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53)) {
    throw new Error("sheetRow must be between 4 and 53.");
  }
  if (Number.isNaN(rowNum) && !employeeUuid && !existing) {
    const softRow = await tryAllocateTemplateSheetRow(sbCtx, "salaries", 4, 53);
    if (softRow !== null) rowNum = softRow;
  }
  const effectiveSheetRow = !Number.isNaN(rowNum) ? rowNum : null;
  let overflowEmpSortOrder = null;
  if (!existing && effectiveSheetRow === null && !employeeUuid) {
    const { data: maxEmpSortRec } = await supabase
      .from("pulse_employees")
      .select("sort_order")
      .eq("client_id", sbCtx.clientId)
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    overflowEmpSortOrder = Math.max(50, (Number(maxEmpSortRec?.sort_order) || 49) + 1);
  }
  if (!existing && effectiveSheetRow !== null) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", effectiveSheetRow)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${effectiveSheetRow}: ${fetchErr.message}`);
    existing = data;
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const tkiSepInfo = thousandsSeparator
    ? null
    : await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
  const effThousandsSep =
    thousandsSeparator ||
    tkiSepInfo?.thousands_separator ||
    (String(tkiSepInfo?.currency_symbol || "").trim() === "€" ? "." : null);
  let salLookup = ymLookups.Salaries;
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: salLookup,
  });
  const r0 = effectiveSheetRow !== null && effectiveSheetRow >= 4 ? effectiveSheetRow - 1 : 3;

  const normalizePctInput_ = (v) => {
    const s = String(v ?? "").trim();
    if (!s || s.startsWith("=") || s.includes("%")) return s;
    const n = Number(s.replace(/,/g, ""));
    if (Number.isFinite(n) && n > 1 && n <= 100) return `${n}%`;
    return s;
  };
  const colInputs = [
    formatTextForSheetUserEntered(sanitizeFormulaInput(employeeData.name || "", effThousandsSep)),
    formatTextForSheetUserEntered(sanitizeFormulaInput(employeeData.role || "", effThousandsSep)),
    sanitizeFormulaInput(employeeData.fteSalary ?? "", effThousandsSep),
    sanitizeFormulaInput(employeeData.fte ?? "", effThousandsSep),
    sanitizeFormulaInput(employeeData.startDate ?? "", effThousandsSep),
    sanitizeFormulaInput(employeeData.endDate ?? "", effThousandsSep),
    sanitizeFormulaInput(normalizePctInput_(employeeData.deliveryPct ?? ""), effThousandsSep),
    sanitizeFormulaInput(employeeData.studentLoan ?? "", effThousandsSep),
    sanitizeFormulaInput(normalizePctInput_(employeeData.pension ?? ""), effThousandsSep),
  ];
  for (let c = 0; c <= 8; c++) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Salaries", r0, c, colInputs[c], {
      preserveFormulaEscape: true,
      thousandsSeparator: effThousandsSep,
    });
    if (c === 0 || c === 1) {
      delete customFormulas[String(c)];
      delete customFormulas[`fg:${c}`];
    }
  }

  let notesChanged = false;
  if (employeeData.notes && typeof employeeData.notes === "object" && employeeData.notes.name !== undefined) {
    const nameNote = String(employeeData.notes.name ?? "");
    if (nameNote) cellNotes["0"] = nameNote;
    else delete cellNotes["0"];
    for (let c = 1; c <= 8; c++) delete cellNotes[String(c)];
    notesChanged = true;
  }

  const normalizedName = stripSheetTextEscape(String(rawScalars["0"] ?? employeeData.name ?? "")).trim();
  const normalizedRole = stripSheetTextEscape(String(rawScalars["1"] ?? employeeData.role ?? "")).trim();
  const nextStudentLoanPlan = String(rawScalars["7"] ?? employeeData.studentLoan ?? "").trim();
  const nextPensionPct = String(rawScalars["8"] ?? employeeData.pension ?? "").trim();

  let monthlyOverrides = existing?.monthly_overrides ? { ...existing.monthly_overrides } : {};
  let monthlyYmOverrides = existing?.monthly_ym_overrides
    ? { ...existing.monthly_ym_overrides }
    : mergePreservedOutOfWindowSalariesYmMap_(
        existing?.monthly_ym_overrides,
        convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
        salLookup.baseYmToCol
      );

  const fcOvMap = readForecastOverrideMonths_(rawScalars);
  if (existing && Object.keys(fcOvMap).length > 0) {
    monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", salLookup);
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const fyCalendar = computeDualFyCalendars(tki)?.pulseFyCalendar || computeFyCalendar(tki?.fy_start_date);
    const hasStudentLoan = nextStudentLoanPlan.toLowerCase() === "yes";
    const hasPension = nextPensionPct.toLowerCase() !== "no";

    for (const [ym, meta] of Object.entries(fcOvMap)) {
      if (meta?.managedBySalaryRules) continue;
      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      const startColIdx =
        salLookup.baseYmToCol.size > 0
          ? salLookup.baseYmToCol.get(ym)
          : Number.isInteger(mInfo?.index)
            ? 11 + mInfo.index * 7
            : undefined;
      if (!Number.isInteger(startColIdx) || startColIdx < 11) continue;
      salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);

      const hasAnyExistingCell = SALARIES_FORECAST_SUBCOL_KEYS.some((_, k) => {
        const colKey = String(startColIdx + k);
        const v = monthlyOverrides[colKey];
        const f = customFormulas[colKey];
        return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
      });
      if (!hasAnyExistingCell) {
        delete fcOvMap[ym];
        continue;
      }

      const salNum = Number.isFinite(Number(meta?.salary))
        ? Number(meta.salary)
        : parseNullableNumeric_(monthlyOverrides[String(startColIdx)]);
      if (salNum === null || !Number.isFinite(salNum) || salNum < 0) continue;

      const amounts7 = buildAutoCalculatedSalaryAmounts_(
        salNum,
        { hasStudentLoan, hasPension },
        tki?.payroll_tax_tables || {},
        mInfo?.ukTaxYearCode || ""
      );
      for (let k = 0; k < 7; k++) {
        const colIdx = startColIdx + k;
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
          preserveFormulaEscape: true,
        });
      }
    }
    writeForecastOverrideMonths_(rawScalars, fcOvMap);
    monthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
      existing?.monthly_ym_overrides,
      convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
      salLookup.baseYmToCol
    );
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Salaries",
    colToYm: salLookup.colToKey,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    sort_order: existing?.sort_order ?? (effectiveSheetRow !== null ? effectiveSheetRow - 4 : (overflowEmpSortOrder ?? 50)),
    sheet_row_num: effectiveSheetRow,
    employee_name: normalizedName,
    role_title: normalizedRole,
    fte_salary: parseNumericOrDefault_(rawScalars["2"] ?? employeeData.fteSalary, 0, effThousandsSep),
    fte: parseNumericOrDefault_(rawScalars["3"] ?? employeeData.fte, 1, effThousandsSep),
    start_date: formatExcelSerialOrDateText_(rawScalars["4"] ?? employeeData.startDate),
    end_date: formatExcelSerialOrDateText_(rawScalars["5"] ?? employeeData.endDate),
    delivery_pct: parseDeliveryFraction_(rawScalars["6"] ?? employeeData.deliveryPct, 0),
    student_loan_plan: nextStudentLoanPlan,
    pension_pct: nextPensionPct,
    monthly_overrides: monthlyOverrides,
    monthly_forecasts: existing?.monthly_forecasts || {},
    monthly_effective: existing?.monthly_effective || {},
    monthly_ym_overrides: monthlyYmOverrides,
    monthly_ym_forecasts: existing?.monthly_ym_forecasts || convertSalariesColMapToSemanticMap(existing?.monthly_forecasts || {}, salLookup),
    monthly_ym_effective: existing?.monthly_ym_effective || convertSalariesColMapToSemanticMap(existing?.monthly_effective || {}, salLookup),
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  let savedEmpRow = null;
  if (existing?.id) {
    const { data: updated, error } = await supabase
      .from("pulse_employees")
      .update(payload)
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId)
      .select("*")
      .single();
    if (error) throw new Error(`Failed updating employee: ${error.message}`);
    savedEmpRow = updated;
  } else {
    const { data: inserted, error } = await supabase.from("pulse_employees").insert(payload).select("*").single();
    if (error) throw new Error(`Failed inserting employee: ${error.message}`);
    savedUuid = inserted?.id || null;
    savedEmpRow = inserted;
  }

  let bonusNotesChanged = false;
  let bonusNotesCleared = false;
  if (savedEmpRow?.id && !savedEmpRow.raw_scalars?._isSystemCommissionRow) {
    const { data: nbMeta } = await supabase
      .from("pulse_nb_to_find")
      .select("salaries_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle()
      .then((r) => r, () => ({ data: null }));
    const liveRules = Array.isArray(nbMeta?.salaries_rollups?.salaryIncreaseRules)
      ? nbMeta.salaries_rollups.salaryIncreaseRules
      : [];
    if (liveRules.length > 0 || Object.values(fcOvMap).some((m) => m?.managedBySalaryRules)) {
      const ruleRes = await syncLiveSalaryIncreaseRulesToEmployees_({
        supabase,
        sbCtx,
        employees: [savedEmpRow],
        rules: liveRules,
        ymLookups,
        targetEmployeeIds: [savedEmpRow.id],
      });
      bonusNotesChanged = Boolean(ruleRes?.bonusNotesChanged || ruleRes?.adjNotesChanged);
      bonusNotesCleared = Boolean(ruleRes?.bonusNotesCleared || ruleRes?.adjNotesCleared);
    } else {
      try {
        const { syncEmployeeTemporaryAdjustmentsToEmployees_ } = await import("./employeeAdjustmentsService.js");
        const adjSyncRes = await syncEmployeeTemporaryAdjustmentsToEmployees_({
          supabase,
          sbCtx,
          employees: [savedEmpRow],
          rules: liveRules,
          ymLookups,
          targetEmployeeIds: [savedEmpRow.id],
        });
        if (adjSyncRes?.notesChanged) bonusNotesChanged = true;
        if (adjSyncRes?.notesCleared) bonusNotesCleared = true;
      } catch (adjErr) {
        console.warn("Employee save -> temporary adjustment sync warning:", adjErr?.message);
      }
      try {
        const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
        const bonusSyncRes = await syncEmployeeOneOffBonusesToEmployees_({
          supabase,
          sbCtx,
          employees: null,
          rules: liveRules,
          ymLookups,
          targetEmployeeIds: [savedEmpRow.id],
        });
        if (bonusSyncRes?.notesChanged) bonusNotesChanged = true;
        if (bonusSyncRes?.notesCleared) bonusNotesCleared = true;
      } catch (bonusErr) {
        console.warn("Employee save -> one-off bonus sync warning:", bonusErr?.message);
      }
    }
  }

  const anyNotesChanged = Boolean(notesChanged || bonusNotesChanged);
  const shouldAllowClearAllNotes = Boolean(
    (notesChanged && !String(employeeData.notes?.name ?? "")) || bonusNotesCleared
  );

  if (savedEmpRow?.id) {
    try {
      const { syncActiveEmployeeTermFromRosterEdit_ } = await import("./employeeTermsService.js");
      await syncActiveEmployeeTermFromRosterEdit_({ supabase, sbCtx, employeeRow: savedEmpRow });
    } catch (termErr) {
      console.warn("Employee save -> active term sync warning:", termErr?.message);
    }
  }

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
      deferComparisonRecompute: true,
      notesChangedTabs: anyNotesChanged ? ["Salaries"] : [],
      ...(shouldAllowClearAllNotes ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
    });
  }

  return {
    handled: true,
    success: true,
    sheetRow: effectiveSheetRow,
    employeeUuid: savedUuid,
    notesChanged: anyNotesChanged,
    allowClearAllNotes: shouldAllowClearAllNotes,
    message: "Employee updated successfully.",
  };
}

export async function deleteEmployeeDataDirect({
  masterSheetId = null,
  clientSheetId = null,
  clientName = "",
  sheetRow = null,
  employeeUuid = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const cleanUuid = String(employeeUuid || "").trim();
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : NaN;

  let existing = null;
  if (cleanUuid && UUID_REGEX.test(cleanUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", cleanUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee: ${error.message}`);
    existing = data;
  }
  if (!existing && Number.isInteger(rn) && rn >= 4 && rn <= 53) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rn)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee row ${rn}: ${error.message}`);
    existing = data;
  }
  if (!existing?.id) {
    const err = new Error("Employee could not be found.");
    err.statusCode = 404;
    throw err;
  }
  if (existing.raw_scalars?._isSystemCommissionRow) {
    const err = new Error("Commission summary rows cannot be deleted.");
    err.statusCode = 400;
    throw err;
  }

  const deletedName = String(existing.employee_name || "").trim() || "Employee";
  const resolvedSheetRow = existing.sheet_row_num != null ? Number(existing.sheet_row_num) : null;

  const { error: delErr } = await supabase
    .from("pulse_employees")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("id", existing.id);
  if (delErr) throw new Error(`Failed deleting employee: ${delErr.message}`);

  // Clean up any live salary increase rules targeting or excluding this employee
  const { data: nbRow, error: nbErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, salaries_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (!nbErr && nbRow?.id && Array.isArray(nbRow.salaries_rollups?.salaryIncreaseRules)) {
    const prevRules = nbRow.salaries_rollups.salaryIncreaseRules;
    let rulesChanged = false;
    const nextRules = [];
    for (const r of prevRules) {
      if (!r || typeof r !== "object") continue;
      if (r.scope !== "all") {
        const matchId = Boolean(r.employeeId && r.employeeId === existing.id);
        const matchRow = Number.isInteger(resolvedSheetRow) && Number(r.sheetRow) === resolvedSheetRow;
        if (matchId || matchRow) {
          rulesChanged = true;
          continue;
        }
        nextRules.push(r);
      } else {
        const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [];
        const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [];
        const nextExclIds = exclIds.filter((id) => id !== existing.id);
        const nextExclRows = Number.isInteger(resolvedSheetRow)
          ? exclRows.filter((sr) => Number(sr) !== resolvedSheetRow)
          : exclRows;
        if (nextExclIds.length !== exclIds.length || nextExclRows.length !== exclRows.length) {
          rulesChanged = true;
          nextRules.push({ ...r, excludedEmployeeIds: nextExclIds, excludedSheetRows: nextExclRows });
        } else {
          nextRules.push(r);
        }
      }
    }
    if (rulesChanged) {
      const nextRollups = { ...nbRow.salaries_rollups, salaryIncreaseRules: nextRules };
      const { error: nbUpdErr } = await supabase
        .from("pulse_nb_to_find")
        .update({ salaries_rollups: nextRollups, updated_at: new Date().toISOString() })
        .eq("id", nbRow.id)
        .eq("client_id", sbCtx.clientId);
      if (nbUpdErr) throw new Error(`Failed updating salary increase rule exclusions: ${nbUpdErr.message}`);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    deletedName,
    deletedUuid: existing.id,
    sheetRow: resolvedSheetRow,
    message: `Removed "${deletedName}".`,
  };
}

export async function saveSalaryForecastOverrideDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  monthKeys = [],
  salaryAmount = null,
  clear = false,
  sessionUserEmail = "",
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const dedupedMonthKeys = [];
  const seenMonthKeys = new Set();
  for (const rawKey of Array.isArray(monthKeys) ? monthKeys : []) {
    const k = String(rawKey || "").trim();
    if (!YM_KEY_RE.test(k)) {
      const err = new Error("Invalid month key format. Expected YYYY-MM.");
      err.statusCode = 400;
      throw err;
    }
    if (!seenMonthKeys.has(k)) {
      seenMonthKeys.add(k);
      dedupedMonthKeys.push(k);
    }
  }
  if (dedupedMonthKeys.length === 0 || dedupedMonthKeys.length > 36) {
    const err = new Error("Between 1 and 36 valid month keys are required.");
    err.statusCode = 400;
    throw err;
  }

  let roundedSalary = null;
  if (!clear) {
    if (salaryAmount === null || salaryAmount === undefined || String(salaryAmount).trim() === "") {
      const err = new Error("Monthly salary amount is required.");
      err.statusCode = 400;
      throw err;
    }
    if (typeof salaryAmount === "string" && salaryAmount.trim().startsWith("=")) {
      const err = new Error("Please enter a numeric salary amount.");
      err.statusCode = 400;
      throw err;
    }
    let parsedSalary = NaN;
    if (typeof salaryAmount === "number") {
      parsedSalary = salaryAmount;
    } else {
      const cleaned = String(salaryAmount).replace(/[£$€,\s]/g, "").trim();
      if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
        parsedSalary = Number(cleaned);
      }
    }
    if (!Number.isFinite(parsedSalary) || parsedSalary < 0 || parsedSalary > 10_000_000) {
      const err = new Error("Monthly salary must be a valid non-negative number up to 10,000,000.");
      err.statusCode = 400;
      throw err;
    }
    roundedSalary = roundTwoDec_(parsedSalary);
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  const supabase = getSupabaseAdmin();
  let existing = null;
  if (anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", anchor.entityUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee ${anchor.entityUuid}: ${error.message}`);
    existing = data;
  }
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  const rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if ((!existing?.id && (Number.isNaN(rowNum) || rowNum < 4 || rowNum > 53)) || (!Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53))) {
    const err = new Error("Employee row reference must be between 4 and 53.");
    err.statusCode = 400;
    throw err;
  }
  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) {
    const err = new Error("Employee not found.");
    err.statusCode = 404;
    throw err;
  }

  const [ymLookups, tki] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }),
  ]);
  const fyCalendar = computeDualFyCalendars(tki)?.pulseFyCalendar || computeFyCalendar(tki?.fy_start_date);
  let salLookup = ymLookups.Salaries;

  const monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", salLookup);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: salLookup,
  });
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const forecastMap = readForecastOverrideMonths_(rawScalars);
  const r0 = !Number.isNaN(rowNum) && rowNum >= 4 ? rowNum - 1 : 3;

  const hasStudentLoan = String(existing.student_loan_plan ?? "").trim().toLowerCase() === "yes";
  const hasPension = String(existing.pension_pct ?? "").trim().toLowerCase() !== "no";
  const fteSalaryVal = parseNumericOrDefault_(existing.fte_salary ?? rawScalars["2"], 0);
  const fteVal = parseNumericOrDefault_(existing.fte ?? rawScalars["3"], 1);
  const isSingleMonth = dedupedMonthKeys.length === 1;
  const nowIso = new Date().toISOString();

  const updatedMonths = [];
  const skippedActualMonths = [];
  const skippedInactiveMonths = [];
  const skippedOutOfRangeMonths = [];
  const bonusMonthsToResync = [];
  let notesChanged = false;
  const currencySymbol = String(tki?.currency_symbol || "£").trim() || "£";
  const prevMonthlyYmOverrides =
    existing?.monthly_ym_overrides && typeof existing.monthly_ym_overrides === "object"
      ? { ...existing.monthly_ym_overrides }
      : {};
  const existingFieldFormulas =
    existing?.field_formulas && typeof existing.field_formulas === "object" ? existing.field_formulas : {};
  const existingFieldNotes =
    existing?.field_notes && typeof existing.field_notes === "object" ? existing.field_notes : {};
  const outOfWindowSemUpdates = {};
  const outOfWindowSemDeletes = [];
  const outOfWindowFormulaDeletes = [];
  const outOfWindowNoteUpdates = {};
  const outOfWindowNoteDeletes = [];

  for (const ym of dedupedMonthKeys) {
    const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
    const startColIdx =
      salLookup.baseYmToCol.size > 0
        ? salLookup.baseYmToCol.get(ym)
        : Number.isInteger(mInfo?.index)
          ? 11 + mInfo.index * 7
          : undefined;
    if (!mInfo) {
      if (isSingleMonth) {
        const err = new Error(`Month ${ym} is outside the forecast window.`);
        err.statusCode = 400;
        throw err;
      }
      skippedOutOfRangeMonths.push(ym);
      continue;
    }

    const inSheetWindow = Number.isInteger(startColIdx) && startColIdx >= 11 && startColIdx + 6 <= 263;
    if (inSheetWindow) {
      salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);
    }

    const hasExistingOv = inSheetWindow
      ? SALARIES_FORECAST_SUBCOL_KEYS.some((_, k) => {
          const colKey = String(startColIdx + k);
          const v = monthlyOverrides[colKey];
          const f = customFormulas[colKey];
          return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
        })
      : SALARIES_FORECAST_SUBCOL_KEYS.some((sk) => {
          const semK = `${ym}:${sk}`;
          const v = prevMonthlyYmOverrides[semK];
          const f = existingFieldFormulas[semK];
          return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
        });
    const isExistingFcOv = Object.prototype.hasOwnProperty.call(forecastMap, ym);

    if (hasExistingOv && !isExistingFcOv) {
      if (isSingleMonth) {
        const err = new Error("Cannot change salary forecast for a month that already has actuals.");
        err.statusCode = 400;
        throw err;
      }
      skippedActualMonths.push(ym);
      continue;
    }

    const activeInMonth = isEmployeeActiveInMonth(existing, mInfo);
    const hasForecastAmt = Number(existing.monthly_ym_forecasts?.[`${ym}:salary`] || 0) > 0 || fteSalaryVal * fteVal > 0;
    if (!clear && !(activeInMonth && hasForecastAmt) && !isExistingFcOv) {
      if (isSingleMonth) {
        const err = new Error("Employee is not active in this month.");
        err.statusCode = 400;
        throw err;
      }
      skippedInactiveMonths.push(ym);
      continue;
    }

    const curMeta = forecastMap[ym] || null;

    if (clear) {
      if (!isExistingFcOv) {
        continue;
      }
      if (curMeta?.hasOneOffBonus && Number(curMeta?.bonusAmount) > 0) {
        const nextMeta = { ...curMeta, managedByBonusOnly: true };
        delete nextMeta.manualBaseSalary;
        delete nextMeta.managedBySalaryRules;
        delete nextMeta.effectiveFteSalary;
        delete nextMeta.appliedRuleIds;
        delete nextMeta.updatedBy;
        forecastMap[ym] = nextMeta;
        bonusMonthsToResync.push(ym);
        updatedMonths.push(ym);
      } else {
        if (inSheetWindow) {
          for (let k = 0; k < 7; k++) {
            const colIdx = startColIdx + k;
            applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, "", {
              preserveFormulaEscape: true,
            });
          }
        } else {
          for (const sk of SALARIES_FORECAST_SUBCOL_KEYS) {
            outOfWindowSemDeletes.push(`${ym}:${sk}`);
            outOfWindowFormulaDeletes.push(`${ym}:${sk}`);
          }
        }
        delete forecastMap[ym];
        updatedMonths.push(ym);
      }
    } else {
      const hasActiveBonus = Boolean(curMeta?.hasOneOffBonus && Number(curMeta?.bonusAmount) > 0);
      const bonusAmt = hasActiveBonus ? roundTwoDec_(Number(curMeta.bonusAmount)) : 0;
      const effectiveGross = hasActiveBonus ? roundTwoDec_(roundedSalary + bonusAmt) : roundedSalary;
      const amounts7 = buildAutoCalculatedSalaryAmounts_(
        effectiveGross,
        { hasStudentLoan, hasPension },
        tki?.payroll_tax_tables || {},
        mInfo.ukTaxYearCode
      );
      if (inSheetWindow) {
        for (let k = 0; k < 7; k++) {
          const colIdx = startColIdx + k;
          applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
            preserveFormulaEscape: true,
          });
        }
      } else {
        for (let k = 0; k < 7; k++) {
          const semK = `${ym}:${SALARIES_FORECAST_SUBCOL_KEYS[k]}`;
          outOfWindowSemUpdates[semK] = amounts7[k];
          outOfWindowFormulaDeletes.push(semK);
        }
      }
      if (hasActiveBonus) {
        const bonusItemsList = Array.isArray(curMeta.bonusItems) && curMeta.bonusItems.length > 0
          ? curMeta.bonusItems
          : [{ amount: bonusAmt, label: "One-off bonus", note: "" }];
        const prevNote = inSheetWindow
          ? String(cellNotes[String(startColIdx)] || "")
          : String(existingFieldNotes[`${ym}:salary`] || "");
        const cleanedPrev = stripManagedAdjustmentNoteLines(prevNote);
        const nextNote = composeBonusCellNote(cleanedPrev, {
          baseSalary: roundedSalary,
          bonusItems: bonusItemsList,
          currencySymbol,
        });
        if (inSheetWindow) {
          if (nextNote) cellNotes[String(startColIdx)] = nextNote;
          else delete cellNotes[String(startColIdx)];
          if (nextNote !== prevNote) notesChanged = true;
        } else {
          if (nextNote) outOfWindowNoteUpdates[`${ym}:salary`] = nextNote;
          else outOfWindowNoteDeletes.push(`${ym}:salary`);
        }

        forecastMap[ym] = {
          salary: amounts7[0],
          baseSalary: roundedSalary,
          manualBaseSalary: roundedSalary,
          hasOneOffBonus: true,
          bonusAmount: bonusAmt,
          bonusCount: curMeta.bonusCount || bonusItemsList.length,
          bonusItems: bonusItemsList,
          updatedAt: nowIso,
          updatedBy: String(sessionUserEmail || "").trim(),
        };
      } else {
        const prevNote = inSheetWindow
          ? String(cellNotes[String(startColIdx)] || "")
          : String(existingFieldNotes[`${ym}:salary`] || "");
        const cleanedNote = stripManagedAdjustmentNoteLines(stripManagedBonusNoteLines(prevNote));
        if (cleanedNote !== prevNote) {
          if (inSheetWindow) {
            if (cleanedNote) cellNotes[String(startColIdx)] = cleanedNote;
            else delete cellNotes[String(startColIdx)];
            notesChanged = true;
          } else {
            if (cleanedNote) outOfWindowNoteUpdates[`${ym}:salary`] = cleanedNote;
            else outOfWindowNoteDeletes.push(`${ym}:salary`);
          }
        }
        forecastMap[ym] = {
          salary: amounts7[0],
          manualBaseSalary: roundedSalary,
          updatedAt: nowIso,
          updatedBy: String(sessionUserEmail || "").trim(),
        };
      }
      updatedMonths.push(ym);
    }
  }

  if (updatedMonths.length === 0) {
    if (clear) {
      return {
        handled: true,
        success: true,
        employeeUuid: existing.id,
        sheetRow: !Number.isNaN(rowNum) ? rowNum : null,
        updatedMonths: [],
        skippedActualMonths,
        skippedInactiveMonths,
        skippedOutOfRangeMonths,
        cleared: true,
        message: "No edited forecast months to reset.",
      };
    }
    const reason =
      skippedActualMonths.length > 0 && skippedInactiveMonths.length === 0
        ? "All selected months already have actuals."
        : skippedInactiveMonths.length > 0 && skippedActualMonths.length === 0
          ? "Employee is not active in any of the selected months."
          : "No eligible forecast months were found to update.";
    const err = new Error(reason);
    err.statusCode = 400;
    throw err;
  }

  writeForecastOverrideMonths_(rawScalars, forecastMap);
  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Salaries",
    colToYm: salLookup.colToKey,
  });
  let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
    existing?.monthly_ym_overrides,
    convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
    salLookup.baseYmToCol
  );
  for (const delK of outOfWindowSemDeletes) delete nextMonthlyYmOverrides[delK];
  nextMonthlyYmOverrides = { ...nextMonthlyYmOverrides, ...outOfWindowSemUpdates };
  const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
  for (const delK of outOfWindowFormulaDeletes) delete nextFieldFormulas[delK];
  const nextFieldNotes = { ...(split.fieldNotes || {}) };
  for (const delK of outOfWindowNoteDeletes) delete nextFieldNotes[delK];
  Object.assign(nextFieldNotes, outOfWindowNoteUpdates);

  const { data: updatedEmpRow, error } = await supabase
    .from("pulse_employees")
    .update({
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: nextMonthlyYmOverrides,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: nextFieldFormulas,
      field_notes: nextFieldNotes,
    })
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (error) throw new Error(`Failed updating salary forecast override: ${error.message}`);

  if (clear && updatedEmpRow?.id && !updatedEmpRow.raw_scalars?._isSystemCommissionRow) {
    const { data: nbMeta } = await supabase
      .from("pulse_nb_to_find")
      .select("salaries_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle()
      .then((r) => r, () => ({ data: null }));
    const liveRules = Array.isArray(nbMeta?.salaries_rollups?.salaryIncreaseRules)
      ? nbMeta.salaries_rollups.salaryIncreaseRules
      : [];
    if (liveRules.length > 0) {
      const ruleRes = await syncLiveSalaryIncreaseRulesToEmployees_({
        supabase,
        sbCtx,
        employees: [updatedEmpRow],
        rules: liveRules,
        ymLookups,
        tki,
        targetEmployeeIds: [updatedEmpRow.id],
      });
      if (ruleRes?.adjNotesChanged) notesChanged = true;
    } else {
      try {
        const { syncEmployeeTemporaryAdjustmentsToEmployees_ } = await import("./employeeAdjustmentsService.js");
        const adjRes = await syncEmployeeTemporaryAdjustmentsToEmployees_({
          supabase,
          sbCtx,
          employees: [updatedEmpRow],
          rules: liveRules,
          ymLookups,
          tki,
          targetEmployeeIds: [updatedEmpRow.id],
          targetYms: updatedMonths,
        });
        if (adjRes?.notesChanged) notesChanged = true;
      } catch (adjErr) {
        console.warn("Forecast reset -> temporary adjustment resync warning:", adjErr?.message);
      }
    }
    if (bonusMonthsToResync.length > 0) {
      try {
        const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
        const bonusRes = await syncEmployeeOneOffBonusesToEmployees_({
          supabase,
          sbCtx,
          rules: liveRules,
          ymLookups,
          tki,
          targetEmployeeIds: [updatedEmpRow.id],
          targetYms: bonusMonthsToResync,
        });
        if (bonusRes?.notesChanged) notesChanged = true;
      } catch (bonusErr) {
        console.warn("Forecast reset -> one-off bonus resync warning:", bonusErr?.message);
      }
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    deferComparisonRecompute: true,
    notesChangedTabs: notesChanged ? ["Salaries"] : [],
  });
  return {
    handled: true,
    success: true,
    employeeUuid: existing.id,
    sheetRow: !Number.isNaN(rowNum) ? rowNum : null,
    updatedMonths,
    skippedActualMonths,
    skippedInactiveMonths,
    skippedOutOfRangeMonths,
    cleared: Boolean(clear),
    message: clear
      ? `Reset salary forecast for ${updatedMonths.length} month${updatedMonths.length === 1 ? "" : "s"}.`
      : `Updated salary forecast for ${updatedMonths.length} month${updatedMonths.length === 1 ? "" : "s"}.`,
  };
}

export async function saveSalaryAmountOverrideDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colLetterStart,
  monthKey = null,
  amounts,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  const supabase = getSupabaseAdmin();
  let existing = null;
  if (anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", anchor.entityUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee ${anchor.entityUuid}: ${error.message}`);
    existing = data;
  }
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  const rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if (!existing?.id && !Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53)) {
    throw new Error("sheetRow must be between 4 and 53.");
  }
  if (!existing?.id && Number.isNaN(rowNum) && !employeeName) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

  const [ymLookups, tki] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const fyCalendar = computeDualFyCalendars(tki)?.pulseFyCalendar || computeFyCalendar(tki?.fy_start_date);
  const cleanMonthKey = monthKey ? String(monthKey).trim() : "";
  const isValidYmKey = Boolean(cleanMonthKey && YM_KEY_RE.test(cleanMonthKey));
  const mInfoFromYm = isValidYmKey ? fyCalendar?.monthByYm?.get(cleanMonthKey) || null : null;
  const resolvedFromYm =
    isValidYmKey && ymLookups.Salaries.baseYmToCol.has(cleanMonthKey)
      ? ymLookups.Salaries.baseYmToCol.get(cleanMonthKey)
      : NaN;
  const startColIdx = !Number.isNaN(resolvedFromYm)
    ? resolvedFromYm
    : colLetterStart
      ? colLetterToNum(String(colLetterStart || "").trim().toUpperCase()) - 1
      : NaN;
  const amountsValid = Array.isArray(amounts) && amounts.length >= 1 && amounts.length <= 7;
  const inSheetWindow =
    amountsValid &&
    Number.isInteger(startColIdx) &&
    startColIdx >= 11 &&
    (startColIdx - 11) % 7 === 0 &&
    startColIdx + amounts.length - 1 <= 263;
  const isOutOfWindowYm = amountsValid && !inSheetWindow && isValidYmKey && Boolean(mInfoFromYm);
  if (!inSheetWindow && !isOutOfWindowYm) {
    throw new Error("Invalid salary override column range.");
  }

  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing && employeeName) {
    const cleanEmpName = String(employeeName || "").trim().toLowerCase();
    const { data: allEmps, error: allErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId);
    if (allErr) throw new Error(`Failed searching employee by name: ${allErr.message}`);
    const matches = (allEmps || []).filter(
      (e) => String(e.employee_name || "").trim().toLowerCase() === cleanEmpName
    );
    if (matches.length === 1) existing = matches[0];
  }
  if (!existing && !Number.isNaN(rowNum) && rowNum >= 4 && rowNum <= 53) {
    const cleanName = stripSheetTextEscape(sanitizeFormulaInput(String(employeeName || "").trim()));
    const { data: inserted, error: insErr } = await supabase
      .from("pulse_employees")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        sort_order: rowNum - 4,
        sheet_row_num: rowNum,
        employee_name: cleanName,
        raw_scalars: cleanName ? { "0": cleanName } : {},
      })
      .select("*")
      .single();
    if (insErr) throw new Error(`Failed inserting missing employee row ${rowNum}: ${insErr.message}`);
    existing = inserted;
  }
  if (!existing?.id) return { handled: false };

  const monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", ymLookups.Salaries);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: ymLookups.Salaries,
  });
  const r0 = !Number.isNaN(rowNum) && rowNum >= 4 ? rowNum - 1 : 3;
  const resolvedYm = cleanMonthKey || (!isOutOfWindowYm ? ymLookups.Salaries.baseColToYm.get(startColIdx) : null) || null;
  const prevMonthlyYmOverrides =
    existing?.monthly_ym_overrides && typeof existing.monthly_ym_overrides === "object"
      ? { ...existing.monthly_ym_overrides }
      : {};
  const existingFieldFormulas =
    existing?.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
  const existingFieldNotes =
    existing?.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};

  const candidateEdits = [];
  for (let i = 0; i < amounts.length; i++) {
    const rawV = sanitizeFormulaInput(amounts[i] === null || amounts[i] === undefined ? "" : amounts[i]);
    if (isOutOfWindowYm) {
      const semK = `${resolvedYm}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
      candidateEdits.push({
        rowNum: r0 + 1,
        colIdx0: -1,
        colLetter: "",
        fieldName: `${existing.employee_name || employeeName || `Salary row ${r0 + 1}`} (${resolvedYm})`,
        existingFormula: existingFieldFormulas[semK] || "",
        incomingVal: rawV,
        existingVal: prevMonthlyYmOverrides[semK] ?? "",
      });
    } else {
      const colIdx = startColIdx + i;
      candidateEdits.push({
        rowNum: r0 + 1,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `${existing.employee_name || employeeName || `Salary row ${r0 + 1}`} (${resolvedYm || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[String(colIdx)] || "",
        incomingVal: rawV,
        existingVal: monthlyOverrides[String(colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Salaries",
      edits: candidateEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const hasNonEmptyActual = amounts.some((a) => a !== null && a !== undefined && String(a).trim() !== "");
  const outOfWindowSemUpdates = {};
  const outOfWindowSemDeletes = [];
  const outOfWindowFormulaDeletes = [];
  const outOfWindowNoteUpdates = {};
  const outOfWindowNoteDeletes = [];
  let bonusNoteCleared = false;
  if (isOutOfWindowYm) {
    for (let i = 0; i < amounts.length; i++) {
      const semK = `${resolvedYm}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
      const rawV = sanitizeFormulaInput(amounts[i] === null || amounts[i] === undefined ? "" : amounts[i]);
      if (rawV === "") {
        outOfWindowSemDeletes.push(semK);
      } else {
        outOfWindowSemUpdates[semK] = rawV;
      }
      outOfWindowFormulaDeletes.push(semK);
    }
    if (resolvedYm && hasNonEmptyActual && existingFieldNotes[`${resolvedYm}:salary`]) {
      const stripped = stripManagedAdjustmentNoteLines(stripManagedBonusNoteLines(existingFieldNotes[`${resolvedYm}:salary`]));
      if (stripped !== String(existingFieldNotes[`${resolvedYm}:salary`])) {
        if (stripped) outOfWindowNoteUpdates[`${resolvedYm}:salary`] = stripped;
        else outOfWindowNoteDeletes.push(`${resolvedYm}:salary`);
      }
    }
  } else {
    for (let i = 0; i < amounts.length; i++) {
      const colIdx = startColIdx + i;
      const rawV = sanitizeFormulaInput(amounts[i] === null || amounts[i] === undefined ? "" : amounts[i]);
      applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, rawV, { preserveFormulaEscape: true });
    }
    if (resolvedYm && hasNonEmptyActual && cellNotes[String(startColIdx)]) {
      const stripped = stripManagedAdjustmentNoteLines(stripManagedBonusNoteLines(cellNotes[String(startColIdx)]));
      if (stripped !== String(cellNotes[String(startColIdx)])) {
        bonusNoteCleared = true;
        if (stripped) cellNotes[String(startColIdx)] = stripped;
        else delete cellNotes[String(startColIdx)];
      }
    }
  }
  const existingFcMap = readForecastOverrideMonths_(existing.raw_scalars);
  let rawScalarsUpdate = null;
  if (resolvedYm && Object.prototype.hasOwnProperty.call(existingFcMap, resolvedYm)) {
    const nextRawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    delete existingFcMap[resolvedYm];
    writeForecastOverrideMonths_(nextRawScalars, existingFcMap);
    rawScalarsUpdate = nextRawScalars;
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Salaries",
    colToYm: ymLookups.Salaries.colToKey,
  });
  let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
    existing?.monthly_ym_overrides,
    convertSalariesColMapToSemanticMap(monthlyOverrides, ymLookups.Salaries),
    ymLookups.Salaries.baseYmToCol
  );
  for (const delK of outOfWindowSemDeletes) delete nextMonthlyYmOverrides[delK];
  nextMonthlyYmOverrides = { ...nextMonthlyYmOverrides, ...outOfWindowSemUpdates };
  const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
  for (const delK of outOfWindowFormulaDeletes) delete nextFieldFormulas[delK];
  const nextFieldNotes = { ...(split.fieldNotes || {}) };
  for (const delK of outOfWindowNoteDeletes) delete nextFieldNotes[delK];
  Object.assign(nextFieldNotes, outOfWindowNoteUpdates);

  const { error } = await supabase
    .from("pulse_employees")
    .update({
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: nextMonthlyYmOverrides,
      ...(rawScalarsUpdate ? { raw_scalars: rawScalarsUpdate } : {}),
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: nextFieldFormulas,
      field_notes: nextFieldNotes,
    })
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (error) throw new Error(`Failed updating salary override: ${error.message}`);

  if (resolvedYm && hasNonEmptyActual) {
    try {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      await markEmployeeBonusesSettledForMonth_({
        supabase,
        clientId: sbCtx.clientId,
        periodYm: resolvedYm,
        employeeIds: [existing.id],
      });
    } catch (bonusErr) {
      console.warn("Salary override -> bonus settle warning:", bonusErr?.message);
    }
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Salaries", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    deferComparisonRecompute: true,
    notesChangedTabs: bonusNoteCleared ? ["Salaries"] : [],
    ...(bonusNoteCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  return {
    handled: true,
    success: true,
    employeeUuid: existing.id,
    monthKey: resolvedYm,
    message: "Salary amount override saved.",
  };
}

const SALARY_ACTUAL_FIELD_LABELS = [
  "Salary",
  "Ee NICs",
  "Er NICs",
  "Student loan",
  "Ee pension",
  "Er pension",
  "PAYE",
];

function parseSalaryActualNumber_(rawVal, fieldLabel = "Amount") {
  if (rawVal === null || rawVal === undefined) return 0;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || Math.abs(rawVal) > 10_000_000) {
      const err = new Error(`${fieldLabel} must be a valid number.`);
      err.statusCode = 400;
      throw err;
    }
    return roundTwoDec_(rawVal);
  }
  const str = String(rawVal).trim();
  if (!str) return 0;
  if (/^\s*=/.test(str)) {
    const err = new Error("Formulas are not allowed in salary actuals. Please enter a numeric amount.");
    err.statusCode = 400;
    throw err;
  }
  const isParenNeg = str.startsWith("(") && str.endsWith(")");
  let cleaned = str.replace(/[£$€,\s()]/g, "").trim();
  if (isParenNeg && cleaned && !cleaned.startsWith("-")) {
    cleaned = `-${cleaned}`;
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const err = new Error(`${fieldLabel} must be a valid number.`);
    err.statusCode = 400;
    throw err;
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > 10_000_000) {
    const err = new Error(`${fieldLabel} must be a valid number.`);
    err.statusCode = 400;
    throw err;
  }
  return roundTwoDec_(parsed);
}

export async function saveSalaryActualsBatchDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  monthKey = null,
  colLetterStart = null,
  entries = [],
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 500) {
    const err = new Error("Please provide between 1 and 500 employee actual entries.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, tki, { data: allEmployees, error: empFetchErr }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }),
    supabase.from("pulse_employees").select("*").eq("client_id", sbCtx.clientId),
  ]);
  if (empFetchErr) {
    throw new Error(`Failed loading client employees: ${empFetchErr.message}`);
  }

  const fyCalendar = computeDualFyCalendars(tki)?.pulseFyCalendar || computeFyCalendar(tki?.fy_start_date);
  let salLookup = ymLookups.Salaries;
  const cleanMonthKey = monthKey ? String(monthKey).trim() : "";
  const mInfo = cleanMonthKey && YM_KEY_RE.test(cleanMonthKey) ? fyCalendar?.monthByYm?.get(cleanMonthKey) || null : null;

  const colFromYm =
    cleanMonthKey && YM_KEY_RE.test(cleanMonthKey) && salLookup.baseYmToCol.has(cleanMonthKey)
      ? salLookup.baseYmToCol.get(cleanMonthKey)
      : undefined;
  const colFromCal =
    salLookup.baseYmToCol.size === 0 && Number.isInteger(mInfo?.index) ? 11 + mInfo.index * 7 : undefined;
  const colFromLetter = colLetterStart ? colLetterToNum(String(colLetterStart).trim().toUpperCase()) - 1 : NaN;
  const startColIdx =
    Number.isInteger(colFromYm)
      ? colFromYm
      : Number.isInteger(colFromCal)
        ? colFromCal
        : colFromLetter;

  const inSheetWindow =
    Number.isInteger(startColIdx) &&
    startColIdx >= 11 &&
    (startColIdx - 11) % 7 === 0 &&
    startColIdx + 6 <= 263;
  const isOutOfWindowYm = !inSheetWindow && Boolean(cleanMonthKey && YM_KEY_RE.test(cleanMonthKey) && mInfo);

  if (!inSheetWindow && !isOutOfWindowYm) {
    const err = new Error("Invalid month selection for salary actuals.");
    err.statusCode = 400;
    throw err;
  }

  const resolvedYm =
    (cleanMonthKey && YM_KEY_RE.test(cleanMonthKey) ? cleanMonthKey : null) ||
    (!isOutOfWindowYm ? salLookup.baseColToYm.get(startColIdx) : null) ||
    mInfo?.ym ||
    null;
  if (resolvedYm && inSheetWindow) {
    salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, resolvedYm);
  }

  const byId = new Map();
  const byRow = new Map();
  const byName = new Map();
  for (const emp of allEmployees || []) {
    if (emp?.id) byId.set(String(emp.id), emp);
    const rn = Number(emp?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 4 && rn <= 53) {
      byRow.set(rn, emp);
    }
    const normName = String(emp?.employee_name || "").trim().toLowerCase();
    if (normName) {
      const list = byName.get(normName) || [];
      list.push(emp);
      byName.set(normName, list);
    }
  }

  const seenEmployeeIds = new Set();
  const prepared = [];
  const allCandidateEdits = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      const err = new Error("Invalid employee actuals entry.");
      err.statusCode = 400;
      throw err;
    }

    const rawUuid = entry.employeeUuid ? String(entry.employeeUuid).trim() : "";
    const rawRow =
      entry.sheetRow !== undefined && entry.sheetRow !== null && entry.sheetRow !== ""
        ? parseInt(entry.sheetRow, 10)
        : NaN;
    const rawName = String(entry.employeeName || entry.name || "").trim().toLowerCase();

    let existing = null;
    if (rawUuid && UUID_REGEX.test(rawUuid)) {
      existing = byId.get(rawUuid) || null;
    }
    if (!existing && Number.isInteger(rawRow) && rawRow >= 4 && rawRow <= 53) {
      existing = byRow.get(rawRow) || null;
    }
    if (!existing && rawName) {
      const nameMatches = byName.get(rawName) || [];
      if (nameMatches.length === 1) existing = nameMatches[0];
    }

    if (!existing?.id) {
      const err = new Error("Employee not found.");
      err.statusCode = 404;
      throw err;
    }
    if (seenEmployeeIds.has(existing.id)) {
      const err = new Error("Duplicate employee entry in salary actuals batch.");
      err.statusCode = 400;
      throw err;
    }
    seenEmployeeIds.add(existing.id);

    const isClear = Boolean(entry.clear);
    let normalizedAmounts;
    if (isClear) {
      normalizedAmounts = ["", "", "", "", "", "", ""];
    } else {
      if (!Array.isArray(entry.amounts) || entry.amounts.length !== 7) {
        const err = new Error("Each employee actuals entry must include all 7 payroll fields.");
        err.statusCode = 400;
        throw err;
      }
      normalizedAmounts = entry.amounts.map((val, idx) =>
        parseSalaryActualNumber_(val, SALARY_ACTUAL_FIELD_LABELS[idx] || "Amount")
      );
    }

    const monthlyOverrides = resolveSemanticSalariesColMap_(
      existing,
      "monthly_ym_overrides",
      "monthly_overrides",
      salLookup
    );
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "employee",
      ymLookup: salLookup,
    });
    const effRowNum = Number(existing.sheet_row_num);
    const r0 = Number.isInteger(effRowNum) && effRowNum >= 4 ? effRowNum - 1 : 3;
    const prevMonthlyYmOverrides =
      existing?.monthly_ym_overrides && typeof existing.monthly_ym_overrides === "object"
        ? { ...existing.monthly_ym_overrides }
        : {};
    const existingFieldFormulas =
      existing?.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
    const existingFieldNotes =
      existing?.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};

    for (let i = 0; i < 7; i++) {
      const rawV = sanitizeFormulaInput(normalizedAmounts[i]);
      if (isOutOfWindowYm) {
        const semK = `${resolvedYm}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
        allCandidateEdits.push({
          rowNum: r0 + 1,
          colIdx0: -1,
          colLetter: "",
          fieldName: `${existing.employee_name || entry.employeeName || `Salary row ${r0 + 1}`} (${resolvedYm})`,
          existingFormula: existingFieldFormulas[semK] || "",
          incomingVal: rawV,
          existingVal: prevMonthlyYmOverrides[semK] ?? "",
        });
      } else {
        const colIdx = startColIdx + i;
        allCandidateEdits.push({
          rowNum: r0 + 1,
          colIdx0: colIdx,
          colLetter: colIdxToLetter_(colIdx),
          fieldName: `${existing.employee_name || entry.employeeName || `Salary row ${r0 + 1}`} (${resolvedYm || colIdxToLetter_(colIdx)})`,
          existingFormula: customFormulas[String(colIdx)] || "",
          incomingVal: rawV,
          existingVal: monthlyOverrides[String(colIdx)] ?? "",
        });
      }
    }

    prepared.push({
      existing,
      isClear,
      normalizedAmounts,
      monthlyOverrides,
      prevMonthlyYmOverrides,
      customFormulas,
      cellNotes,
      existingFieldNotes,
      r0,
    });
  }

  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Salaries",
      edits: allCandidateEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  let updatedCount = 0;
  let clearedCount = 0;

  const settledEmpIds = [];
  let bonusNotesCleared = false;
  const empUpdatePayloads = [];
  let stripAdjFn = null;
  const hasNoteToStrip = prepared.some((p) =>
    !p.isClear &&
    (isOutOfWindowYm ? Boolean(p.existingFieldNotes[`${resolvedYm}:salary`]) : Boolean(p.cellNotes[String(startColIdx)]))
  );
  if (hasNoteToStrip) {
    try {
      const adjMod = await import("./employeeAdjustmentsService.js");
      stripAdjFn = adjMod.stripManagedAdjustmentNoteLines || null;
    } catch {}
  }

  for (const item of prepared) {
    const { existing, isClear, normalizedAmounts, monthlyOverrides, customFormulas, cellNotes, existingFieldNotes, r0 } = item;
    const outOfWindowSemUpdates = {};
    const outOfWindowSemDeletes = [];
    const outOfWindowFormulaDeletes = [];
    const outOfWindowNoteUpdates = {};
    const outOfWindowNoteDeletes = [];
    if (isOutOfWindowYm) {
      for (let i = 0; i < 7; i++) {
        const semK = `${resolvedYm}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
        const rawV = sanitizeFormulaInput(normalizedAmounts[i]);
        if (rawV === "") outOfWindowSemDeletes.push(semK);
        else outOfWindowSemUpdates[semK] = rawV;
        outOfWindowFormulaDeletes.push(semK);
      }
      if (!isClear) {
        settledEmpIds.push(existing.id);
        if (existingFieldNotes[`${resolvedYm}:salary`]) {
          let stripped = stripManagedBonusNoteLines(existingFieldNotes[`${resolvedYm}:salary`]);
          if (stripAdjFn) stripped = stripAdjFn(stripped);
          if (stripped !== String(existingFieldNotes[`${resolvedYm}:salary`])) {
            if (stripped) outOfWindowNoteUpdates[`${resolvedYm}:salary`] = stripped;
            else outOfWindowNoteDeletes.push(`${resolvedYm}:salary`);
          }
        }
      }
    } else {
      for (let i = 0; i < 7; i++) {
        const colIdx = startColIdx + i;
        const rawV = sanitizeFormulaInput(normalizedAmounts[i]);
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, rawV, {
          preserveFormulaEscape: true,
        });
      }
      if (!isClear) {
        settledEmpIds.push(existing.id);
        if (cellNotes[String(startColIdx)]) {
          let stripped = stripManagedBonusNoteLines(cellNotes[String(startColIdx)]);
          if (stripAdjFn) stripped = stripAdjFn(stripped);
          if (stripped !== String(cellNotes[String(startColIdx)])) {
            bonusNotesCleared = true;
            if (stripped) cellNotes[String(startColIdx)] = stripped;
            else delete cellNotes[String(startColIdx)];
          }
        }
      }
    }

    const existingFcMap = readForecastOverrideMonths_(existing.raw_scalars);
    let rawScalarsUpdate = null;
    if (resolvedYm && Object.prototype.hasOwnProperty.call(existingFcMap, resolvedYm)) {
      const nextRawScalars =
        existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
      delete existingFcMap[resolvedYm];
      writeForecastOverrideMonths_(nextRawScalars, existingFcMap);
      rawScalarsUpdate = nextRawScalars;
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Salaries",
      colToYm: salLookup.colToKey,
    });
    let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
      existing?.monthly_ym_overrides,
      convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
      salLookup.baseYmToCol
    );
    for (const delK of outOfWindowSemDeletes) delete nextMonthlyYmOverrides[delK];
    nextMonthlyYmOverrides = { ...nextMonthlyYmOverrides, ...outOfWindowSemUpdates };
    const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
    for (const delK of outOfWindowFormulaDeletes) delete nextFieldFormulas[delK];
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    for (const delK of outOfWindowNoteDeletes) delete nextFieldNotes[delK];
    Object.assign(nextFieldNotes, outOfWindowNoteUpdates);

    empUpdatePayloads.push({
      id: existing.id,
      isClear,
      payload: {
        monthly_overrides: monthlyOverrides,
        monthly_ym_overrides: nextMonthlyYmOverrides,
        ...(rawScalarsUpdate ? { raw_scalars: rawScalarsUpdate } : {}),
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nextFieldFormulas,
        field_notes: nextFieldNotes,
      },
    });
  }

  for (let i = 0; i < empUpdatePayloads.length; i += 10) {
    const chunk = empUpdatePayloads.slice(i, i + 10);
    const results = await Promise.all(
      chunk.map((item) =>
        supabase
          .from("pulse_employees")
          .update(item.payload)
          .eq("id", item.id)
          .eq("client_id", sbCtx.clientId)
      )
    );
    for (let idx = 0; idx < results.length; idx++) {
      if (results[idx].error) {
        throw new Error(`Failed updating salary actuals: ${results[idx].error.message}`);
      }
      if (chunk[idx].isClear) clearedCount += 1;
      else updatedCount += 1;
    }
  }

  if (resolvedYm && settledEmpIds.length > 0) {
    try {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      await markEmployeeBonusesSettledForMonth_({
        supabase,
        clientId: sbCtx.clientId,
        periodYm: resolvedYm,
        employeeIds: settledEmpIds,
      });
    } catch (bonusErr) {
      console.warn("Salary actuals batch -> bonus settle warning:", bonusErr?.message);
    }
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Salaries", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    deferComparisonRecompute: true,
    notesChangedTabs: bonusNotesCleared ? ["Salaries"] : [],
    ...(bonusNotesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  return {
    handled: true,
    success: true,
    monthKey: resolvedYm,
    updatedCount,
    clearedCount,
    employeeUuids: prepared.map((p) => p.existing.id),
    message:
      clearedCount > 0 && updatedCount === 0
        ? `Cleared actuals for ${clearedCount} employee${clearedCount === 1 ? "" : "s"}.`
        : `Updated salary actuals for ${updatedCount + clearedCount} employee${updatedCount + clearedCount === 1 ? "" : "s"}.`,
  };
}

/**
 * Copies all 7 salary actual fields for all active employees in `sourceMonthKey` (YYYY-MM)
 * into `targetMonthKey` (YYYY-MM) atomically via Supabase + relational projection.
 */
export async function copySalaryMonthDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sourceMonthKey,
  targetMonthKey,
  clearTargetOnlyEmployees = false,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanSource = String(sourceMonthKey || "").trim();
  const cleanTarget = String(targetMonthKey || "").trim();
  if (!YM_KEY_RE.test(cleanSource) || !YM_KEY_RE.test(cleanTarget)) {
    const err = new Error("Valid source and target months (YYYY-MM) are required.");
    err.statusCode = 400;
    throw err;
  }
  if (cleanSource === cleanTarget) {
    const err = new Error("Source month and target month must be different.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, tki, { data: allEmployees, error: empFetchErr }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }),
    supabase
      .from("pulse_employees")
      .select(
        "id, client_id, sheet_row_num, employee_name, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes"
      )
      .eq("client_id", sbCtx.clientId)
      .limit(250),
  ]);
  if (empFetchErr) {
    throw new Error(`Failed loading client employees: ${empFetchErr.message}`);
  }

  const fyCalendar = computeDualFyCalendars(tki)?.pulseFyCalendar || computeFyCalendar(tki?.fy_start_date);
  const baseLookup = ymLookups.Salaries;

  const resolveStartColForYm = (ym) => {
    if (baseLookup.baseYmToCol.size > 0) return baseLookup.baseYmToCol.get(ym) ?? NaN;
    const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
    if (Number.isInteger(mInfo?.index)) return 11 + mInfo.index * 7;
    return NaN;
  };

  const sourceStartCol = resolveStartColForYm(cleanSource);
  const targetStartCol = resolveStartColForYm(cleanTarget);
  const isValidSalaryColStart = (col) =>
    Number.isInteger(col) && col >= 11 && (col - 11) % 7 === 0 && col + 6 <= 263;

  const sourceInWindow = isValidSalaryColStart(sourceStartCol);
  const targetInWindow = isValidSalaryColStart(targetStartCol);
  const sourceValid = sourceInWindow || Boolean(fyCalendar?.monthByYm?.get(cleanSource));
  const targetValid = targetInWindow || Boolean(fyCalendar?.monthByYm?.get(cleanTarget));

  if (!sourceValid || !targetValid) {
    const err = new Error("Source or target month is outside the supported salary window.");
    err.statusCode = 400;
    throw err;
  }

  let effectiveLookup = baseLookup;
  if (sourceInWindow) effectiveLookup = cloneSalariesLookupWithMonth_(effectiveLookup, sourceStartCol, cleanSource);
  if (targetInWindow) effectiveLookup = cloneSalariesLookupWithMonth_(effectiveLookup, targetStartCol, cleanTarget);

  const prepared = [];
  const allCandidateEdits = [];
  let copiedCount = 0;
  let clearedCount = 0;
  let skippedCount = 0;

  for (const emp of allEmployees || []) {
    if (!emp?.id) continue;
    const monthlyOverrides = resolveSemanticSalariesColMap_(
      emp,
      "monthly_ym_overrides",
      "monthly_overrides",
      effectiveLookup
    );
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(emp, {
      entityType: "employee",
      ymLookup: effectiveLookup,
    });
    const prevMonthlyYmOverrides =
      emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const existingFieldFormulas =
      emp?.field_formulas && typeof emp.field_formulas === "object" ? emp.field_formulas : {};
    const existingFieldNotes =
      emp?.field_notes && typeof emp.field_notes === "object" ? emp.field_notes : {};

    let hasSourceActual = false;
    const sourceValues = [];
    for (let i = 0; i < 7; i++) {
      const semSrcK = `${cleanSource}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
      const rawVal = sourceInWindow ? monthlyOverrides[String(sourceStartCol + i)] : prevMonthlyYmOverrides[semSrcK];
      const rawForm = sourceInWindow ? customFormulas[String(sourceStartCol + i)] : existingFieldFormulas[semSrcK];
      const hasVal = rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "";
      const hasFormula = Boolean(rawForm && String(rawForm).trim() !== "");
      if (hasVal || hasFormula) hasSourceActual = true;
      sourceValues.push(hasVal ? rawVal : "");
    }

    let hasTargetActual = false;
    for (let i = 0; i < 7; i++) {
      const semTgtK = `${cleanTarget}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
      const rawVal = targetInWindow ? monthlyOverrides[String(targetStartCol + i)] : prevMonthlyYmOverrides[semTgtK];
      const rawForm = targetInWindow ? customFormulas[String(targetStartCol + i)] : existingFieldFormulas[semTgtK];
      if (
        (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") ||
        (rawForm && String(rawForm).trim() !== "")
      ) {
        hasTargetActual = true;
        break;
      }
    }

    if (!hasSourceActual && !(clearTargetOnlyEmployees && hasTargetActual)) {
      skippedCount += 1;
      continue;
    }

    const effRowNum = Number(emp.sheet_row_num);
    const r0 = Number.isInteger(effRowNum) && effRowNum >= 4 ? effRowNum - 1 : 3;
    const targetValues = hasSourceActual
      ? sourceValues.map((val, idx) =>
          val === "" ? 0 : parseSalaryActualNumber_(val, SALARY_ACTUAL_FIELD_LABELS[idx] || "Amount")
        )
      : ["", "", "", "", "", "", ""];

    for (let i = 0; i < 7; i++) {
      const rawV = sanitizeFormulaInput(targetValues[i]);
      if (targetInWindow) {
        const tCol = targetStartCol + i;
        allCandidateEdits.push({
          rowNum: r0 + 1,
          colIdx0: tCol,
          colLetter: colIdxToLetter_(tCol),
          fieldName: `${emp.employee_name || `Salary row ${r0 + 1}`} (${cleanTarget})`,
          existingFormula: customFormulas[String(tCol)] || "",
          incomingVal: rawV,
          existingVal: monthlyOverrides[String(tCol)] ?? "",
        });
      } else {
        const semTgtK = `${cleanTarget}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
        allCandidateEdits.push({
          rowNum: r0 + 1,
          colIdx0: -1,
          colLetter: "",
          fieldName: `${emp.employee_name || `Salary row ${r0 + 1}`} (${cleanTarget})`,
          existingFormula: existingFieldFormulas[semTgtK] || "",
          incomingVal: rawV,
          existingVal: prevMonthlyYmOverrides[semTgtK] ?? "",
        });
      }
    }

    prepared.push({
      existing: emp,
      isClear: !hasSourceActual,
      targetValues,
      monthlyOverrides,
      customFormulas,
      cellNotes,
      existingFieldNotes,
      r0,
    });
  }

  if (prepared.length === 0) {
    const err = new Error("No employee salary actuals were found in the selected source month.");
    err.statusCode = 400;
    throw err;
  }

  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Salaries",
      edits: allCandidateEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const settledEmpIds = [];
  let bonusNotesCleared = false;
  for (const item of prepared) {
    const { existing, isClear, targetValues, monthlyOverrides, customFormulas, cellNotes, existingFieldNotes, r0 } = item;
    const outOfWindowSemUpdates = {};
    const outOfWindowSemDeletes = [];
    const outOfWindowFormulaDeletes = [];
    const outOfWindowNoteUpdates = {};
    const outOfWindowNoteDeletes = [];
    if (targetInWindow) {
      for (let i = 0; i < 7; i++) {
        const colIdx = targetStartCol + i;
        const rawV = sanitizeFormulaInput(targetValues[i]);
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, rawV, {
          preserveFormulaEscape: true,
        });
      }
      if (!isClear) {
        settledEmpIds.push(existing.id);
        if (cellNotes[String(targetStartCol)]) {
          const stripped = stripManagedAdjustmentNoteLines(stripManagedBonusNoteLines(cellNotes[String(targetStartCol)]));
          if (stripped !== String(cellNotes[String(targetStartCol)])) {
            bonusNotesCleared = true;
            if (stripped) cellNotes[String(targetStartCol)] = stripped;
            else delete cellNotes[String(targetStartCol)];
          }
        }
      }
    } else {
      for (let i = 0; i < 7; i++) {
        const semTgtK = `${cleanTarget}:${SALARIES_FORECAST_SUBCOL_KEYS[i]}`;
        const rawV = sanitizeFormulaInput(targetValues[i]);
        if (rawV === "") outOfWindowSemDeletes.push(semTgtK);
        else outOfWindowSemUpdates[semTgtK] = rawV;
        outOfWindowFormulaDeletes.push(semTgtK);
      }
      if (!isClear) {
        settledEmpIds.push(existing.id);
        if (existingFieldNotes[`${cleanTarget}:salary`]) {
          const stripped = stripManagedAdjustmentNoteLines(stripManagedBonusNoteLines(existingFieldNotes[`${cleanTarget}:salary`]));
          if (stripped !== String(existingFieldNotes[`${cleanTarget}:salary`])) {
            if (stripped) outOfWindowNoteUpdates[`${cleanTarget}:salary`] = stripped;
            else outOfWindowNoteDeletes.push(`${cleanTarget}:salary`);
          }
        }
      }
    }

    const existingFcMap = readForecastOverrideMonths_(existing.raw_scalars);
    let rawScalarsUpdate = null;
    if (Object.prototype.hasOwnProperty.call(existingFcMap, cleanTarget)) {
      const nextRawScalars =
        existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
      delete existingFcMap[cleanTarget];
      writeForecastOverrideMonths_(nextRawScalars, existingFcMap);
      rawScalarsUpdate = nextRawScalars;
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Salaries",
      colToYm: effectiveLookup.colToKey,
    });
    let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
      existing?.monthly_ym_overrides,
      convertSalariesColMapToSemanticMap(monthlyOverrides, effectiveLookup),
      effectiveLookup.baseYmToCol
    );
    for (const delK of outOfWindowSemDeletes) delete nextMonthlyYmOverrides[delK];
    nextMonthlyYmOverrides = { ...nextMonthlyYmOverrides, ...outOfWindowSemUpdates };
    const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
    for (const delK of outOfWindowFormulaDeletes) delete nextFieldFormulas[delK];
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    for (const delK of outOfWindowNoteDeletes) delete nextFieldNotes[delK];
    Object.assign(nextFieldNotes, outOfWindowNoteUpdates);

    const { error } = await supabase
      .from("pulse_employees")
      .update({
        monthly_overrides: monthlyOverrides,
        monthly_ym_overrides: nextMonthlyYmOverrides,
        ...(rawScalarsUpdate ? { raw_scalars: rawScalarsUpdate } : {}),
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nextFieldFormulas,
        field_notes: nextFieldNotes,
      })
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed copying salary actuals: ${error.message}`);

    if (isClear) clearedCount += 1;
    else copiedCount += 1;
  }

  if (cleanTarget && settledEmpIds.length > 0) {
    try {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      await markEmployeeBonusesSettledForMonth_({
        supabase,
        clientId: sbCtx.clientId,
        periodYm: cleanTarget,
        employeeIds: settledEmpIds,
      });
    } catch (bonusErr) {
      console.warn("Copy salary month -> bonus settle warning:", bonusErr?.message);
    }
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Salaries", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    deferComparisonRecompute: true,
    notesChangedTabs: bonusNotesCleared ? ["Salaries"] : [],
    ...(bonusNotesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  return {
    handled: true,
    success: true,
    sourceMonthKey: cleanSource,
    targetMonthKey: cleanTarget,
    copiedCount,
    clearedCount,
    skippedCount,
    message: `Copied salary data for ${copiedCount} employee${copiedCount === 1 ? "" : "s"}${
      clearedCount > 0 ? ` and cleared ${clearedCount}` : ""
    }.`,
  };
}

export async function saveDividendsDataDirect({
  clientSheetId = undefined,
  clientName = undefined,
  sheetRow = 118,
  dividendSlot = null,
  isDirectorA = null,
  outgoingItemUuid = null,
  deliveryPct = undefined,
  monthlyAmounts = undefined,
  updates = null,
  description = undefined,
  confirmFormulaOverride = false,
  isSysAdmin = false,
  returnGrid = undefined,
  thousandsSeparator = null,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanUuid = String(outgoingItemUuid || "").trim();
  if (cleanUuid && !UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid item identifier.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp, tkiDiv] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    cleanUuid
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", cleanUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    thousandsSeparator ? Promise.resolve(null) : loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effDivSep =
    thousandsSeparator ||
    tkiDiv?.thousands_separator ||
    (String(tkiDiv?.currency_symbol || "").trim() === "€" ? "." : null);
  if (directResp.error) throw new Error(`Failed loading dividend item ${cleanUuid}: ${directResp.error.message}`);
  if (cleanUuid && !directResp.data) {
    const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }
  if (cleanUuid && directResp.data?.section && directResp.data.section !== "dividend") {
    const err = new Error("This item moved sections in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const semanticRowFallback =
    dividendSlot === 2 || dividendSlot === "2" || isDirectorA === false
      ? 119
      : dividendSlot === 1 || dividendSlot === "1" || isDirectorA === true
        ? 118
        : sheetRow;
  const rowNum = parseInt(directResp.data?.sheet_row_num ?? semanticRowFallback, 10);
  if (rowNum !== 118 && rowNum !== 119) {
    throw new Error("Invalid dividends row: must be 118 or 119.");
  }
  const mergedMonthlyInputs = {
    ...(monthlyAmounts && typeof monthlyAmounts === "object" ? monthlyAmounts : {}),
  };
  if (Array.isArray(updates)) {
    for (const u of updates) {
      if (!u || typeof u !== "object") continue;
      const key = u.periodYm || u.monthKey || u.colOrYm || u.colLetter;
      if (key !== undefined && key !== null && key !== "") {
        mergedMonthlyInputs[String(key)] = u.value;
      }
    }
  }

  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading dividend row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = rowNum - 1;

  const divEdits = [];
  if (deliveryPct !== undefined && deliveryPct !== null) {
    divEdits.push({
      rowNum,
      colIdx0: 4,
      colLetter: "E",
      fieldName: "Dividends delivery %",
      existingFormula: customFormulas["4"] || "",
      incomingVal: sanitizeFormulaInput(deliveryPct),
      existingVal: rawScalars["4"] ?? existing?.delivery_pct ?? "",
    });
  }
  if (description !== undefined && description !== null) {
    divEdits.push({
      rowNum,
      colIdx0: 0,
      colLetter: "A",
      fieldName: "Dividends description",
      existingFormula: customFormulas["0"] || "",
      incomingVal: sanitizeFormulaInput(description),
      existingVal: rawScalars["0"] ?? existing?.name ?? "",
    });
  }
  const outOfWindowYmUpdates = {};
  if (Object.keys(mergedMonthlyInputs).length > 0) {
    for (const [colOrYm, val] of Object.entries(mergedMonthlyInputs)) {
      if (val === undefined) continue;
      const cleanKey = String(colOrYm || "").trim();
      const colIdx = resolveMonthlyColIdx_(cleanKey, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
        if (/^\d{4}-\d{2}$/.test(cleanKey)) {
          const sanitizedVal = sanitizeFormulaInput(val);
          const prevOutVal = existing?.monthly_ym_amounts?.[cleanKey];
          divEdits.push({
            rowNum,
            colIdx0: -1,
            colLetter: cleanKey,
            fieldName: `Dividends (${cleanKey})`,
            existingFormula: existing?.field_formulas?.[`ym:${cleanKey}`] || "",
            incomingVal: sanitizedVal,
            existingVal: prevOutVal ?? "",
          });
          outOfWindowYmUpdates[cleanKey] = sanitizedVal;
        }
        continue;
      }
      divEdits.push({
        rowNum,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `Dividends (${ymLookups.Outgoings.colToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[String(colIdx)] || "",
        incomingVal: sanitizeFormulaInput(val),
        existingVal: monthlyMap[String(colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: divEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  if (!existing?.id) {
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "0")) {
      rawScalars["0"] = rowNum === 118 ? "Dividends in lieu of salary" : "";
    }
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "1")) rawScalars["1"] = "No";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "2")) rawScalars["2"] = "Curr";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "3")) rawScalars["3"] = "Curr";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "4")) rawScalars["4"] = 0;
  }

  if (deliveryPct !== undefined && deliveryPct !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, sanitizeFormulaInput(deliveryPct));
  }
  if (description !== undefined && description !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(description));
  }
  if (Object.keys(mergedMonthlyInputs).length > 0) {
    for (const [colOrYm, val] of Object.entries(mergedMonthlyInputs)) {
      if (val === undefined) continue;
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, sanitizeFormulaInput(val, effDivSep), {
        thousandsSeparator: effDivSep,
      });
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });
  const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
  const mergedMonthlyYm = mergePreservedOutOfWindowYmMap_(
    existing?.monthly_ym_amounts,
    convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    ymLookups.Outgoings.ymToCol
  );
  for (const [ymKey, ymVal] of Object.entries(outOfWindowYmUpdates)) {
    const tempValMap = {};
    const tempFormulaMap = {};
    applyNormalizedCellWrite_(tempValMap, tempFormulaMap, ymKey, "Outgoings", r0, 6, ymVal, {
      thousandsSeparator: effDivSep,
    });
    if (Object.prototype.hasOwnProperty.call(tempValMap, ymKey) && tempValMap[ymKey] !== "") {
      mergedMonthlyYm[ymKey] = tempValMap[ymKey];
    } else {
      delete mergedMonthlyYm[ymKey];
    }
    if (tempFormulaMap[ymKey]) {
      nextFieldFormulas[`ym:${ymKey}`] = tempFormulaMap[ymKey];
    } else {
      delete nextFieldFormulas[`ym:${ymKey}`];
    }
  }
  split.fieldFormulas = nextFieldFormulas;
  const nextName = String(rawScalars["0"] ?? existing?.name ?? "").trim();
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "dividend",
    sort_order: existing?.sort_order ?? rowNum,
    sheet_row_num: rowNum,
    name: nextName,
    vat_applicable: existing?.vat_applicable || rawScalars["1"] || "No",
    invoice_timing: existing?.invoice_timing || rawScalars["2"] || "Curr",
    payment_timing: existing?.payment_timing || rawScalars["3"] || "Curr",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? existing?.delivery_pct ?? 0, 0),
    is_hidden: nextName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: mergedMonthlyYm,
    fy_totals: computeOutgoingFyTotals_(monthlyMap, existing?.fy_totals, rowNum),
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id).eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating dividend row: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting dividend row: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  if (rowNum === 118 && savedUuid) {
    try {
      const { syncSingleDirectorScheduleFromOutgoingsRow118_ } = await import("./directorDividendsService.js");
      await syncSingleDirectorScheduleFromOutgoingsRow118_({ supabase, sbCtx, outgoingRow118: payload });
    } catch (divErr) {
      console.warn("Dividend row 118 -> single schedule sync warning:", divErr?.message);
    }
  }

  const projRes = skipCommit
    ? null
    : await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
        skipPrimaryRelationalInputsSync: true,
        deferComparisonRecompute: true,
      });
  let outgoingsGrid = Array.isArray(projRes?.grids?.Outgoings)
    ? projRes.grids.Outgoings
    : Array.isArray(projRes?.grids?.Outgoings?.values)
      ? projRes.grids.Outgoings.values
      : Array.isArray(projRes?.grids?.Outgoings?.values_grid)
        ? projRes.grids.Outgoings.values_grid
        : null;
  let outgoingsNotes =
    projRes?.grids?.Outgoings?.notes || projRes?.grids?.Outgoings?.notes_grid || {};
  if (!outgoingsGrid && returnGrid !== false && !skipCommit) {
    const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
    const projOut = await projectRelationalTabForBridge(sbCtx, "Outgoings", { valuesOnly: true, includeNotes: true }).catch(() => null);
    if (Array.isArray(projOut?.values_grid)) {
      outgoingsGrid = projOut.values_grid;
      outgoingsNotes = projOut.notes_grid || {};
    }
  }
  const outgoingItemUuidsByRow = { [rowNum]: savedUuid };
  for (const item of projRes?.inputsBundle?.outgoingItems || []) {
    const rn = Number(item?.sheet_row_num);
    if ((rn === 118 || rn === 119) && item?.id) {
      outgoingItemUuidsByRow[rn] = item.id;
    }
  }
  return {
    handled: true,
    success: true,
    outgoingItemUuid: savedUuid,
    outgoingItemUuidsByRow,
    outgoingsGrid,
    outgoingsNotes,
    message: "Dividends updated successfully.",
  };
}

/**
 * Persists a month-level Profit share accrual release on Outgoings Row 238
 * (`section = 'system'`, `is_system_row = true`) in `pulse_outgoing_items`,
 * recomputes the full relational financial model, and syncs outbound Bridge.
 * @param {{ clientSheetId?: any, masterSheetId?: any, clientName?: any, monthKey?: any, amount?: number | string | null, clear?: boolean }} params
 */
export async function saveProfitShareReleaseDirect({
  clientSheetId,
  masterSheetId = null,
  clientName,
  monthKey,
  amount = 0,
  clear = false,
}) {
  const cleanYm = String(monthKey || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanYm)) {
    const err = new Error("Invalid monthKey: expected YYYY-MM format.");
    err.statusCode = 400;
    throw err;
  }

  let isClearing = Boolean(clear);
  let numVal = 0;
  if (!isClearing) {
    if (amount === "" || amount === null || amount === undefined) {
      isClearing = true;
    } else {
      const cleaned = typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount;
      const parsed = Number(cleaned);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000_000) {
        const err = new Error("Profit share accrual release must be a valid amount between £0 and £10,000,000.");
        err.statusCode = 400;
        throw err;
      }
      numVal = Math.round(parsed * 100) / 100;
      if (numVal < 0.005) {
        isClearing = true;
        numVal = 0;
      }
    }
  }

  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const [ymLookups, existingResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_outgoing_items")
      .select(
        "id, client_id, client_name, section, sort_order, sheet_row_num, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, is_hidden, is_system_row, monthly_amounts, monthly_ym_amounts, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes"
      )
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 238)
      .maybeSingle(),
  ]);
  if (existingResp.error) {
    throw new Error(`Failed loading profit share release row: ${existingResp.error.message}`);
  }

  const existing = existingResp.data || null;
  const rowNum = 238;
  const r0 = rowNum - 1;
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  rawScalars["0"] = "Profit share accrual release";
  rawScalars["1"] = "No";
  rawScalars["2"] = "Curr";
  rawScalars["3"] = "Curr";
  rawScalars["4"] = "";

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });

  const colIdx = ymLookups?.Outgoings?.ymToCol?.get(cleanYm);
  if (Number.isInteger(colIdx) && OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
    applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, isClearing ? "" : numVal);
  }

  const mergedMonthlyYm = mergePreservedOutOfWindowYmMap_(
    existing?.monthly_ym_amounts,
    convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    ymLookups.Outgoings.ymToCol
  );
  if (isClearing) {
    delete mergedMonthlyYm[cleanYm];
  } else {
    mergedMonthlyYm[cleanYm] = numVal;
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "system",
    sort_order: existing?.sort_order ?? rowNum,
    sheet_row_num: rowNum,
    name: "Profit share accrual release",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: true,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: mergedMonthlyYm,
    fy_totals: computeOutgoingFyTotals_(monthlyMap, existing?.fy_totals, rowNum),
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id).eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating profit share release row: ${error.message}`);
  } else if (!isClearing) {
    const { error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting profit share release row: ${error.message}`);
  }

  if (existing?.id || !isClearing) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }

  return {
    handled: true,
    success: true,
    monthKey: cleanYm,
    amount: isClearing ? 0 : numVal,
    cleared: isClearing,
    message: isClearing
      ? `Cleared profit share accrual release for ${cleanYm}.`
      : `Saved profit share accrual release (£${numVal.toFixed(2)}) for ${cleanYm}.`,
  };
}

/**
 * Persists or clears a per-month actual Employment Allowance override (`YYYY-MM`)
 * in `pulse_nb_to_find.salaries_rollups.eaActualsByYm`, recomputes the relational
 * model (Salaries -> Outgoings -> Performance/Cashflow), and syncs Bridge.
 * @param {{ clientSheetId?: any, masterSheetId?: any, clientName?: any, monthKey?: any, amount?: number | string | null, source?: string, clear?: boolean }} params
 */
export async function saveEmploymentAllowanceActualDirect({
  clientSheetId,
  masterSheetId = null,
  clientName,
  monthKey,
  amount = 0,
  source = "manual",
  clear = false,
}) {
  const cleanYm = String(monthKey || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanYm)) {
    const err = new Error("Invalid monthKey: expected YYYY-MM format.");
    err.statusCode = 400;
    throw err;
  }

  const isClearing = Boolean(clear);
  let numVal = 0;
  if (!isClearing) {
    if (amount === "" || amount === null || amount === undefined) {
      const err = new Error("Employment Allowance actual amount is required (use 0 for none claimed, or clear to revert to modelled).");
      err.statusCode = 400;
      throw err;
    }
    const cleaned = typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
      const err = new Error("Employment Allowance actual must be a valid amount between £0 and £100,000.");
      err.statusCode = 400;
      throw err;
    }
    numVal = Math.round(parsed * 100) / 100;
  }

  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const { data: nbRow, error: nbLoadErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, salaries_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbLoadErr) {
    throw new Error(`Failed loading Employment Allowance overrides: ${nbLoadErr.message}`);
  }

  const prevSalRollups =
    nbRow?.salaries_rollups && typeof nbRow.salaries_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRow.salaries_rollups))
      : { rowCount: 368, rows: {} };
  const prevEaActuals =
    prevSalRollups.eaActualsByYm && typeof prevSalRollups.eaActualsByYm === "object"
      ? prevSalRollups.eaActualsByYm
      : {};
  const nextEaActuals = {};
  for (const [k, v] of Object.entries(prevEaActuals)) {
    if (!PROTOTYPE_KEYS.has(k) && /^\d{4}-\d{2}$/.test(k)) {
      nextEaActuals[k] = v;
    }
  }

  const cleanSource = String(source || "manual").trim().slice(0, 60) || "manual";
  if (isClearing) {
    delete nextEaActuals[cleanYm];
  } else {
    nextEaActuals[cleanYm] = {
      amount: numVal,
      source: cleanSource,
      updatedAt: new Date().toISOString(),
    };
  }
  prevSalRollups.eaActualsByYm = nextEaActuals;

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ salaries_rollups: prevSalRollups, updated_at: new Date().toISOString() })
      .eq("client_id", sbCtx.clientId);
    if (updErr) {
      throw new Error(`Failed saving Employment Allowance actual: ${updErr.message}`);
    }
  } else {
    const { error: upsErr } = await supabase
      .from("pulse_nb_to_find")
      .upsert(
        {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          salaries_rollups: prevSalRollups,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "client_id" }
      );
    if (upsErr) {
      throw new Error(`Failed saving Employment Allowance actual: ${upsErr.message}`);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  return {
    handled: true,
    success: true,
    monthKey: cleanYm,
    amount: isClearing ? null : numVal,
    cleared: isClearing,
    source: cleanSource,
    message: isClearing
      ? `Reverted Employment Allowance for ${cleanYm} to modelled calculation.`
      : `Saved actual Employment Allowance (£${numVal.toFixed(2)}) for ${cleanYm}.`,
  };
}

/**
 * Persists or clears the opening Employment Allowance brought-forward balance
 * (for non-April FY1 starts) in `tenant_key_info.key_info_extra.employmentAllowanceOpeningBalance`
 * and recomputes the relational financial model.
 */
export async function saveEmploymentAllowanceOpeningBalanceDirect({
  clientSheetId,
  masterSheetId = null,
  clientName,
  amount = null,
  clear = false,
}) {
  let isClearing = Boolean(clear);
  let numVal = null;
  if (!isClearing) {
    if (amount === "" || amount === null || amount === undefined) {
      isClearing = true;
    } else {
      const cleaned = typeof amount === "string" ? amount.replace(/[£$€,\s]/g, "").trim() : amount;
      const parsed = Number(cleaned);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
        const err = new Error("Opening Employment Allowance balance must be a valid amount between £0 and £100,000.");
        err.statusCode = 400;
        throw err;
      }
      numVal = Math.round(parsed * 100) / 100;
    }
  }

  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const tki = (await loadTenantKeyInfo(sbCtx.clientId, { supabase })) || {};
  const existingExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const nextTki = {
    ...tki,
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    key_info_extra: {
      ...existingExtra,
      employmentAllowanceOpeningBalance: isClearing ? null : numVal,
    },
  };
  await upsertTenantKeyInfo(sbCtx, nextTki, { supabase });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  return {
    handled: true,
    success: true,
    amount: isClearing ? null : numVal,
    cleared: isClearing,
    message: isClearing
      ? "Cleared opening Employment Allowance balance."
      : `Saved opening Employment Allowance balance (£${numVal.toFixed(2)}).`,
  };
}

// ============================================================================
// OUTGOINGS / EXPENSES / CONTRACTORS / MAKING UP COS DIRECT WRITERS
// ============================================================================

export async function saveExpenseMetadataDirect({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  category,
  vat,
  deliveryPct,
  cashScheduleMode,
  cashScheduleConfig,
  effectiveVatRate,
  fyStartYm = "",
  _skipProjection = false,
  _allowNullSheetRow = false,
  _resetExistingData = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const parsedRowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  const hasUuid = Boolean(anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid));
  if (!_allowNullSheetRow && !hasUuid && (Number.isNaN(parsedRowNum) || parsedRowNum < 126 || parsedRowNum > 224)) {
    throw new Error("Invalid or system-managed expense entry.");
  }
  const rowNum = !Number.isNaN(parsedRowNum) ? parsedRowNum : null;
  if (rowNum !== null && (rowNum < 126 || rowNum > 224)) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const cleanCategory = sanitizeFormulaInput(category || "");
  if (isSystemManagedCommissionExpenseLabel(cleanCategory)) {
    throw new Error("Invalid or system-managed expense entry.");
  }
  const cleanVat = vat === "Yes" || vat === true ? "Yes" : "No";
  const pctNum = parseFloat(String(deliveryPct ?? "").replace(/%/g, "").trim());
  const cleanDelPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp, { schemaReady: fyVisSchemaReady }, { schemaReady: cashSchedSchemaReadyInitial }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    checkOutgoingFyVisibilitySchemaStatus(supabase),
    checkOutgoingsCashScheduleSchemaStatus(supabase),
  ]);
  let cashSchedSchemaReady = cashSchedSchemaReadyInitial;
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing && rowNum !== null) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if ((!existing && rowNum === null && !_allowNullSheetRow) || (existing && (existing.is_system_row === true || isSystemManagedCommissionOutgoingRow(existing)))) {
    throw new Error("Invalid or system-managed expense entry.");
  }
  const effectiveSheetRow = existing ? (existing.sheet_row_num != null ? Number(existing.sheet_row_num) : null) : rowNum;
  let overflowExpSortOrder = null;
  if (!existing && effectiveSheetRow === null) {
    const { data: maxOutSort } = await supabase
      .from("pulse_outgoing_items")
      .select("sort_order")
      .eq("client_id", sbCtx.clientId)
      .eq("section", "expense")
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    overflowExpSortOrder = Math.max(227, (Number(maxOutSort?.sort_order) || 226) + 1);
  }

  const rawScalars = !_resetExistingData && existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const cleanFyStartYm = String(fyStartYm || "").trim();
  const baseFyVis = _resetExistingData ? {} : extractOutgoingFyVisibility(existing);
  const nextFyVis =
    ISO_FY_YM_RE.test(cleanFyStartYm) && !PROTOTYPE_KEYS.has(cleanFyStartYm)
      ? applyFyVisibilityPatch(baseFyVis, [cleanFyStartYm], "pinned")
      : baseFyVis;
  if (Object.keys(nextFyVis).length > 0) {
    rawScalars._fyVisibility = nextFyVis;
  } else {
    delete rawScalars._fyVisibility;
  }
  const existingCashSched = _resetExistingData
    ? { cashScheduleMode: "follow_pnl", cashScheduleConfig: {}, effectiveVatRate: null }
    : extractOutgoingCashSchedule(existing);
  const nextCashSched = normalizeOutgoingCashSchedule({
    cashScheduleMode: cashScheduleMode !== undefined ? cashScheduleMode : existingCashSched.cashScheduleMode,
    cashScheduleConfig: cashScheduleConfig !== undefined ? cashScheduleConfig : existingCashSched.cashScheduleConfig,
    effectiveVatRate:
      cleanVat === "No"
        ? null
        : effectiveVatRate !== undefined
          ? effectiveVatRate
          : existingCashSched.effectiveVatRate,
  });
  const cashSchedCols = buildOutgoingCashScheduleDbColumns({ raw_scalars: rawScalars }, nextCashSched, cashSchedSchemaReady);
  const nextRawScalars = cashSchedCols.raw_scalars;
  const { customFormulas, cellNotes } = _resetExistingData
    ? { customFormulas: {}, cellNotes: {} }
    : hydrateEntityFormulasAndNotes_(existing || {}, {
        entityType: "outgoing_item",
        ymLookup: ymLookups.Outgoings,
      });
  const r0 = effectiveSheetRow !== null ? effectiveSheetRow - 1 : 125;

  applyNormalizedCellWrite_(nextRawScalars, customFormulas, "0", "Outgoings", r0, 0, cleanCategory);
  applyNormalizedCellWrite_(nextRawScalars, customFormulas, "1", "Outgoings", r0, 1, cleanVat);
  const resolvedInvTiming = _resetExistingData ? "Curr" : (existing?.invoice_timing || "Curr");
  const resolvedPayTiming = _resetExistingData ? "Curr" : (existing?.payment_timing || "Curr");
  if (_resetExistingData || !Object.prototype.hasOwnProperty.call(nextRawScalars, "2")) {
    nextRawScalars["2"] = resolvedInvTiming;
  }
  if (_resetExistingData || !Object.prototype.hasOwnProperty.call(nextRawScalars, "3")) {
    nextRawScalars["3"] = resolvedPayTiming;
  }
  applyNormalizedCellWrite_(nextRawScalars, customFormulas, "4", "Outgoings", r0, 4, cleanDelPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: _resetExistingData ? {} : existing?.field_formulas,
      field_notes: _resetExistingData ? {} : existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const baseMonthlyAmounts = _resetExistingData ? {} : (existing?.monthly_amounts || {});
  const baseMonthlyYmAmounts = _resetExistingData
    ? {}
    : (existing?.monthly_ym_amounts || convertColMapToYmMap(baseMonthlyAmounts, ymLookups.Outgoings.colToYm));

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "expense",
    sort_order: existing?.sort_order ?? effectiveSheetRow ?? overflowExpSortOrder ?? 227,
    sheet_row_num: effectiveSheetRow,
    name: String(nextRawScalars["0"] ?? cleanCategory).trim(),
    vat_applicable: cleanVat,
    invoice_timing: resolvedInvTiming,
    payment_timing: resolvedPayTiming,
    delivery_pct: parseDeliveryFraction_(nextRawScalars["4"] ?? cleanDelPct, 0),
    is_hidden: String(nextRawScalars["0"] ?? cleanCategory).trim().toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: baseMonthlyAmounts,
    monthly_ym_amounts: baseMonthlyYmAmounts,
    fy_totals: computeOutgoingFyTotals_(baseMonthlyAmounts, _resetExistingData ? {} : existing?.fy_totals, effectiveSheetRow),
    raw_scalars: nextRawScalars,
    ...(fyVisSchemaReady ? { fy_visibility: nextFyVis } : {}),
    ...(cashSchedSchemaReady
      ? {
          cash_schedule_mode: nextCashSched.cashScheduleMode,
          cash_schedule_config: nextCashSched.cashScheduleConfig,
          effective_vat_rate: nextCashSched.effectiveVatRate,
        }
      : {}),
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    let { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id).eq("client_id", sbCtx.clientId);
    if (error && cashSchedSchemaReady && isMissingOutgoingsCashScheduleSchemaError(error)) {
      invalidateOutgoingsCashScheduleSchemaStatusCache();
      cashSchedSchemaReady = false;
      const fallbackPayload = { ...payload };
      delete fallbackPayload.cash_schedule_mode;
      delete fallbackPayload.cash_schedule_config;
      delete fallbackPayload.effective_vat_rate;
      const retry = await supabase.from("pulse_outgoing_items").update(fallbackPayload).eq("id", existing.id).eq("client_id", sbCtx.clientId);
      error = retry.error;
    }
    if (error) throw new Error(`Failed updating expense row: ${error.message}`);
  } else {
    let insRes = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (insRes.error && cashSchedSchemaReady && isMissingOutgoingsCashScheduleSchemaError(insRes.error)) {
      invalidateOutgoingsCashScheduleSchemaStatusCache();
      cashSchedSchemaReady = false;
      const fallbackPayload = { ...payload };
      delete fallbackPayload.cash_schedule_mode;
      delete fallbackPayload.cash_schedule_config;
      delete fallbackPayload.effective_vat_rate;
      insRes = await supabase.from("pulse_outgoing_items").insert(fallbackPayload).select("id").single();
    }
    if (insRes.error) throw new Error(`Failed inserting expense row: ${insRes.error.message}`);
    savedUuid = insRes.data?.id || null;
  }

  if (!_skipProjection) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
    });
  }
  return {
    handled: true,
    success: true,
    sheetRow: rowNum,
    outgoingItemUuid: savedUuid,
    cleanCategory,
    cleanVat,
    cleanDelPct,
    fyVisibility: nextFyVis,
    ...nextCashSched,
  };
}

export { buildOutgoingsHeaderRowFromLookups_ };

export {
  checkOutgoingsCellDirect,
  createOutgoingExpenseCategoryDirect,
  createOutgoingsVendorDirect,
  formatOutgoingsNoteBlocksLocal_,
  getOutgoingsCellDirect,
  parseOutgoingsNotePartsLocal_,
  provisionPlCategoryInOutgoingsDirect,
  recomputeMakingUpCosNotesForCols_,
  saveExpenseAmountDirect,
  saveExpenseBatchDirect,
  setMakingUpCosTargetDirect,
  setMakingUpCosZeroDirect,
  syncOutgoingsContractorEntriesForCells_,
  toggleExpenseDeliveryDirect,
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
  updateOutgoingsVendorDirect,
  updatePartPaidDateDirect,
  verifyExpenseInPulseDirect,
  verifyInvoiceSlotDirect,
  writeOutgoingsExpenseDirect,
} from "./relationalWorkspaceOutgoingsService.js";
