/**
 * ============================================================================
 * PULSE PHASE 7E-2: NATIVE INVOICES & RETAINERS ENGINE
 * ============================================================================
 * 100% verbatim Node.js ports (using NativeGridTab + Direct Supabase/Sheets API,
 * with zero gasEnvironment/compiledMasterGas runtime dependency in production) of:
 *   - `PushInvDetailsToConfirmed`           (`2_Internal_Sheet_Logic.gs:798-2123, 2463-2603, 3230-3295`)
 *   - `updateOverdueInvoicesInConfirmed`    (`2_Internal_Sheet_Logic.gs:2870-3053`)
 *   - `updateStaleUnsentInvoices`           (`2_Internal_Sheet_Logic.gs:3060-3225`)
 *   - `processPartPaidInvoices`             (`2_Internal_Sheet_Logic.gs:3846-4838`)
 *   - `processRetainerAudit`                (`5_Agent_Receiver.gs:1393-2180`)
 *   - `auditInvoiceGaps`                    (`5_Agent_Receiver.gs:2487-3805`)
 *   - `processInvoices`                     (`5_Agent_Receiver.gs:2298-2470`)
 *   - `runAgencyAutomator` Part 1           (`5_Agent_Receiver.gs:286-539`)
 *
 * Also exposes `verifyPhase7eInvoicesParity` (6-suite, 16-client pure-native
 * determinism and idempotency verification gate).
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSheetsClient } from "./sheetsClient.js";
import {
  isActiveClientRow,
  mapWithConcurrency,
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  DEFAULT_AUTO_MATCH_DRAFTS,
  parseAutoMatchDrafts,
} from "../utils/helpers.js";
import {
  buildInvoiceMetaLookupFromMasterBundle_,
  collectKnownProjectCodes_,
  computeTieredJobHintBonus_,
  evaluateMultiJobLineGuard_,
  buildConsolidatedClientsMap_,
  shouldBlockConsolidatedClientAutoMatch_,
  evaluateDraftMatchPolicy_,
} from "./invoiceMatchingHelpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  colIdx0ToLetter,
  resolveStage3AutomatorMode_,
} from "./masterEngineService.js";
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
import {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} from "./nativeClientCalcService.js";
import {
  loadPersistedOrEvaluateMasterComparisonTab,
  computeAndPersistNativeMasterComparisons,
  syncMasterContextGridsToConfig,
  invalidateClientNativeMasterCompCache,
} from "./nativeMasterComparisonService.js";
import { pullNativeAccountingInvoices } from "./nativeAccountingPullService.js";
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
  evaluateInvAppList,
  evaluateInvDashList,
  evaluateInvComp,
} from "./gasRuntime/masterFormulaEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeInvoiceAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS
// ============================================================================

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

export function isPlaceholderInvoice_(ref) {
  if (!ref) return false;
  const s = String(ref).toUpperCase();
  return s.includes("PLACE-INV") || s.includes("MANUAL-INV");
}

export function isPlaceholderExpense_(ref) {
  if (!ref) return false;
  const s = String(ref).toUpperCase();
  return (
    s.includes("PLACE-EXP") ||
    s.includes("MANUAL-ENTRY") ||
    s.includes("UNRECON-GAP") ||
    s.includes("PLACE-GAP") ||
    s.includes("MANUAL-GAP")
  );
}

export function isNonZeroRecharged_(val) {
  if (val === "" || val === null || val === undefined || val === 0) return false;
  if (typeof val === "number") return Number.isFinite(val) && Math.abs(val) > 0.0001;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned || cleaned === "-") return false;
  const num = parseFloat(cleaned);
  return !Number.isNaN(num) && Math.abs(num) > 0.0001;
}

export function isCellEmpty_(cellValue) {
  if (cellValue === null || cellValue === undefined) return true;
  return cellValue.toString().replace(/[\s\u00A0]/g, "") === "";
}

export function normalizeInvoiceRef(value) {
  if (isCellEmpty_(value)) return null;
  return value.toString().replace(/[\s\u00A0]/g, "").toUpperCase();
}

export function normalizeInvoiceRef_(ref, rule) {
  if (!ref && ref !== 0) return "";
  let s = String(ref).trim();
  if (!s) return "";
  s = s.replace(/[\s\u00A0]/g, "");

  if (rule === "Right4") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    return digits.length >= 4 ? digits.slice(-4) : digits;
  }
  if (rule === "Right5") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    return digits.length >= 5 ? digits.slice(-5) : digits;
  }
  if (rule === "Right3") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    return digits.length >= 3 ? digits.slice(-3) : digits;
  }
  if (rule === "StripPre") {
    return s.replace(/^[^-_\s]+[-_\s]/, "").toUpperCase();
  }
  return s.replace(/^[A-Za-z]+[-_\s]/, "").replace(/^INV[-_\s]?/i, "").toUpperCase();
}

export function stripInvoiceRefPrefix_(ref) {
  return normalizeInvoiceRef_(ref, "StripPre");
}

export function safeParseDays_(val) {
  if (val instanceof Date) {
    const serial = Math.round((val.getTime() - EPOCH_1899_MS) / 86400000);
    if (serial > 0 && serial < 366) {
      return serial;
    }
    return NaN;
  }
  return parseFloat(val);
}

export function calculateDaysBetween_(startDate, endDate) {
  if (
    !(startDate instanceof Date) ||
    !(endDate instanceof Date) ||
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime())
  ) {
    return "";
  }
  const oneDay = 24 * 60 * 60 * 1000;
  return Math.round((endDate - startDate) / oneDay);
}

export function parseVariableRetainerTag_(cellVal) {
  const raw = String(cellVal === null || cellVal === undefined ? "" : cellVal).trim();
  if (!raw || raw.indexOf("[VarRetainer]") !== 0) return null;
  const rest = raw.slice("[VarRetainer]".length).trim();
  const res = {
    isVariableRetainer: true,
    series: "",
    seriesName: "",
    baseRev: 0,
    baseDc: 0,
    baseDC: 0,
    sendDay: 28,
    end: "",
    overrideRev: false,
    overrideDc: false,
  };
  if (!rest) return res;
  const parts = rest.split("|");
  let startIdx = 0;
  if (parts.length > 0 && parts[0].trim() && parts[0].indexOf(":") === -1) {
    res.series = parts[0].trim();
    res.seriesName = res.series;
    startIdx = 1;
  }
  for (let p = startIdx; p < parts.length; p++) {
    const token = parts[p].trim();
    if (!token) continue;
    const colonIdx = token.indexOf(":");
    if (colonIdx === -1) continue;
    const k = token.slice(0, colonIdx).trim().toLowerCase();
    const v = token.slice(colonIdx + 1).trim();
    if (k === "series") {
      res.series = v;
      res.seriesName = v;
    } else if (k === "baserev") {
      const n = parseFloat(v);
      if (Number.isFinite(n) && n >= 0) res.baseRev = n;
    } else if (k === "basedc") {
      const n = parseFloat(v);
      if (Number.isFinite(n) && n >= 0) {
        res.baseDc = n;
        res.baseDC = n;
      }
    } else if (k === "day" || k === "sendday") {
      const d = parseInt(v, 10);
      if (Number.isFinite(d) && d >= 1 && d <= 31) res.sendDay = d;
    } else if (k === "end") {
      res.end = v;
    } else if (k === "override") {
      const ov = v.toLowerCase();
      if (ov === "both") {
        res.overrideRev = true;
        res.overrideDc = true;
      } else if (ov === "rev") {
        res.overrideRev = true;
      } else if (ov === "dc") {
        res.overrideDc = true;
      }
    } else if (k === "overriderev") {
      res.overrideRev = v === "1" || v.toLowerCase() === "true";
    } else if (k === "overridedc") {
      res.overrideDc = v === "1" || v.toLowerCase() === "true";
    }
  }
  return res;
}

export function isVariableRetainerRow_(row) {
  return Boolean(
    row &&
    row.length > 30 &&
    String(row[30] === null || row[30] === undefined ? "" : row[30])
      .trim()
      .indexOf("[VarRetainer]") === 0
  );
}

export function isFixedScheduleRetainer_(row, typeColIdx) {
  if (!row) return false;
  const idx = typeColIdx !== undefined && typeColIdx !== -1 ? typeColIdx : 35;
  const rawType = String(row[idx] || "").trim().toLowerCase();
  return rawType.includes("retainer") && !isVariableRetainerRow_(row);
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

export function parsePaymentDate_(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number" && raw > 20000 && raw < 100000) {
    return new Date(EPOCH_1899_MS + Math.round(raw * 86400000));
  }
  const str = String(raw).trim();
  if (!str) return null;
  const match = str.match(/\/Date\((\d+)/);
  if (match) {
    return new Date(parseInt(match[1], 10));
  }
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    if (serial > 20000 && serial < 100000) {
      return new Date(EPOCH_1899_MS + Math.round(serial * 86400000));
    }
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseSplitDateVal_(val) {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === "number" && val > 20000 && val < 70000) {
    return new Date(EPOCH_1899_MS + Math.round(val * 86400000));
  }
  if (typeof val === "string" && val.trim() !== "") {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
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

export function computeCalendarSpanMonths_(start, end) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime()) || !(end instanceof Date) || Number.isNaN(end.getTime())) {
    return 1;
  }
  if (end < start || end.getFullYear() >= 2035) return 1;
  const rawSpan = end.getFullYear() * 12 + end.getMonth() - (start.getFullYear() * 12 + start.getMonth()) + 1;
  const daysInEndMonth = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  if (rawSpan > 1 && end.getDate() <= start.getDate() && end.getDate() < daysInEndMonth) {
    return Math.max(1, rawSpan - 1);
  }
  return Math.max(1, rawSpan);
}

export function computeInclusiveRetainerMonths_(start, end, retainerDurMode) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime()) || !(end instanceof Date) || Number.isNaN(end.getTime())) {
    return 1;
  }
  if (end < start || end.getFullYear() >= 2035) return 1;

  const y1 = start.getFullYear();
  const m1 = start.getMonth();
  const d1 = start.getDate();
  const y2 = end.getFullYear();
  const m2 = end.getMonth();
  const d2 = end.getDate();

  let m = (y2 - y1) * 12 + (m2 - m1);
  if (d2 < d1) m -= 1;

  let d = 0;
  if (d2 >= d1) {
    d = d2 - d1;
  } else {
    const daysInPrevMonth = new Date(y2, m2, 0).getDate();
    const anchorPrev = new Date(Date.UTC(y2, m2 - 1, Math.min(d1, daysInPrevMonth)));
    const endUtc = new Date(Date.UTC(y2, m2, d2));
    d = Math.max(0, Math.round((endUtc.getTime() - anchorPrev.getTime()) / 86400000));
  }

  const mode = String(retainerDurMode || "Raw date rounding").trim().toLowerCase();
  let val = m;
  if (mode === "raw date rounding" || mode === "") val = Math.round(m + d / 30.4167);
  else if (mode === "any day down bias") val = m;
  else if (mode === "25-day down bias") val = m + (d > 25 ? 1 : 0);
  else if (mode === "20-day down bias") val = m + (d > 20 ? 1 : 0);
  else if (mode === "10-day up bias") val = m + (d >= 10 ? 1 : 0);
  else if (mode === "5-day up bias") val = m + (d >= 5 ? 1 : 0);
  else if (mode === "any day up bias") val = m + (d > 0 ? 1 : 0);
  return Math.max(1, val);
}

export function calculateRevenueSplit_(amount, mode, start, end, retainerDay, xeroCount = 0, latestRealDate = null) {
  const mid = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2);
  const modeClean = String(mode).trim().toLowerCase();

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
    if (xeroCount === 0) {
      weights = [0.5, 0.5];
      dates = [start, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) {
      weights = [1 / 3, 1 / 3, 1 / 3];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.25, 0.25];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.25, 0.5];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [1 / 3, 2 / 3];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.75];
      dates = [start, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("100 at start")) {
    weights = [1];
    dates = [start];
  } else {
    weights = [1];
    dates = [end];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: amount * weights[i], date: dates[i] });
  }
  return allocations;
}

export function getDiscrepancySettings_(alertTab, rangeAddr = "A40:B45") {
  const settings = { include: [], exclude: [], ignore: [] };
  if (!alertTab) return settings;
  const p = parseA1RangeLocal_(rangeAddr, "DataChgAlert");
  const values = alertTab.getValues(p.startRow1, p.startCol1, p.numRows, p.numCols);
  values.forEach((row) => {
    const headerName = (row[0] || "").toString().trim().replace(/\s+/g, " ");
    const action = (row[1] || "").toString().toLowerCase().trim();
    if (headerName) {
      if (action === "include") settings.include.push(headerName);
      else if (action === "exclude") settings.exclude.push(headerName);
      else if (action === "ignore") settings.ignore.push(headerName);
    }
  });
  return settings;
}

export function countRowsWithFlags_(data, startRow, colIndexes) {
  let count = 0;
  for (let i = startRow; i < data.length; i++) {
    let hasFlag = false;
    for (const idx of colIndexes) {
      if (data[i]?.[idx] === 1) {
        hasFlag = true;
        break;
      }
    }
    if (hasFlag) count++;
  }
  return count;
}

// ============================================================================
// 2. PUSH INVOICE DETAILS TO CONFIRMED (`2_Internal_Sheet_Logic.gs:798-2123`)
// ============================================================================

function buildSectionedHeaderMap_(headers, currencyColIndex) {
  const map = Object.create(null);
  const appDataHeaders = [
    "Client",
    "Job",
    "Total excl VAT",
    "VAT included",
    "Invoice no",
    "Sent date",
    "Fully paid on",
    "Status",
    "Currency",
  ];
  const compareDataHeaders = [
    "Missing invoice?",
    "Client mismatch",
    "Inv amt mismatch?",
    "Sent date mismatch?",
    "Duplicate inv no ?",
    "Fully paid on mismatch?",
    "Status mismatch?",
    "Push?",
  ];

  for (let i = 0; i <= currencyColIndex; i++) {
    const normalizedHeader = String(headers[i] ?? "").trim().replace(/\s+/g, " ");
    if (appDataHeaders.includes(normalizedHeader) && map[normalizedHeader] === undefined) {
      map[normalizedHeader] = i;
    }
  }
  for (let i = currencyColIndex + 1; i < headers.length; i++) {
    const normalizedHeader = String(headers[i] ?? "").trim().replace(/\s+/g, " ");
    if (compareDataHeaders.includes(normalizedHeader) && map[normalizedHeader] === undefined) {
      map[normalizedHeader] = i;
    }
  }
  return map;
}

export function getHeaderMap_(headers) {
  const map = Object.create(null);
  (headers || []).forEach((header, index) => {
    if (header) {
      const normalizedHeader = header.toString().trim().replace(/\s+/g, " ");
      map[normalizedHeader] = index;
    }
  });
  return map;
}

function buildInvoiceLocationMap_(data, headerMap) {
  const map = Object.create(null);
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let j = 1; j <= 3; j++) {
      const statusRaw = row[headerMap[`Inv ${j} status`]];
      const statusClean = String(statusRaw || "").trim().toLowerCase();
      if (statusClean.includes("balance")) continue;
      const invRefRaw = row[headerMap[`Inv ${j} ref`]];
      const invRef = normalizeInvoiceRef(invRefRaw);
      if (invRef) {
        if (!map[invRef]) map[invRef] = [];
        map[invRef].push({ targetRowIndex: i, invSection: j });
      }
    }
  }
  return map;
}

function validatePushHeaders_(invCompMap, confirmedMap) {
  const requiredInvComp = [
    "Push?",
    "Invoice no",
    "Client",
    "Job",
    "Total excl VAT",
    "Sent date",
    "Fully paid on",
    "Status",
    "Missing invoice?",
  ];
  const requiredConfirmed = [
    "Client",
    "Job name",
    "Inv 1 ref",
    "Inv 2 ref",
    "Inv 3 ref",
    "Project invoice 1 / monthly retainer (excl VAT)",
    "Inv 1 SEND date",
    "Inv 1 days to pay",
    "Inv 1 status",
  ];
  const missingInvComp = requiredInvComp.filter((h) => invCompMap[h] === undefined);
  const missingConfirmed = requiredConfirmed.filter((h) => confirmedMap[h] === undefined);
  return missingInvComp.length === 0 && missingConfirmed.length === 0;
}

const CLIENT_LEGAL_SUFFIX_RE_ =
  /\b(ltd|limited|inc|incorporated|llp|llc|plc|gmbh|sarl|sas|bv|nv|ab|ag|pty|corp|corporation|company|holdings|holding|group|uk|usa|intl|international)\b/g;
const CLIENT_STOP_WORDS_ = new Set(["the", "a", "an", "and", "of", "for", "with", "at", "by", "in", "on", "to"]);

/**
 * Normalizes a client or job name for matching by stripping punctuation,
 * ampersands, leading articles, and common legal suffixes.
 */
export function normalizeClientMatchText_(raw) {
  const base = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "";
  const stripped = base
    .replace(CLIENT_LEGAL_SUFFIX_RE_, " ")
    .replace(/\bco$/g, " ")
    .replace(/^(the|a|an)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || base;
}

function tokenizeClientMatch_(norm) {
  if (!norm) return [];
  return norm.split(" ").filter((w) => w.length >= 2 && !CLIENT_STOP_WORDS_.has(w));
}

function clientBigramDice_(normA, normB) {
  const s1 = String(normA || "").replace(/\s+/g, "");
  const s2 = String(normB || "").replace(/\s+/g, "");
  if (s1.length < 2 || s2.length < 2) return s1 === s2 && s1.length > 0 ? 1 : 0;
  const map = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = map.get(bg) || 0;
    if (count > 0) {
      hits++;
      map.set(bg, count - 1);
    }
  }
  return (2 * hits) / (s1.length - 1 + (s2.length - 1));
}

function sharedTokenStemLen_(a, b) {
  const lim = Math.min(a.length, b.length);
  let k = 0;
  while (k < lim && a[k] === b[k]) k++;
  return k;
}

function hasNumericTokenConflict_(normA, normB) {
  const na = String(normA || "").match(/\d+/g) || [];
  const nb = String(normB || "").match(/\d+/g) || [];
  return na.length > 0 && nb.length > 0 && na.join(",") !== nb.join(",");
}

/**
 * Scores how closely an accounting invoice client name matches a Pulse job client name.
 * Returns `{ score, tier, isExact }` where `score > 0` indicates an eligible match.
 */
export function scoreClientMatch_(sourceClientRaw, targetClientRaw) {
  const rawA = String(sourceClientRaw || "").trim().toLowerCase();
  const rawB = String(targetClientRaw || "").trim().toLowerCase();
  if (!rawA || !rawB) return { score: 0, tier: "none", isExact: false };

  // Tier 1: Exact raw match
  if (rawA === rawB) return { score: 100, tier: "exact", isExact: true };

  // Tier 2: Legal-suffix / punctuation / whitespace normalized exact match
  const normA = normalizeClientMatchText_(rawA);
  const normB = normalizeClientMatchText_(rawB);
  if (normA.length >= 2 && normA === normB) {
    return { score: 95, tier: "norm_exact", isExact: true };
  }
  const compactA = normA.replace(/\s+/g, "");
  const compactB = normB.replace(/\s+/g, "");
  if (compactA.length >= 4 && compactA === compactB) {
    return { score: 93, tier: "compact_exact", isExact: true };
  }

  // Tier 3: Substring match (raw preserved verbatim, then normalized without numeric conflict)
  if (rawA.length > 3 && rawB.length > 3 && (rawA.includes(rawB) || rawB.includes(rawA))) {
    const ratio = Math.min(rawA.length, rawB.length) / Math.max(rawA.length, rawB.length);
    return { score: Math.round(80 + 10 * ratio), tier: "substring", isExact: false };
  }
  const numConflict = hasNumericTokenConflict_(normA, normB);
  if (!numConflict && normA.length > 3 && normB.length > 3 && (normA.includes(normB) || normB.includes(normA))) {
    const ratio = Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
    return { score: Math.round(80 + 10 * ratio), tier: "norm_substring", isExact: false };
  }

  // Tier 4: Anchored multi-token, shared-stem, and high-bigram similarity
  const tA = tokenizeClientMatch_(normA);
  const tB = tokenizeClientMatch_(normB);
  const d = clientBigramDice_(normA, normB);
  if (tA.length > 0 && tB.length > 0 && !numConflict) {
    const setB = new Set(tB);
    const exactTokens = [];
    const remA = [];
    for (const w of tA) {
      if (setB.has(w)) exactTokens.push(w);
      else remA.push(w);
    }
    const setExact = new Set(exactTokens);
    const remB = tB.filter((w) => !setExact.has(w));

    let stemMatches = 0;
    const usedB = new Set();
    for (const wa of remA) {
      for (let bi = 0; bi < remB.length; bi++) {
        if (usedB.has(bi)) continue;
        const wb = remB[bi];
        const sl = sharedTokenStemLen_(wa, wb);
        if (sl >= 4 && sl >= Math.min(wa.length, wb.length) * 0.5) {
          stemMatches++;
          usedB.add(bi);
          break;
        }
      }
    }

    const firstTokenMatches = tA[0] === tB[0];
    const leadingTwoMatch = firstTokenMatches && tA.length >= 2 && tB.length >= 2 && tA[1] === tB[1];
    const allRemainingMatchedByStem = remA.length === stemMatches && remB.length === stemMatches;

    if (
      firstTokenMatches &&
      exactTokens.length >= 1 &&
      stemMatches >= 1 &&
      allRemainingMatchedByStem &&
      normA.length >= 5 &&
      normB.length >= 5
    ) {
      return { score: 80 + Math.round(8 * d), tier: "exact_plus_stem", isExact: false };
    }
    if (leadingTwoMatch && tA[0].length + tA[1].length >= 5 && (stemMatches >= 1 || d >= 0.5)) {
      return { score: 74 + Math.round(8 * d), tier: "leading_two_tokens", isExact: false };
    }
    if (compactA.length >= 6 && compactB.length >= 6 && d >= 0.82 && compactA.slice(0, 2) === compactB.slice(0, 2)) {
      return { score: Math.round(68 + 10 * d), tier: "high_dice", isExact: false };
    }
  }

  // Tier 5: Legacy first-word fallback
  if (rawA.length > 3 && rawB.length > 3) {
    const cleanSource = rawA.replace(/^(the|a|an)\s+/i, "").split(/[\s-]+/)[0];
    const cleanTarget = rawB.replace(/^(the|a|an)\s+/i, "").split(/[\s-]+/)[0];
    if (cleanSource.length > 3 && cleanSource === cleanTarget) {
      return { score: 60, tier: "first_word", isExact: false };
    }
  }

  return { score: 0, tier: "none", isExact: false };
}

function checkClientMatch_(row, clientIdx, sourceClient) {
  return scoreClientMatch_(sourceClient, row[clientIdx]).score > 0;
}

export function computeJobHintBonus_(invoiceData, row, headerMap, opts = {}) {
  return computeTieredJobHintBonus_(invoiceData, row, headerMap, {
    allowLineDescriptions: opts.allowLineDescriptions !== false,
    normalizeTextFn: normalizeClientMatchText_,
  }).bonus;
}

export function computeSlotDateDiffDays_(sourceDate, slotDateRaw, jobStart, jobEnd) {
  if (!(sourceDate instanceof Date) || Number.isNaN(sourceDate.getTime())) return 9999;
  const slotDate = !isCellEmpty_(slotDateRaw) ? new Date(slotDateRaw) : null;
  if (slotDate && !Number.isNaN(slotDate.getTime())) {
    return Math.abs(Math.round((sourceDate.getTime() - slotDate.getTime()) / 86400000));
  }
  const hasS = jobStart instanceof Date && !Number.isNaN(jobStart.getTime());
  const hasE = jobEnd instanceof Date && !Number.isNaN(jobEnd.getTime());
  if (hasS && hasE) {
    if (sourceDate >= jobStart && sourceDate <= jobEnd) return 0;
    const dS = Math.abs(Math.round((sourceDate.getTime() - jobStart.getTime()) / 86400000));
    const dE = Math.abs(Math.round((sourceDate.getTime() - jobEnd.getTime()) / 86400000));
    return Math.min(dS, dE);
  }
  if (hasS) return Math.abs(Math.round((sourceDate.getTime() - jobStart.getTime()) / 86400000));
  if (hasE) return Math.abs(Math.round((sourceDate.getTime() - jobEnd.getTime()) / 86400000));
  return 9999;
}

/**
 * Ranks eligible slot candidates by client match quality, job hint bonus, slot priority,
 * and date proximity, refusing fuzzy or unhinted multi-job auto-placement when candidates tie closely.
 */
export function selectBestSlotCandidate_(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const exactDiff = (b.isExactClient ? 1 : 0) - (a.isExactClient ? 1 : 0);
    if (exactDiff !== 0) return exactDiff;
    const totalDiff = (b.clientScore + (b.jobHintBonus || 0)) - (a.clientScore + (a.jobHintBonus || 0));
    if (totalDiff !== 0) return totalDiff;
    const clientDiff = b.clientScore - a.clientScore;
    if (clientDiff !== 0) return clientDiff;
    const prioDiff = (b.slotPriority || 0) - (a.slotPriority || 0);
    if (prioDiff !== 0) return prioDiff;
    const dateDiff = (a.dateDiffDays ?? 9999) - (b.dateDiffDays ?? 9999);
    if (dateDiff !== 0) return dateDiff;
    const rowDiff = (a.rowOrder ?? 0) - (b.rowOrder ?? 0);
    if (rowDiff !== 0) return rowDiff;
    return (a.slotOrder ?? 0) - (b.slotOrder ?? 0);
  });

  const best = sorted[0];
  if (!best.isExactClient) {
    const bestTotal = best.clientScore + (best.jobHintBonus || 0);
    const hasAmbiguousClient = sorted.some(
      (c) => c.clientNormKey !== best.clientNormKey && c.clientScore + (c.jobHintBonus || 0) >= bestTotal - 10
    );
    if (hasAmbiguousClient) return null;
  } else if ((best.jobHintBonus || 0) === 0 && best.parentRowIdx !== undefined) {
    const bestDateDiff = best.dateDiffDays ?? 9999;
    const hasAmbiguousSameClientJob = sorted.some(
      (c) =>
        c.parentRowIdx !== undefined &&
        c.parentRowIdx !== best.parentRowIdx &&
        c.clientNormKey === best.clientNormKey &&
        (c.jobHintBonus || 0) === 0 &&
        c.clientScore === best.clientScore &&
        (c.slotPriority || 0) === (best.slotPriority || 0) &&
        Math.abs((c.dateDiffDays ?? 9999) - bestDateDiff) <= 15
    );
    if (hasAmbiguousSameClientJob) return null;
  }

  return { row: best.row, invSection: best.invSection, matchType: best.matchType };
}

export function checkDateWindow_(sourceDate, targetDate, toleranceMonths) {
  if (Number.isNaN(targetDate.getTime())) return false;
  const monthsDiff =
    (sourceDate.getFullYear() - targetDate.getFullYear()) * 12 + (sourceDate.getMonth() - targetDate.getMonth());
  return Math.abs(monthsDiff) <= toleranceMonths;
}

