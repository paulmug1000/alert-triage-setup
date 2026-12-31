/**
 * ============================================================================
 * SETUP SERVICE - CLIENT SETUP MODE & ONBOARDING CONNECTIONS
 * ============================================================================
 * 
 * Manages the client "Setup Mode" lifecycle, tool selection, and OAuth connection
 * requests for client users.
 * 
 * Storage:
 * - Redis (`pulse:setup:<clientKey>`) for real-time sub-millisecond retrieval.
 * - Master Sheet `KeyInfo!Q4:Q9` as permanent, spreadsheet-backed storage:
 *     KeyInfo!Q4: Accounting Tool ('None', 'Xero', 'Quickbooks')
 *     KeyInfo!Q8: CRM Tool ('None', 'ClickUp', 'Close', 'Capsule', 'HubSpot', 'Monday', 'Pipedrive', 'Google Sheet', 'Excel')
 *     KeyInfo!Q9: CRM Drives ('NA', 'Pipeline', 'PipeAndConf')
 */

import { waitUntil } from "@vercel/functions";
import { redisClient, scanRedisKeys, ensureRedisConnected } from "./redisClient.js";
import { invalidateAllClientsRedisKeys } from "./cacheService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive, shouldDualWriteLegacyControlPlaneSheets } from "./supabaseClient.js";
import { getIntegrationStatus, INTEGRATIONS_STATUS_CACHE_KEY, invalidateIntegrationsCache } from "./vaultService.js";
import { getSheetsClient, getDriveClient, withRetry, extractSheetIdFromUrl, sanitizeFormulaInput, getServiceAccountPoolEmails, getPrimaryRawGoogleClients } from "./sheetsClient.js";
import { ensureOutboundOnlyTabProtections } from "./sheetBridge/sheetBridgeProtectionService.js";
import { logPmaActivity, DEFAULT_AC_SHEET_ID } from "./pmaLogger.js";
import { isUserAuthorizedForClient, isPulseOnlyUser, canAccessPma, resolveMasterSheetIdByClientName, resolveClientSheetIdByClientName, unwrapSheetId, isUuidString } from "./userPermissions.js";
import { clearAllClientsMemoryCache } from "./workspaces.js";
import { clearSsrClientsMemoryCache } from "./ssrSession.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  seedNewClientTemplatesToSupabase,
} from "./masterEngineService.js";
import { loadTenantConnectorConfig, patchTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { isCrmPickerTool, hasLinkedCrmSourceConfig, describeConfiguredCrmSource } from "./crmSourcePickerService.js";
import { canUserManageSelfServeOnboarding } from "./workspaceMembershipService.js";
import { SAGE_ACCOUNTING_UI_ENABLED } from "../utils/accountingProviderRegistry.js";
import { mutateSystemConfigJsonbWithLock } from "./systemConfig.js";

export const TRACKER_SHEET_ID = "1tx4rRD55-W53-B9Z_kMAJjXMf0nrIE9CCczYXFR84co";
export const REPORTING_CONTROL_SHEET_ID = "1uAJS6ZWn0o-GPU9Ea3DIVU9nzQoRnXrMfmBcQYHNJ_s";
export const DEFAULT_CLIENTS_FOLDER_ID = "16qLMIFy1GyiEZ4DkKjVaFXOKGQKDW8Cj";
export const CLIENT_SETUP_OVERVIEW_TAB = "ClientSetupOverview";
export const CLIENT_SETUP_TASKS_TAB = "ClientSetupTasks";
export const SETUP_PROCESS_TEMPLATE_TAB = "SetupProcessTemplate";

function normalizeKey(str) {
  return String(str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

function getSetupRedisKey(clientName) {
  return `pulse:setup:${normalizeKey(clientName)}`;
}

function getChecklistRedisKey(clientName) {
  return `pulse:setup:checklist:${normalizeKey(clientName)}`;
}

export const SETUP_PHASES = [
  {
    id: "phase_1",
    title: "Step 0: Infrastructure & sheet linking",
    description: "Drive folder provisioning, template duplication, cross-linking, and script deployment.",
    adminOnly: true
  },
  {
    id: "phase_2",
    title: "Step 1: Initial settings",
    description: "Core accounting, CRM tool and Pulse settings."
  },
  {
    id: "phase_3",
    title: "Step 2: Accounting setup and initial data",
    description: "Chart of accounts, P&L baselines, initial P&L, invoices, cash and outgoings breakdown."
  },
  {
    id: "phase_4",
    title: "Step 3: CRM setup and initial data",
    description: "CRM field mappings, confirmed and pipeline definitions, automation presets, and pipeline deal matching."
  },
  {
    id: "phase_5",
    title: "Step 4: Go-live and final data capture",
    description: "Make Pulse live for client users, send go-live email, and confirm receipt of final baseline details."
  }
];

export const SETUP_TASKS_CATALOG = [
  // Phase 1: Infrastructure & Linking
  { id: "p1_drive_folder", phaseId: "phase_1", title: "Create client folder in Google Drive", autoCompletable: true },
  { id: "p1_duplicate_templates", phaseId: "phase_1", title: "Duplicate paired client Google Sheet template", autoCompletable: true },
  { id: "p1_bookmarks", phaseId: "phase_1", title: "Create bookmark for new client sheet" },
  { id: "p1_importrange_auth", phaseId: "phase_1", title: "Authorise IMPORTRANGE connections (Master, Client, Recon)" },
  { id: "p1_agent_secret", phaseId: "phase_1", title: "Add global variable to master sheet: AGENT_TRIGGER_SECRET" },
  { id: "p1_rename_gas", phaseId: "phase_1", title: "Rename GAS file names" },
  { id: "p1_script_ids", phaseId: "phase_1", title: "Record client Google Sheet script ID" },

  // Phase 2: Initial Settings & Integrations
  { id: "p2_confirm_tools", phaseId: "phase_2", title: "Confirm accounting and CRM tools" },
  { id: "p2_request_connections_email", phaseId: "phase_2", title: "Email client to request connections" },
  { id: "p2_connect_accounting", phaseId: "phase_2", title: "Awaiting client connection to accounting tool", autoCompletable: true },
  { id: "p2_connect_crm", phaseId: "phase_2", title: "Awaiting client connection to CRM tool", autoCompletable: true },
  { id: "p2_keyinfo_settings", phaseId: "phase_2", title: "Adjust core settings in KeyInfo (Start date, VAT, PAYE, Revenue focus, Profit share %, Invoice formatting, Automation cadences)" },

  // Phase 3: Accounting Setup & Baseline
  { id: "p3_chart_of_accounts", phaseId: "phase_3", title: "Pull Chart of Accounts and select manual categories" },
  { id: "p3_pull_pl", phaseId: "phase_3", title: "Pull P&L and Year 0 P&L and assign accounts to categories" },
  { id: "p3_year0_setup", phaseId: "phase_3", title: "Finalise Year 0 setup, adding dividends in lieu of salary as required" },
  { id: "p3_sync_invoices", phaseId: "phase_3", title: "Initial invoice setup" },
  { id: "p3_starter_pl", phaseId: "phase_3", title: "Set up initial P&L and forecast" },
  { id: "p3_other_expenses", phaseId: "phase_3", title: "Create budget" },
  { id: "p3_select_bank_accounts", phaseId: "phase_3", title: "Select bank accounts" },
  { id: "p3_cash_opening", phaseId: "phase_3", title: "Add cash opening figure" },
  { id: "p3_initial_tax_payments", phaseId: "phase_3", title: "Update initial tax payment amounts" },

  // Phase 4: Automations & Cadence
  { id: "p4_crm_list_tab", phaseId: "phase_4", title: "Set up CRMList tab (mappings, Confirmed & Pipeline definitions)" },
  { id: "p4_datachg_flags", phaseId: "phase_4", title: "Configure automation presets and sync rules" },
  { id: "p4_review_crm", phaseId: "phase_4", title: "Review CRM data, match existing pipeline jobs, and check assumptions" },

  // Phase 5: Go live and final data capture
  { id: "p5_make_live", phaseId: "phase_5", title: "Make Pulse live" },
  { id: "p5_email_client", phaseId: "phase_5", title: "Email client saying Pulse is live and requesting further information" }
];

export const DEFAULT_SETUP_PHASES = SETUP_PHASES;
export const DEFAULT_SETUP_TASKS_CATALOG = SETUP_TASKS_CATALOG;

export const OAUTH_TOOLS = [
  "xero",
  "quickbooks",
  "freeagent",
  ...(SAGE_ACCOUNTING_UI_ENABLED ? ["sage"] : []),
  "clickup",
  "close",
  "capsule",
  "hubspot",
  "monday",
  "pipedrive",
  "attio",
  "zoho",
  "zoho crm",
  "notion",
  "airtable",
  "asana",
  "googlesheet",
  "google_sheet",
  "google sheet",
  "excel"
];

export function isOAuthTool(tool) {
  if (!tool) return false;
  const clean = String(tool).trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return OAUTH_TOOLS.some(t => t.replace(/[^a-z0-9]/g, "") === clean);
}

async function autoClearRequestConnectionsIfReady_({ clientName, redisKey, config, hasRequiredTools, allConnected }) {
  if (!config || config.requestConnections !== true || !hasRequiredTools || !allConnected) {
    return Boolean(config?.requestConnections);
  }
  const now = new Date().toISOString();
  const nextRecord = {
    ...config,
    requestConnections: false,
    updatedAt: now,
  };
  await redisClient.set(redisKey, JSON.stringify(nextRecord)).catch(() => { });
  await redisClient.del(INTEGRATIONS_STATUS_CACHE_KEY).catch(() => { });
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: existingClient } = await sb
        .from("clients")
        .select("id, metadata")
        .eq("normalized_key", norm)
        .maybeSingle();
      if (existingClient?.id && existingClient.metadata?.requestConnections !== false) {
        const { error: reqConnErr } = await sb
          .from("clients")
          .update({
            metadata: { ...(existingClient.metadata || {}), requestConnections: false },
            updated_at: now,
          })
          .eq("id", existingClient.id);
        if (reqConnErr) {
          console.warn("[setupService] clearRequestConnectionsIfComplete update warning:", reqConnErr.message);
        }
      }
    } catch (_) { }
  }
  return false;
}

/**
 * Returns full setup configuration for a client (for PMA Setup view).
 */
export async function getClientSetupConfig({ clientName, masterSheetId = undefined, clientSheetId = undefined, forceSheetSync = false }) {
  if (!clientName) throw new Error("Missing clientName parameter.");

  const redisKey = getSetupRedisKey(clientName);
  let config = null;
  let fellBackToMetadataOnly = false;

  if (!redisClient?.isOpen) {
    await ensureRedisConnected(500).catch(() => { });
  }

  try {
    const raw = await redisClient.get(redisKey);
    if (raw) {
      config = JSON.parse(raw);
    }
  } catch (err) {
    console.error(`Failed to read Redis setup config for ${clientName}:`, err);
  }

  // Fallback to Supabase clients.metadata on Redis cache miss
  if (!config && isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const { data: dbClient } = await sb
        .from("clients")
        .select("master_sheet_id, client_sheet_id, metadata")
        .eq("normalized_key", normalizeKey(clientName))
        .maybeSingle();
      if (dbClient?.metadata && typeof dbClient.metadata === "object") {
        config = {
          clientName,
          masterSheetId: dbClient.master_sheet_id || "",
          clientSheetId: dbClient.client_sheet_id || "",
          setupMode: dbClient.metadata.setupMode === true,
          pulseLive: dbClient.metadata.pulseLive === true || dbClient.metadata.setupMode !== true,
          requestConnections: dbClient.metadata.requestConnections === true,
          accountingTool: dbClient.metadata.accountingTool || "None",
          crmTool: dbClient.metadata.crmTool || "None",
          crmDrives: dbClient.metadata.crmDrives || "NA",
        };
        fellBackToMetadataOnly = true;
      }
    } catch (_) { }
  }

  // Fast path: Only query Google Sheets API if:
  // 1) forceSheetSync is true, OR
  // 2) Redis missed and we fell back to clients.metadata (reconcile authoritative tenant_key_info), OR
  // 3) Redis does not have accountingTool and crmTool cached yet, OR
  // 4) Both tools are cached as 'None' AND sheetSyncedAt has not been recorded yet
  const hasCachedTools =
    config &&
    typeof config.accountingTool === "string" &&
    typeof config.crmTool === "string" &&
    (Boolean(config.sheetSyncedAt) || !(config.accountingTool === "None" && config.crmTool === "None"));
  const needsSheetSync = forceSheetSync || fellBackToMetadataOnly || !hasCachedTools;

  let resolvedMasterSheetId = unwrapSheetId(masterSheetId || config?.masterSheetId || "");
  let resolvedClientSheetId = unwrapSheetId(clientSheetId || config?.clientSheetId || "");
  let sheetQ4 = config?.accountingTool || "None";
  let sheetQ8 = config?.crmTool || "None";
  let sheetQ9 = config?.crmDrives || "NA";

  if (needsSheetSync) {
    let resolvedFromRelational = false;
    if (isSupabaseConfigured()) {
      try {
        const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
        const tki = await loadTenantKeyInfo(clientName).catch(() => null);
        if (tki && tki.client_id) {
          sheetQ4 = String(tki.accounting_tool || "None").trim() || "None";
          sheetQ8 = String(tki.crm_tool || "None").trim() || "None";
          sheetQ9 = String(tki.crm_drives || "NA").trim() || "NA";
          const relB15 = String(tki.revenue_or_income_mode || "Revenue").trim() || "Revenue";
          const rawRelD8 = String(tki.direct_costs_mode || "Contractors").trim();
          const relD8 = relB15 === "Income" ? "Pass-through" : (rawRelD8 === "Pass-through" ? "Pass-through" : "Contractors");
          const updatedRecord = {
            ...(config || {}),
            clientName,
            masterSheetId: resolvedMasterSheetId,
            setupMode: config?.setupMode === true,
            pulseLive: config?.pulseLive === true || config?.setupMode !== true,
            requestConnections: config?.requestConnections === true,
            accountingTool: sheetQ4,
            crmTool: sheetQ8,
            crmDrives: sheetQ9,
            revenueFocus: relB15,
            directCostsMode: relD8,
            sheetSyncedAt: new Date().toISOString(),
            updatedAt: config?.updatedAt || new Date().toISOString(),
          };
          await redisClient.set(redisKey, JSON.stringify(updatedRecord)).catch(() => { });
          if (relD8 !== config?.directCostsMode || relB15 !== config?.revenueFocus) {
            await invalidateAllClientsRedisKeys();
            clearAllClientsMemoryCache();
            clearSsrClientsMemoryCache();
          }
          config = updatedRecord;
          resolvedFromRelational = true;
        }
      } catch (_) { }
    }
    if (!resolvedFromRelational) try {
      const sheets = await getSheetsClient();
      if (!resolvedClientSheetId) {
        resolvedClientSheetId = await resolveClientSheetIdByClientName(sheets, clientName);
      }
      if (!resolvedMasterSheetId) {
        resolvedMasterSheetId = await resolveMasterSheetIdByClientName(sheets, clientName);
      }
      const targetKeyInfoSheetId = resolvedClientSheetId || resolvedMasterSheetId;
      if (targetKeyInfoSheetId) {
        const res = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: targetKeyInfoSheetId,
            ranges: ["KeyInfo!Q4:Q9", "KeyInfo!B15", "KeyInfo!D8"]
          })
        );
        const valueRanges = res.data.valueRanges || [];
        const rows = valueRanges[0]?.values || [];
        sheetQ4 = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "None";
        sheetQ8 = (rows[4] && rows[4][0]) ? String(rows[4][0]).trim() : "None";
        sheetQ9 = (rows[5] && rows[5][0]) ? String(rows[5][0]).trim() : "NA";
        const sheetB15 = String(valueRanges[1]?.values?.[0]?.[0] || "Revenue").trim();
        const rawD8 = String(valueRanges[2]?.values?.[0]?.[0] || "Contractors").trim();
        const sheetD8 = sheetB15 === "Income" ? "Pass-through" : (rawD8 === "Pass-through" ? "Pass-through" : "Contractors");

        // Persist to Redis so future visits load instantly from memory
        const updatedRecord = {
          ...(config || {}),
          clientName,
          masterSheetId: resolvedMasterSheetId,
          setupMode: config?.setupMode === true,
          pulseLive: config?.pulseLive === true || config?.setupMode !== true,
          requestConnections: config?.requestConnections === true,
          accountingTool: sheetQ4,
          crmTool: sheetQ8,
          crmDrives: sheetQ9,
          revenueFocus: sheetB15,
          directCostsMode: sheetD8,
          sheetSyncedAt: new Date().toISOString(),
          updatedAt: config?.updatedAt || new Date().toISOString()
        };
        await redisClient.set(redisKey, JSON.stringify(updatedRecord));
        if (sheetD8 !== config?.directCostsMode || sheetB15 !== config?.revenueFocus) {
          await invalidateAllClientsRedisKeys();
          clearAllClientsMemoryCache();
          clearSsrClientsMemoryCache();
        }
        config = updatedRecord;
      }
    } catch (sheetErr) {
      console.log(`Note reading KeyInfo!Q4:Q9 for ${clientName}:`, sheetErr.message);
    }
  }

  // Merge Redis config with sheet values
  const setupMode = config?.setupMode === true;
  const pulseLive = !setupMode || config?.pulseLive === true;
  let requestConnections = config?.requestConnections === true;
  const accountingTool = config?.accountingTool || sheetQ4 || "None";
  const crmTool = config?.crmTool || sheetQ8 || "None";
  const crmDrives = config?.crmDrives || sheetQ9 || "NA";

  // Check live connection statuses from Vault
  let accountingStatus = { connected: false, tool: accountingTool };
  if (isOAuthTool(accountingTool)) {
    accountingStatus = await getIntegrationStatus({
      clientKey: clientName,
      masterSheetId: resolvedMasterSheetId,
      tool: accountingTool
    });
  }

  let crmStatus = { connected: false, tool: crmTool };
  const cleanCrm = String(crmTool || "").trim().toLowerCase();
  const crmKey = normalizeIntegrationToolKey(crmTool);

  if (isOAuthTool(crmTool)) {
    crmStatus = await getIntegrationStatus({
      clientKey: clientName,
      masterSheetId: resolvedMasterSheetId,
      tool: crmKey
    });
    if (isCrmPickerTool(crmKey) && crmStatus?.connected) {
      const tkiForCfg = await loadTenantKeyInfo(clientName).catch(() => null);
      const crmConn = tkiForCfg?.crm_connection_config || {};
      const hasLinkedSource = hasLinkedCrmSourceConfig({
        toolKey: crmKey,
        crmConn,
        metadata: crmStatus?.metadata || {},
      });
      const sourceSummary = describeConfiguredCrmSource({
        toolKey: crmKey,
        crmConn,
        metadata: crmStatus?.metadata || {},
      });
      crmStatus = {
        ...crmStatus,
        oauthAuthorized: Boolean(crmStatus.connected && !crmStatus.reconnectRequired),
        hasLinkedSource,
        sourceSummary,
        awaitingSourceSelection: Boolean(crmStatus.metadata?.awaitingSourceSelection || !hasLinkedSource),
        connected: Boolean(crmStatus.connected) && hasLinkedSource,
      };
    }
  }

  // Fallback for Google Sheet / Excel with valid sheet parameters in KeyInfo
  if (!crmStatus?.connected && cleanCrm.includes("sheet")) {
    const gUrl = config?.googleSheetUrl;
    if (gUrl && gUrl.startsWith("http")) {
      crmStatus = {
        connected: true,
        tool: "googlesheet",
        status: "connected",
        tenantName: config?.googleSheetTab || "Pipeline",
        companyName: config?.googleSheetTab || "Pipeline"
      };
    }
  } else if (!crmStatus?.connected && cleanCrm.includes("excel")) {
    if (config?.excel?.fileId || config?.excel?.driveId) {
      crmStatus = {
        connected: false,
        reconnectRequired: true,
        tool: "excel",
        status: "reconnect_required",
        tenantName: config?.excel?.sheetName || "Sheet1",
        companyName: config?.excel?.sheetName || "Sheet1"
      };
    }
  }

  // Calculate required tools that require API connection
  const requiredOAuthTools = [];
  if (isOAuthTool(accountingTool)) {
    requiredOAuthTools.push({
      tool: accountingTool.toLowerCase(),
      name: accountingTool,
      type: "accounting",
      connected: Boolean(accountingStatus.connected)
    });
  }
  if (isOAuthTool(crmTool)) {
    requiredOAuthTools.push({
      tool: crmKey,
      name: crmTool,
      type: "crm",
      connected: Boolean(crmStatus.connected)
    });
  }

  const hasRequiredTools = requiredOAuthTools.length > 0;
  const allRequiredToolsConnected = !hasRequiredTools || requiredOAuthTools.every(t => t.connected);

  if (requestConnections && hasRequiredTools && allRequiredToolsConnected) {
    requestConnections = await autoClearRequestConnectionsIfReady_({
      clientName,
      redisKey,
      config: {
        ...(config || {}),
        clientName,
        masterSheetId: masterSheetId || config?.masterSheetId || "",
        setupMode,
        pulseLive,
        requestConnections,
        accountingTool,
        crmTool,
        crmDrives,
      },
      hasRequiredTools,
      allConnected: allRequiredToolsConnected,
    });
  }

  const fullConfig = {
    clientName,
    masterSheetId: masterSheetId || config?.masterSheetId || "",
    setupMode,
    pulseLive,
    requestConnections,
    accountingTool,
    crmTool,
    crmDrives,
    accountingStatus,
    crmStatus,
    requiredOAuthTools,
    allRequiredToolsConnected,
    sheetSyncedAt: config?.sheetSyncedAt || null,
    updatedAt: config?.updatedAt || null,
    updatedBy: config?.updatedBy || null
  };

  return fullConfig;
}

