import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, unwrapSheetId } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { formatMoney as formatPortalMoney, parseMoney as parsePortalMoney } from "../../../services/deepDiveHelper.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { getCashLineSemanticMeta, CASH_PAYROLL_DIVIDEND_METRIC_KEYS } from "../../../utils/cashRowKeys.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import {
  loadClientContinuousMetricSeries,
  buildPortalCashPayloadFromSeries,
} from "../../../services/metricSeriesService.js";
import { buildPortalTaxBillMetaByMonth } from "../../../services/taxBillsService.js";
import { buildPortalAdjustmentItemsByMonth } from "../../../services/cashAdjustmentsService.js";
import { loadUnscheduledCashJobsSummary } from "../../../services/customerPaymentStatsService.js";
import {
  buildFinancialSheetRowData,
  canUseRelationalFinancialViewReads,
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
} from "../../../services/relationalFinancialViewHelper.js";

const CASH_CACHE_TTL_SECS = 60; // 60s L1 fresh window
const CASH_REDIS_TTL_SECS = 86400; // 24h Redis SWR retention

// Fast month string parser (e.g. "Oct 26" -> Date)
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

/**
 * Redacts restricted salary and dividend details for Senior (Restricted) users while
 * merging their combined total onto the Salaries outgoing row purely by semantic
 * `metricKey` / `sensitivity` (never hardcoded spreadsheet row numbers).
 */
