// Split module from services/budgetPmaService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { preloadClientRelationalInputsBundle, reconstructRelationalTabFromBundle, buildRelationalSheetRowData } from "./relationalInputsService.js";
import { hydrateEntityFormulasAndNotes_, parseNumericOrDefault_, resolveSemanticMonthlyColMap_ } from "./relationalWorkspaceService.js";
import { buildBudgetItemMetaByRow_, buildBudgetItemMetaByFyAndRow_ } from "./relationalViewsService.js";
import { buildClientHeaderYmLookups } from "./phase8BridgeLayoutService.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import { checkCommissionsSchemaStatus } from "./commissionsSchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { parseBudgetMonthHeader } from "./expensesService.js";
import { parseCell, normalizeBudgetSalaryDatesInMatrix_ } from "./viewsService.js";
import { DEFAULT_SALARY_PARITY_MIN_FY_START_YM, computeBudgetCommissionSuggestionsByFy, formatCleanFyLabel, getBudgetFyMetaCols, isBudgetPerFyEnabled, isPerFyBudgetSection, normalizeAssumedDirectCostsByFy, normalizeBudgetCommissionsByFy, normalizeBudgetPlannedBonuses, normalizeBudgetSalarySyncByFy, buildPublicBudgetLocksByFy, parseBudgetDateToSerial } from "../utils/budgetCalcHelper.js";
import { normalizeBudgetNonOperatingByFy, normalizeCorpTaxConfig } from "../utils/corpTaxCalcHelper.js";
import { ISO_YM_RE, normalizeTargetsConfig, parseFiniteTargetNumber, resolveEffectiveMonthlyTargets } from "../utils/clientTargetsHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/budgetPmaShared.js must never run in browser code.");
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
  return invalidatePmaClientCache(cleanClientId || "", cleanMasterId || null, ["budget", "views", "nbtofind", "dashboard", "expenses", "cash", "taxes"]).catch(() => {});
}

function extractStmtFyMonths_(stmtRow, fyIdx) {
  if (!stmtRow || typeof stmtRow !== "object") return [];
  const byIdx = stmtRow.fy_months_by_index && typeof stmtRow.fy_months_by_index === "object"
    ? stmtRow.fy_months_by_index[String(fyIdx)]
    : null;
  if (Array.isArray(byIdx) && byIdx.length > 0) return byIdx;
  if (fyIdx === 0) return Array.isArray(stmtRow.fy1_months) ? stmtRow.fy1_months : [];
  if (fyIdx === 1) return Array.isArray(stmtRow.fy2_months) ? stmtRow.fy2_months : [];
  if (fyIdx === 2) return Array.isArray(stmtRow.fy3_months) ? stmtRow.fy3_months : [];
  return [];
}

