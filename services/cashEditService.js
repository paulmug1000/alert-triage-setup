/**
 * ============================================================================
 * CASH EDIT SERVICE
 * ============================================================================
 * Manages the interactive 36-month Cash edit screen from Client Sheet "Cash" tab:
 * - Table 1: Excluding pipeline (Rows 2–38)
 * - Table 2: Including pipeline (Rows 43–76)
 * - Strict whitelist for editable cells (Adjustments, Actual closing balance, B4, B8, B12, B16, B19, B21, J19, B61, B63, J61)
 * - Notes read/write for all cells from Column B onwards
 * ============================================================================
 */

import { getSheetsClient, withRetry, getSheetGid, colLetterToNum, extractSheetIdFromUrl } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeCashAdjustmentInput } from "./cashflowReconService.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { sanitizeFormulaInput, unwrapSheetId, resolveClientNameBySheetId } from "./userPermissions.js";
import { redisClient } from "./redisClient.js";
import { scheduleWaitUntil_ } from "./alertState.js";
import { evaluateSafeArithmetic, isCashCellEditable } from "../utils/helpers.js";
import { getCashRowMeta, resolveCashRowKeyToNum } from "../utils/cashRowKeys.js";
export { isCashCellEditable };
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { formatMoney as universalFormatMoney } from "./deepDiveHelper.js";
import {
  getClientCashBankBreakdowns,
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
  resolveMonthlyBankBreakdown,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import {
  saveCashBatchDirect,
  saveCashBankBreakdownDirect,
  saveCashCellNoteDirect,
} from "./relationalWorkspaceService.js";
import {
  buildFinancialSheetRowData,
  canUseRelationalFinancialViewReads,
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
} from "./relationalFinancialViewHelper.js";
import { getCashEffectiveFormat, cashRgbToCss, isCashResolvedGreenCss } from "../utils/cashEffectiveFormat.js";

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

export function colorToCss(rgbColor) {
  return cashRgbToCss(rgbColor);
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseMonthHeader(label) {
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
 * Re-exported from utils/helpers.js to avoid circular imports with relationalInputsService.js.
 */

/**
 * Fetch 36 months of data from Cash!A1:AK76
 */
export async function fetchCashData(clientName, clientSheetId, bypassCache = false, options = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");

  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());
  const cacheKey = `pma_cash_${cleanId}`;
  const forceMode =
    options?._forceInputsReadMode === "grid" || options?._forceInputsReadMode === "relational"
      ? options._forceInputsReadMode
      : null;
  const forceFinMode =
    options?._forceFinancialsReadMode === "grid" || options?._forceFinancialsReadMode === "relational"
      ? options._forceFinancialsReadMode
      : forceMode;

  const fetchFreshFn = async () => {
    let resolvedClientName = String(clientName || "").trim();
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanId,
      clientName: resolvedClientName && resolvedClientName !== "Client" ? resolvedClientName : "",
    }).catch(() => null);
    if (sbCtx?.clientName) {
      resolvedClientName = sbCtx.clientName;
    } else if ((!resolvedClientName || resolvedClientName === "Client") && !(sbCtx?.phase9CalcMode === "pure_relational" || sbCtx?.gridStorageRetired)) {
      const sheets = await getSheetsClient();
      const lookedUp = await resolveClientNameBySheetId(sheets, cleanId).catch(() => "");
      if (lookedUp) resolvedClientName = lookedUp;
    }

    const isPureRel = Boolean(
      sbCtx?.phase9CalcMode === "pure_relational" ||
      sbCtx?.gridStorageRetired === true ||
      forceMode === "relational" ||
      forceFinMode === "relational"
    );
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean((isPureRel || (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational")) && sbCtx?.clientId);
    const useRelFinReads = isPureRel || canUseRelationalFinancialViewReads(sbCtx, forceFinMode);

    let rowData = [];
    let currencyRaw = "GBP";
    let bankAccounts = [];
    let storedBreakdowns = null;
    let relCashAdjustments = null;
    let usedRelCashGrid = false;
    let showCashInPortal = true;
    let taxBillMetaByTypeYm = new Map();

    if (sbCtx?.clientId && isSupabaseConfigured()) {
      try {
        const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
        const tkiVis = await loadTenantKeyInfo(sbCtx.clientId);
        if (tkiVis?.portal_feature_flags && tkiVis.portal_feature_flags.showCashMenu !== undefined) {
          showCashInPortal = String(tkiVis.portal_feature_flags.showCashMenu).trim().toLowerCase() !== "no";
        }
      } catch { }
    }

    if (useRelReads && useRelFinReads && sbCtx?.clientId) {
      const { checkTaxBillsSchemaStatus } = await import("./taxBillsSchemaStatus.js");
      const sbForTax = isSupabaseConfigured() ? getSupabaseAdmin() : null;
      const tbSchema = sbForTax ? await checkTaxBillsSchemaStatus(sbForTax).catch(() => null) : null;
      const [finRes, breakdownsRes, adjRes, tbRowsRes] = await Promise.all([
        loadRelationalFinancialGrids(sbCtx, ["Cash"], { includeFormulas: true, includeCashAdjustments: false }),
        getClientCashBankBreakdowns(resolvedClientName, forceMode ? { _forceInputsReadMode: forceMode } : {}),
        sbForTax
          ? (async () => {
            const rows = [];
            for (let from = 0; ; from += 1000) {
              const q = tbSchema?.cashManagedColsReady
                ? sbForTax
                    .from("pulse_cash_adjustments")
                    .select("sheet_row_num, sheet_col_idx, section_key, semantic_line_key, line_key, period_ym, raw_value, numeric_value, formula, cell_note, managed_by_tax_bills, managed_tax_bill_ids")
                    .eq("client_id", sbCtx.clientId)
                    .order("id", { ascending: true })
                    .range(from, from + 999)
                : sbForTax
                    .from("pulse_cash_adjustments")
                    .select("sheet_row_num, sheet_col_idx, section_key, semantic_line_key, line_key, period_ym, raw_value, numeric_value, formula, cell_note")
                    .eq("client_id", sbCtx.clientId)
                    .order("id", { ascending: true })
                    .range(from, from + 999);
              const { data, error } = await q;
              if (error) return null;
              if (Array.isArray(data) && data.length > 0) rows.push(...data);
              if (!Array.isArray(data) || data.length < 1000) break;
            }
            return rows;
          })().catch(() => null)
          : Promise.resolve(null),
        sbForTax && tbSchema?.taxBillsTableReady
          ? (async () => {
            const rows = [];
            for (let from = 0; ; from += 1000) {
              const { data, error } = await sbForTax
                .from("pulse_tax_bills")
                .select("id, tax_type, period_key, period_label, default_due_ym, actual_amount, cashflow_mode, payment_schedule, rebalance_schedule, status")
                .eq("client_id", sbCtx.clientId)
                .order("default_due_ym", { ascending: true })
                .range(from, from + 999);
              if (error) return [];
              if (Array.isArray(data) && data.length > 0) rows.push(...data);
              if (!Array.isArray(data) || data.length < 1000) break;
            }
            return rows;
          })().catch(() => [])
          : Promise.resolve([]),
      ]);
      for (const tb of tbRowsRes || []) {
        const sched = tb.cashflow_mode === "transfers_rebalance" ? tb.rebalance_schedule : tb.payment_schedule;
        const list = Array.isArray(sched) && sched.length > 0 ? sched : [{ payment_ym: tb.default_due_ym, amount: tb.actual_amount }];
        for (let i = 0; i < list.length; i++) {
          const ym = String(list[i]?.payment_ym || "").trim();
          if (!ym) continue;
          const k = `${tb.tax_type}:${ym}`;
          if (!taxBillMetaByTypeYm.has(k)) {
            taxBillMetaByTypeYm.set(k, {
              billId: tb.id,
              taxType: tb.tax_type,
              periodKey: tb.period_key,
              periodLabel: tb.period_label || tb.period_key,
              defaultDueYm: tb.default_due_ym,
              actualAmount: Number(tb.actual_amount) || 0,
              cashflowMode: tb.cashflow_mode || "standard",
              status: tb.status || "confirmed",
              isSplit: list.length > 1,
              instalmentCount: list.length,
            });
          }
        }
      }
      storedBreakdowns = breakdownsRes;
      relCashAdjustments = adjRes;
      if (finRes?.tabs?.Cash || isPureRel) {
        const kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: finRes?.bundle });
        usedRelCashGrid = true;
        rowData = finRes?.tabs?.Cash
          ? buildFinancialSheetRowData(finRes.tabs.Cash, "Cash", {
              startRow0: 0,
              endRow0: 75,
              startCol0: 0,
              endCol0: 36,
              includeFormulas: true,
            })
          : [];
        currencyRaw = kiCtx?.currencyRawB17 || "GBP";
        bankAccounts = Array.isArray(kiCtx?.bankAccounts) ? kiCtx.bankAccounts : [];
      }
    }

    if (!usedRelCashGrid) {
      const sheets = await getSheetsClient();
      const [res, breakdownsRes, adjRes] = await Promise.all([
        withRetry(async () => {
          return await sheets.spreadsheets.get({
            spreadsheetId: cleanId,
            ranges: ["Cash!A1:AK76", "KeyInfo!A1:I21"],
            fields: "sheets(properties(title,sheetId),data.rowData.values(formattedValue,effectiveValue,userEnteredValue,note,effectiveFormat(backgroundColor,textFormat)))",
          });
        }),
        storedBreakdowns
          ? Promise.resolve(storedBreakdowns)
          : getClientCashBankBreakdowns(resolvedClientName, forceMode ? { _forceInputsReadMode: forceMode } : {}),
        relCashAdjustments !== null
          ? Promise.resolve(relCashAdjustments)
          : useRelReads && sbCtx?.clientId && isSupabaseConfigured()
            ? (async () => {
              const sb = getSupabaseAdmin();
              const rows = [];
              for (let from = 0; ; from += 1000) {
                const { data, error } = await sb
                  .from("pulse_cash_adjustments")
                  .select("sheet_row_num, sheet_col_idx, section_key, semantic_line_key, line_key, period_ym, raw_value, numeric_value, formula, cell_note")
                  .eq("client_id", sbCtx.clientId)
                  .order("id", { ascending: true })
                  .range(from, from + 999);
                if (error) return null;
                if (Array.isArray(data) && data.length > 0) rows.push(...data);
                if (!Array.isArray(data) || data.length < 1000) break;
              }
              return rows;
            })().catch(() => null)
            : Promise.resolve(null),
      ]);
      storedBreakdowns = breakdownsRes;
      relCashAdjustments = adjRes;

      const cashSheet = res.data?.sheets?.find((s) => s.properties?.title === "Cash") || res.data?.sheets?.[0];
      rowData = cashSheet?.data?.[0]?.rowData || [];
      const keyInfoSheet = res.data?.sheets?.find((s) => s.properties?.title === "KeyInfo");
      const kiRows = keyInfoSheet?.data?.[0]?.rowData || [];
      currencyRaw = String(kiRows?.[16]?.values?.[1]?.formattedValue || "GBP").trim() || "GBP";
      bankAccounts = [];
      for (let rIdx = 11; rIdx <= 20; rIdx++) {
        const vals = kiRows?.[rIdx]?.values || [];
        const acctName = String(vals?.[7]?.formattedValue || "").trim();
        const acctId = String(vals?.[8]?.formattedValue || "").trim();
        if (!acctName || acctName.endsWith(":") || acctName.toLowerCase().includes("non-cash")) continue;
        bankAccounts.push({ name: acctName, accountId: acctId });
      }
    }

    const usedRelReads = Boolean(useRelReads && Array.isArray(relCashAdjustments));
    const cashAdjByCoord = new Map();
    const cashAdjByKey = new Map();
    if (usedRelReads) {
      for (const adj of relCashAdjustments) {
        if (adj.sheet_row_num && adj.sheet_col_idx !== undefined && adj.sheet_col_idx !== null) {
          cashAdjByCoord.set(`${adj.sheet_row_num}:${adj.sheet_col_idx}`, adj);
        }
        const isSecondary = adj.section_key
          ? String(adj.section_key).toLowerCase() === "secondary"
          : Number(adj.sheet_row_num) >= 43;
        const tblPrefix = isSecondary ? "t2:" : "t1:";
        const ym = String(adj.period_ym || "").trim();
        const hasValidYm = /^\d{4}-\d{2}$/.test(ym);
        if (adj.sheet_row_num && hasValidYm) {
          cashAdjByCoord.set(`${adj.sheet_row_num}:${ym}`, adj);
        } else if (adj.sheet_row_num && adj.sheet_col_idx !== undefined && adj.sheet_col_idx !== null) {
          cashAdjByCoord.set(`${adj.sheet_row_num}:${adj.sheet_col_idx}`, adj);
        }
        const lk = String(adj.semantic_line_key || adj.line_key || "").trim().toLowerCase().replace(/^t[12]:/, "");
        if (lk && ym) {
          cashAdjByKey.set(`${tblPrefix}${lk}:${ym}`, adj);
        }
      }
    }

    if (!rowData.length) {
      throw new Error("Cash sheet is empty or not found in client spreadsheet.");
    }

    const currencyUpper = currencyRaw.toUpperCase();
    const currencySymbol = currencyUpper === "USD" ? "$" : currencyUpper === "EUR" ? "€" : "£";

    const row0 = (rowData[0]?.values || []).map((c) => String(c?.formattedValue || "").trim());

    // Determine current and previous month
    const now = new Date();
    const curMonth = now.getMonth();
    const curYear = now.getFullYear();
    let prevMonth = curMonth - 1;
    let prevYear = curYear;
    if (prevMonth < 0) {
      prevMonth = 11;
      prevYear -= 1;
    }

    // Parse up to 36 month columns (Col B [1] to Col AK [36])
    const monthCols = [];
    let previousMonthColIdx = 1;
    let currentMonthColIdx = 1;

    for (let c = 1; c <= 36 && c < row0.length; c++) {
      const rawLabel = row0[c] || `Month ${c}`;
      const parsed = parseMonthHeader(rawLabel);
      const colLetter = colIdxToLetter(c);
      const monthKey = parsed ? `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}` : null;

      let isPrevious = false;
      let isCurrent = false;

      if (parsed) {
        if (parsed.year === prevYear && parsed.monthIdx === prevMonth) {
          isPrevious = true;
          previousMonthColIdx = c;
        }
        if (parsed.year === curYear && parsed.monthIdx === curMonth) {
          isCurrent = true;
          currentMonthColIdx = c;
        }
      }

      monthCols.push({
        colIdx: c,
        colLetter,
        label: rawLabel,
        parsed,
        monthKey,
        isPreviousMonth: isPrevious,
        isCurrentMonth: isCurrent,
      });
    }

    // Parse row definitions
    const parseRowsForRange = (startRow, endRow) => {
      const list = [];
      for (let r = startRow; r <= endRow && r <= rowData.length; r++) {
        const rowCells = rowData[r - 1]?.values || [];
        const label = String(rowCells[0]?.formattedValue || "").trim();
        const tblPrefix = r >= 43 ? "t2:" : "t1:";
        const rowMeta = getCashRowMeta(r);
        const labelBg = colorToCss(rowCells[0]?.effectiveFormat?.backgroundColor);
        const isBold = Boolean(rowCells[0]?.effectiveFormat?.textFormat?.bold);

        const cells = monthCols.map((m) => {
          const cellData = rowCells[m.colIdx];
          let formattedValue = cellData?.formattedValue !== undefined && cellData?.formattedValue !== null
            ? String(cellData.formattedValue).trim()
            : "";
          let formula = cellData?.userEnteredValue?.formulaValue || "";
          let numericValue =
            typeof cellData?.effectiveValue?.numberValue === "number"
              ? cellData.effectiveValue.numberValue
              : (typeof cellData?.userEnteredValue?.numberValue === "number" ? cellData.userEnteredValue.numberValue : null);
          let note = cellData?.note || "";
          const isEditable = isCashCellEditable(r, m.colIdx);
          let bgColor = colorToCss(cellData?.effectiveFormat?.backgroundColor);
          const cellBold = Boolean(cellData?.effectiveFormat?.textFormat?.bold);

          let isManagedByTaxBill = false;
          let taxBillMeta = null;
          if (usedRelReads) {
            const adj =
              (label && m.monthKey ? cashAdjByKey.get(`${tblPrefix}${label.toLowerCase()}:${m.monthKey}`) : null) ||
              (m.monthKey && /^\d{4}-\d{2}$/.test(m.monthKey) ? cashAdjByCoord.get(`${r}:${m.monthKey}`) : null) ||
              cashAdjByCoord.get(`${r}:${m.colIdx}`) ||
              null;
            isManagedByTaxBill = Boolean(adj?.managed_by_tax_bills);
            if (m.monthKey && (r === 19 || r === 20 || r === 21 || r === 22)) {
              const tType = r === 21 || r === 22 ? "vat" : "corp_tax";
              const matchedBill = taxBillMetaByTypeYm.get(`${tType}:${m.monthKey}`) || null;
              if (matchedBill && (isManagedByTaxBill || r === 19 || r === 21)) {
                taxBillMeta = { ...matchedBill, managed: isManagedByTaxBill };
              }
            }
            if (isEditable) {
              formula = adj?.formula || "";
              const rawVal = adj && adj.raw_value !== undefined && adj.raw_value !== null ? adj.raw_value : "";
              const strVal = rawVal === "" ? "" : String(rawVal);
              const numClean = typeof rawVal === "number" ? rawVal : parseFloat(strVal.replace(/[£$€,\s]/g, ""));
              const isNum =
                typeof rawVal === "number" ||
                (strVal !== "" && !isNaN(numClean) && /^[-+]?[£$€]?\s*[\d,]+(\.\d+)?%?$/.test(strVal.trim()));
              if (strVal !== "") {
                numericValue = isNum ? numClean : null;
                if (isNum && !strVal.trim().endsWith("%") && currencySymbol !== "£") {
                  formattedValue = universalFormatMoney(numClean, 0, currencySymbol, ",");
                } else {
                  formattedValue = String(formatCellForDisplay("client", "Cash", r - 1, m.colIdx, rawVal) || "").trim();
                }
              } else if (!formula) {
                numericValue = null;
                formattedValue = "";
              }
              if ((strVal !== "" || !formula) && !isCashResolvedGreenCss(bgColor)) {
                bgColor = cashRgbToCss(
                  getCashEffectiveFormat(r - 1, m.colIdx, {
                    cellValue: numericValue !== null ? numericValue : formattedValue,
                  }).backgroundColor
                );
              }
            }
            note = adj?.cell_note || "";
          }

          /** @type {Record<string, any>} */
          const cellOut = {
            sheetRow: r,
            rowKey: rowMeta.rowKey,
            colIdx: m.colIdx,
            colLetter: m.colLetter,
            monthKey: m.monthKey || null,
            cellRef: `${m.colLetter}${r}`,
            formattedValue,
            numericValue,
            formula,
            note,
            isEditable,
            bgColor,
            isBold: cellBold,
            ...(taxBillMeta ? { taxBillMeta } : {}),
            ...(isManagedByTaxBill ? { isManagedByTaxBill: true } : {}),
          };

          if (r === 36) {
            const hasCellValue = Boolean(formattedValue !== "" || formula !== "" || numericValue !== null);
            cellOut.bankBreakdown = resolveMonthlyBankBreakdown({
              monthKey: m.monthKey,
              cellNumericValue: numericValue,
              hasCellValue,
              formula,
              storedEntry: m.monthKey ? storedBreakdowns.months?.[m.monthKey] || null : null,
              configuredBankAccounts: bankAccounts,
            });
          }

          return cellOut;
        });

        // Special check: is this an empty spacer row?
        const isSpacer = !label && cells.every((c) => !c.formattedValue && !c.formula);

        list.push({
          sheetRow: r,
          ...rowMeta,
          lineKey: label ? `${tblPrefix}${label}` : "",
          label,
          labelBg,
          isBold,
          isSpacer,
          cells,
        });
      }
      return list;
    };

    const table1Rows = parseRowsForRange(2, 38);
    const table2Rows = parseRowsForRange(43, 76);

    const result = {
      success: true,
      clientName: resolvedClientName || clientName,
      clientSheetId: cleanId,
      currency: currencyRaw,
      currencySymbol,
      bankAccounts,
      monthCols,
      previousMonthColIdx,
      currentMonthColIdx,
      table1Rows,
      table2Rows,
      inputsReadMode: usedRelReads ? "relational" : "grid",
      showCashInPortal,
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
    isValidPayload: (p) => Boolean(p && p.success && Array.isArray(p.table1Rows) && Array.isArray(p.bankAccounts)),
    fetchFreshFn,
  });

  return cachedResult.data;
}

/**
 * Batch update cell values and notes with strict whitelist enforcement.
 */
export async function saveCashBatch({
  clientName,
  clientSheetId,
  updates = [], // [{ sheetRow, colIdx, colLetter, value }]
  cellNotes = [], // [{ sheetRow, colIdx, colLetter, note }]
  userEmail,
  automationCommanderSheetId,
  isAdmin = true,
  isSysAdmin = null,
  confirmFormulaOverride = false,
}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());

  const directRes = await saveCashBatchDirect({
    clientName,
    clientSheetId: cleanId,
    updates,
    cellNotes,
    isAdmin,
    isSysAdmin,
    confirmFormulaOverride,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    try {
      const cacheKey = `pma_cash_${cleanId}`;
      memoryCache.del(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey);
      await invalidatePmaClientCache(cleanId, directRes.masterSheetId || null, ["cash"]);
    } catch { }
    if (directRes.savedValuesCount > 0 || directRes.savedNotesCount > 0) {
      const changeSummary = [];
      if (directRes.savedValuesCount > 0) {
        changeSummary.push(`${directRes.savedValuesCount} cell${directRes.savedValuesCount > 1 ? "s" : ""}`);
      }
      if (directRes.savedNotesCount > 0) {
        changeSummary.push(`${directRes.savedNotesCount} note${directRes.savedNotesCount > 1 ? "s" : ""}`);
      }
      scheduleWaitUntil_(() =>
        logPmaActivity({
          userEmail: userEmail || "system",
          action: "UPDATE_CASH_CELLS",
          clientName: directRes.clientName || clientName || "Client",
          details: `Updated ${changeSummary.join(" and ")} on Cash tab`,
          automationCommanderSheetId,
        }),
        25
      );
    }
    return {
      success: true,
      savedValuesCount: directRes.savedValuesCount,
      savedNotesCount: directRes.savedNotesCount,
    };
  }

  const sheets = await getSheetsClient();

  let resolvedClientName = String(clientName || "").trim();
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanId,
    clientName: resolvedClientName && resolvedClientName !== "Client" ? resolvedClientName : "",
  }).catch(() => null);
  if (sbCtx?.clientName) {
    resolvedClientName = sbCtx.clientName;
  } else if (!resolvedClientName || resolvedClientName === "Client") {
    const lookedUp = await resolveClientNameBySheetId(sheets, cleanId).catch(() => "");
    if (lookedUp) resolvedClientName = lookedUp;
  }

  const validValueUpdates = [];
  for (const up of updates) {
    const rawRowNum = parseInt(up.sheetRow, 10);
    const rowNum = Number.isInteger(rawRowNum) ? rawRowNum : resolveCashRowKeyToNum(up.rowKey);
    const colIdx = up.colIdx !== undefined && up.colIdx !== null && up.colIdx !== "" ? parseInt(up.colIdx, 10) : colLetterToNum(up.colLetter) - 1;
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 500 || !Number.isInteger(colIdx) || colIdx < 0 || colIdx > 100) {
      continue;
    }
    const colLetter = colIdxToLetter(colIdx);

    if (!isCashCellEditable(rowNum, colIdx)) {
      console.warn(`[Cash Save] Skipped protected cell Cash!${colLetter}${rowNum}`);
      continue;
    }

    let cleanVal = sanitizeCashAdjustmentInput(String(up.value ?? "").trim());
    if (!isAdmin && typeof cleanVal === "string" && cleanVal.startsWith("=")) {
      const evaluated = evaluateSafeArithmetic(cleanVal);
      const resolved =
        typeof evaluated === "number" && isFinite(evaluated)
          ? Math.round(evaluated * 100) / 100
          : null;
      cleanVal = resolved !== null ? resolved : sanitizeFormulaInput(cleanVal.replace(/^=+/, ""));
    }
    validValueUpdates.push({
      range: `Cash!${colLetter}${rowNum}`,
      values: [[cleanVal]],
      rowNum,
      colIdx,
      colLetter,
      value: cleanVal,
    });
  }

  // Update notes if provided (allowed for any cell Col B onwards)
  // Execute structural/metadata spreadsheets.batchUpdate FIRST while the sheet is idle,
  // then write cell values SECOND so note updates never block behind Cash formula recalculation.
  const validNoteRequests = [];
  if (cellNotes && Array.isArray(cellNotes) && cellNotes.length > 0) {
    const gid = await getSheetGid(sheets, cleanId, "Cash");
    for (const cn of cellNotes) {
      const rawRowNum = parseInt(cn.sheetRow, 10);
      const rowNum = Number.isInteger(rawRowNum) ? rawRowNum : resolveCashRowKeyToNum(cn.rowKey);
      const colIdx = cn.colIdx !== undefined && cn.colIdx !== null && cn.colIdx !== "" ? parseInt(cn.colIdx, 10) : colLetterToNum(cn.colLetter) - 1;
      if (!Number.isInteger(rowNum) || rowNum < 2 || rowNum > 500 || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36) continue; // Skip out-of-bounds or column A

      validNoteRequests.push({
        updateCells: {
          range: {
            sheetId: gid,
            startRowIndex: rowNum - 1,
            endRowIndex: rowNum,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1,
          },
          rows: [{ values: [{ note: String(cn.note ?? "") }] }],
          fields: "note",
        },
      });
    }

    if (validNoteRequests.length > 0) {
      await withRetry(async () => {
        return await sheets.spreadsheets.batchUpdate({
          spreadsheetId: cleanId,
          _skipFormulaRecompute: validValueUpdates.length > 0,
          requestBody: {
            requests: validNoteRequests,
          },
        });
      });
    }
  }

  // Execute value batch update SECOND (defer downstream tab recomputes so response flushes promptly)
  if (validValueUpdates.length > 0) {
    await withRetry(async () => {
      return await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: cleanId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: validValueUpdates.map((v) => ({
            range: v.range,
            values: v.values,
          })),
        },
      });
    });

    // Clear stale stored bank breakdown if Row 36 was overwritten/cleared via raw batch save
    const row36Updates = validValueUpdates.filter((v) => v.rowNum === 36);
    if (row36Updates.length > 0 && resolvedClientName) {
      try {
        const hdrResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: cleanId,
            range: "Cash!A1:AK1",
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        const hdrRow = hdrResp.data?.values?.[0] || [];
        for (const u of row36Updates) {
          const parsedHdr = parseMonthHeader(String(hdrRow[u.colIdx] || "").trim());
          if (!parsedHdr) continue;
          const mKey = `${parsedHdr.year}-${String(parsedHdr.monthIdx + 1).padStart(2, "0")}`;
          await deleteClientCashBankBreakdownMonth({
            clientName: resolvedClientName,
            monthKey: mKey,
            updatedBy: userEmail || "System",
          }).catch(() => { });
        }
      } catch { }
    }
  }

  // Invalidate caches
  try {
    const sbCacheCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanId,
      clientName: resolvedClientName || "",
    }).catch(() => null);
    await invalidatePmaClientCache(cleanId, sbCacheCtx?.masterSheetId || null, ["cash"]);
  } catch { }

  // Log activity in background
  if (validValueUpdates.length > 0 || validNoteRequests.length > 0) {
    const changeSummary = [];
    if (validValueUpdates.length > 0) {
      changeSummary.push(`${validValueUpdates.length} cell${validValueUpdates.length > 1 ? "s" : ""}`);
    }
    if (validNoteRequests.length > 0) {
      changeSummary.push(`${validNoteRequests.length} note${validNoteRequests.length > 1 ? "s" : ""}`);
    }

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_CASH_CELLS",
        clientName: resolvedClientName || clientName || "Client",
        details: `Updated ${changeSummary.join(" and ")} on Cash tab`,
        automationCommanderSheetId,
      })
      , 25);
  }

  return {
    success: true,
    savedValuesCount: validValueUpdates.length,
    savedNotesCount: validNoteRequests.length,
  };
}

