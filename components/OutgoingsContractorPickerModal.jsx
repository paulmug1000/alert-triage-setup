import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { formatCurrency } from "./jobsViewHelpers";
import { isPlaceholderExpense, toSheetDateFormat, sanitizeSpreadsheetTerms } from "../utils/helpers";
import {
  groupContractorsWithCategories,
  isContractorCategoryHeader,
  isContractorHeaderByLegacySignals,
  resolveContractorCategoryName,
} from "../utils/contractorCategoriesHelpers";
import { scoreMonthlyContractorMatch } from "../utils/invoiceJobMatchScoring";
import OutgoingsNewVendorModal from "./OutgoingsNewVendorModal";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";

function getContractorIdentityKey(x) {
  if (!x) return "";
  if (x.outgoingItemUuid) return `uuid:${x.outgoingItemUuid}`;
  if (x.sheetRow != null && x.sheetRow !== "") return `row:${x.sheetRow}`;
  const norm = String(x.name || "").toLowerCase().trim();
  return norm ? `name:${norm}` : "";
}

function getMonthIdentityKey(m) {
  return m?.colLetter || m?.monthKey || m?.isoMonth || m?.label || "";
}

function getContractorCell(contractor, month) {
  const cells = contractor?.cells;
  if (!cells || !month) return { value: "", note: "", blocks: [] };
  if (month.colLetter && cells[month.colLetter] !== undefined) return cells[month.colLetter];
  if (month.monthKey && cells[month.monthKey] !== undefined) return cells[month.monthKey];
  if (month.isoMonth && cells[month.isoMonth] !== undefined) return cells[month.isoMonth];
  return { value: "", note: "", blocks: [] };
}

