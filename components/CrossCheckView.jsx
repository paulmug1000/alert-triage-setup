import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import HelpTooltip from "./HelpTooltip";
import DeferredSearchInput from "./DeferredSearchInput";
import { useModalScrollLock } from "../hooks/useModalScrollLock";
import { useModalEscape } from "../hooks/useModalEscape";
import { formatAccountingToolDisplay, formatJobEndDateDisplay } from "../utils/helpers";
import { toast, dismissToast } from "../utils/toastManager";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";

const REASON_TAGS = [
  "FX / rounding",
  "Coded to director loan account",
  "Manual journal timing",
  "Opening balance adjustment",
  "Agreed accounting treatment",
  "Other",
];

function fmtMoney(val, symbol = "£", thousandsSeparator) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const sep = thousandsSeparator || (symbol === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  const n = Number(val);
  const abs = Math.abs(n).toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "-" : ""}${symbol}${abs}`;
}

function fmtTimestamp(iso) {
  if (!iso) return "Never";
  const dt = new Date(iso);
  if (isNaN(dt.getTime())) return "Unknown";
  return dt.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StatusBadge({ status }) {
  const cfg = {
    aligned: { label: "Aligned", bg: "#ecfdf5", color: "#047857", border: "#a7f3d0" },
    signed_off: { label: "Signed off", bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" },
    needs_attention: { label: "Needs attention", bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
    unexplained_variance: { label: "Variance", bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
    drifted_since_signoff: { label: "Drifted", bg: "#fff7ed", color: "#c2410c", border: "#fed7aa" },
    explained_timing: { label: "Timing", bg: "#f1f5f9", color: "#334155", border: "#cbd5e1" },
    awaiting_invoice: { label: "Awaiting invoice", bg: "#fffbeb", color: "#b45309", border: "#fde68a" },
    missing_data: { label: "Missing P&L", bg: "#f8fafc", color: "#64748b", border: "#e2e8f0" },
    no_accounting_tool: { label: "No accounting link", bg: "#f8fafc", color: "#64748b", border: "#e2e8f0" },
    error: { label: "Error", bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
  }[status] || { label: status || "Unknown", bg: "#f8fafc", color: "#475569", border: "#e2e8f0" };

  return (
    <span
      style={{
        display: "inline-block",
        padding: "2px 8px",
        fontSize: "11px",
        fontWeight: 600,
        borderRadius: "999px",
        background: cfg.bg,
        color: cfg.color,
        border: `1px solid ${cfg.border}`,
        whiteSpace: "nowrap",
      }}
    >
      {cfg.label}
    </span>
  );
}

const CELL_STYLES = {
  aligned: { bg: "#f0fdf4", color: "#166534", border: "#bbf7d0" },
  signed_off: { bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" },
  drifted_since_signoff: { bg: "#fff7ed", color: "#c2410c", border: "#fdba74" },
  unexplained_variance: { bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
  explained_timing: { bg: "#f8fafc", color: "#334155", border: "#e2e8f0" },
  awaiting_invoice: { bg: "#fffbeb", color: "#b45309", border: "#fde68a" },
  info: { bg: "#ffffff", color: "#1e293b", border: "#e2e8f0" },
  missing: { bg: "#f8fafc", color: "#94a3b8", border: "#e2e8f0" },
  missing_bs: { bg: "#f8fafc", color: "#94a3b8", border: "#e2e8f0" },
  missing_pulse: { bg: "#fffbeb", color: "#92400e", border: "#fde68a" },
};

export default function CrossCheckView({
  isAdmin = false,
  allClients = [],
  managedClient = null,
  initialClientName = "",
  initialMonthYm = "",
  onSelectClient,
  onSelectMonth,
}) {
  useModalScrollLock();

  const resolvedManagedName = managedClient?.clientName || "";
  const [selectedClientName, setSelectedClientName] = useState(
    () => resolvedManagedName || initialClientName || ""
  );
  const [highlightedMonth, setHighlightedMonth] = useState(initialMonthYm || "");
  const [includeYear0, setIncludeYear0] = useState(false);

  // Fleet state
  const [fleetData, setFleetData] = useState(null);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetRefreshing, setFleetRefreshing] = useState(false);
  const [fleetRefreshSummary, setFleetRefreshSummary] = useState(null);
  const [fleetFilter, setFleetFilter] = useState("all");
  const [fleetSearch, setFleetSearch] = useState("");

  // Client detail state
  const [clientData, setClientData] = useState(null);
  const [clientLoading, setClientLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const setStatusBanner = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("cross-check-status");
      return;
    }
    const t = next.type === "warning" ? "warning" : next.type === "error" ? "error" : "success";
    toast[t](next.text, { id: "cross-check-status" });
  }, []);
  const [showFullBridge, setShowFullBridge] = useState(false);
  const [showStructuralFooter, setShowStructuralFooter] = useState(false);

  // Drill-down, Sign-off, Live Revenue Inspection & Reclassification modal
  const [activeDrill, setActiveDrill] = useState(null);
  const [revInspect, setRevInspect] = useState({ loading: false, periodYm: "", data: null, error: "" });
  const revInspectSeqRef = useRef(0);
  const [signoffReason, setSignoffReason] = useState(REASON_TAGS[0]);
  const [signoffNote, setSignoffNote] = useState("");
  const [savingSignoff, setSavingSignoff] = useState(false);

  // Period filter (Item 7: All closed, Current FY, Last 12 months, Prior FY, Custom)
  const [periodPreset, setPeriodPreset] = useState("all");
  const [fromYm, setFromYm] = useState("");
  const [toYm, setToYm] = useState("");

  // Per-month non-operating staff reclassification (Item 6.3 Option A)
  const [reclassAmount, setReclassAmount] = useState("");
  const [reclassLabel, setReclassLabel] = useState("Director lump-sum pension (non-operating)");
  const [reclassNote, setReclassNote] = useState("");
  const [savingReclass, setSavingReclass] = useState(false);
  const [applyingEaSync, setApplyingEaSync] = useState(false);

  const drillBaselineSignoff =
    activeDrill?.kind === "job_lifetime" ? activeDrill?.jobIssue?.signoff : activeDrill?.cell?.signoff;
  const drillBaselineReclass =
    activeDrill?.kind === "cell" ? activeDrill?.drilldown?.staffDetail?.staffNonOpReclassification : null;
  const hasUnsavedDrillChanges = Boolean(
    activeDrill &&
      (signoffReason !== (drillBaselineSignoff?.reason_tag || REASON_TAGS[0]) ||
        signoffNote !== (drillBaselineSignoff?.note_text || "") ||
        (activeDrill.kind === "cell" &&
          (reclassAmount !== (drillBaselineReclass ? String(drillBaselineReclass.amount) : "") ||
            reclassLabel !== (drillBaselineReclass?.label || "Director lump-sum pension (non-operating)") ||
            reclassNote !== (drillBaselineReclass?.note || ""))))
  );

  useModalEscape(Boolean(activeDrill), () => setActiveDrill(null), {
    isSaving: Boolean(savingSignoff || savingReclass || applyingEaSync),
    hasUnsavedChanges: hasUnsavedDrillChanges,
  });

  useEffect(() => {
    if (resolvedManagedName && resolvedManagedName !== selectedClientName) {
      setSelectedClientName(resolvedManagedName);
    }
  }, [resolvedManagedName, selectedClientName]);

  useEffect(() => {
    if (initialClientName && !resolvedManagedName && initialClientName !== selectedClientName) {
      setSelectedClientName(initialClientName);
    }
  }, [initialClientName, resolvedManagedName, selectedClientName]);

  useEffect(() => {
    if (initialMonthYm !== undefined && initialMonthYm !== highlightedMonth) {
      setHighlightedMonth(initialMonthYm || "");
    }
  }, [initialMonthYm, highlightedMonth]);

  const prevCrossCheckClientRef = useRef(selectedClientName);
  useEffect(() => {
    if (prevCrossCheckClientRef.current === selectedClientName) return;
    prevCrossCheckClientRef.current = selectedClientName;
    setPeriodPreset("all");
    setFromYm("");
    setToYm("");
    setIncludeYear0(false);
    setShowFullBridge(false);
    setShowStructuralFooter(false);
    setActiveDrill(null);
    setStatusBanner(null);
    setFleetSearch("");
    setFleetFilter("all");
  }, [selectedClientName, setStatusBanner]);

  const selectedClientObj = useMemo(() => {
    if (!selectedClientName) return null;
    const low = selectedClientName.trim().toLowerCase();
    return (
      (allClients || []).find(
        (c) => String(c?.clientName || "").trim().toLowerCase() === low
      ) || null
    );
  }, [allClients, selectedClientName]);

  const crossCheckReqSeqRef = useRef(0);
  const crossCheckAbortRef = useRef(null);
  const activeCrossCheckClientRef = useRef(selectedClientName);
  activeCrossCheckClientRef.current = selectedClientName;

  useEffect(() => () => {
    if (crossCheckAbortRef.current) {
      crossCheckAbortRef.current.abort();
      crossCheckAbortRef.current = null;
    }
  }, []);

  const loadFleet = useCallback(async () => {
    if (!isAdmin) return;
    const seq = ++crossCheckReqSeqRef.current;
    if (crossCheckAbortRef.current) crossCheckAbortRef.current.abort();
    const controller = new AbortController();
    crossCheckAbortRef.current = controller;
    setFleetLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/pma/cross-check?mode=fleet", { signal: controller.signal });
      const json = await res.json();
      if (crossCheckReqSeqRef.current !== seq) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to load fleet cross-check summary.");
      }
      setFleetData(json);
    } catch (err) {
      if (err?.name === "AbortError" || crossCheckReqSeqRef.current !== seq) return;
      setErrorMsg(err?.message || "Failed to load fleet cross-check summary.");
    } finally {
      if (crossCheckReqSeqRef.current === seq) setFleetLoading(false);
    }
  }, [isAdmin]);

  const handleRefreshFleetMissing = async () => {
    if (!isAdmin || fleetRefreshing || fleetLoading) return;
    setFleetRefreshing(true);
    setFleetRefreshSummary(null);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh_fleet_missing", onlyActive: true }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to refresh missing fleet data.");
      }
      setFleetData(json);
      setFleetRefreshSummary(json.refreshSummary || null);
    } catch (err) {
      toast.error(err?.message || "Failed to refresh missing fleet data.", { id: "cross-check-error" });
    } finally {
      setFleetRefreshing(false);
    }
  };

  const loadClientCrossCheck = useCallback(
    async (cObj, cName, y0Flag) => {
      if (!isAdmin) return;
      const cid = cObj?.clientId || "";
      const cname = cObj?.clientName || cName || "";
      if (!cid && !cname) return;

      const seq = ++crossCheckReqSeqRef.current;
      if (crossCheckAbortRef.current) crossCheckAbortRef.current.abort();
      const controller = new AbortController();
      crossCheckAbortRef.current = controller;
      setClientLoading(true);
      setErrorMsg("");
      try {
        const params = new URLSearchParams();
        if (cid) params.set("clientId", cid);
        else params.set("clientName", cname);
        if (y0Flag) params.set("includeYear0", "1");

        const res = await fetch(`/api/pma/cross-check?${params.toString()}`, { signal: controller.signal });
        const json = await res.json();
        if (crossCheckReqSeqRef.current !== seq) return;
        if (!res.ok || !json.success) {
          throw new Error(json.error || "Failed to evaluate cross-check.");
        }
        setClientData(json);
      } catch (err) {
        if (err?.name === "AbortError" || crossCheckReqSeqRef.current !== seq) return;
        setErrorMsg(err?.message || "Failed to evaluate cross-check.");
      } finally {
        if (crossCheckReqSeqRef.current === seq) setClientLoading(false);
      }
    },
    [isAdmin]
  );

  useEffect(() => {
    if (!isAdmin) return;
    if (selectedClientName) {
      loadClientCrossCheck(selectedClientObj, selectedClientName, includeYear0);
    } else {
      loadFleet();
    }
  }, [isAdmin, selectedClientName, selectedClientObj, includeYear0, loadClientCrossCheck, loadFleet]);

  const handleChooseClient = (name, monthYm = "") => {
    crossCheckReqSeqRef.current += 1;
    if (crossCheckAbortRef.current) {
      crossCheckAbortRef.current.abort();
      crossCheckAbortRef.current = null;
    }
    setSelectedClientName(name || "");
    setHighlightedMonth(monthYm || "");
    setClientData(null);
    setStatusBanner(null);
    setErrorMsg("");
    dismissToast("cross-check-error");
    setPeriodPreset("all");
    setFromYm("");
    setToYm("");
    onSelectClient?.(name || "");
    onSelectMonth?.(monthYm || "");
  };

  const handleRefreshAccounting = async () => {
    if (!clientData?.clientId || refreshing) return;
    const targetClientId = clientData.clientId;
    const targetClientName = selectedClientName;
    setRefreshing(true);
    setStatusBanner(null);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "refresh_accounting",
          clientId: targetClientId,
          includeYear0,
        }),
      });
      const json = await res.json();
      if (activeCrossCheckClientRef.current !== targetClientName) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to refresh accounting data.");
      }
      setClientData(json);
      const warnList = Array.isArray(json.warnings) ? json.warnings : [];
      const histCount = json.refreshSummary?.historicalPlMonthsFetched || 0;
      setStatusBanner({
        type: warnList.length > 0 ? "warning" : "success",
        text:
          warnList.length > 0
            ? `Refreshed with warnings: ${warnList.join("; ")}`
            : `Refreshed P&L${histCount > 0 ? ` (+${histCount} historical month${histCount === 1 ? "" : "s"})` : ""} and ${json.refreshSummary?.bsSnapshotsCount || 0} Balance Sheet month-ends from ${json.accountingTool}.`,
      });
    } catch (err) {
      toast.error(err?.message || "Failed to refresh accounting data.", { id: "cross-check-error" });
    } finally {
      setRefreshing(false);
    }
  };

  const loadLiveRevenueEntries = async (periodYm) => {
    if (!clientData?.clientId || !periodYm) return;
    const reqSeq = ++revInspectSeqRef.current;
    setRevInspect({ loading: true, periodYm, data: null, error: "" });
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "inspect_revenue_entries",
          clientId: clientData.clientId,
          periodYm,
        }),
      });
      const json = await res.json();
      if (revInspectSeqRef.current !== reqSeq) return;
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to inspect live accounting entries.");
      }
      setRevInspect({ loading: false, periodYm, data: json, error: "" });
    } catch (err) {
      if (revInspectSeqRef.current !== reqSeq) return;
      setRevInspect({
        loading: false,
        periodYm,
        data: null,
        error: err?.message || "Failed to inspect live accounting entries.",
      });
    }
  };

  const openCellDrill = (rowDef, monthObj) => {
    const cell = monthObj.cells?.[rowDef.key];
    if (!cell) return;
    const drilldown = clientData?.drilldownsByYm?.[monthObj.ym] || null;
    const existingReclass = drilldown?.staffDetail?.staffNonOpReclassification || null;
    setActiveDrill({
      kind: "cell",
      rowDef,
      monthObj,
      cell,
      drilldown,
    });
    revInspectSeqRef.current += 1;
    setRevInspect({ loading: false, periodYm: "", data: null, error: "" });
    setSignoffReason(cell.signoff?.reason_tag || REASON_TAGS[0]);
    setSignoffNote(cell.signoff?.note_text || "");
    setReclassAmount(existingReclass ? String(existingReclass.amount) : "");
    setReclassLabel(existingReclass?.label || "Director lump-sum pension (non-operating)");
    setReclassNote(existingReclass?.note || "");
    if (
      rowDef.key === "invoiced_vs_acct_revenue" &&
      Math.abs(Number(drilldown?.invoicedRevenueDetail?.nonInvoicePlRevenue || 0)) > 1
    ) {
      loadLiveRevenueEntries(monthObj.ym);
    }
  };

  const refreshOpenDrillAfterPost = (json) => {
    setClientData(json);
    if (activeDrill?.kind === "cell") {
      const updatedMonth = (json.months || []).find((m) => m.ym === activeDrill.monthObj?.ym);
      const updatedCell = updatedMonth?.cells?.[activeDrill.rowDef?.key];
      if (updatedMonth && updatedCell) {
        const updatedDrill = json.drilldownsByYm?.[updatedMonth.ym] || null;
        const existingReclass = updatedDrill?.staffDetail?.staffNonOpReclassification || null;
        setActiveDrill({
          kind: "cell",
          rowDef: activeDrill.rowDef,
          monthObj: updatedMonth,
          cell: updatedCell,
          drilldown: updatedDrill,
        });
        setReclassAmount(existingReclass ? String(existingReclass.amount) : "");
        setReclassLabel(existingReclass?.label || "Director lump-sum pension (non-operating)");
        setReclassNote(existingReclass?.note || "");
        return;
      }
    }
    setActiveDrill(null);
  };

  const handleSaveReclassification = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    if (!activeDrill || activeDrill.kind !== "cell" || !clientData?.clientId || savingReclass) return;
    const numAmt = Number(reclassAmount);
    if (!Number.isFinite(numAmt) || numAmt <= 0) {
      setErrorMsg("Please enter a positive amount to move to non-operating.");
      return;
    }
    setSavingReclass(true);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_reclassification",
          clientId: clientData.clientId,
          includeYear0,
          periodYm: activeDrill.monthObj.ym,
          amount: numAmt,
          label: reclassLabel,
          noteText: reclassNote,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save non-operating reclassification.");
      }
      refreshOpenDrillAfterPost(json);
      setStatusBanner({
        type: "success",
        text: `Moved ${fmtMoney(numAmt, currency)} from PAYE payroll to non-operating expenses for ${activeDrill.monthObj.label}.`,
      });
    } catch (err) {
      toast.error(err?.message || "Failed to save non-operating reclassification.", { id: "cross-check-error" });
    } finally {
      setSavingReclass(false);
    }
  };

  const handleClearReclassification = async () => {
    if (!activeDrill || activeDrill.kind !== "cell" || !clientData?.clientId || savingReclass) return;
    setSavingReclass(true);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_reclassification",
          clientId: clientData.clientId,
          includeYear0,
          periodYm: activeDrill.monthObj.ym,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to remove reclassification.");
      }
      refreshOpenDrillAfterPost(json);
      setStatusBanner({ type: "success", text: `Removed non-operating reclassification for ${activeDrill.monthObj.label}.` });
    } catch (err) {
      toast.error(err?.message || "Failed to remove reclassification.", { id: "cross-check-error" });
    } finally {
      setSavingReclass(false);
    }
  };

  const handleApplyEaActual = async (amount, { clear = false } = {}) => {
    if (!activeDrill || activeDrill.kind !== "cell" || !clientData?.clientId || applyingEaSync) return;
    setApplyingEaSync(true);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_ea_actual",
          clientId: clientData.clientId,
          includeYear0,
          periodYm: activeDrill.monthObj.ym,
          amount: Number(amount),
          clear: Boolean(clear),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to update actual Employment Allowance.");
      }
      refreshOpenDrillAfterPost(json);
      setStatusBanner({
        type: "success",
        text: clear
          ? `Reverted Employment Allowance to modelled calculation for ${activeDrill.monthObj.label}.`
          : `Applied actual Employment Allowance (${fmtMoney(Number(amount), currency)}) for ${activeDrill.monthObj.label}.`,
      });
    } catch (err) {
      toast.error(err?.message || "Failed to update actual Employment Allowance.", { id: "cross-check-error" });
    } finally {
      setApplyingEaSync(false);
    }
  };

  const openJobDrill = (jobIssue) => {
    setActiveDrill({
      kind: "job_lifetime",
      jobIssue,
    });
    setSignoffReason(jobIssue.signoff?.reason_tag || REASON_TAGS[0]);
    setSignoffNote(jobIssue.signoff?.note_text || "");
  };

  const handleSaveSignoff = async () => {
    if (!activeDrill || !clientData?.clientId || savingSignoff) return;
    setSavingSignoff(true);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const payload =
        activeDrill.kind === "job_lifetime"
          ? {
              action: "save_signoff",
              clientId: clientData.clientId,
              includeYear0,
              periodYm: "LIFETIME",
              checkDomain: "job_lifetime",
              itemKey: activeDrill.jobIssue.itemKey,
              pulseAmount: activeDrill.jobIssue.lifetimeRecognised,
              accountingAmount: activeDrill.jobIssue.lifetimeInvoicedFee,
              reasonTag: signoffReason,
              noteText: signoffNote,
            }
          : {
              action: "save_signoff",
              clientId: clientData.clientId,
              includeYear0,
              periodYm: activeDrill.monthObj.ym,
              checkDomain: activeDrill.rowDef.domain,
              itemKey: activeDrill.rowDef.key,
              pulseAmount: activeDrill.cell.pulseAmount ?? 0,
              accountingAmount: activeDrill.cell.accountingAmount ?? 0,
              reasonTag: signoffReason,
              noteText: signoffNote,
            };

      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save sign-off.");
      }
      setClientData(json);
      setActiveDrill(null);
      setStatusBanner({ type: "success", text: "Variance sign-off saved." });
    } catch (err) {
      toast.error(err?.message || "Failed to save sign-off.", { id: "cross-check-error" });
    } finally {
      setSavingSignoff(false);
    }
  };

  const handleClearSignoff = async () => {
    if (!activeDrill || !clientData?.clientId || savingSignoff) return;
    setSavingSignoff(true);
    setErrorMsg("");
    dismissToast("cross-check-error");
    try {
      const payload =
        activeDrill.kind === "job_lifetime"
          ? {
              action: "clear_signoff",
              clientId: clientData.clientId,
              includeYear0,
              periodYm: "LIFETIME",
              checkDomain: "job_lifetime",
              itemKey: activeDrill.jobIssue.itemKey,
            }
          : {
              action: "clear_signoff",
              clientId: clientData.clientId,
              includeYear0,
              periodYm: activeDrill.monthObj.ym,
              checkDomain: activeDrill.rowDef.domain,
              itemKey: activeDrill.rowDef.key,
            };

      const res = await fetch("/api/pma/cross-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to remove sign-off.");
      }
      setClientData(json);
      setActiveDrill(null);
      setStatusBanner({ type: "success", text: "Sign-off removed." });
    } catch (err) {
      toast.error(err?.message || "Failed to remove sign-off.", { id: "cross-check-error" });
    } finally {
      setSavingSignoff(false);
    }
  };

  const filteredFleetClients = useMemo(() => {
    const list = fleetData?.clients || [];
    const parsedSearch = compileSearchQuery(fleetSearch);
    return list.filter((c) => {
      if (!parsedSearch.isEmpty && !matchesCompiledSearchQuery(c.clientName || "", parsedSearch)) return false;
      if (fleetFilter === "needs_attention") return c.status === "needs_attention";
      if (fleetFilter === "aligned") return c.status === "aligned";
      if (fleetFilter === "signed_off") return c.status === "signed_off";
      return true;
    });
  }, [fleetData, fleetFilter, fleetSearch]);

  if (!isAdmin) {
    return (
      <div className="pma-page-container">
        <div style={{ padding: "24px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b" }}>
          System administrator access is required to view accounting cross-checks.
        </div>
      </div>
    );
  }

  const currency = clientData?.currencySymbol || "£";

  const BRIDGE_DETAIL_ROWS = [
    { key: "acct_net_profit", domain: "profit_bridge", label: "Accounting net profit (P&L)", displayMode: "accounting", help: "Net profit reported on Xero / QuickBooks P&L." },
    { key: "structural_exclusions", domain: "profit_bridge", label: "Add back: corp tax, depreciation & non-op", displayMode: "accounting", help: "Items handled separately from Pulse operating profit." },
    { key: "acct_adjusted_op_profit", domain: "profit_bridge", label: "Accounting operating profit (adjusted)", displayMode: "accounting", help: "Accounting revenue minus direct costs, staff costs, and overheads." },
    { key: "rev_phasing_bridge", domain: "profit_bridge", label: "Revenue phasing shift (recognised − invoiced)", displayMode: "pulse", help: "Positive = accrued/unbilled delivery; negative = deferred advance billing." },
    { key: "cos_phasing_bridge", domain: "profit_bridge", label: "Direct cost phasing shift (billed − recognised)", displayMode: "pulse", help: "Difference between supplier bill date and Pulse delivery month." },
    { key: "subcontractor_phasing_bridge", domain: "profit_bridge", label: "Subcontractor phasing shift (billed − delivery)", displayMode: "pulse", help: "Difference between accounting subcontractor bills and Pulse delivery-month freelancer / job direct costs." },
    { key: "recon_pl_adjustments", domain: "profit_bridge", label: "Month-end recon P&L adjustments", displayMode: "pulse", help: "Net manual P&L adjustments from Cashflow recon." },
    { key: "pulse_structural_deductions", domain: "profit_bridge", label: "Less: Pulse dividends-as-salary & depreciation", displayMode: "pulse", help: "Intentional Pulse P&L deductions not in accounting operating profit (dividends in lieu of salary, scheduled Outgoings depreciation, making up CoS)." },
    { key: "expected_pulse_op_profit", domain: "profit_bridge", label: "Expected Pulse operating profit", displayMode: "accounting", help: "Bridged operating profit expected in Pulse." },
    { key: "actual_pulse_op_profit", domain: "profit_bridge", label: "Actual Pulse operating profit", displayMode: "pulse", help: "Pulse Dashboard operating profit." },
  ];

  const MATRIX_SECTIONS = [
    {
      title: "Operating profit & P&L checks",
      subtitle: "Headline profit difference followed directly by the P&L lines that cause it.",
      rows: [
        { key: "operating_profit_residual", domain: "profit_bridge", label: "Operating profit missing from Pulse", displayMode: "variance", bold: true, hasBridgeToggle: true, help: `Expected minus actual Pulse operating profit (target ${currency}0.00 ±${currency}1.00). Positive = profit in accounting missing from Pulse; negative = extra profit in Pulse (e.g. missing costs or extra revenue).` },
        {
          key: "invoiced_vs_acct_revenue",
          domain: "pnl_line",
          label: clientData?.isSummaryRevenueMode
            ? "Recognised revenue vs accounting P&L income"
            : "Invoiced revenue vs accounting P&L income",
          displayMode: "variance",
          help: clientData?.isSummaryRevenueMode
            ? "Compares Pulse recognised revenue directly against accounting P&L income for clients using monthly summary revenue buckets."
            : "Catches missing invoices, credit notes, manual revenue journals, or unmapped income accounts.",
        },
        { key: "staff_costs", domain: "pnl_line", label: "Staff costs — PAYE payroll (Pulse vs accounting P&L)", displayMode: "variance", help: "Employee salaries, director salaries, employer NI (net of Employment Allowance), and pensions (excluding dividends-in-lieu-of-salary and subcontractors)." },
        { key: "overheads_expenses", domain: "pnl_line", label: "Overheads & expenses (incl. recon adjustments)", displayMode: "variance", help: "Pulse overheads (excluding scheduled depreciation) compared against accounting P&L overheads plus overhead recon adjustments." },
        { key: "subcontractors_phasing", domain: "pnl_line", label: "Subcontractors & job direct costs (delivery vs billed)", displayMode: "variance", help: "Pulse freelancer Outgoings + confirmed job direct costs vs accounting subcontractors; timing differences reverse across months." },
        { key: "direct_costs_billed", domain: "pnl_line", label: "Direct costs (recognised vs P&L)", displayMode: "variance", help: "Non-staff CoS (including any CoS recon adjustments); differences here are normally explained by cost-month phasing." },
        { key: "unmapped_accounts", domain: "pnl_line", label: "Unmapped income / CoS accounts", displayMode: "count", help: "Nominal accounts in Income or Cost of sales not mapped in settings." },
      ],
    },
    {
      title: "Balance sheet & cash anchors",
      subtitle: "Month-end double-entry anchors from Xero / QuickBooks Balance Sheet.",
      rows: [
        { key: "closing_bank_balance", domain: "balance_sheet", label: "Closing bank balance (Pulse vs balance sheet)", displayMode: "variance", help: "Actual closing bank balance in Pulse vs included bank accounts on Balance Sheet." },
        { key: "dividends_and_drawings", domain: "balance_sheet", label: "Dividends (Pulse vs equity movement)", displayMode: "variance", help: "Pulse dividends vs equity dividend account movement (click to inspect DLA too)." },
        { key: "trade_debtors_ar", domain: "balance_sheet", label: "Trade debtors / AR (unpaid invoices vs BS)", displayMode: "variance", help: "Unpaid gross invoices issued up to month-end vs Balance Sheet Accounts Receivable." },
        {
          key: "vat_position",
          domain: "balance_sheet",
          label: "Balance sheet VAT liability (anchor)",
          displayMode: "accounting",
          help: "Month-end VAT creditor/debtor balance on Balance Sheet alongside Pulse VAT status.",
        },
      ],
    },
  ];

  const findMatrixRowDef = (key) => {
    for (const sec of MATRIX_SECTIONS) {
      const found = sec.rows.find((r) => r.key === key);
      if (found) return found;
    }
    return BRIDGE_DETAIL_ROWS.find((r) => r.key === key) || null;
  };

  const stickyCol1Style = (overrides = {}) => ({
    position: "sticky",
    left: 0,
    zIndex: 2,
    background: "#ffffff",
    minWidth: "280px",
    width: "300px",
    borderRight: "1px solid #e2e8f0",
    boxShadow: "2px 0 4px rgba(15, 23, 42, 0.06)",
    ...overrides,
  });

  // ============================================================================
  // RENDER: FLEET OVERVIEW
  // ============================================================================
  if (!selectedClientName) {
    const sum = fleetData?.summary || {};
    return (
      <div className="pma-page-container">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "16px", marginBottom: "20px" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Accounting cross-check</span>
              <HelpTooltip helpKey="pma.crosscheck.overview" isAdmin={isAdmin} />
            </h1>
            <p style={{ margin: "6px 0 0", fontSize: "13px", color: "#475569" }}>
              Admin-only audit comparing closed historical months in Pulse against connected Xero or QuickBooks P&amp;L and Balance Sheet data (±£1.00 threshold).
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="triage-btn"
              onClick={handleRefreshFleetMissing}
              disabled={fleetRefreshing || fleetLoading}
              style={{
                padding: "8px 14px",
                fontSize: "13px",
                fontWeight: 600,
                background: "#ffffff",
                color: "#0047AB",
                border: "1px solid #0047AB",
                borderRadius: "6px",
                cursor: fleetRefreshing ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              {fleetRefreshing && <Spinner size={14} color="#0047AB" />}
              <span>{fleetRefreshing ? "Refreshing missing data..." : "Refresh missing BS & P&L"}</span>
            </button>
            <button
              type="button"
              className="triage-btn"
              onClick={loadFleet}
              disabled={fleetLoading || fleetRefreshing}
              style={{
                padding: "8px 14px",
                fontSize: "13px",
                fontWeight: 600,
                background: "#0047AB",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                cursor: fleetLoading ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              {fleetLoading && <Spinner size={14} color="#ffffff" />}
              <span>{fleetLoading ? "Checking clients..." : "Re-evaluate all clients"}</span>
            </button>
          </div>
        </div>

        {fleetRefreshSummary && (
          <div
            style={{
              marginBottom: "16px",
              padding: "10px 14px",
              background: (fleetRefreshSummary.warnings || []).length > 0 ? "#fffbeb" : "#ecfdf5",
              border: `1px solid ${(fleetRefreshSummary.warnings || []).length > 0 ? "#fde68a" : "#a7f3d0"}`,
              borderRadius: "8px",
              color: (fleetRefreshSummary.warnings || []).length > 0 ? "#92400e" : "#065f46",
              fontSize: "13px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: "12px",
            }}
          >
            <div>
              <strong>
                Refreshed {fleetRefreshSummary.clientsRefreshed} of {fleetRefreshSummary.totalProcessed} clients
              </strong>{" "}
              · {fleetRefreshSummary.totalBsSnapshots} Balance Sheet snapshots ·{" "}
              {fleetRefreshSummary.totalHistoricalPlMonths} historical P&amp;L months
              {(fleetRefreshSummary.warnings || []).length > 0 && (
                <div style={{ marginTop: "4px", fontSize: "12px" }}>
                  Warnings: {fleetRefreshSummary.warnings.join("; ")}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setFleetRefreshSummary(null)}
              style={{ background: "none", border: "none", cursor: "pointer", fontSize: "14px", color: "inherit" }}
              aria-label="Dismiss refresh summary"
            >
              ✕
            </button>
          </div>
        )}

        {errorMsg && (
          <div style={{ marginBottom: "16px", padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b", fontSize: "13px" }}>
            {errorMsg}
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "12px", marginBottom: "18px" }}>
          {[
            { label: "Active clients", val: sum.totalClients ?? "—", color: "#0f172a" },
            { label: "Fully aligned", val: sum.alignedClients ?? "—", color: "#047857" },
            { label: "Signed off", val: sum.signedOffClients ?? "—", color: "#1d4ed8" },
            { label: "Needs attention", val: sum.needsAttentionClients ?? "—", color: "#b91c1c" },
            { label: "Missing data / link", val: sum.missingDataClients ?? "—", color: "#64748b" },
          ].map((card) => (
            <div key={card.label} style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 16px" }}>
              <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "4px" }}>{card.label}</div>
              <div style={{ fontSize: "22px", fontWeight: 700, color: card.color }}>{card.val}</div>
            </div>
          ))}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {[
              { id: "all", label: "All clients" },
              { id: "needs_attention", label: "Needs attention" },
              { id: "aligned", label: "Aligned" },
              { id: "signed_off", label: "Signed off" },
            ].map((pill) => {
              const active = fleetFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setFleetFilter(pill.id)}
                  style={{
                    padding: "6px 12px",
                    fontSize: "12px",
                    fontWeight: active ? 600 : 500,
                    background: active ? "#0047AB" : "#ffffff",
                    color: active ? "#ffffff" : "#334155",
                    border: `1px solid ${active ? "#0047AB" : "#cbd5e1"}`,
                    borderRadius: "6px",
                    cursor: "pointer",
                  }}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
          <div style={{ width: "260px" }}>
            <DeferredSearchInput
              type="text"
              placeholder="Filter clients..."
              value={fleetSearch}
              onChange={(e) => setFleetSearch(e.target.value)}
              debounceMs={80}
              showClearButton
              style={{
                width: "100%",
                padding: "7px 10px",
                fontSize: "13px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                boxSizing: "border-box",
              }}
            />
          </div>
        </div>

        {fleetLoading && !fleetData ? (
          <div style={{ padding: "48px", textAlign: "center", color: "#64748b", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
            <Spinner size={24} color="#0047AB" />
            <div style={{ marginTop: "10px", fontSize: "13px" }}>Evaluating closed historical months across active clients...</div>
          </div>
        ) : (
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                  <th style={{ padding: "10px 14px", fontWeight: 600 }}>Client</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600 }}>Accounting tool</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600 }}>Closed months</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600 }}>Latest closed</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600 }}>Balance sheet synced</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600 }}>Status</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600, textAlign: "right" }}>Unexplained</th>
                  <th style={{ padding: "10px 12px", fontWeight: 600, textAlign: "right" }}>Max variance</th>
                  <th style={{ padding: "10px 14px", fontWeight: 600, textAlign: "right" }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredFleetClients.length === 0 ? (
                  <tr>
                    <td colSpan={9} style={{ padding: "24px", textAlign: "center", color: "#64748b" }}>
                      No matching clients found.
                    </td>
                  </tr>
                ) : (
                  filteredFleetClients.map((cl) => (
                    <tr
                      key={cl.clientId}
                      onClick={() => handleChooseClient(cl.clientName)}
                      style={{ borderBottom: "1px solid #f1f5f9", cursor: "pointer" }}
                    >
                      <td style={{ padding: "10px 14px", fontWeight: 600, color: "#0f172a" }}>{cl.clientName}</td>
                      <td style={{ padding: "10px 12px", color: "#475569" }}>{formatAccountingToolDisplay(cl.accountingTool, "None")}</td>
                      <td style={{ padding: "10px 12px", color: "#475569" }}>
                        {cl.closedMonthsCount} ({cl.plCoverageCount} P&amp;L / {cl.bsCoverageCount} BS)
                      </td>
                      <td style={{ padding: "10px 12px", color: "#475569" }}>{cl.latestClosedYm || "—"}</td>
                      <td style={{ padding: "10px 12px", color: "#64748b", fontSize: "12px" }}>
                        {fmtTimestamp(cl.bsLastPulledAt)}
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <StatusBadge status={cl.status} />
                      </td>
                      <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 600, color: cl.unexplainedCount + cl.driftedSignoffCount > 0 ? "#b91c1c" : "#047857" }}>
                        {cl.unexplainedCount + cl.driftedSignoffCount}
                      </td>
                      <td style={{ padding: "10px 12px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                        {cl.worstAbsVariance > 0 ? fmtMoney(cl.worstAbsVariance, cl.currencySymbol || "£") : "—"}
                      </td>
                      <td style={{ padding: "10px 14px", textAlign: "right" }}>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleChooseClient(cl.clientName);
                          }}
                          style={{
                            padding: "4px 10px",
                            fontSize: "12px",
                            fontWeight: 600,
                            background: "#eff6ff",
                            color: "#0047AB",
                            border: "1px solid #bfdbfe",
                            borderRadius: "5px",
                            cursor: "pointer",
                          }}
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // RENDER: CLIENT CROSS-CHECK MATRIX
  // ============================================================================
  const months = clientData?.months || [];
  const cSummary = clientData?.summary || {};
  const completedAudit = clientData?.completedJobAudit || { checkedCount: 0, issueCount: 0, issues: [] };
  const fyMeta = clientData?.fyCalendarMeta || {};

  const visibleMonths = months.filter((m) => {
    if (fromYm && m.ym < fromYm) return false;
    if (toYm && m.ym > toYm) return false;
    return true;
  });

  const applyPeriodPreset = (preset) => {
    setPeriodPreset(preset);
    if (preset === "all") {
      setFromYm("");
      setToYm("");
    } else if (preset === "current_fy" && fyMeta.currentFyStartYm) {
      setFromYm(fyMeta.currentFyStartYm);
      setToYm(fyMeta.latestClosedYm || "");
    } else if (preset === "last_12m" && fyMeta.last12StartYm) {
      setFromYm(fyMeta.last12StartYm);
      setToYm(fyMeta.latestClosedYm || "");
    } else if (preset === "prior_fy" && fyMeta.priorFyStartYm) {
      setFromYm(fyMeta.priorFyStartYm);
      setToYm(fyMeta.priorFyEndYm || "");
    }
  };

  const hasPriorFyMonths = Boolean(
    fyMeta.priorFyStartYm &&
      fyMeta.priorFyEndYm &&
      months.some((m) => m.ym >= fyMeta.priorFyStartYm && m.ym <= fyMeta.priorFyEndYm)
  );

  const currentFyMonths = fyMeta.currentFyStartYm
    ? months.filter((m) => m.ym >= fyMeta.currentFyStartYm && m.ym <= (fyMeta.latestClosedYm || m.ym))
    : [];
  const last12Months = fyMeta.last12StartYm
    ? months.filter((m) => m.ym >= fyMeta.last12StartYm && m.ym <= (fyMeta.latestClosedYm || m.ym))
    : months.slice(-12);

  const customLabel =
    visibleMonths.length > 0
      ? `${visibleMonths[0].label} – ${visibleMonths[visibleMonths.length - 1].label}`
      : "Custom";

  const comparisonColumns = [
    {
      id: "current_fy",
      title: "Current FY",
      sub: `${currentFyMonths.length}m`,
      months: currentFyMonths,
    },
    {
      id: "last_12m",
      title: "Last 12 months",
      sub: `${last12Months.length}m`,
      months: last12Months,
    },
    {
      id: "selected_period",
      title: periodPreset === "all" && !fromYm && !toYm ? "All closed" : "Custom period",
      sub: periodPreset === "all" && !fromYm && !toYm ? `${visibleMonths.length}m` : customLabel,
      months: visibleMonths,
    },
  ];

  // KPIs dynamically scoped to visibleMonths
  const activePlMonths = visibleMonths.filter((m) => m.hasPl);
  const activeBsMonths = visibleMonths.filter((m) => m.hasBs);
  const activeOpProfitMissing = Math.round(
    activePlMonths.reduce(
      (s, m) =>
        s +
        ((Number(m.cells?.expected_pulse_op_profit?.pulseAmount) || 0) -
          (Number(m.cells?.actual_pulse_op_profit?.pulseAmount) || 0)),
      0
    ) * 100
  ) / 100;
  const activeRevDiff = Math.round(
    activePlMonths.reduce(
      (s, m) =>
        s +
        ((Number(m.cells?.invoiced_vs_acct_revenue?.pulseAmount) || 0) -
          (Number(m.cells?.invoiced_vs_acct_revenue?.accountingAmount) || 0)),
      0
    ) * 100
  ) / 100;
  const activeAuditKeys = [
    "operating_profit_residual",
    "invoiced_vs_acct_revenue",
    "staff_costs",
    "overheads_expenses",
    "closing_bank_balance",
    "dividends_and_drawings",
    "trade_debtors_ar",
  ];
  let activeUnexplainedCells = 0;
  let activeSignedOffCells = 0;
  for (const m of visibleMonths) {
    for (const k of activeAuditKeys) {
      const c = m.cells?.[k];
      if (!c) continue;
      if (c.status === "unexplained_variance" || c.status === "drifted_since_signoff") activeUnexplainedCells++;
      else if (c.status === "signed_off") activeSignedOffCells++;
    }
    if ((m.cells?.unmapped_accounts?.count || 0) > 0) activeUnexplainedCells++;
  }
  const activeTotalFlagged =
    periodPreset === "all" && !fromYm && !toYm
      ? (cSummary.unexplainedCount || 0) + (cSummary.driftedSignoffCount || 0)
      : activeUnexplainedCells;
  const activeSignedOffTotal =
    periodPreset === "all" && !fromYm && !toYm ? cSummary.signedOffCount || 0 : activeSignedOffCells;

  const isPointInTimeKey = (key) =>
    key === "closing_bank_balance" || key === "trade_debtors_ar" || key === "vat_position";

  const computeSummaryColCell = (rowDef, col) => {
    const subset = col.months || [];
    if (subset.length === 0) {
      return { text: "—", sub: "", bg: "#f8fafc", color: "#94a3b8" };
    }

    if (isPointInTimeKey(rowDef.key)) {
      const bsList = subset.filter((m) => m.hasBs);
      const latest = bsList[bsList.length - 1];
      if (!latest) return { text: "—", sub: "No BS", bg: "#f8fafc", color: "#94a3b8" };
      const c = latest.cells?.[rowDef.key] || {};
      const st = CELL_STYLES[c.status] || CELL_STYLES.info;
      if (c.status === "missing" || c.status === "missing_bs") {
        return { text: "—", sub: latest.label, bg: "#f8fafc", color: "#94a3b8" };
      }
      if (c.status === "missing_pulse") {
        return { text: "No Pulse cash", sub: latest.label, bg: st.bg, color: st.color };
      }
      const amt = rowDef.displayMode === "accounting" ? c.accountingAmount : c.variance;
      return { text: fmtMoney(amt, currency), sub: latest.label, bg: st.bg, color: st.color };
    }

    if (rowDef.key === "dividends_and_drawings") {
      const bsList = subset.filter((m) => m.hasBs);
      if (bsList.length === 0) return { text: "—", sub: "", bg: "#f8fafc", color: "#94a3b8" };
      const pDiv = bsList.reduce((s, m) => s + (Number(m.cells?.dividends_and_drawings?.pulseAmount) || 0), 0);
      const aDiv = bsList.reduce((s, m) => s + (Number(m.cells?.dividends_and_drawings?.accountingAmount) || 0), 0);
      const aDla = bsList.reduce((s, m) => s + (Number(m.cells?.dividends_and_drawings?.accountingDlaMovement) || 0), 0);
      const divVar = Math.round((pDiv - aDiv) * 100) / 100;
      const combVar = Math.round((pDiv - (aDiv + aDla)) * 100) / 100;
      const alignedDiv = Math.abs(divVar) <= 1;
      const alignedComb = Math.abs(combVar) <= 1;
      if (alignedDiv || alignedComb) {
        return {
          text: fmtMoney(alignedDiv ? divVar : combVar, currency),
          sub: !alignedDiv && alignedComb ? "Via DLA" : "Aligned",
          bg: "#f0fdf4",
          color: "#166534",
        };
      }
      return {
        text: fmtMoney(divVar, currency),
        sub: `Comb: ${fmtMoney(combVar, currency)}`,
        bg: "#fef2f2",
        color: "#b91c1c",
      };
    }

    const targetMonths =
      rowDef.domain === "profit_bridge" || rowDef.domain === "pnl_line"
        ? subset.filter((m) => m.hasPl)
        : subset.filter((m) => m.hasBs);
    if (targetMonths.length === 0) {
      return { text: "—", sub: "", bg: "#f8fafc", color: "#94a3b8" };
    }

    if (rowDef.displayMode === "count") {
      const cnt = targetMonths.reduce((s, m) => s + (m.cells?.[rowDef.key]?.count || 0), 0);
      return {
        text: String(cnt),
        sub: "",
        bg: cnt === 0 ? "#f0fdf4" : "#fef2f2",
        color: cnt === 0 ? "#166534" : "#b91c1c",
      };
    }

    const rawSum = targetMonths.reduce((s, m) => {
      const c = m.cells?.[rowDef.key];
      if (!c) return s;
      if (rowDef.displayMode === "accounting") return s + (Number(c.accountingAmount) || 0);
      if (rowDef.displayMode === "pulse") return s + (Number(c.pulseAmount) || 0);
      return s + (Number(c.variance) || 0);
    }, 0);
    const val = Math.round(rawSum * 100) / 100;

    const infoKeys = new Set([
      "acct_net_profit",
      "structural_exclusions",
      "acct_adjusted_op_profit",
      "pulse_structural_deductions",
      "expected_pulse_op_profit",
      "actual_pulse_op_profit",
    ]);
    if (infoKeys.has(rowDef.key)) {
      return { text: fmtMoney(val, currency), sub: "", bg: "#f8fafc", color: "#0f172a" };
    }

    const timingKeys = new Set([
      "rev_phasing_bridge",
      "cos_phasing_bridge",
      "subcontractor_phasing_bridge",
      "recon_pl_adjustments",
      "subcontractors_phasing",
      "direct_costs_billed",
    ]);
    if (timingKeys.has(rowDef.key)) {
      const hadMonthSwing = targetMonths.some((m) => {
        const c = m.cells?.[rowDef.key];
        const mv = rowDef.displayMode === "pulse" ? Number(c?.pulseAmount || 0) : Number(c?.variance || 0);
        return Math.abs(mv) > 1;
      });
      if (Math.abs(val) <= 1) {
        return {
          text: fmtMoney(val, currency),
          sub: hadMonthSwing ? "Equalised" : "",
          bg: "#f0fdf4",
          color: "#166534",
        };
      }
      return { text: fmtMoney(val, currency), sub: "", bg: "#f8fafc", color: "#334155" };
    }

    // Standard audit variance row (operating_profit_residual, invoiced_vs_acct_revenue, staff_costs, overheads_expenses)
    const hadMonthMismatch = targetMonths.some((m) => Math.abs(Number(m.cells?.[rowDef.key]?.variance || 0)) > 1);
    if (Math.abs(val) <= 1) {
      return {
        text: fmtMoney(val, currency),
        sub: hadMonthMismatch ? "Equalised" : "",
        bg: "#f0fdf4",
        color: "#166534",
      };
    }
    return { text: fmtMoney(val, currency), sub: "", bg: "#fef2f2", color: "#b91c1c" };
  };

  return (
    <div className="pma-page-container">
      {/* Header & Controls */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "14px", marginBottom: "18px" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            {!resolvedManagedName && (
              <button
                type="button"
                onClick={() => handleChooseClient("")}
                style={{
                  padding: "5px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  background: "#ffffff",
                  color: "#334155",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
              >
                ← All clients overview
              </button>
            )}
            <h1 style={{ margin: 0, fontSize: "21px", fontWeight: 700, color: "#0f172a", display: "inline-flex", alignItems: "center", gap: "8px" }}>
              <span>Accounting cross-check — {clientData?.clientName || selectedClientName}</span>
              <HelpTooltip helpKey="pma.crosscheck.overview" isAdmin={isAdmin} />
            </h1>
            {cSummary.status && <StatusBadge status={cSummary.status} />}
          </div>
          <div style={{ marginTop: "6px", fontSize: "12px", color: "#64748b", display: "flex", gap: "16px", flexWrap: "wrap" }}>
            <span><strong>Accounting tool:</strong> {formatAccountingToolDisplay(clientData?.accountingTool, "Unknown")}</span>
            <span><strong>P&amp;L synced:</strong> {fmtTimestamp(clientData?.plLastSyncedAt)}</span>
            <span><strong>Balance sheet synced:</strong> {fmtTimestamp(clientData?.bsLastPulledAt)}</span>
            <span><strong>Tolerance:</strong> ±{fmtMoney(clientData?.tolerance ?? 1, currency)}</span>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {!resolvedManagedName && (
            <select
              value={selectedClientName}
              onChange={(e) => handleChooseClient(e.target.value)}
              aria-label="Select client"
              style={{
                padding: "7px 10px",
                fontSize: "13px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
              }}
            >
              <option value="">All clients overview</option>
              {(allClients || []).map((c) => (
                <option key={c.clientId || c.clientName} value={c.clientName}>
                  {c.clientName}
                </option>
              ))}
            </select>
          )}
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "13px", color: "#334155", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={includeYear0}
              onChange={(e) => setIncludeYear0(e.target.checked)}
            />
            Include prior FY (Year 0)
          </label>
          <button
            type="button"
            className="triage-btn"
            onClick={handleRefreshAccounting}
            disabled={refreshing || clientLoading || !clientData?.clientId}
            style={{
              padding: "8px 14px",
              fontSize: "13px",
              fontWeight: 600,
              background: "#0047AB",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              cursor: refreshing ? "wait" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
            }}
          >
            {refreshing && <Spinner size={14} color="#ffffff" />}
            <span>{refreshing ? "Refreshing from accounting..." : "Refresh accounting data"}</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div style={{ marginBottom: "14px", padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b", fontSize: "13px" }}>
          {errorMsg}
        </div>
      )}

      {clientLoading && !clientData ? (
        <div style={{ padding: "48px", textAlign: "center", color: "#64748b", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
          <Spinner size={24} color="#0047AB" />
          <div style={{ marginTop: "10px", fontSize: "13px" }}>Calculating closed-month cross-checks...</div>
        </div>
      ) : months.length === 0 ? (
        <div style={{ padding: "32px", textAlign: "center", color: "#475569", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", fontSize: "13px" }}>
          No closed historical months are marked as Actual yet for this client.
        </div>
      ) : (
        <>
          {/* Period Filter Bar */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "12px", background: "#f8fafc", padding: "10px 14px", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginRight: "4px" }}>View period:</span>
              {[
                { id: "all", label: "All closed" },
                { id: "current_fy", label: "Current FY" },
                { id: "last_12m", label: "Last 12 months" },
                ...(hasPriorFyMonths ? [{ id: "prior_fy", label: "Prior FY" }] : []),
              ].map((pill) => {
                const active = periodPreset === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => applyPeriodPreset(pill.id)}
                    style={{
                      padding: "4px 10px",
                      fontSize: "12px",
                      fontWeight: active ? 600 : 500,
                      background: active ? "#0047AB" : "#ffffff",
                      color: active ? "#ffffff" : "#334155",
                      border: `1px solid ${active ? "#0047AB" : "#cbd5e1"}`,
                      borderRadius: "6px",
                      cursor: "pointer",
                    }}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px", color: "#475569" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <span>From</span>
                <select
                  aria-label="From month"
                  value={fromYm || months[0]?.ym || ""}
                  onChange={(e) => {
                    const nextFrom = e.target.value;
                    setPeriodPreset("custom");
                    setFromYm(nextFrom);
                    if (toYm && toYm < nextFrom) setToYm(nextFrom);
                  }}
                  style={{ padding: "4px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff" }}
                >
                  {months.map((m) => (
                    <option key={m.ym} value={m.ym}>{m.label}</option>
                  ))}
                </select>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <span>To</span>
                <select
                  aria-label="To month"
                  value={toYm || months[months.length - 1]?.ym || ""}
                  onChange={(e) => {
                    const nextTo = e.target.value;
                    setPeriodPreset("custom");
                    setToYm(nextTo);
                    if (fromYm && fromYm > nextTo) setFromYm(nextTo);
                  }}
                  style={{ padding: "4px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff" }}
                >
                  {months.map((m) => (
                    <option key={m.ym} value={m.ym}>{m.label}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* Summary KPI Strip */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(185px, 1fr))", gap: "12px", marginBottom: "18px" }}>
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Closed months audited</div>
              <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
                {visibleMonths.length} <span style={{ fontSize: "12px", fontWeight: 500, color: "#64748b" }}>({activePlMonths.length} P&amp;L · {activeBsMonths.length} BS)</span>
              </div>
            </div>
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Total operating profit missing from Pulse</div>
              <div style={{ fontSize: "20px", fontWeight: 700, color: Math.abs(activeOpProfitMissing) <= 1 ? "#047857" : "#b91c1c", marginTop: "4px" }}>
                {fmtMoney(activeOpProfitMissing, currency)}
              </div>
            </div>
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Invoiced vs P&amp;L revenue diff</div>
              <div style={{ fontSize: "20px", fontWeight: 700, color: Math.abs(activeRevDiff) <= 1 ? "#047857" : "#b91c1c", marginTop: "4px" }}>
                {fmtMoney(activeRevDiff, currency)}
              </div>
            </div>
            <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Unexplained / drifted cells</div>
              <div style={{ fontSize: "20px", fontWeight: 700, color: activeTotalFlagged > 0 ? "#b91c1c" : "#047857", marginTop: "4px" }}>
                {activeTotalFlagged}
                {activeSignedOffTotal > 0 && (
                  <span style={{ fontSize: "12px", fontWeight: 500, color: "#1d4ed8", marginLeft: "6px" }}>
                    ({activeSignedOffTotal} signed off)
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Closed-Month Matrix */}
          <div style={{ position: "relative", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", marginBottom: "20px" }}>
            <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: "12px" }}>
              <thead>
                <tr style={{ background: "#f8fafc" }}>
                  <th
                    style={stickyCol1Style({
                      zIndex: 4,
                      background: "#f8fafc",
                      padding: "10px 14px",
                      textAlign: "left",
                      color: "#0f172a",
                      borderRight: "1px solid #cbd5e1",
                      borderBottom: "2px solid #cbd5e1",
                    })}
                  >
                    Cross-check line (click any cell to inspect)
                  </th>
                  {visibleMonths.map((m) => {
                    const isHl = highlightedMonth && highlightedMonth === m.ym;
                    return (
                      <th
                        key={m.ym}
                        style={{
                          padding: "10px 10px",
                          textAlign: "right",
                          minWidth: "104px",
                          color: isHl ? "#0047AB" : "#334155",
                          background: isHl ? "#eff6ff" : "#f8fafc",
                          borderBottom: isHl ? "2px solid #0047AB" : "2px solid #cbd5e1",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <div>{m.label}</div>
                        <div style={{ fontSize: "10px", fontWeight: 400, color: "#64748b" }}>
                          {m.hasPl ? "P&L" : "No P&L"} · {m.hasBs ? "BS" : "No BS"}
                        </div>
                      </th>
                    );
                  })}
                  {comparisonColumns.map((col, idx) => (
                    <th
                      key={col.id}
                      style={{
                        padding: "10px 12px",
                        textAlign: "right",
                        minWidth: "118px",
                        background: "#f1f5f9",
                        borderLeft: idx === 0 ? "2px solid #cbd5e1" : "1px solid #e2e8f0",
                        borderBottom: "2px solid #cbd5e1",
                        color: "#0f172a",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <div>{col.title}</div>
                      <div style={{ fontSize: "10px", fontWeight: 400, color: "#64748b" }}>{col.sub}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {MATRIX_SECTIONS.map((sec) => (
                  <React.Fragment key={sec.title}>
                    <tr style={{ background: "#f1f5f9" }}>
                      <td
                        style={stickyCol1Style({
                          zIndex: 3,
                          background: "#f1f5f9",
                          padding: "8px 14px",
                          fontWeight: 700,
                          color: "#1e293b",
                          fontSize: "12px",
                          borderTop: "1px solid #cbd5e1",
                          borderBottom: "1px solid #cbd5e1",
                          borderRight: "1px solid #cbd5e1",
                        })}
                      >
                        {sec.title}
                      </td>
                      <td
                        colSpan={visibleMonths.length + 3}
                        style={{
                          background: "#f1f5f9",
                          padding: "8px 12px",
                          fontWeight: 400,
                          color: "#64748b",
                          fontSize: "12px",
                          borderTop: "1px solid #cbd5e1",
                          borderBottom: "1px solid #cbd5e1",
                        }}
                      >
                        {sec.subtitle}
                      </td>
                    </tr>
                    {sec.rows.map((rowDef) => (
                      <React.Fragment key={rowDef.key}>
                        <tr>
                          <td
                            title={rowDef.help}
                            style={stickyCol1Style({
                              padding: "8px 14px",
                              borderBottom: "1px solid #f1f5f9",
                              fontWeight: rowDef.bold ? 700 : 500,
                              color: "#0f172a",
                            })}
                          >
                            {rowDef.label}
                          </td>
                          {visibleMonths.map((m) => {
                            const c = m.cells?.[rowDef.key] || {};
                            const st = CELL_STYLES[c.status] || CELL_STYLES.info;
                            const isHl = highlightedMonth && highlightedMonth === m.ym;

                            let text = "—";
                            if (rowDef.displayMode === "count") {
                              text = String(c.count ?? 0);
                            } else if (c.status === "missing" || c.status === "missing_bs") {
                              text = "—";
                            } else if (c.status === "missing_pulse") {
                              text = "No Pulse cash";
                            } else if (rowDef.displayMode === "accounting") {
                              text = fmtMoney(c.accountingAmount, currency);
                            } else if (rowDef.displayMode === "pulse") {
                              text = fmtMoney(c.pulseAmount, currency);
                            } else {
                              text = fmtMoney(c.variance, currency);
                            }

                            return (
                              <td
                                key={m.ym}
                                onClick={() => openCellDrill(rowDef, m)}
                                style={{
                                  padding: "7px 10px",
                                  textAlign: "right",
                                  cursor: "pointer",
                                  background: st.bg,
                                  color: st.color,
                                  fontWeight: rowDef.bold || c.status === "unexplained_variance" || c.status === "drifted_since_signoff" ? 700 : 500,
                                  fontVariantNumeric: "tabular-nums",
                                  borderBottom: "1px solid #f1f5f9",
                                  borderRight: "1px solid #f8fafc",
                                  outline: isHl ? "1px solid #93c5fd" : undefined,
                                }}
                              >
                                <div>{text}</div>
                                {c.status === "signed_off" && (
                                  <div style={{ fontSize: "9px", fontWeight: 600 }}>Signed off</div>
                                )}
                                {c.status === "drifted_since_signoff" && (
                                  <div style={{ fontSize: "9px", fontWeight: 700 }}>Drifted</div>
                                )}
                              </td>
                            );
                          })}
                          {comparisonColumns.map((col, idx) => {
                            const sc = computeSummaryColCell(rowDef, col);
                            return (
                              <td
                                key={col.id}
                                style={{
                                  padding: "7px 12px",
                                  textAlign: "right",
                                  background: sc.bg,
                                  color: sc.color,
                                  borderLeft: idx === 0 ? "2px solid #cbd5e1" : "1px solid #e2e8f0",
                                  borderBottom: "1px solid #f1f5f9",
                                  fontWeight: 700,
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                <div>{sc.text}</div>
                                {sc.sub && (
                                  <div style={{ fontSize: "9px", fontWeight: 600, opacity: 0.9 }}>{sc.sub}</div>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                        {rowDef.hasBridgeToggle && (
                          <tr>
                            <td
                              style={stickyCol1Style({
                                padding: "5px 14px",
                                background: "#f8fafc",
                                borderBottom: "1px solid #e2e8f0",
                              })}
                            >
                              <button
                                type="button"
                                onClick={() => setShowFullBridge((v) => !v)}
                                style={{
                                  background: "none",
                                  border: "none",
                                  padding: 0,
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  color: "#0047AB",
                                  cursor: "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "6px",
                                }}
                              >
                                <span>{showFullBridge ? "▼" : "▶"}</span>
                                <span>
                                  {showFullBridge
                                    ? "Hide full profit bridge"
                                    : "Show full profit bridge (10 waterfall rows)"}
                                </span>
                              </button>
                            </td>
                            <td
                              colSpan={visibleMonths.length + 3}
                              style={{
                                background: "#f8fafc",
                                borderBottom: "1px solid #e2e8f0",
                                padding: "5px 12px",
                                fontSize: "11px",
                                color: "#64748b",
                              }}
                            >
                              {showFullBridge
                                ? "Accounting net profit through structural exclusions and phasing to expected vs actual Pulse operating profit."
                                : "Expand to inspect the step-by-step accounting net profit to Pulse operating profit calculation."}
                            </td>
                          </tr>
                        )}
                        {rowDef.hasBridgeToggle &&
                          showFullBridge &&
                          BRIDGE_DETAIL_ROWS.map((bRow) => (
                            <tr key={bRow.key}>
                              <td
                                title={bRow.help}
                                style={stickyCol1Style({
                                  padding: "7px 14px 7px 26px",
                                  background: "#f8fafc",
                                  borderBottom: "1px solid #f1f5f9",
                                  fontWeight: bRow.key === "expected_pulse_op_profit" || bRow.key === "actual_pulse_op_profit" ? 600 : 400,
                                  color: "#334155",
                                })}
                              >
                                {bRow.label}
                              </td>
                              {visibleMonths.map((m) => {
                                const c = m.cells?.[bRow.key] || {};
                                const st = CELL_STYLES[c.status] || CELL_STYLES.info;
                                const isHl = highlightedMonth && highlightedMonth === m.ym;
                                let text = "—";
                                if (c.status === "missing" || c.status === "missing_bs") text = "—";
                                else if (bRow.displayMode === "accounting") text = fmtMoney(c.accountingAmount, currency);
                                else if (bRow.displayMode === "pulse") text = fmtMoney(c.pulseAmount, currency);
                                else text = fmtMoney(c.variance, currency);

                                return (
                                  <td
                                    key={m.ym}
                                    onClick={() => openCellDrill(bRow, m)}
                                    style={{
                                      padding: "6px 10px",
                                      textAlign: "right",
                                      cursor: "pointer",
                                      background: st.bg === "#ffffff" ? "#fcfdfe" : st.bg,
                                      color: st.color,
                                      fontWeight: bRow.key === "expected_pulse_op_profit" || bRow.key === "actual_pulse_op_profit" ? 600 : 400,
                                      fontVariantNumeric: "tabular-nums",
                                      borderBottom: "1px solid #f1f5f9",
                                      borderRight: "1px solid #f8fafc",
                                      outline: isHl ? "1px solid #93c5fd" : undefined,
                                    }}
                                  >
                                    <div>{text}</div>
                                  </td>
                                );
                              })}
                              {comparisonColumns.map((col, idx) => {
                                const sc = computeSummaryColCell(bRow, col);
                                return (
                                  <td
                                    key={col.id}
                                    style={{
                                      padding: "6px 12px",
                                      textAlign: "right",
                                      background: sc.bg,
                                      color: sc.color,
                                      borderLeft: idx === 0 ? "2px solid #cbd5e1" : "1px solid #e2e8f0",
                                      borderBottom: "1px solid #f1f5f9",
                                      fontWeight: 600,
                                      fontVariantNumeric: "tabular-nums",
                                    }}
                                  >
                                    <div>{sc.text}</div>
                                    {sc.sub && (
                                      <div style={{ fontSize: "9px", fontWeight: 600, opacity: 0.9 }}>{sc.sub}</div>
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                      </React.Fragment>
                    ))}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* Completed Jobs Lifetime Check */}
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "16px", marginBottom: "18px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px", flexWrap: "wrap", gap: "8px" }}>
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Completed jobs lifetime check
                </h2>
                <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
                  Audited {completedAudit.checkedCount} completed confirmed jobs where delivery ended on or before {clientData?.latestClosedYm || "latest closed month"}
                  {(completedAudit.excludedPreHorizonCount || 0) > 0 && ` · Excluded ${completedAudit.excludedPreHorizonCount} pre-horizon historical jobs`}
                  {(completedAudit.awaitingInvoiceCount || 0) > 0 && ` · ${completedAudit.awaitingInvoiceCount} awaiting invoice`}.
                </div>
              </div>
              <StatusBadge status={completedAudit.issues.some((i) => i.status === "unexplained_variance" || i.status === "drifted_since_signoff") ? "needs_attention" : "aligned"} />
            </div>

            {completedAudit.issues.length === 0 ? (
              <div style={{ fontSize: "13px", color: "#047857" }}>
                All completed jobs reconcile lifetime recognised revenue to real invoiced fees within ±{fmtMoney(1, currency)}.
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                      <th style={{ padding: "8px 10px" }}>Customer / job</th>
                      <th style={{ padding: "8px 10px" }}>End date</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Recognised</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Invoiced fee</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Placeholder / draft</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Variance</th>
                      <th style={{ padding: "8px 10px" }}>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {completedAudit.issues.map((ji) => (
                      <tr
                        key={ji.jobId}
                        onClick={() => openJobDrill(ji)}
                        style={{ borderBottom: "1px solid #f1f5f9", cursor: "pointer" }}
                      >
                        <td style={{ padding: "8px 10px", fontWeight: 600 }}>
                          {formatClientNameDisplay(ji.customerName)} — {ji.jobName} {ji.projectCode ? `[${ji.projectCode}]` : ""}
                        </td>
                        <td style={{ padding: "8px 10px", color: "#64748b" }}>{formatJobEndDateDisplay(ji.endDate)}</td>
                        <td style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(ji.lifetimeRecognised, currency)}</td>
                        <td style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(ji.lifetimeInvoicedFee, currency)}</td>
                        <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748b" }}>{fmtMoney(ji.placeholderFutureFee, currency)}</td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700, color: ji.status === "signed_off" ? "#1d4ed8" : ji.status === "awaiting_invoice" ? "#b45309" : "#b91c1c" }}>
                          {fmtMoney(ji.variance, currency)}
                        </td>
                        <td style={{ padding: "8px 10px" }}>
                          <StatusBadge status={ji.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Handled Differently by Design */}
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "14px 16px" }}>
            <button
              type="button"
              onClick={() => setShowStructuralFooter((v) => !v)}
              style={{
                background: "none",
                border: "none",
                padding: 0,
                fontSize: "14px",
                fontWeight: 700,
                color: "#334155",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              <span>{showStructuralFooter ? "▼" : "▶"}</span>
              <span>Handled differently by design (corporation tax, depreciation, non-operating &amp; DLA)</span>
            </button>
            {showStructuralFooter && (
              <div style={{ position: "relative", marginTop: "12px", overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc" }}>
                      <th
                        style={stickyCol1Style({
                          zIndex: 3,
                          background: "#f8fafc",
                          padding: "7px 14px",
                          textAlign: "left",
                          borderBottom: "1px solid #cbd5e1",
                          borderRight: "1px solid #cbd5e1",
                        })}
                      >
                        Item
                      </th>
                      {visibleMonths.map((m) => (
                        <th
                          key={m.ym}
                          style={{
                            padding: "7px 10px",
                            textAlign: "right",
                            minWidth: "104px",
                            whiteSpace: "nowrap",
                            background: "#f8fafc",
                            borderBottom: "1px solid #cbd5e1",
                          }}
                        >
                          {m.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      {
                        label: "Pulse estimated corporation tax",
                        bold: true,
                        getVal: (m) => m.handledDifferently?.corpTax?.pulseEstimate,
                      },
                      {
                        label: "Accounting P&L corporation tax",
                        getVal: (m) => m.handledDifferently?.corpTax?.accountingPl,
                      },
                      {
                        label: "Balance sheet corporation tax liability",
                        getVal: (m) => m.handledDifferently?.corpTax?.bsLiability,
                      },
                      {
                        label: "Pulse scheduled depreciation (Outgoings)",
                        getVal: (m) => m.handledDifferently?.depreciation?.pulseAmount,
                      },
                      {
                        label: "Accounting depreciation (ignored in Pulse P&L)",
                        getVal: (m) => m.handledDifferently?.depreciation?.accountingPl,
                      },
                      {
                        label: "Pulse cashflow non-operating income",
                        getVal: (m) => m.handledDifferently?.nonOperatingIncome?.pulseCashflow,
                      },
                      {
                        label: "Accounting P&L non-operating income",
                        getVal: (m) => m.handledDifferently?.nonOperatingIncome?.accountingPl,
                      },
                      {
                        label: "Pulse cashflow non-operating expenses",
                        getVal: (m) => m.handledDifferently?.nonOperatingExpenses?.pulseCashflow,
                      },
                      {
                        label: "Accounting P&L non-operating expenses (incl. reclassified)",
                        getVal: (m) => m.handledDifferently?.nonOperatingExpenses?.accountingPl,
                      },
                      {
                        label: "Director loan / drawings monthly movement (BS)",
                        getVal: (m) => m.handledDifferently?.dlaMovement?.periodMovement,
                      },
                    ].map((fRow) => (
                      <tr key={fRow.label}>
                        <td
                          style={stickyCol1Style({
                            padding: "7px 14px",
                            fontWeight: fRow.bold ? 600 : 400,
                            borderBottom: "1px solid #f1f5f9",
                            color: "#0f172a",
                          })}
                        >
                          {fRow.label}
                        </td>
                        {visibleMonths.map((m) => (
                          <td
                            key={m.ym}
                            style={{
                              padding: "7px 10px",
                              textAlign: "right",
                              borderBottom: "1px solid #f1f5f9",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {fmtMoney(fRow.getVal(m), currency)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* Drill-down & Sign-off Modal */}
      {activeDrill && (
        <div
          onClick={() => setActiveDrill(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            zIndex: 1100,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              width: "100%",
              maxWidth: "740px",
              maxHeight: "min(88vh, 100%)",
              overflowY: "auto",
              padding: "20px 24px",
              boxShadow: "0 20px 40px rgba(0,0,0,0.25)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", marginBottom: "14px" }}>
              <div>
                <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
                  {activeDrill.kind === "job_lifetime"
                    ? `${formatClientNameDisplay(activeDrill.jobIssue.customerName)} — ${activeDrill.jobIssue.jobName}`
                    : `${activeDrill.rowDef.label} (${activeDrill.monthObj.label})`}
                </h2>
                <div style={{ marginTop: "6px" }}>
                  <StatusBadge status={activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.status : activeDrill.cell.status} />
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveDrill(null)}
                style={{
                  background: "none",
                  border: "none",
                  fontSize: "18px",
                  cursor: "pointer",
                  color: "#64748b",
                }}
                aria-label="Close modal"
              >
                ✕
              </button>
            </div>

            {activeDrill.kind === "cell" && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "10px", marginBottom: "16px" }}>
                  <div style={{ padding: "10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {activeDrill.rowDef.key === "operating_profit_residual" ? "Actual Pulse" : "Pulse"}
                    </div>
                    <div style={{ fontSize: "16px", fontWeight: 700 }}>{fmtMoney(activeDrill.cell.pulseAmount, currency)}</div>
                  </div>
                  <div style={{ padding: "10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {activeDrill.rowDef.key === "operating_profit_residual" ? "Expected Pulse" : "Accounting"}
                    </div>
                    <div style={{ fontSize: "16px", fontWeight: 700 }}>{fmtMoney(activeDrill.cell.accountingAmount, currency)}</div>
                  </div>
                  <div style={{ padding: "10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {activeDrill.rowDef.key === "operating_profit_residual"
                        ? "Missing from Pulse (Expected − Actual)"
                        : "Variance (Pulse − Accounting)"}
                    </div>
                    <div style={{ fontSize: "16px", fontWeight: 700 }}>{fmtMoney(activeDrill.cell.variance, currency)}</div>
                  </div>
                </div>

                {/* Contextual drilldowns */}
                {activeDrill.rowDef.key === "operating_profit_residual" && activeDrill.monthObj?.hasPl && (() => {
                  const cells = activeDrill.monthObj.cells || {};
                  const invRevVar = Number(cells.invoiced_vs_acct_revenue?.variance || 0);
                  const payeVar = Number(cells.staff_costs?.variance || 0);
                  const ohVar = Number(cells.overheads_expenses?.variance || 0);
                  const residualVar = Number(activeDrill.cell?.variance || 0);
                  const otherDiff = Math.round((residualVar - (-invRevVar + payeVar + ohVar)) * 100) / 100;

                  const explainCostEffect = (label, diff) => {
                    if (diff < -1) return `Pulse ${label} is ${fmtMoney(Math.abs(diff), currency)} lower than accounting P&L → makes Pulse profit ${fmtMoney(Math.abs(diff), currency)} higher than expected.`;
                    if (diff > 1) return `Pulse ${label} is ${fmtMoney(diff, currency)} higher than accounting P&L → ${fmtMoney(diff, currency)} of profit is missing from Pulse.`;
                    return `Aligned within ±${fmtMoney(1, currency)}.`;
                  };

                  const isSummaryRev = Boolean(clientData?.isSummaryRevenueMode);
                  const driverRows = [
                    {
                      key: "invoiced_vs_acct_revenue",
                      label: isSummaryRev
                        ? "Recognised revenue vs accounting P&L income"
                        : "Invoiced revenue vs accounting P&L income",
                      explanation:
                        invRevVar > 1
                          ? `Pulse ${isSummaryRev ? "recognised" : "invoiced"} revenue is ${fmtMoney(invRevVar, currency)} higher than accounting P&L → makes Pulse profit ${fmtMoney(invRevVar, currency)} higher than expected.`
                          : invRevVar < -1
                            ? `Pulse ${isSummaryRev ? "recognised" : "invoiced"} revenue is ${fmtMoney(Math.abs(invRevVar), currency)} lower than accounting P&L → ${fmtMoney(Math.abs(invRevVar), currency)} of profit is missing from Pulse.`
                            : `Aligned within ±${fmtMoney(1, currency)}.`,
                      profitImpact: -invRevVar,
                    },
                    {
                      key: "staff_costs",
                      label: "PAYE payroll (Pulse vs accounting P&L)",
                      explanation: explainCostEffect("PAYE payroll", payeVar),
                      profitImpact: payeVar,
                    },
                    {
                      key: "overheads_expenses",
                      label: "Overheads & expenses (Pulse vs accounting P&L)",
                      explanation: explainCostEffect("overheads", ohVar),
                      profitImpact: ohVar,
                    },
                  ];
                  const unmappedList = activeDrill.drilldown?.unmappedAccounts || [];
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#0f172a" }}>
                        What drives this variance in {activeDrill.monthObj.label}
                      </div>
                      <div style={{ fontSize: "11px", color: "#64748b", marginBottom: "8px" }}>
                        Positive (+) means accounting shows more profit than Pulse; negative (−) means Pulse shows higher profit than accounting supports.
                      </div>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                            <th style={{ padding: "6px", textAlign: "left" }}>Cause</th>
                            <th style={{ padding: "6px", textAlign: "right", whiteSpace: "nowrap" }}>Effect on missing profit</th>
                            <th style={{ padding: "6px", textAlign: "right" }}>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {driverRows.map((dr) => {
                            const targetDef = findMatrixRowDef(dr.key);
                            return (
                              <tr key={dr.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "7px 6px" }}>
                                  <div style={{ fontWeight: 600, color: "#0f172a" }}>{dr.label}</div>
                                  <div style={{ fontSize: "11px", color: "#475569", marginTop: "2px" }}>{dr.explanation}</div>
                                </td>
                                <td
                                  style={{
                                    padding: "7px 6px",
                                    textAlign: "right",
                                    fontWeight: 600,
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                    color: Math.abs(dr.profitImpact) > 1 ? "#b91c1c" : "#047857",
                                  }}
                                >
                                  {fmtMoney(dr.profitImpact, currency)}
                                </td>
                                <td style={{ padding: "7px 6px", textAlign: "right", whiteSpace: "nowrap" }}>
                                  {targetDef && (
                                    <button
                                      type="button"
                                      onClick={() => openCellDrill(targetDef, activeDrill.monthObj)}
                                      style={{
                                        padding: "3px 8px",
                                        fontSize: "11px",
                                        fontWeight: 600,
                                        background: "#eff6ff",
                                        color: "#0047AB",
                                        border: "1px solid #bfdbfe",
                                        borderRadius: "4px",
                                        cursor: "pointer",
                                      }}
                                    >
                                      Inspect
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                          {Math.abs(otherDiff) > 0.02 && (
                            <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px", color: "#475569" }}>Other / profit share / rounding</td>
                              <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {fmtMoney(otherDiff, currency)}
                              </td>
                              <td style={{ padding: "6px", textAlign: "right", color: "#94a3b8" }}>—</td>
                            </tr>
                          )}
                          <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 700 }}>
                            <td style={{ padding: "7px 6px" }}>Operating profit missing from Pulse</td>
                            <td
                              style={{
                                padding: "7px 6px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                color: Math.abs(residualVar) > 1 ? "#b91c1c" : "#047857",
                              }}
                            >
                              {fmtMoney(residualVar, currency)}
                            </td>
                            <td style={{ padding: "7px 6px" }} />
                          </tr>
                        </tbody>
                      </table>
                      {unmappedList.length > 0 && (
                        <div
                          style={{
                            marginTop: "8px",
                            padding: "8px 10px",
                            background: "#fffbeb",
                            border: "1px solid #fde68a",
                            borderRadius: "6px",
                            fontSize: "12px",
                            color: "#92400e",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "8px",
                            flexWrap: "wrap",
                          }}
                        >
                          <span>
                            {unmappedList.length} unmapped Income / Cost of sales account{unmappedList.length === 1 ? "" : "s"} in this month may cause mirror mismatches between Direct costs and Overheads.
                          </span>
                          {findMatrixRowDef("unmapped_accounts") && (
                            <button
                              type="button"
                              onClick={() => openCellDrill(findMatrixRowDef("unmapped_accounts"), activeDrill.monthObj)}
                              style={{
                                padding: "3px 8px",
                                fontSize: "11px",
                                fontWeight: 600,
                                background: "#ffffff",
                                color: "#92400e",
                                border: "1px solid #f59e0b",
                                borderRadius: "4px",
                                cursor: "pointer",
                              }}
                            >
                              Inspect unmapped
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {activeDrill.rowDef.key === "rev_phasing_bridge" && activeDrill.drilldown?.revPhasingJobs?.length > 0 && (
                  <div style={{ marginBottom: "16px" }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "6px" }}>Jobs driving revenue phasing in {activeDrill.monthObj.label}</div>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <th style={{ padding: "6px", textAlign: "left" }}>Job</th>
                          <th style={{ padding: "6px", textAlign: "right" }}>Recognised</th>
                          <th style={{ padding: "6px", textAlign: "right" }}>Invoiced</th>
                          <th style={{ padding: "6px", textAlign: "right" }}>Shift</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeDrill.drilldown.revPhasingJobs.slice(0, 25).map((j) => (
                          <tr key={j.jobId} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "6px" }}>{formatClientNameDisplay(j.customerName)} — {j.jobName}</td>
                            <td style={{ padding: "6px", textAlign: "right" }}>{fmtMoney(j.recognisedRevenue, currency)}</td>
                            <td style={{ padding: "6px", textAlign: "right" }}>{fmtMoney(j.invoicedRevenue, currency)}</td>
                            <td style={{ padding: "6px", textAlign: "right", fontWeight: 600 }}>{fmtMoney(j.phasingShift, currency)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeDrill.rowDef.key === "invoiced_vs_acct_revenue" && activeDrill.drilldown?.invoicedRevenueDetail && (() => {
                  const invDet = activeDrill.drilldown.invoicedRevenueDetail;
                  const acctOnly = invDet.accountingOnlyInvoices || [];
                  const pulseOnly = invDet.pulseOnlyInvoices || [];
                  const amtMismatch = invDet.amountMismatches || [];
                  const hasLiveForMonth = revInspect.periodYm === activeDrill.monthObj.ym && revInspect.data;
                  const bucketLabel = (b) => {
                    if (b === "revenue") return "Included in P&L revenue";
                    if (b === "unmapped_income") return "Unmapped income (included)";
                    if (b === "nonOpIncome") return "Non-operating income (excluded)";
                    if (b === "ignored") return "Ignored (excluded)";
                    return b || "Other";
                  };
                  return (
                    <div style={{ marginBottom: "16px", fontSize: "12px" }}>
                      {invDet.isSummaryRevenueMode && (
                        <div style={{ marginBottom: "10px", padding: "9px 12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "6px", color: "#1e40af" }}>
                          <strong>Summary revenue bucket mode:</strong> This client tracks monthly revenue totals rather than individual synced invoices, so Pulse recognised revenue ({fmtMoney(invDet.pulseRecognisedRevenue, currency)}) is compared directly against accounting P&amp;L income.
                        </div>
                      )}
                      <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "6px", border: "1px solid #e2e8f0", marginBottom: "10px", display: "grid", gap: "4px" }}>
                        {invDet.isSummaryRevenueMode ? (
                          <div><strong>Step 1 — Pulse recognised revenue:</strong> {fmtMoney(invDet.pulseRecognisedRevenue, currency)}</div>
                        ) : (
                          <>
                            <div><strong>Step 1 — Pulse confirmed invoices ({invDet.pulseInvoiceCount}):</strong> {fmtMoney(invDet.pulseInvoicedNet, currency)}</div>
                            <div><strong>Synced accounting invoices ({invDet.accountingInvoiceCount}, home currency):</strong> {fmtMoney(invDet.accountingInvoicesNet, currency)}</div>
                            <div style={{ fontWeight: 600, color: Math.abs(invDet.pulseVsAcctInvoicesDiff || 0) > 1 ? "#b91c1c" : "#047857" }}>
                              Invoice sync difference: {fmtMoney(invDet.pulseVsAcctInvoicesDiff, currency)}
                            </div>
                          </>
                        )}
                        <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "4px", paddingTop: "6px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <div>
                            <div><strong>Step 2 — Accounting P&amp;L income total:</strong> {fmtMoney(invDet.accountingPlRevenue, currency)}</div>
                            <div style={{ fontWeight: 600, color: Math.abs(invDet.nonInvoicePlRevenue) > 1 ? "#b91c1c" : "#047857" }}>
                              Non-invoice P&amp;L entries (unsynced credit notes, journals, direct receipts, non-op splits): {fmtMoney(invDet.nonInvoicePlRevenue, currency)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => loadLiveRevenueEntries(activeDrill.monthObj.ym)}
                            disabled={revInspect.loading}
                            style={{
                              padding: "5px 10px",
                              fontSize: "11px",
                              fontWeight: 600,
                              background: "#eff6ff",
                              color: "#0047AB",
                              border: "1px solid #bfdbfe",
                              borderRadius: "5px",
                              cursor: revInspect.loading ? "wait" : "pointer",
                            }}
                          >
                            {revInspect.loading ? "Checking..." : hasLiveForMonth ? "Refresh live entries" : "Inspect live accounting entries"}
                          </button>
                        </div>
                      </div>

                      {acctOnly.length > 0 && (
                        <div style={{ marginBottom: "10px" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#b91c1c" }}>
                            Unmatched accounting invoices (in accounting, not in Pulse)
                          </div>
                          {Number(invDet.ignoredAccountingOnlyCount || 0) > 0 && (
                            <div style={{ marginBottom: "6px", padding: "7px 10px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", color: "#334155", fontSize: "11.5px" }}>
                              {invDet.ignoredAccountingOnlyCount} {invDet.ignoredAccountingOnlyCount === 1 ? "item" : "items"} totalling{" "}
                              <strong>{fmtMoney(invDet.ignoredAccountingOnlyTotal || 0, currency)}</strong>{" "}
                              {invDet.ignoredAccountingOnlyCount === 1 ? "is" : "are"} permanently ignored in Pulse. These remain included in accounting totals for faithful reconciliation against your accounting software.
                            </div>
                          )}
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#fef2f2", borderBottom: "1px solid #fecaca" }}>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Invoice no</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Date</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Contact</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Status</th>
                                <th style={{ padding: "5px 6px", textAlign: "right" }}>Amount (home)</th>
                              </tr>
                            </thead>
                            <tbody>
                              {acctOnly.map((ai, idx) => (
                                <tr key={ai.id || `${ai.invoiceNumber}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9", background: ai.isIgnoredInPulse ? "#f8fafc" : undefined }}>
                                  <td style={{ padding: "5px 6px", fontWeight: 600 }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{ai.invoiceNumber}</span>
                                      {ai.isCreditNote && (
                                        <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b" }}>
                                          Credit note
                                        </span>
                                      )}
                                      {ai.isIgnoredInPulse && (
                                        <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#e2e8f0", color: "#334155" }}>
                                          Ignored in Pulse
                                        </span>
                                      )}
                                    </div>
                                    {ai.isCreditNote && Array.isArray(ai.allocatedInvoiceNumbers) && ai.allocatedInvoiceNumbers.length > 0 && (
                                      <div style={{ fontSize: "10.5px", fontWeight: 500, color: "#64748b", marginTop: "2px" }}>
                                        Allocated to: {ai.allocatedInvoiceNumbers.map((n) => `#${n}`).join(", ")}
                                      </div>
                                    )}
                                    {ai.isIgnoredInPulse && ai.ignoreReason && (
                                      <div style={{ fontSize: "10.5px", fontWeight: 500, color: "#64748b", marginTop: "2px" }}>
                                        Reason: {ai.ignoreReason}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{ padding: "5px 6px", color: "#64748b" }}>{ai.issueDate}</td>
                                  <td style={{ padding: "5px 6px" }}>{formatClientNameDisplay(ai.contactName)}</td>
                                  <td style={{ padding: "5px 6px", color: "#64748b" }}>{ai.status}</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(ai.amountHome, currency)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {pulseOnly.length > 0 && (
                        <div style={{ marginBottom: "10px" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#b45309" }}>
                            Unmatched Pulse invoices (in Pulse, not matched to accounting this month)
                          </div>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#fffbeb", borderBottom: "1px solid #fde68a" }}>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Ref</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Date</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Customer / job</th>
                                <th style={{ padding: "5px 6px", textAlign: "right" }}>Amount</th>
                              </tr>
                            </thead>
                            <tbody>
                              {pulseOnly.map((pi, idx) => (
                                <tr key={`${pi.invoiceRef}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "5px 6px", fontWeight: 600 }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{pi.invoiceRef}</span>
                                      {pi.isCreditNote && (
                                        <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b" }}>
                                          Credit note
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "5px 6px", color: "#64748b" }}>{pi.sendDate}</td>
                                  <td style={{ padding: "5px 6px" }}>{formatClientNameDisplay(pi.customerName)}{pi.jobName ? ` — ${pi.jobName}` : ""}</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(pi.amount, currency)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {amtMismatch.length > 0 && (
                        <div style={{ marginBottom: "10px" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#0f172a" }}>
                            Matched invoice amount differences
                          </div>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Invoice</th>
                                <th style={{ padding: "5px 6px", textAlign: "left" }}>Contact</th>
                                <th style={{ padding: "5px 6px", textAlign: "right" }}>Pulse</th>
                                <th style={{ padding: "5px 6px", textAlign: "right" }}>Accounting</th>
                                <th style={{ padding: "5px 6px", textAlign: "right" }}>Diff</th>
                              </tr>
                            </thead>
                            <tbody>
                              {amtMismatch.map((mm, idx) => (
                                <tr key={`${mm.invoiceNumber}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "5px 6px", fontWeight: 600 }}>{mm.invoiceNumber}</td>
                                  <td style={{ padding: "5px 6px" }}>{formatClientNameDisplay(mm.contactName)}</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right" }}>{fmtMoney(mm.pulseAmount, currency)}</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right" }}>{fmtMoney(mm.accountingAmount, currency)}</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right", fontWeight: 600 }}>{fmtMoney(mm.variance, currency)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {revInspect.periodYm === activeDrill.monthObj.ym && revInspect.loading && (
                        <div style={{ marginBottom: "10px", padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", display: "flex", alignItems: "center", gap: "8px", color: "#475569" }}>
                          <Spinner size={14} color="#0047AB" />
                          <span>Checking live credit notes, manual journals, and direct receipts...</span>
                        </div>
                      )}

                      {revInspect.periodYm === activeDrill.monthObj.ym && revInspect.error && (
                        <div style={{ marginBottom: "10px", padding: "8px 10px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", color: "#92400e" }}>
                          Could not load live accounting entries: {revInspect.error}
                        </div>
                      )}

                      {hasLiveForMonth && (
                        <div style={{ marginBottom: "10px" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#0f172a" }}>
                            Live non-invoice P&amp;L entries in {activeDrill.monthObj.label}
                          </div>
                          {(revInspect.data.entries || []).length > 0 ? (
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                              <thead>
                                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                  <th style={{ padding: "5px 6px", textAlign: "left" }}>Date</th>
                                  <th style={{ padding: "5px 6px", textAlign: "left" }}>Type</th>
                                  <th style={{ padding: "5px 6px", textAlign: "left" }}>Reference / contact</th>
                                  <th style={{ padding: "5px 6px", textAlign: "left" }}>Detail</th>
                                  <th style={{ padding: "5px 6px", textAlign: "right" }}>P&amp;L impact</th>
                                </tr>
                              </thead>
                              <tbody>
                                {revInspect.data.entries.map((en, idx) => (
                                  <tr key={`${en.type}-${en.reference}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                    <td style={{ padding: "5px 6px", color: "#64748b", whiteSpace: "nowrap" }}>{en.date}</td>
                                    <td style={{ padding: "5px 6px", fontWeight: 600 }}>{en.type}</td>
                                    <td style={{ padding: "5px 6px" }}>{en.reference}{en.contactOrNarration ? ` · ${en.contactOrNarration}` : ""}</td>
                                    <td style={{ padding: "5px 6px", color: "#475569" }}>{en.accountName}{en.description ? ` — ${en.description}` : ""}</td>
                                    <td style={{ padding: "5px 6px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: en.amount < 0 ? "#b91c1c" : "#047857" }}>
                                      {fmtMoney(en.amount, currency)}
                                    </td>
                                  </tr>
                                ))}
                                <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 700 }}>
                                  <td colSpan={4} style={{ padding: "5px 6px" }}>Total live non-invoice entries identified</td>
                                  <td style={{ padding: "5px 6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(revInspect.data.entriesTotal, currency)}
                                  </td>
                                </tr>
                              </tbody>
                            </table>
                          ) : Math.abs(invDet.nonInvoicePlRevenue) > 1 ? (
                            <div style={{ padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", color: "#475569" }}>
                              No credit notes, manual journals, or direct bank receipts matched in {activeDrill.monthObj.label}. Check Account Transactions → Sales in {revInspect.data.tool || "accounting"} for this month.
                            </div>
                          ) : null}
                          {(revInspect.data.warnings || []).length > 0 && (
                            <div style={{ marginTop: "4px", fontSize: "11px", color: "#b45309" }}>
                              {revInspect.data.warnings.join(" · ")}
                            </div>
                          )}
                        </div>
                      )}

                      {(invDet.plIncomeAccounts || []).length > 0 && (
                        <>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "6px" }}>
                            Accounting P&amp;L income accounts in {activeDrill.monthObj.label}
                          </div>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                <th style={{ padding: "6px", textAlign: "left" }}>Account</th>
                                <th style={{ padding: "6px", textAlign: "left" }}>Classification</th>
                                <th style={{ padding: "6px", textAlign: "right" }}>Amount</th>
                              </tr>
                            </thead>
                            <tbody>
                              {invDet.plIncomeAccounts.map((acc, idx) => (
                                <tr key={`${acc.bucket}-${acc.accountName}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "6px" }}>{acc.accountName}</td>
                                  <td style={{ padding: "6px", color: acc.bucket === "revenue" ? "#475569" : "#b45309", fontWeight: acc.bucket === "revenue" ? 400 : 600 }}>
                                    {bucketLabel(acc.bucket)}
                                  </td>
                                  <td style={{ padding: "6px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(acc.amount, currency)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </>
                      )}
                    </div>
                  );
                })()}

                {(activeDrill.rowDef.key === "staff_costs" || activeDrill.rowDef.key === "subcontractors_phasing") && activeDrill.drilldown?.staffDetail && (() => {
                  const stDet = activeDrill.drilldown.staffDetail;
                  const activeReclass = stDet.staffNonOpReclassification;
                  return (
                    <div style={{ marginBottom: "16px", fontSize: "12px" }}>
                      <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "6px", border: "1px solid #e2e8f0", marginBottom: "10px" }}>
                        <div><strong>Pulse PAYE payroll (net of bridged items):</strong> {fmtMoney(stDet.pulsePayrollStaff, currency)}</div>
                        <div>
                          <strong>Accounting P&amp;L PAYE payroll:</strong> {fmtMoney(stDet.accountingPayrollStaff, currency)}
                          {activeReclass && (
                            <span style={{ color: "#1d4ed8", marginLeft: "6px" }}>
                              ({fmtMoney(stDet.accountingPayrollStaffRaw, currency)} less {fmtMoney(activeReclass.amount, currency)} moved to non-operating)
                            </span>
                          )}
                        </div>
                        <div><strong>Pulse freelancers (Outgoings + job direct costs):</strong> {fmtMoney(stDet.pulseContractorsTotal, currency)} ({fmtMoney(stDet.pulseContractorsOutgoings, currency)} Outgoings + {fmtMoney(stDet.pulseJobDirectCostsInStaff, currency)} jobs)</div>
                        <div><strong>Accounting P&amp;L subcontractors:</strong> {fmtMoney(stDet.accountingContractors, currency)}</div>
                        <div style={{ marginTop: "4px", color: "#64748b" }}>
                          <strong>Bridged structurally:</strong> {fmtMoney(stDet.pulseDivsInPl, currency)} dividends in lieu of salary · {fmtMoney(stDet.pulseMakingUpCos, currency)} making up CoS
                        </div>
                      </div>
                      {(stDet.payrollComponentComparison?.hasPulseBreakdown && (stDet.payrollComponentComparison?.rows || []).length > 0) && (
                        <div style={{ marginBottom: "12px" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "6px", color: "#0f172a" }}>
                            Payroll component comparison (Pulse vs accounting P&amp;L)
                          </div>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                <th style={{ padding: "6px", textAlign: "left" }}>Component</th>
                                <th style={{ padding: "6px", textAlign: "right" }}>Pulse (Salaries)</th>
                                <th style={{ padding: "6px", textAlign: "right" }}>Accounting P&amp;L</th>
                                <th style={{ padding: "6px", textAlign: "right" }}>Difference</th>
                              </tr>
                            </thead>
                            <tbody>
                              {stDet.payrollComponentComparison.rows.map((pr) => (
                                <tr key={pr.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "6px" }}>
                                    <div style={{ fontWeight: 500, color: "#0f172a" }}>{pr.label}</div>
                                    {pr.note && (
                                      <div style={{ fontSize: "11px", color: "#1d4ed8", marginTop: "2px" }}>{pr.note}</div>
                                    )}
                                  </td>
                                  <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(pr.pulseAmount, currency)}
                                  </td>
                                  <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {fmtMoney(pr.accountingAmount, currency)}
                                  </td>
                                  <td
                                    style={{
                                      padding: "6px",
                                      textAlign: "right",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      color: Math.abs(pr.variance) > 1 ? "#b91c1c" : "#047857",
                                    }}
                                  >
                                    {fmtMoney(pr.variance, currency)}
                                  </td>
                                </tr>
                              ))}
                              <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 700 }}>
                                <td style={{ padding: "6px" }}>Total PAYE payroll</td>
                                <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                  {fmtMoney(stDet.pulsePayrollStaff, currency)}
                                </td>
                                <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                  {fmtMoney(stDet.accountingPayrollStaff, currency)}
                                </td>
                                <td
                                  style={{
                                    padding: "6px",
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                    color: Math.abs((stDet.pulsePayrollStaff || 0) - (stDet.accountingPayrollStaff || 0)) > 1 ? "#b91c1c" : "#047857",
                                  }}
                                >
                                  {fmtMoney((stDet.pulsePayrollStaff || 0) - (stDet.accountingPayrollStaff || 0), currency)}
                                </td>
                              </tr>
                            </tbody>
                          </table>
                          {(stDet.payrollComponentComparison?.eaSuggestion || stDet.payrollComponentComparison?.eaClaimedIsActual) && (
                            <div style={{ marginTop: "8px", padding: "10px 12px", borderRadius: "6px", background: stDet.payrollComponentComparison?.eaSuggestion ? "#eff6ff" : "#f0fdf4", border: `1px solid ${stDet.payrollComponentComparison?.eaSuggestion ? "#bfdbfe" : "#bbf7d0"}`, fontSize: "12px" }}>
                              {stDet.payrollComponentComparison?.eaSuggestion && (
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap", marginBottom: stDet.payrollComponentComparison?.eaClaimedIsActual ? "6px" : 0 }}>
                                  <div style={{ color: "#1e3a8a", lineHeight: 1.45 }}>
                                    Employer NI variance suggests actual Employment Allowance claimed in accounting is{" "}
                                    <strong>{fmtMoney(stDet.payrollComponentComparison.eaSuggestion.impliedEaAmount, currency)}</strong>{" "}
                                    (vs Pulse&apos;s{" "}
                                    <strong>{fmtMoney(stDet.payrollComponentComparison.eaSuggestion.currentPulseEaClaimed, currency)}</strong>).
                                  </div>
                                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                                    <button
                                      type="button"
                                      disabled={applyingEaSync}
                                      onClick={() => handleApplyEaActual(stDet.payrollComponentComparison.eaSuggestion.impliedEaAmount)}
                                      style={{
                                        padding: "5px 10px",
                                        borderRadius: "5px",
                                        border: "none",
                                        background: "#2563eb",
                                        color: "#fff",
                                        fontSize: "11.5px",
                                        fontWeight: 600,
                                        cursor: applyingEaSync ? "wait" : "pointer",
                                      }}
                                    >
                                      {applyingEaSync
                                        ? "Applying..."
                                        : stDet.payrollComponentComparison.eaSuggestion.impliedEaAmount === 0
                                          ? "Set EA to £0"
                                          : `Apply ${fmtMoney(stDet.payrollComponentComparison.eaSuggestion.impliedEaAmount, currency)} actual EA`}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {stDet.payrollComponentComparison?.eaClaimedIsActual && (
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                                  <span style={{ color: "#166534", fontWeight: 600 }}>
                                    Actual EA override active ({fmtMoney(stDet.payrollComponentComparison.eaClaimed, currency)})
                                  </span>
                                  <button
                                    type="button"
                                    disabled={applyingEaSync}
                                    onClick={() => handleApplyEaActual(0, { clear: true })}
                                    style={{
                                      padding: "4px 9px",
                                      borderRadius: "5px",
                                      border: "1px solid #cbd5e1",
                                      background: "#fff",
                                      color: "#475569",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      cursor: applyingEaSync ? "wait" : "pointer",
                                    }}
                                  >
                                    Revert to modelled
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                      {(stDet.accountingStaffAccounts || []).length > 0 && (
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", marginBottom: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                              <th style={{ padding: "6px", textAlign: "left" }}>Accounting nominal account</th>
                              <th style={{ padding: "6px", textAlign: "left" }}>Group</th>
                              <th style={{ padding: "6px", textAlign: "right" }}>Amount</th>
                              {activeDrill.rowDef.key === "staff_costs" && (
                                <th style={{ padding: "6px", textAlign: "right" }}>Action</th>
                              )}
                            </tr>
                          </thead>
                          <tbody>
                            {stDet.accountingStaffAccounts.map((sa, idx) => (
                              <tr key={`${sa.kind}-${sa.accountName}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "6px" }}>{sa.accountName}</td>
                                <td style={{ padding: "6px", color: "#64748b" }}>{sa.kind === "contractor" ? "Subcontractors" : "PAYE payroll"}</td>
                                <td style={{ padding: "6px", textAlign: "right", fontWeight: 600 }}>{fmtMoney(sa.amount, currency)}</td>
                                {activeDrill.rowDef.key === "staff_costs" && (
                                  <td style={{ padding: "6px", textAlign: "right" }}>
                                    {sa.kind === "payroll" && Number(sa.amount) > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setReclassAmount(String(sa.amount));
                                          setReclassLabel(`${sa.accountName} (director pension)`);
                                        }}
                                        style={{
                                          padding: "2px 7px",
                                          fontSize: "11px",
                                          background: "#eff6ff",
                                          color: "#0047AB",
                                          border: "1px solid #bfdbfe",
                                          borderRadius: "4px",
                                          cursor: "pointer",
                                        }}
                                      >
                                        Pre-fill
                                      </button>
                                    )}
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                      {activeDrill.rowDef.key === "staff_costs" && (
                        <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                          <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>
                            Reclassify one-off director pension / non-operating staff item
                          </div>
                          {activeReclass && (
                            <div style={{ marginBottom: "8px", padding: "8px 10px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "5px", color: "#1e40af" }}>
                              Active reclassification: <strong>{fmtMoney(activeReclass.amount, currency)}</strong> ({activeReclass.label}) moved to non-operating expenses.
                              {activeReclass.note && ` Note: ${activeReclass.note}`}
                            </div>
                          )}
                          <form onSubmit={handleSaveReclassification} style={{ display: "grid", gap: "8px" }}>
                            <div style={{ display: "grid", gridTemplateColumns: "140px 1fr", gap: "8px" }}>
                              <div>
                                <label style={{ display: "block", fontSize: "11px", fontWeight: 600, marginBottom: "3px" }}>Amount</label>
                                <input
                                  type="number"
                                  step="0.01"
                                  min="0.01"
                                  value={reclassAmount}
                                  onChange={(e) => setReclassAmount(e.target.value)}
                                  placeholder="40000.00"
                                  style={{ width: "100%", padding: "6px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", boxSizing: "border-box" }}
                                />
                              </div>
                              <div>
                                <label style={{ display: "block", fontSize: "11px", fontWeight: 600, marginBottom: "3px" }}>Description</label>
                                <input
                                  type="text"
                                  value={reclassLabel}
                                  onChange={(e) => setReclassLabel(e.target.value)}
                                  style={{ width: "100%", padding: "6px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", boxSizing: "border-box" }}
                                />
                              </div>
                            </div>
                            <div>
                              <label style={{ display: "block", fontSize: "11px", fontWeight: 600, marginBottom: "3px" }}>Note</label>
                              <input
                                type="text"
                                value={reclassNote}
                                onChange={(e) => setReclassNote(e.target.value)}
                                placeholder="e.g. Founder director pension contribution captured in Cashflow non-op expenses"
                                style={{ width: "100%", padding: "6px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", boxSizing: "border-box" }}
                              />
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                              {activeReclass ? (
                                <button
                                  type="button"
                                  onClick={handleClearReclassification}
                                  disabled={savingReclass}
                                  style={{
                                    padding: "6px 10px",
                                    fontSize: "11px",
                                    fontWeight: 600,
                                    background: "#ffffff",
                                    color: "#b91c1c",
                                    border: "1px solid #fecaca",
                                    borderRadius: "5px",
                                    cursor: "pointer",
                                  }}
                                >
                                  Remove reclassification
                                </button>
                              ) : <span />}
                              <button
                                type="submit"
                                disabled={savingReclass}
                                style={{
                                  padding: "6px 12px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  background: "#0047AB",
                                  color: "#ffffff",
                                  border: "none",
                                  borderRadius: "5px",
                                  cursor: savingReclass ? "wait" : "pointer",
                                }}
                              >
                                {savingReclass ? "Updating..." : "Move to non-operating"}
                              </button>
                            </div>
                          </form>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {activeDrill.rowDef.key === "pulse_structural_deductions" && activeDrill.drilldown?.pulseStructuralDetail && (
                  <div style={{ marginBottom: "16px", fontSize: "12px", background: "#f8fafc", padding: "10px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <div><strong>Dividends in lieu of salary (in Pulse P&amp;L):</strong> {fmtMoney(activeDrill.drilldown.pulseStructuralDetail.dividendsInLieuOfSalary, currency)}</div>
                    <div><strong>Scheduled Outgoings depreciation (bridged):</strong> {fmtMoney(activeDrill.drilldown.pulseStructuralDetail.scheduledDepreciation, currency)}</div>
                    <div><strong>Making up CoS top-up:</strong> {fmtMoney(activeDrill.drilldown.pulseStructuralDetail.makingUpCos, currency)}</div>
                    <div style={{ marginTop: "4px", fontWeight: 700 }}>
                      Net bridge deduction: {fmtMoney(activeDrill.drilldown.pulseStructuralDetail.totalStructuralDeductions, currency)}
                    </div>
                  </div>
                )}

                {(activeDrill.rowDef.key === "overheads_expenses" || activeDrill.rowDef.key === "direct_costs_billed") &&
                  (activeDrill.drilldown?.reclassifiedCosOverheads || []).length > 0 && (
                  <div style={{ marginBottom: "12px", fontSize: "12px", background: "#eff6ff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #bfdbfe", color: "#1e40af" }}>
                    <div style={{ fontWeight: 700, marginBottom: "4px" }}>
                      Aligned to Pulse Outgoings delivery %
                    </div>
                    {activeDrill.drilldown.reclassifiedCosOverheads.map((rc, idx) => (
                      <div key={idx}>
                        {rc.accountName} ({rc.accountingSection} in accounting → {Math.round((rc.pulseDeliveryPct || 0) * 100)}% delivery in Pulse): {fmtMoney(rc.amount, currency)}
                      </div>
                    ))}
                  </div>
                )}

                {["direct_costs_billed", "subcontractors_phasing", "cos_phasing_bridge", "subcontractor_phasing_bridge"].includes(activeDrill.rowDef.key) &&
                  (activeDrill.drilldown?.ignoredDirectCosts || []).length > 0 && (() => {
                    const ignRows = activeDrill.drilldown.ignoredDirectCosts || [];
                    const ignSummary = activeDrill.drilldown.ignoredDirectCostsSummary || {
                      count: ignRows.length,
                      total: ignRows.reduce((s, r) => s + (Number(r.amountHome) || 0), 0),
                    };
                    return (
                      <div style={{ marginBottom: "16px", fontSize: "12px" }}>
                        <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "4px", color: "#334155" }}>
                          Permanently ignored bills in Pulse (dated this month)
                        </div>
                        <div style={{ marginBottom: "6px", padding: "7px 10px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", color: "#334155", fontSize: "11.5px" }}>
                          {ignSummary.count} {ignSummary.count === 1 ? "bill" : "bills"} totalling{" "}
                          <strong>{fmtMoney(ignSummary.total || 0, currency)}</strong>{" "}
                          {ignSummary.count === 1 ? "is" : "are"} permanently ignored in Pulse. These remain included in accounting P&amp;L totals for faithful reconciliation against your accounting software.
                        </div>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1" }}>
                              <th style={{ padding: "5px 6px", textAlign: "left" }}>Date</th>
                              <th style={{ padding: "5px 6px", textAlign: "left" }}>Supplier</th>
                              <th style={{ padding: "5px 6px", textAlign: "left" }}>Details</th>
                              <th style={{ padding: "5px 6px", textAlign: "right" }}>Amount (home)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ignRows.map((bill, idx) => (
                              <tr key={bill.id || `${bill.displayRef}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9", background: "#f8fafc" }}>
                                <td style={{ padding: "5px 6px", color: "#64748b", whiteSpace: "nowrap" }}>{bill.txnDate || "—"}</td>
                                <td style={{ padding: "5px 6px", fontWeight: 600 }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                    <span>{bill.supplierName}</span>
                                    {bill.costSubtype === "contractors" && (
                                      <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#eff6ff", color: "#1d4ed8" }}>
                                        Contractor
                                      </span>
                                    )}
                                    {bill.costSubtype === "passthrough" && (
                                      <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#f0fdf4", color: "#15803d" }}>
                                        Pass-through
                                      </span>
                                    )}
                                    <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#e2e8f0", color: "#334155" }}>
                                      Ignored in Pulse
                                    </span>
                                  </div>
                                  {bill.ignoreReason && (
                                    <div style={{ fontSize: "10.5px", fontWeight: 500, color: "#64748b", marginTop: "2px" }}>
                                      Reason: {bill.ignoreReason}
                                    </div>
                                  )}
                                </td>
                                <td style={{ padding: "5px 6px", color: "#475569" }}>
                                  {[bill.accountName, bill.description || bill.displayRef].filter(Boolean).join(" — ") || "—"}
                                </td>
                                <td style={{ padding: "5px 6px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                                  {fmtMoney(bill.amountHome, currency)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })()}

                {activeDrill.rowDef.key === "overheads_expenses" && activeDrill.drilldown?.overheadCategoryRows?.length > 0 && (() => {
                  const catRows = activeDrill.drilldown.overheadCategoryRows;
                  const hasReconCol = catRows.some((c) => Math.abs(Number(c.reconAdjustmentAmount || 0)) > 0.005);
                  const totPulse = catRows.reduce((s, c) => s + Number(c.pulseAmount || 0), 0);
                  const totAcctPl = catRows.reduce((s, c) => s + Number(c.accountingPlAmount ?? c.accountingAmount ?? 0), 0);
                  const totRecon = catRows.reduce((s, c) => s + Number(c.reconAdjustmentAmount || 0), 0);
                  const totDiff = catRows.reduce((s, c) => s + Number(c.variance || 0), 0);
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      {activeDrill.drilldown?.reconAdjustmentsSummary && (
                        <div style={{ marginBottom: "8px", fontSize: "12px", background: "#f8fafc", padding: "8px 10px", borderRadius: "6px", border: "1px solid #e2e8f0", color: "#334155" }}>
                          <strong>Overhead recon adjustments included:</strong> {fmtMoney(activeDrill.drilldown.reconAdjustmentsSummary.overheadsTotal, currency)}
                          {Math.abs(activeDrill.drilldown.reconAdjustmentsSummary.cosTotal || 0) > 0.01 &&
                            ` (CoS recon adjustments ${fmtMoney(activeDrill.drilldown.reconAdjustmentsSummary.cosTotal, currency)} routed to Direct costs)`}
                          {Math.abs(activeDrill.drilldown.reconAdjustmentsSummary.pulseScheduledDepreciation || 0) > 0.01 &&
                            ` · Pulse depreciation ${fmtMoney(activeDrill.drilldown.reconAdjustmentsSummary.pulseScheduledDepreciation, currency)} bridged separately`}
                        </div>
                      )}
                      <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "6px" }}>
                        {hasReconCol
                          ? "Category breakdown (Pulse vs accounting P&L + recon)"
                          : "Category breakdown (Pulse vs accounting P&L)"}
                      </div>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                            <th style={{ padding: "6px", textAlign: "left" }}>Category</th>
                            <th style={{ padding: "6px", textAlign: "right" }}>Pulse</th>
                            <th style={{ padding: "6px", textAlign: "right" }}>Accounting P&amp;L</th>
                            {hasReconCol && <th style={{ padding: "6px", textAlign: "right" }}>Recon adj</th>}
                            <th style={{ padding: "6px", textAlign: "right" }}>Diff</th>
                          </tr>
                        </thead>
                        <tbody>
                          {catRows.slice(0, 40).map((cat) => (
                            <tr key={cat.category} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px" }}>{cat.category}</td>
                              <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {fmtMoney(cat.pulseAmount, currency)}
                              </td>
                              <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {fmtMoney(cat.accountingPlAmount ?? cat.accountingAmount, currency)}
                              </td>
                              {hasReconCol && (
                                <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                                  {fmtMoney(cat.reconAdjustmentAmount || 0, currency)}
                                </td>
                              )}
                              <td
                                style={{
                                  padding: "6px",
                                  textAlign: "right",
                                  fontWeight: 600,
                                  fontVariantNumeric: "tabular-nums",
                                  color: Math.abs(Number(cat.variance || 0)) > 1 ? "#b91c1c" : "#047857",
                                }}
                              >
                                {fmtMoney(cat.variance, currency)}
                              </td>
                            </tr>
                          ))}
                          <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 700 }}>
                            <td style={{ padding: "6px" }}>Total</td>
                            <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                              {fmtMoney(totPulse, currency)}
                            </td>
                            <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                              {fmtMoney(totAcctPl, currency)}
                            </td>
                            {hasReconCol && (
                              <td style={{ padding: "6px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {fmtMoney(totRecon, currency)}
                              </td>
                            )}
                            <td
                              style={{
                                padding: "6px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                color: Math.abs(totDiff) > 1 ? "#b91c1c" : "#047857",
                              }}
                            >
                              {fmtMoney(totDiff, currency)}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  );
                })()}

                {activeDrill.rowDef.key === "unmapped_accounts" && (
                  <div style={{ marginBottom: "16px", fontSize: "12px" }}>
                    {(activeDrill.drilldown?.unmappedAccounts || []).length === 0 ? (
                      <div style={{ color: "#047857" }}>No unmapped Income or Cost of sales accounts in this month.</div>
                    ) : (
                      <ul style={{ margin: 0, paddingLeft: "18px" }}>
                        {activeDrill.drilldown.unmappedAccounts.map((u, idx) => (
                          <li key={idx}>
                            <strong>{u.accountName}</strong> ({u.section}): {fmtMoney(u.amount, currency)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {activeDrill.rowDef.key === "closing_bank_balance" && activeDrill.drilldown?.bankAccountsComparison && (
                  <div style={{ marginBottom: "16px" }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, marginBottom: "6px" }}>Balance sheet bank accounts</div>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <th style={{ padding: "6px", textAlign: "left" }}>Account</th>
                          <th style={{ padding: "6px", textAlign: "center" }}>Included</th>
                          <th style={{ padding: "6px", textAlign: "right" }}>Accounting BS balance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(activeDrill.drilldown.bankAccountsComparison.accountingAccounts || []).map((ba) => (
                          <tr key={ba.accountId || ba.name} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "6px" }}>{ba.name}</td>
                            <td style={{ padding: "6px", textAlign: "center" }}>{ba.included ? "Yes" : "Excluded"}</td>
                            <td style={{ padding: "6px", textAlign: "right", fontWeight: 600 }}>{fmtMoney(ba.balance, currency)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeDrill.rowDef.key === "dividends_and_drawings" && activeDrill.drilldown?.dividendsComparison && (() => {
                  const dc = activeDrill.drilldown.dividendsComparison;
                  const pSum = clientData?.periodSummaries || {};
                  return (
                    <div style={{ marginBottom: "16px", fontSize: "12px" }}>
                      <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "6px", border: "1px solid #e2e8f0", marginBottom: "10px", display: "grid", gap: "4px" }}>
                        <div><strong>Pulse dividends:</strong> {fmtMoney(dc.pulseDividends, currency)}</div>
                        <div><strong>Balance sheet equity dividends movement:</strong> {fmtMoney(dc.accountingDividendsMovement, currency)}</div>
                        <div><strong>Director loan / drawings movement (DLA):</strong> {fmtMoney(dc.accountingDlaMovement, currency)}</div>
                        <div><strong>Combined accounting drawings (Equity + DLA):</strong> {fmtMoney(dc.accountingCombinedDrawings, currency)}</div>
                        <div style={{ fontWeight: 600, color: Math.abs(dc.combinedVariance || 0) <= 1 ? "#047857" : "#334155" }}>
                          Variance vs combined drawings: {fmtMoney(dc.combinedVariance, currency)}
                        </div>
                        {dc.likelyDlaCoded && (
                          <div style={{ marginTop: "4px", padding: "6px 8px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "5px", color: "#1d4ed8", fontWeight: 600 }}>
                            Equity dividends + director loan movement matches Pulse dividends within ±{currency}1.00 — dividends appear coded to the Director&apos;s Loan Account.
                          </div>
                        )}
                      </div>
                      {(pSum.currentFy?.bsCount > 0 || pSum.last12m?.bsCount > 0) && (
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                              <th style={{ padding: "6px", textAlign: "left" }}>Cumulative window</th>
                              <th style={{ padding: "6px", textAlign: "right" }}>Pulse</th>
                              <th style={{ padding: "6px", textAlign: "right" }}>Equity divs</th>
                              <th style={{ padding: "6px", textAlign: "right" }}>Combined (+ DLA)</th>
                              <th style={{ padding: "6px", textAlign: "right" }}>Combined diff</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[
                              { label: "Current FY", data: pSum.currentFy },
                              { label: "Last 12 months", data: pSum.last12m },
                            ].filter((r) => r.data?.bsCount > 0).map((r) => {
                              const d = r.data.dividends;
                              return (
                                <tr key={r.label} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "6px", fontWeight: 600 }}>{r.label} ({r.data.bsCount}m)</td>
                                  <td style={{ padding: "6px", textAlign: "right" }}>{fmtMoney(d.pulseDividends, currency)}</td>
                                  <td style={{ padding: "6px", textAlign: "right" }}>{fmtMoney(d.acctDividends, currency)}</td>
                                  <td style={{ padding: "6px", textAlign: "right" }}>{fmtMoney(d.acctCombinedDrawings, currency)}</td>
                                  <td style={{ padding: "6px", textAlign: "right", fontWeight: 700, color: Math.abs(d.combinedVariance) <= 1 ? "#047857" : "#b91c1c" }}>
                                    {fmtMoney(d.combinedVariance, currency)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                  );
                })()}
              </>
            )}

            {/* Sign-off section */}
            {(activeDrill.kind === "job_lifetime" ||
              (activeDrill.cell?.status &&
                ["unexplained_variance", "signed_off", "drifted_since_signoff", "explained_timing"].includes(activeDrill.cell.status))) && (
              <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "14px", marginTop: "10px" }}>
                <div style={{ fontSize: "13px", fontWeight: 700, marginBottom: "8px", color: "#0f172a" }}>
                  Variance sign-off
                </div>
                {(activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.signoff : activeDrill.cell.signoff) && (
                  <div style={{ marginBottom: "10px", padding: "8px 10px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "6px", fontSize: "12px", color: "#1e40af" }}>
                    Signed off by {(activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.signoff : activeDrill.cell.signoff).signed_off_by} on{" "}
                    {fmtTimestamp((activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.signoff : activeDrill.cell.signoff).signed_off_at)} at variance{" "}
                    {fmtMoney((activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.signoff : activeDrill.cell.signoff).signed_off_variance, currency)}.
                  </div>
                )}
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <div>
                    <label style={{ display: "block", fontSize: "12px", fontWeight: 600, marginBottom: "4px" }}>Reason</label>
                    <select
                      value={signoffReason}
                      onChange={(e) => setSignoffReason(e.target.value)}
                      style={{ width: "100%", padding: "7px 10px", fontSize: "13px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                    >
                      {REASON_TAGS.map((tag) => (
                        <option key={tag} value={tag}>{tag}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ display: "block", fontSize: "12px", fontWeight: 600, marginBottom: "4px" }}>Note</label>
                    <textarea
                      rows={2}
                      value={signoffNote}
                      onChange={(e) => setSignoffNote(e.target.value)}
                      placeholder="Optional explanation for audit trail..."
                      style={{ width: "100%", padding: "7px 10px", fontSize: "13px", borderRadius: "6px", border: "1px solid #cbd5e1", boxSizing: "border-box" }}
                    />
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px" }}>
                    {(activeDrill.kind === "job_lifetime" ? activeDrill.jobIssue.signoff : activeDrill.cell.signoff) ? (
                      <button
                        type="button"
                        onClick={handleClearSignoff}
                        disabled={savingSignoff}
                        style={{
                          padding: "7px 12px",
                          fontSize: "12px",
                          fontWeight: 600,
                          background: "#ffffff",
                          color: "#b91c1c",
                          border: "1px solid #fecaca",
                          borderRadius: "6px",
                          cursor: "pointer",
                        }}
                      >
                        Remove sign-off
                      </button>
                    ) : <span />}
                    <button
                      type="button"
                      onClick={handleSaveSignoff}
                      disabled={savingSignoff}
                      style={{
                        padding: "8px 14px",
                        fontSize: "13px",
                        fontWeight: 600,
                        background: "#0047AB",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        cursor: savingSignoff ? "wait" : "pointer",
                      }}
                    >
                      {savingSignoff ? "Saving..." : "Sign off variance"}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
