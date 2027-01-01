import { createHash } from "crypto";

export function normaliseForFingerprint(val) {
  if (typeof val !== "string") return String(val ?? "");
  const m = val.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/);
  if (m) {
    const day = m[1].padStart(2, "0");
    const mon = m[2];
    const year = m[3].length === 4 ? m[3].slice(-2) : m[3];
    return `${day}-${mon}-${year}`;
  }
  if (/^\d+(\.\d+)?%$/.test(val)) {
    return String(Number(val.slice(0, -1)) / 100);
  }
  const stripped = val.replace(/^[£$€]/, "").replace(/,/g, "").trim();
  if (stripped !== "" && !isNaN(Number(stripped))) {
    return String(Number(stripped));
  }
  return val;
}

export function normaliseArrayForFingerprint(arr) {
  return (arr || []).map(v => normaliseForFingerprint(String(v ?? "")));
}

function isZeroEquivalentCost_(val) {
  const s = String(val ?? "").replace(/^[£$€]/, "").replace(/,/g, "").trim();
  if (s === "") return true;
  const n = Number(s);
  return Number.isFinite(n) && Math.abs(n) < 1e-6;
}

export function prepareCrmFingerprintArrays(
  alert,
  canonicalFlagType,
  { preserveZeroDirectCosts = false } = {}
) {
  const isCrm =
    alert?.type === "crm" ||
    canonicalFlagType === "crmPipeDashDiscr" ||
    canonicalFlagType === "crmConfDashDiscr" ||
    canonicalFlagType === "crmPipeAppDiscr" ||
    canonicalFlagType === "crmConfAppDiscr";
  if (!isCrm || !alert?.data) return null;

  const flags = Array.isArray(alert.data.flags) ? alert.data.flags : null;
  const dcUnflagged = String(flags?.[4] ?? "") !== "1";
  const normalizeDcSlot_ = (arr) => {
    if (!Array.isArray(arr) || preserveZeroDirectCosts || !dcUnflagged) return arr;
    if (arr.length <= 4 || !isZeroEquivalentCost_(arr[4])) return arr;
    const copy = [...arr];
    copy[4] = "";
    return copy;
  };
  const hasExtraFlag = Boolean(flags && flags.slice(8, 12).some((v) => String(v ?? "") === "1"));
  if (hasExtraFlag) {
    const unmappedObj = alert.data.unmappedCrmFields;
    const unmappedEntries =
      unmappedObj && typeof unmappedObj === "object"
        ? Object.entries(unmappedObj)
            .filter(([, v]) => String(v ?? "").trim() !== "")
            .sort(([a], [b]) => a.localeCompare(b))
        : [];
    return {
      crmData: normalizeDcSlot_(alert.data.crmData || null),
      sheetData: normalizeDcSlot_(alert.data.sheetData || null),
      flags,
      unmappedEntries: unmappedEntries.length > 0 ? unmappedEntries : null,
    };
  }

  // Backward compatibility: preserve pre-extra-field SHA-256 hashes for all
  // not_found and traditional 7-field CRM alerts so existing alert_memory ignores stay matched.
  const isDash = canonicalFlagType === "crmPipeDashDiscr" || canonicalFlagType === "crmConfDashDiscr";
  const isConfApp = canonicalFlagType === "crmConfAppDiscr";
  const crmData = Array.isArray(alert.data.crmData)
    ? normalizeDcSlot_(alert.data.crmData.slice(0, isDash ? 13 : 10))
    : null;
  let sheetData = Array.isArray(alert.data.sheetData)
    ? alert.data.sheetData.slice(0, isDash ? 9 : 13)
    : null;
  if (isConfApp && sheetData) {
    sheetData = sheetData.map((val, idx) => (idx >= 7 && idx <= 11 ? "" : val));
  }
  sheetData = normalizeDcSlot_(sheetData);
  return {
    crmData,
    sheetData,
    flags: flags ? flags.slice(0, 8) : null,
    unmappedEntries: null,
  };
}

