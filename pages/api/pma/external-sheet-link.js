/**
 * PMA External Google Sheet Link API
 * Allows Admins and Client Managers to inspect external Google Sheets,
 * preview cell values, link/unlink job Revenue & Direct Costs cells,
 * and manually re-sync a linked job on demand.
 */

import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import {
  SERVICE_ACCOUNT_EMAIL,
  inspectExternalGoogleSheet,
  previewExternalSheetCell,
  linkJobFieldToExternalSheet,
  unlinkJobExternalSheetField,
  syncSingleJobExternalLinks,
  isClientExternalSheetLinkingEnabled,
} from "../../../services/externalSheetLinksService.js";

const ALLOWED_ACTIONS = new Set(["config", "inspect", "preview", "link", "unlink", "sync_now"]);

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Read-only session cannot modify links." });
  }
  const canEdit = Boolean(sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager");
  if (!canEdit) {
    return res.status(403).json({ success: false, error: "Forbidden: Admin or Client Manager privileges required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("pma-ext-sheet-link", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down and try again." });
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  if (!ALLOWED_ACTIONS.has(action)) {
    return res.status(400).json({ success: false, error: "Invalid action." });
  }

  const reqClientId = String(body.clientId || "").trim();
  const clientName = String(body.clientName || "").trim();
  const rawClientSheetId = String(body.clientSheetId || "").trim();
  const rawMasterSheetId = String(body.masterSheetId || "").trim();
  if (!reqClientId && !rawClientSheetId && !clientName) {
    return res.status(400).json({ success: false, error: "Missing client identifier." });
  }

  const sheets = await getSheetsClient();
  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const bindAuth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    masterSheetId: rawMasterSheetId,
    clientName,
    sheets,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: isSysAdmin ? (bindAuth.error || "Forbidden: Access denied to this client.") : "Forbidden: Access denied to this client.",
    });
  }
  const clientSheetId = bindAuth.clientSheetId;
  const masterSheetId = bindAuth.masterSheetId;

  const resolvedClientName = bindAuth.clientName || clientName;
  const ctx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId,
    clientName: resolvedClientName,
  }).catch(() => ({
    clientId: null,
    clientName: resolvedClientName,
    clientSheetId,
    masterSheetId,
  }));

  try {
    if (action === "config") {
      return res.status(200).json({
        success: true,
        serviceAccountEmail: isSysAdmin ? SERVICE_ACCOUNT_EMAIL : null,
      });
    }

    if (action === "inspect" || action === "preview") {
      const enabled = await isClientExternalSheetLinkingEnabled({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        clientSheetId: ctx.clientSheetId,
        masterSheetId: ctx.masterSheetId,
        sheets,
      });
      if (!enabled) {
        return res.status(403).json({
          success: false,
          error: isSysAdmin
            ? "External sheet linking is disabled for this client. Enable it in Main settings first."
            : sanitizeSpreadsheetTerms("External linking is disabled for this client. Enable it in Main settings first."),
        });
      }
    }

    if (action === "inspect") {
      const inspectRes = await inspectExternalGoogleSheet({
        spreadsheetUrl: body.spreadsheetUrl,
        isSysAdmin,
        sheets,
      });
      if (!inspectRes.ok) {
        return res.status(400).json({
          success: false,
          error: isSysAdmin ? inspectRes.error : sanitizeSpreadsheetTerms(inspectRes.error || "Unable to inspect external source."),
        });
      }
      return res.status(200).json({
        success: true,
        ...inspectRes,
        ...(isSysAdmin ? { serviceAccountEmail: SERVICE_ACCOUNT_EMAIL } : {}),
      });
    }

    if (action === "preview") {
      const prevRes = await previewExternalSheetCell({
        spreadsheetUrl: body.spreadsheetUrl,
        sheetName: body.sheetName,
        cellRef: body.cellRef,
        isSysAdmin,
        sheets,
      });
      if (!prevRes.ok) {
        return res.status(400).json({
          success: false,
          error: isSysAdmin ? prevRes.error : sanitizeSpreadsheetTerms(prevRes.error || "Unable to preview external value."),
        });
      }
      return res.status(200).json({ success: true, ...prevRes });
    }

    if (action === "link") {
      const linkRes = await linkJobFieldToExternalSheet({
        ctx,
        sheets,
        jobUuid: body.jobUuid || null,
        retainerPeriodId: body.retainerPeriodId || null,
        periodYm: body.periodYm || "",
        tabName: body.tabName || "Confirmed",
        rowNum: body.rowNum || null,
        fieldType: body.fieldType,
        spreadsheetUrl: body.spreadsheetUrl,
        sheetName: body.sheetName,
        cellRef: body.cellRef,
        userEmail: sessionUser.email || "",
        sessionUser,
      });
      const fieldLabel = body.fieldType === "directCosts" ? "direct costs" : "revenue";
      const jobLbl = body.jobLabel ? ` (${String(body.jobLabel).trim()})` : "";
      waitUntil(
        logPmaActivity(sheets, {
          clientName: resolvedClientName,
          user: sessionUser.email || "PMA",
          category: "JOB",
          action: "External Sheet Link Saved",
          summary: `Linked ${fieldLabel} for job${jobLbl} to Google Sheet (${linkRes.link?.sheetName}!${linkRes.link?.cellRef})`,
        }).catch(() => { })
      );
      return res.status(200).json(linkRes);
    }

    if (action === "unlink") {
      const unlinkRes = await unlinkJobExternalSheetField({
        ctx,
        sheets,
        jobUuid: body.jobUuid || null,
        jobUuids: Array.isArray(body.jobUuids) ? body.jobUuids : null,
        retainerPeriodId: body.retainerPeriodId || null,
        periodYm: body.periodYm || "",
        tabName: body.tabName || "Confirmed",
        rowNum: body.rowNum || null,
        fieldType: body.fieldType || "all",
      });
      const jobLbl = body.jobLabel ? ` (${String(body.jobLabel).trim()})` : "";
      waitUntil(
        logPmaActivity(sheets, {
          clientName: resolvedClientName,
          user: sessionUser.email || "PMA",
          category: "JOB",
          action: "External Sheet Link Removed",
          summary: `Removed external Google Sheet link for job${jobLbl} (field: ${body.fieldType || "all"})`,
        }).catch(() => { })
      );
      return res.status(200).json(unlinkRes);
    }

    if (action === "sync_now") {
      const syncRes = await syncSingleJobExternalLinks({
        ctx,
        sheets,
        jobUuid: body.jobUuid || null,
        retainerPeriodId: body.retainerPeriodId || null,
        periodYm: body.periodYm || "",
        tabName: body.tabName || "Confirmed",
        rowNum: body.rowNum || null,
        fieldType: body.fieldType || "all",
      });
      return res.status(200).json(syncRes);
    }
  } catch (err) {
    const status = Number(err?.statusCode) || 500;
    const isSafeClientErr = status >= 400 && status < 500 && err?.isPublicClientError === true;
    const msg = isSysAdmin
      ? (err?.message || "Failed.")
      : (isSafeClientErr ? sanitizeSpreadsheetTerms(err?.message || "Request failed.") : "Request failed.");
    return res.status(status).json({ success: false, error: msg });
  }
}
