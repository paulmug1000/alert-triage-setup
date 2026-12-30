import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "../Spinner";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, SAFE_AREA_MODAL_PADDING } from "../../hooks/useMobileVisualViewport";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import { formatPulseDateDmy, formatPulseMonthYm } from "../../utils/cashflowHorizonAndBasisHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { getLondonTodayYmd, getLondonCurrentYm } from "../../utils/londonDate";

const CASH_CATEGORIES = [
  { targetRowKey: "cash_incoming_adjustment", categoryKey: "cashConfInflow", label: "Cash incoming", defaultDirection: "inflow" },
  { targetRowKey: "salaries_adjustment", categoryKey: "cashSalaries", label: "Salaries", defaultDirection: "outflow" },
  { targetRowKey: "dividends_adjustment", categoryKey: "dividends", label: "Dividends", defaultDirection: "outflow" },
  { targetRowKey: "contractors_adjustment", categoryKey: "cashContractors", label: "Contractors", defaultDirection: "outflow" },
  { targetRowKey: "direct_costs_adjustment", categoryKey: "dirCosts", label: "Direct costs", defaultDirection: "outflow" },
  { targetRowKey: "other_expenses_adjustment", categoryKey: "cashOutgoings", label: "Other expenses", defaultDirection: "outflow" },
  { targetRowKey: "corporation_tax_adjustment", categoryKey: "taxCash", label: "Corporation tax", defaultDirection: "outflow" },
  { targetRowKey: "vat_adjustment", categoryKey: "vatCash", label: "VAT", defaultDirection: "outflow" },
  { targetRowKey: "non_operating_income_adjustment", categoryKey: "nonOpIncCash", label: "Non-operating income", defaultDirection: "inflow" },
  { targetRowKey: "non_operating_expenses_adjustment", categoryKey: "nonOpExpCash", label: "Non-operating expenses", defaultDirection: "outflow" },
  { targetRowKey: "other_cash_movements", categoryKey: "otherMoveCash", label: "Other cash movements", defaultDirection: "inflow" },
  { targetRowKey: "other_adjustments", categoryKey: "otherMoveCash", label: "Other adjustments", defaultDirection: "inflow" },
];

function resolveDefaultTargetKey(initialTargetRowKey, initialCategoryKey) {
  if (initialTargetRowKey) {
    const m = CASH_CATEGORIES.find((c) => c.targetRowKey === initialTargetRowKey);
    if (m) return m.targetRowKey;
  }
  if (initialCategoryKey) {
    const m = CASH_CATEGORIES.find((c) => c.categoryKey === initialCategoryKey);
    if (m) return m.targetRowKey;
  }
  return "cash_incoming_adjustment";
}

function addMonthsYm(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return ym || "";
  const abs = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  const y = Math.floor(abs / 12);
  const mo = ((abs % 12) + 12) % 12;
  return `${y}-${String(mo + 1).padStart(2, "0")}`;
}

function fmtSigned(amount, currencySymbol = "£") {
  const n = Math.round((Number(amount) || 0) * 100) / 100;
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: Math.abs(n % 1) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `-${currencySymbol}${abs}` : `+${currencySymbol}${abs}`;
}

function getTodayLondonYmd() {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  return getLondonTodayYmd();
}

function defaultDateForYm(ym) {
  const clean = String(ym || "").trim();
  if (!/^\d{4}-\d{2}$/.test(clean)) return getTodayLondonYmd();
  const today = getTodayLondonYmd();
  return today.startsWith(`${clean}-`) ? today : `${clean}-15`;
}

