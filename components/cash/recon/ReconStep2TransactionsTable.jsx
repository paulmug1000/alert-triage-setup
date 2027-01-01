import React, { useState, useMemo, useEffect, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../../utils/searchHelpers";
import Spinner from "../../Spinner";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { toast } from "../../../utils/toastManager";
import { formatDateDMmmYy } from "../../../utils/cashflowComparisonHelpers";
import { detectHmrcTaxReference } from "../../../utils/bankReconRulesAndLearningEngine";
import ReconSplitTransactionModal from "./ReconSplitTransactionModal";
import {
  VALID_RECON_CATEGORIES,
  isSplitTx,
  formatSignedReconGBP,
  getTxSignedAmount,
  getResolvedTxCategory,
  normalizePayeeKey,
  assignReconciledRowNums,
  serializeUnreconItemsForSave,
} from "./reconWorkflowUtils";

function SearchableOptionSelect({
  value,
  options,
  placeholder = "Select...",
  onChange,
  disabled = false,
  minWidth = "140px",
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const handleEsc = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const parsedSearch = compileSearchQuery(query);
    if (parsedSearch.isEmpty) return options;
    return options.filter((opt) => matchesCompiledSearchQuery(opt, parsedSearch));
  }, [options, query]);

  return (
    <div ref={containerRef} style={{ position: "relative", minWidth }}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          setQuery("");
          setOpen((prev) => !prev);
        }}
        style={{
          width: "100%",
          padding: "5px 8px",
          borderRadius: "6px",
          border: value ? "1px solid #cbd5e1" : "1px solid #f59e0b",
          background: value ? "#ffffff" : "#fffbeb",
          color: value ? "#0f172a" : "#92400e",
          fontSize: "12px",
          fontWeight: value ? "500" : "600",
          textAlign: "left",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "6px",
          cursor: disabled ? "not-allowed" : "pointer",
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {value || placeholder}
        </span>
        <span style={{ fontSize: "10px", color: "#64748b", flexShrink: 0 }}>▾</span>
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            minWidth: "210px",
            maxWidth: "280px",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(15, 23, 42, 0.14)",
            zIndex: 50,
            padding: "6px",
          }}
        >
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search..."
            style={{
              width: "100%",
              padding: "5px 8px",
              marginBottom: "6px",
              border: "1px solid #cbd5e1",
              borderRadius: "5px",
              fontSize: "12px",
              boxSizing: "border-box",
            }}
          />
          <div style={{ maxHeight: "200px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "2px" }}>
            {filtered.length === 0 ? (
              <div style={{ padding: "6px 8px", fontSize: "11.5px", color: "#64748b" }}>No matches</div>
            ) : (
              filtered.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => {
                    onChange(opt);
                    setOpen(false);
                  }}
                  style={{
                    padding: "5px 8px",
                    borderRadius: "5px",
                    border: "none",
                    background: opt === value ? "#eff6ff" : "transparent",
                    color: opt === value ? "#1d4ed8" : "#0f172a",
                    fontSize: "12px",
                    fontWeight: opt === value ? "600" : "400",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  {opt}
                </button>
              ))
            )}
          </div>
          <div style={{ borderTop: "1px solid #f1f5f9", marginTop: "4px", paddingTop: "4px", textAlign: "right" }}>
            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ border: "none", background: "none", color: "#64748b", fontSize: "11px", cursor: "pointer" }}
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ReconStep2TransactionsTable({
  clientId,
  clientName,
  reconData,
  bankTxns,
  unreconItems,
  isAdmin = false,
  isReadOnly = false,
  canViewSalaries = true,
  onReconRefresh,
  onOpenRulesDrawer,
  onTxnsUpdated,
  onBack,
  onContinue,
}) {
  const tabName = reconData?.reconTabName || "";
  const plOptions = useMemo(() => {
    const raw = Array.isArray(reconData?.plAccountOptions) ? reconData.plAccountOptions : [];
    return raw.map((o) => String(typeof o === "string" ? o : o?.label || o?.name || "").trim()).filter(Boolean);
  }, [reconData?.plAccountOptions]);

  const cashUnrecon = useMemo(
    () => (unreconItems || []).filter((u) => !u?.isNonCash),
    [unreconItems]
  );
  const nonCashUnrecon = useMemo(
    () => (unreconItems || []).filter((u) => Boolean(u?.isNonCash)),
    [unreconItems]
  );

  const combinedRows = useMemo(() => {
    const rec = (bankTxns || [])
      .map((t, origIdx) => ({ t, origIdx }))
      .filter(({ t }) => t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted")
      .map(({ t, origIdx }) => ({ ...t, _uid: `rec_${t.rowNum ?? origIdx}`, _kind: "reconciled", _origIdx: origIdx }));
    const unrec = (unreconItems || []).map((u, idx) => ({
      ...u,
      _uid: `unrec_${u.id ?? idx}`,
      _kind: u.isNonCash ? "non_cash" : "unreconciled",
      _origIdx: idx,
    }));
    return [...rec, ...unrec];
  }, [bankTxns, unreconItems]);

  const needsReviewRows = useMemo(
    () =>
      combinedRows.filter((r) => {
        const cat = getResolvedTxCategory(r);
        if (r.isNew) return true;
        if (typeof r.confidence === "number" && r.confidence > 0 && r.confidence < 0.80) return true;
        if (isSplitTx(r)) {
          return (
            r._kind === "unreconciled" &&
            Array.isArray(r.splits) &&
            r.splits.some(
              (leg) =>
                String(leg?.cash_category || leg?.cashCategory || "") === "Outgoings" &&
                !String(leg?.pl_category || leg?.plCategory || "").trim()
            )
          );
        }
        if (r._kind === "non_cash") return !String(r.plCategory || "").trim();
        if (!cat) return true;
        if (r._kind === "unreconciled" && cat === "Outgoings" && !String(r.plCategory || "").trim()) return true;
        return false;
      }),
    [combinedRows]
  );

  const [filterMode, setFilterMode] = useState("all");
  const [accountFilter, setAccountFilter] = useState("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [selectedUids, setSelectedUids] = useState(() => new Set());
  const [bulkCategory, setBulkCategory] = useState("Outgoings");
  const [saving, setSaving] = useState(false);
  const [payeeSuggestion, setPayeeSuggestion] = useState(null);
  const [splitTargetTx, setSplitTargetTx] = useState(null);

  useEffect(() => {
    setSelectedUids(new Set());
    setPayeeSuggestion(null);
    setFilterMode("all");
    setAccountFilter("ALL");
    setCategoryFilter("ALL");
    setSearch("");
  }, [clientName, tabName]);

  const accountsList = useMemo(() => {
    const s = new Set();
    for (const r of combinedRows) {
      if (r.accountName) s.add(r.accountName);
    }
    return [...s].sort();
  }, [combinedRows]);

  const visibleRows = useMemo(() => {
    const parsedSearch = compileSearchQuery(search);
    return combinedRows.filter((r) => {
      if (filterMode === "review" && !needsReviewRows.some((nr) => nr._uid === r._uid)) return false;
      if (filterMode === "unreconciled" && r._kind !== "unreconciled") return false;
      if (filterMode === "non_cash" && r._kind !== "non_cash") return false;
      if (accountFilter !== "ALL" && r.accountName !== accountFilter) return false;
      if (categoryFilter !== "ALL") {
        const resCat = getResolvedTxCategory(r);
        if (categoryFilter === "[Split]") {
          if (!isSplitTx(r)) return false;
        } else if (isSplitTx(r)) {
          const matchesLeg = Array.isArray(r.splits) && r.splits.some(
            (l) => String(l?.cash_category || l?.cashCategory || "").trim() === categoryFilter
          );
          if (!matchesLeg) return false;
        } else if (resCat !== categoryFilter) {
          return false;
        }
      }
      if (!parsedSearch.isEmpty) {
        const splitFields = isSplitTx(r) && Array.isArray(r.splits)
          ? r.splits.flatMap((l) => [l?.cash_category || l?.cashCategory, l?.pl_category || l?.plCategory, l?.note])
          : [];
        const fields = [r.date, formatDateDMmmYy(r.date), r.payee, r.particulars, r.reference, r.category, r.plCategory, ...splitFields];
        const numericAmounts = [
          r.amount,
          ...(isSplitTx(r) && Array.isArray(r.splits) ? r.splits.map((l) => l?.amount) : []),
        ].filter((n) => n !== undefined && n !== null && n !== "");
        if (!matchesCompiledSearchQuery(fields, parsedSearch, { numericAmounts })) return false;
      }
      return true;
    });
  }, [combinedRows, filterMode, needsReviewRows, accountFilter, categoryFilter, search]);

  const fmtErr = (msg, fallback) => (isAdmin ? msg || fallback : sanitizeSpreadsheetTerms(msg || fallback));

  const persistLists = async (nextBank, nextUnrecon, { learnPayeeRule = false } = {}) => {
    const reconciledOnly = assignReconciledRowNums(
      (nextBank || []).filter(
        (t) => t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted"
      )
    );
    const saveTx = fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "sync_recon_bank_transactions",
        clientId,
        clientName,
        tabName,
        transactions: reconciledOnly,
        learnPayeeRule: Boolean(learnPayeeRule),
      }),
    }).then((r) => r.json());

    const saveUnrec = fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "sync_recon_unreconciled_items",
        clientId,
        clientName,
        tabName,
        unreconciledItems: serializeUnreconItemsForSave(nextUnrecon || []),
      }),
    }).then((r) => r.json());

    const [txRes, unrecRes] = await Promise.all([saveTx, saveUnrec]);
    if (!txRes?.success) throw new Error(txRes?.error || "Failed to save transactions.");
    if (!unrecRes?.success) throw new Error(unrecRes?.error || "Failed to save unreconciled lines.");
    onTxnsUpdated?.(reconciledOnly, nextUnrecon || []);
  };

  const applyCashflowCategoryToUnrecon = (u, nextCat) => {
    if (!u || u.isNonCash) return u;
    const keepPl = nextCat === "Outgoings" ? (u.plCategory || "") : "";
    return { ...u, category: nextCat, cashflowCategory: nextCat, plCategory: keepPl };
  };

  const handleUpdateSingleCategory = async (row, nextCategory) => {
    if (isReadOnly || !nextCategory) return;
    setSaving(true);
    try {
      if (row._kind === "reconciled") {
        const nextBank = (bankTxns || []).map((t, idx) =>
          idx === row._origIdx ? { ...t, category: nextCategory, cashflowCategory: nextCategory, splits: [] } : t
        );
        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_recon_transaction_category",
            clientId,
            clientName,
            tabName,
            rowNum: row.rowNum,
            category: nextCategory,
            expectedTx: {
              date: row.date || "",
              accountName: row.accountName || "",
              payee: row.payee || "",
              particulars: row.particulars || "",
              reference: row.reference || "",
              outAmount: row.outAmount ?? row.outAmt ?? "",
              inAmount: row.inAmount ?? row.inAmt ?? "",
              previousCategory: getResolvedTxCategory(row),
            },
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || json?.success === false) {
          throw new Error(json?.error || "Failed to update transaction category.");
        }
        onTxnsUpdated?.(nextBank, unreconItems || []);
      } else {
        const nextUnrecon = (unreconItems || []).map((u, idx) =>
          idx === row._origIdx ? { ...applyCashflowCategoryToUnrecon(u, nextCategory), splits: [] } : u
        );
        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "sync_recon_unreconciled_items",
            clientId,
            clientName,
            tabName,
            unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || json?.success === false) {
          throw new Error(json?.error || "Failed to update unreconciled item category.");
        }
        onTxnsUpdated?.(bankTxns || [], nextUnrecon);
      }

      const normKey = normalizePayeeKey(row.payee);
      if (normKey && row._kind !== "non_cash") {
        const signed = getTxSignedAmount(row);
        const isInflow = signed > 0;
        const peers = combinedRows.filter(
          (r) =>
            r._uid !== row._uid &&
            r._kind !== "non_cash" &&
            !isSplitTx(r) &&
            !isRestrictedReconRow(r) &&
            normalizePayeeKey(r.payee) === normKey &&
            (getTxSignedAmount(r) > 0) === isInflow &&
            getResolvedTxCategory(r) !== nextCategory
        );
        const hmrcHint = detectHmrcTaxReference(row);
        setPayeeSuggestion({
          payeeLabel: row.payee || normKey,
          normKey,
          category: nextCategory,
          plCategory: row.plCategory || "",
          vatApplies: row.vatApplies || "",
          accountName: row.accountName || "",
          direction: isInflow ? "inflow" : "outflow",
          referenceMatchMode: hmrcHint ? hmrcHint.taxKind : "any",
          count: peers.length,
        });
      }
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to update category."));
    } finally {
      setSaving(false);
    }
  };

  const handleApplyPayeeRule = async () => {
    if (!payeeSuggestion || isReadOnly) return;
    setSaving(true);
    try {
      const {
        normKey,
        category,
        payeeLabel,
        plCategory,
        vatApplies,
        direction,
        referenceMatchMode,
        count,
      } = payeeSuggestion;
      if (count > 0) {
        const matchInflow = direction === "inflow";
        const matchesDir = (tx) => (getTxSignedAmount(tx) > 0) === matchInflow;
        const nextBank = (bankTxns || []).map((t) =>
          !isSplitTx(t) && !isRestrictedReconRow(t) && matchesDir(t) && normalizePayeeKey(t.payee) === normKey
            ? { ...t, category, cashflowCategory: category }
            : t
        );
        const nextUnrecon = (unreconItems || []).map((u) =>
          !u?.isNonCash && !isSplitTx(u) && !isRestrictedReconRow(u) && matchesDir(u) && normalizePayeeKey(u?.payee) === normKey
            ? applyCashflowCategoryToUnrecon(u, category)
            : u
        );
        await persistLists(nextBank, nextUnrecon, { learnPayeeRule: true });
      }
      if (clientId) {
        const ruleResp = await fetch("/api/pma/bank-recon-rules-and-splits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_rule",
            clientId,
            clientName,
            rule: {
              rule_name: `${String(payeeLabel).slice(0, 48)} → ${category}`,
              priority: 80,
              direction: direction || "any",
              payee_match_mode: "contains",
              payee_pattern: payeeLabel,
              reference_match_mode: referenceMatchMode || "any",
              action_mode: "single",
              target_cash_category: category,
              target_pl_category: category === "Outgoings" ? plCategory || "" : "",
              target_vat_applies: vatApplies || "",
            },
          }),
        });
        const ruleJson = await ruleResp.json().catch(() => ({}));
        if (!ruleResp.ok || ruleJson?.success === false) {
          throw new Error(ruleJson?.error || "Failed to save payee rule.");
        }
      }
      setPayeeSuggestion(null);
      toast.success(
        count > 0
          ? `Applied "${category}" to ${count + 1} ${payeeLabel} transaction${count === 0 ? "" : "s"} and saved rule.`
          : `Saved rule for ${payeeLabel} → "${category}".`
      );
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to save payee rule."));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateUnreconField = async (origIdx, patch) => {
    if (isReadOnly) return;
    setSaving(true);
    try {
      const nextUnrecon = (unreconItems || []).map((u, idx) =>
        idx === origIdx ? { ...u, ...patch } : u
      );
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_unreconciled_items",
          clientId,
          clientName,
          tabName,
          unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || "Failed to update unreconciled line.");
      }
      onTxnsUpdated?.(bankTxns || [], nextUnrecon);
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to update unreconciled line."));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteUnrecon = async (origIdx) => {
    if (isReadOnly) return;
    setSaving(true);
    try {
      const nextUnrecon = (unreconItems || []).filter((_, idx) => idx !== origIdx);
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_unreconciled_items",
          clientId,
          clientName,
          tabName,
          unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || "Failed to remove unreconciled line.");
      }
      onTxnsUpdated?.(bankTxns || [], nextUnrecon);
      if ((unreconItems || []).some((u) => isSplitTx(u))) {
        await onReconRefresh?.();
      }
      toast.success("Removed unreconciled statement line.");
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to remove unreconciled line."));
    } finally {
      setSaving(false);
    }
  };

  const handleBulkApply = async () => {
    if (isReadOnly || selectedUids.size === 0 || !bulkCategory) return;
    setSaving(true);
    try {
      const nextBank = (bankTxns || []).map((t, idx) =>
        selectedUids.has(`rec_${t.rowNum ?? idx}`) && !isRestrictedReconRow(t)
          ? { ...t, category: bulkCategory, cashflowCategory: bulkCategory, splits: [] }
          : t
      );
      const nextUnrecon = (unreconItems || []).map((u, idx) =>
        !u?.isNonCash && !isRestrictedReconRow(u) && selectedUids.has(`unrec_${u.id ?? idx}`)
          ? { ...applyCashflowCategoryToUnrecon(u, bulkCategory), splits: [] }
          : u
      );
      await persistLists(nextBank, nextUnrecon);
      toast.success(`Updated ${selectedUids.size} transaction${selectedUids.size === 1 ? "" : "s"} to "${bulkCategory}".`);
      setSelectedUids(new Set());
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to bulk-update categories."));
    } finally {
      setSaving(false);
    }
  };

  const handleDismissNewHighlights = async () => {
    if (isReadOnly || !clientId || !tabName) return;
    setSaving(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss_new_bank_transactions",
          clientId,
          clientName,
          tabName,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || "Failed to clear new-item highlights.");
      }
      onTxnsUpdated?.(
        (bankTxns || []).map((t) => ({ ...t, isNew: false })),
        unreconItems || []
      );
      toast.success("Cleared new-item highlights.");
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to clear new-item highlights."));
    } finally {
      setSaving(false);
    }
  };

  const isRestrictedReconRow = (r) => {
    if (canViewSalaries || !r) return false;
    const rc = getResolvedTxCategory(r);
    if (["Salaries", "Dividends"].includes(rc) || r.isRestricted) return true;
    if (Array.isArray(r.splits) && r.splits.some((l) => l?.isRestricted || ["Salaries", "Dividends"].includes(l?.cash_category || l?.cashCategory))) return true;
    return false;
  };

  const newHighlightCount = (bankTxns || []).filter((t) => t?.isNew).length;
  const selectableVisibleRows = visibleRows.filter((r) => r._kind !== "non_cash" && !isRestrictedReconRow(r));
  const allVisibleSelected = selectableVisibleRows.length > 0 && selectableVisibleRows.every((r) => selectedUids.has(r._uid));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Filter pills & controls */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {[
              { id: "review", label: `Needs review (${needsReviewRows.length})` },
              { id: "all", label: `All transactions (${combinedRows.length})` },
              { id: "unreconciled", label: `Unreconciled (${cashUnrecon.length})` },
              { id: "non_cash", label: `Non-cash P&L (${nonCashUnrecon.length})` },
            ].map((pill) => {
              const active = filterMode === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setFilterMode(pill.id)}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "999px",
                    border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: active ? "#eff6ff" : "#ffffff",
                    color: active ? "#0047AB" : "#475569",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: "pointer",
                  }}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
          {newHighlightCount > 0 && !isReadOnly && (
            <button
              type="button"
              disabled={saving}
              onClick={handleDismissNewHighlights}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#334155",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Clear new-item highlights ({newHighlightCount})
            </button>
          )}
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search payee, description, or reference..."
            style={{
              flex: "1 1 240px",
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "12.5px",
            }}
          />
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            style={{ padding: "6px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}
          >
            <option value="ALL">All accounts</option>
            {accountsList.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            style={{ padding: "6px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}
          >
            <option value="ALL">All categories</option>
            {(canViewSalaries
              ? VALID_RECON_CATEGORIES
              : VALID_RECON_CATEGORIES.filter((c) => !["Salaries", "Dividends"].includes(c))
            ).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
            <option value="[Split]">Split</option>
          </select>
        </div>

        {payeeSuggestion && !isReadOnly && (
          <div style={{
            padding: "9px 12px",
            borderRadius: "8px",
            background: "#eff6ff",
            border: "1px solid #bfdbfe",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
            fontSize: "12.5px",
            color: "#1e3a8a",
          }}>
            <span>
              {payeeSuggestion.count > 0 ? (
                <>
                  Found {payeeSuggestion.count} other transaction{payeeSuggestion.count === 1 ? "" : "s"} from{" "}
                  <strong>{payeeSuggestion.payeeLabel}</strong> with a different category.
                </>
              ) : (
                <>
                  Always categorise <strong>{payeeSuggestion.payeeLabel}</strong> as{" "}
                  <strong>{payeeSuggestion.category}</strong>?
                </>
              )}
            </span>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setPayeeSuggestion(null)}
                style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11.5px", cursor: "pointer" }}
              >
                Dismiss
              </button>
              {onOpenRulesDrawer && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenRulesDrawer({
                      rule_name: `${String(payeeSuggestion.payeeLabel).slice(0, 48)} → ${payeeSuggestion.category}`,
                      priority: 80,
                      direction: payeeSuggestion.direction || "any",
                      account_name_match: payeeSuggestion.accountName || "",
                      payee_match_mode: "contains",
                      payee_pattern: payeeSuggestion.payeeLabel,
                      reference_match_mode: payeeSuggestion.referenceMatchMode || "any",
                      action_mode: "single",
                      target_cash_category: payeeSuggestion.category,
                      target_pl_category: payeeSuggestion.category === "Outgoings" ? payeeSuggestion.plCategory || "" : "",
                      target_vat_applies: payeeSuggestion.vatApplies || "",
                    });
                    setPayeeSuggestion(null);
                  }}
                  style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #93c5fd", background: "#ffffff", color: "#1d4ed8", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
                >
                  Customise rule...
                </button>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={handleApplyPayeeRule}
                style={{ padding: "4px 11px", borderRadius: "5px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
              >
                {payeeSuggestion.count > 0
                  ? `Apply to ${payeeSuggestion.count} matching & save rule`
                  : `Save rule for ${payeeSuggestion.payeeLabel}`}
              </button>
            </div>
          </div>
        )}

        {selectedUids.size > 0 && !isReadOnly && (
          <div style={{
            padding: "8px 12px",
            borderRadius: "8px",
            background: "#f8fafc",
            border: "1px solid #cbd5e1",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            flexWrap: "wrap",
            fontSize: "12.5px",
          }}>
            <span style={{ fontWeight: "600", color: "#0f172a" }}>
              {selectedUids.size} selected
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <select
                value={bulkCategory}
                onChange={(e) => setBulkCategory(e.target.value)}
                style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}
              >
                {(canViewSalaries
                  ? VALID_RECON_CATEGORIES
                  : VALID_RECON_CATEGORIES.filter((c) => !["Salaries", "Dividends"].includes(c))
                ).map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              <button
                type="button"
                disabled={saving}
                onClick={handleBulkApply}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                {saving ? "Applying..." : `Set category for ${selectedUids.size} selected`}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Spacious transactions table */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        overflow: "visible",
      }}>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
            <thead>
              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                <th style={{ padding: "10px 10px", width: "34px" }}>
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    disabled={selectableVisibleRows.length === 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedUids(new Set(selectableVisibleRows.map((r) => r._uid)));
                      } else {
                        setSelectedUids(new Set());
                      }
                    }}
                  />
                </th>
                <th style={{ padding: "10px 10px", whiteSpace: "nowrap" }}>Date</th>
                <th style={{ padding: "10px 10px" }}>Payee &amp; description</th>
                <th style={{ padding: "10px 10px" }}>Account</th>
                <th style={{ padding: "10px 10px", minWidth: "160px" }}>Category</th>
                <th style={{ padding: "10px 10px", minWidth: "190px" }}>P&amp;L / VAT</th>
                <th style={{ padding: "10px 10px", textAlign: "right", whiteSpace: "nowrap" }}>Amount</th>
                <th style={{ padding: "10px 10px", width: "38px" }} />
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: "28px 16px", textAlign: "center", color: "#64748b" }}>
                    {filterMode === "review"
                      ? "All transactions are categorised and ready to reconcile."
                      : "No transactions match the current filter."}
                  </td>
                </tr>
              ) : (
                visibleRows.map((row) => {
                  const amt = getTxSignedAmount(row);
                  const cat = getResolvedTxCategory(row);
                  const isRestrictedRow = isRestrictedReconRow(row);
                  const isUnrec = row._kind !== "reconciled";
                  const needsPl =
                    row._kind === "non_cash" || (row._kind === "unreconciled" && cat === "Outgoings");
                  return (
                    <tr
                      key={row._uid}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: row.isNew ? "#f0fdf4" : isUnrec ? "#fffdf5" : "#ffffff",
                      }}
                    >
                      <td style={{ padding: "8px 10px" }}>
                        {row._kind !== "non_cash" && !isRestrictedRow && (
                          <input
                            type="checkbox"
                            checked={selectedUids.has(row._uid)}
                            onChange={(e) => {
                              setSelectedUids((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(row._uid);
                                else next.delete(row._uid);
                                return next;
                              });
                            }}
                          />
                        )}
                      </td>
                      <td style={{ padding: "8px 10px", whiteSpace: "nowrap", color: "#334155" }}>
                        {formatDateDMmmYy(row.date) || "—"}
                      </td>
                      <td style={{ padding: "8px 10px", maxWidth: "340px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontWeight: "600", color: "#0f172a" }}>
                            {row.payee || row.particulars || "Transaction"}
                          </span>
                          {row.isNew && (
                            <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", fontSize: "10px", fontWeight: "600" }}>
                              New
                            </span>
                          )}
                          {row._kind === "unreconciled" && (
                            <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", fontSize: "10px", fontWeight: "600" }}>
                              Unreconciled
                            </span>
                          )}
                          {row._kind === "non_cash" && (
                            <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#e0e7ff", color: "#3730a3", fontSize: "10px", fontWeight: "600" }}>
                              Non-cash
                            </span>
                          )}
                        </div>
                        {(row.particulars || row.reference) && (
                          <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                            {[row.particulars, row.reference ? `Ref: ${row.reference}` : ""].filter(Boolean).join(" · ")}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 10px", fontSize: "12px", color: "#475569", whiteSpace: "nowrap" }}>
                        {row.accountName || "—"}
                      </td>
                      <td style={{ padding: "8px 10px" }}>
                        {row._kind === "non_cash" ? (
                          <span style={{ fontSize: "12px", color: "#475569" }}>Non-cash P&amp;L</span>
                        ) : isRestrictedRow && !isSplitTx(row) ? (
                          <span style={{ fontSize: "12px", fontWeight: "600", color: "#64748b", fontStyle: "italic" }}>Restricted</span>
                        ) : isSplitTx(row) ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                              <span style={{ padding: "2px 7px", borderRadius: "999px", background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe", fontSize: "11px", fontWeight: "700" }}>
                                Split ({(row.splits || []).length})
                              </span>
                              {!isReadOnly && !isRestrictedRow && (
                                <button
                                  type="button"
                                  onClick={() => setSplitTargetTx(row)}
                                  style={{ padding: "1px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "10.5px", fontWeight: "600", cursor: "pointer" }}
                                >
                                  Edit split
                                </button>
                              )}
                            </div>
                            <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                              {(row.splits || []).map((leg, li) => (
                                <span key={leg.id || `${row._uid}_s_${li}`} style={{ padding: "1px 5px", borderRadius: "4px", background: "#f1f5f9", color: "#334155", fontSize: "10px" }}>
                                  {leg.isRestricted ? "Restricted" : (leg.cash_category || leg.cashCategory)} {formatSignedReconGBP(Number(leg.gross_amount ?? leg.grossAmount) || 0)}
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                            <SearchableOptionSelect
                              value={cat}
                              options={canViewSalaries
                                ? VALID_RECON_CATEGORIES
                                : VALID_RECON_CATEGORIES.filter((c) => !["Salaries", "Dividends"].includes(c))}
                              placeholder="Choose category..."
                              disabled={isReadOnly || saving}
                              onChange={(nextCat) => handleUpdateSingleCategory(row, nextCat)}
                            />
                            {row.reason && (
                              <span
                                style={{
                                  alignSelf: "flex-start",
                                  padding: "1px 6px",
                                  borderRadius: "999px",
                                  fontSize: "10px",
                                  fontWeight: "600",
                                  background:
                                    row.provenance === "rule" || row.provenance === "rule_split"
                                      ? "#eef2ff"
                                      : row.provenance === "hmrc_ref"
                                        ? "#ecfdf5"
                                        : typeof row.confidence === "number" && row.confidence < 0.80
                                          ? "#fffbeb"
                                          : "#f1f5f9",
                                  color:
                                    row.provenance === "rule" || row.provenance === "rule_split"
                                      ? "#3730a3"
                                      : row.provenance === "hmrc_ref"
                                        ? "#047857"
                                        : typeof row.confidence === "number" && row.confidence < 0.80
                                          ? "#92400e"
                                          : "#475569",
                                }}
                              >
                                {typeof row.confidence === "number" && row.confidence < 0.80
                                  ? `Review (${Math.round(row.confidence * 100)}%)`
                                  : row.reason}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 10px" }}>
                        {isUnrec ? (
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            {needsPl && (
                              <SearchableOptionSelect
                                value={row.plCategory || ""}
                                options={plOptions}
                                placeholder="Choose P&L..."
                                disabled={isReadOnly || saving}
                                minWidth="135px"
                                onChange={(plVal) => handleUpdateUnreconField(row._origIdx, { plCategory: plVal })}
                              />
                            )}
                            <button
                              type="button"
                              disabled={isReadOnly || saving}
                              onClick={() =>
                                handleUpdateUnreconField(row._origIdx, {
                                  vatApplies: row.vatApplies === "Yes" ? "No" : "Yes",
                                })
                              }
                              style={{
                                padding: "4px 7px",
                                borderRadius: "5px",
                                border: row.vatApplies === "Yes" ? "1px solid #86efac" : "1px solid #cbd5e1",
                                background: row.vatApplies === "Yes" ? "#dcfce7" : "#f8fafc",
                                color: row.vatApplies === "Yes" ? "#166534" : "#475569",
                                fontSize: "10.5px",
                                fontWeight: "600",
                                cursor: isReadOnly || saving ? "not-allowed" : "pointer",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {row.vatApplies === "Yes" ? "VAT: 20%" : "No VAT"}
                            </button>
                          </div>
                        ) : (
                          <span style={{ fontSize: "11.5px", color: "#94a3b8" }}>Reconciled</span>
                        )}
                      </td>
                      <td style={{
                        padding: "8px 10px",
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        fontWeight: "600",
                        whiteSpace: "nowrap",
                        color: amt >= 0 ? "#166534" : "#0f172a",
                      }}>
                        {formatSignedReconGBP(amt)}
                      </td>
                      <td style={{ padding: "8px 6px", textAlign: "center", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          {row._kind !== "non_cash" && !isReadOnly && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => setSplitTargetTx(row)}
                              title="Split transaction across multiple categories"
                              style={{
                                padding: "3px 7px",
                                borderRadius: "5px",
                                border: "1px solid #c7d2fe",
                                background: isSplitTx(row) ? "#eef2ff" : "#ffffff",
                                color: "#3730a3",
                                fontSize: "11px",
                                fontWeight: "600",
                                cursor: "pointer",
                              }}
                            >
                              {isSplitTx(row) ? "Edit" : "Split"}
                            </button>
                          )}
                          {isUnrec && !isReadOnly && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => handleDeleteUnrecon(row._origIdx)}
                              title="Remove unreconciled statement line"
                              style={{
                                padding: "3px 6px",
                                borderRadius: "5px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                color: "#b91c1c",
                                fontSize: "11px",
                                fontWeight: "600",
                                cursor: "pointer",
                              }}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
        <button
          type="button"
          onClick={onBack}
          style={{
            padding: "8px 14px",
            background: "#ffffff",
            color: "#334155",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            fontSize: "13px",
            fontWeight: "600",
            cursor: "pointer",
          }}
        >
          Back to balances &amp; feed
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          {saving && <Spinner size={13} />}
          <button
            type="button"
            onClick={onContinue}
            style={{
              padding: "9px 18px",
              background: "#0047AB",
              color: "#ffffff",
              border: "none",
              borderRadius: "8px",
              fontSize: "13px",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Continue to reconcile categories
          </button>
        </div>
      </div>
      <ReconSplitTransactionModal
        isOpen={Boolean(splitTargetTx)}
        tx={splitTargetTx}
        clientId={clientId}
        clientName={clientName}
        monthKey={tabName}
        plOptions={plOptions}
        canViewSalaries={canViewSalaries}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
        onClose={() => setSplitTargetTx(null)}
        onSaved={async () => {
          await onReconRefresh?.();
        }}
      />
    </div>
  );
}
