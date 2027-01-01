import { compileSearchQuery, matchesCompiledSearchQuery } from "./searchHelpers.js";

const MONTH_NAMES_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDateDMmmYy(val) {
  if (val == null || val === "") return "";
  const s = String(val).trim();
  const num = Number(s);
  if (!isNaN(num) && num >= 35000 && num <= 60000) {
    const utcDays = num - 25569;
    const date = new Date(utcDays * 86400 * 1000);
    const d = date.getUTCDate();
    const m = MONTH_NAMES_SHORT[date.getUTCMonth()];
    const yy = String(date.getUTCFullYear()).slice(-2);
    return `${d}-${m}-${yy}`;
  }
  const mIso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (mIso) {
    const d = parseInt(mIso[3], 10);
    const m = MONTH_NAMES_SHORT[parseInt(mIso[2], 10) - 1] || "";
    const yy = mIso[1].slice(-2);
    return `${d}-${m}-${yy}`;
  }
  const mUk = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (mUk) {
    const d = parseInt(mUk[1], 10);
    const m = MONTH_NAMES_SHORT[parseInt(mUk[2], 10) - 1] || "";
    let yy = mUk[3];
    if (yy.length === 4) yy = yy.slice(-2);
    return `${d}-${m}-${yy}`;
  }
  const mText = s.match(/^(\d{1,2})[\s\-/.]([a-zA-Z]{3,})[\s\-/.](?:'?)(\d{2,4})$/);
  if (mText) {
    const d = parseInt(mText[1], 10);
    const rawMon = mText[2].toLowerCase();
    const mIdx = MONTH_NAMES_SHORT.findIndex((mn) => rawMon.startsWith(mn.toLowerCase()));
    const m = mIdx !== -1 ? MONTH_NAMES_SHORT[mIdx] : mText[2].slice(0, 3);
    let yy = mText[3];
    if (yy.length === 4) yy = yy.slice(-2);
    return `${d}-${m}-${yy}`;
  }
  return s;
}

const UUID_REF_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-\d+)?$/i;
const PLACEHOLDER_REF_RE = /^(?:PLACE|MANUAL|UNRECON)[-_]/i;
const GENERIC_DC_PLACEHOLDER_RE = /^Placeholder Entry\s*[-–—]\s*(?:Project|Retainer)\s+Direct\s+Cost$/i;
const PLACEHOLDER_VENDOR_RE = /^Placeholder Entry\s*[-–—]\s*(.+)$/i;

export function isUuidLikeRef(val) {
  return Boolean(val && UUID_REF_RE.test(String(val).trim()));
}

export function isPlaceholderRef(val) {
  return Boolean(val && PLACEHOLDER_REF_RE.test(String(val).trim()));
}

function isNoDescToken_(s) {
  return String(s || "").trim().toLowerCase() === "no desc";
}

function isJobTypeToken_(s) {
  const low = String(s || "").trim().toLowerCase();
  return low === "project" || low === "retainer";
}

export function getPulseBaseBillUuid(val) {
  if (!val) return null;
  const m = String(val).trim().match(UUID_REF_RE);
  return m ? m[1].toLowerCase() : null;
}

function parseStructuredVendorDesc_(rawDesc) {
  const str = String(rawDesc || "").trim();
  if (!str) return { vendorName: "", detail: "", structured: false };

  if (GENERIC_DC_PLACEHOLDER_RE.test(str)) {
    return { vendorName: "", detail: str, structured: true };
  }

  const placeholderVendorMatch = PLACEHOLDER_VENDOR_RE.exec(str);
  if (placeholderVendorMatch) {
    return {
      vendorName: placeholderVendorMatch[1].trim(),
      detail: "Placeholder entry",
      structured: true,
    };
  }

  const splitParensResult = (rawV, rawD) => {
    const v = String(rawV || "").trim();
    const d = String(rawD || "").trim();
    if (isNoDescToken_(v) && d) {
      return { vendorName: d, detail: "", structured: true };
    }
    if (isNoDescToken_(d)) {
      return { vendorName: v, detail: "", structured: true };
    }
    return { vendorName: v, detail: d, structured: true };
  };

  if (str.endsWith(")")) {
    let depth = 0;
    let matchIdx = -1;
    for (let i = str.length - 1; i >= 0; i--) {
      const ch = str[i];
      if (ch === ")") {
        depth += 1;
      } else if (ch === "(") {
        depth -= 1;
        if (depth === 0) {
          matchIdx = i;
          break;
        }
      }
    }
    if (matchIdx > 0 && /\s/.test(str[matchIdx - 1])) {
      const vendorName = str.slice(0, matchIdx).trim();
      const detail = str.slice(matchIdx + 1, str.length - 1).trim();
      if (vendorName) return splitParensResult(vendorName, detail);
    }
  }

  const openIdx = str.indexOf(" (");
  if (openIdx > 0) {
    const vendorName = str.slice(0, openIdx).trim();
    const rawDetail = str.slice(openIdx + 2).trim();
    const detail = rawDetail.endsWith(")") ? rawDetail.slice(0, -1).trim() : rawDetail;
    if (vendorName) return splitParensResult(vendorName, detail);
  }

  // QuickBooks multi-space padded format: e.g. "Flavia FC         ANRPR 135"
  const multiSpaceMatch = /^(\S[^\r\n]*?)\s{3,}(\S[^\r\n]*)$/.exec(str);
  if (multiSpaceMatch) {
    const v = multiSpaceMatch[1].trim();
    const d = multiSpaceMatch[2].trim();
    if (v) {
      return {
        vendorName: v,
        detail: isNoDescToken_(d) ? "" : d,
        structured: true,
      };
    }
  }

  if (isNoDescToken_(str)) {
    return { vendorName: "", detail: "", structured: true };
  }

  return { vendorName: str, detail: "", structured: false };
}

/**
 * Splits `"<Vendor Name> (<Bill description>)"` in linear time, handling nested
 * parentheses in the detail as well as vendor names containing parentheses.
 */
export function parseContractorDescription(rawDesc) {
  const { vendorName, detail } = parseStructuredVendorDesc_(rawDesc);
  return { vendorName, detail };
}

export function formatPulseRefLabel(p, type = "revenue", fallback = "Pulse item") {
  const ref = String(p?.ref || "").trim();
  const dateStr = formatDateDMmmYy(p?.payDate || p?.expDate || p?.date);

  if (type === "direct_costs") {
    if (ref && isJobTypeToken_(ref)) {
      return [dateStr, ref].filter(Boolean).join(" • ") || fallback;
    }
    if (ref && !isUuidLikeRef(ref) && !PLACEHOLDER_REF_RE.test(ref)) {
      return `Bill ${ref}`;
    }
    return dateStr || fallback;
  }

  if (type === "contractors") {
    if (ref && !isUuidLikeRef(ref) && !PLACEHOLDER_REF_RE.test(ref)) {
      return `Bill ${ref}`;
    }
    return dateStr || fallback;
  }

  if (ref && !isUuidLikeRef(ref)) {
    return `Inv ${ref}`;
  }
  if (dateStr) return dateStr;
  return fallback;
}

export function getPulseCardDisplay(p, type = "revenue") {
  const rawClient = String(p?.client || "").trim();
  const rawJob = String(p?.job || "").trim();
  const rawVendor = String(p?.vendor || "").trim();
  const jobContext = [rawClient, rawJob].filter(Boolean).join(" — ");

  if (type === "contractors") {
    const rawDesc = String(p?.description || "").trim();
    const parsed = parseStructuredVendorDesc_(rawDesc);
    let vendor = "";
    let detail = "";
    if (parsed.structured) {
      vendor = parsed.vendorName || rawVendor;
      detail = parsed.detail;
    } else if (rawVendor) {
      vendor = rawVendor;
      detail = rawDesc && rawDesc.toLowerCase() !== rawVendor.toLowerCase() ? rawDesc : "";
    } else {
      vendor = parsed.vendorName;
      detail = parsed.detail;
    }

    if (rawClient) {
      if ((parsed.structured && vendor) || rawVendor) {
        return { header: vendor || rawVendor, subtext: detail, context: jobContext };
      }
      return { header: rawClient, subtext: rawDesc || rawJob || "", context: "" };
    }
    return {
      header: vendor || rawJob || "Contractor payment",
      subtext: detail || (vendor ? rawJob : ""),
      context: "",
    };
  }

  if (type === "direct_costs") {
    const rawDesc = String(p?.description || p?.type || "").trim();
    const parsed = parseStructuredVendorDesc_(rawDesc);
    let vendor = "";
    let detail = "";
    if (parsed.structured) {
      vendor = parsed.vendorName;
      if (!vendor && rawVendor && !GENERIC_DC_PLACEHOLDER_RE.test(rawVendor)) {
        vendor = rawVendor;
      }
      detail = parsed.detail;
    } else if (rawVendor && !GENERIC_DC_PLACEHOLDER_RE.test(rawVendor)) {
      vendor = rawVendor;
      detail = rawDesc && rawDesc.toLowerCase() !== rawVendor.toLowerCase() ? rawDesc : "";
    } else {
      vendor = parsed.vendorName;
      detail = parsed.detail;
    }

    if (vendor) {
      const context = jobContext && jobContext.toLowerCase() !== vendor.toLowerCase() ? jobContext : "";
      return { header: vendor, subtext: detail, context };
    }
    return {
      header: jobContext || "Direct cost",
      subtext: detail || "",
      context: "",
    };
  }

  if (rawClient && rawJob) {
    return { header: `${rawClient} — ${rawJob}`, subtext: "", context: "" };
  }
  return {
    header: rawClient || rawJob || "Pulse item",
    subtext: "",
    context: "",
  };
}

/**
 * Pairs bank transactions with Pulse items based on spreadsheet row cross-references
 * or heuristic amount matches, separating cleanly into matched pairs and unmatched lists.
 */
export function buildAlignedComparison(bankItems = [], pulseItems = [], options = {}) {
  const type = options.type || "revenue";
  const isCredit = type === "revenue";
  const maxVariancePct = options.maxVariancePct ?? 0.15;

  const isErr = (val) => {
    if (val == null) return false;
    const s = String(val).trim();
    return s.startsWith("#") || s === "—";
  };

  const thousandsSep = options.thousandsSeparator || ",";
  const parseAmt = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    const raw = String(v ?? "").trim();
    if (!raw || raw === "-" || raw === "—") return 0;
    const isParenNeg = raw.startsWith("(") && raw.endsWith(")");
    let s = raw.replace(/[£$€\s()]/g, "");
    if (!s || s === "-") return 0;
    if (s.includes(".") && s.includes(",")) {
      s = s.lastIndexOf(",") > s.lastIndexOf(".")
        ? s.replace(/\./g, "").replace(",", ".")
        : s.replace(/,/g, "");
    } else if (s.includes(",")) {
      const commaCount = (s.match(/,/g) || []).length;
      if (thousandsSep === "." && commaCount === 1) s = s.replace(",", ".");
      else if (commaCount === 1 && /^-?\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
      else s = s.replace(/,/g, "");
    } else if (thousandsSep === "." && /^-?\d{1,3}(?:\.\d{3})+$/.test(s)) {
      s = s.replace(/\./g, "");
    }
    if (isParenNeg && !s.startsWith("-")) s = `-${s}`;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
  };

  const getExpectedDirAmt = (b) => {
    const inV = parseAmt(b?.inAmt);
    const outV = parseAmt(b?.outAmt);
    if (isCredit) {
      if (outV > 0 && inV === 0) return -outV;
      return inV > 0 ? inV : parseAmt(b?.amount);
    }
    if (inV > 0 && outV === 0) return -inV;
    return outV > 0 ? outV : parseAmt(b?.amount);
  };

  const isSettledPulseItem = (p) => {
    const st = String(p?.status || "").trim().toLowerCase();
    return st === "paid" || st === "reconciled" || st === "complete" || st === "completed";
  };

  const cleanBank = (bankItems || []).filter((b) => {
    if (!b) return false;
    if (isErr(b.date) || isErr(b.payee) || isErr(b.inAmt) || isErr(b.outAmt) || isErr(b.amount)) return false;
    const inVal = Math.abs(parseAmt(b.inAmt));
    const outVal = Math.abs(parseAmt(b.outAmt));
    const amtVal = Math.abs(parseAmt(b.amount));
    return inVal > 0 || outVal > 0 || amtVal > 0;
  });

  const cleanPulse = (pulseItems || []).filter((p) => {
    if (!p) return false;
    return !isErr(p.client) && !isErr(p.amount) && !isErr(p.job);
  });

  const matchedPairs = [];
  const usedBankIndices = new Set();
  const usedPulseIndices = new Set();

  const extractCandidateRefs = (str) => {
    if (!str) return [];
    const refs = new Set();
    const s = String(str).slice(0, 500);
    const explicit = s.match(/(?:(?:INV|INVOICE|RV|REF|BILL)[-:\s#]*)?(?:[A-Z]{1,4}[-:\s#]*)?\d{2,7}/gi);
    if (explicit) {
      explicit.forEach((ex) => {
        const digits = ex.replace(/\D/g, "");
        if (digits.length >= 2) refs.add(digits);
      });
    }
    const numMatches = s.match(/\b\d{2,6}\b/g);
    if (numMatches) {
      numMatches.forEach((num) => refs.add(num));
    }
    return Array.from(refs);
  };

  const getBankRefs = (b) => {
    const list = [
      ...extractCandidateRefs(b.particulars),
      ...extractCandidateRefs(b.ref),
      ...extractCandidateRefs(b.payee),
    ];
    return Array.from(new Set(list));
  };

  const getPulseRef = (p) => {
    const rawRef = String(p?.ref || "").trim();
    if (!rawRef || isUuidLikeRef(rawRef) || PLACEHOLDER_REF_RE.test(rawRef)) return null;
    if (type === "direct_costs" && isJobTypeToken_(rawRef)) return null;
    const refs = extractCandidateRefs(rawRef);
    return refs.length > 0 ? refs[0] : rawRef.replace(/\D/g, "") || rawRef;
  };

  const hasExplicitRefToken = (b, refStr) => {
    if (!b || !refStr) return false;
    const cleanRef = String(refStr).replace(/\D/g, "");
    if (!cleanRef) return false;
    if (String(b.ref || "").replace(/\D/g, "") === cleanRef) return true;
    const combined = `${b.particulars || ""} ${b.ref || ""} ${b.payee || ""}`.slice(0, 500);
    const escaped = cleanRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const explicitPattern = new RegExp(`(?:inv|invoice|rv|bill|ref)[-:\\s#]*(?:[a-z]{1,4}[-:\\s#]*)?0*${escaped}\\b`, "i");
    if (explicitPattern.test(combined)) return true;
    if (cleanRef.length >= 4) {
      const partAndRef = `${b.particulars || ""} ${b.ref || ""}`.slice(0, 500);
      if (new RegExp(`\\b0*${escaped}\\b`, "i").test(partAndRef)) return true;
    }
    return false;
  };

  const stripLegalSuffixes = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/\b(?:limited|ltd|llp|llc|inc|plc)\b\.?/g, " ")
      .replace(/[^a-z0-9]/g, "");

  const namesMatch = (nameA, nameB) => {
    if (!nameA || !nameB) return false;
    const a = String(nameA).toLowerCase().replace(/[^a-z0-9]/g, "");
    const b = String(nameB).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a)) return true;
    const coreA = stripLegalSuffixes(nameA);
    const coreB = stripLegalSuffixes(nameB);
    return coreA.length >= 3 && coreB.length >= 3 && (coreA.includes(coreB) || coreB.includes(coreA));
  };

  const getPulseMatchNames = (p) => {
    const names = [];
    const addUniqueName = (val) => {
      const s = String(val || "").trim();
      if (s && !names.includes(s)) names.push(s);
    };

    const client = String(p?.client || "").trim();
    if (client) addUniqueName(client);

    if (type === "contractors" || type === "direct_costs") {
      const descSource = type === "contractors" ? p?.description : (p?.description || p?.type);
      const { vendorName } = parseContractorDescription(descSource);
      addUniqueName(vendorName);

      const explicitVendor = String(p?.vendor || "").trim();
      if (explicitVendor && !GENERIC_DC_PLACEHOLDER_RE.test(explicitVendor)) {
        addUniqueName(explicitVendor);
        const strippedVendor = parseContractorDescription(explicitVendor).vendorName;
        addUniqueName(strippedVendor);
      }
    }
    return names;
  };

  const pulseMatchesPayee = (p, bPayee) => {
    if (!bPayee) return false;
    return getPulseMatchNames(p).some((n) => namesMatch(bPayee, n));
  };

  const findCombo = (items, k, target, tolerance) => {
    const backtrack = (start, combo, currentSum) => {
      if (combo.length === k) {
        if (Math.abs(currentSum - target) < tolerance) return [...combo];
        return null;
      }
      for (let i = start; i < items.length; i++) {
        if (currentSum + items[i].amount > target + tolerance && items[i].amount > 0) continue;
        combo.push(items[i]);
        const res = backtrack(i + 1, combo, currentSum + items[i].amount);
        if (res) return res;
        combo.pop();
      }
      return null;
    };
    return backtrack(0, [], 0);
  };

  const findSubsetSum = (items, targetAmt, tolerance = 0.05) => {
    const totalSum = items.reduce((acc, it) => acc + it.amount, 0);
    if (Math.abs(totalSum - targetAmt) < tolerance) {
      return items;
    }
    if (items.length <= 12) {
      for (let size = 2; size < items.length; size++) {
        const combo = findCombo(items, size, targetAmt, tolerance);
        if (combo) return combo;
      }
    }
    return null;
  };

  // 1A. Exact 1-to-1 ref + amount match
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;
    const bRefs = getBankRefs(b);
    if (bRefs.length === 0) return;

    const pIdx = cleanPulse.findIndex((p, idx) => {
      if (usedPulseIndices.has(idx)) return false;
      const pRef = getPulseRef(p);
      if (!pRef || !bRefs.includes(pRef)) return false;
      const pAmt = parseAmt(p.amount);
      return Math.abs(bAmt - pAmt) < 0.05;
    });

    if (pIdx !== -1) {
      matchedPairs.push({ bank: b, pulse: cleanPulse[pIdx], matchType: "ref_exact" });
      usedBankIndices.add(bIdx);
      usedPulseIndices.add(pIdx);
    }
  });

  // 1B. 1 Bank item matches MULTIPLE Pulse items sharing an invoice reference
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;
    const bRefs = getBankRefs(b);
    if (bRefs.length === 0) return;

    for (const ref of bRefs) {
      const candidatePulseIndices = [];
      let sumPulse = 0;
      cleanPulse.forEach((p, pIdx) => {
        if (usedPulseIndices.has(pIdx)) return;
        const pRef = getPulseRef(p);
        if (pRef === ref) {
          candidatePulseIndices.push(pIdx);
          sumPulse += parseAmt(p.amount);
        }
      });

      if (candidatePulseIndices.length > 1) {
        if (Math.abs(sumPulse - bAmt) < 0.05) {
          const matchedPulseItems = candidatePulseIndices.map((i) => cleanPulse[i]);
          matchedPairs.push({
            bank: b,
            pulse: matchedPulseItems,
            isMultiPulse: true,
            matchType: "ref_multi_pulse",
          });
          usedBankIndices.add(bIdx);
          candidatePulseIndices.forEach((i) => usedPulseIndices.add(i));
          break;
        } else {
          const candidateItems = candidatePulseIndices.map((i) => ({ idx: i, amount: parseAmt(cleanPulse[i].amount) }));
          const subset = findSubsetSum(candidateItems, bAmt);
          if (subset && subset.length > 1) {
            const matchedPulseItems = subset.map((s) => cleanPulse[s.idx]);
            matchedPairs.push({
              bank: b,
              pulse: matchedPulseItems,
              isMultiPulse: true,
              matchType: "ref_multi_pulse",
            });
            usedBankIndices.add(bIdx);
            subset.forEach((s) => usedPulseIndices.add(s.idx));
            break;
          }
        }
      }
    }
  });

  // 1C. Multiple Bank partial payments matching 1 Pulse item by reference
  cleanPulse.forEach((p, pIdx) => {
    if (usedPulseIndices.has(pIdx) || !p.ref) return;
    const pAmt = parseAmt(p.amount);
    if (pAmt <= 0) return;
    const pRef = getPulseRef(p);
    if (!pRef) return;

    const candidateBankIndices = [];
    let sumBank = 0;
    cleanBank.forEach((b, bIdx) => {
      if (usedBankIndices.has(bIdx)) return;
      const bRefs = getBankRefs(b);
      if (bRefs.includes(pRef)) {
        candidateBankIndices.push(bIdx);
        sumBank += parseAmt(b.inAmt || b.outAmt || b.amount);
      }
    });

    if (candidateBankIndices.length > 1 && Math.abs(sumBank - pAmt) < 0.05) {
      const matchedBankItems = candidateBankIndices.map((i) => cleanBank[i]);
      matchedPairs.push({
        bank: matchedBankItems,
        pulse: p,
        isMultiBank: true,
        matchType: "ref_partial_sum",
      });
      candidateBankIndices.forEach((i) => usedBankIndices.add(i));
      usedPulseIndices.add(pIdx);
    }
  });

  // 2. Match by sheet matched ID
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    if (!b.matched || b.matched === "No Match" || b.matched === "Matched") return;

    const ids = String(b.matched).replace(/\*/g, "").split(",").map((s) => s.trim()).filter(Boolean);
    ids.forEach((id) => {
      const pIdx = cleanPulse.findIndex((p, idx) => !usedPulseIndices.has(idx) && (p.pulseId === id || p.matchedRow === id));
      if (pIdx !== -1) {
        matchedPairs.push({ bank: b, pulse: cleanPulse[pIdx], matchType: "sheet_id" });
        usedBankIndices.add(bIdx);
        usedPulseIndices.add(pIdx);
      }
    });
  });

  // 3A. Exact 1-to-1 amount + payee/client similarity + same date
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;

    const bPayee = b.payee || b.particulars || "";
    const bDateStr = formatDateDMmmYy(b.date);
    if (!bDateStr) return;

    const pIdx = cleanPulse.findIndex((p, idx) => {
      if (usedPulseIndices.has(idx)) return false;
      const pAmt = parseAmt(p.amount);
      if (Math.abs(bAmt - pAmt) > 0.01) return false;
      if (!pulseMatchesPayee(p, bPayee)) return false;
      const pDateStr = formatDateDMmmYy(p.expDate || p.payDate || p.date);
      return Boolean(pDateStr && pDateStr === bDateStr);
    });

    if (pIdx !== -1) {
      matchedPairs.push({ bank: b, pulse: cleanPulse[pIdx], matchType: "amt_name_date" });
      usedBankIndices.add(bIdx);
      usedPulseIndices.add(pIdx);
    }
  });

  // 3B. Exact 1-to-1 amount + payee/client similarity
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;

    const bPayee = b.payee || b.particulars || "";
    const pIdx = cleanPulse.findIndex((p, idx) => {
      if (usedPulseIndices.has(idx)) return false;
      const pAmt = parseAmt(p.amount);
      if (Math.abs(bAmt - pAmt) > 0.01) return false;
      return pulseMatchesPayee(p, bPayee);
    });

    if (pIdx !== -1) {
      matchedPairs.push({ bank: b, pulse: cleanPulse[pIdx], matchType: "amt_name" });
      usedBankIndices.add(bIdx);
      usedPulseIndices.add(pIdx);
    }
  });

  // 4A. 1 Bank item matches MULTIPLE Pulse items for the same client/contractor
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;
    const bPayee = b.payee || b.particulars || "";
    if (!bPayee) return;

    const candidatePulseIndices = [];
    let sumPulse = 0;
    cleanPulse.forEach((p, pIdx) => {
      if (usedPulseIndices.has(pIdx)) return;
      if (pulseMatchesPayee(p, bPayee)) {
        candidatePulseIndices.push(pIdx);
        sumPulse += parseAmt(p.amount);
      }
    });

    if (candidatePulseIndices.length > 1) {
      // Prioritise Pulse line items sharing the exact same base Xero bill UUID
      const uuidGroups = new Map();
      candidatePulseIndices.forEach((pIdx) => {
        const baseUuid = getPulseBaseBillUuid(cleanPulse[pIdx]?.ref);
        if (!baseUuid) return;
        if (!uuidGroups.has(baseUuid)) uuidGroups.set(baseUuid, []);
        uuidGroups.get(baseUuid).push(pIdx);
      });

      for (const groupIndices of uuidGroups.values()) {
        if (groupIndices.length > 1) {
          const groupSum = groupIndices.reduce((acc, i) => acc + parseAmt(cleanPulse[i].amount), 0);
          if (Math.abs(groupSum - bAmt) < 0.05) {
            matchedPairs.push({
              bank: b,
              pulse: groupIndices.map((i) => cleanPulse[i]),
              isMultiPulse: true,
              matchType: "payee_bill_uuid_multi_pulse",
            });
            usedBankIndices.add(bIdx);
            groupIndices.forEach((i) => usedPulseIndices.add(i));
            return;
          }
        }
      }

      if (Math.abs(sumPulse - bAmt) < 0.05) {
        const matchedPulseItems = candidatePulseIndices.map((i) => cleanPulse[i]);
        matchedPairs.push({
          bank: b,
          pulse: matchedPulseItems,
          isMultiPulse: true,
          matchType: "payee_multi_pulse",
        });
        usedBankIndices.add(bIdx);
        candidatePulseIndices.forEach((i) => usedPulseIndices.add(i));
      } else {
        const candidateItems = candidatePulseIndices.map((i) => ({ idx: i, amount: parseAmt(cleanPulse[i].amount) }));
        const subset = findSubsetSum(candidateItems, bAmt);
        if (subset && subset.length > 1) {
          const matchedPulseItems = subset.map((s) => cleanPulse[s.idx]);
          matchedPairs.push({
            bank: b,
            pulse: matchedPulseItems,
            isMultiPulse: true,
            matchType: "payee_multi_pulse",
          });
          usedBankIndices.add(bIdx);
          subset.forEach((s) => usedPulseIndices.add(s.idx));
        }
      }
    }
  });

  // 4B. Multiple Bank items matching 1 Pulse item by payee/client
  cleanPulse.forEach((p, pIdx) => {
    if (usedPulseIndices.has(pIdx)) return;
    const pAmt = parseAmt(p.amount);
    if (getPulseMatchNames(p).length === 0 || pAmt <= 0) return;

    const candidateBankIndices = [];
    let sumBank = 0;
    cleanBank.forEach((b, bIdx) => {
      if (usedBankIndices.has(bIdx)) return;
      const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
      if (bAmt <= 0) return;
      const bPayee = b.payee || b.particulars || "";
      if (bPayee && pulseMatchesPayee(p, bPayee)) {
        candidateBankIndices.push(bIdx);
        sumBank += bAmt;
      }
    });

    if (candidateBankIndices.length > 1) {
      if (Math.abs(sumBank - pAmt) < 0.05) {
        const matchedBankItems = candidateBankIndices.map((i) => cleanBank[i]);
        matchedPairs.push({
          bank: matchedBankItems,
          pulse: p,
          isMultiBank: true,
          matchType: "payee_partial_sum",
        });
        candidateBankIndices.forEach((i) => usedBankIndices.add(i));
        usedPulseIndices.add(pIdx);
      } else {
        const candidateItems = candidateBankIndices.map((i) => ({
          idx: i,
          amount: parseAmt(cleanBank[i].inAmt || cleanBank[i].outAmt || cleanBank[i].amount),
        }));
        const subset = findSubsetSum(candidateItems, pAmt);
        if (subset && subset.length > 1) {
          const matchedBankItems = subset.map((s) => cleanBank[s.idx]);
          matchedPairs.push({
            bank: matchedBankItems,
            pulse: p,
            isMultiBank: true,
            matchType: "payee_partial_sum",
          });
          subset.forEach((s) => usedBankIndices.add(s.idx));
          usedPulseIndices.add(pIdx);
        }
      }
    }
  });

  // 4C. Settled FX / settlement variance matches
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = getExpectedDirAmt(b);
    if (bAmt <= 0) return;
    const bRefs = getBankRefs(b);
    if (bRefs.length === 0) return;
    const bPayee = b.payee || b.particulars || "";

    for (const ref of bRefs) {
      const candidatePulseIndices = [];
      let sumPulse = 0;
      let allSettledAndPositive = true;
      let hasPayeeOrExplicitRef = false;

      cleanPulse.forEach((p, pIdx) => {
        if (usedPulseIndices.has(pIdx)) return;
        const pRef = getPulseRef(p);
        if (pRef === ref) {
          const pAmt = parseAmt(p.amount);
          if (!isSettledPulseItem(p) || pAmt <= 0) {
            allSettledAndPositive = false;
          }
          if (pulseMatchesPayee(p, bPayee) || hasExplicitRefToken(b, ref)) {
            hasPayeeOrExplicitRef = true;
          }
          candidatePulseIndices.push(pIdx);
          sumPulse += pAmt;
        }
      });

      if (candidatePulseIndices.length > 1 && allSettledAndPositive && hasPayeeOrExplicitRef && sumPulse > 0) {
        const diff = Math.abs(bAmt - sumPulse);
        if (diff >= 0.05 && diff / sumPulse <= maxVariancePct) {
          matchedPairs.push({
            bank: b,
            pulse: candidatePulseIndices.map((i) => cleanPulse[i]),
            isMultiPulse: true,
            matchType: "ref_fx_multi_pulse",
          });
          usedBankIndices.add(bIdx);
          candidatePulseIndices.forEach((i) => usedPulseIndices.add(i));
          break;
        }
      }
    }
  });

  cleanPulse.forEach((p, pIdx) => {
    if (usedPulseIndices.has(pIdx) || !p.ref || !isSettledPulseItem(p)) return;
    const pAmt = parseAmt(p.amount);
    if (pAmt <= 0) return;
    const pRef = getPulseRef(p);
    if (!pRef) return;

    const otherSameRef = cleanPulse.some((op, oIdx) => oIdx !== pIdx && !usedPulseIndices.has(oIdx) && getPulseRef(op) === pRef);
    if (otherSameRef) return;

    const candidateBankIndices = [];
    let sumBank = 0;
    cleanBank.forEach((b, bIdx) => {
      if (usedBankIndices.has(bIdx)) return;
      const bAmt = getExpectedDirAmt(b);
      if (bAmt <= 0) return;
      const bRefs = getBankRefs(b);
      if (!bRefs.includes(pRef)) return;
      const bPayee = b.payee || b.particulars || "";
      if (pulseMatchesPayee(p, bPayee) || hasExplicitRefToken(b, pRef)) {
        candidateBankIndices.push(bIdx);
        sumBank += bAmt;
      }
    });

    if (candidateBankIndices.length > 1 && sumBank > 0) {
      const diff = Math.abs(sumBank - pAmt);
      if (diff >= 0.05 && diff / pAmt <= maxVariancePct) {
        matchedPairs.push({
          bank: candidateBankIndices.map((i) => cleanBank[i]),
          pulse: p,
          isMultiBank: true,
          matchType: "ref_fx_partial_sum",
        });
        candidateBankIndices.forEach((i) => usedBankIndices.add(i));
        usedPulseIndices.add(pIdx);
      }
    }
  });

  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = getExpectedDirAmt(b);
    if (bAmt <= 0) return;
    const bRefs = getBankRefs(b);
    if (bRefs.length === 0) return;
    const bPayee = b.payee || b.particulars || "";

    let bestPulseIdx = -1;
    let bestDiff = Infinity;

    cleanPulse.forEach((p, idx) => {
      if (usedPulseIndices.has(idx) || !isSettledPulseItem(p)) return;
      const pAmt = parseAmt(p.amount);
      if (pAmt <= 0) return;
      const pRef = getPulseRef(p);
      if (!pRef || !bRefs.includes(pRef)) return;
      if (!pulseMatchesPayee(p, bPayee) && !hasExplicitRefToken(b, pRef)) return;

      const diff = Math.abs(bAmt - pAmt);
      if (diff >= 0.05 && diff / pAmt <= maxVariancePct && diff < bestDiff) {
        bestDiff = diff;
        bestPulseIdx = idx;
      }
    });

    if (bestPulseIdx !== -1) {
      matchedPairs.push({ bank: b, pulse: cleanPulse[bestPulseIdx], matchType: "ref_fx_variance" });
      usedBankIndices.add(bIdx);
      usedPulseIndices.add(bestPulseIdx);
    }
  });

  // 5. Match by exact amount fallback
  cleanBank.forEach((b, bIdx) => {
    if (usedBankIndices.has(bIdx)) return;
    const bAmt = parseAmt(b.inAmt || b.outAmt || b.amount);
    if (bAmt <= 0) return;

    const pIdx = cleanPulse.findIndex((p, idx) => {
      if (usedPulseIndices.has(idx)) return false;
      const pAmt = parseAmt(p.amount);
      return Math.abs(bAmt - pAmt) < 0.01;
    });

    if (pIdx !== -1) {
      matchedPairs.push({ bank: b, pulse: cleanPulse[pIdx], matchType: "amt_only" });
      usedBankIndices.add(bIdx);
      usedPulseIndices.add(pIdx);
    }
  });

  const enrichedPairs = matchedPairs.map((pair) => {
    const bankList = Array.isArray(pair.bank) ? pair.bank : [pair.bank];
    const pulseList = Array.isArray(pair.pulse) ? pair.pulse : [pair.pulse];
    const bankTotal = Math.round(bankList.reduce((acc, item) => acc + getExpectedDirAmt(item), 0) * 100) / 100;
    const pulseTotal = Math.round(pulseList.reduce((acc, item) => acc + parseAmt(item?.amount), 0) * 100) / 100;
    const amountDiff = Math.round((bankTotal - pulseTotal) * 100) / 100;
    const cashImpact = isCredit ? amountDiff : Math.round((pulseTotal - bankTotal) * 100) / 100;
    const hasVariance = Math.abs(amountDiff) >= 0.05;
    const variancePct = pulseTotal > 0 ? Math.round((amountDiff / pulseTotal) * 10000) / 100 : 0;
    return {
      ...pair,
      bankTotal,
      pulseTotal,
      amountDiff,
      cashImpact,
      hasVariance,
      variancePct,
    };
  });

  const variancePairs = enrichedPairs.filter((mp) => mp.hasVariance);
  const totalCashVariance = Math.round(variancePairs.reduce((s, mp) => s + mp.cashImpact, 0) * 100) / 100;

  const unmatchedBank = cleanBank.filter((_, idx) => !usedBankIndices.has(idx));
  const unmatchedPulse = cleanPulse.filter((_, idx) => !usedPulseIndices.has(idx));

  return { matchedPairs: enrichedPairs, unmatchedBank, unmatchedPulse, variancePairs, totalCashVariance };
}

