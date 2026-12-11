import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  loadClientTaxBillsSchedule,
  upsertClientTaxBill,
  reapplyClientTaxBillToCash,
  deleteClientTaxBill,
} from "../../../services/taxBillsService.js";
import { fetchVatData } from "../../../services/vatService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { redactTaxesPayloadForNonAdmin } from "./vat.js";

function sanitizeTaxBillsScheduleForUser(schedule, isAdmin) {
  if (!schedule || isAdmin) return schedule;
  const redactBillList = (list = []) =>
    (list || []).map((b) => ({
      ...b,
      periodLabel: sanitizeSpreadsheetTerms(b.periodLabel || ""),
      existingBill: b.existingBill
        ? {
            ...b.existingBill,
            notes: sanitizeSpreadsheetTerms(b.existingBill.notes || ""),
          }
        : null,
    }));
  return {
    ...schedule,
    vatBills: redactBillList(schedule.vatBills),
    corpTaxBills: redactBillList(schedule.corpTaxBills),
  };
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "GET") {
    const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { clientId = "", clientName = "", clientSheetId = "" } = req.query;
    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
        if (match) clientId = match.clientId || match.id || "";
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

    try {
      const schedule = await loadClientTaxBillsSchedule({
        clientId: bindAuth.clientId || clientId,
        clientName: bindAuth.clientName || clientName,
        clientSheetId: clientSheetId || bindAuth.clientSheetId,
      });
      return res.status(200).json(sanitizeTaxBillsScheduleForUser(schedule, sessionUser.isAdmin));
    } catch (err) {
      console.error("Error in GET /api/pma/tax-bills:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? (err.message || "Failed to load tax bills")
          : sanitizeSpreadsheetTerms(err.message || "Failed to load tax bills"),
      });
    }
  }

  if (req.method !== "POST" && req.method !== "DELETE") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!assertTrustedOrigin(req, res)) return;
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify tax bills." });
  }
  const canEdit = Boolean(
    !isReadOnlySession(sessionUser) &&
    (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
  if (!canEdit) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can manage actual tax bills.",
    });
  }

  const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const body = req.body || {};
  let clientId = String(body.clientId || req.query.clientId || "").trim();
  let clientName = String(body.clientName || req.query.clientName || "").trim();
  let clientSheetId = String(body.clientSheetId || req.query.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
      if (match) clientId = match.clientId || match.id || "";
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
  clientId = bindAuth.clientId || clientId;
  clientName = bindAuth.clientName || clientName;
  clientSheetId = clientSheetId || bindAuth.clientSheetId;

  if (req.method === "DELETE") {
    try {
      const schedule = await deleteClientTaxBill({
        clientId,
        clientName,
        clientSheetId,
        billId: String(body.billId || req.query.billId || "").trim(),
        taxType: String(body.taxType || req.query.taxType || "").trim(),
        periodKey: String(body.periodKey || req.query.periodKey || "").trim(),
        userEmail: sessionUser.email || "",
      });
      const vatData = await fetchVatData(clientName || "Client", clientSheetId, true).catch(() => null);
      return res.status(200).json({
        success: true,
        schedule: sanitizeTaxBillsScheduleForUser(schedule, sessionUser.isAdmin),
        data: vatData ? (!sessionUser.isAdmin ? redactTaxesPayloadForNonAdmin(vatData) : vatData) : null,
      });
    } catch (err) {
      console.error("Error in DELETE /api/pma/tax-bills:", err);
      return res.status(400).json({
        success: false,
        error: sessionUser.isAdmin
          ? (err.message || "Failed to revert tax bill")
          : sanitizeSpreadsheetTerms(err.message || "Failed to revert tax bill"),
      });
    } finally {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => {});
    }
  }

  // POST: upsert or reapply
  const action = String(body.action || "upsert").trim();
  try {
    if (action === "reapply") {
      const schedule = await reapplyClientTaxBillToCash({
        clientId,
        clientName,
        clientSheetId,
        taxType: String(body.taxType || "").trim(),
        userEmail: sessionUser.email || "",
      });
      const vatData = await fetchVatData(clientName || "Client", clientSheetId, true).catch(() => null);
      return res.status(200).json({
        success: true,
        schedule: sanitizeTaxBillsScheduleForUser(schedule, sessionUser.isAdmin),
        data: vatData ? (!sessionUser.isAdmin ? redactTaxesPayloadForNonAdmin(vatData) : vatData) : null,
      });
    }

    const result = await upsertClientTaxBill({
      clientId,
      clientName,
      clientSheetId,
      payload: body,
      userEmail: sessionUser.email || "",
      forceReapply: Boolean(body.forceReapply),
    });
    const vatData = await fetchVatData(clientName || "Client", clientSheetId, true).catch(() => null);
    return res.status(200).json({
      success: true,
      bill: result.bill,
      skippedMonths: result.skippedMonths || [],
      schedule: sanitizeTaxBillsScheduleForUser(result.schedule, sessionUser.isAdmin),
      data: vatData ? (!sessionUser.isAdmin ? redactTaxesPayloadForNonAdmin(vatData) : vatData) : null,
    });
  } catch (err) {
    console.error("Error in POST /api/pma/tax-bills:", err);
    return res.status(400).json({
      success: false,
      error: sessionUser.isAdmin
        ? (err.message || "Failed to save actual tax bill")
        : sanitizeSpreadsheetTerms(err.message || "Failed to save actual tax bill"),
    });
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName || clientSheetId).catch(() => {});
  }
}