const PORTAL_LIVE_GATE_TTL_MS = 30000;
const PORTAL_LIVE_GATE_MAX_ENTRIES = 500;
const _portalLiveGateCache = new Map();

export function invalidatePortalLiveGateCache(clientName = null) {
  if (!clientName) {
    _portalLiveGateCache.clear();
    return;
  }
  _portalLiveGateCache.delete(normalizeKey(clientName));
}

/**
 * Blocks Pulse-only users from accessing tenant portal APIs while the client is
 * in Setup Holding Gate (setupMode === true && pulseLive !== true).
 */
export async function assertClientPortalLive(sessionUser, clientName, res = null) {
  if (!clientName || !isPulseOnlyUser(sessionUser)) {
    return { allowed: true };
  }
  const norm = normalizeKey(clientName);
  const cached = _portalLiveGateCache.get(norm);
  let gated = false;
  if (cached && cached.expiresAt > Date.now()) {
    gated = cached.gated;
  } else {
    let cfg = null;
    try {
      await ensureRedisConnected(300).catch(() => { });
      const raw = await redisClient.get(getSetupRedisKey(clientName));
      if (raw) cfg = JSON.parse(raw);
    } catch { }
    if (!cfg && isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        const { data: dbClient } = await sb
          .from("clients")
          .select("metadata")
          .eq("normalized_key", norm)
          .maybeSingle();
        if (dbClient?.metadata && typeof dbClient.metadata === "object") {
          cfg = {
            setupMode: dbClient.metadata.setupMode === true,
            pulseLive: dbClient.metadata.pulseLive === true || dbClient.metadata.setupMode !== true,
          };
        }
      } catch { }
    }
    gated = Boolean(cfg && cfg.setupMode === true && !cfg.pulseLive);
    if (_portalLiveGateCache.size >= PORTAL_LIVE_GATE_MAX_ENTRIES) {
      const oldestKey = _portalLiveGateCache.keys().next().value;
      if (oldestKey !== undefined) _portalLiveGateCache.delete(oldestKey);
    }
    _portalLiveGateCache.set(norm, { gated, expiresAt: Date.now() + PORTAL_LIVE_GATE_TTL_MS });
  }
  if (gated) {
    if (res && !res.headersSent) {
      res.status(403).json({
        success: false,
        setupHolding: true,
        error: "Your Pulse workspace is currently being configured and will be available shortly.",
      });
    }
    return { allowed: false };
  }
  return { allowed: true };
}

/**
 * Saves client setup configuration to Redis and persists tool choices to Master Sheet KeyInfo.
 */
export async function saveClientSetupConfig({
  clientName,
  masterSheetId,
  setupMode,
  pulseLive,
  requestConnections,
  accountingTool,
  crmTool,
  crmDrives,
  updatedBy
}) {
  if (!clientName) throw new Error("Missing clientName parameter.");

  const redisKey = getSetupRedisKey(clientName);
  _portalLiveGateCache.delete(normalizeKey(clientName));
  const now = new Date().toISOString();

  // Read existing cached data so we preserve any integration objects (e.g. googleSheet, excel)
  let existing = {};
  try {
    const raw = await redisClient.get(redisKey);
    if (raw) existing = JSON.parse(raw);
  } catch (e) {
    // Ignore read error
  }

  const nextSetupMode = Boolean(setupMode);
  const nextPulseLive = !nextSetupMode
    ? true
    : (pulseLive !== undefined ? Boolean(pulseLive) : false);

  const record = {
    ...existing,
    clientName,
    masterSheetId: masterSheetId || existing.masterSheetId || "",
    setupMode: nextSetupMode,
    pulseLive: nextPulseLive,
    requestConnections: nextSetupMode ? Boolean(requestConnections) : false,
    accountingTool: accountingTool !== undefined ? accountingTool : (existing.accountingTool || "None"),
    crmTool: crmTool !== undefined ? crmTool : (existing.crmTool || "None"),
    crmDrives: crmDrives !== undefined ? crmDrives : (existing.crmDrives || "NA"),
    updatedAt: now,
    updatedBy: updatedBy || existing.updatedBy || "Admin"
  };

  // 1. Persist to Redis and invalidate cached multi-client integration status
  try {
    await redisClient.set(redisKey, JSON.stringify(record));
    await redisClient.del(INTEGRATIONS_STATUS_CACHE_KEY).catch(() => { });
  } catch (err) {
    console.error(`Error writing setup config to Redis for ${clientName}:`, err);
    throw err;
  }

  // 2. Persist tool selections to Supabase (primary) and Master Sheet KeyInfo!Q4, Q8, Q9 (legacy sheet-backed only)
  const realMasterSheetId = unwrapSheetId(masterSheetId || record.masterSheetId);
  let sbClientRow = null;
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: existingClient } = await sb
        .from("clients")
        .select("id, metadata")
        .eq("normalized_key", norm)
        .maybeSingle();
      sbClientRow = existingClient || null;
      if (existingClient?.id) {
        const nextMeta = {
          ...(existingClient.metadata || {}),
          setupMode: Boolean(record.setupMode),
          pulseLive: Boolean(record.pulseLive),
          requestConnections: Boolean(record.requestConnections),
          accountingTool: record.accountingTool || "None",
          crmTool: record.crmTool || "None",
          crmDrives: record.crmDrives || "NA",
        };
        const { error: clMetaErr } = await sb.from("clients").update({ metadata: nextMeta, updated_at: now }).eq("id", existingClient.id);
        if (clMetaErr) throw new Error(`Failed updating client setup metadata: ${clMetaErr.message}`);
        const { error: tkiErr } = await sb
          .from("tenant_key_info")
          .update({
            accounting_tool: record.accountingTool || "None",
            crm_tool: record.crmTool || "None",
            crm_drives: record.crmDrives || "NA",
            updated_at: now,
          })
          .eq("client_id", existingClient.id);
        if (tkiErr) throw new Error(`Failed updating tenant_key_info setup metadata: ${tkiErr.message}`);

        await Promise.allSettled([
          import("./tenantKeyInfoService.js").then(({ invalidateTenantKeyInfoCache }) =>
            invalidateTenantKeyInfoCache(clientName, existingClient.id)
          ),
          import("./clientSettingsService.js").then(({ invalidateClientSettingsOnlyCache }) =>
            invalidateClientSettingsOnlyCache(clientName, { includeCrmPreview: true })
          ),
          import("./cacheService.js").then(({ invalidatePmaClientCache }) =>
            invalidatePmaClientCache(
              existingClient.client_sheet_id || existingClient.id,
              existingClient.master_sheet_id || masterSheetId || null,
              ["setup", "settings", "jobs", "views", "portal"]
            )
          ),
          invalidateAllClientsRedisKeys(),
          Promise.resolve().then(() => {
            clearAllClientsMemoryCache();
            clearSsrClientsMemoryCache();
          }),
          import("./masterEngineService.js").then(({ invalidateSheetContextCache }) => {
            invalidateSheetContextCache();
          }),
          import("./relationalMasterService.js").then(({ invalidateClientRelationalMasterCache }) =>
            invalidateClientRelationalMasterCache(clientName)
          ),
        ]);
      }
    } catch (sbSyncErr) {
      console.warn("Supabase saveClientSetupConfig metadata sync notice:", sbSyncErr.message);
      throw sbSyncErr;
    }
  }

  // 3. Update setup status in Supabase client_setup_state
  try {
    await updateClientSetupOverviewRow(null, {
      clientName,
      status: !record.setupMode ? "LIVE" : "IN_PROGRESS",
      ...(!record.setupMode ? { progressPercent: 100, completedAt: now } : {}),
      accountingTool: record.accountingTool || "None",
      crmTool: record.crmTool || "None",
      crmDrives: record.crmDrives || "NA",
    });
  } catch (overviewErr) {
    console.warn("ClientSetupOverview sync notice:", overviewErr.message);
  }

  const setupBridgePromise = import("./clientSheetBridgeService.js")
    .then(({ scheduleOutboundSheetBridgeSync }) => scheduleOutboundSheetBridgeSync(clientName, ["KeyInfo"]))
    .catch(() => {});
  try {
    waitUntil(setupBridgePromise);
  } catch {}

  return await getClientSetupConfig({ clientName, masterSheetId });
}

/**
 * Fast lookup for the client portal auth gate (/pulse).
 * Safe and fast; returns false for any client without setup mode enabled.
 */
