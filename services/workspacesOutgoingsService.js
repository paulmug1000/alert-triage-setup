// Split module from workspaces.js (workspacesOutgoingsService.js)
import { waitUntil } from "@vercel/functions";
import {
  withRetry,
  extractSheetIdFromUrl,
  colLetterToNum,
  colIndexToLetter,
  getSheetGid,
  applySheetFontFormat,
} from "./sheetsClient.js";
import { toSheetDateFormat, sanitizeSpreadsheetTerms, formatSafeApiError, isPlaceholderExpense } from "../utils/helpers.js";
import {
  sanitizeFormulaInput,
  formatTextForSheetUserEntered,
  verifyUserAuthorizedForSheet,
  resolveClientNameBySheetId,
  unwrapSheetId,
  canViewSalariesAndDividends,
} from "./userPermissions.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { getSettingsRedisKey } from "./clientSettingsService.js";
import { redisClient } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import {
  getClientRelationalInputsLookup,
  resolveAuthoritativeInputAnchor,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  buildRelationalSheetRowData,
} from "./relationalInputsService.js";
import {
  createOutgoingsVendorDirect,
  updateOutgoingsVendorDirect,
  setMakingUpCosZeroDirect,
  setMakingUpCosTargetDirect,
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
} from "./relationalWorkspaceService.js";
import { recomputeClientComparisonsInSupabase } from "./masterSyncEngine.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { resolveAssignedAlertsInMemoryAndCache, reopenUnassignedAlertsInMemory } from "./alertState.js";
import { parseOutgoingsMonthHeaders_, parseOutgoingsNoteParts_, getAllClients } from "./workspacesShared.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalKeyInfoContext,
} from "./relationalFinancialViewHelper.js";
import {
  deriveLegacyContractorCategories,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
} from "../utils/contractorCategoriesHelpers.js";
import {
  createContractorCategoryDirect,
  renameContractorCategoryDirect,
  deleteContractorCategoryDirect,
  reorderContractorCategoriesDirect,
  reorderContractorDirect,
} from "./contractorCategoriesService.js";
import { extractOutgoingFyVisibility } from "../utils/outgoingFyVisibilityHelpers.js";
import { setOutgoingItemsFyVisibilityDirect } from "./outgoingFyVisibilityService.js";

export async function handleCreateOutgoingsVendor(req, res, sheets) {
  const { clientSheetId, masterSheetId, vendorName, vatFlag, invTiming, payTiming, deliveryPct, categoryName, fyStartYm } = req.body;
  if (!clientSheetId || !vendorName) return res.status(400).json({ success: false, error: "Missing clientSheetId or vendorName" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const cleanVendorName = String(vendorName || "").trim();

    const directVendorRes = await createOutgoingsVendorDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      vendorName: cleanVendorName,
      vatFlag,
      invTiming,
      payTiming,
      deliveryPct,
      categoryName: String(categoryName || "").trim(),
      fyStartYm: String(fyStartYm || "").trim(),
    });
    if (directVendorRes?.handled) {
      const sessionUser = getSessionUser(req);
      const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
      if (directVendorRes.alreadyExisted) {
        return res.status(200).json({
          success: true,
          sheetRow: directVendorRes.sheetRow,
          vendor: directVendorRes.vendor,
          alreadyExisted: true,
        });
      }
      const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
      await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directVendorRes.tenantClient,
        category: "EXPENSES",
        action: "Vendor Created",
        summary: `Created new contractor/vendor '${cleanVendorName}' for ${directVendorRes.tenantClient || "Client"} (Row ${directVendorRes.sheetRow})`,
        details: {
          vendorName: cleanVendorName,
          vatFlag: vatFlag || "Yes",
          invTiming: invTiming || "Next",
          payTiming: payTiming || "Next",
          deliveryPct: directVendorRes.vendor.deliveryPct,
          row: directVendorRes.sheetRow,
          clientName: directVendorRes.tenantClient,
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, sheetRow: directVendorRes.sheetRow, vendor: directVendorRes.vendor });
    }

    const checkResp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Outgoings!A13:E110",
    });
    const rows = checkResp.data.values || [];

    const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
    const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

    // 1. Check if vendor already exists in Outgoings
    for (let i = 0; i < rows.length; i++) {
      const existingName = String(rows[i]?.[0] || "").trim();
      if (existingName && existingName.toLowerCase() === cleanVendorName.toLowerCase()) {
        const existingRow = 13 + i;
        const existingVendorObj = {
          sheetRow: existingRow,
          name: existingName,
          vatFlag: String(rows[i]?.[1] || vatFlag || "Yes").trim(),
          invTiming: String(rows[i]?.[2] || invTiming || "Next").trim(),
          payTiming: String(rows[i]?.[3] || payTiming || "Next").trim(),
          deliveryPct: String(rows[i]?.[4] || pctString).trim(),
          cells: {},
        };
        return res.status(200).json({
          success: true,
          sheetRow: existingRow,
          vendor: existingVendorObj,
          alreadyExisted: true,
        });
      }
    }

    // 2. Find next available row in contractors section (rows 13 to 110)
    let lastPopulatedRow = 12;
    for (let i = rows.length - 1; i >= 0; i--) {
      const val = String(rows[i]?.[0] || "").trim();
      if (val && !val.startsWith("=") && val.toLowerCase() !== "contractors") {
        lastPopulatedRow = 13 + i;
        break;
      }
    }
    const newRow = lastPopulatedRow + 1;
    if (newRow > 110) return res.status(400).json({ success: false, error: "Contractors section is full (max row 110)" });

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${newRow}:E${newRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[formatTextForSheetUserEntered(cleanVendorName), formatTextForSheetUserEntered(String(vatFlag || "Yes")), formatTextForSheetUserEntered(String(invTiming || "Next")), formatTextForSheetUserEntered(String(payTiming || "Next")), pctString]] },
    });

    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", newRow - 1, newRow, 0, 50, "Arial", 9);

    // Invalidate server-side caches immediately across L1/L2
    const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    if (tenantClient) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Vendor Created",
      summary: `Created new contractor/vendor '${cleanVendorName}' for ${tenantClient || "Client"} (Row ${newRow})`,
      details: {
        vendorName: cleanVendorName,
        vatFlag: vatFlag || "Yes",
        invTiming: invTiming || "Next",
        payTiming: payTiming || "Next",
        deliveryPct: pctString,
        row: newRow,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));

    const newVendorObj = {
      sheetRow: newRow,
      name: cleanVendorName,
      vatFlag: vatFlag || "Yes",
      invTiming: invTiming || "Next",
      payTiming: payTiming || "Next",
      deliveryPct: pctString,
      cells: {},
    };

    const vendorSession = getSessionUser(req);
    const isVendorSysAdmin = Boolean(vendorSession && !vendorSession.isReadOnly && (vendorSession.isAdmin || vendorSession.role === "Admin"));
    return res.status(200).json({ success: true, ...(isVendorSysAdmin ? { sheetRow: newRow } : {}), vendor: newVendorObj });
  } catch (err) {
    console.error("❌ create_outgoings_vendor error:", err);
    const vendorSession = getSessionUser(req);
    const isVendorSysAdmin = Boolean(vendorSession && !vendorSession.isReadOnly && (vendorSession.isAdmin || vendorSession.role === "Admin"));
    return res.status(err?.statusCode || 500).json({ success: false, error: isVendorSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to create contractor.") });
  }
}

export async function handleUpdateOutgoingsVendor(req, res, sheets) {
  const { clientSheetId, masterSheetId, sheetRow, outgoingItemUuid, vendorName, vatFlag, invTiming, payTiming, deliveryPct, categoryName } = req.body;
  if (!clientSheetId || (!sheetRow && !outgoingItemUuid)) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or sheetRow" });
  }

  let rowNum = sheetRow !== null && sheetRow !== undefined && sheetRow !== "" ? parseInt(sheetRow, 10) : NaN;
  let resolvedUnpinnedUuid = false;
  if (outgoingItemUuid) {
    try {
      const anchor = await resolveAuthoritativeInputAnchor({
        spreadsheetId: clientSheetId,
        clientName: req.body?.clientName || "",
        entityType: "outgoing_item",
        entityUuid: outgoingItemUuid,
        expectedSection: "contractor",
        fallbackRowNum: rowNum,
      });
      if (anchor?.rowNum) rowNum = anchor.rowNum;
      else if (anchor?.resolved && anchor.entityUuid && anchor.rowNum == null) {
        resolvedUnpinnedUuid = true;
      }
    } catch (anchorErr) {
      return res.status(anchorErr.statusCode || 409).json({ success: false, error: anchorErr.message });
    }
  }
  if (!resolvedUnpinnedUuid && (isNaN(rowNum) || rowNum < 13 || rowNum > 110)) {
    return res.status(400).json({ success: false, error: "Invalid row for Outgoings contractor" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directVendorUpd = await updateOutgoingsVendorDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      sheetRow: Number.isInteger(rowNum) ? rowNum : null,
      outgoingItemUuid,
      vendorName,
      vatFlag,
      invTiming,
      payTiming,
      deliveryPct,
      ...(categoryName !== undefined ? { categoryName: String(categoryName || "").trim() } : {}),
    });
    if (directVendorUpd?.handled) {
      const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
      await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directVendorUpd.tenantClient,
        category: "EXPENSES",
        action: "Vendor Updated",
        summary: `Updated contractor '${directVendorUpd.vendor.name}' in Outgoings (Row ${directVendorUpd.sheetRow})`,
        details: {
          vendorName: directVendorUpd.vendor.name,
          vatFlag: directVendorUpd.vendor.vatFlag,
          invTiming: directVendorUpd.vendor.invTiming,
          payTiming: directVendorUpd.vendor.payTiming,
          deliveryPct: directVendorUpd.vendor.deliveryPct,
          row: directVendorUpd.sheetRow,
          clientName: directVendorUpd.tenantClient,
        },
      }).catch(e => console.error("PMA log failed:", e));
      const vendorSession = getSessionUser(req);
      const isVendorSysAdmin = Boolean(vendorSession && !vendorSession.isReadOnly && (vendorSession.isAdmin || vendorSession.role === "Admin"));
      return res.status(200).json({ success: true, ...(isVendorSysAdmin ? { sheetRow: directVendorUpd.sheetRow } : {}), vendor: directVendorUpd.vendor });
    }

    const cleanVendorName = String(vendorName || "").trim();
    if (!cleanVendorName) {
      return res.status(400).json({ success: false, error: "Contractor name cannot be blank" });
    }

    const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
    const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

    const cleanVat = String(vatFlag || "Yes").trim().toLowerCase().startsWith("n") ? "No" : "Yes";
    const cleanInvTiming = String(invTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";
    const cleanPayTiming = String(payTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${rowNum}:E${rowNum}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[
          formatTextForSheetUserEntered(cleanVendorName),
          formatTextForSheetUserEntered(cleanVat),
          formatTextForSheetUserEntered(cleanInvTiming),
          formatTextForSheetUserEntered(cleanPayTiming),
          pctString
        ]]
      },
    });

    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", rowNum - 1, rowNum, 0, 5, "Arial", 9);

    // Invalidate server-side caches immediately across L1/L2
    const cleanMasterId = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
    await invalidatePmaClientCache(sheetIdClean, cleanMasterId, ["outgoings"]).catch(e => console.warn("Cache invalidate failed:", e.message));

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    if (tenantClient) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Vendor Updated",
      summary: `Updated contractor '${cleanVendorName}' in Outgoings (Row ${rowNum})`,
      details: {
        vendorName: cleanVendorName,
        vatFlag: cleanVat,
        invTiming: cleanInvTiming,
        payTiming: cleanPayTiming,
        deliveryPct: pctString,
        row: rowNum,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));

    const updatedVendorObj = {
      sheetRow: rowNum,
      name: cleanVendorName,
      vatFlag: cleanVat,
      invTiming: cleanInvTiming,
      payTiming: cleanPayTiming,
      deliveryPct: pctString,
    };

    const vendorSession = getSessionUser(req);
    const isVendorSysAdmin = Boolean(vendorSession && !vendorSession.isReadOnly && (vendorSession.isAdmin || vendorSession.role === "Admin"));
    return res.status(200).json({ success: true, ...(isVendorSysAdmin ? { sheetRow: rowNum } : {}), vendor: updatedVendorObj });
  } catch (err) {
    console.error("❌ update_outgoings_vendor error:", err);
    const vendorSession = getSessionUser(req);
    const isVendorSysAdmin = Boolean(vendorSession && !vendorSession.isReadOnly && (vendorSession.isAdmin || vendorSession.role === "Admin"));
    return res.status(err?.statusCode || 500).json({ success: false, error: isVendorSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to update contractor.") });
  }
}

export async function handleManageContractorCategories(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const {
    clientId = "",
    clientSheetId = "",
    masterSheetId = "",
    clientName = "",
    subAction = "",
    name = "",
    categoryUuid = "",
    newName = "",
    reassignToCategoryName = "",
    orderedCategoryUuids = [],
    contractorUuid = "",
    targetCategoryName = "",
    beforeContractorUuid = "",
    afterContractorUuid = "",
    insertPosition = "end",
  } = req.body || {};

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Client identifier is required." });
  }

  const op = String(subAction || "").trim().toLowerCase();
  const sheetIdClean = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim()) : "";
  const masterIdClean = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || String(masterSheetId).trim()) : null;

  try {
    let result = null;
    if (op === "create") {
      result = await createContractorCategoryDirect({
        clientId,
        clientSheetId: sheetIdClean,
        clientName,
        name: sanitizeFormulaInput(String(name || "").trim()),
        fyStartYm: String(req.body?.fyStartYm || "").trim(),
      });
    } else if (op === "rename") {
      if (!categoryUuid) {
        return res.status(400).json({ success: false, error: "categoryUuid is required." });
      }
      result = await renameContractorCategoryDirect({
        clientId,
        clientSheetId: sheetIdClean,
        clientName,
        categoryUuid: String(categoryUuid).trim(),
        newName: sanitizeFormulaInput(String(newName || "").trim()),
      });
    } else if (op === "delete") {
      if (!categoryUuid) {
        return res.status(400).json({ success: false, error: "categoryUuid is required." });
      }
      result = await deleteContractorCategoryDirect({
        clientId,
        clientSheetId: sheetIdClean,
        clientName,
        categoryUuid: String(categoryUuid).trim(),
        reassignToCategoryName: String(reassignToCategoryName || "").trim(),
      });
    } else if (op === "reorder") {
      if (!Array.isArray(orderedCategoryUuids) || orderedCategoryUuids.length === 0 || orderedCategoryUuids.length > 60) {
        return res.status(400).json({ success: false, error: "orderedCategoryUuids must contain between 1 and 60 categories." });
      }
      result = await reorderContractorCategoriesDirect({
        clientId,
        clientSheetId: sheetIdClean,
        clientName,
        orderedCategoryUuids: orderedCategoryUuids.map((v) => String(v || "").trim()).filter(Boolean),
      });
    } else if (op === "reorder_contractor") {
      const cleanContractorUuid = String(contractorUuid || "").trim();
      if (!cleanContractorUuid) {
        return res.status(400).json({ success: false, error: "contractorUuid is required." });
      }
      const normInsertPos = String(insertPosition || "end").trim().toLowerCase() === "start" ? "start" : "end";
      result = await reorderContractorDirect({
        clientId,
        clientSheetId: sheetIdClean,
        clientName,
        contractorUuid: cleanContractorUuid,
        targetCategoryName: String(targetCategoryName || "").trim(),
        beforeContractorUuid: String(beforeContractorUuid || "").trim(),
        afterContractorUuid: String(afterContractorUuid || "").trim(),
        insertPosition: normInsertPos,
      });
    } else {
      return res.status(400).json({ success: false, error: "Invalid category action." });
    }

    if (sheetIdClean || masterIdClean) {
      await invalidatePmaClientCache(sheetIdClean, masterIdClean, ["outgoings", "expenses", "views", "cash"]).catch(() => {});
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body?.automationCommanderSheetId,
      clientName: result?.tenantClient || clientName || "Client",
      category: "EXPENSES",
      action: "Contractor Categories Updated",
      summary: `Contractor category ${op} completed for ${result?.tenantClient || clientName || "Client"}`,
      details: {
        subAction: op,
        name: name || newName || undefined,
        categoryUuid: categoryUuid || undefined,
        clientName: result?.tenantClient || clientName,
      },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      ...result,
      categories: isSysAdmin
        ? result?.categories || []
        : (result?.categories || []).map((c) => ({
            outgoingItemUuid: c.outgoingItemUuid || null,
            name: c.name,
            fyVisibility: c.fyVisibility || {},
          })),
    });
  } catch (err) {
    console.error("Error in handleManageContractorCategories:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isSysAdmin
        ? (err?.message || "Failed to update contractor categories.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update contractor categories."),
    });
  }
}

