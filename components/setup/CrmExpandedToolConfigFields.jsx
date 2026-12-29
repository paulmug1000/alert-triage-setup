import React from "react";

const INPUT_STYLE = {
  width: "100%",
  maxWidth: "420px",
  padding: "8px 12px",
  borderRadius: "6px",
  border: "1px solid #CBD5E1",
  fontSize: "13px",
  boxSizing: "border-box",
};

const LABEL_STYLE = {
  fontSize: "12px",
  fontWeight: "600",
  color: "#334155",
  display: "block",
  marginBottom: "4px",
};

const HELP_STYLE = {
  margin: "4px 0 0",
  fontSize: "11.5px",
  color: "#64748B",
  lineHeight: "1.45",
};

export default function CrmExpandedToolConfigFields({ settings, updateSettingsField }) {
  const tool = settings?.crm?.toolInUse;

  if (tool === "Attio") {
    return (
      <div>
        <label style={LABEL_STYLE}>Attio list ID or slug (optional)</label>
        <input
          type="text"
          value={settings.crm.attioListId || ""}
          onChange={(e) =>
            updateSettingsField((prev) => ({
              ...prev,
              crm: { ...prev.crm, attioListId: e.target.value },
            }))
          }
          placeholder="Leave blank to sync standard Deals"
          style={INPUT_STYLE}
        />
        <p style={HELP_STYLE}>
          Leave blank to pull the standard Attio Deals object, or enter a custom list ID or slug to sync pipeline entries from that list.
        </p>
      </div>
    );
  }

  if (tool === "Notion") {
    return (
      <div>
        <label style={LABEL_STYLE}>Notion database URL or ID</label>
        <input
          type="text"
          value={settings.crm.notionDatabaseId || ""}
          onChange={(e) =>
            updateSettingsField((prev) => ({
              ...prev,
              crm: { ...prev.crm, notionDatabaseId: e.target.value },
            }))
          }
          placeholder="https://www.notion.so/... or database ID"
          style={INPUT_STYLE}
        />
        <p style={HELP_STYLE}>
          Leave blank if only one Notion database is shared with Pulse. If multiple databases are shared, paste the pipeline database URL or ID here.
        </p>
      </div>
    );
  }

  if (tool === "Airtable") {
    return (
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px" }}>
        <div>
          <label style={LABEL_STYLE}>Airtable base ID or table URL</label>
          <input
            type="text"
            value={settings.crm.airtableBaseId || ""}
            onChange={(e) =>
              updateSettingsField((prev) => ({
                ...prev,
                crm: { ...prev.crm, airtableBaseId: e.target.value },
              }))
            }
            placeholder="app... or https://airtable.com/app.../tbl..."
            style={{ ...INPUT_STYLE, maxWidth: "100%" }}
          />
          <p style={HELP_STYLE}>
            Paste the Airtable base ID (app...) or full table URL. Leave blank to auto-detect when a single base is authorised.
          </p>
        </div>
        <div>
          <label style={LABEL_STYLE}>Airtable table ID or name</label>
          <input
            type="text"
            value={settings.crm.airtableTableId || ""}
            onChange={(e) =>
              updateSettingsField((prev) => ({
                ...prev,
                crm: { ...prev.crm, airtableTableId: e.target.value },
              }))
            }
            placeholder="tbl... or Deals"
            style={{ ...INPUT_STYLE, maxWidth: "100%" }}
          />
          <p style={HELP_STYLE}>
            Optional if a full table URL was pasted above or the base has a single table.
          </p>
        </div>
      </div>
    );
  }

  if (tool === "Asana") {
    return (
      <div>
        <label style={LABEL_STYLE}>Asana project URL or GID</label>
        <input
          type="text"
          value={settings.crm.asanaProjectGid || ""}
          onChange={(e) =>
            updateSettingsField((prev) => ({
              ...prev,
              crm: { ...prev.crm, asanaProjectGid: e.target.value },
            }))
          }
          placeholder="https://app.asana.com/0/1234567890/... or 1234567890"
          style={INPUT_STYLE}
        />
        <p style={HELP_STYLE}>
          Paste the Asana pipeline project URL or numeric project GID. Tasks, sections, dates, and custom fields are synced automatically.
        </p>
      </div>
    );
  }

  const pipelineFieldMap = {
    HubSpot: { key: "hubspotPipelineId", label: "HubSpot pipeline ID (optional)", placeholder: "Leave blank to sync all deal pipelines" },
    Pipedrive: { key: "pipedrivePipelineId", label: "Pipedrive pipeline ID (optional)", placeholder: "Leave blank to sync all pipelines" },
    Close: { key: "closePipelineId", label: "Close pipeline ID (optional)", placeholder: "Leave blank to sync all pipelines" },
    Capsule: { key: "capsulePipelineId", label: "Capsule pipeline ID (optional)", placeholder: "Leave blank to sync all pipelines" },
    Zoho: { key: "zohoPipelineName", label: "Zoho CRM pipeline or layout (optional)", placeholder: "Leave blank to sync all deal pipelines" },
    "Zoho CRM": { key: "zohoPipelineName", label: "Zoho CRM pipeline or layout (optional)", placeholder: "Leave blank to sync all deal pipelines" },
  };
  const pipelineField = pipelineFieldMap[tool];
  if (pipelineField) {
    return (
      <div>
        <label style={LABEL_STYLE}>{pipelineField.label}</label>
        <input
          type="text"
          value={settings.crm[pipelineField.key] || ""}
          onChange={(e) =>
            updateSettingsField((prev) => ({
              ...prev,
              crm: { ...prev.crm, [pipelineField.key]: e.target.value },
            }))
          }
          placeholder={pipelineField.placeholder}
          style={INPUT_STYLE}
        />
        <p style={HELP_STYLE}>
          Leave blank to include every pipeline, or use the Configure button on the Integrations page to pick a specific pipeline from a live dropdown.
        </p>
      </div>
    );
  }

  return null;
}
