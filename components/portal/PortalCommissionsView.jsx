import React, { useState, useEffect, useMemo, useRef } from "react";
import DeferredSearchInput from "../DeferredSearchInput";
import JobCommissionsModal from "../JobCommissionsModal";
import { PortalTableSkeleton } from "../Skeleton";
import { useClientCommissions } from "../../hooks/useClientCommissions";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { usePortalTableViewportMaxHeight } from "../../hooks/usePortalTableViewportMaxHeight";
import { readPortalSearchParams, syncPortalViewParams } from "../../utils/portalUrlState";
import { downloadCsv, sanitizeSpreadsheetTerms, toSheetDateFormat, isNoEndDateSentinel } from "../../utils/helpers";

const TRIGGER_LABELS = {
  on_client_payment: "When client pays invoice",
  on_client_invoice: "When invoice is sent",
  on_confirmation: "100% on confirmation",
  monthly_spread: "Spread evenly over months",
  custom_split: "Custom milestone split",
};

function getBasisLabel(calcBasis, isJobCosting = false) {
  if (calcBasis === "fixed_amount") return "Fixed amount";
  if (calcBasis === "pct_gross_margin") {
    return isJobCosting ? "Percentage of revenue minus external costs" : "Percentage of revenue minus direct costs";
  }
  return "Percentage of full revenue";
}

const RETAINER_MODE_LABELS = {
  ongoing: "Ongoing",
  first_x_months: "First X months",
  one_off: "One-off finder's fee",
};

const STATUS_BADGES = {
  payable: { bg: "#fef3c7", color: "#92400e", border: "#fde68a", label: "Payable now" },
  scheduled: { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1", label: "Scheduled" },
  pipeline: { bg: "#e0f2fe", color: "#0369a1", border: "#bae6fd", label: "Pipeline forecast" },
  invoiced: { bg: "#eef2ff", color: "#3730a3", border: "#c7d2fe", label: "Bill received" },
  paid: { bg: "#dcfce7", color: "#166534", border: "#bbf7d0", label: "Paid" },
  cancelled: { bg: "#fef2f2", color: "#991b1b", border: "#fecaca", label: "Cancelled" },
};

function fmtMoney(val, currencySymbol = "£", thousandsSeparator = ",") {
  const n = Number(val) || 0;
  const abs = Math.abs(n);
  const fixed = abs.toFixed(2);
  const [intPart, decPart] = fixed.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSeparator || ",");
  const formatted = decPart === "00" ? grouped : `${grouped}.${decPart}`;
  return `${n < 0 ? "-" : ""}${currencySymbol}${formatted}`;
}

