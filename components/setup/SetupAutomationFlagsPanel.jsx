import React, { useEffect, useState } from "react";
import Spinner from "../Spinner";
import AutomationSettingsPanel from "../AutomationSettingsPanel";
import { toast, dismissToast } from "../../utils/toastManager";

export default function SetupAutomationFlagsPanel({
  clientId = "",
  clientName,
  isAdmin = false,
  refreshKey = 0,
  onSaved,
}) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [automation, setAutomation] = useState(null);
  const [crmContext, setCrmContext] = useState({});

  useEffect(() => {
    if (!isAdmin || (!clientName && !clientId)) return;
    let active = true;
    setLoading(true);
    setLoadError("");

    const qs = new URLSearchParams({
      clientName,
      ...(clientId ? { clientId } : {}),
      bypassCache: "true",
    });

    fetch(`/api/client-settings?${qs.toString()}`)
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        if (data.success && data.settings?.automation) {
          setAutomation(data.settings.automation);
          setCrmContext({
            accountingTool: data.settings.accounting?.toolInUse || "None",
            crmDrives: data.settings.crm?.crmDrives || "",
            crmTool: data.settings.crm?.toolInUse || "",
            isJobCosting: data.settings.jobs?.jobCostingStyle === "JobCosting",
            invoiceMethod: data.settings.customisation?.invoiceMethod || "Lines",
            directCostsMode: data.settings.customisation?.directCostsMode || "Contractors",
            revenueFocus: data.settings.customisation?.revenueFocus || "Revenue",
            crmFieldMappings: data.settings.crm?.fieldMappings || null,
            productLineMappings: data.settings.jobs?.productLineMappings || null,
            leadSourceMappings: data.settings.jobs?.leadSourceMappings || null,
            availableCrmHeaders: data.settings.crm?.availableCrmHeaders || null,
          });
        } else {
          throw new Error(data.error || "Failed to load automation settings.");
        }
      })
      .catch((err) => {
        if (active) {
          setLoadError(err.message || "Failed to load automation settings.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [clientId, clientName, isAdmin, refreshKey]);

  if (!isAdmin) {
    return (
      <div style={{ padding: "14px 16px", borderRadius: "10px", background: "#F8FAFC", border: "1px solid #E2E8F0", fontSize: "12px", color: "#475569" }}>
        Administrator privileges are required to view and modify automation presets and sync rules.
      </div>
    );
  }

  const handleSave = async () => {
    if (!automation || (!clientName && !clientId)) return;
    setSaving(true);
    dismissToast("setup-automation-flags");
    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(clientId ? { clientId } : {}),
          clientName,
          settings: { automation },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save automation settings.");
      }
      toast.success("Automation presets and sync rules saved successfully.", { id: "setup-automation-flags" });
      onSaved?.();
    } catch (err) {
      toast.error(err.message || "Failed to save automation settings.", { id: "setup-automation-flags" });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div style={{ padding: "24px", borderRadius: "10px", background: "#FFFFFF", border: "1px solid #E2E8F0", textAlign: "center" }}>
        <Spinner size={24} color="#023f98" />
        <p style={{ marginTop: "8px", fontSize: "12px", color: "#64748B" }}>
          Loading automation presets and sync rules...
        </p>
      </div>
    );
  }

  return (
    <div style={{ padding: "16px", borderRadius: "10px", background: "#FFFFFF", border: "1px solid #E2E8F0" }}>
      {loadError && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: "8px",
            marginBottom: "14px",
            fontSize: "13px",
            fontWeight: "500",
            background: "#FEF2F2",
            border: "1px solid #FECACA",
            color: "#991B1B",
          }}
        >
          {loadError}
        </div>
      )}

      {automation && (
        <>
          <AutomationSettingsPanel
            automation={automation}
            onUpdateAutomation={(updater) => setAutomation((prev) => updater(prev || {}))}
            isAdmin={isAdmin}
            showCellRefs={isAdmin}
            showHeader
            isSetupMode
            accountingTool={crmContext.accountingTool || "None"}
            crmDrives={crmContext.crmDrives || ""}
            crmTool={crmContext.crmTool || ""}
            isJobCosting={Boolean(crmContext.isJobCosting)}
            invoiceMethod={crmContext.invoiceMethod || "Lines"}
            directCostsMode={crmContext.directCostsMode || "Contractors"}
            revenueFocus={crmContext.revenueFocus || "Revenue"}
            crmFieldMappings={crmContext.crmFieldMappings || null}
            productLineMappings={crmContext.productLineMappings || null}
            leadSourceMappings={crmContext.leadSourceMappings || null}
            availableCrmHeaders={crmContext.availableCrmHeaders || null}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "14px", paddingTop: "12px", borderTop: "1px solid #E2E8F0" }}>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              style={{
                padding: "8px 18px",
                borderRadius: "6px",
                border: "none",
                background: "#023f98",
                color: "#FFFFFF",
                fontWeight: "700",
                fontSize: "13px",
                cursor: saving ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving && <Spinner size={14} color="#FFFFFF" />}
              <span>{saving ? "Saving automation settings..." : "Save automation settings"}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
