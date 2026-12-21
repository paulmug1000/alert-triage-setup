/**
 * ============================================================================
 * PMA BUDGET SERVICE (services/budgetPmaService.js)
 * ============================================================================
 * High-performance batched operations for the PMA Budget screen:
 *   - Batched cell & note saves with deferred Master comparison recomputes
 *   - Add Budget expense category
 *   - Save & recompute salary increase rules (company-wide & individual)
 *   - Preview & apply "Pull latest employee information" (excluding Dividends)
 *   - Preview "Pull current expenses" for the active FY
 *   - Preview "Pull previous FY actuals & monthly averages" (Year 0 / prior FY)
 *   - Apply pulled expenses in one batch
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  buildRelationalSheetRowData,
} from "./relationalInputsService.js";
import {
  applyNormalizedCellWrite_,
  colIdxToLetter_,
  formatExcelSerialOrDateText_,
  hydrateEntityFormulasAndNotes_,
  loadClientYmLookups_,
  mergePreservedOutOfWindowYmMap_,
  parseDeliveryFraction_,
  parseNumericOrDefault_,
  resolveSemanticMonthlyColMap_,
  syncLiveSalaryIncreaseRulesToEmployees_,
} from "./relationalWorkspaceService.js";
import { applyPlannedBonusesToLive } from "./employeeBonusesService.js";
import {
  buildBudgetItemMetaByRow_,
  buildBudgetItemMetaByFyAndRow_,
} from "./relationalViewsService.js";
import {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  splitEntityFormulasAndNotes,
} from "./phase8BridgeLayoutService.js";
import {
  detectNonJobExternalFormulaConflicts_,
  formulaRefsExternalOrCustomTab_,
  recordNonJobFormulaOverrides_,
} from "./formulaOverrideHelper.js";
import { recordAuthorizedBridgeRowReorder } from "./clientSheetBridgeService.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import { checkCommissionsSchemaStatus } from "./commissionsSchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { isMissingEmployeeBonusesSchemaError } from "./employeeBonusesSchemaStatus.js";
import {
  assertBudgetFyEditableFromRollups,
  ensurePerFyBudgetEnabledForClient,
  mapSalaryIncreaseRulesToEmployees,
  syncBudgetFySalariesFromLive,
} from "./budgetSalarySyncService.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import { matchBonusNameToEmployees } from "../utils/salaryBonusImport.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { fetchExpensesData, parseBudgetMonthHeader } from "./expensesService.js";
import { computeRechargedExpensesByMonth } from "./calcEngine/jobVectors.js";
import { normalizeAccountingInvoiceDbRow } from "./sharedHelpers.js";
import { evaluatePmaExpenseFyRelevance, isSystemManagedCommissionExpenseLabel } from "../utils/outgoingFyVisibilityHelpers.js";
import {
  isBudgetCellEditable,
  parseCell,
  normalizeBudgetSalaryDatesInMatrix_,
} from "./viewsService.js";
import { sanitizeFormulaInput, stripSheetTextEscape, toSheetDateFormat } from "../utils/helpers.js";
import {
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  computeBudgetCommissionSuggestionsByFy,
  computeEmployerMonthlyCost,
  extractPayrollTaxTable,
  filterSalaryIncreaseRulesForFy,
  formatBudgetDateDMmmYy,
  formatCleanFyLabel,
  getBudgetColFyIdx,
  getBudgetFyMetaCols,
  isBudgetPerFyEnabled,
  isBudgetSalaryParityFy,
  isBudgetSalaryTemplateFormula,
  isExternalCommissionExpenseCategoryName,
  isPerFyBudgetSection,
  isSystemBudgetCommissionExpenseItem,
  mapBudgetColToCanonicalScalar,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCategoryName,
  normalizeBudgetCommissionsByFy,
  normalizeBudgetLocksByFy,
  normalizeBudgetPlannedBonuses,
  normalizeBudgetSalarySyncByFy,
  buildPublicBudgetLocksByFy,
  parseBudgetDateToSerial,
  parsePensionOptInFlag,
  resolveBudgetSalaryFields,
  resolveEffectiveSalaryForMonth,
  resolveMakingUpCosPctForFy,
  shiftBudgetDateByYears,
} from "../utils/budgetCalcHelper.js";
import {
  normalizeBudgetNonOperatingByFy,
  normalizeCorpTaxConfig,
} from "../utils/corpTaxCalcHelper.js";
import {
  ISO_YM_RE,
  PROTOTYPE_KEYS as TARGET_PROTOTYPE_KEYS,
  computeDerivedNbA12Flag,
  normalizeTargetsConfig,
  parseFiniteTargetNumber,
  resolveEffectiveMonthlyTargets,
} from "../utils/clientTargetsHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/budgetPmaService.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MONTHLY_36_COLS = [];
for (const b of [
  { start: 6, count: 12 },
  { start: 21, count: 12 },
  { start: 36, count: 12 },
]) {
  for (let i = 0; i < b.count; i++) MONTHLY_36_COLS.push(b.start + i);
}

const BUDGET_SECTION_BY_ROW = (() => {
  const m = new Map();
  for (let r = 5; r <= 9; r++) m.set(r, "revenue");
  for (let r = 21; r <= 25; r++) m.set(r, "revenue");
  for (let r = 13; r <= 17; r++) m.set(r, "direct_cost");
  for (let r = 58; r <= 112; r++) m.set(r, "salary");
  for (let r = 118; r <= 120; r++) m.set(r, "dividend");
  for (let r = 126; r <= 141; r++) m.set(r, "contractor");
  m.set(142, "making_up_cos");
  m.set(143, "contractor");
  for (let r = 149; r <= 251; r++) m.set(r, "expense");
  return m;
})();

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

async function fetchAllClientTableRows_(supabase, table, clientId, selectCols, applyFilterFn = null) {
  const pageSize = 1000;
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    if (typeof applyFilterFn === "function") {
      q = applyFilterFn(q);
    }
    const { data, error } = await q.range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed loading ${table}: ${error.message}`);
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return rows;
}

function resolveRechargedSectionMeta_(tki, fallback = {}) {
  const useGpNo =
    tki && tki.use_gross_profit_method !== undefined && tki.use_gross_profit_method !== null
      ? String(tki.use_gross_profit_method).trim().toLowerCase() === "no"
      : fallback.useGpMethod === false;
  const rawDel = tki?.recharged_expenses_delivery_pct;
  const hasTkiDel =
    rawDel !== undefined && rawDel !== null && String(rawDel).trim() !== "";
  const rechargedDeliveryPct = hasTkiDel
    ? Number(rawDel) === 0
      ? 0
      : 100
    : fallback.rechargedDeliveryPct === 0
      ? 0
      : 100;
  const section = useGpNo
    ? "all"
    : rechargedDeliveryPct > 0
      ? "delivery"
      : "non-delivery";
  return {
    useGpMethod: !useGpNo,
    rechargedDeliveryPct,
    section,
  };
}

const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);

function headerValToIsoYm_(val) {
  if (val === null || val === undefined || val === "") return null;
  const s = String(val).trim();
  if (!s) return null;
  const parsed = parseBudgetMonthHeader(s);
  if (parsed?.isoMonth) return parsed.isoMonth;
  const serial = parseBudgetDateToSerial(val);
  if (serial === null) return null;
  const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * 86400000);
  if (Number.isNaN(dt.getTime())) return null;
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function isNonExpensePlSection_(sectionName, accountName) {
  const sec = String(sectionName || "").trim();
  const acc = String(accountName || "").trim();
  return (
    /^(trading\s+)?income$|^turnover$|^revenue$|^sales$|^other\s+income$|^gross\s+profit|^operating\s+profit|^net\s+profit|^profit\s+(before|after)/i.test(
      sec
    ) || /^(gross\s+profit|operating\s+profit|net\s+profit|total\s+)/i.test(acc)
  );
}

function cleanSheetRef(raw) {
  if (!raw) return "";
  const u = unwrapSheetId(String(raw).trim());
  return extractSheetIdFromUrl(u) || u;
}

async function resolveBudgetContext({ clientName = "", clientSheetId = "", masterSheetId = "" }) {
  const cleanClient = cleanSheetRef(clientSheetId);
  const cleanMaster = cleanSheetRef(masterSheetId);
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanClient || cleanMaster,
    clientName: clientName || "",
  });
  if (!sbCtx?.clientId) {
    throw new Error("Client relational workspace could not be resolved.");
  }
  return {
    sbCtx,
    cleanClientId: cleanSheetRef(sbCtx.clientSheetId || cleanClient) || `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`,
    cleanMasterId: cleanSheetRef(sbCtx.masterSheetId || cleanMaster),
  };
}

function invalidateLocalBudgetViewCaches(cleanClientId, cleanMasterId) {
  for (const id of [cleanClientId, cleanMasterId].filter(Boolean)) {
    memoryCache.del(`pulse:view_data:${id}:*`);
    memoryCache.del(`pulse:view_data:${id}:budget`);
    memoryCache.del(`pma_expenses_budget_${id}`);
    memoryCache.del(`pma_nbtofind_${id}`);
    if (redisClient?.isOpen) {
      redisClient.del(`pulse:view_data:${id}:budget`).catch(() => {});
      redisClient.del(`pma_expenses_budget_${id}`).catch(() => {});
      redisClient.del(`pma_nbtofind_${id}`).catch(() => {});
    }
  }
  invalidatePmaClientCache(cleanClientId || "", cleanMasterId || null, ["budget", "views", "nbtofind", "dashboard", "expenses", "cash"]).catch(() => {});
}

function extractDashR88ByYmFromStmtRow_(stmtRow, fyMonthYms = [], fyStartYms = []) {
  const byYm = {};
  if (!stmtRow || typeof stmtRow !== "object") return byYm;
  const byIdx = stmtRow.fy_months_by_index && typeof stmtRow.fy_months_by_index === "object"
    ? stmtRow.fy_months_by_index
    : null;
  if (byIdx && fyStartYms.length > 0) {
    // Map window bands (fy1_months, fy2_months, fy3_months) directly onto fyMonthYms[0..35]
    const bands = [stmtRow.fy1_months, stmtRow.fy2_months, stmtRow.fy3_months];
    for (let f = 0; f < 3; f++) {
      const arr = Array.isArray(bands[f]) ? bands[f] : [];
      for (let m = 0; m < 12; m++) {
        const ym = fyMonthYms[f * 12 + m];
        const num = parseFiniteTargetNumber(arr[m]);
        if (ym && ISO_YM_RE.test(ym) && num !== null) {
          byYm[ym] = num;
        }
      }
    }
  } else {
    const bands = [stmtRow.fy1_months, stmtRow.fy2_months, stmtRow.fy3_months];
    for (let f = 0; f < 3; f++) {
      const arr = Array.isArray(bands[f]) ? bands[f] : [];
      for (let m = 0; m < 12; m++) {
        const ym = fyMonthYms[f * 12 + m];
        const num = parseFiniteTargetNumber(arr[m]);
        if (ym && ISO_YM_RE.test(ym) && num !== null) {
          byYm[ym] = num;
        }
      }
    }
  }
  return byYm;
}

function extractBudgetR26VectorFromMatrix_(matrix = [], isIncomeMode = false) {
  const out = [];
  const rowCols = [
    ...Array.from({ length: 12 }, (_, i) => 6 + i),
    ...Array.from({ length: 12 }, (_, i) => 21 + i),
    ...Array.from({ length: 12 }, (_, i) => 36 + i),
  ];
  const cellNum = (r0, c0) => parseFiniteTargetNumber(matrix?.[r0]?.[c0]?.v) ?? 0;
  for (const c0 of rowCols) {
    if (isIncomeMode) {
      const r21 = cellNum(4, c0) - cellNum(12, c0);
      const r22 = cellNum(5, c0) - cellNum(13, c0);
      const r23 = cellNum(6, c0) - cellNum(14, c0);
      const r24 = cellNum(23, c0);
      const r25 = cellNum(24, c0);
      out.push(r21 + r22 + r23 + r24 + r25);
    } else {
      const r5 = cellNum(4, c0);
      const r6 = cellNum(5, c0);
      const r7 = cellNum(6, c0);
      const r8 = cellNum(7, c0);
      const r9 = cellNum(8, c0);
      out.push(r5 + r6 + r7 + r8 + r9);
    }
  }
  return out;
}

export function buildClientTargetsViewPayload({
  nbRecord = null,
  existingDashR88Row = null,
  fyConfigs = [],
  matrix = [],
  isIncomeMode = false,
} = {}) {
  const fyMonthYms = [];
  const fyStartYms = [];
  const row0 = Array.isArray(matrix?.[0]) ? matrix[0] : [];
  const fyStartCols = [6, 21, 36];
  for (let f = 0; f < 3; f++) {
    const cfg = fyConfigs?.[f];
    const mCols = Array.isArray(cfg?.months) && cfg.months.length === 12
      ? cfg.months
      : Array.from({ length: 12 }, (_, i) => {
          const cIdx = fyStartCols[f] + i;
          const lbl = row0[cIdx]?.v || "";
          return { colIdx: cIdx, parsed: parseBudgetMonthHeader(lbl) };
        });
    let fyStart = "";
    for (let m = 0; m < 12; m++) {
      const mObj = mCols[m];
      let ym = String(mObj?.parsed?.isoMonth || mObj?.isoMonth || "").trim();
      if (!ISO_YM_RE.test(ym)) {
        ym = headerValToIsoYm_(row0[fyStartCols[f] + m]?.v) || "";
      }
      if (m === 0 && ISO_YM_RE.test(ym)) fyStart = ym;
      fyMonthYms.push(ym);
    }
    fyStartYms.push(fyStart);
  }

  const targetsConfig = normalizeTargetsConfig(nbRecord?.budget_rollups?.targetsConfig);
  const dashByYm = extractDashR88ByYmFromStmtRow_(existingDashR88Row, fyMonthYms, fyStartYms);
  const existingDashR88 = fyMonthYms.map((ym) => (ym && Object.prototype.hasOwnProperty.call(dashByYm, ym) ? dashByYm[ym] : 0));

  // Prefer authoritative budget_rollups R26 when present, fallback to matrix rows
  const budR26Row = nbRecord?.budget_rollups?.rows?.["25"];
  const matrixR26 = extractBudgetR26VectorFromMatrix_(matrix, isIncomeMode);
  const cols36 = [
    ...Array.from({ length: 12 }, (_, i) => 6 + i),
    ...Array.from({ length: 12 }, (_, i) => 21 + i),
    ...Array.from({ length: 12 }, (_, i) => 36 + i),
  ];
  const budgetR26 = cols36.map((c0, idx) => {
    const rVal = parseFiniteTargetNumber(budR26Row?.[String(c0)]);
    return rVal !== null ? rVal : (matrixR26[idx] ?? 0);
  });

  const resolved = resolveEffectiveMonthlyTargets({
    fyMonths: fyMonthYms,
    targetsConfig,
    budgetR26,
    existingDashR88,
    legacyNbTargetsByYm: nbRecord?.ym_total_income_targets || null,
    legacyNbUseBudget: false,
    scope: "ui",
  });

  return {
    defaultUseBudget: targetsConfig.defaultUseBudget === true,
    fyStartYms,
    fyMonthYms,
    useBudgetByFy: resolved.useBudgetByFy,
    customTargetsByYm: resolved.customTargetsByYm,
    effectiveTargetsByYm: resolved.effectiveByYm,
    nbUseTargets: String(nbRecord?.use_targets || "").trim().toLowerCase() === "yes" ? "Yes" : "No",
  };
}

export async function loadClientBudgetCommissionSuggestions(
  supabase,
  clientId,
  {
    fyStartYms = [],
    fyConfigs = [],
    outgoingItems = [],
    payrollTaxTables = null,
    dashRows = null,
    year0Rows = null,
  } = {}
) {
  const cleanStartYms = Array.isArray(fyStartYms) ? fyStartYms : [];
  const cleanLabels = [0, 1, 2].map((i) =>
    formatCleanFyLabel(fyConfigs?.[i]?.label, `FY${i + 1}`)
  );
  const firstLbl = cleanLabels[0] || "";
  const prevMatch = String(firstLbl).match(/(\d{2})$/);
  const year0Label = prevMatch
    ? `FY${String((parseInt(prevMatch[1], 10) + 99) % 100).padStart(2, "0")}`
    : "Previous FY";

  let resolvedDashRows = Array.isArray(dashRows) ? dashRows : null;
  let resolvedYear0Rows = Array.isArray(year0Rows) ? year0Rows : null;
  let confirmedAgreements = [];
  let confirmedInstalments = [];

  if (supabase && clientId) {
    const commSchema = await checkCommissionsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
    const tasks = [
      resolvedDashRows
        ? Promise.resolve({ data: resolvedDashRows })
        : supabase
            .from("pulse_financial_statements")
            .select("row_index, fy1_months, fy2_months, fy3_months, fy_months_by_index, raw_row")
            .eq("client_id", clientId)
            .eq("statement_type", "dashboard")
            .in("row_index", [1, 2, 9])
            .then((r) => r, () => ({ data: [] })),
      resolvedYear0Rows
        ? Promise.resolve({ data: resolvedYear0Rows })
        : supabase
            .from("pulse_year0_lines")
            .select("row_index, fy0_months, raw_row")
            .eq("client_id", clientId)
            .in("row_index", [1, 9])
            .then((r) => r, () => ({ data: [] })),
      commSchema?.schemaReady
        ? fetchAllPagedRows(() =>
            supabase
              .from("pulse_job_commissions")
              .select("id, job_id, retainer_series_id, tab_type, payee_type, calc_basis, rate_pct, fixed_amount")
              .eq("client_id", clientId)
              .eq("tab_type", "confirmed")
          ).then((r) => r?.data || [], () => [])
        : Promise.resolve([]),
      commSchema?.schemaReady
        ? fetchAllPagedRows(() =>
            supabase
              .from("pulse_job_commission_instalments")
              .select("id, commission_id, job_id, status, scheduled_ym, effective_amount, unweighted_amount")
              .eq("client_id", clientId)
              .neq("status", "cancelled")
          ).then((r) => r?.data || [], () => [])
        : Promise.resolve([]),
    ];
    const [dRes, y0Res, agrData, instData] = await Promise.all(tasks);
    resolvedDashRows = Array.isArray(dRes?.data) ? dRes.data : [];
    resolvedYear0Rows = Array.isArray(y0Res?.data) ? y0Res.data : [];
    confirmedAgreements = Array.isArray(agrData) ? agrData : [];
    confirmedInstalments = Array.isArray(instData) ? instData : [];
  }

  const dashByIdx = new Map((resolvedDashRows || []).map((r) => [Number(r?.row_index), r]));
  const y0ByIdx = new Map((resolvedYear0Rows || []).map((r) => [Number(r?.row_index), r]));
  const dashRow2 = dashByIdx.get(2);
  const dashRow9 = dashByIdx.get(9);
  const y0Row9 = y0ByIdx.get(9);

  return computeBudgetCommissionSuggestionsByFy({
    fyStartYms: cleanStartYms,
    fyLabels: cleanLabels,
    year0Label,
    year0RevenueMonths: Array.isArray(y0Row9?.fy0_months) ? y0Row9.fy0_months : [],
    dashRevenueByFy: [
      Array.isArray(dashRow9?.fy1_months) ? dashRow9.fy1_months : [],
      Array.isArray(dashRow9?.fy2_months) ? dashRow9.fy2_months : [],
      Array.isArray(dashRow9?.fy3_months) ? dashRow9.fy3_months : [],
    ],
    dashStatusByFy: [
      Array.isArray(dashRow2?.fy1_months) ? dashRow2.fy1_months : [],
      Array.isArray(dashRow2?.fy2_months) ? dashRow2.fy2_months : [],
      Array.isArray(dashRow2?.fy3_months) ? dashRow2.fy3_months : [],
    ],
    confirmedAgreements,
    confirmedInstalments,
    outgoingItems: Array.isArray(outgoingItems) ? outgoingItems : [],
    payrollTaxTables,
  });
}

async function rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId) {
  invalidateLocalBudgetViewCaches(cleanClientId, cleanMasterId);
  const sb = getSupabaseAdmin();
  const [relBundle, dash88Res, tki] = await Promise.all([
    preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true }),
    sb && sbCtx?.clientId
      ? sb
          .from("pulse_financial_statements")
          .select("fy1_months, fy2_months, fy3_months, fy_months_by_index, raw_row")
          .eq("client_id", sbCtx.clientId)
          .eq("statement_type", "dashboard")
          .eq("row_index", 88)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    sbCtx?.clientId ? loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : Promise.resolve(null),
  ]);
  const budState = reconstructRelationalTabFromBundle(relBundle, "Budget");
  const rowData = buildRelationalSheetRowData(budState, "Budget", {
    startRow0: 0,
    endRow0: 252,
    startCol0: 0,
    endCol0: 76,
    notesOnly: false,
  });
  const updatedMatrix = normalizeBudgetSalaryDatesInMatrix_(
    rowData.map((r) => (r.values || []).map(parseCell))
  );
  const salaryIncreaseRules = Array.isArray(relBundle?.rollups?._budgetRollups?.salaryIncreaseRules)
    ? relBundle.rollups._budgetRollups.salaryIncreaseRules
    : [];
  const perFyListsEnabled = isBudgetPerFyEnabled(
    relBundle?.budgetItems || [],
    relBundle?.rollups?._budgetRollups || null
  );
  const ymLookups = buildClientHeaderYmLookups({
    rollups: relBundle?.rollups || {},
    inputsBundle: relBundle,
  });
  const fyStartYms = [6, 21, 36].map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const payrollTaxTables =
    tki?.payroll_tax_tables && typeof tki.payroll_tax_tables === "object" ? tki.payroll_tax_tables : {};
  const commissionSuggestionsByFy = await loadClientBudgetCommissionSuggestions(sb, sbCtx?.clientId, {
    fyStartYms,
    outgoingItems: relBundle?.outgoingItems || [],
    payrollTaxTables,
  });
  const budgetItemMetaByRow = buildBudgetItemMetaByRow_(
    relBundle?.budgetItems || [],
    ymLookups?.Budget || null
  );
  const budgetItemMetaByFyAndRow = buildBudgetItemMetaByFyAndRow_(
    relBundle?.budgetItems || [],
    ymLookups?.Budget || null,
    { perFyEnabled: perFyListsEnabled }
  );
  const isIncomeMode = String(tki?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const rawDirectCostsMode = String(tki?.direct_costs_mode || "Contractors").trim();
  const directCostsMode = isIncomeMode
    ? "Pass-through"
    : rawDirectCostsMode === "Pass-through"
      ? "Pass-through"
      : "Contractors";
  const useGpMethod = String(tki?.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no";
  const profitSharePct = Number(tki?.profit_share_pct) || 0;
  const profitShareAccrual = String(tki?.profit_share_accrual || "None").trim() || "None";
  const profitShareNone = profitShareAccrual.toLowerCase() === "none";
  const showStaffCostsRatio = String(tki?.portal_feature_flags?.showStaffCostsRatio ?? "Yes").trim().toLowerCase() !== "no";
  const showBudgetInPortal = String(tki?.portal_feature_flags?.showBudget ?? "Yes").trim().toLowerCase() !== "no";
  const commissionsEnabled = String(tki?.portal_feature_flags?.commissionsEnabled ?? "Yes").trim().toLowerCase() !== "no";
  const assumedDirectCostsByFy = normalizeAssumedDirectCostsByFy(
    relBundle?.rollups?._budgetRollups?.assumedDirectCostsByFy
  );
  const commissionsAssumptionsByFy = normalizeBudgetCommissionsByFy(
    relBundle?.rollups?._budgetRollups?.commissionsAssumptionsByFy
  );
  const plannedBonuses = normalizeBudgetPlannedBonuses(
    relBundle?.rollups?._budgetRollups?.plannedBonuses
  );
  const nonOperatingByFy = normalizeBudgetNonOperatingByFy(
    relBundle?.rollups?._budgetRollups?.nonOperatingByFy
  );
  const budgetLocksByFy = buildPublicBudgetLocksByFy(
    relBundle?.rollups?._budgetRollups?.budgetLocksByFy,
    { includeFrozenConfig: true, includeStaffIdentity: true }
  );
  const salarySyncByFy = normalizeBudgetSalarySyncByFy(
    relBundle?.rollups?._budgetRollups?.salarySyncByFy
  );
  const corpTaxConfig = normalizeCorpTaxConfig(tki?.key_info_extra?.corpTaxConfig);
  const employmentAllowanceConfig = {
    eligible: String(tki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes",
    amount: Number(tki?.employment_allowance_amount) || 0,
    openingBalance:
      tki?.key_info_extra?.employmentAllowanceOpeningBalance ??
      tki?.employment_allowance_opening_balance ??
      null,
  };
  const salaryParityMinFyStartYm =
    relBundle?.rollups?._budgetRollups?.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM;
  const salaryParityByFy =
    relBundle?.rollups?._budgetRollups?.salaryParityByFy &&
    typeof relBundle.rollups._budgetRollups.salaryParityByFy === "object"
      ? relBundle.rollups._budgetRollups.salaryParityByFy
      : null;
  const budgetAdjustments = Array.isArray(relBundle?.employeeAdjustments)
    ? relBundle.employeeAdjustments.filter((a) => String(a?.scope || "").toLowerCase() === "budget")
    : [];
  let temporaryAdjustmentsSchemaReady = budgetAdjustments.length > 0;
  if (!temporaryAdjustmentsSchemaReady && sbCtx?.clientId) {
    const st = await checkEmployeeAdjustmentsSchemaStatus(getSupabaseAdmin()).catch(() => ({ schemaReady: false }));
    temporaryAdjustmentsSchemaReady = Boolean(st?.schemaReady);
  }
  const tkiExtra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const serRaw = String(tkiExtra.smallEmployersReliefEligible ?? tki?.small_employers_relief_eligible ?? "No")
    .trim()
    .toLowerCase();
  const statutoryRecoveryConfig = {
    smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
    defaultMaternityPolicy: normalizeMaternityPolicy(tkiExtra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
  };
  const clientTargets = buildClientTargetsViewPayload({
    nbRecord: relBundle?.nbRecord || null,
    existingDashR88Row: dash88Res?.data || null,
    matrix: updatedMatrix,
    isIncomeMode,
  });
  const mapUnpinnedItem_ = (r) => ({
    id: r.id || null,
    section: r.section || "",
    sortOrder: r.sort_order ?? null,
    fyStartYm: r.fy_start_ym || null,
    name: r.name || "",
    deliveryPct: r.delivery_pct ?? 0,
    equivSalary: r.equiv_salary ?? 0,
    fteSalary: r.fte_salary ?? null,
    fte: r.fte ?? null,
    startDate: r.start_date || "",
    endDate: r.end_date || "",
    monthlyYmValues: r.monthly_ym_values && typeof r.monthly_ym_values === "object" ? r.monthly_ym_values : {},
  });
  const unpinnedBudgetItems = {
    salaries: [],
    dividends: [],
    contractors: [],
    expenses: [],
    revenue: [],
    directCosts: [],
    income: [],
  };
  for (const r of relBundle?.budgetItems || []) {
    if (!r || (r.sheet_row_num !== null && r.sheet_row_num !== undefined && r.sheet_row_num !== "")) continue;
    const sec = String(r.section || "").trim().toLowerCase();
    const mapped = mapUnpinnedItem_(r);
    if (sec === "salary" || sec === "salaries") unpinnedBudgetItems.salaries.push(mapped);
    else if (sec === "dividend" || sec === "dividends") unpinnedBudgetItems.dividends.push(mapped);
    else if (sec === "contractor" || sec === "contractors") unpinnedBudgetItems.contractors.push(mapped);
    else if (sec === "expense" || sec === "expenses") unpinnedBudgetItems.expenses.push(mapped);
    else if (sec.startsWith("revenue")) unpinnedBudgetItems.revenue.push(mapped);
    else if (sec.startsWith("direct_cost")) unpinnedBudgetItems.directCosts.push(mapped);
    else if (sec === "income" || sec === "manual_income") unpinnedBudgetItems.income.push(mapped);
  }
  const typedBudget = {
    horizonFyCount: Math.max(3, Number(tki?.fyCalendar?.fyCount) || 3),
    fyStartYms,
    unpinnedItems: unpinnedBudgetItems,
  };
  return {
    updatedMatrix,
    typedBudget,
    perFyListsEnabled,
    fyStartYms,
    salaryIncreaseRules,
    temporaryAdjustments: budgetAdjustments,
    temporaryAdjustmentsSchemaReady,
    statutoryRecoveryConfig,
    payrollTaxTables,
    employmentAllowanceConfig,
    salaryParityMinFyStartYm,
    salaryParityByFy,
    isIncomeMode,
    directCostsMode,
    useGpMethod,
    profitSharePct,
    profitShareNone,
    profitShareAccrual,
    showStaffCostsRatio,
    showBudgetInPortal,
    commissionsEnabled,
    assumedDirectCostsByFy,
    commissionsAssumptionsByFy,
    commissionSuggestionsByFy,
    plannedBonuses,
    nonOperatingByFy,
    budgetLocksByFy,
    salarySyncByFy,
    corpTaxConfig,
    budgetItemMetaByRow,
    budgetItemMetaByFyAndRow,
    clientTargets,
  };
}

function addMonthsToIsoYm_(ym, deltaMonths = 0) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + Number(deltaMonths || 0), 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function resolveBudgetFyContext_(ymLookups, { fyIdx = null, fyStartYm = "" } = {}) {
  const fyStartYms = [6, 21, 36].map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const cleanReqYm = /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim())
    ? String(fyStartYm).trim()
    : "";
  let cleanFyIdx = 0;
  if (cleanReqYm && fyStartYms.includes(cleanReqYm)) {
    cleanFyIdx = fyStartYms.indexOf(cleanReqYm);
  } else if (cleanReqYm && /^\d{4}-\d{2}$/.test(fyStartYms[0] || "")) {
    const [rY, rM] = cleanReqYm.split("-").map(Number);
    const [bY, bM] = fyStartYms[0].split("-").map(Number);
    const diffMonths = (rY - bY) * 12 + (rM - bM);
    if (diffMonths >= 0) {
      cleanFyIdx = Math.min(9, Math.floor(diffMonths / 12));
    }
  } else if (fyIdx !== null && fyIdx !== undefined && fyIdx !== "") {
    const parsed = parseInt(fyIdx, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 9) {
      cleanFyIdx = parsed;
    }
  }
  const isBeyondBridgeWindow = cleanFyIdx >= 3;
  const resolvedFyStartYm = isBeyondBridgeWindow
    ? (cleanReqYm || addMonthsToIsoYm_(fyStartYms[0], cleanFyIdx * 12))
    : (fyStartYms[cleanFyIdx] || cleanReqYm || "");
  const startCol = isBeyondBridgeWindow ? null : (cleanFyIdx === 0 ? 6 : cleanFyIdx === 1 ? 21 : 36);
  const monthCols = isBeyondBridgeWindow ? [] : Array.from({ length: 12 }, (_, m) => startCol + m);
  const monthYms = isBeyondBridgeWindow
    ? (resolvedFyStartYm ? Array.from({ length: 12 }, (_, m) => addMonthsToIsoYm_(resolvedFyStartYm, m)) : [])
    : monthCols.map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  return {
    fyStartYms,
    cleanFyIdx,
    fyStartYm: resolvedFyStartYm,
    isBeyondBridgeWindow,
    metaCols: getBudgetFyMetaCols(isBeyondBridgeWindow ? 0 : cleanFyIdx, true),
    startCol,
    monthCols,
    monthYms,
  };
}

function filterBudgetRowsForFy_(rows = [], { section = null, fyStartYm = "", perFyEnabled = false } = {}) {
  return (rows || []).filter((r) => {
    if (!r) return false;
    const rn = Number(r.sheet_row_num);
    if (section) {
      if (section === "salary" && !(r.section === "salary" || (rn >= 58 && rn <= 112))) return false;
      else if (section === "contractor" && !(r.section === "contractor" || (rn >= 126 && rn <= 141))) return false;
      else if (section === "expense" && !(r.section === "expense" || (rn >= 149 && rn <= 251))) return false;
      else if (!["salary", "contractor", "expense"].includes(section) && r.section !== section) return false;
    }
    if (!perFyEnabled || !fyStartYm) return true;
    if (section && !isPerFyBudgetSection(section, Number.isInteger(rn) ? rn : null)) return true;
    if (!section && !isPerFyBudgetSection(r.section, Number.isInteger(rn) ? rn : null)) return true;
    return String(r.fy_start_ym || "").trim() === fyStartYm;
  });
}

async function loadBudgetPerFyContext_(supabase, sbCtx, existingRows = []) {
  const { data: nbRow } = await supabase
    .from("pulse_nb_to_find")
    .select("id, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, nbRow?.budget_rollups || null);
  return { perFyEnabled, nbRow };
}

function hasResidualBudgetRowData_(row, ymLookups = null) {
  if (!row || typeof row !== "object") return false;
  for (const map of [row.monthly_values, row.monthly_ym_values, row.fy_totals]) {
    if (map && typeof map === "object") {
      for (const v of Object.values(map)) {
        if (Math.abs(parseNumericOrDefault_(v, 0)) > 0.005) return true;
      }
    }
  }
  for (const map of [row.custom_formulas, row.field_formulas, row.cell_notes, row.field_notes]) {
    if (map && typeof map === "object") {
      for (const [k, v] of Object.entries(map)) {
        if (String(k).startsWith("fg:")) continue;
        if (String(v ?? "").trim() !== "") return true;
      }
    }
  }
  if (ymLookups?.Budget?.ymToCol) {
    const mv = resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    for (const v of Object.values(mv)) {
      if (Math.abs(parseNumericOrDefault_(v, 0)) > 0.005) return true;
    }
  }
  return false;
}

function hasOtherFyBudgetActivity_(row, selectedFyIdx, ymLookups = null) {
  if (!row || typeof row !== "object") return false;
  const startCol = selectedFyIdx === 0 ? 6 : selectedFyIdx === 1 ? 21 : 36;
  const isTargetCol = (c) => Number.isInteger(c) && c >= startCol && c <= startCol + 11;

  const targetYms = new Set();
  for (let m = 0; m < 12; m++) {
    const ym = ymLookups?.Budget?.colToYm?.get(startCol + m);
    if (ym) targetYms.add(ym);
  }

  const mv = resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymLookups?.Budget?.ymToCol);
  for (const c of MONTHLY_36_COLS) {
    if (isTargetCol(c)) continue;
    if (Math.abs(parseNumericOrDefault_(mv[String(c)], 0)) > 0.005) return true;
  }

  if (row.monthly_ym_values && typeof row.monthly_ym_values === "object") {
    for (const [ym, val] of Object.entries(row.monthly_ym_values)) {
      if (targetYms.has(ym)) continue;
      if (Math.abs(parseNumericOrDefault_(val, 0)) > 0.005) return true;
    }
  }

  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(row, {
    entityType: "budget_item",
    ymLookup: ymLookups?.Budget || null,
  });
  for (const map of [customFormulas, cellNotes]) {
    for (const [k, v] of Object.entries(map)) {
      if (String(k).startsWith("fg:")) continue;
      const c = parseInt(k, 10);
      if (!Number.isInteger(c) || isTargetCol(c) || c <= 4) continue;
      if (String(v ?? "").trim() !== "") return true;
    }
  }
  for (const map of [row.field_formulas, row.field_notes]) {
    if (!map || typeof map !== "object") continue;
    for (const [k, v] of Object.entries(map)) {
      if (!k.startsWith("ym:")) continue;
      if (targetYms.has(k.slice(3))) continue;
      if (String(v ?? "").trim() !== "") return true;
    }
  }
  return false;
}

function findFreeBudgetSlots_(byRow, startRow, endRow, ymLookups, fallbackRows = []) {
  const cleanSlots = [];
  const dirtySlots = [];
  const candidates = [];
  for (let rn = startRow; rn <= endRow; rn++) candidates.push(rn);
  for (const rn of fallbackRows) {
    if (!candidates.includes(rn)) candidates.push(rn);
  }
  for (const rn of candidates) {
    const ex = byRow.get(rn) || null;
    if (ex && String(ex.name || "").trim() !== "") continue;
    if (!ex || !hasResidualBudgetRowData_(ex, ymLookups)) {
      cleanSlots.push({ rowNum: rn, existing: ex });
    } else {
      dirtySlots.push({ rowNum: rn, existing: ex });
    }
  }
  return [...cleanSlots, ...dirtySlots];
}

export function buildClearedBudgetRowPatch_(rowNum, section = "expense") {
  return {
    section,
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name: "",
    equiv_salary: 0,
    start_date: "",
    end_date: "",
    delivery_pct: 0,
    making_up_cos_pct: 0,
    raw_scalars: { "0": "", "1": "", "2": "", "3": "", "4": "" },
    monthly_values: {},
    monthly_ym_values: {},
    fy_totals: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };
}

function buildEmptyBudgetRowPayload(sbCtx, rowNum, sectionOverride = null, fyStartYm = null, sortOrderOverride = null) {
  const hasRowNum = Number.isInteger(rowNum) && rowNum > 0;
  const section = sectionOverride || (hasRowNum ? BUDGET_SECTION_BY_ROW.get(rowNum) : null) || "expense";
  return {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section,
    sort_order: sortOrderOverride !== null && sortOrderOverride !== undefined ? sortOrderOverride : (hasRowNum ? rowNum : 999),
    sheet_row_num: hasRowNum ? rowNum : null,
    ...(fyStartYm && isPerFyBudgetSection(section, hasRowNum ? rowNum : null) ? { fy_start_ym: fyStartYm } : {}),
    name: "",
    equiv_salary: 0,
    start_date: "",
    end_date: "",
    delivery_pct: section === "contractor" ? 1 : 0,
    making_up_cos_pct: 0,
    monthly_values: {},
    monthly_ym_values: {},
    fy_totals: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };
}

async function fetchBudgetItemsForClient(supabase, clientId) {
  const { schemaReady } = await checkBudgetSalaryParitySchemaStatus(supabase);
  const selectCols = schemaReady
    ? "id, client_id, client_name, section, sort_order, sheet_row_num, fy_start_ym, name, equiv_salary, fte_salary, fte, pension_opt_in, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes"
    : "id, client_id, client_name, section, sort_order, sheet_row_num, fy_start_ym, name, equiv_salary, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes";
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_budget_items")
      .select(selectCols)
      .eq("client_id", clientId)
      .order("sheet_row_num", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed loading Budget items: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

async function persistBudgetItemUpdates(supabase, clientId, { toInsert = [], toUpdate = [] }) {
  if (toInsert.length > 0) {
    const { error: insErr } = await supabase.from("pulse_budget_items").insert(toInsert);
    if (insErr) throw new Error(`Failed inserting Budget rows: ${insErr.message}`);
  }
  for (let i = 0; i < toUpdate.length; i += 25) {
    const slice = toUpdate.slice(i, i + 25);
    const results = await Promise.all(
      slice.map(({ id, patch }) =>
        supabase
          .from("pulse_budget_items")
          .update(patch)
          .eq("id", id)
          .eq("client_id", clientId)
      )
    );
    const failed = results.find((r) => r.error)?.error;
    if (failed) throw new Error(`Failed updating Budget rows: ${failed.message}`);
  }
}

/**
 * Saves batched cell edits and cell notes on Budget in a single round-trip
 * with deferred Master comparisons for fast response times.
 */
