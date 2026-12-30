/**
 * ============================================================================
 * LIGHTWEIGHT PMA ALERTS BOOTSTRAP API: /api/pma/alerts-bootstrap
 * ============================================================================
 * Dedicated, zero-`sheetsClient` endpoint returning the caller's scoped
 * precomputed alert summary, sessionId, and refreshStatus in a single request
 * without cold-starting the monolithic `/api/triage` bundle.
 *
 * Strictly enforces Rule 15 security controls and Rule 13 non-admin redaction.
 * ============================================================================
 */

import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  resolveLiveSessionUser,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import {
  canAccessPma,
  isReadOnlySession,
  getCanonicalAcSheetId,
} from "../../../services/userPermissions.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  sanitizeNonAdminServerErrorMessage,
} from "../../../utils/helpers.js";
import {
  buildScopedPrecomputedAlertsPayload,
  getTriageRefreshStatus,
} from "../../../services/precomputedAlertsBootstrapService.js";

function sanitizeRefreshStatusForRole(rawStatus, isAdmin) {
  if (isAdmin || !rawStatus || typeof rawStatus !== "object") {
    return rawStatus;
  }
  return {
    status: rawStatus.status || "idle",
    startedAt: rawStatus.startedAt || null,
    updatedAt: rawStatus.updatedAt || null,
    finishedAt: rawStatus.finishedAt || null,
    completed: typeof rawStatus.completed === "number" ? rawStatus.completed : undefined,
    total: typeof rawStatus.total === "number" ? rawStatus.total : undefined,
    error: typeof rawStatus.error === "string" ? sanitizeSpreadsheetTerms(rawStatus.error) : undefined,
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  res.setHeader("Cache-Control", "private, no-store");
  installApi500TelemetryHook(req, res);

  if (req.method === "POST" && !assertTrustedOrigin(req, res)) {
    return;
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const isPulseOnly =
    !canAccessPma(sessionUser) ||
    isReadOnlySession(sessionUser) ||
    sessionUser.role === "ClientUser" ||
    sessionUser.role === "Senior (Restricted)" ||
    Boolean(sessionUser.isSenior);
  if (isPulseOnly) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Access restricted to Pulse Management Area.",
    });
  }

  const rl = await checkRateLimit(
    "pma-alerts-bootstrap",
    sessionUser.email || getTrustedClientIp(req),
    120,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const isAdminSession = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );
  const bustCache = Boolean(
    req.method === "POST" ? req.body?.bustCache : String(req.query?.bustCache || "").toLowerCase() === "true"
  );

  try {
    const [rawRefreshStatus, payload] = await Promise.all([
      getTriageRefreshStatus(),
      buildScopedPrecomputedAlertsPayload({
        sessionUser,
        automationCommanderSheetId: getCanonicalAcSheetId(),
        bustCache,
        persistSession: true,
        hydrateAlerts: true,
        allowSupabaseFallbacks: true,
      }),
    ]);

    return res.status(200).json({
      ...payload,
      refreshStatus: sanitizeRefreshStatusForRole(rawRefreshStatus, isAdminSession),
    });
  } catch (err) {
    console.error("[alerts-bootstrap] Error retrieving precomputed alerts:", err?.message || err);
    const msg = isAdminSession
      ? err?.message || "Failed to load alerts."
      : sanitizeNonAdminServerErrorMessage("Failed to load alerts.", "Failed to load alerts.");
    return res.status(500).json({ success: false, error: msg });
  }
}