export async function getClientSetupStatusForPortal({ clientName = undefined, masterSheetId = undefined, clientSheetId = undefined, sessionUser = null } = {}) {
  if (!clientName) return { setupMode: false, configuredTools: [], hasDisconnectedTools: false };

  const redisKey = getSetupRedisKey(clientName);
  let config = null;

  if (!redisClient?.isOpen) {
    await ensureRedisConnected(500).catch(() => { });
  }

  try {
    const raw = await redisClient.get(redisKey);
    if (raw) {
      config = JSON.parse(raw);
    }
  } catch (err) {
    console.error(`Error querying Redis setup config for ${clientName}:`, err);
  }
  const loadedFromRedis = Boolean(config);

  // If no Redis config yet, check Supabase clients + tenant_key_info BEFORE hitting Google Sheets
  let resolvedMasterSheetId = unwrapSheetId(masterSheetId || config?.masterSheetId || "");
  let resolvedClientSheetId = unwrapSheetId(clientSheetId || config?.clientSheetId || "");
  let accountingTool = config?.accountingTool || "None";
  let crmTool = config?.crmTool || "None";
  let isSupabaseBackedClient = false;
  let dbClientId = "";
  let dbMeta = null;

  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: dbClient } = await sb
        .from("clients")
        .select("id, master_sheet_id, client_sheet_id, metadata")
        .eq("normalized_key", norm)
        .maybeSingle();
      if (dbClient) {
        isSupabaseBackedClient = true;
        dbClientId = dbClient.id || "";
        dbMeta = dbClient.metadata && typeof dbClient.metadata === "object" ? dbClient.metadata : null;
        if (!resolvedMasterSheetId && dbClient.master_sheet_id) {
          resolvedMasterSheetId = unwrapSheetId(dbClient.master_sheet_id);
        }
        if (!resolvedClientSheetId && dbClient.client_sheet_id) {
          resolvedClientSheetId = unwrapSheetId(dbClient.client_sheet_id);
        }
        if (!config && dbClient.metadata && typeof dbClient.metadata === "object") {
          config = {
            clientName,
            masterSheetId: resolvedMasterSheetId || dbClient.master_sheet_id || "",
            clientSheetId: resolvedClientSheetId || dbClient.client_sheet_id || "",
            setupMode: dbClient.metadata.setupMode === true,
            pulseLive: dbClient.metadata.pulseLive === true || dbClient.metadata.setupMode !== true,
            requestConnections: dbClient.metadata.requestConnections === true,
            accountingTool: dbClient.metadata.accountingTool || accountingTool,
            crmTool: dbClient.metadata.crmTool || crmTool,
            crmDrives: dbClient.metadata.crmDrives || "NA",
          };
          accountingTool = config.accountingTool;
          crmTool = config.crmTool;
        }
        if (dbClient.id && (!loadedFromRedis || !config?.googleSheetUrl || !config?.excel?.fileId || accountingTool === "None" || crmTool === "None")) {
          const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
          const tki = await loadTenantKeyInfo(dbClient.id, { supabase: sb }).catch(() => null);
          if (tki) {
            if (!loadedFromRedis) {
              if (tki.accounting_tool) accountingTool = tki.accounting_tool;
              if (tki.crm_tool) crmTool = tki.crm_tool;
            } else {
              if (accountingTool === "None" && tki.accounting_tool && tki.accounting_tool !== "None") {
                accountingTool = tki.accounting_tool;
              }
              if (crmTool === "None" && tki.crm_tool && tki.crm_tool !== "None") {
                crmTool = tki.crm_tool;
              }
            }
            const crmCfg = tki.crm_connection_config || {};
            config = {
              ...(config || { clientName }),
              masterSheetId: resolvedMasterSheetId || config?.masterSheetId || "",
              clientSheetId: resolvedClientSheetId || config?.clientSheetId || "",
              accountingTool,
              crmTool,
              crmDrives: !loadedFromRedis
                ? (tki.crm_drives || config?.crmDrives || "NA")
                : (config?.crmDrives || tki.crm_drives || "NA"),
              ...(crmCfg.googleSheetUrl ? { googleSheetUrl: crmCfg.googleSheetUrl, googleSheetTab: crmCfg.googleSheetTab || "" } : {}),
              ...(crmCfg.excel?.driveId || crmCfg.excel?.fileId
                ? {
                    excel: {
                      ...(config?.excel || {}),
                      driveId: crmCfg.excel.driveId || "",
                      fileId: crmCfg.excel.fileId || "",
                      sheetName: crmCfg.excel.worksheetName || "",
                    },
                  }
                : {}),
            };
          }
        }
      }
    } catch (_) { }
  }

  const skipSheetsFallback =
    isSupabaseBackedClient ||
    isVirtualSupabaseSheetId(resolvedMasterSheetId) ||
    isVirtualSupabaseSheetId(resolvedClientSheetId);

  const needsInitialSync = !skipSheetsFallback && (!config || (!config.sheetSyncedAt && accountingTool === "None" && crmTool === "None"));

  if (needsInitialSync) {
    try {
      const sheets = await getSheetsClient();
      if (!resolvedClientSheetId) {
        resolvedClientSheetId = await resolveClientSheetIdByClientName(sheets, clientName);
      }
      if (!resolvedMasterSheetId) {
        resolvedMasterSheetId = await resolveMasterSheetIdByClientName(sheets, clientName);
      }
      const targetKeyInfoSheetId = resolvedClientSheetId || resolvedMasterSheetId;
      if (targetKeyInfoSheetId && !isVirtualSupabaseSheetId(targetKeyInfoSheetId)) {
        const res = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: targetKeyInfoSheetId,
            range: "KeyInfo!Q4:Q9"
          })
        );
        const rows = res.data.values || [];
        const sheetQ4 = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "None";
        const sheetQ8 = (rows[4] && rows[4][0]) ? String(rows[4][0]).trim() : "None";
        const sheetQ9 = (rows[5] && rows[5][0]) ? String(rows[5][0]).trim() : "NA";
        if (accountingTool === "None" && sheetQ4 !== "None") accountingTool = sheetQ4;
        if (crmTool === "None" && sheetQ8 !== "None") crmTool = sheetQ8;

        config = {
          ...(config || {}),
          clientName,
          masterSheetId: resolvedMasterSheetId,
          clientSheetId: resolvedClientSheetId,
          setupMode: config?.setupMode === true,
          requestConnections: config?.requestConnections === true,
          accountingTool,
          crmTool,
          crmDrives: config?.crmDrives || sheetQ9,
          sheetSyncedAt: new Date().toISOString(),
          updatedAt: config?.updatedAt || new Date().toISOString()
        };
        await redisClient.set(redisKey, JSON.stringify(config)).catch(() => { });
      }
    } catch (sheetErr) {
      // Non-fatal sheet read note
    }
  }

  const setupMode = config?.setupMode === true;
  const pulseLive = !setupMode || config?.pulseLive === true;
  let requestConnections = config?.requestConnections === true;

  // Evaluate configured tools and connection health
  const configuredTools = [];
  const tkiForPortal = isCrmPickerTool(normalizeIntegrationToolKey(crmTool))
    ? await loadTenantKeyInfo(clientName).catch(() => null)
    : null;
  const portalCrmConn = tkiForPortal?.crm_connection_config || {};

  const checkTool = async (toolName, type) => {
    if (!isOAuthTool(toolName)) return;
    const cleanLower = toolName.toLowerCase();
    const cleanTool = normalizeIntegrationToolKey(toolName);
    /** @type {any} */
    let status = await getIntegrationStatus({
      clientKey: clientName,
      masterSheetId: resolvedMasterSheetId,
      tool: cleanTool
    });

    if (!status?.connected && !status?.reconnectRequired && cleanLower.includes("sheet")) {
      if (config?.googleSheetUrl && config.googleSheetUrl.startsWith("http")) {
        status = { connected: true, status: "connected", tenantName: config.googleSheetTab || "Pipeline" };
      }
    }

    let hasLinkedSpreadsheet = true;
    const computeHasLinkedSpreadsheet = () => {
      if (cleanTool === "googlesheet") {
        return Boolean(
          config?.googleSheetUrl ||
          status?.metadata?.url ||
          status?.metadata?.spreadsheetId ||
          status?.metadata?.spreadsheetTitle
        );
      }
      if (cleanTool === "excel") {
        return Boolean(
          config?.excel?.fileId ||
          config?.excel?.driveId ||
          status?.metadata?.fileId ||
          status?.metadata?.driveId ||
          status?.metadata?.url
        );
      }
      return true;
    };

    hasLinkedSpreadsheet = computeHasLinkedSpreadsheet();

    // Fallback: if Redis config/Vault metadata hasn't cached KeyInfo spreadsheet coords yet, read once from Master Sheet (non-Supabase only)
    if (!skipSheetsFallback && !hasLinkedSpreadsheet && (cleanTool === "excel" || cleanTool === "googlesheet")) {
      try {
        const sheets = await getSheetsClient();
        if (!resolvedMasterSheetId) {
          resolvedMasterSheetId = await resolveMasterSheetIdByClientName(sheets, clientName);
        }
        if (resolvedMasterSheetId) {
          const range = cleanTool === "excel" ? "KeyInfo!X36:X38" : "KeyInfo!X11:X12";
          const kiRes = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: resolvedMasterSheetId,
              range
            })
          );
          const vals = kiRes.data.values || [];
          if (cleanTool === "excel") {
            const driveId = String(vals[0]?.[0] || "").trim();
            const fileId = String(vals[1]?.[0] || "").trim();
            const sheetName = String(vals[2]?.[0] || "").trim();
            if (driveId || fileId) {
              config = {
                ...(config || {}),
                clientName,
                masterSheetId: resolvedMasterSheetId,
                excel: { ...(config?.excel || {}), driveId, fileId, sheetName }
              };
              await redisClient.set(redisKey, JSON.stringify(config)).catch(() => { });
            }
          } else {
            const gUrl = String(vals[0]?.[0] || "").trim();
            const gTab = String(vals[1]?.[0] || "").trim();
            if (gUrl && gUrl.startsWith("http")) {
              config = {
                ...(config || {}),
                clientName,
                masterSheetId: resolvedMasterSheetId,
                googleSheetUrl: gUrl,
                googleSheetTab: gTab
              };
              await redisClient.set(redisKey, JSON.stringify(config)).catch(() => { });
              if (!status?.connected && !status?.reconnectRequired) {
                status = { connected: true, status: "connected", tenantName: gTab || "Pipeline" };
              }
            }
          }
          hasLinkedSpreadsheet = computeHasLinkedSpreadsheet();
        }
      } catch (_) {
        // Non-fatal Master Sheet fallback note
      }
    }

    const isPickerCrm = type === "crm" && isCrmPickerTool(cleanTool);
    const hasLinkedSource = isPickerCrm
      ? hasLinkedCrmSourceConfig({ toolKey: cleanTool, crmConn: portalCrmConn, metadata: status?.metadata || {} })
      : true;
    const sourceSummary = isPickerCrm
      ? describeConfiguredCrmSource({ toolKey: cleanTool, crmConn: portalCrmConn, metadata: status?.metadata || {} })
      : "";
    const oauthAuthorized = Boolean(status?.connected && !status?.reconnectRequired);
    const isConnected = Boolean(status?.connected) && hasLinkedSpreadsheet && hasLinkedSource;
    const hasEverConnected = Boolean(
      status?.updatedAt ||
      status?.lastRefreshedAt ||
      status?.tokens ||
      status?.metadata?.userEmail ||
      status?.reconnectRequired ||
      status?.status === "reconnect_required" ||
      status?.status === "expired"
    );
    const awaitingSourceOnly = Boolean(isPickerCrm && oauthAuthorized && !hasLinkedSource);
    const needsReconnect = awaitingSourceOnly
      ? false
      : ((!isConnected && hasEverConnected) || status?.status === "reconnect_required" || Boolean(status?.reconnectRequired));

    configuredTools.push({
      tool: cleanTool,
      name: formatToolDisplayName(toolName) || toolName,
      type,
      connected: isConnected,
      oauthAuthorized,
      hasLinkedSpreadsheet,
      hasLinkedSource,
      sourceSummary,
      awaitingSourceSelection: awaitingSourceOnly,
      needsReconnect,
      hasEverConnected,
      status: awaitingSourceOnly ? "source_selection_required" : (status?.status || (isConnected ? "connected" : "disconnected")),
      tenantName: status?.tenantName || status?.companyName || ""
    });
  };

  try {
    await Promise.all([
      checkTool(accountingTool, "accounting"),
      checkTool(crmTool, "crm")
    ]);
  } catch (evalErr) {
    console.error(`Error checking tool health for ${clientName}:`, evalErr);
  }

  const unconnectedTools = configuredTools.filter(t => !t.connected);
  const connectedTools = configuredTools.filter(t => t.connected);
  const hasRequiredTools = configuredTools.length > 0;
  const allToolsConnected = !hasRequiredTools || unconnectedTools.length === 0;
  const hasDisconnectedTools = configuredTools.some(t => !t.connected || t.needsReconnect);

  if (requestConnections && hasRequiredTools && allToolsConnected) {
    requestConnections = await autoClearRequestConnectionsIfReady_({
      clientName,
      redisKey,
      config: {
        ...(config || {}),
        clientName,
        masterSheetId: resolvedMasterSheetId,
        clientSheetId: resolvedClientSheetId,
        setupMode,
        pulseLive,
        requestConnections,
        accountingTool,
        crmTool,
      },
      hasRequiredTools,
      allConnected: allToolsConnected,
    });
  }

  const selfServeEdition = Boolean(dbMeta?.selfServeEdition === true);
  const isSandboxTest = Boolean(dbMeta?.isSandboxTest === true);
  const tier2Checklist =
    dbMeta?.tier2Checklist && typeof dbMeta.tier2Checklist === "object"
      ? dbMeta.tier2Checklist
      : null;
  const tier2Dismissed = Boolean(dbMeta?.tier2Dismissed === true);
  let canManageOnboarding = false;
  if (selfServeEdition && sessionUser && dbClientId) {
    if (sessionUser.isAdmin && !sessionUser.isReadOnly) {
      canManageOnboarding = true;
    } else {
      try {
        const access = await canUserManageSelfServeOnboarding(sessionUser, dbClientId);
        canManageOnboarding = Boolean(access?.allowed);
      } catch (_) {
        canManageOnboarding = false;
      }
    }
  }

  return {
    clientId: dbClientId || undefined,
    setupMode,
    pulseLive,
    requestConnections,
    selfServeEdition,
    isSandboxTest,
    tier2Checklist,
    tier2Dismissed,
    canManageOnboarding,
    requiredTools: configuredTools,
    unconnectedTools,
    connectedTools,
    allToolsConnected,
    configuredTools,
    hasDisconnectedTools
  };
}

/**
 * Asynchronously revalidates client setup configs from Google Sheets in the background.
 * Checks clients that haven't been synced from the sheet recently (or whose cache is stale)
 * and updates Redis without blocking the API response.
 */
export function revalidateClientsSetupInBackground(clients = []) {
  if (!Array.isArray(clients) || clients.length === 0) return;

  // Run asynchronously in background without blocking response
  Promise.resolve().then(async () => {
    try {
      const ONE_HOUR = 60 * 60 * 1000;
      const now = Date.now();

      let anyClientChanged = false;
      for (const c of clients) {
        if (!c.clientName || !c.masterSheetId) continue;
        const redisKey = getSetupRedisKey(c.clientName);
        let config = null;
        try {
          const raw = await redisClient.get(redisKey);
          if (raw) config = JSON.parse(raw);
        } catch { }

        const lastSynced = config?.sheetSyncedAt ? new Date(config.sheetSyncedAt).getTime() : 0;
        const isStale = (now - lastSynced) > ONE_HOUR || !config?.directCostsMode;

        if (isStale) {
          try {
            let sheetQ4 = "None";
            let sheetQ8 = "None";
            let sheetQ9 = "NA";
            let sheetB15 = "Revenue";
            let sheetD8 = "Contractors";
            let resolvedFromRel = false;

            const cleanMasterId = unwrapSheetId(c.masterSheetId);
            const isVirtualMaster = !cleanMasterId || isVirtualSupabaseSheetId(cleanMasterId) || c.masterMode === "supabase";
            if (isSupabaseConfigured()) {
              try {
                const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
                const tki = await loadTenantKeyInfo(c.clientName).catch(() => null);
                if (tki) {
                  sheetQ4 = String(tki.accounting_tool || "None").trim() || "None";
                  sheetQ8 = String(tki.crm_tool || "None").trim() || "None";
                  sheetQ9 = String(tki.crm_drives || "NA").trim() || "NA";
                  sheetB15 = String(tki.revenue_or_income_mode || "Revenue").trim() || "Revenue";
                  const rawD8 = String(tki.direct_costs_mode || "Contractors").trim();
                  sheetD8 = sheetB15 === "Income" ? "Pass-through" : (rawD8 === "Pass-through" ? "Pass-through" : "Contractors");
                  resolvedFromRel = true;
                }
              } catch (_) { }
            }

            if (!resolvedFromRel && !isVirtualMaster) {
              const sheets = await getSheetsClient();
              const res = await withRetry(() =>
                sheets.spreadsheets.values.batchGet({
                  spreadsheetId: cleanMasterId,
                  ranges: ["KeyInfo!Q4:Q9", "KeyInfo!B15", "KeyInfo!D8"]
                })
              );
              const valueRanges = res.data.valueRanges || [];
              const rows = valueRanges[0]?.values || [];
              sheetQ4 = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "None";
              sheetQ8 = (rows[4] && rows[4][0]) ? String(rows[4][0]).trim() : "None";
              sheetQ9 = (rows[5] && rows[5][0]) ? String(rows[5][0]).trim() : "NA";
              sheetB15 = String(valueRanges[1]?.values?.[0]?.[0] || "Revenue").trim();
              const rawD8 = String(valueRanges[2]?.values?.[0]?.[0] || "Contractors").trim();
              sheetD8 = sheetB15 === "Income" ? "Pass-through" : (rawD8 === "Pass-through" ? "Pass-through" : "Contractors");
            } else if (!resolvedFromRel) {
              continue;
            }

            if (
              sheetQ4 !== config?.accountingTool ||
              sheetQ8 !== config?.crmTool ||
              sheetQ9 !== config?.crmDrives ||
              sheetB15 !== config?.revenueFocus ||
              sheetD8 !== config?.directCostsMode
            ) {
              anyClientChanged = true;
              console.log(`🔄 Setup Background Sync: Updated config for "${c.clientName}" in Redis: Acc=${sheetQ4}, CRM=${sheetQ8}, Mode=${sheetB15}/${sheetD8}`);
            }

            let preservedSetupMode = config?.setupMode;
            let preservedPulseLive = config?.pulseLive;
            let preservedReqConns = config?.requestConnections;
            if ((!config || preservedSetupMode === undefined) && isSupabaseConfigured()) {
              try {
                const sbMeta = getSupabaseAdmin();
                if (sbMeta) {
                  const normCKey = String(c.clientName || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
                  const { data: clMetaRow } = await sbMeta
                    .from("clients")
                    .select("metadata")
                    .eq("normalized_key", normCKey)
                    .maybeSingle();
                  const cm = clMetaRow?.metadata && typeof clMetaRow.metadata === "object" ? clMetaRow.metadata : null;
                  if (cm) {
                    if (preservedSetupMode === undefined) preservedSetupMode = cm.setupMode === true;
                    if (preservedPulseLive === undefined) preservedPulseLive = cm.pulseLive === true;
                    if (preservedReqConns === undefined) preservedReqConns = cm.requestConnections === true;
                  }
                }
              } catch { }
            }

            const updatedRecord = {
              ...(config || {}),
              clientName: c.clientName,
              masterSheetId: cleanMasterId || unwrapSheetId(c.masterSheetId),
              setupMode: preservedSetupMode === true,
              pulseLive: preservedPulseLive !== undefined ? Boolean(preservedPulseLive) : !(preservedSetupMode === true),
              requestConnections: preservedReqConns === true,
              accountingTool: sheetQ4,
              crmTool: sheetQ8,
              crmDrives: sheetQ9,
              revenueFocus: sheetB15,
              directCostsMode: sheetD8,
              sheetSyncedAt: new Date().toISOString(),
              updatedAt: config?.updatedAt || new Date().toISOString()
            };
            await redisClient.set(redisKey, JSON.stringify(updatedRecord));
          } catch (syncErr) {
            // Ignore background revalidation errors for individual clients
          }
        }
      }
      if (anyClientChanged) {
        try {
          await invalidateAllClientsRedisKeys();
          await invalidateIntegrationsCache();
          clearAllClientsMemoryCache();
          clearSsrClientsMemoryCache();
        } catch { }
      }
    } catch (bgErr) {
      console.warn("Background setup revalidation notice:", bgErr.message);
    }
  });
}

/**
 * ============================================================================
 * ONBOARDING & SETUP CHECKLIST FUNCTIONS (AUTOMATION COMMANDER STORAGE)
 * ============================================================================
 */

let setupTabsVerified = false;

/**
 * Ensure ClientSetupOverview, ClientSetupTasks, and SetupProcessTemplate tabs exist on Automation Commander.
 */
export async function ensureClientSetupTabs() {
  // Retired in Phase 11 Stage 1: setup tabs are stored purely in Supabase (client_setup_state / system_config).
}

function normalizeSetupPhases(phases = []) {
  const defaultMap = new Map(DEFAULT_SETUP_PHASES.map(p => [p.id, p]));
  const legacyTitleMap = {
    "1. infrastructure & sheet linking": "Step 0: Infrastructure & sheet linking",
    "0. infrastructure & sheet linking": "Step 0: Infrastructure & sheet linking",
    "2. settings & tool connections": "Step 1: Settings & tool connections",
    "1. settings & tool connections": "Step 1: Settings & tool connections",
    "3. accounting baseline & data": "Step 2: Accounting baseline & data",
    "2. accounting baseline & data": "Step 2: Accounting baseline & data",
    "4. automations & cadence": "Step 3: CRM setup & review",
    "3. automations & cadence": "Step 3: CRM setup & review",
    "step 3: automations & cadence": "Step 3: CRM setup & review",
    "5. user access & go-live": "Step 4: Go live and final data capture",
    "4. user access & go-live": "Step 4: Go live and final data capture",
    "step 4: user access & go-live": "Step 4: Go live and final data capture"
  };
  return (phases || []).map(p => {
    const def = defaultMap.get(p.id);
    const lowerTitle = String(p.title || "").trim().toLowerCase();
    const normalizedTitle = legacyTitleMap[lowerTitle] || p.title || def?.title || p.id;
    const normalizedDesc =
      (p.id === "phase_5" && String(p.description || "").trim().toLowerCase().includes("client user assignment")) ||
        (p.id === "phase_4" && String(p.description || "").trim().toLowerCase().includes("trigger scheduling"))
        ? def?.description || p.description
        : p.description;
    return {
      ...p,
      title: normalizedTitle,
      description: normalizedDesc,
      adminOnly: p.id === "phase_1" || Boolean(p.adminOnly || def?.adminOnly)
    };
  });
}

const RETIRED_SETUP_TASK_IDS = new Set([
  "p2_select_tools",
  "p3_contractors_info",
  "p3_employee_salaries",
  "p3_dividends_info",
  "p4_review_retainers",
  "p4_agent_trigger",
  "p4_pl_trigger",
  "p4_automation_freq",
  "p4_ac_enrollment",
  "p4_rep_control",
  "p4_eom_jobs",
  "p5_add_users",
]);

const RENAMED_SETUP_TASK_TITLES = {
  p2_connect_accounting: {
    legacyMatches: [
      "connect to accounting tool via pulse vault",
      "connect to accounting tool",
    ],
    title: "Awaiting client connection to accounting tool",
  },
  p2_connect_crm: {
    legacyMatches: [
      "connect to crm tool via pulse vault",
      "connect to crm tool",
    ],
    title: "Awaiting client connection to CRM tool",
  },
  p2_keyinfo_settings: {
    legacyMatches: [
      "adjust core settings in keyinfo (start date, vat, paye, revenue focus, profit share %)",
      "adjust core settings in keyinfo (start date, vat, paye, revenue focus, profit share %, automation cadences)",
    ],
    title: "Adjust core settings in KeyInfo (Start date, VAT, PAYE, Revenue focus, Profit share %, Invoice formatting, Automation cadences)",
  },
  p3_other_expenses: {
    legacyMatches: ["add 'other expenses' forecast amounts into outgoings tab"],
    title: "Create budget",
  },
  p5_email_client: {
    legacyMatches: ["email client with login details and launch live access"],
    title: "Email client saying Pulse is live and requesting further information",
  },
  p4_datachg_flags: {
    legacyMatches: [
      "update other datachgalert flags as required",
      "configure automated alert flags as required",
    ],
    title: "Configure automation presets and sync rules",
  },
};

function normalizeSetupTasks(tasks = []) {
  let changed = false;
  const orderByDefaultId = new Map(
    DEFAULT_SETUP_TASKS_CATALOG.map((t, idx) => [t.id, (idx + 1) * 10])
  );
  const defaultById = new Map(
    DEFAULT_SETUP_TASKS_CATALOG.map((t) => [t.id, t])
  );

  const kept = [];
  const seenIds = new Set();

  for (const t of tasks || []) {
    if (!t || !t.id) continue;
    if (RETIRED_SETUP_TASK_IDS.has(t.id)) {
      changed = true;
      continue;
    }
    seenIds.add(t.id);
    let nextTask = t;
    const def = defaultById.get(t.id);
    if (def && def.phaseId && t.phaseId !== def.phaseId) {
      nextTask = {
        ...nextTask,
        phaseId: def.phaseId,
        order: orderByDefaultId.get(t.id),
      };
      changed = true;
    }
    const renameRule = RENAMED_SETUP_TASK_TITLES[t.id];
    if (renameRule) {
      const lowerTitle = String(nextTask.title || "").trim().toLowerCase();
      if (renameRule.legacyMatches.includes(lowerTitle)) {
        nextTask = { ...nextTask, title: renameRule.title };
        changed = true;
      }
    }
    kept.push(nextTask);
  }

  // Ensure any newly introduced built-in catalog tasks (e.g. p3_select_bank_accounts, p3_starter_pl)
  // are inserted cleanly at the appropriate position if missing from persisted template.
  for (let i = 0; i < DEFAULT_SETUP_TASKS_CATALOG.length; i++) {
    const def = DEFAULT_SETUP_TASKS_CATALOG[i];
    if (seenIds.has(def.id)) continue;
    // Pick an order placed cleanly between its predecessor and successor in the kept list
    const prevDef = i > 0 ? DEFAULT_SETUP_TASKS_CATALOG[i - 1] : null;
    const nextDef = i + 1 < DEFAULT_SETUP_TASKS_CATALOG.length ? DEFAULT_SETUP_TASKS_CATALOG[i + 1] : null;
    const prevTask = prevDef ? kept.find((x) => x.id === prevDef.id) : null;
    const nextTask = nextDef ? kept.find((x) => x.id === nextDef.id) : null;
    let derivedOrder = orderByDefaultId.get(def.id);
    if (prevTask && nextTask && Number.isFinite(Number(prevTask.order)) && Number.isFinite(Number(nextTask.order))) {
      derivedOrder = Math.round((Number(prevTask.order) + Number(nextTask.order)) / 2);
      if (derivedOrder === Number(prevTask.order) || derivedOrder === Number(nextTask.order)) {
        derivedOrder = Number(prevTask.order) + 5;
      }
    } else if (prevTask && Number.isFinite(Number(prevTask.order))) {
      derivedOrder = Number(prevTask.order) + 5;
    } else if (nextTask && Number.isFinite(Number(nextTask.order))) {
      derivedOrder = Math.max(1, Number(nextTask.order) - 5);
    }

    kept.push({
      ...def,
      order: derivedOrder,
      active: true,
      description: "",
    });
    seenIds.add(def.id);
    changed = true;
  }

  // Ensure built-in phase order constraints (p4_crm_list_tab -> p4_datachg_flags -> p4_review_crm)
  const ensureRelativeOrder = (firstId, secondId) => {
    const first = kept.find((x) => x.id === firstId);
    const second = kept.find((x) => x.id === secondId);
    if (first && second && first.phaseId === second.phaseId && Number(first.order) >= Number(second.order)) {
      const tmp = first.order;
      first.order = second.order;
      second.order = tmp === second.order ? tmp + 1 : tmp;
      changed = true;
    }
  };
  ensureRelativeOrder("p2_confirm_tools", "p2_request_connections_email");
  ensureRelativeOrder("p2_request_connections_email", "p2_connect_accounting");
  ensureRelativeOrder("p2_connect_accounting", "p2_connect_crm");
  ensureRelativeOrder("p2_connect_accounting", "p2_keyinfo_settings");
  ensureRelativeOrder("p4_crm_list_tab", "p4_datachg_flags");
  ensureRelativeOrder("p4_datachg_flags", "p4_review_crm");
  ensureRelativeOrder("p4_crm_list_tab", "p4_review_crm");
  ensureRelativeOrder("p5_make_live", "p5_email_client");

  kept.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  return { tasks: kept, changed };
}

const SETUP_PROCESS_TEMPLATE_CONFIG_KEY = "setup_process_template";

function parseSetupTemplateSheetRows_(rows = []) {
  const phasesMap = new Map();
  DEFAULT_SETUP_PHASES.forEach((p, idx) => {
    phasesMap.set(p.id, { ...p, order: idx + 1 });
  });

  const tasks = [];
  rows.forEach((r, idx) => {
    const phaseId = String(r[0] || "").trim();
    const phaseTitle = String(r[1] || "").trim();
    const phaseDesc = String(r[2] || "").trim();
    const phaseOrder = Number(r[3]) || (phasesMap.size + 1);

    if (phaseId) {
      if (!phasesMap.has(phaseId)) {
        phasesMap.set(phaseId, {
          id: phaseId,
          title: phaseTitle || phaseId,
          description: phaseDesc || "",
          order: phaseOrder
        });
      } else {
        const existing = phasesMap.get(phaseId);
        if (phaseTitle) existing.title = phaseTitle;
        if (phaseDesc) existing.description = phaseDesc;
        if (r[3] !== undefined && r[3] !== "") existing.order = Number(r[3]);
      }
    }

    const taskId = String(r[4] || "").trim();
    const taskTitle = String(r[5] || "").trim();
    if (taskId && taskTitle) {
      const taskOrder = r[6] !== undefined && r[6] !== null && r[6] !== "" && !isNaN(Number(r[6])) ? Number(r[6]) : ((idx + 1) * 10);
      const autoCompletable = String(r[7] || "").toUpperCase() === "TRUE";
      const description = String(r[8] || "").trim();
      const active = r[9] === undefined || String(r[9] || "").toUpperCase() !== "FALSE";

      tasks.push({
        id: taskId,
        phaseId,
        title: taskTitle,
        order: taskOrder,
        autoCompletable,
        description,
        active
      });
    }
  });

  const phases = normalizeSetupPhases(Array.from(phasesMap.values()).sort((a, b) => a.order - b.order));
  tasks.sort((a, b) => a.order - b.order);
  return { phases, tasks };
}

/**
 * Returns full setup process template (Phases & Tasks catalog) with Redis & Supabase persistence.
 */
export async function getSetupProcessTemplate(sheets, forceRefresh = false) {
  const cacheKey = "pulse:setup:process_template";
  if (!forceRefresh) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed?.phases?.length && parsed?.tasks?.length) {
          const norm = normalizeSetupTasks(parsed.tasks);
          if (!norm.changed) {
            return {
              ...parsed,
              phases: normalizeSetupPhases(parsed.phases),
              tasks: norm.tasks,
            };
          }
          // Fall through to normalize and persist Supabase/Redis when catalog changed
        }
      }
    } catch (e) {
      console.warn("Redis setup process template read error:", e.message);
    }
  }

  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data: cfgRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", SETUP_PROCESS_TEMPLATE_CONFIG_KEY)
        .maybeSingle();
      if (cfgRow?.value?.phases?.length && cfgRow?.value?.tasks?.length) {
        const norm = normalizeSetupTasks(cfgRow.value.tasks);
        const templateData = {
          phases: normalizeSetupPhases(cfgRow.value.phases),
          tasks: norm.tasks,
        };
        if (norm.changed) {
          try {
            await mutateSystemConfigJsonbWithLock(
              sb,
              SETUP_PROCESS_TEMPLATE_CONFIG_KEY,
              (prev) => ({
                ...(prev && typeof prev === "object" ? prev : cfgRow.value),
                phases: templateData.phases,
                tasks: templateData.tasks,
                updatedAt: new Date().toISOString(),
              }),
              {
                description: "Client onboarding setup phases and task checklist catalog",
                updatedBy: "System (Catalog Sync)",
              }
            );
          } catch (catErr) {
            console.warn("Supabase setup_process_template catalog sync warning:", catErr?.message || catErr);
          }
          try {
            const keys = await scanRedisKeys("pulse:setup:checklist:*");
            if (keys?.length) await redisClient.del(keys);
          } catch (_) { }
        }
        await redisClient.set(cacheKey, JSON.stringify(templateData), { EX: 86400 }).catch(() => { });
        return templateData;
      }
    } catch (sbErr) {
      console.warn("Supabase setup_process_template read warning:", sbErr.message);
    }
  }

  let templateData = {
    phases: normalizeSetupPhases(DEFAULT_SETUP_PHASES),
    tasks: DEFAULT_SETUP_TASKS_CATALOG.map((t, idx) => ({ ...t, order: (idx + 1) * 10, active: true, description: "" }))
  };

  if (sb) {
    try {
      const { error: seedErr } = await sb.from("system_config").upsert({
        key: SETUP_PROCESS_TEMPLATE_CONFIG_KEY,
        value: {
          phases: templateData.phases,
          tasks: templateData.tasks,
          seededAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        description: "Client onboarding setup phases and task checklist catalog",
        updated_by: "System (Migration Seed)"
      });
      if (seedErr) {
        console.warn("Supabase setup_process_template seed warning:", seedErr.message);
      }
    } catch (seedCatchErr) {
      console.warn("Supabase setup_process_template seed warning:", seedCatchErr?.message || seedCatchErr);
    }
  }

  await redisClient.set(cacheKey, JSON.stringify(templateData), { EX: 86400 }).catch(() => { });
  return templateData;
}

