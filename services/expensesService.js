/**
 * ============================================================================
 * EXPENSES SERVICE
 * ============================================================================
 * Manages expense data from Client Sheet "Outgoings" tab (rows 126:225):
 * - Financial Years (FY1, FY2, FY3) with 12 months each
 * - Expense Categories (Col A)
 * - VAT? Chooser (Col B: "Yes" / "No")
 * - Delivery % (Col E: "100%" delivery vs "0%" non-delivery)
 * - Monthly expense figures (Cols G:R for FY1, V:AG for FY2, AK:AV for FY3)
 * - Totals for delivery (Row 227) and non-delivery (Row 228)
 * - Add new expense to first empty row in rows 126:225
 * - Move category between delivery and non-delivery (updates Col E)
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSheetsClient, withRetry, getSheetGid, getSheetTitles, colLetterToNum, extractSheetIdFromUrl } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered, stripSheetTextEscape, unwrapSheetId } from "./userPermissions.js";
import { evaluateSafeArithmetic } from "../utils/helpersJobsAndAlerts.js";
import {
  extractOutgoingFyVisibility,
  ISO_FY_YM_RE,
  isCommissionPhasingOutgoingRow,
  isEmployeeCommissionOutgoingRow,
  isSystemManagedCommissionExpenseLabel,
  isSystemManagedCommissionOutgoingRow,
} from "../utils/outgoingFyVisibilityHelpers.js";
import { getBudgetFyMetaCols, isBudgetPerFyEnabled } from "../utils/budgetCalcHelper.js";
import { resolveCalendarFyLabel } from "../utils/fyLabelHelper.js";
import { extractOutgoingCashSchedule } from "../utils/outgoingsCashScheduleHelpers.js";
import { setOutgoingItemsFyVisibilityDirect } from "./outgoingFyVisibilityService.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getClients } from "./workspaces.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  getClientRelationalInputsLookup,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
  buildRelationalSheetRowData,
  resolveAuthoritativeInputAnchor,
} from "./relationalInputsService.js";
import {
  loadClientYmLookups_,
  createOutgoingExpenseCategoryDirect,
  saveExpenseMetadataDirect,
  toggleExpenseDeliveryDirect,
  saveExpenseAmountDirect,
  saveExpenseBatchDirect,
} from "./relationalWorkspaceService.js";

export function colIdxToLetter(colIdx) {
  let temp = colIdx + 1;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseMonthYearHeader(label) {
  if (!label || typeof label !== "string") return null;
  const match = label.trim().match(/^([A-Za-z]{3})\s*'?(\d{2,4})$/i);
  if (!match) return null;
  const mStr = match[1].toLowerCase();
  const monthIdx = MONTH_NAMES.indexOf(mStr);
  if (monthIdx === -1) return null;
  let year = parseInt(match[2], 10);
  if (year < 100) year += 2000;
  return { monthIdx, year, label: `${match[1]} ${String(year).slice(-2)}` };
}

/**
 * Parse Budget tab month headers supporting both space and hyphen formats
 * (e.g. "Apr 26", "Apr-26", "Apr 2026") into month/year + ISO YYYY-MM.
 */
