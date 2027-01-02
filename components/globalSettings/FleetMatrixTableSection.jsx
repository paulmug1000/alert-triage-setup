import React, { useRef } from "react";
import {
  FLEET_TEMPLATE_PER_CLIENT_ONLY_IDS,
  formatFleetSettingDisplayLabel,
  isFleetTemplateEditableField,
} from "../../utils/fleetClientSettingsCatalog";

const BULK_SCOPE_OPTIONS = [
  { value: "visible", label: "All visible clients" },
  { value: "visibleAndTemplates", label: "Visible clients and templates" },
  { value: "standard", label: "Standard visible" },
  { value: "selfServe", label: "Self-serve visible" },
];

const SETTING_COL_WIDTH = 270;
const BULK_COL_WIDTH = 235;
const CLIENT_COL_WIDTH = 178;

const compactInputStyle = {
  width: "100%",
  padding: "4px 7px",
  borderRadius: "5px",
  border: "1px solid #CBD5E1",
  fontSize: "12px",
  background: "#FFFFFF",
  color: "#0F172A",
  boxSizing: "border-box",
};

export default function FleetMatrixTableSection({
  groupedRows,
  visibleTemplates,
  visibleClients,
  collapsedSections,
  onToggleSection,
  bulkScope,
  onChangeBulkScope,
  bulkDrafts,
  onChangeBulkDraft,
  onStageBulk,
  onApplyDefaultsBulk,
  stagedByClient,
  cellTextDrafts,
  onChangeCellTextDraft,
  onClearCellTextDraft,
  getEffectiveValue,
  getClientDefaultValue,
  highlightDefaults,
  isReadOnly,
  onStageClientValue,
  onRevertSingleCell,
  onOpenClientSetting,
  onOpenGlobalDefaults,
}) {
  const skipNextBlurDraftKeyRef = useRef(null);
  const renderBulkControl = (field) => {
    if (field.kind === "readonly_link") {
      return (
        <span style={{ fontSize: "11px", color: "#94A3B8" }}>
          Edit per client
        </span>
      );
    }
    const rawVal =
      bulkDrafts[field.id] !== undefined
        ? bulkDrafts[field.id]
        : field.defaultValue !== undefined
          ? field.defaultValue
          : Array.isArray(field.options) && field.options.length > 0
            ? typeof field.options[0] === "object"
              ? field.options[0].value
              : field.options[0]
            : "";

    const hasDefault = Boolean(field.newClientDefaultPath || field.kpiDefaultPath);

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
          {field.kind === "select" ? (
            <select
              disabled={isReadOnly}
              value={String(rawVal)}
              onChange={(e) => onChangeBulkDraft(field.id, e.target.value)}
              style={{ ...compactInputStyle, flex: 1, minWidth: 0 }}
            >
              {(field.options || []).map((opt) => {
                const isObj = typeof opt === "object" && opt !== null;
                const val = isObj ? opt.value : opt;
                const lbl = isObj ? opt.label : (field.optionLabels?.[opt] || opt);
                return (
                  <option key={String(val)} value={val}>
                    {lbl}
                  </option>
                );
              })}
            </select>
          ) : (
            <input
              type="text"
              disabled={isReadOnly}
              value={String(rawVal)}
              onChange={(e) => onChangeBulkDraft(field.id, e.target.value)}
              placeholder={field.kind === "percent" ? "e.g. 20%" : "Value"}
              style={{ ...compactInputStyle, flex: 1, minWidth: 0 }}
            />
          )}
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => onStageBulk(field)}
            style={{
              padding: "4px 7px",
              borderRadius: "5px",
              border: "1px solid #BFDBFE",
              background: "#EFF6FF",
              color: "#1D4ED8",
              fontSize: "11px",
              fontWeight: "600",
              cursor: isReadOnly ? "not-allowed" : "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            Stage all
          </button>
        </div>
        {hasDefault && (
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => onApplyDefaultsBulk(field)}
            style={{
              alignSelf: "flex-start",
              padding: 0,
              border: "none",
              background: "none",
              color: "#64748B",
              fontSize: "10.5px",
              textDecoration: "underline",
              cursor: isReadOnly ? "not-allowed" : "pointer",
            }}
          >
            Use default for each
          </button>
        )}
      </div>
    );
  };

  const renderEditableCell = (col, field, { differsFromDefault = false, defVal = null } = {}) => {
    const baseVal = col.values?.[field.id] ?? "";
    const effVal = getEffectiveValue(col, field.id);
    const isStaged = String(effVal) !== String(baseVal);

    const draftKey = `${col.clientId}:${field.id}`;
    const displayText =
      cellTextDrafts[draftKey] !== undefined ? cellTextDrafts[draftKey] : String(effVal);
    const isIncomeCol = getEffectiveValue(col, "customisation.revenueFocus") === "Income";
    const effJobPctNum =
      parseFloat(String(getEffectiveValue(col, "jobs.jobCostingPct") ?? "0").replace(/[%\s,]/g, "")) || 0;
    const isContrBlockedByJobPct = field.id === "customisation.useDirectContractorCosts" && effJobPctNum > 0;
    const revertBlocked =
      (isIncomeCol && field.id === "customisation.useDirectPassthroughCosts" && String(baseVal) === "No") ||
      (isContrBlockedByJobPct && String(baseVal) === "No");

    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "4px",
        }}
        title={
          isStaged
            ? `Original: ${field.optionLabels?.[baseVal] ?? formatFleetSettingDisplayLabel(field, baseVal)}`
            : differsFromDefault
              ? `Default: ${field.optionLabels?.[defVal] ?? formatFleetSettingDisplayLabel(field, defVal)}`
              : undefined
        }
      >
        {field.kind === "select" ? (
          <select
            disabled={isReadOnly}
            value={String(effVal)}
            onChange={(e) => onStageClientValue(col, field, e.target.value)}
            style={{
              ...compactInputStyle,
              flex: 1,
              minWidth: 0,
              borderColor: isStaged ? "#F59E0B" : differsFromDefault ? "#93C5FD" : "#CBD5E1",
              background: isStaged ? "#FFFBEB" : "#FFFFFF",
              fontWeight: isStaged ? "600" : "400",
            }}
          >
            {(field.options || []).map((opt) => {
              const isObj = typeof opt === "object" && opt !== null;
              const val = isObj ? opt.value : opt;
              const lbl = isObj ? opt.label : (field.optionLabels?.[opt] || opt);
              const optDisabled =
                (isIncomeCol &&
                  field.id === "customisation.useDirectPassthroughCosts" &&
                  String(val) === "No") ||
                (isContrBlockedByJobPct && String(val) === "No");
              return (
                <option key={String(val)} value={val} disabled={optDisabled}>
                  {lbl}
                </option>
              );
            })}
            {!((field.options || []).some((o) =>
              String(typeof o === "object" && o !== null ? o.value : o) === String(effVal)
            )) && (
              <option value={String(effVal)}>{field.optionLabels?.[effVal] || String(effVal)}</option>
            )}
          </select>
        ) : (
          <input
            type="text"
            disabled={isReadOnly}
            value={displayText}
            onChange={(e) => onChangeCellTextDraft(draftKey, e.target.value)}
            onBlur={(e) => {
              if (skipNextBlurDraftKeyRef.current === draftKey) {
                skipNextBlurDraftKeyRef.current = null;
                return;
              }
              const raw = e.target.value;
              onClearCellTextDraft(draftKey);
              onStageClientValue(col, field, raw);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              } else if (e.key === "Escape") {
                e.preventDefault();
                skipNextBlurDraftKeyRef.current = draftKey;
                onClearCellTextDraft(draftKey);
                e.currentTarget.value = String(effVal ?? "");
                e.currentTarget.blur();
              }
            }}
            style={{
              ...compactInputStyle,
              flex: 1,
              minWidth: 0,
              borderColor: isStaged ? "#F59E0B" : differsFromDefault ? "#93C5FD" : "#CBD5E1",
              background: isStaged ? "#FFFBEB" : "#FFFFFF",
              fontWeight: isStaged ? "600" : "400",
            }}
          />
        )}
        {isStaged && (
          <button
            type="button"
            disabled={revertBlocked}
            title={
              revertBlocked
                ? "Cannot revert while protected by direct costs rules"
                : "Revert change"
            }
            onClick={() => {
              if (!revertBlocked) onRevertSingleCell(col.clientId, field.id);
            }}
            style={{
              padding: "2px 5px",
              borderRadius: "4px",
              border: "1px solid #FCD34D",
              background: "#FEF3C7",
              color: "#92400E",
              fontSize: "10px",
              fontWeight: "700",
              cursor: revertBlocked ? "not-allowed" : "pointer",
              opacity: revertBlocked ? 0.45 : 1,
              flexShrink: 0,
            }}
          >
            ↺
          </button>
        )}
      </div>
    );
  };

  const renderTemplateCell = (tpl, field) => {
    if (isFleetTemplateEditableField(field)) {
      return renderEditableCell(tpl, field);
    }
    if (field.kpiDefaultPath) {
      const val = tpl.values?.[field.id] ?? "";
      return (
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}
          title="Managed in Global settings → Default KPI colouring rules (applies to all new clients)"
        >
          <span style={{ fontSize: "11.5px", color: "#334155", fontWeight: "500" }}>
            {val || "—"}
          </span>
          <span
            style={{
              fontSize: "9.5px",
              fontWeight: "600",
              color: "#4338CA",
              background: "#E0E7FF",
              padding: "1px 5px",
              borderRadius: "4px",
              flexShrink: 0,
            }}
          >
            Global
          </span>
        </div>
      );
    }
    if (field.id === "customisation.kpiModeSummary") {
      return (
        <span
          style={{ fontSize: "11.5px", color: "#475569" }}
          title="New clients inherit Global default KPI colouring rules"
        >
          Global default
        </span>
      );
    }
    if (field.kind === "readonly_link" || FLEET_TEMPLATE_PER_CLIENT_ONLY_IDS.has(field.id)) {
      return (
        <span style={{ fontSize: "11.5px", color: "#94A3B8" }} title="Configured per client">
          —
        </span>
      );
    }
    const label =
      field.optionLabels?.[tpl.values?.[field.id]] ??
      formatFleetSettingDisplayLabel(field, tpl.values?.[field.id]);
    return (
      <span style={{ fontSize: "11.5px", color: "#64748B" }} title="Built-in default for new clients">
        {label || "—"}
      </span>
    );
  };

  const renderClientCell = (client, field) => {
    if (field.kind === "readonly_link") {
      const summary = client.summaries?.[field.id] ?? client.values?.[field.id] ?? "—";
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "6px",
          }}
        >
          <span
            style={{
              fontSize: "11.5px",
              color: "#475569",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={summary}
          >
            {summary || "—"}
          </span>
          <button
            type="button"
            onClick={() =>
              onOpenClientSetting?.(
                client.clientName,
                field.jumpSection || field.section,
                field.jumpSettingId || ""
              )
            }
            style={{
              padding: "2px 6px",
              borderRadius: "4px",
              border: "1px solid #CBD5E1",
              background: "#FFFFFF",
              color: "#0047AB",
              fontSize: "10.5px",
              fontWeight: "600",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            Open
          </button>
        </div>
      );
    }

    const effVal = getEffectiveValue(client, field.id);
    const defVal = getClientDefaultValue(client, field);
    const differsFromDefault =
      highlightDefaults && defVal !== null && String(effVal) !== String(defVal);

    return renderEditableCell(client, field, { differsFromDefault, defVal });
  };

  return (
    <div
      style={{
        background: "#FFFFFF",
        border: "1px solid #E2E8F0",
        borderRadius: "10px",
        overflow: "auto",
        maxHeight: "72vh",
        boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
      }}
    >
      <table
        style={{
          borderCollapse: "separate",
          borderSpacing: 0,
          width: "max-content",
          minWidth: "100%",
          fontSize: "12px",
        }}
      >
        <thead>
          <tr>
            <th
              style={{
                position: "sticky",
                top: 0,
                left: 0,
                zIndex: 30,
                width: SETTING_COL_WIDTH,
                minWidth: SETTING_COL_WIDTH,
                maxWidth: SETTING_COL_WIDTH,
                background: "#F8FAFC",
                borderBottom: "2px solid #CBD5E1",
                borderRight: "1px solid #E2E8F0",
                padding: "10px 12px",
                textAlign: "left",
                color: "#0F172A",
                fontWeight: "700",
                verticalAlign: "bottom",
              }}
            >
              Setting
            </th>
            <th
              style={{
                position: "sticky",
                top: 0,
                left: SETTING_COL_WIDTH,
                zIndex: 29,
                width: BULK_COL_WIDTH,
                minWidth: BULK_COL_WIDTH,
                maxWidth: BULK_COL_WIDTH,
                background: "#F8FAFC",
                borderBottom: "2px solid #CBD5E1",
                borderRight: "2px solid #CBD5E1",
                padding: "8px 10px",
                textAlign: "left",
                color: "#0F172A",
                fontWeight: "700",
              }}
            >
              <div style={{ marginBottom: "4px", fontSize: "11.5px" }}>Bulk update scope</div>
              <select
                value={bulkScope}
                onChange={(e) => onChangeBulkScope(e.target.value)}
                style={{ ...compactInputStyle, fontWeight: "600" }}
              >
                {BULK_SCOPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </th>
            {visibleTemplates.map((tpl, tplIdx) => {
              const stagedCount = Object.keys(stagedByClient[tpl.clientId] || {}).length;
              const isLastTpl = tplIdx === visibleTemplates.length - 1;
              return (
                <th
                  key={tpl.clientId}
                  style={{
                    position: "sticky",
                    top: 0,
                    zIndex: 20,
                    width: CLIENT_COL_WIDTH,
                    minWidth: CLIENT_COL_WIDTH,
                    maxWidth: CLIENT_COL_WIDTH,
                    background: stagedCount > 0 ? "#FFFBEB" : "#EEF2FF",
                    borderBottom: "2px solid #94A3B8",
                    borderRight: isLastTpl ? "2px solid #94A3B8" : "1px solid #C7D2FE",
                    padding: "8px 10px",
                    textAlign: "left",
                    verticalAlign: "top",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onOpenGlobalDefaults?.(tpl.templateKey)}
                    style={{
                      border: "none",
                      background: "none",
                      padding: 0,
                      color: "#312E81",
                      fontWeight: "700",
                      fontSize: "12px",
                      cursor: onOpenGlobalDefaults ? "pointer" : "default",
                      textAlign: "left",
                      display: "block",
                      maxWidth: "100%",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={`Open ${tpl.clientName} defaults in Global settings`}
                  >
                    {tpl.clientName}
                  </button>
                  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "4px" }}>
                    <span
                      style={{
                        fontSize: "10px",
                        fontWeight: "600",
                        background: "#C7D2FE",
                        color: "#312E81",
                        padding: "1px 5px",
                        borderRadius: "4px",
                      }}
                    >
                      Template
                    </span>
                    {tpl.isSelfServe && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "600",
                          background: "#E0E7FF",
                          color: "#3730A3",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        Self-serve
                      </span>
                    )}
                    {stagedCount > 0 && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "700",
                          background: "#FDE68A",
                          color: "#78350F",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        {stagedCount} staged
                      </span>
                    )}
                  </div>
                </th>
              );
            })}
            {visibleClients.map((client) => {
              const stagedCount = Object.keys(stagedByClient[client.clientId] || {}).length;
              return (
                <th
                  key={client.clientId}
                  style={{
                    position: "sticky",
                    top: 0,
                    zIndex: 20,
                    width: CLIENT_COL_WIDTH,
                    minWidth: CLIENT_COL_WIDTH,
                    maxWidth: CLIENT_COL_WIDTH,
                    background: stagedCount > 0 ? "#FFFBEB" : "#F8FAFC",
                    borderBottom: "2px solid #CBD5E1",
                    borderRight: "1px solid #E2E8F0",
                    padding: "8px 10px",
                    textAlign: "left",
                    verticalAlign: "top",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onOpenClientSetting?.(client.clientName, "main", "")}
                    style={{
                      border: "none",
                      background: "none",
                      padding: 0,
                      color: "#0047AB",
                      fontWeight: "700",
                      fontSize: "12px",
                      cursor: "pointer",
                      textAlign: "left",
                      display: "block",
                      maxWidth: "100%",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={`Open ${client.clientName} settings`}
                  >
                    {client.clientName}
                  </button>
                  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "4px" }}>
                    {client.isSelfServe && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "600",
                          background: "#E0E7FF",
                          color: "#3730A3",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        Self-serve
                      </span>
                    )}
                    {client.isSetupMode && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "600",
                          background: "#FEF3C7",
                          color: "#92400E",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        Setup
                      </span>
                    )}
                    {stagedCount > 0 && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "700",
                          background: "#FDE68A",
                          color: "#78350F",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        {stagedCount} staged
                      </span>
                    )}
                  </div>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {groupedRows.length === 0 ? (
            <tr>
              <td
                colSpan={2 + visibleTemplates.length + visibleClients.length}
                style={{ padding: "36px", textAlign: "center", color: "#64748B" }}
              >
                No settings match the active filters.
              </td>
            </tr>
          ) : (
            groupedRows.map(({ section, fields }) => {
              const isCollapsed = Boolean(collapsedSections[section.id]);
              return (
                <React.Fragment key={section.id}>
                  <tr>
                    <td
                      colSpan={2 + visibleTemplates.length + visibleClients.length}
                      style={{
                        position: "sticky",
                        left: 0,
                        background: "#EFF6FF",
                        borderBottom: "1px solid #BFDBFE",
                        borderTop: "1px solid #BFDBFE",
                        padding: "6px 12px",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => onToggleSection(section.id)}
                        style={{
                          border: "none",
                          background: "none",
                          padding: 0,
                          color: "#1E3A8A",
                          fontWeight: "700",
                          fontSize: "12px",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "8px",
                        }}
                      >
                        <span>{isCollapsed ? "▸" : "▾"}</span>
                        <span>{section.label}</span>
                        <span style={{ color: "#3B82F6", fontWeight: "600", fontSize: "11px" }}>
                          ({fields.length})
                        </span>
                      </button>
                    </td>
                  </tr>
                  {!isCollapsed &&
                    fields.map((field, idx) => {
                      const rowBg = idx % 2 === 0 ? "#FFFFFF" : "#FAFCFF";
                      return (
                        <tr key={field.id}>
                          <td
                            style={{
                              position: "sticky",
                              left: 0,
                              zIndex: 12,
                              width: SETTING_COL_WIDTH,
                              minWidth: SETTING_COL_WIDTH,
                              maxWidth: SETTING_COL_WIDTH,
                              background: rowBg,
                              borderBottom: "1px solid #E2E8F0",
                              borderRight: "1px solid #E2E8F0",
                              padding: "7px 12px",
                              verticalAlign: "middle",
                            }}
                          >
                            <div style={{ fontWeight: "600", color: "#0F172A", lineHeight: "1.3" }}>
                              {field.label}
                            </div>
                            <div
                              style={{
                                fontSize: "10.5px",
                                color: "#64748B",
                                marginTop: "2px",
                                display: "flex",
                                gap: "6px",
                                alignItems: "center",
                                flexWrap: "wrap",
                              }}
                            >
                              <span>{field.group}</span>
                            </div>
                          </td>
                          <td
                            style={{
                              position: "sticky",
                              left: SETTING_COL_WIDTH,
                              zIndex: 11,
                              width: BULK_COL_WIDTH,
                              minWidth: BULK_COL_WIDTH,
                              maxWidth: BULK_COL_WIDTH,
                              background: rowBg,
                              borderBottom: "1px solid #E2E8F0",
                              borderRight: "2px solid #CBD5E1",
                              padding: "7px 10px",
                              verticalAlign: "middle",
                            }}
                          >
                            {renderBulkControl(field)}
                          </td>
                          {visibleTemplates.map((tpl, tplIdx) => {
                            const baseVal = tpl.values?.[field.id] ?? "";
                            const effVal = getEffectiveValue(tpl, field.id);
                            const isStaged =
                              isFleetTemplateEditableField(field) &&
                              String(effVal) !== String(baseVal);
                            const isLastTpl = tplIdx === visibleTemplates.length - 1;
                            const tplBg = isStaged
                              ? "#FEF3C7"
                              : idx % 2 === 0
                                ? "#F8FAFF"
                                : "#F1F5FF";

                            return (
                              <td
                                key={tpl.clientId}
                                style={{
                                  width: CLIENT_COL_WIDTH,
                                  minWidth: CLIENT_COL_WIDTH,
                                  maxWidth: CLIENT_COL_WIDTH,
                                  background: tplBg,
                                  borderBottom: "1px solid #E2E8F0",
                                  borderRight: isLastTpl ? "2px solid #94A3B8" : "1px solid #E0E7FF",
                                  padding: "6px 8px",
                                  verticalAlign: "middle",
                                }}
                              >
                                {renderTemplateCell(tpl, field)}
                              </td>
                            );
                          })}
                          {visibleClients.map((client) => {
                            const baseVal = client.values?.[field.id] ?? "";
                            const effVal = getEffectiveValue(client, field.id);
                            const isStaged =
                              field.kind !== "readonly_link" &&
                              String(effVal) !== String(baseVal);
                            const defVal = getClientDefaultValue(client, field);
                            const differsFromDefault =
                              highlightDefaults &&
                              field.kind !== "readonly_link" &&
                              defVal !== null &&
                              String(effVal) !== String(defVal);

                            return (
                              <td
                                key={client.clientId}
                                style={{
                                  width: CLIENT_COL_WIDTH,
                                  minWidth: CLIENT_COL_WIDTH,
                                  maxWidth: CLIENT_COL_WIDTH,
                                  background: isStaged
                                    ? "#FEF3C7"
                                    : differsFromDefault
                                      ? "#F0F9FF"
                                      : rowBg,
                                  borderBottom: "1px solid #E2E8F0",
                                  borderRight: "1px solid #F1F5F9",
                                  padding: "6px 8px",
                                  verticalAlign: "middle",
                                }}
                              >
                                {renderClientCell(client, field)}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                </React.Fragment>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