export function sanitizeCashForUser(payload, isSeniorUser) {
  if (!isSeniorUser || !payload) return payload;
  const isRestrictedLabel = (lbl) =>
    /salar|divid|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i.test(String(lbl || ""));

  const isPayrollOrDividendRow = (r) =>
    Boolean(
      r?.sensitivity === "payroll_or_dividends" ||
      CASH_PAYROLL_DIVIDEND_METRIC_KEYS.has(r?.metricKey) ||
      isRestrictedLabel(r?.label)
    );

  let detectedCurrency = payload.currencySymbol || "£";
  const sampleRows = [...(payload.excludingPipeline || []), ...(payload.includingPipeline || [])];
  for (const r of sampleRows) {
    if (isPayrollOrDividendRow(r)) continue;
    const sampleVal = (r?.rollingValues || []).find((v) => /[£$€¥]/.test(String(v || "")));
    if (sampleVal) {
      const m = String(sampleVal).match(/([£$€¥])/);
      if (m) {
        detectedCurrency = m[1];
        break;
      }
    }
  }
  const resolvedThousandsSep = payload.thousandsSeparator || (detectedCurrency === "€" ? "." : ",");

  const mergeAndRedactSection = (rows) => {
    if (!Array.isArray(rows)) return rows;
    const rowsToMerge = rows.filter((r) => isPayrollOrDividendRow(r));
    const primaryTarget =
      rowsToMerge.find((r) => r?.metricKey === "salaries_outgoing") ||
      rowsToMerge.find((r) => /^salaries\s*outgoing$/i.test(String(r?.label || "").trim())) ||
      rowsToMerge.find((r) => /salar/i.test(String(r?.label || "")) && !/divid|adjust/i.test(String(r?.label || ""))) ||
      rowsToMerge[0] ||
      null;

    const sumNumericArrays = (fieldName) => {
      const maxLen = rowsToMerge.reduce((mx, r) => Math.max(mx, Array.isArray(r?.[fieldName]) ? r[fieldName].length : 0), 0);
      return Array.from({ length: maxLen }, (_, idx) => {
        let total = 0;
        for (const r of rowsToMerge) {
          const v = r?.[fieldName]?.[idx];
          total += typeof v === "number" && Number.isFinite(v) ? v : 0;
        }
        return Math.round(total * 100) / 100;
      });
    };

    const combinedRollingRaw = rowsToMerge.length > 0 ? sumNumericArrays("rollingRawValues") : null;
    const combinedAllRaw = rowsToMerge.length > 0 ? sumNumericArrays("allRawValues") : null;
    const combinedRollingVals = combinedRollingRaw ? combinedRollingRaw.map((n) => formatPortalMoney(n, 0, detectedCurrency, resolvedThousandsSep)) : null;
    const combinedAllVals = combinedAllRaw ? combinedAllRaw.map((n) => formatPortalMoney(n, 0, detectedCurrency, resolvedThousandsSep)) : null;

    return rows.map((r) => {
      if (primaryTarget && r === primaryTarget && combinedRollingRaw && combinedAllRaw) {
        return {
          ...r,
          label: "Salaries outgoing",
          rollingValues: combinedRollingVals,
          rollingRawValues: combinedRollingRaw,
          rollingNotes: Array.isArray(r.rollingNotes) ? r.rollingNotes.map(() => "") : r.rollingNotes,
          allValues: combinedAllVals,
          allRawValues: combinedAllRaw,
          allNotes: Array.isArray(r.allNotes) ? r.allNotes.map(() => "") : r.allNotes,
        };
      }
      if (isPayrollOrDividendRow(r)) {
        return {
          ...r,
          rollingValues: Array.isArray(r.rollingValues) ? r.rollingValues.map(() => "—") : r.rollingValues,
          rollingRawValues: Array.isArray(r.rollingRawValues) ? r.rollingRawValues.map(() => 0) : r.rollingRawValues,
          rollingNotes: Array.isArray(r.rollingNotes) ? r.rollingNotes.map(() => "") : r.rollingNotes,
          allValues: Array.isArray(r.allValues) ? r.allValues.map(() => "—") : r.allValues,
          allRawValues: Array.isArray(r.allRawValues) ? r.allRawValues.map(() => 0) : r.allRawValues,
          allNotes: Array.isArray(r.allNotes) ? r.allNotes.map(() => "") : r.allNotes,
        };
      }
      return r;
    });
  };

  let redactedAdjItemsByMonth = payload.adjustmentItemsByMonth;
  if (payload.adjustmentItemsByMonth && typeof payload.adjustmentItemsByMonth === "object") {
    redactedAdjItemsByMonth = Object.create(null);
    for (const [ym, byCat] of Object.entries(payload.adjustmentItemsByMonth)) {
      if (!byCat || typeof byCat !== "object") continue;
      const nextByCat = Object.create(null);
      for (const [catKey, list] of Object.entries(byCat)) {
        if (catKey === "cashSalaries" || catKey === "dividends") continue;
        if (Array.isArray(list)) {
          nextByCat[catKey] = list.map((it) => (it && typeof it === "object" ? { ...it } : it));
        }
      }
      if (Object.keys(nextByCat).length > 0) {
        redactedAdjItemsByMonth[ym] = nextByCat;
      }
    }
  }

  return {
    ...payload,
    excludingPipeline: mergeAndRedactSection(payload.excludingPipeline),
    includingPipeline: mergeAndRedactSection(payload.includingPipeline),
    ...(payload.adjustmentItemsByMonth ? { adjustmentItemsByMonth: redactedAdjItemsByMonth } : {}),
  };
}

