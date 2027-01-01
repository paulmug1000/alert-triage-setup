/**
 * Pure, browser-safe helpers for recharged-expense invoice line netting,
 * missing-invoice triage match details, and 1-click quick-place payloads.
 */
import { parseMoney } from "./formatMoney.js";
import { isPlaceholderInvoice, parseSheetDate } from "./helpers.js";

const round2_ = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Computes the net selected recharged expense total (clamped to [0, |invoiceAmount|])
 * from invoice line items, properly netting negative recharged credit lines (e.g. BA
 * flight credit on a regular sales invoice) and preserving positive magnitude for
 * credit notes (matching PlaceInvoiceModal's input state convention).
 */
export function computeSelectedRechargedLinesTotal(lineItems, selectedIndices, invoiceAmount = 0, thousandsSeparator = undefined) {
  const items = Array.isArray(lineItems) ? lineItems : [];
  if (items.length === 0 || !selectedIndices) return 0;
  const indices = selectedIndices instanceof Set
    ? Array.from(selectedIndices)
    : (Array.isArray(selectedIndices) ? selectedIndices : []);
  if (indices.length === 0) return 0;

  let signedSum = 0;
  for (const idx of indices) {
    const li = items[idx];
    if (!li || typeof li !== "object") continue;
    const num = parseMoney(li.amountGbp ?? li.amount ?? li.a ?? 0, thousandsSeparator);
    if (Number.isFinite(num)) signedSum += num;
  }

  const parsedInvAmt = parseMoney(invoiceAmount, thousandsSeparator);
  const invAmtAbs = Math.abs(round2_(parsedInvAmt));
  const netMag = parsedInvAmt < -0.005 ? -signedSum : signedSum;
  return round2_(Math.min(Math.max(0, round2_(netMag)), invAmtAbs));
}

/**
 * Builds spreadsheet-free structured recharged/fee match details for missing-invoice
 * Triage options (`Tier 1` and `Tier 2`).
 */
export function buildMissingInvRechargedMatchDetails({
  job,
  targetSlot,
  invoiceAmtForMatch = 0,
  missingInvRecharged = 0,
  missingInvLineItems = [],
  isCn = false,
  daysToPayValue = 30,
  isMissingInvoiceExcluded = false,
  isRechargedFeeMatch = false,
  effectiveInvClient = "",
  feeOnlyAmt = null,
  thousandsSeparator = undefined,
}) {
  const curJobRech = round2_(job?.rechargedExpensesNum || 0);
  const targetInvRech = Math.abs(missingInvRecharged) > 0.005 ? round2_(isCn ? -Math.abs(missingInvRecharged) : missingInvRecharged) : 0;
  const otherNonAutoRechgd = round2_(
    (job?.slots || []).reduce((sum, s) => {
      if (!s) return sum;
      const isSameSlot =
        targetSlot &&
        Number(s.sheetRow) === Number(targetSlot.sheetRow) &&
        Number(s.slotNum) === Number(targetSlot.slotNum);
      if (isSameSlot || s.isAuto) return sum;
      const rVal = Number(s.ofWhichRechgd) || 0;
      return Math.abs(rVal) > 0.005 ? sum + rVal : sum;
    }, 0)
  );
  const newJobRech = round2_(otherNonAutoRechgd + targetInvRech);
  const willUpdateJobRecharged = targetInvRech > 0.005 && newJobRech > curJobRech + 0.01;
  const clientDiffers = Boolean(
    effectiveInvClient &&
    String(job?.client || "").trim().toLowerCase() !== String(effectiveInvClient).trim().toLowerCase()
  );

  const rawLines = Array.isArray(missingInvLineItems) ? missingInvLineItems : [];
  const nzLines = rawLines
    .map((li) => ({
      description: String(li?.description ?? li?.d ?? "").trim(),
      amount: round2_(parseMoney(li?.amountGbp ?? li?.amount ?? li?.a ?? 0, thousandsSeparator)),
      isRecharged: li?.isRecharged !== undefined
        ? Boolean(li.isRecharged)
        : Boolean(li?.r === 1 || li?.r === true || li?.r === "1"),
      accountName: String(li?.accountName ?? li?.an ?? "").trim(),
      accountCode: String(li?.accountCode ?? li?.ac ?? "").trim(),
    }))
    .filter((li) => Math.abs(li.amount) > 0.005);

  const rechargedLines = nzLines
    .filter((li) => li.isRecharged)
    .map((li) => ({
      description: li.description || "Recharged expense",
      amountGbp: li.amount,
      accountName: li.accountName,
      accountCode: li.accountCode,
    }));
  const feeLines = nzLines
    .filter((li) => !li.isRecharged)
    .map((li) => ({
      description: li.description || "Fee",
      amountGbp: li.amount,
      accountName: li.accountName,
      accountCode: li.accountCode,
    }));

  const curJobFee = round2_(job?.feeRevenueNum || 0);
  const curJobBillable = round2_(job?.revenueNum || curJobFee + curJobRech);
  const newJobBillable = round2_(curJobFee + (willUpdateJobRecharged ? newJobRech : curJobRech));
  const invTotalExclVat = round2_(invoiceAmtForMatch);
  const invFeeAmt = feeOnlyAmt !== null
    ? round2_(feeOnlyAmt)
    : round2_(isCn ? invTotalExclVat - targetInvRech : Math.max(0, invTotalExclVat - targetInvRech));
  const replacesPlaceholder = Boolean(
    targetSlot && (targetSlot.isManual || targetSlot.isAuto || targetSlot.isManualPlaceholder)
  );

  return {
    isFeeExclRechargedMatch: Boolean(isRechargedFeeMatch),
    invoiceTotalExclVat: invTotalExclVat,
    invoiceFeeAmount: invFeeAmt,
    invoiceRechargedAmount: targetInvRech,
    currentJobRecharged: curJobRech,
    newJobRecharged: willUpdateJobRecharged ? newJobRech : curJobRech,
    willUpdateJobRecharged,
    currentJobFeeRevenue: curJobFee,
    currentJobBillable: curJobBillable,
    newJobBillable,
    clientNameWillUpdate: clientDiffers,
    fromClientName: String(job?.client || "").trim(),
    toClientName: String(effectiveInvClient || "").trim(),
    replacesPlaceholder,
    missingInvoiceExcluded: Boolean(isMissingInvoiceExcluded),
    daysToPay:
      typeof daysToPayValue === "number" && Number.isFinite(daysToPayValue)
        ? daysToPayValue
        : String(daysToPayValue ?? "").trim() !== "" && Number.isFinite(Number(daysToPayValue))
          ? Number(daysToPayValue)
          : 30,
    rechargedLines,
    feeLines,
  };
}

/**
 * Builds the `POST /api/triage` (`update_invoice_slot`) payload for 1-click
 * missing-invoice placement with automatic job `recharged_expenses` update.
 */
export function buildQuickPlaceInvoicePayload({
  alert,
  jobRow,
  slotNum,
  slot,
  rowNum,
  createNewRow = false,
  option = null,
  targetClientId = "",
  tenantClientName = "",
  detectedRechargedAmount = 0,
  shouldExcludeSlotFn = null,
  thousandsSeparator = undefined,
}) {
  const invNo = alert?.summary?.invoiceNo || alert?.data?.accounting?.[5] || "";
  const amt = parseMoney(alert?.summary?.amount ?? alert?.data?.accounting?.[2] ?? 0, thousandsSeparator);
  const isCn = amt < -0.005 || Boolean(alert?.isCreditNote || alert?.summary?.isCreditNote);
  const signedRech = Math.abs(detectedRechargedAmount) > 0.005
    ? round2_(isCn ? -Math.abs(detectedRechargedAmount) : Math.abs(detectedRechargedAmount))
    : 0;
  const sentDate = alert?.summary?.sentDate || alert?.data?.accounting?.[6] || "";
  const datePaid = alert?.summary?.datePaid || alert?.data?.accounting?.[8] || "";
  const status = alert?.summary?.status || alert?.data?.accounting?.[9] || "Sent";
  const invoiceClient = String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim();
  const existingJobClient = String(jobRow?.client || "").trim();
  const clientDiffers = Boolean(invoiceClient && existingJobClient.toLowerCase() !== invoiceClient.toLowerCase());

  const rawDaysToPayOpt = option?.rechargedMatchDetails?.daysToPay;
  let computedDaysToPay = (rawDaysToPayOpt !== "" && rawDaysToPayOpt !== null && rawDaysToPayOpt !== undefined && Number.isFinite(Number(rawDaysToPayOpt))) ? Number(rawDaysToPayOpt) : 30;
  if (String(status).toLowerCase() === "paid" && sentDate && datePaid) {
    const sDt = parseSheetDate(sentDate);
    const pDt = parseSheetDate(datePaid);
    if (sDt && pDt) {
      const diff = Math.round((pDt.getTime() - sDt.getTime()) / 86400000);
      if (!Number.isNaN(diff) && diff >= 0 && diff <= 365) computedDaysToPay = diff;
    }
  }

  const isReplacingManualChosenSlot = Boolean(
    !createNewRow &&
    rowNum != null &&
    slotNum != null &&
    slot &&
    (slot._isBlankStatusRef || isPlaceholderInvoice(slot.ref, slot.status))
  );

  let otherNonAutoRechgd = 0;
  for (const r of Array.isArray(jobRow?.rows) ? jobRow.rows : []) {
    for (const sl of r.invoiceSlots || []) {
      const isTargetSlot = typeof shouldExcludeSlotFn === "function"
        ? shouldExcludeSlotFn({
            slot: sl,
            rowNum: r.rowNum,
            targetRowNum: rowNum,
            targetSlotNum: slotNum,
            createNewRow: Boolean(createNewRow),
            isMulti: false,
            isReplacingManualChosenSlot,
            targetSlotObj: slot,
            incomingInvoiceNos: invNo ? [invNo] : [],
          })
        : false;
      if (isTargetSlot) continue;
      const refStr = String(sl.ref || "").trim();
      const slAmt = parseMoney(sl.amount, thousandsSeparator);
      const slRech = parseMoney(sl.ofWhichRechgd, thousandsSeparator);
      const isAuto = refStr.toUpperCase().startsWith("PLACE-INV-");
      if (!isAuto && (refStr || Math.abs(slAmt) >= 0.005 || Math.abs(slRech) >= 0.005)) {
        otherNonAutoRechgd += slRech;
      }
    }
  }

  const jobRecharged = round2_(parseMoney(jobRow?.rows?.[0]?.rechargedExpenses ?? jobRow?.rechargedExpenses ?? 0, thousandsSeparator));
  const totalNonAutoRechgd = round2_(otherNonAutoRechgd + signedRech);
  const updateJobRecharged = !isCn && signedRech > 0.005 && totalNonAutoRechgd > jobRecharged + 0.01;

  return {
    invNo,
    updateJobRecharged,
    totalNonAutoRechgd,
    body: {
      action: "update_invoice_slot",
      fromTriage: true,
      ...(targetClientId ? { clientId: targetClientId } : {}),
      clientName: tenantClientName,
      tabName: "Confirmed",
      rowNum: rowNum || jobRow?.rowNum || jobRow?.rows?.[0]?.rowNum,
      slotNum,
      ...(jobRow?.jobUuid || jobRow?.rows?.[0]?.jobUuid ? { jobUuid: jobRow.jobUuid || jobRow.rows?.[0]?.jobUuid } : {}),
      ...(slot?.invoiceUuid ? { invoiceUuid: slot.invoiceUuid } : {}),
      createNewRow: Boolean(createNewRow),
      jobClient: clientDiffers ? invoiceClient : (existingJobClient || tenantClientName),
      jobName: jobRow?.jobName,
      updateClientName: clientDiffers,
      newClientName: clientDiffers ? invoiceClient : "",
      updateJobRecharged,
      ...(updateJobRecharged ? { newJobRecharged: totalNonAutoRechgd } : {}),
      invoice: {
        invoiceNo: invNo,
        amount: amt,
        sentDate: sentDate || "",
        daysToPay: computedDaysToPay,
        status: status || "Sent",
        ...(Math.abs(signedRech) > 0.005 ? { ofWhichRechgd: signedRech, costMonth: "" } : {}),
      },
    },
  };
}
