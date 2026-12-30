import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { navigateToIntegrationConnect } from "../../utils/capacitorBridge";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

const GoogleSheetLinkModal = dynamic(() => import("../integrations/GoogleSheetLinkModal"), { ssr: false });
const ExcelLinkModal = dynamic(() => import("../integrations/ExcelLinkModal"), { ssr: false });
const CrmSourcePickerModal = dynamic(() => import("../integrations/CrmSourcePickerModal"), { ssr: false });

const CRM_PICKER_TOOL_SET = new Set([
  "monday", "clickup", "asana", "airtable", "notion",
  "attio", "hubspot", "pipedrive", "close", "capsule", "zoho",
]);

function parseCsvStatuses(val) {
  return String(val || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const CRM_PROVIDERS = [
  { key: "hubspot", label: "HubSpot", apiName: "HubSpot", desc: "Deals & pipeline stages" },
  { key: "pipedrive", label: "Pipedrive", apiName: "Pipedrive", desc: "Deals & open pipeline" },
  { key: "monday", label: "Monday.com", apiName: "Monday", desc: "Board-based deal tracker", needsContainer: true },
  { key: "capsule", label: "Capsule", apiName: "Capsule", desc: "Sales opportunities" },
  { key: "close", label: "Close", apiName: "Close", desc: "Sales pipeline" },
  { key: "clickup", label: "ClickUp", apiName: "ClickUp", desc: "View-based pipeline", needsContainer: true },
  { key: "zoho", label: "Zoho CRM", apiName: "Zoho", desc: "Deals & sales stages" },
  { key: "attio", label: "Attio", apiName: "Attio", desc: "Records & deal lists" },
  { key: "airtable", label: "Airtable", apiName: "Airtable", desc: "Bases & pipeline tables" },
  { key: "notion", label: "Notion", apiName: "Notion", desc: "Pipeline databases" },
  { key: "asana", label: "Asana", apiName: "Asana", desc: "Projects & deal boards" },
  { key: "googlesheet", label: "Google Sheet", apiName: "Google Sheet", desc: "Your external sales sheet", isExternalSheet: true },
  { key: "excel", label: "Microsoft Excel", apiName: "Excel", desc: "Your external Excel file", isExternalExcel: true },
];

const SANDBOX_CRM_PRESETS = [
  { id: "crm_happy_path", label: "Standard CRM pipeline (18 deals)", desc: "Seeds realistic UK opportunities with won, lost, and open stages." },
  { id: "crm_monday_boards", label: "Monday.com board picker", desc: "Tests selecting a Monday.com board before inspecting stages." },
  { id: "crm_clickup_views", label: "ClickUp view picker", desc: "Tests selecting a ClickUp view before inspecting stages." },
];

export default function OnboardingCrmStep({
  state,
  oauthReturnEvent = null,
  isAlreadyLive = false,
  onStateChanged,
  onBackToAccounting,
}) {
  const clientId = state?.clientId || "";
  const clientName = state?.clientName || "";
  const isSandboxTest = Boolean(state?.isSandboxTest);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [googleSheetOpen, setGoogleSheetOpen] = useState(false);
  const [googleSheetAutoOpenPicker, setGoogleSheetAutoOpenPicker] = useState(false);
  const [googleSheetConnectedAccount, setGoogleSheetConnectedAccount] = useState("");
  const [excelOpen, setExcelOpen] = useState(false);
  const [excelInitialError, setExcelInitialError] = useState(null);
  const [excelInitialUrl, setExcelInitialUrl] = useState("");
  const [crmPickerTool, setCrmPickerTool] = useState("");
  const [crmPickerAccount, setCrmPickerAccount] = useState("");
  const handledOauthEventRef = useRef("");
  const autoInspectedKeyRef = useRef("");

  // Sandbox modal
  const [sandboxModalTool, setSandboxModalTool] = useState(null);
  const [selectedPreset, setSelectedPreset] = useState("crm_happy_path");
  const mobileViewport = useMobileVisualViewport(Boolean(sandboxModalTool));

  // Monday/ClickUp container picker
  const [containers, setContainers] = useState([]);
  const [selectedContainerId, setSelectedContainerId] = useState("");
  const [containerTool, setContainerTool] = useState("");

  // CRM inspection & mapping state
  const [inspection, setInspection] = useState(null);
  const [fieldMappings, setFieldMappings] = useState([]);
  const [jobDefinitions, setJobDefinitions] = useState({
    confirmedLikelihood: "100%",
    confirmedStatus: "",
    confirmedOperator: "Or",
    pipelineExcludedStatuses: "",
  });
  const [showAdvancedMapping, setShowAdvancedMapping] = useState(false);

  // Invite colleague panel
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteNotice, setInviteNotice] = useState("");
  const [sandboxAcceptUrl, setSandboxAcceptUrl] = useState("");

  useModalEscape(Boolean(sandboxModalTool), () => setSandboxModalTool(null));

  const inspectCrm = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/onboarding/crm-setup?clientId=${encodeURIComponent(clientId)}`);
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not analyse your CRM opportunities.");
      }
      setInspection(data);
      setFieldMappings(Array.isArray(data.fieldMappings) ? data.fieldMappings : []);
      setJobDefinitions({
        confirmedLikelihood: data.jobDefinitions?.confirmedLikelihood || "100%",
        confirmedStatus: data.jobDefinitions?.confirmedStatus || "",
        confirmedOperator: data.jobDefinitions?.confirmedOperator || "Or",
        pipelineExcludedStatuses: data.jobDefinitions?.pipelineExcludedStatuses || "",
      });
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not analyse your CRM opportunities."));
    } finally {
      setBusy(false);
    }
  }, [clientId]);

  const loadContainers = useCallback(
    async (toolKey) => {
      setBusy(true);
      setError("");
      try {
        const res = await fetch(
          `/api/onboarding/select-org?clientId=${encodeURIComponent(clientId)}&tool=${encodeURIComponent(toolKey)}`
        );
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Could not load available boards or views.");
        }
        const items = Array.isArray(data.items) ? data.items : [];
        if (items.length > 0) {
          setContainerTool(toolKey);
          setContainers(items);
          setSelectedContainerId(items[0].id);
        } else {
          await inspectCrm();
        }
      } catch (err) {
        setError(sanitizeSpreadsheetTerms(err?.message || "Could not load available boards or views."));
      } finally {
        setBusy(false);
      }
    },
    [clientId, inspectCrm]
  );

  // Handle CRM OAuth return events (picker, Google Sheet picker, Excel error, denied, success)
  useEffect(() => {
    if (!oauthReturnEvent?.tool || !oauthReturnEvent?.status) return;
    const key = `${oauthReturnEvent.tool}|${oauthReturnEvent.status}|${oauthReturnEvent.modal || ""}|${oauthReturnEvent.message || ""}`;
    if (handledOauthEventRef.current === key) return;
    handledOauthEventRef.current = key;

    const t = String(oauthReturnEvent.tool || "").toLowerCase();
    const st = String(oauthReturnEvent.status || "").toLowerCase();

    if (st === "denied") {
      setError("Authorisation was cancelled. Choose a CRM whenever you are ready, or skip for now.");
      return;
    }
    if (st === "error") {
      const safeErr = sanitizeSpreadsheetTerms(oauthReturnEvent.message || "Could not complete CRM connection. Please try again.");
      if (t === "excel" && oauthReturnEvent.url) {
        setExcelInitialUrl(oauthReturnEvent.url);
        setExcelInitialError(safeErr || "Could not link Excel file.");
        setExcelOpen(true);
      }
      setError(safeErr);
      return;
    }
    if (t === "googlesheet" && (st === "oauth_authorized" || oauthReturnEvent.modal === "picker")) {
      if (oauthReturnEvent.account) setGoogleSheetConnectedAccount(oauthReturnEvent.account);
      setGoogleSheetAutoOpenPicker(true);
      setGoogleSheetOpen(true);
      return;
    }
    if (CRM_PICKER_TOOL_SET.has(t) && (st === "oauth_authorized" || oauthReturnEvent.modal === "picker")) {
      setCrmPickerAccount(oauthReturnEvent.account || "");
      setCrmPickerTool(t);
      return;
    }
    if (st === "success") {
      if (CRM_PICKER_TOOL_SET.has(t) && !state?.crmConnected && !isSandboxTest) {
        setCrmPickerAccount(oauthReturnEvent.account || "");
        setCrmPickerTool(t);
      } else if (["monday", "clickup", "asana", "airtable", "notion"].includes(t)) {
        loadContainers(t);
      } else {
        inspectCrm();
      }
    }
  }, [oauthReturnEvent, loadContainers, inspectCrm, state?.crmConnected, isSandboxTest]);

  // Auto-inspect already-connected CRM (e.g. after page reload or collaborator OAuth connection)
  useEffect(() => {
    const toolName = String(state?.crmTool || "").trim();
    if (
      !state?.crmConnected ||
      !toolName ||
      toolName === "None" ||
      inspection ||
      busy ||
      error ||
      crmPickerTool ||
      googleSheetOpen ||
      excelOpen ||
      containers.length > 0
    ) {
      return;
    }
    const key = `${clientId}|${toolName.toLowerCase()}`;
    if (autoInspectedKeyRef.current === key) return;
    autoInspectedKeyRef.current = key;
    inspectCrm();
  }, [
    state?.crmConnected,
    state?.crmTool,
    clientId,
    inspection,
    busy,
    error,
    crmPickerTool,
    googleSheetOpen,
    excelOpen,
    containers.length,
    inspectCrm,
  ]);

  const handleChooseProvider = async (provider) => {
    if (busy) return;
    setBusy(true);
    setError("");
    autoInspectedKeyRef.current = "";
    try {
      const res = await fetch("/api/onboarding/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, crmTool: provider.apiName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setError(sanitizeSpreadsheetTerms(data?.error || "Could not save your CRM selection. Please try again."));
        setBusy(false);
        return;
      }
    } catch {
      setError("Could not save your CRM selection. Please try again.");
      setBusy(false);
      return;
    }

    if (isSandboxTest) {
      setBusy(false);
      setSandboxModalTool(provider);
      setSelectedPreset(
        provider.key === "monday"
          ? "crm_monday_boards"
          : provider.key === "clickup"
            ? "crm_clickup_views"
            : "crm_happy_path"
      );
      return;
    }

    if (provider.isExternalSheet) {
      setBusy(false);
      setGoogleSheetOpen(true);
      return;
    }
    if (provider.isExternalExcel) {
      setBusy(false);
      setExcelOpen(true);
      return;
    }

    const redirectBack = `/pulse/onboarding?client=${encodeURIComponent(clientName)}&step=crm`;
    const qs = new URLSearchParams({
      clientId,
      clientName,
      clientKey: clientName,
      mode: "dedicated",
      redirectBack,
    });
    try {
      await navigateToIntegrationConnect(`/api/integrations/${encodeURIComponent(provider.key)}/connect?${qs.toString()}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSandboxCrm = async () => {
    if (!sandboxModalTool) return;
    setBusy(true);
    setError("");
    try {
      if (selectedPreset === "crm_monday_boards") {
        setSandboxModalTool(null);
        await loadContainers("monday");
        return;
      }
      if (selectedPreset === "crm_clickup_views") {
        setSandboxModalTool(null);
        await loadContainers("clickup");
        return;
      }
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "simulate_crm_connect",
          clientId,
          crmTool: sandboxModalTool.apiName,
          preset: selectedPreset,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not simulate CRM connection.");
      }
      setSandboxModalTool(null);
      await onStateChanged?.();
      await inspectCrm();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not simulate CRM connection."));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmContainer = async () => {
    if (!containerTool || !selectedContainerId) return;
    setBusy(true);
    setError("");
    try {
      const matched = containers.find((c) => c.id === selectedContainerId);
      const res = await fetch("/api/onboarding/select-org", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          tool: containerTool,
          containerId: selectedContainerId,
          containerName: matched?.name || "",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not save selection.");
      }
      if (isSandboxTest) {
        const simCrmTool =
          containerTool === "monday"
            ? "Monday"
            : containerTool === "clickup"
              ? "ClickUp"
              : CRM_PROVIDERS.find((p) => p.key === containerTool)?.apiName || "HubSpot";
        const simRes = await fetch("/api/onboarding/sandbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "simulate_crm_connect",
            clientId,
            crmTool: simCrmTool,
            boardOrViewId: selectedContainerId,
          }),
        });
        const simData = await simRes.json().catch(() => ({}));
        if (!simRes.ok || !simData?.success) {
          throw new Error(simData?.error || "Could not simulate CRM connection.");
        }
      }
      setContainers([]);
      setContainerTool("");
      await onStateChanged?.();
      await inspectCrm();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not save selection."));
    } finally {
      setBusy(false);
    }
  };

  const handleGoLive = async () => {
    const res = await fetch("/api/onboarding/go-live", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Could not launch your Pulse workspace.");
    }
    window.location.assign(data.redirectTo || `/pulse?client=${encodeURIComponent(clientName)}`);
  };

  const handleSkipCrmAndLaunch = async () => {
    if (isAlreadyLive) {
      window.location.assign(`/pulse?client=${encodeURIComponent(clientName)}`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const skipRes = await fetch("/api/onboarding/crm-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, action: "skip" }),
      });
      const skipData = await skipRes.json();
      if (!skipRes.ok || !skipData?.success) {
        throw new Error(skipData?.error || "Could not skip CRM setup.");
      }
      await handleGoLive();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not launch Pulse."));
      setBusy(false);
    }
  };

  const handleConfirmCrmAndLaunch = async () => {
    setBusy(true);
    setError("");
    try {
      const nextCrmDrives = isAlreadyLive && state?.crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline";
      const applyRes = await fetch("/api/onboarding/crm-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          action: "apply",
          fieldMappings,
          jobDefinitions,
          crmDrives: nextCrmDrives,
        }),
      });
      const applyData = await applyRes.json();
      if (!applyRes.ok || !applyData?.success) {
        throw new Error(applyData?.error || "Could not apply CRM mapping.");
      }
      if (isAlreadyLive) {
        window.location.assign(`/pulse?client=${encodeURIComponent(clientName)}`);
        return;
      }
      await handleGoLive();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not launch Pulse."));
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
          scope: "connect_crm",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not send invitation.");
      }
      setInviteNotice(data.emailSent ? `Invitation sent to ${inviteEmail.trim()}.` : `Invitation created for ${inviteEmail.trim()}.`);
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

  const toggleStatusInList = (kind, statusVal) => {
    setJobDefinitions((prev) => {
      const won = parseCsvStatuses(prev?.confirmedStatus);
      const lost = parseCsvStatuses(prev?.pipelineExcludedStatuses);
      if (kind === "won") {
        const nextWon = won.includes(statusVal) ? won.filter((v) => v !== statusVal) : [...won, statusVal];
        const nextLost = nextWon.includes(statusVal) ? lost.filter((v) => v !== statusVal) : lost;
        return {
          ...prev,
          confirmedLikelihood: prev?.confirmedLikelihood || "100%",
          confirmedOperator: prev?.confirmedOperator || "Or",
          confirmedStatus: nextWon.join(", "),
          pipelineExcludedStatuses: nextLost.join(", "),
        };
      }
      const nextLost = lost.includes(statusVal) ? lost.filter((v) => v !== statusVal) : [...lost, statusVal];
      const nextWon = nextLost.includes(statusVal) ? won.filter((v) => v !== statusVal) : won;
      return {
        ...prev,
        confirmedLikelihood: prev?.confirmedLikelihood || "100%",
        confirmedOperator: prev?.confirmedOperator || "Or",
        confirmedStatus: nextWon.join(", "),
        pipelineExcludedStatuses: nextLost.join(", "),
      };
    });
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

  const uniqueStatuses = Array.isArray(inspection?.uniqueStatusOptions) ? inspection.uniqueStatusOptions : [];
  const availableHeaders = Array.from(
    new Set((Array.isArray(inspection?.availableHeaders) ? inspection.availableHeaders : []).filter(Boolean))
  );
  const crmInvites = (state?.invites || []).filter((i) => i.scope === "connect_crm" || i.scope === "full_setup");
  const wonList = parseCsvStatuses(jobDefinitions?.confirmedStatus);
  const lostList = parseCsvStatuses(jobDefinitions?.pipelineExcludedStatuses);
  const redirectBack = `/pulse/onboarding?client=${encodeURIComponent(clientName)}&step=crm`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <div
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "14px",
          padding: "24px",
          boxShadow: "0 4px 18px rgba(15, 23, 42, 0.04)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", marginBottom: "8px", flexWrap: "wrap" }}>
          <h1 style={{ margin: 0, fontSize: "21px", fontWeight: 700, color: "#0f172a" }}>
            Connect your CRM (optional)
          </h1>
          <button
            type="button"
            onClick={onBackToAccounting}
            style={{ background: "transparent", border: "none", color: "#0047AB", fontSize: "12.5px", fontWeight: 600, cursor: "pointer", padding: 0 }}
          >
            {isAlreadyLive ? "Back to Pulse dashboard" : "Back to accounting summary"}
          </button>
        </div>
        <p style={{ margin: "0 0 18px 0", fontSize: "13.5px", lineHeight: 1.55, color: "#475569" }}>
          Sync your sales pipeline opportunities automatically. Pulse starts with pipeline opportunities only — you can expand CRM sync rules anytime after launch.
        </p>

        {error && (
          <div role="alert" style={{ marginBottom: "16px", padding: "10px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12.5px" }}>
            {error}
          </div>
        )}

        {/* Monday/ClickUp container picker */}
        {containers.length > 0 && (
          <div style={{ marginBottom: "20px", padding: "16px", borderRadius: "10px", background: "#eff6ff", border: "1px solid #bfdbfe" }}>
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e3a8a", marginBottom: "8px" }}>
              Select your {containerTool === "monday" ? "Monday.com board" : "ClickUp view"}
            </div>
            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
              <select
                value={selectedContainerId}
                onChange={(e) => setSelectedContainerId(e.target.value)}
                style={{
                  flex: "1 1 240px",
                  padding: "9px 10px",
                  fontSize: "13px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                }}
              >
                {containers.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmContainer}
                style={{
                  padding: "9px 16px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {busy ? "Loading deals..." : "Continue"}
              </button>
            </div>
          </div>
        )}

        {/* CRM Provider Grid */}
        {!inspection && containers.length === 0 && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(165px, 1fr))", gap: "10px", marginBottom: "18px" }}>
              {CRM_PROVIDERS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  disabled={busy}
                  onClick={() => handleChooseProvider(p)}
                  style={{
                    textAlign: "left",
                    padding: "13px 14px",
                    borderRadius: "10px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    cursor: busy ? "not-allowed" : "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: "3px",
                  }}
                >
                  <span style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>{p.label}</span>
                  <span style={{ fontSize: "11.5px", color: "#64748b" }}>{p.desc}</span>
                </button>
              ))}
            </div>

            <div style={{ paddingTop: "14px", borderTop: "1px solid #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "12.5px", color: "#64748b" }}>
                Not ready to connect a CRM right now?
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={handleSkipCrmAndLaunch}
                style={{
                  padding: "10px 18px",
                  borderRadius: "8px",
                  border: "1px solid #0047AB",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: busy ? "not-allowed" : "pointer",
                }}
              >
                {busy ? "Launching Pulse..." : isAlreadyLive ? "Return to Pulse without connecting CRM" : "Skip for now and launch Pulse"}
              </button>
            </div>
          </>
        )}

        {/* Compact stage & field confirmation card */}
        {inspection && (
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: "13px" }}>
              Found <strong>{inspection.totalRecordsAnalysed || 0}</strong> records in <strong>{inspection.detectedCrmTool || inspection.crmTool}</strong>. Please confirm which stages count as won or lost below.
            </div>

            {uniqueStatuses.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px" }}>
                <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "8px" }}>
                    Won stages (promote pipeline deals to confirmed)
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {uniqueStatuses.map((st) => (
                      <label key={`won:${st}`} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={wonList.includes(st)}
                          onChange={() => toggleStatusInList("won", st)}
                        />
                        <span>{st}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div style={{ padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "8px" }}>
                    Lost stages (excluded from open pipeline)
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {uniqueStatuses.map((st) => (
                      <label key={`lost:${st}`} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={lostList.includes(st)}
                          onChange={() => toggleStatusInList("lost", st)}
                        />
                        <span>{st}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {availableHeaders.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowAdvancedMapping((v) => !v)}
                  style={{ background: "transparent", border: "none", padding: 0, color: "#0047AB", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
                >
                  {showAdvancedMapping ? "Hide field mappings" : "Review detected field mappings"}
                </button>
                {showAdvancedMapping && (
                  <div style={{ marginTop: "10px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px", padding: "12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                    {(Array.isArray(fieldMappings) ? fieldMappings : []).map((item) => (
                      <div key={item.key}>
                        <label style={{ display: "block", fontSize: "11.5px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                          {item.label || item.key}
                        </label>
                        <select
                          value={String(item.crmField || "")}
                          onChange={(e) =>
                            setFieldMappings((prev) =>
                              (Array.isArray(prev) ? prev : []).map((f) => {
                                if (f.key !== item.key) return f;
                                const nextField = e.target.value;
                                if (f.key === "projectRetainer" || f.key === "endDate") {
                                  return { ...f, crmField: nextField, formatRule: "" };
                                }
                                return { ...f, crmField: nextField };
                              })
                            )
                          }
                          style={{ width: "100%", minWidth: 0, boxSizing: "border-box", padding: "6px 8px", fontSize: "12.5px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff" }}
                        >
                          <option value="">Not mapped</option>
                          {availableHeaders.map((h) => (
                            <option key={h} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap", paddingTop: "8px" }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => setInspection(null)}
                style={{ padding: "9px 14px", borderRadius: "8px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
              >
                Choose a different CRM
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmCrmAndLaunch}
                style={{ padding: "11px 22px", borderRadius: "8px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "13.5px", fontWeight: 600, cursor: busy ? "not-allowed" : "pointer" }}
              >
                {busy ? "Launching Pulse..." : isAlreadyLive ? "Confirm CRM setup and return to Pulse" : "Confirm and launch Pulse"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Invite colleague panel */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "12px", padding: "16px 20px" }}>
        <button
          type="button"
          onClick={() => setInviteOpen((v) => !v)}
          style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", background: "transparent", border: "none", padding: 0, fontSize: "13px", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}
        >
          <span>Need a colleague to connect your CRM?</span>
          <span style={{ color: "#0047AB", fontSize: "12.5px" }}>{inviteOpen ? "Hide" : "Invite"}</span>
        </button>

        {inviteOpen && (
          <div style={{ marginTop: "14px", paddingTop: "14px", borderTop: "1px solid #f1f5f9" }}>
            <form onSubmit={handleSendInvite} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "10px", alignItems: "end" }}>
              <div>
                <label htmlFor="crm-invite-name" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Name (optional)
                </label>
                <input
                  id="crm-invite-name"
                  type="text"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="Sam Patel"
                  style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", fontSize: "13px", border: "1px solid #cbd5e1", borderRadius: "7px" }}
                />
              </div>
              <div>
                <label htmlFor="crm-invite-email" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Email address
                </label>
                <input
                  id="crm-invite-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="sales@company.co.uk"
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

            {crmInvites.length > 0 && (
              <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "6px" }}>
                {crmInvites.map((inv) => (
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

      {/* Real External Sheet / Excel / CRM Source Picker Modals */}
      {googleSheetOpen && (
        <GoogleSheetLinkModal
          isOpen={googleSheetOpen}
          onClose={() => {
            setGoogleSheetOpen(false);
            setGoogleSheetAutoOpenPicker(false);
          }}
          clientId={clientId}
          clientName={clientName}
          connectedAccount={googleSheetConnectedAccount}
          autoOpenPicker={googleSheetAutoOpenPicker}
          isClientView={true}
          redirectBack={redirectBack}
          onSuccess={async () => {
            setGoogleSheetAutoOpenPicker(false);
            setGoogleSheetOpen(false);
            await onStateChanged?.();
            await inspectCrm();
          }}
        />
      )}

      {excelOpen && (
        <ExcelLinkModal
          isOpen={excelOpen}
          onClose={() => {
            setExcelOpen(false);
            setExcelInitialError(null);
          }}
          pulseClientId={clientId}
          clientName={clientName}
          isClientView={true}
          redirectBack={redirectBack}
          initialError={excelInitialError}
          initialUrl={excelInitialUrl}
          onSuccess={async () => {
            setExcelOpen(false);
            setExcelInitialError(null);
            await onStateChanged?.();
            await inspectCrm();
          }}
        />
      )}

      {crmPickerTool && (
        <CrmSourcePickerModal
          isOpen={Boolean(crmPickerTool)}
          onClose={() => setCrmPickerTool("")}
          toolKey={crmPickerTool}
          clientId={clientId}
          clientName={clientName}
          connectedAccount={crmPickerAccount}
          redirectBack={redirectBack}
          isClientView={true}
          onSuccess={async () => {
            setCrmPickerTool("");
            await onStateChanged?.();
            await inspectCrm();
          }}
        />
      )}

      {/* Sandbox CRM Preset Modal */}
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
            aria-label="Simulate CRM connection"
            style={{
              width: "100%",
              maxWidth: "460px",
              maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
              overflowY: "auto",
              background: "#ffffff",
              borderRadius: "12px",
              padding: "22px",
              boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
            }}
          >
            <h2 style={{ margin: "0 0 6px 0", fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
              Simulate {sandboxModalTool.label} connection
            </h2>
            <p style={{ margin: "0 0 14px 0", fontSize: "12.5px", color: "#64748b" }}>
              Seed realistic UK agency pipeline deals to test stage mapping and launch immediately.
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "18px" }}>
              {SANDBOX_CRM_PRESETS.map((opt) => (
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
                    name="sandbox-crm-preset"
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
                onClick={() => setSandboxModalTool(null)}
                style={{ padding: "8px 14px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmSandboxCrm}
                style={{ padding: "8px 16px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: busy ? "not-allowed" : "pointer" }}
              >
                {busy ? "Seeding..." : "Run simulation"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