export function findCrmCompatibleIgnoredMemoryMatches({
  alertWithContext,
  itemAlertType,
  clientName,
  memoryRows,
  claimedKeys,
  currentItemFingerprints,
  getClaimKey,
  getSnap,
  findStaleIgnored,
}) {
  if (!String(itemAlertType || "").startsWith("crm")) return [];
  const out = [];
  const seen = new Set();
  const pushRow = (r) => {
    const ck = typeof getClaimKey === "function" ? getClaimKey(r) : r?.fingerprintHash;
    if (!r || (ck && (claimedKeys?.has?.(ck) || seen.has(ck)))) return;
    if (ck) seen.add(ck);
    out.push(r);
  };
  const compatSet = new Set(buildCrmLegacyCompatFingerprints(alertWithContext));
  if (compatSet.size > 0 && Array.isArray(memoryRows)) {
    for (const r of memoryRows) {
      if (r?.clientName !== clientName) continue;
      if (r.fingerprintHash && currentItemFingerprints?.has?.(r.fingerprintHash)) continue;
      if (r.fingerprintHash && compatSet.has(r.fingerprintHash)) pushRow(r);
    }
  }
  const staleIgnored = typeof findStaleIgnored === "function" ? findStaleIgnored() : [];
  for (const supRow of staleIgnored || []) {
    const snap = typeof getSnap === "function" ? getSnap(supRow) : null;
    if (snap?.data && !hasSemanticCrmDiscrepancyChange(snap, alertWithContext, itemAlertType)) {
      pushRow(supRow);
    }
  }
  return out;
}

function prepareCrmFingerprintArrays_(alert, canonicalFlagType) {
  return prepareCrmFingerprintArrays(alert, canonicalFlagType);
}

function hashAlertWithCrmOpts_(alert, includeClientName, opts) {
  const rawFlagType = alert.flagType || alert.alertType || "";
  const canonicalFlagType =
    alert.type === "expense" &&
    (rawFlagType === "contractorsDashboardDiscr" ||
      rawFlagType === "passThroughDashboardDiscr" ||
      rawFlagType === "expenseDashboardDiscr")
      ? "expenseDashboardDiscr"
      : rawFlagType;
  const parts = [];
  if (includeClientName) parts.push(alert.clientName || "");
  parts.push(alert.type || "");
  parts.push(canonicalFlagType);
  if (alert.data) {
    const crmFp = prepareCrmFingerprintArrays(alert, canonicalFlagType, opts);
    if (alert.data.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.accounting)));
    if (alert.data.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.confirmed)));
    if (crmFp) {
      if (crmFp.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.crmData)));
      if (crmFp.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.sheetData)));
      if (crmFp.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.flags)));
      if (crmFp.unmappedEntries) parts.push(JSON.stringify(crmFp.unmappedEntries));
    } else {
      if (alert.data.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.crmData)));
      if (alert.data.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.sheetData)));
      if (alert.data.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.flags)));
    }
  }
  return createHash("sha256").update(parts.join("|")).digest("hex").substring(0, 16);
}

export function buildCrmLegacyCompatFingerprints(alert) {
  if (!alert || !alert.data) return [];
  const rawFlagType = alert.flagType || alert.alertType || "";
  if (
    alert.type !== "crm" &&
    !["crmPipeDashDiscr", "crmConfDashDiscr", "crmPipeAppDiscr", "crmConfAppDiscr"].includes(rawFlagType)
  ) {
    return [];
  }
  const out = new Set();
  const h1 = hashAlertWithCrmOpts_(alert, true, { preserveZeroDirectCosts: true });
  const h2 = hashAlertWithCrmOpts_(alert, false, { preserveZeroDirectCosts: true });
  if (h1) out.add(h1);
  if (h2) out.add(h2);
  return Array.from(out);
}

