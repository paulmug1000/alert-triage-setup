import React, { useState } from "react";
import { toast } from "../utils/toastManager";

export default function PmaPortalVisibilityPill({
  clientId = "",
  clientName = "",
  pageKey = "",
  pageLabel = "",
  isVisibleInPortal = true,
  canManage = false,
  onMadeVisible,
}) {
  const [saving, setSaving] = useState(false);

  if (!canManage || isVisibleInPortal !== false || !clientId || !pageKey) {
    return null;
  }

  const handleMakeVisible = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_portal_page_visibility",
          clientId,
          clientName,
          pageKey,
          visible: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || `Failed to make ${pageLabel} visible in Pulse.`);
      }
      onMadeVisible?.();
      toast.success(`${pageLabel} is now visible in Pulse`, { id: `pma-vis-${pageKey}`, duration: 4000 });
    } catch (err) {
      toast.error(err.message || `Failed to update ${pageLabel} visibility.`, { id: `pma-vis-${pageKey}` });
    } finally {
      setSaving(false);
    }
  };

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "8px",
        padding: "3px 4px 3px 10px",
        borderRadius: "999px",
        background: "#fff7ed",
        border: "1px solid #fdba74",
        color: "#c2410c",
        fontSize: "var(--pma-text-sm, 12px)",
        fontWeight: 600,
        whiteSpace: "nowrap",
      }}
    >
      <span>Not visible in Pulse</span>
      <button
        type="button"
        disabled={saving}
        onClick={handleMakeVisible}
        style={{
          padding: "2px 9px",
          borderRadius: "999px",
          border: "1px solid #ea580c",
          background: "#ea580c",
          color: "#ffffff",
          fontSize: "var(--pma-text-xs, 11.5px)",
          fontWeight: 700,
          cursor: saving ? "not-allowed" : "pointer",
          opacity: saving ? 0.7 : 1,
          whiteSpace: "nowrap",
        }}
      >
        {saving ? "Updating..." : "Make visible"}
      </button>
    </span>
  );
}
