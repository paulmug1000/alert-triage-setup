/**
 * ============================================================================
 * PMA API: CASHFLOW FORECAST SNAPSHOTS & VARIANCE (`/api/pma/cashflow-snapshots`)
 * ============================================================================
 *   - GET  ?clientId=&clientName=&periodYm=YYYY-MM -> Forecast accuracy variance report
 *   - POST { action: "capture_snapshot", clientId, clientName, periodYm, snapshotKind }
 *
 * Security invariants (`AGENTS.md` Rules 13, 15):
 *   - `installApi500TelemetryHook`, `resolveLiveSessionUser`, `checkRateLimit`
 *   - `assertTrustedOrigin` + `!isReadOnlySession` on POST mutations
 *   - Dual client binding verification (`assertSetupClientSheetBinding`)
 *   - `canViewSalariesAndDividends` redaction on sensitive payroll/dividend categories
 *   - Non-admin errors passed through `sanitizeSpreadsheetTerms()`
 * ============================================================================
 */

import {
  resolveLiveSessionUser,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../services/authService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { getClients } from "../../../services/workspaces.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  buildClientCashflowVarianceReport,
  captureClientCashflowSnapshot,
} from "../../../services/cashflowSnapshotsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: pages/api/pma/cashflow-snapshots.js must never run in browser code."
  );
}

function formatErr_(err, fallback, isSysAdmin) {
  const raw = err?.message || fallback;
  return isSysAdmin ? raw : sanitizeSpreadsheetTerms(raw);
}

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can view cashflow forecast snapshots.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const isSysAdmin = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );
  const canViewSensitive = canViewSalariesAndDividends(sessionUser);

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify snapshots." });
    }
  }

  const rlBucket = req.method === "GET" ? "pma-view" : "pma-edit";
  const rlMax = req.method === "GET" ? 120 : 30;
  const rl = await checkRateLimit(rlBucket, sessionUser.email || getTrustedClientIp(req), rlMax, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const src = req.method === "GET" ? req.query : req.body || {};
  let clientId = String(src.clientId || "").trim();
  const clientName = String(src.clientName || "").trim();
  const clientSheetId = String(src.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find(
        (c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim()
      );
      if (match) clientId = match.clientId || match.id || "";
    } catch {}
  }
  if (!clientId && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin
        ? bindAuth.error || "Access denied to this client."
        : "Access denied to this client.",
    });
  }
  const resolvedClientId = bindAuth.clientId || clientId;
  const resolvedClientName = bindAuth.clientName || clientName;

  try {
    if (req.method === "GET") {
      const periodYm = String(req.query.periodYm || "").trim();
      const report = await buildClientCashflowVarianceReport({
        clientId: resolvedClientId,
        clientName: resolvedClientName,
        periodYm,
        canViewSensitive,
      });
      return res.status(200).json(report);
    }

    const { action = "capture_snapshot", periodYm = "", snapshotKind = "month_start" } = req.body || {};
    if (action !== "capture_snapshot") {
      return res.status(400).json({ success: false, error: `Unsupported action: ${action}` });
    }
    if (snapshotKind !== "month_start" && snapshotKind !== "pre_recon") {
      return res.status(400).json({ success: false, error: "Invalid snapshotKind." });
    }
    const snapRes = await captureClientCashflowSnapshot({
      supabase: getSupabaseAdmin(),
      clientId: resolvedClientId,
      clientName: resolvedClientName,
      periodYm: String(periodYm || "").trim(),
      snapshotKind,
      capturedBy: sessionUser.email || "PMA User",
      overwrite: true,
    });
    const report = await buildClientCashflowVarianceReport({
      clientId: resolvedClientId,
      clientName: resolvedClientName,
      periodYm: String(periodYm || "").trim(),
      canViewSensitive,
    });
    return res.status(200).json({ ...report, captureResult: { skipped: Boolean(snapRes?.skipped) } });
  } catch (err) {
    console.error("[/api/pma/cashflow-snapshots]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: formatErr_(err, "Failed to process cashflow forecast snapshot request.", isSysAdmin),
    });
  }
}
