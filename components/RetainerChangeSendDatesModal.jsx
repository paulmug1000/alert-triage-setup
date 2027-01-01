import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";

export default function RetainerChangeSendDatesModal({
  isOpen,
  target,
  clientId = "",
  user: userProp = null,
  usePortalApi = false,
  zIndex = 10050,
  onClose,
  onUpdated
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  const globals = useOptionalAppGlobals() || {};
  const allClientsMap = globals.allClientsMap || {};
  const user = userProp || globals.user || null;
  const isReadOnly = Boolean(user?.isReadOnly);
  const isAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));

  const [sendDay, setSendDay] = useState("28");
  const [customDay, setCustomDay] = useState("");
  const [applyTo, setApplyTo] = useState("placeholders");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && target));
  const bodyRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    setSendDay("28");
    setCustomDay("");
    setApplyTo("placeholders");
    setSaving(false);
    setError("");
  }, [isOpen, target]);

  useModalEscape(Boolean(isOpen && target), onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges:
      sendDay !== "28" || customDay !== "" || applyTo !== "placeholders",
  });

  if (!isOpen || !target) return null;

  const effectiveClientName = target.clientName || target.alert?.clientName || "";
  const resolvedClientId = clientId
    || target.clientId
    || target.pulseClientId
    || target.client?.clientId
    || target.alert?.pulseClientId
    || (effectiveClientName && allClientsMap?.[effectiveClientName]?.clientId)
    || (effectiveClientName && Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === effectiveClientName.toLowerCase())?.clientId);

  const jobName = target.jobName || target.alert?.jobName || target.alert?.metadata?.jobName || "";
  const endClientName = target.endClientName || target.client || target.alert?.endClientName || target.alert?.metadata?.endClientName || "";
  const parentRowNum = target.confirmedRow || target.rowNumber || target.rowNum || target.alert?.confirmedRow || target.alert?.metadata?.confirmedRow;
  const expectedByDate = target.alertMeta?.expectedByDate || target.alert?.expectedByDate || target.alert?.metadata?.expectedByDate || "";

  const handlePresetChange = (preset) => {
    setSendDay(preset);
    if (preset !== "custom") setCustomDay("");
  };

  const handleSave = async () => {
    if (isReadOnly) return;
    if (!resolvedClientId) {
      setError("Could not find client configuration in Pulse.");
      return;
    }
    const finalDay = sendDay === "custom" ? parseInt(customDay, 10) : (sendDay === "end" ? "end" : parseInt(sendDay, 10));
    if (finalDay !== "end" && (isNaN(finalDay) || finalDay < 1 || finalDay > 31)) {
      setError("Please choose a valid day of the month between 1 and 31.");
      return;
    }

    setSaving(true);
    setError("");

    try {
      const endpoint = usePortalApi ? "/api/portal/save-job" : "/api/triage";
      const payload = usePortalApi
        ? {
          action: "change_retainer_send_dates",
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: endClientName,
          jobName,
          rowNumber: parentRowNum,
          ...(target.jobUuid ? { jobUuid: target.jobUuid } : {}),
          ...(target.retainerSeriesId ? { retainerSeriesId: target.retainerSeriesId } : {}),
          ...(target.retainerPeriodId ? { retainerPeriodId: target.retainerPeriodId } : {}),
          newSendDay: finalDay,
          applyTo,
          expectedByDate
        }
        : {
          action: "change_retainer_send_dates",
          clientId: resolvedClientId,
          clientName: effectiveClientName,
          client: endClientName,
          jobName,
          parentRowNum,
          ...(target.jobUuid ? { jobUuid: target.jobUuid } : {}),
          ...(target.retainerSeriesId ? { retainerSeriesId: target.retainerSeriesId } : {}),
          ...(target.retainerPeriodId ? { retainerPeriodId: target.retainerPeriodId } : {}),
          newSendDay: finalDay,
          applyTo,
          expectedByDate
        };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update retainer send dates.");
      }

      if (typeof onUpdated === "function") {
        await onUpdated(data);
      }
      onClose();
    } catch (err) {
      const rawErr = err.message || "Failed to update retainer send dates.";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Change expected send dates"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: overlayZIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}
    >
      <div
        className="retainer-send-dates-modal-card"
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 460px)",
          maxWidth: mobileViewport ? "100%" : "460px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)"
        }}
      >
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0
        }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#1e293b" }}>
            Change expected send dates
          </h3>
          {!saving && (
            <button
              onClick={onClose}
              style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#94a3b8" }}
            >
              ×
            </button>
          )}
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            overscrollBehavior: "contain"
          }}
        >

        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px", marginBottom: "18px" }}>
          <div><strong>Client:</strong> {endClientName || effectiveClientName}</div>
          <div><strong>Job:</strong> {jobName}</div>
        </div>

        {error && (
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", padding: "10px", marginBottom: "16px" }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
              Expected invoice send day each month
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", marginBottom: "8px" }}>
              {[
                { label: "1st", val: "1" },
                { label: "15th", val: "15" },
                { label: "25th", val: "25" },
                { label: "28th", val: "28" },
                { label: "Last day", val: "end" },
                { label: "Custom", val: "custom" },
              ].map(preset => (
                <button
                  key={preset.val}
                  type="button"
                  onClick={() => handlePresetChange(preset.val)}
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: sendDay === preset.val ? "600" : "500",
                    border: sendDay === preset.val ? "2px solid #0284c7" : "1px solid #cbd5e1",
                    background: sendDay === preset.val ? "#f0f9ff" : "#ffffff",
                    color: sendDay === preset.val ? "#0369a1" : "#475569",
                    cursor: "pointer"
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {sendDay === "custom" && (
              <div style={{ marginTop: "6px" }}>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginBottom: "3px" }}>
                  Day of month (1 - 31)
                </label>
                <input
                  type="number"
                  min="1"
                  max="31"
                  value={customDay}
                  onChange={e => setCustomDay(e.target.value)}
                  placeholder="e.g. 5 or 20"
                  style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                  autoFocus
                />
              </div>
            )}
          </div>

          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
              Apply to
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                <input
                  type="radio"
                  name="applyTo"
                  value="placeholders"
                  checked={applyTo === "placeholders"}
                  onChange={() => setApplyTo("placeholders")}
                  style={{ marginTop: "2px" }}
                />
                <div>
                  <div style={{ fontWeight: "600" }}>Unsent placeholder invoices only (recommended)</div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Preserves actual send dates for invoices already sent or paid.</div>
                </div>
              </label>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                <input
                  type="radio"
                  name="applyTo"
                  value="all"
                  checked={applyTo === "all"}
                  onChange={() => setApplyTo("all")}
                  style={{ marginTop: "2px" }}
                />
                <div>
                  <div style={{ fontWeight: "600" }}>All recurring invoices on this job</div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Updates every invoice slot on this retainer to the chosen day.</div>
                </div>
              </label>
            </div>
          </div>
        </div>

        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", padding: mobileViewport ? "12px 16px" : "14px 24px 20px", borderTop: "1px solid #e2e8f0", background: "#fff", flexShrink: 0 }}>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              cursor: saving ? "not-allowed" : "pointer"
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: "#0284c7",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              cursor: saving ? "not-allowed" : "pointer",
              display: "flex",
              alignItems: "center",
              gap: "6px"
            }}
          >
            {saving ? <><Spinner size={13} color="#ffffff" /> Saving...</> : "Save send dates"}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}

