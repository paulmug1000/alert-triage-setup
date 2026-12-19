import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import TaxTransferBreakdownDrawer from "./TaxTransferBreakdownDrawer";
import SalariesBreakdownDrawer from "./SalariesBreakdownDrawer";
import CashForecastAccuracyDrawer from "./cash/CashForecastAccuracyDrawer";
import { useAuth } from "../hooks/useAuth";
import { buildAlignedComparison, summarizeSettlementVariances, buildCombinedTaxBreakdown, formatTaxTotalTooltip } from "../utils/cashflowComparisonHelpers";
import EditClientSelector from "./EditClientSelector";
import UnmappedPlCategoriesBanner from "./UnmappedPlCategoriesBanner";
import { cashRowNumToKey } from "../utils/cashRowKeys";
import { computeSplitTaxTransferAllocation } from "../utils/cashflowHorizonAndBasisHelper";
import { eomWorkMonthToTargetMonth, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import BankReconDetailModal, {
  BankReconStatusBadge,
  formatReconMoney,
  formatReconDate,
} from "./BankReconDetailModal";

const getReconRowKey = (rowOrObj) => {
  if (!rowOrObj) return "";
  if (rowOrObj.rowKey) return rowOrObj.rowKey;
  if (rowOrObj.sheetRow) return cashRowNumToKey(rowOrObj.sheetRow) || `t1_recon_${rowOrObj.sheetRow}`;
  return "";
};

const getReconTargetAdjRowKey = (row) => {
  if (!row) return null;
  if (row.targetAdjustmentRowKey) return row.targetAdjustmentRowKey;
  if (row.targetAdjustmentRow) return cashRowNumToKey(row.targetAdjustmentRow) || `t1_recon_${row.targetAdjustmentRow}`;
  return null;
};

const DEFAULT_RECON_ADJ_ROW_KEY_BY_TYPE = {
  confirmed_cash: cashRowNumToKey(7),
  salaries: cashRowNumToKey(9),
  dividends: cashRowNumToKey(11),
  contractors: cashRowNumToKey(13),
  direct_costs: cashRowNumToKey(15),
  other_expenses: cashRowNumToKey(17),
  corporation_tax: cashRowNumToKey(20),
  vat: cashRowNumToKey(22),
  non_operating_income: cashRowNumToKey(25),
  non_operating_expenses: cashRowNumToKey(27),
  other_cash_movements: cashRowNumToKey(30),
};

const RECON_TYPE_TO_COMPOSABLE_KEY = {
  confirmed_cash: "cash_incoming_adjustment",
  salaries: "salaries_adjustment",
  dividends: "dividends_adjustment",
  contractors: "contractors_adjustment",
  direct_costs: "direct_costs_adjustment",
  other_expenses: "other_expenses_adjustment",
  corporation_tax: "corporation_tax_adjustment",
  vat: "vat_adjustment",
  tax_transfer: "vat_adjustment",
  non_operating_income: "non_operating_income_adjustment",
  non_operating_expenses: "non_operating_expenses_adjustment",
  other_cash_movements: "other_adjustments",
};

const CashflowWorkbenchView = dynamic(() => import("./CashflowWorkbenchView"), { ssr: false });

const DARK_GREEN = "#14532d";
const RESOLVED_GREEN = "#d9ead3";

function parseAmount(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const str = String(val).trim();
  const isParen = /^\(.*\)$/.test(str);
  const clean = str.replace(/[£,\s()]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return 0;
  return isParen ? -num : num;
}

function formatGBP(num) {
  if (num == null || isNaN(num)) return "£0.00";
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatSignedGBP(num) {
  if (num == null || isNaN(num)) return "£0.00";
  const sign = num > 0 ? "+" : num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildSettlementVarianceClause(items = [], mappedItemType = "") {
  if (!Array.isArray(items) || items.length === 0) return "";
  const isInflow = mappedItemType === "confirmed_cash";
  const parts = items.slice(0, 3).map(it => {
    const party = String(it.clientOrPayee || (isInflow ? "Customer" : "Supplier")).trim();
    const refPart = it.ref ? ` ref ${it.ref}` : "";
    return `${party}${refPart} (${isInflow ? "received" : "paid"} ${formatGBP(it.bankAmt)} vs ${formatGBP(it.pulseAmt)} in Pulse, net ${formatSignedGBP(it.cashImpact)})`;
  });
  return items.length > 3 ? `${parts.join("; ")} + ${items.length - 3} more` : parts.join("; ");
}

export default function CashflowReconTab({
  allOutgoingsClients = [],
  eomMonthKey = "",
  initialClient = "",
  onClearInitialClient,
  onTaskMarkedDone,
  eomAllTasks = [],
  eomStatusOverrides = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  onSelectedClientChange
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isAdmin = !isReadOnly && !!(user?.isAdmin || user?.role === "Admin");

  const [selectedClient, setSelectedClient] = useState(initialClient || managedClient?.clientName || "");
  useEffect(() => {
    onSelectedClientChange?.(selectedClient);
  }, [selectedClient, onSelectedClientChange]);
  const [reconData, setReconData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState("");
  const setSuccessMsg = useCallback((msg) => {
    if (!msg) {
      dismissToast("cashflow-recon-success");
      return;
    }
    toast.success(msg, { id: "cashflow-recon-success" });
  }, []);

  // 3-Month Rolling Cashflow Modal State & Header Action Triggers
  const [isMatrixModalOpen, setIsMatrixModalOpen] = useState(false);
  const [workbenchActions, setWorkbenchActions] = useState(null);
  const workbenchActionsRef = useRef(null);
  workbenchActionsRef.current = workbenchActions;
  const liveActualsFromUserEditRef = useRef(false);

  // Month navigation (allows shifting target month delta from default)
  const [monthDelta, setMonthDelta] = useState(0);

  // In-place editing state for adjustment cells
  const [editingCell, setEditingCell] = useState(null);
  const [editValue, setEditValue] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  // Overwrite confirmation modal for "Use recon figures"
  const [overwriteModal, setOverwriteModal] = useState(null);
  const [applyingRecon, setApplyingRecon] = useState(false);
  const [applyingReconRow, setApplyingReconRow] = useState(null);
  const [resolvingCellKey, setResolvingCellKey] = useState(null);

  // Match Actuals state and modal
  const [matchingActuals, setMatchingActuals] = useState(false);
  const [showMatchConfirm, setShowMatchConfirm] = useState(false);

  // Track rows where recon has been applied during this session
  const [reconAppliedRows, setReconAppliedRows] = useState(new Set());

  // Live signed category actuals, unreconciled items, and settled FX/fee variances pushed from CashflowWorkbenchView as bankTxns change
  const [liveSignedActuals, setLiveSignedActuals] = useState(null);
  const [liveUnreconItems, setLiveUnreconItems] = useState(null);
  const [liveSettlementVariances, setLiveSettlementVariances] = useState(null);
  const [liveTaxBreakdown, setLiveTaxBreakdown] = useState(null);

  // Edit adjustment modal note drafts
  const [editGeneralNote, setEditGeneralNote] = useState("");
  const [editPulseNote, setEditPulseNote] = useState("");

  // Future month offset modal
  const [offsetModal, setOffsetModal] = useState(null);
  const [savingOffset, setSavingOffset] = useState(false);
  // Option A Split Tax Transfer Reconciliation & Deferral modal
  const [transferSplitModal, setTransferSplitModal] = useState(null);
  const [savingTransferSplit, setSavingTransferSplit] = useState(false);
  const [forecastAccuracyOpen, setForecastAccuracyOpen] = useState(false);

  // Note editor modal
  const [noteModal, setNoteModal] = useState(null);
  const [generalNoteDraft, setGeneralNoteDraft] = useState("");
  const [pulseNoteDraft, setPulseNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const editModalBaselineRef = useRef({ val: "", general: "", pulse: "" });
  const noteModalBaselineRef = useRef({ general: "", pulse: "" });
  const offsetModalBaselineRef = useRef("");

  // Status and visual progress for Reconciled & ready automated P&L updates
  const [updatingReconStatus, setUpdatingReconStatus] = useState(false);
  const [showEomCompleteWarnModal, setShowEomCompleteWarnModal] = useState(false);
  const [outgoingsSyncProgress, setOutgoingsSyncProgress] = useState({
    active: false,
    percent: 0,
    stage: "", // "saving", "syncing", "done", "warning", "error"
    message: ""
  });
  const [salariesDrawerOpen, setSalariesDrawerOpen] = useState(false);
  const [staffBreakdownOpen, setStaffBreakdownOpen] = useState(false);
  const [taxDrawerOpen, setTaxDrawerOpen] = useState(false);
  const [taxTxnsListOpen, setTaxTxnsListOpen] = useState(false);
  const [applyingSalariesNote, setApplyingSalariesNote] = useState(false);
  const [bankReconStatus, setBankReconStatus] = useState(null);
  const [bankReconLoading, setBankReconLoading] = useState(false);
  const [bankReconModalOpen, setBankReconModalOpen] = useState(false);
  const bankReconReqSeqRef = useRef(0);

  useEffect(() => {
    setSalariesDrawerOpen(false);
    setStaffBreakdownOpen(false);
  }, [selectedClient, reconData?.reconTabName, reconData?.targetMonthKey]);

  const handleApplySalariesNote = async (noteOverride = null) => {
    const noteToSave = typeof noteOverride === "string" && noteOverride.trim() ? noteOverride : reconData?.generatedSalariesNote;
    if (!noteToSave || !currentClientInfo) return;
    const salariesRowObj = (reconData?.rows || []).find(r => r.mappedItemType === "salaries");
    const targetAdjKey = getReconTargetAdjRowKey(salariesRowObj) || cashRowNumToKey(9);
    const targetAdjRow = salariesRowObj?.targetAdjustmentRow ?? null;
    if (!targetCol || !targetAdjKey) return;

    setApplyingSalariesNote(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          rowKey: targetAdjKey,
          ...(targetAdjRow ? { sheetRow: targetAdjRow } : {}),
          colIdx: targetCol.colIdx,
          note: noteToSave,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save note");

      // Update local state optimistically
      setReconData(prev => {
        if (!prev) return prev;
        const newRows = prev.rows.map(r => {
          if (getReconRowKey(r) !== targetAdjKey) return r;
          const newCells = r.cells.map(c => {
            if (c.colIdx !== targetCol.colIdx) return c;
            return { ...c, note: noteToSave };
          });
          return { ...r, cells: newCells };
        });
        return { ...prev, rows: newRows };
      });
      setSuccessMsg("Salaries explanation note saved to cashflow adjustment.");
    } catch (err) {
      toast.error(err.message || "Failed to save salaries note", { id: "cashflow-recon-error" });
    } finally {
      setApplyingSalariesNote(false);
    }
  };

  const handleApplyVarianceNote = async (baseRow, adjRow, adjCell) => {
    if (!adjRow || !adjCell || !currentClientInfo || !reconData) return;
    const adjKey = getReconRowKey(adjRow);
    const mappedType = baseRow?.mappedItemType || adjRow?.mappedItemType || "";
    const varSummary = getSettlementVarianceForType(mappedType);
    if (!varSummary?.items?.length) return;

    const cellVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null)
      ? adjCell.numVal
      : parseAmount(adjCell?.v);
    const existing = resolveNotePartsForCell(adjRow, adjCell, targetCol);
    const suggested = generateSuggestedNotesForRow({
      rowLabel: baseRow?.label || adjRow?.label,
      mappedItemType: mappedType,
      targetMonthLabel: targetCol?.label || reconData?.targetMonthLabel || "",
      targetAdjVal: cellVal,
      nextOffsetVal: null
    });

    const varClause = buildSettlementVarianceClause(varSummary.items, mappedType);
    const varImpactStr = formatSignedGBP(varSummary.totalCashImpact);
    const nextGeneral = existing.generalNote
      ? (existing.generalNote.includes("FX/settlement")
        ? existing.generalNote
        : `${existing.generalNote}\nIncludes permanent FX/settlement variance (${varImpactStr}): ${varClause}.`)
      : suggested.targetGeneral;
    const nextPulse = existing.pulseNote
      ? (existing.pulseNote.includes("FX/settlement")
        ? existing.pulseNote
        : `${existing.pulseNote} Includes ${varImpactStr} FX/settlement difference (${varClause}).`)
      : suggested.targetPulse;
    const finalNote = formatCombinedNote(nextGeneral, nextPulse);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          rowKey: adjKey,
          ...(adjRow.sheetRow ? { sheetRow: adjRow.sheetRow } : {}),
          colIdx: adjCell.colIdx,
          note: finalNote,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save note");

      setReconData(prev => {
        if (!prev) return prev;
        const newRows = prev.rows.map(r => {
          if (getReconRowKey(r) !== adjKey) return r;
          const newCells = r.cells.map(c => {
            if (c.colIdx !== adjCell.colIdx) return c;
            return { ...c, note: finalNote };
          });
          return { ...r, cells: newCells };
        });
        return { ...prev, rows: newRows };
      });
      setSuccessMsg("FX / settlement explanation note saved to adjustment.");
    } catch (err) {
      toast.error(err.message || "Failed to save FX / settlement variance note", { id: "cashflow-recon-error" });
    }
  };

  const handleToggleReconciledComplete = async () => {
    if (isReadOnly) return;
    const tabName = reconData?.reconTabName || reconData?.tabName;
    if (!currentClientInfo?.clientId || !tabName || updatingReconStatus) return;
    const nextVal = !reconData?.isReconciledComplete;
    setUpdatingReconStatus(true);

    // Initial state: show progress bar at 15%
    setOutgoingsSyncProgress({
      active: true,
      percent: 15,
      stage: "saving",
      message: "Saving reconciliation status…"
    });

    let ticker = null;

    try {
      await workbenchActionsRef.current?.flushPendingWrites?.();
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_recon_month_ready",
          tabName,
          isComplete: nextVal,
          clientName: selectedClient,
          clientId: currentClientInfo?.clientId
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to update status");

      setReconData(prev => prev ? ({ ...prev, isReconciledComplete: nextVal }) : prev);

      // Advance to stage 2: pushing to Outgoings
      setOutgoingsSyncProgress({
        active: true,
        percent: 32,
        stage: "syncing",
        message: nextVal
          ? "Pushing reconciled actuals to Outgoings…"
          : "Reverting month to forecast in Outgoings…"
      });

      // Smoothly advance progress bar from 32% to ~88% while backend automation runs
      ticker = setInterval(() => {
        setOutgoingsSyncProgress(prev => {
          if (!prev.active || prev.stage !== "syncing") return prev;
          if (prev.percent >= 88) return prev;
          const step = Math.max(1, Math.floor((88 - prev.percent) / 5));
          return { ...prev, percent: prev.percent + step };
        });
      }, 1400);

      const syncResp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_client_expense_breakdown",
          clientName: selectedClient,
          clientId: currentClientInfo?.clientId,
          targetMonthKey: reconData?.targetMonthKey || ""
        })
      });

      if (ticker) clearInterval(ticker);

      const syncData = await syncResp.json();
      if (syncData?.success) {
        const heldCats = Array.isArray(syncData.quarantinedCategories) ? syncData.quarantinedCategories : [];
        if (nextVal && heldCats.length > 0) {
          setReconData(prev => prev ? ({ ...prev, quarantinedCategories: heldCats }) : prev);
          const heldInMonthTotal = Math.round(
            heldCats
              .filter(c => c?.hasTargetMonthAmount)
              .reduce((sum, c) => sum + (Number(c?.targetMonthAmount) || 0), 0) * 100
          ) / 100;
          const catWord = heldCats.length === 1 ? "category" : "categories";
          const monthSuffix = Math.abs(heldInMonthTotal) >= 0.005
            ? ` (${formatGBP(heldInMonthTotal)} in ${reconData?.targetMonthLabel || "this month"})`
            : "";
          setOutgoingsSyncProgress({
            active: true,
            percent: 100,
            stage: "warning",
            message: `Outgoings updated — ${heldCats.length} new accounting ${catWord} held pending mapping${monthSuffix}`
          });
        } else {
          setOutgoingsSyncProgress({
            active: true,
            percent: 100,
            stage: "done",
            message: nextVal
              ? "✓ Outgoings updated with actuals"
              : "✓ Outgoings reverted to forecast"
          });
          setTimeout(() => {
            setOutgoingsSyncProgress(prev => (prev.stage === "done" ? { active: false, percent: 0, stage: "", message: "" } : prev));
          }, 8000);
        }
        await loadData(selectedClient, { silent: true });
      } else {
        throw new Error(syncData?.error || "Sync returned an error");
      }
    } catch (syncErr) {
      if (ticker) clearInterval(ticker);
      console.warn("Failed to update reconciliation or sync outgoings:", syncErr);
      setOutgoingsSyncProgress({
        active: true,
        percent: 100,
        stage: "error",
        message: "Could not push actuals — click to retry"
      });
      setTimeout(() => {
        setOutgoingsSyncProgress(prev => (prev.stage === "error" ? { active: false, percent: 0, stage: "", message: "" } : prev));
      }, 8000);
    } finally {
      setUpdatingReconStatus(false);
    }
  };

  // Auto-restore or sync client
  useEffect(() => {
    if (managedClient?.clientName && managedClient.clientName !== selectedClient) {
      setSelectedClient(managedClient.clientName);
    } else if (initialClient && initialClient !== selectedClient) {
      setSelectedClient(initialClient);
      if (onClearInitialClient) onClearInitialClient();
    }
  }, [initialClient, onClearInitialClient, managedClient, selectedClient]);

  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient("");
      setReconData(null);
      if (onClearInitialClient) onClearInitialClient();
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_cashflow_recon_client");
      }
    }
  };

  const currentClientInfo = useMemo(() => {
    return (allOutgoingsClients || []).find(c => c.clientName === selectedClient) || null;
  }, [allOutgoingsClients, selectedClient]);

  // Compute effective eomMonthKey considering monthDelta
  const effectiveMonthKey = useMemo(() => {
    if (!eomMonthKey || !/^\d{4}-\d{2}$/.test(eomMonthKey)) {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    }
    if (monthDelta === 0) return eomMonthKey;
    const [y, m] = eomMonthKey.split("-").map(Number);
    const shifted = new Date(y, m - 1 + monthDelta, 1);
    return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}`;
  }, [eomMonthKey, monthDelta]);

  const reconTargetMonthKey = useMemo(() => {
    return reconData?.targetMonthKey || eomWorkMonthToTargetMonth(effectiveMonthKey) || "";
  }, [reconData?.targetMonthKey, effectiveMonthKey]);

  const loadBankReconStatus = useCallback(async ({ forceRefresh = false } = {}) => {
    if (!selectedClient || !reconTargetMonthKey || isReadOnly) {
      setBankReconStatus(null);
      return;
    }
    const reqSeq = ++bankReconReqSeqRef.current;
    const expectedKey = `${selectedClient}::${reconTargetMonthKey}`;
    setBankReconLoading(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_bank_recon_status",
          monthKey: reconTargetMonthKey,
          forceRefresh: Boolean(forceRefresh),
          clients: [{
            ...(currentClientInfo?.clientId ? { clientId: currentClientInfo.clientId } : {}),
            clientName: selectedClient,
          }],
        }),
      });
      const d = await resp.json().catch(() => ({}));
      if (bankReconReqSeqRef.current !== reqSeq || `${selectedClient}::${reconTargetMonthKey}` !== expectedKey) {
        return;
      }
      if (resp.ok && d?.success && Array.isArray(d.results) && d.results[0]) {
        setBankReconStatus(d.results[0]);
      } else {
        setBankReconStatus({
          clientName: selectedClient,
          monthKey: reconTargetMonthKey,
          accountingTool: "None",
          status: "error",
          reconStatus: "error",
          accounts: [],
          unreconciledItems: [],
          note: d?.error || "Could not load bank reconciliation status.",
        });
      }
    } catch (err) {
      if (bankReconReqSeqRef.current !== reqSeq) return;
      setBankReconStatus({
        clientName: selectedClient,
        monthKey: reconTargetMonthKey,
        accountingTool: "None",
        status: "error",
        reconStatus: "error",
        accounts: [],
        unreconciledItems: [],
        note: err?.message || "Could not load bank reconciliation status.",
      });
    } finally {
      if (bankReconReqSeqRef.current === reqSeq) {
        setBankReconLoading(false);
      }
    }
  }, [currentClientInfo?.clientId, isReadOnly, reconTargetMonthKey, selectedClient]);

  useEffect(() => {
    setBankReconStatus(null);
    if (!selectedClient || !reconTargetMonthKey || isReadOnly) return;
    loadBankReconStatus({ forceRefresh: false });
  }, [selectedClient, reconTargetMonthKey, isReadOnly, loadBankReconStatus]);

  const loadReqSeqRef = useRef(0);
  const activeClientMonthKeyRef = useRef("");
  activeClientMonthKeyRef.current = `${selectedClient || ""}::${effectiveMonthKey || ""}`;

  // Load Cashflow Recon Data
  const loadData = useCallback(async (clientNameToLoad, { silent = false } = {}) => {
    const targetName = clientNameToLoad || selectedClient;
    const clientObj = (allOutgoingsClients || []).find(c => c.clientName === targetName);
    if (!clientObj || !clientObj.clientId) {
      setReconData(null);
      return;
    }

    const reqSeq = ++loadReqSeqRef.current;
    const expectedKey = `${targetName || ""}::${effectiveMonthKey || ""}`;
    const isStale = () => loadReqSeqRef.current !== reqSeq || activeClientMonthKeyRef.current !== expectedKey;

    if (silent) {
      setIsRefreshing(true);
    } else {
      setLoading(true);
      setSuccessMsg("");
    }
    setError("");
    dismissToast("cashflow-recon-error");

    try {
      if (silent) {
        await workbenchActionsRef.current?.flushPendingWrites?.();
        if (isStale()) return;
      }
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_cashflow_recon_data",
          clientName: targetName,
          clientId: clientObj.clientId,
          eomMonthKey: effectiveMonthKey
        })
      });
      const data = await resp.json();
      if (isStale()) return;
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load cashflow recon data");
      }
      setReconData(data);
    } catch (err) {
      if (isStale()) return;
      console.error("Error loading cashflow recon data:", err);
      setError(err.message);
    } finally {
      if (!isStale()) {
        if (silent) {
          setIsRefreshing(false);
        } else {
          setLoading(false);
        }
      }
    }
  }, [selectedClient, allOutgoingsClients, effectiveMonthKey, setSuccessMsg]);

  useEffect(() => {
    setLiveSignedActuals(null);
    setLiveSettlementVariances(null);
    setLiveTaxBreakdown(null);
    setTaxDrawerOpen(false);
    setTaxTxnsListOpen(false);
    setShowEomCompleteWarnModal(false);
    setOutgoingsSyncProgress({ active: false, percent: 0, stage: "", message: "" });
    if (selectedClient) {
      sessionStorage.setItem("pma_cashflow_recon_client", selectedClient);
      loadData(selectedClient);
    } else {
      setReconData(null);
    }
  }, [selectedClient, loadData]);

  const quarantinedCategories = useMemo(() => {
    return Array.isArray(reconData?.quarantinedCategories) ? reconData.quarantinedCategories : [];
  }, [reconData?.quarantinedCategories]);

  // Effective recon actuals: prefer live calculated totals from workbench if available, else sheet actuals
  const effectiveReconActuals = useMemo(() => {
    return liveSignedActuals || reconData?.reconActuals || null;
  }, [liveSignedActuals, reconData?.reconActuals]);

  // Settled FX / settlement variances across Revenue, Contractors, and Direct costs
  const effectiveSettlementVariances = useMemo(() => {
    if (liveSettlementVariances) return liveSettlementVariances;
    if (!reconData) return {};
    const filterBank = (arr = []) => arr.filter(b => {
      if (String(b.date || "").startsWith("#") || String(b.payee || "").startsWith("#")) return false;
      return parseAmount(b.inAmt) > 0 || parseAmount(b.outAmt) > 0 || parseAmount(b.amount) > 0;
    });
    const filterPulse = (arr = []) => arr.filter(p => !String(p.client || "").startsWith("#") && !String(p.amount || "").startsWith("#"));
    return {
      confirmed_cash: summarizeSettlementVariances(
        buildAlignedComparison(filterBank(reconData.revenueBreakdown?.bankItems), filterPulse(reconData.revenueBreakdown?.pulseInvoices), { type: "revenue" }),
        "revenue"
      ),
      contractors: summarizeSettlementVariances(
        buildAlignedComparison(filterBank(reconData.contractorsBreakdown?.bankItems), filterPulse(reconData.contractorsBreakdown?.pulseContractors), { type: "contractors" }),
        "contractors"
      ),
      direct_costs: summarizeSettlementVariances(
        buildAlignedComparison(filterBank(reconData.directCostsBreakdown?.bankItems), filterPulse(reconData.directCostsBreakdown?.pulseDirectCosts), { type: "direct_costs" }),
        "direct_costs"
      )
    };
  }, [liveSettlementVariances, reconData]);

  const getSettlementVarianceForType = useCallback((mappedItemType) => {
    if (mappedItemType === "confirmed_cash") return effectiveSettlementVariances?.confirmed_cash || { items: [], totalCashImpact: 0 };
    if (mappedItemType === "contractors") return effectiveSettlementVariances?.contractors || { items: [], totalCashImpact: 0 };
    if (mappedItemType === "direct_costs") return effectiveSettlementVariances?.direct_costs || { items: [], totalCashImpact: 0 };
    return { items: [], totalCashImpact: 0 };
  }, [effectiveSettlementVariances]);

  // Option A: Combined Transfers mode when KeyInfo!B10 is "Transfers" and client hasn't split transfers into separate Corp tax / VAT categories
  const isCombinedTransferMode = useMemo(() => {
    if (!reconData?.isTransfersMode) return false;
    if (!effectiveReconActuals) return true;
    const transferAmt = Math.abs(effectiveReconActuals.transfer || 0);
    const corpAmt = Math.abs(effectiveReconActuals.corpTax || 0);
    const vatAmt = Math.abs(effectiveReconActuals.vat || 0);
    if (transferAmt < 0.005 && (corpAmt >= 0.005 || vatAmt >= 0.005)) {
      return false;
    }
    return true;
  }, [reconData?.isTransfersMode, effectiveReconActuals]);

  const combinedTransferTxVal = useMemo(() => {
    if (!effectiveReconActuals) return null;
    return (effectiveReconActuals.transfer || 0) + (effectiveReconActuals.corpTax || 0) + (effectiveReconActuals.vat || 0);
  }, [effectiveReconActuals]);

  const effectiveTaxBreakdown = useMemo(() => {
    if (liveTaxBreakdown) return liveTaxBreakdown;
    return buildCombinedTaxBreakdown({
      bankTxns: reconData?.bankTransactions || [],
      reconActuals: effectiveReconActuals,
    });
  }, [liveTaxBreakdown, reconData?.bankTransactions, effectiveReconActuals]);

  // Helper: retrieves transaction amount for a given category from effective recon actuals
  const getCategoryTxAmount = useCallback((itemType, rowLabel = "") => {
    if (!effectiveReconActuals) return null;
    const recon = effectiveReconActuals;
    if (itemType === "tax_transfer") return combinedTransferTxVal ?? 0;
    if (itemType === "confirmed_cash") return recon.revenue ?? 0;
    if (itemType === "salaries") return recon.salaries ?? 0;
    if (itemType === "dividends") return recon.dividends ?? 0;
    if (itemType === "contractors") return recon.contractors ?? 0;
    if (itemType === "direct_costs") return recon.directCosts ?? 0;
    if (itemType === "other_expenses") return recon.outgoings ?? 0;
    if (itemType === "corporation_tax") return recon.corpTax ?? 0;
    if (itemType === "vat") return recon.vat ?? 0;
    if (itemType === "non_operating_income") return recon.nonOperatingIncome ?? 0;
    if (itemType === "non_operating_expenses") return recon.nonOperatingExpenses ?? 0;
    if (itemType === "other_cash_movements") return recon.other ?? 0;

    // Fallback based on label text if mappedItemType was not set
    const l = (rowLabel || "").toLowerCase();
    if (l.includes("revenue") || l.includes("confirmed cash") || l.includes("incoming cash")) return recon.revenue ?? 0;
    if (l.includes("salar") || l.includes("payroll") || l.includes("paye") || l.includes("pension")) return recon.salaries ?? 0;
    if (l.includes("dividend")) return recon.dividends ?? 0;
    if (l.includes("contractor")) return recon.contractors ?? 0;
    if (l.includes("direct cost")) return recon.directCosts ?? 0;
    if (l.includes("other expense") || l.includes("outgoing") || l.includes("overhead")) return recon.outgoings ?? 0;
    if (l.includes("corp")) return recon.corpTax ?? 0;
    if (l.includes("vat")) return recon.vat ?? 0;
    if (l.includes("non-operating income")) return recon.nonOperatingIncome ?? 0;
    if (l.includes("non-operating expense")) return recon.nonOperatingExpenses ?? 0;
    if (l.includes("other cash movement")) return recon.other ?? 0;

    return null;
  }, [effectiveReconActuals, combinedTransferTxVal]);

  // Target and next month column info
  const targetCol = useMemo(() => {
    if (!reconData?.selectedCols) return null;
    return reconData.selectedCols.find(c => c.type === "target") || reconData.selectedCols[1] || null;
  }, [reconData]);

  const nextCol = useMemo(() => {
    if (!reconData?.selectedCols) return null;
    return reconData.selectedCols.find(c => c.type === "next") || reconData.selectedCols[2] || null;
  }, [reconData]);

  // Parse a raw cell note into internal general note + client-facing Pulse note
  const parseNoteParts = useCallback((rawNote) => {
    const raw = String(rawNote || "").replace(/\r\n/g, "\n").trim();
    if (!raw) return { generalNote: "", pulseNote: "" };
    const bulletLineRe = /^\s*•\s+.+:\s*(?:set to|[+-]?[£$€]|custom formula)/i;
    const markerRe = /(?:^|\n)\s*\[(?:pulse\s+internal|internal(?:\s+note)?)\s*:?\s*\]\s*/i;
    const markerMatch = markerRe.exec(raw);
    if (markerMatch) {
      let clientPart = raw.slice(0, markerMatch.index).trim();
      const fullWrap = /^\[Note:\s*([\s\S]*?)\]$/i.exec(clientPart);
      if (fullWrap) clientPart = String(fullWrap[1] || "").trim();
      const internalPart = raw.slice(markerMatch.index + markerMatch[0].length).trim();
      return { generalNote: internalPart, pulseNote: clientPart };
    }
    if (/\[Note:\s*[\s\S]*?\]/i.test(raw)) {
      const clientParts = [];
      const noteRe = /\[Note:\s*([\s\S]*?)\]/gi;
      let m;
      while ((m = noteRe.exec(raw)) !== null) {
        const inner = String(m[1] || "").trim();
        if (inner) clientParts.push(inner);
      }
      const internalLines = raw
        .replace(/\[Note:\s*[\s\S]*?\]/gi, "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !bulletLineRe.test(l));
      return {
        generalNote: internalLines.join("\n"),
        pulseNote: clientParts.join("; "),
      };
    }
    const cleanLines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !bulletLineRe.test(l));
    return { generalNote: cleanLines.join("\n"), pulseNote: "" };
  }, []);

  const formatCombinedNote = useCallback((generalText, pulseText) => {
    const g = String(generalText || "").trim();
    const p = String(pulseText || "").trim();
    if (p && g) return `[Note: ${p}]\n[Pulse internal]\n${g}`;
    if (p) return `[Note: ${p}]`;
    if (g) return `[Pulse internal]\n${g}`;
    return "";
  }, []);

  const getComposablePairForCell = useCallback((row, colObj = null) => {
    const map = reconData?.composableByPair;
    if (!map || typeof map !== "object" || !row) return null;
    const rowKey = getReconRowKey(row);
    const parentBaseRow = (reconData?.rows || []).find((r) => getReconTargetAdjRowKey(r) === rowKey);
    const mappedType = row.mappedItemType || parentBaseRow?.mappedItemType || "";
    const compKey = RECON_TYPE_TO_COMPOSABLE_KEY[mappedType] || "";
    const ym = colObj?.monthKey || reconData?.targetMonthKey || "";
    if (!compKey || !ym) return null;
    return map[`${compKey}::${ym}`] || null;
  }, [reconData?.composableByPair, reconData?.rows, reconData?.targetMonthKey]);

  const resolveNotePartsForCell = useCallback((row, cell, colObj = null) => {
    const rawNote = String(cell?.note || "");
    if (rawNote.includes("[Pulse internal]") || rawNote.includes("[Note:")) {
      return parseNoteParts(rawNote);
    }
    const compEntry = getComposablePairForCell(row, colObj);
    if (
      compEntry &&
      (compEntry.primaryInternalNote || compEntry.primaryClientNote || compEntry.totalStackCount > 0)
    ) {
      return {
        generalNote: compEntry.primaryInternalNote || "",
        pulseNote: compEntry.primaryClientNote || "",
      };
    }
    return parseNoteParts(rawNote);
  }, [getComposablePairForCell, parseNoteParts]);

  // Match unreconciled items belonging to a Cash row or adjustment row
  const getUnreconItemsForRow = useCallback((mappedItemType, rowLabel = "") => {
    const list = liveUnreconItems || reconData?.unreconciledItems || [];
    if (!list || list.length === 0) return [];
    const l = String(rowLabel || "").toLowerCase();

    return list.filter(u => {
      if (u.isNonCash) return false;
      const cat = String(u.cashflowCategory || u.suggestedCategory || u.category || "").toLowerCase();
      const rawAmt = parseAmount(u.amount || u.inAmount || u.outAmount);
      const isOutflow = u.isNegative !== undefined ? Boolean(u.isNegative) : (parseAmount(u.outAmount) > 0 || rawAmt < 0);

      if (mappedItemType === "confirmed_cash" || l.includes("incoming cash") || l.includes("confirmed cash") || l.includes("revenue")) {
        return cat === "revenue" || (!isOutflow && (!cat || cat === "revenue"));
      }
      if (mappedItemType === "salaries" || l.includes("salar")) {
        return cat === "salaries" || cat === "paye" || cat === "pension";
      }
      if (mappedItemType === "dividends" || l.includes("dividend")) {
        return cat === "dividends";
      }
      if (mappedItemType === "contractors" || l.includes("contractor")) {
        return cat === "contractors";
      }
      if (mappedItemType === "direct_costs" || l.includes("direct cost")) {
        return cat === "direct costs";
      }
      if (mappedItemType === "other_expenses" || l.includes("other expense")) {
        return cat === "outgoings" || (isOutflow && (!cat || !["salaries", "paye", "pension", "dividends", "contractors", "direct costs", "vat", "corp tax", "transfer", "other"].includes(cat)));
      }
      if (mappedItemType === "corporation_tax" || l.includes("corporation tax")) {
        return cat === "corp tax";
      }
      if (mappedItemType === "vat" || mappedItemType === "tax_transfer" || l.includes("vat")) {
        return cat === "vat" || cat === "transfer";
      }
      if (mappedItemType === "other_cash_movements" || l.includes("other adjustment") || l.includes("other cash")) {
        return cat === "other";
      }
      return false;
    });
  }, [liveUnreconItems, reconData?.unreconciledItems]);

  // Generate context-aware suggested internal & client-facing Pulse notes
  const generateSuggestedNotesForRow = useCallback(({
    rowLabel = "",
    mappedItemType = "",
    targetMonthLabel = "",
    nextMonthLabel = "",
    targetAdjVal = 0,
    nextOffsetVal = null,
    isLinkedOffset = false
  }) => {
    const tMonth = targetMonthLabel || targetCol?.label || reconData?.targetMonthLabel || "this month";
    const nMonth = nextMonthLabel || nextCol?.label || "next month";
    const cleanTitle = String(rowLabel || "Cashflow")
      .replace(/^\s*↳\s*/i, "")
      .replace(/\b(adjustment|adjustments|outgoing|incoming)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim() || "Cashflow";
    const cleanLower = mappedItemType === "tax_transfer"
      ? "tax transfers (Corporation tax & VAT)"
      : cleanTitle.toLowerCase();
    const isInflowCat = mappedItemType === "confirmed_cash" || mappedItemType === "non_operating_income" ||
      cleanLower.includes("incoming") || cleanLower.includes("confirmed cash") || cleanLower.includes("revenue");

    const unreconForCat = getUnreconItemsForRow(mappedItemType, rowLabel);
    let unreconSummary = "";
    if (unreconForCat.length > 0) {
      const sample = unreconForCat.slice(0, 2).map(u => {
        const p = String(u.payee || u.particulars || "item").trim();
        const a = Math.abs(parseAmount(u.amount || u.inAmount || u.outAmount));
        return `${p} ${formatGBP(a)}`;
      }).join(", ");
      unreconSummary = unreconForCat.length > 2
        ? `${sample} + ${unreconForCat.length - 2} more`
        : sample;
    }

    const absTarget = Math.abs(Number(targetAdjVal) || 0);
    const fmtTargetAbs = formatGBP(absTarget);
    const fmtTargetSigned = formatGBP(Number(targetAdjVal) || 0);

    const varSummary = getSettlementVarianceForType(mappedItemType);
    const varItems = varSummary?.items || [];
    const hasVariance = varItems.length > 0;
    const varImpact = varSummary?.totalCashImpact || 0;
    const varImpactStr = formatSignedGBP(varImpact);
    const varClause = hasVariance ? buildSettlementVarianceClause(varItems, mappedItemType) : "";

    // Case 1: Single-month adjustment (no Next Month offset, or zero timing offset when only permanent FX/settlement variance applies)
    if (nextOffsetVal === null || nextOffsetVal === undefined || (hasVariance && Math.abs(Number(nextOffsetVal) || 0) < 0.005)) {
      if (hasVariance && unreconForCat.length > 0) {
        return {
          targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank actuals (${fmtTargetSigned} adjustment). Includes permanent FX/settlement variance (${varImpactStr}): ${varClause}; plus unreconciled ${isInflowCat ? "receipt" : "payment"} (${unreconSummary}).`,
          targetPulse: `Adjusted by ${fmtTargetSigned} to match ${tMonth} bank actuals: includes permanent FX/settlement variance (${varImpactStr}: ${varClause}) and ${isInflowCat ? "receipts" : "payments"} awaiting reconciliation (${unreconSummary}).`,
          nextGeneral: "",
          nextPulse: ""
        };
      }
      if (hasVariance) {
        return {
          targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank actuals (${fmtTargetSigned} adjustment). Includes permanent FX/settlement variance (${varImpactStr}): ${varClause}.`,
          targetPulse: `Includes ${varImpactStr} permanent FX/settlement variance on settled items in ${tMonth}: ${varClause}.`,
          nextGeneral: "",
          nextPulse: ""
        };
      }
      if (unreconForCat.length > 0) {
        return {
          targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank actuals (${fmtTargetSigned} adjustment; includes unreconciled ${isInflowCat ? "receipt" : "payment"}: ${unreconSummary}).`,
          targetPulse: isInflowCat
            ? `Includes ${fmtTargetAbs} received in the bank in ${tMonth} awaiting invoice reconciliation.`
            : `Adjusted by ${fmtTargetSigned} to match actual ${cleanLower} paid in ${tMonth} (includes items awaiting reconciliation).`,
          nextGeneral: "",
          nextPulse: ""
        };
      }
      return {
        targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank transactions (${fmtTargetSigned} adjustment).`,
        targetPulse: `Adjusted by ${fmtTargetSigned} to align with actual ${cleanLower} bank transactions in ${tMonth}.`,
        nextGeneral: "",
        nextPulse: ""
      };
    }

    // Case 2: Two-month offset (Target Month + Next Month)
    const numNext = Number(nextOffsetVal) || 0;
    const absNext = Math.abs(numNext);
    const fmtNextAbs = formatGBP(absNext);
    const fmtNextSigned = formatGBP(numNext);

    let twoMonthResult;

    // 2a. Unreconciled receipt / payment timing lag (e.g. Thrive £4,350 unreconciled payment)
    if (unreconForCat.length > 0 || (isLinkedOffset && isInflowCat)) {
      const detailText = unreconSummary ? ` (${unreconSummary})` : ` (${fmtNextAbs})`;
      twoMonthResult = {
        targetGeneral: `Includes unreconciled bank ${isInflowCat ? "receipt" : "payment"}${detailText} in ${tMonth} not yet matched in accounting software. Offset applied in ${nMonth}.`,
        targetPulse: isInflowCat
          ? `Includes ${hasVariance ? fmtNextAbs : fmtTargetAbs} received in the bank in ${tMonth} awaiting invoice reconciliation.`
          : `Includes ${hasVariance ? fmtNextAbs : fmtTargetAbs} paid in ${tMonth} awaiting bill reconciliation.`,
        nextGeneral: isLinkedOffset
          ? `Auto-reversing offset (${fmtNextSigned}) for ${tMonth} unreconciled ${cleanLower}${detailText} whose open invoice/bill pushed into ${nMonth}. Automatically clears once reconciled.`
          : `Offset (${fmtNextSigned}) for ${tMonth} unreconciled ${cleanLower}${detailText} carried into ${nMonth}.`,
        nextPulse: isInflowCat
          ? `Adjusted by ${fmtNextSigned} to reflect revenue already received in the bank in ${tMonth}.`
          : `Adjusted by ${fmtNextSigned} to reflect ${cleanLower} already paid in ${tMonth}.`
      };
    } else if (!isInflowCat && targetAdjVal > 0 && numNext < 0) {
      // 2b. Partial or full cash deferral / early payment across months (e.g. Orinoco salary deferral)
      twoMonthResult = {
        targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank actuals (${fmtTargetSigned} vs forecast). ${fmtNextAbs} deferred to ${nMonth}.`,
        targetPulse: `Adjusted to match actual ${cleanLower} paid in ${tMonth} (${fmtNextAbs} deferred to ${nMonth}).`,
        nextGeneral: `Carry-over ${cleanLower} outflow (${fmtNextSigned}) deferred from ${tMonth}.`,
        nextPulse: `Includes ${fmtNextAbs} of ${tMonth} ${cleanLower} deferred into ${nMonth}.`
      };
    } else if (!isInflowCat && targetAdjVal < 0 && numNext > 0) {
      twoMonthResult = {
        targetGeneral: `Reconciled ${cleanLower} to ${tMonth} bank actuals (${fmtTargetSigned} vs forecast). ${fmtNextAbs} offset in ${nMonth}.`,
        targetPulse: `Adjusted to match actual ${cleanLower} paid in ${tMonth} (includes ${fmtNextAbs} paid ahead of ${nMonth}).`,
        nextGeneral: `Offset (${fmtNextSigned}) for ${cleanLower} already paid in ${tMonth}.`,
        nextPulse: `Reduced by ${fmtNextAbs} for ${cleanLower} already paid in ${tMonth}.`
      };
    } else {
      twoMonthResult = {
        targetGeneral: `Reconciled ${cleanLower} for ${tMonth} (${fmtTargetSigned} adjustment) with ${fmtNextSigned} offset in ${nMonth}.`,
        targetPulse: `Adjusted by ${fmtTargetSigned} to reflect ${tMonth} timing difference carried into ${nMonth}.`,
        nextGeneral: `${isLinkedOffset ? "Auto-reversing offset" : "Carry-over adjustment"} (${fmtNextSigned}) from ${tMonth} ${cleanLower}.`,
        nextPulse: `Adjusted by ${fmtNextSigned} to offset ${tMonth} ${cleanLower} timing difference.`
      };
    }

    if (hasVariance) {
      return {
        targetGeneral: `${twoMonthResult.targetGeneral} Permanent FX/settlement variance (${varImpactStr}: ${varClause}) remains in ${tMonth}.`,
        targetPulse: `${twoMonthResult.targetPulse} Permanent FX/settlement variance (${varImpactStr}) remains in ${tMonth}: ${varClause}.`,
        nextGeneral: `${twoMonthResult.nextGeneral} Excludes ${varImpactStr} permanent FX/settlement variance absorbed in ${tMonth}.`,
        nextPulse: `${twoMonthResult.nextPulse} (excludes ${varImpactStr} settled FX/settlement difference from ${tMonth}).`
      };
    }

    return twoMonthResult;
  }, [targetCol, nextCol, reconData?.targetMonthLabel, getUnreconItemsForRow, getSettlementVarianceForType]);

  // Helper: check if recon figure is actively in use for a row
  const isReconUsedForRow = useCallback((row) => {
    const adjKey = getReconTargetAdjRowKey(row);
    if (!row.mappedItemType || !adjKey || !effectiveReconActuals || !reconData?.rows) return false;

    const adjRowObj = reconData.rows.find(r => getReconRowKey(r) === adjKey);
    const adjCell = adjRowObj?.cells.find(c => c.colIdx === targetCol?.colIdx);
    let reconVal = 0;
    if (row.mappedItemType === "confirmed_cash") reconVal = effectiveReconActuals.revenue;
    else if (row.mappedItemType === "salaries") reconVal = effectiveReconActuals.salaries;
    else if (row.mappedItemType === "dividends") reconVal = effectiveReconActuals.dividends;
    else if (row.mappedItemType === "contractors") reconVal = effectiveReconActuals.contractors;
    else if (row.mappedItemType === "direct_costs") reconVal = effectiveReconActuals.directCosts;
    else if (row.mappedItemType === "other_expenses") reconVal = effectiveReconActuals.outgoings;
    else if (row.mappedItemType === "corporation_tax") reconVal = effectiveReconActuals.corpTax;
    else if (row.mappedItemType === "vat") reconVal = effectiveReconActuals.vat;
    else if (row.mappedItemType === "non_operating_income") reconVal = effectiveReconActuals.nonOperatingIncome;
    else if (row.mappedItemType === "non_operating_expenses") reconVal = effectiveReconActuals.nonOperatingExpenses;
    else if (row.mappedItemType === "other_cash_movements") reconVal = effectiveReconActuals.other;

    if (
      adjCell?.hasFormula &&
      adjCell?.reconMatchedTargetAmount !== null &&
      adjCell?.reconMatchedTargetAmount !== undefined &&
      Math.abs(adjCell.reconMatchedTargetAmount - Number(reconVal || 0)) < 0.01
    ) {
      return true;
    }
    const raw = adjCell?.rawVal;
    if (typeof raw === "string" && (raw.startsWith("=") || /^['’]=/.test(raw))) {
      const reconFixed = reconVal !== undefined && reconVal !== null ? Number(reconVal).toFixed(2) : "";
      if (reconFixed && (raw.includes(reconFixed) || raw.replace(/^['’]/, "").includes(reconFixed))) {
        return true;
      }
    }
    return false;
  }, [reconData, effectiveReconActuals, targetCol]);

  // Helper: check if combined transfer recon figure is actively in use (legacy transfer_recon OR Option A split single_recon)
  const isReconUsedForTransfer = useCallback((elem) => {
    const vatAdjKey = getReconRowKey(elem?.vatAdjRow);
    const corpAdjKey = getReconRowKey(elem?.corpAdjRow);
    if (!vatAdjKey || !reconData?.rows || combinedTransferTxVal === null) return false;

    const adjRowObj = reconData.rows.find(r => getReconRowKey(r) === vatAdjKey);
    const adjCell = adjRowObj?.cells.find(c => c.colIdx === targetCol?.colIdx);
    if (
      adjCell?.isReconTransferFormula &&
      adjCell?.reconMatchedTargetAmount !== null &&
      adjCell?.reconMatchedTargetAmount !== undefined &&
      Math.abs(adjCell.reconMatchedTargetAmount - combinedTransferTxVal) < 0.01
    ) {
      return true;
    }
    const raw = adjCell?.rawVal;
    if (typeof raw === "string" && (raw.startsWith("=") || /^['’]=/.test(raw))) {
      const cleanRaw = raw.replace(/^['’]/, "").toUpperCase();
      const fixedStr = combinedTransferTxVal.toFixed(2);
      const intStr = String(Math.round(combinedTransferTxVal));
      if (cleanRaw.includes("SUM") && (cleanRaw.includes(fixedStr) || cleanRaw.includes(intStr))) {
        return true;
      }
    }
    // Check Option A split: corpBase + corpAdj + vatBase + vatAdj matches combinedTransferTxVal
    if (corpAdjKey && elem?.corpBaseRow && elem?.vatBaseRow) {
      const corpAdjRowObj = reconData.rows.find(r => getReconRowKey(r) === corpAdjKey);
      const cAdjCell = corpAdjRowObj?.cells.find(c => c.colIdx === targetCol?.colIdx);
      const cBaseCell = elem.corpBaseRow.cells?.find(c => c.colIdx === targetCol?.colIdx);
      const vBaseCell = elem.vatBaseRow.cells?.find(c => c.colIdx === targetCol?.colIdx);
      const hasSplitRecon = Boolean(
        (cAdjCell?.reconMatchedTargetAmount !== null && cAdjCell?.reconMatchedTargetAmount !== undefined) ||
          (adjCell?.reconMatchedTargetAmount !== null && adjCell?.reconMatchedTargetAmount !== undefined)
      );
      if (hasSplitRecon) {
        const numOf = (c) => (c?.numVal !== undefined && c?.numVal !== null ? Number(c.numVal) : parseAmount(c?.v));
        const totalApplied = numOf(cBaseCell) + numOf(cAdjCell) + numOf(vBaseCell) + numOf(adjCell);
        if (Math.abs(totalApplied - combinedTransferTxVal) < 0.05) {
          return true;
        }
      }
    }
    return false;
  }, [reconData, combinedTransferTxVal, targetCol]);

  // Handle Mark Resolved Toggle
  const handleToggleResolved = async (cell, fallbackRowKey = "") => {
    if (isReadOnly || !reconData || !currentClientInfo || !cell) return;
    const cellRowKey = getReconRowKey(cell) || fallbackRowKey;
    const cellKey = `${cellRowKey}_${cell.colIdx}`;
    if (resolvingCellKey === cellKey) return;
    const targetState = !cell.isResolved;
    setResolvingCellKey(cellKey);
    setError("");
    dismissToast("cashflow-recon-error");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "toggle_cash_cell_resolved",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          rowKey: cellRowKey,
          ...(cell.sheetRow ? { sheetRow: cell.sheetRow } : {}),
          colIdx: cell.colIdx,
          resolved: targetState,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to update resolved status");

      // Update local state optimistically
      setReconData(prev => {
        if (!prev) return prev;
        const newRows = prev.rows.map(r => {
          if (getReconRowKey(r) !== cellRowKey) return r;
          const newCells = r.cells.map(c => {
            if (c.colIdx !== cell.colIdx) return c;
            return {
              ...c,
              isResolved: targetState,
              bg: targetState ? RESOLVED_GREEN : null
            };
          });
          return { ...r, cells: newCells };
        });
        return { ...prev, rows: newRows };
      });
      setSuccessMsg(
        isAdmin && cell.colLetter && cell.sheetRow
          ? (targetState ? `Cell ${cell.colLetter}${cell.sheetRow} marked resolved.` : `Cell ${cell.colLetter}${cell.sheetRow} un-marked.`)
          : (targetState ? "Item marked resolved." : "Item unmarked.")
      );
    } catch (err) {
      console.error("Error toggling resolved:", err);
      setError(err.message);
    } finally {
      setResolvingCellKey(null);
    }
  };

  // Open Edit Cell Modal / Input
  const handleStartEdit = (row, cell) => {
    const colObj = (reconData?.selectedCols || []).find(c => c.colIdx === cell.colIdx || (cell.colLetter && c.colLetter === cell.colLetter));
    const adjKey = getReconRowKey(row);
    const parentBaseRow = (reconData?.rows || []).find(r => getReconTargetAdjRowKey(r) === adjKey);
    const mappedType = row.mappedItemType || parentBaseRow?.mappedItemType || "";
    const curNum = (cell?.numVal !== undefined && cell?.numVal !== null) ? cell.numVal : parseAmount(cell?.v);

    setEditingCell({
      rowKey: adjKey,
      sheetRow: row.sheetRow ?? null,
      colIdx: cell.colIdx,
      colLetter: cell.colLetter || colObj?.colLetter || "",
      colLabel: colObj?.label || reconData?.targetMonthLabel || "",
      monthKey: colObj?.monthKey || reconData?.targetMonthKey || "",
      hasFormula: Boolean(cell.hasFormula),
      label: row.label,
      mappedItemType: mappedType,
      currentValue: cell.v,
      rawValue: cell.rawVal ?? cell.v,
      currentNote: cell.note || ""
    });
    const rawStr = cell.rawVal !== null && cell.rawVal !== undefined ? String(cell.rawVal) : (cell.v || "");
    const cleanRaw = rawStr.replace(/^['’]=/, "=");
    let initEditVal = cleanRaw;
    if (!isAdmin && (cleanRaw.startsWith("=") || cell.hasFormula)) {
      const displayNum = cell.v ? String(cell.v).replace(/[£,\s]/g, "") : "0";
      initEditVal = displayNum;
      setEditValue(displayNum);
    } else {
      setEditValue(cleanRaw);
    }

    const existingParts = resolveNotePartsForCell(row, cell, colObj);
    let initGeneralNote = "";
    let initPulseNote = "";
    if (existingParts.generalNote || existingParts.pulseNote) {
      initGeneralNote = existingParts.generalNote;
      initPulseNote = existingParts.pulseNote;
      setEditGeneralNote(initGeneralNote);
      setEditPulseNote(initPulseNote);
    } else if (Math.abs(curNum) >= 0.005) {
      const suggested = generateSuggestedNotesForRow({
        rowLabel: parentBaseRow?.label || row.label,
        mappedItemType: mappedType,
        targetMonthLabel: colObj?.label || reconData?.targetMonthLabel || "",
        targetAdjVal: curNum,
        nextOffsetVal: null
      });
      initGeneralNote = suggested.targetGeneral;
      initPulseNote = suggested.targetPulse;
      setEditGeneralNote(initGeneralNote);
      setEditPulseNote(initPulseNote);
    } else {
      setEditGeneralNote("");
      setEditPulseNote("");
    }
    editModalBaselineRef.current = { val: initEditVal, general: initGeneralNote, pulse: initPulseNote };
  };

  // Optimistically update adjustment cell(s) and summary rows in local state so the table updates in place without flashing
  const applyOptimisticCellUpdates = useCallback((adjustmentsList = [], colSelector = null, resolvedTargets = []) => {
    setReconData(prev => {
      if (!prev || !prev.rows) return prev;
      const targetColObj =
        (typeof colSelector === "object" && colSelector !== null
          ? (prev.selectedCols || []).find(
              c => c.colIdx === colSelector.colIdx || (colSelector.colLetter && c.colLetter === colSelector.colLetter)
            )
          : (prev.selectedCols || []).find(c => colSelector && c.colLetter === colSelector)) ||
        (prev.selectedCols || []).find(c => c.type === "target");
      if (!targetColObj) return prev;
      const colIdx = targetColObj.colIdx;
      const colLetter = targetColObj.colLetter || (typeof colSelector === "string" ? colSelector : colSelector?.colLetter || "");

      const resolvedSet = new Set(resolvedTargets);
      const adjMap = new Map();
      let totalDelta = 0;

      const resolveSpecNumeric = (spec) => {
        if (!spec || typeof spec !== "object") return null;
        if (spec.kind === "single_recon") {
          const refRow = prev.rows.find(r => getReconRowKey(r) === spec.baseRowKey);
          const refCell = refRow?.cells.find(c => c.colIdx === colIdx);
          const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
          return Number(spec.actualAmount) - refVal;
        }
        if (spec.kind === "transfer_recon") {
          const sumKeys = [spec.corpBaseRowKey, spec.corpAdjRowKey, spec.vatBaseRowKey];
          let sumRef = 0;
          sumKeys.forEach(rk => {
            const refRow = prev.rows.find(r => getReconRowKey(r) === rk);
            const refCell = refRow?.cells.find(c => c.colIdx === colIdx);
            const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
            sumRef += refVal;
          });
          return Number(spec.actualAmount) - sumRef;
        }
        if (spec.kind === "linked_offset") {
          const refRow = prev.rows.find(r => getReconRowKey(r) === spec.sourceRowKey);
          const refCell = refRow?.cells.find(c => c.colIdx === spec.targetColIdx);
          const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
          return -refVal;
        }
        return null;
      };

      adjustmentsList.forEach(({ rowKey, sheetRow, rawVal, expectedNumVal, formulaSpec, note }) => {
        const adjKey = rowKey || (sheetRow ? cashRowNumToKey(sheetRow) || `t1_recon_${sheetRow}` : "");
        if (!adjKey) return;
        const adjRow = prev.rows.find(r => getReconRowKey(r) === adjKey);
        const adjCell = adjRow?.cells.find(c => c.colIdx === colIdx);
        const oldVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null) ? adjCell.numVal : parseAmount(adjCell?.v);
        let newNumVal = null;

        const str = rawVal !== null && rawVal !== undefined ? String(rawVal).trim() : "";
        const formulaMatch = str.match(/^=\s*(-?\d+(?:\.\d+)?)\s*-\s*([A-Z]+)(\d+)$/i);
        const sumFormulaMatch = str.match(/^=\s*(-?\d+(?:\.\d+)?)\s*-\s*SUM\(\s*([A-Z]+)(\d+)\s*:\s*([A-Z]+)(\d+)\s*\)$/i);
        const addFormulaMatch = str.match(/^=\s*(-?\d+(?:\.\d+)?)\s*-\s*\(\s*([A-Z]+)(\d+)\s*\+\s*([A-Z]+)(\d+)\s*\+\s*([A-Z]+)(\d+)\s*\)$/i);
        const negCellMatch = str.match(/^=\s*-\s*([A-Z]+)(\d+)$/i);
        if (typeof expectedNumVal === "number" && Number.isFinite(expectedNumVal)) {
          newNumVal = expectedNumVal;
        } else if (formulaSpec) {
          newNumVal = resolveSpecNumeric(formulaSpec);
        } else if (formulaMatch) {
          const targetTotal = parseFloat(formulaMatch[1]);
          const refRowNum = parseInt(formulaMatch[3], 10);
          const refRow = prev.rows.find(r => r.sheetRow === refRowNum);
          const refCell = refRow?.cells.find(c => c.colIdx === colIdx);
          const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
          newNumVal = targetTotal - refVal;
        } else if (sumFormulaMatch) {
          const targetTotal = parseFloat(sumFormulaMatch[1]);
          const startRow = parseInt(sumFormulaMatch[3], 10);
          const endRow = parseInt(sumFormulaMatch[5], 10);
          let sumRef = 0;
          prev.rows.forEach(r => {
            if (r.sheetRow >= startRow && r.sheetRow <= endRow) {
              const refCell = r.cells.find(c => c.colIdx === colIdx);
              const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
              sumRef += refVal;
            }
          });
          newNumVal = targetTotal - sumRef;
        } else if (addFormulaMatch) {
          const targetTotal = parseFloat(addFormulaMatch[1]);
          const rNums = [parseInt(addFormulaMatch[3], 10), parseInt(addFormulaMatch[5], 10), parseInt(addFormulaMatch[7], 10)];
          let sumRef = 0;
          rNums.forEach(rn => {
            const refRow = prev.rows.find(r => r.sheetRow === rn);
            const refCell = refRow?.cells.find(c => c.colIdx === colIdx);
            const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
            sumRef += refVal;
          });
          newNumVal = targetTotal - sumRef;
        } else if (negCellMatch) {
          const refColLetter = negCellMatch[1].toUpperCase();
          const refRowNum = parseInt(negCellMatch[2], 10);
          const refColObj = (prev.selectedCols || []).find(c => c.colLetter === refColLetter);
          const refRow = prev.rows.find(r => r.sheetRow === refRowNum);
          const refCell = refRow?.cells.find(c => c.colIdx === refColObj?.colIdx);
          const refVal = (refCell?.numVal !== undefined && refCell?.numVal !== null) ? refCell.numVal : parseAmount(refCell?.v);
          newNumVal = -refVal;
        } else if (str === "") {
          newNumVal = 0;
        } else if (!str.startsWith("=")) {
          newNumVal = parseAmount(str);
        }

        if (newNumVal !== null && !isNaN(newNumVal)) {
          const delta = newNumVal - oldVal;
          totalDelta += delta;
          adjMap.set(adjKey, { rawVal: str, formulaSpec, newNumVal, delta, note });
        } else {
          adjMap.set(adjKey, { rawVal: str, formulaSpec, newNumVal: null, delta: 0, note });
        }
      });

      const closingRowObj = prev.rows.find(row => (row.label || "").toLowerCase().trim() === "closing balance");
      const closingRowNum = closingRowObj?.sheetRow;

      const newRows = prev.rows.map(r => {
        const rKey = getReconRowKey(r);
        const adjUpdate = adjMap.get(rKey);
        const isResolvedTarget = resolvedSet.has(rKey) || (r.sheetRow && resolvedSet.has(r.sheetRow));
        const lowerLabel = (r.label || "").toLowerCase().trim();
        const isNetRow = lowerLabel.includes("net cash movement");
        const isClosingRow = lowerLabel === "closing balance";
        const isDiffRow = Boolean(r.isDifferenceRow);

        if (!adjUpdate && !isResolvedTarget && !(totalDelta !== 0 && (isNetRow || isClosingRow || isDiffRow))) {
          return r;
        }

        const newCells = r.cells.map(c => {
          if (c.colIdx !== colIdx) return c;
          const updated = { ...c };
          if (isResolvedTarget) {
            updated.isResolved = true;
            updated.bg = RESOLVED_GREEN;
          }
          if (adjUpdate) {
            if (adjUpdate.rawVal !== undefined) updated.rawVal = adjUpdate.rawVal;
            if (adjUpdate.formulaSpec) {
              updated.hasFormula = true;
              if (adjUpdate.formulaSpec.kind === "single_recon" || adjUpdate.formulaSpec.kind === "transfer_recon") {
                updated.reconMatchedTargetAmount = Number(adjUpdate.formulaSpec.actualAmount);
              }
              if (adjUpdate.formulaSpec.kind === "transfer_recon") updated.isReconTransferFormula = true;
              if (adjUpdate.formulaSpec.kind === "linked_offset") updated.isLinkedNextOffset = true;
            }
            if (adjUpdate.newNumVal !== null) {
              updated.numVal = adjUpdate.newNumVal;
              updated.v = formatGBP(adjUpdate.newNumVal);
            }
            if (adjUpdate.note !== undefined) {
              updated.note = adjUpdate.note;
            }
          } else if (totalDelta !== 0 && (isNetRow || isClosingRow)) {
            const curNum = (c.numVal !== undefined && c.numVal !== null) ? c.numVal : parseAmount(c.v);
            const nextNum = curNum + totalDelta;
            updated.numVal = nextNum;
            updated.v = formatGBP(nextNum);
          } else if (totalDelta !== 0 && isDiffRow && String(c.v || "").trim() !== "") {
            const curNum = (c.numVal !== undefined && c.numVal !== null) ? c.numVal : parseAmount(c.v);
            const rawUpper = String(c.rawVal || "").toUpperCase();
            const isSubtracted = Boolean(
              c.isClosingSubtracted ||
              (closingRowNum && colLetter && rawUpper.includes(`-${colLetter.toUpperCase()}${closingRowNum}`))
            );
            const diffDelta = isSubtracted ? -totalDelta : totalDelta;
            const nextNum = curNum + diffDelta;
            updated.numVal = nextNum;
            updated.v = formatGBP(nextNum);
          }
          return updated;
        });

        return { ...r, cells: newCells };
      });

      return { ...prev, rows: newRows };
    });
  }, []);

  // Save Adjustment Edit (plus any note update entered in the Edit Adjustment modal)
  const handleSaveEdit = async () => {
    if (isReadOnly || !editingCell || !currentClientInfo) return;
    setSavingEdit(true);
    setError("");
    dismissToast("cashflow-recon-error");
    try {
      const cleanVal = typeof editValue === "string" ? editValue.trim().replace(/^['’]=/, "=") : editValue;
      const targetEdit = { ...editingCell };
      const finalNote = formatCombinedNote(editGeneralNote, editPulseNote);
      const baseline = editModalBaselineRef.current || { val: "", general: "", pulse: "" };
      const valueChanged = String(cleanVal ?? "").trim() !== String(baseline.val ?? "").trim();
      const noteChanged =
        String(editGeneralNote || "").trim() !== String(baseline.general || "").trim() ||
        String(editPulseNote || "").trim() !== String(baseline.pulse || "").trim() ||
        finalNote !== String(targetEdit.currentNote || "").trim();

      // Protect formula/recon_pin cells when a non-admin edits only the note
      const isFormulaLockedForNonAdmin =
        !isAdmin &&
        !valueChanged &&
        (targetEdit.hasFormula || String(targetEdit.rawValue || "").trim().startsWith("="));
      if (isFormulaLockedForNonAdmin) {
        if (!noteChanged) {
          setEditingCell(null);
          return;
        }
        const noteRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_cash_cell_note",
            clientId: currentClientInfo.clientId,
            cashTabSheetId: reconData?.cashTabSheetId,
            rowKey: targetEdit.rowKey,
            ...(targetEdit.sheetRow ? { sheetRow: targetEdit.sheetRow } : {}),
            colIdx: targetEdit.colIdx,
            note: finalNote,
            clientName: selectedClient
          })
        }).then(r => r.json());
        if (!noteRes.success) throw new Error(noteRes.error || "Failed to save note");
        setEditingCell(null);
        setSuccessMsg("Note saved.");
        await loadData(selectedClient, { silent: true });
        return;
      }

      applyOptimisticCellUpdates(
        [{ rowKey: targetEdit.rowKey, sheetRow: targetEdit.sheetRow, rawVal: cleanVal, note: noteChanged ? finalNote : undefined }],
        { colIdx: targetEdit.colIdx, colLetter: targetEdit.colLetter }
      );

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_adjustment",
          clientId: currentClientInfo.clientId,
          rowKey: targetEdit.rowKey,
          ...(targetEdit.sheetRow ? { sheetRow: targetEdit.sheetRow } : {}),
          ...(targetEdit.colLetter ? { colLetter: targetEdit.colLetter } : {}),
          colIdx: targetEdit.colIdx,
          value: cleanVal,
          clientName: selectedClient,
          ...(noteChanged
            ? {
                note: finalNote,
                colIdx: targetEdit.colIdx,
                ...(reconData?.cashTabSheetId !== undefined && reconData?.cashTabSheetId !== null
                  ? { cashTabSheetId: reconData.cashTabSheetId }
                  : {}),
              }
            : {}),
        })
      }).then(r => r.json());
      if (!res.success) throw new Error(res.error || "Failed to save adjustment");
      setEditingCell(null);
      setSuccessMsg(
        isAdmin && targetEdit.colLetter && targetEdit.sheetRow
          ? `Adjustment saved to Cash!${targetEdit.colLetter}${targetEdit.sheetRow}`
          : "Adjustment saved."
      );
      // Silently reload table in background to recalculate all formula cells without unmounting
      await loadData(selectedClient, { silent: true });
    } catch (err) {
      console.error("Error saving adjustment:", err);
      setError(err.message);
      await loadData(selectedClient, { silent: true });
    } finally {
      setSavingEdit(false);
    }
  };

  // Use Recon Figures: Calculate formula and check for overwrite
  const handleUseReconFigures = (row, targetMonthCell) => {
    if (!effectiveReconActuals) {
      setError(reconData?.reconError ? `Cannot apply recon figures: ${reconData.reconError}` : "No recon actuals available for this month.");
      return;
    }

    const itemType = row.mappedItemType;
    const recon = effectiveReconActuals;
    const colLetter = targetMonthCell?.colLetter || targetCol?.colLetter || "";
    const colIdx = targetMonthCell?.colIdx ?? targetCol?.colIdx;
    const baseRowKey = getReconRowKey(row);
    const targetAdjRowKey = getReconTargetAdjRowKey(row) || DEFAULT_RECON_ADJ_ROW_KEY_BY_TYPE[itemType] || "";
    const targetAdjustmentRow = row.targetAdjustmentRow ?? null;

    let reconVal = null;
    if (itemType === "confirmed_cash") reconVal = recon.revenue || 0;
    else if (itemType === "salaries") reconVal = recon.salaries || 0;
    else if (itemType === "dividends") reconVal = recon.dividends || 0;
    else if (itemType === "contractors") reconVal = recon.contractors || 0;
    else if (itemType === "direct_costs") reconVal = recon.directCosts || 0;
    else if (itemType === "other_expenses") reconVal = recon.outgoings || 0;
    else if (itemType === "corporation_tax") reconVal = recon.corpTax || 0;
    else if (itemType === "vat") reconVal = recon.vat || 0;
    else if (itemType === "non_operating_income") reconVal = recon.nonOperatingIncome || 0;
    else if (itemType === "non_operating_expenses") reconVal = recon.nonOperatingExpenses || 0;
    else if (itemType === "other_cash_movements") reconVal = recon.other || 0;
    else return;

    const formulaSpec = {
      kind: "single_recon",
      actualAmount: reconVal,
      baseRowKey,
      ...(row.sheetRow ? { baseSheetRow: row.sheetRow } : {}),
      colIdx,
      ...(colLetter ? { colLetter } : {}),
    };
    const formula = colLetter && row.sheetRow ? `=${reconVal.toFixed(2)}-${colLetter}${row.sheetRow}` : undefined;

    // Find destination adjustment row in table data
    const adjRowObj = reconData.rows.find(r => getReconRowKey(r) === targetAdjRowKey);
    const adjCell = adjRowObj?.cells.find(c => c.colIdx === colIdx);
    const currentVal = adjCell?.v ?? "";
    const rawVal = adjCell?.rawVal ?? "";
    const currentFormula = (typeof rawVal === "string" && (rawVal.startsWith("=") || /^['’]=/.test(rawVal))) ? rawVal.replace(/^['’]/, "") : "";
    const hasExistingFormula = Boolean(currentFormula || adjCell?.hasFormula);

    const baseCell = row.cells?.find(c => c.colIdx === colIdx);
    const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
    const expectedAdjVal = Number((reconVal - baseVal).toFixed(2));
    const varSummary = getSettlementVarianceForType(itemType);
    let suggestedNote = undefined;
    if (varSummary?.items?.length > 0) {
      const suggested = generateSuggestedNotesForRow({
        rowLabel: row.label,
        mappedItemType: itemType,
        targetMonthLabel: targetMonthCell?.label || targetCol?.label || reconData?.targetMonthLabel,
        targetAdjVal: expectedAdjVal,
        nextOffsetVal: null
      });
      suggestedNote = formatCombinedNote(suggested.targetGeneral, suggested.targetPulse) || undefined;
    }

    // Check if cell has a non-zero value or formula
    const cleanStr = String(rawVal || currentVal).replace(/[£,\s]/g, "").trim();
    const num = parseFloat(cleanStr);
    const isNonZero = cleanStr !== "" && cleanStr !== "0" && cleanStr !== "0.00" && !isNaN(num) && num !== 0;

    if (isNonZero || hasExistingFormula) {
      // Show warning modal
      setOverwriteModal({
        mappedItem: row.label,
        formula,
        formulaSpec,
        targetRow: targetAdjustmentRow,
        targetRowKey: targetAdjRowKey,
        colLetter,
        colIdx,
        currentValue: currentVal,
        currentFormula,
        adjRowLabel: adjRowObj?.label || (isAdmin && targetAdjustmentRow ? `Row ${targetAdjustmentRow}` : "Adjustment"),
        suggestedNote,
        applySuggestedNote: Boolean(suggestedNote),
        hasSettlementVariance: Boolean(suggestedNote)
      });
    } else {
      // Overwrite safe: apply immediately (attach FX/settlement note if cell has no existing note)
      const existingNote = String(adjCell?.note || "").trim();
      const noteToWrite = (!existingNote && suggestedNote) ? suggestedNote : undefined;
      executeApplyReconFormula(targetAdjustmentRow, colLetter, formula, noteToWrite, colIdx, targetAdjRowKey, formulaSpec);
    }
  };

  // Option A: Combined Transfer Recon opens Split Tax Transfer Reconciliation & Deferral Modal
  const handleUseCombinedTransferRecon = (elem, targetColObj, { defaultMissed = false } = {}) => {
    if (!effectiveReconActuals || !elem?.corpBaseRow || !elem?.corpAdjRow || !elem?.vatBaseRow || !elem?.vatAdjRow) {
      setError("Cannot apply split tax transfer recon: tax rows or actuals are missing.");
      return;
    }
    const col = targetColObj || targetCol;
    if (!col) return;
    const tIdx = (reconData.selectedCols || []).findIndex(c => c.colIdx === col.colIdx);
    const safeIdx = tIdx !== -1 ? tIdx : 1;
    const numOf = (cell) => (cell?.numVal !== undefined && cell?.numVal !== null ? Number(cell.numVal) : parseAmount(cell?.v));
    const corpBaseVal = numOf(elem.corpBaseRow?.cells?.[safeIdx]);
    const vatBaseVal = numOf(elem.vatBaseRow?.cells?.[safeIdx]);
    const transferActual = Number((combinedTransferTxVal ?? 0).toFixed(2));
    const isZeroTransfer = Math.abs(transferActual) < 0.005;
    const initialMode = defaultMissed || isZeroTransfer ? "missed" : "corp_first";
    const split = computeSplitTaxTransferAllocation({
      transferActual,
      corpCurrentTotal: corpBaseVal,
      vatCurrentTotal: vatBaseVal,
      mode: initialMode,
    });
    const tLbl = col.label || reconData?.targetMonthLabel || "this month";
    const nLbl = nextCol?.label || "next month";
    const shouldDefer = Boolean(nextCol && (defaultMissed || isZeroTransfer));
    setTransferSplitModal({
      elem,
      targetCol: col,
      transferActual,
      corpBaseVal,
      vatBaseVal,
      mode: initialMode,
      customCorpActual: String(split.corpActual),
      customVatActual: String(split.vatActual),
      deferToNextMonth: shouldDefer,
      corpCarryOverOverride: "",
      vatCarryOverOverride: "",
      corpTargetNote: initialMode === "missed" ? `${tLbl} corporation tax transfer not made.` : `Reconciled ${tLbl} corporation tax transfer share.`,
      vatTargetNote: initialMode === "missed" ? `${tLbl} VAT transfer not made.` : `Reconciled ${tLbl} VAT transfer share.`,
      corpNextNote: initialMode === "missed" ? `Make-up transfer for ${tLbl} corporation tax.` : `Carry-over from ${tLbl} corporation tax transfer.`,
      vatNextNote: initialMode === "missed" ? `Make-up transfer for ${tLbl} VAT.` : `Carry-over from ${tLbl} VAT transfer.`,
      corpTargetPulseNote: initialMode === "missed" ? `${tLbl} corporation tax transfer deferred to ${nLbl}.` : "",
      vatTargetPulseNote: initialMode === "missed" ? `${tLbl} VAT transfer deferred to ${nLbl}.` : "",
      corpNextPulseNote: initialMode === "missed" ? `Deferred ${tLbl} corporation tax transfer.` : "",
      vatNextPulseNote: initialMode === "missed" ? `Deferred ${tLbl} VAT transfer.` : "",
    });
  };

  const handleSaveSplitTransferRecon = async () => {
    if (isReadOnly || !transferSplitModal || !currentClientInfo || !reconData) return;
    setSavingTransferSplit(true);
    setError("");
    dismissToast("cashflow-recon-error");
    try {
      const m = transferSplitModal;
      const split = computeSplitTaxTransferAllocation({
        transferActual: m.transferActual,
        corpCurrentTotal: m.corpBaseVal,
        vatCurrentTotal: m.vatBaseVal,
        mode: m.mode,
        customCorpActual: m.customCorpActual,
        customVatActual: m.customVatActual,
      });
      const corpCarry = m.corpCarryOverOverride !== "" && Number.isFinite(Number(m.corpCarryOverOverride))
        ? Number(m.corpCarryOverOverride)
        : split.corpSuggestedCarryOver;
      const vatCarry = m.vatCarryOverOverride !== "" && Number.isFinite(Number(m.vatCarryOverOverride))
        ? Number(m.vatCarryOverOverride)
        : split.vatSuggestedCarryOver;

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_split_tax_transfer_recon",
          clientId: currentClientInfo.clientId,
          clientName: selectedClient,
          targetColIdx: m.targetCol.colIdx,
          targetColLetter: m.targetCol.colLetter || "",
          targetPeriodYm: m.targetCol.monthKey || reconData?.targetMonthKey || "",
          nextColIdx: nextCol?.colIdx,
          nextColLetter: nextCol?.colLetter || "",
          nextPeriodYm: nextCol?.monthKey || "",
          corpBaseRowKey: getReconRowKey(m.elem.corpBaseRow),
          corpBaseSheetRow: m.elem.corpBaseRow.sheetRow,
          corpAdjRowKey: getReconRowKey(m.elem.corpAdjRow),
          corpAdjSheetRow: m.elem.corpAdjRow.sheetRow,
          vatBaseRowKey: getReconRowKey(m.elem.vatBaseRow),
          vatBaseSheetRow: m.elem.vatBaseRow.sheetRow,
          vatAdjRowKey: getReconRowKey(m.elem.vatAdjRow),
          vatAdjSheetRow: m.elem.vatAdjRow.sheetRow,
          corpBaseSnapshot: m.corpBaseVal,
          vatBaseSnapshot: m.vatBaseVal,
          corpActualAmount: split.corpActual,
          vatActualAmount: split.vatActual,
          deferToNextMonth: Boolean(m.deferToNextMonth && nextCol),
          corpCarryOverAmount: corpCarry,
          vatCarryOverAmount: vatCarry,
          offsetMode: "custom",
          corpTargetNote: formatCombinedNote(m.corpTargetNote, m.corpTargetPulseNote),
          vatTargetNote: formatCombinedNote(m.vatTargetNote, m.vatTargetPulseNote),
          corpNextNote: formatCombinedNote(m.corpNextNote, m.corpNextPulseNote),
          vatNextNote: formatCombinedNote(m.vatNextNote, m.vatNextPulseNote),
          markResolved: true,
        }),
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to apply split tax transfer reconciliation.");
      setTransferSplitModal(null);
      setSuccessMsg(
        m.deferToNextMonth && nextCol
          ? `Split tax transfer applied for ${m.targetCol.label} and deferred separately to ${nextCol.label}.`
          : `Split tax transfer reconciliation applied for ${m.targetCol.label}.`
      );
      await loadData(selectedClient, { silent: true });
    } catch (err) {
      console.error("Error applying split tax transfer recon:", err);
      setError(err.message);
    } finally {
      setSavingTransferSplit(false);
    }
  };

  // Match Actuals: Applies recon figures and marks resolved across all mapped elements in target month
  const executeMatchAllActuals = async () => {
    if (!effectiveReconActuals || !targetCol || !currentClientInfo) {
      setError("Cannot match actuals: target month reconciliation actuals are not available.");
      return;
    }

    setMatchingActuals(true);
    setError("");
    dismissToast("cashflow-recon-error");
    setShowMatchConfirm(false);

    try {
      const recon = effectiveReconActuals;
      const colLetter = targetCol.colLetter || "";
      const colIdx = targetCol.colIdx;
      const adjustments = [];
      const resolvedRows = [];
      const resolvedRowKeys = [];

      // Mapped items
      const mappedRows = (reconData.rows || []).filter(r => r.mappedItemType && !r.isAdjustmentRow);
      const corpBaseRow = mappedRows.find(r => r.mappedItemType === "corporation_tax");
      const vatBaseRow = mappedRows.find(r => r.mappedItemType === "vat");

      mappedRows.forEach(row => {
        const itemType = row.mappedItemType;
        if (isCombinedTransferMode && (itemType === "corporation_tax" || itemType === "vat")) {
          return; // Handled below as combined transfer
        }
        const baseKey = getReconRowKey(row);
        let reconVal = null;
        const targetRow = row.targetAdjustmentRow ?? null;
        const targetRowKey = getReconTargetAdjRowKey(row) || DEFAULT_RECON_ADJ_ROW_KEY_BY_TYPE[itemType] || "";

        if (itemType === "confirmed_cash") reconVal = recon.revenue || 0;
        else if (itemType === "salaries") reconVal = recon.salaries || 0;
        else if (itemType === "dividends") reconVal = recon.dividends || 0;
        else if (itemType === "contractors") reconVal = recon.contractors || 0;
        else if (itemType === "direct_costs") reconVal = recon.directCosts || 0;
        else if (itemType === "other_expenses") reconVal = recon.outgoings || 0;
        else if (itemType === "corporation_tax") reconVal = recon.corpTax || 0;
        else if (itemType === "vat") reconVal = recon.vat || 0;
        else if (itemType === "non_operating_income") reconVal = recon.nonOperatingIncome || 0;
        else if (itemType === "non_operating_expenses") reconVal = recon.nonOperatingExpenses || 0;
        else if (itemType === "other_cash_movements") reconVal = recon.other || 0;

        if (reconVal !== null && (targetRowKey || targetRow)) {
          const formula = colLetter && row.sheetRow ? `=${reconVal.toFixed(2)}-${colLetter}${row.sheetRow}` : undefined;
          const formulaSpec = {
            kind: "single_recon",
            actualAmount: reconVal,
            baseRowKey: baseKey,
            ...(row.sheetRow ? { baseSheetRow: row.sheetRow } : {}),
            colIdx,
            ...(colLetter ? { colLetter } : {}),
          };
          let note = undefined;
          const varSummary = getSettlementVarianceForType(itemType);
          if (varSummary?.items?.length > 0) {
            const adjRowObj = (reconData.rows || []).find(r => getReconRowKey(r) === targetRowKey);
            const adjCell = adjRowObj?.cells?.find(c => c.colIdx === colIdx);
            const existingNote = String(adjCell?.note || "").trim();
            if (!existingNote) {
              const baseCell = row.cells?.find(c => c.colIdx === colIdx);
              const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
              const expectedAdjVal = Number((reconVal - baseVal).toFixed(2));
              const suggested = generateSuggestedNotesForRow({
                rowLabel: row.label,
                mappedItemType: itemType,
                targetMonthLabel: targetCol.label || reconData?.targetMonthLabel,
                targetAdjVal: expectedAdjVal,
                nextOffsetVal: null
              });
              note = formatCombinedNote(suggested.targetGeneral, suggested.targetPulse) || undefined;
            }
          }
          const adjEntry = {
            rowKey: targetRowKey,
            ...(targetRow ? { sheetRow: targetRow } : {}),
            ...(formula ? { formula } : {}),
            formulaSpec,
          };
          if (note !== undefined) adjEntry.note = note;
          adjustments.push(adjEntry);
          if (targetRow && row.sheetRow) resolvedRows.push(row.sheetRow);
          if (baseKey) resolvedRowKeys.push(baseKey);
        }
      });

      if (isCombinedTransferMode && corpBaseRow && vatBaseRow && (getReconTargetAdjRowKey(vatBaseRow) || vatBaseRow.targetAdjustmentRow)) {
        const vatAdjKey = getReconTargetAdjRowKey(vatBaseRow);
        const corpAdjKey = getReconTargetAdjRowKey(corpBaseRow) || cashRowNumToKey(20);
        const cBaseCell = corpBaseRow.cells?.find(c => c.colIdx === colIdx);
        const vBaseCell = vatBaseRow.cells?.find(c => c.colIdx === colIdx);
        const numOf = (c) => (c?.numVal !== undefined && c?.numVal !== null ? Number(c.numVal) : parseAmount(c?.v));
        const transferVal = combinedTransferTxVal || 0;
        const split = computeSplitTaxTransferAllocation({
          transferActual: transferVal,
          corpCurrentTotal: numOf(cBaseCell),
          vatCurrentTotal: numOf(vBaseCell),
          mode: Math.abs(transferVal) < 0.005 ? "missed" : "corp_first",
        });
        const corpFormula = colLetter && corpBaseRow.sheetRow ? `=${split.corpActual.toFixed(2)}-${colLetter}${corpBaseRow.sheetRow}` : undefined;
        const vatFormula = colLetter && vatBaseRow.sheetRow ? `=${split.vatActual.toFixed(2)}-${colLetter}${vatBaseRow.sheetRow}` : undefined;

        adjustments.push({
          rowKey: corpAdjKey,
          ...(corpBaseRow.targetAdjustmentRow ? { sheetRow: corpBaseRow.targetAdjustmentRow } : {}),
          ...(corpFormula ? { formula: corpFormula } : {}),
          formulaSpec: {
            kind: "single_recon",
            actualAmount: split.corpActual,
            baseRowKey: getReconRowKey(corpBaseRow),
            ...(corpBaseRow.sheetRow ? { baseSheetRow: corpBaseRow.sheetRow } : {}),
            colIdx,
            ...(colLetter ? { colLetter } : {}),
          },
        });
        adjustments.push({
          rowKey: vatAdjKey,
          ...(vatBaseRow.targetAdjustmentRow ? { sheetRow: vatBaseRow.targetAdjustmentRow } : {}),
          ...(vatFormula ? { formula: vatFormula } : {}),
          formulaSpec: {
            kind: "single_recon",
            actualAmount: split.vatActual,
            baseRowKey: getReconRowKey(vatBaseRow),
            ...(vatBaseRow.sheetRow ? { baseSheetRow: vatBaseRow.sheetRow } : {}),
            colIdx,
            ...(colLetter ? { colLetter } : {}),
          },
        });
        if (corpBaseRow.sheetRow) resolvedRows.push(corpBaseRow.sheetRow);
        if (vatBaseRow.sheetRow) resolvedRows.push(vatBaseRow.sheetRow);
        resolvedRowKeys.push(getReconRowKey(corpBaseRow), getReconRowKey(vatBaseRow));
      }

      applyOptimisticCellUpdates(
        adjustments.map(a => ({
          rowKey: a.rowKey,
          sheetRow: a.sheetRow,
          rawVal: a.formula,
          formulaSpec: a.formulaSpec,
          ...(a.note !== undefined ? { note: a.note } : {}),
        })),
        { colIdx, colLetter },
        [...resolvedRowKeys, ...resolvedRows]
      );

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "batch_match_cashflow_actuals",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          colIdx,
          ...(colLetter ? { colLetter } : {}),
          adjustments,
          resolvedRows,
          resolvedRowKeys,
          clientName: selectedClient
        })
      });

      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to match actuals");

      adjustments.forEach(a => setReconAppliedRows(prev => new Set([...prev, a.rowKey || a.sheetRow])));
      setSuccessMsg(`Matched actuals applied and resolved for ${adjustments.length} cashflow items in ${reconData.targetMonthLabel || "target month"}.`);
      await loadData(selectedClient, { silent: true });
    } catch (err) {
      console.error("Error matching actuals:", err);
      setError(err.message);
      await loadData(selectedClient, { silent: true });
    } finally {
      setMatchingActuals(false);
    }
  };

  // Automatically keep any already-applied Recon formulas in Cashflow finalisation in sync when liveSignedActuals changes
  const prevLiveActualsRef = useRef(null);
  const autoReconSyncTimerRef = useRef(null);
  useEffect(() => {
    prevLiveActualsRef.current = null;
    if (autoReconSyncTimerRef.current) {
      clearTimeout(autoReconSyncTimerRef.current);
      autoReconSyncTimerRef.current = null;
    }
    return () => {
      if (autoReconSyncTimerRef.current) {
        clearTimeout(autoReconSyncTimerRef.current);
        autoReconSyncTimerRef.current = null;
      }
    };
  }, [selectedClient, monthDelta]);

  const handleLiveSignedActualsChange = useCallback((actuals, meta = {}) => {
    liveActualsFromUserEditRef.current = Boolean(meta?.fromUserEdit);
    setLiveSignedActuals(actuals);
  }, []);

  useEffect(() => {
    if (!liveSignedActuals || !reconData?.rows || !targetCol || !currentClientInfo) return;
    const prevActuals = prevLiveActualsRef.current;
    prevLiveActualsRef.current = liveSignedActuals;
    if (!prevActuals || !liveActualsFromUserEditRef.current) return; // Initial hydration or server reload only

    const colLetter = targetCol.colLetter || "";
    const colIdx = targetCol.colIdx;
    const mappedRows = (reconData.rows || []).filter(r => r.mappedItemType && !r.isAdjustmentRow);
    const corpBaseRow = mappedRows.find(r => r.mappedItemType === "corporation_tax");
    const vatBaseRow = mappedRows.find(r => r.mappedItemType === "vat");
    const updatesToApply = [];

    mappedRows.forEach(row => {
      const itemType = row.mappedItemType;
      if (isCombinedTransferMode && (itemType === "corporation_tax" || itemType === "vat")) return;
      const targetRow = row.targetAdjustmentRow ?? null;
      const targetRowKey = getReconTargetAdjRowKey(row);
      if (!targetRowKey && !targetRow) return;

      let reconVal = null;
      if (itemType === "confirmed_cash") reconVal = liveSignedActuals.revenue || 0;
      else if (itemType === "salaries") reconVal = liveSignedActuals.salaries || 0;
      else if (itemType === "dividends") reconVal = liveSignedActuals.dividends || 0;
      else if (itemType === "contractors") reconVal = liveSignedActuals.contractors || 0;
      else if (itemType === "direct_costs") reconVal = liveSignedActuals.directCosts || 0;
      else if (itemType === "other_expenses") reconVal = liveSignedActuals.outgoings || 0;
      else if (itemType === "corporation_tax") reconVal = liveSignedActuals.corpTax || 0;
      else if (itemType === "vat") reconVal = liveSignedActuals.vat || 0;
      else if (itemType === "non_operating_income") reconVal = liveSignedActuals.nonOperatingIncome || 0;
      else if (itemType === "non_operating_expenses") reconVal = liveSignedActuals.nonOperatingExpenses || 0;
      else if (itemType === "other_cash_movements") reconVal = liveSignedActuals.other || 0;
      if (reconVal === null) return;

      const adjRowObj = reconData.rows.find(r => getReconRowKey(r) === targetRowKey);
      const adjCell = adjRowObj?.cells.find(c => c.colIdx === colIdx);
      let existingTarget = adjCell?.hasFormula && !adjCell?.isReconTransferFormula ? adjCell?.reconMatchedTargetAmount : NaN;
      if (existingTarget == null || isNaN(existingTarget)) {
        const raw = typeof adjCell?.rawVal === "string" ? adjCell.rawVal.replace(/^['’]/, "").trim() : "";
        const cellRef = colLetter && row.sheetRow ? `${colLetter}${row.sheetRow}` : "";
        const m = cellRef ? raw.match(new RegExp(`^=\\s*(-?\\d+(?:\\.\\d+)?)\\s*-\\s*${cellRef}$`, "i")) : null;
        existingTarget = m ? parseFloat(m[1]) : NaN;
      }
      if (!isNaN(existingTarget) && Math.abs(existingTarget - reconVal) >= 0.005) {
        const formula = colLetter && row.sheetRow ? `=${reconVal.toFixed(2)}-${colLetter}${row.sheetRow}` : undefined;
        updatesToApply.push({
          rowKey: targetRowKey,
          ...(targetRow ? { sheetRow: targetRow } : {}),
          ...(formula ? { formula } : {}),
          formulaSpec: {
            kind: "single_recon",
            actualAmount: reconVal,
            baseRowKey: getReconRowKey(row),
            ...(row.sheetRow ? { baseSheetRow: row.sheetRow } : {}),
            colIdx,
            ...(colLetter ? { colLetter } : {}),
          },
        });
      }
    });

    if (isCombinedTransferMode && corpBaseRow && vatBaseRow && (getReconTargetAdjRowKey(vatBaseRow) || vatBaseRow.targetAdjustmentRow)) {
      const targetRow = vatBaseRow.targetAdjustmentRow ?? null;
      const targetRowKey = getReconTargetAdjRowKey(vatBaseRow);
      const adjRowObj = reconData.rows.find(r => getReconRowKey(r) === targetRowKey);
      const adjCell = adjRowObj?.cells.find(c => c.colIdx === colIdx);
      let existingTarget = adjCell?.isReconTransferFormula ? adjCell?.reconMatchedTargetAmount : NaN;
      if (existingTarget == null || isNaN(existingTarget)) {
        const raw = typeof adjCell?.rawVal === "string" ? adjCell.rawVal.replace(/^['’]/, "").trim() : "";
        const m = /^=\s*(-?\d+(?:\.\d+)?)\s*-\s*(?:SUM\(|\()/i.test(raw) ? raw.match(/^=\s*(-?\d+(?:\.\d+)?)/i) : null;
        existingTarget = m ? parseFloat(m[1]) : NaN;
      }
      const transferVal = combinedTransferTxVal || 0;
      if (!isNaN(existingTarget) && Math.abs(existingTarget - transferVal) >= 0.005) {
        const r1 = corpBaseRow.sheetRow;
        const r2 = corpBaseRow.targetAdjustmentRow || (r1 ? r1 + 1 : null);
        const r3 = vatBaseRow.sheetRow;
        const isContiguous = Boolean(r1 && r2 && r3 && r2 === r1 + 1 && r3 === r2 + 1);
        const transferFormula = colLetter && r1 && r2 && r3
          ? (isContiguous
            ? `=${transferVal.toFixed(2)}-SUM(${colLetter}${r1}:${colLetter}${r3})`
            : `=${transferVal.toFixed(2)}-(${colLetter}${r1}+${colLetter}${r2}+${colLetter}${r3})`)
          : undefined;
        updatesToApply.push({
          rowKey: targetRowKey,
          ...(targetRow ? { sheetRow: targetRow } : {}),
          ...(transferFormula ? { formula: transferFormula } : {}),
          formulaSpec: {
            kind: "transfer_recon",
            actualAmount: transferVal,
            corpBaseRowKey: getReconRowKey(corpBaseRow),
            corpAdjRowKey: getReconTargetAdjRowKey(corpBaseRow) || cashRowNumToKey(20),
            vatBaseRowKey: getReconRowKey(vatBaseRow),
            ...(r1 ? { corpBaseSheetRow: r1 } : {}),
            ...(r2 ? { corpAdjSheetRow: r2 } : {}),
            ...(r3 ? { vatBaseSheetRow: r3 } : {}),
            colIdx,
            ...(colLetter ? { colLetter } : {}),
          },
        });
      }
    }

    if (updatesToApply.length > 0) {
      applyOptimisticCellUpdates(
        updatesToApply.map(u => ({
          rowKey: u.rowKey,
          sheetRow: u.sheetRow,
          rawVal: u.formula,
          formulaSpec: u.formulaSpec,
        })),
        { colIdx, colLetter },
        []
      );
      if (autoReconSyncTimerRef.current) clearTimeout(autoReconSyncTimerRef.current);
      const capturedClientId = currentClientInfo.clientId;
      const capturedCashTabSheetId = reconData.cashTabSheetId;
      const capturedClientName = selectedClient;
      const capturedExpectedKey = activeClientMonthKeyRef.current;
      autoReconSyncTimerRef.current = setTimeout(async () => {
        if (activeClientMonthKeyRef.current !== capturedExpectedKey) return;
        try {
          await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "batch_match_cashflow_actuals",
              clientId: capturedClientId,
              cashTabSheetId: capturedCashTabSheetId,
              colIdx,
              ...(colLetter ? { colLetter } : {}),
              adjustments: updatesToApply,
              resolvedRows: [],
              resolvedRowKeys: [],
              clientName: capturedClientName
            })
          });
        } catch (err) {
          console.error("Failed to auto-sync updated recon formula:", err);
        }
      }, 800);
    }
  }, [liveSignedActuals, reconData?.rows, reconData?.cashTabSheetId, targetCol, currentClientInfo, isCombinedTransferMode, combinedTransferTxVal, applyOptimisticCellUpdates, selectedClient]);

  const executeApplyReconFormula = async (targetRow, colLetter, formula, note = undefined, colIdx = undefined, targetRowKey = null, formulaSpec = null) => {
    if (isReadOnly || !currentClientInfo) return;
    const resolvedColIdx = colIdx !== undefined ? colIdx : targetCol?.colIdx;
    const resolvedRowKey = targetRowKey || (targetRow ? cashRowNumToKey(targetRow) || `t1_recon_${targetRow}` : "");
    if (!resolvedRowKey && !targetRow) return;
    setApplyingRecon(true);
    setApplyingReconRow(resolvedRowKey || targetRow);
    setError("");
    dismissToast("cashflow-recon-error");
    try {
      const cleanFormula = typeof formula === "string" ? formula.trim().replace(/^['’]=/, "=") : undefined;
      const optimisticEntry = {
        rowKey: resolvedRowKey,
        ...(targetRow ? { sheetRow: targetRow } : {}),
        ...(cleanFormula !== undefined ? { rawVal: cleanFormula } : {}),
        ...(formulaSpec ? { formulaSpec } : {}),
      };
      if (note !== undefined) optimisticEntry.note = note;
      applyOptimisticCellUpdates([optimisticEntry], { colIdx: resolvedColIdx, colLetter });

      const payload = {
        action: "update_cash_adjustment",
        clientId: currentClientInfo.clientId,
        rowKey: resolvedRowKey,
        ...(targetRow ? { sheetRow: targetRow } : {}),
        ...(colLetter ? { colLetter } : {}),
        ...(resolvedColIdx !== undefined ? { colIdx: resolvedColIdx } : {}),
        ...(cleanFormula !== undefined ? { value: cleanFormula } : {}),
        ...(formulaSpec ? { formulaSpec } : {}),
        clientName: selectedClient
      };
      if (note !== undefined && resolvedColIdx !== undefined) {
        payload.note = note;
        payload.colIdx = resolvedColIdx;
        if (reconData?.cashTabSheetId !== undefined && reconData?.cashTabSheetId !== null) {
          payload.cashTabSheetId = reconData.cashTabSheetId;
        }
      }

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to apply recon formula");
      setReconAppliedRows(prev => new Set([...prev, resolvedRowKey || targetRow]));
      setOverwriteModal(null);
      setSuccessMsg(
        isAdmin && colLetter && targetRow && cleanFormula
          ? `Applied formula ${cleanFormula} to Cash!${colLetter}${targetRow}`
          : "Reconciliation adjustment applied."
      );
      // Silently reload table in background so cell values sync without unmounting the table
      await loadData(selectedClient, { silent: true });
    } catch (err) {
      console.error("Error applying recon formula:", err);
      setError(err.message);
      await loadData(selectedClient, { silent: true });
    } finally {
      setApplyingRecon(false);
      setApplyingReconRow(null);
    }
  };

  // Cell Note Editor
  const handleOpenNote = (row, cell) => {
    const rawNote = cell.note || "";
    const rowKey = getReconRowKey(row);
    const colObj = (reconData?.selectedCols || []).find(c => c.colIdx === cell.colIdx || (cell.colLetter && c.colLetter === cell.colLetter));
    const parsed = resolveNotePartsForCell(row, cell, colObj);
    let generalDraft = parsed.generalNote;
    let pulseDraft = parsed.pulseNote;
    const parentBaseRow = (reconData?.rows || []).find(r => getReconTargetAdjRowKey(r) === rowKey);
    const mappedType = row.mappedItemType || parentBaseRow?.mappedItemType || "";
    const isAdj = Boolean(row.isAdjustmentRow || (row.label && row.label.toLowerCase().includes("adjustment")));
    const cellVal = (cell?.numVal !== undefined && cell?.numVal !== null) ? cell.numVal : parseAmount(cell?.v);

    if (!generalDraft && !pulseDraft && isAdj && Math.abs(cellVal) >= 0.005) {
      const suggested = generateSuggestedNotesForRow({
        rowLabel: parentBaseRow?.label || row.label,
        mappedItemType: mappedType,
        targetMonthLabel: colObj?.label || reconData?.targetMonthLabel || "",
        targetAdjVal: cellVal,
        nextOffsetVal: null
      });
      generalDraft = suggested.targetGeneral;
      pulseDraft = suggested.targetPulse;
    }

    noteModalBaselineRef.current = { general: generalDraft, pulse: pulseDraft };
    setGeneralNoteDraft(generalDraft);
    setPulseNoteDraft(pulseDraft);
    setNoteModal({
      rowKey,
      sheetRow: row.sheetRow ?? null,
      colIdx: cell.colIdx,
      colLetter: cell.colLetter || colObj?.colLetter || "",
      colLabel: colObj?.label || reconData?.targetMonthLabel || "",
      label: row.label,
      parentLabel: parentBaseRow?.label || row.label,
      mappedItemType: mappedType,
      cellVal,
      currentNote: rawNote,
      isAdjustmentRow: isAdj
    });
  };

  const handleSaveNote = async () => {
    if (isReadOnly || !noteModal || !currentClientInfo || !reconData) return;
    setSavingNote(true);
    setError("");
    dismissToast("cashflow-recon-error");

    const finalNote = formatCombinedNote(generalNoteDraft, pulseNoteDraft);
    const modalRowKey = noteModal.rowKey || (noteModal.sheetRow ? cashRowNumToKey(noteModal.sheetRow) || `t1_recon_${noteModal.sheetRow}` : "");

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          rowKey: modalRowKey,
          ...(noteModal.sheetRow ? { sheetRow: noteModal.sheetRow } : {}),
          colIdx: noteModal.colIdx,
          note: finalNote,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save note");

      // Update local state optimistically
      setReconData(prev => {
        if (!prev) return prev;
        const newRows = prev.rows.map(r => {
          if (getReconRowKey(r) !== modalRowKey) return r;
          const newCells = r.cells.map(c => {
            if (c.colIdx !== noteModal.colIdx) return c;
            return { ...c, note: finalNote };
          });
          return { ...r, cells: newCells };
        });
        return { ...prev, rows: newRows };
      });

      setNoteModal(null);
      setSuccessMsg(
        isAdmin && noteModal.colLetter && noteModal.sheetRow
          ? `Note updated on Cash!${noteModal.colLetter}${noteModal.sheetRow}`
          : "Note updated."
      );
    } catch (err) {
      console.error("Error saving note:", err);
      setError(err.message);
    } finally {
      setSavingNote(false);
    }
  };

  // Future Month Offset Modal (handles 100% auto-reversing timing offsets and partial/custom carry-overs)
  const handleOpenOffsetModal = useCallback(({
    baseRow,
    adjRow,
    title,
    mappedItemType,
    isCombinedTransfer = false,
    combinedElem = null
  }) => {
    if (!adjRow || !targetCol || !nextCol || !reconData) return;

    const targetColIndex = (reconData.selectedCols || []).findIndex(c => c.colIdx === targetCol.colIdx);
    const nextColIndex = (reconData.selectedCols || []).findIndex(c => c.colIdx === nextCol.colIdx);
    const tIdx = targetColIndex !== -1 ? targetColIndex : 1;
    const nIdx = nextColIndex !== -1 ? nextColIndex : 2;

    const targetBaseCell = baseRow?.cells?.[tIdx];
    const targetAdjCell = adjRow?.cells?.[tIdx];
    const nextAdjCell = adjRow?.cells?.[nIdx];

    let baseVal = (targetBaseCell?.numVal !== undefined && targetBaseCell?.numVal !== null)
      ? targetBaseCell.numVal
      : parseAmount(targetBaseCell?.v);
    const currentTargetAdjVal = (targetAdjCell?.numVal !== undefined && targetAdjCell?.numVal !== null)
      ? targetAdjCell.numVal
      : parseAmount(targetAdjCell?.v);
    const currentNextAdjVal = (nextAdjCell?.numVal !== undefined && nextAdjCell?.numVal !== null)
      ? nextAdjCell.numVal
      : parseAmount(nextAdjCell?.v);

    let txVal = getCategoryTxAmount(mappedItemType, title || baseRow?.label || adjRow?.label);
    let reconFormula = "";
    let reconFormulaSpec = null;
    let reconAdjVal = currentTargetAdjVal;

    if (isCombinedTransfer && combinedElem?.corpBaseRow && combinedElem?.corpAdjRow && combinedElem?.vatBaseRow) {
      const cBase = combinedElem.corpBaseRow?.cells?.[tIdx];
      const cAdj = combinedElem.corpAdjRow?.cells?.[tIdx];
      const vBase = combinedElem.vatBaseRow?.cells?.[tIdx];
      const cBaseNum = (cBase?.numVal !== undefined && cBase?.numVal !== null) ? cBase.numVal : parseAmount(cBase?.v);
      const cAdjNum = (cAdj?.numVal !== undefined && cAdj?.numVal !== null) ? cAdj.numVal : parseAmount(cAdj?.v);
      const vBaseNum = (vBase?.numVal !== undefined && vBase?.numVal !== null) ? vBase.numVal : parseAmount(vBase?.v);
      baseVal = cBaseNum + cAdjNum + vBaseNum;
      txVal = combinedTransferTxVal ?? 0;
      reconAdjVal = txVal - baseVal;

      const r1 = combinedElem.corpBaseRow.sheetRow;
      const r2 = combinedElem.corpAdjRow.sheetRow;
      const r3 = combinedElem.vatBaseRow.sheetRow;
      const isContiguous = Boolean(r1 && r2 && r3 && r2 === r1 + 1 && r3 === r2 + 1);
      if (targetCol.colLetter && r1 && r2 && r3) {
        reconFormula = isContiguous
          ? `=${txVal.toFixed(2)}-SUM(${targetCol.colLetter}${r1}:${targetCol.colLetter}${r3})`
          : `=${txVal.toFixed(2)}-(${targetCol.colLetter}${r1}+${targetCol.colLetter}${r2}+${targetCol.colLetter}${r3})`;
      }
      reconFormulaSpec = {
        kind: "transfer_recon",
        actualAmount: txVal,
        corpBaseRowKey: getReconRowKey(combinedElem.corpBaseRow),
        corpAdjRowKey: getReconRowKey(combinedElem.corpAdjRow),
        vatBaseRowKey: getReconRowKey(combinedElem.vatBaseRow),
        ...(r1 ? { corpBaseSheetRow: r1 } : {}),
        ...(r2 ? { corpAdjSheetRow: r2 } : {}),
        ...(r3 ? { vatBaseSheetRow: r3 } : {}),
        colIdx: targetCol.colIdx,
        ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
      };
    } else if (baseRow && txVal !== null && txVal !== undefined) {
      reconAdjVal = txVal - baseVal;
      if (targetCol.colLetter && baseRow.sheetRow) {
        reconFormula = `=${txVal.toFixed(2)}-${targetCol.colLetter}${baseRow.sheetRow}`;
      }
      reconFormulaSpec = {
        kind: "single_recon",
        actualAmount: txVal,
        baseRowKey: getReconRowKey(baseRow),
        ...(baseRow.sheetRow ? { baseSheetRow: baseRow.sheetRow } : {}),
        colIdx: targetCol.colIdx,
        ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
      };
    }

    const isReconAlreadyUsed = isCombinedTransfer
      ? isReconUsedForTransfer(combinedElem)
      : (baseRow ? isReconUsedForRow(baseRow) : false);
    const hasUnreconciledVariance = txVal !== null && txVal !== undefined &&
      Math.abs((baseVal + currentTargetAdjVal) - txVal) >= 0.01;
    const applyTargetReconDefault = Boolean(!isReconAlreadyUsed && hasUnreconciledVariance && (reconFormula || reconFormulaSpec));
    const effectiveTargetAdjVal = applyTargetReconDefault ? reconAdjVal : currentTargetAdjVal;

    const varSummary = getSettlementVarianceForType(mappedItemType);
    const varianceItems = varSummary?.items || [];
    const hasSettlementVariance = varianceItems.length > 0 && Math.abs(varSummary?.totalCashImpact || 0) >= 0.005;
    const permanentFxImpact = hasSettlementVariance ? Number((varSummary.totalCashImpact || 0).toFixed(2)) : 0;
    const rawReversibleTargetAdj = Number((effectiveTargetAdjVal - permanentFxImpact).toFixed(2));
    const suggestedOffsetExclFx = Math.abs(rawReversibleTargetAdj) < 0.05 ? 0 : Number((-rawReversibleTargetAdj).toFixed(2));

    // Detect existing additive carry-over slice (Phase 2) vs raw combined next-month cell
    const composableKey = RECON_TYPE_TO_COMPOSABLE_KEY[mappedItemType] || "";
    const hasCarryoverMap = Boolean(reconData?.carryoverByPair && typeof reconData.carryoverByPair === "object");
    const existingCarry =
      hasCarryoverMap && composableKey && nextCol?.monthKey
        ? reconData.carryoverByPair[`${composableKey}::${nextCol.monthKey}`] || null
        : null;
    const otherNextAdjustmentsCount = existingCarry ? Number(existingCarry.otherAdjustmentsCount) || 0 : 0;
    const otherNextAdjustmentsTotal = existingCarry ? Number(existingCarry.otherAdjustmentsTotal) || 0 : 0;

    const nextRawStr = typeof nextAdjCell?.rawVal === "string" ? nextAdjCell.rawVal.replace(/^['’]/, "").trim() : "";
    const linkedFormulaStr = targetCol.colLetter && adjRow.sheetRow ? `=-${targetCol.colLetter}${adjRow.sheetRow}` : "";
    const hasExistingNextOffset = existingCarry
      ? true
      : Math.abs(currentNextAdjVal) >= 0.005 || Boolean(nextAdjCell?.hasFormula) || nextRawStr.startsWith("=");
    const isLinkedFormulaAlready = existingCarry
      ? existingCarry.offsetMode === "linked"
      : Boolean(
          nextAdjCell?.isLinkedNextOffset ||
            (linkedFormulaStr && nextRawStr.toUpperCase() === linkedFormulaStr.toUpperCase())
        );
    const effectiveExistingNextVal = existingCarry ? Number(existingCarry.amount) || 0 : currentNextAdjVal;
    const isExistingCustom = hasExistingNextOffset && !isLinkedFormulaAlready;

    const initialMode = isExistingCustom
      ? "custom"
      : (hasSettlementVariance && !hasExistingNextOffset ? "custom" : "linked");
    const defaultCustomAmt = isExistingCustom
      ? effectiveExistingNextVal
      : (hasSettlementVariance ? suggestedOffsetExclFx : Number((-effectiveTargetAdjVal).toFixed(2)));
    const effectiveNextVal = initialMode === "linked"
      ? Number((-effectiveTargetAdjVal).toFixed(2))
      : defaultCustomAmt;

    const existingTargetNotes = resolveNotePartsForCell(adjRow, targetAdjCell, targetCol);
    const existingNextNotes = existingCarry
      ? { generalNote: existingCarry.internalNote || "", pulseNote: existingCarry.clientNote || "" }
      : resolveNotePartsForCell(adjRow, nextAdjCell, nextCol);
    const suggested = generateSuggestedNotesForRow({
      rowLabel: title || baseRow?.label || adjRow?.label,
      mappedItemType,
      targetMonthLabel: targetCol.label,
      nextMonthLabel: nextCol.label,
      targetAdjVal: effectiveTargetAdjVal,
      nextOffsetVal: effectiveNextVal,
      isLinkedOffset: initialMode === "linked"
    });

    const nextOffsetPayload = {
      title: title || baseRow?.label || adjRow?.label,
      mappedItemType,
      composableKey,
      baseRowKey: getReconRowKey(baseRow) || null,
      baseSheetRow: baseRow?.sheetRow || null,
      adjRowKey: getReconRowKey(adjRow),
      adjSheetRow: adjRow.sheetRow || null,
      adjRowLabel: adjRow.label,
      baseVal,
      txVal,
      currentTargetAdjVal,
      reconAdjVal,
      reconFormula,
      reconFormulaSpec,
      isReconAlreadyUsed,
      hasUnreconciledVariance,
      applyTargetRecon: applyTargetReconDefault,
      hasSettlementVariance,
      permanentFxImpact,
      varianceItems,
      hasExistingNextOffset,
      currentNextAdjVal: effectiveExistingNextVal,
      otherNextAdjustmentsCount,
      otherNextAdjustmentsTotal,
      offsetMode: initialMode, // "linked" | "custom"
      customAmount: String(defaultCustomAmt),
      targetGeneralNote: existingTargetNotes.generalNote || suggested.targetGeneral,
      targetPulseNote: existingTargetNotes.pulseNote || suggested.targetPulse,
      nextGeneralNote: existingNextNotes.generalNote || suggested.nextGeneral,
      nextPulseNote: existingNextNotes.pulseNote || suggested.nextPulse
    };
    offsetModalBaselineRef.current = JSON.stringify({
      applyTargetRecon: nextOffsetPayload.applyTargetRecon,
      offsetMode: nextOffsetPayload.offsetMode,
      customAmount: nextOffsetPayload.customAmount,
      targetGeneralNote: nextOffsetPayload.targetGeneralNote,
      targetPulseNote: nextOffsetPayload.targetPulseNote,
      nextGeneralNote: nextOffsetPayload.nextGeneralNote,
      nextPulseNote: nextOffsetPayload.nextPulseNote,
    });
    setOffsetModal(nextOffsetPayload);
  }, [targetCol, nextCol, reconData, getCategoryTxAmount, combinedTransferTxVal, isReconUsedForTransfer, isReconUsedForRow, resolveNotePartsForCell, generateSuggestedNotesForRow, getSettlementVarianceForType]);

  const handleRefreshOffsetSuggestedNotes = useCallback((modalState) => {
    const m = modalState || offsetModal;
    if (!m || !targetCol || !nextCol) return;
    const effectiveTargetAdj = m.applyTargetRecon ? m.reconAdjVal : m.currentTargetAdjVal;
    const effectiveNextVal = m.offsetMode === "linked"
      ? -effectiveTargetAdj
      : (parseFloat(String(m.customAmount || "0").replace(/[£,\s]/g, "")) || 0);
    const suggested = generateSuggestedNotesForRow({
      rowLabel: m.title,
      mappedItemType: m.mappedItemType,
      targetMonthLabel: targetCol.label,
      nextMonthLabel: nextCol.label,
      targetAdjVal: effectiveTargetAdj,
      nextOffsetVal: effectiveNextVal,
      isLinkedOffset: m.offsetMode === "linked"
    });
    setOffsetModal(prev => prev ? ({
      ...prev,
      targetGeneralNote: suggested.targetGeneral,
      targetPulseNote: suggested.targetPulse,
      nextGeneralNote: suggested.nextGeneral,
      nextPulseNote: suggested.nextPulse
    }) : prev);
  }, [offsetModal, targetCol, nextCol, generateSuggestedNotesForRow]);

  const handleSaveOffset = async (clearNextOnly = false) => {
    if (isReadOnly || !offsetModal || !currentClientInfo || !reconData || !targetCol || !nextCol) return;
    setSavingOffset(true);
    setError("");
    dismissToast("cashflow-recon-error");

    try {
      const m = offsetModal;
      const adjRowKey = m.adjRowKey || (m.adjSheetRow ? cashRowNumToKey(m.adjSheetRow) || `t1_recon_${m.adjSheetRow}` : "");
      const linkedFormula = targetCol.colLetter && m.adjSheetRow ? `=-${targetCol.colLetter}${m.adjSheetRow}` : undefined;
      let nextValueToWrite = "";
      let nextValueSpec = null;
      if (!clearNextOnly) {
        if (m.offsetMode === "linked") {
          if (linkedFormula) nextValueToWrite = linkedFormula;
          nextValueSpec = {
            kind: "linked_offset",
            sourceRowKey: adjRowKey,
            ...(m.adjSheetRow ? { sourceSheetRow: m.adjSheetRow } : {}),
            targetColIdx: targetCol.colIdx,
            ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
          };
        } else {
          const cleanCustom = String(m.customAmount || "0").replace(/[£,\s]/g, "").trim();
          nextValueToWrite = cleanCustom || "0";
        }
      }

      const applyTargetSpec = !clearNextOnly && m.applyTargetRecon && m.reconFormulaSpec ? m.reconFormulaSpec : null;
      const targetValueToWrite = (!clearNextOnly && m.applyTargetRecon && m.reconFormula)
        ? m.reconFormula
        : undefined;

      const targetNoteCombined = clearNextOnly
        ? undefined
        : formatCombinedNote(m.targetGeneralNote, m.targetPulseNote);
      const nextNoteCombined = clearNextOnly
        ? ""
        : formatCombinedNote(m.nextGeneralNote, m.nextPulseNote);

      // Optimistically update target column (if applying target recon or note) and next column
      if (targetValueToWrite !== undefined || applyTargetSpec) {
        applyOptimisticCellUpdates(
          [{
            rowKey: adjRowKey,
            sheetRow: m.adjSheetRow,
            rawVal: targetValueToWrite,
            formulaSpec: applyTargetSpec,
            expectedNumVal: m.reconAdjVal,
            note: targetNoteCombined,
          }],
          { colIdx: targetCol.colIdx, colLetter: targetCol.colLetter }
        );
      } else if (targetNoteCombined !== undefined) {
        setReconData(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            rows: prev.rows.map(r => getReconRowKey(r) !== adjRowKey ? r : {
              ...r,
              cells: r.cells.map(c => c.colIdx !== targetCol.colIdx ? c : { ...c, note: targetNoteCombined })
            })
          };
        });
      }

      const expectedNextNum = clearNextOnly
        ? 0
        : (m.offsetMode === "linked"
          ? -(m.applyTargetRecon ? m.reconAdjVal : m.currentTargetAdjVal)
          : parseAmount(nextValueToWrite));
      applyOptimisticCellUpdates(
        [{
          rowKey: adjRowKey,
          sheetRow: m.adjSheetRow,
          rawVal: nextValueToWrite,
          formulaSpec: nextValueSpec,
          expectedNumVal: expectedNextNum,
          note: nextNoteCombined,
        }],
        { colIdx: nextCol.colIdx, colLetter: nextCol.colLetter }
      );

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_cash_future_offset",
          clientId: currentClientInfo.clientId,
          cashTabSheetId: reconData.cashTabSheetId,
          rowKey: adjRowKey,
          ...(m.adjSheetRow ? { sheetRow: m.adjSheetRow } : {}),
          ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
          targetColIdx: targetCol.colIdx,
          targetPeriodYm: targetCol?.monthKey || reconData?.targetMonthKey || "",
          ...(targetValueToWrite !== undefined ? { targetValue: targetValueToWrite } : {}),
          ...(applyTargetSpec ? { targetFormulaSpec: applyTargetSpec } : {}),
          targetNote: targetNoteCombined,
          ...(nextCol.colLetter ? { nextColLetter: nextCol.colLetter } : {}),
          nextColIdx: nextCol.colIdx,
          nextPeriodYm: nextCol?.monthKey || "",
          nextValue: nextValueToWrite,
          ...(nextValueSpec ? { nextValueSpec } : {}),
          carryOverAmount: expectedNextNum,
          clearNextOnly: Boolean(clearNextOnly),
          offsetMode: m.offsetMode,
          modelledBaseSnapshot: m.baseVal,
          permanentFxImpact: m.permanentFxImpact || 0,
          nextNote: nextNoteCombined,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save future month offset");

      if (targetValueToWrite !== undefined || applyTargetSpec) {
        setReconAppliedRows(prev => new Set([...prev, adjRowKey || m.adjSheetRow]));
      }
      setOffsetModal(null);
      setSuccessMsg(
        clearNextOnly
          ? `Cleared ${nextCol.label} offset for ${m.title}.`
          : `Saved ${nextCol.label} offset and notes for ${m.title}.`
      );
      await loadData(selectedClient, { silent: true });
    } catch (err) {
      console.error("Error saving future month offset:", err);
      setError(err.message);
      await loadData(selectedClient, { silent: true });
    } finally {
      setSavingOffset(false);
    }
  };

  // Find linked shared task if any
  const linkedTask = useMemo(() => {
    return (eomAllTasks || []).find(t =>
      t.clientName === selectedClient &&
      (t.linkedFunction === "cashflow_recon" ||
        (t.name && t.name.toLowerCase().includes("reconcile cashflow forecast against actual")))
    );
  }, [eomAllTasks, selectedClient]);

  useModalEscape(Boolean(isMatrixModalOpen), () => setIsMatrixModalOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.OVERLAY,
  });
  useModalEscape(Boolean(editingCell), () => setEditingCell(null), {
    isSaving: Boolean(savingEdit),
    hasUnsavedChanges: Boolean(
      editingCell &&
        (editValue !== editModalBaselineRef.current.val ||
          editGeneralNote !== editModalBaselineRef.current.general ||
          editPulseNote !== editModalBaselineRef.current.pulse)
    ),
  });
  useModalEscape(Boolean(overwriteModal), () => setOverwriteModal(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(applyingRecon),
  });
  useModalEscape(Boolean(showMatchConfirm), () => setShowMatchConfirm(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(matchingActuals),
  });
  useModalEscape(Boolean(noteModal), () => setNoteModal(null), {
    isSaving: Boolean(savingNote),
    hasUnsavedChanges: Boolean(
      noteModal &&
        (generalNoteDraft !== noteModalBaselineRef.current.general ||
          pulseNoteDraft !== noteModalBaselineRef.current.pulse)
    ),
  });
  useModalEscape(Boolean(transferSplitModal), () => setTransferSplitModal(null), {
    isSaving: Boolean(savingTransferSplit),
  });
  useModalEscape(Boolean(offsetModal && targetCol && nextCol), () => setOffsetModal(null), {
    isSaving: Boolean(savingOffset),
    hasUnsavedChanges: Boolean(
      offsetModal &&
        offsetModalBaselineRef.current &&
        JSON.stringify({
          applyTargetRecon: offsetModal.applyTargetRecon,
          offsetMode: offsetModal.offsetMode,
          customAmount: offsetModal.customAmount,
          targetGeneralNote: offsetModal.targetGeneralNote,
          targetPulseNote: offsetModal.targetPulseNote,
          nextGeneralNote: offsetModal.nextGeneralNote,
          nextPulseNote: offsetModal.nextPulseNote,
        }) !== offsetModalBaselineRef.current
    ),
  });
  useModalEscape(
    Boolean(showEomCompleteWarnModal && linkedTask && onTaskMarkedDone),
    () => setShowEomCompleteWarnModal(false),
    {
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
      isSaving: Boolean(updatingReconStatus),
    }
  );

  // Check if linked task is already marked done
  const isLinkedTaskDone = useMemo(() => {
    if (!linkedTask) return false;
    return (eomStatusOverrides || []).find(s => s.clientName === selectedClient && s.taskId === linkedTask.taskId)?.status === "done";
  }, [eomStatusOverrides, selectedClient, linkedTask]);

  const handleShiftMonth = (delta) => {
    setReconData(null);
    setLoading(true);
    setMonthDelta(d => d + delta);
  };

  const handleResetMonth = () => {
    setReconData(null);
    setLoading(true);
    setMonthDelta(0);
  };

  // Grouped Elements for Cashflow finalisation (Cash table)
  const groupedElements = useMemo(() => {
    if (!reconData?.rows) return [];
    const rows = reconData.rows.filter(r => !r.isHeaderRow && !r.label.toLowerCase().includes("excluding pipeline"));

    const elements = [];
    const visitedRowKeys = new Set();
    let combinedTransferEmitted = false;

    const corpBaseRow = rows.find(r => r.mappedItemType === "corporation_tax");
    const corpAdjKey = getReconTargetAdjRowKey(corpBaseRow);
    const corpAdjRow = corpAdjKey ? rows.find(r => getReconRowKey(r) === corpAdjKey) : null;
    const vatBaseRow = rows.find(r => r.mappedItemType === "vat");
    const vatAdjKey = getReconTargetAdjRowKey(vatBaseRow);
    const vatAdjRow = vatAdjKey ? rows.find(r => getReconRowKey(r) === vatAdjKey) : null;

    rows.forEach((row, idx) => {
      const rKey = getReconRowKey(row) || `idx_${idx}`;
      if (visitedRowKeys.has(rKey)) return;

      const lower = row.label.toLowerCase().trim();
      if (!lower) return; // skip empty spacing rows

      // Option A: Combined Tax transfers bracketed card when client is in Transfers mode
      if (
        isCombinedTransferMode &&
        (row.mappedItemType === "corporation_tax" || row.mappedItemType === "vat") &&
        corpBaseRow && corpAdjRow && vatBaseRow && vatAdjRow
      ) {
        visitedRowKeys.add(rKey);
        if (combinedTransferEmitted) return;
        combinedTransferEmitted = true;
        const cbKey = getReconRowKey(corpBaseRow);
        const caKey = getReconRowKey(corpAdjRow);
        const vbKey = getReconRowKey(vatBaseRow);
        const vaKey = getReconRowKey(vatAdjRow);
        visitedRowKeys.add(cbKey);
        visitedRowKeys.add(caKey);
        visitedRowKeys.add(vbKey);
        visitedRowKeys.add(vaKey);
        elements.push({
          id: `elem_tax_transfer_${cbKey}`,
          type: "compound_transfer",
          title: "Tax transfers (Corporation tax & VAT)",
          corpTitle: corpBaseRow.label.replace(/\s*(outgoing|incoming)\s*/i, "").trim(),
          vatTitle: vatBaseRow.label.replace(/\s*(outgoing|incoming)\s*/i, "").trim(),
          corpBaseRow,
          corpAdjRow,
          vatBaseRow,
          vatAdjRow,
          mappedItemType: "tax_transfer"
        });
        return;
      }

      // Check if mapped base row with adjustment row
      const rowTargetAdjKey = getReconTargetAdjRowKey(row);
      if (row.mappedItemType && rowTargetAdjKey && rowTargetAdjKey !== rKey) {
        const adjRow = rows.find(r => getReconRowKey(r) === rowTargetAdjKey);
        if (adjRow) {
          visitedRowKeys.add(rKey);
          visitedRowKeys.add(getReconRowKey(adjRow));
          elements.push({
            id: `elem_${rKey}`,
            type: "compound",
            title: row.label.replace(/\s*(outgoing|incoming)\s*/i, "").trim(),
            baseRow: row,
            adjRow: adjRow,
            mappedItemType: row.mappedItemType
          });
          return;
        }
      }

      // Check if adjustment row
      if (row.isAdjustmentRow) {
        visitedRowKeys.add(rKey);
        elements.push({
          id: `elem_${rKey}`,
          type: "single",
          title: row.label,
          row: row,
          isAdjustment: true
        });
        return;
      }

      // Standalone row (Opening balance, Difference, Net cash movement, etc.)
      visitedRowKeys.add(rKey);
      elements.push({
        id: `elem_${rKey}`,
        type: "single",
        title: row.label,
        row: row,
        mappedItemType: row.mappedItemType,
        isSummary: row.isDifferenceRow || lower.includes("closing") || lower.includes("net cash movement") || lower.includes("opening balance"),
        isDifference: row.isDifferenceRow
      });
    });

    return elements;
  }, [reconData, isCombinedTransferMode]);

  // Dynamic grid column coordinates for modern card view
  const { gridTemplateColumns, colPositions, totalColPosition, txColPosition, spacerBeforeTarget, spacerAfterTarget } = useMemo(() => {
    if (!reconData?.selectedCols || reconData.selectedCols.length === 0) {
      return {
        gridTemplateColumns: "175px 150px 16px 215px 120px 130px 16px 150px",
        colPositions: [2, 4, 8],
        totalColPosition: 5,
        txColPosition: 6,
        spacerBeforeTarget: 3,
        spacerAfterTarget: 7
      };
    }

    const parts = ["175px"];
    const positions = [];
    let currentGridCol = 2;
    let totalPos = null;
    let txPos = null;
    let spacerBefore = null;
    let spacerAfter = null;

    reconData.selectedCols.forEach((col, idx) => {
      if (col.type === "target") {
        if (idx > 0) {
          parts.push("16px"); // blank space between previous month and target month
          spacerBefore = currentGridCol;
          currentGridCol++;
        }
        positions.push(currentGridCol); // Target month column
        parts.push("215px"); // Target month column (~26% wider than original for button room)
        currentGridCol++;
        totalPos = currentGridCol;
        parts.push("120px"); // Total (Net)
        currentGridCol++;
        txPos = currentGridCol;
        parts.push("130px"); // Transaction amount
        currentGridCol++;
        if (idx < reconData.selectedCols.length - 1) {
          parts.push("16px"); // blank space between transaction amount and next month
          spacerAfter = currentGridCol;
          currentGridCol++;
        }
      } else {
        positions.push(currentGridCol);
        parts.push("150px"); // 150px provides ample room so note buttons never spill out
        currentGridCol++;
      }
    });

    return {
      gridTemplateColumns: parts.join(" "),
      colPositions: positions,
      totalColPosition: totalPos,
      txColPosition: txPos,
      spacerBeforeTarget: spacerBefore,
      spacerAfterTarget: spacerAfter
    };
  }, [reconData?.selectedCols]);

  // Reusable note trigger: amber 📝 if cell has note, subtle 💬 on hover if empty
  const renderNoteButton = (row, cell, colObj = null) => {
    if (!row || !cell) return null;
    const resolvedCol = colObj || (reconData?.selectedCols || []).find(c => c.colIdx === cell.colIdx || (cell.colLetter && c.colLetter === cell.colLetter)) || null;
    const compEntry = getComposablePairForCell(row, resolvedCol);
    const hasComposableNote = Boolean(compEntry?.primaryInternalNote || compEntry?.primaryClientNote);
    const hasNote = Boolean(cell.note || hasComposableNote);
    const noteTooltip = cell.note
      ? `Note: ${cell.note}`
      : hasComposableNote
        ? "Has adjustment note — click to view or edit"
        : (isAdmin ? "Add cell note" : "Add note");
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          handleOpenNote(row, cell);
        }}
        title={noteTooltip}
        style={{
          background: hasNote ? "#fef3c7" : "transparent",
          border: hasNote ? "1px solid #fde68a" : "none",
          borderRadius: "4px",
          cursor: "pointer",
          padding: hasNote ? "1px 4px" : "1px 2px",
          fontSize: "11px",
          color: hasNote ? "#b45309" : "#cbd5e1",
          display: "inline-flex",
          alignItems: "center",
          gap: "2px",
          lineHeight: 1,
          flexShrink: 0,
          opacity: hasNote ? 1 : 0.4,
          transition: "color 0.15s, background 0.15s, opacity 0.15s"
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.opacity = "1";
          if (!hasNote) e.currentTarget.style.color = "#d97706";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.opacity = hasNote ? "1" : "0.4";
          if (!hasNote) e.currentTarget.style.color = "#cbd5e1";
        }}
      >
        {hasNote ? "📝" : "💬"}
      </button>
    );
  };

  return (
    <div style={{ width: "100%", maxWidth: "100%" }}>
      {/* Top Header Card */}
      {/* Header card with title & client switcher */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        padding: "16px 20px",
        marginBottom: "16px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)"
      }}>
        {/* Title row */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={handleBackToClients}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "all 0.15s ease",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f1f5f9";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                  e.currentTarget.style.color = "#475569";
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                <span>Cashflow recon</span>
              </h1>
              {selectedClient ? (
                <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                  {selectedClient}
                </div>
              ) : (
                <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748b" }}>
                  Select a client to reconcile cashflow
                </p>
              )}
            </div>
          </div>

          {selectedClient && (
            <button
              type="button"
              onClick={() => loadData(selectedClient, { silent: Boolean(reconData) })}
              disabled={loading || isRefreshing}
              title="Refresh cashflow and transaction data"
              style={{
                padding: "6px 12px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                color: "#334155",
                fontSize: "12px",
                fontWeight: 600,
                cursor: (loading || isRefreshing) ? "default" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                transition: "all 0.15s ease",
                opacity: (loading || isRefreshing) ? 0.75 : 1
              }}
              onMouseEnter={(e) => {
                if (!loading && !isRefreshing) {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "#ffffff";
                e.currentTarget.style.borderColor = "#cbd5e1";
                e.currentTarget.style.color = "#334155";
              }}
            >
              {(loading || isRefreshing) ? (
                <Spinner size={12} />
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="23 4 23 10 17 10" />
                  <polyline points="1 20 1 14 7 14" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              )}
              <span>{(loading || isRefreshing) ? "Refreshing..." : "Refresh"}</span>
            </button>
          )}
        </div>

        {/* Selected Client Toolbar & Month Controls */}
        {selectedClient && (
          <div style={{
            marginTop: "14px",
            paddingTop: "14px",
            borderTop: "1px solid #f1f5f9",
            display: "flex",
            flexDirection: "column",
            gap: "12px"
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
              {/* Left: Month pill + Month arrows */}
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                {/* Target Month pill */}
                {reconData?.targetMonthLabel && (
                  <span style={{
                    fontSize: "15px",
                    fontWeight: "700",
                    background: "#f1f5f9",
                    color: "#1e293b",
                    border: "1px solid #e2e8f0",
                    padding: "4px 12px",
                    borderRadius: "8px"
                  }}>
                    {reconData.targetMonthLabel}
                  </span>
                )}

                {/* Month selector arrows (without Reset button) */}
                <div style={{ display: "flex", alignItems: "center", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "2px 4px", gap: "2px" }}>
                  <button
                    onClick={() => handleShiftMonth(-1)}
                    title="Previous month"
                    style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    ◀
                  </button>
                  <button
                    onClick={() => handleShiftMonth(1)}
                    title="Next month"
                    style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    ▶
                  </button>
                </div>
              </div>

              {/* Right: Reconciled & ready toggle, EoM task complete, Sheet links, and Action buttons underneath */}
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px" }}>
                {/* Top row: Reconciled & ready + EoM complete + sheet links */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  {reconData && (
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <label style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          cursor: updatingReconStatus ? "wait" : "pointer",
                          userSelect: "none",
                          padding: "5px 10px",
                          borderRadius: "6px",
                          background: reconData?.isReconciledComplete
                            ? (quarantinedCategories.length > 0 ? "#fffbeb" : "#f0fdf4")
                            : "#f8fafc",
                          border: `1px solid ${reconData?.isReconciledComplete
                            ? (quarantinedCategories.length > 0 ? "#f59e0b" : "#86efac")
                            : "#cbd5e1"}`
                        }}>
                          <input
                            type="checkbox"
                            checked={Boolean(reconData?.isReconciledComplete)}
                            disabled={updatingReconStatus}
                            onChange={handleToggleReconciledComplete}
                            style={{
                              width: "14px",
                              height: "14px",
                              cursor: "pointer",
                              accentColor: reconData?.isReconciledComplete && quarantinedCategories.length > 0 ? "#d97706" : "#15803d"
                            }}
                          />
                          <span style={{
                            fontSize: "12px",
                            fontWeight: "600",
                            color: reconData?.isReconciledComplete
                              ? (quarantinedCategories.length > 0 ? "#92400e" : "#15803d")
                              : "#475569"
                          }}>
                            Reconciled & ready for automated P&L updates
                          </span>
                          {updatingReconStatus && <Spinner size={11} />}
                        </label>
                        {reconData?.isReconciledComplete && quarantinedCategories.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const el = typeof document !== "undefined" ? document.getElementById("cashflow-unmapped-categories-banner") : null;
                              el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
                            }}
                            style={{
                              padding: "4px 9px",
                              borderRadius: "999px",
                              background: "#fef3c7",
                              border: "1px solid #f59e0b",
                              color: "#92400e",
                              fontSize: "11px",
                              fontWeight: "700",
                              cursor: "pointer",
                              whiteSpace: "nowrap"
                            }}
                            title="Jump to held accounting categories awaiting mapping"
                          >
                            Pending category mapping ({quarantinedCategories.length})
                          </button>
                        )}
                      </div>
                      {/* Visual Progress Bar & Status for Outgoings P&L sync */}
                      {outgoingsSyncProgress.active && (
                        <div style={{
                          width: "100%",
                          minWidth: "240px",
                          marginTop: "5px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                          background: outgoingsSyncProgress.stage === "warning" ? "#fffbeb" : "#ffffff",
                          border: `1px solid ${outgoingsSyncProgress.stage === "warning" ? "#f59e0b" : "#e2e8f0"}`,
                          borderRadius: "6px",
                          padding: "6px 8px",
                          boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)"
                        }}>
                          {/* Track & Filling Bar */}
                          <div style={{
                            width: "100%",
                            height: "6px",
                            background: "#e2e8f0",
                            borderRadius: "4px",
                            overflow: "hidden"
                          }}>
                            <div style={{
                              width: `${outgoingsSyncProgress.percent}%`,
                              height: "100%",
                              background: outgoingsSyncProgress.stage === "error"
                                ? "#ef4444"
                                : outgoingsSyncProgress.stage === "warning"
                                  ? "#d97706"
                                  : outgoingsSyncProgress.stage === "done"
                                    ? "#16a34a"
                                    : "linear-gradient(90deg, #0284c7 0%, #38bdf8 100%)",
                              transition: "width 0.4s ease, background 0.3s ease",
                              borderRadius: "4px"
                            }} />
                          </div>

                          {/* Stage Message & Live Percentage */}
                          <div style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            fontSize: "11px",
                            fontWeight: "500",
                            color: outgoingsSyncProgress.stage === "error"
                              ? "#dc2626"
                              : outgoingsSyncProgress.stage === "warning"
                                ? "#92400e"
                                : outgoingsSyncProgress.stage === "done"
                                  ? "#15803d"
                                  : "#475569"
                          }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                              {(outgoingsSyncProgress.stage === "saving" || outgoingsSyncProgress.stage === "syncing") && <Spinner size={10} />}
                              <span>{outgoingsSyncProgress.message}</span>
                            </span>
                            {outgoingsSyncProgress.stage !== "done" && outgoingsSyncProgress.stage !== "error" && outgoingsSyncProgress.stage !== "warning" && (
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: "700", fontSize: "10.5px", color: "#0284c7" }}>
                                {outgoingsSyncProgress.percent}%
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {linkedTask && onTaskMarkedDone && (
                    <button
                      onClick={() => {
                        if (!isLinkedTaskDone && quarantinedCategories.length > 0) {
                          setShowEomCompleteWarnModal(true);
                          return;
                        }
                        onTaskMarkedDone(selectedClient, linkedTask.taskId);
                      }}
                      style={{
                        padding: "6px 12px",
                        background: isLinkedTaskDone
                          ? "#f0fdf4"
                          : (quarantinedCategories.length > 0 ? "#fffbeb" : "#f1f5f9"),
                        border: isLinkedTaskDone
                          ? "1px solid #86efac"
                          : (quarantinedCategories.length > 0 ? "1px solid #f59e0b" : "1px solid #cbd5e1"),
                        color: isLinkedTaskDone
                          ? "#166534"
                          : (quarantinedCategories.length > 0 ? "#92400e" : "#475569"),
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      {isLinkedTaskDone ? "✓ EoM task marked complete" : "Mark EoM task complete"}
                    </button>
                  )}
                </div>

                {/* Sub-row directly underneath: Check for updated transactions + Add unreconciled items + Restart month */}
                {workbenchActions && (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={workbenchActions.onUpdateBankTransactions}
                      disabled={workbenchActions.disabled}
                      title="Check accounting bank feeds for new, updated, or deleted transactions"
                      style={{
                        padding: "5px 10px",
                        background: "#f8fafc",
                        color: "#0369a1",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: workbenchActions.disabled ? "default" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      {workbenchActions.updatingTxns ? <Spinner size={11} /> : null}
                      <span>Check for updated transactions</span>
                    </button>

                    {workbenchActions.canAddUnreconciled && (
                      <button
                        type="button"
                        onClick={workbenchActions.onAddUnreconciled}
                        disabled={workbenchActions.disabled}
                        title="Upload or paste unreconciled statement lines for a cash or non-cash account"
                        style={{
                          padding: "5px 10px",
                          background: "#f8fafc",
                          color: "#0369a1",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "11.5px",
                          fontWeight: "600",
                          cursor: workbenchActions.disabled ? "default" : "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                          transition: "all 0.15s ease"
                        }}
                      >
                        Add unreconciled items
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setForecastAccuracyOpen(true)}
                      title="Compare start-of-month forecast, pre-recon baseline, and actual bank figures"
                      style={{
                        padding: "5px 10px",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        border: "1px solid #bfdbfe",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      Forecast accuracy
                    </button>

                    <button
                      type="button"
                      onClick={workbenchActions.onRestartMonth}
                      disabled={workbenchActions.disabled}
                      title="Clear all transaction and unreconciled data and restart guided setup"
                      style={{
                        padding: "5px 10px",
                        background: "#f8fafc",
                        color: "#0369a1",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: workbenchActions.disabled ? "default" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      Restart month
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Messages / Alerts */}
      {error && (
        <div style={{ padding: "10px 14px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#b91c1c", fontSize: "13px", marginBottom: "14px" }}>
          ⚠️ {error}
        </div>
      )}
      {reconData && quarantinedCategories.length > 0 && (
        <UnmappedPlCategoriesBanner
          bannerId="cashflow-unmapped-categories-banner"
          categories={quarantinedCategories}
          clientName={selectedClient}
          clientId={currentClientInfo?.clientId || ""}
          targetMonthLabel={reconData?.targetMonthLabel || ""}
          highlightedMonthKeys={reconData?.targetMonthKey ? [reconData.targetMonthKey] : []}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          onCategoryClassified={async ({ categoryName }) => {
            const wasLast = quarantinedCategories.length <= 1;
            setSuccessMsg(`Mapped "${categoryName}" and synced P&L actuals.`);
            if (wasLast) {
              setOutgoingsSyncProgress((prev) =>
                prev.active && prev.stage === "warning"
                  ? { active: true, percent: 100, stage: "done", message: "All categories mapped — P&L actuals up to date" }
                  : prev
              );
              setTimeout(() => {
                setOutgoingsSyncProgress((prev) =>
                  prev.stage === "done" ? { active: false, percent: 0, stage: "", message: "" } : prev
                );
              }, 8000);
            }
            await loadData(selectedClient, { silent: true });
          }}
        />
      )}

      {reconData && !isReadOnly && (bankReconLoading || bankReconStatus) && (() => {
        const st = bankReconStatus?.reconStatus || bankReconStatus?.status || "loading";
        const isRecon = st === "reconciled";
        const isUnrecon = st === "unreconciled";
        const bannerBg = isRecon ? "#f0fdf4" : isUnrecon ? "#fffbeb" : "#f8fafc";
        const bannerBorder = isRecon ? "#bbf7d0" : isUnrecon ? "#fde68a" : "#e2e8f0";
        const sym = bankReconStatus?.currencySymbol || "£";
        const tool = bankReconStatus?.accountingTool || "None";
        const unreconLedgerCount = Number(bankReconStatus?.unreconciledCount || 0);
        const ledgerToolLabel = tool && tool !== "None" ? `${tool} ledger` : "ledger";
        const summaryParts = [];
        if (bankReconStatus && st !== "no_integration" && st !== "error") {
          if (bankReconStatus.hasPulseClosingBalance) {
            summaryParts.push(
              bankReconStatus.hasBankVsLedgerDiff
                ? `Bank ${formatReconMoney(bankReconStatus.pulseClosingTotal, sym)} vs ${ledgerToolLabel} ${formatReconMoney(bankReconStatus.ledgerTotal, sym)}`
                : `Bank matches ${ledgerToolLabel} (${formatReconMoney(bankReconStatus.pulseClosingTotal, sym)})`
            );
          } else {
            summaryParts.push("Closing bank balance not entered");
          }
          if (unreconLedgerCount > 0) {
            summaryParts.push(
              `${unreconLedgerCount} unreconciled ${ledgerToolLabel} item${unreconLedgerCount === 1 ? "" : "s"} (${formatReconMoney(bankReconStatus.unreconciledAbsTotal || 0, sym)})`
            );
          } else if (!bankReconStatus.hasPulseClosingBalance) {
            summaryParts.push(`No unreconciled ${ledgerToolLabel} items`);
          }
          summaryParts.push(
            bankReconStatus.lockDate ? `Locked to ${formatReconDate(bankReconStatus.lockDate)}` : "Not locked"
          );
          if (tool === "QuickBooks" && bankReconStatus.qbBreakdown) {
            summaryParts.push(
              `${bankReconStatus.qbBreakdown.clearedCount} cleared · ${bankReconStatus.qbBreakdown.reconciledCount} reconciled`
            );
          }
        }

        return (
          <div
            style={{
              marginBottom: "14px",
              padding: "10px 14px",
              borderRadius: "10px",
              background: bannerBg,
              border: `1px solid ${bannerBorder}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
              fontSize: "12px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span style={{ fontWeight: 700, color: "#0f172a" }}>
                {reconData?.targetMonthLabel || reconTargetMonthKey} bank reconciliation
              </span>
              <BankReconStatusBadge
                result={bankReconStatus}
                loading={bankReconLoading && !bankReconStatus}
                onClick={bankReconStatus ? () => setBankReconModalOpen(true) : null}
              />
              {tool !== "None" && (
                <span style={{ padding: "1px 7px", borderRadius: "6px", background: "#ffffff", border: "1px solid #cbd5e1", color: "#334155", fontSize: "11px", fontWeight: 600 }}>
                  {tool}
                </span>
              )}
              {bankReconStatus && st !== "no_integration" && st !== "error" && summaryParts.length > 0 && (
                <span style={{ color: "#475569", display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  {summaryParts.map((part, idx) => (
                    <React.Fragment key={idx}>
                      {idx > 0 && <span>·</span>}
                      <span>{part}</span>
                    </React.Fragment>
                  ))}
                </span>
              )}
              {bankReconStatus && (st === "no_integration" || st === "error") && bankReconStatus.note && (
                <span style={{ color: st === "error" ? "#b91c1c" : "#64748b" }}>
                  {isAdmin ? bankReconStatus.note : sanitizeSpreadsheetTerms(bankReconStatus.note)}
                </span>
              )}
            </div>

            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              {bankReconStatus && (
                <button
                  type="button"
                  onClick={() => setBankReconModalOpen(true)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  View details
                </button>
              )}
              <button
                type="button"
                disabled={bankReconLoading}
                onClick={() => loadBankReconStatus({ forceRefresh: true })}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#1d4ed8",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: bankReconLoading ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {bankReconLoading && <Spinner size={11} color="#1d4ed8" />}
                <span>{bankReconLoading ? "Checking..." : "Refresh"}</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Main Content Area */}
      {!selectedClient ? (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const name = c.clientName || c.name || c;
            setSelectedClient(name);
          }}
          loading={loading}
          title="Select a client to reconcile cashflow:"
        />
      ) : loading ? (
        <div style={{ textAlign: "center", padding: "80px 20px", background: "#ffffff", borderRadius: "12px", border: "1px solid #e2e8f0" }}>
          <Spinner size={32} />
          <p style={{ fontSize: "14px", fontWeight: "600", color: "#1e293b", marginTop: "14px", marginBottom: "4px" }}>
            Loading cashflow recon data...
          </p>
          <p style={{ fontSize: "12px", color: "#64748b", margin: 0 }}>
            Retrieving figures for the selected month.
          </p>
        </div>
      ) : !reconData ? (
        error ? (
          <div style={{ textAlign: "center", padding: "56px 20px", background: "#fef2f2", borderRadius: "12px", border: "1px solid #fecaca", color: "#991b1b" }}>
            <p style={{ fontSize: "14px", fontWeight: "700", margin: "0 0 6px 0" }}>
              Unable to load cashflow reconciliation data
            </p>
            <p style={{ fontSize: "13px", margin: "0 0 14px 0" }}>
              {isAdmin ? error : sanitizeSpreadsheetTerms(error)}
            </p>
            <button
              type="button"
              onClick={() => loadData(selectedClient)}
              style={{ padding: "7px 16px", background: "#dc2626", color: "#ffffff", border: "none", borderRadius: "6px", fontSize: "13px", fontWeight: "600", cursor: "pointer" }}
            >
              Try again
            </button>
          </div>
        ) : (
          <div style={{ textAlign: "center", padding: "80px 20px", background: "#ffffff", borderRadius: "12px", border: "1px solid #e2e8f0" }}>
            <Spinner size={32} />
            <p style={{ fontSize: "14px", fontWeight: "600", color: "#1e293b", marginTop: "14px", marginBottom: "4px" }}>
              Loading cashflow recon data...
            </p>
            <p style={{ fontSize: "12px", color: "#64748b", margin: 0 }}>
              Retrieving figures for the selected month.
            </p>
          </div>
        )
      ) : (
        <>
          <CashflowWorkbenchView
            key={selectedClient || "none"}
            reconData={reconData}
            selectedClient={selectedClient}
            clientInfo={currentClientInfo}
            eomMonthKey={eomMonthKey}
            effectiveMonthKey={effectiveMonthKey}
            onRefresh={() => loadData(selectedClient, { silent: Boolean(reconData) })}
            onTabCreated={(tab) => {
              setReconData(prev => prev ? ({ ...prev, hasTargetTab: true, reconError: null }) : prev);
              loadData(selectedClient, { silent: Boolean(reconData) });
            }}
            isAdmin={isAdmin}
            isReadOnly={isReadOnly}
            groupedElements={groupedElements}
            targetCol={targetCol}
            nextCol={nextCol}
            isCombinedTransferMode={isCombinedTransferMode}
            combinedTransferTxVal={combinedTransferTxVal}
            getCategoryTxAmount={getCategoryTxAmount}
            isReconUsedForRow={isReconUsedForRow}
            isReconUsedForTransfer={isReconUsedForTransfer}
            onUseReconFigures={handleUseReconFigures}
            onUseCombinedTransferRecon={handleUseCombinedTransferRecon}
            onStartEdit={handleStartEdit}
            onToggleResolved={handleToggleResolved}
            onOpenNote={handleOpenNote}
            onOpenOffsetModal={handleOpenOffsetModal}
            onRequestMatchAll={() => setShowMatchConfirm(true)}
            onSwitchToMatrix={() => setIsMatrixModalOpen(true)}
            onRegisterActions={setWorkbenchActions}
            onLiveSignedActualsChange={handleLiveSignedActualsChange}
            onLiveUnreconItemsChange={setLiveUnreconItems}
            onLiveSettlementVariancesChange={setLiveSettlementVariances}
            onLiveTaxBreakdownChange={setLiveTaxBreakdown}
            onApplyVarianceNote={handleApplyVarianceNote}
            applyingRecon={applyingRecon}
            applyingReconRow={applyingReconRow}
            resolvingCellKey={resolvingCellKey}
            matchingActuals={matchingActuals}
            isRefreshing={Boolean(loading || isRefreshing)}
          />

          {/* 3-Month Rolling Cashflow Modal */}
          {isMatrixModalOpen && (
            <div
              onClick={() => setIsMatrixModalOpen(false)}
              style={{
                position: "fixed",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                background: "rgba(15, 23, 42, 0.55)",
                backdropFilter: "blur(2px)",
                zIndex: 950,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "20px"
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "12px",
                  width: "96vw",
                  maxWidth: "1320px",
                  maxHeight: "92vh",
                  display: "flex",
                  flexDirection: "column",
                  boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
                  border: "1px solid #cbd5e1",
                  overflow: "hidden"
                }}
              >
                {/* Modal Header */}
                <div style={{
                  padding: "14px 20px",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  background: "#f8fafc"
                }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                      3-month rolling cashflow
                    </h3>
                    <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                      {selectedClient} — {reconData?.targetMonthLabel || "Target month"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsMatrixModalOpen(false)}
                    title="Close 3-month view"
                    style={{
                      background: "none",
                      border: "none",
                      fontSize: "20px",
                      lineHeight: "1",
                      cursor: "pointer",
                      color: "#64748b",
                      padding: "4px 8px",
                      borderRadius: "6px"
                    }}
                  >
                    ✕
                  </button>
                </div>

                {/* Modal Body */}
                <div style={{
                  flex: 1,
                  overflowY: "auto",
                  overflowX: "auto",
                  padding: "20px"
                }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: "12px", width: "fit-content", minWidth: "100%" }}>
                    {/* Cashflow Finalisation Toolbar: Match Actuals + Legend */}
                    <div style={{
                      padding: "10px 16px",
                      background: "#ffffff",
                      borderRadius: "10px",
                      border: "1px solid #cbd5e1",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "10px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                    }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                        <button
                          onClick={() => setShowMatchConfirm(true)}
                          disabled={matchingActuals || !effectiveReconActuals}
                          title="Applies reconciliation figures to adjustments and marks all target month items resolved"
                          style={{
                            padding: "7px 16px",
                            background: "#15803d",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: "700",
                            cursor: matchingActuals || !effectiveReconActuals ? "default" : "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            boxShadow: "0 1px 2px rgba(0,0,0,0.06)"
                          }}
                        >
                          {matchingActuals ? <Spinner size={12} /> : "⚡"} Match actuals
                        </button>
                        <span style={{ fontSize: "12px", color: "#64748b" }}>
                          Applies bank recon figures and resolves all target month cash items
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "12px", fontSize: "11px", color: "#64748b", flexWrap: "wrap" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#dcfce7", border: "1px solid #86efac", borderRadius: "2px", display: "inline-block" }}></span>
                          Matched transaction
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: "2px", display: "inline-block" }}></span>
                          Variance
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: RESOLVED_GREEN, border: "1px solid #86efac", borderRadius: "2px", display: "inline-block" }}></span>
                          Resolved actual
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "2px", display: "inline-block" }}></span>
                          Editable adjustment
                        </span>
                      </div>
                    </div>

                    {/* Overhauled Modern Cashflow Finalisation: Grouped Category Cards with Dedicated Total Column */}
                    <div style={{ width: "fit-content", maxWidth: "100%" }}>
                      <div style={{ overflowX: "auto", paddingBottom: "12px" }}>
                        <div style={{ minWidth: "972px", width: "fit-content" }}>
                          {/* 1. Header Bar: Segmented with clear blank space around Target Month */}
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: gridTemplateColumns,
                            alignItems: "stretch",
                            background: "transparent",
                            color: "#ffffff",
                            fontSize: "12px",
                            fontWeight: "700",
                            marginBottom: "10px"
                          }}>
                            <div style={{
                              padding: "10px 14px",
                              gridColumn: "1",
                              background: DARK_GREEN,
                              borderTopLeftRadius: "10px",
                              borderBottomLeftRadius: "10px",
                              display: "flex",
                              alignItems: "center"
                            }}>
                              Cash movement
                            </div>

                            {reconData.selectedCols.map((col, cIndex) => {
                              const isTarget = col.type === "target";
                              const gridCol = colPositions[cIndex];
                              const isPrev = cIndex === 0 || col.type === "prev";
                              const isLast = cIndex === reconData.selectedCols.length - 1;

                              return (
                                <React.Fragment key={col.colIdx}>
                                  <div
                                    style={{
                                      gridColumn: `${gridCol}`,
                                      padding: "10px 10px",
                                      textAlign: "right",
                                      background: isTarget ? "#15803d" : DARK_GREEN,
                                      borderTopLeftRadius: isTarget ? "10px" : (!isPrev && !isTarget ? "10px" : "0"),
                                      borderBottomLeftRadius: isTarget ? "10px" : (!isPrev && !isTarget ? "10px" : "0"),
                                      borderTopRightRadius: isPrev && !isTarget ? "10px" : (isLast ? "10px" : "0"),
                                      borderBottomRightRadius: isPrev && !isTarget ? "10px" : (isLast ? "10px" : "0"),
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "flex-end",
                                      gap: "6px"
                                    }}
                                  >
                                    <span>{col.label}</span>
                                  </div>

                                  {isTarget && (
                                    <>
                                      <div
                                        style={{
                                          gridColumn: `${totalColPosition}`,
                                          padding: "10px 10px",
                                          textAlign: "center",
                                          background: "#15803d",
                                          borderLeft: "1px solid rgba(255, 255, 255, 0.2)",
                                          fontWeight: "700",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "center"
                                        }}
                                      >
                                        Pulse total
                                      </div>
                                      <div
                                        style={{
                                          gridColumn: `${txColPosition}`,
                                          padding: "10px 10px",
                                          textAlign: "center",
                                          background: "#15803d",
                                          borderLeft: "1px solid rgba(255, 255, 255, 0.2)",
                                          borderTopRightRadius: "10px",
                                          borderBottomRightRadius: "10px",
                                          fontWeight: "700",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "center"
                                        }}
                                      >
                                        Transactions total
                                      </div>
                                    </>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </div>

                          {/* 2. Operational Movement Cards (with 8px gap between categories) */}
                          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                            {groupedElements.filter(e => !e.isSummary).map((elem) => {
                              if (elem.type === "compound_transfer") {
                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: gridTemplateColumns,
                                      gridTemplateRows: taxDrawerOpen ? "auto auto auto auto auto" : "auto auto auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #bae6fd",
                                      borderLeft: "4px solid #0284c7",
                                      borderRadius: "10px",
                                      boxShadow: "0 1px 3px rgba(2, 132, 199, 0.08)",
                                      overflow: "hidden",
                                      transition: "box-shadow 0.15s, border-color 0.15s"
                                    }}
                                  >
                                    {/* Spacers before/after Target Month */}
                                    {spacerBeforeTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerBeforeTarget}`,
                                          gridRow: "1 / span 4",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}
                                    {spacerAfterTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerAfterTarget}`,
                                          gridRow: "1 / span 4",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}

                                    {/* Row 1 Title: Corporation tax */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "1",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        flexDirection: "column",
                                        justifyContent: "center",
                                        gap: "4px"
                                      }}
                                    >
                                      <span>{elem.corpTitle || "Corporation tax"}</span>
                                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                                        <span style={{
                                          fontSize: "9px",
                                          fontWeight: "700",
                                          color: "#0369a1",
                                          background: "#e0f2fe",
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          width: "fit-content"
                                        }}>
                                          Transfers mode
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => setTaxDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 7px",
                                            background: taxDrawerOpen ? "#e0f2fe" : "#f1f5f9",
                                            color: taxDrawerOpen ? "#0369a1" : "#475569",
                                            border: `1px solid ${taxDrawerOpen ? "#7dd3fc" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={taxDrawerOpen ? "Hide tax transactions breakdown" : "Show tax transactions breakdown (Transfer, Corporation tax, VAT)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "9px" }}>{taxDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      </div>
                                    </div>

                                    {/* Row 2 Title: Corp tax adjustment */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "2",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc",
                                        borderBottom: "1px solid #e2e8f0"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Row 3 Title: VAT */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "3",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        alignItems: "center"
                                      }}
                                    >
                                      <span>{elem.vatTitle || "VAT"}</span>
                                    </div>

                                    {/* Row 4 Title: VAT adjustment */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "4",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Month Columns across all 4 rows */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const corpBaseCell = elem.corpBaseRow.cells[cIndex];
                                      const corpAdjCell = elem.corpAdjRow?.cells[cIndex];
                                      const vatBaseCell = elem.vatBaseRow.cells[cIndex];
                                      const vatAdjCell = elem.vatAdjRow?.cells[cIndex];

                                      const corpBaseVal = (corpBaseCell?.numVal !== undefined && corpBaseCell?.numVal !== null) ? corpBaseCell.numVal : parseAmount(corpBaseCell?.v);
                                      const corpAdjVal = (corpAdjCell?.numVal !== undefined && corpAdjCell?.numVal !== null) ? corpAdjCell.numVal : parseAmount(corpAdjCell?.v);
                                      const vatBaseVal = (vatBaseCell?.numVal !== undefined && vatBaseCell?.numVal !== null) ? vatBaseCell.numVal : parseAmount(vatBaseCell?.v);
                                      const vatAdjVal = (vatAdjCell?.numVal !== undefined && vatAdjCell?.numVal !== null) ? vatAdjCell.numVal : parseAmount(vatAdjCell?.v);

                                      const corpTotal = corpBaseVal + corpAdjVal;
                                      const vatTotal = vatBaseVal + vatAdjVal;
                                      const combinedTotalVal = corpTotal + vatTotal;
                                      const combinedTotalFmt = formatGBP(combinedTotalVal);

                                      const corpBg = corpBaseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");
                                      const vatBg = vatBaseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");

                                      return (
                                        <React.Fragment key={col.colIdx}>
                                          {/* Row 1: Corp tax base */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "1",
                                              padding: "8px 10px",
                                              background: corpBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.corpBaseRow, corpBaseCell)}
                                                  <button
                                                    onClick={() => handleToggleResolved(corpBaseCell, getReconRowKey(elem.corpBaseRow))}
                                                    disabled={resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}`}
                                                    title={corpBaseCell?.isResolved ? "Un-mark resolved" : "Mark resolved"}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: corpBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: corpBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: corpBaseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}` ? "wait" : "pointer",
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {corpBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontWeight: "700", fontVariantNumeric: "tabular-nums", color: "#0f172a", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {corpBaseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.corpBaseRow, corpBaseCell)}
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontVariantNumeric: "tabular-nums", color: "#334155", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {corpBaseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 2: Corp tax adjustment */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "2",
                                              padding: "5px 10px 6px",
                                              background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                              borderBottom: "1px solid #e2e8f0",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.corpAdjRow, corpAdjCell)}
                                                  {nextCol && (
                                                    <button
                                                      type="button"
                                                      onClick={() => handleOpenOffsetModal({
                                                        baseRow: elem.corpBaseRow,
                                                        adjRow: elem.corpAdjRow,
                                                        title: "Corporation tax transfer",
                                                        mappedItemType: "corporation_tax"
                                                      })}
                                                      title={`Offset corporation tax transfer in ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #cbd5e1",
                                                        background: "#ffffff",
                                                        color: "#475569",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: "pointer"
                                                      }}
                                                    >
                                                      ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                    </button>
                                                  )}
                                                </div>
                                                <span
                                                  onClick={() => handleStartEdit(elem.corpAdjRow, corpAdjCell)}
                                                  title="Click to edit corporation tax adjustment"
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {corpAdjCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.corpAdjRow, corpAdjCell)}
                                                <span
                                                  onClick={() => handleStartEdit(elem.corpAdjRow, corpAdjCell)}
                                                  title="Click to edit adjustment"
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {corpAdjCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 3: VAT base */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "3",
                                              padding: "8px 10px",
                                              background: vatBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.vatBaseRow, vatBaseCell)}
                                                  <button
                                                    onClick={() => handleToggleResolved(vatBaseCell, getReconRowKey(elem.vatBaseRow))}
                                                    disabled={resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}`}
                                                    title={vatBaseCell?.isResolved ? "Un-mark resolved" : "Mark resolved"}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: vatBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: vatBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: vatBaseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}` ? "wait" : "pointer",
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {vatBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontWeight: "700", fontVariantNumeric: "tabular-nums", color: "#0f172a", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {vatBaseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.vatBaseRow, vatBaseCell)}
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontVariantNumeric: "tabular-nums", color: "#334155", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {vatBaseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 4: VAT adjustment (with Combined Transfer Recon button) */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "4",
                                              padding: "5px 10px 6px",
                                              background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.vatAdjRow, vatAdjCell)}
                                                  {(() => {
                                                    const isReconUsed = isReconUsedForTransfer(elem);
                                                    const vatAdjKey = getReconRowKey(elem.vatAdjRow);
                                                    const isThisRowApplying = applyingRecon && (applyingReconRow === vatAdjKey || applyingReconRow === elem.vatAdjRow?.sheetRow);
                                                    return (
                                                      <button
                                                        type="button"
                                                        onClick={() => handleUseCombinedTransferRecon(elem, col)}
                                                        disabled={applyingRecon}
                                                        title={isReconUsed ? "Tax transfer reconciliation applied — click to adjust split" : "Split and reconcile combined Corporation tax & VAT against bank transfer total"}
                                                        style={{
                                                          padding: "2px 7px",
                                                          borderRadius: "4px",
                                                          border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                                          background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                                          color: isReconUsed ? "#166534" : "#1d4ed8",
                                                          fontSize: "9px",
                                                          fontWeight: "700",
                                                          textTransform: "uppercase",
                                                          cursor: applyingRecon ? "default" : "pointer",
                                                          opacity: isThisRowApplying ? 0.7 : 1,
                                                          flexShrink: 0,
                                                          display: "inline-flex",
                                                          alignItems: "center",
                                                          gap: "4px"
                                                        }}
                                                      >
                                                        {isThisRowApplying ? <Spinner size={9} /> : null}
                                                        {isReconUsed ? "Split" : "Recon / split"}
                                                      </button>
                                                    );
                                                  })()}
                                                  {nextCol && Math.abs(combinedTransferTxVal || 0) < 0.01 && Math.abs(corpTotal + vatTotal) >= 0.05 && (
                                                    <button
                                                      type="button"
                                                      onClick={() => handleUseCombinedTransferRecon(elem, col, { defaultMissed: true })}
                                                      title={`Defer missed ${col.label} VAT and corporation tax transfers separately to ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #fde68a",
                                                        background: "#fffbeb",
                                                        color: "#92400e",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: "pointer"
                                                      }}
                                                    >
                                                      Missed transfer
                                                    </button>
                                                  )}
                                                  {nextCol && (
                                                    <button
                                                      type="button"
                                                      onClick={() => handleOpenOffsetModal({
                                                        baseRow: elem.vatBaseRow,
                                                        adjRow: elem.vatAdjRow,
                                                        title: "VAT transfer",
                                                        mappedItemType: "vat"
                                                      })}
                                                      title={`Offset VAT transfer in ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #cbd5e1",
                                                        background: "#ffffff",
                                                        color: "#475569",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: "pointer"
                                                      }}
                                                    >
                                                      ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                    </button>
                                                  )}
                                                </div>
                                                <span
                                                  onClick={() => handleStartEdit(elem.vatAdjRow, vatAdjCell)}
                                                  title="Click to edit VAT / transfer adjustment"
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {vatAdjCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.vatAdjRow, vatAdjCell)}
                                                <span
                                                  onClick={() => handleStartEdit(elem.vatAdjRow, vatAdjCell)}
                                                  title="Click to edit adjustment"
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {vatAdjCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Spanning Pulse Total Column (All 4 rows) */}
                                          {isTargetCol && (
                                            <div
                                              style={{
                                                gridColumn: `${totalColPosition}`,
                                                gridRow: "1 / span 4",
                                                padding: "8px 10px",
                                                background: "#f0f9ff",
                                                borderLeft: "1px solid #bae6fd",
                                                borderRight: "1px solid #bae6fd",
                                                display: "flex",
                                                flexDirection: "column",
                                                alignItems: "center",
                                                justifyContent: "center",
                                                gap: "3px"
                                              }}
                                            >
                                              <span style={{ fontSize: "10px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                                Corp: {formatGBP(corpTotal)}
                                              </span>
                                              <span style={{ fontSize: "10px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                                VAT: {formatGBP(vatTotal)}
                                              </span>
                                              <div style={{ width: "80%", height: "1px", background: "#bae6fd", margin: "2px 0" }} />
                                              <span
                                                style={{
                                                  fontSize: "12px",
                                                  fontWeight: "700",
                                                  fontVariantNumeric: "tabular-nums",
                                                  color: "#0f172a"
                                                }}
                                                title={`Combined Corporation tax (${formatGBP(corpTotal)}) + VAT (${formatGBP(vatTotal)}) = ${combinedTotalFmt}`}
                                              >
                                                {combinedTotalFmt}
                                              </span>
                                            </div>
                                          )}

                                          {/* Spanning Transactions Total (Transfer) Column (All 4 rows) */}
                                          {isTargetCol && (() => {
                                            const txVal = combinedTransferTxVal;
                                            const isAvailable = txVal !== null && txVal !== undefined;
                                            const isMatch = isAvailable && Math.abs(combinedTotalVal - txVal) < 0.05;
                                            return (
                                              <div
                                                style={{
                                                  gridColumn: `${txColPosition}`,
                                                  gridRow: "1 / span 4",
                                                  padding: "8px 10px",
                                                  background: "#f0f9ff",
                                                  borderRight: "1px solid #bae6fd",
                                                  display: "flex",
                                                  flexDirection: "column",
                                                  alignItems: "center",
                                                  justifyContent: "center",
                                                  gap: "4px"
                                                }}
                                              >
                                                <span style={{ fontSize: "9px", fontWeight: "700", color: "#0369a1", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                                  Tax total
                                                </span>
                                                {isAvailable ? (
                                                  <button
                                                    type="button"
                                                    onClick={() => setTaxDrawerOpen(prev => !prev)}
                                                    style={{
                                                      padding: "4px 10px",
                                                      borderRadius: "14px",
                                                      fontSize: "11px",
                                                      fontWeight: "700",
                                                      fontVariantNumeric: "tabular-nums",
                                                      background: isMatch ? "#dcfce7" : "#fee2e2",
                                                      color: isMatch ? "#166534" : "#991b1b",
                                                      border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                                      display: "inline-block",
                                                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                      cursor: "pointer"
                                                    }}
                                                    title={formatTaxTotalTooltip({ taxBreakdown: effectiveTaxBreakdown, txVal, combinedTotalVal, isMatch })}
                                                  >
                                                    {formatGBP(txVal)}
                                                  </button>
                                                ) : (
                                                  <span style={{ color: "#94a3b8", fontSize: "12px" }}>—</span>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </React.Fragment>
                                      );
                                    })}

                                    {taxDrawerOpen && effectiveTaxBreakdown && (
                                      <TaxTransferBreakdownDrawer
                                        taxBreakdown={effectiveTaxBreakdown}
                                        onClose={() => setTaxDrawerOpen(false)}
                                        txnsListOpen={taxTxnsListOpen}
                                        onToggleTxnsList={() => setTaxTxnsListOpen(prev => !prev)}
                                        gridRow="5"
                                        compact={false}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              if (elem.type === "compound") {
                                const modalTargetCIdx = (reconData?.selectedCols || []).findIndex(c => c.type === "target");
                                const modalTargetBaseCell = modalTargetCIdx >= 0 ? elem.baseRow?.cells?.[modalTargetCIdx] : null;
                                const modalTargetAdjCell = modalTargetCIdx >= 0 ? elem.adjRow?.cells?.[modalTargetCIdx] : null;
                                const modalTargetBaseVal = (modalTargetBaseCell?.numVal !== undefined && modalTargetBaseCell?.numVal !== null) ? modalTargetBaseCell.numVal : parseAmount(modalTargetBaseCell?.v);
                                const modalTargetAdjVal = (modalTargetAdjCell?.numVal !== undefined && modalTargetAdjCell?.numVal !== null) ? modalTargetAdjCell.numVal : parseAmount(modalTargetAdjCell?.v);
                                const modalTargetTotalVal = modalTargetBaseVal + modalTargetAdjVal;
                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: gridTemplateColumns,
                                      gridTemplateRows: elem.mappedItemType === "salaries" && salariesDrawerOpen ? "auto auto auto" : "auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "10px",
                                      boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
                                      overflow: "hidden",
                                      transition: "box-shadow 0.15s, border-color 0.15s"
                                    }}
                                    onMouseEnter={(e) => {
                                      e.currentTarget.style.borderColor = "#cbd5e1";
                                      e.currentTarget.style.boxShadow = "0 3px 6px -1px rgba(15, 23, 42, 0.07)";
                                    }}
                                    onMouseLeave={(e) => {
                                      e.currentTarget.style.borderColor = "#e2e8f0";
                                      e.currentTarget.style.boxShadow = "0 1px 2px rgba(15, 23, 42, 0.04)";
                                    }}
                                  >
                                    {/* Row 1: Forecast Category Title */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "1",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: "6px",
                                        flexWrap: "wrap"
                                      }}
                                    >
                                      <span>{elem.title}</span>
                                      {(elem.mappedItemType === "vat" || elem.mappedItemType === "corporation_tax" || elem.mappedItemType === "tax_transfer") && (() => {
                                        const taxMeta = reconData?.taxBillsForMonth || {};
                                        const matchingBills = elem.mappedItemType === "vat"
                                          ? (taxMeta.vat || [])
                                          : elem.mappedItemType === "corporation_tax"
                                            ? (taxMeta.corpTax || [])
                                            : [...(taxMeta.vat || []), ...(taxMeta.corpTax || [])];
                                        if (!matchingBills.length) return null;
                                        return (
                                          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                            {matchingBills.map((tb) => {
                                              const badgeLabel = tb.cashflowMode === "transfers_rebalance"
                                                ? "Tax pot rebalance"
                                                : tb.isSplit
                                                  ? `Instalment ${tb.instalmentIndex} of ${tb.instalmentCount}`
                                                  : "Confirmed bill";
                                              const typeTxt = tb.taxType === "vat" ? "VAT" : "Corporation tax";
                                              const tip = `${typeTxt} (${tb.periodLabel || tb.periodKey}): ${formatGBP(tb.amount)}`;
                                              return (
                                                <span
                                                  key={`${tb.billId}_${tb.instalmentIndex}`}
                                                  title={tip}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#eff6ff",
                                                    color: "#1d4ed8",
                                                    border: "1px solid #bfdbfe",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  {badgeLabel}
                                                </span>
                                              );
                                            })}
                                          </span>
                                        );
                                      })()}
                                      {elem.mappedItemType === "salaries" && Math.abs(Number(reconData?.salariesProfitShare?.forecastAmount) || 0) >= 0.01 && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(true)}
                                          title="Includes forecast profit share payment — click to inspect breakdown"
                                          style={{
                                            padding: "2px 7px",
                                            background: "#eef2ff",
                                            color: "#3730a3",
                                            border: "1px solid #c7d2fe",
                                            borderRadius: "4px",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          Incl. {formatGBP(reconData.salariesProfitShare.forecastAmount)} profit share
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && Math.abs(Number(reconData?.salariesProfitShare?.forecastAmount) || 0) < 0.01 && (Number(reconData?.salariesProfitShare?.releasedAmount) || 0) > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(true)}
                                          title="Profit share settled via payroll with accrual release — click to inspect breakdown"
                                          style={{
                                            padding: "2px 7px",
                                            background: "#ecfdf5",
                                            color: "#065f46",
                                            border: "1px solid #a7f3d0",
                                            borderRadius: "4px",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {reconData.salariesProfitShare.sourceFyLabel || "Profit share"} settled via payroll
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 7px",
                                            background: salariesDrawerOpen ? "#eff6ff" : "#f1f5f9",
                                            color: salariesDrawerOpen ? "#1d4ed8" : "#475569",
                                            border: `1px solid ${salariesDrawerOpen ? "#93c5fd" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={salariesDrawerOpen ? "Hide salaries element breakdown" : "Show salaries element breakdown (Wages, PAYE/HMRC, Pension, Profit share)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "9px" }}>{salariesDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      )}
                                    </div>

                                    {/* Spacers before/after Target Month */}
                                    {spacerBeforeTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerBeforeTarget}`,
                                          gridRow: "1 / span 2",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}
                                    {spacerAfterTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerAfterTarget}`,
                                          gridRow: "1 / span 2",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}

                                    {/* Row 1: Forecast Month Columns */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const baseCell = elem.baseRow.cells[cIndex];
                                      const adjCell = elem.adjRow?.cells[cIndex];
                                      const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
                                      const adjVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null) ? adjCell.numVal : parseAmount(adjCell?.v);
                                      const totalVal = baseVal + adjVal;
                                      const totalFmt = formatGBP(totalVal);
                                      let cellBg = baseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");

                                      return (
                                        <React.Fragment key={col.colIdx}>
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "1",
                                              padding: "8px 10px",
                                              background: cellBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.baseRow, baseCell)}
                                                  <button
                                                    onClick={() => handleToggleResolved(baseCell, getReconRowKey(elem.baseRow))}
                                                    disabled={resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}`}
                                                    title={baseCell?.isResolved ? "Un-mark resolved" : "Mark resolved"}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: baseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: baseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: baseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}` ? "wait" : "pointer",
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {baseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontWeight: "700",
                                                    fontVariantNumeric: "tabular-nums",
                                                    color: "#0f172a",
                                                    fontSize: "12px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {baseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.baseRow, baseCell)}
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontVariantNumeric: "tabular-nums",
                                                    color: "#334155",
                                                    fontSize: "12px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {baseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Spanning Net Total Column (Unshaded) */}
                                          {isTargetCol && (
                                            <div
                                              style={{
                                                gridColumn: `${totalColPosition}`,
                                                gridRow: "1 / span 2",
                                                padding: "6px 10px",
                                                background: "#f8fafc",
                                                borderLeft: "1px solid #e2e8f0",
                                                borderRight: "1px solid #e2e8f0",
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "center"
                                              }}
                                            >
                                              <span
                                                data-sum-currency="£"
                                                data-sum-thousands=","
                                                data-sum-decimals="2"
                                                data-sum-key={`recon_3m:${elem.id}:pulse_total`}
                                                data-sum-value={totalVal}
                                                style={{
                                                  fontSize: "12px",
                                                  fontWeight: "700",
                                                  fontVariantNumeric: "tabular-nums",
                                                  color: "#0f172a",
                                                  display: "inline-block"
                                                }}
                                                title={`Forecast: ${baseCell?.v || "£0.00"} + Adjustment: ${adjCell?.v || "£0.00"} = Net: ${totalFmt}`}
                                              >
                                                {totalFmt}
                                              </span>
                                            </div>
                                          )}

                                          {/* Spanning Transaction Amount Column */}
                                          {isTargetCol && (() => {
                                            const txVal = getCategoryTxAmount(elem.mappedItemType, elem.title);
                                            const isAvailable = txVal !== null && txVal !== undefined;
                                            const isMatch = isAvailable && Math.abs(totalVal - txVal) < 0.05;
                                            return (
                                              <div
                                                style={{
                                                  gridColumn: `${txColPosition}`,
                                                  gridRow: "1 / span 2",
                                                  padding: "6px 10px",
                                                  background: "#f8fafc",
                                                  borderRight: "1px solid #e2e8f0",
                                                  display: "flex",
                                                  alignItems: "center",
                                                  justifyContent: "center"
                                                }}
                                              >
                                                {isAvailable ? (
                                                  <span
                                                    data-sum-currency="£"
                                                    data-sum-thousands=","
                                                    data-sum-decimals="2"
                                                    data-sum-key={`recon_3m:${elem.id}:tx_total`}
                                                    data-sum-value={txVal}
                                                    style={{
                                                      padding: "4px 10px",
                                                      borderRadius: "14px",
                                                      fontSize: "11px",
                                                      fontWeight: "700",
                                                      fontVariantNumeric: "tabular-nums",
                                                      background: isMatch ? "#dcfce7" : "#fee2e2",
                                                      color: isMatch ? "#166534" : "#991b1b",
                                                      border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                                      display: "inline-block",
                                                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                                    }}
                                                    title={isMatch
                                                      ? `Matches Total (Net): ${formatGBP(txVal)}`
                                                      : `Mismatch: Transaction amount ${formatGBP(txVal)} vs Total (Net) ${formatGBP(totalVal)} (Diff: ${formatGBP(txVal - totalVal)})`
                                                    }
                                                  >
                                                    {formatGBP(txVal)}
                                                  </span>
                                                ) : (
                                                  <span style={{ color: "#94a3b8", fontSize: "12px" }}>—</span>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </React.Fragment>
                                      );
                                    })}

                                    {/* Row 2: Adjustment Label */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "2",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Row 2: Adjustment Month Columns */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const adjCell = elem.adjRow?.cells[cIndex];

                                      return (
                                        <div
                                          key={`adj_${col.colIdx}`}
                                          style={{
                                            gridColumn: `${gridCol}`,
                                            gridRow: "2",
                                            padding: "5px 10px 6px",
                                            background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: isTargetCol ? "space-between" : "flex-end",
                                            gap: "6px"
                                          }}
                                        >
                                          {isTargetCol ? (
                                            <>
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.adjRow, adjCell, col)}
                                                {(() => {
                                                  const isReconUsed = isReconUsedForRow(elem.baseRow);
                                                  const adjKey = getReconRowKey(elem.adjRow);
                                                  const targetAdjKey = getReconTargetAdjRowKey(elem.baseRow);
                                                  const isThisRowApplying = applyingRecon && (
                                                    applyingReconRow === adjKey ||
                                                    applyingReconRow === targetAdjKey ||
                                                    applyingReconRow === elem.adjRow?.sheetRow ||
                                                    applyingReconRow === elem.baseRow?.targetAdjustmentRow
                                                  );
                                                  return (
                                                    <button
                                                      onClick={() => handleUseReconFigures(elem.baseRow, elem.baseRow.cells[cIndex])}
                                                      disabled={applyingRecon}
                                                      title={isReconUsed ? "Recon actual figure is currently applied" : `Apply recon actual for ${elem.title}`}
                                                      style={{
                                                        padding: "2px 7px",
                                                        borderRadius: "4px",
                                                        border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                                        background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                                        color: isReconUsed ? "#166534" : "#1d4ed8",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        textTransform: "uppercase",
                                                        cursor: applyingRecon ? "default" : "pointer",
                                                        opacity: isThisRowApplying ? 0.7 : 1,
                                                        flexShrink: 0,
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        gap: "4px"
                                                      }}
                                                    >
                                                      {isThisRowApplying ? <Spinner size={9} /> : null}
                                                      Recon
                                                    </button>
                                                  );
                                                })()}
                                                {nextCol && (
                                                  <button
                                                    type="button"
                                                    onClick={() => handleOpenOffsetModal({
                                                      baseRow: elem.baseRow,
                                                      adjRow: elem.adjRow,
                                                      title: elem.title,
                                                      mappedItemType: elem.mappedItemType
                                                    })}
                                                    title={`Offset in ${nextCol.label}`}
                                                    style={{
                                                      padding: "2px 6px",
                                                      borderRadius: "4px",
                                                      border: "1px solid #cbd5e1",
                                                      background: "#ffffff",
                                                      color: "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      cursor: "pointer"
                                                    }}
                                                  >
                                                    ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                  </button>
                                                )}
                                              </div>

                                              {/* Thin Grey Input Box for Adjustment */}
                                              <span
                                                onClick={() => handleStartEdit(elem.adjRow, adjCell)}
                                                title="Click to edit adjustment"
                                                style={{
                                                  display: "inline-block",
                                                  minWidth: "80px",
                                                  textAlign: "right",
                                                  padding: "3px 8px",
                                                  background: "#ffffff",
                                                  border: "1px solid #cbd5e1",
                                                  borderRadius: "4px",
                                                  cursor: "pointer",
                                                  fontVariantNumeric: "tabular-nums",
                                                  fontSize: "11px",
                                                  color: "#334155",
                                                  fontWeight: "600",
                                                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                  whiteSpace: "nowrap",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                {adjCell?.v || "£0.00"}
                                              </span>
                                            </>
                                          ) : (
                                            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                              {renderNoteButton(elem.adjRow, adjCell, col)}
                                              <span
                                                onClick={() => handleStartEdit(elem.adjRow, adjCell)}
                                                title="Click to edit adjustment"
                                                style={{
                                                  display: "inline-block",
                                                  minWidth: "80px",
                                                  textAlign: "right",
                                                  padding: "3px 8px",
                                                  background: "#ffffff",
                                                  border: "1px solid #cbd5e1",
                                                  borderRadius: "4px",
                                                  cursor: "pointer",
                                                  fontVariantNumeric: "tabular-nums",
                                                  fontSize: "11px",
                                                  color: "#334155",
                                                  fontWeight: "600",
                                                  whiteSpace: "nowrap",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                {adjCell?.v || "£0.00"}
                                              </span>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}

                                    {/* Expandable Salaries Breakdown Drawer */}
                                    {elem.mappedItemType === "salaries" && salariesDrawerOpen && (
                                      <SalariesBreakdownDrawer
                                        cashflowComparisons={reconData?.cashflowComparisons || []}
                                        salariesProfitShare={reconData?.salariesProfitShare || null}
                                        salariesBaseVal={modalTargetBaseVal}
                                        salariesAdjVal={modalTargetAdjVal}
                                        salariesPulseTotalVal={modalTargetTotalVal}
                                        staffPayrollBreakdown={reconData?.staffPayrollBreakdown || []}
                                        generatedSalariesNote={reconData?.generatedSalariesNote || ""}
                                        isLoading={Boolean(loading || isRefreshing)}
                                        isReadOnly={isReadOnly}
                                        staffBreakdownOpen={staffBreakdownOpen}
                                        onToggleStaffBreakdown={() => setStaffBreakdownOpen(prev => !prev)}
                                        onClose={() => setSalariesDrawerOpen(false)}
                                        onApplySalariesNote={handleApplySalariesNote}
                                        applyingSalariesNote={applyingSalariesNote}
                                        compact={false}
                                        showSumAttrs={true}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              // Single operational card
                              const row = elem.row;
                              return (
                                <div
                                  key={elem.id}
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: gridTemplateColumns,
                                    alignItems: "center",
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "10px",
                                    boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
                                    overflow: "hidden"
                                  }}
                                >
                                  {/* Spacers before/after Target Month */}
                                  {spacerBeforeTarget && (
                                    <div
                                      style={{
                                        gridColumn: `${spacerBeforeTarget}`,
                                        background: "#f8fafc",
                                        borderLeft: "1px solid #e2e8f0",
                                        borderRight: "1px solid #e2e8f0",
                                        alignSelf: "stretch"
                                      }}
                                    />
                                  )}
                                  {spacerAfterTarget && (
                                    <div
                                      style={{
                                        gridColumn: `${spacerAfterTarget}`,
                                        background: "#f8fafc",
                                        borderLeft: "1px solid #e2e8f0",
                                        borderRight: "1px solid #e2e8f0",
                                        alignSelf: "stretch"
                                      }}
                                    />
                                  )}
                                  <div style={{ gridColumn: "1", padding: "8px 14px", fontWeight: "600", fontSize: "12px", color: "#1e293b" }}>
                                    {elem.title}
                                  </div>
                                  {row.cells.map((cell, cIndex) => {
                                    const isTargetCol = reconData.selectedCols[cIndex]?.type === "target";
                                    const gridCol = colPositions[cIndex];
                                    if (isTargetCol) {
                                      return (
                                        <div
                                          key={cell.colIdx}
                                          style={{
                                            gridColumn: `${gridCol} / ${gridCol + 3}`,
                                            padding: "8px 10px",
                                            textAlign: "right",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "flex-end",
                                            gap: "6px"
                                          }}
                                        >
                                          {renderNoteButton(row, cell)}
                                          <span
                                            style={{
                                              display: "inline-block",
                                              minWidth: "80px",
                                              textAlign: "right",
                                              padding: "3px 8px",
                                              border: "1px solid transparent",
                                              boxSizing: "border-box",
                                              fontVariantNumeric: "tabular-nums",
                                              fontSize: "12px",
                                              color: "#334155",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {cell.v || ""}
                                          </span>
                                        </div>
                                      );
                                    }
                                    return (
                                      <div
                                        key={cell.colIdx}
                                        style={{
                                          gridColumn: `${gridCol}`,
                                          padding: "8px 10px",
                                          textAlign: "right",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "flex-end",
                                          gap: "6px"
                                        }}
                                      >
                                        {renderNoteButton(row, cell)}
                                        <span
                                          style={{
                                            display: "inline-block",
                                            minWidth: "80px",
                                            textAlign: "right",
                                            padding: "3px 8px",
                                            border: "1px solid transparent",
                                            boxSizing: "border-box",
                                            fontVariantNumeric: "tabular-nums",
                                            fontSize: "12px",
                                            color: "#334155",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {cell.v || ""}
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}
                          </div>

                          {/* 3. Section Separator for Reconciliation & Cash Balance */}
                          {groupedElements.some(e => e.isSummary) && (
                            <>
                              <div style={{
                                display: "flex",
                                alignItems: "center",
                                gap: "12px",
                                marginTop: "16px",
                                marginBottom: "10px",
                                padding: "0 4px"
                              }}>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                                <span style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                                  Reconciliation & cash balance
                                </span>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                              </div>

                              {/* 4. Summary & Balance Cards */}
                              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                {groupedElements.filter(e => e.isSummary).map((elem) => {
                                  const row = elem.row;
                                  const isDiff = elem.isDifference;
                                  const isActualClosing = elem.title.toLowerCase().includes("actual closing balance");
                                  const isClosing = elem.title.toLowerCase().includes("closing balance");
                                  const isOpening = elem.title.toLowerCase().includes("opening balance");
                                  const isNet = elem.title.toLowerCase().includes("net cash movement");

                                  let cardBg = "#ffffff";
                                  let cardBorder = "1px solid #e2e8f0";
                                  const targetCell = row.cells.find((_, cIdx) => reconData.selectedCols[cIdx]?.type === "target");
                                  const hasTargetVal = targetCell?.v !== undefined && targetCell?.v !== null && String(targetCell.v).trim() !== "";
                                  const valNum = parseAmount(targetCell?.v);
                                  const isTargetInBalance = isDiff && hasTargetVal && Math.abs(valNum) < 0.005;
                                  const isTargetMissingActual = isDiff && !hasTargetVal;

                                  if (isDiff) {
                                    if (isTargetInBalance) {
                                      cardBg = "#f0fdf4";
                                      cardBorder = "1px solid #86efac";
                                    } else if (isTargetMissingActual) {
                                      cardBg = "#fffbeb";
                                      cardBorder = "1px solid #fde68a";
                                    } else {
                                      cardBg = "#fef2f2";
                                      cardBorder = "1px solid #fca5a5";
                                    }
                                  } else if (isClosing) {
                                    cardBg = "#eff6ff";
                                    cardBorder = "1px solid #93c5fd";
                                  } else if (isNet) {
                                    cardBg = "#f8fafc";
                                    cardBorder = "1px solid #cbd5e1";
                                  } else if (isOpening) {
                                    cardBg = "#fafbfc";
                                    cardBorder = "1px solid #e2e8f0";
                                  }

                                  const targetDiffColor = isTargetInBalance ? "#166534" : (isTargetMissingActual ? "#92400e" : "#991b1b");

                                  return (
                                    <div
                                      key={elem.id}
                                      style={{
                                        display: "grid",
                                        gridTemplateColumns: gridTemplateColumns,
                                        alignItems: "center",
                                        background: cardBg,
                                        border: cardBorder,
                                        borderRadius: "10px",
                                        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.03)",
                                        overflow: "hidden"
                                      }}
                                    >
                                      {/* Spacers before/after Target Month */}
                                      {spacerBeforeTarget && (
                                        <div
                                          style={{
                                            gridColumn: `${spacerBeforeTarget}`,
                                            background: "#f8fafc",
                                            borderLeft: "1px solid #e2e8f0",
                                            borderRight: "1px solid #e2e8f0",
                                            alignSelf: "stretch"
                                          }}
                                        />
                                      )}
                                      {spacerAfterTarget && (
                                        <div
                                          style={{
                                            gridColumn: `${spacerAfterTarget}`,
                                            background: "#f8fafc",
                                            borderLeft: "1px solid #e2e8f0",
                                            borderRight: "1px solid #e2e8f0",
                                            alignSelf: "stretch"
                                          }}
                                        />
                                      )}
                                      {/* Title */}
                                      <div
                                        style={{
                                          gridColumn: "1",
                                          padding: "9px 14px",
                                          fontWeight: elem.isSummary ? "700" : "500",
                                          fontSize: "12px",
                                          color: isDiff ? targetDiffColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                          display: "flex",
                                          alignItems: "center",
                                          gap: "8px"
                                        }}
                                      >
                                        <span>{elem.title}</span>
                                      {(elem.mappedItemType === "vat" || elem.mappedItemType === "corporation_tax" || elem.mappedItemType === "tax_transfer") && (() => {
                                        const taxMeta = reconData?.taxBillsForMonth || {};
                                        const matchingBills = elem.mappedItemType === "vat"
                                          ? (taxMeta.vat || [])
                                          : elem.mappedItemType === "corporation_tax"
                                            ? (taxMeta.corpTax || [])
                                            : [...(taxMeta.vat || []), ...(taxMeta.corpTax || [])];
                                        if (!matchingBills.length) return null;
                                        return (
                                          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                            {matchingBills.map((tb) => {
                                              const badgeLabel = tb.cashflowMode === "transfers_rebalance"
                                                ? "Tax pot rebalance"
                                                : tb.isSplit
                                                  ? `Instalment ${tb.instalmentIndex} of ${tb.instalmentCount}`
                                                  : "Confirmed bill";
                                              const typeTxt = tb.taxType === "vat" ? "VAT" : "Corporation tax";
                                              const tip = `${typeTxt} (${tb.periodLabel || tb.periodKey}): ${formatGBP(tb.amount)}`;
                                              return (
                                                <span
                                                  key={`${tb.billId}_${tb.instalmentIndex}`}
                                                  title={tip}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#eff6ff",
                                                    color: "#1d4ed8",
                                                    border: "1px solid #bfdbfe",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  {badgeLabel}
                                                </span>
                                              );
                                            })}
                                          </span>
                                        );
                                      })()}
                                        {isTargetInBalance && (
                                          <span style={{
                                            fontSize: "9px",
                                            padding: "1px 6px",
                                            background: "#dcfce7",
                                            color: "#166534",
                                            borderRadius: "4px",
                                            fontWeight: "800",
                                            textTransform: "uppercase"
                                          }}>
                                            In balance ✓
                                          </span>
                                        )}
                                        {isTargetMissingActual && (
                                          <span style={{
                                            fontSize: "9px",
                                            padding: "1px 6px",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            borderRadius: "4px",
                                            fontWeight: "700"
                                          }}>
                                            Actual balance missing
                                          </span>
                                        )}
                                      </div>

                                      {/* Month Columns */}
                                      {row.cells.map((cell, cIndex) => {
                                        const isTargetCol = reconData.selectedCols[cIndex]?.type === "target";
                                        const gridCol = colPositions[cIndex];
                                        const hasCellVal = cell?.v !== undefined && cell?.v !== null && String(cell.v).trim() !== "";
                                        const cellValNum = parseAmount(cell.v);
                                        const cellInBalance = isDiff && hasCellVal && Math.abs(cellValNum) < 0.005;
                                        const cellMissingActual = isDiff && !hasCellVal;
                                        const cellColor = isDiff
                                          ? (cellInBalance ? "#166534" : (cellMissingActual ? (isTargetCol ? "#92400e" : "#94a3b8") : "#991b1b"))
                                          : (isClosing || isNet ? "#1e40af" : "#1e293b");

                                        if (isTargetCol) {
                                          return (
                                            <div
                                              key={cell.colIdx}
                                              style={{
                                                gridColumn: `${gridCol} / ${gridCol + 3}`,
                                                padding: "9px 10px",
                                                textAlign: "right",
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "flex-end",
                                                gap: "8px",
                                                fontWeight: elem.isSummary ? "700" : "500",
                                                fontSize: "12px",
                                                color: cellColor
                                              }}
                                            >
                                              {renderNoteButton(row, cell)}
                                              {isActualClosing && !hasCellVal ? (
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    color: "#94a3b8",
                                                    fontWeight: "500",
                                                    fontStyle: "italic",
                                                    fontSize: "11px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  Not entered
                                                </span>
                                              ) : (
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontVariantNumeric: "tabular-nums",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {cellInBalance ? "✓ £0.00" : (cellMissingActual ? "—" : (cell.v || ""))}
                                                </span>
                                              )}
                                            </div>
                                          );
                                        }

                                        return (
                                          <div
                                            key={cell.colIdx}
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              padding: "9px 10px",
                                              textAlign: "right",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "flex-end",
                                              gap: "6px",
                                              fontWeight: elem.isSummary ? "700" : "500",
                                              fontSize: "12px",
                                              color: cellColor
                                            }}
                                          >
                                            {renderNoteButton(row, cell)}
                                            <span
                                              style={{
                                                display: "inline-block",
                                                minWidth: "80px",
                                                textAlign: "right",
                                                padding: "3px 8px",
                                                border: "1px solid transparent",
                                                boxSizing: "border-box",
                                                fontVariantNumeric: "tabular-nums",
                                                whiteSpace: "nowrap",
                                                ...(isActualClosing && !hasCellVal ? { color: "#94a3b8", fontWeight: "500" } : {})
                                              }}
                                            >
                                              {cellInBalance ? "✓ £0.00" : (cellMissingActual ? "—" : (isActualClosing && !hasCellVal ? "—" : (cell.v || "")))}
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Edit Adjustment Modal */}
      {editingCell && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1000,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "460px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)"
          }}>
            <h4 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Edit adjustment: {editingCell.label}
            </h4>
            <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
              {isAdmin && <>Cell: <strong>Cash!{editingCell.colLetter}{editingCell.sheetRow}</strong> • </>}Current: {editingCell.currentValue || "0"}
            </p>

            <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#475569", marginBottom: "6px" }}>
              {isAdmin ? "New value or formula (e.g. 500, -250, or =26850-C6)" : "New adjustment value (e.g. 500 or -250)"}
            </label>
            <input
              type="text"
              value={editValue}
              onChange={e => setEditValue(e.target.value)}
              placeholder={isAdmin ? "Enter number or formula..." : "Enter adjustment amount..."}
              autoFocus
              onKeyDown={e => {
                if (e.key === "Enter") handleSaveEdit();
              }}
              style={{
                width: "100%",
                padding: "8px 12px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "14px",
                boxSizing: "border-box",
                marginBottom: "14px"
              }}
            />

            <div style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px",
              marginBottom: "16px"
            }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#334155" }}>
                  Adjustment notes (optional)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const parsedVal = parseFloat(String(editValue || "0").replace(/[£,\s]/g, "")) || parseAmount(editingCell.currentValue);
                    const suggested = generateSuggestedNotesForRow({
                      rowLabel: editingCell.label,
                      mappedItemType: editingCell.mappedItemType,
                      targetMonthLabel: editingCell.colLabel,
                      targetAdjVal: parsedVal,
                      nextOffsetVal: null
                    });
                    setEditGeneralNote(suggested.targetGeneral);
                    setEditPulseNote(suggested.targetPulse);
                  }}
                  style={{
                    padding: "2px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0284c7",
                    fontSize: "10.5px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  ↻ Suggest notes
                </button>
              </div>

              <div style={{ marginBottom: "10px" }}>
                <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#334155", marginBottom: "3px" }}>
                  Internal note <span style={{ fontWeight: "400", color: "#64748b" }}>(not shown to client in Pulse)</span>
                </label>
                <textarea
                  value={editGeneralNote}
                  onChange={e => setEditGeneralNote(e.target.value)}
                  placeholder="Internal note for managers..."
                  rows={2}
                  style={{
                    width: "100%",
                    padding: "6px 10px",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12px",
                    boxSizing: "border-box",
                    fontFamily: "inherit"
                  }}
                />
              </div>

              <div>
                <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#0047AB", marginBottom: "3px" }}>
                  Client-facing Pulse note <span style={{ fontWeight: "400", color: "#64748b" }}>(shown in Pulse breakdowns)</span>
                </label>
                <textarea
                  value={editPulseNote}
                  onChange={e => setEditPulseNote(e.target.value)}
                  placeholder="Client-facing explanation for this adjustment..."
                  rows={2}
                  style={{
                    width: "100%",
                    padding: "6px 10px",
                    border: "1px solid #93c5fd",
                    borderRadius: "6px",
                    fontSize: "12px",
                    boxSizing: "border-box",
                    fontFamily: "inherit",
                    background: "#f0f7ff"
                  }}
                />
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setEditingCell(null)}
                disabled={savingEdit}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                disabled={savingEdit}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0284c7",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: savingEdit ? "default" : "pointer",
                  opacity: savingEdit ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {savingEdit ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save adjustment"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Overwrite Confirmation Modal for Recon Formula */}
      {overwriteModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1000,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "480px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "10px" }}>
              <span style={{ fontSize: "22px" }}>⚠️</span>
              <h4 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#991b1b" }}>
                Confirm overwrite of existing adjustment
              </h4>
            </div>

            <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#334155", lineHeight: "1.4" }}>
              The target adjustment {isAdmin ? <>cell <strong>Cash!{overwriteModal.colLetter}{overwriteModal.targetRow}</strong> ({overwriteModal.adjRowLabel})</> : <>line <strong>{overwriteModal.adjRowLabel}</strong></>} currently contains a pre-existing value:
            </p>

            {isAdmin && overwriteModal.currentFormula ? (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", marginBottom: "14px" }}>
                <div style={{ fontSize: "12px", color: "#7f1d1d", marginBottom: "4px" }}>
                  Current formula: <code style={{ background: "#ffffff", padding: "2px 6px", borderRadius: "4px", border: "1px solid #fca5a5", fontSize: "12px", fontWeight: "700", color: "#991b1b" }}>{overwriteModal.currentFormula}</code>
                </div>
                <div style={{ fontSize: "12px", color: "#7f1d1d" }}>
                  Evaluates to: <strong>{overwriteModal.currentValue || "£0.00"}</strong>
                </div>
              </div>
            ) : (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "13px", color: "#991b1b", fontWeight: "600", marginBottom: "14px" }}>
                Current value: {overwriteModal.currentValue || "£0.00"}
              </div>
            )}

            {isAdmin && (
              <p style={{ margin: "0 0 14px", fontSize: "13px", color: "#334155" }}>
                Applying this recon figure will overwrite it with formula:
                <br />
                <code style={{ display: "block", marginTop: "4px", padding: "6px 8px", background: "#f1f5f9", borderRadius: "4px", fontSize: "13px", color: "#0f172a" }}>
                  {overwriteModal.formula}
                </code>
              </p>
            )}

            {overwriteModal.suggestedNote && (
              <label style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
                padding: "10px 12px",
                background: "#fffbeb",
                border: "1px solid #fde68a",
                borderRadius: "6px",
                marginBottom: "14px",
                cursor: "pointer",
                fontSize: "12px",
                color: "#92400e"
              }}>
                <input
                  type="checkbox"
                  checked={Boolean(overwriteModal.applySuggestedNote)}
                  onChange={(e) => setOverwriteModal(prev => prev ? ({ ...prev, applySuggestedNote: e.target.checked }) : prev)}
                  style={{ marginTop: "2px" }}
                />
                <span>
                  <strong style={{ display: "block" }}>Also update note with FX / settlement variance breakdown</strong>
                  <span style={{ display: "block", fontSize: "11px", color: "#b45309", marginTop: "2px", lineHeight: "1.35" }}>
                    Explains settled FX/settlement differences on this adjustment without carrying them into next month.
                  </span>
                </span>
              </label>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setOverwriteModal(null)}
                disabled={applyingRecon}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={() => executeApplyReconFormula(
                  overwriteModal.targetRow,
                  overwriteModal.colLetter,
                  overwriteModal.formula,
                  overwriteModal.applySuggestedNote ? overwriteModal.suggestedNote : undefined,
                  overwriteModal.colIdx,
                  overwriteModal.targetRowKey,
                  overwriteModal.formulaSpec
                )}
                disabled={applyingRecon}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: applyingRecon ? "default" : "pointer",
                  opacity: applyingRecon ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {applyingRecon ? <><Spinner size={12} color="#fff" /> Applying...</> : (isAdmin ? "Overwrite & apply formula" : "Overwrite & apply")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Match Actuals Confirmation Modal */}
      {showMatchConfirm && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1000,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "24px",
            width: "100%",
            maxWidth: "500px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
              <span style={{ fontSize: "24px" }}>⚡</span>
              <h4 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#0f172a" }}>
                Match all actuals for {reconData?.targetMonthLabel || "target month"}
              </h4>
            </div>

            <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#334155", lineHeight: "1.5" }}>
              This action will automatically apply the {isAdmin ? "reconciliation actual formulas" : "reconciliation actuals"} to all adjustment rows and mark all cashflow lines as <strong>resolved</strong> for <strong>{reconData?.targetMonthLabel || "target month"}</strong>{isAdmin ? ` (${targetCol?.colLetter})` : ""}:
            </p>

            <div style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "16px",
              fontSize: "12px",
              color: "#334155"
            }}>
              <ul style={{ margin: 0, paddingLeft: "18px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px" }}>
                <li>Confirmed cash incoming (to Incoming cash adj)</li>
                <li>Salaries outgoing</li>
                <li>Dividends as salary</li>
                <li>Contractors</li>
                <li>Direct costs</li>
                <li>Other expenses</li>
                {isCombinedTransferMode ? (
                  <li style={{ gridColumn: "1 / span 2", fontWeight: "600", color: "#0369a1" }}>
                    Tax transfers (Corporation tax & VAT combined via Transfer total)
                  </li>
                ) : (
                  <>
                    <li>Corporation tax</li>
                    <li>VAT</li>
                  </>
                )}
                <li>Non-operating income</li>
                <li>Non-operating expenses</li>
                <li>Other cash movements</li>
              </ul>
            </div>

            <p style={{ margin: "0 0 18px", fontSize: "12px", color: "#64748b", fontStyle: "italic" }}>
              {isAdmin
                ? "Any pre-existing adjustment formulas or manual overrides for this month will be updated with the calculated variance formulas."
                : "Any pre-existing adjustments or manual overrides for this month will be updated with the reconciled figures."}
            </p>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setShowMatchConfirm(false)}
                disabled={matchingActuals}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={executeMatchAllActuals}
                disabled={matchingActuals}
                style={{
                  padding: "7px 18px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#15803d",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: matchingActuals ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {matchingActuals ? <Spinner size={14} /> : "⚡"}
                {matchingActuals ? "Applying actuals..." : "Match all actuals"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Note Edit Modal */}
      {noteModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1000,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "460px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1)"
          }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
              <h4 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                {isAdmin ? "Edit cell note" : "Edit note"}: {noteModal.label}
              </h4>
              <button
                type="button"
                onClick={() => {
                  const suggested = generateSuggestedNotesForRow({
                    rowLabel: noteModal.parentLabel || noteModal.label,
                    mappedItemType: noteModal.mappedItemType,
                    targetMonthLabel: noteModal.colLabel,
                    targetAdjVal: noteModal.cellVal || 0,
                    nextOffsetVal: null
                  });
                  setGeneralNoteDraft(suggested.targetGeneral);
                  setPulseNoteDraft(suggested.targetPulse);
                }}
                style={{
                  padding: "3px 9px",
                  borderRadius: "4px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#0284c7",
                  fontSize: "11px",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap"
                }}
              >
                ↻ Suggest notes
              </button>
            </div>
            {isAdmin && (
              <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
                Cell: <strong>Cash!{noteModal.colLetter}{noteModal.sheetRow}</strong>
              </p>
            )}

            <div style={{ marginBottom: "14px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#334155", marginBottom: "4px" }}>
                Internal note <span style={{ fontWeight: "400", color: "#64748b", fontSize: "11px" }}>(internal only, not shown in Pulse)</span>
              </label>
              <textarea
                value={generalNoteDraft}
                onChange={e => setGeneralNoteDraft(e.target.value)}
                placeholder="Enter internal notes, audit memos, or reconciliation comments..."
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: "13px",
                  boxSizing: "border-box",
                  fontFamily: "inherit"
                }}
              />
            </div>

            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#0047AB", marginBottom: "4px" }}>
                Client-facing Pulse note <span style={{ fontWeight: "400", color: "#64748b", fontSize: "11px" }}>(shown in Pulse breakdowns)</span>
              </label>
              <textarea
                value={pulseNoteDraft}
                onChange={e => setPulseNoteDraft(e.target.value)}
                placeholder="e.g. Partial payment of invoice 1045 made in September, remainder to be paid in October"
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  border: "1px solid #93c5fd",
                  borderRadius: "6px",
                  fontSize: "13px",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  background: "#f0f7ff"
                }}
              />
              <p style={{ margin: "4px 0 0", fontSize: "11px", color: "#64748b" }}>
                {isAdmin
                  ? <>Saved with <code>[Note: ...]</code> wrapper for display in Pulse popovers and monthly breakdown pages.</>
                  : "Displayed to the client in Pulse cashflow popovers and monthly breakdown pages."}
              </p>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setNoteModal(null)}
                disabled={savingNote}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleSaveNote}
                disabled={savingNote}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0284c7",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: savingNote ? "default" : "pointer",
                  opacity: savingNote ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {savingNote ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save note"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Offset in Next Month Modal */}
      {offsetModal && targetCol && nextCol && (() => {
        const effectiveTargetAdj = offsetModal.applyTargetRecon ? offsetModal.reconAdjVal : offsetModal.currentTargetAdjVal;
        const linkedOffsetVal = -effectiveTargetAdj;
        const permanentFxImpact = offsetModal.hasSettlementVariance ? (offsetModal.permanentFxImpact || 0) : 0;
        const reversibleTargetAdj = Number((effectiveTargetAdj - permanentFxImpact).toFixed(2));
        const timingOnlyOffsetVal = Math.abs(reversibleTargetAdj) < 0.05 ? 0 : Number((-reversibleTargetAdj).toFixed(2));
        const customOffsetVal = parseFloat(String(offsetModal.customAmount || "0").replace(/[£,\s]/g, "")) || 0;
        const activeNextOffsetVal = offsetModal.offsetMode === "linked" ? linkedOffsetVal : customOffsetVal;
        const nextShortLabel = (nextCol.label || "next month").split(" ")[0];

        return (
          <div style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(15, 23, 42, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1005,
            padding: "16px"
          }}>
            <div style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "20px 24px",
              width: "100%",
              maxWidth: "580px",
              maxHeight: "90vh",
              overflowY: "auto",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
            }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "10px", marginBottom: "10px" }}>
                <div>
                  <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                    Offset in {nextCol.label}: {offsetModal.title}
                  </h4>
                  <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                    Carry over or reverse {targetCol.label} timing variances in {nextCol.label} with client-facing and internal notes.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setOffsetModal(null)}
                  disabled={savingOffset}
                  style={{
                    background: "transparent",
                    border: "none",
                    fontSize: "16px",
                    color: "#64748b",
                    cursor: "pointer",
                    padding: "2px 6px"
                  }}
                >
                  ✕
                </button>
              </div>

              {/* Existing separate forecast adjustments notice */}
              {offsetModal.otherNextAdjustmentsCount > 0 && (
                <div style={{
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "8px",
                  padding: "8px 12px",
                  marginBottom: "12px",
                  fontSize: "12px",
                  color: "#1e3a8a"
                }}>
                  {nextCol.label} also has {formatGBP(offsetModal.otherNextAdjustmentsTotal)} in separate forecast adjustments that will remain untouched.
                </div>
              )}

              {/* Target Month Summary Box */}
              <div style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 12px",
                marginBottom: "12px",
                fontSize: "12px"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                  <div>
                    <span style={{ color: "#64748b" }}>{targetCol.label} forecast: </span>
                    <strong style={{ color: "#0f172a" }}>{formatGBP(offsetModal.baseVal)}</strong>
                    {offsetModal.txVal !== null && offsetModal.txVal !== undefined && (
                      <>
                        <span style={{ color: "#94a3b8", margin: "0 6px" }}>•</span>
                        <span style={{ color: "#64748b" }}>Transactions total: </span>
                        <strong style={{ color: "#0f172a" }}>{formatGBP(offsetModal.txVal)}</strong>
                      </>
                    )}
                  </div>
                  <div>
                    <span style={{ color: "#64748b" }}>{targetCol.label} adjustment: </span>
                    <strong style={{ color: "#0284c7" }}>{formatGBP(effectiveTargetAdj)}</strong>
                  </div>
                </div>

                {!offsetModal.isReconAlreadyUsed && offsetModal.hasUnreconciledVariance && offsetModal.reconFormula && (
                  <label style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "7px",
                    marginTop: "8px",
                    paddingTop: "8px",
                    borderTop: "1px dashed #cbd5e1",
                    cursor: "pointer",
                    fontSize: "12px",
                    color: "#1e293b",
                    fontWeight: "600"
                  }}>
                    <input
                      type="checkbox"
                      checked={Boolean(offsetModal.applyTargetRecon)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const nextTargetAdj = checked ? offsetModal.reconAdjVal : offsetModal.currentTargetAdjVal;
                        const nextReversible = Number((nextTargetAdj - permanentFxImpact).toFixed(2));
                        const nextTimingOnly = Math.abs(nextReversible) < 0.05 ? 0 : Number((-nextReversible).toFixed(2));
                        const nextDefaultCustom = offsetModal.hasSettlementVariance
                          ? nextTimingOnly
                          : Number((-nextTargetAdj).toFixed(2));
                        const nextState = {
                          ...offsetModal,
                          applyTargetRecon: checked,
                          customAmount: (offsetModal.offsetMode === "linked" || offsetModal.hasSettlementVariance) ? String(nextDefaultCustom) : offsetModal.customAmount
                        };
                        setOffsetModal(nextState);
                        handleRefreshOffsetSuggestedNotes(nextState);
                      }}
                    />
                    <span>
                      Also apply {targetCol.label} reconciliation adjustment ({formatGBP(offsetModal.reconAdjVal)})
                    </span>
                  </label>
                )}
              </div>

              {offsetModal.hasSettlementVariance && (
                <div style={{
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  borderRadius: "8px",
                  padding: "10px 12px",
                  marginBottom: "14px",
                  fontSize: "12px",
                  color: "#78350f",
                  lineHeight: "1.45"
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "4px", flexWrap: "wrap" }}>
                    <strong style={{ color: "#92400e" }}>
                      Permanent FX / settlement variance detected ({formatSignedGBP(permanentFxImpact)})
                    </strong>
                    <span style={{ fontSize: "11px", fontWeight: "700", color: "#b45309" }}>
                      Suggested {nextCol.label} timing offset: {formatGBP(timingOnlyOffsetVal)}
                    </span>
                  </div>
                  {offsetModal.varianceItems?.length > 0 && (
                    <ul style={{ margin: "4px 0 6px", paddingLeft: "18px", fontSize: "11px", color: "#92400e" }}>
                      {offsetModal.varianceItems.slice(0, 3).map((it, vIdx) => (
                        <li key={vIdx}>
                          <strong>{it.clientOrPayee}</strong>{it.ref ? ` (ref ${it.ref})` : ""}: {formatGBP(it.bankAmt)} bank vs {formatGBP(it.pulseAmt)} in Pulse ({formatSignedGBP(it.cashImpact)})
                        </li>
                      ))}
                      {offsetModal.varianceItems.length > 3 && (
                        <li>+ {offsetModal.varianceItems.length - 3} more settled item(s)</li>
                      )}
                    </ul>
                  )}
                  <div style={{ fontSize: "11.5px" }}>
                    Settled FX and fee differences are permanent and absorbed in {targetCol.label} — they are excluded from the suggested {nextCol.label} offset.
                  </div>
                  {offsetModal.offsetMode === "linked" && (
                    <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px dashed #fcd34d", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "11.5px", fontWeight: "600", color: "#991b1b" }}>
                        Full linked offset would incorrectly reverse {formatSignedGBP(permanentFxImpact)} into {nextCol.label}.
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const nextState = {
                            ...offsetModal,
                            offsetMode: "custom",
                            customAmount: String(timingOnlyOffsetVal)
                          };
                          setOffsetModal(nextState);
                          handleRefreshOffsetSuggestedNotes(nextState);
                        }}
                        style={{
                          padding: "4px 9px",
                          borderRadius: "5px",
                          border: "1px solid #f59e0b",
                          background: "#fef3c7",
                          color: "#92400e",
                          fontSize: "11px",
                          fontWeight: "700",
                          cursor: "pointer"
                        }}
                      >
                        Use timing-only offset ({formatGBP(timingOnlyOffsetVal)})
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Next Month Offset Mode Selector */}
              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#334155", marginBottom: "6px" }}>
                  {nextCol.label} offset method
                </label>

                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {/* Option 1: Linked 100% Auto-Reversing Offset */}
                  <label
                    onClick={() => {
                      const nextState = { ...offsetModal, offsetMode: "linked" };
                      setOffsetModal(nextState);
                    }}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "9px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: offsetModal.offsetMode === "linked" ? "1.5px solid #4f46e5" : "1px solid #cbd5e1",
                      background: offsetModal.offsetMode === "linked" ? "#eef2ff" : "#ffffff",
                      cursor: "pointer"
                    }}
                  >
                    <input
                      type="radio"
                      name="offsetMode"
                      checked={offsetModal.offsetMode === "linked"}
                      onChange={() => {
                        const nextState = { ...offsetModal, offsetMode: "linked" };
                        setOffsetModal(nextState);
                      }}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#1e293b" }}>
                          Full linked offset (auto-reversing)
                        </span>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#4338ca" }}>
                          {formatGBP(linkedOffsetVal)}
                        </span>
                      </div>
                      <p style={{ margin: "3px 0 0", fontSize: "11.5px", color: "#475569", lineHeight: "1.4" }}>
                        Automatically reverses the {targetCol.label} adjustment in {nextCol.label}. If {targetCol.label} changes or an unreconciled payment is later matched in Xero/QuickBooks, {nextCol.label} automatically updates.
                        {isAdmin && (
                          <span style={{ marginLeft: "6px", padding: "1px 5px", background: "#e0e7ff", color: "#3730a3", borderRadius: "4px", fontFamily: "monospace", fontSize: "10.5px", fontWeight: "700" }}>
                            =-{targetCol.colLetter}{offsetModal.adjSheetRow}
                          </span>
                        )}
                      </p>
                    </div>
                  </label>

                  {/* Option 2: Partial / Custom Carry-Over Amount */}
                  <div
                    onClick={() => {
                      if (offsetModal.offsetMode !== "custom") {
                        setOffsetModal(prev => prev ? ({ ...prev, offsetMode: "custom" }) : prev);
                      }
                    }}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "9px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: offsetModal.offsetMode === "custom" ? "1.5px solid #4f46e5" : "1px solid #cbd5e1",
                      background: offsetModal.offsetMode === "custom" ? "#eef2ff" : "#ffffff",
                      cursor: "pointer"
                    }}
                  >
                    <input
                      type="radio"
                      name="offsetMode"
                      checked={offsetModal.offsetMode === "custom"}
                      onChange={() => setOffsetModal(prev => prev ? ({ ...prev, offsetMode: "custom" }) : prev)}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#1e293b" }}>
                          Partial or custom carry-over amount
                        </span>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#4338ca" }}>
                          {formatGBP(customOffsetVal)}
                        </span>
                      </div>
                      <p style={{ margin: "3px 0 8px", fontSize: "11.5px", color: "#475569", lineHeight: "1.4" }}>
                        Specify the exact amount deferred into {nextCol.label} (e.g. partial salary, contractor, or cost deferral).
                      </p>

                      {offsetModal.offsetMode === "custom" && (
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }} onClick={e => e.stopPropagation()}>
                          <input
                            type="text"
                            value={offsetModal.customAmount}
                            onChange={e => setOffsetModal(prev => prev ? ({ ...prev, customAmount: e.target.value }) : prev)}
                            placeholder="e.g. -4000"
                            style={{
                              width: "140px",
                              padding: "6px 10px",
                              border: "1px solid #94a3b8",
                              borderRadius: "6px",
                              fontSize: "13px",
                              fontWeight: "600",
                              background: "#ffffff"
                            }}
                          />
                          {offsetModal.hasSettlementVariance && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextState = { ...offsetModal, customAmount: String(timingOnlyOffsetVal) };
                                setOffsetModal(nextState);
                                handleRefreshOffsetSuggestedNotes(nextState);
                              }}
                              style={{
                                padding: "4px 8px",
                                borderRadius: "4px",
                                border: "1px solid #f59e0b",
                                background: "#fffbeb",
                                color: "#92400e",
                                fontSize: "11px",
                                fontWeight: "700",
                                cursor: "pointer"
                              }}
                            >
                              Excl. FX/fees ({formatGBP(timingOnlyOffsetVal)})
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setOffsetModal(prev => prev ? ({ ...prev, customAmount: String(Number(linkedOffsetVal.toFixed(2))) }) : prev)}
                            style={{
                              padding: "4px 8px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            100% ({formatGBP(linkedOffsetVal)})
                          </button>
                          <button
                            type="button"
                            onClick={() => setOffsetModal(prev => prev ? ({ ...prev, customAmount: String(Number((linkedOffsetVal * 0.5).toFixed(2))) }) : prev)}
                            style={{
                              padding: "4px 8px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            50% ({formatGBP(linkedOffsetVal * 0.5)})
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Suggested Notes for Both Months */}
              <div style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px",
                marginBottom: "16px"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                  <span style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a" }}>
                    Suggested notes for {targetCol.label} and {nextCol.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRefreshOffsetSuggestedNotes()}
                    style={{
                      padding: "3px 9px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0284c7",
                      fontSize: "11px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    ↻ Refresh suggested notes
                  </button>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                  {/* Target Month Notes */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "9px" }}>
                    <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#15803d", marginBottom: "6px" }}>
                      {targetCol.label} ({formatGBP(effectiveTargetAdj)})
                    </div>
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#475569", marginBottom: "2px" }}>
                      Internal note
                    </label>
                    <textarea
                      value={offsetModal.targetGeneralNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, targetGeneralNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        marginBottom: "6px"
                      }}
                    />
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#0047AB", marginBottom: "2px" }}>
                      Client-facing Pulse note
                    </label>
                    <textarea
                      value={offsetModal.targetPulseNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, targetPulseNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #93c5fd",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        background: "#f0f7ff"
                      }}
                    />
                  </div>

                  {/* Next Month Notes */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "9px" }}>
                    <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#4338ca", marginBottom: "6px" }}>
                      {nextCol.label} ({formatGBP(activeNextOffsetVal)})
                    </div>
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#475569", marginBottom: "2px" }}>
                      Internal note
                    </label>
                    <textarea
                      value={offsetModal.nextGeneralNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, nextGeneralNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        marginBottom: "6px"
                      }}
                    />
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#0047AB", marginBottom: "2px" }}>
                      Client-facing Pulse note
                    </label>
                    <textarea
                      value={offsetModal.nextPulseNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, nextPulseNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #93c5fd",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        background: "#f0f7ff"
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <div>
                  {offsetModal.hasExistingNextOffset && (
                    <button
                      type="button"
                      onClick={() => handleSaveOffset(true)}
                      disabled={savingOffset}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #fecaca",
                        background: "#fef2f2",
                        color: "#b91c1c",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: savingOffset ? "default" : "pointer"
                      }}
                    >
                      Clear {nextShortLabel} offset
                    </button>
                  )}
                </div>

                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => setOffsetModal(null)}
                    disabled={savingOffset}
                    style={{
                      padding: "6px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#475569",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSaveOffset(false)}
                    disabled={savingOffset}
                    style={{
                      padding: "6px 18px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#4f46e5",
                      color: "#ffffff",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: savingOffset ? "default" : "pointer",
                      opacity: savingOffset ? 0.7 : 1,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {savingOffset ? <><Spinner size={12} color="#fff" /> Saving...</> : `Apply ${nextShortLabel} offset & notes`}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* EoM task complete warning modal when unmapped accounting categories are held */}
      {showEomCompleteWarnModal && linkedTask && onTaskMarkedDone && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: "16px",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              maxWidth: "480px",
              width: "100%",
              padding: "20px 22px",
              boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
              border: "1px solid #f59e0b",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "16px", fontWeight: "700", color: "#92400e" }}>
              Unmapped accounting {quarantinedCategories.length === 1 ? "category" : "categories"} still held
            </h3>
            <p style={{ margin: "0 0 12px 0", fontSize: "13px", lineHeight: "1.5", color: "#334155" }}>
              {quarantinedCategories.length === 1
                ? "1 accounting category is still awaiting mapping and its costs are excluded from P&L actuals:"
                : `${quarantinedCategories.length} accounting categories are still awaiting mapping and their costs are excluded from P&L actuals:`}
            </p>
            <ul style={{ margin: "0 0 16px 0", paddingLeft: "18px", fontSize: "12.5px", color: "#1e293b", maxHeight: "180px", overflowY: "auto" }}>
              {quarantinedCategories.map((cat) => (
                <li key={cat.categoryName} style={{ marginBottom: "4px" }}>
                  <strong>{cat.cleanName || cat.categoryName}</strong>
                  {cat.hasTargetMonthAmount
                    ? ` — ${formatGBP(cat.targetMonthAmount)} held in ${reconData?.targetMonthLabel || "this month"}`
                    : (cat.monthlyAmounts?.length > 0
                      ? ` — held in other months`
                      : "")}
                </li>
              ))}
            </ul>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => {
                  setShowEomCompleteWarnModal(false);
                  const el = typeof document !== "undefined" ? document.getElementById("cashflow-unmapped-categories-banner") : null;
                  el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #d97706",
                  background: "#fffbeb",
                  color: "#92400e",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Go back and map categories
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowEomCompleteWarnModal(false);
                  onTaskMarkedDone(selectedClient, linkedTask.taskId);
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0f172a",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Mark EoM task complete anyway
              </button>
            </div>
          </div>
        </div>
      )}
      {transferSplitModal && (() => {
        const m = transferSplitModal;
        const split = computeSplitTaxTransferAllocation({
          transferActual: m.transferActual,
          corpCurrentTotal: m.corpBaseVal,
          vatCurrentTotal: m.vatBaseVal,
          mode: m.mode,
          customCorpActual: m.customCorpActual,
          customVatActual: m.customVatActual,
        });
        const corpCarry = m.corpCarryOverOverride !== "" && Number.isFinite(Number(m.corpCarryOverOverride))
          ? Number(m.corpCarryOverOverride)
          : split.corpSuggestedCarryOver;
        const vatCarry = m.vatCarryOverOverride !== "" && Number.isFinite(Number(m.vatCarryOverOverride))
          ? Number(m.vatCarryOverOverride)
          : split.vatSuggestedCarryOver;
        const tLbl = m.targetCol?.label || "Target month";
        const nLbl = nextCol?.label || "Next month";
        const setMode = (nextMode) => {
          const ns = computeSplitTaxTransferAllocation({
            transferActual: m.transferActual,
            corpCurrentTotal: m.corpBaseVal,
            vatCurrentTotal: m.vatBaseVal,
            mode: nextMode,
          });
          setTransferSplitModal((prev) => prev ? ({
            ...prev,
            mode: nextMode,
            customCorpActual: String(ns.corpActual),
            customVatActual: String(ns.vatActual),
            corpCarryOverOverride: "",
            vatCarryOverOverride: "",
            ...(nextMode === "missed" ? {
              deferToNextMonth: Boolean(nextCol),
              corpTargetNote: `${tLbl} corporation tax transfer not made.`,
              vatTargetNote: `${tLbl} VAT transfer not made.`,
              corpNextNote: `Make-up transfer for ${tLbl} corporation tax.`,
              vatNextNote: `Make-up transfer for ${tLbl} VAT.`,
            } : {}),
          }) : prev);
        };
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Split tax transfer reconciliation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !savingTransferSplit) setTransferSplitModal(null);
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 10020,
              background: "rgba(15, 23, 42, 0.5)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
            }}
          >
            <div style={{ width: "100%", maxWidth: "660px", maxHeight: "90vh", overflowY: "auto", background: "#ffffff", borderRadius: "12px", boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)", border: "1px solid #cbd5e1" }}>
              <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>Split tax transfer reconciliation — {tLbl}</div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
                    Allocate the combined bank transfer across corporation tax and VAT separately.
                  </div>
                </div>
                <button type="button" onClick={() => !savingTransferSplit && setTransferSplitModal(null)} style={{ border: "none", background: "transparent", fontSize: "18px", color: "#64748b", cursor: "pointer" }}>×</button>
              </div>
              <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "14px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "8px", fontSize: "12px" }}>
                  <div style={{ padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                    <div style={{ color: "#64748b", fontSize: "11px" }}>Corp tax forecast</div>
                    <div style={{ fontWeight: 700, color: "#0f172a" }}>{formatGBP(m.corpBaseVal)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                    <div style={{ color: "#64748b", fontSize: "11px" }}>VAT forecast</div>
                    <div style={{ fontWeight: 700, color: "#0f172a" }}>{formatGBP(m.vatBaseVal)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px" }}>
                    <div style={{ color: "#1d4ed8", fontSize: "11px" }}>Bank transfer actual</div>
                    <div style={{ fontWeight: 700, color: "#1e3a8a" }}>{formatGBP(m.transferActual)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#ecfdf5" : "#fef2f2", border: `1px solid ${Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#a7f3d0" : "#fecaca"}`, borderRadius: "8px" }}>
                    <div style={{ color: "#475569", fontSize: "11px" }}>Total variance</div>
                    <div style={{ fontWeight: 700, color: Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#047857" : "#b91c1c" }}>{formatGBP(m.transferActual - split.combinedModelled)}</div>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Allocation method</div>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    {[
                      { id: "missed", label: "Missed transfer (£0 paid — defer both)" },
                      { id: "corp_first", label: "Match corporation tax first, remainder to VAT" },
                      { id: "proportional", label: "Proportional split" },
                      { id: "custom", label: "Custom split" },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setMode(opt.id)}
                        style={{
                          padding: "6px 10px",
                          fontSize: "11.5px",
                          fontWeight: m.mode === opt.id ? 700 : 500,
                          borderRadius: "6px",
                          border: m.mode === opt.id ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                          background: m.mode === opt.id ? "#eff6ff" : "#ffffff",
                          color: m.mode === opt.id ? "#0047AB" : "#334155",
                          cursor: "pointer",
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                  <div style={{ padding: "10px 12px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc" }}>
                    <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>Corporation tax</div>
                    <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Allocated actual</label>
                    <input
                      type="number"
                      step="0.01"
                      disabled={m.mode !== "custom"}
                      value={m.mode === "custom" ? m.customCorpActual : String(split.corpActual)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const n = parseFloat(raw);
                        setTransferSplitModal((prev) => prev ? ({
                          ...prev,
                          customCorpActual: raw,
                          customVatActual: Number.isFinite(n) ? String(Math.round((prev.transferActual - n) * 100) / 100) : prev.customVatActual,
                        }) : prev);
                      }}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: m.mode === "custom" ? "#ffffff" : "#f1f5f9" }}
                    />
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "6px" }}>
                      {tLbl} offset: <strong style={{ color: "#0f172a" }}>{formatGBP(split.corpVarianceDelta)}</strong>
                    </div>
                    {m.deferToNextMonth && nextCol && (
                      <div style={{ marginTop: "6px" }}>
                        <label style={{ display: "block", fontSize: "11px", color: "#4338ca", marginBottom: "2px" }}>{nLbl} make-up offset</label>
                        <input
                          type="number"
                          step="0.01"
                          value={m.corpCarryOverOverride !== "" ? m.corpCarryOverOverride : String(split.corpSuggestedCarryOver)}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpCarryOverOverride: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "12px", background: "#eef2ff" }}
                        />
                      </div>
                    )}
                  </div>

                  <div style={{ padding: "10px 12px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc" }}>
                    <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>VAT</div>
                    <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Allocated actual</label>
                    <input
                      type="number"
                      step="0.01"
                      disabled={m.mode !== "custom"}
                      value={m.mode === "custom" ? m.customVatActual : String(split.vatActual)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const n = parseFloat(raw);
                        setTransferSplitModal((prev) => prev ? ({
                          ...prev,
                          customVatActual: raw,
                          customCorpActual: Number.isFinite(n) ? String(Math.round((prev.transferActual - n) * 100) / 100) : prev.customCorpActual,
                        }) : prev);
                      }}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: m.mode === "custom" ? "#ffffff" : "#f1f5f9" }}
                    />
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "6px" }}>
                      {tLbl} offset: <strong style={{ color: "#0f172a" }}>{formatGBP(split.vatVarianceDelta)}</strong>
                    </div>
                    {m.deferToNextMonth && nextCol && (
                      <div style={{ marginTop: "6px" }}>
                        <label style={{ display: "block", fontSize: "11px", color: "#4338ca", marginBottom: "2px" }}>{nLbl} make-up offset</label>
                        <input
                          type="number"
                          step="0.01"
                          value={m.vatCarryOverOverride !== "" ? m.vatCarryOverOverride : String(split.vatSuggestedCarryOver)}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatCarryOverOverride: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "12px", background: "#eef2ff" }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {nextCol && (
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(m.deferToNextMonth)}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, deferToNextMonth: e.target.checked }) : prev)}
                    />
                    <span>Carry differences over to {nLbl} as separate VAT and corporation tax offsets</span>
                  </label>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", fontSize: "11.5px" }}>
                  <div>
                    <label style={{ display: "block", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>Corporation tax note ({tLbl})</label>
                    <input
                      type="text"
                      value={m.corpTargetNote}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpTargetNote: e.target.value }) : prev)}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "11.5px" }}
                    />
                  </div>
                  <div>
                    <label style={{ display: "block", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>VAT note ({tLbl})</label>
                    <input
                      type="text"
                      value={m.vatTargetNote}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatTargetNote: e.target.value }) : prev)}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "11.5px" }}
                    />
                  </div>
                  {m.deferToNextMonth && nextCol && (
                    <>
                      <div>
                        <label style={{ display: "block", fontWeight: 600, color: "#4338ca", marginBottom: "3px" }}>Corporation tax make-up note ({nLbl})</label>
                        <input
                          type="text"
                          value={m.corpNextNote}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpNextNote: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "11.5px" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontWeight: 600, color: "#4338ca", marginBottom: "3px" }}>VAT make-up note ({nLbl})</label>
                        <input
                          type="text"
                          value={m.vatNextNote}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatNextNote: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "11.5px" }}
                        />
                      </div>
                    </>
                  )}
                </div>

                {Math.abs(split.unallocatedDiff) >= 0.01 && (
                  <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", fontSize: "12px", color: "#92400e" }}>
                    Warning: allocated actuals differ from bank transfer total by {formatGBP(split.unallocatedDiff)}.
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                    {m.deferToNextMonth && nextCol
                      ? `${nLbl} carry-overs: Corp tax ${formatGBP(corpCarry)} · VAT ${formatGBP(vatCarry)}`
                      : `Allocated total: ${formatGBP(split.allocatedTotal)}`}
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      disabled={savingTransferSplit}
                      onClick={() => setTransferSplitModal(null)}
                      style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={savingTransferSplit}
                      onClick={handleSaveSplitTransferRecon}
                      style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: savingTransferSplit ? "wait" : "pointer" }}
                    >
                      {savingTransferSplit ? "Applying..." : m.deferToNextMonth && nextCol ? "Apply split & defer" : "Apply split reconciliation"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      <BankReconDetailModal
        isOpen={bankReconModalOpen}
        onClose={() => setBankReconModalOpen(false)}
        clientName={selectedClient}
        monthKey={reconTargetMonthKey}
        result={bankReconStatus}
        loading={bankReconLoading}
        onRefresh={() => loadBankReconStatus({ forceRefresh: true })}
      />
      <CashForecastAccuracyDrawer
        isOpen={forecastAccuracyOpen}
        onClose={() => setForecastAccuracyOpen(false)}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        periodYm={reconData?.targetMonthKey || reconTargetMonthKey || ""}
        periodLabel={reconData?.targetMonthLabel || ""}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
      />
    </div>
  );
}