export function parseBudgetMonthHeader(label) {
  if (!label || typeof label !== "string") return null;
  const match = label.trim().match(/^([A-Za-z]{3})[\s\-]*'?(\d{2,4})$/i);
  if (!match) return null;
  const mStr = match[1].toLowerCase();
  const monthIdx = MONTH_NAMES.indexOf(mStr);
  if (monthIdx === -1) return null;
  let year = parseInt(match[2], 10);
  if (year < 100) year += 2000;
  const isoMonth = `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
  return {
    monthIdx,
    year,
    label: `${match[1]} ${String(year).slice(-2)}`,
    isoMonth,
  };
}

export function parseNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

/**
 * Fast helper returning the set of reconciled Outgoings column letters ("G", "H", ...)
 * for a client. Uses relational `bank_recon_periods` + Outgoings Row 0 headers directly
 * when `reconReadMode === "relational"` to avoid downloading/parsing all Outgoings items.
 */
export async function fetchOutgoingsReconciledColLetters(clientName, clientSheetId) {
  const reconciledColLetters = new Set();
  if (!clientSheetId) return reconciledColLetters;
  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  try {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);

    if (sbCtx?.clientId && sbCtx?.inputsMode === "relational" && sbCtx?.reconReadMode === "relational" && isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
      const s4 = await checkStage4SchemaStatus({ supabase: sb });
      const selCols = s4?.reconNormalizedReady
        ? "month_key, is_complete, raw_cr2, completion_value"
        : "month_key, is_complete, raw_cr2";
      const [reconRes, ymLookups] = await Promise.all([
        sb
          .from("bank_recon_periods")
          .select(selCols)
          .eq("client_id", sbCtx.clientId),
        loadClientYmLookups_(sbCtx, sb).catch(() => null),
      ]);
      if (!reconRes?.error && Array.isArray(reconRes?.data)) {
        const reconMap = Object.create(null);
        for (const r of reconRes.data) {
          const tab = String(r.month_key || "").trim();
          if (!/^\d{4}$/.test(tab)) continue;
          const rawCr2Val = r.raw_cr2 && typeof r.raw_cr2 === "object" ? r.raw_cr2.value : r.raw_cr2;
          const isRecon = Boolean(
            r.is_complete === true ||
            String(r.completion_value || "").trim().toUpperCase() === "TRUE" ||
            rawCr2Val === true ||
            String(rawCr2Val || "").trim().toUpperCase() === "TRUE"
          );
          reconMap[tab] = isRecon;
          const yy = parseInt(tab.slice(0, 2), 10);
          const mm = tab.slice(2, 4);
          reconMap[`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`] = isRecon;
        }
        const outColToYm = ymLookups?.Outgoings?.colToYm;
        if (outColToYm instanceof Map && outColToYm.size > 0) {
          for (const [colIdx, isoMonth] of outColToYm.entries()) {
            const tabName = `${isoMonth.slice(2, 4)}${isoMonth.slice(5, 7)}`;
            if (reconMap[tabName] || reconMap[isoMonth]) {
              reconciledColLetters.add(colIdxToLetter(colIdx).toUpperCase().trim());
            }
          }
          return reconciledColLetters;
        }
        if (sbCtx.phase9CalcMode === "pure_relational") {
          const { loadTenantKeyInfo, computeFyCalendar, MONTHLY_36_BAND_COLS } = await import("./tenantKeyInfoService.js");
          const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase: sb }).catch(() => null);
          const cal = computeFyCalendar(tki?.fy_start_date);
          if (cal?.months?.length > 0) {
            for (const m of cal.months) {
              const colIdx = MONTHLY_36_BAND_COLS[m.index];
              const tabName = `${String(m.year).slice(-2)}${String(m.month1).padStart(2, "0")}`;
              if (colIdx !== undefined && (reconMap[tabName] || reconMap[m.ym])) {
                reconciledColLetters.add(colIdxToLetter(colIdx).toUpperCase().trim());
              }
            }
            return reconciledColLetters;
          }
        }
      }
    }
  } catch (err) {
    console.warn("Fast relational Outgoings reconciled columns lookup fallback:", err?.message);
  }

  const currentExpenses = await fetchExpensesData(clientName, cleanClientId, false).catch(() => null);
  (currentExpenses?.fyConfigs || []).forEach((fy) => {
    (fy.monthCols || []).forEach((m) => {
      if (m.isReconciled && m.colLetter) {
        reconciledColLetters.add(String(m.colLetter).toUpperCase().trim());
      }
    });
  });
  return reconciledColLetters;
}

/**
 * Fetch and parse expenses data from Client Sheet Outgoings tab
 */
export async function fetchExpensesData(clientName, clientSheetId, bypassCache = false, options = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");

  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKey = `pma_expenses_${cleanClientId}`;
  const forceMode =
    options?._forceInputsReadMode === "grid" || options?._forceInputsReadMode === "relational"
      ? options._forceInputsReadMode
      : null;

  const fetchFreshFn = async () => {
    let sheets = null;
    const ensureSheets = async () => {
      if (!sheets) sheets = await getSheetsClient();
      return sheets;
    };
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);

    // Resolve client reconSheetId to inspect CR2 reconciliation status per month in parallel with Outgoings read
    const useRelRecon = Boolean(
      sbCtx?.clientId && sbCtx?.reconReadMode === "relational" && isSupabaseConfigured()
    );
    let reconSheetId = useRelRecon ? null : (sbCtx?.reconSheetId || null);
    if (!reconSheetId && !useRelRecon) {
      try {
        const clients = await getClients();
        const match = (clients || []).find(
          (c) =>
            (c.clientSheetId && (extractSheetIdFromUrl(c.clientSheetId) || c.clientSheetId) === cleanClientId) ||
            (c.clientName && c.clientName.toLowerCase().trim() === clientName.toLowerCase().trim())
        );
        if (match) {
          reconSheetId = match.reconSheetId || extractSheetIdFromUrl(match.reconSheetUrl) || null;
        }
      } catch (err) {
        console.warn("Could not resolve reconSheetId for client:", clientName, err?.message);
      }
    }

    const fetchReconMap = async () => {
      const map = {};
      if (useRelRecon && sbCtx?.clientId) {
        try {
          const sb = getSupabaseAdmin();
          const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
          const s4 = await checkStage4SchemaStatus({ supabase: sb });
          const selCols = s4?.reconNormalizedReady
            ? "month_key, is_complete, raw_cr2, completion_value"
            : "month_key, is_complete, raw_cr2";
          const { data: reconRows, error: reconErr } = await sb
            .from("bank_recon_periods")
            .select(selCols)
            .eq("client_id", sbCtx.clientId);
          if (!reconErr && Array.isArray(reconRows)) {
            for (const row of reconRows) {
              const tab = String(row.month_key || "").trim();
              if (!/^\d{4}$/.test(tab)) continue;
              const rawCr2Val = row.raw_cr2 && typeof row.raw_cr2 === "object" ? row.raw_cr2.value : row.raw_cr2;
              const isRecon = Boolean(
                row.is_complete === true ||
                String(row.completion_value || "").trim().toUpperCase() === "TRUE" ||
                rawCr2Val === true ||
                String(rawCr2Val || "").trim().toUpperCase() === "TRUE"
              );
              map[tab] = isRecon;
              const yy = parseInt(tab.slice(0, 2), 10);
              const mm = tab.slice(2, 4);
              const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
              map[`${fullYear}-${mm}`] = isRecon;
            }
            return map;
          }
        } catch (e) {
          console.warn("Failed to fetch relational CR2 reconciliation status:", e?.message);
        }
      }
      if (!reconSheetId) return map;
      try {
        const activeSheets = await ensureSheets();
        const reconTitleSet = await getSheetTitles(activeSheets, reconSheetId);
        const reconTabs = [...(reconTitleSet || [])].filter((t) => /^\d{4}$/.test(t));
        if (reconTabs.length > 0) {
          const batchRanges = reconTabs.map((t) => `'${t}'!CR2`);
          const batchResp = await withRetry(() =>
            activeSheets.spreadsheets.values.batchGet({
              spreadsheetId: reconSheetId,
              ranges: batchRanges,
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const vRanges = batchResp.data.valueRanges || [];
          reconTabs.forEach((tab, idx) => {
            const val = vRanges[idx]?.values?.[0]?.[0];
            const isRecon = Boolean(val === true || String(val || "").trim().toUpperCase() === "TRUE");
            map[tab] = isRecon;
            const yy = parseInt(tab.slice(0, 2), 10);
            const mm = tab.slice(2, 4);
            const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
            map[`${fullYear}-${mm}`] = isRecon;
          });
        }
      } catch (e) {
        console.warn("Failed to fetch CR2 reconciliation status from Recon Sheet:", e?.message);
      }
      return map;
    };

    let row1 = [];
    let row300 = [];
    let rowData = [];
    let reconStatusMap = {};
    let relLookup = null;
    let relBundleOutgoingItems = [];
    let relBundleOutgoingTxns = null;
    let relTenantKeyInfo = null;
    let usedRelReads = false;

    if (useRelReads && sbCtx?.clientId) {
      const [relBundle, reconMap] = await Promise.all([
        preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true }),
        fetchReconMap(),
      ]);
      reconStatusMap = reconMap;
      if (relBundle?.vatPeriodActuals) {
        for (const vr of relBundle.vatPeriodActuals) {
          const ym = String(vr?.period_ym || "").trim();
          if (!ym || !vr.is_reconciled) continue;
          reconStatusMap[ym] = true;
          const mYm = /^(\d{4})-(\d{2})$/.exec(ym);
          if (mYm) reconStatusMap[`${mYm[1].slice(2)}${mYm[2]}`] = true;
        }
      }
      if (relBundle?.rollups?._outgoingsRollups) {
        usedRelReads = true;
        relTenantKeyInfo = /** @type {any} */ (relBundle)?.tenantKeyInfo || null;
        const outState = reconstructRelationalTabFromBundle(relBundle, "Outgoings");
        row1 = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 0, endRow0: 1, startCol0: 0, endCol0: 51, formatted: true })?.[0] || [];
        row300 = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 299, endRow0: 299, startCol0: 0, endCol0: 51, formatted: true })?.[0] || [];
        rowData = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 125, endRow0: 227, startCol0: 0, endCol0: 51, notesOnly: false });
        relLookup = relBundle.relLookup;
        relBundleOutgoingItems = Array.isArray(relBundle.outgoingItems) ? relBundle.outgoingItems : [];
        if (Array.isArray(relBundle.outgoingPeriodTransactions) && relBundle.outgoingPeriodTransactions.length > 0) {
          relBundleOutgoingTxns = relBundle.outgoingPeriodTransactions;
        }
      }
    }

    if (!usedRelReads) {
      const activeSheets = await ensureSheets();
      const [headerResp, gridResp, reconMap, fetchedLookup] = await Promise.all([
        withRetry(async () => {
          try {
            return await activeSheets.spreadsheets.values.batchGet({
              spreadsheetId: cleanClientId,
              ranges: ["Outgoings!A1:AZ2", "Outgoings!A300:AZ300"],
              valueRenderOption: "FORMATTED_VALUE",
            });
          } catch (batchErr) {
            if (/exceeds grid limits/i.test(String(batchErr?.message || ""))) {
              const single = await activeSheets.spreadsheets.values.get({
                spreadsheetId: cleanClientId,
                range: "Outgoings!A1:AZ2",
                valueRenderOption: "FORMATTED_VALUE",
              });
              return { data: { valueRanges: [{ values: single.data?.values || [] }, { values: [] }] } };
            }
            throw batchErr;
          }
        }),
        withRetry(async () => {
          return await activeSheets.spreadsheets.get({
            spreadsheetId: cleanClientId,
            ranges: ["Outgoings!A126:AZ228"],
            includeGridData: true,
            fields: "sheets.data.rowData.values(formattedValue,note)",
          });
        }),
        fetchReconMap(),
        sbCtx?.inputsMode === "relational"
          ? getClientRelationalInputsLookup(sbCtx, { includeEmployees: false, includeOutgoing: true }).catch(() => null)
          : Promise.resolve(null),
      ]);
      row1 = headerResp.data?.valueRanges?.[0]?.values?.[0] || [];
      row300 = headerResp.data?.valueRanges?.[1]?.values?.[0] || [];
      rowData = gridResp.data.sheets?.[0]?.data?.[0]?.rowData || [];
      reconStatusMap = reconMap;
      relLookup = fetchedLookup;
    }

    // Define the 3 Financial Year configurations
    const fyConfigs = [
      {
        index: 0,
        id: "fy1",
        startCol: 6,  // Col G
        count: 12,    // G to R
        totalCol: 19, // Col T
        totalColLetter: "T",
        label: String(row1[19] || "").trim() || "FY1",
      },
      {
        index: 1,
        id: "fy2",
        startCol: 21, // Col V
        count: 12,    // V to AG
        totalCol: 34, // Col AI
        totalColLetter: "AI",
        label: String(row1[34] || "").trim() || "FY2",
      },
      {
        index: 2,
        id: "fy3",
        startCol: 36, // Col AK
        count: 12,    // AK to AV
        totalCol: 49, // Col AX
        totalColLetter: "AX",
        label: String(row1[49] || "").trim() || "FY3",
      },
    ];

    // Resolve month columns for each FY
    const now = new Date();
    let defaultFyIndex = 0;

    fyConfigs.forEach((fy, fIdx) => {
      const monthCols = [];
      for (let j = 0; j < fy.count; j++) {
        const colIdx = fy.startCol + j;
        const rawHdr = String(row1[colIdx] || "").trim();
        const colLetter = colIdxToLetter(colIdx);
        const parsed = parseMonthYearHeader(rawHdr);

        let isReconciled = false;
        let tabName = null;
        let isoMonth = null;
        if (parsed) {
          tabName = `${String(parsed.year).slice(-2)}${String(parsed.monthIdx + 1).padStart(2, "0")}`;
          isoMonth = `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}`;
          isReconciled = Boolean(reconStatusMap[tabName] || reconStatusMap[isoMonth]);
        }

        monthCols.push({
          colIdx,
          colLetter,
          label: rawHdr || `M${j + 1}`,
          isReconciled,
          tabName,
          isoMonth,
        });

        // Check if current date falls in this FY
        if (parsed) {
          const mDate = new Date(parsed.year, parsed.monthIdx, 1);
          const mEnd = new Date(parsed.year, parsed.monthIdx + 1, 0, 23, 59, 59);
          if (now >= mDate && now <= mEnd) {
            defaultFyIndex = fIdx;
          }
        }
      }
      fy.monthCols = monthCols;
      fy.fyStartYm = monthCols[0]?.isoMonth || "";
      fy.label = resolveCalendarFyLabel({
        rawHeader: fy.label,
        months: monthCols,
        fyStartYm: fy.fyStartYm,
        fallback: fy.label,
      });
    });

    // Parse Expense Rows (Rows 126 to 226, i.e. indices 0 to 100 in rowData; 225 & 226 are non-editable system rows)
    const expenses = [];
    let firstEmptyRow = null;

    for (let i = 0; i < 101; i++) {
      const sheetRow = 126 + i;
      const rValues = rowData[i]?.values || [];
      const category = String(rValues[0]?.formattedValue || "").trim();
      const vat = String(rValues[1]?.formattedValue || "").trim() || "No";
      const deliveryPct = String(rValues[4]?.formattedValue || "").trim() || "0%";
      const isHidden = category.toLowerCase() === "hide";
      const isSystemRow =
        sheetRow === 225 ||
        sheetRow === 226 ||
        /^recharged expenses\s*\((forecast|recovery)\)$/i.test(category) ||
        category.toLowerCase() === "recharged expenses recovery" ||
        isSystemManagedCommissionExpenseLabel(category);
      const isPopulated = category !== "" && !isHidden;

      if (category === "" && !isSystemRow && sheetRow <= 224 && firstEmptyRow === null) {
        firstEmptyRow = sheetRow;
      }

      // Determine delivery vs non-delivery based on column E %
      const numDelPct = parseNum(deliveryPct);
      const isDelivery = numDelPct > 0 || deliveryPct.toLowerCase() === "100%";

      // Monthly data across all 3 FYs
      const fyData = {};
      fyConfigs.forEach((fy) => {
        const months = fy.monthCols.map((m) => {
          const cell = rValues[m.colIdx];
          return {
            colLetter: m.colLetter,
            monthLabel: m.label,
            isoMonth: m.isoMonth || null,
            isReconciled: Boolean(m.isReconciled),
            value: cell?.formattedValue || "£0",
            note: cell?.note || "",
          };
        });
        const total = rValues[fy.totalCol]?.formattedValue || "£0";
        fyData[fy.id] = { months, total };
      });

      const relOut = relLookup?.outgoingsByRow?.get(sheetRow) || null;
      const hasAnyFyValOrNote = fyConfigs.some((fy) => {
        const fd = fyData[fy.id];
        if (!fd) return false;
        return fd.months.some((m) => (m.note && m.note !== "") || Math.abs(parseNum(m.value)) >= 0.005);
      });
      if (!isPopulated && !isHidden && !isSystemRow && !relOut && !hasAnyFyValOrNote) {
        continue;
      }
      const isCommPhasing = isCommissionPhasingOutgoingRow(relOut || { name: category });
      const isEmpComm = isEmployeeCommissionOutgoingRow(relOut || { name: category });
      expenses.push({
        sheetRow,
        outgoingItemUuid: relOut?.id || null,
        index: i,
        category,
        vat: vat.toLowerCase() === "yes" ? "Yes" : "No",
        deliveryPct: deliveryPct || "0%",
        isDelivery,
        isPopulated,
        isSystemRow,
        isCommissionPhasingRow: isCommPhasing,
        isEmployeeCommissionRow: isEmpComm,
        commissionExclusiveRow: Boolean(relOut?.raw_scalars?._commissionExclusiveRow),
        hasCommissionProjected: Boolean(
          relOut?.raw_scalars?._commissionProjectedByYm &&
          Object.keys(relOut.raw_scalars._commissionProjectedByYm).length > 0
        ),
        ...(isCommPhasing && relOut?.raw_scalars?._commissionPhasingByTarget
          ? { commissionPhasingByTarget: relOut.raw_scalars._commissionPhasingByTarget }
          : {}),
        fyVisibility: extractOutgoingFyVisibility(relOut),
        ...extractOutgoingCashSchedule(relOut),
        fyData,
      });
    }

    const overflowExpItems = usedRelReads
      ? relBundleOutgoingItems
          .filter((it) => it && it.section === "expense" && (it.sheet_row_num === null || it.sheet_row_num === undefined))
          .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))
      : [];
    const overflowCcy = String(relTenantKeyInfo?.currency_symbol || "£").trim() || "£";
    const overflowSep = String(relTenantKeyInfo?.thousands_separator || ",").trim() || ",";
    const fmtOverflowMoney_ = (val) => {
      const rounded = Math.round(Number(val) || 0);
      const absFormatted = Math.abs(rounded).toLocaleString("en-GB").replace(/,/g, overflowSep);
      return rounded < 0 ? `-${overflowCcy}${absFormatted}` : `${overflowCcy}${absFormatted}`;
    };
    const parseOverflowAmt_ = (v) => {
      if (typeof v === "number") return Number.isFinite(v) ? v : 0;
      const s = String(v ?? "").trim();
      if (s.startsWith("=")) {
        const cleaned = s.slice(1).replace(/\s+/g, "");
        if (/^[0-9+\-*/().]+$/.test(cleaned)) {
          try {
            const ev = evaluateSafeArithmetic(s);
            if (typeof ev === "number" && Number.isFinite(ev)) return ev;
          } catch {}
        }
      }
      return parseNum(v);
    };
    for (const oe of overflowExpItems) {
      const category = String(oe.name || "").trim();
      const isHidden = category.toLowerCase() === "hide";
      const vat = String(oe.vat_applicable || "No").trim();
      const delNum = Number(oe.delivery_pct);
      const deliveryPct = Number.isFinite(delNum) ? `${Math.round(delNum * 100)}%` : "0%";
      const isDelivery = (Number.isFinite(delNum) && delNum > 0) || deliveryPct === "100%";
      const ymAmts = oe.monthly_ym_amounts && typeof oe.monthly_ym_amounts === "object" ? oe.monthly_ym_amounts : {};
      const fyData = {};
      fyConfigs.forEach((fy) => {
        let fySum = 0;
        const months = fy.monthCols.map((m) => {
          const rawV = m.isoMonth && ymAmts[m.isoMonth] !== undefined ? ymAmts[m.isoMonth] : 0;
          const nVal = parseOverflowAmt_(rawV);
          fySum += nVal;
          const fmt = fmtOverflowMoney_(nVal);
          const fNote = (m.isoMonth && oe.field_notes?.[`ym:${m.isoMonth}`]) || "";
          return {
            colLetter: m.colLetter,
            monthLabel: m.label,
            isoMonth: m.isoMonth || null,
            isReconciled: Boolean(m.isReconciled),
            value: fmt,
            note: String(fNote || ""),
          };
        });
        fyData[fy.id] = { months, total: fmtOverflowMoney_(fySum) };
      });
      const isCommPhasingOe = isCommissionPhasingOutgoingRow(oe);
      const isEmpCommOe = isEmployeeCommissionOutgoingRow(oe);
      expenses.push({
        sheetRow: null,
        outgoingItemUuid: oe.id || null,
        index: expenses.length,
        category,
        vat: vat.toLowerCase() === "yes" ? "Yes" : "No",
        deliveryPct,
        isDelivery,
        isPopulated: category !== "" && !isHidden,
        isSystemRow: Boolean(oe.is_system_row) || isSystemManagedCommissionOutgoingRow(oe),
        isCommissionPhasingRow: isCommPhasingOe,
        isEmployeeCommissionRow: isEmpCommOe,
        commissionExclusiveRow: Boolean(oe?.raw_scalars?._commissionExclusiveRow),
        hasCommissionProjected: Boolean(
          oe?.raw_scalars?._commissionProjectedByYm &&
          Object.keys(oe.raw_scalars._commissionProjectedByYm).length > 0
        ),
        ...(isCommPhasingOe && oe?.raw_scalars?._commissionPhasingByTarget
          ? { commissionPhasingByTarget: oe.raw_scalars._commissionPhasingByTarget }
          : {}),
        fyVisibility: extractOutgoingFyVisibility(oe),
        ...extractOutgoingCashSchedule(oe),
        fyData,
      });
    }

    // Parse Totals Rows (Row 227 and Row 228)
    // Row 227 is at index (227 - 126) = 101
    // Row 228 is at index (228 - 126) = 102
    const row227Values = rowData[101]?.values || [];
    const row228Values = rowData[102]?.values || [];

    const totals = {};
    fyConfigs.forEach((fy) => {
      const deliveryMonths = fy.monthCols.map((m) => row227Values[m.colIdx]?.formattedValue || "£0");
      const deliveryTotal = row227Values[fy.totalCol]?.formattedValue || "£0";

      const nonDeliveryMonths = fy.monthCols.map((m) => row228Values[m.colIdx]?.formattedValue || "£0");
      const nonDeliveryTotal = row228Values[fy.totalCol]?.formattedValue || "£0";

      totals[fy.id] = {
        delivery: {
          label: String(row227Values[0]?.formattedValue || "Total other expenses - delivery").trim(),
          months: deliveryMonths,
          total: deliveryTotal,
        },
        nonDelivery: {
          label: String(row228Values[0]?.formattedValue || "Total other expenses - non-del").trim(),
          months: nonDeliveryMonths,
          total: nonDeliveryTotal,
        },
      };
    });

    const parseJsonCell = (cellVal) => {
      if (!cellVal) return [];
      try {
        const parsed = typeof cellVal === "string" ? JSON.parse(cellVal) : cellVal;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const txnsByYm = new Map();
    for (const t of relBundleOutgoingTxns || []) {
      const ym = String(t?.period_ym || "").trim();
      if (!ym) continue;
      if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
      txnsByYm.get(ym).push(t);
    }

    const transactionsByMonth = {};
    fyConfigs.forEach((fy, idx) => {
      const yearNum = idx + 1;
      transactionsByMonth[yearNum] = Array.from({ length: fy.count }, (_, j) => {
        const mc = fy.monthCols?.[j];
        const ym = mc?.isoMonth || "";
        if (ym && txnsByYm.has(ym)) {
          return [...txnsByYm.get(ym)]
            .sort((a, b) => (Number(a?.txn_index) || 0) - (Number(b?.txn_index) || 0))
            .map((t) => ({
              d: String(t.txn_date || ""),
              c: String(t.category || ""),
              s: String(t.supplier_desc || ""),
              r: String(t.reference || ""),
              n: Number(t.net_amount) || 0,
              v: Number(t.vat_amount) || 0,
              g: Number(t.gross_amount) || 0,
              p: String(t.paid_date || ""),
              u: Boolean(t.is_unreconciled),
            }));
        }
        return parseJsonCell(row300[fy.startCol + j]);
      });
    });

    const row226Exp = expenses.find(
      (e) => e.sheetRow === 226 || /^recharged expenses recovery$/i.test(String(e.category || "").trim())
    );
    const useGpMethod = relTenantKeyInfo
      ? String(relTenantKeyInfo.use_gross_profit_method ?? "").trim().toLowerCase() !== "no"
      : true;
    const rawTkiRechDel = relTenantKeyInfo?.recharged_expenses_delivery_pct;
    const rechargedDeliveryPct =
      rawTkiRechDel !== null && rawTkiRechDel !== undefined && String(rawTkiRechDel).trim() !== ""
        ? Number(rawTkiRechDel) === 0
          ? 0
          : 100
        : row226Exp
          ? row226Exp.isDelivery
            ? 100
            : 0
          : 100;

    const result = {
      success: true,
      clientName,
      clientSheetId,
      reconSheetId: reconSheetId || null,
      reconStatusMap,
      defaultFyIndex,
      fyConfigs,
      expenses,
      totals,
      transactionsByMonth,
      firstAvailableRow: firstEmptyRow || null,
      useGpMethod,
      rechargedDeliveryPct,
      inputsReadMode: usedRelReads ? "relational" : "grid",
      lastUpdated: new Date().toISOString(),
    };

    return result;
  };

  if (forceMode) {
    return await fetchFreshFn();
  }

  const cachedResult = await resolvePortalCache({
    cacheKey,
    bypassCache: Boolean(bypassCache),
    minBypassAgeMs: options?.minBypassAgeMs || 0,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (p) =>
      Boolean(p && p.success && Array.isArray(p.expenses) && p.transactionsByMonth && typeof p.transactionsByMonth === "object"),
    fetchFreshFn,
  });

  return cachedResult.data;
}

/**
 * Fetch and parse Other Expenses rows (Budget!149:251) from the Client's Budget tab
 * (read-only reference source for copying Budget figures into Expenses).
 * Strictly reads only row 1 headers and expense rows 149..251 (never salaries/dividends).
 */
export async function fetchBudgetExpensesData(clientName, clientSheetId, bypassCache = false, options = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");

  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKey = `pma_expenses_budget_${cleanClientId}`;
  const forceMode =
    options?._forceInputsReadMode === "grid" || options?._forceInputsReadMode === "relational"
      ? options._forceInputsReadMode
      : null;

  const fetchFreshFn = async () => {
    let sheets = null;
    const ensureSheets = async () => {
      if (!sheets) sheets = await getSheetsClient();
      return sheets;
    };
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);

    let row1 = [];
    let expRows = [];
    let usedRelReads = false;
    let relBundleRef = null;
    let perFyEnabled = false;

    if (useRelReads && sbCtx?.clientId) {
      const relBundle = await preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true }).catch(() => null);
      if (relBundle?.rollups?._budgetRollups) {
        usedRelReads = true;
        relBundleRef = relBundle;
        perFyEnabled = isBudgetPerFyEnabled(relBundle.budgetItems || [], relBundle.rollups._budgetRollups);
        const budState = reconstructRelationalTabFromBundle(relBundle, "Budget");
        row1 = sliceRelationalTabValues(budState, "Budget", {
          startRow0: 0,
          endRow0: 0,
          startCol0: 0,
          endCol0: 49,
          formatted: true,
        })?.[0] || [];
        expRows = sliceRelationalTabValues(budState, "Budget", {
          startRow0: 148,
          endRow0: 250,
          startCol0: 0,
          endCol0: 76,
          formatted: true,
        }) || [];
      }
    }

    if (!usedRelReads) {
      const activeSheets = await ensureSheets();
      const titles = await getSheetTitles(activeSheets, cleanClientId);
      if (!titles.has("Budget")) {
        return {
          success: true,
          hasBudget: false,
          fyConfigs: [],
          expenses: [],
          unnamedExpenses: [],
          inputsReadMode: "grid",
          lastUpdated: new Date().toISOString(),
        };
      }
      const batchResp = await withRetry(() =>
        activeSheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanClientId,
          ranges: ["Budget!A1:AX1", "Budget!A149:AX251"],
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const vRanges = batchResp.data?.valueRanges || [];
      row1 = vRanges[0]?.values?.[0] || [];
      expRows = vRanges[1]?.values || [];
    }

    const fyConfigs = [
      {
        index: 0,
        id: "fy1",
        startCol: 6,
        count: 12,
        totalCol: 19,
        label: String(row1[19] || "").trim() || "FY1",
      },
      {
        index: 1,
        id: "fy2",
        startCol: 21,
        count: 12,
        totalCol: 34,
        label: String(row1[34] || "").trim() || "FY2",
      },
      {
        index: 2,
        id: "fy3",
        startCol: 36,
        count: 12,
        totalCol: 49,
        label: String(row1[49] || "").trim() || "FY3",
      },
    ];

    fyConfigs.forEach((fy) => {
      const monthCols = [];
      for (let j = 0; j < fy.count; j++) {
        const colIdx = fy.startCol + j;
        const rawHdr = String(row1[colIdx] || "").trim();
        const parsed = parseBudgetMonthHeader(rawHdr);
        monthCols.push({
          colIdx,
          label: rawHdr || `M${j + 1}`,
          isoMonth: parsed?.isoMonth || null,
        });
      }
      fy.monthCols = monthCols;
      fy.fyStartYm = monthCols[0]?.isoMonth || "";
      fy.label = resolveCalendarFyLabel({
        rawHeader: fy.label,
        months: monthCols,
        fyStartYm: fy.fyStartYm,
        fallback: fy.label,
      });
    });

    const buildEmptyFyEntry_ = (fy) => ({
      months: fy.monthCols.map((m) => ({
        isoMonth: m.isoMonth || null,
        monthLabel: m.label,
        value: "£0",
        amount: 0,
      })),
      total: "£0",
    });

    const extractFyMonthsFromGridRow_ = (row, fy) => {
      let hasNonZero = false;
      const months = fy.monthCols.map((m) => {
        const rawVal = row[m.colIdx];
        const trimmed = String(rawVal ?? "").trim();
        const isDash = !trimmed || trimmed === "-" || trimmed === "£-" || trimmed === "$-" || trimmed === "€-" || trimmed === "—";
        const amount = isDash ? 0 : parseNum(trimmed);
        const value = isDash ? "£0" : trimmed;
        if (Math.abs(amount) > 0.005) hasNonZero = true;
        return {
          isoMonth: m.isoMonth || null,
          monthLabel: m.label,
          value,
          amount,
        };
      });
      const totalRaw = String(row[fy.totalCol] ?? "").trim();
      return {
        entry: {
          months,
          total: totalRaw || "£0",
        },
        hasNonZero,
      };
    };

    const isSkipBudgetCategory_ = (cat) => {
      if (!cat) return false;
      if (cat.toLowerCase() === "hide") return true;
      return Boolean(/^recharged expenses|^total\b|^other expenses\b/i.test(cat) || isSystemManagedCommissionExpenseLabel(cat));
    };

    const expenses = [];
    const unnamedExpenses = [];
    const rowLimit = Math.min(expRows.length, 103);

    if (!perFyEnabled) {
      for (let i = 0; i < rowLimit; i++) {
        const row = Array.isArray(expRows[i]) ? expRows[i] : [];
        const sheetRow = 149 + i;
        const category = String(row[0] ?? "").trim();
        if (isSkipBudgetCategory_(category)) continue;

        const deliveryPct = String(row[4] ?? "").trim() || "0%";
        const numDelPct = parseNum(deliveryPct);
        const isDelivery = numDelPct > 0 || deliveryPct.toLowerCase() === "100%";

        let hasNonZeroAnyMonth = false;
        const fyData = {};
        fyConfigs.forEach((fy) => {
          const { entry, hasNonZero } = extractFyMonthsFromGridRow_(row, fy);
          if (hasNonZero) hasNonZeroAnyMonth = true;
          fyData[fy.id] = entry;
        });

        if (!category) {
          if (hasNonZeroAnyMonth) {
            unnamedExpenses.push({
              sheetRow,
              deliveryPct,
              isDelivery,
              fyData,
            });
          }
          continue;
        }

        expenses.push({
          category,
          deliveryPct,
          isDelivery,
          fyData,
        });
      }
    } else {
      for (let i = 0; i < rowLimit; i++) {
        const row = Array.isArray(expRows[i]) ? expRows[i] : [];
        const sheetRow = 149 + i;
        const namedGroups = new Map();
        const unnamedGroups = new Map();

        fyConfigs.forEach((fy) => {
          const metaCols = getBudgetFyMetaCols(fy.index, true);
          const category = String(row[metaCols.nameCol] ?? "").trim();
          if (isSkipBudgetCategory_(category)) return;

          const deliveryPct = String(row[metaCols.delCol] ?? "").trim() || "0%";
          const numDelPct = parseNum(deliveryPct);
          const isDelivery = numDelPct > 0 || deliveryPct.toLowerCase() === "100%";
          const { entry, hasNonZero } = extractFyMonthsFromGridRow_(row, fy);

          if (!category) {
            if (!hasNonZero) return;
            const uKey = isDelivery ? "1" : "0";
            if (!unnamedGroups.has(uKey)) {
              const fyData = {};
              fyConfigs.forEach((f) => { fyData[f.id] = buildEmptyFyEntry_(f); });
              unnamedGroups.set(uKey, { sheetRow, deliveryPct, isDelivery, fyData });
            }
            unnamedGroups.get(uKey).fyData[fy.id] = entry;
            return;
          }

          const normCat = category.toLowerCase().replace(/\s+/g, " ");
          const gKey = `${normCat}__${isDelivery ? "1" : "0"}`;
          if (!namedGroups.has(gKey)) {
            const fyData = {};
            fyConfigs.forEach((f) => { fyData[f.id] = buildEmptyFyEntry_(f); });
            namedGroups.set(gKey, { category, deliveryPct, isDelivery, fyData });
          }
          namedGroups.get(gKey).fyData[fy.id] = entry;
        });

        for (const item of namedGroups.values()) expenses.push(item);
        for (const item of unnamedGroups.values()) unnamedExpenses.push(item);
      }
    }

    // Emit true overflow (>103) unpinned relational budget expense items that did not fit into 149..251
    if (usedRelReads && Array.isArray(relBundleRef?.budgetItems) && relBundleRef.budgetItems.length > 0) {
      const fyStartYms = fyConfigs.map((f) => String(f.fyStartYm || "").trim());
      const occupiedByFy = [new Set(), new Set(), new Set()];
      const occupiedShared = new Set();
      const placedIds = new Set();

      const isExpItem = (it) => {
        const sec = String(it?.section || "").trim().toLowerCase();
        return sec === "expense" || sec === "expenses";
      };
      const isExpRowNum = (rn) => Number.isInteger(rn) && rn >= 149 && rn <= 251;

      for (const it of relBundleRef.budgetItems) {
        if (!it || !isExpItem(it)) continue;
        const rn = it.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
        if (!isExpRowNum(rn)) continue;
        if (perFyEnabled) {
          const fIdx = fyStartYms.indexOf(String(it.fy_start_ym || "").trim());
          if (fIdx >= 0 && fIdx <= 2) {
            occupiedByFy[fIdx].add(rn);
            placedIds.add(it);
          }
        } else {
          occupiedShared.add(rn);
          placedIds.add(it);
        }
      }

      const claimSlot = (targetSet) => {
        for (let r = 149; r <= 251; r++) {
          if (!targetSet.has(r)) {
            targetSet.add(r);
            return r;
          }
        }
        return null;
      };

      for (const it of relBundleRef.budgetItems) {
        if (!it || !isExpItem(it) || placedIds.has(it)) continue;
        const rn = it.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
        if (it.sheet_row_num != null && isExpRowNum(rn)) continue;

        const fIdx = perFyEnabled ? fyStartYms.indexOf(String(it.fy_start_ym || "").trim()) : -1;
        if (perFyEnabled) {
          if (fIdx < 0 || fIdx > 2) continue;
          const assigned = claimSlot(occupiedByFy[fIdx]);
          if (assigned !== null) continue; // Already projected into expRows
        } else {
          const assigned = claimSlot(occupiedShared);
          if (assigned !== null) continue; // Already projected into expRows
        }

        const rawName = String(it.name ?? it.raw_scalars?.["0"] ?? "").trim();
        if (!rawName || isSkipBudgetCategory_(rawName)) continue;

        const rawDel = it.delivery_pct ?? it.raw_scalars?.["4"];
        let deliveryPct = "0%";
        if (typeof rawDel === "number" && Number.isFinite(rawDel)) {
          const pct = rawDel > 1 ? rawDel : rawDel * 100;
          deliveryPct = `${Math.round(pct)}%`;
        } else if (rawDel !== undefined && rawDel !== null && String(rawDel).trim() !== "") {
          const trimmedDel = String(rawDel).trim();
          if (trimmedDel.endsWith("%")) {
            deliveryPct = trimmedDel;
          } else {
            const parsedDel = parseNum(trimmedDel);
            deliveryPct = `${Math.round(parsedDel > 0 && parsedDel <= 1 ? parsedDel * 100 : parsedDel)}%`;
          }
        }
        const numDelPct = parseNum(deliveryPct);
        const isDelivery = numDelPct > 0 || deliveryPct.toLowerCase() === "100%";

        const ymMap = it.monthly_ym_values && typeof it.monthly_ym_values === "object" ? it.monthly_ym_values : {};
        const colMap = it.monthly_values && typeof it.monthly_values === "object" ? it.monthly_values : {};

        const fyData = {};
        const targetFys = perFyEnabled ? [fyConfigs[fIdx]] : fyConfigs;
        fyConfigs.forEach((f) => { fyData[f.id] = buildEmptyFyEntry_(f); });

        for (const fy of targetFys) {
          if (!fy) continue;
          let sum = 0;
          const months = fy.monthCols.map((m) => {
            const hasYm = m.isoMonth && Object.prototype.hasOwnProperty.call(ymMap, m.isoMonth);
            const rawVal = hasYm
              ? ymMap[m.isoMonth]
              : (Object.prototype.hasOwnProperty.call(colMap, String(m.colIdx)) ? colMap[String(m.colIdx)] : 0);
            let amount;
            if (typeof rawVal === "string" && rawVal.trim().startsWith("=")) {
              try {
                const ev = evaluateSafeArithmetic(rawVal.trim());
                amount = typeof ev === "number" && Number.isFinite(ev) ? ev : parseNum(rawVal);
              } catch {
                amount = parseNum(rawVal);
              }
            } else {
              amount = parseNum(rawVal);
            }
            sum += amount;
            const rounded = Math.round(amount);
            const budTki = relBundleRef?.tenantKeyInfo || null;
            const budCcy = String(budTki?.currency_symbol || "£").trim() || "£";
            const budSep = String(budTki?.thousands_separator || ",").trim() || ",";
            const absRounded = Math.abs(rounded).toLocaleString("en-GB").replace(/,/g, budSep);
            const value = rounded < 0 ? `-${budCcy}${absRounded}` : `${budCcy}${absRounded}`;
            return {
              isoMonth: m.isoMonth || null,
              monthLabel: m.label,
              value,
              amount,
            };
          });
          const roundedSum = Math.round(sum);
          const budTkiT = relBundleRef?.tenantKeyInfo || null;
          const budCcyT = String(budTkiT?.currency_symbol || "£").trim() || "£";
          const budSepT = String(budTkiT?.thousands_separator || ",").trim() || ",";
          const absSum = Math.abs(roundedSum).toLocaleString("en-GB").replace(/,/g, budSepT);
          const total = roundedSum < 0 ? `-${budCcyT}${absSum}` : `${budCcyT}${absSum}`;
          fyData[fy.id] = { months, total };
        }

        expenses.push({
          category: rawName,
          deliveryPct,
          isDelivery,
          fyData,
        });
      }
    }

    return {
      success: true,
      hasBudget: expenses.length > 0 || fyConfigs.some((fy) => fy.monthCols.some((m) => m.isoMonth)),
      fyConfigs,
      expenses,
      unnamedExpenses,
      inputsReadMode: usedRelReads ? "relational" : "grid",
      lastUpdated: new Date().toISOString(),
    };
  };

  if (forceMode) {
    return await fetchFreshFn();
  }

  const cachedResult = await resolvePortalCache({
    cacheKey,
    bypassCache: Boolean(bypassCache),
    minBypassAgeMs: options?.minBypassAgeMs || 0,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (p) => Boolean(p && p.success && Array.isArray(p.expenses) && Array.isArray(p.unnamedExpenses)),
    fetchFreshFn,
  });

  return cachedResult.data;
}

/**
 * Save an expense row's metadata (Category, VAT, Delivery %)
 */
export async function saveExpenseMetadata({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  category,
  vat,
  deliveryPct,
  cashScheduleMode = undefined,
  cashScheduleConfig = undefined,
  effectiveVatRate = undefined,
  userEmail,
  _skipFormulaRecompute = false,
  _suppressActivityLog = false,
  _skipCacheInvalidate = false,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");

  const directRes = /** @type {Record<string, any>} */ (await saveExpenseMetadataDirect({
    clientName,
    clientSheetId,
    sheetRow,
    outgoingItemUuid,
    category,
    vat,
    deliveryPct,
    cashScheduleMode,
    cashScheduleConfig,
    effectiveVatRate,
    _skipProjection: Boolean(_skipFormulaRecompute),
  }));
  if (directRes?.handled) {
    if (!_skipCacheInvalidate) {
      await invalidateExpensesCaches(clientSheetId);
    }
    if (!_suppressActivityLog) {
      waitUntil(
        logPmaActivity({
          userEmail: userEmail || "system",
          action: "UPDATE_EXPENSE_ROW",
          clientName,
          details: `Updated expense entry "${directRes.cleanCategory}" (VAT: ${directRes.cleanVat}, Del: ${directRes.cleanDelPct})`,
        }).catch(() => { })
      );
    }
    return {
      success: true,
      sheetRow: directRes.sheetRow,
      ...(directRes.outgoingItemUuid ? { outgoingItemUuid: directRes.outgoingItemUuid } : {}),
      ...(directRes.cashScheduleMode !== undefined
        ? {
            cashScheduleMode: directRes.cashScheduleMode,
            cashScheduleConfig: directRes.cashScheduleConfig,
            effectiveVatRate: directRes.effectiveVatRate,
          }
        : {}),
    };
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const isValidUnpinnedExpense =
    Boolean(anchor?.entityUuid) &&
    anchor?.rowNum === null &&
    !isSystemManagedCommissionExpenseLabel(anchor?.record?.name) &&
    (!anchor?.record?.section || anchor.record.section === "expense");
  const rowNum =
    anchor?.rowNum != null
      ? parseInt(String(anchor.rowNum), 10)
      : isValidUnpinnedExpense
        ? null
        : parseInt(String(sheetRow), 10);
  if (isSystemManagedCommissionExpenseLabel(anchor?.record?.name) || isSystemManagedCommissionExpenseLabel(category) || (!isValidUnpinnedExpense && (isNaN(rowNum) || rowNum < 126 || rowNum > 224))) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const cleanCategory = sanitizeFormulaInput(category || "");
  const cleanVat = vat === "Yes" || vat === true ? "Yes" : "No";
  const pctNum = parseFloat(String(deliveryPct ?? "").replace(/%/g, "").trim());
  const cleanDelPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";

  const sheets = await getSheetsClient();

  // Outgoings Col A: Category, Col B: VAT?, Col E: Del %
  await withRetry(async () => {
    return await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: [
          {
            range: `Outgoings!A${rowNum}:B${rowNum}`,
            values: [[formatTextForSheetUserEntered(category || ""), cleanVat]],
          },
          {
            range: `Outgoings!E${rowNum}`,
            values: [[cleanDelPct]],
          },
        ],
      },
      _skipFormulaRecompute,
      _deferBackgroundRecompute: !_skipFormulaRecompute,
    });
  });

  if (!_skipCacheInvalidate) {
    await invalidateExpensesCaches(clientSheetId);
  }

  if (!_suppressActivityLog) {
    waitUntil(
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_EXPENSE_ROW",
        clientName,
        details: `Updated expense entry "${cleanCategory}" (VAT: ${cleanVat}, Del: ${cleanDelPct})`,
      }).catch(() => { })
    );
  }

  return { success: true, sheetRow: rowNum };
}

/**
 * Move an expense category between delivery and non-delivery (updates Column E)
 */
export async function toggleExpenseDelivery({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  targetDelivery, // boolean or "100%" / "0%"
  userEmail,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");

  const directRes = await toggleExpenseDeliveryDirect({
    clientName,
    clientSheetId,
    sheetRow,
    outgoingItemUuid,
    targetDelivery,
  });
  if (directRes?.handled) {
    const isDel = directRes.deliveryPct === "100%";
    await invalidateExpensesCaches(clientSheetId);
    waitUntil(
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "MOVE_EXPENSE_CATEGORY",
        clientName,
        details: `Moved expense entry to ${isDel ? "Delivery" : "Non-delivery"} (${directRes.deliveryPct})`,
      }).catch(() => { })
    );
    return { success: true, sheetRow: directRes.sheetRow, deliveryPct: directRes.deliveryPct };
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const isValidUnpinnedExpense =
    Boolean(anchor?.entityUuid) &&
    anchor?.rowNum === null &&
    !isSystemManagedCommissionExpenseLabel(anchor?.record?.name) &&
    (!anchor?.record?.section || anchor.record.section === "expense");
  const rowNum =
    anchor?.rowNum != null
      ? parseInt(String(anchor.rowNum), 10)
      : isValidUnpinnedExpense
        ? null
        : parseInt(String(sheetRow), 10);
  if (isSystemManagedCommissionExpenseLabel(anchor?.record?.name) || (!isValidUnpinnedExpense && (isNaN(rowNum) || rowNum < 126 || rowNum > 224))) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const isDel = targetDelivery === true || targetDelivery === "100%" || targetDelivery === "delivery";
  const newDelPct = isDel ? "100%" : "0%";

  const sheets = await getSheetsClient();

  await withRetry(async () => {
    return await sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Outgoings!E${rowNum}`,
      valueInputOption: "USER_ENTERED",
      _deferBackgroundRecompute: true,
      requestBody: {
        values: [[newDelPct]],
      },
    });
  });

  await invalidateExpensesCaches(clientSheetId);

  waitUntil(
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "MOVE_EXPENSE_CATEGORY",
      clientName,
      details: `Moved expense entry to ${isDel ? "Delivery" : "Non-delivery"} (${newDelPct})`,
    }).catch(() => { })
  );

  return { success: true, sheetRow: rowNum, deliveryPct: newDelPct };
}

