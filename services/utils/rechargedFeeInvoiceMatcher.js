/**
 * ============================================================================
 * PURE FEE-EXCL.-RECHARGED INVOICE MATCHER & RECHARGED UPDATE HELPER
 * ============================================================================
 * Leaf module imported by `nativeInvoiceAutomatorService.js` and
 * `pureInvoiceAutomatorService.js` with zero circular dependencies.
 * Strictly server-only.
 * ============================================================================
 */

import { isPlaceholderInvoice } from "../../utils/helpers.js";
import { evaluateDraftMatchPolicy_ } from "../invoiceMatchingHelpers.js";
import { shouldBlockRetainerPeriodLeapfrog } from "./retainerMatchingAndOriginalDateHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/rechargedFeeInvoiceMatcher.js must never run in browser code."
  );
}

export function getSlotRechargedColIdx_(headerMap, slotNum) {
  if (!headerMap) return undefined;
  const idx = headerMap[`Inv ${slotNum} of which rechgd`];
  if (idx !== undefined) return idx;
  return headerMap[`Inv ${slotNum} of which recharged (excl VAT)`];
}

export function calculateUsedFeeAmount_(row, headerMap, groupRows, excludeTarget = null) {
  let sumPence = 0;
  const entriesToScan =
    Array.isArray(groupRows) && groupRows.length > 0
      ? groupRows
      : [{ row, rowIdx: excludeTarget?.rowIdx ?? -1 }];
  for (let r = 0; r < entriesToScan.length; r++) {
    const scanRow = entriesToScan[r].row;
    const scanIdx = entriesToScan[r].rowIdx;
    for (let j = 1; j <= 3; j++) {
      if (excludeTarget && scanIdx === excludeTarget.rowIdx && j === excludeTarget.slotIndex) {
        continue;
      }
      const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refHeader = `Inv ${j} ref`;
      const ref = scanRow[headerMap[refHeader]];
      const isAuto = Boolean(ref && /place-inv|manual-inv/i.test(String(ref)));
      const isOccupied = ref !== null && ref !== undefined && String(ref).replace(/[\s\u00A0]/g, "") !== "" && ref !== 0;
      if (isOccupied && !isAuto) {
        const rawVal = String(scanRow[headerMap[amtHeader]] || "").replace(/,/g, "");
        const val = parseFloat(rawVal);
        if (!Number.isNaN(val)) {
          const rechIdx = getSlotRechargedColIdx_(headerMap, j);
          const rechVal = rechIdx !== undefined ? (parseFloat(String(scanRow[rechIdx] || "").replace(/,/g, "")) || 0) : 0;
          const feeVal = val < 0 ? val - rechVal : Math.max(0, val - rechVal);
          sumPence += Math.round(feeVal * 100);
        }
      }
    }
  }
  return sumPence;
}

export function checkFeeCapacity_(row, headerMap, newFeePence, slotIndex, jobFeeRevPence, groupRows, targetRowIdx, isForeign) {
  const currentUsedFeePence = calculateUsedFeeAmount_(row, headerMap, groupRows, {
    rowIdx: targetRowIdx,
    slotIndex,
  });
  const newTotalPence = currentUsedFeePence + Math.round(newFeePence);
  const capacityBuffer = isForeign
    ? Math.round(Math.abs(jobFeeRevPence) * 0.1)
    : Math.max(500, Math.round(Math.abs(jobFeeRevPence) * 0.01));
  return newTotalPence <= Math.round(jobFeeRevPence) + capacityBuffer;
}

/**
 * Pass 1A-Recharged: Fee-excl.-recharged auto-match when invoice carries detected
 * recharged expenses and total-excl.-VAT Pass 1 did not match.
 */