/**
 * Summarizes settled FX / settlement variances from a comparison result for finalisation cards & note generation.
 */
export function summarizeSettlementVariances(comparison, type = "revenue") {
  const variancePairs = comparison?.variancePairs || [];
  const items = variancePairs.map((pair) => {
    const bankArr = Array.isArray(pair.bank) ? pair.bank : [pair.bank];
    const pulseArr = Array.isArray(pair.pulse) ? pair.pulse : [pair.pulse];
    const firstPulse = pulseArr[0];
    const hasPulseParty = Boolean(
      firstPulse &&
      (String(firstPulse.client || "").trim() ||
        String(firstPulse.vendor || "").trim() ||
        (type === "contractors" && parseContractorDescription(firstPulse.description).vendorName) ||
        (type === "direct_costs" && parseContractorDescription(firstPulse.description || firstPulse.type).vendorName))
    );
    const pulseHeader = hasPulseParty ? getPulseCardDisplay(firstPulse, type).header : "";
    const clientOrPayee = String(
      pulseHeader || bankArr[0]?.payee || bankArr[0]?.particulars || (type === "revenue" ? "Customer" : "Supplier")
    ).trim();
    const rawPulseRef = String(firstPulse?.ref || "").trim();
    const ref = String(
      (rawPulseRef && !isUuidLikeRef(rawPulseRef) ? rawPulseRef : "") || bankArr[0]?.ref || rawPulseRef
    ).trim();
    return {
      clientOrPayee,
      ref,
      bankAmt: pair.bankTotal,
      pulseAmt: pair.pulseTotal,
      amountDiff: pair.amountDiff,
      cashImpact: pair.cashImpact,
      variancePct: pair.variancePct,
    };
  });
  return {
    items,
    totalCashImpact: comparison?.totalCashVariance || 0,
  };
}