function extractDashR88ByYmFromStmtRow_(stmtRow, fyMonthYms = [], fyStartYms = []) {
  const byYm = {};
  if (!stmtRow || typeof stmtRow !== "object") return byYm;
  const totalFys = Math.max(fyStartYms.length, Math.ceil(fyMonthYms.length / 12), 3);
  for (let f = 0; f < totalFys; f++) {
    const arr = extractStmtFyMonths_(stmtRow, f);
    for (let m = 0; m < 12; m++) {
      const ym = fyMonthYms[f * 12 + m];
      const num = parseFiniteTargetNumber(arr[m]);
      if (ym && ISO_YM_RE.test(ym) && num !== null) {
        byYm[ym] = num;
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
  // bridge-36m-only: 3-FY Google Sheet Bridge matrix column starts (G/V/AK); extends to >3 FYs via fyConfigs/horizon
  const fyStartCols = [6, 21, 36];
  const fyCount = Math.max(3, Array.isArray(fyConfigs) ? fyConfigs.length : 0);
  for (let f = 0; f < fyCount; f++) {
    const cfg = fyConfigs?.[f];
    const hasBridgeCol = f < 3;
    const mCols = Array.isArray(cfg?.months) && cfg.months.length === 12
      ? cfg.months
      : hasBridgeCol
        ? Array.from({ length: 12 }, (_, i) => {
            const cIdx = fyStartCols[f] + i;
            const lbl = row0[cIdx]?.v || "";
            return { colIdx: cIdx, parsed: parseBudgetMonthHeader(lbl) };
          })
        : [];
    let fyStart = "";
    for (let m = 0; m < 12; m++) {
      const mObj = mCols[m];
      let ym = String(mObj?.parsed?.isoMonth || mObj?.isoMonth || "").trim();
      if (!ISO_YM_RE.test(ym) && hasBridgeCol) {
        ym = headerValToIsoYm_(row0[fyStartCols[f] + m]?.v) || "";
      }
      if (!ISO_YM_RE.test(ym) && f >= 3 && ISO_YM_RE.test(fyStartYms[0] || "")) {
        ym = addMonthsToIsoYm_(fyStartYms[0], f * 12 + m);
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
  const fyCount = Math.max(3, cleanStartYms.length, Array.isArray(fyConfigs) ? fyConfigs.length : 0);
  const cleanLabels = Array.from({ length: fyCount }, (_, i) =>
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
              .eq("tab_type", "confirmed").order("id", { ascending: true })
          ).then((r) => r?.data || [], () => [])
        : Promise.resolve([]),
      commSchema?.schemaReady
        ? fetchAllPagedRows(() =>
            supabase
              .from("pulse_job_commission_instalments")
              .select("id, commission_id, job_id, status, scheduled_ym, effective_amount, unweighted_amount")
              .eq("client_id", clientId)
              .neq("status", "cancelled").order("id", { ascending: true })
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
    dashRevenueByFy: Array.from({ length: fyCount }, (_, i) => extractStmtFyMonths_(dashRow9, i)),
    dashStatusByFy: Array.from({ length: fyCount }, (_, i) => extractStmtFyMonths_(dashRow2, i)),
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
  // bridge-36m-only: 3-FY Google Sheet Bridge Budget FY start columns (G/V/AK); extended to horizonFyCount below
  const bridgeFyStartYms = [6, 21, 36].map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const horizonFyCount = Math.min(10, Math.max(3, Number(tki?.fyCalendar?.fyCount) || Number(tki?.fy_count) || 3));
  const fyStartYms =
    horizonFyCount > 3 && ISO_YM_RE.test(bridgeFyStartYms[0] || "")
      ? Array.from({ length: horizonFyCount }, (_, idx) =>
          idx < 3 && ISO_YM_RE.test(bridgeFyStartYms[idx] || "")
            ? bridgeFyStartYms[idx]
            : addMonthsToIsoYm_(bridgeFyStartYms[0], idx * 12)
        )
      : bridgeFyStartYms;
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
  const dcCfgBudget = resolveDirectCostsSettings(tki);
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
    useDirectContractorCosts: Boolean(dcCfgBudget.useDirectContractorCosts),
    useDirectPassthroughCosts: Boolean(dcCfgBudget.useDirectPassthroughCosts),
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
    templateVersion: String(tki?.key_info_extra?.templateVersion || ""),
    wave9FormulasMigrated: tki?.key_info_extra?.wave9FormulasMigrated,
  };
}

function addMonthsToIsoYm_(ym, deltaMonths = 0) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + Number(deltaMonths || 0), 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function resolveBudgetFyContext_(ymLookups, { fyIdx = null, fyStartYm = "" } = {}) {
  // bridge-36m-only: 3-FY Google Sheet Bridge anchor columns (G/V/AK); extends to 10 FYs below when needed
  const bridgeFyStartYms = [6, 21, 36].map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const cleanReqYmRaw = /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim())
    ? String(fyStartYm).trim()
    : "";
  const needsExtendedHorizon =
    (fyIdx !== null && fyIdx !== undefined && fyIdx !== "" && Number(fyIdx) >= 3) ||
    (cleanReqYmRaw && /^\d{4}-\d{2}$/.test(bridgeFyStartYms[0] || "") && !bridgeFyStartYms.includes(cleanReqYmRaw));
  const fyStartYms =
    needsExtendedHorizon && /^\d{4}-\d{2}$/.test(bridgeFyStartYms[0] || "")
      ? Array.from({ length: 10 }, (_, idx) =>
          idx < 3 ? (bridgeFyStartYms[idx] || addMonthsToIsoYm_(bridgeFyStartYms[0], idx * 12)) : addMonthsToIsoYm_(bridgeFyStartYms[0], idx * 12)
        )
      : bridgeFyStartYms;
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
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: selectedFyIdx });
  const isTargetCol = (c) =>
    !fyCtx.isBeyondBridgeWindow && Number.isInteger(c) && fyCtx.monthCols.includes(c);

  const targetYms = new Set((fyCtx.monthYms || []).filter(Boolean));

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

export { BUDGET_SECTION_BY_ROW, EXCEL_EPOCH_UTC_MS, MONTHLY_36_COLS, PROTOTYPE_KEYS, buildEmptyBudgetRowPayload, extractDashR88ByYmFromStmtRow_, fetchAllClientTableRows_, fetchBudgetItemsForClient, filterBudgetRowsForFy_, findFreeBudgetSlots_, hasOtherFyBudgetActivity_, hasResidualBudgetRowData_, headerValToIsoYm_, isNonExpensePlSection_, loadBudgetPerFyContext_, persistBudgetItemUpdates, rebuildBudgetViewPayload, resolveBudgetContext, resolveRechargedSectionMeta_, round2 };
