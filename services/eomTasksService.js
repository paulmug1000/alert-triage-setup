import { getSheetsClient, withRetry, extractSheetIdFromUrl, colIndexToLetter } from "./sheetsClient.js";
import { redisClient } from "./redisClient.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  fetchAllPagedRows,
} from "./supabaseClient.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import {
  saveClientCashBankBreakdownMonth,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import { resolveOperatingCashAccounts } from "../utils/cashflowHorizonAndBasisHelper.js";
import {
  normalizeBankAccountKey,
  normalizeBankAccountCoreKey,
  enrichBreakdownAccountsWithConfiguredIds,
} from "../utils/bankAccountMatchHelpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSessionUser } from "./authService.js";
import { isUserAuthorizedForClient, getCanonicalAcSheetId, verifyUserAuthorizedForSheet, resolveAuthorizedApiTenant, isReadOnlySession, canViewSalariesAndDividends } from "./userPermissions.js";
import { loadEomPayableCommissionsSummaryByClient } from "./commissionsService.js";
import { fetchAccountingBankBalancesForMonth } from "./cashOpeningService.js";
import {
  fetchClientBankReconciliationStatus,
  invalidateBankReconStatusCache,
} from "./bankReconciliationStatusService.js";
import { matchesClientName, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import {
  saveCashBatchDirect,
  saveNBToFindMonthlyValuesDirect,
  updatePerformanceInputCellDirect,
  isDirectRelationalWriteEnabled,
  getLiveClientTabGrid_,
} from "./relationalWorkspaceService.js";
import { pullLivePLToSupabaseNative, pushOutgoingsToClientSheetNative } from "./masterSyncEngine.js";
import { loadQuarantinedPLCategoriesForClient } from "./plQuarantineService.js";
import { formatSerialDateIfNumeric } from "./mgmtRepEngine.js";
import {
  _verifiedDefaultTasksSheetIds,
  autoCompleteLinkedEomTask_,
  buildCanonicalCashFyHeaderRow_,
  buildJoinedTemplatesMap_,
  columnIndexToLetter_,
  ensureEomTabs_,
  eomErrorMsg_,
  eomKeyToMonthStr_,
  eomTargetMonthToWorkMonth_,
  eomWorkMonthToTargetMonth_,
  formatSupabaseClientTask_,
  getEomSupabaseState_,
  hasAllFyHeaderMonths_,
  invalidateEomMemoryCache_,
  isDateMatchJs_,
  isEomSupabaseSeededV2_,
  loadAllClientRoutingRows_,
  mergeCanonicalFyHeaderRow_,
  mirrorEomStatusSheetUpdate_,
  mutateEomClientDefinitions_,
  mutateEomClientMonthStatuses_,
  mutateEomGlobalPayload_,
  parseOutgoingsHeaderMonthKey_,
  resolveClientRoutingRow_,
  sanitizeEomTaskListForUser_,
  scheduleBg_,
  scheduleSheetMirrorBg_,
  syncEomTaskStatusToSupabase_,
} from "./eomToolsCore.js";

export async function handleEomGetOverviewBootstrap(req, res, sheets) {
  const { automationCommanderSheetId = "default", monthKey } = req.body || {};
  const now = new Date();
  const effectiveMonthKey = monthKey || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => Boolean(req.isSystemAuthorized || sessionUser?.isAdmin || (sessionUser && isUserAuthorizedForClient(sessionUser, cName)));
  const canSeeCommissionsSummary = Boolean(req.isSystemAuthorized || canViewSalariesAndDividends(sessionUser));
  const targetPayrollMonthKey = eomWorkMonthToTargetMonth_(effectiveMonthKey);
  const rawPayableCommissions = canSeeCommissionsSummary
    ? await loadEomPayableCommissionsSummaryByClient({ monthKey: targetPayrollMonthKey }).catch(() => ({}))
    : {};
  const payableCommissionsByClient = {};
  for (const [cName, info] of Object.entries(rawPayableCommissions || {})) {
    if (canSeeClient(cName)) payableCommissionsByClient[cName] = info;
  }

  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [effectiveMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const templates = (sbState.globalPayload.templates || [])
        .map((t, i) => ({
          templateId: t.templateId,
          name: t.name || "",
          defaultNotes: t.defaultNotes || "",
          linkedFunction: t.linkedFunction || "",
          active: t.active !== false,
          createdAt: t.createdAt || "",
          alertCategories: t.alertCategories || "",
          sortOrder: t.sortOrder !== undefined && t.sortOrder !== "" && t.sortOrder !== null ? Number(t.sortOrder) : 1000000 + i,
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder);

      const defaultTasks = (sbState.globalPayload.defaultTasks || [])
        .map((dt, i) => {
          const tpl = dt.templateId ? templateById[dt.templateId] : null;
          return {
            defaultTaskId: dt.defaultTaskId,
            templateId: dt.templateId || "",
            taskName: dt.taskName || (tpl ? tpl.name : ""),
            name: dt.templateId ? (tpl ? tpl.name : "(template deleted)") : (dt.taskName || ""),
            defaultNotes: dt.defaultNotes !== undefined && dt.defaultNotes !== "" ? dt.defaultNotes : (tpl ? tpl.defaultNotes : ""),
            active: dt.active !== false,
            createdAt: dt.createdAt || "",
            sortOrder: dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : 1000000 + i,
            linkedFunction: dt.linkedFunction || (tpl ? tpl.linkedFunction : ""),
            alertCategories: dt.alertCategories || (tpl ? tpl.alertCategories : ""),
          };
        })
        .sort((a, b) => a.sortOrder - b.sortOrder);

      const excludedClients = (sbState.globalPayload.excludedClients || [])
        .filter((c) => c.clientName && canSeeClient(c.clientName))
        .map((c) => ({
          clientName: c.clientName,
          excluded: Boolean(c.excluded),
          sortOrder: c.sortOrder !== undefined && c.sortOrder !== "" && c.sortOrder !== null ? Number(c.sortOrder) : null,
        }));

      const tasks = [];
      let rawIdx = 0;
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          tasks.push(formatSupabaseClientTask_({ ...t, clientName: t.clientName || cName }, rawIdx, templateById));
          rawIdx++;
        });
      });
      tasks.sort((a, b) => a.sortOrder - b.sortOrder);

      const statusOverrides = [];
      const monthMap = sbState.statusesByMonth?.[effectiveMonthKey] || {};
      Object.entries(monthMap).forEach(([cName, byTask]) => {
        if (!canSeeClient(cName)) return;
        Object.entries(byTask || {}).forEach(([taskId, st]) => {
          statusOverrides.push({
            clientName: cName,
            taskId,
            status: st?.status || "pending",
            notelet: st?.notelet || "",
          });
        });
      });

      const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
      return res.status(200).json({
        success: true,
        monthKey: effectiveMonthKey,
        templates: sanitizeEomTaskListForUser_(templates, isAdminSession),
        tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
        statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
        defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession),
        excludedClients,
        payableCommissionsByClient,
        source: "supabase",
      });
    }

    // Fallback to Sheets
    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tmplR, tasksR, statusR, exclR, defR] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomExcludedClients!A2:C1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
    ]);

    const templates = (tmplR.data.values || [])
      .filter((r) => r[0])
      .map((r, i) => ({
        templateId: r[0],
        name: r[1] || "",
        defaultNotes: r[2] || "",
        linkedFunction: r[3] || "",
        active: r[4] !== "FALSE" && r[4] !== false,
        createdAt: r[5] || "",
        alertCategories: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const templateById = buildJoinedTemplatesMap_(templates);
    const defaultTasks = (defR.data.values || [])
      .filter((r) => r[0])
      .map((r, i) => {
        const template = r[1] ? templateById[r[1]] : null;
        return {
          defaultTaskId: r[0],
          templateId: r[1] || "",
          taskName: r[2] || (template ? template.name : ""),
          name: r[1] ? (template ? template.name : "(template deleted)") : (r[2] || ""),
          defaultNotes: r[3] !== undefined && r[3] !== "" ? r[3] : (template ? template.defaultNotes : ""),
          active: r[4] !== "FALSE" && r[4] !== false,
          createdAt: r[5] || "",
          sortOrder: r[6] !== undefined && r[6] !== "" ? Number(r[6]) : 1000000 + i,
          linkedFunction: r[7] || (template ? template.linkedFunction : ""),
          alertCategories: r[8] || (template ? template.alertCategories : ""),
        };
      })
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const excludedClients = (exclR.data.values || [])
      .filter((r) => r[0] && canSeeClient(r[0]))
      .map((r) => ({
        clientName: r[0],
        excluded: r[1] === "TRUE" || r[1] === true,
        sortOrder: r[2] !== undefined && r[2] !== "" ? Number(r[2]) : null,
      }));

    const tasks = (tasksR.data.values || [])
      .filter((r) => r[0] && canSeeClient(r[1]))
      .map((r, i) => ({
        taskId: r[0],
        clientName: r[1],
        templateId: r[2] || "",
        name: r[2] ? (templateById[r[2]]?.name || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateById[r[2]]?.linkedFunction || "") : "",
        alertCategories: r[2] ? (templateById[r[2]]?.alertCategories || "") : "",
        clientNotes: r[4] || "",
        active: r[5] !== "FALSE" && r[5] !== false,
        createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const statusOverrides = (statusR.data.values || [])
      .filter((r) => r[2] === effectiveMonthKey && canSeeClient(r[0]))
      .map((r) => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    const isAdminSession = Boolean(req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin);
    return res.status(200).json({
      success: true,
      monthKey: effectiveMonthKey,
      templates: sanitizeEomTaskListForUser_(templates, isAdminSession),
      tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
      statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
      defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession),
      excludedClients,
      payableCommissionsByClient,
      source: "sheets",
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetTemplates(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const isAdminSession = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templates = (sbState.globalPayload.templates || [])
        .map((t, i) => ({
          templateId: t.templateId,
          name: t.name || "",
          defaultNotes: t.defaultNotes || "",
          linkedFunction: t.linkedFunction || "",
          active: t.active !== false,
          createdAt: t.createdAt || "",
          alertCategories: t.alertCategories || "",
          sortOrder: t.sortOrder !== undefined && t.sortOrder !== "" && t.sortOrder !== null ? Number(t.sortOrder) : 1000000 + i,
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, templates: sanitizeEomTaskListForUser_(templates, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" }));
    const rows = resp.data.values || [];
    const templates = rows.filter(r => r[0]).map((r, i) => ({
      templateId: r[0], name: r[1] || "", defaultNotes: r[2] || "", linkedFunction: r[3] || "",
      active: r[4] !== "FALSE" && r[4] !== false, createdAt: r[5] || "", alertCategories: r[6] || "",
      sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
    })).sort((a, b) => a.sortOrder - b.sortOrder);
    return res.status(200).json({ success: true, templates: sanitizeEomTaskListForUser_(templates, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetExcludedClients(req, res, sheets) {
  const { automationCommanderSheetId = "default" } = req.body || {};
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    const clients = ((sbState?.globalPayload?.excludedClients) || [])
      .filter((c) => c.clientName && canSeeClient(c.clientName))
      .map((c) => ({
        clientName: c.clientName,
        excluded: Boolean(c.excluded),
        sortOrder: c.sortOrder !== undefined && c.sortOrder !== "" && c.sortOrder !== null ? Number(c.sortOrder) : null,
      }));
    return res.status(200).json({ success: true, clients });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomToggleClientExcluded(req, res, sheets) {
  const { automationCommanderSheetId = "default", clientName: exClientName, excluded } = req.body || {};
  if (!exClientName) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const idx = gp.excludedClients.findIndex((c) => c.clientName === exClientName);
      if (idx === -1) {
        gp.excludedClients.push({ clientName: exClientName, excluded: Boolean(excluded), sortOrder: null });
      } else {
        gp.excludedClients[idx] = { ...gp.excludedClients[idx], excluded: Boolean(excluded) };
      }
      return gp;
    }, sessionUser?.email || "System");

    if (!updatedSb) {
      return res.status(500).json({ success: false, error: "Supabase EoM control plane unavailable." });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderClients(req, res, sheets) {
  const { automationCommanderSheetId = "default", orderedClientNames } = req.body || {};
  if (!Array.isArray(orderedClientNames) || orderedClientNames.length === 0) return res.status(400).json({ success: false, error: "Missing orderedClientNames" });
  const sessionUser = getSessionUser(req);
  try {
    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const idxByClient = {};
      gp.excludedClients.forEach((c, i) => { if (c.clientName) idxByClient[c.clientName] = i; });
      orderedClientNames.forEach((clientName, index) => {
        const sortOrder = (index + 1) * 10;
        if (clientName in idxByClient) {
          const idx = idxByClient[clientName];
          gp.excludedClients[idx] = { ...gp.excludedClients[idx], sortOrder };
        } else {
          gp.excludedClients.push({ clientName, excluded: false, sortOrder });
        }
      });
      return gp;
    }, sessionUser?.email || "System");

    if (!updatedSb) {
      return res.status(500).json({ success: false, error: "Supabase EoM control plane unavailable." });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveTemplate(req, res, sheets) {
  const { automationCommanderSheetId, templateId, name, defaultNotes, linkedFunction, active, alertCategories } = req.body;
  if (!automationCommanderSheetId || !name) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    if (isSupabaseConfigured() && getSupabaseAdmin()) {
      const effectiveId = templateId || `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let notFound = false;
      const nowIso = new Date().toISOString();
      const newSortOrder = Date.now();

      await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
        if (templateId) {
          const idx = gp.templates.findIndex((t) => t.templateId === templateId);
          if (idx === -1) {
            notFound = true;
            return gp;
          }
          gp.templates[idx] = {
            ...gp.templates[idx],
            name,
            defaultNotes: defaultNotes || "",
            linkedFunction: linkedFunction || "",
            active: active !== false,
            alertCategories: alertCategories || "",
          };
        } else {
          gp.templates.push({
            templateId: effectiveId,
            name,
            defaultNotes: defaultNotes || "",
            linkedFunction: linkedFunction || "",
            active: true,
            createdAt: nowIso,
            alertCategories: alertCategories || "",
            sortOrder: newSortOrder,
          });
        }
        return gp;
      }, sessionUser?.email || "System");

      if (notFound) return res.status(404).json({ success: false, error: "Template not found" });

      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomTabs_(sheets, automationCommanderSheetId);
        const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
        const rows = resp.data.values || [];
        if (templateId) {
          const rowIdx = rows.findIndex(r => r[0] === templateId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomTemplates!B${sheetRow}:E${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[name, defaultNotes || "", linkedFunction || "", active !== false]] },
            });
            await sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomTemplates!G${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[alertCategories || ""]] },
            });
          }
        } else {
          await sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A:H", valueInputOption: "RAW",
            requestBody: { values: [[effectiveId, name, defaultNotes || "", linkedFunction || "", true, nowIso, alertCategories || "", newSortOrder]] },
          });
        }
      });

      return res.status(200).json({ success: true, templateId: effectiveId });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
    const rows = resp.data.values || [];

    if (templateId) {
      const rowIdx = rows.findIndex(r => r[0] === templateId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Template not found" });
      const sheetRow = rowIdx + 2;
      await sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomTemplates!B${sheetRow}:E${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[name, defaultNotes || "", linkedFunction || "", active !== false]] },
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomTemplates!G${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[alertCategories || ""]] },
      });
      return res.status(200).json({ success: true, templateId });
    }

    const newId = `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A:H", valueInputOption: "RAW",
      requestBody: { values: [[newId, name, defaultNotes || "", linkedFunction || "", true, new Date().toISOString(), alertCategories || "", Date.now()]] },
    });
    return res.status(200).json({ success: true, templateId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetClientTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName: filterClient } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const tasks = [];
      let rawIdx = 0;
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (filterClient && cName !== filterClient) return;
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          tasks.push(formatSupabaseClientTask_({ ...t, clientName: t.clientName || cName }, rawIdx, templateById));
          rawIdx++;
        });
      });
      tasks.sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" })),
    ]);
    const templateNameById = {};
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateNameById[r[0]] = r[1] || ""; templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const tasks = rows
      .filter(r => !filterClient || r[1] === filterClient)
      .filter(r => canSeeClient(r[1]))
      .map((r, i) => ({
        taskId: r[0], clientName: r[1], templateId: r[2] || "",
        name: r[2] ? (templateNameById[r[2]] || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
        clientNotes: r[4] || "", active: r[5] !== "FALSE" && r[5] !== false, createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);
    return res.status(200).json({ success: true, tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetClientDetail(req, res, sheets) {
  const { automationCommanderSheetId, clientName: detailClient, monthKey: detailMonthKey } = req.body;
  if (!automationCommanderSheetId || !detailClient || !detailMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [detailMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const tasks = (sbState.definitionsByClient[detailClient] || [])
        .map((t, i) => formatSupabaseClientTask_({ ...t, clientName: t.clientName || detailClient }, i, templateById))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const clientMonthMap = sbState.statusesByMonth?.[detailMonthKey]?.[detailClient] || {};
      const statusOverrides = Object.entries(clientMonthMap).map(([taskId, st]) => ({
        clientName: detailClient,
        taskId,
        status: st?.status || "pending",
        notelet: st?.notelet || "",
      }));
      return res.status(200).json({
        success: true,
        tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
        statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
      });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp, statusResp] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }),
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" }),
      sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }),
    ]);
    const templateNameById = {};
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateNameById[r[0]] = r[1] || ""; templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const tasks = rows
      .filter(r => r[1] === detailClient)
      .map((r, i) => ({
        taskId: r[0], clientName: r[1], templateId: r[2] || "",
        name: r[2] ? (templateNameById[r[2]] || "(template deleted)") : (r[3] || ""),
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
        clientNotes: r[4] || "", active: r[5] !== "FALSE" && r[5] !== false, createdAt: r[6] || "",
        sortOrder: r[7] !== undefined && r[7] !== "" ? Number(r[7]) : 1000000 + i,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const statusOverrides = (statusResp.data.values || [])
      .filter(r => r[0] === detailClient && r[2] === detailMonthKey)
      .map(r => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    return res.status(200).json({
      success: true,
      tasks: sanitizeEomTaskListForUser_(tasks, isAdminSession),
      statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveClientTask(req, res, sheets) {
  const { automationCommanderSheetId, taskId, clientName: taskClientName, templateId: taskTemplateId, taskName, clientNotes, active: taskActive } = req.body;
  if (!automationCommanderSheetId || !taskClientName || (!taskTemplateId && !taskName)) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isSysAdmin = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const defRows = (sbState.globalPayload.defaultTasks || []).filter((dt) => dt.defaultTaskId && dt.active !== false);
      const defTplIds = new Set(defRows.filter((dt) => dt.templateId).map((dt) => dt.templateId));
      const defNames = new Set(defRows.map((dt) => (dt.taskName || dt.name || "").trim().toLowerCase()).filter(Boolean));

      if (taskId) {
        let foundOwner = null;
        let foundTask = null;
        for (const [cName, list] of Object.entries(sbState.definitionsByClient || {})) {
          const hit = (list || []).find((t) => t.taskId === taskId);
          if (hit) {
            foundOwner = String(hit.clientName || cName || "").trim();
            foundTask = hit;
            break;
          }
        }
        if (!foundTask) return res.status(404).json({ success: false, error: "Task assignment not found" });
        if (foundOwner && !matchesClientName(foundOwner, taskClientName)) {
          return res.status(403).json({ success: false, error: "Forbidden: Task belongs to a different client." });
        }
        if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && foundOwner && !isUserAuthorizedForClient(sessionUser, foundOwner)) {
          return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client's task." });
        }
        if (!isSysAdmin) {
          const existingTplId = foundTask.templateId || "";
          const existingName = (foundTask.taskName || foundTask.name || "").trim().toLowerCase();
          const isDef = (existingTplId && defTplIds.has(existingTplId)) || (existingName && defNames.has(existingName));
          if (!isDef) {
            return res.status(403).json({ success: false, error: "Forbidden: Only administrators can modify non-default tasks." });
          }
        }

        const ownerKey = foundOwner || taskClientName;
        await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, ownerKey, (list) => {
          return list.map((t) =>
            t.taskId === taskId
              ? {
                ...t,
                clientName: taskClientName,
                templateId: taskTemplateId || "",
                taskName: taskName || "",
                clientNotes: clientNotes || "",
                active: taskActive !== false,
              }
              : t
          );
        }, sessionUser?.email || "System");

        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await ensureEomTabs_(sheets, automationCommanderSheetId);
          const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }));
          const rowIdx = (resp.data.values || []).findIndex(r => r[0] === taskId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await withRetry(() => sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId, range: `EomClientTasks!B${sheetRow}:F${sheetRow}`,
              valueInputOption: "RAW", requestBody: { values: [[taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", taskActive !== false]] },
            }));
          }
        });

        return res.status(200).json({ success: true, taskId });
      }

      if (!isSysAdmin) {
        const isDef = (taskTemplateId && defTplIds.has(taskTemplateId)) ||
          (taskName && defNames.has(taskName.trim().toLowerCase()));
        if (!isDef) {
          return res.status(403).json({ success: false, error: "Forbidden: Only administrators can assign non-default tasks." });
        }
      }

      const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nowIso = new Date().toISOString();
      const newSortOrder = Date.now();
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, taskClientName, (list) => {
        list.push({
          taskId: newId,
          clientName: taskClientName,
          templateId: taskTemplateId || "",
          taskName: taskName || "",
          clientNotes: clientNotes || "",
          active: true,
          createdAt: nowIso,
          sortOrder: newSortOrder,
        });
        return list;
      }, sessionUser?.email || "System");

      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomTabs_(sheets, automationCommanderSheetId);
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A:H", valueInputOption: "RAW",
          requestBody: { values: [[newId, taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", true, nowIso, newSortOrder]] },
        }));
      });

      return res.status(200).json({ success: true, taskId: newId });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" }));
    const rows = resp.data.values || [];

    if (taskId) {
      const rowIdx = rows.findIndex(r => r[0] === taskId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Task assignment not found" });
      const existingOwner = String(rows[rowIdx][1] || "").trim();
      if (existingOwner && !matchesClientName(existingOwner, taskClientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Task belongs to a different client." });
      }
      if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin && existingOwner && !isUserAuthorizedForClient(sessionUser, existingOwner)) {
        return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client's task." });
      }
      if (!isSysAdmin) {
        const existingTplId = rows[rowIdx][2] || "";
        const existingName = (rows[rowIdx][3] || "").trim().toLowerCase();
        const defResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const defRows = (defResp.data.values || []).filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false));
        const defTplIds = new Set(defRows.filter(r => r[1]).map(r => r[1]));
        const defNames = new Set(defRows.map(r => (r[2] || "").trim().toLowerCase()).filter(Boolean));
        const isDef = (existingTplId && defTplIds.has(existingTplId)) ||
          (existingName && defNames.has(existingName));
        if (!isDef) {
          return res.status(403).json({ success: false, error: "Forbidden: Only administrators can modify non-default tasks." });
        }
      }
      const sheetRow = rowIdx + 2;
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomClientTasks!B${sheetRow}:F${sheetRow}`,
        valueInputOption: "RAW", requestBody: { values: [[taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", taskActive !== false]] },
      }));
      return res.status(200).json({ success: true, taskId });
    }

    if (!isSysAdmin) {
      const defResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
      const defRows = (defResp.data.values || []).filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false));
      const defTplIds = new Set(defRows.filter(r => r[1]).map(r => r[1]));
      const defNames = new Set(defRows.map(r => (r[2] || "").trim().toLowerCase()).filter(Boolean));
      const isDef = (taskTemplateId && defTplIds.has(taskTemplateId)) ||
        (taskName && defNames.has(taskName.trim().toLowerCase()));
      if (!isDef) {
        return res.status(403).json({ success: false, error: "Forbidden: Only administrators can assign non-default tasks." });
      }
    }

    const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A:H", valueInputOption: "RAW",
      requestBody: { values: [[newId, taskClientName, taskTemplateId || "", taskName || "", clientNotes || "", true, new Date().toISOString(), Date.now()]] },
    }));
    return res.status(200).json({ success: true, taskId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetMonthStatus(req, res, sheets) {
  const { automationCommanderSheetId, monthKey, clientName: statusClient } = req.body;
  if (!automationCommanderSheetId || !monthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  const isAdminSession = Boolean(req.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
  const canSeeClient = (cName) => Boolean(req.isSystemAuthorized || sessionUser?.isAdmin || (sessionUser && isUserAuthorizedForClient(sessionUser, cName)));
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [monthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const activeTasks = [];
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (statusClient && cName !== statusClient) return;
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          if (t.taskId && t.active !== false) {
            const tpl = t.templateId ? templateById[t.templateId] : null;
            activeTasks.push({
              taskId: t.taskId,
              clientName: cName,
              linkedFunction: t.templateId ? (tpl?.linkedFunction || "") : "",
              alertCategories: t.templateId ? (tpl?.alertCategories || "") : "",
            });
          }
        });
      });

      const statusOverrides = [];
      const monthMap = sbState.statusesByMonth?.[monthKey] || {};
      Object.entries(monthMap).forEach(([cName, byTask]) => {
        if (statusClient && cName !== statusClient) return;
        if (!canSeeClient(cName)) return;
        Object.entries(byTask || {}).forEach(([taskId, st]) => {
          statusOverrides.push({
            clientName: cName,
            taskId,
            status: st?.status || "pending",
            notelet: st?.notelet || "",
          });
        });
      });

      return res.status(200).json({ success: true, monthKey, activeTasks, statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession) });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:G5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:G1000" })),
    ]);
    const templateLinkedFunctionById = {};
    const templateAlertCategoriesById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) { templateLinkedFunctionById[r[0]] = r[3] || ""; templateAlertCategoriesById[r[0]] = r[6] || ""; }
    });

    const activeTasks = (tasksResp.data.values || [])
      .filter(r => r[0] && (r[5] !== "FALSE" && r[5] !== false))
      .filter(r => !statusClient || r[1] === statusClient)
      .filter(r => canSeeClient(r[1]))
      .map(r => ({
        taskId: r[0], clientName: r[1],
        linkedFunction: r[2] ? (templateLinkedFunctionById[r[2]] || "") : "",
        alertCategories: r[2] ? (templateAlertCategoriesById[r[2]] || "") : "",
      }));

    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
    const statusOverrides = (statusResp.data.values || [])
      .filter(r => (!statusClient || r[0] === statusClient) && r[2] === monthKey)
      .filter(r => canSeeClient(r[0]))
      .map(r => ({ clientName: r[0], taskId: r[1], status: r[3] || "pending", notelet: r[5] || "" }));

    return res.status(200).json({ success: true, monthKey, activeTasks, statusOverrides: sanitizeEomTaskListForUser_(statusOverrides, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskStatus(req, res, sheets) {
  const { automationCommanderSheetId, clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, status: uStatus } = req.body;
  if (!automationCommanderSheetId || !uClientName || !uTaskId || !uMonthKey || !uStatus) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const completedAt = uStatus === "done" ? new Date().toISOString() : "";
    const updatedSb = await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, uMonthKey, uClientName, (statuses) => {
      statuses[uTaskId] = {
        ...(statuses[uTaskId] || {}),
        status: uStatus,
        completedAt,
      };
      return statuses;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, uClientName, uTaskId, uMonthKey, uStatus, completedAt);
    } else {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === uClientName && r[1] === uTaskId && r[2] === uMonthKey);
      if (rowIdx === -1) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: [[uClientName, uTaskId, uMonthKey, uStatus, completedAt, ""]] },
        }));
      } else {
        const sheetRow = rowIdx + 2;
        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${sheetRow}:E${sheetRow}`,
          valueInputOption: "RAW", requestBody: { values: [[uStatus, completedAt]] },
        }));
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: uClientName,
      category: "EOM",
      action: "EoM Task Updated",
      summary: `Updated EoM task '${uTaskId}' status to ${uStatus} for ${uClientName} (${uMonthKey})`,
      details: { clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, status: uStatus }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskStatusBatch(req, res, sheets) {
  const { updates } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!updates || !Array.isArray(updates) || !updates.length || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing updates" });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin) {
    for (const u of updates) {
      if (!u || !u.clientName || !isUserAuthorizedForClient(sessionUser, u.clientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Not authorized for one or more clients in batch." });
      }
    }
  }
  try {
    const nowIso = new Date().toISOString();
    const mirrorSheetsBatch = async () => {
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const appends = [];
      const updateRequests = [];

      for (const u of updates) {
        const rowIdx = rows.findIndex(r => r[0] === u.clientName && r[1] === u.taskId && r[2] === u.monthKey);
        const completedAt = u.status === "done" ? nowIso : "";
        if (rowIdx === -1) {
          rows.push([u.clientName, u.taskId, u.monthKey, u.status, completedAt, ""]);
          appends.push([u.clientName, u.taskId, u.monthKey, u.status, completedAt, ""]);
        } else {
          const sheetRow = rowIdx + 2;
          updateRequests.push({
            range: `EomMonthlyStatus!D${sheetRow}:E${sheetRow}`,
            values: [[u.status, completedAt]]
          });
          rows[rowIdx][3] = u.status;
          rows[rowIdx][4] = completedAt;
        }
      }

      if (appends.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: appends },
        }));
      }
      if (updateRequests.length > 0) {
        await withRetry(() => sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: updateRequests },
        }));
      }
    };

    const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    if (sb) {
      const distinctMonths = Array.from(new Set(updates.map(u => u.monthKey).filter(Boolean)));
      const distinctClients = Array.from(new Set(updates.map(u => u.clientName).filter(Boolean)));
      if (!(await isEomSupabaseSeededV2_(sb))) {
        await getEomSupabaseState_(sheets, automationCommanderSheetId, distinctMonths, { bypassCache: true });
      }

      const existingRows = [];
      for (let i = 0; i < distinctClients.length; i += 200) {
        const clientChunk = distinctClients.slice(i, i + 200);
        for (let from = 0; ; from += 1000) {
          const { data: pageRows, error: fetchErr } = await sb
            .from("eom_cycles_and_tasks")
            .select("work_month_key, client_name, tasks_payload")
            .eq("record_type", "client_tasks")
            .in("work_month_key", distinctMonths)
            .in("client_name", clientChunk)
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (fetchErr) throw new Error(fetchErr.message);
          if (!Array.isArray(pageRows) || pageRows.length === 0) break;
          existingRows.push(...pageRows);
          if (pageRows.length < 1000) break;
        }
      }

      const payloadMap = new Map();
      (existingRows || []).forEach((r) => {
        payloadMap.set(`${r.work_month_key}||${r.client_name}`, {
          ...(r.tasks_payload && typeof r.tasks_payload === "object" ? r.tasks_payload : {}),
          statuses: { ...((r.tasks_payload?.statuses && typeof r.tasks_payload.statuses === "object") ? r.tasks_payload.statuses : {}) },
        });
      });

      for (const u of updates) {
        const key = `${u.monthKey}||${u.clientName}`;
        if (!payloadMap.has(key)) payloadMap.set(key, { statuses: {} });
        const payload = payloadMap.get(key);
        const completedAt = u.status === "done" ? nowIso : "";
        payload.statuses[u.taskId] = {
          ...(payload.statuses[u.taskId] || {}),
          status: u.status,
          completedAt,
        };
      }

      const upsertRows = [];
      for (const [key, payload] of payloadMap.entries()) {
        const sepIdx = key.indexOf("||");
        const mk = key.slice(0, sepIdx);
        const cn = key.slice(sepIdx + 2);
        upsertRows.push({
          work_month_key: mk,
          client_name: cn,
          record_type: "client_tasks",
          tasks_payload: payload,
          updated_by: sessionUser?.email || "System",
        });
      }

      if (upsertRows.length > 0) {
        const { error: upsertErr } = await sb
          .from("eom_cycles_and_tasks")
          .upsert(upsertRows, { onConflict: "work_month_key,client_name,record_type" });
        if (upsertErr) throw new Error(upsertErr.message);
      }
      invalidateEomMemoryCache_();
      scheduleSheetMirrorBg_(mirrorSheetsBatch);
      return res.status(200).json({ success: true });
    }

    await mirrorSheetsBatch();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomUpdateTaskNotelet(req, res, sheets) {
  const { automationCommanderSheetId, clientName: uClientName, taskId: uTaskId, monthKey: uMonthKey, notelet } = req.body;
  if (!automationCommanderSheetId || !uClientName || !uTaskId || !uMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:F200000" }));
      const rows = resp.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === uClientName && r[1] === uTaskId && r[2] === uMonthKey);

      if (rowIdx === -1) {
        await withRetry(() => sheets.spreadsheets.values.append({
          spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:F", valueInputOption: "RAW",
          requestBody: { values: [[uClientName, uTaskId, uMonthKey, "pending", "", notelet || ""]] },
        }));
      } else {
        const sheetRow = rowIdx + 2;
        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!F${sheetRow}`,
          valueInputOption: "RAW", requestBody: { values: [[notelet || ""]] },
        }));
      }
    };

    const updatedSb = await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, uMonthKey, uClientName, (statuses) => {
      const existing = statuses[uTaskId] || { status: "pending", completedAt: "" };
      statuses[uTaskId] = {
        ...existing,
        notelet: notelet || "",
      };
      return statuses;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName: rClientName, orderedTaskIds } = req.body;
  if (!automationCommanderSheetId || !rClientName || !Array.isArray(orderedTaskIds) || orderedTaskIds.length === 0) return res.status(400).json({ success: false, error: "Missing required fields" });
  if (orderedTaskIds.length > 200) {
    return res.status(400).json({ success: false, error: "Too many ordered task IDs (max 200)." });
  }
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" });
      const rows = resp.data.values || [];
      const rowIndexByTaskId = {};
      rows.forEach((r, i) => {
        if (r[0] && matchesClientName(r[1], rClientName)) {
          rowIndexByTaskId[r[0]] = i + 2;
        }
      });

      const writes = [];
      orderedTaskIds.forEach((taskId, index) => {
        const sheetRow = rowIndexByTaskId[taskId];
        if (!sheetRow) return;
        writes.push({ range: `EomClientTasks!H${sheetRow}`, values: [[(index + 1) * 10]] });
      });
      if (writes.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: writes },
        });
      }
    };

    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const targetKey = Object.keys(sbState.definitionsByClient || {}).find((k) => matchesClientName(k, rClientName)) || rClientName;
      const orderById = {};
      orderedTaskIds.forEach((taskId, index) => {
        orderById[taskId] = (index + 1) * 10;
      });
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, targetKey, (list) => {
        return list.map((t) => (t.taskId in orderById ? { ...t, sortOrder: orderById[t.taskId] } : t));
      }, sessionUser?.email || "System");
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderTemplates(req, res, sheets) {
  const { automationCommanderSheetId, orderedTemplateIds } = req.body;
  if (!automationCommanderSheetId || !Array.isArray(orderedTemplateIds) || orderedTemplateIds.length === 0) return res.status(400).json({ success: false, error: "Missing orderedTemplateIds" });
  const sessionUser = getSessionUser(req);
  try {
    const mirrorSheets = async () => {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
      const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" });
      const rows = resp.data.values || [];
      const rowIndexByTemplateId = {};
      rows.forEach((r, i) => { if (r[0]) rowIndexByTemplateId[r[0]] = i + 2; });

      const writes = [];
      orderedTemplateIds.forEach((templateId, index) => {
        const sheetRow = rowIndexByTemplateId[templateId];
        if (!sheetRow) return;
        writes.push({ range: `EomTemplates!H${sheetRow}`, values: [[(index + 1) * 10]] });
      });
      if (writes.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: automationCommanderSheetId, requestBody: { valueInputOption: "RAW", data: writes },
        });
      }
    };

    const orderById = {};
    orderedTemplateIds.forEach((id, idx) => { orderById[id] = (idx + 1) * 10; });
    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      gp.templates = gp.templates.map((t) => (t.templateId in orderById ? { ...t, sortOrder: orderById[t.templateId] } : t));
      return gp;
    }, sessionUser?.email || "System");

    if (updatedSb) {
      scheduleSheetMirrorBg_(mirrorSheets);
      return res.status(200).json({ success: true });
    }

    await mirrorSheets();
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomLoadBankAccounts(req, res, sheets) {
  const { automationCommanderSheetId: rawAcId } = req.body || {};
  const automationCommanderSheetId = rawAcId || getCanonicalAcSheetId();
  const sb = getSupabaseAdmin();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!automationCommanderSheetId && !supaControlPlane) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  }
  try {
    if (!supaControlPlane && sheets && automationCommanderSheetId) {
      await ensureEomTabs_(sheets, automationCommanderSheetId);
    }

    const sessionUser = getSessionUser(req);
    const isSysAdmin = Boolean(req?.isSystemAuthorized || (!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")));
    let clients = [];

    if (supaControlPlane && sb) {
      const { data: dbClients } = await sb
        .from("clients")
        .select("client_name, status, metadata, client_sheet_id, client_sheet_url")
        .order("client_name", { ascending: true });
      clients = (dbClients || [])
        .filter((c) => {
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          return c.client_name && st !== "inactive" && st !== "archived" && st !== "suspended";
        })
        .map((c) => ({
          clientName: String(c.client_name).trim(),
          clientSheetUrl: c.client_sheet_url || c.client_sheet_id || "",
          clientMode: "supabase",
          isPureRelational: true,
        }))
        .filter((c) => isSysAdmin || isUserAuthorizedForClient(sessionUser, c.clientName));
    }

    const loadedAt = new Date().toISOString();
    const newRows = [];
    const newMap = {};
    const failedClients = [];

    const supaBankNamesByClient = new Map();
    const supaNames = clients.filter((c) => c.clientMode === "supabase").map((c) => c.clientName);
    if (supaNames.length > 0 && sb) {
      try {
        const { data: tkiRows } = await sb
          .from("tenant_key_info")
          .select("client_name, tracked_bank_accounts, bank_account_details")
          .in("client_name", supaNames);
        for (const row of tkiRows || []) {
          if (!row?.client_name) continue;
          const names = Array.isArray(row.tracked_bank_accounts) && row.tracked_bank_accounts.length > 0
            ? row.tracked_bank_accounts.map((n) => String(n || "").trim()).filter(Boolean)
            : Array.isArray(row.bank_account_details)
              ? row.bank_account_details.map((b) => String(b?.name || "").trim()).filter(Boolean)
              : [];
          supaBankNamesByClient.set(row.client_name, names);
        }
      } catch (kiErr) {
        console.warn("handleEomLoadBankAccounts batch Supabase read warning:", kiErr.message);
      }
    }

    const processClient = async (c) => {
      try {
        let accountNames = [];
        if (supaBankNamesByClient.has(c.clientName)) {
          accountNames = supaBankNamesByClient.get(c.clientName) || [];
        } else if (!c.isPureRelational && sheets && c.clientSheetUrl) {
          const clientSheetId = extractSheetIdFromUrl(c.clientSheetUrl) || String(c.clientSheetUrl).trim();
          const resp = await sheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "KeyInfo!H12:H21" });
          accountNames = (resp.data.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);
        }
        newMap[c.clientName] = accountNames;
        accountNames.forEach(name => newRows.push([c.clientName, name, loadedAt]));
      } catch (clientErr) {
        failedClients.push(c.clientName);
      }
    };

    const CHUNK = 8;
    for (let i = 0; i < clients.length; i += CHUNK) {
      await Promise.all(clients.slice(i, i + CHUNK).map(processClient));
    }

    const mirrorSheets = async () => {
      if (supaControlPlane || !sheets || !automationCommanderSheetId) return;
      const existingResp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomBankAccounts!A2:C50000" });
      const existingRows = existingResp.data.values || [];
      const existingRowCount = existingRows.length;

      const processedNames = new Set(clients.map(c => c.clientName.toLowerCase()));
      const retainedRows = existingRows.filter(r => r[0] && !processedNames.has(String(r[0]).trim().toLowerCase()));
      const combinedRows = [...retainedRows, ...newRows];

      if (existingRowCount > 0) {
        await sheets.spreadsheets.values.clear({
          spreadsheetId: automationCommanderSheetId, range: `EomBankAccounts!A2:C${existingRowCount + 1}`,
        });
      }
      if (combinedRows.length > 0) {
        const acctCols = Math.max(3, ...combinedRows.map((r) => (Array.isArray(r) ? r.length : 1)));
        await sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId,
          range: `EomBankAccounts!A2:${colIndexToLetter(acctCols)}${1 + combinedRows.length}`,
          valueInputOption: "RAW",
          requestBody: { values: combinedRows },
        });
      }
    };

    const updatedSb = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const processedLower = new Set(clients.map((c) => c.clientName.toLowerCase()));
      const nextBankAccounts = {};
      Object.entries(gp.bankAccountsByClient || {}).forEach(([k, v]) => {
        if (!processedLower.has(k.toLowerCase())) nextBankAccounts[k] = v;
      });
      Object.entries(newMap).forEach(([k, v]) => {
        if (v.length > 0) nextBankAccounts[k] = v;
      });
      gp.bankAccountsByClient = nextBankAccounts;
      gp.bankAccountsLoadedAt = loadedAt;
      return gp;
    }, sessionUser?.email || "System");

    if (!supaControlPlane) {
      if (updatedSb) {
        scheduleBg_(mirrorSheets());
      } else {
        await mirrorSheets();
      }
    }

    return res.status(200).json({ success: true, clientsProcessed: clients.length, accountsLoaded: newRows.length, failedClients });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetBankAccounts(req, res, sheets) {
  const rawAcId = req.body?.automationCommanderSheetId;
  const automationCommanderSheetId = rawAcId || getCanonicalAcSheetId();
  const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  if (!automationCommanderSheetId && !supaControlPlane) {
    return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  }
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const accountsByClient = {};
    const accountDetailsByClient = {};
    const currencySymbolByClient = {};
    const isTransfersModeByClient = {};
    const supaClientSet = new Set();
    let liveLoadedAt = "";

    if (sb) {
      try {
        const { data: dbClients } = await sb
          .from("clients")
          .select("client_name, status, metadata")
          .order("client_name", { ascending: true });
        const supaNames = [];
        for (const c of dbClients || []) {
          const cName = String(c?.client_name || "").trim();
          if (!cName) continue;
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          if (st === "inactive" || st === "archived" || st === "suspended") continue;
          if (!canSeeClient(cName)) continue;
          supaClientSet.add(cName.toLowerCase());
          supaNames.push(cName);
        }

        if (supaNames.length > 0) {
          const { data: tkiRows } = await sb
            .from("tenant_key_info")
            .select("client_name, tracked_bank_accounts, bank_account_details, key_info_extra, tax_payment_method, currency_symbol, updated_at")
            .in("client_name", supaNames);
          const normAcc_ = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
          for (const row of tkiRows || []) {
            const cName = String(row?.client_name || "").trim();
            if (!cName || !canSeeClient(cName)) continue;
            const rawDetails = Array.isArray(row.bank_account_details) ? row.bank_account_details : [];
            const rawTaxReserve = Array.isArray(row?.key_info_extra?.trackedTaxReserveAccounts)
              ? row.key_info_extra.trackedTaxReserveAccounts
              : [];
            isTransfersModeByClient[cName] = String(row.tax_payment_method || "Standard")
              .trim()
              .toLowerCase()
              .startsWith("transfer");

            const idByNorm = new Map();
            const idByCore = new Map();
            const roleByNorm = new Map();
            const roleByCore = new Map();
            const registerDetailMeta = (b) => {
              const bName = String(b?.name || "").trim();
              const bId = String(b?.id || b?.accountId || "").trim();
              const bRole = b?.accountRole === "savings" || b?.accountRole === "tax_reserve" ? b.accountRole : "";
              const kNorm = normalizeBankAccountKey(bName);
              const kCore = normalizeBankAccountCoreKey(bName);
              if (bId) {
                if (kNorm && !idByNorm.has(kNorm)) idByNorm.set(kNorm, bId);
                if (kCore && !idByCore.has(kCore)) idByCore.set(kCore, bId);
              }
              if (bRole) {
                if (kNorm && !roleByNorm.has(kNorm)) roleByNorm.set(kNorm, bRole);
                if (kCore && !roleByCore.has(kCore)) roleByCore.set(kCore, bRole);
              }
            };
            for (const b of rawDetails) registerDetailMeta(b);
            let details = [];
            if (rawDetails.length > 0) {
              details = rawDetails
                .map((b) => {
                  const name = String(b?.name || "").trim();
                  const id = String(b?.id || b?.accountId || "").trim();
                  const role = b?.accountRole === "savings" || b?.accountRole === "tax_reserve" ? b.accountRole : "";
                  return { name, id, ...(role ? { accountRole: role } : {}) };
                })
                .filter((b) => b.name);
              const seenDetailNorms = new Set(details.map((d) => normalizeBankAccountKey(d.name)).filter(Boolean));
              const seenDetailCores = new Set(details.map((d) => normalizeBankAccountCoreKey(d.name)).filter(Boolean));
              for (const rawName of Array.isArray(row.tracked_bank_accounts) ? row.tracked_bank_accounts : []) {
                const name = String(rawName || "").trim();
                if (!name) continue;
                const kNorm = normalizeBankAccountKey(name);
                const kCore = normalizeBankAccountCoreKey(name);
                if ((kNorm && seenDetailNorms.has(kNorm)) || (kCore && seenDetailCores.has(kCore))) continue;
                if (kNorm) seenDetailNorms.add(kNorm);
                if (kCore) seenDetailCores.add(kCore);
                const id = idByNorm.get(kNorm) || idByCore.get(kCore) || "";
                const role = roleByNorm.get(kNorm) || roleByCore.get(kCore) || "";
                details.push({ name, id, ...(role ? { accountRole: role } : {}) });
              }
            } else if (Array.isArray(row.tracked_bank_accounts) && row.tracked_bank_accounts.length > 0) {
              details = row.tracked_bank_accounts
                .map((n) => String(n || "").trim())
                .filter(Boolean)
                .map((name) => {
                  const kNorm = normalizeBankAccountKey(name);
                  const kCore = normalizeBankAccountCoreKey(name);
                  const id = idByNorm.get(kNorm) || idByCore.get(kCore) || "";
                  const role = roleByNorm.get(kNorm) || roleByCore.get(kCore) || "";
                  return { name, id, ...(role ? { accountRole: role } : {}) };
                });
            }
            const seenIds = new Set(details.map((d) => String(d.id || "").trim().toLowerCase()).filter(Boolean));
            const seenNames = new Set(details.map((d) => normAcc_(d.name)).filter(Boolean));
            for (const tr of rawTaxReserve) {
              const tName = String(tr?.name || "").trim();
              if (!tName) continue;
              const tId = String(tr?.id || tr?.accountId || "").trim();
              const tIdL = tId.toLowerCase();
              const tNm = normAcc_(tName);
              if ((tIdL && seenIds.has(tIdL)) || (tNm && seenNames.has(tNm))) continue;
              if (tIdL) seenIds.add(tIdL);
              if (tNm) seenNames.add(tNm);
              details.push({ name: tName, id: tId, accountRole: "tax_reserve" });
            }
            currencySymbolByClient[cName] = String(row.currency_symbol || "£").trim() || "£";
            if (details.length > 0) {
              accountsByClient[cName] = details.map((d) => d.name);
              accountDetailsByClient[cName] = details;
            }
            if (row.updated_at && (!liveLoadedAt || String(row.updated_at) > liveLoadedAt)) {
              liveLoadedAt = String(row.updated_at);
            }
          }
        }
      } catch (liveErr) {
        console.warn("handleEomGetBankAccounts live tenant_key_info read warning:", liveErr?.message || liveErr);
      }
    }

    const sbState = sb
      ? await getEomSupabaseState_(sheets, automationCommanderSheetId, []).catch(() => null)
      : null;

    if (sbState) {
      Object.entries(sbState.globalPayload.bankAccountsByClient || {}).forEach(([cName, accts]) => {
        if (!canSeeClient(cName)) return;
        if (supaClientSet.has(String(cName || "").trim().toLowerCase())) return;
        if (Array.isArray(accts) && accts.length > 0) {
          const clean = accts.map((n) => String(n || "").trim()).filter(Boolean);
          if (clean.length > 0) {
            accountsByClient[cName] = clean;
            accountDetailsByClient[cName] = clean.map((name) => ({ name, id: "" }));
          }
        }
      });
    }

    if (sbState || supaControlPlane || supaClientSet.size > 0) {
      return res.status(200).json({
        success: true,
        accountsByClient,
        accountDetailsByClient,
        currencySymbolByClient,
        isTransfersModeByClient,
        loadedAt: liveLoadedAt || sbState?.globalPayload?.bankAccountsLoadedAt || new Date().toISOString(),
      });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomBankAccounts!A2:C50000" }));
    const rows = (resp.data.values || [])
      .filter(r => r[0] && r[1])
      .filter(r => canSeeClient(r[0]));
    let loadedAt = "";
    rows.forEach(r => {
      if (!accountsByClient[r[0]]) accountsByClient[r[0]] = [];
      if (!accountDetailsByClient[r[0]]) accountDetailsByClient[r[0]] = [];
      accountsByClient[r[0]].push(r[1]);
      accountDetailsByClient[r[0]].push({ name: r[1], id: "" });
      if (r[2]) loadedAt = r[2];
    });
    return res.status(200).json({
      success: true,
      accountsByClient,
      accountDetailsByClient,
      currencySymbolByClient,
      isTransfersModeByClient,
      loadedAt,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomGetCashBalanceProgress(req, res, sheets) {
  const { automationCommanderSheetId, monthKey: progressTargetMonthKey } = req.body;
  if (!automationCommanderSheetId || !progressTargetMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const progressWorkMonthKey = eomTargetMonthToWorkMonth_(progressTargetMonthKey);
  const sessionUser = getSessionUser(req);
  const canSeeClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
  try {
    const cleanTargetYm = String(progressTargetMonthKey || "").trim();
    const savedBreakdownsByClient = {};
    const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    if (sb && /^\d{4}-\d{2}$/.test(cleanTargetYm)) {
      const [balRes, adjRes] = await Promise.all([
        fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_cash_bank_balances")
            .select("client_name, period_ym, total_balance, accounts, source, updated_at")
            .eq("period_ym", cleanTargetYm)
            .order("id", { ascending: true })
            .range(from, to)
        ),
        sb
          .from("pulse_cash_adjustments")
          .select("client_name, period_ym, numeric_value, raw_value, updated_at")
          .eq("sheet_row_num", 36)
          .eq("period_ym", cleanTargetYm),
      ]).catch(() => [{ data: [] }, { data: [] }]);

      for (const row of balRes?.data || []) {
        const cName = String(row?.client_name || "").trim();
        if (!cName || !canSeeClient(cName)) continue;
        const cleanAccts = sanitizeBreakdownAccounts(row.accounts);
        savedBreakdownsByClient[cName] = {
          monthKey: cleanTargetYm,
          total:
            row.total_balance !== null && row.total_balance !== undefined && Number.isFinite(Number(row.total_balance))
              ? Number(row.total_balance)
              : null,
          accounts: cleanAccts,
          source: String(row.source || "manual"),
          updatedAt: row.updated_at || null,
          fallbackCellNumericValue: null,
        };
      }
      for (const row of adjRes?.data || []) {
        const cName = String(row?.client_name || "").trim();
        if (!cName || !canSeeClient(cName)) continue;
        const rawNum =
          row.numeric_value !== null && row.numeric_value !== undefined && row.numeric_value !== "" && Number.isFinite(Number(row.numeric_value))
            ? Number(row.numeric_value)
            : null;
        if (rawNum === null) continue;
        if (!savedBreakdownsByClient[cName]) {
          savedBreakdownsByClient[cName] = {
            monthKey: cleanTargetYm,
            total: rawNum,
            accounts: [],
            source: "cash_adjustments",
            updatedAt: row.updated_at || null,
            fallbackCellNumericValue: rawNum,
          };
        } else if (savedBreakdownsByClient[cName].fallbackCellNumericValue === null) {
          savedBreakdownsByClient[cName].fallbackCellNumericValue = rawNum;
        }
      }
    }

    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [progressWorkMonthKey]);
    if (sbState) {
      const cashTemplateIds = new Set(
        (sbState.globalPayload.templates || [])
          .filter((t) => t.templateId && t.linkedFunction === "cash_balance")
          .map((t) => t.templateId)
      );
      const cashTaskIdByClient = {};
      Object.entries(sbState.definitionsByClient || {}).forEach(([cName, cTasks]) => {
        if (!canSeeClient(cName)) return;
        (cTasks || []).forEach((t) => {
          if (t.taskId && cashTemplateIds.has(t.templateId) && t.active !== false) {
            cashTaskIdByClient[cName] = t.taskId;
          }
        });
      });
      const monthMap = sbState.statusesByMonth?.[progressWorkMonthKey] || {};
      const completedClients = Object.keys(cashTaskIdByClient).filter((clientName) => {
        const taskId = cashTaskIdByClient[clientName];
        return monthMap[clientName]?.[taskId]?.status === "done";
      });
      return res.status(200).json({
        success: true,
        completedClients,
        hasLinkedTemplate: cashTemplateIds.size > 0,
        savedBreakdownsByClient,
      });
    }

    await ensureEomTabs_(sheets, automationCommanderSheetId);
    const [templatesR, clientTasksR, statusR] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:F1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A2:E200000" })),
    ]);
    const cashTemplateIds = new Set((templatesR.data.values || []).filter(r => r[0] && r[3] === "cash_balance").map(r => r[0]));
    const cashTaskIdByClient = {};
    (clientTasksR.data.values || []).forEach(r => {
      if (r[0] && cashTemplateIds.has(r[2]) && (r[5] !== "FALSE" && r[5] !== false)) {
        if (canSeeClient(r[1])) {
          cashTaskIdByClient[r[1]] = r[0];
        }
      }
    });
    const statusRows = statusR.data.values || [];
    const completedClients = Object.keys(cashTaskIdByClient).filter(clientName => {
      const taskId = cashTaskIdByClient[clientName];
      return statusRows.some(r => r[0] === clientName && r[1] === taskId && r[2] === progressWorkMonthKey && r[3] === "done");
    });
    return res.status(200).json({
      success: true,
      completedClients,
      hasLinkedTemplate: cashTemplateIds.size > 0,
      savedBreakdownsByClient,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveCashBalance(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId: cashClientSheetId, clientName: cashClientName, monthKey: cashTargetMonthKey, amounts, bankBreakdown } = req.body;
  if (!automationCommanderSheetId || !cashClientSheetId || !cashClientName || !cashTargetMonthKey || !Array.isArray(amounts) || amounts.length === 0) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (amounts.length > 100) {
    return res.status(400).json({ success: false, error: "Too many cash amounts in request (max 100)." });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, cashClientSheetId, cashClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  const numericAmounts = amounts.map(a => parseFloat(a)).filter(a => !isNaN(a) && a !== 0);
  const cleanBreakdown = Array.isArray(bankBreakdown) ? sanitizeBreakdownAccounts(bankBreakdown) : [];
  if (numericAmounts.length === 0 && cleanBreakdown.length === 0) {
    return res.status(400).json({ success: false, error: "No valid, non-zero amounts provided" });
  }
  try {
    const monthLabel = eomKeyToMonthStr_(cashTargetMonthKey);
    const cashCtx = await resolveSupabaseSheetContext({
      clientName: cashClientName,
      spreadsheetId: cashClientSheetId,
    }).catch(() => null);
    const useDirectCash = isDirectRelationalWriteEnabled(cashCtx, "inputs");
    const isPureRelCash = Boolean(
      cashCtx?.clientId &&
      (cashCtx.phase9CalcMode === "pure_relational" || cashCtx.gridStorageRetired)
    );
    const tkiForCash = cashCtx?.clientId
      ? await loadTenantKeyInfo(cashCtx.clientId).catch(() => null)
      : null;
    const isTransfersMode = String(tkiForCash?.tax_payment_method || "Standard")
      .trim()
      .toLowerCase()
      .startsWith("transfer");
    const configuredBanksForSave = [
      ...(Array.isArray(tkiForCash?.bank_account_details) ? tkiForCash.bank_account_details : []),
      ...(Array.isArray(tkiForCash?.key_info_extra?.trackedTaxReserveAccounts)
        ? tkiForCash.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
        : []),
    ];

    let headers = [];
    let colAValues = [];
    if (useDirectCash) {
      if (!isPureRelCash) {
        const cashBp = await getLiveClientTabGrid_(cashCtx, "Cash").catch(() => null);
        const grid = cashBp?.data?.values_grid;
        if (Array.isArray(grid) && grid.length > 0) {
          headers = grid[0] || [];
          colAValues = grid.map((r) => [r?.[0]]);
        }
      }
      const hasAllHeaderMonths =
        headers.length >= 37 &&
        headers.slice(1, 37).every((h) => String(h ?? "").trim() !== "");
      const actualRowIdx = colAValues.findIndex(
        (r) => String(r?.[0] || "").trim().toLowerCase() === "actual closing balance"
      );
      if ((!hasAllHeaderMonths || actualRowIdx === -1) && isPureRelCash) {
        const tki = tkiForCash;
        if (!hasAllHeaderMonths) {
          const canonicalHeaders = buildCanonicalCashFyHeaderRow_(tki);
          if (canonicalHeaders.length > 0) {
            const mergedHeaders = Array.isArray(headers) ? [...headers] : [];
            while (mergedHeaders.length < canonicalHeaders.length) mergedHeaders.push("");
            for (let c = 1; c <= 36; c++) {
              if (String(mergedHeaders[c] ?? "").trim() === "" && canonicalHeaders[c]) {
                mergedHeaders[c] = canonicalHeaders[c];
              }
            }
            headers = mergedHeaders;
          }
        }
        if (actualRowIdx === -1) {
          while (colAValues.length < 40) colAValues.push([""]);
          colAValues[35] = ["Actual closing balance"];
        }
      }
    }
    if ((!headers.length || !colAValues.length) && !isPureRelCash) {
      const sheetsApi = sheets || (await getSheetsClient());
      const [headerResp, colAResp] = await Promise.all([
        sheetsApi.spreadsheets.values.get({ spreadsheetId: cashClientSheetId, range: "Cash!1:1" }),
        sheetsApi.spreadsheets.values.get({ spreadsheetId: cashClientSheetId, range: "Cash!A1:A200" }),
      ]);
      headers = headerResp.data.values?.[0] || [];
      colAValues = colAResp.data.values || [];
    }

    let targetColIdx0 = -1;
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] && isDateMatchJs_(headers[i], monthLabel)) { targetColIdx0 = i; break; }
    }
    const isOutOfWindowPureRelCash =
      targetColIdx0 === -1 && isPureRelCash && useDirectCash && /^\d{4}-\d{2}$/.test(String(cashTargetMonthKey || "").trim());
    if (targetColIdx0 === -1 && !isOutOfWindowPureRelCash) {
      return res.status(400).json({ success: false, error: `Could not find period ${monthLabel} in Cashflow.` });
    }
    const targetRowIdx = colAValues.findIndex(r => String(r[0] || "").trim().toLowerCase() === "actual closing balance");
    if (targetRowIdx === -1) return res.status(400).json({ success: false, error: `Could not find the "Actual closing balance" line in Cashflow.` });
    const targetColLetter = targetColIdx0 >= 0 ? columnIndexToLetter_(targetColIdx0 + 1) : "";
    const targetRow = targetRowIdx + 1;

    /** @type {string | number} */
    let formula = "";
    let breakdownToPersist = enrichBreakdownAccountsWithConfiguredIds(
      cleanBreakdown,
      configuredBanksForSave
    );
    let breakdownTotal = 0;
    if (breakdownToPersist.length > 0) {
      const splitRes = resolveOperatingCashAccounts(breakdownToPersist, {
        isTransfersMode,
        configuredBankAccounts: configuredBanksForSave,
      });
      breakdownToPersist = enrichBreakdownAccountsWithConfiguredIds(
        splitRes.allAccounts,
        configuredBanksForSave
      );
      breakdownTotal = isTransfersMode ? splitRes.operatingTotal : splitRes.fullTotal;
      formula = buildRow36FormulaFromAccounts(breakdownToPersist, {
        excludeTaxReserve: isTransfersMode,
      });
    } else {
      /** @type {string | number} */
      formula = "=" + numericAmounts.map((n, idx) => (idx === 0 ? String(n) : (n < 0 ? `-${Math.abs(n)}` : `+${n}`))).join("").replace(/^\+/, "");
    }

    let directRes = { handled: false };
    if (useDirectCash) {
      directRes = await saveCashBatchDirect({
        clientName: cashClientName,
        clientSheetId: cashClientSheetId,
        updates: [{
          sheetRow: targetRow,
          colIdx: targetColIdx0 >= 0 ? targetColIdx0 : null,
          colLetter: targetColLetter || null,
          periodYm: String(cashTargetMonthKey || "").trim(),
          value: formula,
        }],
        isAdmin: true,
        preserveBankBreakdown: true,
      });
    }

    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.update({
        spreadsheetId: cashClientSheetId, range: `Cash!${targetColLetter}${targetRow}`,
        valueInputOption: "USER_ENTERED", requestBody: { values: [[formula]] },
      });
    }

    if (breakdownToPersist.length > 0 && /^\d{4}-\d{2}$/.test(String(cashTargetMonthKey || "").trim())) {
      await saveClientCashBankBreakdownMonth({
        clientName: cashClientName,
        monthKey: String(cashTargetMonthKey).trim(),
        accounts: breakdownToPersist,
        total: breakdownTotal,
        source: "eom_cash_balance",
        basis: "manual",
        updatedBy: sessionUser?.email || "System",
      }).catch((err) => console.warn("Failed to persist EoM bank breakdown:", err.message));
    }

    invalidateBankReconStatusCache(cashClientName, String(cashTargetMonthKey || "").trim());

    if (!directRes?.handled) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, cashCtx?.clientName || cashClientName).catch(() => { });
    }
    await invalidatePmaClientCache(
      cashClientSheetId,
      cashCtx?.masterSheetId || req.body?.masterSheetId || null,
      ["cash", "views", "dashboard", "vat"]
    ).catch(() => { });

    const cashWorkMonthKey = eomTargetMonthToWorkMonth_(cashTargetMonthKey);
    const completedTaskId = await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, cashClientName, "cash_balance", cashWorkMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: cashClientName,
      category: "EOM",
      action: "Cash Balance Saved",
      summary: `Saved cash balance formula ${formula} on Cash!${targetColLetter}${targetRow} for ${cashClientName}`,
      details: { clientName: cashClientName, formula, targetCol: targetColLetter, targetRow }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      ...(isAdmin ? { formula, targetCol: targetColLetter, targetRow } : {}),
      completedTaskId: typeof completedTaskId === "string" ? completedTaskId : null
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomAutofetchCashBalances(req, res, sheets) {
  const { monthKey: rawMonthKey, clients = [], forceRefresh = false } = req.body || {};
  const cleanMonthKey = String(rawMonthKey || "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    return res.status(400).json({ success: false, error: "Invalid monthKey. Expected YYYY-MM." });
  }
  if (!Array.isArray(clients) || clients.length === 0) {
    return res.status(400).json({ success: false, error: "clients array is required." });
  }
  if (clients.length > 60) {
    return res.status(400).json({ success: false, error: "Too many clients in request (max 60)." });
  }

  const sessionUser = getSessionUser(req);
  if (!sessionUser || isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Active operator session required." });
  }

  const queue = clients.slice();
  const results = new Array(queue.length);
  let nextIdx = 0;
  const workerCount = Math.min(4, queue.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < queue.length) {
        const curIdx = nextIdx++;
        const item = queue[curIdx] || {};
        const cId = String(item.clientId || item.pulseClientId || "").trim();
        const cName = String(item.clientName || "").trim();
        const masterSheetId = String(item.masterSheetId || "").trim();
        const clientSheetId = String(item.clientSheetId || "").trim();

        if (!cName && !cId) {
          results[curIdx] = {
            clientId: "",
            clientName: "",
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            statementTotal: 0,
            ledgerTotal: 0,
            unreconciledTotal: 0,
            suggestedTotal: 0,
            note: "Missing clientName.",
          };
          continue;
        }

        if (!sessionUser.isAdmin && cName && !isUserAuthorizedForClient(sessionUser, cName)) {
          results[curIdx] = {
            clientId: cId,
            clientName: cName,
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            statementTotal: 0,
            ledgerTotal: 0,
            unreconciledTotal: 0,
            suggestedTotal: 0,
            note: "Not authorized for client.",
          };
          continue;
        }

        if (cId || clientSheetId || masterSheetId || !cName) {
          const auth = await resolveAuthorizedApiTenant(sessionUser, {
            clientId: cId,
            clientSheetId,
            masterSheetId,
            clientName: cName,
            sheets,
          });
          if (!auth.authorized) {
            results[curIdx] = {
              clientId: cId,
              clientName: cName,
              monthKey: cleanMonthKey,
              accountingTool: "None",
              status: "error",
              reconStatus: "error",
              accounts: [],
              statementTotal: 0,
              ledgerTotal: 0,
              unreconciledTotal: 0,
              suggestedTotal: 0,
              note: "Forbidden workspace binding.",
            };
            continue;
          }
        }

        try {
          const fetched = await fetchAccountingBankBalancesForMonth({
            clientId: cId,
            clientName: cName,
            masterSheetId,
            monthKey: cleanMonthKey,
            forceRefresh: Boolean(forceRefresh),
          });
          const out = fetched && typeof fetched === "object" ? { ...fetched } : fetched;
          if (!sessionUser.isAdmin && out && typeof out === "object") {
            if (typeof out.note === "string") out.note = sanitizeSpreadsheetTerms(out.note);
            if (typeof out.statusSummary === "string") out.statusSummary = sanitizeSpreadsheetTerms(out.statusSummary);
            if (Array.isArray(out.warnings)) {
              out.warnings = out.warnings.map((w) => (typeof w === "string" ? sanitizeSpreadsheetTerms(w) : w));
            }
          }
          results[curIdx] = out;
        } catch (err) {
          results[curIdx] = {
            clientId: cId,
            clientName: cName,
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            statementTotal: 0,
            ledgerTotal: 0,
            unreconciledTotal: 0,
            suggestedTotal: 0,
            note: sessionUser.isAdmin ? (err?.message || "Auto-fetch failed") : sanitizeSpreadsheetTerms(err?.message || "Auto-fetch failed"),
          };
        }
      }
    })
  );

  const summary = {
    total: results.length,
    reconciled: results.filter((r) => (r?.reconStatus || r?.status) === "reconciled").length,
    ledgerClean: results.filter((r) => (r?.reconStatus || r?.status) === "ledger_clean").length,
    unreconciled: results.filter((r) => (r?.reconStatus || r?.status) === "unreconciled").length,
    noIntegration: results.filter((r) => (r?.reconStatus || r?.status) === "no_integration").length,
    errors: results.filter((r) => (r?.reconStatus || r?.status) === "error").length,
  };

  return res.status(200).json({ success: true, monthKey: cleanMonthKey, results, summary });
}

export async function handleEomGetBankReconStatus(req, res, sheets) {
  const body = req.body || {};
  const cleanMonthKey = String(body.monthKey || "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    return res.status(400).json({ success: false, error: "Invalid monthKey. Expected YYYY-MM." });
  }

  let queue = Array.isArray(body.clients) ? body.clients.slice() : [];
  if (queue.length === 0 && (body.clientName || body.clientId)) {
    queue = [{
      clientId: body.clientId || "",
      clientName: body.clientName || "",
      masterSheetId: body.masterSheetId || "",
      clientSheetId: body.clientSheetId || "",
    }];
  }
  if (queue.length === 0) {
    return res.status(400).json({ success: false, error: "clients array or clientName is required." });
  }
  if (queue.length > 60) {
    return res.status(400).json({ success: false, error: "Too many clients in request (max 60)." });
  }

  const sessionUser = getSessionUser(req);
  if (!sessionUser || isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Active operator session required." });
  }

  const forceRefresh = Boolean(body.forceRefresh);
  const results = new Array(queue.length);
  let nextIdx = 0;
  const workerCount = Math.min(4, queue.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < queue.length) {
        const curIdx = nextIdx++;
        const item = queue[curIdx] || {};
        const cId = String(item.clientId || item.pulseClientId || "").trim();
        const cName = String(item.clientName || "").trim();
        const masterSheetId = String(item.masterSheetId || "").trim();
        const clientSheetId = String(item.clientSheetId || "").trim();

        if (!cName && !cId) {
          results[curIdx] = {
            clientId: "",
            clientName: "",
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            unreconciledCount: 0,
            unreconciledAbsTotal: 0,
            unreconciledItems: [],
            note: "Missing clientName.",
          };
          continue;
        }

        if (!sessionUser.isAdmin && cName && !isUserAuthorizedForClient(sessionUser, cName)) {
          results[curIdx] = {
            clientId: cId,
            clientName: cName,
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            unreconciledCount: 0,
            unreconciledAbsTotal: 0,
            unreconciledItems: [],
            note: "Not authorized for client.",
          };
          continue;
        }

        if (cId || clientSheetId || masterSheetId || !cName) {
          const auth = await resolveAuthorizedApiTenant(sessionUser, {
            clientId: cId,
            clientSheetId,
            masterSheetId,
            clientName: cName,
            sheets,
          });
          if (!auth.authorized) {
            results[curIdx] = {
              clientId: cId,
              clientName: cName,
              monthKey: cleanMonthKey,
              accountingTool: "None",
              status: "error",
              reconStatus: "error",
              accounts: [],
              unreconciledCount: 0,
              unreconciledAbsTotal: 0,
              unreconciledItems: [],
              note: "Forbidden workspace binding.",
            };
            continue;
          }
        }

        try {
          const resItem = await fetchClientBankReconciliationStatus({
            clientId: cId,
            clientName: cName,
            masterSheetId,
            monthKey: cleanMonthKey,
            forceRefresh,
          });
          const out = resItem && typeof resItem === "object" ? { ...resItem } : resItem;
          if (!sessionUser.isAdmin && out && typeof out === "object") {
            if (typeof out.note === "string") out.note = sanitizeSpreadsheetTerms(out.note);
            if (typeof out.statusSummary === "string") out.statusSummary = sanitizeSpreadsheetTerms(out.statusSummary);
            if (Array.isArray(out.warnings)) {
              out.warnings = out.warnings.map((w) => (typeof w === "string" ? sanitizeSpreadsheetTerms(w) : w));
            }
          }
          results[curIdx] = out;
        } catch (err) {
          results[curIdx] = {
            clientId: cId,
            clientName: cName,
            monthKey: cleanMonthKey,
            accountingTool: "None",
            status: "error",
            reconStatus: "error",
            accounts: [],
            unreconciledCount: 0,
            unreconciledAbsTotal: 0,
            unreconciledItems: [],
            note: sessionUser.isAdmin ? (err?.message || "Reconciliation check failed") : sanitizeSpreadsheetTerms(err?.message || "Reconciliation check failed"),
          };
        }
      }
    })
  );

  const summary = {
    total: results.length,
    reconciled: results.filter((r) => (r?.reconStatus || r?.status) === "reconciled").length,
    ledgerClean: results.filter((r) => (r?.reconStatus || r?.status) === "ledger_clean").length,
    unreconciled: results.filter((r) => (r?.reconStatus || r?.status) === "unreconciled").length,
    noIntegration: results.filter((r) => (r?.reconStatus || r?.status) === "no_integration").length,
    errors: results.filter((r) => (r?.reconStatus || r?.status) === "error").length,
  };

  return res.status(200).json({ success: true, monthKey: cleanMonthKey, results, summary });
}

export async function handleEomCreateDashboardBackup(req, res, sheets) {
  const { clientSheetId, clientName: backupClientName, workMonthKey: backupWorkMonthKey } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!automationCommanderSheetId || !clientSheetId || !backupClientName || !backupWorkMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, backupClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Access denied to this client." });
    }
  }
  try {
    const clientCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId, clientName: backupClientName }).catch(() => null);
    const { createClientSnapshot } = await import("./supabaseBackupService.js");
    const snap = await createClientSnapshot({
      clientName: clientCtx?.clientName || backupClientName,
      triggerType: "manual",
      label: `EOM backup (${backupWorkMonthKey})`,
      createdBy: sessionUser?.email || "EOM",
    });
    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, backupClientName, "create_backup", backupWorkMonthKey);
    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: backupClientName,
      category: "EOM",
      action: "Dashboard Backup Created",
      summary: `Created workspace backup snapshot for ${backupClientName}`,
      details: { clientName: backupClientName, cloudSnapshot: true, snapshotId: snap?.id || null }
    }).catch(e => console.error("PMA log failed:", e));
    return res.status(200).json({ success: true, cloudSnapshot: true, snapshotId: snap?.id || null });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomMarkMonthActual(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId: perfClientSheetId, clientName: perfClientName, workMonthKey: perfWorkMonthKey } = req.body;
  if (!automationCommanderSheetId || !perfClientSheetId || !perfClientName || !perfWorkMonthKey) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, perfClientSheetId, perfClientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  try {
    const targetMonthKey = eomWorkMonthToTargetMonth_(perfWorkMonthKey);
    const monthLabel = eomKeyToMonthStr_(targetMonthKey);
    const perfCtx = await resolveSupabaseSheetContext({
      clientName: perfClientName,
      spreadsheetId: perfClientSheetId,
    }).catch(() => null);
    const useDirectPerf = isDirectRelationalWriteEnabled(perfCtx, "inputs");
    const isPureRelPerf = Boolean(
      perfCtx?.clientId &&
      (perfCtx.phase9CalcMode === "pure_relational" || perfCtx.gridStorageRetired)
    );

    let headers = [];
    if (useDirectPerf) {
      if (!isPureRelPerf) {
        const perfBp = await getLiveClientTabGrid_(perfCtx, "Performance").catch(() => null);
        if (Array.isArray(perfBp?.data?.values_grid?.[0]) && perfBp.data.values_grid[0].length > 0) {
          headers = perfBp.data.values_grid[0];
        }
      }
      if (!hasAllFyHeaderMonths_(headers) && isPureRelPerf) {
        const tki = await loadTenantKeyInfo(perfCtx.clientId).catch(() => null);
        headers = mergeCanonicalFyHeaderRow_(headers, tki);
      }
    }
    if (!headers.length && !isPureRelPerf) {
      const sheetsApi = sheets || (await getSheetsClient());
      const headerResp = await sheetsApi.spreadsheets.values.get({ spreadsheetId: perfClientSheetId, range: "Performance!1:1" });
      headers = headerResp.data.values?.[0] || [];
    }

    let targetColIdx0 = -1;
    for (let i = 0; i < headers.length; i++) {
      if (headers[i] && isDateMatchJs_(headers[i], monthLabel)) { targetColIdx0 = i; break; }
    }
    const isOutOfWindowPureRelPerf =
      targetColIdx0 === -1 && isPureRelPerf && useDirectPerf && /^\d{4}-\d{2}$/.test(String(targetMonthKey || "").trim());
    if (targetColIdx0 === -1 && !isOutOfWindowPureRelPerf) {
      return res.status(400).json({ success: false, error: `Could not find period ${monthLabel} in Performance.` });
    }
    const targetColLetter = targetColIdx0 >= 0 ? columnIndexToLetter_(targetColIdx0 + 1) : "";

    const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
    const confirmFormulaOverride = Boolean(req.body?.confirmFormulaOverride);

    let directRes = { handled: false };
    if (useDirectPerf) {
      directRes = await updatePerformanceInputCellDirect({
        clientSheetId: perfClientSheetId,
        clientName: perfClientName,
        rowNum: 2,
        colIdx: targetColIdx0 >= 0 ? targetColIdx0 : null,
        fieldKey: "forecast_actual",
        periodYm: String(targetMonthKey || "").trim(),
        value: "Actual",
        confirmFormulaOverride,
        isSysAdmin,
      });
    }
    if (directRes?.requiresFormulaOverride) {
      return res.status(directRes.statusCode || 409).json(directRes);
    }
    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.update({
        spreadsheetId: perfClientSheetId, range: `Performance!${targetColLetter}2`,
        valueInputOption: "USER_ENTERED", requestBody: { values: [["Actual"]] },
      });
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheetsApi, perfCtx?.clientName || perfClientName).catch(() => { });
    }

    await invalidatePmaClientCache(perfClientSheetId, perfCtx?.masterSheetId || null, ["views", "dashboard", "jobs"]).catch(() => { });

    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, perfClientName, "mark_actual", perfWorkMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: perfClientName,
      category: "EOM",
      action: "Month Marked Actual",
      summary: `Marked month ${monthLabel} as Actual on Performance tab for ${perfClientName}`,
      details: { clientName: perfClientName, month: monthLabel, col: targetColLetter }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      monthLabel,
      ...(isAdmin ? { targetCol: targetColLetter } : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export function findNbToFindColIndex_(headers, monthKey) {
  if (!Array.isArray(headers) || !monthKey) return -1;
  const [targetYear, targetMonth] = monthKey.split("-").map(Number);
  const monthLabel = eomKeyToMonthStr_(monthKey);

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    if (!h) continue;
    if (isDateMatchJs_(h, monthLabel)) return i;

    const str = String(h).trim();
    const dMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (dMatch) {
      let m = parseInt(dMatch[2], 10);
      let y = parseInt(dMatch[3], 10);
      if (y < 100) y += 2000;
      if (y === targetYear && m === targetMonth) return i;
    }

    const num = Number(h);
    if (!isNaN(num) && num > 30000 && num < 60000) {
      const d = new Date(Math.round((num - 25569) * 86400 * 1000));
      if (d.getUTCFullYear() === targetYear && (d.getUTCMonth() + 1) === targetMonth) {
        return i;
      }
    }
  }
  return -1;
}

export async function handleEomMarkNbExclude(req, res, sheets) {
  const { automationCommanderSheetId, clientSheetId, clientName, workMonthKey, mode } = req.body;
  if (!automationCommanderSheetId || !clientSheetId || !clientName || !workMonthKey) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  if (sessionUser) {
    const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden: Not authorized for this client." });
    }
  }
  try {
    const targetMonthKey = eomWorkMonthToTargetMonth_(workMonthKey);
    const targetMonthLabel = eomKeyToMonthStr_(targetMonthKey);
    const currentMonthKey = workMonthKey;
    const currentMonthLabel = eomKeyToMonthStr_(currentMonthKey);

    const nbCtx = await resolveSupabaseSheetContext({
      clientName,
      spreadsheetId: clientSheetId,
    }).catch(() => null);
    const useDirectNb = isDirectRelationalWriteEnabled(nbCtx, "inputs");
    const isPureRelNb = Boolean(
      nbCtx?.clientId &&
      (nbCtx.phase9CalcMode === "pure_relational" || nbCtx.gridStorageRetired)
    );

    let headers = [];
    if (useDirectNb) {
      if (!isPureRelNb) {
        const nbBp = await getLiveClientTabGrid_(nbCtx, "NBtoFind").catch(() => null);
        if (Array.isArray(nbBp?.data?.values_grid?.[0]) && nbBp.data.values_grid[0].length > 0) {
          headers = nbBp.data.values_grid[0];
        }
      }
      if (!hasAllFyHeaderMonths_(headers) && isPureRelNb) {
        const tki = await loadTenantKeyInfo(nbCtx.clientId).catch(() => null);
        headers = mergeCanonicalFyHeaderRow_(headers, tki);
      }
    }
    if (!headers.length && !isPureRelNb) {
      const sheetsApi = sheets || (await getSheetsClient());
      const headerResp = await sheetsApi.spreadsheets.values.get({
        spreadsheetId: clientSheetId,
        range: "NBtoFind!1:1",
        valueRenderOption: "FORMATTED_VALUE"
      });
      headers = headerResp.data.values?.[0] || [];
    }
    if (!headers.length) {
      return res.status(400).json({ success: false, error: "Could not read new business target headers." });
    }

    const targetColIdx0 = findNbToFindColIndex_(headers, targetMonthKey);
    const isOutOfWindowPureRelNb =
      targetColIdx0 === -1 && isPureRelNb && useDirectNb && /^\d{4}-\d{2}$/.test(String(targetMonthKey || "").trim());
    if (targetColIdx0 === -1 && !isOutOfWindowPureRelNb) {
      return res.status(400).json({
        success: false,
        error: `Could not find a column for target month (${targetMonthLabel}).`
      });
    }

    const updates = [];
    const targetMonthlyKeyOrLetter = /^\d{4}-\d{2}$/.test(String(targetMonthKey || "").trim())
      ? String(targetMonthKey).trim()
      : columnIndexToLetter_(targetColIdx0 + 1);
    const targetColLetter = targetColIdx0 >= 0 ? columnIndexToLetter_(targetColIdx0 + 1) : "";
    const directMonthlyValues = { [targetMonthlyKeyOrLetter]: "No" };
    const directMonthlyLetters = targetColLetter ? { [targetColLetter]: "No" } : {};
    const markedMonths = [];
    if (targetColLetter) {
      updates.push({
        range: `NBtoFind!${targetColLetter}25`,
        values: [["No"]]
      });
    }
    markedMonths.push(targetMonthLabel);

    const shouldMarkBoth = mode === "both" || mode === "both_months";
    if (shouldMarkBoth) {
      const currentColIdx0 = findNbToFindColIndex_(headers, currentMonthKey);
      const isOutOfWindowCurrNb =
        currentColIdx0 === -1 && isPureRelNb && useDirectNb && /^\d{4}-\d{2}$/.test(String(currentMonthKey || "").trim());
      if (currentColIdx0 === -1 && !isOutOfWindowCurrNb) {
        return res.status(400).json({
          success: false,
          error: `Could not find a column for current month (${currentMonthLabel}).`
        });
      }
      const currentColLetter = currentColIdx0 >= 0 ? columnIndexToLetter_(currentColIdx0 + 1) : "";
      const currentMonthlyKeyOrLetter = /^\d{4}-\d{2}$/.test(String(currentMonthKey || "").trim())
        ? String(currentMonthKey).trim()
        : currentColLetter;
      if (currentColLetter) {
        updates.push({
          range: `NBtoFind!${currentColLetter}25`,
          values: [["No"]]
        });
      }
      directMonthlyValues[currentMonthlyKeyOrLetter] = "No";
      if (currentColLetter) directMonthlyLetters[currentColLetter] = "No";
      markedMonths.push(currentMonthLabel);
    }

    let directRes = { handled: false };
    if (useDirectNb) {
      directRes = await saveNBToFindMonthlyValuesDirect({
        clientName,
        clientSheetId,
        sheetRow: 25,
        monthlyValues: directMonthlyValues,
        cellNotes: undefined,
      });
      if (directRes?.handled && Number(directRes.updated || 0) === 0) {
        directRes = await saveNBToFindMonthlyValuesDirect({
          clientName,
          clientSheetId,
          sheetRow: 25,
          monthlyValues: directMonthlyLetters,
          cellNotes: undefined,
        });
      }
    }
    if (!directRes?.handled) {
      const sheetsApi = sheets || (await getSheetsClient());
      await sheetsApi.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updates
        }
      });
      const flushName = clientName || (await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId }).catch(() => null))?.clientName || "";
      if (flushName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheetsApi, flushName).catch(() => { });
      }
    }

    // Invalidate NBtoFind cache so the UI reflects the change immediately
    const cleanNbClientId = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const cacheKey = `pma_nbtofind_${cleanNbClientId}`;
    try {
      memoryCache?.del?.(cacheKey);
      if (redisClient?.isOpen) await redisClient.del(cacheKey);
    } catch (e) {
      console.warn("NBtoFind cache invalidate error:", e?.message);
    }
    await invalidatePmaClientCache(cleanNbClientId, null, ["nbtofind", "views", "dashboard"]).catch(() => { });

    await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, "mark_nb_exclude", workMonthKey);

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName,
      category: "EOM",
      action: "Exclude NB to Find Marked",
      summary: `Marked NB to find as 'No' for ${markedMonths.join(" and ")} in row 25 on NBtoFind tab for ${clientName}`,
      details: { clientName, markedMonths, ranges: updates.map(u => u.range) }
    }).catch(e => console.error("PMA log failed:", e));

    const isAdmin = Boolean(getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      clientName,
      markedMonths,
      ...(isAdmin ? { ranges: updates.map(u => u.range) } : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export const EOM_SEED_DATA = {
  "templates": [
    {
      "name": "Check and sort invoice discrepancies (InvComp)",
      "clients": {
        "Thrive": "Check and sort invoice discrepancies (InvComp)",
        "Eleven": "Check and sort invoice discrepancies (InvComp)",
        "Orinoco": "Check and sort invoice discrepancies (InvComp)",
        "Rascal": "Check and sort invoice discrepancies (InvComp)",
        "Base Three": "Check and sort invoice discrepancies (InvComp)",
        "Incredibble": "Check and sort any invoice discrepancies (InvComp)",
        "Get Better": "Check and sort any invoice discrepancies (InvComp)",
        "Starlight": "Check and sort any invoice discrepancies (InvComp)",
        "GeoBrand": "Check and sort any invoice discrepancies (InvComp)",
        "Seen": "Check and sort any invoice discrepancies (InvComp)"
      }
    },
    {
      "name": "Add actuals to salaries",
      "clients": {
        "Thrive": "Add actuals to salaries",
        "Eleven": "Add actuals to salaries",
        "Orinoco": "Add actuals to salaries",
        "Advance Online": "Add actuals to salaries",
        "Incredibble": "Add actuals to salaries",
        "ANRPR": "Add actuals to salaries",
        "Starlight": "Import salaries info AND check employee list is accurate",
        "GeoBrand": "Import salaries info AND check employee list is accurate",
        "Seen": "Import salaries info AND check employee list is accurate"
      }
    },
    {
      "name": "Use PLComp to add actual outgoings for current and prev month",
      "linkedFunction": "push_outgoings",
      "clients": {
        "Thrive": "Use PLComp to add actual outgoings for current and prev month",
        "Eleven": "Use PLComp to add actual outgoings for current and prev month",
        "Orinoco": "Use PLComp to add actual outgoings for current and prev month",
        "Advance Online": "Use PLComp to add actual outgoings for current and prev month",
        "Beyond the Blueprint": "Use PLComp to add actual outgoings for current and prev month",
        "Rascal": "Use PLComp to add actual outgoings for current and prev month",
        "ANRPR": "Use PLComp to add actual outgoings for current and prev month",
        "Hancock & Rowe": "Use PLComp to add actual outgoings for current and prev month",
        "Base Three": "Use PLComp to add actual outgoings for current and prev month",
        "Incredibble": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Get Better": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Starlight": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "GeoBrand": "Use recon tab and PLComp to add actual outgoings for current and prev month",
        "Seen": "Use recon tab and PLComp to add actual outgoings for current and prev month"
      }
    },
    {
      "name": "Send end of month data request email",
      "clients": {
        "Thrive": "Send end of month data request email (payslips, leave tracker, conf + pipe)",
        "Eleven": "Send end of month data request email (payslips, contr)",
        "Orinoco": "Send end of month data request email (payslips, contr, pipe)",
        "Advance Online": "Send end of month data request email (payslips)",
        "ANRPR": "Send end of month data request email (payslips)",
        "Hancock & Rowe": "Send end of month data request email"
      }
    },
    {
      "name": "Add bank account closing balance",
      "clients": {
        "Thrive": "Add bank account closing balance",
        "Eleven": "Add bank account closing balance",
        "Orinoco": "Add bank account closing balance",
        "Advance Online": "Add bank account closing balance",
        "Incredibble": "Add bank account closing balance",
        "ANRPR": "Add bank account closing balance",
        "Starlight": "Add bank account closing balance",
        "GeoBrand": "Add bank account closing balance",
        "Seen": "Add bank account closing balance"
      }
    },
    {
      "name": "Reconcile cashflow forecast against actual",
      "linkedFunction": "cashflow_recon",
      "clients": {
        "Thrive": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Eleven": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Orinoco": "Reconcile cashflow forecast against actual",
        "Advance Online": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Incredibble": "Reconcile cashflow forecast against actual",
        "Rascal": "Reconcile cashflow forecast against actual",
        "Get Better": "Reconcile cashflow forecast against actual",
        "ANRPR": "Reconcile cashflow forecast against actual (use bank recon sheet)",
        "Starlight": "Reconcile cashflow forecast against actual",
        "GeoBrand": "Reconcile cashflow forecast against actual",
        "Seen": "Reconcile cashflow forecast against actual",
        "Hancock & Rowe": "Reconcile cashflow forecast against actual"
      }
    },
    {
      "name": "Change \"forecast\" to \"actual\" in Master Performance tab",
      "clients": {
        "Thrive": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Eleven": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Orinoco": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Advance Online": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Incredibble": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Beyond the Blueprint": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Get Better": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "ANRPR": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Starlight": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "GeoBrand": "Change \"forecast\" to \"actual\" in Master Performance tab",
        "Seen": "Change \"forecast\" to \"actual\" in Master Performance tab"
      }
    },
    {
      "name": "Mark month to NOT include new business to find",
      "linkedFunction": "mark_nb_exclude",
      "clients": {}
    },
    {
      "name": "Create backup of dashboard in Supabase",
      "linkedFunction": "create_backup",
      "clients": {
        "Thrive": "Create backup of dashboard in Supabase",
        "Eleven": "Create backup of dashboard in Supabase",
        "Orinoco": "Create backup of dashboard in Supabase",
        "Advance Online": "Create backup of dashboard in Supabase",
        "Beyond the Blueprint": "Create backup of dashboard in Supabase",
        "Rascal": "Create backup of dashboard in Supabase",
        "Get Better": "Create backup of dashboard in Supabase",
        "ANRPR": "Create backup of dashboard in Supabase",
        "Base Three": "Create backup of dashboard in Supabase"
      }
    },
    {
      "name": "Create and send monthly management report",
      "clients": {
        "Thrive": "Create and send monthly management report",
        "Eleven": "Create and send monthly management report",
        "Orinoco": "Create and send monthly management report",
        "Advance Online": "Create and send monthly management report",
        "ANRPR": "Create and send monthly management report"
      }
    },
    {
      "name": "Check tracker against Xero re corp tax",
      "clients": {
        "Eleven": "Check tracker against Xero re corp tax",
        "Orinoco": "Check tracker against Xero re corp tax",
        "Hancock & Rowe": "Check tracker against Xero re corp tax"
      }
    },
    {
      "name": "Send tax transfer amounts",
      "clients": {
        "Eleven": "Send tax transfer amounts",
        "Orinoco": "Send tax transfer amounts",
        "Hancock & Rowe": "Send tax transfer amounts"
      }
    },
    {
      "name": "Check and sort expense discrepancies (DirComp)",
      "clients": {
        "Incredibble": "Check and sort expense discrepancies (DirComp)",
        "Get Better": "Check and sort expense discrepancies (DirComp)",
        "GeoBrand": "Check and sort expense discrepancies (DirComp)",
        "Seen": "Check and sort expense discrepancies (DirComp)"
      }
    },
    {
      "name": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
      "clients": {
        "Rascal": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "Starlight": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "GeoBrand": "Check and sort confirmed and pipeline discrepancies (CRMComp)",
        "Seen": "Check and sort confirmed and pipeline discrepancies (CRMComp)"
      }
    },
    {
      "name": "Check retainer jobs all have invoices",
      "clients": {
        "Get Better": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "Starlight": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "GeoBrand": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)",
        "Seen": "Check retainer jobs all have invoices (i.e. check they haven't finished without us being told)"
      }
    },
    {
      "name": "Compare dashboard month to Xero month and make changes as required",
      "linkedFunction": "revenue_check",
      "clients": {
        "Get Better": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "Starlight": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "GeoBrand": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)",
        "Seen": "Compare dashboard month to Xero month and make changes as required (if revenue doesn't match, look for phasing differences. Also have the \"revenue comparison\" sheet available - download all revenue items from Xero, compile, then get Gemini to compare with revenue items from dashboard)"
      }
    }
  ],
  "customTasks": {
    "Thrive": [
      "Update NB to find figures (incl remove any from \"current month\")",
      "Add actuals to leave",
      "Send email requesting closing bank account balance",
      "Update utilisation numbers (WMJ: Reports - Billable Summary - Hours)",
      "Update project overservicing numbers (Resource Manager - Traffic Calendar - Task Date (make it \"Due\") - custom - enter previous month's dates - click Completed Tasks - click Search - Print ) ... copy into \"Thrive project analysis\" FIRST sheet",
      "Time breakdown (WMJ: Reports - Proj Fin Reports - Time Detail Data (no costs)) - might need to search for it!"
    ],
    "Eleven": [
      "Check pipeline is updated",
      "Update contractors based on actual bills and Ben's forecast",
      "Zero \"making up CoS\" row",
      "Add extra invoices for prev month once Ben replies",
      "Check and update third party pass-through costs",
      "Check N&O commissions against tracker (N&O x Eleven \u2013 Introduction & Referral Tracker)",
      "Update tax tracker tab",
      "Send dividend certificate"
    ],
    "Orinoco": [
      "Check confirmed job dates - do any need changing? (During monthly finance meeting)",
      "Check pipeline is updated (no need for this as Capsule link created)",
      "Update contractors based on actual bills and Bianca's forecast",
      "Zero \"making up CoS\" row",
      "Check and update third party pass-through costs"
    ],
    "Advance Online": [
      "Request closing bank account balances",
      "Update revenue based on figure from Quickbooks",
      "Manualy add contractor costs into Outgoings tab (EXCLUDING EMMERL)",
      "Manualy add total Emmerl costs into Outgoings tab (go into Emmerl in Quickbooks and get \"total expenses\" figure)",
      "Ensure loan costs are correctly captured in cashflow"
    ],
    "Incredibble": [
      "Send email requesting closing bank account balance",
      "Move expenses in Outgoings to correct months if required, and split out any Incredibble own marketing to separate 0% delivery row",
      "Calculate corp tax and VAT amounts to transfer and tell Helen",
      "Email Helen to say it's ready"
    ],
    "Beyond the Blueprint": [
      "Check and update confirmed tab",
      "Check and update pipeline tab",
      "Check and update partner invoices",
      "Add recharged expenses to Confirmed jobs and allocate 'of which recharged' on the relevant invoices (only include items actually recharged on an invoice)",
      "Update partner win fees in dashboard",
      "Send partners emails telling them the win fee amounts",
      "Create partner win fee accruals bills",
      "Update partner dashboard tab",
      "Tell Patrick and Gareth dashboard is updated",
      "Review transactions for VAT return"
    ],
    "Rascal": [
      "Complete Xero reconciliations (make list of invoices needed first)",
      "Check all cont. dir. costs updated and captured in conf & pipe for cash",
      "Create monthly management report",
      "Check balance sheet accounts (including wages payable, NICs, PAYE, stud. loan)",
      "Payroll prep",
      "Update BrightPay PAYE paid figure for prev month",
      "Download coding notices",
      "Payroll submission",
      "Payroll journal",
      "Ensure FPS submitted in BrightPay",
      "Pension contributions in Aviva portal",
      "Schedule salary payments"
    ],
    "Get Better": [
      "Import salaries info AND check employee list is accurate (Rippling - Reports - FY Salaries & Deductions (PAUL) - Change \"Date as of\" and \"Pay Run Name\" Filter Date - Download - IMPORT AS-IS (I FIXED THIS 18/8/26) ... OLD APPROACH WAS: CHANGE COLUMN HEADER NAMES TO REFLECT SHEET - DELETE EXTRANEOUS COLUMNS - SAVE AS JPEG AND IMPORT INTO AMD)",
      "Check and sort pipeline discrepancies (CRMComp)",
      "Check depreciation has been captured correctly - enter in Outgoings if not",
      "Send Patrick any queries and update dashboard accordingly",
      "Email Rich and Patrick to say it's ready"
    ],
    "ANRPR": [
      "Request closing bank account balances",
      "Check InvComp and DirComp",
      "Calculate corp tax and VAT amounts to transfer"
    ],
    "Starlight": [
      "Email Steve asking for payroll summary",
      "Send Steve any queries and update dashboard accordingly",
      "Email Steve to say Pulse is updated and ready"
    ],
    "GeoBrand": [
      "Email asking for payroll summary",
      "Send queries and update dashboard accordingly",
      "Email to say Pulse is updated and ready"
    ],
    "Seen": [
      "Email asking for payroll summary",
      "Send queries and update dashboard accordingly",
      "Calculate \"what salaries + divs should be\" figure",
      "Email to say Pulse is updated and ready, and provide salaries figure"
    ],
    "Hancock & Rowe": [
      "Use InvComp to make dashboard invoices match Xero",
      "Check confirmed income for prev month",
      "Update salaries",
      "Update contractors",
      "Update third party pass-through costs",
      "Create backup of dashboard in extension"
    ],
    "Astra": [
      "Check income for prev month - have we recognised income for all projects - particularly those working from prepayments?",
      "Review contractor costs for prev month - i.e. compare tracker to QB and flag any discrepancies",
      "Update outgoings based on QB and flag any issues with bookkeeping",
      "Overwrite dollar amounts with actuals on Rev and Cont tabs",
      "Finalise accounts in dashboard"
    ],
    "TaxWatch": [
      "Reconcile tracker against statements etc"
    ],
    "Meee": [
      "Approve bills in Xero"
    ],
    "Base Three": [
      "Check with Dania that pipeline is updated",
      "Update contractors based on QB numbers",
      "Update partner payments for previous month from QB + Dania",
      "Tell Dania dashboard is updated"
    ]
  }
};

export async function handleEomSeedFromChecklist(req, res, sheets) {
  const { automationCommanderSheetId = "default" } = req.body || {};
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    const routedClients = await loadAllClientRoutingRows_(sheets, automationCommanderSheetId);
    const liveClients = routedClients
      .map(c => String(c.clientName || "").trim())
      .filter(Boolean)
      .filter(n => n.toLowerCase() !== "client" && n.toLowerCase() !== "client name");

    const matchShortName = (shortName) => {
      const norm = shortName.trim().toLowerCase();
      const matches = liveClients.filter(full => full.toLowerCase().startsWith(norm) || full.toLowerCase().includes(norm));
      return matches.length === 1 ? matches[0] : null;
    };

    const unmatched = new Set();
    const shortNamesUsed = new Set();
    EOM_SEED_DATA.templates.forEach(t => Object.keys(t.clients).forEach(c => shortNamesUsed.add(c)));
    Object.keys(EOM_SEED_DATA.customTasks).forEach(c => shortNamesUsed.add(c));
    const shortToFull = {};
    shortNamesUsed.forEach(s => {
      const full = matchShortName(s);
      if (full) shortToFull[s] = full; else unmatched.add(s);
    });

    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    const existingTemplateByName = {};
    (sbState?.globalPayload?.templates || []).forEach(t => { if (t?.templateId && t?.name) existingTemplateByName[t.name] = t.templateId; });

    const nowIso = new Date().toISOString();
    const newTemplateObjs = [];
    const templateIdByName = { ...existingTemplateByName };
    for (const t of EOM_SEED_DATA.templates) {
      if (templateIdByName[t.name]) continue;
      const newId = `tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const linkedFunction = t.linkedFunction || (t.name.toLowerCase().includes("salaries") ? "salaries" : "");
      newTemplateObjs.push({
        templateId: newId,
        name: t.name,
        defaultNotes: "",
        linkedFunction,
        active: true,
        createdAt: nowIso,
        alertCategories: "",
        sortOrder: 1000000 + newTemplateObjs.length,
      });
      templateIdByName[t.name] = newId;
    }

    if (sbState && newTemplateObjs.length > 0) {
      await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
        gp.templates = [...(gp.templates || []), ...newTemplateObjs];
        return gp;
      }, updatedBy);
    }

    const existingTaskKeys = new Set();
    Object.entries(sbState?.definitionsByClient || {}).forEach(([cName, list]) => {
      (list || []).forEach(t => {
        if (t?.taskId) existingTaskKeys.add(`${cName}|||${t.templateId || ""}|||${t.taskName || t.name || ""}`);
      });
    });

    const newTasksByClient = {};
    let assignmentsCreated = 0;
    const orderCounter = {};
    const nextOrder = (client) => { orderCounter[client] = (orderCounter[client] || 0) + 1; return orderCounter[client]; };
    const pushClientTaskObj = (fullName, taskObj) => {
      if (!newTasksByClient[fullName]) newTasksByClient[fullName] = [];
      newTasksByClient[fullName].push(taskObj);
    };

    for (const t of EOM_SEED_DATA.templates) {
      const templateId = templateIdByName[t.name];
      for (const [shortName, originalText] of Object.entries(t.clients)) {
        const fullName = shortToFull[shortName];
        if (!fullName) continue;
        const key = `${fullName}|||${templateId}|||`;
        if (existingTaskKeys.has(key)) continue;
        const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const sortOrder = nextOrder(fullName);
        pushClientTaskObj(fullName, {
          taskId: newId,
          clientName: fullName,
          templateId,
          taskName: "",
          clientNotes: originalText || "",
          active: true,
          createdAt: nowIso,
          sortOrder,
        });
        existingTaskKeys.add(key);
        assignmentsCreated++;
      }
    }
    for (const [shortName, taskList] of Object.entries(EOM_SEED_DATA.customTasks)) {
      const fullName = shortToFull[shortName];
      if (!fullName) continue;
      for (const taskName of taskList) {
        const key = `${fullName}|||${""}|||${taskName}`;
        if (existingTaskKeys.has(key)) continue;
        const newId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const sortOrder = nextOrder(fullName);
        pushClientTaskObj(fullName, {
          taskId: newId,
          clientName: fullName,
          templateId: "",
          taskName,
          clientNotes: "",
          active: true,
          createdAt: nowIso,
          sortOrder,
        });
        existingTaskKeys.add(key);
        assignmentsCreated++;
      }
    }

    if (sbState) {
      for (const [cName, taskObjs] of Object.entries(newTasksByClient)) {
        await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, cName, (list) => [...list, ...taskObjs], updatedBy);
      }
    }

    return res.status(200).json({
      success: true,
      templatesCreated: newTemplateObjs.length,
      assignmentsCreated,
      matchedClients: Object.keys(shortToFull).length,
      unmatchedClients: Array.from(unmatched),
    });
  } catch (err) {
    console.error("❌ eom_seed_from_checklist error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function autoCompletePlcompTaskByName_(sheets, automationCommanderSheetId, clientName, workMonthKey) {
  try {
    if (!workMonthKey || !automationCommanderSheetId) return false;
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [workMonthKey]);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const clientList = sbState.definitionsByClient[clientName] || [];
      const plcompTask = clientList.find((t) => {
        if (!t?.taskId || t.active === false) return false;
        const resolvedName = (t.templateId ? templateById[t.templateId]?.name : "") || t.taskName || t.name || "";
        return String(resolvedName).toLowerCase().includes("plcomp") || String(t.taskName || "").toLowerCase().includes("plcomp");
      });
      if (!plcompTask) return false;
      const nowDoneIso = new Date().toISOString();
      await mutateEomClientMonthStatuses_(sheets, automationCommanderSheetId, workMonthKey, clientName, (statuses) => {
        statuses[plcompTask.taskId] = {
          ...(statuses[plcompTask.taskId] || {}),
          status: "done",
          completedAt: nowDoneIso,
        };
        return statuses;
      });
      mirrorEomStatusSheetUpdate_(sheets, automationCommanderSheetId, clientName, plcompTask.taskId, workMonthKey, "done", nowDoneIso);
      return true;
    }

    const clientTasksR = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomClientTasks!A2:H5000"
    }));
    const clientTasks = clientTasksR.data.values || [];
    const plcompTask = clientTasks.find(r =>
      r[0] && r[1] === clientName && String(r[3] || "").toLowerCase().includes("plcomp") && (r[5] !== "FALSE" && r[5] !== false)
    );
    if (!plcompTask) return false;

    const taskId = plcompTask[0];
    const statusResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: "EomMonthlyStatus!A2:E200000"
    }));
    const statusRows = statusResp.data.values || [];
    const existingIdx = statusRows.findIndex(r => r[0] === clientName && r[1] === taskId && r[2] === workMonthKey);
    const nowDoneIso = new Date().toISOString();
    await syncEomTaskStatusToSupabase_(clientName, workMonthKey, taskId, "done", nowDoneIso);
    if (existingIdx === -1) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId, range: "EomMonthlyStatus!A:E", valueInputOption: "RAW",
        requestBody: { values: [[clientName, taskId, workMonthKey, "done", nowDoneIso]] },
      }));
    } else {
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId, range: `EomMonthlyStatus!D${existingIdx + 2}:E${existingIdx + 2}`,
        valueInputOption: "RAW", requestBody: { values: [["done", nowDoneIso]] },
      }));
    }
    return true;
  } catch (e) {
    return false;
  }
}