/**
 * Save or clear a per-bank-account breakdown and update Cash Row 36 for a month.
 */
export async function saveCashBankBreakdown({
  clientName,
  clientSheetId,
  monthKey,
  accounts = [],
  clear = false,
  userEmail,
  automationCommanderSheetId,
}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");
  const cleanMonth = String(monthKey || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanMonth)) {
    throw new Error("Invalid monthKey: expected YYYY-MM format.");
  }

  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());

  const directRes = await saveCashBankBreakdownDirect({
    clientName,
    clientSheetId: cleanId,
    monthKey: cleanMonth,
    accounts,
    clear,
    userEmail,
  });
  if (directRes?.handled) {
    try {
      const cacheKey = `pma_cash_${cleanId}`;
      memoryCache.del(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey);
      await invalidatePmaClientCache(cleanId, directRes.masterSheetId || null, ["cash", "dashboard", "views"]);
    } catch { }
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_CASH_BANK_BREAKDOWN",
        clientName: directRes.clientName || clientName || "Client",
        details: directRes.cleared
          ? `Cleared actual closing balance and bank breakdown for ${cleanMonth}`
          : `Updated actual closing balance (${directRes.total}) with ${(directRes.bankBreakdown?.accounts || []).length} bank account(s) for ${cleanMonth}`,
        automationCommanderSheetId,
      }),
      25
    );
    return {
      success: true,
      cleared: directRes.cleared,
      monthKey: directRes.monthKey,
      colIdx: directRes.colIdx,
      total: directRes.total,
      numericValue: directRes.numericValue,
      formattedValue: directRes.formattedValue,
      bankBreakdown: directRes.bankBreakdown,
    };
  }

  const sheets = await getSheetsClient();

  let resolvedClientName = String(clientName || "").trim();
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanId,
    clientName: resolvedClientName && resolvedClientName !== "Client" ? resolvedClientName : "",
  }).catch(() => null);
  if (sbCtx?.clientName) {
    resolvedClientName = sbCtx.clientName;
  } else if (!resolvedClientName || resolvedClientName === "Client") {
    const lookedUp = await resolveClientNameBySheetId(sheets, cleanId).catch(() => "");
    if (lookedUp) resolvedClientName = lookedUp;
  }

  // Server-side column resolution from Cash!A1:AK1 + currency from KeyInfo!B17
  const hdrResp = await withRetry(() =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanId,
      ranges: ["Cash!A1:AK1", "KeyInfo!B17"],
      valueRenderOption: "FORMATTED_VALUE",
    })
  );
  const hdrRow = hdrResp.data?.valueRanges?.[0]?.values?.[0] || [];
  const currencyRaw = String(hdrResp.data?.valueRanges?.[1]?.values?.[0]?.[0] || "GBP").trim().toUpperCase();
  const currencySymbol = currencyRaw === "USD" ? "$" : currencyRaw === "EUR" ? "€" : "£";

  let targetColIdx = -1;
  for (let c = 1; c <= 36 && c < hdrRow.length; c++) {
    const parsed = parseMonthHeader(String(hdrRow[c] || "").trim());
    if (!parsed) continue;
    const key = `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}`;
    if (key === cleanMonth) {
      targetColIdx = c;
      break;
    }
  }
  if (targetColIdx === -1) {
    throw new Error(`Could not locate month ${cleanMonth} in Cash headers.`);
  }
  const colLetter = colIdxToLetter(targetColIdx);
  const cellRange = `Cash!${colLetter}36`;

  const cleanAccounts = clear ? [] : sanitizeBreakdownAccounts(accounts);
  if (clear || cleanAccounts.length === 0) {
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: cleanId,
        range: cellRange,
        valueInputOption: "USER_ENTERED",
        _deferBackgroundRecompute: true,
        requestBody: { values: [[""]] },
      })
    );

    if (resolvedClientName) {
      await deleteClientCashBankBreakdownMonth({
        clientName: resolvedClientName,
        monthKey: cleanMonth,
        updatedBy: userEmail || "System",
      });
    }

    try {
      await invalidatePmaClientCache(cleanId, sbCtx?.masterSheetId || null, ["cash", "dashboard", "views"]);
    } catch { }

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_CASH_BANK_BREAKDOWN",
        clientName: resolvedClientName || clientName || "Client",
        details: `Cleared actual closing balance and bank breakdown for ${cleanMonth} (${cellRange})`,
        automationCommanderSheetId,
      }),
      25
    );

    return {
      success: true,
      cleared: true,
      monthKey: cleanMonth,
      colIdx: targetColIdx,
      total: null,
      numericValue: null,
      formattedValue: "",
      bankBreakdown: null,
    };
  }

  let isTransfersMode = false;
  let configuredBanks = [];
  if (sbCtx?.clientId && isSupabaseConfigured()) {
    try {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(sbCtx.clientId);
      isTransfersMode = String(tki?.tax_payment_method || "Standard")
        .trim()
        .toLowerCase()
        .startsWith("transfer");
      configuredBanks = [
        ...(Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []),
        ...(Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
          ? tki.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
          : []),
      ];
    } catch { }
  }
  const { resolveOperatingCashAccounts } = await import("../utils/cashflowHorizonAndBasisHelper.js");
  const splitRes = resolveOperatingCashAccounts(cleanAccounts, {
    isTransfersMode,
    configuredBankAccounts: configuredBanks,
  });
  const total = isTransfersMode ? splitRes.operatingTotal : splitRes.fullTotal;
  const sheetCellValue = buildRow36FormulaFromAccounts(splitRes.allAccounts, {
    excludeTaxReserve: isTransfersMode,
  });

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: cleanId,
      range: cellRange,
      valueInputOption: "USER_ENTERED",
      _deferBackgroundRecompute: true,
      requestBody: { values: [[sheetCellValue]] },
    })
  );

  const savedEntry = await saveClientCashBankBreakdownMonth({
    clientName: resolvedClientName || clientName || "Client",
    monthKey: cleanMonth,
    accounts: splitRes.allAccounts,
    total,
    source: "pma_cash_edit",
    basis: "manual",
    updatedBy: userEmail || "System",
  });

  try {
    await invalidatePmaClientCache(cleanId, sbCtx?.masterSheetId || null, ["cash", "dashboard", "views"]);
  } catch { }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "UPDATE_CASH_BANK_BREAKDOWN",
      clientName: resolvedClientName || clientName || "Client",
      details: `Updated actual closing balance (${total}) with ${cleanAccounts.length} bank account(s) for ${cleanMonth}`,
      automationCommanderSheetId,
    }),
    25
  );

  return {
    success: true,
    cleared: false,
    monthKey: cleanMonth,
    colIdx: targetColIdx,
    total,
    numericValue: total,
    formattedValue: universalFormatMoney(total, 0, currencySymbol, ","),
    bankBreakdown: {
      monthKey: cleanMonth,
      source: savedEntry.source,
      basis: savedEntry.basis,
      accounts: cleanAccounts,
      total,
      matchesCell: true,
      cellTotal: total,
      labelsInferred: false,
      updatedAt: savedEntry.updatedAt,
    },
  };
}

