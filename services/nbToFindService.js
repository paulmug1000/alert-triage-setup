/**
 * ============================================================================
 * NEW BUSINESS TO FIND SERVICE
 * ============================================================================
 * Manages "NBtoFind" data from Client Sheet:
 * - 3 Financial Years (FY1, FY2, FY3) with 12 months each
 * - Options in Cell A12 ("Use budget for income targets? Yes / No")
 * - Options in Cell A21 ("NB direct costs as a percentage? 0%=No")
 * - Row 3: New business to find income (manual monthly target input)
 * - Row 10: Total income target
 * - Row 12: Budget targets
 * - Row 14: NB to find figure based on target
 * - Row 18: NB to find figure to use
 * - Row 20: Direct costs %
 * - Row 23: NB to find direct costs to use
 * - Row 25: "Use NB to find?" Yes/No dropdown underneath each month
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSheetsClient, withRetry, getSheetGid, colLetterToNum, extractSheetIdFromUrl } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeFormulaInput, unwrapSheetId } from "./userPermissions.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { ensureClientPureRelationalFreshForRead } from "./deferredCommitAndRecalcCoordinator.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
  buildRelationalSheetRowData,
} from "./relationalInputsService.js";
import {
  saveNBToFindSettingsDirect,
  saveNBToFindMonthlyValuesDirect,
} from "./relationalWorkspaceService.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalKeyInfoContext,
} from "./relationalFinancialViewHelper.js";
import { deriveCalendarFyLabelFromEndYm, resolveCalendarFyLabel, isInternalFySlotLabel } from "../utils/fyLabelHelper.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveNbToFindDualPcts } from "./calcEngine/directCostsV2Helpers.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import {
  ISO_YM_RE,
  normalizeTargetsConfig,
  parseFiniteTargetNumber,
  resolveFyUseBudgetMode,
} from "../utils/clientTargetsHelper.js";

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
 * Fetch and parse all NBtoFind data
 */