export async function handleEomGetPlCompData(req, res, sheets) {
  const { clientName, workMonthKey = "" } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientName" });
  }
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName);
    if (!routing) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientName}" configuration not found.`
      });
    }
    const clientSheetId = routing.clientSheetId;
    const masterSheetId = routing.masterSheetId;
    if (!masterSheetId) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? `No Master Sheet ID found for client "${clientName}"` : `Accounting configuration not found for "${clientName}".`
      });
    }

    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
    let c1Resp;
    let dataResp;
    let f87Resp;
    let t87Resp;
    let outgoingsResp = null;
    let outgoingsHdrResp = null;
    let loadedPlCompGrid = null;
    let loadedPlCompB180To229 = null;

    if (supaCtx?.masterMode === "supabase" && supaCtx?.phase9CalcMode === "pure_relational") {
      const [{ loadPersistedOrEvaluateMasterComparisonTab }, { projectRelationalTabForBridge }] = await Promise.all([
        import("./nativeMasterComparisonService.js"),
        import("./sheetBridge/sheetBridgeProjector.js"),
      ]);
      const [plCompGrid, clientOutRec] = await Promise.all([
        loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp"),
        clientSheetId
          ? projectRelationalTabForBridge(supaCtx, "Outgoings", {
            valuesOnly: true,
            includeNotes: false,
          }).catch((e) => {
            console.warn("Could not read relational Outgoings tab:", e?.message);
            return null;
          })
          : Promise.resolve(null),
      ]);
      loadedPlCompGrid = plCompGrid;
      const safePl = Array.isArray(plCompGrid) ? plCompGrid : [];
      c1Resp = { data: { values: safePl[0]?.[2] !== undefined && safePl[0]?.[2] !== "" ? [[safePl[0][2]]] : [] } };
      const slicedPl = safePl.slice(0, 595).map((row, rIdx) => {
        const out = [];
        for (let c0 = 3; c0 <= 24; c0++) {
          let v = row?.[c0];
          if (rIdx === 0 && typeof v === "number") {
            v = formatSerialDateIfNumeric(v);
          }
          out.push(v ?? "");
        }
        return out;
      });
      dataResp = { data: { values: slicedPl } };
      const f87Row = [];
      for (let c0 = 5; c0 <= 10; c0++) f87Row.push(safePl[86]?.[c0] ?? false);
      const t87Row = [];
      for (let c0 = 19; c0 <= 24; c0++) t87Row.push(safePl[86]?.[c0] ?? false);
      f87Resp = { data: { values: [f87Row] } };
      t87Resp = { data: { values: [t87Row] } };

      const outGrid = clientOutRec?.values_grid;
      if (Array.isArray(outGrid) && outGrid.length > 0) {
        const slicedOut = outGrid.slice(0, 310).map((row) => (Array.isArray(row) ? row.slice(0, 52) : []));
        const hdrRow = (outGrid[0] || []).slice(0, 52).map((h) => (typeof h === "number" ? formatSerialDateIfNumeric(h) : h));
        outgoingsResp = { data: { values: slicedOut } };
        outgoingsHdrResp = { data: { values: [hdrRow] } };
      }
    } else {
      const [plBatchResp, rawOutResp, rawOutHdrResp] = await Promise.all([
        withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: masterSheetId,
          ranges: ["PLComp!C1", "PLComp!D1:Y595", "PLComp!F87:K87", "PLComp!T87:Y87", "PLComp!B180:B229"],
          valueRenderOption: "FORMATTED_VALUE"
        })),
        clientSheetId ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!A1:AZ310",
          valueRenderOption: "UNFORMATTED_VALUE"
        })).catch(e => { console.warn("Could not read Outgoings tab values:", e?.message); return null; }) : Promise.resolve(null),
        clientSheetId ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!A1:AZ1",
          valueRenderOption: "FORMATTED_VALUE"
        })).catch(e => { console.warn("Could not read Outgoings tab headers:", e?.message); return null; }) : Promise.resolve(null),
      ]);
      const plRanges = plBatchResp?.data?.valueRanges || [];
      c1Resp = { data: { values: plRanges[0]?.values || [] } };
      dataResp = { data: { values: plRanges[1]?.values || [] } };
      f87Resp = { data: { values: plRanges[2]?.values || [] } };
      t87Resp = { data: { values: plRanges[3]?.values || [] } };
      loadedPlCompB180To229 = plRanges[4]?.values || [];
      outgoingsResp = rawOutResp;
      outgoingsHdrResp = rawOutHdrResp;
    }

    const formatPlLastUpdated_ = (rawVal) => {
      if (rawVal === null || rawVal === undefined || rawVal === "") return "";
      const s = String(rawVal).trim();
      if (!s) return "";

      // Google Sheets serial number (or numeric string)
      if (typeof rawVal === "number" || /^\d{4,5}(\.\d+)?$/.test(s)) {
        const serial = typeof rawVal === "number" ? rawVal : parseFloat(s);
        if (Number.isFinite(serial) && serial > 20000 && serial < 90000) {
          const intDays = Math.floor(serial);
          const frac = serial - intDays;
          const baseDate = new Date(Date.UTC(1899, 11, 30) + intDays * 86400000);
          if (Math.abs(frac) >= 1e-5) {
            const totalMins = Math.round(frac * 1440);
            const totalHours = Math.floor(totalMins / 60);
            const mins = totalMins % 60;
            const dt = new Date(baseDate.getTime() + totalHours * 3600000 + mins * 60000);
            return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
          }
          return baseDate.toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
        }
      }

      // Formatted "DD-MMM-YY HH:mm" or "DD-MMM-YYYY HH:mm(:ss)"
      const dmyMatch = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[a-z]*[-/\s](\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/i);
      if (dmyMatch) {
        const MONTHS_S = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        const mIdx = MONTHS_S.indexOf(dmyMatch[2].toLowerCase());
        if (mIdx !== -1) {
          const day = parseInt(dmyMatch[1], 10);
          let yr = parseInt(dmyMatch[3], 10);
          if (yr < 100) yr += 2000;
          if (dmyMatch[4] !== undefined && dmyMatch[5] !== undefined) {
            const dt = new Date(Date.UTC(yr, mIdx, day, parseInt(dmyMatch[4], 10), parseInt(dmyMatch[5], 10)));
            return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
          }
          const dt = new Date(Date.UTC(yr, mIdx, day));
          return dt.toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
        }
      }

      // ISO timestamp
      if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
        const dt = new Date(s);
        if (!isNaN(dt.getTime())) {
          return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
        }
      }

      return s;
    };

    const lastUpdated = formatPlLastUpdated_(c1Resp.data.values?.[0]?.[0] || "");
    const allData = dataResp.data.values || [];
    const outgoingsData = outgoingsResp?.data?.values || [];
    const outgoingsHdrs = (outgoingsHdrResp?.data?.values?.[0] || []).map(h => String(h || "").trim());

    // Locate section total and depreciation rows in Outgoings tab
    const outgoingsColA = outgoingsData.map(r => String(r[0] || "").trim());
    const rDelivery = outgoingsColA.findIndex(v => v.includes("Total other expenses - delivery") || v === "Total other expenses");
    const rNonDel = outgoingsColA.findIndex(v => v.includes("Total other expenses - non-del"));
    const rNonOpInc = outgoingsColA.findIndex(v => v.includes("Total non-operating income"));
    const rNonOpExp = outgoingsColA.findIndex(v => v.includes("Total non-operating expenses"));
    const rDep = outgoingsColA.findIndex(v => v.toLowerCase().includes("depreciation"));
    const depCategoryName = rDep !== -1 ? outgoingsColA[rDep] : "Depreciation expense";
    const rRechRec = outgoingsColA.findIndex(v => v.toLowerCase() === "recharged expenses recovery");

    // Locate Depreciation total row in PLComp (column E)
    let plDepRow = -1;
    for (let r = 0; r < allData.length; r++) {
      const colE = String(allData[r]?.[1] || "").trim().toLowerCase();
      if (colE === "depreciation total") {
        plDepRow = r;
        break;
      }
    }

    const MONTH_NAMES_SHORT = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const parseMonthYearHdr = (label) => {
      if (label === null || label === undefined || label === "") return null;
      const s = String(label).trim();
      if (!s) return null;
      if (typeof label === "number" || /^\d{4,5}(\.\d+)?$/.test(s)) {
        const num = typeof label === "number" ? label : parseFloat(s);
        if (Number.isFinite(num) && num > 20000 && num < 90000) {
          const utcDays = Math.floor(num - 25569);
          const date = new Date(utcDays * 86400 * 1000);
          return { monthIdx: date.getUTCMonth(), year: date.getUTCFullYear() };
        }
      }
      // Handles "Jun 26", "Jun-26", "June 2026", "1-Jun-26", "01 Jun 2026", "1st Jun 26", "Jun26"
      const match =
        s.match(/^(?:\d{1,2}(?:st|nd|rd|th)?[\s\-/]+)?([A-Za-z]{3})[a-z]*[\s\-',/]+(\d{2,4})$/i) ||
        s.match(/^([A-Za-z]{3})[a-z]*(\d{2,4})$/i);
      if (match) {
        const mStr = match[1].toLowerCase();
        const monthIdx = MONTH_NAMES_SHORT.indexOf(mStr);
        if (monthIdx !== -1) {
          let year = parseInt(match[2], 10);
          if (year < 100) year += 2000;
          return { monthIdx, year };
        }
      }
      // Handles ISO "YYYY-MM-DD" or "YYYY-MM"
      const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
      if (isoMatch) {
        const year = parseInt(isoMatch[1], 10);
        const monthIdx = parseInt(isoMatch[2], 10) - 1;
        if (monthIdx >= 0 && monthIdx <= 11) return { monthIdx, year };
      }
      // Handles UK "DD/MM/YYYY" or "DD/MM/YY"
      const ukMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
      if (ukMatch) {
        const monthIdx = parseInt(ukMatch[2], 10) - 1;
        let year = parseInt(ukMatch[3], 10);
        if (year < 100) year += 2000;
        if (monthIdx >= 0 && monthIdx <= 11) return { monthIdx, year };
      }
      return null;
    };

    const findOutgoingsCol = (monthHeader) => {
      if (!monthHeader || outgoingsHdrs.length === 0) return -1;
      const targetStr = String(monthHeader).trim().toLowerCase();
      const exactIdx = outgoingsHdrs.findIndex(h => h.toLowerCase() === targetStr);
      if (exactIdx !== -1) return exactIdx;
      const targetParsed = parseMonthYearHdr(targetStr);
      if (targetParsed) {
        for (let c = 0; c < outgoingsHdrs.length; c++) {
          const parsed = parseMonthYearHdr(outgoingsHdrs[c]);
          if (parsed && parsed.monthIdx === targetParsed.monthIdx && parsed.year === targetParsed.year) {
            return c;
          }
        }
      }
      return -1;
    };

    const parseNumber = (val) => {
      if (val === null || val === undefined || val === "") return 0;
      if (typeof val === "number") return isNaN(val) ? 0 : val;
      const s = String(val).replace(/[£$€,\s]/g, "");
      const n = parseFloat(s);
      return isNaN(n) ? 0 : n;
    };

    const formatCurrencyNum = (num) => {
      if (num === null || num === undefined || isNaN(num)) return "0.00";
      const abs = Math.abs(num);
      const formatted = abs.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (num < -0.005) return `-${formatted}`;
      return formatted;
    };

    const row1 = allData[0] || [];
    // Relative to Col D (index 0):
    // Cols F..K (not including unreconciled): indices 2, 3, 4, 5, 6, 7
    // Cols T..Y (including unreconciled): indices 16, 17, 18, 19, 20, 21
    const monthColsStandard = ["F", "G", "H", "I", "J", "K"];
    const monthIndicesStandard = [2, 3, 4, 5, 6, 7];

    const monthColsWithAdds = ["T", "U", "V", "W", "X", "Y"];
    const monthIndicesWithAdds = [16, 17, 18, 19, 20, 21];

    const f87Values = f87Resp.data.values?.[0] || [];
    const t87Values = t87Resp.data.values?.[0] || [];

    const toMonthKeyFromHdr = (hdr) => {
      const parsed = parseMonthYearHdr(hdr);
      return parsed ? `${parsed.year}-${String(parsed.monthIdx + 1).padStart(2, "0")}` : null;
    };

    const monthsStandard = monthColsStandard.map((colLetter, idx) => {
      const header = row1[monthIndicesStandard[idx]] || `Month ${idx + 1}`;
      return {
        colIndex: idx,
        ...(isAdmin ? { colLetter } : {}),
        monthKey: toMonthKeyFromHdr(header),
        header,
        checked: String(f87Values[idx] || "").toUpperCase() === "TRUE"
      };
    });

    const monthsWithAdds = monthColsWithAdds.map((colLetter, idx) => {
      const header = row1[monthIndicesWithAdds[idx]] || `Month ${idx + 1}`;
      return {
        colIndex: idx,
        ...(isAdmin ? { colLetter } : {}),
        monthKey: toMonthKeyFromHdr(header),
        header,
        checked: String(t87Values[idx] || "").toUpperCase() === "TRUE"
      };
    });

    let cosStart = -1, cosEnd = -1;
    let overheadStart = -1;
    let nonOpIncStart = -1, nonOpIncEnd = -1;
    let nonOpExpStart = -1, nonOpExpEnd = -1;

    for (let r = 0; r < allData.length; r++) {
      const row = allData[r] || [];
      const colD = String(row[0] || "").trim().toLowerCase();
      const colE = String(row[1] || "").trim().toLowerCase();

      if (colD === "costs of sale" && cosStart === -1) {
        cosStart = r;
      }
      if (cosStart !== -1 && cosEnd === -1 && colE === "costs of sale total") {
        cosEnd = r;
      }

      if (colD === "non-operating income" && nonOpIncStart === -1) {
        nonOpIncStart = r;
      }
      if (nonOpIncStart !== -1 && nonOpIncEnd === -1 && colE === "non-operating income total") {
        nonOpIncEnd = r;
      }

      if (colD === "non-operating expenses" && nonOpExpStart === -1) {
        nonOpExpStart = r;
      }
      if (nonOpExpStart !== -1 && nonOpExpEnd === -1 && colE === "non-operating expenses total") {
        nonOpExpEnd = r;
      }

      if (colE === "overheads" && overheadStart === -1) {
        overheadStart = r;
      }
    }

    const extractRows = (startIdx, endIdx, colIndices) => {
      if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) return [];
      const result = [];
      for (let i = startIdx; i < endIdx && i < allData.length; i++) {
        const row = allData[i] || [];
        const label = String(row[1] || "").trim();
        if (!label) continue;
        const values = colIndices.map(ci => row[ci] || "0.00");
        result.push({ label, values, ...(isAdmin ? { rowNumber: i + 1 } : {}) });
      }
      return result;
    };

    const buildSections = (colIndices, monthsList) => {
      const sections = [];
      const sectionDefs = [
        { key: "delivery", title: "Costs of sale", totalLabel: "Total other expenses - delivery", start: cosStart, end: cosEnd, outRow: rDelivery },
        { key: "nonDelivery", title: "Overhead expenses", totalLabel: "Total other expenses - non-del", start: overheadStart !== -1 ? overheadStart + 1 : -1, end: Math.min(allData.length, 595), outRow: rNonDel },
        { key: "nonOpInc", title: "Non-operating income", totalLabel: "Total non-operating income", start: nonOpIncStart, end: nonOpIncEnd, outRow: rNonOpInc },
        { key: "nonOpExp", title: "Non-operating expenses", totalLabel: "Total non-operating expenses", start: nonOpExpStart, end: nonOpExpEnd, outRow: rNonOpExp },
      ];

      for (const def of sectionDefs) {
        // Non-operating income/expenses in PLComp only populate Cols F..K (not T..Y), so fall back to standard cols if T..Y is empty
        const isNonOp = def.key === "nonOpInc" || def.key === "nonOpExp";
        let rows = extractRows(def.start, def.end, colIndices);
        if (isNonOp && colIndices === monthIndicesWithAdds) {
          const hasAnyNonZeroOrNonEmpty = rows.some(r =>
            r.values.some(v => v !== "" && v !== "0.00" && parseNumber(v) !== 0)
          );
          if (!hasAnyNonZeroOrNonEmpty) {
            rows = extractRows(def.start, def.end, monthIndicesStandard);
          }
        }
        if (rows.length === 0) continue;

        const plTotals = monthsList.map((m, mIdx) => {
          let sum = 0;
          rows.forEach(r => {
            sum += parseNumber(r.values[mIdx]);
          });
          return Math.round(sum * 100) / 100;
        });

        const outgoingsTotals = monthsList.map((m) => {
          const outCol = findOutgoingsCol(m.header);
          if (outCol !== -1 && def.outRow !== -1) {
            const val = parseNumber(outgoingsData[def.outRow]?.[outCol]);
            return Math.round(val * 100) / 100;
          }
          return 0;
        });

        const differences = plTotals.map((plt, idx) => Math.round((plt - outgoingsTotals[idx]) * 100) / 100);

        const sectionObj = {
          sectionKey: def.key,
          title: def.title,
          totalLabel: def.totalLabel,
          rows,
          plTotals: plTotals.map(v => formatCurrencyNum(v)),
          plTotalsRaw: plTotals,
          outgoingsTotals: outgoingsTotals.map(v => formatCurrencyNum(v)),
          outgoingsTotalsRaw: outgoingsTotals,
          differences: differences.map(v => formatCurrencyNum(v)),
          differencesRaw: differences,
        };

        // For "Total other expenses - non-del", check for depreciation costs in Outgoings tab
        if (def.key === "nonDelivery") {
          const depValues = monthsList.map((m, mIdx) => {
            const outCol = findOutgoingsCol(m.header);
            const outDep = (outCol !== -1 && rDep !== -1) ? parseNumber(outgoingsData[rDep]?.[outCol]) : 0;
            const plDep = (plDepRow !== -1) ? parseNumber(allData[plDepRow]?.[colIndices[mIdx]]) : 0;
            return Math.round((outDep || plDep || 0) * 100) / 100;
          });

          const hasDep = depValues.some(v => v > 0);
          if (hasDep) {
            const perMonth = monthsList.map((m, idx) => {
              const plT = plTotals[idx];
              const outT = outgoingsTotals[idx];
              const dep = depValues[idx];
              const outExcl = Math.round((outT - dep) * 100) / 100;
              const matchesIfExcluded = Math.abs(plT - outExcl) < 0.05;
              const remainingDiff = Math.round((plT - outExcl) * 100) / 100;
              return {
                ...(isAdmin ? { colLetter: m.colLetter } : {}),
                monthHeader: m.header,
                plTotal: plT,
                plTotalFormatted: formatCurrencyNum(plT),
                outgoingsTotal: outT,
                outgoingsTotalFormatted: formatCurrencyNum(outT),
                depreciation: dep,
                depreciationFormatted: formatCurrencyNum(dep),
                outgoingsExclDep: outExcl,
                outgoingsExclDepFormatted: formatCurrencyNum(outExcl),
                diff: differences[idx],
                diffFormatted: formatCurrencyNum(differences[idx]),
                matchesIfExcluded,
                remainingDiff,
                remainingDiffFormatted: formatCurrencyNum(remainingDiff)
              };
            });

            const matchingMonths = perMonth.filter(pm => pm.matchesIfExcluded && pm.depreciation > 0);
            const nonMatchingMonths = perMonth.filter(pm => !pm.matchesIfExcluded && pm.depreciation > 0);
            const allMatchIfExcluded = matchingMonths.length > 0 && nonMatchingMonths.length === 0;

            let summaryText = "";
            const sampleDep = perMonth.find(pm => pm.depreciation > 0)?.depreciationFormatted || "0.00";
            if (allMatchIfExcluded) {
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding this depreciation makes the totals match exactly across all displayed months.`;
            } else if (matchingMonths.length > 0) {
              const matchNames = matchingMonths.map(pm => pm.monthHeader).join(", ");
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding depreciation makes the totals match exactly for ${matchNames}. For unpushed months (${nonMatchingMonths.map(pm => pm.monthHeader).join(", ")}), remaining variances will resolve when outgoings are pushed.`;
            } else {
              summaryText = `Depreciation costs of £${sampleDep} (under "${depCategoryName}") are included in the Outgoings non-delivery total but not in the P&L overheads total shown above. Excluding depreciation from Outgoings reduces the difference, but does not completely eliminate the variance.`;
            }

            sectionObj.depreciationInfo = {
              hasDepreciation: true,
              depCategoryName,
              perMonth,
              allMatchIfExcluded,
              summaryText: isAdmin ? summaryText : sanitizeSpreadsheetTerms(summaryText)
            };
          }
        }

        // Check for Recharged expenses recovery in Outgoings (applied to Cost of sales when E226 > 0%, Overheads when 0%)
        if (rRechRec !== -1) {
          const rawDeliveryPct = String(outgoingsData[rRechRec]?.[4] ?? "").trim();
          const parsedDeliveryPct = rawDeliveryPct === ""
            ? 100
            : (parseFloat(rawDeliveryPct.replace(/[£$€,\s%]/g, "")) || 0);
          const targetRechSectionKey = parsedDeliveryPct > 0 ? "delivery" : "nonDelivery";

          if (def.key === targetRechSectionKey) {
            const recValues = monthsList.map((m) => {
              const outCol = findOutgoingsCol(m.header);
              return outCol !== -1 ? Math.round(parseNumber(outgoingsData[rRechRec]?.[outCol]) * 100) / 100 : 0;
            });

            if (recValues.some(v => Math.abs(v) > 0.005)) {
              const perMonth = monthsList.map((m, idx) => {
                const plT = plTotals[idx];
                const outT = outgoingsTotals[idx];
                const rec = recValues[idx];
                const outExcl = Math.round((outT - rec) * 100) / 100;
                const matchesIfExcluded = Math.abs(plT - outExcl) < 0.05;
                const remainingDiff = Math.round((plT - outExcl) * 100) / 100;
                return {
                  ...(isAdmin ? { colLetter: m.colLetter } : {}),
                  monthHeader: m.header,
                  plTotal: plT,
                  plTotalFormatted: formatCurrencyNum(plT),
                  outgoingsTotal: outT,
                  outgoingsTotalFormatted: formatCurrencyNum(outT),
                  recovery: rec,
                  recoveryFormatted: formatCurrencyNum(rec),
                  outgoingsExclRec: outExcl,
                  outgoingsExclRecFormatted: formatCurrencyNum(outExcl),
                  diff: differences[idx],
                  diffFormatted: formatCurrencyNum(differences[idx]),
                  matchesIfExcluded,
                  remainingDiff,
                  remainingDiffFormatted: formatCurrencyNum(remainingDiff)
                };
              });

              const recNonZeroMonths = perMonth.filter(pm => Math.abs(pm.recovery) > 0.005);
              const matchingMonths = recNonZeroMonths.filter(pm => pm.matchesIfExcluded);
              const nonMatchingMonths = recNonZeroMonths.filter(pm => !pm.matchesIfExcluded);
              const allMatchIfExcluded = matchingMonths.length > 0 && nonMatchingMonths.length === 0;

              const sectionTitleLower = def.key === "delivery" ? "cost of sales" : "overheads";
              let summaryText = "";
              if (allMatchIfExcluded) {
                summaryText = `Recharged expenses recovery is deducted from ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower} before recharged expense recoveries. Excluding recharged expenses recovery makes the totals match across all displayed months.`;
              } else if (matchingMonths.length > 0) {
                const matchNames = matchingMonths.map(pm => pm.monthHeader).join(", ");
                summaryText = `Recharged expenses recovery is deducted from ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower}. Excluding this recovery makes the totals match for ${matchNames}.`;
              } else {
                summaryText = `Recharged expenses recovery is included in ${sectionTitleLower} in Outgoings, whereas the P&L shows gross ${sectionTitleLower} before recharged expense recoveries. Excluding recharged expenses recovery adjusts the comparison as shown below.`;
              }

              sectionObj.rechargedRecoveryInfo = {
                hasRechargedRecovery: true,
                perMonth,
                allMatchIfExcluded,
                summaryText: isAdmin ? summaryText : sanitizeSpreadsheetTerms(summaryText)
              };
            }
          }
        }

        sections.push(sectionObj);
      }
      return sections;
    };

    const sectionsStandard = buildSections(monthIndicesStandard, monthsStandard);
    const sectionsWithAdds = buildSections(monthIndicesWithAdds, monthsWithAdds);

    const targetMonthKey = workMonthKey ? eomWorkMonthToTargetMonth_(workMonthKey) : "";
    const quarantinedCategories = await loadQuarantinedPLCategoriesForClient({
      sbCtx: supaCtx,
      clientName: supaCtx?.clientName || clientName,
      masterSheetId,
      targetMonthKey,
      sheets,
      plCompGrid: loadedPlCompGrid,
      plCompB180To229: loadedPlCompB180To229,
    }).catch(() => []);

    return res.status(200).json({
      success: true,
      lastUpdated,
      quarantinedCategories,
      includingUnreconciled: {
        months: monthsWithAdds,
        sections: sectionsWithAdds
      },
      notIncludingUnreconciled: {
        months: monthsStandard,
        sections: sectionsStandard
      },
      // Default top-level fields (including unreconciled items):
      months: monthsWithAdds,
      sections: sectionsWithAdds
    });
  } catch (err) {
    console.error("❌ eom_get_plcomp_data error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleEomPullFreshPl(req, res, sheets) {
  const { clientName } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientName" });
  }
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const supaCtx = await resolveSupabaseSheetContext({ clientName });
    if (supaCtx && supaCtx.masterMode === "supabase") {
      const plRes = await pullLivePLToSupabaseNative(sheets, supaCtx.clientName || clientName);
      if (plRes && plRes.success === false) {
        return res.status(502).json({
          success: false,
          error: isAdmin ? (plRes.error || "Failed to pull live P&L") : sanitizeSpreadsheetTerms(plRes.error || "Failed to pull live P&L")
        });
      }
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName,
        category: "EOM",
        action: "Pulled Fresh P&L",
        summary: `Pulled fresh P&L data for ${clientName} (Supabase engine)`,
        details: { clientName, engine: "supabase" },
      }).catch((e) => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, message: "Fresh P&L pulled successfully" });
    }

    return res.status(404).json({
      success: false,
      error: `Client "${clientName}" configuration not found.`,
    });
  } catch (err) {
    console.error("❌ eom_pull_fresh_pl error:", err);
    return res.status(500).json({ success: false, error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message) });
  }
}

