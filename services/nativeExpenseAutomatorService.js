/**
 * ============================================================================
 * PULSE PHASE 7E-3: NATIVE EXPENSES & DIRECT COSTS ENGINE
 * ============================================================================
 * 100% verbatim Node.js ports (using NativeGridTab + Direct Supabase/Sheets API,
 * with zero gasEnvironment/compiledMasterGas runtime dependency in production) of:
 *   - `autoTickExpenseRows`                 (`7_Cost_Sync.gs:432-495`)
 *   - `PushExpDetails`                      (`7_Cost_Sync.gs:496-1720`)
 *   - `auditAllOutgoingsGaps`               (`7_Cost_Sync.gs:1744-2056`)
 *   - `runSheetAudit` & helpers             (`7_Cost_Sync.gs:2057-3327`)
 *   - `updateStaleExpensesInConfirmed`      (`7_Cost_Sync.gs:3963-4098`)
 *   - `updateOverdueExpensesInOutgoings`    (`7_Cost_Sync.gs:4099-4276`)
 *   - `calculateFinalExpenseDiscrepancies`  (`7_Cost_Sync.gs:4294-4356`)
 *   - `processPartPaidExpenses`             (`7_Cost_Sync.gs:6375-6968`)
 *   - `runAgencyAutomator` Part 3 EXPENSES  (`5_Agent_Receiver.gs:844-1175`)
 *
 * Also exposes `verifyPhase7eExpensesParity` (6-suite, 16-client pure-native
 * determinism and idempotency verification gate).
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSheetsClient } from "./sheetsClient.js";
import { isActiveClientRow, mapWithConcurrency, DEFAULT_STALE_PUSH_DAYS, parseStalePushDays } from "../utils/helpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, flushPendingClientRecomputes, colIdx0ToLetter, resolveStage3AutomatorMode_ } from "./masterEngineService.js";
import {
  NativeGridTab,
  parseA1RangeLocal_,
} from "./nativeGridWorkspace.js";
import {
  loadRelationalAutomatorWorkspace,
  refreshRelationalAutomatorCalcsInMemory,
  commitRelationalAutomatorWorkspace,
} from "./relationalAutomatorCore.js";
import {
  preloadClientRelationalMasterBundle,
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
  invalidateClientRelationalMasterCache,
} from "./relationalMasterService.js";
import { loadNativeClientTabRecordsBatch } from "./nativeClientCalcService.js";
import {
  loadPersistedOrEvaluateMasterComparisonTab,
  computeAndPersistNativeMasterComparisons,
  syncMasterContextGridsToConfig,
  invalidateClientNativeMasterCompCache,
} from "./nativeMasterComparisonService.js";
import {
  parseDateSafe_,
  parseHeaderDate_,
  fmtDate_,
  computePullOutgoingsNotesGrid_,
  pullOutgoingsNotesDirect,
  syncExpenseTransactionBreakdownDirect,
} from "./nativeOutgoingsSyncService.js";
import {
  isVariableRetainerRow_,
  safeParseDays_,
  parseSplitDateVal_,
  computeCalendarSpanMonths_,
  cleanupEmptyTrailingProjectChildRows_,
  evaluateProcessRetainerAudit_,
  computeUpdatedRollingLog_,
  detectCollapsedCalcsTab_,
  detectCollapsedInvoiceInputs_,
  isSheetErrorToken_,
} from "./nativeInvoiceAutomatorService.js";
import { pullNativeAccountingDirectCosts } from "./nativeAccountingPullService.js";
import { sanitizeSheetCell_ } from "./nativeConnectorUtils.js";
import { insertAutomationLogEntries } from "./nativeSyncOrchestratorService.js";
import { invalidateClientActivityCache } from "./activityService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  resolveAssignedAlertsInMemoryAndCache,
  reconcileResolvedDiscrepancyAlertsInMemoryAndCache,
} from "./alertState.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { formatGasDate } from "./gasRuntime/sheetValueUtils.js";
import {
  evaluateOutgoingsMasterTab,
  evaluateJnlAppList,
  evaluateDirDashList,
  evaluateDirComp,
} from "./gasRuntime/masterFormulaEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeExpenseAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS (`7_Cost_Sync.gs`)
// ============================================================================

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

export function isPlaceholderExpenseId_(id) {
  if (!id) return false;
  const s = String(id).toUpperCase();
  return (
    s.includes("PLACE-EXP") ||
    s.includes("MANUAL-EXP") ||
    s.includes("MANUAL-ENTRY") ||
    s.includes("UNRECON-GAP") ||
    s.includes("PLACE-GAP") ||
    s.includes("MANUAL-GAP") ||
    s.includes("PLACEHOLDER") ||
    s.startsWith("PLACE") ||
    s.startsWith("MANUAL")
  );
}

export function sanitizeOutgoingsNoteField_(val) {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[{}]/g, "").replace(/[\r\n]+/g, " ").trim();
}

function getKeyInfoCellValue_(keyInfoTab, a1Notation, strict = false) {
  if (!keyInfoTab) {
    if (strict) throw new Error("Configuration Error: The required sheet 'KeyInfo' could not be found.");
    return "";
  }
  const p = parseA1RangeLocal_(a1Notation, "KeyInfo");
  const val = keyInfoTab.getValue(p.startRow1, p.startCol1);
  if (strict && (val === null || val === undefined || val.toString().trim() === "")) {
    throw new Error(`Configuration Error: The required value in 'KeyInfo' sheet, cell ${a1Notation}, is empty.`);
  }
  return val ?? "";
}

function getTabCellValue_(tab, a1Notation) {
  if (!tab) return "";
  const p = parseA1RangeLocal_(a1Notation, tab.name || "DataChgAlert");
  return tab.getValue(p.startRow1, p.startCol1);
}

export function getExpenseDiscrepancySettings_(alertTab) {
  const settings = { include: [], exclude: [], ignore: [] };
  if (!alertTab) return settings;
  const rawValues = alertTab.getValues(111, 1, 8, 2);
  rawValues.forEach((row) => {
    const flagName = String(row[0] ?? "").trim();
    const action = String(row[1] ?? "").trim().toLowerCase();
    if (flagName) {
      if (action === "include") settings.include.push(flagName);
      else if (action === "exclude") settings.exclude.push(flagName);
      else if (action === "ignore") settings.ignore.push(flagName);
    }
  });
  return settings;
}

export function isFuzzyMatch_(appStr, sheetStr) {
  if (!appStr || !sheetStr) return false;
  let s1 = String(appStr).toLowerCase();
  const s2 = String(sheetStr).toLowerCase();

  if (s2.length < 3) return s1 === s2;
  if (s1.includes(s2)) return true;
  if (s1.length > 4 && s2.includes(s1)) return true;

  s1 = s1.replace(/\(.*?\)/g, "");

  const clean1 = s1.replace(/[^a-z0-9\s]/g, " ");
  const clean2 = s2.replace(/[^a-z0-9\s]/g, " ");

  const stopWords = ["and", "the", "of", "for", "with", "dr", "mr", "mrs", "ltd", "limited", "company"];
  const tokenize = (str) => str.split(/\s+/).filter((w) => w.length > 1 && !stopWords.includes(w));

  const tokensApp = tokenize(clean1);
  const tokensSheet = tokenize(clean2);
  if (tokensApp.length === 0 || tokensSheet.length === 0) return false;

  let matches = 0;
  tokensSheet.forEach((t) => {
    if (tokensApp.includes(t)) matches++;
  });
  if (matches >= 2) return true;
  if (tokensSheet.length === 1 && matches === 1) return true;
  return false;
}

export function getCellCurrentSum_(note) {
  if (!note || !note.includes("{Amt:")) return 0;
  let sumRealApps = 0;
  const amtRegex = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
  let match;
  while ((match = amtRegex.exec(note)) !== null) {
    const val = parseFloat(match[1]);
    if (!Number.isNaN(val)) sumRealApps += val;
  }
  return sumRealApps;
}

export function getSpecificAppAmount_(note, appId) {
  if (!note || !appId) return 0;
  const safeId = String(appId).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  const regex = new RegExp(`\\{App ID:\\s*${safeId}(?:-P1|-bal)?\\}[^\\n]*?\\{Amt:\\s*([\\d.]+)\\}`, "gi");
  let sum = 0;
  let match;
  while ((match = regex.exec(note)) !== null) {
    sum += parseFloat(match[1]) || 0;
  }
  return Math.round(sum * 100) / 100;
}

export function getOutgoingsMonthCol_(headers, dateObj) {
  if (!dateObj || Number.isNaN(dateObj.getTime())) return -1;
  const targetTime = new Date(dateObj.getFullYear(), dateObj.getMonth(), 1).getTime();
  for (let i = 0; i < headers.length; i++) {
    const hDate = parseHeaderDate_(headers[i]);
    if (hDate && hDate.getTime() === targetTime) return i;
  }
  return -1;
}

export function checkDateTolerance_(d1, d2, toleranceMonths) {
  if (Number.isNaN(d2.getTime())) {
    return true;
  }
  if (Number.isNaN(d1.getTime())) return false;
  const monthDiff = Math.abs((d1.getFullYear() - d2.getFullYear()) * 12 + (d1.getMonth() - d2.getMonth()));
  return monthDiff <= (toleranceMonths || 0);
}

function parseShortDdMmmYyExp_(raw) {
  const m = String(raw || "").trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const mon = MONTHS_SHORT_3.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (mon === -1) return null;
  const day = parseInt(m[1], 10);
  let yr = parseInt(m[3], 10);
  if (m[3].length === 2) yr += yr >= 70 ? 1900 : 2000;
  const d = new Date(yr, mon, day);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function checkExpenseStaleNoteDateGrace_(appDate, sheetDate, noteText, toleranceMonths) {
  if (!noteText || !(appDate instanceof Date) || Number.isNaN(appDate.getTime())) return false;
  if (!(sheetDate instanceof Date) || Number.isNaN(sheetDate.getTime())) return false;
  const re = /Receive date changed from\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/gi;
  let earliestFromYm = null;
  let match;
  while ((match = re.exec(String(noteText))) !== null) {
    const parsed = parseShortDdMmmYyExp_(match[1]);
    if (!parsed) continue;
    const ym = parsed.getFullYear() * 12 + parsed.getMonth();
    if (earliestFromYm === null || ym < earliestFromYm) earliestFromYm = ym;
  }
  if (earliestFromYm === null) return false;
  const slotYm = sheetDate.getFullYear() * 12 + sheetDate.getMonth();
  const appYm = appDate.getFullYear() * 12 + appDate.getMonth();
  const tol = Number(toleranceMonths) || 0;
  const minYm = Math.min(earliestFromYm, slotYm) - tol;
  const maxYm = Math.max(earliestFromYm, slotYm) + tol;
  return appYm >= minYm && appYm <= maxYm;
}

export function calculateEstDates_(headerDateRaw, recTimingStr, payTimingStr) {
  if (!headerDateRaw || !(headerDateRaw instanceof Date)) return { rec: "", pay: "" };
  const getTargetDate = (baseDate, timing, dayOfMonth) => {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
    if (String(timing).trim().toLowerCase().includes("next")) {
      d.setMonth(d.getMonth() + 1);
    }
    d.setDate(dayOfMonth);
    return fmtDate_(d);
  };
  return {
    rec: getTargetDate(headerDateRaw, recTimingStr || "Curr", 5),
    pay: getTargetDate(headerDateRaw, payTimingStr || "Curr", 28),
  };
}

function updateDiscrepancyCounts_(alertTab, data, startRow, dashIndexes, appIndexes) {
  let dashCount = 0;
  let appCount = 0;
  for (let i = startRow; i < data.length; i++) {
    const row = data[i];
    if (dashIndexes.some((c) => c !== -1 && row[c] === 1)) {
      dashCount++;
    }
    if (appIndexes.some((c) => c !== -1 && row[c] === 1)) {
      appCount++;
    }
  }
  alertTab.setCell(2, 53, dashCount, { recordRemote: false }); // BA2
  alertTab.setCell(2, 54, appCount, { recordRemote: false });  // BB2
  return { dashCount, appCount };
}

function buildDirCompGridWithControls_(
  masterBundle,
  confCalcsValues,
  outgoingsValues,
  outgNotesValues,
  lookbackA2,
  e2Value
) {
  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["JnlsFromApp"]));
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const dirCompGrid = (seedTabs.DirComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (dirCompGrid.length <= 1) dirCompGrid.push([]);
  while (dirCompGrid[1].length <= 4) dirCompGrid[1].push("");
  dirCompGrid[1][0] = lookbackA2;
  dirCompGrid[1][4] = e2Value;

  const grids = {
    JnlsFromApp: rawTabs.JnlsFromApp || [],
    JnlAppList: seedTabs.JnlAppList || [],
    DirDashList: seedTabs.DirDashList || [],
    DirComp: dirCompGrid,
    KeyInfo: masterBundle?.config?.master_key_info_grid || [],
    ConfCalcs: (confCalcsValues || []).slice(0, 5001).map((r) => (Array.isArray(r) ? r.slice(0, 267) : [])),
    Outgoings: (outgoingsValues || []).slice(0, 295).map((r) => (Array.isArray(r) ? r.slice(0, 50) : [])),
    OutgNotes: (outgNotesValues || []).slice(0, 112).map((r) => (Array.isArray(r) ? r.slice(0, 48) : [])),
  };

  evaluateOutgoingsMasterTab(grids);
  evaluateJnlAppList(grids);
  evaluateDirDashList(grids);
  evaluateDirComp(grids);
  return grids;
}

// ============================================================================
// 2. AUTO-TICK EXPENSE ROWS (`7_Cost_Sync.gs:432-495`)
// ============================================================================

function mapDirCompColumns_(dirCompTab) {
  const data = dirCompTab.getValues();
  const maxCols = Math.max(
    data[3]?.length || 0,
    data[4]?.length || 0,
    dirCompTab.getLastColumn()
  );
  const sectionHeaders = dirCompTab.getValues(4, 1, 1, maxCols)[0] || [];
  const colHeaders = dirCompTab.getValues(5, 1, 1, maxCols)[0] || [];
  const colIndexToSection = sectionHeaders.map((h) => String(h || "").trim().toLowerCase());
  for (let i = 1; i < colIndexToSection.length; i++) {
    if (!colIndexToSection[i]) colIndexToSection[i] = colIndexToSection[i - 1];
  }
  const findCol = (sec, head) => {
    const s = sec.toLowerCase();
    const h = head.toLowerCase();
    return colHeaders.findIndex((val, idx) => String(val).toLowerCase().trim() === h && colIndexToSection[idx] === s);
  };
  return { data, findCol };
}

export function evaluateAutoTickExpenseRows_({ dirCompTab, alertTab } = {}) {
  if (!dirCompTab || !alertTab) return { tickedCount: 0 };

  const settings = getExpenseDiscrepancySettings_(alertTab);
  const { data, findCol } = mapDirCompColumns_(dirCompTab);

  const headerMap = {
    "Missing cost?": findCol("Dashboard compare", "Missing cost?"),
    "Duplicate app ID?": findCol("Dashboard compare", "Duplicate app ID?"),
    "Descr. mismatch?": findCol("Dashboard compare", "Descr. Mismatch?"),
    "Amount mismatch?": findCol("Dashboard compare", "Amount mismatch?"),
    "Rec date mismatch?": findCol("Dashboard compare", "Rec date mismatch?"),
    "Pay date mismatch?": findCol("Dashboard compare", "Pay date mismatch?"),
    "Status mismatch?": findCol("Dashboard compare", "Status mismatch?"),
  };
  const colPush = findCol("Dashboard compare", "Push?");

  let tickedCount = 0;
  if (colPush !== -1) {
    const includeIndices = settings.include.map((n) => headerMap[n]).filter((i) => i !== undefined && i !== -1);
    const excludeIndices = settings.exclude.map((n) => headerMap[n]).filter((i) => i !== undefined && i !== -1);
    for (let i = 5; i < data.length; i++) {
      const row = data[i];
      const isExcluded = excludeIndices.some((idx) => row[idx] === 1);
      if (!isExcluded && includeIndices.some((idx) => row[idx] === 1)) {
        dirCompTab.setCell(i + 1, colPush + 1, true, { recordRemote: false });
        tickedCount++;
      }
    }
  }
  return { tickedCount };
}

// ============================================================================
// 3. PUSH EXPENSE DETAILS (`7_Cost_Sync.gs:496-1720`)
// ============================================================================

function findOutgoingsMatch_(data, headers, notes, appData, tolerance, searchStart, searchEnd, mode) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = new Date(appData.date);
  const modeStr = String(mode || "").toLowerCase();

  const startRowIndex = searchStart > 0 ? searchStart - 1 : 2;
  const endRowIndex = searchEnd > 0 && searchEnd <= data.length ? searchEnd - 1 : data.length - 1;

  for (let r = startRowIndex; r <= endRowIndex; r++) {
    const rowDesc = String(data[r][0]).trim().toLowerCase();
    if (
      !rowDesc ||
      r + 1 === 225 ||
      r + 1 === 226 ||
      rowDesc === "recharged expenses (forecast)" ||
      rowDesc === "recharged expenses recovery"
    ) {
      continue;
    }

    if (isFuzzyMatch_(appData.desc, rowDesc)) {
      const recTiming = String(data[r][2] || "curr").toLowerCase();
      const targetMonthOffset = recTiming.includes("next") ? -1 : 0;
      let pDate = new Date(appDate.getFullYear(), appDate.getMonth() + targetMonthOffset, 1);

      let exactMatchSlot = null;
      let primaryTargetSlot = null;

      let earliestMonthDate = null;
      for (let c = 0; c < headers.length; c++) {
        const hDate = parseHeaderDate_(headers[c]);
        if (hDate) {
          earliestMonthDate = hDate;
          break;
        }
      }

      if (earliestMonthDate && pDate.getTime() < earliestMonthDate.getTime()) {
        pDate = earliestMonthDate;
      }

      for (let c = 0; c < headers.length; c++) {
        const hDate = parseHeaderDate_(headers[c]);
        if (!hDate) continue;

        const isPrimaryTarget = hDate.getFullYear() === pDate.getFullYear() && hDate.getMonth() === pDate.getMonth();
        if (isPrimaryTarget) {
          primaryTargetSlot = { row: r + 1, col: c + 1 };
        }

        if (!checkDateTolerance_(pDate, hDate, tolerance)) continue;

        const monthDiff = Math.abs(
          hDate.getFullYear() * 12 + hDate.getMonth() - (pDate.getFullYear() * 12 + pDate.getMonth())
        );

        const note = (notes[r] && notes[r][c]) || "";
        if (note.includes(`{App ID: ${appData.id}}`)) continue;

        let candidateAmtDiff = null;
        const manualMatches = note.match(
          /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs
        );
        if (manualMatches) {
          for (const block of manualMatches) {
            const m = block.match(/\{Amt:\s*(.*?)\}/);
            if (m && m[1]) {
              const blockAmt = Math.round(parseFloat(m[1]) * 100);
              const diff = Math.abs(blockAmt - appAmt);
              if (diff <= 500 && (candidateAmtDiff === null || diff < candidateAmtDiff)) {
                candidateAmtDiff = diff;
              }
            }
          }
        }

        let sheetAmt = data[r][c];
        if (typeof sheetAmt !== "number") sheetAmt = 0;
        const sheetAmtCent = Math.round(sheetAmt * 100);
        const hasRealApps = note.match(/\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/);
        const rawDiff = Math.abs(sheetAmtCent - appAmt);
        const isExactRawValue = !hasRealApps && sheetAmtCent !== 0 && rawDiff <= 500;

        if (isExactRawValue && (candidateAmtDiff === null || rawDiff < candidateAmtDiff)) {
          candidateAmtDiff = rawDiff;
        }

        if (candidateAmtDiff !== null) {
          const candidateScore = (isPrimaryTarget ? 0 : 100000) + monthDiff * 1000 + candidateAmtDiff;
          if (!exactMatchSlot || candidateScore < exactMatchSlot.score) {
            exactMatchSlot = { row: r + 1, col: c + 1, score: candidateScore };
          }
        }
      }

      if (exactMatchSlot) return { row: exactMatchSlot.row, col: exactMatchSlot.col };
      if (primaryTargetSlot && modeStr.includes("create")) return primaryTargetSlot;
    }
  }

  return null;
}

function findConfirmedMatch_(data, headers, appData, tolerance, outData, contrStart, contrEnd, confirmedTab = null) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = new Date(appData.date);
  const appDesc = String(appData.desc || "");
  const appIdStr = String(appData.id || "").trim();
  const EXPENSE_TOLERANCE_PENCE = 500;

  const colClient = headers.indexOf("client");
  const colJobName = headers.indexOf("job name") !== -1 ? headers.indexOf("job name") : headers.indexOf("job");
  const colStartDate = headers.indexOf("start date");
  const colEndDate = headers.indexOf("end date");
  const colRev = headers.indexOf("revenue");
  const colDirCost = headers.indexOf("direct costs");

  const checkJobWindow = (dTarget, jobStartRaw, jobEndRaw, tolMonths) => {
    if (!(dTarget instanceof Date) || Number.isNaN(dTarget.getTime())) return false;
    const sDate = parseDateSafe_(jobStartRaw);
    const eDate = parseDateSafe_(jobEndRaw);
    if (!sDate && !eDate) return false;
    const targetM = dTarget.getFullYear() * 12 + dTarget.getMonth();
    const startM = sDate ? sDate.getFullYear() * 12 + sDate.getMonth() - (tolMonths || 0) : targetM;
    const endM = eDate ? eDate.getFullYear() * 12 + eDate.getMonth() + (tolMonths || 0) : targetM;
    return targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM);
  };

  let matchesOutgoingsContractor = false;
  if (Array.isArray(outData) && outData.length > 2) {
    const sIdx = contrStart > 0 ? contrStart - 1 : 2;
    const eIdx = contrEnd > 0 && contrEnd <= outData.length ? contrEnd - 1 : outData.length - 1;
    for (let r = sIdx; r <= eIdx; r++) {
      const cName = String(outData[r]?.[0] || "").trim().toLowerCase();
      if (cName && isFuzzyMatch_(appDesc, cName)) {
        matchesOutgoingsContractor = true;
        break;
      }
    }
  }

  const bracketMatches = appDesc.match(/\(([^)]+)\)/g) || [];
  const bracketHints = bracketMatches.map((b) => b.replace(/[()]/g, "").trim()).filter(Boolean);

  const rowContext = [];
  let currentParent = null;
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const clientVal = colClient !== -1 ? String(row[colClient] || "").trim() : "";
    const jobVal = colJobName !== -1 ? String(row[colJobName] || "").trim() : "";
    const hasRev = colRev !== -1 && row[colRev] !== "" && row[colRev] !== null;
    const hasDir = colDirCost !== -1 && row[colDirCost] !== "" && row[colDirCost] !== null;
    const hasStart = colStartDate !== -1 && row[colStartDate] !== "" && row[colStartDate] !== null;

    if (hasRev || hasDir || hasStart || !currentParent) {
      currentParent = {
        parentRowIdx: i,
        client: clientVal,
        jobName: jobVal,
        startDate: colStartDate !== -1 ? row[colStartDate] : null,
        endDate: colEndDate !== -1 ? row[colEndDate] : null,
      };
    }
    rowContext[i] = {
      groupId: currentParent.parentRowIdx,
      client: clientVal || currentParent.client,
      jobName: jobVal || currentParent.jobName,
      startDate: colStartDate !== -1 && row[colStartDate] ? row[colStartDate] : currentParent.startDate,
      endDate: colEndDate !== -1 && row[colEndDate] ? row[colEndDate] : currentParent.endDate,
    };
  }

  const namedManualMatches = [];
  const bufferOrNamelessMatches = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const ctx = rowContext[i];
    for (let slot = 1; slot <= 3; slot++) {
      const colAmt = headers.indexOf(`direct inv ${slot} amt`);
      const colDesc = headers.indexOf(`direct inv ${slot} descr.`);
      const colDate = headers.indexOf(`direct inv ${slot} rec date`);
      let colId = headers.indexOf(`dir inv ${slot} app id`);
      if (colId === -1) colId = headers.indexOf(`direct inv ${slot} app id`);

      if (colAmt === -1 || colDesc === -1) continue;

      const existingId = colId !== -1 ? String(row[colId] || "").trim() : "";
      if (appIdStr && existingId === appIdStr) {
        return { row: i + 1, slot };
      }

      let rawSheetAmt = row[colAmt];
      if (typeof rawSheetAmt === "string") rawSheetAmt = rawSheetAmt.replace(/[^0-9.-]/g, "");
      const sheetAmt = Math.round(parseFloat(rawSheetAmt) * 100);
      if (Number.isNaN(sheetAmt) || sheetAmt === 0) continue;

      if ((sheetAmt > 0 && appAmt < 0) || (sheetAmt < 0 && appAmt > 0)) continue;
      const amtDiff = Math.abs(sheetAmt - appAmt);
      if (amtDiff > EXPENSE_TOLERANCE_PENCE) continue;

      const isAutoPlaceholder = isPlaceholderExpenseId_(existingId);
      const isManualPlaceholder = existingId === "";
      const isOccupiedByOther = existingId !== "" && !isAutoPlaceholder && existingId !== appIdStr;
      if (isOccupiedByOther) continue;

      const sheetDesc = String(row[colDesc] || "").trim();
      const sheetDate = new Date(row[colDate]);
      const isPlaceholderDesc = !sheetDesc || /^placeholder/i.test(sheetDesc);
      const getRecDateNote = () =>
        confirmedTab && colDate !== -1 ? confirmedTab.getNote(i + 1, colDate + 1) || "" : "";

      if (isManualPlaceholder && !isPlaceholderDesc) {
        if (
          !checkDateTolerance_(appDate, sheetDate, tolerance) &&
          !checkExpenseStaleNoteDateGrace_(appDate, sheetDate, getRecDateNote(), tolerance)
        ) {
          continue;
        }
        if (!isFuzzyMatch_(appDesc, sheetDesc)) continue;

        const hasBracketClientMatch = bracketHints.some(
          (h) => (ctx.client && isFuzzyMatch_(h, ctx.client)) || (ctx.jobName && isFuzzyMatch_(h, ctx.jobName))
        );
        namedManualMatches.push({
          row: i + 1,
          slot,
          groupId: ctx.groupId,
          amtDiff,
          hasBracketClientMatch,
        });
      } else if (isAutoPlaceholder || (isManualPlaceholder && isPlaceholderDesc)) {
        const dateOk =
          checkDateTolerance_(appDate, sheetDate, tolerance) ||
          checkExpenseStaleNoteDateGrace_(appDate, sheetDate, getRecDateNote(), tolerance) ||
          checkJobWindow(appDate, ctx.startDate, ctx.endDate, tolerance);
        if (!dateOk) continue;

        if (matchesOutgoingsContractor) continue;
        const clientMatchesDesc =
          Boolean(ctx.client) &&
          (isFuzzyMatch_(appDesc, ctx.client) || bracketHints.some((h) => isFuzzyMatch_(h, ctx.client)));
        if (!clientMatchesDesc) continue;

        const jobMatchesDesc =
          Boolean(ctx.jobName) &&
          (isFuzzyMatch_(appDesc, ctx.jobName) || bracketHints.some((h) => isFuzzyMatch_(h, ctx.jobName)));
        bufferOrNamelessMatches.push({
          row: i + 1,
          slot,
          groupId: ctx.groupId,
          amtDiff,
          isAutoPlaceholder,
          jobMatchesDesc,
        });
      }
    }
  }

  if (namedManualMatches.length === 1) {
    return { row: namedManualMatches[0].row, slot: namedManualMatches[0].slot };
  }
  if (namedManualMatches.length > 1) {
    const bracketFiltered = namedManualMatches.filter((m) => m.hasBracketClientMatch);
    if (bracketFiltered.length === 1) {
      return { row: bracketFiltered[0].row, slot: bracketFiltered[0].slot };
    }
    const uniqueGroups = [...new Set(namedManualMatches.map((m) => m.groupId))];
    if (uniqueGroups.length === 1) {
      namedManualMatches.sort((a, b) => a.amtDiff - b.amtDiff || a.row - b.row || a.slot - b.slot);
      return { row: namedManualMatches[0].row, slot: namedManualMatches[0].slot };
    }
    return null;
  }

  if (bufferOrNamelessMatches.length > 0) {
    const uniqueGroups = [...new Set(bufferOrNamelessMatches.map((m) => m.groupId))];
    let candidatePool = bufferOrNamelessMatches;
    if (uniqueGroups.length > 1) {
      const jobFiltered = bufferOrNamelessMatches.filter((m) => m.jobMatchesDesc);
      const jobFilteredGroups = [...new Set(jobFiltered.map((m) => m.groupId))];
      if (jobFilteredGroups.length === 1) {
        candidatePool = jobFiltered;
      } else {
        return null;
      }
    }
    candidatePool.sort((a, b) => {
      if (a.isAutoPlaceholder !== b.isAutoPlaceholder) return a.isAutoPlaceholder ? -1 : 1;
      return a.amtDiff - b.amtDiff || a.row - b.row || a.slot - b.slot;
    });
    return { row: candidatePool[0].row, slot: candidatePool[0].slot };
  }

  return null;
}

function findAllConfirmedByAppId_(data, headers, appId) {
  const matches = [];
  for (let i = 1; i < data.length; i++) {
    for (let slot = 1; slot <= 3; slot++) {
      let colId = headers.indexOf(`dir inv ${slot} app id`);
      if (colId === -1) colId = headers.indexOf(`direct inv ${slot} app id`);
      if (colId !== -1 && String(data[i][colId]).trim() === appId) {
        matches.push({ row: i + 1, slot });
      }
    }
  }
  return matches;
}

function findAllOutgoingsByAppId_(data, headers, notes, appId) {
  const matches = [];
  const allMonthCols = [];
  for (let i = 0; i < headers.length; i++) {
    if (parseHeaderDate_(headers[i])) {
      allMonthCols.push(i);
    }
  }
  for (let i = 1; i < notes.length; i++) {
    for (const c of allMonthCols) {
      const note = notes[i]?.[c];
      if (note && note.includes(`{App ID: ${appId}}`)) {
        matches.push({ row: i + 1, col: c + 1 });
      }
    }
  }
  return matches;
}

function updateConfirmedExpense_(
  confirmedTab,
  row,
  slot,
  appData,
  headers,
  skipAmtDesc,
  skipAmountUpdate,
  allowSplitDaysUpdate = false
) {
  const lastCol = Math.max(1, confirmedTab.getLastColumn());
  const headRow =
    Array.isArray(headers) && headers.length > 0
      ? headers
      : (confirmedTab.getValues(1, 1, 1, lastCol)[0] || []);
  const currentRowValues = confirmedTab.getValues(row, 1, 1, lastCol)[0] || [];

  const getCol = (name) => headRow.findIndex((h) => String(h).toLowerCase().trim() === name.toLowerCase()) + 1;

  const setValWithNote = (name, val) => {
    const c = getCol(name);
    if (c > 0) {
      const existingVal = currentRowValues[c - 1];
      let isDiff = false;

      if (val instanceof Date) {
        if (String(existingVal) === "") {
          isDiff = true;
        } else {
          let existingDate = existingVal;
          if (!(existingVal instanceof Date)) {
            if (typeof existingVal === "number" && existingVal > 20000) {
              existingDate = new Date(EPOCH_1899_MS + Math.round(existingVal * 86400000));
            } else {
              existingDate = new Date(existingVal);
            }
          }
          isDiff = Number.isNaN(existingDate.getTime())
            ? true
            : val.getFullYear() !== existingDate.getFullYear() ||
            val.getMonth() !== existingDate.getMonth() ||
            val.getDate() !== existingDate.getDate();
        }
      } else {
        isDiff = String(val) != String(existingVal);
      }

      if (isDiff) {
        confirmedTab.setCell(row, c, sanitizeSheetCell_(val));
      }
    }
  };

  if (!skipAmtDesc) {
    setValWithNote(`Direct inv ${slot} descr.`, appData.desc);
    if (!skipAmountUpdate) {
      setValWithNote(`Direct inv ${slot} amt`, Number(appData.amt));
    }
    const vatStatus = appData.vat !== 0 ? "Yes" : "No";
    const vatCol = getCol(`Dir inv ${slot} VAT?`) || getCol(`Dir inv. ${slot} VAT?`);
    if (vatCol > 0 && String(currentRowValues[vatCol - 1]).toLowerCase() !== vatStatus.toLowerCase()) {
      confirmedTab.setCell(row, vatCol, vatStatus);
    }
  }

  const parsedRecDateForSlot = parseDateSafe_(appData.date);
  if (parsedRecDateForSlot) {
    setValWithNote(`Direct inv ${slot} rec date`, parsedRecDateForSlot);
  }

  const statusVal = appData.status;
  let statusCol = getCol(`Dir inv ${slot} status`);
  if (!statusCol || statusCol === -1) statusCol = getCol(`Direct inv ${slot} status`);
  const currentStatusBeforeUpdate = statusCol > 0 ? String(currentRowValues[statusCol - 1] || "") : "";

  if (statusCol > 0) {
    const currentStatus = currentStatusBeforeUpdate;
    const isCurrentPartPaid = currentStatus.toLowerCase().includes("part-paid");
    const isGenericAccounting =
      statusVal.toLowerCase() === "received" || statusVal.toLowerCase() === "authorised";
    if (currentStatus !== statusVal && !(isCurrentPartPaid && isGenericAccounting)) {
      confirmedTab.setCell(row, statusCol, sanitizeSheetCell_(statusVal));
    }
  }

  let idCol = getCol(`Dir inv ${slot} app id`);
  if (!idCol || idCol === -1) idCol = getCol(`Direct inv ${slot} app id`);
  if (idCol > 0) {
    confirmedTab.setCell(row, idCol, sanitizeSheetCell_(String(appData.id)), { isRef: true });
  }

  if (String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid) {
    const daysCol = getCol(`Dir inv ${slot} days to pay`);
    const existingDays = daysCol > 0 ? parseInt(currentRowValues[daysCol - 1], 10) : NaN;
    const hasExistingDays = !Number.isNaN(existingDays) && existingDays > 0;

    const isPrimaryPartPaid =
      currentStatusBeforeUpdate.toLowerCase().includes("part-paid") &&
      !currentStatusBeforeUpdate.toLowerCase().includes("balance");
    const isBalancePartPaid = currentStatusBeforeUpdate.toLowerCase().includes("balance");
    const shouldSkipDays =
      (isPrimaryPartPaid && hasExistingDays) ||
      (skipAmountUpdate && hasExistingDays && !isBalancePartPaid && !allowSplitDaysUpdate);

    if (!shouldSkipDays) {
      const rec = parseDateSafe_(appData.date);
      const pay = parseDateSafe_(appData.datePaid);
      if (rec && pay && !Number.isNaN(rec.getTime()) && !Number.isNaN(pay.getTime())) {
        const diff = Math.max(0, Math.round((pay.getTime() - rec.getTime()) / (1000 * 60 * 60 * 24)));
        if (!Number.isNaN(diff)) {
          setValWithNote(`Dir inv ${slot} days to pay`, diff);
        }
      }
    }
  }
}

function updateOutgoingsExpense_(
  outgoingsTab,
  row,
  col,
  appData,
  updateValue,
  skipAmtDesc,
  forceDescUpdate,
  headerDate,
  recTiming,
  payTiming,
  nowDate = new Date()
) {
  const currentVal = parseFloat(outgoingsTab.getValue(row, col)) || 0;
  const originalNote = outgoingsTab.getNote(row, col) || "";
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");

  const firstDataIdx = originalNote.indexOf("{App ID:");
  let topAuditText = "";
  let bottomDataText = "";

  if (firstDataIdx !== -1) {
    topAuditText = originalNote.substring(0, firstDataIdx).trim();
    bottomDataText = originalNote.substring(firstDataIdx).trim();
  } else {
    if (originalNote.includes("{") && originalNote.includes("}")) {
      bottomDataText = originalNote.trim();
    } else {
      topAuditText = originalNote.trim();
    }
  }

  let targetTotal = currentVal;
  let replacingManualAmount = 0;
  if (
    bottomDataText.includes("{App ID: PLACE-EXP") ||
    bottomDataText.includes("{App ID: MANUAL-EXP") ||
    bottomDataText.includes("{App ID: MANUAL-ENTRY") ||
    bottomDataText.includes("{App ID: UNRECON-GAP") ||
    bottomDataText.includes("{App ID: PLACE-GAP") ||
    bottomDataText.includes("{App ID: MANUAL-GAP")
  ) {
    const manualMatches = bottomDataText.match(
      /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs
    );
    if (manualMatches) {
      manualMatches.forEach((block) => {
        const m = block.match(/\{Amt:\s*(.*?)\}/);
        if (m && m[1]) replacingManualAmount += parseFloat(m[1]) || 0;
      });
    }
  }

  let existingRealAmount = 0;
  if (appData.id && bottomDataText.includes(`{App ID: ${appData.id}`)) {
    existingRealAmount = getSpecificAppAmount_(bottomDataText, appData.id);
  }

  if (updateValue && !skipAmtDesc) {
    const incomingAmt = parseFloat(appData.amt) || 0;
    const amtDiff = incomingAmt - existingRealAmount;

    if (amtDiff > 0) {
      const absorbed = Math.min(amtDiff, replacingManualAmount);
      targetTotal = currentVal + (amtDiff - absorbed);
    } else {
      targetTotal = currentVal + amtDiff;
    }
    targetTotal = Math.round(targetTotal * 100) / 100;
  }

  let rawBlocks = bottomDataText
    .split(/(?=\{App ID:)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const existingGapBlockBeforeFilter =
    rawBlocks.find(
      (b) =>
        b.includes("{App ID: UNRECON-GAP") ||
        b.includes("{App ID: PLACE-GAP") ||
        b.includes("{App ID: MANUAL-GAP")
    ) || null;

  if (appData.id) {
    rawBlocks = rawBlocks.filter(
      (b) =>
        !b.includes("{App ID: PLACE-EXP") &&
        !b.includes("{App ID: MANUAL-EXP") &&
        !b.includes("{App ID: MANUAL-ENTRY") &&
        !b.includes("{App ID: UNRECON-GAP") &&
        !b.includes("{App ID: PLACE-GAP") &&
        !b.includes("{App ID: MANUAL-GAP")
    );
  }

  const matchingIndices = [];
  rawBlocks.forEach((b, idx) => {
    if (
      b.includes(`{App ID: ${appData.id}}`) ||
      b.includes(`{App ID: ${appData.id}-P1}`) ||
      b.includes(`{App ID: ${appData.id}-bal}`)
    ) {
      matchingIndices.push(idx);
    }
  });
  const appIdx = matchingIndices.length > 0 ? matchingIndices[0] : -1;
  const amtToStore = appData.amt;
  let descToUse = appData.desc;

  if (appIdx !== -1) {
    const existingBlock = rawBlocks[appIdx];
    const statusMatch = existingBlock.match(/\{Status:\s*(.*?)\}/i);
    const existingStatus = statusMatch ? statusMatch[1].trim() : "";
    const isCurrentPartPaid =
      existingStatus.toLowerCase().includes("part-paid") ||
      matchingIndices.some((i) => /part-paid/i.test(rawBlocks[i]));
    const hasBalanceBlock = rawBlocks.some(
      (b) =>
        (b.includes(`{App ID: ${appData.id}}`) || b.includes(`{App ID: ${appData.id}-bal}`)) &&
        b.includes("Part-paid (balance)")
    );
    const incomingStatus = String(appData.status || "").toLowerCase();
    const isGenericAccounting = incomingStatus === "received" || incomingStatus === "authorised";

    if ((isCurrentPartPaid || hasBalanceBlock || matchingIndices.length > 1) && isGenericAccounting) {
      return { note: originalNote, updated: false };
    }

    if (!forceDescUpdate) {
      const descMatch = existingBlock.match(/\{Description: (.*?)\}/s);
      if (descMatch && descMatch[1]) {
        let extracted = descMatch[1];
        if (extracted.endsWith("}")) extracted = extracted.slice(0, -1);
        descToUse = extracted.trim();
      }
    }
  }

  let recDateStr = fmtDate_(appData.date);
  let payDateStr = fmtDate_(appData.datePaid);
  if (!recDateStr || !payDateStr) {
    let anchorDate = headerDate;
    if (appData.date) {
      const parsedRecDate = parseDateSafe_(appData.date);
      if (parsedRecDate && !Number.isNaN(parsedRecDate.getTime())) {
        anchorDate = parsedRecDate;
      }
    }

    const est = calculateEstDates_(anchorDate, recTiming, payTiming);
    if (!recDateStr) recDateStr = est.rec;
    if (!payDateStr) payDateStr = est.pay;
  }

  if (matchingIndices.length > 1) {
    const anyMatchesFinalPayDate = matchingIndices.some((idx) => {
      const pm = rawBlocks[idx].match(/\{Pay date:\s*([^}]+)\}/i);
      return pm && pm[1].trim() === payDateStr;
    });
    let targetPayIdx = -1;
    if (!anyMatchesFinalPayDate) {
      const balIdx = matchingIndices.find((idx) => /balance|-bal\}/i.test(rawBlocks[idx]));
      targetPayIdx = balIdx !== undefined ? balIdx : matchingIndices[matchingIndices.length - 1];
    }
    const safeIdField = sanitizeOutgoingsNoteField_(appData.id);
    const safeStatusField = sanitizeOutgoingsNoteField_(appData.status);
    const safeRecField = sanitizeOutgoingsNoteField_(recDateStr);
    const safePayField = sanitizeOutgoingsNoteField_(payDateStr);
    const safeDescField = sanitizeOutgoingsNoteField_(descToUse);
    matchingIndices.forEach((idx) => {
      let b = rawBlocks[idx];
      b = b.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${safeIdField}}`);
      if (safeStatusField) {
        b = b.replace(/\{Status:\s*[^}]+\}/, `{Status: ${safeStatusField}}`);
      }
      if (safeRecField) {
        b = b.replace(/\{Rec date:\s*[^}]+\}/, `{Rec date: ${safeRecField}}`);
      }
      if (idx === targetPayIdx && safePayField) {
        b = b.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${safePayField}}`);
      }
      if (forceDescUpdate && safeDescField) {
        b = b.replace(/\{Description:\s*[^}]+\}/, `{Description: ${safeDescField}}`);
      }
      rawBlocks[idx] = b;
    });
  } else {
    const newAppBlock = `{App ID: ${sanitizeOutgoingsNoteField_(appData.id)}}{Amt: ${sanitizeOutgoingsNoteField_(amtToStore)}}{Status: ${sanitizeOutgoingsNoteField_(appData.status)}}{Rec date: ${sanitizeOutgoingsNoteField_(recDateStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payDateStr)}}{Description: ${sanitizeOutgoingsNoteField_(descToUse)}}`;
    if (appIdx !== -1) {
      const existingBlock = rawBlocks[appIdx];
      const descMatch = existingBlock.match(/\{Description:.*?\}/s);
      let appendedText = "";
      if (descMatch) {
        const endOfDesc = existingBlock.indexOf(descMatch[0]) + descMatch[0].length;
        appendedText = existingBlock.substring(endOfDesc).trim();
      }
      rawBlocks[appIdx] = appendedText ? `${newAppBlock}\n\n${appendedText}` : newAppBlock;
    } else {
      rawBlocks.push(newAppBlock);
    }
  }

  let sumRealApps = 0;
  rawBlocks.forEach((block) => {
    if (
      block.includes("UNRECON-GAP") ||
      block.includes("PLACE-GAP") ||
      block.includes("MANUAL-GAP") ||
      block.includes("PLACE-EXP") ||
      block.includes("MANUAL-EXP") ||
      block.includes("MANUAL-ENTRY")
    ) {
      return;
    }
    const match = block.match(/\{Amt:\s*(.*?)\}/);
    if (match && match[1]) sumRealApps += parseFloat(match[1]) || 0;
  });
  const gap = targetTotal - sumRealApps;

  const gapIdx = rawBlocks.findIndex(
    (b) =>
      b.includes("{App ID: UNRECON-GAP") ||
      b.includes("{App ID: PLACE-GAP") ||
      b.includes("{App ID: MANUAL-GAP") ||
      b.includes("{App ID: PLACE-EXP") ||
      b.includes("{App ID: MANUAL-EXP") ||
      b.includes("{App ID: MANUAL-ENTRY")
  );
  if (Math.abs(gap) > 0.05) {
    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayCutoff = 20;
    const currentPayDay = 28;
    const currentPayDateObj =
      today.getDate() > currentPayCutoff
        ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
        : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
    const currentPayDateStr = fmtDate_(currentPayDateObj);

    const priorGapBlock = gapIdx !== -1 ? rawBlocks[gapIdx] : existingGapBlockBeforeFilter;
    let gapID = "";
    let gapStatus = "";
    const estDates = calculateEstDates_(headerDate, recTiming, payTiming);

    if (priorGapBlock) {
      const idMatch = priorGapBlock.match(/\{App ID:\s*(.*?)\}/i);
      gapID = idMatch && idMatch[1] ? idMatch[1].trim() : "UNRECON-GAP";
      const oldRecMatch = priorGapBlock.match(/\{Rec date:\s*(.*?)\}/i);
      if (oldRecMatch && oldRecMatch[1] && oldRecMatch[1].trim()) {
        estDates.rec = oldRecMatch[1].trim();
      }
      const oldPayMatch = priorGapBlock.match(/\{Pay date:\s*(.*?)\}/i);
      const oldPayStr = oldPayMatch && oldPayMatch[1] ? oldPayMatch[1].trim() : "";
      const oldPayDate = oldPayStr ? parseDateSafe_(oldPayStr) || new Date(oldPayStr) : null;
      if (oldPayDate && !Number.isNaN(oldPayDate.getTime()) && oldPayDate >= currentMonthStart) {
        estDates.pay = oldPayStr;
      } else {
        const estPayDate = estDates.pay ? parseDateSafe_(estDates.pay) || new Date(estDates.pay) : null;
        if (!estPayDate || Number.isNaN(estPayDate.getTime()) || estPayDate < currentMonthStart) {
          estDates.pay = currentPayDateStr;
        }
      }
      const oldStatusMatch = priorGapBlock.match(/\{Status:\s*(.*?)\}/i);
      if (oldStatusMatch && oldStatusMatch[1]) {
        gapStatus = oldStatusMatch[1].trim();
      }
    } else {
      let dateStr = "UNK";
      if (headerDate instanceof Date) {
        dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
      }
      const rowName = String(outgoingsTab.getValue(row, 1)).slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
      const rand = Math.floor(1000 + Math.random() * 9000);
      gapID = `UNRECON-GAP-${dateStr}-${rowName}-${rand}`;
      const estPayDate = estDates.pay ? parseDateSafe_(estDates.pay) || new Date(estDates.pay) : null;
      if (estPayDate && !Number.isNaN(estPayDate.getTime()) && estPayDate < currentMonthStart) {
        estDates.pay = currentPayDateStr;
      }
    }
    const gapBlock = `{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${gap.toFixed(2)}}{Status: ${sanitizeOutgoingsNoteField_(gapStatus)}}{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`;
    if (gapIdx !== -1) rawBlocks[gapIdx] = gapBlock;
    else rawBlocks.push(gapBlock);
  } else if (gapIdx !== -1) {
    const existingGapBlock = rawBlocks[gapIdx];
    const descMatch = existingGapBlock.match(/\{Description:.*?\}/s);
    let appendedText = "";
    if (descMatch) {
      const endOfDesc = existingGapBlock.indexOf(descMatch[0]) + descMatch[0].length;
      appendedText = existingGapBlock.substring(endOfDesc).trim();
    }
    if (appendedText) {
      rawBlocks[gapIdx] = appendedText;
    } else {
      rawBlocks.splice(gapIdx, 1);
    }
  }

  const newBottomText = rawBlocks.join("\n\n");

  let newTopText = topAuditText;
  if (updateValue && Math.abs(currentVal - targetTotal) > 0.001) {
    const auditMsg = `${timestamp}: Value updated from ${currentVal} to ${targetTotal}`;
    newTopText = newTopText ? `${auditMsg}\n${newTopText}` : auditMsg;
  }

  const finalNote = newTopText && newBottomText ? `${newTopText}\n\n${newBottomText}` : newTopText || newBottomText;

  let dataChanged = false;
  if (finalNote !== originalNote) {
    outgoingsTab.setNote(row, col, finalNote);
    dataChanged = true;
  }

  if (updateValue && Math.abs(currentVal - targetTotal) > 0.001) {
    outgoingsTab.setCell(row, col, targetTotal);
    dataChanged = true;
  }

  return { note: finalNote, updated: dataChanged };
}

function createOutgoingsExpense_(outgoingsTab, data, headers, appData, nowDate = new Date()) {
  const colA = data.map((r) => String(r[0]).trim().toLowerCase());
  const startRowIdx = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
  const endRowIdx = colA.findIndex(
    (v) => v.includes("total contractor cost") || v.includes("total contr. cost - delivery")
  );

  if (startRowIdx === -1 || endRowIdx === -1) return;

  const searchStart = startRowIdx + 2;
  const searchEnd = endRowIdx - 3;
  let lastRowWithData = searchStart - 1;

  for (let i = searchStart; i <= searchEnd; i++) {
    const colA_val = String(data[i][0]).trim();
    const colB_val = String(data[i][1]).trim();
    const colC_val = String(data[i][2]).trim();
    const colD_val = String(data[i][3]).trim();

    const hasData = colA_val !== "" || colB_val !== "" || colC_val !== "" || colD_val !== "";
    if (hasData) {
      lastRowWithData = i;
    }
  }

  const targetRowIdx = lastRowWithData + 1;
  if (targetRowIdx > searchEnd) {
    return;
  }

  if (data[targetRowIdx]) {
    data[targetRowIdx][0] = appData.desc;
    data[targetRowIdx][1] = "Occupied";
  }

  const targetRow = targetRowIdx + 1;
  const vatStatus = parseFloat(appData.vat) > 0 ? "Yes" : "No";
  const defaults = [[vatStatus, "Next", "Next", 1, 1]];

  outgoingsTab.setCell(targetRow, 1, sanitizeSheetCell_(appData.desc));
  outgoingsTab.setRangeValues(targetRow, 2, defaults);
  outgoingsTab.setBackground(targetRow, 1, 1, 6, "#ff9900");

  const monthCol = getOutgoingsMonthCol_(headers, new Date(appData.date));
  if (monthCol !== -1) {
    const headerDate = headers[monthCol];
    updateOutgoingsExpense_(
      outgoingsTab,
      targetRow,
      monthCol + 1,
      appData,
      true,
      false,
      false,
      headerDate,
      "Next",
      "Next",
      nowDate
    );
    outgoingsTab.setBackground(targetRow, monthCol + 1, 1, 1, "#ff9900");
  }
}

export function evaluatePushExpDetails_({
  dirCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  outgoingsTab,
  nowDate = new Date(),
} = {}) {
  const logs = [];
  if (!dirCompTab || !alertTab) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - 'DirComp' or 'DataChgAlert' sheet not found."],
      hasError: true,
      error: "'DirComp' or 'DataChgAlert' sheet not found.",
    };
  }

  const missingCostMode = getTabCellValue_(alertTab, "H111") || "None";
  const monthTolerance = parseInt(getTabCellValue_(alertTab, "J111"), 10) || 0;

  const { data, findCol } = mapDirCompColumns_(dirCompTab);

  const headerMap = {
    "Missing cost?": findCol("Dashboard compare", "Missing cost?"),
    "Duplicate app ID?": findCol("Dashboard compare", "Duplicate app ID?"),
    "Descr. mismatch?": findCol("Dashboard compare", "Descr. Mismatch?"),
  };
  const colPush = findCol("Dashboard compare", "Push?");
  const colAppId = findCol("App", "Transaction ID");
  let colAppAmt = findCol("App", "Amount");
  if (colAppAmt === -1) colAppAmt = findCol("App", "Net (Excl VAT)");

  const colAppDate = findCol("App", "Date");
  const colAppDesc = findCol("App", "Description");
  const colAppVat = findCol("App", "VAT");
  const colAppStatus = findCol("App", "Status");
  const colAppDatePaid = findCol("App", "Date Paid");

  const mismatchCols = [
    findCol("Dashboard compare", "Descr. Mismatch?"),
    findCol("Dashboard compare", "Amount mismatch?"),
    findCol("Dashboard compare", "Rec date mismatch?"),
    findCol("Dashboard compare", "Pay date mismatch?"),
    findCol("Dashboard compare", "Status mismatch?"),
  ];

  if (colPush === -1 || colAppId === -1 || colAppAmt === -1) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - Missing required push columns in DirComp."],
      hasError: true,
      error: "Missing required push columns in DirComp.",
    };
  }

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, createdCount: 0, processedExpenseIds: [], logs: ["Error: Expense Matching - " + e.message], hasError: true, error: e.message };
  }

  if (!confirmedTab || !outgoingsTab) {
    return {
      count: 0,
      createdCount: 0,
      processedExpenseIds: [],
      logs: ["Error: Expense Matching - 'Confirmed' or 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' or 'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  const confData = confirmedTab.getValues();
  const confHeaders = (confData[0] || []).map((h) => String(h).toLowerCase().trim());
  const outData = outgoingsTab.getValues();
  const outHeaders = outData[0] || [];
  const outNotes = outgoingsTab.getNotes(1, 1, outData.length, outData[0]?.length || 1);

  const colA = outData.map((r) => String(r[0]).trim().toLowerCase());
  const headerIndex = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
  const footerIndex = colA.findIndex((v) => v.includes("total contractor cost") || v.includes("total contr. cost"));
  const contrStart = headerIndex !== -1 ? headerIndex + 1 + 2 : 1;
  const contrEnd = footerIndex !== -1 ? footerIndex + 1 - 3 : outData.length;

  const processUpdatesForMatches = (matches, appData, isGlobal, forceDescUpdate) => {
    let updatesPerformed = 0;
    let currentTotalOnSheet = 0;
    matches.forEach((m) => {
      const note = outNotes[m.row - 1]?.[m.col - 1] || "";
      currentTotalOnSheet += getSpecificAppAmount_(note, appData.id);
    });
    const isTotalCorrect = Math.abs(currentTotalOnSheet - appData.amt) < 0.05;
    const isSplit = matches.length > 1;
    matches.forEach((m) => {
      const rs = {
        rec: outData[m.row - 1][2],
        pay: outData[m.row - 1][3],
      };
      const hDate = outHeaders[m.col - 1];
      const currentNote = outNotes[m.row - 1]?.[m.col - 1] || "";
      const existingSlotAmt = getSpecificAppAmount_(currentNote, appData.id);
      const localAppData = { ...appData };

      if (isTotalCorrect) {
        if (existingSlotAmt !== 0) localAppData.amt = existingSlotAmt;
      } else if (!isSplit) {
        // Update amount
      } else {
        if (existingSlotAmt !== 0) localAppData.amt = existingSlotAmt;
      }

      const res = updateOutgoingsExpense_(
        outgoingsTab,
        m.row,
        m.col,
        localAppData,
        true,
        false,
        forceDescUpdate,
        hDate,
        rs.rec,
        rs.pay,
        nowDate
      );
      if (outNotes[m.row - 1]) outNotes[m.row - 1][m.col - 1] = res.note;
      if (res.updated) updatesPerformed++;
    });
    return updatesPerformed > 0;
  };

  let updateCount = 0;
  let createdCount = 0;
  const processedExpenseIds = new Set();
  const checkboxesToClear = [];
  const processingQueue = [];
  for (let i = 5; i < data.length; i++) {
    if (data[i][colPush] === true) {
      let rawAmt = data[i][colAppAmt];
      if (typeof rawAmt === "string") rawAmt = rawAmt.replace(/[^0-9.-]/g, "");
      processingQueue.push({ index: i, row: data[i], amount: Math.abs(parseFloat(rawAmt) || 0) });
    }
  }
  processingQueue.sort((a, b) => b.amount - a.amount);

  for (const item of processingQueue) {
    const row = item.row;
    checkboxesToClear.push({ row1: item.index + 1, col1: colPush + 1 });

    const appId = String(row[colAppId]).trim();
    let rawAmt = row[colAppAmt];
    if (typeof rawAmt === "string") rawAmt = rawAmt.replace(/[^0-9.-]/g, "");
    const amtVal = parseFloat(rawAmt);
    if (Number.isNaN(amtVal)) continue;

    const appData = {
      id: appId,
      date: row[colAppDate],
      desc: String(row[colAppDesc]),
      amt: amtVal,
      vat: parseFloat(row[colAppVat]) || 0,
      status: String(row[colAppStatus]),
      datePaid: row[colAppDatePaid],
    };
    const colMissing = headerMap["Missing cost?"];
    const colDupAppId = headerMap["Duplicate app ID?"];
    const isDup = colDupAppId !== -1 && row[colDupAppId] === 1;
    const descMismatchIdx = headerMap["Descr. mismatch?"];
    const isDescMismatch = descMismatchIdx !== -1 && row[descMismatchIdx] === 1;

    if (!isDup && colMissing !== -1 && row[colMissing] === 1) {
      if (missingCostMode === "None") continue;

      const globalMatches = findAllOutgoingsByAppId_(outData, outHeaders, outNotes, appId);
      if (globalMatches.length > 0) {
        const didUpdate = processUpdatesForMatches(globalMatches, appData, true, false);
        if (didUpdate) {
          updateCount++;
          if (appId) processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Updated existing entry for ${appData.desc} (£${appData.amt})`);
        }
        continue;
      }

      let matched = false;
      const confMatch = findConfirmedMatch_(
        confData,
        confHeaders,
        appData,
        monthTolerance,
        outData,
        contrStart,
        contrEnd,
        confirmedTab
      );
      if (confMatch) {
        updateConfirmedExpense_(confirmedTab, confMatch.row, confMatch.slot, appData, confHeaders, false);
        matched = true;
        logs.push(
          `[Confirmed] Matched Row ${confMatch.row}: ${appData.desc} (£${appData.amt}) - Slot ${confMatch.slot} updated.`
        );
      } else {
        const outMatch = findOutgoingsMatch_(
          outData,
          outHeaders,
          outNotes,
          appData,
          monthTolerance,
          contrStart,
          contrEnd,
          missingCostMode
        );
        if (outMatch) {
          const rs = {
            rec: outData[outMatch.row - 1][2],
            pay: outData[outMatch.row - 1][3],
          };
          const hDate = outHeaders[outMatch.col - 1];
          const res = updateOutgoingsExpense_(
            outgoingsTab,
            outMatch.row,
            outMatch.col,
            appData,
            true,
            false,
            false,
            hDate,
            rs.rec,
            rs.pay,
            nowDate
          );
          if (outNotes[outMatch.row - 1]) outNotes[outMatch.row - 1][outMatch.col - 1] = res.note;
          matched = true;
          const contractor = outData[outMatch.row - 1][0];
          logs.push(`[Outgoings] Matched Row ${outMatch.row}: ${contractor} - ${appData.desc} (£${appData.amt})`);
        }
      }

      if (!matched) {
        if (String(missingCostMode).toLowerCase().includes("create")) {
          createOutgoingsExpense_(outgoingsTab, outData, outHeaders, appData, nowDate);
          updateCount++;
          createdCount++;
          if (appId) processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Created New Row: ${appData.desc} (£${appData.amt})`);
        }
      } else {
        updateCount++;
        if (appId) processedExpenseIds.add(appId);
      }
    } else if (mismatchCols.some((idx) => idx !== -1 && row[idx] === 1) || true) {
      if (!appId) continue;
      let didUpdate = false;
      const confMatches = findAllConfirmedByAppId_(confData, confHeaders, appId);
      const isSplit = confMatches.length > 1;
      const allowSplitDaysSet = new Set();
      if (isSplit && String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid && appData.date) {
        const recD = parseDateSafe_(appData.date);
        const payD = parseDateSafe_(appData.datePaid);
        if (recD && payD && !Number.isNaN(recD.getTime()) && !Number.isNaN(payD.getTime())) {
          const targetDays = Math.max(0, Math.round((payD.getTime() - recD.getTime()) / (1000 * 60 * 60 * 24)));
          const getSlotColIdx = (s, suffix) =>
            confHeaders.findIndex((h) => {
              const norm = String(h || "").trim().toLowerCase();
              return norm === `dir inv ${s} ${suffix}` || norm === `direct inv ${s} ${suffix}`;
            });
          const anySlotMatchesPaidDate = confMatches.some((m) => {
            const dIdx = getSlotColIdx(m.slot, "days to pay");
            const curDays = dIdx !== -1 ? parseInt(confData[m.row - 1]?.[dIdx], 10) : NaN;
            return !Number.isNaN(curDays) && curDays === targetDays;
          });
          if (!anySlotMatchesPaidDate) {
            const unpaidOrBal = confMatches.filter((m) => {
              const stIdx = getSlotColIdx(m.slot, "status");
              const st = stIdx !== -1 ? String(confData[m.row - 1]?.[stIdx] || "").trim().toLowerCase() : "";
              if (st.includes("balance")) return true;
              if (st.includes("part-paid")) return false;
              return st !== "paid";
            });
            if (unpaidOrBal.length > 0) {
              unpaidOrBal.forEach((m) => allowSplitDaysSet.add(`${m.row}_${m.slot}`));
            } else {
              let latestMatch = confMatches[confMatches.length - 1];
              let maxDays = -Infinity;
              confMatches.forEach((m) => {
                const stIdx = getSlotColIdx(m.slot, "status");
                const st = stIdx !== -1 ? String(confData[m.row - 1]?.[stIdx] || "").trim().toLowerCase() : "";
                if (st.includes("part-paid") && !st.includes("balance")) return;
                const dIdx = getSlotColIdx(m.slot, "days to pay");
                const curDays = dIdx !== -1 ? parseInt(confData[m.row - 1]?.[dIdx], 10) : NaN;
                const val = Number.isNaN(curDays) ? -1 : curDays;
                if (val >= maxDays) {
                  maxDays = val;
                  latestMatch = m;
                }
              });
              if (latestMatch) allowSplitDaysSet.add(`${latestMatch.row}_${latestMatch.slot}`);
            }
          }
        }
      }
      confMatches.forEach((m) => {
        const allowSplitDaysUpdate = allowSplitDaysSet.has(`${m.row}_${m.slot}`);
        updateConfirmedExpense_(confirmedTab, m.row, m.slot, appData, confHeaders, false, isSplit, allowSplitDaysUpdate);
        didUpdate = true;
        const logMsgAmt = isSplit ? "Amount Ignored (Split)" : `£${appData.amt}`;
        logs.push(`[Confirmed] Updated Row ${m.row}: ${appData.desc} (${logMsgAmt})`);
      });
      const outMatches = findAllOutgoingsByAppId_(outData, outHeaders, outNotes, appId);
      if (outMatches.length > 0) {
        const outUpdated = processUpdatesForMatches(outMatches, appData, false, isDescMismatch);
        if (outUpdated) {
          didUpdate = true;
          logs.push(`[Outgoings] Updated Row: ${appData.desc} (£${appData.amt})`);
        }
      }
      if (didUpdate) {
        updateCount++;
        if (appId) processedExpenseIds.add(appId);
      }
    }
  }

  for (const cb of checkboxesToClear) {
    dirCompTab.setCell(cb.row1, cb.col1, false, { recordRemote: false });
  }
  alertTab.setCell(2, 55, createdCount, { recordRemote: false }); // BC2

  return { count: updateCount, createdCount, processedExpenseIds: Array.from(processedExpenseIds), logs };
}

// ============================================================================
// 4. AUDIT ALL OUTGOINGS GAPS & SHEET AUDIT (`7_Cost_Sync.gs:1744-3220`)
// ============================================================================

export function calculateProjectSplit_(amount, mode, start, end, retainerDay, xeroCount = 0, latestRealDate = null) {
  const mid = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2);
  const modeClean = String(mode).toLowerCase();

  if (modeClean === "even-split") {
    const totalMonths = computeCalendarSpanMonths_(start, end);
    const startYm = start.getFullYear() * 12 + start.getMonth();
    const effectiveEndYm = startYm + totalMonths - 1;
    const countBasedYm = startYm + xeroCount;

    const parsedLatest = parseSplitDateVal_(latestRealDate);
    const dateBasedYm = parsedLatest
      ? parsedLatest.getFullYear() * 12 + parsedLatest.getMonth() + 1
      : startYm;

    const firstTargetYm = Math.min(effectiveEndYm, Math.max(countBasedYm, dateBasedYm));
    const slotsNeeded = Math.max(1, effectiveEndYm - firstTargetYm + 1);
    const amtPerMonth = amount / slotsNeeded;
    const allocations = [];
    for (let m = 0; m < slotsNeeded; m++) {
      const ym = firstTargetYm + m;
      const yr = Math.floor(ym / 12);
      const mo = ((ym % 12) + 12) % 12;
      const maxDays = new Date(yr, mo + 1, 0).getDate();
      const invDate = new Date(yr, mo, Math.min(retainerDay || 28, maxDays));
      allocations.push({ amt: amtPerMonth, date: invDate });
    }
    return allocations;
  }

  let weights = [1];
  let dates = [end];

  if (modeClean.includes("50-50")) {
    if (xeroCount === 0) { weights = [0.5, 0.5]; dates = [start, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) { weights = [1 / 3, 1 / 3, 1 / 3]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [0.5, 0.5]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) { weights = [0.5, 0.25, 0.25]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [0.5, 0.5]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) { weights = [0.25, 0.25, 0.5]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [1 / 3, 2 / 3]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) { weights = [0.25, 0.75]; dates = [start, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("100 at start")) {
    weights = [1]; dates = [start];
  } else {
    weights = [1]; dates = [end];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: amount * weights[i], date: dates[i] });
  }
  return allocations;
}

function writeConfirmedManualEntry_(targetTab, row, slotCols, amount, dateObj, descType, existingRow) {
  const dateStr =
    dateObj instanceof Date
      ? `${MONTHS_SHORT_3[dateObj.getMonth()]}-${String(dateObj.getFullYear()).slice(-2)}`
      : "UNK";
  const rand = Math.floor(1000 + Math.random() * 9000);
  const manualID = `PLACE-EXP-${dateStr}-${rand}`;

  if (slotCols.desc !== -1) {
    const descVal = `Placeholder Entry - ${descType}`;
    targetTab.setCell(row, slotCols.desc + 1, descVal);
    if (existingRow) existingRow[slotCols.desc] = descVal;
  }
  if (slotCols.amt !== -1) {
    const oldVal =
      existingRow && existingRow[slotCols.amt] !== undefined
        ? parseFloat(existingRow[slotCols.amt]) || 0
        : parseFloat(targetTab.getValue(row, slotCols.amt + 1)) || 0;
    if (Math.abs(oldVal - amount) > 0.01) {
      targetTab.setCell(row, slotCols.amt + 1, amount);
      if (existingRow) existingRow[slotCols.amt] = amount;
    }
  }
  if (slotCols.date !== -1 && dateObj instanceof Date) {
    targetTab.setCell(row, slotCols.date + 1, dateObj);
    if (existingRow) existingRow[slotCols.date] = dateObj;
  }
  if (slotCols.id !== -1) {
    const currentId =
      existingRow && existingRow[slotCols.id] !== undefined
        ? String(existingRow[slotCols.id] || "")
        : String(targetTab.getValue(row, slotCols.id + 1) || "");
    if (!isPlaceholderExpenseId_(currentId)) {
      targetTab.setCell(row, slotCols.id + 1, manualID, { isRef: true });
      if (existingRow) existingRow[slotCols.id] = manualID;
    }
  }
  if (slotCols.status !== -1) {
    const existingStatus =
      existingRow && existingRow[slotCols.status] !== undefined
        ? String(existingRow[slotCols.status] || "").trim().toLowerCase()
        : "";
    if (existingStatus !== "paid" && existingStatus !== "complete" && existingStatus !== "part-paid (paid)") {
      targetTab.setCell(row, slotCols.status + 1, "");
      if (existingRow) existingRow[slotCols.status] = "";
    }
  }

  if (slotCols.days !== -1) {
    const rawDays =
      existingRow && existingRow[slotCols.days] !== undefined
        ? existingRow[slotCols.days]
        : targetTab.getValue(row, slotCols.days + 1);
    const parsedDays = rawDays instanceof Date ? safeParseDays_(rawDays) : parseInt(rawDays, 10) || 0;
    if (parsedDays === 0 || Number.isNaN(parsedDays)) {
      targetTab.setCell(row, slotCols.days + 1, 30);
      if (existingRow) existingRow[slotCols.days] = 30;
    }
  }
  if (slotCols.vat !== -1) {
    const rawVat =
      existingRow && existingRow[slotCols.vat] !== undefined
        ? existingRow[slotCols.vat]
        : targetTab.getValue(row, slotCols.vat + 1);
    if (!rawVat) {
      targetTab.setCell(row, slotCols.vat + 1, "No");
      if (existingRow) existingRow[slotCols.vat] = "No";
    }
  }
}

function clearConfirmedSlot_(targetTab, row, slotCols, rowArr) {
  for (const colIdx of [slotCols.desc, slotCols.amt, slotCols.date, slotCols.id, slotCols.status, slotCols.days, slotCols.vat]) {
    if (colIdx !== -1) {
      targetTab.clearRange(row, colIdx + 1, 1, 1);
      if (rowArr) rowArr[colIdx] = "";
    }
  }
}

function isCollapsedFormulaCellLocal_(tab, r1, c1, rawVal) {
  if (isSheetErrorToken_(rawVal)) return true;
  const f = typeof tab?.getFormula === "function" ? String(tab.getFormula(r1, c1) || "").trim() : "";
  if (f.startsWith("=") && (rawVal === "" || rawVal === null || rawVal === undefined)) return true;
  return false;
}

export function runExpenseSheetAudit_({ targetTab, calcsTab, alertTab, sheetName, nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS } = {}) {
  const expenseLogicMode = (alertTab ? getTabCellValue_(alertTab, "B105") : "") || "100 at start";
  const retainerDayVal = parseInt(alertTab ? getTabCellValue_(alertTab, "B106") : "", 10) || 28;
  const todayMidnight = new Date(nowDate);
  todayMidnight.setHours(0, 0, 0, 0);
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const targetSeedDate = new Date(todayMidnight);
  if (effectivePushDays > 0) targetSeedDate.setDate(todayMidnight.getDate() + effectivePushDays);
  const isConfTab = sheetName === "Confirmed";

  const data = targetTab.getValues();
  if (data.length < 1) return { totalUpdates: 0, newGaps: 0, logs: [] };
  if (calcsTab != null) {
    const calcsCheck = detectCollapsedCalcsTab_(calcsTab, targetTab);
    if (calcsCheck.collapsed) {
      return { totalUpdates: 0, newGaps: 0, logs: [calcsCheck.reason], hasError: true, error: calcsCheck.reason };
    }
  }
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());

  const calcData = calcsTab ? calcsTab.getValues() : [];
  const calcHeaders = calcData.length > 0 ? (calcData[0] || []).map((h) => String(h || "").trim().toLowerCase()) : [];

  const rawCalcStartCol = calcHeaders.indexOf("start month");
  const rawCalcEndCol = calcHeaders.indexOf("end month");
  const maxCalcCols = Math.max(calcHeaders.length, calcData[1]?.length || 0, calcData[2]?.length || 0);
  const calcStartCol = rawCalcStartCol !== -1 ? rawCalcStartCol : (maxCalcCols > 147 ? 146 : -1);
  const calcEndCol = rawCalcEndCol !== -1 ? rawCalcEndCol : (maxCalcCols > 147 ? 147 : -1);
  const localLogs = [];

  const getIdx = (input) => {
    const names = Array.isArray(input) ? input : [input];
    for (const name of names) {
      const lower = name.toLowerCase();
      let idx = headers.indexOf(lower);
      if (idx !== -1) return idx;
      const clean = lower.replace(/[^a-z0-9]/g, "");
      idx = headers.findIndex((h) => h.replace(/[^a-z0-9]/g, "") === clean);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const colType = getIdx(["Project / retainer", "Type"]);
  const colDirectCostBudget = getIdx([
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "Direct costs",
    "Est. direct costs",
  ]);
  const colRechargedBudget = sheetName === "Confirmed" ? getIdx(["Recharged expenses (excl VAT)"]) : -1;
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colInv1Send = getIdx(["Inv 1 SEND date", "Inv 1 date", "Est. inv 1 date"]);
  const colJobName = getIdx(["Job name", "Job", "Project name"]);
  const colClient = getIdx(["Client"]);
  const colProjInvAmt = getIdx(["Project invoice 1 / monthly retainer (excl VAT)", "Project invoice 1", "Fee"]);
  const colVAT = getIdx(["VAT?"]);
  const colLikelihood = getIdx(["% likel.", "Likelihood", "Probability"]);
  const colCopied = getIdx(["Copied to confirmed tab?", "Copied to conf. tab?", "Copied to conf tab?"]);

  const slots = [1, 2, 3].map((i) => ({
    amt: getIdx([`Direct inv ${i} amt`, `Dir inv ${i} amt`]),
    date: getIdx([`Direct inv ${i} rec date`, `Dir inv ${i} rec date`]),
    desc: getIdx([`Direct inv ${i} descr.`, `Dir inv ${i} descr`]),
    id: getIdx([`Direct inv ${i} app id`, `Dir inv ${i} app id`]),
    status: getIdx([`Direct inv ${i} status`, `Dir inv ${i} status`]),
    days: getIdx([`Direct inv ${i} days to pay`, `Dir inv ${i} days to pay`]),
    vat: getIdx([`Direct inv ${i} VAT?`, `Dir inv ${i} VAT?`, `Direct inv. ${i} VAT?`, `Dir inv. ${i} VAT?`]),
  }));

  if (colDirectCostBudget === -1) {
    localLogs.push(`[${sheetName}] CRITICAL: 'Direct costs' column not found. Skipping audit.`);
    return { totalUpdates: 0, newGaps: 0, logs: localLogs };
  }

  if (slots.some((s) => s.days === -1)) {
    localLogs.push(`[${sheetName}] WARNING: 'Days to pay' column(s) missing. Days will not be adjusted.`);
  }

  const parseMoney = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };

  let totalUpdates = 0;
  let newGaps = 0;

  const isParentWithChildren_ = (dataIdx) => {
    const row = data[dataIdx];
    const jn = String(row[colJobName] || "");
    const cn = String(row[colClient] || "");
    const rawBudget = parseMoney(row[colDirectCostBudget]);
    if (!jn || rawBudget <= 0) return false;
    if (dataIdx + 1 >= data.length) return false;
    const nextRow = data[dataIdx + 1];
    const nextJob = String(nextRow[colJobName] || "");
    const nextClient = String(nextRow[colClient] || "");
    const nextBudget = parseMoney(nextRow[colDirectCostBudget]);
    const nextStart = nextRow[colStart];
    return (
      nextClient === cn &&
      nextJob === jn &&
      (Number.isNaN(nextBudget) || nextBudget === 0) &&
      (!nextStart || String(nextStart).trim() === "")
    );
  };

  const countChildRows_ = (parentIdx) => {
    const parentJob = String(data[parentIdx][colJobName] || "");
    const parentClient = String(data[parentIdx][colClient] || "");
    let count = 0;
    for (let j = parentIdx + 1; j < data.length; j++) {
      const childJob = String(data[j][colJobName] || "");
      const childClient = String(data[j][colClient] || "");
      const childBudget = parseMoney(data[j][colDirectCostBudget]);
      const childStart = data[j][colStart];
      if (childClient !== parentClient || childJob !== parentJob) break;
      if (childBudget > 0 || (childStart && String(childStart).trim() !== "")) break;
      count++;
    }
    return count;
  };

  const isPaidSlot_ = (row, s) => {
    if (!s || s.status === -1) return false;
    const st = String(row[s.status] || "").trim().toLowerCase();
    return st === "paid" || st === "complete" || st === "part-paid (paid)";
  };

  const analyseExpenseSlots_ = (row) => {
    let realFilled = 0;
    let latestRealDate = null;
    const manualIndices = [];
    const emptyIndices = [];
    slots.forEach((s, idx) => {
      const val = parseFloat(row[s.amt]);
      const idVal = String(row[s.id] || "");
      const isManual = !isPaidSlot_(row, s) && isPlaceholderExpenseId_(idVal);
      const hasVal = !Number.isNaN(val) && val > 0;
      if (isManual) manualIndices.push(idx);
      else if (hasVal) {
        realFilled += val;
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      } else {
        emptyIndices.push(idx);
      }
    });
    return { realFilled, latestRealDate, manualIndices, emptyIndices };
  };

  const compactExpenseJobGroup_ = (rowIndices, isRetainer) => {
    if (!rowIndices || rowIndices.length === 0) return;
    const buckets = isRetainer && rowIndices.length > 1 ? rowIndices.map((idx) => [idx]) : [rowIndices];

    const fieldKeys = ["desc", "amt", "vat", "date", "days", "status", "id"];
    const activeKeys = fieldKeys.filter((k) => slots[0][k] !== undefined && slots[0][k] !== -1);

    for (const bucket of buckets) {
      const entries = [];
      for (const dataIdx of bucket) {
        const row = data[dataIdx];
        if (!row) continue;
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          const s = slots[sIdx];
          const descVal = s.desc !== -1 ? String(row[s.desc] || "").trim() : "";
          const amtVal = parseMoney(row[s.amt]);
          const dateVal = s.date !== -1 ? row[s.date] : "";
          const stVal = s.status !== -1 ? String(row[s.status] || "").trim() : "";
          const idVal = s.id !== -1 ? String(row[s.id] || "").trim() : "";
          const isPaid = isPaidSlot_(row, s);
          const isEmpty = !descVal && !idVal && Math.abs(amtVal) < 0.005 && !dateVal && !stVal;
          const isAuto = !isPaid && (isPlaceholderExpenseId_(idVal) || (!idVal && /^placeholder/i.test(descVal)));
          const isReal = (idVal !== "" && !isAuto) || isPaid;
          const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
          const vals = Object.create(null);
          activeKeys.forEach((k) => {
            vals[k] = row[s[k]];
          });
          entries.push({
            origDataIdx: dataIdx,
            origSlotIdx: sIdx,
            origOrder: entries.length,
            tier,
            isEmpty,
            vals,
          });
        }
      }

      const sorted = [...entries].sort((a, b) => a.tier - b.tier || a.origOrder - b.origOrder);
      const needsCompaction = sorted.some((src, idx) => {
        const dest = entries[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) return false;
        if (src.isEmpty && dest.isEmpty) return false;
        return true;
      });
      if (!needsCompaction) continue;

      const notesByOrigin = Object.create(null);
      const anchorCols = slots.map((s) => s.desc).filter((c) => c !== -1);
      if (anchorCols.length > 0 && bucket.length > 0) {
        const minDataIdx = Math.min(...bucket);
        const maxDataIdx = Math.max(...bucket);
        const minAnchorCol = Math.min(...anchorCols);
        const maxAnchorCol = Math.max(...anchorCols);
        const notesGrid = targetTab.getNotes(
          minDataIdx + 1,
          minAnchorCol + 1,
          maxDataIdx - minDataIdx + 1,
          maxAnchorCol - minAnchorCol + 1
        );
        for (const e of entries) {
          const anchorCol = slots[e.origSlotIdx].desc;
          if (anchorCol !== -1) {
            notesByOrigin[`${e.origDataIdx}:${e.origSlotIdx}`] =
              (notesGrid[e.origDataIdx - minDataIdx] || [])[anchorCol - minAnchorCol] || "";
          }
        }
      }

      const dirtyCellsByDataIdx = Object.create(null);
      const noteUpdates = [];

      for (let idx = 0; idx < entries.length; idx++) {
        const dest = entries[idx];
        const src = sorted[idx];
        if (src.origDataIdx === dest.origDataIdx && src.origSlotIdx === dest.origSlotIdx) continue;
        if (src.isEmpty && dest.isEmpty) continue;

        const destSlot = slots[dest.origSlotIdx];
        const destRowArr = data[dest.origDataIdx];
        if (!dirtyCellsByDataIdx[dest.origDataIdx]) dirtyCellsByDataIdx[dest.origDataIdx] = Object.create(null);

        activeKeys.forEach((k) => {
          const colIdx = destSlot[k];
          if (colIdx === -1) return;
          if (src.isEmpty) {
            destRowArr[colIdx] = "";
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = { val: "", isId: false, isDate: false };
          } else {
            const rawVal = src.vals[k];
            destRowArr[colIdx] = rawVal;
            const isDateVal = rawVal instanceof Date;
            const cleanVal =
              k === "id" ? sanitizeSheetCell_(String(rawVal ?? "")) : isDateVal ? rawVal : sanitizeSheetCell_(rawVal);
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = {
              val: cleanVal,
              isId: k === "id",
              isDate: isDateVal,
            };
          }
        });

        if (destSlot.desc !== -1) {
          const oldNote = notesByOrigin[`${dest.origDataIdx}:${dest.origSlotIdx}`] || "";
          const newNote = src.isEmpty ? "" : notesByOrigin[`${src.origDataIdx}:${src.origSlotIdx}`] || "";
          if (newNote !== oldNote) {
            noteUpdates.push({ row: dest.origDataIdx + 1, col: destSlot.desc + 1, note: newNote });
          }
        }
        totalUpdates++;
      }

      Object.keys(dirtyCellsByDataIdx).forEach((dataIdxKey) => {
        const dataIdx = Number(dataIdxKey);
        const sheetRow = dataIdx + 1;
        const rowDirtyMap = dirtyCellsByDataIdx[dataIdx];
        const colsSorted = Object.keys(rowDirtyMap).map(Number).sort((a, b) => a - b);
        let runStart = 0;
        while (runStart < colsSorted.length) {
          let runEnd = runStart;
          while (runEnd + 1 < colsSorted.length && colsSorted[runEnd + 1] === colsSorted[runEnd] + 1) {
            runEnd++;
          }
          const startCol = colsSorted[runStart];
          const len = runEnd - runStart + 1;
          const valsRow = [];
          let hasIdInRun = false;
          for (let p = runStart; p <= runEnd; p++) {
            const colIdx = colsSorted[p];
            const spec = rowDirtyMap[colIdx];
            if (spec.isId) hasIdInRun = true;
            valsRow.push(spec.val);
          }
          if (len === 1 && hasIdInRun) {
            targetTab.setCell(sheetRow, startCol + 1, valsRow[0], { isRef: true });
          } else if (hasIdInRun) {
            for (let p = 0; p < len; p++) {
              const colIdx = colsSorted[runStart + p];
              const spec = rowDirtyMap[colIdx];
              targetTab.setCell(sheetRow, colIdx + 1, spec.val, { isRef: Boolean(spec.isId) });
            }
          } else {
            targetTab.setRangeValues(sheetRow, startCol + 1, [valsRow]);
          }
          runStart = runEnd + 1;
        }
      });

      noteUpdates.forEach((n) => {
        targetTab.setNote(n.row, n.col, n.note);
      });
      const parentRow = data[rowIndices[0]] || [];
      localLogs.push(
        `[${sheetName}] Tidied Expense Slots: Row ${rowIndices[0] + 1}, ${parentRow[colClient] || "Unknown"} | ${parentRow[colJobName] || ""}`
      );
    }
  };

  let lastParentDirectCost = 0;
  let lastParentJobName = "";
  let lastParentWasRetainer = false;
  const projectGroupsNeedingRows = [];

  let i = 1;
  while (i < data.length) {
    const row = data[i];
    const rawType = String(row[colType] || "").toLowerCase();
    const jobName = String(row[colJobName] || "");
    const clientName = String(row[colClient] || "");
    const rawBudgetCell = row[colDirectCostBudget];
    if (isCollapsedFormulaCellLocal_(targetTab, i + 1, colDirectCostBudget + 1, rawBudgetCell)) {
      localLogs.push(`[${sheetName}] Skipped row ${i + 1}: collapsed/error Direct costs cell.`);
      const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
      i += 1 + childCount;
      continue;
    }
    const rawBudget = parseMoney(rawBudgetCell);

    if (sheetName === "Pipeline") {
      const likelihood = parseFloat(String(row[colLikelihood]).replace(/[^0-9.-]/g, ""));
      const isZeroLikelihood = colLikelihood !== -1 && likelihood === 0 && String(row[colLikelihood]).trim() !== "";
      const isCopied = colCopied !== -1 && String(row[colCopied]).trim().toLowerCase() === "yes";

      if (isZeroLikelihood || isCopied) {
        const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
        i += 1 + childCount;
        continue;
      }
    }

    const isVarRet = isVariableRetainerRow_(row);
    const isRetainerChild = !isVarRet && jobName !== "" && jobName === lastParentJobName && lastParentWasRetainer;
    const effectiveType = isRetainerChild ? "retainer" : rawType;

    // 1. RETAINER LOGIC
    if (effectiveType.includes("retainer") && !isVarRet) {
      let targetCost = 0;
      let isParentRow = false;
      let interval = 1;

      if (jobName !== lastParentJobName) {
        lastParentJobName = jobName;
        lastParentDirectCost = 0;
        lastParentWasRetainer = true;
      }

      if (!Number.isNaN(rawBudget) && rawBudget > 0) {
        lastParentDirectCost = rawBudget;
        isParentRow = isParentWithChildren_(i);
        targetCost = rawBudget;
      } else {
        const invAmt = colProjInvAmt !== -1 ? parseMoney(row[colProjInvAmt]) : 0;
        targetCost = invAmt > 0 ? lastParentDirectCost : 0;
      }

      if (i + 1 < data.length) {
        const nextRow = data[i + 1];
        if (String(nextRow[colJobName]) === jobName) {
          const d1 = row[colInv1Send] ? new Date(row[colInv1Send]) : null;
          const d2 = nextRow[colInv1Send] ? new Date(nextRow[colInv1Send]) : null;
          if (d1 && d2 && !Number.isNaN(d1.getTime()) && !Number.isNaN(d2.getTime())) {
            const diffMonths = (d2.getFullYear() - d1.getFullYear()) * 12 + (d2.getMonth() - d1.getMonth());
            if (diffMonths > 0) interval = diffMonths;
          }
        }
      }

      if (targetCost > 0 && interval > 1) {
        targetCost = targetCost * interval;
      }

      if (!isParentRow) {
        compactExpenseJobGroup_([i], true);
      }

      const { realFilled, manualIndices, emptyIndices } = analyseExpenseSlots_(row);

      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

      const hasDates =
        rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
      const gapNeeded = isParentRow || !hasDates ? 0 : targetCost - realFilled;
      const sheetRow = i + 1;
      let rowWasUpdated = false;
      let rowCreatedNewGap = false;

      const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      let invDateSource;
      const rawInv1Send = row[colInv1Send];
      const hasInv1Send = rawInv1Send && (rawInv1Send instanceof Date || String(rawInv1Send).trim() !== "");
      const parsedInv1Send = hasInv1Send ? new Date(rawInv1Send) : null;
      const isValidInv1Send = parsedInv1Send && !Number.isNaN(parsedInv1Send.getTime());

      const startMonthVal =
        startDate instanceof Date && !Number.isNaN(startDate.getTime())
          ? startDate.getFullYear() * 12 + startDate.getMonth()
          : -1;
      const sendMonthVal = isValidInv1Send ? parsedInv1Send.getFullYear() * 12 + parsedInv1Send.getMonth() : -1;

      if (isValidInv1Send && (startMonthVal === -1 || sendMonthVal >= startMonthVal)) {
        invDateSource = new Date(parsedInv1Send);
      } else {
        const baseDate = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date(nowDate);
        const maxDaysInMonth = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
        const safeDay = Math.min(retainerDayVal || 1, maxDaysInMonth);
        invDateSource = new Date(baseDate.getFullYear(), baseDate.getMonth(), safeDay);
      }
      invDateSource.setDate(
        Math.min(retainerDayVal, new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate())
      );
      const retainerInvDate = invDateSource;

      if (gapNeeded > 0.05 && !isParentRow) {
        const allocations = [];
        const amountPerMonth = gapNeeded / interval;
        for (let m = 0; m < interval; m++) {
          const allocDate = new Date(retainerInvDate);
          allocDate.setMonth(allocDate.getMonth() + m);
          allocations.push({ amt: amountPerMonth, date: allocDate });
        }

        const rawAllocDates = allocations.map((alloc) =>
          alloc.date instanceof Date ? new Date(alloc.date) : null
        );
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && alloc.date < todayMidnight) alloc.date = new Date(targetSeedDate);
        });

        const availableTargetSlots = [...manualIndices, ...emptyIndices].sort((a, b) => a - b);
        if (availableTargetSlots.length > 0) {
          const steps = Math.min(allocations.length, availableTargetSlots.length);
          for (let k = 0; k < steps; k++) {
            const slotIdx = availableTargetSlots[k];
            let amountToWrite = allocations[k].amt;
            let dateToWrite = allocations[k].date;
            const rawPlannedDate = rawAllocDates[k];
            if (k === steps - 1 && allocations.length > steps) {
              for (let j = k + 1; j < allocations.length; j++) amountToWrite += allocations[j].amt;
            }
            const currentVal = parseFloat(row[slots[slotIdx].amt]) || 0;
            const s = slots[slotIdx];
            const currentDateVal = row[s.date];
            const isExistingAuto = manualIndices.includes(slotIdx);
            const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
            let dateChanged = false;
            if (dateToWrite instanceof Date) {
              if (hasValidCurrentDate) {
                if (isConfTab && isExistingAuto && rawPlannedDate && rawPlannedDate < todayMidnight) {
                  dateToWrite = currentDateVal;
                  dateChanged = false;
                } else if (!isConfTab && dateToWrite < currentDateVal) {
                  dateChanged = false;
                } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
                  dateChanged = true;
                }
              } else {
                dateChanged = true;
              }
            }
            const currentDays = safeParseDays_(row[slots[slotIdx].days]);
            const daysMissing =
              manualIndices.includes(slotIdx) &&
              slots[slotIdx].days !== -1 &&
              (Number.isNaN(currentDays) || currentDays === 0);
            const isNewCreation = !manualIndices.includes(slotIdx) && currentVal === 0;
            if (
              Math.abs(currentVal - amountToWrite) > 0.01 ||
              (manualIndices.includes(slotIdx) && dateChanged) ||
              isNewCreation ||
              daysMissing
            ) {
              writeConfirmedManualEntry_(targetTab, sheetRow, slots[slotIdx], amountToWrite, dateToWrite, "Retainer Direct Cost", row);
              rowWasUpdated = true;
              const client = colClient !== -1 ? row[colClient] : "Unknown";
              const changes = [];
              if (Math.abs(currentVal - amountToWrite) > 0.01) {
                changes.push(`Amt: £${currentVal.toFixed(2)} -> £${amountToWrite.toFixed(2)}`);
              }
              if (dateChanged) {
                const oldD =
                  currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
                const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
                changes.push(`Date: ${oldD} -> ${newD}`);
              }
              if (daysMissing) changes.push(`Days: ${currentDays || 0} -> 30`);
              if (isNewCreation && changes.length === 0) changes.push(`Amt: £${amountToWrite.toFixed(2)}`);
              const slotNum = slotIdx + 1;
              if (isNewCreation) {
                rowCreatedNewGap = true;
                localLogs.push(
                  `[${sheetName}] Created Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              } else if (changes.length > 0) {
                localLogs.push(
                  `[${sheetName}] Changed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              }
            }
          }
        }
        if (manualIndices.length > allocations.length) {
          const slotsUsed = Math.min(allocations.length, [...manualIndices, ...emptyIndices].length);
          if (manualIndices.length > slotsUsed) {
            for (let k = slotsUsed; k < manualIndices.length; k++) {
              clearConfirmedSlot_(targetTab, sheetRow, slots[manualIndices[k]]);
              rowWasUpdated = true;
              const client = colClient !== -1 ? row[colClient] : "Unknown";
              localLogs.push(
                `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${manualIndices[k] + 1})`
              );
            }
          }
        }
      } else if (manualIndices.length > 0) {
        const client = colClient !== -1 ? row[colClient] : "Unknown";
        manualIndices.forEach((idx) => {
          clearConfirmedSlot_(targetTab, sheetRow, slots[idx]);
          rowWasUpdated = true;
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${idx + 1}) - Balanced`
          );
        });
      }

      if (rowWasUpdated) totalUpdates++;
      if (rowCreatedNewGap) newGaps++;
      i++;
      continue;
    }

    // 2. PROJECT LOGIC (Parent/Child support)
    lastParentDirectCost = 0;
    lastParentJobName = "";
    lastParentWasRetainer = false;

    if (isParentWithChildren_(i)) {
      const childCount = countChildRows_(i);
      const groupIndices = [];
      for (let gIdx = 0; gIdx <= childCount; gIdx++) groupIndices.push(i + gIdx);
      compactExpenseJobGroup_(groupIndices, false);

      let parentDirectCost = !Number.isNaN(rawBudget) ? rawBudget : 0;
      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

      const parentStartDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const parentEndDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      const hasDates =
        rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";

      const parentSlotAnalysis = analyseExpenseSlots_(row);

      let totalExpensed = parentSlotAnalysis.realFilled;
      for (let c = 1; c <= childCount; c++) {
        const childAnalysis = analyseExpenseSlots_(data[i + c]);
        totalExpensed += childAnalysis.realFilled;
      }

      if (isVarRet && sheetName === "Confirmed" && colDirectCostBudget !== -1 && totalExpensed > parentDirectCost + 0.01) {
        const bumpedCost = Math.round(totalExpensed * 100) / 100;
        const existingFormula = targetTab.getFormula(i + 1, colDirectCostBudget + 1);
        if (!existingFormula) {
          const prevCost = parentDirectCost;
          targetTab.setCell(i + 1, colDirectCostBudget + 1, bumpedCost);
          data[i][colDirectCostBudget] = bumpedCost;
          row[colDirectCostBudget] = bumpedCost;
          parentDirectCost = bumpedCost;
          totalUpdates++;
          localLogs.push(
            `[${sheetName}] Auto-bumped Variable Retainer Direct Costs: Row ${i + 1}, ${clientName} | ${jobName} (£${prevCost.toFixed(2)} -> £${bumpedCost.toFixed(2)})`
          );
        } else {
          localLogs.push(
            `[${sheetName}] Variable Retainer Direct Costs exceeded forecast on Row ${i + 1} (${clientName} | ${jobName}) but Col AH contains formula ${existingFormula} — left unchanged.`
          );
        }
      }

      const groupGap = hasDates ? parentDirectCost - totalExpensed : 0;
      if (groupGap > 0.05) {
        let groupXeroCount = 3 - (parentSlotAnalysis.manualIndices.length + parentSlotAnalysis.emptyIndices.length);
        let groupLatestRealDate = parentSlotAnalysis.latestRealDate || null;
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          groupXeroCount += 3 - (childAnalysis.manualIndices.length + childAnalysis.emptyIndices.length);
          if (
            childAnalysis.latestRealDate &&
            (!groupLatestRealDate || childAnalysis.latestRealDate.getTime() > groupLatestRealDate.getTime())
          ) {
            groupLatestRealDate = childAnalysis.latestRealDate;
          }
        }

        const allocations = calculateProjectSplit_(
          groupGap,
          expenseLogicMode,
          parentStartDate,
          parentEndDate,
          retainerDayVal,
          groupXeroCount,
          groupLatestRealDate
        );

        const rawAllocDates = allocations.map((alloc) =>
          alloc.date instanceof Date ? new Date(alloc.date) : null
        );
        allocations.forEach((alloc) => {
          if (alloc.date instanceof Date && alloc.date < todayMidnight) alloc.date = new Date(targetSeedDate);
        });

        const allGroupAutoSlots = [];
        const allGroupEmptySlots = [];
        parentSlotAnalysis.manualIndices.forEach((slotIdx) => {
          allGroupAutoSlots.push({ dataIdx: i, slotIdx });
        });
        parentSlotAnalysis.emptyIndices.forEach((slotIdx) => {
          allGroupEmptySlots.push({ dataIdx: i, slotIdx });
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          childAnalysis.manualIndices.forEach((slotIdx) => {
            allGroupAutoSlots.push({ dataIdx: i + c, slotIdx });
          });
          childAnalysis.emptyIndices.forEach((slotIdx) => {
            allGroupEmptySlots.push({ dataIdx: i + c, slotIdx });
          });
        }
        const groupAvailableSlots = [...allGroupAutoSlots, ...allGroupEmptySlots].sort(
          (a, b) => a.dataIdx - b.dataIdx || a.slotIdx - b.slotIdx
        );

        if (groupAvailableSlots.length >= allocations.length) {
          allocations.forEach((alloc, idx) => {
            const entry = groupAvailableSlots[idx];
            if (!entry) return;
            const rowData = data[entry.dataIdx];
            const currentVal = parseFloat(rowData[slots[entry.slotIdx].amt]) || 0;
            const s = slots[entry.slotIdx];
            const currentDateVal = rowData[s.date];
            let dateToWrite = alloc.date;
            const rawPlannedDate = rawAllocDates[idx];
            const isManual = !isPaidSlot_(rowData, s) && isPlaceholderExpenseId_(rowData[s.id]);
            const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
            let dateChanged = false;
            if (dateToWrite instanceof Date) {
              if (hasValidCurrentDate) {
                if (isConfTab && isManual && rawPlannedDate && rawPlannedDate < todayMidnight) {
                  dateToWrite = currentDateVal;
                  dateChanged = false;
                } else if (!isConfTab && dateToWrite < currentDateVal) {
                  dateChanged = false;
                } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
                  dateChanged = true;
                }
              } else {
                dateChanged = true;
              }
            }
            const isNewCreation = !isManual && currentVal === 0;

            if (Math.abs(currentVal - alloc.amt) > 0.01 || dateChanged || isNewCreation) {
              writeConfirmedManualEntry_(
                targetTab,
                entry.dataIdx + 1,
                slots[entry.slotIdx],
                alloc.amt,
                dateToWrite,
                "Project Direct Cost",
                rowData
              );
              totalUpdates++;
              const client = colClient !== -1 ? rowData[colClient] : clientName || "Unknown";
              const jName = colJobName !== -1 ? rowData[colJobName] : jobName || "Unknown";
              const changes = [];
              if (Math.abs(currentVal - alloc.amt) > 0.01) {
                changes.push(`Amt: £${currentVal.toFixed(2)} -> £${alloc.amt.toFixed(2)}`);
              }
              if (dateChanged) {
                const oldD =
                  currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
                const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
                changes.push(`Date: ${oldD} -> ${newD}`);
              }
              if (isNewCreation && changes.length === 0) changes.push(`Amt: £${alloc.amt.toFixed(2)}`);
              const slotNum = entry.slotIdx + 1;
              if (isNewCreation) {
                localLogs.push(
                  `[${sheetName}] Created Placeholder Gap: Row ${entry.dataIdx + 1}, ${client} | ${jName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              } else if (changes.length > 0) {
                localLogs.push(
                  `[${sheetName}] Changed Placeholder Gap: Row ${entry.dataIdx + 1}, ${client} | ${jName} (Slot ${slotNum}) - ${changes.join(", ")}`
                );
              }
            }
          });

          for (let g = allocations.length; g < groupAvailableSlots.length; g++) {
            const ge = groupAvailableSlots[g];
            if (!isPaidSlot_(data[ge.dataIdx], slots[ge.slotIdx]) && isPlaceholderExpenseId_(data[ge.dataIdx][slots[ge.slotIdx].id])) {
              clearConfirmedSlot_(targetTab, ge.dataIdx + 1, slots[ge.slotIdx], data[ge.dataIdx]);
              totalUpdates++;
              const client = colClient !== -1 ? data[ge.dataIdx][colClient] : clientName || "Unknown";
              const jName = colJobName !== -1 ? data[ge.dataIdx][colJobName] : jobName || "Unknown";
              localLogs.push(
                `[${sheetName}] Removed Placeholder Gap: Row ${ge.dataIdx + 1}, ${client} | ${jName} (Slot ${ge.slotIdx + 1}) - Balanced`
              );
            }
          }
        } else {
          projectGroupsNeedingRows.push({
            insertAfter: i + childCount,
            sheetRow: i + 1,
            client: clientName,
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: groupGap,
            date: parentEndDate,
            startDate: parentStartDate,
            latestRealDate: groupLatestRealDate,
          });
        }
      } else {
        parentSlotAnalysis.manualIndices.forEach((idx) => {
          clearConfirmedSlot_(targetTab, i + 1, slots[idx], row);
          totalUpdates++;
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${i + 1}, ${clientName} | ${jobName} (Slot ${idx + 1}) - Balanced`
          );
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseExpenseSlots_(data[i + c]);
          const childClient = colClient !== -1 ? data[i + c][colClient] : clientName;
          const childJob = colJobName !== -1 ? data[i + c][colJobName] : jobName;
          childAnalysis.manualIndices.forEach((idx) => {
            clearConfirmedSlot_(targetTab, i + c + 1, slots[idx], data[i + c]);
            totalUpdates++;
            localLogs.push(
              `[${sheetName}] Removed Placeholder Gap: Row ${i + c + 1}, ${childClient} | ${childJob} (Slot ${idx + 1}) - Balanced`
            );
          });
        }
      }

      totalUpdates += cleanupEmptyTrailingProjectChildRows_(
        targetTab,
        sheetName,
        data,
        i,
        childCount,
        { colClient, colJobName, colVAT, colType, colStart, colRevenue: colDirectCostBudget, colRech: colRechargedBudget },
        null,
        localLogs
      );

      i += 1 + childCount;
      continue;
    }

    // 3. STANDALONE PROJECT
    compactExpenseJobGroup_([i], false);
    let targetCost = !Number.isNaN(rawBudget) ? rawBudget : 0;
    const { realFilled, manualIndices, emptyIndices } = analyseExpenseSlots_(row);
    const sheetRow = i + 1;

    if (isVarRet && sheetName === "Confirmed" && colDirectCostBudget !== -1 && realFilled > targetCost + 0.01) {
      const bumpedCost = Math.round(realFilled * 100) / 100;
      const existingFormula = targetTab.getFormula(sheetRow, colDirectCostBudget + 1);
      if (!existingFormula) {
        const prevCost = targetCost;
        targetTab.setCell(sheetRow, colDirectCostBudget + 1, bumpedCost);
        data[i][colDirectCostBudget] = bumpedCost;
        row[colDirectCostBudget] = bumpedCost;
        targetCost = bumpedCost;
        totalUpdates++;
        localLogs.push(
          `[${sheetName}] Auto-bumped Variable Retainer Direct Costs: Row ${sheetRow}, ${clientName} | ${jobName} (£${prevCost.toFixed(2)} -> £${bumpedCost.toFixed(2)})`
        );
      } else {
        localLogs.push(
          `[${sheetName}] Variable Retainer Direct Costs exceeded forecast on Row ${sheetRow} (${clientName} | ${jobName}) but Col AH contains formula ${existingFormula} — left unchanged.`
        );
      }
    }

    const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
    const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];

    const hasDates =
      rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
    const gapNeeded = hasDates ? targetCost - realFilled : 0;

    let rowWasUpdated = false;
    let rowCreatedNewGap = false;

    const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
    const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);

    if (gapNeeded > 0.05) {
      const s1_real = parseMoney(row[slots[0].amt]) > 0 && (isPaidSlot_(row, slots[0]) || !isPlaceholderExpenseId_(row[slots[0].id]));
      const s2_real = parseMoney(row[slots[1].amt]) > 0 && (isPaidSlot_(row, slots[1]) || !isPlaceholderExpenseId_(row[slots[1].id]));
      const s3_real = parseMoney(row[slots[2].amt]) > 0 && (isPaidSlot_(row, slots[2]) || !isPlaceholderExpenseId_(row[slots[2].id]));
      const realExpSlots = [s1_real ? slots[0] : null, s2_real ? slots[1] : null, s3_real ? slots[2] : null].filter(Boolean);
      const xeroCount = realExpSlots.length;
      let latestRealDate = null;
      realExpSlots.forEach((s) => {
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      });

      const splitRules = calculateProjectSplit_(
        gapNeeded,
        expenseLogicMode,
        startDate,
        endDate,
        retainerDayVal,
        xeroCount,
        latestRealDate
      );

      const availableSlotsHere = Math.max(0, 3 - xeroCount);
      const currentRules = splitRules.slice(0, availableSlotsHere);
      let overflowAmt = splitRules.slice(availableSlotsHere).reduce((sum, r) => sum + r.amt, 0);
      const rawRuleDates = currentRules.map((rule) =>
        rule.date instanceof Date ? new Date(rule.date) : null
      );
      currentRules.forEach((rule) => {
        if (rule.date instanceof Date && rule.date < todayMidnight) rule.date = new Date(targetSeedDate);
      });

      const availableTargetSlots = [...manualIndices, ...emptyIndices].sort((a, b) => a - b);

      currentRules.forEach((rule, rIdx) => {
        if (rIdx < availableTargetSlots.length) {
          const slotIdx = availableTargetSlots[rIdx];
          const s = slots[slotIdx];
          const currentAmt = parseFloat(row[s.amt]) || 0;
          const currentDate = row[s.date];
          let dateToWrite = rule.date;
          const rawPlannedDate = rawRuleDates[rIdx];
          const isManual = !isPaidSlot_(row, s) && isPlaceholderExpenseId_(row[s.id]);
          const hasValidCurrentDate = currentDate instanceof Date && !Number.isNaN(currentDate.getTime());
          let dateChanged = false;

          if (dateToWrite instanceof Date) {
            if (hasValidCurrentDate) {
              if (isConfTab && isManual && rawPlannedDate && rawPlannedDate < todayMidnight) {
                dateToWrite = currentDate;
                dateChanged = false;
              } else if (!isConfTab && dateToWrite < currentDate) {
                dateChanged = false;
              } else if (Math.abs(dateToWrite.getTime() - currentDate.getTime()) > 172800000) {
                dateChanged = true;
              }
            } else {
              dateChanged = true;
            }
          }

          const isNewCreation = !isManual && currentAmt === 0;

          if (Math.abs(currentAmt - rule.amt) > 0.01 || dateChanged || isNewCreation) {
            writeConfirmedManualEntry_(targetTab, sheetRow, s, rule.amt, dateToWrite, "Project Direct Cost", row);
            rowWasUpdated = true;
            const client = colClient !== -1 ? row[colClient] : "Unknown";
            const changes = [];
            if (Math.abs(currentAmt - rule.amt) > 0.01) {
              changes.push(`Amt: £${currentAmt.toFixed(2)} -> £${rule.amt.toFixed(2)}`);
            }
            if (dateChanged) {
              const oldD =
                currentDate instanceof Date ? formatGasDate(currentDate, "Europe/London", "dd-MMM") : "Blank";
              const newD = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
              changes.push(`Date: ${oldD} -> ${newD}`);
            }
            if (isNewCreation && changes.length === 0) changes.push(`Amt: £${rule.amt.toFixed(2)}`);
            const slotNum = slotIdx + 1;
            if (isNewCreation) {
              rowCreatedNewGap = true;
              localLogs.push(
                `[${sheetName}] Created Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
              );
            } else if (changes.length > 0) {
              localLogs.push(
                `[${sheetName}] Changed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${slotNum}) - ${changes.join(", ")}`
              );
            }
          }
        } else {
          overflowAmt += rule.amt;
        }
      });

      if (overflowAmt > 0.05) {
        const overflowRules = availableTargetSlots.length >= currentRules.length ? splitRules.slice(availableSlotsHere) : null;
        projectGroupsNeedingRows.push({
          insertAfter: i,
          client: clientName,
          job: jobName,
          vat: colVAT !== -1 ? row[colVAT] : "",
          gapAmount: overflowAmt,
          date: endDate,
          startDate,
          latestRealDate,
          overflowRules,
        });
      }

      if (manualIndices.length > currentRules.length) {
        const slotsUsed = Math.min(currentRules.length, availableTargetSlots.length);
        for (let k = slotsUsed; k < manualIndices.length; k++) {
          clearConfirmedSlot_(targetTab, sheetRow, slots[manualIndices[k]]);
          rowWasUpdated = true;
          const client = colClient !== -1 ? row[colClient] : "Unknown";
          localLogs.push(
            `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${manualIndices[k] + 1}) - Balanced`
          );
        }
      }
    } else if (manualIndices.length > 0) {
      const client = colClient !== -1 ? row[colClient] : "Unknown";
      manualIndices.forEach((idx) => {
        clearConfirmedSlot_(targetTab, sheetRow, slots[idx]);
        rowWasUpdated = true;
        localLogs.push(
          `[${sheetName}] Removed Placeholder Gap: Row ${sheetRow}, ${client} | ${jobName} (Slot ${idx + 1}) - Balanced`
        );
      });
    }

    if (rowWasUpdated) totalUpdates++;
    if (rowCreatedNewGap) newGaps++;
    i++;
  }

  // POST-LOOP: Create overflow child rows (Bottom-Up)
  if (projectGroupsNeedingRows.length > 0) {
    projectGroupsNeedingRows.sort((a, b) => b.insertAfter - a.insertAfter);
    projectGroupsNeedingRows.forEach((job) => {
      const liveData = targetTab.getValues();
      let liveLastRow = 0;
      for (let r = liveData.length - 1; r >= 0; r--) {
        if (liveData[r].slice(0, 39).some((c) => c !== "" && c !== null)) {
          liveLastRow = r + 1;
          break;
        }
      }

      const currentMax = targetTab.getMaxRows();
      if (currentMax - (liveLastRow + 1) < 1) targetTab.insertRowsAfter(currentMax, 5);

      const sourceStartRow = liveLastRow + 2;
      targetTab.moveRows(sourceStartRow, 1, job.insertAfter + 2);

      const newChildRow = job.insertAfter + 2;
      const pStart = job.startDate || new Date(nowDate);
      const fourthMonthStart = new Date(pStart.getFullYear(), pStart.getMonth() + 3, retainerDayVal);

      if (colClient !== -1) targetTab.setCell(newChildRow, colClient + 1, sanitizeSheetCell_(job.client));
      if (colJobName !== -1) targetTab.setCell(newChildRow, colJobName + 1, sanitizeSheetCell_(job.job));
      if (colVAT !== -1) targetTab.setCell(newChildRow, colVAT + 1, sanitizeSheetCell_(job.vat));

      const overflowRules =
        Array.isArray(job.overflowRules) && job.overflowRules.length > 0
          ? job.overflowRules
          : calculateProjectSplit_(
            job.gapAmount,
            expenseLogicMode,
            fourthMonthStart,
            job.date,
            retainerDayVal,
            0,
            job.latestRealDate || null
          );
      overflowRules.forEach((rule, idx) => {
        if (idx < 3) {
          const safeRuleDate =
            rule.date instanceof Date && rule.date < todayMidnight ? new Date(targetSeedDate) : rule.date;
          writeConfirmedManualEntry_(targetTab, newChildRow, slots[idx], rule.amt, safeRuleDate, "Project Direct Cost");
        }
      });

      totalUpdates++;
      newGaps++;
      localLogs.push(
        `[${sheetName}] MOVING ROW: Source [${sourceStartRow}] -> Destination [${newChildRow}] for ${job.client} | ${job.job}. (Overflow handling)`
      );
      try {
        targetTab.shiftRowGroupDepth(newChildRow, 1, 1);
        targetTab.unhideRow(newChildRow, 1);
      } catch { }
    });
  }

  return { totalUpdates, newGaps, logs: localLogs };
}

export function evaluateAuditAllOutgoingsGaps_({
  keyInfoTab,
  alertTab,
  outgoingsTab,
  confirmedTab,
  pipelineTab,
  confCalcsTab,
  pipeCalcsTab,
  writeToSheet = false,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return {
      count: 0,
      strictCount: 0,
      logs: ["Error: Audit Expense Gaps - " + e.message],
      hasError: true,
      error: e.message,
    };
  }

  let totalFixesCount = 0;
  let strictGapCount = 0;
  const logDetails = [];

  if (!outgoingsTab) {
    return {
      count: 0,
      strictCount: 0,
      logs: ["Error: Audit Expense Gaps - 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  // PART 1: OUTGOINGS AUDIT
  {
    const maxRow = outgoingsTab.getLastRow();
    const maxCol = outgoingsTab.getLastColumn();
    const values = maxRow > 0 && maxCol > 0 ? outgoingsTab.getValues(1, 1, maxRow, maxCol) : [];
    const notes = maxRow > 0 && maxCol > 0 ? outgoingsTab.getNotes(1, 1, maxRow, maxCol) : [];
    const headers = values[0] || [];
    let updatesMade = false;
    const changedRowIndices = new Set();

    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayDateObj = new Date(today.getFullYear(), today.getMonth(), 28);
    const currentPayDateStr = fmtDate_(currentPayDateObj);
    const adjustEstDates = (estDates) => {
      const payDateCheck = new Date(estDates.pay);
      if (!Number.isNaN(payDateCheck.getTime()) && payDateCheck < currentMonthStart) {
        estDates.pay = currentPayDateStr;
      }
      return estDates;
    };

    const colA = values.map((r) => String(r[0]).trim().toLowerCase());
    const startRowIdx = colA.findIndex((v) => v === "contractors" || v.includes("contractors"));
    const endRowIdx = colA.findIndex((v) => v.includes("total contractor cost") || v.includes("total contr. cost"));
    const hasContractorSection = startRowIdx !== -1 && endRowIdx !== -1;
    const isTargetColumn = (c) => (c >= 6 && c <= 17) || (c >= 21 && c <= 32) || (c >= 36 && c <= 47);
    const a112Val = parseFloat(values[111]?.[0]);
    const makingUpCosDisabled = !Number.isFinite(a112Val) || a112Val === 0;

    for (let r = 0; r < maxRow; r++) {
      const rowNameLower = String(values[r]?.[0] || "").trim().toLowerCase();
      const rowMarkerD = String(values[r]?.[3] || "").trim().toUpperCase();
      if (
        r + 1 === 112 ||
        rowMarkerD === "ZERO? -->" ||
        r + 1 === 225 ||
        r + 1 === 226 ||
        rowNameLower === "recharged expenses (forecast)" ||
        rowNameLower === "recharged expenses recovery"
      ) {
        continue;
      }
      const recTiming = String(values[r]?.[2] || "Curr");
      const payTiming = String(values[r]?.[3] || "Curr");
      const inContractorZone = hasContractorSection && r > startRowIdx && r < endRowIdx;

      for (let c = 0; c < maxCol; c++) {
        let note = notes[r]?.[c] || "";
        if (!note && !(inContractorZone && isTargetColumn(c))) continue;

        const rawCellVal = values[r]?.[c];
        const rawStr = String(rawCellVal ?? "").trim();
        const isMakingUpCosRow = r + 1 === 111 || (colA[r] || "").startsWith("making up cos");
        if (makingUpCosDisabled && isMakingUpCosRow && !note && rawStr === "") {
          continue;
        }
        const cellVal = parseFloat(rawCellVal);
        if (
          isCollapsedFormulaCellLocal_(outgoingsTab, r + 1, c + 1, rawCellVal) ||
          (Number.isNaN(cellVal) && rawStr !== "")
        ) {
          logDetails.push(`[Outgoings] Skipped collapsed/error cell at row ${r + 1}, col ${c + 1}`);
          continue;
        }
        const isZero = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
        const contractor = values[r]?.[0] || "Row " + (r + 1);
        const monthStr =
          headers[c] instanceof Date ? formatGasDate(headers[c], "Europe/London", "MMM yyyy") : "Col " + (c + 1);

        // Step 1: Cleanup Zero Values with App ID
        if (isZero && note && note.includes("{App ID:")) {
          const firstDataIdx = note.indexOf("{App ID:");
          notes[r][c] = firstDataIdx > 0 ? note.substring(0, firstDataIdx).trim() : "";
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
          logDetails.push(`[Outgoings] Cleared Zero Value - ${monthStr}, ${contractor}`);
          continue;
        }

        // Step 2: Single Manual Gap Adjuster
        if (
          note &&
          !note.includes("{App ID: UNRECON-GAP") &&
          !note.includes("{App ID: PLACE-GAP") &&
          !note.includes("{App ID: MANUAL-GAP")
        ) {
          const manualMatches = note.match(/\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);
          const realMatches = note.match(/\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);

          if (manualMatches && manualMatches.length === 1 && (!realMatches || realMatches.length === 0)) {
            const amtMatch = note.match(/\{Amt:\s*(.*?)\}/);
            if (amtMatch && amtMatch[1]) {
              const manualAmt = parseFloat(amtMatch[1]) || 0;
              if (Math.abs(cellVal - manualAmt) > 0.01) {
                note = note.replace(/\{Amt:\s*(.*?)\}/, `{Amt: ${cellVal.toFixed(2)}}`);
                notes[r][c] = note;
                totalFixesCount++;
                updatesMade = true;
                changedRowIndices.add(r);
                logDetails.push(
                  `[Outgoings] Adjusted Manual Entry - ${monthStr} row ${r + 1}, ${contractor}: £${manualAmt} -> £${cellVal.toFixed(2)}`
                );
                continue;
              }
            }
          }
        }

        // Step 3: Date & Status Refresh
        if (note && note.includes("{App ID:")) {
          const headerDate = headers[c];
          if (headerDate instanceof Date) {
            let estDates = calculateEstDates_(headerDate, recTiming, payTiming);
            estDates = adjustEstDates(estDates);

            const blockRegex = /(\{App ID: [^}]+\}.*?)(\{Description:)/g;
            const originalNote = note;
            note = note.replace(blockRegex, (match, content, descTag) => {
              const statusMatch = content.match(/\{Status:\s*(.*?)\}/);
              if (statusMatch) {
                const status = statusMatch[1].trim().toLowerCase();
                if (status === "paid" || status === "complete") {
                  return match;
                }
              }

              let newContent = content;
              if (!newContent.includes("{Status:")) {
                newContent = newContent.replace(/(\{Amt:.*?\})/, "$1{Status: }");
              }

              newContent = newContent.replace(/\{Rec date:\s*\}/g, `{Rec date: ${estDates.rec}}`);
              newContent = newContent.replace(/\{Pay date:\s*\}/g, `{Pay date: ${estDates.pay}}`);

              if (!newContent.includes("{Rec date:")) newContent += `{Rec date: ${estDates.rec}}`;
              if (!newContent.includes("{Pay date:")) newContent += `{Pay date: ${estDates.pay}}`;

              return newContent + descTag;
            });
            if (note !== originalNote) {
              notes[r][c] = note;
              totalFixesCount++;
              updatesMade = true;
              changedRowIndices.add(r);
              logDetails.push(`[Outgoings] Refreshed Date/Status - ${monthStr}, ${contractor}`);
            }
          }
        }

        // Step 4: Manual Entry Creation (Contractor)
        if (hasContractorSection && r > startRowIdx && r < endRowIdx && isTargetColumn(c)) {
          if (!isZero && (!note || !note.includes("{App ID:"))) {
            const headerDate = headers[c];
            let dateStr = "UNK";
            let estDates = { rec: "", pay: "" };
            if (headerDate instanceof Date) {
              dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            const fullName = String(values[r]?.[0] || "Row").trim();
            const shortCode = fullName.slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
            const rand = Math.floor(1000 + Math.random() * 9000);
            const manualID = `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
            note = `{App ID: ${sanitizeOutgoingsNoteField_(manualID)}}{Amt: ${cellVal.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Placeholder Entry - ${sanitizeOutgoingsNoteField_(fullName)}}`;
            notes[r][c] = note;

            totalFixesCount++;
            updatesMade = true;
            changedRowIndices.add(r);
            logDetails.push(`[Outgoings] Created Manual Entry - ${monthStr}, ${fullName}: £${cellVal.toFixed(2)}`);
          }
        }

        // Step 5: Gap Calculation (UNRECON-GAP)
        if (!note || !note.includes("{App ID:")) continue;
        let sumRealApps = 0;
        const amtRegex = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        let match;
        while ((match = amtRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }
        const manRegex = /\{App ID: (?:PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        while ((match = manRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }

        const neededGap = cellVal - sumRealApps;
        const gapIDRegex = /\{App ID: (?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP).*?\}[^\n]*/i;
        const existingGapMatch = note.match(gapIDRegex);
        let existingGapAmt = 0;
        if (existingGapMatch) {
          const amtMatch = existingGapMatch[0].match(/\{Amt:\s*(.*?)\}/);
          if (amtMatch) existingGapAmt = parseFloat(amtMatch[1]) || 0;
        }

        let newNote = note;
        if (Math.abs(neededGap) > 0.01) {
          let gapID = "";
          let estDates = { rec: "", pay: "" };
          let currentMonthStr = "Unknown";
          if (headers[c] instanceof Date) {
            currentMonthStr = formatGasDate(headers[c], "Europe/London", "MMM yyyy");
          }

          if (existingGapMatch) {
            const idMatch = existingGapMatch[0].match(/\{App ID: (.*?)\}/);
            gapID = idMatch ? idMatch[1] : "UNRECON-GAP";
            const headerDate = headers[c];
            if (headerDate instanceof Date) {
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            if (Math.abs(neededGap - existingGapAmt) > 0.01) {
              logDetails.push(
                `[Outgoings] Adjusted Gap - ${currentMonthStr} Row ${r + 1}, ${contractor}: £${existingGapAmt.toFixed(2)} -> £${neededGap.toFixed(2)}`
              );
            }
          } else {
            const headerDate = headers[c];
            let dateStr = "UNK";
            if (headerDate instanceof Date) {
              dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
              estDates = calculateEstDates_(headerDate, recTiming, payTiming);
              estDates = adjustEstDates(estDates);
            }
            const rowName = String(values[r]?.[0] || "Row").slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
            const rand = Math.floor(1000 + Math.random() * 9000);
            gapID = `UNRECON-GAP-${dateStr}-${rowName}-${rand}`;

            strictGapCount++;
            logDetails.push(
              `[Outgoings] Created Gap - ${currentMonthStr} Row ${r + 1}, ${contractor}: £${neededGap.toFixed(2)} added`
            );
          }

          const gapBlock = `{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${neededGap.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`;
          if (existingGapMatch) {
            if (Math.abs(neededGap - existingGapAmt) > 0.01) newNote = newNote.replace(gapIDRegex, gapBlock);
          } else {
            newNote += "\n" + gapBlock;
          }
        } else if (Math.abs(neededGap) < 0.01 && existingGapMatch) {
          newNote = newNote.replace(gapIDRegex, "").trim();
          logDetails.push(`[Outgoings] Removed Gap - ${monthStr}, ${contractor}: Balanced`);
          // Verbatim double-increment on balanced gap deletion
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
        }

        if (newNote !== notes[r][c]) {
          notes[r][c] = newNote;
          totalFixesCount++;
          updatesMade = true;
          changedRowIndices.add(r);
        }
      }
    }

    if (updatesMade) {
      if (changedRowIndices.size > 0 && changedRowIndices.size <= 15) {
        for (const r of changedRowIndices) {
          outgoingsTab.setNotes(r + 1, 1, [notes[r]]);
        }
      } else if (maxRow > 0 && maxCol > 0) {
        outgoingsTab.setNotes(1, 1, notes);
      }
    }
  }

  // PART 2 & 3: CONFIRMED & PIPELINE AUDIT
  if (confirmedTab) {
    const result = runExpenseSheetAudit_({
      targetTab: confirmedTab,
      calcsTab: confCalcsTab,
      alertTab,
      sheetName: "Confirmed",
      nowDate,
      pushDays,
    });
    totalFixesCount += result.totalUpdates;
    if (result.logs && result.logs.length > 0) logDetails.push(...result.logs);
  }

  if (pipelineTab) {
    const result = runExpenseSheetAudit_({
      targetTab: pipelineTab,
      calcsTab: pipeCalcsTab,
      alertTab,
      sheetName: "Pipeline",
      nowDate,
      pushDays,
    });
    totalFixesCount += result.totalUpdates;
    if (result.logs && result.logs.length > 0) logDetails.push(...result.logs);
  }

  if (alertTab && writeToSheet) {
    alertTab.setCell(2, 56, strictGapCount, { recordRemote: false }); // BD2
  }

  return { count: totalFixesCount, strictCount: strictGapCount, logs: logDetails };
}

