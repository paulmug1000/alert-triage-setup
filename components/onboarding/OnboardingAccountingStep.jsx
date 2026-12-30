import React, { useState, useEffect, useCallback, useRef } from "react";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { navigateToIntegrationConnect } from "../../utils/capacitorBridge";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

const SANDBOX_PRESET_OPTIONS = [
  { id: "clean_uk_agency", label: "Clean UK agency", desc: "GBP, accrual VAT, 12 months history, retainers, team, and contractors." },
  { id: "multi_org_xero", label: "Multi-organisation Xero", desc: "Tests the inline organisation picker before ingestion runs." },
  { id: "vague_coa", label: "Vague chart of accounts", desc: "Triggers the fallback revenue account selector." },
  { id: "flat_rate_vat", label: "Flat rate VAT scheme", desc: "Tests the friendly unsupported VAT scheme blocker." },
  { id: "usd_currency", label: "Non-GBP (USD) company", desc: "Tests the early access UK/GBP currency blocker." },
];

const ACCOUNTING_PROVIDERS = [
  { name: "Xero", label: "Xero", subtitle: "Read-only historical P&L, invoices, and bills." },
  { name: "QuickBooks", label: "QuickBooks Online", subtitle: "Read-only historical P&L, invoices, and bills." },
  { name: "FreeAgent", label: "FreeAgent", subtitle: "Read-only historical P&L, invoices, and bills." },
  { name: "Sage", label: "Sage Accounting", subtitle: "Read-only historical P&L, invoices, and bills." },
];

const CHECKPOINT_LABELS = [
  { key: "preflight", label: "Checking organisation settings, financial year, and VAT basis" },
  { key: "coa_and_categories", label: "Mapping revenue, staff, director, and contractor categories" },
  { key: "historical_pl_and_invoices", label: "Downloading historical P&L and invoices" },
  { key: "team_contractors_and_budget", label: "Building team costs, overheads, and contractor forecast" },
];