export function parseShortDdMmmYy_(raw) {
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

export function checkStaleNoteDateGrace_(sourceDate, slotDateObj, noteText, toleranceMonths) {
  if (!noteText || !(sourceDate instanceof Date) || Number.isNaN(sourceDate.getTime())) return false;
  if (!(slotDateObj instanceof Date) || Number.isNaN(slotDateObj.getTime())) return false;
  const re = /Send date of stale unsent invoice changed from\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/gi;
  let earliestFromYm = null;
  let match;
  while ((match = re.exec(String(noteText))) !== null) {
    const parsed = parseShortDdMmmYy_(match[1]);
    if (!parsed) continue;
    const ym = parsed.getFullYear() * 12 + parsed.getMonth();
    if (earliestFromYm === null || ym < earliestFromYm) earliestFromYm = ym;
  }
  if (earliestFromYm === null) return false;
  const slotYm = slotDateObj.getFullYear() * 12 + slotDateObj.getMonth();
  const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
  const tol = Number(toleranceMonths) || 0;
  const minYm = Math.min(earliestFromYm, slotYm) - tol;
  const maxYm = Math.max(earliestFromYm, slotYm) + tol;
  return sourceYm >= minYm && sourceYm <= maxYm;
}

export function checkJobDateWindow_(sourceDate, jobStart, jobEnd, toleranceMonths) {
  if (Number.isNaN(jobStart.getTime()) || Number.isNaN(jobEnd.getTime())) return false;
  const minDate = new Date(jobStart);
  minDate.setMonth(minDate.getMonth() - toleranceMonths);
  minDate.setDate(1);
  const maxDate = new Date(jobEnd);
  maxDate.setMonth(maxDate.getMonth() + toleranceMonths + 1);
  maxDate.setDate(0);
  return sourceDate >= minDate && sourceDate <= maxDate;
}

function findNextEmptySlot_(row, headerMap) {
  let firstAutoSlot = -1;
  let firstManualPlaceholderSlot = -1;
  let firstBlankSlot = -1;
  for (let j = 1; j <= 3; j++) {
    const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
    const refHeader = `Inv ${j} ref`;
    const ref = row[headerMap[refHeader]];
    const rawAmt = String(row[headerMap[amtHeader]] || "").replace(/,/g, "");
    const amt = parseFloat(rawAmt) || 0;
    const isAuto = isPlaceholderInvoice_(ref);
    const isOccupied = !isCellEmpty_(ref) && ref !== 0;

    if (isAuto) {
      if (firstAutoSlot === -1) firstAutoSlot = j;
    } else if (!isOccupied && Math.abs(amt) > 0.001) {
      if (firstManualPlaceholderSlot === -1) firstManualPlaceholderSlot = j;
    } else if (!isOccupied) {
      if (firstBlankSlot === -1) firstBlankSlot = j;
    }
  }
  if (firstAutoSlot !== -1) return firstAutoSlot;
  if (firstManualPlaceholderSlot !== -1) return firstManualPlaceholderSlot;
  return firstBlankSlot;
}

function calculateUsedAmount_(row, headerMap, groupRows) {
  let sum = 0;
  const rowsToScan =
    Array.isArray(groupRows) && groupRows.length > 0 ? groupRows.map((g) => g.row) : [row];
  for (let r = 0; r < rowsToScan.length; r++) {
    const scanRow = rowsToScan[r];
    for (let j = 1; j <= 3; j++) {
      const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refHeader = `Inv ${j} ref`;
      const ref = scanRow[headerMap[refHeader]];
      const isAuto = isPlaceholderInvoice_(ref);
      const isOccupied = !isCellEmpty_(ref) && ref !== 0;
      if (isOccupied && !isAuto) {
        const rawVal = String(scanRow[headerMap[amtHeader]] || "").replace(/,/g, "");
        const val = parseFloat(rawVal);
        if (!Number.isNaN(val)) sum += val;
      }
    }
  }
  return sum;
}

function checkCapacity_(row, headerMap, newAmount, slotIndex, jobRevenue, groupRows, targetRowIdx, isForeign) {
  let currentUsed = 0;
  const entriesToScan =
    Array.isArray(groupRows) && groupRows.length > 0
      ? groupRows
      : [{ row, rowIdx: targetRowIdx }];

  for (let r = 0; r < entriesToScan.length; r++) {
    const scanRow = entriesToScan[r].row;
    const scanIdx = entriesToScan[r].rowIdx;
    for (let j = 1; j <= 3; j++) {
      const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refHeader = `Inv ${j} ref`;
      if (!(scanIdx === targetRowIdx && j === slotIndex)) {
        const ref = scanRow[headerMap[refHeader]];
        const isAuto = isPlaceholderInvoice_(ref);
        const isOccupied = !isCellEmpty_(ref) && ref !== 0;
        if (isOccupied && !isAuto) {
          const rawVal = String(scanRow[headerMap[amtHeader]] || "").replace(/,/g, "");
          const val = parseFloat(rawVal);
          if (!Number.isNaN(val)) currentUsed += Math.round(val * 100);
        }
      }
    }
  }
  const newTotal = currentUsed + Math.round(newAmount);
  const capacityBuffer = isForeign
    ? Math.round(Math.abs(jobRevenue) * 0.1)
    : Math.max(500, Math.round(Math.abs(jobRevenue) * 0.01));
  return newTotal <= Math.round(jobRevenue) + capacityBuffer;
}

function getInvoiceDataFromRow_(sourceRow, invCompData) {
  const headers = invCompData[4];
  const currencyColIndex = headers.map((h) => String(h ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
  const headerMap = buildSectionedHeaderMap_(headers, currencyColIndex);
  const invoiceDataRow = invCompData[sourceRow - 1];
  const parseDateSafe = (d) => {
    if (!d) return new Date("");
    if (d instanceof Date) return d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    return new Date(d);
  };
  return {
    client: invoiceDataRow[headerMap["Client"]],
    job: invoiceDataRow[headerMap["Job"]],
    totalExclVat: invoiceDataRow[headerMap["Total excl VAT"]],
    vatIncluded: invoiceDataRow[headerMap["VAT included"]],
    invoiceNo: invoiceDataRow[headerMap["Invoice no"]],
    sentDate: parseDateSafe(invoiceDataRow[headerMap["Sent date"]]),
    fullyPaidOn: parseDateSafe(invoiceDataRow[headerMap["Fully paid on"]]),
    status: invoiceDataRow[headerMap["Status"]],
    sourceRow,
    currency: invoiceDataRow[headerMap["Currency"]],
  };
}

export function findSlotWithTolerance_(
  invoiceData,
  confirmedData,
  headerMap,
  toleranceMonths,
  allowSplitMatch,
  primaryCurrency,
  confirmedTab = null,
  options = {}
) {
  const {
    invoiceMethod = "Whole",
    autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
    knownCodesMap = null,
    consolidatedClientsMap = null,
  } = options || {};

  const clientIndex = headerMap["Client"];
  const sourceClient = invoiceData.client ? invoiceData.client.toString().trim().toLowerCase() : "";

  const cleanSourceAmt = String(invoiceData.totalExclVat).replace(/,/g, "");
  const sourceAmount = Math.round(parseFloat(cleanSourceAmt) * 100);
  const sourceDate = new Date(invoiceData.sentDate);
  if (Number.isNaN(sourceAmount) || Number.isNaN(sourceDate.getTime())) return null;

  const revenueIdx = headerMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
  const startIdx = headerMap["Start date"];
  const endIdx = headerMap["End date"];
  const typeIdx = headerMap["Project / retainer"];

  const invCurrency = invoiceData.currency ? String(invoiceData.currency).trim().toUpperCase() : "";
  const isForeign =
    invCurrency && primaryCurrency && invCurrency !== String(primaryCurrency).trim().toUpperCase();
  const isMatch = (targetVal, sourceVal) => {
    if (isForeign) {
      const diff = Math.abs(targetVal - sourceVal);
      const limit = sourceVal * 0.1;
      return diff <= limit;
    }
    const limit = Math.max(500, Math.round(Math.abs(sourceVal) * 0.01));
    return Math.abs(targetVal - sourceVal) <= limit;
  };

  const invoiceNoToFind = invoiceData.invoiceNo ? String(invoiceData.invoiceNo).toUpperCase().trim() : "";
  const jobNameIdx = headerMap["Job name"];
  const rechIdx =
    headerMap["Recharged expenses (excl VAT)"] !== undefined ? headerMap["Recharged expenses (excl VAT)"] : 17;

  const resolveJobGroupContext_ = (rowIdx) => {
    const r = confirmedData[rowIdx];
    const effRevRaw = parseFloat(String(r[revenueIdx]).replace(/,/g, "")) || 0;
    const effRechRaw = parseFloat(String(r[rechIdx]).replace(/,/g, "")) || 0;
    let effRev = Math.round(effRevRaw * 100);
    let effRech = Math.round(effRechRaw * 100);
    let effStart = new Date(r[startIdx]);
    let effEnd = new Date(r[endIdx]);
    let effType = typeIdx !== undefined && r[typeIdx] ? String(r[typeIdx]).trim().toLowerCase() : "";
    let parentIdx = rowIdx;

    const thisJobName =
      jobNameIdx !== undefined && r[jobNameIdx] ? String(r[jobNameIdx]).trim().toLowerCase() : "";
    const thisClient = r[clientIndex] ? r[clientIndex].toString().trim().toLowerCase() : sourceClient;

    if (effRev === 0 && effRech === 0 && jobNameIdx !== undefined && thisJobName) {
      for (let p = rowIdx - 1; p >= 1; p--) {
        const pRow = confirmedData[p];
        const pClient = pRow[clientIndex] ? pRow[clientIndex].toString().trim().toLowerCase() : "";
        const pJobName = pRow[jobNameIdx] ? String(pRow[jobNameIdx]).trim().toLowerCase() : "";
        const pRevRaw = parseFloat(String(pRow[revenueIdx]).replace(/,/g, "")) || 0;
        const pRechRaw = parseFloat(String(pRow[rechIdx]).replace(/,/g, "")) || 0;
        const pType = typeIdx !== undefined && pRow[typeIdx] ? String(pRow[typeIdx]).trim().toLowerCase() : "";
        if (pClient !== thisClient || pJobName !== thisJobName) break;
        if (pRevRaw > 0 || pRechRaw > 0) {
          parentIdx = p;
          effRev = Math.round(pRevRaw * 100);
          effRech = Math.round(pRechRaw * 100);
          effStart = new Date(pRow[startIdx]);
          effEnd = new Date(pRow[endIdx]);
          effType = pType;
          break;
        }
      }
    }

    const groupRows = [{ row: confirmedData[parentIdx], rowIdx: parentIdx }];
    let firstUninvoicedChildIdx = -1;
    let firstUninvoicedChildAmt = 0;
    let childOffset = -1;
    let intervalMonths = 1;

    const parentIsVarRetainer = isVariableRetainerRow_(confirmedData[parentIdx]);
    const isFixedRetainer = effType.includes("retainer") && !parentIsVarRetainer;

    if (!isFixedRetainer && jobNameIdx !== undefined && thisJobName) {
      for (let c = parentIdx + 1; c < confirmedData.length; c++) {
        const cRow = confirmedData[c];
        const cClient = cRow[clientIndex] ? cRow[clientIndex].toString().trim().toLowerCase() : "";
        const cJobName = cRow[jobNameIdx] ? String(cRow[jobNameIdx]).trim().toLowerCase() : "";
        const cRevRaw = parseFloat(String(cRow[revenueIdx]).replace(/,/g, "")) || 0;
        const cRechRaw = parseFloat(String(cRow[rechIdx]).replace(/,/g, "")) || 0;
        const cStart = cRow[startIdx];
        if (cClient !== thisClient || cJobName !== thisJobName) break;
        if (cRevRaw > 0 || cRechRaw > 0 || (cStart && String(cStart).trim() !== "")) break;
        groupRows.push({ row: cRow, rowIdx: c });
      }
    } else if (isFixedRetainer && jobNameIdx !== undefined && thisJobName) {
      const slot1AmtIdx = headerMap["Project invoice 1 / monthly retainer (excl VAT)"];
      const slot1RefIdx = headerMap["Inv 1 ref"];
      const slot1DateIdx = headerMap["Inv 1 SEND date"];
      const childDates = [];
      let cIdx = 0;
      for (let c = parentIdx + 1; c < confirmedData.length; c++) {
        const cRow = confirmedData[c];
        const cClient = cRow[clientIndex] ? cRow[clientIndex].toString().trim().toLowerCase() : "";
        const cJobName = cRow[jobNameIdx] ? String(cRow[jobNameIdx]).trim().toLowerCase() : "";
        const cRevRaw = parseFloat(String(cRow[revenueIdx]).replace(/,/g, "")) || 0;
        const cRechRaw = parseFloat(String(cRow[rechIdx]).replace(/,/g, "")) || 0;
        const cStart = cRow[startIdx];
        if (cClient !== thisClient || cJobName !== thisJobName) break;
        if (cRevRaw > 0 || cRechRaw > 0 || (cStart && String(cStart).trim() !== "")) break;

        if (c === rowIdx) childOffset = cIdx;
        const cDateRaw = slot1DateIdx !== undefined ? cRow[slot1DateIdx] : null;
        if (!isCellEmpty_(cDateRaw) && !Number.isNaN(new Date(cDateRaw).getTime())) {
          childDates.push(new Date(cDateRaw));
        }

        if (firstUninvoicedChildIdx === -1 && slot1AmtIdx !== undefined && slot1RefIdx !== undefined) {
          const cAmtRaw = String(cRow[slot1AmtIdx] || "").replace(/,/g, "");
          const cAmt = Math.round(parseFloat(cAmtRaw) * 100);
          const cRef = cRow[slot1RefIdx];
          const cOccupied = !isCellEmpty_(cRef) && cRef !== 0 && !isPlaceholderInvoice_(cRef);
          if (!cOccupied && !Number.isNaN(cAmt) && cAmt > 0) {
            firstUninvoicedChildIdx = c;
            firstUninvoicedChildAmt = cAmt;
          }
        }
        cIdx++;
      }
      const effMonthlyFee = parseFloat(String(confirmedData[parentIdx][revenueIdx] || "").replace(/[^0-9.-]/g, "")) || 0;
      const effTypeLower = String(effType || "").toLowerCase();
      let firstRealAmt = 0;
      for (let k = 1; k < groupRows.length && firstRealAmt <= 0; k++) {
        const amtK = parseFloat(String(groupRows[k]?.row?.[slot1AmtIdx] || "").replace(/[^0-9.-]/g, "")) || 0;
        const rechK = parseFloat(String(groupRows[k]?.row?.[rechIdx] || "").replace(/[^0-9.-]/g, "")) || 0;
        const netK = Math.max(0, amtK - rechK);
        if (netK > 0) firstRealAmt = netK;
      }
      if (effTypeLower.includes("quarter")) intervalMonths = 3;
      else if (effTypeLower.includes("semi-annual") || effTypeLower.includes("semiannual") || effTypeLower.includes("half"))
        intervalMonths = 6;
      else if (effTypeLower.includes("annual") || effTypeLower.includes("year")) intervalMonths = 12;
      else if (effTypeLower.includes("bi-month") || effTypeLower.includes("bimonth")) intervalMonths = 2;
      else if (
        effMonthlyFee > 0 &&
        firstRealAmt > 0 &&
        (childDates.length < 2 || firstRealAmt / effMonthlyFee >= 2.85)
      ) {
        const multiples = [2, 3, 6, 12];
        for (let mi = 0; mi < multiples.length; mi++) {
          if (Math.abs(firstRealAmt / effMonthlyFee - multiples[mi]) <= 0.15) {
            intervalMonths = multiples[mi];
            break;
          }
        }
      }
      if (intervalMonths === 1 && childDates.length >= 2) {
        const sortedD = childDates.slice().sort((a, b) => a.getTime() - b.getTime());
        const d1 = sortedD[sortedD.length - 2];
        const d2 = sortedD[sortedD.length - 1];
        const calDiff = d2.getFullYear() * 12 + d2.getMonth() - (d1.getFullYear() * 12 + d1.getMonth());
        if (calDiff > 0) intervalMonths = calDiff;
      }
    }

    return {
      parentIdx,
      effectiveJobRev: effRev + effRech,
      effectiveJobStart: effStart,
      effectiveJobEnd: effEnd,
      isRetainer: isFixedRetainer,
      isVariableRetainer: parentIsVarRetainer,
      groupRows,
      firstUninvoicedChildIdx,
      firstUninvoicedChildAmt,
      childOffset,
      intervalMonths,
    };
  };

  // Pre-pass duplicate guard
  if (invoiceNoToFind) {
    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      if (!checkClientMatch_(row, clientIndex, sourceClient)) continue;
      for (let j = 1; j <= 3; j++) {
        const refHeader = `Inv ${j} ref`;
        const existingRef = String(row[headerMap[refHeader]] || "").toUpperCase().trim();
        if (existingRef === invoiceNoToFind) {
          return { row: i + 1, invSection: j, matchType: "Existing" };
        }
      }
    }
  }

  // Draft safeguard early exit when autoMatchDrafts === "No"
  if (
    evaluateDraftMatchPolicy_({
      invoiceData,
      autoMatchDrafts,
      candidate: { matchType: "Full", isExactClient: true, amountDiffPence: 0, jobHintBonus: 25, slotPriority: 3 },
    }).reason === "draft_disabled"
  ) {
    return null;
  }

  const knownCodes =
    knownCodesMap instanceof Map ? knownCodesMap : collectKnownProjectCodes_(confirmedData, headerMap);
  const consolidatedMap =
    consolidatedClientsMap instanceof Map
      ? consolidatedClientsMap
      : buildConsolidatedClientsMap_(
          confirmedData,
          headerMap,
          normalizeClientMatchText_,
          isPlaceholderInvoice_,
          normalizeInvoiceRef
        );

  // Invoice-level multi-job line guard (Whole mode only)
  const invLineGuard = evaluateMultiJobLineGuard_({
    invoiceData,
    confirmedData,
    headerMap,
    knownCodesMap: knownCodes,
    invoiceMethod,
    sourceAmountPence: sourceAmount,
    scoreClientMatchFn: scoreClientMatch_,
    normalizeTextFn: normalizeClientMatchText_,
  });
  if (invLineGuard.blocked) return null;

  // Pass 1 search (rank across all eligible rows rather than first-row-wins)
  const pass1Candidates = [];
  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
    if (clientMatch.score <= 0) continue;
    const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
    const ctx = resolveJobGroupContext_(i);
    const parentRow = confirmedData[ctx.parentIdx] || row;

    if (
      evaluateMultiJobLineGuard_({
        invoiceData,
        confirmedData,
        headerMap,
        knownCodesMap: knownCodes,
        invoiceMethod,
        candidateRow: parentRow,
        candidateParentIdx: ctx.parentIdx,
        sourceAmountPence: sourceAmount,
        scoreClientMatchFn: scoreClientMatch_,
        normalizeTextFn: normalizeClientMatchText_,
      }).blocked
    ) {
      continue;
    }

    if (
      shouldBlockConsolidatedClientAutoMatch_({
        consolidatedInfo: consolidatedMap.get(clientNormKey),
        invoiceData,
        candidateRow: parentRow,
        headerMap,
        invoiceMethod,
        normalizeTextFn: normalizeClientMatchText_,
      }).blocked
    ) {
      continue;
    }

    const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
    const { effectiveJobRev, effectiveJobStart, effectiveJobEnd, isRetainer, groupRows } = ctx;

    for (const checkAutoPass of [false, true]) {
      for (let j = 1; j <= 3; j++) {
        const amountHeader =
          j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
        const refHeader = `Inv ${j} ref`;
        const dateHeader = `Inv ${j} SEND date`;
        const targetAmountRaw = String(row[headerMap[amountHeader]] || "").replace(/,/g, "");
        const targetAmount = Math.round(parseFloat(targetAmountRaw) * 100);
        const targetRef = row[headerMap[refHeader]];
        const targetDateRaw = row[headerMap[dateHeader]];

        const isOccupied = !isCellEmpty_(targetRef) && targetRef !== 0;
        const isAutoPlaceholder = isPlaceholderInvoice_(targetRef);

        if (isOccupied && !isAutoPlaceholder) continue;
        if (checkAutoPass !== isAutoPlaceholder) continue;

        if (!Number.isNaN(targetAmount) && targetAmount !== 0) {
          if (isMatch(targetAmount, sourceAmount)) {
            if (isRetainer && j === 1 && ctx.firstUninvoicedChildIdx !== -1 && i > ctx.firstUninvoicedChildIdx) {
              if (isMatch(ctx.firstUninvoicedChildAmt, targetAmount)) continue;
            }
            if (effectiveJobRev > 0) {
              if (!checkCapacity_(row, headerMap, sourceAmount, j, effectiveJobRev, groupRows, i, isForeign)) continue;
            }
            const slotHasDate = !isCellEmpty_(targetDateRaw) && !Number.isNaN(new Date(targetDateRaw).getTime());
            const isFirstBlankRetainerChild = isRetainer && j === 1 && i === ctx.firstUninvoicedChildIdx;
            const checkRetainerFirstSlotWindow = (slotDate) => {
              if (!isFirstBlankRetainerChild || Number.isNaN(slotDate.getTime())) return false;
              const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
              const targetYm = slotDate.getFullYear() * 12 + slotDate.getMonth();
              const truePeriodYm =
                !Number.isNaN(effectiveJobStart.getTime()) && ctx.childOffset >= 0
                  ? effectiveJobStart.getFullYear() * 12 +
                  effectiveJobStart.getMonth() +
                  ctx.childOffset * ctx.intervalMonths
                  : targetYm;
              const minAllowedYm = Math.min(targetYm, truePeriodYm) - toleranceMonths;
              const maxAllowedYm = targetYm + Math.max(1, toleranceMonths);
              return sourceYm >= minAllowedYm && sourceYm <= maxAllowedYm;
            };

            const getSlotDateNote = () =>
              confirmedTab && headerMap[dateHeader] !== undefined
                ? confirmedTab.getNote(i + 1, headerMap[dateHeader] + 1) || ""
                : "";

            let slotMatched = false;
            if (isAutoPlaceholder) {
              const jobWindowOk = checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths);
              const slotDateObj = slotHasDate ? new Date(targetDateRaw) : null;
              const slotWindowOk =
                slotHasDate &&
                (checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                  checkRetainerFirstSlotWindow(slotDateObj) ||
                  checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths));
              if (jobWindowOk || slotWindowOk) slotMatched = true;
            } else if (slotHasDate) {
              const slotDateObj = new Date(targetDateRaw);
              if (
                checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                checkRetainerFirstSlotWindow(slotDateObj) ||
                checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths)
              ) {
                slotMatched = true;
              }
            } else {
              if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
                slotMatched = true;
              }
            }

            if (slotMatched) {
              const candidate = {
                row: i + 1,
                invSection: j,
                matchType: "Full",
                clientScore: clientMatch.score,
                isExactClient: clientMatch.isExact,
                clientNormKey,
                jobHintBonus,
                slotPriority: isAutoPlaceholder ? 2 : 3,
                parentRowIdx: ctx.parentIdx,
                dateDiffDays: computeSlotDateDiffDays_(sourceDate, targetDateRaw, effectiveJobStart, effectiveJobEnd),
                amountDiffPence: Math.abs(targetAmount - sourceAmount),
                rowOrder: i,
                slotOrder: j,
              };
              if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
                pass1Candidates.push(candidate);
              }
            }
          }
        }
      }
    }

    if (!isRetainer) {
      const emptySlot = findNextEmptySlot_(row, headerMap);
      if (emptySlot !== -1 && effectiveJobRev > 0) {
        if (!checkCapacity_(row, headerMap, sourceAmount, emptySlot, effectiveJobRev, groupRows, i, isForeign)) {
          continue;
        }
        const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, groupRows) * 100);
        const remaining = effectiveJobRev - usedAmt;
        const matchesRev = isMatch(effectiveJobRev, sourceAmount);
        const matchesRem = isMatch(remaining, sourceAmount);
        if (matchesRev || matchesRem) {
          if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
            const emptyDateHeader = `Inv ${emptySlot} SEND date`;
            const amountDiffPence = Math.min(
              matchesRev ? Math.abs(effectiveJobRev - sourceAmount) : Infinity,
              matchesRem ? Math.abs(remaining - sourceAmount) : Infinity
            );
            const candidate = {
              row: i + 1,
              invSection: emptySlot,
              matchType: "Full",
              clientScore: clientMatch.score,
              isExactClient: clientMatch.isExact,
              clientNormKey,
              jobHintBonus,
              slotPriority: 1,
              parentRowIdx: ctx.parentIdx,
              dateDiffDays: computeSlotDateDiffDays_(
                sourceDate,
                row[headerMap[emptyDateHeader]],
                effectiveJobStart,
                effectiveJobEnd
              ),
              amountDiffPence,
              rowOrder: i,
              slotOrder: emptySlot,
            };
            if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
              pass1Candidates.push(candidate);
            }
          }
        }
      }
    }
  }

  const bestPass1 = selectBestSlotCandidate_(pass1Candidates);
  if (bestPass1) return bestPass1;

  // Pass 1C: Variable Retainer Auto-match
  if (sourceAmount > 0 && !isForeign) {
    const varCandidates = [];
    let competingOpenJobsCount = 0;
    const invLineTexts = Array.isArray(invoiceData.lineItems)
      ? invoiceData.lineItems.map((li) => String(li?.description ?? li?.d ?? "").trim()).filter(Boolean)
      : [];
    const invDescLower = [String(invoiceData.job || "").trim(), ...invLineTexts]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const invRefLower = String(invoiceData.invoiceNo || "").trim().toLowerCase();
    const codeIdx = headerMap["Project code"];
    const ref1HeaderIdx = headerMap["Inv 1 ref"];

    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
      if (clientMatch.score <= 0) continue;
      const ctx = resolveJobGroupContext_(i);
      if (ctx.parentIdx !== i) continue;
      if (Number.isNaN(ctx.effectiveJobStart.getTime()) || Number.isNaN(ctx.effectiveJobEnd.getTime())) continue;
      if (!checkJobDateWindow_(sourceDate, ctx.effectiveJobStart, ctx.effectiveJobEnd, toleranceMonths)) continue;

      if (ctx.isVariableRetainer) {
        const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
        if (
          evaluateMultiJobLineGuard_({
            invoiceData,
            confirmedData,
            headerMap,
            knownCodesMap: knownCodes,
            invoiceMethod,
            candidateRow: row,
            candidateParentIdx: ctx.parentIdx,
            sourceAmountPence: sourceAmount,
            scoreClientMatchFn: scoreClientMatch_,
            normalizeTextFn: normalizeClientMatchText_,
          }).blocked
        ) {
          continue;
        }
        if (
          shouldBlockConsolidatedClientAutoMatch_({
            consolidatedInfo: consolidatedMap.get(clientNormKey),
            invoiceData,
            candidateRow: row,
            headerMap,
            invoiceMethod,
            normalizeTextFn: normalizeClientMatchText_,
          }).blocked
        ) {
          continue;
        }
        const s1Ref = ref1HeaderIdx !== undefined ? row[ref1HeaderIdx] : null;
        const s1Occupied = !isCellEmpty_(s1Ref) && s1Ref !== 0 && !isPlaceholderInvoice_(s1Ref);
        if (!s1Occupied) {
          const meta = parseVariableRetainerTag_(row[30]);
          const seriesLower = meta && meta.series ? String(meta.series).trim().toLowerCase() : "";
          const projCodeLower =
            codeIdx !== undefined && row[codeIdx] ? String(row[codeIdx]).trim().toLowerCase() : "";
          const explicitTextMatch =
            (seriesLower.length >= 3 && (invDescLower.includes(seriesLower) || invRefLower.includes(seriesLower))) ||
            (projCodeLower.length >= 2 && (invDescLower.includes(projCodeLower) || invRefLower.includes(projCodeLower)));
          varCandidates.push({ rowIdx: i, explicitTextMatch, isExactClient: clientMatch.isExact });
        }
      } else if (ctx.isRetainer) {
        if (ctx.firstUninvoicedChildIdx !== -1) competingOpenJobsCount++;
      } else {
        const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, ctx.groupRows) * 100);
        if (ctx.effectiveJobRev - usedAmt > 500) competingOpenJobsCount++;
      }
    }

    const explicitMatches = varCandidates.filter((c) => c.explicitTextMatch);
    let chosenVar = null;
    if (explicitMatches.length === 1) chosenVar = explicitMatches[0];
    else if (varCandidates.length === 1 && competingOpenJobsCount === 0) chosenVar = varCandidates[0];

    if (
      chosenVar &&
      evaluateDraftMatchPolicy_({
        invoiceData,
        autoMatchDrafts,
        candidate: {
          matchType: "VariableRetainerAuto",
          isExactClient: chosenVar.isExactClient,
          amountDiffPence: 0,
          jobHintBonus: chosenVar.explicitTextMatch ? 25 : 0,
          slotPriority: 2,
        },
      }).allowed
    ) {
      return {
        row: chosenVar.rowIdx + 1,
        invSection: 1,
        matchType: "VariableRetainerAuto",
        updateRevenueTo: Math.round((sourceAmount / 100) * 100) / 100,
      };
    }
  }

  // Pass 2: Split Match Search (ranked with ambiguity guard)
  if (String(allowSplitMatch).trim().toLowerCase() === "yes") {
    const pass2Candidates = [];
    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
      if (clientMatch.score <= 0) continue;
      const ctx = resolveJobGroupContext_(i);
      if (ctx.isRetainer) continue;

      const emptySlot = findNextEmptySlot_(row, headerMap);
      if (emptySlot === -1) continue;

      const { effectiveJobRev: jobRev, effectiveJobStart: jobStart, effectiveJobEnd: jobEnd, groupRows } = ctx;
      if (jobRev === 0) continue;
      if (!checkCapacity_(row, headerMap, sourceAmount, emptySlot, jobRev, groupRows, i, isForeign)) continue;

      const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, groupRows) * 100);
      const remaining = jobRev - usedAmt;
      if (!checkJobDateWindow_(sourceDate, jobStart, jobEnd, toleranceMonths)) continue;

      const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
      const parentRow = confirmedData[ctx.parentIdx] || row;

      if (
        evaluateMultiJobLineGuard_({
          invoiceData,
          confirmedData,
          headerMap,
          knownCodesMap: knownCodes,
          invoiceMethod,
          candidateRow: parentRow,
          candidateParentIdx: ctx.parentIdx,
          sourceAmountPence: sourceAmount,
          scoreClientMatchFn: scoreClientMatch_,
          normalizeTextFn: normalizeClientMatchText_,
        }).blocked
      ) {
        continue;
      }

      if (
        shouldBlockConsolidatedClientAutoMatch_({
          consolidatedInfo: consolidatedMap.get(clientNormKey),
          invoiceData,
          candidateRow: parentRow,
          headerMap,
          invoiceMethod,
          normalizeTextFn: normalizeClientMatchText_,
        }).blocked
      ) {
        continue;
      }

      const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
      const slotDateHeader = `Inv ${emptySlot} SEND date`;
      const dateDiffDays = computeSlotDateDiffDays_(sourceDate, row[headerMap[slotDateHeader]], jobStart, jobEnd);

      const fractionSpecs = [
        { type: "Half", ratio: 0.5, slotPriority: 3 },
        { type: "Third", ratio: 1 / 3, slotPriority: 2 },
        { type: "Quarter", ratio: 0.25, slotPriority: 1 },
        { type: "ThreeQuarter", ratio: 0.75, slotPriority: 1 },
      ];

      for (const spec of fractionSpecs) {
        const revMatch = isMatch(jobRev * spec.ratio, sourceAmount);
        const remMatch = isMatch(remaining * spec.ratio, sourceAmount);
        if (revMatch || remMatch) {
          const amountDiffPence = Math.min(
            revMatch ? Math.abs(Math.round(jobRev * spec.ratio) - sourceAmount) : Infinity,
            remMatch ? Math.abs(Math.round(remaining * spec.ratio) - sourceAmount) : Infinity
          );
          const candidate = {
            row: i + 1,
            invSection: emptySlot,
            matchType: spec.type,
            clientScore: clientMatch.score,
            isExactClient: clientMatch.isExact,
            clientNormKey,
            jobHintBonus,
            slotPriority: spec.slotPriority,
            parentRowIdx: ctx.parentIdx,
            dateDiffDays,
            amountDiffPence,
            rowOrder: i,
            slotOrder: emptySlot,
          };
          if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
            pass2Candidates.push(candidate);
          }
          break;
        }
      }
    }
    const bestPass2 = selectBestSlotCandidate_(pass2Candidates);
    if (bestPass2) return bestPass2;
  }

  return null;
}

function stageClientNameUpdateForBlock_(
  confirmedData,
  confirmedHeaderMap,
  startRowNumber,
  oldClient,
  newClient,
  jobName,
  changeLog,
  textChanges,
  invClientByRef = null
) {
  const clientCol = confirmedHeaderMap["Client"];
  const jobCol = confirmedHeaderMap["Job name"];
  if (clientCol === undefined || jobCol === undefined) return;

  const rowsInBlock = [startRowNumber];
  const startIdx = startRowNumber - 1;
  const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");
  const normalizedOldClient = fuzzy(oldClient);
  const normalizedJob = fuzzy(jobName);

  for (let i = startIdx - 1; i >= 0; i--) {
    if (fuzzy(confirmedData[i][clientCol]) !== normalizedOldClient || fuzzy(confirmedData[i][jobCol]) !== normalizedJob) {
      break;
    }
    rowsInBlock.push(i + 1);
  }
  for (let i = startIdx + 1; i < confirmedData.length; i++) {
    if (fuzzy(confirmedData[i][clientCol]) !== normalizedOldClient || fuzzy(confirmedData[i][jobCol]) !== normalizedJob) {
      break;
    }
    rowsInBlock.push(i + 1);
  }

  if (invClientByRef && invClientByRef.size > 0) {
    const distinctInvoiceClients = new Set();
    rowsInBlock.forEach((rowNum) => {
      const rData = confirmedData[rowNum - 1];
      for (let s = 1; s <= 3; s++) {
        const refCol = confirmedHeaderMap[`Inv ${s} ref`];
        if (refCol === undefined) continue;
        const refNorm = normalizeInvoiceRef(rData[refCol]);
        if (refNorm && !isPlaceholderInvoice_(refNorm) && invClientByRef.has(refNorm)) {
          distinctInvoiceClients.add(fuzzy(invClientByRef.get(refNorm)));
        }
      }
    });
    if (distinctInvoiceClients.size > 1) return;
  }

  rowsInBlock.forEach((rowNum) => {
    changeLog.push({ row: rowNum, col: clientCol + 1, value: newClient });
    confirmedData[rowNum - 1][clientCol] = newClient;
    if (rowNum === startRowNumber && textChanges) {
      textChanges.push(`Client (Block Update): '${oldClient}' -> '${newClient}'`);
    }
  });
}

function updateInvoiceSlot_(confirmedData, changeLog, row, invSection, invoiceData, headerMap, invClientByRef = null) {
  if (isCellEmpty_(invoiceData.invoiceNo)) {
    throw new Error(`The invoice number for the entry in row ${invoiceData.sourceRow} of the 'InvComp' sheet is missing.`);
  }
  const sentDate = new Date(invoiceData.sentDate);
  const paidOnDate = new Date(invoiceData.fullyPaidOn);
  let daysToPay = 30;
  if (
    String(invoiceData.status).toUpperCase() === "PAID" &&
    !Number.isNaN(sentDate.getTime()) &&
    !Number.isNaN(paidOnDate.getTime())
  ) {
    daysToPay = calculateDaysBetween_(sentDate, paidOnDate);
  }

  const rowIndex = row - 1;
  const amountHeader =
    invSection === 1
      ? "Project invoice 1 / monthly retainer (excl VAT)"
      : `Project invoice ${invSection} (excl VAT)`;
  const refHeader = `Inv ${invSection} ref`;
  const sendDateHeader = `Inv ${invSection} SEND date`;
  const daysToPayHeader = `Inv ${invSection} days to pay`;
  const statusHeader = `Inv ${invSection} status`;

  const currentClient = confirmedData[rowIndex][headerMap["Client"]];
  const newClient = invoiceData.client;
  const jobName = confirmedData[rowIndex][headerMap["Job name"]];

  if (newClient && String(currentClient) !== String(newClient)) {
    stageClientNameUpdateForBlock_(
      confirmedData,
      headerMap,
      row,
      currentClient,
      newClient,
      jobName,
      changeLog,
      null,
      invClientByRef
    );
  }

  const currentAmountRaw = confirmedData[rowIndex][headerMap[amountHeader]];
  const currentAmount = parseFloat(currentAmountRaw) || 0;
  const newAmountRaw = String(invoiceData.totalExclVat).replace(/,/g, "");
  const newAmount = parseFloat(newAmountRaw);
  const isTargetBlank =
    currentAmountRaw === "" || currentAmountRaw === null || currentAmountRaw === undefined;
  if (Math.abs(currentAmount - newAmount) > 0.005 || (newAmount === 0 && isTargetBlank)) {
    confirmedData[rowIndex][headerMap[amountHeader]] = invoiceData.totalExclVat;
    changeLog.push({
      row,
      col: headerMap[amountHeader] + 1,
      value: invoiceData.totalExclVat,
    });
  }

  const currentRef = confirmedData[rowIndex][headerMap[refHeader]];
  const isTargetEmpty = isCellEmpty_(currentRef) || currentRef === 0;
  const isManualRef = isPlaceholderInvoice_(currentRef);
  if (isTargetEmpty || isManualRef) {
    confirmedData[rowIndex][headerMap[refHeader]] = String(invoiceData.invoiceNo);
    changeLog.push({
      row,
      col: headerMap[refHeader] + 1,
      value: String(invoiceData.invoiceNo),
      isRef: true,
    });
  }

  const currentSheetDateRaw = confirmedData[rowIndex][headerMap[sendDateHeader]];
  const formattedNewDate = formatGasDate(sentDate, "Europe/London", "dd/MM/yyyy");
  let formattedOldDate = "";
  if (currentSheetDateRaw instanceof Date) {
    formattedOldDate = formatGasDate(currentSheetDateRaw, "Europe/London", "dd/MM/yyyy");
  } else if (currentSheetDateRaw) {
    const parsedDate = new Date(currentSheetDateRaw);
    if (!Number.isNaN(parsedDate.getTime())) {
      formattedOldDate = formatGasDate(parsedDate, "Europe/London", "dd/MM/yyyy");
    }
  }
  if (formattedNewDate !== formattedOldDate) {
    confirmedData[rowIndex][headerMap[sendDateHeader]] = formattedNewDate;
    changeLog.push({
      row,
      col: headerMap[sendDateHeader] + 1,
      value: formattedNewDate,
    });
  }

  const isPaid = String(invoiceData.status).toUpperCase() === "PAID";
  const rawCurrentDays = confirmedData[rowIndex][headerMap[daysToPayHeader]];
  const currentDays = rawCurrentDays instanceof Date ? safeParseDays_(rawCurrentDays) : rawCurrentDays;
  if (isPaid || isCellEmpty_(currentDays) || currentDays === 0) {
    if (currentDays !== daysToPay) {
      confirmedData[rowIndex][headerMap[daysToPayHeader]] = daysToPay;
      changeLog.push({
        row,
        col: headerMap[daysToPayHeader] + 1,
        value: daysToPay,
      });
    }
  }

  const currentStatus = confirmedData[rowIndex][headerMap[statusHeader]];
  if (String(currentStatus) !== String(invoiceData.status)) {
    confirmedData[rowIndex][headerMap[statusHeader]] = invoiceData.status;
    changeLog.push({
      row,
      col: headerMap[statusHeader] + 1,
      value: invoiceData.status,
    });
  }
}

