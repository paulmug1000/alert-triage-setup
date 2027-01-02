/**
 * ============================================================================
 * RETAINER POSSIBLE-MATCH LINE-ITEM CLASSIFIER & COPY HELPERS
 * ============================================================================
 * Pure leaf module (zero server imports, zero circular deps) used by both
 * proactive alert generators and React alert cards to distinguish:
 *   - "credit_adjusted" : full retainer fee line(s) + negative credit line(s)
 *   - "mixed_extra"     : full retainer fee line(s) + positive extra/recharged items
 *   - "changed"         : genuine amount difference with no matching fee line(s)
 *   - "matches"         : net invoice total matches expected retainer fee
 *   - "draft"           : non-sent/non-paid candidate invoice
 * ============================================================================
 */

import { parseMoney } from "./formatMoney.js";

const RETAINER_LINE_KEYWORD_RE =
  /\b(retainer|monthly|recurring|subscription|support|ongoing|management\s+fee|service\s+fee)\b/i;

/**
 * @typedef {Object} NormalizedPossibleMatchLine
 * @property {number} amount
 * @property {string} description
 * @property {boolean} isRecharged
 * @property {string} accountCode
 * @property {string} accountName
 */

/**
 * @typedef {Object} NormalizedPossibleMatchLines
 * @property {NormalizedPossibleMatchLine[]} lines
 * @property {NormalizedPossibleMatchLine[]} feeLines
 * @property {NormalizedPossibleMatchLine[]} rechargedLines
 * @property {number} totalFee
 * @property {number} rechargedTotal
 * @property {number} allLinesTotal
 */

/**
 * @typedef {Object} RetainerMatchClassification
 * @property {string} possibleMatchCase
 * @property {number} retainerFeeAmount
 * @property {number} adjustmentAmount
 * @property {string} adjustmentSummary
 */

/** @param {number} n */
function r2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * @param {Array<{ description?: string }>} lines
 * @param {number} [maxLen=80]
 * @returns {string}
 */
function buildAdjustmentSummary_(lines, maxLen = 80) {
  const seen = new Set();
  const parts = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    const desc = String(l?.description || "").replace(/\s+/g, " ").trim();
    if (!desc) continue;
    const key = desc.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(desc);
  }
  const combined = parts.join("; ");
  if (!combined) return "";
  return combined.length > maxLen ? `${combined.slice(0, maxLen - 1).trim()}…` : combined;
}

/**
 * Finds a single line or subset of lines matching `targetFee` within `tol`,
 * preferring lines carrying retainer-related keywords.
 *
 * @param {NormalizedPossibleMatchLine[]} list
 * @param {number} targetFee
 * @param {number} tol
 * @param {number} maxSubsetSize
 * @returns {{ indices: number[], sum: number } | null}
 */
function findMatchingLineSubset_(list, targetFee, tol, maxSubsetSize) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const isKwMatch = (/** @type {NormalizedPossibleMatchLine} */ l) =>
    RETAINER_LINE_KEYWORD_RE.test(`${l.description} ${l.accountName}`);

  const singleMatches = [];
  for (let i = 0; i < list.length; i++) {
    if (Math.abs(list[i].amount - targetFee) <= tol) singleMatches.push(i);
  }
  if (singleMatches.length > 0) {
    singleMatches.sort((a, b) => (isKwMatch(list[b]) ? 1 : 0) - (isKwMatch(list[a]) ? 1 : 0));
    const idx = singleMatches[0];
    return { indices: [idx], sum: r2_(list[idx].amount) };
  }

  if (list.length > 12 || maxSubsetSize < 2) return null;
  const upperK = Math.min(maxSubsetSize, list.length);
  /** @type {number[] | null} */
  let bestCombo = null;
  let bestSum = 0;
  let bestScore = -1;

  /**
   * @param {number} startIdx
   * @param {number} k
   * @param {number[]} picked
   * @param {number} sum
   */
  const search = (startIdx, k, picked, sum) => {
    if (picked.length === k) {
      if (Math.abs(sum - targetFee) <= tol) {
        const score = picked.reduce((acc, idx) => acc + (isKwMatch(list[idx]) ? 1 : 0), 0);
        if (score > bestScore) {
          bestScore = score;
          bestCombo = [...picked];
          bestSum = r2_(sum);
        }
      }
      return;
    }
    for (let i = startIdx; i <= list.length - (k - picked.length); i++) {
      picked.push(i);
      search(i + 1, k, picked, sum + list[i].amount);
      picked.pop();
    }
  };

  for (let k = 2; k <= upperK && !bestCombo; k++) {
    search(0, k, [], 0);
  }
  return bestCombo ? { indices: bestCombo, sum: bestSum } : null;
}

