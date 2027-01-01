import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { formatMoney } from "../utils/formatMoney";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";

export default function RetainerSplitInvoiceModal({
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
  const [splitMode, setSplitMode] = useState("extra_revenue");
  const [costMonth, setCostMonth] = useState("");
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
          clientId: resolvedClientId,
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
          ...(alertMeta?.possibleMatchJobUuid ? { possibleMatchJobUuid: alertMeta.possibleMatchJobUuid } : {}),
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
      if (previewAbortRef.current !== controller) return;
      if (e.name === "AbortError") {
        setError("Working out the split timed out. Please try again.");
      } else {
        const rawErr = e.message || "Could not compute the split.";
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
    return () => previewAbortRef.current?.abort();
  }, [fetchPreview, retryKey]);

  const close = () => { if (!applying) onClose(); };

  useModalEscape(true, close, {
    isSaving: Boolean(applying),
    hasUnsavedChanges:
      splitMode !== "extra_revenue" ||
      costMonth !== (preview?.defaultCostMonth || ""),
  });

  const handleConfirm = async () => {
    if (!preview || isReadOnly) return;
    setApplying(true);
    setError("");
    const activeSplitMode = preview.difference > 0 ? splitMode : "extra_revenue";
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_retainer_split_invoice",
          clientId: resolvedClientId,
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
            resolution: activeSplitMode === "recharged_expense"
              ? "Invoice recorded with recharged expenses on retainer"
              : "Invoice split between retainer and extra revenue job",
          }),
        }).catch((resolveErr) => {
          console.error("Failed to mark alert resolved:", resolveErr);
        });
      }
      Promise.resolve(onResolved?.(alertKey, alertMeta?.rowIndex)).catch(() => {});
      onClose();
    } catch (e) {
      const rawErr = e.message || "Failed to apply the split.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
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
        zIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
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
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>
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
            <div style={{ fontSize: "var(--pma-text-md, 14px)", color: "#0e7490", fontWeight: "600" }}>
              {applying ? "Applying changes - this can take a little while..." : "Working out the split..."}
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
                style={{ padding: "8px 16px", background: "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
              >
                Try again
              </button>
            </div>
          </div>
        ) : preview && (
          <>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#333", marginBottom: "16px" }}>
              <div><strong>Job:</strong> {alertMeta?.jobName}</div>
              <div style={{ marginTop: "8px", padding: "10px", background: "#ecfeff", border: "1px solid #a5f3fc", borderRadius: "6px" }}>
                {preview.difference > 0 ? (
                  <>
                    Invoice #{preview.altInvoiceNo} (sent {preview.altSentDate}) is for <strong>{fmtAmt(preview.altAmount)}</strong> vs the standard monthly fee of <strong>{fmtAmt(preview.standardMonthlyAmount)}</strong> — an excess of <strong>+{fmtAmt(preview.difference)}</strong>.
                  </>
                ) : (
                  <>
                    The retainer&apos;s <strong>{preview.missingRowPeriodLabel}</strong> invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""} will be recorded at the standard <strong>{fmtAmt(preview.standardMonthlyAmount)}</strong>, using invoice #{preview.altInvoiceNo} sent {preview.altSentDate}.
                  </>
                )}
              </div>

              {preview.difference > 0 ? (
                <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569" }}>
                    Choose how to handle the +{fmtAmt(preview.difference)} difference:
                  </div>

                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "10px", borderRadius: "6px", border: `1px solid ${splitMode === "extra_revenue" ? "#0891b2" : "#e2e8f0"}`, background: splitMode === "extra_revenue" ? "#f0fdff" : "#fff", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="retainerSplitMode"
                      value="extra_revenue"
                      disabled={isReadOnly}
                      checked={splitMode === "extra_revenue"}
                      onChange={() => setSplitMode("extra_revenue")}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", lineHeight: "1.45" }}>
                      <div style={{ fontWeight: "600", color: "#0f172a" }}>Create extra revenue job</div>
                      <div style={{ color: "#475569", marginTop: "2px" }}>
                        Records <strong>{fmtAmt(preview.standardMonthlyAmount)}</strong> on the <strong>{preview.missingRowPeriodLabel}</strong> retainer invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""}.{" "}
                        {preview.existingJobInfo ? (
                          <>Applies +{fmtAmt(preview.difference)} to the existing job{isAdmin ? <> on row <strong>{preview.existingJobInfo.confirmedRow}</strong></> : ""} ({preview.existingJobInfo.jobName}), renamed to <strong>&quot;{preview.extraJobName}&quot;</strong>.</>
                        ) : (
                          <>Creates a standalone job called <strong>&quot;{preview.extraJobName}&quot;</strong> with revenue {fmtAmt(preview.difference)}.</>
                        )}
                      </div>
                    </div>
                  </label>

                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", padding: "10px", borderRadius: "6px", border: `1px solid ${splitMode === "recharged_expense" ? "#0891b2" : "#e2e8f0"}`, background: splitMode === "recharged_expense" ? "#f0fdff" : "#fff", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="retainerSplitMode"
                      value="recharged_expense"
                      disabled={isReadOnly}
                      checked={splitMode === "recharged_expense"}
                      onChange={() => setSplitMode("recharged_expense")}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", lineHeight: "1.45", flex: 1 }}>
                      <div style={{ fontWeight: "600", color: "#0f172a" }}>Record excess as recharged expenses on this invoice</div>
                      <div style={{ color: "#475569", marginTop: "2px" }}>
                        Records the full <strong>{fmtAmt(preview.altAmount)}</strong> on the <strong>{preview.missingRowPeriodLabel}</strong> retainer invoice{isAdmin ? ` (row ${preview.missingRowNum})` : ""}, marks <strong>{fmtAmt(preview.difference)}</strong> as recharged expenses, and adds {fmtAmt(preview.difference)} to the retainer&apos;s recharged expenses budget (fee revenue stays {fmtAmt(preview.standardMonthlyAmount)}/mo).
                      </div>
                      {splitMode === "recharged_expense" && (
                        <div style={{ marginTop: "8px" }} onClick={e => e.stopPropagation()}>
                          <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                            Cost month (optional, e.g. {preview.defaultCostMonth || "Oct-26"})
                          </label>
                          <input
                            type="text"
                            disabled={isReadOnly}
                            value={costMonth}
                            onChange={e => setCostMonth(e.target.value)}
                            placeholder={preview.defaultCostMonth || "e.g. Oct-26"}
                            style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", fontSize: "var(--pma-text-sm, 12px)", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", color: "#0f172a" }}
                          />
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                            Leave blank to align with the invoice date, or specify when the underlying expense was incurred.
                          </div>
                        </div>
                      )}
                    </div>
                  </label>
                </div>
              ) : (
                <div style={{ marginTop: "8px", padding: "10px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "6px" }}>
                  The invoice was actually for <strong>{fmtAmt(preview.altAmount)}</strong> - a difference of <strong>{fmtAmt(preview.difference)}</strong>.{" "}
                  {preview.existingJobInfo ? (
                    <>This will be applied to the existing job{isAdmin ? <> on row <strong>{preview.existingJobInfo.confirmedRow}</strong></> : ""} ({preview.existingJobInfo.jobName}), which will be renamed to <strong>&quot;{preview.extraJobName}&quot;</strong> and its revenue set to {fmtAmt(preview.difference)}.</>
                  ) : (
                    <>A new standalone job called <strong>&quot;{preview.extraJobName}&quot;</strong> will be created, with revenue {fmtAmt(preview.difference)}.</>
                  )}
                </div>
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
                style={{ padding: "8px 22px", background: isReadOnly ? "#94a3b8" : "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
              >
                {splitMode === "recharged_expense" && preview.difference > 0 ? "Confirm recharged expenses" : "Confirm split"}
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