function appendNewJobRow_(sourceRow, sourceHeaderMap, confirmedData, confirmedHeaderMap, changeLog) {
  const client = sourceRow[sourceHeaderMap["Client"]];
  const jobName = sourceRow[sourceHeaderMap["Job"]];
  const totalExclVat = sourceRow[sourceHeaderMap["Total excl VAT"]];
  const sentDateRaw = sourceRow[sourceHeaderMap["Sent date"]];
  const vatIncluded = sourceRow[sourceHeaderMap["VAT included"]];
  const sentDate = new Date(sentDateRaw);
  let startDateStr = "";
  let endDateStr = "";
  if (!Number.isNaN(sentDate.getTime())) {
    const startDate = new Date(sentDate.getFullYear(), sentDate.getMonth(), 1);
    const endDate = new Date(sentDate.getFullYear(), sentDate.getMonth() + 1, 0);
    startDateStr = formatGasDate(startDate, "Europe/London", "dd/MM/yyyy");
    endDateStr = formatGasDate(endDate, "Europe/London", "dd/MM/yyyy");
  }

  let lastRowWithContent = 0;
  for (let i = 1; i < confirmedData.length; i++) {
    const rowSlice = confirmedData[i].slice(0, 39);
    if (!rowSlice.every(isCellEmpty_)) {
      lastRowWithContent = i;
    }
  }

  const newRowIndex = Math.max(2, lastRowWithContent + 1);
  const newRowNumber = newRowIndex + 1;
  const newRowData = new Array(confirmedData[0].length).fill("");
  if (confirmedHeaderMap["Client"] !== undefined) newRowData[confirmedHeaderMap["Client"]] = client;
  if (confirmedHeaderMap["Job name"] !== undefined) newRowData[confirmedHeaderMap["Job name"]] = jobName;
  if (confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"] !== undefined) {
    newRowData[confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"]] = totalExclVat;
  }
  if (confirmedHeaderMap["Direct costs (Proj total / Ongoing pm) - excl VAT"] !== undefined) {
    newRowData[confirmedHeaderMap["Direct costs (Proj total / Ongoing pm) - excl VAT"]] = 0;
  }
  const vatValue = parseFloat(vatIncluded);
  const vatStr = !Number.isNaN(vatValue) && vatValue !== 0 ? "Yes" : "No";
  if (confirmedHeaderMap["VAT?"] !== undefined) newRowData[confirmedHeaderMap["VAT?"]] = vatStr;
  if (confirmedHeaderMap["Project / retainer"] !== undefined) newRowData[confirmedHeaderMap["Project / retainer"]] = "Project";
  if (confirmedHeaderMap["Start date"] !== undefined) newRowData[confirmedHeaderMap["Start date"]] = startDateStr;
  if (confirmedHeaderMap["End date"] !== undefined) newRowData[confirmedHeaderMap["End date"]] = endDateStr;

  if (newRowIndex < confirmedData.length) confirmedData[newRowIndex] = newRowData;
  else confirmedData.push(newRowData);

  const columnsToSet = [
    "Client",
    "Job name",
    "Revenue (Proj total / Ongoing pm) - excl VAT",
    "Direct costs (Proj total / Ongoing pm) - excl VAT",
    "VAT?",
    "Project / retainer",
    "Start date",
    "End date",
  ];
  columnsToSet.forEach((header) => {
    const colIndex = confirmedHeaderMap[header];
    if (colIndex !== undefined) {
      changeLog.push({ row: newRowNumber, col: colIndex + 1, value: newRowData[colIndex] });
    }
  });

  const invoiceData = {
    invoiceNo: sourceRow[sourceHeaderMap["Invoice no"]],
    totalExclVat,
    sentDate,
    fullyPaidOn: new Date(sourceRow[sourceHeaderMap["Fully paid on"]]),
    status: sourceRow[sourceHeaderMap["Status"]],
    sourceRow: 0,
  };
  updateInvoiceSlot_(confirmedData, changeLog, newRowNumber, 1, invoiceData, confirmedHeaderMap);
  return newRowIndex;
}

function stageChangesForRow_(
  sourceRow,
  sourceHeaderMap,
  targetRowData,
  targetHeaderMap,
  targetRowNumber,
  invSection,
  changeLog,
  skipAmount = false,
  confirmedData = null,
  allowSplitDaysUpdate = false,
  invClientByRef = null
) {
  const textChanges = [];
  const newClient = sourceRow[sourceHeaderMap["Client"]];
  const oldClient = targetRowData[targetHeaderMap["Client"]];
  const jobName = targetRowData[targetHeaderMap["Job name"]];

  if (newClient && String(oldClient) !== String(newClient)) {
    if (confirmedData) {
      stageClientNameUpdateForBlock_(
        confirmedData,
        targetHeaderMap,
        targetRowNumber,
        oldClient,
        newClient,
        jobName,
        changeLog,
        textChanges,
        invClientByRef
      );
    } else {
      changeLog.push({ row: targetRowNumber, col: targetHeaderMap["Client"] + 1, value: newClient });
      textChanges.push(`Client: '${oldClient}' -> '${newClient}'`);
    }
  }

  const statusHeader = `Inv ${invSection} status`;
  const currentStatusVal = String(targetRowData[targetHeaderMap[statusHeader]] || "").trim();
  const isCurrentPartPaid = currentStatusVal.toLowerCase().includes("part-paid");

  if (!skipAmount && !isCurrentPartPaid) {
    const amountHeader =
      invSection === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${invSection} (excl VAT)`;
    const newTotal = sourceRow[sourceHeaderMap["Total excl VAT"]];
    const amountCol = targetHeaderMap[amountHeader];
    const currentTotalRaw = targetRowData[amountCol];
    const newAmt = parseFloat(String(newTotal).replace(/,/g, "")) || 0;
    const curAmt = parseFloat(String(currentTotalRaw).replace(/,/g, "")) || 0;
    const isTargetBlank = currentTotalRaw === "" || currentTotalRaw === null || currentTotalRaw === undefined;
    if (Math.abs(newAmt - curAmt) > 0.005 || (newAmt === 0 && isTargetBlank)) {
      changeLog.push({ row: targetRowNumber, col: amountCol + 1, value: newTotal });
      textChanges.push(`Amount: ${currentTotalRaw} -> ${newTotal}`);
    }
  }

  const sendDateHeader = `Inv ${invSection} SEND date`;
  const daysToPayHeader = `Inv ${invSection} days to pay`;
  const newSentDate = new Date(sourceRow[sourceHeaderMap["Sent date"]]);
  const sentDateCol = targetHeaderMap[sendDateHeader];

  let oldSentDate = null;
  const rawOldDate = targetRowData[sentDateCol];
  if (rawOldDate instanceof Date) {
    oldSentDate = rawOldDate;
  } else if (typeof rawOldDate === "number" && rawOldDate > 20000) {
    oldSentDate = new Date(EPOCH_1899_MS + Math.round(rawOldDate * 86400000));
  } else if (rawOldDate) {
    oldSentDate = new Date(rawOldDate);
  }

  if (!Number.isNaN(newSentDate.getTime()) && (!oldSentDate || newSentDate.getTime() !== oldSentDate.getTime())) {
    const newDateStr = formatGasDate(newSentDate, "Europe/London", "dd/MM/yyyy");
    const oldDateStr =
      !oldSentDate || Number.isNaN(oldSentDate.getTime())
        ? "Blank"
        : formatGasDate(oldSentDate, "Europe/London", "dd/MM/yyyy");
    if (newDateStr !== oldDateStr) {
      changeLog.push({ row: targetRowNumber, col: sentDateCol + 1, value: newDateStr });
      textChanges.push(`Send Date: ${oldDateStr} -> ${newDateStr}`);
    }
  }

  const fullyPaidOn = new Date(sourceRow[sourceHeaderMap["Fully paid on"]]);
  const daysToPayCol = targetHeaderMap[daysToPayHeader];
  const currentDaysVal = parseInt(targetRowData[daysToPayCol], 10);
  const hasExistingDays = !Number.isNaN(currentDaysVal) && currentDaysVal > 0;
  const isPrimaryPartPaidTranche = isCurrentPartPaid && !currentStatusVal.toLowerCase().includes("balance");
  const shouldSkipDaysUpdate =
    (isPrimaryPartPaidTranche && hasExistingDays) || (skipAmount && hasExistingDays && !allowSplitDaysUpdate);

  if (!shouldSkipDaysUpdate && !Number.isNaN(newSentDate.getTime()) && !Number.isNaN(fullyPaidOn.getTime())) {
    const newDaysToPay = calculateDaysBetween_(newSentDate, fullyPaidOn);
    if (newDaysToPay != targetRowData[daysToPayCol]) {
      changeLog.push({ row: targetRowNumber, col: daysToPayCol + 1, value: newDaysToPay });
      textChanges.push(`Days to Pay: ${targetRowData[daysToPayCol] || 0} -> ${newDaysToPay}`);
    }
  }

  const newStatus = sourceRow[sourceHeaderMap["Status"]];
  const statusCol = targetHeaderMap[statusHeader];
  const isNewStatusGeneric = ["sent", "draft"].includes(String(newStatus || "").trim().toLowerCase());
  if (newStatus && newStatus !== targetRowData[statusCol] && !(isCurrentPartPaid && isNewStatusGeneric)) {
    changeLog.push({ row: targetRowNumber, col: statusCol + 1, value: newStatus });
    textChanges.push(`Status: '${targetRowData[statusCol] || "Blank"}' -> '${newStatus}'`);
  }

  const invoiceNo = normalizeInvoiceRef(sourceRow[sourceHeaderMap["Invoice no"]]);
  const refHeader = `Inv ${invSection} ref`;
  const refCol = targetHeaderMap[refHeader];
  if (invoiceNo && String(invoiceNo) !== String(targetRowData[refCol])) {
    changeLog.push({ row: targetRowNumber, col: refCol + 1, value: String(invoiceNo), isRef: true });
    textChanges.push(`Ref: ${targetRowData[refCol]} -> ${invoiceNo}`);
  }

  return textChanges;
}

function applyPushChanges_(confirmedTab, changeLog, nowDate = new Date()) {
  if (!changeLog || changeLog.length === 0) return;
  const notesToSet = [];
  for (const ch of changeLog) {
    confirmedTab.setCell(ch.row, ch.col, ch.value, { isRef: Boolean(ch.isRef) });
    if (ch.note) {
      notesToSet.push({ row: ch.row, col: ch.col, note: ch.note });
    }
  }
  for (const item of notesToSet) {
    confirmedTab.prependTimestampedNote(item.row, item.col, item.note, nowDate);
  }
}

export function evaluatePushInvDetailsToConfirmed_({
  invCompTab,
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  invoiceMetaLookup = null,
  invoiceMethod = "Whole",
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
} = {}) {
  const logs = [];
  try {
    if (!invCompTab) return { count: 0, processedInvoices: [], logs: [] };
    const invCompData = invCompTab.getValues();
    let missingJobMode = "None";
    let monthTolerance = 0;
    let allowSplitMatch = "No";
    if (alertTab) {
      missingJobMode = getTabCellValue_(alertTab, "D39") || "None";
      monthTolerance = getTabCellValue_(alertTab, "F39") || 0;
      allowSplitMatch = getTabCellValue_(alertTab, "H39") || "No";
    }
    const primaryCurrency = getKeyInfoCellValue_(keyInfoTab, "B17", true);
    getKeyInfoCellValue_(keyInfoTab, "X28", true);

    if (!confirmedTab) {
      return { count: 0, processedInvoices: [], logs: ["Error: Cannot read properties of null (reading 'getDataRange')"] };
    }
    const confirmedData = confirmedTab.getValues();

    const headerRowIndex = 5;
    const invCompHeaders = invCompData[headerRowIndex - 1] || [];
    const currencyColIndex = invCompHeaders.map((h) => String(h ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
    if (currencyColIndex === -1) return { count: 0, processedInvoices: [], logs: ["Error: 'Currency' header missing"] };

    const invCompHeaderMap = buildSectionedHeaderMap_(invCompHeaders, currencyColIndex);
    const confirmedHeaderMap = getHeaderMap_(confirmedData[0]);

    if (!validatePushHeaders_(invCompHeaderMap, confirmedHeaderMap)) {
      return { count: 0, processedInvoices: [], logs: ["Header validation failed"] };
    }

    const pushColumn = invCompHeaderMap["Push?"];
    const missingInvoiceCol = invCompHeaderMap["Missing invoice?"];
    const dupFlagColumn = invCompHeaderMap["Duplicate inv no ?"];
    const changeLog = [];
    const checkboxesToClear = [];
    const invoiceMap = buildInvoiceLocationMap_(confirmedData, confirmedHeaderMap);
    const invClientByRef = new Map();
    const invCompInvCol = invCompHeaderMap["Invoice no"];
    const invCompClientCol = invCompHeaderMap["Client"];
    if (invCompInvCol !== undefined && invCompClientCol !== undefined) {
      for (let rIdx = headerRowIndex; rIdx < invCompData.length; rIdx++) {
        const compRow = invCompData[rIdx];
        const compRef = normalizeInvoiceRef(compRow[invCompInvCol]);
        const compClient = String(compRow[invCompClientCol] || "").trim();
        if (compRef && compClient && !isPlaceholderInvoice_(compRef) && !invClientByRef.has(compRef)) {
          invClientByRef.set(compRef, compClient);
        }
      }
    }

    const processedInvoices = new Set();
    let actualUpdatedInvoiceCount = 0;
    let knownCodesMap = collectKnownProjectCodes_(confirmedData, confirmedHeaderMap);
    let consolidatedClientsMap = buildConsolidatedClientsMap_(
      confirmedData,
      confirmedHeaderMap,
      normalizeClientMatchText_,
      isPlaceholderInvoice_,
      normalizeInvoiceRef
    );

    for (let i = headerRowIndex; i < invCompData.length; i++) {
      const row = invCompData[i];
      if (row[pushColumn] === true) {
        const rowNumber = i + 1;
        checkboxesToClear.push({ row1: rowNumber, col1: pushColumn + 1 });
        const invoiceNoRaw = row[invCompHeaderMap["Invoice no"]];
        const invoiceNo = normalizeInvoiceRef(invoiceNoRaw);
        if (!invoiceNo || processedInvoices.has(invoiceNo)) continue;
        let updateOccurred = false;

        const isMissing = missingInvoiceCol !== undefined && row[missingInvoiceCol] === 1;
        if (isMissing) {
          if (missingJobMode === "None") continue;
          let matchFound = false;

          if (missingJobMode === "Look for slot" || missingJobMode === "Look then create") {
            const invoiceData = getInvoiceDataFromRow_(i + 1, invCompData);
            const metaHit = invoiceMetaLookup?.find?.(invoiceData.invoiceNo, {
              sentDate: invoiceData.sentDate,
              subTotal: invoiceData.totalExclVat,
              client: invoiceData.client,
            });
            if (metaHit) {
              invoiceData.lineItems = metaHit.lineItems || [];
              invoiceData.rechargedAmount = metaHit.rechargedAmount || 0;
              invoiceData.rawStatus = metaHit.rawStatus || "";
            }
            const match = findSlotWithTolerance_(
              invoiceData,
              confirmedData,
              confirmedHeaderMap,
              monthTolerance,
              allowSplitMatch,
              primaryCurrency,
              confirmedTab,
              {
                invoiceMethod,
                autoMatchDrafts,
                knownCodesMap,
                consolidatedClientsMap,
              }
            );
            if (match) {
              const logStart = changeLog.length;
              const refHeader = `Inv ${match.invSection} ref`;
              const currentRef = String(confirmedData[match.row - 1][confirmedHeaderMap[refHeader]] || "")
                .trim()
                .toUpperCase();
              const targetRef = String(invoiceData.invoiceNo).trim().toUpperCase();
              const isUpdate = currentRef === targetRef;
              const actionType = isUpdate ? "Updated" : "Matched";

              updateInvoiceSlot_(
                confirmedData,
                changeLog,
                match.row,
                match.invSection,
                invoiceData,
                confirmedHeaderMap,
                invClientByRef
              );

              if (match.matchType === "VariableRetainerAuto" && match.updateRevenueTo > 0) {
                const revCol = confirmedHeaderMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
                if (revCol !== undefined) {
                  const existingFormula = confirmedTab.getFormula(match.row, revCol + 1);
                  if (!existingFormula) {
                    const prevRev = parseFloat(String(confirmedData[match.row - 1][revCol] || "").replace(/,/g, "")) || 0;
                    if (Math.abs(prevRev - match.updateRevenueTo) > 0.01) {
                      changeLog.push({
                        row: match.row,
                        col: revCol + 1,
                        value: match.updateRevenueTo,
                        note: `Auto-updated Variable Retainer actual fee from invoice ${invoiceData.invoiceNo}`,
                      });
                      confirmedData[match.row - 1][revCol] = match.updateRevenueTo;
                    }
                  } else {
                    logs.push(
                      `[Confirmed] Variable Retainer Invoice ${invoiceData.invoiceNo}: Skipped updating Revenue at Row ${match.row} because Col AG contains formula ${existingFormula}`
                    );
                  }
                }
              }

              if (changeLog.length > logStart) {
                updateOccurred = true;
                const clientName = confirmedData[match.row - 1][confirmedHeaderMap["Client"]];
                const jobName = confirmedData[match.row - 1][confirmedHeaderMap["Job name"]];
                const changes = changeLog
                  .slice(logStart)
                  .map((c) => {
                    if (c.note && c.note.includes("Auto-corrected")) return c.note.split("Auto-corrected ")[1];
                    if (c.note && c.note.includes("Updated actual")) return c.note;
                    if (c.note && c.note.includes("Variable Retainer actual fee")) return c.note;
                    return null;
                  })
                  .filter(Boolean);

                const prefixLabel =
                  match.matchType === "VariableRetainerAuto"
                    ? "Auto-matched Variable Retainer Invoice"
                    : `${actionType} Invoice`;
                let logMsg = `[Confirmed] ${prefixLabel} ${invoiceData.invoiceNo}: Row ${match.row}, ${clientName} | ${jobName}, Slot ${match.invSection}`;
                if (changes.length > 0) logMsg += ` - ${changes.join(", ")}`;
                logs.push(logMsg);
              }
              matchFound = true;
            }
          }

          if (missingJobMode === "Create new job" || (missingJobMode === "Look then create" && !matchFound)) {
            try {
              const newRowIndex = appendNewJobRow_(
                row,
                invCompHeaderMap,
                confirmedData,
                confirmedHeaderMap,
                changeLog
              );
              if (newRowIndex > 0) {
                updateOccurred = true;
                knownCodesMap = collectKnownProjectCodes_(confirmedData, confirmedHeaderMap);
                consolidatedClientsMap = buildConsolidatedClientsMap_(
                  confirmedData,
                  confirmedHeaderMap,
                  normalizeClientMatchText_,
                  isPlaceholderInvoice_,
                  normalizeInvoiceRef
                );
                const invoiceData = getInvoiceDataFromRow_(i + 1, invCompData);
                logs.push(
                  `[Confirmed] Created new job for Invoice ${invoiceData.invoiceNo}: ${invoiceData.client} | ${invoiceData.job}`
                );
              }
            } catch (err) {
              logs.push(`Error creating job for Invoice ${invoiceNo}: ${err.message}`);
            }
          }

          if (updateOccurred) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
          }
          continue;
        }

        const mismatchColumns = [
          "Client mismatch",
          "Inv amt mismatch?",
          "Sent date mismatch?",
          "Duplicate inv no ?",
          "Fully paid on mismatch?",
          "Status mismatch?",
        ];
        const hasMismatch = mismatchColumns.some((header) => row[invCompHeaderMap[header]] === 1);
        if (!hasMismatch) continue;

        const locations = invoiceMap[invoiceNo];
        if (!locations || locations.length === 0) continue;

        const logStartLen = changeLog.length;
        const isMarkedDuplicate = dupFlagColumn !== undefined && row[dupFlagColumn] === 1;
        const isSplitInvoice = locations.length > 1 || isMarkedDuplicate;

        const specificChanges = [];
        if (isSplitInvoice) {
          const allowDaysUpdateSet = new Set();
          const newSentDate = new Date(row[invCompHeaderMap["Sent date"]]);
          const fullyPaidOn = new Date(row[invCompHeaderMap["Fully paid on"]]);
          if (!Number.isNaN(newSentDate.getTime()) && !Number.isNaN(fullyPaidOn.getTime())) {
            const targetDays = calculateDaysBetween_(newSentDate, fullyPaidOn);
            const anySlotMatchesPaidDate = locations.some((loc) => {
              const daysCol = confirmedHeaderMap[`Inv ${loc.invSection} days to pay`];
              const curDays = parseInt(confirmedData[loc.targetRowIndex]?.[daysCol], 10);
              return !Number.isNaN(curDays) && curDays === targetDays;
            });

            if (!anySlotMatchesPaidDate) {
              const unpaidOrBalanceLocs = locations.filter((loc) => {
                const statusCol = confirmedHeaderMap[`Inv ${loc.invSection} status`];
                const st = String(confirmedData[loc.targetRowIndex]?.[statusCol] || "").trim().toLowerCase();
                if (st.includes("balance")) return true;
                if (st.includes("part-paid")) return false;
                return st !== "paid";
              });

              if (unpaidOrBalanceLocs.length > 0) {
                unpaidOrBalanceLocs.forEach((loc) => allowDaysUpdateSet.add(`${loc.targetRowIndex}_${loc.invSection}`));
              } else if (locations.length > 1) {
                let latestLoc = locations[locations.length - 1];
                let maxDays = -Infinity;
                locations.forEach((loc) => {
                  const statusCol = confirmedHeaderMap[`Inv ${loc.invSection} status`];
                  const st = String(confirmedData[loc.targetRowIndex]?.[statusCol] || "").trim().toLowerCase();
                  if (st.includes("part-paid") && !st.includes("balance")) return;
                  const daysCol = confirmedHeaderMap[`Inv ${loc.invSection} days to pay`];
                  const curDays = parseInt(confirmedData[loc.targetRowIndex]?.[daysCol], 10);
                  const val = Number.isNaN(curDays) ? -1 : curDays;
                  if (val >= maxDays) {
                    maxDays = val;
                    latestLoc = loc;
                  }
                });
                if (latestLoc) {
                  allowDaysUpdateSet.add(`${latestLoc.targetRowIndex}_${latestLoc.invSection}`);
                }
              }
            }
          }

          locations.forEach((loc) => {
            const allowSplitDaysUpdate = allowDaysUpdateSet.has(`${loc.targetRowIndex}_${loc.invSection}`);
            const rowChanges = stageChangesForRow_(
              row,
              invCompHeaderMap,
              confirmedData[loc.targetRowIndex],
              confirmedHeaderMap,
              loc.targetRowIndex + 1,
              loc.invSection,
              changeLog,
              true,
              confirmedData,
              allowSplitDaysUpdate,
              invClientByRef
            );
            if (rowChanges.length > 0) specificChanges.push(...rowChanges);
          });
          if (changeLog.length > logStartLen) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
            const firstLoc = locations[0];
            const clientName = confirmedData[firstLoc.targetRowIndex][confirmedHeaderMap["Client"]];
            const jobName = confirmedData[firstLoc.targetRowIndex][confirmedHeaderMap["Job name"]];
            let msg = `[Confirmed] Updated Split/Part-Paid Invoice ${invoiceNo}: Row ${firstLoc.targetRowIndex + 1}, ${clientName} | ${jobName}`;
            if (specificChanges.length > 0) msg += ` - ${specificChanges.join(", ")}`;
            logs.push(msg);
          }
        } else {
          const loc = locations[locations.length - 1];
          const rowChanges = stageChangesForRow_(
            row,
            invCompHeaderMap,
            confirmedData[loc.targetRowIndex],
            confirmedHeaderMap,
            loc.targetRowIndex + 1,
            loc.invSection,
            changeLog,
            false,
            confirmedData,
            false,
            invClientByRef
          );
          if (changeLog.length > logStartLen) {
            actualUpdatedInvoiceCount++;
            processedInvoices.add(invoiceNo);
            const clientName = confirmedData[loc.targetRowIndex][confirmedHeaderMap["Client"]];
            const jobName = confirmedData[loc.targetRowIndex][confirmedHeaderMap["Job name"]];
            let msg = `[Confirmed] Updated Invoice ${invoiceNo}: Row ${loc.targetRowIndex + 1}, ${clientName} | ${jobName}, Slot ${loc.invSection}`;
            if (rowChanges.length > 0) msg += ` - ${rowChanges.join(", ")}`;
            logs.push(msg);
          }
        }
      }
    }

    if (changeLog.length > 0) applyPushChanges_(confirmedTab, changeLog, nowDate);
    for (const cb of checkboxesToClear) {
      invCompTab.setCell(cb.row1, cb.col1, false, { recordRemote: false });
    }

    return { count: actualUpdatedInvoiceCount, processedInvoices: Array.from(processedInvoices), logs };
  } catch (e) {
    return { count: 0, processedInvoices: [], logs: [`Error: ${e.message}`] };
  }
}

// ============================================================================
// 3. OVERDUE & STALE UNSENT SWEEPS (`2_Internal_Sheet_Logic.gs:2870-3225`)
// ============================================================================

export function evaluateUpdateOverdueInvoicesInConfirmed_({
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  if (!alertTab) return { count: 0, logs: [] };
  const runConfig = getTabCellValue_(alertTab, "B47");
  if (String(runConfig).trim().toLowerCase() !== "yes") return { count: 0, logs: [] };

  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const defaultDays = parseInt(getTabCellValue_(alertTab, "B52"), 10) || 30;
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Overdue Invoices - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Overdue Invoices - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase());
  const validFixDaysStatuses = ["", "sent", "draft", "part-paid (balance)"];
  const overdueStatuses = ["sent", "draft", "part-paid (balance)"];
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  if (effectivePushDays > 0) targetDate.setDate(today.getDate() + effectivePushDays);
  const updates = [];
  const logDetails = [];
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HH:mm");

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = headers.indexOf(`inv ${slot} status`);
      const sendDateColIdx = headers.indexOf(`inv ${slot} send date`);
      const daysColIdx = headers.indexOf(`inv ${slot} days to pay`);
      if (statusColIdx === -1 || daysColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim().toLowerCase();
      const sendDateVal = row[sendDateColIdx];
      const daysVal = row[daysColIdx];

      if (validFixDaysStatuses.includes(statusVal)) {
        let currentDaysToPay = parseInt(daysVal, 10);
        const hasSendDate = sendDateVal instanceof Date || (sendDateVal && String(sendDateVal).trim() !== "");

        if (hasSendDate && (Number.isNaN(currentDaysToPay) || currentDaysToPay === 0)) {
          const client = row[headers.indexOf("client")] || "Unknown";
          const job = row[headers.indexOf("job name")] || "Unknown";
          const prevVal = daysVal === "" || daysVal === null ? "Blank" : daysVal;

          let daysToApply = defaultDays;
          if (statusVal === "part-paid (balance)" && effectivePushDays > 0) {
            const sendDate = sendDateVal instanceof Date ? new Date(sendDateVal) : new Date(sendDateVal);
            if (!Number.isNaN(sendDate.getTime())) {
              sendDate.setHours(0, 0, 0, 0);
              daysToApply = Math.max(0, Math.round((targetDate.getTime() - sendDate.getTime()) / 86400000));
            }
          }

          const auditMsg = `${timestamp}: 'Days to Pay' was ${prevVal} but Send Date exists. Auto-set to ${daysToApply}.`;
          updates.push({ row: i + 1, col: daysColIdx + 1, value: daysToApply, note: auditMsg });
          logDetails.push(`[Confirmed] Fixed Days - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: ${prevVal} -> ${daysToApply}`);
          currentDaysToPay = daysToApply;
        }

        if (
          effectivePushDays > 0 &&
          overdueStatuses.includes(statusVal) &&
          hasSendDate &&
          !Number.isNaN(currentDaysToPay) &&
          currentDaysToPay > 0
        ) {
          const sendDate = sendDateVal instanceof Date ? new Date(sendDateVal) : new Date(sendDateVal);
          if (!Number.isNaN(sendDate.getTime())) {
            sendDate.setHours(0, 0, 0, 0);
            const expectedPaymentDate = new Date(sendDate);
            expectedPaymentDate.setDate(sendDate.getDate() + currentDaysToPay);
            expectedPaymentDate.setHours(0, 0, 0, 0);
            if (expectedPaymentDate < today) {
              const newDaysToPay = Math.max(1, Math.round((targetDate.getTime() - sendDate.getTime()) / 86400000));
              if (newDaysToPay !== currentDaysToPay) {
                const client = row[headers.indexOf("client")] || "Unknown";
                const job = row[headers.indexOf("job name")] || "Unknown";
                const newPayStr = formatGasDate(targetDate, "Europe/London", "dd-MMM-yy");
                const auditMsg = `${timestamp}: Auto-extended 'Days to Pay' from ${currentDaysToPay} to ${newDaysToPay} (Overdue, expected pay -> ${newPayStr}). Client: ${client}, Job: ${job}`;
                updates.push({ row: i + 1, col: daysColIdx + 1, value: newDaysToPay, note: auditMsg });
                logDetails.push(
                  `[Confirmed] Overdue Update - Row ${i + 1}, ${client} | ${job}, Slot ${slot}: Extended days ${currentDaysToPay} -> ${newDaysToPay}`
                );
              }
            }
          }
        }
      }
    }
  }

  if (updates.length > 0) {
    if (updates.length <= 15) {
      updates.forEach((u) => {
        confirmedTab.setCell(u.row, u.col, u.value);
        if (u.note) {
          const old = confirmedTab.getNote(u.row, u.col);
          confirmedTab.setNote(u.row, u.col, old ? `${u.note}\n\n${old}` : u.note);
        }
      });
    } else {
      let minRow = Infinity;
      let maxRow = 0;
      let minCol = Infinity;
      let maxCol = 0;
      updates.forEach((u) => {
        if (u.row < minRow) minRow = u.row;
        if (u.row > maxRow) maxRow = u.row;
        if (u.col < minCol) minCol = u.col;
        if (u.col > maxCol) maxCol = u.col;
      });
      const numRows = maxRow - minRow + 1;
      const numCols = maxCol - minCol + 1;
      const values = confirmedTab.getValues(minRow, minCol, numRows, numCols);
      const notes = confirmedTab.getNotes(minRow, minCol, numRows, numCols);
      const formulas = confirmedTab.getFormulas(minRow, minCol, numRows, numCols);

      for (let r = 0; r < values.length; r++) {
        for (let c = 0; c < values[r].length; c++) {
          if (formulas[r][c]) values[r][c] = formulas[r][c];
          else if (typeof values[r][c] === "string") values[r][c] = sanitizeSheetCell_(values[r][c]);
        }
      }
      updates.forEach((u) => {
        const rIdx = u.row - minRow;
        const cIdx = u.col - minCol;
        values[rIdx][cIdx] = typeof u.value === "string" ? sanitizeSheetCell_(u.value) : u.value;
        const oldNote = notes[rIdx][cIdx];
        notes[rIdx][cIdx] = oldNote ? `${u.note}\n\n${oldNote}` : u.note;
      });
      confirmedTab.setRangeValues(minRow, minCol, values);
      confirmedTab.setNotes(minRow, minCol, notes);
    }
  }

  return { count: updates.length, logs: logDetails };
}

export function evaluateUpdateStaleUnsentInvoices_({
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Stale Invoices - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Stale Invoices - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) {
    return { count: 0, logs: [] };
  }

  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h).trim().toLowerCase().replace(/\s+/g, " "));
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + effectivePushDays);
  const logDetails = [];
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HH:mm");

  let updatesCount = 0;
  const columnUpdates = new Map();
  const noteUpdates = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    for (let slot = 1; slot <= 3; slot++) {
      const statusColIdx = headers.indexOf(`inv ${slot} status`);
      const sendDateColIdx = headers.indexOf(`inv ${slot} send date`);
      let refColIdx = headers.indexOf(`inv ${slot} ref`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`inv ${slot} no`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`invoice ${slot} ref`);
      if (refColIdx === -1) refColIdx = headers.indexOf(`invoice ${slot} no`);
      if (statusColIdx === -1 || sendDateColIdx === -1) continue;

      const statusVal = String(row[statusColIdx]).trim();
      const sendDateVal = row[sendDateColIdx];

      if (statusVal === "" && sendDateVal instanceof Date && !Number.isNaN(sendDateVal.getTime())) {
        const sendDate = new Date(sendDateVal);
        sendDate.setHours(0, 0, 0, 0);
        if (sendDate < today) {
          const newTargetDate = new Date(targetDate);
          const oldDateStr = formatGasDate(sendDate, "Europe/London", "dd-MMM-yy");
          const newDateStr = formatGasDate(newTargetDate, "Europe/London", "dd-MMM-yy");

          if (!columnUpdates.has(sendDateColIdx)) columnUpdates.set(sendDateColIdx, []);
          columnUpdates.get(sendDateColIdx).push({ row: i + 1, val: newTargetDate });

          const clientColIdx = headers.indexOf("client");
          const jobColIdx = headers.indexOf("job name");
          const retColIdx = headers.indexOf("retainer?");
          const primaryAmtHeader =
            slot === 1 ? "project invoice 1 / monthly retainer (excl vat)" : `project invoice ${slot} (excl vat)`;
          let amtColIdx = headers.indexOf(primaryAmtHeader);
          if (amtColIdx === -1) amtColIdx = headers.indexOf(`inv ${slot} amt`);
          let client = (clientColIdx !== -1 ? row[clientColIdx] : "") || "";
          let job = (jobColIdx !== -1 ? row[jobColIdx] : "") || "";
          let rawRet = retColIdx !== -1 ? String(row[retColIdx] || "").trim().toLowerCase() : "";
          if ((!client || !job || !rawRet) && i > 1) {
            for (let p = i - 1; p >= 1; p--) {
              const pClient = clientColIdx !== -1 ? String(data[p][clientColIdx] || "").trim() : "";
              const pJob = jobColIdx !== -1 ? String(data[p][jobColIdx] || "").trim() : "";
              if (pClient || pJob) {
                if (!client) client = pClient;
                if (!job) job = pJob;
                if (!rawRet && retColIdx !== -1) rawRet = String(data[p][retColIdx] || "").trim().toLowerCase();
                break;
              }
            }
          }
          client = client || "Unknown";
          job = job || "Unknown";
          const jobType =
            rawRet === "yes" || rawRet === "true" || (jobColIdx !== -1 && !String(row[jobColIdx] || "").trim())
              ? "Retainer"
              : "Project";
          const rawAmt = amtColIdx !== -1 ? parseFloat(String(row[amtColIdx] || "").replace(/[£$,\s]/g, "")) : NaN;
          const amtPrefix =
            !Number.isNaN(rawAmt) && rawAmt > 0
              ? `£${rawAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, `
              : "";
          const noteMsg = `${timestamp}: Send date of stale unsent invoice changed from ${oldDateStr} to ${newDateStr}. Client: ${client}, Job: ${job}`;
          noteUpdates.push({ row: i + 1, col: sendDateColIdx + 1, msg: noteMsg });

          const refVal = refColIdx !== -1 ? row[refColIdx] : "";
          const isAutoPlaceholder = isPlaceholderInvoice_(refVal);
          logDetails.push(
            isAutoPlaceholder
              ? `[Confirmed] Auto-Placeholder Invoice - Row ${i + 1}, ${client} | ${job} (${jobType}), Slot ${slot}: ${amtPrefix}Date moved ${oldDateStr} -> ${newDateStr}`
              : `[Confirmed] Stale Invoice - Row ${i + 1}, ${client} | ${job} (${jobType}), Slot ${slot}: ${amtPrefix}Date moved ${oldDateStr} -> ${newDateStr}`
          );
          updatesCount++;
        }
      }
    }
  }

  columnUpdates.forEach((updates, colIndex) => {
    if (updates.length <= 25) {
      updates.forEach((u) => {
        const safeVal = typeof u.val === "string" ? sanitizeSheetCell_(u.val) : u.val;
        confirmedTab.setCell(u.row, colIndex + 1, safeVal);
      });
      return;
    }

    const numRows = confirmedTab.getLastRow();
    const colValues = confirmedTab.getValues(1, colIndex + 1, numRows, 1);
    const colFormulas = confirmedTab.getFormulas(1, colIndex + 1, numRows, 1);
    const updatedRows = new Set();

    updates.forEach((u) => {
      updatedRows.add(u.row - 1);
      colValues[u.row - 1][0] = typeof u.val === "string" ? sanitizeSheetCell_(u.val) : u.val;
    });

    for (let rIdx = 0; rIdx < numRows; rIdx++) {
      if (updatedRows.has(rIdx)) continue;
      const f = colFormulas[rIdx][0];
      if (f && String(f).startsWith("=")) colValues[rIdx][0] = f;
      else if (typeof colValues[rIdx][0] === "string") colValues[rIdx][0] = sanitizeSheetCell_(colValues[rIdx][0]);
    }
    confirmedTab.setRangeValues(1, colIndex + 1, colValues);
  });

  if (noteUpdates.length > 0) {
    if (noteUpdates.length <= 15) {
      noteUpdates.forEach((n) => {
        const oldNote = confirmedTab.getNote(n.row, n.col);
        confirmedTab.setNote(n.row, n.col, oldNote ? `${n.msg}\n\n${oldNote}` : n.msg);
      });
    } else {
      const lr = confirmedTab.getLastRow();
      const lc = confirmedTab.getLastColumn();
      const notes = confirmedTab.getNotes(1, 1, lr, lc);
      noteUpdates.forEach((n) => {
        const oldNote = notes[n.row - 1][n.col - 1];
        notes[n.row - 1][n.col - 1] = oldNote ? `${n.msg}\n\n${oldNote}` : n.msg;
      });
      confirmedTab.setNotes(1, 1, notes);
    }
  }

  return { count: updatesCount, logs: logDetails };
}

// ============================================================================
// 4. PART-PAID INVOICES (`2_Internal_Sheet_Logic.gs:3925-4838`)
// ============================================================================

function findAndMoveBlankRowForJob_(
  confirmedTab,
  lastJobRow,
  parentClient,
  parentJob,
  parentVat,
  colClient,
  colJobName,
  colVat
) {
  const data = confirmedTab.getValues();
  let trueLastRow = 0;
  for (let r = data.length - 1; r >= 0; r--) {
    const row = data[r];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || isNonZeroRecharged_(row[17]);
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 62).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = r + 1;
      break;
    }
  }

  const currentMax = confirmedTab.getMaxRows();
  const availableEmpty = currentMax - (trueLastRow + 1);
  if (availableEmpty < 2) {
    confirmedTab.insertRowsAfter(currentMax, 5);
  }

  const sourceStartRow = trueLastRow + 2;
  const targetRow = lastJobRow + 1;
  confirmedTab.moveRows(sourceStartRow, 1, targetRow);
  confirmedTab.unhideRow(targetRow, 1);

  if (colClient !== -1 && parentClient) confirmedTab.setCell(targetRow, colClient + 1, sanitizeSheetCell_(parentClient));
  if (colJobName !== -1 && parentJob) confirmedTab.setCell(targetRow, colJobName + 1, sanitizeSheetCell_(parentJob));
  if (colVat !== -1 && parentVat) confirmedTab.setCell(targetRow, colVat + 1, sanitizeSheetCell_(parentVat));
  return targetRow;
}

export function evaluateProcessPartPaidInvoices_({
  keyInfoTab,
  invFromAppTab,
  invAppListTab,
  confirmedTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Part-Paid Invoices - " + e.message], hasError: true, error: e.message };
  }
  if (!invFromAppTab) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Invoices - 'InvFromApp' sheet not found."],
      hasError: true,
      error: "'InvFromApp' sheet not found.",
    };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Invoices - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }

  let invFormatRule = "StripPre";
  if (invAppListTab) {
    const ruleVal = String(getTabCellValue_(invAppListTab, "F1") || "").trim();
    if (ruleVal) invFormatRule = ruleVal;
  }

  const invData = invFromAppTab.getValues();
  if (invData.length <= 1) return { count: 0, logs: [] };

  const invHeaders = (invData[0] || []).map((h) => String(h || "").trim().toLowerCase().replace(/[\s_]+/g, ""));
  const idxInvNum = invHeaders.findIndex((h) => h.includes("invoicenumber") || h === "invoiceno");
  const idxDue = invHeaders.findIndex((h) => h.includes("amountdue"));
  const idxPaid = invHeaders.findIndex((h) => h.includes("amountpaid"));
  const idxTotal = invHeaders.findIndex((h) => h === "total");
  const idxSubTotal = invHeaders.findIndex((h) => h.includes("subtotal"));
  const idxDueDate = invHeaders.findIndex((h) => h.includes("duedate"));
  const idxSentDate = invHeaders.findIndex((h) => h === "date" || h.includes("sentdate"));
  const idxStatus = invHeaders.findIndex((h) => h === "status");
  const idxPaidDate = invHeaders.findIndex((h) => h.includes("fullypaid"));

  if (idxInvNum === -1 || idxDue === -1 || idxPaid === -1 || idxSubTotal === -1) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Invoices - Required headers missing in InvFromApp."],
      hasError: true,
      error: "Required headers missing in InvFromApp.",
    };
  }

  const partPaidInvs = new Map();
  const fullyPaidInvs = new Map();

  for (let r = 1; r < invData.length; r++) {
    const row = invData[r];
    const rawInvNum = row[idxInvNum];
    if (!rawInvNum) continue;
    const refKey = normalizeInvoiceRef_(rawInvNum, invFormatRule);
    if (!refKey) continue;

    const rawDue = parseFloat(String(row[idxDue]).replace(/,/g, "")) || 0;
    const rawPaid = parseFloat(String(row[idxPaid]).replace(/,/g, "")) || 0;
    const grossTotal = parseFloat(String(row[idxTotal]).replace(/,/g, "")) || rawDue + rawPaid;
    const subTotal = parseFloat(String(row[idxSubTotal]).replace(/,/g, "")) || 0;
    const status = String(row[idxStatus] || "").trim().toUpperCase();
    const dueDate = row[idxDueDate];
    const sentDate = row[idxSentDate];
    const paidDate = idxPaidDate !== -1 ? row[idxPaidDate] : null;

    const ratio = grossTotal > 0 ? subTotal / grossTotal : 1;
    const paidExVat = Math.round(rawPaid * ratio * 100) / 100;
    const dueExVat = Math.round((subTotal - paidExVat) * 100) / 100;

    if (rawPaid > 0.005 && rawDue > 0.005) {
      partPaidInvs.set(refKey, {
        ref: String(rawInvNum).trim(),
        refKey,
        rawDue,
        rawPaid,
        grossTotal,
        subTotal,
        paidExVat,
        dueExVat,
        dueDate,
        sentDate,
        paidDate,
        status,
      });
    } else if (rawDue <= 0.005 && rawPaid > 0.005) {
      fullyPaidInvs.set(refKey, {
        ref: String(rawInvNum).trim(),
        refKey,
        subTotal,
        sentDate,
        paidDate,
      });
    }
  }

  if (partPaidInvs.size === 0 && fullyPaidInvs.size === 0) return { count: 0, logs: [] };

  const confirmedData = confirmedTab.getValues();
  if (confirmedData.length <= 1) return { count: 0, logs: [] };

  const cHeaders = (confirmedData[0] || []).map((h) => String(h || "").trim().toLowerCase().replace(/\s+/g, " "));
  const colClient = cHeaders.indexOf("client");
  const colJobName = cHeaders.indexOf("job name");
  const colVat = cHeaders.indexOf("vat?");
  const colType =
    cHeaders.indexOf("project / retainer") !== -1 ? cHeaders.indexOf("project / retainer") : cHeaders.indexOf("type");

  const slotCols = {};
  for (let s = 1; s <= 3; s++) {
    const amtHeader = s === 1 ? "project invoice 1 / monthly retainer (excl vat)" : `project invoice ${s} (excl vat)`;
    slotCols[s] = {
      amt: cHeaders.indexOf(amtHeader),
      ref: cHeaders.indexOf(`inv ${s} ref`),
      sendDate: cHeaders.indexOf(`inv ${s} send date`),
      days: cHeaders.indexOf(`inv ${s} days to pay`),
      status: cHeaders.indexOf(`inv ${s} status`),
      rech: cHeaders.indexOf(`inv ${s} of which rechgd`),
      cm: cHeaders.indexOf(`inv ${s} cost month`),
    };
  }

  if (colClient === -1 || colJobName === -1 || slotCols[1].ref === -1 || slotCols[1].status === -1) {
    return {
      count: 0,
      logs: ["Error: Part-Paid Invoices - Required headers missing in Confirmed sheet."],
      hasError: true,
      error: "Required headers missing in Confirmed sheet.",
    };
  }

  const changeLog = [];
  const logDetails = [];
  let updateCount = 0;

  const clearPartPaidSlot_ = (loc) => {
    const sc = slotCols[loc.slot];
    if (!sc) return;
    changeLog.push({ row: loc.rowNumber, col: sc.amt + 1, value: "" });
    changeLog.push({ row: loc.rowNumber, col: sc.ref + 1, value: "" });
    changeLog.push({ row: loc.rowNumber, col: sc.sendDate + 1, value: "" });
    changeLog.push({ row: loc.rowNumber, col: sc.days + 1, value: "" });
    changeLog.push({ row: loc.rowNumber, col: sc.status + 1, value: "" });
    if (sc.rech >= 0) changeLog.push({ row: loc.rowNumber, col: sc.rech + 1, value: "" });
    if (sc.cm >= 0) changeLog.push({ row: loc.rowNumber, col: sc.cm + 1, value: "" });
    if (confirmedData[loc.rowIndex]) {
      confirmedData[loc.rowIndex][sc.amt] = "";
      confirmedData[loc.rowIndex][sc.ref] = "";
      confirmedData[loc.rowIndex][sc.sendDate] = "";
      confirmedData[loc.rowIndex][sc.days] = "";
      confirmedData[loc.rowIndex][sc.status] = "";
      if (sc.rech >= 0) confirmedData[loc.rowIndex][sc.rech] = "";
      if (sc.cm >= 0) confirmedData[loc.rowIndex][sc.cm] = "";
    }
  };
  const parseRechCell_ = (v) => {
    if (v === null || v === undefined || v === "") return 0;
    const n = parseFloat(String(v).replace(/[£$€,\s]/g, ""));
    return Number.isNaN(n) ? 0 : n;
  };
  const hasCellVal_ = (v) => v !== null && v !== undefined && String(v).trim() !== "";
  const fmtConfirmedDate = (dateVal) => {
    if (!dateVal) return "";
    const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
    if (Number.isNaN(d.getTime())) return "";
    return formatGasDate(d, "Europe/London", "d-MMM-yy");
  };

  const jobGroups = [];
  let currentGroup = null;
  for (let r = 1; r < confirmedData.length; r++) {
    const row = confirmedData[r];
    const client = String(row[colClient] || "").trim();
    const jobName = String(row[colJobName] || "").trim();
    if (!client && !jobName) continue;

    if (
      currentGroup &&
      currentGroup.client.toLowerCase() === client.toLowerCase() &&
      currentGroup.jobName.toLowerCase() === jobName.toLowerCase()
    ) {
      currentGroup.childRows.push(r + 1);
      currentGroup.allRows.push(r + 1);
    } else {
      const typeVal = colType !== -1 ? String(row[colType] || "").trim().toLowerCase() : "";
      currentGroup = {
        client,
        jobName,
        vat: colVat !== -1 ? String(row[colVat] || "").trim() : "",
        isRetainer: typeVal === "retainer",
        parentRow: r + 1,
        childRows: [],
        allRows: [r + 1],
      };
      jobGroups.push(currentGroup);
    }
  }

  const invLocations = new Map();
  for (let r = 1; r < confirmedData.length; r++) {
    const row = confirmedData[r];
    const rowNum = r + 1;
    const client = String(row[colClient] || "").trim();
    const jobName = String(row[colJobName] || "").trim();
    if (!client && !jobName) continue;

    const group = jobGroups.find((g) => g.allRows.includes(rowNum));
    for (let s = 1; s <= 3; s++) {
      const refVal = row[slotCols[s].ref];
      if (!refVal) continue;
      const key = normalizeInvoiceRef_(refVal, invFormatRule);
      if (!key) continue;

      const locEntry = {
        rowNumber: rowNum,
        rowIndex: r,
        slot: s,
        ref: String(refVal).trim(),
        amt: parseFloat(String(row[slotCols[s].amt] || "").replace(/[^0-9.-]/g, "")) || 0,
        status: String(row[slotCols[s].status] || "").trim(),
        sendDate: row[slotCols[s].sendDate],
        days: row[slotCols[s].days],
        client,
        jobName,
        jobGroup: group,
      };
      if (!invLocations.has(key)) invLocations.set(key, []);
      invLocations.get(key).push(locEntry);

      const rawClean = String(refVal).trim().toUpperCase().replace(/[\s\u00A0]/g, "");
      if (rawClean && rawClean !== key) {
        if (!invLocations.has(rawClean)) invLocations.set(rawClean, []);
        invLocations.get(rawClean).push(locEntry);
      }
      const strippedPrefix = rawClean.replace(/^[A-Za-z]+[-_\s]/, "").replace(/^INV[-_\s]?/i, "");
      if (strippedPrefix && strippedPrefix !== key && strippedPrefix !== rawClean) {
        if (!invLocations.has(strippedPrefix)) invLocations.set(strippedPrefix, []);
        invLocations.get(strippedPrefix).push(locEntry);
      }
    }
  }

  const findTargetBalanceSlot_ = (primaryLoc) => {
    const group = primaryLoc.jobGroup;
    const groupParentArr = confirmedData[group.parentRow - 1] || [];
    const isRetainer =
      group &&
      !isVariableRetainerRow_(groupParentArr) &&
      (group.isRetainer ||
        (group.childRows.length > 0 &&
          colType !== -1 &&
          String(groupParentArr[colType] || "").trim().toLowerCase() === "retainer"));

    if (isRetainer) {
      const rNum = primaryLoc.rowNumber;
      const row = confirmedData[rNum - 1] || [];
      for (let s = 1; s <= 3; s++) {
        if (s === primaryLoc.slot) continue;
        const refVal = row[slotCols[s].ref];
        const amtVal = row[slotCols[s].amt];
        const statusVal = row[slotCols[s].status];
        const isEmpty =
          (!refVal || String(refVal).trim() === "") &&
          (!amtVal || amtVal === 0 || String(amtVal).trim() === "") &&
          (!statusVal || String(statusVal).trim() === "");
        if (isEmpty) return { rowNumber: rNum, slot: s, isNewRow: false };
      }

      const lastJobRow = Math.max(...group.allRows);
      const newRow = findAndMoveBlankRowForJob_(
        confirmedTab,
        lastJobRow,
        group.client,
        group.jobName,
        group.vat,
        colClient,
        colJobName,
        colVat
      );
      group.childRows.push(newRow);
      group.allRows.push(newRow);
      for (const g of jobGroups) {
        if (g !== group) {
          g.parentRow = g.parentRow >= newRow ? g.parentRow + 1 : g.parentRow;
          g.childRows = g.childRows.map((r) => (r >= newRow ? r + 1 : r));
          g.allRows = g.allRows.map((r) => (r >= newRow ? r + 1 : r));
        }
      }
      while (confirmedData.length < newRow) confirmedData.push(new Array(confirmedData[0].length).fill(""));
      const newBlankRow = new Array(confirmedData[0].length).fill("");
      if (colClient !== -1) newBlankRow[colClient] = group.client;
      if (colJobName !== -1) newBlankRow[colJobName] = group.jobName;
      if (colVat !== -1) newBlankRow[colVat] = group.vat;
      confirmedData.splice(newRow - 1, 0, newBlankRow);
      return { rowNumber: newRow, slot: 1, isNewRow: true };
    }

    const primaryRowNum = primaryLoc.rowNumber;
    const primaryRow = confirmedData[primaryRowNum - 1] || [];
    for (let s = 1; s <= 3; s++) {
      if (s === primaryLoc.slot) continue;
      const refVal = primaryRow[slotCols[s].ref];
      const amtVal = primaryRow[slotCols[s].amt];
      const statusVal = primaryRow[slotCols[s].status];
      const isEmpty =
        (!refVal || String(refVal).trim() === "") &&
        (!amtVal || amtVal === 0 || String(amtVal).trim() === "") &&
        (!statusVal || String(statusVal).trim() === "");
      if (isEmpty) return { rowNumber: primaryRowNum, slot: s, isNewRow: false };
    }

    const candidateRows = group
      ? group.allRows.filter((rNum) => {
        if (group.childRows.length > 0 && rNum === group.parentRow) return false;
        return rNum !== primaryRowNum;
      })
      : [];

    for (let i = 0; i < candidateRows.length; i++) {
      const rNum = candidateRows[i];
      const row = confirmedData[rNum - 1] || [];
      for (let s = 1; s <= 3; s++) {
        const refVal = row[slotCols[s].ref];
        const amtVal = row[slotCols[s].amt];
        const statusVal = row[slotCols[s].status];
        const isEmpty =
          (!refVal || String(refVal).trim() === "") &&
          (!amtVal || amtVal === 0 || String(amtVal).trim() === "") &&
          (!statusVal || String(statusVal).trim() === "");
        if (isEmpty) return { rowNumber: rNum, slot: s, isNewRow: false };
      }
    }

    const lastJobRow = group ? Math.max(...group.allRows) : primaryRowNum;
    const newRow = findAndMoveBlankRowForJob_(
      confirmedTab,
      lastJobRow,
      group ? group.client : primaryLoc.client,
      group ? group.jobName : primaryLoc.jobName,
      group ? group.vat : "",
      colClient,
      colJobName,
      colVat
    );
    if (group) {
      group.childRows.push(newRow);
      group.allRows.push(newRow);
      for (const g of jobGroups) {
        if (g !== group) {
          g.parentRow = g.parentRow >= newRow ? g.parentRow + 1 : g.parentRow;
          g.childRows = g.childRows.map((r) => (r >= newRow ? r + 1 : r));
          g.allRows = g.allRows.map((r) => (r >= newRow ? r + 1 : r));
        }
      }
    }
    while (confirmedData.length < newRow) confirmedData.push(new Array(confirmedData[0].length).fill(""));
    const newBlankRow = new Array(confirmedData[0].length).fill("");
    if (colClient !== -1) newBlankRow[colClient] = group ? group.client : primaryLoc.client;
    if (colJobName !== -1) newBlankRow[colJobName] = group ? group.jobName : primaryLoc.jobName;
    if (colVat !== -1) newBlankRow[colVat] = group ? group.vat : "";
    confirmedData.splice(newRow - 1, 0, newBlankRow);
    return { rowNumber: newRow, slot: 1, isNewRow: true };
  };

  const getLocationsForInvoice_ = (inv, refKey) => {
    let locs = invLocations.get(refKey);
    if (locs && locs.length > 0) return locs;
    const rawClean = String(inv.ref || "").trim().toUpperCase().replace(/[\s\u00A0]/g, "");
    locs = invLocations.get(rawClean);
    if (locs && locs.length > 0) return locs;
    const stripped = rawClean.replace(/^[A-Za-z]+[-_\s]/, "").replace(/^INV[-_\s]?/i, "");
    return invLocations.get(stripped) || [];
  };

  // Part 1: Part-paid invoices
  partPaidInvs.forEach((inv, refKey) => {
    const locations = getLocationsForInvoice_(inv, refKey);
    if (!locations || locations.length === 0) return;

    const jobSlotsMap = new Map();
    locations.forEach((loc) => {
      const jobKey = `${loc.client.toLowerCase()} || ${loc.jobName.toLowerCase()}`;
      if (!jobSlotsMap.has(jobKey)) jobSlotsMap.set(jobKey, []);
      jobSlotsMap.get(jobKey).push(loc);
    });

    let totalConfirmedAmt = 0;
    jobSlotsMap.forEach((locs) => {
      const primaryLoc =
        locs.find((l) => l.status.toLowerCase().includes("received")) ||
        locs.find((l) => !l.status.toLowerCase().includes("balance")) ||
        locs[0];
      const balanceLoc =
        locs.find((l) => l.status.toLowerCase().includes("balance")) || locs.find((l) => l !== primaryLoc);
      totalConfirmedAmt += primaryLoc.amt + (balanceLoc ? balanceLoc.amt : 0);
    });
    if (totalConfirmedAmt <= 0) totalConfirmedAmt = inv.subTotal;

    const jobKeys = Array.from(jobSlotsMap.keys());
    let remainingPaidPool = inv.paidExVat;
    let remainingDuePool = inv.dueExVat;

    jobKeys.forEach((jobKey, kIdx) => {
      const locs = jobSlotsMap.get(jobKey);
      const isLastJob = kIdx === jobKeys.length - 1;
      const primaryLoc =
        locs.find((l) => l.status.toLowerCase().includes("received")) ||
        locs.find((l) => !l.status.toLowerCase().includes("balance")) ||
        locs[0];
      const client = primaryLoc.client;
      const jobName = primaryLoc.jobName;
      const preferredRef = primaryLoc.ref || inv.ref;

      let balanceLoc = locs.find((l) => l.status.toLowerCase().includes("balance"));
      if (!balanceLoc && locs.length > 1) {
        balanceLoc = locs.find((l) => l !== primaryLoc);
      }
      if (locs.length > 2) {
        const otherSlots = locs.filter((l) => l !== primaryLoc);
        otherSlots.sort((a, b) => a.rowNumber - b.rowNumber || a.slot - b.slot);
        balanceLoc = otherSlots[0];
        otherSlots.slice(1).forEach((extra) => {
          clearPartPaidSlot_(extra);
          logDetails.push(
            `[Confirmed] Cleaned up duplicate balance slot for Invoice ${preferredRef} at Row ${extra.rowNumber} Slot ${extra.slot} on ${client} | ${jobName}`
          );
        });
      }

      const pCols = slotCols[primaryLoc.slot];
      const primExistingRech = pCols.rech >= 0 ? parseRechCell_(confirmedData[primaryLoc.rowIndex]?.[pCols.rech]) : 0;
      const bColsPre = balanceLoc ? slotCols[balanceLoc.slot] : null;
      const balExistingRech =
        balanceLoc && bColsPre && bColsPre.rech >= 0
          ? parseRechCell_(confirmedData[balanceLoc.rowIndex]?.[bColsPre.rech])
          : 0;
      const totalJobRech = Math.round((primExistingRech + balExistingRech) * 100) / 100;
      const primExistingCm = pCols.cm >= 0 ? confirmedData[primaryLoc.rowIndex]?.[pCols.cm] ?? "" : "";
      const balExistingCm =
        balanceLoc && bColsPre && bColsPre.cm >= 0 ? confirmedData[balanceLoc.rowIndex]?.[bColsPre.cm] ?? "" : "";
      const effectiveRechCm = hasCellVal_(primExistingCm)
        ? primExistingCm
        : hasCellVal_(balExistingCm)
          ? balExistingCm
          : "";

      const group = primaryLoc.jobGroup;
      const parentRowArr = group ? confirmedData[group.parentRow - 1] : null;
      const isRetainerJob =
        group &&
        parentRowArr &&
        !isVariableRetainerRow_(parentRowArr) &&
        (group.isRetainer ||
          (group.childRows.length > 0 &&
            colType !== -1 &&
            String(parentRowArr[colType] || "").trim().toLowerCase() === "retainer"));
      const isMisplacedOnParent = balanceLoc && group && balanceLoc.rowNumber === group.parentRow && isRetainerJob;
      const isMisplacedRetainer = balanceLoc && isRetainerJob && balanceLoc.rowNumber !== primaryLoc.rowNumber;

      if (balanceLoc && (isMisplacedOnParent || isMisplacedRetainer)) {
        clearPartPaidSlot_(balanceLoc);
        logDetails.push(
          `[Confirmed] Cleaned up misplaced balance slot on Row ${balanceLoc.rowNumber} Slot ${balanceLoc.slot} for Invoice ${preferredRef} (parent row / wrong retainer row shielded)`
        );
        balanceLoc = null;
      }

      const currentJobAmt = primaryLoc.amt + (balanceLoc ? balanceLoc.amt : 0);
      let jobPaidShare = 0;
      let jobDueShare = 0;
      if (isLastJob) {
        jobPaidShare = Math.round(remainingPaidPool * 100) / 100;
        jobDueShare = Math.round(remainingDuePool * 100) / 100;
      } else {
        const weight = totalConfirmedAmt > 0 ? currentJobAmt / totalConfirmedAmt : 1 / jobKeys.length;
        jobPaidShare = Math.round(inv.paidExVat * weight * 100) / 100;
        jobDueShare = Math.round(inv.dueExVat * weight * 100) / 100;
        remainingPaidPool -= jobPaidShare;
        remainingDuePool -= jobDueShare;
      }

      const targetPrimRech = Math.min(totalJobRech, Math.max(0, Math.round(jobPaidShare * 100) / 100));
      const targetBalRech = Math.max(0, Math.round((totalJobRech - targetPrimRech) * 100) / 100);

      const sendDateVal = inv.sentDate || primaryLoc.sendDate;
      const sendDateObj = sendDateVal
        ? sendDateVal instanceof Date
          ? sendDateVal
          : new Date(sendDateVal)
        : new Date(nowDate);
      const formattedSendDate = fmtConfirmedDate(sendDateObj);

      const dueDateVal = inv.dueDate;
      const dueDateObj = dueDateVal ? (dueDateVal instanceof Date ? dueDateVal : new Date(dueDateVal)) : null;
      const today = new Date(nowDate);

      let targetDate;
      if (dueDateObj && dueDateObj.getTime() > today.getTime()) {
        targetDate = dueDateObj;
      } else if (today.getDate() > 15) {
        targetDate = new Date(today.getFullYear(), today.getMonth() + 1, 5);
      } else {
        targetDate = new Date(today.getFullYear(), today.getMonth(), 5);
      }
      const calculatedDays = Math.max(0, Math.round((targetDate.getTime() - sendDateObj.getTime()) / 86400000));

      const needsPaidAmtUpdate = Math.abs(primaryLoc.amt - jobPaidShare) >= 0.01;
      const needsPaidStatusUpdate = primaryLoc.status !== "Part-paid (received)";
      const paymentDateObj = parsePaymentDate_(inv.paidDate);
      let actualDaysToPay = null;
      if (paymentDateObj && sendDateObj) {
        const diffDays = Math.round((paymentDateObj.getTime() - sendDateObj.getTime()) / 86400000);
        if (!Number.isNaN(diffDays)) actualDaysToPay = diffDays;
      }
      const currentPrimaryDays = parseInt(primaryLoc.days, 10);
      const needsPaidDaysUpdate = actualDaysToPay !== null && currentPrimaryDays !== actualDaysToPay;
      const needsPrimRechUpdate =
        pCols.rech >= 0 &&
        (Math.abs(primExistingRech - targetPrimRech) >= 0.01 ||
          (targetPrimRech === 0 && hasCellVal_(confirmedData[primaryLoc.rowIndex]?.[pCols.rech])));
      const desiredPrimCm = targetPrimRech > 0 ? effectiveRechCm : "";
      const needsPrimCmUpdate =
        pCols.cm >= 0 &&
        ((targetPrimRech === 0 && hasCellVal_(primExistingCm)) ||
          (targetPrimRech > 0 && !hasCellVal_(primExistingCm) && hasCellVal_(desiredPrimCm)));

      if (
        needsPaidAmtUpdate ||
        needsPaidStatusUpdate ||
        needsPaidDaysUpdate ||
        needsPrimRechUpdate ||
        needsPrimCmUpdate
      ) {
        if (needsPaidAmtUpdate) {
          changeLog.push({ row: primaryLoc.rowNumber, col: pCols.amt + 1, value: jobPaidShare });
          if (confirmedData[primaryLoc.rowIndex]) confirmedData[primaryLoc.rowIndex][pCols.amt] = jobPaidShare;
        }
        if (needsPaidStatusUpdate) {
          changeLog.push({ row: primaryLoc.rowNumber, col: pCols.status + 1, value: "Part-paid (received)" });
          if (confirmedData[primaryLoc.rowIndex]) confirmedData[primaryLoc.rowIndex][pCols.status] = "Part-paid (received)";
        }
        if (needsPaidDaysUpdate) {
          changeLog.push({ row: primaryLoc.rowNumber, col: pCols.days + 1, value: actualDaysToPay });
          if (confirmedData[primaryLoc.rowIndex]) confirmedData[primaryLoc.rowIndex][pCols.days] = actualDaysToPay;
        }
        if (needsPrimRechUpdate) {
          const rechVal = targetPrimRech > 0 ? targetPrimRech : "";
          changeLog.push({ row: primaryLoc.rowNumber, col: pCols.rech + 1, value: rechVal });
          if (confirmedData[primaryLoc.rowIndex]) confirmedData[primaryLoc.rowIndex][pCols.rech] = rechVal;
        }
        if (needsPrimCmUpdate) {
          changeLog.push({ row: primaryLoc.rowNumber, col: pCols.cm + 1, value: desiredPrimCm });
          if (confirmedData[primaryLoc.rowIndex]) confirmedData[primaryLoc.rowIndex][pCols.cm] = desiredPrimCm;
        }
        updateCount++;
        const daysNote = actualDaysToPay !== null ? `, ${actualDaysToPay} days to pay` : "";
        logDetails.push(
          `[Confirmed] Updated primary slot for Invoice ${preferredRef}: Row ${primaryLoc.rowNumber} Slot ${primaryLoc.slot} = £${jobPaidShare.toFixed(2)} (Part-paid (received)${daysNote}) on ${client} | ${jobName}`
        );
      }

      if (balanceLoc) {
        const bCols = slotCols[balanceLoc.slot];
        const needsDueAmtUpdate = Math.abs(balanceLoc.amt - jobDueShare) >= 0.01;
        const needsDueStatusUpdate = balanceLoc.status !== "Part-paid (balance)";
        const currentLocSendDate = fmtConfirmedDate(balanceLoc.sendDate);
        const needsSendDateUpdate = Boolean(
          formattedSendDate && (!currentLocSendDate || currentLocSendDate !== formattedSendDate)
        );
        const currentDaysInt = parseInt(balanceLoc.days, 10);
        const needsDaysUpdate = Number.isNaN(currentDaysInt) || currentDaysInt === 0;
        const needsBalRechUpdate =
          bCols.rech >= 0 &&
          (Math.abs(balExistingRech - targetBalRech) >= 0.01 ||
            (targetBalRech === 0 && hasCellVal_(confirmedData[balanceLoc.rowIndex]?.[bCols.rech])));
        const desiredBalCm = targetBalRech > 0 ? effectiveRechCm : "";
        const needsBalCmUpdate =
          bCols.cm >= 0 &&
          ((targetBalRech === 0 && hasCellVal_(balExistingCm)) ||
            (targetBalRech > 0 && !hasCellVal_(balExistingCm) && hasCellVal_(desiredBalCm)));

        if (
          needsDueAmtUpdate ||
          needsDueStatusUpdate ||
          needsSendDateUpdate ||
          needsDaysUpdate ||
          needsBalRechUpdate ||
          needsBalCmUpdate
        ) {
          if (needsDueAmtUpdate) {
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.amt + 1, value: jobDueShare });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.amt] = jobDueShare;
          }
          if (needsDueStatusUpdate) {
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.status + 1, value: "Part-paid (balance)" });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.status] = "Part-paid (balance)";
          }
          if (needsSendDateUpdate) {
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.sendDate + 1, value: formattedSendDate });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.sendDate] = formattedSendDate;
          }
          if (needsDaysUpdate || needsSendDateUpdate || needsDueStatusUpdate) {
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.days + 1, value: calculatedDays });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.days] = calculatedDays;
          }
          if (needsBalRechUpdate) {
            const rechVal = targetBalRech > 0 ? targetBalRech : "";
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.rech + 1, value: rechVal });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.rech] = rechVal;
          }
          if (needsBalCmUpdate) {
            changeLog.push({ row: balanceLoc.rowNumber, col: bCols.cm + 1, value: desiredBalCm });
            if (confirmedData[balanceLoc.rowIndex]) confirmedData[balanceLoc.rowIndex][bCols.cm] = desiredBalCm;
          }
          updateCount++;
          logDetails.push(
            `[Confirmed] Updated part-payment split for Invoice ${preferredRef}: Slot ${primaryLoc.slot} = £${jobPaidShare.toFixed(2)} (Part-paid (received)), Slot ${balanceLoc.slot} = £${jobDueShare.toFixed(2)} (Part-paid (balance), ${calculatedDays} days to pay) on ${client} | ${jobName}`
          );
        }
      } else {
        const targetSlotInfo = findTargetBalanceSlot_(primaryLoc);
        const targetRowNum = targetSlotInfo.rowNumber;
        const targetSlot = targetSlotInfo.slot;
        const tCols = slotCols[targetSlot];

        changeLog.push({ row: targetRowNum, col: tCols.amt + 1, value: jobDueShare });
        changeLog.push({ row: targetRowNum, col: tCols.ref + 1, value: preferredRef, isRef: true });
        changeLog.push({ row: targetRowNum, col: tCols.sendDate + 1, value: formattedSendDate });
        changeLog.push({ row: targetRowNum, col: tCols.days + 1, value: calculatedDays });
        changeLog.push({ row: targetRowNum, col: tCols.status + 1, value: "Part-paid (balance)" });
        const newBalRechVal = targetBalRech > 0 ? targetBalRech : "";
        const newBalCmVal = targetBalRech > 0 ? effectiveRechCm : "";
        if (tCols.rech >= 0) changeLog.push({ row: targetRowNum, col: tCols.rech + 1, value: newBalRechVal });
        if (tCols.cm >= 0) changeLog.push({ row: targetRowNum, col: tCols.cm + 1, value: newBalCmVal });

        const targetRIdx = targetRowNum - 1;
        if (confirmedData[targetRIdx]) {
          confirmedData[targetRIdx][tCols.amt] = jobDueShare;
          confirmedData[targetRIdx][tCols.ref] = preferredRef;
          confirmedData[targetRIdx][tCols.sendDate] = formattedSendDate;
          confirmedData[targetRIdx][tCols.days] = calculatedDays;
          confirmedData[targetRIdx][tCols.status] = "Part-paid (balance)";
          if (tCols.rech >= 0) confirmedData[targetRIdx][tCols.rech] = newBalRechVal;
          if (tCols.cm >= 0) confirmedData[targetRIdx][tCols.cm] = newBalCmVal;
        }
        updateCount++;
        const rowNote = targetSlotInfo.isNewRow ? ` (New Child Row ${targetRowNum})` : ` (Row ${targetRowNum})`;
        logDetails.push(
          `[Confirmed] Applied part-payment split for Invoice ${preferredRef}: Row ${primaryLoc.rowNumber} Slot ${primaryLoc.slot} = £${jobPaidShare.toFixed(2)} (Part-paid (received)), Slot ${targetSlot}${rowNote} = £${jobDueShare.toFixed(2)} (Part-paid (balance), ${calculatedDays} days to pay) on ${client} | ${jobName}`
        );
      }
    });
  });

  // Part 2: Fully-paid part-payment invoices
  fullyPaidInvs.forEach((inv, refKey) => {
    const locations = getLocationsForInvoice_(inv, refKey);
    if (!locations || locations.length === 0) return;

    let balanceLocs = locations.filter((l) => l.status.toLowerCase().includes("balance"));
    if (balanceLocs.length === 0) {
      const paidD = parsePaymentDate_(inv.paidDate);
      if (paidD && locations.length > 1) {
        const sameJobTranches = locations.some(
          (l, idx) =>
            idx > 0 && (l.rowNumber === locations[0].rowNumber || (l.jobGroup && l.jobGroup === locations[0].jobGroup))
        );
        if (sameJobTranches) {
          const anyMatchesFinalDate = locations.some((l) => {
            const sendD = parsePaymentDate_(l.sendDate || locations[0].sendDate);
            if (!sendD) return false;
            const targetDays = Math.max(0, calculateDaysBetween_(sendD, paidD));
            return parseInt(l.days, 10) === targetDays;
          });
          if (!anyMatchesFinalDate) {
            let latestLoc = locations[locations.length - 1];
            let maxDays = -Infinity;
            locations.forEach((l) => {
              if (l.status.toLowerCase().includes("part-paid") && !l.status.toLowerCase().includes("balance")) return;
              const curDays = parseInt(l.days, 10);
              const val = Number.isNaN(curDays) ? -1 : curDays;
              if (val >= maxDays) {
                maxDays = val;
                latestLoc = l;
              }
            });
            if (latestLoc) balanceLocs = [latestLoc];
          }
        }
      }
      if (balanceLocs.length === 0) return;
    }

    let invoiceUpdated = false;
    balanceLocs.forEach((balLoc) => {
      const group = balLoc.jobGroup;
      const parentRowArr = group ? confirmedData[group.parentRow - 1] : null;
      const isRetainerJob =
        group &&
        parentRowArr &&
        !isVariableRetainerRow_(parentRowArr) &&
        (group.isRetainer ||
          (group.childRows.length > 0 &&
            colType !== -1 &&
            String(parentRowArr[colType] || "").trim().toLowerCase() === "retainer"));
      if (group && balLoc.rowNumber === group.parentRow && isRetainerJob) {
        clearPartPaidSlot_(balLoc);
        invoiceUpdated = true;
        logDetails.push(
          `[Confirmed] Cleaned up misplaced balance slot on Parent Row ${balLoc.rowNumber} Slot ${balLoc.slot} for fully-paid Invoice ${balLoc.ref}`
        );
        return;
      }

      if (balLoc.status !== "Paid") {
        changeLog.push({ row: balLoc.rowNumber, col: slotCols[balLoc.slot].status + 1, value: "Paid" });
        if (confirmedData[balLoc.rowIndex]) confirmedData[balLoc.rowIndex][slotCols[balLoc.slot].status] = "Paid";
        invoiceUpdated = true;
      }

      const sendDateVal = balLoc.sendDate || (locations[0] ? locations[0].sendDate : null);
      if (inv.paidDate && sendDateVal) {
        const sendD = parsePaymentDate_(sendDateVal);
        const paidD = parsePaymentDate_(inv.paidDate);
        if (sendD && paidD && !Number.isNaN(sendD.getTime()) && !Number.isNaN(paidD.getTime())) {
          const finalDays = Math.max(0, calculateDaysBetween_(sendD, paidD));
          const currentDays = parseInt(balLoc.days, 10);
          if (currentDays !== finalDays) {
            changeLog.push({ row: balLoc.rowNumber, col: slotCols[balLoc.slot].days + 1, value: finalDays });
            if (confirmedData[balLoc.rowIndex]) confirmedData[balLoc.rowIndex][slotCols[balLoc.slot].days] = finalDays;
            invoiceUpdated = true;
          }
        }
      }
    });

    const nonBalanceLocs = locations.filter((l) => !l.status.toLowerCase().includes("balance"));
    nonBalanceLocs.forEach((primLoc) => {
      if (primLoc.status !== "Paid") {
        changeLog.push({ row: primLoc.rowNumber, col: slotCols[primLoc.slot].status + 1, value: "Paid" });
        if (confirmedData[primLoc.rowIndex]) confirmedData[primLoc.rowIndex][slotCols[primLoc.slot].status] = "Paid";
        invoiceUpdated = true;
      }
    });

    if (invoiceUpdated) {
      updateCount++;
      const primaryLoc = nonBalanceLocs[0] || locations[0];
      logDetails.push(
        `[Confirmed] Resolved fully-paid Invoice ${primaryLoc.ref}: Updated balance slot to Paid (preserving individual payment tranches and cashflow timing).`
      );
    }
  });

  if (changeLog.length > 0) applyPushChanges_(confirmedTab, changeLog, nowDate);
  return { count: updateCount, logs: logDetails };
}

// ============================================================================
// 5. RETAINER AUDIT & VARIABLE RETAINER RUNWAY (`5_Agent_Receiver.gs:1393-2180`)
// ============================================================================

function rollVariableRetainerRunways_(confirmedTab, targetDay, defaultDays, logs, nowDate = new Date()) {
  if (!confirmedTab || confirmedTab.name !== "Confirmed") return 0;
  const freshData = confirmedTab.getValues();
  if (freshData.length < 2) return 0;

  const headers = (freshData[0] || []).map((h) => String(h || "").trim().toLowerCase());
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (name) => {
    const idx = headers.indexOf(name.toLowerCase());
    if (idx !== -1) return idx;
    return normHeaders.indexOf(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
  };

  const colClient = getIdx("Client");
  const colJob = getIdx("Job name");
  const colCode = getIdx("Project code");
  const colConfDate = getIdx("Date conf");
  const colLead = getIdx("Lead src");
  const colVAT = getIdx("VAT?");
  const colType = getIdx("Project / retainer");
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colRevenue = getIdx("Revenue (Proj total / Ongoing pm) - excl VAT");
  let colDirectCost = getIdx("Direct costs (Proj total / Ongoing pm) - excl VAT");
  if (colDirectCost === -1) colDirectCost = getIdx("Direct costs - excl VAT");
  if (colDirectCost === -1 && headers.length > 33) colDirectCost = 33;
  const colInv1Amt = getIdx("Project invoice 1 / monthly retainer (excl VAT)");
  const colInv1SendDate = getIdx("Inv 1 SEND date");
  const colInv1Days = getIdx("Inv 1 days to pay");
  const colInv1Ref = getIdx("Inv 1 ref");
  const colRech = getIdx("Recharged expenses (excl VAT)");
  if (colClient === -1 || colJob === -1 || colType === -1 || colStart === -1 || colEnd === -1) return 0;

  const parseMoney = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    const n = parseFloat(String(v || "").replace(/[^0-9.-]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const parseDateSafe = (d) => {
    if (!d) return null;
    if (d instanceof Date) return Number.isNaN(d.getTime()) ? null : d;
    if (typeof d === "number" && d > 20000 && d < 70000) {
      return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
    }
    const dt = new Date(d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  };
  const isRowPopulatedInZones_ = (row) => {
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, 62).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    return z1 || z2 || z3 || z4;
  };

  const seriesMap = Object.create(null);
  let trueLastRow = 1;
  for (let r = freshData.length - 1; r >= 1; r--) {
    if (isRowPopulatedInZones_(freshData[r])) {
      trueLastRow = r + 1;
      break;
    }
  }

  for (let i = 1; i < freshData.length; i++) {
    const row = freshData[i];
    if (!isVariableRetainerRow_(row)) continue;
    const rawRev = parseMoney(row[colRevenue]);
    const rawStart = parseDateSafe(row[colStart]);
    if (!rawStart) continue;
    const tag = parseVariableRetainerTag_(row[30]);
    const client = String(row[colClient] || "").trim();
    const jobNameRaw = String(row[colJob] || "").trim();
    const derivedSeries = tag && tag.series ? tag.series : jobNameRaw.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    if (!client || !derivedSeries) continue;

    const key = `${client.toLowerCase()}||${derivedSeries.toLowerCase()}`;
    if (!seriesMap[key]) {
      seriesMap[key] = {
        client,
        series: derivedSeries,
        tag,
        baseRev: tag && tag.baseRev > 0 ? tag.baseRev : rawRev,
        baseDc: tag && tag.baseDc > 0 ? tag.baseDc : parseMoney(colDirectCost !== -1 ? row[colDirectCost] : 0),
        sendDay: tag && tag.sendDay ? tag.sendDay : targetDay || 28,
        endStr: tag && tag.end ? tag.end : "",
        latestMonthYm: -1,
        latestRowIdx: i,
        monthSet: new Set(),
      };
    }
    const ym = rawStart.getFullYear() * 12 + rawStart.getMonth();
    seriesMap[key].monthSet.add(ym);
    if (ym >= seriesMap[key].latestMonthYm) {
      seriesMap[key].latestMonthYm = ym;
      seriesMap[key].latestRowIdx = i;
      if (tag && tag.series) seriesMap[key].tag = tag;
      if (tag && tag.baseRev > 0) seriesMap[key].baseRev = tag.baseRev;
      if (tag && tag.baseDc > 0) seriesMap[key].baseDc = tag.baseDc;
      if (tag && tag.end) seriesMap[key].endStr = tag.end;
    }
  }

  const now = new Date(nowDate);
  const currentYm = now.getFullYear() * 12 + now.getMonth();
  const maxRunwayYm = currentYm + 18;
  const seriesGroupsToCreate = [];
  let totalRowsToCreate = 0;

  Object.keys(seriesMap).forEach((k) => {
    const entry = seriesMap[k];
    if (entry.latestMonthYm < 0 || entry.baseRev <= 0) return;

    let endYm = maxRunwayYm;
    if (entry.endStr && entry.endStr !== "31-Dec-2050") {
      const parsedEnd = parseDateSafe(entry.endStr);
      if (parsedEnd) endYm = Math.min(maxRunwayYm, parsedEnd.getFullYear() * 12 + parsedEnd.getMonth());
    }
    if (endYm <= entry.latestMonthYm) return;

    const monthsToAdd = [];
    const startBuildYm = Math.max(entry.latestMonthYm + 1, currentYm);
    for (let ym = startBuildYm; ym <= endYm; ym++) {
      if (entry.monthSet.has(ym)) continue;
      monthsToAdd.push(ym);
    }
    if (monthsToAdd.length === 0) return;

    // Advance past any contiguous overflow/child rows belonging to the latest month row
    let insertAfterIdx = entry.latestRowIdx;
    const anchorClient = String(freshData[insertAfterIdx]?.[colClient] || "").trim().toLowerCase();
    const anchorJob = String(freshData[insertAfterIdx]?.[colJob] || "").trim().toLowerCase();
    while (insertAfterIdx + 1 < freshData.length) {
      const nextR = freshData[insertAfterIdx + 1] || [];
      const nClient = String(nextR[colClient] || "").trim().toLowerCase();
      const nJob = String(nextR[colJob] || "").trim().toLowerCase();
      const nType = String(nextR[colType] || "").trim();
      const nStart = nextR[colStart];
      const nVarTag = String(nextR[30] || "").trim();
      if (
        nClient === anchorClient &&
        nJob === anchorJob &&
        !nType &&
        (nStart === "" || nStart === null || nStart === undefined) &&
        nVarTag.indexOf("[VarRetainer]") !== 0
      ) {
        insertAfterIdx++;
      } else {
        break;
      }
    }

    seriesGroupsToCreate.push({
      entry,
      templateRow: freshData[entry.latestRowIdx],
      latestRowNum: entry.latestRowIdx + 1,
      insertAfterRow1: insertAfterIdx + 1,
      months: monthsToAdd,
    });
    totalRowsToCreate += monthsToAdd.length;
  });

  if (totalRowsToCreate === 0) return 0;

  // Insert bottom-most series first so row movements do not shift earlier insertAfterRow1 targets
  seriesGroupsToCreate.sort((a, b) => b.insertAfterRow1 - a.insertAfterRow1);

  const currentMax = confirmedTab.getMaxRows();
  const availableEmpty = currentMax - (trueLastRow + 1);
  if (availableEmpty < totalRowsToCreate) {
    confirmedTab.insertRowsAfter(currentMax, totalRowsToCreate - availableEmpty + 5);
  }

  const lastColCount = confirmedTab.getLastColumn();
  const zoneScanCols = Math.min(96, lastColCount);
  const formulaCache = Object.create(null);
  const getTemplateFormulas = (rowNum) => {
    if (!formulaCache[rowNum]) {
      formulaCache[rowNum] = confirmedTab.getFormulas(rowNum, 1, 1, lastColCount)[0];
    }
    return formulaCache[rowNum];
  };

  let created = 0;
  for (const group of seriesGroupsToCreate) {
    const { entry, templateRow, latestRowNum, insertAfterRow1, months } = group;
    const count = months.length;
    const tFormulas = getTemplateFormulas(latestRowNum);
    const revHasFormula = colRevenue !== -1 && Boolean(tFormulas[colRevenue]);
    const dcHasFormula = colDirectCost !== -1 && Boolean(tFormulas[colDirectCost]);
    const invAmtHasFormula = colInv1Amt !== -1 && Boolean(tFormulas[colInv1Amt]);

    let destStartRow1 = insertAfterRow1 + 1;
    if (destStartRow1 <= trueLastRow) {
      let sourceStartRow = trueLastRow + 2;
      while (sourceStartRow + count - 1 <= confirmedTab.getMaxRows()) {
        const blockVals = confirmedTab.getValues(sourceStartRow, 1, count, zoneScanCols);
        if (!blockVals.some((r) => isRowPopulatedInZones_(r))) break;
        sourceStartRow++;
      }
      if (sourceStartRow + count - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), count + 5);
      }
      confirmedTab.moveRows(sourceStartRow, count, destStartRow1);
      confirmedTab.unhideRow(destStartRow1, count);
      trueLastRow += count;
    } else {
      while (destStartRow1 <= confirmedTab.getMaxRows()) {
        const destVals = confirmedTab.getValues(destStartRow1, 1, count, zoneScanCols);
        if (!destVals.some((r) => isRowPopulatedInZones_(r))) break;
        destStartRow1++;
      }
      if (destStartRow1 + count - 1 > confirmedTab.getMaxRows()) {
        confirmedTab.insertRowsAfter(confirmedTab.getMaxRows(), count + 5);
      }
    }

    for (let mIdx = 0; mIdx < count; mIdx++) {
      const ym = months[mIdx];
      const writeRow = destStartRow1 + mIdx;
      const y = Math.floor(ym / 12);
      const m = ym % 12;
      const maxDay = new Date(y, m + 1, 0).getDate();
      const startDate = new Date(y, m, 1);
      const endDate = new Date(y, m + 1, 0);
      const sendDate = new Date(y, m, Math.min(entry.sendDay || 28, maxDay));
      const mName = `${MONTHS_SHORT_3[m]} ${y}`;
      const jobTitle = `${entry.series} - ${mName}`;
      const endTag = entry.endStr || "31-Dec-2050";
      const cleanTagSeries = String(entry.series || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
      const aeTag = `[VarRetainer] ${cleanTagSeries} | baseRev:${entry.baseRev} | baseDC:${entry.baseDc} | end:${endTag} | day:${entry.sendDay}`;

      const setSafe = (colIdx0, val, isText = false) => {
        if (colIdx0 === -1) return;
        const safe = sanitizeSheetCell_(val);
        confirmedTab.setCell(writeRow, colIdx0 + 1, safe, { isRef: isText });
      };

      setSafe(colClient, entry.client);
      setSafe(colJob, jobTitle);
      if (colCode !== -1 && templateRow[colCode]) setSafe(colCode, templateRow[colCode]);
      if (colConfDate !== -1) setSafe(colConfDate, "");
      if (colLead !== -1 && templateRow[colLead]) setSafe(colLead, templateRow[colLead]);
      if (colVAT !== -1 && templateRow[colVAT]) setSafe(colVAT, templateRow[colVAT]);
      setSafe(30, aeTag, true);
      setSafe(colType, "Retainer");
      setSafe(colStart, startDate);
      setSafe(colEnd, endDate);

      if (revHasFormula && colRevenue === 32) {
        if (!confirmedTab.getFormula(writeRow, 9)) setSafe(8, entry.baseRev);
      } else if (colRevenue !== -1 && !confirmedTab.getFormula(writeRow, colRevenue + 1)) {
        setSafe(colRevenue, entry.baseRev);
      }

      if (dcHasFormula && colDirectCost === 33) {
        if (!confirmedTab.getFormula(writeRow, 11)) setSafe(10, entry.baseDc);
      } else if (colDirectCost !== -1 && !confirmedTab.getFormula(writeRow, colDirectCost + 1)) {
        setSafe(colDirectCost, entry.baseDc);
      }

      if (colInv1Amt !== -1 && !invAmtHasFormula && !confirmedTab.getFormula(writeRow, colInv1Amt + 1)) {
        setSafe(colInv1Amt, entry.baseRev);
      }
      if (colInv1SendDate !== -1) setSafe(colInv1SendDate, sendDate);
      if (colInv1Days !== -1) setSafe(colInv1Days, defaultDays || 30);
      if (colInv1Ref !== -1) {
        const rand = Math.floor(1000 + Math.random() * 9000);
        setSafe(colInv1Ref, `PLACE-INV-${MONTHS_SHORT_3[m]}-${String(y).slice(-2)}-${rand}`, true);
      }

      if (writeRow > trueLastRow) trueLastRow = writeRow;
      created++;
      logs.push(`[Variable Retainers - Confirmed] Rolled runway row ${writeRow}: ${entry.client} | ${jobTitle}`);
    }
  }

  return created;
}

export function runRetainerSheetAudit_({
  confirmedTab,
  alertTab,
  targetDay = 28,
  defaultDays = 30,
  retainerDurMode = "Raw date rounding",
  nowDate = new Date(),
} = {}) {
  const sheetName = confirmedTab.name;
  const data = confirmedTab.getValues();
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (name) => {
    const idx = headers.indexOf(name.toLowerCase());
    if (idx !== -1) return idx;
    return normHeaders.indexOf(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
  };

  const isConfTab = sheetName === "Confirmed";
  const colClient = getIdx("Client");
  const colJob = getIdx("Job name");
  const colRevenue = getIdx("Revenue (Proj total / Ongoing pm) - excl VAT");
  const colRech = isConfTab ? getIdx("Recharged expenses (excl VAT)") : -1;
  const colVAT = getIdx("VAT?");
  const colType = getIdx("Project / retainer");
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colInv1Amt = getIdx("Project invoice 1 / monthly retainer (excl VAT)");
  const colInv1Rech = isConfTab ? getIdx("Inv 1 of which rechgd") : -1;
  const colInv1Date = getIdx("Inv 1 SEND date");

  const parseMoney = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };

  if (colType === -1 || colRevenue === -1 || colStart === -1 || colEnd === -1) {
    return { count: 0, logs: ["Error: Missing critical columns in " + sheetName], flagAlertSheet: false };
  }

  let trueLastRow = 0;
  const z3EndCol = isConfTab ? 62 : 60;
  for (let r = data.length - 1; r >= 0; r--) {
    const row = data[r];
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, z3EndCol).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    if (z1 || z2 || z3 || z4) {
      trueLastRow = r + 1;
      break;
    }
  }

  let fixesApplied = 0;
  const jobsToExpand = [];
  const logs = [];
  const rangesToClear = [];
  let flagAlertSheet = false;

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[colClient] && !row[colJob]) continue;
    const rawType = String(row[colType]);
    if (isVariableRetainerRow_(row)) continue;

    if (rawType.trim().toLowerCase().includes("retainer")) {
      const parseDateSafe = (d, fallback) => {
        if (d === null || d === undefined || d === "") return fallback;
        if (d instanceof Date) return Number.isNaN(d.getTime()) ? fallback : d;
        if (typeof d === "number" && d > 20000 && d < 90000) {
          return new Date(EPOCH_1899_MS + Math.round(d * 86400000));
        }
        const s = String(d).trim();
        if (/^\d{5}(?:\.\d+)?$/.test(s)) {
          const n = parseFloat(s);
          if (n > 20000 && n < 90000) return new Date(EPOCH_1899_MS + Math.round(n * 86400000));
        }
        const parsed = new Date(d);
        return Number.isNaN(parsed.getTime()) ? fallback : parsed;
      };

      const monthlyFee = parseMoney(row[colRevenue]);
      const start = parseDateSafe(row[colStart], null);
      const end = parseDateSafe(row[colEnd], new Date(2050, 11, 31));
      if (monthlyFee <= 0 || !start || Number.isNaN(start.getTime())) continue;
      if (end && !Number.isNaN(end.getTime()) && end.getFullYear() < 2035 && end.getTime() < start.getTime()) continue;

      const parentRechAmt = colInv1Rech !== -1 ? parseMoney(row[colInv1Rech]) : 0;
      const parentInvAmt = Math.max(0, parseMoney(row[colInv1Amt]) - parentRechAmt);
      if (parentInvAmt > 0) continue;

      const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");
      const parentJobFuzzy = fuzzy(row[colJob]);

      let childCount = 0;
      let lastDate = new Date(start);
      let maxChildDate = null;
      const childEntries = [];

      for (let j = i + 1; j < data.length; j++) {
        const nextRow = data[j];
        if (nextRow[colStart] || parseMoney(nextRow[colRevenue]) > 0 || (colRech !== -1 && parseMoney(nextRow[colRech]) > 0)) {
          break;
        }
        if (fuzzy(nextRow[colJob]) === parentJobFuzzy) {
          childCount++;
          const childRechAmt = colInv1Rech !== -1 ? parseMoney(nextRow[colInv1Rech]) : 0;
          const amt = Math.max(0, parseMoney(nextRow[colInv1Amt]) - childRechAmt);
          const rowDate = parseDateSafe(nextRow[colInv1Date], null);
          if (rowDate) {
            if (!maxChildDate || rowDate.getTime() > maxChildDate.getTime()) maxChildDate = rowDate;
            lastDate = maxChildDate;
          }
          childEntries.push({ rowIdx: j, date: rowDate, amt });
        } else {
          break;
        }
      }

      let childDates = childEntries.map((e) => e.date).filter(Boolean);
      const childAmts = childEntries.map((e) => e.amt).filter((a) => a > 0);

      let intervalMonths = 1;
      const rawTypeLower = rawType.trim().toLowerCase();
      if (rawTypeLower.includes("quarter")) intervalMonths = 3;
      else if (rawTypeLower.includes("semi-annual") || rawTypeLower.includes("semiannual") || rawTypeLower.includes("half"))
        intervalMonths = 6;
      else if (rawTypeLower.includes("annual") || rawTypeLower.includes("year")) intervalMonths = 12;
      else if (rawTypeLower.includes("bi-month") || rawTypeLower.includes("bimonth")) intervalMonths = 2;
      else if (rawTypeLower.includes("month")) intervalMonths = 1;
      else {
        let inferredFromAmount = 0;
        if (monthlyFee > 0 && childAmts.length > 0) {
          const candidateMultiples = [2, 3, 6, 12];
          for (let mi = 0; mi < candidateMultiples.length; mi++) {
            const m = candidateMultiples[mi];
            if (childAmts.every((a) => Math.abs(a / monthlyFee - m) <= 0.15)) {
              inferredFromAmount = m;
              break;
            }
          }
        }
        if (inferredFromAmount > 0 && (childDates.length < 2 || inferredFromAmount >= 3)) {
          intervalMonths = inferredFromAmount;
        } else if (childDates.length >= 2) {
          const sortedDates = childDates.slice().sort((a, b) => a.getTime() - b.getTime());
          const diffs = [];
          for (let k = 0; k < sortedDates.length - 1; k++) {
            const cd1 = sortedDates[k];
            const cd2 = sortedDates[k + 1];
            const calDiff = cd2.getFullYear() * 12 + cd2.getMonth() - (cd1.getFullYear() * 12 + cd1.getMonth());
            if (calDiff > 0) diffs.push(calDiff);
          }
          if (diffs.length > 0) {
            const counts = Object.create(null);
            let maxC = 0;
            let modeInt = 1;
            for (const val of diffs) {
              counts[val] = (counts[val] || 0) + 1;
              if (counts[val] > maxC) {
                maxC = counts[val];
                modeInt = val;
              }
            }
            intervalMonths = modeInt;
          }
        }
      }

      if (childCount === 0) {
        const prevMonth = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
        const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
        lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(targetDay, maxDayPrev));
      }

      const isFiniteEnd = end && !Number.isNaN(end.getTime()) && end.getFullYear() < 2035;
      const safeDuration = isFiniteEnd ? computeInclusiveRetainerMonths_(start, end, retainerDurMode) : 999;
      const effectiveEndVal = isFiniteEnd
        ? start.getFullYear() * 12 + start.getMonth() + safeDuration - 1
        : 2050 * 12 + 11;

      let timingMonthAdjust = 0;
      if (childDates.length > 0 && !Number.isNaN(start.getTime())) {
        const firstSent = childDates[0];
        const firstWindowStart = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
        const firstWindowEnd = new Date(start.getFullYear(), start.getMonth() + 2 * intervalMonths, 0, 23, 59, 59);
        if (firstSent.getTime() >= firstWindowStart.getTime() && firstSent.getTime() <= firstWindowEnd.getTime()) {
          let beforeVotes = 0;
          let duringVotes = 0;
          let afterVotes = 0;
          for (let di = 0; di < childDates.length; di++) {
            const sent = childDates[di];
            const prevStart = new Date(start.getFullYear(), start.getMonth() + (di - 1) * intervalMonths, 1);
            const prevEnd = new Date(start.getFullYear(), start.getMonth() + di * intervalMonths, 0, 23, 59, 59);
            const pStart = new Date(start.getFullYear(), start.getMonth() + di * intervalMonths, 1);
            const pEnd = new Date(start.getFullYear(), start.getMonth() + (di + 1) * intervalMonths, 0, 23, 59, 59);
            const nextStart = new Date(start.getFullYear(), start.getMonth() + (di + 1) * intervalMonths, 1);
            const nextEnd = new Date(start.getFullYear(), start.getMonth() + (di + 2) * intervalMonths, 0, 23, 59, 59);
            if (sent.getTime() >= prevStart.getTime() && sent.getTime() <= prevEnd.getTime()) beforeVotes++;
            else if (sent.getTime() >= nextStart.getTime() && sent.getTime() <= nextEnd.getTime()) afterVotes++;
            else if (sent.getTime() >= pStart.getTime() && sent.getTime() <= pEnd.getTime()) duringVotes++;
          }
          const totalVotes = beforeVotes + duringVotes + afterVotes;
          if (totalVotes > 0) {
            if (beforeVotes / totalVotes >= 2 / 3) timingMonthAdjust = 1;
            else if (afterVotes / totalVotes >= 2 / 3) timingMonthAdjust = -1;
          }
        }
      }

      if (childCount > 0) {
        let stopTrimming = false;
        let trimCount = 0;
        for (let c = childCount - 1; c >= 0; c--) {
          if (stopTrimming) break;
          const childDataIdx = i + 1 + c;
          let childMonthVal = 0;
          const rowDateRaw = data[childDataIdx][colInv1Date];
          const parsedRowDate = parseDateSafe(rowDateRaw, null);
          if (parsedRowDate) {
            childMonthVal = parsedRowDate.getFullYear() * 12 + parsedRowDate.getMonth();
          } else {
            const childStart = new Date(start);
            childStart.setMonth(childStart.getMonth() + c * intervalMonths);
            childMonthVal = childStart.getFullYear() * 12 + childStart.getMonth();
          }

          if (childMonthVal + timingMonthAdjust > effectiveEndVal) {
            let hasActual = false;
            for (let s = 1; s <= 3; s++) {
              const possibleInvRefs = [`Inv ${s} no`, `Invoice ${s} number`, `Inv ${s} id`, `Inv ${s} ref`];
              let invRefCol = -1;
              for (const pr of possibleInvRefs) {
                const idx = getIdx(pr);
                if (idx !== -1) {
                  invRefCol = idx;
                  break;
                }
              }
              const invRef = invRefCol !== -1 ? String(data[childDataIdx][invRefCol] || "").toUpperCase() : "";
              if (invRef && invRef !== "0" && !isPlaceholderInvoice_(invRef)) hasActual = true;

              const possibleExpRefs = [`Direct inv ${s} app id`, `Dir inv ${s} app id`];
              let expRefCol = -1;
              for (const pr of possibleExpRefs) {
                const idx = getIdx(pr);
                if (idx !== -1) {
                  expRefCol = idx;
                  break;
                }
              }
              const expRef = expRefCol !== -1 ? String(data[childDataIdx][expRefCol] || "").toUpperCase() : "";
              if (expRef && expRef !== "0" && !isPlaceholderExpense_(expRef)) hasActual = true;
            }

            if (hasActual) {
              stopTrimming = true;
              logs.push(
                `⚠️ WARNING: Retainer shrunk, but unable to trim excess child row ${childDataIdx + 1} for ${row[colClient]} | ${row[colJob]} due to actuals in row.`
              );
              flagAlertSheet = true;
            } else {
              const rowNum = childDataIdx + 1;
              rangesToClear.push(`A${rowNum}:AN${rowNum}`);
              rangesToClear.push(isConfTab ? `AP${rowNum}:BJ${rowNum}` : `AP${rowNum}:BH${rowNum}`);
              rangesToClear.push(`BX${rowNum}:CR${rowNum}`);
              confirmedTab.shiftRowGroupDepth(rowNum, 1, -1);
              confirmedTab.unhideRow(rowNum, 1);
              trimCount++;
              flagAlertSheet = true;
            }
          } else {
            stopTrimming = true;
          }
        }

        if (trimCount > 0) {
          logs.push(
            `[Retainers - ${sheetName}] Trimmed ${trimCount} excess child row(s) (Parent Row: ${i + 1}) for ${row[colClient]} | ${row[colJob]}`
          );
          fixesApplied++;
          childEntries.splice(Math.max(0, childEntries.length - trimCount), trimCount);
          childCount = childEntries.length;
          childDates = childEntries.map((e) => e.date).filter(Boolean);
          if (childDates.length > 0) {
            lastDate = childDates.reduce((m, d) => (d.getTime() > m.getTime() ? d : m), childDates[0]);
          } else {
            const prevMonthT = new Date(start.getFullYear(), start.getMonth() - intervalMonths, 1);
            const maxDayPrevT = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth() + 1, 0).getDate();
            lastDate = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth(), Math.min(targetDay, maxDayPrevT));
          }
        }
      }

      const today = new Date(nowDate);
      const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
      const endVal = effectiveEndVal;
      if (isFiniteEnd && effectiveEndVal < currentMonthVal) continue;

      let pastCount = 0;
      childDates.forEach((d) => {
        if (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal) pastCount++;
      });
      if (childDates.length === 0) {
        let probeIdx = 1;
        while (true) {
          const probeDate = new Date(lastDate.getFullYear(), lastDate.getMonth() + probeIdx * intervalMonths, 1);
          const probeVal = probeDate.getFullYear() * 12 + probeDate.getMonth();
          if (probeVal > currentMonthVal || probeVal > endVal) break;
          pastCount++;
          probeIdx++;
        }
      }

      const targetCount = pastCount + Math.ceil(18 / intervalMonths);
      const perInvoiceFee = Math.round(monthlyFee * intervalMonths * 100) / 100;

      if (childCount < targetCount) {
        let maxToAdd = targetCount - childCount;
        if (isFiniteEnd) {
          const maxTotalRows = Math.max(1, Math.ceil(safeDuration / intervalMonths));
          const maxByRowCount = Math.max(0, maxTotalRows - childCount);
          let coveredMonths = 0;
          for (let ce = 0; ce < childEntries.length; ce++) {
            const cAmt = childEntries[ce].amt;
            coveredMonths +=
              cAmt > 0 && monthlyFee > 0 ? Math.max(1, Math.round(cAmt / monthlyFee)) : intervalMonths;
          }
          const maxByCovered = Math.ceil(Math.max(0, safeDuration - coveredMonths) / intervalMonths);
          maxToAdd = Math.min(maxToAdd, maxByRowCount, maxByCovered);
        }
        let rowsToAdd = 0;
        for (let k = 0; k < maxToAdd; k++) {
          const nextTestDate = new Date(lastDate.getFullYear(), lastDate.getMonth() + (k + 1) * intervalMonths, 1);
          const testVal = nextTestDate.getFullYear() * 12 + nextTestDate.getMonth();
          if (testVal + timingMonthAdjust > endVal) break;
          rowsToAdd++;
        }
        if (rowsToAdd > 0) {
          jobsToExpand.push({
            parentRow: i + 1,
            insertAfter: i + 1 + childCount,
            count: rowsToAdd,
            baseDate: lastDate,
            sendDay: childDates.length > 0 ? lastDate.getDate() : targetDay,
            client: row[colClient],
            job: row[colJob],
            fee: perInvoiceFee,
            vat: colVAT !== -1 ? row[colVAT] : "",
            interval: intervalMonths,
          });
          logs.push(
            `[Retainers - ${sheetName}] Added ${rowsToAdd} child row(s) (Parent Row: ${i + 1}) for ${row[colClient]} | ${row[colJob]}`
          );
        }
      }
    }
  }

  const hasVarRetainers = isConfTab && data.some((r, idx) => idx > 0 && isVariableRetainerRow_(r));
  if (jobsToExpand.length === 0 && fixesApplied === 0 && !hasVarRetainers) {
    return { count: 0, logs: [], flagAlertSheet: false };
  }

  for (const a1 of rangesToClear) {
    confirmedTab.clearA1Range(a1);
  }

  if (jobsToExpand.length > 0) {
    jobsToExpand.sort((a, b) => b.insertAfter - a.insertAfter);
  }

  const isRowPopulatedInZones_ = (row) => {
    const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
    const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
    const z3 = row.slice(41, z3EndCol).some((c) => c !== "" && c !== null);
    const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
    return z1 || z2 || z3 || z4;
  };

  const colInv1SendDate = getIdx("Inv 1 SEND date");
  const colInv1Days = getIdx("Inv 1 days to pay");
  const zoneScanCols = Math.min(96, confirmedTab.getLastColumn());

  jobsToExpand.forEach((job) => {
    const rowsToCreate = job.count;
    let currentMax = confirmedTab.getMaxRows();
    let availableEmpty = currentMax - (trueLastRow + 1);
    if (availableEmpty < rowsToCreate) {
      confirmedTab.insertRowsAfter(currentMax, rowsToCreate - availableEmpty + 5);
      currentMax = confirmedTab.getMaxRows();
    }

    let sourceStartRow = trueLastRow + 2;
    const checkVals = confirmedTab.getValues(sourceStartRow, 1, rowsToCreate, zoneScanCols);
    if (checkVals.some(isRowPopulatedInZones_)) {
      const freshData = confirmedTab.getValues(1, 1, currentMax, zoneScanCols);
      for (let r = freshData.length - 1; r >= 0; r--) {
        if (isRowPopulatedInZones_(freshData[r])) {
          trueLastRow = r + 1;
          break;
        }
      }
      availableEmpty = currentMax - (trueLastRow + 1);
      if (availableEmpty < rowsToCreate) {
        confirmedTab.insertRowsAfter(currentMax, rowsToCreate - availableEmpty + 5);
      }
      sourceStartRow = trueLastRow + 2;
    }

    confirmedTab.moveRows(sourceStartRow, rowsToCreate, job.insertAfter + 1);
    trueLastRow += rowsToCreate;

    const startWriteRow = job.insertAfter + 1;
    const cleanClient = sanitizeSheetCell_(job.client);
    const cleanJob = sanitizeSheetCell_(job.job);
    const cleanVat = colVAT !== -1 ? sanitizeSheetCell_(job.vat) : "";

    const clientVals = [];
    const jobVals = [];
    const clientJobVals = [];
    const vatVals = [];
    const feeVals = [];
    const dateVals = [];
    const daysVals = [];
    const dateDaysVals = [];

    for (let m = 0; m < rowsToCreate; m++) {
      const monthOffset = (m + 1) * job.interval;
      const desiredDay = job.sendDay || targetDay;
      const targetMonthFirst = new Date(job.baseDate.getFullYear(), job.baseDate.getMonth() + monthOffset, 1);
      const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
      const invDate = new Date(
        targetMonthFirst.getFullYear(),
        targetMonthFirst.getMonth(),
        Math.min(desiredDay, maxDaysInMonth)
      );
      clientVals.push([cleanClient]);
      jobVals.push([cleanJob]);
      clientJobVals.push([cleanClient, cleanJob]);
      vatVals.push([cleanVat]);
      feeVals.push([job.fee]);
      dateVals.push([invDate]);
      daysVals.push([defaultDays]);
      dateDaysVals.push([invDate, defaultDays]);
    }

    if (colClient !== -1 && colJob === colClient + 1) {
      confirmedTab.setRangeValues(startWriteRow, colClient + 1, clientJobVals);
    } else {
      if (colClient !== -1) confirmedTab.setRangeValues(startWriteRow, colClient + 1, clientVals);
      if (colJob !== -1) confirmedTab.setRangeValues(startWriteRow, colJob + 1, jobVals);
    }
    if (colVAT !== -1) confirmedTab.setRangeValues(startWriteRow, colVAT + 1, vatVals);
    if (colInv1Amt !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1Amt + 1, feeVals);
    if (colInv1SendDate !== -1 && colInv1Days === colInv1SendDate + 1) {
      confirmedTab.setRangeValues(startWriteRow, colInv1SendDate + 1, dateDaysVals);
    } else {
      if (colInv1SendDate !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1SendDate + 1, dateVals);
      if (colInv1Days !== -1) confirmedTab.setRangeValues(startWriteRow, colInv1Days + 1, daysVals);
    }

    if (confirmedTab.getRowGroupDepth(startWriteRow) === 0) {
      confirmedTab.shiftRowGroupDepth(startWriteRow, rowsToCreate, 1);
    }
    fixesApplied++;
  });

  if (hasVarRetainers) {
    const varFixes = rollVariableRetainerRunways_(confirmedTab, targetDay, defaultDays, logs, nowDate);
    if (varFixes > 0) {
      fixesApplied += varFixes;
      flagAlertSheet = true;
    }
  }
  if (flagAlertSheet && alertTab) {
    alertTab.setCell(2, 44, true, { recordRemote: false }); // DataChgAlert!AR2
  }

  return { count: fixesApplied, logs, flagAlertSheet };
}

export function evaluateProcessRetainerAudit_({
  keyInfoTab,
  alertTab,
  confirmedTab,
  nowDate = new Date(),
} = {}) {
  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return { count: 0, logs: ["Error: Retainer Audit - " + e.message], hasError: true, error: e.message };
  }
  if (!confirmedTab) {
    return {
      count: 0,
      logs: ["Error: Retainer Audit - 'Confirmed' sheet not found in Client Spreadsheet."],
      hasError: true,
      error: "'Confirmed' sheet not found in Client Spreadsheet.",
    };
  }
  const retainerDayVal = alertTab ? getTabCellValue_(alertTab, "B51") : "";
  const targetDay = parseInt(retainerDayVal, 10) > 0 ? parseInt(retainerDayVal, 10) : 28;
  const defaultDays = parseInt(alertTab ? getTabCellValue_(alertTab, "B52") : "", 10) || 30;
  const retainerDurMode = safeGetKeyInfoRetainerDur_(keyInfoTab);

  const res = runRetainerSheetAudit_({
    confirmedTab,
    alertTab,
    targetDay,
    defaultDays,
    retainerDurMode,
    nowDate,
  });
  return { count: res.count, logs: res.logs, flagAlertSheet: Boolean(res.flagAlertSheet) };
}

// ============================================================================
// 6. INVOICE GAP AUDIT (`5_Agent_Receiver.gs:2487-3792`)
// ============================================================================

function writeInvoiceManualEntry_(
  tab,
  row,
  slot,
  amount,
  dateObj,
  descType,
  defaultDays,
  rangesToFormatArray,
  existingRow,
  rechAmount = 0
) {
  const dateStr =
    dateObj instanceof Date
      ? `${MONTHS_SHORT_3[dateObj.getMonth()]}-${String(dateObj.getFullYear()).slice(-2)}`
      : "UNK";
  const rand = Math.floor(1000 + Math.random() * 9000);
  const manualID = `PLACE-INV-${dateStr}-${rand}`;

  const writeAndTrack = (colIdx, value, isText = false) => {
    if (colIdx !== -1) {
      if (existingRow && existingRow[colIdx] !== undefined) {
        const existingVal = existingRow[colIdx];
        if (existingVal === value || (typeof value === "number" && Math.abs(existingVal - value) < 0.001)) {
          return;
        }
      }
      const sanitized = sanitizeSheetCell_(value);
      tab.setCell(row, colIdx + 1, sanitized, { isRef: isText });
      if (existingRow) existingRow[colIdx] = sanitized;
      if (rangesToFormatArray) rangesToFormatArray.push(`${colIdx0ToLetter(colIdx)}${row}`);
    }
  };

  if (slot.desc !== -1) writeAndTrack(slot.desc, `Placeholder - ${descType}`);
  if (slot.amt !== -1) writeAndTrack(slot.amt, amount);
  if (slot.date !== -1 && dateObj instanceof Date) writeAndTrack(slot.date, dateObj);
  if (slot.id !== -1) {
    const currentId = existingRow && existingRow[slot.id] !== undefined ? String(existingRow[slot.id] || "") : "";
    if (!isPlaceholderInvoice_(currentId)) {
      writeAndTrack(slot.id, String(manualID), true);
    }
  }
  if (slot.status !== -1) {
    const currentStatus =
      existingRow && existingRow[slot.status] !== undefined ? String(existingRow[slot.status] || "") : "";
    if (currentStatus !== "") {
      tab.setCell(row, slot.status + 1, "");
      if (existingRow) existingRow[slot.status] = "";
    }
  }
  if (slot.days !== -1) {
    const daysToUse = defaultDays && defaultDays > 0 ? defaultDays : 30;
    writeAndTrack(slot.days, daysToUse);
  }
  if (slot.dueDate !== -1 && dateObj instanceof Date) {
    const dueObj = new Date(dateObj);
    const daysToUse = defaultDays && defaultDays > 0 ? defaultDays : 30;
    dueObj.setDate(dateObj.getDate() + daysToUse);
    writeAndTrack(slot.dueDate, dueObj);
  }
  if (slot.rech !== undefined && slot.rech !== -1) {
    const desiredRech = rechAmount && rechAmount > 0.005 ? Math.round(rechAmount * 100) / 100 : "";
    const existingRechRaw = existingRow ? existingRow[slot.rech] : undefined;
    const hasExistingRech =
      existingRow && existingRechRaw !== undefined && String(existingRechRaw ?? "").trim() !== "";
    const existingRechNum = parseFloat(String(existingRechRaw ?? "").replace(/[^0-9.-]/g, "")) || 0;
    if (desiredRech === "") {
      if (hasExistingRech || !existingRow) {
        tab.setCell(row, slot.rech + 1, "");
        if (existingRow) existingRow[slot.rech] = "";
      }
      if (slot.cm !== undefined && slot.cm !== -1 && (!existingRow || String(existingRow[slot.cm] ?? "").trim() !== "")) {
        tab.setCell(row, slot.cm + 1, "");
        if (existingRow) existingRow[slot.cm] = "";
      }
    } else if (!existingRow || !hasExistingRech || Math.abs(existingRechNum - desiredRech) >= 0.01) {
      tab.setCell(row, slot.rech + 1, desiredRech);
      if (existingRow) existingRow[slot.rech] = desiredRech;
    }
  }
}

function clearInvoiceSlot_(row, slot, rangesToClearArray, rowArr) {
  const add = (colIdx) => {
    if (colIdx !== undefined && colIdx !== -1) {
      if (rangesToClearArray) rangesToClearArray.push(`${colIdx0ToLetter(colIdx)}${row}`);
      if (rowArr) rowArr[colIdx] = "";
    }
  };
  add(slot.desc);
  add(slot.amt);
  add(slot.date);
  add(slot.id);
  add(slot.status);
  add(slot.days);
  add(slot.dueDate);
  add(slot.rech);
  add(slot.cm);
}

export function cleanupEmptyTrailingProjectChildRows_(
  tab,
  sheetName,
  data,
  parentIdx,
  childCount,
  cols,
  rangesToClearArray,
  logs
) {
  if (!tab || !Array.isArray(data) || parentIdx < 1 || childCount <= 0) return 0;
  const parentRow = data[parentIdx];
  if (!parentRow) return 0;

  const { colClient, colJobName, colVAT, colType, colStart, colRevenue, colRech } = cols || {};
  const rawType =
    colType !== undefined && colType !== -1
      ? String(parentRow[colType] || "").toLowerCase()
      : String(parentRow[35] || "").toLowerCase();
  if (rawType.includes("retainer") && !isVariableRetainerRow_(parentRow)) return 0;

  const isConfTab = sheetName === "Confirmed";
  const invStarts = [41, 48, 55];
  const invWidth = isConfTab ? 7 : 5;
  const expStarts = [75, 82, 89];

  const hasMoney = (v) => {
    if (typeof v === "number") return Math.abs(v) > 0.005;
    if (v === undefined || v === null || v === "") return false;
    const n = parseFloat(String(v).replace(/[^0-9.-]/g, ""));
    return !Number.isNaN(n) && Math.abs(n) > 0.005;
  };
  const isRowSlotsEmpty = (rArr) => {
    for (const base of invStarts) {
      if (hasMoney(rArr[base])) return false;
      for (let k = 1; k < invWidth; k++) {
        if (k === 5 && hasMoney(rArr[base + k])) return false;
        if (k !== 5 && String(rArr[base + k] ?? "").trim() !== "") return false;
      }
    }
    for (const base of expStarts) {
      if (String(rArr[base] ?? "").trim() !== "") return false;
      if (hasMoney(rArr[base + 1])) return false;
      if (String(rArr[base + 3] ?? "").trim() !== "") return false;
      if (String(rArr[base + 5] ?? "").trim() !== "") return false;
      if (String(rArr[base + 6] ?? "").trim() !== "") return false;
    }
    return true;
  };

  let cleaned = 0;
  for (let c = childCount; c >= 1; c--) {
    const dataIdx = parentIdx + c;
    const rArr = data[dataIdx];
    if (!rArr) break;

    const hasParentMarker =
      String(rArr[2] ?? "").trim() !== "" ||
      String(rArr[35] ?? "").trim() !== "" ||
      String(rArr[37] ?? "").trim() !== "" ||
      String(rArr[38] ?? "").trim() !== "" ||
      (colType !== undefined && colType !== -1 && String(rArr[colType] ?? "").trim() !== "") ||
      (colStart !== undefined && colStart !== -1 && String(rArr[colStart] ?? "").trim() !== "") ||
      hasMoney(rArr[32]) ||
      hasMoney(rArr[33]) ||
      (colRevenue !== undefined && colRevenue !== -1 && hasMoney(rArr[colRevenue])) ||
      (isConfTab && (hasMoney(rArr[17]) || (colRech !== undefined && colRech !== -1 && hasMoney(rArr[colRech]))));
    if (hasParentMarker) break;
    if (!isRowSlotsEmpty(rArr)) break;

    const rowNum = dataIdx + 1;
    const effClientCol = colClient !== undefined && colClient !== -1 ? colClient : 0;
    const effJobCol = colJobName !== undefined && colJobName !== -1 ? colJobName : 1;
    const effVatCol = colVAT !== undefined && colVAT !== -1 ? colVAT : 34;
    const jobLabel = `${rArr[effClientCol] || parentRow[effClientCol] || "Unknown"} | ${rArr[effJobCol] || parentRow[effJobCol] || ""}`;

    if (Array.isArray(rangesToClearArray)) {
      rangesToClearArray.push(
        `${colIdx0ToLetter(effClientCol)}${rowNum}`,
        `${colIdx0ToLetter(effJobCol)}${rowNum}`,
        `${colIdx0ToLetter(effVatCol)}${rowNum}`
      );
    } else {
      tab.clearRange(rowNum, effClientCol + 1, 1, 1);
      tab.clearRange(rowNum, effJobCol + 1, 1, 1);
      tab.clearRange(rowNum, effVatCol + 1, 1, 1);
    }
    rArr[effClientCol] = "";
    rArr[0] = "";
    rArr[effJobCol] = "";
    rArr[1] = "";
    rArr[effVatCol] = "";
    rArr[34] = "";

    // Clear invoice & expense slot columns so stray blank-evaluating formulas (e.g. =AG46) are wiped
    for (const base of invStarts) {
      const startCol = colIdx0ToLetter(base);
      const endCol = colIdx0ToLetter(base + invWidth - 1);
      if (Array.isArray(rangesToClearArray)) {
        rangesToClearArray.push(`${startCol}${rowNum}:${endCol}${rowNum}`);
      } else {
        tab.clearRange(rowNum, base + 1, 1, invWidth);
      }
      for (let k = 0; k < invWidth; k++) rArr[base + k] = "";
    }
    for (const base of expStarts) {
      const startCol = colIdx0ToLetter(base);
      const endCol = colIdx0ToLetter(base + 6);
      if (Array.isArray(rangesToClearArray)) {
        rangesToClearArray.push(`${startCol}${rowNum}:${endCol}${rowNum}`);
      } else {
        tab.clearRange(rowNum, base + 1, 1, 7);
      }
      for (let k = 0; k < 7; k++) rArr[base + k] = "";
    }

    tab.shiftRowGroupDepth(rowNum, 1, -1);
    tab.unhideRow(rowNum, 1);
    cleaned++;
    if (Array.isArray(logs)) {
      logs.push(`[${sheetName}] Removed Empty Project Child Row: Row ${rowNum}, ${jobLabel}`);
    }
  }
  return cleaned;
}

export function runInvoiceSheetAudit_({
  sheetTab,
  calcsTab,
  logicMode = "50-50",
  retainerDay = 28,
  defaultDays = 30,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const sheetName = sheetTab.name;
  const data = sheetTab.getValues();
  if (data.length < 1) return { count: 0, logs: [], overflowRowsCreated: 0 };
  const headers = (data[0] || []).map((h) => String(h || "").trim().toLowerCase());
  if (calcsTab != null) {
    const calcsCheck = detectCollapsedCalcsTab_(calcsTab, sheetTab);
    if (calcsCheck.collapsed) {
      return { count: 0, logs: [calcsCheck.reason], overflowRowsCreated: 0 };
    }
  }
  const calcData = calcsTab ? calcsTab.getValues() : [];
  const calcHeaders = calcData.length > 0 ? (calcData[0] || []).map((h) => String(h || "").trim().toLowerCase()) : [];
  const rawCalcStartCol = calcHeaders.indexOf("start month");
  const rawCalcEndCol = calcHeaders.indexOf("end month");
  const maxCalcCols = Math.max(calcHeaders.length, calcData[1]?.length || 0, calcData[2]?.length || 0);
  const calcStartCol = rawCalcStartCol !== -1 ? rawCalcStartCol : (maxCalcCols > 147 ? 146 : -1);
  const calcEndCol = rawCalcEndCol !== -1 ? rawCalcEndCol : (maxCalcCols > 147 ? 147 : -1);

  let updates = 0;
  const logs = [];
  const rangesToClear = [];
  const rangesToFormat = [];
  const daysVal = defaultDays && defaultDays > 0 ? defaultDays : 30;

  const parseMoney_ = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const clean = String(val).replace(/[^0-9.-]/g, "");
    return parseFloat(clean) || 0;
  };
  const normHeaders = headers.map((h) => h.replace(/[^a-z0-9]/g, ""));
  const getIdx = (input) => {
    const names = Array.isArray(input) ? input : [input];
    for (const name of names) {
      const lower = name.toLowerCase();
      let idx = headers.indexOf(lower);
      if (idx !== -1) return idx;
      idx = normHeaders.indexOf(lower.replace(/[^a-z0-9]/g, ""));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const isConfTab = sheetName === "Confirmed";
  const colType = getIdx(["Project / retainer", "Type"]);
  const colRevenue = getIdx(["Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue", "Est. Revenue", "Fee"]);
  const colRech = isConfTab ? getIdx(["Recharged expenses (excl VAT)"]) : -1;
  const colStart = getIdx("Start date");
  const colEnd = getIdx("End date");
  const colJobName = getIdx(["Job name", "Job", "Project name"]);
  const colClient = getIdx(["Client"]);
  const colInvSend = getIdx(["Inv 1 SEND date", "Inv 1 date", "Est. inv 1 date"]);
  const colVAT = getIdx(["VAT?"]);
  const colLikelihood = getIdx(["% likel.", "Likelihood", "Probability"]);
  const colCopied = getIdx(["Copied to confirmed tab?", "Copied to conf. tab?", "Copied to conf tab?"]);

  const slots = [1, 2, 3].map((i) => ({
    index: i - 1,
    amt: getIdx([
      `Inv ${i} amt`,
      `Invoice ${i} amount`,
      `Inv ${i} amount`,
      `Project invoice ${i} (excl VAT)`,
      `Project invoice ${i} / monthly retainer (excl VAT)`,
    ]),
    date: getIdx([`Inv ${i} SEND date`, `Inv ${i} date`, `Invoice ${i} date`]),
    desc: getIdx([`Inv ${i} descr.`, `Invoice ${i} description`, `Inv ${i} details`]),
    id: getIdx([`Inv ${i} no`, `Invoice ${i} number`, `Inv ${i} id`, `Inv ${i} ref`]),
    status: getIdx([`Inv ${i} status`, `Invoice ${i} status`]),
    days: getIdx([`Inv ${i} days to pay`, `Invoice ${i} days to pay`, `Project invoice ${i} days to pay`]),
    dueDate: getIdx([`Inv ${i} due date`, `Invoice ${i} due date`]),
    rech: isConfTab ? getIdx([`Inv ${i} of which rechgd`]) : -1,
    cm: isConfTab ? getIdx([`Inv ${i} cost month`]) : -1,
  }));

  if (colRevenue === -1) return { count: 0, logs: [] };

  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const targetSeedDate = new Date(today);
  if (effectivePushDays > 0) targetSeedDate.setDate(today.getDate() + effectivePushDays);
  const fuzzy = (str) => String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");

  const isParentWithChildren_ = (dataIdx) => {
    const row = data[dataIdx];
    const jn = String(row[colJobName] || "");
    const cn = String(row[colClient] || "");
    const rawRev = parseMoney_(row[colRevenue]);
    const rawRech = colRech !== -1 ? parseMoney_(row[colRech]) : 0;
    if (!jn || rawRev + rawRech <= 0) return false;
    if (dataIdx + 1 >= data.length) return false;
    const nextRow = data[dataIdx + 1];
    const nextJob = String(nextRow[colJobName] || "");
    const nextClient = String(nextRow[colClient] || "");
    const nextRev = parseMoney_(nextRow[colRevenue]);
    const nextRech = colRech !== -1 ? parseMoney_(nextRow[colRech]) : 0;
    const nextStart = nextRow[colStart];
    return (
      fuzzy(nextClient) === fuzzy(cn) &&
      fuzzy(nextJob) === fuzzy(jn) &&
      (Number.isNaN(nextRev) || nextRev === 0) &&
      (Number.isNaN(nextRech) || nextRech === 0) &&
      (!nextStart || String(nextStart).trim() === "")
    );
  };

  const countChildRows_ = (parentIdx) => {
    const parentJob = fuzzy(data[parentIdx][colJobName]);
    const parentClient = fuzzy(data[parentIdx][colClient]);
    let count = 0;
    for (let j = parentIdx + 1; j < data.length; j++) {
      const childJob = fuzzy(data[j][colJobName]);
      const childClient = fuzzy(data[j][colClient]);
      const childRev = parseMoney_(data[j][colRevenue]);
      const childRech = colRech !== -1 ? parseMoney_(data[j][colRech]) : 0;
      const childStart = data[j][colStart];
      if (childClient !== parentClient || childJob !== parentJob) break;
      if (childRev > 0 || childRech > 0 || (childStart && String(childStart).trim() !== "")) break;
      count++;
    }
    return count;
  };

  const analyseRowSlots_ = (row) => {
    let realFilled = 0;
    let realRechFilled = 0;
    let realCount = 0;
    let latestRealDate = null;
    const autoSlots = [];
    const emptySlots = [];
    slots.forEach((s) => {
      if (s.amt === -1) return;
      const val = parseMoney_(row[s.amt]);
      const rechVal = isConfTab && s.rech !== -1 ? parseMoney_(row[s.rech]) : 0;
      const idVal = String(row[s.id] || "").trim();
      const isAutoPlaceholder = isPlaceholderInvoice_(idVal);
      const isRealApp = idVal !== "" && !isAutoPlaceholder;
      const hasVal = (!Number.isNaN(val) && val > 0.01) || (!Number.isNaN(rechVal) && rechVal > 0.01);

      if (isAutoPlaceholder) {
        autoSlots.push(s);
      } else if (hasVal || isRealApp) {
        realFilled += val;
        realRechFilled += rechVal;
        realCount++;
        const slotDate = s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
        if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
          latestRealDate = slotDate;
        }
      } else {
        emptySlots.push(s);
      }
    });
    const availableSlots = [...autoSlots, ...emptySlots].sort((a, b) => a.index - b.index);
    return { realFilled, realRechFilled, realCount, latestRealDate, autoSlots, emptySlots, availableSlots };
  };

  const compactInvoiceJobGroup_ = (rowIndices, isRetainer) => {
    if (!rowIndices || rowIndices.length === 0) return;
    const buckets = isRetainer && rowIndices.length > 1 ? rowIndices.map((idx) => [idx]) : [rowIndices];
    const fieldKeys = ["amt", "id", "date", "days", "status", "desc", "dueDate", "rech", "cm"];
    const activeKeys = fieldKeys.filter((k) => slots[0][k] !== undefined && slots[0][k] !== -1);

    for (const bucket of buckets) {
      const entries = [];
      for (const dataIdx of bucket) {
        const row = data[dataIdx];
        if (!row) continue;
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          const s = slots[sIdx];
          if (s.amt === -1) continue;
          const idVal = String(row[s.id] || "").trim();
          const amtVal = parseMoney_(row[s.amt]);
          const rechVal = isConfTab && s.rech !== -1 ? parseMoney_(row[s.rech]) : 0;
          const dateVal = s.date !== -1 ? row[s.date] : "";
          const stVal = s.status !== -1 ? String(row[s.status] || "").trim() : "";
          const isEmpty = !idVal && Math.abs(amtVal) < 0.005 && Math.abs(rechVal) < 0.005 && !dateVal && !stVal;
          const isAuto = isPlaceholderInvoice_(idVal);
          const isReal = idVal !== "" && !isAuto;
          const tier = isReal ? 0 : !isEmpty && !isAuto ? 1 : isAuto ? 2 : 3;
          const vals = {};
          activeKeys.forEach((k) => {
            vals[k] = row[s[k]];
          });
          entries.push({ origDataIdx: dataIdx, origSlotIdx: sIdx, origOrder: entries.length, tier, isEmpty, vals });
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
      const anchorCols = slots.map((s) => s.amt).filter((c) => c !== -1);
      if (anchorCols.length > 0 && bucket.length > 0) {
        const minDataIdx = Math.min(...bucket);
        const maxDataIdx = Math.max(...bucket);
        const minAnchorCol = Math.min(...anchorCols);
        const maxAnchorCol = Math.max(...anchorCols);
        const notesGrid = sheetTab.getNotes(
          minDataIdx + 1,
          minAnchorCol + 1,
          maxDataIdx - minDataIdx + 1,
          maxAnchorCol - minAnchorCol + 1
        );
        for (const e of entries) {
          const anchorCol = slots[e.origSlotIdx].amt;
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
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = { val: "", tier: 3, isEmpty: true, isId: false, isDate: false };
          } else {
            const rawVal = src.vals[k];
            destRowArr[colIdx] = rawVal;
            const isDateVal = rawVal instanceof Date;
            const cleanVal =
              k === "id" ? sanitizeSheetCell_(String(rawVal ?? "")) : isDateVal ? rawVal : sanitizeSheetCell_(rawVal);
            dirtyCellsByDataIdx[dest.origDataIdx][colIdx] = {
              val: cleanVal,
              tier: src.tier,
              isEmpty: false,
              isId: k === "id",
              isDate: isDateVal,
            };
          }
        });

        if (destSlot.amt !== -1) {
          const oldNote = notesByOrigin[`${dest.origDataIdx}:${dest.origSlotIdx}`] || "";
          const newNote = src.isEmpty ? "" : notesByOrigin[`${src.origDataIdx}:${src.origSlotIdx}`] || "";
          if (newNote !== oldNote) {
            noteUpdates.push({ row: dest.origDataIdx + 1, col: destSlot.amt + 1, note: newNote });
          }
        }
        updates++;
      }

      Object.keys(dirtyCellsByDataIdx).forEach((dataIdxKey) => {
        const dataIdx = Number(dataIdxKey);
        const sheetRow = dataIdx + 1;
        const rowDirtyMap = dirtyCellsByDataIdx[dataIdx];
        const colsSorted = Object.keys(rowDirtyMap).map(Number).sort((a, b) => a - b);
        let runStart = 0;
        while (runStart < colsSorted.length) {
          let runEnd = runStart;
          while (runEnd + 1 < colsSorted.length && colsSorted[runEnd + 1] === colsSorted[runEnd] + 1) runEnd++;
          const startCol = colsSorted[runStart];
          const valsRow = [];
          for (let p = runStart; p <= runEnd; p++) {
            const colIdx = colsSorted[p];
            const spec = rowDirtyMap[colIdx];
            valsRow.push(spec.val);
          }
          // Preserve text ID prefixes if any in run; VirtualRange handles @ via textCols/isRef
          const anyId = colsSorted.slice(runStart, runEnd + 1).some((ci) => !rowDirtyMap[ci].isEmpty && rowDirtyMap[ci].isId);
          sheetTab.setRangeValues(sheetRow, startCol + 1, [valsRow], { isRef: false });
          if (anyId) {
            for (let p = runStart; p <= runEnd; p++) {
              const colIdx = colsSorted[p];
              const spec = rowDirtyMap[colIdx];
              if (!spec.isEmpty && spec.isId && typeof spec.val === "string" && spec.val !== "") {
                sheetTab.setCell(sheetRow, colIdx + 1, spec.val, { isRef: true });
              }
            }
          }
          runStart = runEnd + 1;
        }
      });

      noteUpdates.forEach((n) => sheetTab.setNote(n.row, n.col, n.note));
      const parentRow = data[rowIndices[0]] || [];
      logs.push(
        `[${sheetName}] Tidied Invoice Slots: Row ${rowIndices[0] + 1}, ${parentRow[colClient] || "Unknown"} | ${parentRow[colJobName] || ""}`
      );
    }
  };

  const applyGapAllocation_ = (dataIdx, s, amountToWrite, dateToWrite, descType, rechToWrite = 0) => {
    const sheetRow = dataIdx + 1;
    const rowData = data[dataIdx];
    const jn = String(rowData[colJobName] || "");
    const idVal = String(rowData[s.id] || "").trim();
    const isManualSlot = isPlaceholderInvoice_(idVal);
    const isRealApp = idVal !== "" && !isManualSlot;
    if (isRealApp) return false;

    const rawPlannedDate = dateToWrite instanceof Date ? new Date(dateToWrite) : null;
    if (dateToWrite instanceof Date && dateToWrite < today) dateToWrite = new Date(targetSeedDate);

    const currentVal = parseMoney_(rowData[s.amt]);
    const amtHasFormula =
      isConfTab && isVariableRetainerRow_(rowData) && s.amt !== -1 && Boolean(sheetTab.getFormula(sheetRow, s.amt + 1));
    const effectiveAmountToWrite = amtHasFormula ? currentVal : amountToWrite;
    const currentRech = isConfTab && s.rech !== -1 ? parseMoney_(rowData[s.rech]) : 0;
    const desiredRech = isConfTab && rechToWrite > 0.005 ? Math.round(rechToWrite * 100) / 100 : 0;
    const currentDateVal = rowData[s.date];
    const hasValidCurrentDate = currentDateVal instanceof Date && !Number.isNaN(currentDateVal.getTime());
    let dateChanged = false;
    if (dateToWrite instanceof Date) {
      if (hasValidCurrentDate) {
        if (isConfTab && isManualSlot && rawPlannedDate && rawPlannedDate < today) {
          dateToWrite = currentDateVal;
          dateChanged = false;
        } else if (!isConfTab && rawPlannedDate && rawPlannedDate < today && dateToWrite < currentDateVal) {
          dateToWrite = currentDateVal;
          dateChanged = false;
        } else if (Math.abs(dateToWrite.getTime() - currentDateVal.getTime()) > 172800000) {
          dateChanged = true;
        }
      } else {
        dateChanged = true;
      }
    }

    const isNewCreation = !isManualSlot && currentVal === 0 && currentRech === 0;
    const rechChanged =
      isConfTab &&
      s.rech !== -1 &&
      (Math.abs(currentRech - desiredRech) > 0.01 ||
        (desiredRech === 0 && String(rowData[s.rech] ?? "").trim() !== ""));

    if (
      (!amtHasFormula && Math.abs(currentVal - effectiveAmountToWrite) > 0.01) ||
      (isManualSlot && dateChanged) ||
      isNewCreation ||
      rechChanged
    ) {
      writeInvoiceManualEntry_(
        sheetTab,
        sheetRow,
        s,
        effectiveAmountToWrite,
        dateToWrite,
        descType,
        daysVal,
        rangesToFormat,
        rowData,
        desiredRech
      );
      const client = rowData[colClient] || "Unknown";
      const isRetainer = descType.includes("Retainer");
      const createTxt = isRetainer ? "Created Retainer Invoice" : "Created Placeholder Invoice";
      const adjustTxt = isRetainer ? "Adjusted Retainer Invoice" : "Adjusted Placeholder Invoice";

      if (isNewCreation) {
        logs.push(
          `[${sheetName}] ${createTxt}: Row ${sheetRow}, ${client}, ${jn}, £${amountToWrite.toFixed(2)}, Slot ${s.index + 1}`
        );
      } else {
        const changes = [];
        if (Math.abs(currentVal - amountToWrite) > 0.01) {
          changes.push(`Amt: £${currentVal.toFixed(2)} -> £${amountToWrite.toFixed(2)}`);
        }
        if (rechChanged) changes.push(`Rechgd: £${currentRech.toFixed(2)} -> £${desiredRech.toFixed(2)}`);
        if (dateChanged) {
          const d1 = currentDateVal instanceof Date ? formatGasDate(currentDateVal, "Europe/London", "dd-MMM") : "Blank";
          const d2 = formatGasDate(dateToWrite, "Europe/London", "dd-MMM");
          changes.push(`Date: ${d1} -> ${d2}`);
        }
        logs.push(`[${sheetName}] ${adjustTxt}: Row ${sheetRow}, ${client} - ${changes.join(", ")}`);
      }
      return true;
    }
    return false;
  };

  const projectGroupsNeedingRows = [];

  const processRowGap_ = (i, targetRevenue, isParentRow, isRetainerRow = false) => {
    const row = data[i];
    const rawRowType = String(row[colType] || "").toLowerCase();
    const isVarRet = isVariableRetainerRow_(row);
    const isRetainer = !isVarRet && (isRetainerRow || rawRowType.includes("retainer"));
    const jobName = String(row[colJobName] || "");
    const { realFilled, realRechFilled, realCount, availableSlots } = analyseRowSlots_(row);
    const parentRech = !isRetainer && isConfTab && colRech !== -1 ? parseMoney_(row[colRech]) : 0;
    const effectiveTargetRevenue = isRetainer ? targetRevenue : Math.round((targetRevenue + parentRech) * 100) / 100;

    const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
    const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];
    const hasDates = rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";
    const gapNeeded =
      isParentRow || !hasDates || (isRetainer && realCount > 0)
        ? 0
        : Math.max(0, Math.round((effectiveTargetRevenue - realFilled) * 100) / 100);

    const sheetRow = i + 1;
    let rowUpdated = false;
    const startDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
    const endDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);

    let anchorDate;
    const slot1Id = slots[0] && slots[0].id !== -1 ? String(row[slots[0].id] || "").trim() : "";
    const isPlaceholderSlot1 = isPlaceholderInvoice_(slot1Id);
    const invSendVal = row[colInvSend];
    const hasInvSend = invSendVal && (invSendVal instanceof Date || String(invSendVal).trim() !== "");
    const parsedInvSend = hasInvSend ? new Date(invSendVal) : null;
    const isValidInvSend = parsedInvSend && !Number.isNaN(parsedInvSend.getTime());
    const startMonthVal =
      startDate instanceof Date && !Number.isNaN(startDate.getTime())
        ? startDate.getFullYear() * 12 + startDate.getMonth()
        : -1;
    const sendMonthVal = isValidInvSend ? parsedInvSend.getFullYear() * 12 + parsedInvSend.getMonth() : -1;

    if (isValidInvSend && (!isPlaceholderSlot1 || (startMonthVal !== -1 && sendMonthVal === startMonthVal))) {
      anchorDate = parsedInvSend;
    } else {
      const baseDate = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : today;
      const maxDaysInMonth = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 0).getDate();
      const safeDay = Math.min(retainerDay || 28, maxDaysInMonth);
      anchorDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), safeDay);
    }

    if (gapNeeded > 0.05 && !isParentRow) {
      const allocations = [];
      if (isRetainer) {
        if (sheetName === "Confirmed") return false;
        if (slots[0] && slots[0].amt !== -1) {
          allocations.push({ amt: gapNeeded, rech: 0, date: anchorDate, targetSlotIndex: 0 });
        }
      } else {
        const isReal_ = (s) =>
          (parseMoney_(row[s.amt]) > 0 ||
            (isConfTab && s.rech !== -1 && parseMoney_(row[s.rech]) > 0) ||
            String(row[s.id] || "").trim() !== "") &&
          !isPlaceholderInvoice_(row[s.id]);
        const realSlotsList = [slots[0], slots[1], slots[2]].filter(isReal_);
        const xeroCount = realSlotsList.length;
        let latestRealDate = null;
        realSlotsList.forEach((s) => {
          const slotDate = s && s.date !== -1 ? parseSplitDateVal_(row[s.date]) : null;
          if (slotDate && (!latestRealDate || slotDate.getTime() > latestRealDate.getTime())) {
            latestRealDate = slotDate;
          }
        });

        const remainingRechgdToAllocate = isConfTab
          ? Math.max(0, Math.min(gapNeeded, Math.round((parentRech - realRechFilled) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((gapNeeded - remainingRechgdToAllocate) * 100) / 100);
        const splitRules =
          remainingNonRechgd > 0
            ? calculateRevenueSplit_(remainingNonRechgd, logicMode, startDate, endDate, retainerDay, xeroCount, latestRealDate)
            : [{ date: endDate, amt: 0 }];
        if (remainingRechgdToAllocate > 0 && splitRules.length > 0) {
          splitRules[splitRules.length - 1].amt =
            Math.round(((splitRules[splitRules.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
          splitRules[splitRules.length - 1].rech = remainingRechgdToAllocate;
        }

        const maxSlotsOnThisRow = Math.max(0, 3 - xeroCount);
        const currentInvRules = splitRules.slice(0, maxSlotsOnThisRow);
        let remainingRulesAmt = splitRules.slice(maxSlotsOnThisRow).reduce((sum, r) => sum + r.amt, 0);
        let remainingRulesRech = splitRules.slice(maxSlotsOnThisRow).reduce((sum, r) => sum + (r.rech || 0), 0);

        currentInvRules.forEach((rule, rIdx) => {
          if (rIdx < availableSlots.length) {
            allocations.push({ amt: rule.amt, rech: rule.rech || 0, date: rule.date, targetSlotIndex: availableSlots[rIdx].index });
          } else {
            remainingRulesAmt += rule.amt;
            remainingRulesRech += rule.rech || 0;
          }
        });

        if (remainingRulesAmt > 0.05) {
          const overflowRules = availableSlots.length >= currentInvRules.length ? splitRules.slice(maxSlotsOnThisRow) : null;
          projectGroupsNeedingRows.push({
            insertAfter: i,
            client: row[colClient],
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: remainingRulesAmt,
            gapRech: Math.round(remainingRulesRech * 100) / 100,
            date: endDate,
            startDate,
            latestRealDate,
            overflowRules,
          });
        }
      }

      allocations.forEach((alloc) => {
        const s = slots[alloc.targetSlotIndex];
        if (!s) return;
        if (applyGapAllocation_(i, s, alloc.amt, alloc.date, isRetainer ? "Retainer Invoice" : "Project Invoice", alloc.rech || 0)) {
          rowUpdated = true;
        }
      });

      if (availableSlots.length > allocations.length) {
        const allocatedIndices = allocations.map((a) => a.targetSlotIndex);
        availableSlots.forEach((s) => {
          if (!allocatedIndices.includes(s.index) && isPlaceholderInvoice_(row[s.id])) {
            clearInvoiceSlot_(sheetRow, s, rangesToClear);
            rowUpdated = true;
            const client = row[colClient] || "Unknown";
            const logAction = isRetainer ? "Removed Retainer Invoice" : "Removed Placeholder Invoice";
            logs.push(`[${sheetName}] ${logAction}: Row ${sheetRow}, ${client} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
      }
    } else {
      slots.forEach((s) => {
        if (isPlaceholderInvoice_(row[s.id])) {
          clearInvoiceSlot_(sheetRow, s, rangesToClear);
          rowUpdated = true;
          const client = row[colClient] || "Unknown";
          const logAction = isRetainer ? "Removed Retainer Invoice" : "Removed Placeholder Invoice";
          logs.push(`[${sheetName}] ${logAction}: Row ${sheetRow}, ${client} | ${jobName}, Slot ${s.index + 1}`);
        }
      });
    }
    if (rowUpdated) updates++;
  };

  let i = 1;
  while (i < data.length) {
    const row = data[i];
    const rowType = String(row[colType] || "").toLowerCase();
    const jobName = String(row[colJobName] || "");
    const clientName = String(row[colClient] || "");
    const rawRevenue = parseMoney_(row[colRevenue]);

    if (sheetName === "Pipeline") {
      const likelihood = parseFloat(String(row[colLikelihood]).replace(/[^0-9.-]/g, ""));
      const isZeroLikelihood =
        colLikelihood !== -1 && likelihood === 0 && String(row[colLikelihood]).trim() !== "";
      const isCopied = colCopied !== -1 && String(row[colCopied]).trim().toLowerCase() === "yes";
      if (isZeroLikelihood || isCopied) {
        const childCount = isParentWithChildren_(i) ? countChildRows_(i) : 0;
        i += 1 + childCount;
        continue;
      }
    }

    const isVarRet = isVariableRetainerRow_(row);
    if (rowType.includes("retainer") && !isVarRet) {
      if (isParentWithChildren_(i)) {
        const childCount = countChildRows_(i);
        slots.forEach((s) => {
          if (isPlaceholderInvoice_(row[s.id])) {
            clearInvoiceSlot_(i + 1, s, rangesToClear);
            updates++;
            logs.push(`[${sheetName}] Removed Retainer Invoice: Row ${i + 1}, ${row[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
        for (let c = 1; c <= childCount; c++) {
          const childRow = data[i + c];
          slots.forEach((s) => {
            if (isPlaceholderInvoice_(childRow[s.id])) {
              clearInvoiceSlot_(i + c + 1, s, rangesToClear);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice (Retainer Child): Row ${i + c + 1}, ${childRow[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`
              );
            }
          });
        }
        i += 1 + childCount;
        continue;
      } else {
        const targetRevenue = !Number.isNaN(rawRevenue) ? rawRevenue : 0;
        processRowGap_(i, targetRevenue, false, true);
        i++;
        continue;
      }
    }

    if (isParentWithChildren_(i)) {
      const childCount = countChildRows_(i);
      const groupIndices = [];
      for (let gIdx = 0; gIdx <= childCount; gIdx++) groupIndices.push(i + gIdx);
      compactInvoiceJobGroup_(groupIndices, false);

      const parentRech = isConfTab && colRech !== -1 ? parseMoney_(row[colRech]) : 0;
      const parentRevenue = Math.round((rawRevenue + parentRech) * 100) / 100;
      const rawCalcStart = calcData[i] && calcStartCol !== -1 ? calcData[i][calcStartCol] : row[colStart];
      const rawCalcEnd = calcData[i] && calcEndCol !== -1 ? calcData[i][calcEndCol] : row[colEnd];
      const parentStartDate = rawCalcStart ? new Date(rawCalcStart) : new Date(nowDate);
      const parentEndDate = rawCalcEnd ? new Date(rawCalcEnd) : new Date(nowDate);
      const hasDates = rawCalcStart && String(rawCalcStart).trim() !== "" && rawCalcEnd && String(rawCalcEnd).trim() !== "";

      const parentSlotAnalysis = analyseRowSlots_(row);
      const parentHasInvoices = parentSlotAnalysis.realCount > 0;
      let totalInvoiced = parentSlotAnalysis.realFilled;
      let totalRechInvoiced = parentSlotAnalysis.realRechFilled;
      for (let c = 1; c <= childCount; c++) {
        const childAnalysis = analyseRowSlots_(data[i + c]);
        totalInvoiced += childAnalysis.realFilled;
        totalRechInvoiced += childAnalysis.realRechFilled;
      }

      const groupGap = hasDates ? Math.max(0, Math.round((parentRevenue - totalInvoiced) * 100) / 100) : 0;
      if (groupGap > 0.05) {
        let groupXeroCount = parentHasInvoices ? parentSlotAnalysis.realCount : 0;
        let groupLatestRealDate = parentSlotAnalysis.latestRealDate || null;
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          groupXeroCount += childAnalysis.realCount;
          if (
            childAnalysis.latestRealDate &&
            (!groupLatestRealDate || childAnalysis.latestRealDate.getTime() > groupLatestRealDate.getTime())
          ) {
            groupLatestRealDate = childAnalysis.latestRealDate;
          }
        }

        const remainingRechgdToAllocate = isConfTab
          ? Math.max(0, Math.min(groupGap, Math.round((parentRech - totalRechInvoiced) * 100) / 100))
          : 0;
        const remainingNonRechgd = Math.max(0, Math.round((groupGap - remainingRechgdToAllocate) * 100) / 100);
        const allocations =
          remainingNonRechgd > 0
            ? calculateRevenueSplit_(
              remainingNonRechgd,
              logicMode,
              parentStartDate,
              parentEndDate,
              retainerDay,
              groupXeroCount,
              groupLatestRealDate
            )
            : [{ date: parentEndDate, amt: 0 }];
        if (remainingRechgdToAllocate > 0 && allocations.length > 0) {
          allocations[allocations.length - 1].amt =
            Math.round(((allocations[allocations.length - 1].amt || 0) + remainingRechgdToAllocate) * 100) / 100;
          allocations[allocations.length - 1].rech = remainingRechgdToAllocate;
        }

        const groupAutoSlots = [];
        const groupEmptySlots = [];
        parentSlotAnalysis.autoSlots.forEach((s) => groupAutoSlots.push({ dataIdx: i, slot: s }));
        parentSlotAnalysis.emptySlots.forEach((s) => groupEmptySlots.push({ dataIdx: i, slot: s }));
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          childAnalysis.autoSlots.forEach((s) => groupAutoSlots.push({ dataIdx: i + c, slot: s }));
          childAnalysis.emptySlots.forEach((s) => groupEmptySlots.push({ dataIdx: i + c, slot: s }));
        }
        const groupAvailableSlots = [...groupAutoSlots, ...groupEmptySlots].sort(
          (a, b) => a.dataIdx - b.dataIdx || a.slot.index - b.slot.index
        );

        if (groupAvailableSlots.length >= allocations.length) {
          allocations.forEach((alloc, idx) => {
            const entry = groupAvailableSlots[idx];
            if (applyGapAllocation_(entry.dataIdx, entry.slot, alloc.amt, alloc.date, "Project Invoice", alloc.rech || 0)) {
              updates++;
            }
          });
          for (let g = allocations.length; g < groupAvailableSlots.length; g++) {
            const ge = groupAvailableSlots[g];
            if (isPlaceholderInvoice_(data[ge.dataIdx][ge.slot.id])) {
              clearInvoiceSlot_(ge.dataIdx + 1, ge.slot, rangesToClear, data[ge.dataIdx]);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice (Project Group): Row ${ge.dataIdx + 1}, ${data[ge.dataIdx][colClient] || "Unknown"} | ${jobName}, Slot ${ge.slot.index + 1}`
              );
            }
          }
        } else {
          projectGroupsNeedingRows.push({
            insertAfter: i + childCount,
            client: clientName,
            job: jobName,
            vat: colVAT !== -1 ? row[colVAT] : "",
            gapAmount: groupGap,
            gapRech: remainingRechgdToAllocate,
            date: parentEndDate,
            startDate: parentStartDate,
            latestRealDate: groupLatestRealDate,
          });
        }
      } else {
        parentSlotAnalysis.availableSlots.forEach((s) => {
          const idVal = String(row[s.id] || "");
          if (isPlaceholderInvoice_(idVal)) {
            clearInvoiceSlot_(i + 1, s, rangesToClear, row);
            updates++;
            logs.push(`[${sheetName}] Removed Placeholder Invoice: Row ${i + 1}, ${row[colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`);
          }
        });
        for (let c = 1; c <= childCount; c++) {
          const childAnalysis = analyseRowSlots_(data[i + c]);
          childAnalysis.availableSlots.forEach((s) => {
            const idVal = String(data[i + c][s.id] || "");
            if (isPlaceholderInvoice_(idVal)) {
              clearInvoiceSlot_(i + c + 1, s, rangesToClear, data[i + c]);
              updates++;
              logs.push(
                `[${sheetName}] Removed Placeholder Invoice: Row ${i + c + 1}, ${data[i + c][colClient] || "Unknown"} | ${jobName}, Slot ${s.index + 1}`
              );
            }
          });
        }
      }

      updates += cleanupEmptyTrailingProjectChildRows_(
        sheetTab,
        sheetName,
        data,
        i,
        childCount,
        { colClient, colJobName, colVAT, colType, colStart, colRevenue, colRech },
        rangesToClear,
        logs
      );
      i += 1 + childCount;
      continue;
    }

    const targetRevenue = !Number.isNaN(rawRevenue) ? rawRevenue : 0;
    compactInvoiceJobGroup_([i], false);
    processRowGap_(i, targetRevenue, false);
    i++;
  }

  if (projectGroupsNeedingRows.length > 0) {
    let trueLastRow = 0;
    const z3PostEnd = isConfTab ? 62 : 60;
    for (let r = data.length - 1; r >= 0; r--) {
      const row = data[r];
      const z1 = row.slice(0, 5).some((c) => c !== "" && c !== null) || (colRech !== -1 && isNonZeroRecharged_(row[colRech]));
      const z2 = row.slice(32, 39).some((c) => c !== "" && c !== null);
      const z3 = row.slice(41, z3PostEnd).some((c) => c !== "" && c !== null);
      const z4 = row.slice(75, 96).some((c) => c !== "" && c !== null);
      if (z1 || z2 || z3 || z4) {
        trueLastRow = r + 1;
        break;
      }
    }

    projectGroupsNeedingRows.sort((a, b) => b.insertAfter - a.insertAfter);
    projectGroupsNeedingRows.forEach((job) => {
      const currentMax = sheetTab.getMaxRows();
      const availableEmpty = currentMax - (trueLastRow + 1);
      if (availableEmpty < 1) {
        sheetTab.insertRowsAfter(currentMax, 5);
      }

      const sourceStartRow = trueLastRow + 2;
      sheetTab.moveRows(sourceStartRow, 1, job.insertAfter + 2);
      trueLastRow += 1;

      const newChildRow = job.insertAfter + 2;
      const pStart = job.startDate || today;
      const maxDaysFourth = new Date(pStart.getFullYear(), pStart.getMonth() + 4, 0).getDate();
      const fourthMonthStart = new Date(
        pStart.getFullYear(),
        pStart.getMonth() + 3,
        Math.min(retainerDay || 28, maxDaysFourth)
      );

      sheetTab.setCell(newChildRow, colClient + 1, sanitizeSheetCell_(job.client));
      sheetTab.setCell(newChildRow, colJobName + 1, sanitizeSheetCell_(job.job));
      if (colVAT !== -1) sheetTab.setCell(newChildRow, colVAT + 1, sanitizeSheetCell_(job.vat));

      const overflowRech = job.gapRech || 0;
      const overflowNonRech = Math.max(0, Math.round((job.gapAmount - overflowRech) * 100) / 100);
      let overflowRules;
      if (Array.isArray(job.overflowRules) && job.overflowRules.length > 0) {
        overflowRules = job.overflowRules;
      } else {
        overflowRules =
          overflowNonRech > 0
            ? calculateRevenueSplit_(overflowNonRech, logicMode, fourthMonthStart, job.date, retainerDay, 0, job.latestRealDate || null)
            : [{ date: job.date, amt: 0 }];
        if (overflowRech > 0 && overflowRules.length > 0) {
          overflowRules[overflowRules.length - 1].amt =
            Math.round(((overflowRules[overflowRules.length - 1].amt || 0) + overflowRech) * 100) / 100;
          overflowRules[overflowRules.length - 1].rech = overflowRech;
        }
      }
      overflowRules.forEach((rule, idx) => {
        if (idx < 3) {
          const safeRuleDate = rule.date instanceof Date && rule.date < today ? new Date(targetSeedDate) : rule.date;
          writeInvoiceManualEntry_(
            sheetTab,
            newChildRow,
            slots[idx],
            rule.amt,
            safeRuleDate,
            "Project Invoice",
            daysVal,
            rangesToFormat,
            null,
            rule.rech || 0
          );
        }
      });

      updates++;
      logs.push(
        `[${sheetName}] MOVING ROW: Source [${sourceStartRow}] -> Destination [${newChildRow}] for ${job.client} | ${job.job}. (Overflow handling)`
      );
      sheetTab.shiftRowGroupDepth(newChildRow, 1, 1);
      sheetTab.unhideRow(newChildRow, 1);
    });
  }

  for (const a1 of rangesToClear) {
    sheetTab.clearA1Range(a1);
  }

  return { count: updates, logs, overflowRowsCreated: projectGroupsNeedingRows.length };
}

const SHEET_ERR_TOKEN_RE_ = /^#(REF!|ERROR!|NAME\?|VALUE!|N\/A|NUM!|DIV\/0!|NULL!)(?:\b|\s|\(|$)/i;

export function isSheetErrorToken_(v) {
  return typeof v === "string" && SHEET_ERR_TOKEN_RE_.test(v.trim());
}

function hasAnyActiveJobRow_(jobTab) {
  const vGrid = Array.isArray(jobTab?.valuesGrid) ? jobTab.valuesGrid : (typeof jobTab?.getValues === "function" ? jobTab.getValues() : []);
  for (let r = 1; r < vGrid.length; r++) {
    const row = vGrid[r];
    if (!Array.isArray(row)) continue;
    if (String(row[0] ?? "").trim() !== "" || String(row[1] ?? "").trim() !== "") return true;
  }
  return false;
}

export function detectCollapsedCalcsTab_(calcsTab, jobTab = null) {
  const tabLabel = calcsTab?.name || "Calcs";
  if (!calcsTab) {
    if (jobTab && hasAnyActiveJobRow_(jobTab)) {
      return { collapsed: true, reason: `Error: ${tabLabel} tab is missing while active jobs exist.` };
    }
    return { collapsed: false, reason: "" };
  }
  const vGrid = Array.isArray(calcsTab.valuesGrid) ? calcsTab.valuesGrid : (typeof calcsTab.getValues === "function" ? calcsTab.getValues() : []);
  const notesGrid = calcsTab.notesGrid || {};
  if (notesGrid.__derived_values_stripped && !notesGrid._derivedHydrated) {
    return { collapsed: true, reason: `Error: ${tabLabel} derived values are stripped and unhydrated.` };
  }
  const hasJobs = jobTab ? hasAnyActiveJobRow_(jobTab) : true;
  if (vGrid.length === 0) {
    return hasJobs
      ? { collapsed: true, reason: `Error: ${tabLabel} values grid is empty while active jobs exist.` }
      : { collapsed: false, reason: "" };
  }
  if (isSheetErrorToken_(vGrid[0]?.[0])) {
    return { collapsed: true, reason: `Error: ${tabLabel}!A1 has spreadsheet error token (${String(vGrid[0][0]).slice(0, 40)}).` };
  }
  const hdrs = (vGrid[0] || []).map((h) => String(h || "").trim().toLowerCase());
  if (hasJobs && (hdrs.indexOf("start month") === -1 || hdrs.indexOf("end month") === -1)) {
    return { collapsed: true, reason: `Error: ${tabLabel} missing required 'Start Month'/'End Month' headers.` };
  }
  return { collapsed: false, reason: "" };
}

export function detectCollapsedConfirmedInvoiceFormulas_(confirmedTab, opts = {}) {
  if (!confirmedTab) return { collapsed: false, count: 0, sampleRows: [] };
  const minCollapsedRows = Number.isFinite(opts?.minCollapsedRows) ? Math.max(1, opts.minCollapsedRows) : 1;
  const slotCols = Array.isArray(opts?.slotCols) && opts.slotCols.length > 0 ? opts.slotCols : [41, 48, 55];
  const vGrid = Array.isArray(confirmedTab.valuesGrid) ? confirmedTab.valuesGrid : [];
  const fGrid = Array.isArray(confirmedTab.formulasGrid) ? confirmedTab.formulasGrid : [];
  const parseMoneyLocal = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
    if (v === "" || v === null || v === undefined) return NaN;
    const cleaned = String(v).replace(/[£$€,\s]/g, "").trim();
    if (!cleaned) return NaN;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : NaN;
  };
  const maxR = Math.max(vGrid.length, fGrid.length);
  const sampleRows = [];
  for (let r = 1; r < maxR; r++) {
    const agForm = String(fGrid[r]?.[32] ?? "").trim();
    const agVal = vGrid[r]?.[32];
    const hasIdentity = String(vGrid[r]?.[0] ?? "").trim() !== "" || String(vGrid[r]?.[1] ?? "").trim() !== "";
    const isExpectedBlankJobCostingAg = (() => {
      if (!agForm.startsWith("=") || isSheetErrorToken_(agVal)) return false;
      const rowNum1 = r + 1;
      const ifZeroMatch = /^=\s*IF\s*\(\s*\$?I\$?(\d+)\s*=\s*(?:0|""|'')\s*,\s*""\s*,/i.exec(agForm);
      const directIMatch = /^=\s*\$?I\$?(\d+)\s*$/i.exec(agForm);
      const refRow = ifZeroMatch ? Number(ifZeroMatch[1]) : directIMatch ? Number(directIMatch[1]) : 0;
      if (refRow !== rowNum1) return false;
      const colIVal = vGrid[r]?.[8];
      if (isSheetErrorToken_(colIVal)) return false;
      if (colIVal === "" || colIVal === null || colIVal === undefined) return true;
      const colINum = parseMoneyLocal(colIVal);
      return Number.isFinite(colINum) && Math.abs(colINum) <= 0.01;
    })();
    if (
      hasIdentity &&
      (isSheetErrorToken_(agVal) ||
        (agForm.startsWith("=") &&
          (agVal === "" || agVal === null || agVal === undefined) &&
          !isExpectedBlankJobCostingAg))
    ) {
      sampleRows.push(r + 1);
      continue;
    }
    const agNum = parseMoneyLocal(agVal);
    if (!Number.isFinite(agNum) || agNum <= 0.05) continue;
    for (const colIdx of slotCols) {
      const slotForm = String(fGrid[r]?.[colIdx] ?? "").trim();
      // Intentional manual static overrides do NOT start with "=" in formulasGrid
      if (!slotForm.startsWith("=") || slotForm.includes("!") || !/\$?AG\$?\d+/i.test(slotForm)) continue;
      const slotVal = vGrid[r]?.[colIdx];
      const slotNum = parseMoneyLocal(slotVal);
      if (
        slotVal === "" ||
        slotVal === null ||
        slotVal === undefined ||
        isSheetErrorToken_(slotVal) ||
        !Number.isFinite(slotNum) ||
        Math.abs(slotNum) <= 0.01
      ) {
        sampleRows.push(r + 1);
        break;
      }
    }
  }
  return {
    collapsed: sampleRows.length >= minCollapsedRows,
    count: sampleRows.length,
    sampleRows: sampleRows.slice(0, 15),
  };
}

export function detectCollapsedInvoiceInputs_({
  confirmedTab = null,
  pipelineTab = null,
  confCalcsTab = null,
  pipeCalcsTab = null,
  clientName = "",
} = {}) {
  const reportCollapse = (tabName, reason) => {
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName,
          subsystem: "invoice_inputs",
          tabName,
          reason,
        })
      )
      .catch(() => {});
    return { collapsed: true, reason };
  };
  if (confirmedTab) {
    const fConf = detectCollapsedConfirmedInvoiceFormulas_(confirmedTab, { minCollapsedRows: 1 });
    if (fConf.collapsed) {
      return reportCollapse(
        "Confirmed",
        `Error: Confirmed invoice formula/AG cell(s) collapsed to blank/0/error (rows: ${fConf.sampleRows.join(", ")}).`
      );
    }
    if (confCalcsTab !== undefined) {
      const cConf = detectCollapsedCalcsTab_(confCalcsTab, confirmedTab);
      if (cConf.collapsed) return reportCollapse("ConfCalcs", cConf.reason);
    }
  }
  if (pipelineTab) {
    const fPipe = detectCollapsedConfirmedInvoiceFormulas_(pipelineTab, { minCollapsedRows: 1 });
    if (fPipe.collapsed) {
      return reportCollapse(
        "Pipeline",
        `Error: Pipeline invoice formula/AG cell(s) collapsed to blank/0/error (rows: ${fPipe.sampleRows.join(", ")}).`
      );
    }
    if (pipeCalcsTab !== undefined) {
      const cPipe = detectCollapsedCalcsTab_(pipeCalcsTab, pipelineTab);
      if (cPipe.collapsed) return reportCollapse("PipeCalcs", cPipe.reason);
    }
  }
  return { collapsed: false, reason: "" };
}

export function evaluateAuditInvoiceGaps_({
  keyInfoTab,
  alertTab,
  confirmedTab,
  pipelineTab,
  confCalcsTab,
  pipeCalcsTab,
  nowDate = new Date(),
  pushDays = DEFAULT_STALE_PUSH_DAYS,
} = {}) {
  const projLogicMode = (alertTab ? getTabCellValue_(alertTab, "B50") : "") || "50-50";
  const retainerDayVal = parseInt(alertTab ? getTabCellValue_(alertTab, "B51") : "", 10) || 28;
  const defaultDays = parseInt(alertTab ? getTabCellValue_(alertTab, "B52") : "", 10) || 30;

  try {
    getKeyInfoCellValue_(keyInfoTab, "X28", true);
  } catch (e) {
    return {
      count: 0,
      logs: ["Error: Audit Invoice Gaps - " + e.message],
      hasError: true,
      error: e.message,
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  if (!confirmedTab && !pipelineTab) {
    return {
      count: 0,
      logs: ["Error: Audit Invoice Gaps - Neither 'Confirmed' nor 'Pipeline' sheet found in Client Spreadsheet."],
      hasError: true,
      error: "Neither 'Confirmed' nor 'Pipeline' sheet found in Client Spreadsheet.",
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  const inputGuard = detectCollapsedInvoiceInputs_({
    confirmedTab,
    pipelineTab,
    confCalcsTab,
    pipeCalcsTab,
  });
  if (inputGuard.collapsed) {
    return {
      count: 0,
      logs: [inputGuard.reason],
      hasError: true,
      error: inputGuard.reason,
      confirmedOverflowRowsCreated: 0,
      pipelineOverflowRowsCreated: 0,
    };
  }

  let totalUpdateCount = 0;
  let confirmedOverflowRowsCreated = 0;
  let pipelineOverflowRowsCreated = 0;
  const allLogs = [];
  if (confirmedTab) {
    const res = runInvoiceSheetAudit_({
      sheetTab: confirmedTab,
      calcsTab: confCalcsTab,
      logicMode: projLogicMode,
      retainerDay: retainerDayVal,
      defaultDays,
      nowDate,
      pushDays,
    });
    totalUpdateCount += res.count;
    confirmedOverflowRowsCreated += res.overflowRowsCreated || 0;
    if (res.logs.length > 0) allLogs.push(...res.logs);
  }
  if (pipelineTab) {
    const res = runInvoiceSheetAudit_({
      sheetTab: pipelineTab,
      calcsTab: pipeCalcsTab,
      logicMode: projLogicMode,
      retainerDay: retainerDayVal,
      defaultDays,
      nowDate,
      pushDays,
    });
    totalUpdateCount += res.count;
    pipelineOverflowRowsCreated += res.overflowRowsCreated || 0;
    if (res.logs.length > 0) allLogs.push(...res.logs);
  }

  return {
    count: totalUpdateCount,
    logs: allLogs,
    confirmedOverflowRowsCreated,
    pipelineOverflowRowsCreated,
  };
}

// ============================================================================
// 7. ROLLING LOG & INVCOMP EVALUATION HELPERS
// ============================================================================

export function computeUpdatedRollingLog_(rawHistory, count, isSuccess, runMsg, nowMs = Date.now()) {
  const dayMillis = 24 * 60 * 60 * 1000;
  const weekMillis = 7 * dayMillis;
  const weekCutoff = nowMs - weekMillis;
  const dayCutoff = nowMs - dayMillis;

  let history = [];
  try {
    if (rawHistory && rawHistory !== "") {
      const parsed = JSON.parse(rawHistory);
      if (Array.isArray(parsed)) history = parsed;
    }
  } catch {
    history = [];
  }

  let cleanCount = 0;
  if (typeof count === "number") cleanCount = count;
  else if (typeof count === "object" && count !== null && count.count !== undefined) cleanCount = Number(count.count) || 0;

  history.push({ ts: nowMs, c: cleanCount, s: isSuccess, m: String(runMsg) });
  history = history.filter((entry) => entry.ts > weekCutoff);

  let totalDayUpdates = 0;
  let totalWeekUpdates = 0;
  let totalFailures = 0;
  let lastError = "";

  for (const entry of history) {
    let val = entry.c;
    if (typeof val === "object" && val !== null) val = val.count ? Number(val.count) : 0;
    if (Number.isNaN(val)) val = 0;
    totalWeekUpdates += Number(val) || 0;
    if (entry.ts > dayCutoff) {
      totalDayUpdates += Number(val) || 0;
      if (!entry.s) {
        totalFailures++;
        lastError = entry.m;
      }
    }
  }

  let summary = `L: ${cleanCount} D: ${totalDayUpdates} W: ${totalWeekUpdates}`;
  if (totalFailures > 0) {
    summary += ` | ${totalFailures} Failures`;
    if (lastError) summary += ` (Last: ${lastError.substring(0, 10)}...)`;
  } else if (runMsg && runMsg !== "Run OK") {
    summary += runMsg.startsWith(" |") ? runMsg : ` | ${runMsg}`;
  } else {
    summary += " | OK";
  }

  return { historyJson: JSON.stringify(history), summary };
}

function buildInvCompGridWithControls_(masterBundle, confCalcsValues, lookbackA2, e2Value) {
  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["InvFromApp"]));
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const invCompGrid = (seedTabs.InvComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (invCompGrid.length <= 1) invCompGrid.push([]);
  while (invCompGrid[1].length <= 4) invCompGrid[1].push("");
  invCompGrid[1][0] = lookbackA2;
  invCompGrid[1][4] = e2Value;

  const grids = {
    InvFromApp: rawTabs.InvFromApp || [],
    InvAppList: seedTabs.InvAppList || [],
    InvDashList: seedTabs.InvDashList || [],
    InvComp: invCompGrid,
    KeyInfo: masterBundle?.config?.master_key_info_grid || [],
    ConfCalcs: (confCalcsValues || []).slice(0, 5001).map((r) => (Array.isArray(r) ? r.slice(0, 267) : [])),
  };

  evaluateInvAppList(grids);
  evaluateInvDashList(grids);
  evaluateInvComp(grids);
  return grids;
}

function resolveInvCompRightHeaderMap_(invCompData) {
  const headers = invCompData[4] || [];
  const currencyIndex = headers.map((hh) => String(hh ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
  if (currencyIndex === -1) throw new Error('InvComp: "Currency" column not found.');

  const h = Object.create(null);
  for (let ci = currencyIndex + 1; ci < headers.length; ci++) {
    const normalizedHeader = String(headers[ci] ?? "").trim().replace(/\s+/g, " ");
    if (h[normalizedHeader] === undefined) h[normalizedHeader] = ci;
  }
  return h;
}

function runInvCompMatchPass_({
  masterBundle,
  confCalcsValues,
  alertTab,
  keyInfoTab,
  confirmedTab,
  nowDate = new Date(),
  missingOnly = false,
  invoiceMethod = null,
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
  invoiceMetaLookup = null,
} = {}) {
  const valB32 = getTabCellValue_(alertTab, "B32");
  const allowDupOverride = String(getTabCellValue_(alertTab, "B46")) === "Yes";

  const settings = getDiscrepancySettings_(alertTab, "A40:B45");
  const missingInvoiceAction = String(getTabCellValue_(alertTab, "B39")).trim().toLowerCase();
  if (missingInvoiceAction === "include") settings.include.push("Missing invoice?");
  else if (missingInvoiceAction === "exclude") settings.exclude.push("Missing invoice?");

  const evalB32 = buildInvCompGridWithControls_(masterBundle, confCalcsValues, valB32, true);
  const invCompTab = makeMasterNativeTab_("InvComp", evalB32.InvComp);
  const invCompData = invCompTab.getValues();
  const h = resolveInvCompRightHeaderMap_(invCompData);

  const colPush = h["Push?"] !== undefined ? h["Push?"] : h["Push inv?"];
  if (colPush === undefined) throw new Error("Agent: Could not find 'Push?' column.");

  const getIndices = (headerList) => headerList.map((name) => h[name]).filter((idx) => idx !== undefined);
  const includeIndices = getIndices(settings.include);
  const excludeIndices = getIndices(settings.exclude);
  const colMissing = h["Missing invoice?"];
  const colAmtMismatch = h["Inv amt mismatch?"];
  const colDuplicate = h["Duplicate inv no ?"];
  const colDBAmt = h["DB Inv Amt"];
  const colXeroAmt = h["Xero Inv Amt"];

  let tickedCount = 0;
  for (let ri = 5; ri < invCompData.length; ri++) {
    const row = invCompData[ri];
    let isExcluded = false;
    for (const idx of excludeIndices) {
      if (row[idx] === 1) {
        if (allowDupOverride && idx === colAmtMismatch && colDuplicate !== undefined && row[colDuplicate] === 1) {
          continue;
        }
        isExcluded = true;
        break;
      }
    }
    if (isExcluded) continue;

    let shouldUpdate = false;
    if (missingOnly) {
      shouldUpdate =
        settings.include.includes("Missing invoice?") && colMissing !== undefined && row[colMissing] === 1;
    } else {
      shouldUpdate = includeIndices.some((idx) => row[idx] === 1);
      if (settings.include.includes("Inv amt mismatch?") && colAmtMismatch !== undefined && row[colAmtMismatch] === 1) {
        const otherFlags = includeIndices.filter((idx) => idx !== colAmtMismatch).some((idx) => row[idx] === 1);
        if (colDBAmt !== undefined && colXeroAmt !== undefined) {
          const diff = Math.abs(row[colDBAmt] - row[colXeroAmt]);
          if (diff >= 0.05 && !otherFlags) shouldUpdate = false;
        }
      }
    }

    if (shouldUpdate) {
      invCompTab.setCell(ri + 1, colPush + 1, true, { recordRemote: false });
      tickedCount++;
    }
  }

  let pushRes = { count: 0, processedInvoices: [], logs: [] };
  if (tickedCount > 0) {
    const resolvedMethod =
      String(invoiceMethod || (keyInfoTab ? getTabCellValue_(keyInfoTab, "F8") : "") || "Whole").trim() || "Whole";
    const formatRule = String(
      masterBundle?.config?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
        evalB32?.InvAppList?.[0]?.[5] ||
        "Full"
    ).trim();
    const metaLookup =
      invoiceMetaLookup || buildInvoiceMetaLookupFromMasterBundle_(masterBundle, formatRule, resolvedMethod);

    pushRes = evaluatePushInvDetailsToConfirmed_({
      invCompTab,
      alertTab,
      keyInfoTab,
      confirmedTab,
      nowDate,
      invoiceMetaLookup: metaLookup,
      invoiceMethod: resolvedMethod,
      autoMatchDrafts: parseAutoMatchDrafts(autoMatchDrafts, DEFAULT_AUTO_MATCH_DRAFTS),
    });
  }

  return {
    count: pushRes.count || 0,
    processedInvoices: pushRes.processedInvoices || [],
    logs: pushRes.logs || [],
    tickedCount,
    headerIndices: h,
  };
}

function evaluateInvCompB33Summary_({ masterBundle, confCalcsValues, alertTab, headerIndices = null } = {}) {
  const valB33 = getTabCellValue_(alertTab, "B33");
  const evalB33 = buildInvCompGridWithControls_(masterBundle, confCalcsValues, valB33, true);
  const finalData = makeMasterNativeTab_("InvComp", evalB33.InvComp).getValues();
  const h = headerIndices || resolveInvCompRightHeaderMap_(finalData);
  const getIndices = (headerList) => headerList.map((name) => h[name]).filter((idx) => idx !== undefined);
  const allDashIdx = getIndices(["Missing invoice?", "Client mismatch", "Inv amt mismatch?", "Duplicate inv no ?"]);
  const allAppIdx = getIndices(["Sent date mismatch?", "Fully paid on mismatch?", "Status mismatch?"]);
  const dashDisc = countRowsWithFlags_(finalData, 5, allDashIdx);
  const appDisc = countRowsWithFlags_(finalData, 5, allAppIdx);
  return { evalB33, dashDisc, appDisc };
}

/**
 * Re-runs missing-invoice matching in-memory when Step 7b creates Confirmed overflow child rows,
 * placing remaining invoices (e.g., 4th+ project instalments) in the same automation run.
 */
export async function runOverflowInvoiceRematchLoop_({
  ctx,
  masterBundle,
  clientTabs,
  alertTab,
  keyInfoTab,
  invFromAppGrid,
  invAppListGrid,
  nowDate = new Date(),
  staleInvoicePushDays = DEFAULT_STALE_PUSH_DAYS,
  invoiceMethod = null,
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
  invoiceMetaLookup = null,
  initialOverflowRows = 0,
  maxPasses = 3,
  refreshConfCalcs = null,
} = {}) {
  const emptyResult = {
    matchedCount: 0,
    extraUpdateCount: 0,
    processedInvoices: [],
    logs: [],
    passesRun: 0,
    hasError: false,
    error: "",
  };

  if ((initialOverflowRows || 0) <= 0) return emptyResult;
  const missingAction = String(getTabCellValue_(alertTab, "B39")).trim().toLowerCase();
  const handlingMethod = String(getTabCellValue_(alertTab, "D39")).trim();
  if (missingAction !== "include" || handlingMethod !== "Look for slot") return emptyResult;

  const refreshCalcsFn =
    typeof refreshConfCalcs === "function"
      ? refreshConfCalcs
      : () => refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });

  let pendingOverflow = initialOverflowRows;
  let matchedCount = 0;
  let extraUpdateCount = 0;
  const processedInvoices = [];
  const logs = [];
  let passesRun = 0;
  let hasError = false;
  let error = "";

  for (let pass = 1; pass <= maxPasses && pendingOverflow > 0; pass++) {
    await refreshCalcsFn();
    const confCalcsValues = clientTabs.ConfCalcs?.valuesGrid || [];
    const matchRes = runInvCompMatchPass_({
      masterBundle,
      confCalcsValues,
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      missingOnly: true,
      invoiceMethod,
      autoMatchDrafts,
      invoiceMetaLookup,
    });

    if ((matchRes.count || 0) === 0) break;

    passesRun++;
    matchedCount += matchRes.count;
    extraUpdateCount += matchRes.count;
    if (Array.isArray(matchRes.processedInvoices)) {
      processedInvoices.push(...matchRes.processedInvoices);
    }
    logs.push(
      `Matched/Updated ${matchRes.count} Invoices from Xero (Overflow Pass ${pass}):\n` +
        (matchRes.logs || []).join("\n")
    );

    const overdueRes = evaluateUpdateOverdueInvoicesInConfirmed_({
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (overdueRes.hasError || overdueRes.error) {
      const errMsg = `Error: Overdue Invoices (Overflow Pass ${pass}) - ${overdueRes.error}`;
      logs.push(errMsg);
      hasError = true;
      if (!error) error = errMsg;
      break;
    }
    if ((overdueRes.count || 0) > 0) {
      extraUpdateCount += overdueRes.count;
      logs.push(`Updated ${overdueRes.count} Overdue Invoices (Overflow Pass ${pass}):\n` + overdueRes.logs.join("\n"));
    }

    const partPaidRes = evaluateProcessPartPaidInvoices_({
      keyInfoTab,
      invFromAppTab: makeMasterNativeTab_("InvFromApp", invFromAppGrid),
      invAppListTab: makeMasterNativeTab_("InvAppList", invAppListGrid),
      confirmedTab: clientTabs.Confirmed,
      nowDate,
    });
    if (partPaidRes.hasError || partPaidRes.error) {
      const errMsg = `Error: Part-Paid Invoices (Overflow Pass ${pass}) - ${partPaidRes.error}`;
      logs.push(errMsg);
      hasError = true;
      if (!error) error = errMsg;
      break;
    }
    if ((partPaidRes.count || 0) > 0) {
      extraUpdateCount += partPaidRes.count;
      logs.push(`Updated ${partPaidRes.count} Part-Paid Invoices (Overflow Pass ${pass}):\n` + partPaidRes.logs.join("\n"));
    }

    await refreshCalcsFn();
    const gapFormulaCheck = detectCollapsedInvoiceInputs_({
      confirmedTab: clientTabs.Confirmed,
      confCalcsTab: clientTabs.ConfCalcs,
      clientName: ctx?.clientName || "",
    });
    if (gapFormulaCheck.collapsed) {
      logs.push(gapFormulaCheck.reason);
      hasError = true;
      if (!error) error = gapFormulaCheck.reason;
      break;
    }

    const reGapRes = evaluateAuditInvoiceGaps_({
      keyInfoTab,
      alertTab,
      confirmedTab: clientTabs.Confirmed,
      pipelineTab: null,
      confCalcsTab: clientTabs.ConfCalcs,
      pipeCalcsTab: null,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (reGapRes.hasError || reGapRes.error) {
      const errMsg = `Error: Post-Match Invoice Gaps (Overflow Pass ${pass}) - ${reGapRes.error}`;
      logs.push(errMsg);
      hasError = true;
      if (!error) error = errMsg;
      break;
    }
    if ((reGapRes.count || 0) > 0) {
      extraUpdateCount += reGapRes.count;
      logs.push(`Post-Match Re-Audited ${reGapRes.count} Invoice Gaps (Overflow Pass ${pass}):\n` + reGapRes.logs.join("\n"));
    }

    pendingOverflow = reGapRes.confirmedOverflowRowsCreated || 0;
  }

  return {
    matchedCount,
    extraUpdateCount,
    processedInvoices,
    logs,
    passesRun,
    hasError,
    error,
  };
}

// ============================================================================
// 8. LIVE DIRECT EXECUTION WRAPPERS (PHASE 7E-2)
// ============================================================================

async function loadInvoiceContextBundle_(ctx, { needConfCalcs = false } = {}) {
  const [masterBundle, confCalcRec, tki] = await Promise.all([
    preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["invoices"] }),
    needConfCalcs
      ? loadNativeClientTabRecordsBatch(ctx, ["ConfCalcs"], { source: "db", valuesOnly: true, includeNotes: false })
      : Promise.resolve({}),
    ctx?.clientId ? loadTenantKeyInfo(ctx.clientId).catch(() => null) : Promise.resolve(null),
  ]);
  const cfg = masterBundle?.config || {};
  const keyInfoGrid = (cfg.master_key_info_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  const alertGrid = (cfg.data_chg_alert_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
  const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["InvFromApp"]));
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const staleInvoicePushDays = parseStalePushDays(tki?.automation_config?.invoices?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
  const invoiceMethod = String(tki?.invoice_method || keyInfoGrid?.[7]?.[5] || "Whole").trim() || "Whole";
  const autoMatchDrafts = parseAutoMatchDrafts(
    tki?.automation_config?.invoices?.autoMatchDrafts,
    DEFAULT_AUTO_MATCH_DRAFTS
  );
  const formatRule = String(
    cfg.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      tki?.automation_config?.invoiceNumberFormatting ||
      seedTabs.InvAppList?.[0]?.[5] ||
      "Full"
  ).trim();
  const invoiceMetaLookup = buildInvoiceMetaLookupFromMasterBundle_(masterBundle, formatRule, invoiceMethod);

  return {
    masterBundle,
    keyInfoGrid,
    alertGrid,
    invFromAppGrid: rawTabs.InvFromApp || [],
    invAppListGrid: seedTabs.InvAppList || [],
    confCalcsValues: confCalcRec?.ConfCalcs?.values_grid || [],
    staleInvoicePushDays,
    invoiceMethod,
    autoMatchDrafts,
    invoiceMetaLookup,
  };
}

function makeMasterNativeTab_(name, valuesGrid) {
  return new NativeGridTab({
    sheetRole: "master",
    name,
    valuesGrid,
    isRemote: false,
  });
}

async function persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, workspace, tabsToFlush, { dryRun = false, invDomains = ["inv"] } = {}) {
  if (dryRun) return;
  await commitRelationalAutomatorWorkspace(ctx, workspace, tabsToFlush, { sheetsApi, dryRun: false });
  invalidateClientNativeMasterCompCache(ctx.clientName);
  invalidateClientRelationalMasterCache(ctx.clientName);
  await computeAndPersistNativeMasterComparisons(ctx, { domains: invDomains, source: "db" }).catch(() => { });
  await invalidateClientActivityCache(ctx.clientName).catch(() => { });
}

export async function pushMatchedInvoicesToConfirmedDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPurePushInvDetailsDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPurePushInvDetailsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, invoiceMethod, autoMatchDrafts, invoiceMetaLookup }, clientTabs, invCompGrid] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed"], { sheetsApi }),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "InvComp"),
  ]);

  const res = evaluatePushInvDetailsToConfirmed_({
    invCompTab: makeMasterNativeTab_("InvComp", invCompGrid),
    alertTab: makeMasterNativeTab_("DataChgAlert", alertGrid),
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    confirmedTab: clientTabs.Confirmed,
    nowDate,
    invoiceMetaLookup,
    invoiceMethod,
    autoMatchDrafts,
  });

  if (clientTabs.Confirmed) {
    await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, [clientTabs.Confirmed], { dryRun });
  }
  return res;
}

export async function processPartPaidInvoicesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureUpdatePartPaidInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureUpdatePartPaidInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, invFromAppGrid, invAppListGrid }, clientTabs] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed"], { sheetsApi }),
  ]);

  const res = evaluateProcessPartPaidInvoices_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    invFromAppTab: makeMasterNativeTab_("InvFromApp", invFromAppGrid),
    invAppListTab: makeMasterNativeTab_("InvAppList", invAppListGrid),
    confirmedTab: clientTabs.Confirmed,
    nowDate,
  });

  if (clientTabs.Confirmed) {
    await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, [clientTabs.Confirmed], { dryRun });
  }
  return res;
}

export async function updateStaleUnsentInvoicesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureRollForwardUnsentStaleInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureRollForwardUnsentStaleInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, staleInvoicePushDays }, clientTabs] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed"], { sheetsApi }),
  ]);

  const res = evaluateUpdateStaleUnsentInvoices_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    confirmedTab: clientTabs.Confirmed,
    nowDate,
    pushDays: staleInvoicePushDays,
  });

  if (clientTabs.Confirmed) {
    await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, [clientTabs.Confirmed], { dryRun });
  }
  return res;
}

export async function updateOverdueInvoicesInConfirmedDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureRollForwardOverdueInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureRollForwardOverdueInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, staleInvoicePushDays }, clientTabs] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed"], { sheetsApi }),
  ]);

  const res = evaluateUpdateOverdueInvoicesInConfirmed_({
    alertTab: makeMasterNativeTab_("DataChgAlert", alertGrid),
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    confirmedTab: clientTabs.Confirmed,
    nowDate,
    pushDays: staleInvoicePushDays,
  });

  if (clientTabs.Confirmed) {
    await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, [clientTabs.Confirmed], { dryRun });
  }
  return res;
}

export async function runRetainerInvoiceFixDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureRetainerAuditDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureRetainerAuditDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid }, clientTabs] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "ConfCalcs"], { sheetsApi }),
  ]);

  const preRetainerGuard = detectCollapsedInvoiceInputs_({
    confirmedTab: clientTabs.Confirmed,
    confCalcsTab: clientTabs.ConfCalcs,
    clientName: ctx?.clientName || "",
  });
  if (preRetainerGuard.collapsed) {
    return {
      logs: [preRetainerGuard.reason],
      flagAlertSheet: false,
      hasError: true,
      error: preRetainerGuard.reason,
    };
  }

  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);
  const res = evaluateProcessRetainerAudit_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    alertTab,
    confirmedTab: clientTabs.Confirmed,
    nowDate,
  });

  if (!dryRun) {
    if (res.flagAlertSheet) {
      await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertTab.valuesGrid }).catch(() => { });
    }
    if (clientTabs.Confirmed) {
      await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, [clientTabs.Confirmed], { dryRun });
    }
  }
  return res;
}

export async function runManualInvoiceGapScanDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { runPureAuditInvoiceGapsDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureAuditInvoiceGapsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
  }
  const sheetsApi = sheets || (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const [{ keyInfoGrid, alertGrid, staleInvoicePushDays }, clientTabs] = await Promise.all([
    loadInvoiceContextBundle_(ctx),
    loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], { sheetsApi }),
  ]);

  const preManualGuard = detectCollapsedInvoiceInputs_({
    confirmedTab: clientTabs.Confirmed,
    pipelineTab: clientTabs.Pipeline,
    confCalcsTab: clientTabs.ConfCalcs,
    pipeCalcsTab: clientTabs.PipeCalcs,
    clientName: ctx?.clientName || "",
  });
  if (preManualGuard.collapsed) {
    return { count: 0, logs: [preManualGuard.reason], hasError: true, error: preManualGuard.reason };
  }

  const res = evaluateAuditInvoiceGaps_({
    keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoGrid),
    alertTab: makeMasterNativeTab_("DataChgAlert", alertGrid),
    confirmedTab: clientTabs.Confirmed,
    pipelineTab: clientTabs.Pipeline,
    confCalcsTab: clientTabs.ConfCalcs,
    pipeCalcsTab: clientTabs.PipeCalcs,
    nowDate,
    pushDays: staleInvoicePushDays,
  });

  const dirtyClientTabs = [clientTabs.Confirmed, clientTabs.Pipeline].filter((t) => t && t.dirty);
  if (dirtyClientTabs.length > 0) {
    await persistConfirmedMutationsAndComparisons_(sheetsApi, ctx, clientTabs, dirtyClientTabs, { dryRun });
  }
  return res;
}

/**
 * 100% Verbatim Node/SQL port of `runAgencyAutomator(true, false, false)` Part 1: INVOICES.
 */
export async function runNativeInvoiceSequenceDirect(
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
    const { runPureInvoiceSequenceDirect } = await import("./automators/pureInvoiceAutomatorService.js");
    return runPureInvoiceSequenceDirect(ctx, {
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
      await Promise.resolve(onProgress({ phase: "invoice", message: msg })).catch(() => { });
    }
  };

  let {
    masterBundle,
    keyInfoGrid,
    alertGrid,
    invFromAppGrid,
    invAppListGrid,
    staleInvoicePushDays,
    invoiceMethod,
    autoMatchDrafts,
    invoiceMetaLookup,
  } = await loadInvoiceContextBundle_(ctx);
  const keyInfoTab = makeMasterNativeTab_("KeyInfo", keyInfoGrid);
  const alertTab = makeMasterNativeTab_("DataChgAlert", alertGrid);

  let updateCount = 0;
  let isSuccess = true;
  let msg = "";
  const logs = [];
  let summaryText = "";
  let hasInvErrors = false;
  let firstError = "";

  // Lock DataChgAlert!B4 = "YES", C4 = nowDate
  alertTab.setCell(4, 2, "YES", { recordRemote: false });
  alertTab.setCell(4, 3, nowDate, { recordRemote: false });
  if (!dryRun) {
    await syncMasterContextGridsToConfig(ctx, { DataChgAlert: alertTab.valuesGrid }).catch(() => { });
  }

  let invPullResult = null;
  let pullConnErr = null;
  let invPreflightCapture = null;
  let postMatchGrids = null;
  let invStats = { updated: 0, dashDisc: 0, appDisc: 0, logs: [], processedInvoices: [] };

  try {
    await progress("Starting invoice sequence...");

    // Step 1: Pull fresh invoices via PullInvoicesBasedOn(true)
    if (!skipPull) {
      try {
        const pullRes = await pullNativeAccountingInvoices(ctx, {
          persistToDb: !dryRun,
          skipComparisonRecompute: true,
        });
        if (pullRes?.success) {
          invPullResult = {
            newInvoices: pullRes.newInvoices || [],
            updatedInvoices: pullRes.updatedInvoices || [],
          };
        } else {
          pullConnErr = pullRes?.lastError || "Invoice pull returned failure.";
        }
      } catch (pullErr) {
        pullConnErr = pullErr.message;
      }

      const newInvCount = invPullResult?.newInvoices?.length || 0;
      const updInvCount = invPullResult?.updatedInvoices?.length || 0;
      await progress(`Invoices pulled: ${newInvCount} new, ${updInvCount} updated`);
    }

    if (!dryRun && invPullResult) {
      invalidateClientRelationalMasterCache(ctx.clientName);
      ({
        masterBundle,
        keyInfoGrid,
        alertGrid,
        invFromAppGrid,
        invAppListGrid,
        staleInvoicePushDays,
        invoiceMethod,
        autoMatchDrafts,
        invoiceMetaLookup,
      } = await loadInvoiceContextBundle_(ctx));
      alertTab.valuesGrid = alertGrid.map((r) => [...r]);
      alertTab.formulasGrid = alertGrid.map((r) => [...r]);
    }

    // Load client workspace once and reuse across steps
    const loadFreshClientTabs = () =>
      loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], { sheetsApi });
    let clientTabs = await loadFreshClientTabs();

    // Step 2: Retainer Audit (guarded against collapsed Confirmed invoice formulas & ConfCalcs)
    const runRetainerFix = String(getTabCellValue_(alertTab, "B48")) === "Yes";
    if (runRetainerFix) {
      const preRetGuard = detectCollapsedInvoiceInputs_({
        confirmedTab: clientTabs.Confirmed,
        confCalcsTab: clientTabs.ConfCalcs,
        clientName: ctx?.clientName || "",
      });
      if (preRetGuard.collapsed) {
        logs.push(preRetGuard.reason);
        hasInvErrors = true;
        if (!firstError) firstError = preRetGuard.reason;
      } else {
        await progress("Auditing retainer schedules...");
        const retRes = evaluateProcessRetainerAudit_({
          keyInfoTab,
          alertTab,
          confirmedTab: clientTabs.Confirmed,
          nowDate,
        });
      if (retRes.hasError || retRes.error) {
        logs.push(`Error: Retainer Audit - ${retRes.error}`);
        hasInvErrors = true;
        if (!firstError) firstError = `Error: Retainer Audit - ${retRes.error}`;
      } else {
        const rCount = retRes.count || 0;
        updateCount += rCount;
        alertTab.setCell(2, 43, rCount > 0 ? "Yes" : "No", { recordRemote: false }); // AQ2
        if (rCount > 0) {
          msg += ` | Ret: ${rCount}`;
          if (retRes.logs?.length > 0) {
            logs.push(`[Retainers] Action taken on ${rCount} retainer job(s):\n` + retRes.logs.join("\n"));
          }
        }
        if (clientTabs.Confirmed?.dirty) {
          await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
        }
        }
      }
    } else {
      alertTab.setCell(2, 43, "No", { recordRemote: false }); // AQ2
    }

    // Step 3: Invoice Gap Audit
    await progress("Auditing invoice gaps across pipeline and confirmed jobs...");
    const preGapFormulaCheck = detectCollapsedInvoiceInputs_({
      confirmedTab: clientTabs.Confirmed,
      pipelineTab: clientTabs.Pipeline,
      confCalcsTab: clientTabs.ConfCalcs,
      pipeCalcsTab: clientTabs.PipeCalcs,
      clientName: ctx?.clientName || "",
    });
    if (preGapFormulaCheck.collapsed) {
      const collapseMsg = preGapFormulaCheck.reason;
      logs.push(collapseMsg);
      hasInvErrors = true;
      if (!firstError) firstError = collapseMsg;
    } else {
      const gapRes = evaluateAuditInvoiceGaps_({
        keyInfoTab,
        alertTab,
        confirmedTab: clientTabs.Confirmed,
        pipelineTab: clientTabs.Pipeline,
        confCalcsTab: clientTabs.ConfCalcs,
        pipeCalcsTab: clientTabs.PipeCalcs,
        nowDate,
        pushDays: staleInvoicePushDays,
      });
      if (gapRes.hasError || gapRes.error) {
        logs.push(`Error: Audit Invoice Gaps - ${gapRes.error}`);
        hasInvErrors = true;
        if (!firstError) firstError = `Error: Audit Invoice Gaps - ${gapRes.error}`;
      } else {
        updateCount += gapRes.count;
        if (gapRes.count > 0) {
          msg += ` | Gaps: ${gapRes.count}`;
          logs.push(`Created/Adjusted ${gapRes.count} Invoice Gaps:\n` + gapRes.logs.join("\n"));
        }
      }
    }

    // Step 3b: Pre-match Part-Paid Invoices
    let prePartPaidRes = null;
    try {
      prePartPaidRes = evaluateProcessPartPaidInvoices_({
        keyInfoTab,
        invFromAppTab: makeMasterNativeTab_("InvFromApp", invFromAppGrid),
        invAppListTab: makeMasterNativeTab_("InvAppList", invAppListGrid),
        confirmedTab: clientTabs.Confirmed,
        nowDate,
      });
      if (prePartPaidRes && !prePartPaidRes.hasError && !prePartPaidRes.error && (prePartPaidRes.count || 0) > 0) {
        updateCount += prePartPaidRes.count;
        msg += ` | Part-paid: ${prePartPaidRes.count}`;
        logs.push(`Updated ${prePartPaidRes.count} Part-Paid Invoices:\n` + (prePartPaidRes.logs || []).join("\n"));
      }
    } catch (prePpErr) {
      console.warn("Pre-match Part-Paid Invoices warning: " + prePpErr.message);
    }

    // Refresh ConfCalcs/PipeCalcs in memory before evaluating InvComp so ConfCalcs reflects Steps 2, 3, 3b
    if (clientTabs.Confirmed?.dirty || clientTabs.Pipeline?.dirty) {
      await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, {
        includeConf: Boolean(clientTabs.Confirmed?.dirty),
        includePipe: Boolean(clientTabs.Pipeline?.dirty),
      });
    }

    // Step 4: Invoice Matching (`processInvoices`)
    await progress("Matching and reconciling invoices against Confirmed jobs...");
    invStats = { updated: 0, dashDisc: 0, appDisc: 0, logs: [], processedInvoices: [] };
    let step4HeaderIndices = null;
    try {
      const confCalcsValues = clientTabs.ConfCalcs?.valuesGrid || [];
      const matchRes = runInvCompMatchPass_({
        masterBundle,
        confCalcsValues,
        alertTab,
        keyInfoTab,
        confirmedTab: clientTabs.Confirmed,
        nowDate,
        missingOnly: false,
        invoiceMethod,
        autoMatchDrafts,
        invoiceMetaLookup,
      });
      step4HeaderIndices = matchRes.headerIndices;
      invStats.updated = matchRes.count || 0;
      invStats.processedInvoices = matchRes.processedInvoices || [];
      invStats.logs = matchRes.logs || [];

      // Refresh ConfCalcs in memory after PushInv so B33 discrepancy count reflects updates
      if (clientTabs.Confirmed?.dirty) {
        await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
      }

      const b33Summary = evaluateInvCompB33Summary_({
        masterBundle,
        confCalcsValues: clientTabs.ConfCalcs?.valuesGrid || confCalcsValues,
        alertTab,
        headerIndices: step4HeaderIndices,
      });
      invStats.dashDisc = b33Summary.dashDisc;
      invStats.appDisc = b33Summary.appDisc;
      // Persist B33 ("Months for others") to inv_comp_controls / pulse_discrepancies for PMA reporting,
      // matching DirComp persisting B102 while auto-matching continues using B32 ("Months to compare").
      postMatchGrids = b33Summary.evalB33;

      updateCount += invStats.updated || 0;
      alertTab.setCell(2, 32, invStats.dashDisc, { recordRemote: false }); // AF2
      alertTab.setCell(2, 33, invStats.appDisc, { recordRemote: false });  // AG2
      if (invStats.updated > 0) {
        logs.push(`Matched/Updated ${invStats.updated} Invoices from Xero:\n` + (invStats.logs || []).join("\n"));
      }
    } catch (matchErr) {
      logs.push(`Error: Invoice Matching - ${matchErr.message}`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Invoice Matching - ${matchErr.message}`;
    }

    // Step 5: Stale Unsent
    await progress("Sweeping stale unsent and overdue invoices...");
    const staleRes = evaluateUpdateStaleUnsentInvoices_({
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (staleRes.hasError || staleRes.error) {
      logs.push(`Error: Stale Invoices - ${staleRes.error}`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Stale Invoices - ${staleRes.error}`;
    } else {
      alertTab.setCell(2, 59, staleRes.count, { recordRemote: false }); // BG2
      updateCount += staleRes.count;
      if (staleRes.count > 0) {
        msg += ` | Stale: ${staleRes.count}`;
        logs.push(`Updated ${staleRes.count} Stale Invoices:\n` + staleRes.logs.join("\n"));
      }
    }

    // Step 6: Overdue
    const overdueRes = evaluateUpdateOverdueInvoicesInConfirmed_({
      alertTab,
      keyInfoTab,
      confirmedTab: clientTabs.Confirmed,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    if (overdueRes.hasError || overdueRes.error) {
      logs.push(`Error: Overdue Invoices - ${overdueRes.error}`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Overdue Invoices - ${overdueRes.error}`;
    } else {
      updateCount += overdueRes.count;
      if (overdueRes.count > 0) {
        logs.push(`Updated ${overdueRes.count} Overdue Invoices:\n` + overdueRes.logs.join("\n"));
      }
    }

    // Step 7: Post-match Part-Paid Invoices
    await progress("Processing part-paid invoices in Confirmed...");
    const partPaidRes = evaluateProcessPartPaidInvoices_({
      keyInfoTab,
      invFromAppTab: makeMasterNativeTab_("InvFromApp", invFromAppGrid),
      invAppListTab: makeMasterNativeTab_("InvAppList", invAppListGrid),
      confirmedTab: clientTabs.Confirmed,
      nowDate,
    });
    if (partPaidRes.hasError || partPaidRes.error) {
      logs.push(`Error: Part-Paid Invoices - ${partPaidRes.error}`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Part-Paid Invoices - ${partPaidRes.error}`;
    } else {
      updateCount += partPaidRes.count;
      if (partPaidRes.count > 0) {
        msg += ` | Part-paid: ${partPaidRes.count}`;
        logs.push(`Updated ${partPaidRes.count} Part-Paid Invoices:\n` + partPaidRes.logs.join("\n"));
      }
    }

    // Step 7b: Post-Match Invoice Gap Re-Audit
    let postGapConfirmedOverflow = 0;
    const shouldReAuditInvGaps =
      (invStats.updated || 0) > 0 || (prePartPaidRes?.count || 0) > 0 || (partPaidRes?.count || 0) > 0;
    if (shouldReAuditInvGaps) {
      await progress("Re-auditing invoice gaps to balance placeholders...");
      if (clientTabs.Confirmed?.dirty) {
        await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
      }
      const postGapFormulaCheck = detectCollapsedInvoiceInputs_({
        confirmedTab: clientTabs.Confirmed,
        pipelineTab: clientTabs.Pipeline,
        confCalcsTab: clientTabs.ConfCalcs,
        pipeCalcsTab: clientTabs.PipeCalcs,
        clientName: ctx?.clientName || "",
      });
      if (postGapFormulaCheck.collapsed) {
        const collapseMsg = postGapFormulaCheck.reason;
        logs.push(collapseMsg);
        hasInvErrors = true;
        if (!firstError) firstError = collapseMsg;
      } else {
        const postGapRes = evaluateAuditInvoiceGaps_({
          keyInfoTab,
          alertTab,
          confirmedTab: clientTabs.Confirmed,
          pipelineTab: clientTabs.Pipeline,
          confCalcsTab: clientTabs.ConfCalcs,
          pipeCalcsTab: clientTabs.PipeCalcs,
          nowDate,
          pushDays: staleInvoicePushDays,
        });
        if (postGapRes.hasError || postGapRes.error) {
          logs.push(`Error: Post-Match Invoice Gaps - ${postGapRes.error}`);
          hasInvErrors = true;
          if (!firstError) firstError = `Error: Post-Match Invoice Gaps - ${postGapRes.error}`;
        } else {
          postGapConfirmedOverflow = postGapRes.confirmedOverflowRowsCreated || 0;
          if (postGapRes.count > 0) {
            updateCount += postGapRes.count;
            msg += ` | Re-gap: ${postGapRes.count}`;
            logs.push(`Post-Match Re-Audited ${postGapRes.count} Invoice Gaps:\n` + postGapRes.logs.join("\n"));
          }
        }
      }
    }

    // Step 7c: Same-Run Overflow Re-Match (if Step 7b created Confirmed overflow child rows)
    if (!hasInvErrors && postGapConfirmedOverflow > 0) {
      await progress("Re-matching remaining invoices into new overflow slots...");
      try {
        const overflowRes = await runOverflowInvoiceRematchLoop_({
          ctx,
          masterBundle,
          clientTabs,
          alertTab,
          keyInfoTab,
          invFromAppGrid,
          invAppListGrid,
          nowDate,
          staleInvoicePushDays,
          invoiceMethod,
          autoMatchDrafts,
          invoiceMetaLookup,
          initialOverflowRows: postGapConfirmedOverflow,
          maxPasses: 3,
        });
        if (overflowRes.logs.length > 0) logs.push(...overflowRes.logs);
        updateCount += overflowRes.extraUpdateCount || 0;
        if (overflowRes.hasError) {
          hasInvErrors = true;
          if (!firstError) firstError = overflowRes.error;
        }
        if (overflowRes.matchedCount > 0) {
          invStats.updated += overflowRes.matchedCount;
          const seenInv = new Set(invStats.processedInvoices || []);
          for (const invNo of overflowRes.processedInvoices || []) {
            if (invNo && !seenInv.has(invNo)) {
              seenInv.add(invNo);
              invStats.processedInvoices.push(invNo);
            }
          }
          msg += ` | Overflow-matched: ${overflowRes.matchedCount}`;
          if (clientTabs.Confirmed?.dirty) {
            await refreshRelationalAutomatorCalcsInMemory(ctx, clientTabs, { includeConf: true, includePipe: false });
          }
          const refreshedB33 = evaluateInvCompB33Summary_({
            masterBundle,
            confCalcsValues: clientTabs.ConfCalcs?.valuesGrid || [],
            alertTab,
            headerIndices: step4HeaderIndices,
          });
          invStats.dashDisc = refreshedB33.dashDisc;
          invStats.appDisc = refreshedB33.appDisc;
          postMatchGrids = refreshedB33.evalB33;
          alertTab.setCell(2, 32, invStats.dashDisc, { recordRemote: false }); // AF2
          alertTab.setCell(2, 33, invStats.appDisc, { recordRemote: false });  // AG2
        }
      } catch (overflowErr) {
        const errMsg = `Error: Overflow Invoice Re-Match - ${overflowErr.message}`;
        logs.push(errMsg);
        hasInvErrors = true;
        if (!firstError) firstError = errMsg;
      }
    }

    // Final flush of any remaining client edits via Phase 8D direct SQL
    const finalDirtyTabs = [clientTabs.Confirmed, clientTabs.Pipeline].filter((t) => t && t.dirty);
    if (finalDirtyTabs.length > 0 && !dryRun) {
      await commitRelationalAutomatorWorkspace(ctx, clientTabs, finalDirtyTabs, { sheetsApi, dryRun: false });
    }

    // Step 8: Accounting Download Log prepend
    if (pullConnErr) {
      logs.unshift(`Error: Accounting Download - ${pullConnErr}`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Accounting Download - ${pullConnErr}`;
    } else if (invPullResult) {
      const pullSection = [];
      const newInvs = invPullResult.newInvoices || [];
      const updatedInvs = invPullResult.updatedInvoices || [];
      if (newInvs.length > 0) {
        let text = `• New Invoices (${newInvs.length}):\n` + newInvs.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (newInvs.length > 20) text += `\n  ...and ${newInvs.length - 20} more`;
        pullSection.push(text);
      }
      if (updatedInvs.length > 0) {
        let text =
          `• Updated Invoices (${updatedInvs.length}):\n` + updatedInvs.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (updatedInvs.length > 20) text += `\n  ...and ${updatedInvs.length - 20} more`;
        pullSection.push(text);
      }
      logs.unshift(
        pullSection.length > 0
          ? `[Accounting Download]\n` + pullSection.join("\n\n")
          : `[Accounting Download]\n• No new or updated invoices.`
      );
    } else if (!skipPull) {
      logs.unshift(`Error: Accounting Download - Invoice pull returned no data (verify KeyInfo Q4 configuration).`);
      hasInvErrors = true;
      if (!firstError) firstError = `Error: Accounting Download - Invoice pull returned no data`;
    }

    const hasRealAdjustments =
      updateCount > 0 ||
      Boolean(invPullResult && ((invPullResult.newInvoices?.length || 0) > 0 || (invPullResult.updatedInvoices?.length || 0) > 0));
    if (hasInvErrors) {
      isSuccess = false;
      msg = firstError || "Error during run";
      summaryText = hasRealAdjustments ? "Adjustments made with errors." : firstError || "Error during run";
    } else if (!hasRealAdjustments) {
      summaryText = "No changes required.";
      logs.push("No invoices matched, no gaps found, no dates updated.");
      if (msg === "") msg = "Run OK";
    } else {
      summaryText = "Adjustments made to Invoices.";
      if (msg === "") msg = "Run OK";
    }
  } catch (e) {
    isSuccess = false;
    msg = "Error: Invoice Sequence - " + e.message;
    summaryText = "Error: Invoice Sequence";
    logs.push("Error: Invoice Sequence - " + e.message);
    hasInvErrors = true;
  }

  // Rolling log AC2 / BM2 + timestamp AB2 + unlock B4 = "NO"
  const rawHistory = getTabCellValue_(alertTab, "BM2");
  const rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
  alertTab.setCell(2, 65, rolling.historyJson, { recordRemote: false }); // BM2
  alertTab.setCell(2, 29, rolling.summary, { recordRemote: false });     // AC2
  alertTab.setCell(2, 28, nowDate, { recordRemote: false });             // AB2
  alertTab.setCell(4, 2, "NO", { recordRemote: false });                 // B4

  if (!dryRun) {
    await insertAutomationLogEntries(
      ctx,
      [
        {
          timestamp: nowDate.toISOString(),
          category: "INVOICES",
          summary: summaryText,
          details: logs.join("\n\n"),
        },
      ],
      { source: "automator" }
    ).catch(() => { });

    const partialMaster = { DataChgAlert: alertTab.valuesGrid };
    if (postMatchGrids?.InvAppList) partialMaster.InvAppList = postMatchGrids.InvAppList;
    if (postMatchGrids?.InvDashList) partialMaster.InvDashList = postMatchGrids.InvDashList;
    if (postMatchGrids?.InvComp) partialMaster.InvComp = postMatchGrids.InvComp;
    await syncMasterContextGridsToConfig(ctx, partialMaster).catch(() => { });

    invalidateMasterEngineCache(ctx.clientName, "master", null, { invalidateSheetContext: false });
    invalidateClientNativeMasterCompCache(ctx.clientName);
    const compRes = await computeAndPersistNativeMasterComparisons(ctx, { domains: ["inv"], source: "db" }).catch(() => null);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => { });
    if (Array.isArray(invStats.processedInvoices) && invStats.processedInvoices.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(null, {
        clientName: ctx.clientName,
        invoiceNos: invStats.processedInvoices,
        resolvedStatus: "auto_resolved",
      }).catch(() => { });
    }
    try {
      let activeInvoiceDiscrNos = null;
      if (String(ctx.comparisonExecMode || "").toLowerCase() === "relational") {
        const relDisc = await loadRelationalDiscrepancies(ctx, {
          domain: "inv",
          side: "app_vs_pulse",
          onlyFlagged: true,
        }).catch(() => null);
        if (Array.isArray(relDisc?.rows)) {
          activeInvoiceDiscrNos = new Set();
          for (const dRow of relDisc.rows) {
            const flags = dRow.discrepancy_flags || {};
            if (!Object.values(flags).some(Boolean)) continue;
            const invNo = String(dRow.app_snapshot?.invoiceNo || "").trim().replace(/^#/, "").toLowerCase();
            if (invNo) activeInvoiceDiscrNos.add(invNo);
          }
        }
      } else if (Array.isArray(compRes?.grids?.InvComp)) {
        activeInvoiceDiscrNos = new Set();
        const invCompGrid = compRes.grids.InvComp;
        for (let r = 5; r < invCompGrid.length; r++) {
          const row = invCompGrid[r] || [];
          const hasFlag = [18, 19, 20, 21, 22, 23, 24].some((c) => row[c] === 1 || String(row[c] || "").trim() === "1");
          if (!hasFlag) continue;
          const invNo = String(row[5] || "").trim().replace(/^#/, "").toLowerCase();
          if (invNo) activeInvoiceDiscrNos.add(invNo);
        }
      }
      if (activeInvoiceDiscrNos instanceof Set) {
        await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, {
          clientName: ctx.clientName,
          activeInvoiceDiscrNos,
        }).catch(() => { });
      }
    } catch (_) { }
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });
  }

  invPreflightCapture = {
    hadError: hasInvErrors,
    dcaGrid: alertTab.valuesGrid,
    keyInfoGrid: keyInfoTab.valuesGrid,
  };

  return {
    success: isSuccess,
    clientName: ctx.clientName,
    userEmail,
    updateCount,
    invoicesPulled: Math.max(0, (invFromAppGrid?.length || 1) - 1),
    summary: summaryText,
    logs,
    ...invPreflightCapture,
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
    s = s.replace(/PLACE-INV-([A-Za-z]{3}-\d{2})-\d{3,4}/g, "PLACE-INV-$1-XXXX");
  }
  if (maskNoteTimestamp) {
    s = s.replace(/(\d{2}-[A-Za-z]{3}) \d{2}:\d{2}:/g, "$1 HH:MM:");
  }
  return s;
}

function diffParityGrids_(suite, gridA = [], gridB = [], opts = {}) {
  const maxRows = Math.min(Math.max(gridA.length, gridB.length), opts.maxRows || 600);
  let mismatchCount = 0;
  const diffs = [];
  for (let r = 0; r < maxRows; r++) {
    const rowA = Array.isArray(gridA[r]) ? gridA[r] : [];
    const rowB = Array.isArray(gridB[r]) ? gridB[r] : [];
    const maxCols = Math.min(Math.max(rowA.length, rowB.length), opts.maxCols || 100);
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

function tickSamplePushCheckboxesInInvComp_(invCompGrid, maxTicks = 3) {
  const cloned = cloneGridLocal_(invCompGrid);
  if (cloned.length <= 5) return cloned;
  const headers = cloned[4] || [];
  const curIdx = headers.map((h) => String(h ?? "").trim().replace(/\s+/g, " ")).indexOf("Currency");
  if (curIdx === -1) return cloned;
  let pushIdx = -1;
  const flagIdxs = [];
  for (let c = curIdx + 1; c < headers.length; c++) {
    const h = String(headers[c] ?? "").trim().replace(/\s+/g, " ");
    if (h === "Push?" || h === "Push inv?") pushIdx = c;
    if (
      [
        "Missing invoice?",
        "Client mismatch",
        "Inv amt mismatch?",
        "Sent date mismatch?",
        "Duplicate inv no ?",
        "Fully paid on mismatch?",
        "Status mismatch?",
      ].includes(h)
    ) {
      flagIdxs.push(c);
    }
  }
  if (pushIdx === -1) return cloned;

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

export async function verifyPhase7eInvoicesParity({ clientName = null, onlyActive = false } = {}) {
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

      const [masterBundle, invCompGrid, clientRecs] = await Promise.all([
        preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["invoices"] }),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "InvComp"),
        loadNativeClientTabRecordsBatch(ctx, ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs"], {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        }),
      ]);

      const keyInfoBase = cloneGridLocal_(masterBundle?.config?.master_key_info_grid || []);
      while (keyInfoBase.length <= 27) keyInfoBase.push([]);
      while (keyInfoBase[27].length <= 23) keyInfoBase[27].push("");
      keyInfoBase[27][23] = "mock_c_7e2"; // X28

      const alertBase = cloneGridLocal_(masterBundle?.config?.data_chg_alert_grid || []);
      const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle, new Set(["InvFromApp"]));
      const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);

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

      // Suite 1: processRetainerAudit (determinism)
      {
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateProcessRetainerAudit_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          confirmedTab: natConfA,
          nowDate,
        });
        const natResB = evaluateProcessRetainerAudit_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "retainerAudit:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("retainerAudit:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 100, maskPlaceholderRand: true }));
        recordDiffs(diffParityGrids_("retainerAudit:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 100, maskPlaceholderRand: true }));
        recordDiffs(diffRowGroups_("retainerAudit:rowGroups", natConfA.rowGroups, natConfB.rowGroups));
      }

      // Suite 2: auditInvoiceGaps (determinism)
      {
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natPipeA = makeClientNativeTab("Pipeline", pipeRec);
        const natResA = evaluateAuditInvoiceGaps_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          confirmedTab: natConfA,
          pipelineTab: natPipeA,
          confCalcsTab: makeClientNativeTab("ConfCalcs", confCalcsRec),
          pipeCalcsTab: makeClientNativeTab("PipeCalcs", pipeCalcsRec),
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natPipeB = makeClientNativeTab("Pipeline", pipeRec);
        const natResB = evaluateAuditInvoiceGaps_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          confirmedTab: natConfB,
          pipelineTab: natPipeB,
          confCalcsTab: makeClientNativeTab("ConfCalcs", confCalcsRec),
          pipeCalcsTab: makeClientNativeTab("PipeCalcs", pipeCalcsRec),
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "auditInvoiceGaps:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        for (const [tabName, tabA, tabB] of [["Confirmed", natConfA, natConfB], ["Pipeline", natPipeA, natPipeB]]) {
          recordDiffs(diffParityGrids_(`auditInvoiceGaps:${tabName}:values`, tabA.valuesGrid, tabB.valuesGrid, { maxRows: 700, maxCols: 100, maskPlaceholderRand: true }));
          recordDiffs(diffParityGrids_(`auditInvoiceGaps:${tabName}:formulas`, tabA.formulasGrid, tabB.formulasGrid, { maxRows: 700, maxCols: 100, maskPlaceholderRand: true }));
          recordDiffs(diffNotesMaps_(`auditInvoiceGaps:${tabName}:notes`, tabA.notesGrid, tabB.notesGrid));
          recordDiffs(diffRowGroups_(`auditInvoiceGaps:${tabName}:rowGroups`, tabA.rowGroups, tabB.rowGroups));
        }
      }

      // Suite 3: PushInvDetailsToConfirmed (determinism)
      {
        const invCompTicked = tickSamplePushCheckboxesInInvComp_(invCompGrid, 3);
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluatePushInvDetailsToConfirmed_({
          invCompTab: makeMasterNativeTab_("InvComp", invCompTicked),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluatePushInvDetailsToConfirmed_({
          invCompTab: makeMasterNativeTab_("InvComp", invCompTicked),
          alertTab: makeMasterNativeTab_("DataChgAlert", alertBase),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "pushInvDetails:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("pushInvDetails:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffParityGrids_("pushInvDetails:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffNotesMaps_("pushInvDetails:notes", natConfA.notesGrid, natConfB.notesGrid));
      }

      // Suite 4: processPartPaidInvoices (determinism)
      {
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateProcessPartPaidInvoices_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          invFromAppTab: makeMasterNativeTab_("InvFromApp", rawTabs.InvFromApp || []),
          invAppListTab: makeMasterNativeTab_("InvAppList", seedTabs.InvAppList || []),
          confirmedTab: natConfA,
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluateProcessPartPaidInvoices_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          invFromAppTab: makeMasterNativeTab_("InvFromApp", rawTabs.InvFromApp || []),
          invAppListTab: makeMasterNativeTab_("InvAppList", seedTabs.InvAppList || []),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "partPaidInvoices:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("partPaidInvoices:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffParityGrids_("partPaidInvoices:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffNotesMaps_("partPaidInvoices:notes", natConfA.notesGrid, natConfB.notesGrid));
      }

      // Suite 5: updateStaleUnsentInvoices (determinism + 2nd-pass idempotency)
      {
        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateUpdateStaleUnsentInvoices_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluateUpdateStaleUnsentInvoices_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "staleUnsent:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("staleUnsent:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffParityGrids_("staleUnsent:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffNotesMaps_("staleUnsent:notes", natConfA.notesGrid, natConfB.notesGrid));

        const pass2 = evaluateUpdateStaleUnsentInvoices_({
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        if (Number(pass2?.count || 0) !== 0) {
          totalMismatchCount++;
          allDiffs.push({ suite: "staleUnsent:idempotent", cellKey: "pass2Count", expected: 0, actual: pass2?.count });
        }
      }

      // Suite 6: updateOverdueInvoicesInConfirmed (force B47="Yes", determinism + 2nd-pass idempotency)
      {
        const alertOverdue = cloneGridLocal_(alertBase);
        while (alertOverdue.length <= 46) alertOverdue.push([]);
        while (alertOverdue[46].length <= 1) alertOverdue[46].push("");
        alertOverdue[46][1] = "Yes";

        const natConfA = makeClientNativeTab("Confirmed", confRec);
        const natResA = evaluateUpdateOverdueInvoicesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertOverdue),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        const natConfB = makeClientNativeTab("Confirmed", confRec);
        const natResB = evaluateUpdateOverdueInvoicesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertOverdue),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfB,
          nowDate,
        });

        if (Number(natResA?.count || 0) !== Number(natResB?.count || 0)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "overdueInvoices:count", cellKey: "count", expected: natResA?.count, actual: natResB?.count });
        }
        recordDiffs(diffParityGrids_("overdueInvoices:values", natConfA.valuesGrid, natConfB.valuesGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffParityGrids_("overdueInvoices:formulas", natConfA.formulasGrid, natConfB.formulasGrid, { maxRows: 700, maxCols: 100 }));
        recordDiffs(diffNotesMaps_("overdueInvoices:notes", natConfA.notesGrid, natConfB.notesGrid));

        const pass2 = evaluateUpdateOverdueInvoicesInConfirmed_({
          alertTab: makeMasterNativeTab_("DataChgAlert", alertOverdue),
          keyInfoTab: makeMasterNativeTab_("KeyInfo", keyInfoBase),
          confirmedTab: natConfA,
          nowDate,
        });
        if (Number(pass2?.count || 0) !== 0) {
          totalMismatchCount++;
          allDiffs.push({ suite: "overdueInvoices:idempotent", cellKey: "pass2Count", expected: 0, actual: pass2?.count });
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
