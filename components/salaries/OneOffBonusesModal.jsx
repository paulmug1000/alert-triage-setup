import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Spinner from "../Spinner";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import {
  computeBonusTaxImpactPreview,
  matchBonusNameToEmployees,
  parseBonusAmountNumber,
  parseBonusWorkbookBuffer,
  parsePastedBonusTable,
} from "../../utils/salaryBonusImport";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_PDF_PAGES = 5;

function round2(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

function fmtMoney2(val, symbol = "£") {
  const num = round2(val);
  const sign = num < 0 ? "-" : "";
  return `${sign}${symbol || "£"}${Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function downscaleImageFileToJpegBase64(fileOrBlob, maxEdge = 1800, quality = 0.88) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image data."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Could not decode image."));
      img.onload = () => {
        let w = img.naturalWidth || img.width || 1;
        let h = img.naturalHeight || img.height || 1;
        if (Math.max(w, h) > maxEdge) {
          const ratio = maxEdge / Math.max(w, h);
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve({
          data: dataUrl.split(",")[1] || "",
          mediaType: "image/jpeg",
          previewUrl: dataUrl,
        });
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(fileOrBlob);
  });
}

async function renderPdfToJpegImages(arrayBuffer, maxPages = MAX_PDF_PAGES) {
  const pdfjsUrl = "/vendor/pdfjs/pdf.min.mjs";
  const pdfjsMod = await import(/* webpackIgnore: true */ pdfjsUrl);
  const pdfjsLib = pdfjsMod?.getDocument ? pdfjsMod : pdfjsMod?.default || window.pdfjsLib;
  if (!pdfjsLib?.getDocument) {
    throw new Error("PDF reader failed to initialize.");
  }
  pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer), isEvalSupported: false }).promise;
  const pageCount = Math.min(pdf.numPages || 1, maxPages);
  const images = [];
  for (let i = 1; i <= pageCount; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const b64 = canvas.toDataURL("image/jpeg", 0.88).split(",")[1] || "";
    images.push({ data: b64, mediaType: "image/jpeg" });
  }
  return { images, totalPages: pdf.numPages || pageCount };
}

export default function OneOffBonusesModal({
  isOpen,
  onClose,
  selectedClient,
  clientId,
  months = [],
  initialMonthKey = "",
  initialTab = "add",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  surface = "pma",
  hasBudget = true,
  onSaved,
}) {
  const bonusesApiUrl = surface === "portal" ? "/api/portal/salary-bonuses" : "/api/pma/salary-bonuses";
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const fileInputRef = useRef(null);
  const reqSeqRef = useRef(0);
  const [activeTab, setActiveTab] = useState("add"); // "add" | "existing"
  const [inputMode, setInputMode] = useState("import"); // "import" | "manual"
  const [targetMonthKey, setTargetMonthKey] = useState("");
  const [bonusLabel, setBonusLabel] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [sourceTag, setSourceTag] = useState("paste"); // "manual" | "paste" | "spreadsheet" | "image_ai" | "pdf_ai" | "text_ai"
  const [pastedImagePreview, setPastedImagePreview] = useState("");

  // Workbook / table state
  const [workbookBuffer, setWorkbookBuffer] = useState(null);
  const [workbookFileName, setWorkbookFileName] = useState("");
  const [workbookSheets, setWorkbookSheets] = useState([]);
  const [selectedWorkbookSheet, setSelectedWorkbookSheet] = useState("");
  const [tableMeta, setTableMeta] = useState(null); // { columns, nameColIdx, selectedAmountColIdx, noteColIdx, rawRows }

  // Server data
  const [loadingList, setLoadingList] = useState(false);
  const [schemaReady, setSchemaReady] = useState(true);
  const [bonuses, setBonuses] = useState([]);
  const [batches, setBatches] = useState([]);
  const [previewContext, setPreviewContext] = useState(null);

  // Review / manual rows
  const [reviewRows, setReviewRows] = useState([]);
  const [manualRows, setManualRows] = useState({}); // empId -> { amountStr, note }
  const [showInactiveManual, setShowInactiveManual] = useState(false);
  const [bulkHelperType, setBulkHelperType] = useState("flat"); // "flat" | "pct"
  const [bulkHelperVal, setBulkHelperVal] = useState("");

  // Existing tab state
  const [existingScope, setExistingScope] = useState("month"); // "month" | "all"
  const [editingBonusId, setEditingBonusId] = useState(null);
  const [editDraft, setEditDraft] = useState({ amount: "", label: "", note: "" });
  const [confirmDeleteBatchId, setConfirmDeleteBatchId] = useState(null);

  // Status
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [infoMsg, setInfoMsg] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [budgetFyContext, setBudgetFyContext] = useState(null);
  const [alsoApplyToBudget, setAlsoApplyToBudget] = useState(false);
  const [pullBudLoading, setPullBudLoading] = useState(false);
  const [pullBudApplying, setPullBudApplying] = useState(false);
  const [pullBudFys, setPullBudFys] = useState([]);
  const [pullBudSelectedFyYm, setPullBudSelectedFyYm] = useState("");
  const [pullBudItems, setPullBudItems] = useState([]);
  const [pullBudSelectedIds, setPullBudSelectedIds] = useState(new Set());

  const safeErr = useCallback(
    (msg) => (isSysAdmin ? String(msg || "") : sanitizeSpreadsheetTerms(String(msg || ""))),
    [isSysAdmin]
  );

  useModalEscape(isOpen, onClose, {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
    isSaving: saving || extracting,
  });

  const selectableMonths = useMemo(() => {
    return (Array.isArray(months) ? months : []).filter((m) => m?.isoMonth);
  }, [months]);

  const selectedMonthMeta = useMemo(() => {
    return selectableMonths.find((m) => m.isoMonth === targetMonthKey) || null;
  }, [selectableMonths, targetMonthKey]);

  const resolvedCurrencySym = previewContext?.currencySymbol || currencySymbol || "£";

  const fetchBonusData = useCallback(
    async (ymOverride = null) => {
      if (!selectedClient) return null;
      const reqSeq = ++reqSeqRef.current;
      const ym = ymOverride || targetMonthKey || initialMonthKey || selectableMonths[0]?.isoMonth || "";
      setLoadingList(true);
      setErrorMsg("");
      try {
        const qs = new URLSearchParams({
          clientId: String(clientId || ""),
          clientName: String(selectedClient.clientName || ""),
          ...(ym ? { monthKey: ym } : {}),
        });
        const res = await fetch(`${bonusesApiUrl}?${qs.toString()}`);
        const d = await res.json();
        if (reqSeqRef.current !== reqSeq) return null;
        if (!res.ok || !d.success) {
          throw new Error(d.error || "Failed to load one-off bonuses.");
        }
        setSchemaReady(d.schemaReady !== false);
        setBonuses(Array.isArray(d.bonuses) ? d.bonuses : []);
        setBatches(Array.isArray(d.batches) ? d.batches : []);
        setPreviewContext(d.previewContext || null);
        setBudgetFyContext(d.budgetFyContext || null);
        return d.previewContext || null;
      } catch (err) {
        if (reqSeqRef.current !== reqSeq) return null;
        setErrorMsg(safeErr(err?.message || "Failed to load one-off bonuses."));
        return null;
      } finally {
        if (reqSeqRef.current === reqSeq) setLoadingList(false);
      }
    },
    [selectedClient, clientId, targetMonthKey, initialMonthKey, selectableMonths, safeErr, bonusesApiUrl]
  );

  useEffect(() => {
    if (!isOpen) return;
    const defaultYm =
      initialMonthKey ||
      selectableMonths.find((m) => !m.isActualMonth)?.isoMonth ||
      selectableMonths[0]?.isoMonth ||
      "";
    setActiveTab(initialTab === "existing" ? "existing" : "add");
    setInputMode("import");
    setTargetMonthKey(defaultYm);
    setBonusLabel("");
    setPasteText("");
    setSourceTag("paste");
    setPastedImagePreview("");
    setWorkbookBuffer(null);
    setWorkbookFileName("");
    setWorkbookSheets([]);
    setSelectedWorkbookSheet("");
    setTableMeta(null);
    setReviewRows([]);
    setManualRows({});
    setShowInactiveManual(false);
    setBulkHelperVal("");
    setEditingBonusId(null);
    setConfirmDeleteBatchId(null);
    setErrorMsg("");
    setInfoMsg("");
    fetchBonusData(defaultYm);
  }, [isOpen, clientId]); // eslint-disable-line react-hooks/exhaustive-deps

  const enrichRowsClientSide = useCallback(
    (rowsInput, ctxOverride = null) => {
      const ctx = ctxOverride || previewContext;
      const employees = Array.isArray(ctx?.employees) ? ctx.employees : [];
      const empById = new Map(employees.map((e) => [e.id, e]));
      const savedAliases = ctx?.savedAliases || {};
      const taxTable = ctx?.taxTable || null;

      return (Array.isArray(rowsInput) ? rowsInput : []).map((r, idx) => {
        const rawName = String(r?.rawName ?? "").trim();
        const amount = round2(Math.max(0, Number(r?.amount) || 0));
        const note = String(r?.note || "").trim();
        const explicitId = r?.matchedEmployeeId && empById.has(r.matchedEmployeeId) ? r.matchedEmployeeId : null;
        const matchRes = explicitId
          ? {
              matchedEmployeeId: explicitId,
              matchedEmployeeName: empById.get(explicitId).name,
              confidence: "high",
              status: "matched",
              matchReason: r.matchReason || "user_selected",
              candidates: [],
            }
          : matchBonusNameToEmployees(rawName, employees, savedAliases);

        const matchedEmp = matchRes.matchedEmployeeId ? empById.get(matchRes.matchedEmployeeId) || null : null;
        const baseSalary = matchedEmp ? matchedEmp.baseSalary : 0;
        const existingBonusAmount = matchedEmp ? matchedEmp.existingBonusAmount : 0;
        const hasActualInMonth = Boolean(matchedEmp?.hasActualInMonth);
        const isInactiveInMonth = Boolean(matchedEmp?.isInactiveInMonth);

        const taxImpact = matchedEmp
          ? computeBonusTaxImpactPreview({
              baseSalary,
              existingBonus: existingBonusAmount,
              newBonus: amount,
              hasStudentLoan: matchedEmp.hasStudentLoan,
              hasPension: matchedEmp.hasPension,
              taxTable,
              niCalculationMethod: matchedEmp.niCalculationMethod || "standard",
              niExempt: Boolean(matchedEmp.niExempt || matchedEmp.niCalculationMethod === "ni_exempt"),
            })
          : null;

        let rowStatus = "ready";
        if (amount <= 0) rowStatus = "zero_skipped";
        else if (hasActualInMonth) rowStatus = "actuals_locked";
        else if (!matchedEmp) rowStatus = matchRes.status === "ambiguous" ? "ambiguous" : "unmatched";
        else if (isInactiveInMonth) rowStatus = "inactive_warning";

        const defaultIncluded = amount > 0 && Boolean(matchedEmp) && !hasActualInMonth;
        return {
          rowKey: r?.rowKey || `row-${idx}`,
          rawName,
          amountInput: amount > 0 ? String(amount) : String(r?.amountInput ?? "0"),
          amount,
          note,
          cells: Array.isArray(r?.cells) ? r.cells : undefined,
          matchedEmployeeId: matchedEmp?.id || "",
          matchedEmployeeName: matchedEmp?.name || "",
          matchConfidence: matchRes.confidence,
          matchReason: matchRes.matchReason,
          candidates: matchRes.candidates || [],
          baseSalary,
          existingBonusAmount,
          hasActualInMonth,
          isInactiveInMonth,
          hasStudentLoan: Boolean(matchedEmp?.hasStudentLoan),
          hasPension: matchedEmp ? matchedEmp.hasPension : true,
          taxImpact,
          rowStatus,
          included: r?.included !== undefined ? Boolean(r.included) && !hasActualInMonth && Boolean(matchedEmp) && amount > 0 : defaultIncluded,
          rememberAlias: Boolean(r?.rememberAlias),
          manuallyMatched: Boolean(r?.manuallyMatched),
        };
      });
    },
    [previewContext]
  );

  const runServerPreview = useCallback(
    async (rowsToPreview, ymOverride = null, ctxOverride = null) => {
      const ym = ymOverride || targetMonthKey;
      if (!selectedClient || !ym || !Array.isArray(rowsToPreview) || rowsToPreview.length === 0) return;
      const reqSeq = ++reqSeqRef.current;
      try {
        const res = await fetch(bonusesApiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "preview_bonuses",
            clientId: String(clientId || ""),
            clientName: selectedClient.clientName,
            monthKey: ym,
            rows: rowsToPreview.map((r) => ({
              rowKey: r.rowKey,
              rawName: r.rawName,
              amount: r.amount,
              note: r.note,
              matchedEmployeeId: r.matchedEmployeeId || null,
            })),
          }),
        });
        const d = await res.json();
        if (reqSeqRef.current !== reqSeq) return;
        if (res.ok && d.success) {
          if (d.previewContext) setPreviewContext(d.previewContext);
          setReviewRows(enrichRowsClientSide(d.rows || [], d.previewContext || ctxOverride || previewContext));
        }
      } catch {
        // Fallback already populated client-side
      }
    },
    [selectedClient, clientId, targetMonthKey, enrichRowsClientSide, previewContext, bonusesApiUrl]
  );

  const handleMonthChange = async (nextYm) => {
    setTargetMonthKey(nextYm);
    setErrorMsg("");
    const freshCtx = await fetchBonusData(nextYm);
    if (reviewRows.length > 0) {
      await runServerPreview(reviewRows, nextYm, freshCtx);
    }
  };

  const applyParsedTable = useCallback(
    (parsed, nextSourceTag) => {
      if (!parsed?.isTabular || !Array.isArray(parsed.rawRows) || parsed.rawRows.length === 0) {
        setTableMeta(null);
        setReviewRows([]);
        return false;
      }
      setTableMeta(parsed);
      setSourceTag(nextSourceTag);
      const initialRows = parsed.rawRows.map((r, idx) => ({
        rowKey: `tbl-${idx}`,
        rawName: r.rawName,
        amount: r.amount,
        note: r.note || "",
        cells: r.cells,
      }));
      const enriched = enrichRowsClientSide(initialRows);
      setReviewRows(enriched);
      runServerPreview(initialRows);
      return true;
    },
    [enrichRowsClientSide, runServerPreview]
  );

  const handleAmountColumnSwitch = (nextColIdx) => {
    if (!tableMeta) return;
    const colIdx = Number(nextColIdx);
    const secondaryCols = (tableMeta.columns || []).filter(
      (c) =>
        c.colIdx !== tableMeta.nameColIdx &&
        c.colIdx !== colIdx &&
        c.colIdx !== tableMeta.noteColIdx &&
        c.hasExplicitHeader
    );
    const updatedRows = (tableMeta.rawRows || []).map((r, idx) => {
      const cells = r.cells || [];
      const amt = parseBonusAmountNumber(cells[colIdx], thousandsSeparator);
      let note = tableMeta.noteColIdx >= 0 ? cells[tableMeta.noteColIdx] || "" : "";
      if (!note && secondaryCols.length > 0) {
        const ctxParts = [];
        for (const sc of secondaryCols) {
          const v = cells[sc.colIdx];
          if (v) ctxParts.push(`${v} ${sc.label}`);
        }
        if (ctxParts.length > 0) note = ctxParts.join(", ");
      }
      return {
        rowKey: `tbl-${idx}`,
        rawName: r.rawName,
        amount: amt === null ? 0 : amt,
        note,
        cells,
      };
    });
    setTableMeta({ ...tableMeta, selectedAmountColIdx: colIdx });
    const enriched = enrichRowsClientSide(updatedRows);
    setReviewRows(enriched);
    runServerPreview(updatedRows);
  };

  const runAiExtraction = useCallback(
    async ({ inputType, images = [], rawText = "" }) => {
      if (!selectedClient || !targetMonthKey) {
        setErrorMsg("Please select a pay month first.");
        return;
      }
      setExtracting(true);
      setErrorMsg("");
      setInfoMsg("");
      try {
        const res = await fetch(bonusesApiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "extract_bonuses",
            clientId: String(clientId || ""),
            clientName: selectedClient.clientName,
            monthKey: targetMonthKey,
            inputType,
            images,
            rawText,
          }),
        });
        const d = await res.json();
        if (!res.ok || !d.success) {
          throw new Error(d.error || "Could not extract bonus figures.");
        }
        if (d.previewContext) setPreviewContext(d.previewContext);
        if (d.suggestedLabel && !bonusLabel.trim()) {
          setBonusLabel(d.suggestedLabel);
        }
        setSourceTag(inputType === "pdf" ? "pdf_ai" : inputType === "text" ? "text_ai" : "image_ai");
        setTableMeta(null);
        const rows = enrichRowsClientSide(d.rows || [], d.previewContext || previewContext);
        setReviewRows(rows);
        if (rows.length === 0) {
          setInfoMsg("No employee bonus rows were detected in the provided input.");
        } else {
          setInfoMsg(`Extracted ${rows.length} row${rows.length === 1 ? "" : "s"}. Review matched employees below.`);
        }
      } catch (err) {
        setErrorMsg(safeErr(err?.message || "Failed to extract bonus data."));
      } finally {
        setExtracting(false);
      }
    },
    [selectedClient, clientId, targetMonthKey, bonusLabel, enrichRowsClientSide, previewContext, safeErr, bonusesApiUrl]
  );

  const handleFileInput = useCallback(
    async (file) => {
      if (!file) return;
      if (file.size > MAX_UPLOAD_BYTES) {
        setErrorMsg("File exceeds the 15 MB upload limit.");
        return;
      }
      setErrorMsg("");
      setInfoMsg("");
      const lower = String(file.name || "").toLowerCase();
      const mime = String(file.type || "").toLowerCase();

      try {
        if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(lower)) {
          const imgRes = await downscaleImageFileToJpegBase64(file);
          setPastedImagePreview(imgRes.previewUrl);
          setWorkbookBuffer(null);
          setWorkbookSheets([]);
          await runAiExtraction({
            inputType: "image",
            images: [{ data: imgRes.data, mediaType: imgRes.mediaType }],
          });
          return;
        }

        if (mime === "application/pdf" || lower.endsWith(".pdf")) {
          setExtracting(true);
          const buf = await file.arrayBuffer();
          const { images, totalPages } = await renderPdfToJpegImages(buf, MAX_PDF_PAGES);
          setPastedImagePreview("");
          setWorkbookBuffer(null);
          setWorkbookSheets([]);
          if (totalPages > MAX_PDF_PAGES) {
            setInfoMsg(`Reading the first ${MAX_PDF_PAGES} pages of ${totalPages}.`);
          }
          await runAiExtraction({ inputType: "pdf", images });
          return;
        }

        if (lower.endsWith(".csv")) {
          const text = (await file.text()).replace(/^\uFEFF/, "");
          setPasteText(text);
          setPastedImagePreview("");
          setWorkbookBuffer(null);
          setWorkbookSheets([]);
          const parsed = parsePastedBonusTable(text);
          if (!applyParsedTable(parsed, "spreadsheet")) {
            setErrorMsg("Could not detect employee names and bonus amounts in this CSV file.");
          }
          return;
        }

        if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
          const buf = await file.arrayBuffer();
          setWorkbookBuffer(buf);
          setWorkbookFileName(file.name);
          setPastedImagePreview("");
          const res = await parseBonusWorkbookBuffer(buf);
          setWorkbookSheets(res.sheetNames || []);
          setSelectedWorkbookSheet(res.selectedSheet || "");
          if (!applyParsedTable(res.parsed, "spreadsheet")) {
            setErrorMsg("Could not detect employee names and numeric bonus amounts in this Excel file.");
          }
          return;
        }

        setErrorMsg("Unsupported file type. Please upload an image, PDF, CSV, or Excel file.");
      } catch (err) {
        setExtracting(false);
        setErrorMsg(safeErr(err?.message || "Failed to read file."));
      }
    },
    [runAiExtraction, applyParsedTable, safeErr]
  );

  const handleWorkbookSheetChange = async (sheetName) => {
    if (!workbookBuffer) return;
    setSelectedWorkbookSheet(sheetName);
    setErrorMsg("");
    try {
      const res = await parseBonusWorkbookBuffer(workbookBuffer, { sheetName });
      if (!applyParsedTable(res.parsed, "spreadsheet")) {
        setErrorMsg("Could not detect employee names and numeric bonus amounts in the selected section.");
      }
    } catch (err) {
      setErrorMsg(safeErr(err?.message || "Could not read the selected section."));
    }
  };

  // Global clipboard paste listener while modal is active on Add -> Paste/upload
  useEffect(() => {
    if (!isOpen || activeTab !== "add" || inputMode !== "import") return undefined;
    const onWindowPaste = async (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (!blob) continue;
          e.preventDefault();
          try {
            setErrorMsg("");
            const imgRes = await downscaleImageFileToJpegBase64(blob);
            setPastedImagePreview(imgRes.previewUrl);
            setWorkbookBuffer(null);
            setWorkbookSheets([]);
            await runAiExtraction({
              inputType: "image",
              images: [{ data: imgRes.data, mediaType: imgRes.mediaType }],
            });
          } catch (err) {
            setErrorMsg(safeErr(err?.message || "Could not read pasted image."));
          }
          return;
        }
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [isOpen, activeTab, inputMode, runAiExtraction, safeErr]);

  const handlePasteTextChange = (nextText) => {
    setPasteText(nextText);
    setErrorMsg("");
    setInfoMsg("");
    setPastedImagePreview("");
    if (!nextText.trim()) {
      setTableMeta(null);
      setReviewRows([]);
      return;
    }
    const parsed = parsePastedBonusTable(nextText);
    if (parsed.isTabular) {
      applyParsedTable(parsed, "paste");
    } else {
      setTableMeta(null);
    }
  };

  const updateReviewRow = (rowKey, patch) => {
    const employees = previewContext?.employees || [];
    const empById = new Map(employees.map((e) => [e.id, e]));
    const taxTable = previewContext?.taxTable || null;

    setReviewRows((prev) =>
      prev.map((row) => {
        if (row.rowKey !== rowKey) return row;
        const next = { ...row, ...patch };
        if (Object.prototype.hasOwnProperty.call(patch, "amountInput")) {
          const p = parseBonusAmountNumber(patch.amountInput, thousandsSeparator);
          next.amount = p !== null && p > 0 ? p : 0;
        }
        if (Object.prototype.hasOwnProperty.call(patch, "matchedEmployeeId")) {
          const emp = empById.get(patch.matchedEmployeeId) || null;
          next.matchedEmployeeName = emp?.name || "";
          next.baseSalary = emp ? emp.baseSalary : 0;
          next.existingBonusAmount = emp ? emp.existingBonusAmount : 0;
          next.hasActualInMonth = Boolean(emp?.hasActualInMonth);
          next.isInactiveInMonth = Boolean(emp?.isInactiveInMonth);
          next.hasStudentLoan = Boolean(emp?.hasStudentLoan);
          next.hasPension = emp ? emp.hasPension : true;
          next.manuallyMatched = Boolean(emp);
          if (emp && row.rawName && (!row.matchedEmployeeId || row.matchConfidence !== "high")) {
            next.rememberAlias = true;
          }
        }
        const matchedEmp = next.matchedEmployeeId ? empById.get(next.matchedEmployeeId) || null : null;
        next.taxImpact = matchedEmp
          ? computeBonusTaxImpactPreview({
              baseSalary: next.baseSalary,
              existingBonus: next.existingBonusAmount,
              newBonus: next.amount,
              hasStudentLoan: next.hasStudentLoan,
              hasPension: next.hasPension,
              taxTable,
            })
          : null;

        if (next.amount <= 0) next.rowStatus = "zero_skipped";
        else if (next.hasActualInMonth) next.rowStatus = "actuals_locked";
        else if (!matchedEmp) next.rowStatus = next.candidates?.length > 1 ? "ambiguous" : "unmatched";
        else if (next.isInactiveInMonth) next.rowStatus = "inactive_warning";
        else next.rowStatus = "ready";

        if (Object.prototype.hasOwnProperty.call(patch, "matchedEmployeeId") || Object.prototype.hasOwnProperty.call(patch, "amountInput")) {
          next.included = next.amount > 0 && Boolean(matchedEmp) && !next.hasActualInMonth;
        }
        return next;
      })
    );
  };

  // Manual entry employee list + computed tax preview
  const manualEmployeeRows = useMemo(() => {
    const emps = previewContext?.employees || [];
    const taxTable = previewContext?.taxTable || null;
    return emps
      .filter((e) => showInactiveManual || !e.isInactiveInMonth)
      .map((emp) => {
        const draft = manualRows[emp.id] || { amountStr: "", note: "" };
        const parsedAmt = parseBonusAmountNumber(draft.amountStr, thousandsSeparator);
        const amount = parsedAmt !== null && parsedAmt > 0 ? parsedAmt : 0;
        const taxImpact =
          amount > 0
            ? computeBonusTaxImpactPreview({
                baseSalary: emp.baseSalary,
                existingBonus: emp.existingBonusAmount,
                newBonus: amount,
                hasStudentLoan: emp.hasStudentLoan,
                hasPension: emp.hasPension,
                taxTable,
              })
            : null;
        return {
          ...emp,
          amountStr: draft.amountStr,
          note: draft.note,
          amount,
          taxImpact,
        };
      });
  }, [previewContext, manualRows, showInactiveManual, thousandsSeparator]);

  const handleApplyBulkHelper = () => {
    const valNum = parseBonusAmountNumber(bulkHelperVal, thousandsSeparator);
    if (valNum === null || valNum <= 0) {
      setErrorMsg("Enter a positive amount or percentage to apply.");
      return;
    }
    setErrorMsg("");
    const emps = (previewContext?.employees || []).filter(
      (e) => !e.hasActualInMonth && !e.isInactiveInMonth
    );
    setManualRows((prev) => {
      const next = { ...prev };
      for (const emp of emps) {
        const computed =
          bulkHelperType === "pct"
            ? round2((emp.baseSalary * valNum) / 100)
            : round2(valNum);
        if (computed > 0) {
          next[emp.id] = {
            amountStr: String(computed),
            note: prev[emp.id]?.note || "",
          };
        }
      }
      return next;
    });
  };

  const activeCommitSummary = useMemo(() => {
    if (inputMode === "manual") {
      const eligible = manualEmployeeRows.filter((r) => r.amount > 0 && !r.hasActualInMonth);
      let totalBonus = 0;
      let totalErCost = 0;
      for (const r of eligible) {
        totalBonus += r.amount;
        totalErCost += r.taxImpact?.deltaEmployerCost ?? r.amount;
      }
      return {
        count: eligible.length,
        totalBonus: round2(totalBonus),
        totalErCost: round2(totalErCost),
        extraOnCosts: round2(totalErCost - totalBonus),
        entries: eligible.map((r) => ({
          employeeId: r.id,
          amount: r.amount,
          note: r.note,
        })),
        aliasesToSave: [],
        source: "manual",
      };
    }

    const eligible = reviewRows.filter(
      (r) => r.included && r.amount > 0 && r.matchedEmployeeId && !r.hasActualInMonth
    );
    let totalBonus = 0;
    let totalErCost = 0;
    const aliasesToSave = [];
    for (const r of eligible) {
      totalBonus += r.amount;
      totalErCost += r.taxImpact?.deltaEmployerCost ?? r.amount;
      if (r.rememberAlias && r.rawName && r.matchedEmployeeId) {
        aliasesToSave.push({ rawName: r.rawName, employeeId: r.matchedEmployeeId });
      }
    }
    return {
      count: eligible.length,
      totalBonus: round2(totalBonus),
      totalErCost: round2(totalErCost),
      extraOnCosts: round2(totalErCost - totalBonus),
      entries: eligible.map((r) => ({
        employeeId: r.matchedEmployeeId,
        amount: r.amount,
        note: r.note,
      })),
      aliasesToSave,
      source: sourceTag || "paste",
    };
  }, [inputMode, manualEmployeeRows, reviewRows, sourceTag]);

  const handleSaveBatch = async () => {
    if (!selectedClient || !targetMonthKey || activeCommitSummary.count === 0) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const res = await fetch(bonusesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_bonuses_batch",
          clientId: String(clientId || ""),
          clientName: selectedClient.clientName,
          monthKey: targetMonthKey,
          label: bonusLabel.trim(),
          source: activeCommitSummary.source,
          entries: activeCommitSummary.entries,
          aliasesToSave: activeCommitSummary.aliasesToSave,
          alsoApplyToBudget: Boolean(
            hasBudget &&
              alsoApplyToBudget &&
              budgetFyContext?.matchingFy &&
              !budgetFyContext.matchingFy.locked &&
              !budgetFyContext.matchingFy.liveSyncEnabled
          ),
        }),
      });
      const d = await res.json();
      if (!res.ok || !d.success) {
        throw new Error(d.error || "Failed to save one-off bonuses.");
      }
      await fetchBonusData(targetMonthKey);
      onSaved?.(d.message || "One-off bonuses saved.");
      setPasteText("");
      setPastedImagePreview("");
      setTableMeta(null);
      setReviewRows([]);
      setManualRows({});
      setBonusLabel("");
      setAlsoApplyToBudget(false);
      setActiveTab("existing");
      setInfoMsg(d.message || "One-off bonuses added to forecast.");
    } catch (err) {
      setErrorMsg(safeErr(err?.message || "Failed to save one-off bonuses."));
    } finally {
      setSaving(false);
    }
  };

  const pullReqSeqRef = useRef(0);

  const loadPullBudgetPreview = async (requestedFyYm = "") => {
    if (!selectedClient) return;
    const seq = ++pullReqSeqRef.current;
    setPullBudLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch(bonusesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview_pull_budget_bonuses",
          clientId: String(clientId || ""),
          clientName: selectedClient.clientName,
          ...(requestedFyYm ? { fyStartYm: requestedFyYm } : {}),
          ...(targetMonthKey && !requestedFyYm ? { monthKey: targetMonthKey } : {}),
        }),
      });
      const d = await res.json();
      if (seq !== pullReqSeqRef.current) return;
      if (!res.ok || !d.success) {
        throw new Error(d.error || "Failed to preview budget planned bonuses.");
      }
      const items = Array.isArray(d.items) ? d.items : [];
      setPullBudFys(Array.isArray(d.availableFys) ? d.availableFys : []);
      setPullBudSelectedFyYm(d.selectedFyStartYm || "");
      setPullBudItems(items);
      const selectable = new Set(
        items
          .filter((it) => it.matchedEmployeeId && !it.hasActualInMonth && !it.alreadyExists)
          .map((it) => it.id)
      );
      setPullBudSelectedIds(selectable);
    } catch (err) {
      if (seq !== pullReqSeqRef.current) return;
      setErrorMsg(safeErr(err?.message || "Failed to preview budget planned bonuses."));
    } finally {
      if (seq === pullReqSeqRef.current) setPullBudLoading(false);
    }
  };

  const handleApplyPullFromBudget = async () => {
    if (!selectedClient || pullBudApplying) return;
    const chosen = pullBudItems.filter(
      (it) =>
        pullBudSelectedIds.has(it.id) &&
        it.matchedEmployeeId &&
        !it.hasActualInMonth &&
        !it.alreadyExists
    );
    if (chosen.length === 0) return;
    setPullBudApplying(true);
    setErrorMsg("");
    try {
      const res = await fetch(bonusesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_budget_bonuses",
          clientId: String(clientId || ""),
          clientName: selectedClient.clientName,
          items: chosen,
        }),
      });
      const d = await res.json();
      if (!res.ok || !d.success) {
        throw new Error(d.error || "Failed to apply bonuses from budget.");
      }
      await fetchBonusData(targetMonthKey);
      onSaved?.(d.message || "Pulled planned bonuses from budget.");
      setInfoMsg(d.message || "Pulled planned bonuses from budget.");
      setActiveTab("existing");
    } catch (err) {
      setErrorMsg(safeErr(err?.message || "Failed to apply bonuses from budget."));
    } finally {
      setPullBudApplying(false);
    }
  };

  const handleSaveSingleEdit = async (bonusId) => {
    if (!selectedClient || !bonusId) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const res = await fetch(bonusesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_bonus",
          clientId: String(clientId || ""),
          clientName: selectedClient.clientName,
          bonusId,
          amount: editDraft.amount,
          label: editDraft.label,
          note: editDraft.note,
        }),
      });
      const d = await res.json();
      if (!res.ok || !d.success) {
        throw new Error(d.error || "Failed to update bonus.");
      }
      setEditingBonusId(null);
      await fetchBonusData(targetMonthKey);
      onSaved?.("One-off bonus updated.");
    } catch (err) {
      setErrorMsg(safeErr(err?.message || "Failed to update bonus."));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBonusOrBatch = async ({ bonusId = null, batchId = null }) => {
    if (!selectedClient || (!bonusId && !batchId)) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const res = await fetch(bonusesApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_bonus",
          clientId: String(clientId || ""),
          clientName: selectedClient.clientName,
          ...(bonusId ? { bonusId } : {}),
          ...(batchId ? { batchId } : {}),
        }),
      });
      const d = await res.json();
      if (!res.ok || !d.success) {
        throw new Error(d.error || "Failed to remove bonus.");
      }
      setConfirmDeleteBatchId(null);
      await fetchBonusData(targetMonthKey);
      onSaved?.(d.message || "One-off bonus removed.");
    } catch (err) {
      setErrorMsg(safeErr(err?.message || "Failed to remove bonus."));
    } finally {
      setSaving(false);
    }
  };

  const filteredBatches = useMemo(() => {
    if (existingScope === "all") return batches;
    return batches.filter((b) => b.periodYm === targetMonthKey);
  }, [batches, existingScope, targetMonthKey]);

  const monthForecastBonusCount = useMemo(
    () => bonuses.filter((b) => b.status === "forecast" && (!targetMonthKey || b.periodYm === targetMonthKey)).length,
    [bonuses, targetMonthKey]
  );

  if (!isOpen) return null;

  const numericColumns = (tableMeta?.columns || []).filter(
    (c) => c.colIdx !== tableMeta?.nameColIdx && c.numCount > 0
  );

  return (
    <div
      style={{
        position: "fixed",
        overscrollBehavior: "contain",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        zIndex: 1100,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
      onClick={() => {
        if (!saving && !extracting) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(1040px, 96vw)",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          background: "#ffffff",
          borderRadius: "12px",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.28)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #e2e8f0",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            background: "#f8fafc",
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0f172a" }}>
              One-off bonuses — {selectedClient?.clientName || "Client"}
            </h2>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              Added directly to employee forecast pay for the selected month (pensionable, separate from profit share).
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "8px", padding: "3px" }}>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("add");
                  setErrorMsg("");
                }}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: activeTab === "add" ? "#ffffff" : "transparent",
                  color: activeTab === "add" ? "#0f172a" : "#475569",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  boxShadow: activeTab === "add" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                Add or import bonuses
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("existing");
                  setErrorMsg("");
                  fetchBonusData(targetMonthKey);
                }}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: activeTab === "existing" ? "#ffffff" : "transparent",
                  color: activeTab === "existing" ? "#0f172a" : "#475569",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  boxShadow: activeTab === "existing" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                <span>Existing bonuses</span>
                {bonuses.length > 0 && (
                  <span
                    style={{
                      background: "#059669",
                      color: "#ffffff",
                      borderRadius: "999px",
                      padding: "0 6px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 700,
                    }}
                  >
                    {bonuses.length}
                  </span>
                )}
              </button>
              {hasBudget && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab("pull_budget");
                  setErrorMsg("");
                  loadPullBudgetPreview("");
                }}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: activeTab === "pull_budget" ? "#ffffff" : "transparent",
                  color: activeTab === "pull_budget" ? "#0f172a" : "#475569",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  boxShadow: activeTab === "pull_budget" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                Pull from budget
              </button>
              )}
            </div>

            <button
              type="button"
              disabled={saving || extracting}
              onClick={onClose}
              style={{
                background: "none",
                border: "none",
                fontSize: "var(--pma-text-xl, 18px)",
                color: "#64748b",
                cursor: saving || extracting ? "not-allowed" : "pointer",
                padding: "4px 6px",
              }}
              aria-label="Close one-off bonuses modal"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ padding: "18px 20px", overflowY: "auto", flex: 1 }}>
          {!schemaReady && (
            <div
              style={{
                padding: "10px 12px",
                marginBottom: "14px",
                borderRadius: "8px",
                background: "#fffbeb",
                border: "1px solid #fde68a",
                color: "#92400e",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              Database migration 0052 has not been applied yet. You can preview parsing and calculations, and saving will become active once migration 0052 is executed.
            </div>
          )}

          {errorMsg && (
            <div
              style={{
                padding: "10px 12px",
                marginBottom: "14px",
                borderRadius: "8px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#991b1b",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {errorMsg}
            </div>
          )}

          {infoMsg && (
            <div
              style={{
                padding: "10px 12px",
                marginBottom: "14px",
                borderRadius: "8px",
                background: "#ecfdf5",
                border: "1px solid #a7f3d0",
                color: "#065f46",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {infoMsg}
            </div>
          )}

          {activeTab === "add" ? (
            <>
              {/* Target Month + Bonus Label + Input Mode */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "210px 1fr auto",
                  gap: "12px",
                  alignItems: "end",
                  marginBottom: "14px",
                }}
              >
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Pay month
                  </label>
                  <select
                    value={targetMonthKey}
                    onChange={(e) => handleMonthChange(e.target.value)}
                    disabled={saving || extracting}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-input, 13px)",
                      fontWeight: 600,
                      color: "#0f172a",
                      background: "#ffffff",
                    }}
                  >
                    {selectableMonths.map((m) => (
                      <option key={m.isoMonth} value={m.isoMonth}>
                        {m.label} ({m.isoMonth}){m.isActualMonth ? " — Actuals" : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Bonus label (optional)
                  </label>
                  <input
                    type="text"
                    value={bonusLabel}
                    onChange={(e) => setBonusLabel(e.target.value)}
                    placeholder="e.g. December overtime or Christmas bonus"
                    maxLength={140}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-input, 13px)",
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div style={{ display: "inline-flex", background: "#f1f5f9", borderRadius: "8px", padding: "3px", border: "1px solid #e2e8f0" }}>
                  <button
                    type="button"
                    onClick={() => setInputMode("import")}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: inputMode === "import" ? "#0047AB" : "transparent",
                      color: inputMode === "import" ? "#ffffff" : "#475569",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Paste or upload
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode("manual")}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: inputMode === "manual" ? "#0047AB" : "transparent",
                      color: inputMode === "manual" ? "#ffffff" : "#475569",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Manual entry
                  </button>
                </div>
              </div>

              {selectedMonthMeta?.isActualMonth && (
                <div
                  style={{
                    padding: "9px 12px",
                    marginBottom: "14px",
                    borderRadius: "8px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#92400e",
                    fontSize: "var(--pma-text-sm, 12px)",
                  }}
                >
                  Actual payroll is already recorded for {selectedMonthMeta.label}. Employees with actuals in this month will be locked and skipped.
                </div>
              )}

              {loadingList && !previewContext ? (
                <div style={{ padding: "40px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  <Spinner size={18} color="#0047AB" /> Loading employee roster...
                </div>
              ) : inputMode === "import" ? (
                <>
                  {/* Paste or Upload Input Zone */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 270px",
                      gap: "12px",
                      marginBottom: "14px",
                    }}
                  >
                    <div>
                      <textarea
                        value={pasteText}
                        onChange={(e) => handlePasteTextChange(e.target.value)}
                        placeholder="Paste a table from Excel/email, paste email text, or press Ctrl+V anywhere to paste a screenshot image..."
                        rows={4}
                        style={{
                          width: "100%",
                          padding: "10px 12px",
                          borderRadius: "8px",
                          border: "1px solid #cbd5e1",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontFamily: "inherit",
                          color: "#0f172a",
                          resize: "vertical",
                          boxSizing: "border-box",
                        }}
                      />
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "6px", gap: "8px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                          Tables parse instantly. Screenshots, PDFs, and unstructured email text use AI extraction.
                        </span>
                        {pasteText.trim() && !tableMeta?.isTabular && (
                          <button
                            type="button"
                            disabled={extracting || saving}
                            onClick={() => runAiExtraction({ inputType: "text", rawText: pasteText })}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "1px solid #4338ca",
                              background: "#eef2ff",
                              color: "#312e81",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: extracting ? "not-allowed" : "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                          >
                            {extracting && <Spinner size={12} color="#312e81" />}
                            <span>Extract with AI</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(true);
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        const f = e.dataTransfer?.files?.[0];
                        if (f) handleFileInput(f);
                      }}
                      onClick={() => fileInputRef.current?.click()}
                      style={{
                        border: `1.5px dashed ${dragOver ? "#0047AB" : "#94a3b8"}`,
                        background: dragOver ? "#eff6ff" : "#f8fafc",
                        borderRadius: "8px",
                        padding: "12px",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        textAlign: "center",
                        cursor: "pointer",
                        minHeight: "100px",
                      }}
                    >
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.csv,.xlsx,.xls,image/*,application/pdf"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = "";
                          if (f) handleFileInput(f);
                        }}
                      />
                      {extracting ? (
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "6px", color: "#0047AB", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600 }}>
                          <Spinner size={18} color="#0047AB" />
                          <span>Extracting employee bonuses...</span>
                        </div>
                      ) : pastedImagePreview ? (
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" }}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={pastedImagePreview}
                            alt="Uploaded bonus source"
                            style={{ maxHeight: "72px", maxWidth: "100%", borderRadius: "4px", border: "1px solid #cbd5e1" }}
                          />
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>Click or drop another image/file</span>
                        </div>
                      ) : (
                        <>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#1e293b" }}>
                            Drop file or click to browse
                          </div>
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "4px" }}>
                            Screenshot (PNG/JPG), PDF, CSV, or Excel
                          </div>
                          {workbookFileName && (
                            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0047AB", marginTop: "4px", fontWeight: 600 }}>
                              {workbookFileName}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {/* Multi-worksheet or Multi-numeric-column Controls */}
                  {(workbookSheets.length > 1 || numericColumns.length > 1) && (
                    <div
                      style={{
                        display: "flex",
                        gap: "16px",
                        alignItems: "center",
                        flexWrap: "wrap",
                        padding: "8px 12px",
                        marginBottom: "12px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      {workbookSheets.length > 1 && (
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "#334155" }}>
                          <span>{isSysAdmin ? "Worksheet:" : "Section:"}</span>
                          <select
                            value={selectedWorkbookSheet}
                            onChange={(e) => handleWorkbookSheetChange(e.target.value)}
                            style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                          >
                            {workbookSheets.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {numericColumns.length > 1 && (
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "#334155" }}>
                          <span>Amount column:</span>
                          <select
                            value={tableMeta?.selectedAmountColIdx ?? ""}
                            onChange={(e) => handleAmountColumnSwitch(e.target.value)}
                            style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                          >
                            {numericColumns.map((c) => (
                              <option key={c.colIdx} value={c.colIdx}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  )}

                  {/* Review & Confirm Table */}
                  {reviewRows.length > 0 && (
                    <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                      <div
                        style={{
                          padding: "8px 12px",
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                          Review &amp; confirm ({reviewRows.length} extracted)
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                          Zero amounts are skipped automatically. Employer cost includes ER NI and ER pension.
                        </span>
                      </div>
                      <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ overflowX: "auto", maxHeight: "340px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                          <thead>
                            <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", textAlign: "left" }}>
                              <th style={{ padding: "7px 8px", width: "32px", textAlign: "center" }}>Include</th>
                              <th style={{ padding: "7px 8px" }}>Source name</th>
                              <th style={{ padding: "7px 8px", minWidth: "200px" }}>Matched employee</th>
                              <th style={{ padding: "7px 8px", textAlign: "right" }}>Base forecast</th>
                              <th style={{ padding: "7px 8px", textAlign: "right", width: "110px" }}>Bonus ({resolvedCurrencySym})</th>
                              <th style={{ padding: "7px 8px", minWidth: "130px" }}>Note</th>
                              <th style={{ padding: "7px 8px", textAlign: "right" }}>Employer cost impact</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {reviewRows.map((row) => {
                              const needsMatch = row.amount > 0 && !row.matchedEmployeeId;
                              return (
                                <tr
                                  key={row.rowKey}
                                  style={{
                                    borderBottom: "1px solid #f1f5f9",
                                    background: needsMatch ? "#fffbeb" : row.included ? "#ffffff" : "#f8fafc",
                                    opacity: row.rowStatus === "zero_skipped" ? 0.65 : 1,
                                  }}
                                >
                                  <td style={{ padding: "6px 8px", textAlign: "center" }}>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(row.included)}
                                      disabled={row.amount <= 0 || !row.matchedEmployeeId || row.hasActualInMonth}
                                      onChange={(e) => updateReviewRow(row.rowKey, { included: e.target.checked })}
                                    />
                                  </td>
                                  <td style={{ padding: "6px 8px", fontWeight: 600, color: "#1e293b" }}>
                                    {row.rawName || "-"}
                                  </td>
                                  <td style={{ padding: "6px 8px" }}>
                                    <select
                                      value={row.matchedEmployeeId || ""}
                                      onChange={(e) => updateReviewRow(row.rowKey, { matchedEmployeeId: e.target.value })}
                                      style={{
                                        width: "100%",
                                        padding: "4px 6px",
                                        borderRadius: "5px",
                                        border: `1px solid ${needsMatch ? "#f59e0b" : "#cbd5e1"}`,
                                        fontSize: "var(--pma-text-sm, 12px)",
                                        background: "#ffffff",
                                      }}
                                    >
                                      <option value="">-- Select employee --</option>
                                      {(previewContext?.employees || []).map((emp) => (
                                        <option key={emp.id} value={emp.id}>
                                          {emp.name}
                                          {emp.hasActualInMonth ? " (Actuals locked)" : emp.isInactiveInMonth ? " (Inactive)" : ""}
                                        </option>
                                      ))}
                                    </select>
                                    {row.manuallyMatched && row.rawName && row.matchedEmployeeId && (
                                      <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", marginTop: "3px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", cursor: "pointer" }}>
                                        <input
                                          type="checkbox"
                                          checked={Boolean(row.rememberAlias)}
                                          onChange={(e) => updateReviewRow(row.rowKey, { rememberAlias: e.target.checked })}
                                        />
                                        <span>Remember alias for &ldquo;{row.rawName}&rdquo;</span>
                                      </label>
                                    )}
                                  </td>
                                  <td style={{ padding: "6px 8px", textAlign: "right", color: "#475569", whiteSpace: "nowrap" }}>
                                    {row.matchedEmployeeId ? fmtMoney2(row.baseSalary, resolvedCurrencySym) : "-"}
                                  </td>
                                  <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                    <input
                                      type="text"
                                      value={row.amountInput}
                                      onChange={(e) => updateReviewRow(row.rowKey, { amountInput: e.target.value })}
                                      style={{
                                        width: "92px",
                                        textAlign: "right",
                                        padding: "4px 6px",
                                        borderRadius: "5px",
                                        border: "1px solid #cbd5e1",
                                        fontSize: "var(--pma-text-sm, 12px)",
                                        fontWeight: 600,
                                      }}
                                    />
                                  </td>
                                  <td style={{ padding: "6px 8px" }}>
                                    <input
                                      type="text"
                                      value={row.note}
                                      onChange={(e) => updateReviewRow(row.rowKey, { note: e.target.value })}
                                      placeholder="Optional note"
                                      maxLength={300}
                                      style={{
                                        width: "100%",
                                        padding: "4px 6px",
                                        borderRadius: "5px",
                                        border: "1px solid #cbd5e1",
                                        fontSize: "var(--pma-text-sm, 12px)",
                                        boxSizing: "border-box",
                                      }}
                                    />
                                  </td>
                                  <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                                    {row.taxImpact && row.amount > 0 ? `+${fmtMoney2(row.taxImpact.deltaEmployerCost, resolvedCurrencySym)}` : "-"}
                                  </td>
                                  <td style={{ padding: "6px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                                    {row.rowStatus === "ready" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#dcfce7", color: "#166534" }}>
                                        Ready
                                      </span>
                                    )}
                                    {row.rowStatus === "zero_skipped" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#f1f5f9", color: "#64748b" }}>
                                        Zero — skipped
                                      </span>
                                    )}
                                    {row.rowStatus === "actuals_locked" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#fee2e2", color: "#991b1b" }}>
                                        Actuals locked
                                      </span>
                                    )}
                                    {row.rowStatus === "inactive_warning" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#fef3c7", color: "#92400e" }}>
                                        Outside dates
                                      </span>
                                    )}
                                    {row.rowStatus === "ambiguous" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#fef3c7", color: "#92400e" }}>
                                        Ambiguous
                                      </span>
                                    )}
                                    {row.rowStatus === "unmatched" && (
                                      <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#fef3c7", color: "#92400e" }}>
                                        Unmatched
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* Manual Entry Grid */
                <div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      flexWrap: "wrap",
                      padding: "8px 12px",
                      marginBottom: "12px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                    }}
                  >
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12px)" }}>
                      <span style={{ fontWeight: 600, color: "#334155" }}>Apply to all active:</span>
                      <select
                        value={bulkHelperType}
                        onChange={(e) => setBulkHelperType(e.target.value)}
                        style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        <option value="flat">Flat amount ({resolvedCurrencySym})</option>
                        <option value="pct">% of monthly salary</option>
                      </select>
                      <input
                        type="text"
                        value={bulkHelperVal}
                        onChange={(e) => setBulkHelperVal(e.target.value)}
                        placeholder={bulkHelperType === "pct" ? "e.g. 10" : "e.g. 500"}
                        style={{ width: "90px", padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      />
                      <button
                        type="button"
                        onClick={handleApplyBulkHelper}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#0f172a",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Apply
                      </button>
                    </div>

                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={showInactiveManual}
                        onChange={(e) => setShowInactiveManual(e.target.checked)}
                      />
                      <span>Show inactive employees</span>
                    </label>
                  </div>

                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                    <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ overflowX: "auto", maxHeight: "340px", overflowY: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                        <thead>
                          <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", textAlign: "left" }}>
                            <th style={{ padding: "7px 10px" }}>Employee</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Base forecast</th>
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Existing bonuses</th>
                            <th style={{ padding: "7px 8px", textAlign: "right", width: "120px" }}>New bonus ({resolvedCurrencySym})</th>
                            <th style={{ padding: "7px 8px" }}>Note</th>
                            <th style={{ padding: "7px 10px", textAlign: "right" }}>Employer cost impact</th>
                          </tr>
                        </thead>
                        <tbody>
                          {manualEmployeeRows.map((emp) => (
                            <tr key={emp.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 10px", fontWeight: 600, color: "#1e293b" }}>
                                {emp.name}
                                {emp.hasActualInMonth && (
                                  <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#991b1b", fontWeight: 700 }}>
                                    (Actuals locked)
                                  </span>
                                )}
                                {!emp.hasActualInMonth && emp.isInactiveInMonth && (
                                  <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#92400e", fontWeight: 700 }}>
                                    (Outside dates)
                                  </span>
                                )}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right", color: "#475569" }}>
                                {fmtMoney2(emp.baseSalary, resolvedCurrencySym)}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right", color: "#065f46" }}>
                                {emp.existingBonusAmount > 0 ? fmtMoney2(emp.existingBonusAmount, resolvedCurrencySym) : "-"}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="text"
                                  disabled={emp.hasActualInMonth}
                                  value={emp.amountStr}
                                  onChange={(e) =>
                                    setManualRows((prev) => ({
                                      ...prev,
                                      [emp.id]: { amountStr: e.target.value, note: prev[emp.id]?.note || "" },
                                    }))
                                  }
                                  placeholder="0.00"
                                  style={{
                                    width: "96px",
                                    textAlign: "right",
                                    padding: "4px 6px",
                                    borderRadius: "5px",
                                    border: "1px solid #cbd5e1",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: 600,
                                  }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <input
                                  type="text"
                                  disabled={emp.hasActualInMonth}
                                  value={emp.note}
                                  onChange={(e) =>
                                    setManualRows((prev) => ({
                                      ...prev,
                                      [emp.id]: { amountStr: prev[emp.id]?.amountStr || "", note: e.target.value },
                                    }))
                                  }
                                  placeholder="Optional note"
                                  maxLength={300}
                                  style={{
                                    width: "100%",
                                    padding: "4px 6px",
                                    borderRadius: "5px",
                                    border: "1px solid #cbd5e1",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    boxSizing: "border-box",
                                  }}
                                />
                              </td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 600, color: "#0f172a" }}>
                                {emp.taxImpact && emp.amount > 0 ? `+${fmtMoney2(emp.taxImpact.deltaEmployerCost, resolvedCurrencySym)}` : "-"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </>
          ) : activeTab === "existing" ? (
            /* Existing Bonuses Tab */
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", gap: "10px", flexWrap: "wrap" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                  <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#475569" }}>Filter:</span>
                  <select
                    value={existingScope}
                    onChange={(e) => setExistingScope(e.target.value)}
                    style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600 }}
                  >
                    <option value="month">
                      {selectedMonthMeta?.label || targetMonthKey || "Selected month"} ({monthForecastBonusCount} forecast)
                    </option>
                    <option value="all">All months ({bonuses.length})</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab("add")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #0047AB",
                    background: "#eff6ff",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  + Add one-off bonuses
                </button>
              </div>

              {loadingList ? (
                <div style={{ padding: "32px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  <Spinner size={18} color="#0047AB" /> Loading bonuses...
                </div>
              ) : filteredBatches.length === 0 ? (
                <div style={{ padding: "36px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", border: "1px dashed #cbd5e1", borderRadius: "8px" }}>
                  No one-off bonuses recorded for {existingScope === "all" ? "this client" : selectedMonthMeta?.label || targetMonthKey}.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                  {filteredBatches.map((batch) => (
                    <div key={batch.key} style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                      <div
                        style={{
                          padding: "10px 12px",
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: "10px",
                          flexWrap: "wrap",
                        }}
                      >
                        <div>
                          <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                            {batch.label || "One-off bonus batch"} · {batch.periodYm}
                          </span>
                          <span style={{ marginLeft: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#065f46", fontWeight: 700 }}>
                            {fmtMoney2(batch.totalAmount, resolvedCurrencySym)} across {batch.count} {batch.count === 1 ? "employee" : "employees"}
                          </span>
                          {batch.createdBy && (
                            <span style={{ marginLeft: "8px", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                              Added by {batch.createdBy}
                            </span>
                          )}
                        </div>
                        {batch.batchId && batch.forecastCount > 0 && (
                          confirmDeleteBatchId === batch.batchId ? (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#991b1b", fontWeight: 600 }}>Remove all {batch.forecastCount}?</span>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => handleDeleteBonusOrBatch({ batchId: batch.batchId })}
                                style={{ padding: "4px 8px", borderRadius: "5px", border: "none", background: "#dc2626", color: "#fff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => setConfirmDeleteBatchId(null)}
                                style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => setConfirmDeleteBatchId(batch.batchId)}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "5px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                color: "#991b1b",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Remove batch
                            </button>
                          )
                        )}
                      </div>

                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                        <tbody>
                          {batch.items.map((item) => {
                            const isEditing = editingBonusId === item.id;
                            const isSettled = item.status === "settled";
                            return (
                              <tr key={item.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "7px 12px", fontWeight: 600, color: "#1e293b", width: "190px" }}>
                                  {item.employeeName}
                                </td>
                                <td style={{ padding: "7px 8px", width: "120px", textAlign: "right", fontWeight: 600 }}>
                                  {isEditing ? (
                                    <input
                                      type="text"
                                      value={editDraft.amount}
                                      onChange={(e) => setEditDraft({ ...editDraft, amount: e.target.value })}
                                      style={{ width: "90px", textAlign: "right", padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                                    />
                                  ) : (
                                    fmtMoney2(item.amount, resolvedCurrencySym)
                                  )}
                                </td>
                                <td style={{ padding: "7px 8px", color: "#475569" }}>
                                  {isEditing ? (
                                    <div style={{ display: "flex", gap: "6px" }}>
                                      <input
                                        type="text"
                                        value={editDraft.label}
                                        onChange={(e) => setEditDraft({ ...editDraft, label: e.target.value })}
                                        placeholder="Label"
                                        style={{ flex: 1, padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                                      />
                                      <input
                                        type="text"
                                        value={editDraft.note}
                                        onChange={(e) => setEditDraft({ ...editDraft, note: e.target.value })}
                                        placeholder="Note"
                                        style={{ flex: 1, padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                                      />
                                    </div>
                                  ) : (
                                    <span>{item.note || item.label || "-"}</span>
                                  )}
                                </td>
                                <td style={{ padding: "7px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                                  {isSettled ? (
                                    <span style={{ padding: "2px 7px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#dcfce7", color: "#166534" }}>
                                      Settled in actuals
                                    </span>
                                  ) : isEditing ? (
                                    <div style={{ display: "inline-flex", gap: "6px" }}>
                                      <button
                                        type="button"
                                        disabled={saving}
                                        onClick={() => handleSaveSingleEdit(item.id)}
                                        style={{ padding: "3px 9px", borderRadius: "4px", border: "none", background: "#0047AB", color: "#fff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                                      >
                                        Save
                                      </button>
                                      <button
                                        type="button"
                                        disabled={saving}
                                        onClick={() => setEditingBonusId(null)}
                                        style={{ padding: "3px 9px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#fff", color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  ) : (
                                    <div style={{ display: "inline-flex", gap: "6px" }}>
                                      <button
                                        type="button"
                                        disabled={saving}
                                        onClick={() => {
                                          setEditingBonusId(item.id);
                                          setEditDraft({
                                            amount: String(item.amount),
                                            label: item.label || "",
                                            note: item.note || "",
                                          });
                                        }}
                                        style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#fff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                                      >
                                        Edit
                                      </button>
                                      <button
                                        type="button"
                                        disabled={saving}
                                        onClick={() => handleDeleteBonusOrBatch({ bonusId: item.id })}
                                        style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #fecaca", background: "#fef2f2", color: "#991b1b", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                                      >
                                        Remove
                                      </button>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {activeTab === "pull_budget" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", background: "#f8fafc", padding: "10px 14px", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155" }}>
                  Select planned bonuses from the client&apos;s budget to copy into live salary forecasts.
                </div>
                {pullBudFys.length > 0 && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", fontWeight: 600 }}>Budget FY:</span>
                    <select
                      value={pullBudSelectedFyYm}
                      disabled={pullBudApplying}
                      onChange={(e) => loadPullBudgetPreview(e.target.value)}
                      style={{
                        padding: "5px 8px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        background: "#ffffff",
                      }}
                    >
                      {pullBudFys.map((f) => (
                        <option key={f.fyStartYm} value={f.fyStartYm}>
                          {f.label} ({f.fyStartYm})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {pullBudLoading ? (
                <div style={{ padding: "28px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px" }}>
                  <Spinner size={15} color="#059669" />
                  <span>Checking budget planned bonuses...</span>
                </div>
              ) : pullBudItems.length === 0 ? (
                <div style={{ padding: "28px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", background: "#f8fafc", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                  No enabled planned bonuses found in the selected budget year.
                </div>
              ) : (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                        <th style={{ padding: "8px 10px", width: "36px" }}></th>
                        <th style={{ padding: "8px 10px" }}>Month</th>
                        <th style={{ padding: "8px 10px" }}>Budget employee</th>
                        <th style={{ padding: "8px 10px" }}>Matched live employee</th>
                        <th style={{ padding: "8px 10px", textAlign: "right" }}>Amount</th>
                        <th style={{ padding: "8px 10px" }}>Label</th>
                        <th style={{ padding: "8px 10px" }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pullBudItems.map((it) => {
                        const disabled = !it.matchedEmployeeId || it.hasActualInMonth || it.alreadyExists;
                        const checked = !disabled && pullBudSelectedIds.has(it.id);
                        return (
                          <tr key={it.id} style={{ borderBottom: "1px solid #f1f5f9", background: disabled ? "#f8fafc" : "#ffffff" }}>
                            <td style={{ padding: "8px 10px", textAlign: "center" }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled || pullBudApplying}
                                onChange={(e) =>
                                  setPullBudSelectedIds((prev) => {
                                    const next = new Set(prev);
                                    if (e.target.checked) next.add(it.id);
                                    else next.delete(it.id);
                                    return next;
                                  })
                                }
                              />
                            </td>
                            <td style={{ padding: "8px 10px", color: "#334155", whiteSpace: "nowrap" }}>{it.monthLabel || it.periodYm}</td>
                            <td style={{ padding: "8px 10px", fontWeight: 600, color: "#1e293b" }}>{it.budgetEmployeeName}</td>
                            <td style={{ padding: "8px 10px", color: it.matchedEmployeeId ? "#0f766e" : "#b91c1c" }}>
                              {it.matchedEmployeeName || "No match"}
                            </td>
                            <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                              {fmtMoney2(it.amount, resolvedCurrencySym)}
                            </td>
                            <td style={{ padding: "8px 10px", color: "#64748b" }}>{it.label || "—"}</td>
                            <td style={{ padding: "8px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                              {!it.matchedEmployeeId ? (
                                <span style={{ color: "#b91c1c", fontWeight: 600 }}>Unmatched</span>
                              ) : it.hasActualInMonth ? (
                                <span style={{ color: "#9a3412", fontWeight: 600 }}>Actuals recorded</span>
                              ) : it.alreadyExists ? (
                                <span style={{ color: "#475569", fontWeight: 600 }}>Already added</span>
                              ) : (
                                <span style={{ color: "#059669", fontWeight: 600 }}>Ready</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          {activeTab === "add" ? (
            <>
              <div style={{ display: "flex", gap: "16px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", flexWrap: "wrap", alignItems: "center" }}>
                <span>
                  Selected: <strong>{activeCommitSummary.count}</strong>
                </span>
                <span>
                  Gross bonuses: <strong>{fmtMoney2(activeCommitSummary.totalBonus, resolvedCurrencySym)}</strong>
                </span>
                <span>
                  Employer NI &amp; pension: <strong>{fmtMoney2(activeCommitSummary.extraOnCosts, resolvedCurrencySym)}</strong>
                </span>
                <span>
                  Total staff cost impact:{" "}
                  <strong style={{ color: "#065f46" }}>
                    {fmtMoney2(activeCommitSummary.totalErCost, resolvedCurrencySym)}
                  </strong>
                </span>
              </div>

              <div style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
                {hasBudget && budgetFyContext?.matchingFy && !budgetFyContext.matchingFy.locked && !budgetFyContext.matchingFy.liveSyncEnabled && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={alsoApplyToBudget}
                      disabled={saving || extracting}
                      onChange={(e) => setAlsoApplyToBudget(e.target.checked)}
                    />
                    <span>Also apply to {budgetFyContext.matchingFy.label} budget</span>
                  </label>
                )}
                {hasBudget && budgetFyContext?.matchingFy?.liveSyncEnabled && !budgetFyContext.matchingFy.locked && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f766e", background: "#f0fdfa", border: "1px solid #99f6e4", padding: "3px 8px", borderRadius: "999px", fontWeight: 600 }}>
                    Auto-syncs to {budgetFyContext.matchingFy.label} budget
                  </span>
                )}
                {hasBudget && budgetFyContext?.matchingFy?.locked && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", background: "#f1f5f9", border: "1px solid #cbd5e1", padding: "3px 8px", borderRadius: "999px", fontWeight: 600 }}>
                    {budgetFyContext.matchingFy.label} budget is locked
                  </span>
                )}
                <button
                  type="button"
                  disabled={saving || extracting}
                  onClick={onClose}
                  style={{
                    padding: "8px 14px",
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
                  disabled={saving || extracting || !schemaReady || activeCommitSummary.count === 0}
                  onClick={handleSaveBatch}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background:
                      saving || extracting || !schemaReady || activeCommitSummary.count === 0
                        ? "#94a3b8"
                        : "#059669",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor:
                      saving || extracting || !schemaReady || activeCommitSummary.count === 0
                        ? "not-allowed"
                        : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving && <Spinner size={13} color="#ffffff" />}
                  <span>Add bonuses to forecast</span>
                </button>
              </div>
            </>
          ) : activeTab === "pull_budget" ? (
            <>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                Applies selected planned bonuses into live forecast payroll (skips employees with actuals recorded).
              </span>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  disabled={pullBudApplying}
                  onClick={onClose}
                  style={{
                    padding: "8px 14px",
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
                  disabled={pullBudLoading || pullBudApplying || pullBudSelectedIds.size === 0}
                  onClick={handleApplyPullFromBudget}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background:
                      pullBudLoading || pullBudApplying || pullBudSelectedIds.size === 0
                        ? "#94a3b8"
                        : "#059669",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor:
                      pullBudLoading || pullBudApplying || pullBudSelectedIds.size === 0
                        ? "not-allowed"
                        : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {pullBudApplying && <Spinner size={13} color="#ffffff" />}
                  <span>Apply selected bonuses</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                Settled bonuses are locked once payroll actuals are recorded for that month.
              </span>
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                style={{
                  padding: "8px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Close
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
