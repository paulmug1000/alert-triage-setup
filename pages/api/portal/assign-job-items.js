import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  isPulseOnlyUser,
  getCanonicalAcSheetId,
} from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  batchAssignOrUnassignJobItems,
  moveAccountingItemToJob,
} from "../../../services/accountingCatalogService.js";
import {
  handleMoveInvoiceToJob,
  handleMoveExpenseToJob,
} from "../../../services/workspaces.js";
import {
  assertTrustedOrigin,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers.js";
import {
  normalizeEditableClientName,
  normalizeJobClientFieldsForSave,
} from "../../../utils/noClientNameHelpers.js";

export const config = {
  maxDuration: 120,
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Read-only sessions cannot perform modifications.",
    });
  }

  const rl = await checkRateLimit(
    "portal-assign-items",
    sessionUser.email || getTrustedClientIp(req),
    30,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const {
    action = "batch_assign",
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName,
    itemType = "invoice",
    sourceJob = null,
    targetJob = null,
    assignItems = [],
    unassignKeys = [],
    updateJobRevenue = false,
    newJobRevenue,
    updateJobRecharged = false,
    newJobRecharged,
    keepJobRevenue = false,
    unlinkExternalRevenue = false,
    updateClientName = false,
    newClientName = "",
    updateJobName = false,
    newJobName = "",
    targetRowNumber = null,
    updateJobBudget = false,
    newJobBudget,
    keepJobBudget = false,
    updatePeriodDirectCost = false,
    newPeriodDirectCosts,
    retainerPeriodIndex = null,
    retainerRowOffset = null,
    retainerPeriodYm = "",
    retainerPeriodId = null,
    retainerFeeMode = "",
    newPeriodRevenue,
    newRetainerMonthlyFee,
    itemKey = "",
    sourceType = "auto",
    invoice = null,
    expense = null,
    tabName = "confirmed",
    moveAllSiblingTranches = false,
    createNewRow = true,
    targetSlotNum = 1,
    replacePlaceholderSlot = null,
    keepManualPlaceholders = false,
  } = req.body || {};

  if (!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) {
    return res.status(400).json({ success: false, error: "Valid clientId is required" });
  }

  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets: null,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const unwrapped = auth.clientSheetId;
  const verifiedClientName = auth.clientName;
  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  const canAssignAccountingItems = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
    clientId: auth.clientId || reqClientId,
    clientName: verifiedClientName,
  });
  if (!canAssignAccountingItems) {
    if (action === "move_slot" && (itemType === "invoice" || itemType === "directCost")) {
      const itemPayload = itemType === "invoice" ? invoice : expense;
      const isManualPlaceholder =
        itemType === "invoice"
          ? isPlaceholderInvoice(itemPayload?.ref, itemPayload?.status)
          : isPlaceholderExpense(
              itemPayload?.appId,
              itemPayload?.desc || itemPayload?.description,
              itemPayload?.status
            );
      if (!isManualPlaceholder) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Only admins, client managers, or self-serve workspace members can move accounting items.",
        });
      }
    } else {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Only admins, client managers, or self-serve workspace members can assign or move accounting items.",
      });
    }
  }

  if (action !== "batch_assign" && action !== "move" && action !== "move_slot") {
    return res.status(400).json({ success: false, error: "Invalid action. Must be 'batch_assign', 'move', or 'move_slot'." });
  }
  if (itemType !== "invoice" && itemType !== "directCost") {
    return res.status(400).json({ success: false, error: "Invalid itemType. Must be 'invoice' or 'directCost'." });
  }
  if (!targetJob || typeof targetJob !== "object") {
    return res.status(400).json({ success: false, error: "Missing targetJob." });
  }
  if (action === "move_slot" && (!sourceJob || typeof sourceJob !== "object")) {
    return res.status(400).json({ success: false, error: "Missing sourceJob." });
  }
  const normalizedTargetJob = normalizeJobClientFieldsForSave(targetJob);
  const normalizedSourceJob = sourceJob && typeof sourceJob === "object" ? normalizeJobClientFieldsForSave(sourceJob) : sourceJob;
  const normalizedNewClientName = normalizeEditableClientName(newClientName);
  if (req.body && typeof req.body === "object") {
    if (req.body.client !== undefined) req.body.client = normalizeEditableClientName(req.body.client);
    if (req.body.targetJobClient !== undefined) req.body.targetJobClient = normalizeEditableClientName(req.body.targetJobClient);
    if (req.body.sourceJobClient !== undefined) req.body.sourceJobClient = normalizeEditableClientName(req.body.sourceJobClient);
  }
  if (action === "batch_assign") {
    const aLen = Array.isArray(assignItems) ? assignItems.length : 0;
    const uLen = Array.isArray(unassignKeys) ? unassignKeys.length : 0;
    const maxBatch = !isPulseOnlyUser(sessionUser) ? 500 : 100;
    if (aLen + uLen > maxBatch) {
      return res.status(400).json({ success: false, error: `Too many items in a single batch (maximum ${maxBatch}).` });
    }
  }

  const isSysAdmin = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );
  const automationCommanderSheetId = getCanonicalAcSheetId();

  try {
    if (action === "move") {
      const result = await moveAccountingItemToJob({
        sheets,
        clientSheetId: unwrapped,
        clientName: verifiedClientName,
        itemType,
        itemKey,
        sourceType,
        sourceJob: normalizedSourceJob,
        targetJob: normalizedTargetJob,
        updateJobRevenue: Boolean(updateJobRevenue),
        newJobRevenue,
        keepJobRevenue: Boolean(keepJobRevenue),
        unlinkExternalRevenue: Boolean(unlinkExternalRevenue),
        updateJobBudget: Boolean(updateJobBudget),
        newJobBudget,
        keepJobBudget: Boolean(keepJobBudget),
        updatePeriodDirectCost: Boolean(updatePeriodDirectCost),
        newPeriodDirectCosts,
        retainerPeriodIndex,
        retainerRowOffset,
        retainerPeriodYm: String(retainerPeriodYm || ""),
        retainerPeriodId: retainerPeriodId || null,
        retainerFeeMode: String(retainerFeeMode || ""),
        newPeriodRevenue,
        newRetainerMonthlyFee,
        replacePlaceholderSlot: req.body?.replacePlaceholderSlot || null,
        keepManualPlaceholders: Boolean(req.body?.keepManualPlaceholders),
        rememberMapping: Boolean(req.body?.rememberMapping),
        userEmail: sessionUser.email || "Portal User",
        automationCommanderSheetId,
        isSysAdmin,
      });
      return res.status(200).json(result);
    }

    if (action === "move_slot") {
      const itemPayload = itemType === "invoice" ? invoice : expense;
      if (!itemPayload || typeof itemPayload !== "object") {
        return res.status(400).json({ success: false, error: `Missing ${itemType === "invoice" ? "invoice" : "expense"} item details.` });
      }
      let capturedStatus = 200;
      /** @type {any} */
      let capturedBody = null;
      const syntheticRes = {
        status(code) {
          capturedStatus = code;
          return this;
        },
        json(payload) {
          capturedBody = payload;
          return payload;
        },
      };
      const canonicalTab = String(tabName || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
      const syntheticReq = {
        _liveSessionUser: sessionUser,
        body: {
          clientSheetId: unwrapped,
          clientName: verifiedClientName,
          tabName: canonicalTab,
          sourceRowNum: itemPayload.rowNumber || normalizedSourceJob.rowNumber,
          sourceSlotNum: Number(itemPayload.slotNumber || itemPayload.slotNum || 1),
          sourceJobUuid: normalizedSourceJob.jobUuid || null,
          sourceInvoiceUuid: itemType === "invoice" ? (itemPayload.invoiceUuid || null) : null,
          sourceExpenseUuid: itemType === "directCost" ? (itemPayload.expenseUuid || null) : null,
          sourceJobClient: normalizedSourceJob.client || normalizeEditableClientName(req.body?.sourceJobClient),
          sourceJobName: normalizedSourceJob.jobName || "",
          targetRowNum: normalizedTargetJob.rowNumber,
          targetJobLastRow: normalizedTargetJob.lastRowNumber || normalizedTargetJob.rowNumber,
          targetSlotNum: Number(targetSlotNum) || 1,
          createNewRow: Boolean(createNewRow),
          targetJobUuid: normalizedTargetJob.jobUuid || null,
          targetJobClient: normalizedTargetJob.client || normalizeEditableClientName(req.body?.targetJobClient),
          targetJobName: normalizedTargetJob.jobName || "",
          updateTargetRevenue: Boolean(updateJobRevenue),
          newTargetRevenue: newJobRevenue,
          updateTargetBudget: Boolean(updateJobBudget),
          newTargetBudget: newJobBudget,
          updatePeriodDirectCost: Boolean(updatePeriodDirectCost),
          newPeriodDirectCosts,
          retainerPeriodIndex,
          retainerRowOffset,
          retainerPeriodYm: String(retainerPeriodYm || ""),
          retainerPeriodId: retainerPeriodId || null,
          retainerFeeMode: String(retainerFeeMode || ""),
          newPeriodRevenue,
          newRetainerMonthlyFee,
          moveAllSiblingTranches: Boolean(moveAllSiblingTranches),
          rememberMapping: Boolean(req.body?.rememberMapping),
          ...(itemType === "invoice" ? { invoice: itemPayload } : { expense: itemPayload }),
          automationCommanderSheetId,
        },
      };
      if (itemType === "invoice") {
        await handleMoveInvoiceToJob(syntheticReq, syntheticRes, sheets);
      } else {
        await handleMoveExpenseToJob(syntheticReq, syntheticRes, sheets);
      }
      if (!isSysAdmin && capturedBody && typeof capturedBody === "object" && typeof capturedBody.error === "string") {
        capturedBody = { ...capturedBody, error: sanitizeSpreadsheetTerms(capturedBody.error) };
      }
      return res.status(capturedStatus).json(capturedBody || { success: false, error: "Could not move item." });
    }

    const result = await batchAssignOrUnassignJobItems({
      sheets,
      clientSheetId: unwrapped,
      clientName: verifiedClientName,
      itemType,
      targetJob: normalizedTargetJob,
      assignItems: Array.isArray(assignItems) ? assignItems : [],
      unassignKeys: Array.isArray(unassignKeys) ? unassignKeys : [],
      updateJobRevenue: Boolean(updateJobRevenue),
      newJobRevenue,
      updateJobRecharged: Boolean(updateJobRecharged),
      newJobRecharged,
      keepJobRevenue: Boolean(keepJobRevenue),
      unlinkExternalRevenue: Boolean(unlinkExternalRevenue),
      updateClientName: Boolean(updateClientName),
      newClientName: normalizedNewClientName,
      updateJobName: Boolean(updateJobName),
      newJobName: String(newJobName || ""),
      targetRowNumber: targetRowNumber !== null && targetRowNumber !== undefined ? targetRowNumber : null,
      updateJobBudget: Boolean(updateJobBudget),
      newJobBudget,
      keepJobBudget: Boolean(keepJobBudget),
      updatePeriodDirectCost: Boolean(updatePeriodDirectCost),
      newPeriodDirectCosts,
      retainerPeriodIndex,
      retainerRowOffset,
      retainerPeriodYm: String(retainerPeriodYm || ""),
      retainerPeriodId: retainerPeriodId || null,
      retainerFeeMode: String(retainerFeeMode || ""),
      newPeriodRevenue,
      newRetainerMonthlyFee,
      replacePlaceholderSlot: replacePlaceholderSlot && typeof replacePlaceholderSlot === "object" ? replacePlaceholderSlot : null,
      keepManualPlaceholders: Boolean(keepManualPlaceholders),
      userEmail: sessionUser.email || "Portal User",
      automationCommanderSheetId,
      isSysAdmin,
      rememberMapping: Boolean(req.body?.rememberMapping),
    });
    return res.status(200).json(result);
  } catch (err) {
    console.error(`❌ /api/portal/assign-job-items (${action}) error:`, err);
    const status = err?.statusCode || 500;
    const rawMsg = err?.message || "Failed to update job items.";
    return res.status(status).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
