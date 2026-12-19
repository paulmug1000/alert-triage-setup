import React, { useState, useMemo, useEffect, useCallback } from "react";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import OptionAJobAssignModal, { findTopOptionAJobMatch } from "./OptionAJobAssignModal";
import MonthlyContractorCostsGrid, { scoreMonthlyContractorMatch } from "./MonthlyContractorCostsGrid";
import AddContractorModal from "../portal/AddContractorModal";
import {
  checkVendorMismatchForPlacement,
  executeMonthlyContractorBillPlacement,
  VendorMismatchConfirmModal,
  ContractorPlaceholderReplaceModal,
} from "../outgoings/ContractorsRoleExtensions";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { useTriage } from "../../contexts/TriageContext";
import { formatMoney as formatDeepMoney, parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderExpense } from "../../utils/helpers";
import { formatInvoiceDateDdMmmYy } from "../../utils/portalInvoicesHelpers";

function formatPulseShortDate(val) {
  const f = formatInvoiceDateDdMmmYy(val);
  if (!f || f === "—") return "";
  return f.replace(/^0(\d-)/, "$1");
}

function scoreContractorSupplierMatch(contractorName = "", supplierName = "") {
  return scoreMonthlyContractorMatch(contractorName, supplierName);
}

function findTopMonthlyContractorMatch(monthlyContractors = [], supplierName = "") {
  let best = null;
  let bestScore = 0;
  for (const c of monthlyContractors || []) {
    if (!c?.name || !c?.outgoingItemUuid) continue;
    const sc = scoreContractorSupplierMatch(c.name, supplierName);
    if (sc > bestScore) {
      bestScore = sc;
      best = c;
    }
  }
  return bestScore >= 75 && best ? { contractor: best, score: bestScore } : null;
}

/**
 * Compact amber top-bar button shown for Admins & Client Managers when unassigned items exist.
 */