/**
 * Save or clear a single cell note
 */
export async function saveCashCellNote({
  clientName,
  clientSheetId,
  sheetRow,
  rowKey = null,
  colIdx,
  colLetter,
  lineKey = null,
  monthKey = null,
  note = "",
  userEmail,
  automationCommanderSheetId,
}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim());

  const directRes = await saveCashCellNoteDirect({
    clientName,
    clientSheetId: cleanId,
    sheetRow,
    rowKey,
    colIdx,
    colLetter,
    lineKey,
    monthKey,
    note,
  });
  if (directRes?.handled) {
    try {
      const cacheKey = `pma_cash_${cleanId}`;
      memoryCache.del(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey);
      await invalidatePmaClientCache(cleanId, directRes.masterSheetId || null, ["cash"]);
    } catch { }
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        action: "UPDATE_CASH_NOTE",
        clientName: directRes.clientName || clientName || "Client",
        details: `${directRes.note ? "Updated" : "Cleared"} note on Cash!${directRes.cellRef}`,
        automationCommanderSheetId,
      }).catch(() => { }),
      25
    );
    return {
      success: true,
      cellRef: directRes.cellRef,
      sheetRow: directRes.sheetRow,
      colIdx: directRes.colIdx,
      note: directRes.note,
    };
  }

  const rawRowNum = parseInt(sheetRow, 10);
  const rowNum = Number.isInteger(rawRowNum) ? rawRowNum : resolveCashRowKeyToNum(rowKey);
  const finalColIdx = colIdx !== undefined && colIdx !== null && colIdx !== "" ? parseInt(colIdx, 10) : colLetterToNum(colLetter) - 1;

  if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 100) {
    throw new Error("Invalid Cash row index: must be an integer between 1 and 100.");
  }
  if (!Number.isInteger(finalColIdx) || finalColIdx < 1 || finalColIdx > 40) {
    throw new Error("Notes can only be added between Column B and Column AO (column index 1 to 40).");
  }
  const finalColLetter = colIdxToLetter(finalColIdx);

  const sheets = await getSheetsClient();
  const gid = await getSheetGid(sheets, cleanId, "Cash");
  const cleanNote = String(note ?? "");

  await withRetry(async () => {
    return await sheets.spreadsheets.batchUpdate({
      spreadsheetId: cleanId,
      requestBody: {
        requests: [
          {
            updateCells: {
              range: {
                sheetId: gid,
                startRowIndex: rowNum - 1,
                endRowIndex: rowNum,
                startColumnIndex: finalColIdx,
                endColumnIndex: finalColIdx + 1,
              },
              rows: [{ values: [{ note: cleanNote }] }],
              fields: "note",
            },
          },
        ],
      },
    });
  });

  // Invalidate caches
  try {
    const sbNoteCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);
    await invalidatePmaClientCache(cleanId, sbNoteCtx?.masterSheetId || null, ["cash"]);
  } catch { }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "UPDATE_CASH_NOTE",
      clientName: clientName || "Client",
      details: `${cleanNote ? "Updated" : "Cleared"} note on Cash!${finalColLetter}${rowNum}`,
      automationCommanderSheetId,
    }).catch(() => { })
    , 25);

  return {
    success: true,
    cellRef: `${finalColLetter}${rowNum}`,
    sheetRow: rowNum,
    colIdx: finalColIdx,
    note: cleanNote,
  };
}