// ============================================================================
// 5. STALE CONFIRMED & OVERDUE OUTGOINGS SWEEPS (`7_Cost_Sync.gs:3963-4276`)
// ============================================================================

export function evaluateUpdateStaleExpensesInConfirmed_({
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) {
    return { count: 0, logs: [] };
  }
  const updateOverdueDaysEnabled =
    String(alertTab ? getTabCellValue_(alertTab, "B47") : "").trim().toLowerCase() === "yes";

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Expenses - " + e.message], hasError: true, error: e.message };
  }

  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Expenses - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const data = confirmedTab.getValues();
  if (data.length < 2) return { count: 0, logs: [] };

  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase().replace(/\s+/g, " "));
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + effectivePushDays);
  const fmt = (d) => formatGasDate(d, "Europe/London", "dd-MMM-yy");
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HHmm");

  let updates = 0;
  const logs = [];

  const findCol = (variations) => {
    for (const v of variations) {
      const idx = headers.indexOf(v);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = findCol([`dir inv ${slot} status`, `direct inv ${slot} status`]);
      const recDateColIdx = findCol([`direct inv ${slot} rec date`, `dir inv ${slot} rec date`]);
      const daysColIdx = findCol([`dir inv ${slot} days to pay`, `direct inv ${slot} days to pay`]);
      const idColIdx = findCol([`dir inv ${slot} app id`, `direct inv ${slot} app id`]);
      if (statusColIdx === -1 || recDateColIdx === -1 || daysColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim();
      const recDateVal = row[recDateColIdx];
      const daysVal = safeParseDays_(row[daysColIdx]) || 0;

      if (recDateVal instanceof Date && !Number.isNaN(recDateVal.getTime())) {
        const recDate = new Date(recDateVal);
        recDate.setHours(0, 0, 0, 0);

        if (statusVal === "") {
          if (recDate < today) {
            const newRecDate = new Date(targetDate);
            confirmedTab.setCell(i + 1, recDateColIdx + 1, newRecDate);
            const oldNote = confirmedTab.getNote(i + 1, recDateColIdx + 1);
            const noteText = `${timestamp}: Receive date changed from ${fmt(recDate)} to ${fmt(newRecDate)}`;
            confirmedTab.setNote(i + 1, recDateColIdx + 1, oldNote ? `${noteText}\n\n${oldNote}` : noteText);

            const amtColIdx = findCol([
              `direct inv ${slot} amt`,
              `dir inv ${slot} amt`,
              `direct inv ${slot} amount`,
              `dir inv ${slot} amount`,
            ]);
            let amtStr = "";
            if (amtColIdx !== -1) {
              const rawAmt = row[amtColIdx];
              const numAmt =
                typeof rawAmt === "number" ? rawAmt : parseFloat(String(rawAmt || "").replace(/[^0-9.-]+/g, "")) || 0;
              if (numAmt > 0) {
                amtStr = `£${numAmt.toLocaleString("en-GB", {
                  minimumFractionDigits: numAmt % 1 === 0 ? 0 : 2,
                  maximumFractionDigits: 2,
                })} - `;
              }
            }

            const client = row[headers.indexOf("client")] || "Unknown";
            const job = row[headers.indexOf("job name")] || "Unknown";
            const appIdVal = idColIdx !== -1 ? row[idColIdx] : "";
            const isAutoPlaceholder = isPlaceholderExpenseId_(appIdVal);

            logs.push(
              isAutoPlaceholder
                ? `[Confirmed] Auto-Placeholder Expense - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${amtStr}Date moved ${fmt(recDate)} -> ${fmt(newRecDate)}`
                : `[Confirmed] Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${amtStr}Rec Date updated ${fmt(recDate)} -> ${fmt(newRecDate)}`
            );
            updates++;
          }
        } else if (
          updateOverdueDaysEnabled &&
          (statusVal === "Received" || statusVal.toLowerCase() === "part-paid (balance)")
        ) {
          const payDate = new Date(recDate);
          payDate.setDate(recDate.getDate() + daysVal);
          payDate.setHours(0, 0, 0, 0);

          if (payDate < today) {
            const newDays = Math.max(1, Math.round((targetDate.getTime() - recDate.getTime()) / 86400000));
            if (newDays !== daysVal) {
              confirmedTab.setCell(i + 1, daysColIdx + 1, newDays);
              const oldNote = confirmedTab.getNote(i + 1, daysColIdx + 1);
              const noteText = `${timestamp}: Days to pay updated to ${newDays} (Pay date moved from ${fmt(payDate)} to ${fmt(targetDate)})`;
              confirmedTab.setNote(i + 1, daysColIdx + 1, oldNote ? `${noteText}\n\n${oldNote}` : noteText);

              const client = row[headers.indexOf("client")] || "Unknown";
              const job = row[headers.indexOf("job name")] || "Unknown";

              logs.push(`[Confirmed] Row ${i + 1}, ${client} | ${job}, Slot ${slot}: Days updated ${daysVal} -> ${newDays}`);
              updates++;
            }
          }
        }
      }
    }
  }

  return { count: updates, logs };
}

