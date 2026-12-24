import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { recordClientTaxTransfer, deleteClientTaxTransfer } from "../../../services/taxTransfersService.js";
import { fetchVatData } from "../../../services/vatService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary, unwrapSheetId } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { redactTaxesPayloadForNonAdmin } from "./vat.js";

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method !== "POST" && req.method !== "DELETE") {
    res.setHeader("Allow", ["POST", "DELETE"]);
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  if (!assertTrustedOrigin(req, res)) return;
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify tax transfers." });
  }

  const canEdit = Boolean(
    !isReadOnlySession(sessionUser) &&
    (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
  if (!canEdit) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can record tax transfers.",
    });
  }

  const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const body = req.body || {};
  let clientId = String(body.clientId || req.query?.clientId || "").trim();
  let clientName = String(body.clientName || req.query?.clientName || "").trim();
  let clientSheetId = String(body.clientSheetId || req.query?.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
      if (match) {
        clientId = match.clientId || match.id || "";
        clientSheetId = match.clientSheetId || "";
      }
    } catch { }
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
      error: sessionUser.isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client.",
    });
  }

  const verifiedClientId = bindAuth.clientId || clientId;
  const verifiedClientName = bindAuth.clientName || clientName || "Client";
  const verifiedClientSheetId = bindAuth.clientSheetId || unwrapSheetId(clientSheetId) || "";

  try {
    if (req.method === "POST") {
      const transfer = await recordClientTaxTransfer({
        clientId: verifiedClientId,
        clientName: verifiedClientName,
        clientSheetId: verifiedClientSheetId,
        transferDate: body.transferDate,
        sourceYm: body.sourceYm || "",
        amount: body.amount,
        accountName: body.accountName || "",
        reference: body.reference || "",
        notes: body.notes || "",
        userEmail: sessionUser.email || "",
      });
      await invalidatePmaClientCache(verifiedClientSheetId || verifiedClientId, null, [
        "vat",
        "taxes",
        "cash",
        "views",
        "dashboard",
        "payload",
      ]).catch(() => {});
      const freshData = verifiedClientSheetId
        ? await fetchVatData(verifiedClientName, verifiedClientSheetId, true, { minBypassAgeMs: 0 })
        : null;
      return res.status(200).json({
        success: true,
        transfer,
        data: freshData && !sessionUser.isAdmin ? redactTaxesPayloadForNonAdmin(freshData) : freshData,
      });
    }

    const transferId = String(body.transferId || req.query?.transferId || "").trim();
    const deleted = await deleteClientTaxTransfer({
      clientId: verifiedClientId,
      clientName: verifiedClientName,
      clientSheetId: verifiedClientSheetId,
      transferId,
      userEmail: sessionUser.email || "",
    });
    await invalidatePmaClientCache(verifiedClientSheetId || verifiedClientId, null, [
      "vat",
      "taxes",
      "cash",
      "views",
      "dashboard",
      "payload",
    ]).catch(() => {});
    const freshData = verifiedClientSheetId
      ? await fetchVatData(verifiedClientName, verifiedClientSheetId, true, { minBypassAgeMs: 0 })
      : null;
    return res.status(200).json({
      success: true,
      deletedId: deleted.deletedId,
      data: freshData && !sessionUser.isAdmin ? redactTaxesPayloadForNonAdmin(freshData) : freshData,
    });
  } catch (err) {
    console.error(`Error in ${req.method} /api/pma/tax-transfers:`, err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: sessionUser.isAdmin
        ? (err.message || "Failed to update tax transfer.")
        : sanitizeSpreadsheetTerms(err.message || "Failed to update tax transfer."),
    });
  }
}