export function findRechargedFeeSlot_({
  invoiceData,
  confirmedData,
  headerMap,
  toleranceMonths,
  confirmedTab = null,
  autoMatchDrafts,
  sourceClient,
  feeSourceAmount,
  sourceDate,
  isForeign,
  isMatch,
  resolveJobGroupContext_,
  checkCandidateBlocked_,
  computeJobHintBonus_,
  computeSlotDateDiffDays_,
  findNextEmptySlot_,
  checkDateWindow_,
  checkJobDateWindow_,
  checkStaleNoteDateGrace_,
  isCellEmpty_,
  isPlaceholderInvoice_,
  normalizeClientMatchText_,
  scoreClientMatch_,
  selectBestSlotCandidate_,
}) {
  const clientIndex = headerMap["Client"];
  const rechargedFeeCandidates = [];
  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
    if (clientMatch.score <= 0) continue;
    const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
    const ctx = resolveJobGroupContext_(i);
    const parentRow = confirmedData[ctx.parentIdx] || row;

    if (checkCandidateBlocked_(clientNormKey, parentRow, ctx, i)) continue;

    const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
    const { effectiveFeeRev, effectiveJobStart, effectiveJobEnd, isRetainer, groupRows } = ctx;

    for (const checkAutoPass of [false, true]) {
      for (let j = 1; j <= 3; j++) {
        const amountHeader =
          j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
        const refHeader = `Inv ${j} ref`;
        const dateHeader = `Inv ${j} SEND date`;
        const targetAmountRaw = String(row[headerMap[amountHeader]] || "").replace(/,/g, "");
        const targetAmount = Math.round(parseFloat(targetAmountRaw) * 100);
        const slotRechIdx = getSlotRechargedColIdx_(headerMap, j);
        const targetSlotRechRaw = slotRechIdx !== undefined ? String(row[slotRechIdx] || "").replace(/,/g, "") : "";
        const targetSlotRech = Math.round((parseFloat(targetSlotRechRaw) || 0) * 100);
        const targetSlotFee = !Number.isNaN(targetAmount) && targetAmount > 0 ? Math.max(0, targetAmount - targetSlotRech) : 0;
        const targetRef = row[headerMap[refHeader]];
        const targetDateRaw = row[headerMap[dateHeader]];

        const isOccupied = !isCellEmpty_(targetRef) && targetRef !== 0;
        const isAutoPlaceholder = isPlaceholderInvoice_(targetRef);

        if (isOccupied && !isAutoPlaceholder) continue;
        if (checkAutoPass !== isAutoPlaceholder) continue;

        if (targetSlotFee > 0 && isMatch(targetSlotFee, feeSourceAmount)) {
          if (isRetainer && j === 1 && ctx.firstUninvoicedChildIdx !== -1 && i > ctx.firstUninvoicedChildIdx) {
            if (
              isMatch(ctx.firstUninvoicedChildFeeAmt, targetSlotFee) ||
              shouldBlockRetainerPeriodLeapfrog({
                sourceDate,
                firstYmVal: ctx.firstUninvoicedChildYmVal,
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
          if (effectiveFeeRev > 0) {
            const effCapFee = isRetainer && targetSlotFee > effectiveFeeRev ? targetSlotFee : effectiveFeeRev;
            if (!checkFeeCapacity_(row, headerMap, feeSourceAmount, j, effCapFee, groupRows, i, isForeign)) continue;
          }
          const slotHasDate = !isCellEmpty_(targetDateRaw) && !Number.isNaN(new Date(targetDateRaw).getTime());
          const isFirstBlankRetainerChild = isRetainer && j === 1 && i === ctx.firstUninvoicedChildIdx;
          const checkRetainerFirstSlotWindow = (slotDate) => {
            if (!isFirstBlankRetainerChild || Number.isNaN(slotDate.getTime())) return false;
            const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
            const targetYm = slotDate.getFullYear() * 12 + slotDate.getMonth();
            const truePeriodYm =
              !Number.isNaN(effectiveJobStart.getTime()) && ctx.childOffset >= 0
                ? effectiveJobStart.getFullYear() * 12 +
                  effectiveJobStart.getMonth() +
                  ctx.childOffset * ctx.intervalMonths
                : targetYm;
            const minAllowedYm = Math.min(targetYm, truePeriodYm) - toleranceMonths;
            const maxAllowedYm = targetYm + Math.max(1, toleranceMonths);
            return sourceYm >= minAllowedYm && sourceYm <= maxAllowedYm;
          };

          const getSlotDateNote = () =>
            confirmedTab && headerMap[dateHeader] !== undefined
              ? confirmedTab.getNote(i + 1, headerMap[dateHeader] + 1) || ""
              : "";
          const getSlotOriginalSendDate = () =>
            confirmedTab && headerMap[dateHeader] !== undefined && typeof confirmedTab.getOriginalSendDate === "function"
              ? confirmedTab.getOriginalSendDate(i + 1, headerMap[dateHeader] + 1) || ""
              : "";

          let slotMatched = false;
          if (isAutoPlaceholder) {
            const jobWindowOk = (!isRetainer || !slotHasDate) && checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths);
            const slotDateObj = slotHasDate ? new Date(targetDateRaw) : null;
            const slotWindowOk =
              slotHasDate &&
              (checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                checkRetainerFirstSlotWindow(slotDateObj) ||
                checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths, getSlotOriginalSendDate()));
            if (jobWindowOk || slotWindowOk) slotMatched = true;
          } else if (slotHasDate) {
            const slotDateObj = new Date(targetDateRaw);
            if (
              checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
              checkRetainerFirstSlotWindow(slotDateObj) ||
              checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths, getSlotOriginalSendDate())
            ) {
              slotMatched = true;
            }
          } else if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
            slotMatched = true;
          }

          if (slotMatched) {
            const candidate = {
              row: i + 1,
              invSection: j,
              matchType: "FullRechargedFee",
              clientScore: clientMatch.score,
              isExactClient: clientMatch.isExact,
              clientNormKey,
              jobHintBonus,
              slotPriority: isAutoPlaceholder ? 2 : 3,
              parentRowIdx: ctx.parentIdx,
              dateDiffDays: computeSlotDateDiffDays_(sourceDate, targetDateRaw, effectiveJobStart, effectiveJobEnd),
              amountDiffPence: Math.abs(targetSlotFee - feeSourceAmount),
              rowOrder: i,
              slotOrder: j,
            };
            if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
              rechargedFeeCandidates.push(candidate);
            }
          }
        }
      }
    }

    if (!isRetainer) {
      const emptySlot = findNextEmptySlot_(row, headerMap);
      if (emptySlot !== -1 && effectiveFeeRev > 0) {
        if (!checkFeeCapacity_(row, headerMap, feeSourceAmount, emptySlot, effectiveFeeRev, groupRows, i, isForeign)) {
          continue;
        }
        const usedFeePence = calculateUsedFeeAmount_(row, headerMap, groupRows);
        const remainingFeePence = effectiveFeeRev - usedFeePence;
        const matchesRev = isMatch(effectiveFeeRev, feeSourceAmount);
        const matchesRem = isMatch(remainingFeePence, feeSourceAmount);
        if (matchesRev || matchesRem) {
          if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
            const emptyDateHeader = `Inv ${emptySlot} SEND date`;
            const amountDiffPence = Math.min(
              matchesRev ? Math.abs(effectiveFeeRev - feeSourceAmount) : Infinity,
              matchesRem ? Math.abs(remainingFeePence - feeSourceAmount) : Infinity
            );
            const candidate = {
              row: i + 1,
              invSection: emptySlot,
              matchType: "FullRechargedFee",
              clientScore: clientMatch.score,
              isExactClient: clientMatch.isExact,
              clientNormKey,
              jobHintBonus,
              slotPriority: 1,
              parentRowIdx: ctx.parentIdx,
              dateDiffDays: computeSlotDateDiffDays_(
                sourceDate,
                row[headerMap[emptyDateHeader]],
                effectiveJobStart,
                effectiveJobEnd
              ),
              amountDiffPence,
              rowOrder: i,
              slotOrder: emptySlot,
            };
            if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
              rechargedFeeCandidates.push(candidate);
            }
          }
        }
      }
    }
  }
  const best = selectBestSlotCandidate_(rechargedFeeCandidates);
  return best ? { ...best, matchedExclRecharged: true } : null;
}

