/**
 * ============================================================================
 * INTEGRATIONS STATUS ROUTE: /api/integrations/status
 * ============================================================================
 * 
 * Returns non-sensitive integration health and connection status.
 * Supports:
 * - ?all=true: Returns all clients in exact AutoUpdates order with their
 *   configured Accounting tool and CRM tool from KeyInfo, plus live Vault statuses.
 * - Single client mode: ?clientKey=...&masterSheetId=... for individual client status.
 */

import { getIntegrationStatus, getSharedXeroGrant, INTEGRATIONS_STATUS_CACHE_KEY } from "../../../services/vaultService.js";
import { hasXeroAttachmentScope } from "../../../services/xeroService.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { DEFAULT_AC_SHEET_ID, matchesClientName, isUserAuthorizedForClient, assertSetupClientSheetBinding, resolveClientNameBySheetId, canAccessPma, isReadOnlySession, installSheetIdBoundary } from "../../../services/userPermissions.js";
import { getClientSetupConfig, revalidateClientsSetupInBackground, normalizeIntegrationToolKey } from "../../../services/setupService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { sanitizeSpreadsheetTerms, redactIntegrationsStatusForUser, mapWithConcurrency } from "../../../utils/helpers.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { memoryCache } from "../../../services/cacheService.js";
import { redisClient, ensureRedisConnected } from "../../../services/redisClient.js";

async function getClientDirectoryMeta_() {
  const excluded = new Set();
  const idByName = new Map();
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return { excluded, idByName };
    const { data: statusRows } = await sb
      .from("clients")
      .select("id, client_name, status, metadata");
    for (const c of (statusRows || [])) {
      const lowerName = String(c?.client_name || "").trim().toLowerCase();
      if (!lowerName) continue;
      if (c.id) idByName.set(lowerName, c.id);
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      if (eff === "inactive" || eff === "archived" || eff === "suspended") {
        excluded.add(lowerName);
      }
    }
  } catch (_) { }
  return { excluded, idByName };
}