export async function saveBudgetBatch({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = null,
  fyStartYm = "",
  updates = [],
  cellNotes = [],
  confirmFormulaOverride = false,
  isSysAdmin = false,
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  if ((!updates || updates.length === 0) && (!cellNotes || cellNotes.length === 0)) {
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    return { success: true, updatedCount: 0, ...rebuilt };
  }

  const [existingRows, ymLookups, perFyCtx, paritySchema] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
  ]);
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });

  const byRow = new Map();
  const byFyAndRow = new Map();
  const byId = new Map();
  for (const r of existingRows) {
    if (r?.id) byId.set(String(r.id).trim(), r);
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn)) {
      const rFy = String(r.fy_start_ym || "").trim();
      if (rFy) byFyAndRow.set(`${rFy}:${rn}`, r);
      if (!byRow.has(rn) || !rFy || rFy === fyCtx.fyStartYm) {
        byRow.set(rn, r);
      }
    }
  }

  const MONTHLY_36_COL_SET = new Set(MONTHLY_36_COLS);
  const BUDGET_FIELD_TO_COL = {
    name: 0,
    equivSalary: 1,
    equiv_salary: 1,
    makingUpCosPct: 1,
    making_up_cos_pct: 1,
    startDate: 2,
    start_date: 2,
    endDate: 3,
    end_date: 3,
    deliveryPct: 4,
    delivery_pct: 4,
  };
  const SEMANTIC_SALARY_FIELD_MAP = {
    fteSalary: "fteSalary",
    fte_salary: "fteSalary",
    fte: "fte",
    pensionOptIn: "pensionOptIn",
    pension_opt_in: "pensionOptIn",
    has_pension: "pensionOptIn",
    hasPension: "pensionOptIn",
  };
  const resolveBudgetColTarget_ = (entry) => {
    const fieldKey = String(entry?.field || "").trim();
    if (fieldKey && Object.prototype.hasOwnProperty.call(SEMANTIC_SALARY_FIELD_MAP, fieldKey)) {
      return {
        origColIdx: 1,
        cIdx: 1,
        inferredFyIdx: null,
        outOfWinYm: null,
        semanticSalaryField: SEMANTIC_SALARY_FIELD_MAP[fieldKey],
      };
    }
    if (fieldKey && Object.prototype.hasOwnProperty.call(BUDGET_FIELD_TO_COL, fieldKey)) {
      const canonicalC = BUDGET_FIELD_TO_COL[fieldKey];
      return { origColIdx: canonicalC, cIdx: canonicalC, inferredFyIdx: null, outOfWinYm: null, semanticSalaryField: null };
    }
    const cleanYm = String(entry?.periodYm || entry?.monthKey || entry?.isoMonth || "").trim();
    if (/^\d{4}-\d{2}$/.test(cleanYm)) {
      const mapped = ymLookups?.Budget?.ymToCol?.get(cleanYm);
      if (Number.isInteger(mapped)) {
        return { origColIdx: mapped, cIdx: mapped, inferredFyIdx: getBudgetColFyIdx(mapped), outOfWinYm: null, semanticSalaryField: null };
      }
      return { origColIdx: null, cIdx: null, inferredFyIdx: null, outOfWinYm: cleanYm, semanticSalaryField: null };
    }
    const rawCIdx = entry?.colIdx;
    if (rawCIdx !== undefined && rawCIdx !== null && rawCIdx !== "" && Number.isInteger(Number(rawCIdx))) {
      const numCol = Number(rawCIdx);
      const scalarMapped = mapBudgetColToCanonicalScalar(numCol);
      return {
        origColIdx: numCol,
        cIdx: scalarMapped ? scalarMapped.scalarIdx : numCol,
        inferredFyIdx: scalarMapped ? scalarMapped.fyIdx : getBudgetColFyIdx(numCol),
        outOfWinYm: null,
        semanticSalaryField: null,
      };
    }
    return { origColIdx: NaN, cIdx: NaN, inferredFyIdx: null, outOfWinYm: null, semanticSalaryField: null };
  };
  const isSemanticBudgetEditable_ = (section, cIdx, outOfWinYm) => {
    if (outOfWinYm) {
      return (
        section === "expense" ||
        section === "contractor" ||
        section === "dividend" ||
        section === "salary" ||
        section === "revenue" ||
        section === "direct_cost" ||
        section === "income" ||
        section === "manual_income"
      );
    }
    if (!Number.isInteger(cIdx)) return false;
    if (section === "expense" || section === "contractor") {
      return cIdx === 0 || cIdx === 4 || MONTHLY_36_COL_SET.has(cIdx);
    }
    if (section === "salary") return (cIdx >= 0 && cIdx <= 4) || MONTHLY_36_COL_SET.has(cIdx);
    if (section === "dividend") return cIdx === 4 || MONTHLY_36_COL_SET.has(cIdx);
    if (section === "revenue" || section === "direct_cost" || section === "income" || section === "manual_income") {
      return (cIdx >= 0 && cIdx <= 4) || MONTHLY_36_COL_SET.has(cIdx);
    }
    if (section === "making_up_cos") return cIdx === 1;
    return false;
  };
  const resolveBudgetItemTarget_ = (entry, inferredFyIdx = null) => {
    const uuid = String(entry?.budgetItemUuid || entry?.itemId || "").trim();
    if (uuid) {
      const found = byId.get(uuid) || null;
      if (!found) {
        throw new Error(isSysAdmin ? `Budget item ${uuid} not found.` : "Selected item could not be found.");
      }
      const rn = found.sheet_row_num != null && found.sheet_row_num !== "" ? parseInt(found.sheet_row_num, 10) : null;
      return { stateKey: `id:${found.id}`, existing: found, rn: Number.isInteger(rn) ? rn : null, targetFyStartYm: found.fy_start_ym || null };
    }
    const rn = parseInt(entry?.sheetRow, 10);
    const secHint = Number.isInteger(rn) ? BUDGET_SECTION_BY_ROW.get(rn) : null;
    if (perFyEnabled && Number.isInteger(rn) && isPerFyBudgetSection(secHint, rn)) {
      const entryFyIdx = Number.isInteger(inferredFyIdx) ? inferredFyIdx : fyCtx.cleanFyIdx;
      const targetFyStartYm = fyCtx.fyStartYms[entryFyIdx] || fyCtx.fyStartYm || "";
      const existing = byFyAndRow.get(`${targetFyStartYm}:${rn}`) || null;
      return {
        stateKey: existing?.id ? `id:${existing.id}` : `row:${targetFyStartYm}:${rn}`,
        existing,
        rn,
        targetFyStartYm,
      };
    }
    const existing = Number.isInteger(rn) ? (byRow.get(rn) || null) : null;
    return {
      stateKey: existing?.id ? `id:${existing.id}` : `row:${rn}`,
      existing,
      rn: Number.isInteger(rn) ? rn : null,
      targetFyStartYm: null,
    };
  };

  const touchedItems = new Map();
  const normalizedUpdates = [];
  for (const u of updates || []) {
    const { origColIdx, cIdx, inferredFyIdx, outOfWinYm, semanticSalaryField } = resolveBudgetColTarget_(u);
    const target = resolveBudgetItemTarget_(u, inferredFyIdx);
    const section = target.existing?.section || (Number.isInteger(target.rn) ? BUDGET_SECTION_BY_ROW.get(target.rn) : null) || "expense";
    const canEdit = target.rn !== null
      ? (outOfWinYm ? isSemanticBudgetEditable_(section, null, outOfWinYm) : Number.isInteger(origColIdx) && isBudgetCellEditable(target.rn, origColIdx))
      : isSemanticBudgetEditable_(section, cIdx, outOfWinYm);
    if (!canEdit || (target.rn === null && !target.existing?.id) || (semanticSalaryField && section !== "salary")) {
      throw new Error(
        isSysAdmin
          ? `Cell ${colIdxToLetter_(Number.isInteger(origColIdx) ? origColIdx : 0)}${target.rn ?? "?"} is not editable.`
          : "One or more selected fields cannot be edited."
      );
    }
    const rawVal = u?.value ?? "";
    const strVal = String(rawVal).trim();
    if (semanticSalaryField === "fteSalary") {
      if (strVal !== "") {
        const cleanSal = Number(strVal.replace(/[£$€,\s]/g, ""));
        if (!Number.isFinite(cleanSal) || cleanSal < 0) {
          throw new Error("FTE salary must be a valid non-negative number.");
        }
      }
    } else if (semanticSalaryField === "fte") {
      const cleanFte = Number(strVal);
      if (!Number.isFinite(cleanFte) || cleanFte <= 0 || cleanFte > 2) {
        throw new Error("FTE must be greater than 0 and at most 2.");
      }
    }
    if ((cIdx === 4 || ((target.rn === 142 || section === "making_up_cos") && cIdx === 1)) && strVal !== "" && !strVal.startsWith("=")) {
      const cleanPct = parseFloat(strVal.replace(/[%\s,]/g, ""));
      if (!Number.isFinite(cleanPct) || cleanPct < 0 || cleanPct > 100) {
        throw new Error(
          `${(target.rn === 142 || section === "making_up_cos") && cIdx === 1 ? "Making up CoS target" : "Delivery %"} must be a percentage between 0 and 100.`
        );
      }
    }
    touchedItems.set(target.stateKey, target);
    normalizedUpdates.push({
      stateKey: target.stateKey,
      sheetRow: target.rn,
      colIdx: Number.isInteger(cIdx) ? cIdx : null,
      origColIdx: Number.isInteger(origColIdx) ? origColIdx : null,
      outOfWinYm,
      semanticSalaryField: semanticSalaryField || null,
      value: semanticSalaryField ? rawVal : sanitizeFormulaInput(rawVal),
    });
  }

  const normalizedNotes = [];
  for (const n of cellNotes || []) {
    const { origColIdx, cIdx, inferredFyIdx, outOfWinYm } = resolveBudgetColTarget_(n);
    const target = resolveBudgetItemTarget_(n, inferredFyIdx);
    const validTarget = target.rn !== null ? (target.rn >= 1 && target.rn <= 253) : Boolean(target.existing?.id);
    const validCol = Boolean(outOfWinYm) || (Number.isInteger(origColIdx) && origColIdx >= 0 && origColIdx <= 76);
    if (!validTarget || !validCol) {
      throw new Error(isSysAdmin ? "Invalid cell note coordinates." : "Invalid note target.");
    }
    touchedItems.set(target.stateKey, target);
    normalizedNotes.push({
      stateKey: target.stateKey,
      sheetRow: target.rn,
      colIdx: Number.isInteger(cIdx) ? cIdx : null,
      origColIdx: Number.isInteger(origColIdx) ? origColIdx : null,
      outOfWinYm,
      note: sanitizeFormulaInput(String(n?.note ?? "").trim()),
    });
  }

  if (normalizedUpdates.length === 0 && normalizedNotes.length === 0) {
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    return { success: true, updatedCount: 0, ...rebuilt };
  }

  for (const u of normalizedUpdates) {
    const t = touchedItems.get(u.stateKey);
    const rn = u.sheetRow ?? t?.rn;
    const sec = t?.existing?.section || (Number.isInteger(rn) ? BUDGET_SECTION_BY_ROW.get(rn) : "") || "";
    const isSalOrDiv =
      sec === "salary" ||
      sec === "dividend" ||
      sec === "dividends" ||
      (Number.isInteger(rn) && ((rn >= 58 && rn <= 112) || rn === 119));
    const isMonthScoped = Boolean(u.outOfWinYm) || (Number.isInteger(u.origColIdx) && u.origColIdx >= 6 && u.origColIdx <= 49);
    assertBudgetFyEditableFromRollups({
      rollups: perFyCtx?.nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: isMonthScoped ? null : (fyIdx ?? null),
      fyStartYm: isMonthScoped ? "" : String(t?.targetFyStartYm || t?.existing?.fy_start_ym || fyStartYm || "").trim(),
      colIdx: u.origColIdx,
      periodYm: u.outOfWinYm || "",
      touchesSalariesOrDividends: isSalOrDiv,
    });
  }
  for (const n of normalizedNotes) {
    const t = touchedItems.get(n.stateKey);
    const isMonthScoped = Boolean(n.outOfWinYm) || (Number.isInteger(n.origColIdx) && n.origColIdx >= 6 && n.origColIdx <= 49);
    assertBudgetFyEditableFromRollups({
      rollups: perFyCtx?.nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: isMonthScoped ? null : (fyIdx ?? null),
      fyStartYm: isMonthScoped ? "" : String(t?.targetFyStartYm || t?.existing?.fy_start_ym || fyStartYm || "").trim(),
      colIdx: n.origColIdx,
      periodYm: n.outOfWinYm || "",
      touchesSalariesOrDividends: false,
    });
  }

  const rowStates = new Map();
  const formulaEdits = [];
  for (const [stateKey, target] of touchedItems.entries()) {
    const existing = target.existing || { ...buildEmptyBudgetRowPayload(sbCtx, target.rn, null, target.targetFyStartYm), _isNew: true };
    const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    const outOfWinYmValues = existing.monthly_ym_values && typeof existing.monthly_ym_values === "object" ? { ...existing.monthly_ym_values } : {};
    const { customFormulas, cellNotes: rowNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });
    const outOfWinFieldFormulas = existing.field_formulas && typeof existing.field_formulas === "object" ? { ...existing.field_formulas } : {};
    const outOfWinFieldNotes = existing.field_notes && typeof existing.field_notes === "object" ? { ...existing.field_notes } : {};
    rowStates.set(stateKey, {
      rn: target.rn,
      existing,
      rawScalars,
      monthlyValues,
      outOfWinYmValues,
      customFormulas,
      rowNotes,
      outOfWinFieldFormulas,
      outOfWinFieldNotes,
      updatePatch: {},
    });
  }

  for (const u of normalizedUpdates) {
    if (u.outOfWinYm || !Number.isInteger(u.colIdx)) continue;
    if (u.semanticSalaryField === "fte" || u.semanticSalaryField === "pensionOptIn") continue;
    const st = rowStates.get(u.stateKey);
    const effRowNum = st.rn ?? st.existing?.sort_order ?? 150;
    const existingVal = u.colIdx <= 4 ? (st.rawScalars[String(u.colIdx)] ?? "") : (st.monthlyValues[String(u.colIdx)] ?? "");
    const displayCol = Number.isInteger(u.origColIdx) ? u.origColIdx : u.colIdx;
    formulaEdits.push({
      rowNum: effRowNum,
      colIdx0: displayCol,
      colLetter: colIdxToLetter_(displayCol),
      fieldName: `${st.existing.name || `Budget row ${effRowNum}`} (${colIdxToLetter_(displayCol)})`,
      existingFormula: st.customFormulas[String(u.colIdx)] || "",
      incomingVal: u.value,
      existingVal,
    });
  }

  const { conflicts, overridesToRecord, warningResponse } = detectNonJobExternalFormulaConflicts_({
    tabName: "Budget",
    edits: formulaEdits,
    isSysAdmin,
  });
  if (conflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  for (const u of normalizedUpdates) {
    const st = rowStates.get(u.stateKey);
    const section = st.existing.section;
    const effRowNum = st.rn ?? (section === "salary" ? 58 : section === "contractor" ? 126 : section === "dividend" ? 118 : 150);
    const r0 = effRowNum - 1;
    if (u.outOfWinYm) {
      let valToWrite = u.value;
      const isBlankVal =
        valToWrite === "" ||
        valToWrite === null ||
        valToWrite === undefined ||
        (typeof valToWrite === "string" && valToWrite.trim() === "");
      if (section === "expense" && isBlankVal) valToWrite = 0;
      else if (typeof valToWrite === "string" && !valToWrite.trim().startsWith("=")) {
        const cleanedNum = valToWrite.trim().replace(/[£$€,\s]/g, "").trim();
        if (cleanedNum !== "" && /^[+-]?\d+(?:\.\d+)?$/.test(cleanedNum) && Number.isFinite(Number(cleanedNum))) {
          valToWrite = Number(cleanedNum) === 0 ? 0 : Number(cleanedNum);
        }
      }
      const tmpV = {};
      const tmpF = {};
      const res = applyNormalizedCellWrite_(tmpV, tmpF, u.outOfWinYm, "Budget", r0, 6, valToWrite);
      if (res.value === "" && !res.formula) delete st.outOfWinYmValues[u.outOfWinYm];
      else st.outOfWinYmValues[u.outOfWinYm] = res.value;
      if (res.formula) st.outOfWinFieldFormulas[`ym:${u.outOfWinYm}`] = res.formula;
      else delete st.outOfWinFieldFormulas[`ym:${u.outOfWinYm}`];
      continue;
    }
    const cIdx = u.colIdx;

    if (u.semanticSalaryField) {
      const curSalFields = resolveBudgetSalaryFields({
        ...st.existing,
        raw_scalars: st.rawScalars,
        ...st.updatePatch,
      });
      if (u.semanticSalaryField === "fteSalary") {
        const str = String(u.value ?? "").trim();
        const nextFteSalary = str === "" ? 0 : round2(Number(str.replace(/[£$€,\s]/g, "")));
        const nextEquiv = round2(nextFteSalary * curSalFields.fte);
        st.rawScalars._fteSalary = nextFteSalary;
        st.rawScalars._fte = curSalFields.fte;
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, "1", "Budget", r0, 1, nextEquiv);
        st.updatePatch.equiv_salary = nextEquiv;
        if (salaryParitySchemaReady) {
          st.updatePatch.fte_salary = nextFteSalary;
          st.updatePatch.fte = curSalFields.fte;
        }
      } else if (u.semanticSalaryField === "fte") {
        const nextFte = Math.round(Number(String(u.value ?? "").trim()) * 10000) / 10000;
        const nextEquiv = round2(curSalFields.fteSalary * nextFte);
        st.rawScalars._fteSalary = curSalFields.fteSalary;
        st.rawScalars._fte = nextFte;
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, "1", "Budget", r0, 1, nextEquiv);
        st.updatePatch.equiv_salary = nextEquiv;
        if (salaryParitySchemaReady) {
          st.updatePatch.fte_salary = curSalFields.fteSalary;
          st.updatePatch.fte = nextFte;
        }
      } else if (u.semanticSalaryField === "pensionOptIn") {
        const nextPen = parsePensionOptInFlag(u.value, true);
        st.rawScalars._pensionOptIn = nextPen;
        if (salaryParitySchemaReady) {
          st.updatePatch.pension_opt_in = nextPen;
        }
      }
      for (const mc of MONTHLY_36_COLS) {
        const mk = String(mc);
        const fStr = st.customFormulas[mk];
        const isStaticOverride = st.customFormulas[`fg:${mk}`] === "";
        if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
          delete st.monthlyValues[mk];
        }
      }
      continue;
    }

    if (cIdx <= 4) {
      let valToWrite = u.value;
      if (
        (cIdx === 4 || (section === "making_up_cos" && cIdx === 1)) &&
        typeof valToWrite === "string" &&
        valToWrite.trim() !== "" &&
        !valToWrite.trim().startsWith("=") &&
        !valToWrite.includes("%")
      ) {
        const numPct = Number(valToWrite.replace(/[%\s,]/g, ""));
        if (Number.isFinite(numPct)) {
          valToWrite = `${Math.max(0, Math.min(100, numPct))}%`;
        }
      } else if (
        section === "salary" &&
        (cIdx === 2 || cIdx === 3) &&
        typeof valToWrite === "string" &&
        valToWrite.trim() !== "" &&
        !valToWrite.trim().startsWith("=")
      ) {
        valToWrite = toSheetDateFormat(valToWrite.trim()) || valToWrite.trim();
      } else if (
        section === "salary" &&
        cIdx === 1 &&
        typeof valToWrite === "string" &&
        !valToWrite.trim().startsWith("=")
      ) {
        const cleanedNum = valToWrite.replace(/[£$€,\s]/g, "").trim();
        if (cleanedNum !== "" && /^[+-]?\d+(?:\.\d+)?$/.test(cleanedNum) && Number.isFinite(Number(cleanedNum))) {
          valToWrite = Number(cleanedNum) === 0 ? 0 : Number(cleanedNum);
        }
      }

      const isMakingUpCosTargetEdit = (section === "making_up_cos" || effRowNum === 142) && cIdx === 1;
      if (isMakingUpCosTargetEdit && perFyEnabled) {
        const mappedOrigin = Number.isInteger(u.origColIdx) ? mapBudgetColToCanonicalScalar(u.origColIdx) : null;
        const targetFyIdx = Number.isInteger(mappedOrigin?.fyIdx) ? mappedOrigin.fyIdx : fyCtx.cleanFyIdx;
        const targetFyYm = fyCtx.fyStartYms[targetFyIdx] || "";
        const newFrac = parseDeliveryFraction_(valToWrite, 0);
        if (targetFyYm) {
          const prevDefaultFrac = parseDeliveryFraction_(
            st.existing.making_up_cos_pct ?? st.existing.raw_scalars?.["1"] ?? 0,
            0
          );
          const nextPctByFy =
            st.rawScalars._pctByFy && typeof st.rawScalars._pctByFy === "object"
              ? { ...st.rawScalars._pctByFy }
              : {};
          for (const fyYm of fyCtx.fyStartYms || []) {
            if (fyYm && !Object.prototype.hasOwnProperty.call(nextPctByFy, fyYm)) {
              nextPctByFy[fyYm] = prevDefaultFrac;
            }
          }
          nextPctByFy[targetFyYm] = newFrac;
          st.rawScalars._pctByFy = nextPctByFy;
        }
        if (targetFyIdx === 0 || !targetFyYm) {
          applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite);
          st.updatePatch.making_up_cos_pct = newFrac;
        }
      } else {
        applyNormalizedCellWrite_(st.rawScalars, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite);
        if (cIdx === 0) {
          st.updatePatch.name = String(st.rawScalars["0"] ?? valToWrite).trim();
        } else if (cIdx === 1) {
          if (section === "salary") {
            const nextEquiv = parseNumericOrDefault_(st.rawScalars["1"], 0);
            st.updatePatch.equiv_salary = nextEquiv;
            const curSalFields = resolveBudgetSalaryFields({
              ...st.existing,
              raw_scalars: st.rawScalars,
              ...st.updatePatch,
            });
            const nextFteSal = curSalFields.fte > 0 ? round2(nextEquiv / curSalFields.fte) : nextEquiv;
            st.rawScalars._fteSalary = nextFteSal;
            st.rawScalars._fte = curSalFields.fte;
            if (salaryParitySchemaReady) {
              st.updatePatch.fte_salary = nextFteSal;
              st.updatePatch.fte = curSalFields.fte;
            }
          } else if (section === "making_up_cos") {
            st.updatePatch.making_up_cos_pct = parseDeliveryFraction_(st.rawScalars["1"], 0);
          }
        } else if (cIdx === 2 && section === "salary") {
          st.updatePatch.start_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(st.rawScalars["2"] ?? ""));
        } else if (cIdx === 3 && section === "salary") {
          st.updatePatch.end_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(st.rawScalars["3"] ?? ""));
        } else if (cIdx === 4) {
          const clearedDel = !Object.prototype.hasOwnProperty.call(st.rawScalars, "4") && String(valToWrite ?? "").trim() === "";
          st.updatePatch.delivery_pct = clearedDel
            ? 0
            : parseDeliveryFraction_(st.rawScalars["4"] ?? valToWrite, st.existing.delivery_pct ?? 0);
        }
      }
      if (section === "salary" && (cIdx === 1 || cIdx === 2 || cIdx === 3)) {
        for (const mc of MONTHLY_36_COLS) {
          const mk = String(mc);
          const fStr = st.customFormulas[mk];
          const isStaticOverride = st.customFormulas[`fg:${mk}`] === "";
          if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
            delete st.monthlyValues[mk];
          }
        }
      }
    } else {
      let valToWrite = u.value;
      const isBlankVal =
        valToWrite === "" ||
        valToWrite === null ||
        valToWrite === undefined ||
        (typeof valToWrite === "string" && valToWrite.trim() === "");
      if (section === "expense" && isBlankVal) {
        valToWrite = 0;
      } else if (typeof valToWrite === "string" && !valToWrite.trim().startsWith("=")) {
        const cleanedNum = valToWrite.trim().replace(/[£$€,\s]/g, "").trim();
        if (cleanedNum !== "" && /^[+-]?\d+(?:\.\d+)?$/.test(cleanedNum) && Number.isFinite(Number(cleanedNum))) {
          valToWrite = Number(cleanedNum) === 0 ? 0 : Number(cleanedNum);
        }
      }
      applyNormalizedCellWrite_(st.monthlyValues, st.customFormulas, String(cIdx), "Budget", r0, cIdx, valToWrite);
      if (section === "salary" && !String(valToWrite || "").trim().startsWith("=")) {
        st.customFormulas[`fg:${cIdx}`] = "";
      } else if (section === "salary") {
        delete st.customFormulas[`fg:${cIdx}`];
      }
    }
  }

  for (const n of normalizedNotes) {
    const st = rowStates.get(n.stateKey);
    if (n.outOfWinYm) {
      if (!n.note) delete st.outOfWinFieldNotes[`ym:${n.outOfWinYm}`];
      else st.outOfWinFieldNotes[`ym:${n.outOfWinYm}`] = n.note;
    } else if (Number.isInteger(n.colIdx)) {
      if (!n.note) delete st.rowNotes[String(n.colIdx)];
      else st.rowNotes[String(n.colIdx)] = n.note;
    }
  }

  const toInsert = [];
  const toUpdate = [];
  for (const [, st] of rowStates.entries()) {
    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: st.customFormulas,
        cell_notes: st.rowNotes,
        field_formulas: st.outOfWinFieldFormulas,
        field_notes: st.outOfWinFieldNotes,
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    const fullPayload = {
      ...st.updatePatch,
      raw_scalars: st.rawScalars,
      monthly_values: st.monthlyValues,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        st.outOfWinYmValues,
        convertColMapToYmMap(st.monthlyValues, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      custom_formulas: st.customFormulas,
      cell_notes: st.rowNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };
    if (st.existing._isNew) {
      const { _isNew, ...base } = st.existing;
      void _isNew;
      toInsert.push({ ...base, ...fullPayload });
    } else {
      toUpdate.push({ id: st.existing.id, patch: fullPayload });
    }
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

  const nowOverrideIso = new Date().toISOString();
  const localOverridesToRecord = {};
  for (const fe of formulaEdits) {
    const rNum = Number(fe?.rowNum);
    const cIdx0 = Number(fe?.colIdx0);
    if (!Number.isInteger(rNum) || rNum < 1 || !Number.isInteger(cIdx0) || cIdx0 < 0) continue;
    if (String(fe?.incomingVal ?? "").trim().startsWith("=")) continue;
    const existingFormula = String(fe?.existingFormula || "").trim();
    if (existingFormula && formulaRefsExternalOrCustomTab_(existingFormula)) continue;
    const key = `${rNum - 1}:${cIdx0}`;
    if (conflicts.length > 0 && confirmFormulaOverride && Object.prototype.hasOwnProperty.call(overridesToRecord, key)) {
      continue;
    }
    localOverridesToRecord[key] = {
      formula: existingFormula,
      localOnly: true,
      overriddenAt: nowOverrideIso,
    };
  }
  const allOverridesToRecord = {
    ...localOverridesToRecord,
    ...(conflicts.length > 0 && confirmFormulaOverride ? overridesToRecord : {}),
  };
  if (Object.keys(allOverridesToRecord).length > 0) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Budget", allOverridesToRecord);
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);

  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Batch Updated",
    summary: `Updated ${normalizedUpdates.length} budget field(s)${normalizedNotes.length > 0 ? ` and ${normalizedNotes.length} note(s)` : ""}`,
    details: {
      updateCount: normalizedUpdates.length,
      noteCount: normalizedNotes.length,
      userEmail,
    },
  }).catch(() => {});

  return {
    success: true,
    updatedCount: normalizedUpdates.length + normalizedNotes.length,
    ...rebuilt,
  };
}

/**
 * Adds a new expense category to Budget rows 150..251 (fallback 149).
 */
export async function addBudgetExpenseCategory({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  category = "",
  deliveryPct = "0%",
  userEmail = "",
}) {
  const rawName = stripSheetTextEscape(String(category || "").trim());
  if (!rawName) throw new Error("Category name is required.");
  if (rawName.length > 150) throw new Error("Category name must be 150 characters or fewer.");

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const normTarget = normalizeBudgetCategoryName(rawName);
  for (const r of scopedRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn)) byRow.set(rn, r);
    if ((r.section === "expense" || (rn >= 149 && rn <= 251)) && normalizeBudgetCategoryName(r.name) === normTarget) {
      throw new Error(`Expense category "${rawName}" already exists in the budget.`);
    }
  }

  const freeSlots = fyCtx.isBeyondBridgeWindow ? [] : findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);
  const chosenSlot = freeSlots[0] || null;
  const targetRow = chosenSlot ? chosenSlot.rowNum : null;
  const existing = chosenSlot ? chosenSlot.existing : null;
  const effRowForWrite = targetRow ?? 150;
  const overflowSortOrder =
    targetRow === null
      ? Math.max(
          252,
          ...existingRows
            .filter((r) => r && r.section === "expense")
            .map((r) => Number(r.sort_order) || 0)
        ) + 1
      : targetRow;

  const delFrac = parseDeliveryFraction_(deliveryPct, 0);
  const delPctNum = round2(delFrac * 100);
  const safeName = sanitizeFormulaInput(rawName);
  const rawScalars = {};
  const customFormulas = {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", effRowForWrite - 1, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", effRowForWrite - 1, 4, `${delPctNum}%`);

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    ...(targetRow !== null ? buildClearedBudgetRowPatch_(targetRow, "expense") : { monthly_values: {}, monthly_ym_values: {}, fy_totals: {}, cell_notes: {} }),
    sort_order: overflowSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "expense",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Expense Category Added",
    summary: `Added budget expense category "${rawName}" (${delPctNum}% delivery)`,
    details: { sheetRow: targetRow, budgetItemUuid: insertedId, userEmail },
  }).catch(() => {});

  return {
    success: true,
    sheetRow: targetRow,
    budgetItemUuid: insertedId,
    unpinned: targetRow === null,
    category: rawName,
    deliveryPct: delPctNum,
    ...rebuilt,
  };
}

/**
 * Pure planner mapping an ordered list of visible Other Expenses sheet row numbers (149..251)
 * onto the sorted slot positions they occupy, preserving gaps and unfiltered rows cleanly.
 */
export function planBudgetExpenseRowReorder_({
  existingRows = [],
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
}) {
  if (Array.isArray(orderedBudgetItemUuids) && orderedBudgetItemUuids.length >= 2) {
    if (orderedBudgetItemUuids.length > 500) {
      throw new Error("orderedBudgetItemUuids must contain between 2 and 500 expense rows.");
    }
    const cleanIds = orderedBudgetItemUuids.map((v) => String(v || "").trim()).filter(Boolean);
    if (cleanIds.length !== orderedBudgetItemUuids.length || new Set(cleanIds).size !== cleanIds.length) {
      throw new Error("All expense item identifiers must be unique and non-empty.");
    }
    const byId = new Map();
    for (const r of existingRows || []) {
      const rn = Number(r?.sheet_row_num);
      const isExp = r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
      if (r?.id && isExp) byId.set(r.id, r);
    }
    const matched = cleanIds.map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error("Expense item could not be found in budget.");
      return row;
    });
    const pinnedRows = matched
      .map((r) => Number(r.sheet_row_num))
      .filter((rn) => Number.isInteger(rn) && rn >= 149 && rn <= 251);
    const pinnedSlots = [...pinnedRows].sort((a, b) => a - b);
    let pinnedCursor = 0;
    const updates = [];
    for (let i = 0; i < matched.length; i++) {
      const existing = matched[i];
      const curRn = Number(existing.sheet_row_num);
      const isPinned = existing.sheet_row_num != null && Number.isInteger(curRn) && curRn >= 149 && curRn <= 251;
      if (isPinned) {
        const toRow = pinnedSlots[pinnedCursor++];
        if (curRn !== toRow || Number(existing.sort_order) !== toRow) {
          updates.push({
            id: existing.id,
            fromRow: curRn,
            toRow,
            patch: {
              sheet_row_num: toRow,
              sort_order: toRow,
            },
          });
        }
      } else {
        const nextSortOrder = 1000 + i;
        if (Number(existing.sort_order) !== nextSortOrder) {
          updates.push({
            id: existing.id,
            fromRow: null,
            toRow: null,
            patch: {
              sort_order: nextSortOrder,
            },
          });
        }
      }
    }
    return { updates, targetSlots: pinnedSlots };
  }

  if (!Array.isArray(orderedSheetRows) || orderedSheetRows.length < 2 || orderedSheetRows.length > 500) {
    throw new Error("orderedSheetRows must contain between 2 and 500 expense rows.");
  }

  const rows = [];
  const seen = new Set();
  for (const raw of orderedSheetRows) {
    const rn = typeof raw === "number" ? raw : parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isInteger(rn) || rn < 149 || rn > 251 || String(raw ?? "").trim() !== String(rn)) {
      throw new Error("All expense rows must be valid row numbers between 149 and 251.");
    }
    if (seen.has(rn)) {
      throw new Error(`Duplicate expense row ${rn} in reorder request.`);
    }
    seen.add(rn);
    rows.push(rn);
  }

  const targetSlots = [...rows].sort((a, b) => a - b);
  const byRow = new Map();
  for (const r of existingRows || []) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 149 && rn <= 251 && !byRow.has(rn)) {
      byRow.set(rn, r);
    }
  }

  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    const fromRow = rows[i];
    const toRow = targetSlots[i];
    if (fromRow === toRow) continue;
    const existing = byRow.get(fromRow);
    if (existing?.id) {
      updates.push({
        id: existing.id,
        fromRow,
        toRow,
        patch: {
          sheet_row_num: toRow,
          sort_order: toRow,
        },
      });
    }
  }

  return { updates, targetSlots };
}