/**
 * Saves setup process template changes to Supabase system_config (and AC sheet in legacy mode) and updates Redis cache.
 */
export async function saveSetupProcessTemplate(sheets, { phases, tasks }, userEmail = "admin@pulse") {
  const acId = DEFAULT_AC_SHEET_ID;
  const now = new Date().toISOString();

  const phaseMap = new Map((phases || DEFAULT_SETUP_PHASES).map((p, idx) => [p.id, { ...p, order: p.order || (idx + 1) }]));
  const templateData = {
    phases: normalizeSetupPhases(Array.from(phaseMap.values()).sort((a, b) => a.order - b.order)),
    tasks: (tasks || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0))
  };

  const sb = getSupabaseAdmin();
  if (sb) {
    const { error: tplSaveErr } = await sb.from("system_config").upsert({
      key: SETUP_PROCESS_TEMPLATE_CONFIG_KEY,
      value: {
        phases: templateData.phases,
        tasks: templateData.tasks,
        updatedAt: now,
        updatedBy: userEmail
      },
      description: "Client onboarding setup phases and task checklist catalog",
      updated_by: userEmail || "admin@pulse"
    });
    if (tplSaveErr) throw new Error(`Failed saving setup process template: ${tplSaveErr.message}`);
  }

  await redisClient.set("pulse:setup:process_template", JSON.stringify(templateData), { EX: 86400 }).catch(() => { });

  // Clear client checklist caches so updated template displays immediately
  try {
    const keys = await scanRedisKeys("pulse:setup:checklist:*");
    if (keys && keys.length > 0) {
      await redisClient.del(keys);
    }
  } catch (e) {
    console.warn("Could not invalidate client checklist caches:", e.message);
  }

  // Log in PMA Activity
  await logPmaActivity(sheets, {
    client: "Global",
    category: "Setup",
    action: "edit_setup_process",
    summary: `Updated setup process template: ${(tasks || []).length} steps configured across ${(phases || []).length} phases`,
    user: userEmail
  }).catch(() => { });

  return templateData;
}

/**
 * Resets setup process template back to system defaults.
 */
export async function seedDefaultSetupProcessTemplate(sheets, userEmail = "System Initialiser") {
  const defaultTasks = DEFAULT_SETUP_TASKS_CATALOG.map((t, idx) => ({
    ...t,
    order: (idx + 1) * 10,
    active: true,
    description: ""
  }));
  return await saveSetupProcessTemplate(sheets, {
    phases: DEFAULT_SETUP_PHASES,
    tasks: defaultTasks
  }, userEmail);
}

/**
 * Returns setup overview for all clients (for the Setup screen main table).
 */
export async function getAllClientsSetupOverview(sheets, sessionUser, allOutgoingsClients = []) {
  const acId = DEFAULT_AC_SHEET_ID;
  const overviewMap = new Map();
  const sb = getSupabaseAdmin();

  const clientMetaMap = new Map();

  if (sb) {
    try {
      const [{ data: stateRows }, { data: dbClients }, { data: tkiRows }] = await Promise.all([
        sb.from("client_setup_state").select("client_name, normalized_key, setup_status, accounting_tool, crm_tool, overview_data"),
        sb.from("clients").select("id, client_name, normalized_key, status, client_sheet_url, drive_folder_id, metadata"),
        sb.from("tenant_key_info").select("client_id, accounting_tool, crm_tool"),
      ]);
      const tkiByClientId = new Map((tkiRows || []).filter((t) => t?.client_id).map((t) => [t.client_id, t]));
      for (const c of (dbClients || [])) {
        if (c.normalized_key) clientMetaMap.set(c.normalized_key, c);
        if (c.client_name) clientMetaMap.set(c.client_name.trim().toLowerCase(), c);
      }
      for (const s of (stateRows || [])) {
        const name = String(s.client_name || "").trim();
        if (!name) continue;
        const ov = (s.overview_data && typeof s.overview_data === "object") ? s.overview_data : {};
        const cRow = clientMetaMap.get(s.normalized_key) || clientMetaMap.get(name.toLowerCase()) || {};
        const tkiRow = cRow?.id ? tkiByClientId.get(cRow.id) : null;
        overviewMap.set(name.toLowerCase(), {
          clientName: name,
          status: String(s.setup_status || ov.status || "LIVE").trim(),
          progressPercent: Number(ov.progressPercent ?? 100),
          completedTasks: Number(ov.completedTasks ?? 34),
          totalTasks: Number(ov.totalTasks ?? 34),
          startedAt: ov.startedAt || "",
          completedAt: ov.completedAt || "",
          driveFolderUrl: ov.driveFolderUrl || (cRow.drive_folder_id ? `https://drive.google.com/drive/folders/${cRow.drive_folder_id}` : ""),
          clientSheetUrl: ov.clientSheetUrl || cRow.client_sheet_url || "",
          masterSheetUrl: "",
          reconSheetUrl: "",
          accountingTool: tkiRow?.accounting_tool || s.accounting_tool || cRow?.metadata?.accountingTool || "",
          crmTool: tkiRow?.crm_tool || s.crm_tool || cRow?.metadata?.crmTool || "",
        });
      }
      // Fallback for clients with tenant_key_info / clients.metadata entries missing from client_setup_state
      for (const cRow of (dbClients || [])) {
        const name = String(cRow?.client_name || "").trim();
        if (!name || overviewMap.has(name.toLowerCase())) continue;
        const tkiRow = cRow?.id ? tkiByClientId.get(cRow.id) : null;
        overviewMap.set(name.toLowerCase(), {
          clientName: name,
          status: cRow?.metadata?.setupMode ? "IN_PROGRESS" : "LIVE",
          progressPercent: cRow?.metadata?.setupMode ? 15 : 100,
          completedTasks: cRow?.metadata?.setupMode ? 5 : 34,
          totalTasks: 34,
          startedAt: "",
          completedAt: "",
          driveFolderUrl: cRow.drive_folder_id ? `https://drive.google.com/drive/folders/${cRow.drive_folder_id}` : "",
          clientSheetUrl: cRow.client_sheet_url || "",
          masterSheetUrl: "",
          reconSheetUrl: "",
          accountingTool: tkiRow?.accounting_tool || cRow?.metadata?.accountingTool || "",
          crmTool: tkiRow?.crm_tool || cRow?.metadata?.crmTool || "",
        });
      }
    } catch (sbErr) {
      console.warn("Warning reading Supabase client_setup_state:", sbErr.message);
    }
  }

  const filteredClients = [];
  for (const c of allOutgoingsClients) {
    if (!c.clientName) continue;
    const cMeta = clientMetaMap.get(normalizeKey(c.clientName)) || clientMetaMap.get(c.clientName.trim().toLowerCase());
    if (cMeta) {
      const effStatus = String(cMeta?.metadata?.statusOverride || cMeta?.status || "live").trim().toLowerCase();
      if (["inactive", "archived", "suspended"].includes(effStatus)) continue;
    }
    if (sessionUser && !isUserAuthorizedForClient(sessionUser, c.clientName)) {
      continue;
    }
    filteredClients.push(c);
  }

  let cachedRawValues = [];
  if (filteredClients.length > 0 && redisClient?.isOpen) {
    try {
      const setupKeys = filteredClients.map((c) => getSetupRedisKey(c.clientName));
      cachedRawValues = (await redisClient.mGet(setupKeys)) || [];
    } catch { }
  }

  const results = [];
  for (let i = 0; i < filteredClients.length; i++) {
    const c = filteredClients[i];
    let cached = null;
    try {
      const raw = cachedRawValues[i];
      if (raw) cached = JSON.parse(raw);
    } catch { }

    const cMeta = clientMetaMap.get(normalizeKey(c.clientName)) || clientMetaMap.get(c.clientName.trim().toLowerCase());
    const overview = overviewMap.get(c.clientName.toLowerCase());
    const setupMode =
      cached?.setupMode === true ||
      cMeta?.metadata?.setupMode === true ||
      String(overview?.status || "").toUpperCase() === "IN_PROGRESS";
    const pulseLive = !setupMode || cached?.pulseLive === true || cMeta?.metadata?.pulseLive === true;
    const accountingTool = cached?.accountingTool || overview?.accountingTool || "None";
    const crmTool = cached?.crmTool || overview?.crmTool || "None";

    const status = setupMode ? "IN_PROGRESS" : (overview?.status || "LIVE");
    const progressPercent = overview ? overview.progressPercent : (setupMode ? 15 : 100);
    const completedTasks = overview ? overview.completedTasks : (setupMode ? 5 : 34);

    const isAdminSession = Boolean(sessionUser?.isAdmin);
    results.push({
      clientId: cMeta?.id || c.clientId || "",
      clientName: c.clientName,
      ...(isAdminSession
        ? {
            masterSheetId: c.masterSheetId || "",
            clientSheetId: c.clientSheetId || "",
            clientUrl: c.clientUrl || overview?.clientSheetUrl || "",
            masterUrl: c.masterUrl || overview?.masterSheetUrl || "",
            reconUrl: c.reconUrl || overview?.reconSheetUrl || "",
            driveFolderUrl: overview?.driveFolderUrl || "",
          }
        : {}),
      setupMode,
      pulseLive,
      status,
      progressPercent,
      completedTasks,
      totalTasks: overview?.totalTasks || 34,
      accountingTool,
      crmTool,
      updatedAt: cached?.updatedAt || overview?.startedAt || ""
    });
  }

  // Sort: Clients in Setup Mode / In Progress first, then alphabetically
  results.sort((a, b) => {
    if (a.setupMode && !b.setupMode) return -1;
    if (!a.setupMode && b.setupMode) return 1;
    return a.clientName.localeCompare(b.clientName);
  });

  return results;
}

