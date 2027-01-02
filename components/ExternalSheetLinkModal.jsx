import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useRef } from "react";
import { CrmSyncIcon } from "./CrmSyncBadge";
import { useModalEscape } from "../hooks/useModalEscape";

export function ExternalSheetSyncIcon({ size = 13, status = "unlinked", title = "" }) {
  let color = "#64748b";
  let bg = "#f1f5f9";
  let border = "#cbd5e1";
  if (status === "ok") {
    color = "#0369a1";
    bg = "#e0f2fe";
    border = "#7dd3fc";
  } else if (status === "error") {
    color = "#dc2626";
    bg = "#fef2f2";
    border = "#fca5a5";
  }
  return (
    <span
      title={title}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: `${size + 9}px`,
        height: `${size + 9}px`,
        borderRadius: "5px",
        background: bg,
        border: `1px solid ${border}`,
        color,
        flexShrink: 0,
      }}
    >
      <CrmSyncIcon size={size} color="currentColor" strokeWidth={2.2} />
    </span>
  );
}

export default function ExternalSheetLinkModal({
  isOpen,
  onClose,
  clientId = "",
  clientName,
  jobUuid,
  retainerPeriodId = null,
  periodYm = "",
  tabName = "Confirmed",
  rowNum,
  jobLabel = "",
  fieldType = "revenue",
  currentLink = null,
  currencySymbol = "£",
  isAdmin = false,
  zIndex = 10050,
  onSaved,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const [spreadsheetUrl, setSpreadsheetUrl] = useState("");
  const [sheetName, setSheetName] = useState("");
  const [cellRef, setCellRef] = useState("");
  const [availableTabs, setAvailableTabs] = useState([]);
  const [sheetTitle, setSheetTitle] = useState("");
  const [manualTabEntry, setManualTabEntry] = useState(false);

  const [inspecting, setInspecting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [copiedEmail, setCopiedEmail] = useState(false);

  const [previewResult, setPreviewResult] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [serviceAccountEmail, setServiceAccountEmail] = useState("");
  const baselineRef = useRef({ spreadsheetUrl: "", sheetName: "", cellRef: "", autoInspected: false });

  useEffect(() => {
    if (!isOpen) return;
    const initUrl = currentLink?.spreadsheetUrl || "";
    const initSheet = currentLink?.sheetName || "";
    const initCell = currentLink?.cellRef || "";
    baselineRef.current = {
      spreadsheetUrl: initUrl,
      sheetName: initSheet,
      cellRef: initCell,
      autoInspected: !initUrl,
    };
    setSpreadsheetUrl(initUrl);
    setSheetName(initSheet);
    setCellRef(initCell);
    setAvailableTabs([]);
    setSheetTitle("");
    setManualTabEntry(false);
    setPreviewResult(null);
    setErrorMsg("");
    setCopiedEmail(false);
    if (!isAdmin) {
      setServiceAccountEmail("");
    } else if (clientId || clientName) {
      fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "config",
          ...(clientId ? { clientId } : {}),
          clientName,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          if (d?.success && d.serviceAccountEmail) {
            setServiceAccountEmail(String(d.serviceAccountEmail));
          }
        })
        .catch(() => { });
    }
    if (currentLink?.spreadsheetUrl) {
      handleInspectUrl(currentLink.spreadsheetUrl, { preserveSheetName: currentLink.sheetName });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, fieldType, rowNum, jobUuid, retainerPeriodId, periodYm]);

  const busy = inspecting || previewing || submitting || syncingNow || unlinking;
  const hasUnsavedChanges = Boolean(
    isOpen &&
      (spreadsheetUrl !== baselineRef.current.spreadsheetUrl ||
        sheetName !== baselineRef.current.sheetName ||
        cellRef !== baselineRef.current.cellRef)
  );

  useModalEscape(Boolean(isOpen), onClose, {
    isSaving: Boolean(busy),
    hasUnsavedChanges,
  });

  if (!isOpen) return null;

  const isLinked = Boolean(currentLink?.spreadsheetId);
  const fieldLabel =
    fieldType === "directContractorCosts"
      ? "contractor costs"
      : fieldType === "directPassthroughCosts"
        ? "pass-through costs"
        : fieldType === "directCosts"
          ? "direct costs"
          : "revenue";

  const formatAmt = (val) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return "";
    const absFmt = Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `-${currencySymbol}${absFmt}` : `${currencySymbol}${absFmt}`;
  };

  async function handleInspectUrl(urlOverride = null, { preserveSheetName = "" } = {}) {
    const urlToUse = String(urlOverride ?? spreadsheetUrl).trim();
    if (!urlToUse) {
      setErrorMsg("Please enter a Google Sheet URL first.");
      return;
    }
    setInspecting(true);
    setErrorMsg("");
    try {
      const resp = await fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "inspect",
          ...(clientId ? { clientId } : {}),
          clientName,
          spreadsheetUrl: urlToUse,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        setErrorMsg(data?.error || "Failed to load tabs from that Google Sheet.");
        setAvailableTabs([]);
        return;
      }
      const tabs = Array.isArray(data.tabs) ? data.tabs : [];
      setAvailableTabs(tabs);
      setSheetTitle(data.title || "");
      if (data.spreadsheetUrl) setSpreadsheetUrl(data.spreadsheetUrl);

      const keepName = preserveSheetName || sheetName;
      let resolvedSheetName = sheetName;
      if (keepName && tabs.some((t) => t.title === keepName)) {
        resolvedSheetName = keepName;
        setSheetName(keepName);
      } else if (data.defaultTabName) {
        resolvedSheetName = data.defaultTabName;
        setSheetName(data.defaultTabName);
      }
      if (!baselineRef.current.autoInspected) {
        baselineRef.current = {
          spreadsheetUrl: data.spreadsheetUrl || spreadsheetUrl,
          sheetName: resolvedSheetName,
          cellRef,
          autoInspected: true,
        };
      }
      setManualTabEntry(tabs.length === 0);
    } catch (e) {
      setErrorMsg(e?.message || "Network error while inspecting spreadsheet.");
    } finally {
      setInspecting(false);
    }
  }

  async function handlePreview() {
    setPreviewing(true);
    setErrorMsg("");
    setPreviewResult(null);
    try {
      const resp = await fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview",
          ...(clientId ? { clientId } : {}),
          clientName,
          spreadsheetUrl,
          sheetName,
          cellRef,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        setErrorMsg(data?.error || "Could not preview that cell.");
        return;
      }
      setPreviewResult(data);
    } catch (e) {
      setErrorMsg(e?.message || "Network error while previewing cell.");
    } finally {
      setPreviewing(false);
    }
  }

  async function handleConfirm() {
    setSubmitting(true);
    setErrorMsg("");
    try {
      const resp = await fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "link",
          ...(clientId ? { clientId } : {}),
          clientName,
          jobUuid,
          ...(retainerPeriodId ? { retainerPeriodId } : {}),
          ...(periodYm ? { periodYm } : {}),
          tabName,
          rowNum,
          jobLabel,
          fieldType,
          spreadsheetUrl,
          sheetName,
          cellRef,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        setErrorMsg(data?.error || "Failed to save external sheet link.");
        return;
      }
      if (onSaved) onSaved(data);
      onClose();
    } catch (e) {
      setErrorMsg(e?.message || "Network error while saving external sheet link.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSyncNow() {
    setSyncingNow(true);
    setErrorMsg("");
    try {
      const resp = await fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_now",
          ...(clientId ? { clientId } : {}),
          clientName,
          jobUuid,
          ...(retainerPeriodId ? { retainerPeriodId } : {}),
          ...(periodYm ? { periodYm } : {}),
          tabName,
          rowNum,
          fieldType,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        setErrorMsg(data?.error || "Failed to sync external sheet.");
        return;
      }
      const updatedFieldLink = data?.externalSheetLinks?.[fieldType] || null;
      const syncedVal =
        fieldType === "directContractorCosts"
          ? (data.directContractorCosts ?? data.jc_contractor_costs ?? data.directCosts)
          : fieldType === "directPassthroughCosts"
            ? (data.directPassthroughCosts ?? data.jc_external_costs ?? data.directCosts)
            : fieldType === "directCosts"
              ? data.directCosts
              : data.revenue;
      if (updatedFieldLink?.lastStatus === "error" && updatedFieldLink?.lastError) {
        setErrorMsg(updatedFieldLink.lastError);
      } else {
        setPreviewResult({
          numericValue: syncedVal,
          sheetName,
          cellRef,
        });
      }
      if (onSaved) {
        onSaved({
          ...data,
          fieldType,
          value: syncedVal,
        });
      }
    } catch (e) {
      setErrorMsg(e?.message || "Network error while syncing.");
    } finally {
      setSyncingNow(false);
    }
  }

  async function handleRemoveLink() {
    setUnlinking(true);
    setErrorMsg("");
    try {
      const resp = await fetch("/api/pma/external-sheet-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unlink",
          ...(clientId ? { clientId } : {}),
          clientName,
          jobUuid,
          ...(retainerPeriodId ? { retainerPeriodId } : {}),
          ...(periodYm ? { periodYm } : {}),
          tabName,
          rowNum,
          jobLabel,
          fieldType,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.success) {
        setErrorMsg(data?.error || "Failed to remove external sheet link.");
        return;
      }
      if (onSaved) onSaved({ ...data, unlinked: true, fieldType });
      onClose();
    } catch (e) {
      setErrorMsg(e?.message || "Network error while removing link.");
    } finally {
      setUnlinking(false);
    }
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        overscrollBehavior: "contain",
        zIndex: overlayZIndex,
        backgroundColor: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: "520px",
          maxHeight: "100%",
          overflowX: "hidden",
          overflowY: "auto",
          WebkitOverflowScrolling: "touch",
          boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
              Link {fieldLabel} to external Google Sheet
            </h3>
            {jobLabel && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
                {jobLabel}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close"
            style={{
              background: "transparent",
              border: "none",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#64748b",
              cursor: busy ? "default" : "pointer",
              padding: "4px",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "12px" }}>
          <div
            style={{
              padding: "9px 11px",
              borderRadius: "8px",
              background: "#f0f9ff",
              border: "1px solid #bae6fd",
              fontSize: "var(--pma-text-xs, 11.5px)",
              color: "#0369a1",
              lineHeight: 1.4,
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            {isAdmin && serviceAccountEmail ? (
              <>
                <div>
                  Ensure the external Google Sheet grants at least <strong>Viewer</strong> access to the Pulse service account:
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <code
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      background: "#ffffff",
                      padding: "2px 6px",
                      borderRadius: "4px",
                      border: "1px solid #bae6fd",
                      color: "#0c4a6e",
                      wordBreak: "break-all",
                    }}
                  >
                    {serviceAccountEmail}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(serviceAccountEmail);
                      setCopiedEmail(true);
                      setTimeout(() => setCopiedEmail(false), 2000);
                    }}
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      padding: "2px 8px",
                      borderRadius: "4px",
                      border: "1px solid #7dd3fc",
                      background: "#ffffff",
                      color: "#0369a1",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    {copiedEmail ? "Copied" : "Copy"}
                  </button>
                </div>
              </>
            ) : (
              <div>
                Ensure the external source has already been authorised for read access. Contact an administrator if a new external source needs access configured.
              </div>
            )}
          </div>

          {isLinked && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: currentLink.lastStatus === "error" ? "#fef2f2" : "#f8fafc",
                border: `1px solid ${currentLink.lastStatus === "error" ? "#fecaca" : "#e2e8f0"}`,
                fontSize: "var(--pma-text-xs, 11.5px)",
                color: currentLink.lastStatus === "error" ? "#991b1b" : "#475569",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span>
                  Current value: <strong>{formatAmt(currentLink.lastValue)}</strong>
                  {currentLink.lastSyncedAt && (
                    <> · Last synced {new Date(currentLink.lastSyncedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</>
                  )}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSyncNow}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "600",
                    padding: "3px 9px",
                    borderRadius: "5px",
                    border: "1px solid #0284c7",
                    background: "#ffffff",
                    color: "#0284c7",
                    cursor: busy ? "default" : "pointer",
                  }}
                >
                  {syncingNow ? "Syncing..." : "Sync now"}
                </button>
              </div>
              {currentLink.lastStatus === "error" && currentLink.lastError && (
                <div style={{ marginTop: "4px", fontWeight: "600" }}>
                  Last sync error: {currentLink.lastError}
                </div>
              )}
            </div>
          )}

          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
              Google Sheet URL
            </label>
            <div style={{ display: "flex", gap: "6px" }}>
              <input
                type="url"
                value={spreadsheetUrl}
                onChange={(e) => {
                  setSpreadsheetUrl(e.target.value);
                  setPreviewResult(null);
                }}
                onBlur={() => {
                  if (spreadsheetUrl.includes("docs.google.com/spreadsheets/d/") && availableTabs.length === 0) {
                    handleInspectUrl();
                  }
                }}
                placeholder="https://docs.google.com/spreadsheets/d/..."
                style={{
                  flex: 1,
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  boxSizing: "border-box",
                }}
              />
              <button
                type="button"
                disabled={busy || !spreadsheetUrl.trim()}
                onClick={() => handleInspectUrl()}
                style={{
                  padding: "7px 11px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: busy || !spreadsheetUrl.trim() ? "default" : "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {inspecting ? "Loading..." : "Load tabs"}
              </button>
            </div>
            {sheetTitle && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                Spreadsheet: <strong>{sheetTitle}</strong>
              </div>
            )}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: "10px" }}>
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", margin: 0 }}>
                  Tab name
                </label>
                {availableTabs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setManualTabEntry((v) => !v)}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: "#0284c7",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: "600",
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    {manualTabEntry ? "Choose from list" : "Enter manually"}
                  </button>
                )}
              </div>
              {availableTabs.length > 0 && !manualTabEntry ? (
                <select
                  value={sheetName}
                  onChange={(e) => {
                    setSheetName(e.target.value);
                    setPreviewResult(null);
                  }}
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    background: "#ffffff",
                    boxSizing: "border-box",
                  }}
                >
                  <option value="">Select tab...</option>
                  {availableTabs.map((t) => (
                    <option key={t.sheetId || t.title} value={t.title}>
                      {t.title}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={sheetName}
                  onChange={(e) => {
                    setSheetName(e.target.value);
                    setPreviewResult(null);
                  }}
                  placeholder="e.g. Yondr"
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    boxSizing: "border-box",
                  }}
                />
              )}
            </div>

            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                Cell coordinates
              </label>
              <input
                type="text"
                value={cellRef}
                onChange={(e) => {
                  setCellRef(e.target.value.toUpperCase());
                  setPreviewResult(null);
                }}
                placeholder="e.g. H14"
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  boxSizing: "border-box",
                  textTransform: "uppercase",
                }}
              />
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={busy || !spreadsheetUrl.trim() || !sheetName.trim() || !cellRef.trim()}
              onClick={handlePreview}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#0f172a",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: busy || !spreadsheetUrl.trim() || !sheetName.trim() || !cellRef.trim() ? "default" : "pointer",
              }}
            >
              {previewing ? "Previewing..." : "Preview value"}
            </button>

            {previewResult && (
              <div
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  background: "#dcfce7",
                  border: "1px solid #bbf7d0",
                  color: "#166534",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                }}
              >
                Preview: {formatAmt(previewResult.numericValue)}
                {previewResult.formattedValue && ` (${previewResult.formattedValue})`}
              </div>
            )}
          </div>

          {errorMsg && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontSize: "var(--pma-text-sm, 12px)",
                lineHeight: 1.4,
              }}
            >
              {errorMsg}
            </div>
          )}
        </div>

        <div
          style={{
            padding: "12px 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <div>
            {isLinked && (
              <button
                type="button"
                disabled={busy}
                onClick={handleRemoveLink}
                style={{
                  padding: "7px 12px",
                  borderRadius: "6px",
                  border: "1px solid #fecaca",
                  background: "#ffffff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: busy ? "default" : "pointer",
                }}
              >
                {unlinking ? "Removing..." : "Remove link"}
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "600",
                cursor: busy ? "default" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !spreadsheetUrl.trim() || !sheetName.trim() || !cellRef.trim()}
              onClick={handleConfirm}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background: "#0284c7",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "600",
                cursor: busy || !spreadsheetUrl.trim() || !sheetName.trim() || !cellRef.trim() ? "not-allowed" : "pointer",
                opacity: busy || !spreadsheetUrl.trim() || !sheetName.trim() || !cellRef.trim() ? 0.6 : 1,
              }}
            >
              {submitting ? "Saving..." : "Confirm"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
