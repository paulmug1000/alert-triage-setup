import React, { useState, useEffect, useMemo } from "react";
import { toast, dismissToast } from "../../utils/toastManager";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { getVisibleCommissionBasisOptions } from "../../utils/directCostsUiVisibility";

const TRIGGER_LABELS = {
  on_client_payment: "When client pays invoice",
  on_client_invoice: "When invoice is sent",
  on_confirmation: "100% on confirmation",
  monthly_spread: "Spread evenly over months",
  custom_split: "Custom milestone split",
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

export function buildSettingsFormState(settings) {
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
      s.defaultRatePct !== undefined && s.defaultRatePct !== null && Number.isFinite(Number(s.defaultRatePct)) && Number(s.defaultRatePct) >= 0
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

const DEFAULT_PRIMARY_BTN_STYLE = {
  background: "#0047AB",
  color: "#ffffff",
  border: "none",
  borderRadius: "6px",
  fontWeight: 600,
  cursor: "pointer",
};

export default function CommissionsSettingsPanel({
  clientId = "",
  clientName = "",
  data = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReadOnly = false,
  isSysAdmin = false,
  styles = null,
  onSaved = null,
}) {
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
  const isJobCostingClient = Boolean(data?.isJobCosting);
  const isWave10Active = Boolean(data?.wave10DirectCostsActive);
  const commUseContr = isWave10Active ? Boolean(data?.useDirectContractorCosts) : true;
  const commUsePt = isWave10Active ? Boolean(data?.useDirectPassthroughCosts) : true;
  const settingsBasisOptions = useMemo(() => getVisibleCommissionBasisOptions({ useContr: commUseContr, usePt: commUsePt, isWave10: isWave10Active, isJobCosting: isJobCostingClient, currentBasis: settingsForm.defaultCalcBasis }), [commUseContr, commUsePt, isWave10Active, isJobCostingClient, settingsForm.defaultCalcBasis]);
  const newRuleBasisOptions = useMemo(() => getVisibleCommissionBasisOptions({ useContr: commUseContr, usePt: commUsePt, isWave10: isWave10Active, isJobCosting: isJobCostingClient, currentBasis: newRuleForm.calcBasis }), [commUseContr, commUsePt, isWave10Active, isJobCostingClient, newRuleForm.calcBasis]);

  const primaryBtnStyle = styles?.button || DEFAULT_PRIMARY_BTN_STYLE;
  const fmtErr = (msg) =>
    isSysAdmin ? String(msg || "An error occurred.") : sanitizeSpreadsheetTerms(String(msg || "An error occurred."));

  const handleSaveSettings = async (e) => {
    e?.preventDefault?.();
    if (isReadOnly || !clientId) return;
    setSavingSettings(true);
    dismissToast("commissions-settings");
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_settings",
          clientId,
          clientName,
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
              settingsForm.defaultCalcBasis === "pct_fee_revenue" || settingsForm.defaultCalcBasis === "pct_gross_margin" || settingsForm.defaultCalcBasis === "pct_all_direct_margin"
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
      onSaved?.(json, { fullCacheBust: true });
      toast.success("Commission defaults saved and forecasts recalculated.", { id: "commissions-settings" });
    } catch (err) {
      toast.error(fmtErr(err?.message), { id: "commissions-settings" });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveAlias = async (e) => {
    e?.preventDefault?.();
    if (isReadOnly || !clientId) return;
    if (!aliasForm.aliasRaw.trim()) {
      toast.error("Enter a CRM payee name alias.", { id: "commissions-settings" });
      return;
    }
    setSavingAlias(true);
    dismissToast("commissions-settings");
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
          clientId,
          clientName,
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
      onSaved?.(json);
      toast.success("Payee alias saved and unlinked items re-matched.", { id: "commissions-settings" });
    } catch (err) {
      toast.error(fmtErr(err?.message), { id: "commissions-settings" });
    } finally {
      setSavingAlias(false);
    }
  };

  const handleDeleteAlias = async (aliasId) => {
    if (isReadOnly || !clientId) return;
    setDeletingAliasId(aliasId);
    dismissToast("commissions-settings");
    try {
      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_alias",
          clientId,
          clientName,
          aliasId,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) throw new Error(json.error || "Failed removing payee alias.");
      onSaved?.(json);
    } catch (err) {
      toast.error(fmtErr(err?.message), { id: "commissions-settings" });
    } finally {
      setDeletingAliasId(null);
    }
  };

  return (
    <div className="pma-comm-defaults-grid">
      {/* Left: Client commission rules */}
      <form onSubmit={handleSaveSettings} className="pma-comm-card" style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#1e293b" }}>Client commission rules</h3>
        <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
          Configure default payment triggers, default retainer duration (also applied automatically when a CRM deal has no mapped commission terms), employee payroll cutoff timing, external payee payment lag, expense category routing, and Pulse Portal visibility.
        </p>

        <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e293b", cursor: isReadOnly ? "default" : "pointer" }}>
          <input
            type="checkbox"
            disabled={isReadOnly}
            checked={Boolean(settingsForm.enabled)}
            onChange={(e) => setSettingsForm((p) => ({ ...p, enabled: e.target.checked }))}
          />
          <span>Enable commission forecasting for this client</span>
        </label>

        <div className="pma-comm-rules-grid">
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Portal menu visibility</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.portalMenuVisible}
              onChange={(e) => setSettingsForm((p) => ({ ...p, portalMenuVisible: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              <option value="auto">Auto (show once agreements exist)</option>
              <option value="yes">Always show in Pulse Portal</option>
              <option value="no">Hide from Pulse Portal</option>
            </select>
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Default calculation basis</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.defaultCalcBasis || "none"}
              onChange={(e) => setSettingsForm((p) => ({ ...p, defaultCalcBasis: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              <option value="none">None (require CRM rate or manual entry)</option>
              {settingsBasisOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>

          {(settingsForm.defaultCalcBasis === "pct_fee_revenue" || settingsForm.defaultCalcBasis === "pct_gross_margin" || settingsForm.defaultCalcBasis === "pct_all_direct_margin") && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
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
                style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
              />
            </label>
          )}

          {settingsForm.defaultCalcBasis === "fixed_amount" && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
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
                style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
              />
            </label>
          )}

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Default payment trigger</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.defaultPaymentTrigger}
              onChange={(e) => setSettingsForm((p) => ({ ...p, defaultPaymentTrigger: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              {Object.entries(TRIGGER_LABELS)
                .filter(([k]) => k !== "custom_split" || settingsForm.defaultPaymentTrigger === "custom_split")
                .map(([k, lbl]) => (
                  <option key={k} value={k}>{lbl}</option>
                ))}
            </select>
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>P&amp;L recognition</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.pnlRecognitionMode}
              onChange={(e) => setSettingsForm((p) => ({ ...p, pnlRecognitionMode: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              <option value="payout_month">Recognise in payable month</option>
              <option value="job_duration">Spread across job duration</option>
            </select>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 400, color: "#64748b" }}>
              Controls whether commission costs appear in the payable month or spread across each job&apos;s delivery months in the P&amp;L while keeping cashflow and VAT aligned to payout dates.
            </span>
          </label>

          {settingsForm.defaultPaymentTrigger === "monthly_spread" && (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                <span>Default spread months</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={120}
                  disabled={isReadOnly}
                  value={settingsForm.defaultSpreadMonths}
                  onChange={(e) => setSettingsForm((p) => ({ ...p, defaultSpreadMonths: e.target.value }))}
                  style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                <span>Default spread start</span>
                <select
                  disabled={isReadOnly}
                  value={settingsForm.defaultSpreadAnchor}
                  onChange={(e) => setSettingsForm((p) => ({ ...p, defaultSpreadAnchor: e.target.value }))}
                  style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
                >
                  <option value="confirmation">Confirmation</option>
                  <option value="job_start">Job start</option>
                  <option value="first_invoice">First invoice</option>
                </select>
              </label>
            </>
          )}

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Default retainer duration</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.defaultRetainerDurationMode}
              onChange={(e) => setSettingsForm((p) => ({ ...p, defaultRetainerDurationMode: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              <option value="ongoing">Ongoing</option>
              <option value="first_x_months">First X months</option>
              <option value="one_off">One-off finder&apos;s fee</option>
            </select>
          </label>

          {settingsForm.defaultRetainerDurationMode === "first_x_months" && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              <span>Default retainer months</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={120}
                disabled={isReadOnly}
                value={settingsForm.defaultRetainerDurationMonths}
                onChange={(e) => setSettingsForm((p) => ({ ...p, defaultRetainerDurationMonths: e.target.value }))}
                style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
              />
            </label>
          )}

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Employee timing rule</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.employeeTimingMode}
              onChange={(e) => setSettingsForm((p) => ({ ...p, employeeTimingMode: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              {Object.entries(TIMING_MODE_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>{lbl}</option>
              ))}
            </select>
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Employee payroll cutoff day</span>
            <input
              type="number"
              min={1}
              max={31}
              disabled={isReadOnly || settingsForm.employeeTimingMode !== "cutoff_day"}
              value={settingsForm.employeePayrollCutoffDay}
              onChange={(e) => setSettingsForm((p) => ({ ...p, employeePayrollCutoffDay: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>External payee payment lag (days)</span>
            <input
              type="number"
              min={0}
              max={365}
              disabled={isReadOnly}
              value={settingsForm.contractorLagDays}
              onChange={(e) => setSettingsForm((p) => ({ ...p, contractorLagDays: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Default expense category name</span>
            <input
              type="text"
              disabled={isReadOnly}
              value={settingsForm.defaultExpenseCategory}
              onChange={(e) => setSettingsForm((p) => ({ ...p, defaultExpenseCategory: e.target.value }))}
              placeholder="Referral fees"
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Delivery commissions category</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.deliveryExpenseItemId}
              onChange={(e) => setSettingsForm((p) => ({ ...p, deliveryExpenseItemId: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
            >
              <option value="">Auto ({settingsForm.defaultExpenseCategory || "Referral fees"})</option>
              {deliveryExpenseCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>{cat.name}</option>
              ))}
            </select>
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <span>Non-delivery commissions category</span>
            <select
              disabled={isReadOnly}
              value={settingsForm.nonDeliveryExpenseItemId}
              onChange={(e) => setSettingsForm((p) => ({ ...p, nonDeliveryExpenseItemId: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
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
              style={{ ...primaryBtnStyle, padding: "8px 16px", fontSize: "var(--pma-text-base, 13px)" }}
            >
              {savingSettings ? "Saving..." : "Save settings"}
            </button>
          </div>
        )}
      </form>

      {/* Right: CRM payee aliases */}
      <div className="pma-comm-card" style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#1e293b" }}>CRM payee name aliases</h3>
        <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
          Map nicknames or trading names imported from CRM commission fields directly to an employee or external payee.
        </p>

        {discoveredCrmPayees.length > 0 ? (
          <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "7px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#1e293b" }}>
                Names imported from CRM
                {data?.settings?.crmFieldMappings?.commissionPayee
                  ? ` (${data.settings.crmFieldMappings.commissionPayee})`
                  : ""}
              </span>
              <span
                style={{
                  fontSize: "var(--pma-text-xs, 11px)",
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
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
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
                      fontSize: "var(--pma-text-xs, 11.5px)",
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
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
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
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", minWidth: 0 }}>
                <span>CRM name</span>
                <input
                  type="text"
                  list="comm-crm-discovered-payees"
                  placeholder="e.g. Patrick"
                  value={aliasForm.aliasRaw}
                  onChange={(e) => setAliasForm((p) => ({ ...p, aliasRaw: e.target.value }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", minWidth: 0 }}>
                <span>Payee type</span>
                <select
                  value={aliasForm.payeeType}
                  onChange={(e) => setAliasForm((p) => ({ ...p, payeeType: e.target.value, createNewContractor: false }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                >
                  <option value="contractor">External payee</option>
                  <option value="employee">Employee</option>
                </select>
              </label>
            </div>
            <div style={{ display: "flex", gap: "8px", alignItems: "flex-end", flexWrap: "wrap" }}>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", flex: "1 1 200px", minWidth: 0 }}>
                <span>{aliasForm.createNewContractor ? "New external payee name" : "Target payee"}</span>
                {aliasForm.payeeType === "employee" ? (
                  <select
                    value={aliasForm.employeeId}
                    onChange={(e) => setAliasForm((p) => ({ ...p, employeeId: e.target.value }))}
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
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
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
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
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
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
                style={{ ...primaryBtnStyle, padding: "7px 14px", fontSize: "var(--pma-text-sm, 12.5px)", height: "33px", flexShrink: 0 }}
              >
                {savingAlias ? "Saving..." : "Add"}
              </button>
            </div>
            {aliasForm.payeeType === "contractor" && (
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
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
                  style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", flex: "1 1 160px", width: "auto" }}
                >
                  <option value="delivery">Other costs - delivery</option>
                  <option value="non_delivery">Other costs - non-delivery</option>
                </select>
                {expenseCategories.length > 0 && (
                  <select
                    value={aliasForm.expenseItemId}
                    onChange={(e) => setAliasForm((p) => ({ ...p, expenseItemId: e.target.value }))}
                    style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", flex: "1 1 160px", width: "auto" }}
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
                  style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", flex: "0 0 auto", width: "auto" }}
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
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "12px 0" }}>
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
                <div key={al.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "7px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0", fontSize: "var(--pma-text-sm, 12.5px)", minWidth: 0 }}>
                  <div style={{ minWidth: 0, wordBreak: "break-word" }}>
                    <strong>{al.aliasRaw}</strong> → <span>{targetLabel}</span>{" "}
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                      ({al.payeeType === "employee" ? "Employee" : al.payeeType === "contractor" ? "External payee" : "Unlinked"})
                    </span>
                  </div>
                  {!isReadOnly && (
                    <button
                      type="button"
                      disabled={deletingAliasId === al.id}
                      onClick={() => handleDeleteAlias(al.id)}
                      style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer", flexShrink: 0 }}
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
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#1e293b" }}>CRM field mappings &amp; lead-source rules</h3>
            <p style={{ margin: "2px 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
              Map optional CRM commission columns or attach automatic commission rules when deals arrive from specific lead sources.
            </p>
          </div>
          {!isReadOnly && (
            <button
              type="button"
              disabled={savingSettings}
              onClick={handleSaveSettings}
              style={{ ...primaryBtnStyle, padding: "7px 14px", fontSize: "var(--pma-text-sm, 12.5px)" }}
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
            <label key={cf.key} style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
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
                style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
              />
            </label>
          ))}
        </div>

        {/* Lead-source commission rules list & builder */}
        <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: "12px", display: "flex", flexDirection: "column", gap: "10px" }}>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#1e293b" }}>Lead-source commission rules</div>
          {(settingsForm.leadSourceRules || []).length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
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
                        rule.calcBasis === "pct_all_direct_margin"
                          ? "net of all direct costs"
                          : rule.calcBasis === "pct_gross_margin"
                            ? isWave10Active
                              ? (commUseContr && !commUsePt
                                ? "net of contractor costs"
                                : "net of pass-through costs")
                              : isJobCostingClient
                                ? "net of ext. costs"
                                : "net of direct costs"
                            : "fee"
                      }`;
                return (
                  <div key={rule.id || idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", padding: "8px 12px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                    <div>
                      <strong>{rule.leadSource}</strong> → <span>{targetLabel}</span>{" "}
                      <span style={{ color: "#475569" }}>({rateLabel} · {TRIGGER_LABELS[rule.paymentTrigger] || rule.paymentTrigger})</span>
                      {rule.enabled === false && (
                        <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-xs, 11px)", color: "#b91c1c", fontWeight: 600 }}>Disabled</span>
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
                          style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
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
                          style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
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
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>Lead source</span>
                <input
                  type="text"
                  list="comm-lead-source-options"
                  placeholder="e.g. Partner Referral"
                  value={newRuleForm.leadSource}
                  onChange={(e) => setNewRuleForm((p) => ({ ...p, leadSource: e.target.value }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>Payee type</span>
                <select
                  value={newRuleForm.payeeType}
                  onChange={(e) => setNewRuleForm((p) => ({ ...p, payeeType: e.target.value }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                >
                  <option value="contractor">External payee</option>
                  <option value="employee">Employee</option>
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>Target payee</span>
                {newRuleForm.payeeType === "employee" ? (
                  <select
                    value={newRuleForm.employeeId}
                    onChange={(e) => setNewRuleForm((p) => ({ ...p, employeeId: e.target.value }))}
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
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
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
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
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>Basis</span>
                <select
                  value={newRuleForm.calcBasis}
                  onChange={(e) => setNewRuleForm((p) => ({ ...p, calcBasis: e.target.value }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                >
                  {newRuleBasisOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>{newRuleForm.calcBasis === "fixed_amount" ? `Amount (${currencySymbol})` : "Rate (%)"}</span>
                {newRuleForm.calcBasis === "fixed_amount" ? (
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={newRuleForm.fixedAmount}
                    onChange={(e) => setNewRuleForm((p) => ({ ...p, fixedAmount: e.target.value }))}
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                  />
                ) : (
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    value={newRuleForm.ratePct}
                    onChange={(e) => setNewRuleForm((p) => ({ ...p, ratePct: e.target.value }))}
                    style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                  />
                )}
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                <span>Trigger</span>
                <select
                  value={newRuleForm.paymentTrigger}
                  onChange={(e) => setNewRuleForm((p) => ({ ...p, paymentTrigger: e.target.value }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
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
                    toast.error("Enter a lead source for the rule.", { id: "commissions-settings" });
                    return;
                  }
                  const isEmp = newRuleForm.payeeType === "employee";
                  if (isEmp && !newRuleForm.employeeId) {
                    toast.error("Select a target employee for the lead-source rule.", { id: "commissions-settings" });
                    return;
                  }
                  if (!isEmp && !String(newRuleForm.externalPayeeName || "").trim()) {
                    toast.error("Enter a target external payee for the lead-source rule.", { id: "commissions-settings" });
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
                  toast.success("Lead-source rule added. Click Save CRM & lead-source rules to apply.", { id: "commissions-settings" });
                }}
                style={{ padding: "7px 12px", borderRadius: "6px", border: "1px solid #0047AB", background: "#eff6ff", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer", height: "32px" }}
              >
                Add rule
              </button>
            </div>
          )}
        </div>
      </div>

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
