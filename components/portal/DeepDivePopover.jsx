import React, { useState, useEffect, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { formatMoney, formatCashPopoverMeta } from "../../services/deepDiveHelper";
import Spinner from "../Spinner";
import { DeepDiveSkeleton } from "../Skeleton";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger from "./PulseCompareTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { usePortalJobModal } from "../../contexts/PortalJobModalContext";
import { useModalEscape } from "../../hooks/useModalEscape";

const jobLinkBtnStyle = {
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "#0047AB",
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "underline",
  textDecorationColor: "rgba(0, 71, 171, 0.32)",
  textUnderlineOffset: "2px",
};

export default function DeepDivePopover({
  isOpen,
  targetRect,
  title,
  period,
  total,
  items = [],
  sections = null,
  currencySymbol,
  thousandsSeparator,
  onClose,
  isLoading = false,
  noteTarget = null,
  compareSnapshot = null,
  disableJobLinks = false,
  footerContent = null,
}) {
  const { openNotes, getEntitySummary } = usePulseNotes();
  const { openJobModal } = usePortalJobModal();
  const canLinkJob = (item) => Boolean(!disableJobLinks && typeof openJobModal === "function" && item?.jobTarget);
  const handleOpenJob = (e, jobTarget) => {
    e.stopPropagation();
    onClose?.();
    openJobModal?.(jobTarget);
  };
  const noteSum = noteTarget?.entityKey ? getEntitySummary(noteTarget.entityKey) : null;
  const popoverRef = useRef(null);
  const openWidthRef = useRef(typeof window !== "undefined" ? window.innerWidth : 0);
  const [searchTerm, setSearchTerm] = useState("");
  const [openAccordions, setOpenAccordions] = useState({});
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Reset all accordion sections to collapsed whenever a popover opens or period changes
  useEffect(() => {
    setOpenAccordions({});
    setSearchTerm("");
  }, [isOpen, title, period, targetRect]);

  const toggleAccordion = (key) => {
    setOpenAccordions((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  // Calculate smart position relative to viewport
  const placement = useMemo(() => {
    if (!targetRect || typeof window === "undefined") {
      return { isAbove: false, top: "0px", bottom: "auto", left: "0px", maxHeight: "400px" };
    }

    const popoverWidth = 480;
    const padding = 20;

    // Viewport coordinates
    const spaceBelow = window.innerHeight - targetRect.bottom - padding;
    const spaceAbove = targetRect.top - padding;

    // Decide if it should open above:
    // If not enough space below (< 280px) and there's more space above than below, open above
    const isAbove = spaceBelow < 280 && spaceAbove > spaceBelow;

    // Horizontal placement: center popover over target cell, clamped within viewport
    const targetCenter = targetRect.left + targetRect.width / 2;
    let left = targetCenter - popoverWidth / 2;
    const maxLeft = window.innerWidth - popoverWidth - padding;
    if (left < padding) left = padding;
    if (left > maxLeft) left = Math.max(padding, maxLeft);

    /** @type {string | number} */
    let top = "auto";
    /** @type {string | number} */
    let bottom = "auto";
    let maxHeight = 400;

    if (isAbove) {
      // Anchoring the bottom of the popover directly 8px above the top of the clicked cell
      bottom = window.innerHeight - targetRect.top + 8;
      maxHeight = Math.max(160, Math.min(window.innerHeight * 0.75, spaceAbove - 24));
    } else {
      // Anchoring the top of the popover directly 8px below the bottom of the clicked cell
      top = targetRect.bottom + 8;
      maxHeight = Math.max(160, Math.min(window.innerHeight * 0.75, spaceBelow - 24));
    }

    return {
      isAbove,
      top: top === "auto" ? "auto" : `${top}px`,
      bottom: bottom === "auto" ? "auto" : `${bottom}px`,
      left: `${left}px`,
      maxHeight: `${maxHeight}px`,
    };
  }, [targetRect]);

  useModalEscape(Boolean(mounted && isOpen && targetRect), onClose);

  // Horizontal-only resize dismiss
  useEffect(() => {
    if (!isOpen) return;
    openWidthRef.current = window.innerWidth;

    const handleResize = () => {
      if (Math.abs(window.innerWidth - openWidthRef.current) > 40) {
        onClose();
      }
    };

    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [isOpen, onClose]);

  if (!mounted || !isOpen || !targetRect) return null;

  const formatGBP = (val) => {
    if (val === "—") return "—";
    return formatMoney(val, 2, currencySymbol, thousandsSeparator);
  };

  const hasSections = Array.isArray(sections) && sections.length > 0;
  const showSearchInput = items.length > 5 || (Array.isArray(sections) && sections.length > 1);
  const qLower = searchTerm.toLowerCase().trim();

  const filteredSections = hasSections
    ? (() => {
        const rawFiltered = sections
          .map((sec) => {
            if (sec?.isDivider) return sec;
            if (!qLower) return sec;
            const titleHit = String(sec.title || "").toLowerCase().includes(qLower);
            if (!Array.isArray(sec.items)) return titleHit ? sec : null;
            const matchingItems = sec.items.filter(
              (it) =>
                String(it.name || "").toLowerCase().includes(qLower) ||
                String(it.vendor || "").toLowerCase().includes(qLower) ||
                String(it.jobLabel || "").toLowerCase().includes(qLower) ||
                String(it.jobName || "").toLowerCase().includes(qLower) ||
                String(it.client || "").toLowerCase().includes(qLower) ||
                String(it.role || "").toLowerCase().includes(qLower) ||
                String(it.detail || "").toLowerCase().includes(qLower)
            );
            if (matchingItems.length > 0) return { ...sec, items: matchingItems };
            return titleHit ? sec : null;
          })
          .filter(Boolean);
        return rawFiltered.filter((sec, idx) => {
          if (!sec?.isDivider) return true;
          for (let j = idx + 1; j < rawFiltered.length; j++) {
            if (rawFiltered[j]?.isDivider) return false;
            return true;
          }
          return false;
        });
      })()
    : [];

  const filteredItems = items.filter((item) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase().trim();
    return (
      (item.name && item.name.toLowerCase().includes(q)) ||
      (item.vendor && item.vendor.toLowerCase().includes(q)) ||
      (item.jobLabel && item.jobLabel.toLowerCase().includes(q)) ||
      (item.jobName && item.jobName.toLowerCase().includes(q)) ||
      (item.client && item.client.toLowerCase().includes(q)) ||
      (item.desc && item.desc.toLowerCase().includes(q)) ||
      (item.billDesc && item.billDesc.toLowerCase().includes(q)) ||
      (item.detail && item.detail.toLowerCase().includes(q)) ||
      (item.supplier && item.supplier.toLowerCase().includes(q)) ||
      (item.ref && item.ref.toLowerCase().includes(q)) ||
      (item.transactions && item.transactions.some((t) =>
        (t.supplier && t.supplier.toLowerCase().includes(q)) ||
        (t.ref && t.ref.toLowerCase().includes(q))
      ))
    );
  });

  const popoverMarkup = (
    <div className="deep-dive-backdrop" onClick={onClose}>
      <div
        ref={popoverRef}
        className="deep-dive-box"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: "fixed",
          top: placement.top,
          bottom: placement.bottom,
          left: placement.left,
          width: "480px",
          maxHeight: placement.maxHeight,
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: "8px",
          boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 8px 10px -6px rgba(0, 0, 0, 0.08)",
          zIndex: 9999,
          fontFamily: "var(--font-pulse-sans)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          animation: `${placement.isAbove ? "popoverInAbove" : "popoverInBelow"} 0.15s ease-out forwards`,
        }}
      >
        <style>{`
          .deep-dive-backdrop {
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            right: 0 !important;
            bottom: 0 !important;
            width: 100% !important;
            height: 100% !important;
            z-index: 9998 !important;
            background: transparent !important;
            pointer-events: auto !important;
            margin: 0 !important;
            padding: 0 !important;
          }
          @keyframes popoverInBelow {
            from { opacity: 0; transform: translateY(4px); }
            to { opacity: 1; transform: translateY(0); }
          }
          @keyframes popoverInAbove {
            from { opacity: 0; transform: translateY(-4px); }
            to { opacity: 1; transform: translateY(0); }
          }
          @keyframes sheetSlideUp {
            from { transform: translateY(100%); }
            to { transform: translateY(0); }
          }
          .deep-dive-mobile-spacer {
            display: none !important;
          }
          @media (max-width: 768px) {
            .deep-dive-backdrop {
              background: rgba(0, 0, 0, 0.45) !important;
              backdrop-filter: blur(2px) !important;
              z-index: 10000 !important;
              display: flex !important;
              align-items: flex-end !important;
              justify-content: center !important;
              padding-top: max(24px, calc(env(safe-area-inset-top, 0px) + 12px)) !important;
              box-sizing: border-box !important;
            }
            .deep-dive-box {
              position: relative !important;
              top: auto !important;
              bottom: auto !important;
              left: auto !important;
              right: auto !important;
              width: 100% !important;
              max-width: 520px !important;
              max-height: min(85vh, 100%) !important;
              border-radius: 16px 16px 0 0 !important;
              border-bottom: none !important;
              box-shadow: 0 -8px 25px rgba(0, 0, 0, 0.2) !important;
              padding-bottom: max(32px, env(safe-area-inset-bottom, 24px)) !important;
              animation: sheetSlideUp 0.25s cubic-bezier(0.16, 1, 0.3, 1) forwards !important;
            }
            .deep-dive-pull-handle {
              display: block !important;
            }
            .deep-dive-mobile-spacer {
              display: block !important;
              height: 48px !important;
              width: 100% !important;
              flex-shrink: 0 !important;
            }
          }
          @media (min-width: 769px) {
            .deep-dive-pull-handle {
              display: none !important;
            }
          }
        `}</style>

        {/* Mobile Pull Handle */}
        <div
          className="deep-dive-pull-handle"
          style={{
            width: "36px",
            height: "4px",
            borderRadius: "2px",
            background: "#cbd5e1",
            margin: "8px auto 2px auto",
          }}
        />

        {/* Content Area */}
        <div
          className="deep-dive-content-area"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: hasSections ? "0 12px 8px 12px" : "0 0 8px 0",
          }}
        >
          {/* Sticky Header Inside Scroll Container So Total Right-Aligns Exactly With Item Figures */}
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 2,
              background: "#ffffff",
              margin: hasSections ? "0 -12px 12px -12px" : "0 0 6px 0",
              padding: hasSections ? "12px 16px" : "12px 16px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              borderBottom: "1px solid #e5e7eb",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flex: 1, minWidth: 0, flexWrap: "wrap" }}>
                <div style={{ fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700, color: "#0047AB", letterSpacing: "-0.2px", minWidth: 0 }}>
                  {title}
                </div>
                {period && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: "999px",
                      background: "#eff6ff",
                      color: "#1e40af",
                      border: "1px solid #dbeafe",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {period}
                  </span>
                )}
              </div>
              {compareSnapshot && (
                <PulseCompareTrigger
                  variant="popover"
                  snapshot={compareSnapshot}
                  onClosePopover={onClose}
                />
              )}
              {noteTarget && (
                <PulseNoteTrigger
                  variant="inline"
                  label="Notes"
                  count={noteSum?.count || 0}
                  openNotifyCount={noteSum?.openNotifyCount || 0}
                  unreadReplyCount={noteSum?.unreadReplyCount || 0}
                  latestSnippet={noteSum?.latestSnippet || ""}
                  onClick={() => openNotes(noteTarget)}
                />
              )}
              {total !== undefined && (
                <div style={{ fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap", flexShrink: 0, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                  {formatGBP(total)}
                </div>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close breakdown"
                title="Close"
                style={{
                  background: "none",
                  border: "none",
                  color: "#64748b",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-lg, 16px)",
                  lineHeight: 1,
                  padding: "4px",
                  borderRadius: "4px",
                  flexShrink: 0,
                }}
              >
                ✕
              </button>
            </div>
            {showSearchInput && (
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter items..."
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "6px 10px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  fontFamily: "inherit",
                  background: "#f8fafc",
                }}
              />
            )}
          </div>

          {/* Render Sections (Staff Costs etc. with Expandable Cards) */}
          {hasSections ? (
            <div>
              {filteredSections.map((sec, sIdx) => {
                const secKey = sec.key || sIdx;
                if (sec.isDivider) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        padding: "10px 4px 4px 4px",
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 600,
                        color: "#64748b",
                        borderTop: sIdx > 0 ? "1px solid #e2e8f0" : "none",
                        marginTop: sIdx > 0 ? "10px" : "0",
                      }}
                    >
                      {sec.title}
                    </div>
                  );
                }
                const isAccordion = Boolean(sec.isAccordion);
                const isExpanded =
                  openAccordions[secKey] !== undefined
                    ? Boolean(openAccordions[secKey])
                    : Boolean(sec.defaultExpanded);
                const isAdjustment = Boolean(sec.isAdjustment);

                if (isAdjustment && !sec.sourceBadge && !sec.subtitle) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: "20px",
                        padding: "8px 15px 8px 14px",
                        color: "#64748b",
                        fontStyle: "italic",
                        fontSize: "var(--pma-text-sm, 12px)",
                        borderTop: "1px dashed #e5e7eb",
                        marginTop: "6px",
                      }}
                    >
                      <span style={{ flex: 1, minWidth: 0, lineHeight: 1.4 }}>{sec.title}</span>
                      <span style={{ fontWeight: 600, color: "#0047AB", whiteSpace: "nowrap", flexShrink: 0, minWidth: "95px", textAlign: "right" }}>{formatGBP(sec.amount)}</span>
                    </div>
                  );
                }

                if (isAccordion) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        border: "1px solid #e5e7eb",
                        borderRadius: "6px",
                        background: "#ffffff",
                        marginBottom: "8px",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        onClick={() => toggleAccordion(secKey)}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: "20px",
                          padding: "10px 14px",
                          background: "#f8fafc",
                          cursor: "pointer",
                          fontWeight: 600,
                          color: "#0047AB",
                          fontSize: "var(--pma-text-md, 14px)",
                          userSelect: "none",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flex: 1, minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10px)",
                              transition: "transform 0.15s",
                              transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                              display: "inline-block",
                            }}
                          >
                            ▼
                          </span>
                          <span>{sec.title}</span>
                        </div>
                        <span style={{ whiteSpace: "nowrap", flexShrink: 0, minWidth: "95px", textAlign: "right" }}>{formatGBP(sec.amount)}</span>
                      </div>

                      {isExpanded && (
                        <div style={{ borderTop: "1px solid #e5e7eb" }}>
                          {(!sec.items || sec.items.length === 0) ? (
                            isLoading ? (
                              <DeepDiveSkeleton rows={2} />
                            ) : (
                              <div style={{ padding: "10px 14px", color: "#94a3b8", fontSize: "var(--pma-text-sm, 12px)" }}>
                                None in this period
                              </div>
                            )
                          ) : (
                            sec.items.map((item, iIdx) => (
                              <div
                                key={iIdx}
                                style={{
                                  padding: "10px 14px",
                                  borderBottom: iIdx === sec.items.length - 1 ? "none" : "1px solid #f1f5f9",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "flex-start",
                                  gap: "20px",
                                  fontSize: "var(--pma-text-base, 13px)",
                                }}
                              >
                                <div style={{ color: "#111827", fontWeight: 500, flex: 1, minWidth: 0, lineHeight: 1.4 }}>
                                  <div style={{ fontWeight: item.isDirectCost || item.isJobDirectCost ? 600 : 500, color: "#0f172a" }}>
                                    {canLinkJob(item) && !item.jobLabel ? (
                                      <button
                                        type="button"
                                        onClick={(e) => handleOpenJob(e, item.jobTarget)}
                                        title="Open job details"
                                        style={jobLinkBtnStyle}
                                      >
                                        {item.vendor || item.name}{item.role ? ` – ${item.role}` : ""}
                                      </button>
                                    ) : (
                                      <>
                                        {item.vendor || item.name}{item.role ? ` – ${item.role}` : ""}
                                      </>
                                    )}
                                  </div>
                                  {item.jobLabel && (
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", fontWeight: 400, marginTop: "1px" }}>
                                      {canLinkJob(item) ? (
                                        <button
                                          type="button"
                                          onClick={(e) => handleOpenJob(e, item.jobTarget)}
                                          title="Open job details"
                                          style={jobLinkBtnStyle}
                                        >
                                          {item.jobLabel}
                                        </button>
                                      ) : (
                                        item.jobLabel
                                      )}
                                    </div>
                                  )}
                                  {item.detail && (
                                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 400, marginTop: "2px" }}>
                                      {item.detail}
                                    </div>
                                  )}
                                </div>
                                <div style={{ fontWeight: 600, color: "#0047AB", whiteSpace: "nowrap", flexShrink: 0, minWidth: "95px", textAlign: "right" }}>
                                  {formatGBP(item.amount)}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                }

                if (sec.isAdjustment) {
                  return (
                    <div
                      key={secKey}
                      style={{
                        border: "1px dashed #cbd5e1",
                        borderRadius: "6px",
                        background: "#f8fafc",
                        marginBottom: "8px",
                        padding: "8px 14px",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "20px",
                        fontSize: "var(--pma-text-base, 13px)",
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0, lineHeight: 1.4 }}>
                        <div style={{ color: "#334155", fontWeight: sec.subtitle ? 600 : 500, fontStyle: sec.subtitle ? "normal" : "italic", fontSize: "var(--pma-text-sm, 12px)" }}>
                          {sec.title}
                        </div>
                        {sec.sourceBadge && (
                          <div style={{ display: "inline-block", marginTop: "3px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, color: "#475569", background: "#e2e8f0", borderRadius: "4px", padding: "1px 6px" }}>
                            {sec.sourceBadge}
                          </div>
                        )}
                        {sec.subtitle && (
                          <div style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", marginTop: "3px", lineHeight: 1.4 }}>
                            {sec.subtitle}
                          </div>
                        )}
                      </div>
                      <span style={{ fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap", flexShrink: 0, minWidth: "95px", textAlign: "right" }}>{formatGBP(sec.amount)}</span>
                    </div>
                  );
                }

                // Flat Section (e.g. Dividends as salary, Making up CoS, Profit share)
                return (
                  <div
                    key={secKey}
                    style={{
                      border: "1px solid #e5e7eb",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      marginBottom: "8px",
                      padding: "10px 14px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "20px",
                      fontWeight: 600,
                      color: "#0047AB",
                      fontSize: "var(--pma-text-md, 14px)",
                      userSelect: "none",
                    }}
                  >
                    <span style={{ flex: 1, minWidth: 0 }}>{sec.title}</span>
                    <span style={{ whiteSpace: "nowrap", flexShrink: 0, minWidth: "95px", textAlign: "right" }}>{formatGBP(sec.amount)}</span>
                  </div>
                );
              })}
              <div className="deep-dive-mobile-spacer" />
            </div>
          ) : (
            /* Render Regular List (Revenue, Expenses, Cash receipts, Net Payroll/HMRC/Pension) */
            <div>
              {filteredItems.length === 0 ? (
                isLoading ? (
                  <DeepDiveSkeleton rows={4} />
                ) : (
                  <div style={{ padding: "2rem 1rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                    No individual items recorded for this period
                  </div>
                )
              ) : (
                filteredItems.map((item, idx) => {
                  const isAdjustment =
                    item.name === "Manual adjustment" ||
                    String(item.name || "").startsWith("Manual adjustment") ||
                    item.name === "Rounding adjustment" ||
                    item.name === "Scenario adjustment" ||
                    item.name === "Manual scenario adjustment";

                  if (isAdjustment) {
                    return (
                      <div
                        key={idx}
                        style={{
                          padding: "8px 16px",
                          borderTop: "1px dashed #cbd5e1",
                          background: "#f8fafc",
                          display: "flex",
                          alignItems: "flex-start",
                          justifyContent: "space-between",
                          gap: "20px",
                          fontSize: "var(--pma-text-sm, 12px)",
                        }}
                      >
                        <div style={{ color: "#64748b", fontStyle: "italic", fontSize: "var(--pma-text-xs, 11.5px)", flex: 1, minWidth: 0, lineHeight: 1.4 }}>
                          {item.name}
                        </div>
                        <div
                          style={{
                            fontWeight: 700,
                            color: "#0047AB",
                            fontSize: "var(--pma-text-base, 13px)",
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                            minWidth: "95px",
                            textAlign: "right",
                          }}
                        >
                          {formatGBP(item.amount)}
                        </div>
                      </div>
                    );
                  }

                  if (item.isTransaction) {
                    const isCashTxn = Boolean(item.isCash);
                    const dateDisplay = isCashTxn && item.paidDate
                      ? (item.date && item.date !== item.paidDate ? `Paid: ${item.paidDate} (Inv: ${item.date})` : `Paid: ${item.paidDate}`)
                      : (item.date || "—");

                    return (
                      <div
                        key={idx}
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          justifyContent: "space-between",
                          gap: "20px",
                          padding: "7px 16px",
                          borderBottom: idx === filteredItems.length - 1 ? "none" : "1px dashed #e2e8f0",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0, paddingRight: "4px" }}>
                          <div style={{ color: "#0f172a", fontWeight: 500, display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                            <span style={{ color: "#64748b", fontSize: "var(--pma-text-2xs, 10.5px)" }}>{dateDisplay}</span>
                            <span>{item.supplier}</span>
                            {item.isUnreconciled && (
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 9px)",
                                  padding: "1px 4px",
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fde68a",
                                  borderRadius: "3px",
                                  fontWeight: 600,
                                }}
                                title="Unreconciled bank transaction"
                              >
                                Pending reconciliation
                              </span>
                            )}
                          </div>
                          {item.ref ? (
                            <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)", marginTop: "1px" }}>
                              Ref: {item.ref}
                              {isCashTxn
                                ? ((item.net !== undefined ? ` • Net: ${formatGBP(item.net)}` : "") + (item.vat > 0 ? ` • VAT: ${formatGBP(item.vat)}` : ""))
                                : (item.vat > 0 ? ` • Gross: ${formatGBP(item.gross)}` : "")
                              }
                            </div>
                          ) : (
                            isCashTxn ? (
                              (item.net !== undefined || item.vat > 0) && (
                                <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)", marginTop: "1px" }}>
                                  {item.net !== undefined ? `Net: ${formatGBP(item.net)}` : ""}{item.vat > 0 ? ` • VAT: ${formatGBP(item.vat)}` : ""}
                                </div>
                              )
                            ) : (
                              item.vat > 0 && (
                                <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)", marginTop: "1px" }}>
                                  Gross: {formatGBP(item.gross)}
                                </div>
                              )
                            )
                          )}
                        </div>
                        <div
                          style={{
                            fontWeight: 600,
                            color: isCashTxn ? "#0047AB" : "#334155",
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                            minWidth: "95px",
                            textAlign: "right",
                          }}
                        >
                          {formatGBP(isCashTxn ? (item.amount !== undefined ? item.amount : -Math.abs(item.gross || 0)) : (item.net !== undefined ? item.net : (item.amount || item.gross || 0)))}
                        </div>
                      </div>
                    );
                  }

                  const hasTxns = Array.isArray(item.transactions) && item.transactions.length > 0;
                  const itemKey = `pop_cat_${idx}_${item.name}`;
                  const isSearchMatchInTxns = Boolean(
                    searchTerm.trim() &&
                    item.transactions?.some(
                      (t) =>
                        (t.supplier && t.supplier.toLowerCase().includes(searchTerm.toLowerCase().trim())) ||
                        (t.ref && t.ref.toLowerCase().includes(searchTerm.toLowerCase().trim()))
                    )
                  );
                  const isExpanded = Boolean(openAccordions[itemKey]) || isSearchMatchInTxns;

                  if (hasTxns) {
                    const unrecCount = item.transactions.filter((t) => t.isUnreconciled).length;
                    const displayedTxns =
                      searchTerm.trim() && !item.name.toLowerCase().includes(searchTerm.toLowerCase().trim())
                        ? item.transactions.filter(
                          (t) =>
                            (t.supplier && t.supplier.toLowerCase().includes(searchTerm.toLowerCase().trim())) ||
                            (t.ref && t.ref.toLowerCase().includes(searchTerm.toLowerCase().trim()))
                        )
                        : item.transactions;

                    return (
                      <div
                        key={idx}
                        style={{
                          borderBottom: idx === filteredItems.length - 1 ? "none" : "1px solid #f1f5f9",
                        }}
                      >
                        <div
                          onClick={() => toggleAccordion(itemKey)}
                          style={{
                            padding: "9px 16px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: "20px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            cursor: "pointer",
                            background: isExpanded ? "#f8fafc" : "transparent",
                            transition: "background 0.15s ease",
                            userSelect: "none",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flex: 1, minWidth: 0, flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 9px)",
                                color: "#64748b",
                                transition: "transform 0.15s ease",
                                transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                                display: "inline-block",
                              }}
                            >
                              ▼
                            </span>
                            <span style={{ fontWeight: 600, color: "#111827" }}>{item.name}</span>
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                padding: "1px 5px",
                                borderRadius: "8px",
                                background: "#f1f5f9",
                                color: "#64748b",
                              }}
                            >
                              {item.transactions.length}
                            </span>
                          </div>
                          <div
                            style={{
                              fontWeight: 700,
                              color: "#0047AB",
                              fontSize: "var(--pma-text-base, 13px)",
                              whiteSpace: "nowrap",
                              flexShrink: 0,
                              minWidth: "95px",
                              textAlign: "right",
                            }}
                          >
                            {formatGBP(item.amount)}
                          </div>
                        </div>

                        {isExpanded && (
                          <div style={{ background: "#f8fafc", padding: "4px 16px 8px 24px", borderTop: "1px solid #f1f5f9" }}>
                            {displayedTxns.map((t, tIdx) => {
                              const isCashTxn = Boolean(t.isCash || item.isCash);
                              const dateDisplay = isCashTxn && t.paidDate
                                ? (t.date && t.date !== t.paidDate ? `Paid: ${t.paidDate} (Inv: ${t.date})` : `Paid: ${t.paidDate}`)
                                : (t.date || "—");

                              return (
                                <div
                                  key={tIdx}
                                  style={{
                                    display: "flex",
                                    alignItems: "flex-start",
                                    justifyContent: "space-between",
                                    gap: "20px",
                                    padding: "5px 0",
                                    borderBottom: tIdx === item.transactions.length - 1 ? "none" : "1px dashed #e2e8f0",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                  }}
                                >
                                  <div style={{ flex: 1, minWidth: 0, paddingRight: "4px" }}>
                                    <div style={{ color: "#0f172a", fontWeight: 500, display: "flex", alignItems: "center", gap: "4px" }}>
                                      <span style={{ color: "#64748b", fontSize: "var(--pma-text-2xs, 10px)" }}>{dateDisplay}</span>
                                      <span>{t.supplier}</span>
                                      {t.isUnreconciled && (
                                        <span
                                          style={{
                                            fontSize: "var(--pma-text-2xs, 9px)",
                                            padding: "1px 4px",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            borderRadius: "3px",
                                            fontWeight: 600,
                                          }}
                                          title="Unreconciled bank transaction"
                                        >
                                          Pending reconciliation
                                        </span>
                                      )}
                                    </div>
                                    {t.ref ? (
                                      <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)" }}>
                                        Ref: {t.ref}
                                        {isCashTxn
                                          ? ((t.net !== undefined ? ` • Net: ${formatGBP(t.net)}` : "") + (t.vat > 0 ? ` • VAT: ${formatGBP(t.vat)}` : ""))
                                          : (t.vat > 0 ? ` • Gross: ${formatGBP(t.gross)}` : "")
                                        }
                                      </div>
                                    ) : (
                                      isCashTxn ? (
                                        (t.net !== undefined || t.vat > 0) && (
                                          <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)" }}>
                                            {t.net !== undefined ? `Net: ${formatGBP(t.net)}` : ""}{t.vat > 0 ? ` • VAT: ${formatGBP(t.vat)}` : ""}
                                          </div>
                                        )
                                      ) : (
                                        t.vat > 0 && (
                                          <div style={{ color: "#94a3b8", fontSize: "var(--pma-text-2xs, 10px)" }}>
                                            Gross: {formatGBP(t.gross)}
                                          </div>
                                        )
                                      )
                                    )}
                                  </div>
                                  <div
                                    style={{
                                      fontWeight: 600,
                                      color: isCashTxn ? "#0047AB" : "#334155",
                                      whiteSpace: "nowrap",
                                      flexShrink: 0,
                                      minWidth: "95px",
                                      textAlign: "right",
                                    }}
                                  >
                                    {formatGBP(isCashTxn ? (t.amount !== undefined ? t.amount : -Math.abs(t.gross || 0)) : (t.net !== undefined ? t.net : (t.amount || t.gross || 0)))}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const hasCashMeta = Boolean(item.payDateStr || item.desc || (item.status && !item.detail));
                  const cashMeta = hasCashMeta ? formatCashPopoverMeta(item) : null;

                  return (
                    <div
                      key={idx}
                      style={{
                        padding: "8px 16px",
                        borderBottom: idx === filteredItems.length - 1 ? "none" : "1px solid #f1f5f9",
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: "20px",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, color: "#111827", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", lineHeight: 1.35 }}>
                          {item.isDirectCost ? (
                            <span style={{ fontWeight: 600, color: "#0f172a" }}>
                              {item.vendor || item.name}
                            </span>
                          ) : canLinkJob(item) ? (
                            <button
                              type="button"
                              onClick={(e) => handleOpenJob(e, item.jobTarget)}
                              title="Open job details"
                              style={jobLinkBtnStyle}
                            >
                              {item.client && item.client !== item.name ? (
                                <>
                                  <span style={{ fontWeight: 600 }}>{item.client}</span>
                                  <span style={{ fontWeight: 500 }}> – {item.name}</span>
                                </>
                              ) : (
                                item.name
                              )}
                            </button>
                          ) : item.client && item.client !== item.name ? (
                            <span>
                              <span style={{ fontWeight: 600, color: "#0f172a" }}>{item.client}</span>
                              <span style={{ color: "#64748b" }}> – {item.name}</span>
                            </span>
                          ) : (
                            <span>{item.name}</span>
                          )}
                          {/* Note: All pill labels/badges removed per user instruction */}
                        </div>

                        {item.isDirectCost && item.jobLabel && (
                          <div style={{ color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", marginTop: "2px", lineHeight: 1.35 }}>
                            {canLinkJob(item) ? (
                              <button
                                type="button"
                                onClick={(e) => handleOpenJob(e, item.jobTarget)}
                                title="Open job details"
                                style={jobLinkBtnStyle}
                              >
                                {item.jobLabel}
                              </button>
                            ) : (
                              item.jobLabel
                            )}
                            {item.billDesc && item.billDesc !== item.vendor && item.billDesc !== item.jobLabel && (
                              <span style={{ color: "#64748b" }}> • {item.billDesc}</span>
                            )}
                          </div>
                        )}

                        {hasCashMeta && (cashMeta?.descPart || cashMeta?.tailText) ? (
                          <div style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)", marginTop: "2px", lineHeight: 1.35 }}>
                            <span>
                              {cashMeta.descPart && (
                                <em style={{ fontStyle: "normal", color: "#475569" }}>{cashMeta.descPart}</em>
                              )}
                              {cashMeta.descPart && cashMeta.tailText && <span> | </span>}
                              {cashMeta.tailText && <span>{cashMeta.tailText}</span>}
                            </span>
                          </div>
                        ) : item.detail ? (
                          <div style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)", marginTop: "2px", lineHeight: 1.35 }}>
                            {item.detail}
                          </div>
                        ) : null}
                      </div>

                      <div
                        style={{
                          fontWeight: 700,
                          color: "#0047AB",
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                          minWidth: "95px",
                          textAlign: "right",
                          fontSize: "var(--pma-text-base, 13px)",
                        }}
                      >
                        {formatGBP(item.amount)}
                      </div>
                    </div>
                  );
                })
              )}
              <div className="deep-dive-mobile-spacer" />
            </div>
          )}
        </div>
        {footerContent ? (
          <div
            style={{
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              padding: "10px 14px",
              flexShrink: 0,
            }}
          >
            {footerContent}
          </div>
        ) : null}
      </div>
    </div>
  );

  return createPortal(popoverMarkup, document.body);
}