export function evaluateUpdateOverdueExpensesInOutgoings_({
  keyInfoTab,
  outgoingsTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Expenses - " + e.message], hasError: true, error: e.message };
  }

  if (!outgoingsTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Expenses - 'Outgoings' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Outgoings' sheet not found in Client Spreadsheet.",
    };
  }

  const today = new Date(nowDate);
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const currentPayCutoff = 20;
  const currentPayDay = 28;
  const currentPayDateObj =
    today.getDate() > currentPayCutoff
      ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
      : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
  const currentPayDateStr = fmtDate_(currentPayDateObj);

  const values = outgoingsTab.getValues();
  const maxRows = values.length;
  const maxCols = values.reduce((m, r) => Math.max(m, r?.length || 0), 0);
  const notes = maxRows > 0 && maxCols > 0 ? outgoingsTab.getNotes(1, 1, maxRows, maxCols) : [];
  const headers = values[0] || [];
  let updates = 0;
  const logs = [];

  for (let r = 0; r < notes.length; r++) {
    const rowNameLower = String(values[r]?.[0] || "").trim().toLowerCase();
    if (
      r + 1 === 225 ||
      r + 1 === 226 ||
      rowNameLower === "recharged expenses (forecast)" ||
      rowNameLower === "recharged expenses recovery"
    ) {
      continue;
    }
    const recTiming = String(values[r]?.[2] || "Curr");
    const payTiming = String(values[r]?.[3] || "Curr");

    for (let c = 0; c < notes[r].length; c++) {
      const note = notes[r][c];
      if (
        note &&
        (note.includes("{App ID:") ||
          note.includes("PLACE-EXP") ||
          note.includes("MANUAL-EXP") ||
          note.includes("MANUAL-ENTRY") ||
          note.includes("UNRECON-GAP") ||
          note.includes("PLACE-GAP") ||
          note.includes("MANUAL-GAP") ||
          note.includes("Part-paid (balance)"))
      ) {
        const headerDate = headers[c];
        if (headerDate instanceof Date) {
          const firstDataIdx = note.indexOf("{App ID:");
          let topAuditText = "";
          let bottomDataText = note;
          if (firstDataIdx !== -1) {
            topAuditText = note.substring(0, firstDataIdx).trim();
            bottomDataText = note.substring(firstDataIdx).trim();
          }

          const rawBlocks = bottomDataText
            .split(/(?=\{App ID:)/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          let cellChanged = false;
          const cellLogs = [];

          const rawCellVal = values[r]?.[c];
          const cellVal = parseFloat(rawCellVal);
          if (
            isCollapsedFormulaCellLocal_(outgoingsTab, r + 1, c + 1, rawCellVal) ||
            (Number.isNaN(cellVal) && String(rawCellVal ?? "").trim() !== "")
          ) {
            continue;
          }
          const isZeroCell = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
          if (isZeroCell) {
            const hasNonPlaceholderOrPaid = rawBlocks.some((blk) => {
              const isPl =
                blk.includes("PLACE-EXP") ||
                blk.includes("MANUAL-EXP") ||
                blk.includes("MANUAL-ENTRY") ||
                blk.includes("UNRECON-GAP") ||
                blk.includes("PLACE-GAP") ||
                blk.includes("MANUAL-GAP");
              if (!isPl) return true;
              const stM = blk.match(/\{Status:\s*(.*?)\}/i);
              const st = stM ? stM[1].trim().toLowerCase() : "";
              return st === "paid" || st === "complete";
            });
            if (!hasNonPlaceholderOrPaid) {
              notes[r][c] = topAuditText || "";
              updates++;
            }
            continue;
          }

          const contractor = values[r]?.[0] || "Unknown";
          const monthStr = formatGasDate(headerDate, "Europe/London", "MMM yy");

          for (let b = 0; b < rawBlocks.length; b++) {
            let block = rawBlocks[b];
            const isPlaceholder =
              block.includes("PLACE-EXP") ||
              block.includes("MANUAL-EXP") ||
              block.includes("MANUAL-ENTRY") ||
              block.includes("UNRECON-GAP") ||
              block.includes("PLACE-GAP") ||
              block.includes("MANUAL-GAP");

            const statusMatch = block.match(/\{Status:\s*(.*?)\}/i);
            if (statusMatch) {
              const status = statusMatch[1].trim().toLowerCase();
              if (
                status === "paid" ||
                status === "complete" ||
                status === "part-paid (paid)" ||
                status === "void" ||
                status === "deleted" ||
                status === "cancelled"
              ) {
                continue;
              }
            }

            let oldRec = "UNK";
            let oldPay = "UNK";
            const recMatch = block.match(/\{Rec date:\s*(.*?)\}/i);
            if (recMatch) oldRec = recMatch[1].trim();
            const payMatch = block.match(/\{Pay date:\s*(.*?)\}/i);
            if (payMatch) oldPay = payMatch[1].trim();

            let blockAmt = 0;
            const amtMatch = block.match(/\{Amt:\s*(.*?)\}/i);
            if (amtMatch && amtMatch[1]) {
              blockAmt = parseFloat(amtMatch[1].replace(/[^0-9.-]+/g, "")) || 0;
            }
            if (!blockAmt && typeof values[r]?.[c] === "number") {
              blockAmt = values[r][c];
            }

            const est = calculateEstDates_(headerDate, recTiming, payTiming);

            const existingPayDate = parseDateSafe_(oldPay) || new Date(oldPay);
            if (!Number.isNaN(existingPayDate.getTime()) && existingPayDate < currentMonthStart) {
              est.pay = currentPayDateStr;
            } else if (oldPay !== "UNK" && oldPay !== "") {
              est.pay = oldPay;
            }

            if (!isPlaceholder) {
              if (oldRec !== "UNK" && oldRec !== "") {
                est.rec = oldRec;
              }
            } else {
              const existingRecDate = parseDateSafe_(oldRec) || new Date(oldRec);
              if (!Number.isNaN(existingRecDate.getTime()) && existingRecDate >= currentMonthStart) {
                est.rec = oldRec;
              }
            }

            let blockModified = false;
            const changes = [];

            if (est.rec && est.rec !== oldRec) {
              if (oldRec !== "UNK" && oldRec !== "") changes.push(`Rec: ${oldRec}->${est.rec}`);
              block = block.replace(/\{Rec date:.*?\}/i, `{Rec date: ${est.rec}}`);
              blockModified = true;
            }
            if (est.pay && est.pay !== oldPay) {
              if (oldPay !== "UNK" && oldPay !== "") changes.push(`Pay: ${oldPay}->${est.pay}`);
              block = block.replace(/\{Pay date:.*?\}/i, `{Pay date: ${est.pay}}`);
              blockModified = true;
            }

            if (blockModified) {
              rawBlocks[b] = block;
              cellChanged = true;

              if (changes.length > 0) {
                let amtStr = "";
                if (blockAmt > 0) {
                  amtStr = `£${blockAmt.toLocaleString("en-GB", {
                    minimumFractionDigits: blockAmt % 1 === 0 ? 0 : 2,
                    maximumFractionDigits: 2,
                  })} - `;
                }
                const changeStr = changes.join(", ");
                const changePart = changeStr ? ` - ${changeStr}` : "";
                cellLogs.push(
                  `[Outgoings] ${monthStr} - ${contractor} (Row ${r + 1}): ${amtStr}Updated stale placeholder date${changePart}`
                );
              }
            }
          }

          if (cellChanged) {
            const newBottomText = rawBlocks.join("\n\n");
            const finalNote =
              topAuditText && newBottomText ? `${topAuditText}\n\n${newBottomText}` : topAuditText || newBottomText;
            notes[r][c] = finalNote;
            updates++;
            cellLogs.forEach((l) => logs.push(l));
          }
        }
      }
    }
  }

  if (updates > 0 && maxRows > 0 && maxCols > 0) {
    outgoingsTab.setNotes(1, 1, notes);
  }
  return { count: updates, logs };
}

// ============================================================================
// 6. PROCESS PART-PAID EXPENSES (`7_Cost_Sync.gs:6375-6968`)
// ============================================================================

export function evaluateProcessPartPaidExpenses_({
  keyInfoTab,
  jnlsFromAppTab,
  outgoingsTab,
  confirmedTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Part-Paid Expenses - " + e.message], hasError: true, error: e.message };
  }

  if (!jnlsFromAppTab) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Expenses - 'JnlsFromApp' sheet not found."],
      hasError: true,
      error: "'JnlsFromApp' sheet not found.",
    };
  }

  if (!outgoingsTab && !confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Expenses - Neither 'Outgoings' nor 'Confirmed' found in Client Spreadsheet."],
      hasError: true,
      error: "Neither 'Outgoings' nor 'Confirmed' found in Client Spreadsheet.",
    };
  }

  const jnlData = jnlsFromAppTab.getValues();
  if (jnlData.length <= 1) return { count: 0, logs: [] };

  const jnlHeaders = (jnlData[0] || []).map((h) => String(h || "").trim().toLowerCase().replace(/[\s_]+/g, ""));
  const idxId = jnlHeaders.findIndex((h) => h.includes("transactionid") || h.includes("sourceid") || h === "id");
  const idxDue = jnlHeaders.findIndex((h) => h.includes("amountdue") || h.includes("due"));
  const idxPaid = jnlHeaders.findIndex((h) => h.includes("amountpaid") || h.includes("paidamt"));
  const idxGross = jnlHeaders.findIndex((h) => h.includes("gross"));
  const idxNet = jnlHeaders.findIndex((h) => h.includes("net") || h === "amount");
  const idxDate = jnlHeaders.findIndex((h) => h === "date" || h.includes("recdate"));
  const idxPayDate = jnlHeaders.findIndex((h) => h.includes("datepaid") || h.includes("paiddate"));
  const idxDueDate = jnlHeaders.findIndex((h) => h.includes("duedate"));
  const idxDesc = jnlHeaders.findIndex((h) => h.includes("description") || h.includes("desc"));
  const idxStatus = jnlHeaders.findIndex((h) => h === "status");
  const idxRef = jnlHeaders.findIndex((h) => h === "reference" || h.includes("ref"));

  if (idxId === -1 || idxNet === -1) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Expenses - Required headers missing in JnlsFromApp."],
      hasError: true,
      error: "Required headers missing in JnlsFromApp.",
    };
  }

  const partPaidMap = new Map();
  const fullyPaidSet = new Set();

  for (let r = 1; r < jnlData.length; r++) {
    const row = jnlData[r];
    const txnId = String(row[idxId] || "").trim();
    if (!txnId) continue;

    const rawDue = idxDue !== -1 ? parseFloat(String(row[idxDue]).replace(/,/g, "")) || 0 : 0;
    const rawPaid = idxPaid !== -1 ? parseFloat(String(row[idxPaid]).replace(/,/g, "")) || 0 : 0;
    const rawNet = parseFloat(String(row[idxNet]).replace(/,/g, "")) || 0;
    const rawGross = idxGross !== -1 ? parseFloat(String(row[idxGross]).replace(/,/g, "")) || rawNet : rawNet;
    const status = idxStatus !== -1 ? String(row[idxStatus] || "").trim().toUpperCase() : "";
    const recDate = idxDate !== -1 ? row[idxDate] : null;
    const payDate = idxPayDate !== -1 ? row[idxPayDate] : null;
    const dueDate = idxDueDate !== -1 ? row[idxDueDate] : null;
    const desc = idxDesc !== -1 ? String(row[idxDesc] || "").trim() : "";
    const ref = idxRef !== -1 ? String(row[idxRef] || "").trim() : "";

    const ratio = rawGross > 0 ? rawNet / rawGross : 1;
    const paidNet = Math.round(rawPaid * ratio * 100) / 100;
    const dueNet = Math.round((rawNet - paidNet) * 100) / 100;

    if (rawPaid > 0.005 && rawDue > 0.005) {
      partPaidMap.set(txnId, {
        txnId,
        rawDue,
        rawPaid,
        rawNet,
        rawGross,
        paidNet,
        dueNet,
        recDate,
        payDate,
        dueDate,
        desc,
        ref,
        status,
      });
    } else if (rawPaid > 0.005 && rawDue <= 0.005 && (status === "PAID" || status === "Paid")) {
      fullyPaidSet.add(txnId);
    }
  }

  if (partPaidMap.size === 0 && fullyPaidSet.size === 0) {
    return { count: 0, logs: ["No part-paid or newly resolved expenses found in JnlsFromApp."] };
  }

  let totalUpdated = 0;
  const logDetails = [];

  // PART 1: OUTGOINGS
  if (outgoingsTab) {
    const outValues = outgoingsTab.getValues();
    const maxRows = outValues.length;
    const maxCols = outValues.reduce((m, r) => Math.max(m, r?.length || 0), 0);
    const outNotes = maxRows > 0 && maxCols > 0 ? outgoingsTab.getNotes(1, 1, maxRows, maxCols) : [];
    const headers = outValues[0] || [];

    const monthCols = [];
    for (let c = 0; c < headers.length; c++) {
      if (parseHeaderDate_(headers[c])) {
        monthCols.push(c);
      }
    }

    for (const [txnId, exp] of partPaidMap.entries()) {
      for (let r = 1; r < outNotes.length; r++) {
        for (const c of monthCols) {
          const note = outNotes[r]?.[c];
          if (!note) continue;

          if (
            note.includes(`{App ID: ${txnId}}`) ||
            note.includes(`{App ID: ${txnId}-P1}`) ||
            note.includes(`{App ID: ${txnId}-bal}`)
          ) {
            const recStr = fmtDate_(exp.recDate) || fmtDate_(headers[c]);
            const payStr = fmtDate_(exp.payDate) || recStr;

            const today = new Date(nowDate);
            const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
            const currentPayCutoff = 20;
            const currentPayDay = 28;
            const currentPayDateObj =
              today.getDate() > currentPayCutoff
                ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
                : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
            const currentPayDateStr = fmtDate_(currentPayDateObj);

            let duePayStr = "";
            const rawBlocksPre = note
              .split(/(?=\{App ID:)/)
              .map((s) => s.trim())
              .filter(Boolean);
            const existingBalBlock = rawBlocksPre.find(
              (b) =>
                (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-bal}`)) &&
                b.includes("Part-paid (balance)")
            );
            if (existingBalBlock) {
              const payDateMatch = existingBalBlock.match(/\{Pay date:\s*([^}]+)\}/);
              if (payDateMatch) {
                const parsedBalDate = parseDateSafe_(payDateMatch[1].trim());
                if (parsedBalDate && parsedBalDate >= currentMonthStart) {
                  duePayStr = payDateMatch[1].trim();
                }
              }
            }

            if (!duePayStr && exp.dueDate) {
              const parsedDue = parseDateSafe_(exp.dueDate);
              const parsedRec = parseDateSafe_(exp.recDate);
              if (parsedDue && parsedRec && parsedDue.getTime() > parsedRec.getTime() && parsedDue >= currentMonthStart) {
                duePayStr = fmtDate_(parsedDue);
              }
            }

            if (!duePayStr) {
              const rowTiming = outValues[r];
              const recTiming = rowTiming && rowTiming[2] ? String(rowTiming[2]).trim() : "Curr";
              const payTiming = rowTiming && rowTiming[3] ? String(rowTiming[3]).trim() : "Next";
              const anchor = exp.recDate ? parseDateSafe_(exp.recDate) : headers[c];
              const est = calculateEstDates_(anchor, recTiming, payTiming);
              const parsedEstPay = parseDateSafe_(est.pay);
              if (parsedEstPay && parsedEstPay >= currentMonthStart) {
                duePayStr = est.pay;
              } else {
                duePayStr = currentPayDateStr;
              }
            }

            const parsedFinalDue = parseDateSafe_(duePayStr);
            if (!parsedFinalDue || parsedFinalDue < currentMonthStart) {
              duePayStr = currentPayDateStr;
            }

            const isAlreadySplit =
              (note.includes(`{App ID: ${txnId}}`) || note.includes(`{App ID: ${txnId}-bal}`)) &&
              note.includes("Part-paid (paid)") &&
              note.includes("Part-paid (balance)");
            if (isAlreadySplit) {
              const currentPaidBlock = rawBlocksPre.find(
                (b) =>
                  (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-P1}`)) &&
                  b.includes("Part-paid (paid)")
              );
              const currentDueBlock = rawBlocksPre.find(
                (b) =>
                  (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-bal}`)) &&
                  b.includes("Part-paid (balance)")
              );
              const curPaid = currentPaidBlock ? parseFloat(currentPaidBlock.match(/\{Amt:\s*([\d.]+)\}/)?.[1] || "0") : 0;
              const curDue = currentDueBlock ? parseFloat(currentDueBlock.match(/\{Amt:\s*([\d.]+)\}/)?.[1] || "0") : 0;
              const curPaidDate = currentPaidBlock
                ? (currentPaidBlock.match(/\{Pay date:\s*([^}]+)\}/)?.[1] || "").trim()
                : "";
              const curDueDate = currentDueBlock
                ? (currentDueBlock.match(/\{Pay date:\s*([^}]+)\}/)?.[1] || "").trim()
                : "";

              const hasLegacyBalId = currentDueBlock && currentDueBlock.includes(`{App ID: ${txnId}-bal}`);
              const hasLegacyDesc =
                (currentPaidBlock && currentPaidBlock.includes("(Part payment)")) ||
                (currentDueBlock && currentDueBlock.includes("(Balance)"));

              if (
                !hasLegacyBalId &&
                !hasLegacyDesc &&
                Math.abs(curPaid - exp.paidNet) < 0.05 &&
                Math.abs(curDue - exp.dueNet) < 0.05 &&
                curPaidDate === payStr &&
                curDueDate === duePayStr
              ) {
                continue;
              }
            }

            const firstDataIdx = note.indexOf("{App ID:");
            let topAuditText = "";
            let bottomDataText = note;
            if (firstDataIdx !== -1) {
              topAuditText = note.substring(0, firstDataIdx).trim();
              bottomDataText = note.substring(firstDataIdx).trim();
            }

            const rawBlocks = bottomDataText
              .split(/(?=\{App ID:)/)
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            const otherBlocks = rawBlocks.filter(
              (b) =>
                !b.includes(`{App ID: ${txnId}}`) &&
                !b.includes(`{App ID: ${txnId}-P1}`) &&
                !b.includes(`{App ID: ${txnId}-bal}`)
            );

            const cleanDesc = exp.desc.replace(/\s*\((?:Part payment|Balance|Part \d+)\)/gi, "").trim();

            const safeTxnIdField = sanitizeOutgoingsNoteField_(txnId);
            const safeRecField = sanitizeOutgoingsNoteField_(recStr);
            const safePayField = sanitizeOutgoingsNoteField_(payStr);
            const safeDueField = sanitizeOutgoingsNoteField_(duePayStr);
            const safeCleanDescField = sanitizeOutgoingsNoteField_(cleanDesc);
            const paidBlock = `{App ID: ${safeTxnIdField}}{Amt: ${exp.paidNet.toFixed(2)}}{Status: Part-paid (paid)}{Rec date: ${safeRecField}}{Pay date: ${safePayField}}{Description: ${safeCleanDescField}}`;
            const balBlock = `{App ID: ${safeTxnIdField}}{Amt: ${exp.dueNet.toFixed(2)}}{Status: Part-paid (balance)}{Rec date: ${safeRecField}}{Pay date: ${safeDueField}}{Description: ${safeCleanDescField}}`;

            otherBlocks.push(paidBlock);
            otherBlocks.push(balBlock);

            const newBottomText = otherBlocks.join("\n\n");
            const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");
            const auditMsg = `${timestamp}: Part-payment split applied (Paid £${exp.paidNet.toFixed(2)}, Due £${exp.dueNet.toFixed(2)})`;
            const newTopText = topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg;
            const finalNote = `${newTopText}\n\n${newBottomText}`;

            outgoingsTab.setNote(r + 1, c + 1, finalNote);
            outNotes[r][c] = finalNote;
            totalUpdated++;

            const colMonthName = headers[c] instanceof Date ? fmtDate_(headers[c]) : String(headers[c]);
            const rowLabel = String(outValues[r][0] || `Row ${r + 1}`).trim();
            logDetails.push(
              `[Outgoings] Applied part-payment split for ${rowLabel} (${exp.ref || txnId}): Paid = £${exp.paidNet.toFixed(2)} (Part-paid (paid), Paid ${payStr}), Balance = £${exp.dueNet.toFixed(2)} (Part-paid (balance), Due ${duePayStr}) in ${colMonthName}.`
            );
          }
        }
      }
    }

    for (const txnId of fullyPaidSet) {
      for (let r = 1; r < outNotes.length; r++) {
        for (const c of monthCols) {
          const note = outNotes[r]?.[c];
          if (!note) continue;

          const hasExplicitPartPaid =
            note.includes(`{App ID: ${txnId}-bal}`) ||
            (note.includes(`{App ID: ${txnId}}`) && (note.includes("Part-paid") || note.includes("part-paid")));
          const hasMultipleBlocksForTxn = note.split(`{App ID: ${txnId}}`).length - 1 > 1;

          if (hasExplicitPartPaid || hasMultipleBlocksForTxn) {
            const jnlRow = jnlData.find((jr) => String(jr[idxId]).trim() === txnId);
            if (!jnlRow) continue;

            const recD = idxDate !== -1 ? jnlRow[idxDate] : null;
            const payD = idxPayDate !== -1 ? jnlRow[idxPayDate] : null;
            const dText = idxDesc !== -1 ? String(jnlRow[idxDesc] || "").trim() : "";
            const cleanD = dText.replace(/\s*\((?:Part payment|Balance|Part \d+)\)/gi, "").trim();

            const recStr = fmtDate_(recD) || fmtDate_(headers[c]);
            const payStr = fmtDate_(payD) || recStr;

            const firstDataIdx = note.indexOf("{App ID:");
            let topAuditText = "";
            let bottomDataText = note;
            if (firstDataIdx !== -1) {
              topAuditText = note.substring(0, firstDataIdx).trim();
              bottomDataText = note.substring(firstDataIdx).trim();
            }

            let rawBlocks = bottomDataText
              .split(/(?=\{App ID:)/)
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            let noteModified = false;

            const targetIndices = [];
            rawBlocks.forEach((b, idx) => {
              if (
                b.includes(`{App ID: ${txnId}}`) ||
                b.includes(`{App ID: ${txnId}-P1}`) ||
                b.includes(`{App ID: ${txnId}-bal}`)
              ) {
                targetIndices.push(idx);
              }
            });

            const jnlNet = idxNet !== -1 ? parseFloat(String(jnlRow[idxNet]).replace(/,/g, "")) || 0 : 0;
            let sumTargetAmts = 0;
            targetIndices.forEach((idx) => {
              const m = rawBlocks[idx].match(/\{Amt:\s*([\d.]+)\}/);
              if (m) sumTargetAmts += parseFloat(m[1]) || 0;
            });
            const isClearedByCredit = targetIndices.length > 1 && sumTargetAmts > jnlNet + 0.05;

            if (isClearedByCredit) {
              const balBlockIdx = targetIndices.find(
                (idx) => rawBlocks[idx].includes("Part-paid (balance)") || rawBlocks[idx].includes(`{App ID: ${txnId}-bal}`)
              );
              if (balBlockIdx !== undefined) {
                const balAmtMatch = rawBlocks[balBlockIdx].match(/\{Amt:\s*([\d.]+)\}/);
                const balAmt = balAmtMatch ? parseFloat(balAmtMatch[1]) || 0 : 0;

                rawBlocks.splice(balBlockIdx, 1);

                const currentVal = parseFloat(outgoingsTab.getValue(r + 1, c + 1)) || 0;
                outgoingsTab.setCell(r + 1, c + 1, Math.max(0, Math.round((currentVal - balAmt) * 100) / 100));

                const safeTxnIdC = sanitizeOutgoingsNoteField_(txnId);
                const safePayC = sanitizeOutgoingsNoteField_(payStr);
                const safeDescC = sanitizeOutgoingsNoteField_(cleanD);
                rawBlocks = rawBlocks.map((block) => {
                  if (block.includes(`{App ID: ${txnId}}`) || block.includes(`{App ID: ${txnId}-P1}`)) {
                    let b = block.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${safeTxnIdC}}`);
                    b = b.replace(/\{Status:\s*[^}]+\}/, `{Status: Paid}`);
                    if (safePayC) b = b.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${safePayC}}`);
                    if (safeDescC) b = b.replace(/\{Description:\s*[^}]+\}/, `{Description: ${safeDescC}}`);
                    return b;
                  }
                  return block;
                });

                const newBottomText = rawBlocks.join("\n\n");
                const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");
                const auditMsg = `${timestamp}: Part-payment balance cleared by credit note (Net £${balAmt.toFixed(2)}, Paid £${jnlNet.toFixed(2)} on ${payStr})`;
                const newTopText = topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg;
                const finalNote = `${newTopText}\n\n${newBottomText}`;

                outgoingsTab.setNote(r + 1, c + 1, finalNote);
                outNotes[r][c] = finalNote;
                totalUpdated++;

                const colMonthName = headers[c] instanceof Date ? fmtDate_(headers[c]) : String(headers[c]);
                const rowLabel = String(outValues[r][0] || `Row ${r + 1}`).trim();
                logDetails.push(
                  `[Outgoings] Removed credit-note cleared balance block (£${balAmt.toFixed(2)}) for ${rowLabel} (${txnId}) in ${colMonthName}, retaining paid tranche £${jnlNet.toFixed(2)}.`
                );
                continue;
              }
            }

            const anyBlockMatchesPayStr = targetIndices.some((idx) => {
              const pm = rawBlocks[idx].match(/\{Pay date:\s*([^}]+)\}/i);
              return pm && pm[1].trim() === payStr;
            });
            const lastTargetIdx = targetIndices.length > 1 ? targetIndices[targetIndices.length - 1] : -1;

            const updatedBlocks = rawBlocks.map((block, idx) => {
              const isTargetBlock = targetIndices.includes(idx);
              if (!isTargetBlock) return block;

              const isBalance = block.includes("Part-paid (balance)") || block.includes(`{App ID: ${txnId}-bal}`);
              const isPartPaid = block.includes("Part-paid (paid)") || block.includes("Part-paid");
              const isLatestUnmatchedTranche = !isBalance && !isPartPaid && idx === lastTargetIdx && !anyBlockMatchesPayStr;

              const safeTxnIdP = sanitizeOutgoingsNoteField_(txnId);
              const safePayP = sanitizeOutgoingsNoteField_(payStr);
              const safeDescP = sanitizeOutgoingsNoteField_(cleanD);
              if (isBalance || isLatestUnmatchedTranche) {
                let newBlock = block.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${safeTxnIdP}}`);
                newBlock = newBlock.replace(/\{Status:\s*[^}]+\}/, `{Status: Paid}`);
                newBlock = newBlock.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${safePayP}}`);
                if (safeDescP) {
                  newBlock = newBlock.replace(/\{Description:\s*[^}]+\}/, `{Description: ${safeDescP}}`);
                }
                if (newBlock !== block) noteModified = true;
                return newBlock;
              } else if (isPartPaid) {
                let newBlock = block.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${safeTxnIdP}}`);
                newBlock = newBlock.replace(/\{Status:\s*[^}]+\}/, `{Status: Paid}`);
                if (safeDescP) {
                  newBlock = newBlock.replace(/\{Description:\s*[^}]+\}/, `{Description: ${safeDescP}}`);
                }
                if (newBlock !== block) noteModified = true;
                return newBlock;
              }
              return block;
            });

            if (noteModified) {
              const newBottomText = updatedBlocks.join("\n\n");
              const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM HH:mm");
              const auditMsg = `${timestamp}: Part-payment balance resolved to Paid (${payStr})`;
              const newTopText = topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg;
              const finalNote = `${newTopText}\n\n${newBottomText}`;

              outgoingsTab.setNote(r + 1, c + 1, finalNote);
              outNotes[r][c] = finalNote;
              totalUpdated++;

              const colMonthName = headers[c] instanceof Date ? fmtDate_(headers[c]) : String(headers[c]);
              const rowLabel = String(outValues[r][0] || `Row ${r + 1}`).trim();
              logDetails.push(
                `[Outgoings] Resolved part-payment balance to Paid for ${rowLabel} (${txnId}) on ${payStr} in ${colMonthName} (preserving individual payment tranches and cashflow timing).`
              );
            }
          }
        }
      }
    }
  }

  // PART 2: CONFIRMED DIRECT COSTS
  if (confirmedTab) {
    const confData = confirmedTab.getValues();
    if (confData.length > 1) {
      const confHeaders = (confData[0] || []).map((h) => String(h || "").trim().toLowerCase());
      const getSlotCol = (slot, suffix) =>
        confHeaders.findIndex((h) => h === `dir inv ${slot} ${suffix}` || h === `direct inv ${slot} ${suffix}`);

      const slotCols = {
        1: {
          desc: getSlotCol(1, "descr."),
          amt: getSlotCol(1, "amt"),
          vat: getSlotCol(1, "vat?"),
          rec: getSlotCol(1, "rec date"),
          days: getSlotCol(1, "days to pay"),
          status: getSlotCol(1, "status"),
          id: getSlotCol(1, "app id"),
        },
        2: {
          desc: getSlotCol(2, "descr."),
          amt: getSlotCol(2, "amt"),
          vat: getSlotCol(2, "vat?"),
          rec: getSlotCol(2, "rec date"),
          days: getSlotCol(2, "days to pay"),
          status: getSlotCol(2, "status"),
          id: getSlotCol(2, "app id"),
        },
        3: {
          desc: getSlotCol(3, "descr."),
          amt: getSlotCol(3, "amt"),
          vat: getSlotCol(3, "vat?"),
          rec: getSlotCol(3, "rec date"),
          days: getSlotCol(3, "days to pay"),
          status: getSlotCol(3, "status"),
          id: getSlotCol(3, "app id"),
        },
      };

      for (const [txnId, exp] of partPaidMap.entries()) {
        for (let r = 1; r < confData.length; r++) {
          const row = confData[r];
          for (let s = 1; s <= 3; s++) {
            const idCol = slotCols[s].id;
            if (idCol !== -1 && String(row[idCol] || "").trim() === txnId) {
              const primaryCols = slotCols[s];
              const currentStatus = String(row[primaryCols.status] || "");
              const currentAmt = parseFloat(row[primaryCols.amt]) || 0;

              if (currentStatus === "Part-paid (paid)" && Math.abs(currentAmt - exp.paidNet) < 0.05) {
                continue;
              }

              confirmedTab.setCell(r + 1, primaryCols.amt + 1, exp.paidNet);
              confirmedTab.setCell(r + 1, primaryCols.status + 1, "Part-paid (paid)");

              if (exp.payDate && exp.recDate) {
                const recD = parseDateSafe_(exp.recDate);
                const payD = parseDateSafe_(exp.payDate);
                if (recD && payD) {
                  const days = Math.max(0, Math.round((payD.getTime() - recD.getTime()) / (1000 * 60 * 60 * 24)));
                  if (primaryCols.days !== -1) {
                    confirmedTab.setCell(r + 1, primaryCols.days + 1, days);
                  }
                }
              }

              const balId = txnId;
              let targetSlot = null;
              for (let s2 = 1; s2 <= 3; s2++) {
                if (s2 !== s) {
                  const id2 = String(row[slotCols[s2].id] || "").trim();
                  const status2 = String(row[slotCols[s2].status] || "").trim();
                  if (id2 === balId && status2.includes("balance")) {
                    targetSlot = s2;
                    break;
                  }
                  if (!targetSlot && (!id2 || id2 === "") && (!row[slotCols[s2].amt] || parseFloat(row[slotCols[s2].amt]) === 0)) {
                    targetSlot = s2;
                  }
                }
              }

              if (targetSlot) {
                const balCols = slotCols[targetSlot];
                const safeExpDesc = sanitizeSheetCell_(exp.desc);
                const safeBalId = sanitizeSheetCell_(String(balId));
                confirmedTab.setCell(r + 1, balCols.desc + 1, safeExpDesc);
                confirmedTab.setCell(r + 1, balCols.amt + 1, exp.dueNet);
                if (balCols.vat !== -1 && primaryCols.vat !== -1) {
                  confirmedTab.setCell(r + 1, balCols.vat + 1, row[primaryCols.vat] || "Yes");
                }
                if (balCols.rec !== -1 && primaryCols.rec !== -1) {
                  confirmedTab.setCell(r + 1, balCols.rec + 1, row[primaryCols.rec]);
                }
                if (balCols.days !== -1) {
                  let balDays = 0;
                  const recD = parseDateSafe_(exp.recDate || (primaryCols.rec !== -1 ? row[primaryCols.rec] : null));
                  const dueD = parseDateSafe_(exp.dueDate);
                  if (recD && dueD) {
                    balDays = Math.max(0, Math.round((dueD.getTime() - recD.getTime()) / (1000 * 60 * 60 * 24)));
                  }
                  confirmedTab.setCell(r + 1, balCols.days + 1, balDays);
                }
                confirmedTab.setCell(r + 1, balCols.status + 1, "Part-paid (balance)");
                confirmedTab.setCell(r + 1, balCols.id + 1, safeBalId, { isRef: true });
              }

              totalUpdated++;
              logDetails.push(
                `[Confirmed] Applied part-payment split for Direct Cost Row ${r + 1} Slot ${s} (${exp.ref || txnId}): Paid = £${exp.paidNet.toFixed(2)} (Part-paid (paid)), Balance = £${exp.dueNet.toFixed(2)} (Part-paid (balance)).`
              );
            }
          }
        }
      }

      for (const txnId of fullyPaidSet) {
        const jnlRow = jnlData.find((jr) => String(jr[idxId]).trim() === txnId);
        if (!jnlRow) continue;
        const payDate = idxPayDate !== -1 ? jnlRow[idxPayDate] : null;
        const recDate = idxDate !== -1 ? jnlRow[idxDate] : null;
        const recD = parseDateSafe_(recDate);
        const payD = parseDateSafe_(payDate);
        const finalDays =
          recD && payD ? Math.max(0, Math.round((payD.getTime() - recD.getTime()) / (1000 * 60 * 60 * 24))) : null;

        for (let r = 1; r < confData.length; r++) {
          const row = confData[r];
          const matchingSlots = [];
          for (let s = 1; s <= 3; s++) {
            const idCol = slotCols[s].id;
            if (idCol !== -1 && String(row[idCol] || "").trim() === txnId) {
              matchingSlots.push(s);
            }
          }
          if (matchingSlots.length === 0) continue;

          const jnlNet = idxNet !== -1 ? parseFloat(String(jnlRow[idxNet]).replace(/,/g, "")) || 0 : 0;
          let sumSlotAmts = 0;
          matchingSlots.forEach((s) => {
            sumSlotAmts += parseFloat(row[slotCols[s].amt]) || 0;
          });
          const isSlotClearedByCredit = matchingSlots.length > 1 && sumSlotAmts > jnlNet + 0.05;

          if (isSlotClearedByCredit) {
            const balSlot = matchingSlots.find((s) =>
              String(row[slotCols[s].status] || "").toLowerCase().includes("balance")
            );
            if (balSlot) {
              const bCols = slotCols[balSlot];
              for (const k of ["desc", "amt", "vat", "rec", "days", "status", "id"]) {
                if (bCols[k] !== -1) confirmedTab.setCell(r + 1, bCols[k] + 1, "");
              }

              const primarySlot = matchingSlots.find((s) => s !== balSlot);
              if (primarySlot) {
                const pCols = slotCols[primarySlot];
                if (pCols.status !== -1) confirmedTab.setCell(r + 1, pCols.status + 1, "Paid");
              }
              totalUpdated++;
              logDetails.push(
                `[Confirmed] Cleared credit-note resolved balance slot for Direct Cost Row ${r + 1} Slot ${balSlot} (${txnId}), retaining primary paid slot.`
              );
              continue;
            }
          }

          const anySlotMatchesFinalDays =
            finalDays !== null &&
            matchingSlots.some((s) => {
              const dCol = slotCols[s].days;
              return dCol !== -1 && parseInt(row[dCol], 10) === finalDays;
            });
          let selfHealSlot = null;
          if (!anySlotMatchesFinalDays && matchingSlots.length > 1 && finalDays !== null) {
            const hasExplicitBal = matchingSlots.some((s) =>
              String(row[slotCols[s].status] || "").toLowerCase().includes("balance")
            );
            if (!hasExplicitBal) {
              selfHealSlot = matchingSlots[matchingSlots.length - 1];
              let maxDays = -Infinity;
              matchingSlots.forEach((s) => {
                const st = String(row[slotCols[s].status] || "").toLowerCase();
                if (st.includes("part-paid") && !st.includes("balance")) return;
                const dVal = slotCols[s].days !== -1 ? parseInt(row[slotCols[s].days], 10) : NaN;
                const val = Number.isNaN(dVal) ? -1 : dVal;
                if (val >= maxDays) {
                  maxDays = val;
                  selfHealSlot = s;
                }
              });
            }
          }

          for (const s of matchingSlots) {
            const statusCol = slotCols[s].status;
            const currentStatus = String(row[statusCol] || "").trim();
            if (currentStatus.toLowerCase().includes("balance") || s === selfHealSlot) {
              if (currentStatus !== "Paid") {
                confirmedTab.setCell(r + 1, statusCol + 1, "Paid");
              }
              if (finalDays !== null && slotCols[s].days !== -1) {
                const curDays = parseInt(row[slotCols[s].days], 10);
                if (curDays !== finalDays) {
                  confirmedTab.setCell(r + 1, slotCols[s].days + 1, finalDays);
                  totalUpdated++;
                  logDetails.push(
                    `[Confirmed] Resolved part-payment balance to Paid for Direct Cost Row ${r + 1} Slot ${s} (${txnId}) (preserving individual payment tranches and cashflow timing).`
                  );
                } else if (currentStatus !== "Paid") {
                  totalUpdated++;
                  logDetails.push(
                    `[Confirmed] Resolved part-payment balance to Paid for Direct Cost Row ${r + 1} Slot ${s} (${txnId}) (preserving individual payment tranches and cashflow timing).`
                  );
                }
              }
            } else if (currentStatus.toLowerCase().includes("part-paid")) {
              confirmedTab.setCell(r + 1, statusCol + 1, "Paid");
              totalUpdated++;
              logDetails.push(
                `[Confirmed] Resolved part-paid primary slot to Paid for Direct Cost Row ${r + 1} Slot ${s} (${txnId}).`
              );
            }
          }
        }
      }
    }
  }

  return { count: totalUpdated, logs: logDetails };
}

