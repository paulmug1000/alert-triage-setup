/**
 * ============================================================================
 * PURE CREDIT-ADJUSTED RETAINER INVOICE MATCHER (ZERO DB/IO)
 * ============================================================================
 * Leaf module imported by `nativeInvoiceAutomatorService.js` and
 * `retainerCreditAdjustedInvoiceService.js` with zero circular dependencies.
 * Strictly server-only.
 * ============================================================================
 */

import { parseMoney } from "../../utils/formatMoney.js";
import { parseInvoiceDateToYmd } from "../../utils/portalInvoicesHelpers.js";
import {
  collectKnownProjectCodes_,
  computeTieredJobHintBonus_,
  evaluateDraftMatchPolicy_,
  evaluateMultiJobLineGuard_,
  extractProjectCodesFromText_,
  getNonZeroLineItems_,
} from "../invoiceMatchingHelpers.js";
import {
  resolveFirstUninvoicedChildYmVal,
  shouldBlockRetainerPeriodLeapfrog,
} from "./retainerMatchingAndOriginalDateHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/retainerCreditAdjustedMatcher.js must never run in browser code."
  );
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseDateSafe_(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const ymd = parseInvoiceDateToYmd(raw);
  if (ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Checks whether an invoice qualifies as a credit-adjusted multi-line invoice:
 * strictly positive net total, >= 1 positive fee line, >= 1 negative credit line,
 * and line totals reconciling with `sourceAmountPence`.
 */
export function partitionCreditAdjustedInvoiceLines_(invoiceData, sourceAmountPence) {
  if (!(Number(sourceAmountPence) > 0)) return null;
  const nonZeroLines = getNonZeroLineItems_(invoiceData?.lineItems);
  if (nonZeroLines.length < 2) return null;

  const positiveFeeLines = nonZeroLines.filter((li) => li.amount > 0.005 && !li.isRecharged);
  const negativeLines = nonZeroLines.filter((li) => li.amount < -0.005 && !li.isRecharged);
  const rechargedLines = nonZeroLines.filter((li) => Math.abs(li.amount) > 0.005 && li.isRecharged);

  if (positiveFeeLines.length === 0 || negativeLines.length === 0) return null;

  const positiveFeeSum = round2_(positiveFeeLines.reduce((s, li) => s + li.amount, 0));
  const negativeSum = round2_(negativeLines.reduce((s, li) => s + li.amount, 0));
  const rawRechargedSum = round2_(rechargedLines.reduce((s, li) => s + li.amount, 0));
  const rechargedSum = Math.max(0, rawRechargedSum);
  const lineTotalPence = Math.round((positiveFeeSum + negativeSum + rawRechargedSum) * 100);
  const reconTol = Math.max(5, Math.round(sourceAmountPence * 0.01));
  if (Math.abs(lineTotalPence - sourceAmountPence) > reconTol) return null;

  return {
    nonZeroLines,
    positiveFeeLines,
    negativeLines,
    rechargedLines,
    positiveFeeSum,
    negativeSum,
    rechargedSum,
    positiveFeePence: Math.round(positiveFeeSum * 100),
    grossPositivePence: Math.round((positiveFeeSum + rechargedSum) * 100),
    netFeeAmount: round2_(Math.max(0, sourceAmountPence / 100 - rechargedSum)),
    creditLineDescriptions: negativeLines.map((li) => String(li.description || "").trim()).filter(Boolean),
  };
}

/**
 * Pass 1B: Matches credit-adjusted multi-line invoices (positive retainer fee
 * line(s) + negative credit line(s)) against eligible fixed-schedule or variable
 * retainer slots.
 */
export function findCreditAdjustedRetainerSlot_({
  invoiceData,
  confirmedData,
  headerMap,
  toleranceMonths,
  confirmedTab = null,
  autoMatchDrafts = "Yes",
  invoiceMethod = "Whole",
  knownCodesMap = null,
  consolidatedClientsMap = null,
  sourceClient,
  sourceAmount,
  sourceDate,
  isForeign,
  isMatch,
  resolveJobGroupContext_,
  checkCapacity_,
  checkDateWindow_,
  checkJobDateWindow_,
  checkStaleNoteDateGrace_,
  computeJobHintBonus_,
  computeSlotDateDiffDays_,
  isCellEmpty_,
  isPlaceholderInvoice_,
  normalizeClientMatchText_,
  parseVariableRetainerTag_,
  scoreClientMatch_,
  selectBestSlotCandidate_,
}) {
  if (String(invoiceMethod || "Whole").trim().toLowerCase() === "lines") return null;
  const parts = partitionCreditAdjustedInvoiceLines_(invoiceData, sourceAmount);
  if (!parts) return null;

  const clientIndex = headerMap["Client"];
  const codeIdx = headerMap["Project code"];
  const knownCodes =
    knownCodesMap instanceof Map ? knownCodesMap : collectKnownProjectCodes_(confirmedData, headerMap);

  const candidates = [];
  const metaByKey = new Map();

  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
    if (clientMatch.score <= 0) continue;

    const ctx = resolveJobGroupContext_(i);
    if (!ctx.isRetainer && !ctx.isVariableRetainer) continue;

    const parentRow = confirmedData[ctx.parentIdx] || row;
    const clientNormKey = normalizeClientMatchText_(row[clientIndex]);

    // Guard 1C checked against grossPositivePence so positive fee lines match the retainer without credit distortion
    if (
      evaluateMultiJobLineGuard_({
        invoiceData,
        confirmedData,
        headerMap,
        knownCodesMap: knownCodes,
        invoiceMethod,
        candidateRow: parentRow,
        candidateParentIdx: ctx.parentIdx,
        sourceAmountPence: parts.grossPositivePence,
        scoreClientMatchFn: scoreClientMatch_,
        normalizeTextFn: normalizeClientMatchText_,
      }).blocked
    ) {
      continue;
    }

    // Reject if any negative credit line explicitly names a different job's known project code
    let foreignCreditCode = false;
    for (const negLine of parts.negativeLines) {
      const codes = extractProjectCodesFromText_(negLine.description, knownCodes);
      for (const code of codes) {
        const owners = knownCodes.get(code.toLowerCase());
        if (owners && owners.size > 0 && !owners.has(ctx.parentIdx)) {
          foreignCreditCode = true;
          break;
        }
      }
      if (foreignCreditCode) break;
    }
    if (foreignCreditCode) continue;

    // Consolidated-billing client guard: require every positive fee line to match this retainer
    if (consolidatedClientsMap?.get(clientNormKey)?.isConsolidated) {
      const allPosMatch = parts.positiveFeeLines.every(
        (li) =>
          computeTieredJobHintBonus_(
            { job: li.description, invoiceNo: "", lineItems: [] },
            parentRow,
            headerMap,
            { allowLineDescriptions: false, normalizeTextFn: normalizeClientMatchText_ }
          ).bonus > 0
      );
      if (!allPosMatch) continue;
    }

    const { effectiveJobRev, effectiveJobStart, effectiveJobEnd, groupRows } = ctx;
    const baseJobHint = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });

    if (ctx.isRetainer) {
      for (const checkAutoPass of [false, true]) {
        for (let j = 1; j <= 3; j++) {
          const amountHeader =
            j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
          const refHeader = `Inv ${j} ref`;
          const dateHeader = `Inv ${j} SEND date`;
          const targetAmount = Math.round(parseMoney(row[headerMap[amountHeader]]) * 100);
          const targetRef = row[headerMap[refHeader]];
          const targetDateRaw = row[headerMap[dateHeader]];

          const isOccupied = !isCellEmpty_(targetRef) && targetRef !== 0;
          const isAutoPlaceholder = isPlaceholderInvoice_(targetRef);
          if (isOccupied && !isAutoPlaceholder) continue;
          if (checkAutoPass !== isAutoPlaceholder) continue;
          if (!Number.isFinite(targetAmount) || targetAmount <= 0) continue;

          const matchesFeeOnly = isMatch(targetAmount, parts.positiveFeePence);
          const matchesWithRech = parts.rechargedSum > 0.005 && isMatch(targetAmount, parts.grossPositivePence);
          if (!matchesFeeOnly && !matchesWithRech) continue;

          if (j === 1 && ctx.firstUninvoicedChildIdx !== -1 && i > ctx.firstUninvoicedChildIdx) {
            if (
              isMatch(ctx.firstUninvoicedChildAmt, targetAmount) ||
              shouldBlockRetainerPeriodLeapfrog({
                sourceDate,
                firstYmVal: ctx.firstUninvoicedChildYmVal ?? resolveFirstUninvoicedChildYmVal({
                  isFixedRetainer: true,
                  firstUninvoicedChildIdx: ctx.firstUninvoicedChildIdx,
                  headerMap,
                  confirmedTab,
                  firstUninvoicedChildDateRaw: null,
                  effStart: effectiveJobStart,
                  firstUninvoicedChildOffset: -1,
                  intervalMonths: ctx.intervalMonths,
                }),
                confirmedTab,
                rowIdx: i,
                targetDateRaw,
                effectiveJobStart,
                childOffset: ctx.childOffset,
                intervalMonths: ctx.intervalMonths,
              })
            ) {
              continue;
            }
          }

          if (effectiveJobRev > 0) {
            const effCapRev = targetAmount > effectiveJobRev ? targetAmount : effectiveJobRev;
            if (!checkCapacity_(row, headerMap, sourceAmount, j, effCapRev, groupRows, i, isForeign)) continue;
          }

          const slotDateObj = !isCellEmpty_(targetDateRaw) ? parseDateSafe_(targetDateRaw) : null;
          const slotHasDate = Boolean(slotDateObj);
          const isFirstBlankRetainerChild = j === 1 && i === ctx.firstUninvoicedChildIdx;
          const checkRetainerFirstSlotWindow = (sd) => {
            if (!isFirstBlankRetainerChild || !sd) return false;
            const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
            const targetYm = sd.getFullYear() * 12 + sd.getMonth();
            const truePeriodYm =
              !Number.isNaN(effectiveJobStart.getTime()) && ctx.childOffset >= 0
                ? effectiveJobStart.getFullYear() * 12 +
                  effectiveJobStart.getMonth() +
                  ctx.childOffset * ctx.intervalMonths
                : targetYm;
            return (
              sourceYm >= Math.min(targetYm, truePeriodYm) - toleranceMonths &&
              sourceYm <= targetYm + Math.max(1, toleranceMonths)
            );
          };

          const slotDateNote =
            confirmedTab && headerMap[dateHeader] !== undefined
              ? confirmedTab.getNote(i + 1, headerMap[dateHeader] + 1) || ""
              : "";
          const slotOrigDate =
            confirmedTab && headerMap[dateHeader] !== undefined && typeof confirmedTab.getOriginalSendDate === "function"
              ? confirmedTab.getOriginalSendDate(i + 1, headerMap[dateHeader] + 1) || ""
              : "";

          let slotMatched = false;
          if (isAutoPlaceholder) {
            const jobWindowOk = !slotHasDate && checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths);
            const slotWindowOk =
              slotHasDate &&
              (checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                checkRetainerFirstSlotWindow(slotDateObj) ||
                checkStaleNoteDateGrace_(sourceDate, slotDateObj, slotDateNote, toleranceMonths, slotOrigDate));
            if (jobWindowOk || slotWindowOk) slotMatched = true;
          } else if (slotHasDate) {
            if (
              checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
              checkRetainerFirstSlotWindow(slotDateObj) ||
              checkStaleNoteDateGrace_(sourceDate, slotDateObj, slotDateNote, toleranceMonths, slotOrigDate)
            ) {
              slotMatched = true;
            }
          } else if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
            slotMatched = true;
          }

          if (!slotMatched) continue;

          const amountDiffPence = Math.min(
            matchesFeeOnly ? Math.abs(targetAmount - parts.positiveFeePence) : Infinity,
            matchesWithRech ? Math.abs(targetAmount - parts.grossPositivePence) : Infinity
          );
          const candidate = {
            row: i + 1,
            invSection: j,
            matchType: "Full",
            clientScore: clientMatch.score,
            isExactClient: clientMatch.isExact,
            clientNormKey,
            jobHintBonus: baseJobHint,
            slotPriority: isAutoPlaceholder ? 2 : 3,
            parentRowIdx: ctx.parentIdx,
            dateDiffDays: computeSlotDateDiffDays_(sourceDate, targetDateRaw, effectiveJobStart, effectiveJobEnd),
            amountDiffPence,
            rowOrder: i,
            slotOrder: j,
          };
          if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
            candidates.push(candidate);
            metaByKey.set(`${i + 1}:${j}`, {
              standardRetainerFee: round2_(targetAmount / 100),
              creditAmount: parts.negativeSum,
              netFeeAmount: parts.netFeeAmount,
              creditLineDescriptions: parts.creditLineDescriptions,
              isVariableRetainer: false,
            });
          }
        }
      }
    } else if (ctx.isVariableRetainer && ctx.parentIdx === i) {
      if (Number.isNaN(effectiveJobStart.getTime()) || Number.isNaN(effectiveJobEnd.getTime())) continue;
      if (!checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) continue;
      const ref1Idx = headerMap["Inv 1 ref"];
      const s1Ref = ref1Idx !== undefined ? row[ref1Idx] : null;
      const s1Occupied = !isCellEmpty_(s1Ref) && s1Ref !== 0 && !isPlaceholderInvoice_(s1Ref);
      if (s1Occupied) continue;

      const varMeta = parseVariableRetainerTag_(row[30]);
      const baseRevPence = varMeta?.baseRev > 0 ? Math.round(varMeta.baseRev * 100) : effectiveJobRev;
      const matchesRev = isMatch(effectiveJobRev, parts.positiveFeePence);
      const matchesBase = baseRevPence > 0 && isMatch(baseRevPence, parts.positiveFeePence);
      if (!matchesRev && !matchesBase) continue;

      const invDescLower = [
        String(invoiceData.job || "").trim(),
        ...parts.nonZeroLines.map((li) => String(li.description || "").trim()).filter(Boolean),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const invRefLower = String(invoiceData.invoiceNo || "").trim().toLowerCase();
      const seriesLower = varMeta?.series ? String(varMeta.series).trim().toLowerCase() : "";
      const projCodeLower = codeIdx !== undefined && row[codeIdx] ? String(row[codeIdx]).trim().toLowerCase() : "";
      const explicitSeriesHit =
        (seriesLower.length >= 3 && (invDescLower.includes(seriesLower) || invRefLower.includes(seriesLower))) ||
        (projCodeLower.length >= 2 && (invDescLower.includes(projCodeLower) || invRefLower.includes(projCodeLower)));
      const jobHintBonus = Math.max(baseJobHint, explicitSeriesHit ? 25 : 0);
      const amountDiffPence = Math.min(
        matchesRev ? Math.abs(effectiveJobRev - parts.positiveFeePence) : Infinity,
        matchesBase ? Math.abs(baseRevPence - parts.positiveFeePence) : Infinity
      );
      const candidate = {
        row: i + 1,
        invSection: 1,
        matchType: "Full",
        clientScore: clientMatch.score,
        isExactClient: clientMatch.isExact,
        clientNormKey,
        jobHintBonus,
        slotPriority: 2,
        parentRowIdx: ctx.parentIdx,
        dateDiffDays: computeSlotDateDiffDays_(
          sourceDate,
          row[headerMap["Inv 1 SEND date"]],
          effectiveJobStart,
          effectiveJobEnd
        ),
        amountDiffPence,
        rowOrder: i,
        slotOrder: 1,
      };
      if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
        candidates.push(candidate);
        metaByKey.set(`${i + 1}:1`, {
          standardRetainerFee: round2_((baseRevPence > 0 ? baseRevPence : effectiveJobRev) / 100),
          creditAmount: parts.negativeSum,
          netFeeAmount: parts.netFeeAmount,
          creditLineDescriptions: parts.creditLineDescriptions,
          isVariableRetainer: true,
        });
      }
    }
  }

  const best = selectBestSlotCandidate_(candidates);
  if (!best) return null;
  const meta = metaByKey.get(`${best.row}:${best.invSection}`) || {};
  return {
    row: best.row,
    invSection: best.invSection,
    matchType: "RetainerCreditAdjusted",
    creditAdjustedMeta: meta,
  };
}
