import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, getSheetTitles } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, canViewSalariesAndDividends } from "../../../services/userPermissions.js";
import { assertClientPortalLive, assertPortalBudgetAllowed } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { getBudgetLineSemanticMeta, BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS } from "../../../utils/budgetRowKeys.js";
import { hasNBToFindInBudget, parseMoney } from "../../../services/deepDiveHelper.js";
import { computeBudgetModel } from "../../../services/calcEngine/outgoingsCalc.js";
import { buildPublicBudgetLocksByFy } from "../../../utils/budgetCalcHelper.js";
import { redactBelowOperatingProfitForRestrictedUser } from "../../../utils/corpTaxCalcHelper.js";
import { isEmployeeCommissionOutgoingRow } from "../../../utils/outgoingFyVisibilityHelpers.js";
import { loadTenantKeyInfo, computeFyCalendar } from "../../../services/tenantKeyInfoService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import {
  loadClientContinuousMetricSeries,
  buildPortalBudgetPayloadFromSeries,
} from "../../../services/metricSeriesService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
  getClientRelationalInputsLookup,
} from "../../../services/relationalInputsService.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
  sliceFinancialTabValues,
} from "../../../services/relationalFinancialViewHelper.js";

const BUDGET_CACHE_TTL_SECS = 60; // 60s L1 fresh window
const BUDGET_REDIS_TTL_SECS = 86400; // 24h Redis SWR retention