/**
 * Reorders Other Expenses rows (`149..251`) cleanly in `pulse_budget_items` and commits
 * outbound Budget recalculation + Google Sheet projection.
 */
export async function reorderBudgetExpenseRows({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const firstUuidFy =
    perFyEnabled && orderedBudgetItemUuids?.length > 0
      ? existingRows.find((r) => r.id === orderedBudgetItemUuids[0])?.fy_start_ym
      : "";
  const effectiveFyYm = firstUuidFy || fyCtx.fyStartYm;
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: effectiveFyYm,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: effectiveFyYm,
    perFyEnabled,
  });
  const { updates } = planBudgetExpenseRowReorder_({ existingRows: scopedRows, orderedSheetRows, orderedBudgetItemUuids });

  if (updates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toUpdate: updates.map(({ id, patch }) => ({ id, patch })),
    });
    await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
      tabName: "Budget",
      minRow0: 148,
      maxRow0: 250,
      reason: "budget_expense_reorder",
    });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  if (updates.length > 0) {
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Expenses Reordered",
      summary: "Reordered other expenses rows",
      details: { movedCount: updates.length, userEmail },
    }).catch(() => {});
  }

  return {
    success: true,
    movedCount: updates.length,
    ...rebuilt,
  };
}

/**
 * Pure planner for reordering Budget Salaries rows (`58..112`) safely by UUID or row number.
 */
export function planBudgetSalaryRowReorder_({
  existingRows = [],
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
}) {
  if (Array.isArray(orderedBudgetItemUuids) && orderedBudgetItemUuids.length >= 2) {
    if (orderedBudgetItemUuids.length > 500) {
      throw new Error("orderedBudgetItemUuids must contain between 2 and 500 salary rows.");
    }
    const cleanIds = orderedBudgetItemUuids.map((v) => String(v || "").trim()).filter(Boolean);
    if (cleanIds.length !== orderedBudgetItemUuids.length || new Set(cleanIds).size !== cleanIds.length) {
      throw new Error("All employee identifiers must be unique and non-empty.");
    }
    const byId = new Map();
    for (const r of existingRows || []) {
      const rn = Number(r?.sheet_row_num);
      const isSal = r?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
      if (r?.id && isSal) byId.set(r.id, r);
    }
    const matched = cleanIds.map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error("Employee could not be found in budget.");
      return row;
    });
    const pinnedRows = matched
      .map((r) => Number(r.sheet_row_num))
      .filter((rn) => Number.isInteger(rn) && rn >= 58 && rn <= 112);
    const pinnedSlots = [...pinnedRows].sort((a, b) => a - b);
    let pinnedCursor = 0;
    const updates = [];
    for (let i = 0; i < matched.length; i++) {
      const existing = matched[i];
      const curRn = Number(existing.sheet_row_num);
      const isPinned = existing.sheet_row_num != null && Number.isInteger(curRn) && curRn >= 58 && curRn <= 112;
      if (isPinned) {
        const toRow = pinnedSlots[pinnedCursor++];
        if (curRn !== toRow || Number(existing.sort_order) !== toRow) {
          updates.push({
            id: existing.id,
            fromRow: curRn,
            toRow,
            patch: {
              sheet_row_num: toRow,
              sort_order: toRow,
            },
          });
        }
      } else {
        const nextSortOrder = 1000 + i;
        if (Number(existing.sort_order) !== nextSortOrder) {
          updates.push({
            id: existing.id,
            fromRow: null,
            toRow: null,
            patch: {
              sort_order: nextSortOrder,
            },
          });
        }
      }
    }
    return { updates, targetSlots: pinnedSlots };
  }

  if (!Array.isArray(orderedSheetRows) || orderedSheetRows.length < 2 || orderedSheetRows.length > 500) {
    throw new Error("orderedSheetRows must contain between 2 and 500 salary rows.");
  }

  const rows = [];
  const seen = new Set();
  for (const raw of orderedSheetRows) {
    const rn = typeof raw === "number" ? raw : parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isInteger(rn) || rn < 58 || rn > 112 || String(raw ?? "").trim() !== String(rn)) {
      throw new Error("All employee rows must be valid row numbers between 58 and 112.");
    }
    if (seen.has(rn)) {
      throw new Error(`Duplicate employee row ${rn} in reorder request.`);
    }
    seen.add(rn);
    rows.push(rn);
  }

  const targetSlots = [...rows].sort((a, b) => a - b);
  const byRow = new Map();
  for (const r of existingRows || []) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 58 && rn <= 112 && !byRow.has(rn)) {
      byRow.set(rn, r);
    }
  }

  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    const fromRow = rows[i];
    const toRow = targetSlots[i];
    if (fromRow === toRow) continue;
    const existing = byRow.get(fromRow);
    if (existing?.id) {
      updates.push({
        id: existing.id,
        fromRow,
        toRow,
        patch: {
          sheet_row_num: toRow,
          sort_order: toRow,
        },
      });
    }
  }

  return { updates, targetSlots };
}

/**
 * Reorders Budget Salaries rows (`58..112`) cleanly in `pulse_budget_items`,
 * remaps any `salaryIncreaseRules` row references, authorizes Bridge row reorder,
 * and commits outbound Budget recalculation + Google Sheet projection.
 */
export async function reorderBudgetSalaryRows({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  orderedSheetRows = [],
  orderedBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const firstUuidFy =
    perFyEnabled && orderedBudgetItemUuids?.length > 0
      ? existingRows.find((r) => r.id === orderedBudgetItemUuids[0])?.fy_start_ym
      : "";
  const effectiveFyYm = firstUuidFy || fyCtx.fyStartYm;
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: effectiveFyYm,
    touchesSalariesOrDividends: true,
  });
  const scopedRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: effectiveFyYm,
    perFyEnabled,
  });
  const { updates } = planBudgetSalaryRowReorder_({ existingRows: scopedRows, orderedSheetRows, orderedBudgetItemUuids });

  if (updates.length > 0) {
    const byId = new Map(existingRows.map((r) => [r.id, r]));
    const rowMoveMap = new Map();
    const idToNewRow = new Map();
    const enrichedUpdates = [];

    for (const u of updates) {
      if (Number.isInteger(u.fromRow) && Number.isInteger(u.toRow) && u.fromRow !== u.toRow) {
        rowMoveMap.set(u.fromRow, u.toRow);
      }
      if (u.id && Number.isInteger(u.toRow)) {
        idToNewRow.set(u.id, u.toRow);
      }
      const existing = byId.get(u.id);
      const patch = { ...u.patch };
      if (existing && Number.isInteger(u.fromRow) && Number.isInteger(u.toRow) && u.fromRow !== u.toRow) {
        const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
          entityType: "budget_item",
          ymLookup: ymLookups?.Budget || null,
        });
        const nextCf = { ...customFormulas };
        let cfChanged = false;
        const itemFyOff = perFyEnabled && existing.fy_start_ym ? fyCtx.fyStartYms.indexOf(existing.fy_start_ym) : 0;
        const usePerFyCols = perFyEnabled && itemFyOff >= 0;
        const meta = getBudgetFyMetaCols(usePerFyCols ? itemFyOff : 0, usePerFyCols);
        const equivL = colIdxToLetter_(meta.equivCol);
        const startL = colIdxToLetter_(meta.startCol);
        const endL = colIdxToLetter_(meta.endCol);
        const costL = colIdxToLetter_(meta.costCol);
        const targetCols = usePerFyCols
          ? Array.from({ length: 12 }, (_, m) => meta.monthStartCol + m)
          : MONTHLY_36_COLS;
        for (const c of targetCols) {
          const cfKey = String(c);
          const curF = nextCf[cfKey];
          if (typeof curF === "string" && isBudgetSalaryTemplateFormula(curF)) {
            const colL = colIdxToLetter_(c);
            nextCf[cfKey] = `=if($${equivL}${u.toRow}=0,"", if(AND($${startL}${u.toRow}<=${colL}$1,OR($${endL}${u.toRow}>${colL}$1,$${endL}${u.toRow}="")),$${costL}${u.toRow},""))`;
            cfChanged = true;
          }
        }
        if (cfChanged) {
          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: nextCf,
              cell_notes: cellNotes,
              field_formulas: existing.field_formulas,
              field_notes: existing.field_notes,
            },
            tabName: "Budget",
            colToYm: ymLookups?.Budget?.colToYm,
          });
          patch.custom_formulas = nextCf;
          patch.field_formulas = split.fieldFormulas;
        }
      }
      enrichedUpdates.push({ id: u.id, patch });
    }

    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toUpdate: enrichedUpdates,
    });

    // Remap any sheetRow / excludedSheetRows on budget_rollups.salaryIncreaseRules
    if (rowMoveMap.size > 0 || idToNewRow.size > 0) {
      const { data: nbRow, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .select("id, budget_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (!nbErr && nbRow?.id && Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules)) {
        let rulesChanged = false;
        const nextRules = nbRow.budget_rollups.salaryIncreaseRules.map((r) => {
          if (!r || typeof r !== "object") return r;
          if (perFyEnabled && effectiveFyYm && String(r.fyStartYm || "").trim() !== effectiveFyYm) {
            return r;
          }
          if (r.scope !== "all") {
            let nextSr = r.sheetRow;
            if (r.employeeId && idToNewRow.has(r.employeeId)) {
              nextSr = idToNewRow.get(r.employeeId);
            } else if (!perFyEnabled && Number.isInteger(Number(r.sheetRow)) && rowMoveMap.has(Number(r.sheetRow))) {
              nextSr = rowMoveMap.get(Number(r.sheetRow));
            } else if (perFyEnabled && !r.employeeId && Number.isInteger(Number(r.sheetRow)) && rowMoveMap.has(Number(r.sheetRow))) {
              nextSr = rowMoveMap.get(Number(r.sheetRow));
            }
            if (nextSr !== r.sheetRow) {
              rulesChanged = true;
              return { ...r, sheetRow: nextSr };
            }
            return r;
          }
          const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [];
          const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [];
          const nextExclRows = exclRows.map((sr) => (rowMoveMap.has(Number(sr)) ? rowMoveMap.get(Number(sr)) : sr));
          for (const eid of exclIds) {
            if (idToNewRow.has(eid)) {
              const nr = idToNewRow.get(eid);
              if (!nextExclRows.includes(nr)) nextExclRows.push(nr);
            }
          }
          if (JSON.stringify(nextExclRows) !== JSON.stringify(exclRows)) {
            rulesChanged = true;
            return { ...r, excludedSheetRows: nextExclRows };
          }
          return r;
        });
        if (rulesChanged) {
          const nextRollups = { ...nbRow.budget_rollups, salaryIncreaseRules: nextRules };
          await supabase
            .from("pulse_nb_to_find")
            .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
            .eq("id", nbRow.id)
            .eq("client_id", sbCtx.clientId);
        }
      }
    }

    // Also remap sheet_row_num on any Budget temporary adjustments
    const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
    if (adjStatus.schemaReady) {
      const { data: budAdjs } = await Promise.resolve(
        supabase
          .from("pulse_employee_adjustments")
          .select("id, budget_item_id, sheet_row_num")
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "budget")
          .range(0, 999)
      ).catch(() => ({ data: [] }));
      for (const adj of budAdjs || []) {
        const newRow =
          (adj?.budget_item_id && idToNewRow.get(String(adj.budget_item_id))) ??
          (Number.isInteger(Number(adj?.sheet_row_num)) && rowMoveMap.get(Number(adj.sheet_row_num))) ??
          null;
        if (newRow !== null && newRow !== adj.sheet_row_num) {
          await Promise.resolve(
            supabase
              .from("pulse_employee_adjustments")
              .update({ sheet_row_num: newRow })
              .eq("id", adj.id)
              .eq("client_id", sbCtx.clientId)
          ).catch(() => {});
        }
      }
    }

    await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
      tabName: "Budget",
      minRow0: 57,
      maxRow0: 111,
      reason: "budget_salary_reorder",
    });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  if (updates.length > 0) {
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Employees Reordered",
      summary: "Reordered budget employees",
      details: { movedCount: updates.length, userEmail },
    }).catch(() => {});
  }

  return {
    success: true,
    movedCount: updates.length,
    ...rebuilt,
  };
}

function ymToMonthStartSerial_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const yy = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(yy) || !Number.isInteger(mm) || mm < 1 || mm > 12) return null;
  return Math.round((Date.UTC(yy, mm - 1, 1) - EXCEL_EPOCH_UTC_MS) / 86400000);
}

function collectCandidateRuleCosts_(row, ruleLists, taxTable, colToYm) {
  const costs = new Set();
  const baseEq = Number(row?.equiv_salary) || 0;
  costs.add(round2(computeEmployerMonthlyCost(baseEq, taxTable)));

  const serials = new Set();
  for (const c of MONTHLY_36_COLS) {
    const ymVal = colToYm instanceof Map ? colToYm.get(c) : colToYm?.[String(c)];
    const s = ymToMonthStartSerial_(ymVal);
    if (s !== null) serials.add(s);
  }
  const allRules = [];
  const evalSets = [];
  for (const list of ruleLists) {
    if (!Array.isArray(list) || list.length === 0) continue;
    for (let k = 1; k <= list.length; k++) {
      evalSets.push(list.slice(0, k));
    }
    for (const r of list) {
      if (!r || typeof r !== "object") continue;
      allRules.push(r);
      const eff = parseBudgetDateToSerial(r.effectiveDate);
      if (eff !== null) serials.add(eff);
    }
  }
  for (const r of allRules) evalSets.push([r]);

  for (const ruleSet of evalSets) {
    for (const serial of serials) {
      const res = resolveEffectiveSalaryForMonth({
        baseEquivSalary: baseEq,
        employeeId: row?.id || null,
        sheetRow: row?.sheet_row_num ?? null,
        monthStartSerial: serial,
        rules: ruleSet,
      });
      costs.add(round2(computeEmployerMonthlyCost(res.effectiveSalary, taxTable)));
    }
  }
  return costs;
}

/**
 * Pure helper that clears previously poisoned static salary rule overrides (`fg:<c> = ""`)
 * whose values match base/prior/current salary rule monthly costs, while preserving genuine
 * manual static overrides. Returns null when no cells changed, or `{ id, patch }`.
 */
export function healPoisonedSalaryRuleCellsForRow_({
  row,
  prevRules = [],
  cleanedRules = [],
  prevRuleCells = {},
  taxTable,
  ymLookup,
}) {
  const rn = Number(row?.sheet_row_num);
  if (!Number.isInteger(rn) || rn < 58 || rn > 112) return null;
  if (!String(row?.name || "").trim()) return null;
  if (!ymLookup?.colToYm || !ymLookup?.ymToCol) return null;

  const nextMv = {
    ...resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymLookup.ymToCol),
  };
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(row, {
    entityType: "budget_item",
    ymLookup,
  });
  const nextCf = { ...customFormulas };
  const candidateCosts = collectCandidateRuleCosts_(row, [prevRules, cleanedRules], taxTable, ymLookup.colToYm);
  const fyStartYms = [6, 21, 36].map((c) => String(ymLookup?.colToYm?.get(c) || "").trim());
  const rowFyIdx = row?.fy_start_ym ? fyStartYms.indexOf(String(row.fy_start_ym).trim()) : -1;
  const isRowPerFy = rowFyIdx >= 0;
  const metaCols = isRowPerFy ? getBudgetFyMetaCols(rowFyIdx, true) : getBudgetFyMetaCols(0, false);
  const equivL = colIdxToLetter_(metaCols.equivCol);
  const startL = colIdxToLetter_(metaCols.startCol);
  const endL = colIdxToLetter_(metaCols.endCol);
  const costL = colIdxToLetter_(metaCols.costCol);
  const targetCols = isRowPerFy
    ? Array.from({ length: 12 }, (_, m) => metaCols.monthStartCol + m)
    : MONTHLY_36_COLS;
  let dirty = false;

  for (const c of targetCols) {
    const cfKey = String(c);
    const fgKey = `fg:${c}`;
    const colL = colIdxToLetter_(c);
    const stdFormula = `=if($${equivL}${rn}=0,"", if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),$${costL}${rn},""))`;
    const curFormula = nextCf[cfKey];

    if (nextCf[fgKey] === "") {
      const rawVal = nextMv[cfKey];
      const numVal =
        rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "" ? Number(rawVal) : NaN;
      const rcKey = `${rn}:${c}`;
      const rawPrevRule = Object.prototype.hasOwnProperty.call(prevRuleCells, rcKey)
        ? prevRuleCells[rcKey]
        : undefined;
      const prevRuleNum =
        rawPrevRule !== undefined && rawPrevRule !== null && String(rawPrevRule).trim() !== ""
          ? Number(rawPrevRule)
          : NaN;
      const matchesPrevRule =
        Number.isFinite(numVal) && Number.isFinite(prevRuleNum) && Math.abs(numVal - prevRuleNum) <= 0.02;
      let matchesCandidate = false;
      if (Number.isFinite(numVal)) {
        for (const cand of candidateCosts) {
          if (Math.abs(numVal - cand) <= 0.02) {
            matchesCandidate = true;
            break;
          }
        }
      }
      if (matchesPrevRule || matchesCandidate) {
        delete nextCf[fgKey];
        delete nextMv[cfKey];
        nextCf[cfKey] = stdFormula;
        dirty = true;
      }
    } else if (typeof curFormula === "string" && isBudgetSalaryTemplateFormula(curFormula) && curFormula !== stdFormula) {
      nextCf[cfKey] = stdFormula;
      delete nextMv[cfKey];
      dirty = true;
    }
  }

  if (!dirty) return null;

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: nextCf,
      cell_notes: cellNotes,
      field_formulas: row.field_formulas,
      field_notes: row.field_notes,
    },
    tabName: "Budget",
    colToYm: ymLookup.colToYm,
  });

  return {
    id: row.id,
    patch: {
      monthly_values: nextMv,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        row.monthly_ym_values,
        convertColMapToYmMap(nextMv, ymLookup.colToYm),
        ymLookup.ymToCol
      ),
      custom_formulas: nextCf,
      field_formulas: split.fieldFormulas,
    },
  };
}

/**
 * Strips matching `_salaryRuleCells` entries (by month column band and optional sheetRow)
 * and marks them in `_prevSalaryRuleCells` so concurrent Bridge syncs do not push stale
 * rule overrides before recalculation completes.
 */
function pruneBudgetSalaryRuleCells_(budgetRollups, { monthCols = null, sheetRow = null } = {}) {
  const prevRuleCells =
    budgetRollups?._salaryRuleCells && typeof budgetRollups._salaryRuleCells === "object"
      ? budgetRollups._salaryRuleCells
      : null;
  if (!prevRuleCells) {
    return { changed: false, nextRuleCells: undefined, nextPrevRuleCells: undefined };
  }
  const colSet = Array.isArray(monthCols) && monthCols.length > 0 ? new Set(monthCols.map(Number)) : null;
  const targetRn = Number.isInteger(sheetRow) ? sheetRow : null;
  const nextRuleCells = {};
  const nextPrevRuleCells =
    budgetRollups?._prevSalaryRuleCells && typeof budgetRollups._prevSalaryRuleCells === "object"
      ? { ...budgetRollups._prevSalaryRuleCells }
      : {};
  let changed = false;
  for (const [rcKey, rcVal] of Object.entries(prevRuleCells)) {
    if (PROTOTYPE_KEYS.has(rcKey)) continue;
    const [rStr, cStr] = rcKey.split(":");
    const rNum = Number(rStr);
    const cNum = Number(cStr);
    const matchesRow = targetRn === null || rNum === targetRn;
    const matchesCol = !colSet || colSet.has(cNum);
    if (matchesRow && matchesCol) {
      nextPrevRuleCells[rcKey] = true;
      changed = true;
    } else {
      nextRuleCells[rcKey] = rcVal;
    }
  }
  return { changed, nextRuleCells, nextPrevRuleCells };
}

/**
 * Validates and persists salary increase rules to `pulse_nb_to_find.budget_rollups.salaryIncreaseRules`,
 * then recomputes Budget, downstream statements, and Sheet Bridge `_salaryRuleCells`.
 */
