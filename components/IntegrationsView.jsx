import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaIntegrationsSkeleton } from "./Skeleton";
import GoogleSheetLinkModal from "./integrations/GoogleSheetLinkModal";
import ExcelLinkModal from "./integrations/ExcelLinkModal";
import CrmSourcePickerModal from "./integrations/CrmSourcePickerModal";

const CRM_PICKER_TOOL_SET = new Set([
  "monday", "clickup", "asana", "airtable", "notion",
  "attio", "hubspot", "pipedrive", "close", "capsule", "zoho",
]);
import { formatAccountingToolDisplay, sanitizeSpreadsheetTerms, ZOHO_REGION_OPTIONS, inferZohoRegionCode } from "../utils/helpers";
import { SAGE_ACCOUNTING_UI_ENABLED } from "../utils/accountingProviderRegistry";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import { navigateToIntegrationConnect } from "../utils/capacitorBridge";

// ============================================================================
// CONFIGURATION & METADATA FOR CRM INTEGRATIONS
// ============================================================================
const CRM_TOOLS_CONFIG = {
  googlesheet: {
    name: "Google Sheet",
    subtitle: "Google Drive & Sheets ingestion",
    color: "#0f9d58",
    bgColor: "rgba(15, 157, 88, 0.12)",
    icon: "GS",
    description: "Read-only access via Google OAuth 2.0 or Pulse sync. Ingests pipeline, jobs, and deal values safely into Pulse.",
    accountLabel: "Spreadsheet",
    getAccountValue: (m) => m?.spreadsheetName || m?.spreadsheetTitle || m?.accountName,
    idLabel: "Spreadsheet ID",
    getIdValue: (m) => m?.spreadsheetId
  },
  excel: {
    name: "Microsoft Excel",
    subtitle: "OneDrive & SharePoint workbook",
    color: "#0f6cbd",
    bgColor: "rgba(15, 108, 189, 0.12)",
    icon: "XL",
    description: "Read-only access via Microsoft 365 OAuth 2.0. Ingests workbook tables and ranges safely into Pulse.",
    accountLabel: "Workbook / file",
    getAccountValue: (m) => m?.fileName || m?.workbookName || m?.accountName,
    idLabel: "File ID / path",
    getIdValue: (m) => m?.fileId || m?.filePath
  },
  clickup: {
    name: "ClickUp",
    subtitle: "Workspaces, lists & task pipeline",
    color: "#7b68ee",
    bgColor: "rgba(123, 104, 238, 0.12)",
    icon: "CU",
    description: "Connects ClickUp workspaces via OAuth 2.0. Synchronizes tasks, custom fields, and pipelines into Pulse.",
    accountLabel: "Workspace / team",
    getAccountValue: (m) => m?.teamName || m?.companyName,
    idLabel: "Team ID",
    getIdValue: (m) => m?.teamId
  },
  capsule: {
    name: "Capsule CRM",
    subtitle: "Contacts, parties & opportunities",
    color: "#1a4c6e",
    bgColor: "rgba(26, 76, 110, 0.12)",
    icon: "C",
    description: "Connects Capsule CRM via OAuth 2.0. Ingests opportunities, milestones, and expected values into Pulse.",
    accountLabel: "Site name",
    getAccountValue: (m) => m?.siteName || m?.tenantName,
    idLabel: "Site URL",
    getIdValue: (m) => m?.siteUrl
  },
  close: {
    name: "Close CRM",
    subtitle: "Deals, leads & sales pipelines",
    color: "#2563eb",
    bgColor: "rgba(37, 99, 235, 0.12)",
    icon: "CL",
    description: "Connects Close CRM via OAuth 2.0 or API key. Pulls active opportunities, deal stages, and values into Pulse.",
    accountLabel: "Organisation",
    getAccountValue: (m) => m?.organizationName || m?.tenantName,
    idLabel: "Org ID",
    getIdValue: (m) => m?.organizationId
  },
  hubspot: {
    name: "HubSpot CRM",
    subtitle: "Deals, pipelines & CRM data",
    color: "#ff7a59",
    bgColor: "rgba(255, 122, 89, 0.12)",
    icon: "H",
    description: "Connects HubSpot CRM via OAuth 2.0. Ingests deal amounts, pipelines, and stages into Pulse.",
    accountLabel: "Portal / account",
    getAccountValue: (m) => m?.accountName || m?.tenantName,
    idLabel: "Portal ID",
    getIdValue: (m) => m?.portalId
  },
  monday: {
    name: "Monday.com",
    subtitle: "Work management & boards sync",
    color: "#6161ff",
    bgColor: "rgba(97, 97, 255, 0.12)",
    icon: "M",
    description: "Connects Monday.com accounts via OAuth 2.0. Ingests board data and CRM pipelines directly into Pulse.",
    accountLabel: "Account / workspace",
    getAccountValue: (m) => m?.accountName || m?.tenantName,
    idLabel: "Account ID",
    getIdValue: (m) => m?.accountId
  },
  pipedrive: {
    name: "Pipedrive CRM",
    subtitle: "Deals, pipelines & opportunities",
    color: "#00c261",
    bgColor: "rgba(0, 194, 97, 0.12)",
    icon: "P",
    description: "Connects Pipedrive CRM via OAuth 2.0. Synchronizes deal values, custom fields, and pipelines into Pulse.",
    accountLabel: "Company",
    getAccountValue: (m) => m?.companyName || m?.tenantName,
    idLabel: "Company ID",
    getIdValue: (m) => m?.companyId
  },
  attio: {
    name: "Attio",
    subtitle: "Deals, lists & custom objects",
    color: "#111827",
    bgColor: "rgba(17, 24, 39, 0.10)",
    icon: "AT",
    description: "Connects Attio via OAuth 2.0. Ingests deals, custom lists, stages, values, and linked companies into Pulse.",
    accountLabel: "Workspace",
    getAccountValue: (m) => m?.workspaceName || m?.tenantName,
    idLabel: "Workspace ID",
    getIdValue: (m) => m?.workspaceId
  },
  zoho: {
    name: "Zoho CRM",
    subtitle: "Deals, accounts & pipelines",
    color: "#e42527",
    bgColor: "rgba(228, 37, 39, 0.10)",
    icon: "Z",
    description: "Connects Zoho CRM via OAuth 2.0 across regional data centres. Syncs deals, stages, amounts, and custom fields into Pulse.",
    accountLabel: "Organisation",
    getAccountValue: (m) => m?.organizationName || m?.tenantName,
    idLabel: "Org ID",
    getIdValue: (m) => m?.organizationId
  },
  notion: {
    name: "Notion",
    subtitle: "Databases & pipeline views",
    color: "#1f2937",
    bgColor: "rgba(31, 41, 55, 0.10)",
    icon: "N",
    description: "Connects Notion via OAuth 2.0. Ingests shared pipeline database rows, properties, and linked relations into Pulse.",
    accountLabel: "Workspace",
    getAccountValue: (m) => m?.workspaceName || m?.tenantName,
    idLabel: "Workspace ID",
    getIdValue: (m) => m?.workspaceId
  },
  airtable: {
    name: "Airtable",
    subtitle: "Bases, tables & linked records",
    color: "#18bfff",
    bgColor: "rgba(24, 191, 255, 0.12)",
    icon: "AB",
    description: "Connects Airtable via OAuth 2.0 PKCE. Synchronises base records, custom fields, and linked client names into Pulse.",
    accountLabel: "Base / account",
    getAccountValue: (m) => m?.baseName || m?.accountName || m?.userEmail,
    idLabel: "Base ID",
    getIdValue: (m) => m?.baseId
  },
  asana: {
    name: "Asana",
    subtitle: "Projects, sections & custom fields",
    color: "#f06a6a",
    bgColor: "rgba(240, 106, 106, 0.12)",
    icon: "AS",
    description: "Connects Asana via OAuth 2.0. Ingests pipeline project tasks, board sections, dates, and custom fields into Pulse.",
    accountLabel: "Workspace",
    getAccountValue: (m) => m?.workspaceName || m?.tenantName,
    idLabel: "Workspace ID",
    getIdValue: (m) => m?.workspaceId
  }
};

// ============================================================================
// HELPER FUNCTIONS: RESOLVE CONFIGURED TOOLS (KEYINFO + FALLBACK)
// ============================================================================
import {
  getAccountingToolType,
  getCrmToolType,
  calculateIntegrationsAttentionCount
} from "../utils/integrationsBadge";

export {
  getAccountingToolType,
  getCrmToolType,
  calculateIntegrationsAttentionCount
};