function formatToolDisplayName(tool) {
  const clean = String(tool || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const labels = {
    xero: "Xero",
    quickbooks: "QuickBooks",
    freeagent: "FreeAgent",
    sage: "Sage",
    clickup: "ClickUp",
    close: "Close",
    capsule: "Capsule",
    hubspot: "HubSpot",
    monday: "Monday",
    pipedrive: "Pipedrive",
    attio: "Attio",
    zoho: "Zoho CRM",
    notion: "Notion",
    airtable: "Airtable",
    asana: "Asana",
    googlesheet: "Google Sheet",
    excel: "Excel",
  };
  return labels[clean] || String(tool || "").trim();
}

/**
 * Returns full checklist state for a specific client (the 5 phases, tasks, completion status, metadata).
 */
export async function getClientChecklistState(sheets, clientName, masterSheetId) {
  if (!clientName) throw new Error("Missing clientName");

  const acId = DEFAULT_AC_SHEET_ID;
  const checklistRedisKey = getChecklistRedisKey(clientName);

  let taskStatusMap = new Map();
  let foundInRedisOrSupabase = false;

  // Try Redis first
  try {
    const raw = await redisClient.get(checklistRedisKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach(t => taskStatusMap.set(t.taskId, t));
        foundInRedisOrSupabase = true;
      }
    }
  } catch (err) {
    console.warn("Redis checklist cache read error:", err.message);
  }

  // If not cached, try Supabase client_setup_state
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!foundInRedisOrSupabase && isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: row, error } = await sb
        .from("client_setup_state")
        .select("tasks_map")
        .eq("normalized_key", norm)
        .maybeSingle();
      if (!error && row) {
        foundInRedisOrSupabase = true;
        if (row.tasks_map && typeof row.tasks_map === "object") {
          for (const [tId, tVal] of Object.entries(row.tasks_map)) {
            if (tId && tVal && typeof tVal === "object") {
              const isComp = tVal.isCompleted !== undefined
                ? Boolean(tVal.isCompleted)
                : String(tVal.status || "").toUpperCase() === "TRUE" || String(tVal.status || "").toLowerCase() === "completed";
              taskStatusMap.set(tId, {
                taskId: tId,
                phaseId: tVal.phaseId || "",
                isCompleted: isComp,
                completedAt: tVal.completedAt || "",
                completedBy: tVal.completedBy || "",
                metadata: tVal.metadata || tVal.notes || "",
              });
            }
          }
        }
      }
    } catch (_) { }
  }

  // Check live setup config & tool status from Vault for auto-completable tasks
  const config = await getClientSetupConfig({ clientName, masterSheetId }).catch(() => null);

  // Auto-complete tool connections if connected in Vault
  if (config?.accountingStatus?.connected) {
    const existing = taskStatusMap.get("p2_connect_accounting") || { taskId: "p2_connect_accounting", phaseId: "phase_2" };
    existing.isCompleted = true;
    existing.metadata = `${formatToolDisplayName(config.accountingTool)} connected`;
    taskStatusMap.set("p2_connect_accounting", existing);
  }
  if (config?.crmStatus?.connected) {
    const existing = taskStatusMap.get("p2_connect_crm") || { taskId: "p2_connect_crm", phaseId: "phase_2" };
    existing.isCompleted = true;
    existing.metadata = `${formatToolDisplayName(config.crmTool)} connected`;
    taskStatusMap.set("p2_connect_crm", existing);
  }

  // Resolve client & master provisioning mode from Supabase clients registry
  const sheetCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
  let clientRowMeta = null;
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const { data } = await sb
        .from("clients")
        .select("client_sheet_id, master_sheet_id, recon_sheet_id, client_script_id, metadata")
        .eq("normalized_key", normalizeKey(clientName))
        .maybeSingle();
      clientRowMeta = data || null;
    } catch (_) { }
  }

  const clientMode = "supabase";
  const masterMode = "supabase";
  const resolvedClientSheetId = clientRowMeta?.client_sheet_id || sheetCtx?.clientSheetId || config?.clientSheetId || "";
  const resolvedMasterSheetId = masterSheetId || clientRowMeta?.master_sheet_id || sheetCtx?.masterSheetId || config?.masterSheetId || "";
  const resolvedReconSheetId = clientRowMeta?.recon_sheet_id || sheetCtx?.reconSheetId || "";

  const hasRealClientSheet = Boolean(
    resolvedClientSheetId &&
    !isVirtualSupabaseSheetId(resolvedClientSheetId) &&
    String(clientRowMeta?.metadata?.sheet_bridge_mode || sheetCtx?.sheetBridgeMode || "").trim().toLowerCase() !== "off"
  );
  const hasRealMasterSheet = false;
  const hasRealReconSheet = false;
  const hasAnyGoogleSheet = hasRealClientSheet;

  const hasCrmSelected = Boolean(
    config?.crmTool &&
    !["none", "na", "n/a", ""].includes(String(config.crmTool).trim().toLowerCase())
  );

  // Fetch Master Sheet KeyInfo parameters before filtering applicability (e.g. Transfers hides initial tax payments)
  let keyInfoSettings = null;
  if (resolvedMasterSheetId) {
    keyInfoSettings = await getMasterKeyInfoSettings(sheets, resolvedMasterSheetId).catch(() => null);
  }
  const isTransfersTaxMethod =
    String(keyInfoSettings?.taxPaymentMethod || "Standard").trim().toLowerCase() === "transfers";

  const isTaskApplicableForMode = (taskId) => {
    if (["p2_connect_crm", "p4_crm_list_tab", "p4_review_crm"].includes(taskId)) {
      return hasCrmSelected;
    }
    if (taskId === "p3_initial_tax_payments") {
      return !isTransfersTaxMethod;
    }
    if (["p1_importrange_auth", "p1_agent_secret"].includes(taskId)) {
      return /** @type {string} */ (masterMode) === "sheet";
    }
    if (["p1_drive_folder", "p1_duplicate_templates", "p1_bookmarks", "p1_rename_gas", "p1_script_ids"].includes(taskId)) {
      return hasAnyGoogleSheet;
    }
    return true;
  };

  // Build full phase structure from dynamic setup process template
  const template = await getSetupProcessTemplate(sheets);
  const phasesCatalog = template?.phases || DEFAULT_SETUP_PHASES;
  const allActiveTasksCatalog = (template?.tasks || DEFAULT_SETUP_TASKS_CATALOG).filter(t => t.active !== false);
  const tasksCatalog = allActiveTasksCatalog.filter(t => isTaskApplicableForMode(t.id));

  const totalTasks = tasksCatalog.length;
  let completedCount = 0;

  const phases = phasesCatalog
    .map(phase => {
      const tasksInPhase = tasksCatalog.filter(t => t.phaseId === phase.id);
      let phaseCompleted = 0;

      const tasks = tasksInPhase.map(catalogTask => {
        const recorded = taskStatusMap.get(catalogTask.id);
        const isCompleted = recorded ? Boolean(recorded.isCompleted) : false;
        if (isCompleted) {
          completedCount++;
          phaseCompleted++;
        }

        let taskTitle = catalogTask.title;
        if (hasRealClientSheet && !hasRealMasterSheet) {
          if (catalogTask.id === "p1_bookmarks") {
            taskTitle = "Create bookmark for new client sheet";
          } else if (catalogTask.id === "p1_duplicate_templates") {
            taskTitle = "Duplicate paired client Google Sheet template";
          } else if (catalogTask.id === "p1_script_ids") {
            taskTitle = "Record client Google Sheet script ID";
          }
        }
        let waitingOnClient = false;
        if (!isCompleted && config?.requestConnections) {
          if (catalogTask.id === "p2_connect_accounting" && isOAuthTool(config.accountingTool)) {
            waitingOnClient = true;
          } else if (catalogTask.id === "p2_connect_crm" && isOAuthTool(config.crmTool)) {
            waitingOnClient = true;
          }
        }

        return {
          id: catalogTask.id,
          phaseId: catalogTask.phaseId,
          title: taskTitle,
          autoCompletable: Boolean(catalogTask.autoCompletable),
          waitingOnClient,
          description: catalogTask.description || "",
          order: catalogTask.order,
          isCompleted,
          completedAt: recorded?.completedAt || "",
          completedBy: recorded?.completedBy || "",
          metadata: recorded?.metadata || ""
        };
      });

      return {
        ...phase,
        totalCount: tasks.length,
        completedCount: phaseCompleted,
        isPhaseComplete: tasks.length > 0 && phaseCompleted === tasks.length,
        tasks
      };
    })
    .filter(phase => phase.tasks.length > 0);

  const progressPercent = totalTasks > 0 ? Math.round((completedCount / totalTasks) * 100) : 100;

  // Cache full catalog status back to Redis so mode toggles never lose task history
  const flatTaskList = allActiveTasksCatalog.map(catalogTask => {
    const recorded = taskStatusMap.get(catalogTask.id);
    return {
      taskId: catalogTask.id,
      id: catalogTask.id,
      phaseId: catalogTask.phaseId,
      title: catalogTask.title,
      autoCompletable: Boolean(catalogTask.autoCompletable),
      description: catalogTask.description || "",
      order: catalogTask.order,
      isCompleted: recorded ? Boolean(recorded.isCompleted) : false,
      completedAt: recorded?.completedAt || "",
      completedBy: recorded?.completedBy || "",
      metadata: recorded?.metadata || ""
    };
  });
  await redisClient.set(checklistRedisKey, JSON.stringify(flatTaskList), { EX: 86400 }).catch(() => { });

  return {
    clientName,
    setupMode: Boolean(config?.setupMode),
    pulseLive: Boolean(config?.pulseLive) || !config?.setupMode,
    clientMode,
    masterMode,
    hasRealClientSheet,
    hasRealMasterSheet,
    hasRealReconSheet,
    clientSheetId: resolvedClientSheetId,
    masterSheetId: resolvedMasterSheetId,
    scriptIds: {
      clientScriptId: clientRowMeta?.client_script_id || "",
    },
    totalTasks,
    completedCount,
    progressPercent,
    phases,
    keyInfoSettings,
    config
  };
}

/**
 * Updates a single checklist task status for a client.
 */
export async function updateClientChecklistTask(sheets, { clientName, taskId, isCompleted, metadata, userEmail }) {
  if (!clientName || !taskId) throw new Error("Missing clientName or taskId");

  const acId = DEFAULT_AC_SHEET_ID;
  const now = new Date().toISOString();
  const template = await getSetupProcessTemplate(sheets).catch(() => null);
  const catalogItem = (template?.tasks || DEFAULT_SETUP_TASKS_CATALOG).find(t => t.id === taskId) || DEFAULT_SETUP_TASKS_CATALOG.find(t => t.id === taskId);
  const phaseId = catalogItem?.phaseId || "";
  const taskTitle = catalogItem?.title || taskId;

  // 1. Primary write to Supabase client_setup_state
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: existingState } = await sb
        .from("client_setup_state")
        .select("tasks_map")
        .eq("normalized_key", norm)
        .maybeSingle();
      const tasksMap = (existingState?.tasks_map && typeof existingState.tasks_map === "object")
        ? { ...existingState.tasks_map }
        : {};
      tasksMap[taskId] = {
        phaseId: phaseId || "",
        isCompleted: Boolean(isCompleted),
        status: isCompleted ? "completed" : "pending",
        completedAt: isCompleted ? now : "",
        completedBy: String(userEmail || "Admin"),
        metadata: String(metadata || ""),
      };
      const { error: taskUpErr } = await sb.from("client_setup_state").upsert({
        client_name: clientName,
        normalized_key: norm,
        tasks_map: tasksMap,
      }, { onConflict: "normalized_key" });
      if (taskUpErr) throw new Error(`Failed updating client checklist task: ${taskUpErr.message}`);
    } catch (sbErr) {
      console.warn("⚠️ Supabase updateClientChecklistTask warning:", sbErr.message);
      throw sbErr;
    }
  }

  // 2. Invalidate checklist cache
  await redisClient.del(getChecklistRedisKey(clientName)).catch(() => { });

  // 3. Log activity
  logPmaActivity({
    action: isCompleted ? "setup_task_completed" : "setup_task_uncompleted",
    details: `${isCompleted ? "Completed" : "Unchecked"} task "${taskTitle}" for ${clientName}`,
    clientName,
    userEmail: userEmail || "Admin"
  }).catch(() => { });

  // Return fresh checklist state and sync overview
  const freshChecklist = await getClientChecklistState(sheets, clientName);
  try {
    await updateClientSetupOverviewRow(sheets, {
      clientName,
      status: freshChecklist.setupMode ? "IN_PROGRESS" : "LIVE",
      progressPercent: freshChecklist.progressPercent,
      completedTasks: freshChecklist.completedCount
    });
  } catch (ovErr) {
    console.warn("Failed to update ClientSetupOverview from task toggle:", ovErr.message);
  }
  return freshChecklist;
}

/**
 * Updates status, progress percent, completed tasks, or completedAt in Supabase client_setup_state (and AC in legacy mode).
 */
export async function updateClientSetupOverviewRow(sheets, {
  clientName = undefined,
  status = undefined,
  progressPercent = undefined,
  completedTasks = undefined,
  completedAt = undefined,
  accountingTool = undefined,
  crmTool = undefined,
  crmDrives = undefined,
}) {
  if (!clientName) return;
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const norm = normalizeKey(clientName);
      const { data: existingState } = await sb
        .from("client_setup_state")
        .select("overview_data")
        .eq("normalized_key", norm)
        .maybeSingle();
      const overviewData = (existingState?.overview_data && typeof existingState.overview_data === "object")
        ? { ...existingState.overview_data }
        : {};
      if (progressPercent !== undefined) overviewData.progressPercent = progressPercent;
      if (completedTasks !== undefined) overviewData.completedTasks = completedTasks;
      if (completedAt !== undefined) overviewData.completedAt = completedAt;
      if (crmDrives !== undefined) overviewData.crmDrives = crmDrives;
      /** @type {Record<string, any>} */
      const upsertPayload = {
        client_name: clientName,
        normalized_key: norm,
        overview_data: overviewData,
        ...(accountingTool !== undefined ? { accounting_tool: accountingTool } : {}),
        ...(crmTool !== undefined ? { crm_tool: crmTool } : {}),
        ...(crmDrives !== undefined ? { crm_drives: crmDrives } : {}),
      };
      if (status !== undefined) {
        upsertPayload.setup_status = status;
        const { data: existingClient } = await sb
          .from("clients")
          .select("metadata")
          .eq("normalized_key", norm)
          .maybeSingle();
        if (existingClient) {
          const nextSetupMode = status === "IN_PROGRESS";
          const { error: clModeErr } = await sb
            .from("clients")
            .update({
              metadata: {
                ...(existingClient.metadata || {}),
                setupMode: nextSetupMode,
                pulseLive: !nextSetupMode,
              },
            })
            .eq("normalized_key", norm);
          if (clModeErr) throw new Error(`Failed updating client setup mode: ${clModeErr.message}`);
        }
      }
      const { error: stateUpErr } = await sb.from("client_setup_state").upsert(upsertPayload, { onConflict: "normalized_key" });
      if (stateUpErr) throw new Error(`Failed updating client setup overview state: ${stateUpErr.message}`);
    } catch (sbErr) {
      throw sbErr;
    }
  }
}

/**
 * Reads core KeyInfo financial parameters directly from Master Sheet.
 */