const isOutgoingsMonthlyCol = (colIdx) =>
  (colIdx >= 6 && colIdx <= 17) || (colIdx >= 21 && colIdx <= 32) || (colIdx >= 36 && colIdx <= 47);

async function invalidateExpensesCaches(clientSheetId) {
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKeys = new Set([
    `pma_expenses_${cleanId}`,
    `pma_expenses_${clientSheetId}`,
    `pma_expenses_budget_${cleanId}`,
    `pma_expenses_budget_${clientSheetId}`,
  ]);
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(400).catch(() => { });
    }
    for (const k of cacheKeys) {
      memoryCache.del(k);
      if (redisClient?.isOpen) await redisClient.del(k);
    }
    await invalidatePmaClientCache(cleanId, null, ["outgoings", "expenses", "views", "cash"]);
  } catch { }
}

/**
 * Save a single monthly expense amount or multiple amounts, plus optional cell notes
 */
export async function saveExpenseAmount({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  monthlyAmounts, // { [colLetter]: value }
  cellNotes = undefined, // { [colLetter]: note }
  userEmail,
  prefetchedData = null,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");
  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const isValidUnpinnedExpense =
    Boolean(anchor?.entityUuid) &&
    anchor?.rowNum === null &&
    !isSystemManagedCommissionExpenseLabel(anchor?.record?.name) &&
    (!anchor?.record?.section || anchor.record.section === "expense");
  const rowNum =
    anchor?.rowNum != null
      ? parseInt(String(anchor.rowNum), 10)
      : isValidUnpinnedExpense
        ? null
        : parseInt(String(sheetRow), 10);
  if (isSystemManagedCommissionExpenseLabel(anchor?.record?.name) || (!isValidUnpinnedExpense && (isNaN(rowNum) || rowNum < 126 || rowNum > 224))) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  // Verify CR2 gate: if any target column belongs to a reconciled month, reject modification
  const currentData = prefetchedData || (await fetchExpensesData(clientName, clientSheetId, false));
  const reconciledColLetters = new Set();
  const reconciledMonths = new Set();
  (currentData?.fyConfigs || []).forEach((fy) => {
    (fy.monthCols || []).forEach((m) => {
      if (m.isReconciled) {
        if (m.colLetter) reconciledColLetters.add(m.colLetter.toUpperCase());
        if (m.isoMonth) reconciledMonths.add(m.isoMonth);
      }
    });
  });

  const targetKeys = [
    ...Object.keys(monthlyAmounts || {}),
    ...Object.keys(cellNotes || {}),
  ].map((c) => String(c).trim());

  for (const k of targetKeys) {
    if (reconciledColLetters.has(k.toUpperCase()) || reconciledMonths.has(k)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
  }

  const directRes = await saveExpenseAmountDirect({
    clientName,
    clientSheetId,
    sheetRow: isValidUnpinnedExpense ? null : rowNum,
    outgoingItemUuid: anchor?.entityUuid || outgoingItemUuid,
    monthlyAmounts,
    cellNotes,
    reconciledColLetters,
    reconciledMonths,
    confirmFormulaOverride,
    isSysAdmin,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    if (directRes.updated > 0 || (cellNotes && Object.keys(cellNotes).length > 0)) {
      await invalidateExpensesCaches(clientSheetId);
      waitUntil(
        logPmaActivity({
          userEmail: userEmail || "system",
          action: "UPDATE_EXPENSE_AMOUNTS",
          clientName,
          details: `Updated ${directRes.updated} monthly expense amount(s)`,
        }).catch(() => { })
      );
    }
    return {
      success: true,
      ...(directRes.sheetRow ? { sheetRow: directRes.sheetRow } : {}),
      updated: directRes.updated,
    };
  }

  const dataUpdates = [];
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colLetter, val] of Object.entries(monthlyAmounts)) {
      const cleanLetter = String(colLetter).toUpperCase().trim();
      if (!/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
      const colIdx = colLetterToNum(cleanLetter) - 1;
      if (!isOutgoingsMonthlyCol(colIdx)) continue;
      const cleanVal = sanitizeFormulaInput(String(val ?? "").trim());
      dataUpdates.push({
        range: `Outgoings!${cleanLetter}${rowNum}`,
        values: [[cleanVal]],
      });
    }
  }

  const sheets = await getSheetsClient();
  const hasNoteUpdates = Boolean(
    cellNotes &&
    typeof cellNotes === "object" &&
    Object.keys(cellNotes).some((k) => {
      const cleanLetter = String(k).toUpperCase().trim();
      if (!/^[A-Z]{1,2}$/.test(cleanLetter)) return false;
      return isOutgoingsMonthlyCol(colLetterToNum(cleanLetter) - 1);
    })
  );

  if (dataUpdates.length > 0) {
    await withRetry(async () => {
      return await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _skipFormulaRecompute: hasNoteUpdates,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: dataUpdates,
        },
      });
    });
  }

  // Update cell notes if provided
  if (cellNotes && typeof cellNotes === "object") {
    const gid = await getSheetGid(sheets, clientSheetId, "Outgoings");
    const noteRequests = [];
    for (const [colLetter, noteVal] of Object.entries(cellNotes)) {
      const cleanLetter = String(colLetter).toUpperCase().trim();
      if (!/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
      const colIdx = colLetterToNum(cleanLetter) - 1;
      if (!isOutgoingsMonthlyCol(colIdx)) continue;
      noteRequests.push({
        updateCells: {
          range: {
            sheetId: gid,
            startRowIndex: rowNum - 1,
            endRowIndex: rowNum,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1,
          },
          rows: [{ values: [{ note: String(noteVal ?? "") }] }],
          fields: "note",
        },
      });
    }

    if (noteRequests.length > 0) {
      await withRetry(async () => {
        return await sheets.spreadsheets.batchUpdate({
          spreadsheetId: clientSheetId,
          _deferBackgroundRecompute: true,
          requestBody: {
            requests: noteRequests,
          },
        });
      });
    }
  }

  if (dataUpdates.length === 0 && (!cellNotes || Object.keys(cellNotes).length === 0)) {
    return { success: true, updated: 0 };
  }

  await invalidateExpensesCaches(clientSheetId);

  waitUntil(
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "UPDATE_EXPENSE_AMOUNTS",
      clientName,
      details: `Updated ${dataUpdates.length} monthly expense amount(s)`,
    }).catch(() => { })
  );

  return { success: true, sheetRow: rowNum, updated: dataUpdates.length };
}