const INTEGRATIONS_STATUS_L1_TTL_SECONDS = 300;

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ error: "Active session required." });
  }
  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("integrations-status", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
  }

  const reqClientId = String(req.query.clientId || "").trim();
  let { all, clientKey, clientName, masterSheetId, refresh, force } = req.query;
  const forceRefresh = (refresh === "true" || force === "true") && Boolean(sessionUser.isAdmin);

  // Mode 1: All Clients Status (for the new Multi-Client Integrations page)
  if (all === "true" || all === "1") {
    if (!canAccessPma(sessionUser)) {
      return res.status(403).json({ error: "Access denied: PMA privileges required." });
    }

    const cacheKey = INTEGRATIONS_STATUS_CACHE_KEY;

    if (!redisClient?.isOpen) {
      await ensureRedisConnected(500).catch(() => {});
    }

    if (forceRefresh) {
      memoryCache.del(cacheKey);
      if (redisClient?.isOpen) {
        try { await redisClient.del(cacheKey); } catch (e) { }
      }
    } else {
      let cachedData = null;
      if (redisClient?.isOpen) {
        try {
          const raw = await redisClient.get(cacheKey);
          if (raw) {
            cachedData = JSON.parse(raw);
            memoryCache.set(cacheKey, cachedData, INTEGRATIONS_STATUS_L1_TTL_SECONDS);
          } else {
            // Redis key is deleted (invalidated) -> purge in-memory cache
            memoryCache.del(cacheKey);
          }
        } catch (e) { }
      } else {
        cachedData = memoryCache.get(cacheKey);
      }

      if (cachedData) {
        const { excluded: excludedClientNamesSet, idByName } = await getClientDirectoryMeta_();
        let scopedClients = (cachedData.allClients || [])
          .filter(c => !excludedClientNamesSet.has(String(c?.clientName || "").trim().toLowerCase()))
          .map(c => {
            const lowerName = String(c?.clientName || "").trim().toLowerCase();
            const resolvedId = c.clientId || idByName.get(lowerName) || "";
            return resolvedId && c.clientId !== resolvedId ? { ...c, clientId: resolvedId } : c;
          });
        const redactedPayload = redactIntegrationsStatusForUser(
          { allClients: scopedClients, sharedXero: cachedData.sharedXero || null },
          sessionUser,
          { allowPmaDetails: true, matchesClientFn: matchesClientName }
        );
        scopedClients = redactedPayload.allClients || [];

        let attentionCount = 0;
        for (const c of scopedClients) {
          const accTool = normalizeIntegrationToolKey(c.accountingTool);
          const crmTool = normalizeIntegrationToolKey(c.crmTool);
          if (c.integrations?.[accTool]?.reconnectRequired) attentionCount++;
          if (c.integrations?.[crmTool]?.reconnectRequired) attentionCount++;
        }
        if (sessionUser.isAdmin && cachedData.sharedXero?.reconnectRequired) attentionCount++;

        return res.status(200).json({
          success: true,
          allClients: scopedClients,
          sharedXero: redactedPayload.sharedXero || null,
          attentionCount
        });
      }
    }

    function evaluateAutomationHealth({ frequency = undefined, isRunning = undefined, lastCommandTime = undefined, signalFeedback = undefined, lastRunEndTime = undefined, summary = undefined } = {}) {
      const freq = String(frequency || "").trim();
      const running = Boolean(isRunning);
      const feedback = String(signalFeedback || "").trim();
      const sum = String(summary || "").trim();
      const lastCmd = String(lastCommandTime || "").trim();
      const lastEnd = String(lastRunEndTime || "").trim();

      const isFailureFeedback = feedback.toLowerCase().includes("fail") || feedback.toLowerCase().includes("error") || feedback.startsWith("Flag:");
      const isFailureSummary = sum.toLowerCase().includes("failure") || sum.toLowerCase().includes("error");

      let status = "inactive";
      let statusLabel = "Not scheduled";

      if (isFailureFeedback || isFailureSummary) {
        status = "error";
        statusLabel = "Attention required";
      } else if (running) {
        status = "running";
        statusLabel = "Sequence running";
      } else if (feedback.includes("OK") || (sum && !isFailureSummary) || lastEnd) {
        status = "healthy";
        statusLabel = "Sequences running successfully";
      } else if (!freq || freq === "-" || freq.toLowerCase() === "none") {
        status = "inactive";
        statusLabel = "Not scheduled";
      } else if (lastCmd) {
        status = "pending";
        statusLabel = "Signal sent (pending run)";
      }

      return {
        status,
        statusLabel,
        frequency: freq || "None",
        isRunning: running,
        lastCommandTime: lastCmd,
        signalFeedback: feedback,
        lastRunEndTime: lastEnd,
        summary: sum
      };
    }

    try {
      const { excluded: excludedClientNamesSet } = await getClientDirectoryMeta_();
      let clients = [];

      const sb = getSupabaseAdmin();
      const [
        { data: sbClients, error: sbErr },
        { data: sbSchedules, error: schedErr },
      ] = await Promise.all([
        sb
          .from("clients")
          .select("id, client_name, normalized_key, status, metadata, client_sheet_id, master_sheet_id")
          .order("client_name", { ascending: true }),
        sb.from("sync_schedules").select("*"),
      ]);

      if (sbErr) {
        throw new Error(`Failed loading clients from Supabase: ${sbErr.message}`);
      }

      if (Array.isArray(sbClients) && sbClients.length > 0) {
        const schedByName = new Map();
        if (!schedErr && Array.isArray(sbSchedules)) {
          for (const s of sbSchedules) {
            const key = String(s?.client_name || "").trim().toLowerCase();
            if (key) schedByName.set(key, s);
          }
        }

        const defaultAuto = evaluateAutomationHealth({});
        const healthPriority = { error: 5, running: 4, pending: 3, healthy: 2, inactive: 1 };

        for (const sc of sbClients) {
          const cName = String(sc?.client_name || "").trim();
          if (!cName) continue;
          const eff = String(sc?.metadata?.statusOverride || sc?.status || "live").trim().toLowerCase();
          if (["inactive", "archived", "suspended"].includes(eff)) continue;

          const normKey = String(sc?.normalized_key || "").trim();
          const resolvedClientSheetId =
            String(sc?.client_sheet_id || "").trim() ||
            (normKey ? `sb-client-${normKey}` : "");
          const resolvedMasterSheetId =
            String(sc?.master_sheet_id || "").trim() ||
            (normKey ? `sb-master-${normKey}` : "");

          const sched = schedByName.get(cName.toLowerCase()) || null;
          const flags = (sched?.flags && typeof sched.flags === "object") ? sched.flags : {};
          const inFlightMs = flags.in_flight_since ? Date.parse(flags.in_flight_since) : NaN;
          const hasActiveInFlight = !Number.isNaN(inFlightMs) && (Date.now() - inFlightMs) < 310_000;
          const inFlightSeqs = Array.isArray(flags.in_flight_seqs) ? flags.in_flight_seqs : null;

          const crmAuto = sched
            ? evaluateAutomationHealth({
              frequency: sched.crm_freq,
              isRunning: hasActiveInFlight && (!inFlightSeqs || inFlightSeqs.includes("crm")),
              lastCommandTime: sched.last_crm_run || "",
              signalFeedback: sched.crm_status || "",
              lastRunEndTime: sched.last_crm_run || "",
              summary: sched.crm_status || "",
            })
            : defaultAuto;
          const invAuto = sched
            ? evaluateAutomationHealth({
              frequency: sched.inv_freq,
              isRunning: hasActiveInFlight && (!inFlightSeqs || inFlightSeqs.includes("invoice")),
              lastCommandTime: sched.last_inv_run || "",
              signalFeedback: sched.inv_status || "",
              lastRunEndTime: sched.last_inv_run || "",
              summary: sched.inv_status || "",
            })
            : defaultAuto;
          const expAuto = sched
            ? evaluateAutomationHealth({
              frequency: sched.exp_freq,
              isRunning: hasActiveInFlight && (!inFlightSeqs || inFlightSeqs.includes("expense")),
              lastCommandTime: sched.last_exp_run || "",
              signalFeedback: sched.exp_status || "",
              lastRunEndTime: sched.last_exp_run || "",
              summary: sched.exp_status || "",
            })
            : defaultAuto;
          const accAuto = (healthPriority[expAuto.status] || 0) > (healthPriority[invAuto.status] || 0) ? expAuto : invAuto;

          clients.push({
            clientId: sc?.id || "",
            clientName: cName,
            clientSheetId: resolvedClientSheetId,
            masterSheetId: resolvedMasterSheetId,
            clientMode: "supabase",
            masterMode: "supabase",
            autoUpdatesRow: sc?.metadata?.autoUpdatesRow ?? null,
            crmAuto,
            accAuto,
            fallbackConfig: {
              accountingTool: sc?.metadata?.accountingTool || "None",
              crmTool: sc?.metadata?.crmTool || "None",
              crmDrives: sc?.metadata?.crmDrives || "NA",
              setupMode: Boolean(sc?.metadata?.setupMode),
            },
          });
        }
      }

      if (excludedClientNamesSet.size > 0) {
        clients = clients.filter(
          c => !excludedClientNamesSet.has(String(c?.clientName || "").trim().toLowerCase())
        );
      }

      // Respect user permissions
      const isGlobalScope = Boolean(sessionUser.isAdmin);
      if (!isGlobalScope) {
        const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
        clients = clients.filter(c => assignedList.some(assigned => matchesClientName(assigned, c.clientName)));
      }

      const ALL_TOOLS = ["xero", "quickbooks", "freeagent", "sage", "monday", "pipedrive", "clickup", "capsule", "close", "hubspot", "attio", "zoho", "notion", "airtable", "asana", "googlesheet", "excel"];
      // Preload central shared Xero grant once across the entire fleet instead of N redundant reads
      const sharedXeroGrant = await getSharedXeroGrant().catch(() => null);

      // Fetch configs and integration statuses for each client with bounded concurrency
      const clientConfigs = await mapWithConcurrency(
        clients,
        8,
        async (c) => {
          try {
            const [cfg, ...toolStatuses] = await Promise.all([
              getClientSetupConfig({
                clientName: c.clientName,
                masterSheetId: c.masterSheetId,
                clientSheetId: c.clientSheetId,
                forceSheetSync: forceRefresh,
              }),
              ...ALL_TOOLS.map(tool => getIntegrationStatus({
                clientKey: c.clientName,
                masterSheetId: c.masterSheetId,
                tool,
                ...(tool === "xero" ? { preloadedSharedXeroGrant: sharedXeroGrant } : {}),
              }))
            ]);

            const integrations = {};
            ALL_TOOLS.forEach((tool, idx) => {
              integrations[tool] = toolStatuses[idx] || { connected: false, tool };
            });

            const effectiveAccTool = (cfg.accountingTool && cfg.accountingTool !== "None")
              ? cfg.accountingTool
              : (!cfg.updatedAt && !cfg.sheetSyncedAt && c.fallbackConfig?.accountingTool ? c.fallbackConfig.accountingTool : (cfg.accountingTool || "None"));
            const effectiveCrmTool = (cfg.crmTool && cfg.crmTool !== "None")
              ? cfg.crmTool
              : (!cfg.updatedAt && !cfg.sheetSyncedAt && c.fallbackConfig?.crmTool ? c.fallbackConfig.crmTool : (cfg.crmTool || "None"));
            const effectiveCrmDrives = (cfg.crmDrives && cfg.crmDrives !== "NA")
              ? cfg.crmDrives
              : (!cfg.updatedAt && !cfg.sheetSyncedAt && c.fallbackConfig?.crmDrives ? c.fallbackConfig.crmDrives : (cfg.crmDrives || "NA"));
            const effectiveSetupMode = Boolean(cfg.setupMode || (!cfg.updatedAt && c.fallbackConfig?.setupMode));

            const crmKey = normalizeIntegrationToolKey(effectiveCrmTool);
            let crmStatus = integrations[crmKey] || { connected: false, tool: effectiveCrmTool };
            if (!crmStatus.connected && cfg.crmStatus?.connected) {
              crmStatus = cfg.crmStatus;
              integrations[crmKey] = crmStatus;
            } else if (crmStatus && crmKey && cfg.crmStatus && (cfg.crmStatus.hasLinkedSource !== undefined || cfg.crmStatus.sourceSummary)) {
              const hasLinkedSource = cfg.crmStatus.hasLinkedSource !== false;
              const sourceSummary = cfg.crmStatus.sourceSummary || crmStatus.metadata?.sourceSummary || "";
              const enriched = {
                ...crmStatus,
                oauthAuthorized: Boolean(crmStatus.connected && !crmStatus.reconnectRequired),
                hasLinkedSource,
                sourceSummary,
                awaitingSourceSelection: Boolean(crmStatus.metadata?.awaitingSourceSelection || (!hasLinkedSource && crmStatus.connected)),
              };
              crmStatus = enriched;
              integrations[crmKey] = enriched;
            }

            return {
              clientId: c.clientId || "",
              clientName: c.clientName,
              clientSheetId: c.clientSheetId,
              masterSheetId: c.masterSheetId,
              autoUpdatesRow: c.autoUpdatesRow,
              rowNumber: c.autoUpdatesRow,
              accountingTool: effectiveAccTool || "None",
              accountingStatus: integrations[String(effectiveAccTool || "").toLowerCase()] || { connected: false, tool: effectiveAccTool },
              crmTool: effectiveCrmTool || "None",
              crmStatus,
              crmDrives: effectiveCrmDrives || "NA",
              setupMode: effectiveSetupMode,
              isSetupMode: effectiveSetupMode,
              requestConnections: Boolean(cfg.requestConnections),
              allRequiredToolsConnected: Boolean(cfg.allRequiredToolsConnected),
              integrations,
              automationHealth: {
                crm: c.crmAuto,
                accounting: c.accAuto
              }
            };
          } catch (cfgErr) {
            const integrations = {};
            for (const tool of ALL_TOOLS) {
              integrations[tool] = { connected: false, tool };
            }
            return {
              clientId: c.clientId || "",
              clientName: c.clientName,
              clientSheetId: c.clientSheetId,
              masterSheetId: c.masterSheetId,
              autoUpdatesRow: c.autoUpdatesRow,
              rowNumber: c.autoUpdatesRow,
              accountingTool: "None",
              accountingStatus: { connected: false },
              crmTool: "None",
              crmStatus: { connected: false },
              setupMode: false,
              isSetupMode: false,
              requestConnections: false,
              allRequiredToolsConnected: false,
              integrations,
              automationHealth: {
                crm: c.crmAuto,
                accounting: c.accAuto
              },
              error: sessionUser.isAdmin ? cfgErr.message : "Failed to load configuration."
            };
          }
        }
      );

      const sharedXeroRaw = await getSharedXeroGrant();
      const sharedXeroIsHealthy = Boolean(sharedXeroRaw && sharedXeroRaw.status === "connected" && !sharedXeroRaw.reconnectRequired);
      const sharedXero = sharedXeroRaw ? {
        connected: sharedXeroIsHealthy,
        status: sharedXeroIsHealthy ? "connected" : "reconnect_required",
        reconnectRequired: !sharedXeroIsHealthy,
        hasAttachmentScope: hasXeroAttachmentScope(sharedXeroRaw.scope || sharedXeroRaw.tokens?.scope || ""),
        expiresAt: sharedXeroRaw.expiresAt,
        availableTenants: sharedXeroRaw.availableTenants || [],
        tenantCount: (sharedXeroRaw.availableTenants || []).length,
        lastRefreshedAt: sharedXeroRaw.lastRefreshedAt,
        updatedAt: sharedXeroRaw.updatedAt
      } : null;

      // Trigger non-blocking background revalidation for stale caches
      if (!forceRefresh) {
        revalidateClientsSetupInBackground(clients);
      }

      if (isGlobalScope) {
        if (redisClient?.isOpen) {
          try {
            await redisClient.set(cacheKey, JSON.stringify({ allClients: clientConfigs, sharedXero }), { EX: 86400 });
          } catch (e) { }
        }
        memoryCache.set(cacheKey, { allClients: clientConfigs, sharedXero }, INTEGRATIONS_STATUS_L1_TTL_SECONDS);
      }

      const scopedSharedXero = sharedXero
        ? {
          ...sharedXero,
          availableTenants: sessionUser.isAdmin ? (sharedXero.availableTenants || []) : []
        }
        : null;

      let attentionCount = 0;
      for (const c of clientConfigs) {
        const accTool = normalizeIntegrationToolKey(c.accountingTool);
        const crmTool = normalizeIntegrationToolKey(c.crmTool);
        if (c.integrations?.[accTool]?.reconnectRequired) attentionCount++;
        if (c.integrations?.[crmTool]?.reconnectRequired) attentionCount++;
      }
      if (sessionUser.isAdmin && sharedXero?.reconnectRequired) attentionCount++;

      const scopedClientConfigs = sessionUser.isAdmin
        ? clientConfigs
        : clientConfigs.map(c => {
          const copy = /** @type {any} */ ({ ...c });
          delete copy.autoUpdatesRow;
          delete copy.rowNumber;
          delete copy.clientSheetId;
          delete copy.masterSheetId;
          delete copy.lastError;
          if (typeof copy.error === "string") {
            copy.error = "Failed to load configuration.";
          }
          const canSelectSageBusiness = Boolean(
            !isReadOnlySession(sessionUser) &&
            (sessionUser.role === "ClientManager" || String(sessionUser.role || "").toLowerCase() === "clientmanager")
          );
          if (copy.integrations && typeof copy.integrations === "object") {
            const nextInts = { ...copy.integrations };
            for (const [tKey, tVal] of Object.entries(nextInts)) {
              if (!tVal || typeof tVal !== "object") continue;
              const { availableTenants: _at, suggestedTenant: _st, lastError: _le, metadata: tMeta, ...tRest } = tVal;
              const keepSageTenants = tKey === "sage" && canSelectSageBusiness;
              const nextMeta = tMeta && typeof tMeta === "object"
                ? (({ availableTenants: _mat, suggestedTenant: _mst, azureTenantId: _azT, azureClientId: _azC, lastError: _mle, ...mRest }) => ({
                    ...mRest,
                    ...(tKey === "xero" ? { availableTenants: [] } : {}),
                    ...(keepSageTenants && Array.isArray(_mat) ? { availableTenants: _mat } : {}),
                  }))(tMeta)
                : tMeta;
              nextInts[tKey] = {
                ...tRest,
                ...(tKey === "xero" ? { availableTenants: [] } : {}),
                ...(keepSageTenants && Array.isArray(_at) ? { availableTenants: _at } : {}),
                ...(nextMeta !== undefined ? { metadata: nextMeta } : {}),
              };
            }
            copy.integrations = nextInts;
          }
          if (copy.accountingStatus) {
            const { availableTenants: _aat, suggestedTenant: _ast, lastError: _ale, metadata: aMeta, ...aRest } = copy.accountingStatus;
            copy.accountingStatus = {
              ...aRest,
              availableTenants: [],
              metadata: aMeta
                ? (({ availableTenants: _maat, suggestedTenant: _mast, azureTenantId: _aazT, azureClientId: _aazC, lastError: _amle, ...mRest }) => ({ ...mRest, availableTenants: [] }))(aMeta)
                : aMeta
            };
          }
          if (copy.crmStatus && typeof copy.crmStatus === "object") {
            const { availableTenants: _cat, suggestedTenant: _cst, lastError: _cle, metadata: cMeta, ...cRest } = copy.crmStatus;
            copy.crmStatus = {
              ...cRest,
              metadata: cMeta && typeof cMeta === "object"
                ? (({ availableTenants: _mcat, suggestedTenant: _mcst, azureTenantId: _cazT, azureClientId: _cazC, lastError: _cmle, ...mRest }) => mRest)(cMeta)
                : cMeta
            };
          }
          if (copy.automationHealth) {
            copy.automationHealth = {
              crm: copy.automationHealth.crm ? {
                ...copy.automationHealth.crm,
                ...(typeof copy.automationHealth.crm.summary === "string" ? { summary: sanitizeSpreadsheetTerms(copy.automationHealth.crm.summary) } : {}),
                ...(typeof copy.automationHealth.crm.signalFeedback === "string" ? { signalFeedback: sanitizeSpreadsheetTerms(copy.automationHealth.crm.signalFeedback) } : {}),
              } : copy.automationHealth.crm,
              accounting: copy.automationHealth.accounting ? {
                ...copy.automationHealth.accounting,
                ...(typeof copy.automationHealth.accounting.summary === "string" ? { summary: sanitizeSpreadsheetTerms(copy.automationHealth.accounting.summary) } : {}),
                ...(typeof copy.automationHealth.accounting.signalFeedback === "string" ? { signalFeedback: sanitizeSpreadsheetTerms(copy.automationHealth.accounting.signalFeedback) } : {}),
              } : copy.automationHealth.accounting,
            };
          }
          return copy;
        });

      return res.status(200).json({
        success: true,
        allClients: scopedClientConfigs,
        sharedXero: sessionUser.isAdmin ? scopedSharedXero : null,
        attentionCount
      });
    } catch (err) {
      console.error("Multi-client integrations status error:", err);
      return res.status(500).json({
        error: sessionUser?.isAdmin ? (err.message || "Failed to load multi-client integration statuses.") : "Failed to load integration statuses."
      });
    }
  }

  // Mode 2: Single Client Status (backwards compatible)
  if (!clientKey && !masterSheetId && !clientName && !reqClientId) {
    return res.status(400).json({ error: "Missing clientId, clientKey, clientName, or masterSheetId parameter." });
  }

  const isAdvisorKey = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientKey || "").trim().toLowerCase());
  const isAdvisorName = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientName || "").trim().toLowerCase());
  const isAdvisorLookup = isAdvisorKey || isAdvisorName;

  if (clientKey && clientName) {
    const isAdvisorMatch = isAdvisorKey && isAdvisorName;
    if (!isAdvisorMatch && !matchesClientName(clientKey, clientName)) {
      return res.status(403).json({ error: "Forbidden: Mismatched clientKey and clientName." });
    }
  }

  let targetClient = isAdvisorLookup ? "advisor" : (clientName || clientKey);
  if (!targetClient && masterSheetId && !reqClientId) {
    try {
      const sheets = await getSheetsClient();
      targetClient = await resolveClientNameBySheetId(sheets, masterSheetId);
    } catch (_) { }
  }

  let resolvedClientId = reqClientId || "";
  if (!isAdvisorLookup && (reqClientId || masterSheetId || targetClient)) {
    const sheets = await getSheetsClient();
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: targetClient || "",
      masterSheetId: masterSheetId || "",
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ error: bindAuth.error || "Access denied to this client." });
    }
    resolvedClientId = bindAuth.clientId || resolvedClientId;
    targetClient = bindAuth.clientName || targetClient;
    masterSheetId = bindAuth.masterSheetId || masterSheetId || "";
    if (!clientName && targetClient) clientName = targetClient;
  }

  if (!sessionUser.isAdmin) {
    if (isAdvisorLookup) {
      return res.status(403).json({ error: "Access denied to central advisor status." });
    }
    if (!targetClient || !isUserAuthorizedForClient(sessionUser, targetClient)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
    if (clientKey && !isUserAuthorizedForClient(sessionUser, clientKey)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
  }

  try {
    const tools = ["xero", "quickbooks", "freeagent", "sage", "monday", "pipedrive", "clickup", "capsule", "close", "hubspot", "attio", "zoho", "notion", "airtable", "asana", "googlesheet", "excel"];
    const statuses = {};
    const allowPmaDetails = Boolean(sessionUser.isAdmin || canAccessPma(sessionUser));

    const canSelectSageBusiness = Boolean(
      !isReadOnlySession(sessionUser) &&
      (sessionUser.role === "ClientManager" || String(sessionUser.role || "").toLowerCase() === "clientmanager")
    );
    for (const tool of tools) {
      const rawStatus = await getIntegrationStatus({
        clientKey: clientKey || clientName,
        masterSheetId,
        tool
      });
      const status = rawStatus && typeof rawStatus === "object" ? { ...rawStatus } : rawStatus;
      if (!sessionUser.isAdmin && status && typeof status === "object") {
        const keepSageTenants = tool === "sage" && canSelectSageBusiness;
        if (!keepSageTenants) delete status.availableTenants;
        delete status.suggestedTenant;
        delete status.lastError;
        if (status.metadata && typeof status.metadata === "object") {
          status.metadata = { ...status.metadata };
          if (!keepSageTenants) delete status.metadata.availableTenants;
          delete status.metadata.suggestedTenant;
          delete status.metadata.azureTenantId;
          delete status.metadata.azureClientId;
          delete status.metadata.lastError;
          if (!allowPmaDetails) {
            delete status.metadata.url;
            delete status.metadata.driveId;
            delete status.metadata.fileId;
            delete status.metadata.siteUrl;
            delete status.metadata.accountsServer;
            delete status.metadata.apiDomain;
            delete status.metadata.userEmail;
            delete status.metadata.authorizedByPulseEmail;
          }
        }
      }
      statuses[tool] = status;
    }

    const singleCfg = targetClient
      ? await getClientSetupConfig({ clientName: targetClient, masterSheetId }).catch(() => null)
      : null;
    if (singleCfg?.crmStatus) {
      const sCrmKey = normalizeIntegrationToolKey(singleCfg.crmTool);
      if (sCrmKey && statuses[sCrmKey] && (singleCfg.crmStatus.hasLinkedSource !== undefined || singleCfg.crmStatus.sourceSummary)) {
        statuses[sCrmKey] = {
          ...statuses[sCrmKey],
          oauthAuthorized: Boolean(statuses[sCrmKey].connected && !statuses[sCrmKey].reconnectRequired),
          hasLinkedSource: singleCfg.crmStatus.hasLinkedSource !== false,
          sourceSummary: singleCfg.crmStatus.sourceSummary || statuses[sCrmKey].metadata?.sourceSummary || "",
          awaitingSourceSelection: Boolean(statuses[sCrmKey].metadata?.awaitingSourceSelection || (singleCfg.crmStatus.hasLinkedSource === false && statuses[sCrmKey].connected)),
        };
      }
    }

    const sharedXeroRaw = sessionUser.isAdmin && allowPmaDetails ? await getSharedXeroGrant() : null;
    const sharedXero = sharedXeroRaw ? {
      connected: sharedXeroRaw.status === "connected",
      status: sharedXeroRaw.status,
      reconnectRequired: sharedXeroRaw.status === "reconnect_required",
      hasAttachmentScope: hasXeroAttachmentScope(sharedXeroRaw.scope || sharedXeroRaw.tokens?.scope || ""),
      expiresAt: sharedXeroRaw.expiresAt,
      availableTenants: sharedXeroRaw.availableTenants || [],
      tenantCount: (sharedXeroRaw.availableTenants || []).length,
      lastRefreshedAt: sharedXeroRaw.lastRefreshedAt,
      updatedAt: sharedXeroRaw.updatedAt
    } : null;

    return res.status(200).json({
      success: true,
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      integrations: statuses,
      sharedXero
    });
  } catch (err) {
    console.error("Integrations status query error:", err);
    return res.status(500).json({ error: sessionUser?.isAdmin ? (err.message || "Failed to query integration status.") : "Failed to query integration status." });
  }
}