/**
 * Pass 2-Recharged: Split-match fallback using fee excluding recharged expenses.
 */
export function findRechargedFeeSplitSlot_({
  invoiceData,
  confirmedData,
  headerMap,
  toleranceMonths,
  autoMatchDrafts,
  sourceClient,
  feeSourceAmount,
  sourceDate,
  isForeign,
  isMatch,
  resolveJobGroupContext_,
  checkCandidateBlocked_,
  computeJobHintBonus_,
  computeSlotDateDiffDays_,
  findNextEmptySlot_,
  checkJobDateWindow_,
  normalizeClientMatchText_,
  scoreClientMatch_,
  selectBestSlotCandidate_,
}) {
  const clientIndex = headerMap["Client"];
  const pass2RechCandidates = [];
  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    const clientMatch = scoreClientMatch_(sourceClient, row[clientIndex]);
    if (clientMatch.score <= 0) continue;
    const ctx = resolveJobGroupContext_(i);
    if (ctx.isRetainer) continue;

    const emptySlot = findNextEmptySlot_(row, headerMap);
    if (emptySlot === -1) continue;

    const { effectiveFeeRev: jobFeeRev, effectiveJobStart: jobStart, effectiveJobEnd: jobEnd, groupRows } = ctx;
    if (jobFeeRev <= 0) continue;
    if (!checkFeeCapacity_(row, headerMap, feeSourceAmount, emptySlot, jobFeeRev, groupRows, i, isForeign)) continue;

    const usedFee = calculateUsedFeeAmount_(row, headerMap, groupRows);
    const remainingFee = jobFeeRev - usedFee;
    if (!checkJobDateWindow_(sourceDate, jobStart, jobEnd, toleranceMonths)) continue;

    const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
    const parentRow = confirmedData[ctx.parentIdx] || row;

    if (checkCandidateBlocked_(clientNormKey, parentRow, ctx, i)) continue;

    const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
    const slotDateHeader = `Inv ${emptySlot} SEND date`;
    const dateDiffDays = computeSlotDateDiffDays_(sourceDate, row[headerMap[slotDateHeader]], jobStart, jobEnd);

    const fractionSpecs = [
      { type: "Half", ratio: 0.5, slotPriority: 3 },
      { type: "Third", ratio: 1 / 3, slotPriority: 2 },
      { type: "Quarter", ratio: 0.25, slotPriority: 1 },
      { type: "ThreeQuarter", ratio: 0.75, slotPriority: 1 },
    ];

    for (const spec of fractionSpecs) {
      const revMatch = isMatch(jobFeeRev * spec.ratio, feeSourceAmount);
      const remMatch = isMatch(remainingFee * spec.ratio, feeSourceAmount);
      if (revMatch || remMatch) {
        const amountDiffPence = Math.min(
          revMatch ? Math.abs(Math.round(jobFeeRev * spec.ratio) - feeSourceAmount) : Infinity,
          remMatch ? Math.abs(Math.round(remainingFee * spec.ratio) - feeSourceAmount) : Infinity
        );
        const candidate = {
          row: i + 1,
          invSection: emptySlot,
          matchType: `${spec.type}RechargedFee`,
          clientScore: clientMatch.score,
          isExactClient: clientMatch.isExact,
          clientNormKey,
          jobHintBonus,
          slotPriority: spec.slotPriority,
          parentRowIdx: ctx.parentIdx,
          dateDiffDays,
          amountDiffPence,
          rowOrder: i,
          slotOrder: emptySlot,
        };
        if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
          pass2RechCandidates.push(candidate);
        }
        break;
      }
    }
  }
  const best = selectBestSlotCandidate_(pass2RechCandidates);
  return best ? { ...best, matchedExclRecharged: true } : null;
}

