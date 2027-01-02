/**
 * deepDiveHelper.js
 * Universal Math Engine & Deep Dive Aggregation matching client-GAS-scripts/WebApp.html
 */

import { isNoEndDateSentinel, NO_END_DATE_DISPLAY_LABEL } from "../utils/noEndDateHelpers.js";
import { formatClientNameDisplay, normalizeEditableClientName } from "../utils/noClientNameHelpers.js";
import { resolveEffectiveTrancheDateYmd } from "../utils/paymentTranchesEngine.js";
import { resolveOutgoingMonthlyCashAndVatVectors } from "../utils/outgoingsCashScheduleHelpers.js";
import { filterJobExpensesForBucket, resolveJobDualCostTotals, resolveScenarioDualFlags } from "../utils/scenarioDualDirectCostsHelper.js";
import { resolveJobDisplayDates } from "../utils/pipelineDateShiftHelpers.js";

/**
 * deepDiveHelper.js
 * Universal Math Engine & Deep Dive Aggregation matching client-GAS-scripts/WebApp.html
 */

/**
 * Normalizes float/formatting artifacts in auto-generated Making up CoS labels
 * (e.g. "Making up CoS to 55.%" or "Making up CoS to 55.00000000000001%" -> "Making up CoS to 55%")
 * while preserving legitimate decimals such as "42.5%".
 */
export function normalizeMakingUpCosText(str) {
  if (!str) return "";
  return String(str).replace(/(Making up CoS to )(\d+(?:\.\d*)?)%/gi, (_, prefix, numStr) => {
    const num = Number(numStr);
    if (!Number.isFinite(num)) return `${prefix}${numStr}%`;
    return `${prefix}${Math.round(num * 1000) / 1000}%`;
  });
}

const CONTRACTOR_IDENTITY_STOPWORDS = new Set([
  "ltd", "limited", "inc", "llc", "plc", "co", "the", "and",
]);

function isNoDescMarker_(s) {
  return /^no\s+desc(?:ription)?\.?$/i.test(String(s || "").trim());
}

function matchesContractorIdentity_(candidate, canonicalVendor) {
  const c = String(candidate || "").trim();
  const v = String(canonicalVendor || "").trim();
  if (!c || !v || c.length > 55) return false;
  if (/\s[–—]\s|@|£|\binvoice\b|\bretainer\b|\bhours?\b|\bhrs\b|\bdays?\b|\bworks?\b|\bref:|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+20\d{2}|\b20\d{2}\b/i.test(c)) {
    return false;
  }

  const extractWords = (str) =>
    String(str)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !CONTRACTOR_IDENTITY_STOPWORDS.has(w));

  const cWords = extractWords(c);
  const vSet = new Set(extractWords(v));
  if (cWords.some((w) => vSet.has(w))) return true;

  const cAlpha = c.toLowerCase().replace(/[^a-z0-9]/g, "");
  const vAlpha = v.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cAlpha.length >= 4 && vAlpha.length >= 4) {
    if (cAlpha.startsWith(vAlpha) || vAlpha.startsWith(cAlpha)) return true;
  }
  return false;
}

/**
 * Normalizes a Notes-metadata contractor payment transaction to its canonical
 * Pulse contractor name and opaque row key, removing "Placeholder Entry - ..."
 * wrappers before parenthetical parsing and replacing raw placeholders with "Forecast".
 */
export function normalizeContractorCashTransaction(tx = {}) {
  const rawContractorName = normalizeMakingUpCosText(String(tx.contractorName || "").trim());
  const rawVendorInput = normalizeMakingUpCosText(String(tx.vendor || "").trim());
  const rawDescSource = tx.rawDesc !== undefined && tx.rawDesc !== null && tx.rawDesc !== ""
    ? tx.rawDesc
    : (tx.itemDesc || "");
  const rawDescClean = normalizeMakingUpCosText(String(rawDescSource || "").trim());
  const appId = String(tx.appId || "").trim();
  const rowNum = Number(tx.rowNumber) || null;

  const isMakingUpCosRow =
    rowNum === 111 ||
    /^making\s+up\s+cos\b/i.test(rawContractorName) ||
    /^making\s+up\s+cos\b/i.test(rawVendorInput) ||
    /^(?:placeholder\s+entry\s*-\s*)?making\s+up\s+cos\b/i.test(rawDescClean);

  const isPlaceholder =
    !isMakingUpCosRow && (
      /^placeholder\s+entry(?:\s*-\s*[\s\S]*)?$/i.test(rawDescClean) ||
      (/^placeholder\s+entry(?:\s*-\s*[\s\S]*)?$/i.test(rawVendorInput) && (!rawDescClean || /^placeholder\s+entry/i.test(rawDescClean))) ||
      (appId.startsWith("PLACE-EXP-") && (!rawDescClean || /^placeholder\s+entry/i.test(rawDescClean) || /^forecast$/i.test(String(tx.itemDesc || "").trim())))
    );

  const isGap =
    /^(?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP)/i.test(appId) ||
    /^manual\/unaccounted balance$/i.test(rawDescClean);

  const stripPlaceholderPrefix = (s) =>
    String(s || "").replace(/^placeholder\s+entry\s*(?:-\s*)?/i, "").trim();

  let vendor = "";
  if (isMakingUpCosRow) {
    const descPctMatch =
      rawDescClean.match(/(Making up CoS to \d+(?:\.\d+)?%)/i) ||
      rawVendorInput.match(/(Making up CoS to \d+(?:\.\d+)?%)/i);
    if (/making\s+up\s+cos\s+to\s+\d/i.test(rawContractorName)) {
      vendor = rawContractorName;
    } else if (descPctMatch) {
      vendor = normalizeMakingUpCosText(descPctMatch[1]);
    } else {
      vendor = rawContractorName || "Making up CoS amount";
    }
  } else {
    const cleanRowName = stripPlaceholderPrefix(rawContractorName);
    const cleanVendorIn = stripPlaceholderPrefix(rawVendorInput);
    const cleanDescVendor = isPlaceholder ? stripPlaceholderPrefix(rawDescClean) : "";
    if (cleanRowName && cleanRowName.toLowerCase() !== "contractor") {
      vendor = cleanRowName;
    } else if (cleanVendorIn && !isNoDescMarker_(cleanVendorIn)) {
      vendor = cleanVendorIn;
    } else if (cleanDescVendor && !isNoDescMarker_(cleanDescVendor)) {
      vendor = cleanDescVendor;
    } else {
      vendor = "Contractor";
    }
  }

  const contractorKey = isMakingUpCosRow
    ? "making_up_cos"
    : (rowNum && rowNum >= 13 && rowNum <= 110
      ? `con_${rowNum}`
      : `con_${vendor.toLowerCase()}`);

  let itemDesc = "";
  if (isMakingUpCosRow) {
    itemDesc = /^placeholder\s+entry/i.test(rawDescClean) ? "Forecast" : rawDescClean;
  } else if (isPlaceholder) {
    itemDesc = "Forecast";
  } else if (isGap) {
    itemDesc = "Unallocated forecast balance";
  } else {
    const cleaned = rawDescClean.replace(/\s+ref:\s*$/i, "").trim();
    const parenMatch = cleaned.match(/^(.*?)\s*\(([\s\S]+)\)$/);
    if (parenMatch) {
      const prefix = parenMatch[1].trim();
      const inner = parenMatch[2].trim();
      if (isNoDescMarker_(prefix) && matchesContractorIdentity_(inner, vendor)) {
        itemDesc = "";
      } else if (isNoDescMarker_(inner) && matchesContractorIdentity_(prefix, vendor)) {
        itemDesc = "";
      } else if (matchesContractorIdentity_(prefix, vendor)) {
        itemDesc = isNoDescMarker_(inner) ? "" : inner;
      } else if (matchesContractorIdentity_(inner, vendor)) {
        itemDesc = isNoDescMarker_(prefix) ? "" : prefix;
      } else {
        itemDesc = cleaned;
      }
    } else if (isNoDescMarker_(cleaned) || matchesContractorIdentity_(cleaned, vendor)) {
      itemDesc = "";
    } else {
      itemDesc = cleaned;
    }
  }

  return {
    vendor,
    contractorKey,
    itemDesc,
    rawDesc: rawDescClean,
    isPlaceholder,
    isGap,
    isMakingUpCosRow,
  };
}

