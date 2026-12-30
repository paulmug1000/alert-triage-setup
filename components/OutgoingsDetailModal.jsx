import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import ContractorCommitmentsPanel from "./outgoings/ContractorCommitmentsPanel";
import DirectCostPaymentTimingSection from "./portal/directCosts/DirectCostPaymentTimingSection";
import PaymentTranchesSection from "./portal/PaymentTranchesSection";
import BillLineSplitterPanel from "./portal/directCosts/BillLineSplitterPanel";
import { ExpenseDetailsContent } from "./ExpenseDetailsModal";
import { JobDateInput, toSheetDateFormat } from "./jobsViewHelpers";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import {
  stripRowInfo,
  isPlaceholderExpense,
  isUnreconGapExpenseId,
  promoteEditedGapPlaceholderBlock,
  prepareBlockForMonthMove,
  reconcileDestPlaceholdersWithMovedBill,
  isStaleOutgoingsAlertResolvedBySave,
  parseSheetDate,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers";

function parseAmtNum(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function fmtMoney(val, symbol = "£") {
  const n = Number(val) || 0;
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return n < -0.004 ? `-${symbol}${abs}` : `${symbol}${abs}`;
}

function classifyBlock(block, isAdmin) {
  const appId = String(block?.appId || "").trim();
  const idUpper = appId.toUpperCase();
  const statusRaw = String(block?.status || "").trim();
  const stLower = statusRaw.toLowerCase();
  const isCommission = idUpper.startsWith("PLACE-COMM-");
  const isCommBase = idUpper.startsWith("PLACE-EXP-COMMBASE-");
  const isGap = !isCommission && isUnreconGapExpenseId(appId);
  const isPlaceholder =
    isCommission ||
    isCommBase ||
    isGap ||
    !appId ||
    isPlaceholderExpense(appId, block?.description, statusRaw);
  const isPaid = stLower === "paid" || stLower.includes("part-paid (paid)");
  const isPartPaid = stLower.includes("part-paid") || stLower.includes("part paid");
  const isDraft = stLower === "draft";
  const isRealBill = Boolean(appId && !isPlaceholder);

  let badgeLabel = statusRaw || "Pending";
  let badgeStyle = { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };

  if (isCommission) {
    badgeLabel = "Managed commission";
    badgeStyle = { background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe" };
  } else if (isCommBase) {
    badgeLabel = "Base forecast";
    badgeStyle = { background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" };
  } else if (isGap) {
    badgeLabel = isAdmin ? "UNRECON-GAP" : "Unreconciled balance";
    badgeStyle = { background: "#fff7ed", color: "#9a3412", border: "1px solid #fed7aa" };
  } else if (isPlaceholder) {
    badgeLabel = "Placeholder";
    badgeStyle = { background: "#faf5ff", color: "#6b21a8", border: "1px solid #e9d5ff" };
  } else if (isPaid) {
    badgeLabel = isPartPaid ? "Part-paid (paid)" : "Paid";
    badgeStyle = { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  } else if (isPartPaid) {
    badgeLabel = statusRaw || "Part-paid";
    badgeStyle = { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  } else if (isDraft) {
    badgeLabel = "Draft";
    badgeStyle = { background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" };
  } else if (stLower === "received" || stLower === "sent" || stLower === "authorised" || stLower === "authorized") {
    badgeLabel = statusRaw || "Received";
    badgeStyle = { background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  }

  return {
    appId,
    isCommission,
    isCommBase,
    isGap,
    isPlaceholder,
    isPaid,
    isRealBill,
    badgeLabel,
    badgeStyle,
  };
}

function summarizeBlocks(cellInfo, blocks = [], isAdmin = false) {
  let receivedPaidCount = 0;
  let receivedPaidTotal = 0;
  let placeholderGapCount = 0;
  let placeholderGapTotal = 0;
  let commissionCount = 0;
  let commissionTotal = 0;

  for (const b of Array.isArray(blocks) ? blocks : []) {
    const amt = parseAmtNum(b?.amount);
    const meta = classifyBlock(b, isAdmin);
    if (meta.isCommission) {
      commissionCount += 1;
      commissionTotal += amt;
    } else if (meta.isRealBill) {
      receivedPaidCount += 1;
      receivedPaidTotal += amt;
    } else {
      placeholderGapCount += 1;
      placeholderGapTotal += amt;
    }
  }

  receivedPaidTotal = Math.round(receivedPaidTotal * 100) / 100;
  placeholderGapTotal = Math.round(placeholderGapTotal * 100) / 100;
  commissionTotal = Math.round(commissionTotal * 100) / 100;
  const blocksSum = Math.round((receivedPaidTotal + placeholderGapTotal + commissionTotal) * 100) / 100;

  const hasNumericHeadline =
    typeof cellInfo?.numericValue === "number" && Number.isFinite(cellInfo.numericValue);
  const headlineTotal = hasNumericHeadline ? Math.round(cellInfo.numericValue * 100) / 100 : blocksSum;
  const diff = Math.round((headlineTotal - blocksSum) * 100) / 100;
  const hasHeadlineMismatch = hasNumericHeadline && Math.abs(diff) > 0.015;

  const parts = [];
  if (receivedPaidCount > 0) parts.push(`${receivedPaidCount} ${receivedPaidCount === 1 ? "bill" : "bills"}`);
  if (placeholderGapCount > 0) parts.push(`${placeholderGapCount} ${placeholderGapCount === 1 ? "placeholder" : "placeholders"}`);
  if (commissionCount > 0) parts.push(`${commissionCount} ${commissionCount === 1 ? "commission" : "commissions"}`);

  return {
    receivedPaidCount,
    receivedPaidTotal,
    placeholderGapCount,
    placeholderGapTotal,
    commissionCount,
    commissionTotal,
    blocksSum,
    headlineTotal,
    diff,
    hasHeadlineMismatch,
    shortBreakdown: parts.length > 0 ? parts.join(" · ") : (Math.abs(headlineTotal) > 0.005 ? "Unitemised" : "Empty"),
  };
}

function findAlertedBlockIndex(blocks, target) {
  if (!Array.isArray(blocks) || blocks.length === 0) return -1;
  const targetAppId = String(target?.appId || "").trim();
  const targetAmountNum = parseAmtNum(target?.amount);

  if (targetAppId && targetAppId !== "UNRECON-GAP") {
    const exactIdx = blocks.findIndex((b) => String(b?.appId || "").trim() === targetAppId);
    if (exactIdx >= 0) return exactIdx;
  }
  if (targetAppId === "UNRECON-GAP") {
    const gapIdx = blocks.findIndex((b) => isUnreconGapExpenseId(b?.appId));
    if (gapIdx >= 0) return gapIdx;
  }
  if (targetAmountNum > 0) {
    const amtIdx = blocks.findIndex((b) => Math.abs(parseAmtNum(b?.amount) - targetAmountNum) < 0.05);
    if (amtIdx >= 0) return amtIdx;
  }
  return 0;
}

function formatIsoMonthShort(ym) {
  const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = /^(\d{4})-(\d{2})/.exec(String(ym || "").trim());
  if (!m) return String(ym || "").trim();
  const idx = parseInt(m[2], 10) - 1;
  if (idx < 0 || idx > 11) return String(ym || "").trim();
  return `${mNames[idx]} ${m[1].slice(-2)}`;
}

function computeDefaultDatesForMonth(monthObjOrStr, invTimingStr = "Curr", payTimingStr = "Curr") {
  const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let baseDate = null;
  if (monthObjOrStr && typeof monthObjOrStr === "object" && monthObjOrStr.isoMonth) {
    baseDate = parseSheetDate(`${monthObjOrStr.isoMonth}-01`);
  }
  if (!baseDate && monthObjOrStr) {
    const rawStr = typeof monthObjOrStr === "object" ? (monthObjOrStr.label || "") : String(monthObjOrStr);
    baseDate = parseSheetDate(rawStr.replace(/sept/i, "Sep"));
  }
  if (!baseDate) return { rec: "", pay: "" };

  const yr = baseDate.getFullYear();
  const mIdx = baseDate.getMonth();
  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(yr, mIdx, 1);
  if (String(invTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(yr, mIdx, 1);
  if (String(payTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  const fmt = (d) => `${d.getDate()}-${mNames[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return { rec: fmt(recDate), pay: fmt(payDate) };
}

function isValidBatchColLetter(col) {
  return /^[E-Z]$|^A[A-Z]$/.test(String(col || "").trim().toUpperCase());
}

export default function OutgoingsDetailModal({
  isOpen,
  target,
  onClose,
  onDeleted,
  onSaved = undefined,
  onMoved,
  isAdmin = false,
  isReadOnly = false,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);
  const { allClientsMap } = useAppGlobals();
  const [description, setDescription] = useState("");
  const [amountVal, setAmountVal] = useState("");
  const [recDateVal, setRecDateVal] = useState("");
  const [payDateVal, setPayDateVal] = useState("");
  const [initialFormSnapshot, setInitialFormSnapshot] = useState({
    description: "",
    amountVal: "",
    recDateVal: "",
    payDateVal: "",
  });
  const [appIdVal, setAppIdVal] = useState("UNRECON-GAP");
  const [resolvedColLetter, setResolvedColLetter] = useState("");
  const [resolvedSheetRow, setResolvedSheetRow] = useState(null);
  const [resolvedOutgoingItemUuid, setResolvedOutgoingItemUuid] = useState(target?.outgoingItemUuid || null);
  const [resolvedMonthInfo, setResolvedMonthInfo] = useState(null);
  const [existingBlocks, setExistingBlocks] = useState([]);
  const [monthsList, setMonthsList] = useState([]);
  const [reconciledYms, setReconciledYms] = useState([]);
  const [matchedContractorObj, setMatchedContractorObj] = useState(null);
  const [alertedColLetter, setAlertedColLetter] = useState("");
  const [activeColLetter, setActiveColLetter] = useState("");
  const [alertedBlockIdx, setAlertedBlockIdx] = useState(-1);
  const [selectedBlockIdx, setSelectedBlockIdx] = useState(-1);
  const [switchWarning, setSwitchWarning] = useState(null);
  const [loadingCellData, setLoadingCellData] = useState(false);
  const [hydrationDoneTick, setHydrationDoneTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [savedMessage, setSavedMessage] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletedMessage, setDeletedMessage] = useState("");
  const [movingMonthMode, setMovingMonthMode] = useState(false);
  const [moveTargetCol, setMoveTargetCol] = useState("");
  const [reconcileDestPlaceholder, setReconcileDestPlaceholder] = useState(true);
  const [moving, setMoving] = useState(false);
  const [movedMessage, setMovedMessage] = useState("");
  const [operationError, setOperationError] = useState("");
  const [viewingBillDetails, setViewingBillDetails] = useState(null);

  // Option B: Related bills lookup across unassigned / jobs / other contractors
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [relatedError, setRelatedError] = useState("");
  const [relatedData, setRelatedData] = useState(null);
  const [relatedExpanded, setRelatedExpanded] = useState(true);
  const relatedLookupKeyRef = useRef("");

  const userEditedRef = useRef(false);

  const resolvedClientInfo = useMemo(() => {
    let client = (target?.client && typeof target.client === "object") ? { ...target.client } : {};
    let clientId =
      target?.clientId ||
      client?.clientId ||
      null;

    const candidateNames = [
      target?.clientName,
      client?.clientName,
      client?.name
    ].filter(Boolean);

    if (!clientId && allClientsMap && Object.keys(allClientsMap).length > 0) {
      for (const name of candidateNames) {
        const trimmed = String(name).trim();
        if (allClientsMap[trimmed]) {
          const matched = allClientsMap[trimmed];
          clientId = matched.clientId || null;
          client = { ...(matched || {}), ...(client || {}), clientId, clientName: trimmed };
          break;
        }
        const lower = trimmed.toLowerCase();
        const foundKey = Object.keys(allClientsMap).find((k) => k.toLowerCase() === lower);
        if (foundKey && allClientsMap[foundKey]) {
          const matched = allClientsMap[foundKey];
          clientId = matched.clientId || null;
          client = { ...(matched || {}), ...(client || {}), clientId, clientName: foundKey };
          break;
        }
      }
    } else if (clientId) {
      client.clientId = clientId;
      if (!client.clientName && target?.clientName) {
        client.clientName = target.clientName;
      }
    }

    return {
      client,
      clientId,
      clientName: client?.clientName || target?.clientName || "",
    };
  }, [target, allClientsMap]);

  const hydrateEditorFromBlock = (blk, fallbackTarget = target, fallbackDates = { rec: "", pay: "" }) => {
    if (!blk) {
      const nextDesc = fallbackTarget?.description || fallbackTarget?.contractor || "";
      const nextAmt = fallbackTarget?.amount ? String(fallbackTarget.amount).replace(/^[£$€]\s*/, "").trim() : "";
      const nextRec = fallbackTarget?.recDate || fallbackDates.rec || "";
      const nextPay = fallbackTarget?.payDate || fallbackDates.pay || "";
      setAppIdVal(fallbackTarget?.appId || "UNRECON-GAP");
      setDescription(nextDesc);
      setAmountVal(nextAmt);
      setRecDateVal(nextRec);
      setPayDateVal(nextPay);
      setInitialFormSnapshot({
        description: nextDesc,
        amountVal: nextAmt,
        recDateVal: nextRec,
        payDateVal: nextPay,
      });
      return;
    }
    const nextDesc = blk.description || fallbackTarget?.contractor || "";
    const amtNum = parseAmtNum(blk.amount);
    const nextAmt = blk.amount !== undefined && blk.amount !== null && String(blk.amount).trim() !== "" ? String(amtNum) : "";
    const nextRec = blk.recDate || fallbackDates.rec || "";
    const nextPay = blk.payDate || fallbackDates.pay || "";
    setAppIdVal(blk.appId || "UNRECON-GAP");
    setDescription(nextDesc);
    setAmountVal(nextAmt);
    setRecDateVal(nextRec);
    setPayDateVal(nextPay);
    setInitialFormSnapshot({
      description: nextDesc,
      amountVal: nextAmt,
      recDateVal: nextRec,
      payDateVal: nextPay,
    });
  };

  useEffect(() => {
    if (!isOpen || !target) {
      setDescription("");
      setAmountVal("");
      setRecDateVal("");
      setPayDateVal("");
      setInitialFormSnapshot({ description: "", amountVal: "", recDateVal: "", payDateVal: "" });
      setAppIdVal("UNRECON-GAP");
      setResolvedColLetter("");
      setResolvedSheetRow(null);
      setResolvedOutgoingItemUuid(null);
      setResolvedMonthInfo(null);
      setExistingBlocks([]);
      setMonthsList([]);
      setReconciledYms([]);
      setMatchedContractorObj(null);
      setAlertedColLetter("");
      setActiveColLetter("");
      setAlertedBlockIdx(-1);
      setSelectedBlockIdx(-1);
      setSwitchWarning(null);
      setLoadingCellData(false);
      setHydrationDoneTick(0);
      setSavedMessage("");
      setConfirmingDelete(false);
      setDeleting(false);
      setDeletedMessage("");
      setMovingMonthMode(false);
      setMoveTargetCol("");
      setReconcileDestPlaceholder(true);
      setMoving(false);
      setMovedMessage("");
      setOperationError("");
      setViewingBillDetails(null);
      setRelatedLoading(false);
      setRelatedError("");
      setRelatedData(null);
      setRelatedExpanded(true);
      relatedLookupKeyRef.current = "";
      userEditedRef.current = false;
      return;
    }

    const initDesc = target.description || target.contractor || "";
    const rawAmt = target.amount ? String(target.amount).replace(/^[£$€]\s*/, "").trim() : "";
    const initRec = target.recDate || "";
    const initPay = target.payDate || "";
    const initAppId = target.appId || "UNRECON-GAP";

    setDescription(initDesc);
    setAmountVal(rawAmt);
    setRecDateVal(initRec);
    setPayDateVal(initPay);
    setInitialFormSnapshot({
      description: initDesc,
      amountVal: rawAmt,
      recDateVal: initRec,
      payDateVal: initPay,
    });
    setAppIdVal(initAppId);
    setResolvedOutgoingItemUuid(target.outgoingItemUuid || null);
    setResolvedMonthInfo(null);
    setExistingBlocks([]);
    setMonthsList([]);
    setReconciledYms([]);
    setMatchedContractorObj(null);
    setAlertedBlockIdx(-1);
    setSelectedBlockIdx(-1);
    setSwitchWarning(null);
    setSavedMessage("");
    setConfirmingDelete(false);
    setDeleting(false);
    setDeletedMessage("");
    setMovingMonthMode(false);
    setMoveTargetCol("");
    setReconcileDestPlaceholder(true);
    setMoving(false);
    setMovedMessage("");
    setOperationError("");
    setViewingBillDetails(null);
    setRelatedLoading(false);
    setRelatedError("");
    setRelatedData(null);
    setRelatedExpanded(true);
    setHydrationDoneTick(0);
    relatedLookupKeyRef.current = "";
    userEditedRef.current = false;

    let col = "";
    let row = target.rowNum ? parseInt(target.rowNum, 10) : null;
    if (target.cellCoord) {
      const match = String(target.cellCoord).match(/^([A-Za-z]+)(\d+)$/);
      if (match) {
        col = match[1].toUpperCase();
        row = parseInt(match[2], 10);
      }
    }
    setResolvedColLetter(col);
    setAlertedColLetter(col);
    setActiveColLetter(col);
    setResolvedSheetRow(row);
  }, [isOpen, target]);

  // Hydrate cell information (all blocks, contractor months map, default dates) from Outgoings data
  useEffect(() => {
    if (!isOpen || !target || !resolvedClientInfo.clientId) return;

    let cancelled = false;

    const hydrateFromSheet = async () => {
      setLoadingCellData(true);
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_outgoings",
            clientId: resolvedClientInfo.clientId,
            bypassCache: true
          })
        });
        const data = await res.json();
        if (cancelled || !data.success) return;

        const months = Array.isArray(data.months) ? data.months : [];
        const allRows = [...(data.contractors || []), ...(data.extraOutgoingsRows || [])];
        setMonthsList(months);
        setReconciledYms(Array.isArray(data.reconciledYms) ? data.reconciledYms : []);

        let col = "";
        let initialRow = target.rowNum ? parseInt(target.rowNum, 10) : null;
        if (target.cellCoord) {
          const match = String(target.cellCoord).match(/^([A-Za-z]+)(\d+)$/);
          if (match) {
            col = match[1].toUpperCase();
            initialRow = parseInt(match[2], 10);
          }
        }

        let matchedMonth = null;
        if (col) {
          matchedMonth = months.find((m) => m.colLetter === col) || null;
        }
        if (!col && target.month && months.length > 0) {
          const parsedTargetDate = parseSheetDate(String(target.month).replace(/sept/i, "Sep"));
          const targetIsoMonth = parsedTargetDate
            ? `${parsedTargetDate.getFullYear()}-${String(parsedTargetDate.getMonth() + 1).padStart(2, "0")}`
            : "";
          const cleanTargetMonth = String(target.month).replace(/sept/gi, "sep").replace(/[-_,\s]/g, "").toLowerCase();
          matchedMonth = months.find((m) => {
            if (targetIsoMonth && m.isoMonth === targetIsoMonth) return true;
            const cleanLabel = String(m.label || "").replace(/sept/gi, "sep").replace(/[-_,\s]/g, "").toLowerCase();
            const cleanIso = String(m.isoMonth || "").replace(/[-_,\s]/g, "").toLowerCase();
            return cleanLabel === cleanTargetMonth || cleanIso === cleanTargetMonth ||
              cleanLabel.includes(cleanTargetMonth) || cleanTargetMonth.includes(cleanLabel);
          }) || null;
          if (matchedMonth) {
            col = matchedMonth.colLetter;
          }
        }

        const targetContractor = String(target.contractor || "").trim().toLowerCase();
        let matchedContractor = null;
        const targetRowHint = target.outgoingItemUuid;
        if (targetRowHint) {
          matchedContractor = allRows.find((c) => c.outgoingItemUuid && c.outgoingItemUuid === targetRowHint) || null;
        }
        if (!matchedContractor && initialRow) {
          matchedContractor = allRows.find((c) => c.sheetRow === initialRow) || null;
        }
        if (!matchedContractor && targetContractor) {
          matchedContractor = allRows.find((c) => String(c.name || "").trim().toLowerCase() === targetContractor) ||
            allRows.find((c) => {
              const cName = String(c.name || "").trim().toLowerCase();
              return cName && (cName.includes(targetContractor) || targetContractor.includes(cName));
            }) || null;
        }

        const targetAppId = target.appId;
        const targetAmountNum = parseAmtNum(target.amount);

        if (matchedContractor) {
          setMatchedContractorObj(matchedContractor);
          setResolvedSheetRow(matchedContractor.sheetRow ?? null);
          setResolvedOutgoingItemUuid(matchedContractor.outgoingItemUuid || target.outgoingItemUuid || null);

          if (!col && matchedContractor.cells) {
            for (const [cLetter, cInfo] of Object.entries(matchedContractor.cells)) {
              const cBlocks = cInfo?.blocks || [];
              if (cBlocks.length === 0) continue;
              const hasMatch = cBlocks.some((b) => {
                if (targetAppId && targetAppId !== "UNRECON-GAP" && b.appId === targetAppId) return true;
                if (targetAmountNum > 0 && Math.abs(parseAmtNum(b.amount) - targetAmountNum) < 0.05) return true;
                return false;
              });
              if (hasMatch) {
                col = cLetter;
                matchedMonth = months.find((m) => m.colLetter === col) || null;
                break;
              }
            }
          }

          if (col) {
            setResolvedColLetter(col);
            setAlertedColLetter(col);
            setActiveColLetter(col);
          }
          if (matchedMonth) setResolvedMonthInfo(matchedMonth);

          const estDefaults = computeDefaultDatesForMonth(
            matchedMonth || target.month,
            matchedContractor.invTiming || "Curr",
            matchedContractor.payTiming || "Curr"
          );

          if (col && matchedContractor.cells && matchedContractor.cells[col]) {
            const cellInfo = matchedContractor.cells[col];
            const blocks = Array.isArray(cellInfo.blocks) ? cellInfo.blocks : [];
            setExistingBlocks(blocks);

            const matchIdx = findAlertedBlockIndex(blocks, target);
            setAlertedBlockIdx(matchIdx);
            setSelectedBlockIdx(matchIdx);

            const matchedBlock = matchIdx >= 0 ? blocks[matchIdx] : null;
            if (matchedBlock) {
              if (matchedBlock.appId) setAppIdVal(matchedBlock.appId);
              if (!userEditedRef.current) {
                const nextDesc = matchedBlock.description || target.description || target.contractor || "";
                const nextAmt = matchedBlock.amount !== undefined && matchedBlock.amount !== null && String(matchedBlock.amount).trim() !== ""
                  ? String(matchedBlock.amount)
                  : (target.amount ? String(target.amount).replace(/^[£$€]\s*/, "").trim() : "");
                const resolvedRec = matchedBlock.recDate || target.recDate || estDefaults.rec || "";
                const resolvedPay = matchedBlock.payDate || target.payDate || estDefaults.pay || "";
                if (matchedBlock.description) setDescription(matchedBlock.description);
                if (matchedBlock.amount !== undefined && matchedBlock.amount !== null && String(matchedBlock.amount).trim() !== "") {
                  setAmountVal(String(matchedBlock.amount));
                }
                if (resolvedRec) setRecDateVal(resolvedRec);
                if (resolvedPay) setPayDateVal(resolvedPay);
                setInitialFormSnapshot({
                  description: nextDesc,
                  amountVal: nextAmt,
                  recDateVal: resolvedRec,
                  payDateVal: resolvedPay,
                });
              }
            } else if (!userEditedRef.current) {
              const parsedVal = cellInfo.value ? parseAmtNum(cellInfo.value) : 0;
              const nextAmt = parsedVal > 0
                ? String(parsedVal)
                : (target.amount ? String(target.amount).replace(/^[£$€]\s*/, "").trim() : "");
              if (parsedVal > 0) setAmountVal(String(parsedVal));
              const resolvedRec = target.recDate || estDefaults.rec || "";
              const resolvedPay = target.payDate || estDefaults.pay || "";
              if (resolvedRec) setRecDateVal(resolvedRec);
              if (resolvedPay) setPayDateVal(resolvedPay);
              setInitialFormSnapshot({
                description: target.description || target.contractor || "",
                amountVal: nextAmt,
                recDateVal: resolvedRec,
                payDateVal: resolvedPay,
              });
            }
          } else if (!userEditedRef.current) {
            const resolvedRec = target.recDate || estDefaults.rec || "";
            const resolvedPay = target.payDate || estDefaults.pay || "";
            if (resolvedRec) setRecDateVal(resolvedRec);
            if (resolvedPay) setPayDateVal(resolvedPay);
            setInitialFormSnapshot({
              description: target.description || target.contractor || "",
              amountVal: target.amount ? String(target.amount).replace(/^[£$€]\s*/, "").trim() : "",
              recDateVal: resolvedRec,
              payDateVal: resolvedPay,
            });
          }
        } else {
          if (col) {
            setResolvedColLetter(col);
            setAlertedColLetter(col);
            setActiveColLetter(col);
          }
          if (matchedMonth) setResolvedMonthInfo(matchedMonth);
          if (!userEditedRef.current) {
            const estDefaults = computeDefaultDatesForMonth(matchedMonth || target.month, "Curr", "Curr");
            const resolvedRec = target.recDate || estDefaults.rec || "";
            const resolvedPay = target.payDate || estDefaults.pay || "";
            if (!target.recDate && estDefaults.rec) setRecDateVal(estDefaults.rec);
            if (!target.payDate && estDefaults.pay) setPayDateVal(estDefaults.pay);
            setInitialFormSnapshot({
              description: target.description || target.contractor || "",
              amountVal: target.amount ? String(target.amount).replace(/^[£$€]\s*/, "").trim() : "",
              recDateVal: resolvedRec,
              payDateVal: resolvedPay,
            });
          }
        }
      } catch (err) {
        console.error("Failed to hydrate outgoings cell data:", err);
      } finally {
        if (!cancelled) {
          setLoadingCellData(false);
          setHydrationDoneTick((t) => t + 1);
        }
      }
    };

    hydrateFromSheet();

    return () => {
      cancelled = true;
    };
  }, [isOpen, target, resolvedClientInfo.clientId]);

  // Option B: Fetch related bills (unassigned, job direct costs, other contractor rows) after hydration resolves identifiers
  useEffect(() => {
    if (!isOpen || !target || !resolvedClientInfo.clientId) return;
    if (hydrationDoneTick === 0) return;

    const contractorName = String(target.contractor || matchedContractorObj?.name || "").trim();
    if (!contractorName) return;

    const periodYm = String(resolvedMonthInfo?.isoMonth || target.periodYm || target.monthKey || "").trim();
    const monthLabel = String(resolvedMonthInfo?.label || target.month || "").trim();
    const itemUuid = String(resolvedOutgoingItemUuid || target.outgoingItemUuid || "").trim();
    const lookupKey = `${resolvedClientInfo.clientId}|${contractorName.toLowerCase()}|${periodYm || monthLabel}|${itemUuid}`;
    if (relatedLookupKeyRef.current === lookupKey) return;
    relatedLookupKeyRef.current = lookupKey;

    const excludeAppIds = existingBlocks
      .map((b) => String(b?.appId || "").trim())
      .filter((id) => Boolean(id && !isPlaceholderExpense(id)));

    let cancelled = false;
    setRelatedLoading(true);
    setRelatedError("");

    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "get_contractor_related_expenses",
        clientId: resolvedClientInfo.clientId,
        clientName: resolvedClientInfo.client?.clientName || target.client?.clientName || target.clientName || "",
        contractorName,
        periodYm,
        monthLabel,
        outgoingItemUuid: itemUuid,
        windowMonths: 2,
        excludeAppIds,
      }),
    })
      .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok || !data?.success) {
          throw new Error(data?.error || "Could not check related bills.");
        }
        setRelatedData(data);
        setRelatedExpanded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err?.message || "Could not check related bills.";
        setRelatedError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      })
      .finally(() => {
        if (!cancelled) setRelatedLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    target,
    resolvedClientInfo.clientId,
    resolvedClientInfo.client?.clientName,
    hydrationDoneTick,
    matchedContractorObj?.name,
    resolvedMonthInfo?.isoMonth,
    resolvedMonthInfo?.label,
    resolvedOutgoingItemUuid,
    existingBlocks,
    isAdmin,
  ]);

  const hasFormChanges = useMemo(() => {
    if (String(description ?? "").trim() !== String(initialFormSnapshot.description ?? "").trim()) {
      return true;
    }
    const curAmtStr = String(amountVal ?? "").trim();
    const initAmtStr = String(initialFormSnapshot.amountVal ?? "").trim();
    if (curAmtStr !== initAmtStr) {
      if (!curAmtStr || !initAmtStr) return true;
      const curNum = parseFloat(curAmtStr.replace(/[£$€,\s]/g, ""));
      const initNum = parseFloat(initAmtStr.replace(/[£$€,\s]/g, ""));
      if (Number.isFinite(curNum) && Number.isFinite(initNum)) {
        if (Math.abs(curNum - initNum) > 0.0001) return true;
      } else {
        return true;
      }
    }
    const normDate = (v) => (v ? toSheetDateFormat(v) : "");
    if (normDate(recDateVal) !== normDate(initialFormSnapshot.recDateVal)) return true;
    if (normDate(payDateVal) !== normDate(initialFormSnapshot.payDateVal)) return true;
    return false;
  }, [description, amountVal, recDateVal, payDateVal, initialFormSnapshot]);

  const reconciledYmsSet = useMemo(() => new Set(reconciledYms), [reconciledYms]);

  useEffect(() => {
    userEditedRef.current = hasFormChanges;
  }, [hasFormChanges]);

  useModalEscape(Boolean(isOpen && target), () => onClose?.(false), {
    isSaving: Boolean(saving || deleting || moving),
    hasUnsavedChanges: () => Boolean(userEditedRef.current),
    onBeforeEscape: () => {
      if (viewingBillDetails) {
        setViewingBillDetails(null);
        return true;
      }
      if (movingMonthMode) {
        setMovingMonthMode(false);
        return true;
      }
      if (confirmingDelete) {
        setConfirmingDelete(false);
        return true;
      }
      return false;
    },
  });

  if (!isOpen || !target) return null;

  const colLetter = resolvedColLetter;
  const sheetRow = resolvedSheetRow || (target.rowNum ? parseInt(target.rowNum, 10) : null);
  const outgoingItemUuid = resolvedOutgoingItemUuid || target.outgoingItemUuid || null;
  const resolvedPeriodYm = String(resolvedMonthInfo?.isoMonth || target.periodYm || target.monthKey || "").trim();
  const cellCoordDisplay = colLetter && sheetRow ? `Cell ${colLetter}${sheetRow}` : (target.cellCoord || (sheetRow ? `Row ${sheetRow}` : ""));
  const currencySymbol = String(relatedData?.currencySymbol || "£");

  const effectiveAlertedCol = alertedColLetter || colLetter;
  const isViewingAlertedMonth = !activeColLetter || !effectiveAlertedCol || activeColLetter === effectiveAlertedCol;
  const activeColKey = isViewingAlertedMonth ? effectiveAlertedCol : activeColLetter;
  const activeCellInfo = activeColKey && matchedContractorObj?.cells ? (matchedContractorObj.cells[activeColKey] || null) : null;
  const activeBlocks = isViewingAlertedMonth
    ? existingBlocks
    : (Array.isArray(activeCellInfo?.blocks) ? activeCellInfo.blocks : []);
  const activeMonthObj = monthsList.find((m) => m.colLetter === activeColKey) || (isViewingAlertedMonth ? resolvedMonthInfo : null);
  const activeMonthLabel = activeMonthObj?.label || (isViewingAlertedMonth ? target.month : "") || "this month";
  const alertedMonthLabel = resolvedMonthInfo?.label || target.month || "alerted month";
  const activeTopNote = String(activeCellInfo?.topNote || "").trim();
  const activePeriodYm = String(activeMonthObj?.isoMonth || (isViewingAlertedMonth ? resolvedPeriodYm : "")).trim();
  const isActiveMonthLocked = Boolean(!isAdmin && activePeriodYm && reconciledYmsSet.has(activePeriodYm)) || Boolean(isReadOnly);
  const canEditActiveMonth = !isReadOnly && !isActiveMonthLocked;

  const activeSummary = summarizeBlocks(activeCellInfo, activeBlocks, isAdmin);

  // Option A: Adjacent months strip (prev, alerted, next)
  const alertedMonthIdx = effectiveAlertedCol
    ? monthsList.findIndex((m) => m.colLetter === effectiveAlertedCol)
    : -1;
  const activeMonthIdx = activeColKey
    ? monthsList.findIndex((m) => m.colLetter === activeColKey)
    : -1;
  const adjacentMonths = alertedMonthIdx >= 0 && matchedContractorObj?.cells
    ? [
        alertedMonthIdx > 0 ? monthsList[alertedMonthIdx - 1] : null,
        monthsList[alertedMonthIdx],
        alertedMonthIdx < monthsList.length - 1 ? monthsList[alertedMonthIdx + 1] : null,
      ].filter(Boolean)
    : [];

  const selectedBlock = selectedBlockIdx >= 0 && selectedBlockIdx < activeBlocks.length
    ? activeBlocks[selectedBlockIdx]
    : null;
  const isSelectedAlertedEntry = Boolean(
    isViewingAlertedMonth && (alertedBlockIdx < 0 || selectedBlockIdx < 0 || selectedBlockIdx === alertedBlockIdx)
  );

  const effectiveAppId = String(appIdVal || selectedBlock?.appId || (isSelectedAlertedEntry ? target.appId : "") || "").trim();
  const selectedMeta = classifyBlock(
    selectedBlock || { appId: effectiveAppId, description, status: target.status },
    isAdmin
  );
  const isCommissionBlock = effectiveAppId.toUpperCase().startsWith("PLACE-COMM-");
  const isCommBaseBlock = effectiveAppId.toUpperCase().startsWith("PLACE-EXP-COMMBASE-");
  const isPaidBlock = selectedMeta.isPaid;
  const isRealBill = Boolean(effectiveAppId && !isPlaceholderExpense(effectiveAppId));
  const isDescAmtRecLocked = isActiveMonthLocked || isCommissionBlock || isPaidBlock || isRealBill;
  const isPayDateLocked = isActiveMonthLocked || isCommissionBlock || isPaidBlock;
  const canViewDetails = isRealBill;
  const canSave = Boolean(!isActiveMonthLocked && !isCommissionBlock && !isPaidBlock && resolvedClientInfo.clientId && (activeColKey || activePeriodYm) && (sheetRow || outgoingItemUuid));
  const canDelete = Boolean(!isActiveMonthLocked && !isCommissionBlock && resolvedClientInfo.clientId && (activeColKey || activePeriodYm) && (sheetRow || outgoingItemUuid));
  const movableMonths = monthsList.filter(
    (m) => m?.colLetter && m.colLetter !== activeColKey && (isAdmin || !m.isoMonth || !reconciledYmsSet.has(m.isoMonth))
  );
  const defaultMoveCol =
    (!isViewingAlertedMonth && effectiveAlertedCol && movableMonths.some((m) => m.colLetter === effectiveAlertedCol)
      ? effectiveAlertedCol
      : "") ||
    (activeMonthIdx >= 0 && monthsList[activeMonthIdx + 1]?.colLetter && movableMonths.some((m) => m.colLetter === monthsList[activeMonthIdx + 1].colLetter)
      ? monthsList[activeMonthIdx + 1].colLetter
      : "") ||
    (activeMonthIdx > 0 && monthsList[activeMonthIdx - 1]?.colLetter && movableMonths.some((m) => m.colLetter === monthsList[activeMonthIdx - 1].colLetter)
      ? monthsList[activeMonthIdx - 1].colLetter
      : "") ||
    movableMonths[0]?.colLetter ||
    "";
  const selectedDestMonth =
    movableMonths.find((m) => m.colLetter === moveTargetCol) || movableMonths[0] || null;
  const destDefaultDates = selectedDestMonth
    ? computeDefaultDatesForMonth(
        selectedDestMonth,
        matchedContractorObj?.invTiming || "Curr",
        matchedContractorObj?.payTiming || "Curr"
      )
    : { rec: "", pay: "" };
  const isDestAlertedMonth = Boolean(selectedDestMonth && effectiveAlertedCol && selectedDestMonth.colLetter === effectiveAlertedCol);
  const destBlocksForPreview = selectedDestMonth
    ? (isDestAlertedMonth
        ? existingBlocks
        : (Array.isArray(matchedContractorObj?.cells?.[selectedDestMonth.colLetter]?.blocks)
            ? matchedContractorObj.cells[selectedDestMonth.colLetter].blocks
            : []))
    : [];
  const alertedBlockForReconcile = alertedBlockIdx >= 0 && alertedBlockIdx < existingBlocks.length
    ? existingBlocks[alertedBlockIdx]
    : null;
  const reconcilePreview = selectedMeta.isRealBill && selectedDestMonth
    ? reconcileDestPlaceholdersWithMovedBill(destBlocksForPreview, parseAmtNum(selectedBlock?.amount), {
        targetAlertAppId: isDestAlertedMonth ? (alertedBlockForReconcile?.appId || target.appId || "") : "",
      })
    : null;
  const canReconcileDest = Boolean(reconcilePreview && reconcilePreview.absorbedAmount > 0.005);
  const canMove = Boolean(
    !isActiveMonthLocked &&
      !isCommissionBlock &&
      resolvedClientInfo.clientId &&
      (sheetRow || outgoingItemUuid) &&
      activeColKey &&
      movableMonths.length > 0 &&
      activeBlocks.length > 0 &&
      selectedBlock
  );

  const contractorDisplayName = target.contractor || matchedContractorObj?.name || "Contractor / overhead expense";
  const clientDisplayName = resolvedClientInfo.client?.clientName || target.client?.clientName || target.clientName || "";

  const applyEntrySelection = (idx) => {
    const blk = activeBlocks[idx];
    if (!blk) return;
    setSelectedBlockIdx(idx);
    hydrateEditorFromBlock(blk, target);
    setConfirmingDelete(false);
    setMovingMonthMode(false);
    setMoveTargetCol("");
    setReconcileDestPlaceholder(true);
    setMovedMessage("");
    setOperationError("");
    setSavedMessage("");
    setDeletedMessage("");
    userEditedRef.current = false;
    setSwitchWarning(null);
  };

  const requestSelectEntry = (idx) => {
    if (isActiveMonthLocked) return;
    if (idx === selectedBlockIdx) return;
    if (userEditedRef.current) {
      setSwitchWarning({
        message: "Save or discard your edits before switching entries.",
        onConfirm: () => applyEntrySelection(idx),
      });
      return;
    }
    applyEntrySelection(idx);
  };

  const applyMonthSwitch = (nextCol) => {
    const nextBlocks = nextCol === effectiveAlertedCol
      ? existingBlocks
      : (Array.isArray(matchedContractorObj?.cells?.[nextCol]?.blocks)
          ? matchedContractorObj.cells[nextCol].blocks
          : []);
    const nextIdx = nextCol === effectiveAlertedCol
      ? (alertedBlockIdx >= 0 && alertedBlockIdx < nextBlocks.length ? alertedBlockIdx : (nextBlocks.length > 0 ? 0 : -1))
      : (nextBlocks.length > 0 ? 0 : -1);
    setActiveColLetter(nextCol);
    setSelectedBlockIdx(nextIdx);
    hydrateEditorFromBlock(nextIdx >= 0 ? nextBlocks[nextIdx] : null, target);
    setConfirmingDelete(false);
    setMovingMonthMode(false);
    setMoveTargetCol("");
    setReconcileDestPlaceholder(true);
    setMovedMessage("");
    setSavedMessage("");
    setDeletedMessage("");
    setOperationError("");
    setSwitchWarning(null);
    userEditedRef.current = false;
  };

  const requestSwitchMonth = (nextCol) => {
    if (!nextCol || nextCol === activeColKey) return;
    if (userEditedRef.current) {
      setSwitchWarning({
        message: "Save or discard your edits before switching months.",
        onConfirm: () => applyMonthSwitch(nextCol),
      });
      return;
    }
    applyMonthSwitch(nextCol);
  };

  const requestStartMove = () => {
    if (!canMove) return;
    if (hasFormChanges) {
      setSwitchWarning({
        message: "Save or discard your edits before moving this entry.",
        onConfirm: () => {
          if (selectedBlock) {
            hydrateEditorFromBlock(selectedBlock, target);
          }
          userEditedRef.current = false;
          setSwitchWarning(null);
          setConfirmingDelete(false);
          setOperationError("");
          setMoveTargetCol(defaultMoveCol);
          setReconcileDestPlaceholder(true);
          setMovingMonthMode(true);
        },
      });
      return;
    }
    setConfirmingDelete(false);
    setOperationError("");
    setMoveTargetCol(defaultMoveCol);
    setReconcileDestPlaceholder(true);
    setMovingMonthMode(true);
  };

  const syncLocalContractorCell = (updatedBlocks, newCellTotal, targetCol = activeColKey) => {
    if (!targetCol) return;
    setMatchedContractorObj((prev) => {
      if (!prev) return prev;
      const prevCell = prev.cells?.[targetCol] || {};
      return {
        ...prev,
        cells: {
          ...(prev.cells || {}),
          [targetCol]: {
            ...prevCell,
            blocks: updatedBlocks,
            numericValue: newCellTotal,
            value: fmtMoney(newCellTotal, currencySymbol),
          },
        },
      };
    });
  };

  const handleSaveOutgoings = async () => {
    if (!canSave || !hasFormChanges) return;
    setSaving(true);
    setSavedMessage("");
    setOperationError("");

    try {
      const parsedAmount = parseAmtNum(amountVal);
      const formattedRec = recDateVal ? toSheetDateFormat(recDateVal) : "";
      const formattedPay = payDateVal ? toSheetDateFormat(payDateVal) : "";

      let blocks;
      let promotedAppId = null;
      let updatedBlock = null;

      if (activeBlocks && activeBlocks.length > 0) {
        const idxToUpdate = selectedBlockIdx >= 0 && selectedBlockIdx < activeBlocks.length ? selectedBlockIdx : 0;
        blocks = activeBlocks.map((b, i) => {
          if (i !== idxToUpdate) return b;
          const bMeta = classifyBlock(b, isAdmin);
          const nextBlock = bMeta.isRealBill
            ? {
                ...b,
                payDate: formattedPay,
              }
            : {
                ...b,
                appId: b.appId || appIdVal || "UNRECON-GAP",
                amount: parsedAmount,
                description: description.trim() || target.contractor || "Expense",
                recDate: formattedRec,
                payDate: formattedPay,
                status: b.status || "pending",
              };
          if (!bMeta.isRealBill && isUnreconGapExpenseId(nextBlock.appId)) {
            const promoted = promoteEditedGapPlaceholderBlock(nextBlock, {
              contractorName: target.contractor || "",
              monthLabel: activeMonthLabel || target.month || "",
              periodYm: activePeriodYm,
            });
            promotedAppId = promoted.appId;
            updatedBlock = promoted;
            return promoted;
          }
          updatedBlock = nextBlock;
          return nextBlock;
        });
      } else {
        let singleBlock = {
          appId: appIdVal || target.appId || "UNRECON-GAP",
          amount: parsedAmount,
          description: description.trim() || target.contractor || "Expense",
          recDate: formattedRec,
          payDate: formattedPay,
          status: "pending",
        };
        if (isUnreconGapExpenseId(singleBlock.appId)) {
          singleBlock = promoteEditedGapPlaceholderBlock(singleBlock, {
            contractorName: target.contractor || "",
            monthLabel: activeMonthLabel || target.month || "",
            periodYm: activePeriodYm,
          });
          promotedAppId = singleBlock.appId;
        }
        updatedBlock = singleBlock;
        blocks = [singleBlock];
      }

      const newCellTotal =
        Math.round(blocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_note",
          clientId: resolvedClientInfo.clientId,
          clientName: clientDisplayName,
          contractorName: target.contractor || description,
          ...(sheetRow && activeColKey ? { cellRef: `${activeColKey}${sheetRow}` } : {}),
          ...(activeColKey ? { colLetter: activeColKey } : {}),
          ...(activePeriodYm ? { periodYm: activePeriodYm } : {}),
          ...(sheetRow ? { sheetRow } : {}),
          ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
          cellTotal: newCellTotal,
          blocks
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to update outgoings entry");

      if (promotedAppId) setAppIdVal(promotedAppId);
      if (isViewingAlertedMonth) setExistingBlocks(blocks);
      syncLocalContractorCell(blocks, newCellTotal, activeColKey);
      setInitialFormSnapshot({
        description: updatedBlock?.description ?? (description.trim() || target.contractor || "Expense"),
        amountVal: updatedBlock?.amount !== undefined && updatedBlock?.amount !== null
          ? String(updatedBlock.amount)
          : String(parsedAmount),
        recDateVal: updatedBlock?.recDate ?? formattedRec,
        payDateVal: updatedBlock?.payDate ?? formattedPay,
      });
      userEditedRef.current = false;
      setSwitchWarning(null);
      setOperationError("");

      const saveResolve = isStaleOutgoingsAlertResolvedBySave({
        alertType: target.sourceProactiveAlert?.alertType || "",
        updatedBlock,
        isAlertedEntry: isSelectedAlertedEntry,
      });

      if (typeof onSaved === "function") {
        try {
          onSaved({
            target,
            blocks: isViewingAlertedMonth ? blocks : existingBlocks,
            cellTotal: isViewingAlertedMonth
              ? newCellTotal
              : Math.round(existingBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100,
            isAlertedEntry: isSelectedAlertedEntry,
            updatedBlock,
            resolvedAlert: saveResolve.resolved,
            resolutionMessage: saveResolve.resolution,
          });
        } catch (e) {
          console.error("OutgoingsDetailModal onSaved error:", e);
        }
      }

      if (isSelectedAlertedEntry && typeof onClose === "function") {
        onClose(true);
      } else {
        setSavedMessage(saveResolve.resolved ? "Entry updated — alert cleared" : "Entry updated");
      }
    } catch (err) {
      const msg = "Error saving outgoings entry: " + (err?.message || "Unknown error");
      setOperationError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteOutgoings = async () => {
    if (!canDelete) return;
    setDeleting(true);
    setSavedMessage("");
    setOperationError("");

    try {
      const idxToRemove = selectedBlockIdx >= 0 && selectedBlockIdx < activeBlocks.length
        ? selectedBlockIdx
        : 0;
      const deletingAlertedEntry = isSelectedAlertedEntry;
      const updatedBlocks = activeBlocks.length > 0
        ? activeBlocks.filter((_, i) => i !== idxToRemove)
        : [];

      const newCellTotal =
        Math.round(updatedBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_note",
          clientId: resolvedClientInfo.clientId,
          clientName: clientDisplayName,
          contractorName: target.contractor || description,
          ...(sheetRow && activeColKey ? { cellRef: `${activeColKey}${sheetRow}` } : {}),
          ...(activeColKey ? { colLetter: activeColKey } : {}),
          ...(activePeriodYm ? { periodYm: activePeriodYm } : {}),
          ...(sheetRow ? { sheetRow } : {}),
          ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
          cellTotal: newCellTotal,
          blocks: updatedBlocks,
          ...(updatedBlocks.length === 0 ? { topNote: "" } : {})
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to delete outgoings entry");

      if (isViewingAlertedMonth) setExistingBlocks(updatedBlocks);
      syncLocalContractorCell(updatedBlocks, newCellTotal, activeColKey);
      setConfirmingDelete(false);
      userEditedRef.current = false;
      setSwitchWarning(null);
      setOperationError("");

      if (deletingAlertedEntry) {
        setDeletedMessage("Expense deleted");
        onDeleted?.({ ...target, sheetRow });
        setTimeout(() => {
          onClose(true);
        }, 600);
      } else if (isViewingAlertedMonth) {
        // Removed a sibling entry in the alerted month: never resolve the still-active alert
        let nextAlertedIdx = alertedBlockIdx;
        if (idxToRemove < alertedBlockIdx) {
          nextAlertedIdx = alertedBlockIdx - 1;
        }
        if (nextAlertedIdx >= updatedBlocks.length) {
          nextAlertedIdx = updatedBlocks.length - 1;
        }
        setAlertedBlockIdx(nextAlertedIdx);
        setSelectedBlockIdx(nextAlertedIdx);
        hydrateEditorFromBlock(nextAlertedIdx >= 0 ? updatedBlocks[nextAlertedIdx] : null, target);
        setDeletedMessage("Entry removed");
        if (typeof onSaved === "function") {
          try {
            onSaved({
              target,
              blocks: updatedBlocks,
              cellTotal: newCellTotal,
              isAlertedEntry: false,
              updatedBlock: nextAlertedIdx >= 0 ? updatedBlocks[nextAlertedIdx] : null,
            });
          } catch (e) {
            console.error("OutgoingsDetailModal onSaved error:", e);
          }
        }
      } else {
        // Removed an entry in an adjacent month: leave alerted month & alert untouched
        const nextIdx = updatedBlocks.length > 0 ? Math.min(idxToRemove, updatedBlocks.length - 1) : -1;
        setSelectedBlockIdx(nextIdx);
        hydrateEditorFromBlock(nextIdx >= 0 ? updatedBlocks[nextIdx] : null, target);
        setDeletedMessage("Entry removed");
        if (typeof onSaved === "function") {
          try {
            onSaved({
              target,
              blocks: existingBlocks,
              cellTotal: Math.round(existingBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100,
              isAlertedEntry: false,
              updatedBlock: null,
            });
          } catch (e) {
            console.error("OutgoingsDetailModal onSaved error:", e);
          }
        }
      }
    } catch (err) {
      const msg = "Error deleting outgoings entry: " + (err?.message || "Unknown error");
      setOperationError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setDeleting(false);
    }
  };

  const handleMoveToMonth = async () => {
    if (!canMove || !selectedDestMonth || moving || saving || deleting) return;
    setMoving(true);
    setMovedMessage("");
    setSavedMessage("");
    setDeletedMessage("");
    setOperationError("");

    try {
      const idxToMove = selectedBlockIdx >= 0 && selectedBlockIdx < activeBlocks.length
        ? selectedBlockIdx
        : 0;
      const sourceBlock = activeBlocks[idxToMove];
      if (!sourceBlock) throw new Error("Could not find the selected entry to move.");
      const movingAlertedEntry = isSelectedAlertedEntry;
      const remainingSourceBlocks = activeBlocks.filter((_, i) => i !== idxToMove);

      const destCol = selectedDestMonth.colLetter;
      const destPeriodYm = String(selectedDestMonth.isoMonth || "").trim();
      const destMonthLabel = selectedDestMonth.label || formatIsoMonthShort(destPeriodYm);
      const destCellInfo = matchedContractorObj?.cells?.[destCol] || null;
      const destExistingBlocks = isDestAlertedMonth
        ? existingBlocks
        : (Array.isArray(destCellInfo?.blocks) ? destCellInfo.blocks : []);

      const applyReconcile = Boolean(canReconcileDest && reconcileDestPlaceholder && reconcilePreview);
      const destBaseBlocks = applyReconcile ? reconcilePreview.reconciledBlocks : destExistingBlocks;

      const movedBlock = prepareBlockForMonthMove(sourceBlock, {
        contractorName: target.contractor || matchedContractorObj?.name || "",
        destMonthLabel,
        destPeriodYm,
        destRecDate: destDefaultDates.rec,
        destPayDate: destDefaultDates.pay,
      });
      const nextDestBlocks = [...destBaseBlocks, movedBlock];

      const newSourceTotal =
        Math.round(remainingSourceBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;
      const newDestTotal =
        Math.round(nextDestBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

      const sourceTopNote = String(activeCellInfo?.topNote || "").trim();
      const destTopNote = String(destCellInfo?.topNote || "").trim();
      const contractorNamePayload = target.contractor || matchedContractorObj?.name || description;

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_notes_batch",
          clientId: resolvedClientInfo.clientId,
          clientName: clientDisplayName,
          updates: [
            {
              ...(sheetRow ? { sheetRow } : {}),
              ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
              ...(isValidBatchColLetter(activeColKey) ? { colLetter: activeColKey } : {}),
              ...(activePeriodYm ? { periodYm: activePeriodYm } : {}),
              contractorName: contractorNamePayload,
              blocks: remainingSourceBlocks,
              topNote: sourceTopNote,
            },
            {
              ...(sheetRow ? { sheetRow } : {}),
              ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
              ...(isValidBatchColLetter(destCol) ? { colLetter: destCol } : {}),
              ...(destPeriodYm ? { periodYm: destPeriodYm } : {}),
              contractorName: contractorNamePayload,
              blocks: nextDestBlocks,
              topNote: destTopNote,
            },
          ],
        }),
      });

      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to move expense to destination month");
      }

      if (isViewingAlertedMonth) {
        setExistingBlocks(remainingSourceBlocks);
      } else if (isDestAlertedMonth) {
        setExistingBlocks(nextDestBlocks);
      }
      setMatchedContractorObj((prev) => {
        if (!prev) return prev;
        const prevSrc = prev.cells?.[activeColKey] || {};
        const prevDest = prev.cells?.[destCol] || {};
        return {
          ...prev,
          cells: {
            ...(prev.cells || {}),
            [activeColKey]: {
              ...prevSrc,
              blocks: remainingSourceBlocks,
              numericValue: newSourceTotal,
              value: fmtMoney(newSourceTotal, currencySymbol),
              topNote: sourceTopNote,
            },
            [destCol]: {
              ...prevDest,
              blocks: nextDestBlocks,
              numericValue: newDestTotal,
              value: fmtMoney(newDestTotal, currencySymbol),
              topNote: destTopNote,
            },
          },
        };
      });

      setMovingMonthMode(false);
      setReconcileDestPlaceholder(true);
      setConfirmingDelete(false);
      setSwitchWarning(null);
      setOperationError("");
      userEditedRef.current = false;

      const resolvedByReconcile = Boolean(
        !movingAlertedEntry && isDestAlertedMonth && applyReconcile && reconcilePreview?.alertedPlaceholderCleared
      );

      if (movingAlertedEntry || resolvedByReconcile) {
        const resolutionMessage = resolvedByReconcile
          ? `Moved ${fmtMoney(parseAmtNum(sourceBlock.amount), currencySymbol)} bill from ${activeMonthLabel} to ${destMonthLabel} and cleared matching placeholder`
          : `Moved expense from ${activeMonthLabel} to ${destMonthLabel}`;
        setMovedMessage(
          resolvedByReconcile
            ? `Moved to ${destMonthLabel} — alert cleared`
            : `Moved to ${destMonthLabel}`
        );
        onMoved?.({
          ...target,
          sheetRow,
          fromMonth: alertedMonthLabel,
          toMonth: destMonthLabel,
          toPeriodYm: destPeriodYm,
          movedBlock,
          resolvedAlert: true,
          resolutionMessage,
        });
        setTimeout(() => {
          onClose(true);
        }, 700);
      } else {
        if (isViewingAlertedMonth) {
          let nextAlertedIdx = alertedBlockIdx;
          if (idxToMove < alertedBlockIdx) {
            nextAlertedIdx = alertedBlockIdx - 1;
          }
          if (nextAlertedIdx >= remainingSourceBlocks.length) {
            nextAlertedIdx = remainingSourceBlocks.length - 1;
          }
          setAlertedBlockIdx(nextAlertedIdx);
          setSelectedBlockIdx(nextAlertedIdx);
          hydrateEditorFromBlock(nextAlertedIdx >= 0 ? remainingSourceBlocks[nextAlertedIdx] : null, target);
        } else {
          if (isDestAlertedMonth) {
            const nextAlertedIdx = findAlertedBlockIndex(nextDestBlocks, target);
            setAlertedBlockIdx(nextAlertedIdx);
          }
          const nextIdx = remainingSourceBlocks.length > 0 ? Math.min(idxToMove, remainingSourceBlocks.length - 1) : -1;
          setSelectedBlockIdx(nextIdx);
          hydrateEditorFromBlock(nextIdx >= 0 ? remainingSourceBlocks[nextIdx] : null, target);
        }
        setMovedMessage(`Entry moved to ${destMonthLabel}`);
        if (typeof onSaved === "function") {
          try {
            const refreshedAlertedBlocks = isViewingAlertedMonth
              ? remainingSourceBlocks
              : (isDestAlertedMonth ? nextDestBlocks : existingBlocks);
            const refreshedAlertedTotal = isViewingAlertedMonth
              ? newSourceTotal
              : (isDestAlertedMonth
                  ? newDestTotal
                  : Math.round(existingBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100);
            onSaved({
              target,
              blocks: refreshedAlertedBlocks,
              cellTotal: refreshedAlertedTotal,
              isAlertedEntry: false,
              updatedBlock: null,
            });
          } catch (e) {
            console.error("OutgoingsDetailModal onSaved error:", e);
          }
        }
      }
    } catch (err) {
      const msg = "Error moving expense: " + (err?.message || "Unknown error");
      setOperationError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setMoving(false);
    }
  };

  const openBillDetails = (details) => {
    if (!details?.expenseId) return;
    setViewingBillDetails({
      expenseId: details.expenseId,
      reference: details.reference || "",
      description: details.description || "",
      supplierName: details.supplierName || target.contractor || matchedContractorObj?.name || "",
      amount: parseAmtNum(details.amount),
      date: details.date || "",
      datePaid: details.datePaid || "",
      status: details.status || "",
    });
  };

  const unassignedBills = Array.isArray(relatedData?.unassignedBills) ? relatedData.unassignedBills : [];
  const jobDirectCosts = Array.isArray(relatedData?.jobDirectCosts) ? relatedData.jobDirectCosts : [];
  const otherContractorRows = Array.isArray(relatedData?.otherContractorRows) ? relatedData.otherContractorRows : [];
  const totalRelatedFound = Number(relatedData?.totalFound ?? (unassignedBills.length + jobDirectCosts.length + otherContractorRows.length)) || 0;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Expense details"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.65)",
        zIndex: 1100,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 20),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose(false);
      }}
    >
      <div
        className="outgoings-detail-modal-card"
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(95vw, 760px)",
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(92dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 25px 50px -12px rgba(0,0,0,0.35)",
          overflow: "hidden"
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: mobileViewport ? "12px 16px" : "16px 24px",
            borderBottom: "1px solid #e2e8f0",
            background: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexShrink: 0
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "10px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "700",
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fde68a"
                }}
              >
                {isAdmin ? "Outgoings contractor" : "Contractor"}
              </span>
              <h2 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0f172a" }}>
                {viewingBillDetails ? "Bill details" : contractorDisplayName}
              </h2>
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "3px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>
                {isAdmin ? (
                  <>
                    Outgoings tab{target.month ? ` · ${target.month}` : ""}{cellCoordDisplay ? ` · ${cellCoordDisplay}` : ""}
                    {clientDisplayName ? ` (${clientDisplayName})` : ""}
                  </>
                ) : (
                  <>
                    {target.month || "Expense"}
                    {clientDisplayName ? ` (${clientDisplayName})` : ""}
                  </>
                )}
              </span>
              {loadingCellData && (
                <span style={{ color: "#0284c7", fontSize: "var(--pma-text-xs, 11px)", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                  <Spinner size={10} color="#0284c7" /> {isAdmin ? "Loading month context…" : "Loading expense details…"}
                </span>
              )}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            {viewingBillDetails && (
              <button
                type="button"
                onClick={() => setViewingBillDetails(null)}
                style={{
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "6px 12px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  color: "#334155",
                  cursor: "pointer"
                }}
              >
                Back to expense
              </button>
            )}
            <button
              type="button"
              onClick={() => onClose(false)}
              style={{
                background: "#f1f5f9",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                padding: "6px 14px",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "600",
                color: "#475569",
                cursor: "pointer"
              }}
            >
              Close
            </button>
          </div>
        </div>

        {/* Content */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "18px 24px",
            overscrollBehavior: "contain"
          }}
        >
          {viewingBillDetails ? (
            <ExpenseDetailsContent
              expenseId={viewingBillDetails.expenseId}
              reference={viewingBillDetails.reference}
              description={viewingBillDetails.description}
              clientId={resolvedClientInfo.clientId || ""}
              clientName={clientDisplayName}
              fallbackSummary={{
                supplierName: viewingBillDetails.supplierName,
                description: viewingBillDetails.description,
                amount: viewingBillDetails.amount,
                date: viewingBillDetails.date,
                datePaid: viewingBillDetails.datePaid,
                status: viewingBillDetails.status,
              }}
              surface="pma"
              isAdmin={isAdmin}
            />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              {/* Dirty edit switch guard */}
              {switchWarning && (
                <div
                  style={{
                    background: "#fffbeb",
                    border: "1px solid #fcd34d",
                    borderRadius: "8px",
                    padding: "10px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#92400e",
                  }}
                >
                  <span>{switchWarning.message}</span>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button
                      type="button"
                      onClick={() => switchWarning.onConfirm?.()}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "5px",
                        border: "1px solid #d97706",
                        background: "#ffffff",
                        color: "#92400e",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: "600",
                        cursor: "pointer",
                      }}
                    >
                      Discard edits
                    </button>
                    <button
                      type="button"
                      onClick={() => setSwitchWarning(null)}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: "600",
                        cursor: "pointer",
                      }}
                    >
                      Keep editing
                    </button>
                  </div>
                </div>
              )}

              {/* Option A: Adjacent months strip */}
              {adjacentMonths.length > 1 && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: `repeat(${adjacentMonths.length}, minmax(0, 1fr))`,
                    gap: "8px",
                  }}
                >
                  {adjacentMonths.map((m) => {
                    const isAlertedM = m.colLetter === effectiveAlertedCol;
                    const isActiveM = m.colLetter === activeColKey;
                    const mCell = matchedContractorObj?.cells?.[m.colLetter] || null;
                    const mBlocks = isAlertedM ? existingBlocks : (Array.isArray(mCell?.blocks) ? mCell.blocks : []);
                    const mSum = summarizeBlocks(mCell, mBlocks, isAdmin);
                    return (
                      <button
                        key={m.colLetter}
                        type="button"
                        onClick={() => requestSwitchMonth(m.colLetter)}
                        style={{
                          textAlign: "left",
                          padding: "8px 11px",
                          borderRadius: "8px",
                          border: isActiveM ? "1.5px solid #2563eb" : "1px solid #e2e8f0",
                          background: isActiveM ? "#eff6ff" : "#f8fafc",
                          cursor: isActiveM ? "default" : "pointer",
                          transition: "border-color 0.12s ease, background 0.12s ease",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: isActiveM ? "#1d4ed8" : "#334155" }}>
                            {m.label || formatIsoMonthShort(m.isoMonth)}
                          </span>
                          {isAlertedM && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: "700",
                                padding: "1px 6px",
                                borderRadius: "999px",
                                background: "#fef3c7",
                                color: "#92400e",
                                border: "1px solid #fde68a",
                              }}
                            >
                              Alerted
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "700", color: "#0f172a", marginTop: "3px" }}>
                          {fmtMoney(mSum.headlineTotal, currencySymbol)}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "1px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {mSum.shortBreakdown}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Adjacent month context notice */}
              {!isViewingAlertedMonth && (
                <div
                  style={{
                    background: isActiveMonthLocked ? "#fffbeb" : "#f0f9ff",
                    border: isActiveMonthLocked ? "1px solid #fde68a" : "1px solid #bae6fd",
                    borderRadius: "8px",
                    padding: "8px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: isActiveMonthLocked ? "#92400e" : "#0369a1",
                  }}
                >
                  <span>
                    {isActiveMonthLocked ? (
                      <>
                        Viewing <strong>{activeMonthLabel}</strong> (reconciled actuals — locked).
                      </>
                    ) : (
                      <>
                        Viewing <strong>{activeMonthLabel}</strong> (alert is in <strong>{alertedMonthLabel}</strong>).
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => requestSwitchMonth(effectiveAlertedCol)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: "5px",
                      border: isActiveMonthLocked ? "1px solid #fcd34d" : "1px solid #7dd3fc",
                      background: "#ffffff",
                      color: isActiveMonthLocked ? "#92400e" : "#0369a1",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    Back to {alertedMonthLabel} (alerted)
                  </button>
                </div>
              )}

              {/* Month summary strip */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.04em", color: "#64748b" }}>
                    Month summary · {activeMonthLabel}
                  </div>
                  {activeSummary.hasHeadlineMismatch && (
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: "600",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: "#fffbeb",
                        color: "#92400e",
                        border: "1px solid #fde68a",
                      }}
                    >
                      Unitemised difference: {fmtMoney(activeSummary.diff, currencySymbol)}
                    </span>
                  )}
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: "10px" }}>
                  <div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      {isAdmin ? "Cell total" : "Month total"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
                      {fmtMoney(activeSummary.headlineTotal, currencySymbol)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      Received / paid ({activeSummary.receivedPaidCount})
                    </div>
                    <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: activeSummary.receivedPaidCount > 0 ? "#166534" : "#64748b" }}>
                      {fmtMoney(activeSummary.receivedPaidTotal, currencySymbol)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      Placeholders / gaps ({activeSummary.placeholderGapCount})
                    </div>
                    <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: activeSummary.placeholderGapCount > 0 ? "#9a3412" : "#64748b" }}>
                      {fmtMoney(activeSummary.placeholderGapTotal, currencySymbol)}
                    </div>
                  </div>
                  {activeSummary.commissionCount > 0 && (
                    <div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                        Commissions ({activeSummary.commissionCount})
                      </div>
                      <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#3730a3" }}>
                        {fmtMoney(activeSummary.commissionTotal, currencySymbol)}
                      </div>
                    </div>
                  )}
                </div>

                {activeTopNote && (
                  <div
                    style={{
                      padding: "7px 10px",
                      borderRadius: "6px",
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      fontSize: "var(--pma-text-sm, 12px)",
                      color: "#334155",
                      lineHeight: "1.4",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    <strong style={{ color: "#475569" }}>Month note:</strong> {isAdmin ? activeTopNote : sanitizeSpreadsheetTerms(stripRowInfo(activeTopNote))}
                  </div>
                )}
              </div>

              {/* Entries in [Month] list */}
              <div
                style={{
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  overflow: "hidden",
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    padding: "10px 14px",
                    background: "#f8fafc",
                    borderBottom: "1px solid #e2e8f0",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#1e293b" }}>
                    Entries in {activeMonthLabel} ({activeBlocks.length})
                  </span>
                  {canEditActiveMonth && activeBlocks.length > 1 && (
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      Click an entry to select below
                    </span>
                  )}
                </div>

                {loadingCellData && activeBlocks.length === 0 ? (
                  <div style={{ padding: "14px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", display: "flex", alignItems: "center", gap: "8px" }}>
                    <Spinner size={12} color="#0284c7" /> Loading entries for {activeMonthLabel}…
                  </div>
                ) : activeBlocks.length === 0 ? (
                  <div style={{ padding: "14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                    No entries recorded in {activeMonthLabel} for {contractorDisplayName}.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {activeBlocks.map((b, idx) => {
                      const bMeta = classifyBlock(b, isAdmin);
                      const isAlertedRow = isViewingAlertedMonth && idx === alertedBlockIdx;
                      const isSelectedRow = canEditActiveMonth && idx === selectedBlockIdx;
                      const showAppId = Boolean(bMeta.appId && (bMeta.isRealBill || isAdmin));
                      const bAmt = parseAmtNum(b?.amount);

                      return (
                        <div
                          key={`${bMeta.appId || "entry"}-${idx}`}
                          onClick={canEditActiveMonth ? () => requestSelectEntry(idx) : undefined}
                          style={{
                            padding: "10px 14px",
                            borderBottom: idx < activeBlocks.length - 1 ? "1px solid #f1f5f9" : "none",
                            background: isSelectedRow ? "#eff6ff" : (isAlertedRow ? "#fffbeb" : "#ffffff"),
                            borderLeft: isSelectedRow ? "3px solid #2563eb" : (isAlertedRow ? "3px solid #f59e0b" : "3px solid transparent"),
                            cursor: canEditActiveMonth ? "pointer" : "default",
                            display: "flex",
                            flexDirection: "column",
                            gap: "4px",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                  fontWeight: "700",
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  whiteSpace: "nowrap",
                                  ...bMeta.badgeStyle,
                                }}
                              >
                                {bMeta.badgeLabel}
                              </span>
                              {isAlertedRow && (
                                <span
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: "700",
                                    padding: "2px 7px",
                                    borderRadius: "999px",
                                    background: "#fef3c7",
                                    color: "#92400e",
                                    border: "1px solid #fcd34d",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Alerted entry
                                </span>
                              )}
                              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a" }}>
                                {b?.description || (bMeta.isRealBill ? bMeta.appId : "Entry")}
                              </span>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                              <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "700", color: "#0f172a" }}>
                                {fmtMoney(bAmt, currencySymbol)}
                              </span>
                              {bMeta.isRealBill && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openBillDetails({
                                      expenseId: bMeta.appId,
                                      reference: b?.reference || "",
                                      description: b?.description || "",
                                      supplierName: target.contractor || matchedContractorObj?.name || "",
                                      amount: bAmt,
                                      date: b?.recDate || "",
                                      datePaid: b?.payDate || "",
                                      status: b?.status || "",
                                    });
                                  }}
                                  style={{
                                    padding: "3px 8px",
                                    borderRadius: "5px",
                                    border: "1px solid #93c5fd",
                                    background: "#ffffff",
                                    color: "#1d4ed8",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: "600",
                                    cursor: "pointer",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  View bill details
                                </button>
                              )}
                            </div>
                          </div>

                          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                            {b?.recDate && <span>Received: {b.recDate}</span>}
                            {b?.payDate && <span>Pay date: {b.payDate}</span>}
                            {showAppId && (
                              <span style={{ fontFamily: bMeta.isPlaceholder ? "inherit" : "monospace", color: "#475569" }}>
                                ID: {bMeta.appId}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {activeBlocks.length === 1 && isViewingAlertedMonth && (
                      <div
                        style={{
                          padding: "9px 14px",
                          background: "#f8fafc",
                          borderTop: "1px solid #f1f5f9",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#64748b",
                        }}
                      >
                        No other entries are sitting in {activeMonthLabel} for {contractorDisplayName}.
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Selected-entry editor (enabled for unlocked months) */}
              {canEditActiveMonth && (activeBlocks.length > 0 || isViewingAlertedMonth) && (
                <>
                  {isViewingAlertedMonth && (target.daysOverdue || target.weeksAgo) && (
                    <div
                      style={{
                        background: "#fffbeb",
                        border: "1px solid #fde68a",
                        borderRadius: "8px",
                        padding: "11px 14px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        color: "#92400e",
                        lineHeight: "1.4",
                      }}
                    >
                      <strong>
                        {target.isGapBlock === false
                          ? "Unreceived contractor placeholder overdue"
                          : "Overdue contractor balance"}
                      </strong>
                      <div>
                        This entry has expected date <strong>{target.recDate ? toSheetDateFormat(target.recDate) : "overdue"}</strong>{" "}
                        ({Number(target.daysOverdue) > 0 && Number(target.daysOverdue) < 14
                          ? `${target.daysOverdue} days overdue`
                          : `${target.weeksAgo} weeks overdue`} without reconciliation).
                      </div>
                    </div>
                  )}

                  {isViewingAlertedMonth && target.changes && target.changes.length > 0 && (
                    <div
                      style={{
                        background: "#f0f9ff",
                        border: "1px solid #bae6fd",
                        borderRadius: "8px",
                        padding: "11px 14px"
                      }}
                    >
                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0369a1", marginBottom: "6px" }}>
                        Date changes
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        {target.changes.map((ch, idx) => (
                          <span
                            key={idx}
                            style={{
                              padding: "3px 8px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: "600",
                              background: "#ffffff",
                              color: "#0369a1",
                              border: "1px solid #bae6fd"
                            }}
                          >
                            {ch.label}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      padding: "14px 16px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "12px", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.04em", color: "#64748b" }}>
                          Selected entry
                        </span>
                        <span
                          style={{
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: "700",
                            padding: "1px 7px",
                            borderRadius: "999px",
                            ...selectedMeta.badgeStyle,
                          }}
                        >
                          {selectedMeta.badgeLabel}
                        </span>
                        {isSelectedAlertedEntry && existingBlocks.length > 1 && (
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: "700",
                              padding: "1px 7px",
                              borderRadius: "999px",
                              background: "#fef3c7",
                              color: "#92400e",
                              border: "1px solid #fcd34d",
                            }}
                          >
                            Alerted entry
                          </span>
                        )}
                      </div>
                      {canViewDetails && (
                        <button
                          type="button"
                          onClick={() => openBillDetails({
                            expenseId: effectiveAppId,
                            reference: selectedBlock?.reference || "",
                            description,
                            supplierName: target.contractor || matchedContractorObj?.name || "",
                            amount: amountVal,
                            date: recDateVal,
                            datePaid: payDateVal,
                            status: selectedBlock?.status || target.status || "",
                          })}
                          style={{
                            padding: "4px 10px",
                            background: "#ffffff",
                            border: "1px solid #93c5fd",
                            borderRadius: "6px",
                            color: "#1d4ed8",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: "600",
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                          }}
                        >
                          View bill details
                        </button>
                      )}
                    </div>

                    {isCommissionBlock && (
                      <div
                        style={{
                          background: "#eef2ff",
                          border: "1px solid #c7d2fe",
                          borderRadius: "6px",
                          padding: "8px 12px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#3730a3",
                          fontWeight: 600,
                          marginBottom: "12px",
                        }}
                      >
                        Managed automatically from job commissions. Edit this agreement from the job or Commissions screen.
                      </div>
                    )}

                    {!isCommissionBlock && isPaidBlock && (
                      <div
                        style={{
                          background: "#f0fdf4",
                          border: "1px solid #bbf7d0",
                          borderRadius: "6px",
                          padding: "8px 12px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#166534",
                          marginBottom: "12px",
                        }}
                      >
                        Paid bill synced from accounting software. Fields are locked from editing here.
                      </div>
                    )}

                    {!isCommissionBlock && !isPaidBlock && isRealBill && (
                      <div
                        style={{
                          background: "#eff6ff",
                          border: "1px solid #bfdbfe",
                          borderRadius: "6px",
                          padding: "8px 12px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#1e40af",
                          marginBottom: "12px",
                        }}
                      >
                        Synced from accounting software. Description, amount, and received date are locked; pay date can be updated.
                      </div>
                    )}

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                      <div>
                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Contractor / description
                        </label>
                        <input
                          type="text"
                          disabled={isDescAmtRecLocked}
                          value={description}
                          onChange={(e) => {
                            setDescription(e.target.value);
                            userEditedRef.current = true;
                          }}
                          style={{
                            width: "100%",
                            padding: "6px 8px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            fontSize: "var(--pma-text-input, 13px)",
                            fontWeight: "500",
                            outline: "none",
                            boxSizing: "border-box",
                            background: isDescAmtRecLocked ? "#f8fafc" : "#ffffff",
                            color: isDescAmtRecLocked ? "#475569" : "#0f172a",
                          }}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Amount
                        </label>
                        <input
                          type="text"
                          disabled={isDescAmtRecLocked}
                          value={amountVal}
                          onChange={(e) => {
                            setAmountVal(e.target.value);
                            userEditedRef.current = true;
                          }}
                          placeholder="0.00"
                          style={{
                            width: "100%",
                            padding: "6px 8px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            fontSize: "var(--pma-text-input, 13px)",
                            fontWeight: "600",
                            outline: "none",
                            boxSizing: "border-box",
                            background: isDescAmtRecLocked ? "#f8fafc" : "#ffffff",
                            color: isDescAmtRecLocked ? "#475569" : "#0f172a",
                          }}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Received date
                        </label>
                        {isDescAmtRecLocked ? (
                          <div
                            style={{
                              width: "100%",
                              padding: "6px 8px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-base, 13px)",
                              background: "#f8fafc",
                              color: "#475569",
                              boxSizing: "border-box",
                              minHeight: "31px",
                            }}
                          >
                            {recDateVal ? toSheetDateFormat(recDateVal) : "-"}
                          </div>
                        ) : (
                          <JobDateInput
                            value={recDateVal}
                            onChange={(val) => {
                              setRecDateVal(val);
                              userEditedRef.current = true;
                            }}
                            defaultBorder="1px solid #cbd5e1"
                            defaultBg="#ffffff"
                            style={{ width: "100%", padding: "6px 8px", boxSizing: "border-box" }}
                          />
                        )}
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Pay date
                        </label>
                        {isPayDateLocked ? (
                          <div
                            style={{
                              width: "100%",
                              padding: "6px 8px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-base, 13px)",
                              background: "#f8fafc",
                              color: "#475569",
                              boxSizing: "border-box",
                              minHeight: "31px",
                            }}
                          >
                            {payDateVal ? toSheetDateFormat(payDateVal) : "-"}
                          </div>
                        ) : (
                          <JobDateInput
                            value={payDateVal}
                            onChange={(val) => {
                              setPayDateVal(val);
                              userEditedRef.current = true;
                            }}
                            defaultBorder="1px solid #cbd5e1"
                            defaultBg="#ffffff"
                            style={{ width: "100%", padding: "6px 8px", boxSizing: "border-box" }}
                          />
                        )}
                      </div>
                    </div>

                    {!isCommissionBlock && !isPaidBlock && isRealBill && effectiveAppId && (
                      <DirectCostPaymentTimingSection
                        clientId={resolvedClientInfo?.clientId || ""}
                        clientName={resolvedClientInfo?.clientName || clientDisplayName || ""}
                        contractorEntryId={selectedBlock?.contractorEntryUuid || selectedBlock?.entryId || selectedBlock?.id || null}
                        externalAppId={effectiveAppId}
                        status={selectedBlock?.status || target.status || ""}
                        termsDueDate={selectedBlock?.termsDueDate || ""}
                        effectivePaymentDate={payDateVal || selectedBlock?.payDate || ""}
                        overridePaymentDate={selectedBlock?.overridePaymentDate || ""}
                        overrideNote={selectedBlock?.overrideNote || ""}
                        overrideStatus={selectedBlock?.overrideStatus || ""}
                        paymentDateSource={selectedBlock?.paymentDateSource || ""}
                        isReadOnly={!canEditActiveMonth}
                        onMutated={async (json) => {
                          if (json?.timing?.effectivePaymentDateYmd) {
                            setPayDateVal(
                              toSheetDateFormat(json.timing.effectivePaymentDateYmd) ||
                                json.timing.effectivePaymentDateYmd
                            );
                          }
                          if (typeof onSaved === "function") await onSaved();
                        }}
                      />
                    )}

                    {!isCommissionBlock && isRealBill && effectiveAppId && (
                      <PaymentTranchesSection
                        domain="ap_contractor_entry"
                        clientId={resolvedClientInfo?.clientId || ""}
                        clientName={resolvedClientInfo?.clientName || clientDisplayName || ""}
                        contractorEntryId={selectedBlock?.contractorEntryUuid || selectedBlock?.entryId || selectedBlock?.id || null}
                        externalAppId={effectiveAppId}
                        totalNetAmount={Number(selectedBlock?.amount ?? target?.amount ?? 0)}
                        defaultFirstDateYmd={payDateVal || selectedBlock?.payDate || ""}
                        initialTranches={selectedBlock?.paymentTranches || null}
                        parentStatus={selectedBlock?.status || target?.status || ""}
                        isReadOnly={!canEditActiveMonth}
                        onMutated={async () => {
                          if (typeof onSaved === "function") await onSaved();
                        }}
                      />
                    )}

                    {!isCommissionBlock && isRealBill && effectiveAppId && canEditActiveMonth && (
                      <BillLineSplitterPanel
                        clientId={resolvedClientInfo?.clientId || ""}
                        clientName={resolvedClientInfo?.clientName || clientDisplayName || ""}
                        externalAppId={effectiveAppId}
                        billNetAmount={Number(selectedBlock?.amount ?? target?.amount ?? 0)}
                        billVatApplicable={selectedBlock?.vatApplicable === false ? "No" : "Yes"}
                        billLines={Array.isArray(selectedBlock?.billLines) ? selectedBlock.billLines : []}
                        jobsList={[]}
                        currencySymbol={currencySymbol || "£"}
                        isReadOnly={!canEditActiveMonth}
                        canAssign={Boolean(canEditActiveMonth)}
                        onMutated={async () => {
                          if (typeof onSaved === "function") await onSaved();
                        }}
                      />
                    )}

                    {effectiveAppId && (
                      <div style={{ marginTop: "12px", paddingTop: "10px", borderTop: "1px solid #f1f5f9", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                        <strong>App ID:</strong>{" "}
                        <span style={{ fontFamily: isPlaceholderExpense(effectiveAppId) ? "inherit" : "monospace", color: isCommissionBlock ? "#3730a3" : isPlaceholderExpense(effectiveAppId) ? "#6b21a8" : "#334155", fontWeight: isPlaceholderExpense(effectiveAppId) ? 600 : "normal" }}>
                          {isCommissionBlock
                            ? "Managed commission"
                            : isCommBaseBlock
                              ? "Base forecast"
                              : isPlaceholderExpense(effectiveAppId)
                                ? (isAdmin ? effectiveAppId : (selectedMeta.isGap ? "Unreconciled balance" : "Placeholder"))
                                : effectiveAppId}
                        </span>
                      </div>
                    )}

                    {target.rawText && isSelectedAlertedEntry && (
                      <div style={{ marginTop: "8px", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                        <strong>Alert log entry:</strong>{" "}
                        {(() => {
                          const cleaned = String(target.rawText).replace(/\s*[-–]\s*$/, "").trim();
                          return isAdmin ? cleaned : sanitizeSpreadsheetTerms(stripRowInfo(cleaned));
                        })()}
                      </div>
                    )}
                  </div>
                  {movingMonthMode && canMove && selectedDestMonth && (() => {
                    const destMonthLabel = selectedDestMonth.label || formatIsoMonthShort(selectedDestMonth.isoMonth);
                    return (
                      <div
                        style={{
                          background: "#eff6ff",
                          border: "1px solid #bfdbfe",
                          borderRadius: "8px",
                          padding: "12px 14px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                          flexShrink: 0,
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#1e3a8a" }}>
                          Move entry to another month
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <label htmlFor="outgoings-move-dest-month" style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#1e40af", fontWeight: "600" }}>
                            Destination month
                          </label>
                          <select
                            id="outgoings-move-dest-month"
                            aria-label="Destination month"
                            value={selectedDestMonth.colLetter}
                            onChange={(e) => {
                              setMoveTargetCol(e.target.value);
                              setReconcileDestPlaceholder(true);
                            }}
                            disabled={moving}
                            style={{
                              padding: "5px 9px",
                              borderRadius: "6px",
                              border: "1px solid #93c5fd",
                              background: "#ffffff",
                              color: "#0f172a",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: "600",
                            }}
                          >
                            {movableMonths.map((m) => {
                              const mCell = matchedContractorObj?.cells?.[m.colLetter] || null;
                              const mBlocks = Array.isArray(mCell?.blocks) ? mCell.blocks : [];
                              const mSum = summarizeBlocks(mCell, mBlocks, isAdmin);
                              const mLbl = m.label || formatIsoMonthShort(m.isoMonth);
                              return (
                                <option key={m.colLetter} value={m.colLetter}>
                                  {`${mLbl} — ${fmtMoney(mSum.headlineTotal, currencySymbol)} (${mSum.shortBreakdown})`}
                                </option>
                              );
                            })}
                          </select>
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#1e40af", lineHeight: "1.4" }}>
                          {isRealBill
                            ? `Moves this bill from ${activeMonthLabel} to ${destMonthLabel} while keeping its accounting dates.`
                            : `Dates will update for ${destMonthLabel} (Received: ${destDefaultDates.rec || "-"} · Pay date: ${destDefaultDates.pay || "-"}).`}
                        </div>
                        {canReconcileDest && reconcilePreview && (
                          <div
                            style={{
                              padding: "8px 10px",
                              borderRadius: "6px",
                              background: "#ffffff",
                              border: "1px solid #bfdbfe",
                              display: "flex",
                              flexDirection: "column",
                              gap: "4px",
                            }}
                          >
                            <label
                              style={{
                                display: "flex",
                                alignItems: "flex-start",
                                gap: "8px",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: "600",
                                color: "#0f172a",
                                cursor: moving ? "default" : "pointer",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={reconcileDestPlaceholder}
                                onChange={(e) => setReconcileDestPlaceholder(e.target.checked)}
                                disabled={moving}
                                style={{ marginTop: "2px" }}
                              />
                              <span>
                                {reconcilePreview.removedAppIds.length > 0 && reconcilePreview.reducedEntries.length === 0
                                  ? `Also clear matching placeholder in ${destMonthLabel} (${fmtMoney(reconcilePreview.absorbedAmount, currencySymbol)} → ${currencySymbol}0.00)`
                                  : `Also reduce placeholder in ${destMonthLabel} by ${fmtMoney(reconcilePreview.absorbedAmount, currencySymbol)} (leaving ${fmtMoney(reconcilePreview.remainingPlaceholderTotal, currencySymbol)})`}
                              </span>
                            </label>
                            {reconcileDestPlaceholder && isDestAlertedMonth && reconcilePreview.alertedPlaceholderCleared && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#15803d", fontWeight: "600", paddingLeft: "22px" }}>
                                This resolves the {destMonthLabel} alert and will clear it automatically.
                              </div>
                            )}
                          </div>
                        )}
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            onClick={handleMoveToMonth}
                            disabled={moving || saving || deleting}
                            style={{
                              padding: "6px 14px",
                              borderRadius: "6px",
                              border: "none",
                              background: "#2563eb",
                              color: "#ffffff",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: "600",
                              cursor: moving ? "wait" : "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                          >
                            {moving ? <><Spinner size={12} color="#ffffff" /> Moving...</> : "Confirm move"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setMovingMonthMode(false)}
                            disabled={moving}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#475569",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: "600",
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    );
                  })()}
                </>
              )}

              {/* Option B: Also found for [Contractor] across unassigned bills, jobs, and other contractor rows */}
              {contractorDisplayName && (
                <div
                  style={{
                    background: "#ffffff",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    overflow: "hidden",
                    flexShrink: 0,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setRelatedExpanded((prev) => !prev)}
                    style={{
                      width: "100%",
                      padding: "10px 14px",
                      background: totalRelatedFound > 0 ? "#f0f9ff" : "#f8fafc",
                      border: "none",
                      borderBottom: relatedExpanded ? "1px solid #e2e8f0" : "none",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: totalRelatedFound > 0 ? "#0369a1" : "#334155" }}>
                        Also found for {contractorDisplayName}
                        {relatedData?.windowLabel ? ` (${relatedData.windowLabel})` : ""}
                      </span>
                      {relatedLoading ? (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0284c7", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <Spinner size={10} color="#0284c7" /> Checking…
                        </span>
                      ) : relatedData ? (
                        <span
                          style={{
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: "700",
                            padding: "1px 7px",
                            borderRadius: "999px",
                            background: totalRelatedFound > 0 ? "#dbeafe" : "#e2e8f0",
                            color: totalRelatedFound > 0 ? "#1d4ed8" : "#475569",
                          }}
                        >
                          {totalRelatedFound}
                        </span>
                      ) : null}
                    </div>
                    <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: "600" }}>
                      {relatedExpanded ? "Hide" : "Show"}
                    </span>
                  </button>

                  {relatedExpanded && (
                    <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: "12px" }}>
                      {relatedLoading && !relatedData ? (
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                          Searching unassigned bills, job direct costs, and other contractor rows…
                        </div>
                      ) : relatedError ? (
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                          {relatedError}
                        </div>
                      ) : totalRelatedFound === 0 ? (
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                          No unassigned bills or job direct costs found for {contractorDisplayName}
                          {relatedData?.windowLabel ? ` in ${relatedData.windowLabel}` : ""}.
                        </div>
                      ) : (
                        <>
                          {unassignedBills.length > 0 && (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                Unassigned accounting bills ({unassignedBills.length})
                              </div>
                              {unassignedBills.map((item, idx) => (
                                <div
                                  key={`ua-${item.appId}-${idx}`}
                                  style={{
                                    padding: "8px 10px",
                                    borderRadius: "6px",
                                    border: "1px solid #e2e8f0",
                                    background: "#f8fafc",
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "flex-start",
                                    gap: "10px",
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca" }}>
                                        Unassigned bill
                                      </span>
                                      {item.inTargetMonth && (
                                        <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                          Same month
                                        </span>
                                      )}
                                      <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a" }}>
                                        {item.supplierName || item.description || item.appId}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                                      {[
                                        item.description && item.description !== item.supplierName ? item.description : "",
                                        item.accountName,
                                        item.txnDate ? `Date: ${item.txnDate}` : "",
                                        item.status,
                                      ].filter(Boolean).join(" · ")}
                                    </div>
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                    <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>
                                      {fmtMoney(item.amount, currencySymbol)}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => openBillDetails({
                                        expenseId: item.appId,
                                        reference: item.reference,
                                        description: item.description,
                                        supplierName: item.supplierName || contractorDisplayName,
                                        amount: item.amount,
                                        date: item.txnDate,
                                        datePaid: item.paidDate,
                                        status: item.status,
                                      })}
                                      style={{
                                        padding: "3px 8px",
                                        borderRadius: "5px",
                                        border: "1px solid #93c5fd",
                                        background: "#ffffff",
                                        color: "#1d4ed8",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: "600",
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      View bill details
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {jobDirectCosts.length > 0 && (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                Job direct costs ({jobDirectCosts.length})
                              </div>
                              {jobDirectCosts.map((item, idx) => {
                                const isPipe = item.tabType === "pipeline";
                                const canInspect = Boolean(!item.isPlaceholder && item.appId);
                                return (
                                  <div
                                    key={`jd-${item.id || item.appId || idx}`}
                                    style={{
                                      padding: "8px 10px",
                                      borderRadius: "6px",
                                      border: "1px solid #e2e8f0",
                                      background: "#f8fafc",
                                      display: "flex",
                                      justifyContent: "space-between",
                                      alignItems: "flex-start",
                                      gap: "10px",
                                      flexWrap: "wrap",
                                    }}
                                  >
                                    <div style={{ minWidth: 0, flex: 1 }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                        <span
                                          style={{
                                            fontSize: "var(--pma-text-2xs, 10px)",
                                            fontWeight: "700",
                                            padding: "1px 6px",
                                            borderRadius: "999px",
                                            background: isPipe ? "#f3e8ff" : "#dcfce7",
                                            color: isPipe ? "#6b21a8" : "#166534",
                                            border: isPipe ? "1px solid #e9d5ff" : "1px solid #bbf7d0",
                                          }}
                                        >
                                          {isPipe ? "Pipeline job" : "Confirmed job"}
                                        </span>
                                        {item.inTargetMonth && (
                                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                            Same month
                                          </span>
                                        )}
                                        <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a" }}>
                                          {[item.customerName, item.jobName].filter(Boolean).join(" — ") || "Job"}
                                          {item.projectCode ? ` (${item.projectCode})` : ""}
                                        </span>
                                      </div>
                                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                                        {[
                                          item.description,
                                          item.recDate ? `Received: ${item.recDate}` : "",
                                          item.status,
                                        ].filter(Boolean).join(" · ")}
                                      </div>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                      <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>
                                        {fmtMoney(item.amount, currencySymbol)}
                                      </span>
                                      {canInspect && (
                                        <button
                                          type="button"
                                          onClick={() => openBillDetails({
                                            expenseId: item.appId,
                                            description: item.description,
                                            supplierName: item.supplierName || contractorDisplayName,
                                            amount: item.amount,
                                            date: item.recDate,
                                            status: item.status,
                                          })}
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "5px",
                                            border: "1px solid #93c5fd",
                                            background: "#ffffff",
                                            color: "#1d4ed8",
                                            fontSize: "var(--pma-text-xs, 11px)",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          View bill details
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {otherContractorRows.length > 0 && (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                Other contractor rows ({otherContractorRows.length})
                              </div>
                              {otherContractorRows.map((item, idx) => (
                                <div
                                  key={`oc-${item.appId}-${idx}`}
                                  style={{
                                    padding: "8px 10px",
                                    borderRadius: "6px",
                                    border: "1px solid #e2e8f0",
                                    background: "#f8fafc",
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "flex-start",
                                    gap: "10px",
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe" }}>
                                        Other contractor
                                      </span>
                                      {item.inTargetMonth && (
                                        <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                          Same month
                                        </span>
                                      )}
                                      <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a" }}>
                                        {item.contractorRowName}{item.monthLabel ? ` · ${item.monthLabel}` : ""}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                                      {[
                                        item.description,
                                        item.recDate ? `Received: ${item.recDate}` : "",
                                        item.status,
                                      ].filter(Boolean).join(" · ")}
                                    </div>
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                    <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>
                                      {fmtMoney(item.amount, currencySymbol)}
                                    </span>
                                    {item.appId && (
                                      <button
                                        type="button"
                                        onClick={() => openBillDetails({
                                          expenseId: item.appId,
                                          description: item.description,
                                          supplierName: contractorDisplayName,
                                          amount: item.amount,
                                          date: item.recDate,
                                          datePaid: item.payDate,
                                          status: item.status,
                                        })}
                                        style={{
                                          padding: "3px 8px",
                                          borderRadius: "5px",
                                          border: "1px solid #93c5fd",
                                          background: "#ffffff",
                                          color: "#1d4ed8",
                                          fontSize: "var(--pma-text-xs, 11px)",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        View bill details
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
              {outgoingItemUuid && (
                <ContractorCommitmentsPanel
                  clientId={resolvedClientInfo?.clientId || ""}
                  clientName={resolvedClientInfo?.clientName || clientDisplayName || ""}
                  outgoingItemId={outgoingItemUuid}
                  contractorName={String(target?.contractor || matchedContractorObj?.name || "").trim()}
                  currencySymbol={currencySymbol || "£"}
                  isReadOnly={!canEditActiveMonth}
                  canManage={Boolean(canEditActiveMonth)}
                  onMutated={onSaved}
                />
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: mobileViewport ? "12px 16px" : "14px 24px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "10px",
            flexShrink: 0
          }}
        >
          {viewingBillDetails ? (
            <>
              <button
                type="button"
                onClick={() => setViewingBillDetails(null)}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Back to expense
              </button>
              <button
                type="button"
                onClick={() => onClose(false)}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Close
              </button>
            </>
          ) : (
            <>
              <div>
                {operationError ? (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#dc2626", fontWeight: "600" }}>
                    {operationError}
                  </span>
                ) : deletedMessage ? (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#16a34a", fontWeight: "700" }}>
                    {deletedMessage}
                  </span>
                ) : movedMessage ? (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#16a34a", fontWeight: "700" }}>
                    {movedMessage}
                  </span>
                ) : savedMessage ? (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#16a34a", fontWeight: "700" }}>
                    {savedMessage}
                  </span>
                ) : isActiveMonthLocked ? (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
                    {activeMonthLabel} is reconciled and locked
                  </span>
                ) : (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                    {canSave
                      ? (hasFormChanges
                          ? (isAdmin ? "Unsaved changes — click Save expense to update Outgoings" : "Unsaved changes — click Save expense to update")
                          : "Edit fields above to enable saving")
                      : (canMove ? `Select an action for this ${activeMonthLabel} entry` : "Viewing expense record")}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                {canEditActiveMonth && canMove && !movingMonthMode && (
                  <button
                    type="button"
                    onClick={requestStartMove}
                    disabled={saving || deleting || moving}
                    style={{
                      padding: "6px 14px",
                      borderRadius: "6px",
                      border: "1px solid #bfdbfe",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: saving || deleting || moving ? "not-allowed" : "pointer",
                    }}
                  >
                    Move to month...
                  </button>
                )}

                {canEditActiveMonth && canDelete && (
                  confirmingDelete ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      <button
                        type="button"
                        onClick={handleDeleteOutgoings}
                        disabled={deleting || saving}
                        style={{
                          padding: "6px 14px",
                          borderRadius: "6px",
                          border: "none",
                          background: "#dc2626",
                          color: "#ffffff",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: "600",
                          cursor: deleting ? "wait" : "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px"
                        }}
                      >
                        {deleting ? <><Spinner size={12} color="#ffffff" /> Deleting...</> : "Confirm delete"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingDelete(false)}
                        disabled={deleting}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#475569",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(true)}
                      disabled={saving || deleting}
                      style={{
                        padding: "6px 14px",
                        borderRadius: "6px",
                        border: "1px solid #fecaca",
                        background: "#fef2f2",
                        color: "#dc2626",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      {isSelectedAlertedEntry ? "Delete expense" : "Remove entry"}
                    </button>
                  )
                )}

                {canEditActiveMonth && canSave && (
                  <button
                    type="button"
                    onClick={handleSaveOutgoings}
                    disabled={saving || deleting || !hasFormChanges}
                    title={!hasFormChanges && !saving ? "Make a change to enable saving" : undefined}
                    style={{
                      padding: "6px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: !hasFormChanges && !saving ? "#cbd5e1" : "#16a34a",
                      color: !hasFormChanges && !saving ? "#64748b" : "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: saving ? "wait" : (!hasFormChanges ? "not-allowed" : "pointer"),
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {saving ? <><Spinner size={12} color="#ffffff" /> Saving...</> : "Save expense"}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onClose(false)}
                  style={{
                    padding: "6px 16px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Close
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