export async function saveBudgetSalaryIncreaseRules({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = null,
  fyStartYm = "",
  rules = [],
  alsoApplyToLive = false,
  userEmail = "",
}) {
  if (!Array.isArray(rules) || rules.length > 200) {
    throw new Error("Salary increase rules must be an array of at most 200 rules.");
  }
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const { data: nbRow, error: nbErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbErr) throw new Error(`Failed loading Budget configuration: ${nbErr.message}`);

  const prevRollups = nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : {};
  const prevRules = Array.isArray(prevRollups.salaryIncreaseRules) ? prevRollups.salaryIncreaseRules : [];
  const prevRuleCells =
    prevRollups._salaryRuleCells && typeof prevRollups._salaryRuleCells === "object"
      ? prevRollups._salaryRuleCells
      : {};

  const [existingBudgetRows, ymLookups, tki] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingBudgetRows, prevRollups);
  const hasExplicitFy =
    /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim()) ||
    (fyIdx !== null && fyIdx !== undefined && fyIdx !== "" && Number.isInteger(Number(fyIdx)));
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const targetFyStartYm = perFyEnabled && hasExplicitFy ? fyCtx.fyStartYm : "";
  if (targetFyStartYm) {
    assertBudgetFyEditableFromRollups({
      rollups: prevRollups,
      ymLookups,
      fyIdx,
      fyStartYm: targetFyStartYm,
      touchesSalariesOrDividends: true,
    });
  } else {
    assertBudgetFyEditableFromRollups({
      rollups: prevRollups,
      ymLookups,
      fyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: true,
    });
    for (const r of rules) {
      const sm = String(r?.startMonth || "").trim();
      if (/^\d{4}-\d{2}$/.test(sm)) {
        assertBudgetFyEditableFromRollups({
          rollups: prevRollups,
          ymLookups,
          periodYm: sm,
          touchesSalariesOrDividends: true,
        });
      }
    }
  }

  const cleanedRules = rules.map((r, idx) => {
    if (!r || typeof r !== "object") throw new Error(`Rule #${idx + 1} is invalid.`);
    const scope = String(r.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r.adjustmentType || "pct").trim().toLowerCase();
    if (!["pct", "fixed", "target_salary"].includes(adjustmentType)) {
      throw new Error(`Unsupported adjustment type: ${adjustmentType}`);
    }
    if (scope === "all" && adjustmentType === "target_salary") {
      throw new Error("Target equivalent salary is only supported for individual employee rules.");
    }
    const val = Number(r.value);
    if (!Number.isFinite(val)) throw new Error("Increase amount must be a valid number.");
    if (adjustmentType === "pct" && (val < -100 || val > 500)) {
      throw new Error("Percentage increase must be between -100% and 500%.");
    }
    if (adjustmentType === "target_salary" && val < 0) {
      throw new Error("Target equivalent salary cannot be negative.");
    }
    if (adjustmentType === "fixed" && (val < -1000000 || val > 1000000)) {
      throw new Error("Fixed salary increase must be between -1,000,000 and 1,000,000.");
    }
    const effSerial = parseBudgetDateToSerial(r.effectiveDate);
    if (effSerial === null) {
      throw new Error("Each salary increase rule requires a valid effective date.");
    }
    const effectiveDate = formatBudgetDateDMmmYy(effSerial);
    const sRow = r.sheetRow !== null && r.sheetRow !== undefined && r.sheetRow !== "" ? parseInt(r.sheetRow, 10) : null;
    if (scope === "employee" && !r.employeeId && !Number.isInteger(sRow)) {
      throw new Error("Individual salary increase rules require an employee selection.");
    }

    const exclIds =
      scope === "all" && Array.isArray(r.excludedEmployeeIds)
        ? [...new Set(r.excludedEmployeeIds.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 100)
        : [];
    const exclRows =
      scope === "all" && Array.isArray(r.excludedSheetRows)
        ? [...new Set(r.excludedSheetRows.map((x) => parseInt(x, 10)).filter(Number.isInteger))].slice(0, 100)
        : [];
    const exclNames =
      scope === "all" && Array.isArray(r.excludedEmployeeNames)
        ? [...new Set(r.excludedEmployeeNames.map((x) => stripSheetTextEscape(String(x || "").trim())).filter(Boolean))].slice(0, 100)
        : [];

    const ruleFyYm =
      targetFyStartYm ||
      (/^\d{4}-\d{2}$/.test(String(r.fyStartYm || "").trim()) ? String(r.fyStartYm).trim() : "");

    return {
      id: String(r.id || "").trim() || crypto.randomUUID(),
      ...(ruleFyYm ? { fyStartYm: ruleFyYm } : {}),
      scope,
      employeeId: scope === "employee" && r.employeeId ? String(r.employeeId).trim() : null,
      sheetRow: scope === "employee" && Number.isInteger(sRow) ? sRow : null,
      employeeName: scope === "employee" ? stripSheetTextEscape(String(r.employeeName || "").trim()).slice(0, 120) : "",
      excludedEmployeeIds: exclIds,
      excludedSheetRows: exclRows,
      excludedEmployeeNames: exclNames,
      adjustmentType,
      value: round2(val),
      effectiveDate,
      label: stripSheetTextEscape(String(r.label || "").trim()).slice(0, 120),
      enabled: r.enabled !== false,
      sortOrder: idx,
      createdAt: String(r.createdAt || new Date().toISOString()),
    };
  });

  const prevRulesForHeal = targetFyStartYm
    ? filterSalaryIncreaseRulesForFy(prevRules, targetFyStartYm, true)
    : prevRules;
  const rowsToHeal = targetFyStartYm
    ? filterBudgetRowsForFy_(existingBudgetRows, { section: "salary", fyStartYm: targetFyStartYm, perFyEnabled: true })
    : existingBudgetRows;

  const taxTable = extractPayrollTaxTable(tki?.payroll_tax_tables);
  const healedUpdates = [];

  for (const row of rowsToHeal) {
    const healed = healPoisonedSalaryRuleCellsForRow_({
      row,
      prevRules: prevRulesForHeal,
      cleanedRules,
      prevRuleCells,
      taxTable,
      ymLookup: ymLookups.Budget,
    });
    if (healed) healedUpdates.push(healed);
  }

  if (healedUpdates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: healedUpdates });
  }

  const finalSavedRules = targetFyStartYm
    ? [
        ...prevRules.filter((r) => String(r?.fyStartYm || "").trim() !== targetFyStartYm),
        ...cleanedRules,
      ]
    : cleanedRules;

  const nextRollups =
    nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object"
      ? { ...nbRow.budget_rollups, salaryIncreaseRules: finalSavedRules }
      : { rowCount: 260, rows: {}, salaryIncreaseRules: finalSavedRules };

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving salary increase rules: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating Budget configuration: ${insErr.message}`);
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  let liveAppliedRulesCount = 0;
  if (alsoApplyToLive && cleanedRules.length > 0) {
    const sourceFyYm = targetFyStartYm || fyCtx.fyStartYm;
    const [liveEmpRes, liveNbRes] = await Promise.all([
      supabase
        .from("pulse_employees")
        .select("id, client_id, sheet_row_num, sort_order, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_forecasts, monthly_effective, monthly_ym_overrides, monthly_ym_forecasts, monthly_ym_effective, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
        .range(0, 999),
      supabase
        .from("pulse_nb_to_find")
        .select("id, salaries_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle(),
    ]);
    const liveEmployees = (Array.isArray(liveEmpRes?.data) ? liveEmpRes.data : []).filter(
      (e) => !e?.raw_scalars?._isSystemCommissionRow
    );
    const scopedSourceBudEmps = filterBudgetRowsForFy_(existingBudgetRows, {
      section: "salary",
      fyStartYm: sourceFyYm,
      perFyEnabled,
    });
    const sourceById = new Map(scopedSourceBudEmps.filter((r) => r?.id).map((r) => [String(r.id), r]));
    const sourceByRow = new Map(
      scopedSourceBudEmps
        .filter((r) => Number.isInteger(Number(r?.sheet_row_num)))
        .map((r) => [Number(r.sheet_row_num), r])
    );
    const aliases =
      tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
        ? tki.key_info_extra.employeeNameAliases
        : {};
    const isSourceParityFy = isBudgetSalaryParityFy(sourceFyYm, {
      minFyStartYm: prevRollups.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
      parityByFy: prevRollups.salaryParityByFy || null,
    });
    const { mapped: mappedLiveRules } = mapSalaryIncreaseRulesToEmployees({
      rules: cleanedRules,
      targetFyStartYm: "",
      sourceEmployeesById: sourceById,
      sourceEmployeesByRow: sourceByRow,
      targetEmployees: liveEmployees,
      aliases,
      convertEquivToFte: !isSourceParityFy,
      newIds: false,
    });
    if (mappedLiveRules.length > 0) {
      const prevSalRollups =
        liveNbRes?.data?.salaries_rollups && typeof liveNbRes.data.salaries_rollups === "object"
          ? JSON.parse(JSON.stringify(liveNbRes.data.salaries_rollups))
          : {};
      const existingLiveRules = Array.isArray(prevSalRollups.salaryIncreaseRules)
        ? [...prevSalRollups.salaryIncreaseRules]
        : [];
      const sigFor = (r) =>
        `${r.scope}|${normalizeBudgetCategoryName(r.employeeName)}|${r.effectiveDate}|${r.adjustmentType}|${round2(r.value)}|${String(r.label || "").trim().toLowerCase()}`;
      const existingBySig = new Map(existingLiveRules.map((r, i) => [sigFor(r), i]));
      for (const mr of mappedLiveRules) {
        const s = sigFor(mr);
        if (existingBySig.has(s)) {
          existingLiveRules[existingBySig.get(s)] = { ...existingLiveRules[existingBySig.get(s)], ...mr, id: existingLiveRules[existingBySig.get(s)].id || mr.id };
        } else {
          existingBySig.set(s, existingLiveRules.length);
          existingLiveRules.push({ ...mr, id: crypto.randomUUID(), sortOrder: existingLiveRules.length });
        }
      }
      const nextSalRollups = { ...prevSalRollups, salaryIncreaseRules: existingLiveRules };
      if (liveNbRes?.data?.id) {
        await supabase
          .from("pulse_nb_to_find")
          .update({ salaries_rollups: nextSalRollups, updated_at: new Date().toISOString() })
          .eq("id", liveNbRes.data.id)
          .eq("client_id", sbCtx.clientId);
      }
      await syncLiveSalaryIncreaseRulesToEmployees_({
        supabase,
        sbCtx,
        employees: liveEmployees,
        rules: existingLiveRules,
        ymLookups,
        tki,
      });
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
        deferComparisonRecompute: true,
      });
      const { invalidateSalariesCache } = await import("./salariesService.js");
      await invalidateSalariesCache(cleanMasterId, cleanClientId, { skipRecomputeFlush: true });
      liveAppliedRulesCount = mappedLiveRules.length;
    }
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Salary Increases Updated",
    summary: `Saved ${cleanedRules.length} planned salary increase rule(s)`,
    details: { ruleCount: cleanedRules.length, liveAppliedRulesCount, userEmail },
  }).catch(() => {});

  return {
    success: true,
    liveAppliedRulesCount,
    ...rebuilt,
  };
}

/**
 * Previews pulling planned salary increase rules from live Salaries (`salaries_rollups.salaryIncreaseRules`)
 * into Budget, matching employees by normalized name and converting FTE salary adjustments using live FTE.
 */
export async function previewPullLiveSalaryIncreaseRules({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [nbRes, empRes, budItems, ymLookups] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("salaries_rollups, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    supabase
      .from("pulse_employees")
      .select("id, sheet_row_num, employee_name, fte_salary, fte, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true })
      .range(0, 999),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
  ]);
  if (nbRes.error) throw new Error(`Failed loading live salary increase rules: ${nbRes.error.message}`);
  if (empRes.error) throw new Error(`Failed loading live employees: ${empRes.error.message}`);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, nbRes.data?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedBudItems = filterBudgetRowsForFy_(budItems, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const rawRules = Array.isArray(nbRes.data?.salaries_rollups?.salaryIncreaseRules)
    ? nbRes.data.salaries_rollups.salaryIncreaseRules
    : [];

  const liveById = new Map();
  const liveByRow = new Map();
  for (const e of empRes.data || []) {
    if (e?.raw_scalars?._isSystemCommissionRow) continue;
    if (e?.id) liveById.set(String(e.id), e);
    const rn = Number(e?.sheet_row_num);
    if (Number.isInteger(rn)) liveByRow.set(rn, e);
  }

  const budgetByNormName = new Map();
  for (const b of scopedBudItems || []) {
    const rn = Number(b?.sheet_row_num);
    if (!(b?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112))) continue;
    const nm = String(b?.name || "").trim();
    if (!nm) continue;
    const norm = normalizeBudgetCategoryName(nm);
    if (norm && !budgetByNormName.has(norm)) budgetByNormName.set(norm, b);
  }

  const isTargetParityFy = isBudgetSalaryParityFy(fyCtx.fyStartYm, {
    minFyStartYm: nbRes.data?.budget_rollups?.salaryParityMinFyStartYm,
    parityByFy: nbRes.data?.budget_rollups?.salaryParityByFy,
  });

  const sourceRules = rawRules.map((r, idx) => {
    const scope = String(r?.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r?.adjustmentType || "pct").trim().toLowerCase();
    const rawVal = Number(r?.value) || 0;
    const baseRule = {
      sourceRuleId: r?.id || `live_rule_${idx}`,
      scope,
      adjustmentType,
      value: rawVal,
      originalValue: rawVal,
      effectiveDate: String(r?.effectiveDate || "").trim(),
      label: String(r?.label || "").trim(),
      enabled: r?.enabled !== false,
      canPull: true,
      reason: "",
      conversionNote: "",
      employeeId: null,
      sheetRow: null,
      employeeName: "",
      excludedEmployeeIds: [],
      excludedSheetRows: [],
      excludedEmployeeNames: [],
      unmatchedExclusions: [],
    };

    if (scope === "employee") {
      const liveEmp =
        (r?.employeeId && liveById.get(String(r.employeeId))) ||
        (Number.isInteger(Number(r?.sheetRow)) && liveByRow.get(Number(r.sheetRow))) ||
        null;
      const srcName = String(liveEmp?.employee_name || r?.employeeName || "").trim();
      const budMatch = srcName ? budgetByNormName.get(normalizeBudgetCategoryName(srcName)) || null : null;
      if (!budMatch) {
        return {
          ...baseRule,
          employeeName: srcName || "Unknown employee",
          canPull: false,
          reason: "Employee not found in budget",
        };
      }
      const fte =
        liveEmp && liveEmp.fte !== null && liveEmp.fte !== undefined && liveEmp.fte !== ""
          ? Number(liveEmp.fte)
          : 1;
      let convertedValue = rawVal;
      let conversionNote = "";
      if (
        !isTargetParityFy &&
        (adjustmentType === "fixed" || adjustmentType === "target_salary") &&
        Number.isFinite(fte) &&
        fte > 0 &&
        Math.abs(fte - 1) > 1e-6
      ) {
        convertedValue = round2(rawVal * fte);
        conversionNote = `Converted from FTE salary using ${fte.toFixed(2)} FTE`;
      }
      return {
        ...baseRule,
        employeeId: budMatch.id,
        sheetRow: budMatch.sheet_row_num != null ? Number(budMatch.sheet_row_num) : null,
        employeeName: String(budMatch.name || srcName).trim(),
        value: convertedValue,
        conversionNote,
      };
    }

    const exclIds = [];
    const exclRows = [];
    const exclNames = [];
    const unmatchedExcl = [];
    const seenExclNames = new Set();

    const tryMapExclusion = (liveEmp, fallbackName = "") => {
      const nm = String(liveEmp?.employee_name || fallbackName || "").trim();
      if (!nm) return;
      const norm = normalizeBudgetCategoryName(nm);
      if (seenExclNames.has(norm)) return;
      seenExclNames.add(norm);
      const budMatch = budgetByNormName.get(norm) || null;
      if (budMatch) {
        if (budMatch.id) exclIds.push(budMatch.id);
        if (budMatch.sheet_row_num != null && Number.isInteger(Number(budMatch.sheet_row_num))) {
          exclRows.push(Number(budMatch.sheet_row_num));
        }
        exclNames.push(String(budMatch.name || nm).trim());
      } else {
        unmatchedExcl.push(nm);
      }
    };

    for (const eid of Array.isArray(r?.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
      tryMapExclusion(liveById.get(String(eid)));
    }
    for (const sr of Array.isArray(r?.excludedSheetRows) ? r.excludedSheetRows : []) {
      tryMapExclusion(liveByRow.get(Number(sr)));
    }
    for (const nm of Array.isArray(r?.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
      tryMapExclusion(null, nm);
    }

    return {
      ...baseRule,
      excludedEmployeeIds: [...new Set(exclIds)],
      excludedSheetRows: [...new Set(exclRows)],
      excludedEmployeeNames: exclNames,
      unmatchedExclusions: unmatchedExcl,
    };
  });

  return {
    success: true,
    sourceRules,
    totalSourceCount: rawRules.length,
  };
}

/**
 * Previews pulling the latest employee roster from `pulse_employees` (Salaries screen)
 * into Budget rows 58..112 without modifying Dividends.
 */
export async function previewPullLatestEmployees({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [tki, empRes, budItems, ymLookups, perFyCtx] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    supabase
      .from("pulse_employees")
      .select("id, sheet_row_num, sort_order, employee_name, fte_salary, fte, pension_pct, start_date, end_date, delivery_pct, raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .order("sheet_row_num", { ascending: true })
      .range(0, 999),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  if (empRes.error) throw new Error(`Failed loading Salaries roster: ${empRes.error.message}`);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;
  const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: 3 }) : null;
  const fyStartMonth = cal?.months?.[fyIdx * 12] || null;
  const fyStartSerial = fyStartMonth?.startSerial ?? null;
  const fyStartDateFormatted = fyStartSerial ? formatBudgetDateDMmmYy(fyStartSerial) : "";
  const fyLabel = resolveBudgetFyLabel_(fyIdx, { cal, fyStartYm: fyCtx.fyStartYm });
  const taxTable = extractPayrollTaxTable(tki?.payroll_tax_tables);

  const budgetSalaryItems = filterBudgetRowsForFy_(budItems, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  })
    .filter((b) => String(b.name || "").trim() !== "" || Number(b.equiv_salary) > 0)
    .sort((a, b) => (Number(a.sheet_row_num) || 999) - (Number(b.sheet_row_num) || 999));

  const unmatchedBudgetRows = [...budgetSalaryItems];
  const takeBudgetMatch = (empName) => {
    const norm = normalizeBudgetCategoryName(empName);
    const idx = unmatchedBudgetRows.findIndex((b) => normalizeBudgetCategoryName(b.name) === norm);
    if (idx === -1) return null;
    return unmatchedBudgetRows.splice(idx, 1)[0];
  };

  const matched = [];
  const newFromSalaries = [];
  const actualEmployees = [];

  for (const emp of empRes.data || []) {
    if (emp?.raw_scalars?._isSystemCommissionRow) continue;
    const name = String(emp.employee_name || "").trim();
    if (!name || name.toLowerCase() === "hide") continue;

    const fteSalary = round2(Number(emp.fte_salary) || 0);
    const fte = emp.fte !== null && emp.fte !== undefined && emp.fte !== "" ? Number(emp.fte) : 1;
    const equivSalary = round2(fteSalary * fte);
    const pensionOptIn = parsePensionOptInFlag(emp.pension_pct, true);
    const startDate = formatBudgetDateDMmmYy(emp.start_date || tki?.fy_start_date || "");
    const endDate = formatBudgetDateDMmmYy(emp.end_date || "");
    const delFrac = parseDeliveryFraction_(emp.delivery_pct, 0);
    const deliveryPct = round2(delFrac * 100);

    const endSerial = parseBudgetDateToSerial(endDate);
    const isHistoricalLeaver = Boolean(endSerial !== null && fyStartSerial !== null && endSerial < fyStartSerial);

    actualEmployees.push({
      employeeId: emp.id,
      name,
      fteSalary,
      fte,
      pensionOptIn,
      equivSalary,
      startDate,
      endDate,
      deliveryPct,
      isHistoricalLeaver,
    });

    const budMatch = takeBudgetMatch(name);
    if (budMatch) {
      const curFields = resolveBudgetSalaryFields(budMatch);
      const curSalary = round2(curFields.equivSalary);
      const curFteSalary = round2(curFields.fteSalary);
      const curFte = curFields.fte;
      const curPension = curFields.hasPension;
      const curStart = formatBudgetDateDMmmYy(budMatch.start_date || "");
      const curEnd = formatBudgetDateDMmmYy(budMatch.end_date || "");
      const curDel = round2(parseDeliveryFraction_(budMatch.delivery_pct, 0) * 100);
      const diffs = {
        equivSalary: Math.abs(curSalary - equivSalary) > 0.005,
        fteSalary: Math.abs(curFteSalary - fteSalary) > 0.005,
        fte: Math.abs(curFte - fte) > 0.001,
        pensionOptIn: curPension !== pensionOptIn,
        startDate: curStart !== startDate,
        endDate: curEnd !== endDate,
        deliveryPct: Math.abs(curDel - deliveryPct) > 0.01,
      };
      matched.push({
        employeeId: emp.id,
        budgetItemUuid: budMatch.id || null,
        sheetRow: Number(budMatch.sheet_row_num),
        name,
        isHistoricalLeaver,
        hasChanges: Object.values(diffs).some(Boolean),
        diffs,
        current: {
          equivSalary: curSalary,
          fteSalary: curFteSalary,
          fte: curFte,
          pensionOptIn: curPension,
          startDate: curStart,
          endDate: curEnd,
          deliveryPct: curDel,
        },
        latest: {
          equivSalary,
          fteSalary,
          fte,
          pensionOptIn,
          startDate,
          endDate,
          deliveryPct,
        },
      });
    } else {
      newFromSalaries.push({
        employeeId: emp.id,
        name,
        isHistoricalLeaver,
        equivSalary,
        fteSalary,
        fte,
        pensionOptIn,
        startDate,
        endDate,
        deliveryPct,
      });
    }
  }

  const budgetOnly = unmatchedBudgetRows.map((b) => {
    const curFields = resolveBudgetSalaryFields(b);
    return {
      budgetItemId: b.id,
      budgetItemUuid: b.id || null,
      sheetRow: Number(b.sheet_row_num),
      name: String(b.name || "").trim(),
      equivSalary: round2(curFields.equivSalary),
      fteSalary: round2(curFields.fteSalary),
      fte: curFields.fte,
      pensionOptIn: curFields.hasPension,
      startDate: formatBudgetDateDMmmYy(b.start_date || ""),
      endDate: formatBudgetDateDMmmYy(b.end_date || ""),
      deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
    };
  });

  actualEmployees.sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
  );

  return {
    success: true,
    fyLabel,
    fyStartDate: fyStartDateFormatted,
    taxTable,
    matched,
    newFromSalaries,
    budgetOnly,
    actualEmployees,
    currentBudgetEmployeeCount: budgetSalaryItems.length,
  };
}

/**
 * Applies user-confirmed employee updates, additions, and optional removals to Budget rows 58..112.
 * When `overwriteAll` is true, replaces all existing budget salary entries with `additions`.
 * Never modifies Dividends (row 119).
 */
export async function applyPullLatestEmployees({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
  overwriteAll = false,
  updates = [],
  additions = [],
  removeSheetRows = [],
  removeBudgetItemUuids = [],
  userEmail = "",
}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx, paritySchema] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
  ]);
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: selectedFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: true,
  });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byId = new Map();
  const byRow = new Map();
  for (const r of scopedSalaryRows) {
    if (r?.id) byId.set(r.id, r);
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
  }

  const removeSet = new Set(
    (removeSheetRows || [])
      .map((r) => parseInt(r, 10))
      .filter((r) => Number.isInteger(r) && r >= 58 && r <= 112)
  );
  const removeUuidSet = new Set(
    (removeBudgetItemUuids || [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  const toDeleteIds = [];
  const toDeleteSet = new Set();
  for (const uid of removeUuidSet) {
    const ex = byId.get(uid);
    if (ex?.id && ex.section === "salary" && !toDeleteSet.has(ex.id)) {
      toDeleteSet.add(ex.id);
      toDeleteIds.push(ex.id);
      const rn = Number(ex.sheet_row_num);
      if (Number.isInteger(rn)) byRow.delete(rn);
    }
  }
  for (const rn of removeSet) {
    const ex = byRow.get(rn);
    if (ex?.id && !toDeleteSet.has(ex.id)) {
      toDeleteSet.add(ex.id);
      toDeleteIds.push(ex.id);
      byRow.delete(rn);
    }
  }

  const toUpdate = [];
  const toInsert = [];

  const applySalaryFields = (existing, rowNum, itemData) => {
    const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(existing || {}, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });

    const cleanName = sanitizeFormulaInput(String(itemData.name || "").trim());
    const hasExplicitFte = itemData.fte !== undefined && itemData.fte !== null && itemData.fte !== "";
    const parsedFte = hasExplicitFte ? Number(itemData.fte) : NaN;
    const fte = Number.isFinite(parsedFte) && parsedFte > 0 ? Math.round(parsedFte * 10000) / 10000 : 1;
    const hasExplicitFteSalary =
      itemData.fteSalary !== undefined && itemData.fteSalary !== null && itemData.fteSalary !== "";
    const fteSalary = hasExplicitFteSalary
      ? round2(Number(itemData.fteSalary) || 0)
      : round2((Number(itemData.equivSalary) || 0) / fte);
    const equivSalary = hasExplicitFteSalary || hasExplicitFte
      ? round2(fteSalary * fte)
      : round2(Number(itemData.equivSalary) || 0);
    const pensionOptIn = parsePensionOptInFlag(itemData.pensionOptIn, true);
    rawScalars._fteSalary = fteSalary;
    rawScalars._fte = fte;
    rawScalars._pensionOptIn = pensionOptIn;
    const startFormatted = itemData.startDate ? formatBudgetDateDMmmYy(itemData.startDate) : "";
    const endFormatted = itemData.endDate ? formatBudgetDateDMmmYy(itemData.endDate) : "";
    const delFrac = Math.max(0, Math.min(1, (Number(itemData.deliveryPct) || 0) / 100));
    const delPctStr = `${round2(delFrac * 100)}%`;

    const r0 = rowNum - 1;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, cleanName);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, equivSalary);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, delPctStr);

    // Clear stale cached template-formula monthly values while preserving explicit static actuals
    const colsToClear = perFyEnabled ? fyCtx.monthCols : MONTHLY_36_COLS;
    for (const mc of colsToClear) {
      const mk = String(mc);
      const fStr = customFormulas[mk];
      const isStaticOverride = customFormulas[`fg:${mk}`] === "";
      if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
        delete monthlyValues[mk];
      }
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas || {},
        field_notes: existing?.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });

    return {
      section: "salary",
      sort_order: rowNum,
      sheet_row_num: rowNum,
      ...(perFyEnabled && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
      name: stripSheetTextEscape(cleanName),
      equiv_salary: equivSalary,
      ...(salaryParitySchemaReady ? { fte_salary: fteSalary, fte, pension_opt_in: pensionOptIn } : {}),
      start_date: startFormatted,
      end_date: endFormatted,
      delivery_pct: delFrac,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        existing?.monthly_ym_values,
        convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };
  };

  if (overwriteAll === true) {
    const cleanAdditions = (additions || []).filter((a) => a && String(a.name || "").trim());
    if (cleanAdditions.length > 55) {
      throw new Error(
        `Budget supports up to 55 employee entries (attempting to import ${cleanAdditions.length}).`
      );
    }

    const existingSalaryRows = scopedSalaryRows;
    const prevById = new Map();
    const prevByRow = new Map();
    for (const ex of existingSalaryRows) {
      if (ex?.id) prevById.set(String(ex.id), ex);
      const rn = Number(ex?.sheet_row_num);
      if (Number.isInteger(rn) && rn >= 58 && rn <= 112 && !prevByRow.has(rn)) {
        prevByRow.set(rn, ex);
      }
    }

    const existingSalaryIds = existingSalaryRows.map((r) => r.id).filter(Boolean);
    if (existingSalaryIds.length > 0) {
      const { error: delAllErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", existingSalaryIds);
      if (delAllErr) {
        throw new Error(`Failed clearing existing budget salary entries: ${delAllErr.message}`);
      }
    }

    const toInsertOverwrite = [];
    const newEmpByNormName = new Map();
    for (let i = 0; i < cleanAdditions.length; i++) {
      const rowNum = 58 + i;
      const newId = crypto.randomUUID();
      const patch = applySalaryFields(null, rowNum, cleanAdditions[i]);
      toInsertOverwrite.push({
        id: newId,
        ...buildEmptyBudgetRowPayload(sbCtx, rowNum, "salary", perFyEnabled ? fyCtx.fyStartYm : null),
        ...patch,
      });
      const normName = normalizeBudgetCategoryName(patch.name);
      if (normName && !newEmpByNormName.has(normName)) {
        newEmpByNormName.set(normName, {
          id: newId,
          sheetRow: rowNum,
          name: patch.name,
        });
      }
    }

    if (toInsertOverwrite.length > 0) {
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toInsert: toInsertOverwrite,
        toUpdate: [],
      });
    }

    // Remap or prune budget_rollups.salaryIncreaseRules and stale _salaryRuleCells against the fresh employee roster
    const { data: nbRow, error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .select("id, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (
      !nbErr &&
      nbRow?.id &&
      (Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules) ||
        (nbRow.budget_rollups?._salaryRuleCells && typeof nbRow.budget_rollups._salaryRuleCells === "object"))
    ) {
      const prevRules = Array.isArray(nbRow.budget_rollups.salaryIncreaseRules)
        ? nbRow.budget_rollups.salaryIncreaseRules
        : [];
      const nextRules = [];
      for (const r of prevRules) {
        if (!r || typeof r !== "object") continue;
        if (perFyEnabled && fyCtx.fyStartYm && String(r.fyStartYm || "").trim() !== fyCtx.fyStartYm) {
          nextRules.push(r);
          continue;
        }
        if (r.scope !== "all") {
          const matchedPrev =
            (r.employeeId && prevById.get(String(r.employeeId))) ||
            (Number.isInteger(Number(r.sheetRow)) && prevByRow.get(Number(r.sheetRow))) ||
            null;
          const resolvedName = String(r.employeeName || matchedPrev?.name || "").trim();
          const newTarget = resolvedName
            ? newEmpByNormName.get(normalizeBudgetCategoryName(resolvedName)) || null
            : null;
          if (!newTarget) continue;
          nextRules.push({
            ...r,
            employeeId: newTarget.id,
            sheetRow: newTarget.sheetRow,
            employeeName: newTarget.name,
          });
        } else {
          const candidateNames = new Set();
          for (const eid of Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
            const p = prevById.get(String(eid));
            if (p?.name) candidateNames.add(String(p.name).trim());
          }
          for (const sr of Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : []) {
            const p = prevByRow.get(Number(sr));
            if (p?.name) candidateNames.add(String(p.name).trim());
          }
          for (const nm of Array.isArray(r.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
            if (String(nm || "").trim()) candidateNames.add(String(nm).trim());
          }
          const nextExclIds = [];
          const nextExclRows = [];
          const nextExclNames = [];
          for (const nm of candidateNames) {
            const target = newEmpByNormName.get(normalizeBudgetCategoryName(nm));
            if (target) {
              if (!nextExclIds.includes(target.id)) nextExclIds.push(target.id);
              if (!nextExclRows.includes(target.sheetRow)) nextExclRows.push(target.sheetRow);
              if (!nextExclNames.includes(target.name)) nextExclNames.push(target.name);
            }
          }
          nextRules.push({
            ...r,
            excludedEmployeeIds: nextExclIds,
            excludedSheetRows: nextExclRows,
            excludedEmployeeNames: nextExclNames,
          });
        }
      }
      const prunedCells = pruneBudgetSalaryRuleCells_(nbRow.budget_rollups, {
        monthCols: perFyEnabled ? fyCtx.monthCols : null,
      });
      if (JSON.stringify(nextRules) !== JSON.stringify(prevRules) || prunedCells.changed) {
        const nextRollups = {
          ...nbRow.budget_rollups,
          salaryIncreaseRules: nextRules,
          ...(prunedCells.changed
            ? {
                _salaryRuleCells: prunedCells.nextRuleCells,
                _prevSalaryRuleCells: prunedCells.nextPrevRuleCells,
              }
            : {}),
        };
        await supabase
          .from("pulse_nb_to_find")
          .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
          .eq("id", nbRow.id)
          .eq("client_id", sbCtx.clientId);
      }
    }

    await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
      tabName: "Budget",
      minRow0: 57,
      maxRow0: 111,
      reason: "budget_salary_overwrite_all",
    });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });

    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Employees Overwritten",
      summary: `Replaced all ${existingSalaryRows.length} budget employee(s) with ${cleanAdditions.length} actual employee(s)`,
      details: { removed: existingSalaryRows.length, added: cleanAdditions.length, overwriteAll: true, userEmail },
    }).catch(() => {});

    return {
      success: true,
      overwriteAll: true,
      updatedCount: 0,
      addedCount: cleanAdditions.length,
      removedCount: existingSalaryRows.length,
      ...rebuilt,
    };
  }

  for (const upd of updates || []) {
    const rn = parseInt(upd?.sheetRow, 10);
    const ex =
      (upd?.budgetItemUuid ? byId.get(String(upd.budgetItemUuid).trim()) : null) ||
      (Number.isInteger(rn) && rn >= 58 && rn <= 112 ? byRow.get(rn) : null);
    if (!ex || toDeleteSet.has(ex.id)) continue;
    const effRn = Number.isInteger(Number(ex.sheet_row_num)) ? Number(ex.sheet_row_num) : null;
    if (effRn !== null && removeSet.has(effRn)) continue;
    const patch = applySalaryFields(ex, effRn, upd);
    toUpdate.push({ id: ex.id, patch });
  }

  const freeSlots = [];
  for (let rn = 58; rn <= 112; rn++) {
    const ex = byRow.get(rn);
    if (!ex || (!String(ex.name || "").trim() && (Number(ex.equiv_salary) || 0) === 0)) {
      freeSlots.push({ rowNum: rn, existing: ex || null });
    }
  }

  const cleanAdditions = (additions || []).filter((a) => a && String(a.name || "").trim());
  if (cleanAdditions.length > freeSlots.length) {
    throw new Error(
      `Only ${freeSlots.length} empty salary slot(s) remaining in Budget (need ${cleanAdditions.length}).`
    );
  }

  for (let i = 0; i < cleanAdditions.length; i++) {
    const slot = freeSlots[i];
    const patch = applySalaryFields(slot.existing, slot.rowNum, cleanAdditions[i]);
    if (slot.existing?.id) {
      toUpdate.push({ id: slot.existing.id, patch });
    } else {
      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, slot.rowNum, "salary", perFyEnabled ? fyCtx.fyStartYm : null),
        ...patch,
      });
    }
  }

  if (toDeleteIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", toDeleteIds);
    if (delErr) throw new Error(`Failed removing budget salary entries: ${delErr.message}`);
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employees Synced",
    summary: `Synced latest employees (${updates.length} updated, ${cleanAdditions.length} added, ${toDeleteIds.length} removed)`,
    details: { updated: updates.length, added: cleanAdditions.length, removed: toDeleteIds.length, userEmail },
  }).catch(() => {});

  return {
    success: true,
    updatedCount: updates.length,
    addedCount: cleanAdditions.length,
    removedCount: toDeleteIds.length,
    ...rebuilt,
  };
}

/**
 * Previews pulling current Expenses screen categories and monthly amounts
 * for the selected budget FY.
 */
export async function previewPullCurrentExpenses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx, cleanClientId } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [expData, budItems, ymLookups, perFyCtx, tki] = await Promise.all([
    fetchExpensesData(sbCtx.clientName || clientName || "Client", cleanClientId, true),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;
  const fyCfg = expData?.fyConfigs?.[fyIdx] || expData?.fyConfigs?.[0] || null;
  if (!fyCfg) {
    throw new Error("Could not resolve financial year columns from Expenses.");
  }

  const scopedExpenseRows = filterBudgetRowsForFy_(budItems, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((b) => !isSystemBudgetCommissionExpenseItem(b));
  const targetCommByFy = normalizeBudgetCommissionsByFy(perFyCtx?.nbRow?.budget_rollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(targetCommByFy[fyCtx.fyStartYm]?.enabled);
  const budgetByNorm = new Map();
  const budgetExpenseRows = scopedExpenseRows.filter((b) => String(b.name || "").trim());
  for (const b of budgetExpenseRows) {
    const norm = normalizeBudgetCategoryName(b.name);
    if (norm && !budgetByNorm.has(norm)) budgetByNorm.set(norm, b);
  }

  const effectiveFyCfg = {
    ...fyCfg,
    fyStartYm: String(fyCfg.fyStartYm || fyCfg.monthCols?.[0]?.isoMonth || fyCtx.fyStartYm || "").trim(),
  };
  const items = [];
  for (const exp of expData?.expenses || []) {
    if (!exp?.isPopulated || exp.isSystemRow) continue;
    const rn = Number(exp.sheetRow);
    if (Number.isInteger(rn) && (rn < 126 || rn > 224)) continue;
    const name = String(exp.category || "").trim();
    if (!name || /^recharged expenses/i.test(name) || isSystemManagedCommissionExpenseLabel(name) || name.toLowerCase() === "hide") continue;
    if (!evaluatePmaExpenseFyRelevance(exp, effectiveFyCfg).isRelevant) continue;

    const delPct = round2(parseDeliveryFraction_(exp.deliveryPct, exp.isDelivery ? 1 : 0) * 100);
    const months = exp.fyData?.[fyCfg.id]?.months || [];
    const monthlyValues = Array.from({ length: 12 }, (_, mIdx) => {
      const v = months[mIdx]?.value;
      return round2(parseNumericOrDefault_(v, 0));
    });
    const annualTotal = round2(monthlyValues.reduce((s, n) => s + n, 0));

    const matched = budgetByNorm.get(normalizeBudgetCategoryName(name)) || null;
    const existingMonthly = matched
      ? (() => {
          const mv = resolveSemanticMonthlyColMap_(matched, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
          const startCol = fyIdx === 0 ? 6 : fyIdx === 1 ? 21 : 36;
          return Array.from({ length: 12 }, (_, mIdx) => round2(parseNumericOrDefault_(mv[String(startCol + mIdx)], 0)));
        })()
      : new Array(12).fill(0);

    items.push({
      name,
      deliveryPct: delPct,
      isDelivery: delPct > 0,
      monthlyValues,
      annualTotal,
      matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
      existingMonthlyValues: existingMonthly,
      isNew: !matched,
      isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
    });
  }

  const pulledNormSet = new Set(items.map((it) => normalizeBudgetCategoryName(it.name)).filter(Boolean));
  const targetStartCol = fyIdx === 0 ? 6 : fyIdx === 1 ? 21 : 36;
  const unlistedWithBudget = [];
  const unnamedWithBudget = [];
  for (const b of scopedExpenseRows) {
    const rn = Number(b.sheet_row_num);
    const bName = String(b.name || "").trim();
    const mv = resolveSemanticMonthlyColMap_(b, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let curAnnualTotal = 0;
    let hasTargetNonZero = false;
    for (let m = 0; m < 12; m++) {
      const val = parseNumericOrDefault_(mv[String(targetStartCol + m)], 0);
      curAnnualTotal += val;
      if (Math.abs(val) > 0.005) hasTargetNonZero = true;
    }
    if (!bName) {
      if (hasTargetNonZero) {
        unnamedWithBudget.push({
          sheetRow: Number.isInteger(rn) ? rn : null,
          currentAnnualTotal: round2(curAnnualTotal),
          deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
        });
      }
      continue;
    }
    const norm = normalizeBudgetCategoryName(bName);
    if (!norm || pulledNormSet.has(norm)) continue;
    const otherFyActive = perFyEnabled ? false : hasOtherFyBudgetActivity_(b, fyIdx, ymLookups);
    if (hasTargetNonZero || !otherFyActive) {
      unlistedWithBudget.push({
        name: bName,
        currentAnnualTotal: round2(curAnnualTotal),
        hasOtherFyActivity: otherFyActive,
        willRemove: !otherFyActive,
      });
    }
  }

  const allExpsList = expData?.expenses || [];
  const row225Exp = allExpsList.find(
    (e) =>
      Number(e?.sheetRow) === 225 ||
      /^recharged expenses\s*\(forecast\)$/i.test(String(e?.category || "").trim())
  );
  const row226Exp = allExpsList.find(
    (e) =>
      Number(e?.sheetRow) === 226 ||
      /^recharged expenses recovery$/i.test(String(e?.category || "").trim())
  );
  const rechargedMonthlyAmounts = Array.from({ length: 12 }, (_, mIdx) => {
    const r225 = parseNumericOrDefault_(row225Exp?.fyData?.[fyCfg.id]?.months?.[mIdx]?.value, 0);
    const r226 = parseNumericOrDefault_(row226Exp?.fyData?.[fyCfg.id]?.months?.[mIdx]?.value, 0);
    return round2(-(r225 + r226));
  });
  const rechargedAnnualTotal = round2(
    Math.max(
      0,
      rechargedMonthlyAmounts.reduce((s, n) => s + n, 0)
    )
  );
  const curSectionMeta = resolveRechargedSectionMeta_(tki, {
    useGpMethod: expData?.useGpMethod,
    rechargedDeliveryPct:
      row226Exp !== undefined
        ? row226Exp.isDelivery
          ? 100
          : 0
        : expData?.rechargedDeliveryPct,
  });

  return {
    success: true,
    fyLabel: formatCleanFyLabel(fyCfg.label, `FY${fyIdx + 1}`),
    targetFyHasBudgetCommissions,
    monthLabels: (fyCfg.monthCols || []).map((m) => m.label),
    items,
    unlistedWithBudget,
    unnamedWithBudget,
    rechargedRecovery: {
      monthlyAmounts: rechargedMonthlyAmounts,
      annualTotal: rechargedAnnualTotal,
      completedTotal: rechargedAnnualTotal,
      fullYearTotal: rechargedAnnualTotal,
      rechargedDeliveryPct: curSectionMeta.rechargedDeliveryPct,
      section: curSectionMeta.section,
      useGpMethod: curSectionMeta.useGpMethod,
      source: rechargedAnnualTotal > 0.005 ? "outgoings_recovery" : "none",
    },
  };
}

function buildExcludedPlCategorySet(tki) {
  const accMap = tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? tki.accounting_category_mappings
    : {};
  const excluded = new Set();
  for (const key of [
    "revenue",
    "cosStaffCosts",
    "nonCosStaffCosts",
    "corporationTax",
    "nonOperatingIncome",
    "nonOperatingExpenses",
    "ignore",
  ]) {
    for (const c of Array.isArray(accMap[key]) ? accMap[key] : []) {
      const norm = normalizeBudgetCategoryName(c);
      if (norm) excluded.add(norm);
    }
  }
  for (const c of Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : []) {
    const norm = normalizeBudgetCategoryName(c);
    if (norm) excluded.add(norm);
  }
  for (const c of Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : []) {
    const norm = normalizeBudgetCategoryName(c);
    if (norm) excluded.add(norm);
  }
  const cosOtherSet = new Set(
    (Array.isArray(accMap.otherCostOfSale) ? accMap.otherCostOfSale : [])
      .map(normalizeBudgetCategoryName)
      .filter(Boolean)
  );
  return { excluded, cosOtherSet };
}

/**
 * Previews categories actually used over the previous FY (Year 0 P&L when building FY1,
 * or prior FY Expenses + P&L when building FY2/FY3), returning totals & completed month count.
 */
export async function previewPullPrevFyActualExpenses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [tki, connCfg, budItems, ymLookups, perFyCtx] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budItems, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  const fyIdx = fyCtx.cleanFyIdx;

  const { excluded, cosOtherSet } = buildExcludedPlCategorySet(tki);

  const scopedExpenseRows = filterBudgetRowsForFy_(budItems, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((b) => !isSystemBudgetCommissionExpenseItem(b));
  const targetCommByFy = normalizeBudgetCommissionsByFy(perFyCtx?.nbRow?.budget_rollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(targetCommByFy[fyCtx.fyStartYm]?.enabled);
  const budgetByNorm = new Map();
  for (const b of scopedExpenseRows) {
    if (String(b.name || "").trim()) {
      const norm = normalizeBudgetCategoryName(b.name);
      if (norm && !budgetByNorm.has(norm)) budgetByNorm.set(norm, b);
    }
  }

  const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: 3 }) : null;
  const targetEndYear = cal?.months?.[fyIdx * 12 + 11]?.year ?? null;
  const targetFyLabel = targetEndYear ? `FY${String(targetEndYear).slice(-2)}` : `FY${fyIdx + 1}`;
  let prevFyLabel = "";
  let sourceDescription = "";
  let monthLabels = [];
  let completedMonthCount = 12;
  const rawCategories = [];
  const sectionMeta = resolveRechargedSectionMeta_(tki);
  let rechargedMonthly = new Array(12).fill(0);
  let rechargedSource = "none";
  let rechargedCompletedTotal = 0;
  let rechargedFullYearTotal = 0;

  if (fyIdx === 0) {
    // Year 0 P&L actuals
    const { data: y0Lines, error: y0Err } = await supabase
      .from("accounting_pl_lines")
      .select("account_name, row_kind, section, monthly_amounts, sort_order")
      .eq("client_id", sbCtx.clientId)
      .eq("source_tab", "Year0PLFromApp")
      .order("sort_order", { ascending: true })
      .range(0, 1999);
    if (y0Err) throw new Error(`Failed loading Year 0 P&L data: ${y0Err.message}`);

    const rawHdrs = Array.isArray(connCfg?.year0_pl_headers) ? connCfg.year0_pl_headers.slice(1, 13) : [];
    monthLabels = rawHdrs.map((h, i) => String(h || `M${i + 1}`));
    if (monthLabels.length === 0 && tki?.fy_start_date) {
      const fy1Start = cal?.months?.[0];
      if (fy1Start) {
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        for (let i = 0; i < 12; i++) {
          const d = new Date(Date.UTC(fy1Start.year - 1, fy1Start.month1 - 1 + i, 1));
          monthLabels.push(`${months[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`);
        }
      }
    }
    while (monthLabels.length < 12) monthLabels.push(`M${monthLabels.length + 1}`);

    const allRows = y0Lines || [];
    const activeColIndices = [];
    for (let m = 0; m < 12; m++) {
      const hasActivity = allRows.some((r) => {
        if (r.row_kind !== "account") return false;
        const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
        return Math.abs(parseNumericOrDefault_(arr[m], 0)) > 0.005;
      });
      if (hasActivity) activeColIndices.push(m);
    }
    const effectiveActiveCols =
      activeColIndices.length > 0 ? activeColIndices : Array.from({ length: 12 }, (_, m) => m);
    completedMonthCount = effectiveActiveCols.length;
    const y0EndYear = cal?.months?.[11]?.year ? cal.months[11].year - 1 : null;
    prevFyLabel = y0EndYear ? `FY${String(y0EndYear).slice(-2)}` : "Previous FY";
    sourceDescription = `${prevFyLabel} P&L actuals (${completedMonthCount} of 12 months)`;

    for (const r of allRows) {
      if (r.row_kind !== "account") continue;
      const name = String(r.account_name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || excluded.has(norm) || /^total\b/i.test(name)) continue;
      if (isNonExpensePlSection_(r.section, name) && !cosOtherSet.has(norm) && !budgetByNorm.has(norm)) {
        continue;
      }

      const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
      const monthlyBreakdown = Array.from({ length: 12 }, (_, m) => round2(parseNumericOrDefault_(arr[m], 0)));
      const completedTotal = round2(
        effectiveActiveCols.reduce((s, m) => s + (monthlyBreakdown[m] || 0), 0)
      );
      const fullYearTotal = round2(monthlyBreakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;

      const activeMonthsCount = monthlyBreakdown.filter((v) => Math.abs(v) > 0.005).length;
      const isCos = cosOtherSet.has(norm) || /cost of sales|direct cost/i.test(String(r.section || ""));
      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = matched
        ? round2(parseDeliveryFraction_(matched.delivery_pct, isCos ? 1 : 0) * 100)
        : isCos
          ? 100
          : 0;

      rawCategories.push({
        name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
        monthlyBreakdown,
      });
    }

    // Compute Year 0 recharged recovery: canonical Pulse Confirmed invoices first, accounting_invoices fallback
    const fy1Start = cal?.months?.[0];
    const y0Cal =
      fy1Start && Number.isInteger(fy1Start.year) && Number.isInteger(fy1Start.month1)
        ? computeFyCalendar(
            `${fy1Start.year - 1}-${String(fy1Start.month1).padStart(2, "0")}-01`,
            { fyCount: 1 }
          )
        : null;
    if (y0Cal?.months?.length === 12) {
      const [y0ConfJobs, y0JobInvs] = await Promise.all([
        fetchAllClientTableRows_(supabase, "pulse_jobs", sbCtx.clientId, "id, tab_type", (q) =>
          q.eq("tab_type", "confirmed")
        ).catch(() => []),
        fetchAllClientTableRows_(
          supabase,
          "pulse_job_invoices",
          sbCtx.clientId,
          "job_id, of_which_recharged, cost_month, send_date, raw_cells, field_formulas, semantic_formulas",
          (q) => q.or("of_which_recharged.neq.0,cost_month.ilike.[split]%")
        ).catch(() => []),
      ]);
      if (y0ConfJobs.length > 0 && y0JobInvs.length > 0) {
        const { rechargedPositiveByMonth } = computeRechargedExpensesByMonth({
          confirmedJobs: y0ConfJobs,
          confirmedInvoices: y0JobInvs,
          fyCalendar: y0Cal,
        });
        if (rechargedPositiveByMonth.some((v) => Math.abs(v) > 0.005)) {
          rechargedMonthly = rechargedPositiveByMonth.map(round2);
          rechargedSource = "confirmed_invoices";
        }
      }
      if (rechargedSource === "none") {
        const acctInvs = await fetchAllClientTableRows_(
          supabase,
          "accounting_invoices",
          sbCtx.clientId,
          "id, external_id, invoice_number, contact_name, invoice_type, status, issue_date, currency_code, currency_rate, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, line_items, raw_row",
          (q) => q.eq("record_kind", "invoice").neq("recharged_amount", 0)
        ).catch(() => []);
        const y0YmToIdx = new Map(y0Cal.months.map((m, i) => [m.ym, i]));
        const acctMonthly = new Array(12).fill(0);
        for (const rec of acctInvs) {
          const st = String(rec?.status || "").trim().toUpperCase();
          if (st === "VOIDED" || st === "DELETED" || st === "DRAFT") continue;
          const detail = normalizeAccountingInvoiceDbRow(rec, {
            accountingTool: tki?.accounting_tool || "None",
            baseCurrency: tki?.currency || "GBP",
          });
          const rawDate = String(rec?.issue_date || detail?.issueDate || "").trim();
          const isoM = rawDate.match(/^(\d{4})-(\d{2})/);
          const ym = isoM ? `${isoM[1]}-${isoM[2]}` : headerValToIsoYm_(rawDate);
          const idx = ym ? y0YmToIdx.get(ym) : undefined;
          if (idx !== undefined) {
            acctMonthly[idx] += Number(detail?.rechargedAmountGbp || 0);
          }
        }
        rechargedMonthly = acctMonthly.map(round2);
        if (rechargedMonthly.some((v) => Math.abs(v) > 0.005)) {
          rechargedSource = "accounting_invoices";
        }
      }
    }
    rechargedCompletedTotal = round2(
      Math.max(
        0,
        effectiveActiveCols.reduce((s, m) => s + (rechargedMonthly[m] || 0), 0)
      )
    );
    rechargedFullYearTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n) => s + n, 0)
      )
    );
  } else {
    // FY2 or FY3 prior FY
    const prevFyIdx = fyIdx - 1;
    const prevFyMonths = cal?.months?.slice(prevFyIdx * 12, (prevFyIdx + 1) * 12) || [];
    monthLabels = prevFyMonths.map((m) => m.label);
    while (monthLabels.length < 12) monthLabels.push(`M${monthLabels.length + 1}`);

    const [reconRes, vatRes, outgRes, plLinesRes] = await Promise.all([
      supabase
        .from("bank_recon_periods")
        .select("month_key, is_complete, completion_value, raw_cr2")
        .eq("client_id", sbCtx.clientId)
        .range(0, 999),
      supabase
        .from("pulse_vat_period_actuals")
        .select("period_ym, is_reconciled")
        .eq("client_id", sbCtx.clientId)
        .range(0, 999),
      supabase
        .from("pulse_outgoing_items")
        .select("id, section, sheet_row_num, name, delivery_pct, is_hidden, is_system_row, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", sbCtx.clientId)
        .in("section", ["expense", "system"])
        .order("sheet_row_num", { ascending: true })
        .range(0, 999),
      supabase
        .from("accounting_pl_lines")
        .select("account_name, row_kind, section, monthly_amounts, sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("source_tab", "PLFromApp")
        .order("sort_order", { ascending: true })
        .range(0, 1999),
      loadClientYmLookups_(sbCtx, supabase),
    ]);

    const reconciledYmSet = new Set();
    for (const r of reconRes.data || []) {
      const tab = String(r.month_key || "").trim();
      if (!/^\d{4}$/.test(tab)) continue;
      const rawCr2 = r.raw_cr2 && typeof r.raw_cr2 === "object" ? r.raw_cr2.value : r.raw_cr2;
      const isRec = Boolean(
        r.is_complete === true ||
          String(r.completion_value || "").trim().toUpperCase() === "TRUE" ||
          rawCr2 === true ||
          String(rawCr2 || "").trim().toUpperCase() === "TRUE"
      );
      if (isRec) {
        const yy = parseInt(tab.slice(0, 2), 10);
        const mm = tab.slice(2, 4);
        reconciledYmSet.add(`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`);
      }
    }
    for (const vr of vatRes.data || []) {
      if (vr?.is_reconciled && vr.period_ym) reconciledYmSet.add(String(vr.period_ym).trim());
    }

    const now = new Date();
    const curYm = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const completedIndices = [];
    for (let i = 0; i < prevFyMonths.length; i++) {
      const ym = prevFyMonths[i].ym;
      if (reconciledYmSet.size > 0 ? reconciledYmSet.has(ym) : ym < curYm) {
        completedIndices.push(i);
      }
    }
    completedMonthCount = completedIndices.length > 0 ? completedIndices.length : 12;
    const completedIdxSet = new Set(completedIndices.length > 0 ? completedIndices : Array.from({ length: 12 }, (_, i) => i));
    const prevFyEndYear = prevFyMonths?.[11]?.year ?? null;
    prevFyLabel = prevFyEndYear ? `FY${String(prevFyEndYear).slice(-2)}` : `FY${prevFyIdx + 1}`;
    sourceDescription = `${prevFyLabel} actuals (${completedMonthCount} of 12 months completed)`;

    const plHdrs = Array.isArray(connCfg?.pl_headers) ? connCfg.pl_headers.slice(1) : [];
    const plMonthIdxByYm = new Map();
    for (let i = 0; i < plHdrs.length; i++) {
      const isoMonth = headerValToIsoYm_(plHdrs[i]);
      if (isoMonth) plMonthIdxByYm.set(isoMonth, i);
    }

    const plByNorm = new Map();
    for (const r of plLinesRes.data || []) {
      if (r.row_kind !== "account") continue;
      const name = String(r.account_name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || excluded.has(norm) || /^total\b/i.test(name)) continue;
      if (isNonExpensePlSection_(r.section, name) && !cosOtherSet.has(norm) && !budgetByNorm.has(norm)) {
        continue;
      }
      const arr = Array.isArray(r.monthly_amounts) ? r.monthly_amounts : [];
      const breakdown = prevFyMonths.map((pm) => {
        const pIdx = plMonthIdxByYm.get(pm.ym);
        return pIdx !== undefined ? round2(parseNumericOrDefault_(arr[pIdx], 0)) : 0;
      });
      plByNorm.set(norm, {
        name,
        isCos: cosOtherSet.has(norm) || /cost of sales|direct cost/i.test(String(r.section || "")),
        breakdown,
      });
    }

    const seenNorms = new Set();
    const startOutgCol = prevFyIdx === 0 ? 6 : 21;
    const outgRowsList = outgRes.data || [];
    const row225Item = outgRowsList.find(
      (it) =>
        Number(it?.sheet_row_num) === 225 ||
        /^recharged expenses\s*\(forecast\)$/i.test(String(it?.name || "").trim())
    );
    const row226Item = outgRowsList.find(
      (it) =>
        Number(it?.sheet_row_num) === 226 ||
        /^recharged expenses recovery$/i.test(String(it?.name || "").trim())
    );
    const row225Map = row225Item
      ? resolveSemanticMonthlyColMap_(
          row225Item,
          "monthly_ym_amounts",
          "monthly_amounts",
          ymLookups.Outgoings.ymToCol
        )
      : {};
    const row226Map = row226Item
      ? resolveSemanticMonthlyColMap_(
          row226Item,
          "monthly_ym_amounts",
          "monthly_amounts",
          ymLookups.Outgoings.ymToCol
        )
      : {};
    rechargedMonthly = Array.from({ length: 12 }, (_, mIdx) => {
      const r225 = parseNumericOrDefault_(row225Map[String(startOutgCol + mIdx)], 0);
      const r226 = parseNumericOrDefault_(row226Map[String(startOutgCol + mIdx)], 0);
      return round2(-(r225 + r226));
    });
    rechargedCompletedTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      )
    );
    rechargedFullYearTotal = round2(
      Math.max(
        0,
        rechargedMonthly.reduce((s, n) => s + n, 0)
      )
    );
    if (rechargedCompletedTotal > 0.005 || rechargedFullYearTotal > 0.005) {
      rechargedSource = "outgoings_recovery";
    }

    for (const exp of outgRowsList) {
      if (exp.section !== "expense") continue;
      const rn = Number(exp.sheet_row_num);
      if (exp.is_hidden || exp.is_system_row || rn === 225 || rn === 226 || rn === 238) continue;
      const name = String(exp.name || "").trim();
      const norm = normalizeBudgetCategoryName(name);
      if (!name || /^recharged expenses/i.test(name) || isSystemManagedCommissionExpenseLabel(name) || name.toLowerCase() === "hide") continue;
      seenNorms.add(norm);

      const amtMap = resolveSemanticMonthlyColMap_(exp, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
      const plEntry = plByNorm.get(norm) || null;
      const monthlyBreakdown = Array.from({ length: 12 }, (_, mIdx) => {
        const colVal = amtMap[String(startOutgCol + mIdx)];
        if (colVal !== undefined && colVal !== null && String(colVal).trim() !== "") {
          return round2(parseNumericOrDefault_(colVal, 0));
        }
        return plEntry ? plEntry.breakdown[mIdx] : 0;
      });

      const completedTotal = round2(
        monthlyBreakdown.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      );
      const fullYearTotal = round2(monthlyBreakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;

      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = round2(parseDeliveryFraction_(exp.delivery_pct, 0) * 100);
      rawCategories.push({
        name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount: monthlyBreakdown.filter((v) => Math.abs(v) > 0.005).length,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(name),
        monthlyBreakdown,
      });
    }

    for (const [norm, plEntry] of plByNorm.entries()) {
      if (seenNorms.has(norm)) continue;
      const completedTotal = round2(
        plEntry.breakdown.reduce((s, n, idx) => (completedIdxSet.has(idx) ? s + n : s), 0)
      );
      const fullYearTotal = round2(plEntry.breakdown.reduce((s, n) => s + n, 0));
      if (Math.abs(completedTotal) <= 0.005 && Math.abs(fullYearTotal) <= 0.005) continue;
      const matched = budgetByNorm.get(norm) || null;
      const deliveryPct = matched
        ? round2(parseDeliveryFraction_(matched.delivery_pct, plEntry.isCos ? 1 : 0) * 100)
        : plEntry.isCos
          ? 100
          : 0;
      rawCategories.push({
        name: plEntry.name,
        deliveryPct,
        isDelivery: deliveryPct > 0,
        completedTotal,
        fullYearTotal,
        activeMonthsCount: plEntry.breakdown.filter((v) => Math.abs(v) > 0.005).length,
        matchedBudgetRow: matched ? Number(matched.sheet_row_num) : null,
        isNew: !matched,
        isCommissionLikeCategory: isExternalCommissionExpenseCategoryName(plEntry.name),
        monthlyBreakdown: plEntry.breakdown,
      });
    }
  }

  const pulledNormSet = new Set(rawCategories.map((c) => normalizeBudgetCategoryName(c.name)).filter(Boolean));
  const targetStartCol = fyIdx === 0 ? 6 : fyIdx === 1 ? 21 : 36;
  const unlistedWithBudget = [];
  const unnamedWithBudget = [];
  for (const b of scopedExpenseRows) {
    const rn = Number(b.sheet_row_num);
    const bName = String(b.name || "").trim();
    const mv = resolveSemanticMonthlyColMap_(b, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let curAnnualTotal = 0;
    let hasTargetNonZero = false;
    for (let m = 0; m < 12; m++) {
      const val = parseNumericOrDefault_(mv[String(targetStartCol + m)], 0);
      curAnnualTotal += val;
      if (Math.abs(val) > 0.005) hasTargetNonZero = true;
    }
    if (!bName) {
      if (hasTargetNonZero) {
        unnamedWithBudget.push({
          sheetRow: Number.isInteger(rn) ? rn : null,
          currentAnnualTotal: round2(curAnnualTotal),
          deliveryPct: round2(parseDeliveryFraction_(b.delivery_pct, 0) * 100),
        });
      }
      continue;
    }
    const norm = normalizeBudgetCategoryName(bName);
    if (!norm || pulledNormSet.has(norm)) continue;
    if (hasTargetNonZero) {
      unlistedWithBudget.push({ name: bName, currentAnnualTotal: round2(curAnnualTotal) });
    }
  }

  return {
    success: true,
    prevFyLabel,
    targetFyLabel,
    targetFyHasBudgetCommissions,
    sourceDescription,
    completedMonthCount,
    totalMonths: 12,
    hasIncompleteYear: completedMonthCount < 12,
    monthLabels,
    categories: rawCategories,
    unlistedWithBudget,
    unnamedWithBudget,
    rechargedRecovery: {
      completedTotal: rechargedCompletedTotal,
      fullYearTotal: rechargedFullYearTotal,
      monthlyAmounts: rechargedMonthly,
      rechargedDeliveryPct: sectionMeta.rechargedDeliveryPct,
      section: sectionMeta.section,
      useGpMethod: sectionMeta.useGpMethod,
      source: rechargedSource,
    },
  };
}

/**
 * Unified batch writer for "Pull current expenses" (per-month 12 values) and
 * "Pull previous FY actuals" (monthly average replicated across all 12 months).
 */
export async function applyPullExpensesToBudget({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  selectedFyIdx = 0,
  fyStartYm = "",
  targetMonthIndices = null,
  targetMonthLabel = "",
  items = [],
  overwriteMode = "overwrite",
  updateDeliveryPct = true,
  zeroUnlistedCategories = false,
  removeUnusedUnlistedCategories = false,
  preserveUncheckedNames = [],
  userEmail = "",
}) {
  if (!Array.isArray(items) || items.length > 150) {
    throw new Error("Expense pull items must be an array of at most 150 categories.");
  }

  let activeMonthIndices = Array.from({ length: 12 }, (_, m) => m);
  if (targetMonthIndices !== null && targetMonthIndices !== undefined) {
    if (!Array.isArray(targetMonthIndices)) {
      throw new Error("targetMonthIndices must contain valid month indices between 0 and 11.");
    }
    const cleaned = Array.from(
      new Set(
        targetMonthIndices
          .map((v) => (Number.isInteger(v) ? v : parseInt(String(v), 10)))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 11)
      )
    ).sort((a, b) => a - b);
    if (cleaned.length === 0) {
      throw new Error("targetMonthIndices must contain valid month indices between 0 and 11.");
    }
    activeMonthIndices = cleaned;
  }
  const isPartialMonthCopy = activeMonthIndices.length < 12;

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: selectedFyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const fyIdx = fyCtx.cleanFyIdx;
  const startCol = fyCtx.startCol;

  const scopedExpenseRows = filterBudgetRowsForFy_(existingRows, {
    section: "expense",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const byNorm = new Map();
  for (const r of scopedExpenseRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
    const norm = normalizeBudgetCategoryName(r.name);
    if (norm && !byNorm.has(norm)) byNorm.set(norm, r);
  }

  const freeSlots = findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];
  const appliedNorms = new Set();
  const appliedRowIds = new Set();
  const appliedRowNums = new Set();
  const preservedNorms = new Set(
    (Array.isArray(preserveUncheckedNames) ? preserveUncheckedNames : [])
      .map(normalizeBudgetCategoryName)
      .filter(Boolean)
  );
  let freeIdx = 0;
  let updatedCount = 0;
  let addedCount = 0;
  let zeroedCount = 0;
  let removedCount = 0;
  let zeroedUnnamedCount = 0;

  for (const item of items) {
    const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
    if (!cleanName || /^recharged expenses/i.test(cleanName) || isSystemManagedCommissionExpenseLabel(cleanName)) continue;
    const norm = normalizeBudgetCategoryName(cleanName);
    appliedNorms.add(norm);
    const existing = byNorm.get(norm) || null;
    const vals12 = Array.isArray(item.monthlyValues)
      ? Array.from({ length: 12 }, (_, m) => round2(parseNumericOrDefault_(item.monthlyValues[m], 0)))
      : Array.from({ length: 12 }, () => round2(parseNumericOrDefault_(item.monthlyAmount, 0)));

    let targetRowNum = existing ? Number(existing.sheet_row_num) : null;
    let targetExisting = existing;
    if (!targetExisting) {
      if (freeIdx >= freeSlots.length) {
        throw new Error("Not enough free expense slots remaining in Budget to add all selected categories.");
      }
      const slot = freeSlots[freeIdx++];
      targetRowNum = slot.rowNum;
      targetExisting = slot.existing;
      addedCount++;
    } else {
      updatedCount++;
    }
    if (targetExisting?.id) appliedRowIds.add(targetExisting.id);
    if (Number.isInteger(targetRowNum)) appliedRowNums.add(targetRowNum);

    const r0 = targetRowNum - 1;
    const rawScalars =
      existing && targetExisting?.raw_scalars && typeof targetExisting.raw_scalars === "object"
        ? { ...targetExisting.raw_scalars }
        : {};
    const monthlyValues = existing
      ? resolveSemanticMonthlyColMap_(
          targetExisting || {},
          "monthly_ym_values",
          "monthly_values",
          ymLookups.Budget.ymToCol
        )
      : {};
    const { customFormulas, cellNotes } = existing
      ? hydrateEntityFormulasAndNotes_(targetExisting || {}, {
          entityType: "budget_item",
          ymLookup: ymLookups.Budget,
        })
      : { customFormulas: {}, cellNotes: {} };

    const safeName = sanitizeFormulaInput(cleanName);
    if (!existing) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
    }

    let nextDeliveryPct = existing ? (targetExisting?.delivery_pct ?? 0) : 0;
    if (!existing || updateDeliveryPct) {
      const delFrac = Math.max(0, Math.min(1, (Number(item.deliveryPct) || 0) / 100));
      nextDeliveryPct = delFrac;
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(delFrac * 100)}%`);
    }

    for (const m of activeMonthIndices) {
      const cIdx = startCol + m;
      const curNum = parseNumericOrDefault_(monthlyValues[String(cIdx)], 0);
      if (existing && overwriteMode === "zero-only" && Math.abs(curNum) > 0.005) continue;
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, vals12[m]);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing ? (targetExisting?.field_formulas || {}) : {},
        field_notes: existing ? (targetExisting?.field_notes || {}) : {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });

    const convertedYm = convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm);
    const patch = {
      ...(existing ? {} : buildClearedBudgetRowPatch_(targetRowNum, "expense")),
      section: "expense",
      sort_order: targetRowNum,
      sheet_row_num: targetRowNum,
      ...(perFyEnabled && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
      name: existing ? existing.name : stripSheetTextEscape(safeName),
      delivery_pct: nextDeliveryPct,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: existing
        ? mergePreservedOutOfWindowYmMap_(
            targetExisting?.monthly_ym_values,
            convertedYm,
            ymLookups.Budget.ymToCol
          )
        : convertedYm,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    if (targetExisting?.id) {
      toUpdate.push({ id: targetExisting.id, patch });
    } else {
      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, "expense", perFyEnabled ? fyCtx.fyStartYm : null),
        ...patch,
      });
    }
  }

  if (zeroUnlistedCategories && overwriteMode === "overwrite") {
    for (const r of scopedExpenseRows) {
      if (isSystemBudgetCommissionExpenseItem(r)) continue;
      const rn = Number(r.sheet_row_num);
      if (!r.id || appliedRowIds.has(r.id) || (Number.isInteger(rn) && appliedRowNums.has(rn))) continue;

      const rName = String(r.name || "").trim();
      const monthlyValues = resolveSemanticMonthlyColMap_(
        r,
        "monthly_ym_values",
        "monthly_values",
        ymLookups.Budget.ymToCol
      );
      const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(r, {
        entityType: "budget_item",
        ymLookup: ymLookups.Budget,
      });

      let hasTargetNonZeroOrFormula = false;
      for (const m of activeMonthIndices) {
        const cKey = String(startCol + m);
        if (
          Math.abs(parseNumericOrDefault_(monthlyValues[cKey], 0)) > 0.005 ||
          String(customFormulas[cKey] || "").trim() !== ""
        ) {
          hasTargetNonZeroOrFormula = true;
          break;
        }
      }
      const otherFyActive = perFyEnabled ? false : hasOtherFyBudgetActivity_(r, fyIdx, ymLookups);
      const allowRowRemoval = Boolean(removeUnusedUnlistedCategories && !isPartialMonthCopy);

      if (rName) {
        const norm = normalizeBudgetCategoryName(rName);
        if (norm && preservedNorms.has(norm)) continue;

        if (allowRowRemoval && !otherFyActive) {
          if (perFyEnabled) {
            toDeleteIds.push(r.id);
          } else {
            const rowNum = Number.isInteger(rn) ? rn : (Number(r.sort_order) || 149);
            toUpdate.push({ id: r.id, patch: buildClearedBudgetRowPatch_(rowNum, "expense") });
          }
          removedCount++;
        } else if (hasTargetNonZeroOrFormula) {
          const r0 = Number.isInteger(rn) ? rn - 1 : 148;
          for (const m of activeMonthIndices) {
            const cIdx = startCol + m;
            applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
          }

          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: r.field_formulas || {},
              field_notes: r.field_notes || {},
            },
            tabName: "Budget",
            colToYm: ymLookups.Budget.colToYm,
          });

          toUpdate.push({
            id: r.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: mergePreservedOutOfWindowYmMap_(
                r.monthly_ym_values,
                convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
                ymLookups.Budget.ymToCol
              ),
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          });
          zeroedCount++;
        }
      } else if (hasTargetNonZeroOrFormula) {
        if (!isPartialMonthCopy && !otherFyActive) {
          const rowNum = Number.isInteger(rn) ? rn : (Number(r.sort_order) || 149);
          toUpdate.push({ id: r.id, patch: buildClearedBudgetRowPatch_(rowNum, "expense") });
        } else {
          const r0 = Number.isInteger(rn) ? rn - 1 : 148;
          for (const m of activeMonthIndices) {
            const cIdx = startCol + m;
            applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
          }

          const split = splitEntityFormulasAndNotes({
            entityType: "budget_item",
            record: {
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: r.field_formulas || {},
              field_notes: r.field_notes || {},
            },
            tabName: "Budget",
            colToYm: ymLookups.Budget.colToYm,
          });

          toUpdate.push({
            id: r.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: mergePreservedOutOfWindowYmMap_(
                r.monthly_ym_values,
                convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
                ymLookups.Budget.ymToCol
              ),
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          });
        }
        zeroedUnnamedCount++;
        zeroedCount++;
      }
    }
  }

  if (toDeleteIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", toDeleteIds);
    if (delErr) throw new Error(`Failed removing unused budget expense rows: ${delErr.message}`);
  }
  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  const cleanMonthLbl = stripSheetTextEscape(String(targetMonthLabel || "").trim().slice(0, 40));
  const targetFyLabel = formatCleanFyLabel(rebuilt?.fyConfigs?.[fyIdx]?.label, resolveBudgetFyLabel_(fyIdx, { fyStartYm: rebuilt?.fyConfigs?.[fyIdx]?.months?.[0]?.parsed?.isoMonth || "" }));
  const destLabel = isPartialMonthCopy && cleanMonthLbl ? `${cleanMonthLbl} (${targetFyLabel})` : targetFyLabel;
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Expenses Imported",
    summary: `Applied ${updatedCount + addedCount} expense category line(s)${zeroedCount > 0 ? `, zeroed ${zeroedCount} inactive line(s)` : ""}${removedCount > 0 ? `, removed ${removedCount} unused line(s)` : ""} into ${destLabel}`,
    details: {
      updatedCount,
      addedCount,
      zeroedCount,
      removedCount,
      zeroedUnnamedCount,
      overwriteMode,
      targetMonthIndices: isPartialMonthCopy ? activeMonthIndices : null,
      userEmail,
    },
  }).catch(() => {});

  return {
    success: true,
    updatedCount,
    addedCount,
    zeroedCount,
    removedCount,
    zeroedUnnamedCount,
    ...rebuilt,
  };
}

