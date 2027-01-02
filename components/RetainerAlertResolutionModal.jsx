import React, { useState, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";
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
  const clientRecord = (effectiveClientName && allClientsMap?.[effectiveClientName])
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase()));
  const resolvedClientId = clientId
    || alertMeta?.pulseClientId
    || clientRecord?.clientId;

  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  const currencySymbol = preview?.currencySymbol || clientRecord?.currencySymbol || alertMeta?.currencySymbol || undefined;
  const thousandsSeparator = clientRecord?.thousandsSeparator || alertMeta?.thousandsSeparator || undefined;
  const fmtAmt = (v) => formatMoney(Number(v) || 0, 2, currencySymbol, thousandsSeparator);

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
    }, 30000);

    try {
      const action = resolutionType === "end"
        ? "compute_retainer_alert_resolution"
        : "compute_retainer_alert_change_amount_preview";
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          action,
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
          resolutionType,
          expectedByDate: alertMeta?.expectedByDate,
          lastInvoiceDate: alertMeta?.lastInvoiceDate,
          possibleMatchSentDate: alertMeta?.possibleMatchSentDate,
          possibleMatchAmount: alertMeta?.possibleMatchAmount,
          possibleMatchInvoiceNo: alertMeta?.possibleMatchInvoiceNo,
          possibleMatchVatAmount: alertMeta?.possibleMatchVatAmount,
          possibleMatchStatus: alertMeta?.possibleMatchStatus,
          possibleMatchConfirmedRow: alertMeta?.possibleMatchConfirmedRow,
          ...(alertMeta?.possibleMatchParentRow ? { possibleMatchParentRow: alertMeta.possibleMatchParentRow } : {}),
          ...(alertMeta?.possibleMatchJobUuid ? { possibleMatchJobUuid: alertMeta.possibleMatchJobUuid } : {}),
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
    alertMeta?.expectedByDate,
    alertMeta?.lastInvoiceDate,
    alertMeta?.possibleMatchSentDate,
    alertMeta?.possibleMatchAmount,
    alertMeta?.possibleMatchInvoiceNo,
    alertMeta?.possibleMatchVatAmount,
    alertMeta?.possibleMatchStatus,
    alertMeta?.possibleMatchConfirmedRow,
    alertMeta?.possibleMatchParentRow,
    alertMeta?.possibleMatchJobUuid,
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

  const isClosedBlocked = Boolean(resolutionType !== "end" && preview?.isClosedMonth && !preview?.canUnlockClosedMonths);

  const handleConfirm = async () => {
    if (!preview || isReadOnly || isClosedBlocked) return;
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
            action: "apply_retainer_alert_change_amount",
            clientId: resolvedClientId,
            clientName: effectiveClientName,
            client: alertMeta?.endClientName,
            jobName: alertMeta?.jobName,
            parentRowNum: alertMeta?.confirmedRow,
            ...(preview.targetJobUuid || alertMeta?.jobUuid ? { jobUuid: preview.targetJobUuid || alertMeta.jobUuid } : {}),
            ...(preview.retainerSeriesId || alertMeta?.retainerSeriesId ? { retainerSeriesId: preview.retainerSeriesId || alertMeta.retainerSeriesId } : {}),
            ...(preview.retainerPeriodId || alertMeta?.retainerPeriodId ? { retainerPeriodId: preview.retainerPeriodId || alertMeta.retainerPeriodId } : {}),
            updateMode: preview.updateMode,
            changeYm: preview.changeYm,
            changeMonth: preview.changeMonth,
            changeYear: preview.changeYear,
            newMonthlyAmount: preview.newMonthlyAmount,
            intervalMonths: preview.intervalMonths,
            targetRowOffset: preview.targetRowOffset,
            targetPeriodIndex: preview.targetPeriodIndex,
            targetPeriodYm: preview.targetPeriodYm,
            isVariableRetainer: Boolean(preview.isVariableRetainer),
            sourceInvoiceRef: preview.sourceInvoiceRef,
            ...(preview.accountingInvoiceId ? { accountingInvoiceId: preview.accountingInvoiceId } : {}),
            sourceInvoiceAmount: preview.invoiceAmount,
            sourceInvoiceSentDate: preview.sourceInvoiceSentDate,
            sourceInvoiceStatus: preview.sourceInvoiceStatus,
            ...(preview.sourceJobInfo?.jobUuid ? { sourceJobUuid: preview.sourceJobInfo.jobUuid } : {}),
            ...(preview.sourceJobInfo?.invoiceUuid ? { sourceInvoiceUuid: preview.sourceJobInfo.invoiceUuid } : {}),
            ...(preview.sourceJobInfo?.confirmedRow ? { sourceConfirmedRow: preview.sourceJobInfo.confirmedRow } : {}),
            ...(preview.sourceJobInfo?.slotNum ? { sourceSlotNum: preview.sourceJobInfo.slotNum } : {}),
            unlockClosedMonths: Boolean(preview.isClosedMonth && preview.canUnlockClosedMonths),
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
        fetch("/api/triage", {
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
            resolution: resolutionType === "end"
              ? "Retainer ended"
              : preview.updateMode === "whole_retainer"
                ? `Retainer amount updated to ${fmtAmt(preview.newMonthlyAmount)}/month`
                : `Retainer rate updated to ${fmtAmt(preview.newMonthlyAmount)}/month from ${preview.changeMonthLabel}`,
          }),
        }).catch((resolveErr) => {
          console.error("Failed to mark alert resolved:", resolveErr);
        });
      }
      Promise.resolve(onResolved(alertKey, alertMeta?.rowIndex)).catch(() => {});
      onClose();
    } catch (e) {
      const rawErr = e.message || "Failed to apply the change.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setApplying(false);
    }
  };

  const sourceJobLabel = preview?.sourceJobInfo
    ? `${preview.sourceJobInfo.client ? `${preview.sourceJobInfo.client} - ` : ""}${preview.sourceJobInfo.jobName || ""}`.trim()
    : "";
  const invoiceActionVerb = preview?.sourceJobInfo ? "moved onto" : "attached to";
  const invoiceRefLabel = preview?.sourceInvoiceRef ? ` (#${preview.sourceInvoiceRef})` : "";
  const targetPeriodText = preview?.periodLabel || preview?.changeMonthLabel || "this billing period";

  const modalContent = (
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
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#333", marginBottom: "16px", lineHeight: "1.45" }}>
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
                  <div style={{ marginTop: "8px" }}>
                    An alternative invoice was found for <strong>{fmtAmt(preview.newPerInvoiceAmount)}</strong>
                    {preview.intervalMonths > 1 ? ` (covering ${preview.intervalMonths} months)` : ""}.
                  </div>
                  <div style={{ marginTop: "8px", padding: "10px", background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: "6px" }}>
                    {preview.updateMode === "whole_retainer" ? (
                      <>
                        Since <strong>{preview.changeMonthLabel}</strong> is the first billing period of this retainer with no prior invoices or expenses, the retainer&apos;s monthly revenue will be updated in place from{" "}
                        <strong>{fmtAmt(preview.previousMonthlyAmount)}/month</strong> to{" "}
                        <strong>{fmtAmt(preview.newMonthlyAmount)}/month</strong>
                        {preview.intervalMonths > 1 ? ` (${fmtAmt(preview.newPerInvoiceAmount)} per ${preview.intervalMonths}-month invoice)` : ""} — without splitting the job.
                        {preview.sourceInvoiceRef ? (
                          <> The alternative invoice{invoiceRefLabel} will be {invoiceActionVerb} the <strong>{targetPeriodText}</strong> billing period.</>
                        ) : null}
                      </>
                    ) : (
                      <>
                        From <strong>{preview.changeMonthLabel}</strong> onwards, the retainer&apos;s ongoing rate will be updated to{" "}
                        <strong>{fmtAmt(preview.newMonthlyAmount)}/month</strong>
                        {preview.intervalMonths > 1 ? ` (${fmtAmt(preview.newPerInvoiceAmount)} per ${preview.intervalMonths}-month invoice)` : ""} on the same retainer job without splitting it. Earlier billing periods will stay unchanged.
                        {preview.sourceInvoiceRef ? (
                          <> The alternative invoice{invoiceRefLabel} will be {invoiceActionVerb} the <strong>{targetPeriodText}</strong> billing period.</>
                        ) : null}
                      </>
                    )}
                  </div>
                  {preview.isClosedMonth && (
                    <div style={{
                      marginTop: "8px",
                      padding: "10px",
                      background: preview.canUnlockClosedMonths ? "#fffbeb" : "#fef2f2",
                      border: `1px solid ${preview.canUnlockClosedMonths ? "#fde68a" : "#fecaca"}`,
                      borderRadius: "6px",
                      color: preview.canUnlockClosedMonths ? "#92400e" : "#991b1b",
                    }}>
                      {preview.canUnlockClosedMonths ? (
                        <>
                          <strong>{preview.changeMonthLabel}</strong> is in a closed period (reconciled through <strong>{preview.reconciledThroughLabel || preview.reconciledThroughYm}</strong>). Confirming will unlock and update it.
                        </>
                      ) : (
                        <>
                          <strong>{preview.changeMonthLabel}</strong> is in a closed period (reconciled through <strong>{preview.reconciledThroughLabel || preview.reconciledThroughYm}</strong>). Ask a client manager or administrator to apply this change.
                        </>
                      )}
                    </div>
                  )}
                  {preview.sourceJobInfo && (
                    <div style={{
                      marginTop: "8px",
                      padding: "10px",
                      background: preview.sourceJobInfo.willDeleteSourceJob ? "#fef2f2" : "#fffbeb",
                      border: `1px solid ${preview.sourceJobInfo.willDeleteSourceJob ? "#fecaca" : "#fde68a"}`,
                      borderRadius: "6px",
                      color: preview.sourceJobInfo.willDeleteSourceJob ? "#991b1b" : "#92400e",
                    }}>
                      {preview.sourceJobInfo.willDeleteSourceJob ? (
                        <>
                          This invoice is currently attached to the standalone job <strong>&quot;{sourceJobLabel || preview.sourceJobInfo.jobName}&quot;</strong>
                          {isAdmin && preview.sourceJobInfo.confirmedRow ? <> (row {preview.sourceJobInfo.confirmedRow})</> : ""} with no other invoices or expenses. That standalone job will be removed once{invoiceRefLabel} is moved onto this retainer.
                        </>
                      ) : (
                        <>
                          This invoice will be moved from <strong>&quot;{sourceJobLabel || preview.sourceJobInfo.jobName}&quot;</strong>
                          {isAdmin && preview.sourceJobInfo.confirmedRow ? <> (row {preview.sourceJobInfo.confirmedRow})</> : ""}. That job and its other entries will stay intact.
                        </>
                      )}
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
                disabled={applying || isReadOnly || isClosedBlocked}
                style={{ padding: "8px 22px", background: (isReadOnly || isClosedBlocked) ? "#94a3b8" : (resolutionType === "end" ? "#dc2626" : "#7c3aed"), color: "#fff", border: "none", borderRadius: "6px", cursor: (isReadOnly || isClosedBlocked) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
              >
                Confirm {resolutionType === "end" ? "end retainer" : "change amount"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