/**
 * Normalizes compact (`{ a, d, r, ac, an }`) or verbose accounting invoice lines.
 *
 * @param {Array<Record<string, any>> | string | null | undefined} rawLineItems
 * @returns {NormalizedPossibleMatchLines}
 */
export function normalizePossibleMatchLineItems(rawLineItems) {
  let parsed = rawLineItems;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed) {
      parsed = [];
    } else {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = [];
      }
    }
  }
  const arr = Array.isArray(parsed) ? parsed : [];
  /** @type {NormalizedPossibleMatchLine[]} */
  const lines = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rawAmt =
      item.a ?? item.amountGbp ?? item.amount_gbp ?? item.amount ?? item.lineAmount ?? 0;
    const amtNum = typeof rawAmt === "number" ? rawAmt : parseMoney(rawAmt);
    if (!Number.isFinite(amtNum)) continue;
    const amount = r2_(amtNum);
    if (Math.abs(amount) <= 0.004) continue;
    lines.push({
      amount,
      description: String(item.d ?? item.description ?? "").trim(),
      isRecharged: Boolean(item.r ?? item.isRecharged ?? item.is_recharged ?? item.recharged),
      accountCode: String(item.ac ?? item.accountCode ?? item.account_code ?? "").trim(),
      accountName: String(item.an ?? item.accountName ?? item.account_name ?? "").trim(),
    });
  }
  const feeLines = lines.filter((l) => !l.isRecharged);
  const rechargedLines = lines.filter((l) => l.isRecharged);
  const totalFee = r2_(feeLines.reduce((s, l) => s + l.amount, 0));
  const rechargedTotal = r2_(rechargedLines.reduce((s, l) => s + l.amount, 0));
  const allLinesTotal = r2_(totalFee + rechargedTotal);
  return { lines, feeLines, rechargedLines, totalFee, rechargedTotal, allLinesTotal };
}

/**
 * Classifies a candidate invoice found near an expected retainer invoice date,
 * inspecting `line_items` to distinguish credit-adjusted or mixed invoices from
 * genuine retainer fee changes.
 *
 * @param {Object} params
 * @param {Record<string, any> | null | undefined} params.possibleMatch
 * @param {number | string} params.expectedPeriodAmount
 * @param {Array<Record<string, any>> | string | null} [params.rawLineItems=null]
 * @param {number} [params.tolerance=1.0]
 * @returns {RetainerMatchClassification}
 */
