import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";

export default function RetainerSplitInvoiceModal({
  alertMeta,
  alertKey,
  automationCommanderSheetId,
  sessionId,
  clientSheetId,
  masterSheetId,
  clientName,
  isAdmin: propIsAdmin,
  onClose,
  onResolved
}) {
  const { allClientsMap, user } = useAppGlobals();
  const isAdmin = propIsAdmin !== undefined
    ? Boolean(propIsAdmin)
    : Boolean(user?.isAdmin || user?.role === "Admin");

  const effectiveClientName = clientName || alertMeta?.clientName || "";
  const resolvedClientSheetId = clientSheetId
    || alertMeta?.clientSheetId
    || (effectiveClientName && allClientsMap?.[effectiveClientName]?.clientSheetId)
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase())?.clientSheetId);
  const resolvedMasterSheetId = masterSheetId
    || alertMeta?.masterSheetId
    || (effectiveClientName && allClientsMap?.[effectiveClientName]?.masterSheetId)
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase())?.masterSheetId);
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [splitMode, setSplitMode] = useState("extra_revenue");
  const [costMonth, setCostMonth] = useState("");
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  const fetchPreview = useCallback(async () => {
    if (!resolvedClientSheetId) {
      setError(isAdmin ? "Could not find the client's spreadsheet ID. Please ensure the client sheet is configured." : "Could not find client configuration in Pulse.");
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
          action: "compute_retainer_split_invoice_preview",
          clientSheetId: resolvedClientSheetId,
          masterSheetId: resolvedMasterSheetId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
          lastInvoiceDate: alertMeta?.lastInvoiceDate,
          possibleMatchSentDate: alertMeta?.possibleMatchSentDate,
          possibleMatchAmount: alertMeta?.possibleMatchAmount,
          possibleMatchInvoiceNo: alertMeta?.possibleMatchInvoiceNo,
          possibleMatchVatAmount: alertMeta?.possibleMatchVatAmount,
          possibleMatchStatus: alertMeta?.possibleMatchStatus,
          possibleMatchConfirmedRow: alertMeta?.possibleMatchConfirmedRow,
        }),
      });
      clearTimeout(timeoutId);

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Could not compute the split.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      } else {
        setPreview(data);
        setSplitMode("extra_revenue");
        setCostMonth(data.defaultCostMonth || "");
      }
    } catch (e) {
      clearTimeout(timeoutId);
      if (e.name === "AbortError") {
        setError("Working out the split timed out. Please try again.");
      } else {
        const rawErr = e.message || "Could not compute the split.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      }
    } finally {
      setLoading(false);
    }
  }, [
    resolvedClientSheetId,
    resolvedMasterSheetId,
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
    alertMeta?.possibleMatchVatAmount,
    alertMeta?.possibleMatchStatus,
    alertMeta?.possibleMatchConfirmedRow,
    isAdmin
  ]);

  useEffect(() => {
    fetchPreview();
  }, [fetchPreview, retryKey]);

  const close = () => { if (!applying) onClose(); };

  const handleConfirm = async () => {
    if (!preview) return;
    setApplying(true);
    setError("");
    const activeSplitMode = preview.difference > 0 ? splitMode : "extra_revenue";
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_retainer_split_invoice",
          clientSheetId: resolvedClientSheetId,
          masterSheetId: resolvedMasterSheetId,
          automationCommanderSheetId,
          clientName: effectiveClientName,
          client: alertMeta?.endClientName,
          jobName: alertMeta?.jobName,
          parentRowNum: alertMeta?.confirmedRow,
          missingRowNum: preview.missingRowNum,
          ...(alertMeta?.jobUuid ? { jobUuid: alertMeta.jobUuid } : {}),
          ...(alertMeta?.retainerSeriesId ? { retainerSeriesId: alertMeta.retainerSeriesId } : {}),
          ...(alertMeta?.retainerPeriodId ? { retainerPeriodId: alertMeta.retainerPeriodId } : {}),
          standardMonthlyAmount: preview.standardMonthlyAmount,
          altAmount: preview.altAmount,
          altSentDate: preview.altSentDate,
          altInvoiceNo: preview.altInvoiceNo,
          altStatus: preview.altStatus,
          vatAmount: preview.vatAmount,
          difference: preview.difference,
          extraJobName: preview.extraJobName,
          extraJobMonth: preview.extraJobMonth,
          extraJobYear: preview.extraJobYear,
          existingConfirmedRow: preview.existingJobInfo?.confirmedRow,
          splitMode: activeSplitMode,
          costMonth: activeSplitMode === "recharged_expense" ? costMonth.trim() : "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to apply the split.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setApplying(false);
        return;
      }

      if (alertKey && automationCommanderSheetId) {
        try {
          await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              automationCommanderSheetId,
              alertKey,
              rowIndex: alertMeta?.rowIndex,
              alertData: alertMeta,
              clientName: effectiveClientName || alertMeta?.endClientName || "",
              sessionId: sessionId || "",
              resolution: activeSplitMode === "recharged_expense"
                ? "Invoice recorded with recharged expenses on retainer"
                : "Invoice split between retainer and extra revenue job",
            }),
          });
        } catch (resolveErr) {
          console.error("Failed to mark alert resolved:", resolveErr);
        }
      }
      await onResolved(alertKey, alertMeta?.rowIndex);
      onClose();
    } catch (e) {
      const rawErr = e.message || "Failed to apply the split.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setApplying(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Split invoice - ${alertMeta?.endClientName || ""}`}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1000,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport ? "8px" : "16px",
        boxSizing: "border-box",
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        className="retainer-split-modal-card"
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 520px)",
          maxWidth: mobileViewport ? "100%" : "520px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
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
          <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700" }}>
            Split invoice - {alertMeta?.endClientName}
          </h3>
          {!applying && <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>}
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
            <Spinner size={32} color="#0891b2" />
            <div style={{ fontSize: "14px", color: "#0e7490", fontWeight: "600" }}>
              {applying ? "Applying changes - this can take a little while..." : "Working out the split..."}
            </div>
            {applying && <div style={{ fontSize: "12px", color: "#999" }}>Please don&apos;t close this window until it&apos;s done.</div>}
          </div>
        ) : error && !preview ? (
          <div>
            <div style={{ fontSize: "13px", color: "#d32f2f", background: "#fff5f5", padding: "12px", borderRadius: "6px", marginBottom: "16px" }}>
              {error}
            </div>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={close}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => setRetryKey(k => k + 1)}
                style={{ padding: "8px 16px", background: "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
              >
                Try again
              </button>
            </div>
          </div>
        ) : preview && (
          <>
            <div style={{ fontSize: "13px", color: "#333", marginBottom: "16px" }}>
              <div><strong>Job:</strong> {alertMeta?.jobName}</div>
              <div style={{ marginTop: "8px", padding: "10px", background: "#ecfeff", border: "1px solid #a5f3fc", borderRadius: "6px" }}>
                {preview.difference > 0 ? (
                  <>
                    Invoice #{preview.altInvoiceNo} (sent {preview.altSentDate}) is for <strong>£{preview.altAmount.toFixed(2)}</strong> vs the standard monthly fee of <strong>£{preview.standardMonthlyAmount.toFixed(2)}</strong> — an excess of <strong>+£{preview.difference.toFixed(2)}</strong>.
                  </>
                ) : (
                  <>
                    The retainer&apos;s <strong>{preview.missingRowPeriodLabel}</strong> invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""} will be recorded at the standard <strong>£{preview.standardMonthlyAmount.toFixed(2)}</strong>, using invoice #{preview.altInvoiceNo} sent {preview.altSentDate}.
                  </>
                )}
              </div>

              {preview.difference > 0 ? (
                <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontSize: "12px", fontWeight: "600", color: "#475569" }}>
                    Choose how to handle the +£{preview.difference.toFixed(2)} difference:
                  </div>

                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "10px", borderRadius: "6px", border: `1px solid ${splitMode === "extra_revenue" ? "#0891b2" : "#e2e8f0"}`, background: splitMode === "extra_revenue" ? "#f0fdff" : "#fff", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="retainerSplitMode"
                      value="extra_revenue"
                      checked={splitMode === "extra_revenue"}
                      onChange={() => setSplitMode("extra_revenue")}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ fontSize: "12.5px", lineHeight: "1.45" }}>
                      <div style={{ fontWeight: "600", color: "#0f172a" }}>Create extra revenue job</div>
                      <div style={{ color: "#475569", marginTop: "2px" }}>
                        Records <strong>£{preview.standardMonthlyAmount.toFixed(2)}</strong> on the <strong>{preview.missingRowPeriodLabel}</strong> retainer invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""}.{" "}
                        {preview.existingJobInfo ? (
                          <>Applies +£{preview.difference.toFixed(2)} to the existing job{isAdmin ? <> on row <strong>{preview.existingJobInfo.confirmedRow}</strong></> : ""} ({preview.existingJobInfo.jobName}), renamed to <strong>&quot;{preview.extraJobName}&quot;</strong>.</>
                        ) : (
                          <>Creates a standalone job called <strong>&quot;{preview.extraJobName}&quot;</strong> with revenue £{preview.difference.toFixed(2)}.</>
                        )}
                      </div>
                    </div>
                  </label>

                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "10px", borderRadius: "6px", border: `1px solid ${splitMode === "recharged_expense" ? "#0891b2" : "#e2e8f0"}`, background: splitMode === "recharged_expense" ? "#f0fdff" : "#fff", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="retainerSplitMode"
                      value="recharged_expense"
                      checked={splitMode === "recharged_expense"}
                      onChange={() => setSplitMode("recharged_expense")}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ fontSize: "12.5px", lineHeight: "1.45", flex: 1 }}>
                      <div style={{ fontWeight: "600", color: "#0f172a" }}>Record excess as recharged expenses on this invoice</div>
                      <div style={{ color: "#475569", marginTop: "2px" }}>
                        Records the full <strong>£{preview.altAmount.toFixed(2)}</strong> on the <strong>{preview.missingRowPeriodLabel}</strong> retainer invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""}, marks <strong>£{preview.difference.toFixed(2)}</strong> as recharged expenses, and adds £{preview.difference.toFixed(2)} to the retainer&apos;s recharged expenses budget (fee revenue stays £{preview.standardMonthlyAmount.toFixed(2)}/mo).
                      </div>
                      {splitMode === "recharged_expense" && (
                        <div style={{ marginTop: "8px" }} onClick={e => e.stopPropagation()}>
                          <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                            Cost month (optional, e.g. {preview.defaultCostMonth || "Oct-26"})
                          </label>
                          <input
                            type="text"
                            value={costMonth}
                            onChange={e => setCostMonth(e.target.value)}
                            placeholder={preview.defaultCostMonth || "e.g. Oct-26"}
                            style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", color: "#0f172a" }}
                          />
                          <div style={{ fontSize: "11px", color: "#64748b", marginTop: "3px" }}>
                            Leave blank to align with the invoice date, or specify when the underlying expense was incurred.
                          </div>
                        </div>
                      )}
                    </div>
                  </label>
                </div>
              ) : (
                <div style={{ marginTop: "8px", padding: "10px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "6px" }}>
                  The invoice was actually for <strong>£{preview.altAmount.toFixed(2)}</strong> - a difference of <strong>£{preview.difference.toFixed(2)}</strong>.{" "}
                  {preview.existingJobInfo ? (
                    <>This will be applied to the existing job{isAdmin ? <> on row <strong>{preview.existingJobInfo.confirmedRow}</strong></> : ""} ({preview.existingJobInfo.jobName}), which will be renamed to <strong>&quot;{preview.extraJobName}&quot;</strong> and its revenue set to {preview.difference >= 0 ? "" : "-"}£{Math.abs(preview.difference).toFixed(2)}.</>
                  ) : (
                    <>A new standalone job called <strong>&quot;{preview.extraJobName}&quot;</strong> will be created, with revenue {preview.difference >= 0 ? "" : "-"}£{Math.abs(preview.difference).toFixed(2)}.</>
                  )}
                </div>
              )}
            </div>

            {error && <div style={{ fontSize: "12px", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px", marginBottom: "12px" }}>{error}</div>}

            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={close}
                disabled={applying}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={applying}
                style={{ padding: "8px 22px", background: "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
              >
                {splitMode === "recharged_expense" && preview.difference > 0 ? "Confirm recharged expenses" : "Confirm split"}
              </button>
            </div>
          </>
        )}
        </div>
      </div>
      <style>{`
        @media (max-width: 768px) {
          .retainer-split-modal-card input:not([type="checkbox"]):not([type="radio"]),
          .retainer-split-modal-card select,
          .retainer-split-modal-card textarea {
            font-size: 16px !important;
          }
        }
      `}</style>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