/**
 * Adds a single new employee row into Budget salary rows 58..112.
 */
export async function addBudgetSalaryEmployee({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  name = "",
  equivSalary = 0,
  fteSalary = undefined,
  fte = undefined,
  pensionOptIn = true,
  startDate = "",
  endDate = "",
  deliveryPct = "0%",
  userEmail = "",
}) {
  const rawName = stripSheetTextEscape(String(name || "").trim());
  if (!rawName) throw new Error("Employee name is required.");
  if (rawName.length > 150) throw new Error("Employee name must be 150 characters or fewer.");

  const hasFte = fte !== undefined && fte !== null && String(fte).trim() !== "";
  const fteNum = hasFte ? Number(fte) : 1;
  if (!Number.isFinite(fteNum) || fteNum <= 0 || fteNum > 2) {
    throw new Error("FTE must be greater than 0 and at most 2.");
  }
  const cleanFte = Math.round(fteNum * 10000) / 10000;

  const hasFteSalary = fteSalary !== undefined && fteSalary !== null && String(fteSalary).trim() !== "";
  let cleanFteSalary = 0;
  let cleanSalary = 0;
  if (hasFteSalary) {
    const fteSalNum = String(fteSalary).trim() === "" ? 0 : Number(String(fteSalary).replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(fteSalNum) || fteSalNum < 0) {
      throw new Error("FTE salary must be a valid non-negative number.");
    }
    cleanFteSalary = round2(fteSalNum);
    cleanSalary = round2(cleanFteSalary * cleanFte);
  } else {
    const salaryNum = equivSalary === "" || equivSalary === null || equivSalary === undefined
      ? 0
      : Number(String(equivSalary).replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(salaryNum) || salaryNum < 0) {
      throw new Error("Equivalent salary must be a valid non-negative number.");
    }
    cleanSalary = round2(salaryNum);
    cleanFteSalary = cleanFte > 0 ? round2(cleanSalary / cleanFte) : cleanSalary;
  }
  const cleanPensionOptIn = parsePensionOptInFlag(pensionOptIn, true);

  let startFormatted = "";
  if (String(startDate || "").trim() !== "") {
    if (parseBudgetDateToSerial(startDate) === null) {
      throw new Error("Start date must be a valid calendar date.");
    }
    startFormatted = formatBudgetDateDMmmYy(startDate);
  }

  let endFormatted = "";
  if (String(endDate || "").trim() !== "") {
    if (parseBudgetDateToSerial(endDate) === null) {
      throw new Error("End date must be a valid calendar date.");
    }
    endFormatted = formatBudgetDateDMmmYy(endDate);
  }

  const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(deliveryPct, 0)));
  const delPctNum = round2(delFrac * 100);

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx, paritySchema] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
  ]);
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  for (const r of scopedSalaryRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
  }

  let targetRow = null;
  if (!fyCtx.isBeyondBridgeWindow) {
    for (let rn = 58; rn <= 112; rn++) {
      const ex = byRow.get(rn);
      if (!ex || (!String(ex.name || "").trim() && (Number(ex.equiv_salary) || 0) === 0)) {
        targetRow = rn;
        break;
      }
    }
  }
  const existing = targetRow !== null ? (byRow.get(targetRow) || null) : null;
  const r0 = targetRow !== null ? targetRow - 1 : 57;
  const overflowSalSortOrder =
    targetRow === null
      ? Math.max(
          113,
          ...scopedSalaryRows.map((r) => Number(r?.sort_order) || 0)
        ) + 1
      : targetRow;
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const monthlyValues = existing
    ? resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol)
    : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "budget_item",
    ymLookup: ymLookups.Budget,
  });

  const safeName = sanitizeFormulaInput(rawName);
  rawScalars._fteSalary = cleanFteSalary;
  rawScalars._fte = cleanFte;
  rawScalars._pensionOptIn = cleanPensionOptIn;
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, cleanSalary);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${delPctNum}%`);

  const colsToClear = perFyEnabled ? fyCtx.monthCols : MONTHLY_36_COLS;
  for (const mc of colsToClear) {
    const mk = String(mc);
    const fStr = customFormulas[mk];
    if (customFormulas[`fg:${mk}`] !== "" && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
      delete monthlyValues[mk];
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas || {},
      field_notes: existing?.field_notes || {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    section: "salary",
    sort_order: overflowSalSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    equiv_salary: cleanSalary,
    ...(salaryParitySchemaReady ? { fte_salary: cleanFteSalary, fte: cleanFte, pension_opt_in: cleanPensionOptIn } : {}),
    start_date: startFormatted,
    end_date: endFormatted,
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    monthly_values: monthlyValues,
    monthly_ym_values: mergePreservedOutOfWindowYmMap_(
      existing?.monthly_ym_values,
      convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
      ymLookups.Budget.ymToCol
    ),
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedSalId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedSalId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedSalId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "salary",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowSalSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employee Added",
    summary: `Added budget employee "${rawName}"`,
    details: { sheetRow: targetRow, userEmail },
  }).catch(() => {});

  return {
    success: true,
    sheetRow: targetRow,
    name: rawName,
    ...rebuilt,
  };
}

/**
 * Deletes an employee entry from Budget salary rows 58..112 and cleans up any linked salary increase rules.
 */
export async function deleteBudgetSalaryEmployee({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  sheetRow = null,
  budgetItemUuid = null,
  userEmail = "",
}) {
  const cleanUuid = String(budgetItemUuid || "").trim();
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (!cleanUuid && (!Number.isInteger(rn) || rn < 58 || rn > 112)) {
    throw new Error("Invalid employee entry selected for removal.");
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  let target = null;
  if (cleanUuid) {
    target = existingRows.find((r) => r.id === cleanUuid && r.section === "salary") || null;
  }
  if (!target && Number.isInteger(rn) && rn >= 58 && rn <= 112) {
    const searchPool = perFyEnabled ? scopedSalaryRows : existingRows;
    target = searchPool.find((r) => Number(r.sheet_row_num) === rn && r.section === "salary") ||
      searchPool.find((r) => Number(r.sheet_row_num) === rn) ||
      null;
  }
  if (!target?.id) {
    throw new Error("Employee entry could not be found in budget.");
  }
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: String(target?.fy_start_ym || "").trim() || fyCtx.fyStartYm,
    touchesSalariesOrDividends: true,
  });
  const resolvedSheetRow = target.sheet_row_num != null ? Number(target.sheet_row_num) : rn;
  const targetFyYm = String(target.fy_start_ym || fyCtx.fyStartYm || "").trim();

  const deletedName = String(target.name || "").trim() || "Employee";
  const { error: delErr } = await supabase
    .from("pulse_budget_items")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("id", target.id);
  if (delErr) throw new Error(`Failed removing budget salary entry: ${delErr.message}`);

  // Clean up any salary increase rules and cached _salaryRuleCells targeting or excluding this employee
  const nbRow = perFyCtx?.nbRow || null;
  if (
    nbRow?.id &&
    (Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules) ||
      (nbRow.budget_rollups?._salaryRuleCells && typeof nbRow.budget_rollups._salaryRuleCells === "object"))
  ) {
    const prevRules = Array.isArray(nbRow.budget_rollups.salaryIncreaseRules)
      ? nbRow.budget_rollups.salaryIncreaseRules
      : [];
    let rulesChanged = false;
    const nextRules = [];
    for (const r of prevRules) {
      if (!r || typeof r !== "object") continue;
      if (perFyEnabled && targetFyYm && String(r.fyStartYm || "").trim() !== targetFyYm) {
        nextRules.push(r);
        continue;
      }
      if (r.scope !== "all") {
        const matchId = Boolean(r.employeeId && r.employeeId === target.id);
        const matchRow = Number.isInteger(resolvedSheetRow) && Number(r.sheetRow) === resolvedSheetRow;
        if (matchId || matchRow) {
          rulesChanged = true;
          continue;
        }
        nextRules.push(r);
      } else {
        const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [];
        const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [];
        const nextExclIds = exclIds.filter((id) => id !== target.id);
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
    const prunedCells = pruneBudgetSalaryRuleCells_(nbRow.budget_rollups, {
      monthCols: perFyEnabled ? fyCtx.monthCols : null,
      sheetRow: Number.isInteger(resolvedSheetRow) ? resolvedSheetRow : null,
    });
    if (rulesChanged || prunedCells.changed) {
      const nextRollups = {
        ...nbRow.budget_rollups,
        salaryIncreaseRules: nextRules,
        ...(prunedCells.changed
          ? {
              _salaryRuleCells: prunedCells.nextRuleCells,
              _prevSalaryRuleCells: prunedCells.nextPrevRuleCells,
            }
          : {}),
      };
      await supabase
        .from("pulse_nb_to_find")
        .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
        .eq("id", nbRow.id)
        .eq("client_id", sbCtx.clientId);
    }
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employee Removed",
    summary: `Removed budget employee "${deletedName}"`,
    details: { budgetItemUuid: target.id, sheetRow: resolvedSheetRow, userEmail },
  }).catch(() => {});

  return {
    success: true,
    deletedName,
    ...rebuilt,
  };
}

/**
 * Adds a new contractor line into Budget rows 126..140.
 */
export async function addBudgetContractor({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  name = "",
  deliveryPct = "100%",
  userEmail = "",
}) {
  const rawName = stripSheetTextEscape(String(name || "").trim());
  if (!rawName) throw new Error("Contractor name is required.");
  if (rawName.length > 150) throw new Error("Contractor name must be 150 characters or fewer.");

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const scopedContractorRows = filterBudgetRowsForFy_(existingRows, {
    section: "contractor",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const normTarget = normalizeBudgetCategoryName(rawName);
  for (const r of scopedContractorRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
    if (normalizeBudgetCategoryName(r.name) === normTarget) {
      throw new Error(`Contractor "${rawName}" already exists in the budget.`);
    }
  }

  const freeSlots = fyCtx.isBeyondBridgeWindow ? [] : findFreeBudgetSlots_(byRow, 126, 140, ymLookups);
  const chosenContrSlot = freeSlots[0] || null;
  const targetRow = chosenContrSlot ? chosenContrSlot.rowNum : null;
  const existing = chosenContrSlot ? chosenContrSlot.existing : null;
  const effContrRow = targetRow ?? 126;
  const overflowContrSortOrder =
    targetRow === null
      ? Math.max(
          144,
          ...scopedContractorRows.map((r) => Number(r?.sort_order) || 0)
        ) + 1
      : targetRow;

  const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(deliveryPct, 1)));
  const delPctNum = round2(delFrac * 100);
  const safeName = sanitizeFormulaInput(rawName);
  const rawScalars = {};
  const customFormulas = {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", effContrRow - 1, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", effContrRow - 1, 4, `${delPctNum}%`);

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    ...(targetRow !== null ? buildClearedBudgetRowPatch_(targetRow, "contractor") : { monthly_values: {}, monthly_ym_values: {}, fy_totals: {}, cell_notes: {} }),
    sort_order: overflowContrSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedContrId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedContrId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedContrId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "contractor",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowContrSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Contractor Added",
    summary: `Added budget contractor "${rawName}" (${delPctNum}% delivery)`,
    details: { sheetRow: targetRow, budgetItemUuid: insertedContrId, userEmail },
  }).catch(() => {});

  return {
    success: true,
    sheetRow: targetRow,
    budgetItemUuid: insertedContrId,
    unpinned: targetRow === null,
    name: rawName,
    ...rebuilt,
  };
}

/**
 * Shared helper to clear either only the active FY's 12 monthly cells (preserving
 * other FYs when requested) or clear the entire Budget row in-place without shifting
 * sibling sheet_row_num coordinates (Google Sheet Bridge safety).
 */
async function clearBudgetSectionRow_({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  section = "expense",
  minRow = 149,
  maxRow = 251,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
  actionLabel = "Budget Expense Removed",
}) {
  const cleanUuid = String(budgetItemUuid || "").trim();
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (!cleanUuid && (!Number.isInteger(rn) || rn < minRow || rn > maxRow)) {
    const err = new Error(`Invalid ${section} row selected for deletion.`);
    err.statusCode = 400;
    throw err;
  }
  const cleanFyIdx = Number.isInteger(Number(fyIdx)) ? Number(fyIdx) : 0;
  if (cleanFyIdx < 0 || cleanFyIdx > 9) {
    const err = new Error("Invalid financial year index.");
    err.statusCode = 400;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanFyIdx, fyStartYm });
  const scopedSectionRows = filterBudgetRowsForFy_(existingRows, {
    section,
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  let target = null;
  if (cleanUuid) {
    target = existingRows.find((r) => r.id === cleanUuid && r.section === section) ||
      existingRows.find((r) => r.id === cleanUuid) ||
      null;
  }
  if (!target && Number.isInteger(rn) && rn >= minRow && rn <= maxRow) {
    const searchPool = perFyEnabled ? scopedSectionRows : existingRows;
    target = searchPool.find((r) => Number(r.sheet_row_num) === rn) || null;
  }
  const resolvedSheetRow = target?.sheet_row_num != null ? Number(target.sheet_row_num) : rn;
  const deletedName = String(target?.name || "").trim() || (section === "contractor" ? "Contractor" : "Expense");
  const startCol = cleanFyIdx === 0 ? 6 : cleanFyIdx === 1 ? 21 : 36;
  const otherFyActive = perFyEnabled ? false : Boolean(target && hasOtherFyBudgetActivity_(target, cleanFyIdx, ymLookups));
  let clearedScope = perFyEnabled ? "fy" : "all";
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: cleanFyIdx,
    fyStartYm: String(target?.fy_start_ym || "").trim() || fyCtx.fyStartYm,
  });

  if (target?.id) {
    if (perFyEnabled) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", target.id);
      if (delErr) throw new Error(`Failed deleting budget ${section}: ${delErr.message}`);
    } else if (scope === "fy" && otherFyActive) {
      clearedScope = "fy";
      const monthlyValues = resolveSemanticMonthlyColMap_(
        target,
        "monthly_ym_values",
        "monthly_values",
        ymLookups.Budget.ymToCol
      );
      const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(target, {
        entityType: "budget_item",
        ymLookup: ymLookups.Budget,
      });
      const r0 = Number.isInteger(resolvedSheetRow) ? resolvedSheetRow - 1 : -1;
      for (let m = 0; m < 12; m++) {
        const cIdx = startCol + m;
        const cKey = String(cIdx);
        if (r0 >= 0) applyNormalizedCellWrite_(monthlyValues, customFormulas, cKey, "Budget", r0, cIdx, 0);
        delete monthlyValues[cKey];
        delete customFormulas[cKey];
        delete cellNotes[cKey];
      }
      const nextMonthlyYm = { ...(target.monthly_ym_values || {}) };
      const nextFieldFormulas = { ...(target.field_formulas || {}) };
      const nextFieldNotes = { ...(target.field_notes || {}) };
      for (let m = 0; m < 12; m++) {
        const ym = ymLookups?.Budget?.colToYm?.get(startCol + m);
        if (ym) {
          delete nextMonthlyYm[ym];
          delete nextFieldFormulas[`ym:${ym}`];
          delete nextFieldNotes[`ym:${ym}`];
        }
      }
      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: {
          custom_formulas: customFormulas,
          cell_notes: cellNotes,
          field_formulas: nextFieldFormulas,
          field_notes: nextFieldNotes,
        },
        tabName: "Budget",
        colToYm: ymLookups.Budget.colToYm,
      });
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toUpdate: [
          {
            id: target.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: nextMonthlyYm,
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          },
        ],
      });
    } else if (!Number.isInteger(resolvedSheetRow)) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", target.id);
      if (delErr) throw new Error(`Failed deleting budget ${section}: ${delErr.message}`);
    } else {
      const patch = buildClearedBudgetRowPatch_(resolvedSheetRow, section);
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toUpdate: [{ id: target.id, patch }],
      });
    }
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: actionLabel,
    summary:
      clearedScope === "fy"
        ? `Cleared ${section} "${deletedName}" for FY${cleanFyIdx + 1}`
        : `Deleted budget ${section} "${deletedName}"`,
    details: { sheetRow: resolvedSheetRow, budgetItemUuid: target?.id || null, fyIdx: cleanFyIdx, scope: clearedScope, userEmail },
  }).catch(() => {});

  return {
    success: true,
    deletedName,
    sheetRow: resolvedSheetRow,
    clearedScope,
    otherFyActive,
    ...rebuilt,
  };
}

/**
 * Deletes an expense category row (Rows 149..251) or clears only its active FY values.
 */
export async function deleteBudgetExpenseCategory({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
}) {
  return clearBudgetSectionRow_({
    clientName,
    clientSheetId,
    masterSheetId,
    sheetRow,
    budgetItemUuid,
    section: "expense",
    minRow: 149,
    maxRow: 251,
    fyIdx,
    fyStartYm,
    scope,
    userEmail,
    actionLabel: "Budget Expense Deleted",
  });
}

/**
 * Deletes a contractor row (Rows 126..140, rejecting Row 142) or clears only its active FY values.
 */
export async function deleteBudgetContractor({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
}) {
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (rn === 142) {
    const err = new Error("Calculated target top-up rows cannot be deleted.");
    err.statusCode = 400;
    throw err;
  }
  return clearBudgetSectionRow_({
    clientName,
    clientSheetId,
    masterSheetId,
    sheetRow,
    budgetItemUuid,
    section: "contractor",
    minRow: 126,
    maxRow: 140,
    fyIdx,
    fyStartYm,
    scope,
    userEmail,
    actionLabel: "Budget Contractor Deleted",
  });
}

/**
 * Imports a parsed FY budget spreadsheet payload (Overview targets, Dividends, Contractors, Expenses).
 */
export async function importBudgetFySpreadsheet({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  mode = "overwrite",
  clearUnlisted = false,
  payload = {},
  canViewSalaries = false,
  userEmail = "",
}) {
  const cleanFyIdx = parseInt(fyIdx, 10);
  if (!Number.isInteger(cleanFyIdx) || cleanFyIdx < 0 || cleanFyIdx > 9) {
    const err = new Error("fyIdx must be between 0 and 9.");
    err.statusCode = 400;
    throw err;
  }

  const overwriteMode =
    mode === "fill_zeros_only"
      ? "fill_zeros_only"
      : mode === "replace"
        ? "replace"
        : "overwrite";
  const isStartFromScratch = overwriteMode === "replace";
  const inPayload = payload && typeof payload === "object" ? payload : {};
  const inContractors = Array.isArray(inPayload.contractors) ? inPayload.contractors : [];
  const inExpenses = Array.isArray(inPayload.expenses) ? inPayload.expenses : [];

  if (inContractors.length > 15 || inExpenses.length > 120) {
    const err = new Error("Import payload exceeds maximum allowed contractor (15) or expense (120) count.");
    err.statusCode = 400;
    throw err;
  }

  if (!canViewSalaries && Array.isArray(inPayload.dividendsMonths)) {
    const err = new Error("Forbidden: You do not have permission to modify dividend figures.");
    err.statusCode = 403;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: cleanFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: Array.isArray(inPayload.dividendsMonths),
  });
  const scopedExistingRows = filterBudgetRowsForFy_(existingRows, {
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const startCol = fyCtx.startCol;
  const byRow = new Map();
  const contractorByNorm = new Map();
  const expenseByNorm = new Map();

  for (const r of scopedExistingRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
    const norm = normalizeBudgetCategoryName(r.name);
    if (!norm) continue;
    if ((r.section === "contractor" || (rn >= 126 && rn <= 140)) && !contractorByNorm.has(norm)) {
      contractorByNorm.set(norm, r);
    } else if ((r.section === "expense" || (rn >= 149 && rn <= 251)) && !expenseByNorm.has(norm)) {
      expenseByNorm.set(norm, r);
    }
  }

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];
  const touchedRowNums = new Set();
  const summary = {
    overviewUpdated: 0,
    dividendsUpdated: 0,
    contractorsUpdated: 0,
    expensesUpdated: 0,
    clearedUnlisted: 0,
    removedExisting: 0,
  };

  const prepareRowWrite = ({
    targetRowNum,
    section,
    existing,
    reuseRowId = null,
    nameStr = null,
    delPctRaw = undefined,
    months12 = [],
  }) => {
    const r0 = targetRowNum - 1;
    const rawScalars =
      existing && existing.raw_scalars && typeof existing.raw_scalars === "object"
        ? { ...existing.raw_scalars }
        : {};
    const monthlyValues = existing
      ? resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol)
      : {};
    const { customFormulas, cellNotes } = existing
      ? hydrateEntityFormulasAndNotes_(existing, { entityType: "budget_item", ymLookup: ymLookups.Budget })
      : { customFormulas: {}, cellNotes: {} };

    let resolvedName = existing ? String(existing.name || "") : "";
    if (!existing || !resolvedName.trim()) {
      const cleanName = stripSheetTextEscape(String(nameStr || "").trim()).slice(0, 150);
      if (cleanName) {
        const safeName = sanitizeFormulaInput(cleanName);
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
        resolvedName = stripSheetTextEscape(safeName);
      }
    }

    let nextDelFrac = existing ? (existing.delivery_pct ?? (section === "contractor" ? 1 : 0)) : section === "contractor" ? 1 : 0;
    if (delPctRaw !== undefined && delPctRaw !== null && Number.isFinite(Number(delPctRaw))) {
      const frac = Math.max(0, Math.min(1, Number(delPctRaw) / 100));
      nextDelFrac = frac;
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(frac * 100)}%`);
    } else if (!existing && (section === "contractor" || section === "expense" || section === "dividend")) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(nextDelFrac * 100)}%`);
    }

    for (let m = 0; m < 12; m++) {
      const cIdx = startCol + m;
      const curNum = parseNumericOrDefault_(monthlyValues[String(cIdx)], 0);
      if (existing && overwriteMode === "fill_zeros_only" && Math.abs(curNum) > 0.005) continue;
      const valNum = round2(parseNumericOrDefault_(months12[m], 0));
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, valNum);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas || {},
        field_notes: existing?.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    const convertedYm = convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm);
    const targetFyTag = perFyEnabled && isPerFyBudgetSection(section, targetRowNum) ? fyCtx.fyStartYm : null;

    const patch = {
      ...(existing ? {} : buildClearedBudgetRowPatch_(targetRowNum, section)),
      section,
      sort_order: targetRowNum,
      sheet_row_num: targetRowNum,
      ...(targetFyTag ? { fy_start_ym: targetFyTag } : {}),
      name: resolvedName,
      delivery_pct: nextDelFrac,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: existing
        ? mergePreservedOutOfWindowYmMap_(existing.monthly_ym_values, convertedYm, ymLookups.Budget.ymToCol)
        : convertedYm,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    touchedRowNums.add(targetRowNum);
    const targetUpdateId = existing?.id || reuseRowId || null;
    if (targetUpdateId) {
      toUpdate.push({ id: targetUpdateId, patch });
    } else {
      toInsert.push({ ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, section, targetFyTag), ...patch });
    }
  };

  const zeroRowActiveFyMonths_ = (r) => {
    if (!r?.id) return;
    const rn = Number(r.sheet_row_num);
    const monthlyValues = resolveSemanticMonthlyColMap_(
      r,
      "monthly_ym_values",
      "monthly_values",
      ymLookups.Budget.ymToCol
    );
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(r, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });
    const r0 = Number.isInteger(rn) ? rn - 1 : 148;
    for (let m = 0; m < 12; m++) {
      const cIdx = startCol + m;
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
    }
    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: r.field_formulas || {},
        field_notes: r.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    toUpdate.push({
      id: r.id,
      patch: {
        monthly_values: monthlyValues,
        monthly_ym_values: mergePreservedOutOfWindowYmMap_(
          r.monthly_ym_values,
          convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
          ymLookups.Budget.ymToCol
        ),
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      },
    });
  };

  const applyStartFromScratchSection_ = ({ section, incomingItems, allCandidateSlots, maxLabel }) => {
    const cleanItems = (incomingItems || [])
      .map((it) => ({
        ...it,
        cleanName: stripSheetTextEscape(String(it?.name || "").trim()),
      }))
      .filter((it) => Boolean(it.cleanName));
    if (cleanItems.length === 0) return;

    const sectionExistingRows = scopedExistingRows.filter((r) => {
      const rn = Number(r?.sheet_row_num);
      if (section === "contractor") return r?.section === "contractor" || (Number.isInteger(rn) && rn >= 126 && rn <= 140);
      return r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
    });

    if (perFyEnabled) {
      if (cleanItems.length > allCandidateSlots.length) {
        const err = new Error(`Not enough free ${maxLabel} remaining (maximum ${allCandidateSlots.length} ${maxLabel}).`);
        err.statusCode = 400;
        throw err;
      }
      for (const r of sectionExistingRows) {
        if (r?.id) {
          toDeleteIds.push(r.id);
          if (String(r.name || "").trim()) summary.removedExisting += 1;
        }
      }
      for (let i = 0; i < cleanItems.length; i++) {
        const item = cleanItems[i];
        prepareRowWrite({
          targetRowNum: allCandidateSlots[i],
          section,
          existing: null,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
        if (section === "contractor") summary.contractorsUpdated += 1;
        else summary.expensesUpdated += 1;
      }
      return;
    }

    const preservedRows = [];
    const replaceableByRow = new Map();
    const preservedByNorm = new Map();
    const reservedSlotNums = new Set();

    for (const r of sectionExistingRows) {
      const rn = Number(r?.sheet_row_num);
      if (hasOtherFyBudgetActivity_(r, cleanFyIdx, ymLookups)) {
        preservedRows.push(r);
        if (Number.isInteger(rn)) reservedSlotNums.add(rn);
        const norm = normalizeBudgetCategoryName(r.name);
        if (norm && !preservedByNorm.has(norm)) preservedByNorm.set(norm, r);
      } else if (Number.isInteger(rn) && !replaceableByRow.has(rn)) {
        replaceableByRow.set(rn, r);
      }
    }

    const freeSlotPool = allCandidateSlots
      .filter((rn) => !reservedSlotNums.has(rn))
      .map((rn) => ({ rowNum: rn, existing: replaceableByRow.get(rn) || null }));

    const preMatchedPreservedIds = new Set();
    let neededSlots = 0;
    for (const item of cleanItems) {
      const norm = normalizeBudgetCategoryName(item.cleanName);
      const preserved = norm ? preservedByNorm.get(norm) : null;
      if (preserved && preserved.id && !preMatchedPreservedIds.has(preserved.id)) {
        preMatchedPreservedIds.add(preserved.id);
      } else {
        neededSlots += 1;
      }
    }
    if (neededSlots > freeSlotPool.length) {
      const err = new Error(`Not enough free ${maxLabel} remaining (maximum ${allCandidateSlots.length} ${maxLabel}).`);
      err.statusCode = 400;
      throw err;
    }

    const matchedPreservedIds = new Set();
    let slotIdx = 0;
    for (const item of cleanItems) {
      const norm = normalizeBudgetCategoryName(item.cleanName);
      const preserved = norm ? preservedByNorm.get(norm) : null;
      if (preserved && preserved.id && !matchedPreservedIds.has(preserved.id)) {
        matchedPreservedIds.add(preserved.id);
        const preservedRn = preserved.sheet_row_num != null ? Number(preserved.sheet_row_num) : allCandidateSlots[0];
        prepareRowWrite({
          targetRowNum: preservedRn,
          section,
          existing: preserved,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
      } else {
        const slot = freeSlotPool[slotIdx++];
        if (slot.existing?.id && String(slot.existing.name || "").trim()) {
          summary.removedExisting += 1;
        }
        prepareRowWrite({
          targetRowNum: slot.rowNum,
          section,
          existing: null,
          reuseRowId: slot.existing?.id || null,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
      }
      if (section === "contractor") summary.contractorsUpdated += 1;
      else summary.expensesUpdated += 1;
    }

    for (const slot of freeSlotPool.slice(slotIdx)) {
      if (!slot.existing?.id) continue;
      const hadName = Boolean(String(slot.existing.name || "").trim());
      if (hadName || hasResidualBudgetRowData_(slot.existing, ymLookups)) {
        toUpdate.push({ id: slot.existing.id, patch: buildClearedBudgetRowPatch_(slot.rowNum, section) });
        if (hadName) summary.removedExisting += 1;
      }
    }

    for (const r of preservedRows) {
      if (!r?.id || matchedPreservedIds.has(r.id)) continue;
      zeroRowActiveFyMonths_(r);
      summary.clearedUnlisted += 1;
    }
  };

  if (Array.isArray(inPayload.overviewRevenueMonths)) {
    prepareRowWrite({
      targetRowNum: 5,
      section: "revenue",
      existing: byRow.get(5) || null,
      nameStr: byRow.get(5)?.name || "Revenue",
      months12: inPayload.overviewRevenueMonths,
    });
    if (isStartFromScratch) {
      for (const rn of [6, 7]) {
        const extraRevRow = byRow.get(rn);
        if (extraRevRow?.id) zeroRowActiveFyMonths_(extraRevRow);
      }
    }
    summary.overviewUpdated += 1;
  }

  if (Array.isArray(inPayload.overviewDirectCostsMonths)) {
    prepareRowWrite({
      targetRowNum: 13,
      section: "direct_cost",
      existing: byRow.get(13) || null,
      nameStr: byRow.get(13)?.name || "Direct costs",
      months12: inPayload.overviewDirectCostsMonths,
    });
    if (isStartFromScratch) {
      for (const rn of [14, 15]) {
        const extraDcRow = byRow.get(rn);
        if (extraDcRow?.id) zeroRowActiveFyMonths_(extraDcRow);
      }
    }
    summary.overviewUpdated += 1;
  }

  if (canViewSalaries && Array.isArray(inPayload.dividendsMonths)) {
    prepareRowWrite({
      targetRowNum: 119,
      section: "dividend",
      existing: byRow.get(119) || null,
      nameStr: byRow.get(119)?.name || "Div in lieu of salary",
      delPctRaw: inPayload.dividendsDeliveryPct,
      months12: inPayload.dividendsMonths,
    });
    summary.dividendsUpdated += 1;
  }

  if (isStartFromScratch) {
    applyStartFromScratchSection_({
      section: "contractor",
      incomingItems: inContractors,
      allCandidateSlots: Array.from({ length: 15 }, (_, i) => 126 + i),
      maxLabel: "contractors",
    });
    applyStartFromScratchSection_({
      section: "expense",
      incomingItems: inExpenses,
      allCandidateSlots: [...Array.from({ length: 102 }, (_, i) => 150 + i), 149],
      maxLabel: "expense categories",
    });
  } else {
    const freeContractorSlots = findFreeBudgetSlots_(byRow, 126, 140, ymLookups);
    let conSlotIdx = 0;
    for (const item of inContractors) {
      const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
      if (!cleanName) continue;
      const matched = contractorByNorm.get(normalizeBudgetCategoryName(cleanName)) || null;
      let targetRowNum = matched?.sheet_row_num != null ? Number(matched.sheet_row_num) : null;
      let targetExisting = matched;
      if (!targetExisting) {
        if (conSlotIdx >= freeContractorSlots.length) {
          const err = new Error("Not enough free contractor slots remaining (maximum 15 contractors).");
          err.statusCode = 400;
          throw err;
        }
        const slot = freeContractorSlots[conSlotIdx++];
        targetRowNum = slot.rowNum;
        targetExisting = slot.existing;
      }
      prepareRowWrite({
        targetRowNum,
        section: "contractor",
        existing: targetExisting,
        nameStr: cleanName,
        delPctRaw: item?.deliveryPct,
        months12: Array.isArray(item?.months) ? item.months : [],
      });
      summary.contractorsUpdated += 1;
    }

    const freeExpenseSlots = findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);
    let expSlotIdx = 0;
    for (const item of inExpenses) {
      const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
      if (!cleanName) continue;
      const matched = expenseByNorm.get(normalizeBudgetCategoryName(cleanName)) || null;
      let targetRowNum = matched?.sheet_row_num != null ? Number(matched.sheet_row_num) : null;
      let targetExisting = matched;
      if (!targetExisting) {
        if (expSlotIdx < freeExpenseSlots.length) {
          const slot = freeExpenseSlots[expSlotIdx++];
          targetRowNum = slot.rowNum;
          targetExisting = slot.existing;
        } else {
          targetRowNum = null;
          targetExisting = null;
        }
      }
      prepareRowWrite({
        targetRowNum,
        section: "expense",
        existing: targetExisting,
        nameStr: cleanName,
        delPctRaw: item?.deliveryPct,
        months12: Array.isArray(item?.months) ? item.months : [],
      });
      summary.expensesUpdated += 1;
    }

    if (clearUnlisted && overwriteMode === "overwrite") {
      for (const r of scopedExistingRows) {
        const rn = Number(r.sheet_row_num);
        const isCon = r.section === "contractor" || (rn >= 126 && rn <= 140);
        const isExp = r.section === "expense" || (rn >= 149 && rn <= 251);
        if ((!isCon && !isExp) || !r.id || touchedRowNums.has(rn)) continue;
        if (!String(r.name || "").trim()) continue;
        zeroRowActiveFyMonths_(r);
        summary.clearedUnlisted += 1;
      }
    }
  }

  for (let i = 0; i < toDeleteIds.length; i += 100) {
    const slice = toDeleteIds.slice(i, i + 100);
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", slice);
    if (delErr) throw new Error(`Failed clearing existing Budget rows before import: ${delErr.message}`);
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Spreadsheet Imported",
    summary: `Imported budget spreadsheet into ${formatCleanFyLabel(rebuilt?.fyConfigs?.[cleanFyIdx]?.label, `FY${cleanFyIdx + 1}`)} (${summary.expensesUpdated} expense, ${summary.contractorsUpdated} contractor)`,
    details: { fyIdx: cleanFyIdx, mode: overwriteMode, clearUnlisted, ...summary, userEmail },
  }).catch(() => {});

  return {
    success: true,
    importSummary: summary,
    ...rebuilt,
  };
}

function resolveBudgetFyLabel_(fyIdx, { budHdrRow = null, cal = null, fyStartYm = "" } = {}) {
  const totalCol = fyIdx === 0 ? 19 : fyIdx === 1 ? 34 : 49;
  const rawHdr = budHdrRow ? formatCleanFyLabel(budHdrRow[String(totalCol)] || "", "") : "";
  if (rawHdr && !/^total$/i.test(rawHdr) && !/^fy[1-3]$/i.test(rawHdr)) {
    return rawHdr;
  }
  const cleanYm = String(fyStartYm || "").trim();
  if (/^\d{4}-\d{2}$/.test(cleanYm)) {
    const [y, m] = cleanYm.split("-").map(Number);
    if (Number.isInteger(y) && Number.isInteger(m) && m >= 1 && m <= 12) {
      const endDt = new Date(Date.UTC(y, m - 1 + 11, 1));
      return `FY${String(endDt.getUTCFullYear()).slice(-2)}`;
    }
  }
  const endYr = cal?.months?.[fyIdx * 12 + 11]?.year ?? null;
  if (endYr) return `FY${String(endYr).slice(-2)}`;
  return rawHdr || `FY${fyIdx + 1}`;
}

async function loadBudgetSectionCopySnapshot_({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
} = {}) {
  const cleanSection = String(section || "").trim().toLowerCase();
  if (!["salary", "contractor", "expense"].includes(cleanSection)) {
    const err = new Error("Section must be salary, contractor, or expense.");
    err.statusCode = 400;
    throw err;
  }

  const cleanTargetFyIdx = parseInt(targetFyIdx, 10);
  if (!Number.isInteger(cleanTargetFyIdx) || cleanTargetFyIdx < 0 || cleanTargetFyIdx > 9) {
    const err = new Error("targetFyIdx must be between 0 and 9.");
    err.statusCode = 400;
    throw err;
  }

  const rawSource =
    sourceFyIdx === null || sourceFyIdx === undefined || sourceFyIdx === ""
      ? cleanTargetFyIdx - 1
      : parseInt(sourceFyIdx, 10);
  if (!Number.isInteger(rawSource) || rawSource < 0 || rawSource > 9 || rawSource === cleanTargetFyIdx) {
    const err = new Error("sourceFyIdx must be a different valid financial year (0 to 9).");
    err.statusCode = 400;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, tki, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);

  const nbRow = perFyCtx?.nbRow || null;
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanTargetFyIdx });
  const fyStartYms = fyCtx.fyStartYms || ["", "", ""];
  const fy0StartYm = fyStartYms[0] || "";
  const sourceFyStartYm = fyStartYms[rawSource] || "";
  const targetFyStartYm = fyStartYms[cleanTargetFyIdx] || "";
  if (!sourceFyStartYm || !targetFyStartYm) {
    const err = new Error("Financial year calendar is not configured for this client.");
    err.statusCode = 400;
    throw err;
  }

  const cal =
    tki?.bridgeFyCalendar ||
    tki?.fyCalendar ||
    (tki?.fy_start_date ? computeFyCalendar(tki.sheet_fy_start_date || tki.fy_start_date, { fyCount: 3 }) : null);
  const budHdrRow = nbRow?.budget_rollups?.rows?.["0"] || {};
  const sourceFyLabel = resolveBudgetFyLabel_(rawSource, { budHdrRow, cal, fyStartYm: sourceFyStartYm });
  const targetFyLabel = resolveBudgetFyLabel_(cleanTargetFyIdx, { budHdrRow, cal, fyStartYm: targetFyStartYm });

  const sectionNoun =
    cleanSection === "salary"
      ? "employees"
      : cleanSection === "contractor"
        ? "contractors"
        : "expense categories";

  const srcStartCol = rawSource === 0 ? 6 : rawSource === 1 ? 21 : 36;
  const tgtStartCol = cleanTargetFyIdx === 0 ? 6 : cleanTargetFyIdx === 1 ? 21 : 36;

  // Compute virtual lazy-migrated view in memory first before making any DB mutations
  const lazyMigrationUpdates = [];
  const effectiveRows = (existingRows || []).map((r) => {
    const rn = Number(r?.sheet_row_num);
    if (!perFyEnabled && fy0StartYm && isPerFyBudgetSection(r?.section, Number.isInteger(rn) ? rn : null) && !String(r?.fy_start_ym || "").trim()) {
      if (r?.id) lazyMigrationUpdates.push({ id: r.id, patch: { fy_start_ym: fy0StartYm } });
      return { ...r, fy_start_ym: fy0StartYm };
    }
    return r;
  });

  const prevRollups = nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : { rowCount: 260, rows: {} };
  const rawPrevRules = Array.isArray(prevRollups.salaryIncreaseRules) ? prevRollups.salaryIncreaseRules : [];
  const migratedRules = rawPrevRules.map((r) => {
    if (!r || typeof r !== "object") return r;
    if (!perFyEnabled && fy0StartYm && !String(r.fyStartYm || "").trim()) {
      return { ...r, fyStartYm: fy0StartYm };
    }
    return r;
  });

  const isInSection = (r) => {
    const rn = Number(r?.sheet_row_num);
    if (cleanSection === "salary") return r?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
    if (cleanSection === "contractor") return r?.section === "contractor" || (Number.isInteger(rn) && rn >= 126 && rn <= 140);
    return r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
  };

  const hasSectionItemContent = (r, checkStartCol = srcStartCol) => {
    if (String(r?.name || "").trim() !== "") return true;
    if (cleanSection === "salary") return Number(r?.equiv_salary) > 0;
    const mv = resolveSemanticMonthlyColMap_(r, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    for (let m = 0; m < 12; m++) {
      if (Math.abs(parseNumericOrDefault_(mv[String(checkStartCol + m)], 0)) > 0.005) return true;
    }
    return false;
  };

  const allSourceRows = effectiveRows
    .filter(
      (r) =>
        isInSection(r) &&
        !isSystemBudgetCommissionExpenseItem(r) &&
        String(r?.fy_start_ym || "").trim() === sourceFyStartYm &&
        hasSectionItemContent(r, srcStartCol)
    )
    .sort((a, b) => (Number(a?.sheet_row_num) || Number(a?.sort_order) || 999) - (Number(b?.sheet_row_num) || Number(b?.sort_order) || 999));

  const targetFyStartSerial =
    cal?.months?.[cleanTargetFyIdx * 12]?.startSerial ?? parseBudgetDateToSerial(`${targetFyStartYm}-01`);
  const targetFyStartDate = targetFyStartSerial !== null ? formatBudgetDateDMmmYy(targetFyStartSerial) : "";
  const isRowHistoricalLeaver = (r) => {
    if (cleanSection !== "salary" || targetFyStartSerial === null) return false;
    const endStr = String(r?.end_date || "").trim();
    if (!endStr) return false;
    const endSerial = parseBudgetDateToSerial(endStr);
    if (endSerial === null) return false;
    return endSerial < targetFyStartSerial;
  };

  const targetExistingRows = effectiveRows.filter(
    (r) => isInSection(r) && !isSystemBudgetCommissionExpenseItem(r) && String(r?.fy_start_ym || "").trim() === targetFyStartYm
  );
  const targetExistingWithContentCount = targetExistingRows.filter((r) =>
    hasSectionItemContent(r, tgtStartCol)
  ).length;
  const targetExistingNormsSet = new Set(
    targetExistingRows.map((r) => normalizeBudgetCategoryName(r?.name)).filter(Boolean)
  );
  const allCandidateSlots =
    cleanSection === "salary"
      ? Array.from({ length: 55 }, (_, i) => 58 + i)
      : cleanSection === "contractor"
        ? Array.from({ length: 15 }, (_, i) => 126 + i)
        : [...Array.from({ length: 102 }, (_, i) => 150 + i), 149];
  const targetRowsIncludingSystem = effectiveRows.filter(
    (r) => isInSection(r) && String(r?.fy_start_ym || "").trim() === targetFyStartYm
  );
  const occupiedTargetSlots = new Set(
    targetRowsIncludingSystem.map((r) => Number(r?.sheet_row_num)).filter(Number.isInteger)
  );
  const normTargetCommByFy = normalizeBudgetCommissionsByFy(prevRollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(
    cleanSection === "expense" && normTargetCommByFy[targetFyStartYm]?.enabled
  );
  const usedTargetSlotCount = allCandidateSlots.filter((rn) => occupiedTargetSlots.has(rn)).length;
  const targetExistingRuleCount =
    cleanSection === "salary"
      ? filterSalaryIncreaseRulesForFy(migratedRules, targetFyStartYm, true).length
      : 0;

  const availableSourceFys = [0, 1, 2]
    .filter((idx) => idx !== cleanTargetFyIdx)
    .map((idx) => {
      const fyYm = fyStartYms[idx] || "";
      const fySrcStartCol = idx === 0 ? 6 : idx === 1 ? 21 : 36;
      const itemCount = fyYm
        ? effectiveRows.filter(
            (r) => isInSection(r) && String(r?.fy_start_ym || "").trim() === fyYm && hasSectionItemContent(r, fySrcStartCol)
          ).length
        : 0;
      const ruleCount =
        cleanSection === "salary" && fyYm
          ? filterSalaryIncreaseRulesForFy(migratedRules, fyYm, true).length
          : 0;
      return {
        fyIdx: idx,
        fyStartYm: fyYm,
        label: resolveBudgetFyLabel_(idx, { budHdrRow, cal, fyStartYm: fyYm }),
        itemCount,
        ruleCount,
      };
    });

  // Build opaque preview items & rule matchers without exposing sheet coordinates
  const keyById = new Map();
  const keyByRow = new Map();
  const keysByNormName = new Map();
  const empNameByKey = new Map();
  const previewSourceItems = allSourceRows.map((r, idx) => {
    const sourceKey = r?.id ? String(r.id) : `src_${idx}`;
    const rawName = stripSheetTextEscape(String(r?.name || "").trim());
    const normName = normalizeBudgetCategoryName(rawName);
    if (r?.id) keyById.set(String(r.id), sourceKey);
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn)) keyByRow.set(rn, sourceKey);
    if (normName) {
      if (!keysByNormName.has(normName)) keysByNormName.set(normName, []);
      keysByNormName.get(normName).push(sourceKey);
    }
    empNameByKey.set(sourceKey, rawName);

    const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(r?.delivery_pct, cleanSection === "contractor" ? 1 : 0)));
    const deliveryPct = round2(delFrac * 100);
    const existsInTarget = Boolean(normName && targetExistingNormsSet.has(normName));

    if (cleanSection === "salary") {
      return {
        sourceKey,
        name: rawName,
        normName,
        equivSalary: round2(Number(r?.equiv_salary) || 0),
        startDate: r?.start_date ? formatBudgetDateDMmmYy(r.start_date) : "",
        endDate: r?.end_date ? formatBudgetDateDMmmYy(r.end_date) : "",
        deliveryPct,
        isHistoricalLeaver: isRowHistoricalLeaver(r),
        existsInTarget,
        annualTotal: 0,
        nonZeroMonthCount: 0,
      };
    }

    const srcMonthly = resolveSemanticMonthlyColMap_(r, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let annualTotal = 0;
    let nonZeroMonthCount = 0;
    for (let m = 0; m < 12; m++) {
      const val = round2(parseNumericOrDefault_(srcMonthly[String(srcStartCol + m)], 0));
      if (Math.abs(val) > 0.005) {
        annualTotal = round2(annualTotal + val);
        nonZeroMonthCount++;
      }
    }
    return {
      sourceKey,
      name: rawName,
      normName,
      equivSalary: 0,
      startDate: "",
      endDate: "",
      deliveryPct,
      isHistoricalLeaver: false,
      existsInTarget,
      isCommissionLikeCategory: cleanSection === "expense" && isExternalCommissionExpenseCategoryName(rawName),
      annualTotal,
      nonZeroMonthCount,
    };
  });

  const previewSourceRules = [];
  if (cleanSection === "salary") {
    const yearDelta = cleanTargetFyIdx - rawSource;
    const sourceRules = filterSalaryIncreaseRulesForFy(migratedRules, sourceFyStartYm, true);
    for (const sr of sourceRules) {
      if (!sr || typeof sr !== "object") continue;
      const shiftedEffectiveDate = shiftBudgetDateByYears(sr.effectiveDate || "", yearDelta);
      if (sr.scope !== "all") {
        const idMatchKey = sr.employeeId ? keyById.get(String(sr.employeeId)) || "" : "";
        const rowMatchKey = Number.isInteger(Number(sr.sheetRow)) ? keyByRow.get(Number(sr.sheetRow)) || "" : "";
        const normEmpName = normalizeBudgetCategoryName(sr.employeeName);
        const nameMatchKeys = normEmpName ? [...(keysByNormName.get(normEmpName) || [])] : [];
        previewSourceRules.push({
          id: String(sr.id || ""),
          scope: "employee",
          label: String(sr.label || "").trim(),
          adjustmentType: sr.adjustmentType || "pct",
          value: Number(sr.value) || 0,
          effectiveDate: String(sr.effectiveDate || "").trim(),
          shiftedEffectiveDate,
          enabled: sr.enabled !== false,
          employeeName: String(sr.employeeName || "").trim(),
          idMatchKey,
          rowMatchKey,
          nameMatchKeys,
          excludedMatchers: [],
        });
      } else {
        const excludedMatchers = [];
        for (const eid of Array.isArray(sr.excludedEmployeeIds) ? sr.excludedEmployeeIds : []) {
          const mk = keyById.get(String(eid)) || "";
          excludedMatchers.push({
            idMatchKey: mk,
            rowMatchKey: "",
            nameMatchKeys: [],
            name: empNameByKey.get(mk) || "",
          });
        }
        for (const er of Array.isArray(sr.excludedSheetRows) ? sr.excludedSheetRows : []) {
          const mk = keyByRow.get(Number(er)) || "";
          excludedMatchers.push({
            idMatchKey: "",
            rowMatchKey: mk,
            nameMatchKeys: [],
            name: empNameByKey.get(mk) || "",
          });
        }
        for (const en of Array.isArray(sr.excludedEmployeeNames) ? sr.excludedEmployeeNames : []) {
          const normEx = normalizeBudgetCategoryName(en);
          excludedMatchers.push({
            idMatchKey: "",
            rowMatchKey: "",
            nameMatchKeys: normEx ? [...(keysByNormName.get(normEx) || [])] : [],
            name: String(en || "").trim(),
          });
        }
        previewSourceRules.push({
          id: String(sr.id || ""),
          scope: "all",
          label: String(sr.label || "").trim(),
          adjustmentType: sr.adjustmentType || "pct",
          value: Number(sr.value) || 0,
          effectiveDate: String(sr.effectiveDate || "").trim(),
          shiftedEffectiveDate,
          enabled: sr.enabled !== false,
          employeeName: "",
          idMatchKey: "",
          rowMatchKey: "",
          nameMatchKeys: [],
          excludedMatchers,
        });
      }
    }
  }

  return {
    sbCtx,
    cleanClientId,
    cleanMasterId,
    supabase,
    cleanSection,
    cleanTargetFyIdx,
    rawSource,
    nbRow,
    perFyEnabled,
    ymLookups,
    fy0StartYm,
    sourceFyStartYm,
    targetFyStartYm,
    sourceFyLabel,
    targetFyLabel,
    targetFyStartDate,
    sectionNoun,
    srcStartCol,
    tgtStartCol,
    lazyMigrationUpdates,
    prevRollups,
    migratedRules,
    allSourceRows,
    isRowHistoricalLeaver,
    targetExistingRows,
    targetExistingWithContentCount,
    targetExistingNormsSet,
    allCandidateSlots,
    usedTargetSlotCount,
    targetExistingRuleCount,
    availableSourceFys,
    previewSourceItems,
    previewSourceRules,
  };
}

/**
 * Read-only preview of copying employees, contractors, or other expenses from a source FY
 * into a target FY. Computes lazy migration purely in memory with zero database writes.
 */
export async function previewCopyBudgetSectionFromPrevFy({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
} = {}) {
  const snap = await loadBudgetSectionCopySnapshot_({
    clientName,
    clientSheetId,
    masterSheetId,
    section,
    targetFyIdx,
    sourceFyIdx,
  });

  return {
    success: true,
    section: snap.cleanSection,
    sourceFyIdx: snap.rawSource,
    targetFyIdx: snap.cleanTargetFyIdx,
    sourceFyStartYm: snap.sourceFyStartYm,
    targetFyStartYm: snap.targetFyStartYm,
    targetFyHasBudgetCommissions: snap.targetFyHasBudgetCommissions,
    sourceFyLabel: snap.sourceFyLabel,
    targetFyLabel: snap.targetFyLabel,
    targetFyStartDate: snap.targetFyStartDate,
    perFyListsEnabled: snap.perFyEnabled,
    slotCapacity: snap.allCandidateSlots.length,
    usedTargetSlotCount: snap.usedTargetSlotCount,
    targetExistingCount: snap.targetExistingWithContentCount,
    targetExistingRuleCount: snap.targetExistingRuleCount,
    targetExistingNorms: [...snap.targetExistingNormsSet],
    availableSourceFys: snap.availableSourceFys,
    sourceItems: snap.previewSourceItems,
    sourceRules: snap.previewSourceRules,
  };
}

/**
 * Copies employees, contractors, or other expenses from a source FY (typically the previous FY)
 * into a target FY under the independent per-FY model. Lazily tags any untagged legacy items
 * with FY1 if `perFyListsEnabled` is not yet enabled, without mutating DB if the source FY is empty.
 */
export async function copyBudgetSectionFromPrevFy({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
  copySalaryIncreaseRules = false,
  copyTemporaryAdjustments = false,
  copyPlannedBonuses = false,
  copyNonOperating = false,
  includeMonthlyAmounts = true,
  excludeHistoricalLeavers = true,
  replaceExisting = true,
  userEmail = "",
}) {
  if (String(section || "").trim().toLowerCase() === "non_operating") {
    const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
      clientName,
      clientSheetId,
      masterSheetId,
    });
    const supabase = getSupabaseAdmin();
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    const tgtCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: targetFyIdx });
    const srcIdxResolved =
      sourceFyIdx !== null && sourceFyIdx !== undefined && sourceFyIdx !== ""
        ? parseInt(sourceFyIdx, 10)
        : Math.max(0, tgtCtx.cleanFyIdx - 1);
    const srcCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: srcIdxResolved });
    if (!ISO_YM_RE.test(tgtCtx.fyStartYm) || !ISO_YM_RE.test(srcCtx.fyStartYm)) {
      const err = new Error("Valid source and target financial years are required.");
      err.statusCode = 400;
      throw err;
    }
    const { nbRow } = await loadBudgetPerFyContext_(supabase, sbCtx, []);
    assertBudgetFyEditableFromRollups({
      rollups: nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: tgtCtx.cleanFyIdx,
      fyStartYm: tgtCtx.fyStartYm,
    });
    const allNonOp = normalizeBudgetNonOperatingByFy(nbRow?.budget_rollups?.nonOperatingByFy);
    const srcNonOp = allNonOp[srcCtx.fyStartYm];
    if (!srcNonOp) {
      const err = new Error(`No non-operating items found in ${srcCtx.fyStartYm} to copy.`);
      err.statusCode = 400;
      throw err;
    }
    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const existing = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
      return {
        ...prev,
        nonOperatingByFy: {
          ...existing,
          [tgtCtx.fyStartYm]: {
            ...srcNonOp,
            nonOpIncomeMonths: [...(srcNonOp.nonOpIncomeMonths || new Array(12).fill(0))],
            nonOpExpenseMonths: [...(srcNonOp.nonOpExpenseMonths || new Array(12).fill(0))],
          },
        },
      };
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Non-Operating Items Copied",
      summary: `Copied non-operating items from ${srcCtx.fyStartYm} to ${tgtCtx.fyStartYm}`,
      details: { sourceFyStartYm: srcCtx.fyStartYm, targetFyStartYm: tgtCtx.fyStartYm, userEmail },
    }).catch(() => {});
    return { success: true, section: "non_operating", ...rebuilt };
  }

  const snap = await loadBudgetSectionCopySnapshot_({
    clientName,
    clientSheetId,
    masterSheetId,
    section,
    targetFyIdx,
    sourceFyIdx,
  });

  const {
    sbCtx,
    cleanClientId,
    cleanMasterId,
    supabase,
    cleanSection,
    cleanTargetFyIdx,
    rawSource,
    nbRow,
    ymLookups,
    sourceFyStartYm,
    targetFyStartYm,
    sourceFyLabel,
    targetFyLabel,
    sectionNoun,
    srcStartCol,
    tgtStartCol,
    lazyMigrationUpdates,
    prevRollups,
    migratedRules,
    allSourceRows,
    isRowHistoricalLeaver,
    targetExistingRows,
    allCandidateSlots,
  } = snap;
  assertBudgetFyEditableFromRollups({
    rollups: prevRollups,
    ymLookups,
    fyIdx: cleanTargetFyIdx,
    fyStartYm: targetFyStartYm,
    touchesSalariesOrDividends: cleanSection === "salary",
  });

  let sourceItems = allSourceRows;
  if (cleanSection === "salary" && excludeHistoricalLeavers) {
    sourceItems = sourceItems.filter((r) => !isRowHistoricalLeaver(r));
  }

  if (sourceItems.length === 0) {
    const err = new Error(`No ${sectionNoun} found in ${sourceFyLabel} to copy.`);
    err.statusCode = 400;
    throw err;
  }

  const existingTargetNorms = new Set(
    replaceExisting
      ? []
      : targetExistingRows.map((r) => normalizeBudgetCategoryName(r?.name)).filter(Boolean)
  );
  const usedTargetSlots = new Set(
    replaceExisting
      ? []
      : targetExistingRows.map((r) => Number(r?.sheet_row_num)).filter(Number.isInteger)
  );
  const freeTargetSlots = allCandidateSlots.filter((rn) => !usedTargetSlots.has(rn));

  const itemsToClone = [];
  for (const src of sourceItems) {
    const norm = normalizeBudgetCategoryName(src?.name);
    if (!replaceExisting && norm && existingTargetNorms.has(norm)) continue;
    itemsToClone.push(src);
    if (norm) existingTargetNorms.add(norm);
  }

  if (itemsToClone.length > freeTargetSlots.length) {
    const err = new Error(
      `Only ${freeTargetSlots.length} free ${sectionNoun} slot(s) remaining in ${targetFyLabel} (need ${itemsToClone.length}).`
    );
    err.statusCode = 400;
    throw err;
  }

  const { schemaReady: copyParitySchemaReady } = await checkBudgetSalaryParitySchemaStatus(supabase);
  const toInsert = [];
  const oldIdToNew = new Map();
  const oldRowToNew = new Map();
  const normNameToNew = new Map();

  for (let i = 0; i < itemsToClone.length; i++) {
    const src = itemsToClone[i];
    const targetRowNum = freeTargetSlots[i];
    const newId = crypto.randomUUID();
    const r0 = targetRowNum - 1;
    const rawName = stripSheetTextEscape(String(src?.name || "").trim());
    const safeName = sanitizeFormulaInput(rawName);
    const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(src?.delivery_pct, cleanSection === "contractor" ? 1 : 0)));
    const delPctStr = `${round2(delFrac * 100)}%`;

    const rawScalars = {};
    const customFormulas = {};
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, delPctStr);

    if (cleanSection === "salary") {
      const srcFields = resolveBudgetSalaryFields(src);
      const equivSalary = round2(srcFields.equivSalary);
      const fteSalary = round2(srcFields.fteSalary);
      const fte = srcFields.fte;
      const pensionOptIn = srcFields.hasPension;
      rawScalars._fteSalary = fteSalary;
      rawScalars._fte = fte;
      rawScalars._pensionOptIn = pensionOptIn;
      const startFormatted = src?.start_date ? formatBudgetDateDMmmYy(src.start_date) : "";
      const endFormatted = src?.end_date ? formatBudgetDateDMmmYy(src.end_date) : "";
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, equivSalary);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);

      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, "salary", targetFyStartYm),
        id: newId,
        fy_start_ym: targetFyStartYm,
        name: rawName,
        equiv_salary: equivSalary,
        ...(copyParitySchemaReady ? { fte_salary: fteSalary, fte, pension_opt_in: pensionOptIn } : {}),
        start_date: startFormatted,
        end_date: endFormatted,
        delivery_pct: delFrac,
        raw_scalars: rawScalars,
      });

      const metaObj = { id: newId, sheetRow: targetRowNum, name: rawName };
      if (src?.id) oldIdToNew.set(String(src.id), metaObj);
      const srcRn = Number(src?.sheet_row_num);
      if (Number.isInteger(srcRn)) oldRowToNew.set(srcRn, metaObj);
      const normName = normalizeBudgetCategoryName(rawName);
      if (normName && !normNameToNew.has(normName)) normNameToNew.set(normName, metaObj);
    } else {
      const tgtMonthly = {};
      if (includeMonthlyAmounts) {
        const srcMonthly = resolveSemanticMonthlyColMap_(src, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
        for (let m = 0; m < 12; m++) {
          const val = round2(parseNumericOrDefault_(srcMonthly[String(srcStartCol + m)], 0));
          if (cleanSection === "expense" || Math.abs(val) > 0.005) {
            tgtMonthly[String(tgtStartCol + m)] = val;
          }
        }
      }
      const monthlyYm = convertColMapToYmMap(tgtMonthly, ymLookups.Budget.colToYm);

      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, cleanSection, targetFyStartYm),
        id: newId,
        fy_start_ym: targetFyStartYm,
        name: rawName,
        delivery_pct: delFrac,
        raw_scalars: rawScalars,
        monthly_values: tgtMonthly,
        monthly_ym_values: monthlyYm,
      });
    }
  }

  // Persist lazy migration updates (if any), replace-mode deletions, and new inserts
  if (replaceExisting && targetExistingRows.length > 0) {
    const delIds = targetExistingRows.map((r) => r.id).filter(Boolean);
    if (delIds.length > 0) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", delIds);
      if (delErr) throw new Error(`Failed replacing target FY ${sectionNoun}: ${delErr.message}`);
    }
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
    toInsert,
    toUpdate: lazyMigrationUpdates,
  });

  // Update budget_rollups.perFyListsEnabled and optionally copy & shift salary increase rules
  const yearDelta = cleanTargetFyIdx - rawSource;
  let nextRules = migratedRules;
  let copiedRulesCount = 0;

  if (cleanSection === "salary" && copySalaryIncreaseRules) {
    const sourceRules = filterSalaryIncreaseRulesForFy(migratedRules, sourceFyStartYm, true);
    const clonedRules = [];
    for (const sr of sourceRules) {
      if (!sr || typeof sr !== "object") continue;
      const shiftedDate = shiftBudgetDateByYears(sr.effectiveDate || "", yearDelta);
      if (sr.scope !== "all") {
        const mappedEmp =
          (sr.employeeId && oldIdToNew.get(String(sr.employeeId))) ||
          (Number.isInteger(Number(sr.sheetRow)) && oldRowToNew.get(Number(sr.sheetRow))) ||
          (sr.employeeName && normNameToNew.get(normalizeBudgetCategoryName(sr.employeeName))) ||
          null;
        if (!mappedEmp) continue;
        clonedRules.push({
          ...sr,
          id: `inc_${crypto.randomUUID()}`,
          fyStartYm: targetFyStartYm,
          employeeId: mappedEmp.id,
          sheetRow: mappedEmp.sheetRow,
          employeeName: mappedEmp.name,
          effectiveDate: shiftedDate,
          createdAt: new Date().toISOString(),
        });
      } else {
        const nextExclIds = [];
        const nextExclRows = [];
        const nextExclNames = [];
        const addExcl = (emp) => {
          if (!emp) return;
          if (!nextExclIds.includes(emp.id)) nextExclIds.push(emp.id);
          if (!nextExclRows.includes(emp.sheetRow)) nextExclRows.push(emp.sheetRow);
          if (!nextExclNames.includes(emp.name)) nextExclNames.push(emp.name);
        };
        for (const eid of Array.isArray(sr.excludedEmployeeIds) ? sr.excludedEmployeeIds : []) {
          addExcl(oldIdToNew.get(String(eid)));
        }
        for (const er of Array.isArray(sr.excludedSheetRows) ? sr.excludedSheetRows : []) {
          addExcl(oldRowToNew.get(Number(er)));
        }
        for (const en of Array.isArray(sr.excludedEmployeeNames) ? sr.excludedEmployeeNames : []) {
          addExcl(normNameToNew.get(normalizeBudgetCategoryName(en)));
        }
        clonedRules.push({
          ...sr,
          id: `inc_${crypto.randomUUID()}`,
          fyStartYm: targetFyStartYm,
          excludedEmployeeIds: nextExclIds,
          excludedSheetRows: nextExclRows,
          excludedEmployeeNames: nextExclNames,
          effectiveDate: shiftedDate,
          createdAt: new Date().toISOString(),
        });
      }
    }
    copiedRulesCount = clonedRules.length;
    if (replaceExisting) {
      nextRules = [
        ...migratedRules.filter((r) => String(r?.fyStartYm || "").trim() !== targetFyStartYm),
        ...clonedRules,
      ];
    } else {
      nextRules = [...migratedRules, ...clonedRules];
    }
  }

  const prevPlannedBonuses = normalizeBudgetPlannedBonuses(prevRollups.plannedBonuses);
  let nextPlannedBonuses = prevPlannedBonuses;
  if (cleanSection === "salary" && copyPlannedBonuses) {
    const shiftYmByMonths_ = (ymStr, deltaMonths) => {
      const m = String(ymStr || "").trim().match(/^(\d{4})-(\d{2})$/);
      if (!m) return "";
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + deltaMonths, 1));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    };
    const deltaMonths = yearDelta * 12;
    const sourceBonuses = prevPlannedBonuses.filter(
      (b) => String(b?.fyStartYm || "").trim() === sourceFyStartYm
    );
    const clonedBonuses = [];
    for (const sb of sourceBonuses) {
      const mappedEmp =
        (sb.budgetItemId && oldIdToNew.get(String(sb.budgetItemId))) ||
        (Number.isInteger(Number(sb.sheetRow)) && oldRowToNew.get(Number(sb.sheetRow))) ||
        (sb.employeeName && normNameToNew.get(normalizeBudgetCategoryName(sb.employeeName))) ||
        null;
      const shiftedPeriodYm = shiftYmByMonths_(sb.periodYm, deltaMonths);
      if (!mappedEmp || !shiftedPeriodYm) continue;
      clonedBonuses.push({
        ...sb,
        id: `pb_${crypto.randomUUID()}`,
        fyStartYm: targetFyStartYm,
        periodYm: shiftedPeriodYm,
        budgetItemId: mappedEmp.id,
        sheetRow: mappedEmp.sheetRow,
        employeeName: mappedEmp.name,
      });
    }
    nextPlannedBonuses = replaceExisting
      ? [
          ...prevPlannedBonuses.filter((b) => String(b?.fyStartYm || "").trim() !== targetFyStartYm),
          ...clonedBonuses,
        ]
      : [...prevPlannedBonuses, ...clonedBonuses];
  }

  const prevNonOpMap = normalizeBudgetNonOperatingByFy(prevRollups.nonOperatingByFy);
  let nextNonOpMap = prevNonOpMap;
  if (copyNonOperating && sourceFyStartYm && targetFyStartYm && prevNonOpMap[sourceFyStartYm]) {
    nextNonOpMap = {
      ...prevNonOpMap,
      [targetFyStartYm]: {
        ...prevNonOpMap[sourceFyStartYm],
        nonOpIncomeMonths: [...(prevNonOpMap[sourceFyStartYm].nonOpIncomeMonths || new Array(12).fill(0))],
        nonOpExpenseMonths: [...(prevNonOpMap[sourceFyStartYm].nonOpExpenseMonths || new Array(12).fill(0))],
      },
    };
  }

  const nextRollups = {
    ...prevRollups,
    perFyListsEnabled: true,
    salaryIncreaseRules: nextRules,
    plannedBonuses: nextPlannedBonuses,
    nonOperatingByFy: nextNonOpMap,
  };
  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving per-FY budget configuration: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating per-FY budget configuration: ${insErr.message}`);
  }

  if (cleanSection === "salary" && copyTemporaryAdjustments) {
    const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
    if (adjStatus.schemaReady) {
      const { data: srcAdjs } = await Promise.resolve(
        supabase
          .from("pulse_employee_adjustments")
          .select("id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note")
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "budget")
          .eq("fy_start_ym", sourceFyStartYm)
          .range(0, 999)
      ).catch(() => ({ data: [] }));
      if (replaceExisting) {
        await Promise.resolve(
          supabase
            .from("pulse_employee_adjustments")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("scope", "budget")
            .eq("fy_start_ym", targetFyStartYm)
        ).catch(() => {});
      }
      const clonedAdjs = [];
      for (const sa of srcAdjs || []) {
        const mappedEmp =
          (sa.budget_item_id && oldIdToNew.get(String(sa.budget_item_id))) ||
          (Number.isInteger(Number(sa.sheet_row_num)) && oldRowToNew.get(Number(sa.sheet_row_num))) ||
          null;
        if (!mappedEmp?.id) continue;
        const shiftedStart = shiftBudgetDateByYears(sa.start_date || "", yearDelta);
        const shiftedEnd = shiftBudgetDateByYears(sa.end_date || "", yearDelta);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftedStart) || !/^\d{4}-\d{2}-\d{2}$/.test(shiftedEnd)) continue;
        clonedAdjs.push({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          scope: "budget",
          employee_id: null,
          budget_item_id: mappedEmp.id,
          sheet_row_num: mappedEmp.sheetRow ?? null,
          fy_start_ym: targetFyStartYm,
          adjustment_type: sa.adjustment_type,
          label: sa.label || "",
          start_date: shiftedStart,
          end_date: shiftedEnd,
          enabled: sa.enabled !== false,
          config: sa.config || {},
          note: sa.note || "",
          created_by: String(userEmail || "").slice(0, 120),
        });
      }
      if (clonedAdjs.length > 0) {
        await Promise.resolve(supabase.from("pulse_employee_adjustments").insert(clonedAdjs)).catch(() => {});
      }
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Section Copied Across FY",
    summary: `Copied ${toInsert.length} ${sectionNoun}${copiedRulesCount > 0 ? ` and ${copiedRulesCount} salary increase rule(s)` : ""} from ${sourceFyLabel} to ${targetFyLabel}`,
    details: {
      section: cleanSection,
      sourceFyIdx: rawSource,
      targetFyIdx: cleanTargetFyIdx,
      sourceFyLabel,
      targetFyLabel,
      copiedCount: toInsert.length,
      copiedRulesCount,
      replaceExisting,
      includeMonthlyAmounts,
      excludeHistoricalLeavers,
      userEmail,
    },
  }).catch(() => {});

  return {
    success: true,
    section: cleanSection,
    sourceFyIdx: rawSource,
    targetFyIdx: cleanTargetFyIdx,
    sourceFyLabel,
    targetFyLabel,
    copiedCount: toInsert.length,
    copiedRulesCount,
    ...rebuilt,
  };
}