export async function handleSetOutgoingFyVisibility(req, res, sheets) {
  const sessionUser = getSessionUser(req);
  const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const {
    clientId = "",
    clientSheetId = "",
    clientName = "",
    fyStartYm = "",
    fyStartYms = [],
    visibility = "pinned",
    items = [],
  } = req.body || {};

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Client identifier is required." });
  }

  try {
    const sheetIdClean = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || String(clientSheetId).trim()) : "";
    const result = await setOutgoingItemsFyVisibilityDirect({
      clientId,
      clientSheetId: sheetIdClean,
      clientName,
      fyStartYm,
      fyStartYms,
      visibility,
      items,
    });
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body?.automationCommanderSheetId,
      clientName: clientName || "Client",
      category: "EXPENSES",
      action: "FY Visibility Updated",
      summary: `Updated FY visibility (${visibility}) for ${result.updatedCount} item(s)`,
      details: {
        visibility,
        fyStartYm,
        fyStartYms,
        updatedCount: result.updatedCount,
      },
    }).catch(() => {});
    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in handleSetOutgoingFyVisibility:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isSysAdmin
        ? (err?.message || "Failed to update FY visibility.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update FY visibility."),
    });
  }
}

export async function handleGetOutgoings(req, res, sheets) {
  const { clientSheetId, bypassCache, _forceInputsReadMode, _forceFinancialsReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const cacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
    const forceMode =
      _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational"
        ? _forceInputsReadMode
        : null;
    const forceFinMode =
      _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
        ? _forceFinancialsReadMode
        : forceMode;

    const fetchFreshFn = async () => {
      const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
      const isGridRetired = Boolean(sbCtx?.gridStorageRetired === true);
      const useRelReads = isGridRetired
        ? Boolean(sbCtx?.clientId)
        : forceMode
          ? forceMode === "relational"
          : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);
      const useRelFinReads = isGridRetired || canUseRelationalFinancialViewReads(sbCtx, forceFinMode);

      const loadReconciledYms = async () => {
        if (!sbCtx?.clientId || !isSupabaseConfigured()) return [];
        try {
          const supabase = getSupabaseAdmin();
          if (!supabase) return [];
          const { data: reconRows, error } = await supabase
            .from("bank_recon_periods")
            .select("month_key, iso_month, is_complete, raw_cr2, completion_value")
            .eq("client_id", sbCtx.clientId);
          if (error || !Array.isArray(reconRows)) return [];
          const ymSet = new Set();
          for (const r of reconRows) {
            const rawCr2Val = r?.raw_cr2 && typeof r.raw_cr2 === "object" ? r.raw_cr2.value : r?.raw_cr2;
            const isRecon = Boolean(
              r?.is_complete === true ||
              String(r?.completion_value || "").trim().toUpperCase() === "TRUE" ||
              rawCr2Val === true ||
              String(rawCr2Val || "").trim().toUpperCase() === "TRUE"
            );
            if (!isRecon) continue;
            const iso = String(r?.iso_month || "").trim();
            if (/^\d{4}-\d{2}$/.test(iso)) {
              ymSet.add(iso);
              continue;
            }
            const tab = String(r?.month_key || "").trim();
            if (!/^\d{4}$/.test(tab)) continue;
            const yy = parseInt(tab.slice(0, 2), 10);
            const mm = tab.slice(2, 4);
            ymSet.add(`${yy < 50 ? 2000 + yy : 1900 + yy}-${mm}`);
          }
          return Array.from(ymSet).sort();
        } catch {
          return [];
        }
      };
      const reconciledYmsPromise = loadReconciledYms();

      let headerCells = [];
      let contractorRows = [];
      let extraRows = [];
      let keyInfoResp = null;
      let relLookup = null;
      let usedRelReads = false;

      if (useRelReads && sbCtx?.clientId) {
        const [relBundle, kiResult] = await Promise.all([
          preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true }).catch(() => null),
          useRelFinReads
            ? loadRelationalKeyInfoContext(sbCtx).catch(() => null)
            : sheets.spreadsheets.values.batchGet({
                spreadsheetId: sheetIdClean,
                ranges: ["KeyInfo!B15", "KeyInfo!D8", "KeyInfo!B20"],
              }).catch(() => null),
        ]);
        if (kiResult && !kiResult.data && (kiResult.revenueFocus || kiResult.directCostsMode || kiResult.contractorsMethod)) {
          keyInfoResp = {
            data: {
              valueRanges: [
                { values: [[kiResult.revenueFocus || "Revenue"]] },
                { values: [[kiResult.directCostsMode || "Contractors"]] },
                { values: [[kiResult.contractorsMethod || "Notes metadata"]] },
              ],
            },
          };
        } else {
          keyInfoResp = kiResult;
        }
        if (relBundle?.rollups?._outgoingsRollups) {
          usedRelReads = true;
          const outState = reconstructRelationalTabFromBundle(relBundle, "Outgoings");
          headerCells = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 58, notesOnly: false })?.[0]?.values || [];
          contractorRows = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 12, endRow0: 109, startCol0: 0, endCol0: 58, notesOnly: false });
          extraRows = buildRelationalSheetRowData(outState, "Outgoings", { startRow0: 110, endRow0: 249, startCol0: 0, endCol0: 58, notesOnly: false });
          relLookup = relBundle.relLookup;
        }
      }

      if (!usedRelReads) {
        const [gridResp, kiResp, fetchedLookup] = await Promise.all([
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: ["Outgoings!A1:BG1", "Outgoings!A13:BG110", "Outgoings!A111:BG250"],
            includeGridData: true,
            fields: "sheets.data.rowData.values(formattedValue,note,effectiveValue)",
          }),
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: ["KeyInfo!B15", "KeyInfo!D8", "KeyInfo!B20"],
          }).catch(() => null),
          sbCtx?.inputsMode === "relational"
            ? getClientRelationalInputsLookup(sbCtx, { includeEmployees: false, includeOutgoing: true }).catch(() => null)
            : Promise.resolve(null),
        ]);
        keyInfoResp = kiResp;
        relLookup = fetchedLookup;
        const sheetGrids = gridResp.data.sheets?.[0]?.data || [];
        headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
        contractorRows = sheetGrids[1]?.rowData || [];
        extraRows = sheetGrids[2]?.rowData || [];
      }

      const kiRanges = keyInfoResp?.data?.valueRanges || [];
      const revFocus = String(kiRanges[0]?.values?.[0]?.[0] || "Revenue").trim();
      const rawDcMode = String(kiRanges[1]?.values?.[0]?.[0] || "Contractors").trim();
      const directCostsMode = revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
      const contractorsMethod = String(kiRanges[2]?.values?.[0]?.[0] || "Notes metadata").trim() || "Notes metadata";
      const isNotesMode = contractorsMethod.toLowerCase().includes("notes");

      const months = parseOutgoingsMonthHeaders_(headerCells);
      const parseNoteParts = parseOutgoingsNoteParts_;

      const contractors = [];
      for (let r = 0; r < contractorRows.length; r++) {
        const rowCells = contractorRows[r]?.values || [];
        const name = String(rowCells[0]?.formattedValue || "").trim();
        if (!name) continue;
        if (name.toLowerCase() === "contractors" || name.startsWith("Total") || name.startsWith("=")) continue;

        const vatFlag = String(rowCells[1]?.formattedValue || "").trim();
        const invTiming = String(rowCells[2]?.formattedValue || "").trim();
        const payTiming = String(rowCells[3]?.formattedValue || "").trim();
        const deliveryPct = String(rowCells[4]?.formattedValue || "").trim();

        const cells = {};
        for (const month of months) {
          const cellData = rowCells[month.colIndex];
          const note = cellData?.note || "";
          const value = cellData?.formattedValue || "";
          const numericValue =
            typeof cellData?.effectiveValue?.numberValue === "number" && Number.isFinite(cellData.effectiveValue.numberValue)
              ? Math.round(cellData.effectiveValue.numberValue * 100) / 100
              : null;
          const { topNote, blocks } = parseNoteParts(note);
          cells[month.colLetter] = { value, numericValue, note, topNote, blocks };
        }

        const relOut = relLookup?.outgoingsByRow?.get(13 + r) || null;
        contractors.push({
          sheetRow: 13 + r,
          outgoingItemUuid: relOut?.id || null,
          name,
          vatFlag,
          invTiming,
          payTiming,
          deliveryPct,
          ...(relOut?.row_type !== undefined
            ? {
                rowType: relOut.row_type === "header" ? "header" : "item",
                isCategoryHeader: relOut.row_type === "header",
                categoryName: relOut.row_type === "header" ? "" : resolveContractorCategoryName(relOut),
              }
            : {}),
          fyVisibility: extractOutgoingFyVisibility(relOut),
          cells,
        });
      }

      if (usedRelReads && Array.isArray(relLookup?.outgoingItems)) {
        const seenConUuids = new Set(contractors.map((c) => c.outgoingItemUuid).filter(Boolean));
        const entriesByConId = new Map();
        for (const ce of relLookup?.contractorEntries || []) {
          if (!ce?.outgoing_item_id) continue;
          const list = entriesByConId.get(ce.outgoing_item_id) || [];
          list.push(ce);
          entriesByConId.set(ce.outgoing_item_id, list);
        }
        for (const oe of relLookup.outgoingItems) {
          if (String(oe?.section || "").trim().toLowerCase() !== "contractor") continue;
          if (oe?.sheet_row_num !== null && oe?.sheet_row_num !== undefined) continue;
          if (oe?.id && seenConUuids.has(oe.id)) continue;
          const uName = String(oe?.name || "").trim();
          if (!uName || uName.toLowerCase() === "contractors" || uName.startsWith("Total") || uName.startsWith("=")) continue;
          const oeEntries = entriesByConId.get(oe.id) || [];
          const ymAmts = oe?.monthly_ym_amounts && typeof oe.monthly_ym_amounts === "object" ? oe.monthly_ym_amounts : {};
          const uCells = {};
          for (const month of months) {
            const isoYm = String(month.isoMonth || "").trim();
            const rawAmt = isoYm && ymAmts[isoYm] !== undefined ? ymAmts[isoYm] : "";
            const numV = rawAmt !== "" && rawAmt !== null && rawAmt !== undefined ? Number(String(rawAmt).replace(/[£$€,\s]/g, "")) : NaN;
            const numericValue = Number.isFinite(numV) ? Math.round(numV * 100) / 100 : null;
            const mEntries = oeEntries.filter((e) => (isoYm && e.period_ym === isoYm) || e.sheet_col_letter === month.colLetter);
            const blocks = mEntries.map((e) => ({
              appId: e.external_app_id || "UNRECON-GAP",
              amount: Number(e.amount) || 0,
              description: e.description || "",
              recDate: e.received_date || "",
              payDate: e.payment_date || "",
              status: e.status || "pending",
              entryUuid: e.id || null,
            }));
            const topNote = String((isoYm && oe?.field_notes?.[`ym:${isoYm}`]) || oe?.field_notes?.[month.colLetter] || "").trim();
            uCells[month.colLetter] = {
              value: numericValue !== null ? `£${numericValue.toLocaleString("en-GB")}` : "",
              numericValue,
              note: topNote,
              topNote,
              blocks,
            };
          }
          contractors.push({
            sheetRow: null,
            outgoingItemUuid: oe.id || null,
            name: uName,
            vatFlag: String(oe.vat_applicable || "").trim(),
            invTiming: String(oe.invoice_timing || "").trim(),
            payTiming: String(oe.payment_timing || "").trim(),
            deliveryPct: oe.delivery_pct !== null && oe.delivery_pct !== undefined ? String(oe.delivery_pct) : "",
            ...(oe.row_type !== undefined
              ? {
                  rowType: oe.row_type === "header" ? "header" : "item",
                  isCategoryHeader: oe.row_type === "header",
                  categoryName: oe.row_type === "header" ? "" : resolveContractorCategoryName(oe),
                }
              : {}),
            fyVisibility: extractOutgoingFyVisibility(oe),
            cells: uCells,
          });
        }
      }

      const hasExplicitTypes = contractors.some((c) => c.rowType !== undefined);
      const normalizedContractors = hasExplicitTypes
        ? contractors
        : deriveLegacyContractorCategories(contractors);
      const contractorCategories = normalizedContractors
        .filter(isContractorCategoryHeader)
        .map((h) => ({
          outgoingItemUuid: h.outgoingItemUuid || null,
          sheetRow: h.sheetRow ?? null,
          name: h.name,
          fyVisibility: h.fyVisibility || {},
        }));

      const extraOutgoingsRows = [];
      for (let r = 0; r < extraRows.length; r++) {
        const rowCells = extraRows[r]?.values || [];
        const name = String(rowCells[0]?.formattedValue || "").trim();
        if (!name || name.startsWith("Total") || name.startsWith("=")) continue;

        const vatFlag = String(rowCells[1]?.formattedValue || "").trim();
        const invTiming = String(rowCells[2]?.formattedValue || "").trim();
        const payTiming = String(rowCells[3]?.formattedValue || "").trim();
        const deliveryPct = String(rowCells[4]?.formattedValue || "").trim();

        const cells = {};
        let hasAnyNoteOrValue = false;
        for (const month of months) {
          const cellData = rowCells[month.colIndex];
          const note = cellData?.note || "";
          const value = cellData?.formattedValue || "";
          const numericValue =
            typeof cellData?.effectiveValue?.numberValue === "number" && Number.isFinite(cellData.effectiveValue.numberValue)
              ? Math.round(cellData.effectiveValue.numberValue * 100) / 100
              : null;
          if (note || value) hasAnyNoteOrValue = true;
          const { topNote, blocks } = parseNoteParts(note);
          cells[month.colLetter] = { value, numericValue, note, topNote, blocks };
        }

        if (hasAnyNoteOrValue || r === 0) {
          extraOutgoingsRows.push({ sheetRow: 111 + r, name, vatFlag, invTiming, payTiming, deliveryPct, cells });
        }
      }

      // Row 111 is "Making up CoS" formula row; Row 112 is the "Zero" override row
      const row111Values = extraRows[0]?.values || [];
      const row112Values = extraRows[1]?.values || [];
      const cosRawName = String(row111Values[0]?.formattedValue || "").trim();
      const cosPct = String(row112Values[0]?.formattedValue || "").trim();

      const makingUpCosCells = {};
      for (const month of months) {
        const cell111 = row111Values[month.colIndex];
        const cell112 = row112Values[month.colIndex];

        const val111Str = cell111?.formattedValue || "";
        const val111Num = typeof cell111?.effectiveValue?.numberValue === "number"
          ? cell111.effectiveValue.numberValue
          : parseFloat(String(val111Str).replace(/[^0-9.-]/g, "")) || 0;

        const raw112 = String(cell112?.formattedValue || cell112?.effectiveValue?.stringValue || "").trim();
        const isZero = raw112.toUpperCase() === "ZERO";

        makingUpCosCells[month.colLetter] = {
          amount: val111Num,
          formatted: val111Str || (val111Num ? `£${val111Num.toLocaleString("en-GB")}` : "£0"),
          isZero,
          overrideValue: raw112,
          note: cell111?.note || "",
        };
      }

      const makingUpCos = {
        name: cosRawName || "Making up Cos",
        pct: cosPct || "",
        cells: makingUpCosCells,
      };

      const reconciledYms = await reconciledYmsPromise;
      return {
        success: true,
        contractors: normalizedContractors,
        contractorCategories,
        extraOutgoingsRows,
        months,
        reconciledYms,
        directCostsMode,
        contractorsMethod,
        isNotesMode,
        makingUpCos,
        inputsReadMode: usedRelReads ? "relational" : "grid",
      };
    };

    const payload = forceMode
      ? await fetchFreshFn()
      : (
        await resolvePortalCache({
          cacheKey,
          bypassCache: Boolean(bypassCache),
          l1TtlSecs: 120,
          redisTtlSecs: 86400,
          isValidPayload: (c) =>
            c &&
            Array.isArray(c.contractors) &&
            Array.isArray(c.months) &&
            c.months.length > 0 &&
            c.directCostsMode !== undefined &&
            c.contractorsMethod !== undefined &&
            c.makingUpCos !== undefined &&
            (c.contractors.length === 0 ||
              (c.contractors[0]?.deliveryPct !== undefined &&
                Object.values(c.contractors[0]?.cells || {}).every(
                  (cell) => cell && Object.prototype.hasOwnProperty.call(cell, "numericValue")
                ))),
          fetchFreshFn,
        })
      ).data;

    const callerUser = getSessionUser(req);
    let responsePayload = payload;
    if (responsePayload && callerUser && !canViewSalariesAndDividends(callerUser)) {
      const RESTRICTED_OUTGOINGS_RE = /salar|divid|payroll|wages|director|remuneration|net pay|pension|paye|\bnic\b/i;
      const filteredExtra = Array.isArray(responsePayload.extraOutgoingsRows)
        ? responsePayload.extraOutgoingsRows.filter((row) => {
          const sr = Number(row?.sheetRow);
          if ((sr >= 115 && sr <= 124) || (sr >= 230 && sr <= 239)) return false;
          return !RESTRICTED_OUTGOINGS_RE.test(String(row?.name || ""));
        })
        : responsePayload.extraOutgoingsRows;
      responsePayload = {
        ...responsePayload,
        extraOutgoingsRows: filteredExtra,
      };
    }

    return res.status(200).json(responsePayload);
  } catch (err) {
    console.error("❌ get_outgoings error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export function computeOutgoingsDefaultDates_(headerStr, recTimingStr, payTimingStr) {
  const mNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mMatch = String(headerStr || "").trim().match(/([A-Za-z]{3})[\s\-]*(\d{2,4})/);
  if (!mMatch) return { rec: "", pay: "", monthTag: "" };
  const mIdx = mNames.findIndex(m => m.toLowerCase() === mMatch[1].toLowerCase());
  let yr = parseInt(mMatch[2], 10);
  if (yr < 100) yr += 2000;
  if (mIdx === -1 || isNaN(yr)) return { rec: "", pay: "", monthTag: "" };
  const baseDate = new Date(yr, mIdx, 1);
  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(yr, mIdx, 1);
  if (String(recTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(yr, mIdx, 1);
  if (String(payTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  const fmt = (d) => `${d.getDate()}-${mNames[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return {
    rec: fmt(recDate),
    pay: fmt(payDate),
    monthTag: `${mNames[baseDate.getMonth()]}-${String(baseDate.getFullYear()).slice(-2)}`
  };
}

export function sanitizeOutgNotesVal_(val) {
  return typeof val === "string" && /^[\s'’]*[=+\-@]/.test(val)
    ? "'" + val.replace(/^[\s'’]+/, "")
    : String(val || "");
}

export function buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter) {
  if (!cosCell) return null;
  const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
    ? cosCell.effectiveValue.numberValue
    : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
  const existingCosNote = cosCell.note || "";
  const cosEst = computeOutgoingsDefaultDates_(hCellStr, cosInvTiming, cosPayTiming);
  if (Math.abs(cosVal) <= 0.001) {
    return existingCosNote ? "" : null;
  }
  if (existingCosNote.includes("{Amt:")) {
    let updated = existingCosNote.replace(/\{Amt:\s*[^}]*\}/, `{Amt: ${cosVal.toFixed(2)}}`);
    if (cosEst.rec) updated = updated.replace(/\{Rec date:\s*\}/g, `{Rec date: ${cosEst.rec}}`);
    if (cosEst.pay) updated = updated.replace(/\{Pay date:\s*\}/g, `{Pay date: ${cosEst.pay}}`);
    return updated;
  }
  const cosPrefix = cosEst.monthTag ? `PLACE-EXP-${cosEst.monthTag}-Makin-` : `PLACE-EXP-${colLetter}-Makin-`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `{App ID: ${cosPrefix}${rand}}{Amt: ${cosVal.toFixed(2)}}{Status: }{Rec date: ${cosEst.rec}}{Pay date: ${cosEst.pay}}{Description: Placeholder Entry - Making up CoS}`;
}

export async function resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, explicitMasterSheetId) {
  let targetMasterId = explicitMasterSheetId ? (extractSheetIdFromUrl(explicitMasterSheetId) || explicitMasterSheetId) : null;
  if (!targetMasterId) {
    try {
      const { clientsArray } = await getAllClients(sheets);
      const clients = clientsArray || [];
      const found = clients.find(c =>
        (tenantClient && c.clientName && c.clientName.toLowerCase() === tenantClient.toLowerCase()) ||
        extractSheetIdFromUrl(c.clientSheetId) === sheetIdClean ||
        extractSheetIdFromUrl(c.masterSheetId) === sheetIdClean
      );
      if (found?.masterSheetId) {
        targetMasterId = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
      }
    } catch (lookupErr) {
      console.warn("Could not resolve masterSheetId in outgoings note update:", lookupErr.message);
    }
  }
  return targetMasterId;
}

export async function syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData }) {
  const supaCtxPromise = targetMasterId
    ? resolveSupabaseSheetContext({ clientName: tenantClient, spreadsheetId: targetMasterId }).catch(() => null)
    : Promise.resolve(null);

  const clientOutgNotesWrite = sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: sheetIdClean,
    _skipFormulaRecompute: true,
    _deferBackgroundRecompute: true,
    requestBody: {
      valueInputOption: "RAW",
      data: outgNotesData,
    },
  }).catch(() => { });

  const [supaCtx] = await Promise.all([supaCtxPromise, clientOutgNotesWrite]);
  const isNativeMaster = Boolean(
    supaCtx &&
    supaCtx.masterMode === "supabase" &&
    supaCtx.masterComputeMode === "native"
  );

  // In native master mode, OutgNotes is read directly from relational Contractor/Outgoings tables
  // and DirComp is refreshed at the end of the background client formula cascade, so writing a legacy
  // Master OutgNotes grid or kicking off a duplicate full 11-tab comparison run is redundant.
  if (targetMasterId && !isNativeMaster) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: targetMasterId,
      requestBody: {
        valueInputOption: "RAW",
        data: outgNotesData,
      },
    }).catch((e) => console.warn("Failed to write to Master OutgNotes:", e.message));

    const refreshPromise = (supaCtx && supaCtx.masterMode === "supabase")
      ? recomputeClientComparisonsInSupabase(sheets, supaCtx.clientName || tenantClient).catch((e) =>
        console.warn("Background refreshOutgoings call failed:", e.message)
      )
      : Promise.resolve();
    try {
      waitUntil(refreshPromise);
    } catch (_) { }
  }
}

export function cleanNoteBlockField_(val) {
  return String(val == null ? "" : val).replace(/[{}\r\n]/g, " ").trim();
}

function isEditableOutgoingsNoteRow_(r, user, allowMakingUpCos = false) {
  if (allowMakingUpCos && r === 111) return true;
  if (r >= 13 && r <= 110) return true;
  if (r >= 126 && r <= 224) return true;
  if ((r === 118 || r === 119) && canViewSalariesAndDividends(user)) {
    return true;
  }
  return false;
}

export async function handleUpdateOutgoingNote(req, res, sheets) {
  const { clientSheetId, sheetRow, colLetter, blocks, topNote } = req.body;
  const outgoingItemUuid = req.body.outgoingItemUuid || req.body.outgoingItemId || null;
  const periodYm = String(req.body.periodYm || req.body.monthKey || "").trim();
  if (!clientSheetId || (!sheetRow && !outgoingItemUuid) || (!colLetter && !/^\d{4}-\d{2}$/.test(periodYm))) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const hasExplicitRow = sheetRow !== undefined && sheetRow !== null && String(sheetRow).trim() !== "";
  const parsedRow = hasExplicitRow ? parseInt(sheetRow, 10) : NaN;
  const cleanColLetter = String(colLetter || "").trim().toUpperCase();
  if (hasExplicitRow && (isNaN(parsedRow) || parsedRow < 13 || parsedRow > 238)) {
    return res.status(400).json({ success: false, error: "Invalid entry row or column" });
  }
  if (cleanColLetter && !/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter)) {
    return res.status(400).json({ success: false, error: "Invalid entry row or column" });
  }
  if (cleanColLetter) {
    const colIdx0 = colLetterToNum(cleanColLetter) - 1;
    const isMonthlyCol = (colIdx0 >= 6 && colIdx0 <= 17) || (colIdx0 >= 21 && colIdx0 <= 32) || (colIdx0 >= 36 && colIdx0 <= 47);
    if (!isMonthlyCol) {
      return res.status(400).json({ success: false, error: "Invalid monthly column" });
    }
  }
  const sessionUser = getSessionUser(req);
  if (
    !canViewSalariesAndDividends(sessionUser) &&
    Number.isInteger(parsedRow) &&
    ((parsedRow >= 115 && parsedRow <= 123) || (parsedRow >= 230 && parsedRow <= 238))
  ) {
    return res.status(403).json({ success: false, error: "Forbidden: Access to salary and dividend rows is restricted." });
  }
  if (Number.isInteger(parsedRow) && !isEditableOutgoingsNoteRow_(parsedRow, sessionUser, true)) {
    return res.status(400).json({ success: false, error: "Selected row is not editable." });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directOut = await updateOutgoingNoteDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      contractorName: req.body.contractorName || "",
      sheetRow: Number.isInteger(parsedRow) ? parsedRow : null,
      outgoingItemUuid,
      colLetter: cleanColLetter,
      periodYm,
      blocks,
      topNote,
      isAdmin: Boolean(sessionUser?.isAdmin),
      canViewSalaries: canViewSalariesAndDividends(sessionUser),
    });
    if (directOut?.handled) {
      const contractorIdentifier = directOut.contractorName
        ? `"${directOut.contractorName}" (${directOut.cellRef})`
        : directOut.cellRef;
      const noteAssignedAppIds = directOut.assignedAppIds || (blocks || []).map((b) => b?.appId || b?.transactionId).filter(Boolean);
      const noteRemovedAppIds = directOut.removedAppIds || [];
      const bgDirectNoteLog = logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directOut.clientName,
        category: "EXPENSES",
        action: "Outgoing Note Updated",
        summary: `Updated outgoings note for ${contractorIdentifier} (${directOut.blockCount} item${directOut.blockCount !== 1 ? "s" : ""}, Total: £${Number(directOut.cellTotal || 0).toFixed(2)})`,
        details: {
          vendor: directOut.contractorName,
          cellRef: directOut.cellRef,
          sheetRow: directOut.sheetRow,
          colLetter: directOut.colLetter,
          itemCount: directOut.blockCount,
          total: directOut.cellTotal,
          clientName: directOut.clientName,
        },
      }).catch((e) => console.error("PMA log failed:", e));
      try { waitUntil(bgDirectNoteLog); } catch (_) { }

      await Promise.all([
        noteAssignedAppIds.length > 0
          ? resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: directOut.clientName,
            expenseIds: noteAssignedAppIds,
            sessionId: req.body.sessionId || null,
          }).catch(() => { })
          : Promise.resolve(),
        noteRemovedAppIds.length > 0
          ? reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: directOut.clientName,
            clientSheetId: sheetIdClean,
            expenseIds: noteRemovedAppIds,
          }).catch(() => { })
          : Promise.resolve(),
        !directOut.didInvalidateCache
          ? invalidatePmaClientCache(
              sheetIdClean,
              req.body.masterSheetId || directOut.masterSheetId || null,
              ["outgoings", "views", "cash"]
            ).catch(() => { })
          : Promise.resolve(),
      ]);

      req._outgoingNoteDiff = {
        addedBlocks: Array.isArray(req.body?.addedBlocks) ? req.body.addedBlocks : (Array.isArray(directOut.addedBlocks) ? directOut.addedBlocks : []),
        removedBlocks: Array.isArray(req.body?.removedBlocks) ? req.body.removedBlocks : (Array.isArray(directOut.removedBlocks) ? directOut.removedBlocks : []),
        outgoingItemUuid: directOut.outgoingItemUuid || outgoingItemUuid || null,
        clientId: directOut.clientId || "",
      };
      return res.status(200).json({
        success: true,
        ...(sessionUser?.isAdmin ? { cellRef: directOut.cellRef } : {}),
        blockCount: directOut.blockCount,
        cellTotal: directOut.cellTotal,
        ...(directOut.updatedCosCell ? { updatedCosCell: directOut.updatedCosCell } : {}),
      });
    }

    let finalTopNote = typeof topNote === "string" ? topNote.trim() : "";
    let prevLegacyNoteBlocks = [];
    let prevLegacyNoteAppIds = [];
    if (topNote === undefined || blocks !== undefined) {
      try {
        const existingNoteResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}${sheetRow}`],
            includeGridData: true,
            fields: "sheets.data.rowData.values.note",
          })
        );
        const curNote = existingNoteResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "";
        if (topNote === undefined) {
          const firstIdx = curNote.indexOf("{App ID:");
          if (firstIdx !== -1) {
            finalTopNote = curNote.substring(0, firstIdx).trim();
          } else if (!curNote.includes("{")) {
            finalTopNote = curNote.trim();
          }
        }
        if (blocks !== undefined && curNote) {
          prevLegacyNoteBlocks = parseOutgoingsNoteParts_(curNote).blocks || [];
          prevLegacyNoteAppIds = prevLegacyNoteBlocks
            .map((b) => String(b?.appId || "").trim())
            .filter(Boolean);
        }
      } catch (e) { }
    }

    let resolvedBlocks = blocks || [];
    const hasBlankPlaceholderDates = resolvedBlocks.some(b => {
      const idUpper = String(b.appId || "").toUpperCase();
      const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
      return isPl && (!b.recDate || !b.payDate);
    });
    if (hasBlankPlaceholderDates) {
      try {
        const metaResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}1`, `Outgoings!C${sheetRow}:D${sheetRow}`],
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        const hStr = metaResp.data.valueRanges?.[0]?.values?.[0]?.[0] || "";
        const rowTimings = metaResp.data.valueRanges?.[1]?.values?.[0] || [];
        const est = computeOutgoingsDefaultDates_(hStr, rowTimings[0] || "Curr", rowTimings[1] || "Curr");
        if (est.rec || est.pay) {
          resolvedBlocks = resolvedBlocks.map(b => {
            const idUpper = String(b.appId || "").toUpperCase();
            const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
            if (!isPl) return b;
            return {
              ...b,
              recDate: b.recDate || est.rec,
              payDate: b.payDate || est.pay
            };
          });
        }
      } catch (e) { }
    }

    const blockStr = resolvedBlocks.map(b => {
      const safeId = cleanNoteBlockField_(b.appId);
      const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
      const safeStatus = cleanNoteBlockField_(b.status);
      const safeRec = cleanNoteBlockField_(b.recDate ? toSheetDateFormat(b.recDate) : "");
      const safePay = cleanNoteBlockField_(b.payDate ? toSheetDateFormat(b.payDate) : "");
      const safeDesc = cleanNoteBlockField_(b.description);
      return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
    }).join("\n");

    const noteStr = finalTopNote
      ? (finalTopNote + (blockStr ? "\n" + blockStr : ""))
      : blockStr;

    const cellTotal =
      Math.round(resolvedBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

    const cellRef = `Outgoings!${colLetter}${sheetRow}`;
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    if (tenantClient) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    }

    if (blocks !== undefined) {
      if (parsedRow === 111) {
        // Row 111 ("Making up CoS") is a formula row; Row 112 is the manual override row ("ZERO" clears Making up CoS)
        if (resolvedBlocks.length === 0) {
          await sheets.spreadsheets.values.update({
            spreadsheetId: sheetIdClean,
            range: `Outgoings!${colLetter}112`,
            valueInputOption: "USER_ENTERED",
            _deferBackgroundRecompute: true,
            requestBody: { values: [["ZERO"]] },
          });
        }
      } else {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range: cellRef,
          valueInputOption: "USER_ENTERED",
          _deferBackgroundRecompute: true,
          requestBody: { values: [[cellTotal || ""]] },
        });
      }
    }

    const colIndex = colLetterToNum(colLetter) - 1;
    const rowIndex = sheetRow - 1;
    const outgoingsGid = await getSheetGid(sheets, sheetIdClean, "Outgoings");

    let newCosNote = null;
    let updatedCosCell = null;
    if (sheetRow >= 12 && sheetRow <= 110) {
      try {
        const cosCellResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: [`Outgoings!${colLetter}1`, `Outgoings!C111:D111`, `Outgoings!${colLetter}111`],
            includeGridData: true,
            fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
          })
        );
        const gridArr = cosCellResp.data.sheets?.[0]?.data || [];
        const hCellStr = gridArr[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
        const cosTimingsRow = gridArr[1]?.rowData?.[0]?.values || [];
        const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
        const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";
        const cosCell = gridArr[2]?.rowData?.[0]?.values?.[0];
        if (cosCell) {
          const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
            ? cosCell.effectiveValue.numberValue
            : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
          updatedCosCell = {
            amount: cosVal,
            formatted: cosCell.formattedValue || (cosVal ? `£${cosVal.toLocaleString("en-GB")}` : "£0"),
          };
        }
        newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter);
      } catch (cosErr) {
        console.warn("Could not inspect Row 111 Making up CoS:", cosErr.message);
      }
    }

    const noteRequests = [{
      updateCells: {
        range: {
          sheetId: outgoingsGid,
          startRowIndex: rowIndex,
          endRowIndex: rowIndex + 1,
          startColumnIndex: colIndex,
          endColumnIndex: colIndex + 1,
        },
        rows: [{ values: [{ note: noteStr }] }],
        fields: "note",
      },
    }];

    if (newCosNote !== null) {
      noteRequests.push({
        updateCells: {
          range: {
            sheetId: outgoingsGid,
            startRowIndex: 110,
            endRowIndex: 111,
            startColumnIndex: colIndex,
            endColumnIndex: colIndex + 1,
          },
          rows: [{ values: [{ note: newCosNote }] }],
          fields: "note",
        },
      });
    }

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetIdClean,
      _skipFormulaRecompute: true,
      requestBody: { requests: noteRequests },
    });

    console.log(`  ✅ Outgoings note updated: ${cellRef}${newCosNote !== null ? " (and Row 111 Making up CoS)" : ""}`);

    const targetMasterId = await resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, req.body.masterSheetId);

    const outgNotesData = [];
    if (parsedRow >= 13 && parsedRow <= 111) {
      outgNotesData.push({ range: `OutgNotes!${colLetter}${sheetRow}`, values: [[sanitizeOutgNotesVal_(noteStr)]] });
    }
    if (newCosNote !== null) {
      outgNotesData.push({ range: `OutgNotes!${colLetter}111`, values: [[sanitizeOutgNotesVal_(newCosNote)]] });
    }

    if (outgNotesData.length > 0) {
      await syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData });
    }

    let contractor = req.body.contractorName || "";
    if (!contractor && sheetRow) {
      try {
        const vResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Outgoings!A${sheetRow}`,
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        contractor = String(vResp.data.values?.[0]?.[0] || "").trim();
      } catch (e) { }
    }
    const contractorIdentifier = contractor ? `"${contractor}" (${cellRef})` : cellRef;

    const noteAssignedAppIds = (blocks || []).map(b => b?.appId || b?.transactionId).filter(Boolean);
    const noteAssignedLower = new Set(noteAssignedAppIds.map((id) => String(id).trim().toLowerCase()));
    const noteRemovedAppIds = prevLegacyNoteAppIds.filter((id) => !noteAssignedLower.has(id.toLowerCase()));
    const bgNoteTasks = logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Outgoing Note Updated",
      summary: `Updated outgoings note for ${contractorIdentifier} (${(blocks || []).length} item${(blocks || []).length !== 1 ? "s" : ""}, Total: £${cellTotal.toFixed(2)})`,
      details: {
        vendor: contractor,
        cellRef,
        sheetRow,
        colLetter,
        itemCount: (blocks || []).length,
        total: cellTotal,
        clientName: tenantClient
      }
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgNoteTasks); } catch (_) { }

    await Promise.all([
      noteAssignedAppIds.length > 0
        ? resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: noteAssignedAppIds,
          sessionId: req.body.sessionId || null,
        }).catch(() => { })
        : Promise.resolve(),
      noteRemovedAppIds.length > 0
        ? reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          expenseIds: noteRemovedAppIds,
        }).catch(() => { })
        : Promise.resolve(),
      tenantClient
        ? flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { })
        : Promise.resolve(),
      invalidatePmaClientCache(sheetIdClean, targetMasterId || null, ["outgoings", "views", "cash"]).catch(() => { }),
    ]);

    const prevLegacyLower = new Set(prevLegacyNoteAppIds.map((id) => id.toLowerCase()));
    const legacyAddedBlocks = blocks !== undefined
      ? resolvedBlocks.filter((b) => {
        const aid = String(b?.appId || b?.transactionId || "").trim();
        return aid && !prevLegacyLower.has(aid.toLowerCase()) && !isPlaceholderExpense(aid, b?.description || "", b?.status || "");
      })
      : [];
    const legacyRemovedBlocks = blocks !== undefined
      ? prevLegacyNoteBlocks.filter((b) => {
        const aid = String(b?.appId || b?.transactionId || "").trim();
        return aid && !noteAssignedLower.has(aid.toLowerCase()) && !isPlaceholderExpense(aid, b?.description || "", b?.status || "");
      })
      : [];
    req._outgoingNoteDiff = {
      addedBlocks: Array.isArray(req.body?.addedBlocks) ? req.body.addedBlocks : legacyAddedBlocks,
      removedBlocks: Array.isArray(req.body?.removedBlocks) ? req.body.removedBlocks : legacyRemovedBlocks,
      outgoingItemUuid: outgoingItemUuid || null,
      clientId: req.body?.clientId || "",
    };
    return res.status(200).json({
      success: true,
      ...(sessionUser?.isAdmin ? { cellRef } : {}),
      blockCount: (blocks || []).length,
      cellTotal,
      ...(updatedCosCell ? { updatedCosCell } : {}),
    });
  } catch (err) {
    console.error("❌ update_outgoing_note error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleUpdateOutgoingNotesBatch(req, res, sheets) {
  const { clientSheetId, updates = [], clientName, masterSheetId, automationCommanderSheetId } = req.body || {};
  if (!clientSheetId || !Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ success: false, error: "Missing required fields: clientSheetId and updates" });
  }
  if (updates.length > 500) {
    return res.status(400).json({ success: false, error: "Too many updates in batch (maximum 500)." });
  }

  const sessionUser = getSessionUser(req);
  const deduped = new Map();

  for (const item of updates) {
    const outgoingItemUuid = item?.outgoingItemUuid || item?.outgoingItemId || null;
    const periodYm = String(item?.periodYm || item?.monthKey || "").trim();
    const hasExplicitRow = item?.sheetRow !== undefined && item?.sheetRow !== null && String(item.sheetRow).trim() !== "";
    const parsedRow = hasExplicitRow ? parseInt(item.sheetRow, 10) : NaN;
    const cleanColLetter = String(item?.colLetter || "").trim().toUpperCase();
    if ((!hasExplicitRow && !outgoingItemUuid) || (hasExplicitRow && isNaN(parsedRow))) continue;
    if ((!cleanColLetter && !/^\d{4}-\d{2}$/.test(periodYm)) || (cleanColLetter && !/^[E-Z]$|^A[A-Z]$/.test(cleanColLetter))) continue;
    let colIdx0 = null;
    if (cleanColLetter) {
      colIdx0 = colLetterToNum(cleanColLetter) - 1;
      const isMonthlyCol = (colIdx0 >= 6 && colIdx0 <= 17) || (colIdx0 >= 21 && colIdx0 <= 32) || (colIdx0 >= 36 && colIdx0 <= 47);
      if (!isMonthlyCol) continue;
    }

    if (!canViewSalariesAndDividends(sessionUser) && Number.isInteger(parsedRow) && ((parsedRow >= 115 && parsedRow <= 123) || (parsedRow >= 230 && parsedRow <= 238))) {
      return res.status(403).json({ success: false, error: "Forbidden: Access to salary and dividend rows is restricted." });
    }
    if (Number.isInteger(parsedRow) && !isEditableOutgoingsNoteRow_(parsedRow, sessionUser, false)) continue;

    const dedupeKey = `${Number.isInteger(parsedRow) ? parsedRow : outgoingItemUuid}_${cleanColLetter || periodYm}`;
    deduped.set(dedupeKey, {
      sheetRow: Number.isInteger(parsedRow) ? parsedRow : null,
      colLetter: cleanColLetter,
      colIdx0,
      outgoingItemUuid,
      periodYm,
      contractorName: String(item?.contractorName || "").trim(),
      blocks: Array.isArray(item?.blocks) ? item.blocks : [],
      topNote: typeof item?.topNote === "string" ? item.topNote.trim() : "",
    });
  }

  const validUpdates = Array.from(deduped.values());
  if (validUpdates.length === 0) {
    return res.status(200).json({ success: true, updatedCount: 0, updatedCosCells: {} });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directBatchOut = await updateOutgoingNotesBatchDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      validUpdates,
      canViewSalaries: canViewSalariesAndDividends(sessionUser),
    });
    if (directBatchOut?.handled) {
      const bgBatchTasks = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directBatchOut.clientName,
        category: "EXPENSES",
        action: "Outgoing Notes Batch Updated",
        summary: `Batch updated ${directBatchOut.updatedCount} contractor cell${directBatchOut.updatedCount !== 1 ? "s" : ""}`,
        details: {
          updatedCount: directBatchOut.updatedCount,
          clientName: directBatchOut.clientName,
        },
      }).catch((e) => console.error("PMA log failed:", e));
      try { waitUntil(bgBatchTasks); } catch (_) { }

      await Promise.all([
        (directBatchOut.assignedAppIds || []).length > 0
          ? resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: automationCommanderSheetId,
            clientName: directBatchOut.clientName,
            expenseIds: directBatchOut.assignedAppIds,
            sessionId: req.body.sessionId || null,
          }).catch(() => { })
          : Promise.resolve(),
        (directBatchOut.removedAppIds || []).length > 0
          ? reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: automationCommanderSheetId,
            clientName: directBatchOut.clientName,
            clientSheetId: sheetIdClean,
            expenseIds: directBatchOut.removedAppIds,
          }).catch(() => { })
          : Promise.resolve(),
        invalidatePmaClientCache(
          sheetIdClean,
          masterSheetId || directBatchOut.masterSheetId || null,
          ["outgoings", "views", "cash"]
        ).catch(() => { }),
      ]);

      return res.status(200).json({
        success: true,
        updatedCount: directBatchOut.updatedCount,
        updatedCosCells: directBatchOut.updatedCosCells || {},
      });
    }

    // Resolve default placeholder dates in a single read if any block is missing dates
    const needsDateBackfill = validUpdates.some((u) =>
      u.blocks.some((b) => {
        const idUpper = String(b.appId || "").toUpperCase();
        const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
        return isPl && (!b.recDate || !b.payDate);
      })
    );

    let headerRow = [];
    let timingsByRow = new Map();
    if (needsDateBackfill) {
      try {
        const rowNums = validUpdates.map((u) => u.sheetRow);
        const minRow = Math.min(...rowNums);
        const maxRow = Math.max(...rowNums);
        const metaResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: ["Outgoings!A1:BG1", `Outgoings!C${minRow}:D${maxRow}`],
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        headerRow = metaResp.data.valueRanges?.[0]?.values?.[0] || [];
        const timingRows = metaResp.data.valueRanges?.[1]?.values || [];
        for (let r = minRow; r <= maxRow; r++) {
          const vals = timingRows[r - minRow] || [];
          timingsByRow.set(r, { rec: vals[0] || "Curr", pay: vals[1] || "Curr" });
        }
      } catch (e) { }
    }

    const legacyBatchPrevAppIds = [];
    try {
      const noteRanges = validUpdates.filter((u) => u.sheetRow && u.colLetter).map((u) => `Outgoings!${u.colLetter}${u.sheetRow}`);
      if (noteRanges.length > 0) {
        const prevNotesResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges: noteRanges,
            includeGridData: true,
            fields: "sheets.data.rowData.values.note",
          })
        );
        for (const gd of prevNotesResp.data?.sheets?.[0]?.data || []) {
          const curNote = gd?.rowData?.[0]?.values?.[0]?.note || "";
          if (curNote) {
            for (const pb of parseOutgoingsNoteParts_(curNote).blocks || []) {
              const pid = String(pb?.appId || "").trim();
              if (pid) legacyBatchPrevAppIds.push(pid);
            }
          }
        }
      }
    } catch (_) { }

    const outgoingsGid = await getSheetGid(sheets, sheetIdClean, "Outgoings");
    const valuesBatchData = [];
    const noteRequests = [];
    const outgNotesData = [];
    const touchedCosCols = new Set();

    for (const u of validUpdates) {
      let resolvedBlocks = u.blocks;
      if (needsDateBackfill) {
        const hStr = headerRow[u.colIdx0] || "";
        const rowT = timingsByRow.get(u.sheetRow) || { rec: "Curr", pay: "Curr" };
        const est = computeOutgoingsDefaultDates_(hStr, rowT.rec, rowT.pay);
        if (est.rec || est.pay) {
          resolvedBlocks = resolvedBlocks.map((b) => {
            const idUpper = String(b.appId || "").toUpperCase();
            const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
            if (!isPl) return b;
            return {
              ...b,
              recDate: b.recDate || est.rec,
              payDate: b.payDate || est.pay,
            };
          });
        }
      }

      const blockStr = resolvedBlocks.map((b) => {
        const safeId = cleanNoteBlockField_(b.appId);
        const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
        const safeStatus = cleanNoteBlockField_(b.status);
        const safeRec = cleanNoteBlockField_(b.recDate ? toSheetDateFormat(b.recDate) : "");
        const safePay = cleanNoteBlockField_(b.payDate ? toSheetDateFormat(b.payDate) : "");
        const safeDesc = cleanNoteBlockField_(b.description);
        return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
      }).join("\n");

      const noteStr = u.topNote
        ? (u.topNote + (blockStr ? "\n" + blockStr : ""))
        : blockStr;

      const cellTotal =
        Math.round(resolvedBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0) * 100) / 100;

      valuesBatchData.push({
        range: `Outgoings!${u.colLetter}${u.sheetRow}`,
        values: [[cellTotal || ""]],
      });

      noteRequests.push({
        updateCells: {
          range: {
            sheetId: outgoingsGid,
            startRowIndex: u.sheetRow - 1,
            endRowIndex: u.sheetRow,
            startColumnIndex: u.colIdx0,
            endColumnIndex: u.colIdx0 + 1,
          },
          rows: [{ values: [{ note: noteStr }] }],
          fields: "note",
        },
      });

      if (u.sheetRow >= 13 && u.sheetRow <= 111) {
        outgNotesData.push({
          range: `OutgNotes!${u.colLetter}${u.sheetRow}`,
          values: [[sanitizeOutgNotesVal_(noteStr)]],
        });
      }

      if (u.sheetRow >= 12 && u.sheetRow <= 110) {
        touchedCosCols.add(u.colLetter);
      }
    }

    let tenantClient = clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId);
    }

    // 1. Write cell totals first so Row 111 Making up CoS formulas reflect updated totals
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: valuesBatchData,
        },
      })
    );

    // 2. Inspect Row 111 Making up CoS for each affected column in a single batch read
    const updatedCosCells = {};
    if (touchedCosCols.size > 0) {
      try {
        const cosColsArr = Array.from(touchedCosCols);
        const ranges = ["Outgoings!C111:D111"];
        cosColsArr.forEach((col) => {
          ranges.push(`Outgoings!${col}1`, `Outgoings!${col}111`);
        });
        const cosResp = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            ranges,
            includeGridData: true,
            fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
          })
        );
        const gridArr = cosResp.data.sheets?.[0]?.data || [];
        const cosTimingsRow = gridArr[0]?.rowData?.[0]?.values || [];
        const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
        const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";

        cosColsArr.forEach((col, i) => {
          const hCellStr = gridArr[1 + i * 2]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
          const cosCell = gridArr[2 + i * 2]?.rowData?.[0]?.values?.[0];
          if (cosCell) {
            const cosVal = typeof cosCell.effectiveValue?.numberValue === "number"
              ? cosCell.effectiveValue.numberValue
              : parseFloat(String(cosCell.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
            updatedCosCells[col] = {
              amount: cosVal,
              formatted: cosCell.formattedValue || (cosVal ? `£${cosVal.toLocaleString("en-GB")}` : "£0"),
            };
          }
          const newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, col);
          if (newCosNote !== null) {
            const colIdx0 = colLetterToNum(col) - 1;
            noteRequests.push({
              updateCells: {
                range: {
                  sheetId: outgoingsGid,
                  startRowIndex: 110,
                  endRowIndex: 111,
                  startColumnIndex: colIdx0,
                  endColumnIndex: colIdx0 + 1,
                },
                rows: [{ values: [{ note: newCosNote }] }],
                fields: "note",
              },
            });
            outgNotesData.push({
              range: `OutgNotes!${col}111`,
              values: [[sanitizeOutgNotesVal_(newCosNote)]],
            });
          }
        });
      } catch (cosErr) {
        console.warn("Could not batch-inspect Row 111 Making up CoS:", cosErr.message);
      }
    }

    // 3. Apply all cell notes in one batchUpdate
    if (noteRequests.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetIdClean,
          _skipFormulaRecompute: true,
          requestBody: { requests: noteRequests },
        })
      );
    }

    const targetMasterId = await resolveMasterIdForOutgoings_(sheets, sheetIdClean, tenantClient, masterSheetId);
    if (outgNotesData.length > 0) {
      await syncOutgNotesAndTriggerRefresh_(sheets, { sheetIdClean, targetMasterId, tenantClient, outgNotesData });
    }

    const legacyBatchAssignedAppIds = [];
    for (const u of validUpdates) {
      for (const b of u.blocks || []) {
        const id = String(b?.appId || b?.transactionId || "").trim();
        if (id) legacyBatchAssignedAppIds.push(id);
      }
    }
    const assignedBatchLower = new Set(legacyBatchAssignedAppIds.map((id) => id.toLowerCase()));
    const legacyBatchRemovedAppIds = [...new Set(legacyBatchPrevAppIds.filter((id) => !assignedBatchLower.has(id.toLowerCase())))];
    await Promise.all([
      legacyBatchAssignedAppIds.length > 0
        ? resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: legacyBatchAssignedAppIds,
          sessionId: req.body.sessionId || null,
        }).catch(() => { })
        : Promise.resolve(),
      legacyBatchRemovedAppIds.length > 0
        ? reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          expenseIds: legacyBatchRemovedAppIds,
        }).catch(() => { })
        : Promise.resolve(),
    ]);

    const bgTasks = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: tenantClient,
      category: "EXPENSES",
      action: "Outgoing Notes Batch Updated",
      summary: `Batch updated ${validUpdates.length} contractor cell${validUpdates.length !== 1 ? "s" : ""}`,
      details: {
        updatedCount: validUpdates.length,
        clientName: tenantClient,
      },
    }).catch((e) => console.error("PMA log failed:", e));
    try { waitUntil(bgTasks); } catch (_) { }

    if (tenantClient) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    }
    await invalidatePmaClientCache(sheetIdClean, targetMasterId || null, ["outgoings", "views", "cash"]).catch(() => { });

    return res.status(200).json({
      success: true,
      updatedCount: validUpdates.length,
      updatedCosCells,
    });
  } catch (err) {
    console.error("❌ update_outgoing_notes_batch error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
    });
  }
}

