/**
 * ============================================================================
 * SHARED BROWSER-SAFE JOB MATCH SCORING HELPERS
 * ============================================================================
 * Pure-JS multi-signal matching helpers shared across browser assignment modals
 * (`OptionAJobAssignModal`, `UnassignedItemsModal`, `UnassignedInboxTray`,
 * `PortalInvoiceDetailModal`) and Node reliability tests.
 *
 * Strictly browser-safe: must NEVER import server-only modules such as
 * `services/invoiceMatchingHelpers.js` or `services/native*`.
 * ============================================================================
 */

import { parseMoney } from "../services/deepDiveHelper.js";
import { isPlaceholderInvoice, isPlaceholderExpense } from "./helpers.js";
import { isNoClientNamePlaceholder } from "./noClientNameHelpers.js";
import { toAssignmentMonthKey } from "./jobItemsHelpers.js";
import { parseInvoiceDateToYmd, diffDaysBetweenYmd } from "./portalInvoicesHelpers.js";
import {
  hydrateLearnedMatchingBundle,
  evaluateLearnedInvoiceClientMatch,
  evaluateLearnedExpenseJobMatch,
  evaluateLearnedSupplierContractorMatch,
} from "./matchingLearningEngine.js";

const CLIENT_LEGAL_SUFFIX_RE_ =
  /\b(ltd|limited|inc|incorporated|llp|llc|plc|gmbh|sarl|sas|bv|nv|ab|ag|pty|corp|corporation|company|holdings|holding|group|uk|usa|intl|international)\b/g;

const CLIENT_FUZZY_NOISE_ = new Set([
  "ltd", "limited", "plc", "inc", "llc", "llp", "the", "and", "&", "group", "co", "corp", "corporation",
]);

const JOB_HINT_STOP_WORDS_ = new Set([
  "the", "a", "an", "and", "of", "for", "with", "at", "by", "in", "on", "to",
  "instalment", "installment", "part", "fees", "fee", "pr", "services", "service",
  "monthly", "invoice", "payment", "upfront", "completion", "balance", "po",
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september",
  "october", "november", "december",
  "2024", "2025", "2026", "2027", "2028", "2029", "2030",
]);

const PLACEHOLDER_PROJECT_CODES_ = new Set(["-", "n/a", "na", "none", "—", "–"]);

const EXP_NOISE_WORDS_ = new Set([
  "ltd", "limited", "plc", "inc", "llc", "llp", "the", "and", "&",
  "group", "co", "corp", "corporation", "holdings", "international", "uk", "us",
  "solutions", "services", "consulting", "consultancy",
]);