/**
 * Saves per-FY client Targets (custom monthly values, spread annual total, or
 * "Use budget figures" toggle) into `pulse_nb_to_find` (`budget_rollups.targetsConfig`
 * + linked `NBtoFind` Row 10 / Cell A12) and recomputes `NBtoFind` + `Dashboard`
 * (EoM Management Reporting rows 88-90 & 93-95) without touching Google Sheet Dashboard.
 */
export async function saveClientTargets({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyStartYm = "",
  fyIdx = 0,
  useBudget = undefined,
  monthlyTargetsByYm = undefined,
  spreadAnnualTotal = undefined,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const cleanFyStartYm = String(fyStartYm || "").trim();
  if (!ISO_YM_RE.test(cleanFyStartYm)) {
    throw new Error("A valid financial year start month (YYYY-MM) is required.");
  }

  let [{ data: existingNb, error: nbErr }, dash88Res, ymLookups, tki] = await Promise.all([
    supabase.from("pulse_nb_to_find").select("*").eq("client_id", sbCtx.clientId).maybeSingle(),
    supabase
      .from("pulse_financial_statements")
      .select("fy1_months, fy2_months, fy3_months, fy_months_by_index, raw_row")
      .eq("client_id", sbCtx.clientId)
      .eq("statement_type", "dashboard")
      .eq("row_index", 88)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  if (nbErr) throw new Error(`Failed loading client targets: ${nbErr.message}`);
  if (!existingNb?.id) {
    const { ensureNbToFindRowDirect_ } = await import("./relationalWorkspaceCashService.js");
    existingNb = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  // Build 12 YYYY-MM keys for the target FY and resolve NBtoFind col mappings
  const [fyStartYear, fyStartMon] = cleanFyStartYm.split("-").map(Number);
  const targetFyMonthYms = [];
  for (let m = 0; m < 12; m++) {
    const d = new Date(Date.UTC(fyStartYear, fyStartMon - 1 + m, 1));
    targetFyMonthYms.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }

  const nbtfYmToCol = new Map(ymLookups?.NBtoFind?.ymToCol || []);
  const nbtfColToYm = new Map(ymLookups?.NBtoFind?.colToYm || []);
  if ((nbtfYmToCol.size < 36 || nbtfColToYm.size < 36) && tki) {
    const cal = tki.bridgeFyCalendar || tki.fyCalendar || (tki.fy_start_date ? computeFyCalendar(tki.sheet_fy_start_date || tki.fy_start_date) : null);
    if (Array.isArray(cal?.months)) {
      for (let i = 0; i < Math.min(36, cal.months.length); i++) {
        const ym = cal.months[i]?.ym;
        const c = MONTHLY_36_COLS[i];
        if (ym && Number.isInteger(c)) {
          if (!nbtfYmToCol.has(ym)) nbtfYmToCol.set(ym, c);
          if (!nbtfColToYm.has(c)) nbtfColToYm.set(c, ym);
        }
      }
    }
  }

  const activeFyStartYms = [6, 21, 36]
    .map((c) => nbtfColToYm.get(c))
    .filter((ym) => ym && ISO_YM_RE.test(ym));
  if (!activeFyStartYms.includes(cleanFyStartYm)) {
    activeFyStartYms.push(cleanFyStartYm);
  }

  const prevBudRollups =
    existingNb.budget_rollups && typeof existingNb.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(existingNb.budget_rollups))
      : {};
  const targetsConfig = normalizeTargetsConfig(prevBudRollups.targetsConfig);

  const rawCells = existingNb.raw_cells && typeof existingNb.raw_cells === "object" ? { ...existingNb.raw_cells } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existingNb, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });
  const incTargets = resolveSemanticMonthlyColMap_(
    existingNb,
    "ym_total_income_targets",
    "total_income_targets",
    nbtfYmToCol
  );
  const ymTotalIncomeTargets =
    existingNb.ym_total_income_targets && typeof existingNb.ym_total_income_targets === "object"
      ? { ...existingNb.ym_total_income_targets }
      : {};
  const fieldFormulas =
    existingNb.field_formulas && typeof existingNb.field_formulas === "object"
      ? { ...existingNb.field_formulas }
      : {};

  const setCustomMonthTarget = (ym, numVal) => {
    targetsConfig.customTargetsByYm[ym] = numVal;
    ymTotalIncomeTargets[ym] = numVal;
    const colIdx = nbtfYmToCol.get(ym);
    if (Number.isInteger(colIdx)) {
      applyNormalizedCellWrite_(rawCells, customFormulas, `9:${colIdx}`, "NBtoFind", 9, colIdx, numVal);
      incTargets[String(colIdx)] = numVal;
    } else {
      delete fieldFormulas[`total_income_targets:${ym}`];
      delete fieldFormulas[`total_income_targets:ym:${ym}`];
    }
  };

  const clearR10Month = (ym) => {
    delete ymTotalIncomeTargets[ym];
    const colIdx = nbtfYmToCol.get(ym);
    if (Number.isInteger(colIdx)) {
      delete rawCells[`9:${colIdx}`];
      delete incTargets[String(colIdx)];
      delete customFormulas[`9:${colIdx}`];
      delete customFormulas[`fg:9:${colIdx}`];
      delete customFormulas[`total_income_targets:${colIdx}`];
    }
    delete fieldFormulas[`total_income_targets:${ym}`];
    delete fieldFormulas[`total_income_targets:ym:${ym}`];
  };

  let activitySummary = "";
  if (spreadAnnualTotal !== undefined && spreadAnnualTotal !== null) {
    const cleanAnnual = parseFiniteTargetNumber(spreadAnnualTotal);
    if (cleanAnnual === null) {
      throw new Error("Invalid annual target amount provided for spread.");
    }
    const monthlyVal = Math.round(cleanAnnual / 12);
    targetsConfig.useBudgetByFy[cleanFyStartYm] = false;
    for (const ym of targetFyMonthYms) {
      setCustomMonthTarget(ym, monthlyVal);
    }
    activitySummary = `Spread annual target (${Math.round(cleanAnnual)}) evenly across ${targetFyMonthYms[0]}..${targetFyMonthYms[11]}`;
  } else if (useBudget === true) {
    targetsConfig.useBudgetByFy[cleanFyStartYm] = true;
    for (const ym of targetFyMonthYms) {
      clearR10Month(ym);
    }
    activitySummary = `Enabled "Use budget figures" for targets (${cleanFyStartYm})`;
  } else {
    targetsConfig.useBudgetByFy[cleanFyStartYm] = false;
    const incomingMap =
      monthlyTargetsByYm && typeof monthlyTargetsByYm === "object" && !Array.isArray(monthlyTargetsByYm)
        ? monthlyTargetsByYm
        : {};
    const incomingEntries = Object.entries(incomingMap);
    if (incomingEntries.length > 60) {
      throw new Error("Too many monthly target entries (max 60).");
    }

    // Build fallback lookup (existing custom -> Dashboard R88 -> Budget R26 -> 0) so unchecking never zeroes out months
    const all36Yms = MONTHLY_36_COLS.map((c) => nbtfColToYm.get(c) || "");
    const dashByYm = extractDashR88ByYmFromStmtRow_(dash88Res?.data || null, all36Yms, activeFyStartYms);
    const budR26Row = prevBudRollups?.rows?.["25"] || {};
    const budByYm = {};
    for (const c of MONTHLY_36_COLS) {
      const ym = nbtfColToYm.get(c);
      const v = parseFiniteTargetNumber(budR26Row[String(c)]);
      if (ym && v !== null) budByYm[ym] = v;
    }

    for (const [ym, rawV] of incomingEntries) {
      if (TARGET_PROTOTYPE_KEYS.has(ym) || !ISO_YM_RE.test(ym)) continue;
      const num = parseFiniteTargetNumber(rawV);
      if (num === null) {
        setCustomMonthTarget(ym, 0);
      } else {
        setCustomMonthTarget(ym, num);
      }
    }

    for (const ym of targetFyMonthYms) {
      if (Object.prototype.hasOwnProperty.call(incomingMap, ym)) continue;
      if (Object.prototype.hasOwnProperty.call(targetsConfig.customTargetsByYm, ym)) {
        setCustomMonthTarget(ym, targetsConfig.customTargetsByYm[ym]);
        continue;
      }
      const existingR10 = parseFiniteTargetNumber(ymTotalIncomeTargets[ym]);
      const fallback =
        existingR10 !== null
          ? existingR10
          : Object.prototype.hasOwnProperty.call(dashByYm, ym)
            ? dashByYm[ym]
            : Object.prototype.hasOwnProperty.call(budByYm, ym)
              ? budByYm[ym]
              : 0;
      setCustomMonthTarget(ym, fallback);
    }
    activitySummary = `Updated monthly targets for ${cleanFyStartYm}`;
  }

  const prevA12IsYes = String(existingNb.use_budget_for_targets || "").trim().toLowerCase() === "yes";
  const nextA12 = computeDerivedNbA12Flag({
    targetsConfig,
    fyStartYms: activeFyStartYms,
    prevLegacyUseBudget: existingNb.use_budget_for_targets || "No",
  });
  if (!prevA12IsYes && nextA12 === "Yes" && targetsConfig.defaultUseBudget === null) {
    targetsConfig.defaultUseBudget = false;
  }
  applyNormalizedCellWrite_(rawCells, customFormulas, "11:0", "NBtoFind", 11, 0, nextA12);

  prevBudRollups.targetsConfig = targetsConfig;

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: fieldFormulas,
      field_notes: existingNb.field_notes,
    },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const mergedYmTotalIncome = mergePreservedOutOfWindowYmMap_(
    ymTotalIncomeTargets,
    convertColMapToYmMap(incTargets, nbtfColToYm),
    nbtfYmToCol
  );
  // Ensure cleared months stay deleted if useBudget === true for cleanFyStartYm
  if (targetsConfig.useBudgetByFy[cleanFyStartYm] === true) {
    for (const ym of targetFyMonthYms) {
      delete mergedYmTotalIncome[ym];
    }
  }

  const { error: updErr } = await supabase
    .from("pulse_nb_to_find")
    .update({
      use_budget_for_targets: nextA12,
      total_income_targets: incTargets,
      ym_total_income_targets: mergedYmTotalIncome,
      budget_rollups: prevBudRollups,
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
      updated_at: new Date().toISOString(),
    })
    .eq("id", existingNb.id);
  if (updErr) throw new Error(`Failed saving client targets: ${updErr.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind", "Dashboard"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Targets Updated",
    summary: `${activitySummary} for ${sbCtx.clientName}`,
    details: { fyStartYm: cleanFyStartYm, fyIdx: Number(fyIdx) || 0, useBudget: targetsConfig.useBudgetByFy[cleanFyStartYm], userEmail },
  }).catch(() => {});

  return {
    success: true,
    clientTargets: rebuilt.clientTargets,
  };
}

// ============================================================================
// PHASE 2 BUDGET ASSUMPTIONS: ASSUMED DIRECT COSTS %, COMMISSIONS & BONUSES
// ============================================================================

function rejectFormulaField_(val, fieldLabel = "Value") {
  if (typeof val === "string" && val.trim().startsWith("=")) {
    const err = new Error(`Formulas are not allowed in ${fieldLabel}.`);
    err.statusCode = 400;
    throw err;
  }
}

async function persistBudgetRollupConfigPatch_(supabase, sbCtx, patchFn) {
  const { data: nbRow, error: nbErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbErr) throw new Error(`Failed loading Budget configuration: ${nbErr.message}`);

  const prevRollups =
    nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRow.budget_rollups))
      : { rowCount: 260, rows: {} };
  const nextRollups = patchFn(prevRollups);

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving Budget configuration: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating Budget configuration: ${insErr.message}`);
  }
  return nextRollups;
}