export async function buildPortalCashPayload({
  sheets,
  clientSheetId,
  clientName = "",
  bypassCache = false,
  _forceFinancialsReadMode = null,
}) {
  const cleanSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const forceMode =
    _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
      ? _forceFinancialsReadMode
      : null;

  const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: cleanSheetId, clientName }).catch(() => null);
  const isPureRel = Boolean(
    sbCtx?.phase9CalcMode === "pure_relational" ||
    sbCtx?.gridStorageRetired === true ||
    forceMode === "relational"
  );
  const useRel = isPureRel || canUseRelationalFinancialViewReads(sbCtx, forceMode);

  let rawRows = [];
  let b146Val = "";
  let b10Val = "";
  let showExpVal = "";
  let modeVal = "";
  let dcModeVal = "";
  let usedRel = false;
  const horizonFyCount = 3;

  let taxBillMetaByMonth = {};
  let adjustmentItemsByMonth = {};
  let unscheduledJobsWarning = null;
  if (sbCtx?.clientId && isSupabaseConfigured()) {
    const sbAdmin = getSupabaseAdmin();
    const [tbMeta, adjItems, unschWarn] = await Promise.all([
      buildPortalTaxBillMetaByMonth(sbAdmin, sbCtx.clientId).catch(() => ({})),
      buildPortalAdjustmentItemsByMonth(sbAdmin, sbCtx.clientId).catch(() => ({})),
      loadUnscheduledCashJobsSummary(sbAdmin, sbCtx.clientId).catch(() => null),
    ]);
    taxBillMetaByMonth = tbMeta || {};
    adjustmentItemsByMonth = adjItems || {};
    unscheduledJobsWarning = unschWarn && unschWarn.totalCount > 0 ? unschWarn : null;
  }

  if (useRel && sbCtx?.clientId) {
    const [{ bundle, tabs }, series] = await Promise.all([
      loadRelationalFinancialGrids(sbCtx, ["Cash"], {
        includeCashAdjustments: true,
      }),
      (sbCtx?.gridStorageRetired === true || forceMode !== "grid")
        ? loadClientContinuousMetricSeries(sbCtx, { bypassCache }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (series || tabs.Cash || isPureRel) {
      const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: bundle });
      if (series) {
        const cashPayload = buildPortalCashPayloadFromSeries({
          series,
          kiCtx,
          fallbackCashTab: tabs.Cash || null,
          taxBillMetaByMonth,
          adjustmentItemsByMonth,
        });
        return cashPayload && unscheduledJobsWarning
          ? { ...cashPayload, unscheduledJobsWarning }
          : cashPayload;
      }
      usedRel = true;
      rawRows = tabs.Cash
        ? buildFinancialSheetRowData(tabs.Cash, "Cash", {
            startRow0: 0,
            endRow0: 79,
            startCol0: 0,
            endCol0: 51,
          })
        : [];
      b146Val = String(kiCtx?.portalFeatureFlags?.showCashflowChart || "yes").trim().toLowerCase();
      b10Val = String(kiCtx?.taxPaymentMethod || "").trim().toLowerCase();
      showExpVal = String(kiCtx?.portalFeatureFlags?.showExpansionBreakdowns || "yes").trim().toLowerCase();
      modeVal = String(kiCtx?.revenueFocus || "Revenue").trim();
      dcModeVal = String(kiCtx?.directCostsMode || "Contractors").trim();
    }
  }

  if (!usedRel) {
    const activeSheets = sheets || (await getSheetsClient());
    const resp = await withRetry(() =>
      activeSheets.spreadsheets.get({
        spreadsheetId: cleanSheetId,
        ranges: ["Cash!A1:AZ80", "KeyInfo!B146", "KeyInfo!B10", "KeyInfo!B15", "KeyInfo!D8"],
        fields: "sheets(properties.title,data.rowData.values(formattedValue,effectiveValue,note))",
      })
    );

    const cashSheet = resp.data?.sheets?.find((s) => s.properties?.title === "Cash");
    const keyInfoSheets = resp.data?.sheets?.filter((s) => s.properties?.title === "KeyInfo") || [];
    rawRows = cashSheet?.data?.[0]?.rowData || [];
    for (const ks of keyInfoSheets) {
      for (const d of ks?.data || []) {
        const valStr = String(d?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
        if (d?.startRow === 145) b146Val = valStr;
        else if (d?.startRow === 9) b10Val = valStr;
        else if (d?.startRow === 14) modeVal = valStr;
        else if (d?.startRow === 7) dcModeVal = valStr;
      }
    }
    if (!b146Val && !b10Val && keyInfoSheets[0]?.data?.length >= 2) {
      b146Val = String(keyInfoSheets[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      b10Val = String(keyInfoSheets[0]?.data?.[1]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      if (!modeVal && keyInfoSheets[0]?.data?.[2]) {
        modeVal = String(keyInfoSheets[0]?.data?.[2]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      }
      if (!dcModeVal && keyInfoSheets[0]?.data?.[3]) {
        dcModeVal = String(keyInfoSheets[0]?.data?.[3]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      }
    }
    if ((!b146Val || !showExpVal || !modeVal || !dcModeVal) && isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        const targetName = sbCtx?.clientName || clientName;
        if (sb && targetName) {
          const { data: tki } = await sb
            .from("tenant_key_info")
            .select("portal_feature_flags, revenue_or_income_mode, direct_costs_mode")
            .eq("client_name", targetName)
            .limit(1);
          const tkiRow = tki?.[0] || {};
          const pFlags = tkiRow.portal_feature_flags || {};
          if (!b146Val && pFlags.showCashflowChart !== undefined && pFlags.showCashflowChart !== null && String(pFlags.showCashflowChart).trim() !== "") {
            b146Val = String(pFlags.showCashflowChart).trim().toLowerCase();
          }
          if (!showExpVal && pFlags.showExpansionBreakdowns !== undefined && pFlags.showExpansionBreakdowns !== null && String(pFlags.showExpansionBreakdowns).trim() !== "") {
            showExpVal = String(pFlags.showExpansionBreakdowns).trim().toLowerCase();
          }
          if (!modeVal && tkiRow.revenue_or_income_mode) {
            modeVal = String(tkiRow.revenue_or_income_mode).trim();
          }
          if (!dcModeVal && tkiRow.direct_costs_mode) {
            dcModeVal = String(tkiRow.direct_costs_mode).trim();
          }
        }
      } catch (_) { }
    }
  }

  const showChart = (b146Val || "yes") === "yes";
  const showExpansionBreakdowns = (showExpVal || "yes") !== "no";
  const isTransfersMode = b10Val.includes("transfer");
  const mode = String(modeVal || "").trim().toLowerCase().includes("income") ? "Income" : "Revenue";
  const directCostsMode =
    mode === "Income"
      ? "Pass-through"
      : String(dcModeVal || "").trim().toLowerCase().includes("pass")
        ? "Pass-through"
        : "Contractors";
  let cashGridCurrency = "£";
  let cashGridSep = ",";
  for (let sr = 0; sr < Math.min(rawRows.length, 40); sr++) {
    const vals = rawRows[sr]?.values || [];
    const hit = vals.find((c) => /[£$€¥]/.test(String(c?.formattedValue || "")));
    if (hit) {
      const mSym = String(hit.formattedValue).match(/([£$€¥])/);
      if (mSym) cashGridCurrency = mSym[1];
      if (cashGridCurrency === "€") cashGridSep = ".";
      break;
    }
  }

  if (!rawRows.length) {
    return { _skipCache: true, _notFound: true };
  }

  const headerRow = rawRows[0]?.values || [];
  const monthCols = [];

  for (let c = 1; c < headerRow.length; c++) {
    const h = String(headerRow[c]?.formattedValue || "").trim();
    if (!h) continue;
    const parsedDate = parseMonthYear(h);
    const ym = parsedDate
      ? `${parsedDate.getFullYear()}-${String(parsedDate.getMonth() + 1).padStart(2, "0")}`
      : "";
    monthCols.push({
      colIndex: c,
      monthStr: h,
      ym,
      date: parsedDate ? parsedDate.toISOString() : null,
    });
  }

  const today = new Date();
  let currentMonthIdx = 0;
  for (let i = 0; i < monthCols.length; i++) {
    const d = monthCols[i].date ? new Date(monthCols[i].date) : null;
    if (d) {
      const mStart = new Date(d.getFullYear(), d.getMonth(), 1);
      const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59);
      if (today >= mStart && today <= mEnd) {
        currentMonthIdx = i;
        break;
      }
    }
  }

  const windowStartIdx = Math.max(0, currentMonthIdx - 1);
  const windowEndIdx = Math.min(monthCols.length, windowStartIdx + 7);
  const rollingMonthCols = monthCols.slice(windowStartIdx, windowEndIdx);

  const extractRawVal = (cell, sep = ",") => {
    const eff = cell?.effectiveValue?.numberValue;
    if (typeof eff === "number" && Number.isFinite(eff)) return Math.round(eff * 100) / 100;
    const fmt = cell?.formattedValue;
    if (fmt === undefined || fmt === null || fmt === "") return 0;
    const n = parsePortalMoney(fmt, sep);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };

  const parseTableSection = (startRowIdx, endRowIdx) => {
    const sectionRows = [];
    for (let r = startRowIdx; r <= endRowIdx; r++) {
      const rowCells = rawRows[r]?.values || [];
      const label = String(rowCells[0]?.formattedValue || "").trim();
      if (!label) continue;

      const rollingValues = rollingMonthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const val = cell?.formattedValue;
        return val !== undefined && val !== null ? String(val).trim() : `${cashGridCurrency}0`;
      });

      const rollingRawValues = rollingMonthCols.map((m) => extractRawVal(rowCells[m.colIndex], cashGridSep));

      const rollingNotes = rollingMonthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const note = cell?.note;
        return note !== undefined && note !== null ? String(note).trim() : "";
      });

      const allValues = monthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const val = cell?.formattedValue;
        return val !== undefined && val !== null ? String(val).trim() : `${cashGridCurrency}0`;
      });

      const allRawValues = monthCols.map((m) => extractRawVal(rowCells[m.colIndex], cashGridSep));

      const allNotes = monthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const note = cell?.note;
        return note !== undefined && note !== null ? String(note).trim() : "";
      });

      const cashMeta = getCashLineSemanticMeta(r + 1, label);
      sectionRows.push({
        rowIndex: r + 1,
        metricKey: cashMeta.metricKey,
        categoryKey: cashMeta.categoryKey,
        isAdjustment: cashMeta.isAdjustment,
        sensitivity: cashMeta.sensitivity,
        label,
        rollingValues,
        rollingRawValues,
        rollingNotes,
        allValues,
        allRawValues,
        allNotes,
      });
    }
    return sectionRows;
  };

  const excludingPipelineRows = parseTableSection(2, 36);
  const includingPipelineRows = parseTableSection(43, 75);

  return {
    _horizonV: 2,
    _cachedAt: new Date().toISOString(),
    fyCount: Math.max(horizonFyCount, Math.ceil(monthCols.length / 12) || 3),
    currentMonth: monthCols[currentMonthIdx]?.monthStr || "Current Month",
    currentMonthIdx,
    rollingMonths: rollingMonthCols.map((m) => m.monthStr),
    rollingMonthKeys: rollingMonthCols.map((m) => m.ym),
    allMonths: monthCols.map((m) => m.monthStr),
    allMonthKeys: monthCols.map((m) => m.ym),
    excludingPipeline: excludingPipelineRows,
    includingPipeline: includingPipelineRows,
    showChart,
    showExpansionBreakdowns,
    isTransfersMode,
    mode,
    directCostsMode,
    taxBillMetaByMonth,
    adjustmentItemsByMonth,
    ...(unscheduledJobsWarning ? { unscheduledJobsWarning } : {}),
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

  const rl = await checkRateLimit("portal-cash", sessionUser.email || getTrustedClientIp(req), 120, 60);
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

  const isSeniorUser = Boolean(
    sessionUser.isSenior ||
    sessionUser.role === "Senior (Restricted)" ||
    String(sessionUser.role || "").toLowerCase().includes("senior")
  );

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const cacheKey = `pulse:portal:cash:${clientSheetId}`;

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: CASH_CACHE_TTL_SECS,
      redisTtlSecs: CASH_REDIS_TTL_SECS,
      isValidPayload: (p) => Boolean(p && p._horizonV === 2 && (p._notFound || (Array.isArray(p.allMonths) && p.directCostsMode))),
      fetchFreshFn: async () =>
        buildPortalCashPayload({
          sheets,
          clientSheetId,
          clientName: auth.clientName || clientName,
          bypassCache,
        }),
    });

    if (result.data?._notFound) {
      return res.status(404).json({
        success: false,
        error: sessionUser?.isAdmin ? "Cash sheet is empty or not found" : "Cash flow forecast is unavailable",
      });
    }

    return res.status(200).json({
      success: true,
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      data: sanitizeCashForUser(result.data, isSeniorUser),
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/cash error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}