function tokenizeExpWords_(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/['’"\-.,()/#]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 1 && !EXP_NOISE_WORDS_.has(w));
}

function normalizeContractorName_(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !EXP_NOISE_WORDS_.has(w))
    .join(" ")
    .trim();
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isBoundaryChar_(ch) {
  return !ch || !/[A-Za-z0-9]/.test(ch);
}

export function normalizeClientMatchText(raw) {
  if (isNoClientNamePlaceholder(raw)) return "";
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

export function normalizeHintText(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isValidProjectCode(codeRaw) {
  const s = String(codeRaw ?? "").trim();
  if (s.length < 3) return false;
  return !PLACEHOLDER_PROJECT_CODES_.has(s.toLowerCase());
}

export function hasBoundaryToken(haystackLower, needleLower) {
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

export function tokenizeMeaningfulJobWords(normText) {
  if (!normText) return [];
  return String(normText)
    .split(" ")
    .filter((w) => w.length >= 3 && !JOB_HINT_STOP_WORDS_.has(w));
}

export function computeJobHintScore(invRaw, jobName, jobCode) {
  const raw = String(invRaw || "").trim();
  if (!raw) return { pts: 0, tier: "none" };
  const invLower = raw.toLowerCase();

  const codeRaw = String(jobCode ?? "").trim();
  if (isValidProjectCode(codeRaw) && hasBoundaryToken(invLower, codeRaw.toLowerCase())) {
    return { pts: 22, tier: "project_code" };
  }

  const jobNameRaw = String(jobName ?? "").trim();
  if (jobNameRaw) {
    const jobNorm = normalizeHintText(jobNameRaw);
    const invNorm = normalizeHintText(raw);
    if (jobNorm.length >= 4 && invNorm.includes(jobNorm)) {
      return { pts: 18, tier: "job_name_exact" };
    }

    const jobTokens = tokenizeMeaningfulJobWords(jobNorm);
    const invTokens = new Set(tokenizeMeaningfulJobWords(invNorm));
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
          return { pts: 14, tier: "job_tokens" };
        }
      }
    }
  }

  return { pts: 0, tier: "none" };
}

export function scoreClientNameMatch(invClientRaw, jobClientRaw) {
  const rawA = String(invClientRaw || "").trim().toLowerCase();
  const rawB = String(jobClientRaw || "").trim().toLowerCase();
  if (!rawA || !rawB) return { pts: 0, isExact: false, matched: false };

  if (rawA === rawB) return { pts: 50, isExact: true, matched: true };

  const normA = normalizeClientMatchText(rawA);
  const normB = normalizeClientMatchText(rawB);
  if (normA.length >= 2 && normA === normB) {
    return { pts: 50, isExact: true, matched: true };
  }

  if (rawA.length > 3 && rawB.length > 3 && (rawA.includes(rawB) || rawB.includes(rawA))) {
    return { pts: 35, isExact: false, matched: true };
  }
  if (normA.length > 3 && normB.length > 3 && (normA.includes(normB) || normB.includes(normA))) {
    return { pts: 35, isExact: false, matched: true };
  }

  const clean = (s) => String(s).toLowerCase().replace(/['"\-.,()/#]/g, " ").replace(/\s+/g, " ").trim();
  const wordsA = clean(invClientRaw).split(" ").filter((w) => w.length > 1 && !CLIENT_FUZZY_NOISE_.has(w));
  const wordsB = clean(jobClientRaw).split(" ").filter((w) => w.length > 1 && !CLIENT_FUZZY_NOISE_.has(w));
  if (wordsA.length > 0 && wordsB.length > 0 && (wordsA.some((w) => wordsB.includes(w)) || wordsB.some((w) => wordsA.includes(w)))) {
    return { pts: 35, isExact: false, matched: true };
  }

  return { pts: 0, isExact: false, matched: false };
}

export function isAmountWithinTolerance(slotAmt, targetAmt, isForeignCurrency = false) {
  const sAmt = Number(slotAmt) || 0;
  const tAmt = Number(targetAmt) || 0;
  if (isForeignCurrency) {
    return Math.abs(sAmt - tAmt) <= Math.abs(tAmt) * 0.10;
  }
  const limitPence = Math.max(500, Math.round(Math.abs(tAmt) * 100 * 0.01));
  return Math.abs(Math.round(sAmt * 100) - Math.round(tAmt * 100)) <= limitPence;
}

export function isJobFixedRetainer(job) {
  return Boolean(
    (job?.isRetainer ||
      job?.isFixedRetainer ||
      String(job?.projectRetainer || "").toLowerCase().includes("retainer")) &&
      !job?.isVariableRetainer &&
      !job?.isVariableRetainerSeries
  );
}

function isAutoPlaceholderRef_(ref) {
  const r = String(ref || "").trim().toUpperCase();
  return r.startsWith("PLACE-INV-") || r.startsWith("PLACE-EXP-");
}

function normalizeInvoiceSlot_(inv, thousandsSeparator) {
  const ref = String(inv?.ref || "").trim();
  const status = String(inv?.status || "").trim();
  const statusLower = status.toLowerCase();
  const amt = parseMoney(inv?.amount, thousandsSeparator) || 0;
  const dateYmd = parseInvoiceDateToYmd(inv?.sendDate || inv?.sentDate || "");
  const isPh = isPlaceholderInvoice(ref, status);
  const isAuto = isAutoPlaceholderRef_(ref);
  const isReal = Boolean(ref && !isPh && !isAuto);
  const isManualPlaceholder = Boolean(!isReal && !isAuto && (isPh || ref.toUpperCase().startsWith("MANUAL") || Math.abs(amt) > 0.005));
  return {
    ref,
    status,
    statusLower,
    amt,
    dateYmd,
    isReal,
    isAuto,
    isManualPlaceholder,
    isDraft: statusLower === "draft",
  };
}

export function collectJobInvoiceSlots(job, thousandsSeparator = ",") {
  if (!job || typeof job !== "object") return [];
  const rawList = [];
  if (Array.isArray(job.invoices) && job.invoices.length > 0) {
    for (const inv of job.invoices) {
      if (inv) rawList.push(inv);
    }
  } else if (Array.isArray(job.rows) && job.rows.length > 0) {
    for (const row of job.rows) {
      for (const inv of row?.invoiceSlots || []) {
        if (inv) rawList.push(inv);
      }
    }
  }
  return rawList.map((inv) => normalizeInvoiceSlot_(inv, thousandsSeparator));
}

function collectJobExpenseSlots_(job, thousandsSeparator = ",") {
  if (!job || typeof job !== "object") return [];
  const rawList = [];
  if (Array.isArray(job.directExpenses) && job.directExpenses.length > 0) {
    for (const exp of job.directExpenses) {
      if (exp) rawList.push(exp);
    }
  } else if (Array.isArray(job.rows) && job.rows.length > 0) {
    for (const row of job.rows) {
      for (const exp of row?.expenseSlots || []) {
        if (exp) rawList.push(exp);
      }
    }
  }
  return rawList.map((exp) => {
    const appId = String(exp?.appId || exp?.transactionId || "").trim();
    const desc = String(exp?.desc ?? exp?.description ?? "").trim();
    const status = String(exp?.status || "").trim();
    const amt = parseMoney(exp?.amount, thousandsSeparator) || 0;
    const dateYmd = parseInvoiceDateToYmd(exp?.recDate || exp?.date || "");
    const isPh = isPlaceholderExpense(appId, desc, status);
    const isAuto = isAutoPlaceholderRef_(appId) || (!appId && /^placeholder/i.test(desc));
    const isReal = Boolean((appId || desc) && !isPh && !isAuto);
    return {
      appId,
      desc,
      status,
      amt,
      dateYmd,
      isReal,
      isAuto,
      isDraft: status.toLowerCase() === "draft",
      isManualPlaceholder: Boolean(!isReal && !isAuto && Math.abs(amt) > 0.005),
    };
  });
}

export function computeJobDirectCostRemainingInfo(job, thousandsSeparator = ",") {
  const expSlots = collectJobExpenseSlots_(job, thousandsSeparator);
  let totalCommitted = 0;
  for (const s of expSlots) {
    if (s.isReal && !s.isDraft) {
      totalCommitted += s.amt;
    }
  }
  totalCommitted = round2_(totalCommitted);

  const rawBudget = round2_(
    Number.isFinite(Number(job?.dcNum))
      ? Number(job.dcNum)
      : (parseMoney(job?.directCosts, thousandsSeparator) || 0)
  );

  if (isJobFixedRetainer(job)) {
    const hasNonRealSlot = expSlots.some((s) => !s.isReal && s.amt > 0.005);
    return {
      isFixedRetainer: true,
      budget: rawBudget,
      remaining: rawBudget,
      hasRemaining: Boolean(hasNonRealSlot || rawBudget > 0.005),
      totalCommitted,
    };
  }

  const remaining = round2_(rawBudget - totalCommitted);
  return {
    isFixedRetainer: false,
    budget: rawBudget,
    remaining,
    hasRemaining: remaining > 0.005,
    totalCommitted,
  };
}

export function computeJobInvoiceRemainingInfo(job, thousandsSeparator = ",") {
  const slots = collectJobInvoiceSlots(job, thousandsSeparator);
  let totalRealInvoiced = 0;
  for (const s of slots) {
    if (s.isReal && !s.isDraft) {
      totalRealInvoiced += s.amt;
    }
  }
  totalRealInvoiced = round2_(totalRealInvoiced);

  if (isJobFixedRetainer(job)) {
    const monthlyRev = round2_(parseMoney(job.revenue ?? job.revNum, thousandsSeparator) || 0);
    const hasNonRealSlot = slots.some((s) => !s.isReal && s.amt > 0.005);
    return {
      isFixedRetainer: true,
      remaining: monthlyRev,
      hasRemaining: Boolean(hasNonRealSlot || monthlyRev > 0.005),
      totalRealInvoiced,
    };
  }

  const billable = round2_(
    (parseMoney(job.revenue ?? job.revNum, thousandsSeparator) || 0) +
      (parseMoney(job.rechargedExpenses, thousandsSeparator) || 0)
  );
  const remaining = round2_(billable - totalRealInvoiced);
  return {
    isFixedRetainer: false,
    remaining,
    hasRemaining: remaining > 0.005,
    totalRealInvoiced,
  };
}

function buildInvoiceHintText_(item) {
  const parts = [
    item.accountingJobHint || "",
    item.reference || "",
    item.displayDescription || "",
    item.secondaryDescription || "",
    item.lineSummary || "",
    item.invoiceNo || "",
  ];
  if (Array.isArray(item.lineItems)) {
    for (const li of item.lineItems) {
      const desc = String(li?.description ?? li?.d ?? "").trim();
      if (desc) parts.push(desc);
    }
  }
  return parts.filter(Boolean).join(" ");
}

function pickBestMatchingSlot_(candidates, invSendYmd) {
  if (!candidates.length) return null;
  let best = candidates[0];
  let bestDiff = invSendYmd && best.dateYmd ? Math.abs(diffDaysBetweenYmd(invSendYmd, best.dateYmd) ?? Infinity) : Infinity;

  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    if (cur.isManualPlaceholder !== best.isManualPlaceholder) {
      if (cur.isManualPlaceholder) {
        best = cur;
        bestDiff = invSendYmd && cur.dateYmd ? Math.abs(diffDaysBetweenYmd(invSendYmd, cur.dateYmd) ?? Infinity) : Infinity;
      }
      continue;
    }
    const curDiff = invSendYmd && cur.dateYmd ? Math.abs(diffDaysBetweenYmd(invSendYmd, cur.dateYmd) ?? Infinity) : Infinity;
    if (curDiff < bestDiff) {
      best = cur;
      bestDiff = curDiff;
    }
  }
  return best;
}

export function scoreOptionAJobCandidate(itemType, item, job, { thousandsSeparator = ",", learnedBundle = null } = {}) {
  if (!item || !job) return 0;
  const activeBundle = learnedBundle ? hydrateLearnedMatchingBundle(learnedBundle) : null;

  if (itemType === "invoice") {
    const slots = collectJobInvoiceSlots(job, thousandsSeparator);

    // Step A: Credit note allocated invoice reference match
    const allocs = Array.isArray(item.allocatedInvoiceNumbers) ? item.allocatedInvoiceNumbers : [];
    if (allocs.length > 0 && slots.length > 0) {
      const allocLower = new Set(
        allocs.map((x) => String(x || "").replace(/^#/, "").trim().toLowerCase()).filter(Boolean)
      );
      const matched = slots.some((s) => {
        const rf = String(s.ref || "").replace(/^#/, "").trim().toLowerCase();
        return rf && allocLower.has(rf);
      });
      if (matched) return 100;
    }

    // Step B: Combined hint text including line items
    const invRaw = buildInvoiceHintText_(item);

    // Step C: Client name match (50 / 35 / 0) + learned contact→client alias boost
    let clientMatch = scoreClientNameMatch(item.client, job.client);
    if (!clientMatch.matched && activeBundle?.enabled) {
      const learnedClient = evaluateLearnedInvoiceClientMatch(activeBundle, item.client, job.client);
      if (learnedClient.matched) {
        const boost =
          learnedClient.modalPts || (learnedClient.tier === "confirmed" ? 50 : learnedClient.tier === "high" ? 45 : 40);
        clientMatch = { pts: boost, isExact: false, matched: true };
      }
    }

    // Step D: Job hint match (22 / 18 / 14 / 0)
    const hintMatch = computeJobHintScore(invRaw, job.jobName || job.displayJobName, job.projectCode);

    // Step E: Amount & date proximity
    const invAmt = Number(item.netAmount ?? item.amount) || 0;
    const invRecharged = Number(item.rechargedAmount ?? item.detectedRechargedAmount) || 0;
    const feeOnlyAmt =
      invRecharged > 0.005 && invAmt > invRecharged + 0.01 ? round2_(invAmt - invRecharged) : null;
    const isForeign = Boolean(item.isForeignCurrency);
    const invSendYmd = parseInvoiceDateToYmd(item.sendDate || item.sentDate || "");
    const remInfo = computeJobInvoiceRemainingInfo(job, thousandsSeparator);

    let amountPts = 0;
    let datePts = 0;

    if (invAmt > 0.005) {
      const nonRealPosSlots = slots.filter((s) => !s.isReal && s.amt > 0.005);
      const directSlotMatches = nonRealPosSlots.filter((s) => isAmountWithinTolerance(s.amt, invAmt, isForeign));
      const feeSlotMatches =
        directSlotMatches.length === 0 && feeOnlyAmt !== null && clientMatch.matched
          ? nonRealPosSlots.filter((s) => isAmountWithinTolerance(s.amt, feeOnlyAmt, isForeign))
          : [];
      const matchedSlot = pickBestMatchingSlot_(
        directSlotMatches.length > 0 ? directSlotMatches : feeSlotMatches,
        invSendYmd
      );

      if (matchedSlot) {
        amountPts = 18;
        if (invSendYmd && matchedSlot.dateYmd) {
          const rawDiff = diffDaysBetweenYmd(invSendYmd, matchedSlot.dateYmd);
          if (rawDiff !== null) {
            const absDiff = Math.abs(rawDiff);
            if (absDiff <= 45) datePts = 10;
            else if (absDiff <= 95) datePts = 6;
          }
        }
      } else {
        const manualPosSlots = nonRealPosSlots.filter((s) => s.isManualPlaceholder);
        const manualSum = round2_(manualPosSlots.reduce((sum, s) => sum + s.amt, 0));
        const multiManualMatch =
          manualPosSlots.length > 1 && isAmountWithinTolerance(manualSum, invAmt, isForeign);
        const remainingMatch =
          remInfo.remaining > 0.005 &&
          (isAmountWithinTolerance(remInfo.remaining, invAmt, isForeign) ||
            (feeOnlyAmt !== null &&
              clientMatch.matched &&
              isAmountWithinTolerance(remInfo.remaining, feeOnlyAmt, isForeign)));

        if (multiManualMatch || remainingMatch) {
          amountPts = 14;
        } else if (clientMatch.matched && remInfo.hasRemaining) {
          amountPts = remInfo.isFixedRetainer || invAmt <= remInfo.remaining + 0.01 ? 10 : 5;
        }
      }
    } else if (invAmt < -0.005) {
      const absAmt = Math.abs(invAmt);
      const realMatches = slots.filter((s) => s.isReal && s.amt > 0.005 && isAmountWithinTolerance(s.amt, absAmt, isForeign));
      if (realMatches.length > 0) {
        amountPts = 18;
        if (invSendYmd) {
          const matchedDate = realMatches.find((s) => {
            if (!s.dateYmd) return false;
            const d = diffDaysBetweenYmd(invSendYmd, s.dateYmd);
            return d !== null && Math.abs(d) <= 95;
          });
          if (matchedDate) datePts = 6;
        }
      } else if (clientMatch.matched && remInfo.totalRealInvoiced >= absAmt - 0.01) {
        amountPts = 10;
      } else if (clientMatch.matched && remInfo.totalRealInvoiced > 0.005) {
        amountPts = 5;
      }
    }

    // Variable retainer month bonus
    const itemYm = toAssignmentMonthKey(item.sendDate || item.sentDate);
    const jobYm = toAssignmentMonthKey(job.startDate);
    if (job.isVariableRetainer && itemYm && jobYm && itemYm === jobYm) {
      datePts = Math.max(datePts, 12);
    }

    // Fallback job date-range overlap
    if (datePts === 0 && clientMatch.matched && invSendYmd) {
      const startYmd = parseInvoiceDateToYmd(job.startDate || "");
      const rawEnd = String(job.endDate || "").trim();
      const isNoEnd = Boolean(
        job.noEndDate || /^no\s+end\s+date$/i.test(rawEnd) || /^ongoing$/i.test(rawEnd)
      );
      const endYmd = isNoEnd ? "" : parseInvoiceDateToYmd(rawEnd);
      if (startYmd) {
        const afterStart = diffDaysBetweenYmd(startYmd, invSendYmd);
        const beforeEnd = endYmd ? diffDaysBetweenYmd(invSendYmd, endYmd) : 0;
        if (afterStart !== null && afterStart >= -14 && (beforeEnd === null || beforeEnd >= -45)) {
          datePts = 3;
        }
      }
    }

    return Math.min(100, clientMatch.pts + hintMatch.pts + amountPts + datePts);
  }

  // Direct costs scoring (aligned with expense alert card matching in triageAnalyzerExpenseAndCrmService)
  const supplierText = String(item.supplier || item.supplierName || item.contactName || "").trim();
  const descParts = [
    item.displayDescription || "",
    item.secondaryDescription || "",
    item.lineSummary || "",
    item.reference || "",
  ];
  if (Array.isArray(item.lineItems)) {
    for (const li of item.lineItems) {
      const desc = String(li?.description ?? li?.d ?? "").trim();
      if (desc) descParts.push(desc);
    }
  }
  const descText = descParts.filter(Boolean).join(" ");
  const hayRaw = [supplierText, descText].filter(Boolean).join(" ");
  const hayLower = hayRaw.toLowerCase();
  const hayExpWords = new Set(tokenizeExpWords_(hayRaw));
  const normHayForClient = normalizeClientMatchText(hayRaw);

  const bracketTexts = [];
  const bracketRe = /\(([^)]{2,80})\)/g;
  let bm;
  while ((bm = bracketRe.exec(hayRaw)) !== null) {
    const bt = String(bm[1] || "").trim();
    if (bt) bracketTexts.push(bt);
  }

  const dcSignedAmt = Number(item.netAmount ?? item.amount) || 0;
  const dcAbsAmt = Math.abs(dcSignedAmt);
  const isForeign = Boolean(item.isForeignCurrency);
  const billDateYmd = parseInvoiceDateToYmd(item.recDate || item.txnDate || "");
  const expSlots = collectJobExpenseSlots_(job, thousandsSeparator);
  const remInfo = computeJobDirectCostRemainingInfo(job, thousandsSeparator);

  let placeholderPts = 0;
  let codePts = 0;
  let jobNamePts = 0;
  let clientPts = 0;
  let amountPts = 0;
  let datePts = 0;
  let hasIdentityMatch = false;
  let matchedSlot = null;

  // Signal 1: Manual placeholder supplier/description match (Tier 1 parity)
  const manualTextSlots = [];
  for (const s of expSlots) {
    if (!s.isManualPlaceholder || !s.desc || /^placeholder/i.test(s.desc)) continue;
    const sDescLower = s.desc.toLowerCase();
    const normPh = normalizeContractorName_(s.desc);
    const normSup = normalizeContractorName_(supplierText);
    const normHay = normalizeContractorName_(hayRaw);
    const subHit =
      (sDescLower.length >= 3 && hayLower.includes(sDescLower)) ||
      (normPh.length >= 3 && (normHay.includes(normPh) || (normSup.length >= 3 && (normSup.includes(normPh) || normPh.includes(normSup)))));
    let tokenHit = false;
    if (!subHit) {
      const phWords = Array.from(new Set(tokenizeExpWords_(s.desc)));
      let hits = 0;
      let hasLong = false;
      for (const w of phWords) {
        if (hayExpWords.has(w)) {
          hits++;
          if (w.length >= 4) hasLong = true;
        }
      }
      tokenHit = hits >= 2 || (hits >= 1 && hasLong);
    }
    if (subHit || tokenHit) {
      manualTextSlots.push(s);
    }
  }
  if (manualTextSlots.length > 0) {
    const textAndAmtSlots =
      dcAbsAmt > 0.005
        ? manualTextSlots.filter((s) => s.amt > 0.005 && isAmountWithinTolerance(s.amt, dcAbsAmt, isForeign))
        : [];
    if (textAndAmtSlots.length > 0) {
      placeholderPts = 65;
      matchedSlot = pickBestMatchingSlot_(textAndAmtSlots, billDateYmd);
    } else {
      placeholderPts = 35;
      matchedSlot = pickBestMatchingSlot_(manualTextSlots, billDateYmd);
    }
    hasIdentityMatch = true;
  }

  // Signal 2: Project code match
  const jobCodeRaw = String(job.projectCode || "").trim();
  const jobCodeLower = jobCodeRaw.toLowerCase();
  if (isValidProjectCode(jobCodeRaw) && hasBoundaryToken(hayLower, jobCodeLower)) {
    codePts = 60;
    hasIdentityMatch = true;
  } else if (jobCodeLower && jobCodeLower !== "-" && hayLower.includes(jobCodeLower)) {
    codePts = 60;
    hasIdentityMatch = true;
  }

  // Signal 3: Job name match (exact substring or meaningful token overlap)
  const jobNameRaw = String(job.jobName || job.displayJobName || "").trim();
  if (jobNameRaw) {
    const nameHint = computeJobHintScore(hayRaw, jobNameRaw, "");
    if (nameHint.tier === "job_name_exact") {
      jobNamePts = 35;
      hasIdentityMatch = true;
    } else if (nameHint.tier === "job_tokens") {
      jobNamePts = 25;
      hasIdentityMatch = true;
    }
  }

  // Signal 4: Normalised / bracketed client name overlap
  const rawClient = String(job.client || "").trim().toLowerCase();
  const normClient = normalizeClientMatchText(job.client);
  const exactBracketClient =
    (rawClient && bracketTexts.some((bt) => bt.toLowerCase() === rawClient)) ||
    (normClient.length >= 2 && bracketTexts.some((bt) => normalizeClientMatchText(bt) === normClient));
  if (exactBracketClient) {
    clientPts = 30;
    hasIdentityMatch = true;
  } else {
    const rawSubHit =
      rawClient.length >= 3 &&
      (rawClient.length <= 4 ? hasBoundaryToken(hayLower, rawClient) : hayLower.includes(rawClient));
    const normSubHit =
      normClient.length >= 3 &&
      (normClient.length <= 4 ? hasBoundaryToken(normHayForClient, normClient) : normHayForClient.includes(normClient));
    if (rawSubHit || normSubHit) {
      clientPts = 25;
      hasIdentityMatch = true;
    } else {
      const clientWords = Array.from(new Set(tokenizeExpWords_(job.client).filter((w) => w.length >= 3)));
      if (clientWords.length > 0 && clientWords.every((w) => hayExpWords.has(w))) {
        clientPts = 20;
        hasIdentityMatch = true;
      }
    }
  }

  // Signal 5: Amount match & budget fit
  if (placeholderPts === 65) {
    if (dcSignedAmt > 0.005 && remInfo.hasRemaining && (remInfo.isFixedRetainer || dcAbsAmt <= remInfo.remaining + 0.01)) {
      amountPts = 10;
    }
  } else if (dcSignedAmt > 0.005) {
    const nonRealPosExp = expSlots.filter((s) => !s.isReal && s.amt > 0.005);
    const amtMatchedExp = nonRealPosExp.filter((s) => isAmountWithinTolerance(s.amt, dcAbsAmt, isForeign));
    if (amtMatchedExp.length > 0) {
      const bestAmtSlot = pickBestMatchingSlot_(amtMatchedExp, billDateYmd);
      amountPts = 20;
      if (!matchedSlot) matchedSlot = bestAmtSlot;
      if (remInfo.hasRemaining && (remInfo.isFixedRetainer || dcAbsAmt <= remInfo.remaining + 0.01)) {
        amountPts += 5;
      }
    } else if (remInfo.hasRemaining) {
      if (isAmountWithinTolerance(remInfo.remaining, dcAbsAmt, isForeign)) {
        amountPts = 12;
      } else if (remInfo.isFixedRetainer || dcAbsAmt <= remInfo.remaining + 0.01) {
        amountPts = 10;
      } else {
        amountPts = 4;
      }
    }
  } else if (dcSignedAmt < -0.005) {
    const realMatchedExp = expSlots.filter(
      (s) => s.isReal && s.amt > 0.005 && isAmountWithinTolerance(s.amt, dcAbsAmt, isForeign)
    );
    if (realMatchedExp.length > 0) {
      const realTextAndAmt = realMatchedExp.filter((s) => {
        if (!s.desc) return false;
        const normSlot = normalizeContractorName_(s.desc);
        const normSup = normalizeContractorName_(supplierText);
        if (normSlot.length >= 3 && normSup.length >= 3 && (normSup.includes(normSlot) || normSlot.includes(normSup))) {
          return true;
        }
        const sWords = Array.from(new Set(tokenizeExpWords_(s.desc)));
        return sWords.some((w) => w.length >= 4 && hayExpWords.has(w));
      });
      if (realTextAndAmt.length > 0) {
        amountPts = 35;
        if (!matchedSlot) matchedSlot = pickBestMatchingSlot_(realTextAndAmt, billDateYmd);
      } else {
        amountPts = 20;
        if (!matchedSlot) matchedSlot = pickBestMatchingSlot_(realMatchedExp, billDateYmd);
      }
    } else if (remInfo.totalCommitted >= dcAbsAmt - 0.01) {
      amountPts = 10;
    } else if (remInfo.totalCommitted > 0.005) {
      amountPts = 4;
    }
  }

  let learnedJobPts = 0;
  let learnedMatchedVia = "";
  if (activeBundle?.enabled) {
    const learnedExp = evaluateLearnedExpenseJobMatch(
      activeBundle,
      { supplierName: supplierText, description: descText, reference: item.reference || "" },
      job
    );
    if (learnedExp.matched) {
      learnedMatchedVia = learnedExp.matchedVia || "";
      if (learnedExp.tier === "confirmed") learnedJobPts = Math.max(learnedJobPts, learnedMatchedVia === "supplier_phrase" ? 65 : 58);
      else if (learnedExp.tier === "high") learnedJobPts = Math.max(learnedJobPts, 50);
      else learnedJobPts = Math.max(learnedJobPts, 38);
      hasIdentityMatch = true;
    }
  }

  // Signal 6: Date proximity (including nearest upcoming month for Variable Retainers on prior-month bills)
  const itemYm = toAssignmentMonthKey(item.recDate || item.txnDate);
  const jobYm = toAssignmentMonthKey(job.startDate);
  if (job.isVariableRetainer && itemYm && jobYm && itemYm === jobYm) {
    datePts = 15;
  } else if (job.isVariableRetainer && billDateYmd) {
    const vStartYmd = parseInvoiceDateToYmd(job.startDate || "");
    if (vStartYmd) {
      const vDiff = Math.abs(diffDaysBetweenYmd(billDateYmd, vStartYmd) ?? 9999);
      if (vDiff <= 35) datePts = Math.max(datePts, 10);
      else if (vDiff <= 65) datePts = Math.max(datePts, 6);
    }
  }
  if (billDateYmd && matchedSlot?.dateYmd) {
    const rawDiff = diffDaysBetweenYmd(billDateYmd, matchedSlot.dateYmd);
    if (rawDiff !== null) {
      const absDiff = Math.abs(rawDiff);
      if (absDiff <= 35) datePts = Math.max(datePts, 10);
      else if (absDiff <= 65) datePts = Math.max(datePts, 6);
    }
  }
  if (datePts === 0 && hasIdentityMatch && billDateYmd) {
    const startYmd = parseInvoiceDateToYmd(job.startDate || "");
    const rawEnd = String(job.endDate || "").trim();
    const isNoEnd = Boolean(
      job.noEndDate || /^no\s+end\s+date$/i.test(rawEnd) || /^ongoing$/i.test(rawEnd)
    );
    const endYmd = isNoEnd ? "" : parseInvoiceDateToYmd(rawEnd);
    if (startYmd) {
      const afterStart = diffDaysBetweenYmd(startYmd, billDateYmd);
      const beforeEnd = endYmd ? diffDaysBetweenYmd(billDateYmd, endYmd) : 0;
      if (afterStart !== null && afterStart >= -31 && (beforeEnd === null || beforeEnd >= -35)) {
        datePts = 5;
      }
    }
  }

  return Math.min(100, placeholderPts + codePts + jobNamePts + clientPts + amountPts + datePts + learnedJobPts);
}

function scoreContractorAgainstHint_(cRaw, sRaw) {
  const c = String(cRaw || "").trim().toLowerCase();
  const s = String(sRaw || "").trim().toLowerCase();
  if (!c || !s) return 0;
  if (c === s) return 100;
  if (Math.min(c.length, s.length) >= 3 && (s.includes(c) || c.includes(s))) return 85;

  const normC = normalizeContractorName_(c);
  const normS = normalizeContractorName_(s);
  if (normC.length >= 3 && normS.length >= 3) {
    if (normC === normS) return 85;
    if (normS.includes(normC) || normC.includes(normS)) return 82;
  }

  const cTokens = Array.from(new Set(tokenizeExpWords_(c).filter((t) => t.length >= 3)));
  const sTokens = Array.from(new Set(tokenizeExpWords_(s).filter((t) => t.length >= 3)));
  if (cTokens.length > 0 && sTokens.length > 0) {
    const sTokenSet = new Set(sTokens);
    const cTokenSet = new Set(cTokens);
    if (cTokens.every((t) => sTokenSet.has(t))) return 80;
    if (sTokens.every((t) => cTokenSet.has(t))) return 78;
    let inter = 0;
    for (const t of cTokens) {
      if (sTokenSet.has(t)) inter++;
    }
    if (inter >= 2 || (inter === 1 && cTokens[0] === sTokens[0] && cTokens[0].length >= 5)) {
      return 75;
    }
  }

  return 0;
}

export function scoreMonthlyContractorMatch(contractorName = "", supplierName = "", extraDescription = "", { learnedBundle = null, outgoingItemUuid = "" } = {}) {
  const primary = scoreContractorAgainstHint_(contractorName, supplierName);
  let best = primary;
  if (best < 75 && extraDescription) {
    const descScore = scoreContractorAgainstHint_(contractorName, extraDescription);
    best = Math.max(best, descScore >= 75 ? Math.min(78, descScore) : 0);
  }
  if (best < 80 && learnedBundle) {
    const activeBundle = hydrateLearnedMatchingBundle(learnedBundle);
    if (activeBundle?.enabled) {
      const learned = evaluateLearnedSupplierContractorMatch(
        activeBundle,
        { supplierName, description: extraDescription },
        { outgoingItemUuid, name: contractorName }
      );
      if (learned.matched) {
        const lScore = learned.tier === "confirmed" ? 96 : learned.tier === "high" ? 90 : 82;
        if (lScore > best) best = lScore;
      }
    }
  }
  return best;
}

export function findTopMonthlyContractorMatch(monthlyContractors = [], supplierName = "", extraDescription = "", { learnedBundle = null } = {}) {
  let best = null;
  let bestScore = 0;
  for (const c of Array.isArray(monthlyContractors) ? monthlyContractors : []) {
    if (!c || c.isCategoryHeader || c.rowType === "header" || !c.name || !c.outgoingItemUuid) continue;
    const sc = scoreMonthlyContractorMatch(c.name, supplierName, extraDescription, {
      learnedBundle,
      outgoingItemUuid: c.outgoingItemUuid,
    });
    if (sc > bestScore) {
      bestScore = sc;
      best = c;
    }
  }
  return bestScore >= 75 && best ? { contractor: best, score: bestScore } : null;
}

export function getPotentialMatchBadgeThreshold(topScore) {
  return topScore >= 60 ? Math.max(60, topScore - 12) : 60;
}

export function findTopOptionAJobMatch(itemType, item, jobsById = {}, { thousandsSeparator = ",", learnedBundle = null } = {}) {
  const isInvoice = itemType === "invoice";
  const invAmt = Number(item?.netAmount ?? item?.amount) || 0;
  const jobs = Object.values(jobsById || {}).filter((j) => {
    if (!j || j.type !== "Confirmed" || j.isCompleted) return false;
    if (isInvoice && invAmt > 0.005) {
      return computeJobInvoiceRemainingInfo(j, thousandsSeparator).hasRemaining;
    }
    if (!isInvoice) {
      const remDc = computeJobDirectCostRemainingInfo(j, thousandsSeparator);
      if (invAmt > 0.005) return remDc.hasRemaining;
      if (invAmt < -0.005) return remDc.totalCommitted > 0.005;
    }
    return true;
  });

  let bestJob = null;
  let bestScore = 0;
  let bestBudgetFits = false;
  let bestStartYmd = "";
  let bestRowNum = Infinity;
  let bestName = "";
  const billDateYmd = !isInvoice
    ? parseInvoiceDateToYmd(item?.recDate || item?.txnDate || "")
    : parseInvoiceDateToYmd(item?.sendDate || item?.sentDate || "");

  for (const job of jobs) {
    const score = scoreOptionAJobCandidate(itemType, item, job, { thousandsSeparator, learnedBundle });
    if (score < 60) continue;

    let budgetFits = false;
    if (isInvoice && invAmt > 0.005) {
      const remInfo = computeJobInvoiceRemainingInfo(job, thousandsSeparator);
      budgetFits = Boolean(remInfo.isFixedRetainer || invAmt <= remInfo.remaining + 0.01);
    } else if (!isInvoice && invAmt > 0.005) {
      const remDc = computeJobDirectCostRemainingInfo(job, thousandsSeparator);
      budgetFits = Boolean(remDc.isFixedRetainer || Math.abs(invAmt) <= remDc.remaining + 0.01);
    }
    const startYmd = parseInvoiceDateToYmd(job.startDate || "");
    const rowNum = Number(job.rowNumber ?? job.rowNum ?? Infinity);
    const name = String(job.jobName || job.displayJobName || "");

    let isBetter = false;
    if (score > bestScore) {
      isBetter = true;
    } else if (score === bestScore) {
      if (budgetFits !== bestBudgetFits) isBetter = budgetFits;
      else if (startYmd !== bestStartYmd) isBetter = billDateYmd && startYmd && bestStartYmd
        ? Math.abs(diffDaysBetweenYmd(billDateYmd, startYmd) ?? 9999) < Math.abs(diffDaysBetweenYmd(billDateYmd, bestStartYmd) ?? 9999)
        : startYmd > bestStartYmd;
      else if (rowNum !== bestRowNum) isBetter = rowNum < bestRowNum;
      else isBetter = name.localeCompare(bestName) < 0;
    }

    if (isBetter) {
      bestScore = score;
      bestJob = job;
      bestBudgetFits = budgetFits;
      bestStartYmd = startYmd;
      bestRowNum = rowNum;
      bestName = name;
    }
  }

  return bestScore >= 60 && bestJob ? { job: bestJob, score: bestScore } : null;
}
