import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useAuth } from "../../hooks/useAuth";
import { parseMoney } from "../../services/deepDiveHelper";
import {
  isPlaceholderExpense,
  isUnreconGapExpenseId,
  promoteEditedGapPlaceholderBlock,
  toSheetDateFormat,
  toInputDateFormat,
  isValidDateInputValue,
  sanitizeSpreadsheetTerms,
} from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildContractorBillNoteKey, buildContractorCellNoteKey } from "../../utils/pulseNotesKeys";
import { ExpenseDetailsContent } from "../ExpenseDetailsModal";
import DirectCostPaymentTimingSection from "./directCosts/DirectCostPaymentTimingSection";
import PaymentTranchesSection from "./PaymentTranchesSection";
import BillLineSplitterPanel from "./directCosts/BillLineSplitterPanel";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function computeDefaultContractorDates(monthLabel, recTimingStr, payTimingStr, nowDate = new Date()) {
  const mMatch = String(monthLabel || "").trim().match(/([a-zA-Z]{3})[\s\-]?(\d{2,4})/);
  if (!mMatch) return { rec: "", pay: "" };
  const mIdx = MONTH_NAMES.findIndex((m) => m.toLowerCase() === mMatch[1].toLowerCase());
  let yr = parseInt(mMatch[2], 10);
  if (yr < 100) yr += 2000;
  if (mIdx === -1 || isNaN(yr)) return { rec: "", pay: "" };

  const today = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(yr, mIdx, 1);
  if (String(recTimingStr || "Curr").trim().toLowerCase().includes("next")) {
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

  const fmt = (d) => `${d.getDate()}-${MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return { rec: fmt(recDate), pay: fmt(payDate) };
}

export function resolveContractorExpenseDefaults(contractor, monthLabel, item = null, nowDate = new Date()) {
  const invTiming = contractor?.invoiceTiming || contractor?.invTiming || contractor?.recTiming || "Curr";
  const payTiming = contractor?.paymentTiming || contractor?.payTiming || "Curr";
  const defaults = computeDefaultContractorDates(monthLabel, invTiming, payTiming, nowDate);
  const rawVat = String(
    item?.vat || contractor?.vat || contractor?.vatFlag || contractor?.vatSetting || "Yes"
  ).trim();
  const vat = rawVat.toLowerCase().startsWith("n") ? "No" : "Yes";
  return {
    invTiming,
    payTiming,
    vat,
    recDate: item?.recDate || defaults.rec,
    payDate: item?.payDate || defaults.pay,
  };
}

function generatePlaceholderId(contractorName, dateStr) {
  const cleanName = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `PLACE-EXP-${dateStr || "Entry"}-${shortCode}-${rand}`;
}

export default function ContractorExpenseModal({
  isOpen,
  item = null, // null for new, or existing item object
  contractor,
  periodYm = "",
  monthLabel,
  allBlocks = [],
  clientId,
  clientName,
  hasCash = true,
  isReadOnly = false,
  isMonthLocked = false,
  canManageBills = false,
  availableMonths = [],
  jobsList: propJobsList = null,
  thousandsSeparator = ",",
  currencySymbol = "£",
  onClose,
  onSaveSuccess,
  onReturnToInbox = null,
  onMoveMonth = null,
  onTimingMutated = null,
}) {
  const isNew = !item;
  const [currentAppId, setCurrentAppId] = useState("");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [vat, setVat] = useState("Yes");
  const [recDate, setRecDate] = useState("");
  const [payDate, setPayDate] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingReturn, setConfirmingReturn] = useState(false);
  const [movingMonthMode, setMovingMonthMode] = useState(false);
  const [targetMovePeriodYm, setTargetMovePeriodYm] = useState("");
  const [isManagingBill, setIsManagingBill] = useState(false);
  const [viewingDetails, setViewingDetails] = useState(false);
  const [error, setError] = useState(null);
  const { openNotes, getEntitySummary } = usePulseNotes();
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && contractor));
  const bodyRef = useRef(null);
  const initialSnapshotRef = useRef("");
  const { user: authUser } = useAuth();
  const canUseTriage = Boolean(
    !authUser?.isReadOnly &&
      (authUser?.isAdmin || authUser?.role === "Admin" || authUser?.role === "ClientManager")
  );
  const [loadedJobsList, setLoadedJobsList] = useState([]);

  React.useEffect(() => {
    if (Array.isArray(propJobsList) && propJobsList.length > 0) return;
    if (!isOpen || isNew || !canManageBills || (!clientId && !clientName)) return;
    let cancelled = false;
    const controller = new AbortController();
    if (canUseTriage) {
      fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          action: "get_direct_costs_jobs",
          clientId: clientId || "",
          clientName: clientName || "",
          showAll: true,
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (!cancelled && json?.success && Array.isArray(json.jobs)) {
            setLoadedJobsList(json.jobs);
          }
        })
        .catch(() => {});
    } else if (clientId) {
      fetch(`/api/portal/key-data?clientId=${encodeURIComponent(clientId)}&clientName=${encodeURIComponent(clientName || "")}`, {
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          const confirmed = json?.data?.jobs?.confirmed || json?.jobs?.confirmed || [];
          if (!cancelled && Array.isArray(confirmed)) {
            setLoadedJobsList(confirmed);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOpen, isNew, canManageBills, canUseTriage, clientId, clientName, propJobsList]);

  const effectiveJobsList = Array.isArray(propJobsList) && propJobsList.length > 0 ? propJobsList : loadedJobsList;

  React.useEffect(() => {
    if (isOpen) {
      setConfirmingDelete(false);
      setConfirmingReturn(false);
      setMovingMonthMode(false);
      setTargetMovePeriodYm("");
      setIsManagingBill(false);
      setViewingDetails(false);
    }
    if (isOpen && contractor) {
      const defaults = resolveContractorExpenseDefaults(contractor, monthLabel, item);
      const initDesc = item?.description || item?.rawDesc || "";
      const initAmt = item?.amount !== undefined ? String(item.amount) : "";
      const initVat = defaults.vat;
      const initRec = toInputDateFormat(defaults.recDate) || "";
      const initPay = toInputDateFormat(defaults.payDate) || "";
      setDescription(initDesc);
      setAmount(initAmt);
      setVat(initVat);
      setRecDate(initRec);
      setPayDate(initPay);
      initialSnapshotRef.current = JSON.stringify({
        description: initDesc,
        amount: initAmt,
        vat: initVat,
        recDate: initRec,
        payDate: initPay,
      });
      const dateMatch = String(monthLabel || "").match(/([a-zA-Z]{3})[\s\-]?(\d{2,4})/);
      const dateStr = dateMatch ? `${dateMatch[1]}-${dateMatch[2].slice(-2)}` : "Entry";
      setCurrentAppId(item?.appId !== undefined ? item.appId : generatePlaceholderId(contractor.name, dateStr));
      setError(null);
      setIsSaving(false);
      setIsDeleting(false);
    }
  }, [isOpen, item, contractor, monthLabel]);

  const isDirtyNow = Boolean(
    isOpen &&
      contractor &&
      !(
        Boolean(isReadOnly || isMonthLocked) ||
        (!isNew && String(item?.status || "").toLowerCase() === "paid") ||
        (!isNew && String(currentAppId || "").trim().toUpperCase().startsWith("PLACE-COMM-"))
      ) &&
      JSON.stringify({ description, amount, vat, recDate, payDate }) !==
        initialSnapshotRef.current
  );

  useModalEscape(Boolean(isOpen && contractor), onClose, {
    isSaving: Boolean(isSaving || isDeleting),
    hasUnsavedChanges: isDirtyNow,
    onBeforeEscape: () => {
      if (viewingDetails) {
        setViewingDetails(false);
        return true;
      }
      if (confirmingDelete) {
        setConfirmingDelete(false);
        return true;
      }
      return false;
    },
  });

  if (!isOpen || !contractor) return null;

  const cleanCurrentAppId = String(currentAppId || "").trim().toUpperCase();
  const isCommissionManaged = !isNew && cleanCurrentAppId.startsWith("PLACE-COMM-");
  const isCommissionBase = !isNew && cleanCurrentAppId.startsWith("PLACE-EXP-COMMBASE-");
  const isPlaceholder = isNew || isPlaceholderExpense(currentAppId, description, item?.status);
  const isLocked = !isNew && !isPlaceholder && Boolean(currentAppId && String(currentAppId).trim() !== "");
  const isPaid = !isNew && String(item?.status || "").toLowerCase() === "paid";
  const isReadOnlyBlocked = Boolean(isReadOnly || isMonthLocked);
  const isFieldLocked = isLocked || isPaid || isReadOnlyBlocked || isCommissionManaged;
  const isSaveBlocked = isPaid || isReadOnlyBlocked || isCommissionManaged;
  const canViewDetails = Boolean(!isNew && !isPlaceholder && currentAppId && String(currentAppId).trim() !== "");

  const lockTooltip = isCommissionManaged
    ? "Managed automatically from job commissions. Update this agreement from Jobs or Commissions."
    : isReadOnly
      ? "Read-only session: editing is disabled."
      : isMonthLocked
        ? "This month contains actuals and is locked from editing."
        : isPaid
          ? "Paid expenses cannot be modified."
          : isLocked
            ? "Synced from accounting software. To modify description, amount, VAT, or date, update directly in your accounting software."
            : undefined;

  const isSameBlock = (b) => (item?.appId ? b.appId === item.appId : b === item);

  const resolvedPeriodYm = (() => {
    const propYm = String(periodYm || "").trim();
    if (/^\d{4}-\d{2}$/.test(propYm)) return propYm;
    const raw = String(monthLabel || "").trim();
    if (/^\d{4}-\d{2}$/.test(raw)) return raw;
    const m = raw.match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
    if (!m) return "";
    const mIdx = MONTH_NAMES.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
    if (mIdx === -1) return "";
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
  })();

  const handleSave = async (e) => {
    if (e && typeof e.preventDefault === "function") e.preventDefault();
    if (isSaving || isDeleting || isSaveBlocked) return;

    const parsedAmt = parseMoney(amount, thousandsSeparator);
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setError("Please enter a valid amount greater than 0.");
      return;
    }

    if (recDate && !isValidDateInputValue(recDate, { allowEmpty: false })) {
      setError("Please enter a valid received date.");
      return;
    }
    if (payDate && !isValidDateInputValue(payDate, { allowEmpty: false })) {
      setError("Please enter a valid pay date.");
      return;
    }

    setIsSaving(true);
    setError(null);

    const formattedRecDate = recDate ? toSheetDateFormat(recDate) : "";
    const formattedPayDate = payDate ? toSheetDateFormat(payDate) : "";

    let updatedBlocks = [];
    if (isNew) {
      const dateMatch = String(monthLabel || "").match(/([a-zA-Z]{3})[\s\-]?(\d{2,4})/);
      const dateStr = dateMatch ? `${dateMatch[1]}-${dateMatch[2].slice(-2)}` : "Entry";
      const finalAppId = currentAppId || generatePlaceholderId(contractor.name, dateStr);
      const newBlock = {
        appId: finalAppId,
        amount: parsedAmt,
        status: "",
        recDate: formattedRecDate,
        payDate: formattedPayDate,
        description: description.trim() || `${contractor.name} expense`,
        vat,
      };
      updatedBlocks = [...allBlocks, newBlock];
    } else {
      updatedBlocks = allBlocks.map((b) => {
        if (isSameBlock(b)) {
          const updatedBlock = {
            ...b,
            appId: currentAppId || b.appId,
            amount: isFieldLocked ? b.amount : parsedAmt,
            description: isFieldLocked ? b.description : (description.trim() || `${contractor.name} expense`),
            vat: isFieldLocked ? b.vat : vat,
            recDate: isFieldLocked ? b.recDate : formattedRecDate,
            payDate: isPaid ? b.payDate : formattedPayDate,
          };
          if (!isFieldLocked && isUnreconGapExpenseId(updatedBlock.appId)) {
            return promoteEditedGapPlaceholderBlock(updatedBlock, {
              contractorName: contractor.name,
              monthLabel,
              periodYm: resolvedPeriodYm,
              generateId: generatePlaceholderId,
            });
          }
          return updatedBlock;
        }
        return b;
      });
    }

    try {
      const res = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: contractor.name,
          ...(contractor.outgoingItemUuid ? { outgoingItemUuid: contractor.outgoingItemUuid } : {}),
          ...(resolvedPeriodYm ? { periodYm: resolvedPeriodYm } : {}),
          blocks: updatedBlocks,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update contractor expense");
      }

      if (onSaveSuccess) {
        onSaveSuccess(updatedBlocks);
      }
      onClose();
    } catch (err) {
      console.error("Contractor expense save error:", err);
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save changes"));
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    if (isFieldLocked || isReadOnlyBlocked || isSaving || isDeleting) return;

    setIsDeleting(true);
    setError(null);

    const updatedBlocks = allBlocks.filter((b) => !isSameBlock(b));

    try {
      const res = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: contractor.name,
          ...(contractor.outgoingItemUuid ? { outgoingItemUuid: contractor.outgoingItemUuid } : {}),
          ...(resolvedPeriodYm ? { periodYm: resolvedPeriodYm } : {}),
          blocks: updatedBlocks,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to delete contractor expense");
      }

      if (onSaveSuccess) {
        onSaveSuccess(updatedBlocks);
      }
      onClose();
    } catch (err) {
      console.error("Contractor expense delete error:", err);
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to delete item"));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleReturnToInboxAction = async () => {
    if (!canManageBills || !onReturnToInbox || isManagingBill || isSaving || isDeleting) return;
    setIsManagingBill(true);
    setError(null);
    try {
      const updatedBlocks = allBlocks.filter((b) => !isSameBlock(b));
      await onReturnToInbox({
        contractor,
        item,
        periodYm: resolvedPeriodYm,
        monthLabel,
        updatedBlocks,
      });
      onClose();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to return bill to unassigned"));
    } finally {
      setIsManagingBill(false);
    }
  };

  const handleMoveMonthAction = async () => {
    const destYm = targetMovePeriodYm || moveMonthOptions[0]?.periodYm || "";
    if (!canManageBills || !onMoveMonth || !destYm || isManagingBill || isSaving || isDeleting) return;
    setIsManagingBill(true);
    setError(null);
    try {
      const chosen = availableMonths.find((m) => String(m?.periodYm || m) === destYm);
      await onMoveMonth({
        contractor,
        item,
        fromPeriodYm: resolvedPeriodYm,
        toPeriodYm: destYm,
        toMonthLabel: chosen?.monthLabel || destYm,
        allBlocks,
        remainingBlocks: allBlocks.filter((b) => !isSameBlock(b)),
      });
      onClose();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to move bill to another month"));
    } finally {
      setIsManagingBill(false);
    }
  };

  const moveMonthOptions = Array.isArray(availableMonths)
    ? availableMonths
        .map((m) => (typeof m === "string" ? { periodYm: m, monthLabel: m } : m))
        .filter((m) => m?.periodYm && m.periodYm !== resolvedPeriodYm)
    : [];
  const showBillManagementActions = Boolean(
    !isNew &&
      canManageBills &&
      isLocked &&
      !isCommissionManaged &&
      !isReadOnlyBlocked &&
      (onReturnToInbox || (onMoveMonth && moveMonthOptions.length > 0))
  );
  const effectiveVatYes = !String(vat || item?.vat || contractor?.vat || "No")
    .trim()
    .toLowerCase()
    .startsWith("n");

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={viewingDetails ? "Expense details" : (isReadOnlyBlocked ? "View contractor expense" : (isNew ? "Add contractor expense" : "Edit contractor expense"))}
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
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, "1rem"),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isSaving && !isDeleting) onClose();
        }}
        style={{
          position: "absolute",
          inset: 0,
          backgroundColor: "rgba(15, 23, 42, 0.45)",
          backdropFilter: "blur(2px)",
          WebkitBackdropFilter: "blur(2px)",
          zIndex: 0,
        }}
      />
      <div
        className="portal-contractor-expense-modal-card"
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : (viewingDetails ? "720px" : "500px"),
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "90dvh",
          overflow: "hidden",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
          border: "1px solid #e2e8f0",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: mobileViewport ? "14px 16px" : "1.25rem 1.5rem",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              {viewingDetails ? "Expense details" : (isReadOnlyBlocked ? "View contractor expense" : (isNew ? "Add contractor expense" : "Edit contractor expense"))}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", marginTop: "2px" }}>
              <strong>{contractor.name}</strong> · {monthLabel}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {viewingDetails && (
              <button
                type="button"
                onClick={() => setViewingDetails(false)}
                style={{
                  padding: "5px 10px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#334155",
                }}
              >
                Back to edit
              </button>
            )}
            {!isNew && (() => {
              const billIdx = Math.max(1, (allBlocks || []).findIndex((b) => b === item || (b?.appId && b.appId === item?.appId)) + 1);
              const billKey = buildContractorBillNoteKey(contractor.name, monthLabel, item, billIdx);
              const cellKey = buildContractorCellNoteKey(contractor.name, monthLabel);
              const billSum = getEntitySummary(billKey);
              return (
                <PulseNoteTrigger
                  variant="inline"
                  label="Notes"
                  count={billSum?.count || 0}
                  openNotifyCount={billSum?.openNotifyCount || 0}
                  unreadReplyCount={billSum?.unreadReplyCount || 0}
                  latestSnippet={billSum?.latestSnippet || ""}
                  onClick={() =>
                    openNotes({
                      scopeType: "entity",
                      entityType: "contractor_bill",
                      entityKey: billKey,
                      parentEntityKey: cellKey,
                      entityLabel: `${contractor.name} (${monthLabel}) — ${item?.description || item?.rawDesc || `Bill #${billIdx}`}`,
                      drawerTitle: "Contractor bill notes",
                      contextMeta: {
                        contractorName: contractor.name,
                        monthLabel,
                        appId: item?.appId || "",
                        amount: item?.amount,
                      },
                    })
                  }
                />
              );
            })()}
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving || isDeleting}
              style={{
                background: "transparent",
                border: "none",
                color: "#94a3b8",
                cursor: "pointer",
                fontSize: "20px",
                lineHeight: 1,
                padding: "4px",
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{ flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}
        >
        {viewingDetails ? (
          <div style={{ padding: "1.25rem 1.5rem" }}>
            <ExpenseDetailsContent
              expenseId={currentAppId}
              description={description}
              clientId={clientId}
              clientName={clientName}
              fallbackSummary={{
                supplierName: contractor?.name || "",
                description,
                amount: parseMoney(amount, thousandsSeparator) || 0,
                date: recDate,
                datePaid: payDate,
                status: item?.status || "",
              }}
              surface="portal"
              isAdmin={false}
            />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginTop: "18px" }}>
              <button
                type="button"
                onClick={() => setViewingDetails(false)}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "6px 14px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  color: "#334155",
                  cursor: "pointer",
                }}
              >
                Back to edit
              </button>
              <button
                type="button"
                onClick={onClose}
                style={{
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "6px 14px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  color: "#334155",
                  cursor: "pointer",
                }}
              >
                Close
              </button>
            </div>
          </div>
        ) : (
        <form onSubmit={handleSave} style={{ padding: "1.5rem", display: "flex", flexDirection: "column", gap: "1rem" }}>
          {canViewDetails && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "8px 12px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
              }}
            >
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                Want to inspect the bill breakdown and attachments?
              </span>
              <button
                type="button"
                onClick={() => setViewingDetails(true)}
                style={{
                  padding: "5px 11px",
                  background: "#ffffff",
                  border: "1px solid #93c5fd",
                  borderRadius: "6px",
                  color: "#1d4ed8",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                View bill details
              </button>
            </div>
          )}
          {error && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#991b1b",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              {error}
            </div>
          )}

          {isReadOnlyBlocked && (
            <div
              style={{
                background: "#fffbeb",
                border: "1px solid #fde68a",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#92400e",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              {isReadOnly
                ? "Read-only session: editing and deleting contractor expenses is disabled."
                : "This month contains actuals and is locked from editing."}
            </div>
          )}

          {isCommissionManaged && (
            <div
              style={{
                background: "#eef2ff",
                border: "1px solid #c7d2fe",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#3730a3",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
              }}
            >
              Managed automatically from job commissions. Update this agreement from Jobs or Commissions.
            </div>
          )}

          {isLocked && (
            <div
              style={{
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#1e40af",
                fontSize: "var(--pma-text-sm, 12px)",
                display: "flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                <polyline points="17 4 21 8 17 12" />
                <path d="M21 8H9a4 4 0 0 0-4 4v1" />
                <polyline points="7 20 3 16 7 12" />
                <path d="M3 16h12a4 4 0 0 0 4-4v-1" />
              </svg>
              <span>This expense is synced from your accounting software and core financial details are locked.</span>
            </div>
          )}

          {/* Description */}
          <div title={lockTooltip}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
              <label style={{ ...labelStyle, marginBottom: 0 }}>Description *</label>
              {(isCommissionManaged || isPlaceholder) && (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    background: isCommissionManaged ? "#e0e7ff" : "#f0f9ff",
                    color: isCommissionManaged ? "#3730a3" : "#0369a1",
                    border: isCommissionManaged ? "1px solid #a5b4fc" : "1px solid #bae6fd",
                    borderRadius: "12px",
                    padding: "2px 8px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 600,
                    lineHeight: 1.3,
                  }}
                >
                  {isCommissionManaged ? "Managed commission" : isCommissionBase ? "Base forecast" : "Placeholder"}
                </span>
              )}
            </div>
            <input
              type="text"
              required
              disabled={isFieldLocked || isSaving || isDeleting}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. Design sprint consulting"
              style={{
                ...inputStyle,
                ...(isFieldLocked ? lockedInputStyle : {}),
              }}
            />
          </div>

          {/* Amount & VAT */}
          <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "minmax(0, 1fr)" : "minmax(0, 2fr) minmax(0, 1fr)", gap: "0.75rem" }}>
            <div title={lockTooltip}>
              <label style={labelStyle}>Amount (excl. VAT) *</label>
              <input
                type="text"
                required
                disabled={isFieldLocked || isSaving || isDeleting}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="e.g. 1500"
                style={{
                  ...inputStyle,
                  ...(isFieldLocked ? lockedInputStyle : {}),
                }}
              />
            </div>
            <div title={lockTooltip}>
              <label style={labelStyle}>VAT?</label>
              <select
                disabled={isFieldLocked || isSaving || isDeleting}
                value={vat}
                onChange={(e) => setVat(e.target.value)}
                style={{
                  ...inputStyle,
                  ...(isFieldLocked ? lockedInputStyle : {}),
                }}
              >
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
            </div>
          </div>

          {/* Receive date & Pay date */}
          <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))", gap: "0.75rem" }}>
            <div title={lockTooltip}>
              <label style={labelStyle}>Received date</label>
              <DateInput
                outputFormat="iso"
                disabled={isFieldLocked || isSaving || isDeleting}
                value={recDate}
                onChange={(e) => setRecDate(e.target.value)}
                style={{
                  ...inputStyle,
                  ...(isFieldLocked ? lockedInputStyle : {}),
                }}
              />
            </div>
            <div title={isReadOnlyBlocked ? lockTooltip : (isPaid ? "Pay date is determined once a bill is marked as paid." : undefined)}>
              <label style={labelStyle}>Pay date</label>
              <DateInput
                outputFormat="iso"
                disabled={isPaid || isReadOnlyBlocked || isSaving || isDeleting}
                value={payDate}
                onChange={(e) => setPayDate(e.target.value)}
                style={{
                  ...inputStyle,
                  ...((isPaid || isReadOnlyBlocked) ? lockedInputStyle : {}),
                }}
              />
            </div>
          </div>

          {hasCash !== false && !isNew && !isPlaceholder && !isPaid && !isCommissionManaged && Boolean(currentAppId && String(currentAppId).trim()) && (
            <DirectCostPaymentTimingSection
              clientId={clientId || ""}
              clientName={clientName || ""}
              contractorEntryId={item?.contractorEntryUuid || item?.entryId || item?.id || null}
              externalAppId={String(currentAppId).trim()}
              status={item?.status || ""}
              termsDueDate={item?.termsDueDate || ""}
              effectivePaymentDate={payDate || item?.payDate || ""}
              overridePaymentDate={item?.overridePaymentDate || ""}
              overrideNote={item?.overrideNote || ""}
              overrideStatus={item?.overrideStatus || ""}
              paymentDateSource={item?.paymentDateSource || ""}
              isReadOnly={isReadOnlyBlocked}
              onMutated={async (json) => {
                const nextYmd = json?.timing?.effectivePaymentDateYmd || "";
                if (nextYmd) {
                  const nextInputDate = toInputDateFormat(nextYmd) || nextYmd;
                  setPayDate(nextInputDate);
                  try {
                    const prevSnap = JSON.parse(initialSnapshotRef.current || "{}");
                    initialSnapshotRef.current = JSON.stringify({ ...prevSnap, payDate: nextInputDate });
                  } catch {
                    // ignore JSON parse error
                  }
                  const sheetPay = toSheetDateFormat(nextYmd) || nextYmd;
                  const updatedBlocks = (Array.isArray(allBlocks) ? allBlocks : []).map((b) =>
                    isSameBlock(b) ? { ...b, payDate: sheetPay } : b
                  );
                  if (typeof onSaveSuccess === "function" && updatedBlocks.length > 0) {
                    onSaveSuccess(updatedBlocks);
                  }
                }
                if (typeof onTimingMutated === "function") await onTimingMutated(json);
              }}
            />
          )}

          {hasCash !== false && !isNew && !isPlaceholder && !isCommissionManaged && Boolean((item?.contractorEntryUuid || item?.entryId || item?.id) || (currentAppId && String(currentAppId).trim())) && (
            <PaymentTranchesSection
              domain="ap_contractor_entry"
              clientId={clientId || ""}
              clientName={clientName || ""}
              contractorEntryId={item?.contractorEntryUuid || item?.entryId || item?.id || null}
              externalAppId={String(currentAppId || "").trim()}
              totalNetAmount={parseMoney(amount || item?.amount || 0, thousandsSeparator)}
              vatApplicable={effectiveVatYes}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              defaultFirstDateYmd={payDate || item?.payDate || ""}
              initialTranches={item?.paymentTranches || null}
              parentStatus={item?.status || ""}
              isReadOnly={isReadOnlyBlocked}
              onMutated={async (json) => {
                if (typeof onTimingMutated === "function") await onTimingMutated(json);
              }}
            />
          )}

          {!isNew && !isPlaceholder && !isCommissionManaged && canManageBills && !isReadOnlyBlocked && Boolean(currentAppId && String(currentAppId).trim()) && (
            <BillLineSplitterPanel
              clientId={clientId || ""}
              clientName={clientName || ""}
              externalAppId={String(currentAppId).trim()}
              billNetAmount={parseMoney(amount || item?.amount || 0, thousandsSeparator)}
              currencySymbol={currencySymbol}
              billVatApplicable={effectiveVatYes ? "Yes" : "No"}
              billLines={Array.isArray(item?.billLines) ? item.billLines : []}
              jobsList={effectiveJobsList}
              isReadOnly={isReadOnlyBlocked}
              canAssign={Boolean(canManageBills && !isReadOnlyBlocked)}
              onMutated={async (json) => {
                if (typeof onTimingMutated === "function") await onTimingMutated(json);
              }}
            />
          )}

          {/* Actions */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: (!isNew && !isFieldLocked) || showBillManagementActions ? "space-between" : "flex-end",
              flexWrap: "wrap",
              gap: "8px",
              marginTop: "0.5rem",
              paddingTop: "1rem",
              borderTop: "1px solid #f1f5f9",
            }}
          >
            {showBillManagementActions && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                {onReturnToInbox && (
                  confirmingReturn ? (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <button
                        type="button"
                        onClick={handleReturnToInboxAction}
                        disabled={isManagingBill}
                        style={{
                          background: "#dc2626",
                          border: "none",
                          color: "#ffffff",
                          borderRadius: "6px",
                          padding: "6px 12px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: isManagingBill ? "wait" : "pointer",
                        }}
                      >
                        {isManagingBill ? "Returning..." : "Confirm return"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingReturn(false)}
                        disabled={isManagingBill}
                        style={{
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "6px",
                          padding: "6px 10px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 500,
                          cursor: "pointer",
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setMovingMonthMode(false);
                        setConfirmingReturn(true);
                      }}
                      disabled={isManagingBill || isSaving || isDeleting}
                      style={{
                        background: "#fff1f2",
                        border: "1px solid #fecdd3",
                        color: "#be123c",
                        borderRadius: "6px",
                        padding: "6px 11px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Return to unassigned
                    </button>
                  )
                )}

                {onMoveMonth && moveMonthOptions.length > 0 && (
                  movingMonthMode ? (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <select
                        aria-label="Target month"
                        value={targetMovePeriodYm || moveMonthOptions[0]?.periodYm || ""}
                        onChange={(e) => setTargetMovePeriodYm(e.target.value)}
                        disabled={isManagingBill}
                        style={{
                          padding: "5px 8px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#0f172a",
                          background: "#ffffff",
                        }}
                      >
                        {moveMonthOptions.map((m) => (
                          <option key={m.periodYm} value={m.periodYm}>
                            {m.monthLabel || m.periodYm}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          if (!targetMovePeriodYm && moveMonthOptions[0]?.periodYm) {
                            setTargetMovePeriodYm(moveMonthOptions[0].periodYm);
                          }
                          handleMoveMonthAction();
                        }}
                        disabled={isManagingBill || !(targetMovePeriodYm || moveMonthOptions[0]?.periodYm)}
                        style={{
                          background: "#0047AB",
                          border: "none",
                          color: "#ffffff",
                          borderRadius: "6px",
                          padding: "6px 12px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: isManagingBill ? "wait" : "pointer",
                        }}
                      >
                        {isManagingBill ? "Moving..." : "Move"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMovingMonthMode(false)}
                        disabled={isManagingBill}
                        style={{
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "6px",
                          padding: "6px 10px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 500,
                          cursor: "pointer",
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingReturn(false);
                        setTargetMovePeriodYm(moveMonthOptions[0]?.periodYm || "");
                        setMovingMonthMode(true);
                      }}
                      disabled={isManagingBill || isSaving || isDeleting}
                      style={{
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        color: "#1d4ed8",
                        borderRadius: "6px",
                        padding: "6px 11px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Move to month...
                    </button>
                  )
                )}
              </div>
            )}

            {!isNew && !isFieldLocked && !isReadOnlyBlocked && (
              confirmingDelete ? (
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <button
                    type="button"
                    onClick={handleDelete}
                    disabled={isSaving || isDeleting}
                    style={{
                      background: "#dc2626",
                      border: "none",
                      color: "#ffffff",
                      borderRadius: "6px",
                      padding: "6px 12px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: isDeleting ? "wait" : "pointer",
                      display: "flex",
                      alignItems: "center",
                      gap: "4px"
                    }}
                  >
                    {isDeleting ? "Deleting..." : "Confirm delete"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    disabled={isDeleting}
                    style={{
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      color: "#475569",
                      borderRadius: "6px",
                      padding: "6px 10px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 500,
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
                  disabled={isSaving || isDeleting}
                  style={{
                    background: "transparent",
                    border: "1px solid #fecaca",
                    color: "#dc2626",
                    borderRadius: "6px",
                    padding: "6px 14px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Delete expense
                </button>
              )
            )}

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                onClick={onClose}
                disabled={isSaving || isDeleting}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "6px 14px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                {isReadOnlyBlocked ? "Close" : "Cancel"}
              </button>
              {!isReadOnlyBlocked && (
                <button
                  type="submit"
                  disabled={isSaving || isDeleting || isSaveBlocked}
                  style={{
                    background: isSaveBlocked ? "#94a3b8" : "#0047AB",
                    border: "none",
                    borderRadius: "6px",
                    padding: "6px 16px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    color: "#ffffff",
                    cursor: isSaveBlocked ? "not-allowed" : isSaving ? "wait" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {isSaving && <Spinner size={13} color="#ffffff" />}
                  <span>{isSaving ? "Saving..." : "Save changes"}</span>
                </button>
              )}
            </div>
          </div>
        </form>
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

const labelStyle = {
  display: "block",
  fontSize: "var(--pma-text-xs, 11px)",
  fontWeight: 700,
  color: "#475569",
  marginBottom: "4px",
};

const inputStyle = {
  width: "100%",
  padding: "6px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-input, 13px)",
  outline: "none",
  boxSizing: "border-box",
  background: "#ffffff",
  color: "#0f172a",
};

const lockedInputStyle = {
  background: "#f8fafc",
  color: "#64748b",
  cursor: "not-allowed",
  borderColor: "#e2e8f0",
};
