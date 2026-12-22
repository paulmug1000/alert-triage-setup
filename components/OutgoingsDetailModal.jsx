import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { ExpenseDetailsContent } from "./ExpenseDetailsModal";
import { JobDateInput, toSheetDateFormat } from "./jobsViewHelpers";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import {
  stripRowInfo,
  isPlaceholderExpense,
  isUnreconGapExpenseId,
  promoteEditedGapPlaceholderBlock,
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

export default function OutgoingsDetailModal({
  isOpen,
  target,
  onClose,
  onDeleted,
  onSaved,
  isAdmin = false
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);
  const { allClientsMap } = useAppGlobals();
  const [description, setDescription] = useState("");
  const [amountVal, setAmountVal] = useState("");
  const [recDateVal, setRecDateVal] = useState("");
  const [payDateVal, setPayDateVal] = useState("");
  const [appIdVal, setAppIdVal] = useState("UNRECON-GAP");
  const [resolvedColLetter, setResolvedColLetter] = useState("");
  const [resolvedSheetRow, setResolvedSheetRow] = useState(null);
  const [resolvedOutgoingItemUuid, setResolvedOutgoingItemUuid] = useState(target?.outgoingItemUuid || null);
  const [resolvedMonthInfo, setResolvedMonthInfo] = useState(null);
  const [existingBlocks, setExistingBlocks] = useState([]);
  const [monthsList, setMonthsList] = useState([]);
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

    return { client, clientId };
  }, [target, allClientsMap]);

  const hydrateEditorFromBlock = (blk, fallbackTarget = target, fallbackDates = { rec: "", pay: "" }) => {
    if (!blk) {
      setAppIdVal(fallbackTarget?.appId || "UNRECON-GAP");
      setDescription(fallbackTarget?.description || fallbackTarget?.contractor || "");
      const rawAmt = fallbackTarget?.amount ? String(fallbackTarget.amount).replace(/^[£$€]\s*/, "").trim() : "";
      setAmountVal(rawAmt);
      setRecDateVal(fallbackTarget?.recDate || fallbackDates.rec || "");
      setPayDateVal(fallbackTarget?.payDate || fallbackDates.pay || "");
      return;
    }
    setAppIdVal(blk.appId || "UNRECON-GAP");
    setDescription(blk.description || fallbackTarget?.contractor || "");
    const amtNum = parseAmtNum(blk.amount);
    setAmountVal(blk.amount !== undefined && blk.amount !== null && String(blk.amount).trim() !== "" ? String(amtNum) : "");
    setRecDateVal(blk.recDate || fallbackDates.rec || "");
    setPayDateVal(blk.payDate || fallbackDates.pay || "");
  };

  useEffect(() => {
    if (!isOpen || !target) {
      setDescription("");
      setAmountVal("");
      setRecDateVal("");
      setPayDateVal("");
      setAppIdVal("UNRECON-GAP");
      setResolvedColLetter("");
      setResolvedSheetRow(null);
      setResolvedOutgoingItemUuid(null);
      setResolvedMonthInfo(null);
      setExistingBlocks([]);
      setMonthsList([]);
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
    setAppIdVal(initAppId);
    setResolvedOutgoingItemUuid(target.outgoingItemUuid || null);
    setResolvedMonthInfo(null);
    setExistingBlocks([]);
    setMonthsList([]);
    setMatchedContractorObj(null);
    setAlertedBlockIdx(-1);
    setSelectedBlockIdx(-1);
    setSwitchWarning(null);
    setSavedMessage("");
    setConfirmingDelete(false);
    setDeleting(false);
    setDeletedMessage("");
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

    const computeDefaultDatesForMonth = (monthObjOrStr, invTimingStr = "Curr", payTimingStr = "Curr") => {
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
    };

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
                if (matchedBlock.description) setDescription(matchedBlock.description);
                if (matchedBlock.amount !== undefined && matchedBlock.amount !== null && String(matchedBlock.amount).trim() !== "") {
                  setAmountVal(String(matchedBlock.amount));
                }
                const resolvedRec = matchedBlock.recDate || target.recDate || estDefaults.rec;
                const resolvedPay = matchedBlock.payDate || target.payDate || estDefaults.pay;
                if (resolvedRec) setRecDateVal(resolvedRec);
                if (resolvedPay) setPayDateVal(resolvedPay);
              }
            } else if (!userEditedRef.current) {
              if (cellInfo.value) {
                const parsedVal = parseAmtNum(cellInfo.value);
                if (parsedVal > 0) setAmountVal(String(parsedVal));
              }
              const resolvedRec = target.recDate || estDefaults.rec;
              const resolvedPay = target.payDate || estDefaults.pay;
              if (resolvedRec) setRecDateVal(resolvedRec);
              if (resolvedPay) setPayDateVal(resolvedPay);
            }
          } else if (!userEditedRef.current) {
            const resolvedRec = target.recDate || estDefaults.rec;
            const resolvedPay = target.payDate || estDefaults.pay;
            if (resolvedRec) setRecDateVal(resolvedRec);
            if (resolvedPay) setPayDateVal(resolvedPay);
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
            if (!target.recDate && estDefaults.rec) setRecDateVal(estDefaults.rec);
            if (!target.payDate && estDefaults.pay) setPayDateVal(estDefaults.pay);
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

  useModalEscape(Boolean(isOpen && target), () => onClose?.(false), {
    isSaving: Boolean(saving || deleting),
    hasUnsavedChanges: () => Boolean(userEditedRef.current),
    onBeforeEscape: () => {
      if (viewingBillDetails) {
        setViewingBillDetails(null);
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

  const activeSummary = summarizeBlocks(activeCellInfo, activeBlocks, isAdmin);

  // Option A: Adjacent months strip (prev, alerted, next)
  const alertedMonthIdx = effectiveAlertedCol
    ? monthsList.findIndex((m) => m.colLetter === effectiveAlertedCol)
    : -1;
  const adjacentMonths = alertedMonthIdx >= 0 && matchedContractorObj?.cells
    ? [
        alertedMonthIdx > 0 ? monthsList[alertedMonthIdx - 1] : null,
        monthsList[alertedMonthIdx],
        alertedMonthIdx < monthsList.length - 1 ? monthsList[alertedMonthIdx + 1] : null,
      ].filter(Boolean)
    : [];

  const selectedBlock = selectedBlockIdx >= 0 && selectedBlockIdx < existingBlocks.length
    ? existingBlocks[selectedBlockIdx]
    : null;
  const isSelectedAlertedEntry = alertedBlockIdx < 0 || selectedBlockIdx < 0 || selectedBlockIdx === alertedBlockIdx;

  const effectiveAppId = String(appIdVal || selectedBlock?.appId || (isSelectedAlertedEntry ? target.appId : "") || "").trim();
  const selectedMeta = classifyBlock(
    selectedBlock || { appId: effectiveAppId, description, status: target.status },
    isAdmin
  );
  const isCommissionBlock = effectiveAppId.toUpperCase().startsWith("PLACE-COMM-");
  const isCommBaseBlock = effectiveAppId.toUpperCase().startsWith("PLACE-EXP-COMMBASE-");
  const isPaidBlock = selectedMeta.isPaid;
  const isRealBill = Boolean(effectiveAppId && !isPlaceholderExpense(effectiveAppId));
  const isDescAmtRecLocked = isCommissionBlock || isPaidBlock || isRealBill;
  const isPayDateLocked = isCommissionBlock || isPaidBlock;
  const canViewDetails = isRealBill;
  const canSave = Boolean(!isCommissionBlock && !isPaidBlock && resolvedClientInfo.clientId && (colLetter || resolvedPeriodYm) && (sheetRow || outgoingItemUuid));
  const canDelete = Boolean(!isCommissionBlock && resolvedClientInfo.clientId && (colLetter || resolvedPeriodYm) && (sheetRow || outgoingItemUuid));

  const contractorDisplayName = target.contractor || matchedContractorObj?.name || "Contractor / overhead expense";
  const clientDisplayName = resolvedClientInfo.client?.clientName || target.client?.clientName || target.clientName || "";

  const applyEntrySelection = (idx) => {
    const blk = existingBlocks[idx];
    if (!blk) return;
    setSelectedBlockIdx(idx);
    hydrateEditorFromBlock(blk, target);
    setConfirmingDelete(false);
    setOperationError("");
    setSavedMessage("");
    setDeletedMessage("");
    userEditedRef.current = false;
    setSwitchWarning(null);
  };

  const requestSelectEntry = (idx) => {
    if (!isViewingAlertedMonth) return;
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

  const requestSwitchMonth = (nextCol) => {
    if (!nextCol || nextCol === activeColKey) return;
    if (userEditedRef.current) {
      setSwitchWarning({
        message: "Save or discard your edits before switching months.",
        onConfirm: () => {
          if (selectedBlock) {
            hydrateEditorFromBlock(selectedBlock, target);
          }
          userEditedRef.current = false;
          setConfirmingDelete(false);
          setOperationError("");
          setSwitchWarning(null);
          setActiveColLetter(nextCol);
        },
      });
      return;
    }
    setConfirmingDelete(false);
    setOperationError("");
    setSwitchWarning(null);
    setActiveColLetter(nextCol);
  };

  const syncLocalContractorCell = (updatedBlocks, newCellTotal) => {
    if (!effectiveAlertedCol) return;
    setMatchedContractorObj((prev) => {
      if (!prev) return prev;
      const prevCell = prev.cells?.[effectiveAlertedCol] || {};
      return {
        ...prev,
        cells: {
          ...(prev.cells || {}),
          [effectiveAlertedCol]: {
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
    if (!canSave) return;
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

      if (existingBlocks && existingBlocks.length > 0) {
        const idxToUpdate = selectedBlockIdx >= 0 && selectedBlockIdx < existingBlocks.length ? selectedBlockIdx : 0;
        blocks = existingBlocks.map((b, i) => {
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
              monthLabel: resolvedMonthInfo?.label || target.month || "",
              periodYm: resolvedPeriodYm,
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
            monthLabel: resolvedMonthInfo?.label || target.month || "",
            periodYm: resolvedPeriodYm,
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
          ...(sheetRow && colLetter ? { cellRef: `${colLetter}${sheetRow}` } : {}),
          ...(colLetter ? { colLetter } : {}),
          ...(resolvedPeriodYm ? { periodYm: resolvedPeriodYm } : {}),
          ...(sheetRow ? { sheetRow } : {}),
          ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
          cellTotal: newCellTotal,
          blocks
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to update outgoings entry");

      if (promotedAppId) setAppIdVal(promotedAppId);
      setExistingBlocks(blocks);
      syncLocalContractorCell(blocks, newCellTotal);
      userEditedRef.current = false;
      setSwitchWarning(null);
      setOperationError("");

      if (typeof onSaved === "function") {
        try {
          onSaved({
            target,
            blocks,
            cellTotal: newCellTotal,
            isAlertedEntry: isSelectedAlertedEntry,
            updatedBlock,
          });
        } catch (e) {
          console.error("OutgoingsDetailModal onSaved error:", e);
        }
      }

      if (isSelectedAlertedEntry && typeof onClose === "function") {
        onClose(true);
      } else {
        setSavedMessage("Entry updated");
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
      const idxToRemove = selectedBlockIdx >= 0 && selectedBlockIdx < existingBlocks.length
        ? selectedBlockIdx
        : 0;
      const deletingAlertedEntry = isSelectedAlertedEntry;
      const updatedBlocks = existingBlocks.length > 0
        ? existingBlocks.filter((_, i) => i !== idxToRemove)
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
          ...(sheetRow && colLetter ? { cellRef: `${colLetter}${sheetRow}` } : {}),
          ...(colLetter ? { colLetter } : {}),
          ...(resolvedPeriodYm ? { periodYm: resolvedPeriodYm } : {}),
          ...(sheetRow ? { sheetRow } : {}),
          ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
          cellTotal: newCellTotal,
          blocks: updatedBlocks,
          ...(updatedBlocks.length === 0 ? { topNote: "" } : {})
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to delete outgoings entry");

      setExistingBlocks(updatedBlocks);
      syncLocalContractorCell(updatedBlocks, newCellTotal);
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
      } else {
        // Removed a sibling entry: never resolve/acknowledge the still-active alert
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
      }
    } catch (err) {
      const msg = "Error deleting outgoings entry: " + (err?.message || "Unknown error");
      setOperationError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setDeleting(false);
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
        padding: mobileViewport ? "6px" : "20px",
        boxSizing: "border-box"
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
          maxHeight: mobileViewport ? "100%" : "92dvh",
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
                  fontSize: "11px",
                  fontWeight: "700",
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fde68a"
                }}
              >
                {isAdmin ? "Outgoings contractor" : "Contractor"}
              </span>
              <h2 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#0f172a" }}>
                {viewingBillDetails ? "Bill details" : contractorDisplayName}
              </h2>
            </div>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "3px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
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
                <span style={{ color: "#0284c7", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}>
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
                  fontSize: "12.5px",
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
                fontSize: "13px",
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
                    fontSize: "12px",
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
                        fontSize: "11.5px",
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
                        fontSize: "11.5px",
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
                          <span style={{ fontSize: "12px", fontWeight: "700", color: isActiveM ? "#1d4ed8" : "#334155" }}>
                            {m.label || formatIsoMonthShort(m.isoMonth)}
                          </span>
                          {isAlertedM && (
                            <span
                              style={{
                                fontSize: "10px",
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
                        <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", marginTop: "3px" }}>
                          {fmtMoney(mSum.headlineTotal, currencySymbol)}
                        </div>
                        <div style={{ fontSize: "11px", color: "#64748b", marginTop: "1px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {mSum.shortBreakdown}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Read-only preview notice when inspecting adjacent month */}
              {!isViewingAlertedMonth && (
                <div
                  style={{
                    background: "#f0f9ff",
                    border: "1px solid #bae6fd",
                    borderRadius: "8px",
                    padding: "8px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                    fontSize: "12px",
                    color: "#0369a1",
                  }}
                >
                  <span>
                    Previewing <strong>{activeMonthLabel}</strong> (read-only).
                  </span>
                  <button
                    type="button"
                    onClick={() => requestSwitchMonth(effectiveAlertedCol)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: "5px",
                      border: "1px solid #7dd3fc",
                      background: "#ffffff",
                      color: "#0369a1",
                      fontSize: "11.5px",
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
                  <div style={{ fontSize: "11px", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.04em", color: "#64748b" }}>
                    Month summary · {activeMonthLabel}
                  </div>
                  {activeSummary.hasHeadlineMismatch && (
                    <span
                      style={{
                        fontSize: "11px",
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
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {isAdmin ? "Cell total" : "Month total"}
                    </div>
                    <div style={{ fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
                      {fmtMoney(activeSummary.headlineTotal, currencySymbol)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      Received / paid ({activeSummary.receivedPaidCount})
                    </div>
                    <div style={{ fontSize: "15px", fontWeight: "700", color: activeSummary.receivedPaidCount > 0 ? "#166534" : "#64748b" }}>
                      {fmtMoney(activeSummary.receivedPaidTotal, currencySymbol)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      Placeholders / gaps ({activeSummary.placeholderGapCount})
                    </div>
                    <div style={{ fontSize: "15px", fontWeight: "700", color: activeSummary.placeholderGapCount > 0 ? "#9a3412" : "#64748b" }}>
                      {fmtMoney(activeSummary.placeholderGapTotal, currencySymbol)}
                    </div>
                  </div>
                  {activeSummary.commissionCount > 0 && (
                    <div>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>
                        Commissions ({activeSummary.commissionCount})
                      </div>
                      <div style={{ fontSize: "15px", fontWeight: "700", color: "#3730a3" }}>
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
                      fontSize: "12px",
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
                  <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>
                    Entries in {activeMonthLabel} ({activeBlocks.length})
                  </span>
                  {isViewingAlertedMonth && activeBlocks.length > 1 && (
                    <span style={{ fontSize: "11px", color: "#64748b" }}>
                      Click an entry to edit below
                    </span>
                  )}
                </div>

                {loadingCellData && activeBlocks.length === 0 ? (
                  <div style={{ padding: "14px", fontSize: "12px", color: "#64748b", display: "flex", alignItems: "center", gap: "8px" }}>
                    <Spinner size={12} color="#0284c7" /> Loading entries for {activeMonthLabel}…
                  </div>
                ) : activeBlocks.length === 0 ? (
                  <div style={{ padding: "14px", fontSize: "12.5px", color: "#64748b" }}>
                    No entries recorded in {activeMonthLabel} for {contractorDisplayName}.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {activeBlocks.map((b, idx) => {
                      const bMeta = classifyBlock(b, isAdmin);
                      const isAlertedRow = isViewingAlertedMonth && idx === alertedBlockIdx;
                      const isSelectedRow = isViewingAlertedMonth && idx === selectedBlockIdx;
                      const showAppId = Boolean(bMeta.appId && (bMeta.isRealBill || isAdmin));
                      const bAmt = parseAmtNum(b?.amount);

                      return (
                        <div
                          key={`${bMeta.appId || "entry"}-${idx}`}
                          onClick={isViewingAlertedMonth ? () => requestSelectEntry(idx) : undefined}
                          style={{
                            padding: "10px 14px",
                            borderBottom: idx < activeBlocks.length - 1 ? "1px solid #f1f5f9" : "none",
                            background: isSelectedRow ? "#eff6ff" : (isAlertedRow ? "#fffbeb" : "#ffffff"),
                            borderLeft: isSelectedRow ? "3px solid #2563eb" : (isAlertedRow ? "3px solid #f59e0b" : "3px solid transparent"),
                            cursor: isViewingAlertedMonth ? "pointer" : "default",
                            display: "flex",
                            flexDirection: "column",
                            gap: "4px",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                              <span
                                style={{
                                  fontSize: "10.5px",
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
                                    fontSize: "10.5px",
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
                              <span style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>
                                {b?.description || (bMeta.isRealBill ? bMeta.appId : "Entry")}
                              </span>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                              <span style={{ fontSize: "13.5px", fontWeight: "700", color: "#0f172a" }}>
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
                                    fontSize: "11px",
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

                          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", fontSize: "11.5px", color: "#64748b" }}>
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
                          fontSize: "12px",
                          color: "#64748b",
                        }}
                      >
                        No other entries are sitting in {activeMonthLabel} for {contractorDisplayName}.
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Alerted-month editor */}
              {isViewingAlertedMonth && (
                <>
                  {(target.daysOverdue || target.weeksAgo) && (
                    <div
                      style={{
                        background: "#fffbeb",
                        border: "1px solid #fde68a",
                        borderRadius: "8px",
                        padding: "11px 14px",
                        fontSize: "12.5px",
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

                  {target.changes && target.changes.length > 0 && (
                    <div
                      style={{
                        background: "#f0f9ff",
                        border: "1px solid #bae6fd",
                        borderRadius: "8px",
                        padding: "11px 14px"
                      }}
                    >
                      <div style={{ fontSize: "12px", fontWeight: "700", color: "#0369a1", marginBottom: "6px" }}>
                        Date changes
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        {target.changes.map((ch, idx) => (
                          <span
                            key={idx}
                            style={{
                              padding: "3px 8px",
                              borderRadius: "4px",
                              fontSize: "12px",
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
                        <span style={{ fontSize: "11px", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.04em", color: "#64748b" }}>
                          Selected entry
                        </span>
                        <span
                          style={{
                            fontSize: "10.5px",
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
                              fontSize: "10.5px",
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
                            fontSize: "11.5px",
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
                          fontSize: "12px",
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
                          fontSize: "12px",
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
                          fontSize: "12px",
                          color: "#1e40af",
                          marginBottom: "12px",
                        }}
                      >
                        Synced from accounting software. Description, amount, and received date are locked; pay date can be updated.
                      </div>
                    )}

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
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
                            fontSize: "13px",
                            fontWeight: "500",
                            outline: "none",
                            boxSizing: "border-box",
                            background: isDescAmtRecLocked ? "#f8fafc" : "#ffffff",
                            color: isDescAmtRecLocked ? "#475569" : "#0f172a",
                          }}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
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
                            fontSize: "13px",
                            fontWeight: "600",
                            outline: "none",
                            boxSizing: "border-box",
                            background: isDescAmtRecLocked ? "#f8fafc" : "#ffffff",
                            color: isDescAmtRecLocked ? "#475569" : "#0f172a",
                          }}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Received date
                        </label>
                        {isDescAmtRecLocked ? (
                          <div
                            style={{
                              width: "100%",
                              padding: "6px 8px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "13px",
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
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Pay date
                        </label>
                        {isPayDateLocked ? (
                          <div
                            style={{
                              width: "100%",
                              padding: "6px 8px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "13px",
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

                    {effectiveAppId && (
                      <div style={{ marginTop: "12px", paddingTop: "10px", borderTop: "1px solid #f1f5f9", fontSize: "11px", color: "#64748b" }}>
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
                      <div style={{ marginTop: "8px", fontSize: "11px", color: "#64748b" }}>
                        <strong>Alert log entry:</strong>{" "}
                        {(() => {
                          const cleaned = String(target.rawText).replace(/\s*[-–]\s*$/, "").trim();
                          return isAdmin ? cleaned : sanitizeSpreadsheetTerms(stripRowInfo(cleaned));
                        })()}
                      </div>
                    )}
                  </div>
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
                      <span style={{ fontSize: "12px", fontWeight: "700", color: totalRelatedFound > 0 ? "#0369a1" : "#334155" }}>
                        Also found for {contractorDisplayName}
                        {relatedData?.windowLabel ? ` (${relatedData.windowLabel})` : ""}
                      </span>
                      {relatedLoading ? (
                        <span style={{ fontSize: "11px", color: "#0284c7", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <Spinner size={10} color="#0284c7" /> Checking…
                        </span>
                      ) : relatedData ? (
                        <span
                          style={{
                            fontSize: "10.5px",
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
                    <span style={{ fontSize: "11.5px", color: "#64748b", fontWeight: "600" }}>
                      {relatedExpanded ? "Hide" : "Show"}
                    </span>
                  </button>

                  {relatedExpanded && (
                    <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: "12px" }}>
                      {relatedLoading && !relatedData ? (
                        <div style={{ fontSize: "12px", color: "#64748b" }}>
                          Searching unassigned bills, job direct costs, and other contractor rows…
                        </div>
                      ) : relatedError ? (
                        <div style={{ fontSize: "12px", color: "#64748b" }}>
                          {relatedError}
                        </div>
                      ) : totalRelatedFound === 0 ? (
                        <div style={{ fontSize: "12px", color: "#64748b" }}>
                          No unassigned bills or job direct costs found for {contractorDisplayName}
                          {relatedData?.windowLabel ? ` in ${relatedData.windowLabel}` : ""}.
                        </div>
                      ) : (
                        <>
                          {unassignedBills.length > 0 && (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                              <div style={{ fontSize: "11px", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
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
                                      <span style={{ fontSize: "10px", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca" }}>
                                        Unassigned bill
                                      </span>
                                      {item.inTargetMonth && (
                                        <span style={{ fontSize: "10px", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                          Same month
                                        </span>
                                      )}
                                      <span style={{ fontSize: "12.5px", fontWeight: "600", color: "#0f172a" }}>
                                        {item.supplierName || item.description || item.appId}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                                      {[
                                        item.description && item.description !== item.supplierName ? item.description : "",
                                        item.accountName,
                                        item.txnDate ? `Date: ${item.txnDate}` : "",
                                        item.status,
                                      ].filter(Boolean).join(" · ")}
                                    </div>
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                    <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#0f172a" }}>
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
                                        fontSize: "11px",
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
                              <div style={{ fontSize: "11px", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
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
                                            fontSize: "10px",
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
                                          <span style={{ fontSize: "10px", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                            Same month
                                          </span>
                                        )}
                                        <span style={{ fontSize: "12.5px", fontWeight: "600", color: "#0f172a" }}>
                                          {[item.customerName, item.jobName].filter(Boolean).join(" — ") || "Job"}
                                          {item.projectCode ? ` (${item.projectCode})` : ""}
                                        </span>
                                      </div>
                                      <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                                        {[
                                          item.description,
                                          item.recDate ? `Received: ${item.recDate}` : "",
                                          item.status,
                                        ].filter(Boolean).join(" · ")}
                                      </div>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                      <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#0f172a" }}>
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
                                            fontSize: "11px",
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
                              <div style={{ fontSize: "11px", fontWeight: "700", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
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
                                      <span style={{ fontSize: "10px", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe" }}>
                                        Other contractor
                                      </span>
                                      {item.inTargetMonth && (
                                        <span style={{ fontSize: "10px", fontWeight: "700", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                          Same month
                                        </span>
                                      )}
                                      <span style={{ fontSize: "12.5px", fontWeight: "600", color: "#0f172a" }}>
                                        {item.contractorRowName}{item.monthLabel ? ` · ${item.monthLabel}` : ""}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                                      {[
                                        item.description,
                                        item.recDate ? `Received: ${item.recDate}` : "",
                                        item.status,
                                      ].filter(Boolean).join(" · ")}
                                    </div>
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                    <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#0f172a" }}>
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
                                          fontSize: "11px",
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
                  fontSize: "12px",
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
                  fontSize: "12px",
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
                  <span style={{ fontSize: "12px", color: "#dc2626", fontWeight: "600" }}>
                    {operationError}
                  </span>
                ) : deletedMessage ? (
                  <span style={{ fontSize: "12px", color: "#16a34a", fontWeight: "700" }}>
                    {deletedMessage}
                  </span>
                ) : savedMessage ? (
                  <span style={{ fontSize: "12px", color: "#16a34a", fontWeight: "700" }}>
                    {savedMessage}
                  </span>
                ) : !isViewingAlertedMonth ? (
                  <span style={{ fontSize: "12px", color: "#64748b" }}>
                    Read-only preview of {activeMonthLabel}
                  </span>
                ) : (
                  <span style={{ fontSize: "12px", color: "#64748b" }}>
                    {canSave
                      ? (isAdmin ? "Edit fields above and click Save to update Outgoings" : "Edit fields above and click Save to update expense")
                      : "Viewing expense record"}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                {isViewingAlertedMonth && canDelete && (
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
                          fontSize: "12px",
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
                          fontSize: "12px",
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
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      {isSelectedAlertedEntry ? "Delete expense" : "Remove entry"}
                    </button>
                  )
                )}

                {isViewingAlertedMonth && canSave && (
                  <button
                    type="button"
                    onClick={handleSaveOutgoings}
                    disabled={saving || deleting}
                    style={{
                      padding: "6px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#16a34a",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: saving ? "wait" : "pointer",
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
                    fontSize: "12px",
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