export function classifyPossibleRetainerInvoiceMatch({
  possibleMatch,
  expectedPeriodAmount,
  rawLineItems = null,
  tolerance = 1.0,
}) {
  if (!possibleMatch) {
    return { possibleMatchCase: "", retainerFeeAmount: 0, adjustmentAmount: 0, adjustmentSummary: "" };
  }
  const stLow = String(possibleMatch.status || "").toLowerCase();
  const isReal = stLow === "sent" || stLow === "paid";
  if (!isReal) {
    return { possibleMatchCase: "draft", retainerFeeAmount: 0, adjustmentAmount: 0, adjustmentSummary: "" };
  }

  const netAmt = Number(possibleMatch.amount) || 0;
  const expectedFee = Number(expectedPeriodAmount) || 0;
  if (Math.abs(netAmt - expectedFee) <= 0.01) {
    return {
      possibleMatchCase: "matches",
      retainerFeeAmount: r2_(expectedFee),
      adjustmentAmount: 0,
      adjustmentSummary: "",
    };
  }

  const tol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 1.0;
  if (expectedFee > 0 && rawLineItems) {
    const norm = normalizePossibleMatchLineItems(rawLineItems);
    const reconTol = Math.max(1.0, Math.abs(netAmt) * 0.02);
    if (norm.lines.length >= 2 && Math.abs(norm.allLinesTotal - netAmt) <= reconTol) {
      // Credit-adjusted: net < expected fee, positive fee line(s) match retainer + negative credit line(s)
      if (netAmt < expectedFee - 0.01 && norm.rechargedTotal <= 0.01) {
        const positiveFeeLines = norm.feeLines.filter((l) => l.amount > 0.005);
        const negativeLines = norm.lines.filter((l) => l.amount < -0.005);
        if (positiveFeeLines.length >= 1 && negativeLines.length >= 1) {
          const positiveFeeSum = r2_(positiveFeeLines.reduce((s, l) => s + l.amount, 0));
          let matchedFee = 0;
          /** @type {NormalizedPossibleMatchLine[]} */
          let adjLines = negativeLines;

          if (Math.abs(positiveFeeSum - expectedFee) <= tol) {
            matchedFee = positiveFeeSum;
          } else {
            const sub = findMatchingLineSubset_(
              positiveFeeLines,
              expectedFee,
              tol,
              Math.min(4, positiveFeeLines.length)
            );
            if (sub) {
              const matchedSet = new Set(sub.indices);
              const remainderFeeLines = positiveFeeLines.filter((_, idx) => !matchedSet.has(idx));
              const remainderSum = r2_(
                remainderFeeLines.reduce((s, l) => s + l.amount, 0) +
                  negativeLines.reduce((s, l) => s + l.amount, 0)
              );
              if (remainderSum < -0.01) {
                matchedFee = sub.sum;
                adjLines = negativeLines;
              }
            }
          }

          if (matchedFee > 0) {
            const adjAmt = r2_(netAmt - matchedFee);
            return {
              possibleMatchCase: "credit_adjusted",
              retainerFeeAmount: r2_(matchedFee),
              adjustmentAmount: adjAmt,
              adjustmentSummary: buildAdjustmentSummary_(adjLines),
            };
          }
        }
      }

      // Mixed extra / recharged: net > expected fee, fee line(s) match retainer + additional positive line(s)
      if (netAmt > expectedFee + 0.01) {
        let matchedFee = 0;
        /** @type {NormalizedPossibleMatchLine[]} */
        let extraLines = [];

        if (norm.feeLines.length >= 2) {
          const sub = findMatchingLineSubset_(
            norm.feeLines,
            expectedFee,
            tol,
            Math.min(norm.feeLines.length - 1, 4)
          );
          if (sub) {
            const matchedSet = new Set(sub.indices);
            matchedFee = sub.sum;
            extraLines = [
              ...norm.feeLines.filter((_, idx) => !matchedSet.has(idx)),
              ...norm.rechargedLines,
            ];
          }
        }
        if (matchedFee <= 0 && Math.abs(norm.totalFee - expectedFee) <= tol && norm.rechargedTotal > 0.01) {
          matchedFee = norm.totalFee;
          extraLines = [...norm.rechargedLines];
        }

        if (matchedFee > 0 && netAmt - matchedFee > 0.01) {
          const adjAmt = r2_(netAmt - matchedFee);
          return {
            possibleMatchCase: "mixed_extra",
            retainerFeeAmount: r2_(matchedFee),
            adjustmentAmount: adjAmt,
            adjustmentSummary: buildAdjustmentSummary_(extraLines),
          };
        }
      }
    }
  }

  return { possibleMatchCase: "changed", retainerFeeAmount: 0, adjustmentAmount: 0, adjustmentSummary: "" };
}

