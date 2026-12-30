/**
 * ============================================================================
 * VAT SERVICE
 * ============================================================================
 * Reads VAT calculations from Client Sheet "VAT" tab (A1:AX29) and VAT settings
 * from "KeyInfo" (B6: VAT quarters, B8: VAT payment scheme, C4:D5: currency):
 * - Accrual scheme: Rows 3-15 (Confirmed only: 3-8, Total: 10-15)
 * - Cash scheme: Rows 17-29 (Confirmed only: 17-22, Total: 24-29)
 * - Computes 3-month "VAT return totals" per section across the full 36-month
 *   horizon (spanning financial year boundaries when VAT quarters straddle FYs).
 * ============================================================================
 */

import { getSheetsClient, withRetry, extractSheetIdFromUrl, colLetterToNum } from "./sheetsClient.js";
import { unwrapSheetId } from "./userPermissions.js";
import { resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import { updatePerformanceInputCellDirect } from "./relationalWorkspaceService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalFinancialGrids,
  loadRelationalKeyInfoContext,
  sliceFinancialTabValues,
} from "./relationalFinancialViewHelper.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { invalidateClientMetricSeriesCache } from "./metricSeriesService.js";
import { normalizeCorpTaxConfig } from "../utils/corpTaxCalcHelper.js";
import { computeTaxesKpiSummary, buildHmrcPaymentSchedule } from "../utils/taxesKpiHelper.js";
import { deriveCalendarFyLabelFromEndYm, resolveCalendarFyLabel, isInternalFySlotLabel } from "../utils/fyLabelHelper.js";
import { loadClientTaxBillsSchedule, computeTaxPotAdequacySummary } from "./taxBillsService.js";
import { loadClientTaxPotTransfers } from "./taxTransfersService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { resolveOperatingCashAccounts, formatPulseMonthYm } from "../utils/cashflowHorizonAndBasisHelper.js";

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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

export function parseMonthYearHeader(label) {
  if (label === null || label === undefined || label === "") return null;
  if (typeof label === "number" && label > 20000 && label < 100000) {
    const d = new Date(Math.round((label - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime())) {
      const m = d.getUTCMonth();
      const y = d.getUTCFullYear();
      return { monthIdx: m, year: y, label: `${SHORT_MONTHS[m]} ${String(y).slice(-2)}` };
    }
  }
  const s = String(label).trim();
  if (!s) return null;

  // e.g. "Apr 26", "Apr '26", "Apr-26", "Sept 2026"
  const m1 = s.match(/^([A-Za-z]{3,9})[\s\-']*(\d{2,4})$/);
  if (m1) {
    const monthIdx = MONTH_NAMES.indexOf(m1[1].toLowerCase().slice(0, 3));
    if (monthIdx !== -1) {
      let year = parseInt(m1[2], 10);
      if (year < 100) year += 2000;
      return { monthIdx, year, label: `${SHORT_MONTHS[monthIdx]} ${String(year).slice(-2)}` };
    }
  }

  // ISO YYYY-MM-DD
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    const year = parseInt(iso[1], 10);
    const monthIdx = parseInt(iso[2], 10) - 1;
    if (monthIdx >= 0 && monthIdx <= 11) {
      return { monthIdx, year, label: `${SHORT_MONTHS[monthIdx]} ${String(year).slice(-2)}` };
    }
  }

  // DD/MM/YYYY
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slash) {
    let year = parseInt(slash[3], 10);
    if (year < 100) year += 2000;
    const monthIdx = parseInt(slash[2], 10) - 1;
    if (monthIdx >= 0 && monthIdx <= 11) {
      return { monthIdx, year, label: `${SHORT_MONTHS[monthIdx]} ${String(year).slice(-2)}` };
    }
  }

  return null;
}

/**
 * Derive quarter modulo (0, 1, or 2) from KeyInfo!B6 ("VAT quarters").
 * - "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec" -> 0 (months 0,3,6,9 start quarters)
 * - "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan" -> 1 (months 1,4,7,10 start quarters)
 * - "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb" -> 2 (months 2,5,8,11 start quarters)
 */
export function getVatQuarterMod(vatQuartersStr) {
  const s = String(vatQuartersStr || "").trim().toLowerCase();
  if (!s) return 0;
  const firstMonthMatch = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/);
  if (!firstMonthMatch) return 0;
  const idx = MONTH_NAMES.indexOf(firstMonthMatch[1]);
  return idx >= 0 ? idx % 3 : 0;
}

export function formatPeriodLabel(periodStartAbs) {
  const periodEndAbs = periodStartAbs + 2;
  const startYear = Math.floor(periodStartAbs / 12);
  const startMonth = ((periodStartAbs % 12) + 12) % 12;
  const endYear = Math.floor(periodEndAbs / 12);
  const endMonth = ((periodEndAbs % 12) + 12) % 12;
  const startYr2 = String(startYear).slice(-2);
  const endYr2 = String(endYear).slice(-2);
  if (startYear === endYear) {
    return `${SHORT_MONTHS[startMonth]}–${SHORT_MONTHS[endMonth]} ${endYr2}`;
  }
  return `${SHORT_MONTHS[startMonth]} ${startYr2}–${SHORT_MONTHS[endMonth]} ${endYr2}`;
}

function parseNumericCell(unformattedVal, formattedVal) {
  const fStr = formattedVal !== undefined && formattedVal !== null ? String(formattedVal).trim() : "";
  if (fStr.startsWith("#")) {
    return { num: 0, isError: true, rawDisplay: fStr };
  }
  if (typeof unformattedVal === "number" && !isNaN(unformattedVal)) {
    return { num: unformattedVal, isError: false, rawDisplay: fStr };
  }
  const uStr = unformattedVal !== undefined && unformattedVal !== null ? String(unformattedVal).trim() : "";
  const candidate = uStr || fStr;
  if (!candidate || candidate === "-" || candidate === "£-" || candidate === "$-" || candidate === "€-") {
    return { num: 0, isError: false, rawDisplay: fStr };
  }
  const isNeg = (candidate.startsWith("(") && candidate.endsWith(")")) || candidate.startsWith("-");
  const cleaned = candidate.replace(/[£$€,\s()]/g, "");
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) {
    return { num: 0, isError: false, rawDisplay: fStr };
  }
  return { num: isNeg ? -Math.abs(parsed) : parsed, isError: false, rawDisplay: fStr };
}