export async function handleSetMakingUpCosZero(req, res, sheets) {
  const { clientSheetId, colLetter, zero, clientName, automationCommanderSheetId, updates: rawUpdates } = req.body;
  const hasBatchUpdates = Array.isArray(rawUpdates) && rawUpdates.length > 0;
  const singleMonthKey = String(req.body?.monthKey || req.body?.periodYm || "").trim();
  if (!clientSheetId || (!colLetter && !/^\d{4}-(0[1-9]|1[0-2])$/.test(singleMonthKey) && !hasBatchUpdates)) {
    return res.status(400).json({ success: false, error: "Missing required fields: clientSheetId, periodYm" });
  }
  if (hasBatchUpdates && rawUpdates.length > 60) {
    return res.status(400).json({ success: false, error: "Too many Making up CoS updates in one batch." });
  }

  const validateColOrYm = (rawCl, rawYm) => {
    const cl = String(rawCl || "").trim().toUpperCase();
    const ym = String(rawYm || "").trim();
    const hasValidCol = /^[E-Z]$|^A[A-Z]$/.test(cl);
    const hasValidYm = /^\d{4}-(0[1-9]|1[0-2])$/.test(ym);
    if (!hasValidCol && !hasValidYm) {
      throw Object.assign(new Error("Invalid month reference for Making up CoS."), { statusCode: 400 });
    }
    return { colLetter: hasValidCol ? cl : "", monthKey: hasValidYm ? ym : null };
  };

  const normalizedUpdates = hasBatchUpdates
    ? rawUpdates.map((u) => {
        const parsed = validateColOrYm(u?.colLetter, u?.monthKey || u?.periodYm);
        return {
          colLetter: parsed.colLetter,
          monthKey: parsed.monthKey,
          zero: Boolean(u?.zero),
        };
      })
    : (() => {
        const parsed = validateColOrYm(colLetter, singleMonthKey);
        return [{ colLetter: parsed.colLetter, monthKey: parsed.monthKey, zero: Boolean(zero) }];
      })();
  const cleanColLetter = normalizedUpdates[normalizedUpdates.length - 1].colLetter;
  const lastZero = normalizedUpdates[normalizedUpdates.length - 1].zero;

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }

  try {
    const directCosZero = await setMakingUpCosZeroDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      colLetter: cleanColLetter,
      monthKey: req.body.monthKey || req.body.periodYm || null,
      zero: lastZero,
      updates: normalizedUpdates,
    });
    if (directCosZero?.handled) {
      await invalidatePmaClientCache(sheetIdClean, null, [
        "outgoings",
        "views",
        "performance",
        "dashboard",
        "budget",
        "cash",
      ]).catch(() => { });
      const colsList = normalizedUpdates.map((u) => u.colLetter);
      const isSingle = normalizedUpdates.length === 1;
      const bgZeroLog = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directCosZero.clientName || clientName || "",
        category: "EXPENSES",
        action: lastZero ? "Making up CoS zeroed" : "Making up CoS restored",
        summary: isSingle
          ? (directCosZero.isZero
              ? `Zeroed Making up CoS for ${directCosZero.colLetter} (row 112)`
              : `Restored Making up CoS for ${directCosZero.colLetter} (cleared row 112)`)
          : `Updated Making up CoS overrides for ${colsList.join(", ")} (row 112)`,
        details: isSingle
          ? {
              cellRef: `Outgoings!${directCosZero.colLetter}112`,
              colLetter: directCosZero.colLetter,
              zero: directCosZero.isZero,
              amount: directCosZero.amount,
            }
          : {
              updates: normalizedUpdates.map((u) => ({
                cellRef: `Outgoings!${u.colLetter}112`,
                colLetter: u.colLetter,
                zero: u.zero,
              })),
            },
        user: sessionUser?.email || "Unknown user",
      }).catch(e => console.error("PMA log failed:", e));
      try { waitUntil(bgZeroLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        colLetter: directCosZero.colLetter,
        isZero: directCosZero.isZero,
        overrideValue: directCosZero.overrideValue,
        amount: directCosZero.amount,
        formatted: directCosZero.formatted,
        cells: directCosZero.cells || {},
      });
    }

    const cellRange = `Outgoings!${cleanColLetter}112`;
    const writeValue = zero ? "Zero" : "";

    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: cellRange,
        valueInputOption: "USER_ENTERED",
        _deferBackgroundRecompute: true,
        requestBody: { values: [[writeValue]] },
      })
    );
    const flushClientZero = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));

    // Read back row 111 in that column to get recalculated value (evaluated immediately in Step 1)
    let recalculatedAmount = 0;
    let recalculatedFormatted = "£0";
    try {
      const readResp = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          ranges: [`Outgoings!${cleanColLetter}111`],
          includeGridData: true,
          fields: "sheets.data.rowData.values(effectiveValue,formattedValue)",
        })
      );
      const cell111 = readResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
      if (cell111) {
        recalculatedFormatted = cell111.formattedValue || "";
        recalculatedAmount = typeof cell111.effectiveValue?.numberValue === "number"
          ? cell111.effectiveValue.numberValue
          : parseFloat(String(cell111.formattedValue || "").replace(/[^0-9.-]/g, "")) || 0;
      }
    } catch (e) {
      console.warn("Could not read back recalculated row 111:", e.message);
    }
    if (flushClientZero) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushClientZero).catch(() => { });
    }

    // Invalidate caches
    await invalidatePmaClientCache(sheetIdClean, null, ["outgoings", "views", "cash", "settings", "keyinfo"]).catch(() => { });

    const bgLog = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: clientName || "",
      category: "EXPENSES",
      action: zero ? "Making up CoS zeroed" : "Making up CoS restored",
      summary: zero
        ? `Zeroed Making up CoS for ${cleanColLetter} (row 112)`
        : `Restored Making up CoS for ${cleanColLetter} (cleared row 112)`,
      details: {
        cellRef: cellRange,
        colLetter: cleanColLetter,
        zero: !!zero,
        amount: recalculatedAmount,
      },
      user: sessionUser?.email || "Unknown user",
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgLog); } catch (_) { }

    return res.status(200).json({
      success: true,
      colLetter: cleanColLetter,
      isZero: !!zero,
      overrideValue: writeValue,
      amount: recalculatedAmount,
      formatted: recalculatedFormatted || (recalculatedAmount ? `£${recalculatedAmount.toLocaleString("en-GB")}` : "£0"),
    });
  } catch (err) {
    console.error("❌ set_making_up_cos_zero error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleSetMakingUpCosTarget(req, res, sheets) {
  const { clientSheetId, targetPct, clientName, automationCommanderSheetId } = req.body;
  if (!clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required field: clientSheetId" });
  }

  const cleanNum = Math.min(100, Math.max(0, parseInt(String(targetPct).replace(/[^0-9]/g, ""), 10) || 0));
  const formattedPct = `${cleanNum}%`;

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, sheetIdClean, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }

  try {
    const directCosTarget = await setMakingUpCosTargetDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      targetPct: formattedPct,
    });
    if (directCosTarget?.handled) {
      const effName = directCosTarget.clientName || clientName;
      try {
        const { invalidateClientSettingsOnlyCache } = await import("./clientSettingsService.js");
        if (effName) await invalidateClientSettingsOnlyCache(effName, { includeCrmPreview: false }).catch(() => { });
      } catch { }
      if (redisClient?.isOpen) {
        try {
          if (effName) await redisClient.del(getSettingsRedisKey(effName));
          await redisClient.del(`pulse:client_settings:${sheetIdClean}`);
          const outgoingsCacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
          const cachedRaw = await redisClient.get(outgoingsCacheKey);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            parsed.makingUpCos = directCosTarget.makingUpCos;
            await redisClient.set(outgoingsCacheKey, JSON.stringify(parsed), { EX: 120 });
          } else {
            await redisClient.del(outgoingsCacheKey);
          }
        } catch { }
      }
      memoryCache.del(`pulse:client_settings:${sheetIdClean}`);
      await invalidatePmaClientCache(
        sheetIdClean,
        req.body?.masterSheetId || null,
        ["outgoings", "views", "cash", "settings", "setup", "keyinfo"]
      ).catch(() => { });
      const bgTargetLog = logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: directCosTarget.clientName || clientName || "",
        category: "EXPENSES",
        action: "Making up Cos target updated",
        summary: `Updated Making up Cos target to ${directCosTarget.targetPct} in Outgoings!A112`,
        details: {
          cellRef: "Outgoings!A112",
          targetPct: directCosTarget.targetPct,
        },
        user: sessionUser?.email || "Unknown user",
      }).catch(e => console.error("PMA log failed:", e));
      try { waitUntil(bgTargetLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        targetPct: directCosTarget.targetPct,
        makingUpCos: directCosTarget.makingUpCos,
      });
    }

    // 1. Update Outgoings!A112 in Client Sheet
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: "Outgoings!A112",
        valueInputOption: "USER_ENTERED",
        _deferBackgroundRecompute: true,
        requestBody: { values: [[formattedPct]] },
      })
    );
    const flushClientTarget = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));

    // 2. Invalidate Client Settings cache in Redis so Client Settings immediately reflects the change
    if (redisClient?.isOpen) {
      try {
        if (clientName) {
          const settingsKey = getSettingsRedisKey(clientName);
          await redisClient.del(settingsKey);
        }
        await redisClient.del(`pulse:client_settings:${sheetIdClean}`);
      } catch (e) {
        console.warn("Could not invalidate client settings cache:", e.message);
      }
    }

    // 3. Read back header (months) and row 111 & 112 to get freshly recalculated figures across all months
    const gridResp = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        ranges: ["Outgoings!A1:BG1", "Outgoings!A111:BG112"],
        includeGridData: true,
        fields: "sheets.data.rowData.values(formattedValue,effectiveValue,note)",
      })
    );
    if (flushClientTarget) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushClientTarget).catch(() => { });
    }

    const sheetGrids = gridResp.data.sheets?.[0]?.data || [];
    const headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
    const row111Values = sheetGrids[1]?.rowData?.[0]?.values || [];
    const row112Values = sheetGrids[1]?.rowData?.[1]?.values || [];

    const months = parseOutgoingsMonthHeaders_(headerCells);

    const cosRawName = String(row111Values[0]?.formattedValue || "").trim();
    const cosPct = String(row112Values[0]?.formattedValue || formattedPct).trim();

    const makingUpCosCells = {};
    for (const month of months) {
      const cell111 = row111Values[month.colIndex];
      const cell112 = row112Values[month.colIndex];

      const val111Str = cell111?.formattedValue || "";
      const val111Num = typeof cell111?.effectiveValue?.numberValue === "number"
        ? cell111.effectiveValue.numberValue
        : parseFloat(String(val111Str).replace(/[^0-9.-]/g, "")) || 0;

      const raw112 = String(cell112?.formattedValue || cell112?.effectiveValue?.stringValue || "").trim();
      const isZero = raw112.toUpperCase() === "ZERO";

      makingUpCosCells[month.colLetter] = {
        amount: val111Num,
        formatted: val111Str || (val111Num ? `£${val111Num.toLocaleString("en-GB")}` : "£0"),
        isZero,
        overrideValue: raw112,
        note: cell111?.note || "",
      };
    }

    const makingUpCos = {
      name: cosRawName || "Making up Cos",
      pct: cosPct || formattedPct,
      cells: makingUpCosCells,
    };

    // 4. Update outgoings cache with new makingUpCos
    const outgoingsCacheKey = `pulse:pma:outgoings:${sheetIdClean}`;
    if (redisClient?.isOpen) {
      try {
        const cachedRaw = await redisClient.get(outgoingsCacheKey);
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw);
          parsed.makingUpCos = makingUpCos;
          await redisClient.set(outgoingsCacheKey, JSON.stringify(parsed), { EX: 120 });
        } else {
          await redisClient.del(outgoingsCacheKey);
        }
      } catch (e) { }
    }

    // Invalidate PMA cache for views
    await invalidatePmaClientCache(sheetIdClean, null, ["views"]).catch(() => { });

    // 5. Activity log
    const bgLog = logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: clientName || "",
      category: "EXPENSES",
      action: "Making up Cos target updated",
      summary: `Updated Making up Cos target to ${formattedPct} in Outgoings!A112`,
      details: {
        cellRef: "Outgoings!A112",
        targetPct: formattedPct,
      },
      user: sessionUser?.email || "Unknown user",
    }).catch(e => console.error("PMA log failed:", e));
    try { waitUntil(bgLog); } catch (_) { }

    return res.status(200).json({
      success: true,
      targetPct: formattedPct,
      makingUpCos,
    });
  } catch (err) {
    console.error("❌ set_making_up_cos_target error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleFireOutgoingsPull(req, res, sheets) {
  const { clientSheetId: pullClientSheetId, masterSheetId: pullMasterSheetId, clientName } = req.body;
  if (!pullClientSheetId || !pullMasterSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId or masterSheetId" });
  try {
    const pullClientIdClean = extractSheetIdFromUrl(pullClientSheetId) || pullClientSheetId;
    const pullMasterIdClean = extractSheetIdFromUrl(pullMasterSheetId) || pullMasterSheetId;

    const sessionUser = getSessionUser(req);
    if (sessionUser && !sessionUser.isAdmin) {
      const clientAuth = await verifyUserAuthorizedForSheet(sessionUser, pullClientIdClean, clientName, sheets);
      if (!clientAuth.authorized) {
        return res.status(clientAuth.status || 403).json({ success: false, error: clientAuth.error || "Access denied to this client." });
      }
      const masterAuth = await verifyUserAuthorizedForSheet(sessionUser, pullMasterIdClean, clientAuth.clientName, sheets);
      if (!masterAuth.authorized) {
        return res.status(masterAuth.status || 403).json({ success: false, error: masterAuth.error || "Access denied to this master sheet." });
      }
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: pullMasterIdClean });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      await recomputeClientComparisonsInSupabase(sheets, supaCtx.clientName || clientName);
      return res.status(200).json({ success: true, engine: "supabase" });
    }

    return res.status(404).json({ success: false, error: "Client not found in Supabase master engine." });
  } catch (err) {
    const callerUser = req?._liveSessionUser || getSessionUser(req);
    return res.status(200).json({ success: false, error: formatSafeApiError(err, callerUser, "Failed to refresh outgoings.") });
  }
}