const SHORT_DATE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SHORT_DATE_MONTH_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseShortDateLocal_(dateVal) {
  if (!dateVal) return null;
  if (dateVal instanceof Date) return isNaN(dateVal.getTime()) ? null : dateVal;
  if (typeof dateVal === "number" && Number.isFinite(dateVal) && dateVal >= 20000 && dateVal <= 75000) {
    const utc = new Date(Math.round((Math.floor(dateVal) - 25569) * 86400 * 1000));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }
  const s = String(dateVal).trim();
  if (!s) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = parseFloat(s);
    if (serial >= 20000 && serial <= 75000) {
      const utc = new Date(Math.round((Math.floor(serial) - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const isoM = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if (isoM) {
    return new Date(parseInt(isoM[1], 10), parseInt(isoM[2], 10) - 1, parseInt(isoM[3], 10));
  }
  const dMonM = s.match(/^(\d{1,2})[-/\s]([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (dMonM) {
    const mIdx = SHORT_DATE_MONTH_MAP[dMonM[2].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(dMonM[3], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, parseInt(dMonM[1], 10));
    }
  }
  const slashM = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (slashM) {
    let yr = parseInt(slashM[3], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, parseInt(slashM[2], 10) - 1, parseInt(slashM[1], 10));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function isGenericDirectCostLabel_(str) {
  const s = String(str || "").trim();
  if (!s) return true;
  if (/^(?:placeholder|place-exp|place-gap|unreconciled-gap)(?:\s+entry)?(?:\s*[-–:]\s*.*)?$/i.test(s)) return true;
  if (/^direct\s+cost(?:\s+\d+|\s*\(month\s+\d+\))?$/i.test(s)) return true;
  if (/^pass[\s-]*through(?:\s+cost)?(?:\s+\d+)?$/i.test(s)) return true;
  if (/^(?:unreconciled\s+)?gap(?:\s+entry)?(?:\s*[-–:]\s*.*)?$/i.test(s)) return true;
  if (/^tbc$/i.test(s) || /^contractor\s+tbc$/i.test(s) || /^pass[\s-]*through\s+vendor\s+tbc$/i.test(s)) return true;
  return false;
}

export function extractDirectCostVendorInfo(item = {}, isPassThrough = false) {
  const itemIsPassThrough = Boolean(
    isPassThrough || String(item?.costType || "").trim().toLowerCase() === "pass_through"
  );
  const tbcLabel = itemIsPassThrough ? "Pass-through vendor TBC" : "Contractor TBC";
  const explicitVendor = String(item?.vendor || item?.supplier || "").trim();
  const rawDescFull = String(item?.desc || item?.description || "").trim();
  const rawDesc = rawDescFull.replace(/\s*\((?:balance|part payment)\)\s*$/i, "").trim();

  if (explicitVendor && !isGenericDirectCostLabel_(explicitVendor)) {
    let billDesc = "";
    if (rawDesc) {
      const escapedPrefix = explicitVendor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const prefixParen = rawDesc.match(new RegExp(`^${escapedPrefix}\\s*\\((.*)\\)$`, "i"));
      if (prefixParen) {
        billDesc = prefixParen[1].trim();
      } else if (rawDesc.toLowerCase() !== explicitVendor.toLowerCase() && !isGenericDirectCostLabel_(rawDesc)) {
        billDesc = rawDesc;
      }
    }
    return {
      vendor: explicitVendor,
      hasVendor: true,
      billDesc,
      isVendorTbc: false,
      isPassThrough: itemIsPassThrough,
    };
  }

  if (!rawDesc || isGenericDirectCostLabel_(rawDesc)) {
    return {
      vendor: tbcLabel,
      hasVendor: false,
      billDesc: "",
      isVendorTbc: true,
      isPassThrough: itemIsPassThrough,
    };
  }

  const parenMatch = rawDesc.match(/^(.*?)\s*\(([^()]*)\)$/);
  if (parenMatch) {
    const prefix = parenMatch[1].trim();
    const inside = parenMatch[2].trim();
    if (prefix && !isGenericDirectCostLabel_(prefix)) {
      return {
        vendor: prefix,
        hasVendor: true,
        billDesc: inside && !isGenericDirectCostLabel_(inside) ? inside : "",
        isVendorTbc: false,
        isPassThrough: itemIsPassThrough,
      };
    }
  }

  return {
    vendor: rawDesc,
    hasVendor: true,
    billDesc: "",
    isVendorTbc: false,
    isPassThrough: itemIsPassThrough,
  };
}

export function resolveJobDirectCostBreakdownForMonth_(job, targetDate, monthlyAmount, isPassThrough = false) {
  const totalRounded = Math.round((Number(monthlyAmount) || 0) * 100) / 100;
  const tbcDefault = isPassThrough ? "Pass-through vendor TBC" : "Contractor TBC";
  const allExpenses = Array.isArray(job?.directExpenses) ? job.directExpenses : [];

  if (allExpenses.length === 0 || Math.abs(totalRounded) < 0.01) {
    return [{ vendor: tbcDefault, isVendorTbc: true, isPassThrough: Boolean(isPassThrough), amount: totalRounded }];
  }

  const tYear = targetDate instanceof Date ? targetDate.getFullYear() : null;
  const tMonth = targetDate instanceof Date ? targetDate.getMonth() : null;

  const isMatchingMonthExp = (exp) => {
    if (tYear === null || tMonth === null) return false;
    const d = parseShortDateLocal_(exp?.recDate || exp?.sendDate || exp?.date);
    return Boolean(d && d.getFullYear() === tYear && d.getMonth() === tMonth);
  };

  const monthMatchedWithVendor = allExpenses.filter((exp) => {
    if (!isMatchingMonthExp(exp)) return false;
    return extractDirectCostVendorInfo(exp, isPassThrough).hasVendor;
  });

  const candidateExpenses = monthMatchedWithVendor.length > 0 ? monthMatchedWithVendor : allExpenses;
  const nonZeroCandidates = candidateExpenses.filter((exp) => Math.abs(parseMoney(exp?.amount)) >= 0.01);
  const workingList = nonZeroCandidates.length > 0 ? nonZeroCandidates : candidateExpenses;

  const realBuckets = new Map();
  let sumRealBills = 0;
  let sumPlaceholderBills = 0;

  for (const exp of workingList) {
    const info = extractDirectCostVendorInfo(exp, isPassThrough);
    const amt = Math.abs(parseMoney(exp?.amount));
    if (info.hasVendor) {
      sumRealBills += amt;
      const key = info.vendor.toLowerCase();
      const prev = realBuckets.get(key);
      if (prev) {
        prev.billTotal += amt;
      } else {
        realBuckets.set(key, {
          vendor: info.vendor,
          isVendorTbc: false,
          isPassThrough: info.isPassThrough,
          billTotal: amt,
        });
      }
    } else {
      sumPlaceholderBills += amt;
    }
  }

  const realList = Array.from(realBuckets.values());
  if (realList.length === 0) {
    return [{ vendor: tbcDefault, isVendorTbc: true, isPassThrough: Boolean(isPassThrough), amount: totalRounded }];
  }

  const jobTotalDc = Math.max(0, parseMoney(job?.totalDC ?? job?.directCosts ?? job?.dcNum));
  if (
    realList.length === 1 &&
    sumPlaceholderBills < 0.01 &&
    (jobTotalDc <= 0 || sumRealBills >= jobTotalDc - 0.01 || monthMatchedWithVendor.length > 0)
  ) {
    return [{
      vendor: realList[0].vendor,
      isVendorTbc: false,
      isPassThrough: realList[0].isPassThrough,
      amount: totalRounded,
    }];
  }

  const unbilledRemainder =
    monthMatchedWithVendor.length > 0
      ? sumPlaceholderBills
      : Math.max(sumPlaceholderBills, Math.max(0, jobTotalDc - sumRealBills));

  const buckets = [...realList];
  if (unbilledRemainder >= 0.01) {
    buckets.push({
      vendor: tbcDefault,
      isVendorTbc: true,
      isPassThrough: Boolean(isPassThrough),
      billTotal: unbilledRemainder,
    });
  }

  const totalWeight = buckets.reduce((s, b) => s + (b.billTotal > 0 ? b.billTotal : 0), 0);
  const resolved = buckets.map((b) => {
    const share = totalWeight > 0 ? (b.billTotal > 0 ? b.billTotal / totalWeight : 0) : 1 / buckets.length;
    return {
      vendor: b.vendor,
      isVendorTbc: b.isVendorTbc,
      isPassThrough: b.isPassThrough,
      amount: Math.round(totalRounded * share * 100) / 100,
    };
  });

  const allocatedSum = Math.round(resolved.reduce((s, r) => s + r.amount, 0) * 100) / 100;
  const residual = Math.round((totalRounded - allocatedSum) * 100) / 100;
  if (Math.abs(residual) >= 0.01 && resolved.length > 0) {
    let largestIdx = 0;
    for (let i = 1; i < resolved.length; i++) {
      if (Math.abs(resolved[i].amount) > Math.abs(resolved[largestIdx].amount)) largestIdx = i;
    }
    resolved[largestIdx].amount = Math.round((resolved[largestIdx].amount + residual) * 100) / 100;
  }

  return resolved.filter((r) => Math.abs(r.amount) >= 0.01);
}

export function getSortedYearNums_(obj) {
  if (!obj || typeof obj !== "object") return [1, 2, 3];
  const nums = Object.keys(obj)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);
  return nums.length > 0 ? nums : [1, 2, 3];
}

export function getCurrencySymbol(customSymbol) {
  if (customSymbol && typeof customSymbol === "string" && customSymbol.trim()) return customSymbol.trim();
  if (typeof window !== "undefined") {
    return window.currencySymbol || (function () {
      try { return localStorage.getItem("pulse_currency_symbol"); } catch { } return null;
    })() || "£";
  }
  return "£";
}

export function getThousandsSeparator(customSeparator) {
  if (customSeparator && typeof customSeparator === "string" && customSeparator.trim()) return customSeparator.trim();
  if (typeof window !== "undefined") {
    return window.thousandsSeparator || (function () {
      try { return localStorage.getItem("pulse_thousands_separator"); } catch { } return null;
    })() || ",";
  }
  return ",";
}

export function parseMoney(val, customThousandsSep) {
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  if (!val && val !== 0) return 0;
  const rawStr = String(val).trim();
  if (rawStr.startsWith("=")) return 0;
  if (!rawStr || rawStr === "—" || rawStr === "–" || rawStr === "-") return 0;

  const isNeg = rawStr.includes("-") || (rawStr.startsWith("(") && rawStr.endsWith(")"));
  let str = rawStr.replace(/[^0-9.,]/g, ""); // Keep only digits and potential separators
  if (!str) return 0;

  const thousandsSep = customThousandsSep || getThousandsSeparator();
  const lastComma = str.lastIndexOf(",");
  const lastDot = str.lastIndexOf(".");

  let result = 0;

  // Case 1: Both comma and dot exist -> the last one is always the decimal separator
  if (lastComma !== -1 && lastDot !== -1) {
    if (lastDot > lastComma) {
      // UK/US standard: 1,234.56 or 10,970.83333 -> comma is thousands, dot is decimal
      const wholePart = str.substring(0, lastDot).replace(/,/g, "");
      const decPart = str.substring(lastDot + 1);
      result = parseFloat(wholePart + "." + decPart) || 0;
    } else {
      // European standard: 1.234,56 -> dot is thousands, comma is decimal
      const wholePart = str.substring(0, lastComma).replace(/\./g, "");
      const decPart = str.substring(lastComma + 1);
      result = parseFloat(wholePart + "." + decPart) || 0;
    }
  } else if (lastDot !== -1) {
    // Case 2: Only dot exists
    const dotCount = (str.match(/\./g) || []).length;
    if (dotCount > 1) {
      // Multiple dots: e.g. 1.000.000 -> thousands separator
      result = parseFloat(str.replace(/\./g, "")) || 0;
    } else {
      const charsAfter = str.length - 1 - lastDot;
      // Single dot: e.g. 10970.83333 -> decimal point unless explicitly European '.' separator with exactly 3 digits
      if (thousandsSep === "." && charsAfter === 3) {
        result = parseFloat(str.replace(/\./g, "")) || 0;
      } else {
        result = parseFloat(str) || 0;
      }
    }
  } else if (lastComma !== -1) {
    // Case 3: Only comma exists
    const commaCount = (str.match(/,/g) || []).length;
    if (commaCount > 1) {
      result = parseFloat(str.replace(/,/g, "")) || 0;
    } else {
      const charsAfter = str.length - 1 - lastComma;
      if (thousandsSep === "." || charsAfter === 1 || charsAfter === 2) {
        const wholePart = str.substring(0, lastComma);
        const decPart = str.substring(lastComma + 1);
        result = parseFloat(wholePart + "." + decPart) || 0;
      } else {
        result = parseFloat(str.replace(/,/g, "")) || 0;
      }
    }
  } else {
    // Case 4: No separators
    result = parseFloat(str) || 0;
  }

  return isNeg ? -Math.abs(result) : result;
}

export function formatMoney(val, decimals = 0, customSymbol, customSeparator) {
  const sym = getCurrencySymbol(customSymbol);
  const sep = getThousandsSeparator(customSeparator);
  if (val === null || val === undefined || val === "" || val === "—") return `${sym}0`;
  const num = typeof val === "number" ? val : parseMoney(val, sep);
  if (isNaN(num)) return `${sym}0`;

  const sign = num < 0 ? "-" : "";
  const absNum = Math.abs(num);
  const decimalSep = sep === "." ? "," : ".";
  const parts = (decimals > 0 ? absNum.toFixed(decimals) : Math.round(absNum).toString()).split(".");
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  return `${sign}${sym}${parts.join(decimalSep)}`;
}

/**
 * Universal Currency Interceptor matching client-GAS-scripts/WebApp.html (lines 10181, 12450, 15082)
 * If the spreadsheet sends a raw currency string (e.g. "£49,257", "£48,500.00", "-£1,000", "(£2,500)"),
 * intercepts and converts it to the tenant's chosen currency symbol and thousands separator.
 */
export function formatCurrencyString(val, decimals = null, customSymbol, customSeparator) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number") {
    return formatMoney(val, decimals !== null ? decimals : (Math.abs(val % 1) > 0 ? 2 : 0), customSymbol, customSeparator);
  }
  const str = String(val).trim();
  if (!str || str === "—") return str;
  if (/^-?[£$€¥]/.test(str) || /^[£$€¥]/.test(str) || /^\(?[£$€¥]/.test(str)) {
    const parsed = parseMoney(str, customSeparator);
    const hasDecimals = decimals !== null ? decimals > 0 : Math.abs(parsed % 1) > 0;
    return formatMoney(parsed, hasDecimals ? 2 : 0, customSymbol, customSeparator);
  }
  return str;
}

export function parseLikelihood(likelihoodVal, fallback = 0.5) {
  if (typeof likelihoodVal === "number" && !isNaN(likelihoodVal)) {
    return likelihoodVal > 1 ? likelihoodVal / 100 : likelihoodVal;
  }
  const rawStr = String(likelihoodVal || "").trim();
  if (!rawStr) return fallback;
  const parsed = parseFloat(rawStr.replace("%", ""));
  if (isNaN(parsed)) return fallback;
  if (rawStr.includes("%") || parsed > 1) {
    return parsed / 100;
  }
  return parsed;
}

const EXCEL_EPOCH_UTC_MS_ = Date.UTC(1899, 11, 30);

function parseYmdDateParts_(val) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    return { year: val.getFullYear(), month1: val.getMonth() + 1, day: val.getDate() };
  }
  const s = String(val).trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (iso) {
    return { year: parseInt(iso[1], 10), month1: parseInt(iso[2], 10), day: parseInt(iso[3], 10) };
  }
  const uk = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/.exec(s);
  if (uk) {
    return { year: parseInt(uk[3], 10), month1: parseInt(uk[2], 10), day: parseInt(uk[1], 10) };
  }
  // Timezone-safe UTC parse for D-MMM-YY and other date-only human strings (B02c-05)
  const dmmm = /^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/.exec(s);
  if (dmmm) {
    const mMap = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const mo = mMap[dmmm[2].slice(0, 3).toLowerCase()];
    let yr = parseInt(dmmm[3], 10);
    if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
    const dy = parseInt(dmmm[1], 10);
    if (mo && dy >= 1 && dy <= 31) return { year: yr, month1: mo, day: dy };
  }
  const hasTz = /(?:[Zz]|[+\-]\d{2}:?\d{2}|GMT|UTC|\d{1,2}:\d{2})$/i.test(s);
  const d = new Date(hasTz ? s : `${s} UTC`);
  if (!isNaN(d.getTime())) {
    return { year: d.getUTCFullYear(), month1: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  return null;
}

function utcDaysInMonth_(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function utcYmdToSerial_(year, month1, day) {
  return Math.floor((Date.UTC(year, month1 - 1, day) - EXCEL_EPOCH_UTC_MS_) / 86400000);
}

function serialToUtcYmd_(serial) {
  const d = new Date(EXCEL_EPOCH_UTC_MS_ + serial * 86400000);
  return { year: d.getUTCFullYear(), month1: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function edateUtcSerial_(serial, deltaMonths) {
  const ymd = serialToUtcYmd_(serial);
  const rawM = ymd.month1 - 1 + deltaMonths;
  const targetYear = ymd.year + Math.floor(rawM / 12);
  const targetMonth1 = ((rawM % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(ymd.day, utcDaysInMonth_(targetYear, targetMonth1));
  return utcYmdToSerial_(targetYear, targetMonth1, clampedDay);
}

function computeSpreadMonthFraction_(job, eqStart, eqEnd, targetYear, targetMonth, isPipeline, spreadMethod) {
  const spreadKey = String(spreadMethod || "EvenByMonth").trim().toLowerCase().replace(/\s+/g, "");
  if (spreadKey !== "evenbyday" && spreadKey !== "evenbydayflatmonths") return null;

  const rawStartParts = parseYmdDateParts_(job.startDate) || { year: eqStart.getFullYear(), month1: eqStart.getMonth() + 1, day: eqStart.getDate() };
  const rawEndParts = parseYmdDateParts_(job.endDate) || { year: eqEnd.getFullYear(), month1: eqEnd.getMonth() + 1, day: eqEnd.getDate() };
  const alSerial = utcYmdToSerial_(rawStartParts.year, rawStartParts.month1, rawStartParts.day);
  const amSerial = utcYmdToSerial_(rawEndParts.year, rawEndParts.month1, rawEndParts.day);
  const eqSerial = utcYmdToSerial_(eqStart.getFullYear(), eqStart.getMonth() + 1, 1);
  const erSerial = utcYmdToSerial_(eqEnd.getFullYear(), eqEnd.getMonth() + 1, utcDaysInMonth_(eqEnd.getFullYear(), eqEnd.getMonth() + 1));

  let dayStartSerial = alSerial;
  let dayEndSerial = amSerial;
  const origMStart = utcYmdToSerial_(rawStartParts.year, rawStartParts.month1, 1);
  if (isPipeline && eqSerial !== origMStart) {
    const mShift = (eqStart.getFullYear() * 12 + eqStart.getMonth()) - (rawStartParts.year * 12 + (rawStartParts.month1 - 1));
    dayStartSerial = edateUtcSerial_(alSerial, mShift);
    dayEndSerial = edateUtcSerial_(amSerial, mShift);
  }
  dayStartSerial = Math.max(dayStartSerial, eqSerial);
  dayEndSerial = Math.min(dayEndSerial, erSerial);
  if (dayEndSerial < dayStartSerial) {
    dayStartSerial = eqSerial;
    dayEndSerial = erSerial;
  }

  const targetM1 = targetMonth + 1;
  const daysInM = utcDaysInMonth_(targetYear, targetM1);
  const mStart = utcYmdToSerial_(targetYear, targetM1, 1);
  const mEnd = utcYmdToSerial_(targetYear, targetM1, daysInM);
  if (dayEndSerial < mStart || dayStartSerial > mEnd) return 0;

  const overlap = Math.min(dayEndSerial, mEnd) - Math.max(dayStartSerial, mStart) + 1;
  if (overlap <= 0) return 0;

  if (spreadKey === "evenbyday") {
    const totalDays = dayEndSerial - dayStartSerial + 1;
    return totalDays > 0 ? overlap / totalDays : 0;
  }

  const aS = serialToUtcYmd_(dayStartSerial);
  const aE = serialToUtcYmd_(dayEndSerial);
  const startMStart = utcYmdToSerial_(aS.year, aS.month1, 1);
  const endMStart = utcYmdToSerial_(aE.year, aE.month1, 1);
  const startMDays = utcDaysInMonth_(aS.year, aS.month1);
  const endMDays = utcDaysInMonth_(aE.year, aE.month1);
  let totalFlatMonths = 0;
  if (startMStart === endMStart) {
    totalFlatMonths = (aE.day - aS.day + 1) / startMDays;
  } else {
    const startMFrac = (startMDays - aS.day + 1) / startMDays;
    const endMFrac = aE.day / endMDays;
    const rawMid = (aE.year * 12 + aE.month1) - (aS.year * 12 + aS.month1) - 1;
    totalFlatMonths = startMFrac + endMFrac + Math.max(0, rawMid);
  }
  return totalFlatMonths > 0 ? (overlap / daysInM) / totalFlatMonths : 0;
}

export const PulseMath = {
  calcMonthly(job, targetDate, valueType = "revenue", isIncomeMode = false, ignoreLikelihood = false, splitEnabled = true, spreadMethod = "EvenByMonth", thousandsSeparator = null, dualFlags = null) {
    if (!job || !targetDate) return 0;
    const pm = (v) => parseMoney(v, thousandsSeparator);
    const { totalDc: jobTotDc, contrDc: jobContrDc, ptDc: jobPtDc } = resolveJobDualCostTotals(job, { thousandsSeparator, flags: dualFlags });
    const isDualV10 = Boolean(job.isDualDirectCostsV2 || dualFlags?.isWave10);
    const contrRatio = Math.abs(jobTotDc) > 1e-9 ? jobContrDc / jobTotDc : (dualFlags?.usePt && !dualFlags?.useContr ? 0 : 1);
    const pickDc = (tot, contr, pt) => (valueType === "contractorCosts" ? contr : valueType === "passthroughCosts" ? pt : tot);
    const splitPair = (tot) => {
      const c = tot * contrRatio;
      return { c, p: tot - c };
    };
    const eqStart = job.eqStartDate ? new Date(job.eqStartDate) : (job.startDate ? new Date(job.startDate) : null);
    const eqEnd = job.erEndDate ? new Date(job.erEndDate) : (job.endDate ? new Date(job.endDate) : null);
    if (!eqStart || !eqEnd || isNaN(eqStart.getTime()) || isNaN(eqEnd.getTime())) return 0;

    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();
    const tStart = new Date(targetYear, targetMonth, 1);
    const tEnd = new Date(targetYear, targetMonth + 1, 0, 23, 59, 59);

    const isRetainer =
      String(job.projectRetainer || "").toLowerCase().includes("retainer") ||
      String(job.type || "").toLowerCase().includes("retainer");
    const isPipeline = String(job.type || "").toLowerCase() === "pipeline";
    const hasSplit = !isRetainer && (String(job.hasSplit || "").toLowerCase() === "true" || /^\[split\]/i.test(String(job.splitStr || "").trim()));

    const hasChildRetainers = isRetainer && Array.isArray(job.childRetainers) && job.childRetainers.length > 0;
    const withinParentDates = (eqEnd >= tStart && eqStart <= tEnd);

    const hasClosedPinSchedule = Boolean(job.hasClosedPinSchedule);
    const hasCustomDcSplit = Boolean(job.directCostSplitMap && typeof job.directCostSplitMap === "object" && Object.keys(job.directCostSplitMap).length > 0);
    const fxMult = Number.isFinite(Number(job.fxMult)) && Number(job.fxMult) > 0 ? Number(job.fxMult) : 1;
    const monthNamesShort_ = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mStrKey_ = `${monthNamesShort_[targetMonth]}-${String(targetYear).slice(-2)}`;
    const hasDcKeyInMonth = hasCustomDcSplit && Object.prototype.hasOwnProperty.call(job.directCostSplitMap, mStrKey_);

    // Strict boundary enforcement: must be within parent dates OR covered by child retainers / closed-pin schedule
    if (!withinParentDates && !hasChildRetainers && !hasClosedPinSchedule && !hasDcKeyInMonth) return 0;

    // --- RESTORED SPLIT LOGIC (with decoupled directCostSplitMap & fxMult support) ---
    if (
      ((splitEnabled && hasSplit) || hasClosedPinSchedule || hasDcKeyInMonth) &&
      !isRetainer &&
      (job.splitStr || hasDcKeyInMonth)
    ) {
      const splitStr = String(job.splitStr || "").trim();
      const mStr = mStrKey_;
      const regex = new RegExp(`${mStr}\\s*:\\s*([^,]+)`, "i");
      const match = splitStr ? splitStr.match(regex) : null;
      const splitRevVal = match ? pm(match[1]) * fxMult : 0;

      const unadjustedRawRev = pm(job.totalAmount || job.totalRev || job.revenue) * fxMult;
      const rawDC = isDualV10 ? jobTotDc * fxMult : pm(job.totalDC || job.directCosts) * fxMult;
      const prop = unadjustedRawRev !== 0 ? rawDC / unadjustedRawRev : 0;
      const splitDcVal = hasDcKeyInMonth ? Number(job.directCostSplitMap[mStr]) * fxMult : splitRevVal * prop;
      const { c: splitContr, p: splitPt } = splitPair(splitDcVal);
      let valToReturn = valueType === "revenue" ? (isIncomeMode ? splitRevVal - (isDualV10 ? splitPt : splitDcVal) : splitRevVal) : pickDc(splitDcVal, splitContr, splitPt);

      if (isPipeline && !ignoreLikelihood) {
        let prob = parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 1);
        if (prob < 0 || prob > 1) prob = 1;
        valToReturn = valToReturn * prob;
      }

      return valToReturn;
    }

    // --- RETAINER LOGIC (Matches Calcs!K2 & Calcs!L2 ret_sum) ---
    if (isRetainer) {
      let prob = 1;
      if (isPipeline && !ignoreLikelihood) {
        prob = parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5);
      }

      // Check if any child invoice covers targetDate (New formula recognition)
      let activeChildSum = 0;
      let hasActiveChild = false;

      if (hasChildRetainers) {
        const tY = targetDate.getFullYear();
        const tM = targetDate.getMonth();
        const targetMonthIdx = tY * 12 + tM;

        for (const cr of job.childRetainers) {
          const cStart = cr.startMonth ? new Date(cr.startMonth) : null;
          const cEnd = cr.endMonth ? new Date(cr.endMonth) : null;
          if (cStart && cEnd && !isNaN(cStart.getTime()) && !isNaN(cEnd.getTime())) {
            const cStartIdx = cStart.getFullYear() * 12 + cStart.getMonth();
            const cEndIdx = cEnd.getFullYear() * 12 + cEnd.getMonth();
            if (targetMonthIdx >= cStartIdx && targetMonthIdx <= cEndIdx) {
              hasActiveChild = true;
              const crTot = cr.dcPm || 0;
              const hasCrDual = (cr.contrPm !== undefined && cr.contrPm !== null) || (cr.ptPm !== undefined && cr.ptPm !== null);
              const crContr = hasCrDual ? (cr.contrPm !== undefined && cr.contrPm !== null ? Number(cr.contrPm) || 0 : Math.max(0, crTot - (Number(cr.ptPm) || 0))) : splitPair(crTot).c;
              const crPt = hasCrDual ? (cr.ptPm !== undefined && cr.ptPm !== null ? Number(cr.ptPm) || 0 : Math.max(0, crTot - crContr)) : crTot - crContr;
              if (valueType === "revenue") {
                const val = isIncomeMode ? (isDualV10 ? (cr.revPm - crPt) : (cr.incPm || (cr.revPm - crTot))) : cr.revPm;
                activeChildSum += val * prob;
              } else {
                activeChildSum += pickDc(crTot, crContr, crPt) * prob;
              }
            }
          }
        }
      }

      if (hasActiveChild) {
        return activeChildSum;
      }

      // Fallback: If no active child invoice for this month, use effective-dated rate tier if present,
      // otherwise parent planned retainer fee if within parent contract dates
      if (!withinParentDates) return 0;

      const tYm = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, "0")}`;
      const matchedTier = Array.isArray(job.retainerRateTiers) && job.retainerRateTiers.length > 0
        ? job.retainerRateTiers
            .filter((rt) => {
              const fYm = String(rt?.effectiveFromYm ?? rt?.effective_from_ym ?? "").trim();
              const eYm = String(rt?.effectiveToYm ?? rt?.effective_to_ym ?? "").trim();
              return (!fYm || tYm >= fYm) && (!eYm || tYm <= eYm);
            })
            .sort((a, b) =>
              String(b?.effectiveFromYm ?? b?.effective_from_ym ?? "").localeCompare(
                String(a?.effectiveFromYm ?? a?.effective_from_ym ?? "")
              )
            )[0] || null
        : null;
      if (matchedTier && String(matchedTier.tierStatus ?? matchedTier.tier_status ?? "").toLowerCase() === "paused") {
        return 0;
      }

      const hasTierVal_ = (v) => v !== undefined && v !== null && String(v).trim() !== "";
      const rawTierContr = matchedTier ? (hasTierVal_(matchedTier.monthlyContractorCosts) ? matchedTier.monthlyContractorCosts : (hasTierVal_(matchedTier.monthly_contractor_costs) ? matchedTier.monthly_contractor_costs : null)) : null;
      const rawTierPt = matchedTier ? (hasTierVal_(matchedTier.monthlyPassthroughCosts) ? matchedTier.monthlyPassthroughCosts : (hasTierVal_(matchedTier.monthly_passthrough_costs) ? matchedTier.monthly_passthrough_costs : null)) : null;
      const rev = (matchedTier ? pm(matchedTier.monthlyRevenue ?? matchedTier.monthly_revenue) : pm(job.revenue || job.revNum)) * fxMult;
      const dc = (matchedTier ? pm(matchedTier.monthlyDirectCosts ?? matchedTier.monthly_direct_costs) : (isDualV10 ? jobTotDc : pm(job.directCosts || job.dcNum))) * fxMult;
      const hasTierDual =
        (rawTierContr !== null || rawTierPt !== null) &&
        !(dc > 0 && rawTierContr !== null && rawTierPt !== null && pm(rawTierContr) === 0 && pm(rawTierPt) === 0);
      const tPt = hasTierDual ? (rawTierPt !== null ? pm(rawTierPt) * fxMult : (dc > 0 && rawTierContr !== null ? Math.max(0, dc - pm(rawTierContr) * fxMult) : 0)) : (matchedTier ? dc - splitPair(dc).c : jobPtDc * fxMult);
      const tContr = hasTierDual
        ? (rawTierContr !== null ? pm(rawTierContr) * fxMult : (dc > tPt ? Math.max(0, dc - tPt) : (isDualV10 && dualFlags?.useContr && dualFlags?.jobCostingPct > 0 && !(job.jobCostingOptOut || job.job_costing_opt_out) ? Math.round(Math.max(0, rev - Math.max(0, tPt)) * dualFlags.jobCostingPct * 100) / 100 : 0)))
        : (matchedTier ? splitPair(dc).c : jobContrDc * fxMult);
      const retRev = rev * prob, retDC = (hasTierDual ? tContr + tPt : dc) * prob, retContr = tContr * prob, retPt = tPt * prob;
      if (valueType === "revenue") return isIncomeMode ? retRev - (isDualV10 ? retPt : retDC) : retRev;
      return pickDc(retDC, retContr, retPt);
    }

    // --- STANDARD PROJECT LOGIC (Matches Calcs!K2 std_sum + EvenByDay / EvenByDayFlatMonths) ---
    const rev = pm(job.revenue || job.revNum) * fxMult;
    const dc = (isDualV10 ? jobTotDc : pm(job.directCosts || job.dcNum)) * fxMult;
    const stdContr = jobContrDc * fxMult;
    const stdPt = jobPtDc * fxMult;
    const spreadFrac = computeSpreadMonthFraction_(job, eqStart, eqEnd, targetYear, targetMonth, isPipeline, spreadMethod);
    if (spreadFrac !== null) {
      const prob = isPipeline && !ignoreLikelihood ? parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5) : 1;
      if (valueType === "revenue") return (isIncomeMode ? (rev - (isDualV10 ? stdPt : dc)) : rev) * spreadFrac * prob;
      return pickDc(dc, stdContr, stdPt) * spreadFrac * prob;
    }

    const totalMonths = Math.max(1, (eqEnd.getFullYear() - eqStart.getFullYear()) * 12 + (eqEnd.getMonth() - eqStart.getMonth()) + 1);

    if (ignoreLikelihood) {
      if (valueType === "revenue") return ((isIncomeMode ? (rev - (isDualV10 ? stdPt : dc)) : rev) / totalMonths);
      return pickDc(dc, stdContr, stdPt) / totalMonths;
    }

    if (isDualV10) {
      const prob = isPipeline ? parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5) : 1;
      if (valueType === "revenue") return ((isIncomeMode ? (rev - stdPt) : rev) / totalMonths) * prob;
      return (pickDc(dc, stdContr, stdPt) / totalMonths) * prob;
    }

    let origBaseRev = pm(job.origBaseRev);
    let origBaseIncome = pm(job.origBaseIncome);
    let origBaseDC = origBaseRev - origBaseIncome;

    if (origBaseRev === 0 && origBaseIncome === 0) {
      const prob = isPipeline ? parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5) : 1;
      origBaseRev = (rev / totalMonths) * prob;
      origBaseIncome = ((rev - dc) / totalMonths) * prob;
      origBaseDC = (dc / totalMonths) * prob;
    }

    if (valueType === "revenue") return isIncomeMode ? origBaseIncome : origBaseRev;
    return pickDc(origBaseDC, splitPair(origBaseDC).c, splitPair(origBaseDC).p);
  },
};

export function buildJobLinkTarget(job) {
  if (!job || typeof job !== "object") return null;
  const rawStage = String(job.type || "").trim().toLowerCase();
  const stage = rawStage === "pipeline" ? "pipeline" : "confirmed";
  const isVariableRetainer = Boolean(job.isVariableRetainer || job.isVariableRetainerSeries);
  const rawJobName = String(job.jobName || job.name || "").trim();
  const seriesName = isVariableRetainer
    ? String(
        job.seriesName ||
          job.varRetainerMeta?.seriesName ||
          rawJobName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "")
      ).trim()
    : "";
  const jobId = job.jobUuid ? String(job.jobUuid).trim() : null;
  const retainerSeriesId = job.retainerSeriesId ? String(job.retainerSeriesId).trim() : null;
  const projectCode = String(job.projectCode || "").trim();
  const customerName = normalizeEditableClientName(job.client);
  const jobName = seriesName || rawJobName;
  if (!jobId && !retainerSeriesId && !projectCode && !rawJobName && !seriesName) {
    return null;
  }
  const likPct = parseLikelihood(
    job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood,
    stage === "pipeline" ? 0.5 : 1
  );
  const isZeroPercent = stage === "pipeline" && Math.abs(likPct) < 0.0001;
  return {
    jobId,
    retainerSeriesId,
    projectCode,
    customerName,
    jobName,
    rawJobName,
    stage,
    isVariableRetainer,
    isZeroPercent,
  };
}

export const DeepDiveEngine = {
  parseHeaderDate(str) {
    if (!str) return null;
    if (str instanceof Date && !isNaN(str.getTime())) return str;
    const match = String(str).match(/([a-zA-Z]{3,})\s*[\-\s]?\s*(\d{2,4})/);
    if (match) {
      const monthMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const m = monthMap[match[1].toLowerCase().substring(0, 3)];
      let y = parseInt(match[2], 10);
      if (y < 100) y += 2000;
      if (m !== undefined && !isNaN(y)) return new Date(y, m, 1);
    }
    const ukMatch = String(str).trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukMatch) {
      return new Date(parseInt(ukMatch[3], 10), parseInt(ukMatch[2], 10) - 1, parseInt(ukMatch[1], 10));
    }
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  },

  formatShortDate(dateVal) {
    if (!dateVal) return "—";
    if (isNoEndDateSentinel(dateVal)) return NO_END_DATE_DISPLAY_LABEL;
    const d = parseShortDateLocal_(dateVal);
    if (!d || isNaN(d.getTime())) return String(dateVal);
    if (isNoEndDateSentinel(d)) return NO_END_DATE_DISPLAY_LABEL;
    return `${d.getDate()}-${SHORT_DATE_MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  },

  aggregatePeriods(targetDate, numPeriods, fetchCallback) {
    const aggregatedMap = new Map();
    const startYear = targetDate.getFullYear();
    const startMonth = targetDate.getMonth();

    for (let i = 0; i < numPeriods; i++) {
      const currentMonthDate = new Date(startYear, startMonth + i, 1);
      const monthlyData = fetchCallback(currentMonthDate);

      monthlyData.forEach((item) => {
        const key = `${item.client || ""}|${item.vendor || ""}|${item.jobName || ""}|${item.name || item.role || "Unknown"}|${item.status || item.type || ""}`;
        if (!aggregatedMap.has(key)) {
          aggregatedMap.set(key, JSON.parse(JSON.stringify(item)));
        } else {
          const existing = aggregatedMap.get(key);
          existing.amount += item.amount;
        }
      });
    }

    return Array.from(aggregatedMap.values()).sort((a, b) => {
      const cmp = String(a.client || "").localeCompare(String(b.client || ""));
      if (cmp !== 0) return cmp;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
  },

  getJobsForMonth(allJobs, targetDate, type, isIncomeMode = false, isScenarioView = false, scenariosConfig = null, splitEnabled = true, spreadMethod = "EvenByMonth", thousandsSeparator = null, keyDataOrDualFlags = null) {
    let results = [];
    if (!allJobs || allJobs.length === 0) return results;

    const confirmedJobs = (isScenarioView && scenariosConfig?.confirmedJobs) || new Set();
    const disabledJobs = (isScenarioView && scenariosConfig?.disabledJobs) || new Set();
    const dualFlags = keyDataOrDualFlags && typeof keyDataOrDualFlags === "object" && typeof keyDataOrDualFlags.isWave10 === "boolean"
      ? keyDataOrDualFlags
      : resolveScenarioDualFlags(scenariosConfig, keyDataOrDualFlags, !isIncomeMode);
    const defaultUntaggedBucket = dualFlags.useContr === false && dualFlags.usePt ? "passthrough" : "contractor";
    const isDcType = type === "dirCosts" || type === "contractorCosts" || type === "passthroughCosts";
    const valueType = type === "contractorCosts" ? "contractorCosts" : type === "passthroughCosts" ? "passthroughCosts" : type === "dirCosts" ? "directCosts" : "revenue";
    const expBucket = type === "contractorCosts" ? "contractor" : type === "passthroughCosts" ? "passthrough" : "all";

    allJobs.forEach((job) => {
      let effectiveType = String(job.type || "").toLowerCase();
      let isAssumedConfirmed = false;

      if (isScenarioView && scenariosConfig) {
        const pId = Number(job.parentId !== undefined ? job.parentId : (job.rowNumber ? job.rowNumber - 2 : job.id));
        if (disabledJobs.has(job.id) || disabledJobs.has(pId) || (job.jobUuid && disabledJobs.has(job.jobUuid))) {
          return;
        }
        if (confirmedJobs.has(job.id) || confirmedJobs.has(pId) || (job.jobUuid && confirmedJobs.has(job.jobUuid))) {
          effectiveType = "confirmed";
          if (String(job.type || "").toLowerCase() === "pipeline") {
            isAssumedConfirmed = true;
          }
        }
      }

      if (type === "confRev" && effectiveType === "pipeline") return;
      if (type === "pipeRev" && effectiveType !== "pipeline") return;

      const monthlyAmount = PulseMath.calcMonthly(job, targetDate, valueType, isIncomeMode, isAssumedConfirmed, splitEnabled, spreadMethod, thousandsSeparator, dualFlags);

      if (Math.abs(monthlyAmount) >= 0.01) {
        const jFx = Number.isFinite(Number(job.fxMult)) && Number(job.fxMult) > 0 ? Number(job.fxMult) : 1;
        const jDual = resolveJobDualCostTotals(job, { thousandsSeparator, flags: dualFlags });
        const isJobV10 = Boolean(job.isDualDirectCostsV2 || dualFlags.isWave10);
        const rawAmount = (isDcType
          ? (type === "contractorCosts" ? jDual.contrDc : type === "passthroughCosts" ? jDual.ptDc : jDual.totalDc)
          : (isIncomeMode ? parseMoney(job.revenue, thousandsSeparator) - (isJobV10 ? jDual.ptDc : jDual.totalDc) : parseMoney(job.revenue, thousandsSeparator))) * jFx;

        const isRetainer = String(job.projectRetainer || "").toLowerCase().includes("retainer");
        const effDispDates = resolveJobDisplayDates(job);
        const isNoEnd = Boolean(job.noEndDate) || isNoEndDateSentinel(effDispDates.displayEndDate) || isNoEndDateSentinel(job.erEndDate);
        const startStr = DeepDiveEngine.formatShortDate(effDispDates.displayStartDate);
        const endStr = isNoEnd ? NO_END_DATE_DISPLAY_LABEL : DeepDiveEngine.formatShortDate(effDispDates.displayEndDate);
        const datesStr = startStr && endStr ? ` | ${startStr} to ${endStr}` : "";

        let detail = "";
        const formattedJobAmount = formatMoney(rawAmount, 2);
        if (isRetainer) {
          detail = `Retainer | ${formattedJobAmount} per month${datesStr}`;
        } else {
          detail = `Project | ${formattedJobAmount}${datesStr}`;
        }

        const jobClientDisp = formatClientNameDisplay(job.client);
        const jobTarget = buildJobLinkTarget(job);
        results.push({
          jobKey: String(job.jobUuid || job.id || `${jobClientDisp}|${job.jobName || ""}|${job.rowNumber || ""}`),
          ...(jobTarget ? { jobTarget } : {}),
          client: jobClientDisp,
          name: job.jobName || "",
          jobName: job.jobName || "",
          amount: monthlyAmount,
          totalAmount: rawAmount,
          totalDC: isDcType ? rawAmount : (job.totalDC ?? job.directCosts),
          directCosts: job.directCosts,
          dcNum: job.dcNum,
          directExpenses: filterJobExpensesForBucket(job.directExpenses, expBucket, defaultUntaggedBucket),
          type: job.projectRetainer || "Project",
          isRetainer: Boolean(isRetainer),
          productLine: String(job.productLine || "").trim(),
          leadSource: String(job.leadSource || "").trim(),
          detail,
          startStr: effDispDates.displayStartDate,
          endStr: isNoEnd ? NO_END_DATE_DISPLAY_LABEL : effDispDates.displayEndDate,
          status: effectiveType,
          likelihood: effectiveType === "confirmed" ? "100%" : (job.likelihood || "50%"),
        });
      }
    });

    results.sort((a, b) => {
      const cmp = String(a.client || "").localeCompare(String(b.client || ""));
      if (cmp !== 0) return cmp;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });

    return results;
  },

  getSalariesForMonth(salariesData, targetDate, isDelivery, opts = {}) {
    let list = [];
    if (!salariesData) return list;
    const excludeEmpComm = Boolean(opts?.excludeEmployeeCommissions);

    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();

    if (salariesData.deepDive && salariesData.monthHeaders) {
      let colIdx = -1;
      for (let i = 11; i < salariesData.monthHeaders.length; i += 7) {
        let hd = DeepDiveEngine.parseHeaderDate(salariesData.monthHeaders[i]);
        if (hd && hd.getFullYear() === targetYear && hd.getMonth() === targetMonth) {
          colIdx = i;
          break;
        }
      }

      if (colIdx !== -1) {
        const staffByRow = {};
        (salariesData.staff || []).forEach((s) => {
          if (s.rowNumber) staffByRow[s.rowNumber - 4] = s;
        });

        for (let i = 0; i < salariesData.deepDive.length; i++) {
          const row = salariesData.deepDive[i];
          if (!row) continue;

          // Cross-reference row index i with staffByRow to guarantee name, role and delPct
          // Prioritize staffObj because calculation row i is strictly computed for top-table staff row 4 + i
          const staffObj = staffByRow[i];
          const name = (staffObj && staffObj.name) || (row[0] && String(row[0]).trim()) || "";
          if (!name || !name.trim()) continue;
          if (
            excludeEmpComm &&
            (Boolean(staffObj?.isSystemCommissionRow) ||
              /^employee commissions\s*\((?:delivery|non-delivery)\)$/i.test(String(name).trim()))
          ) {
            continue;
          }

          const role = (staffObj && staffObj.role) || (row[1] && String(row[1]).trim()) || "";

          const salary = parseMoney(row[colIdx]);
          const erNic = parseMoney(row[colIdx + 2]);
          const erPen = parseMoney(row[colIdx + 5]);
          const totalCost = salary + erNic + erPen;

          if (Math.abs(totalCost) < 0.01) continue;

          let delPctRaw = (staffObj && staffObj.deliveryPct !== undefined && String(staffObj.deliveryPct).trim() !== "")
            ? staffObj.deliveryPct
            : (row[6] !== undefined && String(row[6]).trim() !== "" ? row[6] : "0%");
          let delPct = parseMoney(delPctRaw);
          if (String(delPctRaw).includes("%")) delPct = delPct / 100;
          else if (delPct > 1) delPct = delPct / 100;

          let applicablePct = isDelivery ? delPct : (1 - delPct);
          if (Math.abs(applicablePct) < 0.001) continue;

          list.push({
            name: String(name).trim(),
            role: String(role || "").trim(),
            staffKind: "employee",
            amount: Math.round(totalCost * applicablePct * 100) / 100,
            totalCost: totalCost,
            pct: applicablePct,
          });
        }
      }
    }

    // Fallback if deepDive not available
    if (list.length === 0 && salariesData.staff && salariesData.staff.length > 0) {
      salariesData.staff.forEach((s) => {
        if (
          excludeEmpComm &&
          (Boolean(s?.isSystemCommissionRow) ||
            /^employee commissions\s*\((?:delivery|non-delivery)\)$/i.test(String(s?.name || "").trim()))
        ) {
          return;
        }
        let delPct = 0;
        if (s.deliveryPct !== undefined && String(s.deliveryPct).trim() !== "") {
          delPct = parseMoney(s.deliveryPct);
          if (String(s.deliveryPct).includes("%")) delPct = delPct / 100;
          else if (delPct > 1) delPct = delPct / 100;
        } else if (s.isDelivery) {
          delPct = 1;
        }
        const applicablePct = isDelivery ? delPct : (1 - delPct);
        if (applicablePct <= 0.001) return;
        const monthlyCost = s.actualAnnualCost / 12;
        const amt = Math.round(monthlyCost * applicablePct * 100) / 100;
        if (amt > 0) {
          list.push({
            name: s.name,
            role: s.role || "",
            staffKind: "employee",
            amount: amt,
            totalCost: monthlyCost,
            pct: applicablePct,
          });
        }
      });
    }

    list.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
    return list;
  },

  getDividendsForMonth(dividendsData, targetDate, isDelivery, headersObj = null) {
    let list = [];
    if (!dividendsData || !targetDate) return list;

    // A. If dividendsData has years cache (original WebApp structure)
    if (dividendsData.years) {
      const targetYear = targetDate.getFullYear();
      const targetMonth = targetDate.getMonth();
      let targetYIdx = -1;
      let targetCIdx = -1;

      for (let y = 0; y < dividendsData.years.length; y++) {
        const headerRow = dividendsData.years[y].cells?.[0] || [];
        for (let c = 1; c < headerRow.length; c++) {
          let hd = DeepDiveEngine.parseHeaderDate(headerRow[c]?.v || headerRow[c]);
          if (hd && hd.getFullYear() === targetYear && hd.getMonth() === targetMonth) {
            targetYIdx = y;
            targetCIdx = c;
            break;
          }
        }
        if (targetYIdx !== -1) break;
      }
      if (targetYIdx === -1) return list;

      const cells = dividendsData.years[targetYIdx].cells || [];
      for (let i = 1; i < cells.length; i++) {
        const row = cells[i];
        const name = row[0]?.v || row[0];
        if (!name) continue;

        const nameLower = String(name).toLowerCase();
        const isDelRow = nameLower.includes("total") && nameLower.includes("delivery") && !nameLower.includes("non-delivery");
        const isNonDelRow = nameLower.includes("total") && nameLower.includes("non-delivery");

        if (!nameLower.includes("div in lieu")) continue;
        if (isDelivery && !isDelRow) continue;
        if (!isDelivery && !isNonDelRow) continue;

        const valRaw = row[targetCIdx] ? (row[targetCIdx].v !== undefined ? row[targetCIdx].v : row[targetCIdx]) : 0;
        const totalCost = parseMoney(valRaw);
        if (Math.abs(totalCost) < 0.01) continue;

        list.push({
          name: "Dividends as salary",
          amount: totalCost,
          totalCost: totalCost,
          pct: 1,
        });
      }
      return list;
    }

    // B. If dividendsData is an array of dividend objects (from keyData.outgoings.dividends)
    if (Array.isArray(dividendsData)) {
      const targetYear = targetDate.getFullYear();
      const targetMonth = targetDate.getMonth();
      let foundY = -1;
      let foundC = -1;

      if (headersObj) {
        for (const y of getSortedYearNums_(headersObj)) {
          const hList = headersObj[y] || [];
          for (let c = 0; c < hList.length; c++) {
            const hd = DeepDiveEngine.parseHeaderDate(hList[c]);
            if (hd && hd.getFullYear() === targetYear && hd.getMonth() === targetMonth) {
              foundY = y;
              foundC = c;
              break;
            }
          }
          if (foundY !== -1) break;
        }
      }

      if (foundY === -1) {
        foundY = 1;
        foundC = targetMonth;
      }

      dividendsData.forEach((d) => {
        let delPct = 0.5; // default 50%
        if (d.deliveryPct !== undefined && String(d.deliveryPct).trim() !== "") {
          delPct = parseMoney(d.deliveryPct);
          if (String(d.deliveryPct).includes("%")) delPct = delPct / 100;
          else if (delPct > 1) delPct = delPct / 100;
        }
        const applicablePct = isDelivery ? delPct : 1 - delPct;
        if (applicablePct <= 0.001) return;

        const allocs = d.rawAllocations?.[foundY] || d.allocations?.[foundY] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
        const rawAmt = parseMoney(allocs[foundC] || 0);
        const amt = Math.round(rawAmt * applicablePct * 100) / 100;
        if (Math.abs(amt) > 0.01) {
          list.push({
            name: d.name || d.label || "Dividends as salary",
            amount: amt,
            totalCost: rawAmt,
            pct: applicablePct,
          });
        }
      });
    }

    return list;
  },
};

export const CashDeepDiveEngine = {
  parseSafeDate(dateStr) {
    if (!dateStr) return null;
    if (typeof dateStr === "string") {
      if (dateStr.match(/^\d{4}-\d{2}-\d{2}/)) {
        const parts = dateStr.split("-");
        return { y: parseInt(parts[0], 10), m: parseInt(parts[1], 10) - 1, d: parseInt(parts[2], 10) };
      }
      const ukMatch = dateStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
      if (ukMatch) {
        return { y: parseInt(ukMatch[3], 10), m: parseInt(ukMatch[2], 10) - 1, d: parseInt(ukMatch[1], 10) };
      }
    }
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return null;
    return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() };
  },

  parsePayDate(str) {
    if (!str) return null;
    const s = String(str).trim();
    const monMatch = s.match(/^(\d{1,2})[\s\-\/]([a-zA-Z]{3})[\s\-\/](\d{2,4})$/);
    if (monMatch) {
      const day = parseInt(monMatch[1], 10);
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const month = months[monMatch[2].toLowerCase()];
      let year = parseInt(monMatch[3], 10);
      if (year < 100) year += 2000;
      if (month !== undefined && !isNaN(year) && !isNaN(day)) {
        return new Date(year, month, day);
      }
    }
    const isoMatch = s.match(/^(\d{4})[\s\-\/](\d{1,2})[\s\-\/](\d{1,2})$/);
    if (isoMatch) {
      return new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
    }
    const ukMatch = s.match(/^(\d{1,2})[\/](\d{1,2})[\/](\d{2,4})$/);
    if (ukMatch) {
      let year = parseInt(ukMatch[3], 10);
      if (year < 100) year += 2000;
      return new Date(year, parseInt(ukMatch[2], 10) - 1, parseInt(ukMatch[1], 10));
    }
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  },

  parseSafeDays(daysVal) {
    if (!daysVal && daysVal !== 0) return 0;
    if (typeof daysVal === "number") return daysVal;
    const str = String(daysVal);
    const n = parseInt(str, 10);
    return isNaN(n) ? 0 : n;
  },

  getInvoicesSentCash(allJobs, targetDate, vatRate = 0.2) {
    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();
    const results = { confirmed: [], pipeline: [] };
    if (!allJobs) return results;

    const cleanInvoiceRef = (rawRef, isRet) => {
      if (!rawRef) return "";
      const s = String(rawRef).trim();
      const lower = s.toLowerCase();
      if (
        lower.startsWith("place") ||
        lower.startsWith("placeholder") ||
        lower.startsWith("tbd") ||
        lower === "—" ||
        lower === "-"
      ) {
        return "";
      }
      if (isRet && /^invoice\s*\d+$/i.test(lower)) {
        return "";
      }
      if (/^retainer\s*month\s*\d+$/i.test(lower)) {
        return "";
      }
      return s;
    };

    const getJobCanonicalInvoices = (job) => {
      if (Array.isArray(job.invoices) && job.invoices.length > 0) {
        return job.invoices;
      }
      const list = [];
      for (let i = 1; ; i++) {
        const amt = job[`inv${i}Amount`];
        const sDate = job[`inv${i}SendDate`];
        const ref = job[`inv${i}Ref`];
        const status = job[`inv${i}Status`];
        const isChild = job[`inv${i}IsChild`];
        if (amt === undefined && sDate === undefined && ref === undefined && i > 500) break;
        if (amt || sDate || ref || status) {
          list.push({ amount: amt, sendDate: sDate, recDate: job[`inv${i}RecDate`], ref, status, isChild });
        }
      }
      return list;
    };

    allJobs.forEach((job) => {
      const isRetainer = String(job.projectRetainer || "").toLowerCase().includes("retainer");
      const jobInvs = getJobCanonicalInvoices(job);
      const hasMultipleInvoices = jobInvs.length > 1 || !!job.inv2Amount || !!job.inv3Amount || !!job.inv2SendDate || !!job.inv3SendDate;
      const currentVatRate = job.vat === "Yes" ? vatRate : 0;

      let likelihood = 1;
      if (String(job.type || "").toLowerCase() === "pipeline") {
        if (typeof job.likelihoodNum === "number" && !isNaN(job.likelihoodNum)) {
          likelihood = job.likelihoodNum;
        } else {
          likelihood = parseLikelihood(job.likelihood, 0.5);
        }
      }

      const hasChildRows = !!(
        job.hasChildRows ||
        (job.childRowNumbers && job.childRowNumbers.length > 0) ||
        jobInvs.some((inv) => inv.isChild || inv.childRowNum)
      );
      const hasChildInvoice = !!(
        job.inv1IsChild ||
        job.inv2IsChild ||
        job.inv3IsChild ||
        jobInvs.some((inv) => inv.isChild || inv.childRowNum)
      );
      const parentHasNoInvoice = job.parentHasInvoice === false;
      const isRecurringRetainer = isRetainer && !job.isVariableRetainer && !hasMultipleInvoices && !hasChildInvoice && !hasChildRows && !parentHasNoInvoice;

      if (isRecurringRetainer) {
        const firstInv = jobInvs[0] || {};
        const amountRaw = job.inv1Amount || firstInv.amount || job.revenue;
        const parsedSend = this.parseSafeDate(job.inv1SendDate || firstInv.sendDate || job.inv1RecDate || firstInv.recDate || job.startDate);
        const parsedStart = this.parseSafeDate(job.adjStartDate || job.startDate);
        const parsedEnd = this.parseSafeDate(job.adjEndDate || job.endDate);

        if (amountRaw && parsedSend && parsedStart && parsedEnd) {
          const amountExVat = parseMoney(amountRaw) * likelihood;
          if (Math.abs(amountExVat) < 0.01) return;

          const startDate = new Date(parsedStart.y, parsedStart.m, 1);
          const endDate = new Date(parsedEnd.y, parsedEnd.m, 1);
          const status = job.inv1Status || firstInv.status || "";
          const ref = cleanInvoiceRef(job.inv1Ref || firstInv.ref, true);

          let currDate = new Date(startDate.getTime());
          let monthCount = 1;

          while (currDate <= endDate) {
            const daysInMonth = new Date(currDate.getFullYear(), currDate.getMonth() + 1, 0).getDate();
            const clampedDay = Math.min(parsedSend.d || 1, daysInMonth);
            const simulatedSendDate = new Date(currDate.getFullYear(), currDate.getMonth(), clampedDay);

            if (simulatedSendDate.getFullYear() === targetYear && simulatedSendDate.getMonth() === targetMonth) {
              const vatAmount = amountExVat * currentVatRate;
              const totalAmount = amountExVat + vatAmount;

              const jobTarget = buildJobLinkTarget(job);
              const invData = {
                ...(jobTarget ? { jobTarget } : {}),
                client: formatClientNameDisplay(job.client),
                jobName: job.jobName,
                type: job.projectRetainer || "Retainer",
                ref: ref || "",
                amountExVat,
                vatAmount,
                totalAmount,
                sendDate: simulatedSendDate,
                status: String(job.type || "").toLowerCase() === "pipeline" ? "" : status,
              };

              if (String(job.type || "").toLowerCase() === "pipeline") results.pipeline.push(invData);
              else results.confirmed.push(invData);
            }
            currDate.setMonth(currDate.getMonth() + 1);
            monthCount++;
          }
        }
      } else {
        for (const inv of jobInvs) {
          const amountRaw = inv.amount;
          if (!amountRaw) continue;

          const amountExVat = parseMoney(amountRaw) * likelihood;
          if (Math.abs(amountExVat) < 0.01) continue;

          const parsedSend = this.parseSafeDate(inv.sendDate);
          if (!parsedSend) continue;

          const sendDate = new Date(parsedSend.y, parsedSend.m, parsedSend.d);

          if (sendDate.getFullYear() === targetYear && sendDate.getMonth() === targetMonth) {
            const vatAmount = amountExVat * currentVatRate;
            const totalAmount = amountExVat + vatAmount;
            let ref = cleanInvoiceRef(inv.ref, isRetainer);
            const statusVal = String(job.type || "").toLowerCase() === "pipeline" ? "" : (inv.status || "");
            if (statusVal.toLowerCase().includes("balance") && ref && !ref.toLowerCase().includes("bal")) {
              ref = `${ref} (balance)`;
            } else if (statusVal.toLowerCase().includes("part") && ref && !ref.toLowerCase().includes("part")) {
              ref = `${ref} (part payment)`;
            }

            const jobTarget = buildJobLinkTarget(job);
            const invData = {
              ...(jobTarget ? { jobTarget } : {}),
              client: formatClientNameDisplay(job.client),
              jobName: job.jobName,
              type: job.projectRetainer || "Project",
              ref: ref || "",
              amountExVat,
              vatAmount,
              totalAmount,
              sendDate,
              status: statusVal,
            };

            if (String(job.type || "").toLowerCase() === "pipeline") results.pipeline.push(invData);
            else results.confirmed.push(invData);
          }
        }
      }
    });

    results.confirmed.sort((a, b) => a.sendDate - b.sendDate);
    results.pipeline.sort((a, b) => a.sendDate - b.sendDate);
    return results;
  },

  getJobCash(allJobs, targetDate, type, vatRate = 0.2, isPassThrough = false) {
    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();
    const results = [];
    if (!allJobs) return results;

    const isPipelineType = type === "cashPipeInc" || type === "pipeCash" || type === "cashPipeInflow";
    const isDirCash = type === "cashDirCosts" || type.includes("dirCash");
    const isDirExcl = type === "dirCash_excl" || type === "cashDirCostsExcl";
    const isConfOnly = type === "cashConfInc" || type === "confCash" || type === "cashConfInflow" || isDirExcl;

    const getJobCashItems = (j) => {
      if (isDirCash) {
        if (Array.isArray(j.directExpenses) && j.directExpenses.length > 0) return j.directExpenses;
        const items = [];
        for (let s = 1; ; s++) {
          const amt = j[`dirInv${s}Amount`];
          if (amt === undefined && j[`dirInv${s}SendDate`] === undefined && j[`dirInv${s}Desc`] === undefined && s > 500) break;
          if (amt || j[`dirInv${s}SendDate`] || j[`dirInv${s}Desc`] || j[`dirInv${s}Ref`]) {
            items.push({
              amount: amt,
              vat: j[`dirInv${s}Vat`],
              sendDate: j[`dirInv${s}SendDate`],
              recDate: j[`dirInv${s}RecDate`],
              days: j[`dirInv${s}Days`],
              desc: j[`dirInv${s}Desc`],
              ref: j[`dirInv${s}Ref`],
              appId: j[`dirInv${s}AppId`] || j[`dirInv${s}Id`],
              status: j[`dirInv${s}Status`],
              isChild: j[`dirInv${s}IsChild`],
            });
          }
        }
        return items;
      }
      if (Array.isArray(j.invoices) && j.invoices.length > 0) return j.invoices;
      const items = [];
      for (let s = 1; ; s++) {
        const amt = j[`inv${s}Amount`];
        if (amt === undefined && j[`inv${s}SendDate`] === undefined && j[`inv${s}Ref`] === undefined && s > 500) break;
        if (amt || j[`inv${s}SendDate`] || j[`inv${s}Ref`]) {
          items.push({
            amount: amt,
            sendDate: j[`inv${s}SendDate`],
            recDate: j[`inv${s}RecDate`],
            days: j[`inv${s}Days`],
            desc: j[`inv${s}Desc`],
            ref: j[`inv${s}Ref`],
            status: j[`inv${s}Status`],
            isChild: j[`inv${s}IsChild`],
          });
        }
      }
      return items;
    };

    // Build multi-occurrence reference map to detect part-payments across slots/jobs
    const refCounts = new Map();
    allJobs.forEach((j) => {
      const isJP = String(j.type || "").toLowerCase() === "pipeline";
      if (isConfOnly && isJP) return;
      if (isPipelineType && !isJP) return;

      for (const item of getJobCashItems(j)) {
        const rawRef = item?.ref || (isDirCash ? (item?.appId || item?.desc || item?.description) : null);
        if (rawRef && String(rawRef).trim()) {
          const k = String(rawRef).trim().toUpperCase();
          if (k && !k.includes("MANUAL-") && !k.includes("PLACE-")) {
            refCounts.set(k, (refCounts.get(k) || 0) + 1);
          }
        }
      }
    });

    allJobs.forEach((job) => {
      const isJobPipeline = String(job.type || "").toLowerCase() === "pipeline";
      if (isConfOnly && isJobPipeline) return;
      if (isPipelineType && !isJobPipeline) return;

      let likelihood = 1;
      if (isJobPipeline) {
        if (typeof job.likelihoodNum === "number" && !isNaN(job.likelihoodNum)) {
          likelihood = job.likelihoodNum;
        } else {
          likelihood = parseLikelihood(job.likelihood, 0.5);
        }
      }

      const cashItems = getJobCashItems(job);
      const isRetainer = String(job.projectRetainer || "").toLowerCase().includes("retainer");
      const hasMultipleInvoices = cashItems.length > 1 || !!job.inv2Amount || !!job.inv3Amount || !!job.inv2SendDate || !!job.inv3SendDate;
      const vatMultiplier = job.vat === "Yes" ? (1 + vatRate) : 1;
      const prefix = isDirCash ? "dirInv" : "inv";

      // A retainer recurs monthly IF AND ONLY IF it is on the parent row and does NOT have child-row / milestone invoices
      const hasChildRows = !!(
        job.hasChildRows ||
        (job.childRowNumbers && job.childRowNumbers.length > 0) ||
        (job.invoices && job.invoices.some((inv) => inv.isChild || inv.childRowNum)) ||
        (job.directExpenses && job.directExpenses.some((exp) => exp.isChild || exp.childRowNum))
      );
      const hasChildInvoice = !!(
        job[`${prefix}1IsChild`] ||
        job[`${prefix}2IsChild`] ||
        job[`${prefix}3IsChild`] ||
        (Array.isArray(job.invoices) && job.invoices.some((inv) => inv.isChild || inv.childRowNum)) ||
        (Array.isArray(job.directExpenses) && job.directExpenses.some((exp) => exp.isChild || exp.childRowNum)) ||
        (isDirCash && cashItems.some((item) => item.isChild || item.childRowNum))
      );
      const parentHasNoInvoice = job.parentHasInvoice === false;
      const isRecurringRetainer = isRetainer && !job.isVariableRetainer && !hasMultipleInvoices && cashItems.length === 1 && !hasChildInvoice && !hasChildRows && !parentHasNoInvoice;

      if (isRecurringRetainer) {
        const amountRaw = isDirCash ? cashItems[0]?.amount : (job[`${prefix}1Amount`] || job.revenue);
        const parsedSend = this.parseSafeDate(job[`${prefix}1SendDate`] || job[`${prefix}1RecDate`] || job.startDate);
        const parsedStart = this.parseSafeDate(job.adjStartDate || job.startDate);
        const parsedEnd = this.parseSafeDate(job.adjEndDate || job.endDate);

        if (amountRaw && parsedStart && parsedEnd) {
          const multiplier = isDirCash ? (job[`dirInv1Vat`] === "Yes" ? (1 + vatRate) : 1) : vatMultiplier;
          let amount = parseMoney(amountRaw) * multiplier * likelihood;
          if (isDirCash) amount = -Math.abs(amount);

          if (Math.abs(amount) < 0.01) return;

          const daysToPay = this.parseSafeDays(job[`${prefix}1Days`] !== undefined && String(job[`${prefix}1Days`]).trim() !== "" ? job[`${prefix}1Days`] : "30");
          const status = job[`${prefix}1Status`] || "";
          const ref = job[`${prefix}1Ref`] || "";

          // First payment date in Google Sheets PipeCalcs / ConfCalcs:
          // FS = SendDate + DaysToPay (matching jobVectors.js)
          const sendAnchor = parsedSend || parsedStart;
          const sendD = sendAnchor.d !== undefined ? sendAnchor.d : sendAnchor.getDate();
          const sendM = sendAnchor.m !== undefined ? sendAnchor.m : sendAnchor.getMonth();
          const sendY = sendAnchor.y !== undefined ? sendAnchor.y : sendAnchor.getFullYear();

          const firstPay = new Date(sendY, sendM, sendD + daysToPay);
          const startPayY = firstPay.getFullYear();
          const startPayM = firstPay.getMonth();

          const startY = parsedStart.y !== undefined ? parsedStart.y : parsedStart.getFullYear();
          const startM = parsedStart.m !== undefined ? parsedStart.m : parsedStart.getMonth();
          const endY = parsedEnd.y !== undefined ? parsedEnd.y : parsedEnd.getFullYear();
          const endM = parsedEnd.m !== undefined ? parsedEnd.m : parsedEnd.getMonth();
          // Anchor recurring retainer count to contract duration [start..end], matching jobVectors.js esForRow (B02c-05)
          const totalMonths = (endY - startY) * 12 + (endM - startM) + 1;

          for (let m = 0; m < totalMonths; m++) {
            const currentPayMonth = startPayM + m;
            const payYear = startPayY + Math.floor(currentPayMonth / 12);
            const payMonth = currentPayMonth % 12;

            if (payYear === targetYear && payMonth === targetMonth) {
              const monthCount = m + 1;
              const desc = isDirCash
                ? `Direct cost (Month ${monthCount})`
                : (ref ? `${ref} (Month ${monthCount})` : `Retainer Month ${monthCount}`);
              const jobClientDisp = formatClientNameDisplay(job.client);
              const jobTarget = buildJobLinkTarget(job);
              results.push({
                jobKey: String(job.jobUuid || job.id || `${jobClientDisp}|${job.jobName || ""}|${job.rowNumber || ""}`),
                ...(jobTarget ? { jobTarget } : {}),
                client: jobClientDisp,
                name: job.jobName,
                desc: isPipelineType ? "" : desc,
                amount: Math.round(amount * 100) / 100,
                payDate: new Date(payYear, payMonth, Math.min(sendD, 28)),
                status: isPipelineType ? "" : status,
                isPipeline: isPipelineType,
                type: job.projectRetainer || "Retainer",
                jobType: "Retainer",
                productLine: String(job.productLine || "").trim(),
                leadSource: String(job.leadSource || "").trim(),
                likelihood: isJobPipeline ? (job.likelihood || "50%") : "100%",
              });
            }
          }
        }
      } else {
        for (let idx = 0; idx < cashItems.length; idx++) {
          const item = cashItems[idx];
          const i = idx + 1;
          const amountRaw = item?.amount;
          if (!amountRaw) continue;

          const rawBaseAmount = parseMoney(amountRaw) * likelihood;
          const itemVatYes = isDirCash ? item?.vat === "Yes" : job.vat === "Yes";
          const multiplier = isDirCash ? (itemVatYes ? (1 + vatRate) : 1) : vatMultiplier;
          let amount = rawBaseAmount * multiplier;
          if (isDirCash) amount = -Math.abs(amount);

          if (Math.abs(amount) < 0.01) continue;

          const parsedSend = this.parseSafeDate(item?.sendDate || item?.recDate || item?.date);
          if (!parsedSend) continue;

          const daysToPay = this.parseSafeDays(item?.days ?? item?.daysToPay);
          const basePayDate = new Date(parsedSend.y, parsedSend.m, parsedSend.d + daysToPay);
          const itemTranches = Array.isArray(item?.paymentTranches) && item.paymentTranches.length >= 2
            ? [...item.paymentTranches].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
            : null;
          const legList = itemTranches
            ? itemTranches.map((tr, ti) => {
                const effYmd = resolveEffectiveTrancheDateYmd(tr);
                const parsedLeg = effYmd ? this.parseSafeDate(effYmd) : null;
                const legDate = parsedLeg ? new Date(parsedLeg.y, parsedLeg.m, parsedLeg.d) : basePayDate;
                const legBase = (Number(tr.amount_net) || 0) * likelihood;
                const legGross = isDirCash ? -Math.abs(legBase * multiplier) : legBase * multiplier;
                return {
                  payDate: legDate,
                  amount: legGross,
                  rawBaseAmount: legBase,
                  statusVal: isPipelineType ? "" : (tr.status || item?.status || "Part-paid"),
                  isTrancheLeg: true,
                  trancheIdx: ti,
                };
              })
            : [{ payDate: basePayDate, amount, rawBaseAmount, statusVal: isPipelineType ? "" : (item?.status || ""), isTrancheLeg: false, trancheIdx: 0 }];

          for (const leg of legList) {
            const payDate = leg.payDate;
            if (payDate.getFullYear() === targetYear && payDate.getMonth() === targetMonth) {
              const defaultDesc = isDirCash ? `Direct cost ${i}` : `Invoice ${i}`;
              const rawDescBeforeSuffix = item?.description || item?.desc || item?.ref || "";
              const vendorInfo = isDirCash ? extractDirectCostVendorInfo(item, isPassThrough) : null;
              let actualDesc = rawDescBeforeSuffix || defaultDesc;
              const statusVal = leg.statusVal;

              const rawRefKey = String(item?.ref || (isDirCash ? (item?.appId || item?.desc || item?.description) : "") || "").trim().toUpperCase();
              const isSplitTranche = leg.isTrancheLeg || (rawRefKey && (refCounts.get(rawRefKey) || 0) > 1) ||
                statusVal.toLowerCase().includes("part") ||
                statusVal.toLowerCase().includes("balance");

              if (statusVal.toLowerCase().includes("balance") && !actualDesc.toLowerCase().includes("bal")) {
                actualDesc = `${actualDesc} (balance)`;
              } else if (isSplitTranche && !actualDesc.toLowerCase().includes("part") && !actualDesc.toLowerCase().includes("bal")) {
                actualDesc = `${actualDesc} (part payment)`;
              }
              const jobClientDisp = formatClientNameDisplay(job.client);
              const jobLabel = job.jobName ? `${jobClientDisp} – ${job.jobName}` : jobClientDisp;
              const grossRounded = Math.round(leg.amount * 100) / 100;
              const netRounded = Math.round(-Math.abs(leg.rawBaseAmount) * 100) / 100;
              const vatRounded = itemVatYes ? Math.round((grossRounded - netRounded) * 100) / 100 : 0;
              const jobTarget = buildJobLinkTarget(job);
              results.push({
                jobKey: String(job.jobUuid || job.id || `${jobClientDisp}|${job.jobName || ""}|${job.rowNumber || ""}`),
                ...(jobTarget ? { jobTarget } : {}),
                client: jobClientDisp,
                name: job.jobName,
                desc: isPipelineType ? "" : actualDesc,
                ...(isDirCash
                  ? {
                      isDirectCost: true,
                      vendor: vendorInfo ? vendorInfo.vendor : (job.jobName || ""),
                      isVendorTbc: vendorInfo ? vendorInfo.isVendorTbc : false,
                      isPassThrough: vendorInfo ? vendorInfo.isPassThrough : Boolean(isPassThrough),
                      billDesc: isPipelineType ? "" : (vendorInfo?.billDesc || ""),
                      jobClient: jobClientDisp,
                      jobName: job.jobName || "",
                      jobLabel,
                      amountNet: netRounded,
                      vatAmount: vatRounded,
                      grossAmount: grossRounded,
                      vatSetting: itemVatYes ? "Yes" : "No",
                      recDate: item?.recDate || item?.sendDate || item?.date || "",
                      payDateStr: DeepDiveEngine.formatShortDate(payDate),
                      jobStatus: isJobPipeline ? "pipeline" : "confirmed",
                    }
                  : {}),
                amount: grossRounded,
                payDate,
                status: statusVal,
                isPipeline: isPipelineType,
                isPartPayment: isSplitTranche,
                type: job.projectRetainer || "Project",
                jobType: isRetainer ? "Retainer" : "Project",
                productLine: String(job.productLine || "").trim(),
                leadSource: String(job.leadSource || "").trim(),
                likelihood: isJobPipeline ? (job.likelihood || "50%") : "100%",
              });
            }
          }
          continue;
        }
      }
    });

    results.sort((a, b) => {
      const dateDiff = a.payDate - b.payDate;
      if (dateDiff !== 0) return dateDiff;
      if (a.isDirectCost && b.isDirectCost) {
        return String(a.vendor || "").localeCompare(String(b.vendor || ""), undefined, { sensitivity: "base" });
      }
      return 0;
    });
    return results;
  },

  getSalariesCash(targetDate, salariesData, keyData = null) {
    const results = [];
    if (!salariesData || !salariesData.deepDive || !salariesData.monthHeaders) return results;

    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();

    let colIdx = -1;
    for (let i = 11; i < salariesData.monthHeaders.length; i += 7) {
      let hd = DeepDiveEngine.parseHeaderDate(salariesData.monthHeaders[i]);
      if (hd && hd.getFullYear() === targetYear && hd.getMonth() === targetMonth) {
        colIdx = i;
        break;
      }
    }
    if (colIdx === -1) return results;

    const targetCol = colIdx;
    if (!salariesData.deepDive[56]) return results;

    const rawNet = salariesData.deepDive[56][targetCol];
    const rawHmrc = salariesData.deepDive[57][targetCol];
    const rawPension = salariesData.deepDive[58][targetCol];

    const netPayroll = -Math.abs(parseMoney(rawNet));
    const hmrc = -Math.abs(parseMoney(rawHmrc));
    const pension = -Math.abs(parseMoney(rawPension));

    if (Math.abs(netPayroll) > 0.01) results.push({ name: "Net Payroll", amount: netPayroll });
    if (Math.abs(hmrc) > 0.01) results.push({ name: "HMRC (PAYE & NICs)", amount: hmrc });
    if (Math.abs(pension) > 0.01) results.push({ name: "Pension", amount: pension });

    if (keyData?.outgoingsMeta?.profitShareCash && keyData?.outgoings?.headers) {
      const ymMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData.outgoings.headers);
      const hit = ymMap.get(`${targetYear}-${targetMonth}`);
      if (hit) {
        const psCash = parseMoney(keyData.outgoingsMeta.profitShareCash?.[hit.y - 1]?.[hit.c] || 0);
        if (Math.abs(psCash) >= 0.01) {
          results.push({ name: "Profit share payment", amount: -psCash });
        }
      }
    }

    return results;
  },

  _headerYmCache: new WeakMap(),

  getOutgoingsHeaderYmMap(headersObj) {
    if (!headersObj || typeof headersObj !== "object") return new Map();
    const cached = this._headerYmCache.get(headersObj);
    if (cached) return cached;
    const map = new Map();
    for (const y of getSortedYearNums_(headersObj)) {
      const hdrs = headersObj[y] || [];
      for (let c = 0; c < hdrs.length; c++) {
        const hd = DeepDiveEngine.parseHeaderDate(hdrs[c]);
        if (hd) {
          const k = `${hd.getFullYear()}-${hd.getMonth()}`;
          if (!map.has(k)) map.set(k, { y, c });
        }
      }
    }
    this._headerYmCache.set(headersObj, map);
    return map;
  },

  getOutgoingsCash(targetDate, type, keyData, vatRate = 0.2) {
    const results = [];
    if (!keyData || !keyData.outgoings) return results;

    const isContractor = type.includes("conCash") || type === "cashContractors";
    const contractorSource = String(
      keyData?.outgoingsMeta?.contractorSource || keyData?.outgoings?.contractorSource || ""
    ).toLowerCase();
    const isNotesMode = contractorSource.includes("notes");

    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();

    // In Notes metadata mode, contractor payments are driven by transaction {Pay date} across the OutgNotes grid
    if (isContractor && isNotesMode) {
      const allTx = keyData?.outgoings?.contractorTransactions || keyData?.outgoingsMeta?.contractorTransactions || [];

      const appIdCounts = new Map();
      allTx.forEach((tx) => {
        if (tx.appId) {
          const cleanId = String(tx.appId).trim().replace(/-bal$|-P1$/i, "");
          if (cleanId && !cleanId.startsWith("PLACE-") && !cleanId.startsWith("MANUAL-")) {
            appIdCounts.set(cleanId, (appIdCounts.get(cleanId) || 0) + 1);
          }
        }
      });

      allTx.forEach((tx) => {
        const pd = CashDeepDiveEngine.parsePayDate(tx.payDate);
        if (pd && pd.getFullYear() === targetYear && pd.getMonth() === targetMonth) {
          const rawAmt = -Math.abs(tx.grossAmount || tx.amount || 0);
          const netAmt = -Math.abs(tx.netAmount || tx.amountNet || 0);
          const vatAmt = tx.vatAmount > 0 || tx.vatSetting === "Yes" ? -Math.abs(tx.vatAmount || 0) : 0;

          const norm = normalizeContractorCashTransaction(tx);
          const cleanId = String(tx.appId || "").trim().replace(/-bal$|-P1$/i, "");
          const rawStatus = String(tx.status || "").toLowerCase();
          const isSplit = (cleanId && (appIdCounts.get(cleanId) || 0) > 1) ||
            rawStatus.includes("part") ||
            rawStatus.includes("balance") ||
            norm.rawDesc.toLowerCase().includes("part payment") ||
            norm.rawDesc.toLowerCase().includes("(balance)");

          let displayDesc = norm.itemDesc;
          if (rawStatus.includes("balance") && !displayDesc.toLowerCase().includes("bal")) {
            displayDesc = displayDesc ? `${displayDesc} (balance)` : "Balance payment";
          } else if (isSplit && !displayDesc.toLowerCase().includes("part") && !displayDesc.toLowerCase().includes("bal")) {
            displayDesc = displayDesc ? `${displayDesc} (part payment)` : "Part payment";
          }

          results.push({
            appId: tx.appId || "",
            contractorKey: tx.contractorKey || norm.contractorKey,
            vendor: norm.vendor,
            client: norm.vendor,
            name: norm.vendor,
            desc: displayDesc,
            itemDesc: displayDesc,
            rawDesc: norm.rawDesc,
            isPlaceholder: norm.isPlaceholder,
            amountNet: netAmt,
            vatAmount: vatAmt,
            grossAmount: rawAmt,
            amount: rawAmt,
            vatSetting: tx.vatSetting || "No",
            status: tx.status || "",
            isPartPayment: isSplit,
            isMakingUpCosRow: norm.isMakingUpCosRow,
            recDate: tx.recDate || "",
            payDate: tx.payDate || "",
            payDateStr: DeepDiveEngine.formatShortDate(tx.payDate),
            rowNumber: tx.rowNumber || null,
          });
        }
      });

      let filteredResults = results;
      if (type === "conCash_excl" && keyData?.outgoingsMeta && results.some((r) => r.isMakingUpCosRow)) {
        let foundY = -1;
        let foundC = -1;
        const headersObj = keyData.outgoings.headers || {};
        const headerYmMap = this.getOutgoingsHeaderYmMap(headersObj);
        const hitYm = headerYmMap.get(`${targetYear}-${targetMonth}`);
        if (hitYm) {
          foundY = hitYm.y;
          foundC = hitYm.c;
        }
        if (foundY === -1) {
          const curY = keyData.outgoings.currentYear || 2;
          const todayYear = new Date().getFullYear();
          foundY = Math.min(3, Math.max(1, curY + (targetYear - todayYear)));
          foundC = targetMonth;
        }

        const payTiming = String(keyData.outgoingsMeta.makingUpCosTiming || "Curr").trim().toLowerCase();
        const pay111Next = payTiming === "next";
        const vatStatus = keyData.outgoingsMeta.makingUpCosVat || "";
        const vatMult111 = vatStatus === "Yes" ? 1 + vatRate : 1;

        let colToRead = foundC;
        let yearToRead = foundY;
        if (pay111Next) {
          if (foundC === 0) {
            yearToRead = foundY - 1;
            colToRead = 11;
          } else {
            colToRead = foundC - 1;
          }
        }

        const mIdx = colToRead;
        const yArrIdx = yearToRead - 1;
        const isFirstMonthNext = foundY === 1 && foundC === 0 && pay111Next;
        if (!isFirstMonthNext && yArrIdx >= 0) {
          const baseVal = parseMoney(keyData.outgoingsMeta.makingUpCosBase?.[yArrIdx]?.[mIdx] || 0);
          const confVal = parseMoney(keyData.outgoingsMeta.makingUpCosBaseConf?.[yArrIdx]?.[mIdx] || 0);
          const diffNetRaw = baseVal - confVal;
          const adjGross111 = Math.round(diffNetRaw * vatMult111 * 100) / 100;
          if (Math.abs(adjGross111) >= 0.01) {
            let remainingGross = adjGross111;
            let remainingNet = Math.round(diffNetRaw * 100) / 100;

            const row111Indices = results
              .map((item, idx) => (item.isMakingUpCosRow ? idx : -1))
              .filter((idx) => idx >= 0)
              .sort((ia, ib) => {
                const aPlace = String(results[ia].appId || "").startsWith("PLACE-") || String(results[ia].rawDesc || "").includes("Placeholder Entry") ? 0 : 1;
                const bPlace = String(results[ib].appId || "").startsWith("PLACE-") || String(results[ib].rawDesc || "").includes("Placeholder Entry") ? 0 : 1;
                return aPlace - bPlace;
              });

            row111Indices.forEach((idx) => {
              const item = results[idx];
              if (Math.abs(remainingGross) < 0.01) return;
              const maxAbsReduce = item.amount < 0 ? Math.abs(item.amount) : Infinity;
              const appliedGross = remainingGross > 0
                ? Math.min(remainingGross, maxAbsReduce)
                : remainingGross;
              const nextGross = Math.round((item.amount + appliedGross) * 100) / 100;
              const maxAbsNetReduce = item.amountNet < 0 ? Math.abs(item.amountNet) : Infinity;
              const appliedNet = remainingNet > 0
                ? Math.min(remainingNet, maxAbsNetReduce)
                : remainingNet;
              const nextNet = Math.round((item.amountNet + appliedNet) * 100) / 100;
              const hasVat = item.vatSetting === "Yes" || Math.abs(item.vatAmount) > 0;
              const nextVat = hasVat ? Math.round((nextGross - nextNet) * 100) / 100 : 0;

              item.amount = nextGross;
              item.grossAmount = nextGross;
              item.amountNet = nextNet;
              item.vatAmount = nextVat;

              remainingGross = Math.round((remainingGross - appliedGross) * 100) / 100;
              remainingNet = Math.round((remainingNet - appliedNet) * 100) / 100;
            });

            filteredResults = results.filter((item) => !item.isMakingUpCosRow || Math.abs(item.amount) >= 0.01);
          }
        }
      }

      filteredResults.forEach((item) => {
        delete item.isMakingUpCosRow;
      });

      // Sort by payDate ascending, then vendor name
      filteredResults.sort((a, b) => {
        const da = CashDeepDiveEngine.parsePayDate(a.payDate);
        const db = CashDeepDiveEngine.parsePayDate(b.payDate);
        const ta = da ? da.getTime() : 0;
        const tb = db ? db.getTime() : 0;
        if (ta !== tb) return ta - tb;
        return String(a.vendor || "").localeCompare(String(b.vendor || ""));
      });

      return filteredResults;
    }

    // Strict Transaction Extraction for Other Expenses (expCash / cashOutgoings)
    if (!isContractor) {
      const targetTabName = `${String(targetYear).slice(-2)}${String(targetMonth + 1).padStart(2, "0")}`;
      const reconEntry = keyData.outgoings?.reconMonths?.[targetTabName];
      const hasReconConfig = Boolean(
        keyData.outgoings?.reconMonths && Object.keys(keyData.outgoings.reconMonths).length > 0
      );

      // When Recon Sheet is configured for this client, a month is ONLY finalized/reconciled
      // if its tab exists AND CR2 is checked. If no tab exists or CR2 is unchecked, this is
      // an unfinalized forecast month: return modeled forecast allocations with no transaction breakdown.
      if (hasReconConfig && (!reconEntry || !reconEntry.isReconciled)) {
        // Fall through directly to modeled forecast allocations below
      } else {
        // Month is reconciled (or client has no Recon Sheet):
        // Gather all overhead bills from Row 300 across all months (used for authentic accounting category matching)
        const allOverheadTxns = [];
        const txnsByMonth = keyData.outgoings?.transactionsByMonth || {};
        for (const y of getSortedYearNums_(txnsByMonth)) {
          const yList = txnsByMonth[y] || [];
          for (let c = 0; c < yList.length; c++) {
            const mList = yList[c] || [];
            if (Array.isArray(mList)) {
              mList.forEach((t) => allOverheadTxns.push(t));
            }
          }
        }

        const normCat = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
        const allOutgoingsExpenses = keyData.outgoings?.expenses || [];
        const knownExpMap = new Map();
        allOutgoingsExpenses.forEach((e) => {
          const eLower = e.name ? e.name.toLowerCase().trim() : "";
          if (
            e.name &&
            !eLower.includes("depreciation") &&
            eLower !== "hide" &&
            eLower !== "recharged expenses (forecast)" &&
            eLower !== "recharged expenses recovery"
          ) {
            knownExpMap.set(normCat(e.name), e.name);
          }
        });

        const resolveCategory = (rawCat) => {
          const nCat = normCat(rawCat);
          if (knownExpMap.has(nCat)) return knownExpMap.get(nCat);
          if (nCat.includes("travel - national") || nCat === "travel national") {
            return knownExpMap.get("travel - national") || knownExpMap.get("travel - uk") || knownExpMap.get("travel") || "Travel - National";
          }
          if (nCat.includes("it software and consumables") || nCat.includes("software and consumables") || nCat.includes("it software & consumables")) {
            return knownExpMap.get("it software and consumables") || knownExpMap.get("software & it subscriptions") || knownExpMap.get("it software and information") || "IT Software and Consumables";
          }
          const alphaCat = nCat.replace(/[^a-z0-9]/g, "");
          if (alphaCat) {
            for (const [k, v] of knownExpMap.entries()) {
              if (k.replace(/[^a-z0-9]/g, "") === alphaCat) {
                return v;
              }
            }
          }
          return rawCat || "General Expenses";
        };

        const bankOutgoings = reconEntry?.bankOutgoings || [];
        const liveReconUnrec = reconEntry?.unreconciledItems || [];
        const txnsToGroup = [];

        // When Recon Sheet provides bank outgoings, build the exact cash list from bank transactions
        // and match each against the accounting tool's bills to inherit the authentic category
        if (bankOutgoings.length > 0) {
          const STOP_WORDS = new Set([
            "limited", "direct", "spend", "payment", "payments", "invoice", "manual", "journal",
            "release", "prepayment", "subscription", "subscriptions", "reference", "monthly",
            "charge", "charges", "bank", "from", "with", "debit", "credit", "card", "account"
          ]);
          const stripAlnum = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          const getTokens = (s) =>
            String(s || "")
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
          const isGenericRef = (r) =>
            !r || r.length < 4 || /^(dd|deb|fpo|fpi|bgc|so|bp|chq|tfr|obp|bacs|fps|card|cash|p&l|manual journal|unrecon)$/i.test(r.trim());

          const supplierCategoryHistory = new Map();
          const tokenCategoryHistory = new Map();
          allOverheadTxns.forEach((x) => {
            const sNorm = stripAlnum(x.s);
            if (sNorm && x.c) {
              supplierCategoryHistory.set(sNorm.slice(0, 8), x.c);
              getTokens(x.s).forEach((tok) => {
                if (!tokenCategoryHistory.has(tok)) {
                  tokenCategoryHistory.set(tok, x.c);
                }
              });
            }
          });

          const matchesSupplier = (billSupplier, bankPayeeNorm, bankDescNorm, bankCombinedNorm, bankTokens) => {
            const xNorm = stripAlnum(billSupplier);
            if (!xNorm) return false;
            const xPrefix = xNorm.slice(0, 5);
            if (xPrefix.length >= 4) {
              if (
                (bankPayeeNorm && (bankPayeeNorm.includes(xPrefix) || xNorm.includes(bankPayeeNorm.slice(0, 5)))) ||
                (bankDescNorm && (bankDescNorm.includes(xPrefix) || xNorm.includes(bankDescNorm.slice(0, 5)))) ||
                (bankCombinedNorm && bankCombinedNorm.includes(xPrefix))
              ) {
                return true;
              }
            }
            const xTokens = getTokens(billSupplier);
            return xTokens.some((xt) => bankCombinedNorm.includes(xt) || bankTokens.includes(xt));
          };

          bankOutgoings.forEach((b) => {
            const bPayee = String(b.payee || "").trim();
            const bDesc = String(b.desc || "").trim();
            const bRef = String(b.ref || "").trim();
            const bPayeeNorm = stripAlnum(bPayee);
            const bDescNorm = stripAlnum(bDesc);
            const bCombinedNorm = stripAlnum(`${bPayee} ${bDesc}`);
            const bTokens = getTokens(`${bPayee} ${bDesc}`);
            const bDate = CashDeepDiveEngine.parsePayDate(b.d);
            let matchedCat = null;
            let matchedDesc = bPayee || bDesc;

            // 1. Credit card balance transfers / payments
            if (
              bCombinedNorm.includes("capitalontap") ||
              bCombinedNorm.includes("creditcard") ||
              bCombinedNorm.includes("transferto") ||
              bCombinedNorm.includes("barclaycard") ||
              bCombinedNorm.includes("mastercard") ||
              bCombinedNorm.includes("amex")
            ) {
              matchedCat = "Credit Card Settlement";
              matchedDesc = bPayee || bDesc;
            }

            // 2. Exact Reference + Gross Amount match against Row 300 accounting bills
            if (!matchedCat && !isGenericRef(bRef)) {
              const refLower = bRef.toLowerCase();
              const byRef = allOverheadTxns.find((x) => {
                const xr = String(x.r || "").trim().toLowerCase();
                return xr && !isGenericRef(xr) && (xr === refLower || xr.includes(refLower) || refLower.includes(xr)) && Math.abs((x.g || 0) - b.amount) < 0.05;
              });
              if (byRef) {
                matchedCat = byRef.c;
                matchedDesc = byRef.s || bPayee || bDesc;
              }
            }

            // 3. Direct bill match by exact gross amount + supplier/particulars match
            if (!matchedCat) {
              const directCandidates = allOverheadTxns.filter((x) => {
                const gMatch = Math.abs((x.g || 0) - b.amount) < 0.05;
                return gMatch && matchesSupplier(x.s, bPayeeNorm, bDescNorm, bCombinedNorm, bTokens);
              });
              if (directCandidates.length > 0) {
                let best = directCandidates[0];
                if (bDate && directCandidates.length > 1) {
                  best = directCandidates.slice().sort((a, c2) => {
                    const da = CashDeepDiveEngine.parsePayDate(a.p || a.d);
                    const dc = CashDeepDiveEngine.parsePayDate(c2.p || c2.d);
                    const diffA = da ? Math.abs(da.getTime() - bDate.getTime()) : Number.MAX_SAFE_INTEGER;
                    const diffC = dc ? Math.abs(dc.getTime() - bDate.getTime()) : Number.MAX_SAFE_INTEGER;
                    return diffA - diffC;
                  })[0];
                }
                matchedCat = best.c;
                matchedDesc = best.s || bPayee || bDesc;
              }
            }

            // 3b. Unique exact-amount + same paid-date (within ±5 days) match in Row 300
            if (!matchedCat && bDate) {
              const sameDateAmt = allOverheadTxns.filter((x) => {
                if (Math.abs((x.g || 0) - b.amount) >= 0.02) return false;
                const pd = CashDeepDiveEngine.parsePayDate(x.p || x.d);
                return pd && Math.abs(pd.getTime() - bDate.getTime()) <= 5 * 86400000;
              });
              const distinctCats = new Set(sameDateAmt.map((x) => x.c).filter(Boolean));
              if (distinctCats.size === 1 && sameDateAmt[0]) {
                matchedCat = sameDateAmt[0].c;
                matchedDesc = sameDateAmt[0].s || bPayee || bDesc;
              }
            }

            // 4. Authentic in-sheet category from Recon Sheet ONLY if it resolves to a known Outgoings category
            if (!matchedCat && b.sheetCategory && !/^(creditors|debtors|net pay|balance sheet|control)/i.test(b.sheetCategory)) {
              const resCat = resolveCategory(b.sheetCategory);
              if (resCat && resCat !== "General Expenses" && knownExpMap.has(normCat(resCat))) {
                matchedCat = resCat;
              }
            }

            // 5. Multi-bill batch payment match (bills with same supplier summing to bank amount)
            if (!matchedCat) {
              const sameSupplierBills = allOverheadTxns.filter((x) =>
                matchesSupplier(x.s, bPayeeNorm, bDescNorm, bCombinedNorm, bTokens)
              );
              const sum = sameSupplierBills.reduce((acc, x) => acc + (x.g || 0), 0);
              if (Math.abs(sum - b.amount) < 0.1 && sameSupplierBills.length > 0) {
                matchedCat = sameSupplierBills[0].c;
                matchedDesc = `${bPayee || bDesc} (${sameSupplierBills.length} bills)`;
              }
            }

            // 6. Supplier historical accounting category (prefix + token match + bank fee pattern)
            if (!matchedCat) {
              for (const [key, cat] of supplierCategoryHistory.entries()) {
                if (bCombinedNorm.includes(key)) {
                  matchedCat = cat;
                  break;
                }
              }
            }
            if (!matchedCat) {
              for (const tok of bTokens) {
                if (tokenCategoryHistory.has(tok)) {
                  matchedCat = tokenCategoryHistory.get(tok);
                  break;
                }
              }
            }
            if (!matchedCat && (/2\.75%\s*cd/i.test(`${bPayee} ${bDesc}`) || /bank\s*(fee|charge)/i.test(`${bPayee} ${bDesc}`))) {
              const bankFeeCat = knownExpMap.get("bank fees") || knownExpMap.get("bank charges");
              if (bankFeeCat) matchedCat = bankFeeCat;
            }

            // 7. Fallback
            if (!matchedCat) {
              matchedCat = "General Expenses";
            }

            // Check if this bank transaction matches an uncleared item from Recon RHS
            const matchedUnrec = liveReconUnrec.find((u) => {
              const amtMatch = Math.abs(u.g - Math.abs(b.amount)) < 0.05;
              const uNorm = stripAlnum(u.s);
              const payeeMatch = uNorm.length >= 4 && (bCombinedNorm.includes(uNorm.slice(0, 5)) || uNorm.includes(bPayeeNorm.slice(0, 5)));
              return amtMatch && payeeMatch;
            });

            const isUnreconciled = Boolean(matchedUnrec);
            const finalCat = (isUnreconciled && matchedUnrec.c) ? matchedUnrec.c : matchedCat;

            txnsToGroup.push({
              date: b.d || "",
              paidDate: b.d || "",
              supplier: matchedDesc || bPayee || bDesc,
              ref: bRef,
              account: b.account || "",
              net: b.amount,
              vat: 0,
              gross: b.amount,
              amount: b.isCredit ? Math.abs(b.amount) : -Math.abs(b.amount),
              category: finalCat,
              isCredit: Boolean(b.isCredit),
              isUnreconciled,
              isCash: true,
            });
          });

          // Only append unreconciled outgoings from Recon Sheet RHS if not already present in bankOutgoings
          liveReconUnrec.forEach((uItem) => {
            const alreadyInBank = txnsToGroup.some((t) => {
              const amtMatch = Math.abs(Math.abs(t.gross) - uItem.g) < 0.05;
              const tNorm = String(t.supplier || "").toLowerCase().replace(/[^a-z0-9]/g, "");
              const uNorm = String(uItem.s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
              return amtMatch && (tNorm.includes(uNorm.slice(0, 5)) || uNorm.includes(tNorm.slice(0, 5)));
            });
            if (!alreadyInBank) {
              const grossVal = uItem.g !== undefined ? uItem.g : (uItem.n !== undefined ? uItem.n + (uItem.v || 0) : (uItem.amount || 0));
              txnsToGroup.push({
                date: uItem.d || "",
                paidDate: uItem.p || uItem.d || "",
                supplier: uItem.s || "",
                ref: uItem.r || "",
                net: uItem.n !== undefined ? uItem.n : grossVal,
                vat: uItem.v !== undefined ? uItem.v : 0,
                gross: grossVal,
                amount: -Math.abs(grossVal),
                category: uItem.c || "General Expenses",
                isUnreconciled: true,
                isCash: true,
              });
            }
          });
        } else {
          // Fallback for non-Recon clients: use Row 300 bills filtered by paid date
          liveReconUnrec.forEach((uItem) => {
            const alreadyInList = allOverheadTxns.some((t) => {
              const sMatch = String(t.s || "").toLowerCase().trim() === String(uItem.s || "").toLowerCase().trim();
              const gMatch = Math.abs((t.g || 0) - (uItem.g || 0)) < 0.05;
              return sMatch && gMatch;
            });
            if (!alreadyInList) {
              allOverheadTxns.push(uItem);
            }
          });

          const paidTxns = allOverheadTxns.filter((t) => {
            const dateStr = t.p || (t.u ? t.d : "");
            const pd = CashDeepDiveEngine.parsePayDate(dateStr);
            return pd && pd.getFullYear() === targetYear && pd.getMonth() === targetMonth;
          });

          paidTxns.forEach((t) => {
            const grossVal = t.g !== undefined ? t.g : (t.n !== undefined ? t.n + (t.v || 0) : (t.amount || 0));
            txnsToGroup.push({
              date: t.d || "",
              paidDate: t.p || (t.u ? t.d : "") || "",
              supplier: t.s || "",
              ref: t.r || "",
              net: t.n !== undefined ? t.n : 0,
              vat: t.v !== undefined ? t.v : 0,
              gross: grossVal,
              amount: -Math.abs(grossVal),
              category: t.c || "General Expenses",
              isUnreconciled: Boolean(t.u),
              isCash: true,
            });
          });
        }

        if (txnsToGroup.length > 0) {
          const catMap = new Map();
          txnsToGroup.forEach((t) => {
            const displayName = resolveCategory(t.category);
            if (!catMap.has(displayName)) {
              catMap.set(displayName, { name: displayName, txns: [] });
            }
            catMap.get(displayName).txns.push(t);
          });

          catMap.forEach(({ name, txns }) => {
            txns.sort((a, b) => {
              const da = CashDeepDiveEngine.parsePayDate(a.paidDate || a.date);
              const db = CashDeepDiveEngine.parsePayDate(b.paidDate || b.date);
              const ta = da ? da.getTime() : 0;
              const tb = db ? db.getTime() : 0;
              if (ta !== tb) return ta - tb;
              return String(a.supplier || "").localeCompare(String(b.supplier || ""));
            });

            const grossSum = txns.reduce((sum, tx) => sum + (tx.isCredit ? -Math.abs(tx.gross) : Math.abs(tx.gross)), 0);
            results.push({
              name,
              amount: -Math.abs(Math.round(grossSum * 100) / 100),
              transactions: txns,
              isCash: true,
            });
          });

          results.sort((a, b) => String(a.name).localeCompare(String(b.name)));
          return results;
        }
      }
    }

    const cacheItems = isContractor
      ? (keyData.outgoings.contractors || [])
      : (keyData.outgoings.expenses || []).filter((e) => {
        const lower = e.name ? e.name.toLowerCase().trim() : "";
        return !e.name || (!lower.includes("depreciation") && lower !== "recharged expenses recovery");
      });

    let foundY = -1;
    let foundC = -1;
    const headersObj = keyData.outgoings.headers || {};
    const headerYmMap = this.getOutgoingsHeaderYmMap(headersObj);
    const hitYm = headerYmMap.get(`${targetYear}-${targetMonth}`);
    if (hitYm) {
      foundY = hitYm.y;
      foundC = hitYm.c;
    }

    if (foundY === -1) {
      const curY = keyData.outgoings.currentYear || 2;
      const todayYear = new Date().getFullYear();
      foundY = Math.min(3, Math.max(1, curY + (targetYear - todayYear)));
      foundC = targetMonth;
    }

    cacheItems.forEach((row) => {
      if (!row.name || row.name.toLowerCase() === "hide") return;
      if (!isContractor) {
        if (
          row.isEmployeeCommissionRow ||
          row.isCommissionPhasingRow ||
          /depreciation/i.test(String(row.name || "")) ||
          Number(row.rowNumber) === 226 ||
          /^recharged expenses recovery$/i.test(String(row.name || "").trim())
        ) {
          return;
        }
      }

      const hasCustomMode =
        !isContractor &&
        Boolean(
          (row.cashScheduleMode && row.cashScheduleMode !== "follow_pnl") ||
            (row.effectiveVatRate !== null && row.effectiveVatRate !== undefined)
        );
      if (hasCustomMode) {
        const yearKeys = Object.keys(headersObj)
          .map((k) => Number(k))
          .filter((n) => Number.isInteger(n) && n >= 1)
          .sort((a, b) => a - b);
        const flatVals = [];
        const flatMonths = [];
        let targetFlatIdx = -1;
        for (const yNum of yearKeys) {
          const hdrs = Array.isArray(headersObj[yNum]) ? headersObj[yNum] : [];
          const allocs = row.rawAllocations?.[yNum] || row.allocations?.[yNum] || [];
          for (let c = 0; c < Math.max(hdrs.length, 12); c++) {
            if (yNum === foundY && c === foundC) targetFlatIdx = flatVals.length;
            flatVals.push(parseMoney(allocs[c] || 0));
            const hStr = String(hdrs[c] || "").trim();
            const parsedH = hStr ? DeepDiveEngine.parseHeaderDate(hStr) : null;
            const ym = parsedH
              ? `${parsedH.getFullYear()}-${String(parsedH.getMonth() + 1).padStart(2, "0")}`
              : "";
            flatMonths.push({ ym });
          }
        }
        if (targetFlatIdx >= 0 && flatVals.length > 0) {
          const pTim = String(row.paymentTiming || "Curr").trim().toLowerCase() === "next" ? "Next" : "Curr";
          const iTim = String(row.invoiceTiming || "Curr").trim().toLowerCase() === "next" ? "Next" : "Curr";
          const vec = resolveOutgoingMonthlyCashAndVatVectors({
            vals: flatVals,
            totalMonths: flatVals.length,
            fyMonths: flatMonths,
            payTiming: pTim,
            invTiming: iTim,
            vatYes: String(row.vat || "").trim().toLowerCase() === "yes",
            tenantVatRate: vatRate,
            schedule: {
              cashScheduleMode: row.cashScheduleMode || "follow_pnl",
              cashScheduleConfig: row.cashScheduleConfig || {},
              effectiveVatRate: row.effectiveVatRate ?? null,
            },
          });
          const gOut = Number(vec?.grossCashOut?.[targetFlatIdx]) || 0;
          if (Math.abs(gOut) > 0.01) {
            results.push({
              name: row.name,
              amount: -Math.abs(Math.round(gOut * 100) / 100),
            });
          }
        }
        return;
      }

      const payTiming = String(row.paymentTiming !== undefined ? row.paymentTiming : "Curr").trim().toLowerCase();
      if (payTiming !== "curr" && payTiming !== "next") return;
      let colToRead = foundC;
      let yearToRead = foundY;

      if (payTiming === "next") {
        if (foundC === 0) {
          yearToRead = foundY - 1;
          colToRead = 11;
        } else {
          colToRead = foundC - 1;
        }
      }

      if (yearToRead >= 1 && (row.rawAllocations?.[yearToRead] || row.allocations?.[yearToRead])) {
        const allocs = row.rawAllocations?.[yearToRead] || row.allocations?.[yearToRead] || [];
        const rawVal = allocs[colToRead] || 0;
        let amount = parseMoney(rawVal);

        if (Math.abs(amount) > 0.01) {
          if (row.vat === "Yes") {
            amount *= 1 + vatRate;
          }
          amount = -Math.abs(Math.round(amount * 100) / 100);
          results.push({
            name: row.name,
            amount,
          });
        }
      }
    });

    if (isContractor && keyData.outgoingsMeta) {
      const payTiming = String(keyData.outgoingsMeta.makingUpCosTiming || "Curr").toLowerCase();
      const vatStatus = keyData.outgoingsMeta.makingUpCosVat || "";

      let colToRead = foundC;
      let yearToRead = foundY;

      if (payTiming === "next") {
        if (foundC === 0) {
          yearToRead = foundY - 1;
          colToRead = 11;
        } else {
          colToRead = foundC - 1;
        }
      }

      const mIdx = colToRead;
      const yArrIdx = yearToRead - 1;
      const targetArray =
        type === "conCash_excl"
          ? keyData.outgoingsMeta.makingUpCosBaseConf
          : keyData.outgoingsMeta.makingUpCosBase;

      if (targetArray && yArrIdx >= 0 && yArrIdx < targetArray.length) {
        const cosRow = targetArray[yArrIdx];
        if (cosRow && mIdx >= 0 && mIdx < cosRow.length) {
          let cosAmount = parseMoney(cosRow[mIdx]);
          if (Math.abs(cosAmount) > 0.01) {
            if (vatStatus === "Yes") {
              cosAmount *= 1 + vatRate;
            }
            cosAmount = -Math.abs(Math.round(cosAmount * 100) / 100);
            results.push({ name: "Making up CoS amount", amount: cosAmount });
          }
        }
      }
    }

    return results;
  },
};

export function getDeepDiveType(rowLabel = "", { isNoGrossProfitMode = false, isCash = false } = {}) {
  const l = String(rowLabel).toLowerCase().trim();

  // Explicit exclusions - NEVER open popover for totals or margins
  if (
    l === "total overheads" ||
    l.includes("total overheads") ||
    l === "total outgoings" ||
    l.includes("total outgoings") ||
    l.includes("overheads as %") ||
    l.includes("overheads %") ||
    l.includes("gross profit") ||
    l.includes("operating profit") ||
    l.includes("total revenue") ||
    l.includes("total income") ||
    l.includes("total cost") ||
    l.includes("staff costs to")
  ) {
    return null;
  }

  // Performance items
  if (l.includes("confirmed revenue") || l.includes("confirmed income") || l.includes("confirmed project") || l.includes("confirmed retainer")) return "confRev";
  if (l.includes("pipeline revenue") || l.includes("pipeline income") || l.includes("pipeline opportunity")) return "pipeRev";
  if (l.includes("staff costs - delivery") || l.includes("delivery staff")) return "staffDel";
  if (l.includes("staff costs - non-delivery") || l.includes("non-delivery staff")) return "staffNonDel";
  if (isNoGrossProfitMode && !isCash && l === "staff costs") return "staffCombined";
  if (
    l.includes("direct cost payments") ||
    l.includes("direct costs") ||
    l === "direct cost" ||
    l.includes("pass-through costs") ||
    l === "pass-through cost"
  ) {
    return "dirCosts";
  }
  if (l.includes("other expenses - delivery") || l.includes("delivery expenses")) return "expDel";
  if (l.includes("other expenses - non-delivery") || l.includes("non-delivery expenses")) return "expNonDel";
  if (isNoGrossProfitMode && !isCash && l === "other expenses") return "expCombined";
  if (l.includes("dividends as salary") || l === "dividends") return "dividends";

  // Cash flow items
  if (l.includes("confirmed cash incoming") || l.includes("confirmed receipts")) return "cashConfInflow";
  if (l.includes("pipeline cash incoming") || l.includes("pipeline receipts")) return "cashPipeInflow";
  if (l.includes("salaries") || l.includes("net wages") || l.includes("wages")) return "cashSalaries";
  if (l.includes("contractors")) return "cashContractors";
  if (l.includes("other expenses")) return "cashOutgoings";
  if (l.includes("corporation tax") || l === "taxcash") return "taxCash";
  if (l === "vat" || l === "vatcash") return "vatCash";
  if (l.includes("non-operating income") || l === "nonopinccash") return "nonOpIncCash";
  if (l.includes("non-operating expenses") || l === "nonopexpcash") return "nonOpExpCash";
  if (l.includes("other cash movements") || l === "othermovecash") return "otherMoveCash";

  return null;
}

export function formatAdjustmentLabel(defaultLabel = "Manual adjustment", note = "") {
  if (!note) return defaultLabel;
  const matches = Array.from(String(note).matchAll(/\[Note:\s*([^\]]+)\]/gi));
  const uniqueNotes = [];
  const seen = new Set();
  for (const m of matches) {
    const txt = m[1]?.trim();
    if (txt && !seen.has(txt)) {
      seen.add(txt);
      uniqueNotes.push(txt);
    }
  }
  if (uniqueNotes.length > 0) {
    return `${defaultLabel} (${uniqueNotes.join("; ")})`;
  }
  return defaultLabel;
}

function resolvePopoverTotal_(cellValue, breakdownSum, adjustmentAdded = false, hasItems = true) {
  if (!hasItems || adjustmentAdded) return cellValue;
  return Math.round(Number(breakdownSum || 0) * 100) / 100;
}

export { resolvePopoverTotal_ };

export {
  buildBudgetDeepDiveData,
  buildDeepDiveData,
  buildExpenseCategoryDeepDiveData,
  buildPmaExpensesOutgoingsAdapter,
  formatCashPopoverMeta,
  getKPIColor,
  hasNBToFindInBudget,
  hasNBToFindInPerformance,
  isNBToFindLabel,
  mutateFYDataForScenarios,
  sortPerformanceBreakdownItems,
} from "./deepDiveBuilderAndScenariosHelper.js";
