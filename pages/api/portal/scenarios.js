/**
 * ============================================================================
 * PORTAL SCENARIOS API: /api/portal/scenarios
 * ============================================================================
 * Persistent multi-year P&L & Cash Runway scenario storage (`public.pulse_scenarios`).
 *
 * Security & Multi-Tenant Hardening (`AGENTS.md` Rule 15):
 *   - `resolveLiveSessionUser`
 *   - `assertTrustedOrigin` + `!isReadOnlySession` on POST/PUT/PATCH/DELETE
 *   - `checkRateLimit`
 *   - Dual-sheet/client binding via `unwrapSheetId` + `verifyUserAuthorizedForSheet`
 *   - `assertClientPortalLive`
 *   - Non-admin error scrubbing via `sanitizeSpreadsheetTerms`
 *   - Shared-by-default (`is_private = false`), Admin/ClientManager-only private toggle,
 *     and `Senior (Restricted)` salary stripping via `portalScenariosService`.
 * ============================================================================
 */

import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import {
  listClientScenarios,
  saveClientScenario,
  deleteClientScenario,
} from "../../../services/portalScenariosService.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const method = String(req.method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (method !== "GET" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (method !== "GET" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify scenarios." });
  }

  const rl = await checkRateLimit("portal-scenarios", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets: null,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    const sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const clientSheetId = auth.clientSheetId;
  const resolvedClientName = auth.clientName || clientName;
  const liveGate = await assertClientPortalLive(sessionUser, resolvedClientName, res);
  if (!liveGate.allowed) return;

  try {
    let resolvedClientUuid = auth.clientId || "";
    if (!resolvedClientUuid) {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: clientSheetId,
        clientName: resolvedClientName,
      });
      resolvedClientUuid = sbCtx?.clientId || "";
    }
    if (!resolvedClientUuid) {
      return res.status(404).json({
        success: false,
        error: "Client record not found.",
      });
    }

    if (method === "GET") {
      const bypassCache =
        (req.query.bypassCache === "true" || req.query.bypassCache === "1") &&
        !isReadOnlySession(sessionUser);
      const scenarios = await listClientScenarios({
        clientId: resolvedClientUuid,
        sessionUser,
        bypassCache,
      });
      return res.status(200).json({
        success: true,
        scenarios,
      });
    }

    if (method === "DELETE") {
      const scenarioId = String(req.query.id || req.body?.id || "").trim();
      const out = await deleteClientScenario({
        clientId: resolvedClientUuid,
        scenarioId,
        sessionUser,
      });
      return res.status(200).json({ success: true, ...out });
    }

    // POST / PUT / PATCH -> save or update
    const payload = req.body && typeof req.body === "object" ? req.body : {};
    const saved = await saveClientScenario({
      clientId: resolvedClientUuid,
      clientName: resolvedClientName,
      sessionUser,
      payload,
    });
    return res.status(200).json({
      success: true,
      scenario: saved,
    });
  } catch (err) {
    const status = Number(err?.status) || 500;
    console.error("❌ /api/portal/scenarios error:", err);
    return res.status(status).json({
      success: false,
      error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed."),
    });
  }
}