export function hasSemanticCrmDiscrepancyChange(oldPayload, newAlert, alertType) {
  if (!oldPayload?.data || !newAlert?.data) return true;
  if (String(oldPayload.subType || "") !== String(newAlert.subType || "")) return true;

  const oldFlags = Array.isArray(oldPayload.data.flags) ? oldPayload.data.flags : [];
  const newFlags = Array.isArray(newAlert.data.flags) ? newAlert.data.flags : [];
  for (let i = 0; i < 12; i++) {
    if ((String(oldFlags[i] ?? "") === "1") !== (String(newFlags[i] ?? "") === "1")) {
      return true;
    }
  }

  const oldSnap = extractCrmComparisonSnapshot({ ...oldPayload, flagType: alertType, alertType });
  const newSnap = extractCrmComparisonSnapshot({ ...newAlert, flagType: alertType, alertType });
  if (!oldSnap || !newSnap) return true;

  if (String(oldSnap.clientName || "").trim() !== String(newSnap.clientName || "").trim()) return true;
  if (String(oldSnap.jobName || "").trim() !== String(newSnap.jobName || "").trim()) return true;
  for (let i = 0; i < 3; i++) {
    if (String(oldPayload.data.crmData?.[i] ?? "").trim() !== String(newAlert.data.crmData?.[i] ?? "").trim()) return true;
    if (String(oldPayload.data.sheetData?.[i] ?? "").trim() !== String(newAlert.data.sheetData?.[i] ?? "").trim()) return true;
  }

  const isConfApp = alertType === "crmConfAppDiscr";
  const hasExtraFlag = newFlags.slice(8, 12).some((v) => String(v ?? "") === "1");
  const normCmp = (val, zeroIsBlank = false) => {
    const s = normaliseForFingerprint(String(val ?? "").trim());
    return zeroIsBlank && (s === "0" || s === "") ? "" : s;
  };
  const fieldFlagIdx = {
    revenue: 3,
    directCosts: 4,
    startDate: 5,
    endDate: 6,
    likelihood: 7,
    projectRetainer: 8,
    leadSource: 9,
    dateAdded: 10,
    productLine: 11,
  };
  const extraOnlyFields = new Set(["projectRetainer", "leadSource", "dateAdded", "productLine"]);
  for (const [k, oldPair] of Object.entries(oldSnap.fields || {})) {
    const newPair = newSnap.fields?.[k] || { crm: "", dashboard: "" };
    const fIdx = fieldFlagIdx[k];
    const flagOn = fIdx !== undefined && String(newFlags[fIdx] ?? "") === "1";
    if (extraOnlyFields.has(k) && !hasExtraFlag) continue;
    const zeroIsBlank = (k === "directCosts" || k === "revenue") && !flagOn;
    if (normCmp(oldPair.crm, zeroIsBlank) !== normCmp(newPair.crm, zeroIsBlank)) return true;
    if (isConfApp && k === "likelihood" && !flagOn && !hasExtraFlag) continue;
    if (normCmp(oldPair.dashboard, zeroIsBlank) !== normCmp(newPair.dashboard, zeroIsBlank)) return true;
  }

  if (hasExtraFlag) {
    const normUnmapped = (obj) =>
      obj && typeof obj === "object"
        ? JSON.stringify(
            Object.entries(obj)
              .filter(([, v]) => String(v ?? "").trim() !== "")
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, normaliseForFingerprint(String(v).trim())])
          )
        : "";
    if (normUnmapped(oldPayload.data.unmappedCrmFields) !== normUnmapped(newAlert.data.unmappedCrmFields)) {
      return true;
    }
  }
  return false;
}

export const TRANSIENT_LEASE_TIMEOUT_RE =
  /exceeded worker execution lease|sequence timeout|timed out or terminated unexpectedly/i;
const CLEAN_COMPLETION_SUMMARY_RE =
  /\b(?:no changes required|updates? applied|sequence complete|sync complete|completed|processed)\b/i;
const LOG_ERROR_INDICATOR_RE =
  /\berror:|oauth\s+token\s+(?:expired|revoked|invalid)|token\s+refresh\s+failed|http\s+(?:401|403|429|5\d\d)\b|unhandled\s+exception|exception:|fatal:|failed\s+to\s+(?:pull|sync|fetch|refresh|authenticate|connect|write|load)/i;

