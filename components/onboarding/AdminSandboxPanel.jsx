import React, { useState, useCallback, useEffect } from "react";
import Link from "next/link";

export default function AdminSandboxPanel({ isAdmin = false }) {
  const [workspaces, setWorkspaces] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState("");

  const loadWorkspaces = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list_test_workspaces" }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not load self-serve workspaces.");
      }
      setWorkspaces(Array.isArray(data.workspaces) ? data.workspaces : []);
    } catch (err) {
      setError(err?.message || "Could not load self-serve workspaces.");
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) {
      loadWorkspaces();
    }
  }, [isAdmin, loadWorkspaces]);

  if (!isAdmin) return null;

  const handleLaunchPersona = async () => {
    setBusy("persona");
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "launch_test_persona" }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not launch sandbox test persona.");
      }
      window.open(data.redirectTo || "/signup?step=workspace", "_blank", "noopener,noreferrer");
      setNotice(`Launched isolated test persona (${data.personaEmail}) in a new tab. Note: creating the persona workspace switches the active session in this browser profile.`);
    } catch (err) {
      setError(err?.message || "Could not launch sandbox test persona.");
    } finally {
      setBusy("");
    }
  };

  const handleDeleteWorkspace = async (clientId) => {
    setBusy(`del:${clientId}`);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset_test_workspace", clientId }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not delete test workspace.");
      }
      setConfirmDeleteId("");
      setNotice("Test workspace removed.");
      await loadWorkspaces();
    } catch (err) {
      setError(err?.message || "Could not delete test workspace.");
    } finally {
      setBusy("");
    }
  };

  return (
    <div
      style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
        marginBottom: "18px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "12px" }}>
        <div>
          <h2 style={{ margin: "0 0 4px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
            Self-serve onboarding sandbox
          </h2>
          <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b" }}>
            Test the hidden <code>/signup</code> flow and Tier 1 / Tier 2 onboarding with simulated UK accounting and CRM datasets.
          </p>
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ fontSize: "11.5px", color: "#64748b", width: "100%", textAlign: "right" }}>
            Launching a test persona switches the active session in this browser profile when the workspace is created.
          </span>
          <Link
            href="/signup"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              padding: "7px 12px",
              fontSize: "12px",
              fontWeight: 600,
              color: "#1e293b",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              textDecoration: "none",
            }}
          >
            Open hidden /signup page
          </Link>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={handleLaunchPersona}
            style={{
              padding: "7px 13px",
              fontSize: "12px",
              fontWeight: 600,
              color: "#ffffff",
              background: "#1d4ed8",
              border: "1px solid #1d4ed8",
              borderRadius: "8px",
              cursor: busy ? "not-allowed" : "pointer",
            }}
          >
            {busy === "persona" ? "Launching..." : "Launch isolated test persona"}
          </button>
          <button
            type="button"
            disabled={loading || Boolean(busy)}
            onClick={loadWorkspaces}
            style={{
              padding: "7px 12px",
              fontSize: "12px",
              fontWeight: 600,
              color: "#1e293b",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              cursor: "pointer",
            }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      {error && (
        <div style={{ marginBottom: "10px", padding: "8px 10px", borderRadius: "7px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12px" }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ marginBottom: "10px", padding: "8px 10px", borderRadius: "7px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: "12px" }}>
          {notice}
        </div>
      )}

      {workspaces.length === 0 ? (
        <div style={{ fontSize: "12.5px", color: "#64748b" }}>
          {loading ? "Loading self-serve workspaces..." : "No self-serve or sandbox test workspaces created yet."}
        </div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                <th style={{ padding: "8px 10px" }}>Workspace</th>
                <th style={{ padding: "8px 10px" }}>Mode</th>
                <th style={{ padding: "8px 10px" }}>Status</th>
                <th style={{ padding: "8px 10px" }}>Accounting</th>
                <th style={{ padding: "8px 10px" }}>CRM</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {workspaces.map((ws) => (
                <tr key={ws.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                  <td style={{ padding: "8px 10px", fontWeight: 600, color: "#0f172a" }}>{ws.clientName}</td>
                  <td style={{ padding: "8px 10px", color: "#334155" }}>
                    {ws.isSandboxTest ? "Sandbox test" : "Self-serve"}
                  </td>
                  <td style={{ padding: "8px 10px", color: ws.pulseLive ? "#065f46" : "#92400e", fontWeight: 600 }}>
                    {ws.pulseLive ? "Live" : "In setup"}
                  </td>
                  <td style={{ padding: "8px 10px", color: "#334155" }}>{ws.accountingTool}</td>
                  <td style={{ padding: "8px 10px", color: "#334155" }}>{ws.crmTool}</td>
                  <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                    <Link
                      href={`/pulse/onboarding?client=${encodeURIComponent(ws.clientName)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: "#1d4ed8", fontWeight: 600, textDecoration: "none", marginRight: "10px", fontSize: "12px" }}
                    >
                      Open wizard
                    </Link>
                    <Link
                      href={`/pulse?client=${encodeURIComponent(ws.clientName)}${ws.pulseLive ? "" : "&preview=setup"}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: "#334155", fontWeight: 600, textDecoration: "none", marginRight: "10px", fontSize: "12px" }}
                    >
                      Open Pulse
                    </Link>
                    {ws.isSandboxTest === true ? (
                      confirmDeleteId === ws.id ? (
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() => handleDeleteWorkspace(ws.id)}
                          style={{ padding: "4px 8px", fontSize: "11.5px", fontWeight: 600, color: "#fff", background: "#b91c1c", border: "1px solid #b91c1c", borderRadius: "6px", cursor: "pointer" }}
                        >
                          {busy === `del:${ws.id}` ? "Deleting..." : "Confirm delete"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(ws.id)}
                          style={{ padding: "4px 8px", fontSize: "11.5px", fontWeight: 600, color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", cursor: "pointer" }}
                        >
                          Delete test workspace
                        </button>
                      )
                    ) : (
                      <span style={{ fontSize: "11.5px", color: "#64748b", fontWeight: 500 }}>
                        Protected live workspace
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