export async function getMasterKeyInfoSettings(sheets, masterSheetId) {
  if (!masterSheetId) return null;
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId }).catch(() => null);
  if (ctx?.masterMode === "supabase" && (ctx?.phase9CalcMode === "pure_relational" || ctx?.gridStorageRetired) && ctx?.clientId) {
    const { loadTenantKeyInfo, excelSerialToYmd } = await import("./tenantKeyInfoService.js");
    const sb = getSupabaseAdmin();
    const [tki, syncCfg, schedRes] = await Promise.all([
      loadTenantKeyInfo(ctx.clientId),
      sb ? loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => null) : Promise.resolve(null),
      sb ? sb.from("sync_schedules").select("inv_freq, crm_freq, exp_freq").eq("client_id", ctx.clientId).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    if (tki) {
      const fmtPct = (rawVal, fallback = "") => {
        if (rawVal === null || rawVal === undefined || rawVal === "") return fallback;
        if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
          const pct = Math.abs(rawVal) <= 1 ? rawVal * 100 : rawVal;
          const rounded = Math.round(pct * 100) / 100;
          return `${rounded}%`;
        }
        return String(rawVal).trim();
      };
      const rawStart = String(tki.fy_start_date || "").trim();
      let formattedStart = rawStart;
      if (/^\d{4,6}(\.\d+)?$/.test(rawStart)) {
        const ymd = excelSerialToYmd(Number(rawStart));
        if (ymd) {
          formattedStart = `${String(ymd.day).padStart(2, "0")}/${String(ymd.month1).padStart(2, "0")}/${ymd.year}`;
        }
      }
      const invMeta = syncCfg?.inv_app_list_meta || {};
      const hdrF1 = Array.isArray(invMeta.headerRows) && invMeta.headerRows.length > 0 ? invMeta.headerRows[0]?.[5] : null;
      const invoiceNumberFormatting =
        String(tki.automation_config?.invoiceNumberFormatting || hdrF1 || "StripPre").trim() || "StripPre";
      const sampleInvoiceNumbers = Array.from(
        new Set(
          (Array.isArray(invMeta.extraCells) ? invMeta.extraCells : [])
            .filter((cell) => cell && Number(cell.c) === 13 && Number(cell.r) >= 3 && Number(cell.r) <= 19)
            .map((cell) => String(cell.v || "").trim())
            .filter((v) => v && !v.startsWith("#"))
        )
      ).slice(0, 5);
      const revFocus = String(tki.revenue_or_income_mode || "Revenue").trim() || "Revenue";
      const dcMode = revFocus === "Income" ? "Pass-through" : (String(tki.direct_costs_mode || "Contractors").trim() === "Pass-through" ? "Pass-through" : "Contractors");
      const freqCfg = tki.automation_config?.frequencies || {};
      return {
        startDate: formattedStart,
        vatQuarters: String(tki.vat_quarters || "").trim(),
        vatMonths: String(tki.vat_payment_months || "").trim(),
        vatScheme: String(tki.vat_payment_scheme || "").trim(),
        vatRate: fmtPct(tki.vat_rate, "20%"),
        taxPaymentMethod: String(tki.tax_payment_method || "Standard").trim() || "Standard",
        payeCycle: String(tki.paye_cycle || "").trim(),
        payeQuarterMonths: String(tki.paye_quarterly_months || "").trim(),
        revenueFocus: revFocus,
        invoiceMethod: "Whole",
        directCostsMode: dcMode,
        profitShare: fmtPct(tki.profit_share_pct, "0%"),
        contractorMethod: String(tki.cashflow_contractors_method || "").trim(),
        rechargedExpensesDeliveryPct: Number(tki.recharged_expenses_delivery_pct ?? 1) === 0 ? "0%" : "100%",
        invoiceNumberFormatting,
        sampleInvoiceNumbers,
        invoicesFrequency: String(schedRes?.data?.inv_freq || freqCfg.invoices || "").trim(),
        crmFrequency: String(schedRes?.data?.crm_freq || freqCfg.crm || "").trim(),
        expensesFrequency: String(schedRes?.data?.exp_freq || freqCfg.expenses || "").trim(),
        masterDeploymentUrl: "",
      };
    }
  }
  const activeSheets = sheets || (await getSheetsClient());
  const res = await withRetry(() =>
    activeSheets.spreadsheets.values.batchGet({
      spreadsheetId: masterSheetId,
      ranges: ["KeyInfo!A1:X29", "DataChgAlert!Y2:Y4", "InvAppList!F1", "InvAppList!N4:N20"]
    })
  );
  const valueRanges = res.data.valueRanges || [];
  const rows = valueRanges[0]?.values || [];
  const dcaFreqRows = valueRanges[1]?.values || [];
  const invFmtRaw = valueRanges[2]?.values?.[0]?.[0];
  const rawInvRows = valueRanges[3]?.values || [];

  const getCell = (r, c) => (rows[r - 1] && rows[r - 1][c - 1] !== undefined ? String(rows[r - 1][c - 1]).trim() : "");
  const getFreq = (idx) => (dcaFreqRows[idx] && dcaFreqRows[idx][0] !== undefined ? String(dcaFreqRows[idx][0]).trim() : "");
  const rawRechDel = getCell(21, 4);
  const sampleInvoiceNumbers = Array.from(new Set(
    rawInvRows.map((r) => String(r[0] || "").trim()).filter((v) => v && !v.startsWith("#"))
  )).slice(0, 5);

  return {
    startDate: getCell(2, 2),        // B2: Tracker start date
    vatQuarters: getCell(6, 2),      // B6: VAT quarters
    vatMonths: getCell(7, 2),        // B7: VAT payment months
    vatScheme: getCell(8, 2),        // B8: VAT payment scheme
    vatRate: getCell(9, 2),          // B9: VAT rate
    taxPaymentMethod: getCell(10, 2) || "Standard", // B10: Tax payment method (Standard / Transfers)
    payeCycle: getCell(12, 2),       // B12: PAYE cycle
    payeQuarterMonths: getCell(13, 2), // B13: PAYE quarterly months
    revenueFocus: getCell(15, 2),    // B15: Revenue or income focus
    invoiceMethod: "Whole", // F8: Retired "Lines" mode; always ingest whole canonical invoices
    directCostsMode: getCell(15, 2) === "Income" ? "Pass-through" : (getCell(8, 4) === "Pass-through" ? "Pass-through" : "Contractors"), // D8: Job direct costs treatment
    profitShare: getCell(11, 6),     // F11: Profit share %
    contractorMethod: getCell(20, 2),// B20: Cashflow contractors method
    rechargedExpensesDeliveryPct: rawRechDel === "0" || rawRechDel === "0%" || rawRechDel === "0.0%" ? "0%" : "100%", // D21: Recharged expenses delivery %
    invoiceNumberFormatting: String(invFmtRaw || "StripPre").trim() || "StripPre", // InvAppList!F1
    sampleInvoiceNumbers,
    invoicesFrequency: getFreq(0),   // DataChgAlert!Y2: Invoices automation cadence
    crmFrequency: getFreq(1),        // DataChgAlert!Y3: CRM automation cadence
    expensesFrequency: getFreq(2),   // DataChgAlert!Y4: Expenses automation cadence
    masterDeploymentUrl: getCell(29, 24) // X29: Master deployment URL
  };
}

/**
 * Saves core KeyInfo financial parameters (and optional automation cadences) to Master Sheet and marks task complete.
 */
export async function saveMasterKeyInfoSettings(sheets, { masterSheetId, clientName, settings, userEmail }) {
  if (!masterSheetId) throw new Error("Missing masterSheetId");

  const supaCtx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId, masterSheetId, clientName }).catch(() => null);
  const isPureRelMaster = Boolean(
    supaCtx?.clientId &&
    supaCtx?.masterMode === "supabase" &&
    (supaCtx?.phase9CalcMode === "pure_relational" || supaCtx?.gridStorageRetired)
  );

  if (isPureRelMaster && isSupabaseConfigured()) {
    const {
      loadTenantKeyInfo,
      upsertTenantKeyInfo,
      computeDerivedKeyInfoFields,
      parsePercentOrDecimal,
      invalidateTenantKeyInfoCache,
    } = await import("./tenantKeyInfoService.js");
    const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
    const { invalidateSheetContextCache } = await import("./masterEngineService.js");
    const { invalidatePmaClientCache } = await import("./cacheService.js");

    const sb = getSupabaseAdmin();
    const targetClientName = supaCtx.clientName || clientName || "";
    const currentTki = await loadTenantKeyInfo(supaCtx.clientId).catch(() => null);

    const nextFyStart = settings.startDate !== undefined
      ? String(sanitizeFormulaInput(String(settings.startDate))).trim()
      : (currentTki?.fy_start_date || "");
    const nextVatQuarters = settings.vatQuarters !== undefined
      ? String(sanitizeFormulaInput(String(settings.vatQuarters))).trim()
      : (currentTki?.vat_quarters || "");
    const nextRevFocus = settings.revenueFocus !== undefined
      ? String(sanitizeFormulaInput(String(settings.revenueFocus))).trim()
      : (currentTki?.revenue_or_income_mode || "Revenue");
    const nextDcMode = (settings.directCostsMode !== undefined || settings.revenueFocus !== undefined)
      ? (nextRevFocus === "Income" ? "Pass-through" : (settings.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors"))
      : (currentTki?.direct_costs_mode || "Contractors");

    const derived = computeDerivedKeyInfoFields({
      fy_start_date: nextFyStart,
      vat_quarters: nextVatQuarters,
      revenue_or_income_mode: nextRevFocus,
      direct_costs_mode: nextDcMode,
      existingCorpTaxDeadline: currentTki?.corp_tax_deadline || "",
      fyStartSerial: currentTki?.key_info_extra?.fyStartSerial ?? null,
    });

    const typedPatch = {
      fy_start_date: nextFyStart,
      vat_quarters: nextVatQuarters,
      revenue_or_income_mode: nextRevFocus,
      direct_costs_mode: nextDcMode,
      start_month_pattern: {
        ...(currentTki?.start_month_pattern && typeof currentTki.start_month_pattern === "object" ? currentTki.start_month_pattern : {}),
        vatPatternA: derived.e6,
        ...(derived.f6 !== null ? { vatPatternB: derived.f6 } : {}),
      },
      key_info_extra: {
        ...(currentTki?.key_info_extra && typeof currentTki.key_info_extra === "object" ? currentTki.key_info_extra : {}),
        ...(derived.fyStartSerial ? { fyStartSerial: derived.fyStartSerial } : {}),
      },
    };
    if (derived.corp_tax_deadline) typedPatch.corp_tax_deadline = derived.corp_tax_deadline;
    if (settings.vatMonths !== undefined) typedPatch.vat_payment_months = String(sanitizeFormulaInput(String(settings.vatMonths))).trim();
    if (settings.vatScheme !== undefined) typedPatch.vat_payment_scheme = String(sanitizeFormulaInput(String(settings.vatScheme))).trim();
    if (settings.vatRate !== undefined) typedPatch.vat_rate = parsePercentOrDecimal(settings.vatRate, 0.2);
    if (settings.taxPaymentMethod !== undefined) typedPatch.tax_payment_method = String(sanitizeFormulaInput(String(settings.taxPaymentMethod))).trim();
    if (settings.payeCycle !== undefined) typedPatch.paye_cycle = String(sanitizeFormulaInput(String(settings.payeCycle))).trim();
    if (settings.payeQuarterMonths !== undefined) typedPatch.paye_quarterly_months = String(sanitizeFormulaInput(String(settings.payeQuarterMonths))).trim();
    if (settings.invoiceMethod !== undefined) typedPatch.invoice_method = "Whole";
    if (settings.profitShare !== undefined) typedPatch.profit_share_pct = parsePercentOrDecimal(settings.profitShare, 0);
    if (settings.contractorMethod !== undefined) {
      const normMethod = String(sanitizeFormulaInput(String(settings.contractorMethod))).trim().toLowerCase().includes("cell")
        ? "Cell values"
        : "Notes metadata";
      typedPatch.cashflow_contractors_method = normMethod;
    }
    if (settings.rechargedExpensesDeliveryPct !== undefined) {
      const rawPct = String(settings.rechargedExpensesDeliveryPct ?? "").trim();
      typedPatch.recharged_expenses_delivery_pct = rawPct === "0" || rawPct === "0%" || rawPct === "0.0%" ? 0 : 1;
    }

    const existingAuto = currentTki?.automation_config && typeof currentTki.automation_config === "object"
      ? currentTki.automation_config
      : {};
    const nextFreqs = { ...(existingAuto.frequencies || {}) };
    let freqChanged = false;
    if (settings.invoicesFrequency !== undefined) {
      nextFreqs.invoices = String(sanitizeFormulaInput(String(settings.invoicesFrequency || "").trim()));
      freqChanged = true;
    }
    if (settings.crmFrequency !== undefined) {
      nextFreqs.crm = String(sanitizeFormulaInput(String(settings.crmFrequency || "").trim()));
      freqChanged = true;
    }
    if (settings.expensesFrequency !== undefined) {
      nextFreqs.expenses = String(sanitizeFormulaInput(String(settings.expensesFrequency || "").trim()));
      freqChanged = true;
    }
    const nextInvFmt = settings.invoiceNumberFormatting !== undefined
      ? (String(sanitizeFormulaInput(String(settings.invoiceNumberFormatting || "StripPre").trim())) || "StripPre")
      : existingAuto.invoiceNumberFormatting;
    if (freqChanged || settings.invoiceNumberFormatting !== undefined) {
      typedPatch.automation_config = {
        ...existingAuto,
        ...(freqChanged ? { frequencies: nextFreqs } : {}),
        ...(nextInvFmt !== undefined ? { invoiceNumberFormatting: nextInvFmt } : {}),
      };
    }

    await upsertTenantKeyInfo(supaCtx, typedPatch, { supabase: sb });

    // Keep inv_app_list_meta aligned when invoice number formatting changed
    if (settings.invoiceNumberFormatting !== undefined) {
      try {
        const syncCfgData = await loadTenantConnectorConfig(supaCtx, { supabase: sb }).catch(() => null);
        if (syncCfgData?.client_id) {
          const prevMeta = syncCfgData.inv_app_list_meta && typeof syncCfgData.inv_app_list_meta === "object"
            ? { ...syncCfgData.inv_app_list_meta }
            : {};
          const hdrRows = Array.isArray(prevMeta.headerRows) ? prevMeta.headerRows.map((r) => (Array.isArray(r) ? [...r] : [])) : [[]];
          if (!Array.isArray(hdrRows[0])) hdrRows[0] = [];
          hdrRows[0][5] = "Full";
          await patchTenantConnectorConfig(
            supaCtx,
            { inv_app_list_meta: { ...prevMeta, headerRows: hdrRows } },
            { supabase: sb, clientName: targetClientName || supaCtx.clientName }
          );
        }
      } catch (_) { }
    }

    if (freqChanged && targetClientName) {
      const { mirrorAutomationFrequenciesToSyncSchedules } = await import("./masterSyncEngine.js");
      await mirrorAutomationFrequenciesToSyncSchedules(targetClientName, {
        invoices: settings.invoicesFrequency,
        crm: settings.crmFrequency,
        expenses: settings.expensesFrequency,
      }).catch(() => { });
    }

    if (targetClientName && (settings.directCostsMode !== undefined || settings.revenueFocus !== undefined)) {
      try {
        const normKey = normalizeKey(targetClientName);
        const { data: curClient } = await sb.from("clients").select("metadata").eq("id", supaCtx.clientId).maybeSingle();
        const existingMeta = curClient?.metadata && typeof curClient.metadata === "object" ? curClient.metadata : {};
        const { error: clMetaErr } = await sb
          .from("clients")
          .update({ metadata: { ...existingMeta, revenueFocus: nextRevFocus, directCostsMode: nextDcMode } })
          .eq("id", supaCtx.clientId);
        if (clMetaErr) throw new Error(`Failed updating client revenue/direct costs settings: ${clMetaErr.message}`);
        if (redisClient?.isOpen) {
          const setupKey = getSetupRedisKey(targetClientName);
          let existingSetup = {};
          const rawSetup = await redisClient.get(setupKey).catch(() => null);
          if (rawSetup) existingSetup = JSON.parse(rawSetup);
          await redisClient.set(setupKey, JSON.stringify({
            ...existingSetup,
            clientName: targetClientName,
            masterSheetId,
            revenueFocus: nextRevFocus,
            directCostsMode: nextDcMode,
            sheetSyncedAt: new Date().toISOString(),
          })).catch(() => { });
        }
        await invalidateAllClientsRedisKeys().catch(() => { });
        clearAllClientsMemoryCache();
        clearSsrClientsMemoryCache();
      } catch (_) { }
    }

    if (targetClientName && redisClient?.isOpen) {
      await redisClient.del(`pulse:client_settings:${normalizeKey(targetClientName)}`).catch(() => { });
    }
    invalidateTenantKeyInfoCache(targetClientName, supaCtx.clientId);
    invalidateSheetContextCache();

    if (targetClientName) {
      await updateClientChecklistTask(null, {
        clientName: targetClientName,
        taskId: "p2_keyinfo_settings",
        isCompleted: true,
        metadata: "Configured via PMA Settings Form",
        userEmail,
      }).catch(() => { });
    }

    await recalculateClientPureRelational({
      clientId: supaCtx.clientId,
      clientName: targetClientName,
      persist: true,
    });
    await import("./relationalMasterService.js")
      .then(({ invalidateClientRelationalMasterCache }) => invalidateClientRelationalMasterCache(targetClientName))
      .catch(() => {});
    const bgCompPromise = import("./nativeMasterComparisonService.js")
      .then(async ({ invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons }) => {
        invalidateClientNativeMasterCompCache(targetClientName);
        if (
          supaCtx.masterComputeMode === "native" ||
          supaCtx.masterComputeMode === "shadow" ||
          supaCtx.comparisonExecMode === "relational"
        ) {
          await computeAndPersistNativeMasterComparisons(supaCtx, { source: "db" }).catch(() => {});
        }
      })
      .catch(() => {});
    try {
      waitUntil(bgCompPromise);
    } catch {}
    if (supaCtx.sheetBridgeMode && supaCtx.sheetBridgeMode !== "off") {
      const bgBridgePromise = import("./clientSheetBridgeService.js")
        .then(({ scheduleOutboundSheetBridgeSync }) =>
          scheduleOutboundSheetBridgeSync(targetClientName, ["KeyInfo"])
        )
        .catch(() => {});
      try {
        waitUntil(bgBridgePromise);
      } catch {}
    }
    await invalidatePmaClientCache(supaCtx.clientSheetId || null, masterSheetId, ["setup", "settings", "vat", "cash", "views", "dashboard", "performance", "all"]).catch(() => { });

    logPmaActivity({
      action: "master_keyinfo_settings_updated",
      details: `Updated Master Sheet KeyInfo financial parameters for ${targetClientName}`,
      clientName: targetClientName,
      userEmail: userEmail || "Admin",
    }).catch(() => { });

    return await getMasterKeyInfoSettings(null, masterSheetId);
  }

  const activeSheets = sheets || (await getSheetsClient());

  const updates = [];
  if (settings.startDate !== undefined) updates.push({ range: "KeyInfo!B2", values: [[sanitizeFormulaInput(String(settings.startDate))]] });
  if (settings.vatQuarters !== undefined) updates.push({ range: "KeyInfo!B6", values: [[sanitizeFormulaInput(String(settings.vatQuarters))]] });
  if (settings.vatMonths !== undefined) updates.push({ range: "KeyInfo!B7", values: [[sanitizeFormulaInput(String(settings.vatMonths))]] });
  if (settings.vatScheme !== undefined) updates.push({ range: "KeyInfo!B8", values: [[sanitizeFormulaInput(String(settings.vatScheme))]] });
  if (settings.vatRate !== undefined) updates.push({ range: "KeyInfo!B9", values: [[sanitizeFormulaInput(String(settings.vatRate))]] });
  if (settings.payeCycle !== undefined) updates.push({ range: "KeyInfo!B12", values: [[sanitizeFormulaInput(String(settings.payeCycle))]] });
  if (settings.taxPaymentMethod !== undefined) updates.push({ range: "KeyInfo!B10", values: [[sanitizeFormulaInput(String(settings.taxPaymentMethod))]] });
  if (settings.revenueFocus !== undefined) updates.push({ range: "KeyInfo!B15", values: [[sanitizeFormulaInput(String(settings.revenueFocus))]] });
  if (settings.invoiceMethod !== undefined) updates.push({ range: "KeyInfo!F8", values: [["Whole"]] });
  if (settings.directCostsMode !== undefined || settings.revenueFocus !== undefined) {
    let existingRf = "";
    if (!settings.revenueFocus && masterSheetId) {
      try {
        const rfResp = await withRetry(() =>
          activeSheets.spreadsheets.values.get({ spreadsheetId: masterSheetId, range: "KeyInfo!B15", valueRenderOption: "FORMATTED_VALUE" })
        );
        existingRf = String(rfResp?.data?.values?.[0]?.[0] || "").trim();
      } catch {}
    }
    const rf = settings.revenueFocus || existingRf || "Revenue";
    const dcm = rf.toLowerCase() === "income" ? "Pass-through" : (settings.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors");
    updates.push({ range: "KeyInfo!D8", values: [[sanitizeFormulaInput(String(dcm))]] });
  }
  if (settings.profitShare !== undefined) updates.push({ range: "KeyInfo!F11", values: [[sanitizeFormulaInput(String(settings.profitShare))]] });
  if (settings.contractorMethod !== undefined) {
    const normMethod = String(sanitizeFormulaInput(String(settings.contractorMethod))).trim().toLowerCase().includes("cell")
      ? "Cell values"
      : "Notes metadata";
    updates.push({ range: "KeyInfo!B20", values: [[normMethod]] });
  }
  let rechargedRow21Payload = null;
  if (settings.rechargedExpensesDeliveryPct !== undefined) {
    const rawPct = String(settings.rechargedExpensesDeliveryPct ?? "").trim();
    const numVal = rawPct === "0" || rawPct === "0%" || rawPct === "0.0%" ? 0 : 1;
    const c21Note =
      "Recharged expenses delivery % (100% = recharged expenses captured as CoS, 0% = captured within overhead categories)";
    rechargedRow21Payload = { range: "KeyInfo!C21:D21", values: [[c21Note, numVal]] };
    updates.push(rechargedRow21Payload);
  }

  const dcaUpdates = [];
  if (settings.invoicesFrequency !== undefined) {
    dcaUpdates.push({ range: "DataChgAlert!Y2", values: [[sanitizeFormulaInput(String(settings.invoicesFrequency || "").trim())]] });
  }
  if (settings.crmFrequency !== undefined) {
    dcaUpdates.push({ range: "DataChgAlert!Y3", values: [[sanitizeFormulaInput(String(settings.crmFrequency || "").trim())]] });
  }
  if (settings.expensesFrequency !== undefined) {
    dcaUpdates.push({ range: "DataChgAlert!Y4", values: [[sanitizeFormulaInput(String(settings.expensesFrequency || "").trim())]] });
  }

  const invAppUpdates = [];
  if (settings.invoiceNumberFormatting !== undefined) {
    invAppUpdates.push({
      range: "InvAppList!F1",
      values: [["Full"]],
    });
  }

  const allMasterUpdates = [...updates, ...dcaUpdates, ...invAppUpdates];
  if (allMasterUpdates.length > 0) {
    await withRetry(() =>
      activeSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: masterSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: allMasterUpdates
        }
      })
    );

    // If Master is Google Sheet and Client is Supabase, mirror KeyInfo settings (never DataChgAlert/InvAppList) to virtual Client Sheet
    if (updates.length > 0) {
      try {
        const ctx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId, clientName }).catch(() => null);
        if (ctx && ctx.masterMode === "sheet" && ctx.clientMode === "supabase" && ctx.clientSheetId) {
          await withRetry(() =>
            activeSheets.spreadsheets.values.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { valueInputOption: "USER_ENTERED", data: updates },
            })
          );
        }
      } catch (_) { }
    }
  }

  if (dcaUpdates.length > 0 && clientName) {
    const { mirrorAutomationFrequenciesToSyncSchedules } = await import("./masterSyncEngine.js");
    await mirrorAutomationFrequenciesToSyncSchedules(clientName, {
      invoices: settings.invoicesFrequency,
      crm: settings.crmFrequency,
      expenses: settings.expensesFrequency,
    });
  }
  if ((dcaUpdates.length > 0 || invAppUpdates.length > 0) && clientName && redisClient?.isOpen) {
    await redisClient.del(`pulse:client_settings:${normalizeKey(clientName)}`).catch(() => { });
  }

  if (rechargedRow21Payload) {
    try {
      const ctx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId, masterSheetId, clientName }).catch(() => null);
      let clientSheetId = ctx?.clientSheetId || "";
      if (!clientSheetId && masterSheetId) {
        const { resolveClientSheetIdFromMaster } = await import("./masterEngineService.js");
        clientSheetId = await resolveClientSheetIdFromMaster({
          masterSheetId,
          clientName,
        }).catch(() => "");
      }
      if (
        clientSheetId &&
        !(ctx?.masterMode === "sheet" && ctx?.clientMode === "supabase") &&
        !(ctx?.masterMode === "supabase" && ctx?.clientMode === "supabase")
      ) {
        await withRetry(() =>
          activeSheets.spreadsheets.values.batchUpdate({
            spreadsheetId: clientSheetId,
            requestBody: { valueInputOption: "USER_ENTERED", data: [rechargedRow21Payload] },
          })
        );
      }
    } catch (_) { }
  }

  // Auto-mark task p2_keyinfo_settings as completed
  if (clientName) {
    if (isSupabaseConfigured() && (settings.directCostsMode !== undefined || settings.revenueFocus !== undefined)) {
      try {
        const sb = getSupabaseAdmin();
        const normKey = normalizeKey(clientName);
        const { data: curClient, error: curClientErr } = await sb
          .from("clients")
          .select("metadata")
          .eq("normalized_key", normKey)
          .maybeSingle();
        if (curClientErr) {
          throw new Error(`Failed to load client metadata for ${normKey}: ${curClientErr.message}`);
        }
        const existingMeta = curClient?.metadata && typeof curClient.metadata === "object" ? curClient.metadata : {};
        const rf = settings.revenueFocus || existingMeta.revenueFocus || "Revenue";
        const dcm = rf === "Income" ? "Pass-through" : (settings.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors");
        const { error: clMetaErr } = await sb
          .from("clients")
          .update({ metadata: { ...existingMeta, revenueFocus: rf, directCostsMode: dcm } })
          .eq("normalized_key", normKey);
        if (clMetaErr) throw new Error(`Failed updating client metadata for ${normKey}: ${clMetaErr.message}`);
        const { error: tkiErr } = await sb
          .from("tenant_key_info")
          .update({ revenue_or_income_mode: rf, direct_costs_mode: dcm, updated_at: new Date().toISOString() })
          .eq("normalized_key", normKey);
        if (tkiErr) throw new Error(`Failed updating tenant_key_info for ${normKey}: ${tkiErr.message}`);
      } catch (sbErr) {
        throw sbErr;
      }
    }
    await updateClientChecklistTask(activeSheets, {
      clientName,
      taskId: "p2_keyinfo_settings",
      isCompleted: true,
      metadata: "Configured via PMA Settings Form",
      userEmail
    });
    if (redisClient?.isOpen && (settings.directCostsMode !== undefined || settings.revenueFocus !== undefined)) {
      try {
        const setupKey = getSetupRedisKey(clientName);
        let existingSetup = {};
        const rawSetup = await redisClient.get(setupKey);
        if (rawSetup) existingSetup = JSON.parse(rawSetup);
        const rf = settings.revenueFocus || existingSetup.revenueFocus || "Revenue";
        const dcm = rf === "Income" ? "Pass-through" : (settings.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors");
        await redisClient.set(setupKey, JSON.stringify({
          ...existingSetup,
          clientName,
          masterSheetId,
          revenueFocus: rf,
          directCostsMode: dcm,
          sheetSyncedAt: new Date().toISOString()
        }));
        await invalidateAllClientsRedisKeys();
        clearAllClientsMemoryCache();
        clearSsrClientsMemoryCache();
      } catch { }
    }
  }

  logPmaActivity({
    action: "master_keyinfo_settings_updated",
    details: `Updated Master Sheet KeyInfo financial parameters for ${clientName}`,
    clientName,
    userEmail: userEmail || "Admin"
  }).catch(() => { });

  return await getMasterKeyInfoSettings(activeSheets, masterSheetId);
}

const CLIENT_PROVISIONING_TEMPLATES_KEY = "client_provisioning_templates";

/**
 * Loads or seeds the client/master/recon template URLs and Apps Script IDs
 * from Supabase `system_config` (`client_provisioning_templates`), seeding on first read
 * from Row 3 of the legacy Clients Version Tracker sheet (`Clients!A3:T3`).
 */
export async function getProvisioningTemplates(sheets) {
  const sb = getSupabaseAdmin();
  if (sb) {
    try {
      const { data: cfgRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", CLIENT_PROVISIONING_TEMPLATES_KEY)
        .maybeSingle();
      const val = cfgRow?.value;
      if (val && typeof val === "object" && (val.clientTemplateId || val.clientTemplateUrl) && (val.masterTemplateId || val.masterTemplateUrl) && (val.reconTemplateId || val.reconTemplateUrl)) {
        return {
          clientTemplateUrl: val.clientTemplateUrl || "",
          masterTemplateUrl: val.masterTemplateUrl || "",
          reconTemplateUrl: val.reconTemplateUrl || "",
          clientTemplateId: val.clientTemplateId || extractSheetIdFromUrl(val.clientTemplateUrl),
          masterTemplateId: val.masterTemplateId || extractSheetIdFromUrl(val.masterTemplateUrl),
          reconTemplateId: val.reconTemplateId || extractSheetIdFromUrl(val.reconTemplateUrl),
          clientTemplateScriptId: val.clientTemplateScriptId || "",
          masterTemplateScriptId: val.masterTemplateScriptId || "",
          reconTemplateScriptId: val.reconTemplateScriptId || "",
        };
      }
    } catch (sbErr) {
      console.warn("[getProvisioningTemplates] Supabase read warning:", sbErr.message);
    }
  }

  throw new Error("Could not load client provisioning templates from Supabase.");
}

/**
 * Saves the paired client Google Sheet Script ID to Supabase `public.clients`.
 */
export async function saveScriptIdsToTracker(sheets, { clientName, clientScriptId, userEmail }) {
  if (!clientName) throw new Error("Missing clientName");

  const norm = normalizeKey(clientName);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (clientScriptId !== undefined) {
      const { error: scriptIdErr } = await sb
        .from("clients")
        .update({ client_script_id: String(clientScriptId || "") })
        .eq("normalized_key", norm);
      if (scriptIdErr) throw new Error(`Failed saving client script ID for ${clientName}: ${scriptIdErr.message}`);
    }
  }

  const metaParts = [`Client: ${clientScriptId || "NA"}`];

  // Auto-mark task p1_script_ids as complete
  await updateClientChecklistTask(sheets, {
    clientName,
    taskId: "p1_script_ids",
    isCompleted: true,
    metadata: metaParts.join(" | ") || "Saved",
    userEmail
  });

  logPmaActivity({
    action: "setup_script_ids_saved",
    details: `Saved Script IDs for ${clientName}`,
    clientName,
    userEmail: userEmail || "Admin"
  }).catch(() => { });

  return { success: true, rowNum: null };
}

/**
 * ============================================================================
 * FULL CLIENT PROVISIONING ENGINE (DRIVE + SHEETS + MULTI-REGISTRY ENROLLMENT)
 * ============================================================================
 */
function extractDriveFolderId(input) {
  if (!input) return "";
  const str = String(input).trim();
  const folderMatch = str.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch && folderMatch[1]) return folderMatch[1];
  const idParamMatch = str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParamMatch && idParamMatch[1]) return idParamMatch[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(str)) return str;
  return "";
}

