import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import InvoiceCostMonthControl from "./InvoiceCostMonthControl";
import { extractSplitMonths } from "../services/splitHelper";
import { isPlaceholderInvoice, isDraftInvoice, isVariableRetainerRow, evaluateInvoicePlacementDateMismatch, parseLocaleNumberInput } from "../utils/helpers";
import {
  toAssignmentMonthKey,
  shouldExcludeInvoiceSlotFromProjectedTotal,
  normalizeInvoiceRefKeyForMatch,
  computeSelectedRechargedLinesTotal,
} from "../utils/jobItemsHelpers";
import { resolveFixedRetainerPlacementPeriod } from "../utils/retainerPlacementPromptHelpers";

const parseMoney = (v, sep = ",") => {
  const n = parseLocaleNumberInput(v, sep);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fmtGBP = (n) => {
  const num = Number(n) || 0;
  const abs = Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return num < -0.004 ? `-£${abs}` : `£${abs}`;
};

/**
 * Unified invoice placement confirmation modal used across PMA > Alerts and PMA > Invoices.
 * Supports single or multiple invoices, synced line-item breakdown (info-only by default,
 * interactive when "Includes recharged expenses?" is checked), "of which recharged" + cost month
 * allocation, billable budget overrun prompts, and client/job name mismatch resolution.
 */
export default function PlaceInvoiceModal({
  isOpen,
  onClose,
  onConfirm,
  isSaving = false,
  error = "",
  job: rawJob,
  invoice,
  invoices = null,
  targetRowNum = null,
  targetSlotNum = null,
  slot = null,
  slotLabel = "",
  isRetainer = false,
  monthLabel = "",
  createNewRow = false,
  isAdmin = false,
  allowJobNameEdit = false,
  stageOnly = false,
  pipelinePromotion = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  zIndex = 10065,
  smartMatchingEnabled = true,
  initialRememberMapping = false,
}) {
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  const parseMoneyLocal = (v) => parseMoney(v, thousandsSeparator);
  const fmtGBP = (n) => {
    const num = Number(n) || 0;
    const abs = Math.abs(num).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return num < -0.004 ? `-${currencySymbol}${abs}` : `${currencySymbol}${abs}`;
  };
  const job = useMemo(() => {
    if (!rawJob) return rawJob;
    if (Array.isArray(rawJob.rows) && rawJob.rows.length > 0) return rawJob;
    const parentRowNum = Number(rawJob.rowNumber || rawJob.rowNum || 0) || 1;
    const rowsByNum = new Map();
    const ensureRow = (rn, isParent = false) => {
      if (!rowsByNum.has(rn)) {
        rowsByNum.set(rn, {
          rowNum: rn,
          isParent,
          client: rawJob.client || "",
          jobName: rawJob.jobName || "",
          projectCode: rawJob.projectCode || "",
          projectRetainer: rawJob.projectRetainer || "",
          isVariableRetainer: Boolean(rawJob.isVariableRetainer),
          revenue: rawJob.revenue ?? rawJob.revNum ?? 0,
          rechargedExpenses: rawJob.rechargedExpenses ?? 0,
          directCosts: rawJob.directCosts ?? rawJob.dcNum ?? 0,
          startDate: rawJob.startDate || "",
          endDate: rawJob.endDate || "",
          noEndDate: Boolean(rawJob.noEndDate),
          externalSheetLinks: rawJob.externalSheetLinks || undefined,
          invoiceSlots: [],
        });
      }
      return rowsByNum.get(rn);
    };
    ensureRow(parentRowNum, true);
    for (const crn of Array.isArray(rawJob.childRowNumbers) ? rawJob.childRowNumbers : []) {
      const n = Number(crn);
      if (n > 0) ensureRow(n, false);
    }
    for (const inv of Array.isArray(rawJob.invoices) ? rawJob.invoices : []) {
      if (!inv) continue;
      const rn = Number(inv.childRowNum || inv.rowNum || parentRowNum) || parentRowNum;
      const row = ensureRow(rn, rn === parentRowNum);
      row.invoiceSlots.push({
        slotNum: Number(inv.slotNum || inv.slotNumber || row.invoiceSlots.length + 1),
        amount: inv.amount ?? 0,
        ref: inv.ref || "",
        sentDate: inv.sendDate || inv.sentDate || "",
        daysToPay: inv.days ?? inv.daysToPay ?? "",
        status: inv.status || "",
        ofWhichRechgd: inv.ofWhichRechgd ?? "",
        costMonth: inv.costMonth || "",
      });
    }
    return {
      ...rawJob,
      rows: Array.from(rowsByNum.values()).sort((a, b) => a.rowNum - b.rowNum),
    };
  }, [rawJob]);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);
  const invoiceList = useMemo(
    () => (Array.isArray(invoices) && invoices.length > 0 ? invoices : invoice ? [invoice] : []),
    [invoices, invoice]
  );
  const incomingInvoiceNos = useMemo(
    () => invoiceList.map((inv) => inv?.invoiceNo || inv?.ref).filter(Boolean),
    [invoiceList]
  );
  const isMulti = invoiceList.length > 1;

  const getInvKey = (inv, idx) => `${String(inv?.invoiceNo || "").trim()}__${idx}`;

  const invoiceAmount = useMemo(
    () => round2(invoiceList.reduce((sum, inv) => sum + parseMoney(inv?.amount, thousandsSeparator), 0)),
    [invoiceList, thousandsSeparator]
  );

  const jobFeeRevenue = useMemo(
    () => round2(parseMoney(job?.rows?.[0]?.revenue ?? job?.revenue)),
    [job]
  );
  const jobRecharged = useMemo(
    () => round2(parseMoney(job?.rows?.[0]?.rechargedExpenses ?? job?.rechargedExpenses)),
    [job]
  );
  const jobBillable = useMemo(() => round2(jobFeeRevenue + jobRecharged), [jobFeeRevenue, jobRecharged]);

  const isReplacingManualChosenSlot = Boolean(
    !createNewRow &&
    targetRowNum != null &&
    targetSlotNum != null &&
    slot &&
    (slot._isBlankStatusRef || isPlaceholderInvoice(slot.ref, slot.status))
  );

  const { currentRealInvoiced, currentRealFeeInvoiced, otherNonAutoRechgd } = useMemo(() => {
    let realInv = 0;
    let realFee = 0;
    let otherRech = 0;
    const rows = Array.isArray(job?.rows) ? job.rows : [];
    for (const r of rows) {
      for (const sl of r.invoiceSlots || []) {
        const isTargetSlot = shouldExcludeInvoiceSlotFromProjectedTotal({
          slot: sl,
          rowNum: r.rowNum,
          targetRowNum,
          targetSlotNum,
          createNewRow,
          isMulti,
          isReplacingManualChosenSlot,
          targetSlotObj: slot,
          incomingInvoiceNos,
        });
        if (isTargetSlot) continue;

        const refStr = String(sl.ref || "").trim();
        const amt = parseMoney(sl.amount);
        const rech = parseMoney(sl.ofWhichRechgd);
        if (refStr && !isPlaceholderInvoice(refStr, sl.status) && !isDraftInvoice(refStr, sl.status)) {
          realInv += amt;
          realFee += amt < 0 ? round2(amt - rech) : Math.max(0, round2(amt - rech));
        }
        const isAuto = refStr.toUpperCase().startsWith("PLACE-INV-");
        if (!isAuto && (refStr || Math.abs(amt) >= 0.005 || Math.abs(rech) >= 0.005)) {
          otherRech += rech;
        }
      }
    }
    return {
      currentRealInvoiced: round2(realInv),
      currentRealFeeInvoiced: round2(realFee),
      otherNonAutoRechgd: round2(otherRech),
    };
  }, [job, isMulti, isReplacingManualChosenSlot, createNewRow, targetRowNum, targetSlotNum, slot, incomingInvoiceNos]);

  const unallocatedJobRecharged = useMemo(
    () => Math.max(0, round2(jobRecharged - otherNonAutoRechgd)),
    [jobRecharged, otherNonAutoRechgd]
  );

  const projectedTotalInvoiced = useMemo(
    () => round2(currentRealInvoiced + invoiceAmount),
    [currentRealInvoiced, invoiceAmount]
  );
  const initialExcessOverBillable = useMemo(
    () => round2(projectedTotalInvoiced - jobBillable),
    [projectedTotalInvoiced, jobBillable]
  );

  const sheetClientName = String(job?.client || "").trim();
  const mismatchInv = useMemo(
    () =>
      invoiceList.find((inv) => {
        const c = String(inv?.client || "").trim();
        return Boolean(sheetClientName && c && sheetClientName.toLowerCase() !== c.toLowerCase());
      }) || null,
    [invoiceList, sheetClientName]
  );
  const invoiceClientName = String(mismatchInv?.client || invoiceList[0]?.client || "").trim();
  const hasClientMismatch = Boolean(mismatchInv);

  const isVarRetainer = useMemo(() => {
    const parentRow = job?.rows?.[0] || null;
    return Boolean(
      job?.isVariableRetainer ||
      parentRow?.isVariableRetainer ||
      isVariableRetainerRow(parentRow || job)
    );
  }, [job]);

  const effectiveIsRetainer = useMemo(() => {
    const parentRow = job?.rows?.[0] || null;
    const typeStr = String(
      parentRow?.projectRetainer || job?.projectRetainer || job?.type || ""
    ).trim().toLowerCase();
    return Boolean(isRetainer || isVarRetainer || typeStr.includes("retainer"));
  }, [isRetainer, isVarRetainer, job]);

  const isFixedRetainer = useMemo(
    () => Boolean(effectiveIsRetainer && !isVarRetainer),
    [effectiveIsRetainer, isVarRetainer]
  );

  const extRevLink = job?.externalSheetLinks?.revenue || job?.rows?.[0]?.externalSheetLinks?.revenue || null;
  const hasExtRevLink = Boolean(extRevLink?.spreadsheetId);

  const dateMismatch = useMemo(
    () =>
      evaluateInvoicePlacementDateMismatch({
        invoiceList,
        job,
        isRetainer: effectiveIsRetainer,
        isVarRetainer,
      }),
    [invoiceList, job, effectiveIsRetainer, isVarRetainer]
  );

  const [perInvoiceRech, setPerInvoiceRech] = useState(() => ({}));
  const [excessChoice, setExcessChoice] = useState("increase_revenue");
  const [rechargedUpdateMode, setRechargedUpdateMode] = useState("increase_recharged");
  const [remainingExcessChoice, setRemainingExcessChoice] = useState("increase_revenue");
  const [varRetRevenueChoice, setVarRetRevenueChoice] = useState("update_to_invoiced");
  const [fixedRetRevenueChoice, setFixedRetRevenueChoice] = useState("this_month_only");
  const [creditRevenueChoice, setCreditRevenueChoice] = useState("reduce_revenue");
  const [fixedRetCreditChoice, setFixedRetCreditChoice] = useState("reduce_period_only");
  const [confirmDateMismatch, setConfirmDateMismatch] = useState(false);
  const [updateClientName, setUpdateClientName] = useState(hasClientMismatch);
  const [updateJobName, setUpdateJobName] = useState(false);
  const [newJobName, setNewJobName] = useState(String(job?.jobName || ""));
  const [crmOverrideConfirmed, setCrmOverrideConfirmed] = useState(false);
  const [crmOverrideNote, setCrmOverrideNote] = useState("");
  const [validationError, setValidationError] = useState("");
  const baselineRef = useRef("");

  const serializePlaceInvoiceState = (
    rechMap,
    exChoice,
    rechMode,
    remChoice,
    varChoice,
    fixedChoice,
    credChoice,
    dateMismatch,
    updClient,
    updJob,
    jobNm
  ) =>
    JSON.stringify({
      perInvoiceRech: Object.keys(rechMap || {})
        .sort()
        .map((k) => {
          const v = rechMap[k] || {};
          return [
            k,
            {
              selectedLineIndices: Array.from(v.selectedLineIndices || []).sort((a, b) => a - b),
              hasRechargedExpenses: Boolean(v.hasRechargedExpenses),
              ofWhichRechgd: String(v.ofWhichRechgd || ""),
              costMonth: String(v.costMonth || ""),
            },
          ];
        }),
      excessChoice: exChoice,
      rechargedUpdateMode: rechMode,
      remainingExcessChoice: remChoice,
      varRetRevenueChoice: varChoice,
      fixedRetRevenueChoice: fixedChoice,
      creditRevenueChoice: credChoice,
      confirmDateMismatch: Boolean(dateMismatch),
      updateClientName: Boolean(updClient),
      updateJobName: Boolean(updJob),
      newJobName: String(jobNm || ""),
    });

  const [rememberMapping, setRememberMapping] = useState(Boolean(initialRememberMapping));
  useEffect(() => {
    if (isOpen) setRememberMapping(Boolean(initialRememberMapping));
  }, [isOpen, initialRememberMapping]);

  const invoiceInitKey = useMemo(
    () => invoiceList.map((inv, idx) => `${inv?.invoiceNo || ""}:${inv?.amount || ""}:${idx}`).join("|"),
    [invoiceList]
  );

  useEffect(() => {
    if (!isOpen) return;
    const initMap = {};
    invoiceList.forEach((inv, idx) => {
      const key = getInvKey(inv, idx);
      const invLineItems = Array.isArray(inv?.lineItems) ? inv.lineItems : [];
      const invAmt = round2(parseMoneyLocal(inv?.amount));
      const invAmtAbs = Math.abs(invAmt);
      const invDetected = round2(parseMoneyLocal(inv?.detectedRechargedAmount ?? inv?.rechargedAmount));
      const invDetectedAbs = Math.abs(invDetected);
      const initSet = new Set();
      invLineItems.forEach((li, liIdx) => {
        if (li.isRecharged) {
          initSet.add(liIdx);
        }
      });
      const lineSum = initSet.size > 0
        ? computeSelectedRechargedLinesTotal(invLineItems, initSet, invAmt)
        : 0;
      const rawInitRech =
        initSet.size > 0
          ? lineSum
          : invDetectedAbs > 0
            ? Math.min(invDetectedAbs, invAmtAbs)
            : 0;
      const initRech = round2(rawInitRech);
      initMap[key] = {
        selectedLineIndices: initSet,
        hasRechargedExpenses: initRech > 0.005,
        ofWhichRechgd: initRech > 0.005 ? initRech.toFixed(2) : "",
        costMonth: "",
      };
    });

    const initNewJobName = String(invoiceList[0]?.job || job?.jobName || "");
    setPerInvoiceRech(initMap);
    setExcessChoice("increase_revenue");
    setRechargedUpdateMode("increase_recharged");
    setRemainingExcessChoice("increase_revenue");
    setVarRetRevenueChoice("update_to_invoiced");
    setFixedRetRevenueChoice("this_month_only");
    setCreditRevenueChoice("reduce_revenue");
    setFixedRetCreditChoice("reduce_period_only");
    setConfirmDateMismatch(false);
    setUpdateClientName(hasClientMismatch);
    setUpdateJobName(false);
    setNewJobName(initNewJobName);
    setCrmOverrideConfirmed(false);
    setCrmOverrideNote("");
    setValidationError("");
    baselineRef.current = serializePlaceInvoiceState(
      initMap,
      "increase_revenue",
      "increase_recharged",
      "increase_revenue",
      "update_to_invoiced",
      "this_month_only",
      "reduce_revenue",
      false,
      hasClientMismatch,
      false,
      initNewJobName
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, invoiceInitKey, job?.jobName, job?.client, hasClientMismatch]);

  useModalEscape(Boolean(isOpen && job && invoiceList.length > 0), () => onClose?.(), {
    isSaving: Boolean(isSaving),
    hasUnsavedChanges: () =>
      Boolean(baselineRef.current) &&
      serializePlaceInvoiceState(
        perInvoiceRech,
        excessChoice,
        rechargedUpdateMode,
        remainingExcessChoice,
        varRetRevenueChoice,
        fixedRetRevenueChoice,
        creditRevenueChoice,
        confirmDateMismatch,
        updateClientName,
        updateJobName,
        newJobName
      ) !== baselineRef.current,
  });

  const fixedTargetPeriod = useMemo(
    () =>
      isFixedRetainer && job && invoiceList.length > 0
        ? resolveFixedRetainerPlacementPeriod({
            job,
            itemType: "invoice",
            targetRowNum,
            targetSlotNum,
            replacePlaceholderSlot: slot,
            itemMonthKeys: invoiceList
              .map((inv) => toAssignmentMonthKey(inv?.sentDate || inv?.sendDate))
              .filter(Boolean),
            monthLabelHint: monthLabel || slotLabel,
            thousandsSeparator,
            incomingRefs: incomingInvoiceNos,
          })
        : null,
    [isFixedRetainer, job, targetRowNum, targetSlotNum, slot, invoiceList, incomingInvoiceNos, monthLabel, slotLabel, thousandsSeparator]
  );

  if (!isOpen || !job || invoiceList.length === 0) return null;

  const getInvState = (inv, idx) => {
    const key = getInvKey(inv, idx);
    return (
      perInvoiceRech[key] || {
        selectedLineIndices: new Set(),
        hasRechargedExpenses: false,
        ofWhichRechgd: "",
        costMonth: "",
      }
    );
  };

  const updateInvState = (inv, idx, updater) => {
    const key = getInvKey(inv, idx);
    setPerInvoiceRech((prev) => {
      const current = prev[key] || {
        selectedLineIndices: new Set(),
        hasRechargedExpenses: false,
        ofWhichRechgd: "",
        costMonth: "",
      };
      const nextVal = typeof updater === "function" ? updater(current) : { ...current, ...updater };
      return { ...prev, [key]: nextVal };
    });
  };

  const getInvSignedRecharged_ = (inv, st) => {
    if (!st.hasRechargedExpenses) return 0;
    const invAmt = round2(parseMoneyLocal(inv?.amount));
    const raw = round2(parseMoneyLocal(st.ofWhichRechgd));
    if (invAmt < -0.005) return raw === 0 ? 0 : -Math.abs(raw);
    return Math.max(0, raw);
  };

  const ofWhichNum = round2(
    invoiceList.reduce((sum, inv, idx) => sum + getInvSignedRecharged_(inv, getInvState(inv, idx)), 0)
  );
  const totalNonAutoRechgd = round2(otherNonAutoRechgd + ofWhichNum);
  const rechargedNeedsIncrease = ofWhichNum > 0.005 && totalNonAutoRechgd > jobRecharged + 0.01;
  const deltaRech = round2(totalNonAutoRechgd - jobRecharged);

  const canReclassifyFee =
    !isFixedRetainer &&
    rechargedNeedsIncrease &&
    deltaRech > 0.005 &&
    jobFeeRevenue >= deltaRech &&
    projectedTotalInvoiced <= jobBillable + 0.01;

  const effectiveJobFee =
    rechargedNeedsIncrease && rechargedUpdateMode === "reclassify_fee" && canReclassifyFee
      ? round2(jobFeeRevenue - deltaRech)
      : jobFeeRevenue;
  const effectiveJobRecharged =
    rechargedNeedsIncrease && rechargedUpdateMode !== "keep_recharged"
      ? totalNonAutoRechgd
      : jobRecharged;
  const effectiveBillable = round2(effectiveJobFee + effectiveJobRecharged);

  const isCreditNote = Boolean(
    invoiceList.some(
      (inv) =>
        inv?.isCreditNote ||
        String(inv?.invoiceType || "").toUpperCase() === "ACCRECCREDIT" ||
        String(inv?.invoiceType || "").toUpperCase() === "CREDITMEMO" ||
        Number(inv?.amount) < -0.005
    )
  );
  const incomingFeeTotal = isCreditNote && invoiceAmount < -0.005
    ? round2(invoiceAmount - ofWhichNum)
    : Math.max(0, round2(invoiceAmount - ofWhichNum));
  const projectedFeeTotal = round2(currentRealFeeInvoiced + incomingFeeTotal);

  const showVarRetRevenuePrompt = Boolean(
    isVarRetainer &&
    projectedFeeTotal > 0.005 &&
    Math.abs(projectedFeeTotal - effectiveJobFee) > 0.01
  );
  const varRetFeeDelta = round2(projectedFeeTotal - effectiveJobFee);

  const expectedPeriodFee =
    fixedTargetPeriod && !fixedTargetPeriod.spansMultiplePeriods
      ? fixedTargetPeriod.expectedPeriodAmount
      : jobFeeRevenue;
  const projectedPeriodFee =
    fixedTargetPeriod && !fixedTargetPeriod.spansMultiplePeriods
      ? round2(fixedTargetPeriod.existingCommittedAmount + incomingFeeTotal)
      : incomingFeeTotal;
  const fixedRetFeeDelta = round2(projectedPeriodFee - expectedPeriodFee);
  const impliedMonthlyRate =
    fixedTargetPeriod && !fixedTargetPeriod.spansMultiplePeriods
      ? round2(projectedPeriodFee / Math.max(1, fixedTargetPeriod.intervalMonths || 1))
      : projectedPeriodFee;
  const showFixedRetRevenuePrompt = Boolean(
    isFixedRetainer &&
    !isCreditNote &&
    fixedTargetPeriod &&
    !fixedTargetPeriod.spansMultiplePeriods &&
    projectedPeriodFee > 0.005 &&
    Math.abs(fixedRetFeeDelta) > 0.01
  );
  const showFixedRetCreditPrompt = Boolean(
    isCreditNote &&
    invoiceAmount < -0.005 &&
    isFixedRetainer &&
    fixedTargetPeriod &&
    !fixedTargetPeriod.spansMultiplePeriods
  );
  const creditAdjustedPeriodFee = showFixedRetCreditPrompt
    ? Math.max(0, round2(fixedTargetPeriod.existingCommittedAmount > 0.005 ? projectedPeriodFee : expectedPeriodFee + incomingFeeTotal))
    : 0;

  const hasInitialExcessWithoutRecharged =
    !isFixedRetainer &&
    !showVarRetRevenuePrompt &&
    !isCreditNote &&
    ofWhichNum <= 0.005 && jobBillable > 0 && projectedTotalInvoiced > jobBillable + 0.01;
  const hasRemainingExcessWithRecharged =
    !isFixedRetainer &&
    !showVarRetRevenuePrompt &&
    !isCreditNote &&
    ofWhichNum > 0.005 && jobBillable > 0 && projectedTotalInvoiced > effectiveBillable + 0.01;
  const remainingExcessAmt = Math.max(0, round2(projectedTotalInvoiced - effectiveBillable));
  const newFeeAfterRemainingExcess = round2(effectiveJobFee + remainingExcessAmt);

  const handleToggleLineItem = (inv, invIdx, lineIdx) => {
    const invLineItems = Array.isArray(inv?.lineItems) ? inv.lineItems : [];
    const invAmt = round2(parseMoneyLocal(inv?.amount));
    updateInvState(inv, invIdx, (cur) => {
      if (!cur.hasRechargedExpenses) return cur;
      const nextSet = new Set(cur.selectedLineIndices);
      if (nextSet.has(lineIdx)) nextSet.delete(lineIdx);
      else nextSet.add(lineIdx);

      const clamped = computeSelectedRechargedLinesTotal(invLineItems, nextSet, invAmt);
      return {
        ...cur,
        selectedLineIndices: nextSet,
        ofWhichRechgd: clamped > 0.005 ? clamped.toFixed(2) : "",
      };
    });
    setValidationError("");
  };

  const handleSelectTreatExcessAsRecharged = (customExcess = null) => {
    if (isMulti) return;
    const primaryInv = invoiceList[0];
    const primaryAmt = round2(parseMoney(primaryInv?.amount));
    const baseExcess = customExcess !== null && Number.isFinite(Number(customExcess))
      ? Number(customExcess)
      : initialExcessOverBillable;
    const excess = Math.min(Math.max(0, round2(baseExcess)), primaryAmt);
    setExcessChoice("treat_as_recharged");
    updateInvState(primaryInv, 0, (cur) => ({
      ...cur,
      hasRechargedExpenses: excess > 0.005,
      ofWhichRechgd: excess > 0.005 ? excess.toFixed(2) : "",
    }));
    setRechargedUpdateMode("increase_recharged");
    setValidationError("");
  };

  const handleConfirmClick = () => {
    setValidationError("");

    for (let idx = 0; idx < invoiceList.length; idx++) {
      const inv = invoiceList[idx];
      const st = getInvState(inv, idx);
      const invAmt = round2(parseMoney(inv?.amount));
      const invRechNum = getInvSignedRecharged_(inv, st);
      const label = inv?.invoiceNo ? `#${inv.invoiceNo}` : `invoice ${idx + 1}`;

      if (invAmt < -0.005) {
        if (Math.abs(invRechNum) > Math.abs(invAmt) + 0.01) {
          setValidationError(`Of which recharged for ${label} (${fmtGBP(invRechNum)}) cannot exceed the credit note amount (${fmtGBP(invAmt)}).`);
          return;
        }
      } else if (invRechNum > invAmt + 0.01) {
        setValidationError(`Of which recharged for ${label} (${fmtGBP(invRechNum)}) cannot exceed the invoice amount (${fmtGBP(invAmt)}).`);
        return;
      }

      if (Math.abs(invRechNum) > 0.005 && String(st.costMonth || "").trim().toLowerCase().startsWith("[split]")) {
        const entries = extractSplitMonths(st.costMonth);
        const splitSum = entries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
        if (Math.abs(splitSum - Math.abs(invRechNum)) > 0.02) {
          setValidationError(`Split cost months for ${label} (${fmtGBP(splitSum)}) must equal the invoice recharged amount (${fmtGBP(Math.abs(invRechNum))}).`);
          return;
        }
      }
    }

    if (dateMismatch?.requireAck && !confirmDateMismatch) {
      setValidationError("Please confirm that you want to place this invoice despite the date mismatch.");
      return;
    }

    if (pipelinePromotion?.blockedByCrmPermissions) {
      setValidationError(
        `This deal is managed by ${pipelinePromotion.crmDisplayName || "your CRM"}. Only users with CRM override permission can promote it in Pulse.`
      );
      return;
    }

    if (pipelinePromotion?.requiresCrmOverride && !crmOverrideConfirmed) {
      setValidationError(
        `Please confirm overriding the ${pipelinePromotion.crmDisplayName || "CRM"} pipeline stage to promote this job.`
      );
      return;
    }

    if (allowJobNameEdit && updateJobName && !String(newJobName || "").trim()) {
      setValidationError("Please enter a job name or untick the option to update it.");
      return;
    }

    let updateJobRecharged = false;
    let newJobRecharged = undefined;
    let updateJobRevenue = false;
    let newJobRevenue = undefined;
    let keepJobRevenue = false;
    let unlinkExternalRevenue = false;

    if (ofWhichNum > 0.005 && rechargedNeedsIncrease && rechargedUpdateMode !== "keep_recharged") {
      updateJobRecharged = true;
      newJobRecharged = totalNonAutoRechgd;
    }

    if (showFixedRetRevenuePrompt) {
      keepJobRevenue = true;
    } else if (showFixedRetCreditPrompt) {
      if (ofWhichNum < -0.005 && fixedRetCreditChoice === "reduce_ongoing_monthly") {
        updateJobRecharged = true;
        newJobRecharged = Math.max(0, round2(jobRecharged + ofWhichNum));
      } else if (ofWhichNum < -0.005 && fixedRetCreditChoice === "reduce_period_only") {
        updateJobRecharged = true;
        newJobRecharged = Math.max(0, round2(jobRecharged + ofWhichNum));
      }
      if (fixedRetCreditChoice === "reduce_ongoing_monthly") {
        const feeReduction = round2(invoiceAmount - ofWhichNum);
        const targetFee = Math.max(0, round2(jobFeeRevenue + feeReduction));
        const targetRecharged = updateJobRecharged ? newJobRecharged : effectiveJobRecharged;
        updateJobRevenue = true;
        newJobRevenue = round2(targetFee + targetRecharged);
      } else {
        keepJobRevenue = true;
      }
    } else if (showVarRetRevenuePrompt) {
      if (varRetRevenueChoice === "update_to_invoiced") {
        updateJobRevenue = true;
        newJobRevenue = round2(projectedFeeTotal + effectiveJobRecharged);
        unlinkExternalRevenue = hasExtRevLink;
      } else if (varRetRevenueChoice === "keep_unchanged") {
        keepJobRevenue = true;
      }
    } else if (isCreditNote && invoiceAmount < -0.005) {
      if (creditRevenueChoice === "reduce_revenue") {
        if (ofWhichNum < -0.005) {
          updateJobRecharged = true;
          newJobRecharged = Math.max(0, round2(jobRecharged + ofWhichNum));
        }
        const feeReduction = round2(invoiceAmount - ofWhichNum);
        const targetFee = Math.max(0, round2(jobFeeRevenue + feeReduction));
        const targetRecharged = updateJobRecharged ? newJobRecharged : effectiveJobRecharged;
        updateJobRevenue = true;
        newJobRevenue = round2(targetFee + targetRecharged);
      } else {
        keepJobRevenue = true;
      }
    } else if (ofWhichNum <= 0.005) {
      if (hasInitialExcessWithoutRecharged && excessChoice === "increase_revenue") {
        updateJobRevenue = true;
        newJobRevenue = projectedTotalInvoiced;
      }
    } else {
      let targetFee = jobFeeRevenue;
      let feeChanged = false;
      if (hasRemainingExcessWithRecharged && remainingExcessChoice === "increase_revenue") {
        targetFee = newFeeAfterRemainingExcess;
        feeChanged = true;
      } else if (rechargedNeedsIncrease && rechargedUpdateMode === "reclassify_fee" && canReclassifyFee) {
        targetFee = effectiveJobFee;
        feeChanged = true;
      }

      if (feeChanged) {
        updateJobRevenue = true;
        // Backend handlers subtract Col R (rechargedExp) from newJobRevenue before writing pure fee revenue
        newJobRevenue = round2(targetFee + effectiveJobRecharged);
      }
    }

    const invoiceConfigs = invoiceList.map((inv, idx) => {
      const st = getInvState(inv, idx);
      const invRechNum = getInvSignedRecharged_(inv, st);
      return {
        invoiceNo: inv?.invoiceNo || "",
        ofWhichRechgd: Math.abs(invRechNum) > 0.005 ? invRechNum : "",
        costMonth: Math.abs(invRechNum) > 0.005 ? String(st.costMonth || "").trim() : "",
      };
    });

    const primaryConfig = invoiceConfigs[0] || { ofWhichRechgd: "", costMonth: "" };

    onConfirm?.({
      ofWhichRechgd: primaryConfig.ofWhichRechgd,
      costMonth: primaryConfig.costMonth,
      invoiceConfigs,
      updateJobRecharged,
      newJobRecharged,
      updateJobRevenue,
      newJobRevenue,
      keepJobRevenue,
      unlinkExternalRevenue,
      ...(showFixedRetRevenuePrompt && fixedTargetPeriod
        ? {
            retainerFeeMode: fixedRetRevenueChoice,
            ...(fixedRetRevenueChoice === "this_month_only"
              ? {
                  newPeriodRevenue: Math.max(0, round2(projectedPeriodFee)),
                  retainerPeriodIndex: fixedTargetPeriod.periodIndex,
                  retainerRowOffset: fixedTargetPeriod.rowOffset,
                  retainerPeriodYm: fixedTargetPeriod.periodYm,
                  retainerPeriodId: fixedTargetPeriod.retainerPeriodId || null,
                }
              : {}),
            ...(fixedRetRevenueChoice === "from_month_onward" &&
            !stageOnly &&
            !pipelinePromotion &&
            fixedTargetPeriod.periodYm &&
            impliedMonthlyRate > 0.005
              ? {
                  newRetainerMonthlyFee: impliedMonthlyRate,
                  retainerPeriodIndex: fixedTargetPeriod.periodIndex,
                  retainerRowOffset: fixedTargetPeriod.rowOffset,
                  retainerPeriodYm: fixedTargetPeriod.periodYm,
                  retainerPeriodId: fixedTargetPeriod.retainerPeriodId || null,
                }
              : {}),
          }
        : {}),
      ...(showFixedRetCreditPrompt && fixedTargetPeriod
        ? {
            retainerFeeMode:
              fixedRetCreditChoice === "reduce_period_only"
                ? "this_month_only"
                : fixedRetCreditChoice === "keep_period_fee"
                  ? "keep_expected_period_fee"
                  : "reduce_ongoing_monthly",
            ...(fixedRetCreditChoice === "reduce_period_only"
              ? {
                  newPeriodRevenue: creditAdjustedPeriodFee,
                  retainerPeriodIndex: fixedTargetPeriod.periodIndex,
                  retainerRowOffset: fixedTargetPeriod.rowOffset,
                  retainerPeriodYm: fixedTargetPeriod.periodYm,
                  retainerPeriodId: fixedTargetPeriod.retainerPeriodId || null,
                }
              : {}),
          }
        : {}),
      updateClientName: Boolean(hasClientMismatch && updateClientName),
      newClientName: hasClientMismatch && updateClientName ? invoiceClientName : undefined,
      updateJobName: Boolean(allowJobNameEdit && updateJobName && String(newJobName || "").trim()),
      newJobName: allowJobNameEdit && updateJobName ? String(newJobName || "").trim() : undefined,
      ...(pipelinePromotion
        ? {
            crmOverride: Boolean(pipelinePromotion.requiresCrmOverride && crmOverrideConfirmed),
            crmOverrideNote: String(crmOverrideNote || "").trim(),
          }
        : {}),
      rememberMapping: Boolean(rememberMapping),
    });
  };

  const displayTargetMonth =
    effectiveIsRetainer &&
    (monthLabel || slotLabel) &&
    !isPlaceholderInvoice(monthLabel || slotLabel) &&
    !String(monthLabel || slotLabel).toLowerCase().includes("invoice") &&
    !String(monthLabel || slotLabel).toLowerCase().includes("entry") &&
    !String(monthLabel || slotLabel).toLowerCase().includes("placeholder")
      ? monthLabel || slotLabel
      : "";

  const isBlankStatusForecastRef = Boolean(
    slot &&
    slot.ref &&
    !isPlaceholderInvoice(slot.ref, slot.status) &&
    !String(slot.status || "").trim()
  );
  const incomingNormSet = new Set(incomingInvoiceNos.map(normalizeInvoiceRefKeyForMatch).filter(Boolean));
  const isReplacingRealSlot = Boolean(
    slot &&
      (slot.ref || (slot.amount && parseMoney(slot.amount) > 0)) &&
      !isPlaceholderInvoice(slot.ref, slot.status) &&
      (!isMulti || isReplacingManualChosenSlot) &&
      (slot._isBlankStatusRef ||
        !String(slot.status || "").trim() ||
        incomingNormSet.has(normalizeInvoiceRefKeyForMatch(slot.ref)))
  );

  const displayedError = validationError || error;

  const renderInvoiceRechargedSection = (inv, invIdx, showTopSummary = false) => {
    const invLineItems = Array.isArray(inv?.lineItems) ? inv.lineItems : [];
    const invAmt = round2(parseMoneyLocal(inv?.amount));
    const invAmtAbs = Math.abs(invAmt);
    const invDetectedRech = round2(parseMoneyLocal(inv?.detectedRechargedAmount ?? inv?.rechargedAmount));
    const invDetectedRechAbs = Math.abs(invDetectedRech);
    const st = getInvState(inv, invIdx);
    const invOfWhichNum = st.hasRechargedExpenses ? Math.abs(round2(parseMoneyLocal(st.ofWhichRechgd))) : 0;
    const allocatedElsewhere = invoiceList.reduce((sum, otherInv, oIdx) => {
      if (oIdx === invIdx) return sum;
      const oSt = getInvState(otherInv, oIdx);
      return sum + (oSt.hasRechargedExpenses ? Math.abs(round2(parseMoneyLocal(oSt.ofWhichRechgd))) : 0);
    }, 0);
    const remainingUnallocatedForThisInv = Math.max(0, round2(unallocatedJobRecharged - allocatedElsewhere));

    return (
      <div
        key={getInvKey(inv, invIdx)}
        style={
          showTopSummary
            ? {
                border: "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "10px 12px",
                background: "#ffffff",
              }
            : undefined
        }
      >
        {showTopSummary && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px", flexWrap: "wrap" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#0f172a" }}>
              <strong>#{inv.invoiceNo || "N/A"}</strong>
              {inv.sentDate && <span style={{ color: "#64748b", marginLeft: "6px" }}>· {inv.sentDate}</span>}
              {inv.status && <span style={{ color: "#64748b", marginLeft: "6px" }}>· {inv.status}</span>}
            </div>
            <strong style={{ fontSize: "var(--pma-text-base, 13px)", color: "#16a34a" }}>{fmtGBP(invAmt)}</strong>
          </div>
        )}

        {/* Synced invoice line items (info-only by default; checkboxes revealed when "Includes recharged expenses?" is checked) */}
        {invLineItems.length > 0 && (
          <div style={{ background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "10px 12px", marginBottom: showTopSummary ? "8px" : "14px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", gap: "8px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0f172a" }}>
                {st.hasRechargedExpenses
                  ? "Invoice line items (tick any recharged expenses)"
                  : "Invoice line items"}
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", whiteSpace: "nowrap" }}>
                {invLineItems.length} {invLineItems.length === 1 ? "line" : "lines"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "170px", overflowY: "auto" }}>
              {invLineItems.map((li, liIdx) => {
                const isChecked = st.hasRechargedExpenses && st.selectedLineIndices.has(liIdx);
                const matchesExcess =
                  !isMulti &&
                  !li.isRecharged &&
                  initialExcessOverBillable > 0.01 &&
                  Math.abs((Number(li.amountGbp) || 0) - initialExcessOverBillable) <= 0.02;

                const rowContent = (
                  <>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "8px", minWidth: 0 }}>
                      {st.hasRechargedExpenses && (
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => handleToggleLineItem(inv, invIdx, liIdx)}
                          style={{ marginTop: "2px", accentColor: "#2563eb", cursor: "pointer" }}
                        />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>
                          {li.description || "(No description)"}
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "2px", alignItems: "center" }}>
                          {(li.accountName || li.accountCode) && (
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                              {li.accountCode ? `${li.accountCode} · ` : ""}{li.accountName}
                            </span>
                          )}
                          {st.hasRechargedExpenses && li.isRecharged && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "600", background: "#dbeafe", color: "#1d4ed8", padding: "1px 6px", borderRadius: "10px" }}>
                              Auto-detected
                            </span>
                          )}
                          {matchesExcess && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "600", background: "#fef3c7", color: "#92400e", padding: "1px 6px", borderRadius: "10px" }}>
                              Matches excess
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <strong style={{ color: "#0f172a", whiteSpace: "nowrap" }}>
                      {fmtGBP(li.amountGbp)}
                    </strong>
                  </>
                );

                const commonStyle = {
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "10px",
                  padding: "6px 8px",
                  borderRadius: "6px",
                  background: isChecked ? "#eff6ff" : "#ffffff",
                  border: `1px solid ${isChecked ? "#93c5fd" : matchesExcess ? "#fcd34d" : "#e2e8f0"}`,
                  fontSize: "var(--pma-text-sm, 12px)",
                };

                if (!st.hasRechargedExpenses) {
                  return (
                    <div key={liIdx} style={{ ...commonStyle, cursor: "default" }}>
                      {rowContent}
                    </div>
                  );
                }

                return (
                  <label key={liIdx} style={{ ...commonStyle, cursor: "pointer" }}>
                    {rowContent}
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {/* Recharged expenses toggle & amount */}
        <div style={{ background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "10px 12px", marginBottom: showTopSummary ? 0 : "14px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={st.hasRechargedExpenses}
                onChange={(e) => {
                  const checked = e.target.checked;
                  updateInvState(inv, invIdx, (cur) => {
                    if (!checked) {
                      return {
                        selectedLineIndices: new Set(),
                        hasRechargedExpenses: false,
                        ofWhichRechgd: "",
                        costMonth: "",
                      };
                    }
                    const nextRech = !cur.ofWhichRechgd && invDetectedRechAbs > 0
                      ? Math.min(invDetectedRechAbs, invAmtAbs).toFixed(2)
                      : cur.ofWhichRechgd;
                    return {
                      ...cur,
                      hasRechargedExpenses: true,
                      ofWhichRechgd: nextRech,
                    };
                  });
                  if (!checked && excessChoice === "treat_as_recharged") {
                    setExcessChoice("increase_revenue");
                  }
                  setValidationError("");
                }}
                style={{ accentColor: "#2563eb", cursor: "pointer" }}
              />
              <span>Includes recharged expenses?</span>
            </label>

            {!st.hasRechargedExpenses && remainingUnallocatedForThisInv > 0.01 && invAmt > 0.005 && (
              <button
                type="button"
                onClick={() => {
                  const fill = Math.min(remainingUnallocatedForThisInv, invAmt);
                  updateInvState(inv, invIdx, (cur) => ({
                    ...cur,
                    hasRechargedExpenses: true,
                    ofWhichRechgd: fill.toFixed(2),
                  }));
                  setValidationError("");
                }}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                  padding: "3px 8px",
                  borderRadius: "6px",
                  border: "1px solid #93c5fd",
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  cursor: "pointer",
                }}
              >
                Allocate {fmtGBP(Math.min(remainingUnallocatedForThisInv, invAmt))} unallocated job recharged
              </button>
            )}
          </div>

          {st.hasRechargedExpenses && (
            <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                  Of which recharged (excl. VAT{isAdmin ? ", col R & invoice" : ""})
                </label>
                <input
                  className="pma-place-modal-input"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={st.ofWhichRechgd}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    updateInvState(inv, invIdx, (cur) => ({ ...cur, ofWhichRechgd: nextVal }));
                    setValidationError("");
                  }}
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-input, 13px)",
                    boxSizing: "border-box",
                    backgroundColor: "#ffffff",
                  }}
                />
              </div>

              {invOfWhichNum > 0.005 && (
                <InvoiceCostMonthControl
                  value={st.costMonth}
                  onChange={(nextCm) => updateInvState(inv, invIdx, (cur) => ({ ...cur, costMonth: nextCm }))}
                  totalAmount={invOfWhichNum}
                  invoiceSentDate={inv.sentDate || ""}
                  jobStartDate={job?.rows?.[0]?.startDate || job?.startDate || ""}
                  currencySymbol={currencySymbol}
                  compact={true}
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const primaryInv = invoiceList[0];

  const modalContent = (
    <div
      className="pma-place-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isMulti ? `Place ${invoiceList.length} invoices on job` : "Place invoice on job"}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex,
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isSaving) onClose?.();
        }}
        style={{
          position: "absolute",
          inset: 0,
          backgroundColor: "rgba(15, 23, 42, 0.52)",
          zIndex: 0,
        }}
      />
      <style>{`
        @media (max-width: 768px) {
          .pma-place-modal-card {
            width: 100% !important;
            height: 100% !important;
            max-height: 100% !important;
          }
        }
      `}</style>
      <div
        className="pma-place-modal-card"
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : (isMulti ? "min(94vw, 620px)" : "min(94vw, 560px)"),
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(90dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 25px 60px rgba(0,0,0,0.3)",
          border: "1px solid #e2e8f0",
          boxSizing: "border-box",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px", borderBottom: "1px solid #f1f5f9", flexShrink: 0 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0f172a" }}>
              {isMulti ? `Place ${invoiceList.length} invoices on job` : "Place invoice on job"}
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "var(--pma-text-base, 13px)", color: "#64748b" }}>
              Confirm placement details and any revenue or recharged expense updates.
            </p>
          </div>
          <button
            type="button"
            onClick={() => !isSaving && onClose?.()}
            disabled={isSaving}
            style={{ background: "none", border: "none", fontSize: "22px", lineHeight: 1, cursor: isSaving ? "default" : "pointer", color: "#94a3b8" }}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            overscrollBehavior: "contain",
          }}
        >

        {/* Target job + invoice summary */}
        {pipelinePromotion && (
          <div style={{
            background: pipelinePromotion.blockedByCrmPermissions ? "#fef2f2" : "#fffbeb",
            border: `1px solid ${pipelinePromotion.blockedByCrmPermissions ? "#fecaca" : "#fcd34d"}`,
            borderRadius: "8px",
            padding: "11px 14px",
            marginBottom: "14px",
            fontSize: "var(--pma-text-sm, 12.5px)",
            color: pipelinePromotion.blockedByCrmPermissions ? "#991b1b" : "#92400e",
          }}>
            <div style={{ fontWeight: "700", marginBottom: "4px" }}>
              Confirm pipeline job
            </div>
            <div style={{ lineHeight: 1.45 }}>
              Confirming this allocation will promote <strong>&ldquo;{pipelinePromotion.jobName || job.jobName}&rdquo;</strong> from pipeline to confirmed jobs (100% likelihood).
            </div>
            {pipelinePromotion.blockedByCrmPermissions && (
              <div style={{ marginTop: "8px", fontWeight: "600", color: "#b91c1c" }}>
                This deal is managed by {pipelinePromotion.crmDisplayName || "CRM"}. Only users with CRM override permission can promote it in Pulse.
              </div>
            )}
            {pipelinePromotion.requiresCrmOverride && !pipelinePromotion.blockedByCrmPermissions && (
              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #fde68a" }}>
                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", fontWeight: "600", color: "#78350f" }}>
                  <input
                    type="checkbox"
                    checked={crmOverrideConfirmed}
                    onChange={(e) => {
                      setCrmOverrideConfirmed(e.target.checked);
                      setValidationError("");
                    }}
                    style={{ marginTop: "2px", accentColor: "#d97706", cursor: "pointer" }}
                  />
                  <span>Override {pipelinePromotion.crmDisplayName || "CRM"} pipeline stage and confirm in Pulse</span>
                </label>
                {crmOverrideConfirmed && (
                  <input
                    className="pma-place-modal-input"
                    type="text"
                    value={crmOverrideNote}
                    onChange={(e) => setCrmOverrideNote(e.target.value)}
                    placeholder="Override reason (optional)"
                    maxLength={300}
                    style={{
                      marginTop: "8px",
                      width: "100%",
                      padding: "7px 10px",
                      border: "1px solid #fcd34d",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      boxSizing: "border-box",
                      backgroundColor: "#ffffff",
                    }}
                  />
                )}
              </div>
            )}
          </div>
        )}

        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", marginBottom: "14px", fontSize: "var(--pma-text-base, 13px)" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <div>
              <span style={{ color: "#64748b" }}>Target job: </span>
              <strong style={{ color: "#0f172a" }}>{job.jobName}</strong>
              {sheetClientName && <span style={{ color: "#64748b" }}> ({sheetClientName})</span>}
            </div>

            {displayTargetMonth && (
              <div>
                <span style={{ color: "#64748b" }}>Target month: </span>
                <span style={{ display: "inline-block", background: "#f0fdf4", border: "1px solid #86efac", padding: "1px 8px", borderRadius: "4px", fontWeight: "600", color: "#166534", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {displayTargetMonth}
                </span>
              </div>
            )}

            {isReplacingRealSlot && (
              <div style={{ padding: "6px 10px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
                <strong>Notice:</strong>{" "}
                {isBlankStatusForecastRef
                  ? `This invoice entry currently holds "${slot.ref}" with blank status (${fmtGBP(parseMoney(slot.amount))}). Confirming will replace it with ${isMulti ? `#${primaryInv.invoiceNo || "the first invoice"}` : "this invoice"}.`
                  : `This entry currently holds invoice #${slot.ref || "(no number)"} (${fmtGBP(parseMoney(slot.amount))}). Confirming will overwrite it.`}
              </div>
            )}

            <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />

            {!isMulti ? (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>{isCreditNote ? "Credit note number" : "Invoice number"}</span>
                  <div style={{ fontWeight: "700", color: "#0f172a", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <span>#{primaryInv.invoiceNo || "N/A"}</span>
                    {isCreditNote && (
                      <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca" }}>
                        Credit note
                      </span>
                    )}
                  </div>
                </div>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>Amount (excl. VAT)</span>
                  <div style={{ fontWeight: "700", color: invoiceAmount < -0.005 ? "#dc2626" : "#16a34a" }}>{fmtGBP(invoiceAmount)}</div>
                </div>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>{isCreditNote ? "Issue date" : "Sent date"}</span>
                  <div style={{ fontWeight: "500", color: "#334155" }}>{primaryInv.sentDate || "Not recorded"}</div>
                </div>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>Status</span>
                  <div style={{ fontWeight: "500", color: "#334155" }}>{primaryInv.status || "Sent"}</div>
                </div>
                {isCreditNote && Array.isArray(primaryInv.allocatedInvoiceNumbers) && primaryInv.allocatedInvoiceNumbers.length > 0 && (
                  <div style={{ gridColumn: "1 / -1", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                    Allocated to invoice(s):{" "}
                    <strong>{primaryInv.allocatedInvoiceNumbers.map((n) => `#${n}`).join(", ")}</strong>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>Selected items</span>
                  <div style={{ fontWeight: "700", color: "#0f172a" }}>{invoiceList.length} invoices</div>
                </div>
                <div>
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-sm, 12px)" }}>Total (excl. VAT)</span>
                  <div style={{ fontWeight: "700", color: invoiceAmount < -0.005 ? "#dc2626" : "#16a34a" }}>{fmtGBP(invoiceAmount)}</div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Date mismatch warning */}
        {dateMismatch && (
          <div style={{ background: "#fffbeb", border: "1px solid #f59e0b", borderRadius: "8px", padding: "11px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e" }}>
            <div style={{ fontWeight: "700", marginBottom: "4px", color: "#78350f" }}>
              Date mismatch warning
            </div>
            <div style={{ lineHeight: 1.45 }}>
              {dateMismatch.message} Please double-check you are placing this invoice on the intended {dateMismatch.isRetainerMonth ? "retainer month" : "job"}.
            </div>
            {dateMismatch.requireAck && (
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #fde68a", cursor: "pointer", fontWeight: "600", color: "#78350f" }}>
                <input
                  type="checkbox"
                  checked={confirmDateMismatch}
                  onChange={(e) => {
                    setConfirmDateMismatch(e.target.checked);
                    setValidationError("");
                  }}
                  style={{ marginTop: "2px", accentColor: "#d97706", cursor: "pointer" }}
                />
                <span>I have checked the target job dates and want to place this invoice anyway</span>
              </label>
            )}
          </div>
        )}

        {/* Client / job name mismatch */}
        {hasClientMismatch && (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "10px 12px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e3a8a" }}>
            <div style={{ fontWeight: "600", marginBottom: "6px" }}>
              Client name differs ({sheetClientName} vs {invoiceClientName})
            </div>
            <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={updateClientName}
                onChange={(e) => setUpdateClientName(e.target.checked)}
                style={{ marginTop: "2px", accentColor: "#2563eb", cursor: "pointer" }}
              />
              <span>
                Update job client name from <strong>&ldquo;{sheetClientName}&rdquo;</strong> to <strong>&ldquo;{invoiceClientName}&rdquo;</strong>
              </span>
            </label>
            {allowJobNameEdit && (
              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #dbeafe" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontWeight: "600" }}>
                  <input
                    type="checkbox"
                    checked={updateJobName}
                    onChange={(e) => setUpdateJobName(e.target.checked)}
                    style={{ accentColor: "#2563eb", cursor: "pointer" }}
                  />
                  <span>Also update job name</span>
                </label>
                {updateJobName && (
                  <input
                    className="pma-place-modal-input"
                    type="text"
                    value={newJobName}
                    onChange={(e) => setNewJobName(e.target.value)}
                    placeholder="Enter new job name"
                    style={{
                      marginTop: "6px",
                      width: "100%",
                      padding: "7px 10px",
                      border: "1px solid #93c5fd",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-input, 13px)",
                      boxSizing: "border-box",
                      backgroundColor: "#ffffff",
                    }}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {/* Per-invoice line items & recharged expenses */}
        {!isMulti ? (
          renderInvoiceRechargedSection(primaryInv, 0, false)
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "14px", maxHeight: "340px", overflowY: "auto", paddingRight: "2px" }}>
            {invoiceList.map((inv, idx) => renderInvoiceRechargedSection(inv, idx, true))}
          </div>
        )}

        {/* Variable retainer revenue update alert */}
        {showVarRetRevenuePrompt && (
          <div style={{ background: hasExtRevLink ? "#fffbeb" : "#eff6ff", border: `1px solid ${hasExtRevLink ? "#fcd34d" : "#bfdbfe"}`, borderRadius: "8px", padding: "12px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <div style={{ fontWeight: "700", color: hasExtRevLink ? "#92400e" : "#1e3a8a", marginBottom: "6px" }}>
              Update variable retainer revenue?
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "3px", color: "#475569" }}>
              <span>Current month revenue:</span>
              <strong style={{ color: "#0f172a" }}>{fmtGBP(effectiveJobFee)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px", color: hasExtRevLink ? "#b45309" : "#1d4ed8" }}>
              <span>Invoiced fee total:</span>
              <strong>
                {fmtGBP(projectedFeeTotal)} ({varRetFeeDelta >= 0 ? `+${fmtGBP(varRetFeeDelta)}` : fmtGBP(varRetFeeDelta)})
              </strong>
            </div>

            {hasExtRevLink && (
              <div style={{ marginBottom: "10px", padding: "7px 10px", borderRadius: "6px", background: "#fef3c7", border: "1px solid #fde68a", color: "#92400e", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45 }}>
                {isAdmin
                  ? `This month's revenue is currently synced from an external Google Sheet${extRevLink?.sheetName && extRevLink?.cellRef ? ` (${extRevLink.sheetName}!${extRevLink.cellRef})` : ""}.`
                  : "This month's revenue is currently synced from a linked external data source."}{" "}
                Updating revenue to the invoiced amount will unlink the external revenue sync for this month so it is not overwritten later.
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                <input
                  type="radio"
                  name="place_inv_var_ret_rev"
                  checked={varRetRevenueChoice === "update_to_invoiced"}
                  onChange={() => setVarRetRevenueChoice("update_to_invoiced")}
                  style={{ marginTop: "2px", accentColor: "#2563eb" }}
                />
                <span>
                  Update month revenue from {fmtGBP(effectiveJobFee)} to <strong>{fmtGBP(projectedFeeTotal)}</strong>
                  {hasExtRevLink ? " and unlink external revenue sync" : ""}
                </span>
              </label>

              {!isMulti && ofWhichNum <= 0.005 && varRetFeeDelta > 0.01 && varRetFeeDelta <= invoiceAmount + 0.01 && (
                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                  <input
                    type="radio"
                    name="place_inv_var_ret_rev"
                    checked={false}
                    onChange={() => handleSelectTreatExcessAsRecharged(varRetFeeDelta)}
                    style={{ marginTop: "2px", accentColor: "#2563eb" }}
                  />
                  <span>
                    Treat <strong>{fmtGBP(varRetFeeDelta)}</strong> excess as recharged expenses
                  </span>
                </label>
              )}

              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#475569" }}>
                <input
                  type="radio"
                  name="place_inv_var_ret_rev"
                  checked={varRetRevenueChoice === "keep_unchanged"}
                  onChange={() => setVarRetRevenueChoice("keep_unchanged")}
                  style={{ marginTop: "2px", accentColor: "#2563eb" }}
                />
                <span>
                  Keep month revenue as {fmtGBP(effectiveJobFee)}
                  {hasExtRevLink ? " (keeps external sync active)" : ""}
                </span>
              </label>
            </div>
          </div>
        )}

        {/* Fixed retainer period fee difference prompt */}
        {showFixedRetRevenuePrompt && fixedTargetPeriod && (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <div style={{ fontWeight: "700", color: "#1e3a8a", marginBottom: "6px" }}>
              {`Retainer fee differs from ${fixedTargetPeriod.periodLabel} expected amount`}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "3px", color: "#475569" }}>
              <span>{`Expected ${fixedTargetPeriod.periodLabel} fee:`}</span>
              <strong style={{ color: "#0f172a" }}>{fmtGBP(expectedPeriodFee)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px", color: "#1d4ed8" }}>
              <span>Invoiced fee total:</span>
              <strong>
                {fmtGBP(projectedPeriodFee)} ({fixedRetFeeDelta >= 0 ? `+${fmtGBP(fixedRetFeeDelta)}` : fmtGBP(fixedRetFeeDelta)})
              </strong>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                <input
                  type="radio"
                  name="place_inv_fixed_ret_rev"
                  checked={fixedRetRevenueChoice === "this_month_only"}
                  onChange={() => setFixedRetRevenueChoice("this_month_only")}
                  style={{ marginTop: "2px", accentColor: "#2563eb" }}
                />
                <span>
                  {`Record ${fmtGBP(projectedPeriodFee)} for ${fixedTargetPeriod.periodLabel} only (keep ongoing monthly fee at ${fmtGBP(jobFeeRevenue)}/mo)`}
                </span>
              </label>

              {fixedRetFeeDelta < -0.01 && (
                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#475569" }}>
                  <input
                    type="radio"
                    name="place_inv_fixed_ret_rev"
                    checked={fixedRetRevenueChoice === "keep_expected_period_fee"}
                    onChange={() => setFixedRetRevenueChoice("keep_expected_period_fee")}
                    style={{ marginTop: "2px", accentColor: "#2563eb" }}
                  />
                  <span>
                    {`Keep expected ${fixedTargetPeriod.periodLabel} fee at ${fmtGBP(expectedPeriodFee)} (more to bill this period)`}
                  </span>
                </label>
              )}

              {!stageOnly &&
                !pipelinePromotion &&
                fixedTargetPeriod.periodYm &&
                impliedMonthlyRate > 0.005 &&
                Math.abs(impliedMonthlyRate - jobFeeRevenue) > 0.01 && (
                  <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                    <input
                      type="radio"
                      name="place_inv_fixed_ret_rev"
                      checked={fixedRetRevenueChoice === "from_month_onward"}
                      onChange={() => setFixedRetRevenueChoice("from_month_onward")}
                      style={{ marginTop: "2px", accentColor: "#2563eb" }}
                    />
                    <span>
                      {`Update ongoing monthly retainer fee to ${fmtGBP(impliedMonthlyRate)}/mo from ${fixedTargetPeriod.periodLabel} onward`}
                    </span>
                  </label>
                )}

              {!isMulti && ofWhichNum <= 0.005 && fixedRetFeeDelta > 0.01 && fixedRetFeeDelta <= invoiceAmount + 0.01 && (
                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                  <input
                    type="radio"
                    name="place_inv_fixed_ret_rev"
                    checked={false}
                    onChange={() => handleSelectTreatExcessAsRecharged(fixedRetFeeDelta)}
                    style={{ marginTop: "2px", accentColor: "#2563eb" }}
                  />
                  <span>
                    Treat <strong>{fmtGBP(fixedRetFeeDelta)}</strong> excess as recharged expenses
                  </span>
                </label>
              )}
            </div>
          </div>
        )}

        {/* Scenario A: Exceeds job billable budget and no recharged amount specified yet */}
        {hasInitialExcessWithoutRecharged && (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <div style={{ fontWeight: "700", color: "#1e3a8a", marginBottom: "6px" }}>
              Total invoiced exceeds job {jobRecharged > 0 ? "billable budget" : "revenue"}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "3px", color: "#475569" }}>
              <span>Current {jobRecharged > 0 ? "billable budget" : "revenue"}:</span>
              <strong style={{ color: "#0f172a" }}>{fmtGBP(jobBillable)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "10px", color: "#1d4ed8" }}>
              <span>Projected total invoiced:</span>
              <strong>
                {fmtGBP(projectedTotalInvoiced)} (+{fmtGBP(initialExcessOverBillable)})
              </strong>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                <input
                  type="radio"
                  name="place_inv_excess"
                  checked={excessChoice === "increase_revenue"}
                  onChange={() => setExcessChoice("increase_revenue")}
                  style={{ accentColor: "#2563eb" }}
                />
                <span>
                  Increase job {jobRecharged > 0 ? "fee revenue" : "revenue"} to{" "}
                  <strong>{fmtGBP(round2(jobFeeRevenue + initialExcessOverBillable))}</strong>
                </span>
              </label>

              {!isMulti && initialExcessOverBillable <= invoiceAmount + 0.01 && (
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                  <input
                    type="radio"
                    name="place_inv_excess"
                    checked={excessChoice === "treat_as_recharged"}
                    onChange={handleSelectTreatExcessAsRecharged}
                    style={{ accentColor: "#2563eb" }}
                  />
                  <span>
                    Treat <strong>{fmtGBP(initialExcessOverBillable)}</strong> excess as recharged expenses
                  </span>
                </label>
              )}

              <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#475569" }}>
                <input
                  type="radio"
                  name="place_inv_excess"
                  checked={excessChoice === "keep_unchanged"}
                  onChange={() => setExcessChoice("keep_unchanged")}
                  style={{ accentColor: "#2563eb" }}
                />
                <span>Keep job revenue as {fmtGBP(jobFeeRevenue)}</span>
              </label>
            </div>
          </div>
        )}

        {/* Scenario B: Recharged amount entered — job recharged / remaining revenue updates */}
        {ofWhichNum > 0.005 && (rechargedNeedsIncrease || hasRemainingExcessWithRecharged) && (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            {rechargedNeedsIncrease && (
              <div style={{ marginBottom: hasRemainingExcessWithRecharged ? "10px" : 0 }}>
                <div style={{ fontWeight: "700", color: "#1e3a8a", marginBottom: "6px" }}>
                  Update job recharged expenses?
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                    <input
                      type="radio"
                      name="place_inv_rech_mode"
                      checked={rechargedUpdateMode === "increase_recharged"}
                      onChange={() => setRechargedUpdateMode("increase_recharged")}
                      style={{ accentColor: "#2563eb" }}
                    />
                    <span>
                      Increase job recharged expenses from {fmtGBP(jobRecharged)} to{" "}
                      <strong>{fmtGBP(totalNonAutoRechgd)}</strong>
                    </span>
                  </label>

                  {canReclassifyFee && (
                    <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                      <input
                        type="radio"
                        name="place_inv_rech_mode"
                        checked={rechargedUpdateMode === "reclassify_fee"}
                        onChange={() => setRechargedUpdateMode("reclassify_fee")}
                        style={{ accentColor: "#2563eb" }}
                      />
                      <span>
                        Reclassify {fmtGBP(deltaRech)} from fee revenue to recharged expenses (keeps billable budget at{" "}
                        <strong>{fmtGBP(jobBillable)}</strong>)
                      </span>
                    </label>
                  )}

                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#475569" }}>
                    <input
                      type="radio"
                      name="place_inv_rech_mode"
                      checked={rechargedUpdateMode === "keep_recharged"}
                      onChange={() => setRechargedUpdateMode("keep_recharged")}
                      style={{ accentColor: "#2563eb" }}
                    />
                    <span>Keep job recharged expenses as {fmtGBP(jobRecharged)}</span>
                  </label>
                </div>
              </div>
            )}

            {hasRemainingExcessWithRecharged && (
              <div style={rechargedNeedsIncrease ? { paddingTop: "10px", borderTop: "1px solid #bfdbfe" } : undefined}>
                <div style={{ fontWeight: "700", color: "#1e3a8a", marginBottom: "6px" }}>
                  Remaining excess over billable budget (+{fmtGBP(remainingExcessAmt)})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                    <input
                      type="radio"
                      name="place_inv_rem_excess"
                      checked={remainingExcessChoice === "increase_revenue"}
                      onChange={() => setRemainingExcessChoice("increase_revenue")}
                      style={{ accentColor: "#2563eb" }}
                    />
                    <span>
                      Increase job fee revenue from {fmtGBP(effectiveJobFee)} to{" "}
                      <strong>{fmtGBP(newFeeAfterRemainingExcess)}</strong>
                    </span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "#475569" }}>
                    <input
                      type="radio"
                      name="place_inv_rem_excess"
                      checked={remainingExcessChoice === "keep_unchanged"}
                      onChange={() => setRemainingExcessChoice("keep_unchanged")}
                      style={{ accentColor: "#2563eb" }}
                    />
                    <span>Keep job fee revenue as {fmtGBP(effectiveJobFee)}</span>
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {showFixedRetCreditPrompt && fixedTargetPeriod && (
          <div style={{ background: "#fff1f2", border: "1px solid #fecdd3", borderRadius: "8px", padding: "11px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <div style={{ fontWeight: "700", color: "#9f1239", marginBottom: "6px" }}>
              {`How should this credit note affect ${fixedTargetPeriod.periodLabel} retainer fee?`}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                <input
                  type="radio"
                  name="place_inv_fixed_credit_rev"
                  checked={fixedRetCreditChoice === "reduce_period_only"}
                  onChange={() => setFixedRetCreditChoice("reduce_period_only")}
                  style={{ accentColor: "#be123c", marginTop: "3px" }}
                />
                <span>
                  {`Reduce ${fixedTargetPeriod.periodLabel} expected fee only to `}
                  <strong>{fmtGBP(creditAdjustedPeriodFee)}</strong>
                  {` (keep ongoing monthly fee at ${fmtGBP(jobFeeRevenue)}/mo)`}
                </span>
              </label>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#475569" }}>
                <input
                  type="radio"
                  name="place_inv_fixed_credit_rev"
                  checked={fixedRetCreditChoice === "keep_period_fee"}
                  onChange={() => setFixedRetCreditChoice("keep_period_fee")}
                  style={{ accentColor: "#be123c", marginTop: "3px" }}
                />
                <span>
                  {`Keep ${fixedTargetPeriod.periodLabel} expected fee at `}
                  <strong>{fmtGBP(expectedPeriodFee)}</strong>
                  {" (a replacement invoice will be issued)"}
                </span>
              </label>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#475569" }}>
                <input
                  type="radio"
                  name="place_inv_fixed_credit_rev"
                  checked={fixedRetCreditChoice === "reduce_ongoing_monthly"}
                  onChange={() => setFixedRetCreditChoice("reduce_ongoing_monthly")}
                  style={{ accentColor: "#be123c", marginTop: "3px" }}
                />
                <span>
                  {"Reduce ongoing monthly retainer fee across all months to "}
                  <strong>{fmtGBP(Math.max(0, round2(jobFeeRevenue + incomingFeeTotal)))}/mo</strong>
                </span>
              </label>
            </div>
          </div>
        )}

        {isCreditNote && invoiceAmount < -0.005 && !showVarRetRevenuePrompt && !showFixedRetCreditPrompt && (
          <div style={{ background: "#fff1f2", border: "1px solid #fecdd3", borderRadius: "8px", padding: "11px 14px", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            <div style={{ fontWeight: "700", color: "#9f1239", marginBottom: "6px" }}>
              How should this credit note affect job revenue?
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#0f172a" }}>
                <input
                  type="radio"
                  name="place_inv_credit_rev"
                  checked={creditRevenueChoice === "reduce_revenue"}
                  onChange={() => setCreditRevenueChoice("reduce_revenue")}
                  style={{ accentColor: "#be123c", marginTop: "3px" }}
                />
                <span>
                  Reduce job revenue (discount or write-off):{" "}
                  <strong>{fmtGBP(Math.max(0, round2(jobFeeRevenue + (invoiceAmount - ofWhichNum))))}</strong>
                  {ofWhichNum < -0.005 && (
                    <> and recharged to <strong>{fmtGBP(Math.max(0, round2(jobRecharged + ofWhichNum)))}</strong></>
                  )}
                </span>
              </label>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", color: "#475569" }}>
                <input
                  type="radio"
                  name="place_inv_credit_rev"
                  checked={creditRevenueChoice === "keep_unchanged"}
                  onChange={() => setCreditRevenueChoice("keep_unchanged")}
                  style={{ accentColor: "#be123c", marginTop: "3px" }}
                />
                <span>
                  Keep job revenue unchanged at <strong>{fmtGBP(jobFeeRevenue)}</strong> (credit and re-invoice)
                </span>
              </label>
            </div>
          </div>
        )}

        {displayedError && (
          <div style={{ marginBottom: "12px", padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#dc2626", fontSize: "var(--pma-text-sm, 12.5px)" }}>
            {displayedError}
          </div>
        )}
        </div>

        {/* Footer actions */}
        <div style={{ display: "flex", justifyContent: !stageOnly && smartMatchingEnabled !== false ? "space-between" : "flex-end", alignItems: "center", flexWrap: "wrap", gap: "10px", padding: mobileViewport ? "12px 16px" : "14px 24px 20px", borderTop: "1px solid #f1f5f9", background: "#fff", flexShrink: 0 }}>
          {!stageOnly && smartMatchingEnabled !== false && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer" }}>
              <input type="checkbox" checked={rememberMapping} onChange={(e) => setRememberMapping(e.target.checked)} />
              Remember this mapping for future matches
            </label>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: "10px", marginLeft: "auto" }}>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            style={{
              padding: "8px 16px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: isSaving ? "default" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirmClick}
            disabled={
              isSaving ||
              (Boolean(dateMismatch?.requireAck) && !confirmDateMismatch) ||
              Boolean(pipelinePromotion?.blockedByCrmPermissions) ||
              Boolean(pipelinePromotion?.requiresCrmOverride && !crmOverrideConfirmed)
            }
            style={{
              padding: "8px 18px",
              borderRadius: "6px",
              border: "1px solid #15803d",
              background: "#16a34a",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: (
                isSaving ||
                (Boolean(dateMismatch?.requireAck) && !confirmDateMismatch) ||
                Boolean(pipelinePromotion?.blockedByCrmPermissions) ||
                Boolean(pipelinePromotion?.requiresCrmOverride && !crmOverrideConfirmed)
              ) ? "not-allowed" : "pointer",
              opacity: (
                isSaving ||
                (Boolean(dateMismatch?.requireAck) && !confirmDateMismatch) ||
                Boolean(pipelinePromotion?.blockedByCrmPermissions) ||
                Boolean(pipelinePromotion?.requiresCrmOverride && !crmOverrideConfirmed)
              ) ? (isSaving ? 0.85 : 0.6) : 1,
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {isSaving ? (
              <>
                <Spinner size={12} color="#ffffff" />
                <span>Saving...</span>
              </>
            ) : stageOnly ? (
              "Stage placement"
            ) : isMulti ? (
              `Confirm and place ${invoiceList.length} invoices`
            ) : (
              "Confirm and place"
            )}
          </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