export default function OutgoingsContractorPickerModal({
  isOpen,
  onClose,
  clientId,
  clientName,
  expense,
  onSelectCell,
  isAdmin = false,
  isReadOnly: propIsReadOnly = false,
  currencySymbol: propCurrencySymbol = "",
}) {
  const { user } = useAppGlobals();
  const isReadOnly = Boolean(propIsReadOnly || user?.isReadOnly);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const [loadedCurrencySymbol, setLoadedCurrencySymbol] = useState("£");
  const currencySymbol = propCurrencySymbol || loadedCurrencySymbol || "£";
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [contractors, setContractors] = useState([]);
  const [months, setMonths] = useState([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [monthWindowOffset, setMonthWindowOffset] = useState(0);
  const [replacePrompt, setReplacePrompt] = useState(null);
  const [showNewVendorModal, setShowNewVendorModal] = useState(false);
  const prevClientIdRef = useRef(clientId);
  const fetchReqSeqRef = useRef(0);

  const fetchOutgoings = useCallback(async (bypassCache = false) => {
    if (!clientId) return;
    const reqSeq = ++fetchReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_outgoings",
          clientId,
          bypassCache
        })
      });
      const data = await res.json().catch(() => ({}));
      if (reqSeq !== fetchReqSeqRef.current) return;
      if (!res.ok || !data?.success) throw new Error(data?.error || "Failed to load contractor data");
      if (data.currencySymbol) setLoadedCurrencySymbol(data.currencySymbol);

      const isSameClient = prevClientIdRef.current === clientId;
      prevClientIdRef.current = clientId;
      setContractors(prev => {
        const fresh = data.contractors || [];
        const merged = [...fresh];
        if (isSameClient && Array.isArray(prev)) {
          for (const p of prev) {
            const pKey = getContractorIdentityKey(p);
            const pNorm = String(p.name || "").toLowerCase().trim();
            const exists = merged.some(m => {
              const mKey = getContractorIdentityKey(m);
              if (pKey && mKey && pKey === mKey) return true;
              const mNorm = String(m.name || "").toLowerCase().trim();
              return Boolean(pNorm && mNorm && pNorm === mNorm);
            });
            if (!exists) {
              merged.unshift(p);
            }
          }
        }
        return merged;
      });
      setMonths(data.months || []);

      // Find index of expense month or current month to set initial window offset
      const expDateStr = String(expense?.date || "").trim();
      let targetMonthIdx = -1;
      if (expDateStr) {
        const monthsMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const mMatch = expDateStr.match(/(\d{1,2})-([A-Za-z]{3})-(\d{2,4})/);
        if (mMatch) {
          const yr = mMatch[3].slice(-2);
          const targetLabel = `${mMatch[2]}-${yr}`.toLowerCase();
          targetMonthIdx = (data.months || []).findIndex(m => m.label.toLowerCase() === targetLabel);
        }
      }
      if (targetMonthIdx === -1) {
        const now = new Date();
        const curIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
        targetMonthIdx = (data.months || []).findIndex(m => (m.isoMonth || "").startsWith(curIso));
      }
      if (targetMonthIdx >= 0) {
        const maxOffset = Math.max(0, (data.months || []).length - 6);
        setMonthWindowOffset(Math.max(0, Math.min(maxOffset, targetMonthIdx - 2)));
      }
    } catch (err) {
      if (reqSeq !== fetchReqSeqRef.current) return;
      const rawErr = err.message || "Failed to load contractor data";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
      if (reqSeq === fetchReqSeqRef.current) setLoading(false);
    }
  }, [clientId, expense, isAdmin]);

  useEffect(() => {
    if (!isOpen || !clientId) {
      setContractors([]);
      setMonths([]);
      setError(null);
      setSearchQuery("");
      setReplacePrompt(null);
      setShowNewVendorModal(false);
      return;
    }

    if (prevClientIdRef.current !== clientId) {
      setContractors([]);
      setMonths([]);
      setReplacePrompt(null);
      setShowNewVendorModal(false);
    }
    fetchOutgoings(false);
  }, [isOpen, clientId, fetchOutgoings]);

  useModalEscape(Boolean(isOpen), onClose);
  useModalEscape(Boolean(replacePrompt), () => setReplacePrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  // Identify likely matching month
  const likelyMonthKey = useMemo(() => {
    if (!expense?.date || months.length === 0) return null;
    const dStr = String(expense.date).trim();
    // 1. DD-Mon-YY
    const mMatch = dStr.match(/(\d{1,2})-([A-Za-z]{3})-(\d{2,4})/);
    if (mMatch) {
      const targetLabel = `${mMatch[2]}-${mMatch[3].slice(-2)}`.toLowerCase();
      const found = months.find(m => m.label.toLowerCase() === targetLabel);
      if (found) return getMonthIdentityKey(found);
    }
    // 2. YYYY-MM-DD
    const isoMatch = dStr.match(/^(\d{4})-(\d{2})/);
    if (isoMatch) {
      const found = months.find(m => (m.isoMonth || "").startsWith(isoMatch[0]));
      if (found) return getMonthIdentityKey(found);
    }
    return null;
  }, [expense?.date, months]);

  const groupedContractorsInfo = useMemo(
    () => groupContractorsWithCategories(contractors),
    [contractors]
  );

  // Identify likely matching contractor (strictly excluding category headers)
  const likelyContractorKey = useMemo(() => {
    const realList = groupedContractorsInfo.realContractors || [];
    if (!realList.length) return null;
    const vendorText = String(expense?.vendor || "").trim();
    const descText = String(expense?.description || expense?.reference || "").trim();
    if (!vendorText && !descText) return null;

    let bestScore = 0;
    let bestLen = 0;
    let bestKey = null;

    realList.forEach(c => {
      const cName = String(c.name || "").trim();
      if (!cName || cName.toLowerCase() === "contractors") return;

      const score = scoreMonthlyContractorMatch(cName, vendorText, descText);
      if (score >= 75 && (score > bestScore || (score === bestScore && cName.length > bestLen))) {
        bestScore = score;
        bestLen = cName.length;
        bestKey = getContractorIdentityKey(c) || null;
      }
    });

    return bestKey;
  }, [groupedContractorsInfo.realContractors, expense]);

  // Filter real contractors by search query
  const filteredContractors = useMemo(() => {
    const realList = groupedContractorsInfo.realContractors || [];
    const parsedSearch = compileSearchQuery(searchQuery);
    if (parsedSearch.isEmpty) return realList;
    return realList.filter((c) => {
      if (isContractorCategoryHeader(c) || (!c.rowType && isContractorHeaderByLegacySignals(c))) return false;
      return matchesCompiledSearchQuery([c.name, resolveContractorCategoryName(c)], parsedSearch);
    });
  }, [groupedContractorsInfo.realContractors, searchQuery]);

  const pickerDisplayRows = useMemo(() => {
    if (!groupedContractorsInfo.hasCategories || searchQuery.trim()) {
      return filteredContractors.map((c) => ({ kind: "item", item: c }));
    }
    const out = [];
    for (const grp of groupedContractorsInfo.groups) {
      if (grp.items.length === 0) continue;
      out.push({ kind: "header", key: grp.key, name: grp.name, count: grp.items.length });
      for (const c of grp.items) {
        out.push({ kind: "item", item: c });
      }
    }
    return out;
  }, [groupedContractorsInfo, filteredContractors, searchQuery]);

  // Visible window of months (e.g. 6 months at a time)
  const VISIBLE_MONTHS_COUNT = 6;
  const maxMonthOffset = Math.max(0, months.length - VISIBLE_MONTHS_COUNT);
  const canScrollBack = monthWindowOffset > 0;
  const canScrollForward = monthWindowOffset < maxMonthOffset;
  const shiftMonths = useCallback((delta) => {
    setMonthWindowOffset(prev => Math.max(0, Math.min(maxMonthOffset, prev + delta)));
  }, [maxMonthOffset]);
  const visibleMonths = useMemo(() => {
    return months.slice(monthWindowOffset, monthWindowOffset + VISIBLE_MONTHS_COUNT);
  }, [months, monthWindowOffset]);
  const visibleMonthRangeLabel = visibleMonths.length > 0
    ? `${visibleMonths[0]?.label || ""} – ${visibleMonths[visibleMonths.length - 1]?.label || ""}`
    : "";

  if (!isOpen) return null;

  const expAmountStr = `${currencySymbol}${(parseFloat(String(expense?.amount || "0").replace(/[£$€,\s]/g, "")) || 0).toFixed(2)}`;

  const modalContent = (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.65)",
        backdropFilter: "blur(4px)",
        zIndex: 1050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport
          ? getSafeAreaOverlayPadding(mobileViewport, 12)
          : "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))",
        boxSizing: "border-box",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: "min(96vw, 1050px)",
          maxHeight: "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
          overflow: "hidden"
        }}
      >
        {/* Modal Header */}
        <div style={{
          padding: "18px 24px",
          borderBottom: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center"
        }}>
          <div>
            <h2 style={{ fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0f172a", margin: 0 }}>
              {isAdmin ? "Place expense against contractor (Outgoings)" : "Place expense against contractor"}
            </h2>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748b", marginTop: "3px" }}>
              Placing <strong style={{ color: "#059669" }}>{expAmountStr}</strong>
              {" · "}{expense?.description || expense?.reference || "Expense"}
              {expense?.date && <span>{" · Date: "}<strong>{toSheetDateFormat(expense.date)}</strong></span>}
            </div>
          </div>
          <button
            type="button"
            className="triage-btn"
            onClick={onClose}
            style={{
              padding: "6px 12px",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              color: "#475569",
              cursor: "pointer"
            }}
          >
            ✕ Close
          </button>
        </div>

        {/* Search & Navigation Bar */}
        <div style={{
          padding: "12px 24px",
          borderBottom: "1px solid #f1f5f9",
          background: "#ffffff",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "14px"
        }}>
          <div style={{ flex: 1, maxWidth: "480px", display: "flex", gap: "8px", alignItems: "center" }}>
            <div style={{ flex: 1, position: "relative" }}>
              <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", fontSize: "var(--pma-text-base, 13px)", color: "#94a3b8" }}>
              </span>
              <DeferredSearchInput
                bare
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search contractors..."
                showClearButton
                spinnerSize={12}
                spinnerRight="8px"
                style={{
                  width: "100%",
                  padding: "8px 44px 8px 32px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-input, 13px)",
                  outline: "none",
                  boxSizing: "border-box"
                }}
              />
            </div>
            <button
              type="button"
              className="triage-btn"
              disabled={isReadOnly}
              onClick={() => { if (!isReadOnly) setShowNewVendorModal(true); }}
              style={{
                padding: "8px 14px",
                background: isReadOnly ? "#94a3b8" : "#0066cc",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: isReadOnly ? "not-allowed" : "pointer",
                whiteSpace: "nowrap"
              }}
            >
              + New vendor
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="triage-btn"
              disabled={!canScrollBack}
              onClick={() => shiftMonths(-3)}
              title="Back 3 months"
              aria-label="Back 3 months"
              style={{
                padding: "6px 9px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                color: !canScrollBack ? "#cbd5e1" : "#334155",
                cursor: !canScrollBack ? "not-allowed" : "pointer"
              }}
            >
              «
            </button>
            <button
              type="button"
              className="triage-btn"
              disabled={!canScrollBack}
              onClick={() => shiftMonths(-1)}
              title="Previous month"
              aria-label="Previous month"
              style={{
                padding: "6px 10px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                color: !canScrollBack ? "#cbd5e1" : "#334155",
                cursor: !canScrollBack ? "not-allowed" : "pointer"
              }}
            >
              ‹ Earlier
            </button>
            {visibleMonthRangeLabel && (
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", minWidth: "115px", textAlign: "center" }}>
                {visibleMonthRangeLabel}
              </span>
            )}
            <button
              type="button"
              className="triage-btn"
              disabled={!canScrollForward}
              onClick={() => shiftMonths(1)}
              title="Next month"
              aria-label="Next month"
              style={{
                padding: "6px 10px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                color: !canScrollForward ? "#cbd5e1" : "#334155",
                cursor: !canScrollForward ? "not-allowed" : "pointer"
              }}
            >
              Later ›
            </button>
            <button
              type="button"
              className="triage-btn"
              disabled={!canScrollForward}
              onClick={() => shiftMonths(3)}
              title="Forward 3 months"
              aria-label="Forward 3 months"
              style={{
                padding: "6px 9px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                color: !canScrollForward ? "#cbd5e1" : "#334155",
                cursor: !canScrollForward ? "not-allowed" : "pointer"
              }}
            >
              »
            </button>
          </div>
        </div>

        {/* Grid Body */}
        <div style={{ flex: 1, overflowY: "auto", overflowX: "auto", padding: "16px 24px", background: "#f8fafc" }}>
          {loading && (
            <div style={{ padding: "50px", textAlign: "center", color: "#64748b" }}>
              <Spinner color="#059669" />
              <div style={{ marginTop: "12px", fontSize: "var(--pma-text-md, 14px)" }}>Loading contractors and months...</div>
            </div>
          )}

          {error && !loading && (
            <div style={{ padding: "16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b", fontSize: "var(--pma-text-base, 13px)" }}>
              {error}
            </div>
          )}

          {!loading && !error && (
            <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
              <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: "var(--pma-text-xs, 12px)", textAlign: "left" }}>
                <thead style={{ position: "sticky", top: 0, zIndex: 3 }}>
                  <tr style={{ background: "#f1f5f9" }}>
                    <th style={{ padding: "10px 14px", fontWeight: "700", color: "#334155", minWidth: "180px", position: "sticky", top: 0, left: 0, background: "#f1f5f9", zIndex: 4, borderBottom: "2px solid #cbd5e1", borderRight: "1px solid #e2e8f0" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                        <span>Contractor</span>
                        {months.length > VISIBLE_MONTHS_COUNT && (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                            <button
                              type="button"
                              disabled={!canScrollBack}
                              onClick={() => shiftMonths(-1)}
                              title="Previous month"
                              aria-label="Previous month"
                              style={{
                                width: "22px",
                                height: "22px",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: canScrollBack ? "#334155" : "#cbd5e1",
                                cursor: canScrollBack ? "pointer" : "not-allowed",
                                fontSize: "var(--pma-text-base, 13px)",
                                fontWeight: "700",
                                lineHeight: 1,
                                padding: 0
                              }}
                            >
                              ‹
                            </button>
                            <button
                              type="button"
                              disabled={!canScrollForward}
                              onClick={() => shiftMonths(1)}
                              title="Next month"
                              aria-label="Next month"
                              style={{
                                width: "22px",
                                height: "22px",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: canScrollForward ? "#334155" : "#cbd5e1",
                                cursor: canScrollForward ? "pointer" : "not-allowed",
                                fontSize: "var(--pma-text-base, 13px)",
                                fontWeight: "700",
                                lineHeight: 1,
                                padding: 0
                              }}
                            >
                              ›
                            </button>
                          </div>
                        )}
                      </div>
                    </th>
                    {visibleMonths.map((m, monthIdx) => {
                      const mKey = getMonthIdentityKey(m);
                      const isLikelyMonth = Boolean(likelyMonthKey && mKey === likelyMonthKey);
                      const showLeftArrow = months.length > VISIBLE_MONTHS_COUNT && monthIdx === 0;
                      const showRightArrow = months.length > VISIBLE_MONTHS_COUNT && monthIdx === visibleMonths.length - 1;
                      return (
                        <th
                          key={mKey}
                          style={{
                            padding: "10px 8px",
                            fontWeight: "700",
                            textAlign: "center",
                            minWidth: "110px",
                            color: isLikelyMonth ? "#065f46" : "#334155",
                            background: isLikelyMonth ? "#ecfdf5" : "#f1f5f9",
                            borderLeft: monthIdx === 0 ? "none" : "1px solid #e2e8f0",
                            borderBottom: "2px solid #cbd5e1",
                            position: "sticky",
                            top: 0,
                            zIndex: 3
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: (showLeftArrow || showRightArrow) ? "space-between" : "center", gap: "4px" }}>
                            {showLeftArrow ? (
                              <button
                                type="button"
                                disabled={!canScrollBack}
                                onClick={() => shiftMonths(-1)}
                                title="Previous month"
                                aria-label="Previous month"
                                style={{
                                  width: "20px",
                                  height: "20px",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  borderRadius: "4px",
                                  border: "1px solid #cbd5e1",
                                  background: "#ffffff",
                                  color: canScrollBack ? "#334155" : "#cbd5e1",
                                  cursor: canScrollBack ? "pointer" : "not-allowed",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: "700",
                                  lineHeight: 1,
                                  padding: 0,
                                  flexShrink: 0
                                }}
                              >
                                ‹
                              </button>
                            ) : (showRightArrow ? <span style={{ width: "20px", flexShrink: 0 }} /> : null)}
                            <div style={{ flex: 1, textAlign: "center" }}>
                              <div>{m.label}</div>
                              {isLikelyMonth && (
                                <span style={{ fontSize: "var(--pma-text-2xs, 9px)", color: "#059669", fontWeight: "700", textTransform: "uppercase" }}>
                                  Expense month
                                </span>
                              )}
                            </div>
                            {showRightArrow ? (
                              <button
                                type="button"
                                disabled={!canScrollForward}
                                onClick={() => shiftMonths(1)}
                                title="Next month"
                                aria-label="Next month"
                                style={{
                                  width: "20px",
                                  height: "20px",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  borderRadius: "4px",
                                  border: "1px solid #cbd5e1",
                                  background: "#ffffff",
                                  color: canScrollForward ? "#334155" : "#cbd5e1",
                                  cursor: canScrollForward ? "pointer" : "not-allowed",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: "700",
                                  lineHeight: 1,
                                  padding: 0,
                                  flexShrink: 0
                                }}
                              >
                                ›
                              </button>
                            ) : (showLeftArrow ? <span style={{ width: "20px", flexShrink: 0 }} /> : null)}
                          </div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {filteredContractors.length === 0 ? (
                    <tr>
                      <td colSpan={visibleMonths.length + 1} style={{ padding: "36px", textAlign: "center", color: "#64748b" }}>
                        <div style={{ marginBottom: "12px", fontSize: "var(--pma-text-base, 13px)" }}>No contractors match your search query.</div>
                        <button
                          type="button"
                          className="triage-btn"
                          disabled={isReadOnly}
                          onClick={() => { if (!isReadOnly) setShowNewVendorModal(true); }}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            padding: "6px 14px",
                            background: isReadOnly ? "#f1f5f9" : "#f0f4ff",
                            border: "1px solid #c5cff0",
                            borderRadius: "6px",
                            color: isReadOnly ? "#94a3b8" : "#1a56db",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: "600",
                            cursor: isReadOnly ? "not-allowed" : "pointer"
                          }}
                        >
                          + Create new vendor
                        </button>
                      </td>
                    </tr>
                  ) : (
                    pickerDisplayRows.map((entry) => {
                      if (entry.kind === "header") {
                        return (
                          <tr key={`hdr-${entry.key}`} style={{ background: "#f1f5f9" }}>
                            <td
                              colSpan={visibleMonths.length + 1}
                              style={{
                                padding: "7px 14px",
                                fontWeight: "700",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                color: "#1e3a8a",
                                borderBottom: "1px solid #cbd5e1",
                                borderTop: "1px solid #cbd5e1",
                              }}
                            >
                              {entry.name} ({entry.count})
                            </td>
                          </tr>
                        );
                      }
                      const c = entry.item;
                      const cKey = getContractorIdentityKey(c);
                      const isLikelyContractor = Boolean(likelyContractorKey && cKey === likelyContractorKey);

                      return (
                        <tr
                          key={c.outgoingItemUuid || c.sheetRow || c.name}
                          style={{
                            borderBottom: "1px solid #e2e8f0",
                            background: isLikelyContractor ? "#f0fdf4" : "transparent"
                          }}
                        >
                          {/* Contractor Name */}
                          <td style={{
                            padding: "10px 14px",
                            fontWeight: "600",
                            color: "#0f172a",
                            position: "sticky",
                            left: 0,
                            background: isLikelyContractor ? "#f0fdf4" : "#ffffff",
                            zIndex: 1,
                            borderRight: "1px solid #e2e8f0",
                            borderBottom: "1px solid #e2e8f0"
                          }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                              <span>{c.name}</span>
                              {isLikelyContractor && (
                                <span style={{
                                  fontSize: "var(--pma-text-2xs, 10px)", padding: "1px 6px",
                                  borderRadius: "10px", background: "#dcfce7",
                                  color: "#166534", fontWeight: "700", border: "1px solid #bbf7d0"
                                }}>
                                  Likely match
                                </span>
                              )}
                            </div>
                            {isAdmin && c.sheetRow != null && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#94a3b8" }}>Row {c.sheetRow}</div>
                            )}
                          </td>

                          {/* Month Cells */}
                          {visibleMonths.map(m => {
                            const mKey = getMonthIdentityKey(m);
                            const cell = getContractorCell(c, m);
                            const isLikelyCell = Boolean(isLikelyContractor && likelyMonthKey && mKey === likelyMonthKey);
                            const val = cell.value ? formatCurrency(cell.value) : "—";
                            const blockCount = cell.blocks?.length || 0;

                            return (
                              <td
                                key={mKey}
                                style={{
                                  padding: "8px 10px",
                                  textAlign: "center",
                                  borderLeft: "1px solid #e2e8f0",
                                  borderBottom: "1px solid #e2e8f0",
                                  background: isLikelyCell ? "#fef3c7" : "transparent",
                                  border: isLikelyCell ? "2px solid #f59e0b" : undefined
                                }}
                              >
                                <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: cell.value ? "700" : "normal", color: cell.value ? "#0f172a" : "#94a3b8" }}>
                                  {val}
                                </div>
                                {blockCount > 0 && (
                                  <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>
                                    {blockCount} item{blockCount !== 1 ? "s" : ""}
                                  </div>
                                )}

                                <div style={{ marginTop: "6px" }}>
                                  <button
                                    type="button"
                                    className="triage-btn"
                                    disabled={isReadOnly}
                                    onClick={() => {
                                      if (isReadOnly) return;
                                      const allBlocks = cell.blocks || [];
                                      const placeholderBlocks = allBlocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
                                      const expAmt = parseFloat(String(expense?.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
                                      const rawCellNum =
                                        typeof cell.numericValue === "number" && Number.isFinite(cell.numericValue)
                                          ? Math.round(cell.numericValue * 100) / 100
                                          : (cell.value ? (parseFloat(String(cell.value).replace(/[£$€,\s]/g, "")) || 0) : 0);

                                      if (placeholderBlocks.length > 0 || (allBlocks.length === 0 && rawCellNum > 0.001)) {
                                        const totalManual = placeholderBlocks.length > 0
                                          ? placeholderBlocks.reduce((s, b) => s + (parseFloat(b.amount) || 0), 0)
                                          : rawCellNum;
                                        setReplacePrompt({
                                          contractor: c,
                                          month: m,
                                          colLetter: m.colLetter || null,
                                          monthKey: m.isoMonth || m.monthKey || null,
                                          sheetRow: c.sheetRow,
                                          outgoingItemUuid: c.outgoingItemUuid || null,
                                          cell,
                                          totalManual,
                                          placeholderBlocks,
                                          allBlocks,
                                          expAmount: expAmt,
                                          canUseUp: expAmt <= totalManual + 0.001
                                        });
                                        return;
                                      }

                                      if (onSelectCell) {
                                        onSelectCell({
                                          contractor: c,
                                          month: m,
                                          colLetter: m.colLetter || null,
                                          monthKey: m.isoMonth || m.monthKey || null,
                                          sheetRow: c.sheetRow,
                                          outgoingItemUuid: c.outgoingItemUuid || null,
                                          cell,
                                          mode: "add_alongside"
                                        });
                                      }
                                    }}
                                    style={{
                                      padding: "4px 8px",
                                      borderRadius: "4px",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: "600",
                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                      opacity: isReadOnly ? 0.55 : 1,
                                      border: isLikelyCell ? "1px solid #d97706" : "1px solid #cbd5e1",
                                      background: isLikelyCell ? "#f59e0b" : "#ffffff",
                                      color: isLikelyCell ? "#ffffff" : "#047857"
                                    }}
                                  >
                                    {isLikelyCell ? "Place here" : "+ Place"}
                                  </button>
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Replace / Use Up / Add Alongside prompt */}
        {replacePrompt && (() => {
          const { contractor, month, colLetter, monthKey, sheetRow, outgoingItemUuid, cell, totalManual, expAmount, canUseUp } = replacePrompt;
          return (
            <div
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(15, 23, 42, 0.65)",
                backdropFilter: "blur(2px)",
                zIndex: 2000,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
              }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setReplacePrompt(null);
              }}
            >
              <div
                style={{
                  background: "#ffffff",
                  borderRadius: "12px",
                  padding: "24px",
                  width: "min(92vw, 500px)",
                  boxShadow: "0 25px 60px rgba(0,0,0,0.3)"
                }}
              >
                <h3 style={{ margin: "0 0 12px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>
                  Placeholder exists
                </h3>
                <p style={{ margin: "0 0 16px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: "1.5" }}>
                  This month already contains a placeholder / gap of <strong>{currencySymbol}{totalManual.toFixed(2)}</strong>.<br />
                  You are placing 1 expense totaling <strong>{currencySymbol}{expAmount.toFixed(2)}</strong> against <strong>{contractor.name}</strong> ({month.label}).<br /><br />
                  Would you like to replace it, keep both, or use up part of the estimate?
                </p>
                <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setReplacePrompt(null)}
                    style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", color: "#475569" }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    disabled={isReadOnly}
                    onClick={() => {
                      if (isReadOnly) return;
                      setReplacePrompt(null);
                      if (onSelectCell) onSelectCell({ contractor, month, colLetter, monthKey, sheetRow, outgoingItemUuid, cell, mode: "add_alongside" });
                    }}
                    style={{ padding: "8px 16px", background: "#f0f9ff", border: "1px solid #93c5fd", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#1d4ed8" }}
                  >
                    Add alongside
                  </button>
                  {canUseUp && (
                    <button
                      type="button"
                      className="triage-btn"
                      disabled={isReadOnly}
                      onClick={() => {
                        if (isReadOnly) return;
                        setReplacePrompt(null);
                        if (onSelectCell) onSelectCell({ contractor, month, colLetter, monthKey, sheetRow, outgoingItemUuid, cell, mode: "use_up" });
                      }}
                      style={{ padding: "8px 16px", background: "#f0fdf4", border: "1px solid #86efac", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#166534" }}
                    >
                      Use up
                    </button>
                  )}
                  <button
                    type="button"
                    className="triage-btn"
                    disabled={isReadOnly}
                    onClick={() => {
                      if (isReadOnly) return;
                      setReplacePrompt(null);
                      if (onSelectCell) onSelectCell({ contractor, month, colLetter, monthKey, sheetRow, outgoingItemUuid, cell, mode: "replace" });
                    }}
                    style={{ padding: "8px 16px", background: "#0284c7", color: "#ffffff", border: "none", borderRadius: "6px", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                  >
                    Replace
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
        {showNewVendorModal && !isReadOnly && (
          <OutgoingsNewVendorModal
            newVendorData={{ exp: expense }}
            outgoingsClient={{ clientId, clientName }}
            onClose={() => setShowNewVendorModal(false)}
            onCreated={async (newVendor) => {
              if (newVendor?.name) {
                setContractors(prev => {
                  const nvKey = getContractorIdentityKey(newVendor);
                  const nvNorm = String(newVendor.name || "").toLowerCase().trim();
                  const exists = prev.some(c => {
                    const cKey = getContractorIdentityKey(c);
                    if (nvKey && cKey && nvKey === cKey) return true;
                    const cNorm = String(c.name || "").toLowerCase().trim();
                    return Boolean(nvNorm && cNorm && nvNorm === cNorm);
                  });
                  if (exists) return prev;
                  return [newVendor, ...prev];
                });
                setSearchQuery(newVendor.name);
              }
              await fetchOutgoings(true);
            }}
          />
        )}
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