// ============================================================================
// 7. CALCULATE FINAL EXPENSE DISCREPANCIES (`7_Cost_Sync.gs:4294-4356`)
// ============================================================================

export function evaluateCalculateFinalExpenseDiscrepancies_({ dirCompTab, alertTab } = {}) {
  if (!dirCompTab || !alertTab) return { dashCount: 0, appCount: 0 };

  const { data, findCol } = mapDirCompColumns_(dirCompTab);

  const dashIndexes = [
    findCol("Dashboard compare", "Missing cost?"),
    findCol("Dashboard compare", "Duplicate app ID?"),
    findCol("Dashboard compare", "Descr. mismatch?"),
    findCol("Dashboard compare", "Amount mismatch?"),
    findCol("Dashboard compare", "Rec date mismatch?"),
    findCol("Dashboard compare", "Pay date mismatch?"),
    findCol("Dashboard compare", "Status mismatch?"),
  ];

  return updateDiscrepancyCounts_(alertTab, data, 5, dashIndexes, []);
}

// ============================================================================
// 8. LIVE DIRECT EXECUTION WRAPPERS (PHASE 7E-3)
// ============================================================================

function makeMasterNativeTab_(name, valuesGrid) {
  return new NativeGridTab({
    sheetRole: "master",
    name,
    valuesGrid,
    maxCols: 180,
    isRemote: false,
  });
}