export async function fetchNBToFindData(clientName, clientSheetId, bypassCache = false, options = {}) {
  if (!clientSheetId) throw new Error("Client Sheet ID is required");

  const cleanClientId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKey = `pma_nbtofind_${cleanClientId}`;
  const forceMode =
    options?._forceInputsReadMode === "grid" || options?._forceInputsReadMode === "relational"
      ? options._forceInputsReadMode
      : null;
  const forceFinMode =
    options?._forceFinancialsReadMode === "grid" || options?._forceFinancialsReadMode === "relational"
      ? options._forceFinancialsReadMode
      : forceMode;

  const fetchFreshFn = async () => {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: cleanClientId,
      clientName: clientName && clientName !== "Client" ? clientName : "",
    }).catch(() => null);
    const isPureRel = Boolean(
      sbCtx?.phase9CalcMode === "pure_relational" ||
      sbCtx?.gridStorageRetired === true ||
      forceMode === "relational"
    );
    const useRelReads = forceMode
      ? forceMode === "relational"
      : Boolean(
          (isPureRel || (sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational")) &&
          sbCtx?.clientId
        );
    const useRelFinReads = canUseRelationalFinancialViewReads(sbCtx, forceFinMode);

    let rows = [];
    let rowsRaw = [];
    let gridRowData = [];
    let keyInfoB15 = "";
    let currencyRows = [];
    let keyInfoD8 = "";
    let usedRelReads = false;
    let relBundleRef = null;
    let relTkiForNb = sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : null;
    let dash88Row = null;
    let dash4Row = null;
    let dash5Row = null;
    let dash4SheetRow = null;
    let dash5SheetRow = null;

    if (useRelReads && sbCtx?.clientId) {
      await ensureClientPureRelationalFreshForRead(sbCtx.clientId, sbCtx.clientName);
      const sbAdmin = getSupabaseAdmin();
      const [keyInfoOrBatch, relBundle, dashRowsRes] = await Promise.all([
        (useRelFinReads || isPureRel)
          ? loadRelationalKeyInfoContext(sbCtx).catch(() => null)
          : getSheetsClient().then((sheets) =>
              withRetry(() =>
                sheets.spreadsheets.values.batchGet({
                  spreadsheetId: cleanClientId,
                  ranges: ["KeyInfo!B15", "KeyInfo!C4:D5", "KeyInfo!D8"],
                  valueRenderOption: "FORMATTED_VALUE",
                })
              )
            ),
        preloadClientRelationalInputsBundle(sbCtx, { includeNbToFind: true }),
        sbAdmin
          ? sbAdmin
              .from("pulse_financial_statements")
              .select("row_index, fy1_months, fy2_months, fy3_months, fy_months_by_index")
              .eq("client_id", sbCtx.clientId)
              .eq("statement_type", "dashboard")
              .in("row_index", [4, 5, 88])
              .limit(3)
          : Promise.resolve({ data: [] }),
      ]);
      relBundleRef = relBundle;
      const dashRows = Array.isArray(dashRowsRes?.data) ? dashRowsRes.data : [];
      dash88Row = dashRows.find((r) => r?.row_index === 88) || null;
      dash4Row = dashRows.find((r) => r?.row_index === 4) || null;
      dash5Row = dashRows.find((r) => r?.row_index === 5) || null;
      if (keyInfoOrBatch && !keyInfoOrBatch.data) {
        keyInfoB15 = String(keyInfoOrBatch.revenueFocus || "").trim();
        currencyRows = [
          ["Tracker currency", keyInfoOrBatch.currencySymbol || "£"],
          ["Thous. separator", keyInfoOrBatch.thousandsSeparator || ","],
        ];
        keyInfoD8 = String(keyInfoOrBatch.directCostsMode || "").trim();
      } else {
        const kiRanges = keyInfoOrBatch?.data?.valueRanges || [];
        keyInfoB15 = String(kiRanges[0]?.values?.[0]?.[0] || "").trim();
        currencyRows = kiRanges[1]?.values || [];
        keyInfoD8 = String(kiRanges[2]?.values?.[0]?.[0] || "").trim();
      }

      if (relBundle?.nbRecord?.reconciled_rollups?._nbMeta || (isPureRel && relBundle)) {
        usedRelReads = true;
        const relTki = relTkiForNb;
        const relFyCount = isPureRel ? Math.max(3, Number(relTki?.fy_count) || 3) : 3;
        const nbState = reconstructRelationalTabFromBundle(relBundle, "NBtoFind");
        rows = relFyCount > 3
          ? sliceRelationalTabValues(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 6 + relFyCount * 15 - 1, formatted: true })
          : sliceRelationalTabValues(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 49, formatted: true });
        rowsRaw = relFyCount > 3
          ? sliceRelationalTabValues(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 6 + relFyCount * 15 - 1, formatted: false })
          : sliceRelationalTabValues(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 49, formatted: false });
        gridRowData = relFyCount > 3
          ? buildRelationalSheetRowData(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 6 + relFyCount * 15 - 1, notesOnly: false })
          : buildRelationalSheetRowData(nbState, "NBtoFind", { startRow0: 0, endRow0: 24, startCol0: 0, endCol0: 49, notesOnly: false });
        if (isPureRel && (!rows[0] || !rows[0].slice(6).some((v) => String(v || "").trim()))) {
          const fyMonths = Array.isArray(relTki?.fyCalendar?.months) ? relTki.fyCalendar.months : [];
          if (fyMonths.length > 0) {
            if (!Array.isArray(rows[0])) rows[0] = [];
            for (let f = 0; f < relFyCount; f++) {
              const fyStartCol = 6 + f * 15;
              const fyTotalCol = 19 + f * 15;
              const endMo = fyMonths[f * 12 + 11];
              rows[0][fyTotalCol] = deriveCalendarFyLabelFromEndYm(endMo?.ym || endMo, `FY${f + 1}`);
              for (let j = 0; j < 12; j++) {
                const lbl = String(fyMonths[f * 12 + j]?.label || "").trim();
                if (lbl) rows[0][fyStartCol + j] = lbl;
              }
            }
          }
        }
      }
    }

    if (!usedRelReads) {
      const sheets = await getSheetsClient();
      const [response, rawResponse, gridResponse] = await Promise.all([
        withRetry(async () => {
          return await sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanClientId,
            ranges: [
              "NBtoFind!A1:AX25",
              "KeyInfo!B15",
              "KeyInfo!C4:D5",
              "KeyInfo!D8",
              "Dashboard!A4:AX5",
            ],
            valueRenderOption: "FORMATTED_VALUE",
          });
        }),
        withRetry(async () => {
          return await sheets.spreadsheets.values.get({
            spreadsheetId: cleanClientId,
            range: "NBtoFind!A1:AX25",
            valueRenderOption: "UNFORMATTED_VALUE",
          });
        }),
        withRetry(async () => {
          return await sheets.spreadsheets.get({
            spreadsheetId: cleanClientId,
            ranges: ["NBtoFind!A1:AX25"],
            fields: "sheets.data.rowData.values(formattedValue,note)",
          });
        }),
      ]);

      const valueRanges = response.data.valueRanges || [];
      rows = valueRanges[0]?.values || [];
      rowsRaw = rawResponse?.data?.values || [];
      gridRowData = gridResponse.data?.sheets?.[0]?.data?.[0]?.rowData || [];
      keyInfoB15 = String(valueRanges[1]?.values?.[0]?.[0] || "").trim();
      currencyRows = valueRanges[2]?.values || [];
      keyInfoD8 = String(valueRanges[3]?.values?.[0]?.[0] || "").trim();
      const dashSheetVals = valueRanges[4]?.values || [];
      dash4SheetRow = dashSheetVals[0] || null;
      dash5SheetRow = dashSheetVals[1] || null;
    }

      const rawCurrencySymbol = String(currencyRows?.[0]?.[1] || (currencyRows?.[0]?.[0] && currencyRows?.[0]?.[0] !== "Tracker currency" ? currencyRows?.[0]?.[0] : "") || "£").trim() || "£";
      let currencySymbol = rawCurrencySymbol;
      if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
      else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
      else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";

      const rawThousandsSeparator = String(currencyRows?.[1]?.[1] || (currencyRows?.[1]?.[0] && currencyRows?.[1]?.[0] !== "Thous. separator" ? currencyRows?.[1]?.[0] : "") || "").trim();
      const thousandsSeparator = rawThousandsSeparator || (currencySymbol === "€" ? "." : ",");

      // Resolve Revenue Focus / Mode ("Income" vs "Revenue") from KeyInfo!B15 or sheet labels
      const row3LabelRaw = String(rows[2]?.[0] || "").toLowerCase();
      const inferredFromSheet = row3LabelRaw.includes("income") ? "Income" : row3LabelRaw.includes("revenue") ? "Revenue" : "Revenue";
      const revenueFocus = keyInfoB15.toLowerCase() === "income" ? "Income" : keyInfoB15.toLowerCase() === "revenue" ? "Revenue" : inferredFromSheet;
      const modeTerm = revenueFocus; // "Income" | "Revenue"
      const directCostsMode =
        modeTerm === "Income"
          ? "Pass-through"
          : keyInfoD8.toLowerCase().includes("pass")
            ? "Pass-through"
            : "Contractors";
      const dcTerm = directCostsMode === "Pass-through" ? "pass-through costs" : "direct costs";

      const row1 = rows[0] || [];

      // Define Financial Years dynamically (3 for sheet/bridge; fy_count >= 3 for pure-relational)
      let fyCount = 3;
      if (usedRelReads && row1.length > 50) {
        const inferred = Math.floor((row1.length - 6 + 14) / 15);
        if (inferred > fyCount) fyCount = inferred;
      }
      if (usedRelReads && isPureRel) {
        const cfgCount = Number(relTkiForNb?.fy_count) || 3;
        if (cfgCount > fyCount) fyCount = cfgCount;
      }
      /** @type {Array<{ index: number, id: string, startCol: number, count: number, totalCol: number, totalColLetter: string, label: string, monthCols: Array<{ colIdx: number, colLetter: string, label: string, isoMonth: string | null }>, fyStartYm: string }>} */
      const fyConfigs = [];
      for (let f = 0; f < fyCount; f++) {
        const startCol = 6 + f * 15;
        const totalCol = 19 + f * 15;
        fyConfigs.push({
          index: f,
          id: `fy${f + 1}`,
          startCol,
          count: 12,
          totalCol,
          totalColLetter: colIdxToLetter(totalCol),
          label: String(row1[totalCol] || "").trim() || `FY${f + 1}`,
          monthCols: [],
          fyStartYm: "",
        });
      }

      const now = new Date();
      let defaultFyIndex = 0;

      fyConfigs.forEach((fy, fIdx) => {
        const monthCols = [];
        for (let j = 0; j < fy.count; j++) {
          const colIdx = fy.startCol + j;
          const rawHdr = String(row1[colIdx] || "").trim();
          const colLetter = colIdxToLetter(colIdx);
          const parsed = parseMonthYearHeader(rawHdr);
          const isoMonth = parsed
            ? `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}`
            : null;
          monthCols.push({
            colIdx,
            colLetter,
            label: rawHdr || `M${j + 1}`,
            isoMonth,
          });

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
      });

      // Ensure every FY header displays a real calendar FY label (e.g. "FY26" or "FY 25/26")
      // instead of internal positional slot names ("FY1", "FY2", "FY3").
      const hasSplitFySibling = fyConfigs.some((f) => /^FY\s*\d{2}\/\d{2}$/i.test(String(f.label || "").trim()));
      fyConfigs.forEach((fy) => {
        if (!isInternalFySlotLabel(fy.label)) return;
        const endIso = fy.monthCols?.[11]?.isoMonth || "";
        const startIso = fy.monthCols?.[0]?.isoMonth || "";
        const endMatch = /^(\d{4})-/.exec(endIso);
        const startMatch = /^(\d{4})-/.exec(startIso);
        if (hasSplitFySibling && startMatch && endMatch) {
          fy.label = `FY ${startMatch[1].slice(2)}/${endMatch[1].slice(2)}`;
        } else {
          fy.label = resolveCalendarFyLabel({
            rawHeader: fy.label,
            months: fy.monthCols,
            fyStartYm: fy.fyStartYm,
            fallback: fy.label,
          });
        }
      });

      // Extract cell A9 (Use targets?), cell A12 (Use budget for income targets?) and cell A21 (NB direct costs as a percentage?)
      const cellA9 = String(rows[8]?.[0] || "").trim(); // Row 9, index 8
      const cellA12 = String(rows[11]?.[0] || "").trim(); // Row 12, index 11
      const cellA21 = String(rows[20]?.[0] || "").trim(); // Row 21, index 20

      const useTargets = cellA9.toLowerCase() === "yes" ? "Yes" : "No";
      const useBudgetForIncomeTargets = cellA12.toLowerCase() === "yes" ? "Yes" : "No";
      const directCostsPercentage = cellA21 || "0%";

      const targetsConfig = normalizeTargetsConfig(relBundleRef?.nbRecord?.budget_rollups?.targetsConfig);
      const legacyUseBudgetBool = useBudgetForIncomeTargets === "Yes";
      const useBudgetByFy = {};
      for (const fy of fyConfigs) {
        if (!fy.fyStartYm) continue;
        const { useBudget: fyUseBud } = resolveFyUseBudgetMode({
          targetsConfig,
          fyStartYm: fy.fyStartYm,
          legacyNbUseBudget: legacyUseBudgetBool,
          scope: "nbtofind",
        });
        useBudgetByFy[fy.fyStartYm] = fyUseBud ? "Yes" : "No";
      }

      const formatNbAmtLocal_ = (num) => {
        if (!Number.isFinite(num)) return "";
        const absRounded = Math.round(Math.abs(num));
        const parts = absRounded.toString().split(".");
        parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSeparator);
        const core = `${currencySymbol}${parts.join(".")}`;
        return num < 0 ? `-${core}` : core;
      };

      // Helper to extract a row's data across each FY
      const extractRowData = (rowIdx, defaultLabel) => {
        const r = rows[rowIdx] || [];
        const rRaw = rowsRaw[rowIdx] || [];
        const rGrid = gridRowData[rowIdx]?.values || [];
        const label = String(r[0] || defaultLabel).trim();
        const result = {};

        fyConfigs.forEach((fy) => {
          const months = fy.monthCols.map((m) => {
            const rawVal = rRaw[m.colIdx];
            const formattedVal = r[m.colIdx] || "";
            const numVal =
              typeof rawVal === "number" && Number.isFinite(rawVal)
                ? rawVal
                : parseFiniteTargetNumber(rawVal !== undefined && rawVal !== "" ? rawVal : formattedVal);
            return {
              colLetter: m.colLetter,
              monthLabel: m.label,
              isoMonth: m.isoMonth || null,
              value: formattedVal,
              ...(numVal !== null ? { numericValue: numVal } : {}),
              note: rGrid[m.colIdx]?.note || "",
            };
          });
          const rawTotal = String(r[fy.totalCol] ?? "").trim();
          const rawTotalNum = rRaw[fy.totalCol];
          let numericTotal =
            typeof rawTotalNum === "number" && Number.isFinite(rawTotalNum)
              ? rawTotalNum
              : parseFiniteTargetNumber(rawTotalNum !== undefined && rawTotalNum !== "" ? rawTotalNum : rawTotal);
          let total = rawTotal;
          if (!total) {
            let sum = 0;
            let hasAny = false;
            months.forEach((mObj) => {
              const n = mObj.numericValue !== undefined ? mObj.numericValue : parseFiniteTargetNumber(mObj.value);
              if (n !== null) {
                sum += n;
                hasAny = true;
              }
            });
            total = hasAny ? formatNbAmtLocal_(sum) : `${currencySymbol}0`;
            numericTotal = hasAny ? sum : 0;
          } else if (numericTotal === null) {
            numericTotal = 0;
          }
          result[fy.id] = { label, months, total, numericTotal };
        });

        return { label, fyData: result };
      };

      // Row 3: New business to find income/revenue (manual inputs)
      const row3 = extractRowData(2, `New business to find ${modeTerm.toLowerCase()}`);
      // Row 5: New business to find direct/pass-through costs (manual inputs in revenue mode)
      const row5 = extractRowData(4, `NB to find ${dcTerm}`);
      row5.label = `NB to find ${dcTerm}`;
      Object.values(row5.fyData).forEach((fy) => { fy.label = `NB to find ${dcTerm}`; });
      // Row 10: Total income/revenue target
      const row10 = extractRowData(9, `Total ${modeTerm.toLowerCase()} target`);
      if (relBundleRef?.nbRecord) {
        const dashBands = [dash88Row?.fy1_months, dash88Row?.fy2_months, dash88Row?.fy3_months];
        fyConfigs.forEach((fy, fIdx) => {
          const fyStartYm = fy.fyStartYm;
          const { useBudget: fyUseBud, isExplicit } = resolveFyUseBudgetMode({
            targetsConfig,
            fyStartYm,
            legacyNbUseBudget: legacyUseBudgetBool,
            scope: "nbtofind",
          });
          if (fyUseBud) return;
          const fyEntry = row10.fyData?.[fy.id];
          if (!fyEntry || !Array.isArray(fyEntry.months)) return;
          let sum = 0;
          let hasAny = false;
          fyEntry.months.forEach((mObj, mIdx) => {
            const existingNum = parseFiniteTargetNumber(mObj.value);
            if (existingNum !== null) {
              sum += existingNum;
              hasAny = true;
              return;
            }
            const ym = mObj.isoMonth;
            let fallbackNum = null;
            if (ym && ISO_YM_RE.test(ym) && Object.prototype.hasOwnProperty.call(targetsConfig.customTargetsByYm, ym)) {
              fallbackNum = targetsConfig.customTargetsByYm[ym];
            } else if (isExplicit) {
              const byIdxArr = dash88Row?.fy_months_by_index && typeof dash88Row.fy_months_by_index === "object"
                ? dash88Row.fy_months_by_index[String(fIdx)]
                : null;
              const bandArr = Array.isArray(byIdxArr) ? byIdxArr : dashBands[fIdx];
              fallbackNum = parseFiniteTargetNumber(bandArr?.[mIdx]);
            }
            if (fallbackNum !== null) {
              mObj.value = formatNbAmtLocal_(fallbackNum);
              mObj.numericValue = fallbackNum;
              sum += fallbackNum;
              hasAny = true;
            }
          });
          if (hasAny) {
            fyEntry.total = formatNbAmtLocal_(sum);
            fyEntry.numericTotal = sum;
          }
        });
      }
      // Row 12: Use budget for income/revenue targets? (Budget values)
      const row12 = extractRowData(11, `Budget ${modeTerm.toLowerCase()} targets`);
      row12.label = `Budget ${modeTerm.toLowerCase()} target`;
      // Row 14: NB to find figure based on target
      const row14 = extractRowData(13, "NB to find figure based on target");
      // Row 18: NB to find figure to use (Final target figure)
      const row18 = extractRowData(17, "NB to find figure to use");
      // Row 20: NB direct/pass-through costs as a percentage
      const row20 = extractRowData(19, `NB ${dcTerm} calculation`);
      row20.label = `NB ${dcTerm} calculation`;
      Object.values(row20.fyData).forEach((fy) => { fy.label = `NB ${dcTerm} calculation`; });
      // Row 23: NB to find direct/pass-through costs to use
      const row23 = extractRowData(22, `NB to find ${dcTerm} to use`);
      row23.label = `NB to find ${dcTerm} to use`;
      Object.values(row23.fyData).forEach((fy) => { fy.label = `NB to find ${dcTerm} to use`; });

      // Row 25: "Use NB to find?" Yes/No dropdown for each month
      const row25Raw = rows[24] || [];
      const rGrid25 = gridRowData[24]?.values || [];
      const row25Label = String(row25Raw[0] || "Use NB to find?").trim();
      const row25 = { label: row25Label, fyData: {} };

      fyConfigs.forEach((fy) => {
        const months = fy.monthCols.map((m) => {
          const val = String(row25Raw[m.colIdx] || "").trim();
          return {
            colLetter: m.colLetter,
            monthLabel: m.label,
            isoMonth: m.isoMonth || null,
            value: val.toLowerCase() === "no" ? "No" : "Yes",
            note: rGrid25[m.colIdx]?.note || "",
          };
        });
        row25.fyData[fy.id] = { label: row25Label, months };
      });

      const extractStmtBandVal_ = (stmtRow, sheetRowArr, fIdx, colIdx, mIdx) => {
        if (stmtRow) {
          const byIdx = stmtRow.fy_months_by_index;
          if (byIdx && typeof byIdx === "object" && !Array.isArray(byIdx) && Array.isArray(byIdx[String(fIdx)])) {
            const num = parseFiniteTargetNumber(byIdx[String(fIdx)][mIdx]);
            if (num !== null) return num;
          }
          const bands = [stmtRow.fy1_months, stmtRow.fy2_months, stmtRow.fy3_months];
          const bandArr = bands[fIdx];
          if (Array.isArray(bandArr)) {
            const num = parseFiniteTargetNumber(bandArr[mIdx]);
            if (num !== null) return num;
          }
        }
        if (Array.isArray(sheetRowArr)) {
          const num = parseFiniteTargetNumber(sheetRowArr[colIdx]);
          if (num !== null) return num;
        }
        return null;
      };

      const confirmedAndPipeline = {
        label: "Confirmed & weighted pipeline",
        fyData: {},
      };
      fyConfigs.forEach((fy, fIdx) => {
        let sum = 0;
        let hasAny = false;
        const months = fy.monthCols.map((m, mIdx) => {
          const confNum = extractStmtBandVal_(dash4Row, dash4SheetRow, fIdx, m.colIdx, mIdx);
          const pipeNum = extractStmtBandVal_(dash5Row, dash5SheetRow, fIdx, m.colIdx, mIdx);
          const hasMonthData = confNum !== null || pipeNum !== null;
          const totalNum = hasMonthData ? (confNum || 0) + (pipeNum || 0) : null;
          if (totalNum !== null) {
            sum += totalNum;
            hasAny = true;
          }
          return {
            colLetter: m.colLetter,
            monthLabel: m.label,
            isoMonth: m.isoMonth || null,
            value: totalNum !== null ? formatNbAmtLocal_(totalNum) : "",
            confirmedValue: confNum !== null ? formatNbAmtLocal_(confNum) : "",
            pipelineValue: pipeNum !== null ? formatNbAmtLocal_(pipeNum) : "",
            numericValue: totalNum,
          };
        });
        confirmedAndPipeline.fyData[fy.id] = {
          label: "Confirmed & weighted pipeline",
          months,
          total: hasAny ? formatNbAmtLocal_(sum) : `${currencySymbol}0`,
          hasData: hasAny,
        };
      });

      const dcCfgForNb = resolveDirectCostsSettings(
        relTkiForNb || {
          revenue_or_income_mode: revenueFocus,
          direct_costs_mode: directCostsMode,
        }
      );
      const dualPcts = resolveNbToFindDualPcts(
        relBundleRef?.nbRecord || { direct_costs_pct: directCostsPercentage },
        relTkiForNb || {
          revenue_or_income_mode: revenueFocus,
          direct_costs_mode: directCostsMode,
        }
      );
      const fmtNbPctStr_ = (ratio) => `${Math.round((Number(ratio) || 0) * 10000) / 100}%`;
      const useDirectContractorCosts = Boolean(dcCfgForNb.useDirectContractorCosts);
      const useDirectPassthroughCosts = Boolean(dcCfgForNb.useDirectPassthroughCosts);
      const contractorPctRatio = Number(dualPcts.contractorPct) || 0;
      const passthroughPctRatio = Number(dualPcts.passthroughPct) || 0;
      const directContractorCostsPct = fmtNbPctStr_(contractorPctRatio);
      const directPassthroughCostsPct = fmtNbPctStr_(passthroughPctRatio);

      const result = {
        success: true,
        clientName,
        clientSheetId,
        revenueFocus,
        modeTerm,
        directCostsMode,
        useDirectContractorCosts,
        useDirectPassthroughCosts,
        directContractorCostsPct,
        directPassthroughCostsPct,
        contractorPctRatio,
        passthroughPctRatio,
        currencySymbol,
        thousandsSeparator,
        defaultFyIndex,
        fyConfigs,
        settings: {
          useTargets,                // Cell A9
          useBudgetForIncomeTargets, // Cell A12
          useBudgetByFy,
          directCostsPercentage,     // Cell A21
          useDirectContractorCosts,
          useDirectPassthroughCosts,
          directContractorCostsPct,
          directPassthroughCostsPct,
          contractorPctRatio,
          passthroughPctRatio,
          revenueFocus,
          modeTerm,
          directCostsMode,
        },
        sections: {
          row3,
          row5,
          row10,
          row12,
          row14,
          row18,
          row20,
          row23,
          row25,
          confirmedAndPipeline,
        },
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
    isValidPayload: (p) => Boolean(p && p.success && p.sections && typeof p.useDirectContractorCosts === "boolean"),
    fetchFreshFn,
  });

  return cachedResult.data;
}

