import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";

export default function RetainerMoveInvoiceModal({
  alertMeta,
  alertKey = undefined,
  sessionId = undefined,
  clientId,
  clientName,
  isAdmin: propIsAdmin,
  onClose,
  onResolved,
  zIndex = 10065,
}) {
  const { allClientsMap, user } = useAppGlobals();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isAdmin = propIsAdmin !== undefined
    ? Boolean(propIsAdmin)
    : Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));

  const effectiveClientName = clientName || alertMeta?.clientName || "";
  const clientRecord = (effectiveClientName && allClientsMap?.[effectiveClientName])
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase()));
  const resolvedClientId = clientId || alertMeta?.pulseClientId || clientRecord?.clientId;
  const currencySymbol = clientRecord?.currencySymbol || alertMeta?.currencySymbol || undefined;
  const thousandsSeparator = clientRecord?.thousandsSeparator || alertMeta?.thousandsSeparator || undefined;
  const fmtAmt = (v) => formatMoney(Number(v) || 0, 2, currencySymbol, thousandsSeparator);

  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [overridePeriodRevenue, setOverridePeriodRevenue] = useState(true);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  const previewAbortRef = useRef(null);
  const fetchPreview = useCallback(async () => {
    if (!resolvedClientId) {
      setError("Could not find client configuration in Pulse.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError("");
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          action: "compute_retainer_move_invoice_preview",
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
          expectedByDate: alertMeta?.expectedByDate,
          lastInvoiceDate: alertMeta?.lastInvoiceDate,
          possibleMatchSentDate: alertMeta?.possibleMatchSentDate,
          possibleMatchAmount: alertMeta?.possibleMatchAmount,
          possibleMatchInvoiceNo: alertMeta?.possibleMatchInvoiceNo,
          possibleMatchVatAmount: alertMeta?.possibleMatchVatAmount,
          possibleMatchStatus: alertMeta?.possibleMatchStatus,
          possibleMatchConfirmedRow: alertMeta?.possibleMatchConfirmedRow,
          ...(alertMeta?.possibleMatchJobUuid ? { possibleMatchJobUuid: alertMeta.possibleMatchJobUuid } : {}),
        }),
      });
      clearTimeout(timeoutId);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Could not prepare the invoice move.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      } else {
        setPreview(data);
        setOverridePeriodRevenue(Boolean(data.defaultOverridePeriodRevenue ?? data.amountDiffers));
      }
    } catch (e) {
      clearTimeout(timeoutId);
      if (previewAbortRef.current !== controller) return;
      if (e.name === "AbortError") {
        setError("Preparing the invoice move timed out. Please try again.");
      } else {
        const rawErr = e.message || "Could not prepare the invoice move.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      }
    } finally {
      if (previewAbortRef.current === controller) setLoading(false);
    }
  }, [
    resolvedClientId,
    effectiveClientName,
    alertMeta?.endClientName,
    alertMeta?.jobName,
    alertMeta?.jobUuid,
    alertMeta?.possibleMatchJobUuid,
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
    isAdmin,
  ]);

  useEffect(() => {
    fetchPreview();
    return () => previewAbortRef.current?.abort();
  }, [fetchPreview, retryKey]);

  const close = () => {
    if (!applying) onClose();
  };

  useModalEscape(true, close, {
    isSaving: Boolean(applying),
    hasUnsavedChanges: false,
  });

  const isAttached = Boolean(preview?.sourceJobInfo || alertMeta?.possibleMatchJobUuid || alertMeta?.possibleMatchConfirmedRow);

  const handleConfirm = async () => {
    if (!preview || isReadOnly) return;
    setApplying(true);
    setError("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_retainer_move_invoice",
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          ...(preview.targetJobUuid || alertMeta?.jobUuid ? { jobUuid: preview.targetJobUuid || alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(preview.retainerPeriodId || alertMeta?.retainerPeriodId ? { retainerPeriodId: preview.retainerPeriodId || alertMeta.retainerPeriodId } : {}),
          targetRowOffset: preview.targetRowOffset,
          targetPeriodIndex: preview.targetPeriodIndex,
          targetPeriodYm: preview.targetPeriodYm,
          isVariableRetainer: Boolean(preview.isVariableRetainer),
          invoiceNo: preview.invoiceNo,
          ...(preview.accountingInvoiceId ? { accountingInvoiceId: preview.accountingInvoiceId } : {}),
          invoiceAmount: preview.invoiceAmount,
          invoiceSentDate: preview.invoiceSentDate,
          invoiceStatus: preview.invoiceStatus,
          overridePeriodRevenue: Boolean(preview.amountDiffers && overridePeriodRevenue),
          ...(preview.sourceJobInfo?.jobUuid ? { sourceJobUuid: preview.sourceJobInfo.jobUuid } : {}),
          ...(preview.sourceJobInfo?.invoiceUuid ? { sourceInvoiceUuid: preview.sourceJobInfo.invoiceUuid } : {}),
          ...(preview.sourceJobInfo?.confirmedRow ? { sourceConfirmedRow: preview.sourceJobInfo.confirmedRow } : {}),
          ...(preview.sourceJobInfo?.slotNum ? { sourceSlotNum: preview.sourceJobInfo.slotNum } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to move invoice onto retainer.";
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
            resolution: isAttached
              ? `Moved #${preview.invoiceNo} onto retainer (${preview.periodLabel})`
              : `Attached #${preview.invoiceNo} onto retainer (${preview.periodLabel})`,
          }),
        }).catch((resolveErr) => {
          console.error("Failed to mark alert resolved:", resolveErr);
        });
      }
      Promise.resolve(onResolved?.(alertKey, alertMeta?.rowIndex)).catch(() => {});
      onClose();
    } catch (e) {
      const rawErr = e.message || "Failed to move invoice onto retainer.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setApplying(false);
    }
  };

  const titleText = `${isAttached ? "Move invoice to retainer" : "Attach invoice to retainer"} - ${alertMeta?.endClientName || ""}`;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 520px)",
          maxWidth: mobileViewport ? "100%" : "520px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}
      >
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>{titleText}</h3>
          {!applying && (
            <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>
          )}
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px 18px" : "16px 24px 24px",
            overscrollBehavior: "contain",
          }}
        >
          {(loading || applying) ? (
            <div style={{ padding: "30px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px", textAlign: "center" }}>
              <Spinner size={32} color="#059669" />
              <div style={{ fontSize: "var(--pma-text-md, 14px)", color: "#047857", fontWeight: "600" }}>
                {applying ? "Moving invoice onto retainer..." : "Checking invoice and retainer details..."}
              </div>
              {applying && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#999" }}>Please keep this window open until it completes.</div>}
            </div>
          ) : error && !preview ? (
            <div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#d32f2f", background: "#fff5f5", padding: "12px", borderRadius: "6px", marginBottom: "16px" }}>
                {error}
              </div>
              <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                <button type="button" onClick={close} style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>
                  Close
                </button>
                <button type="button" onClick={() => setRetryKey((k) => k + 1)} style={{ padding: "8px 16px", background: "#059669", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}>
                  Try again
                </button>
              </div>
            </div>
          ) : preview && (
            <>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#333", display: "flex", flexDirection: "column", gap: "10px", marginBottom: "16px" }}>
                <div><strong>Retainer job:</strong> {preview.targetJobName}</div>
                <div style={{ padding: "10px", background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: "6px", lineHeight: "1.45" }}>
                  Invoice <strong>#{preview.invoiceNo}</strong> for <strong>{fmtAmt(preview.invoiceAmount)}</strong>
                  {preview.invoiceSentDate ? ` (sent ${preview.invoiceSentDate})` : ""} will be placed on the{" "}
                  <strong>{preview.periodLabel}</strong> billing period.
                </div>

                {Array.isArray(preview.lineItems) && preview.lineItems.length >= 2 && (
                  <div style={{ padding: "10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                      Invoice line items
                    </div>
                    {preview.lineItems.map((li, idx) => (
                      <div key={li.lineId || idx} style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", padding: "2px 0" }}>
                        <span style={{ overflowWrap: "anywhere" }}>{li.description || "Line item"}</span>
                        <span style={{ fontWeight: "600", whiteSpace: "nowrap", color: li.amount < 0 ? "#b91c1c" : "#0f172a" }}>
                          {fmtAmt(li.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {preview.amountDiffers && (
                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "10px", borderRadius: "6px", border: `1px solid ${overridePeriodRevenue ? "#059669" : "#e2e8f0"}`, background: overridePeriodRevenue ? "#f0fdf4" : "#ffffff", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={overridePeriodRevenue}
                      onChange={(e) => setOverridePeriodRevenue(e.target.checked)}
                      style={{ marginTop: "3px", accentColor: "#059669" }}
                    />
                    <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", lineHeight: "1.45" }}>
                      <div style={{ fontWeight: "600", color: "#0f172a" }}>
                        Override {preview.periodLabel} retainer fee to {fmtAmt(preview.invoiceNetFee)}
                      </div>
                      <div style={{ color: "#475569", marginTop: "2px" }}>
                        When checked, {preview.periodLabel} recognises <strong>{fmtAmt(preview.invoiceNetFee)}</strong> while ongoing billing periods stay at{" "}
                        <strong>{fmtAmt(preview.ongoingMonthlyRevenue)}/month</strong>. When unchecked, {preview.periodLabel} keeps its{" "}
                        <strong>{fmtAmt(preview.expectedPeriodAmount)}</strong> fee budget.
                      </div>
                    </div>
                  </label>
                )}

                {preview.sourceJobInfo && (
                  <div style={{
                    padding: "10px",
                    borderRadius: "6px",
                    background: preview.sourceJobInfo.willDeleteSourceJob ? "#fef2f2" : "#fffbeb",
                    border: `1px solid ${preview.sourceJobInfo.willDeleteSourceJob ? "#fecaca" : "#fde68a"}`,
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    lineHeight: "1.45",
                    color: preview.sourceJobInfo.willDeleteSourceJob ? "#991b1b" : "#92400e",
                  }}>
                    {preview.sourceJobInfo.willDeleteSourceJob ? (
                      <>
                        This invoice is currently attached to the standalone job <strong>&quot;{preview.sourceJobInfo.jobName}&quot;</strong>
                        {isAdmin && preview.sourceJobInfo.confirmedRow ? <> (row {preview.sourceJobInfo.confirmedRow})</> : ""} with no other invoices or expenses. That standalone job will be removed once #{preview.invoiceNo} is moved onto this retainer.
                      </>
                    ) : (
                      <>
                        This invoice will be moved from <strong>&quot;{preview.sourceJobInfo.jobName}&quot;</strong>
                        {isAdmin && preview.sourceJobInfo.confirmedRow ? <> (row {preview.sourceJobInfo.confirmedRow})</> : ""}. Its other entries will stay intact.
                      </>
                    )}
                  </div>
                )}
              </div>

              {error && (
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginBottom: "12px" }}>
                  {error}
                </div>
              )}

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
                  style={{ padding: "8px 20px", background: isReadOnly ? "#94a3b8" : "#059669", color: "#fff", border: "none", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                >
                  {isAttached ? "Confirm move to retainer" : "Confirm attach to retainer"}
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
