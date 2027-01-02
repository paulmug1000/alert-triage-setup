import React, { useState, useEffect } from "react";
import HelpTooltip from "../HelpTooltip";
import { parseAccountingFloat } from "../../utils/helpers";
import {
  BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS,
  BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS,
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  NEW_CLIENT_DEFAULTS_OPTIONS,
  cloneNewClientDefaultsProfile,
  getAccountingRuleModeOptions,
} from "../../utils/newClientDefaultsConfig";
import { FLEET_SETTINGS_BY_ID } from "../../utils/fleetClientSettingsCatalog";

const SUB_TABS = [
  { id: "standard", label: "Standard clients" },
  { id: "selfServe", label: "Self-serve clients" },
];

const PORTAL_FLAG_FIELDS = [
  { key: "showStaffCostsRatio", label: "Show staff costs ratio?", description: "Controls visibility of the staff costs efficiency ratio card in the client portal." },
  { key: "showCashMenu", label: "Show cash menu?", description: "Enables access to the rolling cash forecast screen in client navigation." },
  { key: "showBudget", label: "Show budget functionality?", description: "Enables annual budget and variance reporting views." },
  { key: "showTaxes", label: "Show taxes page?", description: "Enables the VAT, corporation tax, and HMRC payment schedule screen." },
  { key: "showCashflowChart", label: "Show cashflow chart?", description: "Renders the interactive cashflow chart on the Cash screen." },
  { key: "showLast12MonthsChart", label: "Show last 12 months chart?", description: "Displays historical 12-month performance trajectory charts." },
  { key: "showTrendlines", label: "Show trendlines?", description: "Plots trendline regressions across monthly performance charts." },
  { key: "showLeadSourceAnalysis", label: "Show lead source, bookings and pipeline analysis?", description: "Shows the bookings and pipeline analysis screen in Pulse." },
  { key: "showExpansionBreakdowns", label: "Show expansion breakdowns?", description: "Allows users to expand table rows into detailed breakdowns." },
];

const cardStyle = {
  background: "#F8FAFC",
  borderRadius: "10px",
  border: "1px solid #E2E8F0",
  padding: "16px",
};

const cardHeadingStyle = {
  margin: "0 0 12px",
  fontSize: "var(--pma-text-md, 14px)",
  fontWeight: "700",
  color: "#0F172A",
};

const gridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
  gap: "12px",
};

const labelStyle = {
  fontSize: "var(--pma-text-sm, 12px)",
  fontWeight: "600",
  color: "#334155",
  display: "block",
  marginBottom: "4px",
};

const inputStyle = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: "6px",
  border: "1px solid #CBD5E1",
  fontSize: "var(--pma-text-input, 13px)",
  background: "#FFFFFF",
  boxSizing: "border-box",
  color: "#0F172A",
};

const disabledInputStyle = {
  ...inputStyle,
  background: "#F1F5F9",
  color: "#64748B",
  cursor: "not-allowed",
};

function formatRatioAsPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0%";
  const ratio = n > 1 ? n / 100 : n;
  const pct = Math.round(ratio * 10000) / 100;
  return `${pct}%`;
}

function parsePercentInputToRatio(raw, fallback = 0) {
  const str = String(raw ?? "").trim();
  if (!str) return fallback;
  const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
  if (parsed === null || !Number.isFinite(parsed)) return fallback;
  const ratio = !str.endsWith("%") && parsed > 1 ? parsed / 100 : parsed;
  return Math.max(0, Math.min(1, Math.round(ratio * 1e6) / 1e6));
}

function formatFrequencyLabel(freq) {
  if (!freq) return "Off (manual only)";
  return freq;
}