function fmtYm(ym) {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "Unscheduled";
  const [y, m] = ym.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[(m - 1) % 12] || m} ${y}`;
}

function formatRuleText(agr, currencySymbol, thousandsSeparator, isClientJobCosting = false) {
  if (!agr) return "-";
  if (agr.calcBasis === "fixed_amount") {
    return fmtMoney(agr.fixedAmount, currencySymbol, thousandsSeparator);
  }
  const pct = Math.round((Number(agr.ratePct) || 0) * 10000) / 100;
  if (agr.calcBasis === "pct_gross_margin") {
    const isJc = Boolean(agr.isJobCosting ?? isClientJobCosting);
    return `${pct}% net of ${isJc ? "ext. costs" : "direct costs"}`;
  }
  return `${pct}% fee`;
}

function formatPayeeType(payeeType) {
  if (payeeType === "employee") return "Employee";
  if (payeeType === "contractor") return "External payee";
  return "Unlinked";
}

function fmtPulseDate(val, fallback = "—") {
  if (!val) return fallback;
  if (isNoEndDateSentinel(val)) return "No end date";
  return toSheetDateFormat(val) || fallback;
}

function renderDealTypeBadge(isRet) {
  return (
    <span
      style={{
        display: "inline-block",
        fontSize: "11px",
        fontWeight: 600,
        padding: "1px 7px",
        borderRadius: "999px",
        lineHeight: "1.35",
        whiteSpace: "nowrap",
        background: isRet ? "#eff6ff" : "#f1f5f9",
        color: isRet ? "#1d4ed8" : "#475569",
        border: isRet ? "1px solid #bfdbfe" : "1px solid #e2e8f0",
      }}
    >
      {isRet ? "Retainer" : "Project"}
    </span>
  );
}

export default function PortalCommissionsView({
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReadOnly = false,
  isSeniorRestricted = false,
  isSysAdmin = false,
  hideHeader = false,
  syncUrl = true,
  externalReloadTick = 0,
  onNavigateToJob = null,
  onCommissionsChanged = null,
  initialSection = "agreements",
}) {
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const { maxHeightStyle } = usePortalTableViewportMaxHeight();

  const [section, setSection] = useState(initialSection === "schedule" ? "schedule" : "agreements"); // agreements | schedule
  const [statusFilter, setStatusFilter] = useState("all");
  const [payeeFilter, setPayeeFilter] = useState("all");
  const [monthFilter, setMonthFilter] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [sortBy, setSortBy] = useState("monthAsc");

  const [modalOpen, setModalOpen] = useState(false);
  const [modalDeal, setModalDeal] = useState(null);
  const [busyInstId, setBusyInstId] = useState(null);
  const [confirmDeleteAgrId, setConfirmDeleteAgrId] = useState(null);
  const [deletingAgrId, setDeletingAgrId] = useState(null);
  const [banner, setBanner] = useState(null);

  useEffect(() => {
    if (!syncUrl || typeof window === "undefined") {
      setUrlHydratedKey(hydrateKey);
      return;
    }
    const params = readPortalSearchParams();
    const sec = params.get("section");
    setSection(sec === "agreements" || sec === "schedule" ? sec : "agreements");
    const st = params.get("status");
    setStatusFilter(
      st && ["all", "payable", "scheduled", "pipeline", "invoiced", "paid"].includes(st) ? st : "all"
    );
    const py = params.get("payee");
    setPayeeFilter(py || "all");
    const mo = params.get("month");
    setMonthFilter(mo || "all");
    const q = params.get("q");
    setSearchTerm(q || "");
    const sort = params.get("sort");
    setSortBy(
      sort && ["monthAsc", "monthDesc", "amountDesc", "amountAsc", "payeeAsc", "payeeDesc"].includes(sort)
        ? sort
        : "monthAsc"
    );
    setUrlHydratedKey(hydrateKey);
  }, [syncUrl, hydrateKey]);

  useEffect(() => {
    if (!syncUrl || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("commissions", {
      section: section !== "agreements" ? section : "",
      status: statusFilter !== "all" ? statusFilter : "",
      payee: payeeFilter !== "all" ? payeeFilter : "",
      month: monthFilter !== "all" ? monthFilter : "",
      q: searchTerm.trim(),
      sort: sortBy !== "monthAsc" ? sortBy : "",
    });
  }, [syncUrl, urlHydratedKey, hydrateKey, section, statusFilter, payeeFilter, monthFilter, searchTerm, sortBy]);

  const {
    data,
    setData,
    loading,
    error,
    reload,
  } = useClientCommissions({
    clientId,
    clientName,
    surface: "portal",
    isSeniorRestricted,
    enabled: Boolean(clientId) && !isSeniorRestricted,
  });

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (externalReloadTick > 0) {
      reloadRef.current?.({ silent: true });
    }
  }, [externalReloadTick]);

  const agreements = useMemo(() => (Array.isArray(data?.agreements) ? data.agreements : []), [data]);
  const instalments = useMemo(() => (Array.isArray(data?.instalments) ? data.instalments : []), [data]);
  const deals = useMemo(() => (Array.isArray(data?.deals) ? data.deals : []), [data]);
  const isJobCostingClient = Boolean(data?.isJobCosting);
  const summary = data?.summary || {
    totalPayable: 0,
    totalScheduled: 0,
    totalPipelineWeighted: 0,
    totalPaid: 0,
    unlinkedCount: 0,
  };

  const agreementsById = useMemo(() => new Map(agreements.map((a) => [a.id, a])), [agreements]);
  const dealsByJobOrSeries = useMemo(() => {
    const bySeries = new Map();
    const byJob = new Map();
    for (const d of deals) {
      if (d.retainerSeriesId) bySeries.set(d.retainerSeriesId, d);
      if (d.jobId) byJob.set(d.jobId, d);
    }
    return { bySeries, byJob };
  }, [deals]);

  const distinctMonths = useMemo(() => {
    const set = new Set();
    for (const inst of instalments) {
      if (inst.scheduledYm) set.add(inst.scheduledYm);
    }
    return Array.from(set).sort();
  }, [instalments]);

  const distinctPayees = useMemo(() => {
    const map = new Map();
    for (const agr of agreements) {
      const label = String(agr.payeeDisplayName || "").trim();
      if (label) map.set(label, label);
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [agreements]);

  const filteredInstalments = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = instalments.filter((inst) => {
      if (statusFilter !== "all" && inst.status !== statusFilter) return false;
      if (monthFilter !== "all" && inst.scheduledYm !== monthFilter) return false;
      if (payeeFilter !== "all" && String(inst.payeeDisplayName || "") !== payeeFilter) return false;
      if (q) {
        const agr = agreementsById.get(inst.commissionId);
        const isRet = Boolean(inst.isRetainer ?? agr?.isRetainer ?? inst.retainerSeriesId ?? agr?.retainerSeriesId);
        const hay = `${inst.payeeDisplayName || ""} ${inst.customerName || ""} ${inst.jobName || ""} ${inst.description || ""} ${isRet ? "retainer" : "project"}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === "amountDesc") return (Number(b.effectiveAmount) || 0) - (Number(a.effectiveAmount) || 0);
      if (sortBy === "amountAsc") return (Number(a.effectiveAmount) || 0) - (Number(b.effectiveAmount) || 0);
      if (sortBy === "payeeAsc") return String(a.payeeDisplayName || "").localeCompare(String(b.payeeDisplayName || ""));
      if (sortBy === "payeeDesc") return String(b.payeeDisplayName || "").localeCompare(String(a.payeeDisplayName || ""));
      if (sortBy === "monthDesc") return String(b.scheduledYm || "").localeCompare(String(a.scheduledYm || ""));
      return String(a.scheduledYm || "9999-99").localeCompare(String(b.scheduledYm || "9999-99"));
    });
  }, [instalments, statusFilter, monthFilter, payeeFilter, searchTerm, sortBy, agreementsById]);

  const filteredAgreements = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return agreements.filter((agr) => {
      if (payeeFilter !== "all" && String(agr.payeeDisplayName || "") !== payeeFilter) return false;
      if (q) {
        const isRet = Boolean(agr.isRetainer || agr.retainerSeriesId);
        const hay = `${agr.payeeDisplayName || ""} ${agr.customerName || ""} ${agr.jobName || ""} ${agr.projectCode || ""} ${isRet ? "retainer" : "project"}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [agreements, payeeFilter, searchTerm]);

  const filteredTotal = useMemo(
    () => filteredInstalments.reduce((sum, inst) => sum + (Number(inst.effectiveAmount) || 0), 0),
    [filteredInstalments]
  );

  const openModalForAgreement = (agr) => {
    if (!agr) {
      setModalDeal(null);
      setModalOpen(true);
      return;
    }
    const matchedDeal =
      (agr.retainerSeriesId && dealsByJobOrSeries.bySeries.get(agr.retainerSeriesId)) ||
      (agr.jobId && dealsByJobOrSeries.byJob.get(agr.jobId)) || {
        jobId: agr.jobId || null,
        retainerSeriesId: agr.retainerSeriesId || null,
        tabType: agr.tabType || "confirmed",
        isRetainer: Boolean(agr.isRetainer || agr.retainerSeriesId),
        customerName: agr.customerName || "",
        jobName: agr.jobName || "",
        projectCode: agr.projectCode || "",
      };
    setModalDeal(matchedDeal);
    setModalOpen(true);
  };

  const handleMarkPaid = async (inst) => {
    if (isReadOnly || !clientId) return;
    setBusyInstId(inst.id);
    setBanner(null);
    try {
      const res = await fetch("/api/portal/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "override_instalments",
          clientId,
          clientName,
          overrides: [{ id: inst.id, status: "paid" }],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed updating commission status.");
      if (typeof setData === "function" && Array.isArray(json?.agreements)) setData(json);
      else reload({ silent: true });
      onCommissionsChanged?.();
      setBanner({ type: "success", message: `Marked commission for ${inst.payeeDisplayName} as paid.` });
    } catch (err) {
      setBanner({ type: "error", message: sanitizeSpreadsheetTerms(err?.message || "Failed updating commission status.") });
    } finally {
      setBusyInstId(null);
    }
  };

  const handleDeleteAgreement = async (agrId) => {
    if (isReadOnly || !clientId) return;
    setDeletingAgrId(agrId);
    setBanner(null);
    try {
      const res = await fetch("/api/portal/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_commission",
          clientId,
          clientName,
          commissionId: agrId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed deleting commission agreement.");
      setConfirmDeleteAgrId(null);
      if (typeof setData === "function" && Array.isArray(json?.agreements)) setData(json);
      else reload({ silent: true });
      onCommissionsChanged?.();
      setBanner({ type: "success", message: "Commission agreement deleted." });
    } catch (err) {
      setBanner({ type: "error", message: sanitizeSpreadsheetTerms(err?.message || "Failed deleting commission.") });
    } finally {
      setDeletingAgrId(null);
    }
  };

  const handleDownloadCsv = () => {
    const headers = ["Month", "Pay date", "Payee", "Type", "Customer", "Job", "Rule", "Trigger", "Status", "Effective amount"];
    const items = filteredInstalments.map((inst) => {
      const agr = agreementsById.get(inst.commissionId);
      return [
        inst.scheduledYm || "",
        fmtPulseDate(inst.paymentDate, ""),
        inst.payeeDisplayName || "",
        formatPayeeType(inst.payeeType),
        inst.customerName || "",
        inst.jobName || "",
        agr ? formatRuleText(agr, currencySymbol, thousandsSeparator) : "",
        agr ? TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger : "",
        STATUS_BADGES[inst.status]?.label || inst.status || "",
        Number(inst.effectiveAmount || 0).toFixed(2),
      ];
    });
    const safeClient = String(clientName || "client").replace(/[^a-zA-Z0-9_-]+/g, "_");
    downloadCsv(`commissions_${safeClient}.csv`, headers, items);
  };

  if (isSeniorRestricted) {
    return (
      <div style={{ padding: "24px", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", color: "#475569", fontSize: "14px" }}>
        Detailed commissions tracking is unavailable for your permission level. Aggregate commission totals remain visible on each job summary.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {!hideHeader && (
        <div className="portal-page-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
          <div className="portal-title-row" style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <h2 style={{ margin: 0, fontSize: "1.35rem", fontWeight: 700, color: "#0047AB" }}>
              Commissions
            </h2>
            {data && (
              <span style={{ fontSize: "12px", fontWeight: 600, padding: "3px 9px", borderRadius: "999px", background: "#eef2ff", color: "#3730a3" }}>
                {agreements.length} agreements
              </span>
            )}
            {data?.settings?.pnlRecognitionMode === "job_duration" && (
              <span style={{ fontSize: "12px", fontWeight: 600, padding: "3px 9px", borderRadius: "999px", background: "#ecfdf5", color: "#065f46" }}>
                P&amp;L recognition: Spread across job duration
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              className="refresh-btn no-click-spinner"
              onClick={() => reload()}
              disabled={loading}
              title="Refresh commissions"
              style={{
                background: "transparent",
                border: "none",
                cursor: "pointer",
                padding: "6px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#0047AB",
                borderRadius: "50%",
              }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M23 4v6h-6" />
                <path d="M1 20v-6h6" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            </button>

            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={filteredInstalments.length === 0}
              title="Download CSV"
              style={{
                background: "transparent",
                border: "none",
                cursor: filteredInstalments.length === 0 ? "default" : "pointer",
                padding: "6px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: filteredInstalments.length === 0 ? "#94a3b8" : "#0047AB",
                borderRadius: "50%",
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {banner && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "10px 14px",
            borderRadius: "8px",
            background: banner.type === "error" ? "#fef2f2" : "#f0fdf4",
            border: `1px solid ${banner.type === "error" ? "#fecaca" : "#bbf7d0"}`,
            color: banner.type === "error" ? "#991b1b" : "#166534",
            fontSize: "13px",
            fontWeight: 500,
          }}
        >
          <span>{banner.message}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            style={{ background: "none", border: "none", cursor: "pointer", fontSize: "16px", color: "inherit" }}
            aria-label="Dismiss message"
          >
            ×
          </button>
        </div>
      )}

      {error && (
        <div style={{ padding: "12px 16px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "13px" }}>
          {sanitizeSpreadsheetTerms(error)}
        </div>
      )}

      {loading && !data ? (
        <PortalTableSkeleton title="Commissions" columns={6} />
      ) : data && data.schemaReady === false ? (
        <div style={{ padding: "16px 20px", borderRadius: "10px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "13.5px" }}>
          Commissions tracking is not enabled yet for this workspace.
        </div>
      ) : (
        <>
          {/* 4 KPI Cards */}
          <div className="portal-kpi-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
            <button
              type="button"
              className="portal-kpi-card"
              onClick={() => { setSection("schedule"); setStatusFilter((p) => (p === "payable" ? "all" : "payable")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "payable" && section === "schedule" ? "#fffbeb" : "#ffffff",
                border: statusFilter === "payable" && section === "schedule" ? "1px solid #d97706" : "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "10px 14px",
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#92400e", marginBottom: "2px" }}>Payable now</div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#78350f", lineHeight: 1.15 }}>
                {fmtMoney(summary.totalPayable, currencySymbol, thousandsSeparator)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Ready for payout</div>
            </button>

            <button
              type="button"
              className="portal-kpi-card"
              onClick={() => { setSection("schedule"); setStatusFilter((p) => (p === "scheduled" ? "all" : "scheduled")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "scheduled" && section === "schedule" ? "#f8fafc" : "#ffffff",
                border: statusFilter === "scheduled" && section === "schedule" ? "1px solid #475569" : "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "10px 14px",
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", marginBottom: "2px" }}>Scheduled confirmed</div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#1e293b", lineHeight: 1.15 }}>
                {fmtMoney(summary.totalScheduled, currencySymbol, thousandsSeparator)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Confirmed forecast instalments</div>
            </button>

            <button
              type="button"
              className="portal-kpi-card"
              onClick={() => { setSection("schedule"); setStatusFilter((p) => (p === "pipeline" ? "all" : "pipeline")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "pipeline" && section === "schedule" ? "#f0f9ff" : "#ffffff",
                border: statusFilter === "pipeline" && section === "schedule" ? "1px solid #0284c7" : "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "10px 14px",
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#0369a1", marginBottom: "2px" }}>Pipeline weighted</div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0c4a6e", lineHeight: 1.15 }}>
                {fmtMoney(summary.totalPipelineWeighted, currencySymbol, thousandsSeparator)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Weighted by deal likelihood</div>
            </button>

            <button
              type="button"
              className="portal-kpi-card"
              onClick={() => { setSection("schedule"); setStatusFilter((p) => (p === "paid" ? "all" : "paid")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "paid" && section === "schedule" ? "#f0fdf4" : "#ffffff",
                border: statusFilter === "paid" && section === "schedule" ? "1px solid #16a34a" : "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "10px 14px",
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#166534", marginBottom: "2px" }}>Paid & bill received</div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#14532d", lineHeight: 1.15 }}>
                {fmtMoney(summary.totalPaid, currencySymbol, thousandsSeparator)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b" }}>Settled or recorded in accounts</div>
            </button>
          </div>

          {/* Section Switcher Tabs */}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {[
              { id: "agreements", label: `Agreements by deal (${agreements.length})` },
              { id: "schedule", label: `Instalment schedule (${instalments.length})` },
            ].map((item) => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  style={{
                    padding: "6px 13px",
                    borderRadius: "7px",
                    fontSize: "13px",
                    fontWeight: 600,
                    border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: active ? "#0047AB" : "#ffffff",
                    color: active ? "#ffffff" : "#334155",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* Search, Filter & Add Commission Bar (directly above table list) */}
          <div className="portal-subbar-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", padding: "10px 14px" }}>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", flex: "1 1 320px", minWidth: 0 }}>
              <DeferredSearchInput
                value={searchTerm}
                onChange={setSearchTerm}
                placeholder="Search payee, job, customer..."
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", flex: "1 1 200px", minWidth: 0, maxWidth: "280px", boxSizing: "border-box" }}
              />
              <select
                value={payeeFilter}
                onChange={(e) => setPayeeFilter(e.target.value)}
                aria-label="Filter by payee"
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff", flex: "0 1 180px", minWidth: 0, maxWidth: "100%" }}
              >
                <option value="all">All payees</option>
                {distinctPayees.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              {section === "schedule" && (
                <>
                  <select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value)}
                    aria-label="Filter by status"
                    style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff", flex: "0 1 160px", minWidth: 0, maxWidth: "100%" }}
                  >
                    <option value="all">All statuses</option>
                    <option value="payable">Payable now</option>
                    <option value="scheduled">Scheduled</option>
                    <option value="pipeline">Pipeline forecast</option>
                    <option value="invoiced">Bill received</option>
                    <option value="paid">Paid</option>
                  </select>
                  <select
                    value={monthFilter}
                    onChange={(e) => setMonthFilter(e.target.value)}
                    aria-label="Filter by month"
                    style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff", flex: "0 1 150px", minWidth: 0, maxWidth: "100%" }}
                  >
                    <option value="all">All months</option>
                    {distinctMonths.map((ym) => (
                      <option key={ym} value={ym}>{fmtYm(ym)}</option>
                    ))}
                  </select>
                </>
              )}
            </div>

            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  setModalDeal(null);
                  setModalOpen(true);
                }}
                style={{
                  background: "#0047AB",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "7px",
                  padding: "7px 14px",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                  marginLeft: "auto",
                  whiteSpace: "nowrap",
                }}
              >
                + Add commission
              </button>
            )}
          </div>

          {/* Mobile Sort Bar */}
          {section === "schedule" && (
            <div className="portal-mobile-sort-bar">
              <label htmlFor="portal-commissions-mobile-sort" style={{ fontSize: "12.5px", fontWeight: 600, color: "#475569" }}>
                Sort by
              </label>
              <select
                id="portal-commissions-mobile-sort"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                style={{ flex: 1, padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
              >
                <option value="monthAsc">Month (earliest first)</option>
                <option value="monthDesc">Month (latest first)</option>
                <option value="amountDesc">Amount (high to low)</option>
                <option value="amountAsc">Amount (low to high)</option>
                <option value="payeeAsc">Payee (A to Z)</option>
              </select>
            </div>
          )}

          {/* Desktop Table: Instalment schedule */}
          {section === "schedule" && (
            <div className="portal-desktop-table" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", overflow: "hidden" }}>
              <div style={{ padding: "9px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", fontSize: "12.5px", color: "#475569" }}>
                <span>Showing <strong>{filteredInstalments.length}</strong> {filteredInstalments.length === 1 ? "instalment" : "instalments"}</span>
                <span>Filtered total: <strong style={{ color: "#1e293b" }}>{fmtMoney(filteredTotal, currencySymbol, thousandsSeparator)}</strong></span>
              </div>
              <div className="portal-table-scroll" style={{ maxHeight: maxHeightStyle, overflowY: "auto", overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                  <thead style={{ position: "sticky", top: 0, zIndex: 2, background: "#f1f5f9" }}>
                    <tr style={{ textAlign: "left", color: "#334155", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => setSortBy((p) => (p === "monthAsc" ? "monthDesc" : "monthAsc"))}>
                        Month
                      </th>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => setSortBy((p) => (p === "payeeAsc" ? "payeeDesc" : "payeeAsc"))}>
                        Payee
                      </th>
                      <th style={{ padding: "10px 12px" }}>Type</th>
                      <th style={{ padding: "10px 12px" }}>Job & customer</th>
                      <th style={{ padding: "10px 12px" }}>Rule & trigger</th>
                      <th style={{ padding: "10px 12px", textAlign: "right", cursor: "pointer" }} onClick={() => setSortBy((p) => (p === "amountDesc" ? "amountAsc" : "amountDesc"))}>
                        Amount
                      </th>
                      <th style={{ padding: "10px 12px" }}>Status</th>
                      <th style={{ padding: "10px 12px", textAlign: "right" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredInstalments.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: "32px 16px", textAlign: "center", color: "#64748b" }}>
                          No commission instalments match the current filters.
                        </td>
                      </tr>
                    ) : (
                      filteredInstalments.map((inst) => {
                        const agr = agreementsById.get(inst.commissionId);
                        const stBadge = STATUS_BADGES[inst.status] || STATUS_BADGES.scheduled;
                        const isRet = Boolean(inst.isRetainer ?? agr?.isRetainer ?? inst.retainerSeriesId ?? agr?.retainerSeriesId);
                        const isVarRet = Boolean(inst.isVariableRetainer ?? agr?.isVariableRetainer);
                        const instJobRev = inst.jobRevenue ?? agr?.jobRevenue ?? null;
                        return (
                          <tr key={inst.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                              <div style={{ fontWeight: 600, color: "#1e293b" }}>{fmtYm(inst.scheduledYm)}</div>
                              {inst.paymentDate && <div style={{ fontSize: "11px", color: "#64748b" }}>{fmtPulseDate(inst.paymentDate)}</div>}
                            </td>
                            <td style={{ padding: "10px 12px", fontWeight: 600, color: inst.payeeType === "unlinked" ? "#b91c1c" : "#1e293b" }}>
                              {inst.payeeDisplayName || "Unlinked payee"}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              <span style={{ fontSize: "11.5px", padding: "2px 8px", borderRadius: "999px", background: inst.payeeType === "employee" ? "#f5f3ff" : inst.payeeType === "contractor" ? "#ecfdf5" : "#fef2f2", color: inst.payeeType === "employee" ? "#6d28d9" : inst.payeeType === "contractor" ? "#047857" : "#b91c1c", fontWeight: 600 }}>
                                {formatPayeeType(inst.payeeType)}
                              </span>
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {onNavigateToJob && (inst.jobId || inst.retainerSeriesId || agr?.retainerSeriesId) ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onNavigateToJob({
                                      jobId: inst.jobId || agr?.jobId || null,
                                      retainerSeriesId: inst.retainerSeriesId || agr?.retainerSeriesId || null,
                                      projectCode: inst.projectCode || agr?.projectCode || "",
                                      customerName: inst.customerName,
                                      jobName: inst.jobName,
                                      stage: inst.tabType || agr?.tabType || "confirmed",
                                    })
                                  }
                                  style={{ background: "none", border: "none", padding: 0, textAlign: "left", color: "#0047AB", fontWeight: 600, cursor: "pointer", fontSize: "13px", fontFamily: "inherit", textDecoration: "underline", textDecorationColor: "rgba(0,71,171,0.3)", textUnderlineOffset: "2px" }}
                                >
                                  {inst.jobName || "View job"}
                                </button>
                              ) : (
                                <div style={{ fontWeight: 600, color: "#1e293b" }}>{inst.jobName || "Untitled job"}</div>
                              )}
                              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "5px", marginTop: "2px", fontSize: "11.5px", color: "#64748b" }}>
                                {inst.customerName ? <span>{inst.customerName}</span> : null}
                                {instJobRev !== null && instJobRev !== undefined ? (
                                  <span>
                                    {inst.customerName ? "· " : ""}
                                    {fmtMoney(instJobRev, currencySymbol, thousandsSeparator)}{isVarRet ? " / mo" : ""}
                                  </span>
                                ) : null}
                                {renderDealTypeBadge(isRet)}
                              </div>
                            </td>
                            <td style={{ padding: "10px 12px", fontSize: "12px", color: "#475569" }}>
                              <div>{agr ? formatRuleText(agr, currencySymbol, thousandsSeparator, isJobCostingClient) : "-"}</div>
                              <div style={{ fontSize: "11px", color: "#64748b" }}>{agr ? TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger : inst.description}</div>
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 700, color: "#1e293b", whiteSpace: "nowrap" }}>
                              {fmtMoney(inst.effectiveAmount, currencySymbol, thousandsSeparator)}
                              {inst.status === "pipeline" && Number(inst.likelihoodPct) < 1 && (
                                <div style={{ fontSize: "11px", fontWeight: 500, color: "#0369a1" }}>
                                  {Math.round(Number(inst.likelihoodPct) * 100)}% weighted
                                </div>
                              )}
                            </td>
                            <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                              <span style={{ display: "inline-block", fontSize: "11.5px", fontWeight: 600, padding: "3px 8px", borderRadius: "999px", background: stBadge.bg, color: stBadge.color, border: `1px solid ${stBadge.border}` }}>
                                {stBadge.label}
                              </span>
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                              <div style={{ display: "inline-flex", gap: "6px" }}>
                                {!isReadOnly && (inst.status === "payable" || inst.status === "scheduled" || inst.status === "invoiced") && (
                                  <button
                                    type="button"
                                    disabled={busyInstId === inst.id}
                                    onClick={() => handleMarkPaid(inst)}
                                    style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #16a34a", background: "#f0fdf4", color: "#15803d", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                                  >
                                    {busyInstId === inst.id ? "Saving..." : "Mark paid"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openModalForAgreement(agr)}
                                  style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                                >
                                  {isReadOnly ? "View" : "Manage"}
                                </button>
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
          )}

          {/* Desktop Table: Agreements by deal */}
          {section === "agreements" && (
            <div className="portal-desktop-table" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", overflow: "hidden" }}>
              <div className="portal-table-scroll" style={{ maxHeight: maxHeightStyle, overflowY: "auto", overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                  <thead style={{ position: "sticky", top: 0, zIndex: 2, background: "#f1f5f9" }}>
                    <tr style={{ textAlign: "left", color: "#334155", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ padding: "10px 12px" }}>Job & customer</th>
                      <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Revenue</th>
                      <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Start date</th>
                      <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>End date</th>
                      <th style={{ padding: "10px 12px" }}>Stage</th>
                      <th style={{ padding: "10px 12px" }}>Payee</th>
                      <th style={{ padding: "10px 12px" }}>Basis & rate</th>
                      <th style={{ padding: "10px 12px" }}>Retainer rule</th>
                      <th style={{ padding: "10px 12px" }}>Payment trigger</th>
                      <th style={{ padding: "10px 12px", textAlign: "right" }}>Calculated total</th>
                      <th style={{ padding: "10px 12px", textAlign: "right" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAgreements.length === 0 ? (
                      <tr>
                        <td colSpan={11} style={{ padding: "32px 16px", textAlign: "center", color: "#64748b" }}>
                          No commission agreements configured yet.
                        </td>
                      </tr>
                    ) : (
                      filteredAgreements.map((agr) => {
                        const instCount = Number(agr.instalmentCount) || 0;
                        const isRet = Boolean(agr.isRetainer || agr.retainerSeriesId);
                        return (
                        <tr key={agr.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "10px 12px" }}>
                            {onNavigateToJob && (agr.jobId || agr.retainerSeriesId) ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onNavigateToJob({
                                    jobId: agr.jobId || null,
                                    retainerSeriesId: agr.retainerSeriesId || null,
                                    projectCode: agr.projectCode || "",
                                    customerName: agr.customerName,
                                    jobName: agr.jobName,
                                    stage: agr.tabType || "confirmed",
                                  })
                                }
                                style={{ background: "none", border: "none", padding: 0, textAlign: "left", color: "#0047AB", fontWeight: 600, cursor: "pointer", fontSize: "13px", fontFamily: "inherit", textDecoration: "underline", textDecorationColor: "rgba(0,71,171,0.3)", textUnderlineOffset: "2px" }}
                              >
                                {agr.jobName || "Untitled job"}
                              </button>
                            ) : (
                              <div style={{ fontWeight: 600, color: "#1e293b" }}>{agr.jobName || "Untitled job"}</div>
                            )}
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                              {agr.customerName || ""}{agr.projectCode ? ` · ${agr.projectCode}` : ""}
                            </div>
                          </td>
                          <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                            <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "6px" }}>
                              {renderDealTypeBadge(isRet)}
                              <span style={{ fontWeight: 600, color: "#1e293b" }}>
                                {agr.jobRevenue !== undefined && agr.jobRevenue !== null
                                  ? `${fmtMoney(agr.jobRevenue, currencySymbol, thousandsSeparator)}${agr.isVariableRetainer ? " / mo" : ""}`
                                  : "—"}
                              </span>
                            </div>
                          </td>
                          <td style={{ padding: "10px 12px", color: "#475569", whiteSpace: "nowrap" }}>
                            {fmtPulseDate(agr.jobStartDate)}
                          </td>
                          <td style={{ padding: "10px 12px", color: "#475569", whiteSpace: "nowrap" }}>
                            {agr.jobNoEndDate ? "No end date" : fmtPulseDate(agr.jobEndDate)}
                          </td>
                          <td style={{ padding: "10px 12px" }}>
                            <span style={{ fontSize: "11.5px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: agr.tabType === "pipeline" ? "#e0f2fe" : "#dcfce7", color: agr.tabType === "pipeline" ? "#0369a1" : "#166534" }}>
                              {agr.tabType === "pipeline" ? "Pipeline" : "Confirmed"}
                            </span>
                          </td>
                          <td style={{ padding: "10px 12px" }}>
                            <div style={{ fontWeight: 600, color: agr.payeeType === "unlinked" ? "#b91c1c" : "#1e293b" }}>{agr.payeeDisplayName}</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>{formatPayeeType(agr.payeeType)}</div>
                          </td>
                          <td style={{ padding: "10px 12px" }}>
                            <div style={{ fontWeight: 600, color: "#1e293b" }}>{formatRuleText(agr, currencySymbol, thousandsSeparator, isJobCostingClient)}</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>{getBasisLabel(agr.calcBasis, agr.isJobCosting ?? isJobCostingClient)}</div>
                          </td>
                          <td style={{ padding: "10px 12px", fontSize: "12px", color: "#475569", whiteSpace: "nowrap" }}>
                            {isRet
                              ? (agr.retainerDurationMode === "first_x_months"
                                  ? `First ${agr.retainerDurationMonths || 12} months`
                                  : RETAINER_MODE_LABELS[agr.retainerDurationMode] || "Ongoing")
                              : "-"}
                          </td>
                          <td style={{ padding: "10px 12px", fontSize: "12.5px", color: "#334155" }}>
                            {TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger}
                            {agr.paymentTrigger === "monthly_spread" ? ` (${agr.spreadMonths}m)` : ""}
                          </td>
                          <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 700, color: "#1e293b", whiteSpace: "nowrap" }}>
                            <div>{fmtMoney(agr.calculatedTotal, currencySymbol, thousandsSeparator)}</div>
                            <div style={{ fontSize: "11px", fontWeight: 500, color: "#64748b" }}>
                              {instCount} {instCount === 1 ? "instalment" : "instalments"}
                            </div>
                          </td>
                          <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                            <div style={{ display: "inline-flex", gap: "6px" }}>
                              <button
                                type="button"
                                onClick={() => openModalForAgreement(agr)}
                                style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#1e293b", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
                              >
                                {isReadOnly ? "View" : "Edit"}
                              </button>
                              {!isReadOnly && (
                                confirmDeleteAgrId === agr.id ? (
                                  <>
                                    <button
                                      type="button"
                                      disabled={deletingAgrId === agr.id}
                                      onClick={() => handleDeleteAgreement(agr.id)}
                                      style={{ padding: "4px 9px", borderRadius: "5px", border: "none", background: "#dc2626", color: "#ffffff", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                                    >
                                      {deletingAgrId === agr.id ? "Deleting..." : "Confirm"}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteAgrId(null)}
                                      style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11.5px", cursor: "pointer" }}
                                    >
                                      Cancel
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteAgrId(agr.id)}
                                    style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                                  >
                                    Delete
                                  </button>
                                )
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
          )}

          {/* Mobile Card List */}
          <div className="portal-mobile-card-list">
            {section === "schedule"
              ? filteredInstalments.map((inst) => {
                  const agr = agreementsById.get(inst.commissionId);
                  const stBadge = STATUS_BADGES[inst.status] || STATUS_BADGES.scheduled;
                  const isRet = Boolean(inst.isRetainer ?? agr?.isRetainer ?? inst.retainerSeriesId ?? agr?.retainerSeriesId);
                  const isVarRet = Boolean(inst.isVariableRetainer ?? agr?.isVariableRetainer);
                  const instJobRev = inst.jobRevenue ?? agr?.jobRevenue ?? null;
                  return (
                    <div key={inst.id} className="portal-mobile-card" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: "14px", color: "#1e293b" }}>{inst.payeeDisplayName || "Unlinked payee"}</div>
                          <div style={{ fontSize: "12px", color: "#64748b", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "5px", marginTop: "2px" }}>
                            {onNavigateToJob && (inst.jobId || inst.retainerSeriesId || agr?.retainerSeriesId) ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onNavigateToJob({
                                    jobId: inst.jobId || agr?.jobId || null,
                                    retainerSeriesId: inst.retainerSeriesId || agr?.retainerSeriesId || null,
                                    projectCode: inst.projectCode || agr?.projectCode || "",
                                    customerName: inst.customerName,
                                    jobName: inst.jobName,
                                    stage: inst.tabType || agr?.tabType || "confirmed",
                                  })
                                }
                                style={{ background: "none", border: "none", padding: 0, textAlign: "left", color: "#0047AB", fontWeight: 600, cursor: "pointer", fontSize: "12px", fontFamily: "inherit", textDecoration: "underline", textDecorationColor: "rgba(0,71,171,0.3)" }}
                              >
                                {inst.jobName || "View job"}
                              </button>
                            ) : (
                              <span>{inst.jobName || ""}</span>
                            )}
                            {inst.customerName ? <span>{` · ${inst.customerName}`}</span> : null}
                            {instJobRev !== null && instJobRev !== undefined ? (
                              <span>{` · ${fmtMoney(instJobRev, currencySymbol, thousandsSeparator)}${isVarRet ? "/mo" : ""}`}</span>
                            ) : null}
                            {renderDealTypeBadge(isRet)}
                          </div>
                        </div>
                        <span style={{ fontSize: "11px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: stBadge.bg, color: stBadge.color, border: `1px solid ${stBadge.border}` }}>
                          {stBadge.label}
                        </span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "13px" }}>
                        <span style={{ color: "#475569" }}>
                          {fmtYm(inst.scheduledYm)}
                          {inst.paymentDate ? ` (${fmtPulseDate(inst.paymentDate)})` : ""} · {formatPayeeType(inst.payeeType)}
                        </span>
                        <strong style={{ color: "#1e293b" }}>{fmtMoney(inst.effectiveAmount, currencySymbol, thousandsSeparator)}</strong>
                      </div>
                      <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                        {!isReadOnly && (inst.status === "payable" || inst.status === "scheduled" || inst.status === "invoiced") && (
                          <button
                            type="button"
                            disabled={busyInstId === inst.id}
                            onClick={() => handleMarkPaid(inst)}
                            style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #16a34a", background: "#f0fdf4", color: "#15803d", fontSize: "12px", fontWeight: 600 }}
                          >
                            Mark paid
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openModalForAgreement(agr)}
                          style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "12px", fontWeight: 600 }}
                        >
                          Manage
                        </button>
                      </div>
                    </div>
                  );
                })
              : filteredAgreements.map((agr) => {
                  const instCount = Number(agr.instalmentCount) || 0;
                  const isRet = Boolean(agr.isRetainer || agr.retainerSeriesId);
                  return (
                  <div key={agr.id} className="portal-mobile-card" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                      <div>
                        {onNavigateToJob && (agr.jobId || agr.retainerSeriesId) ? (
                          <button
                            type="button"
                            onClick={() =>
                              onNavigateToJob({
                                jobId: agr.jobId || null,
                                retainerSeriesId: agr.retainerSeriesId || null,
                                projectCode: agr.projectCode || "",
                                customerName: agr.customerName,
                                jobName: agr.jobName,
                                stage: agr.tabType || "confirmed",
                              })
                            }
                            style={{ background: "none", border: "none", padding: 0, textAlign: "left", fontWeight: 700, fontSize: "14px", color: "#0047AB", cursor: "pointer", fontFamily: "inherit", textDecoration: "underline", textDecorationColor: "rgba(0,71,171,0.3)" }}
                          >
                            {agr.jobName || "Untitled job"}
                          </button>
                        ) : (
                          <div style={{ fontWeight: 700, fontSize: "14px", color: "#1e293b" }}>{agr.jobName || "Untitled job"}</div>
                        )}
                        <div style={{ fontSize: "12px", color: "#64748b" }}>{agr.payeeDisplayName} ({formatPayeeType(agr.payeeType)})</div>
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <strong style={{ fontSize: "14px", color: "#1e293b" }}>{fmtMoney(agr.calculatedTotal, currencySymbol, thousandsSeparator)}</strong>
                        <div style={{ fontSize: "11px", color: "#64748b" }}>{instCount} {instCount === 1 ? "instalment" : "instalments"}</div>
                      </div>
                    </div>
                    <div style={{ fontSize: "12px", color: "#475569", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "5px" }}>
                      {agr.jobRevenue !== undefined && agr.jobRevenue !== null ? (
                        <span>
                          {`Rev: ${fmtMoney(agr.jobRevenue, currencySymbol, thousandsSeparator)}${agr.isVariableRetainer ? "/mo" : ""}`}
                        </span>
                      ) : null}
                      {renderDealTypeBadge(isRet)}
                      {agr.jobStartDate ? <span>{`· ${fmtPulseDate(agr.jobStartDate)}`}</span> : null}
                      {agr.jobNoEndDate || agr.jobEndDate ? <span>{`– ${agr.jobNoEndDate ? "No end date" : fmtPulseDate(agr.jobEndDate)}`}</span> : null}
                    </div>
                    <div style={{ fontSize: "12px", color: "#475569" }}>
                      {formatRuleText(agr, currencySymbol, thousandsSeparator, isJobCostingClient)} · {TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger}
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                      <button
                        type="button"
                        onClick={() => openModalForAgreement(agr)}
                        style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "12px", fontWeight: 600 }}
                      >
                        {isReadOnly ? "View" : "Edit"}
                      </button>
                    </div>
                  </div>
                  );
                })}
          </div>
        </>
      )}

      {clientId && !isSeniorRestricted && (
        <JobCommissionsModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          surface="portal"
          clientId={clientId}
          clientName={clientName}
          deal={modalDeal}
          commissionsData={data}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReadOnly={isReadOnly}
          isSysAdmin={isSysAdmin}
          onSaved={(savedPayload) => {
            if (typeof setData === "function" && Array.isArray(savedPayload?.agreements)) {
              setData(savedPayload);
            } else {
              reload({ silent: true });
            }
            onCommissionsChanged?.();
          }}
        />
      )}

      <style>{`
        .portal-mobile-sort-bar,
        .portal-mobile-card-list {
          display: none;
        }
        @media (max-width: 768px) {
          .portal-desktop-table {
            display: none !important;
          }
          .portal-mobile-card-list {
            display: flex !important;
            flex-direction: column;
            gap: 10px;
          }
          .portal-mobile-sort-bar {
            display: flex !important;
            align-items: center;
            gap: 8px;
            width: 100%;
          }
        }
      `}</style>
    </div>
  );
}
