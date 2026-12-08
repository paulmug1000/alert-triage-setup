import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, getSheetTitles } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, canViewSalariesAndDividends } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { getBudgetLineSemanticMeta, BUDGET_PAYROLL_DIVIDEND_METRIC_KEYS } from "../../../utils/budgetRowKeys.js";
import { hasNBToFindInBudget } from "../../../services/deepDiveHelper.js";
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

export async function buildPortalBudgetPayload({ sheets, clientSheetId, clientName = "", _forceInputsReadMode = null, _forceFinancialsReadMode = null }) {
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
  let mode = "Revenue";
  let rawDirectCostsMode = "Contractors";
  let usedRelReads = false;
  let usedRelActuals = false;
  const budgetUuidByRow = new Map();

  if (useRelReads && sbCtx?.clientId) {
    const [relBundle, finRes, series] = await Promise.all([
      preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true }).catch(() => null),
      useRelFinReads
        ? loadRelationalFinancialGrids(sbCtx, ["Performance"]).catch(() => null)
        : Promise.resolve(null),
      (isGridRetired || (forceMode !== "grid" && forceFinMode !== "grid")) ? loadClientContinuousMetricSeries(sbCtx).catch(() => null) : Promise.resolve(null),
    ]);

    for (const b of relBundle?.budgetItems || []) {
      if (b?.sheet_row_num && b?.id) budgetUuidByRow.set(Number(b.sheet_row_num), b.id);
    }

    if (series || finRes?.tabs?.Performance || isPureRel) {
      const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: finRes?.bundle });
      const hasBudgetMeta = kiCtx?.tabMeta?.Budget?.present;
      if (!isPureRel && hasBudgetMeta === false && !relBundle?.rollups?._budgetRollups) {
        return {
          _skipCache: true,
          _noBudgetTab: true,
          message: "No Budget tab found for this client sheet",
        };
      }
      if (series) {
        const rawBudState =
          relBundle?.rollups?._budgetRollups || (isPureRel && relBundle)
            ? reconstructRelationalTabFromBundle(relBundle, "Budget")
            : null;
        return buildPortalBudgetPayloadFromSeries({
          series,
          kiCtx,
          budgetItems: relBundle?.budgetItems || [],
          fallbackBudgetTab: rawBudState,
          fallbackPerfTab: finRes?.tabs?.Performance || null,
        });
      }
      usedRelActuals = true;
      actualsDisp = finRes?.tabs?.Performance
        ? sliceFinancialTabValues(finRes.tabs.Performance, "Performance", {
            startRow0: 0,
            endRow0: 46,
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
            ranges: ["Performance!A1:AX47", "KeyInfo!B15", "KeyInfo!D8"],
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
      budgetDisp = sliceRelationalTabValues(budState, "Budget", { startRow0: 0, endRow0: 46, startCol0: 0, endCol0: 49, formatted: true });
      budgetMath = sliceRelationalTabValues(budState, "Budget", { startRow0: 0, endRow0: 46, startCol0: 0, endCol0: 49, formatted: false });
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
            ? ["Budget!A1:AX47"]
            : ["Budget!A1:AX47", "Performance!A1:AX47", "KeyInfo!B15", "KeyInfo!D8"],
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        activeSheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Budget!A1:AX47",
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

    budgetDisp = formattedBatchResp.data?.valueRanges?.[0]?.values || [];
    if (!usedRelActuals) {
      actualsDisp = formattedBatchResp.data?.valueRanges?.[1]?.values || [];
      mode = String(formattedBatchResp.data?.valueRanges?.[2]?.values?.[0]?.[0] || "Revenue").trim();
      rawDirectCostsMode = String(formattedBatchResp.data?.valueRanges?.[3]?.values?.[0]?.[0] || "Contractors").trim();
    }
    budgetMath = mathResp.data?.values || [];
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

    // Extract rows (Row 3 to 47)
    const rows = [];
    const numRows = Math.min(budgetDisp.length, 47);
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

  return {
    _horizonV: 2,
    _cachedAt: new Date().toISOString(),
    fyCount: yearBlocks.length,
    hasBudget: true,
    hasNBToFind,
    mode,
    directCostsMode,
    currentYearIdx,
    years: parsedYears,
    rawVals: budgetDisp,
    mathVals: budgetMath,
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
      isValidPayload: (p) => Boolean(p && p._horizonV === 2 && (p.hasBudget !== undefined || p._noBudgetTab)),
      fetchFreshFn: () =>
        buildPortalBudgetPayload({
          sheets,
          clientSheetId,
          clientName: auth.clientName || clientName,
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
      if (isSenior) {
        if (Array.isArray(responseData.years)) {
          responseData.years = responseData.years.map((yr) => ({
            ...yr,
            rows: Array.isArray(yr.rows)
              ? yr.rows.filter((r) => !isRestrictedBudgetRow(r))
              : yr.rows,
          }));
        }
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
