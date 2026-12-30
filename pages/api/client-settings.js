/**
 * ============================================================================
 * CLIENT SETTINGS API: /api/client-settings
 * ============================================================================
 * 
 * GET: Retrieves complete client settings from Redis or Google Sheets.
 * POST: Saves modified settings to Google Sheets (Master and Client) and updates Redis.
 * 
 * Strict Admin-only access.
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../services/authService.js";
import {
  canAccessPma,
  isReadOnlySession,
  assertSetupClientSheetBinding
} from "../../services/userPermissions.js";
import { getSheetsClient } from "../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../services/supabaseClient.js";
import { installSheetIdBoundary } from "../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../utils/helpers.js";
import { MASTER_SHEET_SETTING_NOTES } from "../../config/masterSheetSettingNotes.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../services/masterEngineService.js";
import {
  getClientSettings,
  getClientCrmPreview,
  saveClientSettings,
  testCrmMappingsAndGetPreview,
  fetchCrmStatusesFromSheet,
  fetchCrmProductLinesFromSheet,
  fetchCrmLeadSourcesFromSheet,
  refreshChartOfAccountsService,
  pullFreshPlCategoriesService,
  pullCrmDataService,
  setPortalPageVisibility,
} from "../../services/clientSettingsService.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  // 1. Authenticate user against live directory
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  // 2. Staff authorization check (Admin or ClientManager)
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Access denied: PMA configuration requires staff privileges."
    });
  }

  const rl = await checkRateLimit("client-settings", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please slow down."
    });
  }

  // 3. Dedicated admin-only fetch for internal setting explainer tooltips (zero client bundle exposure)
  if (req.method === "GET" && req.query.mode === "admin_setting_notes") {
    if (!sessionUser.isAdmin) {
      return res.status(403).json({ success: false, error: "Forbidden." });
    }
    return res.status(200).json({
      success: true,
      masterSheetSettingNotes: MASTER_SHEET_SETTING_NOTES,
    });
  }

  // 4. Multi-tenant client & dual-sheet binding check (unconditional across admins and non-admins)
  const reqClientId = String((req.method === "GET" ? req.query.clientId : req.body?.clientId) || "").trim();
  const targetClient = req.method === "GET" ? req.query.clientName : req.body?.clientName;
  const reqMasterSheetId = req.method === "GET" ? req.query.masterSheetId : req.body?.masterSheetId;
  const reqClientSheetId = req.method === "GET" ? req.query.clientSheetId : req.body?.clientSheetId;
  const sheetsForAuth = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId: reqClientId,
    clientName: targetClient || "",
    masterSheetId: reqMasterSheetId || "",
    clientSheetId: reqClientSheetId || "",
    sheets: sheetsForAuth,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin
        ? (bindAuth.error || "Forbidden: Spreadsheet access denied for this client.")
        : "Forbidden: Access denied to this client."
    });
  }

  // 3. GET: Fetch settings or lazy CRM preview
  if (req.method === "GET") {
    const clientName = bindAuth.clientName || req.query.clientName || "";
    const masterSheetId = req.query.masterSheetId || bindAuth.masterSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");
    const clientSheetId = req.query.clientSheetId || bindAuth.clientSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");
    const { bypassCache, mode } = req.query;

    if (!clientName || !masterSheetId) {
      return res.status(400).json({
        success: false,
        error: sessionUser.isAdmin
          ? "Missing required clientId, clientName or masterSheetId parameter."
          : "Missing required client identifier.",
      });
    }

    if (mode === "crm_preview") {
      try {
        const crmPreview = await getClientCrmPreview({
          clientName,
          masterSheetId,
          bypassCache: bypassCache === "true" || bypassCache === true
        });
        return res.status(200).json({ success: true, crmPreview });
      } catch (err) {
        console.error("GET /api/client-settings (crm_preview) error:", err);
        return res.status(500).json({
          success: false,
          error: sessionUser.isAdmin ? err.message : "Failed to load CRM preview."
        });
      }
    }

    try {
      const data = await getClientSettings({
        clientName,
        masterSheetId,
        clientSheetId,
        bypassCache: bypassCache === "true" || bypassCache === true
      });

      if (!sessionUser.isAdmin && data && typeof data === "object") {
        const safeSettings = { ...data };
        delete safeSettings.main;
        delete safeSettings.automation;
        delete safeSettings.pulse;
        if (safeSettings.accounting && typeof safeSettings.accounting === "object") {
          const safeAccounting = { ...safeSettings.accounting };
          delete safeAccounting.expenseStatusMapping;
          safeSettings.accounting = safeAccounting;
        }
        if (safeSettings.customisation?.kpiColouring && typeof safeSettings.customisation.kpiColouring === "object") {
          const safeKpi = { ...safeSettings.customisation.kpiColouring };
          delete safeKpi.parentTemplateUrl;
          delete safeKpi.isParentFormula;
          safeSettings.customisation = { ...safeSettings.customisation, kpiColouring: safeKpi };
        }
        if (safeSettings.crm && typeof safeSettings.crm === "object") {
          const safeCrm = { ...safeSettings.crm };
          delete safeCrm.googleSheetUrl;
          delete safeCrm.googleSheetTab;
          delete safeCrm.googleSheetKeyHeaders;
          delete safeCrm.googleSheetHeaderRow;
          delete safeCrm.clickUpListId;
          delete safeCrm.clickUpViewId;
          delete safeCrm.mondayBoardId;
          delete safeCrm.attioListId;
          delete safeCrm.notionDatabaseId;
          delete safeCrm.airtableBaseId;
          delete safeCrm.airtableTableId;
          delete safeCrm.asanaProjectGid;
          delete safeCrm.hubspotPipelineId;
          delete safeCrm.pipedrivePipelineId;
          delete safeCrm.closePipelineId;
          delete safeCrm.capsulePipelineId;
          delete safeCrm.zohoPipelineName;
          if (safeCrm.excel && typeof safeCrm.excel === "object") {
            const safeExcel = { ...safeCrm.excel };
            delete safeExcel.azureTenantId;
            delete safeExcel.azureClientId;
            delete safeExcel.azureClientSecret;
            delete safeExcel.hasAzureSecret;
            delete safeExcel.driveId;
            delete safeExcel.fileId;
            safeCrm.excel = safeExcel;
          }
          safeSettings.crm = safeCrm;
        }
        return res.status(200).json({ success: true, settings: safeSettings });
      }

      return res.status(200).json({
        success: true,
        settings: data,
        masterSheetSettingNotes: MASTER_SHEET_SETTING_NOTES,
      });
    } catch (err) {
      console.error("GET /api/client-settings error:", err);
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms("Failed to load settings.")
      });
    }
  }

  // 4. POST: Save settings or test CRM mappings
  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Read-only session cannot modify settings."
      });
    }

    const {
      settings,
      resetKpiToParent,
      action
    } = req.body && typeof req.body === "object" ? req.body : {};
    const clientName = bindAuth.clientName || req.body?.clientName || "";
    const masterSheetId = req.body?.masterSheetId || bindAuth.masterSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");
    const clientSheetId = req.body?.clientSheetId || bindAuth.clientSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");

    if (!clientName || !masterSheetId || (!settings && !action)) {
      return res.status(400).json({
        success: false,
        error: sessionUser.isAdmin
          ? "Missing required clientId, clientName, masterSheetId, or settings payload."
          : "Missing required client identifier or settings payload.",
      });
    }

    // Handle quick-toggle of Pulse portal visibility (`Taxes`, `Budget`, `Cash`) for Admins & Client Managers
    if (action === "set_portal_page_visibility") {
      const pageKey = String(req.body?.pageKey || "").trim().toLowerCase();
      if (!["taxes", "budget", "cash"].includes(pageKey) || typeof req.body?.visible !== "boolean") {
        return res.status(400).json({
          success: false,
          error: "Invalid pageKey or visible flag.",
        });
      }
      try {
        const result = await setPortalPageVisibility({
          clientId: bindAuth.clientId || reqClientId,
          clientName,
          masterSheetId,
          clientSheetId,
          pageKey,
          visible: req.body.visible,
          userEmail: sessionUser.email || "",
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("POST /api/client-settings (set_portal_page_visibility) error:", err);
        const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
        return res.status(status).json({
          success: false,
          error: sessionUser.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to update page visibility."),
        });
      }
    }

    // Strip admin-only sections for non-admins to prevent unauthorized modifications
    const effectiveResetKpi = Boolean(sessionUser.isAdmin && resetKpiToParent);
    if (!sessionUser.isAdmin && settings) {
      delete settings.main;
      delete settings.automation;
      delete settings.pulse;
      if (settings.accounting) {
        delete settings.accounting.toolInUse;
        delete settings.accounting.expenseStatusMapping;
      }
      if (settings.crm) {
        delete settings.crm.toolInUse;
        delete settings.crm.crmDrives;
        delete settings.crm.googleSheetUrl;
        delete settings.crm.googleSheetTab;
        delete settings.crm.googleSheetKeyHeaders;
        delete settings.crm.googleSheetHeaderRow;
        delete settings.crm.excel;
        delete settings.crm.clickUpListId;
        delete settings.crm.clickUpViewId;
        delete settings.crm.mondayBoardId;
        delete settings.crm.attioListId;
        delete settings.crm.notionDatabaseId;
        delete settings.crm.airtableBaseId;
        delete settings.crm.airtableTableId;
        delete settings.crm.asanaProjectGid;
        delete settings.crm.hubspotPipelineId;
        delete settings.crm.pipedrivePipelineId;
        delete settings.crm.closePipelineId;
        delete settings.crm.capsulePipelineId;
        delete settings.crm.zohoPipelineName;
      }
    }

    try {
      // Handle Option B: Test CRM mappings and refresh preview
      if (action === "test_crm_mappings") {
        try {
          const previewResult = await testCrmMappingsAndGetPreview({
            clientName,
            masterSheetId,
            clientSheetId,
            settings
          });

          return res.status(200).json(previewResult);
        } catch (err) {
          console.error("POST /api/client-settings (test_crm_mappings) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to test CRM mappings." });
        }
      }

      // Handle Check CRM data for statuses from CRMList
      if (action === "fetch_crm_statuses") {
        try {
          const statuses = await fetchCrmStatusesFromSheet({ clientName, masterSheetId });
          return res.status(200).json({ success: true, statuses });
        } catch (err) {
          console.error("POST /api/client-settings (fetch_crm_statuses) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to load CRM statuses." });
        }
      }

      // Handle Check CRM data for product lines
      if (action === "fetch_crm_product_lines") {
        try {
          const productLines = await fetchCrmProductLinesFromSheet({ clientName, masterSheetId });
          return res.status(200).json({ success: true, productLines });
        } catch (err) {
          console.error("POST /api/client-settings (fetch_crm_product_lines) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to load CRM product lines." });
        }
      }

      // Handle Check CRM data for lead sources
      if (action === "fetch_crm_lead_sources") {
        try {
          const leadSources = await fetchCrmLeadSourcesFromSheet({ clientName, masterSheetId });
          return res.status(200).json({ success: true, leadSources });
        } catch (err) {
          console.error("POST /api/client-settings (fetch_crm_lead_sources) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to load CRM lead sources." });
        }
      }

      // Handle Fetch updated chart of accounts
      if (action === "refresh_chart_of_accounts") {
        try {
          const result = await refreshChartOfAccountsService({ clientName, masterSheetId });
          return res.status(200).json(result);
        } catch (err) {
          console.error("POST /api/client-settings (refresh_chart_of_accounts) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to refresh chart of accounts." });
        }
      }

      // Handle Pull updated P&L
      if (action === "pull_fresh_pl") {
        try {
          const result = await pullFreshPlCategoriesService({ clientName, masterSheetId });
          return res.status(200).json(result);
        } catch (err) {
          console.error("POST /api/client-settings (pull_fresh_pl) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to pull P&L categories." });
        }
      }

      // Handle Pull CRM data
      if (action === "pull_crm_data") {
        try {
          const result = await pullCrmDataService({
            clientName,
            masterSheetId,
            userEmail: sessionUser.email || "Admin",
            forceOverwrite: Boolean(req.body?.forceOverwrite && sessionUser.isAdmin),
          });
          if (!result.success && !sessionUser.isAdmin && result.error) {
            return res.status(200).json({ ...result, error: sanitizeSpreadsheetTerms(result.error) });
          }
          return res.status(200).json(result);
        } catch (err) {
          console.error("POST /api/client-settings (pull_crm_data) error:", err);
          return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Failed to pull CRM data." });
        }
      }

      try {
        const result = await saveClientSettings({
          clientName,
          masterSheetId,
          clientSheetId,
          settings,
          resetKpiToParent: effectiveResetKpi
        });

        return res.status(200).json({ success: true, ...result });
      } catch (err) {
        console.error("POST /api/client-settings error:", err);
        return res.status(500).json({
          success: false,
          error: sessionUser.isAdmin ? err.message : "Failed to save settings."
        });
      }
    } finally {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheetsForAuth, clientName || targetClient || "").catch(() => { });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