/**
 * Increases `job.recharged_expenses` (and `raw_scalars["17"]`) when an invoice matched
 * via fee-excl.-recharged or Variable Retainer brings total committed non-placeholder
 * `of_which_recharged` above the job's current recharged budget. Formula-safe.
 */
export function applyRechargedExpensesUpdateOnRepo_(
  repo,
  { job, canonicalRef, invoiceData, matchedExclRecharged, matchType, parseMoneyLocal_, round2_, logs }
) {
  if (
    !((Number(invoiceData?.rechargedAmount) || 0) > 0.005) ||
    (!matchedExclRecharged && matchType !== "VariableRetainerAuto")
  ) {
    return "";
  }
  const curJobRech = round2_(parseMoneyLocal_(job.recharged_expenses));
  const totalCommittedRech = round2_(
    (repo.getInvoicesForJob(job.id) || []).reduce((sum, ji) => {
      if (ji?.is_placeholder || isPlaceholderInvoice(ji?.invoice_ref, ji?.status)) return sum;
      const v = parseMoneyLocal_(ji?.of_which_recharged);
      return Math.abs(v) > 0.005 ? sum + v : sum;
    }, 0)
  );
  if (totalCommittedRech <= curJobRech + 0.01) return "";
  const hasRechFormula = Boolean(
    String(
      job.field_formulas?.recharged_expenses ||
        job.custom_formulas?.["17"] ||
        job.custom_formulas?.["0:17"] ||
        job.semantic_formulas?.recharged_expenses ||
        ""
    )
      .trim()
      .startsWith("=")
  );
  if (hasRechFormula) {
    if (Array.isArray(logs)) {
      logs.push(
        `[Confirmed] Invoice ${canonicalRef}: Skipped updating Recharged expenses because formula is present.`
      );
    }
    return "";
  }
  job.recharged_expenses = totalCommittedRech;
  repo.syncJobRawScalars(job, { recharged_expenses: totalCommittedRech });
  repo.upsertJob("Confirmed", job);
  repo.markJobTabDirty("Confirmed");
  return ` (updated job recharged expenses: £${curJobRech.toFixed(2)} -> £${totalCommittedRech.toFixed(2)})`;
}