export async function provisionNewClientSystem({
  clientName,
  createClientGoogleSheet = null,
  clientMode = "supabase",
  masterMode = "supabase",
  accountingTool = "None",
  crmTool = "None",
  crmDrives = "NA",
  targetParentFolderId = DEFAULT_CLIENTS_FOLDER_ID,
  existingFolderId = "",
  fyStartDate = "",
  isSelfServe = false,
  isSandboxTest = false,
  userEmail = "Admin"
}) {
  if (!clientName || !clientName.trim()) {
    throw new Error("Client name is required");
  }
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase must be configured to provision client workspaces.");
  }

  const cleanClientName = sanitizeFormulaInput(clientName.trim());
  const norm = normalizeKey(cleanClientName);
  const safeAccountingTool = sanitizeFormulaInput(String(accountingTool || "None").trim() || "None");
  const safeCrmTool = sanitizeFormulaInput(String(crmTool || "None").trim() || "None");
  const safeCrmDrives = sanitizeFormulaInput(String(crmDrives || "NA").trim() || "NA");
  const shouldCreateClientSheet = isSelfServe
    ? false
    : typeof createClientGoogleSheet === "boolean"
      ? createClientGoogleSheet
      : clientMode === "sheet";
  const needsClientSheet = shouldCreateClientSheet;
  const needsMasterSheet = false;
  const needsDriveFolder = shouldCreateClientSheet;

  const sb = getSupabaseAdmin();
  if (sb) {
    const { data: existingClient } = await sb
      .from("clients")
      .select("id, client_name")
      .eq("normalized_key", norm)
      .maybeSingle();
    if (existingClient) {
      const conflictErr = new Error(`A client matching "${existingClient.client_name || cleanClientName}" already exists.`);
      conflictErr.statusCode = 409;
      throw conflictErr;
    }
  }

  const sheets = needsDriveFolder ? await getSheetsClient() : null;
  const drive = needsDriveFolder ? await getDriveClient() : null;

  console.log(`🚀 Starting Provisioning for new client: "${cleanClientName}" (pairedClientSheet=${shouldCreateClientSheet})...`);

  // 1. Resolve Client Template ID only when creating an optional paired Client Google Sheet (Rule 17)
  let clientTemplateId = "";
  if (shouldCreateClientSheet) {
    const templates = await getProvisioningTemplates(sheets);
    clientTemplateId = templates?.clientTemplateId || "";
    if (!clientTemplateId) {
      throw new Error("Missing client provisioning template ID in Supabase system_config (`client_provisioning_templates`).");
    }
  }

  // 2. Use Existing Folder or Create Destination Folder in Google Drive (ONLY if at least one sheet is Google Sheets)
  let folderId = "";
  let folderUrl = "";
  if (needsDriveFolder) {
    const parsedExistingId = extractDriveFolderId(existingFolderId);

    if (parsedExistingId) {
      console.log(`  📁 Using existing Drive folder "${parsedExistingId}" for "${cleanClientName}"...`);
      const existingMeta = await withRetry(() =>
        drive.files.get({
          fileId: parsedExistingId,
          fields: "id, name, webViewLink, mimeType",
          supportsAllDrives: true
        })
      );
      if (!existingMeta?.data?.id) {
        throw new Error("Could not access the specified existing Google Drive folder.");
      }
      folderId = existingMeta.data.id;
      folderUrl = existingMeta.data.webViewLink || `https://drive.google.com/drive/folders/${folderId}`;
    } else {
      const parentId = extractDriveFolderId(targetParentFolderId) || DEFAULT_CLIENTS_FOLDER_ID;
      console.log(`  📁 Creating Drive folder "${cleanClientName}" inside parent "${parentId}"...`);
      const folderRes = await drive.files.create({
        requestBody: {
          name: cleanClientName,
          mimeType: "application/vnd.google-apps.folder",
          parents: [parentId]
        },
        fields: "id, name, webViewLink",
        supportsAllDrives: true
      });
      folderId = folderRes.data.id;
      folderUrl = folderRes.data.webViewLink || `https://drive.google.com/drive/folders/${folderId}`;
    }
  }

  // 3. Duplicate Only the Paired Client Google Sheet Template when enabled (Rule 17)
  let clientCopy = null;

  if (needsClientSheet) {
    console.log(`  📋 Copying paired Client Google Sheet template into Google Drive...`);
    clientCopy = await drive.files.copy({
      fileId: clientTemplateId,
      requestBody: {
        name: `${cleanClientName} Agency Management Dashboard`,
        parents: [folderId]
      },
      fields: "id, name, webViewLink"
    });
  }

  const clientSheetId = needsClientSheet ? clientCopy.data.id : `sb-client-${norm}`;
  const masterSheetId = `sb-master-${norm}`;
  const reconSheetId = `sb-recon-${norm}`;

  const clientUrl = needsClientSheet ? (clientCopy.data.webViewLink || `https://docs.google.com/spreadsheets/d/${clientSheetId}/edit`) : "";
  const masterUrl = "";
  const reconUrl = "";
  const now = new Date().toISOString();
  const sheetSyncedAt = now;

  // 4. Grant Editor Permissions on created paired Client Google Sheet (when enabled)
  const createdFileIds = [clientCopy?.data?.id].filter(Boolean);

  if (createdFileIds.length > 0 && drive) {
    const emailsToShare = [
      ...new Set([
        "pulse@pulsedashboard.co.uk",
        "alert-triage-backend@automation-commander.iam.gserviceaccount.com",
        ...getServiceAccountPoolEmails(),
      ]),
    ];
    const groupEmail = (process.env.GOOGLE_SERVICE_ACCOUNT_GROUP_EMAIL || "").trim().toLowerCase();
    for (const fileId of createdFileIds) {
      for (const email of emailsToShare) {
        const isGroup = groupEmail && email.toLowerCase() === groupEmail;
        drive.permissions.create({
          fileId,
          requestBody: { role: "writer", type: isGroup ? "group" : "user", emailAddress: email },
          sendNotificationEmail: false,
          supportsAllDrives: true,
        }).catch(err => console.warn(`Share note for ${email}:`, err.message));
      }
    }
  }

  // 5. Update KeyInfo client/master metadata in paired Client Google Sheet (when created)
  if (needsClientSheet && clientCopy?.data?.id) {
    const clientRefForSheet = clientUrl || clientSheetId;
    const masterRefForSheet = masterSheetId;
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientCopy.data.id,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: [
            { range: "KeyInfo!B1", values: [[cleanClientName]] },
            { range: "KeyInfo!C1", values: [[clientRefForSheet]] },
            { range: "KeyInfo!D1", values: [[masterRefForSheet]] }
          ]
        },
        _bypassSupabaseVirtualSheet: true,
      })
    ).catch(e => console.warn("Client KeyInfo update note:", e.message));

    try {
      const { rawSheets } = getPrimaryRawGoogleClients();
      await ensureOutboundOnlyTabProtections(rawSheets, clientCopy.data.id);
    } catch (protErr) {
      console.warn("Client outbound tab protection note:", protErr.message);
    }
  }

  // 6-8. Control-plane Sheets enrollment retired in Phase 11 Stage 1 (Supabase clients table is authoritative).

  // 9. Seed Overview & Initial Tasks
  const autoDoneTaskIds = new Set([
    ...(needsDriveFolder ? ["p1_drive_folder", "p1_duplicate_templates"] : []),
  ]);
  const hasCrmOnProvision = Boolean(
    crmTool && !["none", "na", "n/a", ""].includes(String(crmTool).trim().toLowerCase())
  );
  const template = await getSetupProcessTemplate(sheets).catch(() => null);
  const catalogTasks = (template?.tasks || DEFAULT_SETUP_TASKS_CATALOG).filter(t => t.active !== false);
  const initialTasksMap = {};
  for (const t of catalogTasks) {
    const isAutoDone = autoDoneTaskIds.has(t.id);
    initialTasksMap[t.id] = {
      phaseId: t.phaseId || "",
      isCompleted: isAutoDone,
      status: isAutoDone ? "completed" : "pending",
      completedAt: isAutoDone ? now : "",
      completedBy: isAutoDone ? "Provisioning Engine" : "",
      metadata: isAutoDone ? "Automated upon creation" : ""
    };
  }

  const isProvisionTaskApplicable = (t) => {
    if (["p2_connect_crm", "p4_crm_list_tab", "p4_review_crm"].includes(t.id)) return hasCrmOnProvision;
    if (["p1_importrange_auth", "p1_agent_secret"].includes(t.id)) return needsMasterSheet;
    if (["p1_drive_folder", "p1_duplicate_templates", "p1_bookmarks", "p1_rename_gas", "p1_script_ids"].includes(t.id)) return needsDriveFolder;
    return true;
  };
  const applicableTasksCount = catalogTasks.filter(isProvisionTaskApplicable).length;
  const applicableCompletedCount = catalogTasks.filter(
    (t) => autoDoneTaskIds.has(t.id) && isProvisionTaskApplicable(t)
  ).length;
  const initialProgressPct = applicableTasksCount > 0
    ? Math.round((applicableCompletedCount / applicableTasksCount) * 100)
    : 0;

  // 9b. Seed Default EoM Tasks for this client into Supabase EoM state (skip sandbox test workspaces)
  if (!isSandboxTest) {
    console.log(`  📋 Seeding Default EoM tasks for "${cleanClientName}"...`);
    try {
      const { applyDefaultEomTasksToClient_ } = await import("./eomTools.js");
      await applyDefaultEomTasksToClient_(sheets, DEFAULT_AC_SHEET_ID, cleanClientName);
    } catch (eomSeedErr) {
      console.warn("EoM default tasks seed note:", eomSeedErr.message);
    }
  }

  // 10. Persist to Redis & Supabase
  const hasSelectedTools = Boolean(
    (accountingTool && accountingTool !== "None") ||
    (crmTool && crmTool !== "None")
  );
  const setupConfigRecord = {
    clientName: cleanClientName,
    masterSheetId,
    clientSheetId,
    clientMode: "supabase",
    masterMode: "supabase",
    createClientGoogleSheet: needsClientSheet,
    setupMode: true,
    requestConnections: hasSelectedTools,
    accountingTool,
    crmTool,
    crmDrives,
    folderUrl,
    clientUrl,
    masterUrl,
    reconUrl,
    sheetSyncedAt: sheetSyncedAt,
    updatedAt: now,
    updatedBy: userEmail
  };
  let provisionedClientId = "";
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      const alertsSchema = await import("./pulseAlertsSchemaStatus.js")
        .then(({ checkPulseAlertsSchemaStatus }) => checkPulseAlertsSchemaStatus(sb))
        .catch(() => null);
      const clientRowPayload = {
        client_name: cleanClientName,
        normalized_key: norm,
        status: "live",
        ...(alertsSchema?.clientsModeColReady ? { alerts_exec_mode: "relational_read" } : {}),
        client_sheet_id: clientSheetId,
        client_sheet_url: clientUrl,
        master_sheet_id: masterSheetId,
        recon_sheet_id: reconSheetId,
        drive_folder_id: folderId,
        metadata: {
          setupMode: true,
          requestConnections: hasSelectedTools,
          folderUrl,
          accountingTool: safeAccountingTool,
          crmTool: safeCrmTool,
          crmDrives: safeCrmDrives,
          phase9_calc_mode: "pure_relational",
          grid_storage_retired: true,
          sheet_bridge_mode: needsClientSheet ? "live" : "off",
          bridge_codec_mode: "direct_sql",
          stage1_read_mode: "pure_entity",
          stage2_write_mode: "pure_entity",
          stage3_automator_mode: "pure_entity",
          alerts_exec_mode: "relational_read",
          ...(isSelfServe
            ? {
                selfServeEdition: true,
                onboardingSource: "self_serve",
                cashflowEnabled: false,
                isSandboxTest: Boolean(isSandboxTest),
                tier2Checklist: {
                  topLineMode: false,
                  categoriesAndContractors: false,
                  teamAndDelivery: false,
                  retainersAndBudget: false,
                  crmRefinement: false,
                },
              }
            : {}),
        },
      };
      let insertedClient = null;
      let clientUpsertErr = null;
      if (isSelfServe) {
        const { data: insData, error: insErr } = await sb.from("clients").insert(clientRowPayload).select("id").maybeSingle();
        insertedClient = insData;
        clientUpsertErr = insErr;
      } else {
        const { data: upsData, error: upsErr } = await sb.from("clients").upsert(clientRowPayload, { onConflict: "normalized_key" }).select("id").maybeSingle();
        insertedClient = upsData;
        clientUpsertErr = upsErr;
      }

      if (clientUpsertErr) {
        if (isSelfServe && (clientUpsertErr.code === "23505" || /duplicate key/i.test(String(clientUpsertErr.message || "")))) {
          throw Object.assign(
            new Error(`A workspace named "${cleanClientName}" already exists. Please add a differentiator (for example, "${cleanClientName} UK").`),
            { statusCode: 409 }
          );
        }
        console.warn("⚠️ Supabase clients upsert warning:", clientUpsertErr.message);
      }
      provisionedClientId = insertedClient?.id || "";

      // Write setup Redis cache AFTER atomic DB client insert succeeds
      await redisClient.set(getSetupRedisKey(cleanClientName), JSON.stringify(setupConfigRecord)).catch(() => { });
      await redisClient.del(getChecklistRedisKey(cleanClientName)).catch(() => { });

      console.log(`  🗄️ Seeding pure-relational PostgreSQL workspace for "${cleanClientName}"...`);
      await seedNewClientTemplatesToSupabase(sheets, {
        clientId: insertedClient?.id || null,
        clientName: cleanClientName,
        normalizedKey: norm,
        createClientGoogleSheet: needsClientSheet,
        clientMode: "supabase",
        masterMode: "supabase",
        clientSheetId,
        clientUrl,
        masterSheetId,
        masterUrl,
        reconSheetId,
        reconUrl,
        accountingTool: safeAccountingTool,
        crmTool: safeCrmTool,
        crmDrives: safeCrmDrives,
        fyStartDate,
        isSelfServe,
      });

      const { error: initStateErr } = await sb.from("client_setup_state").upsert({
        client_id: insertedClient?.id || null,
        client_name: cleanClientName,
        normalized_key: norm,
        setup_status: "IN_PROGRESS",
        accounting_tool: accountingTool || "None",
        crm_tool: crmTool || "None",
        crm_drives: crmDrives || "NA",
        tasks_map: initialTasksMap,
        overview_data: {
          status: "IN_PROGRESS",
          progressPercent: initialProgressPct,
          completedTasks: applicableCompletedCount,
          totalTasks: applicableTasksCount,
          driveFolderUrl: folderUrl,
          clientSheetUrl: clientUrl,
          masterSheetUrl: masterUrl,
          reconSheetUrl: reconUrl,
          startedAt: now,
        },
      }, { onConflict: "normalized_key" });
      if (initStateErr) throw new Error(`Failed initializing client_setup_state for ${cleanClientName}: ${initStateErr.message}`);
    } catch (sbErr) {
      console.warn("⚠️ Supabase provisionNewClientSystem warning:", sbErr.message);
      throw sbErr;
    }
  }

  // Invalidate client list caches so the new client appears immediately across workspaces & portal
  try {
    clearAllClientsMemoryCache();
    clearSsrClientsMemoryCache();
    if (redisClient?.isOpen) {
      await Promise.all([
        invalidateAllClientsRedisKeys(),
        redisClient.del(INTEGRATIONS_STATUS_CACHE_KEY),
      ]);
    }
  } catch (_) { }

  logPmaActivity({
    action: "client_provisioned",
    details: `Provisioned new client "${cleanClientName}" in PostgreSQL (pairedClientSheet=${needsClientSheet})`,
    clientName: cleanClientName,
    userEmail
  }).catch(() => { });

  console.log(`✅ Client "${cleanClientName}" successfully provisioned!`);

  return {
    success: true,
    clientId: provisionedClientId,
    clientName: cleanClientName,
    clientMode: "supabase",
    masterMode: "supabase",
    createClientGoogleSheet: needsClientSheet,
    setupMode: true,
    requestConnections: hasSelectedTools,
    accountingTool: accountingTool || "None",
    crmTool: crmTool || "None",
    hasRealClientSheet: needsClientSheet,
    hasRealMasterSheet: needsMasterSheet,
    folderUrl,
    clientUrl,
    masterUrl,
    reconUrl,
    clientSheetId,
    masterSheetId,
    reconSheetId
  };
}