/**
 * Formats the plain-text detail line appended to `retainer_invoice` alert descriptions.
 *
 * @param {Object} params
 * @param {Record<string, any> | null | undefined} params.possibleMatch
 * @param {RetainerMatchClassification | null | undefined} params.classification
 * @param {string} params.clientNameRow
 * @param {string} [params.expectedLabel="retainer amount"]
 * @param {boolean} [params.includeChangedHint=true]
 * @param {string} [params.currencySymbol="£"]
 * @returns {string}
 */
export function buildPossibleRetainerMatchDetailText({
  possibleMatch,
  classification,
  clientNameRow,
  expectedLabel = "retainer amount",
  includeChangedHint = true,
  currencySymbol = "£",
}) {
  const mCase = classification?.possibleMatchCase || "";
  if (!possibleMatch || !mCase) return "";
  const invAmt = Number(possibleMatch.amount) || 0;
  if (mCase === "draft") {
    return `\nNote: invoice ${possibleMatch.invoiceNo} for ${currencySymbol}${invAmt.toFixed(2)}${possibleMatch.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch.status || "unsent"}" - it likely just needs sending.`;
  }
  if (mCase === "matches") {
    return `\nInvoice ${possibleMatch.invoiceNo} for ${currencySymbol}${invAmt.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate}, matching the expected ${expectedLabel}${possibleMatch.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
  }
  const attachedTxt = possibleMatch.attachedToRow
    ? " - already attached to a confirmed job in Pulse"
    : " - not yet attached to any confirmed job";
  const prefix = `\nPossible match: invoice ${possibleMatch.invoiceNo} for ${currencySymbol}${invAmt.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate} (confidence: ${possibleMatch.confidence})${attachedTxt}.`;
  if (mCase === "credit_adjusted") {
    const fee = Number(classification?.retainerFeeAmount) || 0;
    const adjAbs = Math.abs(Number(classification?.adjustmentAmount) || 0);
    const summary = classification?.adjustmentSummary ? ` (${classification.adjustmentSummary})` : "";
    return `${prefix} Includes the full ${currencySymbol}${fee.toFixed(2)} retainer fee less ${currencySymbol}${adjAbs.toFixed(2)} credit${summary} — likely a one-off credit adjustment rather than a retainer value change.`;
  }
  if (mCase === "mixed_extra") {
    const fee = Number(classification?.retainerFeeAmount) || 0;
    const adjAbs = Math.abs(Number(classification?.adjustmentAmount) || 0);
    const summary = classification?.adjustmentSummary ? ` (${classification.adjustmentSummary})` : "";
    return `${prefix} Includes the full ${currencySymbol}${fee.toFixed(2)} retainer fee plus ${currencySymbol}${adjAbs.toFixed(2)} in additional items${summary} — split the invoice to keep the retainer at ${currencySymbol}${fee.toFixed(2)}.`;
  }
  return `${prefix}${includeChangedHint ? " This may mean the retainer value has changed." : ""}`;
}

/**
 * Resolves the effective match case for a `retainer_invoice` alert, falling back
 * to the legacy amount/status inference for alerts persisted before `v3.210`.
 *
 * @param {Record<string, any> | null | undefined} alert
 * @param {Record<string, any> | null} [metadata=null]
 * @returns {string}
 */
export function resolveEffectiveRetainerMatchCase(alert, metadata = null) {
  const m = metadata || alert?.metadata || {};
  const explicit = String(m.possibleMatchCase || alert?.possibleMatchCase || "").trim();
  if (explicit) return explicit;
  const invNo = m.possibleMatchInvoiceNo || alert?.possibleMatchInvoiceNo;
  if (!invNo) return "";
  const matchAmtRaw = m.possibleMatchAmount ?? alert?.possibleMatchAmount;
  const revRaw = m.revenue ?? alert?.revenue;
  const status = m.possibleMatchStatus || alert?.possibleMatchStatus;
  if (
    matchAmtRaw !== undefined &&
    matchAmtRaw !== null &&
    matchAmtRaw !== "" &&
    revRaw !== undefined &&
    revRaw !== null &&
    revRaw !== "" &&
    Math.abs(parseMoney(matchAmtRaw) - parseMoney(revRaw)) > 0.01
  ) {
    return "changed";
  }
  if (status && !["sent", "paid"].includes(String(status).toLowerCase())) {
    return "draft";
  }
  return "matches";
}

/**
 * Builds canonical `possibleMatch*` alert fields (including attached job identity
 * for display & deep-linking) from a candidate invoice match and classification.
 *
 * @param {Record<string, any> | null | undefined} possibleMatch
 * @param {RetainerMatchClassification | null | undefined} classification
 * @returns {Record<string, string>}
 */
export function buildPossibleRetainerMatchAlertFields(possibleMatch, classification) {
  /** @type {Partial<RetainerMatchClassification>} */
  const mInfo = classification || {};
  return {
    possibleMatchInvoiceNo: possibleMatch?.invoiceNo || "",
    possibleMatchAmount: String(possibleMatch?.amount || ""),
    possibleMatchSentDate: possibleMatch?.sentDate || "",
    possibleMatchVatAmount: String(possibleMatch?.vatAmount || 0),
    possibleMatchStatus: possibleMatch?.status || "",
    possibleMatchConfidence: possibleMatch?.confidence || "",
    possibleMatchConfirmedRow: possibleMatch?.attachedToRow ? String(possibleMatch.attachedToRow) : "",
    ...(possibleMatch?.attachedParentRow ? { possibleMatchParentRow: String(possibleMatch.attachedParentRow) } : {}),
    ...(possibleMatch?.attachedJobUuid ? { possibleMatchJobUuid: String(possibleMatch.attachedJobUuid) } : {}),
    ...(possibleMatch?.attachedJobClient ? { possibleMatchJobClient: String(possibleMatch.attachedJobClient) } : {}),
    ...(possibleMatch?.attachedJobName ? { possibleMatchJobName: String(possibleMatch.attachedJobName) } : {}),
    ...(possibleMatch?.attachedJobProjectCode ? { possibleMatchJobProjectCode: String(possibleMatch.attachedJobProjectCode) } : {}),
    ...(possibleMatch?.attachedRetainerSeriesId ? { possibleMatchRetainerSeriesId: String(possibleMatch.attachedRetainerSeriesId) } : {}),
    possibleMatchCase: mInfo.possibleMatchCase || "",
    ...(mInfo.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(mInfo.retainerFeeAmount) } : {}),
    ...(mInfo.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(mInfo.adjustmentAmount) } : {}),
    ...(mInfo.adjustmentSummary ? { possibleMatchAdjustmentSummary: mInfo.adjustmentSummary } : {}),
  };
}

/**
 * Formats an attached job label for a retainer invoice possible-match notice,
 * e.g. `"Growth Society - Stellar Retainer (Jan 2027-)"`.
 *
 * @param {{ jobClient?: string, jobName?: string, fallbackEndClient?: string }} [params]
 * @returns {string}
 */
export function formatAttachedRetainerMatchJobLabel({
  jobClient = "",
  jobName = "",
  fallbackEndClient = "",
} = {}) {
  const name = String(jobName || "").trim();
  if (!name) return "";
  const client = String(jobClient || fallbackEndClient || "").trim();
  if (!client) return name;
  if (name.toLowerCase().startsWith(`${client.toLowerCase()} - `)) return name;
  return `${client} - ${name}`;
}