function parsePercentCell(unformattedVal, formattedVal) {
  const fStr = formattedVal !== undefined && formattedVal !== null ? String(formattedVal).trim() : "";
  if (fStr.startsWith("#")) {
    return { num: 0, isError: true, rawDisplay: fStr };
  }
  if (typeof unformattedVal === "number" && !Number.isNaN(unformattedVal)) {
    return { num: unformattedVal, isError: false, rawDisplay: fStr };
  }
  const uStr = unformattedVal !== undefined && unformattedVal !== null ? String(unformattedVal).trim() : "";
  const candidate = uStr || fStr;
  if (!candidate || candidate === "-") {
    return { num: 0, isError: false, rawDisplay: fStr };
  }
  const hasPct = candidate.includes("%");
  const isNeg = (candidate.startsWith("(") && candidate.endsWith(")")) || candidate.startsWith("-");
  const cleaned = candidate.replace(/[%,\s()]/g, "");
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) {
    return { num: 0, isError: false, rawDisplay: fStr };
  }
  const signed = isNeg ? -Math.abs(parsed) : parsed;
  return { num: hasPct ? signed / 100 : signed, isError: false, rawDisplay: fStr };
}

function buildCorpTaxSectionPayload({
  sectionKey,
  title,
  rateSheetRow,
  rowSpecs,
  perfFormattedRows,
  perfUnformattedRows,
  fyConfigs,
}) {
  const rateOffset = rateSheetRow - 55;
  const fRateRow = perfFormattedRows[rateOffset] || [];
  const uRateRow = perfUnformattedRows[rateOffset] || [];

  const ratesByFy = {};
  fyConfigs.forEach((fy) => {
    const rateColIdx = fy.monthCols?.[0]?.colIdx ?? (fy.index === 0 ? 6 : fy.index === 1 ? 21 : 36);
    const parsedRate = parsePercentCell(uRateRow[rateColIdx - 6], fRateRow[rateColIdx]);
    ratesByFy[fy.id] = {
      decimal: parsedRate.num,
      pct: parsedRate.isError ? null : Math.round(parsedRate.num * 10000) / 100,
      rawDisplay: parsedRate.rawDisplay,
      colLetter: colIdxToLetter(rateColIdx),
      isError: parsedRate.isError,
    };
  });

  const rows = rowSpecs.map((spec) => {
    const rowOffset = spec.sheetRow - 55;
    const fRow = perfFormattedRows[rowOffset] || [];
    const uRow = perfUnformattedRows[rowOffset] || [];
    const label = String(fRow[0] || "").trim() || spec.defaultLabel;
    const valueType = spec.valueType || "currency";
    const parseFn = valueType === "percent" ? parsePercentCell : parseNumericCell;

    const fyData = {};
    fyConfigs.forEach((fy) => {
      const months = fy.monthCols.map((m) => {
        if (spec.fyTotalOnly) {
          return {
            colIdx: m.colIdx,
            colLetter: m.colLetter,
            label: m.label,
            value: null,
            isBlank: true,
            isError: false,
            rawDisplay: "",
          };
        }
        const fVal = fRow[m.colIdx];
        const uVal = uRow[m.colIdx - 6];
        const parsed = parseFn(uVal, fVal);
        return {
          colIdx: m.colIdx,
          colLetter: m.colLetter,
          label: m.label,
          value: parsed.num,
          isError: parsed.isError,
          rawDisplay: parsed.rawDisplay,
        };
      });

      const fTotalVal = fRow[fy.totalCol];
      const uTotalVal = uRow[fy.totalCol - 6];
      const parsedTotal = parseFn(uTotalVal, fTotalVal);
      const isBlankTotal =
        (uTotalVal === undefined || uTotalVal === "" || uTotalVal === null) &&
        (fTotalVal === undefined || fTotalVal === "" || fTotalVal === null);
      const fyTotalValue =
        !spec.fyTotalOnly && valueType === "currency" && isBlankTotal && !parsedTotal.isError
          ? months.reduce((acc, item) => acc + (typeof item.value === "number" ? item.value : 0), 0)
          : parsedTotal.num;

      fyData[fy.id] = {
        months,
        total: fyTotalValue,
        isError: parsedTotal.isError,
        rawDisplay: parsedTotal.rawDisplay,
      };
    });

    return {
      sheetRow: spec.sheetRow,
      label,
      valueType,
      fyTotalOnly: Boolean(spec.fyTotalOnly),
      isHighlight: Boolean(spec.isHighlight),
      isDifferenceRow: Boolean(spec.isDifferenceRow),
      fyData,
    };
  });

  return {
    key: sectionKey,
    title,
    rateRow: rateSheetRow,
    ratesByFy,
    rows,
  };
}

function buildSectionPayload({
  sectionKey,
  headerRowIdx,
  lineRowIndices,
  totalRowIdx,
  defaultHeaderTitle,
  defaultLineLabels,
  formattedRows,
  unformattedRows,
  fyConfigs,
  allMonths,
  quarterMod,
}) {
  const title = String(formattedRows[headerRowIdx]?.[0] || "").trim() || defaultHeaderTitle;

  const extractRowValues = (rowIdx, defaultLabel, isTotalRow = false) => {
    const fRow = formattedRows[rowIdx] || [];
    // unformattedRows starts at G4 (row 4 = idx 0, col G = idx 0 -> colIdx - 6)
    const uRowIdx = rowIdx - 3;
    const uRow = uRowIdx >= 0 ? (unformattedRows[uRowIdx] || []) : [];
    const label = String(fRow[0] || "").trim() || defaultLabel;

    const byGlobalMonth = allMonths.map((m) => {
      const fVal = fRow[m.colIdx];
      const uVal = uRow[m.colIdx - 6];
      return parseNumericCell(uVal, fVal);
    });

    const fyData = {};
    fyConfigs.forEach((fy) => {
      const months = fy.monthCols.map((m) => {
        const parsed = byGlobalMonth[m.globalIdx] || { num: 0, isError: false, rawDisplay: "" };
        return {
          colIdx: m.colIdx,
          colLetter: m.colLetter,
          label: m.label,
          value: parsed.num,
          isError: parsed.isError,
          rawDisplay: parsed.rawDisplay,
        };
      });

      const fTotalVal = fRow[fy.totalCol];
      const uTotalVal = uRow[fy.totalCol - 6];
      const parsedTotal = parseNumericCell(uTotalVal, fTotalVal);
      // Fallback to sum of 12 months if sheet total cell is blank
      const fyTotalValue =
        (uTotalVal === undefined || uTotalVal === "" || uTotalVal === null) && !parsedTotal.isError
          ? months.reduce((acc, item) => acc + item.value, 0)
          : parsedTotal.num;

      fyData[fy.id] = {
        months,
        total: fyTotalValue,
        isError: parsedTotal.isError,
      };
    });

    return {
      sheetRow: rowIdx + 1,
      label,
      isTotalRow,
      byGlobalMonth,
      fyData,
    };
  };

  const rows = [
    ...lineRowIndices.map((rIdx, i) => extractRowValues(rIdx, defaultLineLabels[i], false)),
    extractRowValues(totalRowIdx, "VAT owed to HMRC", true),
  ];

  const hmrcRow = rows[rows.length - 1];

  // Build 3-month VAT return totals per FY, summing all 3 months across FY boundaries
  const vatReturnTotalsByFy = {};
  fyConfigs.forEach((fy) => {
    const fyMonths = allMonths.filter((m) => m.fyIdx === fy.index);
    const groups = [];
    for (const m of fyMonths) {
      if (m.absMonth === null || m.absMonth === undefined) {
        groups.push({
          key: `m_${m.globalIdx}`,
          periodLabel: m.label,
          colSpan: 1,
          total: hmrcRow.byGlobalMonth[m.globalIdx]?.num || 0,
          includedCount: 1,
          includedMonths: [m.label],
          isAlignedFullQuarter: false,
        });
        continue;
      }

      const monthMod = ((m.monthIdx - quarterMod) % 3 + 3) % 3;
      const periodStartAbs = m.absMonth - monthMod;
      const periodEndAbs = periodStartAbs + 2;

      const last = groups[groups.length - 1];
      if (last && last.periodStartAbs === periodStartAbs) {
        last.colSpan += 1;
      } else {
        const matchingMonths = allMonths.filter(
          (am) => am.absMonth !== null && am.absMonth >= periodStartAbs && am.absMonth <= periodEndAbs
        );
        const total = matchingMonths.reduce(
          (sum, am) => sum + (hmrcRow.byGlobalMonth[am.globalIdx]?.num || 0),
          0
        );
        groups.push({
          key: `p_${periodStartAbs}`,
          periodStartAbs,
          periodEndAbs,
          periodLabel: formatPeriodLabel(periodStartAbs),
          colSpan: 1,
          total,
          includedCount: matchingMonths.length,
          includedMonths: matchingMonths.map((am) => am.label),
          isCrossFyBoundary: matchingMonths.some((am) => am.fyIdx !== fy.index),
        });
      }
    }

    const isFullyAlignedFy = groups.length === 4 && groups.every((g) => g.colSpan === 3 && g.includedCount === 3);
    const fyReturnSum = isFullyAlignedFy ? groups.reduce((acc, g) => acc + g.total, 0) : null;

    vatReturnTotalsByFy[fy.id] = {
      groups,
      isFullyAlignedFy,
      fyReturnSum,
    };
  });

  return {
    key: sectionKey,
    title,
    rows: rows.map(({ byGlobalMonth, ...rest }) => rest),
    vatReturnTotalsByFy,
  };
}

