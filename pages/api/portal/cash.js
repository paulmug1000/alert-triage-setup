import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { verifyUserAuthorizedForSheet, unwrapSheetId } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { formatMoney as formatPortalMoney } from "../../../services/deepDiveHelper.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { getPortalRollingHorizon, buildHorizonCashTab } from "../../../services/portalHorizonAdapter.js";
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
 * merging their combined total onto the Salaries outgoing row.
 */
export function sanitizeCashForUser(payload, isSeniorUser) {
  if (!isSeniorUser || !payload) return payload;
  const isRestrictedLabel = (lbl) =>
    /salar|divid|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i.test(String(lbl || ""));

  let detectedCurrency = "£";
  const sampleRows = [...(payload.excludingPipeline || []), ...(payload.includingPipeline || [])];
  for (const r of sampleRows) {
    if (isRestrictedLabel(r?.label)) continue;
    const sampleVal = (r?.rollingValues || []).find((v) => /[£$€¥]/.test(String(v || "")));
    if (sampleVal) {
      const m = String(sampleVal).match(/([£$€¥])/);
      if (m) {
        detectedCurrency = m[1];
        break;
      }
    }
  }

  const mergeAndRedactSection = (rows, primaryRowIndex, mergeRowIndices) => {
    if (!Array.isArray(rows)) return rows;
    const mergeSet = new Set(mergeRowIndices);
    const indexedMergeRows = rows.filter((r) => mergeSet.has(r?.rowIndex));
    const rowsToMerge = indexedMergeRows.length > 0
      ? indexedMergeRows
      : rows.filter((r) => /salar|divid/i.test(String(r?.label || "")));

    const targetRowIndex = rowsToMerge.some((r) => r?.rowIndex === primaryRowIndex)
      ? primaryRowIndex
      : rowsToMerge[0]?.rowIndex;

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
    const combinedRollingVals = combinedRollingRaw ? combinedRollingRaw.map((n) => formatPortalMoney(n, 0, detectedCurrency, ",")) : null;
    const combinedAllVals = combinedAllRaw ? combinedAllRaw.map((n) => formatPortalMoney(n, 0, detectedCurrency, ",")) : null;

    return rows.map((r) => {
      if (targetRowIndex !== undefined && r?.rowIndex === targetRowIndex && combinedRollingRaw && combinedAllRaw) {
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
      if (mergeSet.has(r?.rowIndex) || isRestrictedLabel(r?.label)) {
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

  return {
    ...payload,
    excludingPipeline: mergeAndRedactSection(payload.excludingPipeline, 8, [8, 9, 10, 11]),
    includingPipeline: mergeAndRedactSection(payload.includingPipeline, 50, [50, 51, 52, 53]),
  };
}

export async function buildPortalCashPayload({
  sheets,
  clientSheetId,
  clientName = "",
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
  let usedRel = false;
  let horizonFyCount = 3;

  if (useRel && sbCtx?.clientId) {
    const [{ bundle, tabs }, rolling] = await Promise.all([
      loadRelationalFinancialGrids(sbCtx, ["Cash"], {
        includeCashAdjustments: true,
      }),
      (sbCtx?.gridStorageRetired === true || forceMode !== "grid") ? getPortalRollingHorizon(sbCtx).catch(() => null) : Promise.resolve(null),
    ]);
    if (tabs.Cash || rolling || isPureRel) {
      usedRel = true;
      const cashTab = rolling ? buildHorizonCashTab(rolling, tabs.Cash) : tabs.Cash;
      if (rolling?.fyCount) horizonFyCount = rolling.fyCount;
      const cashEndCol0 = rolling ? Math.max(51, rolling.fyCount * 12) : 51;
      rawRows = cashTab
        ? buildFinancialSheetRowData(cashTab, "Cash", {
            startRow0: 0,
            endRow0: 79,
            startCol0: 0,
            endCol0: cashEndCol0,
          })
        : [];
      const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: bundle });
      b146Val = String(kiCtx?.portalFeatureFlags?.showCashflowChart || "yes").trim().toLowerCase();
      b10Val = String(kiCtx?.taxPaymentMethod || "").trim().toLowerCase();
    }
  }

  if (!usedRel) {
    const activeSheets = sheets || (await getSheetsClient());
    const resp = await withRetry(() =>
      activeSheets.spreadsheets.get({
        spreadsheetId: cleanSheetId,
        ranges: ["Cash!A1:AZ80", "KeyInfo!B146", "KeyInfo!B10"],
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
      }
    }
    if (!b146Val && !b10Val && keyInfoSheets[0]?.data?.length >= 2) {
      b146Val = String(keyInfoSheets[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      b10Val = String(keyInfoSheets[0]?.data?.[1]?.rowData?.[0]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
    }
    if (!b146Val && isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        const targetName = sbCtx?.clientName || clientName;
        if (sb && targetName) {
          const { data: tki } = await sb
            .from("tenant_key_info")
            .select("portal_feature_flags")
            .eq("client_name", targetName)
            .limit(1);
          const flag = tki?.[0]?.portal_feature_flags?.showCashflowChart;
          if (flag !== undefined && flag !== null && String(flag).trim() !== "") {
            b146Val = String(flag).trim().toLowerCase();
          }
        }
      } catch (_) { }
    }
  }

  const showChart = (b146Val || "yes") === "yes";
  const isTransfersMode = b10Val.includes("transfer");

  if (!rawRows.length) {
    return { _skipCache: true, _notFound: true };
  }

  const headerRow = rawRows[0]?.values || [];
  const monthCols = [];

  for (let c = 1; c < headerRow.length; c++) {
    const h = String(headerRow[c]?.formattedValue || "").trim();
    if (!h) continue;
    const parsedDate = parseMonthYear(h);
    monthCols.push({
      colIndex: c,
      monthStr: h,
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

  const extractRawVal = (cell) => {
    const eff = cell?.effectiveValue?.numberValue;
    if (typeof eff === "number" && Number.isFinite(eff)) return Math.round(eff * 100) / 100;
    const fmt = cell?.formattedValue;
    if (fmt === undefined || fmt === null || fmt === "") return 0;
    const cleaned = String(fmt).replace(/[£$€,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
    const n = Number(cleaned);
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
        return val !== undefined && val !== null ? String(val).trim() : "£0";
      });

      const rollingRawValues = rollingMonthCols.map((m) => extractRawVal(rowCells[m.colIndex]));

      const rollingNotes = rollingMonthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const note = cell?.note;
        return note !== undefined && note !== null ? String(note).trim() : "";
      });

      const allValues = monthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const val = cell?.formattedValue;
        return val !== undefined && val !== null ? String(val).trim() : "£0";
      });

      const allRawValues = monthCols.map((m) => extractRawVal(rowCells[m.colIndex]));

      const allNotes = monthCols.map((m) => {
        const cell = rowCells[m.colIndex];
        const note = cell?.note;
        return note !== undefined && note !== null ? String(note).trim() : "";
      });

      sectionRows.push({
        rowIndex: r + 1,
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
    allMonths: monthCols.map((m) => m.monthStr),
    excludingPipeline: excludingPipelineRows,
    includingPipeline: includingPipelineRows,
    showChart,
    isTransfersMode,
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

  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();
  const bypassCache = req.query.bypassCache === "true" || req.body?.bypassCache === true;
  const isAutoRefresh = req.query.autoRefresh === "true" || req.body?.autoRefresh === true;

  if (!rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientSheetId is required" });
  }

  const clientSheetId = unwrapSheetId(extractSheetIdFromUrl(rawClientSheetId) || rawClientSheetId);
  if (!clientSheetId || clientSheetId === "__INVALID_WS_TOKEN__") {
    return res.status(400).json({ success: false, error: "Invalid clientSheetId" });
  }

  // Universal Fail-Closed Authorization Guard: binds sheetId to tenant identity (Supabase-first, zero-Sheets in pure_relational)
  let sheets = null;
  let auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, clientName, sheets);
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    sheets = await getSheetsClient();
    auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, clientName, sheets);
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }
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
      isValidPayload: (p) => Boolean(p && p._horizonV === 2 && (Array.isArray(p.allMonths) || p._notFound)),
      fetchFreshFn: async () =>
        buildPortalCashPayload({
          sheets,
          clientSheetId,
          clientName: auth.clientName || clientName,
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