function parseAutoLogMsLocal_(ts) {
  if (ts === null || ts === undefined || ts === "") return null;
  if (ts instanceof Date) return Number.isNaN(ts.getTime()) ? null : ts.getTime();
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 20000 && ts < 80000) {
    return Math.round((ts - 25569) * 86400000);
  }
  const s = String(ts).trim();
  if (!s) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = Number(s);
    if (ser > 20000 && ser < 80000) return Math.round((ser - 25569) * 86400000);
  }
  const monMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m && monMap[m[2].toLowerCase()] !== undefined) {
    const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
    return Date.UTC(yr, monMap[m[2].toLowerCase()], parseInt(m[1], 10), parseInt(m[4] || "0", 10), parseInt(m[5] || "0", 10), parseInt(m[6] || "0", 10));
  }
  const uk = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (uk) {
    const yr = uk[3].length === 2 ? 2000 + parseInt(uk[3], 10) : parseInt(uk[3], 10);
    const mo = parseInt(uk[2], 10);
    const dy = parseInt(uk[1], 10);
    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      return Date.UTC(yr, mo - 1, dy, parseInt(uk[4] || "0", 10), parseInt(uk[5] || "0", 10), parseInt(uk[6] || "0", 10));
    }
  }
  const p = Date.parse(s);
  return Number.isNaN(p) ? null : p;
}

export function buildCleanCompletionByCategoryMap(entries) {
  const map = new Map();
  if (!Array.isArray(entries)) return map;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const cat = String(e?.category || "").trim().toUpperCase();
    const summary = String(e?.summary || "").trim();
    const details = String(e?.details || "").trim();
    if (!cat || !summary) continue;
    if (LOG_ERROR_INDICATOR_RE.test(`${summary}\n${details}`)) continue;
    if (!CLEAN_COMPLETION_SUMMARY_RE.test(summary)) continue;
    const ms = parseAutoLogMsLocal_(e?.timestamp);
    const prev = map.get(cat);
    if (!prev || (ms !== null && (prev.ms !== null ? ms > prev.ms : i < prev.idx)) || (ms === null && prev.ms === null && i < prev.idx)) {
      map.set(cat, { ms, idx: i });
    }
  }
  return map;
}

export function isTransientLeaseTimeoutClearedByCleanRun({
  errorText,
  category,
  entryTimestamp,
  entryIndex,
  cleanByCategory,
  gasLocks,
}) {
  if (!TRANSIENT_LEASE_TIMEOUT_RE.test(String(errorText || ""))) return false;
  const cat = String(category || "").trim().toUpperCase();
  if (!cat || !(cleanByCategory instanceof Map)) return false;
  const lockKey = cat.includes("EXPENSE") ? "expense" : cat.includes("INVOICE") ? "invoice" : cat.includes("CRM") ? "crm" : "";
  if (lockKey && gasLocks?.[lockKey]?.staleTimeout?.errorText) return false;
  const clean = cleanByCategory.get(cat);
  if (!clean) return false;
  const errMs = parseAutoLogMsLocal_(entryTimestamp);
  if (errMs !== null && clean.ms !== null) return clean.ms > errMs;
  if (typeof entryIndex === "number" && typeof clean.idx === "number") return clean.idx < entryIndex;
  return false;
}

export function buildAlertFingerprint(alert) {
  if (alert.alertKey) {
    return createHash("sha256").update(alert.alertKey).digest("hex").substring(0, 16);
  }
  const rawFlagType = alert.flagType || alert.alertType || "";
  const canonicalFlagType = (alert.type === "expense" && (rawFlagType === "contractorsDashboardDiscr" || rawFlagType === "passThroughDashboardDiscr" || rawFlagType === "expenseDashboardDiscr"))
    ? "expenseDashboardDiscr"
    : rawFlagType;
  const parts = [];
  parts.push(alert.clientName || "");
  parts.push(alert.type || "");
  parts.push(canonicalFlagType);

  if (alert.data) {
    const crmFp = prepareCrmFingerprintArrays_(alert, canonicalFlagType);
    if (alert.data.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.accounting)));
    if (alert.data.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.confirmed)));
    if (crmFp) {
      if (crmFp.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.crmData)));
      if (crmFp.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.sheetData)));
      if (crmFp.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.flags)));
      if (crmFp.unmappedEntries) parts.push(JSON.stringify(crmFp.unmappedEntries));
    } else {
      if (alert.data.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.crmData)));
      if (alert.data.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.sheetData)));
      if (alert.data.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.flags)));
    }
  }

  const raw = parts.join("|");
  return createHash("sha256").update(raw).digest("hex").substring(0, 16);
}

