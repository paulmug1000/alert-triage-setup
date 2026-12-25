import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  isUuidString,
  sanitizeFormulaInput,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { assertSeniorOutgoingsMutationAllowed } from "../../../services/outgoingFyVisibilityService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { saveExpenseMetadata } from "../../../services/expensesService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-update-expense-category", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const {
    clientId: reqClientId = "",
    clientSheetId = "",
    masterSheetId = "",
    clientName,
    sheetRow,
    outgoingItemUuid = "",
    category,
    vat,
    deliveryPct,
    cashScheduleMode,
    cashScheduleConfig,
    effectiveVatRate,
  } = req.body || {};

  const cleanUuid = String(outgoingItemUuid || "").trim();
  if (cleanUuid && !isUuidString(cleanUuid)) {
    return res.status(400).json({ success: false, error: "Invalid expense category identifier." });
  }
  const hasRowNum = sheetRow !== null && sheetRow !== undefined && sheetRow !== "";
  const parsedRow = hasRowNum ? Number(sheetRow) : null;
  if (hasRowNum && (!Number.isInteger(parsedRow) || parsedRow < 126 || parsedRow > 224)) {
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? "sheetRow must be an integer between 126 and 224." : "Invalid expense category identifier.",
    });
  }
  if ((!String(reqClientId || "").trim() && !String(clientSheetId || "").trim()) || (!cleanUuid && !hasRowNum)) {
    return res.status(400).json({
      success: false,
      error: "Missing required client or expense category identifier.",
    });
  }

  const cleanCategory = sanitizeFormulaInput(String(category ?? "").trim());
  if (!cleanCategory) {
    return res.status(400).json({ success: false, error: "Category name is required." });
  }
  if (cleanCategory.length > 120) {
    return res.status(400).json({ success: false, error: "Category name must be 120 characters or fewer." });
  }

  const cleanVat = vat === "Yes" || vat === true || String(vat || "").trim().toLowerCase() === "yes" ? "Yes" : "No";
  const pctRaw = String(deliveryPct ?? "0%").replace(/%/g, "").trim();
  const pctNum = pctRaw === "" ? 0 : Number(pctRaw);
  if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
    return res.status(400).json({ success: false, error: "Delivery % must be between 0 and 100." });
  }
  const cleanDeliveryPct = `${Math.round(pctNum * 100) / 100}%`;

  let verifiedClientName = "";
  try {
    const sheets = await getSheetsClient();
    const tenantAuth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId,
      masterSheetId,
      clientName,
      sheets,
    });
    if (!tenantAuth.authorized) {
      return res.status(tenantAuth.status || 403).json({
        success: false,
        error: isSysAdmin ? tenantAuth.error : sanitizeSpreadsheetTerms(tenantAuth.error || "Access denied."),
      });
    }

    const resolvedClientSheetId = tenantAuth.clientSheetId;
    verifiedClientName = tenantAuth.clientName || clientName || "";

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const seniorGate = await assertSeniorOutgoingsMutationAllowed(sessionUser, {
      clientId: tenantAuth.clientId || reqClientId,
      clientSheetId: resolvedClientSheetId,
      clientName: verifiedClientName,
      outgoingItemUuid: cleanUuid,
      sheetRow: hasRowNum ? parsedRow : null,
      candidateNames: [cleanCategory],
    });
    if (!seniorGate.allowed) {
      return res.status(seniorGate.status || 403).json({ success: false, error: seniorGate.error });
    }

    const result = await saveExpenseMetadata({
      clientName: verifiedClientName || "Client",
      clientSheetId: resolvedClientSheetId,
      sheetRow: hasRowNum ? parsedRow : null,
      outgoingItemUuid: cleanUuid || null,
      category: cleanCategory,
      vat: cleanVat,
      deliveryPct: cleanDeliveryPct,
      ...(cashScheduleMode !== undefined ? { cashScheduleMode } : {}),
      ...(cashScheduleConfig !== undefined ? { cashScheduleConfig } : {}),
      ...(effectiveVatRate !== undefined ? { effectiveVatRate } : {}),
      userEmail: sessionUser.email || "",
    });

    if (!isSysAdmin && result && typeof result === "object") {
      const { sheetRow: _sr, ...safeResult } = result;
      return res.status(200).json({
        ...safeResult,
        category: cleanCategory,
        vat: cleanVat,
        deliveryPct: cleanDeliveryPct,
        isDelivery: pctNum > 0,
      });
    }

    return res.status(200).json({
      ...result,
      category: cleanCategory,
      vat: cleanVat,
      deliveryPct: cleanDeliveryPct,
      isDelivery: pctNum > 0,
    });
  } catch (err) {
    console.error("Error in POST /api/portal/update-expense-category:", err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: isSysAdmin
        ? (err.message || "Failed to update expense category.")
        : sanitizeSpreadsheetTerms(err.message || "Failed to update expense category."),
    });
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, verifiedClientName || "").catch(() => { });
  }
}
