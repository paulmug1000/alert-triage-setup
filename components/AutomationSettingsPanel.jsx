import React, { useEffect, useMemo, useState } from "react";
import HelpTooltip from "./HelpTooltip";
import LearnedMappingsDrawer from "./matching/LearnedMappingsDrawer";
import {
  DEFAULT_DIRECT_COST_VAT,
  DEFAULT_DIRECT_COST_VAT_OPTIONS,
  formatAccountingToolDisplay,
} from "../utils/helpers";
import {
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  applyUnifiedCrmStageRuleEdit,
  buildUnifiedCrmStageRuleViewModel,
  getAccountingRuleModeOptions,
  getActiveCrmRuleStages,
  getCrmRuleModeOptions,
} from "../utils/crmSyncPermissions";
import {
  EXPENSE_AUTOMATION_PRESETS,
  INVOICE_AUTOMATION_PRESETS,
  applyAllRecommendedPresets,
  applyCrmPreset,
  applyExpensePreset,
  applyInvoicePreset,
  areAllRecommendedPresetsActive,
  describeCrmAutomationBehaviour,
  describeExpenseAutomationBehaviour,
  describeInvoiceAutomationBehaviour,
  detectActiveCrmPreset,
  detectActiveExpensePreset,
  detectActiveInvoicePreset,
  getAvailableCrmPresets,
  isCrmConnectedForPresets,
  recommendCrmPreset,
  recommendExpensePreset,
  recommendInvoicePreset,
} from "../utils/automationPresets";

const ALWAYS_VISIBLE_AUTOMATION_IDS = new Set([
  "setting-automation-inv-presets",
  "setting-automation-inv-defaultProjectInvoicing",
  "setting-automation-inv-defaultDaysToPay",
  "setting-automation-inv-expectedPaymentDateMode",
  "setting-automation-exp-presets",
  "setting-automation-exp-defaultDirectCostDetails",
  "setting-automation-exp-defaultDirectCostVat",
  "setting-automation-exp-apPaymentRunConfig",
  "setting-automation-crm-presets",
]);

function getSectionForCollapsedSettingId(settingId) {
  const id = String(settingId || "").trim();
  if (!id || ALWAYS_VISIBLE_AUTOMATION_IDS.has(id)) return null;
  if (id.startsWith("setting-automation-inv-")) return "invoices";
  if (id.startsWith("setting-automation-exp-")) return "expenses";
  if (id.startsWith("setting-automation-crm-")) return "crm";
  return null;
}

const MONTHS_COMPARE_OPTIONS = ["1", "3", "6", "7", "12", "13"];
const INVOICE_HANDLING_METHOD_OPTIONS = ["None", "Look for slot", "Create new job", "Look then create"];
const EXPENSE_HANDLING_METHOD_OPTIONS = ["None", "Look for slot", "Look then create"];
const DEFAULT_INVOICING_DETAILS_OPTIONS = [
  "None",
  "100 at end",
  "50-50",
  "50-25-25",
  "25-25-50",
  "25-75",
  "33-33-33",
  "Even-Split",
];
const YES_NO_OPTIONS = ["Yes", "No"];
const AUTO_MATCH_DRAFTS_OPTIONS = ["Yes", "Exact match only", "No"];

const inputStyle = {
  width: "100%",
  padding: "6px 10px",
  borderRadius: "6px",
  border: "1px solid #CBD5E1",
  fontSize: "var(--pma-text-sm, 12px)",
  boxSizing: "border-box",
  background: "#FFFFFF",
};

const ruleBadgeStyle = (variant = "neutral") => {
  if (variant === "warning") {
    return {
      fontSize: "var(--pma-text-2xs, 10px)",
      fontWeight: "600",
      padding: "1px 6px",
      borderRadius: "999px",
      background: "#FEF3C7",
      color: "#92400E",
      border: "1px solid #FDE68A",
    };
  }
  if (variant === "accent") {
    return {
      fontSize: "var(--pma-text-2xs, 10px)",
      fontWeight: "600",
      padding: "1px 6px",
      borderRadius: "999px",
      background: "#EFF6FF",
      color: "#1D4ED8",
      border: "1px solid #BFDBFE",
    };
  }
  return {
    fontSize: "var(--pma-text-2xs, 10px)",
    fontWeight: "600",
    padding: "1px 6px",
    borderRadius: "999px",
    background: "#F1F5F9",
    color: "#64748B",
    border: "1px solid #E2E8F0",
  };
};