export function normalizeIntegrationToolKey(tool = "") {
  const t = String(tool || "").trim().toLowerCase();
  if (!t) return "";
  if (t === "google-sheet" || t === "google sheet" || t === "googlesheet" || t.includes("sheet")) return "googlesheet";
  if (t.includes("excel")) return "excel";
  if (t === "quickbooks" || t === "qb" || t.includes("quickbooks")) return "quickbooks";
  if (t.includes("freeagent") || t === "free_agent") return "freeagent";
  if (t.includes("sage")) return "sage";
  if (t.includes("xero")) return "xero";
  if (t.includes("hubspot")) return "hubspot";
  if (t.includes("pipedrive")) return "pipedrive";
  if (t.includes("monday")) return "monday";
  if (t.includes("clickup")) return "clickup";
  if (t.includes("close")) return "close";
  if (t.includes("capsule")) return "capsule";
  if (t.includes("attio")) return "attio";
  if (t.includes("zoho")) return "zoho";
  if (t.includes("notion")) return "notion";
  if (t.includes("airtable")) return "airtable";
  if (t.includes("asana")) return "asana";
  return t;
}

/**
 * Enforces feature-level access for Portal cashflow & taxes routes.
 * Staff (`canAccessPma`) always pass; non-PMA callers receive 403
 * when the feature flag is explicitly disabled (`"No"`).
 */
export async function assertPortalCashOrTaxesAllowed(
  sessionUser,
  { clientId = "", clientName = "", feature = "cash" } = {}
) {
  if (!sessionUser) {
    return { allowed: false, status: 401, error: "Unauthorized: Active session required." };
  }
  if (canAccessPma(sessionUser)) {
    return { allowed: true };
  }
  if (!isSupabaseConfigured()) {
    return { allowed: true };
  }
  try {
    const sb = getSupabaseAdmin();
    if (!sb) {
      return { allowed: false, status: 503, error: "Unable to verify workspace feature permissions." };
    }
    const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    const target = clientId || clientName;
    if (!target) {
      return { allowed: false, status: 403, error: "Workspace context required." };
    }
    const tki = await loadTenantKeyInfo(target, { supabase: sb });
    const flags = tki?.portal_feature_flags && typeof tki.portal_feature_flags === "object"
      ? tki.portal_feature_flags
      : {};
    if (feature === "cash") {
      const cashFlag = String(flags.showCashMenu ?? "Yes").trim().toLowerCase();
      if (cashFlag === "no" || cashFlag === "false") {
        return { allowed: false, status: 403, error: "Cashflow forecasting is not enabled for this workspace." };
      }
    } else if (feature === "taxes") {
      const taxFlag = String(flags.showTaxes ?? "No").trim().toLowerCase();
      if (taxFlag === "no" || taxFlag === "false") {
        return { allowed: false, status: 403, error: "Taxes view is not enabled for this workspace." };
      }
    }
  } catch {
    return { allowed: false, status: 503, error: "Unable to verify workspace feature permissions." };
  }
  return { allowed: true };
}

/**
 * Enforces workspace-level access for Portal budget functionality.
 * Self-serve workspaces (`metadata.selfServeEdition === true`) never have budget access
 * (for any user). Managed workspaces honor `portal_feature_flags.showBudget` for non-PMA users.
 */
export async function assertPortalBudgetAllowed(
  sessionUser,
  { clientId = "", clientName = "" } = {}
) {
  if (!sessionUser) {
    return { allowed: false, status: 401, error: "Unauthorized: Active session required." };
  }
  if (!isSupabaseConfigured()) {
    return { allowed: true };
  }
  try {
    const sb = getSupabaseAdmin();
    if (!sb) {
      return { allowed: false, status: 503, error: "Unable to verify workspace feature permissions." };
    }

    let resolvedClientId = String(clientId || "").trim();
    let clientMeta = null;

    if (resolvedClientId && isUuidString(resolvedClientId)) {
      const { data: clRow } = await sb
        .from("clients")
        .select("id, metadata")
        .eq("id", resolvedClientId)
        .maybeSingle();
      if (clRow) {
        resolvedClientId = clRow.id;
        clientMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
      }
    }
    if (!clientMeta && clientName) {
      const norm = normalizeKey(clientName);
      if (norm) {
        const { data: clRow } = await sb
          .from("clients")
          .select("id, metadata")
          .eq("normalized_key", norm)
          .maybeSingle();
        if (clRow) {
          resolvedClientId = clRow.id || resolvedClientId;
          clientMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
        }
      }
    }

    if (clientMeta?.selfServeEdition === true) {
      return {
        allowed: false,
        status: 403,
        error: "Budget functionality is not enabled for this workspace.",
      };
    }

    if (canAccessPma(sessionUser)) {
      return { allowed: true };
    }

    const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    const target = (isUuidString(resolvedClientId) ? resolvedClientId : "") || clientName;
    if (!target) {
      return { allowed: false, status: 403, error: "Workspace context required." };
    }
    const tki = await loadTenantKeyInfo(target, { supabase: sb });
    const flags = tki?.portal_feature_flags && typeof tki.portal_feature_flags === "object"
      ? tki.portal_feature_flags
      : {};
    const budFlag = String(flags.showBudget ?? "Yes").trim().toLowerCase();
    if (budFlag === "no" || budFlag === "false") {
      return {
        allowed: false,
        status: 403,
        error: "Budget view is not enabled for this workspace.",
      };
    }
  } catch {
    return { allowed: false, status: 503, error: "Unable to verify workspace feature permissions." };
  }
  return { allowed: true };
}

/**
 * Authorizes disconnecting a client integration: PMA staff always pass;
 * self-serve workspace owners & scope-matched collaborators may disconnect
 * integrations on their own self-serve workspace (never advisor grants).
 */
export async function canUserDisconnectClientIntegration(
  sessionUser,
  { clientId = "", clientName = "", tool = "" } = {}
) {
  if (!sessionUser || sessionUser.isReadOnly) return false;
  if (canAccessPma(sessionUser)) return true;
  const normTool = normalizeIntegrationToolKey(tool);
  if (!normTool) return false;
  const isAccTool = ["xero", "quickbooks", "freeagent", "sage"].includes(normTool);
  try {
    const { resolveClientRecordByName } = await import("./userPermissions.js");
    const { canUserManageSelfServeOnboarding } = await import("./workspaceMembershipService.js");
    let targetClientId = isUuidString(clientId) ? clientId : "";
    if (!targetClientId && clientName) {
      const rec = await resolveClientRecordByName(clientName).catch(() => null);
      targetClientId = rec?.clientId || "";
    }
    if (!targetClientId) return false;
    const access = await canUserManageSelfServeOnboarding(sessionUser, targetClientId, {
      requiredScope: isAccTool ? "accounting" : "crm",
    });
    return Boolean(access?.allowed && access?.isSelfServe);
  } catch {
    return false;
  }
}

/**
 * Ensures Portal ClientUsers can only connect or link an integration when it matches
 * the workspace's configured tool and is either requested in Setup Mode or needs reconnect.
 */
export async function assertPortalClientIntegrationConnectAllowed(
  sessionUser,
  { clientName = "", masterSheetId = "", clientSheetId = "", tool = "" } = {}
) {
  if (!sessionUser) {
    return { allowed: false, status: 401, error: "Active session required." };
  }
  if (canAccessPma(sessionUser)) {
    return { allowed: true };
  }
  const normTool = normalizeIntegrationToolKey(tool);
  if (!normTool) {
    return { allowed: false, status: 403, error: "Forbidden: Unknown integration target." };
  }
  if (!clientName) {
    return { allowed: false, status: 403, error: "Forbidden: Client context required." };
  }

  let effectiveMasterId = masterSheetId || "";
  if (!effectiveMasterId) {
    effectiveMasterId = await resolveMasterSheetIdByClientName(null, clientName).catch(() => "");
  }

  const cfg = await getClientSetupConfig({
    clientName,
    masterSheetId: effectiveMasterId,
    clientSheetId: clientSheetId || "",
  }).catch(() => null);
  if (!cfg) {
    return { allowed: false, status: 403, error: "Forbidden: Unable to verify workspace integration state." };
  }

  const cfgAcc = normalizeIntegrationToolKey(cfg.accountingTool);
  const cfgCrm = normalizeIntegrationToolKey(cfg.crmTool);

  // Self-serve Workspace Owners and invited Collaborators may choose, switch, or connect
  // integrations during Setup Mode (and connect/reconnect in Tier 2) without requiring an Admin request flag.
  try {
    const { resolveClientRecordByName } = await import("./userPermissions.js");
    const { canUserManageSelfServeOnboarding } = await import("./workspaceMembershipService.js");
    const rec = await resolveClientRecordByName(clientName).catch(() => null);
    if (rec?.clientId) {
      const isAccTool = ["xero", "quickbooks", "freeagent", "sage"].includes(normTool);
      const access = await canUserManageSelfServeOnboarding(sessionUser, rec.clientId, {
        requiredScope: isAccTool ? "accounting" : "crm",
      });
      if (access?.isSelfServe) {
        if (!access.allowed) {
          return {
            allowed: false,
            status: 403,
            error: "Forbidden: Your workspace role does not allow configuring this integration.",
          };
        }
        return { allowed: true };
      }
    }
  } catch { }

  let targetStatus = null;
  if (normTool === cfgAcc) {
    targetStatus = cfg.accountingStatus;
  } else if (normTool === cfgCrm) {
    targetStatus = cfg.crmStatus;
  } else {
    return { allowed: false, status: 403, error: "Forbidden: This integration is not configured for your workspace." };
  }

  const isConnectedHealthy = Boolean(targetStatus?.connected && !targetStatus?.reconnectRequired);
  if (cfg.setupMode === true) {
    if (cfg.requestConnections !== true) {
      return { allowed: false, status: 403, error: "Forbidden: Integration connection has not been requested." };
    }
    if (isConnectedHealthy) {
      return { allowed: false, status: 403, error: "Forbidden: This integration is already connected. Contact your account manager to change it." };
    }
    return { allowed: true };
  }

  if (isConnectedHealthy) {
    return { allowed: false, status: 403, error: "Forbidden: This integration is already active. Contact your account manager to change it." };
  }
  return { allowed: true };
}