function parseMonthYear(str) {
  if (!str) return null;
  const match = String(str).trim().match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
  if (match) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const m = months[match[1].toLowerCase()];
    let yr = parseInt(match[2], 10);
    if (yr < 100) yr += 2000;
    if (m !== undefined && !isNaN(yr)) {
      return new Date(yr, m, 1);
    }
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function buildBudgetBreakdownFromGrid_(
  fullDisp = [],
  fullMath = [],
  yearBlocks = [],
  { isIncomeMode = false, directCostsMode = "Contractors", useGpMethod = true } = {}
) {
  const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const hasAnyNonZero = (arr) => Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= 0.005);

  const monthCols = [];
  for (const blk of yearBlocks) {
    for (let m = 0; m < 12; m++) {
      monthCols.push(blk.start + m);
    }
  }

  const readNum = (r0, c) => {
    const mv = fullMath?.[r0]?.[c];
    if (typeof mv === "number" && Number.isFinite(mv)) return mv;
    return parseMoney(fullDisp?.[r0]?.[c]);
  };

  const readDelPct = (r0, fallback = 0) => {
    const mv = fullMath?.[r0]?.[4];
    const dv = fullDisp?.[r0]?.[4];
    if (typeof mv === "number" && Number.isFinite(mv)) {
      return mv > 1 ? mv / 100 : mv;
    }
    const rawStr = String(dv ?? "").trim();
    if (!rawStr) return fallback;
    const parsed = parseMoney(rawStr.replace("%", ""));
    if (rawStr.includes("%") || parsed > 1) return parsed / 100;
    return parsed;
  };

  const readMonthSeries = (r0) => monthCols.map((c) => round2(readNum(r0, c)));

  const salaries = [];
  for (let r0 = 57; r0 <= 111; r0++) {
    const months = readMonthSeries(r0);
    if (!hasAnyNonZero(months)) continue;
    const name = String(fullDisp?.[r0]?.[0] || "").trim() || "Unnamed employee";
    salaries.push({ name, delPct: readDelPct(r0, 0), months });
  }

  const divMonths = readMonthSeries(118);
  const dividends = hasAnyNonZero(divMonths)
    ? { name: "Dividends as salary", delPct: readDelPct(118, 0.5), months: divMonths }
    : null;

  const contractors = [];
  for (let r0 = 125; r0 <= 140; r0++) {
    const months = readMonthSeries(r0);
    if (!hasAnyNonZero(months)) continue;
    const name = String(fullDisp?.[r0]?.[0] || "").trim() || "Unnamed contractor";
    contractors.push({ name, delPct: readDelPct(r0, 1), months });
  }
  const r143Months = readMonthSeries(142);
  if (hasAnyNonZero(r143Months)) {
    const r143Name = String(fullDisp?.[142]?.[0] || "").trim() || "Unnamed contractor";
    contractors.push({ name: r143Name, delPct: readDelPct(142, 1), months: r143Months });
  }

  const directCostMeta = {
    12: { name: "Confirmed direct costs", detail: "Direct costs on confirmed revenue" },
    13: { name: "Pipeline direct costs", detail: "Direct costs on pipeline" },
    14: { name: "New business to find direct costs", detail: "Direct costs on new business to find" },
  };
  const directCosts = [];
  if (!isIncomeMode && (directCostsMode === "Contractors" || !useGpMethod)) {
    for (let r0 = 12; r0 <= 16; r0++) {
      const months = readMonthSeries(r0);
      if (!hasAnyNonZero(months)) continue;
      const preset = directCostMeta[r0];
      directCosts.push({
        name: preset ? preset.name : String(fullDisp?.[r0]?.[0] || "").trim() || "Other direct costs",
        detail: preset ? preset.detail : "",
        months,
      });
    }
  }

  const mcosMonths = readMonthSeries(141);
  const makingUpCos = hasAnyNonZero(mcosMonths)
    ? { delPct: readDelPct(141, 1), months: mcosMonths }
    : null;

  const psDelMonths = readMonthSeries(258);
  const psNonDelMonths = readMonthSeries(259);
  const profitShare =
    hasAnyNonZero(psDelMonths) || hasAnyNonZero(psNonDelMonths)
      ? { del: psDelMonths, nonDel: psNonDelMonths }
      : null;

  const expenses = [];
  for (let r0 = 148; r0 <= 250; r0++) {
    const months = readMonthSeries(r0);
    if (!hasAnyNonZero(months)) continue;
    const name = String(fullDisp?.[r0]?.[0] || "").trim() || "Unnamed expense";
    expenses.push({ name, delPct: readDelPct(r0, 0), months });
  }

  return {
    useGpMethod: Boolean(useGpMethod),
    isIncomeMode: Boolean(isIncomeMode),
    directCostsMode: isIncomeMode ? "Pass-through" : directCostsMode,
    salaries,
    dividends,
    contractors,
    directCosts,
    makingUpCos,
    profitShare,
    expenses,
  };
}

