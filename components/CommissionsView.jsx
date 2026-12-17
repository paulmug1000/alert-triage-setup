import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import EditClientSelector from "./EditClientSelector";
import JobCommissionsModal from "./JobCommissionsModal";
import JobDetailModal from "./JobDetailModal";
import { useClientCommissions, COMMISSION_DOWNSTREAM_CACHE_TYPES } from "../hooks/useClientCommissions";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { downloadCsv, sanitizeSpreadsheetTerms, toSheetDateFormat, isNoEndDateSentinel } from "../utils/helpers";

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

const TIMING_MODE_LABELS = {
  cutoff_day: "Payroll cutoff day",
  same_month: "Same month",
  next_month: "Next month",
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

function buildSettingsFormState(settings) {
  const s = settings || {};
  const cfm = s.crmFieldMappings && typeof s.crmFieldMappings === "object" ? s.crmFieldMappings : {};
  return {
    enabled: s.enabled !== false,
    portalMenuVisible: String(s.portalMenuVisible || "auto"),
    defaultContractorCategory: String(s.defaultContractorCategory || "Commissions"),
    defaultExpenseCategory: String(s.defaultExpenseCategory || "Referral fees"),
    deliveryExpenseItemId: String(s.deliveryExpenseItemId || ""),
    nonDeliveryExpenseItemId: String(s.nonDeliveryExpenseItemId || ""),
    defaultPayeeDeliveryPct:
      s.defaultPayeeDeliveryPct !== undefined
        ? String(Math.round(Number(s.defaultPayeeDeliveryPct) * 10000) / 100)
        : "100",
    defaultPaymentTrigger: String(s.defaultPaymentTrigger || "on_client_payment"),
    pnlRecognitionMode: String(s.pnlRecognitionMode || "job_duration"),
    defaultSpreadMonths: String(s.defaultSpreadMonths || 3),
    defaultSpreadAnchor: String(s.defaultSpreadAnchor || "confirmation"),
    defaultRetainerDurationMode: String(s.defaultRetainerDurationMode || "ongoing"),
    defaultRetainerDurationMonths: String(s.defaultRetainerDurationMonths || 12),
    defaultCalcBasis: String(s.defaultCalcBasis || "none"),
    defaultRatePct:
      s.defaultRatePct !== undefined && Number(s.defaultRatePct) > 0
        ? String(Math.round(Number(s.defaultRatePct) * 10000) / 100)
        : "10",
    defaultFixedAmount:
      s.defaultFixedAmount !== undefined && Number(s.defaultFixedAmount) > 0
        ? String(Number(s.defaultFixedAmount))
        : "",
    employeeTimingMode: String(s.employeeTimingMode || "cutoff_day"),
    employeePayrollCutoffDay: String(s.employeePayrollCutoffDay || 18),
    contractorLagDays: String(s.contractorLagDays ?? 30),
    crmFieldMappings: {
      commissionPayee: String(cfm.commissionPayee || ""),
      commissionRateOrAmount: String(cfm.commissionRateOrAmount || ""),
      commissionTerms: String(cfm.commissionTerms || ""),
    },
    leadSourceRules: Array.isArray(s.leadSourceRules) ? s.leadSourceRules : [],
  };
}

function resolveCommissionsClient(candidate, clientsList) {
  if (!candidate) return null;
  const list = Array.isArray(clientsList) ? clientsList : [];
  if (typeof candidate === "string") {
    const lower = candidate.trim().toLowerCase();
    return lower ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null : null;
  }
  if (candidate.clientId) {
    const byId = list.find((c) => c?.clientId === candidate.clientId);
    if (byId) return byId;
    return candidate;
  }
  const lower = String(candidate.clientName || "").trim().toLowerCase();
  if (lower) {
    return list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null;
  }
  return null;
}

export default function CommissionsView({
  allOutgoingsClients = [],
  styles = {},
  managedClient = null,
  onClearManagedClient = null,
  initialClient = null,
  onSelectClient = null,
  initialTab = "agreements",
}) {
  const { user } = useAuth();
  const { invalidateCachedClientData } = useAppGlobals();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));

  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient?.clientId) return resolveCommissionsClient(managedClient, allOutgoingsClients) || managedClient;
    const fromInitial = resolveCommissionsClient(initialClient, allOutgoingsClients);
    if (fromInitial?.clientId) return fromInitial;
    if (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) return allOutgoingsClients[0];
    return null;
  });
  const prevInitialClientRef = useRef(initialClient);
  const userClearedClientRef = useRef(false);

  useEffect(() => {
    if (managedClient?.clientId) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveCommissionsClient(managedClient, allOutgoingsClients) || managedClient);
      return;
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveCommissionsClient(initialClient, allOutgoingsClients);
        if (resolved?.clientId) {
          setSelectedClient(resolved);
        }
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveCommissionsClient(initialClient, allOutgoingsClients);
      if (resolved?.clientId) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient]);

  const {
    data,
    setData,
    loading,
    error,
    reload,
  } = useClientCommissions({
    clientId: selectedClient?.clientId || "",
    clientName: selectedClient?.clientName || "",
    surface: "pma",
    enabled: Boolean(selectedClient?.clientId),
  });

  const [activeTab, setActiveTab] = useState(
    initialTab === "instalments" || initialTab === "settings" ? initialTab : "agreements"
  ); // agreements | instalments | settings
  const [statusFilter, setStatusFilter] = useState("all");
  const [payeeFilter, setPayeeFilter] = useState("all");
  const [monthFilter, setMonthFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortCol, setSortCol] = useState("scheduledYm");
  const [sortDir, setSortDir] = useState("asc");

  const [modalOpen, setModalOpen] = useState(false);
  const [modalDeal, setModalDeal] = useState(null);
  const [viewingJobTarget, setViewingJobTarget] = useState(null);
  const [busyInstId, setBusyInstId] = useState(null);
  const [confirmDeleteAgrId, setConfirmDeleteAgrId] = useState(null);
  const [deletingAgrId, setDeletingAgrId] = useState(null);
  const [banner, setBanner] = useState(null);

  const [settingsForm, setSettingsForm] = useState(() => buildSettingsFormState(data?.settings));
  const [savingSettings, setSavingSettings] = useState(false);
  const [aliasForm, setAliasForm] = useState({
    aliasRaw: "",
    payeeType: "contractor",
    employeeId: "",
    outgoingItemId: "",
    expenseItemId: "",
    costType: "delivery",
    createNewContractor: false,
    newContractorName: "",
    newContractorVat: "No",
  });
  const [newRuleForm, setNewRuleForm] = useState({
    leadSource: "",
    payeeType: "contractor",
    employeeId: "",
    outgoingItemId: "",
    externalPayeeName: "",
    calcBasis: "pct_fee_revenue",
    ratePct: "10",
    fixedAmount: "",
    paymentTrigger: "on_client_payment",
    spreadMonths: "3",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: "12",
  });
  const [savingAlias, setSavingAlias] = useState(false);
  const [deletingAliasId, setDeletingAliasId] = useState(null);

  useEffect(() => {
    if (data?.settings) {
      setSettingsForm(buildSettingsFormState(data.settings));
    }
  }, [data?.settings]);

  const currencySymbol = selectedClient?.currencySymbol || "£";
  const thousandsSeparator = selectedClient?.thousandsSeparator || ",";

  const fmtErr = (msg) =>
    isSysAdmin ? String(msg || "An error occurred.") : sanitizeSpreadsheetTerms(String(msg || "An error occurred."));

  const agreements = useMemo(() => (Array.isArray(data?.agreements) ? data.agreements : []), [data]);
  const instalments = useMemo(() => (Array.isArray(data?.instalments) ? data.instalments : []), [data]);
  const aliases = useMemo(() => (Array.isArray(data?.aliases) ? data.aliases : []), [data]);
  const employees = useMemo(() => (Array.isArray(data?.employees) ? data.employees : []), [data]);
  const contractors = useMemo(() => (Array.isArray(data?.contractors) ? data.contractors : []), [data]);
  const expenseCategories = useMemo(() => (Array.isArray(data?.expenseCategories) ? data.expenseCategories : []), [data]);
  const externalPayees = useMemo(() => (Array.isArray(data?.externalPayees) ? data.externalPayees : []), [data]);
  const savedExternalPayees = useMemo(
    () => externalPayees.filter((ep) => ep.source !== "direct_cost"),
    [externalPayees]
  );
  const directCostPayees = useMemo(
    () => externalPayees.filter((ep) => ep.source === "direct_cost"),
    [externalPayees]
  );
  const dedupedContractors = useMemo(() => {
    const extNames = new Set(externalPayees.map((ep) => String(ep?.name || "").trim().toLowerCase()));
    return contractors.filter((c) => !extNames.has(String(c?.name || "").trim().toLowerCase()));
  }, [contractors, externalPayees]);
  const discoveredCrmPayees = useMemo(
    () => (Array.isArray(data?.discoveredCrmPayees) ? data.discoveredCrmPayees : []),
    [data]
  );
  const unmappedCrmPayees = useMemo(
    () => discoveredCrmPayees.filter((p) => p.status === "unmapped"),
    [discoveredCrmPayees]
  );
  const deliveryExpenseCategories = useMemo(
    () => expenseCategories.filter((c) => c.costType !== "non_delivery"),
    [expenseCategories]
  );
  const nonDeliveryExpenseCategories = useMemo(
    () => expenseCategories.filter((c) => c.costType === "non_delivery"),
    [expenseCategories]
  );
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
    const q = searchQuery.trim().toLowerCase();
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
    const dir = sortDir === "desc" ? -1 : 1;
    return [...list].sort((a, b) => {
      if (sortCol === "effectiveAmount") {
        return ((Number(a.effectiveAmount) || 0) - (Number(b.effectiveAmount) || 0)) * dir;
      }
      if (sortCol === "payee") {
        return String(a.payeeDisplayName || "").localeCompare(String(b.payeeDisplayName || "")) * dir;
      }
      if (sortCol === "job") {
        return String(a.jobName || "").localeCompare(String(b.jobName || "")) * dir;
      }
      if (sortCol === "status") {
        return String(a.status || "").localeCompare(String(b.status || "")) * dir;
      }
      const ymCmp = String(a.scheduledYm || "9999-99").localeCompare(String(b.scheduledYm || "9999-99"));
      if (ymCmp !== 0) return ymCmp * dir;
      return String(a.paymentDate || "").localeCompare(String(b.paymentDate || "")) * dir;
    });
  }, [instalments, statusFilter, monthFilter, payeeFilter, searchQuery, sortCol, sortDir, agreementsById]);

  const filteredAgreements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return agreements.filter((agr) => {
      if (payeeFilter !== "all" && String(agr.payeeDisplayName || "") !== payeeFilter) return false;
      if (q) {
        const isRet = Boolean(agr.isRetainer || agr.retainerSeriesId);
        const hay = `${agr.payeeDisplayName || ""} ${agr.customerName || ""} ${agr.jobName || ""} ${agr.projectCode || ""} ${isRet ? "retainer" : "project"}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [agreements, payeeFilter, searchQuery]);

  const filteredTotalAmount = useMemo(
    () => filteredInstalments.reduce((sum, inst) => sum + (Number(inst.effectiveAmount) || 0), 0),
    [filteredInstalments]
  );

  useEffect(() => {
    setViewingJobTarget(null);
    setSearchQuery("");
    setPayeeFilter("all");
    setStatusFilter("all");
    setMonthFilter("all");
    setSortCol("scheduledYm");
    setSortDir("asc");
    setModalOpen(false);
    setModalDeal(null);
    setConfirmDeleteAgrId(null);
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  const openJobDetailForItem = ({
    jobId = null,
    retainerSeriesId = null,
    projectCode = "",
    jobName = "",
    customerName = "",
    tabType = "confirmed",
  } = {}) => {
    if (!selectedClient?.clientId) return;
    setViewingJobTarget({
      clientId: selectedClient.clientId,
      clientName: selectedClient.clientName,
      client: selectedClient,
      jobUuid: jobId || null,
      retainerSeriesId: retainerSeriesId || null,
      projectCode: projectCode || "",
      jobName: jobName || "",
      endClientName: customerName || "",
      tabName: tabType === "pipeline" ? "Pipeline" : "Confirmed",
    });
  };

  const toggleSort = (col) => {
    if (sortCol === col) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(col);
      setSortDir(col === "effectiveAmount" ? "desc" : "asc");
    }
  };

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

  const applySavedPayload = (json, { fullCacheBust = false } = {}) => {
    if (typeof setData === "function" && Array.isArray(json?.agreements)) {
      setData(json);
    } else {
      reload({ silent: true });
    }
    if (selectedClient?.clientId) {
      invalidateCachedClientData?.(
        selectedClient.clientId,
        fullCacheBust ? null : COMMISSION_DOWNSTREAM_CACHE_TYPES
      );
    }
  };

  const handleMarkPaid = async (inst) => {
    if (isReadOnly || !selectedClient?.clientId) return;
    setBusyInstId(inst.id);
    setBanner(null);
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "override_instalments",
          clientId: selectedClient.clientId,
          clientName: selectedClient.clientName,
          overrides: [{ id: inst.id, status: "paid" }],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed updating commission status.");
      applySavedPayload(json);
      setBanner({ type: "success", message: `Marked commission for ${inst.payeeDisplayName} as paid.` });
    } catch (err) {
      setBanner({ type: "error", message: fmtErr(err?.message) });
    } finally {
      setBusyInstId(null);
    }
  };

  const handleDeleteAgreement = async (agrId) => {
    if (isReadOnly || !selectedClient?.clientId) return;
    setDeletingAgrId(agrId);
    setBanner(null);
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_commission",
          clientId: selectedClient.clientId,
          clientName: selectedClient.clientName,
          commissionId: agrId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed deleting commission.");
      setConfirmDeleteAgrId(null);
      applySavedPayload(json);
      setBanner({ type: "success", message: "Commission agreement deleted." });
    } catch (err) {
      setBanner({ type: "error", message: fmtErr(err?.message) });
    } finally {
      setDeletingAgrId(null);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (isReadOnly || !selectedClient?.clientId) return;
    setSavingSettings(true);
    setBanner(null);
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_settings",
          clientId: selectedClient.clientId,
          clientName: selectedClient.clientName,
          settings: {
            enabled: Boolean(settingsForm.enabled),
            portalMenuVisible: settingsForm.portalMenuVisible,
            defaultContractorCategory: settingsForm.defaultContractorCategory.trim() || "Commissions",
            defaultExpenseCategory: settingsForm.defaultExpenseCategory.trim() || "Referral fees",
            deliveryExpenseItemId: settingsForm.deliveryExpenseItemId || null,
            nonDeliveryExpenseItemId: settingsForm.nonDeliveryExpenseItemId || null,
            defaultPayeeDeliveryPct: Math.max(0, Math.min(100, Number(settingsForm.defaultPayeeDeliveryPct) || 0)) / 100,
            defaultPaymentTrigger: settingsForm.defaultPaymentTrigger,
            pnlRecognitionMode: settingsForm.pnlRecognitionMode || "job_duration",
            defaultSpreadMonths: Math.max(1, Math.min(120, Math.trunc(Number(settingsForm.defaultSpreadMonths) || 3))),
            defaultSpreadAnchor: settingsForm.defaultSpreadAnchor || "confirmation",
            defaultRetainerDurationMode: settingsForm.defaultRetainerDurationMode || "ongoing",
            defaultRetainerDurationMonths: Math.max(1, Math.min(120, Math.trunc(Number(settingsForm.defaultRetainerDurationMonths) || 12))),
            defaultCalcBasis: settingsForm.defaultCalcBasis || "none",
            defaultRatePct:
              settingsForm.defaultCalcBasis === "pct_fee_revenue" || settingsForm.defaultCalcBasis === "pct_gross_margin"
                ? Math.max(0, Math.min(100, Number(settingsForm.defaultRatePct) || 0)) / 100
                : 0,
            defaultFixedAmount:
              settingsForm.defaultCalcBasis === "fixed_amount"
                ? Math.max(0, Math.min(10_000_000, Number(settingsForm.defaultFixedAmount) || 0))
                : 0,
            employeeTimingMode: settingsForm.employeeTimingMode,
            employeePayrollCutoffDay: Math.max(1, Math.min(31, Number(settingsForm.employeePayrollCutoffDay) || 18)),
            contractorLagDays: Math.max(0, Math.min(365, Number(settingsForm.contractorLagDays) || 0)),
            crmFieldMappings: settingsForm.crmFieldMappings,
            leadSourceRules: settingsForm.leadSourceRules,
          },
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed saving commission settings.");
      applySavedPayload(json, { fullCacheBust: true });
      setBanner({ type: "success", message: "Commission defaults saved and forecasts recalculated." });
    } catch (err) {
      setBanner({ type: "error", message: fmtErr(err?.message) });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveAlias = async (e) => {
    e.preventDefault();
    if (isReadOnly || !selectedClient?.clientId) return;
    if (!aliasForm.aliasRaw.trim()) {
      setBanner({ type: "error", message: "Enter a CRM payee name alias." });
      return;
    }
    setSavingAlias(true);
    setBanner(null);
    try {
      const matchedExternal = externalPayees.find((ep) => ep.name === aliasForm.outgoingItemId) || null;
      const resolvedExternalName =
        aliasForm.payeeType === "contractor"
          ? (
              aliasForm.createNewContractor
                ? (aliasForm.newContractorName || aliasForm.aliasRaw).trim()
                : matchedExternal?.name ||
                  contractors.find((c) => c.id === aliasForm.outgoingItemId)?.name ||
                  aliasForm.newContractorName.trim() ||
                  aliasForm.aliasRaw.trim()
            )
          : "";
      const isUuidOutgoing =
        aliasForm.payeeType === "contractor" &&
        !aliasForm.createNewContractor &&
        /^[0-9a-f-]{36}$/i.test(String(aliasForm.outgoingItemId || ""));
      const savedAliasNorm = aliasForm.aliasRaw.trim().toLowerCase();
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "upsert_alias",
          clientId: selectedClient.clientId,
          clientName: selectedClient.clientName,
          aliasRaw: aliasForm.aliasRaw.trim(),
          payeeType: aliasForm.payeeType,
          employeeId: aliasForm.payeeType === "employee" ? aliasForm.employeeId : null,
          outgoingItemId: isUuidOutgoing ? aliasForm.outgoingItemId : null,
          ...(aliasForm.payeeType === "contractor"
            ? {
                externalPayeeName: resolvedExternalName,
                expenseItemId: aliasForm.expenseItemId || null,
                costType: matchedExternal?.defaultCostType || aliasForm.costType || "delivery",
                newContractorVat: aliasForm.createNewContractor
                  ? aliasForm.newContractorVat || "No"
                  : matchedExternal?.vatApplicable || aliasForm.newContractorVat || "No",
              }
            : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed saving payee alias.");
      const nextDiscovered = Array.isArray(json.discoveredCrmPayees) ? json.discoveredCrmPayees : unmappedCrmPayees;
      const nextUnmapped =
        nextDiscovered.find(
          (p) => p.status === "unmapped" && String(p.name || "").trim().toLowerCase() !== savedAliasNorm
        )?.name || "";
      setAliasForm({
        aliasRaw: nextUnmapped,
        payeeType: "contractor",
        employeeId: "",
        outgoingItemId: "",
        expenseItemId: "",
        costType: "delivery",
        createNewContractor: false,
        newContractorName: nextUnmapped,
        newContractorVat: "No",
      });
      applySavedPayload(json);
      setBanner({ type: "success", message: "Payee alias saved and unlinked items re-matched." });
    } catch (err) {
      setBanner({ type: "error", message: fmtErr(err?.message) });
    } finally {
      setSavingAlias(false);
    }
  };

  const handleDeleteAlias = async (aliasId) => {
    if (isReadOnly || !selectedClient?.clientId) return;
    setDeletingAliasId(aliasId);
    setBanner(null);
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_alias",
          clientId: selectedClient.clientId,
          clientName: selectedClient.clientName,
          aliasId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed removing payee alias.");
      applySavedPayload(json);
    } catch (err) {
      setBanner({ type: "error", message: fmtErr(err?.message) });
    } finally {
      setDeletingAliasId(null);
    }
  };

  const handleDownloadCsv = () => {
    if (!selectedClient) return;
    const headers = ["Month", "Pay date", "Payee", "Type", "Customer", "Job", "Rule", "Trigger", "Status", "Unweighted", "Likelihood %", "Effective amount"];
    const rows = filteredInstalments.map((inst) => {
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
        Number(inst.unweightedAmount || 0).toFixed(2),
        Math.round((Number(inst.likelihoodPct) || 0) * 100),
        Number(inst.effectiveAmount || 0).toFixed(2),
      ];
    });
    const safeClient = String(selectedClient.clientName || "client").replace(/[^a-zA-Z0-9_-]+/g, "_");
    downloadCsv(`commissions_${safeClient}.csv`, headers, rows);
  };

  return (
    <div style={{ maxWidth: "1400px", margin: "0 auto", padding: "0 16px 40px" }}>
      {/* Header Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "16px",
          marginBottom: "16px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
            <button
              type="button"
              onClick={() => {
                if (managedClient && onClearManagedClient) {
                  onClearManagedClient();
                } else {
                  userClearedClientRef.current = true;
                  setSelectedClient(null);
                  onSelectClient?.(null);
                }
              }}
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer",
                padding: "6px 12px",
                fontSize: "16px",
                color: "#475569",
                lineHeight: 1,
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
              }}
              title="Back to client list"
            >
              ←
            </button>
          )}
          <div>
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Commissions</span>
              {selectedClient && (
                <span style={{ fontSize: "12px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: "#eef2ff", color: "#3730a3" }}>
                  {agreements.length} active
                </span>
              )}
              {selectedClient && data?.settings?.pnlRecognitionMode === "job_duration" && (
                <span style={{ fontSize: "12px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: "#ecfdf5", color: "#065f46" }}>
                  P&amp;L recognition: Spread across job duration
                </span>
              )}
            </h1>
            {selectedClient && (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {selectedClient.clientName}
              </div>
            )}
          </div>
        </div>

        {selectedClient && (
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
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
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </button>
            <button
              type="button"
              className="triage-btn"
              onClick={() => reload()}
              disabled={loading}
              style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: loading ? 0.7 : 1 }}
            >
              {loading ? (
                <>
                  <Spinner size={12} color="#475569" />
                  <span>Refreshing...</span>
                </>
              ) : (
                <span>Refresh</span>
              )}
            </button>
          </div>
        )}
      </div>

      {banner && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            marginBottom: "14px",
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

      {!selectedClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
            const fullC =
              (allOutgoingsClients || []).find(
                (item) => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId
              ) || c;
            setSelectedClient(fullC);
            onSelectClient?.(fullC);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to manage job & retainer commissions:"
        />
      )}

      {selectedClient && error && (
        <div style={{ padding: "14px 18px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "13px", marginBottom: "16px" }}>
          {fmtErr(error)}
        </div>
      )}

      {selectedClient && loading && !data && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "10px", padding: "48px 20px", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
          <Spinner size={20} color="#0047AB" />
          <span style={{ fontSize: "13.5px", color: "#64748b", fontWeight: 500 }}>Loading commissions...</span>
        </div>
      )}

      {selectedClient && data && data.schemaReady === false && (
        <div style={{ padding: "16px 20px", borderRadius: "8px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "13.5px" }}>
          Commissions database tables are not enabled yet. Apply migration 0050 to enable per-job commission tracking.
        </div>
      )}

      {selectedClient && data && data.schemaReady !== false && (
        <>
          {/* 5 KPI Summary Cards */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px", marginBottom: "16px" }}>
            <button
              type="button"
              onClick={() => { setActiveTab("instalments"); setStatusFilter((p) => (p === "payable" ? "all" : "payable")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "payable" && activeTab === "instalments" ? "#fffbeb" : "#ffffff",
                border: statusFilter === "payable" && activeTab === "instalments" ? "1px solid #d97706" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 14px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 600, color: "#92400e", marginBottom: "2px" }}>Payable now</div>
              <div style={{ fontSize: "18.5px", fontWeight: 800, color: "#78350f", lineHeight: 1.15 }}>{fmtMoney(summary.totalPayable, currencySymbol, thousandsSeparator)}</div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "1px" }}>Ready for payroll or bill settlement</div>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab("instalments"); setStatusFilter((p) => (p === "scheduled" ? "all" : "scheduled")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "scheduled" && activeTab === "instalments" ? "#f8fafc" : "#ffffff",
                border: statusFilter === "scheduled" && activeTab === "instalments" ? "1px solid #475569" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 14px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "2px" }}>Scheduled confirmed</div>
              <div style={{ fontSize: "18.5px", fontWeight: 800, color: "#1e293b", lineHeight: 1.15 }}>{fmtMoney(summary.totalScheduled, currencySymbol, thousandsSeparator)}</div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "1px" }}>Upcoming instalments on confirmed deals</div>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab("instalments"); setStatusFilter((p) => (p === "pipeline" ? "all" : "pipeline")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "pipeline" && activeTab === "instalments" ? "#f0f9ff" : "#ffffff",
                border: statusFilter === "pipeline" && activeTab === "instalments" ? "1px solid #0284c7" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 14px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 600, color: "#0369a1", marginBottom: "2px" }}>Pipeline weighted</div>
              <div style={{ fontSize: "18.5px", fontWeight: 800, color: "#0c4a6e", lineHeight: 1.15 }}>{fmtMoney(summary.totalPipelineWeighted, currencySymbol, thousandsSeparator)}</div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "1px" }}>Weighted by deal likelihood %</div>
            </button>

            <button
              type="button"
              onClick={() => { setActiveTab("instalments"); setStatusFilter((p) => (p === "paid" ? "all" : "paid")); }}
              style={{
                textAlign: "left",
                background: statusFilter === "paid" && activeTab === "instalments" ? "#f0fdf4" : "#ffffff",
                border: statusFilter === "paid" && activeTab === "instalments" ? "1px solid #16a34a" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 14px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 600, color: "#166534", marginBottom: "2px" }}>Paid & bill received</div>
              <div style={{ fontSize: "18.5px", fontWeight: 800, color: "#14532d", lineHeight: 1.15 }}>{fmtMoney(summary.totalPaid, currencySymbol, thousandsSeparator)}</div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "1px" }}>Settled or matched in accounts</div>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("settings")}
              style={{
                textAlign: "left",
                background: "#ffffff",
                border: summary.unlinkedCount > 0 ? "1px solid #fca5a5" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 14px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 600, color: summary.unlinkedCount > 0 ? "#b91c1c" : "#475569", marginBottom: "2px" }}>Unlinked payees</div>
              <div style={{ fontSize: "18.5px", fontWeight: 800, color: summary.unlinkedCount > 0 ? "#991b1b" : "#1e293b", lineHeight: 1.15 }}>{summary.unlinkedCount || 0}</div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "1px" }}>
                {summary.unlinkedCount > 0 ? "Needs payee mapping or alias" : "All agreements linked"}
              </div>
            </button>
          </div>

          {/* Sub-tabs */}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "14px" }}>
            {[
              { id: "agreements", label: `Agreements by deal (${agreements.length})` },
              { id: "instalments", label: `Instalment schedule (${instalments.length})` },
              { id: "settings", label: "Defaults & aliases" },
            ].map((t) => {
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: active ? "#0047AB" : "#ffffff",
                    color: active ? "#ffffff" : "#334155",
                    cursor: "pointer",
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>

          {/* Search, Filter & Add Commission Bar (directly above table) */}
          {activeTab !== "settings" && (
            <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "10px 14px", marginBottom: "12px", display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", flex: "1 1 320px", minWidth: 0 }}>
                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  showClearButton
                  placeholder="Search payee, job, customer..."
                  style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", minWidth: "200px", maxWidth: "280px", flex: "1 1 200px" }}
                />
                <select
                  value={payeeFilter}
                  onChange={(e) => setPayeeFilter(e.target.value)}
                  style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
                >
                  <option value="all">All payees</option>
                  {distinctPayees.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
                {activeTab === "instalments" && (
                  <>
                    <select
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                      style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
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
                      style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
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
                  className="triage-btn"
                  onClick={() => {
                    setModalDeal(null);
                    setModalOpen(true);
                  }}
                  style={{ ...styles.button, fontSize: "12.5px", padding: "7px 14px", marginLeft: "auto", whiteSpace: "nowrap" }}
                >
                  + Add commission
                </button>
              )}
            </div>
          )}

          {/* TAB 1: INSTALMENT SCHEDULE */}
          {activeTab === "instalments" && (
            <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
              <div style={{ padding: "10px 16px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "12.5px", color: "#475569" }}>
                <span>Showing <strong>{filteredInstalments.length}</strong> {filteredInstalments.length === 1 ? "instalment" : "instalments"}</span>
                <span>Filtered total: <strong style={{ color: "#1e293b" }}>{fmtMoney(filteredTotalAmount, currencySymbol, thousandsSeparator)}</strong></span>
              </div>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => toggleSort("scheduledYm")}>Month</th>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => toggleSort("payee")}>Payee</th>
                      <th style={{ padding: "10px 12px" }}>Type</th>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => toggleSort("job")}>Job & customer</th>
                      <th style={{ padding: "10px 12px" }}>Rule & trigger</th>
                      <th style={{ padding: "10px 12px", textAlign: "right", cursor: "pointer" }} onClick={() => toggleSort("effectiveAmount")}>Amount</th>
                      <th style={{ padding: "10px 12px", cursor: "pointer" }} onClick={() => toggleSort("status")}>Status</th>
                      <th style={{ padding: "10px 12px", textAlign: "right" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredInstalments.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: "36px 16px", textAlign: "center", color: "#64748b" }}>
                          No commission instalments match the current filters.
                        </td>
                      </tr>
                    ) : (
                      filteredInstalments.map((inst) => {
                        const agr = agreementsById.get(inst.commissionId);
                        const stBadge = STATUS_BADGES[inst.status] || STATUS_BADGES.scheduled;
                        const canOpenJob = Boolean(inst.jobId || inst.retainerSeriesId || agr?.retainerSeriesId || inst.jobName);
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
                              {canOpenJob ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openJobDetailForItem({
                                      jobId: inst.jobId || agr?.jobId || null,
                                      retainerSeriesId: inst.retainerSeriesId || agr?.retainerSeriesId || null,
                                      projectCode: inst.projectCode || agr?.projectCode || "",
                                      jobName: inst.jobName || agr?.jobName || "",
                                      customerName: inst.customerName || agr?.customerName || "",
                                      tabType: inst.tabType || agr?.tabType || "confirmed",
                                    })
                                  }
                                  style={{ background: "none", border: "none", padding: 0, textAlign: "left", color: "#0047AB", fontWeight: 600, cursor: "pointer", fontSize: "13px", fontFamily: "inherit", textDecoration: "underline", textDecorationColor: "rgba(0,71,171,0.3)", textUnderlineOffset: "2px" }}
                                >
                                  {inst.jobName || "Untitled job"}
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
                            <td style={{ padding: "10px 12px", color: "#475569", fontSize: "12px" }}>
                              <div>{agr ? formatRuleText(agr, currencySymbol, thousandsSeparator, isJobCostingClient) : "-"}</div>
                              <div style={{ fontSize: "11px", color: "#64748b" }}>{agr ? TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger : inst.description}</div>
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 700, color: "#1e293b", whiteSpace: "nowrap" }}>
                              <div>{fmtMoney(inst.effectiveAmount, currencySymbol, thousandsSeparator)}</div>
                              {inst.status === "pipeline" && Number(inst.likelihoodPct) < 1 && (
                                <div style={{ fontSize: "11px", fontWeight: 500, color: "#0369a1" }}>
                                  {Math.round(Number(inst.likelihoodPct) * 100)}% of {fmtMoney(inst.unweightedAmount, currencySymbol, thousandsSeparator)}
                                </div>
                              )}
                              {inst.isManualOverride && (
                                <div style={{ fontSize: "10.5px", fontWeight: 600, color: "#6d28d9" }}>Override</div>
                              )}
                            </td>
                            <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                              <span style={{ display: "inline-block", fontSize: "11.5px", fontWeight: 600, padding: "3px 8px", borderRadius: "999px", background: stBadge.bg, color: stBadge.color, border: `1px solid ${stBadge.border}` }}>
                                {stBadge.label}
                              </span>
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                              <div style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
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

          {/* TAB 2: AGREEMENTS BY DEAL */}
          {activeTab === "agreements" && (
            <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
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
                        <td colSpan={11} style={{ padding: "36px 16px", textAlign: "center", color: "#64748b" }}>
                          {"No commission agreements found. Click \"+ Add commission\" to attach one to a job or retainer."}
                        </td>
                      </tr>
                    ) : (
                      filteredAgreements.map((agr) => {
                        const instCount = Number(agr.instalmentCount) || 0;
                        const isRet = Boolean(agr.isRetainer || agr.retainerSeriesId);
                        const canOpenJob = Boolean(agr.jobId || agr.retainerSeriesId || agr.jobName);
                        return (
                        <tr key={agr.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "10px 12px" }}>
                            {canOpenJob ? (
                              <button
                                type="button"
                                onClick={() =>
                                  openJobDetailForItem({
                                    jobId: agr.jobId || null,
                                    retainerSeriesId: agr.retainerSeriesId || null,
                                    projectCode: agr.projectCode || "",
                                    jobName: agr.jobName || "",
                                    customerName: agr.customerName || "",
                                    tabType: agr.tabType || "confirmed",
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
                          <td style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>
                            <span style={{ fontSize: "11.5px", fontWeight: 600, padding: "2px 8px", borderRadius: "999px", background: agr.tabType === "pipeline" ? "#e0f2fe" : "#dcfce7", color: agr.tabType === "pipeline" ? "#0369a1" : "#166534" }}>
                              {agr.tabType === "pipeline" ? "Pipeline" : "Confirmed"}
                            </span>
                          </td>
                          <td style={{ padding: "10px 12px" }}>
                            <div style={{ fontWeight: 600, color: agr.payeeType === "unlinked" ? "#b91c1c" : "#1e293b" }}>{agr.payeeDisplayName}</div>
                            <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                              {formatPayeeType(agr.payeeType)} · {agr.source === "crm" ? "From CRM" : agr.source === "lead_source_rule" ? "Lead-source rule" : "Manual"}
                              {agr.crmLocked ? " · Locked" : ""}
                            </div>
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
                            <div style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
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

          {/* TAB 3: DEFAULTS & ALIASES */}
          {activeTab === "settings" && (
            <div className="pma-comm-defaults-grid">
              {/* Left: Client commission rules */}
              <form onSubmit={handleSaveSettings} className="pma-comm-card" style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>
                <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#1e293b" }}>Client commission rules</h3>
                <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b" }}>
                  Configure default payment triggers, default retainer duration (also applied automatically when a CRM deal has no mapped commission terms), employee payroll cutoff timing, external payee payment lag, expense category routing, and Pulse Portal visibility.
                </p>

                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: 600, color: "#1e293b", cursor: isReadOnly ? "default" : "pointer" }}>
                  <input
                    type="checkbox"
                    disabled={isReadOnly}
                    checked={Boolean(settingsForm.enabled)}
                    onChange={(e) => setSettingsForm((p) => ({ ...p, enabled: e.target.checked }))}
                  />
                  <span>Enable commission forecasting for this client</span>
                </label>

                <div className="pma-comm-rules-grid">
                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Portal menu visibility</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.portalMenuVisible}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, portalMenuVisible: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="auto">Auto (show once agreements exist)</option>
                      <option value="yes">Always show in Pulse Portal</option>
                      <option value="no">Hide from Pulse Portal</option>
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Default calculation basis</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.defaultCalcBasis || "none"}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, defaultCalcBasis: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="none">None (require CRM rate or manual entry)</option>
                      <option value="pct_fee_revenue">Percentage of full revenue</option>
                      <option value="pct_gross_margin">
                        {isJobCostingClient ? "Percentage of revenue minus external costs" : "Percentage of revenue minus direct costs"}
                      </option>
                      <option value="fixed_amount">Fixed amount</option>
                    </select>
                  </label>

                  {(settingsForm.defaultCalcBasis === "pct_fee_revenue" || settingsForm.defaultCalcBasis === "pct_gross_margin") && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                      <span>Default commission rate (%)</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        max={100}
                        step="0.01"
                        disabled={isReadOnly}
                        value={settingsForm.defaultRatePct}
                        onChange={(e) => setSettingsForm((p) => ({ ...p, defaultRatePct: e.target.value }))}
                        placeholder="10"
                        style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                    </label>
                  )}

                  {settingsForm.defaultCalcBasis === "fixed_amount" && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                      <span>Default fixed amount ({currencySymbol})</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step="0.01"
                        disabled={isReadOnly}
                        value={settingsForm.defaultFixedAmount}
                        onChange={(e) => setSettingsForm((p) => ({ ...p, defaultFixedAmount: e.target.value }))}
                        placeholder="0.00"
                        style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                    </label>
                  )}

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Default payment trigger</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.defaultPaymentTrigger}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, defaultPaymentTrigger: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      {Object.entries(TRIGGER_LABELS)
                        .filter(([k]) => k !== "custom_split" || settingsForm.defaultPaymentTrigger === "custom_split")
                        .map(([k, lbl]) => (
                          <option key={k} value={k}>{lbl}</option>
                        ))}
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>P&amp;L recognition</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.pnlRecognitionMode}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, pnlRecognitionMode: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="payout_month">Recognise in payable month</option>
                      <option value="job_duration">Spread across job duration</option>
                    </select>
                    <span style={{ fontSize: "11px", fontWeight: 400, color: "#64748b" }}>
                      Controls whether commission costs appear in the payable month or spread across each job&apos;s delivery months in the P&amp;L while keeping cashflow and VAT aligned to payout dates.
                    </span>
                  </label>

                  {settingsForm.defaultPaymentTrigger === "monthly_spread" && (
                    <>
                      <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                        <span>Default spread months</span>
                        <input
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={120}
                          disabled={isReadOnly}
                          value={settingsForm.defaultSpreadMonths}
                          onChange={(e) => setSettingsForm((p) => ({ ...p, defaultSpreadMonths: e.target.value }))}
                          style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                        />
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                        <span>Default spread start</span>
                        <select
                          disabled={isReadOnly}
                          value={settingsForm.defaultSpreadAnchor}
                          onChange={(e) => setSettingsForm((p) => ({ ...p, defaultSpreadAnchor: e.target.value }))}
                          style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                        >
                          <option value="confirmation">Confirmation</option>
                          <option value="job_start">Job start</option>
                          <option value="first_invoice">First invoice</option>
                        </select>
                      </label>
                    </>
                  )}

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Default retainer duration</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.defaultRetainerDurationMode}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, defaultRetainerDurationMode: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="ongoing">Ongoing</option>
                      <option value="first_x_months">First X months</option>
                      <option value="one_off">One-off finder&apos;s fee</option>
                    </select>
                  </label>

                  {settingsForm.defaultRetainerDurationMode === "first_x_months" && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                      <span>Default retainer months</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={120}
                        disabled={isReadOnly}
                        value={settingsForm.defaultRetainerDurationMonths}
                        onChange={(e) => setSettingsForm((p) => ({ ...p, defaultRetainerDurationMonths: e.target.value }))}
                        style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                    </label>
                  )}

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Employee timing rule</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.employeeTimingMode}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, employeeTimingMode: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      {Object.entries(TIMING_MODE_LABELS).map(([k, lbl]) => (
                        <option key={k} value={k}>{lbl}</option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Employee payroll cutoff day</span>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      disabled={isReadOnly || settingsForm.employeeTimingMode !== "cutoff_day"}
                      value={settingsForm.employeePayrollCutoffDay}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, employeePayrollCutoffDay: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>External payee payment lag (days)</span>
                    <input
                      type="number"
                      min={0}
                      max={365}
                      disabled={isReadOnly}
                      value={settingsForm.contractorLagDays}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, contractorLagDays: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Default expense category name</span>
                    <input
                      type="text"
                      disabled={isReadOnly}
                      value={settingsForm.defaultExpenseCategory}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, defaultExpenseCategory: e.target.value }))}
                      placeholder="Referral fees"
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Delivery commissions category</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.deliveryExpenseItemId}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, deliveryExpenseItemId: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="">Auto ({settingsForm.defaultExpenseCategory || "Referral fees"})</option>
                      {deliveryExpenseCategories.map((cat) => (
                        <option key={cat.id} value={cat.id}>{cat.name}</option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                    <span>Non-delivery commissions category</span>
                    <select
                      disabled={isReadOnly}
                      value={settingsForm.nonDeliveryExpenseItemId}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, nonDeliveryExpenseItemId: e.target.value }))}
                      style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                    >
                      <option value="">Auto ({settingsForm.defaultExpenseCategory || "Referral fees"} - non-delivery)</option>
                      {nonDeliveryExpenseCategories.map((cat) => (
                        <option key={cat.id} value={cat.id}>{cat.name}</option>
                      ))}
                    </select>
                  </label>
                </div>

                {!isReadOnly && (
                  <div style={{ display: "flex", justifyContent: "flex-end", paddingTop: "6px" }}>
                    <button
                      type="submit"
                      disabled={savingSettings}
                      style={{ ...styles.button, padding: "8px 16px", fontSize: "13px" }}
                    >
                      {savingSettings ? "Saving..." : "Save settings"}
                    </button>
                  </div>
                )}
              </form>

              {/* Right: CRM payee aliases */}
              <div className="pma-comm-card" style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>
                <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#1e293b" }}>CRM payee name aliases</h3>
                <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b" }}>
                  Map nicknames or trading names imported from CRM commission fields directly to an employee or external payee.
                </p>

                {discoveredCrmPayees.length > 0 ? (
                  <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "7px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#1e293b" }}>
                        Names imported from CRM
                        {data?.settings?.crmFieldMappings?.commissionPayee
                          ? ` (${data.settings.crmFieldMappings.commissionPayee})`
                          : ""}
                      </span>
                      <span
                        style={{
                          fontSize: "11px",
                          fontWeight: 600,
                          padding: "1px 8px",
                          borderRadius: "999px",
                          background: unmappedCrmPayees.length > 0 ? "#fef3c7" : "#dcfce7",
                          color: unmappedCrmPayees.length > 0 ? "#92400e" : "#166534",
                        }}
                      >
                        {unmappedCrmPayees.length > 0 ? `${unmappedCrmPayees.length} to map` : "All mapped"}
                      </span>
                    </div>
                    {!isReadOnly && unmappedCrmPayees.length > 0 && (
                      <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                        Click a name to select it, then pick its target payee below.
                      </div>
                    )}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                      {discoveredCrmPayees.map((item) => {
                        const isSelected =
                          aliasForm.aliasRaw.trim().toLowerCase() === String(item.name || "").trim().toLowerCase();
                        const isUnmapped = item.status === "unmapped";
                        return (
                          <button
                            key={item.normalized}
                            type="button"
                            disabled={isReadOnly}
                            onClick={() =>
                              setAliasForm((p) => ({
                                ...p,
                                aliasRaw: item.name,
                                ...(p.createNewContractor ? { newContractorName: item.name } : {}),
                              }))
                            }
                            style={{
                              padding: "4px 9px",
                              borderRadius: "999px",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              cursor: isReadOnly ? "default" : "pointer",
                              fontFamily: "inherit",
                              border: isSelected
                                ? "1.5px solid #0047AB"
                                : isUnmapped
                                  ? "1px solid #fcd34d"
                                  : "1px solid #bbf7d0",
                              background: isSelected
                                ? "#eff6ff"
                                : isUnmapped
                                  ? "#fffbeb"
                                  : "#f0fdf4",
                              color: isSelected
                                ? "#0047AB"
                                : isUnmapped
                                  ? "#92400e"
                                  : "#166534",
                            }}
                          >
                            {item.name}
                            {!isUnmapped && item.resolvedPayeeName ? ` → ${item.resolvedPayeeName}` : ""}
                            {` (${item.dealCount})`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  !data?.settings?.crmFieldMappings?.commissionPayee && (
                    <div style={{ fontSize: "12px", color: "#64748b", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                      Map a &quot;Commission payee&quot; column in Client settings → CRM to list imported CRM names here automatically.
                    </div>
                  )
                )}

                {!isReadOnly && (
                  <form onSubmit={handleSaveAlias} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    <datalist id="comm-crm-discovered-payees">
                      {discoveredCrmPayees.map((item) => (
                        <option key={item.normalized} value={item.name} />
                      ))}
                    </datalist>
                    <div className="pma-comm-alias-top-grid">
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155", minWidth: 0 }}>
                        <span>CRM name</span>
                        <input
                          type="text"
                          list="comm-crm-discovered-payees"
                          placeholder="e.g. Patrick"
                          value={aliasForm.aliasRaw}
                          onChange={(e) => setAliasForm((p) => ({ ...p, aliasRaw: e.target.value }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px" }}
                        />
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155", minWidth: 0 }}>
                        <span>Payee type</span>
                        <select
                          value={aliasForm.payeeType}
                          onChange={(e) => setAliasForm((p) => ({ ...p, payeeType: e.target.value, createNewContractor: false }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px" }}
                        >
                          <option value="contractor">External payee</option>
                          <option value="employee">Employee</option>
                        </select>
                      </label>
                    </div>
                    <div style={{ display: "flex", gap: "8px", alignItems: "flex-end", flexWrap: "wrap" }}>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155", flex: "1 1 200px", minWidth: 0 }}>
                        <span>{aliasForm.createNewContractor ? "New external payee name" : "Target payee"}</span>
                        {aliasForm.payeeType === "employee" ? (
                          <select
                            value={aliasForm.employeeId}
                            onChange={(e) => setAliasForm((p) => ({ ...p, employeeId: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px" }}
                          >
                            <option value="">Select employee...</option>
                            {employees.map((emp) => (
                              <option key={emp.id} value={emp.id}>{emp.name}</option>
                            ))}
                          </select>
                        ) : aliasForm.createNewContractor ? (
                          <input
                            type="text"
                            placeholder={aliasForm.aliasRaw || "External payee name"}
                            value={aliasForm.newContractorName}
                            onChange={(e) => setAliasForm((p) => ({ ...p, newContractorName: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px" }}
                          />
                        ) : (
                          <select
                            value={aliasForm.outgoingItemId}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              const matchedEp = externalPayees.find((ep) => ep.name === nextVal);
                              setAliasForm((p) => ({
                                ...p,
                                outgoingItemId: nextVal,
                                ...(matchedEp ? { newContractorVat: matchedEp.vatApplicable || p.newContractorVat } : {}),
                              }));
                            }}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px" }}
                          >
                            <option value="">Select external payee...</option>
                            {savedExternalPayees.length > 0 && (
                              <optgroup label="Saved external payees">
                                {savedExternalPayees.map((ep) => (
                                  <option key={`ep:${ep.name}`} value={ep.name}>{ep.name}</option>
                                ))}
                              </optgroup>
                            )}
                            {(directCostPayees.length > 0 || dedupedContractors.length > 0) && (
                              <optgroup label="Direct cost contractors">
                                {directCostPayees.map((ep) => (
                                  <option key={`dc:${ep.name}`} value={ep.name}>{ep.name}</option>
                                ))}
                                {dedupedContractors.map((c) => (
                                  <option key={c.id} value={c.id}>{c.name}</option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                        )}
                      </label>
                      <button
                        type="submit"
                        disabled={savingAlias}
                        style={{ ...styles.button, padding: "7px 14px", fontSize: "12.5px", height: "33px", flexShrink: 0 }}
                      >
                        {savingAlias ? "Saving..." : "Add"}
                      </button>
                    </div>
                    {aliasForm.payeeType === "contractor" && (
                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", fontSize: "12px", color: "#475569" }}>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", flexShrink: 0 }}>
                          <input
                            type="checkbox"
                            checked={Boolean(aliasForm.createNewContractor)}
                            onChange={(e) =>
                              setAliasForm((p) => ({
                                ...p,
                                createNewContractor: e.target.checked,
                                newContractorName: p.newContractorName || p.aliasRaw,
                              }))
                            }
                          />
                          <span>New external payee name</span>
                        </label>
                        <select
                          value={aliasForm.costType}
                          onChange={(e) => setAliasForm((p) => ({ ...p, costType: e.target.value }))}
                          style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", flex: "1 1 160px", width: "auto" }}
                        >
                          <option value="delivery">Other costs - delivery</option>
                          <option value="non_delivery">Other costs - non-delivery</option>
                        </select>
                        {expenseCategories.length > 0 && (
                          <select
                            value={aliasForm.expenseItemId}
                            onChange={(e) => setAliasForm((p) => ({ ...p, expenseItemId: e.target.value }))}
                            style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", flex: "1 1 160px", width: "auto" }}
                          >
                            <option value="">Default category</option>
                            {expenseCategories.map((cat) => (
                              <option key={cat.id} value={cat.id}>{cat.name}</option>
                            ))}
                          </select>
                        )}
                        <select
                          value={aliasForm.newContractorVat}
                          onChange={(e) => setAliasForm((p) => ({ ...p, newContractorVat: e.target.value }))}
                          aria-label="VAT applicable"
                          style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", flex: "0 0 auto", width: "auto" }}
                        >
                          <option value="No">VAT: No</option>
                          <option value="Yes">VAT: Yes</option>
                        </select>
                      </div>
                    )}
                  </form>
                )}

                <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: "8px", display: "flex", flexDirection: "column", gap: "6px" }}>
                  {aliases.length === 0 ? (
                    <div style={{ fontSize: "12.5px", color: "#64748b", padding: "12px 0" }}>
                      No custom payee aliases saved yet.
                    </div>
                  ) : (
                    aliases.map((al) => {
                      const empName = employees.find((e) => e.id === al.employeeId)?.name;
                      const extName = al.targetPayeeName || data?.settings?.aliasTargetNames?.[al.aliasNormalized];
                      const contrName = contractors.find((c) => c.id === al.outgoingItemId)?.name;
                      const expName = expenseCategories.find((c) => c.id === al.outgoingItemId)?.name;
                      const targetLabel = empName || extName || contrName || expName || "Matched payee";
                      return (
                        <div key={al.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "7px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0", fontSize: "12.5px", minWidth: 0 }}>
                          <div style={{ minWidth: 0, wordBreak: "break-word" }}>
                            <strong>{al.aliasRaw}</strong> → <span>{targetLabel}</span>{" "}
                            <span style={{ fontSize: "11px", color: "#64748b" }}>({formatPayeeType(al.payeeType)})</span>
                          </div>
                          {!isReadOnly && (
                            <button
                              type="button"
                              disabled={deletingAliasId === al.id}
                              onClick={() => handleDeleteAlias(al.id)}
                              style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "11.5px", cursor: "pointer", flexShrink: 0 }}
                            >
                              {deletingAliasId === al.id ? "..." : "Remove"}
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Full width: CRM field mappings & lead-source rules */}
              <div className="pma-comm-card" style={{ gridColumn: "1 / -1", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "14px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "10px" }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#1e293b" }}>CRM field mappings &amp; lead-source rules</h3>
                    <p style={{ margin: "2px 0 0", fontSize: "12.5px", color: "#64748b" }}>
                      Map optional CRM commission columns or attach automatic commission rules when deals arrive from specific lead sources.
                    </p>
                  </div>
                  {!isReadOnly && (
                    <button
                      type="button"
                      disabled={savingSettings}
                      onClick={handleSaveSettings}
                      style={{ ...styles.button, padding: "7px 14px", fontSize: "12.5px" }}
                    >
                      {savingSettings ? "Saving..." : "Save CRM & lead-source rules"}
                    </button>
                  )}
                </div>

                {/* CRM column mapping inputs */}
                <datalist id="comm-crm-header-options">
                  {(Array.isArray(data?.availableCrmHeaders) ? data.availableCrmHeaders : []).map((h) => (
                    <option key={h} value={h} />
                  ))}
                </datalist>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "10px", padding: "12px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                  {[
                    { key: "commissionPayee", label: "CRM commission payee column", placeholder: "e.g. Commission Payee / Introducer" },
                    { key: "commissionRateOrAmount", label: "CRM commission rate / amount column", placeholder: "e.g. Commission % / Finder's Fee" },
                    { key: "commissionTerms", label: "CRM commission terms column (optional)", placeholder: "e.g. Commission Terms" },
                  ].map((cf) => (
                    <label key={cf.key} style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                      <span>{cf.label}</span>
                      <input
                        type="text"
                        list="comm-crm-header-options"
                        disabled={isReadOnly}
                        placeholder={cf.placeholder}
                        value={settingsForm.crmFieldMappings?.[cf.key] || ""}
                        onChange={(e) =>
                          setSettingsForm((p) => ({
                            ...p,
                            crmFieldMappings: {
                              ...(p.crmFieldMappings || {}),
                              [cf.key]: e.target.value,
                            },
                          }))
                        }
                        style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff" }}
                      />
                    </label>
                  ))}
                </div>

                {/* Lead-source commission rules list & builder */}
                <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: "12px", display: "flex", flexDirection: "column", gap: "10px" }}>
                  <div style={{ fontSize: "13px", fontWeight: 700, color: "#1e293b" }}>Lead-source commission rules</div>
                  {(settingsForm.leadSourceRules || []).length === 0 ? (
                    <div style={{ fontSize: "12.5px", color: "#64748b" }}>
                      No lead-source commission rules configured. Deals without explicit CRM commission columns can auto-apply a rule based on their lead source.
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {(settingsForm.leadSourceRules || []).map((rule, idx) => {
                        const targetLabel =
                          rule.payeeType === "employee"
                            ? employees.find((e) => e.id === rule.employeeId)?.name || rule.payeeDisplayName || "Employee"
                            : rule.payeeDisplayName || expenseCategories.find((c) => c.id === rule.outgoingItemId)?.name || contractors.find((c) => c.id === rule.outgoingItemId)?.name || "External payee";
                        const rateLabel =
                          rule.calcBasis === "fixed_amount"
                            ? fmtMoney(rule.fixedAmount, currencySymbol, thousandsSeparator)
                            : `${Math.round((Number(rule.ratePct) || 0) * 10000) / 100}% ${
                                rule.calcBasis === "pct_gross_margin"
                                  ? isJobCostingClient
                                    ? "net of ext. costs"
                                    : "net of direct costs"
                                  : "fee"
                              }`;
                        return (
                          <div key={rule.id || idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", padding: "8px 12px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0", fontSize: "12.5px" }}>
                            <div>
                              <strong>{rule.leadSource}</strong> → <span>{targetLabel}</span>{" "}
                              <span style={{ color: "#475569" }}>({rateLabel} · {TRIGGER_LABELS[rule.paymentTrigger] || rule.paymentTrigger})</span>
                              {rule.enabled === false && (
                                <span style={{ marginLeft: "6px", fontSize: "11px", color: "#b91c1c", fontWeight: 600 }}>Disabled</span>
                              )}
                            </div>
                            {!isReadOnly && (
                              <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSettingsForm((p) => ({
                                      ...p,
                                      leadSourceRules: (p.leadSourceRules || []).map((item, i) =>
                                        i === idx ? { ...item, enabled: item.enabled === false } : item
                                      ),
                                    }))
                                  }
                                  style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11.5px", cursor: "pointer" }}
                                >
                                  {rule.enabled === false ? "Enable" : "Disable"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSettingsForm((p) => ({
                                      ...p,
                                      leadSourceRules: (p.leadSourceRules || []).filter((_, i) => i !== idx),
                                    }))
                                  }
                                  style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "11.5px", cursor: "pointer" }}
                                >
                                  Remove
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!isReadOnly && (
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", alignItems: "end", paddingTop: "6px" }}>
                      <datalist id="comm-lead-source-options">
                        {(Array.isArray(data?.availableLeadSources) ? data.availableLeadSources : []).map((ls) => (
                          <option key={ls} value={ls} />
                        ))}
                      </datalist>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>Lead source</span>
                        <input
                          type="text"
                          list="comm-lead-source-options"
                          placeholder="e.g. Partner Referral"
                          value={newRuleForm.leadSource}
                          onChange={(e) => setNewRuleForm((p) => ({ ...p, leadSource: e.target.value }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                        />
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>Payee type</span>
                        <select
                          value={newRuleForm.payeeType}
                          onChange={(e) => setNewRuleForm((p) => ({ ...p, payeeType: e.target.value }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                        >
                          <option value="contractor">External payee</option>
                          <option value="employee">Employee</option>
                        </select>
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>Target payee</span>
                        {newRuleForm.payeeType === "employee" ? (
                          <select
                            value={newRuleForm.employeeId}
                            onChange={(e) => setNewRuleForm((p) => ({ ...p, employeeId: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                          >
                            <option value="">Select employee...</option>
                            {employees.map((emp) => (
                              <option key={emp.id} value={emp.id}>{emp.name}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            list="comm-external-payee-options"
                            placeholder="External payee name..."
                            value={newRuleForm.externalPayeeName}
                            onChange={(e) => setNewRuleForm((p) => ({ ...p, externalPayeeName: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                          />
                        )}
                      </label>
                      <datalist id="comm-external-payee-options">
                        {externalPayees.map((ep) => (
                          <option key={ep.name} value={ep.name} />
                        ))}
                        {contractors.map((c) => (
                          <option key={c.id} value={c.name} />
                        ))}
                      </datalist>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>Basis</span>
                        <select
                          value={newRuleForm.calcBasis}
                          onChange={(e) => setNewRuleForm((p) => ({ ...p, calcBasis: e.target.value }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                        >
                          <option value="pct_fee_revenue">Percentage of full revenue</option>
                          <option value="pct_gross_margin">
                            {isJobCostingClient ? "Percentage of revenue minus external costs" : "Percentage of revenue minus direct costs"}
                          </option>
                          <option value="fixed_amount">Fixed amount</option>
                        </select>
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>{newRuleForm.calcBasis === "fixed_amount" ? `Amount (${currencySymbol})` : "Rate (%)"}</span>
                        {newRuleForm.calcBasis === "fixed_amount" ? (
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={newRuleForm.fixedAmount}
                            onChange={(e) => setNewRuleForm((p) => ({ ...p, fixedAmount: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                          />
                        ) : (
                          <input
                            type="number"
                            min="0"
                            max="100"
                            step="0.1"
                            value={newRuleForm.ratePct}
                            onChange={(e) => setNewRuleForm((p) => ({ ...p, ratePct: e.target.value }))}
                            style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                          />
                        )}
                      </label>
                      <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>
                        <span>Trigger</span>
                        <select
                          value={newRuleForm.paymentTrigger}
                          onChange={(e) => setNewRuleForm((p) => ({ ...p, paymentTrigger: e.target.value }))}
                          style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                        >
                          {Object.entries(TRIGGER_LABELS)
                            .filter(([k]) => k !== "custom_split")
                            .map(([k, lbl]) => (
                              <option key={k} value={k}>{lbl}</option>
                            ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          const ls = String(newRuleForm.leadSource || "").trim();
                          if (!ls) {
                            setBanner({ type: "error", message: "Enter a lead source for the rule." });
                            return;
                          }
                          const isEmp = newRuleForm.payeeType === "employee";
                          if (isEmp && !newRuleForm.employeeId) {
                            setBanner({ type: "error", message: "Select a target employee for the lead-source rule." });
                            return;
                          }
                          if (!isEmp && !String(newRuleForm.externalPayeeName || "").trim()) {
                            setBanner({ type: "error", message: "Enter a target external payee for the lead-source rule." });
                            return;
                          }
                          const payeeDisplayName = isEmp
                            ? employees.find((e) => e.id === newRuleForm.employeeId)?.name || ""
                            : String(newRuleForm.externalPayeeName || "").trim();
                          const ruleObj = {
                            id: `lsr_${Date.now()}`,
                            leadSource: ls,
                            enabled: true,
                            payeeType: newRuleForm.payeeType,
                            employeeId: isEmp ? newRuleForm.employeeId : null,
                            outgoingItemId: !isEmp ? (settingsForm.deliveryExpenseItemId || deliveryExpenseCategories[0]?.id || null) : null,
                            payeeDisplayName,
                            calcBasis: newRuleForm.calcBasis,
                            ratePct: newRuleForm.calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(100, Number(newRuleForm.ratePct) || 0)) / 100,
                            fixedAmount: newRuleForm.calcBasis === "fixed_amount" ? Math.max(0, Number(newRuleForm.fixedAmount) || 0) : 0,
                            paymentTrigger: newRuleForm.paymentTrigger,
                            spreadMonths: Math.max(1, Math.min(120, Number(newRuleForm.spreadMonths) || 3)),
                            retainerDurationMode: newRuleForm.retainerDurationMode,
                            retainerDurationMonths:
                              newRuleForm.retainerDurationMode === "first_x_months"
                                ? Math.max(1, Math.min(120, Number(newRuleForm.retainerDurationMonths) || 12))
                                : null,
                          };
                          setSettingsForm((p) => ({
                            ...p,
                            leadSourceRules: [...(p.leadSourceRules || []), ruleObj],
                          }));
                          setNewRuleForm((p) => ({ ...p, leadSource: "", externalPayeeName: "", fixedAmount: "" }));
                          setBanner({ type: "success", message: "Lead-source rule added. Click Save CRM & lead-source rules to apply." });
                        }}
                        style={{ padding: "7px 12px", borderRadius: "6px", border: "1px solid #0047AB", background: "#eff6ff", color: "#0047AB", fontSize: "12px", fontWeight: 600, cursor: "pointer", height: "32px" }}
                      >
                        Add rule
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {viewingJobTarget && (
        <JobDetailModal
          isOpen={Boolean(viewingJobTarget)}
          target={viewingJobTarget}
          isAdmin={isSysAdmin}
          onClose={(saved) => {
            setViewingJobTarget(null);
            if (saved && selectedClient?.clientId) {
              reload({ silent: true });
              invalidateCachedClientData?.(selectedClient.clientId);
            }
          }}
          onJobSaved={(info) => {
            if (info?.commissionsSaved) {
              applySavedPayload(info.commissionsPayload);
            }
          }}
        />
      )}

      {selectedClient && (
        <JobCommissionsModal
          key={selectedClient?.clientId || selectedClient?.clientName || "none"}
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          surface="pma"
          clientId={selectedClient.clientId}
          clientName={selectedClient.clientName}
          deal={modalDeal}
          commissionsData={data}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReadOnly={isReadOnly}
          isSysAdmin={isSysAdmin}
          onSaved={(savedPayload) => applySavedPayload(savedPayload)}
        />
      )}

      <style>{`
        .pma-comm-defaults-grid {
          display: grid;
          grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
          gap: 16px;
          align-items: start;
        }
        .pma-comm-card {
          box-sizing: border-box;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
        }
        .pma-comm-card label {
          min-width: 0;
          max-width: 100%;
        }
        .pma-comm-card input:not([type="checkbox"]),
        .pma-comm-card select {
          width: 100%;
          min-width: 0;
          max-width: 100%;
          box-sizing: border-box;
        }
        .pma-comm-rules-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 12px;
        }
        .pma-comm-alias-top-grid {
          display: grid;
          grid-template-columns: minmax(0, 1fr) 160px;
          gap: 10px;
        }
        @media (max-width: 980px) {
          .pma-comm-defaults-grid {
            grid-template-columns: minmax(0, 1fr);
          }
        }
        @media (max-width: 640px) {
          .pma-comm-rules-grid,
          .pma-comm-alias-top-grid {
            grid-template-columns: minmax(0, 1fr);
          }
        }
      `}</style>
    </div>
  );
}