/**
 * Fetch and parse VAT tab data + VAT settings for a client.
 */
export async function fetchVatData(clientName, clientSheetId, bypassCache = false, options = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");

  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKey = `pma_vat_${cleanClientId}`;

  const cachedResult = await resolvePortalCache({
    cacheKey,
    bypassCache: Boolean(bypassCache),
    minBypassAgeMs: options?.minBypassAgeMs || 0,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (p) =>
      Boolean(
        p &&
        p.success &&
        Array.isArray(p.sections) &&
        Array.isArray(p.otherSections) &&
        p.corpTax &&
        Array.isArray(p.corpTax.sections) &&
        p.corpTax.unifiedByFy &&
        typeof p.corpTax.unifiedByFy === "object" &&
        Array.isArray(p.fyConfigs) &&
        Boolean(p.kpiSummary) &&
        Boolean(p.kpiSummary.nextMonthForecastTransfer) &&
        Boolean(p.kpiSummary.upcomingHmrcPayments12m) &&
        !(p.kpiSummary?.nextCorpTaxPayment?.periodLabel && /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(p.kpiSummary.nextCorpTaxPayment.periodLabel))) &&
        !(p.paymentSchedule || []).some((r) => /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(r?.periodLabel || ""))) &&
        !(p.taxBills?.corpTaxBills || []).some((b) => /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(b?.periodLabel || ""))) &&
        !(p.fyConfigs || []).some((f) => isInternalFySlotLabel(f?.label)) &&
        (!p.isTransfersMode || !p.taxPotSummary?.adequacy || p.taxPotSummary.adequacy.adequacySchemaVersion === 3) &&
        Array.isArray(p.paymentSchedule) &&
        p.paymentScheduleHorizonMonths === 18 &&
        typeof p.showTaxesInPortal === "boolean"
      ),
    fetchFreshFn: async () => {
      const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: cleanClientId, clientName }).catch(() => null);
      const forceMode =
        options?._forceFinancialsReadMode === "grid" || options?._forceFinancialsReadMode === "relational"
          ? options._forceFinancialsReadMode
          : null;
      const isPureRel = Boolean(
        sbCtx?.phase9CalcMode === "pure_relational" ||
        sbCtx?.gridStorageRetired === true ||
        forceMode === "relational"
      );
      const useRelReads = isPureRel || canUseRelationalFinancialViewReads(sbCtx, forceMode);

      let formattedRows = [];
      let keyInfoB6B8 = [];
      let currencyRows = [];
      let perfFormattedRows = [];
      let unformattedRows = [];
      let perfUnformattedRows = [];
      let cashHdrRow = [];
      let cashTaxRows = [];
      let usedRel = false;

      let taxBillsPromise = null;
      let bankBdPromise = null;
      let kiCtx = null;

      if (useRelReads && sbCtx?.clientId) {
        taxBillsPromise = loadClientTaxBillsSchedule({
          clientId: sbCtx.clientId,
          clientName: sbCtx.clientName || clientName || "",
          clientSheetId: cleanClientId,
          bypassSeriesCache: Boolean(bypassCache),
        }).catch(() => null);
        bankBdPromise = getClientCashBankBreakdowns(sbCtx.clientName || clientName || "").catch(() => null);
        const { bundle, tabs } = await loadRelationalFinancialGrids(sbCtx, ["VAT", "Performance", "Cash"]);
        if ((tabs.VAT && tabs.Performance) || isPureRel) {
          kiCtx = await loadRelationalKeyInfoContext(sbCtx, { preloadedFinBundle: bundle });
          usedRel = true;
          if (tabs.Cash) {
            cashHdrRow = sliceFinancialTabValues(tabs.Cash, "Cash", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 36, formatted: true })[0] || [];
            cashTaxRows = sliceFinancialTabValues(tabs.Cash, "Cash", { startRow0: 18, endRow0: 21, startCol0: 0, endCol0: 36, formatted: false }) || [];
          }
          formattedRows = tabs.VAT
            ? sliceFinancialTabValues(tabs.VAT, "VAT", { startRow0: 0, endRow0: 28, startCol0: 0, endCol0: 49, formatted: true })
            : [];
          unformattedRows = tabs.VAT
            ? sliceFinancialTabValues(tabs.VAT, "VAT", { startRow0: 3, endRow0: 28, startCol0: 6, endCol0: 49, formatted: false })
            : [];
          if (isPureRel && (!formattedRows[0] || !formattedRows[0].slice(6).some((v) => String(v || "").trim()))) {
            const tki = kiCtx?.tki || (await loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null));
            const fyMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
            if (fyMonths.length > 0) {
              while (formattedRows.length < 29) formattedRows.push([]);
              // bridge-36m-only: synthesizes 3-FY Google Sheet Bridge VAT headers (G/V/AK)
              const fyStarts = [6, 21, 36];
              const fyTotals = [19, 34, 49];
              for (let f = 0; f < 3; f++) {
                const endMo = fyMonths[f * 12 + 11];
                const fyLbl = deriveCalendarFyLabelFromEndYm(endMo?.ym || endMo, `FY${f + 1}`);
                formattedRows[0][fyTotals[f]] = `${fyLbl} total`;
                for (let j = 0; j < 12; j++) {
                  const lbl = String(fyMonths[f * 12 + j]?.label || "").trim();
                  if (lbl) formattedRows[0][fyStarts[f] + j] = lbl;
                }
              }
            }
          }
          perfFormattedRows = tabs.Performance
            ? sliceFinancialTabValues(tabs.Performance, "Performance", { startRow0: 54, endRow0: 82, startCol0: 0, endCol0: 49, formatted: true })
            : [];
          perfUnformattedRows = tabs.Performance
            ? sliceFinancialTabValues(tabs.Performance, "Performance", { startRow0: 54, endRow0: 82, startCol0: 6, endCol0: 49, formatted: false })
            : [];
          keyInfoB6B8 = [[kiCtx.vatQuarters], [], [kiCtx.vatScheme]];
          currencyRows = [
            ["Tracker currency", kiCtx.currencySymbol],
            ["Thous. separator", kiCtx.thousandsSeparator],
          ];
        }
      }

      if (!usedRel) {
        const sheets = await getSheetsClient();

        const [formattedRes, unformattedRes] = await Promise.all([
          withRetry(async () => {
            return await sheets.spreadsheets.values.batchGet({
              spreadsheetId: cleanClientId,
              ranges: [
                "VAT!A1:AX29",
                "KeyInfo!B6:B8",
                "KeyInfo!C4:D5",
                "Performance!A55:AX83",
              ],
              valueRenderOption: "FORMATTED_VALUE",
            });
          }),
          withRetry(async () => {
            return await sheets.spreadsheets.values.batchGet({
              spreadsheetId: cleanClientId,
              ranges: [
                "VAT!G4:AX29",
                "Performance!G55:AX83",
              ],
              valueRenderOption: "UNFORMATTED_VALUE",
            });
          }),
        ]);

        const fRanges = formattedRes.data.valueRanges || [];
        formattedRows = fRanges[0]?.values || [];
        keyInfoB6B8 = fRanges[1]?.values || [];
        currencyRows = fRanges[2]?.values || [];
        perfFormattedRows = fRanges[3]?.values || [];
        const uRanges = unformattedRes.data.valueRanges || [];
        unformattedRows = uRanges[0]?.values || [];
        perfUnformattedRows = uRanges[1]?.values || [];
      }

      if (!formattedRows.length) {
        throw new Error("VAT data could not be found for this client.");
      }

      const vatQuarters = String(keyInfoB6B8[0]?.[0] || "").trim() || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec";
      const rawScheme = String(keyInfoB6B8[2]?.[0] || "").trim();
      const vatScheme = rawScheme.toLowerCase().includes("cash") ? "Cash" : "Accrual";
      const quarterMod = getVatQuarterMod(vatQuarters);

      const rawCurrencySymbol = String(
        currencyRows?.[0]?.[1] ||
        (currencyRows?.[0]?.[0] && currencyRows?.[0]?.[0] !== "Tracker currency" ? currencyRows?.[0]?.[0] : "") ||
        "£"
      ).trim() || "£";
      let currencySymbol = rawCurrencySymbol;
      if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
      else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
      else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";

      const rawThousandsSeparator = String(
        currencyRows?.[1]?.[1] ||
        (currencyRows?.[1]?.[0] && currencyRows?.[1]?.[0] !== "Thous. separator" ? currencyRows?.[1]?.[0] : "") ||
        ""
      ).trim();
      const thousandsSeparator = rawThousandsSeparator || (currencySymbol === "€" ? "." : ",");

      const row1 = formattedRows[0] || [];
      const fyDefs = [
        { index: 0, id: "fy1", startCol: 6, count: 12, totalCol: 19 },
        { index: 1, id: "fy2", startCol: 21, count: 12, totalCol: 34 },
        { index: 2, id: "fy3", startCol: 36, count: 12, totalCol: 49 },
      ];

      const now = new Date();
      let defaultFyIndex = 0;
      let prevAbsMonth = null;
      const allMonths = [];

      const fyConfigs = fyDefs.map((def, fIdx) => {
        const rawTotalHeader = String(row1[def.totalCol] || "").trim();
        const monthCols = [];

        for (let j = 0; j < def.count; j++) {
          const colIdx = def.startCol + j;
          const rawHdr = String(row1[colIdx] || "").trim();
          const colLetter = colIdxToLetter(colIdx);
          let parsed = parseMonthYearHeader(rawHdr);

          if (!parsed && prevAbsMonth !== null) {
            const inferredAbs = prevAbsMonth + 1;
            const y = Math.floor(inferredAbs / 12);
            const m = ((inferredAbs % 12) + 12) % 12;
            parsed = { monthIdx: m, year: y, label: `${SHORT_MONTHS[m]} ${String(y).slice(-2)}` };
          }

          const absMonth = parsed ? parsed.year * 12 + parsed.monthIdx : null;
          if (absMonth !== null) {
            prevAbsMonth = absMonth;
            const mDate = new Date(parsed.year, parsed.monthIdx, 1);
            const mEnd = new Date(parsed.year, parsed.monthIdx + 1, 0, 23, 59, 59);
            if (now >= mDate && now <= mEnd) {
              defaultFyIndex = fIdx;
            }
          }

          const globalIdx = allMonths.length;
          const mObj = {
            globalIdx,
            fyIdx: fIdx,
            colIdx,
            colLetter,
            label: parsed?.label || rawHdr || `M${j + 1}`,
            year: parsed?.year ?? null,
            monthIdx: parsed?.monthIdx ?? null,
            absMonth,
          };
          allMonths.push(mObj);
          monthCols.push(mObj);
        }

        const firstMo = monthCols[0];
        const fyStartYm =
          firstMo && Number.isInteger(firstMo.year) && Number.isInteger(firstMo.monthIdx)
            ? `${firstMo.year}-${String(firstMo.monthIdx + 1).padStart(2, "0")}`
            : "";
        const fyLabel = resolveCalendarFyLabel({
          rawHeader: rawTotalHeader,
          months: monthCols,
          fyStartYm,
          fallback: `FY${fIdx + 1}`,
        });
        const totalHeaderLabel =
          rawTotalHeader && !isInternalFySlotLabel(rawTotalHeader)
            ? rawTotalHeader
            : `${fyLabel} total`;

        return {
          index: def.index,
          id: def.id,
          fyStartYm,
          label: fyLabel,
          totalHeaderLabel,
          totalCol: def.totalCol,
          totalColLetter: colIdxToLetter(def.totalCol),
          monthCols,
        };
      });

      const isCash = vatScheme === "Cash";
      const cashSections = [
        {
          ...buildSectionPayload({
            sectionKey: "confirmed",
            headerRowIdx: 16, // Row 17
            lineRowIndices: [17, 18, 19, 20], // Rows 18-21
            totalRowIdx: 21, // Row 22
            defaultHeaderTitle: "VAT - confirmed only (cash)",
            defaultLineLabels: [
              "Input VAT on contractors",
              "Input VAT on other expenses",
              "Input VAT on confirmed 3P invoices",
              "Output VAT on confirmed invoices",
            ],
            formattedRows,
            unformattedRows,
            fyConfigs,
            allMonths,
            quarterMod,
          }),
          scheme: "Cash",
        },
        {
          ...buildSectionPayload({
            sectionKey: "total",
            headerRowIdx: 23, // Row 24
            lineRowIndices: [24, 25, 26, 27], // Rows 25-28
            totalRowIdx: 28, // Row 29
            defaultHeaderTitle: "VAT - total (cash)",
            defaultLineLabels: [
              "Input VAT on contractors",
              "Input VAT on other expenses",
              "Input VAT on total 3P invoices",
              "Output VAT on total invoices",
            ],
            formattedRows,
            unformattedRows,
            fyConfigs,
            allMonths,
            quarterMod,
          }),
          scheme: "Cash",
        },
      ];

      const accrualSections = [
        {
          ...buildSectionPayload({
            sectionKey: "confirmed",
            headerRowIdx: 2, // Row 3
            lineRowIndices: [3, 4, 5, 6], // Rows 4-7
            totalRowIdx: 7, // Row 8
            defaultHeaderTitle: "VAT - confirmed only (accrual)",
            defaultLineLabels: [
              "Input VAT on contractors",
              "Input VAT on other expenses",
              "Input VAT on confirmed 3P invoices",
              "Output VAT on confirmed invoices",
            ],
            formattedRows,
            unformattedRows,
            fyConfigs,
            allMonths,
            quarterMod,
          }),
          scheme: "Accrual",
        },
        {
          ...buildSectionPayload({
            sectionKey: "total",
            headerRowIdx: 9, // Row 10
            lineRowIndices: [10, 11, 12, 13], // Rows 11-14
            totalRowIdx: 14, // Row 15
            defaultHeaderTitle: "VAT - total (accrual)",
            defaultLineLabels: [
              "Input VAT on contractors",
              "Input VAT on other expenses",
              "Input VAT on total 3P invoices",
              "Output VAT on total invoices",
            ],
            formattedRows,
            unformattedRows,
            fyConfigs,
            allMonths,
            quarterMod,
          }),
          scheme: "Accrual",
        },
      ];

      const sections = isCash ? cashSections : accrualSections;
      const otherScheme = isCash ? "Accrual" : "Cash";
      const otherSections = isCash ? accrualSections : cashSections;

      const corpTaxSections = [
        buildCorpTaxSectionPayload({
          sectionKey: "cashflow",
          title: "Calculations for cashflow",
          rateSheetRow: 55,
          rowSpecs: [
            { sheetRow: 57, defaultLabel: "Op. profit excl dividends as salary", valueType: "currency" },
            { sheetRow: 58, defaultLabel: "Corporation tax", valueType: "currency", isHighlight: true },
            { sheetRow: 60, defaultLabel: "Retained profit INCL dividends", valueType: "currency" },
            { sheetRow: 63, defaultLabel: "Corp tax excl pipeline", valueType: "currency", isHighlight: true },
            { sheetRow: 66, defaultLabel: "Actual corp tax due on FY amt:", valueType: "currency", fyTotalOnly: true },
            { sheetRow: 67, defaultLabel: "Difference:", valueType: "currency", fyTotalOnly: true, isDifferenceRow: true },
          ],
          perfFormattedRows,
          perfUnformattedRows,
          fyConfigs,
        }),
        buildCorpTaxSectionPayload({
          sectionKey: "actual",
          title: "Calculations for actual liability",
          rateSheetRow: 72,
          rowSpecs: [
            { sheetRow: 74, defaultLabel: "Op. profit EXCL dividends as salary", valueType: "currency" },
            { sheetRow: 75, defaultLabel: "Corporation tax at actual rate", valueType: "currency", isHighlight: true },
            { sheetRow: 77, defaultLabel: "Retained / net profit EXCL dividends", valueType: "currency" },
            { sheetRow: 78, defaultLabel: "Retained / net profit %", valueType: "percent" },
            { sheetRow: 80, defaultLabel: "Retained / net profit INCL dividends", valueType: "currency" },
            { sheetRow: 81, defaultLabel: "Retained / net profit %", valueType: "percent" },
            { sheetRow: 83, defaultLabel: "Op. profit EXCL dividends as salary %", valueType: "percent" },
          ],
          perfFormattedRows,
          perfUnformattedRows,
          fyConfigs,
        }),
      ];

      const [taxBillsData, tkiForPot, bankBd] = sbCtx?.clientId
        ? await Promise.all([
            taxBillsPromise ||
              loadClientTaxBillsSchedule({
                clientId: sbCtx.clientId,
                clientName: sbCtx.clientName || clientName || "",
                clientSheetId: cleanClientId,
                bypassSeriesCache: Boolean(bypassCache),
              }).catch(() => null),
            kiCtx?.tki
              ? Promise.resolve(kiCtx.tki)
              : loadTenantKeyInfo(sbCtx.clientId, { bypassCache: Boolean(bypassCache), includeConnectorState: false }).catch(() => null),
            bankBdPromise || getClientCashBankBreakdowns(sbCtx.clientName || clientName || "").catch(() => null),
          ])
        : [null, null, null];

      const isTransfersModeFlag = Boolean(
        taxBillsData?.isTransfersMode ??
        String(tkiForPot?.tax_payment_method || "Standard").trim().toLowerCase().startsWith("transfer")
      );
      const normPotKey_ = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      const configuredTaxReserveAccounts = (
        Array.isArray(tkiForPot?.key_info_extra?.trackedTaxReserveAccounts)
          ? tkiForPot.key_info_extra.trackedTaxReserveAccounts
          : []
      )
        .filter((a) => a?.name && String(a.name).trim())
        .map((a) => ({
          name: String(a.name).trim(),
          id: String(a.id || a.accountId || "").trim(),
        }));
      const configuredBanksForPot = [
        ...(Array.isArray(tkiForPot?.bank_account_details) ? tkiForPot.bank_account_details : []),
        ...configuredTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" })),
      ];
      const bdMonths = bankBd?.months && typeof bankBd.months === "object"
        ? Object.keys(bankBd.months).sort()
        : [];
      const latestBdYm = bdMonths.length > 0 ? bdMonths[bdMonths.length - 1] : "";
      const latestBdAccounts = latestBdYm ? (bankBd.months[latestBdYm]?.accounts || []) : [];
      const potSplit = resolveOperatingCashAccounts(latestBdAccounts, {
        isTransfersMode: isTransfersModeFlag,
        configuredBankAccounts: configuredBanksForPot,
      });
      const savedTaxReserveRows = potSplit.allAccounts.filter((a) => a.accountRole === "tax_reserve");
      const hasSavedTaxReserveBalance = savedTaxReserveRows.length > 0;
      const mergedTaxAccounts = [];
      const seenTaxIds = new Set();
      const seenTaxNames = new Set();
      for (const cfg of configuredTaxReserveAccounts) {
        const cfgIdL = cfg.id.toLowerCase();
        const cfgNm = normPotKey_(cfg.name);
        const savedMatch = savedTaxReserveRows.find(
          (sa) =>
            (cfgIdL && sa.accountId && String(sa.accountId).trim().toLowerCase() === cfgIdL) ||
            (cfgNm && normPotKey_(sa.name) === cfgNm)
        );
        if (cfgIdL) seenTaxIds.add(cfgIdL);
        if (cfgNm) seenTaxNames.add(cfgNm);
        mergedTaxAccounts.push({
          name: cfg.name,
          id: cfg.id,
          balance: savedMatch ? Math.round((Number(savedMatch.amount) || 0) * 100) / 100 : null,
          hasSavedBalance: Boolean(savedMatch),
        });
      }
      for (const sa of savedTaxReserveRows) {
        const sidL = String(sa.accountId || "").trim().toLowerCase();
        const snm = normPotKey_(sa.name);
        if ((sidL && seenTaxIds.has(sidL)) || (snm && seenTaxNames.has(snm))) continue;
        if (sidL) seenTaxIds.add(sidL);
        if (snm) seenTaxNames.add(snm);
        mergedTaxAccounts.push({
          name: sa.name,
          id: sa.accountId || "",
          balance: Math.round((Number(sa.amount) || 0) * 100) / 100,
          hasSavedBalance: true,
        });
      }
      const unifiedByFy =
        taxBillsData?.unifiedCorpTaxByFy && typeof taxBillsData.unifiedCorpTaxByFy === "object"
          ? taxBillsData.unifiedCorpTaxByFy
          : {};
      const corpTaxConfig = normalizeCorpTaxConfig(taxBillsData?.corpTaxConfig || null);

      const enrichedFyConfigs = fyConfigs.map((fc) => ({
        ...fc,
        fyStartYm: fc.fyStartYm || unifiedByFy[fc.id]?.fyStartYm || "",
      }));

      const rawDirectCostsMode = String(tkiForPot?.direct_costs_mode || "Contractors").trim();
      const isPassThroughMode = rawDirectCostsMode.toLowerCase().startsWith("pass");
      const directCostsMode = isPassThroughMode ? "Pass-through" : rawDirectCostsMode || "Contractors";
      const showTaxesInPortal =
        String(tkiForPot?.portal_feature_flags?.showTaxes || "No").trim().toLowerCase() === "yes";
      const taxBillsPayload = taxBillsData
        ? {
            schemaReady: Boolean(taxBillsData.schemaReady),
            taxBillsTableReady: Boolean(taxBillsData.taxBillsTableReady),
            vatBills: taxBillsData.vatBills || [],
            corpTaxBills: taxBillsData.corpTaxBills || [],
            horizonMonths: taxBillsData.horizonMonths || [],
          }
        : { schemaReady: false, taxBillsTableReady: false, vatBills: [], corpTaxBills: [], horizonMonths: [] };
      const kpiSummary = computeTaxesKpiSummary({
        fyConfigs: enrichedFyConfigs,
        defaultFyIndex,
        sections,
        corpTax: {
          sections: corpTaxSections,
          config: corpTaxConfig,
          unifiedByFy,
        },
        taxBills: taxBillsPayload,
        vatScheme,
        isTransfersMode: isTransfersModeFlag,
      });

      // Compute expected current-month and next-month forecast transfers from Cashflow forecast (Rows 19–22) with m-1 fallback
      const toCashNum_ = (v) => {
        const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
        return Number.isFinite(n) ? n : 0;
      };
      const round2Cash_ = (n) => Math.round((Number(n) || 0) * 100) / 100;
      const readCashTransfersForYm_ = (targetYm) => {
        if (!targetYm || !Array.isArray(cashHdrRow) || cashHdrRow.length === 0) return null;
        if (!Array.isArray(cashTaxRows) || cashTaxRows.length < 4) return null;
        let cashColIdx = -1;
        for (let c = 1; c < cashHdrRow.length; c++) {
          const p = parseMonthYearHeader(String(cashHdrRow[c] || "").trim());
          if (p) {
            const cYm = `${p.year}-${String(p.monthIdx + 1).padStart(2, "0")}`;
            if (cYm === targetYm) {
              cashColIdx = c;
              break;
            }
          }
        }
        if (cashColIdx < 0) return null;
        const r19 = toCashNum_(cashTaxRows[0]?.[cashColIdx]);
        const r20 = toCashNum_(cashTaxRows[1]?.[cashColIdx]);
        const r21 = toCashNum_(cashTaxRows[2]?.[cashColIdx]);
        const r22 = toCashNum_(cashTaxRows[3]?.[cashColIdx]);
        return {
          baseCorpTax: round2Cash_(-r19),
          baseVat: round2Cash_(-r21),
          corpTaxWithRebalance: round2Cash_(-(r19 + r20)),
          vatWithRebalance: round2Cash_(-(r21 + r22)),
          rebalanceAmount: round2Cash_(-(r20 + r22)),
          totalAmount: round2Cash_(-(r19 + r20 + r21 + r22)),
        };
      };

      let expectedCurrentMonthTransfer = null;
      let nextMonthForecastTransfer = kpiSummary?.nextMonthForecastTransfer || null;
      if (isTransfersModeFlag) {
        const mt = kpiSummary?.monthlyTransferThisMonth || null;
        const targetYm = String(kpiSummary?.asOfYm || "").trim();
        const cashCur = readCashTransfersForYm_(targetYm);
        if (cashCur && cashCur.totalAmount > 0.005) {
          expectedCurrentMonthTransfer = {
            transferYm: targetYm,
            sourceYm: mt?.sourceYm || "",
            sourceMonthLabel: mt?.sourceMonthLabel || "",
            amount: cashCur.totalAmount,
            vatAmount: cashCur.vatWithRebalance,
            corpTaxAmount: cashCur.corpTaxWithRebalance,
          };
        }
        if (!expectedCurrentMonthTransfer && mt && Number(mt.totalAmount) > 0.005) {
          expectedCurrentMonthTransfer = {
            transferYm: targetYm,
            sourceYm: mt.sourceYm || "",
            sourceMonthLabel: mt.sourceMonthLabel || "",
            amount: mt.totalAmount,
            vatAmount: mt.vatAmount || 0,
            corpTaxAmount: mt.corpTaxAmount || 0,
          };
        }

        const kpiNext = kpiSummary?.nextMonthForecastTransfer || null;
        const nextYm = String(kpiNext?.targetYm || "").trim();
        const cashNext = readCashTransfersForYm_(nextYm);
        if (cashNext && kpiNext) {
          nextMonthForecastTransfer = {
            targetYm: kpiNext.targetYm,
            targetMonthLabel: kpiNext.targetMonthLabel || "",
            sourceYm: kpiNext.sourceYm || "",
            sourceMonthLabel: kpiNext.sourceMonthLabel || "",
            vatAmount: cashNext.baseVat,
            corpTaxAmount: cashNext.baseCorpTax,
            rebalanceAmount: cashNext.rebalanceAmount,
            totalAmount: cashNext.totalAmount,
            hasData: true,
          };
          kpiSummary.nextMonthForecastTransfer = nextMonthForecastTransfer;
        }
      }

      const hasTaxReserveAccount = configuredTaxReserveAccounts.length > 0 || hasSavedTaxReserveBalance;
      const taxPotTransfers =
        isTransfersModeFlag && sbCtx?.clientId
          ? await loadClientTaxPotTransfers({
              clientId: sbCtx.clientId,
              clientName: sbCtx.clientName || clientName || "",
              masterSheetId: sbCtx.masterSheetId || "",
              asOfYm: latestBdYm,
              configuredTaxReserveAccounts,
              isTransfersMode: true,
              bypassAccountingCache: Boolean(bypassCache),
              expectedCurrentMonthTransfer,
            }).catch(() => null)
          : null;
      const taxPotSummary = sbCtx?.clientId
        ? {
            isTransfersMode: isTransfersModeFlag,
            configuredTaxReserveAccounts,
            asOfYm: latestBdYm,
            asOfLabel: latestBdYm ? formatPulseMonthYm(latestBdYm) : "",
            hasSavedTaxReserveBalance,
            accounts: mergedTaxAccounts,
            currentMonthTransfers: taxPotTransfers,
            nextMonthForecastTransfer: isTransfersModeFlag ? nextMonthForecastTransfer : null,
            adequacy: taxBillsData
              ? computeTaxPotAdequacySummary({
                  taxSchedule: taxBillsData,
                  asOfYm: latestBdYm,
                  taxReserveCash: potSplit.taxReserveTotal,
                  hasTaxReserveAccount,
                  postAsOfTransfersTotal: taxPotTransfers?.total || 0,
                  pendingTransferTotal: taxPotTransfers?.pendingTotal || 0,
                })
              : null,
          }
        : null;
      const paymentSchedule = buildHmrcPaymentSchedule({
        taxBills: taxBillsPayload,
        isTransfersMode: isTransfersModeFlag,
        monthsAhead: 18,
      });

      return {
        success: true,
        clientName: clientName || "Client",
        clientSheetId: cleanClientId,
        vatScheme,
        otherScheme,
        vatQuarters,
        directCostsMode,
        isPassThroughMode,
        showTaxesInPortal,
        taxPaymentMethod: taxBillsData?.taxPaymentMethod || tkiForPot?.tax_payment_method || "Standard",
        isTransfersMode: isTransfersModeFlag,
        taxPotSummary,
        kpiSummary,
        paymentSchedule,
        paymentScheduleHorizonMonths: 18,
        currencySymbol,
        thousandsSeparator,
        fyConfigs: enrichedFyConfigs,
        defaultFyIndex,
        sections,
        otherSections,
        corpTax: {
          sections: corpTaxSections,
          config: corpTaxConfig,
          unifiedByFy,
        },
        taxBills: taxBillsPayload,
        lastUpdated: new Date().toISOString(),
      };
    },
  });

  return cachedResult.data;
}