/**
 * Batch save monthly expense amounts and cell notes across multiple rows and columns.
 */
export async function saveExpenseBatch({
  clientName,
  clientSheetId,
  updates = [], // [{ sheetRow, colLetter, value }]
  cellNotes = [], // [{ sheetRow, colLetter, note }]
  newCategories = [], // [{ category, vat, deliveryPct, monthlyEntries / monthlyAmounts }]
  fyStartYm = "",
  userEmail,
  confirmFormulaOverride = false,
  isSysAdmin = false,
  _suppressActivityLog = false,
  _skipCacheInvalidate = false,
  _prefetchedData = null,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");

  const currentData = _prefetchedData || (await fetchExpensesData(clientName, clientSheetId, false));
  const reconciledColLetters = new Set();
  const reconciledMonths = new Set();
  const isoToColLetter = new Map();
  (currentData?.fyConfigs || []).forEach((fy) => {
    (fy.monthCols || []).forEach((m) => {
      if (m.isoMonth && m.colLetter) {
        isoToColLetter.set(String(m.isoMonth).trim(), String(m.colLetter).toUpperCase().trim());
      }
      if (m.isReconciled) {
        if (m.colLetter) reconciledColLetters.add(m.colLetter.toUpperCase());
        if (m.isoMonth) reconciledMonths.add(m.isoMonth);
      }
    });
  });

  const systemRowSet = new Set([225, 226]);
  (currentData?.expenses || []).forEach((exp) => {
    if (exp.isSystemRow) systemRowSet.add(exp.sheetRow);
  });

  const filteredBatchUpdates = (updates || []).filter((up) => !systemRowSet.has(parseInt(up?.sheetRow, 10)));
  const filteredBatchNotes = (cellNotes || []).filter((cn) => !systemRowSet.has(parseInt(cn?.sheetRow, 10)));
  const rawNewCategories = Array.isArray(newCategories) ? newCategories : [];
  const directBatchRes = await saveExpenseBatchDirect({
    clientName,
    clientSheetId,
    updates: filteredBatchUpdates,
    cellNotes: filteredBatchNotes,
    newCategories: rawNewCategories,
    fyStartYm,
    reconciledColLetters,
    reconciledMonths,
    confirmFormulaOverride,
    isSysAdmin,
  });
  if (directBatchRes?.requiresFormulaOverride) {
    return directBatchRes;
  }
  if (directBatchRes?.handled) {
    const createdCount = Number(directBatchRes.createdCategoriesCount || 0);
    if (directBatchRes.savedValuesCount > 0 || directBatchRes.savedNotesCount > 0 || createdCount > 0) {
      if (!_skipCacheInvalidate) {
        await invalidateExpensesCaches(clientSheetId);
      }
      if (!_suppressActivityLog) {
        const summary = [];
        if (createdCount > 0) {
          summary.push(`created ${createdCount} ${createdCount === 1 ? "category" : "categories"}`);
        }
        if (directBatchRes.savedValuesCount > 0) {
          summary.push(`${directBatchRes.savedValuesCount} amount${directBatchRes.savedValuesCount > 1 ? "s" : ""}`);
        }
        if (directBatchRes.savedNotesCount > 0) {
          summary.push(`${directBatchRes.savedNotesCount} note${directBatchRes.savedNotesCount > 1 ? "s" : ""}`);
        }
        waitUntil(
          logPmaActivity({
            userEmail: userEmail || "system",
            action: "UPDATE_EXPENSE_AMOUNTS",
            clientName,
            details: `Batch updated ${summary.join(" and ")} in expenses`,
          }).catch(() => { })
        );
      }
    }
    if (rawNewCategories.length === 0) {
      return {
        success: true,
        savedValuesCount: directBatchRes.savedValuesCount,
        savedNotesCount: directBatchRes.savedNotesCount,
      };
    }
    return {
      success: true,
      savedValuesCount: directBatchRes.savedValuesCount,
      savedNotesCount: directBatchRes.savedNotesCount,
      createdCategoriesCount: createdCount,
      createdCategories: Array.isArray(directBatchRes.createdCategories) ? directBatchRes.createdCategories : [],
    };
  }

  // Deduplicate by cell coordinate (last update wins)
  const dedupedValues = new Map();
  for (const up of updates || []) {
    const rowNum = parseInt(up?.sheetRow, 10);
    const cleanLetter = String(up?.colLetter || "").toUpperCase().trim();
    if (isNaN(rowNum) || rowNum < 126 || rowNum > 224 || systemRowSet.has(rowNum)) continue;
    if (!/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
    const colIdx = colLetterToNum(cleanLetter) - 1;
    if (!isOutgoingsMonthlyCol(colIdx)) continue;
    if (reconciledColLetters.has(cleanLetter)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    const cleanVal = sanitizeFormulaInput(String(up?.value ?? "").trim());
    dedupedValues.set(`${rowNum}_${cleanLetter}`, {
      range: `Outgoings!${cleanLetter}${rowNum}`,
      values: [[cleanVal]],
    });
  }

  const dedupedNotes = new Map();
  for (const cn of cellNotes || []) {
    const rowNum = parseInt(cn?.sheetRow, 10);
    const cleanLetter = String(cn?.colLetter || "").toUpperCase().trim();
    if (isNaN(rowNum) || rowNum < 126 || rowNum > 224 || systemRowSet.has(rowNum)) continue;
    if (!/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
    const colIdx = colLetterToNum(cleanLetter) - 1;
    if (!isOutgoingsMonthlyCol(colIdx)) continue;
    if (reconciledColLetters.has(cleanLetter)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    dedupedNotes.set(`${rowNum}_${cleanLetter}`, {
      rowNum,
      colIdx,
      note: String(cn?.note ?? ""),
    });
  }

  const normCategoryName = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const normalizedNewCatMap = new Map();
  for (const nc of rawNewCategories) {
    const cleanCategory = sanitizeFormulaInput(String(nc?.category || "").trim());
    if (!cleanCategory || cleanCategory.toLowerCase() === "hide" || /^recharged expenses/i.test(cleanCategory) || isSystemManagedCommissionExpenseLabel(cleanCategory)) {
      continue;
    }
    const cleanVat = nc?.vat === "Yes" || nc?.vat === true ? "Yes" : "No";
    const pctNum = parseFloat(String(nc?.deliveryPct ?? "0%").replace(/%/g, "").trim());
    const cleanDelPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";
    const isDelivery = Number.isFinite(pctNum) ? pctNum > 0 : cleanDelPct === "100%";

    const rawEntries = [];
    if (Array.isArray(nc?.monthlyEntries)) {
      for (const me of nc.monthlyEntries) {
        rawEntries.push({
          monthKey: me?.monthKey,
          isoMonth: me?.isoMonth,
          colLetter: me?.colLetter,
          value: me?.value,
        });
      }
    } else if (nc?.monthlyAmounts && typeof nc.monthlyAmounts === "object") {
      for (const [k, v] of Object.entries(nc.monthlyAmounts)) {
        const cleanK = String(k || "").trim();
        rawEntries.push({
          monthKey: /^\d{4}-\d{2}$/.test(cleanK) ? cleanK : undefined,
          colLetter: /^[A-Za-z]{1,2}$/.test(cleanK) ? cleanK : undefined,
          value: v,
        });
      }
    }

    const norm = normCategoryName(cleanCategory);
    if (!normalizedNewCatMap.has(norm)) {
      normalizedNewCatMap.set(norm, {
        norm,
        cleanCategory,
        cleanVat,
        cleanDelPct,
        isDelivery,
        entryMap: new Map(),
      });
    }
    const targetCat = normalizedNewCatMap.get(norm);
    for (const me of rawEntries) {
      const rawYm = String(me?.monthKey || me?.isoMonth || "").trim();
      let cleanLetter = String(me?.colLetter || "").toUpperCase().trim();
      if (rawYm && reconciledMonths.has(rawYm)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      if (cleanLetter && reconciledColLetters.has(cleanLetter)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      if (rawYm && isoToColLetter.has(rawYm)) {
        cleanLetter = isoToColLetter.get(rawYm);
      }
      if (!/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
      const colIdx = colLetterToNum(cleanLetter) - 1;
      if (!isOutgoingsMonthlyCol(colIdx)) continue;
      if (reconciledColLetters.has(cleanLetter)) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
      targetCat.entryMap.set(cleanLetter, {
        colLetter: cleanLetter,
        colIdx,
        value: sanitizeFormulaInput(String(me?.value ?? "").trim()),
      });
    }
  }

  const normalizedNewCategories = [...normalizedNewCatMap.values()].map((c) => ({
    ...c,
    monthlyEntries: [...c.entryMap.values()],
  }));

  const categoriesToInsert = [];
  const metaDataUpdates = [];
  const createdCategories = [];
  let createdValuesCount = 0;

  if (normalizedNewCategories.length > 0) {
    const existingList = (currentData?.expenses || []).filter(
      (e) => Number.isInteger(e.sheetRow) && e.sheetRow >= 126 && e.sheetRow <= 224 && !systemRowSet.has(e.sheetRow)
    );
    const byNormAndDel = new Map();
    const byNorm = new Map();
    for (const e of existingList) {
      const eName = String(e.category || "").trim();
      if (!eName || eName.toLowerCase() === "hide") continue;
      const eNorm = normCategoryName(eName);
      const exactKey = `${eNorm}__${e.isDelivery ? "1" : "0"}`;
      if (!byNormAndDel.has(exactKey)) byNormAndDel.set(exactKey, e);
      if (!byNorm.has(eNorm)) byNorm.set(eNorm, e);
    }

    for (const catItem of normalizedNewCategories) {
      const exactKey = `${catItem.norm}__${catItem.isDelivery ? "1" : "0"}`;
      const existingMatch = byNormAndDel.get(exactKey) || byNorm.get(catItem.norm) || null;
      if (existingMatch) {
        const matchRow = existingMatch.sheetRow;
        for (const mEntry of catItem.monthlyEntries) {
          const cellKey = `${matchRow}_${mEntry.colLetter}`;
          if (!dedupedValues.has(cellKey)) {
            dedupedValues.set(cellKey, {
              range: `Outgoings!${mEntry.colLetter}${matchRow}`,
              values: [[mEntry.value]],
            });
          }
        }
      } else {
        categoriesToInsert.push(catItem);
      }
    }

    if (categoriesToInsert.length > 0) {
      const expByRowNum = new Map(existingList.map((e) => [e.sheetRow, e]));
      const cleanGridSlots = [];
      const dirtyGridSlots = [];
      for (let r = 126; r <= 224; r++) {
        if (systemRowSet.has(r)) continue;
        const rowObj = expByRowNum.get(r);
        if (rowObj && String(rowObj.category || "").trim() !== "") continue;
        let isClean = true;
        if (rowObj) {
          for (const fyEntry of Object.values(rowObj.fyData || {})) {
            for (const m of fyEntry?.months || []) {
              if (Math.abs(parseNum(m?.value)) > 0.005 || String(m?.note || "").trim() !== "") {
                isClean = false;
                break;
              }
            }
            if (!isClean) break;
          }
        }
        if (isClean) cleanGridSlots.push({ sheetRow: r, rowObj, isClean: true });
        else dirtyGridSlots.push({ sheetRow: r, rowObj, isClean: false });
      }
      const availableGridSlots = [...cleanGridSlots, ...dirtyGridSlots];
      if (categoriesToInsert.length > availableGridSlots.length) {
        const err = new Error(
          `Not enough empty expense slots available (need ${categoriesToInsert.length}, ${availableGridSlots.length} available).`
        );
        err.statusCode = 400;
        throw err;
      }

      categoriesToInsert.forEach((catItem, idx) => {
        const slot = availableGridSlots[idx];
        const targetRow = slot.sheetRow;
        metaDataUpdates.push(
          {
            range: `Outgoings!A${targetRow}:B${targetRow}`,
            values: [[formatTextForSheetUserEntered(catItem.cleanCategory), catItem.cleanVat]],
          },
          {
            range: `Outgoings!E${targetRow}`,
            values: [[catItem.cleanDelPct]],
          }
        );
        if (!slot.isClean && slot.rowObj) {
          for (const fyEntry of Object.values(slot.rowObj.fyData || {})) {
            for (const m of fyEntry?.months || []) {
              if (m?.isReconciled || !m?.colLetter) continue;
              if (!catItem.entryMap.has(m.colLetter) && Math.abs(parseNum(m.value)) > 0.005) {
                metaDataUpdates.push({
                  range: `Outgoings!${m.colLetter}${targetRow}`,
                  values: [[0]],
                });
              }
            }
          }
        }
        for (const mEntry of catItem.monthlyEntries) {
          metaDataUpdates.push({
            range: `Outgoings!${mEntry.colLetter}${targetRow}`,
            values: [[mEntry.value]],
          });
          if (Math.abs(parseNum(mEntry.value)) > 0.005 || /^=/.test(String(mEntry.value || "").trim())) {
            createdValuesCount++;
          }
        }
        createdCategories.push({
          category: catItem.cleanCategory,
          sheetRow: targetRow,
          vat: catItem.cleanVat,
          deliveryPct: catItem.cleanDelPct,
        });
      });
    }
  }

  const existingValueUpdatesCount = dedupedValues.size;
  const dataUpdates = [...Array.from(dedupedValues.values()), ...metaDataUpdates];
  const noteItems = Array.from(dedupedNotes.values());

  if (dataUpdates.length === 0 && noteItems.length === 0) {
    if (rawNewCategories.length === 0) {
      return { success: true, savedValuesCount: 0, savedNotesCount: 0 };
    }
    return {
      success: true,
      savedValuesCount: 0,
      savedNotesCount: 0,
      createdCategoriesCount: 0,
      createdCategories: [],
    };
  }

  const sheets = await getSheetsClient();

  if (noteItems.length > 0) {
    const gid = await getSheetGid(sheets, clientSheetId, "Outgoings");
    const noteRequests = noteItems.map((item) => ({
      updateCells: {
        range: {
          sheetId: gid,
          startRowIndex: item.rowNum - 1,
          endRowIndex: item.rowNum,
          startColumnIndex: item.colIdx,
          endColumnIndex: item.colIdx + 1,
        },
        rows: [{ values: [{ note: item.note }] }],
        fields: "note",
      },
    }));

    await withRetry(async () => {
      return await sheets.spreadsheets.batchUpdate({
        spreadsheetId: clientSheetId,
        _skipFormulaRecompute: dataUpdates.length > 0,
        requestBody: {
          requests: noteRequests,
        },
      });
    });
  }

  if (dataUpdates.length > 0) {
    await withRetry(async () => {
      return await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: dataUpdates,
        },
      });
    });
  }

  if (!_skipCacheInvalidate) {
    await invalidateExpensesCaches(clientSheetId);
  }

  const totalSavedValues = existingValueUpdatesCount + createdValuesCount;
  if (!_suppressActivityLog) {
    const summary = [];
    if (createdCategories.length > 0) {
      summary.push(`created ${createdCategories.length} ${createdCategories.length === 1 ? "category" : "categories"}`);
    }
    if (totalSavedValues > 0) {
      summary.push(`${totalSavedValues} amount${totalSavedValues > 1 ? "s" : ""}`);
    }
    if (noteItems.length > 0) {
      summary.push(`${noteItems.length} note${noteItems.length > 1 ? "s" : ""}`);
    }

    waitUntil(
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_EXPENSE_AMOUNTS",
        clientName,
        details: `Batch updated ${summary.join(" and ")} in expenses`,
      }).catch(() => { })
    );
  }

  if (rawNewCategories.length === 0) {
    return {
      success: true,
      savedValuesCount: totalSavedValues,
      savedNotesCount: noteItems.length,
    };
  }
  return {
    success: true,
    savedValuesCount: totalSavedValues,
    savedNotesCount: noteItems.length,
    createdCategoriesCount: createdCategories.length,
    createdCategories,
  };
}

/**
 * Add a new expense into the first available empty row in 126:225
 */
export async function addExpenseCategory({
  clientName,
  clientSheetId,
  category,
  vat = "No",
  deliveryPct = "0%",
  cashScheduleMode = undefined,
  cashScheduleConfig = undefined,
  effectiveVatRate = undefined,
  fyStartYm = "",
  monthlyAmounts = {},
  userEmail,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");
  const cleanCategory = sanitizeFormulaInput(String(category || "").trim());
  if (!cleanCategory) throw new Error("Expense category name is required.");

  const hasMonthlyAmounts = Boolean(monthlyAmounts && Object.keys(monthlyAmounts).length > 0);
  let reconciledColLetters = new Set();
  let reconciledMonths = new Set();
  let prefetchedForAmount = null;
  if (hasMonthlyAmounts) {
    prefetchedForAmount = await fetchExpensesData(clientName, clientSheetId, false);
    (prefetchedForAmount?.fyConfigs || []).forEach((fy) => {
      (fy.monthCols || []).forEach((m) => {
        if (m.isReconciled) {
          if (m.colLetter) reconciledColLetters.add(String(m.colLetter).toUpperCase().trim());
          if (m.isoMonth) reconciledMonths.add(String(m.isoMonth).trim());
        }
      });
    });
  }

  const directCatRes = await createOutgoingExpenseCategoryDirect({
    clientName,
    clientSheetId,
    category: cleanCategory,
    vat,
    deliveryPct,
    cashScheduleMode,
    cashScheduleConfig,
    effectiveVatRate,
    fyStartYm,
    monthlyAmounts,
    reconciledColLetters,
    reconciledMonths,
  });
  if (directCatRes?.handled) {
    await invalidateExpensesCaches(clientSheetId);
    waitUntil(
      logPmaActivity({
        userEmail: userEmail || "system",
        action: directCatRes.alreadyExisted ? "PIN_EXPENSE_CATEGORY" : "ADD_EXPENSE_CATEGORY",
        clientName,
        details: `${directCatRes.alreadyExisted ? "Enabled" : "Added"} expense category "${directCatRes.cleanCategory || cleanCategory}" (VAT: ${directCatRes.cleanVat || vat}, Delivery: ${directCatRes.cleanDelPct || deliveryPct})`,
      }).catch(() => { })
    );
    return {
      success: true,
      alreadyExisted: Boolean(directCatRes.alreadyExisted),
      sheetRow: directCatRes.sheetRow,
      ...(directCatRes.outgoingItemUuid ? { outgoingItemUuid: directCatRes.outgoingItemUuid } : {}),
      category: directCatRes.cleanCategory || cleanCategory,
      vat: directCatRes.cleanVat || vat,
      deliveryPct: directCatRes.cleanDelPct || deliveryPct,
      fyVisibility: directCatRes.fyVisibility || {},
    };
  }

  const currentData = prefetchedForAmount || (await fetchExpensesData(clientName, clientSheetId, true));
  const targetRow = currentData.firstAvailableRow;
  if (!targetRow || targetRow > 224) {
    throw new Error("All editable expense slots are currently full.");
  }

  // Save metadata
  const metaRes = await saveExpenseMetadata({
    clientName,
    clientSheetId,
    sheetRow: targetRow,
    category: cleanCategory,
    vat,
    deliveryPct,
    userEmail,
    _skipFormulaRecompute: hasMonthlyAmounts,
    _skipCacheInvalidate: hasMonthlyAmounts,
  });

  // If monthly amounts provided, save them too (reuse already-fetched currentData)
  if (hasMonthlyAmounts) {
    await saveExpenseAmount({
      clientName,
      clientSheetId,
      sheetRow: targetRow,
      outgoingItemUuid: metaRes?.outgoingItemUuid || null,
      monthlyAmounts,
      userEmail,
      prefetchedData: currentData,
    });
  }

  return {
    success: true,
    sheetRow: targetRow,
    ...(metaRes?.outgoingItemUuid ? { outgoingItemUuid: metaRes.outgoingItemUuid } : {}),
    category: cleanCategory,
  };
}

/**
 * Import parsed FY expenses from a spreadsheet upload (.xlsx / .xls / .csv).
 * Matches existing categories case-insensitively, creates new categories in empty slots (126..224),
 * skips CR2 reconciled/locked months automatically, and enforces formula-override checks.
 */
export async function importExpensesFySpreadsheet({
  clientName,
  clientSheetId,
  fyIdx = 0,
  mode = "overwrite",
  clearUnlisted = false,
  syncMetadata = false,
  matchedMonthIndices = null,
  items = [],
  userEmail = "",
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId) {
    const err = new Error("Client identifier is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanFyIdx = parseInt(String(fyIdx), 10);
  if (!Number.isInteger(cleanFyIdx) || cleanFyIdx < 0 || cleanFyIdx > 2) {
    const err = new Error("fyIdx must be 0, 1, or 2.");
    err.statusCode = 400;
    throw err;
  }

  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error("At least one expense category is required to import.");
    err.statusCode = 400;
    throw err;
  }
  if (items.length > 99) {
    const err = new Error("Cannot import more than 99 expense categories in one request.");
    err.statusCode = 400;
    throw err;
  }

  const currentData = await fetchExpensesData(clientName, clientSheetId, true);
  const targetFy = currentData?.fyConfigs?.[cleanFyIdx];
  if (!targetFy || !Array.isArray(targetFy.monthCols) || targetFy.monthCols.length === 0) {
    const err = new Error("Target financial year configuration could not be resolved.");
    err.statusCode = 400;
    throw err;
  }

  let candidateIndices;
  if (Array.isArray(matchedMonthIndices) && matchedMonthIndices.length > 0) {
    const seen = new Set();
    candidateIndices = [];
    for (const rawIdx of matchedMonthIndices) {
      const mIdx = parseInt(rawIdx, 10);
      if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < targetFy.monthCols.length && !seen.has(mIdx)) {
        seen.add(mIdx);
        candidateIndices.push(mIdx);
      }
    }
    if (candidateIndices.length === 0) {
      const err = new Error("matchedMonthIndices did not match any valid months in this financial year.");
      err.statusCode = 400;
      throw err;
    }
  } else {
    candidateIndices = targetFy.monthCols.map((_, idx) => idx);
  }

  const unlockedTargetCols = [];
  const skippedReconciledCols = [];
  for (const monthIdx of candidateIndices) {
    const mc = targetFy.monthCols[monthIdx];
    if (!mc) continue;
    if (mc.isReconciled) {
      skippedReconciledCols.push({ monthIdx, label: mc.label, colLetter: mc.colLetter, isoMonth: mc.isoMonth || null });
    } else {
      unlockedTargetCols.push({ monthIdx, label: mc.label, colLetter: mc.colLetter, isoMonth: mc.isoMonth || null });
    }
  }

  if (unlockedTargetCols.length === 0) {
    const err = new Error("All matched months in this financial year are reconciled and locked for editing.");
    err.statusCode = 400;
    throw err;
  }

  const normCategoryName = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const existingPopulated = [];
  const existingByNorm = new Map();
  for (const exp of currentData?.expenses || []) {
    const rawCat = String(exp?.category || "").trim();
    if (!rawCat || exp?.isSystemRow || rawCat.toLowerCase() === "hide" || /^recharged expenses/i.test(rawCat) || isSystemManagedCommissionExpenseLabel(rawCat)) {
      continue;
    }
    existingPopulated.push(exp);
    const norm = normCategoryName(rawCat);
    if (norm && !existingByNorm.has(norm)) {
      existingByNorm.set(norm, exp);
    }
  }

  // Deduplicate incoming rows by normalized category name (last wins)
  const incomingMap = new Map();
  for (const rawItem of items) {
    const rawClean = stripSheetTextEscape(String(rawItem?.name || "").trim()).slice(0, 150);
    if (!rawClean || rawClean.toLowerCase() === "hide" || /^recharged expenses/i.test(rawClean) || isSystemManagedCommissionExpenseLabel(rawClean)) {
      continue;
    }
    const cleanCategory = sanitizeFormulaInput(rawClean);
    const norm = normCategoryName(stripSheetTextEscape(cleanCategory));
    if (!norm) continue;

    const vatVal = rawItem?.vat === "Yes" ? "Yes" : rawItem?.vat === "No" ? "No" : null;
    const rawDel = rawItem?.deliveryPct;
    const delParsed =
      rawDel !== undefined && rawDel !== null && rawDel !== "" && Number.isFinite(Number(rawDel))
        ? Math.max(0, Math.min(100, Math.round(Number(rawDel) * 100) / 100))
        : null;
    const months = Array.isArray(rawItem?.months) ? rawItem.months : [];

    incomingMap.set(norm, {
      norm,
      cleanCategory,
      vat: vatVal,
      deliveryPctNum: delParsed,
      forceSyncMetadata: Boolean(rawItem?.forceSyncMetadata),
      months,
    });
  }

  const normalizedItems = [...incomingMap.values()];
  if (normalizedItems.length === 0) {
    const err = new Error("No valid expense category rows found to import.");
    err.statusCode = 400;
    throw err;
  }

  const targetFyStartYm = String(targetFy.fyStartYm || targetFy.monthCols?.[0]?.isoMonth || "").trim();
  const overwriteMode = mode === "fill_zeros_only" ? "fill_zeros_only" : "overwrite";
  const updates = [];
  const newCategories = [];
  const metadataUpdates = [];
  const matchedKeys = new Set();
  const matchedPinItems = [];
  const updatedCategoriesSet = new Set();
  const clearedCategoriesSet = new Set();
  let skippedNonZeroCells = 0;

  for (const item of normalizedItems) {
    const existingMatch = existingByNorm.get(item.norm) || null;
    if (existingMatch) {
      const expKey = existingMatch.outgoingItemUuid || `row:${existingMatch.sheetRow}`;
      matchedKeys.add(expKey);
      matchedPinItems.push({
        ...(existingMatch.outgoingItemUuid ? { outgoingItemUuid: existingMatch.outgoingItemUuid } : {}),
        ...(existingMatch.sheetRow != null ? { sheetRow: existingMatch.sheetRow } : {}),
      });

      const existingMonths = existingMatch.fyData?.[targetFy.id]?.months || [];
      for (const tc of unlockedTargetCols) {
        const curNum = parseNum(existingMonths[tc.monthIdx]?.value);
        if (overwriteMode === "fill_zeros_only" && Math.abs(curNum) > 0.005) {
          skippedNonZeroCells += 1;
          continue;
        }
        const rawIncoming = Number(item.months[tc.monthIdx]);
        const valNum = Number.isFinite(rawIncoming) ? Math.round(rawIncoming * 100) / 100 : 0;
        updates.push({
          ...(existingMatch.sheetRow != null ? { sheetRow: existingMatch.sheetRow } : {}),
          ...(existingMatch.outgoingItemUuid ? { outgoingItemUuid: existingMatch.outgoingItemUuid } : {}),
          colLetter: tc.colLetter,
          ...(tc.isoMonth ? { monthKey: tc.isoMonth } : {}),
          value: String(valNum),
        });
        updatedCategoriesSet.add(expKey);
      }

      if (syncMetadata || item.forceSyncMetadata) {
        const currentVat = String(existingMatch.vat || "").toLowerCase() === "yes" ? "Yes" : "No";
        const nextVat = item.vat || currentVat;
        const curDelNum = Math.max(0, Math.min(100, Math.round(parseNum(existingMatch.deliveryPct) * 100) / 100));
        const nextDelNum = item.deliveryPctNum !== null ? item.deliveryPctNum : curDelNum;
        if (nextVat !== currentVat || Math.abs(nextDelNum - curDelNum) > 0.005) {
          metadataUpdates.push({
            sheetRow: existingMatch.sheetRow,
            outgoingItemUuid: existingMatch.outgoingItemUuid || null,
            category: existingMatch.category,
            vat: nextVat,
            deliveryPct: `${nextDelNum}%`,
          });
        }
      }
    } else {
      const monthlyEntries = unlockedTargetCols.map((tc) => {
        const rawIncoming = Number(item.months[tc.monthIdx]);
        const valNum = Number.isFinite(rawIncoming) ? Math.round(rawIncoming * 100) / 100 : 0;
        return {
          colLetter: tc.colLetter,
          ...(tc.isoMonth ? { monthKey: tc.isoMonth } : {}),
          value: String(valNum),
        };
      });
      newCategories.push({
        category: item.cleanCategory,
        vat: item.vat || "No",
        deliveryPct: `${item.deliveryPctNum !== null ? item.deliveryPctNum : 0}%`,
        ...(ISO_FY_YM_RE.test(targetFyStartYm) ? { fyStartYm: targetFyStartYm } : {}),
        monthlyEntries,
      });
    }
  }

  if (clearUnlisted && overwriteMode === "overwrite") {
    for (const exp of existingPopulated) {
      const expKey = exp.outgoingItemUuid || `row:${exp.sheetRow}`;
      if (matchedKeys.has(expKey)) continue;
      const existingMonths = exp.fyData?.[targetFy.id]?.months || [];
      for (const tc of unlockedTargetCols) {
        const curNum = parseNum(existingMonths[tc.monthIdx]?.value);
        if (Math.abs(curNum) > 0.005) {
          updates.push({
            ...(exp.sheetRow != null ? { sheetRow: exp.sheetRow } : {}),
            ...(exp.outgoingItemUuid ? { outgoingItemUuid: exp.outgoingItemUuid } : {}),
            colLetter: tc.colLetter,
            ...(tc.isoMonth ? { monthKey: tc.isoMonth } : {}),
            value: "0",
          });
          clearedCategoriesSet.add(expKey);
        }
      }
    }
  }

  // Run batch amount/new-category writes FIRST so formula override 409 returns cleanly before any metadata mutation
  let batchRes = { success: true, savedValuesCount: 0, createdCategoriesCount: 0, createdCategories: [] };
  if (updates.length > 0 || newCategories.length > 0) {
    batchRes = await saveExpenseBatch({
      clientName,
      clientSheetId,
      updates,
      cellNotes: [],
      newCategories,
      fyStartYm: targetFyStartYm,
      userEmail,
      confirmFormulaOverride,
      isSysAdmin,
      _suppressActivityLog: true,
      _skipCacheInvalidate: metadataUpdates.length > 0,
      _prefetchedData: currentData,
    });
    if (batchRes?.requiresFormulaOverride) {
      return batchRes;
    }
  }

  if (ISO_FY_YM_RE.test(targetFyStartYm) && matchedPinItems.length > 0) {
    for (let i = 0; i < matchedPinItems.length; i += 250) {
      await setOutgoingItemsFyVisibilityDirect({
        clientSheetId,
        clientName,
        fyStartYm: targetFyStartYm,
        visibility: "pinned",
        items: matchedPinItems.slice(i, i + 250),
      });
    }
  }

  for (let i = 0; i < metadataUpdates.length; i++) {
    const mu = metadataUpdates[i];
    const isLast = i === metadataUpdates.length - 1;
    await saveExpenseMetadata({
      clientName,
      clientSheetId,
      sheetRow: mu.sheetRow,
      outgoingItemUuid: mu.outgoingItemUuid,
      category: mu.category,
      vat: mu.vat,
      deliveryPct: mu.deliveryPct,
      userEmail,
      _skipFormulaRecompute: !isLast,
      _suppressActivityLog: true,
      _skipCacheInvalidate: !isLast,
    });
  }

  const createdCount = Number(batchRes.createdCategoriesCount || 0);
  if (updates.length > 0 || createdCount > 0 || metadataUpdates.length > 0) {
    waitUntil(
      logPmaActivity({
        userEmail: userEmail || "system",
        clientName,
        category: "EXPENSES",
        action: "IMPORT_EXPENSES_SPREADSHEET",
        summary: `Imported expenses into ${targetFy.label} (${updatedCategoriesSet.size} updated, ${createdCount} new)`,
        details: {
          fyIdx: cleanFyIdx,
          fyLabel: targetFy.label,
          mode: overwriteMode,
          clearUnlisted: Boolean(clearUnlisted && overwriteMode === "overwrite"),
          syncMetadata: Boolean(syncMetadata),
          updatedCategories: updatedCategoriesSet.size,
          createdCategories: createdCount,
          metadataUpdated: metadataUpdates.length,
          clearedUnlisted: clearedCategoriesSet.size,
          unlockedMonthsImported: unlockedTargetCols.length,
          skippedReconciledMonths: skippedReconciledCols.length,
        },
      }).catch(() => { })
    );
  }

  return {
    success: true,
    fyLabel: targetFy.label,
    importSummary: {
      updatedCategories: updatedCategoriesSet.size,
      createdCategories: createdCount,
      metadataUpdated: metadataUpdates.length,
      clearedUnlisted: clearedCategoriesSet.size,
      savedValuesCount: Number(batchRes.savedValuesCount || 0),
      unlockedMonthsImported: unlockedTargetCols.length,
      skippedReconciledMonths: skippedReconciledCols.length,
      skippedNonZeroCells,
    },
  };
}
