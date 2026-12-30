import React, { useState, useEffect, useCallback } from "react";
import Spinner from "./Spinner";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";

export default function RetainerAlertResolutionModal({
  resolutionType,
  alertMeta,
  alertKey,
  sessionId,
  clientId,
  clientName,
  isAdmin: propIsAdmin,
  onClose,
  onResolved
}) {
  const { allClientsMap, user } = useAppGlobals();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isAdmin = propIsAdmin !== undefined
    ? Boolean(propIsAdmin)
    : Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const mobileViewport = useMobileVisualViewport(true);

  const effectiveClientName = clientName || alertMeta?.clientName || "";
  const resolvedClientId = clientId
    || alertMeta?.pulseClientId
    || (effectiveClientName && allClientsMap?.[effectiveClientName]?.clientId)
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase())?.clientId);

  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  const fetchPreview = useCallback(async () => {
    if (!resolvedClientId) {
      setError("Could not find client configuration in Pulse.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError("");

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 30000); // 30-second timeout

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          action: "compute_retainer_alert_resolution",
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
          resolutionType,
          lastInvoiceDate: alertMeta?.lastInvoiceDate,
          possibleMatchSentDate: alertMeta?.possibleMatchSentDate,
          possibleMatchAmount: alertMeta?.possibleMatchAmount,
          possibleMatchInvoiceNo: alertMeta?.possibleMatchInvoiceNo,
          possibleMatchConfirmedRow: alertMeta?.possibleMatchConfirmedRow,
        }),
      });
      clearTimeout(timeoutId);

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Could not compute the resolution.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      } else {
        setPreview(data);
      }
    } catch (e) {
      clearTimeout(timeoutId);
      if (e.name === "AbortError") {
        setError("Working out the retainer change timed out. Please try again.");
      } else {
        const rawErr = e.message || "Could not compute the resolution.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      }
    } finally {
      setLoading(false);
    }
  }, [
    resolvedClientId,
    effectiveClientName,
    alertMeta?.endClientName,
    alertMeta?.jobName,
    alertMeta?.jobUuid,
    alertMeta?.retainerSeriesId,
    alertMeta?.retainerPeriodId,
    alertMeta?.confirmedRow,
    alertMeta?.lastInvoiceDate,
    alertMeta?.possibleMatchSentDate,
    alertMeta?.possibleMatchAmount,
    alertMeta?.possibleMatchInvoiceNo,
    alertMeta?.possibleMatchConfirmedRow,
    resolutionType,
    isAdmin
  ]);

  useEffect(() => {
    fetchPreview();
  }, [fetchPreview, retryKey]);

  const close = () => { if (!applying) onClose(); };

  useModalEscape(true, close, {
    isSaving: Boolean(applying),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const handleConfirm = async () => {
    if (!preview || isReadOnly) return;
    setApplying(true);
    setError("");
    try {
      let res, data;
      if (resolutionType === "end") {
        res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "change_retainer_end_date",
            clientId: resolvedClientId,
            clientName: effectiveClientName,
            client: alertMeta?.endClientName,
            jobName: alertMeta?.jobName,
            parentRowNum: alertMeta?.confirmedRow,
            ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
            ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
            ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
            newEndDate: preview.computedEndDate,
          }),
        });
      } else {
        res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "change_retainer_monthly_amount",
            clientId: resolvedClientId,
            clientName: effectiveClientName,
            client: alertMeta?.endClientName,
            jobName: alertMeta?.jobName,
            parentRowNum: alertMeta?.confirmedRow,
            ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
            ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
            ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
            changeMonth: preview.changeMonth,
            changeYear: preview.changeYear,
            newMonthlyAmount: preview.newMonthlyAmount,
            sourceInvoiceRef: preview.sourceInvoiceRef,
            sourceInvoiceSentDate: preview.sourceInvoiceSentDate,
            sourceInvoiceDaysToPay: preview.sourceRowInfo?.daysToPay,
            sourceInvoiceStatus: preview.sourceRowInfo?.status,
            sourceConfirmedRow: preview.sourceRowInfo?.confirmedRow,
          }),
        });
      }
      data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || (data?.blocked ? data.error : "Failed to apply the change.");
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setApplying(false);
        return;
      }
      
      if (alertKey) {
        try {
          await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              alertKey,
              rowIndex: alertMeta?.rowIndex,
              alertData: alertMeta,
              clientId: resolvedClientId || alertMeta?.clientId || alertMeta?.pulseClientId || "",
              clientName: effectiveClientName || alertMeta?.clientName || alertMeta?.endClientName || "",
              sessionId: sessionId || "",
              resolution: resolutionType === "end" ? "Retainer ended" : "Retainer amount changed",
            }),
          });
        } catch (resolveErr) {
          console.error("Failed to mark alert resolved:", resolveErr);
        }
      }
      await onResolved(alertKey, alertMeta?.rowIndex);
      onClose();
    } catch (e) {
      const rawErr = e.message || "Failed to apply the change.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setApplying(false);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport
          ? getSafeAreaOverlayPadding(mobileViewport, 12)
          : "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))",
        boxSizing: "border-box",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}
    >
      <div style={{ background: "#fff", borderRadius: "12px", padding: "24px", width: "min(92vw, 480px)", maxHeight: "min(88vh, 100%)", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>
            {resolutionType === "end" ? "End retainer" : "Change retainer amount"} - {alertMeta?.endClientName}
          </h3>
          {!applying && <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>}
        </div>

        {(loading || applying) ? (
          <div style={{ padding: "30px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px", textAlign: "center" }}>
            <Spinner size={32} color="#7c3aed" />
            <div style={{ fontSize: "var(--pma-text-md, 14px)", color: "#5b21b6", fontWeight: "600" }}>
              {applying ? "Applying the change - this can take a little while..." : "Working out what this change would do..."}
            </div>
            {applying && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#999" }}>Please don&apos;t close this window until it&apos;s done.</div>}
          </div>
        ) : error && !preview ? (
          <div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#d32f2f", background: "#fff5f5", padding: "12px", borderRadius: "6px", marginBottom: "16px" }}>
              {error}
            </div>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={close}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => setRetryKey(k => k + 1)}
                style={{ padding: "8px 16px", background: "#7c3aed", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
              >
                Try again
              </button>
            </div>
          </div>
        ) : preview && (
          <>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#333", marginBottom: "16px" }}>
              <div><strong>Job:</strong> {alertMeta?.jobName}</div>
              {resolutionType === "end" ? (
                <>
                  <div style={{ marginTop: "8px" }}>Last invoice was sent on <strong>{preview.lastInvoiceSentDate}</strong>, covering <strong>{preview.coveredPeriodLabel}</strong>.</div>
                  <div style={{ marginTop: "8px", padding: "10px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px" }}>
                    The retainer&apos;s end date will be set to <strong>{preview.computedEndDateLabel}</strong>. Any future billing periods beyond this date will be removed (only if they contain no real invoice or expense data - otherwise this will be blocked).
                  </div>
                </>
              ) : (
                <>
                  <div style={{ marginTop: "8px" }}>An alternative invoice was found for <strong>£{preview.newPerInvoiceAmount.toFixed(2)}</strong>{preview.intervalMonths > 1 ? ` (covering ${preview.intervalMonths} months)` : ""}.</div>
                  <div style={{ marginTop: "8px", padding: "10px", background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: "6px" }}>
                    From <strong>{preview.changeMonthLabel}</strong>, the retainer will be split into a new job at <strong>£{preview.newMonthlyAmount.toFixed(2)}/month</strong>{preview.intervalMonths > 1 ? ` (£${preview.newPerInvoiceAmount.toFixed(2)} per ${preview.intervalMonths}-month invoice)` : ""}. The existing job will end the month before. The alternative invoice{preview.sourceInvoiceRef ? ` (#${preview.sourceInvoiceRef})` : ""} will become the new job&apos;s first invoice.
                  </div>
                  {preview.sourceRowInfo && (
                    <div style={{ marginTop: "8px", padding: "10px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px" }}>
                      This invoice is currently attached to a different job{isAdmin ? <> on row <strong>{preview.sourceRowInfo.confirmedRow}</strong></> : ""} ({preview.sourceRowInfo.client} - {preview.sourceRowInfo.jobName}). <strong>That job&apos;s data will be permanently cleared</strong>{isAdmin ? <> - {preview.sourceRowInfo.totalRowsToClear > 1 ? `all ${preview.sourceRowInfo.totalRowsToClear} of its rows (the parent row plus ${preview.sourceRowInfo.totalRowsToClear - 1} child row${preview.sourceRowInfo.totalRowsToClear - 1 === 1 ? "" : "s"})` : "its one row"} -</> : ""} (client, job, revenue, dates, and all attached invoices/expenses) since it&apos;s being relocated onto this retainer.
                    </div>
                  )}
                </>
              )}
            </div>

            {error && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginBottom: "12px" }}>{error}</div>}

            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={close}
                disabled={applying}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={applying || isReadOnly}
                style={{ padding: "8px 22px", background: isReadOnly ? "#94a3b8" : (resolutionType === "end" ? "#dc2626" : "#7c3aed"), color: "#fff", border: "none", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
              >
                Confirm {resolutionType === "end" ? "end retainer" : "change amount"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
