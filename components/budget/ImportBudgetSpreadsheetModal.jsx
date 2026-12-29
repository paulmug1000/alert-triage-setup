import React, { useEffect, useMemo, useRef, useState } from "react";
import Spinner from "../Spinner";
import {
  BUDGET_IMPORT_SECTION_OPTIONS,
  buildBudgetImportTemplateBlob,
  parseBudgetWorkbookBuffer,
} from "../../utils/budgetSpreadsheetImport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export default function ImportBudgetSpreadsheetModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  activeFyLabel,
  activeFyStartYm = "",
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
  const [importMode, setImportMode] = useState("replace"); // "replace" | "overwrite" | "fill_zeros_only"
  const [clearUnlisted, setClearUnlisted] = useState(false);
  const mobileViewport = useMobileVisualViewport(isOpen);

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
      setImportMode("replace");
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
      const parsed = /** @type {any} */ (res.parsed || {});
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
        setError(isSysAdmin ? "No importable budget rows were detected on this worksheet." : "No importable budget rows were detected in this file.");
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
    e.target.value = "";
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
      const msg = err?.message || (isSysAdmin ? "Could not generate template workbook." : "Could not generate template file.");
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    }
  };

  const activeItems = useMemo(
    () => items.filter((it) => it.included && it.section !== "ignore"),
    [items]
  );

  const displayMonthLabels = useMemo(
    () =>
      Array.from({ length: 12 }, (_, idx) => {
        const raw = fyMonthLabels?.[idx];
        return raw ? String(raw) : `M${idx + 1}`;
      }),
    [fyMonthLabels]
  );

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

  const getMissingDelPctTitle = (section) => {
    if (section === "overview_revenue" || section === "overview_direct_costs") {
      return "Not applicable to overview rows";
    }
    if (importMode === "replace") {
      if (section === "contractor") {
        return "Not in file — defaults to 100% when starting from scratch";
      }
      if (section === "dividends") {
        return "Not in file — keeps existing delivery % (defaults to 0% if new)";
      }
      if (section === "expense") {
        return "Not in file — defaults to 0% when starting from scratch";
      }
      return "Not specified in file";
    }
    if (section === "contractor") {
      return "Not in file — existing contractors keep their current delivery %; new contractors default to 100%";
    }
    if (section === "dividends") {
      return "Not in file — keeps existing delivery % (defaults to 0% if new)";
    }
    if (section === "expense") {
      return "Not in file — existing categories keep their current delivery %; new categories default to 0%";
    }
    return "Not specified in file";
  };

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
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          mode: importMode,
          clearUnlisted: importMode === "overwrite" && clearUnlisted,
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
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 40px rgba(0, 0, 0, 0.22)",
          width: items.length > 0 && !mobileViewport ? "96vw" : "100%",
          maxWidth: items.length > 0 ? "1440px" : "860px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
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
              Import budget from file ({activeFyLabel})
            </h3>
            <p style={{ margin: "3px 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#dbeafe" }}>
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
              fontSize: "var(--pma-text-xl, 18px)",
              cursor: "pointer",
              padding: "4px 6px",
            }}
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ padding: "18px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1, display: "flex", flexDirection: "column", gap: "14px" }}
        >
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
                  <option value="replace">Start from scratch (remove existing entries first)</option>
                  <option value="overwrite">Overwrite existing monthly values</option>
                  <option value="fill_zeros_only">{isSysAdmin ? "Only fill empty or zero cells" : "Only fill empty or zero values"}</option>
                </select>
              </label>

              {importMode !== "replace" && (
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
                  <span>Zero out unlisted expenses &amp; contractors in {activeFyLabel}</span>
                </label>
              )}
            </div>
          )}

          {/* Start from scratch scope notice */}
          {items.length > 0 && importMode === "replace" && activeItems.length > 0 && (
            <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
              {summaryCounts.expenses > 0 && summaryCounts.contractors > 0
                ? `Start from scratch will remove all existing other expenses and contractors in ${activeFyLabel} before importing the selected rows. Salaries are not affected.`
                : summaryCounts.expenses > 0
                  ? `Start from scratch will remove all existing other expenses in ${activeFyLabel} before importing the selected rows. Contractors and salaries are not affected.`
                  : summaryCounts.contractors > 0
                    ? `Start from scratch will remove all existing contractors in ${activeFyLabel} before importing the selected rows. Other expenses and salaries are not affected.`
                    : `Start from scratch will replace the selected overview and dividend figures in ${activeFyLabel}. Other expenses, contractors, and salaries are not affected.`}
            </div>
          )}

          {/* Warnings */}
          {warnings.length > 0 && (
            <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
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
                  Matched <strong>{matchedMonths.length}</strong> of 12 months · Selected{" "}
                  <strong>{summaryCounts.total}</strong> rows ({summaryCounts.overview} overview,{" "}
                  {summaryCounts.contractors} contractor, {summaryCounts.expenses} expense
                  {canViewSalaries ? `, ${summaryCounts.dividends} dividends` : ""})
                </div>
                <div style={{ display: "flex", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setItems((prev) => prev.map((x) => ({ ...x, included: x.section !== "ignore" })))}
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

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", maxHeight: "min(52vh, 460px)", overflowY: "auto" }}>
                <table style={{ width: "100%", minWidth: "1260px", borderCollapse: "separate", borderSpacing: 0, fontSize: "var(--pma-text-xs, 11.5px)" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", color: "#475569" }}>
                      <th
                        style={{
                          padding: "8px 6px",
                          textAlign: "center",
                          width: "42px",
                          minWidth: "42px",
                          maxWidth: "42px",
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
                          minWidth: "175px",
                          maxWidth: "230px",
                          boxSizing: "border-box",
                          position: "sticky",
                          top: 0,
                          left: "42px",
                          zIndex: 4,
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                          boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
                        }}
                      >
                        Line item
                      </th>
                      <th
                        style={{
                          padding: "8px 8px",
                          textAlign: "left",
                          minWidth: "155px",
                          width: "160px",
                          position: "sticky",
                          top: 0,
                          zIndex: 2,
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                        }}
                      >
                        Target section
                      </th>
                      <th
                        style={{
                          padding: "8px 6px",
                          textAlign: "right",
                          minWidth: "52px",
                          width: "52px",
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
                      {displayMonthLabels.map((lbl, mIdx) => {
                        const matched = matchedMonthBySlot.get(mIdx);
                        const isMatched = Boolean(matched);
                        const headerTitle =
                          isMatched && matched.headerText && matched.headerText.toLowerCase() !== lbl.toLowerCase()
                            ? `Mapped from "${matched.headerText}"`
                            : isMatched
                              ? lbl
                              : `${lbl} was not found in the uploaded file (defaults to 0)`;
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
                              background: "#f8fafc",
                              color: isMatched ? "#475569" : "#94a3b8",
                              fontStyle: isMatched ? "normal" : "italic",
                            }}
                          >
                            {lbl}
                          </th>
                        );
                      })}
                      <th
                        style={{
                          padding: "8px 10px",
                          textAlign: "right",
                          minWidth: "92px",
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
                        {activeFyLabel} total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => {
                      const rowMuted = !item.included || item.section === "ignore";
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
                              width: "42px",
                              minWidth: "42px",
                              maxWidth: "42px",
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
                              checked={item.included && item.section !== "ignore"}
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
                              minWidth: "175px",
                              maxWidth: "230px",
                              boxSizing: "border-box",
                              position: "sticky",
                              left: "42px",
                              zIndex: 1,
                              background: rowBg,
                              borderBottom: "1px solid #f1f5f9",
                              boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
                            }}
                          >
                            <div>{item.name}</div>
                            {item.matchedExisting && (
                              <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: rowMuted ? "#94a3b8" : "#0369a1", fontWeight: 500 }}>
                                Matches existing item
                              </span>
                            )}
                          </td>
                          <td style={{ padding: "6px 8px", borderBottom: "1px solid #f1f5f9" }}>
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
                                fontSize: "var(--pma-text-sm, 11.5px)",
                                background: "#fff",
                                opacity: rowMuted ? 0.65 : 1,
                              }}
                            >
                              {sectionOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td
                            title={!item.hasDeliveryPctColumn ? getMissingDelPctTitle(item.section) : undefined}
                            style={{
                              padding: "6px",
                              textAlign: "right",
                              whiteSpace: "nowrap",
                              color: rowMuted ? "#94a3b8" : "#475569",
                              borderBottom: "1px solid #f1f5f9",
                            }}
                          >
                            {item.hasDeliveryPctColumn ? `${Math.round(item.deliveryPct)}%` : "—"}
                          </td>
                          {Array.from({ length: 12 }, (_, mIdx) => {
                            const mv = Number(item.months?.[mIdx]) || 0;
                            const isZero = Math.abs(mv) < 0.005;
                            const hasCents = Math.abs(mv % 1) > 0.004;
                            const cellTitle = !matchedMonthBySlot.has(mIdx)
                              ? "Month not found in file (0)"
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
                                  color: rowMuted || isZero ? "#94a3b8" : "#1e293b",
                                }}
                              >
                                {fmtAmount(mv)}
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
                            {fmtAmount(item.total)}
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
              fontSize: "var(--pma-text-base, 13px)",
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
              fontSize: "var(--pma-text-base, 13px)",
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
