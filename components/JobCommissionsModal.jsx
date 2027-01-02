import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms, toSheetDateFormat, isNoEndDateSentinel, toInputDateFormat } from "../utils/helpers";
import { getVisibleCommissionBasisOptions } from "../utils/directCostsUiVisibility";
import { PushedDateRange } from "./PushedDateIndicator";
import { buildPushedDateTooltip, resolveJobDisplayDates } from "../utils/pipelineDateShiftHelpers";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";

const TRIGGER_LABELS = {
  on_client_payment: "When client pays invoice",
  on_client_invoice: "When invoice is sent",
  on_confirmation: "100% on confirmation",
  monthly_spread: "Spread evenly over months",
  custom_split: "Custom milestone split",
};

function getBasisLabels(isJobCosting = false) {
  return {
    pct_fee_revenue: "Percentage of full revenue",
    pct_gross_margin: "Percentage of revenue minus pass-through costs",
    pct_all_direct_margin: "Percentage of revenue minus all direct costs",
    fixed_amount: "Fixed amount",
  };
}

const RETAINER_MODE_LABELS = {
  ongoing: "Ongoing",
  first_x_months: "First X months",
  one_off: "One-off finder's fee",
};

const STATUS_BADGE_STYLES = {
  pipeline: { bg: "#e0f2fe", color: "#0369a1", border: "#bae6fd", label: "Pipeline forecast" },
  scheduled: { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1", label: "Scheduled" },
  payable: { bg: "#fef3c7", color: "#92400e", border: "#fde68a", label: "Payable now" },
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
  const decimalSep = thousandsSeparator === "." ? "," : ".";
  const formatted = decPart === "00" ? grouped : `${grouped}${decimalSep}${decPart}`;
  return `${n < 0 ? "-" : ""}${currencySymbol}${formatted}`;
}

function fmtPulseDate(val, fallback = "—") {
  if (!val) return fallback;
  if (isNoEndDateSentinel(val)) return "No end date";
  return toSheetDateFormat(val) || fallback;
}

function getDefaultAgreementForm(settings = {}) {
  const defBasis =
    settings?.defaultCalcBasis && settings.defaultCalcBasis !== "none"
      ? settings.defaultCalcBasis
      : "pct_fee_revenue";
  const defRate =
    defBasis !== "fixed_amount" && Number(settings?.defaultRatePct) > 0
      ? String(Math.round(Number(settings.defaultRatePct) * 10000) / 100)
      : "10";
  const defFixed =
    defBasis === "fixed_amount" && Number(settings?.defaultFixedAmount) > 0
      ? String(Number(settings.defaultFixedAmount))
      : "";
  return {
    id: null,
    payeeType: "contractor",
    employeeId: "",
    outgoingItemId: "",
    externalPayeeName: "",
    expenseItemId: settings?.deliveryExpenseItemId || "",
    costType: "delivery",
    createNewContractor: false,
    newContractorName: "",
    newContractorVat: "No",
    newContractorDeliveryPct:
      settings?.defaultPayeeDeliveryPct !== undefined
        ? String(Math.round(Number(settings.defaultPayeeDeliveryPct) * 100))
        : "100",
    calcBasis: defBasis,
    ratePct: defRate,
    fixedAmount: defFixed,
    paymentTrigger: settings?.defaultPaymentTrigger || "on_client_payment",
    spreadMonths: String(settings?.defaultSpreadMonths || 3),
    spreadAnchor: settings?.defaultSpreadAnchor || "confirmation",
    retainerDurationMode: settings?.defaultRetainerDurationMode || "ongoing",
    retainerDurationMonths: String(settings?.defaultRetainerDurationMonths || 12),
    timingOverrideMode: "inherit",
    timingCutoffDay: String(settings?.employeePayrollCutoffDay || 18),
    timingLagDays: String(settings?.contractorLagDays ?? 30),
    customSchedule: [{ label: "Deposit", sharePct: "50", fixedAmount: "", targetYm: "" }, { label: "Completion", sharePct: "50", fixedAmount: "", targetYm: "" }],
    source: "manual",
    crmLocked: false,
    notes: "",
  };
}

export function countRemainingAgreementsForDeal(agreementsList, targetDeal, excludeAgreementId = null) {
  if (!targetDeal || !Array.isArray(agreementsList)) return 0;
  return agreementsList.filter((a) => {
    if (!a || (excludeAgreementId && a.id === excludeAgreementId)) return false;
    if (targetDeal.retainerSeriesId && a.retainerSeriesId === targetDeal.retainerSeriesId) return true;
    if (targetDeal.jobId && a.jobId === targetDeal.jobId) return true;
    return false;
  }).length;
}

export default function JobCommissionsModal({
  isOpen,
  onClose,
  surface = "pma",
  clientId = "",
  clientName = "",
  deal = null,
  commissionsData = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReadOnly = false,
  isSysAdmin = false,
  zIndex = 10060,
  onSaved = null,
}) {
  const overlayZIndex = Math.max(10060, Number(zIndex) || 10060);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);

  const [localData, setLocalData] = useState(commissionsData || null);
  const [loadingData, setLoadingData] = useState(false);
  const [selectedDealKey, setSelectedDealKey] = useState("");
  const [dealSearch, setDealSearch] = useState("");

  const [showForm, setShowForm] = useState(() => {
    if (!isOpen) return false;
    if (!deal) return true;
    const list = Array.isArray(commissionsData?.agreements) ? commissionsData.agreements : null;
    if (!list) return false;
    return !list.some((a) => {
      if (deal.retainerSeriesId && a.retainerSeriesId === deal.retainerSeriesId) return true;
      if (deal.jobId && a.jobId === deal.jobId) return true;
      return false;
    });
  });
  const [form, setForm] = useState(() => getDefaultAgreementForm(commissionsData?.settings));
  const [expandedAgrIds, setExpandedAgrIds] = useState(() => new Set());
  const [editingInstId, setEditingInstId] = useState(null);
  const [instDraft, setInstDraft] = useState({ status: "", overrideYm: "", overridePaymentDate: "", overrideAmount: "" });
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const formBaselineRef = useRef("");
  const instBaselineRef = useRef("");
  const closingAfterDeleteRef = useRef(false);

  useEffect(() => {
    if (commissionsData) setLocalData(commissionsData);
  }, [commissionsData]);

  useEffect(() => {
    if (!isOpen) return;
    closingAfterDeleteRef.current = false;
    setErrorMsg("");
    setSuccessMsg("");
    setConfirmDeleteId(null);
    setEditingInstId(null);
    setDealSearch("");

    if (deal) {
      setSelectedDealKey(deal.retainerSeriesId ? `series:${deal.retainerSeriesId}` : `job:${deal.jobId || ""}`);
      setShowForm(false);
    } else {
      setSelectedDealKey("");
      setShowForm(true);
    }
    const defaultForm = getDefaultAgreementForm((commissionsData || localData)?.settings);
    setForm(defaultForm);
    formBaselineRef.current = JSON.stringify(defaultForm);
  }, [isOpen, deal]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen || !clientId) return;
    if (commissionsData && Array.isArray(commissionsData.deals)) return;
    let cancelled = false;
    setLoadingData(true);
    const loadFresh = async () => {
      try {
        const res =
          surface === "portal"
            ? await fetch(`/api/portal/commissions?clientId=${encodeURIComponent(clientId)}&clientName=${encodeURIComponent(clientName || "")}`)
            : await fetch(`/api/pma/commissions?clientId=${encodeURIComponent(clientId)}&clientName=${encodeURIComponent(clientName || "")}`);
        const d = await res.json().catch(() => ({}));
        if (!cancelled && res.ok && d?.success !== false) {
          setLocalData(d);
        }
      } catch {
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };
    loadFresh();
    return () => {
      cancelled = true;
    };
  }, [isOpen, clientId, clientName, surface, commissionsData]);

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: () =>
      (showForm && JSON.stringify(form) !== formBaselineRef.current) ||
      Boolean(editingInstId && JSON.stringify(instDraft) !== instBaselineRef.current),
    onBeforeEscape: () => {
      if (confirmDeleteId) {
        setConfirmDeleteId(null);
        return true;
      }
      return false;
    },
  });

  const activeData = localData || commissionsData || {};
  const availableDeals = useMemo(() => (Array.isArray(activeData.deals) ? activeData.deals : []), [activeData.deals]);

  const filteredDeals = useMemo(() => {
    const parsedSearch = compileSearchQuery(dealSearch);
    if (parsedSearch.isEmpty) return availableDeals;
    return availableDeals.filter((d) =>
      matchesCompiledSearchQuery([d.customerName, d.jobName, d.projectCode], parsedSearch)
    );
  }, [availableDeals, dealSearch]);

  const activeDeal = useMemo(() => {
    if (deal) {
      const matched =
        availableDeals.find((d) => {
          if (deal.retainerSeriesId && d.retainerSeriesId === deal.retainerSeriesId) return true;
          if (deal.jobId && d.jobId === deal.jobId) return true;
          return false;
        }) || null;
      return matched
        ? {
            ...matched,
            ...deal,
            dealKey: matched.dealKey || deal.dealKey,
            commissions: matched.commissions ?? deal.commissions,
            isJobCosting: deal.isJobCosting ?? matched.isJobCosting,
            externalCosts: deal.externalCosts ?? matched.externalCosts,
          }
        : deal;
    }
    if (!selectedDealKey) return null;
    return availableDeals.find((d) => d.dealKey === selectedDealKey) || null;
  }, [deal, selectedDealKey, availableDeals]);

  const dealAgreements = useMemo(() => {
    const list = Array.isArray(activeData.agreements) ? activeData.agreements : [];
    if (!activeDeal) return [];
    const matched = list.filter((a) => {
      if (activeDeal.retainerSeriesId && a.retainerSeriesId === activeDeal.retainerSeriesId) return true;
      if (activeDeal.jobId && a.jobId === activeDeal.jobId) return true;
      return false;
    });
    return matched;
  }, [activeData.agreements, activeDeal]);

  useEffect(() => {
    if (closingAfterDeleteRef.current) return;
    if (isOpen && deal && dealAgreements.length === 0 && !form.id) {
      setShowForm(true);
    }
  }, [isOpen, deal, dealAgreements.length, form.id]);

  const instalmentsByAgreementId = useMemo(() => {
    const map = new Map();
    for (const inst of activeData.instalments || []) {
      if (!inst?.commissionId) continue;
      if (!map.has(inst.commissionId)) map.set(inst.commissionId, []);
      map.get(inst.commissionId).push(inst);
    }
    return map;
  }, [activeData.instalments]);

  const fmtErr = (msg) => (isSysAdmin ? String(msg || "Operation failed.") : sanitizeSpreadsheetTerms(String(msg || "Operation failed.")));

  const isJobCostingDeal = Boolean(activeDeal?.isJobCosting ?? activeData?.isJobCosting);
  const basisLabels = useMemo(() => getBasisLabels(isJobCostingDeal), [isJobCostingDeal]);
  const visibleBasisOptions = useMemo(
    () =>
      getVisibleCommissionBasisOptions({
        useContr: activeData?.wave10DirectCostsActive ? Boolean(activeData?.useDirectContractorCosts) : true,
        usePt: activeData?.wave10DirectCostsActive ? Boolean(activeData?.useDirectPassthroughCosts) : true,
        isWave10: Boolean(activeData?.wave10DirectCostsActive),
        isJobCosting: isJobCostingDeal,
        currentBasis: form.calcBasis,
      }),
    [activeData?.wave10DirectCostsActive, activeData?.useDirectContractorCosts, activeData?.useDirectPassthroughCosts, isJobCostingDeal, form.calcBasis]
  );
  const feeRevenueNum = Number(activeDeal?.feeRevenue) || 0;
  const rechargedNum = Number(activeDeal?.rechargedExpenses) || 0;
  const directCostsNum = Number(activeDeal?.directCosts) || 0;
  const externalCostsNum = Number(activeDeal?.externalCosts) || 0;
  const deductibleCostsNum = isJobCostingDeal ? externalCostsNum : directCostsNum;
  const netCommissionableRevNum = Math.round((feeRevenueNum - deductibleCostsNum) * 100) / 100;
  const allDirectMarginNum = Math.round((feeRevenueNum - directCostsNum) * 100) / 100;

  const dealTotalCommission = useMemo(() => {
    if (!activeDeal) return 0;
    const sumAgr = dealAgreements.reduce((s, a) => {
      const agrInsts = (instalmentsByAgreementId.get(a.id) || []).filter((i) => i.status !== "cancelled");
      if (agrInsts.length > 0) {
        return s + agrInsts.reduce((si, inst) => si + (Number(inst.unweightedAmount) || 0), 0);
      }
      return s + (Number(a.calculatedTotal) || 0);
    }, 0);
    return Math.round(sumAgr * 100) / 100;
  }, [activeDeal, dealAgreements, instalmentsByAgreementId]);

  const liveFormPreviewAmount = useMemo(() => {
    const rate = Math.max(0, Math.min(100, parseFloat(form.ratePct) || 0)) / 100;
    const fixed = Math.max(0, parseFloat(form.fixedAmount) || 0);
    if (form.calcBasis === "fixed_amount") return Math.round(fixed * 100) / 100;
    if (form.calcBasis === "pct_gross_margin") return Math.round(Math.max(0, netCommissionableRevNum) * rate * 100) / 100;
    if (form.calcBasis === "pct_all_direct_margin") return Math.round(Math.max(0, allDirectMarginNum) * rate * 100) / 100;
    return Math.round(Math.max(0, feeRevenueNum) * rate * 100) / 100;
  }, [form.calcBasis, form.ratePct, form.fixedAmount, feeRevenueNum, netCommissionableRevNum, allDirectMarginNum]);

  const postCommissionMutation = async (bodyObj) => {
    const res =
      surface === "portal"
        ? await fetch("/api/portal/commissions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(bodyObj),
          })
        : await fetch("/api/pma/commissions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(bodyObj),
          });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d?.success === false) {
      throw new Error(d?.error || `Request failed (${res.status}).`);
    }
    setLocalData(d);
    try {
      Promise.resolve(onSaved?.(d)).catch(() => {});
    } catch {}
    return d;
  };

  const handleSaveAgreement = async (e) => {
    e?.preventDefault?.();
    if (isReadOnly || saving) return;
    if (!activeDeal || (!activeDeal.jobId && !activeDeal.retainerSeriesId)) {
      setErrorMsg("Please select a job or retainer first.");
      return;
    }
    if (form.payeeType === "employee" && !form.employeeId) {
      setErrorMsg("Please select an employee payee.");
      return;
    }
    if (form.payeeType === "contractor") {
      if (!String(form.externalPayeeName || form.newContractorName || "").trim() && !form.outgoingItemId) {
        setErrorMsg("Please enter or select an external payee.");
        return;
      }
    }

    setSaving(true);
    setErrorMsg("");
    setSuccessMsg("");
    try {
      const resolvedExtName = String(
        form.createNewContractor
          ? form.newContractorName || form.externalPayeeName
          : form.externalPayeeName || form.newContractorName || ""
      ).trim();
      const matchedEp = externalPayees.find((ep) => ep.name === resolvedExtName) || null;
      const commissionPayload = {
        ...(form.id ? { id: form.id } : {}),
        jobId: activeDeal.jobId || null,
        retainerSeriesId: activeDeal.retainerSeriesId || null,
        tabType: activeDeal.tabType || "confirmed",
        payeeType: form.payeeType,
        ...(form.payeeType === "employee"
          ? { employeeId: form.employeeId }
          : {
              externalPayeeName: resolvedExtName,
              expenseItemId: form.expenseItemId || null,
              costType: form.costType || matchedEp?.defaultCostType || "delivery",
              newContractorVat: form.newContractorVat || matchedEp?.vatApplicable || "No",
            }),
        calcBasis: form.calcBasis,
        ratePct: form.calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(100, parseFloat(form.ratePct) || 0)) / 100,
        fixedAmount: form.calcBasis === "fixed_amount" ? Math.max(0, parseFloat(form.fixedAmount) || 0) : 0,
        paymentTrigger: form.paymentTrigger,
        spreadMonths: Math.max(1, Math.min(120, parseInt(form.spreadMonths, 10) || 1)),
        spreadAnchor: form.spreadAnchor || "confirmation",
        retainerDurationMode: activeDeal.isRetainer || activeDeal.retainerSeriesId ? form.retainerDurationMode : "ongoing",
        retainerDurationMonths:
          (activeDeal.isRetainer || activeDeal.retainerSeriesId) && form.retainerDurationMode === "first_x_months"
            ? Math.max(1, Math.min(120, parseInt(form.retainerDurationMonths, 10) || 12))
            : null,
        timingOverrideMode: form.timingOverrideMode || "inherit",
        timingCutoffDay: form.timingOverrideMode === "cutoff_day" ? Math.max(1, Math.min(31, parseInt(form.timingCutoffDay, 10) || 18)) : null,
        timingLagDays: form.timingOverrideMode === "days_after_trigger" ? Math.max(0, Math.min(365, parseInt(form.timingLagDays, 10) || 0)) : null,
        customSchedule:
          form.paymentTrigger === "custom_split"
            ? (form.customSchedule || []).map((m) => ({
                label: String(m.label || "").trim(),
                ...(m.sharePct !== "" ? { sharePct: parseFloat(m.sharePct) || 0 } : {}),
                ...(m.fixedAmount !== "" ? { fixedAmount: parseFloat(m.fixedAmount) || 0 } : {}),
                targetYm: String(m.targetYm || "").trim(),
              }))
            : [],
        notes: String(form.notes || "").trim(),
        ...(form.id && form.source !== "manual" ? { crmLocked: Boolean(form.crmLocked) } : {}),
      };

      const d = await postCommissionMutation({
        action: "upsert_commission",
        clientId,
        clientName,
        commission: commissionPayload,
      });

      const savedId = d?.result?.commissionId;
      if (savedId) {
        setExpandedAgrIds((prev) => new Set(prev).add(savedId));
      }
      setShowForm(false);
      setForm(getDefaultAgreementForm(activeData.settings));
      setSuccessMsg(form.id ? "Commission updated and forecasts synced." : "Commission added and forecasts synced.");
    } catch (err) {
      setErrorMsg(fmtErr(err.message));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAgreement = async (agrId) => {
    if (isReadOnly || saving || !agrId) return;
    setSaving(true);
    setErrorMsg("");
    setSuccessMsg("");
    try {
      const d = await postCommissionMutation({
        action: "delete_commission",
        clientId,
        clientName,
        commissionId: agrId,
      });
      setConfirmDeleteId(null);
      const nextAgreements = Array.isArray(d?.agreements)
        ? d.agreements
        : dealAgreements.filter((a) => a.id !== agrId);
      const remainingCount = countRemainingAgreementsForDeal(nextAgreements, activeDeal, agrId);
      if (activeDeal && remainingCount === 0) {
        closingAfterDeleteRef.current = true;
        onClose?.();
        return;
      }
      setSuccessMsg("Commission deleted and forecasts updated.");
    } catch (err) {
      setErrorMsg(fmtErr(err.message));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveInstalmentOverride = async (overrideObj) => {
    if (isReadOnly || saving) return;
    setSaving(true);
    setErrorMsg("");
    setSuccessMsg("");
    try {
      await postCommissionMutation({
        action: "override_instalments",
        clientId,
        clientName,
        overrides: [overrideObj],
      });
      setEditingInstId(null);
      setSuccessMsg("Instalment updated.");
    } catch (err) {
      setErrorMsg(fmtErr(err.message));
    } finally {
      setSaving(false);
    }
  };

  const startEditAgreement = (agr) => {
    const expCat = (Array.isArray(activeData.expenseCategories) ? activeData.expenseCategories : []).find(
      (c) => c.id === agr.outgoingItemId
    );
    const nextForm = {
      id: agr.id,
      payeeType: agr.payeeType === "employee" ? "employee" : "contractor",
      employeeId: agr.employeeId || "",
      outgoingItemId: agr.outgoingItemId || "",
      externalPayeeName: agr.payeeType === "employee" ? "" : agr.payeeDisplayName || "",
      expenseItemId: expCat?.id || agr.outgoingItemId || activeData.settings?.deliveryExpenseItemId || "",
      costType: expCat?.costType || "delivery",
      createNewContractor: false,
      newContractorName: "",
      newContractorVat: "No",
      newContractorDeliveryPct: "100",
      calcBasis: agr.calcBasis || "pct_fee_revenue",
      ratePct: agr.ratePct ? String(Math.round(Number(agr.ratePct) * 10000) / 100) : "0",
      fixedAmount: agr.fixedAmount !== null && agr.fixedAmount !== undefined ? String(agr.fixedAmount) : "",
      paymentTrigger: agr.paymentTrigger || "on_client_payment",
      spreadMonths: String(agr.spreadMonths || 3),
      spreadAnchor: agr.spreadAnchor || "confirmation",
      retainerDurationMode: agr.retainerDurationMode || "ongoing",
      retainerDurationMonths: String(agr.retainerDurationMonths || 12),
      timingOverrideMode: agr.timingOverrideMode || "inherit",
      timingCutoffDay: String(agr.timingCutoffDay || activeData.settings?.employeePayrollCutoffDay || 18),
      timingLagDays: String(agr.timingLagDays ?? activeData.settings?.contractorLagDays ?? 30),
      customSchedule:
        Array.isArray(agr.customSchedule) && agr.customSchedule.length > 0
          ? agr.customSchedule.map((m) => ({
              label: m.label || "",
              sharePct: m.sharePct !== undefined ? String(m.sharePct) : "",
              fixedAmount: m.fixedAmount !== undefined ? String(m.fixedAmount) : "",
              targetYm: m.targetYm || "",
            }))
          : getDefaultAgreementForm(activeData.settings).customSchedule,
      source: agr.source || "manual",
      crmLocked:
        agr.source && agr.source !== "manual"
          ? (agr.crmLocked !== undefined ? Boolean(agr.crmLocked) : true)
          : Boolean(agr.crmLocked),
      notes: agr.notes || "",
    };
    formBaselineRef.current = JSON.stringify(nextForm);
    setForm(nextForm);
    setShowForm(true);
    setErrorMsg("");
  };

  if (!isOpen) return null;

  const employees = Array.isArray(activeData.employees) ? activeData.employees : [];
  const contractors = Array.isArray(activeData.contractors) ? activeData.contractors : [];
  const expenseCategories = Array.isArray(activeData.expenseCategories) ? activeData.expenseCategories : [];
  const externalPayees = Array.isArray(activeData.externalPayees) ? activeData.externalPayees : [];
  const savedExternalPayees = externalPayees.filter((ep) => ep.source !== "direct_cost");
  const directCostPayees = externalPayees.filter((ep) => ep.source === "direct_cost");
  const extPayeeNormSet = new Set(externalPayees.map((ep) => String(ep?.name || "").trim().toLowerCase()));
  const dedupedContractors = contractors.filter(
    (c) => !extPayeeNormSet.has(String(c?.name || "").trim().toLowerCase())
  );

  const renderOverrideEditor = (inst) => (
    <div className="job-comm-override-grid">
      <div>
        <label style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#334155", marginBottom: "2px" }}>
          Payout month (YYYY-MM)
        </label>
        <input
          type="text"
          value={instDraft.overrideYm}
          onChange={(e) => setInstDraft((p) => ({ ...p, overrideYm: e.target.value }))}
          placeholder="YYYY-MM"
          style={{ width: "104px", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff" }}
        />
      </div>
      <div>
        <label style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#334155", marginBottom: "2px" }}>
          Payment date
        </label>
        <input
          type="date"
          value={instDraft.overridePaymentDate}
          onChange={(e) => setInstDraft((p) => ({ ...p, overridePaymentDate: e.target.value }))}
          style={{ padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff" }}
        />
      </div>
      <div>
        <label style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#334155", marginBottom: "2px" }}>
          Amount ({currencySymbol})
        </label>
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          value={instDraft.overrideAmount}
          onChange={(e) => setInstDraft((p) => ({ ...p, overrideAmount: e.target.value }))}
          style={{ width: "104px", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff" }}
        />
      </div>
      <div>
        <label style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#334155", marginBottom: "2px" }}>
          Status
        </label>
        <select
          value={instDraft.status}
          onChange={(e) => setInstDraft((p) => ({ ...p, status: e.target.value }))}
          style={{ padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff" }}
        >
          {Object.entries(STATUS_BADGE_STYLES).map(([k, v]) => (
            <option key={k} value={k}>{v.label}</option>
          ))}
        </select>
      </div>
      <div className="job-comm-override-actions">
        <button
          type="button"
          disabled={isReadOnly || saving}
          onClick={() =>
            handleSaveInstalmentOverride({
              id: inst.id,
              status: instDraft.status,
              overrideYm: instDraft.overrideYm,
              overridePaymentDate: instDraft.overridePaymentDate,
              overrideAmount: instDraft.overrideAmount === "" ? null : parseFloat(instDraft.overrideAmount),
            })
          }
          style={{ padding: "6px 12px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, borderRadius: "5px", border: "none", background: "#0047AB", color: "#ffffff", cursor: "pointer" }}
        >
          Apply
        </button>
        {inst.isManualOverride && (
          <button
            type="button"
            disabled={isReadOnly || saving}
            onClick={() => handleSaveInstalmentOverride({ id: inst.id, resetOverride: true })}
            style={{ padding: "6px 10px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", cursor: "pointer" }}
          >
            Reset
          </button>
        )}
      </div>
    </div>
  );

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Job commissions"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        zIndex: overlayZIndex,
        background: "rgba(15, 23, 42, 0.52)",
        backdropFilter: "blur(2px)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      <style>{`
        .job-comm-modal-card, .job-comm-modal-card * { box-sizing: border-box; }
        .job-comm-modal-card input:not([type="checkbox"]),
        .job-comm-modal-card select,
        .job-comm-modal-card textarea { min-width: 0; max-width: 100%; }
        .job-comm-summary-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
        .job-comm-payee-grid { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: 10px; align-items: start; }
        .job-comm-ext-routing-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 96px; gap: 8px; }
        .job-comm-calc-grid { display: grid; grid-template-columns: minmax(0, 1fr) 170px minmax(0, 1fr); gap: 10px; align-items: end; }
        .job-comm-trigger-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
        .job-comm-spread-grid { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 10px; }
        .job-comm-retainer-grid { display: grid; grid-template-columns: minmax(0, 1fr) 160px; gap: 10px; align-items: end; }
        .job-comm-retainer-grid.single { grid-template-columns: minmax(0, 1fr); }
        .job-comm-milestone-row { display: grid; grid-template-columns: minmax(0, 1fr) 85px 100px 105px auto; gap: 6px; align-items: center; }
        .job-comm-override-grid { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
        .job-comm-override-actions { display: inline-flex; gap: 6px; align-items: center; }
        .job-comm-agr-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .job-comm-form-actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding-top: 4px; }
        .job-comm-inst-mobile { display: none; }
        @media (max-width: 640px) {
          .job-comm-modal-header { padding: 12px 14px !important; }
          .job-comm-modal-body { padding: 12px 14px 16px !important; }
          .job-comm-form { padding: 12px !important; }
          .job-comm-summary-grid { grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 8px; padding: 10px 12px !important; }
          .job-comm-payee-grid,
          .job-comm-ext-routing-grid,
          .job-comm-calc-grid,
          .job-comm-trigger-grid,
          .job-comm-spread-grid,
          .job-comm-retainer-grid { grid-template-columns: 1fr; }
          .job-comm-milestone-row {
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 36px;
            gap: 8px;
            padding: 8px;
            border: 1px solid #e2e8f0;
            border-radius: 6px;
            background: #f8fafc;
          }
          .job-comm-ms-label { grid-column: 1 / 3; grid-row: 1; }
          .job-comm-ms-remove { grid-column: 3; grid-row: 1; width: 36px; height: 36px; display: inline-flex; align-items: center; justify-content: center; }
          .job-comm-ms-share { grid-column: 1 / 2; grid-row: 2; }
          .job-comm-ms-fixed { grid-column: 2 / 4; grid-row: 2; }
          .job-comm-ms-ym { grid-column: 1 / 4; grid-row: 3; }
          .job-comm-agr-actions { width: 100%; }
          .job-comm-agr-actions > button { flex: 1 1 auto; min-height: 36px; }
          .job-comm-form-actions { flex-direction: column-reverse; align-items: stretch !important; }
          .job-comm-form-actions > button { width: 100%; min-height: 42px; justify-content: center; }
          .job-comm-inst-desktop { display: none !important; }
          .job-comm-inst-mobile { display: flex; flex-direction: column; gap: 8px; }
          .job-comm-override-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
          .job-comm-override-grid input,
          .job-comm-override-grid select { width: 100% !important; }
          .job-comm-override-actions { grid-column: 1 / -1; display: flex; gap: 8px; }
          .job-comm-override-actions > button { flex: 1 1 auto; min-height: 38px; }
        }
      `}</style>
      <div
        className="job-comm-modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "min(96vw, 820px)",
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(90dvh, calc(100vh - 32px))",
          borderRadius: "12px",
          boxShadow: "0 24px 50px rgba(15, 23, 42, 0.28)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          className="job-comm-modal-header"
          style={{
            padding: mobileViewport ? "12px 14px" : "16px 22px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0f172a" }}>
              Commissions
            </h3>
            <div
              style={{
                fontSize: "var(--pma-text-sm, 12.5px)",
                color: "#475569",
                marginTop: "2px",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: mobileViewport ? "normal" : "nowrap",
                wordBreak: "break-word",
              }}
            >
              {activeDeal ? (() => {
                const effDates = resolveJobDisplayDates(activeDeal);
                const hasDates = Boolean(activeDeal.startDate || activeDeal.endDate || activeDeal.noEndDate);
                return (
                  <>
                    {formatClientNameDisplay(activeDeal.customerName)} — {activeDeal.jobName || "Job"}
                    {hasDates ? (
                      <>
                        {" ("}
                        <PushedDateRange
                          startText={fmtPulseDate(effDates.displayStartDate, "")}
                          endText={activeDeal.noEndDate ? "No end date" : fmtPulseDate(effDates.displayEndDate, "")}
                          separator={activeDeal.startDate && (activeDeal.endDate || activeDeal.noEndDate) ? " to " : ""}
                          isStartPushed={effDates.isStartDatePushed}
                          isEndPushed={effDates.isEndDatePushed}
                          iconSize={10}
                          tooltip={buildPushedDateTooltip({
                            kind: "range",
                            rawStartFormatted: fmtPulseDate(effDates.rawStartDate, ""),
                            rawEndFormatted: activeDeal.noEndDate ? "No end date" : fmtPulseDate(effDates.rawEndDate, ""),
                            isEndPushed: effDates.isEndDatePushed,
                          })}
                        />
                        {")"}
                      </>
                    ) : null}
                  </>
                );
              })() : "Select a job or retainer to attach a commission"}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            aria-label="Close commissions modal"
            style={{
              background: "none",
              border: "none",
              fontSize: "22px",
              color: "#64748b",
              cursor: "pointer",
              lineHeight: 1,
              width: "36px",
              height: "36px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: "8px",
              flexShrink: 0,
            }}
          >
            ×
          </button>
        </div>

        {/* Scrollable body */}
        <div
          ref={bodyRef}
          className="job-comm-modal-body"
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            padding: mobileViewport ? "12px 14px calc(16px + env(safe-area-inset-bottom, 0px))" : "18px 22px",
            overscrollBehavior: "contain",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
          }}
        >
          {loadingData && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-base, 13px)", color: "#475569" }}>
              <Spinner size={15} color="#0047AB" /> Loading commissions...
            </div>
          )}

          {errorMsg && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {errorMsg}
            </div>
          )}
          {successMsg && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {successMsg}
            </div>
          )}

          {/* Deal picker when opened from central tracker */}
          {!deal && (
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
                Job or retainer
              </label>
              <DeferredSearchInput
                type="text"
                value={dealSearch}
                onChange={(e) => setDealSearch(e.target.value)}
                placeholder="Search customer, job name, or project code..."
                debounceMs={80}
                showClearButton
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-input, 13px)",
                  marginBottom: "8px",
                  boxSizing: "border-box",
                }}
              />
              <select
                value={selectedDealKey}
                onChange={(e) => setSelectedDealKey(e.target.value)}
                style={{
                  width: "100%",
                  maxWidth: "100%",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-input, 13px)",
                  background: "#ffffff",
                  color: "#0f172a",
                  textOverflow: "ellipsis",
                }}
              >
                <option value="">Select a confirmed or pipeline job...</option>
                {filteredDeals.map((d) => (
                  <option key={d.dealKey} value={d.dealKey}>
                    [{d.tabType === "pipeline" ? `Pipeline ${Math.round((d.likelihoodPct || 0) * 100)}%` : "Confirmed"}
                    {d.isRetainer ? " · Retainer" : ""}] {formatClientNameDisplay(d.customerName)} — {d.jobName} ({fmtMoney(d.feeRevenue, currencySymbol, thousandsSeparator)})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Financial Header Strip */}
          {activeDeal && (
            <div
              className="job-comm-summary-grid"
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Fee revenue</div>
                <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {fmtMoney(feeRevenueNum, currencySymbol, thousandsSeparator)}
                </div>
                {rechargedNum > 0 && (
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#0369a1" }}>
                    Excl. {fmtMoney(rechargedNum, currencySymbol, thousandsSeparator)} recharged
                  </div>
                )}
              </div>
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
                  {isJobCostingDeal ? "External costs" : "Direct costs"}
                </div>
                <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#334155", marginTop: "2px" }}>
                  {fmtMoney(deductibleCostsNum, currencySymbol, thousandsSeparator)}
                </div>
              </div>
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#4338ca", fontWeight: 600 }}>Total commission</div>
                <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#3730a3", marginTop: "2px" }}>
                  {fmtMoney(dealTotalCommission, currencySymbol, thousandsSeparator)}
                </div>
              </div>
            </div>
          )}

          {/* Existing agreements */}
          {activeDeal && dealAgreements.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                  Commission agreements ({dealAgreements.length})
                </h4>
                {!isReadOnly && !showForm && (
                  <button
                    type="button"
                    onClick={() => {
                      setForm(getDefaultAgreementForm(activeData.settings));
                      setShowForm(true);
                    }}
                    style={{
                      padding: "5px 11px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    + Add another commission
                  </button>
                )}
              </div>

              {dealAgreements.map((agr) => {
                const insts = instalmentsByAgreementId.get(agr.id) || [];
                const isExpanded = expandedAgrIds.has(agr.id);
                const agrIsJc = Boolean(agr.isJobCosting ?? isJobCostingDeal);
                const basisText =
                  agr.calcBasis === "fixed_amount"
                    ? `Fixed ${fmtMoney(agr.fixedAmount, currencySymbol, thousandsSeparator)}`
                    : `${Math.round(Number(agr.ratePct || 0) * 10000) / 100}% of ${
                        agr.calcBasis === "pct_gross_margin"
                          ? agrIsJc
                            ? "revenue minus external costs"
                            : "revenue minus direct costs"
                          : "full revenue"
                      }`;
                return (
                  <div key={agr.id} style={{ border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden", background: "#ffffff" }}>
                    <div
                      style={{
                        padding: "11px 14px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        flexWrap: "wrap",
                        background: "#ffffff",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13.5px)", color: "#0f172a" }}>
                            {agr.payeeDisplayName || "Unlinked payee"}
                          </span>
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              padding: "1px 7px",
                              borderRadius: "999px",
                              background: agr.payeeType === "employee" ? "#eff6ff" : agr.payeeType === "contractor" ? "#f0fdf4" : "#fef3c7",
                              color: agr.payeeType === "employee" ? "#1d4ed8" : agr.payeeType === "contractor" ? "#166534" : "#92400e",
                              border: `1px solid ${agr.payeeType === "employee" ? "#bfdbfe" : agr.payeeType === "contractor" ? "#bbf7d0" : "#fde68a"}`,
                            }}
                          >
                            {agr.payeeType === "employee" ? "Employee" : agr.payeeType === "contractor" ? "External payee" : "Unlinked payee"}
                          </span>
                          <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", fontWeight: 600 }}>{basisText}</span>
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", display: "flex", flexWrap: "wrap", gap: "8px" }}>
                          <span>{TRIGGER_LABELS[agr.paymentTrigger] || agr.paymentTrigger}</span>
                          {activeDeal.isRetainer && (
                            <span>
                              · {agr.retainerDurationMode === "first_x_months" ? `First ${agr.retainerDurationMonths} months` : RETAINER_MODE_LABELS[agr.retainerDurationMode] || "Ongoing"}
                            </span>
                          )}
                          <span>· Calculated: <strong style={{ color: "#3730a3" }}>{fmtMoney(agr.calculatedTotal, currencySymbol, thousandsSeparator)}</strong></span>
                        </div>
                      </div>

                      <div className="job-comm-agr-actions">
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedAgrIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(agr.id)) next.delete(agr.id);
                              else next.add(agr.id);
                              return next;
                            });
                          }}
                          style={{
                            padding: "4px 9px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: isExpanded ? "#eff6ff" : "#f8fafc",
                            color: "#1e293b",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {isExpanded ? "Hide" : "Show"} schedule ({insts.length})
                        </button>
                        {!isReadOnly && (
                          <>
                            <button
                              type="button"
                              onClick={() => startEditAgreement(agr)}
                              style={{
                                padding: "4px 9px",
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#0047AB",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Edit
                            </button>
                            {confirmDeleteId === agr.id ? (
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => handleDeleteAgreement(agr.id)}
                                style={{
                                  padding: "4px 9px",
                                  borderRadius: "5px",
                                  border: "none",
                                  background: "#dc2626",
                                  color: "#ffffff",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: 600,
                                  cursor: saving ? "wait" : "pointer",
                                }}
                              >
                                Confirm delete
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(agr.id)}
                                style={{
                                  padding: "4px 9px",
                                  borderRadius: "5px",
                                  border: "1px solid #fecaca",
                                  background: "#fef2f2",
                                  color: "#b91c1c",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                }}
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div style={{ borderTop: "1px solid #e2e8f0", background: "#f8fafc", padding: "10px 14px" }}>
                        {insts.length === 0 ? (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>No instalments scheduled for this agreement yet.</div>
                        ) : (
                          <>
                            <div className="job-comm-inst-desktop" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                                <thead>
                                  <tr style={{ textAlign: "left", color: "#64748b", borderBottom: "1px solid #e2e8f0" }}>
                                    <th style={{ padding: "5px 6px", fontWeight: 600 }}>Description</th>
                                    <th style={{ padding: "5px 6px", fontWeight: 600 }}>Payout month</th>
                                    <th style={{ padding: "5px 6px", fontWeight: 600 }}>Pay date</th>
                                    <th style={{ padding: "5px 6px", fontWeight: 600, textAlign: "right" }}>Amount</th>
                                    <th style={{ padding: "5px 6px", fontWeight: 600 }}>Status</th>
                                    {!isReadOnly && <th style={{ padding: "5px 6px", fontWeight: 600, textAlign: "right" }}>Actions</th>}
                                  </tr>
                                </thead>
                                <tbody>
                                  {insts.map((inst) => {
                                    const stMeta = STATUS_BADGE_STYLES[inst.status] || STATUS_BADGE_STYLES.scheduled;
                                    const isEditingThis = editingInstId === inst.id;
                                    return (
                                      <React.Fragment key={inst.id}>
                                        <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                                          <td style={{ padding: "6px", color: "#1e293b" }}>
                                            <div>{inst.description || `Instalment #${inst.instalmentIndex + 1}`}</div>
                                            {inst.isManualOverride && (
                                              <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#4338ca", fontWeight: 600 }}>Manual override</span>
                                            )}
                                          </td>
                                          <td style={{ padding: "6px", color: "#334155", whiteSpace: "nowrap" }}>{inst.scheduledYm || "—"}</td>
                                          <td style={{ padding: "6px", color: "#64748b", whiteSpace: "nowrap" }}>{fmtPulseDate(inst.paymentDate)}</td>
                                          <td style={{ padding: "6px", textAlign: "right", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>
                                            {fmtMoney(inst.effectiveAmount, currencySymbol, thousandsSeparator)}
                                            {inst.status === "pipeline" && inst.unweightedAmount !== inst.effectiveAmount && (
                                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", fontWeight: 500 }}>
                                                of {fmtMoney(inst.unweightedAmount, currencySymbol, thousandsSeparator)}
                                              </div>
                                            )}
                                          </td>
                                          <td style={{ padding: "6px", whiteSpace: "nowrap" }}>
                                            <span
                                              style={{
                                                padding: "1px 7px",
                                                borderRadius: "999px",
                                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                                fontWeight: 600,
                                                background: stMeta.bg,
                                                color: stMeta.color,
                                                border: `1px solid ${stMeta.border}`,
                                              }}
                                            >
                                              {stMeta.label}
                                            </span>
                                          </td>
                                          {!isReadOnly && (
                                            <td style={{ padding: "6px", textAlign: "right", whiteSpace: "nowrap" }}>
                                              <div style={{ display: "inline-flex", gap: "4px" }}>
                                                {inst.status === "scheduled" && (
                                                  <button
                                                    type="button"
                                                    disabled={saving}
                                                    onClick={() => handleSaveInstalmentOverride({ id: inst.id, status: "payable" })}
                                                    style={{ padding: "2px 6px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #fde68a", background: "#fffbeb", color: "#92400e", cursor: "pointer" }}
                                                  >
                                                    Mark payable
                                                  </button>
                                                )}
                                                {inst.status !== "paid" && inst.status !== "cancelled" && (
                                                  <button
                                                    type="button"
                                                    disabled={saving}
                                                    onClick={() => handleSaveInstalmentOverride({ id: inst.id, status: "paid" })}
                                                    style={{ padding: "2px 6px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #bbf7d0", background: "#dcfce7", color: "#166534", cursor: "pointer" }}
                                                  >
                                                    Mark paid
                                                  </button>
                                                )}
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    if (isEditingThis) {
                                                      setEditingInstId(null);
                                                    } else {
                                                      setEditingInstId(inst.id);
                                                      const nextInst = {
                                                        status: inst.status,
                                                        overrideYm: inst.overrideYm || inst.scheduledYm || "",
                                                        overridePaymentDate: toInputDateFormat(inst.overridePaymentDate || inst.paymentDate || ""),
                                                        overrideAmount: String(inst.overrideAmount ?? inst.unweightedAmount ?? ""),
                                                      };
                                                      instBaselineRef.current = JSON.stringify(nextInst);
                                                      setInstDraft(nextInst);
                                                    }
                                                  }}
                                                  style={{ padding: "2px 6px", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", cursor: "pointer" }}
                                                >
                                                  {isEditingThis ? "Cancel" : "Override"}
                                                </button>
                                              </div>
                                            </td>
                                          )}
                                        </tr>
                                        {isEditingThis && (
                                          <tr style={{ background: "#eef2ff" }}>
                                            <td colSpan={isReadOnly ? 5 : 6} style={{ padding: "8px 10px" }}>
                                              {renderOverrideEditor(inst)}
                                            </td>
                                          </tr>
                                        )}
                                      </React.Fragment>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>

                            <div className="job-comm-inst-mobile">
                              {insts.map((inst) => {
                                const stMeta = STATUS_BADGE_STYLES[inst.status] || STATUS_BADGE_STYLES.scheduled;
                                const isEditingThis = editingInstId === inst.id;
                                return (
                                  <div
                                    key={`mob:${inst.id}`}
                                    style={{
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "8px",
                                      padding: "10px 12px",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "8px",
                                    }}
                                  >
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                                      <div style={{ minWidth: 0 }}>
                                        <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#1e293b", wordBreak: "break-word" }}>
                                          {inst.description || `Instalment #${inst.instalmentIndex + 1}`}
                                        </div>
                                        {inst.isManualOverride && (
                                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#4338ca", fontWeight: 600 }}>Manual override</span>
                                        )}
                                      </div>
                                      <div style={{ textAlign: "right", flexShrink: 0 }}>
                                        <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0f172a" }}>
                                          {fmtMoney(inst.effectiveAmount, currencySymbol, thousandsSeparator)}
                                        </div>
                                        {inst.status === "pipeline" && inst.unweightedAmount !== inst.effectiveAmount && (
                                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                                            of {fmtMoney(inst.unweightedAmount, currencySymbol, thousandsSeparator)}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                                      <span>
                                        Month: <strong style={{ color: "#1e293b" }}>{inst.scheduledYm || "—"}</strong>
                                        {inst.paymentDate ? ` · Pay: ${fmtPulseDate(inst.paymentDate)}` : ""}
                                      </span>
                                      <span
                                        style={{
                                          padding: "2px 8px",
                                          borderRadius: "999px",
                                          fontSize: "var(--pma-text-2xs, 10.5px)",
                                          fontWeight: 600,
                                          background: stMeta.bg,
                                          color: stMeta.color,
                                          border: `1px solid ${stMeta.border}`,
                                        }}
                                      >
                                        {stMeta.label}
                                      </span>
                                    </div>
                                    {!isReadOnly && (
                                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                                        {inst.status === "scheduled" && (
                                          <button
                                            type="button"
                                            disabled={saving}
                                            onClick={() => handleSaveInstalmentOverride({ id: inst.id, status: "payable" })}
                                            style={{ flex: "1 1 auto", padding: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #fde68a", background: "#fffbeb", color: "#92400e", cursor: "pointer" }}
                                          >
                                            Mark payable
                                          </button>
                                        )}
                                        {inst.status !== "paid" && inst.status !== "cancelled" && (
                                          <button
                                            type="button"
                                            disabled={saving}
                                            onClick={() => handleSaveInstalmentOverride({ id: inst.id, status: "paid" })}
                                            style={{ flex: "1 1 auto", padding: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #bbf7d0", background: "#dcfce7", color: "#166534", cursor: "pointer" }}
                                          >
                                            Mark paid
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (isEditingThis) {
                                              setEditingInstId(null);
                                            } else {
                                              setEditingInstId(inst.id);
                                              const nextInst = {
                                                status: inst.status,
                                                overrideYm: inst.overrideYm || inst.scheduledYm || "",
                                                overridePaymentDate: toInputDateFormat(inst.overridePaymentDate || inst.paymentDate || ""),
                                                overrideAmount: String(inst.overrideAmount ?? inst.unweightedAmount ?? ""),
                                              };
                                              instBaselineRef.current = JSON.stringify(nextInst);
                                              setInstDraft(nextInst);
                                            }
                                          }}
                                          style={{ flex: "1 1 auto", padding: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", cursor: "pointer" }}
                                        >
                                          {isEditingThis ? "Cancel" : "Override"}
                                        </button>
                                      </div>
                                    )}
                                    {isEditingThis && (
                                      <div style={{ background: "#eef2ff", borderRadius: "6px", padding: "10px" }}>
                                        {renderOverrideEditor(inst)}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Add / Edit Agreement Form */}
          {!isReadOnly && showForm && (
            <form
              className="job-comm-form"
              onSubmit={handleSaveAgreement}
              style={{
                border: "1px solid #bfdbfe",
                background: "#f8fafc",
                borderRadius: "8px",
                padding: "14px 16px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0047AB" }}>
                  {form.id ? "Edit commission agreement" : "Add commission agreement"}
                </h4>
                {dealAgreements.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowForm(false);
                      setForm(getDefaultAgreementForm(activeData.settings));
                    }}
                    style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                  >
                    Cancel
                  </button>
                )}
              </div>

              {/* Payee selection */}
              <div className="job-comm-payee-grid">
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Payee type
                  </label>
                  <select
                    value={form.payeeType}
                    onChange={(e) => setForm((p) => ({ ...p, payeeType: e.target.value, createNewContractor: false }))}
                    style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                  >
                    <option value="contractor">External payee</option>
                    <option value="employee">Employee</option>
                  </select>
                </div>

                {form.payeeType === "employee" ? (
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Employee
                    </label>
                    <select
                      value={form.employeeId}
                      onChange={(e) => setForm((p) => ({ ...p, employeeId: e.target.value }))}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                    >
                      <option value="">Select an employee...</option>
                      {employees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.name}{emp.roleTitle ? ` (${emp.roleTitle})` : ""}
                        </option>
                      ))}
                    </select>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                      Calculates PAYE, NIC &amp; pension via payroll and routes employer P&amp;L cost into Other expenses (leaving base salaries clean).
                    </div>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>External payee (person or company)</label>
                      {(externalPayees.length > 0 || dedupedContractors.length > 0) && (
                        <button
                          type="button"
                          onClick={() =>
                            setForm((p) => ({
                              ...p,
                              createNewContractor: !p.createNewContractor,
                              externalPayeeName: p.createNewContractor ? externalPayees[0]?.name || dedupedContractors[0]?.name || "" : "",
                              newContractorName: "",
                            }))
                          }
                          style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", padding: 0 }}
                        >
                          {form.createNewContractor ? "Choose saved external payee" : "+ New external payee"}
                        </button>
                      )}
                    </div>
                    {!form.createNewContractor && (externalPayees.length > 0 || dedupedContractors.length > 0) ? (
                      <select
                        value={form.externalPayeeName}
                        onChange={(e) => {
                          const name = e.target.value;
                          const matched = externalPayees.find((ep) => ep.name === name);
                          setForm((p) => ({
                            ...p,
                            externalPayeeName: name,
                            ...(matched ? { costType: matched.defaultCostType || "delivery", newContractorVat: matched.vatApplicable || "No" } : {}),
                          }));
                        }}
                        style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                      >
                        <option value="">Select an external payee...</option>
                        {savedExternalPayees.length > 0 && (
                          <optgroup label="Saved external payees">
                            {savedExternalPayees.map((ep) => (
                              <option key={ep.name} value={ep.name}>
                                {ep.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {(directCostPayees.length > 0 || dedupedContractors.length > 0) && (
                          <optgroup label="Direct cost contractors">
                            {directCostPayees.map((ep) => (
                              <option key={`dc:${ep.name}`} value={ep.name}>
                                {ep.name}
                              </option>
                            ))}
                            {dedupedContractors.map((c) => (
                              <option key={`legacy:${c.id}`} value={c.name}>
                                {c.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={form.createNewContractor ? form.newContractorName : form.externalPayeeName}
                        onChange={(e) =>
                          setForm((p) =>
                            p.createNewContractor
                              ? { ...p, newContractorName: e.target.value }
                              : { ...p, externalPayeeName: e.target.value }
                          )
                        }
                        placeholder="e.g. Noughts & Ones"
                        style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                      />
                    )}
                    <div className="job-comm-ext-routing-grid">
                      <select
                        value={form.costType}
                        onChange={(e) => {
                          const ct = e.target.value;
                          const defId = ct === "non_delivery" ? activeData.settings?.nonDeliveryExpenseItemId : activeData.settings?.deliveryExpenseItemId;
                          setForm((p) => ({ ...p, costType: ct, ...(defId ? { expenseItemId: defId } : {}) }));
                        }}
                        style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                      >
                        <option value="delivery">Other costs - delivery</option>
                        <option value="non_delivery">Other costs - non-delivery</option>
                      </select>
                      <select
                        value={form.expenseItemId}
                        onChange={(e) => {
                          const chosen = expenseCategories.find((c) => c.id === e.target.value);
                          setForm((p) => ({
                            ...p,
                            expenseItemId: e.target.value,
                            ...(chosen ? { costType: chosen.costType || p.costType } : {}),
                          }));
                        }}
                        style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                      >
                        <option value="">Auto ({activeData.settings?.defaultExpenseCategory || "Referral fees"})</option>
                        {expenseCategories.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                      <select
                        value={form.newContractorVat}
                        onChange={(e) => setForm((p) => ({ ...p, newContractorVat: e.target.value }))}
                        title="VAT applicable"
                        style={{ padding: "6px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                      >
                        <option value="No">VAT: No</option>
                        <option value="Yes">VAT: Yes</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* Calculation Basis & Amount */}
              <div className="job-comm-calc-grid">
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Calculation basis
                  </label>
                  <select
                    value={form.calcBasis}
                    onChange={(e) => setForm((p) => ({ ...p, calcBasis: e.target.value }))}
                    style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                  >
                    {visibleBasisOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>

                {form.calcBasis === "fixed_amount" ? (
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Fixed amount ({currencySymbol})
                    </label>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      value={form.fixedAmount}
                      onChange={(e) => setForm((p) => ({ ...p, fixedAmount: e.target.value }))}
                      placeholder="0.00"
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                    />
                  </div>
                ) : (
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Commission rate (%)
                    </label>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      max="100"
                      value={form.ratePct}
                      onChange={(e) => setForm((p) => ({ ...p, ratePct: e.target.value }))}
                      placeholder="10"
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                    />
                  </div>
                )}

                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#eef2ff", border: "1px solid #c7d2fe", fontSize: "var(--pma-text-sm, 12.5px)", color: "#3730a3", fontWeight: 600 }}>
                  Estimated total: {fmtMoney(liveFormPreviewAmount, currencySymbol, thousandsSeparator)}
                  {activeDeal?.isRetainer ? " / period" : ""}
                </div>
              </div>

              {form.calcBasis !== "fixed_amount" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                    Commission payable on
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "8px" }}>
                    {getVisibleCommissionBasisOptions({ useContr: Boolean(activeData?.useDirectContractorCosts), usePt: Boolean(activeData?.useDirectPassthroughCosts), isWave10: Boolean(activeData?.wave10DirectCostsActive), isJobCosting: Boolean(isJobCostingDeal), currentBasis: form.calcBasis }).filter((o) => o.value !== "fixed_amount").map((opt) => {
                      const amt = opt.value === "pct_fee_revenue" ? feeRevenueNum : opt.value === "pct_gross_margin" ? Math.max(0, netCommissionableRevNum) : Math.max(0, allDirectMarginNum);
                      const active = form.calcBasis === opt.value;
                      return (
                        <button key={opt.value} type="button" disabled={isReadOnly} onClick={() => setForm((p) => ({ ...p, calcBasis: opt.value }))} style={{ textAlign: "left", padding: "7px 10px", borderRadius: "6px", border: active ? "1.5px solid #0047AB" : "1px solid #cbd5e1", background: active ? "#eff6ff" : "#ffffff", color: active ? "#0047AB" : "#334155", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer", fontFamily: "inherit" }}>
                          {opt.shortButtonLabel} ({fmtMoney(amt, currencySymbol, thousandsSeparator)})
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Payment Trigger & Timing Override */}
              <div className="job-comm-trigger-grid">
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Payment schedule trigger
                  </label>
                  <select
                    value={form.paymentTrigger}
                    onChange={(e) => setForm((p) => ({ ...p, paymentTrigger: e.target.value }))}
                    style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                  >
                    {Object.entries(TRIGGER_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>{lbl}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Payout month rule
                  </label>
                  <select
                    value={form.timingOverrideMode}
                    onChange={(e) => setForm((p) => ({ ...p, timingOverrideMode: e.target.value }))}
                    style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                  >
                    <option value="inherit">Use client default</option>
                    <option value="same_month">Same month as trigger</option>
                    <option value="next_month">Month after trigger</option>
                    <option value="cutoff_day">Payroll cutoff day of month</option>
                    <option value="days_after_trigger">Days after trigger date</option>
                  </select>
                </div>
              </div>

              {form.timingOverrideMode === "cutoff_day" && (
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  <label style={{ fontWeight: 600, color: "#334155" }}>Payroll cutoff day (1–31):</label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="1"
                    max="31"
                    value={form.timingCutoffDay}
                    onChange={(e) => setForm((p) => ({ ...p, timingCutoffDay: e.target.value }))}
                    style={{ width: "80px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                  />
                  <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>Triggers on or before this day pay in the same month.</span>
                </div>
              )}

              {form.timingOverrideMode === "days_after_trigger" && (
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  <label style={{ fontWeight: 600, color: "#334155" }}>Days after trigger:</label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="0"
                    max="365"
                    value={form.timingLagDays}
                    onChange={(e) => setForm((p) => ({ ...p, timingLagDays: e.target.value }))}
                    style={{ width: "84px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                  />
                </div>
              )}

              {form.paymentTrigger === "monthly_spread" && (
                <div className="job-comm-spread-grid">
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Number of months
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min="1"
                      max="120"
                      value={form.spreadMonths}
                      onChange={(e) => setForm((p) => ({ ...p, spreadMonths: e.target.value }))}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                    />
                  </div>
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Spread starts from
                    </label>
                    <select
                      value={form.spreadAnchor}
                      onChange={(e) => setForm((p) => ({ ...p, spreadAnchor: e.target.value }))}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                    >
                      <option value="confirmation">Confirmation date</option>
                      <option value="job_start">Job start date</option>
                      <option value="first_invoice">First invoice date</option>
                    </select>
                  </div>
                </div>
              )}

              {form.paymentTrigger === "custom_split" && (
                <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "10px 12px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "6px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>Custom milestone splits</span>
                    <button
                      type="button"
                      onClick={() =>
                        setForm((p) => ({
                          ...p,
                          customSchedule: [...(p.customSchedule || []), { label: "", sharePct: "", fixedAmount: "", targetYm: "" }],
                        }))
                      }
                      style={{ padding: "4px 9px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, borderRadius: "5px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#0047AB", cursor: "pointer" }}
                    >
                      + Add milestone
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    {(form.customSchedule || []).map((m, idx) => (
                      <div key={idx} className="job-comm-milestone-row">
                        <input
                          type="text"
                          className="job-comm-ms-label"
                          value={m.label}
                          onChange={(e) => {
                            const val = e.target.value;
                            setForm((p) => ({
                              ...p,
                              customSchedule: p.customSchedule.map((item, i) => (i === idx ? { ...item, label: val } : item)),
                            }));
                          }}
                          placeholder={`Milestone ${idx + 1}`}
                          style={{ width: "100%", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#ffffff" }}
                        />
                        <input
                          type="number"
                          inputMode="decimal"
                          step="0.01"
                          className="job-comm-ms-share"
                          value={m.sharePct}
                          onChange={(e) => {
                            const val = e.target.value;
                            setForm((p) => ({
                              ...p,
                              customSchedule: p.customSchedule.map((item, i) => (i === idx ? { ...item, sharePct: val } : item)),
                            }));
                          }}
                          placeholder="Share %"
                          style={{ width: "100%", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#ffffff" }}
                        />
                        <input
                          type="number"
                          inputMode="decimal"
                          step="0.01"
                          className="job-comm-ms-fixed"
                          value={m.fixedAmount}
                          onChange={(e) => {
                            const val = e.target.value;
                            setForm((p) => ({
                              ...p,
                              customSchedule: p.customSchedule.map((item, i) => (i === idx ? { ...item, fixedAmount: val } : item)),
                            }));
                          }}
                          placeholder={`Or ${currencySymbol}`}
                          style={{ width: "100%", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#ffffff" }}
                        />
                        <input
                          type="text"
                          className="job-comm-ms-ym"
                          value={m.targetYm}
                          onChange={(e) => {
                            const val = e.target.value;
                            setForm((p) => ({
                              ...p,
                              customSchedule: p.customSchedule.map((item, i) => (i === idx ? { ...item, targetYm: val } : item)),
                            }));
                          }}
                          placeholder="YYYY-MM"
                          style={{ width: "100%", padding: "5px 7px", fontSize: "var(--pma-text-sm, 12px)", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#ffffff" }}
                        />
                        <button
                          type="button"
                          className="job-comm-ms-remove"
                          onClick={() =>
                            setForm((p) => ({
                              ...p,
                              customSchedule: p.customSchedule.filter((_, i) => i !== idx),
                            }))
                          }
                          aria-label={`Remove milestone ${idx + 1}`}
                          style={{ background: "none", border: "none", color: "#dc2626", cursor: "pointer", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}
                          title="Remove milestone"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(activeDeal?.isRetainer || activeDeal?.retainerSeriesId) && (
                <div className={`job-comm-retainer-grid${form.retainerDurationMode === "first_x_months" ? "" : " single"}`}>
                  <div>
                    <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                      Retainer commission duration
                    </label>
                    <select
                      value={form.retainerDurationMode}
                      onChange={(e) => setForm((p) => ({ ...p, retainerDurationMode: e.target.value }))}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", background: "#ffffff" }}
                    >
                      <option value="ongoing">Ongoing across all retainer periods</option>
                      <option value="first_x_months">First X months only</option>
                      <option value="one_off">One-off finder&apos;s fee</option>
                    </select>
                  </div>
                  {form.retainerDurationMode === "first_x_months" && (
                    <div>
                      <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                        Months cap
                      </label>
                      <input
                        type="number"
                        inputMode="numeric"
                        min="1"
                        max="120"
                        value={form.retainerDurationMonths}
                        onChange={(e) => setForm((p) => ({ ...p, retainerDurationMonths: e.target.value }))}
                        style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                      />
                    </div>
                  )}
                </div>
              )}

              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                  Notes (optional)
                </label>
                <input
                  type="text"
                  value={form.notes}
                  onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                  placeholder="Optional reference or terms note..."
                  style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                />
              </div>

              {form.id && form.source !== "manual" && (
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#334155", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(form.crmLocked)}
                    onChange={(e) => setForm((p) => ({ ...p, crmLocked: e.target.checked }))}
                  />
                  <span>Lock manual changes against future CRM updates</span>
                </label>
              )}

              <div className="job-comm-form-actions">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    if (dealAgreements.length > 0) {
                      setShowForm(false);
                      setForm(getDefaultAgreementForm(activeData.settings));
                    } else {
                      onClose?.();
                    }
                  }}
                  style={{
                    padding: "8px 14px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: saving ? "wait" : "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isReadOnly || saving || !activeDeal}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: saving || !activeDeal ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: saving ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving && <Spinner size={13} color="#ffffff" />}
                  <span>{form.id ? "Save changes" : "Save commission"}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
