import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  allocateSupplierBillAcrossTargets,
  loadSupplierBillAllocationContext,
} from "../../../services/billLineAllocationService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-split-direct-cost", sessionUser.email || getTrustedClientIp(req), 45, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const clientId = String(src.clientId || "").trim();
  const clientSheetId = String(src.clientSheetId || "").trim();
  const masterSheetId = String(src.masterSheetId || "").trim();
  const clientName = String(src.clientName || "").trim();
  const accountingDirectCostId = src.accountingDirectCostId ? String(src.accountingDirectCostId).trim() : null;
  const externalAppId = String(src.externalAppId || "").trim();

  if (!clientId && !clientSheetId && !clientName) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }

  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId,
      clientSheetId,
      masterSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        masterSheetId,
        clientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    const verifiedName = auth.clientName || clientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedName, res);
    if (!liveGate.allowed) return;

    const allowedSplit = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
      clientId: auth.clientId || clientId,
      clientName: verifiedName,
    });
    if (!allowedSplit) {
      return res.status(403).json({
        success: false,
        error: "Only admins, client managers, or self-serve workspace members can split supplier bills across targets.",
      });
    }

    if (!auth.clientId || !isSupabaseConfigured()) {
      return res.status(400).json({
        success: false,
        error: "Supplier bill splitting requires a connected workspace database.",
      });
    }

    if (req.method === "GET") {
      const ctxRes = await loadSupplierBillAllocationContext({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        accountingDirectCostId,
        externalAppId,
      });
      return res.status(200).json(ctxRes);
    }

    const allocations = Array.isArray(req.body?.allocations) ? req.body.allocations : [];
    const replaceExistingAllocations = Boolean(req.body?.replaceExistingAllocations);

    const result = await allocateSupplierBillAcrossTargets({
      sessionUser,
      clientId: auth.clientId,
      clientSheetId: auth.clientSheetId,
      clientName: verifiedName,
      accountingDirectCostId,
      externalAppId,
      allocations,
      replaceExistingAllocations,
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error(`Error in ${req.method} /api/portal/split-direct-cost:`, err);
    const rawMsg = err?.message || "Failed to process supplier bill split.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
