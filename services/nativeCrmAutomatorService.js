/**
 * ============================================================================
 * PULSE PHASE 7E-4: NATIVE CRM WORKFLOW & AUTOMATION ENGINE
 * ============================================================================
 * Stage 4C-1: Runtime orchestration (`runNativeCrmSequenceDirect`) dispatches
 * unconditionally to `./automators/pureCrmAutomatorService.js` (zero legacy
 * grid/VM branches). Retains shared stateless CRM workflow & matching helpers.
 * ============================================================================
 */

import {
  isPlaceholderInvoice_,
  safeParseDays_,
} from "./nativeInvoiceAutomatorService.js";
import {
  normalizeDateToYmd_,
  formatLogDate_,
  formatLogAmount_,
} from "./nativeConnectorUtils.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeCrmAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS (`4_CRM_Tasks.gs` & `5_Agent_Receiver.gs`)
// ============================================================================

const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();
const DEFAULT_TZ = "Europe/London";

export function formatLogField_(val) {
  if (val === undefined || val === null) return "";
  return String(val).replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

export function isJobCostingSheet_(headers, keyInfoTab = null) {
  if (Array.isArray(headers)) {
    const h10 = String(headers[10] || "").trim().toLowerCase();
    const h12 = String(headers[12] || "").trim().toLowerCase();
    const h16 = String(headers[16] || "").trim().toLowerCase();
    if (h10 === "contractor costs" || h12.startsWith("equiv no of days") || h16 === "external costs") {
      return true;
    }
    const h5 = String(headers[5] || "").trim().toLowerCase();
    const h8 = String(headers[8] || "").trim().toLowerCase();
    if (h5 === "date job will start" || h8 === "job revenue") return true;
  }
  try {
    if (keyInfoTab && typeof keyInfoTab.getValue === "function") {
      const styleVal = String(keyInfoTab.getValue(11, 4) || "").trim().toLowerCase();
      if (styleVal === "jobcosting") return true;
    }
  } catch { }
  return false;
}

export function getSettingsToHeadersMap_(isJobCosting) {
  const extraFields = {
    "Product line mismatch?": ["prod. line", "product line"],
    "Lead source mismatch?": ["lead src", "lead source"],
    "Project / retainer mismatch?": ["project / retainer", "type"],
    "Date added mismatch?": ["date originally added to pipeline", "date added"],
  };
  return {
    "Client mismatch?": ["client"],
    "Job name mismatch?": ["job name", "job"],
    "Revenue mismatch?": ["revenue", "revenue (proj total / ongoing pm) - excl vat"],
    "Direct costs mismatch?": isJobCosting
      ? ["external costs", "direct costs", "direct costs (proj total / ongoing pm) - excl vat"]
      : ["direct costs", "direct costs (proj total / ongoing pm) - excl vat"],
    "External costs mismatch?": ["external costs", "direct costs", "direct costs (proj total / ongoing pm) - excl vat"],
    "Start date mismatch?": ["start date"],
    "End date mismatch?": ["end date"],
    "% likel. mismatch": ["% likel.", "% likel"],
    ...extraFields,
  };
}

function getPipelineBlankZeroFieldKind_(crmHeader, destHeader, _isJobCosting) {
  if (
    crmHeader === "revenue" ||
    destHeader === "revenue" ||
    destHeader === "revenueprojtotalongoingpmexclvat" ||
    crmHeader === "jobrevenue" ||
    destHeader === "jobrevenue"
  ) {
    return "revenue";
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
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v + 1e-7) * 86400000);
      return d.toISOString().slice(0, 10);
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
  const revIdx = findCol(["Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue", "Job revenue"], 32);
  const startIdx = findCol(["Start date", "Date job will start"], 37);
  const endIdx = findCol(["End date", "Date job will end"], 38);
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
    const convertedDate = new Date(Date.UTC(1899, 11, 30) + Math.floor(val + 1e-7) * 86400000);
    return formatGasDate(convertedDate, "UTC", "dd/MM/yy");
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


// ============================================================================
// 7. PURE-ENTITY CRM ORCHESTRATOR DISPATCHER (STAGE 4C-1)
// ============================================================================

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
