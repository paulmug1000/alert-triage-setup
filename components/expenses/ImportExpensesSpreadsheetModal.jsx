import React, { useEffect, useMemo, useRef, useState } from "react";
import Spinner from "../Spinner";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import {
  buildExpensesImportTemplateBlob,
  parseExpensesWorkbookBuffer,
} from "../../utils/expensesSpreadsheetImport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export default function ImportExpensesSpreadsheetModal({
  isOpen,
  onClose,
  selectedClient,
  clientId = "",
  selectedFyIdx,
  activeFyLabel,
  fyMonthCols = [],
  existingExpenses = [],
  formatMoney,
  isSysAdmin = false,
  hasPairedGoogleSheet = true,
  onImported,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const fileInputRef = useRef(null);
  const [fileName, setFileName] = useState("");
  const [fileBuffer, setFileBuffer] = useState(null);
  const [sheetNames, setSheetNames] = useState([]);
  const [selectedSheet, setSelectedSheet] = useState("");
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState([]);
  const [matchedMonths, setMatchedMonths] = useState([]);
  const [items, setItems] = useState([]);
  const [importMode, setImportMode] = useState("overwrite"); // "overwrite" | "fill_zeros_only"
  const [clearUnlisted, setClearUnlisted] = useState(true);
  const [syncMetadata, setSyncMetadata] = useState(false);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  useEffect(() => {
    if (!isOpen) {
      setFileName("");
      setFileBuffer(null);
      setSheetNames([]);
      setSelectedSheet("");
      setParsing(false);
      setImporting(false);
      setError("");
      setWarnings([]);
      setMatchedMonths([]);
      setItems([]);
      setImportMode("overwrite");
      setClearUnlisted(true);
      setSyncMetadata(false);
      setFormulaOverridePrompt(null);
    }
  }, [isOpen]);

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(importing || parsing),
    hasUnsavedChanges: Boolean(fileBuffer || items.length > 0),
  });

  const fyMonthLabels = useMemo(
    () => (fyMonthCols || []).map((m, idx) => String(m?.label || `Month ${idx + 1}`)),
    [fyMonthCols]
  );

  const displayMonthCols = useMemo(() => {
    const count = fyMonthCols?.length > 0 ? Math.min(12, fyMonthCols.length) : 12;
    return Array.from({ length: count }, (_, idx) => {
      const mc = fyMonthCols?.[idx];
      return {
        fySlotIdx: idx,
        label: String(mc?.label || `M${idx + 1}`),
        isReconciled: Boolean(mc?.isReconciled),
      };
    });
  }, [fyMonthCols]);

  const matchedMonthBySlot = useMemo(() => {
    const map = new Map();
    for (const m of matchedMonths || []) {
      if (Number.isInteger(m?.fySlotIdx) && m.fySlotIdx >= 0 && m.fySlotIdx < 12) {
        map.set(m.fySlotIdx, m);
      }
    }
    return map;
  }, [matchedMonths]);

  const fmtAmount = (val) => {
    const num = Number(val) || 0;
    return formatMoney ? formatMoney(num) : num.toLocaleString("en-GB");
  };

  const parseOptions = useMemo(
    () => ({
      fyMonthLabels,
      fyMonthCols,
      existingExpenses,
    }),
    [fyMonthLabels, fyMonthCols, existingExpenses]
  );

  const runParseBuffer = async (buf, sheetNameOverride = null) => {
    setParsing(true);
    setError("");
    try {
      const res = await parseExpensesWorkbookBuffer(buf, {
        ...parseOptions,
        sheetName: sheetNameOverride,
      });
      setSheetNames(res.sheetNames || []);
      setSelectedSheet(res.selectedSheet || "");
      const parsed = /** @type {any} */ (res.parsed || {});
      const parsedItems = Array.isArray(parsed.items) ? parsed.items : [];
      setMatchedMonths(parsed.matchedMonths || []);
      setWarnings(parsed.warnings || []);
      setItems(parsedItems);
      setSyncMetadata(Boolean(parsed.hasVatColumn || parsed.hasDeliveryPctColumn));
      if (parsedItems.length === 0 && (!parsed.warnings || parsed.warnings.length === 0)) {
        setError("No importable expense rows were detected in this file.");
      }
    } catch (err) {
      console.error("Expenses spreadsheet parse error:", err);
      const msg = err?.message || "Failed to read file";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      setItems([]);
      setMatchedMonths([]);
    } finally {
      setParsing(false);
    }
  };

  const handleFileSelected = async (e) => {
    const file = e.target.files?.[0];
    if (e.target) e.target.value = "";
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setError("File exceeds the 15 MB upload limit.");
      return;
    }
    setFileName(file.name);
    const buf = await file.arrayBuffer();
    setFileBuffer(buf);
    await runParseBuffer(buf, null);
  };

  const handleSheetChange = async (nextSheet) => {
    setSelectedSheet(nextSheet);
    if (fileBuffer) {
      await runParseBuffer(fileBuffer, nextSheet);
    }
  };

  const handleDownloadTemplate = async () => {
    try {
      const blob = await buildExpensesImportTemplateBlob({
        fyLabel: activeFyLabel,
        monthLabels: fyMonthLabels,
        existingExpenses,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const safeFy = String(activeFyLabel || "FY").replace(/[^a-zA-Z0-9_-]+/g, "_");
      a.download = `Pulse_Expenses_Template_${safeFy}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      const msg = err?.message || "Could not generate template file.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    }
  };

  const unlockedMatchedMonthIndices = useMemo(
    () => matchedMonths.filter((m) => !m.isReconciled).map((m) => m.fySlotIdx),
    [matchedMonths]
  );

  const lockedMatchedCount = useMemo(
    () => matchedMonths.filter((m) => m.isReconciled).length,
    [matchedMonths]
  );

  const activeItems = useMemo(() => items.filter((it) => it.included), [items]);

  const summaryCounts = useMemo(() => {
    let matchedCount = 0;
    let newCount = 0;
    let totalUnlockedAmount = 0;
    let totalLockedAmount = 0;
    const monthlyTotals = new Array(12).fill(0);
    for (const it of activeItems) {
      if (it.matchedExisting) matchedCount += 1;
      else newCount += 1;
      totalUnlockedAmount += Number(it.unlockedTotal) || 0;
      totalLockedAmount += Number(it.lockedTotal) || 0;
      for (let m = 0; m < 12; m++) {
        monthlyTotals[m] += Number(it.months?.[m]) || 0;
      }
    }
    return {
      matchedCount,
      newCount,
      total: activeItems.length,
      totalUnlockedAmount: Math.round(totalUnlockedAmount * 100) / 100,
      totalLockedAmount: Math.round(totalLockedAmount * 100) / 100,
      monthlyTotals: monthlyTotals.map((v) => Math.round(v * 100) / 100),
    };
  }, [activeItems]);

  const handleVatChange = (itemId, nextVat) => {
    const cleanVat = nextVat === "Yes" ? "Yes" : "No";
    let touchedMatched = false;
    setItems((prev) =>
      prev.map((x) => {
        if (x.id !== itemId) return x;
        if (x.matchedExisting) touchedMatched = true;
        return { ...x, vat: cleanVat, hasVatValue: true, metadataEdited: true };
      })
    );
    if (touchedMatched) setSyncMetadata(true);
  };

  const handleDelPctChange = (itemId, rawVal) => {
    const cleaned = String(rawVal ?? "").replace(/[^0-9.]/g, "");
    const num = cleaned === "" ? 0 : Math.max(0, Math.min(100, Math.round(parseFloat(cleaned) * 100) / 100));
    const safePct = Number.isFinite(num) ? num : 0;
    let touchedMatched = false;
    setItems((prev) =>
      prev.map((x) => {
        if (x.id !== itemId) return x;
        if (x.matchedExisting) touchedMatched = true;
        return { ...x, deliveryPct: safePct, hasDeliveryPctValue: true, metadataEdited: true };
      })
    );
    if (touchedMatched) setSyncMetadata(true);
  };

  const handleApplyImport = async (confirmFormulaOverride = false) => {
    if (!selectedClient || activeItems.length === 0 || unlockedMatchedMonthIndices.length === 0 || importing) {
      return;
    }
    setImporting(true);
    setError("");
    try {
      const payloadItems = (hasPairedGoogleSheet ? activeItems.slice(0, 99) : activeItems.slice(0, 500)).map((it) => ({
        name: it.name,
        vat: it.vat === "Yes" ? "Yes" : "No",
        deliveryPct: Number.isFinite(Number(it.deliveryPct)) ? Number(it.deliveryPct) : 0,
        ...(it.metadataEdited ? { forceSyncMetadata: true } : {}),
        months: Array.isArray(it.months) ? it.months.slice(0, 12) : [],
      }));

      const resolvedCid = clientId || String(selectedClient.clientId || "").trim();
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "import_expenses_spreadsheet",
          clientName: selectedClient.clientName,
          clientId: resolvedCid,
          fyIdx: selectedFyIdx,
          mode: importMode,
          clearUnlisted: importMode === "overwrite" && clearUnlisted,
          syncMetadata,
          matchedMonthIndices: unlockedMatchedMonthIndices,
          items: payloadItems,
          confirmFormulaOverride: Boolean(confirmFormulaOverride),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to import expenses");
      }
      onImported?.(data);
      onClose?.();
    } catch (err) {
      console.error("Expenses spreadsheet import failed:", err);
      const msg = err?.message || "Failed to import expenses";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setImporting(false);
    }
  };

  if (!isOpen) return null;

  const canImport = !importing && activeItems.length > 0 && unlockedMatchedMonthIndices.length > 0;

  return (
    <>
      <div
        onClick={() => !importing && onClose?.()}
        style={{
          position: "fixed",
          inset: 0,
          ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
          background: "rgba(15, 23, 42, 0.55)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
          boxSizing: "border-box",
          overscrollBehavior: "contain",
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{
            background: "#ffffff",
            borderRadius: "10px",
            boxShadow: "0 20px 40px rgba(0, 0, 0, 0.22)",
            width: items.length > 0 ? "96vw" : "100%",
            maxWidth: items.length > 0 ? "1480px" : "900px",
            maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            border: "1px solid #cbd5e1",
          }}
        >
          {/* Header */}
          <div
            style={{
              padding: "16px 20px",
              background: "#0047AB",
              color: "#ffffff",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
                Import expenses from file ({activeFyLabel})
              </h3>
              <p style={{ margin: "3px 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#dbeafe" }}>
                Upload an Excel or CSV file (.xlsx, .xls, .csv) to update unlocked months in {activeFyLabel}. Reconciled months are skipped automatically.
              </p>
            </div>
            <button
              type="button"
              disabled={importing}
              onClick={() => onClose?.()}
              aria-label="Close modal"
              style={{
                background: "none",
                border: "none",
                color: "#ffffff",
                fontSize: "var(--pma-text-xl, 18px)",
                cursor: importing ? "not-allowed" : "pointer",
                padding: "4px 6px",
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>

          {/* Body */}
          <div style={{ padding: "18px 20px", overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "14px" }}>
            {/* File selection + Template download */}
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                padding: "12px 14px",
                background: "#f8fafc",
                borderRadius: "8px",
                border: "1px dashed #cbd5e1",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={handleFileSelected}
                  style={{ display: "none" }}
                />
                <button
                  type="button"
                  disabled={parsing || importing}
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "1px solid #0047AB",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: parsing || importing ? "wait" : "pointer",
                  }}
                >
                  {parsing ? "Reading file..." : fileName ? "Choose a different file" : "Choose file"}
                </button>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: fileName ? "#0f172a" : "#64748b", fontWeight: fileName ? 600 : 400 }}>
                  {fileName || "No file chosen (up to 15 MB)"}
                </span>
              </div>

              <button
                type="button"
                onClick={handleDownloadTemplate}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Download template (.xlsx)
              </button>
            </div>

            {/* Options bar */}
            {items.length > 0 && (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "14px",
                  padding: "10px 14px",
                  background: "#f1f5f9",
                  borderRadius: "8px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                }}
              >
                {sheetNames.length > 1 && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "#334155" }}>
                    <span>{isSysAdmin ? "Worksheet:" : "File section:"}</span>
                    <select
                      value={selectedSheet}
                      onChange={(e) => handleSheetChange(e.target.value)}
                      disabled={parsing || importing}
                      style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#fff" }}
                    >
                      {sheetNames.map((sn) => (
                        <option key={sn} value={sn}>
                          {sn}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "#334155" }}>
                  <span>Import mode:</span>
                  <select
                    value={importMode}
                    onChange={(e) => setImportMode(e.target.value)}
                    disabled={importing}
                    style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#fff" }}
                  >
                    <option value="overwrite">Overwrite existing unlocked values</option>
                    <option value="fill_zeros_only">Only fill empty or zero values</option>
                  </select>
                </label>

                <label
                  title="When checked, matched existing categories update their VAT and delivery % to match the preview values below. When unchecked, existing categories keep their current VAT and delivery % unless you edit them directly in the table. New categories always save the VAT and delivery % shown below."
                  style={{ display: "inline-flex", alignItems: "center", gap: "6px", color: "#334155", cursor: "pointer" }}
                >
                  <input
                    type="checkbox"
                    checked={syncMetadata}
                    onChange={(e) => setSyncMetadata(e.target.checked)}
                    disabled={importing}
                  />
                  <span>Update VAT &amp; delivery % for matched categories</span>
                  <span
                    aria-hidden="true"
                    title="When checked, matched existing categories update their VAT and delivery % to match the preview values below. When unchecked, existing categories keep their current VAT and delivery % unless you edit them directly in the table. New categories always save the VAT and delivery % shown below."
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      width: "15px",
                      height: "15px",
                      borderRadius: "999px",
                      border: "1px solid #94a3b8",
                      color: "#475569",
                      fontSize: "var(--pma-text-2xs, 10px)",
                      fontWeight: 700,
                      lineHeight: 1,
                      cursor: "help",
                    }}
                  >
                    ?
                  </span>
                </label>

                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    color: importMode === "fill_zeros_only" ? "#94a3b8" : "#334155",
                    cursor: importMode === "fill_zeros_only" ? "not-allowed" : "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={importMode === "overwrite" && clearUnlisted}
                    onChange={(e) => setClearUnlisted(e.target.checked)}
                    disabled={importing || importMode === "fill_zeros_only"}
                  />
                  <span>Zero out unlisted categories in unlocked months of {activeFyLabel}</span>
                </label>
              </div>
            )}

            {/* Warnings (includes reconciled month lock notices & capacity warnings) */}
            {warnings.length > 0 && (
              <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", display: "flex", flexDirection: "column", gap: "4px" }}>
                {warnings.map((w, i) => (
                  <div key={i}>{isSysAdmin ? w : sanitizeSpreadsheetTerms(w)}</div>
                ))}
              </div>
            )}

            {/* Error */}
            {error && (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#b91c1c" }}>
                {error}
              </div>
            )}

            {/* Preview summary + table */}
            {items.length > 0 && (
              <>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                  <div>
                    Matched <strong>{unlockedMatchedMonthIndices.length}</strong> unlocked of{" "}
                    <strong>{matchedMonths.length}</strong> detected {matchedMonths.length === 1 ? "month" : "months"}
                    {lockedMatchedCount > 0 ? ` (${lockedMatchedCount} reconciled locked)` : ""} · Selected{" "}
                    <strong>{summaryCounts.total}</strong> {summaryCounts.total === 1 ? "category" : "categories"} (
                    {summaryCounts.matchedCount} existing, {summaryCounts.newCount} new)
                  </div>
                  <div style={{ display: "flex", gap: "10px" }}>
                    <button
                      type="button"
                      onClick={() => setItems((prev) => prev.map((x) => ({ ...x, included: true })))}
                      style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer", padding: 0 }}
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={() => setItems((prev) => prev.map((x) => ({ ...x, included: false })))}
                      style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer", padding: 0 }}
                    >
                      Deselect all
                    </button>
                  </div>
                </div>

                {/* Month chip strip showing unlocked vs locked months */}
                {matchedMonths.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {matchedMonths.map((m) => (
                      <span
                        key={m.fySlotIdx}
                        title={
                          m.isReconciled
                            ? `${m.targetLabel} is reconciled and locked (skipped)`
                            : `${m.targetLabel} is unlocked and will be imported`
                        }
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "4px",
                          padding: "2px 8px",
                          borderRadius: "999px",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 600,
                          background: m.isReconciled ? "#f1f5f9" : "#eff6ff",
                          color: m.isReconciled ? "#64748b" : "#1d4ed8",
                          border: `1px solid ${m.isReconciled ? "#cbd5e1" : "#bfdbfe"}`,
                        }}
                      >
                        {m.isReconciled && (
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        )}
                        <span>{m.targetLabel}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", maxHeight: "min(52vh, 460px)", overflowY: "auto" }}>
                  <table style={{ width: "100%", minWidth: "1320px", borderCollapse: "separate", borderSpacing: 0, fontSize: "var(--pma-text-xs, 11.5px)" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", color: "#475569" }}>
                        <th
                          style={{
                            padding: "8px 6px",
                            textAlign: "center",
                            width: "44px",
                            minWidth: "44px",
                            maxWidth: "44px",
                            boxSizing: "border-box",
                            position: "sticky",
                            top: 0,
                            left: 0,
                            zIndex: 4,
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                          }}
                        >
                          Import
                        </th>
                        <th
                          style={{
                            padding: "8px 10px",
                            textAlign: "left",
                            minWidth: "185px",
                            maxWidth: "235px",
                            boxSizing: "border-box",
                            position: "sticky",
                            top: 0,
                            left: "44px",
                            zIndex: 4,
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                            boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
                          }}
                        >
                          Expense category
                        </th>
                        <th
                          style={{
                            padding: "8px 6px",
                            textAlign: "center",
                            width: "70px",
                            minWidth: "70px",
                            position: "sticky",
                            top: 0,
                            zIndex: 2,
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                          }}
                        >
                          VAT
                        </th>
                        <th
                          style={{
                            padding: "8px 6px",
                            textAlign: "right",
                            width: "76px",
                            minWidth: "76px",
                            whiteSpace: "nowrap",
                            position: "sticky",
                            top: 0,
                            zIndex: 2,
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                          }}
                        >
                          Del %
                        </th>
                        {displayMonthCols.map((col) => {
                          const mIdx = col.fySlotIdx;
                          const matched = matchedMonthBySlot.get(mIdx);
                          const isMatched = Boolean(matched);
                          const isReconciled = Boolean(matched?.isReconciled ?? col.isReconciled);
                          const headerTitle = isMatched && isReconciled
                            ? `${col.label} is reconciled and locked (skipped during import)`
                            : isMatched && matched.headerText && matched.headerText.toLowerCase() !== col.label.toLowerCase()
                              ? `Mapped from "${matched.headerText}"`
                              : isMatched
                                ? `${col.label} (unlocked — will be imported)`
                                : `${col.label} was not found in the uploaded file (existing values left unchanged)`;
                          return (
                            <th
                              key={mIdx}
                              title={headerTitle}
                              style={{
                                padding: "8px 6px",
                                textAlign: "right",
                                minWidth: "68px",
                                whiteSpace: "nowrap",
                                borderLeft: "1px solid #e2e8f0",
                                borderBottom: "1px solid #e2e8f0",
                                position: "sticky",
                                top: 0,
                                zIndex: 2,
                                background: isReconciled ? "#f1f5f9" : "#f8fafc",
                                color: isMatched && !isReconciled ? "#334155" : "#94a3b8",
                                fontStyle: isMatched ? "normal" : "italic",
                              }}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                {isMatched && isReconciled && (
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                  </svg>
                                )}
                                <span>{col.label}</span>
                              </span>
                            </th>
                          );
                        })}
                        <th
                          style={{
                            padding: "8px 10px",
                            textAlign: "right",
                            minWidth: "106px",
                            whiteSpace: "nowrap",
                            position: "sticky",
                            top: 0,
                            right: 0,
                            zIndex: 4,
                            background: "#eef2f7",
                            color: "#334155",
                            borderLeft: "1px solid #cbd5e1",
                            borderBottom: "1px solid #e2e8f0",
                            boxShadow: "-2px 0 4px rgba(15, 23, 42, 0.06)",
                          }}
                        >
                          {activeFyLabel} import total
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => {
                        const rowMuted = !item.included;
                        const rowBg = rowMuted ? "#f8fafc" : "#ffffff";
                        const totalBg = rowMuted ? "#f1f5f9" : "#f8fafc";
                        return (
                          <tr
                            key={item.id}
                            style={{
                              background: rowBg,
                            }}
                          >
                            <td
                              style={{
                                padding: "6px",
                                textAlign: "center",
                                width: "44px",
                                minWidth: "44px",
                                maxWidth: "44px",
                                boxSizing: "border-box",
                                position: "sticky",
                                left: 0,
                                zIndex: 1,
                                background: rowBg,
                                borderBottom: "1px solid #f1f5f9",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={Boolean(item.included)}
                                onChange={(e) =>
                                  setItems((prev) =>
                                    prev.map((x) => (x.id === item.id ? { ...x, included: e.target.checked } : x))
                                  )
                                }
                              />
                            </td>
                            <td
                              style={{
                                padding: "6px 10px",
                                fontWeight: 600,
                                color: rowMuted ? "#94a3b8" : "#0f172a",
                                minWidth: "185px",
                                maxWidth: "235px",
                                boxSizing: "border-box",
                                position: "sticky",
                                left: "44px",
                                zIndex: 1,
                                background: rowBg,
                                borderBottom: "1px solid #f1f5f9",
                                boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
                              }}
                            >
                              <div>{item.name}</div>
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "2px", opacity: rowMuted ? 0.65 : 1 }}>
                                {item.matchedExisting ? (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#0369a1", fontWeight: 500 }}>
                                    Matches existing
                                  </span>
                                ) : (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#047857", fontWeight: 500 }}>
                                    New category
                                  </span>
                                )}
                                {item.isDuplicateInFile && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#b45309", fontWeight: 500 }}>
                                    Duplicate in file
                                  </span>
                                )}
                              </div>
                            </td>
                            <td style={{ padding: "6px", textAlign: "center", borderBottom: "1px solid #f1f5f9" }}>
                              <select
                                value={item.vat === "Yes" ? "Yes" : "No"}
                                onChange={(e) => handleVatChange(item.id, e.target.value)}
                                disabled={importing}
                                style={{
                                  padding: "3px 6px",
                                  borderRadius: "5px",
                                  border: "1px solid #cbd5e1",
                                  fontSize: "var(--pma-text-sm, 11.5px)",
                                  background: "#fff",
                                  opacity: rowMuted ? 0.6 : 1,
                                }}
                              >
                                <option value="Yes">Yes</option>
                                <option value="No">No</option>
                              </select>
                            </td>
                            <td style={{ padding: "6px", textAlign: "right", borderBottom: "1px solid #f1f5f9" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "2px", opacity: rowMuted ? 0.6 : 1 }}>
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  step="1"
                                  value={Number.isFinite(Number(item.deliveryPct)) ? item.deliveryPct : 0}
                                  onChange={(e) => handleDelPctChange(item.id, e.target.value)}
                                  disabled={importing}
                                  style={{
                                    width: "48px",
                                    padding: "3px 5px",
                                    borderRadius: "5px",
                                    border: "1px solid #cbd5e1",
                                    fontSize: "var(--pma-text-sm, 11.5px)",
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                />
                                <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>%</span>
                              </div>
                            </td>
                            {displayMonthCols.map((col) => {
                              const mIdx = col.fySlotIdx;
                              const matched = matchedMonthBySlot.get(mIdx);
                              const isMatched = Boolean(matched);
                              const isReconciled = Boolean(matched?.isReconciled ?? col.isReconciled);
                              const mv = Number(item.months?.[mIdx]) || 0;
                              const isZero = Math.abs(mv) < 0.005;
                              const hasCents = Math.abs(mv % 1) > 0.004;
                              const cellTitle = !isMatched
                                ? "Month not in uploaded file (existing value left unchanged)"
                                : isReconciled
                                  ? "Reconciled and locked — skipped during import"
                                  : hasCents
                                    ? mv.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                                    : undefined;
                              return (
                                <td
                                  key={mIdx}
                                  title={cellTitle}
                                  style={{
                                    padding: "6px",
                                    textAlign: "right",
                                    whiteSpace: "nowrap",
                                    fontVariantNumeric: "tabular-nums",
                                    borderLeft: "1px solid #f1f5f9",
                                    borderBottom: "1px solid #f1f5f9",
                                    background: isReconciled ? "#f8fafc" : rowBg,
                                    color: !isMatched
                                      ? "#cbd5e1"
                                      : rowMuted || isReconciled || isZero
                                        ? "#94a3b8"
                                        : "#1e293b",
                                  }}
                                >
                                  {isMatched ? fmtAmount(mv) : "—"}
                                </td>
                              );
                            })}
                            <td
                              style={{
                                padding: "6px 10px",
                                textAlign: "right",
                                whiteSpace: "nowrap",
                                fontWeight: 700,
                                fontVariantNumeric: "tabular-nums",
                                position: "sticky",
                                right: 0,
                                zIndex: 1,
                                background: totalBg,
                                borderLeft: "1px solid #cbd5e1",
                                borderBottom: "1px solid #f1f5f9",
                                boxShadow: "-2px 0 4px rgba(15, 23, 42, 0.06)",
                                color: rowMuted ? "#94a3b8" : "#0f172a",
                              }}
                            >
                              <div>{fmtAmount(item.unlockedTotal)}</div>
                              {Math.abs(item.lockedTotal || 0) > 0.005 && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#64748b" }}>
                                  Locked skipped: {fmtAmount(item.lockedTotal)}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td
                          style={{
                            padding: "8px 6px",
                            position: "sticky",
                            bottom: 0,
                            left: 0,
                            zIndex: 4,
                            background: "#f8fafc",
                            borderTop: "1px solid #cbd5e1",
                          }}
                        />
                        <td
                          style={{
                            padding: "8px 10px",
                            position: "sticky",
                            bottom: 0,
                            left: "44px",
                            zIndex: 4,
                            background: "#f8fafc",
                            borderTop: "1px solid #cbd5e1",
                            boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
                            fontWeight: 700,
                            color: "#334155",
                          }}
                        >
                          Selected total ({activeFyLabel})
                        </td>
                        <td
                          style={{
                            padding: "8px 6px",
                            position: "sticky",
                            bottom: 0,
                            zIndex: 2,
                            background: "#f8fafc",
                            borderTop: "1px solid #cbd5e1",
                          }}
                        />
                        <td
                          style={{
                            padding: "8px 6px",
                            position: "sticky",
                            bottom: 0,
                            zIndex: 2,
                            background: "#f8fafc",
                            borderTop: "1px solid #cbd5e1",
                          }}
                        />
                        {displayMonthCols.map((col) => {
                          const mIdx = col.fySlotIdx;
                          const matched = matchedMonthBySlot.get(mIdx);
                          const isMatched = Boolean(matched);
                          const isReconciled = Boolean(matched?.isReconciled ?? col.isReconciled);
                          const mTot = summaryCounts.monthlyTotals[mIdx] || 0;
                          return (
                            <td
                              key={mIdx}
                              title={isReconciled ? "Reconciled month — skipped during import" : undefined}
                              style={{
                                padding: "8px 6px",
                                textAlign: "right",
                                whiteSpace: "nowrap",
                                fontWeight: 700,
                                fontVariantNumeric: "tabular-nums",
                                borderLeft: "1px solid #e2e8f0",
                                borderTop: "1px solid #cbd5e1",
                                position: "sticky",
                                bottom: 0,
                                zIndex: 2,
                                background: isReconciled ? "#f1f5f9" : "#f8fafc",
                                color: !isMatched ? "#cbd5e1" : isReconciled ? "#94a3b8" : "#0f172a",
                              }}
                            >
                              {isMatched ? fmtAmount(mTot) : "—"}
                            </td>
                          );
                        })}
                        <td
                          style={{
                            padding: "8px 10px",
                            textAlign: "right",
                            whiteSpace: "nowrap",
                            fontWeight: 700,
                            color: "#0047AB",
                            fontVariantNumeric: "tabular-nums",
                            position: "sticky",
                            bottom: 0,
                            right: 0,
                            zIndex: 4,
                            background: "#eef2f7",
                            borderLeft: "1px solid #cbd5e1",
                            borderTop: "1px solid #cbd5e1",
                            boxShadow: "-2px 0 4px rgba(15, 23, 42, 0.06)",
                          }}
                        >
                          <div>{fmtAmount(summaryCounts.totalUnlockedAmount)}</div>
                          {Math.abs(summaryCounts.totalLockedAmount) > 0.005 && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#64748b" }}>
                              Locked skipped: {fmtAmount(summaryCounts.totalLockedAmount)}
                            </div>
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Footer */}
          <div
            style={{
              padding: "12px 20px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "flex-end",
              gap: "10px",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              disabled={importing}
              onClick={() => onClose?.()}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: importing ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!canImport}
              onClick={() => handleApplyImport(false)}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background: canImport ? "#0047AB" : "#94a3b8",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: canImport ? "pointer" : "not-allowed",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {importing && <Spinner size={13} color="#ffffff" />}
              <span>
                Import {activeItems.length} {activeItems.length === 1 ? "category" : "categories"} into {activeFyLabel}
              </span>
            </button>
          </div>
        </div>
      </div>

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={importing}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          setFormulaOverridePrompt(null);
          handleApplyImport(true);
        }}
      />
    </>
  );
}
