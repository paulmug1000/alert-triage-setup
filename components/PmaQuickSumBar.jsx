import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToastBottomOffset } from "../hooks/useToast";
import {
  computeTableCellGrid,
  getCellsInTableRect,
  isCompatibleSumEntry,
  parseQuickSumElement,
  summarizeQuickSumEntries,
} from "../utils/pmaQuickSum";

const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, label, [contenteditable="true"], [data-pma-sum-ignore], [data-pma-sum-bar="true"]';

const MUTATION_ATTR_FILTER = [
  "data-sum-value",
  "data-sum-unit",
  "data-sum-currency",
  "data-sum-thousands",
  "data-sum-decimals",
];

function entriesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.value !== y.value ||
      x.unit !== y.unit ||
      x.currencySymbol !== y.currencySymbol ||
      x.thousandsSeparator !== y.thousandsSeparator ||
      x.decimals !== y.decimals ||
      x.explicitDecimals !== y.explicitDecimals
    ) {
      return false;
    }
  }
  return true;
}

export default function PmaQuickSumBar({ scopeRef, resetKey }) {
  const [entries, setEntries] = useState([]);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");

  const selectedMapRef = useRef(new Map()); // uid -> { id, element, key, parsed }
  const elementUidRef = useRef(new WeakMap());
  const nextUidRef = useRef(1);
  const anchorRef = useRef(null); // { element, table, parsed }
  const barRef = useRef(null);
  const dragStateRef = useRef(null);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef(null);
  const copyTimerRef = useRef(null);
  const noticeTimerRef = useRef(null);

  const getElementUid = useCallback((el) => {
    let uid = elementUidRef.current.get(el);
    if (!uid) {
      uid = `qs_${nextUidRef.current++}`;
      elementUidRef.current.set(el, uid);
    }
    return uid;
  }, []);

  const showNotice = useCallback((msg) => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      setNotice("");
    }, 2200);
  }, []);

  const armSuppressNextClick = useCallback(() => {
    suppressNextClickRef.current = true;
    if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 0);
  }, []);

  const applySelectionMap = useCallback((nextMap) => {
    const prevMap = selectedMapRef.current;
    const nextElements = new Set();
    for (const item of nextMap.values()) {
      nextElements.add(item.element);
      if (item.element && item.element.getAttribute("data-pma-sum-selected") !== "true") {
        item.element.setAttribute("data-pma-sum-selected", "true");
      }
    }
    for (const item of prevMap.values()) {
      if (item.element && !nextElements.has(item.element)) {
        item.element.removeAttribute("data-pma-sum-selected");
      }
    }
    selectedMapRef.current = nextMap;
    const nextEntries = Array.from(nextMap.values()).map((item) => item.parsed);
    setEntries((prev) => (entriesEqual(prev, nextEntries) ? prev : nextEntries));
  }, []);

  const clearSelection = useCallback(
    (clearAnchor = false) => {
      for (const item of selectedMapRef.current.values()) {
        if (item.element) {
          item.element.removeAttribute("data-pma-sum-selected");
        }
      }
      selectedMapRef.current = new Map();
      setEntries((prev) => (prev.length === 0 ? prev : []));
      setCopied(false);
      if (clearAnchor) {
        anchorRef.current = null;
      }
    },
    []
  );

  // Reset selection when navigating views or switching client
  useEffect(() => {
    clearSelection(true);
    setNotice("");
  }, [resetKey, clearSelection]);

  // Cleanup timers and DOM attributes on unmount
  useEffect(() => {
    return () => {
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      document.body.classList.remove("pma-quick-sum-dragging");
      for (const item of selectedMapRef.current.values()) {
        if (item.element) {
          item.element.removeAttribute("data-pma-sum-selected");
        }
      }
    };
  }, []);

  // Main pointer & keyboard interaction handlers scoped to PMA container
  useEffect(() => {
    const scopeEl = scopeRef?.current;
    if (!scopeEl) return undefined;

    const addCellToMap = (map, td, parsed) => {
      const uid = getElementUid(td);
      map.set(uid, {
        id: uid,
        element: td,
        key: parsed.key || null,
        parsed,
      });
    };

    const handleMouseDownCapture = (e) => {
      if (e.button !== 0 || e.altKey) return;
      const target = e.target;
      if (!target || typeof target.closest !== "function") return;

      if (target.closest('[data-pma-sum-bar="true"]')) return;

      const isModifier = Boolean(e.metaKey || e.ctrlKey);
      const isShift = Boolean(e.shiftKey);

      if (target.closest(INTERACTIVE_SELECTOR)) {
        if (!isModifier && !isShift && selectedMapRef.current.size > 0) {
          clearSelection(false);
        }
        return;
      }

      const td = target.closest("td");
      const parsed = td ? parseQuickSumElement(td) : null;
      const table = td ? td.closest("table") : null;

      // Case A: Cmd/Ctrl + click (or drag) -> additive non-contiguous or additive rectangle
      if (isModifier) {
        if (td && parsed && table) {
          e.preventDefault();
          const baseEntries = new Map(selectedMapRef.current);
          dragStateRef.current = {
            active: true,
            startedDrag: false,
            table,
            startCell: td,
            startParsed: parsed,
            lastHoverCell: null,
            additive: true,
            baseEntries,
            grid: null,
          };
        }
        return;
      }

      // Case B: Shift + click -> rectangular range from anchor
      if (isShift) {
        const anchor = anchorRef.current;
        if (
          td &&
          parsed &&
          table &&
          anchor?.element?.isConnected &&
          anchor.table === table
        ) {
          e.preventDefault();
          const rectCells = getCellsInTableRect(table, anchor.element, td);
          const nextMap = new Map();
          let skippedIncompatible = false;
          for (let i = 0; i < rectCells.length; i++) {
            const c = rectCells[i];
            const p = parseQuickSumElement(c);
            if (!p) continue;
            if (!isCompatibleSumEntry(anchor.parsed, p)) {
              skippedIncompatible = true;
              continue;
            }
            addCellToMap(nextMap, c, p);
          }
          if (nextMap.size > 0) {
            applySelectionMap(nextMap);
            if (skippedIncompatible) {
              showNotice("Skipped incompatible units in range");
            }
          }
          armSuppressNextClick();
        }
        return;
      }

      // Case C: Plain left mouse down on a summable cell -> potential click-and-drag block select
      if (td && parsed && table) {
        dragStateRef.current = {
          active: true,
          startedDrag: false,
          table,
          startCell: td,
          startParsed: parsed,
          lastHoverCell: null,
          additive: false,
          baseEntries: new Map(),
          grid: null,
        };
      } else if (selectedMapRef.current.size > 0) {
        clearSelection(false);
      }
    };

    const handleDragStartCapture = (e) => {
      if (dragStateRef.current?.active) {
        e.preventDefault();
      }
    };

    const handleMouseMove = (e) => {
      const drag = dragStateRef.current;
      if (!drag?.active) return;

      let td = e.target && typeof e.target.closest === "function" ? e.target.closest("td") : null;
      if (!td || td.closest("table") !== drag.table) {
        const under = document.elementFromPoint?.(e.clientX, e.clientY);
        td = under && typeof under.closest === "function" ? under.closest("td") : null;
      }
      if (!td || td.closest("table") !== drag.table) return;

      if (!drag.startedDrag) {
        if (td === drag.startCell) return;
        drag.startedDrag = true;
        document.body.classList.add("pma-quick-sum-dragging");
        try {
          window.getSelection?.()?.removeAllRanges?.();
        } catch {
          // ignore
        }
        drag.grid = computeTableCellGrid(drag.table);
      }

      if (td === drag.lastHoverCell) return;
      drag.lastHoverCell = td;

      const rectCells = getCellsInTableRect(drag.grid, drag.startCell, td);
      const nextMap = drag.additive ? new Map(drag.baseEntries) : new Map();
      const firstExisting = nextMap.values().next().value;
      const compatBase = firstExisting ? firstExisting.parsed : drag.startParsed;

      let skippedIncompatible = false;
      for (let i = 0; i < rectCells.length; i++) {
        const c = rectCells[i];
        const p = parseQuickSumElement(c);
        if (!p) continue;
        if (!isCompatibleSumEntry(compatBase, p)) {
          skippedIncompatible = true;
          continue;
        }
        addCellToMap(nextMap, c, p);
      }

      applySelectionMap(nextMap);
      if (skippedIncompatible) {
        showNotice("Skipped incompatible units in range");
      }
    };

    const finalizeDragOrClick = () => {
      const drag = dragStateRef.current;
      if (!drag?.active) return;
      dragStateRef.current = null;
      document.body.classList.remove("pma-quick-sum-dragging");

      if (drag.startedDrag) {
        anchorRef.current = {
          element: drag.startCell,
          table: drag.table,
          parsed: drag.startParsed,
        };
        armSuppressNextClick();
        return;
      }

      if (drag.additive) {
        const nextMap = new Map(selectedMapRef.current);
        const uid = getElementUid(drag.startCell);
        if (nextMap.has(uid)) {
          nextMap.delete(uid);
          applySelectionMap(nextMap);
        } else {
          const firstExisting = nextMap.values().next().value;
          if (firstExisting && !isCompatibleSumEntry(firstExisting.parsed, drag.startParsed)) {
            showNotice("Can't combine different units");
          } else {
            addCellToMap(nextMap, drag.startCell, drag.startParsed);
            applySelectionMap(nextMap);
          }
        }
        anchorRef.current = {
          element: drag.startCell,
          table: drag.table,
          parsed: drag.startParsed,
        };
        armSuppressNextClick();
        return;
      }

      // Plain click (did not drag into another cell)
      if (selectedMapRef.current.size > 0) {
        clearSelection(false);
      }
      anchorRef.current = {
        element: drag.startCell,
        table: drag.table,
        parsed: drag.startParsed,
      };
    };

    const handleClickCapture = (e) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const handleKeyDown = (e) => {
      if (e.key === "Escape" && selectedMapRef.current.size > 0) {
        e.preventDefault();
        e.stopPropagation();
        clearSelection(false);
      }
    };

    scopeEl.addEventListener("mousedown", handleMouseDownCapture, true);
    scopeEl.addEventListener("dragstart", handleDragStartCapture, true);
    scopeEl.addEventListener("click", handleClickCapture, true);
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", finalizeDragOrClick);
    window.addEventListener("blur", finalizeDragOrClick);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      scopeEl.removeEventListener("mousedown", handleMouseDownCapture, true);
      scopeEl.removeEventListener("dragstart", handleDragStartCapture, true);
      scopeEl.removeEventListener("click", handleClickCapture, true);
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", finalizeDragOrClick);
      window.removeEventListener("blur", finalizeDragOrClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    scopeRef,
    getElementUid,
    applySelectionMap,
    clearSelection,
    armSuppressNextClick,
    showNotice,
  ]);

  // Live DOM observer while selection is active: keeps sum updated on inline edits / re-renders
  useEffect(() => {
    if (entries.length === 0) return undefined;
    const scopeEl = scopeRef?.current;
    if (!scopeEl || typeof MutationObserver === "undefined") return undefined;

    let rafId = null;

    const refreshSelected = () => {
      rafId = null;
      const currentMap = selectedMapRef.current;
      if (currentMap.size === 0) return;

      let keyLookup = null;
      const findByKey = (targetKey) => {
        if (!targetKey) return null;
        if (!keyLookup) {
          keyLookup = new Map();
          const tagged = scopeEl.querySelectorAll("td[data-sum-key]");
          for (let i = 0; i < tagged.length; i++) {
            const k = tagged[i].getAttribute("data-sum-key");
            if (k && !keyLookup.has(k)) {
              keyLookup.set(k, tagged[i]);
            }
          }
        }
        return keyLookup.get(targetKey) || null;
      };

      const nextMap = new Map();
      let changed = false;

      for (const item of currentMap.values()) {
        let el = item.element;
        if (!el || !el.isConnected) {
          const rebound = item.key ? findByKey(item.key) : null;
          if (!rebound) {
            changed = true;
            continue;
          }
          el = rebound;
          changed = true;
        }

        const freshParsed = parseQuickSumElement(el);
        if (!freshParsed) {
          el.removeAttribute("data-pma-sum-selected");
          changed = true;
          continue;
        }

        const uid = getElementUid(el);
        if (uid !== item.id || !entriesEqual([item.parsed], [freshParsed])) {
          changed = true;
        }
        if (el.getAttribute("data-pma-sum-selected") !== "true") {
          el.setAttribute("data-pma-sum-selected", "true");
        }
        nextMap.set(uid, {
          id: uid,
          element: el,
          key: freshParsed.key || item.key || null,
          parsed: freshParsed,
        });
      }

      if (changed) {
        selectedMapRef.current = nextMap;
        const nextEntries = Array.from(nextMap.values()).map((v) => v.parsed);
        setEntries((prev) => (entriesEqual(prev, nextEntries) ? prev : nextEntries));
      }
    };

    const scheduleRefresh = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(refreshSelected);
    };

    const observer = new MutationObserver(scheduleRefresh);
    observer.observe(scopeEl, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: MUTATION_ATTR_FILTER,
    });

    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [entries.length, scopeRef, getElementUid]);

  const summary = useMemo(() => summarizeQuickSumEntries(entries), [entries]);

  const handleCopy = async () => {
    if (entries.length === 0) return;
    const text = summary.copyValue;
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }

    if (!ok && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };

  useToastBottomOffset("pma-quick-sum", entries.length > 0, barRef, {
    fallbackPx: 48,
    gapPx: 10,
  });

  if (entries.length === 0) {
    return null;
  }

  return (
    <div
      ref={barRef}
      data-pma-sum-bar="true"
      className="pma-quick-sum-bar"
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        bottom: "18px",
        right: "24px",
        zIndex: 1100,
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "12px",
        padding: "8px 12px 8px 14px",
        background: "#0f172a",
        color: "#f8fafc",
        border: "1px solid #334155",
        borderRadius: "10px",
        boxShadow: "0 10px 28px -6px rgba(15, 23, 42, 0.45), 0 4px 12px rgba(15, 23, 42, 0.25)",
        fontFamily: "var(--font-pulse-sans)",
        fontSize: "var(--pma-text-sm, 12.5px)",
        lineHeight: 1.2,
        maxWidth: "calc(100vw - 24px)",
        boxSizing: "border-box",
      }}
    >
      <style>{`
        @media (max-width: 640px) {
          .pma-quick-sum-bar {
            left: 12px !important;
            right: 12px !important;
            bottom: calc(12px + env(safe-area-inset-bottom, 0px)) !important;
            justify-content: space-between !important;
            gap: 8px !important;
            padding: 8px 10px !important;
          }
        }
      `}</style>

      {/* Count */}
      <span
        style={{
          color: "#cbd5e1",
          fontWeight: 600,
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
        }}
      >
        {summary.count} selected
      </span>

      <span aria-hidden="true" style={{ width: "1px", height: "16px", background: "#334155" }} />

      {/* Average */}
      <div style={{ display: "inline-flex", alignItems: "baseline", gap: "5px", whiteSpace: "nowrap" }}>
        <span style={{ color: "#94a3b8", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500 }}>Average</span>
        <span style={{ color: "#e2e8f0", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
          {summary.formattedAverage}
        </span>
      </div>

      <span aria-hidden="true" style={{ width: "1px", height: "16px", background: "#334155" }} />

      {/* Sum */}
      <div style={{ display: "inline-flex", alignItems: "baseline", gap: "6px", whiteSpace: "nowrap" }}>
        <span style={{ color: "#94a3b8", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500 }}>Sum</span>
        <span
          style={{
            color: "#ffffff",
            fontWeight: 800,
            fontSize: "var(--pma-text-md, 14px)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {summary.formattedSum}
        </span>
      </div>

      {/* Inline unit-mismatch notice */}
      {notice && (
        <span
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: 600,
            color: "#fcd34d",
            background: "rgba(245, 158, 11, 0.14)",
            border: "1px solid rgba(252, 211, 77, 0.3)",
            borderRadius: "5px",
            padding: "2px 7px",
            whiteSpace: "nowrap",
          }}
        >
          {notice}
        </span>
      )}

      {/* Actions */}
      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", marginLeft: "2px" }}>
        <button
          type="button"
          onClick={handleCopy}
          title={`Copy sum (${summary.copyValue})`}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            padding: "5px 9px",
            borderRadius: "6px",
            border: copied ? "1px solid #16a34a" : "1px solid #475569",
            background: copied ? "#15803d" : "#1e293b",
            color: "#ffffff",
            fontSize: "var(--pma-text-xs, 11.5px)",
            fontWeight: 600,
            cursor: "pointer",
            whiteSpace: "nowrap",
            transition: "background 0.12s, border-color 0.12s",
          }}
        >
          {copied ? (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          )}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>

        <button
          type="button"
          onClick={() => clearSelection(false)}
          title="Clear selection (Esc)"
          aria-label="Clear selection"
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: "26px",
            height: "26px",
            padding: 0,
            borderRadius: "6px",
            border: "1px solid transparent",
            background: "transparent",
            color: "#94a3b8",
            cursor: "pointer",
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  );
}
