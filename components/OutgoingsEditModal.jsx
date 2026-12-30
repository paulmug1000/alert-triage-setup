import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import Spinner from "./Spinner";
import { ExpenseDetailsContent } from "./ExpenseDetailsModal";
import { useAuth } from "../hooks/useAuth";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { formatMoney } from "../utils/formatMoney";
import { isPlaceholderExpense, toSheetDateFormat, toInputDateFormat, isValidCalendarIsoDate, MIN_INPUT_DATE, MAX_INPUT_DATE } from "../utils/helpers";

const STATUS_COLOURS = {
  "Paid": { bg: "#e8f5e9", border: "#4caf50", text: "#2e7d32" },
  "Received": { bg: "#e3f2fd", border: "#2196f3", text: "#1565c0" },
  "Part-paid (paid)": { bg: "#fef3c7", border: "#f59e0b", text: "#92400e" },
  "Part-paid (balance)": { bg: "#fef3c7", border: "#f59e0b", text: "#92400e" },
  "Draft": { bg: "#fff8e1", border: "#ffc107", text: "#e65100" },
  "": { bg: "#f5f5f5", border: "#bdbdbd", text: "#616161" },
};
const getStatusColour = (s) => {
  if (!s) return STATUS_COLOURS[""];
  if (STATUS_COLOURS[s]) return STATUS_COLOURS[s];
  const lower = String(s).toLowerCase();
  if (lower.includes("balance")) return STATUS_COLOURS["Part-paid (balance)"];
  if (lower.includes("part-paid") || lower.includes("part paid")) return STATUS_COLOURS["Part-paid (paid)"];
  if (lower === "paid") return STATUS_COLOURS["Paid"];
  if (lower === "received") return STATUS_COLOURS["Received"];
  if (lower === "draft") return STATUS_COLOURS["Draft"];
  return STATUS_COLOURS[""];
};

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const fmtMonthLabel = (labelOrIso) => {
  if (!labelOrIso) return "";
  const isoMatch = String(labelOrIso).match(/^(\d{4})-(\d{2})/);
  if (isoMatch) {
    const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, 1);
    return d.toLocaleString("en-GB", { month: "short", year: "2-digit" });
  }
  return String(labelOrIso).slice(0, 7);
};