/**
 * Save settings: Cell A12 ("Use budget for income targets?") and/or Cell A21 ("NB direct costs as a percentage")
 */
export async function saveNBToFindSettings({
  clientName,
  clientSheetId,
  useTargets = undefined, // "Yes" | "No" (Cell A9)
  useBudgetForIncomeTargets = undefined, // "Yes" | "No" (Cell A12)
  fyStartYm = "",
  directCostsPercentage = undefined, // e.g. "0%", "15%" (Cell A21)
  directContractorCostsPct = undefined,
  directPassthroughCostsPct = undefined,
  userEmail,
  skipCommit = false,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");

  const directRes = await saveNBToFindSettingsDirect({
    clientName,
    clientSheetId,
    useTargets,
    useBudgetForIncomeTargets,
    fyStartYm,
    directCostsPercentage,
    directContractorCostsPct,
    directPassthroughCostsPct,
    skipCommit,
  });
  if (directRes?.handled) {
    if (directRes.updated > 0) {
      const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
      const cacheKeys = new Set([
        `pma_nbtofind_${cleanId}`,
        `pma_nbtofind_${clientSheetId}`,
        `pulse:view_data:${cleanId}:budget`,
      ]);
      try {
        for (const k of cacheKeys) {
          memoryCache.del(k);
          if (redisClient?.isOpen) await redisClient.del(k);
        }
        await invalidatePmaClientCache(cleanId, null, ["budget", "views", "jobs", "cash", "dashboard"]);
      } catch { }
      const dcDetail =
        directContractorCostsPct !== undefined || directPassthroughCostsPct !== undefined
          ? `Contractor: ${directContractorCostsPct ?? "-"}, Pass-through: ${directPassthroughCostsPct ?? "-"}`
          : `Direct costs: ${directCostsPercentage}`;
      waitUntil(
        logPmaActivity({
          userEmail: userEmail || "system",
          action: "UPDATE_NBTOFIND_SETTINGS",
          clientName,
          details: `Updated NB to find settings (Targets: ${useTargets}, Budget: ${useBudgetForIncomeTargets}, ${dcDetail})`,
        }).catch(() => { })
      );
    }
    return { success: true, updated: directRes.updated };
  }

  const updates = [];

  if (useTargets !== undefined) {
    const cleanTargets = useTargets === "Yes" || useTargets === true ? "Yes" : "No";
    updates.push({
      range: "NBtoFind!A9",
      values: [[cleanTargets]],
    });
  }

  if (useBudgetForIncomeTargets !== undefined) {
    const cleanBudget = useBudgetForIncomeTargets === "Yes" || useBudgetForIncomeTargets === true ? "Yes" : "No";
    updates.push({
      range: "NBtoFind!A12",
      values: [[cleanBudget]],
    });
  }

  if (directCostsPercentage !== undefined || directContractorCostsPct !== undefined || directPassthroughCostsPct !== undefined) {
    const parsePctLocal = (raw) => {
      const n = parseFloat(String(raw ?? "").replace(/%/g, "").trim());
      return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
    };
    const pctNum =
      directCostsPercentage !== undefined
        ? parsePctLocal(directCostsPercentage)
        : Math.min(100, parsePctLocal(directContractorCostsPct) + parsePctLocal(directPassthroughCostsPct));
    const cleanPct = `${Math.round(pctNum * 100) / 100}%`;
    updates.push({
      range: "NBtoFind!A21",
      values: [[cleanPct]],
    });
  }

  if (updates.length === 0) return { success: true, updated: 0 };

  const sheets = await getSheetsClient();

  await withRetry(async () => {
    return await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: clientSheetId,
      _deferBackgroundRecompute: true,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: updates,
      },
    });
  });

  // Invalidate cache
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKeys = new Set([`pma_nbtofind_${cleanId}`, `pma_nbtofind_${clientSheetId}`]);
  try {
    for (const k of cacheKeys) {
      memoryCache.del(k);
      if (redisClient?.isOpen) await redisClient.del(k);
    }
    await invalidatePmaClientCache(cleanId, null, ["views", "jobs", "cash"]);
  } catch { }

  const dcDetailSheet =
    directContractorCostsPct !== undefined || directPassthroughCostsPct !== undefined
      ? `Contractor: ${directContractorCostsPct ?? "-"}, Pass-through: ${directPassthroughCostsPct ?? "-"}`
      : `Direct costs: ${directCostsPercentage}`;
  waitUntil(
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "UPDATE_NBTOFIND_SETTINGS",
      clientName,
      details: `Updated NB to find settings (Targets: ${useTargets}, Budget: ${useBudgetForIncomeTargets}, ${dcDetailSheet})`,
    }).catch(() => { })
  );

  return { success: true, updated: updates.length };
}

