/**
 * ============================================================================
 * SETUP CHECKLIST API: /api/setup/checklist
 * ============================================================================
 * 
 * GET: Retrieves the full 5-phase onboarding checklist for a client.
 * POST: Updates a specific checklist task's completion status.
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { getClientChecklistState, updateClientChecklistTask } from "../../../services/setupService.js";
import { sanitizeSpreadsheetTerms, assertTrustedOrigin } from "../../../utils/helpers.js";

function redactNestedConfigForUser_(cfg) {
  if (!cfg || typeof cfg !== "object") return cfg;
  const out = { ...cfg };
  if (out.integrations && typeof out.integrations === "object") {
    out.integrations = { ...out.integrations };
    if (out.integrations.xero && typeof out.integrations.xero === "object") {
      const { availableTenants: _at, suggestedTenant: _st, metadata: xMeta, ...xRest } = out.integrations.xero;
      const cleanXMeta = xMeta && typeof xMeta === "object" ? { ...xMeta } : xMeta;
      if (cleanXMeta && typeof cleanXMeta === "object") {
        delete cleanXMeta.availableTenants;
        delete cleanXMeta.suggestedTenant;
      }
      out.integrations.xero = { ...xRest, ...(cleanXMeta !== undefined ? { metadata: cleanXMeta } : {}) };
    }
  }
  if (out.accountingStatus && typeof out.accountingStatus === "object") {
    const { availableTenants: _at2, suggestedTenant: _st2, metadata: aMeta, ...aRest } = out.accountingStatus;
    const cleanAMeta = aMeta && typeof aMeta === "object" ? { ...aMeta } : aMeta;
    if (cleanAMeta && typeof cleanAMeta === "object") {
      delete cleanAMeta.availableTenants;
      delete cleanAMeta.suggestedTenant;
      delete cleanAMeta.azureTenantId;
      delete cleanAMeta.azureClientId;
    }
    out.accountingStatus = { ...aRest, ...(cleanAMeta !== undefined ? { metadata: cleanAMeta } : {}) };
  }
  if (out.crmStatus && typeof out.crmStatus === "object") {
    const { metadata: cMeta, ...cRest } = out.crmStatus;
    const cleanCMeta = cMeta && typeof cMeta === "object" ? { ...cMeta } : cMeta;
    if (cleanCMeta && typeof cleanCMeta === "object") {
      delete cleanCMeta.azureTenantId;
      delete cleanCMeta.azureClientId;
    }
    out.crmStatus = { ...cRest, ...(cleanCMeta !== undefined ? { metadata: cleanCMeta } : {}) };
  }
  return out;
}

function sanitizeChecklistStateForUser(state, sessionUser) {
  if (!state || sessionUser?.isAdmin) return state;
  const sanitizeTask = (t) =>
    t && typeof t === "object"
      ? {
        ...t,
        title: t.title ? sanitizeSpreadsheetTerms(t.title) : t.title,
        description: t.description ? sanitizeSpreadsheetTerms(t.description) : t.description,
        instructions: Array.isArray(t.instructions)
          ? t.instructions.map((step) => sanitizeSpreadsheetTerms(String(step || "")))
          : t.instructions,
        metadata: t.metadata ? sanitizeSpreadsheetTerms(String(t.metadata)) : t.metadata,
      }
      : t;
  const filteredPhases = Array.isArray(state.phases)
    ? state.phases
      .filter((p) => p && p.id !== "phase_1" && !p.adminOnly)
      .map((p) => ({
        ...p,
        title: p.title ? sanitizeSpreadsheetTerms(p.title) : p.title,
        description: p.description ? sanitizeSpreadsheetTerms(p.description) : p.description,
        tasks: Array.isArray(p.tasks) ? p.tasks.map(sanitizeTask) : p.tasks,
      }))
    : state.phases;
  const filteredTasks = Array.isArray(state.tasks)
    ? state.tasks.filter((t) => t && t.phaseId !== "phase_1").map(sanitizeTask)
    : state.tasks;

  let totalTasks = 0;
  let completedCount = 0;
  if (Array.isArray(filteredPhases)) {
    filteredPhases.forEach((p) => {
      totalTasks += Number(p.totalCount) || (Array.isArray(p.tasks) ? p.tasks.length : 0);
      completedCount += Number(p.completedCount) || 0;
    });
  }
  const progressPercent = totalTasks > 0 ? Math.round((completedCount / totalTasks) * 100) : 0;

function redactNestedConfigForUser_(cfg) {
  if (!cfg || typeof cfg !== "object") return cfg;
  const out = { ...cfg };
  if (out.integrations && typeof out.integrations === "object") {
    out.integrations = { ...out.integrations };
    if (out.integrations.xero && typeof out.integrations.xero === "object") {
      const { availableTenants: _at, suggestedTenant: _st, metadata: xMeta, ...xRest } = out.integrations.xero;
      const cleanXMeta = xMeta && typeof xMeta === "object" ? { ...xMeta } : xMeta;
      if (cleanXMeta && typeof cleanXMeta === "object") {
        delete cleanXMeta.availableTenants;
        delete cleanXMeta.suggestedTenant;
      }
      out.integrations.xero = { ...xRest, ...(cleanXMeta !== undefined ? { metadata: cleanXMeta } : {}) };
    }
  }
  if (out.accountingStatus && typeof out.accountingStatus === "object") {
    const { availableTenants: _at2, suggestedTenant: _st2, metadata: aMeta, ...aRest } = out.accountingStatus;
    const cleanAMeta = aMeta && typeof aMeta === "object" ? { ...aMeta } : aMeta;
    if (cleanAMeta && typeof cleanAMeta === "object") {
      delete cleanAMeta.availableTenants;
      delete cleanAMeta.suggestedTenant;
      delete cleanAMeta.azureTenantId;
      delete cleanAMeta.azureClientId;
    }
    out.accountingStatus = { ...aRest, ...(cleanAMeta !== undefined ? { metadata: cleanAMeta } : {}) };
  }
  if (out.crmStatus && typeof out.crmStatus === "object") {
    const { metadata: cMeta, ...cRest } = out.crmStatus;
    const cleanCMeta = cMeta && typeof cMeta === "object" ? { ...cMeta } : cMeta;
    if (cleanCMeta && typeof cleanCMeta === "object") {
      delete cleanCMeta.azureTenantId;
      delete cleanCMeta.azureClientId;
    }
    out.crmStatus = { ...cRest, ...(cleanCMeta !== undefined ? { metadata: cleanCMeta } : {}) };
  }
  return out;
}

  const {
    availableTenants: _availableTenants,
    scriptIds: _scriptIds,
    provisioningStatus: _provisioningStatus,
    clientMode: _clientMode,
    masterMode: _masterMode,
    hasRealClientSheet: _hasRealClientSheet,
    hasRealMasterSheet: _hasRealMasterSheet,
    hasRealReconSheet: _hasRealReconSheet,
    config: rawConfig,
    ...safeState
  } = state;

  return {
    ...safeState,
    ...(rawConfig !== undefined ? { config: redactNestedConfigForUser_(rawConfig) } : {}),
    totalTasks,
    completedCount,
    progressPercent,
    phases: filteredPhases,
    tasks: filteredTasks,
  };
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  installSheetIdBoundary(req, res, sessionUser);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: PMA configuration requires staff privileges." });
  }

  const rl = await checkRateLimit("setup-checklist", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();

  if (req.method === "GET") {
    const reqClientId = String(req.query.clientId || "").trim();
    let { clientName = "", masterSheetId = "" } = req.query;
    if (!reqClientId && !clientName) {
      return res.status(400).json({ success: false, error: "Missing required clientId or clientName parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName,
      masterSheetId: masterSheetId || "",
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    clientName = bindAuth.clientName || clientName;
    masterSheetId = masterSheetId || bindAuth.masterSheetId || "";

    try {
      const state = await getClientChecklistState(sheets, clientName, masterSheetId);
      return res.status(200).json({ success: true, ...sanitizeChecklistStateForUser(state, sessionUser) });
    } catch (err) {
      console.error("GET /api/setup/checklist error:", err);
      return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : "Request failed." });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify checklist." });
    }
    const reqClientId = String(req.body?.clientId || "").trim();
    let { clientName = "", masterSheetId = "", taskId, isCompleted, metadata } = req.body || {};
    if ((!reqClientId && !clientName) || !taskId) {
      return res.status(400).json({ success: false, error: "Missing required clientId/clientName or taskId." });
    }
    if (!sessionUser.isAdmin && String(taskId).startsWith("p1_")) {
      return res.status(403).json({ success: false, error: "Step 0 tasks can only be modified by administrators." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName,
      masterSheetId: masterSheetId || "",
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    clientName = bindAuth.clientName || clientName;
    masterSheetId = masterSheetId || bindAuth.masterSheetId || "";

    try {
      const updatedState = await updateClientChecklistTask(sheets, {
        clientName,
        taskId,
        isCompleted: Boolean(isCompleted),
        metadata: metadata || "",
        userEmail: sessionUser.email
      });
      return res.status(200).json({ success: true, ...sanitizeChecklistStateForUser(updatedState, sessionUser) });
    } catch (err) {
      console.error("POST /api/setup/checklist error:", err);
      return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : "Request failed." });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