const CORP_TAX_ROW_BY_SECTION = Object.assign(Object.create(null), {
  cashflow: 55,
  actual: 72,
});

const CORP_TAX_COL_BY_FY = Object.assign(Object.create(null), {
  fy1: "G",
  fy2: "V",
  fy3: "AK",
});

/**
 * Updates a single FY's Corporation tax rate (Performance!G55/V55/AK55 or G72/V72/AK72),
 * recalculates downstream tabs synchronously, invalidates caches, and returns fresh Taxes data.
 */
export async function saveCorpTaxRate({
  clientName,
  clientSheetId,
  section,
  fyId,
  fyLabel = "",
  ratePct,
  userEmail = "",
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required.");
  const cleanSection = String(section || "").trim();
  const cleanFyId = String(fyId || "").trim().toLowerCase();
  const rowNum = CORP_TAX_ROW_BY_SECTION[cleanSection];
  const fyMatch = /^fy([1-9]\d*)$/.exec(cleanFyId);
  const fyNum = fyMatch ? parseInt(fyMatch[1], 10) : 0;
  const colIdx0 = fyNum >= 1 ? 6 + (fyNum - 1) * 15 : -1;
  const colLetter = CORP_TAX_COL_BY_FY[cleanFyId] || (colIdx0 >= 0 ? colIdxToLetter(colIdx0) : "");

  if (!rowNum) {
    throw new Error("Invalid corporation tax section. Expected 'cashflow' or 'actual'.");
  }
  if (!colLetter || fyNum < 1 || fyNum > 15) {
    throw new Error("Invalid financial year identifier. Expected 'fy1', 'fy2', 'fy3', etc.");
  }

  const parsedPct = typeof ratePct === "number" ? ratePct : parseFloat(String(ratePct ?? "").trim());
  if (!Number.isFinite(parsedPct) || parsedPct < 0 || parsedPct > 100) {
    throw new Error("Corporation tax rate must be a percentage between 0 and 100.");
  }

  const cleanPct = Math.round(parsedPct * 100) / 100;
  const decimalRate = Math.round(cleanPct * 10000) / 1000000;
  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  if (!cleanClientId) throw new Error("Client Sheet ID is required.");

  const directPerfRes = await updatePerformanceInputCellDirect({
    clientSheetId: cleanClientId,
    clientName: clientName || "",
    rowNum,
    colIdx: colIdx0 >= 0 ? colIdx0 : colLetterToNum(colLetter) - 1,
    value: decimalRate,
    deferBackgroundRecompute: true,
    confirmFormulaOverride,
    isSysAdmin,
  });
  if (directPerfRes?.requiresFormulaOverride) {
    return directPerfRes;
  }

  let sheets = null;
  if (!directPerfRes?.handled) {
    sheets = await getSheetsClient();
    const range = `Performance!${colLetter}${rowNum}`;
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: cleanClientId,
        range,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[decimalRate]] },
        _deferBackgroundRecompute: true,
      })
    );
  }
  await flushImmediateAndScheduleBackgroundClientRecomputes(
    directPerfRes?.handled ? null : sheets,
    clientName || cleanClientId
  ).catch(() => { });

  await invalidatePmaClientCache(cleanClientId, null, ["performance", "cash", "views"]);

  const sectionLabel =
    cleanSection === "cashflow" ? "Calculations for cashflow" : "Calculations for actual liability";
  const resolvedFyLabel = String(fyLabel || cleanFyId.toUpperCase()).trim();
  logPmaActivity({
    clientName: clientName || "Client",
    category: "TAXES",
    action: "CORP_TAX_RATE_UPDATED",
    summary: `Updated corporation tax rate (${sectionLabel}, ${resolvedFyLabel}) to ${cleanPct}%`,
    details: {
      section: cleanSection,
      fyId: cleanFyId,
      fyLabel: resolvedFyLabel,
      ratePct: cleanPct,
      decimalRate,
    },
    userEmail: userEmail || "PMA User",
  }).catch(() => { });

  const data = await fetchVatData(clientName || "Client", cleanClientId, true);
  return {
    success: true,
    data,
    updated: {
      section: cleanSection,
      fyId: cleanFyId,
      ratePct: cleanPct,
      decimalRate,
    },
  };
}