export async function buildPortalBudgetPayload({ sheets, clientSheetId, clientName = "", bypassCache = false, _forceInputsReadMode = null, _forceFinancialsReadMode = null }) {
  const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId, clientName }).catch(() => null);
  const forceMode =
    _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational"
      ? _forceInputsReadMode
      : null;
  const forceFinMode =
    _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
      ? _forceFinancialsReadMode
      : forceMode;
  const isGridRetired = Boolean(sbCtx?.gridStorageRetired === true);
  const isPureRel = Boolean(
    sbCtx?.phase9CalcMode === "pure_relational" ||
    isGridRetired ||
    forceMode === "relational" ||
    forceFinMode === "relational"
  );
  const useRelReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceMode
      ? forceMode === "relational"
      : Boolean((isPureRel || (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational")) && sbCtx?.clientId);
  const useRelFinReads = isPureRel || canUseRelationalFinancialViewReads(sbCtx, forceFinMode);

  let budgetDisp = [];
  let actualsDisp = [];
  let budgetMath = [];
  let fullBudgetDisp = null;
  let fullBudgetMath = null;
  let relBundleRef = null;
  let budStateRef = null;
  let mode = "Revenue";
  let rawDirectCostsMode = "Contractors";
  let usedRelReads = false;
  let usedRelActuals = false;
  const budgetUuidByRow = new Map();

  if (useRelReads && sbCtx?.clientId) {
    const canTrySeries = isGridRetired || (forceMode !== "grid" && forceFinMode !== "grid");
    const [relBundle, series, preloadedKiCtx] = await Promise.all([
      preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true }).catch(() => null),
      canTrySeries
        ? loadClientContinuousMetricSeries(sbCtx, { bypassCache }).catch(() => null)
        : Promise.resolve(null),
      canTrySeries
        ? loadRelationalKeyInfoContext(sbCtx, { includeTabMeta: true }).catch(() => null)
        : Promise.resolve(null),
    ]);
    relBundleRef = relBundle;

    for (const b of relBundle?.budgetItems || []) {
      if (b?.sheet_row_num && b?.id) budgetUuidByRow.set(Number(b.sheet_row_num), b.id);
    }

    if (series) {
      const kiCtx = preloadedKiCtx || (await loadRelationalKeyInfoContext(sbCtx, { includeTabMeta: true }));
      const hasBudgetMeta = kiCtx?.tabMeta?.Budget?.present;
      if (!isPureRel && hasBudgetMeta === false && !relBundle?.rollups?._budgetRollups) {
        return {
          _skipCache: true,
          _noBudgetTab: true,
          message: "No Budget tab found for this client sheet",
        };
      }
      return buildPortalBudgetPayloadFromSeries({
        series,
        kiCtx,
        budgetItems: relBundle?.budgetItems || [],
        salaryIncreaseRules: Array.isArray(relBundle?.rollups?._budgetRollups?.salaryIncreaseRules)
          ? relBundle.rollups._budgetRollups.salaryIncreaseRules
          : [],
        employeeAdjustments: Array.isArray(relBundle?.employeeAdjustments)
          ? relBundle.employeeAdjustments.filter((a) => String(a?.scope || "").toLowerCase() === "budget")
          : [],
        perFyListsEnabled: Boolean(relBundle?.rollups?._budgetRollups?.perFyListsEnabled),
        salaryParityMinFyStartYm: relBundle?.rollups?._budgetRollups?.salaryParityMinFyStartYm || undefined,
        salaryParityByFy: relBundle?.rollups?._budgetRollups?.salaryParityByFy || null,
        assumedDirectCostsByFy: relBundle?.rollups?._budgetRollups?.assumedDirectCostsByFy || null,
        commissionsAssumptionsByFy: relBundle?.rollups?._budgetRollups?.commissionsAssumptionsByFy || null,
        plannedBonuses: Array.isArray(relBundle?.rollups?._budgetRollups?.plannedBonuses)
          ? relBundle.rollups._budgetRollups.plannedBonuses
          : [],
        nonOperatingByFy: relBundle?.rollups?._budgetRollups?.nonOperatingByFy || null,
        budgetLocksByFy: relBundle?.rollups?._budgetRollups?.budgetLocksByFy || null,
        fallbackBudgetTab: relBundle?.tabBlueprints?.Budget || null,
        fallbackPerfTab: null,
      });
    }

    const finRes = useRelFinReads
      ? await loadRelationalFinancialGrids(sbCtx, ["Performance"]).catch(() => null)
      : null;

    if (finRes?.tabs?.Performance || isPureRel) {
      const kiCtx = preloadedKiCtx || (await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: finRes?.bundle }));
      const hasBudgetMeta = kiCtx?.tabMeta?.Budget?.present;
      if (!isPureRel && hasBudgetMeta === false && !relBundle?.rollups?._budgetRollups) {
        return {
          _skipCache: true,
          _noBudgetTab: true,
          message: "No Budget tab found for this client sheet",
        };
      }
      usedRelActuals = true;
      actualsDisp = finRes?.tabs?.Performance
        ? sliceFinancialTabValues(finRes.tabs.Performance, "Performance", {
            startRow0: 0,
            endRow0: 48,
            startCol0: 0,
            endCol0: 49,
            formatted: true,
          })
        : [];
      mode = kiCtx.revenueFocus || "Revenue";
      rawDirectCostsMode = kiCtx.directCostsMode || "Contractors";
    } else {
      const activeSheets = sheets || (await getSheetsClient());
      const [existingTitles, formattedBatchResp] = await Promise.all([
        getSheetTitles(activeSheets, clientSheetId),
        withRetry(() =>
          activeSheets.spreadsheets.values.batchGet({
            spreadsheetId: clientSheetId,
            ranges: ["Performance!A1:AX49", "KeyInfo!B15", "KeyInfo!D8"],
            valueRenderOption: "FORMATTED_VALUE",
          })
        ),
      ]);
      if (!existingTitles.has("Budget")) {
        return {
          _skipCache: true,
          _noBudgetTab: true,
          message: "No Budget tab found for this client sheet",
        };
      }
      actualsDisp = formattedBatchResp.data?.valueRanges?.[0]?.values || [];
      mode = String(formattedBatchResp.data?.valueRanges?.[1]?.values?.[0]?.[0] || "Revenue").trim();
      rawDirectCostsMode = String(formattedBatchResp.data?.valueRanges?.[2]?.values?.[0]?.[0] || "Contractors").trim();
    }

    if (relBundle?.rollups?._budgetRollups || (isPureRel && relBundle)) {
      usedRelReads = true;
      const budState = reconstructRelationalTabFromBundle(relBundle, "Budget");
      budStateRef = budState;
      budgetDisp = sliceRelationalTabValues(budState, "Budget", { startRow0: 0, endRow0: 48, startCol0: 0, endCol0: 49, formatted: true });
      budgetMath = sliceRelationalTabValues(budState, "Budget", { startRow0: 0, endRow0: 48, startCol0: 0, endCol0: 49, formatted: false });
    }
  } else {
    const activeSheets = sheets || (await getSheetsClient());
    const existingTitles = await getSheetTitles(activeSheets, clientSheetId);
    if (!existingTitles.has("Budget")) {
      return {
        _skipCache: true,
        _noBudgetTab: true,
        message: "No Budget tab found for this client sheet",
      };
    }
  }

  if (!usedRelReads) {
    const activeSheets = sheets || (await getSheetsClient());
    const [formattedBatchResp, mathResp, fetchedLookup] = await Promise.all([
      withRetry(() =>
        activeSheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: usedRelActuals
            ? ["Budget!A1:AX260"]
            : ["Budget!A1:AX260", "Performance!A1:AX49", "KeyInfo!B15", "KeyInfo!D8"],
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        activeSheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Budget!A1:AX260",
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      sbCtx?.inputsMode === "relational" && sbCtx?.clientId && budgetUuidByRow.size === 0
        ? getClientRelationalInputsLookup(sbCtx, { includeEmployees: false, includeOutgoing: false, includeBudget: true }).catch(() => null)
        : Promise.resolve(null),
    ]);

    for (const [rNum, b] of fetchedLookup?.budgetByRow?.entries() || []) {
      if (b?.id) budgetUuidByRow.set(Number(rNum), b.id);
    }

    fullBudgetDisp = formattedBatchResp.data?.valueRanges?.[0]?.values || [];
    budgetDisp = fullBudgetDisp.slice(0, 49);
    if (!usedRelActuals) {
      actualsDisp = formattedBatchResp.data?.valueRanges?.[1]?.values || [];
      mode = String(formattedBatchResp.data?.valueRanges?.[2]?.values?.[0]?.[0] || "Revenue").trim();
      rawDirectCostsMode = String(formattedBatchResp.data?.valueRanges?.[3]?.values?.[0]?.[0] || "Contractors").trim();
    }
    fullBudgetMath = mathResp.data?.values || [];
    budgetMath = fullBudgetMath.slice(0, 49);
  }

  const directCostsMode =
    mode.toLowerCase() === "income"
      ? "Pass-through"
      : rawDirectCostsMode === "Pass-through"
        ? "Pass-through"
        : "Contractors";

  if (budgetDisp.length === 0) {
    return {
      _skipCache: true,
      _noBudgetTab: true,
      message: "Budget tab is empty",
    };
  }

  // Dynamic N-FY blocks (Year 1: G:T = start 6, Year 2: V:AI = start 21, Year 3: AK:AX = start 36, Year 4+: +15 cols each)
  const budgetFyCount = Math.max(
    3,
    Math.floor((Math.max(50, Array.isArray(budgetDisp[0]) ? budgetDisp[0].length : 50) - 5) / 15)
  );
  const yearBlocks = Array.from({ length: budgetFyCount }, (_, fy) => ({
    id: `year${fy + 1}`,
    label: `Year ${fy + 1}`,
    start: 6 + fy * 15,
    count: 14,
  }));

  const today = new Date();
  let currentYearIdx = 0;
  let fallbackIdx = 0;

  const parsedYears = yearBlocks.map((blk, yIdx) => {
    const startCol = blk.start;
    const monthRow = budgetDisp[0] || [];
    const statusRow = budgetDisp[1] || [];

    // Extract 12 months
    const months = [];
    for (let m = 0; m < 12; m++) {
      const colIdx = startCol + m;
      const monthLabel = monthRow[colIdx] || `M${m + 1}`;
      const status = statusRow[colIdx] || "Budget";
      const dateObj = parseMonthYear(monthLabel);

      if (dateObj) {
        const fyStart = new Date(dateObj.getFullYear(), dateObj.getMonth(), 1);
        const fyEnd = new Date(dateObj.getFullYear(), dateObj.getMonth() + 1, 0, 23, 59, 59);
        if (today >= fyStart && today <= fyEnd) {
          currentYearIdx = yIdx;
        }
        if (today > fyEnd) fallbackIdx = yIdx;
      }

      months.push({
        index: m + 1,
        label: monthLabel,
        isoMonth: dateObj ? `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}` : null,
        status: status,
        colIdx,
      });
    }

    const totalColIdx = startCol + 13;
    const fyTotalLabel = monthRow[totalColIdx] || "FY Total";

    // Extract rows (Row 3 to 49 incl. Operating profit %)
    const rows = [];
    const numRows = Math.min(budgetDisp.length, 49);
    for (let r = 2; r < numRows; r++) {
      let rowLabel = String(budgetDisp[r]?.[0] || "").trim();
      if (!rowLabel) continue;
      if (r === 29 && mode.toLowerCase() !== "income") {
        if (directCostsMode === "Contractors") continue;
        if (directCostsMode === "Pass-through") rowLabel = "Pass-through costs";
      }

      const rowValues = [];
      const rowMathValues = [];
      for (let m = 0; m < 12; m++) {
        rowValues.push(String(budgetDisp[r]?.[startCol + m] || "£0").trim());
        const mRaw = budgetMath[r]?.[startCol + m];
        rowMathValues.push(
          typeof mRaw === "number" && Number.isFinite(mRaw) ? mRaw : 0
        );
      }
      const totalVal = String(budgetDisp[r]?.[totalColIdx] || "£0").trim();
      const totalMathRaw = budgetMath[r]?.[totalColIdx];
      const totalMathVal = typeof totalMathRaw === "number" && Number.isFinite(totalMathRaw) ? totalMathRaw : 0;

      // Actual row from Performance for comparison
      const actualRowValues = [];
      for (let m = 0; m < 12; m++) {
        actualRowValues.push(String(actualsDisp[r]?.[startCol + m] || "£0").trim());
      }
      const actualTotalVal = String(actualsDisp[r]?.[totalColIdx] || "£0").trim();

      const budMeta = getBudgetLineSemanticMeta(r + 1, rowLabel);
      rows.push({
        rowIndex: r + 1,
        metricKey: budMeta.metricKey,
        sensitivity: budMeta.sensitivity,
        budgetItemUuid: budgetUuidByRow.get(r + 1) || null,
        label: rowLabel,
        values: rowValues,
        mathValues: rowMathValues,
        total: totalVal,
        totalMath: totalMathVal,
        actualValues: actualRowValues,
        actualTotal: actualTotalVal,
      });
    }

    return {
      id: blk.id,
      label: blk.label,
      yearIndex: yIdx,
      months,
      fyTotalLabel,
      rows,
    };
  });

  if (currentYearIdx === 0 && fallbackIdx > 0) {
    currentYearIdx = fallbackIdx;
  }

  const hasNBToFind = Boolean(hasNBToFindInBudget({ rawVals: budgetDisp, mathVals: budgetMath, mode }));

  let breakdown = null;
  let belowOperatingProfitByYear = null;
  if (usedRelReads && sbCtx?.clientId) {
    const tki = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
    if (tki?.fy_start_date && Array.isArray(relBundleRef?.budgetItems)) {
      const fyCal = computeFyCalendar(tki.fy_start_date, { fyCount: yearBlocks.length });
      const salaryIncreaseRules = Array.isArray(relBundleRef?.rollups?._budgetRollups?.salaryIncreaseRules)
        ? relBundleRef.rollups._budgetRollups.salaryIncreaseRules
        : [];
      const budModel = computeBudgetModel({
        budgetItems: relBundleRef.budgetItems,
        tenantKeyInfo: {
          ...tki,
          revenue_or_income_mode: mode,
          direct_costs_mode: rawDirectCostsMode,
        },
        fyCalendar: fyCal,
        windowOffsetMonths: 0,
        perFyListsEnabled: Boolean(relBundleRef?.rollups?._budgetRollups?.perFyListsEnabled),
        salaryParityMinFyStartYm: relBundleRef?.rollups?._budgetRollups?.salaryParityMinFyStartYm || undefined,
        salaryParityByFy: relBundleRef?.rollups?._budgetRollups?.salaryParityByFy || null,
        assumedDirectCostsByFy: relBundleRef?.rollups?._budgetRollups?.assumedDirectCostsByFy || null,
        commissionsAssumptionsByFy: relBundleRef?.rollups?._budgetRollups?.commissionsAssumptionsByFy || null,
        plannedBonuses: Array.isArray(relBundleRef?.rollups?._budgetRollups?.plannedBonuses)
          ? relBundleRef.rollups._budgetRollups.plannedBonuses
          : [],
        nonOperatingByFy: relBundleRef?.rollups?._budgetRollups?.nonOperatingByFy || null,
        corpTaxConfig: tki?.key_info_extra?.corpTaxConfig || null,
        budgetLocksByFy: relBundleRef?.rollups?._budgetRollups?.budgetLocksByFy || null,
        salaryIncreaseRules,
        employeeAdjustments: Array.isArray(relBundleRef?.employeeAdjustments)
          ? relBundleRef.employeeAdjustments.filter((a) => String(a?.scope || "").toLowerCase() === "budget")
          : [],
      });
      breakdown = budModel?.breakdown || null;
      if (Array.isArray(budModel?.belowOperatingProfitByFy)) {
        belowOperatingProfitByYear = budModel.belowOperatingProfitByFy;
      }
    } else if (budStateRef) {
      const maxCol0 = Math.max(49, 6 + yearBlocks.length * 15 - 1);
      const gridDisp260 = sliceRelationalTabValues(budStateRef, "Budget", { startRow0: 0, endRow0: 259, startCol0: 0, endCol0: maxCol0, formatted: true });
      const gridMath260 = sliceRelationalTabValues(budStateRef, "Budget", { startRow0: 0, endRow0: 259, startCol0: 0, endCol0: maxCol0, formatted: false });
      breakdown = buildBudgetBreakdownFromGrid_(gridDisp260, gridMath260, yearBlocks, {
        isIncomeMode: mode.toLowerCase() === "income",
        directCostsMode,
        useGpMethod: String(tki?.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no",
      });
    }
  } else if (fullBudgetDisp) {
    breakdown = buildBudgetBreakdownFromGrid_(fullBudgetDisp, fullBudgetMath || [], yearBlocks, {
      isIncomeMode: mode.toLowerCase() === "income",
      directCostsMode,
    });
  }

  const fallbackPublicLocks = buildPublicBudgetLocksByFy(
    relBundleRef?.rollups?._budgetRollups?.budgetLocksByFy || null,
    { includeFrozenConfig: false, includeStaffIdentity: false }
  );
  const annotatedParsedYears = parsedYears.map((yr, idx) => {
    const fyStartIso = Array.isArray(belowOperatingProfitByYear)
      ? belowOperatingProfitByYear[idx]?.fyStartYm || ""
      : "";
    const lockEntry = fyStartIso ? fallbackPublicLocks[fyStartIso] || null : null;
    return {
      ...yr,
      fyStartYm: fyStartIso || undefined,
      isApproved: Boolean(lockEntry?.locked),
      approvedAt: lockEntry?.locked ? lockEntry.lockedAt || null : null,
    };
  });

  return {
    _horizonV: 3,
    _cachedAt: new Date().toISOString(),
    fyCount: yearBlocks.length,
    hasBudget: true,
    hasNBToFind,
    mode,
    directCostsMode,
    currentYearIdx,
    approvedByFy: annotatedParsedYears.map((y) => Boolean(y.isApproved)),
    years: annotatedParsedYears,
    rawVals: budgetDisp,
    mathVals: budgetMath,
    breakdown,
    belowOperatingProfitByYear: Array.isArray(belowOperatingProfitByYear) ? belowOperatingProfitByYear : [],
    inputsReadMode: usedRelReads ? "relational" : "grid",
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  const rl = await checkRateLimit("portal-budget", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const rawClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();
  const bypassCache = req.query.bypassCache === "true" || req.body?.bypassCache === true;
  const isAutoRefresh = req.query.autoRefresh === "true" || req.body?.autoRefresh === true;

  if (!rawClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  // Universal Fail-Closed Authorization Guard: binds clientId / sheetId to tenant identity
  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: rawClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: rawClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }
  const clientSheetId = auth.clientSheetId;
  const liveGate = await assertClientPortalLive(sessionUser, auth.clientName || clientName, res);
  if (!liveGate.allowed) return;
  const budgetGate = await assertPortalBudgetAllowed(sessionUser, {
    clientId: auth.clientId || rawClientId,
    clientName: auth.clientName || clientName,
  });
  if (!budgetGate.allowed) {
    return res.status(budgetGate.status || 403).json({
      success: false,
      error: budgetGate.error || "Budget functionality is not enabled for this workspace.",
    });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const cacheKey = `pulse:portal:budget:${clientSheetId}`;

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: BUDGET_CACHE_TTL_SECS,
      redisTtlSecs: BUDGET_REDIS_TTL_SECS,
      isValidPayload: (p) =>
        Boolean(
          p &&
          p._horizonV === 3 &&
          (p.hasBudget === false || p._noBudgetTab || Array.isArray(p.belowOperatingProfitByYear))
        ),
      fetchFreshFn: () =>
        buildPortalBudgetPayload({
          sheets,
          clientSheetId,
          clientName: auth.clientName || clientName,
          bypassCache,
        }),
    });

    if (result.data?._noBudgetTab) {
      const noBudgetMsg = sessionUser?.isAdmin
        ? (result.data.message || "No Budget tab found for this client sheet")
        : "No budget configured for this workspace";
      return res.status(200).json({
        success: true,
        hasBudget: false,
        message: noBudgetMsg,
        data: {
          hasBudget: false,
          message: noBudgetMsg,
        },
      });
    }

    const SENSITIVE_BUDGET_RE =
      /dividend|director|salar|wages|remuneration|paye|\bnic\b|pension|payroll|net\s*pay|staff\s*cost|staff\s*ratio|retained\s*profit/i;
    const isRestrictedBudgetRow = (r) =>
      Boolean(
        r?.sensitivity === "payroll_or_dividends" ||
        BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS.has(r?.metricKey) ||
        SENSITIVE_BUDGET_RE.test(String(r?.label || ""))
      );
    const isSenior = !canViewSalariesAndDividends(sessionUser);
    let responseData = result.data;
    if (!sessionUser?.isAdmin && responseData && typeof responseData === "object") {
      responseData = { ...responseData };
      delete responseData.inputsReadMode;
      if (Array.isArray(responseData.years)) {
        responseData.years = responseData.years.map((yr) => ({
          ...yr,
          months: Array.isArray(yr.months)
            ? yr.months.map(({ colIdx: _ci, ...mRest }) => mRest)
            : yr.months,
          ...(isSenior && Array.isArray(yr.rows)
            ? { rows: yr.rows.filter((r) => !isRestrictedBudgetRow(r)) }
            : {}),
        }));
      }
      if (isSenior) {
        const maskBudgetGrid = (grid) =>
          Array.isArray(grid)
            ? grid.map((r, rIdx) => {
              if (rIdx >= 2 && Array.isArray(r) && SENSITIVE_BUDGET_RE.test(String(r[0] || ""))) {
                return [r[0], ...r.slice(1).map(() => "")];
              }
              return r;
            })
            : grid;
        if (Array.isArray(responseData.rawVals)) responseData.rawVals = maskBudgetGrid(responseData.rawVals);
        if (Array.isArray(responseData.mathVals)) responseData.mathVals = maskBudgetGrid(responseData.mathVals);
        if (responseData.breakdown && typeof responseData.breakdown === "object") {
          const nextExpenses = Array.isArray(responseData.breakdown.expenses)
            ? responseData.breakdown.expenses.filter(
                (it) =>
                  !SENSITIVE_BUDGET_RE.test(String(it?.label || it?.name || it?.category || "")) &&
                  !isEmployeeCommissionOutgoingRow(it) &&
                  !/assumed\s+commissions\s*\(employees\)/i.test(String(it?.label || it?.name || ""))
              )
            : responseData.breakdown.expenses;
          responseData.breakdown = {
            ...responseData.breakdown,
            salaries: [],
            dividends: null,
            dividendRows: [],
            employmentAllowance: null,
            statutoryRecovery: null,
            contractors: [],
            directCosts: [],
            makingUpCos: null,
            profitShare: null,
            ...(nextExpenses !== undefined ? { expenses: nextExpenses } : {}),
            budgetCommissionsSummary: null,
            ...(Array.isArray(responseData.breakdown.belowOperatingProfitByFy)
              ? {
                  belowOperatingProfitByFy: responseData.breakdown.belowOperatingProfitByFy.map((b) =>
                    redactBelowOperatingProfitForRestrictedUser(b)
                  ),
                }
              : {}),
          };
        }
        if (responseData.dividendRows) responseData.dividendRows = [];
        if (responseData.employmentAllowance !== undefined) responseData.employmentAllowance = null;
        if (responseData.statutoryRecovery !== undefined) responseData.statutoryRecovery = null;
        if (responseData.budgetCommissionsSummary !== undefined) {
          responseData.budgetCommissionsSummary = null;
        }
        if (Array.isArray(responseData.belowOperatingProfitByYear)) {
          responseData.belowOperatingProfitByYear = responseData.belowOperatingProfitByYear.map((b) =>
            redactBelowOperatingProfitForRestrictedUser(b)
          );
        }
      }
    }

    return res.status(200).json({
      success: true,
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      data: responseData,
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/budget error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}
