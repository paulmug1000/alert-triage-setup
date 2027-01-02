/**
 * ============================================================================
 * SHARED INVOICE MATCHING GUARDS, SCORING & SPLIT RECOMMENDATION HELPERS
 * ============================================================================
 * Pure-JS domain helpers shared across `nativeInvoiceAutomatorService.js`,
 * `triageAnalyzerService.js`, and reliability unit tests.
 *
 * Strictly server-only (`typeof window !== "undefined"` throws).
 * ============================================================================
 */

import { DEFAULT_AUTO_MATCH_DRAFTS, parseAutoMatchDrafts } from "../utils/helpers.js";
import { isQuickBooksAccountingTool } from "../utils/accountingProviderRegistry.js";
import { reconcileInvoiceRechargedFromLines } from "./sharedHelpers.js";
import { evaluateLearnedInvoiceClientMatch, evaluateLearnedInvoiceLineTarget } from "../utils/matchingLearningEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/invoiceMatchingHelpers.js must never run in browser code.");
}

const JOB_HINT_STOP_WORDS_ = new Set([
  "the", "a", "an", "and", "of", "for", "with", "at", "by", "in", "on", "to",
  "instalment", "installment", "part", "fees", "fee", "pr", "services", "service",
  "monthly", "invoice", "payment", "upfront", "completion", "balance", "po",
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september",
  "october", "november", "december",
  "2024", "2025", "2026", "2027", "2028", "2029", "2030",
]);

const LINE_COMPONENT_BOILERPLATE_WORDS_ = new Set([
  "retainer", "support", "management", "ongoing", "work", "project", "phase",
  "hours", "hour", "days", "day", "weekly", "quarterly", "annual", "yearly",
  "billing", "charge", "charges", "cost", "costs", "item", "line", "pack",
  "package", "plan", "tier", "account", "client", "agency", "digital",
]);

const NON_JOB_CODE_PREFIXES_ = new Set([
  "PO", "INV", "REF", "NO", "FY",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
  "Q1", "Q2", "Q3", "Q4",
]);

const PLACEHOLDER_PROJECT_CODES_ = new Set(["-", "n/a", "na", "none", "—", "–"]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const cleaned = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned || cleaned === "-") return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function isBoundaryChar_(ch) {
  return !ch || !/[A-Za-z0-9]/.test(ch);
}

function hasBoundaryToken_(haystackLower, needleLower) {
  if (!haystackLower || !needleLower) return false;
  let pos = 0;
  while ((pos = haystackLower.indexOf(needleLower, pos)) !== -1) {
    const before = pos > 0 ? haystackLower[pos - 1] : "";
    const afterIdx = pos + needleLower.length;
    const after = afterIdx < haystackLower.length ? haystackLower[afterIdx] : "";
    if (isBoundaryChar_(before) && isBoundaryChar_(after)) {
      return true;
    }
    pos = pos + 1;
  }
  return false;
}

function isValidProjectCode_(codeRaw) {
  const s = String(codeRaw ?? "").trim();
  if (s.length < 3) return false;
  return !PLACEHOLDER_PROJECT_CODES_.has(s.toLowerCase());
}

/**
 * Normalizes invoice line items from either compact DB JSON (`{ d, a, r, ac, an }`)
 * or Triage detail format (`{ description, amountGbp, isRecharged, accountCode, accountName }`).
 */
