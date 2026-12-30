import React, { useState, useEffect, useMemo } from "react";
import Spinner from "./Spinner";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { isCreditNoteAlert } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";

export default function DeleteInvoiceFromPulseModal({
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

  const { alert, clientName, confirmedRow, slotNum, invoiceRef, jobName, endClientName, projectCode, amount, sentDate } = target || {};

  // Live check on open: scan live data to verify where the invoiceRef actually lives right now
  useEffect(() => {
    if (!isOpen || !target || !resolvedClientId || !invoiceRef) {
      setVerifying(false);
      return;
    }

    let isMounted = true;
    setVerifying(true);
    setLiveCheck(null);
    setError("");

    const targetJobUuid = target?.jobUuid || alert?.jobUuid || null;
    const targetInvoiceUuid = target?.invoiceUuid || alert?.invoiceUuid || null;

    (async () => {
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_invoice_slot",
            clientId: resolvedClientId,
            rowNum: confirmedRow,
            slotNum: slotNum,
            ...(targetJobUuid ? { jobUuid: targetJobUuid } : {}),
            ...(targetInvoiceUuid ? { invoiceUuid: targetInvoiceUuid } : {}),
            invoiceRef: invoiceRef,
            tabName: "Confirmed"
          })
        });

        const data = await res.json();
        if (!isMounted) return;

        if (data.success) {
          setLiveCheck(data);
        } else {
          console.warn("Live invoice verification returned error:", data.error);
          setLiveCheck({ found: true, liveRowNum: confirmedRow, liveSlotNum: slotNum, jobUuid: targetJobUuid, invoiceUuid: targetInvoiceUuid, unverified: true });
        }
      } catch (err) {
        if (!isMounted) return;
        console.warn("Live invoice check fetch failed:", err);
        setLiveCheck({ found: true, liveRowNum: confirmedRow, liveSlotNum: slotNum, jobUuid: targetJobUuid, invoiceUuid: targetInvoiceUuid, unverified: true });
      } finally {
        if (isMounted) setVerifying(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [isOpen, target, resolvedClientId, invoiceRef, confirmedRow, slotNum, alert?.jobUuid, alert?.invoiceUuid]);

  if (!isOpen || !target) return null;

  const effectiveRowNum = liveCheck?.liveRowNum || confirmedRow;
  const effectiveSlotNum = liveCheck?.liveSlotNum || slotNum;
  const effectiveAmount = liveCheck?.liveAmount || amount;
  const effectiveSentDate = liveCheck?.liveSentDate || sentDate;
  const effectiveClient = liveCheck?.liveClient || endClientName;
  const effectiveJob = liveCheck?.liveJobName || jobName;
  const isInvoiceAlreadyGone = liveCheck && liveCheck.found === false;
  const isCreditNote = Boolean(
    target?.isCreditNote ||
    isCreditNoteAlert({
      ...(alert || {}),
      invoiceNo: invoiceRef,
      invoiceRef,
      amount: effectiveAmount,
    })
  );
  const docLabel = isCreditNote ? "credit note" : "invoice";
  const DocLabel = isCreditNote ? "Credit note" : "Invoice";

  const handleConfirmAction = async () => {
    setDeleting(true);
    setError("");

    try {
      // 1. If invoice was found, clear the live slot on Confirmed jobs
      if (!isInvoiceAlreadyGone) {
        if (!resolvedClientId) {
          throw new Error("Unable to find client configuration in Pulse.");
        }

        const effJobUuid = liveCheck?.jobUuid || target?.jobUuid || alert?.jobUuid || null;
        const effInvoiceUuid = liveCheck?.invoiceUuid || target?.invoiceUuid || alert?.invoiceUuid || null;
        const updateRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_invoice_slot",
            clientId: resolvedClientId,
            clientName: clientName || "",
            tabName: "Confirmed",
            rowNum: effectiveRowNum,
            slotNum: effectiveSlotNum,
            ...(effJobUuid ? { jobUuid: effJobUuid } : {}),
            ...(effInvoiceUuid ? { invoiceUuid: effInvoiceUuid } : {}),
            invoiceRef: invoiceRef,
            jobClient: effectiveClient || "",
            jobName: effectiveJob || "",
            deleteSlot: true,
          })
        });

        const updateData = await updateRes.json();
        if (!updateData.success && !updateData.alreadyDeleted) {
          throw new Error(updateData.error || `Failed to remove ${docLabel} from Pulse.`);
        }
      }

      // 2. Resolve the proactive alert in AlertMemory & Redis before updating UI state
      const alertKey = alert?.alertKey;
      if (alertKey) {
        try {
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
              resolution: isInvoiceAlreadyGone
                ? `Resolved alert (${docLabel} reference already removed from confirmed jobs)`
                : `Deleted ${docLabel} from Pulse`
            })
          });
        } catch (resolveErr) {
          console.warn("Failed to mark proactive alert as resolved:", resolveErr);
        }
      }

      // 3. Notify parent component to update UI state immediately
      if (onDeleted) {
        onDeleted(alertKey, alert?.rowIndex);
      }
      onClose();
    } catch (err) {
      console.error(`Error deleting ${docLabel} from Pulse:`, err);
      const rawErr = err.message || `Failed to delete ${docLabel} from Pulse.`;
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
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}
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
          border: "1px solid #e2e8f0"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "16px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>
              {isInvoiceAlreadyGone ? "Resolve alert (already removed)" : `Delete ${docLabel} from Pulse`}
            </h3>
            {invoiceRef && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
                {isCreditNote ? "Credit note number:" : "Invoice reference:"} <strong>{invoiceRef}</strong>
              </div>
            )}
          </div>
          {!deleting && (
            <button
              onClick={close}
              style={{
                background: "none",
                border: "none",
                fontSize: "20px",
                lineHeight: "1",
                cursor: "pointer",
                color: "#94a3b8",
                padding: "4px"
              }}
              title="Close"
            >
              ×
            </button>
          )}
        </div>

        {/* Live check indicator */}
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
              gap: "8px"
            }}
          >
            <Spinner size={13} color="#0284c7" />
            <span>{isAdmin ? `Checking live spreadsheet to verify ${docLabel} reference location...` : `Checking Pulse to verify ${docLabel} reference...`}</span>
          </div>
        ) : isInvoiceAlreadyGone ? (
          <div
            style={{
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#1e40af",
              lineHeight: "1.45"
            }}
          >
            <strong>Live check result:</strong> This {docLabel} reference was not found anywhere in Pulse confirmed jobs. It appears to have already been removed or voided. You can safely resolve this alert now.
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
              lineHeight: "1.4"
            }}
          >
            <div>
              ✓ <strong>Live verified:</strong> {DocLabel} located in confirmed jobs
            </div>
          </div>
        ) : null}

        {/* Warning callout for active deletion */}
        {!isInvoiceAlreadyGone && (
          <div
            style={{
              background: "#fff5f5",
              border: "1px solid #fecaca",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "16px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#991b1b",
              lineHeight: "1.45"
            }}
          >
            This {docLabel} reference was not found in the accounting system (it may have been deleted or voided). Deleting it from Pulse will clear all details and resolve this alert. This action cannot be undone.
          </div>
        )}

        {/* Invoice details summary card */}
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
            gap: "6px"
          }}
        >
          {effectiveClient && (
            <div>
              <strong style={{ color: "#475569" }}>End client:</strong> {effectiveClient}
            </div>
          )}
          {effectiveJob && (
            <div>
              <strong style={{ color: "#475569" }}>Job:</strong> {effectiveJob}{projectCode ? ` [${projectCode}]` : ""}
            </div>
          )}
          {invoiceRef && (
            <div>
              <strong style={{ color: "#475569" }}>{isCreditNote ? "Credit note number:" : "Invoice reference:"}</strong> <span style={{ fontFamily: "monospace", fontWeight: "600", color: "#0f172a" }}>{invoiceRef}</span>
            </div>
          )}
          {effectiveAmount && (
            <div>
              <strong style={{ color: "#475569" }}>Amount:</strong> {formatMoney(effectiveAmount, 2, currencySymbol, thousandsSeparator)}
            </div>
          )}
          {effectiveSentDate && (
            <div>
              <strong style={{ color: "#475569" }}>{isCreditNote ? "Issue date:" : "Sent date:"}</strong> {effectiveSentDate}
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
              marginBottom: "16px"
            }}
          >
            {isAdmin ? error : sanitizeSpreadsheetTerms(error)}
          </div>
        )}

        {/* Modal actions */}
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
              opacity: deleting ? 0.6 : 1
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
              background: isInvoiceAlreadyGone ? "#1976d2" : "#dc2626",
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
              boxShadow: "0 1px 2px 0 rgba(0, 0, 0, 0.05)"
            }}
          >
            {deleting ? (
              <>
                <Spinner size={13} color="#fff" />
                <span>{isInvoiceAlreadyGone ? "Resolving alert..." : `Deleting ${docLabel}...`}</span>
              </>
            ) : isInvoiceAlreadyGone ? (
              "Resolve alert"
            ) : (
              `Delete ${docLabel} from Pulse`
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