export default function IntegrationsView({
  allOutgoingsClients = [],
  user,
  isAdmin: propIsAdmin,
  managedClient,
  onClearManagedClient,
  onStatusRefresh
}) {
  const isAdmin = Boolean(
    !user?.isReadOnly &&
    (propIsAdmin !== undefined ? propIsAdmin : (user?.isAdmin || user?.role === "Admin"))
  );
  const canManageClient = Boolean(
    isAdmin ||
    (!user?.isReadOnly &&
      (user?.role === "ClientManager" || String(user?.role || "").toLowerCase() === "clientmanager"))
  );
  const [clientsData, setClientsData] = useState([]);
  const [sharedXero, setSharedXero] = useState(null);
  const [loading, setLoading] = useState(true);
  const setFeedback = useCallback((next) => {
    if (!next || !next.message) {
      dismissToast("pma-integrations");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.message, { id: "pma-integrations" });
  }, []);

  // Search & jump navigation
  const [searchTerm, setSearchTerm] = useState("");
  const [highlightedClient, setHighlightedClient] = useState(null);

  // Per-client / per-tool action states
  const [actionLoadingMap, setActionLoadingMap] = useState({});
  const [brokerTestingMap, setBrokerTestingMap] = useState({});
  const [brokerResultsMap, setBrokerResultsMap] = useState({});
  const [sourceTestingMap, setSourceTestingMap] = useState({});
  const [sourceResultsMap, setSourceResultsMap] = useState({});
  const [selectedTenantsMap, setSelectedTenantsMap] = useState({});
  const [switchingTenantMap, setSwitchingTenantMap] = useState({});
  const [verifyingAll, setVerifyingAll] = useState(false);
  const [googleSheetModalClient, setGoogleSheetModalClient] = useState(null);
  const [excelModalClient, setExcelModalClient] = useState(null);
  const [crmPickerModalState, setCrmPickerModalState] = useState(null);
  const [disconnectDialog, setDisconnectDialog] = useState(null);
  const [redirectingKey, setRedirectingKey] = useState(null);

  useModalEscape(Boolean(disconnectDialog), () => setDisconnectDialog(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(disconnectDialog?.loading),
  });

  const highlightedRef = useRef(null);
  const onStatusRefreshRef = useRef(onStatusRefresh);
  useEffect(() => {
    onStatusRefreshRef.current = onStatusRefresh;
  }, [onStatusRefresh]);

  // Fetch all clients integration statuses in AutoUpdates order
  const fetchAllStatus = useCallback(async (isSilent = false, forceRefresh = false) => {
    if (!isSilent) setLoading(true);
    try {
      const url = `/api/integrations/status?all=true${forceRefresh ? "&refresh=true" : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success) {
        setClientsData(data.allClients || []);
        setSharedXero(data.sharedXero || null);
        onStatusRefreshRef.current?.({ allClients: data.allClients || [], sharedXero: data.sharedXero || null });

        // Pre-fill selected tenants for clients that have active Xero tenant
        const initialTenants = {};
        for (const c of (data.allClients || [])) {
          if (c.integrations?.xero?.tenantId) {
            initialTenants[c.clientName] = c.integrations.xero.tenantId;
          }
        }
        setSelectedTenantsMap((prev) => ({ ...initialTenants, ...prev }));
        return data.allClients || [];
      }
      if (!isSilent) {
        toast.error(data?.error || "Failed to load integration statuses.", { id: "pma-integrations-load" });
      }
      return [];
    } catch (err) {
      console.error("Failed to load multi-client integrations status:", err);
      if (!isSilent) {
        toast.error(err?.message || "Failed to load integration statuses.", { id: "pma-integrations-load" });
      }
      return [];
    } finally {
      if (!isSilent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAllStatus();
  }, [fetchAllStatus]);

  // Read URL query parameters on return from OAuth redirects
  useEffect(() => {
    if (typeof window !== "undefined") {
      const urlParams = new URLSearchParams(window.location.search);
      const integration = urlParams.get("integration");
      const status = urlParams.get("status");
      const modalParam = urlParams.get("modal");
      const clientParam = urlParams.get("client");
      const clientIdParam = urlParams.get("clientId");
      const errorMsg = urlParams.get("message") || urlParams.get("error");
      const tenant = urlParams.get("tenant") || urlParams.get("company") || urlParams.get("workspace") || urlParams.get("site") || urlParams.get("org") || urlParams.get("portal") || urlParams.get("account");
      const returnedUrl = urlParams.get("url") || "";

      if (integration) {
        const toolTitleMap = {
          googlesheet: "Google Sheet",
          quickbooks: "QuickBooks",
          freeagent: "FreeAgent",
          sage: "Sage",
          hubspot: "HubSpot",
          clickup: "ClickUp",
          attio: "Attio",
          zoho: "Zoho CRM",
          notion: "Notion",
          airtable: "Airtable",
          asana: "Asana",
        };
        const toolTitle =
          toolTitleMap[String(integration || "").toLowerCase()] ||
          integration.charAt(0).toUpperCase() + integration.slice(1);
        const cleanIntKey = String(integration || "").toLowerCase();
        const isPickerReturn = cleanIntKey === "googlesheet" && (status === "oauth_authorized" || modalParam === "picker");
        const isCrmSourcePickerReturn = CRM_PICKER_TOOL_SET.has(cleanIntKey) && (status === "oauth_authorized" || modalParam === "picker");
        if (status === "success" || status === "oauth_authorized") {
          setFeedback({
            type: "success",
            message: isPickerReturn
              ? `Google account authorised for ${clientParam || "client"}${tenant ? ` (${tenant})` : ""} — select the Google Sheet from Google Drive.`
              : isCrmSourcePickerReturn
                ? `${toolTitle} authorised for ${clientParam || "client"}${tenant ? ` (${tenant})` : ""} — select which pipeline source to sync.`
                : `Successfully connected ${toolTitle} for ${clientParam || "client"}${tenant ? ` (${tenant})` : ""}.`
          });

          if (isCrmSourcePickerReturn) {
            setCrmPickerModalState({
              client: { clientId: clientIdParam || "", clientName: clientParam || "" },
              toolKey: cleanIntKey,
              connectedAccount: tenant || "",
            });
            fetchAllStatus(true, true);
          }

          // Automatically re-open the configuration modal for spreadsheet integrations
          if (integration === "googlesheet" || integration === "excel") {
            const target = String(clientParam || "").toLowerCase().trim();
            const accountEmail = tenant || "";

            // Immediately open modal with verified connected state from OAuth return
            const immediateClient = {
              clientId: clientIdParam || "",
              clientName: clientParam,
              connectedAccount: accountEmail,
              autoOpenPicker: isPickerReturn,
              integrations: {
                [integration]: {
                  connected: true,
                  tool: integration,
                  status: "connected",
                  metadata: {
                    userEmail: accountEmail,
                    accountName: accountEmail ? `${integration === "googlesheet" ? "Google" : "Microsoft"} Account (${accountEmail})` : "Connected Account",
                    tenantName: accountEmail,
                    url: returnedUrl
                  }
                }
              }
            };
            if (integration === "googlesheet") {
              setGoogleSheetModalClient(immediateClient);
            } else if (integration === "excel") {
              setExcelModalClient(immediateClient);
            }

            // Sync with backend status and merge latest sheet config
            fetchAllStatus(true, true).then((clientsList) => {
              const matched = (clientsList || []).find((c) =>
                (clientIdParam && c.clientId === clientIdParam) ||
                String(c.clientName || "").toLowerCase().trim() === target
              );
              if (matched) {
                const mergedClient = {
                  ...matched,
                  connectedAccount: accountEmail,
                  autoOpenPicker: isPickerReturn,
                  integrations: {
                    ...matched.integrations,
                    [integration]: {
                      ...(matched.integrations?.[integration] || {}),
                      connected: true,
                      status: "connected",
                      reconnectRequired: false,
                      metadata: {
                        ...(matched.integrations?.[integration]?.metadata || {}),
                        userEmail: matched.integrations?.[integration]?.metadata?.userEmail || accountEmail,
                        url: returnedUrl || matched.integrations?.[integration]?.metadata?.url || ""
                      }
                    }
                  }
                };
                if (integration === "googlesheet") {
                  setGoogleSheetModalClient((prev) => (prev ? mergedClient : null));
                } else if (integration === "excel") {
                  setExcelModalClient((prev) => (prev ? mergedClient : null));
                }
              }
            });
          }
        } else if (status === "error" || status === "denied") {
          setFeedback({
            type: "error",
            message: errorMsg ? `${toolTitle} connection failed: ${errorMsg}` : `${toolTitle} connection was cancelled or denied.`
          });
        }

        // Clean query parameters from URL
        urlParams.delete("integration");
        urlParams.delete("status");
        urlParams.delete("modal");
        urlParams.delete("url");
        urlParams.delete("tenant");
        urlParams.delete("company");
        urlParams.delete("workspace");
        urlParams.delete("site");
        urlParams.delete("org");
        urlParams.delete("portal");
        urlParams.delete("account");
        urlParams.delete("message");
        urlParams.delete("error");
        urlParams.delete("client");
        urlParams.delete("clientId");
        urlParams.delete("masterSheetId");
        const newSearch = urlParams.toString();
        const newUrl = window.location.pathname + (newSearch ? `?${newSearch}` : "");
        window.history.replaceState({}, "", newUrl);

        // Scroll to the targeted client after brief delay
        if (clientParam) {
          setTimeout(() => {
            const el = document.getElementById(`client-section-${encodeURIComponent(clientParam)}`);
            if (el) {
              el.scrollIntoView({ behavior: "smooth", block: "center" });
              setHighlightedClient(clientParam);
              setTimeout(() => setHighlightedClient(null), 3000);
            }
          }, 400);
        }
      } else if (clientParam) {
        setTimeout(() => {
          const el = document.getElementById(`client-section-${encodeURIComponent(clientParam)}`);
          if (el) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            setHighlightedClient(clientParam);
            setTimeout(() => setHighlightedClient(null), 3000);
          }
        }, 400);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Jump to specific client
  const handleJumpToClient = (clientName) => {
    if (!clientName) return;
    const el = document.getElementById(`client-section-${encodeURIComponent(clientName)}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      setHighlightedClient(clientName);
      setTimeout(() => setHighlightedClient(null), 3000);
    }
  };

  // --------------------------------------------------------------------------
  // CENTRAL ADVISOR XERO ACCOUNT ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectAdvisorXero = () => {
    setRedirectingKey("advisor_xero");
    const params = new URLSearchParams({
      clientKey: "advisor",
      clientName: "Advisor Account",
      mode: "advisor",
      redirectBack: "/pma?nav=integrations"
    });
    navigateToIntegrationConnect(`/api/integrations/xero/connect?${params.toString()}`);
  };

  // --------------------------------------------------------------------------
  // XERO ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectXero = (client, mode = "advisor") => {
    setRedirectingKey(`${client.clientName}_xero`);
    const params = new URLSearchParams({
      ...(client.clientId ? { clientId: client.clientId } : {}),
      clientKey: client.clientName,
      clientName: client.clientName,
      mode,
      redirectBack: `/pma?nav=integrations&client=${encodeURIComponent(client.clientName)}`
    });
    navigateToIntegrationConnect(`/api/integrations/xero/connect?${params.toString()}`);
  };

  const handleDisconnectXero = (client) => {
    const xeroData = client.integrations?.xero || {};
    const isShared = Boolean(xeroData.isSharedGrant);
    const title = isShared ? "Unlink Xero advisor organisation" : "Disconnect Xero integration";
    const message = isShared
      ? `Are you sure you want to unlink ${client.clientName} from the Central Advisor Account? This will not affect other connected clients or your central advisor grant.`
      : `Are you sure you want to disconnect Xero for ${client.clientName}? Active OAuth tokens will be revoked with Xero and purged from the Central Vault.`;

    setDisconnectDialog({
      title,
      message,
      confirmLabel: isShared ? "Unlink client" : "Disconnect & revoke",
      onConfirm: async () => {
        const key = `${client.clientName}_xero_disconnect`;
        setActionLoadingMap((m) => ({ ...m, [key]: true }));
        try {
          const res = await fetch("/api/integrations/xero/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(client.clientId ? { clientId: client.clientId } : {}),
              clientKey: client.clientName,
              clientName: client.clientName
            })
          });
          const data = await res.json();
          if (data.success) {
            setFeedback({
              type: "info",
              message: isShared
                ? `${client.clientName} unlinked from Central Advisor Account.`
                : `Xero disconnected and revoked for ${client.clientName}.`
            });
            await fetchAllStatus(true, true);
          } else {
            setFeedback({ type: "error", message: data.error || "Failed to disconnect." });
          }
        } catch (err) {
          setFeedback({ type: "error", message: err.message });
        } finally {
          setActionLoadingMap((m) => ({ ...m, [key]: false }));
        }
      }
    });
  };

  const handleSwitchTenant = async (client, targetTenantId) => {
    const tid = targetTenantId || selectedTenantsMap[client.clientName];
    if (!tid) return;

    const xeroData = client.integrations?.xero || {};
    const allTenants = [...(xeroData.availableTenants || []), ...(sharedXero?.availableTenants || [])];
    const target = allTenants.find((t) => t.tenantId === tid);
    const targetName = target ? target.tenantName : tid;

    setSwitchingTenantMap((m) => ({ ...m, [client.clientName]: true }));
    try {
      const res = await fetch("/api/integrations/set-tenant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(client.clientId ? { clientId: client.clientId } : {}),
          clientKey: client.clientName,
          clientName: client.clientName,
          tool: "xero",
          tenantId: tid,
          tenantName: targetName
        })
      });
      const data = await res.json();
      if (data.success) {
        setFeedback({ type: "success", message: `Active organisation for ${client.clientName} linked to "${targetName}".` });
        await fetchAllStatus(true, true);
      } else {
        setFeedback({ type: "error", message: data.error || "Failed to switch organisation." });
      }
    } catch (err) {
      setFeedback({ type: "error", message: err.message });
    } finally {
      setSwitchingTenantMap((m) => ({ ...m, [client.clientName]: false }));
    }
  };

  // --------------------------------------------------------------------------
  // QUICKBOOKS ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectQB = (client) => {
    setRedirectingKey(`${client.clientName}_quickbooks`);
    const params = new URLSearchParams({
      ...(client.clientId ? { clientId: client.clientId } : {}),
      clientKey: client.clientName,
      clientName: client.clientName,
      redirectBack: `/pma?nav=integrations&client=${encodeURIComponent(client.clientName)}`
    });
    navigateToIntegrationConnect(`/api/integrations/quickbooks/connect?${params.toString()}`);
  };

  const handleDisconnectQB = (client) => {
    setDisconnectDialog({
      title: "Disconnect QuickBooks integration",
      message: `Are you sure you want to disconnect QuickBooks for ${client.clientName}? Active OAuth tokens will be revoked with Intuit and purged from the Central Vault.`,
      confirmLabel: "Disconnect & revoke",
      onConfirm: async () => {
        const key = `${client.clientName}_quickbooks_disconnect`;
        setActionLoadingMap((m) => ({ ...m, [key]: true }));
        try {
          const res = await fetch("/api/integrations/quickbooks/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(client.clientId ? { clientId: client.clientId } : {}),
              clientKey: client.clientName,
              clientName: client.clientName
            })
          });
          const data = await res.json();
          if (data.success) {
            setFeedback({ type: "info", message: `QuickBooks disconnected and revoked for ${client.clientName}.` });
            await fetchAllStatus(true, true);
          } else {
            setFeedback({ type: "error", message: data.error || "Failed to disconnect." });
          }
        } catch (err) {
          setFeedback({ type: "error", message: err.message });
        } finally {
          setActionLoadingMap((m) => ({ ...m, [key]: false }));
        }
      }
    });
  };

  // --------------------------------------------------------------------------
  // FREEAGENT ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectFreeAgent = (client) => {
    setRedirectingKey(`${client.clientName}_freeagent`);
    const params = new URLSearchParams({
      ...(client.clientId ? { clientId: client.clientId } : {}),
      clientKey: client.clientName,
      clientName: client.clientName,
      redirectBack: `/pma?nav=integrations&client=${encodeURIComponent(client.clientName)}`
    });
    navigateToIntegrationConnect(`/api/integrations/freeagent/connect?${params.toString()}`);
  };

  const handleDisconnectFreeAgent = (client) => {
    setDisconnectDialog({
      title: "Disconnect FreeAgent integration",
      message: `Are you sure you want to disconnect FreeAgent for ${client.clientName}? Encrypted OAuth tokens will be purged from the Central Vault.`,
      confirmLabel: "Disconnect",
      onConfirm: async () => {
        const key = `${client.clientName}_freeagent_disconnect`;
        setActionLoadingMap((m) => ({ ...m, [key]: true }));
        try {
          const res = await fetch("/api/integrations/freeagent/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(client.clientId ? { clientId: client.clientId } : {}),
              clientKey: client.clientName,
              clientName: client.clientName
            })
          });
          const data = await res.json();
          if (data.success) {
            setFeedback({ type: "info", message: `FreeAgent disconnected for ${client.clientName}.` });
            await fetchAllStatus(true, true);
          } else {
            setFeedback({ type: "error", message: data.error || "Failed to disconnect." });
          }
        } catch (err) {
          setFeedback({ type: "error", message: err.message });
        } finally {
          setActionLoadingMap((m) => ({ ...m, [key]: false }));
        }
      }
    });
  };

  // --------------------------------------------------------------------------
  // SAGE ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectSage = (client) => {
    setRedirectingKey(`${client.clientName}_sage`);
    const params = new URLSearchParams({
      ...(client.clientId ? { clientId: client.clientId } : {}),
      clientKey: client.clientName,
      clientName: client.clientName,
      redirectBack: `/pma?nav=integrations&client=${encodeURIComponent(client.clientName)}`
    });
    navigateToIntegrationConnect(`/api/integrations/sage/connect?${params.toString()}`);
  };

  const handleDisconnectSage = (client) => {
    setDisconnectDialog({
      title: "Disconnect Sage integration",
      message: `Are you sure you want to disconnect Sage for ${client.clientName}? Encrypted OAuth tokens will be purged from the Central Vault.`,
      confirmLabel: "Disconnect",
      onConfirm: async () => {
        const key = `${client.clientName}_sage_disconnect`;
        setActionLoadingMap((m) => ({ ...m, [key]: true }));
        try {
          const res = await fetch("/api/integrations/sage/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(client.clientId ? { clientId: client.clientId } : {}),
              clientKey: client.clientName,
              clientName: client.clientName
            })
          });
          const data = await res.json();
          if (data.success) {
            setFeedback({ type: "info", message: `Sage disconnected for ${client.clientName}.` });
            await fetchAllStatus(true, true);
          } else {
            setFeedback({ type: "error", message: data.error || "Failed to disconnect." });
          }
        } catch (err) {
          setFeedback({ type: "error", message: err.message });
        } finally {
          setActionLoadingMap((m) => ({ ...m, [key]: false }));
        }
      }
    });
  };

  const handleSwitchSageBusiness = async (client, tenantId, tenantName) => {
    const key = `${client.clientName}_sage_switch`;
    setActionLoadingMap((m) => ({ ...m, [key]: true }));
    try {
      const res = await fetch("/api/integrations/set-tenant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(client.clientId ? { clientId: client.clientId } : {}),
          clientKey: client.clientName,
          tool: "sage",
          tenantId,
          tenantName
        })
      });
      const data = await res.json();
      if (data.success) {
        setFeedback({ type: "info", message: `Switched active Sage business for ${client.clientName} to ${tenantName || tenantId}.` });
        await fetchAllStatus(true, true);
      } else {
        setFeedback({ type: "error", message: data.error || "Failed to switch Sage business." });
      }
    } catch (err) {
      setFeedback({ type: "error", message: err.message });
    } finally {
      setActionLoadingMap((m) => ({ ...m, [key]: false }));
    }
  };

  // --------------------------------------------------------------------------
  // CRM TOOLS ACTIONS
  // --------------------------------------------------------------------------
  const handleConnectCrm = (client, toolKey, extraParams = {}) => {
    if (toolKey === "googlesheet") {
      setGoogleSheetModalClient(client);
      return;
    }
    if (toolKey === "excel") {
      setExcelModalClient(client);
      return;
    }
    setRedirectingKey(`${client.clientName}_${toolKey}`);
    const params = new URLSearchParams({
      ...(client.clientId ? { clientId: client.clientId } : {}),
      clientKey: client.clientName,
      clientName: client.clientName,
      redirectBack: `/pma?nav=integrations&client=${encodeURIComponent(client.clientName)}`
    });
    if (toolKey === "zoho" && extraParams?.dc) {
      params.set("dc", String(extraParams.dc));
    }
    navigateToIntegrationConnect(`/api/integrations/${toolKey}/connect?${params.toString()}`);
  };

  const handleConfigureCrm = (client, toolKey) => {
    if (toolKey === "googlesheet") {
      setGoogleSheetModalClient(client);
      return;
    }
    if (toolKey === "excel") {
      setExcelModalClient(client);
      return;
    }
    if (CRM_PICKER_TOOL_SET.has(String(toolKey || "").toLowerCase())) {
      setCrmPickerModalState({
        client,
        toolKey: String(toolKey).toLowerCase(),
        connectedAccount: client?.integrations?.[toolKey]?.tenantName || client?.integrations?.[toolKey]?.accountName || "",
      });
    }
  };

  const handleDisconnectCrm = (client, toolKey) => {
    const cfg = CRM_TOOLS_CONFIG[toolKey] || { name: toolKey };
    setDisconnectDialog({
      title: `Disconnect ${cfg.name} integration`,
      message: `Are you sure you want to disconnect ${cfg.name} for ${client.clientName}? Stored connection credentials and access tokens will be purged from the Central Vault.`,
      confirmLabel: "Disconnect & purge",
      onConfirm: async () => {
        const key = `${client.clientName}_${toolKey}_disconnect`;
        setActionLoadingMap((m) => ({ ...m, [key]: true }));
        try {
          const res = await fetch(`/api/integrations/${toolKey}/disconnect`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(client.clientId ? { clientId: client.clientId } : {}),
              clientKey: client.clientName,
              clientName: client.clientName
            })
          });
          const data = await res.json();
          if (data.success) {
            setFeedback({ type: "info", message: `${cfg.name} disconnected for ${client.clientName}.` });
            await fetchAllStatus(true, true);
          } else {
            setFeedback({ type: "error", message: data.error || "Failed to disconnect." });
          }
        } catch (err) {
          setFeedback({ type: "error", message: err.message });
        } finally {
          setActionLoadingMap((m) => ({ ...m, [key]: false }));
        }
      }
    });
  };

  // --------------------------------------------------------------------------
  // TEST TOKEN BROKER (FOR ANY TOOL)
  // --------------------------------------------------------------------------
  const handleTestToken = async (client, toolKey) => {
    const testKey = `${client.clientName}_${toolKey}`;
    setBrokerTestingMap((m) => ({ ...m, [testKey]: true }));
    setBrokerResultsMap((m) => ({ ...m, [testKey]: null }));
    try {
      const q = new URLSearchParams({
        tool: toolKey,
        clientKey: client.clientName,
        verify: "true"
      });
      if (client.clientId) {
        q.set("clientId", client.clientId);
      }
      const res = await fetch(`/api/integrations/token?${q.toString()}`);
      const rawText = await res.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (parseErr) {
        throw new Error(`Server returned HTTP ${res.status} (${res.statusText || "Error"}): ${rawText.slice(0, 120)}`);
      }
      setBrokerResultsMap((m) => ({ ...m, [testKey]: data }));
      // Automatically refresh statuses so the card badge (and attention count) update in real time
      await fetchAllStatus(true, true);
    } catch (err) {
      setBrokerResultsMap((m) => ({ ...m, [testKey]: { success: false, error: err.message } }));
    } finally {
      setBrokerTestingMap((m) => ({ ...m, [testKey]: false }));
    }
  };

  // --------------------------------------------------------------------------
  // SPREADSHEET SOURCE TEST ACTIONS (Google Sheet / Excel)
  // --------------------------------------------------------------------------
  const handleTestSource = async (client, category, toolName) => {
    const testKey = `${client.clientName}_${category}`;
    setSourceTestingMap((m) => ({ ...m, [testKey]: true }));
    setSourceResultsMap((m) => ({ ...m, [testKey]: null }));
    try {
      const q = new URLSearchParams({
        ...(client.clientId ? { clientId: client.clientId } : {}),
        clientKey: client.clientName,
        tool: toolName || "",
        category: String(category).toLowerCase()
      });
      const res = await fetch(`/api/integrations/test-source?${q.toString()}`);
      const data = await res.json();
      setSourceResultsMap((m) => ({ ...m, [testKey]: data }));
    } catch (err) {
      setSourceResultsMap((m) => ({ ...m, [testKey]: { success: false, error: err.message } }));
    } finally {
      setSourceTestingMap((m) => ({ ...m, [testKey]: false }));
    }
  };

  // --------------------------------------------------------------------------
  // LIVE VERIFICATION ACROSS ALL ACTIVE INTEGRATIONS
  // --------------------------------------------------------------------------
  const handleVerifyAllActive = async () => {
    if (verifyingAll) return;
    setVerifyingAll(true);
    setFeedback({ type: "info", message: "Running live API verification probes across all active integration tokens..." });

    try {
      const tasks = [];
      for (const client of clientsData) {
        // Accounting Tool
        const accTool = getAccountingToolType(client.accountingTool, client.integrations);
        if (accTool !== "none" && client.integrations?.[accTool]?.connected) {
          tasks.push({
            client,
            toolKey: accTool,
            toolName: accTool === "quickbooks" ? "QuickBooks" : accTool === "freeagent" ? "FreeAgent" : accTool === "sage" ? "Sage" : "Xero",
          });
        }
        // CRM Tool
        const crmTool = getCrmToolType(client.crmTool, client.integrations);
        if (CRM_TOOLS_CONFIG[crmTool] && client.integrations?.[crmTool]?.connected) {
          tasks.push({ client, toolKey: crmTool, toolName: CRM_TOOLS_CONFIG[crmTool]?.name || crmTool.toUpperCase() });
        }
      }

      if (tasks.length === 0) {
        setFeedback({ type: "info", message: "No active integrations configured to verify." });
        setVerifyingAll(false);
        return;
      }

      let passed = 0;
      const failed = [];
      const queue = [...tasks];
      const concurrency = Math.min(5, Math.max(1, queue.length));

      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (queue.length > 0) {
            const item = queue.shift();
            if (!item) break;
            const { client, toolKey, toolName } = item;
            const testKey = `${client.clientName}_${toolKey}`;
            setBrokerTestingMap((m) => ({ ...m, [testKey]: true }));
            try {
              const q = new URLSearchParams({
                tool: toolKey,
                clientKey: client.clientName,
                verify: "true"
              });
              if (client.clientId) q.set("clientId", client.clientId);
              const res = await fetch(`/api/integrations/token?${q.toString()}`);
              const data = await res.json();
              setBrokerResultsMap((m) => ({ ...m, [testKey]: data }));
              if (data.verified || (res.ok && data.success)) {
                passed++;
              } else {
                failed.push(`${client.clientName} (${toolName})`);
              }
            } catch (err) {
              setBrokerResultsMap((m) => ({ ...m, [testKey]: { success: false, error: err.message } }));
              failed.push(`${client.clientName} (${toolName})`);
            } finally {
              setBrokerTestingMap((m) => ({ ...m, [testKey]: false }));
            }
          }
        })
      );

      // Re-fetch all statuses so cards update in real time
      await fetchAllStatus(true, true);

      if (failed.length === 0) {
        setFeedback({
          type: "success",
          message: `Successfully verified all ${passed} active integration tokens against provider APIs.`
        });
      } else {
        setFeedback({
          type: "error",
          message: `Live verification complete: ${passed} healthy, ${failed.length} failed (${failed.join(", ")}). Re-authorization required.`
        });
      }
    } catch (err) {
      setFeedback({ type: "error", message: `Verification error: ${err.message}` });
    } finally {
      setVerifyingAll(false);
    }
  };

  // --------------------------------------------------------------------------
  // FILTERING & METRICS
  // --------------------------------------------------------------------------
  const filteredClients = useMemo(() => {
    let list = clientsData;
    if (managedClient?.clientName) {
      list = list.filter((c) => c.clientName?.toLowerCase() === managedClient.clientName.toLowerCase());
    }
    if (!searchTerm.trim()) return list;
    const term = searchTerm.toLowerCase().trim();
    return list.filter((c) => {
      const matchName = c.clientName?.toLowerCase().includes(term);
      const matchAcc = c.accountingTool?.toLowerCase().includes(term);
      const matchCrm = c.crmTool?.toLowerCase().includes(term);
      const matchId = c.clientId?.toLowerCase().includes(term);
      return matchName || matchAcc || matchCrm || matchId;
    });
  }, [clientsData, searchTerm, managedClient]);

  const metrics = useMemo(() => {
    const total = clientsData.length;
    let accountingConnected = 0;
    let crmConnected = 0;

    for (const c of clientsData) {
      const accTool = getAccountingToolType(c.accountingTool, c.integrations);
      const crmTool = getCrmToolType(c.crmTool, c.integrations);

      const accInt = c.integrations?.[accTool];
      if (accInt?.connected) accountingConnected++;

      const crmInt = c.integrations?.[crmTool];
      if (
        crmInt?.connected &&
        !crmInt?.reconnectRequired &&
        crmInt?.hasLinkedSource !== false &&
        crmInt?.metadata?.awaitingSourceSelection !== true
      ) {
        crmConnected++;
      }
    }

    const attentionCount = calculateIntegrationsAttentionCount(clientsData, sharedXero, managedClient?.clientName);

    return { total, accountingConnected, crmConnected, attentionCount };
  }, [clientsData, sharedXero, managedClient]);

  if (loading) {
    return <PmaIntegrationsSkeleton />;
  }

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
      {/* ── TOP HEADER ──────────────────────────────────────────────────────── */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "20px",
          flexWrap: "wrap",
          gap: "16px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
        }}
      >
        <div>
          <h1 style={{ fontSize: "var(--pma-text-title, 20px)", fontWeight: "700", color: "#0f172a", margin: "0 0 4px 0", display: "flex", alignItems: "center", gap: "10px" }}>
            <span>Integrations</span>
          </h1>
          <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748b" }}>
            Manage connections with third-party accounting and CRM tools
          </p>
        </div>

        {/* Global Action & Refresh */}
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <button
            onClick={handleVerifyAllActive}
            title="Live-verify all active client tokens directly with provider APIs"
            disabled={loading || verifyingAll}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "8px 14px",
              borderRadius: "8px",
              border: "1px solid #93c5fd",
              background: "#eff6ff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
              color: "#1d4ed8",
              boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
            }}
          >
            <span>{verifyingAll ? "..." : "↻"}</span>
            <span>{verifyingAll ? "Verifying all..." : "Verify all active"}</span>
          </button>
          <button
            onClick={() => fetchAllStatus(false, true)}
            title={isAdmin ? "Refresh all client integrations (force live sync from Google Sheets)" : "Refresh all client integrations"}
            disabled={loading || verifyingAll}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "8px 14px",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
              color: "#334155",
              boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
            }}
          >
            <span>{loading ? "..." : "↻"}</span>
            <span>{loading ? "Refreshing..." : "Refresh all"}</span>
          </button>
        </div>
      </div>

      {/* ── METRICS SUMMARY PILLS ───────────────────────────────────────────── */}
      {!loading && !managedClient && (
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", marginBottom: "20px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 14px", borderRadius: "10px", background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: "var(--pma-text-sm, 12px)" }}>
            <span style={{ color: "#64748b", fontWeight: "600" }}>Total clients:</span>
            <span style={{ fontWeight: "700", color: "#0f172a" }}>{metrics.total}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 14px", borderRadius: "10px", background: "#f0fdf4", border: "1px solid #bbf7d0", fontSize: "var(--pma-text-sm, 12px)" }}>
            <span style={{ color: "#166534", fontWeight: "600" }}>Accounting active:</span>
            <span style={{ fontWeight: "700", color: "#15803d" }}>{metrics.accountingConnected} / {metrics.total}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 14px", borderRadius: "10px", background: "#eff6ff", border: "1px solid #bfdbfe", fontSize: "var(--pma-text-sm, 12px)" }}>
            <span style={{ color: "#1e40af", fontWeight: "600" }}>CRM active:</span>
            <span style={{ fontWeight: "700", color: "#1d4ed8" }}>{metrics.crmConnected} / {metrics.total}</span>
          </div>
          {metrics.attentionCount > 0 ? (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 14px", borderRadius: "10px", background: "#fef2f2", border: "1px solid #fecaca", fontSize: "var(--pma-text-sm, 12px)" }}>
              <span style={{ color: "#991b1b", fontWeight: "700" }}>Attention required:</span>
              <span style={{ fontWeight: "700", color: "#dc2626" }}>{metrics.attentionCount}</span>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 14px", borderRadius: "10px", background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              <span>✓ All active tokens healthy</span>
            </div>
          )}
        </div>
      )}

      {/* ── CLIENTS LIST / ACCORDION ────────────────────────────────────────── */}

      {/* ── CENTRAL ADVISOR XERO ACCOUNT BANNER ─────────────────────────────── */}
      {isAdmin && !managedClient && (
        <div
          style={{
            background: sharedXero?.connected ? "linear-gradient(135deg, #f0fdf4 0%, #ffffff 100%)" : "linear-gradient(135deg, #f8fafc 0%, #ffffff 100%)",
            borderRadius: "14px",
            border: `1px solid ${sharedXero?.connected ? "#bbf7d0" : "#e2e8f0"}`,
            padding: "16px 20px",
            marginBottom: "22px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "14px"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "14px", maxWidth: "880px" }}>
            <div
              style={{
                width: "44px",
                height: "44px",
                borderRadius: "10px",
                background: "rgba(0, 180, 216, 0.12)",
                color: "#00b4d8",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "22px",
                fontWeight: "800",
                flexShrink: 0
              }}
            >
              X
            </div>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginBottom: "4px" }}>
                <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
                  Central advisor Xero account
                </h2>
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "700",
                    padding: "2px 9px",
                    borderRadius: "20px",
                    background: sharedXero?.reconnectRequired ? "#fee2e2" : sharedXero?.connected ? "#dcfce7" : "#f1f5f9",
                    color: sharedXero?.reconnectRequired ? "#dc2626" : sharedXero?.connected ? "#15803d" : "#64748b"
                  }}
                >
                  {sharedXero?.reconnectRequired ? "Re-auth required" : sharedXero?.connected ? "Active & auto-refreshing" : "Not connected"}
                </span>
                {sharedXero?.connected && sharedXero?.hasAttachmentScope && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: "600",
                      padding: "2px 9px",
                      borderRadius: "20px",
                      background: "#e0f2fe",
                      color: "#0369a1",
                      border: "1px solid #bae6fd"
                    }}
                  >
                    Bill attachments enabled
                  </span>
                )}
              </div>
              <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "1.4" }}>
                Your advisor account powers multiple client organisations in Pulse through a single consolidated OAuth grant, ensuring tokens refresh smoothly without cross-client session conflicts.
              </p>
              {sharedXero?.connected && !sharedXero?.hasAttachmentScope && (
                <div
                  style={{
                    marginTop: "8px",
                    padding: "6px 10px",
                    borderRadius: "6px",
                    background: "#f0f9ff",
                    border: "1px solid #bae6fd",
                    color: "#0369a1",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    lineHeight: "1.4"
                  }}
                >
                  Re-authorise the central advisor account once to enable viewing attached supplier bills from Xero for advisor-linked clients.
                </div>
              )}
              {sharedXero?.connected && sharedXero?.availableTenants && sharedXero.availableTenants.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#475569" }}>
                    Linked organisations ({sharedXero.availableTenants.length}):
                  </span>
                  {sharedXero.availableTenants.map((t) => (
                    <span
                      key={t.tenantId}
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        padding: "2px 8px",
                        borderRadius: "6px",
                        background: "#e0f2fe",
                        color: "#0369a1",
                        fontWeight: "500"
                      }}
                    >
                      {t.tenantName}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div>
            <button
              onClick={handleConnectAdvisorXero}
              disabled={redirectingKey === "advisor_xero"}
              style={{
                padding: "9px 16px",
                borderRadius: "8px",
                border: "none",
                background: "#00b4d8",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "600",
                cursor: redirectingKey === "advisor_xero" ? "wait" : "pointer",
                boxShadow: "0 1px 2px rgba(0, 180, 216, 0.2)",
                display: "flex",
                alignItems: "center",
                gap: "6px",
                whiteSpace: "nowrap"
              }}
            >
              {redirectingKey === "advisor_xero" ? (
                <><Spinner size={12} color="#fff" /><span>Redirecting...</span></>
              ) : (
                <><span>{sharedXero?.connected ? "Re-authorise advisor Xero" : "Connect advisor Xero"}</span></>
              )}
            </button>
          </div>
        </div>
      )}

      {/* ── SEARCH & JUMP NAVIGATION BAR ─────────────────────────────────────── */}
      {!managedClient && (
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "12px 18px",
            border: "1px solid #e2e8f0",
            marginBottom: "24px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "12px",
            boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flex: 1, minWidth: "260px" }}>
            
            <DeferredSearchInput
              type="text"
              placeholder={isAdmin ? "Search clients by name, accounting tool, CRM, or sheet ID..." : "Search clients by name, accounting tool, or CRM..."}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              wrapperStyle={{ flex: 1 }}
              style={{
                width: "100%",
                padding: "7px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                outline: "none"
              }}
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm("")}
                style={{
                  background: "none",
                  border: "none",
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "4px 8px"
                }}
              >
                Clear
              </button>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <label htmlFor="jump-to-client" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>
              Jump to client:
            </label>
            <select
              id="jump-to-client"
              defaultValue=""
              onChange={(e) => {
                handleJumpToClient(e.target.value);
                e.target.value = "";
              }}
              style={{
                padding: "7px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                fontWeight: "600",
                color: "#0f172a",
                background: "#ffffff",
                cursor: "pointer",
                minWidth: "220px",
                outline: "none"
              }}
            >
              <option value="" disabled>Select client ({clientsData.length})...</option>
              {clientsData.map((c) => (
                <option key={c.clientName} value={c.clientName}>
                  {c.clientName} {c.isSetupMode ? "(setup)" : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* ── CLIENTS STREAM (ORDERED DOWN THE PAGE) ───────────────────────────── */}
      {filteredClients.length === 0 ? (
        <div style={{ padding: "40px 20px", textAlign: "center", background: "#f8fafc", borderRadius: "12px", border: "1px dashed #cbd5e1", color: "#64748b" }}>
          
          <p style={{ margin: 0, fontWeight: "600" }}>No clients matched &quot;{searchTerm}&quot;.</p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "28px" }}>
          {filteredClients.map((client) => {
            const accToolType = getAccountingToolType(client.accountingTool, client.integrations);
            const crmToolType = getCrmToolType(client.crmTool, client.integrations);
            const isHighlighted = highlightedClient === client.clientName;

            return (
              <div
                key={client.clientName}
                id={`client-section-${encodeURIComponent(client.clientName)}`}
                style={{
                  background: "#ffffff",
                  borderRadius: "16px",
                  border: isHighlighted ? "2px solid #0284c7" : "1px solid #e2e8f0",
                  boxShadow: isHighlighted ? "0 0 0 4px rgba(2, 132, 199, 0.15), 0 2px 6px rgba(0,0,0,0.06)" : "0 1px 3px rgba(0,0,0,0.04)",
                  padding: "22px 24px",
                  display: "flex",
                  flexDirection: "row",
                  alignItems: "stretch",
                  gap: "24px",
                  transition: "all 0.3s ease",
                  flexWrap: "wrap"
                }}
              >
                {/* ── LEFT COLUMN: CLIENT IDENTITY & SETUP CONTROLS (~25% width) ── */}
                <div
                  style={{
                    width: "24%",
                    minWidth: "220px",
                    maxWidth: "280px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    paddingRight: "16px",
                    borderRight: "1px solid #f1f5f9"
                  }}
                >
                  <div>
                    <h2
                      style={{
                        margin: "0 0 10px 0",
                        fontSize: "var(--pma-text-title, 20px)",
                        fontWeight: "800",
                        color: "#0f172a",
                        lineHeight: "1.25",
                        wordBreak: "break-word"
                      }}
                    >
                      {client.clientName}
                    </h2>

                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "12px" }}>
                      {client.isSetupMode ? (
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: "700",
                            padding: "3px 9px",
                            borderRadius: "12px",
                            background: "#fef3c7",
                            color: "#b45309",
                            border: "1px solid #fde68a"
                          }}
                        >
                          Setup mode
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: "600",
                            padding: "3px 9px",
                            borderRadius: "12px",
                            background: "#f1f5f9",
                            color: "#475569"
                          }}
                        >
                          Active client
                        </span>
                      )}

                      {isAdmin && client.clientId && (
                        <span
                          title={`Client ID: ${client.clientId}`}
                          style={{
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontFamily: "monospace",
                            color: "#64748b",
                            background: "#f8fafc",
                            padding: "2px 7px",
                            borderRadius: "4px",
                            border: "1px solid #e2e8f0"
                          }}
                        >
                          {client.clientId.slice(0, 8)}
                        </span>
                      )}
                    </div>
                  </div>

                  {isAdmin && (
                    <div style={{ marginTop: "16px" }}>
                      <Link
                        href={`/pma?nav=settings&client=${encodeURIComponent(client.clientName)}&section=main&subsection=integration-tools`}
                        title="Configure integration tools in client settings"
                        style={{
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: "600",
                          color: "#0369a1",
                          textDecoration: "none",
                          padding: "6px 12px",
                          borderRadius: "7px",
                          background: "#f0f9ff",
                          border: "1px solid #bae6fd",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px"
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="12" cy="12" r="3" />
                          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                        </svg>
                        <span>Settings</span>
                      </Link>
                    </div>
                  )}
                </div>

                {/* ── RIGHT AREA: ACCOUNTING & CRM TOOL BOXES (~75% width) ── */}
                <div
                  style={{
                    flex: 1,
                    minWidth: "320px",
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
                    gap: "20px"
                  }}
                >
                  {/* ── COLUMN 1: ACCOUNTING TOOL BOX ─────────────────────────── */}
                  <div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", textTransform: "uppercase", letterSpacing: "0.5px", color: "#64748b", fontWeight: "700", marginBottom: "8px", display: "flex", alignItems: "center", gap: "6px" }}>
                      
                      <span>Accounting tool</span>
                      <span style={{ color: "#94a3b8", textTransform: "none", letterSpacing: "normal" }}>({formatAccountingToolDisplay(client.accountingTool, "None")})</span>
                    </div>

                    {accToolType === "xero" ? (
                      <XeroCard
                        client={client}
                        sharedXero={sharedXero}
                        selectedTenantId={selectedTenantsMap[client.clientName]}
                        onSelectTenant={(tid) => setSelectedTenantsMap((m) => ({ ...m, [client.clientName]: tid }))}
                        onSwitchTenant={(tid) => handleSwitchTenant(client, tid)}
                        switchingTenant={Boolean(switchingTenantMap[client.clientName])}
                        onConnect={(mode) => handleConnectXero(client, mode)}
                        redirecting={redirectingKey === `${client.clientName}_xero`}
                        onDisconnect={() => handleDisconnectXero(client)}
                        actionLoading={Boolean(actionLoadingMap[`${client.clientName}_xero_disconnect`])}
                        onTestToken={() => handleTestToken(client, "xero")}
                        brokerTesting={Boolean(brokerTestingMap[`${client.clientName}_xero`])}
                        brokerTestResult={isAdmin ? brokerResultsMap[`${client.clientName}_xero`] : null}
                      />
                    ) : accToolType === "quickbooks" ? (
                      <QuickBooksCard
                        client={client}
                        onConnect={() => handleConnectQB(client)}
                        redirecting={redirectingKey === `${client.clientName}_quickbooks`}
                        onDisconnect={() => handleDisconnectQB(client)}
                        actionLoading={Boolean(actionLoadingMap[`${client.clientName}_quickbooks_disconnect`])}
                        onTestToken={() => handleTestToken(client, "quickbooks")}
                        brokerTesting={Boolean(brokerTestingMap[`${client.clientName}_quickbooks`])}
                        brokerTestResult={isAdmin ? brokerResultsMap[`${client.clientName}_quickbooks`] : null}
                      />
                    ) : accToolType === "freeagent" ? (
                      <FreeAgentCard
                        client={client}
                        onConnect={() => handleConnectFreeAgent(client)}
                        redirecting={redirectingKey === `${client.clientName}_freeagent`}
                        onDisconnect={() => handleDisconnectFreeAgent(client)}
                        actionLoading={Boolean(actionLoadingMap[`${client.clientName}_freeagent_disconnect`])}
                        onTestToken={() => handleTestToken(client, "freeagent")}
                        brokerTesting={Boolean(brokerTestingMap[`${client.clientName}_freeagent`])}
                        brokerTestResult={isAdmin ? brokerResultsMap[`${client.clientName}_freeagent`] : null}
                      />
                    ) : SAGE_ACCOUNTING_UI_ENABLED && accToolType === "sage" ? (
                      <SageCard
                        client={client}
                        isAdmin={isAdmin}
                        canManageClient={canManageClient}
                        onConnect={() => handleConnectSage(client)}
                        redirecting={redirectingKey === `${client.clientName}_sage`}
                        onDisconnect={() => handleDisconnectSage(client)}
                        onSwitchBusiness={(tid, tname) => handleSwitchSageBusiness(client, tid, tname)}
                        actionLoading={Boolean(actionLoadingMap[`${client.clientName}_sage_disconnect`] || actionLoadingMap[`${client.clientName}_sage_switch`])}
                        onTestToken={() => handleTestToken(client, "sage")}
                        brokerTesting={Boolean(brokerTestingMap[`${client.clientName}_sage`])}
                        brokerTestResult={isAdmin ? brokerResultsMap[`${client.clientName}_sage`] : null}
                      />
                    ) : (
                      <EmptyToolCard
                        category="Accounting"
                        configuredName={client.accountingTool}
                        client={client}
                        isAdmin={isAdmin}
                        automationHealth={client.automationHealth}
                        onTestSource={handleTestSource}
                        sourceTesting={Boolean(sourceTestingMap[`${client.clientName}_Accounting`])}
                        sourceTestResult={sourceResultsMap[`${client.clientName}_Accounting`]}
                      />
                    )}
                  </div>

                  {/* ── COLUMN 2: CRM TOOL BOX ─────────────────────────────────── */}
                  <div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", textTransform: "uppercase", letterSpacing: "0.5px", color: "#64748b", fontWeight: "700", marginBottom: "8px", display: "flex", alignItems: "center", gap: "6px" }}>
                      
                      <span>CRM tool</span>
                      <span style={{ color: "#94a3b8", textTransform: "none", letterSpacing: "normal" }}>
                        ({String(client.crmTool || "").toLowerCase().includes("sheet")
                          ? "Google Sheet"
                          : String(client.crmTool || "").toLowerCase().includes("excel")
                            ? "Excel"
                            : String(client.crmTool || "").toLowerCase() === "zoho"
                              ? "Zoho CRM"
                              : client.crmTool || "None"})
                      </span>
                    </div>

                    {CRM_TOOLS_CONFIG[crmToolType] ? (
                      <CrmCard
                        client={client}
                        toolKey={crmToolType}
                        config={CRM_TOOLS_CONFIG[crmToolType]}
                        onConnect={(extraParams) => handleConnectCrm(client, crmToolType, extraParams)}
                        redirecting={redirectingKey === `${client.clientName}_${crmToolType}`}
                        onConfigure={() => handleConfigureCrm(client, crmToolType)}
                        onDisconnect={() => handleDisconnectCrm(client, crmToolType)}
                        actionLoading={Boolean(actionLoadingMap[`${client.clientName}_${crmToolType}_disconnect`])}
                        onTestToken={() => handleTestToken(client, crmToolType)}
                        brokerTesting={Boolean(brokerTestingMap[`${client.clientName}_${crmToolType}`])}
                        brokerTestResult={isAdmin ? brokerResultsMap[`${client.clientName}_${crmToolType}`] : null}
                      />
                    ) : (
                      <EmptyToolCard
                        category="CRM"
                        configuredName={client.crmTool}
                        client={client}
                        isAdmin={isAdmin}
                        automationHealth={client.automationHealth}
                        onTestSource={handleTestSource}
                        sourceTesting={Boolean(sourceTestingMap[`${client.clientName}_CRM`])}
                        sourceTestResult={sourceResultsMap[`${client.clientName}_CRM`]}
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ── FOOTER ARCHITECTURE NOTE ────────────────────────────────────────── */}
      {isAdmin && (
        <div style={{ marginTop: "32px", background: "#f8fafc", borderRadius: "12px", border: "1px solid #e2e8f0", padding: "16px 20px" }}>
          <h4 style={{ margin: "0 0 6px 0", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "700", color: "#0f172a" }}>
            Vault & broker architecture
          </h4>
          <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: "1.6" }}>
            All credentials are encrypted with AES-256-GCM in Redis. Google Apps Script queries <code style={{ background: "#e2e8f0", padding: "2px 5px", borderRadius: "4px" }}>/api/integrations/token</code> during automated sync cycles using client-specific tokens. When any connection is authorised, automated notifications are immediately sent to all Admins and assigned Client Managers.
          </p>
        </div>
      )}

      {/* ── BESPOKE PULSE DISCONNECT CONFIRMATION MODAL ────────────── */}
      {disconnectDialog && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(15, 23, 42, 0.6)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
          }}
          onClick={() => !disconnectDialog.loading && setDisconnectDialog(null)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "16px",
              width: "100%",
              maxWidth: "460px",
              display: "flex",
              flexDirection: "column",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
              border: "1px solid #e2e8f0",
              overflow: "hidden"
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div
              style={{
                padding: "18px 24px",
                borderBottom: "1px solid #f1f5f9",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                background: "#f8fafc"
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                <div
                  style={{
                    width: "36px",
                    height: "36px",
                    borderRadius: "10px",
                    background: "#fef2f2",
                    color: "#dc2626",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0
                  }}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                </div>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
                  {disconnectDialog.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !disconnectDialog.loading && setDisconnectDialog(null)}
                style={{
                  background: "none",
                  border: "none",
                  fontSize: "var(--pma-text-xl, 18px)",
                  color: "#94a3b8",
                  cursor: "pointer",
                  padding: "4px 8px"
                }}
              >
                ✕
              </button>
            </div>

            {/* Content */}
            <div style={{ padding: "20px 24px" }}>
              <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", color: "#475569", lineHeight: "1.55" }}>
                {disconnectDialog.message}
              </p>
            </div>

            {/* Actions */}
            <div
              style={{
                padding: "14px 24px",
                background: "#f8fafc",
                borderTop: "1px solid #f1f5f9",
                display: "flex",
                justifyContent: "flex-end",
                gap: "10px"
              }}
            >
              <button
                type="button"
                disabled={disconnectDialog.loading}
                onClick={() => setDisconnectDialog(null)}
                style={{
                  padding: "8px 16px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: "600",
                  cursor: disconnectDialog.loading ? "not-allowed" : "pointer"
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={disconnectDialog.loading}
                onClick={async () => {
                  setDisconnectDialog((prev) => ({ ...prev, loading: true }));
                  try {
                    await disconnectDialog.onConfirm();
                  } finally {
                    setDisconnectDialog(null);
                  }
                }}
                style={{
                  padding: "8px 16px",
                  borderRadius: "8px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: "600",
                  cursor: disconnectDialog.loading ? "wait" : "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {disconnectDialog.loading ? <><Spinner size={12} color="#fff" /> Disconnecting...</> : (disconnectDialog.confirmLabel || "Disconnect")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── GOOGLE SHEET LINK MODAL ────────────────────────────────────── */}
      {googleSheetModalClient && (
        <GoogleSheetLinkModal
          isOpen={Boolean(googleSheetModalClient)}
          onClose={() => setGoogleSheetModalClient(null)}
          client={googleSheetModalClient}
          clientId={googleSheetModalClient.clientId || ""}
          clientName={googleSheetModalClient.clientName}
          currentConfig={googleSheetModalClient.integrations?.googlesheet}
          connectedAccount={googleSheetModalClient.connectedAccount || ""}
          autoOpenPicker={Boolean(googleSheetModalClient.autoOpenPicker)}
          redirectBack="/pma?nav=integrations"
          onSuccess={async () => {
            await fetchAllStatus(true, true);
            setFeedback({
              type: "success",
              message: `Successfully linked Google Sheet CRM for ${googleSheetModalClient.clientName}.`
            });
          }}
        />
      )}

      {/* ── MICROSOFT EXCEL LINK MODAL ─────────────────────────────────── */}
      {excelModalClient && (
        <ExcelLinkModal
          isOpen={Boolean(excelModalClient)}
          onClose={() => setExcelModalClient(null)}
          client={excelModalClient}
          pulseClientId={excelModalClient.clientId || ""}
          clientName={excelModalClient.clientName}
          currentConfig={excelModalClient.integrations?.excel}
          redirectBack="/pma?nav=integrations"
          onSuccess={async () => {
            await fetchAllStatus(true, true);
            setFeedback({
              type: "success",
              message: `Successfully linked Microsoft Excel CRM for ${excelModalClient.clientName}.`
            });
          }}
        />
      )}

      {/* ── CRM SOURCE / PIPELINE PICKER MODAL ─────────────────────────── */}
      {crmPickerModalState && (
        <CrmSourcePickerModal
          isOpen={Boolean(crmPickerModalState)}
          onClose={() => setCrmPickerModalState(null)}
          toolKey={crmPickerModalState.toolKey}
          clientId={crmPickerModalState.client?.clientId || ""}
          clientName={crmPickerModalState.client?.clientName || ""}
          connectedAccount={crmPickerModalState.connectedAccount || ""}
          redirectBack={`/pma?nav=integrations&client=${encodeURIComponent(crmPickerModalState.client?.clientName || "")}`}
          onSuccess={async (data) => {
            await fetchAllStatus(true, true);
            const tLabel = CRM_TOOLS_CONFIG[crmPickerModalState.toolKey]?.name || crmPickerModalState.toolKey;
            setFeedback({
              type: "success",
              message: data?.sourceSummary
                ? `Saved ${tLabel} source (${data.sourceSummary}) for ${crmPickerModalState.client?.clientName}.`
                : `Saved ${tLabel} pipeline configuration for ${crmPickerModalState.client?.clientName}.`,
            });
          }}
        />
      )}
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: XERO CARD
// ============================================================================
function XeroCard({
  client,
  sharedXero,
  selectedTenantId,
  onSelectTenant,
  onSwitchTenant,
  switchingTenant,
  onConnect,
  redirecting,
  onDisconnect,
  actionLoading,
  onTestToken,
  brokerTesting,
  brokerTestResult
}) {
  const xero = client.integrations?.xero || {};
  const isConnected = Boolean(xero.connected);
  const needsOrgSelection = xero.status === "tenant_selection_required";
  const isHealthy = isConnected && !xero.reconnectRequired && !needsOrgSelection;
  const cardBg = isHealthy ? "#f0fdf4" : "#fef2f2";
  const cardBorder = isHealthy ? "1px solid #bbf7d0" : "1px solid #fecaca";

  return (
    <div
      style={{
        background: cardBg,
        borderRadius: "14px",
        border: cardBorder,
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "100%",
        boxSizing: "border-box"
      }}
    >
      <div>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: "rgba(0, 180, 216, 0.12)", color: "#00b4d8", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700" }}>
              X
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>Xero accounting</h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>Financials, invoices &amp; P&amp;L sync</span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "700",
              padding: "2px 9px",
              borderRadius: "20px",
              background: xero.reconnectRequired ? "#fee2e2" : isConnected ? "#dcfce7" : "#f1f5f9",
              color: xero.reconnectRequired ? "#dc2626" : isConnected ? "#15803d" : "#64748b"
            }}
          >
            {xero.reconnectRequired
              ? "Re-auth needed"
              : needsOrgSelection
                ? "Select organisation"
                : isConnected
                  ? (xero.isSharedGrant ? "Connected (advisor)" : "Connected")
                  : sharedXero?.connected
                    ? "Not in advisor grant"
                    : "Not connected"}
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.4", margin: "0 0 14px 0" }}>
          Connects via OAuth 2.0 PKCE. Automated rolling refresh with AES-256-GCM encryption in Vault.
        </p>

        {/* Not in Central Grant Helper Banner */}
        {!isConnected && sharedXero?.connected && (
          <div style={{ background: "#f0f9ff", borderRadius: "10px", padding: "10px 12px", border: "1px solid #bae6fd", marginBottom: "14px", fontSize: "var(--pma-text-sm, 12px)" }}>
            <div style={{ fontWeight: "700", color: "#0369a1", marginBottom: "4px", display: "flex", alignItems: "center", gap: "5px" }}>
              Central advisor account active
            </div>
            <p style={{ margin: "0 0 6px 0", color: "#0c4a6e", lineHeight: "1.3" }}>
              To link <strong>{client.clientName}</strong>, click below to authorise this organisation in Xero.
            </p>
            {sharedXero?.availableTenants && sharedXero.availableTenants.length > 0 && (
              <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px dashed #bae6fd" }}>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#0369a1", display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                  <span>Already authorised in Xero? Link organisation:</span>
                  {switchingTenant && <Spinner size={11} color="#0369a1" />}
                </span>
                <select
                  defaultValue=""
                  disabled={switchingTenant}
                  onChange={(e) => {
                    if (e.target.value) onSwitchTenant(e.target.value);
                  }}
                  style={{
                    width: "100%",
                    padding: "5px 8px",
                    borderRadius: "6px",
                    border: "1px solid #7dd3fc",
                    fontSize: "var(--pma-text-sm, 11.5px)",
                    background: switchingTenant ? "#f1f5f9" : "#fff",
                    color: "#0f172a",
                    cursor: switchingTenant ? "wait" : "pointer"
                  }}
                >
                  <option value="" disabled>{switchingTenant ? "Linking organisation..." : `Select from ${sharedXero.availableTenants.length} authorised org(s)...`}</option>
                  {sharedXero.availableTenants.map((t) => (
                    <option key={t.tenantId} value={t.tenantId}>{t.tenantName}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}

        {/* Connected Details */}
        {(isConnected || xero.reconnectRequired || needsOrgSelection) && (
          <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "10px 12px", border: "1px solid #e2e8f0", marginBottom: "14px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Connection mode:</span>
              <span style={{ fontWeight: "600", color: xero.isSharedGrant ? "#0284c7" : "#0f172a" }}>
                {xero.isSharedGrant ? "Central advisor account" : "Dedicated client account"}
              </span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Organisation:</span>
              <span style={{ fontWeight: "600", color: "#0f172a" }}>{xero.tenantName || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Tenant ID:</span>
              <span style={{ fontFamily: "monospace", color: "#334155" }}>
                {xero.tenantId ? `${xero.tenantId.slice(0, 8)}...${xero.tenantId.slice(-4)}` : "N/A"}
              </span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Token status:</span>
              <span style={{ fontWeight: "600", color: xero.reconnectRequired ? "#dc2626" : "#15803d" }}>
                {xero.reconnectRequired ? "Re-authorisation required" : "Connected (auto-refreshes)"}
              </span>
            </div>
            {xero.lastRefreshedAt && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "#64748b" }}>Last refreshed:</span>
                <span style={{ color: "#334155" }}>{new Date(xero.lastRefreshedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            )}

            {/* Tenant Switcher */}
            {xero.availableTenants && xero.availableTenants.length > 1 && (
              <div style={{ marginTop: "10px", paddingTop: "8px", borderTop: "1px dashed #cbd5e1" }}>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "700", marginBottom: "4px" }}>
                  Switch organisation ({xero.availableTenants.length} available):
                </label>
                <div style={{ display: "flex", gap: "6px" }}>
                  <select
                    value={selectedTenantId || xero.tenantId || ""}
                    onChange={(e) => onSelectTenant(e.target.value)}
                    style={{
                      flex: 1,
                      padding: "5px 7px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-sm, 11.5px)",
                      background: "#fff",
                      color: "#0f172a"
                    }}
                  >
                  <option value="" disabled={Boolean(xero.tenantId)}>Select organisation...</option>
                  {xero.availableTenants.map((t) => (
                    <option key={t.tenantId} value={t.tenantId}>
                      {t.tenantName}{t.tenantId === xero.tenantId ? " (Active)" : ""}
                    </option>
                  ))}
                  </select>
                  <button
                    onClick={() => onSwitchTenant()}
                    disabled={switchingTenant || !(selectedTenantId || "") || selectedTenantId === xero.tenantId}
                    style={{
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: "none",
                      background: selectedTenantId === xero.tenantId ? "#94a3b8" : "#2563eb",
                      color: "#fff",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: "600",
                      cursor: selectedTenantId === xero.tenantId ? "default" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px"
                    }}
                  >
                    {switchingTenant ? <><Spinner size={11} color="#fff" /> Saving...</> : "Switch"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Action Buttons */}
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "10px" }}>
          {isConnected && !xero.reconnectRequired ? (
            <>
              <button
                onClick={onDisconnect}
                disabled={actionLoading}
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #fecaca",
                  background: "#fff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {actionLoading ? "Processing..." : (xero.isSharedGrant ? "Unlink organisation" : "Disconnect & revoke")}
              </button>
              <button
                onClick={onTestToken}
                disabled={brokerTesting}
                title="Test token broker retrieval for this client"
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#f1f5f9",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                }}
              >
                {brokerTesting ? "Testing..." : "Test broker"}
              </button>
            </>
          ) : xero.reconnectRequired ? (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              <button
                onClick={() => onConnect("dedicated")}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? <><Spinner size={12} color="#fff" /> Redirecting...</> : `Re-connect Xero for ${client.clientName}`}
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  onClick={onDisconnect}
                  disabled={actionLoading}
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #fecaca",
                    background: "#fff",
                    color: "#dc2626",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {actionLoading ? "Processing..." : "Disconnect"}
                </button>
                <button
                  onClick={onTestToken}
                  disabled={brokerTesting}
                  title="Retry token refresh with current credentials"
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#f1f5f9",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {brokerTesting ? "Testing..." : "Test broker / retry"}
                </button>
              </div>
            </div>
          ) : (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              <button
                onClick={() => onConnect("dedicated")}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: xero.reconnectRequired ? "#dc2626" : "#0284c7",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? (
                  <><Spinner size={12} color="#fff" /> Redirecting...</>
                ) : xero.reconnectRequired ? (
                  `Re-connect Xero for ${client.clientName}`
                ) : (
                  `Connect dedicated Xero for ${client.clientName}`
                )}
              </button>
            </div>
          )}
        </div>

        {/* Live Token Broker Response */}
        {brokerTestResult && (
          <div
            style={{
              marginTop: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              fontSize: "var(--pma-text-2xs, 10.5px)",
              fontFamily: "monospace",
              background: brokerTestResult.success ? "#f0fdf4" : "#fef2f2",
              border: `1px solid ${brokerTestResult.success ? "#bbf7d0" : "#fecaca"}`,
              color: brokerTestResult.success ? "#166534" : "#991b1b",
              maxHeight: "130px",
              overflowY: "auto"
            }}
          >
            <div style={{ fontWeight: "700", marginBottom: "3px" }}>
              {brokerTestResult.success ? "✓ Token Broker Response (200 OK):" : "✕ Token Broker Error:"}
            </div>
            <div>{JSON.stringify(brokerTestResult, null, 2)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: SAGE CARD
// ============================================================================
function SageCard({
  client,
  isAdmin,
  canManageClient,
  onConnect,
  redirecting,
  onDisconnect,
  onSwitchBusiness,
  actionLoading,
  onTestToken,
  brokerTesting,
  brokerTestResult
}) {
  const sg = client.integrations?.sage || {};
  const isConnected = Boolean(sg.connected);
  const needsBusinessSelection = sg.status === "tenant_selection_required" || Boolean(sg.metadata?.awaitingTenantSelection);
  const isHealthy = isConnected && !sg.reconnectRequired && !needsBusinessSelection;
  const cardBg = isHealthy ? "#f0fdf4" : "#fef2f2";
  const cardBorder = isHealthy ? "1px solid #bbf7d0" : "1px solid #fecaca";
  const availableBusinesses = Array.isArray(sg.metadata?.availableTenants) ? sg.metadata.availableTenants : [];

  return (
    <div
      style={{
        background: cardBg,
        borderRadius: "14px",
        border: cardBorder,
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "100%",
        boxSizing: "border-box"
      }}
    >
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: "rgba(0, 122, 61, 0.12)", color: "#007a3d", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>
              Sg
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>Sage</h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>Sage Business Cloud Accounting (v3.1)</span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "700",
              padding: "2px 9px",
              borderRadius: "20px",
              background: sg.reconnectRequired ? "#fee2e2" : isConnected ? "#dcfce7" : "#f1f5f9",
              color: sg.reconnectRequired ? "#dc2626" : isConnected ? "#15803d" : "#64748b"
            }}
          >
            {needsBusinessSelection ? "Select business" : sg.reconnectRequired ? "Re-auth needed" : isConnected ? "Connected" : "Not connected"}
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.4", margin: "0 0 14px 0" }}>
          Connects via Sage Business Cloud OAuth 2.0 (per-client). Tokens rotate automatically and are stored encrypted (AES-256-GCM) in the Vault.
        </p>

        {(isConnected || sg.reconnectRequired) && (
          <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "10px 12px", border: "1px solid #e2e8f0", marginBottom: "14px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Business name:</span>
              <span style={{ fontWeight: "600", color: "#0f172a" }}>{sg.companyName || sg.tenantName || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Business ID:</span>
              <span style={{ fontFamily: "monospace", color: "#334155" }}>{sg.metadata?.businessId || sg.tenantId || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Token status:</span>
              <span style={{ fontWeight: "600", color: sg.reconnectRequired ? "#dc2626" : "#15803d" }}>
                {sg.reconnectRequired ? "Re-authorisation required" : "Connected (auto-refreshes)"}
              </span>
            </div>
            {sg.lastRefreshedAt && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "#64748b" }}>Last refreshed:</span>
                <span style={{ color: "#334155" }}>{new Date(sg.lastRefreshedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
              </div>
            )}
            {(isAdmin || canManageClient) && availableBusinesses.length > 1 && (
              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                <label style={{ display: "block", color: needsBusinessSelection ? "#b45309" : "#64748b", fontWeight: needsBusinessSelection ? "600" : "400", marginBottom: "4px" }}>
                  {needsBusinessSelection ? "Select active business to finish setup" : "Active business"}
                </label>
                <select
                  value={sg.tenantId || sg.metadata?.businessId || ""}
                  disabled={actionLoading}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    if (!nextId) return;
                    const found = availableBusinesses.find((b) => String(b.tenantId) === nextId);
                    onSwitchBusiness(nextId, found?.tenantName || nextId);
                  }}
                  style={{ width: "100%", padding: "5px 8px", borderRadius: "6px", border: `1px solid ${needsBusinessSelection ? "#f59e0b" : "#cbd5e1"}`, fontSize: "var(--pma-text-xs, 11.5px)", background: "#ffffff" }}
                >
                  {needsBusinessSelection && <option value="">Choose a Sage business...</option>}
                  {availableBusinesses.map((b) => (
                    <option key={b.tenantId} value={b.tenantId}>
                      {b.tenantName || b.tenantId}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
      </div>

      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "10px" }}>
          {isConnected && !sg.reconnectRequired ? (
            <>
              <button
                onClick={onDisconnect}
                disabled={actionLoading}
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #fecaca",
                  background: "#fff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {actionLoading ? "Disconnecting..." : "Disconnect"}
              </button>
              <button
                onClick={onTestToken}
                disabled={brokerTesting}
                title="Test token broker retrieval for this client"
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#f1f5f9",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {brokerTesting ? "Testing..." : "Test broker"}
              </button>
            </>
          ) : sg.reconnectRequired ? (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              <button
                onClick={onConnect}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? <><Spinner size={12} color="#fff" /> Redirecting...</> : `Re-connect Sage for ${client.clientName}`}
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  onClick={onDisconnect}
                  disabled={actionLoading}
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #fecaca",
                    background: "#fff",
                    color: "#dc2626",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {actionLoading ? "Disconnecting..." : "Disconnect"}
                </button>
                <button
                  onClick={onTestToken}
                  disabled={brokerTesting}
                  title="Retry token refresh with current credentials"
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#f1f5f9",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {brokerTesting ? "Testing..." : "Test broker / retry"}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={onConnect}
              disabled={redirecting}
              style={{
                width: "100%",
                padding: "9px 14px",
                borderRadius: "7px",
                border: "none",
                background: "#007a3d",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "600",
                cursor: redirecting ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px"
              }}
            >
              {redirecting ? (
                <><Spinner size={12} color="#fff" /> Redirecting...</>
              ) : (
                `Connect Sage for ${client.clientName}`
              )}
            </button>
          )}
        </div>

        {brokerTestResult && (
          <div
            style={{
              marginTop: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              background: brokerTestResult.success ? "#f0fdf4" : "#fef2f2",
              border: `1px solid ${brokerTestResult.success ? "#bbf7d0" : "#fecaca"}`,
              fontSize: "var(--pma-text-xs, 11px)",
              fontFamily: "monospace",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              color: brokerTestResult.success ? "#166534" : "#991b1b"
            }}
          >
            {brokerTestResult.success ? (
              <div>
                <strong>{brokerTestResult.message || "Verified!"}</strong>
                <div style={{ marginTop: "3px", color: "#15803d" }}>
                  Expires in: {Math.floor((brokerTestResult.expiresIn || 0) / 60)}m {(brokerTestResult.expiresIn || 0) % 60}s
                </div>
              </div>
            ) : (
              <div>
                <strong>Verification failed:</strong> {brokerTestResult.error}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: FREEAGENT CARD
// ============================================================================
function FreeAgentCard({
  client,
  onConnect,
  redirecting,
  onDisconnect,
  actionLoading,
  onTestToken,
  brokerTesting,
  brokerTestResult
}) {
  const fa = client.integrations?.freeagent || {};
  const isConnected = Boolean(fa.connected);
  const isHealthy = isConnected && !fa.reconnectRequired;
  const cardBg = isHealthy ? "#f0fdf4" : "#fef2f2";
  const cardBorder = isHealthy ? "1px solid #bbf7d0" : "1px solid #fecaca";

  return (
    <div
      style={{
        background: cardBg,
        borderRadius: "14px",
        border: cardBorder,
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "100%",
        boxSizing: "border-box"
      }}
    >
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: "rgba(0, 115, 177, 0.12)", color: "#0073b1", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>
              FA
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>FreeAgent</h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>Invoices, bills, expenses &amp; P&amp;L</span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "700",
              padding: "2px 9px",
              borderRadius: "20px",
              background: fa.reconnectRequired ? "#fee2e2" : isConnected ? "#dcfce7" : "#f1f5f9",
              color: fa.reconnectRequired ? "#dc2626" : isConnected ? "#15803d" : "#64748b"
            }}
          >
            {fa.reconnectRequired ? "Re-auth needed" : isConnected ? "Connected" : "Not connected"}
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.4", margin: "0 0 14px 0" }}>
          Connects via FreeAgent OAuth 2.0 (per-client). Tokens are stored encrypted (AES-256-GCM) in the Vault.
        </p>

        {(isConnected || fa.reconnectRequired) && (
          <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "10px 12px", border: "1px solid #e2e8f0", marginBottom: "14px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Company name:</span>
              <span style={{ fontWeight: "600", color: "#0f172a" }}>{fa.companyName || fa.tenantName || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Subdomain:</span>
              <span style={{ fontFamily: "monospace", color: "#334155" }}>{fa.metadata?.subdomain || fa.tenantId || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Token status:</span>
              <span style={{ fontWeight: "600", color: fa.reconnectRequired ? "#dc2626" : "#15803d" }}>
                {fa.reconnectRequired ? "Re-authorisation required" : "Connected (auto-refreshes)"}
              </span>
            </div>
            {fa.lastRefreshedAt && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "#64748b" }}>Last refreshed:</span>
                <span style={{ color: "#334155" }}>{new Date(fa.lastRefreshedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
              </div>
            )}
          </div>
        )}
      </div>

      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "10px" }}>
          {isConnected && !fa.reconnectRequired ? (
            <>
              <button
                onClick={onDisconnect}
                disabled={actionLoading}
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #fecaca",
                  background: "#fff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {actionLoading ? "Disconnecting..." : "Disconnect"}
              </button>
              <button
                onClick={onTestToken}
                disabled={brokerTesting}
                title="Test token broker retrieval for this client"
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#f1f5f9",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                }}
              >
                {brokerTesting ? "Testing..." : "Test broker"}
              </button>
            </>
          ) : fa.reconnectRequired ? (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              <button
                onClick={onConnect}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? <><Spinner size={12} color="#fff" /> Redirecting...</> : `Re-connect FreeAgent for ${client.clientName}`}
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  onClick={onDisconnect}
                  disabled={actionLoading}
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #fecaca",
                    background: "#fff",
                    color: "#dc2626",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {actionLoading ? "Disconnecting..." : "Disconnect"}
                </button>
                <button
                  onClick={onTestToken}
                  disabled={brokerTesting}
                  title="Retry token refresh with current credentials"
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#f1f5f9",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {brokerTesting ? "Testing..." : "Test broker / retry"}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={onConnect}
              disabled={redirecting}
              style={{
                width: "100%",
                padding: "9px 14px",
                borderRadius: "7px",
                border: "none",
                background: "#0073b1",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "600",
                cursor: redirecting ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px"
              }}
            >
              {redirecting ? (
                <><Spinner size={12} color="#fff" /> Redirecting...</>
              ) : (
                `Connect FreeAgent for ${client.clientName}`
              )}
            </button>
          )}
        </div>

        {brokerTestResult && (
          <div
            style={{
              marginTop: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              background: brokerTestResult.success ? "#f0fdf4" : "#fef2f2",
              border: `1px solid ${brokerTestResult.success ? "#bbf7d0" : "#fecaca"}`,
              fontSize: "var(--pma-text-xs, 11px)",
              fontFamily: "monospace",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              color: brokerTestResult.success ? "#166534" : "#991b1b"
            }}
          >
            <div>{JSON.stringify(brokerTestResult, null, 2)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: QUICKBOOKS CARD
// ============================================================================
function QuickBooksCard({
  client,
  onConnect,
  redirecting,
  onDisconnect,
  actionLoading,
  onTestToken,
  brokerTesting,
  brokerTestResult
}) {
  const qb = client.integrations?.quickbooks || {};
  const isConnected = Boolean(qb.connected);
  const isHealthy = isConnected && !qb.reconnectRequired;
  const cardBg = isHealthy ? "#f0fdf4" : "#fef2f2";
  const cardBorder = isHealthy ? "1px solid #bbf7d0" : "1px solid #fecaca";

  return (
    <div
      style={{
        background: cardBg,
        borderRadius: "14px",
        border: cardBorder,
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "100%",
        boxSizing: "border-box"
      }}
    >
      <div>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: "rgba(44, 160, 28, 0.12)", color: "#2ca01c", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700" }}>
              Q
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>QuickBooks Online</h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>Invoices, outgoings &amp; expenses</span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "700",
              padding: "2px 9px",
              borderRadius: "20px",
              background: qb.reconnectRequired ? "#fee2e2" : isConnected ? "#dcfce7" : "#f1f5f9",
              color: qb.reconnectRequired ? "#dc2626" : isConnected ? "#15803d" : "#64748b"
            }}
          >
            {qb.reconnectRequired ? "Re-auth needed" : isConnected ? "Connected" : "Not connected"}
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.4", margin: "0 0 14px 0" }}>
          Connects via Intuit OAuth 2.0 PKCE. Tokens are stored encrypted (AES-256-GCM) in the Vault.
        </p>

        {/* Connected Details */}
        {(isConnected || qb.reconnectRequired) && (
          <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "10px 12px", border: "1px solid #e2e8f0", marginBottom: "14px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Company name:</span>
              <span style={{ fontWeight: "600", color: "#0f172a" }}>{qb.companyName || qb.tenantName || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Realm ID:</span>
              <span style={{ fontFamily: "monospace", color: "#334155" }}>{qb.realmId || qb.tenantId || "N/A"}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Token status:</span>
              <span style={{ fontWeight: "600", color: qb.reconnectRequired ? "#dc2626" : "#15803d" }}>
                {qb.reconnectRequired ? "Re-authorisation required" : "Connected (auto-refreshes)"}
              </span>
            </div>
            {qb.lastRefreshedAt && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "#64748b" }}>Last refreshed:</span>
                <span style={{ color: "#334155" }}>{new Date(qb.lastRefreshedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Action Buttons */}
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "10px" }}>
          {isConnected && !qb.reconnectRequired ? (
            <>
              <button
                onClick={onDisconnect}
                disabled={actionLoading}
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #fecaca",
                  background: "#fff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {actionLoading ? "Disconnecting..." : "Disconnect & revoke"}
              </button>
              <button
                onClick={onTestToken}
                disabled={brokerTesting}
                title="Test token broker retrieval for this client"
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#f1f5f9",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                }}
              >
                {brokerTesting ? "Testing..." : "Test broker"}
              </button>
            </>
          ) : qb.reconnectRequired ? (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              <button
                onClick={onConnect}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? <><Spinner size={12} color="#fff" /> Redirecting...</> : `Re-connect QuickBooks for ${client.clientName}`}
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  onClick={onDisconnect}
                  disabled={actionLoading}
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #fecaca",
                    background: "#fff",
                    color: "#dc2626",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {actionLoading ? "Disconnecting..." : "Disconnect"}
                </button>
                <button
                  onClick={onTestToken}
                  disabled={brokerTesting}
                  title="Retry token refresh with current credentials"
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#f1f5f9",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {brokerTesting ? "Testing..." : "Test broker / retry"}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={onConnect}
              disabled={redirecting}
              style={{
                width: "100%",
                padding: "9px 14px",
                borderRadius: "7px",
                border: "none",
                background: qb.reconnectRequired ? "#dc2626" : "#2ca01c",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: "600",
                cursor: redirecting ? "wait" : "pointer",
                boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px"
              }}
            >
              {redirecting ? (
                <><Spinner size={12} color="#fff" /> Redirecting...</>
              ) : qb.reconnectRequired ? (
                `Re-connect QuickBooks for ${client.clientName}`
              ) : (
                `Connect QuickBooks for ${client.clientName}`
              )}
            </button>
          )}
        </div>

        {/* Live Token Broker Response */}
        {brokerTestResult && (
          <div
            style={{
              marginTop: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              fontSize: "var(--pma-text-2xs, 10.5px)",
              fontFamily: "monospace",
              background: brokerTestResult.success ? "#f0fdf4" : "#fef2f2",
              border: `1px solid ${brokerTestResult.success ? "#bbf7d0" : "#fecaca"}`,
              color: brokerTestResult.success ? "#166534" : "#991b1b",
              maxHeight: "130px",
              overflowY: "auto"
            }}
          >
            <div style={{ fontWeight: "700", marginBottom: "3px" }}>
              {brokerTestResult.success ? "✓ Token Broker Response (200 OK):" : "✕ Token Broker Error:"}
            </div>
            <div>{JSON.stringify(brokerTestResult, null, 2)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: CRM TOOL CARD (CLICKUP, CAPSULE, CLOSE, HUBSPOT, MONDAY, PIPEDRIVE)
// ============================================================================
function CrmCard({
  client,
  toolKey,
  config,
  onConnect,
  redirecting,
  onConfigure,
  onDisconnect,
  actionLoading,
  onTestToken,
  brokerTesting,
  brokerTestResult
}) {
  const toolData = client.integrations?.[toolKey] || {};
  const isConnected = Boolean(toolData.connected);
  const metadata = toolData.metadata || {};
  const [zohoDc, setZohoDc] = useState(() => inferZohoRegionCode(metadata?.accountsServer));
  useEffect(() => {
    if (metadata?.accountsServer) {
      setZohoDc(inferZohoRegionCode(metadata.accountsServer));
    }
  }, [metadata?.accountsServer]);

  const accountValue = config.getAccountValue ? config.getAccountValue(metadata) || toolData.accountName || toolData.tenantName : null;
  const idValue = config.getIdValue ? config.getIdValue(metadata) : null;
  const authorizedBy = metadata?.userName || metadata?.userEmail;
  const sourceSummary = toolData.sourceSummary || metadata?.sourceSummary || "";
  const awaitingSource = Boolean(
    isConnected &&
    !toolData.reconnectRequired &&
    CRM_PICKER_TOOL_SET.has(String(toolKey || "").toLowerCase()) &&
    (toolData.hasLinkedSource === false || toolData.awaitingSourceSelection)
  );

  const isHealthy = isConnected && !toolData.reconnectRequired && !awaitingSource;
  const cardBg = isHealthy ? "#f0fdf4" : awaitingSource ? "#fffbeb" : "#fef2f2";
  const cardBorder = isHealthy ? "1px solid #bbf7d0" : awaitingSource ? "1px solid #fde68a" : "1px solid #fecaca";

  return (
    <div
      style={{
        background: cardBg,
        borderRadius: "14px",
        border: cardBorder,
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "100%",
        boxSizing: "border-box"
      }}
    >
      <div>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: config.bgColor, color: config.color, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700" }}>
              {config.icon}
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>{config.name}</h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>{config.subtitle}</span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "700",
              padding: "2px 9px",
              borderRadius: "20px",
              background: toolData.reconnectRequired ? "#fee2e2" : awaitingSource ? "#fef3c7" : isConnected ? "#dcfce7" : "#f1f5f9",
              color: toolData.reconnectRequired ? "#dc2626" : awaitingSource ? "#b45309" : isConnected ? "#15803d" : "#64748b"
            }}
          >
            {toolData.reconnectRequired ? "Re-auth needed" : awaitingSource ? "Select source" : isConnected ? "Connected" : "Not connected"}
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.4", margin: "0 0 14px 0" }}>
          {config.description}
        </p>

        {/* Connected Details */}
        {(isConnected || toolData.reconnectRequired) && (
          <div style={{ background: "#f8fafc", borderRadius: "10px", padding: "10px 12px", border: "1px solid #e2e8f0", marginBottom: "14px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
            {accountValue && (
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
                <span style={{ color: "#64748b" }}>{config.accountLabel}:</span>
                <span style={{ fontWeight: "600", color: "#0f172a" }}>{accountValue}</span>
              </div>
            )}
            {idValue && (
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
                <span style={{ color: "#64748b" }}>{config.idLabel}:</span>
                <span style={{ fontFamily: "monospace", color: "#334155" }}>{idValue}</span>
              </div>
            )}
            {authorizedBy && (
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
                <span style={{ color: "#64748b" }}>Authorised by:</span>
                <span style={{ color: "#334155" }}>{authorizedBy}</span>
              </div>
            )}
            {(sourceSummary || awaitingSource) && (
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginBottom: "5px" }}>
                <span style={{ color: "#64748b", flexShrink: 0 }}>Pipeline source:</span>
                <span style={{ fontWeight: "600", color: awaitingSource ? "#b45309" : "#0f172a", textAlign: "right" }}>
                  {awaitingSource ? "Selection required" : sourceSummary}
                </span>
              </div>
            )}
            {toolKey === "zoho" && metadata?.accountsServer && (
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginBottom: "5px" }}>
                <span style={{ color: "#64748b", flexShrink: 0 }}>Data centre:</span>
                <span style={{ fontFamily: "monospace", color: "#334155", textAlign: "right" }}>
                  {String(metadata.accountsServer).replace(/^https?:\/\//i, "")}
                </span>
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "5px" }}>
              <span style={{ color: "#64748b" }}>Token status:</span>
              <span style={{ fontWeight: "600", color: toolData.reconnectRequired ? "#dc2626" : "#15803d" }}>
                {toolData.reconnectRequired ? "Re-authorisation required" : "Connected (auto-refreshes)"}
              </span>
            </div>
            {toolData.lastRefreshedAt && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "#64748b" }}>Last refreshed:</span>
                <span style={{ color: "#334155" }}>{new Date(toolData.lastRefreshedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Action Buttons */}
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "10px" }}>
          {isConnected && !toolData.reconnectRequired ? (
            <>
              {onConfigure && (
                <button
                  onClick={onConfigure}
                  style={{
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: awaitingSource ? "none" : "1px solid #cbd5e1",
                    background: awaitingSource ? "#d97706" : "#ffffff",
                    color: awaitingSource ? "#ffffff" : "#0f172a",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {awaitingSource ? "Select source" : "Configure"}
                </button>
              )}
              <button
                onClick={onDisconnect}
                disabled={actionLoading}
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #fecaca",
                  background: "#fff",
                  color: "#dc2626",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {actionLoading ? "Disconnecting..." : "Disconnect"}
              </button>
              <button
                onClick={onTestToken}
                disabled={brokerTesting}
                title="Test token broker retrieval for this client"
                style={{
                  flex: 1,
                  padding: "7px 12px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#f1f5f9",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                }}
              >
                {brokerTesting ? "Testing..." : "Test broker"}
              </button>
            </>
          ) : toolData.reconnectRequired ? (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              {toolKey === "zoho" && (
                <div style={{ marginBottom: "2px" }}>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Zoho data centre
                  </label>
                  <select
                    value={zohoDc}
                    onChange={(e) => setZohoDc(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0f172a",
                      fontSize: "var(--pma-text-sm, 12px)",
                      boxSizing: "border-box"
                    }}
                  >
                    {ZOHO_REGION_OPTIONS.map((opt) => (
                      <option key={opt.code} value={opt.code}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              )}
              <button
                onClick={() => onConnect(toolKey === "zoho" ? { dc: zohoDc } : undefined)}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? <><Spinner size={12} color="#fff" /> Redirecting...</> : `Re-connect ${config.name} for ${client.clientName}`}
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  onClick={onDisconnect}
                  disabled={actionLoading}
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #fecaca",
                    background: "#fff",
                    color: "#dc2626",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {actionLoading ? "Disconnecting..." : "Disconnect"}
                </button>
                <button
                  onClick={onTestToken}
                  disabled={brokerTesting}
                  title="Retry token refresh with current credentials"
                  style={{
                    flex: 1,
                    padding: "7px 12px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#f1f5f9",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {brokerTesting ? "Testing..." : "Test broker / retry"}
                </button>
              </div>
            </div>
          ) : (
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "8px" }}>
              {toolKey === "zoho" && (
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Zoho data centre
                  </label>
                  <select
                    value={zohoDc}
                    onChange={(e) => setZohoDc(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0f172a",
                      fontSize: "var(--pma-text-sm, 12px)",
                      boxSizing: "border-box"
                    }}
                  >
                    {ZOHO_REGION_OPTIONS.map((opt) => (
                      <option key={opt.code} value={opt.code}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              )}
              <button
                onClick={() => onConnect(toolKey === "zoho" ? { dc: zohoDc } : undefined)}
                disabled={redirecting}
                style={{
                  width: "100%",
                  padding: "9px 14px",
                  borderRadius: "7px",
                  border: "none",
                  background: toolData.reconnectRequired ? "#dc2626" : config.color,
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: redirecting ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px"
                }}
              >
                {redirecting ? (
                  <><Spinner size={12} color="#fff" /> Redirecting...</>
                ) : toolData.reconnectRequired ? (
                  `Re-connect ${config.name} for ${client.clientName}`
                ) : (
                  `Connect ${config.name} for ${client.clientName}`
                )}
              </button>
            </div>
          )}
        </div>

        {/* Live Token Broker Response */}
        {brokerTestResult && (
          <div
            style={{
              marginTop: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              fontSize: "var(--pma-text-2xs, 10.5px)",
              fontFamily: "monospace",
              background: brokerTestResult.success ? "#f0fdf4" : "#fef2f2",
              border: `1px solid ${brokerTestResult.success ? "#bbf7d0" : "#fecaca"}`,
              color: brokerTestResult.success ? "#166534" : "#991b1b",
              maxHeight: "130px",
              overflowY: "auto"
            }}
          >
            <div style={{ fontWeight: "700", marginBottom: "3px" }}>
              {brokerTestResult.success ? "✓ Token Broker Response (200 OK):" : "✕ Token Broker Error:"}
            </div>
            <div>{JSON.stringify(brokerTestResult, null, 2)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// SUB-COMPONENT: EMPTY / UNCONFIGURED TOOL PLACEHOLDER
// ============================================================================
function EmptyToolCard({
  category,
  configuredName,
  client,
  isAdmin,
  automationHealth,
  onTestSource,
  sourceTesting,
  sourceTestResult
}) {
  const displayVal = configuredName || "None";
  const categoryProseLabel = category === "CRM" ? "CRM" : category.toLowerCase();
  const norm = String(configuredName || "").trim().toLowerCase();
  const isGoogle = norm.includes("sheet") || norm.includes("google");
  const isExcel = norm.includes("excel");
  const isSpreadsheetSource = isGoogle || isExcel;

  if (isSpreadsheetSource) {
    const toolTitle = isGoogle ? "Google Sheet" : "Excel";
    const iconText = isGoogle ? "GS" : "XL";

    const health = category === "CRM" ? automationHealth?.crm : automationHealth?.accounting;
    const status = health?.status || "inactive";

    // Dynamic color coding based on automation run success / failure
    let cardBg = "#f8fafc";
    let cardBorder = "1px dashed #cbd5e1";
    let badgeBg = "#f1f5f9";
    let badgeColor = "#475569";
    let badgeLabel = "Not scheduled";
    let iconBg = "#e2e8f0";
    let iconColor = "#475569";

    if (status === "healthy") {
      cardBg = "#f0fdf4";
      cardBorder = "1px solid #86efac";
      badgeBg = "#dcfce7";
      badgeColor = "#15803d";
      badgeLabel = "Healthy";
      iconBg = "#dcfce7";
      iconColor = "#16a34a";
    } else if (status === "running") {
      cardBg = "#f0f9ff";
      cardBorder = "1px solid #93c5fd";
      badgeBg = "#e0f2fe";
      badgeColor = "#0369a1";
      badgeLabel = "Running sequence";
      iconBg = "#e0f2fe";
      iconColor = "#0284c7";
    } else if (status === "error") {
      cardBg = "#fef2f2";
      cardBorder = "1px solid #fca5a5";
      badgeBg = "#fee2e2";
      badgeColor = "#b91c1c";
      badgeLabel = "Attention required";
      iconBg = "#fee2e2";
      iconColor = "#dc2626";
    } else if (status === "pending") {
      cardBg = "#fffbeb";
      cardBorder = "1px solid #fde68a";
      badgeBg = "#fef3c7";
      badgeColor = "#b45309";
      badgeLabel = "Pending run";
      iconBg = "#fef3c7";
      iconColor = "#d97706";
    }

    return (
      <div
        style={{
          background: cardBg,
          borderRadius: "14px",
          border: cardBorder,
          padding: "18px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          minHeight: "260px",
          boxSizing: "border-box",
          boxShadow: status === "healthy" ? "0 1px 3px rgba(34, 197, 94, 0.08)" : status === "error" ? "0 1px 3px rgba(239, 68, 68, 0.08)" : "none",
          transition: "all 0.2s ease"
        }}
      >
        <div>
          {/* Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <div
                style={{
                  width: "36px",
                  height: "36px",
                  borderRadius: "8px",
                  background: iconBg,
                  color: iconColor,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: "var(--pma-text-md, 14px)",
                  fontWeight: "700"
                }}
              >
                {iconText}
              </div>
              <div>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#1e293b" }}>
                  {toolTitle}
                </h3>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  {isAdmin ? "Spreadsheet source (direct ingestion)" : "External file source (direct ingestion)"}
                </span>
              </div>
            </div>
            <span
              style={{
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: "600",
                padding: "3px 9px",
                borderRadius: "20px",
                background: badgeBg,
                color: badgeColor,
                display: "inline-flex",
                alignItems: "center",
                gap: "5px"
              }}
            >
              {status === "healthy" && (
                <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#16a34a" }} />
              )}
              {status === "running" && (
                <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#0284c7" }} />
              )}
              {status === "error" && (
                <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#dc2626" }} />
              )}
              {badgeLabel}
            </span>
          </div>

          {/* Status descriptive summary */}
          <p style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.45", margin: "0 0 14px 0" }}>
            {status === "healthy"
              ? `Automated ${categoryProseLabel} sequences are running successfully on cadence and ingesting data.`
              : status === "running"
                ? `An automated ${categoryProseLabel} sequence is currently executing${isAdmin ? " on the client Master Sheet" : ""}.`
                : status === "error"
                  ? `Automated sequence requires attention: ${isAdmin ? (health?.summary || health?.signalFeedback || "Latest run failed") : sanitizeSpreadsheetTerms(health?.summary || health?.signalFeedback || "Latest run failed")}`
                  : `This client uses ${toolTitle} as their ${categoryProseLabel} data source without an active automation schedule.`}
          </p>

          {/* Compact sequence metrics grid */}
          <div
            style={{
              background: "rgba(255, 255, 255, 0.75)",
              borderRadius: "8px",
              padding: "10px 12px",
              border: "1px solid rgba(0, 0, 0, 0.06)",
              marginBottom: "14px",
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "8px",
              fontSize: "var(--pma-text-xs, 11.5px)"
            }}
          >
            <div>
              <span style={{ color: "#64748b", display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600" }}>
                Cadence
              </span>
              <span style={{ color: "#1e293b", fontWeight: "600" }}>
                {health?.frequency && health.frequency !== "None" && health.frequency !== "-"
                  ? `Every ${health.frequency}`
                  : "Manual / none"}
              </span>
            </div>
            <div>
              <span style={{ color: "#64748b", display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600" }}>
                Last run
              </span>
              <span style={{ color: "#1e293b", fontWeight: "500" }}>
                {health?.lastRunEndTime || health?.lastCommandTime || "None recorded"}
              </span>
            </div>
            <div style={{ gridColumn: "span 2" }}>
              <span style={{ color: "#64748b", display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600" }}>
                Sequence summary
              </span>
              <span style={{ color: status === "error" ? "#dc2626" : "#334155", fontWeight: "500" }}>
                {isAdmin ? (health?.summary || health?.signalFeedback || "No feedback recorded") : sanitizeSpreadsheetTerms(health?.summary || health?.signalFeedback || "No feedback recorded")}
              </span>
            </div>
          </div>

          {/* Live Test Source Result Banner */}
          {sourceTestResult && (
            <div
              style={{
                borderRadius: "8px",
                padding: "8px 12px",
                marginBottom: "14px",
                fontSize: "var(--pma-text-xs, 11.5px)",
                background: sourceTestResult.success ? "#ecfdf5" : "#fef2f2",
                border: `1px solid ${sourceTestResult.success ? "#a7f3d0" : "#fecaca"}`,
                color: sourceTestResult.success ? "#065f46" : "#991b1b"
              }}
            >
              <div style={{ fontWeight: "600", marginBottom: "2px" }}>
                {sourceTestResult.success ? "✓ Source connected and verified" : "✕ Source verification failed"}
              </div>
              <div style={{ wordBreak: "break-word" }}>
                {isAdmin ? (sourceTestResult.message || sourceTestResult.error) : sanitizeSpreadsheetTerms(sourceTestResult.message || sourceTestResult.error)}
              </div>
            </div>
          )}
        </div>

        {/* Action Buttons: Test source & Settings */}
        {isAdmin && client && (
          <div style={{ display: "flex", gap: "8px", marginTop: "12px", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={sourceTesting}
              onClick={() => onTestSource?.(client, category, toolTitle)}
              style={{
                flex: 1,
                minWidth: "120px",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
                padding: "8px 10px",
                borderRadius: "7px",
                background: "#ffffff",
                color: "#1e293b",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: sourceTesting ? "wait" : "pointer",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)"
              }}
            >
              {sourceTesting ? (
                <span>Testing source...</span>
              ) : (
                <>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
                  </svg>
                  <span>Test source</span>
                </>
              )}
            </button>

            <Link
              href={`/pma?nav=settings&client=${encodeURIComponent(client.clientName)}&section=main&subsection=integration-tools`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "5px",
                padding: "8px 12px",
                borderRadius: "7px",
                background: "#ffffff",
                color: "#0369a1",
                border: "1px solid #bae6fd",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                textDecoration: "none",
                cursor: "pointer"
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              <span>Settings</span>
            </Link>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      style={{
        background: "#f8fafc",
        borderRadius: "14px",
        border: "1px dashed #cbd5e1",
        padding: "18px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        height: "calc(100% - 24px)",
        boxSizing: "border-box"
      }}
    >
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div style={{ width: "36px", height: "36px", borderRadius: "8px", background: "#e2e8f0", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700" }}>
              —
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14.5px)", fontWeight: "700", color: "#334155" }}>
                No {category === "CRM" ? "CRM" : category.toLowerCase()} tool configured
              </h3>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#94a3b8" }}>
                {isAdmin ? `KeyInfo is set to "${displayVal}"` : `Currently set to "${displayVal}"`}
              </span>
            </div>
          </div>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              padding: "2px 8px",
              borderRadius: "20px",
              background: "#e2e8f0",
              color: "#64748b"
            }}
          >
            None
          </span>
        </div>

        <p style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "1.45", margin: "0 0 14px 0" }}>
          This client does not currently have an automated {categoryProseLabel} connection {isAdmin ? "configured in their spreadsheet settings." : "configured in Pulse."}
        </p>
      </div>

      {isAdmin && client && (
        <div>
          <Link
            href={`/pma?nav=settings&client=${encodeURIComponent(client.clientName)}&section=main&subsection=integration-tools`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "6px",
              width: "100%",
              boxSizing: "border-box",
              padding: "8px 12px",
              borderRadius: "7px",
              background: "#ffffff",
              color: "#334155",
              border: "1px solid #cbd5e1",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              textDecoration: "none",
              cursor: "pointer"
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span>Configure in settings</span>
          </Link>
        </div>
      )}
    </div>
  );
}