function getMonthDetails(monthObj, monthLabel) {
  if (monthObj?.isoMonth) {
    const match = String(monthObj.isoMonth).match(/^(\d{4})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const monthIdx = parseInt(match[2], 10) - 1;
      const dateStr = `${MONTH_NAMES[monthIdx]}-${String(year).slice(-2)}`;
      return { baseDate: new Date(year, monthIdx, 1), dateStr };
    }
  }
  if (monthObj?.dateObj) {
    const d = new Date(monthObj.dateObj);
    if (!isNaN(d.getTime())) {
      const dateStr = `${MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
      return { baseDate: new Date(d.getFullYear(), d.getMonth(), 1), dateStr };
    }
  }
  if (monthLabel) {
    const isoMatch = String(monthLabel).match(/^(\d{4})-(\d{2})/);
    if (isoMatch) {
      const year = parseInt(isoMatch[1], 10);
      const monthIdx = parseInt(isoMatch[2], 10) - 1;
      const dateStr = `${MONTH_NAMES[monthIdx]}-${String(year).slice(-2)}`;
      return { baseDate: new Date(year, monthIdx, 1), dateStr };
    }
    const txtMatch = String(monthLabel).match(/([a-zA-Z]{3})[- ]?(\d{2,4})/);
    if (txtMatch) {
      const mIdx = MONTH_NAMES.findIndex(m => m.toLowerCase() === txtMatch[1].toLowerCase());
      let yr = parseInt(txtMatch[2], 10);
      if (yr < 100) yr += 2000;
      if (mIdx !== -1) {
        const dateStr = `${MONTH_NAMES[mIdx]}-${String(yr).slice(-2)}`;
        return { baseDate: new Date(yr, mIdx, 1), dateStr };
      }
    }
  }
  const now = new Date();
  const dateStr = `${MONTH_NAMES[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
  return { baseDate: new Date(now.getFullYear(), now.getMonth(), 1), dateStr };
}

function computeTargetDate(baseDate, timingStr, dayOfMonth) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(timingStr || "").trim().toLowerCase().includes("next")) {
    d.setMonth(d.getMonth() + 1);
  }
  d.setDate(dayOfMonth);
  return `${d.getDate()}-${MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function generatePlaceholderId(contractorName, dateStr) {
  const cleanName = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `PLACE-EXP-${dateStr || "Entry"}-${shortCode}-${rand}`;
}

function LockIcon({ size = 11, color = "#64748b" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.85 }}>
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

function SyncIcon({ size = 12, color = "#0047AB" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9 }}>
      <polyline points="17 4 21 8 17 12" />
      <path d="M21 8H9a4 4 0 0 0-4 4v1" />
      <polyline points="7 20 3 16 7 12" />
      <path d="M3 16h12a4 4 0 0 0 4-4v-1" />
    </svg>
  );
}

function CalendarIcon({ size = 15, color = "#64748b" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginLeft: "6px" }}>
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function CalendarDatePicker({ value, onChange, placeholder = "Select date" }) {
  const displayVal = value ? toSheetDateFormat(value) : "";
  const isoVal = value ? toInputDateFormat(value) : "";
  const inputRef = useRef(null);

  return (
    <div
      onClick={() => {
        try {
          inputRef.current?.showPicker?.();
        } catch {
          inputRef.current?.focus();
        }
      }}
      style={{
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        width: "100%",
        padding: "7px 10px",
        border: "1px solid #cbd5e1",
        borderRadius: "5px",
        fontSize: "var(--pma-text-base, 13px)",
        backgroundColor: "#ffffff",
        boxSizing: "border-box",
        cursor: "pointer",
        minHeight: "34px",
      }}
    >
      <span style={{ color: displayVal ? "#0f172a" : "#94a3b8", fontWeight: displayVal ? "500" : "400" }}>
        {displayVal || placeholder}
      </span>
      <CalendarIcon size={14} color="#64748b" />
      <input
        ref={inputRef}
        type="date"
        min={MIN_INPUT_DATE}
        max={MAX_INPUT_DATE}
        value={isoVal}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "" && e.target.validity?.badInput) return;
          if (raw && !isValidCalendarIsoDate(raw)) return;
          onChange(raw ? toSheetDateFormat(raw) : "");
        }}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          opacity: 0,
          cursor: "pointer",
        }}
      />
    </div>
  );
}

export default function OutgoingsEditModal({ editCellData, outgoingsData, client, isAdmin = false, updateCell, updateCellsBatch, onReturnToInbox, onClose }) {
  const auth = /** @type {any} */ (useAuth?.() || {});
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const { contractor, colLetter, monthLabel } = editCellData;
  const resolvedClient = client || editCellData?.client || null;
  const appGlobals = useOptionalAppGlobals();
  const resolvedClientName = resolvedClient?.clientName || resolvedClient?.name || outgoingsData?.clientName || "";
  const clientFromMap = resolvedClientName && appGlobals?.allClientsMap
    ? (appGlobals.allClientsMap[resolvedClientName] || Object.values(appGlobals.allClientsMap).find((c) => String(c?.clientName || "").trim().toLowerCase() === String(resolvedClientName).trim().toLowerCase()))
    : null;
  const currencySymbol = resolvedClient?.currencySymbol || outgoingsData?.currencySymbol || clientFromMap?.currencySymbol || "£";
  const thousandsSeparator = resolvedClient?.thousandsSeparator || outgoingsData?.thousandsSeparator || clientFromMap?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  const fmtMoney2 = (val) => formatMoney(Number(val) || 0, 2, currencySymbol, thousandsSeparator);
  const mobileViewport = useMobileVisualViewport(Boolean(true));
  const bodyRef = useRef(null);
  const initialCell = contractor.cells?.[colLetter] || {};
  const initialBlocksList = (initialCell.blocks || []).filter(b => !String(b.appId || "").startsWith("UNRECON-GAP"));
  const initialBlocksCount = initialBlocksList.length;
  const parsedFormattedInitialVal = parseFloat(String(initialCell.value ?? "").replace(/[£$€,\s]/g, ""));
  const initialCellValue =
    typeof initialCell.numericValue === "number" && Number.isFinite(initialCell.numericValue)
      ? Math.round(initialCell.numericValue * 100) / 100
      : (!isNaN(parsedFormattedInitialVal) ? Math.round(parsedFormattedInitialVal * 100) / 100 : 0);
  const hasRawCellValue =
    (typeof initialCell.numericValue === "number" && Number.isFinite(initialCell.numericValue) && Math.abs(initialCell.numericValue) > 0.001) ||
    (String(initialCell.value ?? "").trim() !== "" && !isNaN(parsedFormattedInitialVal));
  const mismatchTolerance = typeof initialCell.numericValue === "number" ? 0.01 : 1.01;
  const [blocks, setBlocks] = useState(initialBlocksList);
  const [topNote, setTopNote] = useState(
    editCellData.topNote ?? contractor.cells?.[colLetter]?.topNote ?? ""
  );
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState("");
  const [splitAmts, setSplitAmts] = useState({});
  const [viewingDetailsBlock, setViewingDetailsBlock] = useState(editCellData?.initialViewingBlock || null);
  const [syncCellToEntries, setSyncCellToEntries] = useState(false);

  useEffect(() => {
    setBlocks(initialBlocksList);
    setTopNote(editCellData.topNote ?? contractor.cells?.[colLetter]?.topNote ?? "");
    setNewAmount("");
    setNewDescription("");
    setNewPayDate(defaultPayDate);
    setShowAddForm(false);
    setAddError("");
    setEditError("");
    setSavedMsg("");
    setSplitAmts({});
    dirtyRef.current = false;
    setViewingDetailsBlock(editCellData?.initialViewingBlock || null);
    setSyncCellToEntries(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editCellData]);

  // Month & Timing Date calculations (matching GAS 7_Cost_Sync.gs)
  const monthObj = outgoingsData?.months?.find(m => m.colLetter === colLetter);
  const { baseDate, dateStr } = getMonthDetails(monthObj, monthLabel);
  const defaultPayDate = computeTargetDate(baseDate, contractor.payTiming, 28);
  const defaultRecDate = computeTargetDate(baseDate, contractor.invTiming, 5);

  // New expense creation fields
  const [newAmount, setNewAmount] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newPayDate, setNewPayDate] = useState(defaultPayDate);
  const [showAddForm, setShowAddForm] = useState(false);
  const [addError, setAddError] = useState("");
  const [editError, setEditError] = useState("");

  // Track whether blocks or note have been modified since last write
  const dirtyRef = useRef(false);

  useModalEscape(true, onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: () =>
      Boolean(
        dirtyRef.current ||
          syncCellToEntries ||
          newAmount.trim() ||
          newDescription.trim() ||
          Object.values(splitAmts || {}).some((v) => String(v || "").trim() !== "")
      ),
    onBeforeEscape: () => {
      if (viewingDetailsBlock) {
        setViewingDetailsBlock(null);
        return true;
      }
      return false;
    },
  });
  const blocksRef = useRef(blocks);
  useEffect(() => { blocksRef.current = blocks; }, [blocks]);

  const updateBlock = (i, field, val) => {
    dirtyRef.current = true;
    setEditError("");
    setBlocks(prev => prev.map((b, idx) => idx === i ? { ...b, [field]: val } : b));
  };
  const removeBlock = (i) => {
    dirtyRef.current = true;
    setEditError("");
    setBlocks(prev => prev.filter((_, idx) => idx !== i));
  };

  const handleAddExpense = () => {
    const amt = parseFloat(newAmount);
    if (isNaN(amt) || amt <= 0) {
      setAddError("Please enter a valid amount greater than 0");
      return;
    }
    const newBlock = {
      appId: generatePlaceholderId(contractor.name, dateStr),
      amount: amt,
      status: "",
      recDate: defaultRecDate,
      payDate: newPayDate || defaultPayDate,
      description: newDescription.trim() || `${contractor.name} expense`,
    };
    dirtyRef.current = true;
    setBlocks(prev => [...prev, newBlock]);
    setNewAmount("");
    setNewDescription("");
    setNewPayDate(defaultPayDate);
    setAddError("");
    if (blocks.length > 0) {
      setShowAddForm(false);
    }
  };

  const save = async () => {
    if (isReadOnly) return;
    let currentBlocks = [...blocksRef.current];
    for (let i = 0; i < currentBlocks.length; i++) {
      const b = currentBlocks[i];
      const stLower = String(b.status || "").trim().toLowerCase();
      const isPaidBlock = stLower === "paid" || stLower.includes("part-paid (paid)");
      const isRealBlock = Boolean(b.appId && !isPlaceholderExpense(b.appId));
      if (!isRealBlock && !isPaidBlock) {
        const parsedAmt = parseFloat(String(b.amount ?? "").replace(/[£$€,\s]/g, ""));
        if (isNaN(parsedAmt) || parsedAmt <= 0) {
          setEditError("Please enter a valid amount greater than 0 for all expenses.");
          return;
        }
        currentBlocks[i] = { ...b, amount: Math.round(parsedAmt * 100) / 100 };
      }
    }

    let hasNewPendingBlock = false;
    if (newAmount.trim() !== "") {
      const pendingAmt = parseFloat(newAmount);
      if (isNaN(pendingAmt) || pendingAmt <= 0) {
        setAddError("Please enter a valid amount greater than 0");
        return;
      }
      const newBlock = {
        appId: generatePlaceholderId(contractor.name, dateStr),
        amount: pendingAmt,
        status: "",
        recDate: defaultRecDate,
        payDate: newPayDate || defaultPayDate,
        description: newDescription.trim() || `${contractor.name} expense`,
      };
      currentBlocks.push(newBlock);
      hasNewPendingBlock = true;
      dirtyRef.current = true;
    }

    const initialNote = editCellData.topNote ?? contractor.cells?.[colLetter]?.topNote ?? "";
    if (topNote !== initialNote) {
      dirtyRef.current = true;
    }

    if (!dirtyRef.current && !syncCellToEntries) { onClose(); return; }
    const isTopNoteOnlyOnValueOnlyCell =
      currentBlocks.length === 0 &&
      initialBlocksCount === 0 &&
      Math.abs(initialCellValue) > 0.001;
    setSaving(true);
    setSavedMsg("");
    setEditError("");
    const ok = await updateCell(
      contractor,
      colLetter,
      isTopNoteOnlyOnValueOnlyCell ? undefined : currentBlocks,
      topNote
    );
    if (ok === false) {
      setSaving(false);
      setEditError("Failed to save changes. Please try again.");
      return;
    }
    if (hasNewPendingBlock) {
      setBlocks(currentBlocks);
      blocksRef.current = currentBlocks;
      setNewAmount("");
      setNewDescription("");
    }
    setSavedMsg("Saved");
    await new Promise(r => setTimeout(r, 600));
    setSaving(false);
    onClose();
  };

  const currentMonthIdx = outgoingsData?.months?.findIndex(m => m.colLetter === colLetter) ?? -1;
  const prevMonth = currentMonthIdx > 0 ? outgoingsData.months[currentMonthIdx - 1] : null;
  const nextMonth = currentMonthIdx >= 0 && currentMonthIdx < (outgoingsData?.months?.length ?? 0) - 1 ? outgoingsData.months[currentMonthIdx + 1] : null;

  const doSplit = async (blockIdx, targetCol, amt) => {
    const b = blocks[blockIdx];
    const curAmt = parseFloat(String(b?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const splitAmt = parseFloat(amt);
    if (!splitAmt || splitAmt <= 0 || splitAmt >= curAmt) return;
    const prevBlocks = blocksRef.current;
    const prevDirty = dirtyRef.current;
    setSaving(true);
    setEditError("");
    try {
      const newSrcAmt = parseFloat((curAmt - splitAmt).toFixed(2));
      const newBlocks = blocks.map((bl, i) => i === blockIdx ? { ...bl, amount: newSrcAmt } : bl);
      blocksRef.current = newBlocks;
      dirtyRef.current = false;
      setBlocks(newBlocks);
      const tb = [...(contractor.cells?.[targetCol]?.blocks || []).filter(bl => !String(bl?.appId || "").startsWith("UNRECON-GAP"))];
      tb.push({ ...b, amount: splitAmt });
      let ok = true;
      if (typeof updateCellsBatch === "function") {
        ok = await updateCellsBatch(contractor, [
          { colLetter, blocks: newBlocks, topNote },
          { colLetter: targetCol, blocks: tb },
        ]);
      } else {
        const ok1 = await updateCell(contractor, colLetter, newBlocks, topNote);
        const ok2 = ok1 !== false ? await updateCell(contractor, targetCol, tb) : false;
        ok = ok1 !== false && ok2 !== false;
      }
      if (ok === false) {
        blocksRef.current = prevBlocks;
        dirtyRef.current = prevDirty;
        setBlocks(prevBlocks);
        setEditError("Failed to save split changes. Please try again.");
      } else {
        setSplitAmts(prev => ({ ...prev, [`${blockIdx}_${targetCol}`]: "" }));
        setSyncCellToEntries(false);
        setSavedMsg("Split saved");
      }
    } finally {
      setSaving(false);
    }
  };

  const doMove = async (blockIdx, targetCol) => {
    if (!targetCol) return;
    const b = blocks[blockIdx];
    if (!b) return;
    const prevBlocks = blocksRef.current;
    const prevDirty = dirtyRef.current;

    setSaving(true);
    setEditError("");
    try {
      const newBlocks = blocks.filter((_, idx) => idx !== blockIdx);
      blocksRef.current = newBlocks;
      dirtyRef.current = false;
      setBlocks(newBlocks);
      const targetBlocks = [
        ...(contractor.cells?.[targetCol]?.blocks || []).filter(bl => !String(bl?.appId || "").startsWith("UNRECON-GAP"))
      ];
      targetBlocks.push({ ...b });

      let ok = true;
      if (typeof updateCellsBatch === "function") {
        ok = await updateCellsBatch(contractor, [
          { colLetter, blocks: newBlocks, topNote },
          { colLetter: targetCol, blocks: targetBlocks },
        ]);
      } else {
        const ok1 = await updateCell(contractor, colLetter, newBlocks, topNote);
        const ok2 = ok1 !== false ? await updateCell(contractor, targetCol, targetBlocks) : false;
        ok = ok1 !== false && ok2 !== false;
      }

      if (ok === false) {
        blocksRef.current = prevBlocks;
        dirtyRef.current = prevDirty;
        setBlocks(prevBlocks);
        setEditError("Failed to move item. Please try again.");
      } else {
        setSyncCellToEntries(false);
        setSavedMsg("Moved");
      }
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={viewingDetailsBlock ? "Expense details" : `Edit ${contractor?.name || "outgoings"}`}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div
        className="outgoings-edit-modal-card"
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : (viewingDetailsBlock ? "min(92vw, 720px)" : "min(92vw, 660px)"),
          maxWidth: mobileViewport ? "100%" : (viewingDetailsBlock ? "720px" : "660px"),
          maxHeight: mobileViewport ? "100%" : "min(85dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
          position: "relative",
        }}
      >
        {saving && (
          <div style={{ position: "absolute", inset: 0, background: "rgba(255,255,255,0.8)", borderRadius: "12px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", zIndex: 10, fontSize: "var(--pma-text-md, 14px)", color: "#0066cc", fontWeight: "600" }}>
            <Spinner size={16} color="#0066cc" /> Saving changes...
          </div>
        )}
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700" }}>
              {viewingDetailsBlock ? "Expense details" : contractor.name}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", marginTop: "2px" }}>
              {viewingDetailsBlock ? `${contractor.name} · ${fmtMonthLabel(monthLabel)}` : fmtMonthLabel(monthLabel)}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {viewingDetailsBlock && (
              <button
                type="button"
                onClick={() => setViewingDetailsBlock(null)}
                style={{
                  padding: "5px 10px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#334155",
                }}
              >
                Back to edit
              </button>
            )}
            <button onClick={onClose} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>
          </div>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            overscrollBehavior: "contain",
          }}
        >
        {viewingDetailsBlock ? (
          <ExpenseDetailsContent
            expenseId={viewingDetailsBlock.appId}
            reference={viewingDetailsBlock.reference || ""}
            description={viewingDetailsBlock.description || ""}
            clientId={resolvedClient?.clientId || ""}
            clientName={resolvedClient?.clientName || resolvedClient?.name || ""}
            fallbackSummary={{
              supplierName: contractor?.name || "",
              description: viewingDetailsBlock.description || "",
              amount: parseFloat(String(viewingDetailsBlock.amount ?? "").replace(/[£$€,\s]/g, "")) || 0,
              date: viewingDetailsBlock.recDate || "",
              datePaid: viewingDetailsBlock.payDate || "",
              status: viewingDetailsBlock.status || "",
            }}
            surface="pma"
            isAdmin={isAdmin}
          />
        ) : (
        <>

        {/* ── SECTION 1: EXPENSES ────────────────────────────────────────── */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
          <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#334155" }}>
            Expenses ({blocks.length})
          </h4>
          {blocks.length > 0 && !showAddForm && (
            <button
              type="button"
              onClick={() => setShowAddForm(true)}
              style={{
                background: "none",
                border: "1px solid #c5cff0",
                borderRadius: "5px",
                padding: "4px 10px",
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: "600",
                color: "#1a56db",
                cursor: "pointer",
              }}
            >
              + Add expense
            </button>
          )}
        </div>

        {blocks.length === 0 && Math.abs(initialCellValue) > 0.001 ? (
          <div style={{ marginBottom: "14px", padding: "12px 14px", background: "#eef2ff", borderRadius: "8px", border: "1px solid #c7d2fe", fontSize: "var(--pma-text-sm, 12px)", color: "#312e81" }}>
            <div style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13px)", marginBottom: "4px" }}>
              Unitemised amount: {fmtMoney2(initialCellValue)}
            </div>
            <div style={{ color: "#3730a3", lineHeight: 1.45, marginBottom: "10px" }}>
              {isAdmin
                ? "This cell currently has a value in Outgoings with no itemised metadata note. Convert it to a placeholder entry to edit or split it, or add expenses below."
                : "This month currently has an unitemised total. Convert it to a placeholder entry to edit or split it, or add expenses below."}
            </div>
            <button
              type="button"
              onClick={() => {
                const phBlock = {
                  appId: generatePlaceholderId(contractor.name, dateStr),
                  amount: initialCellValue,
                  status: "",
                  recDate: defaultRecDate,
                  payDate: defaultPayDate,
                  description: `Placeholder Entry - ${contractor.name || "Contractor"}`,
                };
                dirtyRef.current = true;
                setEditError("");
                setBlocks([phBlock]);
              }}
              style={{
                padding: "6px 12px",
                background: "#4f46e5",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Convert to placeholder ({fmtMoney2(initialCellValue)})
            </button>
          </div>
        ) : blocks.length === 0 ? (
          <div style={{ marginBottom: "14px", padding: "10px 14px", background: "#f8fafc", borderRadius: "6px", border: "1px dashed #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
            No expenses recorded for this month yet. Enter an amount below to create a new expense for this vendor, or leave blank to save only the note.
          </div>
        ) : null}

        {blocks.length > 0 && hasRawCellValue && (() => {
          const blocksTotal = Math.round(
            blocks.reduce((s, b) => s + (parseFloat(String(b.amount ?? "").replace(/[£$€,\s]/g, "")) || 0), 0) * 100
          ) / 100;
          if (Math.abs(initialCellValue - blocksTotal) <= mismatchTolerance) return null;
          if (syncCellToEntries) {
            return (
              <div style={{ marginBottom: "14px", padding: "10px 14px", background: "#f0fdf4", borderRadius: "8px", border: "1px solid #86efac", fontSize: "var(--pma-text-sm, 12px)", color: "#166534", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
                <div style={{ fontWeight: 600 }}>
                  {isAdmin
                    ? `Outgoings cell value will be updated from ${fmtMoney2(initialCellValue)} to ${fmtMoney2(blocksTotal)} when you save.`
                    : `Forecast total will be updated from ${fmtMoney2(initialCellValue)} to ${fmtMoney2(blocksTotal)} when you save.`}
                </div>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setSyncCellToEntries(false)}
                  style={{
                    padding: "4px 10px",
                    background: "#ffffff",
                    color: "#166534",
                    border: "1px solid #86efac",
                    borderRadius: "5px",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: saving ? "default" : "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Undo
                </button>
              </div>
            );
          }
          const lockedTotal = Math.round(
            blocks.reduce((s, b) => {
              const stLower = String(b.status || "").trim().toLowerCase();
              const isPaidB = stLower === "paid" || stLower.includes("part-paid (paid)");
              const isRealB = Boolean(b.appId && String(b.appId).trim() !== "" && !isPlaceholderExpense(b.appId));
              if (!isRealB && !isPaidB) return s;
              return s + (parseFloat(String(b.amount ?? "").replace(/[£$€,\s]/g, "")) || 0);
            }, 0) * 100
          ) / 100;
          const canSyncToCell = initialCellValue >= lockedTotal - 0.005;
          const targetRemainder = Math.round((initialCellValue - lockedTotal) * 100) / 100;
          const hasLockedBlocks = lockedTotal > 0.005;
          const hasEditablePlaceholder = blocks.some((b) => {
            const stLower = String(b.status || "").trim().toLowerCase();
            const isPaidB = stLower === "paid" || stLower.includes("part-paid (paid)");
            const isRealB = Boolean(b.appId && String(b.appId).trim() !== "" && !isPlaceholderExpense(b.appId));
            return !isRealB && !isPaidB;
          });
          const syncPlaceholderLabel = hasLockedBlocks
            ? (targetRemainder > 0.005
              ? (hasEditablePlaceholder
                ? `Adjust placeholder to ${fmtMoney2(targetRemainder)} (match ${fmtMoney2(initialCellValue)})`
                : `Add ${fmtMoney2(targetRemainder)} placeholder to match ${fmtMoney2(initialCellValue)}`)
              : `Remove placeholder to match ${fmtMoney2(initialCellValue)}`)
            : `Sync placeholder to ${fmtMoney2(initialCellValue)}`;
          return (
            <div style={{ marginBottom: "14px", padding: "10px 14px", background: "#fffbeb", borderRadius: "8px", border: "1px solid #f59e0b", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
              <div style={{ fontWeight: 700, marginBottom: "4px" }}>
                {isAdmin
                  ? `Amount mismatch: Outgoings cell value is ${fmtMoney2(initialCellValue)} while itemised entries total ${fmtMoney2(blocksTotal)}.`
                  : `Amount mismatch: Forecast total is ${fmtMoney2(initialCellValue)} while itemised entries total ${fmtMoney2(blocksTotal)}.`}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setEditError("");
                    setSyncCellToEntries(true);
                  }}
                  style={{
                    padding: "5px 11px",
                    background: "#0066cc",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "5px",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: saving ? "default" : "pointer",
                  }}
                >
                  {isAdmin
                    ? `Update cell value to ${fmtMoney2(blocksTotal)}`
                    : `Update forecast total to ${fmtMoney2(blocksTotal)}`}
                </button>
                {canSyncToCell && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      const lockedList = [];
                      let firstEditable = null;
                      for (const b of blocks) {
                        const stLower = String(b.status || "").trim().toLowerCase();
                        const isPaidB = stLower === "paid" || stLower.includes("part-paid (paid)");
                        const isCommB = String(b.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
                        const isRealB = Boolean(b.appId && String(b.appId).trim() !== "" && !isPlaceholderExpense(b.appId));
                        if (isRealB || isPaidB || isCommB) {
                          lockedList.push(b);
                        } else if (!firstEditable) {
                          firstEditable = b;
                        }
                      }
                      let nextBlocks = [...lockedList];
                      if (targetRemainder > 0.005) {
                        if (firstEditable) {
                          nextBlocks.push({ ...firstEditable, amount: targetRemainder });
                        } else {
                          nextBlocks.push({
                            appId: generatePlaceholderId(contractor.name, dateStr),
                            amount: targetRemainder,
                            status: "",
                            recDate: defaultRecDate,
                            payDate: defaultPayDate,
                            description: `Placeholder Entry - ${contractor.name || "Contractor"}`,
                          });
                        }
                      }
                      dirtyRef.current = true;
                      setEditError("");
                      setSyncCellToEntries(false);
                      setBlocks(nextBlocks);
                    }}
                    style={{
                      padding: "5px 11px",
                      background: "#ffffff",
                      color: "#92400e",
                      border: "1px solid #d97706",
                      borderRadius: "5px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      cursor: saving ? "default" : "pointer",
                    }}
                  >
                    {syncPlaceholderLabel}
                  </button>
                )}
              </div>
            </div>
          );
        })()}

        {blocks.map((b, i) => {
          const cleanAppId = String(b.appId || "").trim().toUpperCase();
          const isCommissionBlock = cleanAppId.startsWith("PLACE-COMM-");
          const isCommBaseBlock = cleanAppId.startsWith("PLACE-EXP-COMMBASE-");
          const sc = isCommissionBlock
            ? { bg: "#eef2ff", border: "#a5b4fc", text: "#3730a3", dot: "#4f46e5" }
            : getStatusColour(b.status);
          const stLower = String(b.status || "").trim().toLowerCase();
          const isPaid = stLower === "paid" || stLower.includes("part-paid (paid)");
          const isRealBill = Boolean(b.appId && String(b.appId).trim() !== "" && !isPlaceholderExpense(b.appId));
          const isAmountLocked = isRealBill || isPaid || isCommissionBlock;
          const isDescriptionLocked = isRealBill || isPaid || isCommissionBlock;
          const canEditRecDate = !isRealBill && !isPaid && !isCommissionBlock;
          const canEditPayDate = !isPaid && !isCommissionBlock;
          const curBlockAmt = parseFloat(String(b.amount ?? "").replace(/[£$€,\s]/g, "")) || 0;

          const lockTooltip = isCommissionBlock
            ? "Managed automatically from job commissions. Edit on the job or Commissions screen."
            : isRealBill
              ? "Synced from accounting software and cannot be modified."
              : isPaid
                ? "Paid expense cannot be modified."
                : undefined;

          const lockedBoxStyle = {
            padding: "7px 9px",
            fontSize: "var(--pma-text-base, 13px)",
            color: "#0f172a",
            background: sc.bg,
            border: `1px solid ${sc.border}`,
            borderRadius: "5px",
            cursor: "not-allowed",
            boxSizing: "border-box",
            minHeight: "34px",
            display: "flex",
            alignItems: "center",
          };

          return (
            <div key={i} style={{ border: `1px solid ${sc.border}`, background: sc.bg, borderRadius: "8px", padding: "14px", marginBottom: "14px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "8px" }}>
                <div style={{ flex: 1, marginRight: "8px" }}>
                  <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "700", color: "#1e293b", marginBottom: "4px" }}>
                    {b.description || (isRealBill ? b.appId : (isPaid ? "Paid expense" : "Manual estimate"))}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    {isRealBill ? (
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontFamily: "monospace" }}>
                        {b.appId}
                      </span>
                    ) : isCommissionBlock ? (
                      <span
                        title={lockTooltip}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          background: "#e0e7ff",
                          color: "#3730a3",
                          border: "1px solid #a5b4fc",
                          borderRadius: "12px",
                          padding: "2px 8px",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 700,
                          lineHeight: 1.3,
                        }}
                      >
                        Managed commission
                      </span>
                    ) : (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          background: "#f0f9ff",
                          color: "#0369a1",
                          border: "1px solid #bae6fd",
                          borderRadius: "12px",
                          padding: "2px 8px",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 600,
                          lineHeight: 1.3,
                        }}
                      >
                        {isCommBaseBlock ? "Base forecast" : "Placeholder"}
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  {isRealBill && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setViewingDetailsBlock(b)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        padding: "4px 9px",
                        background: "#ffffff",
                        border: "1px solid #93c5fd",
                        borderRadius: "5px",
                        color: "#1d4ed8",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        cursor: saving ? "default" : "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                        <line x1="16" y1="13" x2="8" y2="13" />
                        <line x1="16" y1="17" x2="8" y2="17" />
                      </svg>
                      View bill details
                    </button>
                  )}
                  {!isPlaceholderExpense(b.appId) && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={async () => {
                        const prevBlocks = blocksRef.current;
                        const prevDirty = dirtyRef.current;
                        setSaving(true);
                        setEditError("");
                        try {
                          const newBlocks = blocksRef.current.filter((_, idx) => idx !== i);
                          blocksRef.current = newBlocks;
                          dirtyRef.current = false;
                          const ok = await updateCell(contractor, colLetter, newBlocks, topNote);
                          if (ok === false) {
                            blocksRef.current = prevBlocks;
                            dirtyRef.current = prevDirty;
                            setBlocks(prevBlocks);
                            setEditError("Failed to return expense to inbox. Please try again.");
                            return;
                          }
                          onReturnToInbox({
                            appId: b.appId, amount: b.amount,
                            date: b.recDate ? toSheetDateFormat(b.recDate) : "", datePaid: b.payDate ? toSheetDateFormat(b.payDate) : "",
                            description: b.description || "", accountName: b.description || "",
                            status: b.status || "",
                          });
                          onClose();
                        } finally {
                          setSaving(false);
                        }
                      }}
                      style={{ background: "none", border: "none", color: "#0066cc", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "500" }}
                    >
                      ↩ Return to inbox
                    </button>
                  )}
                  {!isCommissionBlock && (
                    <button
                      type="button"
                      onClick={() => removeBlock(i)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#e53935",
                        cursor: "pointer",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "500"
                      }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>

              {/* Prominent Description View/Edit */}
              {isDescriptionLocked ? (
                <div style={{ marginBottom: "12px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b" }}>Item description</label>
                      {isRealBill ? <SyncIcon /> : <LockIcon />}
                    </div>
                    {isRealBill && (
                      <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", fontWeight: "500" }}>Synced from accounting</span>
                    )}
                  </div>
                  <div
                    style={{
                      padding: "8px 10px",
                      fontSize: "var(--pma-text-base, 13px)",
                      color: "#0f172a",
                      background: sc.bg,
                      border: `1px solid ${sc.border}`,
                      borderRadius: "5px",
                      cursor: "not-allowed",
                      boxSizing: "border-box",
                      minHeight: "36px",
                      display: "flex",
                      alignItems: "center",
                    }}
                    title={lockTooltip}
                  >
                    {(() => {
                      if (!b.description) return "(No description provided)";
                      const bracketMatch = b.description.match(/^([^(]+?)\s*[\(\[]([^)\]]+)[\)\]]$/);
                      if (bracketMatch) {
                        return `${bracketMatch[2].trim()} (${bracketMatch[1].trim()})`;
                      }
                      return b.description;
                    })()}
                  </div>
                </div>
              ) : (
                <div style={{ marginBottom: "12px" }}>
                  <label style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#64748b", display: "block", marginBottom: "4px" }}>Description</label>
                  <input
                    type="text"
                    value={b.description || ""}
                    placeholder="e.g. Freelance design services"
                    onChange={(e) => updateBlock(i, "description", e.target.value)}
                    style={{ width: "100%", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", backgroundColor: "#ffffff", boxSizing: "border-box" }}
                  />
                </div>
              )}

              <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "1fr 1fr" : "1fr 1fr 1fr 1.2fr", gap: "10px" }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "3px" }}>
                    <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Amount</label>
                    {isAmountLocked && (isRealBill ? <SyncIcon /> : <LockIcon />)}
                  </div>
                  {isAmountLocked ? (
                    <div
                      style={{
                        ...lockedBoxStyle,
                        fontWeight: "600",
                      }}
                      title={lockTooltip}
                    >
                      {fmtMoney2(curBlockAmt)}
                    </div>
                  ) : (
                    <input
                      type="number"
                      step="0.01"
                      value={b.amount ?? ""}
                      onChange={(e) => updateBlock(i, "amount", e.target.value)}
                      style={{ width: "100%", padding: "7px 9px", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", backgroundColor: "#ffffff", boxSizing: "border-box" }}
                    />
                  )}
                </div>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "3px" }}>
                    <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Status</label>
                    {isRealBill ? <SyncIcon /> : <LockIcon />}
                  </div>
                  <div
                    style={{
                      ...lockedBoxStyle,
                      fontWeight: "600",
                      color: sc.text,
                    }}
                  >
                    {b.status || "-"}
                  </div>
                </div>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "3px" }}>
                    <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Rec date</label>
                    {!canEditRecDate && (isRealBill ? <SyncIcon /> : <LockIcon />)}
                  </div>
                  {canEditRecDate ? (
                    <CalendarDatePicker value={b.recDate} onChange={(val) => updateBlock(i, "recDate", val)} />
                  ) : (
                    <div
                      style={{
                        ...lockedBoxStyle,
                        color: "#334155",
                      }}
                      title={lockTooltip}
                    >
                      {b.recDate ? toSheetDateFormat(b.recDate) : "-"}
                    </div>
                  )}
                </div>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "3px" }}>
                    <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Pay date</label>
                    {!canEditPayDate && (isRealBill ? <SyncIcon /> : <LockIcon />)}
                  </div>
                  {canEditPayDate ? (
                    <CalendarDatePicker value={b.payDate} onChange={(val) => updateBlock(i, "payDate", val)} />
                  ) : (
                    <div
                      style={{
                        ...lockedBoxStyle,
                        color: "#334155",
                      }}
                      title="Pay date is recorded in accounting software for paid bills."
                    >
                      {b.payDate ? toSheetDateFormat(b.payDate) : "-"}
                    </div>
                  )}
                </div>
              </div>

              {!isRealBill && !isPaid && (
              <div style={{ marginTop: "10px", borderTop: "1px solid rgba(0,0,0,0.06)", paddingTop: "10px" }}>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666", marginBottom: "6px" }}>Split portion to another month:</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  {[...(prevMonth ? [{ m: prevMonth, dir: "◀" }] : []), ...(nextMonth ? [{ m: nextMonth, dir: "▶" }] : [])].map(({ m, dir }) => {
                    const key = `${i}_${m.colLetter}`;
                    return (
                      <div key={m.colLetter} style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666" }}>{dir} {fmtMonthLabel(m.isoMonth || m.label)}:</span>
                        <input
                          type="number"
                          step="0.01"
                          value={splitAmts[key] || ""}
                          onChange={e => setSplitAmts(prev => ({ ...prev, [key]: e.target.value }))}
                          placeholder="amt"
                          style={{ width: "70px", padding: "4px 6px", border: "1px solid #ddd", borderRadius: "4px", fontSize: "var(--pma-text-sm, 12px)", backgroundColor: "#ffffff" }}
                        />
                        <button
                          type="button"
                          onClick={() => doSplit(i, m.colLetter, splitAmts[key])}
                          disabled={!splitAmts[key] || parseFloat(splitAmts[key]) <= 0 || parseFloat(splitAmts[key]) >= curBlockAmt}
                          style={{ padding: "4px 8px", background: "#f0f4ff", border: "1px solid #c5cff0", borderRadius: "4px", cursor: "pointer", fontSize: "var(--pma-text-xs, 11px)", color: "#3a57c4" }}
                        >
                          Split
                        </button>
                      </div>
                    );
                  })}
                  {!prevMonth && !nextMonth && <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#bbb" }}>No adjacent months visible</span>}
                </div>
              </div>
              )}
              <div style={{ marginTop: "8px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666" }}>Move to:</span>
                <select
                  value=""
                  onChange={e => doMove(i, e.target.value)}
                  style={{ padding: "4px 6px", border: "1px solid #ddd", borderRadius: "4px", fontSize: "var(--pma-text-sm, 11px)", backgroundColor: "#ffffff" }}
                >
                  <option value="">- select month -</option>
                  {(outgoingsData?.months || []).filter(m => m.colLetter !== colLetter).map(m => (
                    <option key={m.colLetter} value={m.colLetter}>{fmtMonthLabel(m.isoMonth || m.label)}</option>
                  ))}
                </select>
              </div>
            </div>
          );
        })}

        {/* ── CREATE EXPENSE FORM ───────────────────────────────────────── */}
        {(blocks.length === 0 || showAddForm) && (
          <div style={{
            background: "#f8fafc",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            padding: "14px",
            marginBottom: "16px",
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#1e293b" }}>
                {blocks.length === 0 ? "Create new expense" : "Add another expense"}
              </span>
              {blocks.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setShowAddForm(false);
                    setNewAmount("");
                    setNewDescription("");
                    setNewPayDate(defaultPayDate);
                    setAddError("");
                  }}
                  style={{ background: "none", border: "none", color: "#94a3b8", cursor: "pointer", fontSize: "var(--pma-text-md, 14px)" }}
                >
                  ✕
                </button>
              )}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", marginBottom: "10px" }}>
              <div>
                <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", display: "block", marginBottom: "3px", fontWeight: "600" }}>
                  Amount ({currencySymbol}) *
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={newAmount}
                  onChange={e => {
                    setNewAmount(e.target.value);
                    if (addError) setAddError("");
                  }}
                  placeholder="0.00"
                  autoFocus={blocks.length === 0}
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    border: addError ? "1px solid #ef4444" : "1px solid #cbd5e1",
                    borderRadius: "5px",
                    fontSize: "var(--pma-text-input, 13px)",
                    boxSizing: "border-box"
                  }}
                />
              </div>
              <div>
                <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", display: "block", marginBottom: "3px", fontWeight: "600" }}>
                  Expected pay date
                </label>
                <CalendarDatePicker
                  value={newPayDate}
                  onChange={val => setNewPayDate(val)}
                  placeholder="Select pay date"
                />
              </div>
            </div>

            <div style={{ marginBottom: "12px" }}>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", display: "block", marginBottom: "3px", fontWeight: "600" }}>
                Description
              </label>
              <input
                type="text"
                value={newDescription}
                onChange={e => setNewDescription(e.target.value)}
                placeholder={`e.g. ${contractor.name} expense`}
                style={{ width: "100%", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
              />
            </div>

            {addError && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#ef4444", marginBottom: "10px" }}>{addError}</div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                onClick={handleAddExpense}
                style={{
                  padding: "6px 14px",
                  background: "#1a56db",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "5px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Add to expense list
              </button>
            </div>
          </div>
        )}

        {/* ── SECTION 2: NOTE (MOVED TO BOTTOM) ───────────────────── */}
        <div style={{ marginBottom: "16px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>
              Note
            </label>
          </div>
          <textarea
            value={topNote}
            onChange={(e) => {
              dirtyRef.current = true;
              setTopNote(e.target.value);
            }}
            placeholder="Add a note..."
            rows={2}
            style={{
              width: "100%",
              padding: "8px 10px",
              fontSize: "var(--pma-text-sm, 12px)",
              lineHeight: "1.4",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              boxSizing: "border-box",
              fontFamily: "inherit",
              resize: "vertical",
            }}
          />
        </div>

        {/* ── FOOTER ACTIONS ───────────────────────────────────────────── */}
        {editError && (
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#dc2626", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", padding: "8px 12px", marginTop: "8px" }}>
            {editError}
          </div>
        )}
        </>
        )}
        </div>
        <div style={{
          display: "flex",
          gap: "8px",
          padding: mobileViewport ? "12px 16px" : "14px 24px 20px",
          justifyContent: viewingDetailsBlock ? "space-between" : "flex-end",
          borderTop: "1px solid #f0f0f0",
          background: "#fff",
          alignItems: "center",
          flexShrink: 0,
        }}>
          {viewingDetailsBlock ? (
            <>
              <button
                type="button"
                onClick={() => setViewingDetailsBlock(null)}
                style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#334155" }}
              >
                Back to edit
              </button>
              <button
                type="button"
                onClick={() => onClose()}
                style={{ padding: "8px 18px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#334155" }}
              >
                Close
              </button>
            </>
          ) : (
            <>
              {savedMsg && <span style={{ fontSize: "var(--pma-text-base, 13px)", color: "#2e7d32", fontWeight: "600", marginRight: "auto" }}>{savedMsg}</span>}
              <button onClick={() => onClose()}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>
                {dirtyRef.current || syncCellToEntries || newAmount.trim() ? "Cancel" : "Close"}
              </button>
              <button onClick={save} disabled={saving}
                style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", opacity: saving ? 0.8 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save changes"}
              </button>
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