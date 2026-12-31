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

function prepareCrmFingerprintArrays_(alert, canonicalFlagType) {
  const isCrm =
    alert?.type === "crm" ||
    canonicalFlagType === "crmPipeDashDiscr" ||
    canonicalFlagType === "crmConfDashDiscr" ||
    canonicalFlagType === "crmPipeAppDiscr" ||
    canonicalFlagType === "crmConfAppDiscr";
  if (!isCrm || !alert?.data) return null;

  const flags = Array.isArray(alert.data.flags) ? alert.data.flags : null;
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
      crmData: alert.data.crmData || null,
      sheetData: alert.data.sheetData || null,
      flags,
      unmappedEntries: unmappedEntries.length > 0 ? unmappedEntries : null,
    };
  }

  // Backward compatibility: preserve pre-extra-field SHA-256 hashes for all
  // not_found and traditional 7-field CRM alerts so existing alert_memory ignores stay matched.
  const isDash = canonicalFlagType === "crmPipeDashDiscr" || canonicalFlagType === "crmConfDashDiscr";
  const isConfApp = canonicalFlagType === "crmConfAppDiscr";
  const crmData = Array.isArray(alert.data.crmData)
    ? alert.data.crmData.slice(0, isDash ? 13 : 10)
    : null;
  let sheetData = Array.isArray(alert.data.sheetData)
    ? alert.data.sheetData.slice(0, isDash ? 9 : 13)
    : null;
  if (isConfApp && sheetData) {
    sheetData = sheetData.map((val, idx) => (idx >= 7 && idx <= 11 ? "" : val));
  }
  return {
    crmData,
    sheetData,
    flags: flags ? flags.slice(0, 8) : null,
    unmappedEntries: null,
  };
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