async function loadExpenseContextBundle_(ctx) {
  const [masterBundle, dirCompGrid, tki] = await Promise.all([
    preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["directCosts"] }),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "DirComp"),
    ctx?.clientId ? loadTenantKeyInfo(ctx.clientId).catch(() => null) : Promise.resolve(null),
  ]);
  const cfg = masterBundle?.config || {};
  const keyInfoGrid = (cfg.master_key_info_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  const alertGrid = (cfg.data_chg_alert_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["JnlsFromApp"]));
  const staleExpensePushDays = parseStalePushDays(tki?.automation_config?.expenses?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);

  return {
    masterBundle,
    keyInfoGrid,
    alertGrid,
    jnlsFromAppGrid: rawTabs.JnlsFromApp || [],
    dirCompGrid: dirCompGrid || [],
    staleExpensePushDays,
  };
}

async function persistExpenseMutationsAndComparisons_(
  sheetsApi,
  ctx,
  workspace,
  tabsToFlush,
  { dryRun = false, alertGrid = null } = {}
) {
  if (dryRun) return;
  if (Array.isArray(tabsToFlush) && tabsToFlush.length > 0) {
    await commitRelationalAutomatorWorkspace(ctx, workspace, tabsToFlush, {
      sheetsApi,
      dryRun: false,
      syncOutgNotes: tabsToFlush.some((t) => t && t.name === "Outgoings"),
    });
  }
  if (alertGrid) {
    await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertGrid }).catch(() => { });
  }
  invalidateClientNativeMasterCompCache(ctx.clientName);
  invalidateClientRelationalMasterCache(ctx.clientName);
  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => { });
  await invalidateClientActivityCache(ctx.clientName).catch(() => { });
}

export async function pushMatchedDirectCostsDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPurePushExpDetailsDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPurePushExpDetailsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, dirCompGrid }, clientTabs] = await Promise.all([
    loadExpenseContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Outgoings"], { sheetsApi }),
  ]);

  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);
  const res = evaluatePushExpDetails_({
    dirCompTab: makeMasterNativeTab_("DirComp", dirCompGrid),
    alertTab,
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    confirmedTab: clientTabs.Confirmed,
    outgoingsTab: clientTabs.Outgoings,
    nowDate,
  });

  const dirtyTabs = [clientTabs.Confirmed, clientTabs.Outgoings].filter((t) => t && t.dirty);
  await persistExpenseMutationsAndComparisons_(sheetsApi, ctx, clientTabs, dirtyTabs, {
    dryRun,
    alertGrid: alertTab.valuesGrid,
  });
  return res;
}

export async function runManualExpenseGapScanDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureAuditAllOutgoingsGapsDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPureAuditAllOutgoingsGapsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, staleExpensePushDays }, clientTabs] = await Promise.all([
    loadExpenseContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Outgoings", "Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], { sheetsApi }),
  ]);

  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);
  const res = evaluateAuditAllOutgoingsGaps_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    alertTab,
    outgoingsTab: clientTabs.Outgoings,
    confirmedTab: clientTabs.Confirmed,
    pipelineTab: clientTabs.Pipeline,
    confCalcsTab: clientTabs.ConfCalcs,
    pipeCalcsTab: clientTabs.PipeCalcs,
    writeToSheet: true,
    nowDate,
    pushDays: staleExpensePushDays,
  });

  const dirtyTabs = [clientTabs.Outgoings, clientTabs.Confirmed, clientTabs.Pipeline].filter((t) => t && t.dirty);
  if (!dryRun) {
    if (dirtyTabs.length > 0) {
      await commitRelationalAutomatorWorkspace(ctx, clientTabs, dirtyTabs, {
        sheetsApi,
        dryRun: false,
        skipRecompute: clientTabs.Outgoings ? true : false,
      });
    }
    await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertTab.valuesGrid }).catch(() => { });
    await pullOutgoingsNotesDirect(ctx, { sheets: sheetsApi, dryRun: false }).catch(() => { });
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });
  }
  return res;
}