export async function handleEomPushOutgoings(req, res, sheets) {
  const { clientName, selectedMonths, workMonthKey, includeUnreconciled } = req.body;
  const automationCommanderSheetId = getCanonicalAcSheetId();
  if (!clientName || !automationCommanderSheetId || !Array.isArray(selectedMonths)) {
    return res.status(400).json({ success: false, error: "Missing clientName or selectedMonths" });
  }

  const isInclUnrec = includeUnreconciled !== false; // Default: true (Include unreconciled items)
  const isAdmin = Boolean(getSessionUser(req)?.isAdmin);

  try {
    const routing = await resolveClientRoutingRow_(sheets, automationCommanderSheetId, clientName);
    if (!routing) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientName}" configuration not found.`
      });
    }
    const clientSheetId = routing.clientSheetId;
    const masterSheetId = routing.masterSheetId;
    const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId });
    const isSupabaseMaster = Boolean(supaCtx && supaCtx.masterMode === "supabase");

    if (!masterSheetId || !isSupabaseMaster) {
      return res.status(400).json({
        success: false,
        error: isAdmin ? `Client "${clientName}" is not registered in Supabase.` : `Accounting sync service is not configured for "${clientName}".`
      });
    }

    // 1. Write checkboxes to appropriate range in PLComp
    // If includeUnreconciled: Columns T..Y (range PLComp!T87:Y87)
    // If not includeUnreconciled: Columns F..K (range PLComp!F87:K87)
    const targetCols = isInclUnrec
      ? ["T", "U", "V", "W", "X", "Y"]
      : ["F", "G", "H", "I", "J", "K"];
    const headerRange = isInclUnrec ? "PLComp!T1:Y1" : "PLComp!F1:K1";
    const isPureRelMaster = isSupabaseMaster && supaCtx?.phase9CalcMode === "pure_relational";
    const needHeaderLookup = Boolean(workMonthKey) || selectedMonths.some((m) => !targetCols.includes(String(m || "").trim().toUpperCase()));
    let headers = [];
    if (needHeaderLookup) {
      if (isPureRelMaster) {
        const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
        const plCompGrid = await loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp");
        const cStart = isInclUnrec ? 19 : 5;
        headers = (plCompGrid?.[0] || [])
          .slice(cStart, cStart + 6)
          .map((h) => (typeof h === "number" ? formatSerialDateIfNumeric(h) : (h ?? "")));
      } else {
        const sheetsApi = sheets || (await getSheetsClient());
        const headersResp = await withRetry(() => sheetsApi.spreadsheets.values.get({
          spreadsheetId: masterSheetId,
          range: headerRange,
          valueRenderOption: "FORMATTED_VALUE"
        }));
        headers = headersResp.data.values?.[0] || [];
      }
    }

    const resolvedSelectedCols = [];
    for (const sel of selectedMonths) {
      const raw = String(sel || "").trim();
      const upper = raw.toUpperCase();
      if (targetCols.includes(upper)) {
        if (!resolvedSelectedCols.includes(upper)) resolvedSelectedCols.push(upper);
        continue;
      }
      const targetHdrLabel = /^\d{4}-\d{2}$/.test(raw) ? (eomKeyToMonthStr_(raw) || raw) : raw;
      for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        if (!h) continue;
        const hKey = parseOutgoingsHeaderMonthKey_(h);
        if ((hKey && hKey === raw) || isDateMatchJs_(h, targetHdrLabel)) {
          if (targetCols[i] && !resolvedSelectedCols.includes(targetCols[i])) {
            resolvedSelectedCols.push(targetCols[i]);
          }
          break;
        }
      }
    }

    const checkboxRange = isInclUnrec ? "PLComp!T87:Y87" : "PLComp!F87:K87";
    const checkboxRow = targetCols.map(col => resolvedSelectedCols.includes(col));

    if (!isPureRelMaster) {
      const sheetsApi = sheets || (await getSheetsClient());
      await withRetry(() => sheetsApi.spreadsheets.values.update({
        spreadsheetId: masterSheetId,
        range: checkboxRange,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [checkboxRow] }
      }));
    }

    // 2. Execute pushOutgoings natively
    const gasData = /** @type {any} */ (await pushOutgoingsToClientSheetNative(sheets, supaCtx.clientName || clientName, {
      includeUnreconciled: isInclUnrec,
      ...(isPureRelMaster ? { selectedCheckboxes: checkboxRow } : {}),
    }));
    if (!gasData || gasData.success === false) {
      return res.status(200).json({
        success: false,
        error: isAdmin ? (gasData?.error || "Push outgoings failed") : "Push outgoings failed.",
      });
    }

    // 3. Check quarantined categories and whether the relevant EoM month was pushed
    const targetMonthKeyForQuarantine = workMonthKey ? eomWorkMonthToTargetMonth_(workMonthKey) : "";
    const quarantinedCategories = await loadQuarantinedPLCategoriesForClient({
      sbCtx: supaCtx,
      clientName: supaCtx?.clientName || clientName,
      masterSheetId,
      targetMonthKey: targetMonthKeyForQuarantine,
      sheets,
    }).catch(() => []);

    let markedTaskDone = false;
    let skippedTaskCompleteDueToQuarantine = false;
    let relevantColLetter = null;
    let targetMonthLabel = "";
    if (workMonthKey) {
      const targetMonthKey = targetMonthKeyForQuarantine;
      targetMonthLabel = eomKeyToMonthStr_(targetMonthKey) || "";

      for (let i = 0; i < headers.length; i++) {
        if (headers[i] && isDateMatchJs_(headers[i], targetMonthLabel)) {
          relevantColLetter = targetCols[i];
          break;
        }
      }

      if (relevantColLetter && resolvedSelectedCols.includes(relevantColLetter)) {
        if (quarantinedCategories.length > 0) {
          skippedTaskCompleteDueToQuarantine = true;
        } else {
          markedTaskDone = await autoCompleteLinkedEomTask_(sheets, automationCommanderSheetId, clientName, "push_outgoings", workMonthKey);
          if (!markedTaskDone) {
            markedTaskDone = await autoCompletePlcompTaskByName_(sheets, automationCommanderSheetId, clientName, workMonthKey);
          }
        }
      }
    }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName,
      category: "EOM",
      action: isInclUnrec ? "Pushed Outgoings (incl. unreconciled)" : "Pushed Outgoings",
      summary: `Pushed outgoings for ${clientName} (${(resolvedSelectedCols.length > 0 ? resolvedSelectedCols : selectedMonths).join(", ")})${isInclUnrec ? " [including unreconciled items]" : " [not including unreconciled items]"}${markedTaskDone ? " - EoM task marked Done" : ""}`,
      details: { clientName, selectedMonths, resolvedSelectedCols, includeUnreconciled: isInclUnrec, markedTaskDone, quarantinedCount: quarantinedCategories.length }
    }).catch(e => console.error("PMA log failed:", e));

    const rawPushMsg = gasData.message || (isInclUnrec ? "Outgoings (including unreconciled items) pushed successfully." : "Outgoings pushed successfully.");
    const rawPushWarnings = Array.isArray(gasData.warnings) ? gasData.warnings : [];
    return res.status(200).json({
      success: true,
      message: isAdmin ? rawPushMsg : sanitizeSpreadsheetTerms(rawPushMsg),
      warnings: isAdmin ? rawPushWarnings : rawPushWarnings.map((w) => sanitizeSpreadsheetTerms(String(w || ""))),
      markedTaskDone,
      skippedTaskCompleteDueToQuarantine,
      quarantinedCategories,
      targetMonthLabel
    });
  } catch (err) {
    console.error("❌ eom_push_outgoings error:", err);
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

// ============================================================================
// DEFAULT EOM TASKS (Starting point for new clients during setup)
// ============================================================================

export async function ensureEomDefaultTasksTab_(sheets, spreadsheetId) {
  const key = spreadsheetId || "default";
  if (_verifiedDefaultTasksSheetIds.has(key)) return;
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties.title"
    });
    const exists = meta.data.sheets?.some(s => s.properties?.title === "EomDefaultTasks");
    if (!exists) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: "EomDefaultTasks",
                  gridProperties: { rowCount: 200, columnCount: 10, frozenRowCount: 1 }
                }
              }
            }
          ]
        }
      });
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "EomDefaultTasks!A1:I1",
        valueInputOption: "RAW",
        requestBody: {
          values: [["DefaultTaskId", "TemplateId", "TaskName", "DefaultNotes", "Active", "CreatedAt", "SortOrder", "LinkedFunction", "AlertCategories"]]
        }
      });
    }
    _verifiedDefaultTasksSheetIds.add(key);
  } catch (err) {
    console.warn("[ensureEomDefaultTasksTab_] Note:", err.message);
  }
}