/**
 * Save monthly amounts for a given row in NBtoFind (Row 3, 5, 10, or 25)
 */
export async function saveNBToFindMonthlyValues({
  clientName,
  clientSheetId,
  sheetRow = undefined, // 3, 5, 10, or 25
  fieldKey = null,
  monthlyValues, // { [colLetter | YYYY-MM]: value }
  cellNotes = undefined, // { [colLetter | YYYY-MM]: note }
  userEmail,
  confirmFormulaOverride = false,
  isSysAdmin = false,
  skipCommit = false,
}) {
  if (!clientSheetId) throw new Error("Client identifier is required.");
  const FIELD_TO_ROW = {
    manual_revenue_targets: 3,
    manual_direct_costs: 5,
    total_income_targets: 10,
    use_nb_flags: 25,
  };
  let rowNum = parseInt(sheetRow, 10);
  if (![3, 5, 10, 25].includes(rowNum) && fieldKey && FIELD_TO_ROW[String(fieldKey).trim()]) {
    rowNum = FIELD_TO_ROW[String(fieldKey).trim()];
  }
  if (![3, 5, 10, 25].includes(rowNum)) {
    throw new Error("Invalid NB to find entry specified.");
  }

  const directRes = await saveNBToFindMonthlyValuesDirect({
    clientName,
    clientSheetId,
    sheetRow: rowNum,
    fieldKey,
    monthlyValues,
    cellNotes,
    confirmFormulaOverride,
    isSysAdmin,
    skipCommit,
  });
  if (directRes?.requiresFormulaOverride) {
    return directRes;
  }
  if (directRes?.handled) {
    if (directRes.updated > 0 || (cellNotes && Object.keys(cellNotes).length > 0)) {
      const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
      const cacheKeys = new Set([
        `pma_nbtofind_${cleanId}`,
        `pma_nbtofind_${clientSheetId}`,
        `pulse:view_data:${cleanId}:budget`,
      ]);
      try {
        for (const k of cacheKeys) {
          memoryCache.del(k);
          if (redisClient?.isOpen) await redisClient.del(k);
        }
        await invalidatePmaClientCache(cleanId, null, ["budget", "views", "jobs", "cash", "dashboard"]);
      } catch { }
      waitUntil(
        logPmaActivity({
          userEmail: userEmail || "system",
          action: "UPDATE_NBTOFIND_VALUES",
          clientName,
          details: `Updated ${directRes.updated} monthly NB to find value(s)`,
        }).catch(() => { })
      );
    }
    return {
      success: true,
      ...(directRes.sheetRow ? { sheetRow: directRes.sheetRow } : {}),
      updated: directRes.updated,
      affectedTabs: directRes.affectedTabs,
      notesChanged: Boolean(directRes.notesChanged),
      allowClearAllNotes: Boolean(directRes.allowClearAllNotes),
    };
  }

  const isNbMonthlyCol = (colIdx) =>
    (colIdx >= 6 && colIdx <= 17) || (colIdx >= 21 && colIdx <= 32) || (colIdx >= 36 && colIdx <= 47);

  const sheets = await getSheetsClient();
  const rawEntries = [
    ...Object.keys(monthlyValues && typeof monthlyValues === "object" ? monthlyValues : {}),
    ...Object.keys(cellNotes && typeof cellNotes === "object" ? cellNotes : {}),
  ];
  const needsIsoMap = rawEntries.some((k) => /^\d{4}-\d{2}$/.test(String(k || "").trim()));
  const isoMonthToColLetter = new Map();
  if (needsIsoMap) {
    const hdrResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: clientSheetId,
        range: "NBtoFind!A1:AV1",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const row0 = hdrResp.data?.values?.[0] || [];
    for (let c = 0; c < row0.length; c++) {
      if (!isNbMonthlyCol(c)) continue;
      const parsed = parseMonthYearHeader(row0[c]);
      if (parsed) {
        const iso = `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}`;
        isoMonthToColLetter.set(iso, colIdxToLetter(c));
      }
    }
  }
  const resolveNbColLetter = (rawKey) => {
    const k = String(rawKey || "").trim();
    if (/^\d{4}-\d{2}$/.test(k)) return isoMonthToColLetter.get(k) || "";
    const cleanLetter = k.toUpperCase();
    return /^[A-Z]{1,2}$/.test(cleanLetter) ? cleanLetter : "";
  };

  const updates = [];
  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colKey, val] of Object.entries(monthlyValues)) {
      const cleanLetter = resolveNbColLetter(colKey);
      if (!cleanLetter || !/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
      const colIdx = colLetterToNum(cleanLetter) - 1;
      if (!isNbMonthlyCol(colIdx)) continue;
      let cleanVal = String(val ?? "").trim();
      if (rowNum === 25) {
        cleanVal = cleanVal.toLowerCase() === "no" ? "No" : "Yes";
      } else {
        cleanVal = sanitizeFormulaInput(cleanVal);
      }
      updates.push({
        range: `NBtoFind!${cleanLetter}${rowNum}`,
        values: [[cleanVal]],
      });
    }
  }

  const hasNoteUpdates = Boolean(
    cellNotes &&
    typeof cellNotes === "object" &&
    Object.keys(cellNotes).some((k) => {
      const cleanLetter = resolveNbColLetter(k);
      if (!cleanLetter || !/^[A-Z]{1,2}$/.test(cleanLetter)) return false;
      return isNbMonthlyCol(colLetterToNum(cleanLetter) - 1);
    })
  );

  if (updates.length > 0) {
    await withRetry(async () => {
      return await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _skipFormulaRecompute: hasNoteUpdates,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updates,
        },
      });
    });
  }

  // Update cell notes if provided
  if (cellNotes && typeof cellNotes === "object") {
    const gid = await getSheetGid(sheets, clientSheetId, "NBtoFind");
    const noteRequests = [];
    for (const [colKey, noteVal] of Object.entries(cellNotes)) {
      const cleanLetter = resolveNbColLetter(colKey);
      if (!cleanLetter || !/^[A-Z]{1,2}$/.test(cleanLetter)) continue;
      const colIdx = colLetterToNum(cleanLetter) - 1;
      if (!isNbMonthlyCol(colIdx)) continue;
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
          requestBody: { requests: noteRequests },
        });
      });
    }
  }

  if (updates.length === 0 && (!cellNotes || Object.keys(cellNotes).length === 0)) {
    return { success: true, updated: 0 };
  }

  // Invalidate cache
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
  const cacheKeys = new Set([`pma_nbtofind_${cleanId}`, `pma_nbtofind_${clientSheetId}`]);
  try {
    for (const k of cacheKeys) {
      memoryCache.del(k);
      if (redisClient?.isOpen) await redisClient.del(k);
    }
    await invalidatePmaClientCache(cleanId, null, ["views", "jobs", "cash"]);
  } catch { }

  waitUntil(
    logPmaActivity({
      userEmail: userEmail || "system",
      action: "UPDATE_NBTOFIND_VALUES",
      clientName,
      details: `Updated ${updates.length} monthly NB to find value(s)`,
    }).catch(() => { })
  );

  return { success: true, sheetRow: rowNum, updated: updates.length };
}
