import React, { useEffect, useMemo, useRef, useState } from "react";
import Spinner from "../Spinner";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import {
  buildExpensesImportTemplateBlob,
  parseExpensesWorkbookBuffer,
} from "../../utils/expensesSpreadsheetImport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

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
  onImported,
}) {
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
  const [clearUnlisted, setClearUnlisted] = useState(false);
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
      setClearUnlisted(false);
      setSyncMetadata(false);
      setFormulaOverridePrompt(null);
    }
  }, [isOpen]);

  // Dismiss modal on Escape (capture phase so background grid listeners do not interfere)
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        if (formulaOverridePrompt || importing) return;
        e.preventDefault();
        e.stopPropagation();
        onClose?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, importing, formulaOverridePrompt, onClose]);

  const fyMonthLabels = useMemo(
    () => (fyMonthCols || []).map((m, idx) => String(m?.label || `Month ${idx + 1}`)),
    [fyMonthCols]
  );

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
      const parsed = res.parsed || {};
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
    for (const it of activeItems) {
      if (it.matchedExisting) matchedCount += 1;
      else newCount += 1;
      totalUnlockedAmount += Number(it.unlockedTotal) || 0;
    }
    return {
      matchedCount,
      newCount,
      total: activeItems.length,
      totalUnlockedAmount: Math.round(totalUnlockedAmount * 100) / 100,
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
      const payloadItems = activeItems.slice(0, 99).map((it) => ({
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
          background: "rgba(15, 23, 42, 0.55)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "16px",
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "#ffffff",
            borderRadius: "10px",
            boxShadow: "0 20px 40px rgba(0, 0, 0, 0.22)",
            width: "100%",
            maxWidth: "900px",
            maxHeight: "90vh",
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
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
                Import expenses from file ({activeFyLabel})
              </h3>
              <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#dbeafe" }}>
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
                fontSize: "18px",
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
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: parsing || importing ? "wait" : "pointer",
                  }}
                >
                  {parsing ? "Reading file..." : fileName ? "Choose a different file" : "Choose file"}
                </button>
                <span style={{ fontSize: "12.5px", color: fileName ? "#0f172a" : "#64748b", fontWeight: fileName ? 600 : 400 }}>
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
                  fontSize: "12px",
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
                  fontSize: "12.5px",
                }}
              >
                {sheetNames.length > 1 && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "#334155" }}>
                    <span>{isSysAdmin ? "Worksheet:" : "File section:"}</span>
                    <select
                      value={selectedSheet}
                      onChange={(e) => handleSheetChange(e.target.value)}
                      disabled={parsing || importing}
                      style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#fff" }}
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
                    style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#fff" }}
                  >
                    <option value="overwrite">Overwrite existing unlocked values</option>
                    <option value="fill_zeros_only">Only fill empty or zero values</option>
                  </select>
                </label>

                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", color: "#334155", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={syncMetadata}
                    onChange={(e) => setSyncMetadata(e.target.checked)}
                    disabled={importing}
                  />
                  <span>Update VAT &amp; delivery % for matched categories</span>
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
              <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "12px", color: "#92400e", display: "flex", flexDirection: "column", gap: "4px" }}>
                {warnings.map((w, i) => (
                  <div key={i}>{isSysAdmin ? w : sanitizeSpreadsheetTerms(w)}</div>
                ))}
              </div>
            )}

            {/* Error */}
            {error && (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "12.5px", color: "#b91c1c" }}>
                {error}
              </div>
            )}

            {/* Preview summary + table */}
            {items.length > 0 && (
              <>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "12.5px", color: "#475569" }}>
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
                      style={{ background: "none", border: "none", color: "#0047AB", fontSize: "12px", fontWeight: 600, cursor: "pointer", padding: 0 }}
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={() => setItems((prev) => prev.map((x) => ({ ...x, included: false })))}
                      style={{ background: "none", border: "none", color: "#64748b", fontSize: "12px", fontWeight: 600, cursor: "pointer", padding: 0 }}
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
                          fontSize: "11px",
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

                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", maxHeight: "320px", overflowY: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", position: "sticky", top: 0, zIndex: 2 }}>
                        <th style={{ padding: "8px", textAlign: "center", width: "56px" }}>Import</th>
                        <th style={{ padding: "8px 10px", textAlign: "left" }}>Expense category</th>
                        <th style={{ padding: "8px 8px", textAlign: "center", width: "86px" }}>VAT</th>
                        <th style={{ padding: "8px 8px", textAlign: "right", width: "92px" }}>Del %</th>
                        <th style={{ padding: "8px 10px", textAlign: "right", width: "140px" }}>{activeFyLabel} import total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => {
                        const rowMuted = !item.included;
                        return (
                          <tr
                            key={item.id}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: rowMuted ? "#f8fafc" : "#ffffff",
                              opacity: rowMuted ? 0.6 : 1,
                            }}
                          >
                            <td style={{ padding: "6px 8px", textAlign: "center" }}>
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
                            <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a" }}>
                              <div>{item.name}</div>
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "2px" }}>
                                {item.matchedExisting ? (
                                  <span style={{ fontSize: "10.5px", color: "#0369a1", fontWeight: 500 }}>
                                    Matches existing
                                  </span>
                                ) : (
                                  <span style={{ fontSize: "10.5px", color: "#047857", fontWeight: 500 }}>
                                    New category
                                  </span>
                                )}
                                {item.isDuplicateInFile && (
                                  <span style={{ fontSize: "10.5px", color: "#b45309", fontWeight: 500 }}>
                                    Duplicate in file
                                  </span>
                                )}
                              </div>
                            </td>
                            <td style={{ padding: "6px 8px", textAlign: "center" }}>
                              <select
                                value={item.vat === "Yes" ? "Yes" : "No"}
                                onChange={(e) => handleVatChange(item.id, e.target.value)}
                                disabled={importing}
                                style={{
                                  padding: "3px 6px",
                                  borderRadius: "5px",
                                  border: "1px solid #cbd5e1",
                                  fontSize: "11.5px",
                                  background: "#fff",
                                }}
                              >
                                <option value="Yes">Yes</option>
                                <option value="No">No</option>
                              </select>
                            </td>
                            <td style={{ padding: "6px 8px", textAlign: "right" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  step="1"
                                  value={Number.isFinite(Number(item.deliveryPct)) ? item.deliveryPct : 0}
                                  onChange={(e) => handleDelPctChange(item.id, e.target.value)}
                                  disabled={importing}
                                  style={{
                                    width: "54px",
                                    padding: "3px 5px",
                                    borderRadius: "5px",
                                    border: "1px solid #cbd5e1",
                                    fontSize: "11.5px",
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                />
                                <span style={{ color: "#64748b", fontSize: "11px" }}>%</span>
                              </div>
                            </td>
                            <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                              <div>{formatMoney ? formatMoney(item.unlockedTotal) : item.unlockedTotal.toLocaleString("en-GB")}</div>
                              {Math.abs(item.lockedTotal || 0) > 0.005 && (
                                <div style={{ fontSize: "10px", fontWeight: 500, color: "#64748b" }}>
                                  Locked skipped: {formatMoney ? formatMoney(item.lockedTotal) : item.lockedTotal.toLocaleString("en-GB")}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", position: "sticky", bottom: 0, zIndex: 2 }}>
                        <td colSpan={4} style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700, color: "#334155" }}>
                          Selected unlocked total ({activeFyLabel})
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                          {formatMoney
                            ? formatMoney(summaryCounts.totalUnlockedAmount)
                            : summaryCounts.totalUnlockedAmount.toLocaleString("en-GB")}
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
                fontSize: "13px",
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
                fontSize: "13px",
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