function StatusIcon({ state }) {
  if (state === "done") {
    return (
      <span style={{ width: "20px", height: "20px", borderRadius: "999px", background: "#10b981", color: "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </span>
    );
  }
  if (state === "running") {
    return (
      <span style={{ width: "20px", height: "20px", borderRadius: "999px", border: "2px solid #bfdbfe", borderTopColor: "#0047AB", display: "inline-block", animation: "pulseOnboardSpin 0.8s linear infinite", flexShrink: 0 }} />
    );
  }
  if (state === "blocked") {
    return (
      <span style={{ width: "20px", height: "20px", borderRadius: "999px", background: "#f59e0b", color: "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: "12px", fontWeight: 700, flexShrink: 0 }}>
        !
      </span>
    );
  }
  return (
    <span style={{ width: "20px", height: "20px", borderRadius: "999px", border: "2px solid #cbd5e1", display: "inline-block", flexShrink: 0 }} />
  );
}

export default function OnboardingAccountingStep({
  state,
  oauthReturnEvent = null,
  onStateChanged,
  onContinueToCrm,
}) {
  const clientId = state?.clientId || "";
  const clientName = state?.clientName || "";
  const isSandboxTest = Boolean(state?.isSandboxTest);
  const accRun = state?.runs?.accounting_backfill || null;
  const [sandboxModalTool, setSandboxModalTool] = useState("");
  const mobileViewport = useMobileVisualViewport(Boolean(sandboxModalTool));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedPreset, setSelectedPreset] = useState("clean_uk_agency");

  // Multi-org picker state (Xero and Sage)
  const [orgItems, setOrgItems] = useState([]);
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [loadingOrgs, setLoadingOrgs] = useState(false);
  const [needsOrgPick, setNeedsOrgPick] = useState(Boolean(state?.accountingTenantSelectionRequired));
  const orgTool =
    oauthReturnEvent?.tool === "sage" || String(state?.accountingTool || "").toLowerCase() === "sage"
      ? "sage"
      : "xero";
  const orgToolLabel = orgTool === "sage" ? "Sage" : "Xero";

  // Manual revenue fallback picker
  const [selectedRevAccounts, setSelectedRevAccounts] = useState([]);

  // Invite bookkeeper panel
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteNotice, setInviteNotice] = useState("");
  const [sandboxAcceptUrl, setSandboxAcceptUrl] = useState("");

  const autoRunTriggeredRef = useRef(false);

  useModalEscape(Boolean(sandboxModalTool), () => setSandboxModalTool(""));

  const runAccountingBackfill = useCallback(
    async ({ sandboxPreset = "", manualRevenueAccounts = [] } = {}) => {
      autoRunTriggeredRef.current = true;
      setBusy(true);
      setError("");
      try {
        const res = await fetch("/api/onboarding/accounting-run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            ...(sandboxPreset ? { sandboxPreset } : {}),
            ...(manualRevenueAccounts.length > 0 ? { manualRevenueAccounts } : {}),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Could not run accounting setup.");
        }
        await onStateChanged?.();
      } catch (err) {
        setError(sanitizeSpreadsheetTerms(err?.message || "Could not run accounting setup."));
      } finally {
        setBusy(false);
      }
    },
    [clientId, onStateChanged]
  );

  const loadOrgOptions = useCallback(async (toolOverride) => {
    const activeTool = toolOverride || orgTool;
    setLoadingOrgs(true);
    try {
      const res = await fetch(`/api/onboarding/select-org?clientId=${encodeURIComponent(clientId)}&tool=${encodeURIComponent(activeTool)}`);
      const data = await res.json();
      if (res.ok && data?.success && Array.isArray(data.items) && data.items.length > 0) {
        setOrgItems(data.items);
        setSelectedOrgId((prev) => prev || data.items[0].id);
        setNeedsOrgPick(true);
      } else {
        setOrgItems([]);
        setNeedsOrgPick(false);
        setError(sanitizeSpreadsheetTerms(data?.error || `No organisations were returned from ${activeTool === "sage" ? "Sage" : "Xero"}. Please reconnect or choose another provider.`));
      }
    } catch {
      setOrgItems([]);
      setNeedsOrgPick(false);
      setError(`Could not load ${activeTool === "sage" ? "Sage" : "Xero"} organisations. Please try again.`);
    } finally {
      setLoadingOrgs(false);
    }
  }, [clientId, orgTool]);

  // Load org options if tenant selection is required or OAuth returned tenant_selection_required
  useEffect(() => {
    if (state?.accountingTenantSelectionRequired || oauthReturnEvent?.status === "tenant_selection_required") {
      setNeedsOrgPick(true);
      loadOrgOptions(orgTool);
    }
  }, [state?.accountingTenantSelectionRequired, oauthReturnEvent?.status, orgTool, loadOrgOptions]);

  // Surface OAuth cancel / error feedback clearly
  useEffect(() => {
    if (!oauthReturnEvent) return;
    if (oauthReturnEvent.status === "denied") {
      setError("Authorisation was cancelled. Select your accounting software whenever you are ready.");
    } else if (oauthReturnEvent.status === "error") {
      setError(
        sanitizeSpreadsheetTerms(oauthReturnEvent.message || "Could not complete accounting connection. Please try again.")
      );
    }
  }, [oauthReturnEvent]);

  // Auto-trigger live accounting ingestion when returning from OAuth success
  useEffect(() => {
    if (
      !isSandboxTest &&
      state?.accountingConnected &&
      !state?.accountingTenantSelectionRequired &&
      !accRun &&
      !autoRunTriggeredRef.current &&
      (oauthReturnEvent?.status === "success" || state?.accountingTool !== "None")
    ) {
      autoRunTriggeredRef.current = true;
      runAccountingBackfill();
    }
  }, [
    isSandboxTest,
    state?.accountingConnected,
    state?.accountingTenantSelectionRequired,
    state?.accountingTool,
    accRun,
    oauthReturnEvent,
    runAccountingBackfill,
  ]);

  // Poll with chained non-overlapping timeouts while accounting backfill is running
  useEffect(() => {
    if (accRun?.status !== "running") return undefined;
    let cancelled = false;
    let timerId = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(async () => {
        if (cancelled) return;
        if (typeof document === "undefined" || !document.hidden) {
          try {
            await onStateChanged?.();
          } catch { }
        }
        scheduleNext();
      }, 2500);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
    };
  }, [accRun?.status, onStateChanged]);

  const handleSelectTool = async (toolLabel) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const toolKey = toolLabel.toLowerCase();
    try {
      const res = await fetch("/api/onboarding/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, accountingTool: toolLabel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setError(sanitizeSpreadsheetTerms(data?.error || "Could not save your accounting software selection. Please try again."));
        setBusy(false);
        return;
      }
    } catch {
      setError("Could not save your accounting software selection. Please try again.");
      setBusy(false);
      return;
    }

    if (isSandboxTest) {
      setBusy(false);
      setSandboxModalTool(toolLabel);
      return;
    }

    const redirectBack = `/pulse/onboarding?client=${encodeURIComponent(clientName)}`;
    const qs = new URLSearchParams({
      clientId,
      clientName,
      clientKey: clientName,
      mode: "dedicated",
      redirectBack,
    });
    try {
      await navigateToIntegrationConnect(`/api/integrations/${encodeURIComponent(toolKey)}/connect?${qs.toString()}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSandboxAccounting = async () => {
    setBusy(true);
    setError("");
    try {
      const simRes = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "simulate_accounting_connect",
          clientId,
          preset: selectedPreset,
        }),
      });
      const simData = await simRes.json();
      if (!simRes.ok || !simData?.success) {
        throw new Error(simData?.error || "Could not simulate accounting connection.");
      }
      setSandboxModalTool("");
      if (simData.multiOrgRequired) {
        const items = (simData.availableTenants || []).map((t) => ({ id: t.tenantId, name: t.tenantName }));
        setOrgItems(items);
        setSelectedOrgId(items[0]?.id || "");
        setNeedsOrgPick(true);
        await onStateChanged?.();
        return;
      }
      await runAccountingBackfill({ sandboxPreset: selectedPreset });
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not simulate accounting connection."));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmOrg = async () => {
    if (!selectedOrgId) return;
    setBusy(true);
    setError("");
    try {
      const matched = orgItems.find((o) => o.id === selectedOrgId);
      const res = await fetch("/api/onboarding/select-org", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          tool: orgTool,
          ...(orgTool === "sage"
            ? { businessId: selectedOrgId, companyName: matched?.name || "" }
            : { tenantId: selectedOrgId, tenantName: matched?.name || "" }),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not confirm organisation.");
      }
      setNeedsOrgPick(false);
      await runAccountingBackfill({ sandboxPreset: isSandboxTest ? selectedPreset : "" });
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not confirm organisation."));
    } finally {
      setBusy(false);
    }
  };

  const handleSendInvite = async (e) => {
    e.preventDefault();
    setInviteBusy(true);
    setInviteNotice("");
    setSandboxAcceptUrl("");
    setError("");
    try {
      const res = await fetch("/api/onboarding/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          invitedEmail: inviteEmail.trim(),
          invitedName: inviteName.trim(),
          scope: "connect_accounting",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not send invitation.");
      }
      setInviteNotice(
        data.emailSent
          ? `Invitation sent to ${inviteEmail.trim()}.`
          : `Invitation created for ${inviteEmail.trim()}.`
      );
      if (data.sandboxAcceptUrl) setSandboxAcceptUrl(data.sandboxAcceptUrl);
      setInviteEmail("");
      setInviteName("");
      await onStateChanged?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not send invitation."));
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId) => {
    setError("");
    try {
      const res = await fetch("/api/onboarding/invite", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, inviteId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setError(sanitizeSpreadsheetTerms(data?.error || "Could not revoke invitation."));
        return;
      }
      await onStateChanged?.();
    } catch {
      setError("Could not revoke invitation.");
    }
  };

  const checkpoints = accRun?.checkpoints_json && typeof accRun.checkpoints_json === "object" ? accRun.checkpoints_json : {};
  const summary = accRun?.summary_json && typeof accRun.summary_json === "object" ? accRun.summary_json : {};
  const candidateAccountNames = Array.from(
    new Set(
      (Array.isArray(summary.candidateAccounts) ? summary.candidateAccounts : [])
        .map((acct) => (typeof acct === "string" ? acct : String(acct?.name || acct?.Name || "")).trim())
        .filter(Boolean)
    )
  );
  const accInvites = (state?.invites || []).filter((i) => i.scope === "connect_accounting" || i.scope === "full_setup");
  const isCompleted = accRun?.status === "completed";
  const isRunning = accRun?.status === "running" || (busy && !sandboxModalTool && !needsOrgPick);
  const isActionRequired = accRun?.status === "action_required";
  const isFailed = accRun?.status === "failed";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <style>{`@keyframes pulseOnboardSpin { to { transform: rotate(360deg); } }`}</style>

      <div
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "14px",
          padding: "24px",
          boxShadow: "0 4px 18px rgba(15, 23, 42, 0.04)",
        }}
      >
        <h1 style={{ margin: "0 0 6px 0", fontSize: "21px", fontWeight: 700, color: "#0f172a" }}>
          Connect your accounting software
        </h1>
        <p style={{ margin: "0 0 20px 0", fontSize: "13.5px", lineHeight: 1.55, color: "#475569" }}>
          Pulse securely imports your historical P&amp;L, invoices, team costs, and contractor bills to build your live forecast automatically. We do not pull bank balances or build a cashflow forecast in this edition.
        </p>

        {error && (
          <div role="alert" style={{ marginBottom: "16px", padding: "10px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12.5px" }}>
            {error}
          </div>
        )}

        {/* Multi-organisation picker (Xero and Sage) */}
        {needsOrgPick && loadingOrgs && orgItems.length === 0 && (
          <div style={{ marginBottom: "20px", padding: "16px", borderRadius: "10px", background: "#eff6ff", border: "1px solid #bfdbfe", fontSize: "13px", color: "#1e40af" }}>
            Loading available {orgToolLabel} organisations...
          </div>
        )}
        {needsOrgPick && orgItems.length > 0 && (
          <div style={{ marginBottom: "20px", padding: "16px", borderRadius: "10px", background: "#eff6ff", border: "1px solid #bfdbfe" }}>
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e3a8a", marginBottom: "4px" }}>
              Select your {orgToolLabel} organisation
            </div>
            <p style={{ margin: "0 0 12px 0", fontSize: "12.5px", color: "#1e40af" }}>
              Your {orgToolLabel} login has access to multiple organisations. Choose the one for <strong>{clientName}</strong>.
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
              {orgItems.map((org) => (
                <label
                  key={org.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    padding: "9px 12px",
                    borderRadius: "8px",
                    background: "#ffffff",
                    border: selectedOrgId === org.id ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                    cursor: "pointer",
                    fontSize: "13px",
                    fontWeight: 500,
                  }}
                >
                  <input
                    type="radio"
                    name={`${orgTool}-org`}
                    checked={selectedOrgId === org.id}
                    onChange={() => setSelectedOrgId(org.id)}
                  />
                  <span>{org.name}</span>
                </label>
              ))}
            </div>
            <button
              type="button"
              disabled={busy || !selectedOrgId}
              onClick={handleConfirmOrg}
              style={{
                padding: "9px 16px",
                borderRadius: "8px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "13px",
                fontWeight: 600,
                cursor: busy ? "not-allowed" : "pointer",
              }}
            >
              {busy ? "Confirming..." : "Confirm organisation and import"}
            </button>
          </div>
        )}

        {/* Provider selection cards */}
        {!isCompleted && !isRunning && !needsOrgPick && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px" }}>
            {ACCOUNTING_PROVIDERS.map((provider) => (
              <div
                key={provider.name}
                style={{
                  border: "1px solid #cbd5e1",
                  borderRadius: "10px",
                  padding: "18px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  gap: "14px",
                  background: "#f8fafc",
                }}
              >
                <div>
                  <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a", marginBottom: "4px" }}>
                    {provider.label || provider.name}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", lineHeight: 1.45 }}>
                    {provider.subtitle}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleSelectTool(provider.name)}
                  style={{
                    padding: "9px 14px",
                    borderRadius: "8px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                >
                  {isSandboxTest ? `Simulate ${provider.name}` : `Connect ${provider.name}`}
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Live / sandbox ingestion progress */}
        {(isRunning || isCompleted || isActionRequired || isFailed) && (
          <div style={{ marginTop: !isCompleted && !isRunning && !needsOrgPick ? "20px" : 0, padding: "16px", borderRadius: "10px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", marginBottom: "12px" }}>
              {isCompleted
                ? "Accounting import complete"
                : isActionRequired
                  ? accRun?.current_stage || "Action needed"
                  : isFailed
                    ? "Import paused"
                    : accRun?.current_stage || "Importing your accounting data..."}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {CHECKPOINT_LABELS.map((item, idx) => {
                const done = Boolean(checkpoints[item.key]);
                const prevDone = idx === 0 || Boolean(checkpoints[CHECKPOINT_LABELS[idx - 1].key]);
                const st = done
                  ? "done"
                  : isActionRequired && prevDone && !done
                    ? "blocked"
                    : isRunning && prevDone
                      ? "running"
                      : "pending";
                return (
                  <div key={item.key} style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: done ? "#065f46" : "#334155" }}>
                    <StatusIcon state={st} />
                    <span>{item.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Action required: unsupported VAT / currency */}
        {isActionRequired &&
          (accRun?.error_code === "UNSUPPORTED_FLAT_RATE_VAT" || accRun?.error_code === "UNSUPPORTED_CURRENCY") && (
            <div style={{ marginTop: "16px", padding: "14px 16px", borderRadius: "10px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "13px", lineHeight: 1.5 }}>
              <div style={{ fontWeight: 700, marginBottom: "4px" }}>Compatibility check</div>
              <div>{accRun?.error_message_safe}</div>
            </div>
          )}

        {/* Action required: vague chart of accounts fallback */}
        {isActionRequired && accRun?.error_code === "REVENUE_CATEGORY_REQUIRED" && (
          <div style={{ marginTop: "16px", padding: "16px", borderRadius: "10px", background: "#fffbeb", border: "1px solid #fde68a" }}>
            <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#92400e", marginBottom: "6px" }}>
              Confirm your sales revenue accounts
            </div>
            <p style={{ margin: "0 0 12px 0", fontSize: "12.5px", color: "#78350f" }}>
              {accRun?.error_message_safe}
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "8px", marginBottom: "14px", maxHeight: "220px", overflowY: "auto" }}>
              {candidateAccountNames.map((name) => {
                const checked = selectedRevAccounts.includes(name);
                return (
                  <label
                    key={name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      padding: "7px 10px",
                      borderRadius: "7px",
                      background: "#ffffff",
                      border: checked ? "1.5px solid #0047AB" : "1px solid #e2e8f0",
                      fontSize: "12.5px",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedRevAccounts((prev) =>
                          prev.includes(name) ? prev.filter((v) => v !== name) : [...prev, name]
                        )
                      }
                    />
                    <span>{name}</span>
                  </label>
                );
              })}
            </div>
            <button
              type="button"
              disabled={busy || selectedRevAccounts.length === 0}
              onClick={() =>
                runAccountingBackfill({
                  sandboxPreset: isSandboxTest ? selectedPreset : "",
                  manualRevenueAccounts: selectedRevAccounts,
                })
              }
              style={{
                padding: "9px 16px",
                borderRadius: "8px",
                border: "none",
                background: selectedRevAccounts.length === 0 ? "#cbd5e1" : "#0047AB",
                color: "#ffffff",
                fontSize: "13px",
                fontWeight: 600,
                cursor: busy || selectedRevAccounts.length === 0 ? "not-allowed" : "pointer",
              }}
            >
              {busy ? "Continuing..." : "Confirm revenue accounts and continue"}
            </button>
          </div>
        )}

        {/* Retry button on failed runs */}
        {isFailed && (
          <div style={{ marginTop: "14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap", padding: "12px 14px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca" }}>
            <span style={{ fontSize: "12.5px", color: "#b91c1c" }}>
              {accRun?.error_message_safe || "We encountered an issue while importing your data."}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => runAccountingBackfill({ sandboxPreset: isSandboxTest ? selectedPreset : "" })}
              style={{
                padding: "7px 14px",
                borderRadius: "7px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Retry import
            </button>
          </div>
        )}

        {/* Completion summary */}
        {isCompleted && (
          <div style={{ marginTop: "18px", display: "flex", flexDirection: "column", gap: "14px" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
              <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11.5px", color: "#64748b" }}>Financial year start</div>
                <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {summary.fyStartDate || "Auto-detected"}
                </div>
              </div>
              <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11.5px", color: "#64748b" }}>Retainers / projects</div>
                <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {summary.retainersCount ?? 0} retainers · {summary.recentProjectsCount ?? 0} projects
                </div>
              </div>
              <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11.5px", color: "#64748b" }}>Team detected</div>
                <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {summary.detectedEmployeesCount ?? 0} staff members
                </div>
              </div>
              <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: "11.5px", color: "#64748b" }}>VAT basis</div>
                <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {summary.vatScheme || "Accrual"} ({summary.primaryCurrency || "GBP"})
                </div>
              </div>
            </div>

            <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#eff6ff", border: "1px solid #bfdbfe", fontSize: "12.5px", color: "#1e3a8a", lineHeight: 1.5 }}>
              Pulse applied sensible UK agency defaults: gross revenue with contractors, non-director staff at 100% delivery, and director costs kept outside cost of sales.
              {Array.isArray(summary.contractorAccounts) && summary.contractorAccounts.length > 0 && (
                <span> Auto-detected contractor accounts: <strong>{summary.contractorAccounts.join(", ")}</strong>.</span>
              )}{" "}
              You can refine any of these inside Pulse after launch.
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={onContinueToCrm}
                style={{
                  padding: "11px 22px",
                  borderRadius: "8px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "13.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Continue to CRM setup
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Invite bookkeeper or colleague */}
      <div
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "12px",
          padding: "16px 20px",
        }}
      >
        <button
          type="button"
          onClick={() => setInviteOpen((v) => !v)}
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "transparent",
            border: "none",
            padding: 0,
            fontSize: "13px",
            fontWeight: 600,
            color: "#1e293b",
            cursor: "pointer",
          }}
        >
          <span>Do not have the accounting login? Invite your bookkeeper or colleague</span>
          <span style={{ color: "#0047AB", fontSize: "12.5px" }}>{inviteOpen ? "Hide" : "Invite"}</span>
        </button>

        {inviteOpen && (
          <div style={{ marginTop: "14px", paddingTop: "14px", borderTop: "1px solid #f1f5f9" }}>
            <form onSubmit={handleSendInvite} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "10px", alignItems: "end" }}>
              <div>
                <label htmlFor="acc-invite-name" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Name (optional)
                </label>
                <input
                  id="acc-invite-name"
                  type="text"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="Alex Smith"
                  style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", fontSize: "13px", border: "1px solid #cbd5e1", borderRadius: "7px" }}
                />
              </div>
              <div>
                <label htmlFor="acc-invite-email" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Email address
                </label>
                <input
                  id="acc-invite-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="finance@company.co.uk"
                  style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", fontSize: "13px", border: "1px solid #cbd5e1", borderRadius: "7px" }}
                />
              </div>
              <button
                type="submit"
                disabled={inviteBusy}
                style={{ padding: "9px 14px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
              >
                {inviteBusy ? "Sending..." : "Send invite"}
              </button>
            </form>

            {inviteNotice && (
              <div style={{ marginTop: "10px", fontSize: "12.5px", color: "#065f46" }}>
                {inviteNotice}
                {sandboxAcceptUrl && (
                  <div style={{ marginTop: "6px", padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #cbd5e1", fontSize: "12px", wordBreak: "break-all" }}>
                    Sandbox invite link: <code>{sandboxAcceptUrl}</code>
                  </div>
                )}
              </div>
            )}

            {accInvites.length > 0 && (
              <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "6px" }}>
                {accInvites.map((inv) => (
                  <div key={inv.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12px", color: "#475569", padding: "6px 8px", borderRadius: "6px", background: "#f8fafc" }}>
                    <span>
                      <strong>{inv.invited_email}</strong> · {inv.status}
                    </span>
                    {inv.status === "pending" && (
                      <button
                        type="button"
                        onClick={() => handleRevokeInvite(inv.id)}
                        style={{ background: "transparent", border: "none", color: "#b91c1c", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Sandbox Accounting Preset Modal */}
      {sandboxModalTool && (
        <div
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: getSafeAreaOverlayPadding(mobileViewport),
            boxSizing: "border-box",
            zIndex: 1050,
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Simulate accounting connection"
            style={{
              width: "100%",
              maxWidth: "480px",
              maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
              overflowY: "auto",
              background: "#ffffff",
              borderRadius: "12px",
              padding: "22px",
              boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
            }}
          >
            <h2 style={{ margin: "0 0 6px 0", fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
              Simulate {sandboxModalTool} connection
            </h2>
            <p style={{ margin: "0 0 14px 0", fontSize: "12.5px", color: "#64748b" }}>
              Pick a realistic UK dataset to test every branch of the guided onboarding flow without live credentials.
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "18px" }}>
              {SANDBOX_PRESET_OPTIONS.map((opt) => (
                <label
                  key={opt.id}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: selectedPreset === opt.id ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                    background: selectedPreset === opt.id ? "#eff6ff" : "#ffffff",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="sandbox-acc-preset"
                    checked={selectedPreset === opt.id}
                    onChange={() => setSelectedPreset(opt.id)}
                    style={{ marginTop: "2px" }}
                  />
                  <div>
                    <div style={{ fontSize: "13px", fontWeight: 600, color: "#0f172a" }}>{opt.label}</div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>{opt.desc}</div>
                  </div>
                </label>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setSandboxModalTool("")}
                style={{ padding: "8px 14px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmSandboxAccounting}
                style={{ padding: "8px 16px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: busy ? "not-allowed" : "pointer" }}
              >
                {busy ? "Simulating..." : "Run simulation"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
