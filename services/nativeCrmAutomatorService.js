/**
 * ============================================================================
 * PULSE PHASE 7E-4: NATIVE CRM WORKFLOW & AUTOMATION ENGINE
 * ============================================================================
 * 100% verbatim Node.js ports (using NativeGridTab + Direct Supabase/Sheets API,
 * with zero gasEnvironment/compiledMasterGas runtime dependency in production) of:
 *   - `updateCheckedRows`               (`4_CRM_Tasks.gs:684-1246`)
 *   - `updateCheckedRowsRight`          (`4_CRM_Tasks.gs:1248-1759`)
 *   - `_getProjectChildRows`            (`4_CRM_Tasks.gs:1768-1818`)
 *   - `_copyPipelineJobToConfirmed`     (`4_CRM_Tasks.gs:1825-2352`)
 *   - `processInstantConfirmedJobs_`    (`4_CRM_Tasks.gs:2380-2780`)
 *   - `processCRMWorkflow`              (`5_Agent_Receiver.gs:1188-1391`)
 *   - `updateCRMWarningFlags`           (`5_Agent_Receiver.gs:2283-2296`)
 *   - CRM diff & rolling log helpers    (`5_Agent_Receiver.gs:4194-4331`)
 *   - `runAgencyAutomator` Part 2 CRM   (`5_Agent_Receiver.gs:541-842`)
 *
 * Also exposes `verifyPhase7eCrmParity` (4-suite, 16-client pure-native
 * determinism and invariant verification gate).
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSheetsClient } from "./sheetsClient.js";
import { DEFAULT_STALE_PUSH_DAYS, isActiveClientRow, mapWithConcurrency, parseStalePushDays } from "../utils/helpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, invalidateMasterEngineCache } from "./masterEngineService.js";
import { resolveStage3AutomatorMode_ } from "./masterEngineCore.js";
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
  computeAndPersistNativeMasterComparisons,
  syncMasterContextGridsToConfig,
  invalidateClientNativeMasterCompCache,
} from "./nativeMasterComparisonService.js";
import {
  isPlaceholderInvoice_,
  isNonZeroRecharged_,
  parseVariableRetainerTag_,
  computeInclusiveRetainerMonths_,
  getDiscrepancySettings_,
  countRowsWithFlags_,
  computeUpdatedRollingLog_,
  safeParseDays_,
  evaluateAuditInvoiceGaps_,
  detectCollapsedCalcsTab_,
  detectCollapsedInvoiceInputs_,
} from "./nativeInvoiceAutomatorService.js";
import { evaluateAuditAllOutgoingsGaps_ } from "./nativeExpenseAutomatorService.js";
import { pullNativeCrmDeals } from "./nativeCrmPullService.js";
import {
  sanitizeSheetCell_,
  normalizeDateToYmd_,
  formatLogDate_,
  formatLogAmount_,
  persistConnectorScriptProperties,
} from "./nativeConnectorUtils.js";
import { insertAutomationLogEntries } from "./nativeSyncOrchestratorService.js";
import { invalidateClientActivityCache } from "./activityService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { formatGasDate } from "./gasRuntime/sheetValueUtils.js";
import { evaluateCRMList, evaluateCRMComp } from "./gasRuntime/masterFormulaEngine.js";
import {
  loadClientClosedMonthsMeta,
  buildExistingPulseJobsByCode,
  parseCrmSanitizerProps,
  buildCrmSanitizerScriptPropUpdates,
  todaySerialLondon,
  extractCrmSanitizerTenantConfig,
} from "./crmDataSanitizer.js";
import {
  evaluateCrmPreCommitDuplicateAndSpikeGuard,
  snapshotGridJobsForCrmBreaker,
} from "./crmWriteCircuitBreaker.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeCrmAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS (`4_CRM_Tasks.gs` & `5_Agent_Receiver.gs`)
// ============================================================================

const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();
const DEFAULT_TZ = "Europe/London";
const CRM_INVOICE_GAP_IMPACT_COLS_1BASED_ = new Set([6, 7, 9, 10, 11, 17, 20, 33, 34, 36, 38, 39, 40]);

function cloneGridLocal_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function makeMasterNativeTab_(name, valuesGrid) {
  return new NativeGridTab({
    sheetRole: "master",
    name,
    valuesGrid,
    isRemote: false,
  });
}

function getTabCellValue_(tab, a1Notation) {
  if (!tab) return "";
  const p = parseA1RangeLocal_(a1Notation, tab.name || "DataChgAlert");
  return tab.getValue(p.startRow1, p.startCol1);
}

function safeGetKeyInfoRetainerDur_(keyInfoTab) {
  try {
    const val = getTabCellValue_(keyInfoTab, "F18");
    if (val !== null && val !== undefined && String(val).trim() !== "") {
      return String(val).trim();
    }
  } catch { }
  return "Raw date rounding";
}

export function formatLogField_(val) {
  if (val === undefined || val === null) return "";
  return String(val).replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

export function isJobCostingSheet_(headers, keyInfoTab = null) {
  if (Array.isArray(headers)) {
    const h5 = String(headers[5] || "").trim().toLowerCase();
    const h8 = String(headers[8] || "").trim().toLowerCase();
    if (h5 === "date job will start" || h8 === "job revenue") return true;
  }
  try {
    if (keyInfoTab) {
      const styleVal = String(getTabCellValue_(keyInfoTab, "D11") || "").trim().toLowerCase();
      if (styleVal === "jobcosting") return true;
    }
  } catch { }
  return false;
}

export function hasRealLinkedInvoiceOnConfirmedBlock_(confirmedTab, targetRow, oldClientLower, oldJobLower) {
  if (!confirmedTab || !targetRow || targetRow < 2) return false;
  const lastRow = confirmedTab.getLastRow();
  const lastCol = confirmedTab.getLastColumn();
  if (lastRow < targetRow || lastCol < 1) return false;

  const headers = confirmedTab.getValues(1, 1, 1, lastCol)[0] || [];
  const normHeaders = headers.map((h) => String(h || "").replace(/\s+/g, " ").trim().toLowerCase());
  const findCol = (candidates) => {
    for (let i = 0; i < candidates.length; i++) {
      const idx = normHeaders.indexOf(candidates[i]);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const clientCol = findCol(["client"]);
  const jobCol = findCol(["job name", "job"]);
  const revCol = findCol(["revenue (proj total / ongoing pm) - excl vat", "job revenue", "revenue"]);
  const startCol = findCol(["start date", "date job will start"]);
  const invRefCols = [
    findCol(["inv 1 ref"]),
    findCol(["inv 2 ref"]),
    findCol(["inv 3 ref"]),
  ].filter((idx) => idx >= 0);

  if (invRefCols.length === 0) return false;

  const sliceRows = Math.min(25, Math.max(1, lastRow - targetRow + 1));
  const blockRows = confirmedTab.getValues(targetRow, 1, sliceRows, lastCol);

  for (let i = 0; i < blockRows.length; i++) {
    const row = blockRows[i];
    if (i > 0) {
      const cClient = clientCol >= 0 ? String(row[clientCol] || "").trim().toLowerCase() : "";
      const cJob = jobCol >= 0 ? String(row[jobCol] || "").trim().toLowerCase() : "";
      if (cClient !== oldClientLower || cJob !== oldJobLower) break;

      const cRevRaw = revCol >= 0 ? row[revCol] : "";
      const cRev = parseFloat(String(cRevRaw || "").replace(/[^0-9.-]/g, "")) || 0;
      const cStart = startCol >= 0 ? row[startCol] : "";
      if (cRev > 0 || (cStart && String(cStart).trim() !== "")) break;
    }

    for (let k = 0; k < invRefCols.length; k++) {
      const ref = String(row[invRefCols[k]] ?? "").trim();
      if (!ref || ref === "0") continue;
      if (!isPlaceholderInvoice_(ref)) return true;
    }
  }
  return false;
}

export function getSettingsToHeadersMap_(isJobCosting) {
  if (isJobCosting) {
    return {
      "Client mismatch?": ["client"],
      "Job name mismatch?": ["job name", "job"],
      "Revenue mismatch?": ["job revenue"],
      "Direct costs mismatch?": [], // Formula-derived on JobCosting (Cols AH & AO)
      "Start date mismatch?": ["date job will start"],
      "End date mismatch?": ["date job will end"],
      "% likel. mismatch": ["% likel.", "% likel"],
    };
  }
  return {
    "Client mismatch?": ["client"],
    "Job name mismatch?": ["job name", "job"],
    "Revenue mismatch?": ["revenue", "revenue (proj total / ongoing pm) - excl vat"],
    "Direct costs mismatch?": ["direct costs", "direct costs (proj total / ongoing pm) - excl vat"],
    "Start date mismatch?": ["start date"],
    "End date mismatch?": ["end date"],
    "% likel. mismatch": ["% likel.", "% likel"],
  };
}

function getPipelineBlankZeroFieldKind_(crmHeader, destHeader, isJobCosting) {
  if (isJobCosting) {
    if (crmHeader === "jobrevenue" || destHeader === "jobrevenue") return "revenue";
  } else {
    if (crmHeader === "revenue" || destHeader === "revenue" || destHeader === "revenueprojtotalongoingpmexclvat") {
      return "revenue";
    }
  }
  if (crmHeader === "likel" || crmHeader === "likelihood" || destHeader === "likel" || destHeader === "likelihood") {
    return "likelihood";
  }
  return null;
}

export function getCrmSourceColumnPresence_(discrepancyData, columnHeaders) {
  const normHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const hdrs = Array.isArray(columnHeaders) ? columnHeaders.slice(0, 13) : [];
  let revColIdx = hdrs.findIndex((h) => normHdr(h) === "revenue");
  if (revColIdx < 0) revColIdx = 3;
  let likeColIdx = hdrs.findIndex((h) => {
    const n = normHdr(h);
    return n === "likelihood" || n === "likel";
  });
  if (likeColIdx < 0) likeColIdx = 7;

  let hasAnyRevenue = false;
  let hasAnyLikelihood = false;
  const rows = Array.isArray(discrepancyData) ? discrepancyData : [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const hasIdentity = [0, 1, 2].some(
      (idx) => row[idx] !== null && row[idx] !== undefined && String(row[idx]).trim() !== ""
    );
    if (!hasIdentity) continue;
    if (
      !hasAnyRevenue &&
      row[revColIdx] !== null &&
      row[revColIdx] !== undefined &&
      String(row[revColIdx]).trim() !== ""
    ) {
      hasAnyRevenue = true;
    }
    if (
      !hasAnyLikelihood &&
      row[likeColIdx] !== null &&
      row[likeColIdx] !== undefined &&
      String(row[likeColIdx]).trim() !== ""
    ) {
      hasAnyLikelihood = true;
    }
    if (hasAnyRevenue && hasAnyLikelihood) break;
  }
  return { hasAnyRevenue, hasAnyLikelihood };
}

function isExistingNonZeroNumeric_(val, fieldKind) {
  if (val === null || val === undefined) return false;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return false;
    return fieldKind === "revenue" ? Math.abs(val) > 0.005 : Math.abs(val) > 1e-6;
  }
  const s = String(val).trim();
  if (!s) return false;
  const cleaned = s.replace(/[£$€%,\s]/g, "");
  if (!cleaned || Number.isNaN(Number(cleaned))) return false;
  const num = Number(cleaned);
  return fieldKind === "revenue" ? Math.abs(num) > 0.005 : Math.abs(num) > 1e-6;
}

export function resolvePipelineBlankZeroCell_(opts) {
  const rawIncoming = opts.rawIncoming === null || opts.rawIncoming === undefined ? "" : opts.rawIncoming;
  const incomingVal = String(rawIncoming).trim().toUpperCase();
  const blankZeroKind =
    opts.sourceSheetName === "Pipeline" && incomingVal === ""
      ? getPipelineBlankZeroFieldKind_(opts.crmHeader, opts.destHeader, opts.isJobCosting)
      : null;
  const colPopulated = blankZeroKind
    ? blankZeroKind === "revenue"
      ? opts.crmColPresence.hasAnyRevenue
      : opts.crmColPresence.hasAnyLikelihood
    : false;
  const existingNonZero = blankZeroKind ? isExistingNonZeroNumeric_(opts.existingVal, blankZeroKind) : false;
  const canCoerceBlankToZero = Boolean(
    blankZeroKind && opts.hasMatchedCrmIdentity && colPopulated && existingNonZero
  );

  if (blankZeroKind && opts.hasMatchedCrmIdentity && existingNonZero && !canCoerceBlankToZero) {
    console.warn(
      `[CRM Blank->Zero Circuit Breaker] Skipped zeroing "${opts.destHeader}" for ${opts.uniqueIdToFind} because the CRM source column is completely blank across all rows.`
    );
  }

  return {
    canCoerceBlankToZero,
    effectiveVal: canCoerceBlankToZero ? 0 : rawIncoming,
    effectiveIncomingStr: canCoerceBlankToZero ? "0" : incomingVal,
  };
}

export function ensureJobCostingRowFormulas_(
  sheetTab,
  rowNum,
  isConfirmed,
  headers,
  keyInfoTab,
  forceResetFormulas
) {
  if (!sheetTab || !rowNum || rowNum < 2 || !isJobCostingSheet_(headers, keyInfoTab)) return;
  const formulaMap = isConfirmed
    ? {
      11: `=M${rowNum}*KeyInfo!$D$13`,
      13: `=I${rowNum}/KeyInfo!$D$12`,
      14: `=M${rowNum}*KeyInfo!$D$13`,
      15: `=N${rowNum}-K${rowNum}`,
      21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
      33: `=if(I${rowNum}=0,"",I${rowNum})`,
      34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      38: `=F${rowNum}`,
      39: `=G${rowNum}`,
      41: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
    }
    : {
      33: `=I${rowNum}`,
      34: `=if(AG${rowNum}="","",((AG${rowNum}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${rowNum}*0.1))`,
      38: `=F${rowNum}`,
      39: `=G${rowNum}`,
      41: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
    };

  let existingFormulas = null;
  let existingValues = null;
  if (!forceResetFormulas) {
    try {
      existingFormulas = sheetTab.getFormulas(rowNum, 1, 1, 41)[0];
      existingValues = sheetTab.getValues(rowNum, 1, 1, 41)[0];
    } catch { }
  }

  for (const colStr of Object.keys(formulaMap)) {
    const col1 = Number(colStr);
    const formula = formulaMap[colStr];
    if (!forceResetFormulas && existingFormulas && existingValues) {
      const curF = String(existingFormulas[col1 - 1] || "");
      const curV = existingValues[col1 - 1];
      if (curF.startsWith("=") || (curV !== "" && curV !== null && curV !== undefined)) {
        continue;
      }
    }
    sheetTab.setCell(rowNum, col1, formula, { isFormula: true });
  }
}

export function restoreJobCostingDerivedFormulasForEditedCol_(sheetTab, rowNum, col1, isConfirmed) {
  if (!sheetTab || !rowNum || rowNum < 2 || !col1) return;
  let targets = null;
  if (isConfirmed) {
    if (col1 === 6) {
      targets = { 38: `=F${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 7) {
      targets = { 39: `=G${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 9) {
      targets = {
        13: `=I${rowNum}/KeyInfo!$D$12`,
        11: `=M${rowNum}*KeyInfo!$D$13`,
        14: `=M${rowNum}*KeyInfo!$D$13`,
        15: `=N${rowNum}-K${rowNum}`,
        21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
        33: `=if(I${rowNum}=0,"",I${rowNum})`,
        34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      };
    } else if (col1 === 11 || col1 === 17 || col1 === 20) {
      targets = {
        15: `=N${rowNum}-K${rowNum}`,
        21: `=(I${rowNum}-Q${rowNum})*T${rowNum}`,
        34: `=if(K${rowNum}+Q${rowNum}+U${rowNum}=0,"",K${rowNum}+Q${rowNum}+U${rowNum})`,
      };
    }
  } else {
    if (col1 === 6) {
      targets = { 38: `=F${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 7) {
      targets = { 39: `=G${rowNum}`, 41: `=if(AL${rowNum}>AM${rowNum},"Err","")` };
    } else if (col1 === 9) {
      targets = {
        33: `=I${rowNum}`,
        34: `=if(AG${rowNum}="","",((AG${rowNum}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${rowNum}*0.1))`,
      };
    }
  }
  if (!targets) return;
  for (const [targetColStr, formula] of Object.entries(targets)) {
    const targetCol1 = Number(targetColStr);
    const curF = typeof sheetTab.getFormula === "function" ? sheetTab.getFormula(rowNum, targetCol1) : "";
    if (!curF) {
      sheetTab.setCell(rowNum, targetCol1, formula, { isFormula: true });
    }
  }
}

export function clearJobRowPreservingFormulas_(sheetTab, targetRow, isConfirmed, headers, keyInfoTab = null) {
  const invClearCols = isConfirmed ? 21 : 19;
  if (!isJobCostingSheet_(headers, keyInfoTab)) {
    sheetTab.clearRange(targetRow, 1, 1, 40);
    sheetTab.clearRange(targetRow, 42, 1, invClearCols);
    sheetTab.clearRange(targetRow, 76, 1, 20);
    if (!isConfirmed && sheetTab.getLastColumn() >= 108) {
      sheetTab.clearRange(targetRow, 108, 1, 1); // DD
    }
    return;
  }
  if (isConfirmed) {
    sheetTab.clearRange(targetRow, 1, 1, 10);  // A..J
    sheetTab.clearRange(targetRow, 12, 1, 1);  // L
    sheetTab.clearRange(targetRow, 16, 1, 5);  // P..T
    sheetTab.clearRange(targetRow, 22, 1, 11); // V..AF
  } else {
    sheetTab.clearRange(targetRow, 1, 1, 32);  // A..AF
  }
  sheetTab.clearRange(targetRow, 35, 1, 3); // AI..AK
  sheetTab.clearRange(targetRow, 40, 1, 1); // AN
  sheetTab.clearRange(targetRow, 42, 1, invClearCols); // AP..BJ (Confirmed) / AP..BH (Pipeline)
  sheetTab.clearRange(targetRow, 76, 1, 20); // BX..CR
  if (!isConfirmed && sheetTab.getLastColumn() >= 108) {
    sheetTab.clearRange(targetRow, 108, 1, 1); // DD
  }
  ensureJobCostingRowFormulas_(sheetTab, targetRow, isConfirmed, headers, keyInfoTab, true);
}

export function findColumnIndexes_(sectionHeaders, columnHeaders, config) {
  const VALID_SECTIONS = ["Dashboard compare", "Actions required", "CRM compare", "Actions required 2"];
  const results = {};
  const errors = [];
  const columnToSectionMap = new Array(sectionHeaders.length);
  let currentSection = "";
  for (let i = 0; i < sectionHeaders.length; i++) {
    const sectionName = (sectionHeaders[i] || "").toString().trim();
    if (VALID_SECTIONS.some((validSection) => validSection.toLowerCase() === sectionName.toLowerCase())) {
      currentSection = sectionName.toLowerCase();
    }
    columnToSectionMap[i] = currentSection;
  }

  for (const key of Object.keys(config)) {
    const sectionToFind = config[key].section.toLowerCase();
    const headersToFind = Array.isArray(config[key].header) ? config[key].header : [config[key].header];
    const headersLower = headersToFind.map((h) => h.toLowerCase());

    let found = false;
    for (let i = 0; i < columnHeaders.length; i++) {
      const currentColumnHeader = (columnHeaders[i] || "").toString().trim().toLowerCase();
      const mappedSection = columnToSectionMap[i];
      if (mappedSection === sectionToFind && headersLower.includes(currentColumnHeader)) {
        results[key] = i + 1;
        found = true;
        break;
      }
    }
    if (!found) {
      if (["dateConfCol", "leadSrcCol", "directCostsCol", "prodLineCol"].includes(key)) {
        results[key] = -1;
      } else {
        errors.push(`- Column "${headersToFind.join(" or ")}" under section "${config[key].section}" was not found.`);
        results[key] = -1;
      }
    }
  }
  results.errorList = errors;
  return results;
}

export function valuesAreDifferent_(val1, val2, timeZone = DEFAULT_TZ) {
  const v1 = val1 === null || val1 === undefined ? "" : val1;
  const v2 = val2 === null || val2 === undefined ? "" : val2;
  if (v1 === v2) return false;

  const toSafeYmd = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const res = normalizeDateToYmd_(v, timeZone);
    if (res) return res;
    if (v instanceof Date) {
      return Number.isNaN(v.getTime()) ? null : formatGasDate(v, timeZone, "yyyy-MM-dd");
    }
    if (typeof v === "number" && v > 20000 && v < 70000) {
      const d = new Date(EPOCH_1899_MS + Math.round(v * 86400000));
      return formatGasDate(d, timeZone, "yyyy-MM-dd");
    }
    if (typeof v === "string") {
      const s = v.trim();
      if (!s) return null;
      const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
      if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}-${isoMatch[3].padStart(2, "0")}`;
      }
      const dmyMatch = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
      if (dmyMatch) {
        let y = dmyMatch[3];
        if (y.length === 2) y = (parseInt(y, 10) > 50 ? "19" : "20") + y;
        return `${y}-${dmyMatch[2].padStart(2, "0")}-${dmyMatch[1].padStart(2, "0")}`;
      }
      if (/^\d/.test(s)) {
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) {
          return formatGasDate(d, timeZone, "yyyy-MM-dd");
        }
      }
    }
    return null;
  };

  const ymd1 = toSafeYmd(v1);
  const ymd2 = toSafeYmd(v2);

  if (ymd1 && ymd2) return ymd1 !== ymd2;
  if (ymd1 || ymd2) return true;

  const n1 = typeof v1 === "number" ? v1 : typeof v1 === "string" && v1.trim() !== "" && !Number.isNaN(Number(v1)) ? Number(v1) : NaN;
  const n2 = typeof v2 === "number" ? v2 : typeof v2 === "string" && v2.trim() !== "" && !Number.isNaN(Number(v2)) ? Number(v2) : NaN;
  if (!Number.isNaN(n1) && !Number.isNaN(n2)) {
    return Math.abs(n1 - n2) > 0.005;
  }

  const s1 = String(v1).replace(/^'(?=[=+\-@])/, "").replace(/[\u00A0\s]+/g, " ").trim();
  const s2 = String(v2).replace(/^'(?=[=+\-@])/, "").replace(/[\u00A0\s]+/g, " ").trim();
  return s1 !== s2;
}

function isJobInConfirmed_(confirmedTab, jobId) {
  if (!confirmedTab || !jobId) return false;
  try {
    const confHeaders = confirmedTab.getValues(1, 1, 1, Math.max(1, confirmedTab.getLastColumn()))[0] || [];
    const pCol = confHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
    const idCol = pCol > 0 ? pCol : 3;
    const lastRow = confirmedTab.getLastRow();
    if (lastRow < 2) return false;
    const ids = confirmedTab.getValues(2, idCol, lastRow - 1, 1).flat();
    const cleanTarget = String(jobId).trim().toUpperCase();
    return ids.some((id) => String(id || "").trim().toUpperCase() === cleanTarget);
  } catch {
    return false;
  }
}

function normMatchText_(str) {
  return String(str === null || str === undefined ? "" : str)
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normClientKey_(str) {
  let cleaned = normMatchText_(str);
  let prev;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/\b(ltd|limited|inc|incorporated|llc|llp|corp|corporation|plc|company|co\.?\s*ltd)\b$/g, "").trim();
  } while (cleaned !== prev);
  return cleaned.replace(/\s+/g, "");
}

function parseMatchNum_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const str = String(val).trim();
  if (!str) return null;
  if (/[a-z]/i.test(str.replace(/\b(gbp|usd|eur|k|m)\b/gi, ""))) return null;
  const cleaned = str.replace(/[£$€,\s]/g, "");
  if (!/^[-+]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function parseMatchLikelihood_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return val > 1 && val <= 100 ? val / 100 : val;
  }
  const str = String(val).trim();
  if (!str) return null;
  const hasPct = str.indexOf("%") !== -1;
  const num = parseMatchNum_(str.replace(/%/g, ""));
  if (num === null) return null;
  return hasPct || (num > 1 && num <= 100) ? num / 100 : num;
}

// Preserves verbatim UTC toISOString() quirk for blank-code matcher (`4_CRM_Tasks.gs:501-539`)
function parseMatchYmd_(val) {
  if (val === null || val === undefined || val === "") return null;
  const MONTHS = {
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
    apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
    aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9,
    nov: 10, november: 10, dec: 11, december: 11,
  };
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  if (typeof val === "number" && val > 20000 && val < 70000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000).toISOString().slice(0, 10);
  }
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const n = Number(str);
    if (n > 20000 && n < 70000) {
      return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
    }
  }
  const iso = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const dMonY = str.match(/^(\d{1,2})[\s\-\/]([A-Za-z]{3,9})[\s\-\/](\d{2,4})$/);
  if (dMonY && MONTHS[dMonY[2].toLowerCase()] !== undefined) {
    let yr = parseInt(dMonY[3], 10);
    if (dMonY[3].length === 2) yr += yr > 50 ? 1900 : 2000;
    const mon = String(MONTHS[dMonY[2].toLowerCase()] + 1).padStart(2, "0");
    return `${yr}-${mon}-${String(parseInt(dMonY[1], 10)).padStart(2, "0")}`;
  }
  const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (dmy) {
    let yr = parseInt(dmy[3], 10);
    if (dmy[3].length === 2) yr += yr > 50 ? 1900 : 2000;
    const p1 = parseInt(dmy[1], 10);
    const p2 = parseInt(dmy[2], 10);
    const day = p2 > 12 ? p2 : p1;
    const mon = p2 > 12 ? p1 : p2;
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

function tokenJaccard_(a, b) {
  const ta = a.split(" ").filter((t) => t.length >= 2);
  const tb = b.split(" ").filter((t) => t.length >= 2);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setB = new Set(tb);
  const uniqA = Array.from(new Set(ta));
  let inter = 0;
  uniqA.forEach((t) => {
    if (setB.has(t)) inter++;
  });
  const union = uniqA.length + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function scoreBlankCodePair_(crmDeal, pipeCand) {
  const cText1 = normMatchText_(crmDeal.client);
  const cText2 = normMatchText_(pipeCand.client);
  const cKey1 = normClientKey_(crmDeal.client);
  const cKey2 = normClientKey_(pipeCand.client);

  let clientPoints = 0;
  let exactClient = false;
  if (cText1 && cText2 && cText1 === cText2) {
    clientPoints = 3;
    exactClient = true;
  } else if (cKey1 && cKey2 && cKey1 === cKey2) {
    clientPoints = 2;
  } else {
    return null;
  }

  const jText1 = normMatchText_(crmDeal.job);
  const jText2 = normMatchText_(pipeCand.job);
  const jComp1 = jText1.replace(/\s+/g, "");
  const jComp2 = jText2.replace(/\s+/g, "");

  let jobPoints = 0;
  let exactJob = false;
  if (jComp1 && jComp2 && jComp1 === jComp2) {
    jobPoints = 5;
    exactJob = true;
  } else if (jText1 && jText2) {
    const minLen = Math.min(jText1.length, jText2.length);
    const contains = minLen >= 4 && (jText1.indexOf(jText2) !== -1 || jText2.indexOf(jText1) !== -1);
    if (contains || tokenJaccard_(jText1, jText2) >= 0.75) {
      jobPoints = 3;
    } else {
      return null;
    }
  } else {
    return null;
  }

  let score = clientPoints + jobPoints;
  let matchedRev = false;
  let matchedStart = false;
  const r1 = parseMatchNum_(crmDeal.revenue);
  const r2 = parseMatchNum_(pipeCand.revenue);
  if (r1 !== null && r2 !== null && r1 > 0 && r2 > 0 && Math.abs(r1 - r2) <= 1) {
    score += 3;
    matchedRev = true;
  }
  const s1 = parseMatchYmd_(crmDeal.startDate);
  const s2 = parseMatchYmd_(pipeCand.startDate);
  if (s1 && s2 && s1 === s2) {
    score += 2;
    matchedStart = true;
  }
  const e1 = parseMatchYmd_(crmDeal.endDate);
  const e2 = parseMatchYmd_(pipeCand.endDate);
  if (e1 && e2 && e1 === e2) score += 1;
  const l1 = parseMatchLikelihood_(crmDeal.likelihood);
  const l2 = parseMatchLikelihood_(pipeCand.likelihood);
  if (l1 !== null && l2 !== null && Math.abs(l1 - l2) < 0.01) score += 1;

  const isClear =
    (exactClient && exactJob && score >= 8) ||
    ((!exactJob || !exactClient) && (matchedRev || matchedStart) && score >= 7);
  return { score, isClear };
}

export function buildBlankCodePipelineCandidates_(headers, allSourceData, actualSourceIdCol) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const hNorm = (headers || []).map(norm);
  const findCol = (names, fallback) => {
    for (let k = 0; k < names.length; k++) {
      const idx = hNorm.indexOf(norm(names[k]));
      if (idx !== -1) return idx;
    }
    return fallback;
  };
  const cIdx = findCol(["Client"], 0);
  const jIdx = findCol(["Job name", "Job"], 1);
  const idIdx = actualSourceIdCol > 0 ? actualSourceIdCol - 1 : findCol(["Project code", "Code", "Job ID"], 2);
  const revIdx = findCol(["Job revenue", "Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue"], 30);
  const startIdx = findCol(["Date job will start", "Start date"], 35);
  const endIdx = findCol(["Date job will end", "End date"], 36);
  const likelIdx = findCol(["% likel.", "Likelihood"], 39);

  const candidates = [];
  for (let r = 2; r < (allSourceData || []).length; r++) {
    const row = allSourceData[r] || [];
    const code = String(row[idIdx] || "").trim();
    if (code) continue;
    const client = String(row[cIdx] || "").trim();
    const job = String(row[jIdx] || "").trim();
    if (!client && !job) continue;
    candidates.push({
      rowNum: r + 1,
      claimed: false,
      client,
      job,
      revenue: revIdx >= 0 ? row[revIdx] : "",
      startDate: startIdx >= 0 ? row[startIdx] : "",
      endDate: endIdx >= 0 ? row[endIdx] : "",
      likelihood: likelIdx >= 0 ? row[likelIdx] : "",
    });
  }
  return candidates;
}

export function findClearBlankCodePipelineMatch_(candidates, crmDeal, otherPendingCrmDeals) {
  if (!candidates || candidates.length === 0) return null;
  const scored = [];
  candidates.forEach((cand) => {
    if (cand.claimed) return;
    const s = scoreBlankCodePair_(crmDeal, cand);
    if (s) scored.push({ cand, score: s.score, isClear: s.isClear });
  });
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best.isClear) return null;
  if (scored.length > 1 && scored[1].score >= best.score - 2) return null;

  if (Array.isArray(otherPendingCrmDeals) && otherPendingCrmDeals.length > 0) {
    for (let k = 0; k < otherPendingCrmDeals.length; k++) {
      const otherDeal = otherPendingCrmDeals[k];
      if (!otherDeal || String(otherDeal.code || "").trim().toUpperCase() === String(crmDeal.code || "").trim().toUpperCase()) {
        continue;
      }
      const otherScore = scoreBlankCodePair_(otherDeal, best.cand);
      if (otherScore && otherScore.score >= best.score - 2) return null;
    }
  }
  return best.cand;
}

export function formatDateDdMmYyOrPass_(val, existingVal, timeZone = DEFAULT_TZ) {
  if (val instanceof Date) {
    return formatGasDate(val, timeZone, "dd/MM/yy");
  }
  if (existingVal instanceof Date && typeof val === "number") {
    const convertedDate = new Date(EPOCH_1899_MS + Math.round(val * 86400000));
    return formatGasDate(convertedDate, timeZone, "dd/MM/yy");
  }
  return val;
}

// ============================================================================
// 2. CRM PULL DIFF & ROLLING LOG HELPERS (`5_Agent_Receiver.gs:4194-4331`)
// ============================================================================

export function getCrmColumnIndices_(headers) {
  const normHeaders = (headers || []).map((h) => String(h || "").trim());

  let idIdx = normHeaders.findIndex((h) =>
    /^(?:system\s*id(?:\s*\(do\s*not\s*edit\))?|opportunity\s*id|deal\s*id|task\s*id|id)$/i.test(h)
  );
  if (idIdx === -1) idIdx = normHeaders.findIndex((h) => /id$/i.test(h));
  if (idIdx === -1) idIdx = 0;

  let clientIdx = normHeaders.findIndex((h) =>
    /^(?:client(?:\s*name)?|lead\s*name|organization|organisation|client\s*\(party\)|company|customer)$/i.test(h)
  );
  if (clientIdx === -1) clientIdx = normHeaders.findIndex((h) => /(?:client|lead|org|party|company)/i.test(h));

  let jobIdx = normHeaders.findIndex(
    (h, i) =>
      i !== clientIdx &&
      !/^(?:user\s*name|owner|assignees?|client|lead|org)/i.test(h) &&
      /^(?:job(?:\s*name)?|opportunity(?:\s*name)?|deal(?:\s*name)?|task(?:\s*name)?|title)$/i.test(h)
  );
  if (jobIdx === -1) {
    jobIdx = normHeaders.findIndex(
      (h, i) => i !== clientIdx && !/^(?:user|owner|assignees?|client|lead)/i.test(h) && /^name$/i.test(h)
    );
  }
  if (jobIdx === -1) {
    jobIdx = normHeaders.findIndex(
      (h, i) => i !== clientIdx && !/^(?:user|owner|assignees?|client|lead)/i.test(h) && /(?:job|deal|task|title)/i.test(h)
    );
  }

  let valueIdx = normHeaders.findIndex((h) => /^(?:value|amount|revenue|total)$/i.test(h));
  if (valueIdx === -1) valueIdx = normHeaders.findIndex((h) => /(?:value|amount|revenue)/i.test(h));

  let statusIdx = normHeaders.findIndex((h) => /^(?:status|stage|milestone)$/i.test(h));
  if (statusIdx === -1) statusIdx = normHeaders.findIndex((h) => /(?:status|stage|milestone)/i.test(h));

  return { idIdx, clientIdx, jobIdx, valueIdx, statusIdx };
}

export function formatLogLikelihood_(val) {
  if (val === null || val === undefined || val === "") return "N/A";
  const s = String(val).trim();
  if (s.includes("%")) return s;
  const num = parseFloat(s);
  if (!Number.isNaN(num)) {
    if (num <= 1 && num > 0) return `${Math.round(num * 100)}%`;
    return `${num}%`;
  }
  return s;
}

export function formatNewCrmLogEntry_(row, headers, colIndices) {
  const id = String(row[colIndices.idIdx] || "N/A").trim();
  const client = colIndices.clientIdx !== -1 && row[colIndices.clientIdx] ? String(row[colIndices.clientIdx]).trim() : "";
  const job = colIndices.jobIdx !== -1 && row[colIndices.jobIdx] ? String(row[colIndices.jobIdx]).trim() : "";
  let title = "";
  if (client && job) title = `${client} | ${job}`;
  else title = client || job || "New Opportunity";

  const parts = [];
  if (
    colIndices.valueIdx !== -1 &&
    row[colIndices.valueIdx] !== undefined &&
    row[colIndices.valueIdx] !== null &&
    String(row[colIndices.valueIdx]).trim() !== ""
  ) {
    const val = formatLogAmount_(row[colIndices.valueIdx]);
    parts.push(`Value: £${val}`);
  }
  if (
    colIndices.statusIdx !== -1 &&
    row[colIndices.statusIdx] !== undefined &&
    row[colIndices.statusIdx] !== null &&
    String(row[colIndices.statusIdx]).trim() !== ""
  ) {
    parts.push(`Status: ${String(row[colIndices.statusIdx]).trim()}`);
  }

  return `[ID: ${id}] ${title}${parts.length > 0 ? " - " + parts.join(", ") : ""}`;
}

export function getCrmFieldChanges_(oldRow, newRow, headers, colIndices, timeZone = DEFAULT_TZ) {
  const changes = [];
  const maxCols = Math.max(oldRow.length, newRow.length, (headers || []).length);
  const IGNORE_HEADERS = [
    "updated date", "updated time", "updated at", "date updated", "last modified", "update time",
    "last swept", "last synced", "last sync",
    "system id (do not edit)", "opportunity id", "deal id", "task id", "id",
  ];

  for (let c = 0; c < maxCols; c++) {
    if (c === colIndices.idIdx) continue;
    const headerName = String((headers && headers[c]) || `Col ${c}`).trim();
    const normalizedHeader = headerName.replace(/^[^A-Za-z0-9]+/, "").trim().toLowerCase();
    if (IGNORE_HEADERS.includes(normalizedHeader) || IGNORE_HEADERS.includes(headerName.toLowerCase())) continue;

    const oldVal = oldRow[c];
    const newVal = newRow[c];

    if (/(?:date|time|close|won|created|start|due)/i.test(headerName)) {
      const oldYmd = normalizeDateToYmd_(oldVal, timeZone);
      const newYmd = normalizeDateToYmd_(newVal, timeZone);
      if (oldYmd && newYmd && oldYmd === newYmd) continue;
      const oldFormatted = formatLogDate_(oldVal, timeZone) || (oldVal ? String(oldVal).trim() : "Blank");
      const newFormatted = formatLogDate_(newVal, timeZone) || (newVal ? String(newVal).trim() : "Blank");
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    if (/(?:value|amount|revenue|cost)/i.test(headerName)) {
      const n1 = oldVal === null || oldVal === undefined || oldVal === "" ? 0 : Number(String(oldVal).replace(/[^0-9.-]/g, ""));
      const n2 = newVal === null || newVal === undefined || newVal === "" ? 0 : Number(String(newVal).replace(/[^0-9.-]/g, ""));
      if (!Number.isNaN(n1) && !Number.isNaN(n2) && Math.abs(n1 - n2) < 0.005) continue;
      const oldFormatted = formatLogAmount_(oldVal);
      const newFormatted = formatLogAmount_(newVal);
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    if (/(?:confidence|likelihood|probability)/i.test(headerName)) {
      const oldFormatted = formatLogLikelihood_(oldVal);
      const newFormatted = formatLogLikelihood_(newVal);
      if (oldFormatted === newFormatted) continue;
      changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      continue;
    }

    if (valuesAreDifferent_(oldVal, newVal, timeZone)) {
      const oldFormatted = oldVal === null || oldVal === undefined || String(oldVal).trim() === "" ? "Blank" : String(oldVal).trim();
      const newFormatted = newVal === null || newVal === undefined || String(newVal).trim() === "" ? "Blank" : String(newVal).trim();
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
    }
  }
  return changes;
}

// ============================================================================
// 3. PIPELINE -> CONFIRMED COPY & CHILD EXTRACTOR (`4_CRM_Tasks.gs:1768-2352`)
// ============================================================================

export function getProjectChildRows_(pipelineTab, sourceHeaders, parentRowIndex, clientName, jobName) {
  const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const map = Object.create(null);
  sourceHeaders.forEach((h, idx) => {
    map[normalize(h)] = idx;
  });

  const getVal = (rowValues, key) => (map[key] !== undefined ? rowValues[map[key]] : "");
  const colClient = map[normalize("Client")];
  const colJob = map[normalize("Job name")] !== undefined ? map[normalize("Job name")] : map[normalize("Job")];
  const colRevenue =
    map[normalize("Revenue (Proj total / Ongoing pm) - excl VAT")] !== undefined
      ? map[normalize("Revenue (Proj total / Ongoing pm) - excl VAT")]
      : map[normalize("Revenue")];
  const colStart = map[normalize("Start date")];

  const children = [];
  const lastRow = pipelineTab.getLastRow();
  const lastCol = pipelineTab.getLastColumn();

  for (let r = parentRowIndex + 1; r <= lastRow; r++) {
    const rowValues = pipelineTab.getValues(r, 1, 1, lastCol)[0] || [];
    const childClient = String(rowValues[colClient] || "").trim().toLowerCase();
    const childJob = String(rowValues[colJob] || "").trim().toLowerCase();
    const parentClient = String(clientName).trim().toLowerCase();
    const parentJob = String(jobName).trim().toLowerCase();

    if (childClient !== parentClient || childJob !== parentJob) break;

    const childRevenue = parseFloat(String(rowValues[colRevenue] || "").replace(/[^0-9.-]/g, "")) || 0;
    const childStart = rowValues[colStart];
    if (childRevenue > 0 || (childStart && String(childStart).trim() !== "")) break;

    children.push({
      revUnevenSplit: getVal(rowValues, "revunevensplit"),
      invoices: {
        inv1: {
          amt: getVal(rowValues, "projectinvoice1monthlyretainerexclvat"),
          date: getVal(rowValues, "inv1senddate"),
          status: getVal(rowValues, "inv1status"),
          ref: getVal(rowValues, "inv1ref"),
          days: getVal(rowValues, "inv1daystopay"),
        },
        inv2: {
          amt: getVal(rowValues, "projectinvoice2exclvat"),
          date: getVal(rowValues, "inv2senddate"),
          status: getVal(rowValues, "inv2status"),
          ref: getVal(rowValues, "inv2ref"),
          days: getVal(rowValues, "inv2daystopay"),
        },
        inv3: {
          amt: getVal(rowValues, "projectinvoice3exclvat"),
          date: getVal(rowValues, "inv3senddate"),
          status: getVal(rowValues, "inv3status"),
          ref: getVal(rowValues, "inv3ref"),
          days: getVal(rowValues, "inv3daystopay"),
        },
      },
      expenses: {
        exp1: {
          amt: getVal(rowValues, "directinv1amt"),
          date: getVal(rowValues, "directinv1recdate"),
          desc: getVal(rowValues, "directinv1descr"),
          id: getVal(rowValues, "dirinv1appid") || getVal(rowValues, "directinv1appid"),
          status: getVal(rowValues, "dirinv1status"),
          days: getVal(rowValues, "dirinv1daystopay"),
          vat: getVal(rowValues, "dirinv1vat"),
        },
        exp2: {
          amt: getVal(rowValues, "directinv2amt"),
          date: getVal(rowValues, "directinv2recdate"),
          desc: getVal(rowValues, "directinv2descr"),
          id: getVal(rowValues, "dirinv2appid") || getVal(rowValues, "directinv2appid"),
          status: getVal(rowValues, "dirinv2status"),
          days: getVal(rowValues, "dirinv2daystopay"),
          vat: getVal(rowValues, "dirinv2vat"),
        },
        exp3: {
          amt: getVal(rowValues, "directinv3amt"),
          date: getVal(rowValues, "directinv3recdate"),
          desc: getVal(rowValues, "directinv3descr"),
          id: getVal(rowValues, "dirinv3appid") || getVal(rowValues, "directinv3appid"),
          status: getVal(rowValues, "dirinv3status"),
          days: getVal(rowValues, "dirinv3daystopay"),
          vat: getVal(rowValues, "dirinv3vat"),
        },
      },
    });
  }

  return children;
}

export function copyPipelineJobToConfirmed_({
  confirmedTab,
  keyInfoTab = null,
  details,
  pipelineInvoices = null,
  pipelineExpenses = null,
  genMode = "None",
  retainerDay = 0,
  defaultDays = 30,
  pipelineChildRows = null,
  nowDate = new Date(),
} = {}) {
  if (!confirmedTab) return "Error: Confirmed sheet not found";

  const daysVal = defaultDays && defaultDays > 0 ? defaultDays : 30;
  const headers = confirmedTab.getValues(1, 1, 1, confirmedTab.getLastColumn())[0] || [];
  const map = Object.create(null);
  headers.forEach((h, i) => {
    map[String(h || "").trim().toLowerCase()] = i + 1;
  });

  const codeCol = map["project code"];
  if (codeCol && details.projCode) {
    const lastRow = confirmedTab.getLastRow();
    if (lastRow > 0) {
      const existingCodes = confirmedTab.getValues(1, codeCol, lastRow, 1).flat();
      const targetCode = String(details.projCode).trim().toUpperCase();
      if (existingCodes.some((c) => String(c).trim().toUpperCase() === targetCode)) {
        return `Skipped Copy: Job with Project Code "${details.projCode}" already exists in Confirmed.`;
      }
    }
  }

  const rowsToRead = Math.min(Math.max(1, confirmedTab.getLastRow() + 1), confirmedTab.getMaxRows());
  const allData = confirmedTab.getValues(1, 1, rowsToRead, 96);
  let lastRowWithContent = 0;
  for (let i = allData.length - 1; i >= 0; i--) {
    const row = allData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || isNonZeroRecharged_(row[17]);
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 62).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      lastRowWithContent = i + 1;
      break;
    }
  }
  const newRow = lastRowWithContent + 1;

  const vrTagPreview_ = parseVariableRetainerTag_(details.revUnevenSplit);
  const isVarRetPreview_ = Boolean(String(details.jobType).trim().toLowerCase() === "retainer" && vrTagPreview_);
  const varRowsNeeded_ = isVarRetPreview_ ? 19 : 1;

  const rowsNeeded = isVarRetPreview_
    ? varRowsNeeded_
    : 1 + (String(details.jobType).trim().toLowerCase() === "retainer" ? 18 : pipelineChildRows ? pipelineChildRows.length : 0);
  if (newRow + rowsNeeded > confirmedTab.getMaxRows()) {
    confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), rowsNeeded + 5);
  }

  const setVal = (row, header, val) => {
    if (val === "_SKIP_THIS_CELL_") return;

    let col = map[header.toLowerCase()];
    if (!col && header === "Job name") col = map["job"];
    if (!col && header === "Revenue") col = map["revenue (proj total / ongoing pm) - excl vat"];
    if (!col && header === "Direct costs") col = map["direct costs (proj total / ongoing pm) - excl vat"];

    if (!col && (header.toLowerCase() === "vat" || header.toLowerCase() === "vat?")) col = map["vat?"];

    if (!col && header === "Date conf") {
      const foundKey = Object.keys(map).find((k) => {
        const clean = k.replace(/[^a-z]/g, "");
        return clean.includes("dateconf") || clean.includes("confdate") || (clean.includes("date") && clean.includes("conf"));
      });
      if (foundKey) col = map[foundKey];
    }

    if (!col) {
      const hLower = String(header).toLowerCase();
      if (hLower.startsWith("direct inv")) {
        col = map[hLower.replace(/^direct inv/, "dir inv")];
      } else if (hLower.startsWith("dir inv")) {
        col = map[hLower.replace(/^dir inv/, "direct inv")];
      }
    }

    if (!col) {
      const cleanHeader = String(header).toLowerCase().replace(/[^a-z0-9]/g, "");
      const foundIdx = headers.findIndex((h) => {
        const cleanH = String(h).toLowerCase().replace(/[^a-z0-9]/g, "");
        if (cleanH === cleanHeader) return true;
        const normH = cleanH.replace(/^directinv/, "dirinv");
        const normHeader = cleanHeader.replace(/^directinv/, "dirinv");
        return normH === normHeader;
      });
      if (foundIdx !== -1) col = foundIdx + 1;
    }

    if (col) {
      const hStr = String(header).toLowerCase();
      let finalVal = val;
      if (typeof val === "string") {
        if (val.includes("GMT") && val.match(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2}/)) {
          const parsed = new Date(val);
          if (!Number.isNaN(parsed.getTime())) finalVal = parsed;
        } else if (hStr.includes("date") || hStr.includes("conf") || (map["date conf"] && col === map["date conf"])) {
          const parsed = new Date(val);
          if (!Number.isNaN(parsed.getTime())) finalVal = parsed;
        }
      } else if (
        typeof val === "number" &&
        val > 20000 &&
        val < 70000 &&
        (hStr.includes("date") || hStr.includes("conf") || (map["date conf"] && col === map["date conf"]))
      ) {
        finalVal = new Date(EPOCH_1899_MS + Math.round(val * 86400000));
      }

      const isTextField = /\b(code|ref|id|no\b|client|job)\b/i.test(hStr) || hStr === "invoice no";

      if (finalVal instanceof Date) {
        confirmedTab.setCell(row, col, finalVal);
      } else if (isTextField && finalVal !== "" && finalVal != null) {
        confirmedTab.textCols.add(col - 1);
        confirmedTab.setCell(row, col, sanitizeSheetCell_(String(finalVal)), { isRef: true });
      } else {
        confirmedTab.setCell(row, col, sanitizeSheetCell_(finalVal));
      }
    }
  };

  try {
    confirmedTab.unhideRow(newRow, 1);
  } catch { }

  const isTargetJobCosting = isJobCostingSheet_(headers, keyInfoTab);
  if (isTargetJobCosting) {
    ensureJobCostingRowFormulas_(confirmedTab, newRow, true, headers, keyInfoTab, false);
  }
  const isRetainer = String(details.jobType).trim().toLowerCase() === "retainer";
  const vrTag = parseVariableRetainerTag_(details.revUnevenSplit);
  const isVarRetainer = Boolean(isRetainer && vrTag);
  const isFixedRetainer = isRetainer && !isVarRetainer;

  if (details.dynamicPayload) {
    for (const header of Object.keys(details.dynamicPayload)) {
      const hNorm = String(header || "").trim().toLowerCase();
      const cleanH = hNorm.replace(/[^a-z0-9]/g, "");

      if (isFixedRetainer && (cleanH.includes("inv") || cleanH.includes("invoice"))) {
        if (cleanH.includes("projectinvoice") || cleanH.includes("inv1") || cleanH.includes("inv2") || cleanH.includes("inv3")) {
          continue;
        }
      }

      if (cleanH.includes("inv") && (cleanH.includes("ref") || cleanH.includes("id") || cleanH.includes("no"))) {
        const refVal = String(details.dynamicPayload[header] || "").trim();
        if (isPlaceholderInvoice_(refVal)) continue;
      }

      if (isTargetJobCosting) {
        if (
          hNorm === "revenue" ||
          hNorm === "revenue (proj total / ongoing pm) - excl vat" ||
          hNorm === "direct costs" ||
          hNorm === "direct costs (proj total / ongoing pm) - excl vat" ||
          hNorm === "start date" ||
          hNorm === "end date" ||
          hNorm === "gross profit" ||
          hNorm === "gross profit (excl. direct costs)" ||
          hNorm === "% margin" ||
          hNorm === "billable total" ||
          hNorm === "variance"
        ) {
          continue;
        }
        const mappedCol = map[hNorm];
        if (mappedCol && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(mappedCol)) {
          continue;
        }
      }
      setVal(newRow, header, details.dynamicPayload[header]);
    }
  }

  const getDynamicVal_ = (keys) => {
    if (!details.dynamicPayload) return undefined;
    for (const k of keys) {
      if (details.dynamicPayload[k] !== undefined && details.dynamicPayload[k] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[k];
      }
      const match = Object.keys(details.dynamicPayload).find(
        (dk) => dk.trim().toLowerCase() === k.trim().toLowerCase()
      );
      if (match && details.dynamicPayload[match] !== undefined && details.dynamicPayload[match] !== "_SKIP_THIS_CELL_") {
        return details.dynamicPayload[match];
      }
    }
    return undefined;
  };

  const dynamicJobRev = getDynamicVal_(["Job revenue", "Job Revenue"]);
  const dynamicRev = getDynamicVal_(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"]);
  const effectiveRevenue =
    details.revenue && details.revenue !== "_SKIP_THIS_CELL_"
      ? details.revenue
      : dynamicJobRev !== undefined
        ? dynamicJobRev
        : dynamicRev !== undefined
          ? dynamicRev
          : details.revenue;

  const dynamicJobStart = getDynamicVal_(["Date job will start"]);
  const dynamicStart = getDynamicVal_(["Start date", "Start Date"]);
  const effectiveStartDate =
    details.startDate && details.startDate !== "_SKIP_THIS_CELL_"
      ? details.startDate
      : dynamicJobStart !== undefined
        ? dynamicJobStart
        : dynamicStart !== undefined
          ? dynamicStart
          : details.startDate;

  const dynamicJobEnd = getDynamicVal_(["Date job will end"]);
  const dynamicEnd = getDynamicVal_(["End date", "End Date"]);
  const effectiveEndDate =
    details.endDate && details.endDate !== "_SKIP_THIS_CELL_"
      ? details.endDate
      : dynamicJobEnd !== undefined
        ? dynamicJobEnd
        : dynamicEnd !== undefined
          ? dynamicEnd
          : details.endDate;

  setVal(newRow, "Client", details.client);
  setVal(newRow, "Job name", details.jobName);
  setVal(newRow, "Project code", details.projCode);
  setVal(newRow, "Date conf", details.dateConf);
  setVal(newRow, "Project / retainer", details.jobType);
  if (isTargetJobCosting) {
    const finalJobRev =
      effectiveRevenue !== "_SKIP_THIS_CELL_" ? effectiveRevenue : dynamicJobRev || dynamicRev || "";
    setVal(newRow, "Job revenue", finalJobRev);
    setVal(newRow, "Date job will start", effectiveStartDate !== "_SKIP_THIS_CELL_" ? effectiveStartDate : "");
    setVal(newRow, "Date job will end", effectiveEndDate !== "_SKIP_THIS_CELL_" ? effectiveEndDate : "");
  } else {
    setVal(newRow, "Revenue", effectiveRevenue !== "_SKIP_THIS_CELL_" ? effectiveRevenue : "");
    setVal(newRow, "Start date", effectiveStartDate !== "_SKIP_THIS_CELL_" ? effectiveStartDate : "");
    setVal(newRow, "End date", effectiveEndDate !== "_SKIP_THIS_CELL_" ? effectiveEndDate : "");
  }

  if (details.revUnevenSplit) setVal(newRow, "RevUnevenSplit", details.revUnevenSplit);

  if (pipelineExpenses) {
    ["exp1", "exp2", "exp3"].forEach((k, idx) => {
      const i = idx + 1;
      if ((parseFloat(pipelineExpenses[k].amt) || 0) > 0 || pipelineExpenses[k].desc) {
        setVal(newRow, `Direct inv ${i} amt`, pipelineExpenses[k].amt);
        setVal(newRow, `Direct inv ${i} descr.`, pipelineExpenses[k].desc);
        setVal(newRow, `Direct inv ${i} rec date`, pipelineExpenses[k].date);
        setVal(newRow, `Dir inv ${i} app id`, pipelineExpenses[k].id);
        setVal(newRow, `Dir inv ${i} status`, pipelineExpenses[k].status);
        setVal(newRow, `Dir inv ${i} VAT?`, pipelineExpenses[k].vat);

        const expDays = safeParseDays_(pipelineExpenses[k].days, `Parent Exp ${i}`);
        setVal(newRow, `Dir inv ${i} days to pay`, expDays || daysVal);
      }
    });
  }

  const targetDayVal = retainerDay && retainerDay > 0 ? retainerDay : 28;
  const parseDateSafe_ = (d) => {
    if (d instanceof Date) return d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    return new Date(d);
  };

  if (isVarRetainer && effectiveStartDate && effectiveStartDate !== "_SKIP_THIS_CELL_") {
    const startDateVR = parseDateSafe_(effectiveStartDate);
    const isOngoingVR =
      !effectiveEndDate ||
      effectiveEndDate === "_SKIP_THIS_CELL_" ||
      String(effectiveEndDate).indexOf("2050") !== -1 ||
      Boolean(vrTag.noEndDate);
    const endDateVR = isOngoingVR ? new Date(2050, 11, 31) : parseDateSafe_(effectiveEndDate);
    if (startDateVR && !Number.isNaN(startDateVR.getTime())) {
      const startYm = startDateVR.getFullYear() * 12 + startDateVR.getMonth();
      const nowVR = new Date(nowDate);
      const capYm = nowVR.getFullYear() * 12 + nowVR.getMonth() + 18;
      const rawEndYm =
        endDateVR && !Number.isNaN(endDateVR.getTime())
          ? endDateVR.getFullYear() * 12 + endDateVR.getMonth()
          : capYm;
      const targetEndYm = Math.max(startYm, Math.min(rawEndYm, capYm));
      const vrMonthsCount = targetEndYm - startYm + 1;

      if (newRow + vrMonthsCount - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(
          confirmedTab.getMaxRows(),
          newRow + vrMonthsCount - 1 - confirmedTab.getMaxRows() + 5
        );
      }

      const rawBaseRev =
        vrTag.baseRev > 0
          ? vrTag.baseRev
          : parseFloat(String(effectiveRevenue || "0").replace(/[^0-9.-]/g, "")) || 0;
      const dynamicDCVal = getDynamicVal_(["Direct costs", "Direct Costs", "Direct costs (Proj total / Ongoing pm) - excl VAT"]);
      const rawBaseDC =
        vrTag.baseDC >= 0 && vrTag.baseDC !== undefined
          ? vrTag.baseDC
          : parseFloat(String(dynamicDCVal || "0").replace(/[^0-9.-]/g, "")) || 0;
      const sendDayVR = Math.min(28, Math.max(1, vrTag.sendDay || targetDayVal));
      const cleanSeriesName = String(vrTag.seriesName || details.jobName || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\|/g, "-")
        .trim();
      const vrEndTagStr =
        vrTag.endDate ||
        (isOngoingVR ? "31-Dec-2050" : formatGasDate(endDateVR, DEFAULT_TZ, "dd-MMM-yyyy"));
      const aeTagStr = `[VarRetainer] ${cleanSeriesName} | baseRev:${rawBaseRev} | baseDC:${rawBaseDC} | end:${vrEndTagStr} | day:${sendDayVR}`;
      const mShortNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const leadSrcVal = getDynamicVal_(["Lead src", "Lead source", "Lead Source"]);
      const vatVal = getDynamicVal_(["VAT?", "VAT"]) || "Yes";
      const prodLineVal = getDynamicVal_(["Product line", "Product Line", "Prod. line"]);
      const pipeInv1Ref = pipelineInvoices && pipelineInvoices.inv1 ? String(pipelineInvoices.inv1.ref || "").trim() : "";
      const pipeInv1HasReal = Boolean(pipeInv1Ref && !isPlaceholderInvoice_(pipeInv1Ref));
      const expDayVR = 28;
      const pipeHasExp1 = Boolean(
        pipelineExpenses && ((parseFloat(pipelineExpenses.exp1.amt) || 0) > 0 || pipelineExpenses.exp1.desc)
      );

      for (let m = 0; m < vrMonthsCount; m++) {
        const ymVal = startYm + m;
        const yr = Math.floor(ymVal / 12);
        const mo = ((ymVal % 12) + 12) % 12;
        const mStart = new Date(yr, mo, 1);
        const mEnd = new Date(yr, mo + 1, 0);
        const targetRowN = newRow + m;
        const mJobName = `${cleanSeriesName} - ${mShortNames[mo]} ${yr}`;
        const maxDim = mEnd.getDate();
        const invDate = new Date(yr, mo, Math.min(sendDayVR, maxDim));
        const expDate = new Date(yr, mo, Math.min(expDayVR, maxDim));

        if (m > 0) {
          try {
            confirmedTab.unhideRow(targetRowN, 1);
          } catch { }
          if (isTargetJobCosting) {
            ensureJobCostingRowFormulas_(confirmedTab, targetRowN, true, headers, keyInfoTab, false);
          }
          setVal(targetRowN, "Client", details.client);
          setVal(targetRowN, "Project code", details.projCode);
          setVal(targetRowN, "Project / retainer", "Retainer");
          if (leadSrcVal !== undefined && leadSrcVal !== "") setVal(targetRowN, "Lead src", leadSrcVal);
          setVal(targetRowN, "VAT?", vatVal);
          if (prodLineVal !== undefined && prodLineVal !== "") setVal(targetRowN, "Product line", prodLineVal);
        }

        setVal(targetRowN, "Job name", mJobName);
        setVal(targetRowN, "RevUnevenSplit", aeTagStr);
        if (isTargetJobCosting) {
          setVal(targetRowN, "Date job will start", mStart);
          setVal(targetRowN, "Date job will end", mEnd);
          setVal(targetRowN, "Job revenue", rawBaseRev);
        } else {
          setVal(targetRowN, "Start date", mStart);
          setVal(targetRowN, "End date", mEnd);
          setVal(targetRowN, "Revenue", rawBaseRev);
          setVal(targetRowN, "Direct costs", rawBaseDC);
        }

        if (m > 0 || !pipeInv1HasReal) {
          if (rawBaseRev > 0) {
            setVal(targetRowN, "Project invoice 1 / monthly retainer (excl VAT)", rawBaseRev);
            setVal(targetRowN, "Inv 1 SEND date", invDate);
            setVal(
              targetRowN,
              "Inv 1 days to pay",
              (pipelineInvoices && pipelineInvoices.inv1 && pipelineInvoices.inv1.days) || daysVal
            );
          }
        }
        if ((m > 0 || !pipeHasExp1) && rawBaseDC > 0) {
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          setVal(targetRowN, "Direct inv 1 descr.", "Placeholder - Direct cost");
          setVal(targetRowN, "Direct inv 1 amt", rawBaseDC);
          setVal(targetRowN, "Dir inv 1 VAT?", vatVal);
          setVal(targetRowN, "Direct inv 1 rec date", expDate);
          setVal(targetRowN, "Dir inv 1 days to pay", daysVal);
          setVal(targetRowN, "Dir inv 1 app id", `PLACE-EXP-${mShortNames[mo]}-${String(yr).slice(-2)}-${rand4}`);
        }
      }

      const logClientVR = formatLogField_(details.client);
      const logJobNameVR = formatLogField_(cleanSeriesName);
      const logCodeVR = formatLogField_(details.projCode);
      const codeSuffixVR = logCodeVR ? ` [${logCodeVR}]` : "";
      return `Converted Pipeline Variable Retainer (${vrMonthsCount} months) to Confirmed: ${logClientVR} | ${logJobNameVR}${codeSuffixVR}`;
    }
  }

  // Fixed Retainer (only if no child rows in Pipeline)
  if (
    isFixedRetainer &&
    (!pipelineChildRows || pipelineChildRows.length === 0) &&
    effectiveStartDate &&
    effectiveStartDate !== "_SKIP_THIS_CELL_" &&
    effectiveEndDate &&
    effectiveEndDate !== "_SKIP_THIS_CELL_" &&
    effectiveRevenue &&
    effectiveRevenue !== "_SKIP_THIS_CELL_"
  ) {
    const startDate = parseDateSafe_(effectiveStartDate);
    const endDate = parseDateSafe_(effectiveEndDate);

    let recurringAmt = parseFloat(String(effectiveRevenue).replace(/[^0-9.-]/g, "")) || 0;
    let recurringDaysRaw = daysVal;
    if (pipelineInvoices && pipelineInvoices.inv1.days) {
      recurringDaysRaw = pipelineInvoices.inv1.days;
    }
    if (recurringAmt === 0 && pipelineInvoices && (parseFloat(pipelineInvoices.inv1.amt) || 0) > 0) {
      recurringAmt = parseFloat(pipelineInvoices.inv1.amt);
    }

    const recurringDays = safeParseDays_(recurringDaysRaw, "Retainer Template");
    const retainerDurMode = safeGetKeyInfoRetainerDur_(keyInfoTab);
    const totalMonthsActual = computeInclusiveRetainerMonths_(startDate, endDate, retainerDurMode);
    const rowsToCreate = Math.min(totalMonthsActual, 18);

    if (totalMonthsActual >= 1) {
      for (let m = 0; m < rowsToCreate; m++) {
        const childRow = newRow + 1 + m;
        const maxDaysInMonth = new Date(startDate.getFullYear(), startDate.getMonth() + m + 1, 0).getDate();
        const invDate = new Date(
          startDate.getFullYear(),
          startDate.getMonth() + m,
          Math.min(targetDayVal, maxDaysInMonth)
        );
        setVal(childRow, "Client", details.client);
        setVal(childRow, "Job name", details.jobName);
        if (recurringAmt > 0) {
          setVal(childRow, "VAT?", "Yes");
          setVal(childRow, "Project invoice 1 / monthly retainer (excl VAT)", recurringAmt);
          setVal(childRow, "Inv 1 SEND date", invDate);
          setVal(childRow, "Inv 1 days to pay", recurringDays || daysVal);
        } else {
          setVal(childRow, "VAT?", "No");
        }
      }
      try {
        confirmedTab.shiftRowGroupDepth(newRow + 1, rowsToCreate, 1);
        confirmedTab.collapseRowGroup(newRow + 1, 1);
      } catch { }
      const logClient = formatLogField_(details.client);
      const logJobName = formatLogField_(details.jobName);
      const logCode = formatLogField_(details.projCode);
      const codeSuffix = logCode ? ` [${logCode}]` : "";
      return `Converted Pipeline Job to Confirmed Retainer: ${logClient} | ${logJobName}${codeSuffix}`;
    }
  }

  // Project Child Row Copy
  const isProject = !isRetainer;
  if (isProject && pipelineChildRows && pipelineChildRows.length > 0) {
    if (pipelineInvoices) {
      [1, 2, 3].forEach((slot) => {
        const k = `inv${slot}`;
        const refVal = String(pipelineInvoices[k].ref || "").trim();
        const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
        if (!isAutoPlaceholder && (parseFloat(pipelineInvoices[k].amt) || 0) > 0) {
          setVal(
            newRow,
            slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
            pipelineInvoices[k].amt
          );
          setVal(newRow, `Inv ${slot} SEND date`, pipelineInvoices[k].date);
          setVal(newRow, `Inv ${slot} status`, pipelineInvoices[k].status);
          setVal(newRow, `Inv ${slot} ref`, pipelineInvoices[k].ref);

          const invDays = safeParseDays_(pipelineInvoices[k].days, `Parent Inv ${slot}`);
          setVal(newRow, `Inv ${slot} days to pay`, invDays || daysVal);
        }
      });
    }

    for (let c = 0; c < pipelineChildRows.length; c++) {
      const childRow = newRow + 1 + c;
      const child = pipelineChildRows[c];
      setVal(childRow, "Client", details.client);
      setVal(childRow, "Job name", details.jobName);
      if (child.revUnevenSplit) setVal(childRow, "RevUnevenSplit", child.revUnevenSplit);

      if (child.invoices) {
        [1, 2, 3].forEach((slot) => {
          const ck = `inv${slot}`;
          const cRefVal = String(child.invoices[ck].ref || "").trim();
          const cIsAutoPlaceholder = isPlaceholderInvoice_(cRefVal);
          if (!cIsAutoPlaceholder && (parseFloat(child.invoices[ck].amt) || 0) > 0) {
            setVal(childRow, "VAT?", "Yes");
            setVal(
              childRow,
              slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
              child.invoices[ck].amt
            );
            setVal(childRow, `Inv ${slot} SEND date`, child.invoices[ck].date);
            setVal(childRow, `Inv ${slot} status`, child.invoices[ck].status);
            setVal(childRow, `Inv ${slot} ref`, child.invoices[ck].ref);

            const cInvDays = safeParseDays_(child.invoices[ck].days, `Child ${c + 1} Inv ${slot}`);
            setVal(childRow, `Inv ${slot} days to pay`, cInvDays || daysVal);
          }
        });
      }

      if (child.expenses) {
        ["exp1", "exp2", "exp3"].forEach((k, idx) => {
          const ei = idx + 1;
          if ((parseFloat(child.expenses[k].amt) || 0) > 0 || child.expenses[k].desc) {
            setVal(childRow, `Direct inv ${ei} amt`, child.expenses[k].amt);
            setVal(childRow, `Direct inv ${ei} descr.`, child.expenses[k].desc);
            setVal(childRow, `Direct inv ${ei} rec date`, child.expenses[k].date);
            setVal(childRow, `Dir inv ${ei} app id`, child.expenses[k].id);
            setVal(childRow, `Dir inv ${ei} status`, child.expenses[k].status);
            setVal(childRow, `Dir inv ${ei} VAT?`, child.expenses[k].vat);

            const cExpDays = safeParseDays_(child.expenses[k].days, `Child ${c + 1} Exp ${ei}`);
            setVal(childRow, `Dir inv ${ei} days to pay`, cExpDays || daysVal);
          }
        });
      }
    }
    if (pipelineChildRows.length > 0) {
      try {
        confirmedTab.shiftRowGroupDepth(newRow + 1, pipelineChildRows.length, 1);
        confirmedTab.collapseRowGroup(newRow + 1, 1);
      } catch { }
    }
    const logClient = formatLogField_(details.client);
    const logJobName = formatLogField_(details.jobName);
    const logCode = formatLogField_(details.projCode);
    const codeSuffix = logCode ? ` [${logCode}]` : "";
    return `Copied Pipeline Project (with ${pipelineChildRows.length} child rows) to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
  }

  // Manual Invoice Copy (Fallback)
  if (!isRetainer && pipelineInvoices) {
    [1, 2, 3].forEach((slot) => {
      const k = `inv${slot}`;
      const refVal = String(pipelineInvoices[k].ref || "").trim();
      const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
      if (!isAutoPlaceholder && (parseFloat(pipelineInvoices[k].amt) || 0) > 0) {
        setVal(
          newRow,
          slot === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${slot} (excl VAT)`,
          pipelineInvoices[k].amt
        );
        setVal(newRow, `Inv ${slot} SEND date`, pipelineInvoices[k].date);
        setVal(newRow, `Inv ${slot} status`, pipelineInvoices[k].status);
        setVal(newRow, `Inv ${slot} ref`, pipelineInvoices[k].ref);

        const fInvDays = safeParseDays_(pipelineInvoices[k].days, `Fallback Inv ${slot}`);
        setVal(newRow, `Inv ${slot} days to pay`, fInvDays || daysVal);
      }
    });
  }

  const logClient = formatLogField_(details.client);
  const logJobName = formatLogField_(details.jobName);
  const logCode = formatLogField_(details.projCode);
  const codeSuffix = logCode ? ` [${logCode}]` : "";
  return `Copied Pipeline Project to Confirmed: ${logClient} | ${logJobName}${codeSuffix}`;
}

// ============================================================================
// 4. UPDATE CHECKED ROWS — LEFT & RIGHT (`4_CRM_Tasks.gs:684-1759`)
// ============================================================================

export function evaluateUpdateCheckedRows_({
  crmCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  pipelineTab,
  expectedStageName = null,
  nowDate = new Date(),
  allowMassDelete = false,
  pausedConfirmedCodes = null,
} = {}) {
  const invoiceGenMode = alertTab ? getTabCellValue_(alertTab, "B50") : "None";
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  const pipelineMode = keyInfoTab ? getTabCellValue_(keyInfoTab, "Q9") : "";
  const copyToConfFlag = alertTab ? getTabCellValue_(alertTab, "B82") : "No";

  const COLUMN_CONFIG = {
    checkboxCol: { section: "Dashboard compare", header: "Update?" },
    dataStartCol: { section: "Actions required", header: "Client" },
    idCol: { section: "Actions required", header: "Project code" },
    copiedStatusColSrc: { section: "Actions required", header: "Copied to confirmed tab?" },
    jobCol: { section: "Actions required", header: ["Job name", "Job"] },
    revenueCol: { section: "Actions required", header: "Revenue" },
    startDateCol: { section: "Actions required", header: "Start date" },
    endDateCol: { section: "Actions required", header: "End date" },
    jobTypeCol: { section: "Actions required", header: ["Project / retainer", "Type"] },
    dateConfCol: { section: "Actions required", header: "Date conf" },
    leadSrcCol: { section: "Actions required", header: "Lead src" },
    directCostsCol: { section: "Actions required", header: "Direct costs" },
    prodLineCol: { section: "Actions required", header: "Prod. line" },
  };

  const sourceSpreadsheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  const sourceIdCol = 3;
  const sourceDataStartCol = 1;
  const discrepancyDataNumCols = 40;
  const result = { count: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], logs: [], needsInvoiceGapAudit: false };

  if (!sourceSpreadsheetId || !crmCompTab) return result;

  const sectionHeaders = crmCompTab.getValues(4, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const columnHeaders = crmCompTab.getValues(5, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const foundColumns = findColumnIndexes_(sectionHeaders, columnHeaders, COLUMN_CONFIG);

  const {
    checkboxCol,
    dataStartCol,
    idCol,
    copiedStatusColSrc,
    revenueCol,
    startDateCol,
    endDateCol,
    jobCol,
    jobTypeCol,
  } = foundColumns;
  const sourceSheetName = String(getTabCellValue_(crmCompTab, "B2") || "").trim();
  const modeCleanGuard = String(pipelineMode || "").trim().toLowerCase();

  if (expectedStageName && sourceSheetName !== expectedStageName) {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }
  if (sourceSheetName === "Confirmed" && modeCleanGuard !== "pipeandconf" && modeCleanGuard !== "confirmed") {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }

  const dashRange = sourceSheetName === "Pipeline" ? "A59:B66" : "D59:E66";
  const dashSettings = getDiscrepancySettings_(alertTab, dashRange);
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const sourceTab = sourceSheetName === "Confirmed" ? confirmedTab : sourceSheetName === "Pipeline" ? pipelineTab : null;
  if (!sourceTab) {
    result.logs.push(`Error: CRM Workflow - Sheet '${sourceSheetName}' not found in Client Spreadsheet.`);
    result.hasError = true;
    result.error = `Sheet '${sourceSheetName}' not found in Client Spreadsheet.`;
    return result;
  }

  let copiedStatusColDest = -1;
  const sourceHeaders = sourceTab.getValues(1, 1, 1, sourceTab.getLastColumn())[0] || [];
  const isJobCosting = isJobCostingSheet_(sourceHeaders, keyInfoTab);
  const settingsToHeadersMap = getSettingsToHeadersMap_(isJobCosting);

  const excludedDataHeaders = [];
  const itemsToStrip = [...(dashSettings.exclude || []), ...(dashSettings.ignore || [])];
  itemsToStrip.forEach((setting) => {
    const cleanSetting = String(setting).trim();
    if (settingsToHeadersMap[cleanSetting]) {
      settingsToHeadersMap[cleanSetting].forEach((h) => {
        excludedDataHeaders.push(normalizeHdr(h));
      });
    }
  });

  if (sourceSheetName === "Pipeline") {
    const destIdx = sourceHeaders.findIndex(
      (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "copiedtoconfirmedtab"
    );
    copiedStatusColDest = destIdx !== -1 ? destIdx + 1 : -1;
  }

  let actualSourceIdCol =
    sourceHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
  if (actualSourceIdCol === 0) actualSourceIdCol = 3;

  const discrepancyData = crmCompTab.getValues(6, 1, 1001, crmCompTab.getLastColumn());
  const crmColPresence =
    sourceSheetName === "Pipeline"
      ? getCrmSourceColumnPresence_(discrepancyData, columnHeaders)
      : { hasAnyRevenue: false, hasAnyLikelihood: false };
  const sourceIds = sourceTab
    .getValues(2, actualSourceIdCol, Math.max(1, sourceTab.getMaxRows() - 1), 1)
    .flat()
    .map((id) => String(id || "").trim().toUpperCase());

  let trueLastRow = 0;
  const isConfSource = sourceSheetName === "Confirmed";
  const rowsToRead = Math.min(Math.max(1, sourceTab.getLastRow() + 1), sourceTab.getMaxRows());
  const allSourceData = sourceTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allSourceData.length - 1; i >= 0; i--) {
    const row = allSourceData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (isConfSource && isNonZeroRecharged_(row[17]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, isConfSource ? 62 : 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  let nextAvailableRow = Math.max(3, trueLastRow + 1);

  const blankCodeCandidates =
    sourceSheetName === "Pipeline"
      ? buildBlankCodePipelineCandidates_(sourceHeaders, allSourceData, actualSourceIdCol)
      : [];
  const likelColSrc =
    sectionHeaders.length > 0
      ? findColumnIndexes_(sectionHeaders, columnHeaders, {
        likelCol: { section: "Actions required", header: ["% likel.", "Likelihood"] },
      }).likelCol
      : -1;
  const pendingCrmDeals = [];
  if (sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] !== true) continue;
      const pCode = String(discrepancyData[k][idCol - 1] || "").trim().toUpperCase();
      if (!pCode || sourceIds.indexOf(pCode) !== -1) continue;
      pendingCrmDeals.push({
        code: pCode,
        client: dataStartCol > 0 ? discrepancyData[k][dataStartCol - 1] : "",
        job: jobCol > 0 ? discrepancyData[k][jobCol - 1] : "",
        revenue: revenueCol > 0 ? discrepancyData[k][revenueCol - 1] : "",
        startDate: startDateCol > 0 ? discrepancyData[k][startDateCol - 1] : "",
        endDate: endDateCol > 0 ? discrepancyData[k][endDateCol - 1] : "",
        likelihood: likelColSrc > 0 ? discrepancyData[k][likelColSrc - 1] : "",
      });
    }
  }

  if (sourceSheetName === "Confirmed") {
    let checkedDeleteCount = 0;
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] === true && String(discrepancyData[k][copiedStatusColSrc - 1]) === "DELETE") {
        checkedDeleteCount++;
      }
    }
    const activeSourceCount = sourceIds.filter(Boolean).length;
    if (
      !allowMassDelete &&
      (checkedDeleteCount >= 10 || (checkedDeleteCount >= 5 && checkedDeleteCount / Math.max(1, activeSourceCount) >= 0.5))
    ) {
      return {
        ...result,
        hasError: true,
        massDeleteBlocked: true,
        error: `CRM mass-DELETE circuit breaker tripped: ${checkedDeleteCount} DELETE rows out of ${activeSourceCount} active Confirmed jobs.`,
      };
    }
  }

  for (let i = 0; i < discrepancyData.length; i++) {
    const isChecked = discrepancyData[i][checkboxCol - 1];
    if (isChecked === true) {
      const rawUniqueId = discrepancyData[i][idCol - 1];
      if (!rawUniqueId || String(rawUniqueId).trim() === "") {
        crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
        continue;
      }
      const uniqueIdToFind = String(rawUniqueId).trim().toUpperCase();
      const clientName = dataStartCol > 0 ? discrepancyData[i][dataStartCol - 1] : "Unknown";
      const jobName = jobCol > 0 ? discrepancyData[i][jobCol - 1] : "Unknown";
      const dataToCopy = discrepancyData[i].slice(dataStartCol - 1, dataStartCol - 1 + discrepancyDataNumCols);
      const sourceValue = String(discrepancyData[i][copiedStatusColSrc - 1]);
      let isDeletion = false;
      let wasUpdated = false;
      let datesChanged = false;

      if (sourceSheetName === "Confirmed" && sourceValue === "DELETE") {
        const searchId = String(uniqueIdToFind || "").trim().toUpperCase();
        const targetRowIndex = sourceIds.indexOf(searchId);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          clearJobRowPreservingFormulas_(sourceTab, targetRow, true, sourceHeaders, keyInfoTab);
          result.deletedJobs.push(uniqueIdToFind);
          result.logs.push(`Deleted Confirmed Job: Row ${targetRow}, ${clientName} (ID: ${uniqueIdToFind})`);
          isDeletion = true;
          wasUpdated = true;
        }
      }

      if (!isDeletion) {
        const searchId = String(uniqueIdToFind || "").trim().toUpperCase();
        let targetRowIndex = sourceIds.indexOf(searchId);
        let autoLinkedNote = "";
        if (targetRowIndex === -1 && sourceSheetName === "Pipeline" && blankCodeCandidates.length > 0) {
          const matchedCand = findClearBlankCodePipelineMatch_(
            blankCodeCandidates,
            {
              code: searchId,
              client: clientName,
              job: jobName,
              revenue: revenueCol > 0 ? discrepancyData[i][revenueCol - 1] : "",
              startDate: startDateCol > 0 ? discrepancyData[i][startDateCol - 1] : "",
              endDate: endDateCol > 0 ? discrepancyData[i][endDateCol - 1] : "",
              likelihood: likelColSrc > 0 ? discrepancyData[i][likelColSrc - 1] : "",
            },
            pendingCrmDeals
          );
          if (matchedCand) {
            matchedCand.claimed = true;
            const safeAutoCode = sanitizeSheetCell_(uniqueIdToFind);
            sourceTab.textCols.add(actualSourceIdCol - 1);
            sourceTab.setCell(matchedCand.rowNum, actualSourceIdCol, safeAutoCode, { isRef: true });
            sourceIds[matchedCand.rowNum - 2] = searchId;
            targetRowIndex = matchedCand.rowNum - 2;
            autoLinkedNote = `Auto-linked blank-code Row ${matchedCand.rowNum} -> ${uniqueIdToFind}`;
            wasUpdated = true;
          }
        }

        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          const existingValues = sourceTab.getValues(targetRow, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
          const rowChanges = autoLinkedNote ? [autoLinkedNote] : [];

          const jobIndexOffset = jobCol > 0 ? jobCol - dataStartCol : -1;
          const revIndexOffset = revenueCol > 0 ? revenueCol - dataStartCol : -1;
          const startIndexOffset = startDateCol > 0 ? startDateCol - dataStartCol : -1;
          const endDateIndexOffset = endDateCol > 0 ? endDateCol - dataStartCol : -1;

          const oldClient = String(existingValues[0] || "").trim().toLowerCase();
          const oldJob = jobIndexOffset >= 0 ? String(existingValues[jobIndexOffset] || "").trim().toLowerCase() : "";
          const newClient = String(dataToCopy[0] || "").trim();
          const newJob = jobIndexOffset >= 0 ? String(dataToCopy[jobIndexOffset] || "").trim() : "";

          const clientChanged =
            valuesAreDifferent_(existingValues[0], dataToCopy[0]) &&
            newClient.toUpperCase() !== "IGNORE" &&
            newClient.toUpperCase() !== "<IGNORE>";
          const jobChanged =
            jobIndexOffset >= 0 &&
            valuesAreDifferent_(existingValues[jobIndexOffset], dataToCopy[jobIndexOffset]) &&
            newJob.toUpperCase() !== "IGNORE" &&
            newJob.toUpperCase() !== "<IGNORE>";
          const protectConfirmedClient =
            sourceSheetName === "Confirmed" && clientChanged
              ? hasRealLinkedInvoiceOnConfirmedBlock_(sourceTab, targetRow, oldClient, oldJob)
              : false;
          const effectiveClientChanged = clientChanged && !protectConfirmedClient;

          const newStart = startIndexOffset >= 0 ? String(dataToCopy[startIndexOffset]).toUpperCase() : "IGNORE";
          const newEnd = endDateIndexOffset >= 0 ? String(dataToCopy[endDateIndexOffset]).toUpperCase() : "IGNORE";
          const jcStartStr = String(dataToCopy[5] ?? "").toUpperCase();
          const jcEndStr = String(dataToCopy[6] ?? "").toUpperCase();
          const startDateChanged =
            (startIndexOffset >= 0 &&
              valuesAreDifferent_(existingValues[startIndexOffset], dataToCopy[startIndexOffset]) &&
              newStart !== "IGNORE" &&
              newStart !== "<IGNORE>") ||
            (isJobCostingSheet_(sourceHeaders, keyInfoTab) &&
              valuesAreDifferent_(existingValues[5], dataToCopy[5]) &&
              jcStartStr !== "IGNORE" &&
              jcStartStr !== "<IGNORE>" &&
              jcStartStr !== "");
          const endDateChanged =
            (endDateIndexOffset >= 0 &&
              valuesAreDifferent_(existingValues[endDateIndexOffset], dataToCopy[endDateIndexOffset]) &&
              newEnd !== "IGNORE" &&
              newEnd !== "<IGNORE>") ||
            (isJobCostingSheet_(sourceHeaders, keyInfoTab) &&
              valuesAreDifferent_(existingValues[6], dataToCopy[6]) &&
              jcEndStr !== "IGNORE" &&
              jcEndStr !== "<IGNORE>" &&
              jcEndStr !== "");
          datesChanged = startDateChanged || endDateChanged;

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeader = normalizeHdr(columnHeaders[headerIndex]);
            const destHeader = normalizeHdr(sourceHeaders[j]);
            const shouldExclude = excludedDataHeaders.includes(crmHeader) || excludedDataHeaders.includes(destHeader);
            if (shouldExclude) continue;
            if (protectConfirmedClient && (destHeader === "client" || j === 0)) continue;

            const cNameStr = String(dataToCopy[0] === null || dataToCopy[0] === undefined ? "" : dataToCopy[0]).trim();
            const jNameStr =
              jobIndexOffset >= 0 && dataToCopy[jobIndexOffset] !== null && dataToCopy[jobIndexOffset] !== undefined
                ? String(dataToCopy[jobIndexOffset]).trim()
                : "";
            const hasMatchedCrmIdentity = Boolean(
              uniqueIdToFind &&
              ((cNameStr && cNameStr.toUpperCase() !== "IGNORE" && cNameStr.toUpperCase() !== "<IGNORE>") ||
                (jNameStr && jNameStr.toUpperCase() !== "IGNORE" && jNameStr.toUpperCase() !== "<IGNORE>"))
            );
            const blankZeroRes = resolvePipelineBlankZeroCell_({
              sourceSheetName,
              rawIncoming: dataToCopy[j],
              crmHeader,
              destHeader,
              isJobCosting,
              hasMatchedCrmIdentity,
              crmColPresence,
              existingVal: existingValues[j],
              uniqueIdToFind,
            });
            const effectiveVal = blankZeroRes.effectiveVal;
            const effectiveIncomingStr = blankZeroRes.effectiveIncomingStr;

            if (
              valuesAreDifferent_(existingValues[j], effectiveVal) &&
              effectiveIncomingStr !== "IGNORE" &&
              effectiveIncomingStr !== "<IGNORE>" &&
              effectiveIncomingStr !== ""
            ) {
              const colToUpdate = sourceDataStartCol + j;
              if (isJobCosting && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(colToUpdate)) continue;
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(colToUpdate) || colToUpdate === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof effectiveVal === "number" ? String(effectiveVal) : effectiveVal;
              sourceTab.setCell(targetRow, colToUpdate, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
              if (CRM_INVOICE_GAP_IMPACT_COLS_1BASED_.has(colToUpdate)) {
                result.needsInvoiceGapAudit = true;
              }
              if (isJobCosting) {
                restoreJobCostingDerivedFormulasForEditedCol_(
                  sourceTab,
                  targetRow,
                  colToUpdate,
                  sourceSheetName === "Confirmed"
                );
              }
              wasUpdated = true;

              const oldVal =
                existingValues[j] instanceof Date
                  ? formatGasDate(existingValues[j], DEFAULT_TZ, "dd/MM/yy")
                  : existingValues[j];
              const newVal = formatDateDdMmYyOrPass_(effectiveVal, existingValues[j], DEFAULT_TZ);

              const headerName = destHeader;
              let logString = blankZeroRes.canCoerceBlankToZero
                ? `${headerName}: '${oldVal}' -> '0' (CRM blank)`
                : `${headerName}: '${oldVal}' -> '${newVal}'`;
              if (!blankZeroRes.canCoerceBlankToZero && String(oldVal).trim() !== "" && String(newVal).trim() === "") {
                logString = `⚠️ WARNING: CRM wiped data blank! ${logString}`;
              }
              rowChanges.push(logString);
            }
          }

          if (effectiveClientChanged || jobChanged) {
            let cascadeCount = 0;
            let r = targetRow + 1;
            const lastRow = sourceTab.getLastRow();
            while (r <= lastRow) {
              const childVals = sourceTab.getValues(r, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
              const childClient = String(childVals[0] || "").trim().toLowerCase();
              const childJob = jobIndexOffset >= 0 ? String(childVals[jobIndexOffset] || "").trim().toLowerCase() : "";
              if (childClient !== oldClient || childJob !== oldJob) break;

              const childRevRaw = revIndexOffset >= 0 ? childVals[revIndexOffset] : "";
              const childRev = parseFloat(String(childRevRaw).replace(/[^0-9.-]/g, "")) || 0;
              const childStart = startIndexOffset >= 0 ? childVals[startIndexOffset] : "";
              if (childRev > 0 || (childStart && String(childStart).trim() !== "")) break;

              if (effectiveClientChanged) sourceTab.setCell(r, sourceDataStartCol, sanitizeSheetCell_(newClient), { isRef: true });
              if (jobChanged && jobIndexOffset >= 0) {
                sourceTab.setCell(r, sourceDataStartCol + jobIndexOffset, sanitizeSheetCell_(newJob), { isRef: true });
              }
              cascadeCount++;
              r++;
            }
            if (cascadeCount > 0) rowChanges.push(`Cascaded name updates to ${cascadeCount} child row(s)`);
          }

          if (sourceSheetName === "Pipeline" && copiedStatusColDest > 0 && copiedStatusColSrc > 0) {
            const destValue = String(sourceTab.getValue(targetRow, copiedStatusColDest));
            if (valuesAreDifferent_(sourceValue, destValue)) {
              if (destValue === "Yes" && sourceValue === "No" && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
                // Keep 'Yes' in Pipeline when job is active on Confirmed tab
              } else {
                sourceTab.setCell(targetRow, copiedStatusColDest, sourceValue);
                wasUpdated = true;
                const changeReason = destValue === "Yes" && sourceValue === "No" ? " (Reverted by Source)" : "";
                rowChanges.push(`Copied Status: '${destValue}' -> '${sourceValue}'${changeReason}`);
                if (sourceValue === "Yes") result.jobsToCheck.push(uniqueIdToFind);
                if (destValue === "Yes" && sourceValue === "No") result.revertedJobs.push(uniqueIdToFind);
              }
            }
          }
          if (wasUpdated) {
            result.logs.push(
              `Updated ${sourceSheetName}: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
            );
          }
        } else {
          if (
            sourceSheetName === "Confirmed" &&
            pausedConfirmedCodes instanceof Set &&
            pausedConfirmedCodes.has(uniqueIdToFind)
          ) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused creating Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
            crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
            continue;
          }
          if (nextAvailableRow > sourceTab.getMaxRows()) sourceTab.insertRowsAfter(sourceTab.getMaxRows(), 5);
          ensureJobCostingRowFormulas_(sourceTab, nextAvailableRow, sourceSheetName === "Confirmed", sourceHeaders, keyInfoTab, false);

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            const destColAbs = sourceDataStartCol + j;
            if (str !== "IGNORE" && str !== "<IGNORE>" && str !== "") {
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(destColAbs) || destColAbs === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof val === "number" ? String(val) : val;
              sourceTab.setCell(nextAvailableRow, destColAbs, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
            }
          }

          wasUpdated = true;
          result.needsInvoiceGapAudit = true;
          try {
            sourceTab.unhideRow(nextAvailableRow, 1);
          } catch { }

          if (sourceSheetName === "Confirmed") {
            const destDateConfCol = sourceHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === "date conf");
            if (destDateConfCol !== -1) {
              sourceTab.setCell(nextAvailableRow, destDateConfCol + 1, new Date(nowDate));
            }
          }

          result.logs.push(
            `Created New ${sourceSheetName} Job: Row ${nextAvailableRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
          );
          sourceIds.push(uniqueIdToFind);
          nextAvailableRow++;
        }

        // Copy to Confirmed logic
        const isPipeline = sourceSheetName === "Pipeline";
        const modeClean = String(pipelineMode).trim().toLowerCase();
        const isPipelineMode = modeClean === "pipeline" || modeClean === "pipeandconf";
        const isCopyEnabled = String(copyToConfFlag).trim().toLowerCase() === "yes";
        const isReadyToCopy = String(sourceValue).trim().toLowerCase() === "yes";
        let alreadyMarkedCopiedAndInConfirmed = false;
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && targetRowIndex !== -1 && copiedStatusColDest > 0) {
          const existingCopiedVal = String(
            sourceTab.getValues(targetRowIndex + 2, copiedStatusColDest, 1, 1)?.[0]?.[0] || ""
          ).trim().toLowerCase();
          if (existingCopiedVal === "yes" && confirmedTab && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
            alreadyMarkedCopiedAndInConfirmed = true;
          }
        }
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && !alreadyMarkedCopiedAndInConfirmed) {
          if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(uniqueIdToFind)) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused copying Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
          } else {
          const dynamicData = {};
          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeaderRaw = String(columnHeaders[headerIndex] || "").trim();
            if (!crmHeaderRaw) continue;
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            if (str !== "IGNORE" && str !== "<IGNORE>") {
              dynamicData[crmHeaderRaw] = val;
            }
          }

          const sanitizeIgnore = (val) => {
            const str = String(val).trim().toUpperCase();
            return str === "IGNORE" || str === "<IGNORE>" ? "_SKIP_THIS_CELL_" : val;
          };

          const jobDetails = {
            client: sanitizeIgnore(clientName),
            jobName: sanitizeIgnore(jobName),
            projCode: uniqueIdToFind,
            revenue: revenueCol > 0 ? sanitizeIgnore(discrepancyData[i][revenueCol - 1]) : "",
            startDate: startDateCol > 0 ? sanitizeIgnore(discrepancyData[i][startDateCol - 1]) : "",
            endDate: endDateCol > 0 ? sanitizeIgnore(discrepancyData[i][endDateCol - 1]) : "",
            jobType: jobTypeCol > 0 ? sanitizeIgnore(String(discrepancyData[i][jobTypeCol - 1])) : "Project",
            dateConf: new Date(nowDate),
            dynamicPayload: dynamicData,
          };
          let pipelineInvoiceData = null;
          let pipelineExpenseData = null;

          if (targetRowIndex !== -1) {
            const pipeRow = targetRowIndex + 2;
            const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const map = Object.create(null);
            sourceHeaders.forEach((h, idx) => {
              map[normalize(h)] = idx;
            });
            const rowValues = sourceTab.getValues(pipeRow, 1, 1, sourceTab.getLastColumn())[0] || [];
            const getVal = (key) => (map[key] !== undefined ? rowValues[map[key]] : "");

            jobDetails.revUnevenSplit = getVal("revunevensplit");
            pipelineInvoiceData = {
              inv1: { amt: getVal("projectinvoice1monthlyretainerexclvat"), date: getVal("inv1senddate"), status: getVal("inv1status"), ref: getVal("inv1ref"), days: getVal("inv1daystopay") },
              inv2: { amt: getVal("projectinvoice2exclvat"), date: getVal("inv2senddate"), status: getVal("inv2status"), ref: getVal("inv2ref"), days: getVal("inv2daystopay") },
              inv3: { amt: getVal("projectinvoice3exclvat"), date: getVal("inv3senddate"), status: getVal("inv3status"), ref: getVal("inv3ref"), days: getVal("inv3daystopay") },
            };
            pipelineExpenseData = {
              exp1: { amt: getVal("directinv1amt"), date: getVal("directinv1recdate"), desc: getVal("directinv1descr"), id: getVal("dirinv1appid") || getVal("directinv1appid"), status: getVal("dirinv1status"), days: getVal("dirinv1daystopay"), vat: getVal("dirinv1vat") },
              exp2: { amt: getVal("directinv2amt"), date: getVal("directinv2recdate"), desc: getVal("directinv2descr"), id: getVal("dirinv2appid") || getVal("directinv2appid"), status: getVal("dirinv2status"), days: getVal("dirinv2daystopay"), vat: getVal("dirinv2vat") },
              exp3: { amt: getVal("directinv3amt"), date: getVal("directinv3recdate"), desc: getVal("directinv3descr"), id: getVal("dirinv3appid") || getVal("directinv3appid"), status: getVal("dirinv3status"), days: getVal("dirinv3daystopay"), vat: getVal("dirinv3vat") },
            };
            void datesChanged;
          }

          let pipelineChildRows = null;
          if (targetRowIndex !== -1) {
            pipelineChildRows = getProjectChildRows_(sourceTab, sourceHeaders, targetRowIndex + 2, clientName, jobName);
          }
          const copyLog = copyPipelineJobToConfirmed_({
            confirmedTab,
            keyInfoTab,
            details: jobDetails,
            pipelineInvoices: pipelineInvoiceData,
            pipelineExpenses: pipelineExpenseData,
            genMode: invoiceGenMode,
            retainerDay,
            defaultDays,
            pipelineChildRows,
            nowDate,
          });

          if (!copyLog.includes("Error") && !copyLog.includes("Skipped")) {
            if (!pipelineInvoiceData) {
              result.needsGapAudit = true;
            }
            if (copiedStatusColDest > 0) {
              const freshIdsRows = Math.min(sourceTab.getLastRow(), sourceTab.getMaxRows() - 1);
              const freshIds =
                freshIdsRows > 0
                  ? sourceTab
                    .getValues(2, sourceIdCol, freshIdsRows, 1)
                    .flat()
                    .map((id) => String(id || "").trim().toUpperCase())
                  : [];
              const actualRowIndex = freshIds.indexOf(String(uniqueIdToFind).trim().toUpperCase());
              if (actualRowIndex !== -1) {
                sourceTab.setCell(actualRowIndex + 2, copiedStatusColDest, "Yes");
                result.jobsToCheck.push(uniqueIdToFind);
              }
            }
            wasUpdated = true;
          }
          result.logs.push(copyLog);
          }
        }
      }

      if (wasUpdated) result.count++;
      crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
    }
  }

  return result;
}

export function evaluateUpdateCheckedRowsRight_({
  crmCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  pipelineTab,
  expectedStageName = null,
  nowDate = new Date(),
  allowMassDelete = false,
  pausedConfirmedCodes = null,
} = {}) {
  const invoiceGenMode = alertTab ? getTabCellValue_(alertTab, "B50") : "None";
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  const pipelineMode = keyInfoTab ? getTabCellValue_(keyInfoTab, "Q9") : "";
  const copyToConfFlag = alertTab ? getTabCellValue_(alertTab, "B82") : "No";

  const COLUMN_CONFIG = {
    checkboxCol: { section: "CRM compare", header: "Push?" },
    dataStartCol: { section: "Actions required 2", header: "Client" },
    idCol: { section: "Actions required 2", header: "Project code" },
    copiedStatusColSrc: { section: "Actions required 2", header: "Copied to confirmed tab?" },
    jobCol: { section: "Actions required 2", header: ["Job name", "Job"] },
    revenueCol: { section: "Actions required 2", header: "Revenue" },
    startDateCol: { section: "Actions required 2", header: "Start date" },
    endDateCol: { section: "Actions required 2", header: "End date" },
    jobTypeCol: { section: "Actions required 2", header: ["Project / retainer", "Type"] },
    dateConfCol: { section: "Actions required 2", header: "Date conf" },
    leadSrcCol: { section: "Actions required 2", header: "Lead src" },
    directCostsCol: { section: "Actions required 2", header: "Direct costs" },
    prodLineCol: { section: "Actions required 2", header: "Prod. line" },
  };

  const sourceSpreadsheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  const sourceIdCol = 3;
  const sourceDataStartCol = 1;
  const discrepancyDataNumCols = 40;
  const result = { count: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], logs: [], needsInvoiceGapAudit: false };

  if (!sourceSpreadsheetId || !crmCompTab) return result;

  const sectionHeaders = crmCompTab.getValues(4, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const columnHeaders = crmCompTab.getValues(5, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const foundColumns = findColumnIndexes_(sectionHeaders, columnHeaders, COLUMN_CONFIG);

  // Verbatim divergence: Right returns early on missing required columns (`4_CRM_Tasks.gs:1295-1298`)
  if (foundColumns.errorList.length > 0) {
    return result;
  }

  const {
    checkboxCol,
    dataStartCol,
    idCol,
    copiedStatusColSrc,
    revenueCol,
    startDateCol,
    endDateCol,
    jobCol,
    jobTypeCol,
  } = foundColumns;
  const sourceSheetName = String(getTabCellValue_(crmCompTab, "B2") || "").trim();
  const modeCleanGuard = String(pipelineMode || "").trim().toLowerCase();

  if (expectedStageName && sourceSheetName !== expectedStageName) {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }
  if (sourceSheetName === "Confirmed" && modeCleanGuard !== "pipeandconf" && modeCleanGuard !== "confirmed") {
    if (checkboxCol > 0) {
      const blanks = Array.from({ length: 1001 }, () => [false]);
      crmCompTab.setRangeValues(6, checkboxCol, blanks, { recordRemote: false });
    }
    return result;
  }

  const appRange = sourceSheetName === "Pipeline" ? "A72:B79" : "D72:E79";
  const appSettings = getDiscrepancySettings_(alertTab, appRange);
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  const sourceTab = sourceSheetName === "Confirmed" ? confirmedTab : sourceSheetName === "Pipeline" ? pipelineTab : null;
  if (!sourceTab) {
    result.logs.push(`Error: CRM Workflow - Sheet '${sourceSheetName}' not found in Client Spreadsheet.`);
    result.hasError = true;
    result.error = `Sheet '${sourceSheetName}' not found in Client Spreadsheet.`;
    return result;
  }

  const discrepancyData = crmCompTab.getValues(6, 1, 1001, crmCompTab.getLastColumn());
  const crmColPresence =
    sourceSheetName === "Pipeline"
      ? getCrmSourceColumnPresence_(discrepancyData, columnHeaders)
      : { hasAnyRevenue: false, hasAnyLikelihood: false };

  let copiedStatusColDest = -1;
  const sourceHeaders = sourceTab.getValues(1, 1, 1, sourceTab.getLastColumn())[0] || [];
  const isJobCosting = isJobCostingSheet_(sourceHeaders, keyInfoTab);
  const settingsToHeadersMap = getSettingsToHeadersMap_(isJobCosting);

  const excludedDataHeaders = [];
  const itemsToStrip = [...(appSettings.exclude || []), ...(appSettings.ignore || [])];
  itemsToStrip.forEach((setting) => {
    const cleanSetting = String(setting).trim();
    if (settingsToHeadersMap[cleanSetting]) {
      settingsToHeadersMap[cleanSetting].forEach((h) => {
        excludedDataHeaders.push(normalizeHdr(h));
      });
    }
  });
  if (sourceSheetName === "Pipeline") {
    const destIdx = sourceHeaders.findIndex(
      (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "copiedtoconfirmedtab"
    );
    copiedStatusColDest = destIdx !== -1 ? destIdx + 1 : -1;
  }

  let actualSourceIdCol =
    sourceHeaders.findIndex((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "") === "projectcode") + 1;
  if (actualSourceIdCol === 0) actualSourceIdCol = 3;

  const sourceIds = sourceTab
    .getValues(2, actualSourceIdCol, Math.max(1, sourceTab.getMaxRows() - 1), 1)
    .flat()
    .map((id) => String(id || "").trim().toUpperCase());

  let trueLastRow = 0;
  const isConfSource = sourceSheetName === "Confirmed";
  const rowsToRead = Math.min(Math.max(1, sourceTab.getLastRow() + 1), sourceTab.getMaxRows());
  const allSourceData = sourceTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allSourceData.length - 1; i >= 0; i--) {
    const row = allSourceData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (isConfSource && isNonZeroRecharged_(row[17]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, isConfSource ? 62 : 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  // Verbatim divergence: Right uses `trueLastRow + 1` (not Math.max(3, ...)) (`4_CRM_Tasks.gs:1397`)
  let nextAvailableRow = trueLastRow + 1;

  if (sourceSheetName === "Confirmed") {
    let checkedDeleteCount = 0;
    for (let k = 0; k < discrepancyData.length; k++) {
      if (discrepancyData[k][checkboxCol - 1] === true && String(discrepancyData[k][copiedStatusColSrc - 1]) === "DELETE") {
        checkedDeleteCount++;
      }
    }
    const activeSourceCount = sourceIds.filter(Boolean).length;
    if (
      !allowMassDelete &&
      (checkedDeleteCount >= 10 || (checkedDeleteCount >= 5 && checkedDeleteCount / Math.max(1, activeSourceCount) >= 0.5))
    ) {
      return {
        ...result,
        hasError: true,
        massDeleteBlocked: true,
        error: `CRM mass-DELETE circuit breaker tripped: ${checkedDeleteCount} DELETE rows out of ${activeSourceCount} active Confirmed jobs.`,
      };
    }
  }

  for (let i = 0; i < discrepancyData.length; i++) {
    const isChecked = discrepancyData[i][checkboxCol - 1];
    if (isChecked === true) {
      const rawUniqueId = discrepancyData[i][idCol - 1];
      if (!rawUniqueId || String(rawUniqueId).trim() === "") {
        crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
        continue;
      }
      const uniqueIdToFind = String(rawUniqueId).trim().toUpperCase();
      const clientName = dataStartCol > 0 ? discrepancyData[i][dataStartCol - 1] : "Unknown";
      const jobName = jobCol > 0 ? discrepancyData[i][jobCol - 1] : "Unknown";
      const dataToCopy = discrepancyData[i].slice(dataStartCol - 1, dataStartCol - 1 + discrepancyDataNumCols);
      const sourceValue = String(discrepancyData[i][copiedStatusColSrc - 1]);
      let isDeletion = false;
      let wasUpdated = false;
      let targetRowIndex = -1;

      if (sourceSheetName === "Confirmed" && sourceValue === "DELETE") {
        targetRowIndex = sourceIds.indexOf(uniqueIdToFind);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          clearJobRowPreservingFormulas_(sourceTab, targetRow, true, sourceHeaders, keyInfoTab);
          result.deletedJobs.push(uniqueIdToFind);
          result.logs.push(`[${sourceSheetName}] Deleted Job: Row ${targetRow}, ${clientName} | ${jobName} (ID: ${uniqueIdToFind})`);
          isDeletion = true;
          wasUpdated = true;
        }
      }

      if (!isDeletion) {
        targetRowIndex = sourceIds.indexOf(uniqueIdToFind);
        if (targetRowIndex !== -1) {
          const targetRow = targetRowIndex + 2;
          const existingValues = sourceTab.getValues(targetRow, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
          const rowChanges = [];

          const jobIndexOffset = jobCol > 0 ? jobCol - dataStartCol : -1;
          const revIndexOffset = revenueCol > 0 ? revenueCol - dataStartCol : -1;
          const startIndexOffset = startDateCol > 0 ? startDateCol - dataStartCol : -1;

          const oldClient = String(existingValues[0] || "").trim().toLowerCase();
          const oldJob = jobIndexOffset >= 0 ? String(existingValues[jobIndexOffset] || "").trim().toLowerCase() : "";
          const newClient = String(dataToCopy[0] || "").trim();
          const newJob = jobIndexOffset >= 0 ? String(dataToCopy[jobIndexOffset] || "").trim() : "";

          const clientChanged =
            valuesAreDifferent_(existingValues[0], dataToCopy[0]) &&
            newClient.toUpperCase() !== "IGNORE" &&
            newClient.toUpperCase() !== "<IGNORE>";
          const jobChanged =
            jobIndexOffset >= 0 &&
            valuesAreDifferent_(existingValues[jobIndexOffset], dataToCopy[jobIndexOffset]) &&
            newJob.toUpperCase() !== "IGNORE" &&
            newJob.toUpperCase() !== "<IGNORE>";
          const protectConfirmedClient =
            sourceSheetName === "Confirmed" && clientChanged
              ? hasRealLinkedInvoiceOnConfirmedBlock_(sourceTab, targetRow, oldClient, oldJob)
              : false;
          const effectiveClientChanged = clientChanged && !protectConfirmedClient;

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeader = normalizeHdr(columnHeaders[headerIndex]);
            const destHeader = normalizeHdr(sourceHeaders[j]);
            if (excludedDataHeaders.includes(crmHeader) || excludedDataHeaders.includes(destHeader)) continue;
            if (protectConfirmedClient && (destHeader === "client" || j === 0)) continue;

            const cNameStr = String(dataToCopy[0] === null || dataToCopy[0] === undefined ? "" : dataToCopy[0]).trim();
            const jNameStr =
              jobIndexOffset >= 0 && dataToCopy[jobIndexOffset] !== null && dataToCopy[jobIndexOffset] !== undefined
                ? String(dataToCopy[jobIndexOffset]).trim()
                : "";
            const hasMatchedCrmIdentity = Boolean(
              uniqueIdToFind &&
              ((cNameStr && cNameStr.toUpperCase() !== "IGNORE" && cNameStr.toUpperCase() !== "<IGNORE>") ||
                (jNameStr && jNameStr.toUpperCase() !== "IGNORE" && jNameStr.toUpperCase() !== "<IGNORE>"))
            );
            const blankZeroRes = resolvePipelineBlankZeroCell_({
              sourceSheetName,
              rawIncoming: dataToCopy[j],
              crmHeader,
              destHeader,
              isJobCosting,
              hasMatchedCrmIdentity,
              crmColPresence,
              existingVal: existingValues[j],
              uniqueIdToFind,
            });
            const effectiveVal = blankZeroRes.effectiveVal;
            const effectiveIncomingStr = blankZeroRes.effectiveIncomingStr;

            if (
              valuesAreDifferent_(existingValues[j], effectiveVal) &&
              effectiveIncomingStr !== "IGNORE" &&
              effectiveIncomingStr !== "<IGNORE>" &&
              effectiveIncomingStr !== ""
            ) {
              const colToUpdate = sourceDataStartCol + j;
              if (isJobCosting && [11, 13, 14, 15, 21, 33, 34, 38, 39, 41].includes(colToUpdate)) continue;
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(colToUpdate) || colToUpdate === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof effectiveVal === "number" ? String(effectiveVal) : effectiveVal;
              sourceTab.setCell(targetRow, colToUpdate, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
              if (CRM_INVOICE_GAP_IMPACT_COLS_1BASED_.has(colToUpdate)) {
                result.needsInvoiceGapAudit = true;
              }
              if (isJobCosting) {
                restoreJobCostingDerivedFormulasForEditedCol_(
                  sourceTab,
                  targetRow,
                  colToUpdate,
                  sourceSheetName === "Confirmed"
                );
              }
              wasUpdated = true;

              const oldVal =
                existingValues[j] instanceof Date
                  ? formatGasDate(existingValues[j], DEFAULT_TZ, "dd/MM/yy")
                  : existingValues[j];
              const newVal = formatDateDdMmYyOrPass_(effectiveVal, existingValues[j], DEFAULT_TZ);

              const headerName = destHeader;
              let logString = blankZeroRes.canCoerceBlankToZero
                ? `${headerName}: '${oldVal}' -> '0' (CRM blank)`
                : `${headerName}: '${oldVal}' -> '${newVal}'`;
              if (!blankZeroRes.canCoerceBlankToZero && String(oldVal).trim() !== "" && String(newVal).trim() === "") {
                logString = `⚠️ WARNING: CRM wiped data blank! ${logString}`;
              }
              rowChanges.push(logString);
            }
          }

          if (effectiveClientChanged || jobChanged) {
            let cascadeCount = 0;
            let r = targetRow + 1;
            const lastRow = sourceTab.getLastRow();
            while (r <= lastRow) {
              const childVals = sourceTab.getValues(r, sourceDataStartCol, 1, discrepancyDataNumCols)[0] || [];
              const childClient = String(childVals[0] || "").trim().toLowerCase();
              const childJob = jobIndexOffset >= 0 ? String(childVals[jobIndexOffset] || "").trim().toLowerCase() : "";
              if (childClient !== oldClient || childJob !== oldJob) break;

              const childRevRaw = revIndexOffset >= 0 ? childVals[revIndexOffset] : "";
              const childRev = parseFloat(String(childRevRaw).replace(/[^0-9.-]/g, "")) || 0;
              const childStart = startIndexOffset >= 0 ? childVals[startIndexOffset] : "";
              if (childRev > 0 || (childStart && String(childStart).trim() !== "")) break;

              if (effectiveClientChanged) sourceTab.setCell(r, sourceDataStartCol, sanitizeSheetCell_(newClient), { isRef: true });
              if (jobChanged && jobIndexOffset >= 0) {
                sourceTab.setCell(r, sourceDataStartCol + jobIndexOffset, sanitizeSheetCell_(newJob), { isRef: true });
              }
              cascadeCount++;
              r++;
            }
            if (cascadeCount > 0) rowChanges.push(`Cascaded name updates to ${cascadeCount} child row(s)`);
          }

          if (sourceSheetName === "Pipeline" && copiedStatusColDest > 0 && copiedStatusColSrc > 0) {
            const destValue = String(sourceTab.getValue(targetRow, copiedStatusColDest));
            if (valuesAreDifferent_(sourceValue, destValue)) {
              if (destValue === "Yes" && sourceValue === "No" && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
                // Keep 'Yes' in Pipeline when job is active on Confirmed tab
              } else {
                sourceTab.setCell(targetRow, copiedStatusColDest, sourceValue);
                wasUpdated = true;
                const changeReason = destValue === "Yes" && sourceValue === "No" ? " (Reverted by Source)" : "";
                rowChanges.push(`Copied Status: '${destValue}' -> '${sourceValue}'${changeReason}`);
                if (sourceValue === "Yes") result.jobsToCheck.push(uniqueIdToFind);
                if (destValue === "Yes" && sourceValue === "No") result.revertedJobs.push(uniqueIdToFind);
              }
            }
          }

          if (wasUpdated) {
            result.logs.push(
              `[${sourceSheetName}] Updated: Row ${targetRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)} - ${rowChanges.join(", ")}`
            );
          }
        } else {
          if (
            sourceSheetName === "Confirmed" &&
            pausedConfirmedCodes instanceof Set &&
            pausedConfirmedCodes.has(uniqueIdToFind)
          ) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused creating Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
            crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
            continue;
          }
          if (nextAvailableRow > sourceTab.getMaxRows()) sourceTab.insertRowsAfter(sourceTab.getMaxRows(), 5);
          ensureJobCostingRowFormulas_(sourceTab, nextAvailableRow, sourceSheetName === "Confirmed", sourceHeaders, keyInfoTab, false);

          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            const destColAbs = sourceDataStartCol + j;
            if (str !== "IGNORE" && str !== "<IGNORE>" && str !== "") {
              const isCrmTextCol = [1, 2, 3, 5, 37].includes(destColAbs) || destColAbs === actualSourceIdCol;
              const valToWrite = isCrmTextCol && typeof val === "number" ? String(val) : val;
              sourceTab.setCell(nextAvailableRow, destColAbs, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
            }
          }

          wasUpdated = true;
          result.needsInvoiceGapAudit = true;
          try {
            sourceTab.unhideRow(nextAvailableRow, 1);
          } catch { }

          if (sourceSheetName === "Confirmed") {
            const destDateConfCol = sourceHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === "date conf");
            if (destDateConfCol !== -1) {
              sourceTab.setCell(nextAvailableRow, destDateConfCol + 1, new Date(nowDate));
            }
          }

          result.logs.push(
            `[${sourceSheetName}] Created New Job: Row ${nextAvailableRow}, ${formatLogField_(clientName)} | ${formatLogField_(jobName)}`
          );
          sourceIds.push(uniqueIdToFind);
          nextAvailableRow++;
        }

        // Copy to Confirmed logic
        const isPipeline = sourceSheetName === "Pipeline";
        const modeClean = String(pipelineMode).trim().toLowerCase();
        const isPipelineMode = modeClean === "pipeline" || modeClean === "pipeandconf";
        const isCopyEnabled = String(copyToConfFlag).trim().toLowerCase() === "yes";
        const isReadyToCopy = String(sourceValue).trim().toLowerCase() === "yes";
        let alreadyMarkedCopiedAndInConfirmed = false;
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && targetRowIndex !== -1 && copiedStatusColDest > 0) {
          const existingCopiedVal = String(
            sourceTab.getValues(targetRowIndex + 2, copiedStatusColDest, 1, 1)?.[0]?.[0] || ""
          ).trim().toLowerCase();
          if (existingCopiedVal === "yes" && confirmedTab && isJobInConfirmed_(confirmedTab, uniqueIdToFind)) {
            alreadyMarkedCopiedAndInConfirmed = true;
          }
        }
        if (isPipeline && isPipelineMode && isCopyEnabled && isReadyToCopy && !alreadyMarkedCopiedAndInConfirmed) {
          if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(uniqueIdToFind)) {
            result.logs.push(
              `[CRM Closed-Month Guard] Paused copying Confirmed Job (${formatLogField_(clientName)} | ${formatLogField_(jobName)} [${uniqueIdToFind}]) because dates fall in an already-closed month.`
            );
          } else {
          const dynamicData = {};
          for (let j = 0; j < discrepancyDataNumCols; j++) {
            const headerIndex = dataStartCol - 1 + j;
            const crmHeaderRaw = String(columnHeaders[headerIndex] || "").trim();
            if (!crmHeaderRaw) continue;
            const val = dataToCopy[j];
            const str = String(val).trim().toUpperCase();
            if (str !== "IGNORE" && str !== "<IGNORE>") {
              dynamicData[crmHeaderRaw] = val;
            }
          }

          const sanitizeIgnore = (val) => {
            const str = String(val).trim().toUpperCase();
            return str === "IGNORE" || str === "<IGNORE>" ? "_SKIP_THIS_CELL_" : val;
          };

          const jobDetails = {
            client: sanitizeIgnore(clientName),
            jobName: sanitizeIgnore(jobName),
            projCode: uniqueIdToFind,
            revenue: revenueCol > 0 ? sanitizeIgnore(discrepancyData[i][revenueCol - 1]) : "",
            startDate: startDateCol > 0 ? sanitizeIgnore(discrepancyData[i][startDateCol - 1]) : "",
            endDate: endDateCol > 0 ? sanitizeIgnore(discrepancyData[i][endDateCol - 1]) : "",
            jobType: jobTypeCol > 0 ? sanitizeIgnore(String(discrepancyData[i][jobTypeCol - 1])) : "Project",
            dateConf: new Date(nowDate),
            dynamicPayload: dynamicData,
          };
          let pipelineInvoiceData = null;
          let pipelineExpenseData = null;

          if (targetRowIndex !== -1) {
            const pipeRow = targetRowIndex + 2;
            const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const map = Object.create(null);
            sourceHeaders.forEach((h, idx) => {
              map[normalize(h)] = idx;
            });
            const rowValues = sourceTab.getValues(pipeRow, 1, 1, sourceTab.getLastColumn())[0] || [];
            const getVal = (key) => (map[key] !== undefined ? rowValues[map[key]] : "");

            jobDetails.revUnevenSplit = getVal("revunevensplit");
            pipelineInvoiceData = {
              inv1: { amt: getVal("projectinvoice1monthlyretainerexclvat"), date: getVal("inv1senddate"), status: getVal("inv1status"), ref: getVal("inv1ref"), days: getVal("inv1daystopay") },
              inv2: { amt: getVal("projectinvoice2exclvat"), date: getVal("inv2senddate"), status: getVal("inv2status"), ref: getVal("inv2ref"), days: getVal("inv2daystopay") },
              inv3: { amt: getVal("projectinvoice3exclvat"), date: getVal("inv3senddate"), status: getVal("inv3status"), ref: getVal("inv3ref"), days: getVal("inv3daystopay") },
            };
            pipelineExpenseData = {
              exp1: { amt: getVal("directinv1amt"), date: getVal("directinv1recdate"), desc: getVal("directinv1descr"), id: getVal("dirinv1appid") || getVal("directinv1appid"), status: getVal("dirinv1status"), days: getVal("dirinv1daystopay"), vat: getVal("dirinv1vat") },
              exp2: { amt: getVal("directinv2amt"), date: getVal("directinv2recdate"), desc: getVal("directinv2descr"), id: getVal("dirinv2appid") || getVal("directinv2appid"), status: getVal("dirinv2status"), days: getVal("dirinv2daystopay"), vat: getVal("dirinv2vat") },
              exp3: { amt: getVal("directinv3amt"), date: getVal("directinv3recdate"), desc: getVal("directinv3descr"), id: getVal("dirinv3appid") || getVal("directinv3appid"), status: getVal("dirinv3status"), days: getVal("dirinv3daystopay"), vat: getVal("dirinv3vat") },
            };
          }

          let pipelineChildRows = null;
          if (targetRowIndex !== -1) {
            pipelineChildRows = getProjectChildRows_(sourceTab, sourceHeaders, targetRowIndex + 2, clientName, jobName);
          }
          const copyLog = copyPipelineJobToConfirmed_({
            confirmedTab,
            keyInfoTab,
            details: jobDetails,
            pipelineInvoices: pipelineInvoiceData,
            pipelineExpenses: pipelineExpenseData,
            genMode: invoiceGenMode,
            retainerDay,
            defaultDays,
            pipelineChildRows,
            nowDate,
          });

          if (!copyLog.includes("Error") && !copyLog.includes("Skipped")) {
            if (!pipelineInvoiceData) {
              result.needsGapAudit = true;
            }
            if (copiedStatusColDest > 0) {
              const freshIdsRows = Math.min(sourceTab.getLastRow(), sourceTab.getMaxRows() - 1);
              const freshIds =
                freshIdsRows > 0
                  ? sourceTab
                    .getValues(2, sourceIdCol, freshIdsRows, 1)
                    .flat()
                    .map((id) => String(id || "").trim().toUpperCase())
                  : [];
              const actualRowIndex = freshIds.indexOf(String(uniqueIdToFind).trim().toUpperCase());
              if (actualRowIndex !== -1) {
                sourceTab.setCell(actualRowIndex + 2, copiedStatusColDest, "Yes");
                result.jobsToCheck.push(uniqueIdToFind);
              }
            }
            wasUpdated = true;
          }
          result.logs.push(copyLog);
          }
        }
      }

      if (wasUpdated) result.count++;
      crmCompTab.setCell(i + 6, checkboxCol, false, { recordRemote: false });
    }
  }

  return result;
}

// ============================================================================
// 5. INSTANT CONFIRMED JOBS (`4_CRM_Tasks.gs:2380-2780`)
// ============================================================================

export function evaluateProcessInstantConfirmedJobs_({
  crmCompTab,
  crmListTab,
  keyInfoTab,
  alertTab,
  pipelineTab,
  confirmedTab,
  nowDate = new Date(),
  pausedConfirmedCodes = null,
} = {}) {
  const instantLogs = [];
  const monthsBack = alertTab ? parseInt(getTabCellValue_(alertTab, "B55"), 10) || 0 : 0;
  const retainerDay = alertTab ? parseInt(getTabCellValue_(alertTab, "B51"), 10) || 0 : 0;
  const defaultDays = alertTab ? parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30 : 30;
  let cutoffDate = null;
  if (monthsBack > 0) {
    cutoffDate = new Date(nowDate);
    cutoffDate.setMonth(cutoffDate.getMonth() - monthsBack);
    cutoffDate.setHours(0, 0, 0, 0);
  }

  const clientSheetId = keyInfoTab ? getTabCellValue_(keyInfoTab, "X28") : "";
  if (!clientSheetId || !crmCompTab || !pipelineTab || !confirmedTab || !crmListTab) {
    return { needsGapAudit: false, logs: instantLogs };
  }

  const rawLike = String(getTabCellValue_(crmListTab, "DD2")).trim();
  const rawIncl = String(getTabCellValue_(crmListTab, "DF2")).trim();
  const logicType = String(getTabCellValue_(crmListTab, "DH2")).trim().toLowerCase();

  let op = "=";
  const opMatch = rawLike.match(/^[<>=]+/);
  if (opMatch) op = opMatch[0];

  let val = 0;
  const valMatch = rawLike.match(/[\d.]+/);
  if (valMatch) {
    val = parseFloat(valMatch[0]);
    if (rawLike.includes("%")) val = val / 100;
  }

  const inclStatuses = rawIncl ? rawIncl.toLowerCase().split(",").map((s) => s.trim()).filter(String) : [];
  const hasStatusRule = rawIncl !== "";

  const lastRow = crmCompTab.getLastRow();
  if (lastRow < 2) return { needsGapAudit: false, logs: instantLogs };

  const rawData = crmCompTab.getValues(2, 1, lastRow - 1, 13);

  const getCodes = (tab) => {
    const lr = tab.getLastRow();
    const lc = tab.getLastColumn();
    if (lr < 2 || lc < 1) return [];
    const data = tab.getValues(1, 1, lr, lc);
    const headers = data[0].map((h) => String(h).trim().toLowerCase());
    let codeColIdx = headers.findIndex((h) => h === "project code");
    if (codeColIdx === -1) codeColIdx = headers.findIndex((h) => h.includes("code") || h.includes("id"));
    if (codeColIdx === -1) return [];
    return data.map((r, i) => (i === 0 ? null : String(r[codeColIdx]).trim())).filter(String);
  };

  const pipeCodes = getCodes(pipelineTab);
  const confCodes = getCodes(confirmedTab);

  const pipeHeadersRow = pipelineTab.getValues(1, 1, 1, pipelineTab.getLastColumn())[0] || [];
  const normalizeHdr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const pipeHeadersNorm = pipeHeadersRow.map(normalizeHdr);

  let trueLastRow = 0;
  const rowsToRead = Math.min(Math.max(1, pipelineTab.getLastRow() + 1), pipelineTab.getMaxRows());
  const allPipeData = pipelineTab.getValues(1, 1, rowsToRead, 96);
  for (let i = allPipeData.length - 1; i >= 0; i--) {
    const row = allPipeData[i] || [];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null);
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 60).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = i + 1;
      break;
    }
  }
  let nextAvailableRow = Math.max(3, trueLastRow + 1);

  let createdJobsCount = 0;
  const instantCodeColIdx =
    pipeHeadersNorm.indexOf("projectcode") !== -1
      ? pipeHeadersNorm.indexOf("projectcode")
      : pipeHeadersNorm.findIndex((h) => h.includes("code") || h.includes("id"));
  const instantBlankCodeCandidates = buildBlankCodePipelineCandidates_(
    pipeHeadersRow,
    allPipeData,
    instantCodeColIdx >= 0 ? instantCodeColIdx + 1 : 3
  );

  rawData.forEach((row) => {
    const [client, job, projCode, revenue, directCosts, startDate, endDate, likelihood, status, jobType, leadSrc, dateAdded, prodLine] = row;
    const codeStr = String(projCode).trim();
    if (!codeStr) return;

    if (cutoffDate && startDate) {
      const parseDateSafe = (d) => {
        if (d instanceof Date) return d;
        if (typeof d === "number" && d > 20000 && d < 70000) {
          return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
        }
        const parsed = new Date(d);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
      };
      const startObj = parseDateSafe(startDate);
      if (startObj && startObj < cutoffDate) return;
    }

    const hasLikeRule = Boolean(rawLike && valMatch);
    let fb = parseFloat(likelihood) || 0;
    if (String(likelihood).includes("%")) fb = fb / 100;

    let likeCond = false;
    if (hasLikeRule) {
      if (op === "<") likeCond = fb < val;
      else if (op === "<=") likeCond = fb <= val;
      else if (op === ">") likeCond = fb > val;
      else if (op === ">=") likeCond = fb >= val;
      else likeCond = fb === val;
    } else if (logicType === "and" && hasStatusRule) {
      likeCond = true;
    }

    const statStr = String(status).trim().toLowerCase();
    let statCond = logicType === "and" && hasLikeRule;
    if (hasStatusRule) {
      statCond = inclStatuses.some((s) => statStr.includes(s));
    }

    const isConfirmed =
      hasLikeRule || hasStatusRule ? (logicType === "or" ? likeCond || statCond : likeCond && statCond) : false;

    if (isConfirmed) {
      let inPipe = pipeCodes.includes(codeStr);
      const inConf = confCodes.includes(codeStr);
      if (!inPipe && !inConf && instantCodeColIdx !== -1 && instantBlankCodeCandidates.length > 0) {
        const matchedPipeCand = findClearBlankCodePipelineMatch_(
          instantBlankCodeCandidates,
          { code: codeStr, client, job, revenue, startDate, endDate, likelihood },
          null
        );
        if (matchedPipeCand) {
          matchedPipeCand.claimed = true;
          const safeInstantCode = sanitizeSheetCell_(codeStr);
          pipelineTab.textCols.add(instantCodeColIdx);
          pipelineTab.setCell(matchedPipeCand.rowNum, instantCodeColIdx + 1, safeInstantCode, { isRef: true });
          pipeCodes.push(codeStr);
          inPipe = true;
          instantLogs.push(`[CRM Pipeline] Auto-linked existing Row ${matchedPipeCand.rowNum} (${client} | ${job}) -> ${codeStr}`);
        }
      }

      if (!inPipe && !inConf) {
        const newRowArr = new Array(pipeHeadersRow.length).fill("");
        const setPipeVal = (possibleHeaders, insertVal) => {
          for (const ph of possibleHeaders) {
            const colIdx = pipeHeadersNorm.indexOf(normalizeHdr(ph));
            if (colIdx !== -1) {
              newRowArr[colIdx] = insertVal;
              break;
            }
          }
        };

        const cleanRevenue = parseFloat(String(revenue).replace(/[^0-9.-]/g, "")) || 0;
        const vatStatus = cleanRevenue > 0 ? "Yes" : "No";

        const isPipeJobCosting = isJobCostingSheet_(pipeHeadersRow, keyInfoTab);
        setPipeVal(["Client"], client);
        setPipeVal(["Job name", "Job"], job);
        setPipeVal(["Project code", "Code", "Job ID"], projCode);
        if (isPipeJobCosting) {
          setPipeVal(["Job revenue"], revenue);
          setPipeVal(["Date job will start"], startDate);
          setPipeVal(["Date job will end"], endDate);
        } else {
          setPipeVal(["Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"], revenue);
          setPipeVal(["Direct costs", "Direct costs (proj total / ongoing pm) - excl vat"], directCosts);
          setPipeVal(["Start date"], startDate);
          setPipeVal(["End date"], endDate);
        }
        setPipeVal(["% likel.", "Likelihood", "Probability"], 1);
        setPipeVal(["Status"], status);
        setPipeVal(["Project / retainer", "Job Type", "Type"], jobType);
        setPipeVal(["Lead src", "Lead source"], leadSrc);
        setPipeVal(["Date added", "Date added to pipeline", "Date originally added to pipeline"], dateAdded);
        setPipeVal(["Prod. line", "Product line"], prodLine);
        setPipeVal(["VAT", "VAT?"], vatStatus);

        if (nextAvailableRow > pipelineTab.getMaxRows()) {
          pipelineTab.insertRowsAfter(pipelineTab.getMaxRows(), 5);
        }
        if (isPipeJobCosting) {
          ensureJobCostingRowFormulas_(pipelineTab, nextAvailableRow, false, pipeHeadersRow, keyInfoTab, false);
        }

        newRowArr.forEach((v, colIndex) => {
          const str = String(v).trim().toUpperCase();
          if (v !== "" && str !== "IGNORE" && str !== "<IGNORE>") {
            const col1 = colIndex + 1;
            const isCrmTextCol = [1, 2, 3, 5, 37].includes(col1);
            const valToWrite = isCrmTextCol && typeof v === "number" ? String(v) : v;
            pipelineTab.setCell(nextAvailableRow, col1, sanitizeSheetCell_(valToWrite), { isRef: isCrmTextCol });
          }
        });
        try {
          pipelineTab.unhideRow(nextAvailableRow, 1);
        } catch { }

        const insertedPipelineRow = nextAvailableRow;
        const dynamicPayload = {};
        pipeHeadersRow.forEach((h, i) => {
          if (h && newRowArr[i] !== "") dynamicPayload[h] = newRowArr[i];
        });

        const jobDetails = {
          client,
          jobName: job,
          projCode: codeStr,
          revenue,
          startDate,
          endDate,
          jobType: jobType || "Project",
          dateConf: new Date(nowDate),
          dynamicPayload,
        };

        const isPausedConfirmed =
          pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeStr.toUpperCase());
        let copyLog = "";
        let copySuccess = false;
        if (isPausedConfirmed) {
          instantLogs.push(
            `[CRM Closed-Month Guard] Added Pipeline Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) but paused copying to Confirmed because dates fall in an already-closed month.`
          );
        } else {
          try {
            copyLog = copyPipelineJobToConfirmed_({
              confirmedTab,
              keyInfoTab,
              details: jobDetails,
              pipelineInvoices: null,
              pipelineExpenses: null,
              genMode: null,
              retainerDay,
              defaultDays,
              pipelineChildRows: null,
              nowDate,
            });
            if (copyLog && !copyLog.toLowerCase().includes("error")) {
              copySuccess = true;
            }
          } catch (copyErr) {
            copyLog = `Error copying to Confirmed: ${copyErr.message}`;
          }

          if (copySuccess) {
            let copiedCol = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
            if (copiedCol === -1) copiedCol = 15;
            pipelineTab.setCell(insertedPipelineRow, copiedCol + 1, "Yes");
            instantLogs.push(`[CRM Pipeline -> Confirmed] Auto-copied 100% Won Job: ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr})`);
            confCodes.push(codeStr);
            createdJobsCount++;
          } else {
            instantLogs.push(`[CRM Error] Added Pipeline Job ${codeStr} but failed to copy to Confirmed: ${copyLog}`);
          }
        }

        pipeCodes.push(codeStr);
        nextAvailableRow++;
      } else if (inPipe && !inConf) {
        if (pausedConfirmedCodes instanceof Set && pausedConfirmedCodes.has(codeStr.toUpperCase())) {
          instantLogs.push(
            `[CRM Closed-Month Guard] Paused copying 100% Won Job ${formatLogField_(client)} | ${formatLogField_(job)} (${codeStr}) to Confirmed because dates fall in an already-closed month.`
          );
          return;
        }
        let codeColIdx = pipeHeadersNorm.findIndex((h) => h === "projectcode");
        if (codeColIdx === -1) codeColIdx = pipeHeadersNorm.findIndex((h) => h.includes("code") || h.includes("id"));
        if (codeColIdx !== -1) {
          const pipeRowsCount = Math.min(pipelineTab.getLastRow(), pipelineTab.getMaxRows());
          const existingPipeCodes = pipelineTab.getValues(1, codeColIdx + 1, pipeRowsCount, 1).flat();
          const targetPipeRow = existingPipeCodes.findIndex((c) => String(c || "").trim().toUpperCase() === codeStr) + 1;
          if (targetPipeRow > 1) {
            const pipeRowVals = pipelineTab.getValues(targetPipeRow, 1, 1, pipelineTab.getLastColumn())[0] || [];
            const copiedColIdx = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
            const currentCopiedVal = copiedColIdx !== -1 ? String(pipeRowVals[copiedColIdx] || "").trim().toLowerCase() : "";
            if (currentCopiedVal === "yes") return;

            const dynamicPayload = {};
            pipeHeadersRow.forEach((h, i) => {
              if (h && pipeRowVals[i] !== "") dynamicPayload[h] = pipeRowVals[i];
            });

            const getPipeVal = (possibleHeaders) => {
              for (const ph of possibleHeaders) {
                const idx = pipeHeadersNorm.indexOf(normalizeHdr(ph));
                if (idx !== -1 && pipeRowVals[idx] !== "") return pipeRowVals[idx];
              }
              return "";
            };

            const jobDetails = {
              client: getPipeVal(["Client"]) || client,
              jobName: getPipeVal(["Job name", "Job"]) || job,
              projCode: codeStr,
              revenue: getPipeVal(["Job revenue", "Revenue", "Revenue (Proj total / Ongoing pm) - excl VAT"]) || revenue,
              startDate: getPipeVal(["Date job will start", "Start date"]) || startDate,
              endDate: getPipeVal(["Date job will end", "End date"]) || endDate,
              jobType: getPipeVal(["Project / retainer", "Job Type", "Type"]) || jobType || "Project",
              dateConf: new Date(nowDate),
              dynamicPayload,
            };

            let copyLog = "";
            let copySuccess = false;
            try {
              copyLog = copyPipelineJobToConfirmed_({
                confirmedTab,
                keyInfoTab,
                details: jobDetails,
                pipelineInvoices: null,
                pipelineExpenses: null,
                genMode: null,
                retainerDay,
                defaultDays,
                pipelineChildRows: null,
                nowDate,
              });
              if (copyLog && !copyLog.toLowerCase().includes("error")) {
                copySuccess = true;
              }
            } catch (copyErr) {
              copyLog = `Error copying to Confirmed: ${copyErr.message}`;
            }

            if (copySuccess) {
              let copiedCol = pipeHeadersNorm.findIndex((h) => h.includes("copiedtoconf"));
              if (copiedCol === -1) copiedCol = 15;
              pipelineTab.setCell(targetPipeRow, copiedCol + 1, "Yes");
              confCodes.push(codeStr);
              createdJobsCount++;
              instantLogs.push(
                `[CRM Pipeline -> Confirmed] Auto-copied missing 100% Won Job: ${formatLogField_(jobDetails.client)} | ${formatLogField_(jobDetails.jobName)} (${codeStr})`
              );
            } else {
              instantLogs.push(`[CRM Error] Recovery copy to Confirmed failed for ${codeStr}: ${copyLog}`);
            }
          }
        }
      }
    }
  });

  return { needsGapAudit: createdJobsCount > 0, logs: instantLogs };
}

// ============================================================================
// 6. CRMCOMP EVALUATION & WORKFLOW (`5_Agent_Receiver.gs:1188-1391`)
// ============================================================================

export function buildCrmCompGridWithControls_({
  masterBundle = null,
  crmListSeedGrid = null,
  crmCompSeedGrid = null,
  dataFromCrmGrid = null,
  keyInfoGrid = null,
  alertGrid = null,
  confCalcsValues = [],
  pipeCalcsValues = [],
  lookbackA2 = 0,
  stageB2 = "Pipeline",
  e2Value = true,
  crmSanitizerContext = null,
} = {}) {
  const rawTabs = masterBundle
    ? buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"]))
    : {};
  const seedTabs = masterBundle ? buildMasterComparisonSeedGridsFromBundle(masterBundle) : {};

  const crmCompGrid = cloneGridLocal_(crmCompSeedGrid || seedTabs.CRMComp || []);
  while (crmCompGrid.length <= 1) crmCompGrid.push([]);
  while (crmCompGrid[1].length <= 4) crmCompGrid[1].push("");
  crmCompGrid[1][0] = lookbackA2;
  crmCompGrid[1][1] = stageB2;
  crmCompGrid[1][4] = e2Value;

  const grids = {
    DataFromCRM: cloneGridLocal_(dataFromCrmGrid || rawTabs.DataFromCRM || []),
    CRMList: cloneGridLocal_(crmListSeedGrid || seedTabs.CRMList || []),
    CRMComp: crmCompGrid,
    KeyInfo: cloneGridLocal_(keyInfoGrid || masterBundle?.config?.master_key_info_grid || []),
    DataChgAlert: cloneGridLocal_(alertGrid || masterBundle?.config?.data_chg_alert_grid || []),
    ConfCalcs: cloneGridLocal_(confCalcsValues || []).slice(0, 5001),
    PipeCalcs: cloneGridLocal_(pipeCalcsValues || []).slice(0, 5001),
  };

  evaluateCRMList(grids, { crmSanitizerContext });
  evaluateCRMComp(grids);
  return grids;
}

export async function evaluateProcessCrmWorkflow_({
  alertTab,
  keyInfoTab,
  confirmedTab,
  pipelineTab,
  stageName,
  evalCrmCompFn,
  flushAndReloadCalcsFn = null,
  nowDate = new Date(),
  pausedConfirmedCodes = null,
} = {}) {
  const configuredCrmMode = keyInfoTab ? String(getTabCellValue_(keyInfoTab, "Q9") || "").trim() : "";
  const configuredCrmModeLower = configuredCrmMode.toLowerCase();
  if (stageName === "Confirmed" && configuredCrmModeLower !== "pipeandconf" && configuredCrmModeLower !== "confirmed") {
    return {
      updated: 0,
      dashDisc: 0,
      appDisc: 0,
      jobsToCheck: [],
      revertedJobs: [],
      deletedJobs: [],
      skippedRows: 0,
      logs: [],
      needsGapAudit: false,
      lastCrmCompGrid: null,
      lastCrmListGrid: null,
    };
  }

  const valB55 = getTabCellValue_(alertTab, "B55");
  const valB56 = getTabCellValue_(alertTab, "B56");
  const CONFIG_RANGES = {
    Pipeline: { Dashboard: "A59:B66", App: "A72:B79" },
    Confirmed: { Dashboard: "D59:E66", App: "D72:E79" },
  };

  let curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
  let crmCompTab = makeMasterNativeTab_("CRMComp", curEval.CRMComp);

  const sectionHeaders = crmCompTab.getValues(4, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const colHeaders = crmCompTab.getValues(5, 1, 1, crmCompTab.getLastColumn())[0] || [];
  const VALID_SECTIONS = ["Dashboard compare", "Actions required", "CRM compare", "Actions required 2"];
  const colToSectionMap = new Array(sectionHeaders.length);
  for (let i = 0; i < sectionHeaders.length; i++) {
    const sec = (sectionHeaders[i] || "").toString().trim();
    if (VALID_SECTIONS.some((vs) => vs.toLowerCase() === sec.toLowerCase())) {
      colToSectionMap[i] = sec.toLowerCase();
    } else {
      colToSectionMap[i] = i > 0 ? colToSectionMap[i - 1] : "";
    }
  }

  const getIndexesInSec = (targetSection, targetHeaders) => {
    const indexes = [];
    for (let i = 0; i < colHeaders.length; i++) {
      if (colToSectionMap[i] === targetSection.toLowerCase()) {
        const h = (colHeaders[i] || "").toString().trim();
        if (targetHeaders.includes(h)) indexes.push(i);
      }
    }
    return indexes;
  };

  let totalUpdatedThisRun = 0;
  const jobsToCheckList = [];
  const revertedJobsList = [];
  const deletedJobsList = [];
  const logsList = [];
  let needsGapAuditFlag = false;
  let needsInvoiceGapAuditFlag = false;
  let lastError = null;

  // LEFT PASS: Dashboard compare -> updateCheckedRows
  const dashRange = CONFIG_RANGES[stageName].Dashboard;
  const dashSettings = getDiscrepancySettings_(alertTab, dashRange);
  const dashIncIdx = getIndexesInSec("dashboard compare", dashSettings.include);
  const dashExcIdx = getIndexesInSec("dashboard compare", dashSettings.exclude);
  const dashPushIndexes = getIndexesInSec("dashboard compare", ["Update?", "Push?"]);
  const dashPushIndex = dashPushIndexes.length > 0 ? dashPushIndexes[0] : -1;

  if (dashPushIndex !== -1) {
    const data = crmCompTab.getValues();
    let ticked = 0;
    for (let i = 5; i < data.length; i++) {
      const row = data[i] || [];
      if (dashExcIdx.some((idx) => row[idx] === 1)) continue;
      if (dashIncIdx.some((idx) => row[idx] === 1)) {
        crmCompTab.setCell(i + 1, dashPushIndex + 1, true, { recordRemote: false });
        ticked++;
      }
    }
    if (ticked > 0) {
      const result = evaluateUpdateCheckedRows_({
        crmCompTab,
        alertTab,
        keyInfoTab,
        confirmedTab,
        pipelineTab,
        expectedStageName: stageName,
        nowDate,
        pausedConfirmedCodes,
      });
      if (result) {
        totalUpdatedThisRun += result.count || 0;
        if (result.jobsToCheck) jobsToCheckList.push(...result.jobsToCheck);
        if (result.revertedJobs) revertedJobsList.push(...result.revertedJobs);
        if (result.deletedJobs) deletedJobsList.push(...result.deletedJobs);
        if (result.logs && result.logs.length > 0) logsList.push(...result.logs);
        if (result.needsGapAudit) needsGapAuditFlag = true;
        if (result.needsInvoiceGapAudit) needsInvoiceGapAuditFlag = true;
        if (result.hasError || result.error) lastError = result.error || "Left CRM update error";
        if (result.massDeleteBlocked) {
          return {
            updated: totalUpdatedThisRun,
            dashDisc: 0,
            appDisc: 0,
            jobsToCheck: jobsToCheckList,
            revertedJobs: revertedJobsList,
            deletedJobs: deletedJobsList,
            skippedRows: 0,
            logs: logsList,
            needsGapAudit: false,
            needsInvoiceGapAudit: false,
            hasError: true,
            massDeleteBlocked: true,
            error: lastError,
          };
        }
      }
    }
  }

  // Mid-point recalc if Left made updates
  if (totalUpdatedThisRun > 0) {
    if (typeof flushAndReloadCalcsFn === "function") {
      await flushAndReloadCalcsFn();
    }
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
    crmCompTab = makeMasterNativeTab_("CRMComp", curEval.CRMComp);
  }

  // RIGHT PASS: CRM compare -> updateCheckedRowsRight
  const appRange = CONFIG_RANGES[stageName].App;
  const appSettings = getDiscrepancySettings_(alertTab, appRange);
  const crmIncIdx = getIndexesInSec("crm compare", appSettings.include);
  const crmExcIdx = getIndexesInSec("crm compare", appSettings.exclude);
  const crmPushIndexes = getIndexesInSec("crm compare", ["Push?"]);
  const crmPushIndex = crmPushIndexes.length > 0 ? crmPushIndexes[0] : -1;

  let updatedRight = 0;
  if (crmPushIndex !== -1) {
    const data = crmCompTab.getValues();
    let ticked = 0;
    for (let i = 5; i < data.length; i++) {
      const row = data[i] || [];
      if (crmExcIdx.some((idx) => row[idx] === 1)) continue;
      if (crmIncIdx.some((idx) => row[idx] === 1)) {
        crmCompTab.setCell(i + 1, crmPushIndex + 1, true, { recordRemote: false });
        ticked++;
      }
    }
    if (ticked > 0) {
      const result = evaluateUpdateCheckedRowsRight_({
        crmCompTab,
        alertTab,
        keyInfoTab,
        confirmedTab,
        pipelineTab,
        expectedStageName: stageName,
        nowDate,
        pausedConfirmedCodes,
      });
      if (result) {
        updatedRight = result.count || 0;
        totalUpdatedThisRun += updatedRight;
        if (result.jobsToCheck) jobsToCheckList.push(...result.jobsToCheck);
        if (result.revertedJobs) revertedJobsList.push(...result.revertedJobs);
        if (result.deletedJobs) deletedJobsList.push(...result.deletedJobs);
        if (result.logs && result.logs.length > 0) logsList.push(...result.logs);
        if (result.needsGapAudit) needsGapAuditFlag = true;
        if (result.needsInvoiceGapAudit) needsInvoiceGapAuditFlag = true;
        if (result.hasError || result.error) lastError = lastError || result.error || "Right CRM update error";
        if (result.massDeleteBlocked) {
          return {
            updated: totalUpdatedThisRun,
            dashDisc: 0,
            appDisc: 0,
            jobsToCheck: jobsToCheckList,
            revertedJobs: revertedJobsList,
            deletedJobs: deletedJobsList,
            skippedRows: 0,
            logs: logsList,
            needsGapAudit: false,
            needsInvoiceGapAudit: false,
            hasError: true,
            massDeleteBlocked: true,
            error: lastError,
          };
        }
      }
    }
  }

  if (updatedRight > 0 && typeof flushAndReloadCalcsFn === "function") {
    await flushAndReloadCalcsFn();
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
    crmCompTab = makeMasterNativeTab_("CRMComp", curEval.CRMComp);
  }

  const skippedCount = getTabCellValue_(crmCompTab, "V4") || 0;

  if (totalUpdatedThisRun > 0 && valB55 !== valB56) {
    curEval = evalCrmCompFn({ lookbackA2: valB56, stageB2: stageName, e2Value: true });
    crmCompTab = makeMasterNativeTab_("CRMComp", curEval.CRMComp);
  }

  const finalData = crmCompTab.getValues();
  const dashMismatchHeaders = [
    "Missing job?", "Missing job", "Client mismatch?", "Job name mismatch?",
    "Revenue mismatch?", "Start date mismatch?", "End date mismatch?", "% likel. mismatch",
  ];
  const crmMismatchHeaders = [
    "Client mismatch?", "Job name mismatch?", "Revenue mismatch?",
    "Start date mismatch?", "End date mismatch?", "% likel. mismatch",
  ];
  const allDashIdx = getIndexesInSec("dashboard compare", dashMismatchHeaders);
  const allAppIdx = getIndexesInSec("crm compare", crmMismatchHeaders);

  const dashDiscCount = countRowsWithFlags_(finalData, 5, allDashIdx);
  const appDiscCount = countRowsWithFlags_(finalData, 5, allAppIdx);

  if (totalUpdatedThisRun > 0 && valB55 !== valB56) {
    curEval = evalCrmCompFn({ lookbackA2: valB55, stageB2: stageName, e2Value: true });
  }

  return {
    updated: totalUpdatedThisRun,
    dashDisc: dashDiscCount,
    appDisc: appDiscCount,
    jobsToCheck: [...new Set(jobsToCheckList)],
    revertedJobs: [...new Set(revertedJobsList)],
    deletedJobs: [...new Set(deletedJobsList)],
    skippedRows: skippedCount,
    logs: logsList,
    needsGapAudit: needsGapAuditFlag,
    needsInvoiceGapAudit: needsInvoiceGapAuditFlag,
    hasError: Boolean(lastError),
    error: lastError,
    lastCrmCompGrid: curEval.CRMComp,
    lastCrmListGrid: curEval.CRMList,
  };
}

// ============================================================================
// 7. DIRECT NATIVE CRM ORCHESTRATOR (`runAgencyAutomator` Part 2 VERBATIM)
// ============================================================================

async function persistCrmSanitizationStateAndLogs_(
  ctx,
  crmSanitizerContext,
  { dryRun = false, previousScriptProperties = {} } = {}
) {
  if (!crmSanitizerContext) return [];
  const propRes = buildCrmSanitizerScriptPropUpdates({
    collector: crmSanitizerContext.collector,
    previousScriptProperties,
    activeRawFingerprintsByCode: crmSanitizerContext.activeRawFingerprintsByCode,
  });
  if (!dryRun && (Object.keys(propRes.updates).length > 0 || propRes.clearKeys.length > 0)) {
    await persistConnectorScriptProperties(ctx, propRes.updates, propRes.clearKeys).catch(() => { });
  }
  return propRes.newlyDetectedLogs || [];
}

export async function runNativeCrmSequenceDirect(
  ctx,
  {
    sheets = null,
    dryRun = false,
    userEmail = "System",
    onProgress = null,
    allowCrmSwingOverride = false,
    overrideApprovedBy = "",
    nowDate = new Date(),
    skipPull = false,
    repoOverride = null,
  } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureCrmSequenceDirect } = await import("./automators/pureCrmAutomatorService.js");
    return runPureCrmSequenceDirect(ctx, {
      sheets,
      dryRun,
      userEmail,
      onProgress,
      allowCrmSwingOverride,
      overrideApprovedBy,
      nowDate,
      skipPull,
      repoOverride,
    });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const progress = async (message) => {
    if (typeof onProgress === "function") {
      await Promise.resolve(onProgress({ stage: "crm", message, done: false })).catch(() => { });
    }
  };

  let masterBundle = await preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["crmDeals"] });
  const cfg = masterBundle?.config || {};
  const keyInfoGrid = cloneGridLocal_(cfg.master_key_info_grid || []);
  const alertGrid = cloneGridLocal_(cfg.data_chg_alert_grid || []);
  const keyInfoTab = makeMasterNativeTab_("KeyInfo", keyInfoGrid);
  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);

  let updateCount = 0;
  let isSuccess = true;
  let msg = "";
  let hasCrmErrors = false;
  let firstCrmError = "";
  let summaryText = "";
  let crmSyncBlocked = null;
  let crmDealsPulled = 0;
  const logs = [];
  let writeBreakerAborted = false;
  let circuitBreakerTrippedFlag = false;
  let entityWriteSucceeded = false;
  let recomputeOnlyError = false;
  const isAutomatedRun =
    !userEmail ||
    userEmail === "System" ||
    userEmail === "system@cron" ||
    String(userEmail).startsWith("System (");

  // Lock DataChgAlert!H4 = "YES", I4 = nowDate (`5_Agent_Receiver.gs:554-556`)
  alertTab.setCell(4, 8, "YES", { recordRemote: false });
  alertTab.setCell(4, 9, nowDate, { recordRemote: false });
  if (!dryRun) {
    await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertTab.valuesGrid }).catch(() => { });
  }

  let workingCrmCompGrid = cloneGridLocal_(buildMasterComparisonSeedGridsFromBundle(masterBundle).CRMComp || []);
  let workingCrmListGrid = cloneGridLocal_(buildMasterComparisonSeedGridsFromBundle(masterBundle).CRMList || []);

  try {
    await progress("Starting CRM sequence...");

    if (allowCrmSwingOverride && !dryRun) {
      await persistConnectorScriptProperties(ctx, {
        CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({
          approvedBy: String(overrideApprovedBy || userEmail || "PMA User").slice(0, 120),
          approvedAt: nowDate.toISOString(),
          expiresAt: Date.now() + 15 * 60 * 1000,
        }),
      }).catch(() => { });
    }

    const crmMode = String(getTabCellValue_(keyInfoTab, "Q9") || "").trim();

    // PRE-PULL SNAPSHOT (`5_Agent_Receiver.gs:562-585`)
    const prePullRawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"]));
    const prePullDataFromCrmGrid = cloneGridLocal_(prePullRawTabs.DataFromCRM || []);
    crmDealsPulled = Math.max(0, prePullDataFromCrmGrid.length - 1);

    const beforeCrmMap = new Map();
    let crmHeaders = [];
    let crmColIndices = { idIdx: 0, clientIdx: -1, jobIdx: -1, valueIdx: -1, statusIdx: -1 };
    if (prePullDataFromCrmGrid.length > 1 && (prePullDataFromCrmGrid[0] || []).length > 0) {
      crmHeaders = prePullDataFromCrmGrid[0];
      crmColIndices = getCrmColumnIndices_(crmHeaders);
      for (let i = 1; i < prePullDataFromCrmGrid.length; i++) {
        const r = prePullDataFromCrmGrid[i];
        const id = String(r?.[crmColIndices.idIdx] || "").trim();
        if (id) beforeCrmMap.set(id, r);
      }
    } else if (prePullDataFromCrmGrid.length === 1 && (prePullDataFromCrmGrid[0] || []).length > 0) {
      crmHeaders = prePullDataFromCrmGrid[0];
      crmColIndices = getCrmColumnIndices_(crmHeaders);
    }

    // Set CRMComp!U4 = "Yes"
    while (workingCrmCompGrid.length <= 3) workingCrmCompGrid.push([]);
    while (workingCrmCompGrid[3].length <= 20) workingCrmCompGrid[3].push("");
    workingCrmCompGrid[3][20] = "Yes";

    await progress("Downloading fresh opportunities from CRM...");

    let pullRes = null;
    let crmPullError = null;
    let crmHardBlockedError = null;
    try {
      const overrideProps = allowCrmSwingOverride
        ? {
          CRM_SYNC_SWING_OVERRIDE_ONCE: JSON.stringify({
            approvedBy: String(overrideApprovedBy || userEmail || "PMA User").slice(0, 120),
            approvedAt: nowDate.toISOString(),
            expiresAt: Date.now() + 15 * 60 * 1000,
          }),
        }
        : null;
      pullRes = skipPull
        ? { success: true, tool: "none", nextGrid: prePullDataFromCrmGrid }
        : await pullNativeCrmDeals(ctx, {
            persistToDb: !dryRun,
            skipComparisonRecompute: true,
            keyInfoOverride: keyInfoTab.valuesGrid,
            existingGridOverride: prePullDataFromCrmGrid,
            ...(overrideProps ? { scriptPropsOverride: overrideProps } : {}),
            nowDate,
          });
      if (pullRes?.idChurnBlocked) {
        crmSyncBlocked = pullRes.blockInfo || null;
        crmHardBlockedError = pullRes?.lastError || "Native CRM pull blocked by ID-churn safety circuit breaker.";
        crmPullError = crmHardBlockedError;
      } else if ((pullRes?.blocked || pullRes?.syncBlocked) && pullRes?.blockInfo) {
        crmSyncBlocked = pullRes.blockInfo;
      } else if (pullRes?.blocked || pullRes?.syncBlocked) {
        crmHardBlockedError = pullRes?.lastError || "Native CRM pull blocked by safety circuit breaker.";
        crmPullError = crmHardBlockedError;
      } else if (!pullRes?.success) {
        crmPullError = pullRes?.lastError || "Native CRM pull failed.";
      }
    } catch (pullErr) {
      crmPullError = pullErr.message;
    }

    if (crmSyncBlocked && !crmHardBlockedError) {
      workingCrmCompGrid[3][20] = "No";
      const sign = crmSyncBlocked.delta >= 0 ? "+" : "";
      const blockSummary = `CRM sync paused (job count changed by >${crmSyncBlocked.thresholdPct}%)`;
      const blockDetails =
        `[CRM Sync Guard] Sync paused: ${crmSyncBlocked.crmTool} returned ${crmSyncBlocked.incomingCount} jobs vs ${crmSyncBlocked.existingCount} currently synced (${sign}${crmSyncBlocked.delta} jobs, ${sign}${crmSyncBlocked.pctChange}%; threshold ±${crmSyncBlocked.thresholdPct}%). Existing Pulse data was left unchanged. Fix CRM filters or approve override in PMA Alerts to proceed.`;
      summaryText = blockSummary;
      logs.push(blockDetails);
      isSuccess = true;
      msg = blockSummary;
      await progress(blockSummary);

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: blockSummary, details: blockDetails }],
          { source: "automator" }
        ).catch(() => { });
      }
    } else if (crmHardBlockedError) {
      if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";
      hasCrmErrors = true;
      isSuccess = false;
      firstCrmError = `Error: CRM Download - ${crmHardBlockedError}`;
      msg = firstCrmError;
      summaryText = "Error: CRM Download";
      logs.push(firstCrmError);
      await progress(summaryText);

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: summaryText, details: logs.join("\n") }],
          { source: "automator" }
        ).catch(() => { });
      }
    } else {
      if (!dryRun && pullRes?.success && pullRes?.tool !== "none") {
        invalidateClientRelationalMasterCache(ctx.clientName);
        masterBundle = await preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["crmDeals"] });
        const refreshedAlertGrid = masterBundle?.config?.data_chg_alert_grid;
        if (Array.isArray(refreshedAlertGrid) && refreshedAlertGrid.length > 0) {
          alertTab.valuesGrid = refreshedAlertGrid.map((r) => [...r]);
          alertTab.formulasGrid = refreshedAlertGrid.map((r) => [...r]);
        }
      }

      const freshDataFromCrmGrid = Array.isArray(pullRes?.nextGrid)
        ? pullRes.nextGrid
        : buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"])).DataFromCRM || prePullDataFromCrmGrid;
      crmDealsPulled = Math.max(0, freshDataFromCrmGrid.length - 1);

      let clientTabs = await loadRelationalAutomatorWorkspace(
        ctx,
        ["Confirmed", "Pipeline", "Outgoings", "ConfCalcs", "PipeCalcs"],
        { sheetsApi }
      );

      const flushAndReloadCalcs = async () => {
        if (clientTabs.Confirmed?.dirty || clientTabs.Pipeline?.dirty) {
          await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, {
            includeConf: Boolean(clientTabs.Confirmed?.dirty),
            includePipe: Boolean(clientTabs.Pipeline?.dirty),
            includeOutgoingsRow111: Boolean(clientTabs.Confirmed?.dirty && clientTabs.Outgoings),
          });
        }
      };

      const confCalcsCheck = detectCollapsedCalcsTab_(clientTabs.ConfCalcs, clientTabs.Confirmed);
      const pipeCalcsCheck = detectCollapsedCalcsTab_(clientTabs.PipeCalcs, clientTabs.Pipeline);
      if (confCalcsCheck.collapsed || pipeCalcsCheck.collapsed) {
        throw new Error(confCalcsCheck.reason || pipeCalcsCheck.reason);
      }

      const postPullScriptProps = masterBundle?.config?.script_properties || cfg.script_properties || {};
      const closedMonthsMeta = await loadClientClosedMonthsMeta(ctx, {
        keyInfoGrid: keyInfoTab.valuesGrid,
      }).catch(() => null);
      const crmSanitizerContext = {
        ...extractCrmSanitizerTenantConfig({ keyInfoGrid: keyInfoTab.valuesGrid, dataChgAlertGrid: alertTab.valuesGrid, todaySerial: todaySerialLondon(nowDate) }),
        collector: new Map(),
        pausedConfirmedCodes: new Set(),
        activeRawFingerprintsByCode: new Map(),
        scriptProperties: postPullScriptProps,
        parsedProps: parseCrmSanitizerProps(postPullScriptProps),
        existingPulseJobsByCode: buildExistingPulseJobsByCode({
          confCalcsGrid: clientTabs.ConfCalcs?.valuesGrid || [],
          pipeCalcsGrid: clientTabs.PipeCalcs?.valuesGrid || [],
        }),
        closedMonthsMeta,
        crmTool: String(getTabCellValue_(keyInfoTab, "Q8") || "CRM").trim() || "CRM",
        nowDate,
        todaySerial: todaySerialLondon(nowDate),
      };

      const evalCrmCompFn = ({ lookbackA2, stageB2, e2Value = true }) => {
        const res = buildCrmCompGridWithControls_({
          masterBundle,
          crmListSeedGrid: workingCrmListGrid,
          crmCompSeedGrid: workingCrmCompGrid,
          dataFromCrmGrid: freshDataFromCrmGrid,
          keyInfoGrid: keyInfoTab.valuesGrid,
          alertGrid: alertTab.valuesGrid,
          confCalcsValues: clientTabs.ConfCalcs?.valuesGrid || [],
          pipeCalcsValues: clientTabs.PipeCalcs?.valuesGrid || [],
          lookbackA2,
          stageB2,
          e2Value,
          crmSanitizerContext,
        });
        workingCrmListGrid = res.CRMList;
        workingCrmCompGrid = res.CRMComp;
        return res;
      };

      const preConfirmedSnap = snapshotGridJobsForCrmBreaker(clientTabs.Confirmed?.valuesGrid || [], "confirmed");
      const prePipelineSnap = snapshotGridJobsForCrmBreaker(clientTabs.Pipeline?.valuesGrid || [], "pipeline");

      await progress("Reconciling pipeline jobs against CRM...");
      const pipeStats = await evaluateProcessCrmWorkflow_({
        alertTab,
        keyInfoTab,
        confirmedTab: clientTabs.Confirmed,
        pipelineTab: clientTabs.Pipeline,
        stageName: "Pipeline",
        evalCrmCompFn,
        flushAndReloadCalcsFn: flushAndReloadCalcs,
        nowDate,
        pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
      });
      if (pipeStats.hasError || pipeStats.error) {
        hasCrmErrors = true;
        if (!firstCrmError) firstCrmError = `Error: CRM Workflow - ${pipeStats.error}`;
      }

      let confStats = { updated: 0, dashDisc: 0, appDisc: 0, jobsToCheck: [], revertedJobs: [], deletedJobs: [], skippedRows: 0, logs: [], needsGapAudit: false, needsInvoiceGapAudit: false };
      if (crmMode === "PipeAndConf") {
        await progress("Reconciling confirmed jobs against CRM...");
        confStats = await evaluateProcessCrmWorkflow_({
          alertTab,
          keyInfoTab,
          confirmedTab: clientTabs.Confirmed,
          pipelineTab: clientTabs.Pipeline,
          stageName: "Confirmed",
          evalCrmCompFn,
          flushAndReloadCalcsFn: flushAndReloadCalcs,
          nowDate,
          pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
        });
        if (confStats.hasError || confStats.error) {
          hasCrmErrors = true;
          if (!firstCrmError) firstCrmError = `Error: CRM Workflow - ${confStats.error}`;
        }
      }

      const massDeleteAborted = Boolean(pipeStats.massDeleteBlocked || confStats.massDeleteBlocked);
      circuitBreakerTrippedFlag = massDeleteAborted;

      const copyToConfFlag = String(getTabCellValue_(alertTab, "B82")).trim().toUpperCase();
      let instantStats = { needsGapAudit: false, logs: [] };
      try {
        if (!massDeleteAborted && crmMode === "Pipeline" && copyToConfFlag === "YES") {
          await progress("Processing instant 100% confirmed jobs...");
          const evalInst = evalCrmCompFn({
            lookbackA2: getTabCellValue_(alertTab, "B55"),
            stageB2: "Pipeline",
            e2Value: true,
          });
          instantStats = evaluateProcessInstantConfirmedJobs_({
            crmCompTab: makeMasterNativeTab_("CRMComp", evalInst.CRMComp),
            crmListTab: makeMasterNativeTab_("CRMList", evalInst.CRMList),
            keyInfoTab,
            alertTab,
            pipelineTab: clientTabs.Pipeline,
            confirmedTab: clientTabs.Confirmed,
            nowDate,
            pausedConfirmedCodes: crmSanitizerContext.pausedConfirmedCodes,
          }) || { needsGapAudit: false, logs: [] };
        }
      } catch (instErr) {
        hasCrmErrors = true;
        if (!firstCrmError) firstCrmError = `Error: Instant Confirmed Jobs - ${instErr.message}`;
        if (!instantStats.logs) instantStats.logs = [];
        instantStats.logs.push(`[CRM Error] Instant Confirmed Jobs: ${instErr.message}`);
      }

      if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";

      if (!massDeleteAborted) {
        const dupBreakerRes = evaluateCrmPreCommitDuplicateAndSpikeGuard({
          preConfirmed: preConfirmedSnap,
          postConfirmed: snapshotGridJobsForCrmBreaker(clientTabs.Confirmed?.valuesGrid || [], "confirmed"),
          prePipeline: prePipelineSnap,
          postPipeline: snapshotGridJobsForCrmBreaker(clientTabs.Pipeline?.valuesGrid || [], "pipeline"),
          isAutomated: isAutomatedRun,
          allowOverride: Boolean(allowCrmSwingOverride || pullRes?.overrideUsed),
          clientName: ctx.clientName,
        });
        if (dupBreakerRes.tripped) {
          writeBreakerAborted = true;
          hasCrmErrors = true;
          isSuccess = false;
          if (!firstCrmError) firstCrmError = dupBreakerRes.reason;
          logs.push(dupBreakerRes.reason);
          if (!dryRun) {
            await import("./systemHealthWatchdog.js")
              .then(({ recordCircuitBreakerTripTelemetry }) =>
                recordCircuitBreakerTripTelemetry({
                  clientName: ctx.clientName,
                  subsystem: "crm_pull",
                  tabName: dupBreakerRes.tabName,
                  reason: dupBreakerRes.reason,
                })
              )
              .catch(() => {});
          }
        }
      }
      const circuitBreakerAborted = massDeleteAborted || writeBreakerAborted;
      circuitBreakerTrippedFlag = circuitBreakerAborted;

      // POST-PULL COMPARISON (`5_Agent_Receiver.gs:662-704`)
      const newCrmOpps = [];
      const updatedCrmOpps = [];
      if (freshDataFromCrmGrid.length > 1 && (freshDataFromCrmGrid[0] || []).length > 0) {
        if (crmHeaders.length === 0) {
          crmHeaders = freshDataFromCrmGrid[0];
          crmColIndices = getCrmColumnIndices_(crmHeaders);
        }
        const afterCrmMap = new Map();
        for (let i = 1; i < freshDataFromCrmGrid.length; i++) {
          const r = freshDataFromCrmGrid[i];
          const id = String(r?.[crmColIndices.idIdx] || "").trim();
          if (id) afterCrmMap.set(id, r);
        }

        afterCrmMap.forEach((newRow, id) => {
          if (!beforeCrmMap.has(id)) {
            newCrmOpps.push(formatNewCrmLogEntry_(newRow, crmHeaders, crmColIndices));
          } else {
            const oldRow = beforeCrmMap.get(id);
            const changes = getCrmFieldChanges_(oldRow, newRow, crmHeaders, crmColIndices, DEFAULT_TZ);
            if (changes.length > 0) {
              const client =
                crmColIndices.clientIdx !== -1 && (newRow[crmColIndices.clientIdx] || oldRow[crmColIndices.clientIdx])
                  ? String(newRow[crmColIndices.clientIdx] || oldRow[crmColIndices.clientIdx]).trim()
                  : "";
              const job =
                crmColIndices.jobIdx !== -1 && (newRow[crmColIndices.jobIdx] || oldRow[crmColIndices.jobIdx])
                  ? String(newRow[crmColIndices.jobIdx] || oldRow[crmColIndices.jobIdx]).trim()
                  : "";
              const title = client && job ? `${client} | ${job}` : client || job || "Opportunity";
              updatedCrmOpps.push(`[ID: ${id}] ${title} - ${changes.join(", ")}`);
            }
          }
        });
      }

      // INSTANT GAP AUDIT (`5_Agent_Receiver.gs:706-740`)
      const requiresInvGapAudit =
        !circuitBreakerAborted &&
        Boolean(
          pipeStats.needsGapAudit ||
            confStats.needsGapAudit ||
            instantStats.needsGapAudit ||
            pipeStats.needsInvoiceGapAudit ||
            confStats.needsInvoiceGapAudit
        );
      const requiresExpGapAudit =
        !circuitBreakerAborted && Boolean(pipeStats.needsGapAudit || confStats.needsGapAudit || instantStats.needsGapAudit);
      const cleanSlateLogs = [];
      if (requiresInvGapAudit || requiresExpGapAudit) {
        await progress("Auditing invoice and expense gaps for updated jobs...");
        await flushAndReloadCalcs();

        if (requiresInvGapAudit) {
          const preInstantGuard = detectCollapsedInvoiceInputs_({
            confirmedTab: clientTabs.Confirmed,
            pipelineTab: clientTabs.Pipeline,
            confCalcsTab: clientTabs.ConfCalcs,
            pipeCalcsTab: clientTabs.PipeCalcs,
            clientName: ctx?.clientName || "",
          });
          if (preInstantGuard.collapsed) {
            cleanSlateLogs.push(preInstantGuard.reason);
            hasCrmErrors = true;
            if (!firstCrmError) firstCrmError = preInstantGuard.reason;
          } else {
            const tki = await loadTenantKeyInfo(ctx.clientName).catch(() => null);
            const staleInvoicePushDays = parseStalePushDays(
              tki?.automation_config?.invoices?.stalePushDays,
              DEFAULT_STALE_PUSH_DAYS
            );
            const invGapRes = evaluateAuditInvoiceGaps_({
              keyInfoTab,
              alertTab,
              confirmedTab: clientTabs.Confirmed,
              pipelineTab: clientTabs.Pipeline,
              confCalcsTab: clientTabs.ConfCalcs,
              pipeCalcsTab: clientTabs.PipeCalcs,
              nowDate,
              pushDays: staleInvoicePushDays,
            });
            if (invGapRes.hasError || invGapRes.error) {
              cleanSlateLogs.push(`Error: Audit Invoice Gaps - ${invGapRes.error}`);
              hasCrmErrors = true;
              if (!firstCrmError) firstCrmError = `Error: Audit Invoice Gaps - ${invGapRes.error}`;
            } else if (invGapRes.count > 0) {
              msg += ` | Inv Gaps: ${invGapRes.count}`;
              let invMsg = `[CRM Automation] Auto-generated/adjusted ${invGapRes.count} placeholder invoice(s).`;
              if (invGapRes.logs && invGapRes.logs.length > 0) {
                invMsg += "\n" + invGapRes.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
              }
              cleanSlateLogs.push(invMsg);
            }
          }
        }

        if (requiresExpGapAudit) {
          const expGapRes = evaluateAuditAllOutgoingsGaps_({
            keyInfoTab,
            alertTab,
            outgoingsTab: clientTabs.Outgoings,
            confirmedTab: clientTabs.Confirmed,
            pipelineTab: clientTabs.Pipeline,
            confCalcsTab: clientTabs.ConfCalcs,
            pipeCalcsTab: clientTabs.PipeCalcs,
            writeToSheet: false,
            nowDate,
          });
          if (expGapRes.hasError || expGapRes.error) {
            cleanSlateLogs.push(`Error: Audit Expense Gaps - ${expGapRes.error}`);
            hasCrmErrors = true;
            if (!firstCrmError) firstCrmError = `Error: Audit Expense Gaps - ${expGapRes.error}`;
          } else if (expGapRes.count > 0 || expGapRes.strictCount > 0) {
            msg += ` | Exp Gaps: ${expGapRes.count}`;
            let csMsg = `[CRM Automation] Auto-generated/Adjusted ${expGapRes.count} expense entries for Clean Slate jobs.`;
            if (expGapRes.logs && expGapRes.logs.length > 0) {
              csMsg += "\n" + expGapRes.logs.map((l) => (l.startsWith("•") ? l : `• ${l}`)).join("\n");
            }
            cleanSlateLogs.push(csMsg);
          }
        }
      }

      // Persist all remaining CRM workspace mutations directly via Phase 8D relational SQL
      const finalDirtyTabs = massDeleteAborted || writeBreakerAborted
        ? []
        : [clientTabs.Confirmed, clientTabs.Pipeline, clientTabs.Outgoings].filter((t) => t && t.dirty);
      if (finalDirtyTabs.length > 0 && !dryRun) {
        const hadPriorErrors = hasCrmErrors;
        try {
          await commitRelationalAutomatorWorkspace(ctx, clientTabs, finalDirtyTabs, {
            sheetsApi,
            dryRun: false,
            syncOutgNotes: Boolean(clientTabs.Outgoings?.dirty),
            commitSource: "crm",
          });
          entityWriteSucceeded = true;
        } catch (commitErr) {
          if (commitErr?.recomputeOnlyError) {
            entityWriteSucceeded = true;
            recomputeOnlyError = !hadPriorErrors;
          }
          throw commitErr;
        }
      }

      updateCount = circuitBreakerAborted ? 0 : (pipeStats.updated || 0) + (confStats.updated || 0);
      if (msg === "") msg = circuitBreakerAborted ? (firstCrmError || "CRM safety circuit breaker tripped") : "Run OK";

      if (!massDeleteAborted) {
        alertTab.setCell(2, 34, writeBreakerAborted ? getTabCellValue_(alertTab, "AH2") : (pipeStats.dashDisc || 0), { recordRemote: false }); // AH2
        if (!writeBreakerAborted) {
          alertTab.setCell(2, 35, pipeStats.appDisc || 0, { recordRemote: false });  // AI2
          alertTab.setCell(2, 36, confStats.dashDisc || 0, { recordRemote: false }); // AJ2
          alertTab.setCell(2, 37, confStats.appDisc || 0, { recordRemote: false });  // AK2

          const allJobsToCheck = [...(pipeStats.jobsToCheck || []), ...(confStats.jobsToCheck || [])];
          const allReverted = [...(pipeStats.revertedJobs || []), ...(confStats.revertedJobs || [])];
          const allDeleted = [...(pipeStats.deletedJobs || []), ...(confStats.deletedJobs || [])];
          alertTab.setCell(2, 40, allJobsToCheck.length > 0 ? "Yes" : "No", { recordRemote: false }); // AN2
          alertTab.setCell(2, 41, allReverted.length > 0 ? "Yes" : "No", { recordRemote: false });    // AO2
          alertTab.setCell(2, 42, allDeleted.length > 0 ? "Yes" : "No", { recordRemote: false });     // AP2
        }
      }
      const allReverted = [...(pipeStats.revertedJobs || []), ...(confStats.revertedJobs || [])];
      const allDeleted = [...(pipeStats.deletedJobs || []), ...(confStats.deletedJobs || [])];

      let crmLogs = [];
      if (pullRes?.overrideUsed && pullRes?.overrideInfo) {
        const approver = pullRes.overrideInfo.approvedBy || overrideApprovedBy || userEmail || "PMA User";
        crmLogs.push(
          `[CRM Sync Guard] One-time override approved by ${approver} — proceeded with sync (${pullRes.overrideInfo.existingCount} -> ${pullRes.overrideInfo.incomingCount} jobs).`
        );
      }

      const crmPullSection = [];
      if (newCrmOpps.length > 0) {
        let text = `• New Opportunities (${newCrmOpps.length}):\n` + newCrmOpps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (newCrmOpps.length > 20) text += `\n  ...and ${newCrmOpps.length - 20} more`;
        crmPullSection.push(text);
      }
      if (updatedCrmOpps.length > 0) {
        let text = `• Updated Opportunities (${updatedCrmOpps.length}):\n` + updatedCrmOpps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (updatedCrmOpps.length > 20) text += `\n  ...and ${updatedCrmOpps.length - 20} more`;
        crmPullSection.push(text);
      }

      if (crmPullError) {
        crmLogs.push(`Error: CRM Download - ${crmPullError}`);
        hasCrmErrors = true;
        if (!firstCrmError) firstCrmError = `Error: CRM Download - ${crmPullError}`;
      } else if (crmPullSection.length > 0) {
        crmLogs.push(`[CRM Download]\n` + crmPullSection.join("\n\n"));
      } else {
        crmLogs.push(`[CRM Download]\n• No new or updated opportunities.`);
      }

      const sanitizerLogLines = !circuitBreakerAborted
        ? await persistCrmSanitizationStateAndLogs_(ctx, crmSanitizerContext, {
          dryRun,
          previousScriptProperties: postPullScriptProps,
        })
        : [];
      if (sanitizerLogLines.length > 0) crmLogs = crmLogs.concat(sanitizerLogLines);
      if (cleanSlateLogs.length > 0) crmLogs = crmLogs.concat(cleanSlateLogs);
      if (pipeStats.logs && pipeStats.logs.length > 0) crmLogs = crmLogs.concat(pipeStats.logs);
      if (confStats.logs && confStats.logs.length > 0) crmLogs = crmLogs.concat(confStats.logs);
      if (instantStats.logs && instantStats.logs.length > 0) crmLogs = crmLogs.concat(instantStats.logs);

      if (allReverted.length > 0) crmLogs.push(`[CRM] Pipeline 'Yes' reverted to 'No' for Job IDs: ${[...new Set(allReverted)].join(", ")}`);
      if (allDeleted.length > 0) crmLogs.push(`[CRM] Permanent Deletions performed for Job IDs: ${[...new Set(allDeleted)].join(", ")}`);

      const totalDeleted = (pipeStats.deletedJobs?.length || 0) + (confStats.deletedJobs?.length || 0);
      const totalSkipped = (pipeStats.skippedRows || 0) + (confStats.skippedRows || 0);
      if (totalDeleted > 0) crmLogs.push(`[CRM] Deleted ${totalDeleted} job(s) from Confirmed.`);
      if (totalSkipped > 0) crmLogs.push(`[CRM] Skipped ${totalSkipped} rows due to matching logic or missing IDs.`);

      const hasOtherCrmChanges =
        sanitizerLogLines.length > 0 ||
        cleanSlateLogs.length > 0 ||
        (pipeStats.logs && pipeStats.logs.length > 0) ||
        (confStats.logs && confStats.logs.length > 0) ||
        (instantStats.logs && instantStats.logs.length > 0) ||
        allReverted.length > 0 ||
        allDeleted.length > 0 ||
        totalDeleted > 0;
      const hasRealCrmChanges = newCrmOpps.length > 0 || updatedCrmOpps.length > 0 || hasOtherCrmChanges;

      if (hasCrmErrors) {
        isSuccess = false;
        msg = firstCrmError || "Error in CRM";
        summaryText = hasRealCrmChanges ? "CRM Updates with errors" : firstCrmError || "Error in CRM";
      } else if (hasRealCrmChanges) {
        summaryText = "CRM Updates Applied";
      } else {
        crmLogs.push("No updates found in Pipeline or Confirmed.");
        summaryText = "No changes required";
      }

      logs.push(...crmLogs);
      await progress(summaryText);

      if (!dryRun) {
        await insertAutomationLogEntries(
          ctx,
          [{ timestamp: nowDate.toISOString(), category: "CRM", summary: summaryText, details: logs.join("\n") }],
          { source: "automator" }
        ).catch(() => { });
      }
    }
  } catch (e) {
    isSuccess = false;
    hasCrmErrors = true;
    msg = "Error: CRM Sequence - " + e.message;
    summaryText = "Error: CRM Sequence";
    logs.push("Error: CRM Sequence - " + e.message);
    if (workingCrmCompGrid[3]) workingCrmCompGrid[3][20] = "No";
    await progress("Error: " + e.message);
    if (!dryRun) {
      await insertAutomationLogEntries(
        ctx,
        [{ timestamp: nowDate.toISOString(), category: "CRM", summary: "Error: CRM Sequence", details: "Error: CRM Sequence - " + e.message }],
        { source: "automator" }
      ).catch(() => { });
    }
  } finally {
    const rawHistory = getTabCellValue_(alertTab, "BM3");
    const rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg || "Run OK", nowDate.getTime());
    alertTab.setCell(3, 65, rolling.historyJson, { recordRemote: false }); // BM3
    alertTab.setCell(3, 29, rolling.summary, { recordRemote: false });     // AC3
    alertTab.setCell(3, 28, nowDate, { recordRemote: false });             // AB3
    alertTab.setCell(4, 8, "NO", { recordRemote: false });                 // H4

    if (!dryRun) {
      await syncMasterContextGridsToConfig(ctx, {
        DataChgAlert: alertTab.valuesGrid,
        CRMList: workingCrmListGrid,
        CRMComp: workingCrmCompGrid,
      }).catch(() => { });
      invalidateClientRelationalMasterCache(ctx.clientName);
      invalidateClientNativeMasterCompCache(ctx.clientName);
      invalidateMasterEngineCache(ctx.clientName, "master", null, { invalidateSheetContext: false });
      await computeAndPersistNativeMasterComparisons(ctx, {
        domains: msg.includes("Inv Gaps") || msg.includes("Exp Gaps") ? ["crm", "inv", "dir"] : ["crm"],
        source: "db",
      }).catch(() => { });
      await invalidatePmaClientCache(
        ctx.clientSheetId,
        ctx.masterSheetId,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });
      await invalidateClientActivityCache(ctx.clientName).catch(() => { });
    }
  }

  return {
    success: isSuccess,
    clientName: ctx.clientName,
    userEmail,
    updateCount,
    crmDealsPulled,
    crmSyncBlocked,
    summary: summaryText,
    logs,
    hadError: hasCrmErrors || !isSuccess,
    circuitBreakerTripped: Boolean(circuitBreakerTrippedFlag || writeBreakerAborted),
    entityWriteSucceeded,
    recomputeOnlyError,
    dcaGrid: alertTab.valuesGrid,
    keyInfoGrid: keyInfoTab.valuesGrid,
    crmListGrid: workingCrmListGrid,
  };
}

// ============================================================================
// 8. PURE-NATIVE 16-CLIENT 4-SUITE VERIFICATION GATE (PHASE 7E-5)
// ============================================================================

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
    s = s.replace(/PLACE-EXP-([A-Za-z]{3}-\d{2})-\d{3,4}/g, "PLACE-EXP-$1-XXXX");
  }
  if (maskNoteTimestamp) {
    s = s.replace(/(\d{2}-[A-Za-z]{3}) \d{2}:\d{2}:/g, "$1 HH:MM:");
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

function diffNotesMaps_(suite, notesA = {}, notesB = {}) {
  const keys = new Set([...Object.keys(notesA || {}), ...Object.keys(notesB || {})]);
  let mismatchCount = 0;
  const diffs = [];
  for (const k of keys) {
    if (!/^\d+:\d+$/.test(k)) continue;
    const a = normalizeParityVal_(notesA[k] || "", { maskNoteTimestamp: true });
    const b = normalizeParityVal_(notesB[k] || "", { maskNoteTimestamp: true });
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

export async function verifyPhase7eCrmParity({ clientName = null, onlyActive = false } = {}) {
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

  const makeClientNativeTab = (name, rec) =>
    new NativeGridTab({
      sheetRole: "client",
      name,
      valuesGrid: rec.values_grid || [],
      formulasGrid: rec.formulas_grid || [],
      notesGrid: rec.notes_grid || {},
      rowGroups: Array.isArray(rec.row_groups) ? rec.row_groups.map((gr) => JSON.parse(JSON.stringify(gr))) : [],
      maxRows: Math.max((rec.values_grid || []).length, 600),
      maxCols: 115,
      isRemote: true,
    });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing client context");

      const [masterBundle, clientRecs] = await Promise.all([
        preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["crmDeals"] }),
        loadNativeClientTabRecordsBatch(ctx, ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        }),
      ]);

      const keyInfoBase = cloneGridLocal_(masterBundle?.config?.master_key_info_grid || []);
      while (keyInfoBase.length <= 27) keyInfoBase.push([]);
      while (keyInfoBase[27].length <= 23) keyInfoBase[27].push("");
      keyInfoBase[27][23] = "mock_c_7e4"; // X28

      const alertBase = cloneGridLocal_(masterBundle?.config?.data_chg_alert_grid || []);
      const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["DataFromCRM"]));
      const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);

      const confRec = clientRecs?.Confirmed || { values_grid: [], formulas_grid: [], notes_grid: {}, row_groups: [] };
      const pipeRec = clientRecs?.Pipeline || { values_grid: [], formulas_grid: [], notes_grid: {}, row_groups: [] };
      const confCalcsRec = clientRecs?.ConfCalcs || { values_grid: [] };
      const pipeCalcsRec = clientRecs?.PipeCalcs || { values_grid: [] };

      const nowDate = new Date();
      const allDiffs = [];
      let totalMismatchCount = 0;

      const recordDiffs = (dv) => {
        totalMismatchCount += dv.mismatchCount;
        if (allDiffs.length < 10 && dv.diffs?.length) {
          allDiffs.push(...dv.diffs.slice(0, 10 - allDiffs.length));
        }
      };

      const checkStatsMatch = (suite, statsA, statsB) => {
        const fields = [
          ["updated", Number(statsA?.updated || 0), Number(statsB?.updated || 0)],
          ["dashDisc", Number(statsA?.dashDisc || 0), Number(statsB?.dashDisc || 0)],
          ["appDisc", Number(statsA?.appDisc || 0), Number(statsB?.appDisc || 0)],
          ["needsGapAudit", Boolean(statsA?.needsGapAudit), Boolean(statsB?.needsGapAudit)],
          ["jobsToCheck", JSON.stringify([...(statsA?.jobsToCheck || [])].sort()), JSON.stringify([...(statsB?.jobsToCheck || [])].sort())],
          ["revertedJobs", JSON.stringify([...(statsA?.revertedJobs || [])].sort()), JSON.stringify([...(statsB?.revertedJobs || [])].sort())],
          ["deletedJobs", JSON.stringify([...(statsA?.deletedJobs || [])].sort()), JSON.stringify([...(statsB?.deletedJobs || [])].sort())],
        ];
        for (const [k, a, b] of fields) {
          if (a !== b) {
            totalMismatchCount++;
            allDiffs.push({ suite: `${suite}:${k}`, cellKey: k, expected: a, actual: b });
          }
        }
      };

      // Suite 1: processCRMWorkflow:Pipeline (determinism)
      {
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natPipeA = makeClientNativeTab("Pipeline", pipeRec);
        let workingCompA = cloneGridLocal_(seedTabs.CRMComp || []);
        let workingListA = cloneGridLocal_(seedTabs.CRMList || []);
        const natResA = await evaluateProcessCrmWorkflow_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          pipelineTab: natPipeA,
          stageName: "Pipeline",
          evalCrmCompFn: ({ lookbackA2, stageB2, e2Value }) => {
            const g = buildCrmCompGridWithControls_({
              masterBundle,
              crmListSeedGrid: workingListA,
              crmCompSeedGrid: workingCompA,
              dataFromCrmGrid: rawTabs.DataFromCRM || [],
              keyInfoGrid: keyInfoBase,
              alertGrid: alertBase,
              confCalcsValues: confCalcsRec.values_grid,
              pipeCalcsValues: pipeCalcsRec.values_grid,
              lookbackA2,
              stageB2,
              e2Value,
            });
            workingListA = g.CRMList;
            workingCompA = g.CRMComp;
            return g;
          },
          nowDate,
        });

        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natPipeB = makeClientNativeTab("Pipeline", pipeRec);
        let workingCompB = cloneGridLocal_(seedTabs.CRMComp || []);
        let workingListB = cloneGridLocal_(seedTabs.CRMList || []);
        const natResB = await evaluateProcessCrmWorkflow_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          pipelineTab: natPipeB,
          stageName: "Pipeline",
          evalCrmCompFn: ({ lookbackA2, stageB2, e2Value }) => {
            const g = buildCrmCompGridWithControls_({
              masterBundle,
              crmListSeedGrid: workingListB,
              crmCompSeedGrid: workingCompB,
              dataFromCrmGrid: rawTabs.DataFromCRM || [],
              keyInfoGrid: keyInfoBase,
              alertGrid: alertBase,
              confCalcsValues: confCalcsRec.values_grid,
              pipeCalcsValues: pipeCalcsRec.values_grid,
              lookbackA2,
              stageB2,
              e2Value,
            });
            workingListB = g.CRMList;
            workingCompB = g.CRMComp;
            return g;
          },
          nowDate,
        });

        checkStatsMatch("crmWorkflow:Pipeline", natResA, natResB);
        for (const [tabName, tabA, tabB] of [["Confirmed", natConfA, natConfB], ["Pipeline", natPipeA, natPipeB]]) {
          recordDiffs(diffParityGrids_(`crmWorkflow:Pipeline:${tabName}:values`, tabA.valuesGrid, tabB.valuesGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
          recordDiffs(diffParityGrids_(`crmWorkflow:Pipeline:${tabName}:formulas`, tabA.formulasGrid, tabB.formulasGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
          recordDiffs(diffNotesMaps_(`crmWorkflow:Pipeline:${tabName}:notes`, tabA.notesGrid, tabB.notesGrid));
          recordDiffs(diffRowGroups_(`crmWorkflow:Pipeline:${tabName}:rowGroups`, tabA.rowGroups, tabB.rowGroups));
        }
      }

      // Suite 2: processCRMWorkflow:Confirmed (determinism; ensure Q9="PipeAndConf" on isolated copy)
      {
        const keyInfoConf = cloneGridLocal_(keyInfoBase);
        while (keyInfoConf.length <= 8) keyInfoConf.push([]);
        while (keyInfoConf[8].length <= 16) keyInfoConf[8].push("");
        const rawQ9 = String(keyInfoConf[8][16] || "").trim().toLowerCase();
        if (rawQ9 !== "pipeandconf" && rawQ9 !== "confirmed") {
          keyInfoConf[8][16] = "PipeAndConf";
        }

        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natPipeA = makeClientNativeTab("Pipeline", pipeRec);
        let workingCompA = cloneGridLocal_(seedTabs.CRMComp || []);
        let workingListA = cloneGridLocal_(seedTabs.CRMList || []);
        const natResA = await evaluateProcessCrmWorkflow_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoConf),
          confirmedTab: natConfA,
          pipelineTab: natPipeA,
          stageName: "Confirmed",
          evalCrmCompFn: ({ lookbackA2, stageB2, e2Value }) => {
            const g = buildCrmCompGridWithControls_({
              masterBundle,
              crmListSeedGrid: workingListA,
              crmCompSeedGrid: workingCompA,
              dataFromCrmGrid: rawTabs.DataFromCRM || [],
              keyInfoGrid: keyInfoConf,
              alertGrid: alertBase,
              confCalcsValues: confCalcsRec.values_grid,
              pipeCalcsValues: pipeCalcsRec.values_grid,
              lookbackA2,
              stageB2,
              e2Value,
            });
            workingListA = g.CRMList;
            workingCompA = g.CRMComp;
            return g;
          },
          nowDate,
        });

        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natPipeB = makeClientNativeTab("Pipeline", pipeRec);
        let workingCompB = cloneGridLocal_(seedTabs.CRMComp || []);
        let workingListB = cloneGridLocal_(seedTabs.CRMList || []);
        const natResB = await evaluateProcessCrmWorkflow_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoConf),
          confirmedTab: natConfB,
          pipelineTab: natPipeB,
          stageName: "Confirmed",
          evalCrmCompFn: ({ lookbackA2, stageB2, e2Value }) => {
            const g = buildCrmCompGridWithControls_({
              masterBundle,
              crmListSeedGrid: workingListB,
              crmCompSeedGrid: workingCompB,
              dataFromCrmGrid: rawTabs.DataFromCRM || [],
              keyInfoGrid: keyInfoConf,
              alertGrid: alertBase,
              confCalcsValues: confCalcsRec.values_grid,
              pipeCalcsValues: pipeCalcsRec.values_grid,
              lookbackA2,
              stageB2,
              e2Value,
            });
            workingListB = g.CRMList;
            workingCompB = g.CRMComp;
            return g;
          },
          nowDate,
        });

        checkStatsMatch("crmWorkflow:Confirmed", natResA, natResB);
        recordDiffs(diffParityGrids_("crmWorkflow:Confirmed:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
        recordDiffs(diffParityGrids_("crmWorkflow:Confirmed:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
        recordDiffs(diffNotesMaps_("crmWorkflow:Confirmed:notes", natConfA.notesGrid, natConfB.notesGrid));
        recordDiffs(diffRowGroups_("crmWorkflow:Confirmed:rowGroups", natConfA.rowGroups, natConfB.rowGroups));
      }

      // Suite 3: processInstantConfirmedJobs_ (determinism)
      {
        const evalPre = buildCrmCompGridWithControls_({
          masterBundle,
          dataFromCrmGrid: rawTabs.DataFromCRM || [],
          keyInfoGrid: keyInfoBase,
          alertGrid: alertBase,
          confCalcsValues: confCalcsRec.values_grid,
          pipeCalcsValues: pipeCalcsRec.values_grid,
          lookbackA2: alertBase?.[54]?.[1] ?? 0,
          stageB2: "Pipeline",
          e2Value: true,
        });

        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natPipeA = makeClientNativeTab("Pipeline", pipeRec);
        const natResA = evaluateProcessInstantConfirmedJobs_({
          crmCompTab: makeMasterNativeTab_("CRMComp", evalPre.CRMComp),
          crmListTab: makeMasterNativeTab_("CRMList", evalPre.CRMList),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          pipelineTab: natPipeA,
          confirmedTab: natConfA,
          nowDate,
        });

        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natPipeB = makeClientNativeTab("Pipeline", pipeRec);
        const natResB = evaluateProcessInstantConfirmedJobs_({
          crmCompTab: makeMasterNativeTab_("CRMComp", evalPre.CRMComp),
          crmListTab: makeMasterNativeTab_("CRMList", evalPre.CRMList),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          pipelineTab: natPipeB,
          confirmedTab: natConfB,
          nowDate,
        });

        if (Boolean(natResA?.needsGapAudit) !== Boolean(natResB?.needsGapAudit)) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "instantConfirmed:needsGapAudit",
            cellKey: "needsGapAudit",
            expected: Boolean(natResA?.needsGapAudit),
            actual: Boolean(natResB?.needsGapAudit),
          });
        }
        for (const [tabName, tabA, tabB] of [["Confirmed", natConfA, natConfB], ["Pipeline", natPipeA, natPipeB]]) {
          recordDiffs(diffParityGrids_(`instantConfirmed:${tabName}:values`, tabA.valuesGrid, tabB.valuesGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
          recordDiffs(diffParityGrids_(`instantConfirmed:${tabName}:formulas`, tabA.formulasGrid, tabB.formulasGrid, { maxRows: 700, maxCols: 115, maskPlaceholderRand: true }));
          recordDiffs(diffRowGroups_(`instantConfirmed:${tabName}:rowGroups`, tabA.rowGroups, tabB.rowGroups));
        }
      }

      // Suite 4: _copyPipelineJobToConfirmed deterministic invariants + repeatability (5 scenarios incl. JobCosting)
      {
        const headersStd = (confRec.values_grid?.[0] && confRec.values_grid[0].length > 10)
          ? [...confRec.values_grid[0]]
          : ["Client", "Job name", "Project code", "Date conf", "Project / retainer", "Start date", "End date", "Revenue", "Direct costs", "VAT?", "Project invoice 1 / monthly retainer (excl VAT)", "Inv 1 SEND date", "Inv 1 status", "Inv 1 ref", "Inv 1 days to pay"];
        while (headersStd.length < 40) headersStd.push("");
        if (!headersStd[30]) headersStd[30] = "RevUnevenSplit";
        const seedGrid4 = [headersStd, []];
        const scenarioDetails = [
          {
            details: {
              client: "Acme Co",
              jobName: "Website Rebuild",
              projCode: "SCEN-PROJ-1",
              revenue: 12000,
              startDate: new Date(2026, 2, 1),
              endDate: new Date(2026, 4, 31),
              jobType: "Project",
              dateConf: nowDate,
              dynamicPayload: { Client: "Acme Co", "Job name": "Website Rebuild", "Project code": "SCEN-PROJ-1", VAT: "Yes" },
            },
            pipeInvs: {
              inv1: { amt: 6000, date: new Date(2026, 2, 15), status: "Due", ref: "INV-101", days: 30 },
              inv2: { amt: 0, date: "", status: "", ref: "", days: "" },
              inv3: { amt: 0, date: "", status: "", ref: "", days: "" },
            },
            pipeExps: null,
            childRows: [
              {
                revUnevenSplit: "",
                invoices: {
                  inv1: { amt: 6000, date: new Date(2026, 4, 15), status: "Due", ref: "INV-102", days: 30 },
                  inv2: { amt: 0, date: "", status: "", ref: "", days: "" },
                  inv3: { amt: 0, date: "", status: "", ref: "", days: "" },
                },
                expenses: null,
              },
            ],
          },
          {
            details: {
              client: "Retainer Co",
              jobName: "Monthly Support",
              projCode: "SCEN-RET-1",
              revenue: 2500,
              startDate: new Date(2026, 0, 1),
              endDate: new Date(2026, 2, 31),
              jobType: "Retainer",
              dateConf: nowDate,
              dynamicPayload: { Client: "Retainer Co", "Job name": "Monthly Support", "Project code": "SCEN-RET-1" },
            },
            pipeInvs: null,
            pipeExps: null,
            childRows: null,
          },
          {
            details: {
              client: "Var Co",
              jobName: "Flex Retainer",
              projCode: "SCEN-VR-1",
              revenue: 1800,
              startDate: new Date(2026, 1, 1),
              endDate: new Date(2026, 3, 30),
              jobType: "Retainer",
              revUnevenSplit: "[VarRetainer] Flex Retainer | baseRev:1800 | baseDC:200 | day:25",
              dateConf: nowDate,
              dynamicPayload: { Client: "Var Co", "Job name": "Flex Retainer", "Project code": "SCEN-VR-1" },
            },
            pipeInvs: null,
            pipeExps: null,
            childRows: null,
          },
          {
            details: {
              client: "Retainer With Kids Co",
              jobName: "Retainer Pre-Split",
              projCode: "SCEN-RET-KIDS",
              revenue: 3000,
              startDate: new Date(2026, 0, 1),
              endDate: new Date(2026, 3, 30),
              jobType: "Retainer",
              dateConf: nowDate,
              dynamicPayload: { Client: "Retainer With Kids Co", "Job name": "Retainer Pre-Split", "Project code": "SCEN-RET-KIDS" },
            },
            pipeInvs: null,
            pipeExps: null,
            childRows: [
              {
                revUnevenSplit: "",
                invoices: {
                  inv1: { amt: 3000, date: new Date(2026, 0, 28), status: "Due", ref: "INV-201", days: 30 },
                  inv2: { amt: 0, date: "", status: "", ref: "", days: "" },
                  inv3: { amt: 0, date: "", status: "", ref: "", days: "" },
                },
                expenses: null,
              },
            ],
          },
        ];

        const makeConf4Tab = () =>
          new NativeGridTab({
            sheetRole: "client",
            name: "Confirmed",
            valuesGrid: cloneGridLocal_(seedGrid4),
            formulasGrid: cloneGridLocal_(seedGrid4),
            maxRows: 100,
            maxCols: 115,
            isRemote: true,
          });
        const natConf4A = makeConf4Tab();
        const natConf4B = makeConf4Tab();
        const natKi4 = makeMasterNativeTab_("KeyInfo", keyInfoBase);

        for (const sc of scenarioDetails) {
          const msgA = copyPipelineJobToConfirmed_({
            confirmedTab: natConf4A,
            keyInfoTab: natKi4,
            details: sc.details,
            pipelineInvoices: sc.pipeInvs,
            pipelineExpenses: sc.pipeExps,
            genMode: "50-50",
            retainerDay: 28,
            defaultDays: 30,
            pipelineChildRows: sc.childRows,
            nowDate,
          });
          const msgB = copyPipelineJobToConfirmed_({
            confirmedTab: natConf4B,
            keyInfoTab: natKi4,
            details: sc.details,
            pipelineInvoices: sc.pipeInvs,
            pipelineExpenses: sc.pipeExps,
            genMode: "50-50",
            retainerDay: 28,
            defaultDays: 30,
            pipelineChildRows: sc.childRows,
            nowDate,
          });
          if (String(msgA) !== String(msgB)) {
            totalMismatchCount++;
            allDiffs.push({ suite: "copyPipelineToConf:msg", cellKey: sc.details.projCode, expected: msgA, actual: msgB });
          }
        }
        recordDiffs(diffParityGrids_("copyPipelineToConf:values", natConf4A.valuesGrid, natConf4B.valuesGrid, { maxRows: 100, maxCols: 115, maskPlaceholderRand: true }));
        recordDiffs(diffParityGrids_("copyPipelineToConf:formulas", natConf4A.formulasGrid, natConf4B.formulasGrid, { maxRows: 100, maxCols: 115, maskPlaceholderRand: true }));
        recordDiffs(diffRowGroups_("copyPipelineToConf:rowGroups", natConf4A.rowGroups, natConf4B.rowGroups));

        // Golden scenario structural assertions
        const flat4 = natConf4A.valuesGrid.map((r) => (r || []).map((c) => String(c ?? "")).join("|")).join("\n");
        if (
          natConf4A.rowGroups.length < 2 ||
          !flat4.includes("SCEN-PROJ-1") ||
          !flat4.includes("INV-102") ||
          !flat4.includes("SCEN-RET-1") ||
          !flat4.includes("[VarRetainer]") ||
          !flat4.includes("SCEN-RET-KIDS")
        ) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "copyPipelineToConf:invariants",
            cellKey: "scenarios1-4",
            expected: "rowGroups>=2 & SCEN-PROJ-1 & INV-102 & SCEN-RET-1 & VarRetainer & SCEN-RET-KIDS",
            actual: `groups=${natConf4A.rowGroups.length}`,
          });
        }

        // Scenario 5: JobCosting Confirmed layout (protected formula columns + formula injection)
        const headersJc = new Array(45).fill("");
        headersJc[0] = "Client";
        headersJc[1] = "Job name";
        headersJc[2] = "Project code";
        headersJc[3] = "Date conf";
        headersJc[4] = "Project / retainer";
        headersJc[5] = "Date job will start";
        headersJc[6] = "Date job will end";
        headersJc[8] = "Job revenue";
        headersJc[9] = "VAT?";
        const seedGridJc = [headersJc, []];
        const jcDetails = {
          client: "JC Studio",
          jobName: "Campaign Film",
          projCode: "SCEN-JC-1",
          revenue: 9500,
          startDate: new Date(2026, 3, 1),
          endDate: new Date(2026, 4, 30),
          jobType: "Project",
          dateConf: nowDate,
          dynamicPayload: {
            Client: "JC Studio",
            "Job name": "Campaign Film",
            "Project code": "SCEN-JC-1",
            Revenue: 99999,
            "Direct costs": 11111,
            "Start date": new Date(2025, 0, 1),
            "Gross profit": 88888,
            VAT: "Yes",
          },
        };
        const makeConfJcTab = () =>
          new NativeGridTab({
            sheetRole: "client",
            name: "Confirmed",
            valuesGrid: cloneGridLocal_(seedGridJc),
            formulasGrid: cloneGridLocal_(seedGridJc),
            maxRows: 100,
            maxCols: 115,
            isRemote: true,
          });
        const natConf4JcA = makeConfJcTab();
        const natConf4JcB = makeConfJcTab();
        const msgJcA = copyPipelineJobToConfirmed_({
          confirmedTab: natConf4JcA,
          keyInfoTab: natKi4,
          details: jcDetails,
          pipelineInvoices: null,
          pipelineExpenses: null,
          genMode: "50-50",
          retainerDay: 28,
          defaultDays: 30,
          pipelineChildRows: null,
          nowDate,
        });
        const msgJcB = copyPipelineJobToConfirmed_({
          confirmedTab: natConf4JcB,
          keyInfoTab: natKi4,
          details: jcDetails,
          pipelineInvoices: null,
          pipelineExpenses: null,
          genMode: "50-50",
          retainerDay: 28,
          defaultDays: 30,
          pipelineChildRows: null,
          nowDate,
        });
        if (String(msgJcA) !== String(msgJcB)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "copyPipelineToConf:jcMsg", cellKey: jcDetails.projCode, expected: msgJcA, actual: msgJcB });
        }
        recordDiffs(diffParityGrids_("copyPipelineToConf:jcValues", natConf4JcA.valuesGrid, natConf4JcB.valuesGrid, { maxRows: 50, maxCols: 60 }));
        recordDiffs(diffParityGrids_("copyPipelineToConf:jcFormulas", natConf4JcA.formulasGrid, natConf4JcB.formulasGrid, { maxRows: 50, maxCols: 60 }));
        const jcValsFlat = natConf4JcA.valuesGrid.flat();
        const jcHasFormula = natConf4JcA.formulasGrid.flat().some((c) => typeof c === "string" && c.startsWith("="));
        if (jcValsFlat.includes(99999) || jcValsFlat.includes(11111) || jcValsFlat.includes(88888) || !jcHasFormula) {
          totalMismatchCount++;
          allDiffs.push({
            suite: "copyPipelineToConf:jcProtection",
            cellKey: "protectedCols",
            expected: "protected + formulas present",
            actual: `jcHasFormula=${jcHasFormula}`,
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
