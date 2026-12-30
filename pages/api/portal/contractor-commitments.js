import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
  canViewSalariesAndDividends,
} from "../../../services/userPermissions.js";
import { loadRestrictedDirectCostNames, isRestrictedDirectCostRecord } from "../../../services/utils/restrictedDirectCostsRedactor.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  deleteContractorCommitment,
  listContractorCommitments,
  saveContractorCommitment,
} from "../../../services/contractorCommitmentsService.js";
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

  if (req.method === "POST") {
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Pulse is read-only when logged in with a one-time password.",
      });
    }
  }

  const rl = await checkRateLimit("portal-contractor-commitments", sessionUser.email || getTrustedClientIp(req), 60, 60);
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
  const outgoingItemId = src.outgoingItemId ? String(src.outgoingItemId).trim() : null;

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

    if (!auth.clientId || !isSupabaseConfigured()) {
      return res.status(400).json({
        success: false,
        error: "Contractor commitments require a connected workspace database.",
      });
    }

    if (!canViewSalariesAndDividends(sessionUser)) {
      const sb = getSupabaseAdmin();
      const restrictedNames = await loadRestrictedDirectCostNames(sb, auth.clientId);
      let targetOutgRow = null;
      if (outgoingItemId) {
        const { data } = await sb.from("pulse_outgoing_items").select("name, category_name, section").eq("client_id", auth.clientId).eq("id", String(outgoingItemId).trim()).maybeSingle();
        targetOutgRow = data || null;
      }
      if (
        (targetOutgRow && isRestrictedDirectCostRecord(targetOutgRow, restrictedNames)) ||
        (req.body?.commitment && isRestrictedDirectCostRecord(req.body.commitment, restrictedNames))
      ) {
        return res.status(403).json({ success: false, error: "Access denied: restricted category." });
      }
    }

    if (req.method === "GET") {
      const result = await listContractorCommitments({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        outgoingItemId,
      });
      return res.status(200).json(result);
    }

    const action = String(req.body?.action || "save").trim().toLowerCase();
    if (action === "delete") {
      const result = await deleteContractorCommitment({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        commitmentId: req.body?.commitmentId || req.body?.id || "",
        outgoingItemId,
      });
      return res.status(200).json(result);
    }

    if (action === "save") {
      const result = await saveContractorCommitment({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        commitment: req.body?.commitment || {},
      });
      return res.status(200).json(result);
    }

    return res.status(400).json({ success: false, error: "Invalid action. Use 'save' or 'delete'." });
  } catch (err) {
    console.error(`Error in ${req.method} /api/portal/contractor-commitments:`, err);
    const rawMsg = err?.message || "Failed to manage contractor commitments.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