export function buildAlertFingerprintLegacy(alert) {
  if (alert.legacyAlertKey) {
    return createHash("sha256").update(alert.legacyAlertKey).digest("hex").substring(0, 16);
  }
  const rawFlagType = alert.flagType || alert.alertType || "";
  const canonicalFlagType = (alert.type === "expense" && (rawFlagType === "contractorsDashboardDiscr" || rawFlagType === "passThroughDashboardDiscr" || rawFlagType === "expenseDashboardDiscr"))
    ? "expenseDashboardDiscr"
    : rawFlagType;
  const parts = [];
  parts.push(alert.type || "");
  parts.push(canonicalFlagType);

  if (alert.data) {
    const crmFp = prepareCrmFingerprintArrays_(alert, canonicalFlagType);
    if (alert.data.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.accounting)));
    if (alert.data.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.confirmed)));
    if (crmFp) {
      if (crmFp.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.crmData)));
      if (crmFp.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.sheetData)));
      if (crmFp.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(crmFp.flags)));
      if (crmFp.unmappedEntries) parts.push(JSON.stringify(crmFp.unmappedEntries));
    } else {
      if (alert.data.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.crmData)));
      if (alert.data.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.sheetData)));
      if (alert.data.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.flags)));
    }
  }

  const raw = parts.join("|");
  return createHash("sha256").update(raw).digest("hex").substring(0, 16);
}

export function extractCrmComparisonSnapshot(alert) {
  if (!alert || !alert.data) return null;
  const { crmData, sheetData } = alert.data;
  if (!crmData || !sheetData) return null;

  const rawFlag = String(alert.flagType || "").trim();
  const rawType = String(alert.alertType || "").trim();
  const isKnownCrmVariant = (v) =>
    v === "crmPipeDashDiscr" ||
    v === "crmConfDashDiscr" ||
    v === "crmPipeAppDiscr" ||
    v === "crmConfAppDiscr";
  if (alert.type !== "crm" && !isKnownCrmVariant(rawFlag) && !isKnownCrmVariant(rawType)) {
    return null;
  }

  const variant = isKnownCrmVariant(rawFlag) ? rawFlag : rawType;
  const isDash = variant === "crmPipeDashDiscr" || variant === "crmConfDashDiscr";
  const isApp = variant === "crmPipeAppDiscr" || variant === "crmConfAppDiscr";
  if (!isDash && !isApp) return null;

  const clean = v => (v === null || v === undefined ? "" : String(v)).trim();

  let primaryClient, primaryJob, fallbackClient, fallbackJob;
  if (isDash) {
    primaryClient = clean(crmData[0]); primaryJob = clean(crmData[1]);
    fallbackClient = clean(sheetData[1]); fallbackJob = clean(sheetData[2]);
  } else {
    primaryClient = clean(sheetData[0]); primaryJob = clean(sheetData[1]);
    fallbackClient = clean(crmData[1]); fallbackJob = clean(crmData[2]);
  }

  const jobName = primaryJob || fallbackJob;
  const clientName = primaryClient || fallbackClient;
  if (!jobName) return null;

  const FIELD_INDEX = [
    { key: "revenue", crmIdx: 3, sheetIdx: 3 },
    { key: "directCosts", crmIdx: 4, sheetIdx: 4 },
    { key: "startDate", crmIdx: 5, sheetIdx: 5 },
    { key: "endDate", crmIdx: 6, sheetIdx: 6 },
    { key: "likelihood", crmIdx: 7, sheetIdx: 7 },
    { key: "projectRetainer", crmIdx: 9, sheetIdx: isDash ? 12 : 13 },
    { key: "leadSource", crmIdx: 10, sheetIdx: isDash ? 9 : 10 },
    { key: "dateAdded", crmIdx: 11, sheetIdx: isDash ? 10 : 9 },
    { key: "productLine", crmIdx: 12, sheetIdx: 11 },
  ];
  const fields = {};
  for (const f of FIELD_INDEX) {
    fields[f.key] = { crm: clean(crmData[f.crmIdx]), dashboard: clean(sheetData[f.sheetIdx]) };
  }

  return { clientName, jobName, fields };
}