function ordinalDay(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

const DAY_OF_MONTH_OPTIONS = [
  ...Array.from({ length: 28 }, (_, i) => {
    const d = i + 1;
    return { value: String(d), label: ordinalDay(d) };
  }),
  { value: "last", label: "Last day of month" },
];

function countRecurring(startYm, endYm, frequency) {
  const s = /^(\d{4})-(\d{2})$/.exec(String(startYm || ""));
  const e = /^(\d{4})-(\d{2})$/.exec(String(endYm || ""));
  if (!s || !e) return 0;
  const sAbs = Number(s[1]) * 12 + (Number(s[2]) - 1);
  const eAbs = Number(e[1]) * 12 + (Number(e[2]) - 1);
  if (eAbs < sAbs) return 0;
  const step = frequency === "annual" ? 12 : frequency === "quarterly" ? 3 : 1;
  return Math.min(60, Math.floor((eAbs - sAbs) / step) + 1);
}

const inputStyle = {
  width: "100%",
  padding: "8px 10px",
  fontSize: "var(--pma-text-input, 13px)",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  color: "#0f172a",
  background: "#fff",
  boxSizing: "border-box",
};

const labelStyle = {
  display: "block",
  fontSize: "var(--pma-text-sm, 12px)",
  fontWeight: 600,
  color: "#334155",
  marginBottom: "4px",
};

export default function CashAdjustmentModal({
  isOpen,
  onClose,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  horizonMonths = [],
  initialMode = "one_off",
  initialItem = null,
  initialSchedule = null,
  initialTargetRowKey = "",
  initialCategoryKey = "",
  initialMonthKey = "",
  usesNbToFind = true,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const formBodyRef = useRef(null);

  const [mode, setMode] = useState("one_off"); // one_off | timing_shift | recurring
  const [targetRowKey, setTargetRowKey] = useState("cash_incoming_adjustment");
  const [title, setTitle] = useState("");
  const [periodYm, setPeriodYm] = useState("");
  const [expectedDateYmd, setExpectedDateYmd] = useState("");
  const [effectMode, setEffectMode] = useState("delta");
  const [amountStr, setAmountStr] = useState("");
  const [pipelineScope, setPipelineScope] = useState("both");
  const [fromYm, setFromYm] = useState("");
  const [toYm, setToYm] = useState("");
  const [fromDateYmd, setFromDateYmd] = useState("");
  const [toDateYmd, setToDateYmd] = useState("");
  const [shiftDirection, setShiftDirection] = useState("inflow");
  const [frequency, setFrequency] = useState("monthly");
  const [startYm, setStartYm] = useState("");
  const [endYm, setEndYm] = useState("");
  const [dayOfMonth, setDayOfMonth] = useState("15");
  const [clientNote, setClientNote] = useState("");
  const [internalNote, setInternalNote] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const monthOptions = useMemo(() => {
    const map = new Map();
    for (const m of horizonMonths || []) {
      const ym = m?.ym || m?.monthKey || "";
      if (/^\d{4}-\d{2}$/.test(ym) && !map.has(ym)) {
        map.set(ym, formatPulseMonthYm(ym));
      }
    }
    const ensureYm = (ym) => {
      if (/^\d{4}-\d{2}$/.test(ym || "") && !map.has(ym)) {
        map.set(ym, formatPulseMonthYm(ym));
      }
    };
    ensureYm(initialMonthKey);
    ensureYm(periodYm);
    ensureYm(fromYm);
    ensureYm(toYm);
    ensureYm(startYm);
    ensureYm(endYm);
    return [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ym, label]) => ({ ym, label }));
  }, [horizonMonths, initialMonthKey, periodYm, fromYm, toYm, startYm, endYm]);

  useEffect(() => {
    if (!isOpen) return;
    setError("");
    const fallbackYm =
      initialMonthKey ||
      horizonMonths?.[0]?.ym ||
      getLondonCurrentYm();

    if (initialSchedule) {
      const sType = initialSchedule.scheduleType === "timing_shift" ? "timing_shift" : "recurring";
      setMode(sType);
      setTargetRowKey(resolveDefaultTargetKey(initialSchedule.targetRowKey, initialSchedule.categoryKey));
      setTitle(initialSchedule.title || "");
      setPipelineScope(initialSchedule.pipelineScope || "both");
      setClientNote(initialSchedule.clientNote || "");
      setInternalNote(initialSchedule.internalNote || "");
      setIsActive(initialSchedule.isActive !== false);
      if (sType === "timing_shift") {
        const sYm = initialSchedule.startYm || fallbackYm;
        const eYm = initialSchedule.endYm || addMonthsYm(fallbackYm, 1);
        const fDate = initialSchedule.fromDateYmd || defaultDateForYm(sYm);
        const tDate = initialSchedule.toDateYmd || defaultDateForYm(eYm);
        setFromDateYmd(fDate);
        setToDateYmd(tDate);
        setFromYm(fDate.slice(0, 7));
        setToYm(tDate.slice(0, 7));
        setAmountStr(String(Math.abs(Number(initialSchedule.defaultAmount) || 0)));
        setShiftDirection(initialSchedule.metadata?.shiftDirection || "inflow");
      } else {
        setFrequency(initialSchedule.frequency || "monthly");
        setStartYm(initialSchedule.startYm || fallbackYm);
        setEndYm(initialSchedule.endYm || addMonthsYm(fallbackYm, 5));
        const rawDom = initialSchedule.dayOfMonth ?? initialSchedule.metadata?.dayOfMonth;
        setDayOfMonth(rawDom !== undefined && rawDom !== null && rawDom !== "" ? String(rawDom) : "15");
        setAmountStr(String(Number(initialSchedule.defaultAmount) || 0));
      }
      return;
    }

    if (initialItem && !initialItem.isVirtualLegacy) {
      setMode("one_off");
      setTargetRowKey(resolveDefaultTargetKey(initialItem.targetRowKey, initialItem.categoryKey));
      setTitle(initialItem.title || "");
      const initDate = initialItem.expectedDateYmd || defaultDateForYm(initialItem.periodYm || fallbackYm);
      setExpectedDateYmd(initDate);
      setPeriodYm(initDate.slice(0, 7));
      const initScope = initialItem.pipelineScope || "both";
      setPipelineScope(initScope);
      setEffectMode(initScope === "nb_only" ? "delta" : initialItem.effectMode === "pin_total" ? "pin_total" : "delta");
      setAmountStr(String(Number(initialItem.amount) || 0));
      setClientNote(initialItem.clientNote || "");
      setInternalNote(initialItem.internalNote || "");
      setIsActive(initialItem.isActive !== false);
      return;
    }

    const defTarget = resolveDefaultTargetKey(initialTargetRowKey, initialCategoryKey);
    const meta = CASH_CATEGORIES.find((c) => c.targetRowKey === defTarget);
    const nextYm = addMonthsYm(fallbackYm, 1);
    const initFromDate = defaultDateForYm(fallbackYm);
    const initToDate = defaultDateForYm(nextYm);
    setMode(initialMode || "one_off");
    setTargetRowKey(defTarget);
    setTitle("");
    setExpectedDateYmd(initFromDate);
    setPeriodYm(initFromDate.slice(0, 7));
    setEffectMode("delta");
    setAmountStr("");
    setPipelineScope("both");
    setFromYm(initFromDate.slice(0, 7));
    setToYm(initToDate.slice(0, 7));
    setFromDateYmd(initFromDate);
    setToDateYmd(initToDate);
    setShiftDirection(meta?.defaultDirection || "inflow");
    setFrequency("monthly");
    setStartYm(fallbackYm);
    setEndYm(addMonthsYm(fallbackYm, 5));
    setDayOfMonth("15");
    setClientNote("");
    setInternalNote("");
    setIsActive(true);
  }, [isOpen, initialMode, initialItem, initialSchedule, initialTargetRowKey, initialCategoryKey, initialMonthKey, horizonMonths]);

  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving });

  if (!isOpen) return null;

  const parsedAmt = parseFloat(String(amountStr || "").replace(/[£$€,\s]/g, ""));
  const validAmt = Number.isFinite(parsedAmt) ? parsedAmt : 0;
  const shiftPreviewFrom = shiftDirection === "outflow" ? Math.abs(validAmt) : -Math.abs(validAmt);
  const shiftPreviewTo = -shiftPreviewFrom;
  const recurringCount = countRecurring(startYm, endYm, frequency);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (!title.trim()) {
      setError("Please enter a short description for this adjustment.");
      return;
    }
    if (!Number.isFinite(parsedAmt)) {
      setError("Please enter a valid number for the amount.");
      return;
    }

    setSaving(true);
    try {
      let body = null;
      if (mode === "one_off") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedDateYmd)) {
          setError("Please select a valid expected date.");
          setSaving(false);
          return;
        }
        const derivedYm = expectedDateYmd.slice(0, 7);
        body = {
          action: "save_one_off",
          clientId,
          clientName,
          id: initialItem && !initialItem.isVirtualLegacy ? initialItem.id : undefined,
          targetRowKey,
          periodYm: derivedYm,
          expectedDateYmd,
          effectMode: pipelineScope === "nb_only" ? "delta" : effectMode,
          amount: parsedAmt,
          pipelineScope,
          title: title.trim(),
          clientNote: clientNote.trim(),
          internalNote: internalNote.trim(),
          isActive,
        };
      } else if (mode === "timing_shift") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDateYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(toDateYmd)) {
          setError("Please select valid move from and move to dates.");
          setSaving(false);
          return;
        }
        if (fromDateYmd === toDateYmd) {
          setError("Move from date and move to date must be different.");
          setSaving(false);
          return;
        }
        if (Math.abs(parsedAmt) < 0.01) {
          setError("Shift amount must be greater than zero.");
          setSaving(false);
          return;
        }
        body = {
          action: "save_timing_shift",
          clientId,
          clientName,
          scheduleId: initialSchedule?.scheduleType === "timing_shift" ? initialSchedule.id : undefined,
          targetRowKey,
          fromYm: fromDateYmd.slice(0, 7),
          toYm: toDateYmd.slice(0, 7),
          fromDateYmd,
          toDateYmd,
          amount: Math.abs(parsedAmt),
          shiftDirection,
          pipelineScope,
          title: title.trim(),
          clientNote: clientNote.trim(),
          internalNote: internalNote.trim(),
          isActive,
        };
      } else {
        if (recurringCount <= 0) {
          setError("End month must be on or after start month.");
          setSaving(false);
          return;
        }
        body = {
          action: "save_recurring",
          clientId,
          clientName,
          scheduleId: initialSchedule?.scheduleType === "recurring" ? initialSchedule.id : undefined,
          targetRowKey,
          frequency,
          startYm,
          endYm,
          dayOfMonth: dayOfMonth === "last" ? "last" : Number(dayOfMonth),
          amount: parsedAmt,
          pipelineScope,
          title: title.trim(),
          clientNote: clientNote.trim(),
          internalNote: internalNote.trim(),
          isActive,
        };
      }

      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save adjustment.");
      }

      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_adjustments",
      });
      onSaved?.(json);
      onClose?.();
    } catch (err) {
      const rawMsg = err.message || "Failed to save adjustment.";
      setError(sanitizeSpreadsheetTerms(rawMsg));
    } finally {
      setSaving(false);
    }
  };

  const editingExisting = Boolean(
    (initialItem && !initialItem.isVirtualLegacy) || initialSchedule
  );

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10040,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        alignItems: mobileViewport ? "flex-end" : "center",
        justifyContent: "center",
        padding: mobileViewport
          ? "max(20px, calc(env(safe-area-inset-top, 0px) + 12px)) env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px)"
          : SAFE_AREA_MODAL_PADDING,
        boxSizing: "border-box",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : "100%",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editingExisting ? "Edit cashflow adjustment" : "Add cashflow adjustment"}
        style={{
          background: "#fff",
          borderRadius: mobileViewport ? "14px 14px 0 0" : "12px",
          width: "100%",
          maxWidth: "540px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 45px rgba(15, 23, 42, 0.22)",
          overflow: "hidden",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              {editingExisting ? "Edit cashflow adjustment" : "Add cashflow adjustment"}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              {clientName || "Client forecast"}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close modal"
            style={{
              background: "transparent",
              border: "none",
              color: "#64748b",
              fontSize: "20px",
              cursor: "pointer",
              padding: "4px 8px",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}
        >
          <div
            ref={formBodyRef}
            style={{
              padding: "16px 20px",
              overflowY: "auto",
              flex: 1,
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            {!editingExisting && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 1fr)",
                  gap: "6px",
                  background: "#f1f5f9",
                  padding: "4px",
                  borderRadius: "8px",
                }}
              >
                {[
                  { key: "one_off", label: "One-off" },
                  { key: "timing_shift", label: "Timing shift" },
                  { key: "recurring", label: "Recurring" },
                ].map((tab) => {
                  const active = mode === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setMode(tab.key)}
                      style={{
                        border: "none",
                        borderRadius: "6px",
                        padding: "7px 8px",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: active ? 700 : 500,
                        background: active ? "#fff" : "transparent",
                        color: active ? "#0047AB" : "#475569",
                        boxShadow: active ? "0 1px 2px rgba(15,23,42,0.08)" : "none",
                        cursor: "pointer",
                      }}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
              <div>
                <label style={labelStyle}>Category</label>
                <select
                  value={targetRowKey}
                  onChange={(e) => {
                    const nextKey = e.target.value;
                    setTargetRowKey(nextKey);
                    const m = CASH_CATEGORIES.find((c) => c.targetRowKey === nextKey);
                    if (m && !editingExisting) setShiftDirection(m.defaultDirection);
                  }}
                  style={inputStyle}
                >
                  {CASH_CATEGORIES.map((c) => (
                    <option key={c.targetRowKey} value={c.targetRowKey}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={labelStyle}>Applies to scenarios</label>
                <select
                  value={pipelineScope}
                  onChange={(e) => {
                    const nextScope = e.target.value;
                    setPipelineScope(nextScope);
                    if (nextScope === "nb_only" && effectMode === "pin_total") {
                      setEffectMode("delta");
                    }
                  }}
                  style={inputStyle}
                >
                  <option value="both">All scenarios</option>
                  {usesNbToFind ? (
                    <option value="incl_only">Including pipeline &amp; new business</option>
                  ) : (
                    <option value="incl_only">Including pipeline only</option>
                  )}
                  {(usesNbToFind || pipelineScope === "nb_only") && (
                    <option value="nb_only">Including new business only</option>
                  )}
                  <option value="excl_only">Excluding pipeline only</option>
                </select>
              </div>
            </div>

            <div>
              <label style={labelStyle}>Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                placeholder={
                  mode === "timing_shift"
                    ? "e.g. Delayed client receipt"
                    : mode === "recurring"
                      ? "e.g. Monthly equipment lease"
                      : "e.g. One-off supplier credit"
                }
                style={inputStyle}
                maxLength={120}
                required
              />
            </div>

            {mode === "one_off" && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={labelStyle}>
                      Expected date ({expectedDateYmd ? formatPulseDateDmy(expectedDateYmd) : "—"})
                    </label>
                    <input
                      type="date"
                      value={expectedDateYmd}
                      onChange={(e) => {
                        const val = e.target.value;
                        setExpectedDateYmd(val);
                        if (/^\d{4}-\d{2}/.test(val)) {
                          setPeriodYm(val.slice(0, 7));
                        }
                      }}
                      onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                      style={inputStyle}
                      required
                    />
                  </div>
                  <div>
                    <label style={labelStyle}>Effect</label>
                    <select
                      value={pipelineScope === "nb_only" ? "delta" : effectMode}
                      onChange={(e) => setEffectMode(e.target.value)}
                      style={inputStyle}
                    >
                      <option value="delta">Offset forecast (+/-)</option>
                      <option value="pin_total" disabled={pipelineScope === "nb_only"}>
                        Override category total{pipelineScope === "nb_only" ? " (not available for NB only)" : ""}
                      </option>
                    </select>
                  </div>
                </div>

                <div>
                  <label style={labelStyle}>
                    {effectMode === "pin_total"
                      ? `Target category total (${currencySymbol})`
                      : `Cash impact (${currencySymbol}) — positive inflow, negative outflow`}
                  </label>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                    <input
                      type="number"
                      step="0.01"
                      value={amountStr}
                      onChange={(e) => setAmountStr(e.target.value)}
                      onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                      placeholder="e.g. -5000 or 12500"
                      style={{ ...inputStyle, flex: 1 }}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setAmountStr(String(Math.abs(validAmt)))}
                      style={{
                        padding: "7px 9px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: validAmt > 0 ? "#ecfdf5" : "#fff",
                        color: validAmt > 0 ? "#047857" : "#475569",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      + Inflow
                    </button>
                    <button
                      type="button"
                      onClick={() => setAmountStr(String(-Math.abs(validAmt)))}
                      style={{
                        padding: "7px 9px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: validAmt < 0 ? "#fef2f2" : "#fff",
                        color: validAmt < 0 ? "#b91c1c" : "#475569",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      - Outflow
                    </button>
                  </div>
                </div>
              </>
            )}

            {mode === "timing_shift" && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={labelStyle}>
                      Move from date ({fromDateYmd ? formatPulseDateDmy(fromDateYmd) : "—"})
                    </label>
                    <input
                      type="date"
                      value={fromDateYmd}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFromDateYmd(val);
                        if (/^\d{4}-\d{2}/.test(val)) setFromYm(val.slice(0, 7));
                      }}
                      onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                      style={inputStyle}
                      required
                    />
                  </div>
                  <div>
                    <label style={labelStyle}>
                      Move to date ({toDateYmd ? formatPulseDateDmy(toDateYmd) : "—"})
                    </label>
                    <input
                      type="date"
                      value={toDateYmd}
                      onChange={(e) => {
                        const val = e.target.value;
                        setToDateYmd(val);
                        if (/^\d{4}-\d{2}/.test(val)) setToYm(val.slice(0, 7));
                      }}
                      onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                      style={inputStyle}
                      required
                    />
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={labelStyle}>Cash flow type</label>
                    <select
                      value={shiftDirection}
                      onChange={(e) => setShiftDirection(e.target.value)}
                      style={inputStyle}
                    >
                      <option value="inflow">Cash inflow (receipt)</option>
                      <option value="outflow">Cash outflow (payment)</option>
                    </select>
                  </div>
                  <div>
                    <label style={labelStyle}>Amount shifted ({currencySymbol})</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={amountStr}
                      onChange={(e) => setAmountStr(e.target.value)}
                      onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                      placeholder="e.g. 15000"
                      style={inputStyle}
                      required
                    />
                  </div>
                </div>
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "10px 12px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#334155",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div style={{ fontWeight: 600, color: "#0f172a" }}>
                    {fromDateYmd && toDateYmd && fromDateYmd.slice(0, 7) === toDateYmd.slice(0, 7)
                      ? "Intra-month timing shift preview"
                      : "Paired two-month preview"}
                  </div>
                  <div>
                    {fromDateYmd ? formatPulseDateDmy(fromDateYmd) : formatPulseMonthYm(fromYm)}:{" "}
                    <strong>{fmtSigned(shiftPreviewFrom, currencySymbol)}</strong>
                  </div>
                  <div>
                    {toDateYmd ? formatPulseDateDmy(toDateYmd) : formatPulseMonthYm(toYm)}:{" "}
                    <strong>{fmtSigned(shiftPreviewTo, currencySymbol)}</strong>
                  </div>
                  <div style={{ color: "#64748b" }}>
                    {fromDateYmd && toDateYmd && fromDateYmd.slice(0, 7) === toDateYmd.slice(0, 7)
                      ? `Net monthly closing impact: ${currencySymbol}0 (affects daily and 13-week curve)`
                      : <>Net horizon impact: <strong>{currencySymbol}0</strong></>}
                  </div>
                </div>
              </>
            )}

            {mode === "recurring" && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={labelStyle}>Frequency</label>
                    <select value={frequency} onChange={(e) => setFrequency(e.target.value)} style={inputStyle}>
                      <option value="monthly">Monthly</option>
                      <option value="quarterly">Quarterly</option>
                      <option value="annual">Annual</option>
                    </select>
                  </div>
                  <div>
                    <label style={labelStyle}>Day of month</label>
                    <select value={dayOfMonth} onChange={(e) => setDayOfMonth(e.target.value)} style={inputStyle}>
                      {DAY_OF_MONTH_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={labelStyle}>Start month</label>
                    <select value={startYm} onChange={(e) => setStartYm(e.target.value)} style={inputStyle}>
                      {monthOptions.map((m) => (
                        <option key={m.ym} value={m.ym}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={labelStyle}>End month</label>
                    <select value={endYm} onChange={(e) => setEndYm(e.target.value)} style={inputStyle}>
                      {monthOptions.map((m) => (
                        <option key={m.ym} value={m.ym}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label style={labelStyle}>
                    Cash impact per occurrence ({currencySymbol}) — positive inflow, negative outflow
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={amountStr}
                    onChange={(e) => setAmountStr(e.target.value)}
                    onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                    placeholder="e.g. -2500"
                    style={inputStyle}
                    required
                  />
                </div>
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "10px 12px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#334155",
                  }}
                >
                  Creates <strong>{recurringCount}</strong> occurrence{recurringCount === 1 ? "" : "s"} · Total impact:{" "}
                  <strong>{fmtSigned(validAmt * recurringCount, currencySymbol)}</strong>
                </div>
              </>
            )}

            <div>
              <label style={labelStyle}>Client-visible note</label>
              <textarea
                value={clientNote}
                onChange={(e) => setClientNote(e.target.value)}
                onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                rows={2}
                placeholder="Shown in cashflow breakdowns to all authorised users"
                style={{ ...inputStyle, resize: "vertical" }}
                maxLength={500}
              />
            </div>

            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "4px" }}>
                <label style={{ ...labelStyle, marginBottom: 0 }}>Internal team note</label>
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 600,
                    color: "#92400e",
                    background: "#fef3c7",
                    padding: "1px 7px",
                    borderRadius: "999px",
                  }}
                >
                  Internal only — hidden from client users
                </span>
              </div>
              <textarea
                value={internalNote}
                onChange={(e) => setInternalNote(e.target.value)}
                onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, formBodyRef.current)}
                rows={2}
                placeholder="Context for admins and client managers only"
                style={{ ...inputStyle, resize: "vertical", background: "#fffbeb" }}
                maxLength={1000}
              />
            </div>

            {error && (
              <div
                style={{
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#b91c1c",
                  padding: "8px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                }}
              >
                {error}
              </div>
            )}
          </div>

          <div
            style={{
              padding:
                mobileViewport && !mobileViewport.isKeyboardOpen
                  ? "12px 20px calc(12px + env(safe-area-inset-bottom, 0px))"
                  : "12px 20px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "flex-end",
              gap: "8px",
            }}
          >
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              style={{
                padding: "8px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              style={{
                padding: "8px 16px",
                borderRadius: "6px",
                border: "none",
                background: "#0047AB",
                color: "#fff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: saving ? "default" : "pointer",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                opacity: saving ? 0.7 : 1,
              }}
            >
              {saving && <Spinner size={14} color="#fff" />}
              {editingExisting ? "Save changes" : "Add adjustment"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