/**
 * Updates unified per-FY Corporation Tax rate mode (`auto_uk` vs `manual` + rate %)
 * and company-level `associatedCompaniesCount` in `tenant_key_info.key_info_extra.corpTaxConfig`.
 */
export async function saveCorpTaxConfig({
  clientName = "",
  clientSheetId = "",
  fyId = "",
  fyStartYm = "",
  fyLabel = "",
  rateMode = "auto_uk",
  manualRatePct = null,
  associatedCompaniesCount = undefined,
  userEmail = "",
  isSysAdmin = false,
} = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required.");
  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  if (!cleanClientId) throw new Error("Client Sheet ID is required.");

  const cleanFyId = String(fyId || "").trim().toLowerCase();
  const cleanFyStartYm = String(fyStartYm || "").trim();
  const targetKey = /^\d{4}-\d{2}$/.test(cleanFyStartYm) ? cleanFyStartYm : cleanFyId;
  if (!targetKey || targetKey === "__proto__" || targetKey === "constructor" || targetKey === "prototype") {
    throw new Error("A valid financial year identifier is required.");
  }

  const cleanMode = String(rateMode || "auto_uk").trim().toLowerCase() === "manual" ? "manual" : "auto_uk";
  let cleanManualPct = null;
  if (cleanMode === "manual") {
    const parsedPct =
      typeof manualRatePct === "number" ? manualRatePct : parseFloat(String(manualRatePct ?? "").trim());
    if (!Number.isFinite(parsedPct) || parsedPct < 0 || parsedPct > 100) {
      throw new Error("Manual corporation tax rate must be a percentage between 0 and 100.");
    }
    cleanManualPct = Math.round(parsedPct * 100) / 100;
  }

  const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: cleanClientId, clientName }).catch(() => null);
  if (!sbCtx?.clientId) {
    throw new Error("Client record not found.");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const existingTki = await loadTenantKeyInfo(sbCtx.clientId, { bypassCache: true, supabase }).catch(() => null);
  const prevExtra =
    existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
      ? { ...existingTki.key_info_extra }
      : {};
  const prevCfg = normalizeCorpTaxConfig(prevExtra.corpTaxConfig);

  let nextAssoc = prevCfg.associatedCompaniesCount;
  if (associatedCompaniesCount !== undefined && associatedCompaniesCount !== null && associatedCompaniesCount !== "") {
    const parsedAssoc = Number(associatedCompaniesCount);
    if (!Number.isFinite(parsedAssoc) || parsedAssoc < 0 || parsedAssoc > 50 || !Number.isInteger(parsedAssoc)) {
      throw new Error("Associated companies count must be a whole number between 0 and 50.");
    }
    nextAssoc = parsedAssoc;
  }

  const nextByFy = { ...prevCfg.byFy };
  if (cleanMode === "auto_uk") {
    delete nextByFy[targetKey];
    if (cleanFyId && cleanFyId !== targetKey) delete nextByFy[cleanFyId];
  } else {
    nextByFy[targetKey] = { rateMode: "manual", manualRatePct: cleanManualPct };
  }

  const nextCorpTaxConfig = normalizeCorpTaxConfig({
    associatedCompaniesCount: nextAssoc,
    byFy: nextByFy,
  });

  await upsertTenantKeyInfo(
    sbCtx,
    { key_info_extra: { ...prevExtra, corpTaxConfig: nextCorpTaxConfig } },
    { supabase }
  );
  invalidateTenantKeyInfoCache(sbCtx.clientName || clientName, sbCtx.clientId);

  if (cleanMode === "manual" && cleanManualPct !== null && CORP_TAX_COL_BY_FY[cleanFyId]) {
    const colLetter = CORP_TAX_COL_BY_FY[cleanFyId];
    const decimalRate = Math.round(cleanManualPct * 10000) / 1000000;
    await updatePerformanceInputCellDirect({
      clientSheetId: cleanClientId,
      clientName: sbCtx.clientName || clientName || "",
      rowNum: 72,
      colIdx: colLetterToNum(colLetter) - 1,
      value: decimalRate,
      deferBackgroundRecompute: true,
      confirmFormulaOverride: true,
      isSysAdmin,
    }).catch(() => {});
  }

  const { markClientRelationalInputsDirty, recalculateClientPureRelational } = await import(
    "./calcEngine/pureRelationalCalcEngine.js"
  );
  await markClientRelationalInputsDirty(sbCtx.clientId);
  await recalculateClientPureRelational({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName || clientName || "",
    persist: true,
    dirtyDomains: ["performance"],
  });

  invalidateClientMetricSeriesCache(sbCtx.clientId);
  await invalidatePmaClientCache(cleanClientId, sbCtx.masterSheetId || null, [
    "vat",
    "performance",
    "cash",
    "views",
    "budget",
    "dashboard",
    "payload",
    "settings",
    "keyinfo",
  ]);
  await flushImmediateAndScheduleBackgroundClientRecomputes(null, sbCtx.clientName || cleanClientId).catch(() => {});

  const resolvedFyLabel = String(fyLabel || targetKey).trim();
  logPmaActivity({
    clientName: sbCtx.clientName || clientName || "Client",
    category: "TAXES",
    action: "CORP_TAX_CONFIG_UPDATED",
    summary:
      cleanMode === "manual"
        ? `Set corporation tax (${resolvedFyLabel}) to manual ${cleanManualPct}% (associated companies: ${nextAssoc})`
        : `Set corporation tax (${resolvedFyLabel}) to Auto UK marginal relief (associated companies: ${nextAssoc})`,
    details: {
      fyId: cleanFyId,
      fyStartYm: cleanFyStartYm,
      fyLabel: resolvedFyLabel,
      rateMode: cleanMode,
      manualRatePct: cleanManualPct,
      associatedCompaniesCount: nextAssoc,
    },
    userEmail: userEmail || "PMA User",
  }).catch(() => {});

  const data = await fetchVatData(sbCtx.clientName || clientName || "Client", cleanClientId, true);
  return {
    success: true,
    config: nextCorpTaxConfig,
    data,
  };
}