function parseTaxAmount_(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const str = String(val).trim();
  if (!str) return 0;
  const isParen = /^\(.*\)$/.test(str);
  const clean = str.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(clean);
  if (!Number.isFinite(num)) return 0;
  return isParen ? -num : num;
}

function roundTax2_(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return Object.is(r, -0) || r === 0 ? 0 : r;
}

function formatTaxGBP_(num) {
  if (num == null || Number.isNaN(Number(num))) return "£0.00";
  const n = Number(num);
  const sign = n < 0 ? "-" : "";
  return `${sign}£${Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function classifyTaxCategory_(rawCat) {
  const cat = String(rawCat || "").trim().toLowerCase();
  if (!cat) return null;
  if (cat.includes("non-operating income")) return null;
  if (cat.includes("non-operating expense")) return null;
  if (cat === "revenue") return null;
  if (cat === "salaries" || cat === "salary" || cat === "paye" || cat === "pension" || cat === "payroll" || cat === "wages") return null;
  if (cat === "dividends" || cat === "dividend") return null;
  if (cat === "contractors" || cat === "contractor") return null;
  if (cat === "direct costs" || cat === "direct cost") return null;
  if (cat === "outgoings" || cat === "outgoing") return null;
  if (cat === "vat" || cat.includes("vat")) return "vat";
  if (cat === "corp tax" || cat === "corporation tax" || cat.includes("corp")) return "corpTax";
  if (cat === "transfer" || cat.includes("transfer")) return "transfer";
  return null;
}

const TAX_ROW_META_ = {
  transfer: {
    key: "transfer",
    label: "Transfer",
    subLabel: "Transfers to and from tax account",
    categoryLabel: "Transfer",
  },
  corpTax: {
    key: "corpTax",
    label: "Corporation tax",
    subLabel: "Direct corporation tax payments or refunds",
    categoryLabel: "Corp tax",
  },
  vat: {
    key: "vat",
    label: "VAT",
    subLabel: "Direct VAT payments or refunds",
    categoryLabel: "VAT",
  },
};

/**
 * Builds a structured breakdown of the combined Tax total (Transfer + Corporation tax + VAT)
 * from live bank transactions, falling back to reconActuals summary totals when unavailable.
 */
export function buildCombinedTaxBreakdown({ bankTxns = [], reconActuals = null, resolveCategory = null } = {}) {
  if (Array.isArray(bankTxns) && bankTxns.length > 0) {
    const buckets = {
      transfer: { count: 0, inTotal: 0, outTotal: 0, net: 0 },
      corpTax: { count: 0, inTotal: 0, outTotal: 0, net: 0 },
      vat: { count: 0, inTotal: 0, outTotal: 0, net: 0 },
    };
    const transactions = [];

    bankTxns.forEach((tx, idx) => {
      if (!tx || typeof tx !== "object") return;
      const rawCat = typeof resolveCategory === "function"
        ? resolveCategory(tx)
        : (tx.category || tx.suggestedCategory || "");
      if (String(rawCat || "").trim().toLowerCase() === "[split]" && Array.isArray(tx.splits) && tx.splits.length > 0) {
        tx.splits.forEach((leg, sIdx) => {
          const legKey = classifyTaxCategory_(leg?.cash_category || leg?.cashCategory || "");
          if (!legKey) return;
          const legGross = parseTaxAmount_(leg?.gross_amount ?? leg?.grossAmount);
          const inVal = legGross > 0 ? legGross : 0;
          const outVal = legGross < 0 ? Math.abs(legGross) : 0;
          const netVal = inVal - outVal;
          const bucket = buckets[legKey];
          bucket.count += 1;
          bucket.inTotal = roundTax2_(bucket.inTotal + inVal);
          bucket.outTotal = roundTax2_(bucket.outTotal + outVal);
          bucket.net = roundTax2_(bucket.net + netVal);
          transactions.push({
            id: `${tx.id || `tax_tx_${tx.rowNum || idx}`}::split_${sIdx}`,
            date: formatDateDMmmYy(tx.date) || String(tx.date || ""),
            payee: String(tx.payee || "").trim(),
            particulars: String(leg?.note || tx.particulars || "").trim(),
            reference: String(tx.reference || tx.ref || "").trim(),
            accountName: String(tx.accountName || "").trim(),
            categoryKey: legKey,
            categoryLabel: TAX_ROW_META_[legKey].categoryLabel,
            inAmount: roundTax2_(inVal),
            outAmount: roundTax2_(outVal),
            netAmount: roundTax2_(netVal),
            isReconciled: tx.isReconciled !== false,
          });
        });
        return;
      }
      const categoryKey = classifyTaxCategory_(rawCat);
      if (!categoryKey) return;

      let inVal = parseTaxAmount_(tx.inAmount ?? tx.inAmt);
      let outVal = parseTaxAmount_(tx.outAmount ?? tx.outAmt);
      if (inVal === 0 && outVal === 0 && tx.amount !== undefined && tx.amount !== "") {
        const rawAmt = parseTaxAmount_(tx.amount);
        const isNeg = tx.isNegative !== undefined ? Boolean(tx.isNegative) : rawAmt < 0;
        if (isNeg) outVal = Math.abs(rawAmt);
        else inVal = Math.abs(rawAmt);
      }
      const netVal = inVal - outVal;

      const bucket = buckets[categoryKey];
      bucket.count += 1;
      bucket.inTotal = roundTax2_(bucket.inTotal + inVal);
      bucket.outTotal = roundTax2_(bucket.outTotal + outVal);
      bucket.net = roundTax2_(bucket.net + netVal);

      transactions.push({
        id: tx.id || `tax_tx_${tx.rowNum || idx}`,
        date: formatDateDMmmYy(tx.date) || String(tx.date || ""),
        payee: String(tx.payee || "").trim(),
        particulars: String(tx.particulars || "").trim(),
        reference: String(tx.reference || tx.ref || "").trim(),
        accountName: String(tx.accountName || "").trim(),
        categoryKey,
        categoryLabel: TAX_ROW_META_[categoryKey].categoryLabel,
        inAmount: roundTax2_(inVal),
        outAmount: roundTax2_(outVal),
        netAmount: roundTax2_(netVal),
        isReconciled: tx.isReconciled !== false,
      });
    });

    const rows = ["transfer", "corpTax", "vat"].map((key) => ({
      key: TAX_ROW_META_[key].key,
      label: TAX_ROW_META_[key].label,
      subLabel: TAX_ROW_META_[key].subLabel,
      count: buckets[key].count,
      inTotal: buckets[key].inTotal,
      outTotal: buckets[key].outTotal,
      net: buckets[key].net,
    }));

    const activeRowCount = rows.filter((r) => (r.count || 0) > 0 || Math.abs(r.net) >= 0.005).length;

    return {
      hasDetailedInOut: true,
      rows,
      total: {
        key: "total",
        label: "Tax total",
        count: rows.reduce((sum, r) => sum + r.count, 0),
        inTotal: roundTax2_(rows.reduce((sum, r) => sum + r.inTotal, 0)),
        outTotal: roundTax2_(rows.reduce((sum, r) => sum + r.outTotal, 0)),
        net: roundTax2_(rows.reduce((sum, r) => sum + r.net, 0)),
      },
      transactions,
      hasMixedCategories: activeRowCount >= 2,
    };
  }

  if (reconActuals && typeof reconActuals === "object") {
    const transferNet = roundTax2_(reconActuals.transfer || 0);
    const corpTaxNet = roundTax2_(reconActuals.corpTax || 0);
    const vatNet = roundTax2_(reconActuals.vat || 0);
    const totalNet = roundTax2_(transferNet + corpTaxNet + vatNet);
    const netByKey = {
      transfer: transferNet,
      corpTax: corpTaxNet,
      vat: vatNet,
    };
    const rows = ["transfer", "corpTax", "vat"].map((key) => ({
      key: TAX_ROW_META_[key].key,
      label: TAX_ROW_META_[key].label,
      subLabel: TAX_ROW_META_[key].subLabel,
      count: null,
      inTotal: null,
      outTotal: null,
      net: netByKey[key],
    }));
    const activeRowCount = rows.filter((r) => Math.abs(r.net) >= 0.005).length;

    return {
      hasDetailedInOut: false,
      rows,
      total: {
        key: "total",
        label: "Tax total",
        count: null,
        inTotal: null,
        outTotal: null,
        net: totalNet,
      },
      transactions: [],
      hasMixedCategories: activeRowCount >= 2,
    };
  }

  return null;
}

/**
 * Formats a multi-line hover tooltip for the Tax total pill showing the category breakdown.
 */
export function formatTaxTotalTooltip({ taxBreakdown = null, txVal = 0, combinedTotalVal = 0, isMatch = false } = {}) {
  const lines = [
    isMatch
      ? `Matches combined Corporation tax + VAT total: ${formatTaxGBP_(txVal)}`
      : `Variance: Tax total ${formatTaxGBP_(txVal)} vs Pulse total ${formatTaxGBP_(combinedTotalVal)} (Diff: ${formatTaxGBP_(txVal - combinedTotalVal)})`,
  ];

  if (taxBreakdown?.rows) {
    taxBreakdown.rows.forEach((row) => {
      if (taxBreakdown.hasDetailedInOut && row.inTotal > 0 && row.outTotal > 0) {
        lines.push(`${row.label}: ${formatTaxGBP_(row.net)} (In ${formatTaxGBP_(row.inTotal)}, Out ${formatTaxGBP_(row.outTotal)})`);
      } else {
        lines.push(`${row.label}: ${formatTaxGBP_(row.net)}`);
      }
    });
    lines.push("Click Breakdown to inspect full tax details.");
  }

  return lines.join("\n");
}

const NON_CASH_KEYWORD_TOKENS_ = ["non-cash", "noncash", "unreconciled", "p&l"];

function formatAmt2DP_(num) {
  if (!Number.isFinite(num) || num === 0) return "";
  return Math.abs(num).toFixed(2);
}

/**
 * Filters non-cash P&L addition items using the same account, category, and
 * search criteria as the Cashflow Recon bank transactions workbench bar.
 */
export function filterNonCashAdditions(
  items = [],
  { filterCategory = "ALL", filterAccount = "ALL", searchTerm = "" } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const cleanAccountFilter = String(filterAccount || "ALL").trim();
  const cleanCategoryFilter = String(filterCategory || "ALL").trim();
  const targetAccountLower = cleanAccountFilter !== "ALL" ? cleanAccountFilter.toLowerCase() : "";
  const targetCategoryLower = cleanCategoryFilter !== "ALL" ? cleanCategoryFilter.toLowerCase() : "";

  const parsedSearch = compileSearchQuery(searchTerm);

  return items.filter((u) => {
    if (!u || typeof u !== "object") return false;

    if (targetAccountLower) {
      const accLower = String(u.accountName || "").trim().toLowerCase();
      if (accLower !== targetAccountLower) return false;
    }

    if (targetCategoryLower) {
      if (targetCategoryLower !== "unreconciled" && targetCategoryLower !== "non-cash") {
        const cashCatLower = String(u.cashflowCategory || "").trim().toLowerCase();
        if (cashCatLower !== targetCategoryLower) return false;
      }
    }

    if (parsedSearch.isEmpty) return true;

    const outNum = Math.abs(parseTaxAmount_(u.outAmount ?? u.outAmt));
    const inNum = Math.abs(parseTaxAmount_(u.inAmount ?? u.inAmt));
    const rawNum = Math.abs(parseTaxAmount_(u.amount));
    const displayNum = outNum || inNum || rawNum;
    const outStr = outNum > 0 ? formatAmt2DP_(outNum) : "";
    const inStr = inNum > 0 ? formatAmt2DP_(inNum) : "";
    const amtStr = displayNum > 0 ? formatAmt2DP_(displayNum) : "";

    const fields = [
      u.payee,
      u.particulars,
      u.reference,
      u.plCategory,
      u.category,
      u.accountName,
      formatDateDMmmYy(u.date),
      u.date,
      outStr,
      inStr,
      amtStr,
      outNum > 0 ? String(outNum) : "",
      inNum > 0 ? String(inNum) : "",
      displayNum > 0 ? String(displayNum) : "",
    ];
    const fieldsNormalized = fields
      .filter((v) => v !== null && v !== undefined)
      .map((v) => String(v).trim().toLowerCase())
      .filter(Boolean)
      .join("\n");

    const numericAmounts = [outNum, inNum, displayNum];
    if (
      parsedSearch.phrases.length > 0 &&
      !matchesCompiledSearchQuery(
        fieldsNormalized,
        { raw: parsedSearch.raw, rawLower: parsedSearch.rawLower, phrases: parsedSearch.phrases, tokens: [], terms: parsedSearch.phrases, hasQuotes: true, isEmpty: false },
        { matchAll: true, emptyReturnsFalse: true }
      )
    ) {
      return false;
    }
    return parsedSearch.tokens.every((token) => {
      if (
        matchesCompiledSearchQuery(
          fieldsNormalized,
          { raw: token, rawLower: token, phrases: [], tokens: [token], terms: [token], hasQuotes: false, isEmpty: false },
          { matchAll: true, emptyReturnsFalse: true, numericAmounts }
        )
      ) {
        return true;
      }
      if (token.length >= 3 && NON_CASH_KEYWORD_TOKENS_.some((kw) => kw.startsWith(token))) {
        return true;
      }
      return false;
    });
  });
}
