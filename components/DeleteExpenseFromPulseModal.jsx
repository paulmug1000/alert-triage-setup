import React, { useState, useEffect, useMemo } from "react";
import Spinner from "./Spinner";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { formatMoney, parseMoney } from "../utils/formatMoney";

export default function DeleteExpenseFromPulseModal({
  isOpen,
  target,
  sessionId,
  isAdmin = false,
  onClose,
  onDeleted
}) {
  const { allClientsMap } = useAppGlobals();
  const [verifying, setVerifying] = useState(true);
  const [liveCheck, setLiveCheck] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useModalEscape(Boolean(isOpen && target), onClose, {
    isSaving: Boolean(deleting),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const resolvedClientObj = useMemo(() => {
    const cName = target?.clientName || target?.alert?.clientName;
    if (cName && allClientsMap) {
      return allClientsMap[cName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === cName.toLowerCase()) || null;
    }
    return null;
  }, [target, allClientsMap]);

  const currencySymbol = target?.currencySymbol || target?.clientInfo?.currencySymbol || resolvedClientObj?.currencySymbol || "£";
  const thousandsSeparator = target?.thousandsSeparator || target?.clientInfo?.thousandsSeparator || resolvedClientObj?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");

  const resolvedClientId = useMemo(() => {
    if (target?.clientId) return target.clientId;
    if (target?.pulseClientId) return target.pulseClientId;
    if (target?.clientInfo?.clientId) return target.clientInfo.clientId;
    if (target?.alert?.pulseClientId) return target.alert.pulseClientId;
    return resolvedClientObj?.clientId || null;
  }, [target, resolvedClientObj]);

  const {
    alert,
    clientName,
    confirmedRow,
    slotNum,
    expRef,
    jobName,
    endClientName,
    description,
    amount,
    recDate,
  } = target || {};

  useEffect(() => {
    if (!isOpen || !target || !resolvedClientId || !expRef) {
      setVerifying(false);
      return;
    }

    let isMounted = true;
    setVerifying(true);
    setLiveCheck(null);
    setError("");

    const targetJobUuid = target?.jobUuid || alert?.jobUuid || null;
    const targetExpenseUuid = target?.expenseUuid || alert?.expenseUuid || null;
    const targetOutgoingItemUuid = target?.outgoingItemUuid || alert?.outgoingItemUuid || alert?.metadata?.outgoingItemUuid || null;
    const targetPeriodYm = target?.periodYm || alert?.periodYm || alert?.metadata?.periodYm || "";

    (async () => {
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_expense_in_pulse",
            clientId: resolvedClientId,
            expRef,
            rowNum: confirmedRow || null,
            slotNum: slotNum || null,
            ...(targetJobUuid ? { jobUuid: targetJobUuid } : {}),
            ...(targetExpenseUuid ? { expenseUuid: targetExpenseUuid } : {}),
            ...(targetOutgoingItemUuid ? { outgoingItemUuid: targetOutgoingItemUuid } : {}),
            ...(targetPeriodYm ? { periodYm: targetPeriodYm } : {}),
            endClientName: endClientName || "",
            jobName: jobName || "",
          }),
        });
        const data = await res.json();
        if (!isMounted) return;

        if (data.success) {
          setLiveCheck(data);
        } else {
          setLiveCheck(
            confirmedRow || targetJobUuid || targetOutgoingItemUuid
              ? { found: true, locationType: targetOutgoingItemUuid && !confirmedRow && !targetJobUuid ? "outgoings" : "confirmed", liveRowNum: confirmedRow, liveSlotNum: slotNum || 1, jobUuid: targetJobUuid, expenseUuid: targetExpenseUuid, outgoingItemUuid: targetOutgoingItemUuid, periodYm: targetPeriodYm, unverified: true }
              : { found: false }
          );
        }
      } catch (err) {
        if (!isMounted) return;
        setLiveCheck(
          confirmedRow || targetJobUuid || targetOutgoingItemUuid
            ? { found: true, locationType: targetOutgoingItemUuid && !confirmedRow && !targetJobUuid ? "outgoings" : "confirmed", liveRowNum: confirmedRow, liveSlotNum: slotNum || 1, jobUuid: targetJobUuid, expenseUuid: targetExpenseUuid, outgoingItemUuid: targetOutgoingItemUuid, periodYm: targetPeriodYm, unverified: true }
            : { found: false }
        );
      } finally {
        if (isMounted) setVerifying(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [isOpen, target, resolvedClientId, expRef, confirmedRow, slotNum, endClientName, jobName, alert?.jobUuid, alert?.expenseUuid, alert?.outgoingItemUuid, alert?.metadata?.outgoingItemUuid, alert?.periodYm, alert?.metadata?.periodYm]);

  if (!isOpen || !target) return null;

  const isAlreadyGone = liveCheck && liveCheck.found === false;
  const locationType = liveCheck?.locationType || (confirmedRow ? "confirmed" : "outgoings");
  const isOutgoingsLocation = locationType === "outgoings";

  const effectiveRowNum = liveCheck?.liveRowNum || confirmedRow;
  const effectiveSlotNum = liveCheck?.liveSlotNum || slotNum;
  const effectiveClient = liveCheck?.liveClient || endClientName;
  const effectiveJob = liveCheck?.liveJobName || jobName;
  const effectiveDescription = liveCheck?.liveDescription || liveCheck?.removedBlock?.description || description;
  const effectiveAmount = liveCheck?.liveAmount || liveCheck?.removedBlock?.amount || amount;
  const effectiveDate = liveCheck?.liveDate || liveCheck?.removedBlock?.recDate || recDate;
  const effectiveCategory = liveCheck?.categoryName || jobName || "Overhead expense";
  const effectiveMonthLabel = liveCheck?.monthLabel || "";

  const parsedAmt = parseMoney(effectiveAmount, thousandsSeparator);
  const hasValidAmt = effectiveAmount !== null && effectiveAmount !== undefined && String(effectiveAmount).trim() !== "" && Number.isFinite(parsedAmt) && parsedAmt > 0;

  const handleConfirmAction = async () => {
    setDeleting(true);
    setError("");

    try {
      if (!isAlreadyGone) {
        if (!resolvedClientId) {
          throw new Error("Unable to find client configuration in Pulse.");
        }

        if (locationType === "confirmed") {
          const effJobUuid = liveCheck?.jobUuid || target?.jobUuid || alert?.jobUuid || null;
          const effExpenseUuid = liveCheck?.expenseUuid || target?.expenseUuid || alert?.expenseUuid || null;
          const updateRes = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_expense_slot",
              clientId: resolvedClientId,
              clientName: clientName || "",
              tabName: "Confirmed",
              rowNum: effectiveRowNum,
              slotNum: effectiveSlotNum,
              ...(effJobUuid ? { jobUuid: effJobUuid } : {}),
              ...(effExpenseUuid ? { expenseUuid: effExpenseUuid } : {}),
              deleteSlot: true,
              jobClient: effectiveClient || "",
              jobName: effectiveJob || "",
            }),
          });
          const updateData = await updateRes.json();
          if (!updateData.success) {
            throw new Error(updateData.error || "Failed to delete expense from Pulse.");
          }
        } else {
          const effOutgoingUuid = liveCheck?.outgoingItemUuid || target?.outgoingItemUuid || alert?.outgoingItemUuid || alert?.metadata?.outgoingItemUuid || null;
          const effPeriodYm = liveCheck?.periodYm || target?.periodYm || alert?.periodYm || alert?.metadata?.periodYm || "";
          const updateRes = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_outgoing_note",
              clientId: resolvedClientId,
              clientName: clientName || "",
              contractorName: effectiveCategory,
              ...(effOutgoingUuid ? { outgoingItemUuid: effOutgoingUuid } : {}),
              ...(effPeriodYm ? { periodYm: effPeriodYm } : {}),
              ...(liveCheck?.sheetRow != null ? { sheetRow: liveCheck.sheetRow } : {}),
              ...(liveCheck?.colLetter ? { colLetter: liveCheck.colLetter } : {}),
              blocks: liveCheck.remainingBlocks || [],
              topNote: liveCheck.topNote ?? "",
            }),
          });
          const updateData = await updateRes.json();
          if (!updateData.success) {
            throw new Error(updateData.error || "Failed to delete expense from Pulse.");
          }
        }

        if (resolvedClientId) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "fire_outgoings_pull",
              clientId: resolvedClientId,
              clientName: clientName || effectiveClient || "",
            }),
          }).catch(() => {});
        }
      }

      const alertKey = alert?.alertKey;
      if (alertKey) {
        await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey,
            rowIndex: alert?.rowIndex,
            alertData: alert,
            clientName: clientName || effectiveClient || "",
            sessionId: sessionId || "",
            resolution: isAlreadyGone
              ? "Expense already removed from Pulse"
              : "Deleted expense from Pulse",
          }),
        }).catch((resolveErr) => {
          console.warn("Failed to mark proactive alert as resolved:", resolveErr);
        });
      }

      if (onDeleted) {
        onDeleted(alertKey, alert?.rowIndex);
      }
      onClose();
    } catch (err) {
      console.error("Error deleting expense from Pulse:", err);
      const rawErr = err.message || "Failed to delete expense from Pulse.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setDeleting(false);
    }
  };

  const close = () => {
    if (!deleting) onClose();
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.6)",
        backdropFilter: "blur(2px)",
        zIndex: 1050,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: "12px",
          padding: "24px",
          width: "min(92vw, 480px)",
          maxHeight: "min(88vh, 100%)",
          overflowY: "auto",
          boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "16px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>
              {isAlreadyGone ? "Resolve alert (already removed)" : "Delete expense from Pulse"}
            </h3>
            {expRef && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
                Expense reference: <strong>{expRef}</strong>
              </div>
            )}
          </div>
          {!deleting && (
            <button
              type="button"
              onClick={close}
              style={{
                background: "none",
                border: "none",
                fontSize: "20px",
                lineHeight: "1",
                cursor: "pointer",
                color: "#94a3b8",
                padding: "4px",
              }}
              title="Close"
            >
              ×
            </button>
          )}
        </div>

        {verifying ? (
          <div
            style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "10px 14px",
              marginBottom: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#64748b",
              display: "flex",
              alignItems: "center",
              gap: "8px",
            }}
          >
            <Spinner size={13} color="#0284c7" />
            <span>Checking expense in Pulse...</span>
          </div>
        ) : isAlreadyGone ? (
          <div
            style={{
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#1e40af",
              lineHeight: "1.45",
            }}
          >
            <strong>Live check result:</strong> This expense reference was not found in Pulse. It appears to have already been removed or voided. You can dismiss this alert now.
          </div>
        ) : liveCheck?.found ? (
          <div
            style={{
              background: "#f0fdf4",
              border: "1px solid #bbf7d0",
              borderRadius: "8px",
              padding: "10px 14px",
              marginBottom: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#166534",
              lineHeight: "1.4",
            }}
          >
            <div>
              <strong>Live verified:</strong>{" "}
              {isOutgoingsLocation
                ? "Expense located in monthly overhead / contractor costs"
                : "Expense located in confirmed job direct costs"}
            </div>
          </div>
        ) : null}

        {!isAlreadyGone && (
          <div
            style={{
              background: "#fff5f5",
              border: "1px solid #fecaca",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "16px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#991b1b",
              lineHeight: "1.45",
            }}
          >
            This expense reference was not found in the accounting system (it may have been deleted or voided in Xero). Deleting it from Pulse will remove the entry and resolve this alert. This action cannot be undone.
          </div>
        )}

        <div
          style={{
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            padding: "12px 14px",
            marginBottom: "16px",
            fontSize: "var(--pma-text-sm, 12px)",
            color: "#334155",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {isOutgoingsLocation ? (
            <>
              {effectiveCategory && (
                <div>
                  <strong style={{ color: "#475569" }}>Category:</strong> {effectiveCategory}
                </div>
              )}
              {effectiveMonthLabel && (
                <div>
                  <strong style={{ color: "#475569" }}>Month:</strong> {effectiveMonthLabel}
                </div>
              )}
            </>
          ) : (
            <>
              {effectiveClient && (
                <div>
                  <strong style={{ color: "#475569" }}>Client:</strong> {effectiveClient}
                </div>
              )}
              {effectiveJob && (
                <div>
                  <strong style={{ color: "#475569" }}>Job:</strong> {effectiveJob}
                </div>
              )}
            </>
          )}
          {expRef && (
            <div>
              <strong style={{ color: "#475569" }}>Reference:</strong>{" "}
              <span style={{ fontFamily: "monospace", fontWeight: "600", color: "#0f172a" }}>{expRef}</span>
            </div>
          )}
          {effectiveDescription && (
            <div>
              <strong style={{ color: "#475569" }}>Description:</strong> {effectiveDescription}
            </div>
          )}
          {hasValidAmt && (
            <div>
              <strong style={{ color: "#475569" }}>Amount:</strong> {formatMoney(parsedAmt, 2, currencySymbol, thousandsSeparator)}
            </div>
          )}
          {effectiveDate && (
            <div>
              <strong style={{ color: "#475569" }}>Date:</strong> {effectiveDate}
            </div>
          )}
        </div>

        {error && (
          <div
            style={{
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#b91c1c",
              background: "#fef2f2",
              border: "1px solid #fecaca",
              padding: "10px 12px",
              borderRadius: "6px",
              marginBottom: "16px",
            }}
          >
            {isAdmin ? error : sanitizeSpreadsheetTerms(error)}
          </div>
        )}

        <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", alignItems: "center" }}>
          <button
            type="button"
            onClick={close}
            disabled={deleting}
            style={{
              padding: "8px 16px",
              background: "#f8fafc",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              cursor: deleting ? "default" : "pointer",
              fontSize: "var(--pma-text-base, 13px)",
              color: "#334155",
              fontWeight: "500",
              opacity: deleting ? 0.6 : 1,
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirmAction}
            disabled={deleting || verifying}
            style={{
              padding: "8px 18px",
              background: isAlreadyGone ? "#1976d2" : "#dc2626",
              color: "#fff",
              border: "none",
              borderRadius: "6px",
              cursor: deleting || verifying ? "default" : "pointer",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              opacity: deleting || verifying ? 0.8 : 1,
              boxShadow: "0 1px 2px 0 rgba(0, 0, 0, 0.05)",
            }}
          >
            {deleting ? (
              <>
                <Spinner size={13} color="#fff" />
                <span>{isAlreadyGone ? "Dismissing alert..." : "Deleting expense..."}</span>
              </>
            ) : isAlreadyGone ? (
              "Dismiss alert"
            ) : (
              "Delete expense from Pulse"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