export default function NewClientDefaultsSection({
  value,
  onChange,
  initialProfileKey = "standard",
  isAdmin = false,
  isReadOnly = false,
}) {
  const [activeProfileKey, setActiveProfileKey] = useState(() =>
    initialProfileKey === "selfServe" ? "selfServe" : "standard"
  );

  useEffect(() => {
    if (initialProfileKey === "selfServe" || initialProfileKey === "standard") {
      setActiveProfileKey(initialProfileKey);
    }
  }, [initialProfileKey]);
  const [pctDrafts, setPctDrafts] = useState({});
  const [numDrafts, setNumDrafts] = useState({});
  const [expandedAuto, setExpandedAuto] = useState({
    invoices: false,
    expenses: false,
    crm: false,
  });

  const profile = value?.[activeProfileKey] || BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS;
  const pMain = profile.main || {};
  const pFlags = profile.portalFeatureFlags || {};
  const pAuto = profile.automation || {};
  const pInv = pAuto.invoices || {};
  const pExp = pAuto.expenses || {};
  const pCrm = pAuto.crm || {};
  const pFreq = pAuto.frequencies || {};
  const pNb = profile.nbToFind || {};

  const isIncomeMode = pMain.revenueOrIncomeMode === "Income";
  const isContrLocked = Number(pMain.jobCostingPct) > 0;

  const updateProfile = (updater) => {
    if (isReadOnly) return;
    onChange?.((prev) => {
      const base = prev?.[activeProfileKey] || cloneNewClientDefaultsProfile(
        activeProfileKey === "selfServe"
          ? BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS
          : BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS
      );
      const nextProfile = updater(base);
      return {
        ...prev,
        [activeProfileKey]: nextProfile,
      };
    });
  };

  const updateMainField = (field, nextVal) => {
    updateProfile((base) => {
      const nextMain = { ...base.main, [field]: nextVal };
      if (field === "revenueOrIncomeMode" && nextVal === "Income") {
        nextMain.useDirectPassthroughCosts = "Yes";
      }
      if (field === "jobCostingPct" && Number(nextVal) > 0) {
        nextMain.useDirectContractorCosts = "Yes";
      }
      if (nextMain.revenueOrIncomeMode === "Income") {
        nextMain.useDirectPassthroughCosts = "Yes";
      }
      if (Number(nextMain.jobCostingPct) > 0) {
        nextMain.useDirectContractorCosts = "Yes";
      }
      return { ...base, main: nextMain };
    });
  };

  const updateFlagField = (field, nextVal) => {
    updateProfile((base) => ({
      ...base,
      portalFeatureFlags: { ...base.portalFeatureFlags, [field]: nextVal },
    }));
  };

  const updateAutoField = (field, nextVal) => {
    updateProfile((base) => ({
      ...base,
      automation: { ...base.automation, [field]: nextVal },
    }));
  };

  const updateFreqField = (field, nextVal) => {
    updateProfile((base) => ({
      ...base,
      automation: {
        ...base.automation,
        frequencies: { ...base.automation.frequencies, [field]: nextVal },
      },
    }));
  };

  const updateAutoSubField = (section, field, nextVal) => {
    updateProfile((base) => ({
      ...base,
      automation: {
        ...base.automation,
        [section]: { ...base.automation[section], [field]: nextVal },
      },
    }));
  };

  const updateAutoDiscrepancy = (section, ruleKey, nextVal) => {
    updateProfile((base) => ({
      ...base,
      automation: {
        ...base.automation,
        [section]: {
          ...base.automation[section],
          discrepancies: {
            ...(base.automation[section]?.discrepancies || {}),
            [ruleKey]: nextVal,
          },
        },
      },
    }));
  };

  const updateNbField = (field, nextVal) => {
    updateProfile((base) => ({
      ...base,
      nbToFind: { ...base.nbToFind, [field]: nextVal },
    }));
  };

  const handleCopyFromStandard = () => {
    if (isReadOnly || activeProfileKey !== "selfServe") return;
    setPctDrafts({});
    setNumDrafts({});
    onChange?.((prev) => ({
      ...prev,
      selfServe: cloneNewClientDefaultsProfile(prev?.standard || BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS),
    }));
  };

  const handleResetToBuiltin = () => {
    if (isReadOnly) return;
    setPctDrafts({});
    setNumDrafts({});
    const builtin =
      activeProfileKey === "selfServe"
        ? BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS
        : BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS;
    onChange?.((prev) => ({
      ...prev,
      [activeProfileKey]: cloneNewClientDefaultsProfile(builtin),
    }));
  };

  const renderPercentField = (draftId, label, currentRatioOrStr, onCommit, { isStringPct = false, helperText = "" } = {}) => {
    const draftKey = `${activeProfileKey}:${draftId}`;
    const displayValue =
      pctDrafts[draftKey] !== undefined
        ? pctDrafts[draftKey]
        : isStringPct
          ? String(currentRatioOrStr ?? "0%")
          : formatRatioAsPercent(currentRatioOrStr);

    return (
      <div>
        <label style={labelStyle}>{label}</label>
        <input
          type="text"
          disabled={isReadOnly}
          value={displayValue}
          onChange={(e) => {
            const v = e.target.value;
            setPctDrafts((prev) => ({ ...prev, [draftKey]: v }));
          }}
          onBlur={(e) => {
            const raw = e.target.value;
            setPctDrafts((prev) => {
              const next = { ...prev };
              delete next[draftKey];
              return next;
            });
            const ratio = parsePercentInputToRatio(raw, isStringPct ? parsePercentInputToRatio(currentRatioOrStr, 0) : Number(currentRatioOrStr) || 0);
            if (isStringPct) {
              onCommit(`${Math.round(ratio * 10000) / 100}%`);
            } else {
              onCommit(ratio);
            }
          }}
          style={isReadOnly ? disabledInputStyle : inputStyle}
        />
        {helperText && (
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "3px" }}>
            {helperText}
          </div>
        )}
      </div>
    );
  };

  const renderSelect = (label, currentValue, options, onSelectChange, { disabled = false, helperText = "" } = {}) => (
    <div>
      <label style={labelStyle}>{label}</label>
      <select
        value={currentValue}
        disabled={isReadOnly || disabled}
        onChange={(e) => onSelectChange(e.target.value)}
        style={isReadOnly || disabled ? disabledInputStyle : inputStyle}
      >
        {options.map((opt) => {
          const isObj = typeof opt === "object" && opt !== null;
          const optVal = isObj ? opt.value : opt;
          const optLabel = isObj ? opt.label : opt;
          return (
            <option key={String(optVal)} value={optVal}>
              {optLabel}
            </option>
          );
        })}
      </select>
      {helperText && (
        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "3px" }}>
          {helperText}
        </div>
      )}
    </div>
  );

  /**
   * @param {string} draftId
   * @param {string} label
   * @param {number | string} currentValue
   * @param {(n: number) => void} onCommitNumber
   * @param {{ min?: number, max?: number, step?: number | string, helperText?: string }} [opts]
   */
  const renderNumberField = (draftId, label, currentValue, onCommitNumber, { min = 0, max = 1000000, step = "any", helperText = "" } = {}) => {
    const draftKey = `${activeProfileKey}:num:${draftId}`;
    const displayValue = numDrafts[draftKey] !== undefined ? numDrafts[draftKey] : (currentValue ?? "");
    return (
      <div>
        <label style={labelStyle}>{label}</label>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          disabled={isReadOnly}
          value={displayValue}
          onChange={(e) => {
            const raw = e.target.value;
            setNumDrafts((prev) => ({ ...prev, [draftKey]: raw }));
            if (raw === "") return;
            const n = Number(raw);
            if (Number.isFinite(n)) onCommitNumber(n);
          }}
          onBlur={(e) => {
            const raw = e.target.value;
            setNumDrafts((prev) => {
              const next = { ...prev };
              delete next[draftKey];
              return next;
            });
            const n = raw.trim() === "" ? Math.max(min, 0) : Number(raw);
            if (Number.isFinite(n)) onCommitNumber(Math.max(min, Math.min(max, n)));
          }}
          style={isReadOnly ? disabledInputStyle : inputStyle}
        />
        {helperText && (
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "3px" }}>
            {helperText}
          </div>
        )}
      </div>
    );
  };

  const renderDiscrepancySelect = (sectionKey, ruleDef, currentVal) => {
    const modeOpts = getAccountingRuleModeOptions({ kind: ruleDef.kind, currentVal: currentVal || ruleDef.defaultAction });
    return (
      <div key={ruleDef.key}>
        <label style={labelStyle}>{ruleDef.displayLabel}</label>
        <select
          disabled={isReadOnly}
          value={currentVal || ruleDef.defaultAction}
          onChange={(e) => updateAutoDiscrepancy(sectionKey, ruleDef.key, e.target.value)}
          style={isReadOnly ? disabledInputStyle : inputStyle}
        >
          {modeOpts.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    );
  };

  const toggleDrawer = (key) => {
    setExpandedAuto((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div>
      {/* Header */}
      <div style={{ marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
        <div>
          <h3 style={{ margin: "0 0 4px", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
            <span>New client defaults</span>
            <HelpTooltip helpKey="global.newClientDefaults" isAdmin={isAdmin} />
          </h3>
          <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
            Default configuration applied when an entirely new client workspace is created. Changes apply to future new clients only and never overwrite existing clients. Accounting and CRM tools are chosen per workspace during onboarding or self-serve OAuth setup.
          </p>
        </div>
      </div>

      {/* Sub-tabs + utility actions */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", marginBottom: "16px" }}>
        <div style={{ display: "inline-flex", background: "#F1F5F9", borderRadius: "8px", padding: "3px", border: "1px solid #E2E8F0" }}>
          {SUB_TABS.map((tab) => {
            const active = activeProfileKey === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveProfileKey(tab.id)}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: active ? "#FFFFFF" : "transparent",
                  color: active ? "#0047AB" : "#475569",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: active ? "700" : "500",
                  cursor: "pointer",
                  boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {activeProfileKey === "selfServe" && (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={handleCopyFromStandard}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #CBD5E1",
                background: "#FFFFFF",
                color: isReadOnly ? "#94A3B8" : "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: isReadOnly ? "not-allowed" : "pointer",
              }}
            >
              Copy from standard clients
            </button>
          )}
          <button
            type="button"
            disabled={isReadOnly}
            onClick={handleResetToBuiltin}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #CBD5E1",
              background: "#F8FAFC",
              color: isReadOnly ? "#94A3B8" : "#334155",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              cursor: isReadOnly ? "not-allowed" : "pointer",
            }}
          >
            Reset tab to built-in defaults
          </button>
        </div>
      </div>

      {/* Self-serve accounting refresh note */}
      {activeProfileKey === "selfServe" && (
        <div style={{
          background: "#EFF6FF",
          border: "1px solid #BFDBFE",
          color: "#1E40AF",
          borderRadius: "8px",
          padding: "10px 14px",
          fontSize: "var(--pma-text-sm, 12.5px)",
          marginBottom: "16px",
          lineHeight: "1.45",
        }}>
          When a self-serve user connects their accounting tool, organisation-level fields (financial year start, currency, VAT scheme, and PAYE cycle) are refreshed automatically from their accounting system.
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
        {/* 1. Core financial & model settings */}
        <div style={cardStyle}>
          <h4 style={cardHeadingStyle}>Core financial and model settings</h4>
          <div style={gridStyle}>
            {renderSelect(
              "Revenue or income focus",
              pMain.revenueOrIncomeMode || "Revenue",
              NEW_CLIENT_DEFAULTS_OPTIONS.revenueFocus,
              (v) => updateMainField("revenueOrIncomeMode", v)
            )}
            {renderSelect(
              "Use direct contractor costs?",
              isContrLocked ? "Yes" : (pMain.useDirectContractorCosts || "No"),
              ["No", "Yes"],
              (v) => updateMainField("useDirectContractorCosts", v),
              {
                disabled: isContrLocked,
                helperText: isContrLocked
                  ? "Enabled automatically while job costing % is above 0%."
                  : "Default for new clients is No.",
              }
            )}
            {renderSelect(
              "Use direct pass-through costs?",
              isIncomeMode ? "Yes" : (pMain.useDirectPassthroughCosts || "No"),
              ["No", "Yes"],
              (v) => updateMainField("useDirectPassthroughCosts", v),
              {
                disabled: isIncomeMode,
                helperText: isIncomeMode
                  ? "Required while revenue or income focus is set to Income."
                  : "Default for new clients is No.",
              }
            )}
            {renderSelect(
              "Contractors handling",
              pMain.cashflowContractorsMethod || "Notes metadata",
              NEW_CLIENT_DEFAULTS_OPTIONS.contractorsHandling,
              (v) => updateMainField("cashflowContractorsMethod", v)
            )}
            {renderSelect(
              "Use gross profit method?",
              pMain.useGrossProfitMethod || "Yes",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateMainField("useGrossProfitMethod", v)
            )}
            {renderNumberField(
              "main.fyCount",
              "Financial years in forecast",
              pMain.fyCount ?? 3,
              (n) => updateMainField("fyCount", Math.max(3, Math.min(10, Math.trunc(n)))),
              { min: 3, max: 10, step: 1 }
            )}
            {renderSelect(
              "Primary currency",
              pMain.primaryCurrency || "GBP",
              NEW_CLIENT_DEFAULTS_OPTIONS.primaryCurrency,
              (v) => updateMainField("primaryCurrency", v)
            )}
            {renderSelect(
              "Currency symbol",
              pMain.currencySymbol || "£",
              NEW_CLIENT_DEFAULTS_OPTIONS.currencySymbol,
              (v) => updateMainField("currencySymbol", v)
            )}
            {renderSelect(
              "Thousands separator",
              pMain.thousandsSeparator || ",",
              NEW_CLIENT_DEFAULTS_OPTIONS.thousandsSeparator,
              (v) => updateMainField("thousandsSeparator", v)
            )}
            {renderSelect(
              "VAT quarters",
              pMain.vatQuarters || NEW_CLIENT_DEFAULTS_OPTIONS.vatQuarters[0],
              NEW_CLIENT_DEFAULTS_OPTIONS.vatQuarters,
              (v) => updateMainField("vatQuarters", v)
            )}
            {renderSelect(
              "VAT payment scheme",
              pMain.vatPaymentScheme || "Accrual",
              NEW_CLIENT_DEFAULTS_OPTIONS.vatPaymentScheme,
              (v) => updateMainField("vatPaymentScheme", v)
            )}
            {renderPercentField(
              "vatRate",
              "VAT rate",
              pMain.vatRate ?? 0.2,
              (ratio) => updateMainField("vatRate", ratio)
            )}
            {renderSelect(
              "Tax payment method",
              pMain.taxPaymentMethod || "Standard",
              NEW_CLIENT_DEFAULTS_OPTIONS.taxPaymentMethod,
              (v) => updateMainField("taxPaymentMethod", v)
            )}
            {renderSelect(
              "PAYE cycle",
              pMain.payeCycle || "Monthly",
              NEW_CLIENT_DEFAULTS_OPTIONS.payeCycle,
              (v) => updateMainField("payeCycle", v)
            )}
            {renderSelect(
              "Eligible for employment allowance?",
              pMain.employmentAllowanceEligible || "No",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateMainField("employmentAllowanceEligible", v)
            )}
            {renderNumberField(
              "main.employmentAllowanceAmount",
              "Employment allowance amount",
              pMain.employmentAllowanceAmount ?? 0,
              (n) => updateMainField("employmentAllowanceAmount", Math.max(0, n)),
              { min: 0, max: 1000000, step: "any" }
            )}
            {renderSelect(
              "Personal income tax managed?",
              pMain.personalIncomeTaxManaged || "Yes",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateMainField("personalIncomeTaxManaged", v)
            )}
            {renderSelect(
              "External sheet linking enabled?",
              pMain.externalSheetLinking || "No",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateMainField("externalSheetLinking", v)
            )}
          </div>
        </div>

        {/* 2. Jobs, phasing & profit share */}
        <div style={cardStyle}>
          <h4 style={cardHeadingStyle}>Jobs, phasing and profit share</h4>
          <div style={gridStyle}>
            {renderSelect(
              "Revenue spread method",
              pMain.revenueSpreadMethod || "EvenByMonth",
              NEW_CLIENT_DEFAULTS_OPTIONS.revenueSpreadMethod,
              (v) => updateMainField("revenueSpreadMethod", v)
            )}
            {renderSelect(
              "Uneven split?",
              pMain.unevenSplit || "Yes",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateMainField("unevenSplit", v)
            )}
            {renderNumberField(
              "main.noEndDateRetainerMonths",
              "No-end-date retainer months",
              pMain.noEndDateRetainerMonths ?? 18,
              (n) => updateMainField("noEndDateRetainerMonths", Math.max(1, Math.min(120, Math.trunc(n)))),
              { min: 1, max: 120, step: 1 }
            )}
            {renderSelect(
              "Hours per workday",
              String(pMain.hoursPerWorkday ?? 7.5),
              NEW_CLIENT_DEFAULTS_OPTIONS.hoursPerWorkday,
              (v) => updateMainField("hoursPerWorkday", Number(v) || 7.5)
            )}
            {renderNumberField(
              "main.jobCostingPct",
              "Job costing %",
              Math.round((Number(pMain.jobCostingPct) || 0) * 1e8) / 1e6,
              (n) => updateMainField("jobCostingPct", Math.round((Math.max(0, Math.min(1000, n)) / 100) * 1e8) / 1e8),
              { min: 0, max: 1000, step: "any", helperText: "0% disables automatic contractor cost calculation (0%–1000%)." }
            )}
            {renderSelect(
              "Recharged expenses delivery %",
              String(pMain.rechargedExpensesDeliveryPct ?? 1),
              NEW_CLIENT_DEFAULTS_OPTIONS.rechargedExpensesDeliveryPct.map((o) => ({ value: String(o.value), label: o.label })),
              (v) => updateMainField("rechargedExpensesDeliveryPct", Number(v) >= 0.5 ? 1 : 0)
            )}
            {renderPercentField(
              "makingUpCosPct",
              "Making up CoS %",
              pMain.makingUpCosPct ?? 0,
              (ratio) => updateMainField("makingUpCosPct", ratio)
            )}
            {renderPercentField(
              "profitSharePct",
              "Profit share %",
              pMain.profitSharePct ?? 0,
              (ratio) => updateMainField("profitSharePct", ratio)
            )}
            {renderSelect(
              "Profit share accrual method",
              pMain.profitShareAccrual || "Monthly",
              NEW_CLIENT_DEFAULTS_OPTIONS.profitShareAccrual,
              (v) => updateMainField("profitShareAccrual", v)
            )}
            {renderSelect(
              "Profit share payment",
              pMain.profitSharePayment || "None",
              NEW_CLIENT_DEFAULTS_OPTIONS.profitSharePayment,
              (v) => updateMainField("profitSharePayment", v)
            )}
          </div>
        </div>

        {/* 3. Pulse portal features */}
        <div style={cardStyle}>
          <h4 style={cardHeadingStyle}>Pulse portal features</h4>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: "10px" }}>
            {PORTAL_FLAG_FIELDS.map((item) => {
              const checked = String(pFlags[item.key] || "No").toLowerCase() === "yes";
              return (
                <label
                  key={item.key}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid #E2E8F0",
                    background: "#FFFFFF",
                    cursor: isReadOnly ? "not-allowed" : "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    disabled={isReadOnly}
                    checked={checked}
                    onChange={(e) => updateFlagField(item.key, e.target.checked ? "Yes" : "No")}
                    style={{ marginTop: "2px" }}
                  />
                  <span>
                    <span style={{ display: "block", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0F172A" }}>
                      {item.label}
                    </span>
                    <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "2px", lineHeight: "1.35" }}>
                      {item.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {/* 4. Automations & sync schedules */}
        <div style={cardStyle}>
          <h4 style={cardHeadingStyle}>Automations and sync schedules</h4>

          <div style={{ marginBottom: "14px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0F172A", cursor: isReadOnly ? "not-allowed" : "pointer" }}>
              <input
                type="checkbox"
                disabled={isReadOnly}
                checked={Boolean(pAuto.automationEnabled)}
                onChange={(e) => updateAutoField("automationEnabled", e.target.checked)}
              />
              Enable scheduled automation immediately on creation
            </label>
          </div>

          <div style={{ ...gridStyle, marginBottom: "14px" }}>
            {renderSelect(
              "Invoices sync frequency",
              pFreq.invoices ?? "Daily",
              NEW_CLIENT_DEFAULTS_OPTIONS.frequencies.map((f) => ({ value: f, label: formatFrequencyLabel(f) })),
              (v) => updateFreqField("invoices", v)
            )}
            {renderSelect(
              "CRM sync frequency",
              pFreq.crm ?? "Daily",
              NEW_CLIENT_DEFAULTS_OPTIONS.frequencies.map((f) => ({ value: f, label: formatFrequencyLabel(f) })),
              (v) => updateFreqField("crm", v)
            )}
            {renderSelect(
              "Expenses sync frequency",
              pFreq.expenses ?? "Daily",
              NEW_CLIENT_DEFAULTS_OPTIONS.frequencies.map((f) => ({ value: f, label: formatFrequencyLabel(f) })),
              (v) => updateFreqField("expenses", v)
            )}
            {renderSelect(
              "Invoice number formatting",
              pAuto.invoiceNumberFormatting || "StripPre",
              NEW_CLIENT_DEFAULTS_OPTIONS.invoiceNumberFormatting,
              (v) => updateAutoField("invoiceNumberFormatting", v)
            )}
            {renderSelect(
              "Default CRM deal type",
              pAuto.crmDefaultDealType || "From CRM",
              NEW_CLIENT_DEFAULTS_OPTIONS.crmDefaultDealType.map((opt) => ({
                value: opt,
                label: FLEET_SETTINGS_BY_ID["crm.defaultDealType"]?.optionLabels?.[opt] || opt,
              })),
              (v) => updateAutoField("crmDefaultDealType", v)
            )}
          </div>

          {/* Collapsible automation sub-panels */}
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {/* Invoices drawer */}
            <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", background: "#FFFFFF", overflow: "hidden" }}>
              <button
                type="button"
                onClick={() => toggleDrawer("invoices")}
                style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", background: "#FFFFFF", border: "none", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0F172A" }}
              >
                <span>Invoice automation defaults and discrepancy rules</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontWeight: "600" }}>
                  {expandedAuto.invoices ? "Hide" : "Show"}
                </span>
              </button>
              {expandedAuto.invoices && (
                <div style={{ padding: "14px", borderTop: "1px solid #F1F5F9" }}>
                  <div style={{ ...gridStyle, marginBottom: "14px" }}>
                    {renderSelect("Months to compare", pInv.monthsToCompare || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("invoices", "monthsToCompare", v))}
                    {renderSelect("Months for others", pInv.monthsForOthers || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("invoices", "monthsForOthers", v))}
                    {renderSelect("Handling method", pInv.handlingMethod || "Look for slot", NEW_CLIENT_DEFAULTS_OPTIONS.invoiceHandlingMethod, (v) => updateAutoSubField("invoices", "handlingMethod", v))}
                    {renderNumberField("invoices.monthTolerance", "Month tolerance", pInv.monthTolerance ?? "0", (n) => updateAutoSubField("invoices", "monthTolerance", String(Math.max(0, Math.min(12, Math.trunc(n))))), { min: 0, max: 12, step: 1 })}
                    {renderSelect("Include half / third matches?", pInv.includeHalfThird || "Yes", NEW_CLIENT_DEFAULTS_OPTIONS.yesNo, (v) => updateAutoSubField("invoices", "includeHalfThird", v))}
                    {renderSelect("Default project invoicing split", pInv.defaultProjectInvoiceDetails || "50-50", NEW_CLIENT_DEFAULTS_OPTIONS.defaultProjectSplit, (v) => updateAutoSubField("invoices", "defaultProjectInvoiceDetails", v))}
                    {renderNumberField("invoices.defaultRetainerInvoiceDate", "Default retainer invoice day", pInv.defaultRetainerInvoiceDate ?? "28", (n) => updateAutoSubField("invoices", "defaultRetainerInvoiceDate", String(Math.max(1, Math.min(31, Math.trunc(n))))), { min: 1, max: 31, step: 1 })}
                    {renderNumberField("invoices.defaultDaysToPay", "Default days to pay", pInv.defaultDaysToPay ?? "30", (n) => updateAutoSubField("invoices", "defaultDaysToPay", String(Math.max(0, Math.min(365, Math.trunc(n))))), { min: 0, max: 365, step: 1 })}
                    {renderSelect("Update days to pay each month?", pInv.updateDaysToPayNewMonth || "Yes", NEW_CLIENT_DEFAULTS_OPTIONS.yesNo, (v) => updateAutoSubField("invoices", "updateDaysToPayNewMonth", v))}
                    {renderSelect("Create invoice rows for retainers?", pInv.createInvoiceRowsRetainers || "Yes", NEW_CLIENT_DEFAULTS_OPTIONS.yesNo, (v) => updateAutoSubField("invoices", "createInvoiceRowsRetainers", v))}
                    {renderNumberField("invoices.stalePushDays", "Stale push days", pInv.stalePushDays ?? "7", (n) => updateAutoSubField("invoices", "stalePushDays", String(Math.max(0, Math.min(365, Math.trunc(n))))), { min: 0, max: 365, step: 1 })}
                    {renderSelect("Auto-match drafts", pInv.autoMatchDrafts || "No", NEW_CLIENT_DEFAULTS_OPTIONS.autoMatchDrafts, (v) => updateAutoSubField("invoices", "autoMatchDrafts", v))}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "700", color: "#475569", marginBottom: "8px" }}>
                    Invoice discrepancy rules
                  </div>
                  <div style={gridStyle}>
                    {INVOICE_SYNC_RULE_CATALOG.map((rule) =>
                      renderDiscrepancySelect("invoices", rule, pInv.discrepancies?.[rule.key])
                    )}
                    {renderSelect(
                      "Select duplicate override?",
                      pInv.discrepancies?.selectDuplicateOverride || "Yes",
                      NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
                      (v) => updateAutoDiscrepancy("invoices", "selectDuplicateOverride", v)
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Expenses drawer */}
            <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", background: "#FFFFFF", overflow: "hidden" }}>
              <button
                type="button"
                onClick={() => toggleDrawer("expenses")}
                style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", background: "#FFFFFF", border: "none", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0F172A" }}
              >
                <span>Expense automation defaults and discrepancy rules</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontWeight: "600" }}>
                  {expandedAuto.expenses ? "Hide" : "Show"}
                </span>
              </button>
              {expandedAuto.expenses && (
                <div style={{ padding: "14px", borderTop: "1px solid #F1F5F9" }}>
                  <div style={{ ...gridStyle, marginBottom: "14px" }}>
                    {renderSelect("Months to compare", pExp.monthsToCompare || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("expenses", "monthsToCompare", v))}
                    {renderSelect("Months for others", pExp.monthsForOthers || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("expenses", "monthsForOthers", v))}
                    {renderSelect("Handling method", pExp.handlingMethod || "Look for slot", NEW_CLIENT_DEFAULTS_OPTIONS.expenseHandlingMethod, (v) => updateAutoSubField("expenses", "handlingMethod", v))}
                    {renderSelect("Default direct cost receiving", pExp.defaultDirectCostDetails || "50-50", NEW_CLIENT_DEFAULTS_OPTIONS.defaultProjectSplit, (v) => updateAutoSubField("expenses", "defaultDirectCostDetails", v))}
                    {renderSelect("Default direct cost VAT", pExp.defaultDirectCostVat || "Yes", NEW_CLIENT_DEFAULTS_OPTIONS.defaultDirectCostVat, (v) => updateAutoSubField("expenses", "defaultDirectCostVat", v))}
                    {renderNumberField("expenses.defaultRetainerExpenseDate", "Default retainer expense day", pExp.defaultRetainerExpenseDate ?? "28", (n) => updateAutoSubField("expenses", "defaultRetainerExpenseDate", String(Math.max(1, Math.min(31, Math.trunc(n))))), { min: 1, max: 31, step: 1 })}
                    {renderNumberField("expenses.monthTolerance", "Month tolerance", pExp.monthTolerance ?? "0", (n) => updateAutoSubField("expenses", "monthTolerance", String(Math.max(0, Math.min(12, Math.trunc(n))))), { min: 0, max: 12, step: 1 })}
                    {renderNumberField("expenses.stalePushDays", "Stale push days", pExp.stalePushDays ?? "7", (n) => updateAutoSubField("expenses", "stalePushDays", String(Math.max(0, Math.min(365, Math.trunc(n))))), { min: 0, max: 365, step: 1 })}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "700", color: "#475569", marginBottom: "8px" }}>
                    Expense discrepancy rules
                  </div>
                  <div style={gridStyle}>
                    {EXPENSE_SYNC_RULE_CATALOG.map((rule) =>
                      renderDiscrepancySelect("expenses", rule, pExp.discrepancies?.[rule.key])
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* CRM drawer */}
            <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", background: "#FFFFFF", overflow: "hidden" }}>
              <button
                type="button"
                onClick={() => toggleDrawer("crm")}
                style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", background: "#FFFFFF", border: "none", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0F172A" }}
              >
                <span>CRM automation defaults</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontWeight: "600" }}>
                  {expandedAuto.crm ? "Hide" : "Show"}
                </span>
              </button>
              {expandedAuto.crm && (
                <div style={{ padding: "14px", borderTop: "1px solid #F1F5F9" }}>
                  <div style={gridStyle}>
                    {renderSelect("Months to compare", pCrm.monthsToCompare || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("crm", "monthsToCompare", v))}
                    {renderSelect("Months for others", pCrm.monthsForOthers || "6", NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare, (v) => updateAutoSubField("crm", "monthsForOthers", v))}
                    {renderSelect("Add won pipeline jobs to confirmed?", pCrm.pipelineAddJobsToConf || "Yes", NEW_CLIENT_DEFAULTS_OPTIONS.yesNo, (v) => updateAutoSubField("crm", "pipelineAddJobsToConf", v))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 5. NB to find targets */}
        <div style={cardStyle}>
          <h4 style={cardHeadingStyle}>NB to find targets</h4>
          <div style={gridStyle}>
            {renderSelect(
              "Use targets?",
              pNb.useTargets || "No",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateNbField("useTargets", v)
            )}
            {renderSelect(
              "Use budget for targets?",
              pNb.useBudgetForTargets || "Yes",
              NEW_CLIENT_DEFAULTS_OPTIONS.yesNo,
              (v) => updateNbField("useBudgetForTargets", v)
            )}
            {renderPercentField(
              "directCostsPct",
              "Target direct costs %",
              pNb.directCostsPct ?? "0%",
              (pctStr) => updateNbField("directCostsPct", pctStr),
              { isStringPct: true }
            )}
            <div>
              <label style={labelStyle}>Per-FY budget lists</label>
              <label style={{ display: "flex", alignItems: "center", gap: "8px", padding: "7px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", background: "#FFFFFF", fontSize: "var(--pma-text-sm, 12.5px)", color: "#0F172A", cursor: isReadOnly ? "not-allowed" : "pointer", minHeight: "34px", boxSizing: "border-box" }}>
                <input
                  type="checkbox"
                  disabled={isReadOnly}
                  checked={Boolean(pNb.perFyListsEnabled ?? true)}
                  onChange={(e) => updateNbField("perFyListsEnabled", e.target.checked)}
                />
                <span>Enable per-FY lists</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
