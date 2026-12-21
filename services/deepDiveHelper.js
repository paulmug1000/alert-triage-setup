/**
 * deepDiveHelper.js
 * Universal Math Engine & Deep Dive Aggregation matching client-GAS-scripts/WebApp.html
 */
import { isNoEndDateSentinel, NO_END_DATE_DISPLAY_LABEL } from "../utils/helpers.js";
import {
  isCommissionPhasingExpenseLabel,
  isEmployeeCommissionExpenseLabel,
  isEmployeeCommissionOutgoingRow,
  isSystemManagedCommissionExpenseLabel,
} from "../utils/outgoingFyVisibilityHelpers.js";
import { evaluateScenarioCommissionsDeltas, normalizeHeaderMonthToYm } from "./scenarioCommissionsHelper.js";
import { recomputeScenarioBelowOperatingProfit } from "../utils/corpTaxCalcHelper.js";
import {
  foldCommissionExpenseScope,
  isCommissionPhasingItem,
  isEmployeeCommissionItem,
  resolveUnifiedExternalChildLabel,
  resolveCommissionJobSeriesForScope,
  formatCommissionRecognisedDetail,
  buildCommissionTopPopoverSections,
} from "../utils/commissionExpenseFolding.js";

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
  const d = new Date(s);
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
  calcMonthly(job, targetDate, valueType = "revenue", isIncomeMode = false, ignoreLikelihood = false, splitEnabled = true, spreadMethod = "EvenByMonth", thousandsSeparator = null) {
    if (!job || !targetDate) return 0;
    const pm = (v) => parseMoney(v, thousandsSeparator);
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

    // Strict boundary enforcement: must be within parent dates OR covered by child retainers
    if (!withinParentDates && !hasChildRetainers) return 0;

    // --- RESTORED SPLIT LOGIC ---
    if (splitEnabled && hasSplit && !isRetainer && job.splitStr) {
      const splitStr = String(job.splitStr || "").trim();
      const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      const mStr = `${monthNames[targetMonth]}-${String(targetYear).slice(-2)}`;
      const regex = new RegExp(`${mStr}\\s*:\\s*([^,]+)`, "i");
      const match = splitStr.match(regex);
      let splitRevVal = match ? pm(match[1]) : 0;

      let unadjustedRawRev = pm(job.totalAmount || job.totalRev || job.revenue);
      let rawDC = pm(job.totalDC || job.directCosts);
      let prop = unadjustedRawRev !== 0 ? rawDC / unadjustedRawRev : 0;

      let valToReturn = 0;
      if (valueType === "directCosts") {
        valToReturn = splitRevVal * prop;
      } else {
        valToReturn = isIncomeMode ? splitRevVal - splitRevVal * prop : splitRevVal;
      }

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
              if (valueType === "directCosts") {
                activeChildSum += (cr.dcPm || 0) * prob;
              } else if (valueType === "revenue") {
                const val = isIncomeMode ? (cr.incPm || (cr.revPm - (cr.dcPm || 0))) : cr.revPm;
                activeChildSum += val * prob;
              }
            }
          }
        }
      }

      if (hasActiveChild) {
        return activeChildSum;
      }

      // Fallback: If no active child invoice for this month, use parent planned retainer fee if within parent contract dates
      if (!withinParentDates) return 0;

      const rev = pm(job.revenue || job.revNum);
      const dc = pm(job.directCosts || job.dcNum);
      const retRev = rev * prob;
      const retDC = dc * prob;
      const retIncome = retRev - retDC;

      if (valueType === "directCosts") return retDC;
      if (valueType === "revenue") {
        return isIncomeMode ? retIncome : retRev;
      }
      return 0;
    }

    // --- STANDARD PROJECT LOGIC (Matches Calcs!K2 std_sum + EvenByDay / EvenByDayFlatMonths) ---
    const rev = pm(job.revenue || job.revNum);
    const dc = pm(job.directCosts || job.dcNum);
    const spreadFrac = computeSpreadMonthFraction_(job, eqStart, eqEnd, targetYear, targetMonth, isPipeline, spreadMethod);
    if (spreadFrac !== null) {
      let prob = 1;
      if (isPipeline && !ignoreLikelihood) {
        prob = parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5);
      }
      if (valueType === "directCosts") return dc * spreadFrac * prob;
      if (valueType === "revenue") return (isIncomeMode ? (rev - dc) : rev) * spreadFrac * prob;
      return 0;
    }

    const totalMonths = Math.max(1, (eqEnd.getFullYear() - eqStart.getFullYear()) * 12 + (eqEnd.getMonth() - eqStart.getMonth()) + 1);

    if (ignoreLikelihood) {
      const grossRev = rev / totalMonths;
      const grossIncome = (rev - dc) / totalMonths;
      const grossDC = dc / totalMonths;
      if (valueType === "directCosts") return grossDC;
      if (valueType === "revenue") {
        return isIncomeMode ? grossIncome : grossRev;
      }
      return 0;
    }

    let origBaseRev = pm(job.origBaseRev);
    let origBaseIncome = pm(job.origBaseIncome);
    let origBaseDC = origBaseRev - origBaseIncome;

    if (origBaseRev === 0 && origBaseIncome === 0) {
      // Fallback if spreadsheet helper columns are missing for this row
      let prob = 1;
      if (isPipeline) {
        prob = parseLikelihood(job.likelihoodNum !== undefined ? job.likelihoodNum : job.likelihood, 0.5);
      }
      origBaseRev = (rev / totalMonths) * prob;
      origBaseIncome = ((rev - dc) / totalMonths) * prob;
      origBaseDC = (dc / totalMonths) * prob;
    }

    if (valueType === "directCosts") return origBaseDC;
    if (valueType === "revenue") {
      return isIncomeMode ? origBaseIncome : origBaseRev;
    }
    return 0;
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
  const customerName = String(job.client || "").trim();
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

  getJobsForMonth(allJobs, targetDate, type, isIncomeMode = false, isScenarioView = false, scenariosConfig = null, splitEnabled = true, spreadMethod = "EvenByMonth", thousandsSeparator = null) {
    let results = [];
    if (!allJobs || allJobs.length === 0) return results;

    const confirmedJobs = (isScenarioView && scenariosConfig?.confirmedJobs) || new Set();
    const disabledJobs = (isScenarioView && scenariosConfig?.disabledJobs) || new Set();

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

      const valueType = type === "dirCosts" ? "directCosts" : "revenue";
      const monthlyAmount = PulseMath.calcMonthly(job, targetDate, valueType, isIncomeMode, isAssumedConfirmed, splitEnabled, spreadMethod, thousandsSeparator);

      if (Math.abs(monthlyAmount) >= 0.01) {
        let rawAmount = 0;
        if (type === "dirCosts") {
          rawAmount = parseMoney(job.directCosts, thousandsSeparator);
        } else {
          rawAmount = isIncomeMode
            ? parseMoney(job.revenue, thousandsSeparator) - parseMoney(job.directCosts, thousandsSeparator)
            : parseMoney(job.revenue, thousandsSeparator);
        }

        const isRetainer = String(job.projectRetainer || "").toLowerCase().includes("retainer");
        const isNoEnd = Boolean(job.noEndDate) || isNoEndDateSentinel(job.endDate) || isNoEndDateSentinel(job.erEndDate);
        const startStr = DeepDiveEngine.formatShortDate(job.startDate);
        const endStr = isNoEnd ? NO_END_DATE_DISPLAY_LABEL : DeepDiveEngine.formatShortDate(job.endDate);
        const datesStr = startStr && endStr ? ` | ${startStr} to ${endStr}` : "";

        let detail = "";
        const formattedJobAmount = formatMoney(rawAmount, 2);
        if (isRetainer) {
          detail = `Retainer | ${formattedJobAmount} per month${datesStr}`;
        } else {
          detail = `Project | ${formattedJobAmount}${datesStr}`;
        }

        const jobTarget = buildJobLinkTarget(job);
        results.push({
          jobKey: String(job.jobUuid || job.id || `${job.client || "General"}|${job.jobName || ""}|${job.rowNumber || ""}`),
          ...(jobTarget ? { jobTarget } : {}),
          client: job.client || "General",
          name: job.jobName || "",
          jobName: job.jobName || "",
          amount: monthlyAmount,
          totalAmount: rawAmount,
          totalDC: job.totalDC ?? job.directCosts,
          directCosts: job.directCosts,
          dcNum: job.dcNum,
          directExpenses: Array.isArray(job.directExpenses) ? job.directExpenses : [],
          type: job.projectRetainer || "Project",
          isRetainer: Boolean(isRetainer),
          productLine: String(job.productLine || "").trim(),
          leadSource: String(job.leadSource || "").trim(),
          detail,
          startStr: job.startDate,
          endStr: isNoEnd ? NO_END_DATE_DISPLAY_LABEL : job.endDate,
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
                client: job.client,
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
              client: job.client,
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
      const isRecurringRetainer = isRetainer && !job.isVariableRetainer && !hasMultipleInvoices && !isDirCash && !hasChildInvoice && !hasChildRows && !parentHasNoInvoice;

      if (isRecurringRetainer) {
        const amountRaw = job[`${prefix}1Amount`] || job.revenue;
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
          // FS = SendDate + DaysToPay
          // Retainer recurs once per calendar month from month(FS) until month(endDate)
          const sendD = parsedSend?.d || 1;
          const sendM = parsedStart.m !== undefined ? parsedStart.m : parsedStart.getMonth();
          const sendY = parsedStart.y !== undefined ? parsedStart.y : parsedStart.getFullYear();

          const firstPay = new Date(sendY, sendM, sendD + daysToPay);
          const startPayY = firstPay.getFullYear();
          const startPayM = firstPay.getMonth();

          const endY = parsedEnd.y !== undefined ? parsedEnd.y : parsedEnd.getFullYear();
          const endM = parsedEnd.m !== undefined ? parsedEnd.m : parsedEnd.getMonth();
          const totalMonths = (endY - sendY) * 12 + (endM - sendM) + 1;

          for (let m = 0; m < totalMonths; m++) {
            const currentPayMonth = startPayM + m;
            const payYear = startPayY + Math.floor(currentPayMonth / 12);
            const payMonth = currentPayMonth % 12;

            if (payYear === targetYear && payMonth === targetMonth) {
              const monthCount = m + 1;
              const desc = isDirCash
                ? `Direct cost (Month ${monthCount})`
                : (ref ? `${ref} (Month ${monthCount})` : `Retainer Month ${monthCount}`);
              const jobTarget = buildJobLinkTarget(job);
              results.push({
                jobKey: String(job.jobUuid || job.id || `${job.client || "General"}|${job.jobName || ""}|${job.rowNumber || ""}`),
                ...(jobTarget ? { jobTarget } : {}),
                client: job.client,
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
          const payDate = new Date(parsedSend.y, parsedSend.m, parsedSend.d + daysToPay);

          if (payDate.getFullYear() === targetYear && payDate.getMonth() === targetMonth) {
            const defaultDesc = isDirCash ? `Direct cost ${i}` : `Invoice ${i}`;
            const rawDescBeforeSuffix = item?.description || item?.desc || item?.ref || "";
            const vendorInfo = isDirCash ? extractDirectCostVendorInfo(item, isPassThrough) : null;
            let actualDesc = rawDescBeforeSuffix || defaultDesc;
            const statusVal = isPipelineType ? "" : (item?.status || "");

            const rawRefKey = String(item?.ref || (isDirCash ? (item?.appId || item?.desc || item?.description) : "") || "").trim().toUpperCase();
            const isSplitTranche = (rawRefKey && (refCounts.get(rawRefKey) || 0) > 1) ||
              statusVal.toLowerCase().includes("part") ||
              statusVal.toLowerCase().includes("balance");

            if (statusVal.toLowerCase().includes("balance") && !actualDesc.toLowerCase().includes("bal")) {
              actualDesc = `${actualDesc} (balance)`;
            } else if (isSplitTranche && !actualDesc.toLowerCase().includes("part") && !actualDesc.toLowerCase().includes("bal")) {
              actualDesc = `${actualDesc} (part payment)`;
            }
            const jobLabel = job.client ? `${job.client} – ${job.jobName || ""}` : (job.jobName || "");
            const grossRounded = Math.round(amount * 100) / 100;
            const netRounded = Math.round(-Math.abs(rawBaseAmount) * 100) / 100;
            const vatRounded = itemVatYes ? Math.round((grossRounded - netRounded) * 100) / 100 : 0;
            const jobTarget = buildJobLinkTarget(job);
            results.push({
              jobKey: String(job.jobUuid || job.id || `${job.client || "General"}|${job.jobName || ""}|${job.rowNumber || ""}`),
              ...(jobTarget ? { jobTarget } : {}),
              client: job.client,
              name: job.jobName,
              desc: isPipelineType ? "" : actualDesc,
              ...(isDirCash
                ? {
                    isDirectCost: true,
                    vendor: vendorInfo ? vendorInfo.vendor : (job.jobName || ""),
                    isVendorTbc: vendorInfo ? vendorInfo.isVendorTbc : false,
                    isPassThrough: vendorInfo ? vendorInfo.isPassThrough : Boolean(isPassThrough),
                    billDesc: isPipelineType ? "" : (vendorInfo?.billDesc || ""),
                    jobClient: job.client || "",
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

export function buildDeepDiveData({
  ddType,
  periodLabel,
  monthIndex, // 0 to 11, or -1 for FY total
  cellValue,
  yearIndex = 1, // 1, 2, or 3
  targetDate = null,
  aggregateCount = 1,
  keyData,
  isIncomeMode = false,
  isRestricted = false,
  isScenarioView = false,
  scenariosConfig = null,
  cellNote = "",
  flatBreakdown = null,
  adjustmentItems = null,
}) {
  if (!keyData || yearIndex === 0) {
    return {
      title: "Breakdown",
      period: periodLabel,
      total: cellValue,
      items: [],
      sections: null,
    };
  }

  const isFYTotal = monthIndex === -1;
  const count = aggregateCount > 1 ? aggregateCount : (isFYTotal ? 12 : 1);
  const effectiveDate = targetDate || new Date(2025 + (yearIndex - 1), Math.max(0, monthIndex), 1);
  const mIdx = monthIndex >= 0 ? monthIndex : 0;
  const yIdx = Math.max(0, yearIndex - 1);
  const rawTenantVat = keyData?.vatRate ?? keyData?.keyInfo?.vatRate;
  const tenantVatRate = (() => {
    if (rawTenantVat === undefined || rawTenantVat === null || rawTenantVat === "") return 0.2;
    const n = parseFloat(String(rawTenantVat).replace(/[^0-9.-]/g, ""));
    if (!Number.isFinite(n) || n < 0) return 0.2;
    return n > 1 ? n / 100 : n;
  })();
  const outgHeaderYmMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData.outgoings?.headers);
  const effectiveIncomeMode =
    Boolean(isIncomeMode) ||
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
    String(periodLabel || "").toLowerCase().includes("income") ||
    String(ddType || "").toLowerCase().replace(/_incl\b|cash(?:conf|pipe)inc\b|nonopinccash\b/g, "").includes("inc");
  const rawDirectCostsMode =
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    "Contractors";
  const directCostsMode = effectiveIncomeMode
    ? "Pass-through"
    : String(rawDirectCostsMode).trim() === "Pass-through"
      ? "Pass-through"
      : "Contractors";
  const effectiveSplitEnabled =
    keyData?.splitEnabled !== undefined
      ? Boolean(keyData.splitEnabled)
      : (keyData?.formOptions?.splitEnabled !== undefined ? Boolean(keyData.formOptions.splitEnabled) : true);
  const ccySep = keyData?.thousandsSeparator || null;
  const ccySymbol = keyData?.currencySymbol || keyData?.clientInfo?.currencySymbol || scenariosConfig?.currencySymbol || getCurrencySymbol();
  const effectiveSpreadMethod =
    scenariosConfig?.revenueSpreadMethod ||
    keyData?.revenueSpreadMethod ||
    keyData?.outgoingsMeta?.revenueSpreadMethod ||
    keyData?.splitMethod ||
    keyData?.formOptions?.splitMethod ||
    "EvenByMonth";

  const calcNbDirectCosts = (startDateObj, numMonths) => {
    if (effectiveIncomeMode || !keyData?.nbtofind?.directCosts) return 0;
    const baseY = startDateObj.getFullYear();
    const baseM = startDateObj.getMonth();
    let totalNbDc = 0;
    for (let i = 0; i < numMonths; i++) {
      const currDate = new Date(baseY, baseM + i, 1);
      let foundY = yearIndex;
      let foundC = (mIdx + i) % 12;
      const hdrSource = keyData.nbtofind?.headers || keyData.outgoings?.headers;
      if (hdrSource) {
        for (const y of getSortedYearNums_(hdrSource)) {
          const hdrs = hdrSource[y] || [];
          for (let c = 0; c < hdrs.length; c++) {
            const hd = DeepDiveEngine.parseHeaderDate(hdrs[c]);
            if (hd && hd.getFullYear() === currDate.getFullYear() && hd.getMonth() === currDate.getMonth()) {
              foundY = y;
              foundC = c;
              break;
            }
          }
        }
      }
      if (isScenarioView && scenariosConfig?.adjs?.nbChecked && scenariosConfig.adjs.nbChecked[foundC] === false) {
        continue;
      }
      const dcArr =
        keyData.nbtofind.directCosts[foundY] ||
        keyData.nbtofind.directCosts[`y${foundY}`] ||
        [];
      totalNbDc += parseMoney(dcArr[foundC] || 0, ccySep);
    }
    return Math.round(totalNbDc * 100) / 100;
  };

  // 1. Confirmed Revenue / Income
  if (ddType === "confRev") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    let items = [];

    if (count > 1) {
      items = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getJobsForMonth(allJobs, d, "confRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep)
      );
    } else {
      items = DeepDiveEngine.getJobsForMonth(allJobs, effectiveDate, "confRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
    }

    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    let manualRevAdj = 0;
    if (isScenarioView && scenariosConfig?.scenarioMeta?.adjRev) {
      if (count > 1) {
        manualRevAdj = scenariosConfig.scenarioMeta.adjRev.reduce((s, v) => s + (Number(v) || 0), 0);
      } else if (monthIndex >= 0 && monthIndex < 12) {
        manualRevAdj = Number(scenariosConfig.scenarioMeta.adjRev[monthIndex]) || 0;
      }
    }
    if (isScenarioView && Math.abs(manualRevAdj) >= 0.01) {
      items.push({ name: "Manual scenario adjustment", amount: manualRevAdj });
    }
    let drift = Math.round((parseMoney(cellValue, ccySep) - (totalJobs + manualRevAdj)) * 100) / 100;
    const hasDriftAdj = Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({
        name: isScenarioView && !scenariosConfig?.scenarioMeta ? "Manual scenario adjustment" : "Rounding adjustment",
        amount: drift,
      });
    }

    return {
      title: effectiveIncomeMode ? "Confirmed income" : "Confirmed revenue",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs + manualRevAdj, hasDriftAdj, items.length > 0),
      items: items.map((i) => ({
        name: i.name,
        client: i.client,
        detail: i.detail,
        amount: i.amount,
        ...(i.jobTarget ? { jobTarget: i.jobTarget } : {}),
      })),
      sections: null,
    };
  }

  // 2. Pipeline Revenue / Income
  if (ddType === "pipeRev") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    let items = [];

    if (count > 1) {
      items = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getJobsForMonth(allJobs, d, "pipeRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep)
      );
    } else {
      items = DeepDiveEngine.getJobsForMonth(allJobs, effectiveDate, "pipeRev", effectiveIncomeMode, isScenarioView, scenariosConfig, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
    }

    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((parseMoney(cellValue, ccySep) - totalJobs) * 100) / 100;
    const hasDriftAdj = Math.abs(drift) > 1;
    if (isScenarioView && hasDriftAdj) {
      items.push({ name: "Scenario adjustment", amount: drift });
    } else if (!isScenarioView && hasDriftAdj) {
      items.push({ name: "Rounding adjustment", amount: drift });
    }

    return {
      title: effectiveIncomeMode ? "Pipeline income" : "Pipeline revenue",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs, hasDriftAdj, items.length > 0),
      items: items.map((i) => ({
        name: i.name,
        client: i.client,
        detail: `${i.likelihood} likelihood • ${i.detail}`,
        amount: i.amount,
        ...(i.jobTarget ? { jobTarget: i.jobTarget } : {}),
      })),
      sections: null,
    };
  }

  // 3 & 4. Staff Costs - Delivery, Non-Delivery & Combined No-GP (Matching Original WebApp lines 16413-16527)
  if (ddType === "staffDel" || ddType === "staffNonDel" || ddType === "staffCombined") {
    const includeBothStaff = ddType === "staffCombined";
    const isDel = ddType === "staffDel";
    const staffDelModes = includeBothStaff ? [true, false] : [isDel];
    const targetYear = effectiveDate.getFullYear();
    const targetMonth = effectiveDate.getMonth();
    const monthCount = count > 1 ? count : 1;

    // A. Salaries
    const excludeEmployeeCommissions = Boolean(
      keyData?.outgoings?.expenses?.some((e) => isEmployeeCommissionOutgoingRow(e))
    );
    const salOpts = excludeEmployeeCommissions ? { excludeEmployeeCommissions: true } : undefined;
    let salaries = [];
    if (includeBothStaff) {
      const mergedSalMap = new Map();
      const collectSalSide = (delFlag) => {
        const list = count > 1
          ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
              DeepDiveEngine.getSalariesForMonth(keyData.salaries, d, delFlag, salOpts)
            )
          : DeepDiveEngine.getSalariesForMonth(keyData.salaries, effectiveDate, delFlag, salOpts);
        for (const emp of list) {
          const k = `${emp.name || ""}|${emp.role || ""}`;
          const prev = mergedSalMap.get(k);
          if (prev) {
            prev.amount = Math.round((prev.amount + (emp.amount || 0)) * 100) / 100;
            prev.pct = Math.min(1, (prev.pct || 0) + (emp.pct || 0));
          } else {
            mergedSalMap.set(k, { ...emp });
          }
        }
      };
      collectSalSide(true);
      collectSalSide(false);
      salaries = Array.from(mergedSalMap.values());
    } else if (count > 1) {
      salaries = DeepDiveEngine.aggregatePeriods(effectiveDate, count, (d) =>
        DeepDiveEngine.getSalariesForMonth(keyData.salaries, d, isDel, salOpts)
      );
    } else {
      salaries = DeepDiveEngine.getSalariesForMonth(keyData.salaries, effectiveDate, isDel, salOpts);
    }

    let calcSalTotal = salaries.reduce((s, item) => s + item.amount, 0);

    // Calculate actualSalaries from Outgoings to compute employment allowance
    // Matching WebApp.html lines 16437-16468
    let actualSalaries = 0;
    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      const cy = currDate.getFullYear();
      const cm = currDate.getMonth();
      let foundYIdx = -1;
      let foundMIdx = -1;

      if (keyData.outgoings?.headers && keyData.outgoingsMeta) {
        const hHit = outgHeaderYmMap.get(`${cy}-${cm}`);
        if (hHit) {
          foundYIdx = hHit.y - 1;
          foundMIdx = hHit.c;
        }
      }

      if (foundYIdx !== -1 && foundMIdx !== -1) {
        for (const delFlag of staffDelModes) {
          if (delFlag && keyData.outgoingsMeta.salariesDel?.[foundYIdx]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesDel[foundYIdx][foundMIdx], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
          } else if (!delFlag && keyData.outgoingsMeta.salariesNonDel?.[foundYIdx]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesNonDel[foundYIdx][foundMIdx], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseNonDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
          }
        }
      } else if (!keyData.outgoings?.headers && yearIndex >= 1) {
        // Fallback to yearIndex - 1 and (mIdx + i) when headers are absent
        const fallbackY = yearIndex - 1;
        const fallbackM = (mIdx + i) % 12;
        for (const delFlag of staffDelModes) {
          if (delFlag && keyData.outgoingsMeta?.salariesDel?.[fallbackY]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesDel[fallbackY][fallbackM], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseDel?.[fallbackY]?.[fallbackM] || 0, ccySep);
          } else if (!delFlag && keyData.outgoingsMeta?.salariesNonDel?.[fallbackY]) {
            actualSalaries +=
              parseMoney(keyData.outgoingsMeta.salariesNonDel[fallbackY][fallbackM], ccySep) +
              parseMoney(keyData.outgoingsMeta.profitShareReleaseNonDel?.[fallbackY]?.[fallbackM] || 0, ccySep);
          }
        }
      }
    }

    const scenMonthIndices = [];
    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      let foundYIdx = -1;
      let foundMIdx = -1;
      if (keyData.outgoings?.headers && outgHeaderYmMap.size > 0) {
        const hHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (hHit) {
          foundYIdx = hHit.y - 1;
          foundMIdx = hHit.c;
        }
      } else if (yearIndex >= 1) {
        foundYIdx = yearIndex - 1;
        foundMIdx = (mIdx + i) % 12;
      }
      if (foundYIdx === yearIndex - 1 && foundMIdx >= 0 && foundMIdx < 12) {
        scenMonthIndices.push(foundMIdx);
      }
    }

    const allowanceDiff = Math.round((actualSalaries - calcSalTotal) * 100) / 100;
    if (Math.abs(allowanceDiff) > 2) {
      salaries.push({
        name: "Employment allowance",
        role: "",
        amount: allowanceDiff,
        totalCost: allowanceDiff,
        pct: 1,
      });
      calcSalTotal = Math.round((calcSalTotal + allowanceDiff) * 100) / 100;
    }

    if (isScenarioView && !isRestricted && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      for (const delFlag of staffDelModes) {
        let empCommDelta = 0;
        let eaCommDelta = 0;
        for (const smM of scenMonthIndices) {
          empCommDelta += Number(delFlag ? sm.commEmpDelStaff?.[smM] : sm.commEmpNonDelStaff?.[smM]) || 0;
          eaCommDelta += Number(delFlag ? sm.commEaDelStaff?.[smM] : sm.commEaNonDelStaff?.[smM]) || 0;
        }
        empCommDelta = Math.round(empCommDelta * 100) / 100;
        eaCommDelta = Math.round(eaCommDelta * 100) / 100;

        if (Math.abs(empCommDelta) >= 0.01) {
          const empCommLabel = delFlag ? "Employee commissions (delivery)" : "Employee commissions (non-delivery)";
          const existingIdx = salaries.findIndex(
            (s) => String(s.name || "").trim().toLowerCase() === empCommLabel.toLowerCase()
          );
          if (existingIdx !== -1) {
            const nextAmt = Math.round((salaries[existingIdx].amount + empCommDelta) * 100) / 100;
            if (Math.abs(nextAmt) < 0.01) {
              salaries.splice(existingIdx, 1);
            } else {
              salaries[existingIdx].amount = nextAmt;
              salaries[existingIdx].totalCost = Math.round(((salaries[existingIdx].totalCost ?? nextAmt - empCommDelta) + empCommDelta) * 100) / 100;
            }
          } else {
            salaries.push({
              name: empCommLabel,
              role: "Auto-calculated commissions",
              amount: empCommDelta,
              totalCost: empCommDelta,
              pct: 1,
            });
          }
          calcSalTotal = Math.round((calcSalTotal + empCommDelta) * 100) / 100;
        }

        if (Math.abs(eaCommDelta) >= 0.01) {
          const eaIdx = salaries.findIndex(
            (s) => String(s.name || "").trim().toLowerCase() === "employment allowance"
          );
          if (eaIdx !== -1) {
            const nextEa = Math.round((salaries[eaIdx].amount + eaCommDelta) * 100) / 100;
            if (Math.abs(nextEa) < 0.01) {
              salaries.splice(eaIdx, 1);
            } else {
              salaries[eaIdx].amount = nextEa;
              salaries[eaIdx].totalCost = Math.round(((salaries[eaIdx].totalCost ?? nextEa - eaCommDelta) + eaCommDelta) * 100) / 100;
            }
          } else if (Math.abs(eaCommDelta) > 2) {
            salaries.push({
              name: "Employment allowance",
              role: "",
              amount: eaCommDelta,
              totalCost: eaCommDelta,
              pct: 1,
            });
          }
          calcSalTotal = Math.round((calcSalTotal + eaCommDelta) * 100) / 100;
        }
      }
    }
    const salTotal = Math.round(calcSalTotal * 100) / 100;

    // B. Dividends as salary
    const dividends = [];
    (keyData.outgoings?.dividends || []).forEach((d) => {
      let delPct = 0.5; // default 50%
      if (d.deliveryPct !== undefined && String(d.deliveryPct).trim() !== "") {
        delPct = parseMoney(d.deliveryPct, ccySep);
        if (String(d.deliveryPct).includes("%")) delPct = delPct / 100;
        else if (delPct > 1) delPct = delPct / 100;
      }
      const applicablePct = includeBothStaff ? 1 : (isDel ? delPct : (1 - delPct));
      if (applicablePct <= 0.001) return;

      let rawAmt = 0;
      for (let i = 0; i < monthCount; i++) {
        const currDate = new Date(targetYear, targetMonth + i, 1);
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const dHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (dHit) { foundY = dHit.y; foundC = dHit.c; }
        const allocs = d.rawAllocations?.[foundY] || d.allocations?.[foundY] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
        rawAmt += parseMoney(allocs[foundC] || 0, ccySep);
      }

      const amt = Math.round(rawAmt * applicablePct * 100) / 100;
      if (amt > 0) {
        dividends.push({
          name: d.name || d.label || "Dividends as salary",
          role: "",
          amount: amt,
          totalCost: rawAmt,
          pct: applicablePct,
        });
      }
    });
    const divTotal = Math.round(dividends.reduce((s, d) => s + d.amount, 0) * 100) / 100;

    // C. Contractors
    const contractors = [];
    (keyData.outgoings?.contractors || []).forEach((c) => {
      let delPct = 1.0; // default 100%
      if (c.deliveryPct !== undefined && String(c.deliveryPct).trim() !== "") {
        delPct = parseMoney(c.deliveryPct, ccySep);
        if (String(c.deliveryPct).includes("%")) delPct = delPct / 100;
        else if (delPct > 1) delPct = delPct / 100;
      }
      const applicablePct = includeBothStaff ? 1 : (isDel ? delPct : (1 - delPct));
      if (applicablePct <= 0.001) return;

      let rawAmt = 0;
      for (let i = 0; i < monthCount; i++) {
        const currDate = new Date(targetYear, targetMonth + i, 1);
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const cHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (cHit) { foundY = cHit.y; foundC = cHit.c; }
        const allocs = c.rawAllocations?.[foundY] || c.allocations?.[foundY] || c.rawMonthlyAllocations || c.monthlyAllocations || [];
        rawAmt += parseMoney(allocs[foundC] || 0, ccySep);
      }

      const amt = Math.round(rawAmt * applicablePct * 100) / 100;
      if (amt > 0) {
        contractors.push({
          name: c.name,
          role: "",
          staffKind: "contractor",
          amount: amt,
          totalCost: rawAmt,
          pct: applicablePct,
        });
      }
    });

    if ((isDel || includeBothStaff) && !effectiveIncomeMode && directCostsMode === "Contractors") {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const expandContractorDcForDate = (d) => {
        const rawJobDc = DeepDiveEngine.getJobsForMonth(
          allJobs,
          d,
          "dirCosts",
          effectiveIncomeMode,
          isScenarioView,
          scenariosConfig,
          effectiveSplitEnabled,
          effectiveSpreadMethod,
          ccySep
        );
        const expanded = [];
        for (const jItem of rawJobDc) {
          const amt = Math.round((jItem.amount || 0) * 100) / 100;
          if (Math.abs(amt) < 0.01) continue;
          const jobLabel = jItem.client ? `${jItem.client} – ${jItem.name}` : jItem.name;
          const jobDetail = jItem.status === "pipeline"
            ? `${jItem.likelihood || "50%"} likelihood • ${jItem.detail || ""}`
            : (jItem.detail || "");
          const breakdown = resolveJobDirectCostBreakdownForMonth_(jItem, d, amt, false);
          for (const b of breakdown) {
            expanded.push({
              name: b.vendor,
              vendor: b.vendor,
              isVendorTbc: b.isVendorTbc,
              client: jItem.client || "",
              jobName: jItem.name || "",
              jobLabel,
              isJobDirectCost: true,
              isDirectCost: true,
              role: "",
              detail: jobDetail,
              amount: b.amount,
              totalCost: b.amount,
              pct: 1,
              ...(jItem.jobTarget ? { jobTarget: jItem.jobTarget } : {}),
            });
          }
        }
        return expanded;
      };
      const jobDcEntries = count > 1
        ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandContractorDcForDate)
        : expandContractorDcForDate(effectiveDate);
      contractors.push(...jobDcEntries);
      contractors.sort((a, b) => String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" }));
      const nbDcAmt = calcNbDirectCosts(effectiveDate, monthCount);
      if (Math.abs(nbDcAmt) >= 0.01) {
        contractors.push({
          name: "New business to find",
          role: "",
          detail: "Direct costs on new business to find",
          amount: nbDcAmt,
          totalCost: nbDcAmt,
          pct: 1,
        });
      }
    }

    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      const conByNameMap = new Map();
      const mapArrs = includeBothStaff
        ? [sm.commContractorByNameDel, sm.commContractorByNameNonDel]
        : [isDel ? sm.commContractorByNameDel : sm.commContractorByNameNonDel];
      for (const mapArr of mapArrs) {
        if (!Array.isArray(mapArr)) continue;
        for (const smM of scenMonthIndices) {
          const monthMap = mapArr[smM];
          if (!monthMap || typeof monthMap !== "object") continue;
          for (const [cName, dVal] of Object.entries(monthMap)) {
            const dNum = Number(dVal) || 0;
            if (Math.abs(dNum) < 0.005) continue;
            const prev = conByNameMap.get(cName) || 0;
            conByNameMap.set(cName, Math.round((prev + dNum) * 100) / 100);
          }
        }
      }
      conByNameMap.forEach((delta, cName) => {
        if (Math.abs(delta) < 0.01) return;
        const cIdx = contractors.findIndex(
          (c) => !c.isJobDirectCost && String(c.name || "").trim().toLowerCase() === String(cName).trim().toLowerCase()
        );
        if (cIdx !== -1) {
          const nextAmt = Math.round((contractors[cIdx].amount + delta) * 100) / 100;
          if (Math.abs(nextAmt) < 0.01) {
            contractors.splice(cIdx, 1);
          } else {
            contractors[cIdx].amount = nextAmt;
            contractors[cIdx].totalCost = Math.round(((contractors[cIdx].totalCost ?? nextAmt - delta) + delta) * 100) / 100;
          }
        } else {
          contractors.push({
            name: cName,
            role: "",
            staffKind: "contractor",
            amount: Math.round(delta * 100) / 100,
            totalCost: Math.round(delta * 100) / 100,
            pct: 1,
          });
        }
      });
    }

    const conTotal = Math.round(contractors.reduce((s, c) => s + c.amount, 0) * 100) / 100;

    // D. Additional staff costs: Making up CoS, Profit share & Profit share accrual release
    let cosTotal = 0;
    let psTotal = 0;
    let psReleaseTotal = 0;
    let manualStaffAdjTotal = 0;
    const del111Pct = Number.isFinite(Number(keyData?.outgoingsMeta?.makingUpCosDeliveryPct))
      ? Number(keyData.outgoingsMeta.makingUpCosDeliveryPct)
      : 1;
    const cosShare = includeBothStaff ? 1 : (isDel ? del111Pct : (1 - del111Pct));

    for (let i = 0; i < monthCount; i++) {
      const currDate = new Date(targetYear, targetMonth + i, 1);
      let foundYIdx = -1;
      let foundMIdx = -1;

      if (keyData.outgoings?.headers) {
        const mHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (mHit) { foundYIdx = mHit.y - 1; foundMIdx = mHit.c; }
      } else if (yearIndex >= 1) {
        foundYIdx = yearIndex - 1;
        foundMIdx = (mIdx + i) % 12;
      }

      if (foundYIdx !== -1 && foundMIdx !== -1) {
        if (isScenarioView && scenariosConfig?.scenarioMeta) {
          const sm = scenariosConfig.scenarioMeta;
          if (cosShare > 0) {
            const mVal = sm.mCos?.[foundMIdx] !== undefined
              ? sm.mCos[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.makingUpCosBase?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            cosTotal += mVal * cosShare;
          }
          if (isDel || includeBothStaff) {
            psTotal += (sm.psDel?.[foundMIdx] !== undefined)
              ? sm.psDel[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.profitShareBaseDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            manualStaffAdjTotal += sm.adjDelStaff?.[foundMIdx] || 0;
          }
          if (!isDel || includeBothStaff) {
            psTotal += (sm.psNonDel?.[foundMIdx] !== undefined)
              ? sm.psNonDel[foundMIdx]
              : parseMoney(keyData.outgoingsMeta?.profitShareBaseNonDel?.[foundYIdx]?.[foundMIdx] || 0, ccySep);
            manualStaffAdjTotal += sm.adjNonDelStaff?.[foundMIdx] || 0;
          }
        } else {
          if (cosShare > 0 && keyData.outgoingsMeta?.makingUpCosBase?.[foundYIdx]) {
            cosTotal += parseMoney(keyData.outgoingsMeta.makingUpCosBase[foundYIdx][foundMIdx] || 0, ccySep) * cosShare;
          }

          if (keyData.outgoingsMeta) {
            for (const delFlag of staffDelModes) {
              const psArr = delFlag
                ? keyData.outgoingsMeta.profitShareBaseDel?.[foundYIdx]
                : keyData.outgoingsMeta.profitShareBaseNonDel?.[foundYIdx];
              if (psArr) {
                psTotal += parseMoney(psArr[foundMIdx] || 0, ccySep);
              }
            }
          }
        }
        if (keyData.outgoingsMeta) {
          for (const delFlag of staffDelModes) {
            const psRelArr = delFlag
              ? keyData.outgoingsMeta.profitShareReleaseDel?.[foundYIdx]
              : keyData.outgoingsMeta.profitShareReleaseNonDel?.[foundYIdx];
            if (psRelArr) {
              psReleaseTotal += parseMoney(psRelArr[foundMIdx] || 0, ccySep);
            }
          }
        }
      }
    }
    cosTotal = Math.round(cosTotal * 100) / 100;
    psTotal = Math.round(psTotal * 100) / 100;
    psReleaseTotal = Math.round(psReleaseTotal * 100) / 100;
    manualStaffAdjTotal = Math.round(manualStaffAdjTotal * 100) / 100;

    // Build expandable and flat sections matching original WebApp (WebApp.html lines 16428-16520)
    const sections = [];
    const targetCellVal = parseMoney(cellValue, ccySep);

    if (isRestricted) {
      // In the original app (WebApp.html line 16431):
      // restrictedTotal = cellTotal - conTotal - addTotal;
      // This includes salaries and dividends combined in the cell, without exposing dividend details.
      const restrictedTotal = Math.round((targetCellVal - conTotal - cosTotal - psTotal + psReleaseTotal - manualStaffAdjTotal) * 100) / 100;
      if (Math.abs(restrictedTotal) >= 0.01) {
        sections.push({
          key: "salaries",
          title: "Salaries",
          amount: restrictedTotal,
          isAccordion: false,
          items: [],
        });
      }
    } else {
      if (Math.abs(salTotal) >= 0.01) {
        sections.push({
          key: "salaries",
          title: "Salaries",
          amount: salTotal,
          isAccordion: true,
          items: salaries,
        });
      }

      if (Math.abs(divTotal) >= 0.01) {
        sections.push({
          key: "dividends",
          title: "Dividends as salary",
          amount: divTotal,
          isAccordion: false,
          items: dividends,
        });
      }
    }

    if (Math.abs(conTotal) >= 0.01) {
      sections.push({
        key: "contractors",
        title: "Contractors",
        amount: conTotal,
        isAccordion: true,
        items: contractors,
      });
    }

    if (Math.abs(cosTotal) >= 0.01) {
      sections.push({
        key: "cos",
        title: "Making up CoS",
        amount: cosTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(psTotal) >= 0.01) {
      sections.push({
        key: "profitShare",
        title: "Profit share",
        amount: psTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(psReleaseTotal) >= 0.01) {
      sections.push({
        key: "profitShareRelease",
        title: "Profit share accrual release",
        amount: -psReleaseTotal,
        isAccordion: false,
        items: [],
      });
    }

    if (Math.abs(manualStaffAdjTotal) >= 0.01) {
      sections.push({
        key: "manualStaffAdj",
        title: "Manual scenario adjustment",
        amount: manualStaffAdjTotal,
        isAdjustment: true,
        items: [],
      });
    }

    // Drift / Rounding adjustment is strictly restricted to full users (WebApp.html line 16513)
    const calculatedTotal = salTotal + divTotal + conTotal + cosTotal + psTotal - psReleaseTotal + manualStaffAdjTotal;
    let hasStaffDriftAdj = isRestricted;
    if (!isRestricted) {
      let drift = Math.round((targetCellVal - calculatedTotal) * 100) / 100;
      hasStaffDriftAdj = Math.abs(drift) > 2;

      if (isScenarioView && hasStaffDriftAdj) {
        sections.push({
          key: "scenarioAdj",
          title: "Scenario adjustment",
          amount: drift,
          isAdjustment: true,
        });
      } else if (!isScenarioView && hasStaffDriftAdj) {
        sections.push({
          key: "roundingAdj",
          title: "Rounding adjustment",
          amount: drift,
          isAdjustment: true,
        });
      }
    }

    return {
      title: includeBothStaff ? "Staff costs" : (isDel ? "Delivery staff costs" : "Non-delivery staff costs"),
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, calculatedTotal, hasStaffDriftAdj, sections.length > 0),
      sections,
      items: [],
    };
  }

  // 5. Direct Costs / Pass-through Costs
  if (ddType === "dirCosts") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const isPassThroughMode = directCostsMode === "Pass-through" || effectiveIncomeMode;
    const expandDirCostsForDate = (d) => {
      const rawJobs = DeepDiveEngine.getJobsForMonth(
        allJobs,
        d,
        "dirCosts",
        effectiveIncomeMode,
        isScenarioView,
        scenariosConfig,
        effectiveSplitEnabled,
        effectiveSpreadMethod,
        ccySep
      );
      const expanded = [];
      for (const jItem of rawJobs) {
        const amt = Math.round((jItem.amount || 0) * 100) / 100;
        if (Math.abs(amt) < 0.01) continue;
        const jobLabel = jItem.client ? `${jItem.client} – ${jItem.name}` : jItem.name;
        const jobDetail = jItem.status === "pipeline"
          ? `${jItem.likelihood || "50%"} likelihood • ${jItem.detail || ""}`
          : (jItem.detail || "");
        const breakdown = resolveJobDirectCostBreakdownForMonth_(jItem, d, amt, isPassThroughMode);
        for (const b of breakdown) {
          expanded.push({
            name: b.vendor,
            vendor: b.vendor,
            isVendorTbc: b.isVendorTbc,
            isPassThrough: b.isPassThrough,
            isDirectCost: true,
            client: jItem.client || "",
            jobName: jItem.name || "",
            jobLabel,
            detail: jobDetail,
            amount: b.amount,
            status: jItem.status,
            type: jItem.type,
            likelihood: jItem.likelihood,
            ...(jItem.jobTarget ? { jobTarget: jItem.jobTarget } : {}),
          });
        }
      }
      return expanded;
    };

    let items = count > 1
      ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandDirCostsForDate)
      : expandDirCostsForDate(effectiveDate);

    items.sort((a, b) => {
      const vCmp = String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
      if (vCmp !== 0) return vCmp;
      return String(a.jobLabel || "").localeCompare(String(b.jobLabel || ""), undefined, { sensitivity: "base" });
    });

    const nbDcAmt = calcNbDirectCosts(effectiveDate, count > 1 ? count : 1);
    if (Math.abs(nbDcAmt) >= 0.01) {
      items.push({
        name: "New business to find",
        client: "",
        detail: directCostsMode === "Pass-through"
          ? "Pass-through costs on new business to find"
          : "Direct costs on new business to find",
        amount: nbDcAmt,
      });
    }

    const totalJobs = items.reduce((s, i) => s + i.amount, 0);
    let drift = Math.round((parseMoney(cellValue, ccySep) - totalJobs) * 100) / 100;
    const hasDriftAdj = Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({ name: "Rounding adjustment", amount: drift });
    }

    return {
      title: directCostsMode === "Pass-through" ? "Pass-through costs" : "Direct costs",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalJobs, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 6. Overhead & Delivery Expenses (NO VAT or Timing per user instructions)
  if (ddType === "expNonDel" || ddType === "expDel" || ddType === "expCombined") {
    const includeAllExp = ddType === "expCombined";
    const isDel = ddType === "expDel";
    const allOutgoingsExpenses = keyData.outgoings?.expenses || [];
    const expenses = includeAllExp
      ? allOutgoingsExpenses
      : allOutgoingsExpenses.filter((e) => (isDel ? e.isDelivery : !e.isDelivery));
    const targetYear = effectiveDate.getFullYear();
    const targetMonth = effectiveDate.getMonth();
    const monthCount = count > 1 ? count : 1;

    const txnsByMonth = keyData.outgoings?.transactionsByMonth || {};
    const normCategory = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const sumVec = (arr) => r2((arr || []).reduce((s, v) => s + (Number(v) || 0), 0));
    const monthDates = Array.from({ length: monthCount }, (_, i) => new Date(targetYear, targetMonth + i, 1));
    const periodYms = monthDates.map((d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    const lastDayLabel = (idx) => {
      const d = monthDates[idx] || new Date(targetYear, targetMonth + idx, 1);
      return DeepDiveEngine.formatShortDate(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    };

    // Map all outgoings categories by normCategory to quickly look up isDelivery status
    const allExpMap = new Map();
    allOutgoingsExpenses.forEach((e) => {
      allExpMap.set(normCategory(e.name), e);
    });

    const rawRecords = expenses.map((e) => {
      const eNorm = normCategory(e.name);
      const monthlyBaseline = new Array(monthCount).fill(0);
      const monthlyTxnSum = new Array(monthCount).fill(0);
      const monthlyMatched = new Array(monthCount).fill(false);
      const categoryTxns = [];

      for (let i = 0; i < monthCount; i++) {
        const currDate = monthDates[i];
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        const eHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
        if (eHit) { foundY = eHit.y; foundC = eHit.c; }
        const allocs = e.rawAllocations?.[foundY] || e.allocations?.[foundY] || e.rawMonthlyAllocations || e.monthlyAllocations || [];
        let monthAllocAmt = parseMoney(allocs[foundC] || 0, ccySep);

        // Extract transactions for this month matching category name
        const mList = txnsByMonth[foundY]?.[foundC] || [];
        let matchedInMonth = false;
        let txnMonthSum = 0;
        mList.forEach((t) => {
          if (normCategory(t.c) === eNorm) {
            matchedInMonth = true;
            const tAmt = t.n !== undefined ? Number(t.n) : Number(t.g || 0);
            const cleanAmt = isNaN(tAmt) ? 0 : tAmt;
            txnMonthSum += cleanAmt;
            categoryTxns.push({
              date: t.d || "",
              supplier: t.s || "",
              ref: t.r || "",
              net: t.n || 0,
              vat: t.v || 0,
              gross: t.g || 0,
              amount: t.n !== undefined ? t.n : (t.g || 0),
              datePaid: t.p || "",
              isUnreconciled: Boolean(t.u),
            });
          }
        });

        // If the sheet cell was rounded to the nearest pound when written, but matched transactions carry exact pence
        if (
          matchedInMonth &&
          Math.abs(monthAllocAmt - Math.round(monthAllocAmt)) < 0.001 &&
          Math.abs(txnMonthSum - monthAllocAmt) <= 1 &&
          Math.abs(txnMonthSum - Math.round(txnMonthSum)) >= 0.001
        ) {
          monthAllocAmt = r2(txnMonthSum);
        }

        monthlyBaseline[i] = r2(monthAllocAmt);
        monthlyTxnSum[i] = r2(txnMonthSum);
        monthlyMatched[i] = matchedInMonth;

        // Synthesize a transaction entry for depreciation or recharged expenses system rows when no P&L txn exists
        const isMonthReconciled =
          Boolean(keyData.outgoings?.reconciledMonths?.[foundY]?.[foundC]) || mList.length > 0;
        const isRechForecast = eNorm === "recharged expenses (forecast)";
        const isRechRecovery = eNorm === "recharged expenses recovery";
        if (!matchedInMonth && Math.abs(monthAllocAmt) >= 0.01 && ((eNorm.includes("depreciation") && isMonthReconciled) || isRechForecast || isRechRecovery)) {
          const synthSupplier = isRechForecast
            ? "Recharged expenses forecast (from Confirmed jobs)"
            : isRechRecovery
              ? "Recharged expenses offset (contra recovery)"
              : "Depreciation (from P&L)";
          categoryTxns.push({
            date: lastDayLabel(i),
            supplier: synthSupplier,
            ref: (isRechForecast || isRechRecovery) ? "System" : "P&L",
            net: monthAllocAmt,
            vat: 0,
            gross: monthAllocAmt,
            amount: monthAllocAmt,
            datePaid: "",
            isUnreconciled: false,
          });
          monthlyTxnSum[i] = r2(monthlyTxnSum[i] + monthAllocAmt);
        }
      }

      return {
        rawExpense: e,
        outgoingItemUuid: e.outgoingItemUuid || e.id || null,
        name: e.name,
        isCommissionPhasingRow: Boolean(e.isCommissionPhasingRow || isCommissionPhasingItem(e)),
        isEmployeeCommissionRow: Boolean(e.isEmployeeCommissionRow || isEmployeeCommissionItem(e)),
        commissionExclusiveRow: Boolean(e.commissionExclusiveRow),
        hasCommissionProjected: Boolean(e.hasCommissionProjected),
        commissionPhasingByTarget: e.commissionPhasingByTarget || e.raw_scalars?._commissionPhasingByTarget || null,
        monthlyBaseline,
        monthlyTxnSum,
        monthlyMatched,
        scenarioDeltas: new Array(monthCount).fill(0),
        categoryTxns,
      };
    });

    // For any category in transactionsByMonth that is NOT on Outgoings at all,
    // only include it if its category delivery classification matches isDel!
    const unmappedCatMap = new Map(); // normCat -> { name, txns, monthlyBaseline, monthlyTxnSum }

    for (let i = 0; i < monthCount; i++) {
      const currDate = monthDates[i];
      let foundY = yearIndex;
      let foundC = (mIdx + i) % 12;
      const uHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (uHit) { foundY = uHit.y; foundC = uHit.c; }

      const mList = txnsByMonth[foundY]?.[foundC] || [];
      mList.forEach((t) => {
        const norm = normCategory(t.c);
        if (norm && !allExpMap.has(norm)) {
          // Ignore categories that belong to salaries, pensions, payroll, tax, dividends, or balance sheet
          const isNonExpense =
            norm.includes("pension") ||
            norm.includes("salary") ||
            norm.includes("salaries") ||
            norm.includes("wages") ||
            norm.includes("paye") ||
            norm.includes("nic") ||
            norm.includes("national insurance") ||
            norm.includes("director") ||
            norm.includes("dividend") ||
            norm.includes("corporation tax") ||
            norm.includes("tax") ||
            norm.includes("vat") ||
            norm.includes("loan") ||
            norm.includes("bank") ||
            norm.includes("capital");

          if (isNonExpense) return;

          // Check if unknown category is delivery vs non-delivery
          const isCategoryDelivery = norm.includes("cost of sale") || norm.includes("direct expense") || norm.includes("direct cost");
          if (includeAllExp || isCategoryDelivery === isDel) {
            if (!unmappedCatMap.has(norm)) {
              unmappedCatMap.set(norm, {
                name: t.c,
                txns: [],
                monthlyBaseline: new Array(monthCount).fill(0),
                monthlyTxnSum: new Array(monthCount).fill(0),
              });
            }
            const entry = unmappedCatMap.get(norm);
            const tVal = Number(t.n !== undefined ? t.n : (t.g || 0)) || 0;
            entry.monthlyBaseline[i] = r2(entry.monthlyBaseline[i] + tVal);
            entry.monthlyTxnSum[i] = r2(entry.monthlyTxnSum[i] + tVal);
            entry.txns.push({
              date: t.d || "",
              supplier: t.s || "",
              ref: t.r || "",
              net: t.n || 0,
              vat: t.v || 0,
              gross: t.g || 0,
              amount: t.n !== undefined ? t.n : (t.g || 0),
              datePaid: t.p || "",
              isUnreconciled: Boolean(t.u),
            });
          }
        }
      });
    }

    unmappedCatMap.forEach(({ name, txns, monthlyBaseline, monthlyTxnSum }) => {
      rawRecords.push({
        rawExpense: null,
        outgoingItemUuid: null,
        name,
        isCommissionPhasingRow: isCommissionPhasingItem({ name }),
        isEmployeeCommissionRow: isEmployeeCommissionItem({ name }),
        commissionExclusiveRow: false,
        hasCommissionProjected: false,
        commissionPhasingByTarget: null,
        monthlyBaseline,
        monthlyTxnSum,
        monthlyMatched: monthlyBaseline.map(() => true),
        scenarioDeltas: new Array(monthCount).fill(0),
        categoryTxns: txns,
      });
    });

    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      const mapArrs = includeAllExp
        ? [sm.commExpByCategoryDel, sm.commExpByCategoryNonDel]
        : [isDel ? sm.commExpByCategoryDel : sm.commExpByCategoryNonDel];
      const deltaByCatNorm = new Map();

      for (let i = 0; i < monthCount; i++) {
        const currDate = monthDates[i];
        let foundY = yearIndex;
        let foundC = (mIdx + i) % 12;
        if (keyData.outgoings?.headers && outgHeaderYmMap.size > 0) {
          const eHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
          if (eHit) {
            foundY = eHit.y;
            foundC = eHit.c;
          }
        }
        if (foundY !== yearIndex || foundC < 0 || foundC >= 12) continue;
        for (const mapArr of mapArrs) {
          if (!Array.isArray(mapArr)) continue;
          const monthMap = mapArr[foundC];
          if (!monthMap || typeof monthMap !== "object") continue;
          for (const [catName, dVal] of Object.entries(monthMap)) {
            const dNum = r2(Number(dVal) || 0);
            if (Math.abs(dNum) < 0.005) continue;
            const nKey = normCategory(catName);
            let cur = deltaByCatNorm.get(nKey);
            if (!cur) {
              cur = { name: catName, monthly: new Array(monthCount).fill(0) };
              deltaByCatNorm.set(nKey, cur);
            }
            cur.monthly[i] = r2(cur.monthly[i] + dNum);
          }
        }
      }

      deltaByCatNorm.forEach(({ name: catName, monthly }, nKey) => {
        if (!monthly.some((v) => Math.abs(v) >= 0.005)) return;
        const existingRec = rawRecords.find((r) => normCategory(r.name) === nKey);
        if (existingRec) {
          for (let i = 0; i < monthCount; i++) {
            existingRec.monthlyBaseline[i] = r2(existingRec.monthlyBaseline[i] + monthly[i]);
            existingRec.scenarioDeltas[i] = r2(existingRec.scenarioDeltas[i] + monthly[i]);
          }
        } else {
          rawRecords.push({
            rawExpense: null,
            outgoingItemUuid: null,
            name: catName,
            isCommissionPhasingRow: isCommissionPhasingItem({ name: catName }),
            isEmployeeCommissionRow: isEmployeeCommissionItem({ name: catName }),
            commissionExclusiveRow: false,
            hasCommissionProjected: false,
            commissionPhasingByTarget: null,
            monthlyBaseline: [...monthly],
            monthlyTxnSum: new Array(monthCount).fill(0),
            monthlyMatched: new Array(monthCount).fill(false),
            scenarioDeltas: [...monthly],
            categoryTxns: [],
          });
        }
      });
    }

    const folded = foldCommissionExpenseScope({
      items: rawRecords,
      periodCount: monthCount,
      periodYms,
      commissionsMeta: keyData.outgoings?.commissionsMeta || null,
      getMonthlyBaseline: (rec) => rec.monthlyBaseline,
      getPhasingByTarget: (rec) => rec.commissionPhasingByTarget || null,
      hasItemTransactions: (rec) => rec.categoryTxns.length > 0,
    });

    const items = [];

    const pushPlainRecord = (rec, valsVec) => {
      const totalAmt = sumVec(valsVec);
      const txns = [...rec.categoryTxns];
      const totalScenDelta = sumVec(rec.scenarioDeltas);
      if (txns.length > 0 && Math.abs(totalScenDelta) >= 0.01) {
        txns.push({
          date: "",
          supplier: "Scenario pipeline commission adjustment",
          ref: "Scenario",
          net: totalScenDelta,
          vat: 0,
          gross: totalScenDelta,
          amount: totalScenDelta,
          datePaid: "",
          isUnreconciled: false,
        });
      }
      if (Math.abs(totalAmt) >= 0.01 || txns.length > 0) {
        items.push({
          name: rec.name,
          detail: "",
          amount: totalAmt,
          transactions: txns,
        });
      }
    };

    for (const reg of folded.regularItems) {
      pushPlainRecord(reg.item, reg.monthly);
    }
    for (const inact of folded.inactiveExt) {
      if (inact.item.categoryTxns.length > 0) {
        pushPlainRecord(inact.item, inact.baseline);
      }
    }

    const buildSynthBaselineTxns = (rec, catDisplayName, baselineVec, { includeForecastSynth = true, prefixCat = false } = {}) => {
      const txns = (rec.categoryTxns || []).map((t) =>
        prefixCat && t.supplier
          ? { ...t, supplier: `${catDisplayName} · ${t.supplier}` }
          : { ...t }
      );
      for (let i = 0; i < monthCount; i++) {
        const remBase = r2((baselineVec[i] || 0) - (rec.monthlyTxnSum[i] || 0) - (rec.scenarioDeltas[i] || 0));
        if (includeForecastSynth && Math.abs(remBase) >= 0.01) {
          txns.push({
            date: lastDayLabel(i),
            supplier: `${catDisplayName} (forecast)`,
            ref: "Forecast",
            net: remBase,
            vat: 0,
            gross: remBase,
            amount: remBase,
            datePaid: "",
            isUnreconciled: false,
          });
        }
        const sd = r2(rec.scenarioDeltas[i] || 0);
        if (Math.abs(sd) >= 0.01 && (includeForecastSynth || rec.categoryTxns.length > 0)) {
          txns.push({
            date: lastDayLabel(i),
            supplier: prefixCat
              ? `${catDisplayName} — Scenario pipeline commission adjustment`
              : "Scenario pipeline commission adjustment",
            ref: "Scenario",
            net: sd,
            vat: 0,
            gross: sd,
            amount: sd,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      }
      return txns;
    };

    const buildRecognisedJobTxns = (targetItems) => {
      const commDetails = keyData.outgoings?.commissionExpenseDetails || null;
      if (!commDetails) return null;
      const jobSeries = resolveCommissionJobSeriesForScope(commDetails, {
        targetItems,
        periodYms,
        isDel,
        includeAll: includeAllExp,
      });
      if (jobSeries.length === 0) return null;
      const out = [];
      for (const js of jobSeries) {
        const recTot = sumVec(js.monthlyRecognised);
        if (Math.abs(recTot) < 0.01) continue;
        const baseTot = sumVec(js.monthlyBaseline);
        const phTot = sumVec(js.monthlyPhasing);
        out.push({
          date: "",
          supplier: `${js.payee} · ${js.jobLabel}`,
          ref: formatCommissionRecognisedDetail({
            baseline: baseTot,
            phasing: phTot,
            spanLabel: js.spanLabel,
            formatAmt: (n) => formatMoney(n, 0, ccySymbol, ccySep),
          }),
          net: recTot,
          vat: 0,
          gross: recTot,
          amount: recTot,
          datePaid: "",
          isUnreconciled: false,
          ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
        });
      }
      return out.sort((a, b) =>
        String(a.supplier || "").localeCompare(String(b.supplier || ""), undefined, {
          sensitivity: "base",
          numeric: true,
        })
      );
    };

    if (folded.mode === "employee_only") {
      const empTxns = [];
      for (let i = 0; i < monthCount; i++) {
        const amt = r2(folded.empCommMonthly[i] || 0);
        if (Math.abs(amt) >= 0.01) {
          empTxns.push({
            date: lastDayLabel(i),
            supplier: "Employee commissions (from Commissions)",
            ref: "System",
            net: amt,
            vat: 0,
            gross: amt,
            amount: amt,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      }
      const empTot = sumVec(folded.empCommMonthly);
      if (Math.abs(empTot) >= 0.01 || empTxns.length > 0) {
        items.push({
          name: "Employee commissions",
          detail: "",
          amount: empTot,
          transactions: empTxns,
        });
      }
    } else if (folded.mode === "multi_external_unphased") {
      for (const ext of folded.activeExt) {
        pushPlainRecord(ext.item, ext.baseline);
      }
    } else if (folded.mode === "single_external") {
      const ext = folded.activeExt[0];
      const rec = ext.item;
      const netTot = sumVec(ext.netValues);
      const recognisedTxns = ext.hasPhasing ? buildRecognisedJobTxns([rec]) : null;
      let txns = [];
      if (recognisedTxns && recognisedTxns.length > 0) {
        txns = [...recognisedTxns];
        const recSum = r2(txns.reduce((s, t) => s + (Number(t.amount) || 0), 0));
        const rem = r2(netTot - recSum);
        if (Math.abs(rem) >= 0.01) {
          txns.push({
            date: "",
            supplier: "Other / manual expenses",
            ref: "Unallocated",
            net: rem,
            vat: 0,
            gross: rem,
            amount: rem,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      } else {
        txns = buildSynthBaselineTxns(rec, ext.name, ext.baseline, {
          includeForecastSynth: ext.hasPhasing,
          prefixCat: false,
        });
        if (ext.hasPhasing) {
          for (let i = 0; i < monthCount; i++) {
            const pAmt = r2(ext.attributedPhasing[i] || 0);
            if (Math.abs(pAmt) >= 0.01) {
              txns.push({
                date: lastDayLabel(i),
                supplier: "Commission phasing (from Commissions)",
                ref: "System",
                net: pAmt,
                vat: 0,
                gross: pAmt,
                amount: pAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
      }
      if (Math.abs(netTot) >= 0.01 || txns.length > 0) {
        items.push({
          name: ext.name,
          detail: "",
          amount: netTot,
          transactions: txns,
        });
      }
    } else if (folded.mode === "unified_commissions") {
      const unifiedTot = sumVec(folded.unifiedNetValues);
      const recognisedTxns = folded.hasPhasingTotal
        ? buildRecognisedJobTxns(folded.activeExt.map((e) => e.item))
        : null;
      let commTxns = [];
      if (recognisedTxns && recognisedTxns.length > 0) {
        commTxns = [...recognisedTxns];
        if (folded.hasEmpActivity) {
          const empTot = sumVec(folded.empCommMonthly);
          if (Math.abs(empTot) >= 0.01) {
            commTxns.push({
              date: "",
              supplier: "Employee commissions",
              ref: "Recognised employee commissions",
              net: empTot,
              vat: 0,
              gross: empTot,
              amount: empTot,
              datePaid: "",
              isUnreconciled: false,
            });
          }
        }
        const recSum = r2(commTxns.reduce((s, t) => s + (Number(t.amount) || 0), 0));
        const rem = r2(unifiedTot - recSum);
        if (Math.abs(rem) >= 0.01) {
          commTxns.push({
            date: "",
            supplier: "Other / manual expenses",
            ref: "Unallocated",
            net: rem,
            vat: 0,
            gross: rem,
            amount: rem,
            datePaid: "",
            isUnreconciled: false,
          });
        }
      } else {
        const prefixExt = folded.activeExt.length > 1;
        for (const ext of folded.activeExt) {
          const lbl = resolveUnifiedExternalChildLabel(ext.name);
          commTxns.push(
            ...buildSynthBaselineTxns(ext.item, lbl, ext.baseline, {
              includeForecastSynth: true,
              prefixCat: prefixExt,
            })
          );
        }
        if (folded.hasEmpActivity) {
          for (let i = 0; i < monthCount; i++) {
            const empAmt = r2(folded.empCommMonthly[i] || 0);
            if (Math.abs(empAmt) >= 0.01) {
              commTxns.push({
                date: lastDayLabel(i),
                supplier: "Employee commissions (from Commissions)",
                ref: "System",
                net: empAmt,
                vat: 0,
                gross: empAmt,
                amount: empAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
        if (folded.hasPhasingTotal) {
          for (let i = 0; i < monthCount; i++) {
            const pAmt = r2(folded.totalPhasing[i] || 0);
            if (Math.abs(pAmt) >= 0.01) {
              commTxns.push({
                date: lastDayLabel(i),
                supplier: "Commission phasing (from Commissions)",
                ref: "System",
                net: pAmt,
                vat: 0,
                gross: pAmt,
                amount: pAmt,
                datePaid: "",
                isUnreconciled: false,
              });
            }
          }
        }
      }
      if (Math.abs(unifiedTot) >= 0.01 || commTxns.length > 0) {
        items.push({
          name: "Commissions",
          detail: "",
          amount: unifiedTot,
          transactions: commTxns,
        });
      }
    }

    if (includeAllExp && !effectiveIncomeMode && directCostsMode !== "Contractors") {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const expandPtDcForDate = (d) =>
        DeepDiveEngine.getJobsForMonth(
          allJobs,
          d,
          "dirCosts",
          false,
          isScenarioView,
          scenariosConfig,
          effectiveSplitEnabled,
          effectiveSpreadMethod,
          ccySep
        );
      const ptList = count > 1
        ? DeepDiveEngine.aggregatePeriods(effectiveDate, count, expandPtDcForDate)
        : expandPtDcForDate(effectiveDate);
      const ptTotal = Math.round((ptList.reduce((s, x) => s + (x.amount || 0), 0) + calcNbDirectCosts(effectiveDate, monthCount)) * 100) / 100;
      if (Math.abs(ptTotal) >= 0.01) {
        items.push({ name: "Pass-through costs", detail: "", amount: ptTotal });
      }
    }

    const totalExp = items.reduce((s, i) => s + i.amount, 0);
    let manualExpAdj = 0;
    if (isScenarioView && scenariosConfig?.scenarioMeta) {
      const sm = scenariosConfig.scenarioMeta;
      if (includeAllExp) {
        const readSum = (arr) =>
          !Array.isArray(arr)
            ? 0
            : count > 1
              ? arr.reduce((s, v) => s + (Number(v) || 0), 0)
              : (monthIndex >= 0 && monthIndex < 12 ? Number(arr[monthIndex]) || 0 : 0);
        manualExpAdj = readSum(sm.adjDelExp) + readSum(sm.adjNonDelExp);
      } else {
        const adjArr = isDel ? sm.adjDelExp : sm.adjNonDelExp;
        if (adjArr) {
          if (count > 1) {
            manualExpAdj = adjArr.reduce((s, v) => s + (Number(v) || 0), 0);
          } else if (monthIndex >= 0 && monthIndex < 12) {
            manualExpAdj = Number(adjArr[monthIndex]) || 0;
          }
        }
      }
    }
    if (isScenarioView && Math.abs(manualExpAdj) >= 0.01) {
      items.push({ name: "Manual scenario adjustment", amount: manualExpAdj });
    }
    let drift = Math.round((parseMoney(cellValue, ccySep) - (totalExp + manualExpAdj)) * 100) / 100;
    const hasDriftAdj = Math.abs(drift) > 2;
    if (hasDriftAdj) {
      items.push({
        name: isScenarioView && !scenariosConfig?.scenarioMeta ? "Manual scenario adjustment" : "Rounding adjustment",
        amount: drift,
      });
    }

    // Sort categories alphabetically by name, keeping any adjustment line at the bottom
    items.sort((a, b) => {
      const isAdjA = a.name.toLowerCase().includes("adjustment");
      const isAdjB = b.name.toLowerCase().includes("adjustment");
      if (isAdjA && !isAdjB) return 1;
      if (!isAdjA && isAdjB) return -1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

    return {
      title: includeAllExp ? "Other expenses" : (isDel ? "Delivery expenses" : "Non-delivery expenses"),
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalExp + manualExpAdj, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 7. Dividends (Performance)
  if (ddType === "dividends") {
    const dividends = keyData.outgoings?.dividends || [];
    const items = dividends
      .map((d) => {
        const allocs = d.rawAllocations?.[yearIndex] || d.allocations?.[yearIndex] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
        const amt = isFYTotal
          ? parseMoney(d.totals?.[yearIndex] || 0, keyData?.thousandsSeparator)
          : parseMoney(allocs[monthIndex] || "0", keyData?.thousandsSeparator);
        return {
          name: d.name,
          amount: Math.round(amt * 100) / 100,
        };
      })
      .filter((item) => item.amount > 0);

    const totalDivs = items.reduce((s, i) => s + i.amount, 0);
    const divDrift = Math.round((parseMoney(cellValue) - totalDivs) * 100) / 100;

    return {
      title: "Dividends as salary",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, totalDivs, Math.abs(divDrift) > 2, items.length > 0),
      items,
      sections: null,
    };
  }

  const appendItemizedOrFallbackCashAdjustment_ = (targetList, driftVal, { asSection = false, tolerance = 2 } = {}) => {
    const rawList = Array.isArray(adjustmentItems) ? adjustmentItems.filter((it) => it && typeof it === "object") : [];
    const list = rawList.filter((it) => !it.supersededByRecon);
    const driftRounded = Math.round((Number(driftVal) || 0) * 100) / 100;
    if (list.length > 0) {
      let sumNonPinDeltas = 0;
      for (const it of list) {
        if ((it.effectMode || "delta") !== "pin_total" && (it.effectMode || "delta") !== "recon_pin") {
          sumNonPinDeltas += Number(it.amount) || 0;
        }
      }
      let displayedSum = 0;
      for (const it of list) {
        const mode = it.effectMode || "delta";
        const isPin = mode === "pin_total" || mode === "recon_pin";
        const hasResolvedDelta = Number.isFinite(Number(it.resolvedDelta));
        const amt = hasResolvedDelta
          ? Math.round(Number(it.resolvedDelta) * 100) / 100
          : isPin
            ? Math.round((driftRounded - sumNonPinDeltas) * 100) / 100
            : Math.round((Number(it.amount) || 0) * 100) / 100;
        displayedSum += amt;
        const cleanTitle = String(it.displayTitle || it.title || "Forecast adjustment").trim();
        const cleanNote = String(it.fullDescription ?? it.clientNote ?? "").trim();
        const showSub = Boolean(cleanNote && cleanNote !== cleanTitle);
        if (asSection) {
          targetList.push({
            id: it.id,
            title: cleanTitle,
            ...(it.sourceBadge ? { sourceBadge: it.sourceBadge } : {}),
            ...(showSub ? { subtitle: cleanNote } : {}),
            amount: amt,
            isAdjustment: true,
            adjustmentItem: it,
          });
        } else {
          const fullLabel = showSub ? `${cleanTitle} — ${cleanNote}` : cleanTitle;
          targetList.push({
            id: it.id,
            name: fullLabel,
            amount: amt,
            isAdjustment: true,
            adjustmentItem: it,
          });
        }
      }
      const residual = Math.round((driftRounded - displayedSum) * 100) / 100;
      if (Math.abs(residual) > Math.max(tolerance, 1)) {
        if (asSection) {
          targetList.push({
            title: "Forecast adjustment",
            amount: residual,
            isAdjustment: true,
          });
        } else {
          targetList.push({
            name: "Forecast adjustment",
            amount: residual,
            isAdjustment: true,
          });
        }
      }
      return true;
    }
    if (Math.abs(driftRounded) > tolerance) {
      if (asSection) {
        targetList.push({
          title: formatAdjustmentLabel("Manual adjustment", cellNote),
          amount: driftRounded,
          isAdjustment: true,
        });
      } else {
        targetList.push({
          name: formatAdjustmentLabel("Manual adjustment", cellNote),
          amount: driftRounded,
          isAdjustment: true,
        });
      }
      return true;
    }
    return false;
  };

  // 8. Confirmed Cash Incoming (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashConfInflow" || ddType === "cashConfInc" || ddType === "confCash") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, "confCash", tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      name: j.name,
      client: j.client,
      desc: j.desc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: false,
      isPartPayment: j.isPartPayment || false,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Confirmed cash incoming",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 9. Pipeline Cash Incoming (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashPipeInflow" || ddType === "cashPipeInc" || ddType === "pipeCash") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, "pipeCash", tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      name: j.name,
      client: j.client,
      desc: j.desc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: true,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Pipeline cash incoming",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 10. Cash Salaries Outflows (Matching WebApp.html lines 17150-17185)
  if (ddType === "cashSalaries" || ddType === "salCash") {
    if (isRestricted) {
      return {
        title: "Salary payments",
        period: periodLabel,
        total: cellValue,
        items: [],
        sections: [
          {
            title: "Salary payments",
            amount: parseMoney(cellValue),
            isAccordion: false,
          },
        ],
      };
    }

    const items = CashDeepDiveEngine.getSalariesCash(effectiveDate, keyData.salaries, keyData);
    let total = items.reduce((sum, item) => sum + item.amount, 0);

    const targetCellVal = parseMoney(cellValue);
    const drift = Math.round((targetCellVal - total) * 100) / 100;
    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: "Salaries outgoing",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 11. Cash Contractors (Matching WebApp.html lines 17132-17149; merges job direct costs in Contractors mode)
  if (ddType === "cashContractors" || ddType === "conCash" || ddType === "conCash_incl" || ddType === "conCash_excl") {
    const actualConType = ddType === "conCash_excl" ? "conCash_excl" : "conCash_incl";
    const outgoingsItemsRaw = CashDeepDiveEngine.getOutgoingsCash(effectiveDate, actualConType, keyData, tenantVatRate);
    const isNotesMode = String(
      keyData?.outgoingsMeta?.contractorSource || keyData?.outgoings?.contractorSource || ""
    ).toLowerCase().includes("notes");

    let outgoingsItems = outgoingsItemsRaw;
    if (isNotesMode && outgoingsItemsRaw.length > 0) {
      const groupedMap = new Map();
      for (const it of outgoingsItemsRaw) {
        const isCos = /^making\s+up\s+cos\b/i.test(String(it?.name || "").trim());
        const gKey = isCos ? "making_up_cos" : (it.contractorKey || String(it.vendor || it.name || "").trim().toLowerCase());
        if (!groupedMap.has(gKey)) groupedMap.set(gKey, []);
        groupedMap.get(gKey).push(it);
      }
      outgoingsItems = [];
      for (const groupItems of groupedMap.values()) {
        if (groupItems.length === 1) {
          outgoingsItems.push(groupItems[0]);
          continue;
        }
        const sortedGroup = [...groupItems].sort((a, b) => {
          const da = CashDeepDiveEngine.parsePayDate(a.payDate);
          const db = CashDeepDiveEngine.parsePayDate(b.payDate);
          const ta = da ? da.getTime() : 0;
          const tb = db ? db.getTime() : 0;
          return ta - tb;
        });
        const first = sortedGroup[0];
        const sumGross = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.amount) || 0), 0) * 100) / 100;
        const sumNet = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.amountNet) || 0), 0) * 100) / 100;
        const sumVat = Math.round(sortedGroup.reduce((s, x) => s + (Number(x.vatAmount) || 0), 0) * 100) / 100;
        outgoingsItems.push({
          ...first,
          name: first.vendor || first.name,
          vendor: first.vendor || first.name,
          client: first.vendor || first.name,
          desc: "",
          itemDesc: "",
          status: "",
          amount: sumGross,
          grossAmount: sumGross,
          amountNet: sumNet,
          vatAmount: sumVat,
          isCash: true,
          transactions: sortedGroup.map((tx) => {
            const st = String(tx.status || "").trim();
            const isPaid = st.toLowerCase() === "paid" || st.toLowerCase() === "complete";
            const statusLabel = st
              ? (tx.isPartPayment && st.toLowerCase() === "paid" ? "Paid (part)" : st)
              : "";
            const baseDesc = tx.desc || (tx.isPlaceholder ? "Forecast" : "Payment");
            return {
              date: isPaid ? (tx.payDateStr || "") : (tx.payDateStr ? `Expected: ${tx.payDateStr}` : "—"),
              paidDate: isPaid ? (tx.payDateStr || "") : "",
              supplier: statusLabel && !isPaid ? `${baseDesc} (${statusLabel})` : baseDesc,
              ref: "",
              net: Math.abs(Number(tx.amountNet) || 0),
              vat: Math.abs(Number(tx.vatAmount) || 0),
              gross: Math.abs(Number(tx.amount) || 0),
              amount: Number(tx.amount) || 0,
              isCash: true,
            };
          }),
        });
      }
      outgoingsItems.sort((a, b) => {
        const aCos = /^making\s+up\s+cos\b/i.test(String(a?.name || "").trim());
        const bCos = /^making\s+up\s+cos\b/i.test(String(b?.name || "").trim());
        if (aCos !== bCos) return aCos ? 1 : -1;
        return String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
      });
    }

    const isContractorsMode = !effectiveIncomeMode && directCostsMode === "Contractors";
    let list = outgoingsItems;

    if (isContractorsMode) {
      const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
      const actualDirType = ddType === "conCash_excl" ? "dirCash_excl" : "cashDirCosts";
      const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, actualDirType, tenantVatRate, false);
      if (jobCash.length > 0) {
        const mappedJobItems = jobCash.map((j) => ({
          isDirectCost: true,
          isJobDirectCost: true,
          name: j.vendor || j.name,
          vendor: j.vendor || "",
          isVendorTbc: Boolean(j.isVendorTbc),
          isPassThrough: false,
          billDesc: j.billDesc || "",
          client: j.client,
          jobName: j.name || "",
          jobLabel: j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || "")),
          desc: j.billDesc || "",
          payDate: j.payDate,
          payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
          status: j.status || "",
          amount: j.amount,
          isPipeline: false,
          isPartPayment: j.isPartPayment || false,
          ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
        }));
        const combined = [...outgoingsItems, ...mappedJobItems];
        const operational = [];
        const makingUpCosItems = [];
        for (const it of combined) {
          if (/^making\s+up\s+cos\b/i.test(String(it?.name || "").trim())) makingUpCosItems.push(it);
          else operational.push(it);
        }
        operational.sort((a, b) => {
          return String(a.vendor || a.name || "").localeCompare(String(b.vendor || b.name || ""), undefined, { sensitivity: "base" });
        });
        list = [...operational, ...makingUpCosItems];
      }
    }

    const targetCellVal = parseMoney(cellValue);
    const total = list.reduce((sum, item) => sum + item.amount, 0);
    const drift = Math.round((targetCellVal - total) * 100) / 100;

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(list, drift, { tolerance: 2 });

    return {
      title: "Contractors outgoing",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, list.length > 0),
      items: list,
      sections: null,
    };
  }

  // 12. Cash Direct / Pass-through Costs (Matching WebApp.html lines 17118-17131)
  if (ddType === "cashDirCosts" || ddType === "dirCash" || ddType === "dirCash_incl" || ddType === "dirCash_excl" || ddType === "cashDirCostsExcl") {
    const allJobs = keyData.jobs?.all || [...(keyData.jobs?.confirmed || []), ...(keyData.jobs?.pipeline || [])];
    const actualDirType = (ddType === "dirCash_excl" || ddType === "cashDirCostsExcl") ? "dirCash_excl" : "cashDirCosts";
    const isPassThroughCash = effectiveIncomeMode || directCostsMode === "Pass-through";
    const jobCash = CashDeepDiveEngine.getJobCash(allJobs, effectiveDate, actualDirType, tenantVatRate, isPassThroughCash);
    const targetCellVal = parseMoney(cellValue);
    const sumItems = jobCash.reduce((s, i) => s + i.amount, 0);
    const drift = Math.round((targetCellVal - sumItems) * 100) / 100;

    const items = jobCash.map((j) => ({
      isDirectCost: true,
      name: j.vendor || j.name,
      vendor: j.vendor || "",
      isVendorTbc: Boolean(j.isVendorTbc),
      isPassThrough: Boolean(j.isPassThrough),
      billDesc: j.billDesc || "",
      client: j.client,
      jobName: j.name || "",
      jobLabel: j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || "")),
      desc: j.billDesc || "",
      payDate: j.payDate,
      payDateStr: DeepDiveEngine.formatShortDate(j.payDate),
      status: j.status || "",
      amount: j.amount,
      isPipeline: false,
      isPartPayment: j.isPartPayment || false,
      ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
    }));

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(items, drift, { tolerance: 2 });

    return {
      title: isPassThroughCash ? "Pass-through cost payments" : "Direct cost payments",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sumItems, hasDriftAdj, items.length > 0),
      items,
      sections: null,
    };
  }

  // 13. Cash Outgoings / Other Expenses (Matching WebApp.html lines 17132-17149)
  if (ddType === "cashOutgoings" || ddType === "expCash") {
    const list = CashDeepDiveEngine.getOutgoingsCash(effectiveDate, "expCash", keyData, tenantVatRate);
    const targetCellVal = parseMoney(cellValue);
    const total = list.reduce((sum, item) => sum + (item.amount || 0), 0);
    const drift = Math.round((targetCellVal - total) * 100) / 100;

    const hasDriftAdj = appendItemizedOrFallbackCashAdjustment_(list, drift, { tolerance: 0.05 });

    return {
      title: "Other expenses",
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, total, hasDriftAdj, list.length > 0),
      items: list,
      sections: null,
    };
  }

  // 14. Cash Dividends & 15. Flat Cash Flow Detail Rows (Matching WebApp.html lines 17272-17283)
  const cashFlatTitles = {
    cashDividends: "Dividends as salary",
    divCash: "Dividends as salary",
    taxCash: "Corporation tax",
    vatCash: "VAT",
    nonOpIncCash: "Non-operating income",
    nonOpExpCash: "Non-operating expenses",
    otherMoveCash: "Other cash movements",
    cashTaxes: "Tax payments",
    cashOther: "Other cash movements",
  };

  if (cashFlatTitles[ddType]) {
    const isTransfersTax = String(
      keyData?.outgoingsMeta?.taxPaymentMethod || keyData?.taxPaymentMethod || ""
    )
      .trim()
      .toLowerCase()
      .includes("transfer");
    const displayTitle =
      ddType === "cashTaxes" && isTransfersTax ? "Tax transfers" : cashFlatTitles[ddType];
    const sections = [];

    if (flatBreakdown && (Array.isArray(flatBreakdown.baseItems) || Math.abs(Number(flatBreakdown.adjTotal) || 0) > 0.01)) {
      (flatBreakdown.baseItems || []).forEach((item) => {
        if (Math.abs(Number(item.amount) || 0) > 0.01) {
          sections.push({
            title: item.title || displayTitle,
            amount: Number(item.amount) || 0,
            isAccordion: false,
          });
        }
      });
      const adjVal = Number(flatBreakdown.adjTotal) || 0;
      appendItemizedOrFallbackCashAdjustment_(sections, adjVal, { asSection: true, tolerance: 0.01 });
    }

    if (sections.length === 0) {
      sections.push({
        title: cellNote ? formatAdjustmentLabel(displayTitle, cellNote) : displayTitle,
        amount: parseMoney(cellValue),
        isAccordion: false,
      });
    }

    const sectionsSum = sections.reduce((s, sec) => s + (Number(sec.amount) || 0), 0);
    const flatDrift = Math.round((parseMoney(cellValue) - sectionsSum) * 100) / 100;

    return {
      title: displayTitle,
      period: periodLabel,
      total: resolvePopoverTotal_(cellValue, sectionsSum, Math.abs(flatDrift) > 2, sections.length > 0),
      items: [],
      sections,
    };
  }

  return {
    title: "Breakdown",
    period: periodLabel,
    total: cellValue,
    items: [],
    sections: null,
  };
}

export function buildExpenseCategoryDeepDiveData({
  categoryName,
  periodLabel,
  monthIndex,
  yearIndex = 2,
  cellValue,
  outgoingsData,
  commissionBreakdown = null,
}) {
  const parsedCellVal = parseMoney(cellValue);
  if (!outgoingsData || !categoryName) {
    return {
      title: categoryName || "Expense breakdown",
      period: periodLabel,
      total: parsedCellVal,
      items: [],
      sections: null,
    };
  }

  const normCategory = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  const targetNorm = normCategory(categoryName);
  const mList = outgoingsData.transactionsByMonth?.[yearIndex]?.[monthIndex] || [];

  const hdrLabel = periodLabel || outgoingsData.headers?.[yearIndex]?.[monthIndex] || "";
  const hd = DeepDiveEngine.parseHeaderDate(hdrLabel);
  const monthEndStr = hd
    ? DeepDiveEngine.formatShortDate(new Date(hd.getFullYear(), hd.getMonth() + 1, 0))
    : hdrLabel || "—";

  if (commissionBreakdown && typeof commissionBreakdown === "object" && commissionBreakdown.topBreakdown) {
    const tb = commissionBreakdown.topBreakdown;
    const netTotal = Math.round(((Number(tb.netTotal ?? parsedCellVal) || 0)) * 100) / 100;
    const sections = buildCommissionTopPopoverSections({
      recognisedItems: tb.recognisedItems || [],
      payoutItems: tb.payoutItems || [],
      phasingItems: tb.phasingItems || [],
      employeeAmount: Number(tb.employeeAmount) || 0,
      baselineTotal: Number(tb.baselineTotal) || 0,
      phasingTotal: Number(tb.phasingTotal) || 0,
      netTotal,
      otherLabel: "Other / manual expenses",
    });
    const flatItems = (sections[0]?.items || []).map((it) => ({
      isTransaction: true,
      date: "",
      supplier: it.jobLabel ? `${it.vendor} · ${it.jobLabel}` : (it.vendor || it.name || ""),
      ref: it.detail || "",
      net: Number(it.amount) || 0,
      vat: 0,
      gross: Number(it.amount) || 0,
      amount: Number(it.amount) || 0,
      isUnreconciled: false,
      ...(it.jobTarget ? { jobTarget: it.jobTarget } : {}),
    }));
    return {
      title: categoryName,
      period: periodLabel,
      total: netTotal,
      items: flatItems,
      sections,
    };
  }

  const items = [];
  if (commissionBreakdown && typeof commissionBreakdown === "object") {
    const extItems = Array.isArray(commissionBreakdown.externalItems)
      ? commissionBreakdown.externalItems
      : commissionBreakdown.baselineAmount !== undefined
        ? [{ name: categoryName, baselineAmount: Number(commissionBreakdown.baselineAmount) || 0 }]
        : [];
    const prefixExt = extItems.length > 1;
    for (const ext of extItems) {
      const extNorm = normCategory(ext.name);
      const extLabel = prefixExt ? resolveUnifiedExternalChildLabel(ext.name) : ext.name;
      let extTxnSum = 0;
      mList.forEach((t) => {
        if (normCategory(t.c) === extNorm) {
          const netVal = t.n !== undefined ? Number(t.n) || 0 : (Number(t.g) || 0);
          extTxnSum += netVal;
          items.push({
            isTransaction: true,
            date: t.d || "",
            supplier: prefixExt && t.s ? `${extLabel} · ${t.s}` : (t.s || ""),
            ref: t.r || "",
            net: netVal,
            vat: Number(t.v) || 0,
            gross: Number(t.g) || 0,
            amount: netVal,
            datePaid: t.p || "",
            isUnreconciled: Boolean(t.u),
          });
        }
      });
      const remBase = Math.round(((Number(ext.baselineAmount) || 0) - extTxnSum) * 100) / 100;
      if (Math.abs(remBase) >= 0.01) {
        items.push({
          isTransaction: true,
          date: monthEndStr,
          supplier: `${extLabel} (forecast)`,
          ref: "Forecast",
          net: remBase,
          vat: 0,
          gross: remBase,
          amount: remBase,
          datePaid: "",
          isUnreconciled: false,
        });
      }
    }
    const empAmt = Math.round((Number(commissionBreakdown.employeeCommAmount) || 0) * 100) / 100;
    if (Math.abs(empAmt) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: "Employee commissions (from Commissions)",
        ref: "System",
        net: empAmt,
        vat: 0,
        gross: empAmt,
        amount: empAmt,
        datePaid: "",
        isUnreconciled: false,
      });
    }
    const phAmt = Math.round((Number(commissionBreakdown.phasingAmount) || 0) * 100) / 100;
    if (Math.abs(phAmt) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: "Commission phasing (from Commissions)",
        ref: "System",
        net: phAmt,
        vat: 0,
        gross: phAmt,
        amount: phAmt,
        datePaid: "",
        isUnreconciled: false,
      });
    }
  } else {
    mList.forEach((t) => {
      if (normCategory(t.c) === targetNorm) {
        const netVal = t.n !== undefined ? Number(t.n) || 0 : (Number(t.g) || 0);
        items.push({
          isTransaction: true,
          date: t.d || "",
          supplier: t.s || "",
          ref: t.r || "",
          net: netVal,
          vat: Number(t.v) || 0,
          gross: Number(t.g) || 0,
          amount: netVal,
          datePaid: t.p || "",
          isUnreconciled: Boolean(t.u),
        });
      }
    });

    const isRechForecast = targetNorm === "recharged expenses (forecast)";
    const isRechRecovery = targetNorm === "recharged expenses recovery";
    const isCommPhasing = isCommissionPhasingExpenseLabel(targetNorm);
    const isEmpCommExp = isEmployeeCommissionExpenseLabel(targetNorm);
    if (items.length === 0 && (targetNorm.includes("depreciation") || isRechForecast || isRechRecovery || isCommPhasing || isEmpCommExp) && Math.abs(parsedCellVal) >= 0.01) {
      items.push({
        isTransaction: true,
        date: monthEndStr,
        supplier: isRechForecast
          ? "Recharged expenses forecast (from Confirmed jobs)"
          : isRechRecovery
            ? "Recharged expenses offset (contra recovery)"
            : isCommPhasing
              ? "Commission phasing (from Commissions)"
              : isEmpCommExp
                ? "Employee commissions (from Commissions)"
                : "Depreciation (from P&L)",
        ref: (isRechForecast || isRechRecovery || isCommPhasing || isEmpCommExp) ? "System" : "P&L",
        net: parsedCellVal,
        vat: 0,
        gross: parsedCellVal,
        amount: parsedCellVal,
        datePaid: "",
        isUnreconciled: false,
      });
    }
  }

  const txnsSum = Math.round(items.reduce((s, i) => s + (Number(i.amount) || 0), 0) * 100) / 100;
  let totalToDisplay = parsedCellVal;

  if (items.length > 0) {
    const diff = Math.round((parsedCellVal - txnsSum) * 100) / 100;
    if (Math.abs(diff) <= 1) {
      totalToDisplay = txnsSum;
    } else if (Math.abs(diff) > 1) {
      items.push({
        name: "Rounding adjustment",
        amount: diff,
      });
      totalToDisplay = parsedCellVal;
    }
  }

  return {
    title: categoryName,
    period: periodLabel,
    total: totalToDisplay,
    items,
    sections: null,
  };
}

/**
 * Adapts the PMA `/api/pma/expenses` payload into the `outgoingsData` shape
 * consumed by `buildExpenseCategoryDeepDiveData` and `buildDeepDiveData`.
 */
export function buildPmaExpensesOutgoingsAdapter(expensesData, thousandsSeparator = ",") {
  if (!expensesData) return null;

  const fyConfigs = Array.isArray(expensesData.fyConfigs) ? expensesData.fyConfigs : [];
  const fyCount = Math.max(3, fyConfigs.length);
  const headers = {};
  const reconciledMonths = {};
  for (let i = 0; i < fyCount; i++) {
    const yearNum = i + 1;
    const cols = fyConfigs[i]?.monthCols || [];
    headers[yearNum] = cols.map((m) => m.label || "");
    reconciledMonths[yearNum] = cols.map((m) => Boolean(m.isReconciled));
  }

  const expenses = (expensesData.expenses || [])
    .filter((e) => e && e.isPopulated)
    .map((e) => {
      const allocations = {};
      const rawAllocations = {};
      for (let i = 0; i < fyCount; i++) {
        const yearNum = i + 1;
        const mArr = e.fyData?.[`fy${yearNum}`]?.months || [];
        allocations[yearNum] = mArr.map((m) => m.value);
        rawAllocations[yearNum] = mArr.map((m) => parseMoney(m.value, thousandsSeparator));
      }
      return {
        rowNumber: e.sheetRow,
        outgoingItemUuid: e.outgoingItemUuid || null,
        name: e.category,
        isDelivery: Boolean(e.isDelivery),
        isSystemRow: Boolean(e.isSystemRow),
        isCommissionPhasingRow: Boolean(e.isCommissionPhasingRow),
        isEmployeeCommissionRow: Boolean(e.isEmployeeCommissionRow),
        commissionExclusiveRow: Boolean(e.commissionExclusiveRow),
        hasCommissionProjected: Boolean(e.hasCommissionProjected),
        ...(e.commissionPhasingByTarget ? { commissionPhasingByTarget: e.commissionPhasingByTarget } : {}),
        allocations,
        rawAllocations,
      };
    });

  return {
    headers,
    reconciledMonths,
    expenses,
    transactionsByMonth: expensesData.transactionsByMonth || { 1: [], 2: [], 3: [] },
  };
}

/**
 * Builds DeepDivePopover payload (`title`, `period`, `total`, `sections`, `items`)
 * for the 4 Budget overview rows (`staffDel`, `staffNonDel`, `expDel`, `expNonDel`).
 */
export function buildBudgetDeepDiveData({
  ddType,
  periodLabel,
  yearIndex = 0,
  monthIndex = 0,
  cellValue = 0,
  breakdown = null,
  isRestricted = false,
} = {}) {
  if (
    ddType !== "staffDel" &&
    ddType !== "staffNonDel" &&
    ddType !== "expDel" &&
    ddType !== "expNonDel"
  ) {
    return null;
  }

  const startM =
    Math.max(0, Number(yearIndex) || 0) * 12 +
    (monthIndex === -1 ? 0 : Math.max(0, Number(monthIndex) || 0));
  const spanCount = monthIndex === -1 ? 12 : 1;

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const clamp01 = (v) => {
    const num = Number(v);
    if (!Number.isFinite(num)) return 0;
    return Math.max(0, Math.min(1, num));
  };
  const sumSlice = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return 0;
    let s = 0;
    const end = Math.min(arr.length, startM + spanCount);
    for (let i = startM; i < end; i++) {
      const n = Number(arr[i]);
      if (Number.isFinite(n)) s += n;
    }
    return s;
  };

  const useGpMethod = breakdown?.useGpMethod !== false;
  const targetCellVal = parseMoney(cellValue);

  if (ddType === "staffDel" || ddType === "staffNonDel") {
    if (isRestricted) return null;
    const isDel = ddType === "staffDel";
    const title = isDel ? "Delivery staff costs" : "Non-delivery staff costs";
    const applicablePct = (delPct) => {
      if (!useGpMethod) return isDel ? 0 : 1;
      const p = clamp01(delPct);
      return isDel ? p : 1 - p;
    };

    const salaries = (breakdown?.salaries || [])
      .map((s) => {
        const pct = applicablePct(s?.delPct ?? 0);
        const totalCost = sumSlice(s?.months);
        const amount = round2(totalCost * pct);
        return {
          name: String(s?.name || "").trim() || "Unnamed employee",
          role: "",
          staffKind: "employee",
          amount,
          totalCost: round2(totalCost),
          pct,
        };
      })
      .filter((x) => Math.abs(x.amount) >= 0.01)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const salTotal = round2(salaries.reduce((s, x) => s + x.amount, 0));

    let eaTotal = 0;
    if (breakdown?.employmentAllowance) {
      eaTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.employmentAllowance.del) + sumSlice(breakdown.employmentAllowance.nonDel))
          : round2(sumSlice(isDel ? breakdown.employmentAllowance.del : breakdown.employmentAllowance.nonDel));
    }

    let divTotal = 0;
    if (breakdown?.dividends) {
      const divPct = applicablePct(breakdown.dividends.delPct ?? 0.5);
      divTotal = round2(sumSlice(breakdown.dividends.months) * divPct);
    }

    const contractors = (breakdown?.contractors || [])
      .map((c) => {
        const pct = applicablePct(c?.delPct ?? 1);
        const totalCost = sumSlice(c?.months);
        const amount = round2(totalCost * pct);
        return {
          name: String(c?.name || "").trim() || "Unnamed contractor",
          role: "",
          staffKind: "contractor",
          amount,
          totalCost: round2(totalCost),
          pct,
        };
      })
      .filter((x) => Math.abs(x.amount) >= 0.01)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    if (isDel && useGpMethod && Array.isArray(breakdown?.directCosts)) {
      for (const dc of breakdown.directCosts) {
        const amount = round2(sumSlice(dc?.months));
        if (Math.abs(amount) >= 0.01) {
          contractors.push({
            name: String(dc?.name || "").trim() || "Other direct costs",
            isJobDirectCost: true,
            role: "",
            detail: dc?.detail || "",
            amount,
            totalCost: amount,
            pct: 1,
          });
        }
      }
    }
    const conTotal = round2(contractors.reduce((s, x) => s + x.amount, 0));

    let cosTotal = 0;
    if (breakdown?.makingUpCos) {
      const cosPct = applicablePct(breakdown.makingUpCos.delPct ?? 1);
      cosTotal = round2(sumSlice(breakdown.makingUpCos.months) * cosPct);
    }

    let psTotal = 0;
    if (breakdown?.profitShare) {
      psTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.profitShare.del) + sumSlice(breakdown.profitShare.nonDel))
          : round2(sumSlice(isDel ? breakdown.profitShare.del : breakdown.profitShare.nonDel));
    }

    let psReleaseTotal = 0;
    if (breakdown?.profitShareRelease) {
      psReleaseTotal =
        !useGpMethod && !isDel
          ? round2(sumSlice(breakdown.profitShareRelease.del) + sumSlice(breakdown.profitShareRelease.nonDel))
          : round2(sumSlice(isDel ? breakdown.profitShareRelease.del : breakdown.profitShareRelease.nonDel));
    }

    const sections = [];
    if (Math.abs(salTotal) >= 0.01) {
      sections.push({
        key: "salaries",
        title: "Salaries",
        amount: salTotal,
        isAccordion: true,
        items: salaries,
      });
    }
    if (Math.abs(eaTotal) >= 0.01) {
      sections.push({
        key: "employmentAllowance",
        title: "Employment Allowance",
        amount: -eaTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(divTotal) >= 0.01) {
      sections.push({
        key: "dividends",
        title: "Dividends as salary",
        amount: divTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(conTotal) >= 0.01) {
      sections.push({
        key: "contractors",
        title: "Contractors",
        amount: conTotal,
        isAccordion: true,
        items: contractors,
      });
    }
    if (Math.abs(cosTotal) >= 0.01) {
      sections.push({
        key: "cos",
        title: "Making up CoS",
        amount: cosTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(psTotal) >= 0.01) {
      sections.push({
        key: "profitShare",
        title: "Profit share",
        amount: psTotal,
        isAccordion: false,
        items: [],
      });
    }
    if (Math.abs(psReleaseTotal) >= 0.01) {
      sections.push({
        key: "profitShareRelease",
        title: "Profit share accrual release",
        amount: -psReleaseTotal,
        isAccordion: false,
        items: [],
      });
    }

    const calculatedTotal = round2(salTotal - eaTotal + divTotal + conTotal + cosTotal + psTotal - psReleaseTotal);
    const drift = round2(targetCellVal - calculatedTotal);
    const hasDriftAdj = Math.abs(drift) > 2;
    if (hasDriftAdj) {
      sections.push({
        key: "roundingAdj",
        title: "Rounding adjustment",
        amount: drift,
        isAdjustment: true,
      });
    }

    return {
      title,
      period: periodLabel,
      total: resolvePopoverTotal_(targetCellVal, calculatedTotal, hasDriftAdj, sections.length > 0),
      sections,
      items: [],
    };
  }

  // expDel / expNonDel
  const isDel = ddType === "expDel";
  const title = isDel ? "Delivery expenses" : "Non-delivery expenses";
  const applicablePct = (delPct) => {
    if (!useGpMethod) return isDel ? 0 : 1;
    const p = clamp01(delPct);
    return isDel ? p : 1 - p;
  };

  const items = (breakdown?.expenses || [])
    .map((e) => {
      const amount =
        Array.isArray(e?.del) && Array.isArray(e?.nonDel)
          ? round2(
              !useGpMethod && !isDel
                ? sumSlice(e?.months)
                : useGpMethod
                  ? sumSlice(isDel ? e.del : e.nonDel)
                  : 0
            )
          : round2(sumSlice(e?.months) * applicablePct(e?.delPct ?? 0));
      return {
        name: String(e?.name || "").trim() || "Unnamed expense",
        detail: "",
        amount,
      };
    })
    .filter((x) => Math.abs(x.amount) >= 0.01);

  if (
    !useGpMethod &&
    !isDel &&
    !breakdown?.isIncomeMode &&
    breakdown?.directCostsMode !== "Contractors" &&
    Array.isArray(breakdown?.directCosts)
  ) {
    for (const dc of breakdown.directCosts) {
      const amount = round2(sumSlice(dc?.months));
      if (Math.abs(amount) >= 0.01) {
        items.push({
          name: String(dc?.name || "").trim() || "Other direct costs",
          detail: dc?.detail || "",
          amount,
        });
      }
    }
  }

  items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const totalExp = round2(items.reduce((s, x) => s + x.amount, 0));
  const drift = round2(targetCellVal - totalExp);
  const hasDriftAdj = Math.abs(drift) > 2;
  if (hasDriftAdj) {
    items.push({
      name: "Rounding adjustment",
      amount: drift,
    });
  }

  return {
    title,
    period: periodLabel,
    total: resolvePopoverTotal_(targetCellVal, totalExp, hasDriftAdj, items.length > 0),
    items,
    sections: null,
  };
}

/**
 * mutateFYDataForScenarios
 * Direct algebraic resolution engine ported from client-GAS-scripts/WebApp.html (lines 14512-14910)
 */
export function mutateFYDataForScenarios(activeYear, scenariosConfig = {}) {
  if (!activeYear || !activeYear.rows) return null;
  const yearData = JSON.parse(JSON.stringify(activeYear));
  const rows = yearData.rows;
  const headerMonths = yearData.headerMonths || yearData.months || [];

  const ccySymbol = scenariosConfig.currencySymbol || yearData.currencySymbol || getCurrencySymbol();
  const ccySep = scenariosConfig.thousandsSeparator || yearData.thousandsSeparator || getThousandsSeparator();
  const formatCurrency = (num) => (num === 0 ? `${ccySymbol}0` : formatMoney(num, 0, ccySymbol, ccySep));
  const formatPercent = (num) => Math.round(num * 100) + "%";

  const monthDates = [];
  for (let m = 0; m < 12; m++) {
    const str = headerMonths[m] || "";
    const ukDate = String(str).match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukDate) {
      monthDates[m] = new Date(parseInt(ukDate[3], 10), parseInt(ukDate[2], 10) - 1, parseInt(ukDate[1], 10));
    } else {
      const shortDate = String(str).match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
      if (shortDate) {
        const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const mi = months[shortDate[1].toLowerCase()];
        let yr = parseInt(shortDate[2], 10);
        if (yr < 100) yr += 2000;
        monthDates[m] = new Date(yr, mi, 1);
      } else {
        const d = new Date(str);
        monthDates[m] = isNaN(d.getTime()) ? null : d;
      }
    }
  }

  const confirmedJobs = scenariosConfig.confirmedJobs || new Set();
  const disabledJobs = scenariosConfig.disabledJobs || new Set();
  const hasPipelineToggles = confirmedJobs.size > 0 || disabledJobs.size > 0;
  const adjs = scenariosConfig.adjs || {
    rev: Array(12).fill(0),
    delStaff: Array(12).fill(0),
    delExp: Array(12).fill(0),
    nonDelStaff: Array(12).fill(0),
    nonDelExp: Array(12).fill(0),
    nbChecked: Array(12).fill(true),
  };
  const jobsList = scenariosConfig.jobs || [];
  const outgoingsMeta = scenariosConfig.outgoingsMeta || {};
  const nbtofind = scenariosConfig.nbtofind || {};
  const yearIdx = scenariosConfig.yearIndex !== undefined ? scenariosConfig.yearIndex : 2;
  const outIdx = yearIdx - 1;

  // Historical Year 0 is read-only and has no Outgoings model (outIdx < 0)
  if (yearIdx === 0 || outIdx < 0) {
    yearData.scenarioMeta = {
      mCos: new Array(12).fill(0),
      psDel: new Array(12).fill(0),
      psNonDel: new Array(12).fill(0),
      adjDelStaff: new Array(12).fill(0),
      adjNonDelStaff: new Array(12).fill(0),
      adjDelExp: new Array(12).fill(0),
      adjNonDelExp: new Array(12).fill(0),
      adjRev: new Array(12).fill(0),
      commDelStaff: new Array(12).fill(0),
      commNonDelStaff: new Array(12).fill(0),
      commDelExp: new Array(12).fill(0),
      commNonDelExp: new Array(12).fill(0),
      commEmpDelStaff: new Array(12).fill(0),
      commEmpNonDelStaff: new Array(12).fill(0),
      commEaDelStaff: new Array(12).fill(0),
      commEaNonDelStaff: new Array(12).fill(0),
      commExpByCategoryDel: Array.from({ length: 12 }, () => ({})),
      commExpByCategoryNonDel: Array.from({ length: 12 }, () => ({})),
      commContractorByNameDel: Array.from({ length: 12 }, () => ({})),
      commContractorByNameNonDel: Array.from({ length: 12 }, () => ({})),
    };
    return yearData;
  }

  // Determine mode and directCostsMode
  const row12Label = String(rows[12]?.label || "").toLowerCase();
  const modeStr = String(
    scenariosConfig.mode ||
    outgoingsMeta.mode ||
    nbtofind.mode ||
    (String(rows[8]?.label || rows[3]?.label || "").toLowerCase().includes("income") ? "Income" : "Revenue")
  ).trim().toLowerCase();
  const isRevMode = modeStr !== "income";
  const isNoGrossProfitMode =
    String(rows[10]?.label || "").trim().toLowerCase().includes("hide from here") ||
    String(rows[25]?.label || "").trim().toLowerCase() === "total outgoings";
  const rawDcMode = String(
    scenariosConfig.directCostsMode ||
    outgoingsMeta.directCostsMode ||
    nbtofind.directCostsMode ||
    (row12Label.includes("pass-through") ? "Pass-through" : "Contractors")
  ).trim();
  const directCostsMode = !isRevMode
    ? "Pass-through"
    : rawDcMode === "Pass-through"
      ? "Pass-through"
      : "Contractors";
  const isContractorsDirectMode = isRevMode && directCostsMode === "Contractors";
  const otherExpDelRowIdx = String(rows[12]?.label || "").toLowerCase().includes("other expenses") ? 12 : 13;
  const effectiveSplitEnabled = scenariosConfig?.splitEnabled !== undefined ? Boolean(scenariosConfig.splitEnabled) : true;
  const effectiveSpreadMethod =
    scenariosConfig?.revenueSpreadMethod ||
    outgoingsMeta?.revenueSpreadMethod ||
    "EvenByMonth";

  // Calculate New Business Direct Costs baseline & deduction array respecting monthly checkboxes
  // Reads nbtofind.directCosts even in Income mode so Cash Runway can decompose gross NB rev vs gross NB DC
  const baseNbDCArr = new Array(12).fill(0);
  const nbDCDeduction = new Array(12).fill(0);
  if (yearIdx > 0 && nbtofind?.directCosts) {
    const nbDcYearKey = `y${yearIdx}`;
    const nbDcArr = nbtofind.directCosts[nbDcYearKey] || nbtofind.directCosts[yearIdx] || [];
    for (let m = 0; m < 12; m++) {
      const dcVal = parseMoney(nbDcArr[m] || 0, ccySep);
      baseNbDCArr[m] = dcVal;
      if (isRevMode && !adjs.nbChecked[m]) {
        nbDCDeduction[m] = dcVal;
      }
    }
  }

  let sumDeltaConfRev = 0, sumDeltaPipeRev = 0, sumDeltaNB = 0;
  let sumDeltaDC = 0, sumDeltaDelStaff = 0, sumDeltaDelExp = 0;
  let sumDeltaNonDelStaff = 0, sumDeltaNonDelExp = 0;

  const scenarioMeta = {
    mCos: new Array(12).fill(0),
    mCosDel: new Array(12).fill(0),
    mCosNonDel: new Array(12).fill(0),
    psDel: new Array(12).fill(0),
    psNonDel: new Array(12).fill(0),
    adjDelStaff: new Array(12).fill(0),
    adjNonDelStaff: new Array(12).fill(0),
    adjDelExp: new Array(12).fill(0),
    adjNonDelExp: new Array(12).fill(0),
    adjRev: new Array(12).fill(0),
    // Auto-calculated pipeline commission deltas
    commDelStaff: new Array(12).fill(0),
    commNonDelStaff: new Array(12).fill(0),
    commDelExp: new Array(12).fill(0),
    commNonDelExp: new Array(12).fill(0),
    commEmpDelStaff: new Array(12).fill(0),
    commEmpNonDelStaff: new Array(12).fill(0),
    commEaDelStaff: new Array(12).fill(0),
    commEaNonDelStaff: new Array(12).fill(0),
    commExpByCategoryDel: Array.from({ length: 12 }, () => ({})),
    commExpByCategoryNonDel: Array.from({ length: 12 }, () => ({})),
    commContractorByNameDel: Array.from({ length: 12 }, () => ({})),
    commContractorByNameNonDel: Array.from({ length: 12 }, () => ({})),
    // Cash Runway decomposition metadata (used by scenarioCashRunwayHelper.js)
    hasCashDecomposition: true,
    mode: isRevMode ? "Revenue" : "Income",
    directCostsMode,
    isNoGrossProfitMode,
    exactAdjDelExp: new Array(12).fill(0),
    exactAdjNonDelExp: new Array(12).fill(0),
    confirmedJobsGrossRev: new Array(12).fill(0),
    confirmedJobsWeightedRev: new Array(12).fill(0),
    disabledJobsWeightedRev: new Array(12).fill(0),
    basePipeRev: new Array(12).fill(0),
    baseNbRev: new Array(12).fill(0),
    activeNbRev: new Array(12).fill(0),
    confirmedJobsGrossDC: new Array(12).fill(0),
    confirmedJobsWeightedDC: new Array(12).fill(0),
    disabledJobsWeightedDC: new Array(12).fill(0),
    basePipeDC: new Array(12).fill(0),
    baseNbDC: new Array(12).fill(0),
    activeNbDC: new Array(12).fill(0),
    // Gross cash streams (separated Revenue & Direct Costs even when P&L is Income mode, plus job VAT tracking)
    cashConfirmedJobsGrossRev: new Array(12).fill(0),
    cashConfirmedJobsWeightedRev: new Array(12).fill(0),
    cashDisabledJobsWeightedRev: new Array(12).fill(0),
    cashConfirmedJobsVatRev: new Array(12).fill(0),
    cashConfirmedJobsWeightedVatRev: new Array(12).fill(0),
    cashDisabledJobsWeightedVatRev: new Array(12).fill(0),
    cashConfirmedJobsGrossDC: new Array(12).fill(0),
    cashConfirmedJobsWeightedDC: new Array(12).fill(0),
    cashDisabledJobsWeightedDC: new Array(12).fill(0),
    cashBaseNbGrossRev: new Array(12).fill(0),
    cashActiveNbGrossRev: new Array(12).fill(0),
    cashBaseNbDC: new Array(12).fill(0),
    cashActiveNbDC: new Array(12).fill(0),
    deltaMCos: new Array(12).fill(0),
    deltaProfitShare: new Array(12).fill(0),
    outgoingsSolveBase: new Array(12).fill(null),
    outgoingsSolveBaseConf: new Array(12).fill(null),
  };

  const isSeniorRestricted = Boolean(scenariosConfig?.isSenior);
  const isSourceRowRedacted = (rIdx, colM = null) => {
    const row = activeYear.rows?.[rIdx];
    if (!row || row.label === "Hide") return false;
    if (colM === null || colM === 12) {
      return row.totalVal === "—" || (row.totalMath === null && (row.totalVal === "" || row.totalVal === "—"));
    }
    const mv = row.monthlyValues?.[colM];
    const mm = row.monthlyMath?.[colM];
    return mv === "—" || (mm === null && (mv === undefined || mv === "" || mv === "—"));
  };

  const monthYms = Array.from({ length: 12 }, (_, m) => normalizeHeaderMonthToYm(headerMonths[m]));
  const commEval = evaluateScenarioCommissionsDeltas({
    jobs: jobsList,
    confirmedJobs,
    disabledJobs,
    scenarioCommissions: scenariosConfig.scenarioCommissions || null,
  });

  for (let m = 0; m <= 12; m++) {
    const isTotalCol = m === 12;

    const getExactVal = (rIdx) => {
      const row = activeYear.rows[rIdx];
      if (!row) return 0;
      if (isTotalCol) {
        return typeof row.totalMath === "number" ? row.totalMath : parseMoney(row.totalVal, ccySep);
      }
      const rawNum = row.monthlyMath?.[m];
      return typeof rawNum === "number" ? rawNum : parseMoney(row.monthlyValues?.[m], ccySep);
    };

    const getVisualVal = (rIdx) => {
      const row = activeYear.rows[rIdx];
      if (!row) return 0;
      if (isTotalCol) return parseMoney(row.totalVal, ccySep);
      return parseMoney(row.monthlyValues?.[m], ccySep);
    };

    const getOldVal = getExactVal;

    let deltaConfRev = 0, deltaPipeRev = 0, deltaNB = 0, deltaDC = 0;
    let adjDelStaff = 0, adjDelExp = 0, adjNonDelStaff = 0, adjNonDelExp = 0;

    if (!isTotalCol) {
      let exactPipeRevDeduction = 0, exactAssumedConfRev = 0, exactDCDeduction = 0, exactAssumedConfDCAdd = 0;
      let exactConfirmedPipeWeightedRev = 0, exactDisabledPipeWeightedRev = 0;
      let exactConfirmedPipeGrossDC = 0, exactConfirmedPipeWeightedDC = 0, exactTotalPipeDC = 0;
      let cashConfirmedPipeGrossRev = 0, cashConfirmedPipeWeightedRev = 0, cashDisabledPipeWeightedRev = 0;
      let cashConfirmedPipeVatRev = 0, cashConfirmedPipeWeightedVatRev = 0, cashDisabledPipeWeightedVatRev = 0;
      let cashConfirmedPipeGrossDC = 0, cashConfirmedPipeWeightedDC = 0, cashDisabledPipeWeightedDC = 0;
      let hasActivePipeJobs = false;

      jobsList.forEach((job) => {
        const pId = Number(job.parentId !== undefined ? job.parentId : (job.rowNumber - 2));
        const isConfirmed = confirmedJobs.has(pId) || confirmedJobs.has(job.id) || (job.jobUuid && confirmedJobs.has(job.jobUuid));
        const isUnchecked = disabledJobs.has(pId) || disabledJobs.has(job.id) || (job.jobUuid && disabledJobs.has(job.jobUuid));

        if (!monthDates[m]) return;

        const jobRevMonthWeighted = PulseMath.calcMonthly(job, monthDates[m], "revenue", !isRevMode, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
        const jobDcMonthWeighted = PulseMath.calcMonthly(job, monthDates[m], "directCosts", !isRevMode, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
        const rawGrossRevWeighted = isRevMode
          ? jobRevMonthWeighted
          : PulseMath.calcMonthly(job, monthDates[m], "revenue", false, false, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
        const rawGrossDcWeighted = jobDcMonthWeighted;
        const jobVatYes = String(job.vat ?? "Yes").trim().toLowerCase() !== "no";

        if (isRevMode) {
          exactTotalPipeDC += jobDcMonthWeighted;
        }

        if (isConfirmed || isUnchecked) {
          exactPipeRevDeduction += jobRevMonthWeighted;
        } else if (Math.abs(jobRevMonthWeighted) >= 0.001) {
          hasActivePipeJobs = true;
        }

        if (isConfirmed) {
          const grossRevMonth = PulseMath.calcMonthly(job, monthDates[m], "revenue", !isRevMode, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
          const grossDcMonth = PulseMath.calcMonthly(job, monthDates[m], "directCosts", !isRevMode, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
          const rawGrossRev100 = isRevMode
            ? grossRevMonth
            : PulseMath.calcMonthly(job, monthDates[m], "revenue", false, true, effectiveSplitEnabled, effectiveSpreadMethod, ccySep);
          exactAssumedConfRev += grossRevMonth;
          exactConfirmedPipeWeightedRev += jobRevMonthWeighted;
          cashConfirmedPipeGrossRev += rawGrossRev100;
          cashConfirmedPipeWeightedRev += rawGrossRevWeighted;
          if (jobVatYes) {
            cashConfirmedPipeVatRev += rawGrossRev100;
            cashConfirmedPipeWeightedVatRev += rawGrossRevWeighted;
          }
          cashConfirmedPipeGrossDC += grossDcMonth;
          cashConfirmedPipeWeightedDC += rawGrossDcWeighted;
          if (isRevMode) {
            exactAssumedConfDCAdd += grossDcMonth - jobDcMonthWeighted;
            exactConfirmedPipeGrossDC += grossDcMonth;
            exactConfirmedPipeWeightedDC += jobDcMonthWeighted;
          }
        } else if (isUnchecked) {
          exactDisabledPipeWeightedRev += jobRevMonthWeighted;
          cashDisabledPipeWeightedRev += rawGrossRevWeighted;
          if (jobVatYes) {
            cashDisabledPipeWeightedVatRev += rawGrossRevWeighted;
          }
          cashDisabledPipeWeightedDC += rawGrossDcWeighted;
          if (isRevMode) exactDCDeduction += jobDcMonthWeighted;
        }
      });

      const exactOldConfRev = getOldVal(3);
      const exactNewConfRev = exactOldConfRev + exactAssumedConfRev + (adjs.rev[m] || 0);

      const exactOldPipeRev = getOldVal(4);
      let exactNewPipeRev = exactOldPipeRev - exactPipeRevDeduction;
      if (hasPipelineToggles) {
        if (isRevMode && exactNewPipeRev < 0.001) {
          exactNewPipeRev = 0;
        } else if ((jobsList.length > 0 && !hasActivePipeJobs) || Math.abs(exactNewPipeRev) < 0.001) {
          exactNewPipeRev = 0;
        }
      }

      const exactOldNB = getOldVal(5);
      const exactNewNB = adjs.nbChecked[m] ? exactOldNB : 0;

      scenarioMeta.confirmedJobsGrossRev[m] = exactAssumedConfRev;
      scenarioMeta.confirmedJobsWeightedRev[m] = exactConfirmedPipeWeightedRev;
      scenarioMeta.disabledJobsWeightedRev[m] = exactDisabledPipeWeightedRev;
      scenarioMeta.basePipeRev[m] = exactOldPipeRev;
      scenarioMeta.baseNbRev[m] = exactOldNB;
      scenarioMeta.activeNbRev[m] = exactNewNB;
      scenarioMeta.confirmedJobsGrossDC[m] = exactConfirmedPipeGrossDC;
      scenarioMeta.confirmedJobsWeightedDC[m] = exactConfirmedPipeWeightedDC;
      scenarioMeta.disabledJobsWeightedDC[m] = exactDCDeduction;
      scenarioMeta.basePipeDC[m] = exactTotalPipeDC;
      scenarioMeta.baseNbDC[m] = isRevMode ? baseNbDCArr[m] : 0;
      scenarioMeta.activeNbDC[m] = isRevMode && adjs.nbChecked[m] ? baseNbDCArr[m] : 0;
      scenarioMeta.cashConfirmedJobsGrossRev[m] = cashConfirmedPipeGrossRev;
      scenarioMeta.cashConfirmedJobsWeightedRev[m] = cashConfirmedPipeWeightedRev;
      scenarioMeta.cashDisabledJobsWeightedRev[m] = cashDisabledPipeWeightedRev;
      scenarioMeta.cashConfirmedJobsVatRev[m] = cashConfirmedPipeVatRev;
      scenarioMeta.cashConfirmedJobsWeightedVatRev[m] = cashConfirmedPipeWeightedVatRev;
      scenarioMeta.cashDisabledJobsWeightedVatRev[m] = cashDisabledPipeWeightedVatRev;
      scenarioMeta.cashConfirmedJobsGrossDC[m] = cashConfirmedPipeGrossDC;
      scenarioMeta.cashConfirmedJobsWeightedDC[m] = cashConfirmedPipeWeightedDC;
      scenarioMeta.cashDisabledJobsWeightedDC[m] = cashDisabledPipeWeightedDC;
      const nbGrossRevM = isRevMode ? exactOldNB : (exactOldNB + baseNbDCArr[m]);
      scenarioMeta.cashBaseNbGrossRev[m] = nbGrossRevM;
      scenarioMeta.cashActiveNbGrossRev[m] = adjs.nbChecked[m] ? nbGrossRevM : 0;
      scenarioMeta.cashBaseNbDC[m] = baseNbDCArr[m];
      scenarioMeta.cashActiveNbDC[m] = adjs.nbChecked[m] ? baseNbDCArr[m] : 0;

      deltaConfRev = Math.round(exactNewConfRev) - Math.round(exactOldConfRev);
      deltaPipeRev = Math.round(exactNewPipeRev) - Math.round(exactOldPipeRev);
      deltaNB = Math.round(exactNewNB) - Math.round(exactOldNB);

      let newTotalRev = getOldVal(8) + (exactNewConfRev - exactOldConfRev) + (exactNewPipeRev - exactOldPipeRev) + (exactNewNB - exactOldNB);

      let exactOldDC = 0;
      let exactNewDC = 0;
      if (isRevMode) {
        exactOldDC = isContractorsDirectMode
          ? (outIdx >= 0 && outgoingsMeta.directCostsAsContractors?.[outIdx] !== undefined
            ? parseMoney(outgoingsMeta.directCostsAsContractors[outIdx][m], ccySep)
            : 0)
          : getOldVal(isNoGrossProfitMode ? 23 : 12);
        const exactNbDCDeduction = nbDCDeduction[m] || 0;
        exactNewDC = Math.max(0, exactOldDC - exactDCDeduction - exactNbDCDeduction + exactAssumedConfDCAdd);
        if (exactNewDC < 0.001) exactNewDC = 0;
        deltaDC = Math.round(exactNewDC) - Math.round(exactOldDC);
      } else {
        deltaDC = 0;
      }

      let adjDelStaffRaw = Number(adjs.delStaff?.[m]) || 0;
      let adjNonDelStaffRaw = Number(adjs.nonDelStaff?.[m]) || 0;
      let exactAdjDelExp = adjs.delExp[m] || 0;
      let exactAdjNonDelExp = adjs.nonDelExp[m] || 0;

      const ym = monthYms[m] || "";
      const commDelStaffRaw = ym ? (Number(commEval.pnlDelStaffByYm[ym]) || 0) : 0;
      const commNonDelStaffRaw = ym ? (Number(commEval.pnlNonDelStaffByYm[ym]) || 0) : 0;
      const commDelExpRaw = ym ? (Number(commEval.pnlDelExpByYm[ym]) || 0) : 0;
      const commNonDelExpRaw = ym ? (Number(commEval.pnlNonDelExpByYm[ym]) || 0) : 0;

      scenarioMeta.commDelStaff[m] = commDelStaffRaw;
      scenarioMeta.commNonDelStaff[m] = commNonDelStaffRaw;
      scenarioMeta.commDelExp[m] = commDelExpRaw;
      scenarioMeta.commNonDelExp[m] = commNonDelExpRaw;
      scenarioMeta.commEmpDelStaff[m] = ym ? (Number(commEval.empDelStaffByYm[ym]) || 0) : 0;
      scenarioMeta.commEmpNonDelStaff[m] = ym ? (Number(commEval.empNonDelStaffByYm[ym]) || 0) : 0;
      scenarioMeta.commEaDelStaff[m] = ym ? (Number(commEval.empEaDelByYm[ym]) || 0) : 0;
      scenarioMeta.commEaNonDelStaff[m] = ym ? (Number(commEval.empEaNonDelByYm[ym]) || 0) : 0;
      scenarioMeta.commExpByCategoryDel[m] = ym && commEval.expByCategoryDelByYm[ym] ? { ...commEval.expByCategoryDelByYm[ym] } : {};
      scenarioMeta.commExpByCategoryNonDel[m] = ym && commEval.expByCategoryNonDelByYm[ym] ? { ...commEval.expByCategoryNonDelByYm[ym] } : {};
      scenarioMeta.commContractorByNameDel[m] = ym && commEval.contractorByNameDelByYm[ym] ? { ...commEval.contractorByNameDelByYm[ym] } : {};
      scenarioMeta.commContractorByNameNonDel[m] = ym && commEval.contractorByNameNonDelByYm[ym] ? { ...commEval.contractorByNameNonDelByYm[ym] } : {};

      adjDelExp = Math.round(exactAdjDelExp + commDelExpRaw);
      adjNonDelExp = Math.round(exactAdjNonDelExp + commNonDelExpRaw);

      let salaryDel = 0, salaryNonDel = 0;
      if (outIdx >= 0 && outgoingsMeta.salariesDel && outgoingsMeta.salariesDel[outIdx]) {
        salaryDel = parseMoney(outgoingsMeta.salariesDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.salariesNonDel && outgoingsMeta.salariesNonDel[outIdx]) {
        salaryNonDel = parseMoney(outgoingsMeta.salariesNonDel[outIdx][m], ccySep);
      }

      let baseM = 0, basePS_del = 0, basePS_nonDel = 0, forceZeroM = false;
      let M_tgt = outgoingsMeta.makingUpCosPct || 0;

      if (outIdx >= 0 && outgoingsMeta.makingUpCosBase && outgoingsMeta.makingUpCosBase[outIdx]) {
        baseM = parseMoney(outgoingsMeta.makingUpCosBase[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.profitShareBaseDel && outgoingsMeta.profitShareBaseDel[outIdx]) {
        basePS_del = parseMoney(outgoingsMeta.profitShareBaseDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.profitShareBaseNonDel && outgoingsMeta.profitShareBaseNonDel[outIdx]) {
        basePS_nonDel = parseMoney(outgoingsMeta.profitShareBaseNonDel[outIdx][m], ccySep);
      }
      if (outIdx >= 0 && outgoingsMeta.makingUpCosHardZero && outgoingsMeta.makingUpCosHardZero[outIdx]) {
        if (outgoingsMeta.makingUpCosHardZero[outIdx][m] === true) forceZeroM = true;
      }

      let p = 0;
      const psSwitch = String(scenariosConfig.profitShareSwitch || outgoingsMeta.profitShareSwitch || "").trim().toLowerCase();
      if (psSwitch && psSwitch !== "none" && psSwitch !== "no") {
        p = scenariosConfig.profitSharePct !== undefined ? scenariosConfig.profitSharePct : (outgoingsMeta.profitSharePct || 0);
      }
      const del111 =
        outgoingsMeta.makingUpCosDeliveryPct !== undefined && Number.isFinite(Number(outgoingsMeta.makingUpCosDeliveryPct))
          ? Math.max(0, Math.min(1, Number(outgoingsMeta.makingUpCosDeliveryPct)))
          : 1;

      const preRatio = outIdx >= 0 ? outgoingsMeta.salaryDelRatio?.[outIdx]?.[m] : undefined;
      const hasPreRatio = typeof preRatio === "number" && Number.isFinite(preRatio);
      const totalSalaries = salaryDel + salaryNonDel;
      const commEmpDelNet = (scenarioMeta.commEmpDelStaff[m] || 0) + (scenarioMeta.commEaDelStaff[m] || 0);
      const commEmpNonDelNet = (scenarioMeta.commEmpNonDelStaff[m] || 0) + (scenarioMeta.commEaNonDelStaff[m] || 0);
      const hasUnredactedSalaryArrays =
        !isSeniorRestricted &&
        outIdx >= 0 &&
        Array.isArray(outgoingsMeta.salariesDel?.[outIdx]) &&
        Array.isArray(outgoingsMeta.salariesNonDel?.[outIdx]);
      let hasSalaries = hasPreRatio || totalSalaries > 0;
      let d = hasPreRatio ? preRatio : (totalSalaries > 0 ? (salaryDel / totalSalaries) : 0);
      if (hasUnredactedSalaryArrays && (Math.abs(commEmpDelNet) > 1e-6 || Math.abs(commEmpNonDelNet) > 1e-6)) {
        const effSalDel = Math.max(0, salaryDel + commEmpDelNet);
        const effSalNonDel = Math.max(0, salaryNonDel + commEmpNonDelNet);
        const effSalTot = effSalDel + effSalNonDel;
        hasSalaries = effSalTot > 0;
        d = effSalTot > 0 ? (effSalDel / effSalTot) : 0;
      }

      let hasFinancialDeltas = (
        deltaConfRev !== 0 ||
        deltaPipeRev !== 0 ||
        deltaNB !== 0 ||
        deltaDC !== 0 ||
        adjDelStaffRaw !== 0 ||
        adjNonDelStaffRaw !== 0 ||
        commDelStaffRaw !== 0 ||
        commNonDelStaffRaw !== 0 ||
        adjDelExp !== 0 ||
        adjNonDelExp !== 0 ||
        commDelExpRaw !== 0 ||
        commNonDelExpRaw !== 0
      );

      let M = 0, B = 0, B_del = 0, B_nonDel = 0;

      if (isNoGrossProfitMode) {
        // KeyInfo!B16 = "No": Outgoings!G122 = G6+G9+G113+G118+G234 rolled into Row 22 (Staff costs),
        // expenses + PT DC rolled into Row 23 (Other expenses), Row 25 = Total outgoings.
        const dcInExpDelta = isRevMode && !isContractorsDirectMode ? (exactNewDC - exactOldDC) : 0;
        const dcInStaffDelta = isContractorsDirectMode ? (exactNewDC - exactOldDC) : 0;
        const row22Masked = isSeniorRestricted || isSourceRowRedacted(22, m);
        const derivedStaffTotal = row22Masked
          ? (isSourceRowRedacted(25, m) ? null : (getOldVal(25) - getOldVal(23)))
          : getOldVal(22);

        if (derivedStaffTotal === null) {
          M = baseM;
          B_del = basePS_del;
          B_nonDel = basePS_nonDel;
          B = B_del + B_nonDel;
        } else {
          const trueStaffTotal = (derivedStaffTotal - baseM - basePS_del - basePS_nonDel) + dcInStaffDelta + adjDelStaffRaw + adjNonDelStaffRaw + commDelStaffRaw + commNonDelStaffRaw;
          const newOtherExpTotal = getOldVal(23) + exactAdjDelExp + exactAdjNonDelExp + commDelExpRaw + commNonDelExpRaw + dcInExpDelta;
          const pBaseNoGP = newTotalRev - trueStaffTotal - newOtherExpTotal;

          if (!hasFinancialDeltas) {
            M = baseM;
            B_del = basePS_del;
            B_nonDel = basePS_nonDel;
            B = B_del + B_nonDel;
          } else if (M_tgt > 0 && !forceZeroM && derivedStaffTotal > 0 && hasSalaries && baseM >= 0) {
            // Exact incremental No-GP solve preserving baseline M when delivery costs exceed M_tgt * rev
            const revOld = getOldVal(8);
            const rawNoGpTargetShift = (newTotalRev - revOld) * M_tgt - dcInStaffDelta - dcInExpDelta - exactAdjDelExp - commDelExpRaw - adjDelStaffRaw - commDelStaffRaw;
            const denom = Math.abs(1 - p * d) < 1e-9 ? 1 : (1 - p * d);
            const baseTrueBaseCoSNoGp = Math.max(0, revOld * M_tgt - baseM - basePS_del);
            const newTargetCoSNoGp = newTotalRev * M_tgt;
            const newTrueBaseCoSNoGp = baseTrueBaseCoSNoGp + (isContractorsDirectMode ? dcInStaffDelta : dcInExpDelta) + adjDelStaffRaw + commDelStaffRaw + exactAdjDelExp + commDelExpRaw;
            const bTemp = (p * (pBaseNoGP - newTargetCoSNoGp + newTrueBaseCoSNoGp)) / denom;
            const mTemp = newTargetCoSNoGp - newTrueBaseCoSNoGp - (bTemp * d);
            if (mTemp < 0 || (baseM === 0 && rawNoGpTargetShift <= 0)) {
              M = 0;
              B = p * pBaseNoGP;
            } else {
              M = mTemp;
              B = bTemp;
            }
            B_del = B * d;
            B_nonDel = B * (1 - d);
          } else {
            M = 0;
            B = p * pBaseNoGP;
            B_del = B;
            B_nonDel = 0;
          }
        }

        scenarioMeta.mCos[m] = Math.round(M);
        scenarioMeta.mCosDel[m] = Math.round(M);
        scenarioMeta.mCosNonDel[m] = 0;
        scenarioMeta.psDel[m] = Math.round(B_del);
        scenarioMeta.psNonDel[m] = Math.round(B_nonDel);
        scenarioMeta.adjDelStaff[m] = adjDelStaffRaw;
        scenarioMeta.adjNonDelStaff[m] = adjNonDelStaffRaw;
        scenarioMeta.adjDelExp[m] = Math.round(exactAdjDelExp);
        scenarioMeta.adjNonDelExp[m] = Math.round(exactAdjNonDelExp);
        scenarioMeta.adjRev[m] = adjs.rev[m] || 0;
        scenarioMeta.exactAdjDelExp[m] = exactAdjDelExp;
        scenarioMeta.exactAdjNonDelExp[m] = exactAdjNonDelExp;
        scenarioMeta.deltaMCos[m] = M - baseM;
        scenarioMeta.deltaProfitShare[m] = (B_del - basePS_del) + (B_nonDel - basePS_nonDel);
        const revOldNoGp = getOldVal(8);
        const baseTargetCoSNoGp = revOldNoGp * M_tgt;
        const baseTrueBaseCoSNoGp = M_tgt > 0 ? Math.max(0, baseTargetCoSNoGp - baseM - basePS_del) : 0;
        scenarioMeta.outgoingsSolveBase[m] =
          derivedStaffTotal !== null && (M_tgt !== 0 || p !== 0)
            ? {
                canSolve: true,
                isNoGp: true,
                M_tgt,
                p,
                d,
                del111: 1,
                forceZeroM,
                hasSalaries,
                baseM,
                basePS: basePS_del + basePS_nonDel,
                basePBase: revOldNoGp - (derivedStaffTotal - baseM - basePS_del - basePS_nonDel) - getOldVal(23),
                baseTargetCoS: baseTargetCoSNoGp,
                baseTrueBaseCoS: baseTrueBaseCoSNoGp,
              }
            : null;

        adjDelStaff = 0;
        adjNonDelStaff =
          Math.round((M - baseM) + (B - (basePS_del + basePS_nonDel)) + adjDelStaffRaw + adjNonDelStaffRaw + commDelStaffRaw + commNonDelStaffRaw) +
          (isContractorsDirectMode ? deltaDC : 0);
        adjDelExp = 0;
        adjNonDelExp = Math.round(exactAdjDelExp + exactAdjNonDelExp + commDelExpRaw + commNonDelExpRaw) + (isRevMode && !isContractorsDirectMode ? deltaDC : 0);
      } else {
        let newDirectCosts = isRevMode && !isContractorsDirectMode ? exactNewDC : 0;
        let newOtherExpDel = getOldVal(otherExpDelRowIdx) + exactAdjDelExp + commDelExpRaw;
        let newOtherExpNonDel = getOldVal(23) + exactAdjNonDelExp + commNonDelExpRaw;

        const mBaseDel = baseM * del111;
        const mBaseNonDel = baseM * (1 - del111);
        const row11Masked = isSeniorRestricted || isSourceRowRedacted(11, m);
        const row22Masked = isSeniorRestricted || isSourceRowRedacted(22, m);
        const oldStaffDel = row11Masked
          ? (isSourceRowRedacted(15, m) ? null : (getOldVal(15) - (isRevMode && !isContractorsDirectMode ? exactOldDC : 0) - getOldVal(otherExpDelRowIdx)))
          : getOldVal(11);
        const oldStaffNonDel = row22Masked
          ? (isSourceRowRedacted(25, m) ? null : (getOldVal(25) - getOldVal(23)))
          : getOldVal(22);

        if (oldStaffDel === null || oldStaffNonDel === null) {
          M = baseM;
          B_del = basePS_del;
          B_nonDel = basePS_nonDel;
          B = B_del + B_nonDel;
        } else {
          let trueStaffDel =
            (oldStaffDel - mBaseDel - basePS_del) +
            (isContractorsDirectMode ? (exactNewDC - exactOldDC) : 0) +
            adjDelStaffRaw +
            commDelStaffRaw;
          let trueStaffNonDel = (oldStaffNonDel - mBaseNonDel - basePS_nonDel) + adjNonDelStaffRaw + commNonDelStaffRaw;

          let pBase = newTotalRev - newDirectCosts - newOtherExpDel - newOtherExpNonDel - trueStaffDel - trueStaffNonDel;

          let targetCoS = newTotalRev * M_tgt;
          let trueBaseCoS = newDirectCosts + newOtherExpDel + trueStaffDel;

          if (!hasFinancialDeltas) {
            M = baseM;
            B_del = basePS_del;
            B_nonDel = basePS_nonDel;
            B = B_del + B_nonDel;
          } else if (!hasSalaries) {
            // Outgoings!G235 = IFERROR(G234*(G6/(G6+G7))) returns 0 when G6+G7=0
            B = 0;
            B_del = 0;
            B_nonDel = 0;
            M = (M_tgt > 0 && !forceZeroM) ? Math.max(0, targetCoS - trueBaseCoS) : 0;
          } else {
            if (M_tgt > 0 && !forceZeroM) {
              let denom = 1 - (p * d);
              if (Math.abs(denom) < 1e-9) denom = 1;
              let B_temp = (p * (pBase - targetCoS + trueBaseCoS)) / denom;
              let M_temp = targetCoS - trueBaseCoS - (B_temp * d);

              if (M_temp < 0) {
                M = 0;
                B = p * pBase;
              } else {
                M = M_temp;
                B = B_temp;
              }
            } else {
              M = 0;
              B = p * pBase;
            }

            if (M < 0) M = 0;

            B_del = B * d;
            B_nonDel = B * (1 - d);
          }
        }

        const mDel = M * del111;
        const mNonDel = M * (1 - del111);
        scenarioMeta.mCos[m] = Math.round(M);
        scenarioMeta.mCosDel[m] = Math.round(mDel);
        scenarioMeta.mCosNonDel[m] = Math.round(mNonDel);
        scenarioMeta.psDel[m] = Math.round(B_del);
        scenarioMeta.psNonDel[m] = Math.round(B_nonDel);
        scenarioMeta.adjDelStaff[m] = adjDelStaffRaw;
        scenarioMeta.adjNonDelStaff[m] = adjNonDelStaffRaw;
        scenarioMeta.adjDelExp[m] = Math.round(exactAdjDelExp);
        scenarioMeta.adjNonDelExp[m] = Math.round(exactAdjNonDelExp);
        scenarioMeta.adjRev[m] = adjs.rev[m] || 0;
        scenarioMeta.exactAdjDelExp[m] = exactAdjDelExp;
        scenarioMeta.exactAdjNonDelExp[m] = exactAdjNonDelExp;
        scenarioMeta.deltaMCos[m] = M - baseM;
        scenarioMeta.deltaProfitShare[m] = (B_del - basePS_del) + (B_nonDel - basePS_nonDel);
        if (oldStaffDel !== null && oldStaffNonDel !== null && (M_tgt !== 0 || p !== 0)) {
          const baseOldRev = getOldVal(8);
          const baseDcCos = isRevMode && !isContractorsDirectMode ? exactOldDC : 0;
          const baseTrueStaffDel = oldStaffDel - mBaseDel - basePS_del;
          const baseTrueStaffNonDel = oldStaffNonDel - mBaseNonDel - basePS_nonDel;
          const baseOtherExpDel = getOldVal(otherExpDelRowIdx);
          const baseOtherExpNonDel = getOldVal(23);
          const baseSolveP = baseOldRev - baseDcCos - baseOtherExpDel - baseOtherExpNonDel - baseTrueStaffDel - baseTrueStaffNonDel;
          scenarioMeta.outgoingsSolveBase[m] = {
            canSolve: true,
            isNoGp: false,
            M_tgt,
            p,
            d,
            del111,
            forceZeroM,
            hasSalaries,
            baseM,
            basePS: basePS_del + basePS_nonDel,
            basePBase: baseSolveP,
            baseTargetCoS: baseOldRev * M_tgt,
            baseTrueBaseCoS: baseDcCos + baseOtherExpDel + baseTrueStaffDel,
          };
          const hasBaseConfArr = outIdx >= 0 && Array.isArray(outgoingsMeta.makingUpCosBaseConf?.[outIdx]);
          if (hasBaseConfArr) {
            const baseConfM = parseMoney(outgoingsMeta.makingUpCosBaseConf[outIdx][m], ccySep);
            const basePipeAndNbDc = exactTotalPipeDC + baseNbDCArr[m];
            const confDcCos = Math.max(0, baseDcCos - (isRevMode && !isContractorsDirectMode ? basePipeAndNbDc : 0));
            const confTrueStaffDel = Math.max(0, baseTrueStaffDel - (isContractorsDirectMode ? basePipeAndNbDc : 0));
            const nonConfPnlRev = exactOldPipeRev + exactOldNB;
            const baseConfRev = isRevMode ? exactOldConfRev : Math.max(0, baseOldRev - nonConfPnlRev);
            const confTrueBaseCoS = confDcCos + baseOtherExpDel + confTrueStaffDel;
            const confPBase = baseConfRev - confDcCos - baseOtherExpDel - baseOtherExpNonDel - confTrueStaffDel - baseTrueStaffNonDel;
            scenarioMeta.outgoingsSolveBaseConf[m] = {
              canSolve: true,
              isNoGp: false,
              M_tgt,
              p,
              d,
              del111,
              forceZeroM,
              hasSalaries,
              baseM: baseConfM,
              basePS: basePS_del + basePS_nonDel,
              basePBase: confPBase,
              baseTargetCoS: baseConfRev * M_tgt,
              baseTrueBaseCoS: confTrueBaseCoS,
            };
          } else {
            scenarioMeta.outgoingsSolveBaseConf[m] = null;
          }
        } else {
          scenarioMeta.outgoingsSolveBase[m] = null;
          scenarioMeta.outgoingsSolveBaseConf[m] = null;
        }

        adjDelStaff =
          Math.round((mDel - mBaseDel) + (B_del - basePS_del) + adjDelStaffRaw + commDelStaffRaw) +
          (isContractorsDirectMode ? deltaDC : 0);
        adjNonDelStaff = Math.round((mNonDel - mBaseNonDel) + (B_nonDel - basePS_nonDel) + adjNonDelStaffRaw + commNonDelStaffRaw);
      }

      sumDeltaConfRev += deltaConfRev;
      sumDeltaPipeRev += deltaPipeRev;
      sumDeltaNB += deltaNB;
      sumDeltaDC += deltaDC;
      sumDeltaDelStaff += adjDelStaff;
      sumDeltaDelExp += adjDelExp;
      sumDeltaNonDelStaff += adjNonDelStaff;
      sumDeltaNonDelExp += adjNonDelExp;
    } else {
      // Total column uses horizontal delta sums
      deltaConfRev = sumDeltaConfRev;
      deltaPipeRev = sumDeltaPipeRev;
      deltaNB = sumDeltaNB;
      deltaDC = sumDeltaDC;
      adjDelStaff = sumDeltaDelStaff;
      adjDelExp = sumDeltaDelExp;
      adjNonDelStaff = sumDeltaNonDelStaff;
      adjNonDelExp = sumDeltaNonDelExp;
    }

    const setRowCellVal = (rIdx, formattedVal, mathVal) => {
      if (!rows[rIdx]) return;
      if (isTotalCol) {
        rows[rIdx].totalVal = formattedVal;
        rows[rIdx].totalMath = mathVal;
      } else {
        if (!Array.isArray(rows[rIdx].monthlyValues)) rows[rIdx].monthlyValues = new Array(12).fill("");
        rows[rIdx].monthlyValues[m] = formattedVal;
        if (!Array.isArray(rows[rIdx].monthlyMath)) rows[rIdx].monthlyMath = new Array(12).fill(null);
        rows[rIdx].monthlyMath[m] = mathVal;
      }
    };

    const colSelector = isTotalCol ? null : m;
    const applyDelta = (rIdx, delta) => {
      if (rows[rIdx] && rows[rIdx].label !== "Hide") {
        if ((isSeniorRestricted && (rIdx === 11 || rIdx === 22)) || isSourceRowRedacted(rIdx, colSelector)) {
          setRowCellVal(rIdx, "—", null);
          return;
        }
        const curRawMv = isTotalCol ? rows[rIdx].totalVal : rows[rIdx].monthlyValues?.[m];
        if (Math.abs(delta) < 1e-6 && curRawMv !== undefined && curRawMv !== null && curRawMv !== "") {
          return;
        }
        const visualBaseline = getVisualVal(rIdx);
        let valToFormat = visualBaseline + delta;
        if (rIdx === 4) {
          if (isTotalCol) {
            const hasAnyMonthlyPipe = rows[rIdx].monthlyValues.some((v) => Math.abs(parseMoney(v, ccySep)) > 0);
            if (!hasAnyMonthlyPipe || (isRevMode && valToFormat < 0)) {
              valToFormat = 0;
            }
          } else if (isRevMode && valToFormat < 0) {
            valToFormat = 0;
          }
        }
        const newVal = formatCurrency(valToFormat);
        setRowCellVal(rIdx, newVal, valToFormat);
      }
    };

    applyDelta(3, deltaConfRev); // Confirmed Revenue
    applyDelta(4, deltaPipeRev); // Pipeline Revenue
    applyDelta(5, deltaNB); // NB to Find

    const totalDeltaRev = deltaConfRev + deltaPipeRev + deltaNB;
    applyDelta(8, totalDeltaRev); // Total Rev

    // Recalculate Margins
    const getNewVal = (rIdx) => {
      if (!rows[rIdx] || rows[rIdx].label === "Hide") return 0;
      const rawMath = isTotalCol ? rows[rIdx].totalMath : rows[rIdx].monthlyMath?.[m];
      if (typeof rawMath === "number" && Number.isFinite(rawMath)) return rawMath;
      return parseMoney(isTotalCol ? rows[rIdx].totalVal : rows[rIdx].monthlyValues[m], ccySep);
    };

    if (isNoGrossProfitMode) {
      applyDelta(22, adjNonDelStaff); // Staff costs
      applyDelta(23, adjNonDelExp); // Other expenses
      const deltaOutgoings = adjNonDelStaff + adjNonDelExp;
      applyDelta(25, deltaOutgoings); // Total outgoings
      applyDelta(29, totalDeltaRev - deltaOutgoings); // Operating Profit

      const newTotalRev = getNewVal(8);
      if (rows[31] && rows[31].label !== "Hide") {
        const newOp = getNewVal(29);
        const opSign = newTotalRev < 0 && newOp < 0 ? -1 : 1;
        const pctRatio = newTotalRev ? (newOp / newTotalRev) * opSign : 0;
        setRowCellVal(31, formatPercent(pctRatio), pctRatio);
      }
      if (rows[33] && rows[33].label !== "Hide") {
        if (isSeniorRestricted || isSourceRowRedacted(33, colSelector) || isSourceRowRedacted(22, colSelector)) {
          setRowCellVal(33, "—", null);
        } else {
          const pctRatio = newTotalRev ? getNewVal(22) / newTotalRev : 0;
          setRowCellVal(33, formatPercent(pctRatio), pctRatio);
        }
      }
    } else {
      applyDelta(11, adjDelStaff); // Staff costs delivery

      let deltaCOS = 0;
      if (isRevMode && !isContractorsDirectMode) {
        applyDelta(12, deltaDC); // Pass-through costs
        applyDelta(otherExpDelRowIdx, adjDelExp); // Other expenses - delivery
        deltaCOS = deltaDC + adjDelStaff + adjDelExp;
      } else {
        applyDelta(otherExpDelRowIdx, adjDelExp);
        deltaCOS = adjDelStaff + adjDelExp;
      }
      applyDelta(15, deltaCOS); // Total Costs of Sale

      const deltaGP = totalDeltaRev - deltaCOS;
      applyDelta(17, deltaGP); // Gross Profit

      applyDelta(22, adjNonDelStaff); // Staff costs non-delivery
      applyDelta(23, adjNonDelExp); // Other expenses non-delivery

      const deltaOverheads = adjNonDelStaff + adjNonDelExp;
      applyDelta(25, deltaOverheads); // Total Overheads

      applyDelta(29, deltaGP - deltaOverheads); // Operating Profit

      const newTotalRev = getNewVal(8);

      if (rows[19] && rows[19].label !== "Hide") {
        const pctRatio = newTotalRev ? getNewVal(17) / newTotalRev : 0;
        setRowCellVal(19, formatPercent(pctRatio), pctRatio);
      }
      if (rows[27] && rows[27].label !== "Hide") {
        const pctRatio = newTotalRev ? getNewVal(25) / newTotalRev : 0;
        setRowCellVal(27, formatPercent(pctRatio), pctRatio);
      }
      if (rows[31] && rows[31].label !== "Hide") {
        const newOp = getNewVal(29);
        const opSign = newTotalRev < 0 && newOp < 0 ? -1 : 1;
        const pctRatio = newTotalRev ? (newOp / newTotalRev) * opSign : 0;
        setRowCellVal(31, formatPercent(pctRatio), pctRatio);
      }
      if (rows[33] && rows[33].label !== "Hide") {
        if (isSeniorRestricted || isSourceRowRedacted(33, colSelector) || isSourceRowRedacted(11, colSelector) || isSourceRowRedacted(22, colSelector)) {
          setRowCellVal(33, "—", null);
        } else {
          const pctRatio = newTotalRev ? (getNewVal(22) + getNewVal(11)) / newTotalRev : 0;
          setRowCellVal(33, formatPercent(pctRatio), pctRatio);
        }
      }
    }
  }

  yearData.scenarioMeta = scenarioMeta;
  if (activeYear?.belowOperatingProfit) {
    const readRow12 = (rIdx) =>
      Array.from({ length: 12 }, (_, m) => {
        const rawM = rows[rIdx]?.monthlyMath?.[m];
        if (typeof rawM === "number" && Number.isFinite(rawM)) return rawM;
        const mv = rows[rIdx]?.monthlyValues?.[m];
        if (mv !== undefined && mv !== null && mv !== "" && mv !== "—") {
          return parseMoney(mv, ccySep);
        }
        return 0;
      });
    yearData.belowOperatingProfit = recomputeScenarioBelowOperatingProfit(activeYear.belowOperatingProfit, {
      revenueMonths: readRow12(8),
      operatingProfitMonths: readRow12(29),
      monthStatuses: yearData.statusValues || yearData.monthStatuses,
      priorFyEffectiveRate: scenariosConfig.priorFyEffectiveRate,
    });
  }
  return yearData;
}

export function getKPIColor(valStr, t1, t2, higherBetter = true) {
  if (!valStr || !String(valStr).includes("%")) return null;
  const num = parseFloat(String(valStr).replace(/%/g, "")) / 100;
  if (isNaN(num)) return null;

  let bg = "#d9ead3"; // sage green
  if (higherBetter) {
    if (num < t2) bg = "#f4cccc"; // rose pink
    else if (num <= t1) bg = "#fce5cd"; // peach
    else bg = "#d9ead3";
  } else {
    if (num > t1) bg = "#f4cccc";
    else if (num >= t2) bg = "#d9ead3";
    else bg = "#fce5cd";
  }
  return bg;
}

/**
 * Returns true when a performance/budget row label represents "New business to find".
 */
export function isNBToFindLabel(label) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return false;
  return (
    norm.startsWith("new business to find") ||
    norm.startsWith("nb to find") ||
    norm === "new business" ||
    norm === "new business revenue" ||
    norm === "new business income"
  );
}

/**
 * Checks whether a client uses "New business to find" anywhere in their performance data
 * (Year 0 + FY1–FY3). Returns boolean when determinable, or null when data is unavailable.
 */
export function hasNBToFindInPerformance(performanceData) {
  if (!performanceData) return null;
  if (typeof performanceData.hasNBToFind === "boolean") {
    return performanceData.hasNBToFind;
  }

  const years = performanceData.years;
  if (!Array.isArray(years) || years.length === 0) return null;

  const thousandsSeparator = performanceData.thousandsSeparator || ",";
  const isNonZeroValue = (raw) => {
    if (typeof raw === "number") return Number.isFinite(raw) && Math.abs(raw) >= 0.005;
    if (raw === undefined || raw === null) return false;
    const str = String(raw).trim();
    if (!str) return false;
    return Math.abs(parseMoney(str, thousandsSeparator)) >= 0.005;
  };

  for (const yr of years) {
    const rows = yr?.rows;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const nbRow = isNBToFindLabel(rows[5]?.label)
      ? rows[5]
      : rows.find((r) => isNBToFindLabel(r?.label));
    if (!nbRow) continue;

    if (Array.isArray(nbRow.monthlyMath) && nbRow.monthlyMath.some(isNonZeroValue)) return true;
    if (Array.isArray(nbRow.monthlyValues) && nbRow.monthlyValues.some(isNonZeroValue)) return true;
    if (isNonZeroValue(nbRow.totalMath) || isNonZeroValue(nbRow.totalVal)) return true;
  }

  return false;
}

/**
 * Checks whether a client has any non-zero "New business to find" values across all 3 budget years.
 * Returns boolean when determinable, or null when budget data is unavailable.
 */
export function hasNBToFindInBudget(budgetData, isRevMode = null) {
  if (!budgetData) return null;
  if (typeof budgetData.hasNBToFind === "boolean") {
    return budgetData.hasNBToFind;
  }

  const rawVals = budgetData.rawVals;
  if (!Array.isArray(rawVals) || rawVals.length === 0) return null;
  const mathVals = Array.isArray(budgetData.mathVals) ? budgetData.mathVals : rawVals;

  const effectiveRevMode =
    typeof isRevMode === "boolean"
      ? isRevMode
      : String(budgetData.mode || "Revenue").toLowerCase() !== "income";

  let rowIdx = effectiveRevMode ? 6 : 22;
  if (!rawVals[rowIdx] || !isNBToFindLabel(rawVals[rowIdx]?.[0])) {
    rowIdx = rawVals.findIndex((r) => isNBToFindLabel(r?.[0]));
  }
  if (rowIdx < 0) return false;

  const yearStarts = [6, 21, 36];
  for (const startCol of yearStarts) {
    for (let offset = 0; offset < 12; offset++) {
      const col = startCol + offset;
      const mVal = mathVals?.[rowIdx]?.[col];
      if (typeof mVal === "number" && Number.isFinite(mVal) && Math.abs(mVal) >= 0.005) return true;
      const rVal = rawVals?.[rowIdx]?.[col];
      if (rVal !== undefined && rVal !== null && String(rVal).trim() !== "" && Math.abs(parseMoney(rVal)) >= 0.005) {
        return true;
      }
    }
    const totalCol = startCol + 13;
    const tmVal = mathVals?.[rowIdx]?.[totalCol];
    if (typeof tmVal === "number" && Number.isFinite(tmVal) && Math.abs(tmVal) >= 0.005) return true;
    const trVal = rawVals?.[rowIdx]?.[totalCol];
    if (trVal !== undefined && trVal !== null && String(trVal).trim() !== "" && Math.abs(parseMoney(trVal)) >= 0.005) {
      return true;
    }
  }

  return false;
}

/**
 * Formats the secondary metadata line for cash items in DeepDivePopover.
 * Order: <ref/desc> | <status> | <date or Expected date>
 * - Paid/settled items omit "Expected" (e.g. "0825 | Paid | 10-Dec-26")
 * - Unpaid items prefix date with "Expected " (no colon, e.g. "0852 | Sent | Expected 17-Dec-26")
 * - Pipeline items render "Expected <date>"
 */
export function formatCashPopoverMeta(item) {
  if (!item || typeof item !== "object") {
    return { descPart: "", statusLabel: "", dateLabel: "", tailText: "", fullText: "", isPaid: false };
  }

  const rawPayDate = String(item.payDateStr || "").trim();
  const hasPayDate = Boolean(rawPayDate && rawPayDate !== "—");

  if (item.isPipeline) {
    const dateLabel = hasPayDate ? `Expected ${rawPayDate}` : "";
    return {
      descPart: "",
      statusLabel: "",
      dateLabel,
      tailText: dateLabel,
      fullText: dateLabel,
      isPaid: false,
    };
  }

  const descPart =
    !item.isDirectCost && item.desc && item.desc !== item.name
      ? String(item.desc).trim()
      : "";

  const rawStatus = String(item.status || "").trim();
  const statusLower = rawStatus.toLowerCase();
  const statusLabel = rawStatus
    ? (item.isPartPayment && statusLower === "paid" ? "Paid (part)" : rawStatus)
    : "";

  const isPaid =
    statusLower === "paid" ||
    statusLower === "complete" ||
    ((statusLower.includes("part-paid") || statusLower.includes("part paid") || statusLower.includes("partpaid")) &&
      !statusLower.includes("balance"));

  const dateLabel = hasPayDate ? (isPaid ? rawPayDate : `Expected ${rawPayDate}`) : "";
  const tailText = [statusLabel, dateLabel].filter(Boolean).join(" | ");
  const fullText = [descPart, tailText].filter(Boolean).join(" | ");

  return { descPart, statusLabel, dateLabel, tailText, fullText, isPaid };
}

/**
 * Sorts flat Performance breakdown items (confirmed/pipeline revenue, direct costs, expenses).
 * - Keeps adjustment rows ("Rounding adjustment", "Scenario adjustment", etc.) pinned to the bottom.
 * - For amount_desc, sorts highest amount first, falling back to name order on ties.
 * - For name_asc (and tie-breaks):
 *   - Direct cost rows (`isDirectCost: true`) sort by vendor/name, then `jobLabel`/`jobName`.
 *   - Job revenue/pipeline rows sort by client name (`client`), then job name (`jobName`/`name`).
 *   - Expense categories (no `client`/`vendor`) sort by category `name`.
 */
export function sortPerformanceBreakdownItems(list, sortBy = "name_asc") {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const isAdjA = String(a?.name || "").toLowerCase().includes("adjustment");
    const isAdjB = String(b?.name || "").toLowerCase().includes("adjustment");
    if (isAdjA && !isAdjB) return 1;
    if (!isAdjA && isAdjB) return -1;
    if (sortBy === "amount_desc") {
      const diff = (Number(b?.amount) || 0) - (Number(a?.amount) || 0);
      if (Math.abs(diff) > 0.001) return diff;
    }
    const primaryA = a?.isDirectCost
      ? String(a?.vendor || a?.name || "").trim()
      : (String(a?.client || "").trim() || String(a?.vendor || "").trim() || String(a?.name || "").trim());
    const primaryB = b?.isDirectCost
      ? String(b?.vendor || b?.name || "").trim()
      : (String(b?.client || "").trim() || String(b?.vendor || "").trim() || String(b?.name || "").trim());
    const cmp = primaryA.localeCompare(primaryB, undefined, { sensitivity: "base" });
    if (cmp !== 0) return cmp;
    const secondaryA = a?.isDirectCost
      ? (String(a?.jobLabel || "").trim() || String(a?.jobName || "").trim())
      : (String(a?.jobName || "").trim() || String(a?.name || "").trim() || String(a?.jobLabel || "").trim());
    const secondaryB = b?.isDirectCost
      ? (String(b?.jobLabel || "").trim() || String(b?.jobName || "").trim())
      : (String(b?.jobName || "").trim() || String(b?.name || "").trim() || String(b?.jobLabel || "").trim());
    return secondaryA.localeCompare(secondaryB, undefined, { sensitivity: "base" });
  });
}