export default function AutomationSettingsPanel({
  automation = /** @type {any} */ ({}),
  onUpdateAutomation,
  onSyncPersistedAutomationField = null,
  isAdmin = false,
  showCellRefs = false,
  showHeader = true,
  isSetupMode = false,
  highlightedSettingId = "",
  settingNotes = null,
  accountingTool = "",
  crmDrives = "",
  crmTool = "",
  isJobCosting = false,
  invoiceMethod = "",
  directCostsMode = "",
  revenueFocus = "",
  crmFieldMappings = null,
  productLineMappings = null,
  leadSourceMappings = null,
  availableCrmHeaders = null,
  clientId = "",
  clientName = "",
  canManageLearnedMappings = false,
  isReadOnly = false,
}) {
  const [learnedDrawerOpen, setLearnedDrawerOpen] = useState(false);
  const [expandedDirectionalStages, setExpandedDirectionalStages] = useState({});
  const [expandedSections, setExpandedSections] = useState({
    invoices: false,
    expenses: false,
    crm: false,
  });
  const apMonthDaysJoined = Array.isArray(automation?.expenses?.apPaymentRunConfig?.monthDays) && automation.expenses.apPaymentRunConfig.monthDays.length > 0
    ? automation.expenses.apPaymentRunConfig.monthDays.join(", ")
    : "31";
  const [apMonthDaysDraft, setApMonthDaysDraft] = useState(apMonthDaysJoined);
  useEffect(() => {
    setApMonthDaysDraft(apMonthDaysJoined);
  }, [apMonthDaysJoined]);

  const forcedExpandedSection = getSectionForCollapsedSettingId(highlightedSettingId);

  useEffect(() => {
    const section = getSectionForCollapsedSettingId(highlightedSettingId);
    if (!section) return;
    setExpandedSections((prev) => (prev[section] ? prev : { ...prev, [section]: true }));
  }, [highlightedSettingId]);

  const presetContext = useMemo(
    () => ({
      accountingTool,
      crmTool,
      crmDrives,
      isJobCosting: Boolean(isJobCosting),
      invoiceMethod,
      directCostsMode,
      revenueFocus,
      crmFieldMappings,
      productLineMappings,
      leadSourceMappings,
      availableCrmHeaders,
    }),
    [
      accountingTool,
      crmTool,
      crmDrives,
      isJobCosting,
      invoiceMethod,
      directCostsMode,
      revenueFocus,
      crmFieldMappings,
      productLineMappings,
      leadSourceMappings,
      availableCrmHeaders,
    ]
  );

  const crmConnected = isCrmConnectedForPresets(presetContext);
  const invDetection = detectActiveInvoicePreset(automation?.invoices || {});
  const invRec = recommendInvoicePreset(presetContext, automation);
  const invBehaviour = describeInvoiceAutomationBehaviour(automation?.invoices || {}, presetContext);

  const expDetection = detectActiveExpensePreset(automation?.expenses || {});
  const expRec = recommendExpensePreset(presetContext);
  const expBehaviour = describeExpenseAutomationBehaviour(automation?.expenses || {});

  const availableCrmPresets = getAvailableCrmPresets(presetContext);
  const crmDetection = crmConnected
    ? detectActiveCrmPreset(automation?.crm || {}, presetContext)
    : { activePresetId: null, closestPresetId: null, diffCount: 0, diffLabels: [] };
  const crmRec = recommendCrmPreset(presetContext);
  const crmBehaviour = describeCrmAutomationBehaviour(automation?.crm || {}, presetContext);
  const allRecommendedActive = areAllRecommendedPresetsActive(automation, presetContext);

  const toggleSectionDrawer = (key) => {
    setExpandedSections((prev) => ({
      ...prev,
      [key]: !(prev[key] || forcedExpandedSection === key),
    }));
  };

  const highlightStyle = (settingId) =>
    highlightedSettingId && settingId && highlightedSettingId === settingId
      ? {
        outline: "2px solid #2563EB",
        outlineOffset: "4px",
        borderRadius: "8px",
        background: "#EFF6FF",
        transition: "all 0.2s ease",
      }
      : { transition: "all 0.2s ease" };
  const renderCellRef = (cell) => {
    if (!isAdmin || !showCellRefs || !cell) return null;
    return (
      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#94A3B8", marginTop: "3px", fontFamily: "monospace" }}>
        Cell: {cell}
      </div>
    );
  };

  const renderAdminNote = (noteKey) => {
    if (!noteKey) return null;
    const fallbackNotes = isAdmin && settingNotes ? settingNotes[noteKey] : null;
    return <HelpTooltip helpKey={noteKey} isAdmin={isAdmin} technicalNotes={fallbackNotes} />;
  };

  const updateSectionField = (sectionKey, fieldKey, val) => {
    onUpdateAutomation?.((prev) => ({
      ...prev,
      [sectionKey]: {
        ...(prev?.[sectionKey] || {}),
        [fieldKey]: val,
      },
    }));
  };

  const updateSectionCompareMonths = (sectionKey, val) => {
    onUpdateAutomation?.((prev) => ({
      ...prev,
      [sectionKey]: {
        ...(prev?.[sectionKey] || {}),
        monthsToCompare: val,
        monthsForOthers: val,
      },
    }));
  };

  const updateDiscrepancy = (sectionKey, ruleKey, val) => {
    onUpdateAutomation?.((prev) => ({
      ...prev,
      [sectionKey]: {
        ...(prev?.[sectionKey] || {}),
        discrepancies: {
          ...(prev?.[sectionKey]?.discrepancies || {}),
          [ruleKey]: val,
        },
      },
    }));
  };

  const renderSelectField = (label, value, options, onChange, { cell = undefined, noteKey = undefined, suffix = "", settingId = "" } = {}) => (
    <div data-setting-id={settingId || undefined} style={highlightStyle(settingId)}>
      <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "3px" }}>
        <span>{label}</span>
        {noteKey && renderAdminNote(noteKey)}
      </label>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>
        {options.map((opt) => {
          const optVal = opt && typeof opt === "object" ? opt.value : opt;
          const optLabel = opt && typeof opt === "object" ? opt.label : `${opt}${suffix}`;
          return (
            <option key={String(optVal)} value={optVal}>
              {optLabel}
            </option>
          );
        })}
      </select>
      {renderCellRef(cell)}
    </div>
  );

  const renderTextField = (label, value, onChange, { cell = undefined, noteKey = undefined, settingId = "", placeholder = undefined, onBlur = undefined } = {}) => (
    <div data-setting-id={settingId || undefined} style={highlightStyle(settingId)}>
      <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "3px" }}>
        <span>{label}</span>
        {noteKey && renderAdminNote(noteKey)}
      </label>
      <input type="text" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} style={inputStyle} />
      {renderCellRef(cell)}
    </div>
  );

  const renderAccountingSyncRulesCard = (title, sectionKey, catalog, headerNoteKey = "", cellHint = "") => (
    <div style={{ background: "#F8FAFC", borderRadius: "8px", padding: "14px", border: "1px solid #E2E8F0" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
          <span>{title}</span>
          {headerNoteKey && renderAdminNote(headerNoteKey)}
        </div>
        {renderCellRef(cellHint)}
      </div>
      <div style={{ border: "1px solid #E2E8F0", borderRadius: "6px", overflowX: "auto", WebkitOverflowScrolling: "touch", background: "#FFFFFF" }}>
        <table style={{ width: "100%", minWidth: "420px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
          <thead>
            <tr style={{ background: "#F1F5F9", borderBottom: "1px solid #E2E8F0", textAlign: "left" }}>
              <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Sync rule</th>
              <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "260px" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <span>Sync behaviour</span>
                  {renderAdminNote(sectionKey === "invoices" ? "automation.inv.syncBehaviour" : "automation.exp.syncBehaviour")}
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {catalog.map((r) => {
              const currentVal = automation?.[sectionKey]?.discrepancies?.[r.key] || r.defaultAction || "Include";
              const opts = getAccountingRuleModeOptions({ kind: r.kind, currentVal });
              return (
                <tr key={r.key} style={{ borderBottom: "1px solid #F1F5F9" }}>
                  <td style={{ padding: "6px 10px", color: "#334155", fontWeight: r.kind === "unmatched" ? "600" : "500" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "5px" }}>
                      <span>{r.displayLabel}</span>
                      {r.noteKey && renderAdminNote(r.noteKey)}
                      {r.badge && (
                        <span style={ruleBadgeStyle("neutral")}>{r.badge}</span>
                      )}
                      {isAdmin && showCellRefs && r.cell && (
                        <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#94A3B8", fontFamily: "monospace" }}>
                          {r.cell}
                        </span>
                      )}
                    </span>
                  </td>
                  <td style={{ padding: "6px 10px" }}>
                    <select
                      value={currentVal}
                      onChange={(e) => updateDiscrepancy(sectionKey, r.key, e.target.value)}
                      style={{
                        width: "100%",
                        padding: "4px 8px",
                        borderRadius: "4px",
                        border: "1px solid #CBD5E1",
                        fontSize: "var(--pma-text-sm, 11.5px)",
                        fontWeight: "600",
                        background: "#FFFFFF",
                        color: "#0F172A",
                      }}
                    >
                      {opts.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );

  const renderSectionHeader = (title, presets, detection, noteKey) => {
    const activePreset = detection?.activePresetId
      ? presets.find((p) => p.id === detection.activePresetId)
      : null;
    return (
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "12px" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
          <h4 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: "700", color: "#0F172A" }}>{title}</h4>
          {noteKey && renderAdminNote(noteKey)}
        </div>
        {detection && (
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              padding: "3px 9px",
              borderRadius: "999px",
              background: activePreset ? "#EFF6FF" : "#FEF3C7",
              color: activePreset ? "#1D4ED8" : "#92400E",
              border: `1px solid ${activePreset ? "#BFDBFE" : "#FDE68A"}`,
            }}
          >
            {activePreset
              ? `Active preset: ${activePreset.title}`
              : `Custom (${detection.diffCount} ${detection.diffCount === 1 ? "rule difference" : "rule differences"})`}
          </span>
        )}
      </div>
    );
  };

  const renderPresetCards = ({ settingId, presets, detection, recommendation, onSelectPreset }) => (
    <div
      data-setting-id={settingId}
      style={{
        ...highlightStyle(settingId),
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 230px), 1fr))",
        gap: "10px",
        marginBottom: "12px",
      }}
    >
      {presets.map((preset) => {
        const isActive = detection?.activePresetId === preset.id;
        const isRec = recommendation?.presetId === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            onClick={() => onSelectPreset(preset.id)}
            style={{
              textAlign: "left",
              padding: "12px 14px",
              borderRadius: "8px",
              border: isActive ? "2px solid #2563EB" : "1px solid #CBD5E1",
              background: isActive ? "#EFF6FF" : "#FFFFFF",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: "8px",
              transition: "border-color 0.15s ease, background 0.15s ease",
            }}
          >
            <div>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "6px", marginBottom: "5px" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: isActive ? "#1E3A8A" : "#0F172A", lineHeight: 1.3 }}>
                  {preset.title}
                </span>
                <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px", flexShrink: 0 }}>
                  {isRec && (
                    <span
                      style={{
                        fontSize: "var(--pma-text-2xs, 10px)",
                        fontWeight: "700",
                        padding: "1px 6px",
                        borderRadius: "999px",
                        background: "#ECFDF5",
                        color: "#047857",
                        border: "1px solid #A7F3D0",
                      }}
                    >
                      Recommended
                    </span>
                  )}
                  {isActive && (
                    <span
                      style={{
                        fontSize: "var(--pma-text-2xs, 10px)",
                        fontWeight: "700",
                        padding: "1px 6px",
                        borderRadius: "999px",
                        background: "#2563EB",
                        color: "#FFFFFF",
                      }}
                    >
                      Active
                    </span>
                  )}
                </div>
              </div>
              <p style={{ margin: 0, fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", lineHeight: 1.45 }}>
                {preset.summary}
              </p>
            </div>
            {isRec && recommendation?.reason && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#065F46", background: "#F0FDF4", border: "1px solid #DCFCE7", borderRadius: "5px", padding: "5px 8px", lineHeight: 1.35 }}>
                {recommendation.reason}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );

  const renderBehaviourSummaryBox = (bullets = []) => (
    <div
      style={{
        background: "#F8FAFC",
        border: "1px solid #E2E8F0",
        borderRadius: "8px",
        padding: "11px 14px",
        marginBottom: "12px",
      }}
    >
      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "700", color: "#334155", marginBottom: "6px" }}>
        What happens in practice
      </div>
      <div style={{ display: "grid", gap: "5px" }}>
        {bullets.map((b, idx) => (
          <div key={idx} style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: 1.45 }}>
            <strong style={{ color: "#0F172A" }}>{b.scenario}:</strong> {b.outcome}
          </div>
        ))}
      </div>
    </div>
  );

  const renderDrawerToggle = ({ sectionKey, isOpen, detection, onResetRecommended }) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "8px",
        marginTop: "8px",
        paddingTop: "4px",
      }}
    >
      <button
        type="button"
        onClick={() => toggleSectionDrawer(sectionKey)}
        style={{
          background: "transparent",
          border: "none",
          padding: "4px 0",
          fontSize: "var(--pma-text-sm, 12px)",
          fontWeight: "600",
          color: "#2563EB",
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
        }}
      >
        <span>{isOpen ? "▾ Hide individual rules & tolerances" : "▸ Customise individual rules & tolerances"}</span>
      </button>

      {detection && detection.activePresetId === null && onResetRecommended && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
          <span style={ruleBadgeStyle("warning")}>
            Custom rules active{detection.diffLabels?.length > 0 ? `: ${detection.diffLabels.slice(0, 2).join(", ")}${detection.diffLabels.length > 2 ? ` +${detection.diffLabels.length - 2} more` : ""}` : ""}
          </span>
          <button
            type="button"
            onClick={onResetRecommended}
            style={{
              background: "#FFFFFF",
              border: "1px solid #CBD5E1",
              borderRadius: "5px",
              padding: "3px 9px",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              color: "#334155",
              cursor: "pointer",
            }}
          >
            Reset to recommended preset
          </button>
        </div>
      )}
    </div>
  );

  const isInvExpanded = Boolean(expandedSections.invoices || forcedExpandedSection === "invoices");
  const isExpExpanded = Boolean(expandedSections.expenses || forcedExpandedSection === "expenses");
  const isCrmExpanded = Boolean(expandedSections.crm || forcedExpandedSection === "crm");

  const contextTags = [
    accountingTool && String(accountingTool).toLowerCase() !== "none" ? `Accounting: ${formatAccountingToolDisplay(accountingTool)}` : "Accounting: Not set",
    crmConnected ? `CRM: ${crmTool} (${String(crmDrives || "").toLowerCase() === "pipeandconf" ? "Pipeline & Confirmed" : "Pipeline only"})` : "CRM: None",
    isJobCosting ? "Job costing mode" : "Standard costing mode",
    String(directCostsMode || "").toLowerCase().includes("pass") ? "Pass-through costs" : "Contractors mode",
  ];

  return (
    <div>
      {showHeader && (
        <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
          <h3 style={{ margin: "0 0 4px", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700", color: "#0F172A" }}>Automations & tolerances</h3>
          <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
            Choose an automation preset per domain or expand individual tolerances and sync rules below.
          </p>
        </div>
      )}

      <div
        id="setting-automation-smartMatchingEnabled"
        data-setting-id="setting-automation-smartMatchingEnabled"
        style={{
          ...highlightStyle("setting-automation-smartMatchingEnabled"),
          marginBottom: "18px",
          padding: "14px 16px",
          borderRadius: "10px",
          background: "#F8FAFC",
          border: "1px solid #E2E8F0",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        <div style={{ flex: "1 1 280px" }}>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", marginBottom: "3px" }}>
            Smart matching and learning{renderAdminNote("automation.smartMatchingEnabled")}
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B" }}>
            Automatically learns from resolved alerts and manual assignments to boost suggestions and automate confirmed matches.
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() =>
              !isReadOnly &&
              onUpdateAutomation?.((prev) => ({
                ...prev,
                smartMatchingEnabled: prev?.smartMatchingEnabled === false ? true : false,
              }))
            }
            style={{
              padding: "6px 12px",
              borderRadius: "999px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              border: "1px solid",
              borderColor: automation?.smartMatchingEnabled !== false ? "#059669" : "#CBD5E1",
              background: automation?.smartMatchingEnabled !== false ? "#ECFDF5" : "#FFFFFF",
              color: automation?.smartMatchingEnabled !== false ? "#047857" : "#475569",
              cursor: isReadOnly ? "not-allowed" : "pointer",
              opacity: isReadOnly ? 0.6 : 1,
            }}
          >
            {automation?.smartMatchingEnabled !== false ? "On" : "Off"}
          </button>
          {canManageLearnedMappings && clientId && !isSetupMode && (
            <button
              type="button"
              onClick={() => setLearnedDrawerOpen(true)}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                border: "1px solid #CBD5E1",
                background: "#FFFFFF",
                color: "#334155",
                cursor: "pointer",
              }}
            >
              Manage learned mappings
            </button>
          )}
        </div>
      </div>

      {canManageLearnedMappings && clientId && !isSetupMode && (
        <LearnedMappingsDrawer
          isOpen={learnedDrawerOpen}
          clientId={clientId}
          clientName={clientName}
          isSysAdmin={isAdmin}
          isReadOnly={isReadOnly}
          onClose={() => setLearnedDrawerOpen(false)}
          onChanged={(res) => {
            if (typeof res?.smartMatchingEnabled === "boolean") {
              if (typeof onSyncPersistedAutomationField === "function") {
                onSyncPersistedAutomationField("smartMatchingEnabled", res.smartMatchingEnabled);
              } else {
                onUpdateAutomation?.((prev) => ({ ...prev, smartMatchingEnabled: res.smartMatchingEnabled }), { persisted: true });
              }
            }
          }}
        />
      )}

      {isSetupMode && (
        <div
          style={{
            marginBottom: "22px",
            padding: "14px 16px",
            borderRadius: "10px",
            background: "#EFF6FF",
            border: "1px solid #BFDBFE",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div style={{ flex: "1 1 320px" }}>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1E3A8A", marginBottom: "4px" }}>
              Recommended setup presets detected
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {contextTags.map((tag) => (
                <span
                  key={tag}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "600",
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "#FFFFFF",
                    color: "#1E40AF",
                    border: "1px solid #BFDBFE",
                  }}
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
          {allRecommendedActive ? (
            <span
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "700",
                padding: "7px 14px",
                borderRadius: "6px",
                background: "#ECFDF5",
                color: "#065F46",
                border: "1px solid #A7F3D0",
              }}
            >
              Recommended presets active
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onUpdateAutomation?.((prev) => applyAllRecommendedPresets(prev, presetContext))}
              style={{
                padding: "8px 16px",
                borderRadius: "6px",
                border: "none",
                background: "#023f98",
                color: "#FFFFFF",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "700",
                cursor: "pointer",
              }}
            >
              Apply recommended presets
            </button>
          )}
        </div>
      )}

      {/* Sub-section 0: Unbilled & unreceived alert timing */}
      <div
        style={{
          marginBottom: "24px",
          padding: "14px 16px",
          borderRadius: "10px",
          background: "#F8FAFC",
          border: "1px solid #E2E8F0",
        }}
      >
        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", marginBottom: "8px" }}>
          Unbilled &amp; unreceived alert timing
        </div>
        <div style={{ maxWidth: "360px" }}>
          {renderTextField(
            "Days after end date / month-end before raising unbilled / unreceived alerts",
            automation?.postMonthEndAlertDays ?? "5",
            (v) =>
              onUpdateAutomation?.((prev) => ({
                ...(prev || {}),
                postMonthEndAlertDays: v,
              })),
            { settingId: "setting-automation-postMonthEndAlertDays" }
          )}
        </div>
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748B", marginTop: "6px", lineHeight: "1.45" }}>
          Applies to completed jobs, overdue project milestones, expected recurring retainer invoices, completed retainer billing periods (uninvoiced fees and unreceived direct costs), and past-month contractor gaps. Default: 5 days.
        </div>
      </div>

      {/* Sub-section 1: Invoices */}
      <div style={{ marginBottom: "28px" }}>
        {renderSectionHeader("Invoices", INVOICE_AUTOMATION_PRESETS, invDetection, "automation.inv.presets")}
        {renderPresetCards({
          settingId: "setting-automation-inv-presets",
          presets: INVOICE_AUTOMATION_PRESETS,
          detection: invDetection,
          recommendation: invRec,
          onSelectPreset: (presetId) =>
            onUpdateAutomation?.((prev) => ({
              ...prev,
              invoices: applyInvoicePreset(prev?.invoices || {}, presetId),
            })),
        })}
        {renderBehaviourSummaryBox(invBehaviour)}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "10px" }}>
          {renderSelectField("Default project invoicing", automation?.invoices?.defaultProjectInvoiceDetails || DEFAULT_INVOICING_DETAILS_OPTIONS[2], DEFAULT_INVOICING_DETAILS_OPTIONS, (v) => updateSectionField("invoices", "defaultProjectInvoiceDetails", v), { cell: "DataChgAlert!B50", noteKey: "automation.inv.defaultProjectInvoicing", settingId: "setting-automation-inv-defaultProjectInvoicing" })}
          {renderTextField("Default days to pay", automation?.invoices?.defaultDaysToPay ?? "30", (v) => updateSectionField("invoices", "defaultDaysToPay", v), { cell: "DataChgAlert!B52", noteKey: "automation.inv.defaultDaysToPay", settingId: "setting-automation-inv-defaultDaysToPay", onBlur: () => { if (String(automation?.invoices?.defaultDaysToPay ?? "").trim() === "") updateSectionField("invoices", "defaultDaysToPay", "30"); } })}
          {renderSelectField(
            "Expected payment date basis",
            automation?.invoices?.expectedPaymentDateMode === "terms" ? "terms" : "predicted",
            [
              { value: "predicted", label: "Client payment history (predicted)" },
              { value: "terms", label: "Invoice payment terms" },
            ],
            (v) => updateSectionField("invoices", "expectedPaymentDateMode", v === "terms" ? "terms" : "predicted"),
            { noteKey: "automation.inv.expectedPaymentDateMode", settingId: "setting-automation-inv-expectedPaymentDateMode" }
          )}
        </div>

        {renderDrawerToggle({
          sectionKey: "invoices",
          isOpen: isInvExpanded,
          detection: invDetection,
          onResetRecommended: () =>
            onUpdateAutomation?.((prev) => ({
              ...prev,
              invoices: applyInvoicePreset(prev?.invoices || {}, invRec.presetId),
            })),
        })}

        {isInvExpanded && (
          <div style={{ marginTop: "12px", paddingTop: "14px", borderTop: "1px dashed #CBD5E1" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "18px" }}>
              {renderSelectField("Months to compare", String(automation?.invoices?.monthsToCompare || "6"), MONTHS_COMPARE_OPTIONS, (v) => updateSectionCompareMonths("invoices", v), { cell: "DataChgAlert!B32", noteKey: "automation.inv.monthsToCompare", suffix: " months", settingId: "setting-automation-inv-monthsToCompare" })}
              {renderSelectField("Handling method", automation?.invoices?.handlingMethod || INVOICE_HANDLING_METHOD_OPTIONS[1], INVOICE_HANDLING_METHOD_OPTIONS, (v) => updateSectionField("invoices", "handlingMethod", v), { cell: "DataChgAlert!D39", noteKey: "automation.inv.handlingMethod", settingId: "setting-automation-inv-handlingMethod" })}
              {renderTextField("Month tolerance", automation?.invoices?.monthTolerance ?? "0", (v) => updateSectionField("invoices", "monthTolerance", v), { cell: "DataChgAlert!F39", noteKey: "automation.inv.monthTolerance", settingId: "setting-automation-inv-monthTolerance", onBlur: () => { if (String(automation?.invoices?.monthTolerance ?? "").trim() === "") updateSectionField("invoices", "monthTolerance", "0"); } })}
              {renderSelectField("Include half/third amounts?", automation?.invoices?.includeHalfThird || "Yes", YES_NO_OPTIONS, (v) => updateSectionField("invoices", "includeHalfThird", v), { cell: "DataChgAlert!H39", noteKey: "automation.inv.includeHalfThird", settingId: "setting-automation-inv-includeHalfThird" })}
              {renderTextField("Default retainer invoice date", automation?.invoices?.defaultRetainerInvoiceDate ?? "28", (v) => updateSectionField("invoices", "defaultRetainerInvoiceDate", v), { cell: "DataChgAlert!B51", noteKey: "automation.inv.defaultRetainerInvoiceDate", settingId: "setting-automation-inv-defaultRetainerInvoiceDate", onBlur: () => { if (String(automation?.invoices?.defaultRetainerInvoiceDate ?? "").trim() === "") updateSectionField("invoices", "defaultRetainerInvoiceDate", "28"); } })}
              {renderSelectField("Select rows with invoice mismatches if duplicate invoice number?", automation?.invoices?.discrepancies?.selectDuplicateOverride || "Yes", YES_NO_OPTIONS, (v) => updateDiscrepancy("invoices", "selectDuplicateOverride", v), { cell: "DataChgAlert!B46", noteKey: "automation.inv.selectDuplicateOverride", settingId: "setting-automation-inv-selectDuplicateOverride" })}
              {renderSelectField("Update days to pay on new month", automation?.invoices?.updateDaysToPayNewMonth || "Yes", YES_NO_OPTIONS, (v) => updateSectionField("invoices", "updateDaysToPayNewMonth", v), { cell: "DataChgAlert!B47", noteKey: "automation.inv.updateDaysToPayNewMonth", settingId: "setting-automation-inv-updateDaysToPayNewMonth" })}
              {renderTextField("Push stale / overdue invoices by (days)", automation?.invoices?.stalePushDays ?? "10", (v) => updateSectionField("invoices", "stalePushDays", v), { noteKey: "automation.inv.stalePushDays", settingId: "setting-automation-inv-stalePushDays" })}
              {renderSelectField("Auto-match draft invoices", automation?.invoices?.autoMatchDrafts || "Yes", AUTO_MATCH_DRAFTS_OPTIONS, (v) => updateSectionField("invoices", "autoMatchDrafts", v), { noteKey: "automation.inv.autoMatchDrafts", settingId: "setting-automation-inv-autoMatchDrafts" })}
              {renderSelectField("Create invoices for retainers", automation?.invoices?.createInvoiceRowsRetainers || "Yes", YES_NO_OPTIONS, (v) => updateSectionField("invoices", "createInvoiceRowsRetainers", v), { cell: "DataChgAlert!B48", noteKey: "automation.inv.createInvoiceRowsRetainers", settingId: "setting-automation-inv-createInvoiceRowsRetainers" })}
            </div>

            <div data-setting-id="setting-automation-inv-discrepancies" style={highlightStyle("setting-automation-inv-discrepancies")}>
              {renderAccountingSyncRulesCard("Invoice sync rules", "invoices", INVOICE_SYNC_RULE_CATALOG, "automation.inv.discrepancies", "DataChgAlert!B39:B45")}
            </div>
          </div>
        )}
      </div>

      {/* Sub-section 2: Expenses */}
      <div style={{ marginBottom: "28px", paddingTop: "20px", borderTop: "1px solid #F1F5F9" }}>
        {renderSectionHeader("Expenses", EXPENSE_AUTOMATION_PRESETS, expDetection, "automation.exp.presets")}
        {renderPresetCards({
          settingId: "setting-automation-exp-presets",
          presets: EXPENSE_AUTOMATION_PRESETS,
          detection: expDetection,
          recommendation: expRec,
          onSelectPreset: (presetId) =>
            onUpdateAutomation?.((prev) => ({
              ...prev,
              expenses: applyExpensePreset(prev?.expenses || {}, presetId),
            })),
        })}
        {renderBehaviourSummaryBox(expBehaviour)}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "10px" }}>
          {renderSelectField("Default direct cost receiving", automation?.expenses?.defaultDirectCostDetails || DEFAULT_INVOICING_DETAILS_OPTIONS[2], DEFAULT_INVOICING_DETAILS_OPTIONS, (v) => updateSectionField("expenses", "defaultDirectCostDetails", v), { cell: "DataChgAlert!B105", noteKey: "automation.exp.defaultDirectCostDetails", settingId: "setting-automation-exp-defaultDirectCostDetails" })}
          {renderSelectField("Default direct cost VAT", automation?.expenses?.defaultDirectCostVat || DEFAULT_DIRECT_COST_VAT, DEFAULT_DIRECT_COST_VAT_OPTIONS, (v) => updateSectionField("expenses", "defaultDirectCostVat", v), { noteKey: "automation.exp.defaultDirectCostVat", settingId: "setting-automation-exp-defaultDirectCostVat" })}
          {(() => {
            const apCfg = automation?.expenses?.apPaymentRunConfig && typeof automation.expenses.apPaymentRunConfig === "object"
              ? automation.expenses.apPaymentRunConfig
              : { mode: "terms", weekday: 5, monthDays: [28] };
            const apMode = ["weekly_weekday", "monthly_days"].includes(apCfg.mode) ? apCfg.mode : "terms";
            const apWeekday = String(apCfg.weekday || 5);
            const apDaysText = Array.isArray(apCfg.monthDays) && apCfg.monthDays.length > 0 ? apCfg.monthDays.join(", ") : "28";
            const patchApCfg = (patch) =>
              updateSectionField("expenses", "apPaymentRunConfig", {
                mode: apMode,
                weekday: Number(apWeekday) || 5,
                monthDays: Array.isArray(apCfg.monthDays) && apCfg.monthDays.length > 0 ? apCfg.monthDays : [28],
                ...patch,
              });
            return (
              <>
                {renderSelectField(
                  "Supplier payment schedule",
                  apMode,
                  [
                    { value: "terms", label: "Bill payment terms" },
                    { value: "weekly_weekday", label: "Weekly payment run" },
                    { value: "monthly_days", label: "Monthly payment run" },
                  ],
                  (v) => patchApCfg({ mode: v }),
                  { settingId: "setting-automation-exp-apPaymentRunConfig" }
                )}
                {apMode === "weekly_weekday" &&
                  renderSelectField(
                    "Payment run weekday",
                    apWeekday,
                    [
                      { value: "1", label: "Monday" },
                      { value: "2", label: "Tuesday" },
                      { value: "3", label: "Wednesday" },
                      { value: "4", label: "Thursday" },
                      { value: "5", label: "Friday" },
                      { value: "6", label: "Saturday" },
                      { value: "7", label: "Sunday" },
                    ],
                    (v) => patchApCfg({ weekday: Number(v) || 5 })
                  )}
                {apMode === "monthly_days" &&
                  renderTextField(
                    "Payment run days of month",
                    apMonthDaysDraft,
                    (v) => {
                      setApMonthDaysDraft(v);
                      const parsed = [...new Set(
                        String(v || "")
                          .split(/[\s,;]+/)
                          .map((s) => parseInt(s, 10))
                          .filter((n) => Number.isFinite(n) && n >= 1 && n <= 31)
                      )].sort((a, b) => a - b);
                      if (parsed.length > 0) {
                        patchApCfg({ monthDays: parsed.slice(0, 6) });
                      }
                    },
                    {
                      placeholder: "15, 31",
                      onBlur: () => {
                        const parsed = [...new Set(
                          String(apMonthDaysDraft || "")
                            .split(/[\s,;]+/)
                            .map((s) => parseInt(s, 10))
                            .filter((n) => Number.isFinite(n) && n >= 1 && n <= 31)
                        )].sort((a, b) => a - b);
                        const nextDays = parsed.length > 0 ? parsed.slice(0, 6) : [31];
                        patchApCfg({ monthDays: nextDays });
                        setApMonthDaysDraft(nextDays.join(", "));
                      },
                    }
                  )}
              </>
            );
          })()}
        </div>

        {renderDrawerToggle({
          sectionKey: "expenses",
          isOpen: isExpExpanded,
          detection: expDetection,
          onResetRecommended: () =>
            onUpdateAutomation?.((prev) => ({
              ...prev,
              expenses: applyExpensePreset(prev?.expenses || {}, expRec.presetId),
            })),
        })}

        {isExpExpanded && (
          <div style={{ marginTop: "12px", paddingTop: "14px", borderTop: "1px dashed #CBD5E1" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "18px" }}>
              {renderSelectField("Months to compare", String(automation?.expenses?.monthsToCompare || "6"), MONTHS_COMPARE_OPTIONS, (v) => updateSectionCompareMonths("expenses", v), { cell: "DataChgAlert!B101", noteKey: "automation.exp.monthsToCompare", suffix: " months", settingId: "setting-automation-exp-monthsToCompare" })}
              {renderTextField("Default retainer expense date", automation?.expenses?.defaultRetainerExpenseDate ?? "28", (v) => updateSectionField("expenses", "defaultRetainerExpenseDate", v), { cell: "DataChgAlert!B106", noteKey: "automation.exp.defaultRetainerExpenseDate", settingId: "setting-automation-exp-defaultRetainerExpenseDate", onBlur: () => { if (String(automation?.expenses?.defaultRetainerExpenseDate ?? "").trim() === "") updateSectionField("expenses", "defaultRetainerExpenseDate", "28"); } })}
              {renderSelectField("Handling method", automation?.expenses?.handlingMethod || EXPENSE_HANDLING_METHOD_OPTIONS[1], EXPENSE_HANDLING_METHOD_OPTIONS, (v) => updateSectionField("expenses", "handlingMethod", v), { cell: "DataChgAlert!H111", noteKey: "automation.exp.handlingMethod", settingId: "setting-automation-exp-handlingMethod" })}
              {renderTextField("Month tolerance", automation?.expenses?.monthTolerance ?? "0", (v) => updateSectionField("expenses", "monthTolerance", v), { cell: "DataChgAlert!J111", noteKey: "automation.exp.monthTolerance", settingId: "setting-automation-exp-monthTolerance", onBlur: () => { if (String(automation?.expenses?.monthTolerance ?? "").trim() === "") updateSectionField("expenses", "monthTolerance", "0"); } })}
              {renderTextField("Push stale / overdue direct costs by (days)", automation?.expenses?.stalePushDays ?? "10", (v) => updateSectionField("expenses", "stalePushDays", v), { noteKey: "automation.exp.stalePushDays", settingId: "setting-automation-exp-stalePushDays" })}
            </div>

            <div data-setting-id="setting-automation-exp-discrepancies" style={highlightStyle("setting-automation-exp-discrepancies")}>
              {renderAccountingSyncRulesCard("Expense sync rules", "expenses", EXPENSE_SYNC_RULE_CATALOG, "automation.exp.discrepancies", "DataChgAlert!B111:B118")}
            </div>
          </div>
        )}
      </div>

      {/* Sub-section 3: CRM Sync Rules */}
      <div style={{ paddingTop: "20px", borderTop: "1px solid #F1F5F9" }}>
        {renderSectionHeader("CRM sync rules", availableCrmPresets, crmConnected ? crmDetection : null, "automation.crm.presets")}

        {crmConnected ? (
          renderPresetCards({
            settingId: "setting-automation-crm-presets",
            presets: availableCrmPresets,
            detection: crmDetection,
            recommendation: crmRec,
            onSelectPreset: (presetId) =>
              onUpdateAutomation?.((prev) => ({
                ...prev,
                crm: applyCrmPreset(prev?.crm || {}, presetId, presetContext),
              })),
          })
        ) : (
          <div
            data-setting-id="setting-automation-crm-presets"
            style={{
              ...highlightStyle("setting-automation-crm-presets"),
              padding: "12px 14px",
              borderRadius: "8px",
              background: "#F8FAFC",
              border: "1px solid #E2E8F0",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#475569",
              marginBottom: "12px",
            }}
          >
            No CRM tool is connected for this client. Pipeline and Confirmed jobs are managed directly in Pulse.
          </div>
        )}

        {renderBehaviourSummaryBox(crmBehaviour)}

        {renderDrawerToggle({
          sectionKey: "crm",
          isOpen: isCrmExpanded,
          detection: crmConnected ? crmDetection : null,
          onResetRecommended:
            crmConnected && crmRec?.presetId
              ? () =>
                  onUpdateAutomation?.((prev) => ({
                    ...prev,
                    crm: applyCrmPreset(prev?.crm || {}, crmRec.presetId, presetContext),
                  }))
              : null,
        })}

        {isCrmExpanded && (
          <div style={{ marginTop: "12px", paddingTop: "14px", borderTop: "1px dashed #CBD5E1" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "18px" }}>
              {renderSelectField("CRM months to compare", String(automation?.crm?.monthsToCompare || "6"), MONTHS_COMPARE_OPTIONS, (v) => updateSectionField("crm", "monthsToCompare", v), { cell: "DataChgAlert!B55", noteKey: "automation.crm.monthsToCompare", suffix: " months", settingId: "setting-automation-crm-monthsToCompare" })}
              {renderSelectField("Pipeline mode - add jobs to confirmed?", automation?.crm?.pipelineAddJobsToConf || "Yes", YES_NO_OPTIONS, (v) => updateSectionField("crm", "pipelineAddJobsToConf", v), { cell: "DataChgAlert!B82", noteKey: "automation.crm.pipelineAddJobsToConf", settingId: "setting-automation-crm-pipelineAddJobsToConf" })}
            </div>

            <div data-setting-id="setting-automation-crm-rules" style={highlightStyle("setting-automation-crm-rules")}>
            {(() => {
              const activeStages = getActiveCrmRuleStages(crmDrives);
              const hasCrmTool = Boolean(crmTool && String(crmTool).trim().toLowerCase() !== "none");
              const drivesNorm = String(crmDrives || "").trim().toLowerCase();
              const showPipelineOnlyHint = activeStages.length === 1 && activeStages[0] === "Pipeline" && drivesNorm === "pipeline";

              const handleStageRuleChange = (stageName, editParams) => {
                onUpdateAutomation?.((prev) => ({
                  ...prev,
                  crm: {
                    ...(prev?.crm || {}),
                    rules: applyUnifiedCrmStageRuleEdit(prev?.crm?.rules || {}, {
                      stageName,
                      crmDrives,
                      ...editParams,
                    }),
                  },
                }));
              };

              return (
                <>
              {showPipelineOnlyHint && (
                <div
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#475569",
                    background: "#F8FAFC",
                    border: "1px solid #E2E8F0",
                    borderRadius: "6px",
                    padding: "8px 12px",
                    marginBottom: "14px",
                  }}
                >
                  Confirmed jobs are managed directly in Pulse while {hasCrmTool ? crmTool : "your CRM"} drives Pipeline only.
                </div>
              )}

              {activeStages.map((stageName) => {
                const vm = buildUnifiedCrmStageRuleViewModel(stageName, automation?.crm?.rules || {}, {
                  crmDrives,
                  crmFieldMappings,
                  productLineMappings,
                  leadSourceMappings,
                  availableCrmHeaders,
                  isJobCosting,
                });
                const isConfirmed = stageName === "Confirmed";
                const stageTitle = isConfirmed ? "Confirmed jobs CRM sync rules" : "Pipeline CRM sync rules";
                const cellHint = isConfirmed ? "DataChgAlert!D59:F79" : "DataChgAlert!A59:C79";
                const isAdvOpen = expandedDirectionalStages[stageName] ?? vm.hasAnyDirectionalOverride;
                const toggleAdv = () =>
                  setExpandedDirectionalStages((prev) => ({ ...prev, [stageName]: !isAdvOpen }));

                const renderLifecycleSelect = (row, kind) => {
                  const opts = getCrmRuleModeOptions({ kind, currentPair: row.pair });
                  return (
                    <tr key={row.target} style={{ borderBottom: "1px solid #F1F5F9" }}>
                      <td style={{ padding: "7px 10px", color: "#0F172A", fontWeight: "600" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                          <span>{row.displayLabel}</span>
                          {row.noteKey && renderAdminNote(row.noteKey)}
                        </span>
                      </td>
                      <td style={{ padding: "7px 10px" }}>
                        <select
                          value={row.pair}
                          onChange={(e) =>
                            handleStageRuleChange(stageName, {
                              target: row.target,
                              nextPair: e.target.value,
                            })
                          }
                          style={{
                            width: "100%",
                            padding: "4px 8px",
                            borderRadius: "4px",
                            border: "1px solid #CBD5E1",
                            fontSize: "var(--pma-text-sm, 11.5px)",
                            fontWeight: "600",
                            background: "#FFFFFF",
                            color: "#0F172A",
                          }}
                        >
                          {opts.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  );
                };

                return (
                  <div
                    key={stageName}
                    style={{
                      background: "#F8FAFC",
                      borderRadius: "8px",
                      padding: "14px",
                      border: "1px solid #E2E8F0",
                      marginBottom: "14px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>{stageTitle}</span>
                        {renderAdminNote(isConfirmed ? "automation.crm.table.crmConf" : "automation.crm.table.pipe")}
                        {vm.hasAnyDirectionalOverride && (
                          <span style={ruleBadgeStyle("accent")}>Directional override active</span>
                        )}
                      </div>
                      {renderCellRef(cellHint)}
                    </div>

                    <div style={{ border: "1px solid #E2E8F0", borderRadius: "6px", overflowX: "auto", WebkitOverflowScrolling: "touch", background: "#FFFFFF" }}>
                      <table style={{ width: "100%", minWidth: "420px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                        <thead>
                          <tr style={{ background: "#F1F5F9", borderBottom: "1px solid #E2E8F0", textAlign: "left" }}>
                            <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Sync rule</th>
                            <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "260px" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                <span>Sync behaviour</span>
                                {renderAdminNote("automation.crm.col.gasAutomation")}
                              </div>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {renderLifecycleSelect(vm.missingInPulseRow, "missingInPulse")}
                          {renderLifecycleSelect(vm.missingInCrmRow, "missingInCrm")}
                          {vm.fieldRows.map((row) => {
                            const fieldOpts = getCrmRuleModeOptions({
                              kind: "field",
                              currentPair: row.unifiedPair,
                              isAlertOnlyConfirmed: row.isAlertOnlyConfirmed,
                            });
                            return (
                              <tr key={row.fieldKey} style={{ borderBottom: "1px solid #F1F5F9" }}>
                                <td style={{ padding: "6px 10px", color: "#334155", fontWeight: "500" }}>
                                  <span style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "5px" }}>
                                    <span>{row.displayLabel}</span>
                                    {row.noteKey && renderAdminNote(row.noteKey)}
                                    {row.isManagedByJobCosting && (
                                      <span style={ruleBadgeStyle("neutral")}>Managed by job costing</span>
                                    )}
                                    {!row.isManagedByJobCosting && row.isUnmappedInCrm && (
                                      <span style={ruleBadgeStyle("neutral")}>Not mapped in CRM</span>
                                    )}
                                    {row.isAlertOnlyConfirmed && (
                                      <span style={ruleBadgeStyle("warning")}>Alert only on confirmed</span>
                                    )}
                                    {!row.isSymmetric && (
                                      <span style={ruleBadgeStyle("accent")}>Directional override active</span>
                                    )}
                                  </span>
                                </td>
                                <td style={{ padding: "6px 10px" }}>
                                  <select
                                    value={row.isSymmetric ? row.unifiedPair : "__mixed__"}
                                    onChange={(e) => {
                                      if (e.target.value === "__mixed__") return;
                                      handleStageRuleChange(stageName, {
                                        target: "field",
                                        fieldKey: row.fieldKey,
                                        storedLabel: row.storedLabel,
                                        nextPair: e.target.value,
                                        side: "both",
                                      });
                                    }}
                                    style={{
                                      width: "100%",
                                      padding: "4px 8px",
                                      borderRadius: "4px",
                                      border: row.isSymmetric ? "1px solid #CBD5E1" : "1px solid #93C5FD",
                                      fontSize: "var(--pma-text-sm, 11.5px)",
                                      fontWeight: "600",
                                      background: row.isSymmetric ? "#FFFFFF" : "#EFF6FF",
                                      color: row.isSymmetric ? "#0F172A" : "#1D4ED8",
                                    }}
                                  >
                                    {!row.isSymmetric && (
                                      <option value="__mixed__">Mixed (see directional overrides below)</option>
                                    )}
                                    {fieldOpts.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div style={{ marginTop: "10px" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                        <button
                          type="button"
                          onClick={toggleAdv}
                          style={{
                            background: "transparent",
                            border: "none",
                            padding: "2px 0",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: "600",
                            color: "#2563EB",
                            cursor: "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          <span>{isAdvOpen ? "▾" : "▸"} Advanced: directional overrides</span>
                        </button>
                        {renderAdminNote("automation.crm.directionalOverrides")}
                      </div>

                      {isAdvOpen && (
                        <div style={{ marginTop: "8px", border: "1px solid #CBD5E1", borderRadius: "6px", background: "#FFFFFF", overflowX: "auto" }}>
                          <div style={{ padding: "8px 10px", borderBottom: "1px solid #E2E8F0", fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", background: "#F8FAFC" }}>
                            Override forward (CRM to Pulse lookback) and reverse (Pulse to CRM lookback) rules independently when needed.
                          </div>
                          <table style={{ width: "100%", minWidth: "540px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            <thead>
                              <tr style={{ background: "#F1F5F9", borderBottom: "1px solid #E2E8F0", textAlign: "left" }}>
                                <th style={{ padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Field</th>
                                <th style={{ padding: "5px 10px", fontWeight: "600", color: "#475569", width: "180px" }}>CRM to Pulse (forward)</th>
                                <th style={{ padding: "5px 10px", fontWeight: "600", color: "#475569", width: "180px" }}>Pulse to CRM (reverse)</th>
                                <th style={{ padding: "5px 10px", fontWeight: "600", color: "#475569", width: "130px" }} />
                              </tr>
                            </thead>
                            <tbody>
                              {vm.fieldRows.map((row) => {
                                const dashOpts = getCrmRuleModeOptions({
                                  kind: "field",
                                  currentPair: row.dashPair,
                                  isAlertOnlyConfirmed: row.isAlertOnlyConfirmed,
                                });
                                const crmOpts = getCrmRuleModeOptions({
                                  kind: "field",
                                  currentPair: row.crmPair,
                                  isAlertOnlyConfirmed: row.isAlertOnlyConfirmed,
                                });
                                return (
                                  <tr key={`${stageName}-adv-${row.fieldKey}`} style={{ borderBottom: "1px solid #F1F5F9" }}>
                                    <td style={{ padding: "5px 10px", color: "#334155", fontWeight: "500" }}>
                                      {row.displayLabel}
                                    </td>
                                    <td style={{ padding: "5px 10px" }}>
                                      <select
                                        value={row.dashPair}
                                        onChange={(e) =>
                                          handleStageRuleChange(stageName, {
                                            target: "field",
                                            fieldKey: row.fieldKey,
                                            storedLabel: row.storedLabel,
                                            nextPair: e.target.value,
                                            side: "left",
                                          })
                                        }
                                        style={{ width: "100%", padding: "3px 6px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 11px)" }}
                                      >
                                        {dashOpts.map((opt) => (
                                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                      </select>
                                    </td>
                                    <td style={{ padding: "5px 10px" }}>
                                      <select
                                        value={row.crmPair}
                                        onChange={(e) =>
                                          handleStageRuleChange(stageName, {
                                            target: "field",
                                            fieldKey: row.fieldKey,
                                            storedLabel: row.storedLabel,
                                            nextPair: e.target.value,
                                            side: "right",
                                          })
                                        }
                                        style={{ width: "100%", padding: "3px 6px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 11px)" }}
                                      >
                                        {crmOpts.map((opt) => (
                                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                      </select>
                                    </td>
                                    <td style={{ padding: "5px 10px", textAlign: "right" }}>
                                      {!row.isSymmetric && (
                                        <button
                                          type="button"
                                          title="Apply the forward setting to both directions"
                                          onClick={() =>
                                            handleStageRuleChange(stageName, {
                                              target: "field",
                                              fieldKey: row.fieldKey,
                                              storedLabel: row.storedLabel,
                                              nextPair: row.dashPair,
                                              side: "both",
                                            })
                                          }
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "4px",
                                            border: "1px solid #CBD5E1",
                                            background: "#F8FAFC",
                                            color: "#334155",
                                            fontSize: "var(--pma-text-2xs, 10.5px)",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                          }}
                                        >
                                          Match both directions
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
                </>
              );
            })()}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
