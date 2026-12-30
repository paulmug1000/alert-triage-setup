import React, { useState, useEffect, useCallback, useRef } from "react";
import Head from "next/head";
import Link from "next/link";
import { SYSTEM_VERSION, getSystemCopyright } from "../../config/version";
import GoogleSheetLinkModal from "../integrations/GoogleSheetLinkModal";
import ExcelLinkModal from "../integrations/ExcelLinkModal";
import CrmSourcePickerModal from "../integrations/CrmSourcePickerModal";
import { ZOHO_REGION_OPTIONS } from "../../utils/helpers";
import { navigateToIntegrationConnect } from "../../utils/capacitorBridge";

const CRM_PICKER_TOOL_SET = new Set([
  "monday", "clickup", "asana", "airtable", "notion",
  "attio", "hubspot", "pipedrive", "close", "capsule", "zoho",
]);

export default function SetupHoldingGate({
  clientName,
  clientId = "",
  clients = [],
  onSelectClient = null,
  user,
  canViewAsClientUser = false,
  isViewingAsClientUser = false,
  onSetViewAsClientUser = null,
  setupStatus,
  onLogout,
  isPreview = false,
  onExitPreview = null,
  oauthFeedback = null,
  isLoading = false
}) {
  const canAccessPma = Boolean(
    !user?.isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager")
  );
  const [profileDropdownOpen, setProfileDropdownOpen] = useState(false);
  const [clientDropdownOpen, setClientDropdownOpen] = useState(false);
  const [googleSheetModalOpen, setGoogleSheetModalOpen] = useState(false);
  const [googleSheetConnectedAccount, setGoogleSheetConnectedAccount] = useState("");
  const [googleSheetAutoOpenPicker, setGoogleSheetAutoOpenPicker] = useState(false);
  const [excelModalOpen, setExcelModalOpen] = useState(false);
  const [crmPickerModalTool, setCrmPickerModalTool] = useState("");
  const [crmPickerAccount, setCrmPickerAccount] = useState("");
  const [zohoDc, setZohoDc] = useState("uk");
  const [liveSetupStatus, setLiveSetupStatus] = useState(setupStatus);
  const [localFeedback, setLocalFeedback] = useState(oauthFeedback || null);

  useEffect(() => {
    setLiveSetupStatus(setupStatus);
  }, [setupStatus]);

  useEffect(() => {
    if (oauthFeedback) {
      setLocalFeedback(oauthFeedback);
    }
  }, [oauthFeedback]);

  // Close dropdowns when clicking outside or pressing Escape
  useEffect(() => {
    function handleClickOutside(e) {
      if (!e.target.closest(".portal-nav-dropdown")) {
        setProfileDropdownOpen(false);
        setClientDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  useEffect(() => {
    if (!profileDropdownOpen && !clientDropdownOpen) return undefined;
    function handleKeyDown(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setProfileDropdownOpen(false);
        setClientDropdownOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [profileDropdownOpen, clientDropdownOpen]);

  const getToolDisplayName = useCallback((tool) => {
    const map = {
      xero: "Xero",
      quickbooks: "QuickBooks Online",
      freeagent: "FreeAgent",
      sage: "Sage",
      clickup: "ClickUp",
      close: "Close CRM",
      capsule: "Capsule CRM",
      hubspot: "HubSpot",
      monday: "Monday.com",
      pipedrive: "Pipedrive",
      attio: "Attio",
      zoho: "Zoho CRM",
      notion: "Notion",
      airtable: "Airtable",
      asana: "Asana",
      googlesheet: "Google Sheet",
      excel: "Microsoft Excel"
    };
    return map[String(tool).toLowerCase()] || tool;
  }, []);

  const markToolConnectedOptimistically = useCallback((toolKey) => {
    setLiveSetupStatus((prev) => {
      const base = prev || setupStatus || {};
      const cleanTarget = String(toolKey || "").toLowerCase();
      const baseRequired = Array.isArray(base.requiredTools) ? base.requiredTools : [];
      const nextRequired = baseRequired.map((t) =>
        String(t.tool || "").toLowerCase() === cleanTarget
          ? { ...t, connected: true, needsReconnect: false, status: "connected" }
          : t
      );
      const nextUnconnected = nextRequired.filter((t) => !t.connected);
      const nextConnected = nextRequired.filter((t) => t.connected);
      const nextAllConnected = nextRequired.length === 0 || nextUnconnected.length === 0;
      return {
        ...base,
        requiredTools: nextRequired,
        configuredTools: nextRequired,
        unconnectedTools: nextUnconnected,
        connectedTools: nextConnected,
        allToolsConnected: nextAllConnected,
        hasDisconnectedTools: !nextAllConnected
      };
    });
  }, [setupStatus]);

  const activeClientGenRef = useRef(0);
  useEffect(() => {
    activeClientGenRef.current += 1;
  }, [clientId, clientName]);

  const refreshSetupStatus = useCallback(async () => {
    if (!clientName && !clientId) return null;
    const reqGen = activeClientGenRef.current;
    try {
      const qs = new URLSearchParams({
        ...(clientId ? { clientId } : {}),
        ...(clientName ? { clientName } : {}),
      });
      const res = await fetch(`/api/setup/status?${qs.toString()}`);
      const data = await res.json();
      if (activeClientGenRef.current !== reqGen) return null;
      if (data.success && data.status) {
        setLiveSetupStatus(data.status);
        return data.status;
      }
    } catch (e) {
      // non-fatal
    }
    return null;
  }, [clientId, clientName]);

  const computeRedirectBack = useCallback(() => {
    if (typeof window === "undefined") {
      return `/pulse?client=${encodeURIComponent(clientName || "")}${isPreview ? "&preview=setup" : ""}`;
    }
    const p = new URLSearchParams(window.location.search);
    ["integration", "tool", "status", "error", "error_description", "modal", "account", "tenant", "site", "org", "portal", "workspace", "company", "url", "message"].forEach(k => p.delete(k));
    if (clientName && !p.get("client")) {
      p.set("client", clientName);
    }
    if (isPreview && !p.get("preview")) {
      p.set("preview", "setup");
    }
    const qs = p.toString();
    return `${window.location.pathname}${qs ? `?${qs}` : ""}`;
  }, [clientName, isPreview]);

  // Handle OAuth return params, show feedback banner, refresh status, and clean URL
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const integration = params.get("integration") || params.get("tool");
    const status = params.get("status");
    const modalParam = params.get("modal");
    const accountParam = params.get("account") || params.get("tenant") || "";
    const err = params.get("error_description") || params.get("error") || params.get("message");

    if (integration && status) {
      const displayName = getToolDisplayName(integration);
      const cleanInt = String(integration).toLowerCase();
      const isGoogleSheetPickerReturn =
        cleanInt === "googlesheet" &&
        (status === "oauth_authorized" || modalParam === "picker");
      const isCrmSourcePickerReturn =
        CRM_PICKER_TOOL_SET.has(cleanInt) &&
        (status === "oauth_authorized" || modalParam === "picker");

      if (isGoogleSheetPickerReturn) {
        if (accountParam) {
          setGoogleSheetConnectedAccount(accountParam);
        }
        setGoogleSheetAutoOpenPicker(true);
        setGoogleSheetModalOpen(true);
      } else if (isCrmSourcePickerReturn) {
        setCrmPickerAccount(accountParam || params.get("workspace") || params.get("portal") || params.get("company") || params.get("org") || params.get("site") || "");
        setCrmPickerModalTool(cleanInt);
        refreshSetupStatus();
      } else if (status === "success") {
        setLocalFeedback({
          type: "success",
          message: `Thanks for connecting ${displayName}. Pulse is still in setup mode.`
        });
        refreshSetupStatus();
      } else if (status === "denied") {
        setLocalFeedback({
          type: "warning",
          message: `Authorisation for ${displayName} was cancelled. No changes were made to your account. You can connect ${displayName} whenever you're ready by clicking the button below.`
        });
      } else if (status === "error") {
        setLocalFeedback({
          type: "error",
          message: `Could not complete the connection to ${displayName}${err ? `: ${err}` : ""}. Please try again below or email support@pulsedashboard.co.uk if you need help.`
        });
      }

      // Clean transient query parameters from URL with replaceState so modals never pop on refresh
      ["integration", "tool", "status", "error", "error_description", "modal", "account", "tenant", "site", "org", "portal", "workspace", "company", "url", "message"].forEach(k => params.delete(k));
      if (clientName && !params.get("client")) {
        params.set("client", clientName);
      }
      if (isPreview && !params.get("preview")) {
        params.set("preview", "setup");
      }
      const qs = params.toString();
      const newUrl = window.location.pathname + (qs ? `?${qs}` : "");
      window.history.replaceState({}, "", newUrl);
    }
  }, [clientName, isPreview, refreshSetupStatus, getToolDisplayName]);

  const {
    requestConnections = false,
    requiredTools = [],
    unconnectedTools = [],
    connectedTools = [],
    allToolsConnected = false
  } = liveSetupStatus || setupStatus || {};

  // Determine view mode
  const hasResolvedStatus = Boolean(liveSetupStatus || setupStatus);
  let viewMode = isLoading && !hasResolvedStatus ? "loading" : "holding";
  if (hasResolvedStatus && requestConnections) {
    viewMode = allToolsConnected ? "completed" : "connect";
  }

  const getToolButtonColor = (tool) => {
    const t = String(tool).toLowerCase();
    if (t === "xero") return { bg: "#00b4d8", hover: "#0096c7" };
    if (t === "quickbooks") return { bg: "#2ca01c", hover: "#238016" };
    if (t === "freeagent") return { bg: "#0073b1", hover: "#005a8c" };
    if (t === "sage") return { bg: "#007a3d", hover: "#005f2f" };
    if (t === "hubspot") return { bg: "#ff7a59", hover: "#e66040" };
    if (t === "clickup") return { bg: "#7b68ee", hover: "#6952dc" };
    if (t === "monday") return { bg: "#ff3d57", hover: "#e0263f" };
    if (t === "pipedrive") return { bg: "#26292c", hover: "#121415" };
    if (t === "close") return { bg: "#1f3b58", hover: "#13283c" };
    if (t === "capsule") return { bg: "#1e3a8a", hover: "#172554" };
    if (t === "attio") return { bg: "#111827", hover: "#030712" };
    if (t === "zoho") return { bg: "#e42527", hover: "#c81e20" };
    if (t === "notion") return { bg: "#1f2937", hover: "#111827" };
    if (t === "airtable") return { bg: "#18bfff", hover: "#0ea5e9" };
    if (t === "asana") return { bg: "#f06a6a", hover: "#e05252" };
    if (t === "googlesheet") return { bg: "#0f9d58", hover: "#0b8043" };
    if (t === "excel") return { bg: "#0f6cbd", hover: "#0d5c9e" };
    return { bg: "#0047AB", hover: "#003b8e" };
  };

  const cannotConnectIntegrations = Boolean(
    user?.isReadOnly ||
    user?.authProvider === "EmailOTP" ||
    user?.isSenior ||
    user?.role === "Senior (Restricted)"
  );

  const handleConnect = (tool) => {
    if (cannotConnectIntegrations) {
      setLocalFeedback({
        type: "warning",
        message: "Only standard client users or workspace administrators can authorise new tool connections."
      });
      return;
    }
    const provider = String(tool).toLowerCase();
    if (provider === "googlesheet") {
      setGoogleSheetModalOpen(true);
      return;
    }
    if (provider === "excel") {
      setExcelModalOpen(true);
      return;
    }
    const matchingTool = (liveSetupStatus?.requiredTools || setupStatus?.requiredTools || []).find(
      (item) => String(item?.tool || "").toLowerCase() === provider
    );
    if (CRM_PICKER_TOOL_SET.has(provider) && matchingTool?.oauthAuthorized && !matchingTool?.connected) {
      setCrmPickerAccount(matchingTool?.tenantName || "");
      setCrmPickerModalTool(provider);
      return;
    }
    const q = new URLSearchParams({
      clientName: clientName || "",
      clientKey: clientName || "",
      mode: "dedicated",
      redirectBack: computeRedirectBack()
    });
    if (clientId) q.set("clientId", clientId);
    if (provider === "zoho" && zohoDc) q.set("dc", zohoDc);
    navigateToIntegrationConnect(`/api/integrations/${encodeURIComponent(provider)}/connect?${q.toString()}`);
  };

  const dropdownMenuStyle = {
    position: "absolute",
    top: "calc(100% + 8px)",
    background: "#ffffff",
    borderRadius: "8px",
    boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.15)",
    border: "1px solid #cbd5e1",
    zIndex: 1000,
    overflow: "hidden"
  };

  const dropdownItemStyle = {
    width: "100%",
    padding: "0.6rem 1rem",
    textAlign: "left",
    background: "none",
    border: "none",
    fontSize: "var(--pma-text-md, 14px)",
    cursor: "pointer",
    display: "block",
    color: "#334155",
    fontFamily: "inherit",
    transition: "background 0.15s"
  };

  return (
    <>
      <Head>
        <title>{clientName ? `Pulse - ${clientName}` : "Pulse"}</title>
        <link rel="preload" as="image" href="/pulselogo-transparent.png" />
      </Head>

      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          background: "#F8FAFC",
          fontFamily: "var(--font-pulse-sans)",
          color: "#1E293B"
        }}
      >
        {/* Preview Banner for Staff */}
        {isPreview && canAccessPma && (
          <div
            style={{
              background: "#1E293B",
              color: "#F8FAFC",
              padding: "10px 24px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: "var(--pma-text-base, 13px)",
              boxShadow: "0 2px 4px rgba(0,0,0,0.15)",
              zIndex: 1001
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              
              <span style={{ fontWeight: 600 }}>
                Setup mode preview — viewing as {user?.role || "Staff"} for {clientName}
              </span>
            </div>
            {onExitPreview && (
              <button
                type="button"
                onClick={onExitPreview}
                style={{
                  background: "#334155",
                  border: "1px solid #475569",
                  color: "#FFFFFF",
                  padding: "4px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer"
                }}
              >
                Exit preview & open dashboard
              </button>
            )}
          </div>
        )}

        {/* Standard Cobalt Blue Header - Exactly Matching Pulse */}
        <header
          style={{
            background: "#0047AB",
            position: "sticky",
            top: 0,
            zIndex: 1000,
            paddingTop: isPreview && canAccessPma ? 0 : "env(safe-area-inset-top, 0px)",
            boxShadow: "0 2px 8px rgba(0, 0, 0, 0.2)"
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "1440px",
              margin: "0 auto",
              padding: "0.75rem 2rem",
              boxSizing: "border-box",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "1rem"
            }}
          >
            {/* Left Brand & Client Name (Stacked: Logo on top, Client Name underneath) */}
            <div style={{ display: "flex", flexDirection: "column", gap: "2px", alignItems: "flex-start", minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center" }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/pulselogo-transparent.png"
                  alt="Pulse"
                  width={1024}
                  height={410}
                  loading="eager"
                  decoding="sync"
                  style={{
                    height: "45px",
                    width: "auto",
                    display: "block"
                  }}
                />
              </div>

              {clientName && (
                clients && clients.length > 1 && onSelectClient ? (
                  <div className="portal-nav-dropdown" style={{ position: "relative" }}>
                    <button
                      type="button"
                      onClick={() => setClientDropdownOpen((prev) => !prev)}
                      style={{
                        background: clientDropdownOpen ? "rgba(255, 255, 255, 0.1)" : "transparent",
                        border: "1px solid rgba(255, 255, 255, 0.28)",
                        borderRadius: "4px",
                        padding: "1px 5px",
                        color: "#ffffff",
                        fontSize: "0.85rem",
                        fontWeight: 400,
                        letterSpacing: "0.2px",
                        lineHeight: "1.1",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        fontFamily: "inherit",
                        transition: "background 0.15s, border-color 0.15s"
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = "rgba(255, 255, 255, 0.12)";
                        e.currentTarget.style.borderColor = "rgba(255, 255, 255, 0.45)";
                      }}
                      onMouseLeave={(e) => {
                        if (!clientDropdownOpen) {
                          e.currentTarget.style.background = "transparent";
                          e.currentTarget.style.borderColor = "rgba(255, 255, 255, 0.28)";
                        }
                      }}
                      title="Switch client"
                    >
                      <span
                        className="portal-client-title"
                        style={{
                          color: "#ffffff",
                          fontSize: "0.85rem",
                          fontWeight: 400,
                          letterSpacing: "0.2px",
                          lineHeight: "1.1"
                        }}
                      >
                        {clientName}
                      </span>
                      <span style={{ fontSize: "var(--pma-text-2xs, 9px)", opacity: 0.75, lineHeight: 1, userSelect: "none" }}>▾</span>
                    </button>

                    {clientDropdownOpen && (
                      <div
                        style={{
                          ...dropdownMenuStyle,
                          left: 0,
                          right: "auto",
                          top: "calc(100% + 4px)",
                          maxHeight: "360px",
                          overflowY: "auto",
                          minWidth: "200px",
                          zIndex: 1100
                        }}
                      >
                        <div
                          style={{
                            padding: "0.5rem 0.85rem",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                            color: "#64748b",
                            textTransform: "uppercase",
                            letterSpacing: "0.5px",
                            borderBottom: "1px solid #e2e8f0"
                          }}
                        >
                          Switch client
                        </div>
                        {clients.map((c) => {
                          const isCurrent = c.clientName === clientName;
                          return (
                            <button
                              key={c.clientName}
                              type="button"
                              onClick={() => {
                                onSelectClient(c);
                                setClientDropdownOpen(false);
                              }}
                              style={{
                                width: "100%",
                                textAlign: "left",
                                padding: "0.65rem 1rem",
                                border: "none",
                                background: isCurrent ? "#0047AB" : "transparent",
                                color: isCurrent ? "#ffffff" : "#0047AB",
                                fontSize: "var(--pma-text-md, 14px)",
                                fontWeight: isCurrent ? 700 : 500,
                                cursor: "pointer",
                                transition: "background 0.15s ease",
                                fontFamily: "inherit",
                                whiteSpace: "nowrap"
                              }}
                              onMouseEnter={(e) => {
                                if (!isCurrent) e.currentTarget.style.background = "rgba(0, 71, 171, 0.1)";
                              }}
                              onMouseLeave={(e) => {
                                if (!isCurrent) e.currentTarget.style.background = "transparent";
                              }}
                            >
                              {c.clientName}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : (
                  <span
                    style={{
                      color: "#ffffff",
                      fontSize: "0.85rem",
                      fontWeight: 400,
                      letterSpacing: "0.2px",
                      lineHeight: "1.1",
                      paddingLeft: "2px"
                    }}
                  >
                    {clientName}
                  </span>
                )
              )}
            </div>

            {/* Right: User Profile Menu (Standard Pulse Profile Circle) */}
            <div className="portal-nav-dropdown" style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => setProfileDropdownOpen((v) => !v)}
                style={{
                  background: isViewingAsClientUser ? "#f59e0b" : "rgba(255, 255, 255, 0.15)",
                  border: isViewingAsClientUser ? "1.5px solid #fde68a" : "1px solid rgba(255, 255, 255, 0.25)",
                  boxShadow: isViewingAsClientUser ? "0 0 0 2px rgba(251, 191, 36, 0.28)" : "none",
                  color: "#ffffff",
                  width: "36px",
                  height: "36px",
                  borderRadius: "50%",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontWeight: 700,
                  fontSize: "var(--pma-text-md, 14px)",
                  transition: "background 0.15s, border-color 0.15s, box-shadow 0.15s"
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = isViewingAsClientUser ? "#d97706" : "rgba(255, 255, 255, 0.25)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = isViewingAsClientUser ? "#f59e0b" : "rgba(255, 255, 255, 0.15)"; }}
                title={isViewingAsClientUser ? `${user?.email || "Account"} — Viewing as client user` : (user?.email || "Account")}
                aria-label={isViewingAsClientUser ? "Account menu (viewing as client user)" : "Account menu"}
              >
                {(user?.name || user?.email || "U")[0].toUpperCase()}
              </button>

              {profileDropdownOpen && (
                <div
                  style={{
                    ...dropdownMenuStyle,
                    right: 0,
                    left: "auto",
                    minWidth: "240px",
                    padding: "0.5rem 0"
                  }}
                >
                  <div style={{ padding: "0.5rem 1rem", borderBottom: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#1e293b" }}>
                      {user?.name || "User"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {user?.email}
                    </div>
                    {user?.isReadOnly && (
                      <div
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          color: "#b45309",
                          background: "#fef3c7",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          display: "inline-block",
                          marginTop: "5px",
                          fontWeight: 600
                        }}
                      >
                        Read-only (OTP login)
                      </div>
                    )}
                    {isViewingAsClientUser && (
                      <div
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          color: "#92400e",
                          background: "#fef3c7",
                          border: "1px solid #fde68a",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          display: "inline-block",
                          marginTop: "5px",
                          fontWeight: 600
                        }}
                      >
                        Viewing as client user
                      </div>
                    )}
                  </div>



                  {/* If user is Admin or ClientManager, offer direct link back to Management Area (PMA) */}
                  {canAccessPma && (
                    <Link
                      href="/pma"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "0.65rem 1rem",
                        color: "#0047AB",
                        textDecoration: "none",
                        fontSize: "var(--pma-text-md, 14px)",
                        fontWeight: 600,
                        borderBottom: "1px solid #e2e8f0"
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(0, 71, 171, 0.08)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      <span>←</span>
                      <span>Pulse Management Area</span>
                    </Link>
                  )}

                  {canViewAsClientUser && !isViewingAsClientUser && typeof onSetViewAsClientUser === "function" && (
                    <button
                      type="button"
                      onClick={() => {
                        setProfileDropdownOpen(false);
                        onSetViewAsClientUser(true);
                      }}
                      style={{
                        ...dropdownItemStyle,
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        color: "#0047AB",
                        fontWeight: 600,
                        borderBottom: "1px solid #e2e8f0"
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(0, 71, 171, 0.08)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ flexShrink: 0 }}
                      >
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <span>View as client user</span>
                    </button>
                  )}

                  {canViewAsClientUser && isViewingAsClientUser && typeof onSetViewAsClientUser === "function" && (
                    <button
                      type="button"
                      onClick={() => {
                        setProfileDropdownOpen(false);
                        onSetViewAsClientUser(false);
                      }}
                      style={{
                        ...dropdownItemStyle,
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        background: "#fffbeb",
                        color: "#b45309",
                        fontWeight: 600,
                        borderBottom: "1px solid #fde68a"
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "#fef3c7"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "#fffbeb"; }}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ flexShrink: 0 }}
                      >
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                      <span>Exit &quot;view as client user&quot; mode</span>
                    </button>
                  )}

                  <div
                    style={{
                      padding: "0.5rem 1rem",
                      fontSize: "var(--pma-text-xs, 11px)",
                      color: "#94a3b8",
                      lineHeight: "1.4"
                    }}
                  >
                    <div>Pulse v{SYSTEM_VERSION}</div>
                    <div style={{ marginTop: "2px" }}>{getSystemCopyright()}</div>
                  </div>

                  <button
                    type="button"
                    onClick={onLogout}
                    style={{
                      ...dropdownItemStyle,
                      color: "#ef4444",
                      fontWeight: 600,
                      borderTop: "1px solid #e2e8f0"
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "#fee2e2"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                  >
                    Sign out
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Main Content Area */}
        <main
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "40px 20px"
          }}
        >
          <div
            style={{
              maxWidth: "560px",
              width: "100%",
              background: "#FFFFFF",
              borderRadius: "16px",
              boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.06), 0 8px 10px -6px rgba(0, 0, 0, 0.04)",
              border: "1px solid #E2E8F0",
              padding: "44px 36px",
              textAlign: "center"
            }}
          >
            {/* OAuth Feedback Notice if returned with error or status */}
            {localFeedback && !(viewMode === "completed" && localFeedback.type === "success") && (
              <div
                style={{
                  marginBottom: "24px",
                  padding: "12px 16px",
                  borderRadius: "8px",
                  fontSize: "var(--pma-text-base, 13px)",
                  textAlign: "left",
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "10px",
                  background:
                    localFeedback.type === "success"
                      ? "#ECFDF5"
                      : localFeedback.type === "warning"
                        ? "#FFFBEB"
                        : "#FEF2F2",
                  border: `1px solid ${localFeedback.type === "success"
                    ? "#A7F3D0"
                    : localFeedback.type === "warning"
                      ? "#FDE68A"
                      : "#FECACA"
                    }`,
                  color:
                    localFeedback.type === "success"
                      ? "#065F46"
                      : localFeedback.type === "warning"
                        ? "#92400E"
                        : "#991B1B"
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
                  <span style={{ fontSize: "var(--pma-text-lg, 15px)", lineHeight: "1.2" }}>
                    {localFeedback.type === "success" ? "✓" : "!"}
                  </span>
                  <span style={{ lineHeight: "1.4" }}>{localFeedback.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setLocalFeedback(null)}
                  style={{
                    background: "none",
                    border: "none",
                    color: "inherit",
                    fontSize: "var(--pma-text-lg, 15px)",
                    cursor: "pointer",
                    padding: "0 4px",
                    lineHeight: "1"
                  }}
                  title="Dismiss"
                >
                  ✕
                </button>
              </div>
            )}

            {/* Pulse Brand Icon Badge (Using Pulse Cobalt Blue + Transparent Logo) */}
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                background: "#0047AB",
                borderRadius: "14px",
                padding: "12px 24px",
                margin: "0 auto 24px auto",
                boxShadow: "0 4px 14px rgba(0, 71, 171, 0.2)"
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/pulselogo-transparent.png"
                alt="Pulse"
                width={1024}
                height={410}
                loading="eager"
                decoding="sync"
                style={{
                  height: "36px",
                  width: "auto",
                  display: "block"
                }}
              />
            </div>

            {/* STATE 0: LOADING SETUP DETAILS */}
            {viewMode === "loading" && (
              <div style={{ padding: "24px 0" }}>
                <div
                  style={{
                    width: "28px",
                    height: "28px",
                    border: "3px solid #CBD5E1",
                    borderTopColor: "#0047AB",
                    borderRadius: "50%",
                    margin: "0 auto",
                    animation: "spin 0.8s linear infinite"
                  }}
                />
                <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
              </div>
            )}

            {/* STATE 1: STANDARD HOLDING SCREEN */}
            {viewMode === "holding" && (
              <div>
                <h1
                  style={{
                    fontSize: "24px",
                    fontWeight: 700,
                    color: "#0F172A",
                    letterSpacing: "-0.3px",
                    margin: "0 0 14px 0"
                  }}
                >
                  Setting up Pulse for {clientName}
                </h1>
                <p
                  style={{
                    fontSize: "var(--pma-text-lg, 15px)",
                    lineHeight: "1.6",
                    color: "#475569",
                    margin: "0 0 24px 0"
                  }}
                >
                  Pulse is currently being set up - please check back later or email{" "}
                  <a
                    href="mailto:support@pulsedashboard.co.uk"
                    style={{
                      color: "#0047AB",
                      fontWeight: 600,
                      textDecoration: "none"
                    }}
                  >
                    support@pulsedashboard.co.uk
                  </a>{" "}
                  with any queries.
                </p>
                <div
                  style={{
                    padding: "14px 16px",
                    borderRadius: "8px",
                    background: "#F8FAFC",
                    border: "1px solid #E2E8F0",
                    fontSize: "var(--pma-text-base, 13px)",
                    color: "#64748B"
                  }}
                >
                  Our team is configuring your workspace. You will receive an update once your dashboards are live.
                </div>
              </div>
            )}

            {/* STATE 2: CONNECT TOOLS SCREEN */}
            {viewMode === "connect" && (
              <div>
                <h1
                  style={{
                    fontSize: "24px",
                    fontWeight: 700,
                    color: "#0F172A",
                    letterSpacing: "-0.3px",
                    margin: "0 0 10px 0"
                  }}
                >
                  {unconnectedTools.length === 1
                    ? `Please connect ${getToolDisplayName(unconnectedTools[0]?.tool)}`
                    : "Please connect your tools"}
                </h1>
                <p
                  style={{
                    fontSize: "var(--pma-text-lg, 15px)",
                    lineHeight: "1.6",
                    color: "#475569",
                    margin: "0 0 28px 0"
                  }}
                >
                  {unconnectedTools.length === 1
                    ? `To complete your Pulse setup, please authorise the connection below.`
                    : "To complete your Pulse setup, please authorise the connections below."}
                </p>

                <div style={{ display: "flex", flexDirection: "column", gap: "14px", marginBottom: "28px" }}>
                  {requiredTools.map((t) => {
                    const colors = getToolButtonColor(t.tool);
                    return (
                      <div
                        key={t.tool}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "16px 20px",
                          borderRadius: "10px",
                          border: t.connected ? "1px solid #A7F3D0" : "1px solid #E2E8F0",
                          background: t.connected ? "#F0FDF4" : "#FFFFFF",
                          boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
                        }}
                      >
                        <div style={{ textAlign: "left" }}>
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748B", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                            {t.type === "accounting" ? "Accounting platform" : "CRM platform"}
                          </div>
                          <div style={{ fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0F172A", marginTop: "3px" }}>
                            {getToolDisplayName(t.tool)}
                          </div>
                        </div>

                        <div>
                          {t.connected ? (
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                padding: "6px 14px",
                                borderRadius: "20px",
                                background: "#DCFCE7",
                                color: "#15803D",
                                fontSize: "var(--pma-text-base, 13px)",
                                fontWeight: 700,
                                border: "1px solid #86EFAC"
                              }}
                            >
                              <span>✓</span>
                              <span>Connected</span>
                            </span>
                          ) : cannotConnectIntegrations ? (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "7px 14px",
                                borderRadius: "6px",
                                background: "#F1F5F9",
                                color: "#64748B",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                fontWeight: 600,
                                border: "1px solid #CBD5E1"
                              }}
                            >
                              Ask workspace owner to connect
                            </span>
                          ) : (
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                              {String(t.tool).toLowerCase() === "zoho" && !(t.oauthAuthorized && !t.connected) && (
                                <select
                                  aria-label="Zoho data centre"
                                  value={zohoDc}
                                  onChange={(e) => setZohoDc(e.target.value)}
                                  style={{
                                    padding: "8px 10px",
                                    borderRadius: "6px",
                                    border: "1px solid #CBD5E1",
                                    background: "#FFFFFF",
                                    color: "#0F172A",
                                    fontSize: "12.5px",
                                    boxSizing: "border-box"
                                  }}
                                >
                                  {ZOHO_REGION_OPTIONS.map((opt) => (
                                    <option key={opt.code} value={opt.code}>{opt.label}</option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                onClick={() => handleConnect(t.tool)}
                                style={{
                                  padding: "9px 18px",
                                  borderRadius: "6px",
                                  background: colors.bg,
                                  color: "#FFFFFF",
                                  fontSize: "var(--pma-text-base, 13.5px)",
                                  fontWeight: 600,
                                  border: "none",
                                  cursor: "pointer",
                                  transition: "all 0.15s ease",
                                  boxShadow: "0 2px 4px rgba(0, 0, 0, 0.1)"
                                }}
                                onMouseEnter={(e) => { e.currentTarget.style.background = colors.hover; }}
                                onMouseLeave={(e) => { e.currentTarget.style.background = colors.bg; }}
                              >
                                {CRM_PICKER_TOOL_SET.has(String(t.tool).toLowerCase()) && t.oauthAuthorized && !t.connected
                                  ? `Select ${getToolDisplayName(t.tool)} pipeline →`
                                  : `Connect ${getToolDisplayName(t.tool)} →`}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <p
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    lineHeight: "1.5",
                    color: "#94A3B8",
                    margin: 0
                  }}
                >
                  You will be securely redirected to approve read-only access, then returned straight back to Pulse.
                </p>
              </div>
            )}

            {/* STATE 3: ALL TOOLS CONNECTED CONFIRMATION */}
            {viewMode === "completed" && (
              <div>
                <div
                  style={{
                    width: "48px",
                    height: "48px",
                    borderRadius: "50%",
                    background: "#DCFCE7",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    margin: "0 auto 16px auto",
                    fontSize: "24px",
                    color: "#15803D"
                  }}
                >
                  ✓
                </div>
                <h1
                  style={{
                    fontSize: "24px",
                    fontWeight: 700,
                    color: "#0F172A",
                    letterSpacing: "-0.3px",
                    margin: "0 0 14px 0"
                  }}
                >
                  All tools connected
                </h1>
                <p
                  style={{
                    fontSize: "var(--pma-text-lg, 15px)",
                    lineHeight: "1.6",
                    color: "#475569",
                    margin: "0 0 24px 0"
                  }}
                >
                  Thank you! Your tools have been connected successfully. Pulse is still in setup mode while our team finalises your dashboard configuration. Please check back later or email{" "}
                  <a
                    href="mailto:support@pulsedashboard.co.uk"
                    style={{
                      color: "#0047AB",
                      fontWeight: 600,
                      textDecoration: "none"
                    }}
                  >
                    support@pulsedashboard.co.uk
                  </a>{" "}
                  with any queries.
                </p>

                <div
                  style={{
                    padding: "16px",
                    borderRadius: "10px",
                    background: "#F0FDF4",
                    border: "1px solid #BBF7D0",
                    marginBottom: "16px",
                    textAlign: "left"
                  }}
                >
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#166534", marginBottom: "8px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                    Active connections:
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {connectedTools.map((t) => (
                      <div key={t.tool} style={{ fontSize: "var(--pma-text-base, 13px)", color: "#15803D", fontWeight: 600, display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>✓</span>
                        <span>{getToolDisplayName(t.tool)}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B" }}>
                  The Pulse team has been notified and will now complete your dashboard setup.
                </div>
              </div>
            )}
          </div>
        </main>

        {/* ── GOOGLE SHEET LINK MODAL ────────────────────────────────────── */}
        {googleSheetModalOpen && (
          <GoogleSheetLinkModal
            isOpen={googleSheetModalOpen}
            onClose={() => {
              setGoogleSheetModalOpen(false);
              setGoogleSheetAutoOpenPicker(false);
            }}
            clientName={clientName}
            clientId={clientId}
            connectedAccount={googleSheetConnectedAccount}
            autoOpenPicker={googleSheetAutoOpenPicker}
            redirectBack={computeRedirectBack()}
            isClientView={true}
            onSuccess={async () => {
              setGoogleSheetAutoOpenPicker(false);
              markToolConnectedOptimistically("googlesheet");
              const updated = await refreshSetupStatus();
              if (!updated?.allToolsConnected) {
                setLocalFeedback({
                  type: "success",
                  message: "Thanks for connecting Google Sheet. Pulse is still in setup mode."
                });
              } else {
                setLocalFeedback(null);
              }
            }}
          />
        )}

        {/* ── MICROSOFT EXCEL LINK MODAL ─────────────────────────────────── */}
        {excelModalOpen && (
          <ExcelLinkModal
            isOpen={excelModalOpen}
            onClose={() => setExcelModalOpen(false)}
            clientName={clientName}
            pulseClientId={clientId}
            redirectBack={computeRedirectBack()}
            isClientView={true}
            onSuccess={async () => {
              markToolConnectedOptimistically("excel");
              const updated = await refreshSetupStatus();
              if (!updated?.allToolsConnected) {
                setLocalFeedback({
                  type: "success",
                  message: "Thanks for connecting Microsoft Excel. Pulse is still in setup mode."
                });
              } else {
                setLocalFeedback(null);
              }
            }}
          />
        )}

        {/* ── CRM SOURCE PICKER MODAL ────────────────────────────────────── */}
        {crmPickerModalTool && (
          <CrmSourcePickerModal
            isOpen={Boolean(crmPickerModalTool)}
            onClose={() => setCrmPickerModalTool("")}
            toolKey={crmPickerModalTool}
            clientName={clientName}
            clientId={clientId}
            connectedAccount={crmPickerAccount}
            redirectBack={computeRedirectBack()}
            isClientView={true}
            onSuccess={async () => {
              const completedTool = crmPickerModalTool;
              markToolConnectedOptimistically(completedTool);
              const updated = await refreshSetupStatus();
              if (!updated?.allToolsConnected) {
                setLocalFeedback({
                  type: "success",
                  message: `Thanks for connecting ${getToolDisplayName(completedTool)}. Pulse is still in setup mode.`
                });
              } else {
                setLocalFeedback(null);
              }
            }}
          />
        )}
      </div>
    </>
  );
}