export function normalizeInvoiceLineItems_(rawLineItems) {
  let arr = rawLineItems;
  if (typeof arr === "string") {
    try {
      const parsed = JSON.parse(arr);
      arr = Array.isArray(parsed) ? parsed : [];
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return [];

  return arr.map((item, idx) => {
    const obj = item && typeof item === "object" ? item : {};
    const desc = String(obj.description ?? obj.d ?? obj.Description ?? "").trim();
    const amtRaw = obj.amountGbp ?? obj.amount ?? obj.a ?? obj.LineAmount ?? 0;
    const amt = parseMoney_(amtRaw);
    const isRech =
      obj.isRecharged !== undefined
        ? Boolean(obj.isRecharged)
        : Boolean(obj.r === 1 || obj.r === true || obj.r === "1");
    const accountCode = String(obj.accountCode ?? obj.ac ?? obj.AccountCode ?? "").trim();
    const accountName = String(obj.accountName ?? obj.an ?? "").trim();
    const lineId = String(obj.lineId ?? obj.id ?? obj.LineItemID ?? "").trim();
    const taxRaw = obj.taxAmount ?? obj.t ?? obj.TaxAmount;
    const taxAmount = taxRaw !== undefined && taxRaw !== null && taxRaw !== "" ? round2_(parseMoney_(taxRaw)) : 0;
    return {
      index: idx,
      lineId,
      description: desc,
      amount: round2_(amt),
      taxAmount,
      isRecharged: isRech,
      accountCode,
      accountName,
    };
  });
}

/**
 * Returns normalized line items with non-zero financial amounts (`|amount| > 0.005`),
 * ignoring £0 narrative/header lines commonly used on Xero invoices.
 */
export function getNonZeroLineItems_(lineItems) {
  const normalized = normalizeInvoiceLineItems_(lineItems);
  return normalized.filter((li) => Math.abs(li.amount) > 0.005);
}

/**
 * Computes the formatted InvComp invoice reference matching `evaluateInvAppList` (`InvAppList!F1`).
 */
export function formatInvoiceNoByRule_(rawInvoiceNo, formatRule = "Full", invoiceType = "") {
  const nText = String(rawInvoiceNo ?? "").replace(/^'/, "").trim();
  if (!nText) return "";
  const rule = String(formatRule || "Full").trim().toLowerCase();
  if (rule === "full" || rule === "") return nText;
  const typeU = String(invoiceType ?? "").trim().toUpperCase();
  const isCn = typeU === "ACCRECCREDIT" || typeU === "CREDITMEMO" || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(nText);
  if (rule === "strippre") {
    const stripped = nText.replace(/^[^-]+-/, "");
    return isCn ? `CN-${stripped}` : stripped;
  }
  if (rule === "right4") {
    const groups = nText.match(/\d+/g);
    const digits = groups ? groups.join("").slice(-4) : "";
    return digits ? (isCn ? `CN-${digits}` : digits) : "";
  }
  if (rule === "right5") {
    const groups = nText.match(/\d+/g);
    const digits = groups ? groups.join("").slice(-5) : nText.slice(-5);
    return digits ? (isCn && !/^(?:CN|CR)/i.test(digits) ? `CN-${digits}` : digits) : "";
  }
  const groups = nText.match(/\d+/g);
  const digits = groups ? groups.join("").slice(-3) : "";
  return digits ? (isCn ? `CN-${digits}` : digits) : "";
}

/**
 * Builds an in-memory metadata index from `masterBundle.invoices` so `InvComp` matching
 * can inspect `line_items`, `recharged_amount`, and raw accounting `status` without modifying
 * the InvComp comparison grid schema.
 *
 * In `"Lines"` mode, lookup is strictly exact-reference so `-1` / `-2` rows never collide.
 */
export function buildInvoiceMetaLookupFromMasterBundle_(masterBundle, formatRule = "Full", invoiceMethod = "Whole") {
  const rawInvoices = Array.isArray(masterBundle?.accountingInvoices)
    ? masterBundle.accountingInvoices
    : (Array.isArray(masterBundle?.invoices) ? masterBundle.invoices : []);
  const isLinesMode = String(invoiceMethod || "Whole").trim().toLowerCase() === "lines";
  const byExact = new Map();
  const byFormatted = new Map();

  const pushEntry = (map, key, entry) => {
    if (!key) return;
    const k = key.toLowerCase();
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(entry);
  };

  for (const row of rawInvoices) {
    if (!row) continue;
    const kind = String(row.record_kind || "invoice").trim().toLowerCase();
    if (kind === "revenue_line") continue;

    const rawRow = Array.isArray(row.raw_row) && row.raw_row.length > 0 ? row.raw_row : null;
    const rawNo = String((row.invoice_number ?? rawRow?.[2] ?? rawRow?.[5]) || "").replace(/^'/, "").trim();
    if (!rawNo) continue;

    const invType = String((row.invoice_type ?? rawRow?.[4]) || "").trim().toUpperCase();
    const isQbRow =
      invType === "INVOICE" ||
      invType === "CREDITMEMO" ||
      isQuickBooksAccountingTool(masterBundle?.tenantKeyInfo?.accounting_tool || "");
    const rateVal = row.currency_rate ?? rawRow?.[16] ?? rawRow?.[12];
    const rate = Number(rateVal) > 0 ? Number(rateVal) : 1;
    const convToHome = (v) => round2_(isQbRow ? v * rate : v / rate);
    const subTotalGbp = convToHome(parseMoney_(row.sub_total ?? rawRow?.[13] ?? rawRow?.[18]));
    const rechargedGbp = convToHome(parseMoney_(row.recharged_amount ?? rawRow?.[17]));
    let creditNoteMeta = null;
    const rawMetaCell = row.credit_note_meta ?? rawRow?.[19];
    if (rawMetaCell && typeof rawMetaCell === "string" && rawMetaCell.replace(/^'/, "").trim().startsWith("{")) {
      try {
        creditNoteMeta = JSON.parse(rawMetaCell.replace(/^'/, "").trim());
      } catch (_) {
        creditNoteMeta = null;
      }
    } else if (rawMetaCell && typeof rawMetaCell === "object") {
      creditNoteMeta = rawMetaCell;
    }
    const isCreditNote = Boolean(
      kind === "credit_note" ||
      invType === "ACCRECCREDIT" ||
      invType === "CREDITMEMO" ||
      creditNoteMeta?.isCreditNote ||
      subTotalGbp < -0.005
    );
    const convertedLineItems = normalizeInvoiceLineItems_(row.line_items ?? rawRow?.[18]).map((li) => ({
      ...li,
      amount: rate === 1 ? li.amount : convToHome(li.amount),
    }));
    const entry = {
      externalId: String((row.external_id ?? rawRow?.[0]) || "").trim(),
      invoiceNumber: rawNo,
      contactName: String((row.contact_name ?? rawRow?.[1]) || "").trim(),
      rawStatus: String((row.status ?? rawRow?.[7] ?? rawRow?.[15]) || "").trim(),
      invoiceType: invType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
      isCreditNote,
      allocatedInvoiceNumbers: Array.isArray(creditNoteMeta?.allocatedInvoiceNumbers) ? creditNoteMeta.allocatedInvoiceNumbers : [],
      allocatedInvoiceIds: Array.isArray(creditNoteMeta?.allocatedInvoiceIds) ? creditNoteMeta.allocatedInvoiceIds : [],
      hasCashRefund: Boolean(creditNoteMeta?.hasCashRefund),
      remainingCredit: Number(creditNoteMeta?.remainingCredit) || 0,
      subTotal: subTotalGbp,
      rechargedAmount: reconcileInvoiceRechargedFromLines(rechargedGbp, convertedLineItems, { isCreditNote }),
      sentDate: row.issue_date ?? rawRow?.[5] ?? rawRow?.[6] ?? "",
      lineItems: convertedLineItems,
    };

    const lowerRaw = rawNo.toLowerCase();
    pushEntry(byExact, lowerRaw, entry);
    pushEntry(byExact, lowerRaw.replace(/^#/, ""), entry);

    const formatted = formatInvoiceNoByRule_(rawNo, formatRule, invType);
    if (formatted) {
      const lowerFmt = formatted.toLowerCase();
      pushEntry(byFormatted, lowerFmt, entry);
      pushEntry(byFormatted, lowerFmt.replace(/^#/, ""), entry);
    }
  }

  const pickBest = (candidates, { subTotal = undefined, client = undefined } = {}) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const targetAmt = subTotal !== undefined && subTotal !== null && subTotal !== "" ? parseMoney_(subTotal) : null;
    const targetClient = String(client || "").trim().toLowerCase();

    let best = candidates[0];
    let bestScore = -1;
    for (const c of candidates) {
      let s = 0;
      if (targetClient && c.contactName.toLowerCase() === targetClient) s += 10;
      if (targetAmt !== null && Math.abs(c.subTotal - targetAmt) <= 0.05) s += 20;
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    return best;
  };

  return {
    isLinesMode,
    find(invoiceNoFormatted, hint = {}) {
      const q = String(invoiceNoFormatted ?? "").replace(/^'/, "").trim().toLowerCase();
      if (!q) return null;
      const qNoHash = q.replace(/^#/, "");

      const exactMatches = byExact.get(q) || byExact.get(qNoHash);
      if (exactMatches?.length) return pickBest(exactMatches, hint);

      const fmtMatches = byFormatted.get(q) || byFormatted.get(qNoHash);
      if (fmtMatches?.length) return pickBest(fmtMatches, hint);

      if (isLinesMode) return null;

      // Fallback in Whole mode: leading-zero strip
      const qNoZero = qNoHash.replace(/^0+(?=\d)/, "");
      if (qNoZero && qNoZero !== qNoHash) {
        const zeroMatches = byExact.get(qNoZero) || byFormatted.get(qNoZero);
        if (zeroMatches?.length) return pickBest(zeroMatches, hint);
      }
      return null;
    },
  };
}

/**
 * Resolves the parent row index (0-based into `confirmedData`) for a row in `confirmedData`.
 */
function resolveRowParentIdx_(confirmedData, rowIdx, headerMap) {
  const clientIdx = headerMap["Client"];
  const jobIdx = headerMap["Job name"];
  const revIdx = headerMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
  const rechIdx =
    headerMap["Recharged expenses (excl VAT)"] !== undefined
      ? headerMap["Recharged expenses (excl VAT)"]
      : 17;
  const r = confirmedData[rowIdx] || [];
  const rev = parseMoney_(r[revIdx]);
  const rech = parseMoney_(r[rechIdx]);
  if (rev > 0 || rech > 0) return rowIdx;

  const thisClient = String(r[clientIdx] || "").trim().toLowerCase();
  const thisJob = String(r[jobIdx] || "").trim().toLowerCase();
  for (let p = rowIdx - 1; p >= 1; p--) {
    const pr = confirmedData[p] || [];
    const pClient = String(pr[clientIdx] || "").trim().toLowerCase();
    const pJob = String(pr[jobIdx] || "").trim().toLowerCase();
    const pRev = parseMoney_(pr[revIdx]);
    const pRech = parseMoney_(pr[rechIdx]);
    if (thisJob || thisClient) {
      if (pClient !== thisClient || pJob !== thisJob) break;
    } else if (!pClient && !pJob) {
      continue;
    }
    if (pRev > 0 || pRech > 0) return p;
    if (!thisJob && !thisClient && (pClient || pJob)) return p;
  }
  return rowIdx;
}

/**
 * Collects known `Project code` values across `confirmedData` mapped to owning `parentRowIdx` sets.
 */
export function collectKnownProjectCodes_(confirmedData, headerMap) {
  const map = new Map();
  if (!Array.isArray(confirmedData) || !headerMap) return map;
  const codeIdx = headerMap["Project code"];
  if (codeIdx === undefined) return map;

  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    if (!Array.isArray(row)) continue;
    const rawCode = String(row[codeIdx] ?? "").trim();
    if (!isValidProjectCode_(rawCode)) continue;
    const key = rawCode.toLowerCase();
    const parentIdx = resolveRowParentIdx_(confirmedData, i, headerMap);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(parentIdx);
  }
  return map;
}

/**
 * Extracts distinct project/ticket codes (e.g. `CRM-256`, `RSC-3156`) from text while
 * rejecting 3-segment PO numbers (e.g. `GCG-2025-0017`) and `PO ...` prefixes unless known.
 */
export function extractProjectCodesFromText_(text, knownCodesMap = null) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const rawLower = raw.toLowerCase();
  const found = new Set();

  if (knownCodesMap instanceof Map) {
    for (const knownLower of knownCodesMap.keys()) {
      if (hasBoundaryToken_(rawLower, knownLower)) {
        found.add(knownLower.toUpperCase());
      }
    }
  }

  const codeRe = /\b([A-Za-z]{2,5})-(\d{2,6})\b/g;
  let match;
  while ((match = codeRe.exec(raw)) !== null) {
    const full = match[0];
    const prefix = match[1].toUpperCase();
    const digits = match[2];
    const startIdx = match.index;
    const endIdx = startIdx + full.length;
    const fullUpper = full.toUpperCase();

    if (knownCodesMap instanceof Map && knownCodesMap.has(full.toLowerCase())) {
      found.add(fullUpper);
      continue;
    }

    // Reject 3-segment PO/contract numbers like GCG-2025-0017
    const afterSlice = raw.slice(endIdx);
    if (/^-\d/.test(afterSlice)) continue;
    const beforeSlice = raw.slice(Math.max(0, startIdx - 12), startIdx);
    if (/\d-$/.test(beforeSlice)) continue;

    // Reject explicit PO prefixes ("PO ...", "P.O. ...")
    if (/(?:^|[\s(])p\.?\s*o\.?[\s:#-]*$/i.test(beforeSlice)) continue;

    if (NON_JOB_CODE_PREFIXES_.has(prefix)) continue;
    if (/^20\d{2}$/.test(digits)) continue;

    found.add(fullUpper);
  }

  return Array.from(found);
}

function tokenizeMeaningfulJobWords_(normText) {
  if (!normText) return [];
  return String(normText)
    .split(" ")
    .filter((w) => w.length >= 3 && !JOB_HINT_STOP_WORDS_.has(w));
}

function defaultNormalizeText_(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Tiered job hint scoring for matching an invoice (and optionally its line descriptions)
 * to a job row:
 *  - +25: Project code match
 *  - +15: Normalized job name substring match
 *  - +10: Meaningful token overlap (after stripping boilerplate like instalment/part/PO/months)
 */
export function computeTieredJobHintBonus_(
  invoiceData,
  row,
  headerMap,
  { allowLineDescriptions = true, normalizeTextFn = defaultNormalizeText_ } = {}
) {
  const parts = [invoiceData?.job, invoiceData?.invoiceNo];
  if (allowLineDescriptions && Array.isArray(invoiceData?.lineItems)) {
    for (const li of invoiceData.lineItems) {
      const desc = String(li?.description ?? li?.d ?? "").trim();
      if (desc) parts.push(desc);
    }
  }
  const invRaw = parts
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");
  if (!invRaw) return { bonus: 0, tier: "none" };
  const invLower = invRaw.toLowerCase();

  const codeIdx = headerMap["Project code"];
  if (codeIdx !== undefined && row[codeIdx]) {
    const codeRaw = String(row[codeIdx]).trim();
    if (isValidProjectCode_(codeRaw) && hasBoundaryToken_(invLower, codeRaw.toLowerCase())) {
      return { bonus: 25, tier: "project_code" };
    }
  }

  const jobIdx = headerMap["Job name"];
  if (jobIdx !== undefined && row[jobIdx]) {
    const jobNorm = normalizeTextFn(row[jobIdx]);
    const invNorm = normalizeTextFn(invRaw);
    if (jobNorm.length >= 4 && invNorm.includes(jobNorm)) {
      return { bonus: 15, tier: "job_name_exact" };
    }

    const jobTokens = tokenizeMeaningfulJobWords_(jobNorm);
    const invTokens = new Set(tokenizeMeaningfulJobWords_(invNorm));
    if (jobTokens.length > 0 && invTokens.size > 0) {
      const uniqJobTokens = Array.from(new Set(jobTokens));
      let inter = 0;
      let hasLongHit = false;
      for (const t of uniqJobTokens) {
        if (invTokens.has(t)) {
          inter++;
          if (t.length >= 4) hasLongHit = true;
        }
      }
      if (inter > 0) {
        const union = uniqJobTokens.length + invTokens.size - inter;
        const jaccard = union > 0 ? inter / union : 0;
        const jobCoverage = inter / uniqJobTokens.length;
        if (
          (jaccard >= 0.45 && (hasLongHit || inter >= 2)) ||
          (uniqJobTokens.length >= 2 && jobCoverage >= 0.6 && hasLongHit) ||
          (uniqJobTokens.length === 1 && uniqJobTokens[0].length >= 5 && inter === 1)
        ) {
          return { bonus: 10, tier: "job_tokens" };
        }
      }
    }
  }

  return { bonus: 0, tier: "none" };
}

function lineMatchesJob_(line, row, headerMap, normalizeTextFn) {
  const desc = String(line?.description || "").trim();
  if (!desc) return false;
  const descLower = desc.toLowerCase();
  const codeIdx = headerMap["Project code"];
  if (codeIdx !== undefined && row[codeIdx]) {
    const codeRaw = String(row[codeIdx]).trim();
    if (isValidProjectCode_(codeRaw) && hasBoundaryToken_(descLower, codeRaw.toLowerCase())) {
      return true;
    }
  }
  const jobIdx = headerMap["Job name"];
  if (jobIdx !== undefined && row[jobIdx]) {
    const jobNorm = normalizeTextFn(row[jobIdx]);
    const descNorm = normalizeTextFn(desc);
    if (jobNorm.length >= 4 && descNorm.includes(jobNorm)) {
      return true;
    }
    const jobTokens = Array.from(new Set(tokenizeMeaningfulJobWords_(jobNorm)));
    const descTokens = new Set(tokenizeMeaningfulJobWords_(descNorm));
    if (jobTokens.length >= 2 && descTokens.size > 0) {
      let inter = 0;
      for (const t of jobTokens) {
        if (descTokens.has(t)) inter++;
      }
      if (inter >= 2 && inter / jobTokens.length >= 0.6) return true;
    }
  }
  return false;
}

/**
 * Multi-job line-item guards for `"Whole"` mode invoices:
 *  - Guard 1A: >= 2 distinct project codes on non-zero, non-recharged lines
 *  - Guard 1B: >= 2 non-zero lines independently match different open Confirmed jobs
 *  - Guard 1C: candidate-specific line contradiction (lines explicitly matching candidate sum to < 90% of invoice)
 */
export function evaluateMultiJobLineGuard_({
  invoiceData,
  confirmedData,
  headerMap,
  knownCodesMap = null,
  invoiceMethod = "Whole",
  candidateRow = null,
  candidateParentIdx = null,
  sourceAmountPence = 0,
  scoreClientMatchFn,
  normalizeTextFn = defaultNormalizeText_,
}) {
  if (String(invoiceMethod || "Whole").trim().toLowerCase() === "lines") {
    return { blocked: false };
  }
  const nonZeroLines = getNonZeroLineItems_(invoiceData?.lineItems);
  if (nonZeroLines.length < 2) {
    return { blocked: false };
  }

  const feeLines = nonZeroLines.filter((li) => !li.isRecharged);
  const linesToScan = feeLines.length >= 2 ? feeLines : nonZeroLines;
  const knownCodes =
    knownCodesMap instanceof Map ? knownCodesMap : collectKnownProjectCodes_(confirmedData, headerMap);

  // Guard 1A: Multiple distinct project codes across non-zero lines
  const foundCodes = new Set();
  for (const li of linesToScan) {
    const codes = extractProjectCodesFromText_(li.description, knownCodes);
    for (const c of codes) foundCodes.add(c);
  }
  if (foundCodes.size >= 2) {
    const owningParents = new Set();
    let allMappedToSameParent = true;
    for (const code of foundCodes) {
      const owners = knownCodes.get(code.toLowerCase());
      if (!owners || owners.size === 0) {
        allMappedToSameParent = false;
        break;
      }
      for (const pIdx of owners) owningParents.add(pIdx);
    }
    if (!allMappedToSameParent || owningParents.size > 1) {
      return {
        blocked: true,
        reason: "multi_project_codes",
        codes: Array.from(foundCodes),
      };
    }
  }

  // Candidate-level check (Guard 1C) when candidateRow is supplied
  if (candidateRow && headerMap) {
    let matchedSum = 0;
    let rechargedSum = 0;
    const matchedFeeLines = [];
    const unmatchedFeeLines = [];
    for (const li of nonZeroLines) {
      if (li.isRecharged) {
        rechargedSum += li.amount;
        continue;
      }
      if (lineMatchesJob_(li, candidateRow, headerMap, normalizeTextFn)) {
        matchedFeeLines.push(li);
        matchedSum += li.amount;
      } else {
        unmatchedFeeLines.push(li);
      }
    }
    const matchedAnyCandidateLine = matchedFeeLines.length > 0;
    const totalNeeded = sourceAmountPence > 0
      ? sourceAmountPence / 100
      : nonZeroLines.reduce((s, li) => s + li.amount, 0);

    // Allow composite job names split across multiple lines (e.g. job "Hudson Hifi and Aquabliss"
    // billed as Line 1 "Hudson Hifi" + Line 2 "Aquabliss") when unmatched lines exclusively cover
    // distinctive uncovered tokens of the SAME candidate job and do not match another open job or
    // carry a foreign project code.
    if (matchedAnyCandidateLine && unmatchedFeeLines.length > 0 && totalNeeded > 0 && matchedSum + rechargedSum < totalNeeded * 0.9) {
      const jobIdx = headerMap["Job name"];
      const codeIdx = headerMap["Project code"];
      const candJobNorm = jobIdx !== undefined && candidateRow[jobIdx] ? normalizeTextFn(candidateRow[jobIdx]) : "";
      const candJobTokens = Array.from(new Set(tokenizeMeaningfulJobWords_(candJobNorm)));
      const candJobTokenSet = new Set(candJobTokens);
      const candCodeLower =
        codeIdx !== undefined && candidateRow[codeIdx] && isValidProjectCode_(candidateRow[codeIdx])
          ? String(candidateRow[codeIdx]).trim().toLowerCase()
          : "";

      const coveredJobTokens = new Set();
      for (const li of matchedFeeLines) {
        const descTokens = tokenizeMeaningfulJobWords_(normalizeTextFn(li.description));
        for (const t of descTokens) {
          if (candJobTokenSet.has(t)) coveredJobTokens.add(t);
        }
      }
      const uncoveredJobTokens = new Set(candJobTokens.filter((t) => !coveredJobTokens.has(t)));

      if (uncoveredJobTokens.size > 0) {
        let otherOpenJobs = null;
        const matchesOtherOpenClientJob_ = (line) => {
          if (!Array.isArray(confirmedData) || typeof scoreClientMatchFn !== "function") {
            return false;
          }
          if (otherOpenJobs === null) {
            const clientIdx = headerMap["Client"];
            const revIdx = headerMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
            const rechIdx =
              headerMap["Recharged expenses (excl VAT)"] !== undefined
                ? headerMap["Recharged expenses (excl VAT)"]
                : 17;
            const sourceClient = String(invoiceData?.client || "").trim();
            const effCandidateParentIdx = Number.isInteger(candidateParentIdx) ? candidateParentIdx : null;
            const byParent = new Map();
            for (let i = 1; i < confirmedData.length; i++) {
              const r = confirmedData[i];
              if (!Array.isArray(r)) continue;
              const cScore = scoreClientMatchFn(sourceClient, r[clientIdx]).score;
              if (cScore <= 0) continue;
              const parentIdx = resolveRowParentIdx_(confirmedData, i, headerMap);
              if (effCandidateParentIdx !== null && parentIdx === effCandidateParentIdx) continue;
              if (confirmedData[parentIdx] === candidateRow) continue;
              if (!byParent.has(parentIdx)) {
                const parentRow = confirmedData[parentIdx] || r;
                const effRev = parseMoney_(parentRow[revIdx]) + parseMoney_(parentRow[rechIdx]);
                byParent.set(parentIdx, {
                  parentIdx,
                  parentRow,
                  effRev,
                  openSlotAmounts: [],
                  usedReal: 0,
                });
              }
              const entry = byParent.get(parentIdx);
              for (let s = 1; s <= 3; s++) {
                const amtH = s === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${s} (excl VAT)`;
                const refH = `Inv ${s} ref`;
                const ref = String(r[headerMap[refH]] || "").trim();
                const amt = parseMoney_(r[headerMap[amtH]]);
                const isPlaceholder = !ref || /place-inv|manual-inv/i.test(ref);
                if (isPlaceholder && amt > 0) {
                  entry.openSlotAmounts.push(amt);
                } else if (!isPlaceholder) {
                  entry.usedReal += amt;
                }
              }
            }
            otherOpenJobs = [];
            for (const entry of byParent.values()) {
              const remaining = entry.effRev > 0 ? entry.effRev - entry.usedReal : 0;
              const hasCapacity = entry.effRev <= 0 || remaining > 0.01 || entry.openSlotAmounts.length > 0;
              if (hasCapacity) {
                const otherJobNorm =
                  jobIdx !== undefined && entry.parentRow[jobIdx]
                    ? normalizeTextFn(entry.parentRow[jobIdx])
                    : "";
                otherOpenJobs.push({ parentRow: entry.parentRow, otherJobNorm });
              }
            }
          }
          const descNorm = normalizeTextFn(line?.description || "");
          for (const other of otherOpenJobs) {
            if (lineMatchesJob_(line, other.parentRow, headerMap, normalizeTextFn)) {
              return true;
            }
            if (
              other.otherJobNorm.length >= 4 &&
              (descNorm === other.otherJobNorm || descNorm.includes(other.otherJobNorm))
            ) {
              return true;
            }
          }
          return false;
        };

        for (const li of unmatchedFeeLines) {
          const lineCodes = extractProjectCodesFromText_(li.description, knownCodes);
          if (lineCodes.some((c) => c.toLowerCase() !== candCodeLower)) continue;
          if (matchesOtherOpenClientJob_(li)) continue;

          const descTokens = Array.from(new Set(tokenizeMeaningfulJobWords_(normalizeTextFn(li.description))));
          const uncoveredHits = descTokens.filter((t) => uncoveredJobTokens.has(t));
          if (!uncoveredHits.some((t) => !LINE_COMPONENT_BOILERPLATE_WORDS_.has(t))) continue;

          const nonBoilerplateDescTokens = descTokens.filter(
            (t) => candJobTokenSet.has(t) || !LINE_COMPONENT_BOILERPLATE_WORDS_.has(t)
          );
          if (
            nonBoilerplateDescTokens.length > 0 &&
            nonBoilerplateDescTokens.every((t) => candJobTokenSet.has(t))
          ) {
            matchedSum += li.amount;
          }
        }
      }
    }

    if (matchedAnyCandidateLine && totalNeeded > 0 && matchedSum + rechargedSum < totalNeeded * 0.9) {
      return {
        blocked: true,
        reason: "candidate_line_amount_contradiction",
        matchedSum: round2_(matchedSum + rechargedSum),
        totalNeeded: round2_(totalNeeded),
      };
    }
  }

  // Guard 1B: Invoice-level independent line matches across >= 2 distinct open Confirmed jobs
  if (!candidateRow && Array.isArray(confirmedData) && headerMap && typeof scoreClientMatchFn === "function") {
    const clientIdx = headerMap["Client"];
    const revIdx = headerMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
    const rechIdx =
      headerMap["Recharged expenses (excl VAT)"] !== undefined
        ? headerMap["Recharged expenses (excl VAT)"]
        : 17;
    const sourceClient = String(invoiceData?.client || "").trim();

    // Build open jobs for this client
    const openJobsByParent = new Map();
    for (let i = 1; i < confirmedData.length; i++) {
      const r = confirmedData[i];
      if (!Array.isArray(r)) continue;
      const cScore = scoreClientMatchFn(sourceClient, r[clientIdx]).score;
      if (cScore <= 0) continue;
      const parentIdx = resolveRowParentIdx_(confirmedData, i, headerMap);
      if (!openJobsByParent.has(parentIdx)) {
        const parentRow = confirmedData[parentIdx] || r;
        const effRev = parseMoney_(parentRow[revIdx]) + parseMoney_(parentRow[rechIdx]);
        openJobsByParent.set(parentIdx, {
          parentIdx,
          parentRow,
          effRev,
          openSlotAmounts: [],
          usedReal: 0,
        });
      }
      const entry = openJobsByParent.get(parentIdx);
      for (let s = 1; s <= 3; s++) {
        const amtH = s === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${s} (excl VAT)`;
        const refH = `Inv ${s} ref`;
        const ref = String(r[headerMap[refH]] || "").trim();
        const amt = parseMoney_(r[headerMap[amtH]]);
        const isPlaceholder = !ref || /place-inv|manual-inv/i.test(ref);
        if (isPlaceholder && amt > 0) {
          entry.openSlotAmounts.push(amt);
        } else if (!isPlaceholder) {
          entry.usedReal += amt;
        }
      }
    }

    const lineOwnerSets = [];
    for (const li of linesToScan) {
      const ownersForLine = new Set();
      for (const jobEntry of openJobsByParent.values()) {
        const remaining = jobEntry.effRev > 0 ? jobEntry.effRev - jobEntry.usedReal : 0;
        const hasCapacity = jobEntry.effRev <= 0 || remaining > 0.01 || jobEntry.openSlotAmounts.length > 0;
        if (!hasCapacity) continue;

        const codeOrNameMatch = lineMatchesJob_(li, jobEntry.parentRow, headerMap, normalizeTextFn);
        const exactSlotMatch = jobEntry.openSlotAmounts.some((sa) => Math.abs(sa - li.amount) <= 5);
        if (codeOrNameMatch) {
          ownersForLine.add(jobEntry.parentIdx);
        } else if (exactSlotMatch) {
          // Only credit slot amount match if corroborated by at least one job token or if the line amount > 0
          const hint = computeTieredJobHintBonus_(
            { job: li.description, invoiceNo: "", lineItems: [] },
            jobEntry.parentRow,
            headerMap,
            { allowLineDescriptions: false, normalizeTextFn }
          );
          if (hint.bonus > 0) {
            ownersForLine.add(jobEntry.parentIdx);
          }
        }
      }
      if (ownersForLine.size === 1) {
        lineOwnerSets.push(Array.from(ownersForLine)[0]);
      }
    }

    const distinctMatchedParents = new Set(lineOwnerSets);
    if (distinctMatchedParents.size >= 2) {
      return {
        blocked: true,
        reason: "multi_job_line_matches",
        matchedParentRows: Array.from(distinctMatchedParents),
      };
    }
  }

  return { blocked: false };
}

/**
 * Indexes per-end-client consolidated billing history from `confirmedData`.
 * A real invoice appearing across >= 2 distinct parent jobs counts as split.
 */
export function buildConsolidatedClientsMap_(
  confirmedData,
  headerMap,
  normalizeTextFn = defaultNormalizeText_,
  isPlaceholderInvoiceFn = (ref) => !ref || /place-inv|manual-inv/i.test(String(ref)),
  normalizeInvoiceRefFn = (v) => String(v || "").replace(/[\s\u00A0]/g, "").toUpperCase()
) {
  const clientInvJobs = new Map();
  if (!Array.isArray(confirmedData) || !headerMap) return new Map();

  const clientIdx = headerMap["Client"];
  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    if (!Array.isArray(row)) continue;
    const parentIdx = resolveRowParentIdx_(confirmedData, i, headerMap);
    const rawClient = row[clientIdx] || confirmedData[parentIdx]?.[clientIdx] || "";
    const clientNormKey = normalizeTextFn(rawClient);
    if (!clientNormKey) continue;

    for (let j = 1; j <= 3; j++) {
      const statusRaw = String(row[headerMap[`Inv ${j} status`]] || "").trim().toLowerCase();
      if (statusRaw.includes("balance")) continue;
      const refRaw = row[headerMap[`Inv ${j} ref`]];
      if (!refRaw || refRaw === 0 || isPlaceholderInvoiceFn(refRaw)) continue;
      const refNorm = normalizeInvoiceRefFn(refRaw);
      if (!refNorm) continue;

      if (!clientInvJobs.has(clientNormKey)) clientInvJobs.set(clientNormKey, new Map());
      const invMap = clientInvJobs.get(clientNormKey);
      if (!invMap.has(refNorm)) invMap.set(refNorm, new Set());
      invMap.get(refNorm).add(parentIdx);
    }
  }

  const result = new Map();
  for (const [clientKey, invMap] of clientInvJobs.entries()) {
    const totalInvoices = invMap.size;
    let splitInvoices = 0;
    for (const parentSet of invMap.values()) {
      if (parentSet.size >= 2) splitInvoices++;
    }
    const isConsolidated =
      splitInvoices >= 3 || (splitInvoices >= 2 && totalInvoices > 0 && splitInvoices / totalInvoices >= 0.4);
    result.set(clientKey, { totalInvoices, splitInvoices, isConsolidated });
  }
  return result;
}

/**
 * Blocks single-job auto-placement for multi-line invoices belonging to historically
 * consolidated-billing end clients unless every non-zero fee line explicitly belongs
 * to the candidate job.
 */
export function shouldBlockConsolidatedClientAutoMatch_({
  consolidatedInfo,
  invoiceData,
  candidateRow,
  headerMap,
  invoiceMethod = "Whole",
  normalizeTextFn = defaultNormalizeText_,
}) {
  if (String(invoiceMethod || "Whole").trim().toLowerCase() === "lines") {
    return { blocked: false };
  }
  if (!consolidatedInfo?.isConsolidated) {
    return { blocked: false };
  }
  const nonZeroLines = getNonZeroLineItems_(invoiceData?.lineItems);
  if (nonZeroLines.length < 2) {
    return { blocked: false };
  }

  const feeLines = nonZeroLines.filter((li) => !li.isRecharged);
  const linesToCheck = feeLines.length > 0 ? feeLines : nonZeroLines;
  const allMatchCandidate =
    Boolean(candidateRow && headerMap) &&
    linesToCheck.every((li) => lineMatchesJob_(li, candidateRow, headerMap, normalizeTextFn));

  if (allMatchCandidate) {
    return { blocked: false };
  }
  return { blocked: true, reason: "consolidated_client_multi_line" };
}

/**
 * Enforces the per-tenant `autoMatchDrafts` safeguard (`"Yes" | "Exact match only" | "No"`).
 */
export function evaluateDraftMatchPolicy_({
  invoiceData,
  autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
  candidate = null,
}) {
  const statusLower = String(invoiceData?.status || "").trim().toLowerCase();
  const rawUpper = String(invoiceData?.rawStatus || "").trim().toUpperCase();
  const isDraft = statusLower === "draft" || rawUpper === "DRAFT";
  if (!isDraft) return { allowed: true };

  const policy = parseAutoMatchDrafts(autoMatchDrafts, DEFAULT_AUTO_MATCH_DRAFTS);
  if (policy === "Yes") return { allowed: true };
  if (policy === "No") return { allowed: false, reason: "draft_disabled" };

  // "Exact match only"
  if (!candidate) return { allowed: false, reason: "draft_requires_exact_match" };
  if (candidate.matchType !== "Full") {
    return { allowed: false, reason: "draft_requires_exact_match" };
  }
  if (!candidate.isExactClient) {
    return { allowed: false, reason: "draft_requires_exact_match" };
  }
  const diffPence = Math.abs(Number(candidate.amountDiffPence));
  if (!Number.isFinite(diffPence) || diffPence > 500) {
    return { allowed: false, reason: "draft_requires_exact_match" };
  }
  const hasCorroboration = (candidate.jobHintBonus || 0) > 0 || (candidate.slotPriority || 0) >= 2;
  if (!hasCorroboration) {
    return { allowed: false, reason: "draft_requires_exact_match" };
  }
  return { allowed: true };
}

/**
 * Generates a 1-click `split_invoice` recommendation option for Triage when an unmatched
 * `"Whole"`-mode invoice has >= 2 non-zero line items spanning multiple jobs.
 */
export function buildTriageSplitInvoiceRecommendation_({
  invoiceRef,
  invoiceClient = "",
  invoiceAmount = 0,
  sentDate = "",
  daysToPay = 30,
  invoiceStatus = "Sent",
  lineItems = [],
  candidateJobs = [],
  pipelineJobs = [],
  invoiceMethod = "Whole",
  scoreClientMatchFn,
  normalizeTextFn = defaultNormalizeText_,
  learnedBundle = null,
  learnedLineMinTier = "emerging",
}) {
  if (String(invoiceMethod || "Whole").trim().toLowerCase() === "lines") {
    return null;
  }
  const nonZeroLines = getNonZeroLineItems_(lineItems);
  if (nonZeroLines.length < 2) return null;

  const clientJobs = [];
  for (const job of candidateJobs || []) {
    const jobClient = String(job.client || "").trim();
    if (!jobClient) {
      if (isValidProjectCode_(job.projectCode)) clientJobs.push({ ...job, isUmbrellaAliasOnly: false });
      continue;
    }
    const baseMatch = typeof scoreClientMatchFn === "function"
      ? scoreClientMatchFn(invoiceClient, jobClient).score > 0
      : normalizeTextFn(invoiceClient) === normalizeTextFn(jobClient);
    const lc = learnedBundle?.enabled ? evaluateLearnedInvoiceClientMatch(learnedBundle, invoiceClient, jobClient) : null;
    const minOk = lc?.matched && (learnedLineMinTier !== "confirmed" || lc.tier === "confirmed");
    if (baseMatch || Boolean(minOk)) {
      clientJobs.push({ ...job, isUmbrellaAliasOnly: Boolean(!baseMatch && lc?.isUmbrellaCandidate) });
    }
  }

  if (clientJobs.length === 0) return null;

  const fakeHeaderMap = { "Project code": 2, "Job name": 1 };
  const rowForJob = (j) => ["", j.jobName || "", j.projectCode || ""];

  const findPipelineMatch = (line) => {
    const descLower = String(line.description || "").toLowerCase();
    const descNorm = normalizeTextFn(line.description || "");
    const activePipeJobs = (pipelineJobs || []).filter((pj) => {
      const copied = String(pj?.copiedToConfirmed ?? pj?.copiedToConf ?? "").trim().toLowerCase();
      return copied !== "yes" && copied !== "y";
    });
    const isClientCompatible = (pj, hasExactCodeMatch) => {
      if (hasExactCodeMatch) return true;
      const pClient = String(pj?.client || "").trim();
      if (!invoiceClient || !pClient) return true;
      const baseMatch = typeof scoreClientMatchFn === "function"
        ? scoreClientMatchFn(invoiceClient, pClient).score > 0
        : normalizeTextFn(invoiceClient) === normalizeTextFn(pClient);
      const lcP = learnedBundle?.enabled ? evaluateLearnedInvoiceClientMatch(learnedBundle, invoiceClient, pClient) : null;
      return baseMatch || Boolean(lcP?.matched && (learnedLineMinTier !== "confirmed" || lcP.tier === "confirmed"));
    };
    const buildPipeObj = (pj) => ({
      rowNum: pj.rowNum ?? null,
      ...(pj.jobUuid ? { jobUuid: pj.jobUuid } : {}),
      client: pj.client || "",
      jobName: pj.jobName || "",
      projectCode: pj.projectCode || "",
      revenue: pj.revenue || "",
      directCosts: pj.directCosts || "",
      vat: pj.vat || "Yes",
      projectRetainer: pj.projectRetainer || "Project",
      startDate: pj.startDate || "",
      endDate: pj.endDate || "",
    });
    // Pass 1: Project code boundary match
    for (const pj of activePipeJobs) {
      const pCode = String(pj.projectCode || "").trim();
      if (isValidProjectCode_(pCode) && hasBoundaryToken_(descLower, pCode.toLowerCase()) && isClientCompatible(pj, true)) {
        return {
          hint: `Found in pipeline: ${pj.jobName || pCode}`,
          job: buildPipeObj(pj),
        };
      }
    }
    // Pass 2: Job name substring match (client-compatible)
    for (const pj of activePipeJobs) {
      const pNameNorm = normalizeTextFn(pj.jobName || "");
      if (pNameNorm.length >= 4 && descNorm.includes(pNameNorm) && isClientCompatible(pj, false)) {
        return {
          hint: `Found in pipeline: ${pj.jobName}`,
          job: buildPipeObj(pj),
        };
      }
    }
    return { hint: "", job: null };
  };

  const remainingByJobParent = new Map();
  for (const job of clientJobs) {
    remainingByJobParent.set(job.parentRowNum, Number(job.uninvoicedRevenue) || 0);
  }

  const lineAssignments = [];
  const unmatchedLines = [];
  const perLineSuggestions = [];

  for (const line of nonZeroLines) {
    const lineLower = line.description.toLowerCase();
    const lineRow = (job) => rowForJob(job);

    // 1. Exact Project code match
    const codeMatches = clientJobs.filter((job) => {
      const code = String(job.projectCode || "").trim();
      return isValidProjectCode_(code) && hasBoundaryToken_(lineLower, code.toLowerCase());
    });
    let chosenJob = null;
    let matchedBy = "";

    if (codeMatches.length === 1) {
      chosenJob = codeMatches[0];
      matchedBy = "project_code";
    } else if (codeMatches.length > 1) {
      // Pick the one with capacity or closer amount
      chosenJob =
        codeMatches.find((j) => (remainingByJobParent.get(j.parentRowNum) || 0) >= line.amount - 5) ||
        codeMatches[0];
      matchedBy = "project_code";
    }

    // 2. Job name + slot/remaining amount match
    if (!chosenJob) {
      const scored = [];
      for (const job of clientJobs) {
        if (invoiceClient && !String(job.client || "").trim()) continue;
        const hint = computeTieredJobHintBonus_(
          { job: line.description, invoiceNo: "", lineItems: [] },
          lineRow(job),
          fakeHeaderMap,
          { allowLineDescriptions: false, normalizeTextFn }
        );
        const tol = Math.max(5, Math.abs(line.amount) * 0.01);
        const slotAmtMatch = (job.nonRealSlots || []).some(
          (s) => s.amt > 0 && Math.abs(s.amt - line.amount) <= tol
        );
        const rem = remainingByJobParent.get(job.parentRowNum) || 0;
        const remFits = job.revenueNum <= 0 || line.amount <= rem + tol;

        if (hint.bonus >= 15 && remFits) {
          scored.push({ job, score: hint.bonus + (slotAmtMatch ? 20 : 0), matchedBy: slotAmtMatch ? "job_name_and_slot" : "job_name" });
        } else if (hint.bonus >= 10 && slotAmtMatch) {
          scored.push({ job, score: hint.bonus + 20, matchedBy: "job_name_and_slot" });
        } else if (slotAmtMatch && hint.bonus === 0 && !job.isUmbrellaAliasOnly) {
          // Exact slot amount match (within £5) if unique across client's open jobs
          const exactSlotMatch = (job.nonRealSlots || []).some(
            (s) => s.amt > 0 && Math.abs(s.amt - line.amount) <= 5
          );
          if (exactSlotMatch) {
            scored.push({ job, score: 5, matchedBy: "slot_amount" });
          }
        }
      }

      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        const top = scored[0];
        if (top.score >= 15) {
          chosenJob = top.job;
          matchedBy = top.matchedBy;
        } else if (top.score === 5 && scored.filter((s) => s.score === 5).length === 1) {
          chosenJob = top.job;
          matchedBy = top.matchedBy;
        }
      }
    }

    if (!chosenJob && learnedBundle?.enabled) {
      const lHit = evaluateLearnedInvoiceLineTarget(learnedBundle, invoiceClient, line.description, clientJobs, { minTier: /** @type {"emerging" | "high" | "confirmed"} */ (learnedLineMinTier), sentDate, lineAmount: line.amount });
      if (lHit?.matchedJob) {
        chosenJob = lHit.matchedJob;
        matchedBy = "learned_line_mapping";
      }
    }

    if (chosenJob) {
      lineAssignments.push({ line, job: chosenJob, matchedBy });
      const prevRem = remainingByJobParent.get(chosenJob.parentRowNum) || 0;
      remainingByJobParent.set(chosenJob.parentRowNum, prevRem - line.amount);
      perLineSuggestions.push({
        index: line.index,
        lineId: line.lineId || "",
        description: line.description,
        amount: line.amount,
        isRecharged: line.isRecharged,
        accountCode: line.accountCode || "",
        accountName: line.accountName || "",
        matchedJob: {
          jobRow: chosenJob.parentRowNum,
          ...(chosenJob.jobUuid ? { jobUuid: chosenJob.jobUuid } : {}),
          clientName: chosenJob.client || invoiceClient,
          jobName: chosenJob.jobName,
          projectCode: chosenJob.projectCode || "",
          matchedBy,
        },
        pipelineHint: "",
        pipelineJob: null,
      });
    } else {
      const pipeMatch = findPipelineMatch(line);
      unmatchedLines.push({
        index: line.index,
        lineId: line.lineId || "",
        description: line.description,
        amount: line.amount,
        isRecharged: line.isRecharged,
        pipelineHint: pipeMatch.hint,
        ...(pipeMatch.job ? { pipelineJob: pipeMatch.job } : {}),
      });
      perLineSuggestions.push({
        index: line.index,
        lineId: line.lineId || "",
        description: line.description,
        amount: line.amount,
        isRecharged: line.isRecharged,
        accountCode: line.accountCode || "",
        accountName: line.accountName || "",
        matchedJob: null,
        pipelineHint: pipeMatch.hint,
        pipelineJob: pipeMatch.job,
      });
    }
  }

  // Group matched lines by job parentRowNum
  const grouped = new Map();
  for (const { line, job, matchedBy } of lineAssignments) {
    if (!grouped.has(job.parentRowNum)) {
      grouped.set(job.parentRowNum, {
        job,
        amount: 0,
        ofWhichRechgd: 0,
        lineIndices: [],
        lineIds: [],
        lineDescriptions: [],
        matchedBySet: new Set(),
      });
    }
    const g = grouped.get(job.parentRowNum);
    g.amount = round2_(g.amount + line.amount);
    if (line.isRecharged) g.ofWhichRechgd = round2_(g.ofWhichRechgd + line.amount);
    g.lineIndices.push(line.index);
    if (line.lineId && !g.lineIds.includes(line.lineId)) g.lineIds.push(line.lineId);
    if (line.description) g.lineDescriptions.push(line.description);
    g.matchedBySet.add(matchedBy);
  }

  const allocations = [];
  const negativeUnmatched = [];
  for (const g of grouped.values()) {
    if (g.amount < -0.005) {
      // Surface negative/credit line groups explicitly instead of silently omitting them
      negativeUnmatched.push({
        description: g.lineDescriptions.join("; ") || g.job.jobName || "Credit adjustment line",
        amount: g.amount,
        lineIds: g.lineIds,
        reason: "negative_credit_line",
      });
      continue;
    }
    if (g.amount <= 0.005) continue;
    const job = g.job;
    const isFixedRet = Boolean(job.isRetainer && !job.isVariableRetainer);
    const tol = Math.max(5, g.amount * 0.01);
    const matchingSlot =
      (job.nonRealSlots || []).find((s) => s.isManualPlaceholder && Math.abs(s.amt - g.amount) <= tol) ||
      (job.nonRealSlots || []).find((s) => s.amt > 0 && Math.abs(s.amt - g.amount) <= tol) ||
      job.firstAvailSlot ||
      (job.nonRealSlots || [])[0];
    let useOverflowNewRow = false;
    let resolvedTargetRowNum = matchingSlot?.sheetRow || job.parentRowNum;
    let resolvedSlotNum = matchingSlot?.slotNum || 1;
    let resolvedSlotLabel = `Invoice ${resolvedSlotNum}`;
    if (!matchingSlot) {
      if (g.matchedBySet.has("project_code") && !isFixedRet) {
        useOverflowNewRow = true;
        resolvedTargetRowNum = job.parentRowNum;
        resolvedSlotNum = 1;
        resolvedSlotLabel = "New invoice entry";
      } else {
        continue;
      }
    }

    const matchedByPriority = g.matchedBySet.has("project_code")
      ? "project_code"
      : g.matchedBySet.has("learned_line_mapping")
        ? "learned_line_mapping"
        : g.matchedBySet.has("job_name_and_slot")
          ? "job_name_and_slot"
          : g.matchedBySet.has("job_name")
            ? "job_name"
            : "slot_amount";

    allocations.push({
      jobRow: job.parentRowNum,
      ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
      clientName: job.client || invoiceClient,
      jobName: job.jobName,
      projectCode: job.projectCode || "",
      targetRowNum: resolvedTargetRowNum,
      slotNum: resolvedSlotNum,
      slotLabel: resolvedSlotLabel,
      createNewRow: Boolean(useOverflowNewRow),
      amount: g.amount,
      ofWhichRechgd: g.ofWhichRechgd,
      lineIndices: g.lineIndices,
      lineIds: g.lineIds,
      lineDescriptions: g.lineDescriptions,
      matchedBy: matchedByPriority,
      updateClientName: Boolean(
        invoiceClient &&
        String(job.client || "").trim().toLowerCase() !== String(invoiceClient).trim().toLowerCase() &&
        !(learnedBundle?.enabled && evaluateLearnedInvoiceClientMatch(learnedBundle, invoiceClient, job.client).matched)
      ),
      jobRevenue: job.revenueNum || 0,
      uninvoicedRevenue: job.uninvoicedRevenue || 0,
      totalRealInvoiced: Number(job.totalRealInvoiced) || 0,
      jobRechargedExpenses: Number(job.rechargedExpensesNum) || 0,
      isVariableRetainer: Boolean(job.isVariableRetainer),
      isFixedRetainer: isFixedRet,
      expectedSlotFee: round2_(
        Math.max(0, (Number(matchingSlot?.amt ?? matchingSlot?.amount) || Number(job.feeRevenueNum) || Number(job.revenueNum) || 0) - (Number(matchingSlot?.ofWhichRechgd) || 0))
      ),
    });
  }

  const allUnmatchedLines = [...unmatchedLines, ...negativeUnmatched];
  const allocatedTotal = round2_(allocations.reduce((s, a) => s + a.amount, 0));
  const totalInv = round2_(invoiceAmount > 0 ? invoiceAmount : nonZeroLines.reduce((s, l) => s + l.amount, 0));
  const unallocatedTotal = round2_(Math.max(0, totalInv - allocatedTotal));
  const isFullSplit = Math.abs(totalInv - allocatedTotal) <= 0.05 && allUnmatchedLines.length === 0;

  const hasEnoughSignal =
    allocations.length >= 2 ||
    (allocations.length === 1 &&
      allUnmatchedLines.length >= 1 &&
      allocatedTotal < totalInv * 0.85 &&
      allocations[0].matchedBy === "project_code");

  if (!hasEnoughSignal) return null;

  const title = isFullSplit
    ? `Split invoice #${invoiceRef} across ${allocations.length} jobs`
    : `Partial split for invoice #${invoiceRef} (${allocations.length} ${allocations.length === 1 ? "job" : "jobs"} matched)`;

  const summaryNames = allocations.map((a) => `"${a.jobName}" (£${a.amount.toFixed(2)})`).join(", ");
  const explanation = isFullSplit
    ? `Line items on invoice #${invoiceRef} (£${totalInv.toFixed(2)}) match ${allocations.length} confirmed jobs: ${summaryNames}.`
    : `Matched £${allocatedTotal.toFixed(2)} of £${totalInv.toFixed(2)} across ${summaryNames}. £${unallocatedTotal.toFixed(2)} across ${allUnmatchedLines.length} line item${allUnmatchedLines.length === 1 ? "" : "s"} remains unallocated.`;

  return {
    optionId: 1,
    title,
    actionButtonText: isFullSplit
      ? `Place split invoice (${allocations.length} jobs)`
      : `Place matched lines (${allocations.length} ${allocations.length === 1 ? "job" : "jobs"})`,
    matchType: "split_invoice",
    jobRow: allocations[0].jobRow,
    ...(allocations[0].jobUuid ? { jobUuid: allocations[0].jobUuid } : {}),
    jobName: allocations.map((a) => a.jobName).join(" + "),
    explanation,
    splitAllocations: allocations,
    unmatchedLines,
    perLineSuggestions,
    allocatedTotal,
    unallocatedTotal,
    invoiceTotal: totalInv,
    isFullSplit,
    sentDate,
    daysToPay,
    invoiceStatus,
    matchAnalysis: {
      matchConfidence: isFullSplit ? "High" : "Medium",
      reasonForChoice: explanation,
      discrepancies: isFullSplit
        ? "None"
        : `£${unallocatedTotal.toFixed(2)} across ${unmatchedLines.length} line(s) unmatched`,
    },
    recommendedActions: allocations.map(
      (a) => `Place £${a.amount.toFixed(2)} of invoice #${invoiceRef} on "${a.jobName}"`
    ),
  };
}

/**
 * Checks whether a candidate job is currently open and inside the invoice date window
 * so candidate-level multi-job / consolidated-client guard blocks hold the invoice in
 * Triage rather than falling through to `"Look then create"`, while closed/out-of-window
 * historical jobs do not suppress new job creation.
 */
export function isOpenActiveCandidateForGuard_({
  ctx,
  parentRow,
  rowIdx,
  confirmedData,
  headerMap,
  confirmedTab,
  sourceDate,
  toleranceMonths,
  isCellEmptyFn,
  isPlaceholderInvoiceFn,
  checkJobDateWindowFn,
  checkDateWindowFn,
  checkStaleNoteDateGraceFn,
  calculateUsedAmountFn,
}) {
  const hasValidDates =
    !Number.isNaN(ctx.effectiveJobStart.getTime()) && !Number.isNaN(ctx.effectiveJobEnd.getTime());
  if (ctx.isRetainer) {
    if (ctx.firstUninvoicedChildIdx === -1) return false;
    if (hasValidDates && !checkJobDateWindowFn(sourceDate, ctx.effectiveJobStart, ctx.effectiveJobEnd, toleranceMonths)) {
      return false;
    }
    const slot1DateIdx = headerMap["Inv 1 SEND date"];
    const slot1RefIdx = headerMap["Inv 1 ref"];
    const childRowDateNear_ = (cRowIdx) => {
      if (slot1DateIdx === undefined) return true;
      const cDateRaw = confirmedData[cRowIdx]?.[slot1DateIdx];
      if (isCellEmptyFn(cDateRaw)) return true;
      const d = new Date(cDateRaw);
      if (Number.isNaN(d.getTime())) return true;
      const note = confirmedTab ? confirmedTab.getNote(cRowIdx + 1, slot1DateIdx + 1) || "" : "";
      const origDate =
        confirmedTab && typeof confirmedTab.getOriginalSendDate === "function"
          ? confirmedTab.getOriginalSendDate(cRowIdx + 1, slot1DateIdx + 1) || ""
          : "";
      const tol = Math.max(1, toleranceMonths);
      return (
        checkDateWindowFn(sourceDate, d, tol) ||
        checkStaleNoteDateGraceFn(sourceDate, d, note, tol, origDate)
      );
    };
    if (rowIdx > ctx.parentIdx && slot1RefIdx !== undefined) {
      const rRef = confirmedData[rowIdx]?.[slot1RefIdx];
      const rUnoccupied = isCellEmptyFn(rRef) || rRef === 0 || isPlaceholderInvoiceFn(rRef);
      if (rUnoccupied && childRowDateNear_(rowIdx)) return true;
    }
    return childRowDateNear_(ctx.firstUninvoicedChildIdx);
  }
  if (ctx.isVariableRetainer) {
    if (!hasValidDates || !checkJobDateWindowFn(sourceDate, ctx.effectiveJobStart, ctx.effectiveJobEnd, toleranceMonths)) {
      return false;
    }
    const s1RefIdx = headerMap["Inv 1 ref"];
    const s1Ref = s1RefIdx !== undefined ? parentRow?.[s1RefIdx] : null;
    return isCellEmptyFn(s1Ref) || s1Ref === 0 || isPlaceholderInvoiceFn(s1Ref);
  }
  if (!hasValidDates || !checkJobDateWindowFn(sourceDate, ctx.effectiveJobStart, ctx.effectiveJobEnd, toleranceMonths)) {
    return false;
  }
  const usedAmt = Math.round(calculateUsedAmountFn(parentRow, headerMap, ctx.groupRows) * 100);
  const remaining = ctx.effectiveJobRev - usedAmt;
  let hasOpenPlaceholderSlot = false;
  for (const gr of ctx.groupRows || []) {
    const gRow = gr.row;
    for (let j = 1; j <= 3; j++) {
      const amtH = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refH = `Inv ${j} ref`;
      const gAmt = parseFloat(String(gRow?.[headerMap[amtH]] || "").replace(/,/g, "")) || 0;
      const gRef = gRow?.[headerMap[refH]];
      const gUnoccupied = isCellEmptyFn(gRef) || gRef === 0 || isPlaceholderInvoiceFn(gRef);
      if (gUnoccupied && gAmt > 0) {
        hasOpenPlaceholderSlot = true;
        break;
      }
    }
    if (hasOpenPlaceholderSlot) break;
  }
  return (ctx.effectiveJobRev > 0 && remaining > 500) || hasOpenPlaceholderSlot;
}

/**
 * Evaluates both candidate-level Guard 1C and consolidated-client auto-match guard,
 * recording active-candidate block reasons onto `diagnostics` when provided.
 */
export function isCandidateBlockedByGuards_({
  invoiceData,
  confirmedData,
  headerMap,
  knownCodesMap,
  consolidatedInfo,
  invoiceMethod,
  candidateRow,
  ctx,
  rowIdx,
  sourceAmountPence,
  scoreClientMatchFn,
  normalizeTextFn,
  diagnostics,
  guardContext,
}) {
  const multiGuard = evaluateMultiJobLineGuard_({
    invoiceData,
    confirmedData,
    headerMap,
    knownCodesMap,
    invoiceMethod,
    candidateRow,
    candidateParentIdx: ctx.parentIdx,
    sourceAmountPence,
    scoreClientMatchFn,
    normalizeTextFn,
  });
  const consGuard = multiGuard.blocked
    ? { blocked: false }
    : shouldBlockConsolidatedClientAutoMatch_({
        consolidatedInfo,
        invoiceData,
        candidateRow,
        headerMap,
        invoiceMethod,
        normalizeTextFn,
      });
  const blockedGuard = multiGuard.blocked ? multiGuard : consGuard.blocked ? consGuard : null;
  if (!blockedGuard) return false;
  if (
    diagnostics &&
    typeof diagnostics === "object" &&
    isOpenActiveCandidateForGuard_({ ...guardContext, ctx, parentRow: candidateRow, rowIdx, confirmedData, headerMap })
  ) {
    diagnostics.candidateGuardBlocked = true;
    if (!Array.isArray(diagnostics.candidateGuardReasons)) diagnostics.candidateGuardReasons = [];
    if (blockedGuard.reason && !diagnostics.candidateGuardReasons.includes(blockedGuard.reason)) {
      diagnostics.candidateGuardReasons.push(blockedGuard.reason);
    }
  }
  return true;
}
