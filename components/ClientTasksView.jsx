import React, { useState, useEffect } from "react";
import BtbTasksWorkspace from "./BtbTasksWorkspace";

const CLIENT_TASK_APPS = [
  {
    key: "beyond-the-blueprint",
    clientName: "Beyond the Blueprint",
    title: "Beyond the Blueprint",
    description:
      "Guided monthly close for Delivered, DashNos, Number, and BD fees tabs, Xero draft win-fee accrual bills, win fee payment tracking, month-end potential invoices summary, and active conversations sync.",
    badge: "Monthly close & reporting",
  },
];

function normalizeClientTaskKey(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "btb" || s === "beyond-the-blueprint" || s === "beyond the blueprint") {
    return "beyond-the-blueprint";
  }
  return "";
}

export default function ClientTasksView({
  isAdmin = false,
  user = null,
  managedClient = null,
  initialClientKey = "",
  onSelectClientKey,
}) {
  const [selectedAppKey, setSelectedAppKey] = useState(() =>
    normalizeClientTaskKey(initialClientKey || managedClient?.clientName || "")
  );

  useEffect(() => {
    const fromManaged = normalizeClientTaskKey(managedClient?.clientName || "");
    if (fromManaged) {
      setSelectedAppKey(fromManaged);
    }
  }, [managedClient?.clientName]);

  if (!isAdmin) return null;

  const handleOpenApp = (app) => {
    setSelectedAppKey(app.key);
    onSelectClientKey?.(app.clientName);
  };

  const handleBack = () => {
    setSelectedAppKey("");
    onSelectClientKey?.("");
  };

  if (selectedAppKey === "beyond-the-blueprint") {
    return <BtbTasksWorkspace user={user} onBack={handleBack} />;
  }

  return (
    <div className="pma-page-container">
      <div style={{ marginBottom: "20px" }}>
        <h1 style={{ margin: "0 0 6px 0", fontSize: "22px", fontWeight: 700, color: "#0f172a" }}>
          Client-specific tasks
        </h1>
        <p style={{ margin: 0, fontSize: "14px", color: "#475569", maxWidth: "760px", lineHeight: 1.5 }}>
          Admin-only workflows tailored to individual clients&apos; custom spreadsheets, partner reporting, and Xero routines.
        </p>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
          gap: "16px",
        }}
      >
        {CLIENT_TASK_APPS.map((app) => (
          <button
            key={app.key}
            type="button"
            onClick={() => handleOpenApp(app)}
            className="triage-client-card"
            style={{
              textAlign: "left",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "10px",
              padding: "18px 20px",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              boxShadow: "0 1px 3px rgba(15, 23, 42, 0.06)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
              <span style={{ fontSize: "16px", fontWeight: 700, color: "#0047AB" }}>{app.title}</span>
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "3px 9px",
                  borderRadius: "999px",
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  border: "1px solid #bfdbfe",
                  whiteSpace: "nowrap",
                }}
              >
                {app.badge}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: "13px", color: "#475569", lineHeight: 1.5 }}>{app.description}</p>
            <div style={{ marginTop: "4px", fontSize: "12.5px", fontWeight: 600, color: "#0047AB" }}>
              Open workflow →
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
