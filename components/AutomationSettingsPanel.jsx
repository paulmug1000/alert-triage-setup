import React, { useState } from "react";
import HelpTooltip from "./HelpTooltip";
import {
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  applyUnifiedCrmStageRuleEdit,
  buildUnifiedCrmStageRuleViewModel,
  getAccountingRuleModeOptions,
  getActiveCrmRuleStages,
  getCrmRuleModeOptions,
} from "../utils/crmSyncPermissions";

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
  fontSize: "12px",
  boxSizing: "border-box",
  background: "#FFFFFF",
};

const ruleBadgeStyle = (variant = "neutral") => {
  if (variant === "warning") {
    return {
      fontSize: "10px",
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
      fontSize: "10px",
      fontWeight: "600",
      padding: "1px 6px",
      borderRadius: "999px",
      background: "#EFF6FF",
      color: "#1D4ED8",
      border: "1px solid #BFDBFE",
    };
  }
  return {
    fontSize: "10px",
    fontWeight: "600",
    padding: "1px 6px",
    borderRadius: "999px",
    background: "#F1F5F9",
    color: "#64748B",
    border: "1px solid #E2E8F0",
  };
};

export default function AutomationSettingsPanel({
  automation = {},
  onUpdateAutomation,
  isAdmin = false,
  showCellRefs = true,
  showHeader = true,
  highlightedSettingId = "",
  settingNotes = null,
  crmDrives = "",
  crmTool = "",
  isJobCosting = false,
  crmFieldMappings = null,
  productLineMappings = null,
  leadSourceMappings = null,
  availableCrmHeaders = null,
}) {
  const [expandedDirectionalStages, setExpandedDirectionalStages] = useState({});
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
      <div style={{ fontSize: "11px", color: "#94A3B8", marginTop: "3px", fontFamily: "monospace" }}>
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

  const renderSelectField = (label, value, options, onChange, { cell, noteKey, suffix = "", settingId = "" } = {}) => (
    <div data-setting-id={settingId || undefined} style={highlightStyle(settingId)}>
      <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "3px" }}>
        <span>{label}</span>
        {noteKey && renderAdminNote(noteKey)}
      </label>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}{suffix}
          </option>
        ))}
      </select>
      {renderCellRef(cell)}
    </div>
  );

  const renderTextField = (label, value, onChange, { cell, noteKey, settingId = "" } = {}) => (
    <div data-setting-id={settingId || undefined} style={highlightStyle(settingId)}>
      <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "3px" }}>
        <span>{label}</span>
        {noteKey && renderAdminNote(noteKey)}
      </label>
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle} />
      {renderCellRef(cell)}
    </div>
  );

  const renderAccountingSyncRulesCard = (title, sectionKey, catalog, headerNoteKey = "", cellHint = "") => (
    <div style={{ background: "#F8FAFC", borderRadius: "8px", padding: "14px", border: "1px solid #E2E8F0" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
        <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
          <span>{title}</span>
          {headerNoteKey && renderAdminNote(headerNoteKey)}
        </div>
        {renderCellRef(cellHint)}
      </div>
      <div style={{ border: "1px solid #E2E8F0", borderRadius: "6px", overflowX: "auto", WebkitOverflowScrolling: "touch", background: "#FFFFFF" }}>
        <table style={{ width: "100%", minWidth: "420px", borderCollapse: "collapse", fontSize: "12px" }}>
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
                        <span style={{ fontSize: "10.5px", color: "#94A3B8", fontFamily: "monospace" }}>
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
                        fontSize: "11.5px",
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

  return (
    <div>
      {showHeader && (
        <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
          <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Automations & tolerances</h3>
          <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
            Comparison rolling windows, tolerance thresholds, and discrepancy rules.
          </p>
        </div>
      )}

      {/* Sub-section 1: Invoices */}
      <div style={{ marginBottom: "28px" }}>
        <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Invoices</h4>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "20px" }}>
          {renderSelectField("Months to compare", String(automation?.invoices?.monthsToCompare || "6"), MONTHS_COMPARE_OPTIONS, (v) => updateSectionCompareMonths("invoices", v), { cell: "DataChgAlert!B32", noteKey: "automation.inv.monthsToCompare", suffix: " months", settingId: "setting-automation-inv-monthsToCompare" })}
          {renderSelectField("Handling method", automation?.invoices?.handlingMethod || INVOICE_HANDLING_METHOD_OPTIONS[1], INVOICE_HANDLING_METHOD_OPTIONS, (v) => updateSectionField("invoices", "handlingMethod", v), { cell: "DataChgAlert!D39", noteKey: "automation.inv.handlingMethod", settingId: "setting-automation-inv-handlingMethod" })}
          {renderTextField("Month tolerance", automation?.invoices?.monthTolerance || "0", (v) => updateSectionField("invoices", "monthTolerance", v), { cell: "DataChgAlert!F39", noteKey: "automation.inv.monthTolerance", settingId: "setting-automation-inv-monthTolerance" })}
          {renderSelectField("Include half/third amounts?", automation?.invoices?.includeHalfThird || "Yes", YES_NO_OPTIONS, (v) => updateSectionField("invoices", "includeHalfThird", v), { cell: "DataChgAlert!H39", noteKey: "automation.inv.includeHalfThird", settingId: "setting-automation-inv-includeHalfThird" })}
          {renderSelectField("Default project invoicing", automation?.invoices?.defaultProjectInvoiceDetails || DEFAULT_INVOICING_DETAILS_OPTIONS[2], DEFAULT_INVOICING_DETAILS_OPTIONS, (v) => updateSectionField("invoices", "defaultProjectInvoiceDetails", v), { cell: "DataChgAlert!B50", noteKey: "automation.inv.defaultProjectInvoicing", settingId: "setting-automation-inv-defaultProjectInvoicing" })}
          {renderTextField("Default retainer invoice date", automation?.invoices?.defaultRetainerInvoiceDate || "28", (v) => updateSectionField("invoices", "defaultRetainerInvoiceDate", v), { cell: "DataChgAlert!B51", noteKey: "automation.inv.defaultRetainerInvoiceDate", settingId: "setting-automation-inv-defaultRetainerInvoiceDate" })}
          {renderTextField("Default days to pay", automation?.invoices?.defaultDaysToPay || "30", (v) => updateSectionField("invoices", "defaultDaysToPay", v), { cell: "DataChgAlert!B52", noteKey: "automation.inv.defaultDaysToPay", settingId: "setting-automation-inv-defaultDaysToPay" })}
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

      {/* Sub-section 2: Expenses */}
      <div style={{ marginBottom: "28px", paddingTop: "20px", borderTop: "1px solid #F1F5F9" }}>
        <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Expenses</h4>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px", marginBottom: "20px" }}>
          {renderSelectField("Months to compare", String(automation?.expenses?.monthsToCompare || "6"), MONTHS_COMPARE_OPTIONS, (v) => updateSectionCompareMonths("expenses", v), { cell: "DataChgAlert!B101", noteKey: "automation.exp.monthsToCompare", suffix: " months", settingId: "setting-automation-exp-monthsToCompare" })}
          {renderSelectField("Default direct cost receiving", automation?.expenses?.defaultDirectCostDetails || DEFAULT_INVOICING_DETAILS_OPTIONS[2], DEFAULT_INVOICING_DETAILS_OPTIONS, (v) => updateSectionField("expenses", "defaultDirectCostDetails", v), { cell: "DataChgAlert!B105", noteKey: "automation.exp.defaultDirectCostDetails", settingId: "setting-automation-exp-defaultDirectCostDetails" })}
          {renderTextField("Default retainer expense date", automation?.expenses?.defaultRetainerExpenseDate || "28", (v) => updateSectionField("expenses", "defaultRetainerExpenseDate", v), { cell: "DataChgAlert!B106", noteKey: "automation.exp.defaultRetainerExpenseDate", settingId: "setting-automation-exp-defaultRetainerExpenseDate" })}
          {renderSelectField("Handling method", automation?.expenses?.handlingMethod || EXPENSE_HANDLING_METHOD_OPTIONS[1], EXPENSE_HANDLING_METHOD_OPTIONS, (v) => updateSectionField("expenses", "handlingMethod", v), { cell: "DataChgAlert!H111", noteKey: "automation.exp.handlingMethod", settingId: "setting-automation-exp-handlingMethod" })}
          {renderTextField("Month tolerance", automation?.expenses?.monthTolerance || "0", (v) => updateSectionField("expenses", "monthTolerance", v), { cell: "DataChgAlert!J111", noteKey: "automation.exp.monthTolerance", settingId: "setting-automation-exp-monthTolerance" })}
          {renderTextField("Push stale / overdue direct costs by (days)", automation?.expenses?.stalePushDays ?? "10", (v) => updateSectionField("expenses", "stalePushDays", v), { noteKey: "automation.exp.stalePushDays", settingId: "setting-automation-exp-stalePushDays" })}
        </div>

        <div data-setting-id="setting-automation-exp-discrepancies" style={highlightStyle("setting-automation-exp-discrepancies")}>
          {renderAccountingSyncRulesCard("Expense sync rules", "expenses", EXPENSE_SYNC_RULE_CATALOG, "automation.exp.discrepancies", "DataChgAlert!B111:B118")}
        </div>
      </div>

      {/* Sub-section 3: CRM Sync Rules */}
      <div style={{ paddingTop: "20px", borderTop: "1px solid #F1F5F9" }}>
        <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>CRM discrepancy rules</h4>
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
                    fontSize: "12px",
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
                            fontSize: "11.5px",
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
                      <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>{stageTitle}</span>
                        {renderAdminNote(isConfirmed ? "automation.crm.table.crmConf" : "automation.crm.table.pipe")}
                        {vm.hasAnyDirectionalOverride && (
                          <span style={ruleBadgeStyle("accent")}>Directional override active</span>
                        )}
                      </div>
                      {renderCellRef(cellHint)}
                    </div>

                    <div style={{ border: "1px solid #E2E8F0", borderRadius: "6px", overflowX: "auto", WebkitOverflowScrolling: "touch", background: "#FFFFFF" }}>
                      <table style={{ width: "100%", minWidth: "420px", borderCollapse: "collapse", fontSize: "12px" }}>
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
                                      fontSize: "11.5px",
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
                            fontSize: "11.5px",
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
                          <div style={{ padding: "8px 10px", borderBottom: "1px solid #E2E8F0", fontSize: "11px", color: "#64748B", background: "#F8FAFC" }}>
                            Override forward (CRM to Pulse lookback) and reverse (Pulse to CRM lookback) rules independently when needed.
                          </div>
                          <table style={{ width: "100%", minWidth: "540px", borderCollapse: "collapse", fontSize: "11.5px" }}>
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
                                        style={{ width: "100%", padding: "3px 6px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "11px" }}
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
                                        style={{ width: "100%", padding: "3px 6px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "11px" }}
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
                                            fontSize: "10.5px",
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
    </div>
  );
}