export async function processPartPaidExpensesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureUpdatePartPaidExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPureUpdatePartPaidExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, jnlsFromAppGrid }, clientTabs] = await Promise.all([
    loadExpenseContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Outgoings", "Confirmed"], { sheetsApi }),
  ]);

  const res = evaluateProcessPartPaidExpenses_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    jnlsFromAppTab: makeMasterNativeTab_("JnlsFromApp", jnlsFromAppGrid),
    outgoingsTab: clientTabs.Outgoings,
    confirmedTab: clientTabs.Confirmed,
    nowDate,
  });

  const dirtyTabs = [clientTabs.Outgoings, clientTabs.Confirmed].filter((t) => t && t.dirty);
  await persistExpenseMutationsAndComparisons_(sheetsApi, ctx, clientTabs, dirtyTabs, { dryRun });
  return res;
}

export async function updateStaleExpensesInConfirmedDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureRollForwardStaleConfirmedExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPureRollForwardStaleConfirmedExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, staleExpensePushDays }, clientTabs] = await Promise.all([
    loadExpenseContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed"], { sheetsApi }),
  ]);

  const res = evaluateUpdateStaleExpensesInConfirmed_({
    alertTab: makeMasterNativeTab_("DataChgAlert", alertGrid),
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    confirmedTab: clientTabs.Confirmed,
    nowDate,
    pushDays: staleExpensePushDays,
  });

  const dirtyTabs = [clientTabs.Confirmed].filter((t) => t && t.dirty);
  await persistExpenseMutationsAndComparisons_(sheetsApi, ctx, clientTabs, dirtyTabs, { dryRun });
  return res;
}

export async function updateOverdueExpensesInOutgoingsDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureRollForwardOverdueOutgoingsExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPureRollForwardOverdueOutgoingsExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid }, clientTabs] = await Promise.all([
    loadExpenseContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Outgoings"], { sheetsApi }),
  ]);

  const res = evaluateUpdateOverdueExpensesInOutgoings_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    outgoingsTab: clientTabs.Outgoings,
    nowDate,
  });

  const dirtyTabs = [clientTabs.Outgoings].filter((t) => t && t.dirty);
  await persistExpenseMutationsAndComparisons_(sheetsApi, ctx, clientTabs, dirtyTabs, { dryRun });
  return res;
}

/**
 * 100% Verbatim Node/SQL port of `runAgencyAutomator` Part 3: EXPENSES (`5_Agent_Receiver.gs:844-1175`).
 */