export async function handleEomGetDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const isAdminSession = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, []);
    if (sbState) {
      const templateById = buildJoinedTemplatesMap_(sbState.globalPayload.templates);
      const defaultTasks = (sbState.globalPayload.defaultTasks || [])
        .filter((dt) => dt?.defaultTaskId)
        .map((dt, i) => {
          const template = dt.templateId ? templateById[dt.templateId] : null;
          return {
            defaultTaskId: dt.defaultTaskId,
            templateId: dt.templateId || "",
            taskName: dt.taskName || (template ? template.name : ""),
            name: dt.templateId ? (template ? template.name : "(template deleted)") : (dt.taskName || ""),
            defaultNotes: dt.defaultNotes !== undefined && dt.defaultNotes !== "" ? dt.defaultNotes : (template ? template.defaultNotes : ""),
            active: dt.active !== false,
            createdAt: dt.createdAt || "",
            sortOrder: dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : 1000000 + i,
            linkedFunction: dt.linkedFunction || (template ? template.linkedFunction : ""),
            alertCategories: dt.alertCategories || (template ? template.alertCategories : ""),
          };
        })
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return res.status(200).json({ success: true, defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession) });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [tasksResp, templatesResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
    ]);

    const templateById = {};
    (templatesResp.data.values || []).forEach(r => {
      if (r[0]) {
        templateById[r[0]] = {
          templateId: r[0],
          name: r[1] || "",
          defaultNotes: r[2] || "",
          linkedFunction: r[3] || "",
          active: r[4] !== "FALSE" && r[4] !== false,
          alertCategories: r[6] || "",
        };
      }
    });

    const rows = (tasksResp.data.values || []).filter(r => r[0]);
    const defaultTasks = rows.map((r, i) => {
      const template = r[1] ? templateById[r[1]] : null;
      return {
        defaultTaskId: r[0],
        templateId: r[1] || "",
        taskName: r[2] || (template ? template.name : ""),
        name: r[1] ? (template ? template.name : "(template deleted)") : (r[2] || ""),
        defaultNotes: r[3] !== undefined && r[3] !== "" ? r[3] : (template ? template.defaultNotes : ""),
        active: r[4] !== "FALSE" && r[4] !== false,
        createdAt: r[5] || "",
        sortOrder: r[6] !== undefined && r[6] !== "" ? Number(r[6]) : 1000000 + i,
        linkedFunction: r[7] || (template ? template.linkedFunction : ""),
        alertCategories: r[8] || (template ? template.alertCategories : ""),
      };
    }).sort((a, b) => a.sortOrder - b.sortOrder);

    return res.status(200).json({ success: true, defaultTasks: sanitizeEomTaskListForUser_(defaultTasks, isAdminSession) });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSaveDefaultTask(req, res, sheets) {
  const { automationCommanderSheetId, defaultTaskId, templateId, taskName, defaultNotes, active, sortOrder, linkedFunction, alertCategories } = req.body;
  if (!automationCommanderSheetId || (!templateId && !taskName)) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let resultId = defaultTaskId || "";
    let notFound = false;
    let updatedRecord = null;
    let createdRecord = null;

    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const list = Array.isArray(gp.defaultTasks) ? [...gp.defaultTasks] : [];
      if (defaultTaskId) {
        const idx = list.findIndex((dt) => dt.defaultTaskId === defaultTaskId);
        if (idx === -1) {
          notFound = true;
          return gp;
        }
        const prev = list[idx];
        updatedRecord = {
          defaultTaskId,
          templateId: templateId || "",
          taskName: taskName || "",
          defaultNotes: defaultNotes || "",
          active: active !== false,
          createdAt: prev.createdAt || new Date().toISOString(),
          sortOrder: sortOrder !== undefined ? sortOrder : (prev.sortOrder !== undefined ? prev.sortOrder : (idx + 2) * 10),
          linkedFunction: linkedFunction || "",
          alertCategories: alertCategories || "",
        };
        list[idx] = updatedRecord;
        gp.defaultTasks = list;
        return gp;
      }

      const newId = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const newSortOrder = sortOrder !== undefined ? sortOrder : (list.length + 1) * 10;
      createdRecord = {
        defaultTaskId: newId,
        templateId: templateId || "",
        taskName: taskName || "",
        defaultNotes: defaultNotes || "",
        active: active !== false,
        createdAt: new Date().toISOString(),
        sortOrder: newSortOrder,
        linkedFunction: linkedFunction || "",
        alertCategories: alertCategories || "",
      };
      resultId = newId;
      gp.defaultTasks = [...list, createdRecord];
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (notFound) return res.status(404).json({ success: false, error: "Default task not found" });
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        if (updatedRecord) {
          const rowIdx = rows.findIndex(r => r[0] === updatedRecord.defaultTaskId);
          if (rowIdx !== -1) {
            const sheetRow = rowIdx + 2;
            await withRetry(() => sheets.spreadsheets.values.update({
              spreadsheetId: automationCommanderSheetId,
              range: `EomDefaultTasks!B${sheetRow}:I${sheetRow}`,
              valueInputOption: "RAW",
              requestBody: {
                values: [[
                  updatedRecord.templateId,
                  updatedRecord.taskName,
                  updatedRecord.defaultNotes,
                  updatedRecord.active,
                  updatedRecord.createdAt,
                  updatedRecord.sortOrder,
                  updatedRecord.linkedFunction,
                  updatedRecord.alertCategories,
                ]],
              },
            }));
          }
        } else if (createdRecord) {
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomDefaultTasks!A:I",
            valueInputOption: "RAW",
            requestBody: {
              values: [[
                createdRecord.defaultTaskId,
                createdRecord.templateId,
                createdRecord.taskName,
                createdRecord.defaultNotes,
                createdRecord.active,
                createdRecord.createdAt,
                createdRecord.sortOrder,
                createdRecord.linkedFunction,
                createdRecord.alertCategories,
              ]],
            },
          }));
        }
      });
      return res.status(200).json({ success: true, defaultTaskId: resultId });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
    const rows = resp.data.values || [];

    if (defaultTaskId) {
      const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
      if (rowIdx === -1) return res.status(404).json({ success: false, error: "Default task not found" });
      const sheetRow = rowIdx + 2;
      await withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `EomDefaultTasks!B${sheetRow}:I${sheetRow}`,
        valueInputOption: "RAW",
        requestBody: {
          values: [[
            templateId || "",
            taskName || "",
            defaultNotes || "",
            active !== false,
            rows[rowIdx][5] || new Date().toISOString(),
            sortOrder !== undefined ? sortOrder : (rows[rowIdx][6] || sheetRow * 10),
            linkedFunction || "",
            alertCategories || ""
          ]]
        }
      }));
      return res.status(200).json({ success: true, defaultTaskId });
    }

    const newId = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newSortOrder = sortOrder !== undefined ? sortOrder : (rows.length + 1) * 10;
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: "EomDefaultTasks!A:I",
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          newId,
          templateId || "",
          taskName || "",
          defaultNotes || "",
          active !== false,
          new Date().toISOString(),
          newSortOrder,
          linkedFunction || "",
          alertCategories || ""
        ]]
      }
    }));
    return res.status(200).json({ success: true, defaultTaskId: newId });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomDeleteDefaultTask(req, res, sheets) {
  const { automationCommanderSheetId, defaultTaskId } = req.body;
  if (!automationCommanderSheetId || !defaultTaskId) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let notFound = false;
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const list = Array.isArray(gp.defaultTasks) ? gp.defaultTasks : [];
      const exists = list.some((dt) => dt.defaultTaskId === defaultTaskId);
      if (!exists) {
        notFound = true;
        return gp;
      }
      gp.defaultTasks = list.filter((dt) => dt.defaultTaskId !== defaultTaskId);
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (notFound) return res.status(404).json({ success: false, error: "Default task not found" });
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
        if (rowIdx !== -1) {
          const sheetRow = rowIdx + 2;
          await withRetry(() => sheets.spreadsheets.values.clear({
            spreadsheetId: automationCommanderSheetId,
            range: `EomDefaultTasks!A${sheetRow}:I${sheetRow}`
          }));
        }
      });
      return res.status(200).json({ success: true });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
    const rows = resp.data.values || [];
    const rowIdx = rows.findIndex(r => r[0] === defaultTaskId);
    if (rowIdx === -1) return res.status(404).json({ success: false, error: "Default task not found" });

    const sheetRow = rowIdx + 2;
    await withRetry(() => sheets.spreadsheets.values.clear({
      spreadsheetId: automationCommanderSheetId,
      range: `EomDefaultTasks!A${sheetRow}:I${sheetRow}`
    }));

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomReorderDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId, orderedDefaultTaskIds } = req.body;
  if (!automationCommanderSheetId || !Array.isArray(orderedDefaultTaskIds) || orderedDefaultTaskIds.length === 0) {
    return res.status(400).json({ success: false, error: "Missing orderedDefaultTaskIds" });
  }
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const sortMap = {};
      orderedDefaultTaskIds.forEach((id, idx) => { sortMap[id] = (idx + 1) * 10; });
      gp.defaultTasks = (gp.defaultTasks || []).map((dt) => (
        dt.defaultTaskId in sortMap ? { ...dt, sortOrder: sortMap[dt.defaultTaskId] } : dt
      ));
      return gp;
    }, updatedBy);

    if (didMutate) {
      scheduleSheetMirrorBg_(async () => {
        if (!sheets) return;
        await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
        const resp = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" }));
        const rows = resp.data.values || [];
        const rowIndexById = {};
        rows.forEach((r, idx) => { if (r[0]) rowIndexById[r[0]] = idx; });
        const writes = [];
        orderedDefaultTaskIds.forEach((id, index) => {
          if (id in rowIndexById) {
            const sheetRow = rowIndexById[id] + 2;
            writes.push({ range: `EomDefaultTasks!G${sheetRow}`, values: [[(index + 1) * 10]] });
          }
        });
        if (writes.length > 0) {
          await withRetry(() => sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: automationCommanderSheetId,
            requestBody: { valueInputOption: "RAW", data: writes },
          }));
        }
      });
      return res.status(200).json({ success: true });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" });
    const rows = resp.data.values || [];
    const rowIndexById = {};
    rows.forEach((r, idx) => { if (r[0]) rowIndexById[r[0]] = idx; });

    const writes = [];
    orderedDefaultTaskIds.forEach((id, index) => {
      if (id in rowIndexById) {
        const sheetRow = rowIndexById[id] + 2;
        writes.push({
          range: `EomDefaultTasks!G${sheetRow}`,
          values: [[(index + 1) * 10]]
        });
      }
    });

    if (writes.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: automationCommanderSheetId,
        requestBody: { valueInputOption: "RAW", data: writes }
      });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function handleEomSeedDefaultTasksFromTemplates(req, res, sheets) {
  const { automationCommanderSheetId } = req.body;
  if (!automationCommanderSheetId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  const sessionUser = getSessionUser(req);
  const updatedBy = sessionUser?.email || "System";
  try {
    let addedRecords = [];
    const didMutate = await mutateEomGlobalPayload_(sheets, automationCommanderSheetId, (gp) => {
      const existing = Array.isArray(gp.defaultTasks) ? gp.defaultTasks : [];
      const existingTemplateIds = new Set(existing.filter((dt) => dt.defaultTaskId && dt.templateId).map((dt) => dt.templateId));
      const activeTemplates = (gp.templates || [])
        .filter((t) => t.templateId && t.active !== false)
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0));

      let sortCounter = (existing.length + 1) * 10;
      const nowIso = new Date().toISOString();
      const added = [];
      for (const t of activeTemplates) {
        if (!existingTemplateIds.has(t.templateId)) {
          const id = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          added.push({
            defaultTaskId: id,
            templateId: t.templateId,
            taskName: t.name || "",
            defaultNotes: t.defaultNotes || "",
            active: true,
            createdAt: nowIso,
            sortOrder: sortCounter,
            linkedFunction: t.linkedFunction || "",
            alertCategories: t.alertCategories || "",
          });
          sortCounter += 10;
        }
      }
      addedRecords = added;
      gp.defaultTasks = [...existing, ...added];
      return gp;
    }, updatedBy);

    if (didMutate) {
      if (addedRecords.length > 0) {
        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomDefaultTasks!A:I",
            valueInputOption: "RAW",
            requestBody: {
              values: addedRecords.map((dt) => [
                dt.defaultTaskId,
                dt.templateId,
                dt.taskName,
                dt.defaultNotes,
                dt.active,
                dt.createdAt,
                dt.sortOrder,
                dt.linkedFunction,
                dt.alertCategories,
              ]),
            },
          }));
        });
      }
      return res.status(200).json({ success: true, seededCount: addedRecords.length });
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [templatesResp, existingResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomTemplates!A2:H1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
    ]);

    const existingRows = existingResp.data.values || [];
    const existingTemplateIds = new Set(existingRows.filter(r => r[0] && r[1]).map(r => r[1]));

    const templates = (templatesResp.data.values || [])
      .filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false))
      .sort((a, b) => (Number(a[7]) || 0) - (Number(b[7]) || 0));

    const newRows = [];
    let sortCounter = (existingRows.length + 1) * 10;
    for (const t of templates) {
      if (!existingTemplateIds.has(t[0])) {
        const id = `deftask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        newRows.push([
          id,
          t[0], // templateId
          t[1] || "", // taskName
          t[2] || "", // defaultNotes
          true,
          new Date().toISOString(),
          sortCounter,
          t[3] || "", // linkedFunction
          t[6] || ""  // alertCategories
        ]);
        sortCounter += 10;
      }
    }

    if (newRows.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomDefaultTasks!A:I",
        valueInputOption: "RAW",
        requestBody: { values: newRows }
      });
    }

    return res.status(200).json({ success: true, seededCount: newRows.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}

export async function applyDefaultEomTasksToClient_(sheets, automationCommanderSheetId, clientName) {
  if (!automationCommanderSheetId || !clientName) return { success: false, appliedCount: 0 };
  try {
    const sbState = await getEomSupabaseState_(sheets, automationCommanderSheetId, [], { bypassCache: true });
    if (sbState) {
      const activeDefaults = (sbState.globalPayload.defaultTasks || [])
        .filter((dt) => dt?.defaultTaskId && dt.active !== false)
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0));
      if (activeDefaults.length === 0) return { success: true, appliedCount: 0, reason: "No active default tasks configured." };

      let rowsToAppend = [];
      await mutateEomClientDefinitions_(sheets, automationCommanderSheetId, clientName, (clientExisting) => {
        const existingTemplateIds = new Set(clientExisting.filter((t) => t.templateId).map((t) => t.templateId));
        const existingCustomNames = new Set(
          clientExisting
            .filter((t) => !t.templateId && (t.taskName || t.name))
            .map((t) => String(t.taskName || t.name).trim().toLowerCase())
        );

        const nextList = [...clientExisting];
        const pendingRows = [];
        let startSort = (clientExisting.length + 1) * 10;
        const nowIso = new Date().toISOString();

        for (const dt of activeDefaults) {
          const templateId = dt.templateId || "";
          const taskName = dt.taskName || "";
          const defaultNotes = dt.defaultNotes || "";
          const sortOrder = dt.sortOrder !== undefined && dt.sortOrder !== "" && dt.sortOrder !== null ? Number(dt.sortOrder) : startSort;

          if (templateId && existingTemplateIds.has(templateId)) continue;
          if (!templateId && taskName && existingCustomNames.has(taskName.trim().toLowerCase())) continue;

          const newTaskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          nextList.push({
            taskId: newTaskId,
            clientName,
            templateId,
            taskName,
            clientNotes: defaultNotes,
            active: true,
            createdAt: nowIso,
            sortOrder,
          });
          pendingRows.push([newTaskId, clientName, templateId, taskName, defaultNotes, true, nowIso, sortOrder]);
          startSort += 10;
        }
        rowsToAppend = pendingRows;
        return nextList;
      }, "apply_default_tasks");

      if (rowsToAppend.length > 0) {
        scheduleSheetMirrorBg_(async () => {
          if (!sheets) return;
          await withRetry(() => sheets.spreadsheets.values.append({
            spreadsheetId: automationCommanderSheetId,
            range: "EomClientTasks!A:H",
            valueInputOption: "RAW",
            requestBody: { values: rowsToAppend }
          }));
        });
      }
      return { success: true, appliedCount: rowsToAppend.length };
    }

    await ensureEomDefaultTasksTab_(sheets, automationCommanderSheetId);
    const [defaultsResp, clientTasksResp] = await Promise.all([
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomDefaultTasks!A2:I1000" })),
      withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: automationCommanderSheetId, range: "EomClientTasks!A2:H5000" })),
    ]);

    const activeDefaults = (defaultsResp.data.values || [])
      .filter(r => r[0] && (r[4] !== "FALSE" && r[4] !== false))
      .sort((a, b) => (Number(a[6]) || 0) - (Number(b[6]) || 0));

    if (activeDefaults.length === 0) return { success: true, appliedCount: 0, reason: "No active default tasks configured." };

    const clientExisting = (clientTasksResp.data.values || []).filter(r => r[0] && r[1] === clientName);
    const existingTemplateIds = new Set(clientExisting.filter(r => r[2]).map(r => r[2]));
    const existingCustomNames = new Set(clientExisting.filter(r => !r[2] && r[3]).map(r => r[3].trim().toLowerCase()));

    const rowsToAppend = [];
    let startSort = (clientExisting.length + 1) * 10;
    for (const dt of activeDefaults) {
      const templateId = dt[1] || "";
      const taskName = dt[2] || "";
      const defaultNotes = dt[3] || "";
      const sortOrder = dt[6] !== undefined && dt[6] !== "" ? Number(dt[6]) : startSort;

      // Skip if already assigned to this client
      if (templateId && existingTemplateIds.has(templateId)) continue;
      if (!templateId && taskName && existingCustomNames.has(taskName.trim().toLowerCase())) continue;

      const newTaskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      rowsToAppend.push([
        newTaskId,
        clientName,
        templateId,
        taskName,
        defaultNotes,
        true,
        new Date().toISOString(),
        sortOrder
      ]);
      startSort += 10;
    }

    if (rowsToAppend.length > 0) {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: automationCommanderSheetId,
        range: "EomClientTasks!A:H",
        valueInputOption: "RAW",
        requestBody: { values: rowsToAppend }
      }));
    }

    return { success: true, appliedCount: rowsToAppend.length };
  } catch (err) {
    console.error(`[applyDefaultEomTasksToClient_] Error for ${clientName}:`, err);
    return { success: false, error: err.message, appliedCount: 0 };
  }
}

export async function handleEomApplyDefaultTasks(req, res, sheets) {
  const { automationCommanderSheetId, clientName } = req.body;
  if (!automationCommanderSheetId || !clientName) return res.status(400).json({ success: false, error: "Missing required fields" });
  const sessionUser = getSessionUser(req);
  if (sessionUser && !sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client." });
  }
  try {
    const result = await applyDefaultEomTasksToClient_(sheets, automationCommanderSheetId, clientName);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: eomErrorMsg_(req, err) });
  }
}