/**
 * Persists per-FY Assumed Direct Costs (% of revenue + optional monthly % overrides)
 * into `pulse_nb_to_find.budget_rollups.assumedDirectCostsByFy` and recomputes Budget.
 */
export async function saveBudgetAssumedDirectCosts({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  rejectFormulaField_(rawCfg.pctOfRevenue, "assumed direct costs %");
  if (rawCfg.monthlyPctOverrides && typeof rawCfg.monthlyPctOverrides === "object") {
    for (const v of Object.values(rawCfg.monthlyPctOverrides)) {
      rejectFormulaField_(v, "monthly direct costs %");
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeAssumedDirectCostsByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    pctOfRevenue: 0,
    monthlyPctOverrides: {},
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeAssumedDirectCostsByFy(prev.assumedDirectCostsByFy);
    return {
      ...prev,
      assumedDirectCostsByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Assumed Direct Costs Updated",
    summary: cleanSingle.enabled
      ? `Set assumed direct costs to ${cleanSingle.pctOfRevenue}% of revenue (${fyCtx.fyStartYm})`
      : `Disabled assumed direct costs % (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

/**
 * Persists per-FY Budget Commissions (Option A) configuration into
 * `pulse_nb_to_find.budget_rollups.commissionsAssumptionsByFy` and recomputes Budget.
 */
export async function saveBudgetCommissionsAssumptions({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  rejectFormulaField_(rawCfg.pctRevenueWithCommission, "% of revenue with commission");
  rejectFormulaField_(rawCfg.commissionRatePct, "assumed commission rate %");
  rejectFormulaField_(rawCfg.employeeSharePct, "employee share %");
  rejectFormulaField_(rawCfg.deliveryPct, "delivery allocation %");
  if (rawCfg.monthlyOverrides && typeof rawCfg.monthlyOverrides === "object") {
    for (const mObj of Object.values(rawCfg.monthlyOverrides)) {
      if (mObj && typeof mObj === "object") {
        rejectFormulaField_(mObj.pctRevenueWithCommission, "monthly % revenue with commission");
        rejectFormulaField_(mObj.commissionRatePct, "monthly commission rate %");
      }
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeBudgetCommissionsByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    pctRevenueWithCommission: 0,
    commissionRatePct: 0,
    employeeSharePct: 100,
    deliveryPct: 100,
    includeEmployerPension: true,
    revenueBasis: "auto",
    monthlyOverrides: {},
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeBudgetCommissionsByFy(prev.commissionsAssumptionsByFy);
    return {
      ...prev,
      commissionsAssumptionsByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Commissions Updated",
    summary: cleanSingle.enabled
      ? `Updated budget commissions (${cleanSingle.pctRevenueWithCommission}% rev @ ${cleanSingle.commissionRatePct}%, ${cleanSingle.employeeSharePct}% employee, ${fyCtx.fyStartYm})`
      : `Disabled budget commissions (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

/**
 * Validates and saves planned one-off bonuses for the target FY in `budget_rollups.plannedBonuses`,
 * preserving bonuses for other FYs and healing stale `_salaryRuleCells` overrides.
 */
export async function saveBudgetPlannedBonuses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  bonuses = [],
  alsoApplyToLive = false,
  userEmail = "",
} = {}) {
  if (!Array.isArray(bonuses) || bonuses.length > 500) {
    const err = new Error("Planned bonuses must be an array of at most 500 entries.");
    err.statusCode = 400;
    throw err;
  }
  for (const b of bonuses) {
    if (!b || typeof b !== "object") {
      const err = new Error("Invalid planned bonus entry.");
      err.statusCode = 400;
      throw err;
    }
    rejectFormulaField_(b.amount, "bonus amount");
    rejectFormulaField_(b.label, "bonus label");
    const amt = Number(b.amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 10_000_000) {
      const err = new Error("Bonus amount must be greater than 0 and up to 10,000,000.");
      err.statusCode = 400;
      throw err;
    }
    if (!ISO_YM_RE.test(String(b.periodYm || "").trim())) {
      const err = new Error("Each planned bonus requires a valid month (YYYY-MM).");
      err.statusCode = 400;
      throw err;
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }
  const fyMonthSet = new Set(fyCtx.monthYms.filter((y) => ISO_YM_RE.test(y)));

  const scopedInput = bonuses.map((b, idx) => ({
    ...b,
    id: String(b.id || "").trim() || `pb_${crypto.randomUUID()}`,
    fyStartYm: fyCtx.fyStartYm,
    sortOrder: idx,
  }));
  const cleanedForFy = normalizeBudgetPlannedBonuses(scopedInput);

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: true,
    });
    const existingAll = normalizeBudgetPlannedBonuses(prev.plannedBonuses);
    const keptOthers = existingAll.filter((b) => {
      if (b.fyStartYm && b.fyStartYm === fyCtx.fyStartYm) return false;
      if (!b.fyStartYm && fyMonthSet.has(b.periodYm)) return false;
      return true;
    });
    const pruned = pruneBudgetSalaryRuleCells_(prev, { monthCols: fyCtx.monthCols });
    const nextRollups = {
      ...prev,
      plannedBonuses: [...keptOthers, ...cleanedForFy],
    };
    if (pruned.changed) {
      nextRollups._salaryRuleCells = pruned.nextRuleCells;
      nextRollups._prevSalaryRuleCells = pruned.nextPrevRuleCells;
    }
    return nextRollups;
  });

  if (!perFyEnabled) {
    // Keep salary items untouched; recomputation rebuilds totals via pureRelationalCalcEngine
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  let liveAppliedCount = 0;
  let liveSkippedActuals = [];
  if (alsoApplyToLive && cleanedForFy.length > 0) {
    const liveRes = await applyPlannedBonusesToLive({
      sbCtx,
      bonuses: cleanedForFy,
      sessionUser: { email: userEmail },
    });
    liveAppliedCount = liveRes?.savedCount || 0;
    liveSkippedActuals = liveRes?.skippedActuals || [];
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Planned Bonuses Updated",
    summary: `Saved ${cleanedForFy.length} planned one-off bonus(es) for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, bonusCount: cleanedForFy.length, liveAppliedCount, userEmail },
  }).catch(() => {});

  return { success: true, liveAppliedCount, liveSkippedActuals, ...rebuilt };
}

/**
 * Previews pulling `status = 'forecast'` one-off bonuses from Live Salaries (`pulse_employee_bonuses`)
 * into the target Budget FY, matching employees against Budget Salaries by normalized name.
 */
export async function previewPullLivePlannedBonuses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
} = {}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [budRows, ymLookups, perFyCtx, empRes, tki] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    fetchAllClientTableRows_(
      supabase,
      "pulse_employees",
      sbCtx.clientId,
      "id, employee_name, raw_scalars"
    ).catch(() => []),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const fyMonthYms = fyCtx.monthYms.filter((y) => ISO_YM_RE.test(y));
  const salaryRows = filterBudgetRowsForFy_(budRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((r) => String(r?.name || "").trim());

  let liveBonuses = [];
  let schemaReady = true;
  if (fyMonthYms.length > 0) {
    const { data, error } = await supabase
      .from("pulse_employee_bonuses")
      .select("id, employee_id, period_ym, amount, label, status")
      .eq("client_id", sbCtx.clientId)
      .eq("status", "forecast")
      .in("period_ym", fyMonthYms)
      .range(0, 999);
    if (error) {
      if (isMissingEmployeeBonusesSchemaError(error)) {
        schemaReady = false;
      } else {
        throw new Error(`Failed loading live bonuses: ${error.message}`);
      }
    } else {
      liveBonuses = Array.isArray(data) ? data : [];
    }
  }

  const liveEmpById = new Map((empRes || []).map((e) => [String(e.id), e]));
  const budgetCandidateEmps = salaryRows.map((r) => ({
    id: r.id,
    employee_name: String(r.name || "").trim(),
    sheet_row_num: r.sheet_row_num,
  }));
  const budgetRowById = new Map(salaryRows.map((r) => [String(r.id), r]));
  const savedAliases =
    tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
      ? tki.key_info_extra.employeeNameAliases
      : {};

  const items = [];
  for (const lb of liveBonuses) {
    const liveEmp = liveEmpById.get(String(lb.employee_id || ""));
    const liveEmpName = String(liveEmp?.employee_name || "").trim();
    const match = liveEmpName
      ? matchBonusNameToEmployees(liveEmpName, budgetCandidateEmps, savedAliases)
      : { matchedEmployeeId: null, matchedEmployeeName: "", status: "unmatched" };
    const matchedBud = match.matchedEmployeeId ? budgetRowById.get(String(match.matchedEmployeeId)) : null;
    items.push({
      liveBonusId: lb.id,
      periodYm: lb.period_ym,
      amount: round2(lb.amount),
      label: String(lb.label || "").trim(),
      liveEmployeeName: liveEmpName || "Unknown employee",
      matchedBudgetItemId: matchedBud?.id || null,
      matchedBudgetSheetRow: matchedBud ? Number(matchedBud.sheet_row_num) : null,
      matchedEmployeeName: matchedBud ? String(matchedBud.name || "").trim() : "",
      matchStatus: matchedBud ? "matched" : match.status || "unmatched",
    });
  }

  return {
    success: true,
    schemaReady,
    fyStartYm: fyCtx.fyStartYm,
    items,
  };
}

/**
 * Validates and persists per-FY non-operating income and expense budgets into
 * `pulse_nb_to_find.budget_rollups.nonOperatingByFy` and recomputes Budget.
 */
export async function saveBudgetNonOperatingItems({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  rejectFormulaField_(rawCfg.incomeLabel, "non-operating income label");
  rejectFormulaField_(rawCfg.expenseLabel, "non-operating expense label");
  for (const arr of [rawCfg.nonOpIncomeMonths, rawCfg.nonOpExpenseMonths]) {
    if (Array.isArray(arr)) {
      for (const v of arr) {
        rejectFormulaField_(v, "non-operating monthly amount");
      }
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeBudgetNonOperatingByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    nonOpIncomeMonths: new Array(12).fill(0),
    nonOpExpenseMonths: new Array(12).fill(0),
    incomeLabel: "Non-operating income",
    expenseLabel: "Non-operating expenses",
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
    return {
      ...prev,
      nonOperatingByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Non-Operating Items Updated",
    summary: cleanSingle.enabled
      ? `Updated budget non-operating items (${fyCtx.fyStartYm})`
      : `Disabled budget non-operating items (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

function captureBudgetFyFrozenConfig_({ tki = null, budRows = [], fyStartYm = "", perFyEnabled = false } = {}) {
  const tkiExtra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const serRaw = String(tkiExtra.smallEmployersReliefEligible ?? tki?.small_employers_relief_eligible ?? "No")
    .trim()
    .toLowerCase();
  const corpCfg = normalizeCorpTaxConfig(tkiExtra.corpTaxConfig);
  const corpFyRaw = corpCfg?.byFy?.[fyStartYm] || null;

  const div119Row = (budRows || []).find(
    (r) => r && (r.section === "dividend" || r.section === "dividends" || Number(r.sheet_row_num) === 119)
  );
  const makingUp142Row = (budRows || []).find(
    (r) => r && (r.section === "making_up_cos" || Number(r.sheet_row_num) === 142)
  );

  return {
    payrollTaxTables: tki?.payroll_tax_tables ? JSON.parse(JSON.stringify(tki.payroll_tax_tables)) : {},
    eaEligible: String(tki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes",
    eaAmount: Number(tki?.employment_allowance_amount) || 0,
    eaOpeningBalance:
      tkiExtra.employmentAllowanceOpeningBalance ?? tki?.employment_allowance_opening_balance ?? null,
    smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
    defaultMaternityPolicy: normalizeMaternityPolicy(tkiExtra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
    profitSharePct: Number(tki?.profit_share_pct) || 0,
    profitShareNone: String(tki?.profit_share_accrual || "None").trim().toLowerCase() === "none",
    dividendDeliveryPct: div119Row ? Math.max(0, Math.min(1, parseDeliveryFraction_(div119Row.delivery_pct, 0))) : 0,
    makingUpCosPct: makingUp142Row ? resolveMakingUpCosPctForFy(makingUp142Row, fyStartYm, perFyEnabled) : 0,
    makingUpCosDeliveryPct: makingUp142Row
      ? Math.max(0, Math.min(1, parseDeliveryFraction_(makingUp142Row.delivery_pct, 0)))
      : 0,
    corpTaxFyConfig: corpFyRaw ? JSON.parse(JSON.stringify(corpFyRaw)) : null,
  };
}

function isSnapshotMapKeyForBudgetFy_(key, { monthColSet, totalCol, monthYmSet, fyStartYm }) {
  const k = String(key || "");
  if (!k) return false;
  if (fyStartYm && (k === `__pct_${fyStartYm}` || k.endsWith(`:${fyStartYm}`))) return true;
  for (const ym of monthYmSet) {
    if (k === ym || k.endsWith(`:${ym}`)) return true;
  }
  const colonIdx = k.lastIndexOf(":");
  const colPart = colonIdx >= 0 ? k.slice(colonIdx + 1) : k;
  if (/^\d+$/.test(colPart)) {
    const c = parseInt(colPart, 10);
    if (monthColSet.has(c) || c === totalCol) return true;
  }
  return false;
}

async function captureBudgetFyApprovedSnapshot_(supabase, sbCtx, { budRows = [], rollups = {}, fyCtx }) {
  const fyStartYm = fyCtx.fyStartYm;
  const monthCols = Array.isArray(fyCtx.monthCols) ? fyCtx.monthCols : [];
  const monthColSet = new Set(monthCols);
  const validMonthYms = (fyCtx.monthYms || []).filter((ym) => ISO_YM_RE.test(String(ym || "").trim()));
  const monthYmSet = new Set(validMonthYms);
  const totalCol = fyCtx.totalCol;

  const perFyRows = [];
  const sharedRowsSlice = [];

  for (const r of budRows || []) {
    if (!r) continue;
    const rFy = String(r.fy_start_ym || "").trim();
    if (rFy === fyStartYm) {
      perFyRows.push({
        id: r.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || r.client_name || "",
        section: r.section,
        sort_order: r.sort_order,
        sheet_row_num: r.sheet_row_num,
        fy_start_ym: fyStartYm,
        name: r.name ?? "",
        equiv_salary: r.equiv_salary ?? 0,
        ...(Object.prototype.hasOwnProperty.call(r, "fte_salary") ? { fte_salary: r.fte_salary ?? null } : {}),
        ...(Object.prototype.hasOwnProperty.call(r, "fte") ? { fte: r.fte ?? null } : {}),
        ...(Object.prototype.hasOwnProperty.call(r, "pension_opt_in") ? { pension_opt_in: r.pension_opt_in } : {}),
        start_date: r.start_date ?? "",
        end_date: r.end_date ?? "",
        delivery_pct: r.delivery_pct ?? 0,
        making_up_cos_pct: r.making_up_cos_pct ?? 0,
        monthly_values: r.monthly_values ? JSON.parse(JSON.stringify(r.monthly_values)) : {},
        monthly_ym_values: r.monthly_ym_values ? JSON.parse(JSON.stringify(r.monthly_ym_values)) : {},
        fy_totals: r.fy_totals ? JSON.parse(JSON.stringify(r.fy_totals)) : {},
        raw_scalars: r.raw_scalars ? JSON.parse(JSON.stringify(r.raw_scalars)) : {},
        custom_formulas: r.custom_formulas ? JSON.parse(JSON.stringify(r.custom_formulas)) : {},
        cell_notes: r.cell_notes ? JSON.parse(JSON.stringify(r.cell_notes)) : {},
        field_formulas: r.field_formulas ? JSON.parse(JSON.stringify(r.field_formulas)) : {},
        field_notes: r.field_notes ? JSON.parse(JSON.stringify(r.field_notes)) : {},
      });
    } else if (!rFy) {
      const monthValuesByCol = {};
      for (const c of monthCols) {
        monthValuesByCol[String(c)] = r.monthly_values?.[String(c)] ?? null;
      }
      const monthYmValuesByYm = {};
      for (const ym of validMonthYms) {
        monthYmValuesByYm[ym] = r.monthly_ym_values?.[ym] ?? null;
      }
      const pickFyEntries = (map) => {
        const picked = {};
        if (map && typeof map === "object") {
          for (const [k, v] of Object.entries(map)) {
            if (isSnapshotMapKeyForBudgetFy_(k, { monthColSet, totalCol, monthYmSet, fyStartYm })) {
              picked[k] = v;
            }
          }
        }
        return picked;
      };
      const rn = Number(r.sheet_row_num);
      const pctByFySrc =
        r.metadata?._pctByFy && typeof r.metadata._pctByFy === "object"
          ? r.metadata._pctByFy
          : r.raw_scalars?._pctByFy && typeof r.raw_scalars._pctByFy === "object"
            ? r.raw_scalars._pctByFy
            : null;
      const hasPctByFy = Boolean(
        pctByFySrc && Object.prototype.hasOwnProperty.call(pctByFySrc, fyStartYm)
      );
      sharedRowsSlice.push({
        id: r.id,
        sheet_row_num: Number.isInteger(rn) ? rn : null,
        section: r.section || "",
        ...(rn === 119 || rn === 142
          ? {
              delivery_pct: r.delivery_pct ?? 0,
              making_up_cos_pct: r.making_up_cos_pct ?? 0,
            }
          : {}),
        ...(hasPctByFy ? { pctByFyVal: pctByFySrc[fyStartYm] } : {}),
        monthValuesByCol,
        monthYmValuesByYm,
        fyTotal: r.fy_totals?.[String(totalCol)] ?? null,
        customFormulasForFy: pickFyEntries(r.custom_formulas),
        cellNotesForFy: pickFyEntries(r.cell_notes),
        fieldFormulasForFy: pickFyEntries(r.field_formulas),
        fieldNotesForFy: pickFyEntries(r.field_notes),
      });
    }
  }

  const allRules = Array.isArray(rollups?.salaryIncreaseRules) ? rollups.salaryIncreaseRules : [];
  const fyStartBounds = validMonthYms.length > 0 ? validMonthYms[0] : fyStartYm;
  const fyEndBounds = validMonthYms.length > 0 ? validMonthYms[validMonthYms.length - 1] : fyStartYm;
  const fyRules = allRules
    .filter((rule) => {
      if (!rule || typeof rule !== "object") return false;
      const rFy = String(rule.fyStartYm || "").trim();
      if (rFy) return rFy === fyStartYm;
      const effSer = parseBudgetDateToSerial(rule.effectiveDate);
      if (effSer === null) return true;
      const d = new Date(Date.UTC(1899, 11, 30) + effSer * 86400000);
      const effYm = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      return effYm >= fyStartBounds && effYm <= fyEndBounds;
    })
    .map((rule) => ({ ...JSON.parse(JSON.stringify(rule)), fyStartYm }));

  const allBonuses = normalizeBudgetPlannedBonuses(rollups?.plannedBonuses);
  const fyBonuses = allBonuses
    .filter((b) => {
      if (b.fyStartYm) return b.fyStartYm === fyStartYm;
      return monthYmSet.has(b.periodYm);
    })
    .map((b) => ({ ...b, fyStartYm }));

  const assumedDirectCosts =
    normalizeAssumedDirectCostsByFy(rollups?.assumedDirectCostsByFy)[fyStartYm] || null;
  const commissionsAssumptions =
    normalizeBudgetCommissionsByFy(rollups?.commissionsAssumptionsByFy)[fyStartYm] || null;
  const nonOperating =
    normalizeBudgetNonOperatingByFy(rollups?.nonOperatingByFy)[fyStartYm] || null;
  const salaryParity = rollups?.salaryParityByFy?.[fyStartYm] ?? null;

  let adjustments = [];
  const adjSt = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
  if (adjSt?.schemaReady) {
    const firstYmd = `${fyStartBounds}-01`;
    const [ly, lm] = fyEndBounds.split("-").map(Number);
    const lastDay = Number.isInteger(ly) && Number.isInteger(lm) ? new Date(Date.UTC(ly, lm, 0)).getUTCDate() : 28;
    const lastYmd = `${fyEndBounds}-${String(lastDay).padStart(2, "0")}`;
    const { data: adjData } = await supabase
      .from("pulse_employee_adjustments")
      .select("id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note, created_by")
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "budget")
      .range(0, 999)
      .then((r) => r, () => ({ data: [] }));
    adjustments = (Array.isArray(adjData) ? adjData : [])
      .filter((a) => {
        if (!a) return false;
        const aFy = String(a.fy_start_ym || "").trim();
        if (aFy) return aFy === fyStartYm;
        return String(a.end_date || "") >= firstYmd && String(a.start_date || "") <= lastYmd;
      })
      .map((a) => JSON.parse(JSON.stringify(a)));
  }

  return {
    capturedAt: new Date().toISOString(),
    fyStartYm,
    fyIdx: fyCtx.cleanFyIdx,
    perFyRows,
    sharedRowsSlice,
    rollups: {
      salaryIncreaseRules: fyRules,
      plannedBonuses: fyBonuses,
      assumedDirectCosts: assumedDirectCosts ? JSON.parse(JSON.stringify(assumedDirectCosts)) : null,
      commissionsAssumptions: commissionsAssumptions ? JSON.parse(JSON.stringify(commissionsAssumptions)) : null,
      nonOperating: nonOperating ? JSON.parse(JSON.stringify(nonOperating)) : null,
      salaryParity,
    },
    adjustments,
  };
}

/**
 * Locks or unlocks a Budget financial year, capturing an isolated per-FY
 * `frozenConfig` + `approvedSnapshot` on lock, and optionally absorbing the latest
 * live salaries/dividends/rules/bonuses/adjustments on unlock.
 */
export async function setBudgetFyLockState({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  locked = true,
  note = "",
  absorbLiveSalariesOnUnlock = false,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const perFyRes = await ensurePerFyBudgetEnabledForClient(supabase, sbCtx);
  const { budRows, nbRow, ymLookups } = perFyRes;
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const targetLock = Boolean(locked);
  const cleanNote = stripSheetTextEscape(String(note || "").trim()).slice(0, 300);
  const nowIso = new Date().toISOString();
  const cleanUser = String(userEmail || "").trim().slice(0, 160);

  if (targetLock) {
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const prevRollups =
      nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : {};
    const frozenConfig = captureBudgetFyFrozenConfig_({
      tki,
      budRows,
      fyStartYm: fyCtx.fyStartYm,
      perFyEnabled: true,
    });
    const approvedSnapshot = await captureBudgetFyApprovedSnapshot_(supabase, sbCtx, {
      budRows,
      rollups: prevRollups,
      fyCtx,
    });

    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const prevLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
      return {
        ...prev,
        perFyListsEnabled: true,
        budgetLocksByFy: {
          ...prevLocks,
          [fyCtx.fyStartYm]: {
            locked: true,
            lockedAt: nowIso,
            lockedBy: cleanUser,
            lastLockedAt: nowIso,
            lastLockedBy: cleanUser,
            note: cleanNote,
            frozenConfig,
            approvedSnapshot,
          },
        },
      };
    });
  } else {
    const absorb = Boolean(absorbLiveSalariesOnUnlock);
    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const prevLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
      const prevEntry = prevLocks[fyCtx.fyStartYm] || {};
      const nextLocks = {
        ...prevLocks,
        [fyCtx.fyStartYm]: {
          ...prevEntry,
          locked: false,
          lockedAt: null,
          lockedBy: "",
          lastLockedAt: prevEntry.lastLockedAt || prevEntry.lockedAt || null,
          lastLockedBy: prevEntry.lastLockedBy || prevEntry.lockedBy || "",
          note: note !== undefined && note !== "" ? cleanNote : (prevEntry.note || ""),
          frozenConfig: prevEntry.frozenConfig || null,
          approvedSnapshot: prevEntry.approvedSnapshot || null,
        },
      };
      const prevSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
      if (!absorb && prevSyncs[fyCtx.fyStartYm]?.enabled) {
        prevSyncs[fyCtx.fyStartYm] = {
          ...prevSyncs[fyCtx.fyStartYm],
          enabled: false,
        };
      }
      return {
        ...prev,
        budgetLocksByFy: nextLocks,
        ...(Object.keys(prevSyncs).length > 0 ? { salarySyncByFy: prevSyncs } : {}),
      };
    });

    if (absorb) {
      await syncBudgetFySalariesFromLive({
        supabase,
        sbCtx,
        fyStartYm: fyCtx.fyStartYm,
        fyIdx: fyCtx.cleanFyIdx,
        userEmail: cleanUser,
        throwIfLocked: true,
        updateLastSyncedMeta: true,
      });
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: targetLock ? "Budget FY Locked" : "Budget FY Unlocked",
    summary: targetLock
      ? `Locked approved budget for ${fyCtx.fyStartYm}`
      : absorbLiveSalariesOnUnlock
        ? `Unlocked budget for ${fyCtx.fyStartYm} and absorbed latest live salaries`
        : `Unlocked budget for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, locked: targetLock, absorbLiveSalariesOnUnlock: Boolean(absorbLiveSalariesOnUnlock), userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: targetLock
      ? `Locked approved budget for ${fyCtx.fyStartYm}.`
      : absorbLiveSalariesOnUnlock
        ? `Unlocked ${fyCtx.fyStartYm} budget and synced latest live salaries.`
        : `Unlocked ${fyCtx.fyStartYm} budget.`,
    ...rebuilt,
  };
}

/**
 * Reverts an unlocked Budget financial year back to its last locked `approvedSnapshot`
 * (including rows, shared FY slices, assumptions, adjustments, and frozen config) and re-locks it.
 */
export async function revertBudgetFyToApprovedSnapshot({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const [existingRows, ymLookups, nbRes, paritySchema, adjSt] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_nb_to_find")
      .select("id, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    checkBudgetSalaryParitySchemaStatus(supabase),
    checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false })),
  ]);
  if (nbRes.error) throw new Error(`Failed loading Budget configuration: ${nbRes.error.message}`);

  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const prevRollups =
    nbRes.data?.budget_rollups && typeof nbRes.data.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRes.data.budget_rollups))
      : {};
  const locks = normalizeBudgetLocksByFy(prevRollups.budgetLocksByFy);
  const lockEntry = locks[fyCtx.fyStartYm] || null;
  if (lockEntry?.locked) {
    const err = new Error("This financial year's budget is already locked.");
    err.statusCode = 409;
    throw err;
  }
  const snap = lockEntry?.approvedSnapshot;
  if (!snap || typeof snap !== "object") {
    const err = new Error("No approved snapshot found to revert to for this financial year.");
    err.statusCode = 400;
    throw err;
  }

  // 1. Replace per-FY pulse_budget_items for fyCtx.fyStartYm
  const { error: delFyErr } = await supabase
    .from("pulse_budget_items")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("fy_start_ym", fyCtx.fyStartYm);
  if (delFyErr) throw new Error(`Failed clearing current FY rows during revert: ${delFyErr.message}`);

  const parityReady = Boolean(paritySchema?.schemaReady);
  const perFyInsertRows = (Array.isArray(snap.perFyRows) ? snap.perFyRows : []).map((row) => {
    const payload = {
      id: row.id || crypto.randomUUID(),
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || row.client_name || "",
      section: row.section,
      sort_order: row.sort_order ?? 0,
      sheet_row_num: row.sheet_row_num ?? null,
      fy_start_ym: fyCtx.fyStartYm,
      name: row.name ?? "",
      equiv_salary: row.equiv_salary ?? 0,
      start_date: row.start_date ?? "",
      end_date: row.end_date ?? "",
      delivery_pct: row.delivery_pct ?? 0,
      making_up_cos_pct: row.making_up_cos_pct ?? 0,
      monthly_values: row.monthly_values ? { ...row.monthly_values } : {},
      monthly_ym_values: row.monthly_ym_values ? { ...row.monthly_ym_values } : {},
      fy_totals: row.fy_totals ? { ...row.fy_totals } : {},
      raw_scalars: row.raw_scalars ? { ...row.raw_scalars } : {},
      custom_formulas: row.custom_formulas ? { ...row.custom_formulas } : {},
      cell_notes: row.cell_notes ? { ...row.cell_notes } : {},
      field_formulas: row.field_formulas ? { ...row.field_formulas } : {},
      field_notes: row.field_notes ? { ...row.field_notes } : {},
    };
    if (parityReady) {
      payload.fte_salary = row.fte_salary ?? row.equiv_salary ?? 0;
      payload.fte = row.fte ?? 1;
      payload.pension_opt_in = row.pension_opt_in !== false;
    }
    return payload;
  });
  for (let i = 0; i < perFyInsertRows.length; i += 100) {
    const slice = perFyInsertRows.slice(i, i + 100);
    const { error: insErr } = await supabase.from("pulse_budget_items").insert(slice);
    if (insErr) throw new Error(`Failed restoring approved FY budget rows: ${insErr.message}`);
  }

  // 2. Restore shared rows' FY slices (Revenue, Direct costs, Dividends R119, Making up CoS R142)
  const sharedById = new Map();
  const sharedByRowNum = new Map();
  for (const r of existingRows) {
    if (String(r?.fy_start_ym || "").trim()) continue;
    if (r?.id) sharedById.set(String(r.id), r);
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && !sharedByRowNum.has(rn)) sharedByRowNum.set(rn, r);
  }
  const monthCols = Array.isArray(fyCtx.monthCols) ? fyCtx.monthCols : [];
  const monthColSet = new Set(monthCols);
  const validMonthYms = (fyCtx.monthYms || []).filter((ym) => ISO_YM_RE.test(String(ym || "").trim()));
  const monthYmSet = new Set(validMonthYms);
  const totalCol = fyCtx.totalCol;

  const sharedUpdates = [];
  for (const sSnap of Array.isArray(snap.sharedRowsSlice) ? snap.sharedRowsSlice : []) {
    const cur =
      (sSnap?.id && sharedById.get(String(sSnap.id))) ||
      (Number.isInteger(Number(sSnap?.sheet_row_num)) && sharedByRowNum.get(Number(sSnap.sheet_row_num))) ||
      null;
    if (!cur?.id) continue;

    const nextMonthlyValues = cur.monthly_values && typeof cur.monthly_values === "object" ? { ...cur.monthly_values } : {};
    for (const c of monthCols) {
      const ck = String(c);
      const val = sSnap.monthValuesByCol?.[ck];
      if (val === null || val === undefined) delete nextMonthlyValues[ck];
      else nextMonthlyValues[ck] = val;
    }

    const nextMonthlyYmValues =
      cur.monthly_ym_values && typeof cur.monthly_ym_values === "object" ? { ...cur.monthly_ym_values } : {};
    for (const ym of validMonthYms) {
      const val = sSnap.monthYmValuesByYm?.[ym];
      if (val === null || val === undefined) delete nextMonthlyYmValues[ym];
      else nextMonthlyYmValues[ym] = val;
    }

    const nextFyTotals = cur.fy_totals && typeof cur.fy_totals === "object" ? { ...cur.fy_totals } : {};
    if (sSnap.fyTotal === null || sSnap.fyTotal === undefined) delete nextFyTotals[String(totalCol)];
    else nextFyTotals[String(totalCol)] = sSnap.fyTotal;

    const mergeFyMap = (curMap, snapSubMap) => {
      const out = curMap && typeof curMap === "object" ? { ...curMap } : {};
      for (const k of Object.keys(out)) {
        if (isSnapshotMapKeyForBudgetFy_(k, { monthColSet, totalCol, monthYmSet, fyStartYm: fyCtx.fyStartYm })) {
          delete out[k];
        }
      }
      if (snapSubMap && typeof snapSubMap === "object") {
        for (const [k, v] of Object.entries(snapSubMap)) out[k] = v;
      }
      return out;
    };

    const nextRawScalars = cur.raw_scalars && typeof cur.raw_scalars === "object" ? { ...cur.raw_scalars } : {};
    if (Object.prototype.hasOwnProperty.call(sSnap, "pctByFyVal")) {
      const pctMap = nextRawScalars._pctByFy && typeof nextRawScalars._pctByFy === "object" ? { ...nextRawScalars._pctByFy } : {};
      pctMap[fyCtx.fyStartYm] = sSnap.pctByFyVal;
      nextRawScalars._pctByFy = pctMap;
    } else if (nextRawScalars._pctByFy && typeof nextRawScalars._pctByFy === "object") {
      const pctMap = { ...nextRawScalars._pctByFy };
      delete pctMap[fyCtx.fyStartYm];
      nextRawScalars._pctByFy = pctMap;
    }

    const patch = {
      monthly_values: nextMonthlyValues,
      monthly_ym_values: nextMonthlyYmValues,
      fy_totals: nextFyTotals,
      raw_scalars: nextRawScalars,
      custom_formulas: mergeFyMap(cur.custom_formulas, sSnap.customFormulasForFy),
      cell_notes: mergeFyMap(cur.cell_notes, sSnap.cellNotesForFy),
      field_formulas: mergeFyMap(cur.field_formulas, sSnap.fieldFormulasForFy),
      field_notes: mergeFyMap(cur.field_notes, sSnap.fieldNotesForFy),
    };
    const rn = Number(cur.sheet_row_num);
    if ((rn === 119 || rn === 142) && Object.prototype.hasOwnProperty.call(sSnap, "delivery_pct")) {
      patch.delivery_pct = sSnap.delivery_pct ?? 0;
    }
    if ((rn === 119 || rn === 142) && Object.prototype.hasOwnProperty.call(sSnap, "making_up_cos_pct")) {
      patch.making_up_cos_pct = sSnap.making_up_cos_pct ?? 0;
    }
    sharedUpdates.push({ id: cur.id, patch });
  }
  if (sharedUpdates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: sharedUpdates });
  }

  // 3. Restore budget_rollups slices, disable live sync for this FY, and re-lock
  const snapRollups = snap.rollups && typeof snap.rollups === "object" ? snap.rollups : {};
  const nowIso = new Date().toISOString();
  const cleanUser = String(userEmail || "").trim().slice(0, 160);

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    const existingAllRules = Array.isArray(prev.salaryIncreaseRules) ? prev.salaryIncreaseRules : [];
    const keptRules = existingAllRules.filter(
      (r) => r && typeof r === "object" && String(r.fyStartYm || "").trim() !== fyCtx.fyStartYm
    );
    const snapRules = Array.isArray(snapRollups.salaryIncreaseRules) ? snapRollups.salaryIncreaseRules : [];

    const existingBonuses = normalizeBudgetPlannedBonuses(prev.plannedBonuses);
    const keptBonuses = existingBonuses.filter((b) => {
      if (b.fyStartYm && b.fyStartYm === fyCtx.fyStartYm) return false;
      if (!b.fyStartYm && monthYmSet.has(b.periodYm)) return false;
      return true;
    });
    const snapBonuses = normalizeBudgetPlannedBonuses(snapRollups.plannedBonuses);

    const nextAssumedDc = normalizeAssumedDirectCostsByFy(prev.assumedDirectCostsByFy);
    if (snapRollups.assumedDirectCosts) nextAssumedDc[fyCtx.fyStartYm] = snapRollups.assumedDirectCosts;
    else delete nextAssumedDc[fyCtx.fyStartYm];

    const nextComm = normalizeBudgetCommissionsByFy(prev.commissionsAssumptionsByFy);
    if (snapRollups.commissionsAssumptions) nextComm[fyCtx.fyStartYm] = snapRollups.commissionsAssumptions;
    else delete nextComm[fyCtx.fyStartYm];

    const nextNonOp = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
    if (snapRollups.nonOperating) nextNonOp[fyCtx.fyStartYm] = snapRollups.nonOperating;
    else delete nextNonOp[fyCtx.fyStartYm];

    const nextSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
    if (nextSyncs[fyCtx.fyStartYm]) {
      nextSyncs[fyCtx.fyStartYm] = { ...nextSyncs[fyCtx.fyStartYm], enabled: false };
    }

    const nextLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
    const curLock = nextLocks[fyCtx.fyStartYm] || {};
    nextLocks[fyCtx.fyStartYm] = {
      ...curLock,
      locked: true,
      lockedAt: curLock.lastLockedAt || nowIso,
      lockedBy: curLock.lastLockedBy || cleanUser,
      lastLockedAt: curLock.lastLockedAt || nowIso,
      lastLockedBy: curLock.lastLockedBy || cleanUser,
    };

    const pruned = pruneBudgetSalaryRuleCells_(prev, { monthCols });
    const out = {
      ...prev,
      perFyListsEnabled: true,
      salaryIncreaseRules: [...keptRules, ...snapRules],
      plannedBonuses: normalizeBudgetPlannedBonuses([...keptBonuses, ...snapBonuses]),
      assumedDirectCostsByFy: nextAssumedDc,
      commissionsAssumptionsByFy: nextComm,
      nonOperatingByFy: nextNonOp,
      salarySyncByFy: nextSyncs,
      budgetLocksByFy: nextLocks,
    };
    if (pruned.changed) {
      out._salaryRuleCells = pruned.nextRuleCells;
      out._prevSalaryRuleCells = pruned.nextPrevRuleCells;
    }
    return out;
  });

  // 4. Restore budget temporary adjustments for this FY
  if (adjSt?.schemaReady) {
    const fyStartBounds = validMonthYms[0] || fyCtx.fyStartYm;
    const fyEndBounds = validMonthYms[validMonthYms.length - 1] || fyStartBounds;
    const firstYmd = `${fyStartBounds}-01`;
    const [ly, lm] = fyEndBounds.split("-").map(Number);
    const lastDay = Number.isInteger(ly) && Number.isInteger(lm) ? new Date(Date.UTC(ly, lm, 0)).getUTCDate() : 28;
    const lastYmd = `${fyEndBounds}-${String(lastDay).padStart(2, "0")}`;

    const { data: curAdjs } = await supabase
      .from("pulse_employee_adjustments")
      .select("id, fy_start_ym, start_date, end_date")
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "budget")
      .range(0, 999)
      .then((r) => r, () => ({ data: [] }));
    const toDeleteAdjIds = (Array.isArray(curAdjs) ? curAdjs : [])
      .filter((a) => {
        if (!a?.id) return false;
        const aFy = String(a.fy_start_ym || "").trim();
        if (aFy) return aFy === fyCtx.fyStartYm;
        return String(a.end_date || "") >= firstYmd && String(a.start_date || "") <= lastYmd;
      })
      .map((a) => a.id);
    if (toDeleteAdjIds.length > 0) {
      await supabase
        .from("pulse_employee_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteAdjIds);
    }

    const snapAdjs = (Array.isArray(snap.adjustments) ? snap.adjustments : []).map((a) => ({
      id: a.id || crypto.randomUUID(),
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || a.client_name || "",
      scope: "budget",
      employee_id: null,
      budget_item_id: a.budget_item_id || null,
      sheet_row_num: a.sheet_row_num ?? null,
      fy_start_ym: fyCtx.fyStartYm,
      adjustment_type: a.adjustment_type,
      label: a.label || "",
      start_date: a.start_date,
      end_date: a.end_date,
      enabled: a.enabled !== false,
      config: a.config || {},
      note: a.note || "",
      created_by: a.created_by || cleanUser || "lock_revert",
    }));
    if (snapAdjs.length > 0) {
      const { error: insAdjErr } = await supabase.from("pulse_employee_adjustments").insert(snapAdjs);
      if (insAdjErr) throw new Error(`Failed restoring budget adjustments: ${insAdjErr.message}`);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget FY Reverted to Locked Snapshot",
    summary: `Reverted ${fyCtx.fyStartYm} budget to last locked snapshot and re-locked`,
    details: { fyStartYm: fyCtx.fyStartYm, userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: `Reverted ${fyCtx.fyStartYm} budget to the last locked snapshot and re-locked it.`,
    ...rebuilt,
  };
}

/**
 * Enables or disables per-FY Live Salaries synchronization (`Keep aligned with live salaries`).
 * When turning ON, immediately performs an initial full sync of employees, dividends,
 * salary increase rules, planned bonuses, and temporary adjustments for that FY.
 */
export async function setBudgetFySalaryLiveSync({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  enabled = true,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const perFyRes = await ensurePerFyBudgetEnabledForClient(supabase, sbCtx);
  const { nbRow, ymLookups } = perFyRes;
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  assertBudgetFyEditableFromRollups({
    rollups: nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: fyCtx.cleanFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: false,
  });

  const targetEnabled = Boolean(enabled);
  const cleanUser = String(userEmail || "").trim().slice(0, 160);
  const nowIso = new Date().toISOString();

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: false,
    });
    const prevSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
    const prevEntry = prevSyncs[fyCtx.fyStartYm] || {};
    return {
      ...prev,
      perFyListsEnabled: true,
      salarySyncByFy: {
        ...prevSyncs,
        [fyCtx.fyStartYm]: {
          enabled: targetEnabled,
          lastSyncedAt: targetEnabled ? nowIso : (prevEntry.lastSyncedAt || null),
          lastSyncedBy: targetEnabled ? cleanUser : (prevEntry.lastSyncedBy || ""),
        },
      },
    };
  });

  if (targetEnabled) {
    await syncBudgetFySalariesFromLive({
      supabase,
      sbCtx,
      fyStartYm: fyCtx.fyStartYm,
      fyIdx: fyCtx.cleanFyIdx,
      userEmail: cleanUser,
      throwIfLocked: true,
      updateLastSyncedMeta: true,
    });
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: targetEnabled ? "Budget Live Salary Alignment Enabled" : "Budget Live Salary Alignment Disabled",
    summary: targetEnabled
      ? `Enabled live salary alignment for ${fyCtx.fyStartYm} and synced salaries/dividends`
      : `Disabled live salary alignment for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, enabled: targetEnabled, userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: targetEnabled
      ? `Aligned ${fyCtx.fyStartYm} budget salaries, dividends, increases and bonuses with live salaries.`
      : `Turned off live salary alignment for ${fyCtx.fyStartYm}.`,
    ...rebuilt,
  };
}
