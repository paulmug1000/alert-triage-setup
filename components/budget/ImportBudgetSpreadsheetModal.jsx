import React, { useEffect, useMemo, useRef, useState } from "react";
import Spinner from "../Spinner";
import {
  BUDGET_IMPORT_SECTION_OPTIONS,
  buildBudgetImportTemplateBlob,
  parseBudgetWorkbookBuffer,
} from "../../utils/budgetSpreadsheetImport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { useModalEscape } from "../../hooks/useModalEscape";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export default function ImportBudgetSpreadsheetModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  activeFyLabel,
  fyMonthLabels = [],
  existingExpenseCategories = [],
  existingContractors = [],
  canViewSalaries = false,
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
    }
  }, [isOpen]);

  const sectionOptions = useMemo(() => {
    if (canViewSalaries) return BUDGET_IMPORT_SECTION_OPTIONS;
    return BUDGET_IMPORT_SECTION_OPTIONS.filter((opt) => opt.value !== "dividends");
  }, [canViewSalaries]);

  const parseOptions = useMemo(
    () => ({
      fyMonthLabels,
      existingExpenseCategories,
      existingContractors,
    }),
    [fyMonthLabels, existingExpenseCategories, existingContractors]
  );

  const runParseBuffer = async (buf, sheetNameOverride = null) => {
    setParsing(true);
    setError("");
    try {
      const res = await parseBudgetWorkbookBuffer(buf, {
        ...parseOptions,
        sheetName: sheetNameOverride,
      });
      setSheetNames(res.sheetNames || []);
      setSelectedSheet(res.selectedSheet || "");
      const parsed = res.parsed || {};
      const normalizedItems = (parsed.items || []).map((item) => {
        if (!canViewSalaries && item.section === "dividends") {
          return { ...item, section: "ignore", included: false };
        }
        return item;
      });
      setMatchedMonths(parsed.matchedMonths || []);
      setWarnings(parsed.warnings || []);
      setItems(normalizedItems);
      if (normalizedItems.length === 0 && (!parsed.warnings || parsed.warnings.length === 0)) {
        setError("No importable budget rows were detected on this worksheet.");
      }
    } catch (err) {
      console.error("Budget spreadsheet parse error:", err);
      const msg = err?.message || "Failed to read spreadsheet file";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      setItems([]);
      setMatchedMonths([]);
    } finally {
      setParsing(false);
    }
  };

  const handleFileSelected = async (e) => {
    const file = e.target.files?.[0];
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
      const blob = await buildBudgetImportTemplateBlob(activeFyLabel, fyMonthLabels);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const safeFy = String(activeFyLabel || "FY").replace(/[^a-zA-Z0-9_-]+/g, "_");
      a.download = `Pulse_Budget_Template_${safeFy}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.message || "Could not generate template workbook.");
    }
  };

  const activeItems = useMemo(
    () => items.filter((it) => it.included && it.section !== "ignore"),
    [items]
  );

  const summaryCounts = useMemo(() => {
    let expenses = 0;
    let contractors = 0;
    let overview = 0;
    let dividends = 0;
    for (const it of activeItems) {
      if (it.section === "expense") expenses += 1;
      else if (it.section === "contractor") contractors += 1;
      else if (it.section === "overview_revenue" || it.section === "overview_direct_costs") overview += 1;
      else if (it.section === "dividends") dividends += 1;
    }
    return { expenses, contractors, overview, dividends, total: activeItems.length };
  }, [activeItems]);

  const handleApplyImport = async () => {
    if (!selectedClient || activeItems.length === 0 || importing) return;
    setImporting(true);
    setError("");
    try {
      const overviewRev = activeItems.find((it) => it.section === "overview_revenue");
      const overviewDc = activeItems.find((it) => it.section === "overview_direct_costs");
      const divItem = activeItems.find((it) => it.section === "dividends");
      const contractors = activeItems
        .filter((it) => it.section === "contractor")
        .slice(0, 15)
        .map((it) => ({
          name: it.name,
          deliveryPct: it.hasDeliveryPctColumn ? it.deliveryPct : undefined,
          months: it.months,
        }));
      const expenses = activeItems
        .filter((it) => it.section === "expense")
        .slice(0, 120)
        .map((it) => ({
          name: it.name,
          deliveryPct: it.hasDeliveryPctColumn ? it.deliveryPct : undefined,
          months: it.months,
        }));

      const payload = {
        overviewRevenueMonths: overviewRev ? overviewRev.months : null,
        overviewDirectCostsMonths: overviewDc ? overviewDc.months : null,
        dividendsMonths: canViewSalaries && divItem ? divItem.months : null,
        dividendsDeliveryPct: canViewSalaries && divItem && divItem.hasDeliveryPctColumn ? divItem.deliveryPct : null,
        contractors,
        expenses,
      };

      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "import_budget_spreadsheet",
          clientName: selectedClient.clientName,
          clientId: String(selectedClient.clientId || "").trim(),
          fyIdx: selectedFyIdx,
          mode: importMode,
          clearUnlisted,
          payload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to import budget");
      }
      onImported?.(data);
      onClose();
    } catch (err) {
      console.error("Budget spreadsheet import failed:", err);
      const msg = err?.message || "Failed to import budget";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setImporting(false);
    }
  };

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(importing || parsing),
    hasUnsavedChanges: Boolean(fileBuffer || items.length > 0),
  });

  if (!isOpen) return null;

  return (
    <div
      onClick={() => !importing && onClose()}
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
          maxWidth: "860px",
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
              Import budget from file ({activeFyLabel})
            </h3>
            <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#dbeafe" }}>
              Upload an Excel or CSV file (.xlsx, .xls, .csv) to create or update this financial year.
            </p>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              color: "#ffffff",
              fontSize: "18px",
              cursor: "pointer",
              padding: "4px 6px",
            }}
          >
            ✕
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

          {/* Options row */}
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
                  <span>{isSysAdmin ? "Worksheet:" : "Section tab:"}</span>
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
                  <option value="overwrite">Overwrite existing monthly values</option>
                  <option value="fill_zeros_only">Only fill empty or zero cells</option>
                </select>
              </label>

              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", color: "#334155", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={clearUnlisted}
                  onChange={(e) => setClearUnlisted(e.target.checked)}
                  disabled={importing}
                />
                <span>Zero out unlisted expenses &amp; contractors in {activeFyLabel}</span>
              </label>
            </div>
          )}

          {/* Warnings */}
          {warnings.length > 0 && (
            <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "12px", color: "#92400e" }}>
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
                  Matched <strong>{matchedMonths.length}</strong> of 12 months · Selected{" "}
                  <strong>{summaryCounts.total}</strong> rows ({summaryCounts.overview} overview,{" "}
                  {summaryCounts.contractors} contractor, {summaryCounts.expenses} expense
                  {canViewSalaries ? `, ${summaryCounts.dividends} dividends` : ""})
                </div>
                <div style={{ display: "flex", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setItems((prev) => prev.map((x) => ({ ...x, included: x.section !== "ignore" })))}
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

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", maxHeight: "340px", overflowY: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", position: "sticky", top: 0, zIndex: 2 }}>
                      <th style={{ padding: "8px", textAlign: "center", width: "36px" }}>Import</th>
                      <th style={{ padding: "8px 10px", textAlign: "left" }}>Line item</th>
                      <th style={{ padding: "8px 10px", textAlign: "left", width: "210px" }}>Target section</th>
                      <th style={{ padding: "8px 8px", textAlign: "right", width: "68px" }}>Del %</th>
                      <th style={{ padding: "8px 10px", textAlign: "right", width: "110px" }}>{activeFyLabel} total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => {
                      const rowMuted = !item.included || item.section === "ignore";
                      return (
                        <tr
                          key={item.id}
                          style={{
                            borderBottom: "1px solid #f1f5f9",
                            background: rowMuted ? "#f8fafc" : "#ffffff",
                            opacity: rowMuted ? 0.65 : 1,
                          }}
                        >
                          <td style={{ padding: "6px 8px", textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={item.included && item.section !== "ignore"}
                              onChange={(e) =>
                                setItems((prev) =>
                                  prev.map((x) => (x.id === item.id ? { ...x, included: e.target.checked } : x))
                                )
                              }
                            />
                          </td>
                          <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a" }}>
                            <div>{item.name}</div>
                            {item.matchedExisting && (
                              <span style={{ fontSize: "10.5px", color: "#0369a1", fontWeight: 500 }}>
                                Matches existing item
                              </span>
                            )}
                          </td>
                          <td style={{ padding: "6px 10px" }}>
                            <select
                              value={item.section}
                              onChange={(e) => {
                                const nextSec = e.target.value;
                                setItems((prev) =>
                                  prev.map((x) =>
                                    x.id === item.id
                                      ? { ...x, section: nextSec, included: nextSec !== "ignore" }
                                      : x
                                  )
                                );
                              }}
                              style={{
                                width: "100%",
                                padding: "4px 6px",
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                fontSize: "12px",
                                background: "#fff",
                              }}
                            >
                              {sectionOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right", color: "#475569" }}>
                            {item.hasDeliveryPctColumn ? `${Math.round(item.deliveryPct)}%` : "—"}
                          </td>
                          <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                            {formatMoney ? formatMoney(item.total) : item.total.toLocaleString("en-GB")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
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
            onClick={onClose}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={importing || activeItems.length === 0}
            onClick={handleApplyImport}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: activeItems.length > 0 ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: 600,
              cursor: importing || activeItems.length === 0 ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {importing && <Spinner size={13} color="#ffffff" />}
            <span>Import {activeItems.length} {activeItems.length === 1 ? "row" : "rows"} into {activeFyLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