export function UnassignedAssignButton({
  domain = "invoices",
  count = 0,
  netTotal = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onClick,
  style = null,
}) {
  if (!count || count <= 0) return null;
  const label =
    domain === "invoices"
      ? `${count} ${count === 1 ? "invoice" : "invoices"} to assign`
      : domain === "passthrough"
        ? `${count} ${count === 1 ? "pass-through cost" : "pass-through costs"} to assign`
        : `${count} ${count === 1 ? "contractor bill" : "contractor bills"} to assign`;

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`unassigned-assign-btn-${domain}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "7px",
        padding: "6px 12px",
        borderRadius: "999px",
        border: "1.5px solid #f59e0b",
        background: "#fffbeb",
        color: "#92400e",
        fontSize: "12.5px",
        fontWeight: 700,
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontFamily: "inherit",
        boxShadow: "0 1px 2px rgba(245, 158, 11, 0.14)",
        ...(style || {}),
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: "8px",
          height: "8px",
          borderRadius: "50%",
          background: "#d97706",
          flexShrink: 0,
        }}
      />
      <span>{label}</span>
      {typeof netTotal === "number" && Number.isFinite(netTotal) && (
        <span style={{ fontWeight: 600, opacity: 0.85, fontSize: "12px" }}>
          ({formatDeepMoney(netTotal, 0, currencySymbol, thousandsSeparator)})
        </span>
      )}
    </button>
  );
}

function MonthlyContractorPickerDialog({
  isOpen,
  bills = [],
  monthlyContractors = [],
  availableContractorMonths = [],
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  onClose,
  onAssigned,
}) {
  const appGlobals = useOptionalAppGlobals();
  const triageCtx = useTriage();

  const [search, setSearch] = useState("");
  const [selectedContractorId, setSelectedContractorId] = useState("");
  const [selectedYm, setSelectedYm] = useState("");
  const [localContractors, setLocalContractors] = useState([]);
  const [showMonthlyCostsGrid, setShowMonthlyCostsGrid] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [isPlacing, setIsPlacing] = useState(false);
  const [mismatchPrompt, setMismatchPrompt] = useState(null);
  const [replacePrompt, setReplacePrompt] = useState(null);

  const primaryBill = bills[0] || null;
  const totalNet = useMemo(
    () => bills.reduce((sum, b) => sum + (Number(b.netAmount ?? b.amount) || 0), 0),
    [bills]
  );

  const mergedContractors = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const c of [...localContractors, ...(monthlyContractors || [])]) {
      const id = String(c?.outgoingItemUuid || c?.name || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(c);
    }
    return out;
  }, [localContractors, monthlyContractors]);

  const rankedContractors = useMemo(() => {
    const q = search.trim().toLowerCase();
    return mergedContractors
      .map((c) => ({
        contractor: c,
        matchScore: primaryBill ? scoreContractorSupplierMatch(c.name, primaryBill.supplier || primaryBill.client || "") : 0,
      }))
      .filter((entry) => {
        if (!q) return true;
        const hay = `${entry.contractor.name || ""} ${entry.contractor.categoryName || ""}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        return String(a.contractor.name || "").localeCompare(String(b.contractor.name || ""));
      });
  }, [mergedContractors, search, primaryBill]);

  useEffect(() => {
    if (!isOpen) return;
    setSearch("");
    setMismatchPrompt(null);
    setReplacePrompt(null);
    setShowMonthlyCostsGrid(false);
    setAddModalOpen(false);
    setIsPlacing(false);

    const bestMatch = primaryBill
      ? findTopMonthlyContractorMatch(monthlyContractors, primaryBill.supplier || "")
      : null;
    setSelectedContractorId(bestMatch?.contractor?.outgoingItemUuid || "");

    const billRawDate = primaryBill?.recDate || primaryBill?.txnDate || "";
    const billYm = /^\d{4}-\d{2}/.test(String(billRawDate)) ? String(billRawDate).slice(0, 7) : "";
    const monthExists = availableContractorMonths.some((m) => m.ym === billYm);
    if (monthExists) {
      setSelectedYm(billYm);
    } else {
      const firstOpen = availableContractorMonths.find((m) => !m.isReconciled) || availableContractorMonths[0];
      setSelectedYm(firstOpen?.ym || billYm || "");
    }
  }, [isOpen, primaryBill, monthlyContractors, availableContractorMonths]);

  const hasChild = Boolean(mismatchPrompt || replacePrompt || addModalOpen);
  useModalEscape(Boolean(isOpen && !hasChild), () => !isPlacing && onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
  });

  const selectedContractor = useMemo(
    () => mergedContractors.find((c) => c.outgoingItemUuid === selectedContractorId) || null,
    [mergedContractors, selectedContractorId]
  );

  const selectedMonthMeta = useMemo(
    () => availableContractorMonths.find((m) => m.ym === selectedYm) || { ym: selectedYm, label: selectedYm, isReconciled: false },
    [availableContractorMonths, selectedYm]
  );

  const runExecute = useCallback(
    async ({ contractor, periodYm, existingBlocks, mode = "add" }) => {
      if (isPlacing) return;
      setIsPlacing(true);
      const res = await executeMonthlyContractorBillPlacement({
        clientId,
        clientName,
        contractor,
        periodYm,
        existingBlocks,
        bills,
        mode,
        appGlobals,
        triageCtx,
        isSysAdmin,
      });
      setIsPlacing(false);
      if (res?.success) {
        setMismatchPrompt(null);
        setReplacePrompt(null);
        onAssigned?.(bills.map((b) => b.id));
      }
    },
    [isPlacing, clientId, clientName, bills, appGlobals, triageCtx, isSysAdmin, onAssigned]
  );

  const checkPlaceholderAndRun = useCallback(
    (contractor, periodYm, monthLabel, existingBlocks) => {
      const isComm = (b) => String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
      const phBlocks = (existingBlocks || []).filter(
        (b) => b && !isComm(b) && isPlaceholderExpense(b?.appId, b?.description, b?.status)
      );
      const placeholderTotal = phBlocks.reduce((s, b) => s + (parseMoney(b?.amount, thousandsSeparator) || 0), 0);
      if (phBlocks.length > 0 || placeholderTotal > 0.004) {
        setReplacePrompt({
          contractor,
          periodYm,
          monthLabel,
          existingBlocks: existingBlocks || [],
          bills,
          placeholderTotal,
        });
        return;
      }
      runExecute({ contractor, periodYm, existingBlocks: existingBlocks || [], mode: "add" });
    },
    [thousandsSeparator, bills, runExecute]
  );

  const handleConfirmAssign = () => {
    if (!selectedContractor || !selectedYm || bills.length === 0 || isPlacing) return;
    const rawBlocks = selectedContractor?.blocksByYm?.[selectedYm];
    const existingBlocks = Array.isArray(rawBlocks) ? rawBlocks : [];
    const mismatchedBills = checkVendorMismatchForPlacement(selectedContractor.name, bills);
    if (mismatchedBills.length > 0) {
      setMismatchPrompt({
        contractor: selectedContractor,
        periodYm: selectedYm,
        monthLabel: selectedMonthMeta.label || selectedYm,
        existingBlocks,
        bills,
        mismatchedBills,
      });
      return;
    }
    checkPlaceholderAndRun(selectedContractor, selectedYm, selectedMonthMeta.label || selectedYm, existingBlocks);
  };

  if (!isOpen) return null;

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Assign to monthly contractor"
        onClick={() => !isPlacing && onClose?.()}
        style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.55)",
          zIndex: 10045,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "16px",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            width: showMonthlyCostsGrid ? "min(96vw, 1180px)" : "min(96vw, 620px)",
            maxHeight: showMonthlyCostsGrid ? "min(90vh, 840px)" : "min(86vh, 720px)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxShadow: "0 24px 50px rgba(15, 23, 42, 0.28)",
            border: "1px solid #cbd5e1",
          }}
        >
          {/* Header */}
          <div
            style={{
              padding: "14px 18px",
              background: "#0047AB",
              color: "#ffffff",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "12px",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700 }}>
                {`Assign ${bills.length} ${bills.length === 1 ? "bill" : "bills"} to monthly contractor`}
              </h3>
              <div style={{ fontSize: "12px", opacity: 0.9, marginTop: "2px" }}>
                {bills.length === 1 && primaryBill?.supplier ? `${primaryBill.supplier} · ` : ""}
                {`Total net: ${formatDeepMoney(totalNet, 2, currencySymbol, thousandsSeparator)}`}
                {bills.length === 1 && formatPulseShortDate(primaryBill?.recDate || primaryBill?.txnDate)
                  ? ` · ${formatPulseShortDate(primaryBill?.recDate || primaryBill?.txnDate)}`
                  : ""}
              </div>
            </div>
            <button
              type="button"
              disabled={isPlacing}
              onClick={() => onClose?.()}
              aria-label="Close modal"
              style={{
                background: "rgba(255,255,255,0.16)",
                border: "none",
                borderRadius: "6px",
                color: "#ffffff",
                fontSize: "16px",
                width: "30px",
                height: "30px",
                cursor: isPlacing ? "not-allowed" : "pointer",
              }}
            >
              ✕
            </button>
          </div>

          {/* Month selector */}
          <div
            style={{
              padding: "12px 18px",
              background: "#f8fafc",
              borderBottom: "1px solid #e2e8f0",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "10px",
            }}
          >
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>
              <span>Target month</span>
              <select
                value={selectedYm}
                onChange={(e) => setSelectedYm(e.target.value)}
                style={{
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0f172a",
                  fontSize: "12.5px",
                  fontWeight: 600,
                }}
              >
                {availableContractorMonths.map((m) => (
                  <option key={m.ym} value={m.ym}>
                    {`${m.label || m.ym}${m.isReconciled ? " (reconciled)" : ""}`}
                  </option>
                ))}
              </select>
            </label>

            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                data-testid="toggle-view-monthly-costs"
                aria-expanded={showMonthlyCostsGrid}
                onClick={() => setShowMonthlyCostsGrid((v) => !v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: showMonthlyCostsGrid ? "#0047AB" : "#eff6ff",
                  color: showMonthlyCostsGrid ? "#ffffff" : "#0047AB",
                  fontSize: "12px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <line x1="3" y1="9" x2="21" y2="9" />
                  <line x1="3" y1="15" x2="21" y2="15" />
                  <line x1="9" y1="3" x2="9" y2="21" />
                  <line x1="15" y1="3" x2="15" y2="21" />
                </svg>
                <span>{showMonthlyCostsGrid ? "Hide monthly costs" : "View monthly costs"}</span>
              </button>

              <button
                type="button"
                onClick={() => setAddModalOpen(true)}
                style={{
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "12px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                + Add new contractor
              </button>
            </div>
          </div>

          {selectedMonthMeta?.isReconciled && (
            <div style={{ margin: "10px 18px 0", padding: "8px 12px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12px", fontWeight: 600 }}>
              This month is already reconciled. Check before placing the bill here or choose an open month.
            </div>
          )}

          {/* Contractor search */}
          <div style={{ padding: "10px 18px", borderBottom: "1px solid #f1f5f9" }}>
            <DeferredSearchInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              showClearButton
              placeholder="Search monthly contractors..."
              style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
            />
          </div>

          {/* Contractor list or monthly costs context grid */}
          <div style={{ flex: "1 1 auto", overflowY: "auto", padding: "10px 18px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {showMonthlyCostsGrid ? (
              <MonthlyContractorCostsGrid
                monthlyContractors={mergedContractors}
                availableContractorMonths={availableContractorMonths}
                selectedContractorId={selectedContractorId}
                selectedYm={selectedYm}
                search={search}
                supplierHint={primaryBill?.supplier || primaryBill?.client || ""}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                canSelectReconciled={true}
                onSelectContractor={setSelectedContractorId}
                onSelectMonth={setSelectedYm}
                onSelectCell={(cId, ym) => {
                  setSelectedContractorId(cId);
                  setSelectedYm(ym);
                }}
              />
            ) : rankedContractors.length === 0 ? (
              <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                No monthly contractors found. Add a new contractor above to place this bill.
              </div>
            ) : (
              rankedContractors.map(({ contractor, matchScore }) => {
                const isSelected = contractor.outgoingItemUuid === selectedContractorId;
                const isMatch = matchScore >= 75;
                return (
                  <button
                    key={contractor.outgoingItemUuid || contractor.name}
                    type="button"
                    onClick={() => setSelectedContractorId(contractor.outgoingItemUuid)}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: isSelected ? "2px solid #0047AB" : isMatch ? "1.5px solid #93c5fd" : "1px solid #e2e8f0",
                      background: isSelected ? "#eff6ff" : isMatch ? "#f8fbff" : "#ffffff",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>{contractor.name}</span>
                        {isMatch && (
                          <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" }}>
                            Potential match
                          </span>
                        )}
                      </div>
                      {contractor.categoryName && (
                        <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>{contractor.categoryName}</div>
                      )}
                    </div>
                    <span style={{ fontSize: "12px", fontWeight: 700, color: isSelected ? "#0047AB" : "#64748b", whiteSpace: "nowrap" }}>
                      {isSelected ? "Selected" : "Select"}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {/* Footer */}
          <div style={{ padding: "12px 18px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
            <div style={{ fontSize: "12.5px", color: "#475569", minWidth: 0 }}>
              {selectedContractor && selectedYm ? (
                <span>
                  Selected:{" "}
                  <strong style={{ color: "#0f172a" }}>{selectedContractor.name}</strong>
                  {` · ${selectedMonthMeta.label || selectedYm}`}
                </span>
              ) : (
                <span style={{ color: "#64748b" }}>Select a contractor and target month</span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                disabled={isPlacing}
                onClick={() => onClose?.()}
                style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!selectedContractor || !selectedYm || isPlacing}
                onClick={handleConfirmAssign}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: !selectedContractor || !selectedYm ? "#94a3b8" : "#0047AB",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: 700,
                  cursor: !selectedContractor || !selectedYm || isPlacing ? "not-allowed" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {isPlacing && <Spinner size={12} color="#ffffff" />}
                <span>Assign to contractor</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {addModalOpen && (
        <AddContractorModal
          clientId={clientId}
          clientName={clientName}
          initialName={primaryBill?.supplier || ""}
          initialVat={Math.abs(Number(primaryBill?.vatAmount) || 0) > 0.005 ? "Yes" : "No"}
          onClose={() => setAddModalOpen(false)}
          onSuccess={(newItem) => {
            setAddModalOpen(false);
            if (newItem?.outgoingItemUuid || newItem?.id) {
              const normalized = {
                outgoingItemUuid: newItem.outgoingItemUuid || newItem.id,
                name: newItem.name || primaryBill?.supplier || "New contractor",
                categoryName: newItem.categoryName || "",
                vat: newItem.vat || "Yes",
                blocksByYm: {},
              };
              setLocalContractors((prev) => [normalized, ...prev]);
              setSelectedContractorId(normalized.outgoingItemUuid);
            }
          }}
        />
      )}

      <VendorMismatchConfirmModal
        prompt={mismatchPrompt}
        saving={isPlacing}
        onCancel={() => setMismatchPrompt(null)}
        onConfirm={() => {
          if (!mismatchPrompt) return;
          const ctx = mismatchPrompt;
          setMismatchPrompt(null);
          checkPlaceholderAndRun(ctx.contractor, ctx.periodYm, ctx.monthLabel, ctx.existingBlocks);
        }}
      />

      <ContractorPlaceholderReplaceModal
        prompt={replacePrompt}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        saving={isPlacing}
        onCancel={() => setReplacePrompt(null)}
        onSelectMode={(mode) => {
          if (!replacePrompt) return;
          runExecute({
            contractor: replacePrompt.contractor,
            periodYm: replacePrompt.periodYm,
            existingBlocks: replacePrompt.existingBlocks,
            mode,
          });
        }}
      />
    </>
  );
}

/**
 * Self-contained lightweight modal for assigning unassigned Invoices, Contractor bills,
 * or Pass-through costs without mounting heavy background tables or Pulse toolbar icons.
 */
export default function UnassignedItemsModal({
  isOpen = false,
  domain = "invoices", // "invoices" | "contractors" | "passthrough"
  items = [],
  jobsById = {},
  monthlyContractors = [],
  availableContractorMonths = [],
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isLoading = false,
  isSysAdmin = false,
  onClose,
  onOpenItemDetails = null,
  onCreateNewJob = null,
  onMutated = null,
}) {
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [jobPickerState, setJobPickerState] = useState(null); // { items, preselectedJob }
  const [contractorPickerBills, setContractorPickerBills] = useState(null); // Array | null

  const isInvoice = domain === "invoices";
  const isContractors = domain === "contractors";

  useEffect(() => {
    if (!isOpen) {
      setSelectedKeys(new Set());
      setSearchTerm("");
      setJobPickerState(null);
      setContractorPickerBills(null);
    }
  }, [isOpen]);

  // Prune any selected IDs that were removed after assignment
  useEffect(() => {
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      const liveIds = new Set(items.map((it) => it.id));
      const next = new Set();
      for (const id of prev) {
        if (liveIds.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  const hasSubModal = Boolean(jobPickerState || contractorPickerBills);
  useModalEscape(Boolean(isOpen && !hasSubModal), () => onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
  });

  const title = isInvoice
    ? "Assign invoices"
    : isContractors
      ? "Assign contractor costs"
      : "Assign pass-through costs";

  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => {
      const hay = `${it.client || ""} ${it.supplier || ""} ${it.invoiceNo || ""} ${it.reference || ""} ${it.displayDescription || ""} ${it.description || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [items, searchTerm]);

  // Memoized fuzzy suggestions — prevents O(bills × jobs) recomputation on every render
  const suggestionsById = useMemo(() => {
    const map = new Map();
    const itemType = isInvoice ? "invoice" : "directCost";
    for (const it of items) {
      const jobMatch = findTopOptionAJobMatch(itemType, it, jobsById);
      const contractorMatch = isContractors
        ? findTopMonthlyContractorMatch(monthlyContractors, it.supplier || "")
        : null;
      map.set(it.id, { jobMatch, contractorMatch });
    }
    return map;
  }, [items, jobsById, monthlyContractors, isInvoice, isContractors]);

  const selectedItems = useMemo(
    () => items.filter((it) => selectedKeys.has(it.id)),
    [items, selectedKeys]
  );

  const totalUnassignedNet = useMemo(
    () => items.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0),
    [items]
  );

  const selectedTotalNet = useMemo(
    () => selectedItems.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0),
    [selectedItems]
  );

  const toggleItem = (id) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAll = () => {
    if (filteredItems.length > 0 && filteredItems.every((it) => selectedKeys.has(it.id))) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(filteredItems.map((it) => it.id)));
    }
  };

  if (!isOpen) return null;

  const allFilteredSelected =
    filteredItems.length > 0 && filteredItems.every((it) => selectedKeys.has(it.id));

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={() => onClose?.()}
        style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.52)",
          zIndex: 10030,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "18px",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "#f8fafc",
            borderRadius: "14px",
            width: "min(96vw, 1180px)",
            maxHeight: "min(90vh, 860px)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxShadow: "0 24px 56px rgba(15, 23, 42, 0.34)",
            border: "1px solid #cbd5e1",
          }}
        >
          {/* Clean Modal Header (zero Pulse toolbar icons) */}
          <div
            style={{
              padding: "14px 20px",
              background: "#ffffff",
              borderBottom: "1px solid #e2e8f0",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", minWidth: 0 }}>
              <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
                {title}
              </h2>
              {clientName && (
                <span
                  style={{
                    fontSize: "12.5px",
                    fontWeight: 600,
                    color: "#0047AB",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    borderRadius: "999px",
                    padding: "2px 10px",
                  }}
                >
                  {clientName}
                </span>
              )}
              <span style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 600 }}>
                {`${items.length} remaining · ${formatDeepMoney(totalUnassignedNet, 2, currencySymbol, thousandsSeparator)} excl. VAT`}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                onClick={() => onClose?.()}
                style={{
                  padding: "6px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Done
              </button>
              <button
                type="button"
                onClick={() => onClose?.()}
                aria-label="Close modal"
                style={{
                  width: "32px",
                  height: "32px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "16px",
                  lineHeight: 1,
                  cursor: "pointer",
                }}
              >
                ✕
              </button>
            </div>
          </div>

          {/* Search & Select all bar */}
          {items.length > 0 && (
            <div
              style={{
                padding: "10px 20px",
                background: "#ffffff",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                flexWrap: "wrap",
              }}
            >
              <DeferredSearchInput
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                showClearButton
                placeholder={isInvoice ? "Search client, invoice number or description..." : "Search supplier, reference or description..."}
                style={{
                  flex: "1 1 280px",
                  maxWidth: "420px",
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "12.5px",
                }}
              />
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <button
                  type="button"
                  onClick={handleToggleAll}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    color: "#334155",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {allFilteredSelected ? "Clear selection" : "Select all"}
                </button>
              </div>
            </div>
          )}

          {/* Body: responsive card grid */}
          <div style={{ flex: "1 1 auto", overflowY: "auto", padding: "16px 20px" }}>
            {isLoading && items.length === 0 ? (
              <div style={{ padding: "48px 16px", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px", color: "#64748b", fontSize: "13px" }}>
                <Spinner size={22} color="#0047AB" />
                <span>Loading unassigned items...</span>
              </div>
            ) : items.length === 0 ? (
              <div style={{ padding: "56px 16px", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
                <div style={{ fontSize: "16px", fontWeight: 700, color: "#15803d" }}>All items have been assigned</div>
                <div style={{ fontSize: "13px", color: "#64748b" }}>
                  There are no unassigned {isInvoice ? "invoices" : isContractors ? "contractor bills" : "pass-through costs"} remaining for this client.
                </div>
                <button
                  type="button"
                  onClick={() => onClose?.()}
                  style={{ marginTop: "6px", padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
                >
                  Done
                </button>
              </div>
            ) : filteredItems.length === 0 ? (
              <div style={{ padding: "40px 16px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                No unassigned items match your search.
              </div>
            ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))",
                  gap: "12px",
                }}
              >
                {filteredItems.map((it) => {
                  const isSelected = selectedKeys.has(it.id);
                  const { jobMatch, contractorMatch } = suggestionsById.get(it.id) || {};
                  const netVal = Number(it.netAmount ?? it.amount) || 0;
                  const grossVal = Number(it.grossAmount ?? netVal) || netVal;
                  const rawDate = isInvoice ? it.sendDate : (it.recDate || it.txnDate);
                  const displayDate = formatPulseShortDate(rawDate) || "—";
                  const party = isInvoice ? (it.client || "Unknown client") : (it.supplier || "Unknown supplier");
                  const refLine = isInvoice
                    ? [it.displayRef || it.invoiceNo, it.reference].filter(Boolean).join(" · ")
                    : [it.reference].filter(Boolean).join(" · ");
                  const descLine = String(it.displayDescription || it.description || it.lineSummary || "").trim();
                  const isCredit = Boolean(it.isCreditNote || netVal < -0.005);

                  return (
                    <div
                      key={it.id}
                      style={{
                        background: isSelected ? "#eff6ff" : "#ffffff",
                        border: isSelected ? "1.5px solid #0047AB" : "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "12px 14px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
                      }}
                    >
                      {/* Top row: checkbox + party + amount */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                        <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer", minWidth: 0, flex: 1 }}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleItem(it.id)}
                            style={{ marginTop: "3px", flexShrink: 0 }}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{party}</span>
                              {isCredit && (
                                <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca" }}>
                                  Credit
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                              {displayDate}
                              {refLine ? ` · ${refLine}` : ""}
                            </div>
                          </div>
                        </label>

                        <div style={{ textAlign: "right", flexShrink: 0 }}>
                          <div style={{ fontSize: "14px", fontWeight: 800, color: isCredit ? "#b91c1c" : "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                            {formatDeepMoney(netVal, 2, currencySymbol, thousandsSeparator)}
                          </div>
                          {Math.abs(grossVal - netVal) > 0.005 && (
                            <div style={{ fontSize: "11px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                              {`${formatDeepMoney(grossVal, 2, currencySymbol, thousandsSeparator)} incl. VAT`}
                            </div>
                          )}
                        </div>
                      </div>

                      {descLine && (
                        <div style={{ fontSize: "12px", color: "#475569", lineHeight: 1.35, maxHeight: "34px", overflow: "hidden" }}>
                          {descLine}
                        </div>
                      )}

                      {/* Potential match quick suggestion */}
                      {(jobMatch || contractorMatch) && (
                        <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                          {contractorMatch && (
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", background: "#f0f7ff", border: "1px solid #bfdbfe", borderRadius: "6px", padding: "5px 8px", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", whiteSpace: "nowrap" }}>
                                Potential match
                              </span>
                              <button
                                type="button"
                                onClick={() => setContractorPickerBills([it])}
                                style={{ background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "11.5px", fontWeight: 700, cursor: "pointer", textAlign: "right" }}
                              >
                                {`${contractorMatch.contractor.name} →`}
                              </button>
                            </div>
                          )}
                          {jobMatch && (
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", background: "#f0f7ff", border: "1px solid #bfdbfe", borderRadius: "6px", padding: "5px 8px", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", whiteSpace: "nowrap" }}>
                                Potential match
                              </span>
                              <button
                                type="button"
                                onClick={() => setJobPickerState({ items: [it], preselectedJob: jobMatch.job })}
                                style={{ background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "11.5px", fontWeight: 700, cursor: "pointer", textAlign: "right" }}
                              >
                                {`${jobMatch.job.client} — ${jobMatch.job.jobName} →`}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Action buttons */}
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap", marginTop: "auto", paddingTop: "6px", borderTop: "1px solid #f1f5f9" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          {isContractors && (
                            <button
                              type="button"
                              onClick={() => setContractorPickerBills([it])}
                              style={{
                                padding: "5px 9px",
                                borderRadius: "6px",
                                border: "1px solid #0047AB",
                                background: "#eff6ff",
                                color: "#0047AB",
                                fontSize: "11.5px",
                                fontWeight: 700,
                                cursor: "pointer",
                              }}
                            >
                              Assign to monthly contractor
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setJobPickerState({ items: [it], preselectedJob: null })}
                            style={{
                              padding: "5px 9px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0f172a",
                              fontSize: "11.5px",
                              fontWeight: 700,
                              cursor: "pointer",
                            }}
                          >
                            Assign to a job
                          </button>
                        </div>

                        {typeof onOpenItemDetails === "function" && (
                          <button
                            type="button"
                            onClick={() => onOpenItemDetails(it)}
                            style={{
                              background: "none",
                              border: "none",
                              padding: "2px 4px",
                              color: "#64748b",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              cursor: "pointer",
                              textDecoration: "underline",
                            }}
                          >
                            Details
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sticky multi-select footer action bar */}
          {selectedItems.length > 0 && (
            <div
              style={{
                padding: "12px 20px",
                background: "#0047AB",
                color: "#ffffff",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px" }}>
                <span style={{ fontWeight: 700, background: "rgba(255,255,255,0.2)", padding: "2px 8px", borderRadius: "999px" }}>
                  {`${selectedItems.length} selected`}
                </span>
                <span>
                  {`Total net: ${formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}`}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {isContractors && (
                  <button
                    type="button"
                    onClick={() => setContractorPickerBills(selectedItems)}
                    style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid rgba(255,255,255,0.45)", background: "rgba(255,255,255,0.14)", color: "#ffffff", fontSize: "12.5px", fontWeight: 700, cursor: "pointer" }}
                  >
                    Assign to monthly contractor
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setJobPickerState({ items: selectedItems, preselectedJob: null })}
                  style={{ padding: "6px 12px", borderRadius: "6px", border: "none", background: "#ffffff", color: "#0047AB", fontSize: "12.5px", fontWeight: 700, cursor: "pointer" }}
                >
                  Assign to a job
                </button>
                {isInvoice && selectedItems.length === 1 && typeof onCreateNewJob === "function" && (
                  <button
                    type="button"
                    onClick={() => onCreateNewJob(selectedItems[0])}
                    style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid rgba(255,255,255,0.45)", background: "transparent", color: "#ffffff", fontSize: "12.5px", fontWeight: 700, cursor: "pointer" }}
                  >
                    + Create new job
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Jobs-format picker modal */}
      {jobPickerState && (
        <OptionAJobAssignModal
          isOpen={true}
          itemType={isInvoice ? "invoice" : "directCost"}
          items={jobPickerState.items}
          preselectedJob={jobPickerState.preselectedJob}
          jobsById={jobsById}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSysAdmin={isSysAdmin}
          onClose={() => setJobPickerState(null)}
          onCreateNewJob={
            isInvoice && typeof onCreateNewJob === "function"
              ? (inv) => {
                  setJobPickerState(null);
                  onCreateNewJob(inv);
                }
              : null
          }
          onAssigned={async () => {
            setJobPickerState(null);
            setSelectedKeys(new Set());
            await onMutated?.();
          }}
        />
      )}

      {/* Monthly contractor & month picker modal */}
      {isContractors && contractorPickerBills && (
        <MonthlyContractorPickerDialog
          isOpen={true}
          bills={contractorPickerBills}
          monthlyContractors={monthlyContractors}
          availableContractorMonths={availableContractorMonths}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSysAdmin={isSysAdmin}
          onClose={() => setContractorPickerBills(null)}
          onAssigned={async () => {
            setContractorPickerBills(null);
            setSelectedKeys(new Set());
            await onMutated?.();
          }}
        />
      )}
    </>
  );
}