export async function runNativeExpenseSequenceDirect(
  ctx,
  {
    sheets = null,
    dryRun = false,
    userEmail = "System",
    onProgress = null,
    nowDate = new Date(),
    repoOverride = null,
    skipPull = false,
    evalOnly = false,
  } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureExpenseSequenceDirect } = await import("./automators/pureExpenseAutomatorService.js");
    return runPureExpenseSequenceDirect(ctx, {
      sheets,
      dryRun,
      userEmail,
      onProgress,
      nowDate,
      repoOverride,
      skipPull,
      evalOnly,
    });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const progress = async (msg) => {
    if (typeof onProgress === "function") {
      await Promise.resolve(onProgress({ phase: "expense", message: msg })).catch(() => { });
    }
  };

  let { masterBundle, keyInfoGrid, alertGrid, jnlsFromAppGrid, staleExpensePushDays } = await loadExpenseContextBundle_(ctx);
  const keyInfoTab = makeMasterNativeTab_("KeyInfo", keyInfoGrid);
  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);

  let updateCount = 0;
  let isSuccess = true;
  let msg = "";
  const logs = [];
  let summaryText = "";
  let hasExpErrors = false;
  let firstError = "";

  // Lock DataChgAlert!F4 = "YES", G4 = nowDate
  alertTab.setCell(4, 6, "YES", { recordRemote: false });
  alertTab.setCell(4, 7, nowDate, { recordRemote: false });
  if (!dryRun) {
    await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertTab.valuesGrid }).catch(() => { });
  }

  let expPullResult = null;
  let expPullError = null;
  let postMatchGrids = null;
  let processedExpenseIds = [];

  try {
    await progress("Starting expense sequence...");

    const loadFreshClientTabs = () =>
      loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Outgoings"], { sheetsApi });
    let clientTabs = await loadFreshClientTabs();

    // Step 1: Retainer Audit Pre-Check (does NOT write DataChgAlert!AQ2)
    const runRetainerFix = String(getTabCellValue_(alertTab, "B48")) === "Yes";
    if (runRetainerFix) {
      const preRetGuard = detectCollapsedInvoiceInputs_({
        confirmedTab: clientTabs.Confirmed,
        confCalcsTab: clientTabs.ConfCalcs,
        clientName: ctx?.clientName || "",
      });
      if (preRetGuard.collapsed) {
        logs.push(preRetGuard.reason);
        hasExpErrors = true;
        if (!firstError) firstError = preRetGuard.reason;
      } else {
        await progress("Auditing retainer schedules for expenses...");
        const retainerRes = evaluateProcessRetainerAudit_({
          keyInfoTab,
          alertTab,
          confirmedTab: clientTabs.Confirmed,
          nowDate,
        });
        if (retainerRes.hasError || retainerRes.error) {
          logs.push(`Error: Retainer Audit - ${retainerRes.error}`);
          hasExpErrors = true;
          if (!firstError) firstError = `Error: Retainer Audit - ${retainerRes.error}`;
        } else {
          const rCount = retainerRes.count || 0;
          if (rCount > 0) {
            updateCount += rCount;
            msg += ` | Ret: ${rCount}`;
            if (retainerRes.logs && retainerRes.logs.length > 0) {
              logs.push(`[Retainers] Built/Updated ${rCount} child row(s) prior to Expense Audit:\n` + retainerRes.logs.join("\n"));
            }
          }
          if (clientTabs.Confirmed?.dirty) {
            await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
          }
        }
      }
    }

    // Step 2: Pre-Match Gaps
    await progress("Auditing pre-match expense gaps in Outgoings...");
    const gaps1 = evaluateAuditAllOutgoingsGaps_({
      keyInfoTab,
      alertTab,
      outgoingsTab: clientTabs.Outgoings,
      confirmedTab: clientTabs.Confirmed,
      pipelineTab: clientTabs.Pipeline,
      confCalcsTab: clientTabs.ConfCalcs,
      pipeCalcsTab: clientTabs.PipeCalcs,
      writeToSheet: false,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    await progress("Audited expenses: " + (gaps1?.count || 0) + " gap items checked");
    if (gaps1.hasError || gaps1.error) {
      logs.push(`Error: Audit Expense Gaps - ${gaps1.error}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Audit Expense Gaps - ${gaps1.error}`;
    } else if (gaps1.count > 0) {
      const g1Strict = gaps1.strictCount || 0;
      const g1Manual = gaps1.count - g1Strict;
      let g1Msg = "Pre-Match:";
      if (g1Strict > 0) g1Msg += ` Created ${g1Strict} Unreconciled Gaps.`;
      if (g1Manual > 0) g1Msg += ` Adjusted/Refreshed ${g1Manual} Placeholder Entries.`;
      if (gaps1.logs && gaps1.logs.length > 0) {
        const formattedLogs = gaps1.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
        g1Msg += "\n" + formattedLogs;
      }
      logs.push(g1Msg);
    }

    const prePullDirty = [clientTabs.Outgoings, clientTabs.Confirmed, clientTabs.Pipeline].filter((t) => t && t.dirty);
    if (prePullDirty.length > 0 && !dryRun) {
      // Persist pre-pull edits directly to relational tables before syncExpenseTransactionBreakdownDirect
      await commitRelationalAutomatorWorkspace(ctx, clientTabs, prePullDirty, {
        sheetsApi,
        dryRun: false,
        skipRecompute: true,
      });
    }

    // Step 3: Fresh Accounting Cost Download + Breakdown
    let breakdownRes = null;
    if (!skipPull) {
      await progress("Downloading fresh expenses from accounting software...");
      try {
        const pullRes = await pullNativeAccountingDirectCosts(ctx, {
          persistToDb: !dryRun,
          skipComparisonRecompute: true,
        });
        if (pullRes?.success) {
          expPullResult = {
            newExpenses: pullRes.newExpenses || [],
            updatedExpenses: pullRes.updatedExpenses || [],
          };
          if (Array.isArray(pullRes.allExpenseData)) {
            try {
              breakdownRes = await syncExpenseTransactionBreakdownDirect(ctx, {
                sheets: sheetsApi,
                injectedExpenseRows: pullRes.allExpenseData,
                dryRun,
                skipComparisonRecompute: true,
              });
              if (breakdownRes && breakdownRes.success === false) {
                const bdErrMsg = `Error: Expense Breakdown - ${breakdownRes.error || "Failed or aborted"}`;
                logs.push(bdErrMsg);
                hasExpErrors = true;
                if (!firstError) firstError = bdErrMsg;
              }
            } catch (bdErr) {
              const bdErrMsg = `Error: Expense Breakdown - ${bdErr?.message || bdErr}`;
              logs.push(bdErrMsg);
              hasExpErrors = true;
              if (!firstError) firstError = bdErrMsg;
            }
          }
        } else {
          expPullError = pullRes?.lastError || "Expense pull returned failure.";
        }
      } catch (pullErr) {
        expPullError = pullErr.message;
      }

      const expNewCount = expPullResult?.newExpenses?.length || 0;
      const expUpdCount = expPullResult?.updatedExpenses?.length || 0;
      await progress(`Expenses pulled: ${expNewCount} new, ${expUpdCount} updated`);
    }

    if (!dryRun && expPullResult) {
      invalidateClientRelationalMasterCache(ctx.clientName);
      ({ masterBundle, keyInfoGrid, alertGrid, jnlsFromAppGrid, staleExpensePushDays } = await loadExpenseContextBundle_(ctx));
      alertTab.valuesGrid = alertGrid.map((r) => [...r]);
      alertTab.formulasGrid = alertGrid.map((r) => [...r]);
      if (Number(breakdownRes?.updated || 0) > 0) {
        const reloadedOut = await loadRelationalAutomatorWorkspace(ctx, ["Outgoings"], { sheetsApi });
        if (reloadedOut?.Outgoings) {
          clientTabs.Outgoings = reloadedOut.Outgoings;
          if (clientTabs._relationalTracking && reloadedOut._relationalTracking?.outgoings) {
            clientTabs._relationalTracking.outgoings = reloadedOut._relationalTracking.outgoings;
          }
        }
      }
    }

    // Step 4: Pre-match Part-Paid Expenses (catch warn-only)
    let prePartPaidExpRes = null;
    try {
      prePartPaidExpRes = evaluateProcessPartPaidExpenses_({
        keyInfoTab,
        jnlsFromAppTab: makeMasterNativeTab_("JnlsFromApp", jnlsFromAppGrid),
        outgoingsTab: clientTabs.Outgoings,
        confirmedTab: clientTabs.Confirmed,
        nowDate,
      });
      if (prePartPaidExpRes && !prePartPaidExpRes.hasError && !prePartPaidExpRes.error && (prePartPaidExpRes.count || 0) > 0) {
        updateCount += prePartPaidExpRes.count;
        msg += ` | Part-paid: ${prePartPaidExpRes.count}`;
        logs.push(
          `Updated ${prePartPaidExpRes.count} part-paid expenses:\n` +
          (prePartPaidExpRes.logs ? prePartPaidExpRes.logs.join("\n") : "")
        );
      }
    } catch (prePpExpErr) {
      console.warn("Pre-match Part-Paid Expenses warning: " + prePpExpErr.message);
    }

    if (clientTabs.Confirmed?.dirty) {
      await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
    }

    // Step 5: Compute Outgoings Notes (#1) in memory (Step 13 persists final OutgNotes to DB)
    let outgNotesValues = computePullOutgoingsNotesGrid_({
      outgoingsNotesGrid: clientTabs.Outgoings?.notesGrid || {},
    }).safeNotes;

    // Step 6 & 7: Activate DirComp (B101) -> AutoTick -> PushExpDetails
    const prePushCalcsGuard = detectCollapsedCalcsTab_(clientTabs.ConfCalcs, clientTabs.Confirmed);
    if (prePushCalcsGuard.collapsed) {
      throw new Error(prePushCalcsGuard.reason);
    }
    await progress("Matching and pushing expenses to Confirmed and Outgoings...");
    const viewComparison = getTabCellValue_(alertTab, "B101");
    const evalB101 = buildDirCompGridWithControls_(
      masterBundle,
      clientTabs.ConfCalcs?.valuesGrid || [],
      clientTabs.Outgoings?.valuesGrid || [],
      outgNotesValues || [],
      viewComparison,
      true
    );
    const dirCompTab = makeMasterNativeTab_("DirComp", evalB101.DirComp);
    evaluateAutoTickExpenseRows_({ dirCompTab, alertTab });

    const pushRes = evaluatePushExpDetails_({
      dirCompTab,
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      outgoingsTab: clientTabs.Outgoings,
      nowDate,
    });
    let pushCount = 0;
    processedExpenseIds = [];
    if (pushRes.hasError || pushRes.error) {
      logs.push(`Error: Expense Matching - ${pushRes.error}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Expense Matching - ${pushRes.error}`;
    } else {
      pushCount = pushRes.count || 0;
      processedExpenseIds = pushRes.processedExpenseIds || [];
      if (pushCount > 0) {
        let pMsg = `Pushed ${pushCount} Expense Updates from Xero.`;
        if (pushRes.logs && pushRes.logs.length > 0) pMsg += "\n" + pushRes.logs.join("\n");
        logs.push(pMsg);
      }
    }

    if (clientTabs.Confirmed?.dirty || clientTabs.Outgoings?.dirty) {
      await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, {
        includeConf: Boolean(clientTabs.Confirmed?.dirty),
        includePipe: false,
        includeOutgoingsRow111: true,
      });
    }

    // Step 8: Post-Match Gaps + BD2
    await progress("Auditing post-match expense gaps in Outgoings...");
    const gaps2 = evaluateAuditAllOutgoingsGaps_({
      keyInfoTab,
      alertTab,
      outgoingsTab: clientTabs.Outgoings,
      confirmedTab: clientTabs.Confirmed,
      pipelineTab: clientTabs.Pipeline,
      confCalcsTab: clientTabs.ConfCalcs,
      pipeCalcsTab: clientTabs.PipeCalcs,
      writeToSheet: false,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    if (gaps2.hasError || gaps2.error) {
      logs.push(`Error: Audit Expense Gaps - ${gaps2.error}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Audit Expense Gaps - ${gaps2.error}`;
    } else if (gaps2.count > 0) {
      const g2Strict = gaps2.strictCount || 0;
      const g2Manual = gaps2.count - g2Strict;
      let g2Msg = "Post-Match:";
      if (g2Strict > 0) g2Msg += ` Created ${g2Strict} Unreconciled Gaps.`;
      if (g2Manual > 0) g2Msg += ` Adjusted/Refreshed ${g2Manual} Placeholder Entries.`;
      if (gaps2.logs && gaps2.logs.length > 0) {
        const formattedLogs = gaps2.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
        g2Msg += "\n" + formattedLogs;
      }
      logs.push(g2Msg);
    }

    const totalStrictGaps = (gaps1.strictCount || 0) + (gaps2.strictCount || 0);
    alertTab.setCell(2, 56, totalStrictGaps, { recordRemote: false }); // BD2

    // Step 9: Overdue Expenses Sweeps
    await progress("Sweeping overdue expenses in Confirmed and Outgoings...");
    const overdueConf = evaluateUpdateStaleExpensesInConfirmed_({
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    if (overdueConf.hasError || overdueConf.error) {
      logs.push(`Error: Overdue Expenses - ${overdueConf.error}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Overdue Expenses - ${overdueConf.error}`;
    } else if (overdueConf.count > 0) {
      logs.push(`Fixed ${overdueConf.count} overdue expenses in Confirmed:\n` + overdueConf.logs.join("\n"));
    }

    const overdueOut = evaluateUpdateOverdueExpensesInOutgoings_({
      keyInfoTab,
      outgoingsTab: clientTabs.Outgoings,
      nowDate,
    });
    if (overdueOut.hasError || overdueOut.error) {
      logs.push(`Error: Overdue Expenses - ${overdueOut.error}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Overdue Expenses - ${overdueOut.error}`;
    } else if (overdueOut.count > 0) {
      logs.push(`Fixed ${overdueOut.count} overdue expenses in Outgoings:\n` + overdueOut.logs.join("\n"));
    }

    // Step 10: Post-Match Part-Paid Expenses (errors set hasExpErrors)
    await progress("Processing part-paid expenses in Outgoings and Confirmed...");
    let partPaidExpRes = null;
    try {
      partPaidExpRes = evaluateProcessPartPaidExpenses_({
        keyInfoTab,
        jnlsFromAppTab: makeMasterNativeTab_("JnlsFromApp", jnlsFromAppGrid),
        outgoingsTab: clientTabs.Outgoings,
        confirmedTab: clientTabs.Confirmed,
        nowDate,
      });
      if (partPaidExpRes.hasError || partPaidExpRes.error) {
        logs.push(`Error: Part-Paid Expenses - ${partPaidExpRes.error}`);
        hasExpErrors = true;
        if (!firstError) firstError = `Error: Part-Paid Expenses - ${partPaidExpRes.error}`;
      } else if (partPaidExpRes.count > 0) {
        updateCount += partPaidExpRes.count;
        msg += ` | Part-paid: ${partPaidExpRes.count}`;
        logs.push(`Updated ${partPaidExpRes.count} part-paid expenses:\n` + partPaidExpRes.logs.join("\n"));
      }
    } catch (ppExpErr) {
      logs.push(`Error: Part-Paid Expenses - ${ppExpErr.message}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Part-Paid Expenses - ${ppExpErr.message}`;
    }

    // Step 11 & 12: Conditional 3rd Gap Audit post-match
    if (pushCount > 0 || (prePartPaidExpRes?.count || 0) > 0 || (partPaidExpRes?.count || 0) > 0) {
      await progress("Synchronizing outgoings notes and making up CoS...");
      try {
        if (clientTabs.Confirmed?.dirty || clientTabs.Outgoings?.dirty) {
          await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, {
            includeConf: Boolean(clientTabs.Confirmed?.dirty),
            includePipe: false,
            includeOutgoingsRow111: true,
          });
        }
        const finalGapAudit = evaluateAuditAllOutgoingsGaps_({
          keyInfoTab,
          alertTab,
          outgoingsTab: clientTabs.Outgoings,
          confirmedTab: clientTabs.Confirmed,
          pipelineTab: clientTabs.Pipeline,
          confCalcsTab: clientTabs.ConfCalcs,
          pipeCalcsTab: clientTabs.PipeCalcs,
          writeToSheet: false,
          nowDate,
          pushDays: staleExpensePushDays,
        });
        if (finalGapAudit && finalGapAudit.count > 0) {
          updateCount += finalGapAudit.count;
          logs.push(`Re-audited ${finalGapAudit.count} Outgoings/CoS notes post-match.`);
        }
      } catch (postAuditErr) {
        console.warn("Post-match outgoings audit warning:", postAuditErr.message);
      }
    }

    // Persist remaining dirty client tabs directly to relational tables, then Step 13 syncs OutgNotes & triggers recompute
    const remainingDirty = [clientTabs.Outgoings, clientTabs.Confirmed, clientTabs.Pipeline].filter((t) => t && t.dirty);
    const hadConfirmedDirty = Boolean(clientTabs.Confirmed?.dirty);
    if (remainingDirty.length > 0 && !dryRun) {
      await commitRelationalAutomatorWorkspace(ctx, clientTabs, remainingDirty, {
        sheetsApi,
        dryRun: false,
        skipRecompute: true,
      });
    }
    if (hadConfirmedDirty) {
      await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, {
        includeConf: true,
        includePipe: false,
        includeOutgoingsRow111: true,
      });
    }

    // Step 13: Pull Outgoings Notes (#2) — also flushes single pending recompute when !dryRun
    let pulledNotesOk = false;
    try {
      if (!dryRun) {
        const pullNotesRes2 = await pullOutgoingsNotesDirect(ctx, {
          sheets: sheetsApi,
          dryRun: false,
          skipComparisonRecompute: true,
        });
        if (!pullNotesRes2?.success) throw new Error(pullNotesRes2?.error || "Pull outgoings notes failed.");
        pulledNotesOk = true;
      }
      outgNotesValues = computePullOutgoingsNotesGrid_({
        outgoingsNotesGrid: clientTabs.Outgoings?.notesGrid || {},
      }).safeNotes;
    } catch (notesErr2) {
      logs.push(`Error: Pull Outgoings Notes - ${notesErr2.message}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Pull Outgoings Notes - ${notesErr2.message}`;
    } finally {
      if (!dryRun && remainingDirty.length > 0 && !pulledNotesOk) {
        try {
          await flushPendingClientRecomputes(sheetsApi, ctx.clientName, { throwOnError: true });
        } catch (flushErr) {
          const msgErr = `Error: Flush Client Recomputes - ${flushErr?.message || flushErr}`;
          logs.push(msgErr);
          hasExpErrors = true;
          if (!firstError) firstError = msgErr;
        }
      }
    }

    // Step 14: Switch DirComp to Report View B102 & calculate final discrepancies
    await progress("Calculating dashboard expense discrepancies...");
    const viewReport = getTabCellValue_(alertTab, "B102");
    postMatchGrids = buildDirCompGridWithControls_(
      masterBundle,
      clientTabs.ConfCalcs?.valuesGrid || [],
      clientTabs.Outgoings?.valuesGrid || [],
      outgNotesValues || [],
      viewReport,
      true
    );
    evaluateCalculateFinalExpenseDiscrepancies_({
      dirCompTab: makeMasterNativeTab_("DirComp", postMatchGrids.DirComp),
      alertTab,
    });

    updateCount += pushCount;
    if (msg === "") msg = "Run OK";

    if (expPullError) {
      logs.unshift(`Error: Expenses Download - ${expPullError}`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Expenses Download - ${expPullError}`;
    } else if (expPullResult) {
      const expPullSection = [];
      const newExps = expPullResult.newExpenses || [];
      const updatedExps = expPullResult.updatedExpenses || [];

      if (newExps.length > 0) {
        let text = `• New Expenses (${newExps.length}):\n` + newExps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (newExps.length > 20) text += `\n  ...and ${newExps.length - 20} more`;
        expPullSection.push(text);
      }
      if (updatedExps.length > 0) {
        let text =
          `• Updated Expenses (${updatedExps.length}):\n` + updatedExps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (updatedExps.length > 20) text += `\n  ...and ${updatedExps.length - 20} more`;
        expPullSection.push(text);
      }

      if (expPullSection.length > 0) {
        logs.unshift(`[Expenses Download]\n` + expPullSection.join("\n\n"));
      } else {
        logs.unshift(`[Expenses Download]\n• No new or updated expenses.`);
      }
    } else if (!skipPull) {
      logs.unshift(`Error: Expenses Download - Expenses pull returned no delta data.`);
      hasExpErrors = true;
      if (!firstError) firstError = `Error: Expenses Download - Expenses pull returned no delta data`;
    }

    const hasRealExpChanges =
      pushCount > 0 ||
      Boolean(partPaidExpRes && partPaidExpRes.count > 0) ||
      Boolean(gaps1 && gaps1.count > 0) ||
      Boolean(gaps2 && gaps2.count > 0) ||
      Boolean(overdueConf && overdueConf.count > 0) ||
      Boolean(overdueOut && overdueOut.count > 0) ||
      Boolean(expPullResult && ((expPullResult.newExpenses?.length || 0) > 0 || (expPullResult.updatedExpenses?.length || 0) > 0));

    if (hasExpErrors) {
      isSuccess = false;
      msg = firstError || "Error during run";
      summaryText = hasRealExpChanges ? "Adjustments made with errors." : firstError || "Error during run";
    } else if (!hasRealExpChanges) {
      summaryText = "No changes required.";
      logs.push("No new expenses matched or created.");
    } else {
      summaryText = "Adjustments made to expenses.";
    }
  } catch (e) {
    isSuccess = false;
    msg = "Error: Expenses Sequence - " + e.message;
    summaryText = "Error: Expenses Sequence";
    logs.push("Error: Expenses Sequence - " + e.message);
    hasExpErrors = true;
  }

  // Rolling log AC4 / BM4 + timestamp AB4 + unlock F4 = "NO"
  const rawHistory = getTabCellValue_(alertTab, "BM4");
  const rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
  alertTab.setCell(4, 65, rolling.historyJson, { recordRemote: false }); // BM4
  alertTab.setCell(4, 29, rolling.summary, { recordRemote: false });     // AC4
  alertTab.setCell(4, 28, nowDate, { recordRemote: false });             // AB4
  alertTab.setCell(4, 6, "NO", { recordRemote: false });                 // F4

  if (!dryRun) {
    await insertAutomationLogEntries(
      ctx,
      [
        {
          timestamp: nowDate.toISOString(),
          category: "EXPENSES",
          summary: summaryText,
          details: logs.join("\n\n"),
        },
      ],
      { source: "automator" }
    ).catch(() => { });

    const partialMaster = { DataChgAlert: alertTab.valuesGrid };
    if (postMatchGrids?.JnlAppList) partialMaster.JnlAppList = postMatchGrids.JnlAppList;
    if (postMatchGrids?.DirDashList) partialMaster.DirDashList = postMatchGrids.DirDashList;
    if (postMatchGrids?.DirComp) partialMaster.DirComp = postMatchGrids.DirComp;
    await syncMasterContextGridsToConfig(ctx, partialMaster).catch(() => { });

    invalidateClientRelationalMasterCache(ctx.clientName);
    invalidateClientNativeMasterCompCache(ctx.clientName);
    const compRes = await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => null);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["jobs", "outgoings", "cash", "views"]).catch(() => { });
    if (processedExpenseIds.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(null, {
        clientName: ctx.clientName,
        expenseIds: processedExpenseIds,
        resolvedStatus: "auto_resolved",
      }).catch(() => { });
    }
    try {
      let activeExpenseDiscrIds = null;
      if (String(ctx.comparisonExecMode || "").toLowerCase() === "relational") {
        const relDisc = await loadRelationalDiscrepancies(ctx, {
          domain: "dir",
          side: "app_vs_pulse",
          onlyFlagged: true,
        }).catch(() => null);
        if (Array.isArray(relDisc?.rows)) {
          activeExpenseDiscrIds = new Set();
          for (const dRow of relDisc.rows) {
            const f = dRow.discrepancy_flags || {};
            if (!f.missing && !f.descMismatch && !f.netMismatch && !f.vatMismatch && !f.recDateMismatch && !f.payDateMismatch && !f.statusMismatch) {
              continue;
            }
            const txId = String(dRow.app_snapshot?.txId || "").trim().replace(/^#/, "");
            if (txId) activeExpenseDiscrIds.add(txId);
          }
        }
      } else if (Array.isArray(compRes?.grids?.DirComp)) {
        activeExpenseDiscrIds = new Set();
        const dirCompGrid = compRes.grids.DirComp;
        for (let r = 5; r < dirCompGrid.length; r++) {
          const row = dirCompGrid[r] || [];
          const hasFlag = [40, 42, 43, 44, 45, 46, 47].some((c) => row[c] === 1 || String(row[c] || "").trim() === "1");
          if (!hasFlag) continue;
          const txId = String(row[6] || "").trim().replace(/^#/, "");
          if (txId) activeExpenseDiscrIds.add(txId);
        }
      }
      if (activeExpenseDiscrIds instanceof Set) {
        await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, {
          clientName: ctx.clientName,
          activeExpenseDiscrIds,
        }).catch(() => { });
      }
    } catch (_) { }
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });
  }

  return {
    success: isSuccess,
    clientName: ctx.clientName,
    userEmail,
    updateCount,
    directCostsPulled: Math.max(0, (jnlsFromAppGrid?.length || 1) - 1),
    summary: summaryText,
    logs,
    hadError: hasExpErrors,
    dcaGrid: alertTab.valuesGrid,
    keyInfoGrid: keyInfoTab.valuesGrid,
  };
}

// ============================================================================
// 9. PURE-NATIVE 16-CLIENT 6-SUITE VERIFICATION GATE (PHASE 7E-5)
// ============================================================================

function cloneGridLocal_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function normalizeParityVal_(val, { maskPlaceholderRand = false, maskNoteTimestamp = false } = {}) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return "InvalidDate";
    return `DATE:${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, "0")}-${String(val.getDate()).padStart(2, "0")}`;
  }
  if (typeof val === "number") {
    if (Math.abs(val) < 1e-9) return 0;
    return Math.round(val * 10000) / 10000;
  }
  if (typeof val === "boolean") return val;
  let s = String(val);
  if (maskPlaceholderRand) {
    s = s
      .replace(/PLACE-EXP-([A-Za-z]{3}-\d{2}|UNK)-[A-Za-z0-9]*-\d{3,4}/g, "PLACE-EXP-$1-XXXX")
      .replace(/PLACE-EXP-([A-Za-z]{3}-\d{2}|UNK)-\d{3,4}/g, "PLACE-EXP-$1-XXXX")
      .replace(/UNRECON-GAP-([A-Za-z]{3}-\d{2}|UNK)-[A-Za-z0-9]*-\d{3,4}/g, "UNRECON-GAP-$1-XXXX");
  }
  if (maskNoteTimestamp) {
    s = s
      .replace(/(\d{2}-[A-Za-z]{3}) \d{2}:\d{2}:/g, "$1 HH:MM:")
      .replace(/(\d{2}-[A-Za-z]{3}-\d{2}) \d{4}:/g, "$1 HHMM:");
  }
  return s;
}

function diffParityGrids_(suite, gridA = [], gridB = [], opts = {}) {
  const maxRows = Math.min(Math.max(gridA.length, gridB.length), opts.maxRows || 700);
  let mismatchCount = 0;
  const diffs = [];
  for (let r = 0; r < maxRows; r++) {
    const rowA = Array.isArray(gridA[r]) ? gridA[r] : [];
    const rowB = Array.isArray(gridB[r]) ? gridB[r] : [];
    const maxCols = Math.min(Math.max(rowA.length, rowB.length), opts.maxCols || 110);
    for (let c = 0; c < maxCols; c++) {
      const a = normalizeParityVal_(rowA[c], opts);
      const b = normalizeParityVal_(rowB[c], opts);
      if (a !== b) {
        if (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 0.005) continue;
        mismatchCount++;
        if (diffs.length < 10) {
          diffs.push({
            suite,
            row: r + 1,
            col: c + 1,
            cellKey: `R${r + 1}C${c + 1}`,
            expected: a,
            actual: b,
          });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

function diffNotesMaps_(suite, notesA = {}, notesB = {}, opts = {}) {
  const keys = new Set([...Object.keys(notesA || {}), ...Object.keys(notesB || {})]);
  let mismatchCount = 0;
  const diffs = [];
  for (const k of keys) {
    if (!/^\d+:\d+$/.test(k)) continue;
    const a = normalizeParityVal_(notesA[k] || "", {
      maskNoteTimestamp: true,
      maskPlaceholderRand: Boolean(opts.maskPlaceholderRand),
    });
    const b = normalizeParityVal_(notesB[k] || "", {
      maskNoteTimestamp: true,
      maskPlaceholderRand: Boolean(opts.maskPlaceholderRand),
    });
    if (a !== b) {
      mismatchCount++;
      if (diffs.length < 10) {
        diffs.push({ suite, cellKey: `NOTE:${k}`, expected: a, actual: b });
      }
    }
  }
  return { mismatchCount, diffs };
}

function diffRowGroups_(suite, groupsA = [], groupsB = []) {
  const norm = (arr) =>
    (arr || [])
      .filter((g) => g?.range)
      .map((g) => `${g.range.startIndex}:${g.range.endIndex}:${Number(g.depth) || 1}`)
      .sort();
  const sA = norm(groupsA);
  const sB = norm(groupsB);
  if (JSON.stringify(sA) !== JSON.stringify(sB)) {
    return {
      mismatchCount: 1,
      diffs: [{ suite, cellKey: "rowGroups", expected: sA, actual: sB }],
    };
  }
  return { mismatchCount: 0, diffs: [] };
}

function tickSamplePushCheckboxesInDirComp_(dirCompGrid, maxTicks = 3) {
  const cloned = cloneGridLocal_(dirCompGrid);
  if (cloned.length <= 5) return cloned;
  const secHeaders = cloned[3] || [];
  const colHeaders = cloned[4] || [];
  const sections = secHeaders.map((h) => String(h || "").trim().toLowerCase());
  for (let i = 1; i < sections.length; i++) {
    if (!sections[i]) sections[i] = sections[i - 1];
  }
  const findDashCol = (name) =>
    colHeaders.findIndex(
      (v, idx) => String(v || "").trim().toLowerCase() === name.toLowerCase() && sections[idx] === "dashboard compare"
    );
  const pushIdx = findDashCol("Push?");
  if (pushIdx === -1) return cloned;

  const flagIdxs = [
    findDashCol("Missing cost?"),
    findDashCol("Duplicate app ID?"),
    findDashCol("Descr. mismatch?"),
    findDashCol("Amount mismatch?"),
    findDashCol("Rec date mismatch?"),
    findDashCol("Pay date mismatch?"),
    findDashCol("Status mismatch?"),
  ].filter((i) => i !== -1);

  let alreadyTicked = 0;
  for (let r = 5; r < cloned.length; r++) {
    if (cloned[r]?.[pushIdx] === true) alreadyTicked++;
  }
  if (alreadyTicked > 0) return cloned;

  let ticked = 0;
  for (let r = 5; r < cloned.length && ticked < maxTicks; r++) {
    if (flagIdxs.some((ci) => cloned[r]?.[ci] === 1)) {
      while (cloned[r].length <= pushIdx) cloned[r].push("");
      cloned[r][pushIdx] = true;
      ticked++;
    }
  }
  return cloned;
}

export async function verifyPhase7eExpensesParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (clientName && cl.client_name !== clientName) return false;
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing client context");

      const [masterBundle, dirCompGrid, clientRecs] = await Promise.all([
        preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["directCosts"] }),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "DirComp"),
        loadNativeClientTabRecordsBatch(ctx, ["Outgoings", "Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        }),
      ]);

      const keyInfoBase = cloneGridLocal_(masterBundle?.config?.master_key_info_grid || []);
      while (keyInfoBase.length <= 27) keyInfoBase.push([]);
      while (keyInfoBase[27].length <= 23) keyInfoBase[27].push("");
      keyInfoBase[27][23] = "mock_c_7e3"; // X28

      const alertBase = cloneGridLocal_(masterBundle?.config?.data_chg_alert_grid || []);
      const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["JnlsFromApp"]));

      const outRec = clientRecs?.Outgoings || { values_grid: [], formulas_grid: [], notes_grid: {}, row_groups: [] };
      const confRec = clientRecs?.Confirmed || { values_grid: [], formulas_grid: [], notes_grid: {}, row_groups: [] };
      const pipeRec = clientRecs?.Pipeline || { values_grid: [], formulas_grid: [], notes_grid: {}, row_groups: [] };
      const confCalcsRec = clientRecs?.ConfCalcs || { values_grid: [] };
      const pipeCalcsRec = clientRecs?.PipeCalcs || { values_grid: [] };

      const makeClientNativeTab = (name, rec) =>
        new NativeGridTab({
          sheetRole: "client",
          name,
          valuesGrid: rec.values_grid || [],
          formulasGrid: rec.formulas_grid || [],
          notesGrid: rec.notes_grid || {},
          rowGroups: rec.row_groups || [],
          maxRows: Math.max((rec.values_grid || []).length, 600),
          maxCols: 110,
          isRemote: true,
        });

      const nowDate = new Date();
      const allDiffs = [];
      let totalMismatchCount = 0;

      const recordDiffs = (dv) => {
        totalMismatchCount += dv.mismatchCount;
        if (allDiffs.length < 10 && dv.diffs?.length) {
          allDiffs.push(...dv.diffs.slice(0, 10 - allDiffs.length));
        }
      };

      // Suite 1: auditAllOutgoingsGaps (determinism)
      {
        const natOutA = makeClientNativeTab("Outgoings", outRec);
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natPipeA = makeClientNativeTab("Pipeline", pipeRec);
        const natAlertA = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResA = evaluateAuditAllOutgoingsGaps_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: natAlertA,
          outgoingsTab: natOutA,
          confirmedTab: natConfA,
          pipelineTab: natPipeA,
          confCalcsTab: makeClientNativeTab("ConfCalcs", confCalcsRec),
          pipeCalcsTab: makeClientNativeTab("PipeCalcs", pipeCalcsRec),
          writeToSheet: true,
          nowDate,
        });

        const natOutB = makeClientNativeTab("Outgoings", outRec);
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natPipeB = makeClientNativeTab("Pipeline", pipeRec);
        const natAlertB = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResB = evaluateAuditAllOutgoingsGaps_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: natAlertB,
          outgoingsTab: natOutB,
          confirmedTab: natConfB,
          pipelineTab: natPipeB,
          confCalcsTab: makeClientNativeTab("ConfCalcs", confCalcsRec),
          pipeCalcsTab: makeClientNativeTab("PipeCalcs", pipeCalcsRec),
          writeToSheet: true,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "auditOutgoingsGaps:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        if (Number(natResA?.strictCount || 0) !== Number(natResB?.strictCount || 0)) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "auditOutgoingsGaps:strictCount",
            cellKey: "strictCount",
            expected: natResA?.strictCount,
            actual: natResB?.strictCount,
          });
        }
        const bd2A = natAlertA.valuesGrid?.[1]?.[55] ?? "";
        const bd2B = natAlertB.valuesGrid?.[1]?.[55] ?? "";
        if (bd2A !== bd2B) {
          totalMismatchCount++;
          allDiffs.push({ suite: "auditOutgoingsGaps:BD2", cellKey: "BD2", expected: bd2A, actual: bd2B });
        }
        for (const [tabName, tabA, tabB, checkGroups] of [
          ["Outgoings", natOutA, natOutB, false],
          ["Confirmed", natConfA, natConfB, true],
          ["Pipeline", natPipeA, natPipeB, true],
        ]) {
          recordDiffs(
            diffParityGrids_(`auditOutgoingsGaps:${tabName}:values`, tabA.valuesGrid, tabB.valuesGrid, {
              maxRows: 700,
              maxCols: 110,
              maskPlaceholderRand: true,
            })
          );
          recordDiffs(
            diffParityGrids_(`auditOutgoingsGaps:${tabName}:formulas`, tabA.formulasGrid, tabB.formulasGrid, {
              maxRows: 700,
              maxCols: 110,
              maskPlaceholderRand: true,
            })
          );
          recordDiffs(
            diffNotesMaps_(`auditOutgoingsGaps:${tabName}:notes`, tabA.notesGrid, tabB.notesGrid, {
              maskPlaceholderRand: true,
            })
          );
          if (checkGroups) {
            recordDiffs(diffRowGroups_(`auditOutgoingsGaps:${tabName}:rowGroups`, tabA.rowGroups, tabB.rowGroups));
          }
        }
      }

      // Suite 2: autoTickExpenseRows + PushExpDetails (determinism)
      {
        const natAutoDirCompA = makeMasterNativeTab_("DirComp", dirCompGrid);
        const natAutoDirCompB = makeMasterNativeTab_("DirComp", dirCompGrid);
        evaluateAutoTickExpenseRows_({ dirCompTab: natAutoDirCompA, alertTab: makeMasterNativeTab_("DataChgAlert", alertBase) });
        evaluateAutoTickExpenseRows_({ dirCompTab: natAutoDirCompB, alertTab: makeMasterNativeTab_("DataChgAlert", alertBase) });
        recordDiffs(diffParityGrids_("autoTickExpenses:DirComp", natAutoDirCompA.valuesGrid, natAutoDirCompB.valuesGrid, { maxRows: 500, maxCols: 175 }));

        const dirCompPushSeed = tickSamplePushCheckboxesInDirComp_(natAutoDirCompA.valuesGrid, 3);
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natOutA = makeClientNativeTab("Outgoings", outRec);
        const natDirA = makeMasterNativeTab_("DirComp", dirCompPushSeed);
        const natAlertA = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResA = evaluatePushExpDetails_({
          dirCompTab: natDirA,
          alertTab: natAlertA,
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          outgoingsTab: natOutA,
          nowDate,
        });

        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natOutB = makeClientNativeTab("Outgoings", outRec);
        const natDirB = makeMasterNativeTab_("DirComp", dirCompPushSeed);
        const natAlertB = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResB = evaluatePushExpDetails_({
          dirCompTab: natDirB,
          alertTab: natAlertB,
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          outgoingsTab: natOutB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "pushExpDetails:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("pushExpDetails:DirComp", natDirA.valuesGrid, natDirB.valuesGrid, { maxRows: 500, maxCols: 175 }));
        if ((natAlertA?.valuesGrid?.[1]?.[54] ?? "") !== (natAlertB?.valuesGrid?.[1]?.[54] ?? "")) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "pushExpDetails:BC2",
            cellKey: "BC2",
            expected: natAlertA?.valuesGrid?.[1]?.[54],
            actual: natAlertB?.valuesGrid?.[1]?.[54],
          });
        }
        recordDiffs(diffParityGrids_("pushExpDetails:Confirmed:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 110 }));
        recordDiffs(diffParityGrids_("pushExpDetails:Confirmed:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 110 }));
        recordDiffs(diffNotesMaps_("pushExpDetails:Confirmed:notes", natConfA.notesGrid, natConfB.notesGrid));
        recordDiffs(
          diffParityGrids_("pushExpDetails:Outgoings:values", natOutA.valuesGrid, natOutB.valuesGrid, {
            maxRows: 320,
            maxCols: 55,
            maskPlaceholderRand: true,
          })
        );
        recordDiffs(
          diffNotesMaps_("pushExpDetails:Outgoings:notes", natOutA.notesGrid, natOutB.notesGrid, {
            maskPlaceholderRand: true,
          })
        );
      }

      // Suite 3: updateStaleExpensesInConfirmed (force B47="Yes", determinism + 2nd-pass idempotency)
      {
        const alertStale = cloneGridLocal_(alertBase);
        while (alertStale.length <= 46) alertStale.push([]);
        while (alertStale[46].length <= 1) alertStale[46].push("");
        alertStale[46][1] = "Yes";

        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateUpdateStaleExpensesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertStale),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluateUpdateStaleExpensesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertStale),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "staleExpenses:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("staleExpenses:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 110 }));
        recordDiffs(diffNotesMaps_("staleExpenses:notes", natConfA.notesGrid, natConfB.notesGrid));

        const pass2 = evaluateUpdateStaleExpensesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertStale),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        if (Number(pass2?.count || 0) !== 0) {
          totalMismatchCount++;
          allDiffs.push({ suite: "staleExpenses:idempotent", cellKey: "pass2Count", expected: 0, actual: pass2?.count });
        }
      }

      // Suite 4: updateOverdueExpensesInOutgoings (determinism + 2nd-pass idempotency)
      {
        const natOutA = makeClientNativeTab("Outgoings", outRec);
        const natResA = evaluateUpdateOverdueExpensesInOutgoings_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          outgoingsTab: natOutA,
          nowDate,
        });
        const natOutB = makeClientNativeTab("Outgoings", outRec);
        const natResB = evaluateUpdateOverdueExpensesInOutgoings_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          outgoingsTab: natOutB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "overdueOutgoings:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("overdueOutgoings:values", natOutA.valuesGrid, natOutB.valuesGrid, { maxRows: 320, maxCols: 55 }));
        recordDiffs(diffNotesMaps_("overdueOutgoings:notes", natOutA.notesGrid, natOutB.notesGrid));

        const pass2 = evaluateUpdateOverdueExpensesInOutgoings_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          outgoingsTab: natOutA,
          nowDate,
        });
        if (Number(pass2?.count || 0) !== 0) {
          totalMismatchCount++;
          allDiffs.push({ suite: "overdueOutgoings:idempotent", cellKey: "pass2Count", expected: 0, actual: pass2?.count });
        }
      }

      // Suite 5: processPartPaidExpenses (determinism)
      {
        const natOutA = makeClientNativeTab("Outgoings", outRec);
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateProcessPartPaidExpenses_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          jnlsFromAppTab: makeMasterNativeTab_("JnlsFromApp", rawTabs.JnlsFromApp || []),
          outgoingsTab: natOutA,
          confirmedTab: natConfA,
          nowDate,
        });
        const natOutB = makeClientNativeTab("Outgoings", outRec);
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluateProcessPartPaidExpenses_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          jnlsFromAppTab: makeMasterNativeTab_("JnlsFromApp", rawTabs.JnlsFromApp || []),
          outgoingsTab: natOutB,
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "partPaidExpenses:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("partPaidExpenses:Outgoings:values", natOutA.valuesGrid, natOutB.valuesGrid, { maxRows: 320, maxCols: 55 }));
        recordDiffs(diffNotesMaps_("partPaidExpenses:Outgoings:notes", natOutA.notesGrid, natOutB.notesGrid));
        recordDiffs(diffParityGrids_("partPaidExpenses:Confirmed:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 110 }));
        recordDiffs(diffNotesMaps_("partPaidExpenses:Confirmed:notes", natConfA.notesGrid, natConfB.notesGrid));
      }

      // Suite 6: calculateFinalExpenseDiscrepancies (BA2/BB2 invariant + determinism)
      {
        const natAlertA = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResA = evaluateCalculateFinalExpenseDiscrepancies_({
          dirCompTab: makeMasterNativeTab_("DirComp", dirCompGrid),
          alertTab: natAlertA,
        });
        const natAlertB = makeMasterNativeTab_("DataChgAlert", alertBase);
        const natResB = evaluateCalculateFinalExpenseDiscrepancies_({
          dirCompTab: makeMasterNativeTab_("DirComp", dirCompGrid),
          alertTab: natAlertB,
        });

        const ba2A = natAlertA?.valuesGrid?.[1]?.[52] ?? "";
        const bb2A = natAlertA?.valuesGrid?.[1]?.[53] ?? "";
        const ba2B = natAlertB?.valuesGrid?.[1]?.[52] ?? "";
        const bb2B = natAlertB?.valuesGrid?.[1]?.[53] ?? "";
        if (
          ba2A !== ba2B ||
          bb2A !== bb2B ||
          Number(natResA.dashCount) !== Number(ba2A || 0) ||
          Number(natResA.appCount) !== Number(bb2A || 0) ||
          Number(natResA.dashCount) !== Number(natResB.dashCount)
        ) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "finalExpenseDisc:BA2_BB2",
            cellKey: "BA2:BB2",
            expected: `${ba2A}:${bb2A} (${natResA.dashCount}:${natResA.appCount})`,
            actual: `${ba2B}:${bb2B} (${natResB.dashCount}:${natResB.appCount})`,
          });
        }
      }

      return {
        clientName: cl.client_name,
        matched: totalMismatchCount === 0,
        mismatchCount: totalMismatchCount,
        sampleMismatches: allDiffs.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message || String(err),
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}
