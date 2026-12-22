// Split module from workspaces.js (workspacesJobsService.js)
import { waitUntil } from "@vercel/functions";
import { withRetry, extractSheetIdFromUrl, colIndexToLetter, getSheetGid } from "./sheetsClient.js";
import { getToleranceValues } from "./sharedHelpers.js";
import {
  isPlaceholderInvoice,
  isDraftInvoice,
  isPlaceholderExpense,
  formatInvoiceRefForSheet,
  stripSheetTextEscape,
  formatTextForSheetUserEntered,
  toSheetDateFormat,
  parseSheetDate,
  validateDateRange,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  formatJobEndDateDisplay,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  getJobCostingRowFormulasLetterMap,
  buildJobRowClearAndRestorePlan,
  formatLikelihood,
  normalizeLikelihoodInput,
  isVariableRetainerRow,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  resolveEditableJobSheetMeta,
  normalizeClientJobCreationOrigin,
  sanitizeSpreadsheetTerms,
  DEFAULT_DIRECT_COST_VAT,
  parseDefaultDirectCostVat,
  sanitizeInheritedPlaceholderDefaults,
  resolveDirectCostPlaceholderVat,
} from "../utils/helpers.js";
import {
  sanitizeFormulaInput,
  resolveClientNameBySheetId,
  resolveClientSheetIdByClientName,
  resolveMasterSheetIdByClientName,
  assertSetupClientSheetBinding,
  unwrapSheetId,
} from "./userPermissions.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveEffectiveJobWriteCol_, shouldStampJobCostingFormulaCol_ } from "./formulaOverrideHelper.js";
import { getSessionUser } from "./authService.js";
import { redisClient } from "./redisClient.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  invalidateMasterEngineCache,
} from "./masterEngineService.js";
import {
  getClientRelationalJobsLookup,
  resolveAuthoritativeJobAnchor,
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  extractJobAddedMeta,
} from "./relationalJobsService.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import {
  markPipelineCopiedDirect,
  updateJobFieldDirect,
  updateJobFieldsDirect,
  addNewJobDirect,
  deleteJobDirect,
  createJobFromInvoiceDirect,
  markPipelineAlreadyConfirmedDirect,
  hasLockedInvoiceChangesForCrmDirect_,
  reconcileAndPersistJobSlotsDirect_,
  remapNormResForResponse_,
} from "./relationalWorkspaceService.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalKeyInfoContext,
} from "./relationalFinancialViewHelper.js";
import { recomputeClientComparisonsInSupabase } from "./masterSyncEngine.js";
import {
  buildDirectCostsJobsDirectFromBundle,
  buildInvoiceJobsDirectFromBundle,
  buildAllClientJobsDirectFromBundle,
} from "./relationalJobReadService.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { resolveAssignedAlertsInMemoryAndCache, reopenUnassignedAlertsInMemory } from "./alertState.js";
import {
  provisionRetainerChildRows_,
  buildRetainerChildRowsWritePlan,
  groupAndCollapseRetainerChildRows_,
  executeChangeRetainerEndDate,
  executeChangeRetainerStartDate,
  createVariableRetainerSeries_,
} from "./retainers.js";
import { createFixedRetainerJobDirect } from "./relationalRetainersService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadClientCrmOverrides, serializeCrmOverridesForClient } from "./crmOverridesService.js";
import { canUserOverrideCrm, extractCrmFieldMappingsFromTki, resolveCrmFieldLocksForClient, resolveCrmTabFieldLocks, resolveCrmFieldKeyForCol } from "../utils/crmSyncPermissions.js";
import {
  getPendingJobFieldOverlay_,
  applyPendingJobFieldOverlayToJobs_,
  resolveMasterSheetIdForClient_,
  resolveFullJobRowGroup_,
  adjustJobInvoicePlaceholders_,
  adjustJobExpensePlaceholders_,
  insertChildJobRow_,
  generateAutoPlaceholderRef_,
  recordPendingJobFieldOverlay_,
  clearPendingJobFieldOverlay_,
  hasNonZeroMoney_,
  resetInvoiceSlotFormatting_,
  calculateRevenueSplit,
  getAllClients,
  runAdjustAndNormalizeJobSlots_,
  mergeSlotBatchWrites_,
  ungroupTrailingEmptyProjectRows_,
  ungroupClearedProjectRowsIfNeeded_,
  applySlotNoteAndFormattingRelocations_,
} from "./workspacesShared.js";

const _inFlightSharedJobsRaw = new Map();

/**
 * Shared raw Confirmed (+ optional Pipeline) and KeyInfo loader for PMA endpoints.
 * Deduplicates Confirmed!A1:DD and KeyInfo reads in L1 memory across Jobs, Invoices, Direct Costs, and Retainers.
 * Stored strictly in L1 memoryCache (never remote Redis) to avoid saturating the Redis TCP socket.
 */
export async function getSharedClientConfirmedAndKeyInfo(
  sheets,
  rawSheetId,
  { includePipeline = false, bypassCache = false, keyInfoOnly = false, _forceFinancialsReadMode = null } = {}
) {
  const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(rawSheetId) || rawSheetId);
  const forceFinMode =
    _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
      ? _forceFinancialsReadMode
      : null;
  const sharedKey = forceFinMode
    ? `${keyInfoOnly ? `pulse:pma:shared_jobs_keyinfo:${sheetIdClean}` : `pulse:pma:shared_jobs_raw:${sheetIdClean}`}::${forceFinMode}`
    : (keyInfoOnly
      ? `pulse:pma:shared_jobs_keyinfo:${sheetIdClean}`
      : `pulse:pma:shared_jobs_raw:${sheetIdClean}`);

  if (!bypassCache) {
    const cached = memoryCache.get(sharedKey);
    if (keyInfoOnly) {
      if (cached && cached.accountingTool !== undefined && cached.externalSheetLinkingEnabled !== undefined) return cached;
    } else if (cached && Array.isArray(cached.confRows) && cached.externalSheetLinkingEnabled !== undefined && (!includePipeline || cached.hasPipeline)) {
      return cached;
    }
  }

  const inFlightAll = !keyInfoOnly && !forceFinMode ? _inFlightSharedJobsRaw.get(`${sheetIdClean}:all`) : null;
  if (inFlightAll && !bypassCache) {
    return inFlightAll;
  }
  const inFlightKey = `${sheetIdClean}:${keyInfoOnly ? "ki" : (includePipeline ? "all" : "conf")}${forceFinMode ? `:${forceFinMode}` : ""}`;
  if (_inFlightSharedJobsRaw.has(inFlightKey) && !bypassCache) {
    return _inFlightSharedJobsRaw.get(inFlightKey);
  }

  const fetchPromise = (async () => {
    const sbCtxForKi = keyInfoOnly
      ? await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    if (keyInfoOnly && (sbCtxForKi?.gridStorageRetired === true || canUseRelationalFinancialViewReads(sbCtxForKi, forceFinMode))) {
      const kiCtx = await loadRelationalKeyInfoContext(sbCtxForKi).catch(() => null);
      if (kiCtx) {
        let accountingTool = kiCtx.accountingTool || "None";
        if ((accountingTool === "None" || !accountingTool) && redisClient?.isOpen && sbCtxForKi?.clientName) {
          try {
            const normKey = String(sbCtxForKi.clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
            const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
            if (rawCfg) {
              const parsedCfg = JSON.parse(rawCfg);
              if (parsedCfg?.accountingTool) accountingTool = parsedCfg.accountingTool;
            }
          } catch (_) { }
        }
        const sharedPayload = {
          confRows: [],
          pipeRows: [],
          hasPipeline: false,
          revFocus: kiCtx.revenueFocus || "Revenue",
          directCostsMode: kiCtx.directCostsMode || "Contractors",
          productLines: Array.isArray(kiCtx.productLines) ? kiCtx.productLines : [],
          leadSources: Array.isArray(kiCtx.leadSources) ? kiCtx.leadSources : [],
          accountingTool,
          crmTool: kiCtx.crmTool || "None",
          crmDrives: kiCtx.crmDrives || "NA",
          noEndDateRetainerMonths: kiCtx.noEndDateRetainerMonths || 18,
          jobCostingStyle: kiCtx.jobCostingStyle || "Standard",
          standardChargeOutRate: Number(kiCtx.standardChargeOutRate) || 0,
          contractorDayRate: Number(kiCtx.contractorDayRate) || 0,
          splitMethod: kiCtx.splitMethod || "EvenByMonth",
          splitEnabled: Boolean(kiCtx.splitEnabled),
          retainerDur: kiCtx.retainerDur || "Raw date rounding",
          externalSheetLinkingEnabled: Boolean(kiCtx.externalSheetLinkingEnabled),
        };
        if (!forceFinMode) memoryCache.set(sharedKey, sharedPayload, 120);
        return sharedPayload;
      }
    }

    const targetConfMaxRow = 2500;
    const targetPipeMaxRow = 1000;

    const ranges = [
      ...(keyInfoOnly ? [] : [`Confirmed!A1:DD${targetConfMaxRow}`]),
      ...(!keyInfoOnly && includePipeline ? [`Pipeline!A1:DD${targetPipeMaxRow}`] : []),
      "KeyInfo!B15",
      "KeyInfo!D8",
      "KeyInfo!C23:C26",
      "KeyInfo!G32:G75",
      "KeyInfo!Q4",
      "KeyInfo!Q8:Q9",
      "KeyInfo!D18",
      "KeyInfo!D11:D13",
      "KeyInfo!D15:D16",
      "KeyInfo!F18",
      "KeyInfo!I3",
    ];

    let confRows = [];
    let pipeRows = [];
    let revFocus = "Revenue";
    let rawDcMode = "Contractors";
    let productLines = [];
    let leadSources = [];
    let accountingTool = "None";
    let crmTool = "None";
    let crmDrives = "NA";
    let noEndDateRetainerMonths = 18;
    let jobCostingStyle = "Standard";
    let standardChargeOutRate = 0;
    let contractorDayRate = 0;
    let splitMethod = "EvenByMonth";
    let splitEnabled = false;
    let retainerDur = "Raw date rounding";
    let externalSheetLinkingEnabled = false;

    const offset = keyInfoOnly ? 0 : (includePipeline ? 2 : 1);

    try {
      const batchResp = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetIdClean,
        ranges,
        valueRenderOption: "FORMATTED_VALUE",
      });
      const vRanges = batchResp.data.valueRanges || [];
      confRows = keyInfoOnly ? [] : (vRanges[0]?.values || []);
      pipeRows = !keyInfoOnly && includePipeline ? vRanges[1]?.values || [] : [];
      revFocus = String(vRanges[offset]?.values?.[0]?.[0] || "Revenue").trim();
      rawDcMode = String(vRanges[offset + 1]?.values?.[0]?.[0] || "Contractors").trim();
      productLines = (vRanges[offset + 2]?.values || []).flat().map((v) => String(v || "").trim()).filter(Boolean);
      leadSources = (vRanges[offset + 3]?.values || []).flat().map((v) => String(v || "").trim()).filter(Boolean);
      if (vRanges[offset + 4]?.values?.[0]?.[0]) accountingTool = String(vRanges[offset + 4].values[0][0]).trim();
      if (vRanges[offset + 5]?.values?.[0]?.[0]) crmTool = String(vRanges[offset + 5].values[0][0]).trim();
      if (vRanges[offset + 5]?.values?.[1]?.[0]) crmDrives = String(vRanges[offset + 5].values[1][0]).trim();
      const parsedD18 = parseInt(String(vRanges[offset + 6]?.values?.[0]?.[0] || "").trim(), 10);
      if (!isNaN(parsedD18) && parsedD18 > 0) noEndDateRetainerMonths = parsedD18;
      const d11Data = vRanges[offset + 7]?.values || [];
      if (d11Data?.[0]?.[0]) jobCostingStyle = String(d11Data[0][0]).trim();
      if (d11Data?.[1]?.[0] !== undefined) standardChargeOutRate = parseFloat(String(d11Data[1][0]).replace(/[£$€,\s]/g, "")) || 0;
      if (d11Data?.[2]?.[0] !== undefined) contractorDayRate = parseFloat(String(d11Data[2][0]).replace(/[£$€,\s]/g, "")) || 0;
      const d15Data = vRanges[offset + 8]?.values || [];
      if (d15Data?.[0]?.[0]) splitMethod = String(d15Data[0][0]).trim();
      splitEnabled = String(d15Data?.[1]?.[0] || "").trim().toLowerCase() === "yes";
      if (vRanges[offset + 9]?.values?.[0]?.[0]) retainerDur = String(vRanges[offset + 9].values[0][0]).trim();
      externalSheetLinkingEnabled = String(vRanges[offset + 10]?.values?.[0]?.[0] || "").trim().toLowerCase() === "yes";
    } catch (_) {
      if (!keyInfoOnly) {
        try {
          const cResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A1:DD${targetConfMaxRow}`,
            valueRenderOption: "FORMATTED_VALUE",
          });
          confRows = cResp.data.values || [];
        } catch (_) { }
        if (includePipeline) {
          try {
            const pResp = await sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `Pipeline!A1:DD${targetPipeMaxRow}`,
              valueRenderOption: "FORMATTED_VALUE",
            });
            pipeRows = pResp.data.values || [];
          } catch (_) { }
        }
      }
    }

    // Automatic overflow check for Confirmed (2501..5000)
    if (
      !keyInfoOnly &&
      confRows.length >= targetConfMaxRow &&
      Boolean(confRows[targetConfMaxRow - 1]?.[0] || confRows[targetConfMaxRow - 1]?.[1])
    ) {
      try {
        const r = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!A${targetConfMaxRow + 1}:DD5000`,
          valueRenderOption: "FORMATTED_VALUE",
        });
        if (r.data?.values?.length) confRows = [...confRows, ...r.data.values];
      } catch (_) { }
    }

    if ((accountingTool === "None" || !accountingTool) && redisClient?.isOpen) {
      try {
        const sbCtxFallback = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
        const clientNameMatch = sbCtxFallback?.clientName || confRows[1]?.[0] || pipeRows[1]?.[0] || "";
        if (clientNameMatch) {
          const normKey = String(clientNameMatch).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
          const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
          if (rawCfg) {
            const parsedCfg = JSON.parse(rawCfg);
            if (parsedCfg?.accountingTool) accountingTool = parsedCfg.accountingTool;
          }
        }
      } catch (_) { }
    }

    const directCostsMode =
      revFocus.toLowerCase() === "income"
        ? "Pass-through"
        : rawDcMode === "Pass-through"
          ? "Pass-through"
          : "Contractors";

    const existing = memoryCache.get(sharedKey);
    const finalPipeRows = includePipeline ? pipeRows : existing?.pipeRows || [];
    const hasPipeline = Boolean(includePipeline || existing?.hasPipeline);

    const sharedPayload = {
      confRows,
      pipeRows: finalPipeRows,
      hasPipeline,
      revFocus,
      directCostsMode,
      productLines,
      leadSources,
      accountingTool,
      crmTool,
      crmDrives,
      noEndDateRetainerMonths,
      jobCostingStyle,
      standardChargeOutRate,
      contractorDayRate,
      splitMethod,
      splitEnabled,
      retainerDur,
      externalSheetLinkingEnabled,
    };

    if (!forceFinMode) memoryCache.set(sharedKey, sharedPayload, 120);
    return sharedPayload;
  })();

  _inFlightSharedJobsRaw.set(inFlightKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    _inFlightSharedJobsRaw.delete(inFlightKey);
  }
}

function enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum) {
  if (!relJob || !Array.isArray(jobRows)) return;
  for (const r of jobRows) {
    const rowOffset = Number(r.rowNum) - parentRowNum;
    if (r.isParent) {
      r.jobUuid = relJob.id;
      r.retainerSeriesId = relJob.retainer_series_id || null;
    } else if (rowOffset > 0 && relLookup?.retainerPeriodsByJobOffset) {
      const pRec = relLookup.retainerPeriodsByJobOffset.get(`${relJob.id}:${rowOffset}`);
      if (pRec?.id) r.retainerPeriodId = pRec.id;
    }
    if (Array.isArray(r.invoiceSlots)) {
      r.invoiceSlots = r.invoiceSlots.map((slot) => {
        const relInv = relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relInv
          ? { ...slot, invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null }
          : slot;
      });
    }
    if (Array.isArray(r.expenseSlots)) {
      r.expenseSlots = r.expenseSlots.map((slot) => {
        const relExp = relLookup.expensesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relExp
          ? { ...slot, expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null }
          : slot;
      });
    }
  }
}

export function sortAssignmentJobsByRelevance_(jobs = [], parseDateFn = parseSheetDate) {
  const now = new Date();
  const endOfCurrentMonthMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
  return [...jobs].sort((a, b) => {
    const da = parseDateFn(a.rows?.[0]?.startDate || a.startDate);
    const db = parseDateFn(b.rows?.[0]?.startDate || b.startDate);
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    const ta = da.getTime();
    const tb = db.getTime();
    const aFuture = ta > endOfCurrentMonthMs;
    const bFuture = tb > endOfCurrentMonthMs;
    if (aFuture !== bFuture) return aFuture ? 1 : -1;
    // Active / past jobs: most recent first; future forecast jobs: nearest future first
    return aFuture ? (ta - tb) : (tb - ta);
  });
}

export async function handleGetDirectCostsJobs(req, res, sheets) {
  const { clientSheetId, showAll, bypassCache, _forceJobsReadMode, _forceStage1ReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const effectiveStage1Mode = _forceStage1ReadMode || sbCtx?.stage1ReadMode || "legacy_grid";
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const isProbe = Boolean(_forceJobsReadMode || _forceStage1ReadMode);
    const cacheKey = isProbe
      ? `pulse:pma:direct_costs_jobs:${sheetIdClean}:probe:${_forceJobsReadMode || "auto"}:${effectiveStage1Mode}:${showAll ? "all" : "active"}`
      : `pulse:pma:direct_costs_jobs:${sheetIdClean}:${effectiveStage1Mode}:${showAll ? "all" : "active"}`;

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || isProbe),
      l1TtlSecs: 120,
      redisTtlSecs: isProbe ? 10 : 86400,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.directCostsMode !== undefined && c.schemaV === 2,
      fetchFreshFn: async () => {
        let rows = [];
        let directCostsMode = "Contractors";
        let relLookup = null;
        let preloadedBundle = null;
        let sharedKiMeta = null;
        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });
        const crmMetaPromise = sbCtx?.clientId
          ? Promise.all([
              loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
              loadClientCrmOverrides(sbCtx.clientId).catch(() => new Map()),
            ])
          : Promise.resolve([null, new Map()]);

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
          ]);
          const isPureRel =
            sbCtx.phase8Mode === "pure_relational" ||
            sbCtx.phase9CalcMode === "pure_relational" ||
            sbCtx.storageMode === "pure_relational" ||
            Boolean(sbCtx.gridStorageRetired);
          if (relBundle && (relBundle.tabHeaders?.Confirmed || isPureRel || (relBundle.jobsByTab?.Confirmed?.length > 0))) {
            preloadedBundle = relBundle;
            sharedKiMeta = sharedKi;
            directCostsMode = sharedKi.directCostsMode || "Contractors";
            if (effectiveStage1Mode === "pure_entity") {
              const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));
              return buildDirectCostsJobsDirectFromBundle(relBundle, {
                showAll: Boolean(showAll),
                sharedMeta: { directCostsMode },
                extLinksMap,
              });
            }
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }).rows;
            relLookup = relBundle.relLookup || null;
          } else {
            const shared = await getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            });
            rows = shared.confRows || [];
            directCostsMode = shared.directCostsMode || "Contractors";
          }
        } else {
          const [shared, fetchedLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational" ? getClientRelationalJobsLookup(sbCtx).catch(() => null) : Promise.resolve(null),
          ]);
          rows = shared.confRows || [];
          directCostsMode = shared.directCostsMode || "Contractors";
          relLookup = fetchedLookup;
        }
        const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));

        const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
        const parseSheetDateLocal = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };
        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";
        const buildRowData = (rowNum, row, isParent) => ({
          rowNum, isParent,
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          rechargedExpenses: colVal(row, 17),
          splitStr: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), startDate: colVal(row, 37), endDate: colVal(row, 38),
          leftToInvoice: colVal(row, 74),
          likelihood: null, copiedToConf: null,
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n, amount: colVal(row, base), ref: colVal(row, base + 1), sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3), status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: colVal(row, base + 5), costMonth: colVal(row, base + 6), highlighted: false
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n, description: colVal(row, base), amount: colVal(row, base + 1), vat: colVal(row, base + 2),
              date: colVal(row, base + 3), daysToPay: colVal(row, base + 4), status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6), highlighted: false
            };
          }),
        });

        const jobs = [];
        let ri = 1;
        while (ri < rows.length) {
          const row = rows[ri] || [];
          const client = String(row[0] || "").trim();
          const jobName = String(row[1] || "").trim();
          const budgetNum = parseFloat(String(row[33] || "").replace(/[£$€,\s]/g, "")) || 0;
          if (!client && !jobName) { ri++; continue; }

          const parentRowNum = ri + 1;
          const jobRows = [buildRowData(parentRowNum, row, true)];
          let cj = ri + 1;
          while (cj < rows.length) {
            const next = rows[cj] || [];
            const nc = String(next[0] || "").trim();
            const nj = String(next[1] || "").trim();
            const nRevenue = String(next[32] || "").trim();
            const nBudget = parseFloat(String(next[33] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nStart = String(next[37] || "").trim();
            if (nc === client && nj === jobName && !nRevenue && !nBudget && !nStart) {
              jobRows.push(buildRowData(cj + 1, next, false));
              cj++;
            } else {
              break;
            }
          }
          ri = cj;

          let realCostsTotal = 0;
          let hasAnyExpenses = false;
          for (const jr of jobRows) {
            for (const slot of jr.expenseSlots) {
              const isReal = (slot.transactionId || slot.description) && !isPlaceholderExpense(slot);
              if (isReal) {
                realCostsTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
                hasAnyExpenses = true;
              } else if (slot.amount || slot.description || slot.transactionId) {
                hasAnyExpenses = true;
              }
            }
          }
          const unreceivedCosts = budgetNum - realCostsTotal;

          const hasDirectCosts = budgetNum > 0 || hasAnyExpenses;
          const parentStart = parseSheetDateLocal(row[37]);
          const parentEnd = parseSheetDateLocal(row[38]);
          let hasRecentDate = (parentStart && parentStart >= sixMonthsAgo) || (parentEnd && parentEnd >= sixMonthsAgo);
          if (!hasRecentDate) {
            for (const jr of jobRows) {
              const rStart = parseSheetDateLocal(jr.startDate);
              const rEnd = parseSheetDateLocal(jr.endDate);
              if ((rStart && rStart >= sixMonthsAgo) || (rEnd && rEnd >= sixMonthsAgo)) {
                hasRecentDate = true;
                break;
              }
              for (const slot of jr.expenseSlots) {
                const sDate = parseSheetDateLocal(slot.date);
                if (sDate && sDate >= sixMonthsAgo) {
                  hasRecentDate = true;
                  break;
                }
              }
              if (hasRecentDate) break;
            }
          }

          const passesFilter = showAll ? true : (hasDirectCosts && hasRecentDate);
          if (passesFilter) {
            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`Confirmed:${parentRowNum}`] || null;
            if (relJob) enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
            if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            if (isVarRet && jobRows[0]) {
              jobRows[0].isVariableRetainer = true;
              if (vrMeta) jobRows[0].varRetainerMeta = vrMeta;
            }
            jobs.push({
              client,
              jobName,
              projectCode: row[2] || "",
              isJobCosting,
              ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || null } : {}),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows,
              unreceivedCosts,
            });
          }
        }

        const sortedJobs = sortAssignmentJobsByRelevance_(jobs, parseSheetDateLocal);

        const payload = { success: true, schemaV: 2, jobs: sortedJobs, directCostsMode };
        if (effectiveStage1Mode === "shadow_entity" && preloadedBundle) {
          try {
            const directRes = buildDirectCostsJobsDirectFromBundle(preloadedBundle, {
              showAll: Boolean(showAll),
              sharedMeta: { directCostsMode: sharedKiMeta?.directCostsMode || directCostsMode },
              extLinksMap,
            });
            if (directRes.jobs.length !== payload.jobs.length) {
              console.warn(`[Stage1 shadow] direct_costs_jobs count mismatch for ${sbCtx?.clientName || sheetIdClean}: legacy=${payload.jobs.length}, direct=${directRes.jobs.length}`);
            }
          } catch (shadowErr) {
            console.warn(`[Stage1 shadow] direct_costs_jobs compare error:`, shadowErr?.message);
          }
        }
        return payload;
      },
    });

    return res.status(200).json(result.data);
  } catch (err) {
    console.error("❌ get_direct_costs_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetInvoiceJobs(req, res, sheets) {
  const { clientSheetId, showAll, bypassCache, _forceJobsReadMode, _forceStage1ReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const effectiveStage1Mode = _forceStage1ReadMode || sbCtx?.stage1ReadMode || "legacy_grid";
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const isProbe = Boolean(_forceJobsReadMode || _forceStage1ReadMode);
    const cacheKey = isProbe
      ? `pulse:pma:invoice_jobs:${sheetIdClean}:probe:${_forceJobsReadMode || "auto"}:${effectiveStage1Mode}:${showAll ? "all" : "active"}`
      : `pulse:pma:invoice_jobs:${sheetIdClean}:${effectiveStage1Mode}:${showAll ? "all" : "active"}`;

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || isProbe),
      l1TtlSecs: 120,
      redisTtlSecs: isProbe ? 10 : 86400,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.hasAccountingIntegration !== undefined && c.schemaV === 2,
      fetchFreshFn: async () => {
        let shared = null;
        let rows = [];
        let relLookup = null;
        let preloadedBundle = null;
        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });
        const crmMetaPromise = sbCtx?.clientId
          ? Promise.all([
              loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
              loadClientCrmOverrides(sbCtx.clientId).catch(() => new Map()),
            ])
          : Promise.resolve([null, new Map()]);

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
          ]);
          const isPureRel =
            sbCtx.phase8Mode === "pure_relational" ||
            sbCtx.phase9CalcMode === "pure_relational" ||
            sbCtx.storageMode === "pure_relational" ||
            Boolean(sbCtx.gridStorageRetired);
          if (relBundle && (relBundle.tabHeaders?.Confirmed || isPureRel || (relBundle.jobsByTab?.Confirmed?.length > 0))) {
            shared = sharedKi;
            preloadedBundle = relBundle;
            if (effectiveStage1Mode === "pure_entity") {
              const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));
              return buildInvoiceJobsDirectFromBundle(relBundle, {
                showAll: Boolean(showAll),
                sharedMeta: {
                  accountingTool: sharedKi?.accountingTool || "None",
                  crmTool: sharedKi?.crmTool || "None",
                  crmDrives: sharedKi?.crmDrives || "NA",
                },
                extLinksMap,
              });
            }
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }).rows;
            relLookup = relBundle.relLookup || null;
          } else {
            shared = await getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            });
            rows = shared.confRows || [];
          }
        } else {
          const [sharedRaw, fetchedLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: false,
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational" ? getClientRelationalJobsLookup(sbCtx).catch(() => null) : Promise.resolve(null),
          ]);
          shared = sharedRaw;
          rows = shared.confRows || [];
          relLookup = fetchedLookup;
        }
        const extLinksMap = await extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} }));

        const accountingTool = shared.accountingTool || "None";
        const crmTool = shared.crmTool || "None";
        const crmDrives = shared.crmDrives || "NA";
        const hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => accountingTool.toLowerCase().includes(t));

        const isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
        const parseSheetDateLocal = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";
        const buildRowData = (rowNum, row, isParent) => ({
          rowNum, isParent,
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          rechargedExpenses: colVal(row, 17),
          splitStr: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), startDate: colVal(row, 37), endDate: colVal(row, 38),
          leftToInvoice: colVal(row, 74),
          likelihood: null, copiedToConf: null,
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n, amount: colVal(row, base), ref: colVal(row, base + 1), sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3), status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: colVal(row, base + 5), costMonth: colVal(row, base + 6), highlighted: false
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n, description: colVal(row, base), amount: colVal(row, base + 1), vat: colVal(row, base + 2),
              date: colVal(row, base + 3), daysToPay: colVal(row, base + 4), status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6), highlighted: false
            };
          }),
        });

        const jobs = [];
        let ri = 1;
        while (ri < rows.length) {
          const row = rows[ri] || [];
          const client = String(row[0] || "").trim();
          const jobName = String(row[1] || "").trim();
          const rechargedNum = parseFloat(String(row[17] || "").replace(/[£$€,\s]/g, "")) || 0;
          const revenueNum = parseFloat(String(row[32] || "").replace(/[£$€,\s]/g, "")) || 0;
          if (!client && !jobName) { ri++; continue; }

          const parentRowNum = ri + 1;
          const jobRows = [buildRowData(parentRowNum, row, true)];
          let cj = ri + 1;
          while (cj < rows.length) {
            const next = rows[cj] || [];
            const nc = String(next[0] || "").trim();
            const nj = String(next[1] || "").trim();
            const nRecharged = parseFloat(String(next[17] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nRevenue = String(next[32] || "").trim();
            const nBudget = parseFloat(String(next[33] || "").replace(/[£$€,\s]/g, "")) || 0;
            const nStart = String(next[37] || "").trim();
            if (nc === client && nj === jobName && !nRevenue && !nBudget && !nRecharged && !nStart) {
              jobRows.push(buildRowData(cj + 1, next, false));
              cj++;
            } else {
              break;
            }
          }
          ri = cj;

          let realInvoicedTotal = 0;
          for (const jr of jobRows) {
            for (const slot of jr.invoiceSlots) {
              const ref = String(slot.ref || "").trim();
              const isReal = ref && !isPlaceholderInvoice(ref, slot.status) && !isDraftInvoice(ref, slot.status);
              if (isReal) realInvoicedTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
            }
          }
          const uninvoicedAmount = (revenueNum + rechargedNum) - realInvoicedTotal;
          const passesFilter = showAll || uninvoicedAmount > 0;
          if (passesFilter) {
            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`Confirmed:${parentRowNum}`] || null;
            if (relJob) enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
            if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            if (isVarRet && jobRows[0]) {
              jobRows[0].isVariableRetainer = true;
              if (vrMeta) jobRows[0].varRetainerMeta = vrMeta;
            }
            jobs.push({
              client,
              jobName,
              projectCode: row[2] || "",
              isJobCosting,
              ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || null } : {}),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows,
              uninvoicedAmount,
            });
          }
        }

        const sortedJobs = sortAssignmentJobsByRelevance_(jobs, parseSheetDateLocal);

        const payload = { success: true, schemaV: 2, jobs: sortedJobs, accountingTool, crmTool, crmDrives, hasAccountingIntegration };
        if (effectiveStage1Mode === "shadow_entity" && preloadedBundle) {
          try {
            const directRes = buildInvoiceJobsDirectFromBundle(preloadedBundle, {
              showAll: Boolean(showAll),
              sharedMeta: { accountingTool, crmTool, crmDrives },
              extLinksMap,
            });
            if (directRes.jobs.length !== payload.jobs.length) {
              console.warn(`[Stage1 shadow] invoice_jobs count mismatch for ${sbCtx?.clientName || sheetIdClean}: legacy=${payload.jobs.length}, direct=${directRes.jobs.length}`);
            }
          } catch (shadowErr) {
            console.warn(`[Stage1 shadow] invoice_jobs compare error:`, shadowErr?.message);
          }
        }
        return payload;
      },
    });

    return res.status(200).json(result.data);
  } catch (err) {
    console.error("❌ get_invoice_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetAllClientJobs(req, res, sheets) {
  const { clientSheetId, tabName = "All", bypassCache, _forceJobsReadMode, _forceStage1ReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  if (tabName && tabName !== "All" && tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be All, Confirmed, or Pipeline." });
  }
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
    const effectiveStage1Mode = _forceStage1ReadMode || sbCtx?.stage1ReadMode || "legacy_grid";
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : (sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const isProbe = Boolean(_forceJobsReadMode || _forceStage1ReadMode);
    const cacheKey = isProbe
      ? `pulse:pma:jobs:${sheetIdClean}:probe:${_forceJobsReadMode || "auto"}:${effectiveStage1Mode}:${tabName || "All"}`
      : `pulse:pma:jobs:${sheetIdClean}:${effectiveStage1Mode}:${tabName || "All"}`;

    if (bypassCache && !isProbe && sbCtx?.clientName) {
      invalidateMasterEngineCache(sbCtx.clientName, "client", tabName === "All" ? ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Outgoings"] : [tabName]);
      await invalidatePmaClientCache(sheetIdClean, sbCtx?.masterSheetId || null, ["jobs"]).catch(() => { });
    }

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || isProbe),
      l1TtlSecs: 120,
      redisTtlSecs: isProbe ? 10 : 86400,
      isValidPayload: (c) => c && Array.isArray(c.jobs) && c.hasAccountingIntegration !== undefined && c.splitEnabled !== undefined && c.externalSheetLinkingEnabled !== undefined,
      fetchFreshFn: async () => {
        const NOTE_COL_INDICES = [0, 41, 48, 55, 75, 82, 89];
        const notesMap = { Confirmed: {}, Pipeline: {} };

        const populateNotesFromResp = (notesResp) => {
          (notesResp?.data?.sheets || []).forEach((s) => {
            const title = s.properties?.title;
            if (!title || !notesMap[title]) return;
            for (const blk of s.data || []) {
              const startR = blk?.startRow || 0;
              const rData = blk?.rowData || [];
              for (let rIdx = 0; rIdx < rData.length; rIdx++) {
                const rCells = rData[rIdx]?.values;
                if (!rCells || !rCells.length) continue;
                for (const cIdx of NOTE_COL_INDICES) {
                  const noteVal = rCells[cIdx]?.note;
                  if (noteVal) {
                    notesMap[title][`${startR + rIdx + 1}:${cIdx}`] = noteVal;
                  }
                }
              }
            }
          });
        };

        let shared = null;
        let relLookup = null;
        let preloadedBundle = null;
        let confRows = [];
        let pipeRows = [];
        const initialConfNoteCap = 600;
        const initialPipeNoteCap = 300;
        let usedRelationalReadPath = false;

        const extLinksPromise = sbCtx?.clientId
          ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} });
        const crmMetaPromise = sbCtx?.clientId
          ? Promise.all([
              loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
              loadClientCrmOverrides(sbCtx.clientId).catch(() => new Map()),
            ])
          : Promise.resolve([null, new Map()]);

        if (useRelationalReads && sbCtx?.clientId) {
          const [sharedKi, relBundle] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: tabName !== "Confirmed",
              bypassCache: Boolean(bypassCache),
              keyInfoOnly: true,
            }),
            preloadClientRelationalJobsBundle(sbCtx, {
              includeConfirmed: tabName !== "Pipeline",
              includePipeline: tabName !== "Confirmed",
            }),
          ]);
          shared = sharedKi;
          const isPureRel =
            sbCtx.phase8Mode === "pure_relational" ||
            sbCtx.phase9CalcMode === "pure_relational" ||
            sbCtx.storageMode === "pure_relational" ||
            Boolean(sbCtx.gridStorageRetired);
          const hasRelConf = Boolean(relBundle && (relBundle.tabHeaders?.Confirmed || isPureRel || (relBundle.jobsByTab?.Confirmed?.length > 0)));
          const hasRelPipe = Boolean(relBundle && (relBundle.tabHeaders?.Pipeline || isPureRel || (relBundle.jobsByTab?.Pipeline?.length > 0)));
          const hasRequiredTabHeaders = Boolean(
            relBundle &&
            (tabName === "Pipeline" || hasRelConf) &&
            (tabName === "Confirmed" || hasRelPipe)
          );
          if (hasRequiredTabHeaders) {
            usedRelationalReadPath = true;
            preloadedBundle = relBundle;
            if (effectiveStage1Mode === "pure_entity") {
              const [extLinksMapDirect, [tkiDirect, crmOverridesMapDirect]] = await Promise.all([
                extLinksPromise.catch(() => ({ byJobId: {}, byTabRow: {} })),
                crmMetaPromise,
              ]);
              const deletedConfEntriesDirect = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:confirmed`) || []);
              const deletedPipeEntriesDirect = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:pipeline`) || []);
              return buildAllClientJobsDirectFromBundle(relBundle, {
                tabName,
                sbCtx,
                shared,
                extLinksMap: extLinksMapDirect,
                deletedConfEntries: deletedConfEntriesDirect,
                deletedPipeEntries: deletedPipeEntriesDirect,
                tki: tkiDirect,
                crmOverridesMap: crmOverridesMapDirect,
              });
            }
            relLookup = relBundle.relLookup;
            if (tabName !== "Pipeline") {
              const builtConf = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 });
              confRows = builtConf.rows;
              notesMap.Confirmed = builtConf.notesByRowCol;
            }
            if (tabName !== "Confirmed") {
              const builtPipe = buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { maxColLimit: 107 });
              pipeRows = builtPipe.rows;
              notesMap.Pipeline = builtPipe.notesByRowCol;
            }
          }
        }

        if (!usedRelationalReadPath) {
          const initialNotesRanges = [];
          if (tabName === "All" || !tabName || tabName === "Confirmed") {
            initialNotesRanges.push(`Confirmed!A1:CL${initialConfNoteCap}`);
          }
          if (tabName === "All" || !tabName || tabName === "Pipeline") {
            initialNotesRanges.push(`Pipeline!A1:CL${initialPipeNoteCap}`);
          }

          const [sharedRaw, fetchedRelLookup] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
              includePipeline: tabName !== "Confirmed",
              bypassCache: Boolean(bypassCache),
            }),
            sbCtx?.jobsMode === "relational"
              ? getClientRelationalJobsLookup(sbCtx).catch(async () => {
                await new Promise((r) => setTimeout(r, 250));
                return getClientRelationalJobsLookup(sbCtx).catch(() => null);
              })
              : Promise.resolve(null),
            initialNotesRanges.length > 0
              ? sheets.spreadsheets
                .get({
                  spreadsheetId: sheetIdClean,
                  ranges: initialNotesRanges,
                  fields: "sheets(properties.title,data(startRow,rowData.values.note))",
                })
                .then(populateNotesFromResp)
                .catch((err) => {
                  console.warn("⚠️ get_all_client_jobs: could not fetch cell notes:", err?.message);
                })
              : Promise.resolve(),
          ]);

          shared = sharedRaw;
          relLookup = fetchedRelLookup;
          confRows = tabName === "Pipeline" ? [] : (shared.confRows || []);
          pipeRows = tabName === "Confirmed" ? [] : (shared.pipeRows || []);
        }

        let extLinksMap = { byJobId: {}, byTabRow: {} };
        let tkiMeta = null;
        let crmOverridesMap = new Map();
        try {
          [extLinksMap, [tkiMeta, crmOverridesMap]] = await Promise.all([extLinksPromise, crmMetaPromise]);
        } catch (_) { }

        let productLines = [...(shared.productLines || [])];
        let leadSources = [...(shared.leadSources || [])];
        const accountingTool = shared.accountingTool || "None";
        const crmTool = shared.crmTool || "None";
        const crmDrives = shared.crmDrives || "NA";
        const noEndDateRetainerMonths = shared.noEndDateRetainerMonths || 18;
        const jobCostingStyle = shared.jobCostingStyle || "Standard";
        const standardChargeOutRate = shared.standardChargeOutRate || 0;
        const contractorDayRate = shared.contractorDayRate || 0;
        const splitEnabled = Boolean(shared.splitEnabled);
        const splitMethod = shared.splitMethod || "EvenByMonth";

        if (!usedRelationalReadPath) {
          // If active job rows exceed initial note cap, fetch only the remaining tail note rows
          const getLastActiveRowCount = (rowsArr) => {
            if (!Array.isArray(rowsArr)) return 0;
            for (let i = rowsArr.length - 1; i >= 0; i--) {
              const r = rowsArr[i];
              if (r && (r[0] || r[1] || r[32] || r[41] || r[42] || r[48] || r[55] || r[75] || r[82] || r[89])) {
                return i + 1;
              }
            }
            return 0;
          };
          const confNoteMaxRow = Math.min(getLastActiveRowCount(confRows) + 5, 2500);
          const pipeNoteMaxRow = Math.min(getLastActiveRowCount(pipeRows) + 5, 1000);
          const overflowNotesRanges = [];
          if ((tabName === "All" || !tabName || tabName === "Confirmed") && confNoteMaxRow > initialConfNoteCap) {
            overflowNotesRanges.push(`Confirmed!A${initialConfNoteCap + 1}:CL${confNoteMaxRow}`);
          }
          if ((tabName === "All" || !tabName || tabName === "Pipeline") && pipeNoteMaxRow > initialPipeNoteCap) {
            overflowNotesRanges.push(`Pipeline!A${initialPipeNoteCap + 1}:CL${pipeNoteMaxRow}`);
          }
          if (overflowNotesRanges.length > 0) {
            try {
              const overflowNotesResp = await sheets.spreadsheets.get({
                spreadsheetId: sheetIdClean,
                ranges: overflowNotesRanges,
                fields: "sheets(properties.title,data(startRow,rowData.values.note))",
              });
              populateNotesFromResp(overflowNotesResp);
            } catch (_) { }
          }
        }

        const colVal = (row, idx) => row[idx] !== undefined ? row[idx] : "";

        const getNote = (sheetTitle, rowNum, colIdx) => {
          return notesMap[sheetTitle]?.[`${rowNum}:${colIdx}`] || "";
        };

        // Dynamically locate "Copied to confirmed tab?" column in Pipeline headers, fallback to 107 (Column DD)
        let pipelineCopiedColIdx = 107;
        if (pipeRows && pipeRows.length > 0) {
          for (let r = 0; r < Math.min(pipeRows.length, 5); r++) {
            const hRow = pipeRows[r] || [];
            const found = hRow.findIndex((h) => {
              const s = String(h || "").trim().toLowerCase();
              return s.includes("copied") || s.includes("conf?");
            });
            if (found !== -1) {
              pipelineCopiedColIdx = found;
              break;
            }
          }
        }

        const isJobCosting = isJobCostingStyle({
          keyInfoD11: jobCostingStyle,
          headers: confRows?.[0] || pipeRows?.[0] || []
        });

        const buildRowData = (rowNum, row, isParent, currentTab) => ({
          rowNum, isParent, tabName: currentTab,
          isJobCosting,
          note: getNote(currentTab, rowNum, 0),
          client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
          dateConf: colVal(row, 3),
          leadSrc: colVal(row, 4),
          unevenSplit: colVal(row, 30),
          revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
          projectRetainer: colVal(row, 35), prodLine: colVal(row, 36),
          startDate: colVal(row, 37), endDate: colVal(row, 38),
          rechargedExpenses: currentTab === "Confirmed" ? colVal(row, 17) : "",
          ...(isJobCosting ? {
            fixedVariable: "",
            jobRevenue: colVal(row, 32),
            contractorCosts: colVal(row, 10),
            equivDays: colVal(row, 12),
            equivContractorCosts: colVal(row, 13),
            contractorCostsCheck: colVal(row, 14),
            externalCosts: colVal(row, 16),
            propSuccFeePct: "",
            propSuccFeeAmt: "",
            propSuccFeeRec: "",
            invNo: "",
          } : {}),
          ...(relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${rowNum}`)?.extra_fields?._matchContractorToBills
            ? { matchContractorToBills: true }
            : {}),
          likelihood: currentTab === "Pipeline" ? formatLikelihood(colVal(row, 39)) : (formatLikelihood(colVal(row, 39)) || "100%"),
          copiedToConf: currentTab === "Pipeline" ? colVal(row, pipelineCopiedColIdx) : null,
          leftToInvoice: colVal(row, 74),
          costsOutstanding: colVal(row, 106),
          invoiceSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 41 : n === 2 ? 48 : 55;
            return {
              slotNum: n,
              amount: colVal(row, base),
              ref: colVal(row, base + 1),
              sentDate: colVal(row, base + 2),
              daysToPay: colVal(row, base + 3),
              status: canonicalizeInvoiceStatus(colVal(row, base + 4)),
              ofWhichRechgd: currentTab === "Confirmed" ? colVal(row, base + 5) : "",
              costMonth: currentTab === "Confirmed" ? colVal(row, base + 6) : "",
              highlighted: false,
              note: getNote(currentTab, rowNum, base)
            };
          }),
          expenseSlots: [1, 2, 3].map(n => {
            const base = n === 1 ? 75 : n === 2 ? 82 : 89;
            return {
              slotNum: n,
              description: colVal(row, base),
              amount: colVal(row, base + 1),
              vat: colVal(row, base + 2),
              date: colVal(row, base + 3),
              daysToPay: colVal(row, base + 4),
              status: canonicalizeExpenseStatus(colVal(row, base + 5)),
              transactionId: colVal(row, base + 6),
              highlighted: false,
              note: getNote(currentTab, rowNum, base)
            };
          }),
        });

        const deletedConfEntries = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:confirmed`) || []);
        const deletedPipeEntries = new Set(memoryCache.get(`deleted_job_rows:${sheetIdClean}:pipeline`) || []);

        const parseTabJobs = (rows, currentTab) => {
          const deletedEntriesSet = currentTab === "Pipeline" ? deletedPipeEntries : deletedConfEntries;
          const tabJobs = [];
          let ri = currentTab === "Pipeline" && !usedRelationalReadPath ? 5 : 1;
          while (ri < rows.length) {
            const row = rows[ri] || [];
            const parentRowNum = ri + 1;

            const client = String(row[0] || "").trim();
            const jobName = String(row[1] || "").trim();
            if (!client && !jobName) { ri++; continue; }

            const rowSig = `${parentRowNum}:${client.toLowerCase()}:${jobName.toLowerCase()}`;
            if (deletedEntriesSet.has(rowSig)) { ri++; continue; }

            const jobRows = [buildRowData(parentRowNum, row, true, currentTab)];
            let cj = ri + 1;
            while (cj < rows.length) {
              const next = rows[cj] || [];
              const nc = String(next[0] || "").trim();
              const nj = String(next[1] || "").trim();
              const nRecharged = currentTab === "Confirmed" ? String(next[17] || "").trim() : "";
              const nRevenue = String(next[32] || "").trim();
              const nStart = String(next[37] || "").trim();
              const nEnd = String(next[38] || "").trim();

              const hasParentIndicators = (nStart !== "" || nEnd !== "") || (nRevenue !== "" && parseFloat(String(nRevenue).replace(/[^0-9.-]/g, "")) > 0) || (nRecharged !== "" && parseFloat(String(nRecharged).replace(/[^0-9.-]/g, "")) > 0);
              if (hasParentIndicators) {
                break;
              }

              const clientMatches = !nc || nc.toLowerCase() === client.toLowerCase();
              const jobMatches = (nj && nj.toLowerCase() === jobName.toLowerCase()) || (!nj && (next[41] || next[42] || (currentTab === "Confirmed" && (next[46] || next[47])) || next[75] || next[76]));

              if (clientMatches && jobMatches) {
                jobRows.push(buildRowData(cj + 1, next, false, currentTab));
                cj++;
              } else {
                break;
              }
            }
            ri = cj;

            // Skip pipeline jobs that have been copied to confirmed tab (Column DD == "Yes")
            if (currentTab === "Pipeline") {
              const parentCopiedVal = String(colVal(row, pipelineCopiedColIdx) || "").trim().toLowerCase();
              if (parentCopiedVal === "yes" || parentCopiedVal === "y") {
                continue;
              }
            }

            const vrMeta = parseVariableRetainerTag(colVal(row, 30));
            const isVarRet = String(colVal(row, 35) || "").toLowerCase().includes("retainer") && Boolean(vrMeta);
            const relJob = relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${parentRowNum}`) || null;
            const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`${currentTab}:${parentRowNum}`] || null;
            if (relJob) {
              enrichJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
              if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
            } else if (extLinks) {
              jobRows.forEach((r) => {
                if (r.isParent) r.externalSheetLinks = extLinks;
              });
            }
            const addedMeta = extractJobAddedMeta(relJob);
            tabJobs.push({
              id: `${currentTab.toLowerCase()}_${parentRowNum}`,
              jobUuid: relJob?.id || null,
              retainerSeriesId: relJob?.retainer_series_id || null,
              ...(addedMeta.addedAt ? { addedAt: addedMeta.addedAt } : {}),
              ...(addedMeta.addedSource ? { addedSource: addedMeta.addedSource } : {}),
              ...(addedMeta.createdAt ? { createdAt: addedMeta.createdAt } : {}),
              tabName: currentTab,
              status: currentTab,
              isJobCosting,
              ...(relJob?.extra_fields?._matchContractorToBills ? { matchContractorToBills: true } : {}),
              client,
              jobName,
              projectCode: row[2] || "",
              copiedToConf: currentTab === "Pipeline" ? colVal(row, pipelineCopiedColIdx) : null,
              note: getNote(currentTab, parentRowNum, 0),
              isVariableRetainer: isVarRet,
              ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
              ...(extLinks ? { externalSheetLinks: extLinks } : {}),
              rows: jobRows
            });
          }
          return tabJobs;
        };

        let jobs = [];
        if (tabName === "All" || !tabName) {
          const confJobs = parseTabJobs(confRows, "Confirmed");
          const pipeJobs = parseTabJobs(pipeRows, "Pipeline");
          jobs = [...confJobs, ...pipeJobs];
        } else if (tabName === "Confirmed") {
          jobs = parseTabJobs(confRows, "Confirmed");
        } else {
          jobs = parseTabJobs(pipeRows, "Pipeline");
        }

        const parseSheetDate = (d) => {
          if (!d) return null;
          const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
          if (!m) return null;
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const mIdx = months[m[2].toLowerCase()];
          if (mIdx === undefined) return null;
          const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
          return new Date(yr, mIdx, parseInt(m[1]));
        };

        jobs.sort((a, b) => {
          const da = parseSheetDate(a.rows[0]?.startDate);
          const db = parseSheetDate(b.rows[0]?.startDate);
          if (!da && !db) return 0;
          if (!da) return 1;
          if (!db) return -1;
          return db - da;
        });

        const distinctPl = new Set(productLines);
        const distinctLs = new Set(leadSources);
        const distinctClients = new Set();
        jobs.forEach(j => {
          if (j.client) distinctClients.add(String(j.client).trim());
          j.rows?.forEach(r => {
            if (r.client) distinctClients.add(String(r.client).trim());
            if (r.prodLine) distinctPl.add(String(r.prodLine).trim());
            if (r.leadSrc) distinctLs.add(String(r.leadSrc).trim());
          });
        });
        productLines = Array.from(distinctPl).filter(Boolean).sort();
        leadSources = Array.from(distinctLs).filter(Boolean).sort();
        const existingClients = Array.from(distinctClients).filter(Boolean).sort();
        const hasAccountingIntegration = ["xero", "quickbooks", "qb"].some(t => accountingTool.toLowerCase().includes(t));
        const crmFieldLocks = resolveCrmFieldLocksForClient({
          crmTool,
          crmDrives,
          crmFieldMappings: extractCrmFieldMappingsFromTki(tkiMeta),
          crmRules: tkiMeta?.automation_config?.crm?.rules || null,
          isJobCosting,
        });
        const crmOverridesByCode = serializeCrmOverridesForClient(crmOverridesMap, { isPortal: false });
        const payload = {
          success: true,
          jobs,
          productLines,
          leadSources,
          existingClients,
          accountingTool,
          crmTool,
          crmDrives,
          crmFieldLocks,
          crmOverridesByCode,
          clientMode: sbCtx?.clientMode || "sheet",
          jobsMode: sbCtx?.jobsMode || "grid",
          jobsReadMode: usedRelationalReadPath ? "relational" : "grid",
          fetchedAt: new Date().toISOString(),
          hasAccountingIntegration,
          noEndDateRetainerMonths,
          isJobCosting,
          jobCostingStyle: isJobCosting ? "JobCosting" : "Standard",
          standardChargeOutRate,
          contractorDayRate,
          splitEnabled,
          splitMethod,
          fyStartDate: String(tkiMeta?.fy_start_date || tkiMeta?.sheet_fy_start_date || "").trim(),
          commissionsEnabled: Boolean(tkiMeta?.key_info_extra?.commissions?.enabled),
          externalSheetLinkingEnabled: Boolean(shared?.externalSheetLinkingEnabled),
        };
        if (effectiveStage1Mode === "shadow_entity" && preloadedBundle) {
          try {
            const directRes = buildAllClientJobsDirectFromBundle(preloadedBundle, {
              tabName,
              sbCtx,
              shared,
              extLinksMap,
              deletedConfEntries,
              deletedPipeEntries,
            });
            if (directRes.jobs.length !== payload.jobs.length) {
              console.warn(`[Stage1 shadow] all_client_jobs count mismatch for ${sbCtx?.clientName || sheetIdClean}: legacy=${payload.jobs.length}, direct=${directRes.jobs.length}`);
            }
          } catch (shadowErr) {
            console.warn(`[Stage1 shadow] all_client_jobs compare error:`, shadowErr?.message);
          }
        }
        return payload;
      },
    });

    const overlayEntries = await getPendingJobFieldOverlay_(sheetIdClean);
    const overlaidJobs = overlayEntries.length > 0
      ? applyPendingJobFieldOverlayToJobs_(result.data?.jobs, overlayEntries)
      : result.data?.jobs;

    return res.status(200).json({
      ...result.data,
      ...(overlaidJobs !== undefined ? { jobs: overlaidJobs } : {}),
      clientMode: sbCtx?.clientMode || result.data?.clientMode || "sheet",
      jobsMode: sbCtx?.jobsMode || result.data?.jobsMode || "grid",
    });
  } catch (err) {
    console.error("❌ get_all_client_jobs error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

const JOB_COSTING_EDITABLE_COLS_ = new Set([5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29]);

function isProtectedJobColumn_(tabName, colIdx0) {
  if (!Number.isInteger(colIdx0) || colIdx0 < 0 || colIdx0 > 130) return true;
  const invProtectedStart = tabName === "Confirmed" ? 62 : 60;
  return (
    (colIdx0 >= 5 && colIdx0 <= 29 && !JOB_COSTING_EDITABLE_COLS_.has(colIdx0)) ||
    colIdx0 === 31 ||
    colIdx0 === 40 ||
    (colIdx0 >= invProtectedStart && colIdx0 <= 74) ||
    (colIdx0 >= 96 && colIdx0 <= 106)
  );
}

const SEMANTIC_JOB_FIELD_TO_COL = Object.freeze({
  customer_name: "A",
  customerName: "A",
  client: "A",
  job_name: "B",
  jobName: "B",
  project_code: "C",
  projectCode: "C",
  date_confirmed: "D",
  dateConfirmed: "D",
  lead_source: "E",
  leadSource: "E",
  uneven_split: "AE",
  unevenSplit: "AE",
  revenue: "AG",
  direct_costs: "AH",
  directCosts: "AH",
  recharged_expenses: "R",
  rechargedExpenses: "R",
  vat_applicable: "AI",
  vatApplicable: "AI",
  vat: "AI",
  job_type: "AJ",
  jobType: "AJ",
  projectRetainer: "AJ",
  product_line: "AK",
  productLine: "AK",
  start_date: "AL",
  startDate: "AL",
  end_date: "AM",
  endDate: "AM",
  likelihood_pct: "AN",
  likelihoodPct: "AN",
  likelihood: "AN",
  copied_to_confirmed: "DD",
  copiedToConfirmed: "DD",
});

function resolveValidatedJobEditCoord_(tabName, { cellRef, colLetter, fieldKey, rowNum, fallbackRowNum, allowNullRow = false } = {}) {
  let colLetters = "";
  let resolvedRowNum = NaN;

  const hasCellRef = cellRef !== undefined && cellRef !== null && String(cellRef).trim() !== "";
  if (!hasCellRef && (!colLetter || !String(colLetter).trim()) && fieldKey) {
    const cleanFk = String(fieldKey).trim();
    const mapped = Object.prototype.hasOwnProperty.call(SEMANTIC_JOB_FIELD_TO_COL, cleanFk)
      ? SEMANTIC_JOB_FIELD_TO_COL[cleanFk]
      : "";
    if (!mapped) {
      return { ok: false, error: `Unsupported job fieldKey: ${cleanFk}` };
    }
    colLetter = mapped;
  }
  if (hasCellRef) {
    const cleanCellRef = String(cellRef).trim().toUpperCase();
    if (!/^[A-Z]{1,2}\d{1,7}$/.test(cleanCellRef)) {
      return { ok: false, error: `Invalid cell reference: ${cleanCellRef}` };
    }
    colLetters = cleanCellRef.replace(/[0-9]/g, "");
    resolvedRowNum = parseInt(cleanCellRef.replace(/[^0-9]/g, ""), 10);

    if (colLetter !== undefined && colLetter !== null && String(colLetter).trim() !== "") {
      if (String(colLetter).trim().toUpperCase() !== colLetters) {
        return { ok: false, error: "Mismatched colLetter and cellRef." };
      }
    }
    if (rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "") {
      const explicitRow = parseInt(String(rowNum), 10);
      if (explicitRow !== resolvedRowNum) {
        return { ok: false, error: "Mismatched rowNum and cellRef." };
      }
    }
  } else {
    colLetters = String(colLetter || "").trim().toUpperCase();
    if (!/^[A-Z]{1,2}$/.test(colLetters)) {
      return { ok: false, error: "Invalid colLetter format." };
    }
    const rawRow = rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "" ? rowNum : fallbackRowNum;
    resolvedRowNum = parseInt(String(rawRow || ""), 10);
  }

  const isNullAllowed = allowNullRow && !hasCellRef && !Number.isInteger(resolvedRowNum);
  if (isNullAllowed) {
    resolvedRowNum = null;
  } else if (!Number.isInteger(resolvedRowNum) || resolvedRowNum < 2 || resolvedRowNum > 1000000) {
    return { ok: false, error: "Row number must be between 2 and 1000000." };
  }

  const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  if (isProtectedJobColumn_(tabName, colIdx0)) {
    return { ok: false, error: `Cannot overwrite protected formula column: ${colLetters}${resolvedRowNum ?? ""}` };
  }

  return {
    ok: true,
    colLetters,
    rowNum: resolvedRowNum,
    cellRef: resolvedRowNum !== null ? `${colLetters}${resolvedRowNum}` : colLetters,
    colIdx0,
  };
}

async function isClientUnevenSplitEnabled_(sheets, sheetIdClean, { clientName = "", clientId = "" } = {}) {
  try {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName,
    }).catch(() => null);
    const resolvedClientId = clientId || sbCtx?.clientId || "";
    if (resolvedClientId) {
      const tki = await loadTenantKeyInfo(resolvedClientId).catch(() => null);
      if (tki && tki.uneven_split !== undefined && tki.uneven_split !== null && String(tki.uneven_split).trim() !== "") {
        return String(tki.uneven_split).trim().toLowerCase() === "yes";
      }
    }
  } catch {
    // Fallback to Sheets when Supabase lookup is unavailable
  }
  if (!sheets) return false;
  try {
    const resp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "KeyInfo!D16",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    return String(resp.data?.values?.[0]?.[0] || "").trim().toLowerCase() === "yes";
  } catch {
    return false;
  }
}

async function resolveCrmSyncLockStateLegacy_(
  sheets,
  sheetIdClean,
  tabName,
  parentRowNum,
  clientName = "",
  preloadedProjectCode = null
) {
  let parentProjectCode = preloadedProjectCode !== null && preloadedProjectCode !== undefined
    ? String(preloadedProjectCode).trim()
    : null;
  if (parentProjectCode === null && parentRowNum) {
    try {
      const codeResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${tabName}!C${parentRowNum}`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      parentProjectCode = String(codeResp.data?.values?.[0]?.[0] || "").trim();
    } catch (_) {
      parentProjectCode = "";
    }
  }
  if (!parentProjectCode) {
    return { isCrmSynced: false, crmTool: "None", crmDrives: "NA" };
  }

  let crmTool = "None";
  let crmDrives = "NA";
  try {
    const kiResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "KeyInfo!Q8:Q9",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const kiRows = kiResp.data?.values || [];
    if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
    if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
  } catch (_) {
    if (redisClient?.isOpen && clientName) {
      try {
        const normKey = String(clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
        const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
        if (rawCfg) {
          const parsed = JSON.parse(rawCfg);
          if (parsed.crmTool) crmTool = parsed.crmTool;
          if (parsed.crmDrives) crmDrives = parsed.crmDrives;
        }
      } catch (_) { }
    }
  }
  const isCrmSynced = Boolean(hasActiveCrmIntegration(crmTool) && isCrmDrivenTab(tabName, crmDrives));
  if (!isCrmSynced) {
    return { isCrmSynced: false, crmTool, crmDrives, lockedFields: {} };
  }
  const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean, clientName }).catch(() => null);
  const tki = sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : null;
  const resolved = resolveCrmTabFieldLocks({
    crmTool,
    crmDrives,
    crmFieldMappings: extractCrmFieldMappingsFromTki(tki),
    crmRules: tki?.automation_config?.crm?.rules || null,
    tabName,
    isJobCosting: String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting",
  });
  return { isCrmSynced: resolved.isCrmDrivenTab, crmTool, crmDrives, lockedFields: resolved.lockedFields };
}

function isColumnLockedByCrmLegacy_(crmLock, tabName, colLetters) {
  if (!crmLock?.isCrmSynced) return false;
  const fk = resolveCrmFieldKeyForCol(tabName, colLetters);
  if (fk === "other") return !(tabName === "Confirmed" && colLetters === "R");
  return crmLock.lockedFields?.[fk] !== false;
}

export async function handleUpdateJobField(req, res, sheets) {
  const { clientSheetId, tabName, cellRef, value, colLetter, fieldKey, rowNum, fieldName, endClientName, jobName, jobUuid, rowOffset } = req.body;
  if (!clientSheetId || !tabName || (!cellRef && !colLetter && !fieldKey)) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  if (tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be Confirmed or Pipeline." });
  }
  const coord = resolveValidatedJobEditCoord_(tabName, { cellRef, colLetter, fieldKey, rowNum, allowNullRow: Boolean(jobUuid) });
  if (!coord.ok) {
    return res.status(400).json({ success: false, error: coord.error });
  }
  const colIdx0 = coord.colIdx0;
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const targetCol = coord.colLetters;
    let targetRow = coord.rowNum;
    let validatedCellRef = coord.cellRef;
    const hasExplicitOffset = rowOffset !== undefined && rowOffset !== null && String(rowOffset).trim() !== "";
    const parsedOffsetInt = hasExplicitOffset ? parseInt(rowOffset, 10) : NaN;
    const explicitRowOffset = Number.isInteger(parsedOffsetInt) && parsedOffsetInt >= 0 ? parsedOffsetInt : null;
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: tabName,
        fallbackRowNum: coord.rowNum,
      });
      if (anchor?.resolved && anchor.rowNum) {
        const off = explicitRowOffset !== null ? explicitRowOffset : 0;
        targetRow = anchor.rowNum + off;
        validatedCellRef = `${targetCol}${targetRow}`;
      }
    }
    const normalizedVal = ((targetCol === "AM" || targetCol === "G") && isNoEndDateSentinel(value))
      ? NO_END_DATE_SHEET_VALUE
      : (targetCol === "AN" ? normalizeLikelihoodInput(value) : value);
    const safeValue = sanitizeFormulaInput(normalizedVal);

    const isSysAdmin = Boolean(
      !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
    );
    const canOverrideCrm = canUserOverrideCrm(req._liveSessionUser) || Boolean(req.isSystemAuthorized);
    const allowCrmOverride = Boolean(canOverrideCrm || isSysAdmin);
    const confirmFormulaOverride = req.body?.confirmFormulaOverride === true;
    const crmOverride = Boolean(allowCrmOverride && req.body?.crmOverride === true);
    const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
    const userEmail = req._liveSessionUser?.email || "PMA User";
    const userRole = req._liveSessionUser?.role || (isSysAdmin ? "Admin" : "");

    const directFieldRes = await updateJobFieldDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: req.body.masterSheetId || "",
      clientName: req.body.clientName || "",
      tabName,
      targetCol,
      targetRow,
      jobUuid,
      rowOffset: explicitRowOffset,
      safeValue,
      endClientName: endClientName || "",
      jobName: jobName || "",
      confirmFormulaOverride,
      isSysAdmin,
      canOverrideCrm,
      crmOverride,
      crmOverrideNote,
      userEmail,
      userRole,
    });
    if (directFieldRes?.handled) {
      if (!directFieldRes.success) {
        const rawErr = directFieldRes.error || "Failed updating job field.";
        return res.status(directFieldRes.statusCode || 400).json({
          success: false,
          ...(directFieldRes.requiresFormulaOverride
            ? {
              requiresFormulaOverride: true,
              formulaConflicts: directFieldRes.formulaConflicts || [],
            }
            : {}),
          ...(directFieldRes.requiresCrmOverride ? { requiresCrmOverride: true } : {}),
          error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      const FIELD_NAMES = {
        A: "Client",
        B: "Job Name",
        C: "Project Code",
        D: "Date Confirmed",
        E: "Lead Source",
        F: "Start Date",
        G: "End Date",
        I: "Revenue",
        K: "Direct Costs",
        R: "Recharged Expenses",
        AE: "Revenue Split",
        AG: "Revenue",
        AH: "Direct Costs",
        AI: "VAT",
        AJ: "Type",
        AK: "Product Line",
        AL: "Start Date",
        AM: "End Date",
        AN: "Likelihood",
        DD: "Copied to Confirmed",
      };
      const resolvedFieldName = fieldName || FIELD_NAMES[targetCol] || `Field ${targetCol}`;
      const resolvedClient = directFieldRes.resolvedClient || req.body.clientName || "";
      const resolvedEndClient = targetCol === "A" && value ? value : (endClientName || directFieldRes.resolvedEndClient || "");
      const resolvedJobName = targetCol === "B" && value ? value : (jobName || directFieldRes.resolvedJobName || "");
      const jobIdentifier = (resolvedEndClient && resolvedJobName)
        ? `"${resolvedEndClient} - ${resolvedJobName}"`
        : `"${resolvedJobName || resolvedEndClient || `Row ${targetRow}`}"`;
      const displayLogVal = targetCol === "AM" || targetCol === "G"
        ? formatJobEndDateDisplay(directFieldRes.normalizedVal, "")
        : directFieldRes.normalizedVal;
      const valStr = displayLogVal !== "" && displayLogVal !== null && displayLogVal !== undefined
        ? ` to "${displayLogVal}"`
        : " (cleared)";
      if (!directFieldRes.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { });
      }
      waitUntil(
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: "JOB",
          action: `Job ${resolvedFieldName} Updated`,
          summary: `Updated ${resolvedFieldName} for ${jobIdentifier}${valStr}${directFieldRes.crmOverrideUsed ? " (CRM override)" : ""}`,
          details: {
            tabName,
            cellRef: validatedCellRef,
            field: resolvedFieldName,
            endClient: resolvedEndClient,
            jobName: resolvedJobName,
            newValue: value,
            clientName: resolvedClient,
            ...(directFieldRes.crmOverrideUsed ? { crmOverride: true, ...(isSysAdmin ? { adminCrmOverride: true } : {}) } : {}),
          },
        }).catch(e => console.error("PMA log failed:", e))
      );
      return res.status(200).json({
        success: true,
        backgroundProvisioning: Boolean(directFieldRes.backgroundProvisioning),
        invoiceSlotUpdates: directFieldRes.invoiceSlotUpdates ?? [],
        expenseSlotUpdates: directFieldRes.expenseSlotUpdates ?? [],
      });
    }

    let legacyCrmOverrideUsed = false;
    if (targetRow) {
      const legacyCrmLock = await resolveCrmSyncLockStateLegacy_(
        sheets,
        sheetIdClean,
        tabName,
        targetRow,
        req.body.clientName || ""
      );
      if (isColumnLockedByCrmLegacy_(legacyCrmLock, tabName, targetCol)) {
        if (crmOverride) {
          legacyCrmOverrideUsed = true;
        } else {
          const crmLabel = getCrmDisplayName(legacyCrmLock.crmTool);
          return res.status(allowCrmOverride ? 400 : 403).json({
            success: false,
            ...(allowCrmOverride ? { requiresCrmOverride: true } : {}),
            error: allowCrmOverride
              ? `This field is synced with ${crmLabel}. Unlock the job to override and save changes.`
              : `This field is synced with ${crmLabel} and cannot be edited here.`,
          });
        }
      }
    }

    const isFormulaDateStr_Fallback = (v) => typeof v === "string" && v.trim().startsWith("=");
    if (["AL", "AM", "F", "G"].includes(targetCol) && targetRow && !isFormulaDateStr_Fallback(safeValue)) {
      let existingStart = "";
      let existingEnd = "";
      try {
        const dateResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetIdClean,
            ranges: [`${tabName}!F${targetRow}:G${targetRow}`, `${tabName}!AL${targetRow}:AM${targetRow}`],
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        );
        const fgRow = dateResp.data?.valueRanges?.[0]?.values?.[0] || [];
        const alAmRow = dateResp.data?.valueRanges?.[1]?.values?.[0] || [];
        existingStart = alAmRow[0] !== undefined && alAmRow[0] !== "" ? alAmRow[0] : (fgRow[0] ?? "");
        existingEnd = alAmRow[1] !== undefined && alAmRow[1] !== "" ? alAmRow[1] : (fgRow[1] ?? "");
      } catch (_) { }
      const effStart = (targetCol === "AL" || targetCol === "F") ? safeValue : existingStart;
      const effEnd = (targetCol === "AM" || targetCol === "G") ? safeValue : existingEnd;
      if (!isFormulaDateStr_Fallback(effStart) && !isFormulaDateStr_Fallback(effEnd)) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          return res.status(400).json({
            success: false,
            error: dateCheck.error || "End date cannot be earlier than start date.",
          });
        }
      }
    }

    // If Revenue (AG/I), Direct Costs (AH/K), Dates (AL/F, AM/G), or Type (AJ) change, synchronize placeholders or provision retainer rows
    let backgroundProvisioning = false;
    let invoiceSlotUpdates = [];
    let expenseSlotUpdates = [];
    const isProvisioningRetainer =
      tabName === "Confirmed" && targetRow && targetCol === "AJ" && String(safeValue || "").trim().toLowerCase() === "retainer";
    const needsPlaceholderAdjust =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRow &&
      (["AG", "AH", "AL", "AM", "I", "K", "F", "G"].includes(targetCol) || (tabName === "Confirmed" && targetCol === "R"));

    const TEXT_JOB_COLS = new Set(["A", "B", "C", "E", "H", "V", "AB", "AE", "AI", "AJ", "AK"]);
    const formatJobColForSheet = (colL, v) => {
      if (String(colL || "").toUpperCase() === "T" && !(typeof v === "string" && v.trim().startsWith("="))) {
        const trimmedT = String(v ?? "").trim();
        if (trimmedT === "") return "";
        let pVal = parseFloat(trimmedT.replace(/[%,\s]/g, ""));
        if (Number.isNaN(pVal)) return "";
        if (pVal > 1) pVal = pVal / 100;
        return pVal;
      }
      if (TEXT_JOB_COLS.has(colL) && !(typeof v === "string" && v.trim().startsWith("="))) {
        return formatTextForSheetUserEntered(v);
      }
      return v;
    };
    if (isProvisioningRetainer) {
      let existingAeVal = "";
      try {
        const aeResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${tabName}!AE${targetRow}`,
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        );
        existingAeVal = String(aeResp.data?.values?.[0]?.[0] || "");
      } catch (_) { }
      await sheets.spreadsheets.values.update({
        spreadsheetId: sheetIdClean,
        range: `${tabName}!${validatedCellRef}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[formatJobColForSheet(targetCol, safeValue)]] },
        _skipFormulaRecompute: true,
      });
      if (!parseVariableRetainerTag(existingAeVal)) {
        await provisionRetainerChildRows_(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: req.body.masterSheetId,
          clientName: req.body.clientName || "",
          parentRowNum: targetRow,
          client: endClientName || "",
          jobName: jobName || "",
        });
      }
    } else if (needsPlaceholderAdjust) {
      const masterIdForTols = req.body.masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean));
      const [preloadedGroup, preloadedTolerances] = await Promise.all([
        resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRow]),
        masterIdForTols ? getToleranceValues(sheets, masterIdForTols) : Promise.resolve(null),
      ]);
      const isJobCosting = isJobCostingStyle({ headers: preloadedGroup?.allRows?.[0] || [] });
      const preEditValuesRow = Array.isArray(preloadedGroup?.parentRow) ? [...preloadedGroup.parentRow] : [];
      let preEditFormulasRow = null;
      if (isJobCosting && targetRow) {
        try {
          const fResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `${tabName}!A${targetRow}:AO${targetRow}`,
              valueRenderOption: "FORMULA",
            })
          );
          preEditFormulasRow = fResp.data?.values?.[0] || [];
        } catch (_) {
          preEditFormulasRow = null;
        }
      }
      const isBlankNewRow = [32, 33, 37, 38].every((idx) => {
        const fv = Array.isArray(preEditFormulasRow) ? preEditFormulasRow[idx] : "";
        const vv = preEditValuesRow[idx];
        return (
          (fv === undefined || fv === null || String(fv).trim() === "") &&
          (vv === undefined || vv === null || String(vv).trim() === "")
        );
      });
      const { writeCol, writeColIdx0 } = resolveEffectiveJobWriteCol_({
        tabName,
        colLetters: targetCol,
        rowOffset: 0,
        valuesRow: preEditValuesRow,
        formulasRow: preEditFormulasRow,
        isJobCosting,
      });
      if (preloadedGroup) {
        if (!preloadedGroup.allRows[targetRow - 1]) preloadedGroup.allRows[targetRow - 1] = [];
        preloadedGroup.allRows[targetRow - 1][writeColIdx0] = safeValue;
        if (writeCol !== targetCol) {
          preloadedGroup.allRows[targetRow - 1][colIdx0] = safeValue;
        }
        if (targetRow === preloadedGroup.parentRowNum && preloadedGroup.parentRow) {
          preloadedGroup.parentRow[writeColIdx0] = safeValue;
          if (writeCol !== targetCol) preloadedGroup.parentRow[colIdx0] = safeValue;
        }
      }
      const combinedBatchData = [
        {
          range: `${tabName}!${writeCol}${targetRow}`,
          values: [[formatJobColForSheet(writeCol, safeValue)]],
        },
      ];
      if (isJobCosting) {
        const writtenColsParent = new Set([writeCol]);
        const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, targetRow, {
          hasExplicitContractorCosts: writeCol === "K" && String(safeValue || "").trim() !== ""
        });
        for (const [fCol, fStr] of Object.entries(jcFormulas)) {
          if (["AH", "M", "N", "O", "AO"].includes(fCol)) {
            const fIdx = fCol.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
            if (
              shouldStampJobCostingFormulaCol_({
                tabName,
                fCol,
                fIdx,
                writtenColsParent,
                valuesRow: preEditValuesRow,
                formulasRow: preEditFormulasRow,
                isBlankNewRow,
              })
            ) {
              combinedBatchData.push({ range: `${tabName}!${fCol}${targetRow}`, values: [[fStr]] });
            }
          }
        }
      }
      const adjustOpts = { preloadedGroup, preloadedTolerances, returnBatchDataOnly: true };

      if (targetCol === "AG" || targetCol === "I" || (tabName === "Confirmed" && targetCol === "R")) {
        const revNum = (targetCol === "AG" || targetCol === "I")
          ? (parseFloat(String(safeValue || "").replace(/[£$€,\s]/g, "")) || 0)
          : (parseFloat(String(preloadedGroup?.parentRow?.[32] || "0").replace(/[£$€,\s]/g, "")) || 0);
        const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], revNum, masterIdForTols, null, adjustOpts).catch(e => {
          console.warn("Job revenue placeholder adjust failed:", e.message);
          return null;
        });
        if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
        if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
      } else if (targetCol === "AH" || targetCol === "K") {
        const costNum = targetCol === "K" ? undefined : (parseFloat(String(safeValue || "").replace(/[£$€,\s]/g, "")) || 0);
        const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], costNum, masterIdForTols, null, adjustOpts).catch(e => {
          console.warn("Job expense placeholder adjust failed:", e.message);
          return null;
        });
        if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
        if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
      } else if (targetCol === "AL" || targetCol === "AM" || targetCol === "F" || targetCol === "G") {
        const [invAdj, expAdj] = await Promise.all([
          adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], undefined, masterIdForTols, null, adjustOpts).catch(e => {
            console.warn("Job date invoice placeholder adjust failed:", e.message);
            return null;
          }),
          adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRow], undefined, masterIdForTols, null, adjustOpts).catch(e => {
            console.warn("Job date expense placeholder adjust failed:", e.message);
            return null;
          }),
        ]);
        if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
        if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
        if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
      }

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: combinedBatchData,
        },
        _skipFormulaRecompute: true,
      });
    } else {
      let writeCellRef = validatedCellRef;
      if (tabName === "Pipeline" && targetCol === "AN") {
        try {
          const anResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `Pipeline!AN${targetRow}`,
              valueRenderOption: "FORMULA",
            })
          );
          if (isJobCostingColJLikelihoodFormula(anResp.data?.values?.[0]?.[0])) {
            writeCellRef = `J${targetRow}`;
          }
        } catch (_) { }
      }
      let wroteVatGroup = false;
      if (targetCol === "AI" && targetRow) {
        const vatGroup = await resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRow]).catch(() => null);
        if (vatGroup && vatGroup.parentRowNum === targetRow && Array.isArray(vatGroup.allRowNums) && vatGroup.allRowNums.length > 1) {
          await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: vatGroup.allRowNums.map((rn) => ({
                range: `${tabName}!AI${rn}`,
                values: [[formatJobColForSheet("AI", safeValue)]],
              })),
            },
            _skipFormulaRecompute: true,
          });
          wroteVatGroup = true;
        }
      }
      if (!wroteVatGroup) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: sheetIdClean,
          range: `${tabName}!${writeCellRef}`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [[formatJobColForSheet(targetCol, safeValue)]] },
          _skipFormulaRecompute: true,
        });
      }
    }

    const FIELD_NAMES = {
      A: "Client",
      B: "Job Name",
      C: "Project Code",
      D: "Date Confirmed",
      E: "Lead Source",
      AE: "Revenue Split",
      AG: "Revenue",
      AH: "Direct Costs",
      AI: "VAT",
      AJ: "Type",
      AK: "Product Line",
      AL: "Start Date",
      AM: "End Date",
      AN: "Likelihood",
      DD: "Copied to Confirmed"
    };
    const resolvedFieldName = fieldName || FIELD_NAMES[targetCol] || `Field ${targetCol}`;

    // Resolve clientName (the Pulse tenant, e.g. "Ayefour Design")
    let resolvedClient = req.body.clientName || "";
    if (!resolvedClient) {
      resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }

    // Resolve endClient and jobName
    let resolvedEndClient = endClientName || "";
    let resolvedJobName = jobName || "";

    if ((!resolvedEndClient || !resolvedJobName) && targetRow) {
      try {
        const nameResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${tabName}!A${targetRow}:B${targetRow}`,
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        const rowVals = nameResp.data.values?.[0] || [];
        if (!resolvedEndClient && rowVals[0]) resolvedEndClient = String(rowVals[0]).trim();
        if (!resolvedJobName && rowVals[1]) resolvedJobName = String(rowVals[1]).trim();
      } catch (nameErr) {
        console.warn("⚠️ Could not read job row identity:", nameErr.message);
      }
    }

    // If the edit itself changed column A (End Client) or B (Job Name), reflect the new value
    if (targetCol === "A" && value) resolvedEndClient = value;
    if (targetCol === "B" && value) resolvedJobName = value;

    let jobIdentifier = "";
    if (resolvedEndClient && resolvedJobName) {
      jobIdentifier = `"${resolvedEndClient} - ${resolvedJobName}"`;
    } else if (resolvedJobName) {
      jobIdentifier = `"${resolvedJobName}"`;
    } else if (resolvedEndClient) {
      jobIdentifier = `"${resolvedEndClient}"`;
    } else {
      jobIdentifier = `Row ${targetRow || cellRef}`;
    }

    const displayLogVal = targetCol === "AM" ? formatJobEndDateDisplay(normalizedVal, "") : normalizedVal;
    const valStr = displayLogVal !== "" && displayLogVal !== null && displayLogVal !== undefined ? ` to "${displayLogVal}"` : " (cleared)";
    const summary = `Updated ${resolvedFieldName} for ${jobIdentifier}${valStr}${legacyCrmOverrideUsed ? " (CRM override)" : ""}`;

    await Promise.all([
      flushImmediateAndScheduleBackgroundClientRecomputes(sheets, resolvedClient).catch(e =>
        console.warn("Immediate client recompute failed in update_job_field:", e.message)
      ),
      invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { }),
    ]);

    waitUntil(
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: resolvedClient,
        category: "JOB",
        action: `Job ${resolvedFieldName} Updated`,
        summary,
        details: {
          tabName,
          cellRef,
          field: resolvedFieldName,
          endClient: resolvedEndClient,
          jobName: resolvedJobName,
          newValue: value,
          clientName: resolvedClient,
          ...(legacyCrmOverrideUsed ? { crmOverride: true, ...(isSysAdmin ? { adminCrmOverride: true } : {}) } : {}),
        }
      }).catch(e => console.error("PMA log failed:", e))
    );

    return res.status(200).json({ success: true, backgroundProvisioning, invoiceSlotUpdates, expenseSlotUpdates });
  } catch (err) {
    console.error("❌ update_job_field error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateJobFields(req, res, sheets) {
  const { clientSheetId, tabName, rowNum, updates = [], endClientName, jobName, invoices, jobUuid, matchContractorToBills } = req.body;
  const hasInvoices = Array.isArray(invoices);
  if (hasInvoices && invoices.length > 100) {
    return res.status(400).json({ success: false, error: "Too many invoices in request (max 100)." });
  }
  const hasMatchFlag = typeof matchContractorToBills === "boolean";
  const safeUpdates = Array.isArray(updates) ? updates : [];
  if (!clientSheetId || !tabName || (!hasInvoices && !hasMatchFlag && safeUpdates.length === 0)) {
    return res.status(400).json({ success: false, error: "Missing required fields or empty updates" });
  }
  if (tabName !== "Confirmed" && tabName !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName. Must be Confirmed or Pipeline." });
  }

  let targetRowNum = null;
  if (rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "") {
    targetRowNum = parseInt(String(rowNum), 10);
    if (!Number.isInteger(targetRowNum) || targetRowNum < 2 || targetRowNum > 1000000) {
      return res.status(400).json({ success: false, error: "Invalid rowNum parameter (must be between 2 and 1000000)." });
    }
  }

  let normalizedUpdates = [];
  for (const u of safeUpdates) {
    const coord = resolveValidatedJobEditCoord_(tabName, {
      cellRef: u?.cellRef,
      colLetter: u?.colLetter,
      fieldKey: u?.fieldKey,
      rowNum: u?.rowNum,
      fallbackRowNum: targetRowNum,
      allowNullRow: Boolean(jobUuid),
    });
    if (!coord.ok) {
      return res.status(400).json({ success: false, error: coord.error });
    }
    const uHasOff = u?.rowOffset !== undefined && u?.rowOffset !== null && String(u.rowOffset).trim() !== "";
    const uParsedOff = uHasOff ? parseInt(u.rowOffset, 10) : NaN;
    if (Number.isInteger(uParsedOff) && uParsedOff >= 0) {
      coord.rowOffset = uParsedOff;
    }
    normalizedUpdates.push({
      ...u,
      colLetter: coord.colLetters,
      ...(coord.rowNum !== null ? { rowNum: coord.rowNum, cellRef: coord.cellRef } : {}),
      _coord: coord,
    });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const hasSplitWrite = normalizedUpdates.some(
      (u) => u._coord.colLetters === "AE" && String(u.value || "").trim().toLowerCase().startsWith("[split]")
    );
    const touchesRevOrDc = normalizedUpdates.some((u) => ["AG", "AH", "I", "K"].includes(u._coord.colLetters));
    if (touchesRevOrDc || hasSplitWrite) {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
      }).catch(() => null);
      if (sbCtx?.clientId) {
        const checkRow = targetRowNum || normalizedUpdates[0]?._coord?.rowNum || null;
        const extLinks = await getJobExternalSheetLinks({
          clientId: sbCtx.clientId,
          jobUuid: jobUuid || null,
          tabName,
          rowNum: checkRow,
        }).catch(() => null);
        if (extLinks) {
          if (extLinks.revenue && normalizedUpdates.some((u) => u._coord.colLetters === "AG" || u._coord.colLetters === "I")) {
            return res.status(400).json({
              success: false,
              error: "Revenue is synced with a Google Sheet. Update or remove the link to edit it manually.",
            });
          }
          if (extLinks.directCosts && normalizedUpdates.some((u) => u._coord.colLetters === "AH" || u._coord.colLetters === "K")) {
            return res.status(400).json({
              success: false,
              error: "Direct costs is synced with a Google Sheet. Update or remove the link to edit it manually.",
            });
          }
          if (hasSplitWrite && (extLinks.revenue || extLinks.directCosts)) {
            return res.status(400).json({
              success: false,
              error: "Remove external Google Sheet links before enabling an uneven revenue split.",
            });
          }
        }
      }
    }
    if (hasSplitWrite) {
      const splitAllowed = await isClientUnevenSplitEnabled_(sheets, sheetIdClean);
      if (!splitAllowed) {
        return res.status(400).json({
          success: false,
          error: "Uneven revenue splits are not enabled for this client.",
        });
      }
    }

    const isSysAdmin = Boolean(!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"));
    const canOverrideCrm = canUserOverrideCrm(req._liveSessionUser) || Boolean(req.isSystemAuthorized);
    const allowCrmOverride = Boolean(canOverrideCrm || isSysAdmin);
    const confirmFormulaOverride = req.body?.confirmFormulaOverride === true;
    const crmOverride = Boolean(allowCrmOverride && req.body?.crmOverride === true);
    const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
    const userEmail = req._liveSessionUser?.email || "PMA User";
    const userRole = req._liveSessionUser?.role || (isSysAdmin ? "Admin" : "");
    const directFieldsRes = await updateJobFieldsDirect({
      clientSheetId: sheetIdClean,
      masterSheetId: req.body.masterSheetId || "",
      clientName: req.body.clientName || "",
      tabName,
      rowNum: targetRowNum,
      jobUuid,
      normalizedUpdates,
      hasInvoices,
      invoices: hasInvoices ? invoices : [],
      isRetainer: req.body.isRetainer,
      endClientName: endClientName || "",
      jobName: jobName || "",
      isSysAdmin,
      canOverrideCrm,
      confirmFormulaOverride,
      crmOverride,
      crmOverrideNote,
      userEmail,
      userRole,
      ...(hasMatchFlag ? { matchContractorToBills } : {}),
    });
    if (directFieldsRes?.handled) {
      if (directFieldsRes.noOp) {
        return res.status(200).json({
          success: true,
          noOp: true,
          invoiceSlotUpdates: [],
          expenseSlotUpdates: [],
          trimmed: 0,
          grown: 0,
          trimmedRowNums: [],
          addedChildRows: [],
          isRetainer: Boolean(directFieldsRes.isRetainer),
        });
      }
      if (!directFieldsRes.success) {
        return res.status(directFieldsRes.statusCode || 400).json({
          success: false,
          ...(directFieldsRes.blocked ? { blocked: true } : {}),
          ...(directFieldsRes.blockedRowNum !== undefined && isSysAdmin ? { blockedRowNum: directFieldsRes.blockedRowNum } : {}),
          ...(directFieldsRes.blockedInvoiceRef ? { blockedInvoiceRef: directFieldsRes.blockedInvoiceRef } : {}),
          ...(directFieldsRes.blockedReason ? { blockedReason: directFieldsRes.blockedReason } : {}),
          ...(directFieldsRes.requiresFormulaOverride
            ? {
              requiresFormulaOverride: true,
              formulaConflicts: directFieldsRes.formulaConflicts || [],
            }
            : {}),
          ...(directFieldsRes.requiresCrmOverride ? { requiresCrmOverride: true } : {}),
          error: directFieldsRes.error || "Failed updating job fields.",
        });
      }
      const resolvedClient = directFieldsRes.resolvedClient || req.body.clientName || "";
      const resolvedEndClient = directFieldsRes.effectiveClient || endClientName || "";
      const resolvedJobName = directFieldsRes.effectiveJobName || jobName || "";
      const jobIdentifier = resolvedEndClient && resolvedJobName ? `"${resolvedEndClient} - ${resolvedJobName}"` : `Row ${rowNum}`;
      const fieldSummary = [
        ...updates.map(u => u.fieldName || u.colLetter),
        ...(hasMatchFlag ? [matchContractorToBills ? "Auto-match attached bills" : "Unlock attached bills"] : []),
      ].join(", ") || "Job";
      if (!directFieldsRes.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(() => { });
      }
      if (tabName === "Confirmed" && resolvedClient && hasInvoices && Array.isArray(directFieldsRes.removedInvoiceNos) && directFieldsRes.removedInvoiceNos.length > 0) {
        await reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          clientSheetId: sheetIdClean,
          invoiceNos: directFieldsRes.removedInvoiceNos,
        }).catch(() => { });
      }
      waitUntil(
        logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: resolvedClient,
          category: "JOB",
          action: "Job Fields Updated",
          summary: `Updated ${fieldSummary} for ${jobIdentifier}${directFieldsRes.crmOverrideUsed ? " (CRM override)" : ""}`,
          details: {
            tabName,
            rowNum,
            updates,
            endClient: resolvedEndClient,
            jobName: resolvedJobName,
            clientName: resolvedClient,
            isRetainer: Boolean(directFieldsRes.isRetainer),
            trimmed: directFieldsRes.trimmed ?? 0,
            grown: directFieldsRes.grown ?? 0,
            ...(directFieldsRes.crmOverrideUsed ? { crmOverride: true, ...(isSysAdmin ? { adminCrmOverride: true } : {}) } : {}),
          },
        }).catch(e => console.error("PMA log failed:", e))
      );
      return res.status(200).json({
        success: true,
        deferredSheetWrite: false,
        backgroundProvisioning: false,
        invoiceSlotUpdates: directFieldsRes.invoiceSlotUpdates ?? [],
        expenseSlotUpdates: directFieldsRes.expenseSlotUpdates ?? [],
        trimmed: directFieldsRes.trimmed ?? 0,
        grown: directFieldsRes.grown ?? 0,
        trimmedRowNums: directFieldsRes.trimmedRowNums || [],
        addedChildRows: directFieldsRes.addedChildRows ?? [],
        shiftedExistingRows: Boolean(directFieldsRes.shiftedExistingRows),
        isRetainer: Boolean(directFieldsRes.isRetainer),
      });
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: tabName,
        fallbackRowNum: targetRowNum,
      });
      if (anchor?.resolved && anchor.rowNum) {
        const rowDelta = targetRowNum ? anchor.rowNum - targetRowNum : 0;
        targetRowNum = anchor.rowNum;
        if (rowDelta !== 0) {
          for (const u of normalizedUpdates) {
            const shiftedRow = u._coord.rowNum + rowDelta;
            u._coord.rowNum = shiftedRow;
            u._coord.cellRef = `${u._coord.colLetters}${shiftedRow}`;
            u.rowNum = shiftedRow;
            u.cellRef = u._coord.cellRef;
          }
          if (hasInvoices) {
            for (const inv of invoices) {
              if (inv && Number.isInteger(Number(inv.rowNum))) {
                inv.rowNum = Number(inv.rowNum) + rowDelta;
              }
            }
          }
        }
      }
    }

    const findUpdateByCol = (cols) => normalizedUpdates.find(u => cols.includes(u._coord.colLetters));
    const typeUpdate = findUpdateByCol(["AJ"]);
    const revUpdate = findUpdateByCol(["AG", "I"]);
    const rechUpdate = tabName === "Confirmed" ? findUpdateByCol(["R"]) : null;
    const costUpdate = findUpdateByCol(["AH", "K"]);
    let startDateUpdate = findUpdateByCol(["AL", "F"]);
    let endDateUpdate = findUpdateByCol(["AM", "G"]);
    let dateUpdate = startDateUpdate || endDateUpdate;
    const isPureConfirmedRetainerDateEdit =
      tabName === "Confirmed" &&
      Boolean(targetRowNum) &&
      Boolean(req.body.isRetainer) &&
      Boolean(dateUpdate) &&
      !hasInvoices &&
      !revUpdate &&
      !rechUpdate &&
      !costUpdate &&
      !typeUpdate;

    const needsGroupPreload =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRowNum &&
      !isPureConfirmedRetainerDateEdit &&
      (hasInvoices || revUpdate || rechUpdate || costUpdate || dateUpdate);
    const needsTolerancesPreload =
      (tabName === "Confirmed" || tabName === "Pipeline") && targetRowNum && (hasInvoices || revUpdate || rechUpdate || costUpdate || dateUpdate);

    let preloadedGroup = null;
    let preloadedTolerances = null;
    let resolvedMasterSheetId = req.body.masterSheetId || "";

    if (needsGroupPreload || needsTolerancesPreload) {
      [preloadedGroup, preloadedTolerances] = await Promise.all([
        needsGroupPreload ? resolveFullJobRowGroup_(sheets, sheetIdClean, tabName, [targetRowNum]) : Promise.resolve(null),
        needsTolerancesPreload
          ? (async () => {
            if (!resolvedMasterSheetId) {
              resolvedMasterSheetId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean);
            }
            return resolvedMasterSheetId ? getToleranceValues(sheets, resolvedMasterSheetId) : null;
          })()
          : Promise.resolve(null),
      ]);
    }

    let legacyCrmOverrideUsed = false;
    {
      if (normalizedUpdates.length > 0 || hasInvoices) {
        const preloadedCode = preloadedGroup?.parentRow ? String(preloadedGroup.parentRow[2] || "").trim() : null;
        const legacyCrmLock = await resolveCrmSyncLockStateLegacy_(
          sheets,
          sheetIdClean,
          tabName,
          targetRowNum,
          req.body.clientName || "",
          preloadedCode
        );
        if (legacyCrmLock.isCrmSynced) {
          const touchesLockedCol = normalizedUpdates.some(
            (u) => isColumnLockedByCrmLegacy_(legacyCrmLock, tabName, u?._coord?.colLetters)
          );
          let touchesLockedInvoices = false;
          if (!touchesLockedCol && hasInvoices && legacyCrmLock.lockedFields?.revenue !== false) {
            if (tabName !== "Confirmed") {
              touchesLockedInvoices = true;
            } else if (preloadedGroup && Array.isArray(preloadedGroup.allRowNums) && Array.isArray(preloadedGroup.allRows)) {
              const existingLegacyInvs = [];
              for (const rNum of preloadedGroup.allRowNums) {
                const prevRow = preloadedGroup.allRows[rNum - 1] || [];
                for (const s of [1, 2, 3]) {
                  const baseCol = s === 1 ? 41 : s === 2 ? 48 : 55;
                  existingLegacyInvs.push({
                    amount: prevRow[baseCol],
                    invoice_ref: prevRow[baseCol + 1],
                    send_date: prevRow[baseCol + 2],
                    days_to_pay: prevRow[baseCol + 3],
                    status: prevRow[baseCol + 4],
                    of_which_recharged: prevRow[baseCol + 5],
                  });
                }
              }
              touchesLockedInvoices = hasLockedInvoiceChangesForCrmDirect_(existingLegacyInvs, invoices);
            } else {
              touchesLockedInvoices = true;
            }
          }
          if (touchesLockedCol || touchesLockedInvoices) {
            if (crmOverride) {
              legacyCrmOverrideUsed = true;
            } else {
              const crmLabel = getCrmDisplayName(legacyCrmLock.crmTool);
              return res.status(allowCrmOverride ? 400 : 403).json({
                success: false,
                ...(allowCrmOverride ? { requiresCrmOverride: true } : {}),
                error: allowCrmOverride
                  ? `This job is synced with ${crmLabel}. Unlock the job to override and save changes.`
                  : `This job is synced with ${crmLabel} and cannot be edited here.`,
              });
            }
          }
        }
      }
    }
    const isJobCosting = isJobCostingStyle({ headers: preloadedGroup?.allRows?.[0] || [] });

    let isRetainerJob = false;
    if (tabName === "Confirmed" && targetRowNum) {
      if (req.body.isRetainer !== undefined) {
        isRetainerJob = Boolean(req.body.isRetainer);
      } else if (typeUpdate) {
        isRetainerJob = String(typeUpdate.value || "").trim().toLowerCase() === "retainer";
      } else if (preloadedGroup?.parentRow) {
        isRetainerJob = String(preloadedGroup.parentRow[35] || "").trim().toLowerCase().includes("retainer");
      }
    }

    const isVarRetainerRow = isVariableRetainerRow(preloadedGroup?.parentRow);
    const isFixedRetainerJob = isRetainerJob && !isVarRetainerRow;
    const isChangingToRetainer = tabName === "Confirmed" && typeUpdate && String(typeUpdate.value || "").trim().toLowerCase() === "retainer" && !isVarRetainerRow;
    const isExistingRetainer = isFixedRetainerJob && !isChangingToRetainer;

    if (startDateUpdate || endDateUpdate) {
      const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
      const pickDateVal_ = (primary, fallback) => {
        if (primary !== undefined && primary !== null && primary !== "" && !isFormulaDateStr_(primary)) return primary;
        if (fallback !== undefined && fallback !== null && fallback !== "" && !isFormulaDateStr_(fallback)) return fallback;
        return primary !== undefined && primary !== null && primary !== "" ? primary : (fallback ?? "");
      };
      const pRow = preloadedGroup?.parentRow || null;
      let existingStart = pRow ? pickDateVal_(pRow[37], pRow[5]) : "";
      let existingEnd = pRow ? pickDateVal_(pRow[38], pRow[6]) : "";
      if ((!pRow || isFormulaDateStr_(existingStart) || isFormulaDateStr_(existingEnd)) && targetRowNum) {
        try {
          const dateResp = await withRetry(() =>
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: sheetIdClean,
              ranges: [`${tabName}!F${targetRowNum}:G${targetRowNum}`, `${tabName}!AL${targetRowNum}:AM${targetRowNum}`],
              valueRenderOption: "UNFORMATTED_VALUE",
            })
          );
          const fgRow = dateResp.data?.valueRanges?.[0]?.values?.[0] || [];
          const alAmRow = dateResp.data?.valueRanges?.[1]?.values?.[0] || [];
          if (!pRow || isFormulaDateStr_(existingStart)) {
            existingStart = alAmRow[0] !== undefined && alAmRow[0] !== "" ? alAmRow[0] : (fgRow[0] ?? "");
          }
          if (!pRow || isFormulaDateStr_(existingEnd)) {
            existingEnd = alAmRow[1] !== undefined && alAmRow[1] !== "" ? alAmRow[1] : (fgRow[1] ?? "");
          }
        } catch (_) { }
      }
      if (startDateUpdate && !isFormulaDateStr_(startDateUpdate.value) && !isFormulaDateStr_(existingStart)) {
        const dNewStart = parseSheetDate(startDateUpdate.value);
        const dOldStart = parseSheetDate(existingStart);
        if (dNewStart && dOldStart && dNewStart.getTime() === dOldStart.getTime()) {
          normalizedUpdates = normalizedUpdates.filter(u => u !== startDateUpdate);
          startDateUpdate = null;
        }
      }
      if (endDateUpdate && !isFormulaDateStr_(endDateUpdate.value) && !isFormulaDateStr_(existingEnd)) {
        const nextNoEnd = isNoEndDateSentinel(endDateUpdate.value);
        const prevNoEnd = isNoEndDateSentinel(existingEnd);
        const dNewEnd = nextNoEnd ? null : parseSheetDate(endDateUpdate.value);
        const dOldEnd = prevNoEnd ? null : parseSheetDate(existingEnd);
        if ((nextNoEnd && prevNoEnd) || (!nextNoEnd && !prevNoEnd && dNewEnd && dOldEnd && dNewEnd.getTime() === dOldEnd.getTime())) {
          normalizedUpdates = normalizedUpdates.filter(u => u !== endDateUpdate);
          endDateUpdate = null;
        }
      }
      dateUpdate = startDateUpdate || endDateUpdate;
      if (normalizedUpdates.length === 0 && !hasInvoices) {
        return res.status(200).json({
          success: true,
          noOp: true,
          invoiceSlotUpdates: [],
          expenseSlotUpdates: [],
          trimmed: 0,
          grown: 0,
          trimmedRowNums: [],
          addedChildRows: [],
          isRetainer: isRetainerJob,
        });
      }
      const effStart = startDateUpdate ? startDateUpdate.value : existingStart;
      const effEnd = endDateUpdate ? endDateUpdate.value : existingEnd;
      const isRetainerForDate =
        isRetainerJob ||
        String(typeUpdate?.value || pRow?.[35] || "").trim().toLowerCase().includes("retainer");
      if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isRetainerForDate && isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          return res.status(400).json({
            success: false,
            error: dateCheck.error || "End date cannot be earlier than start date.",
          });
        }
      }
    }

    const isSettingRetainer = normalizedUpdates.some(
      u => u._coord.colLetters === "AJ" && String(u.value || "").trim().toLowerCase() === "retainer"
    ) && !isVarRetainerRow;

    // If it's an existing retainer on Confirmed and start/end dates changed, exclude those date columns from initial write
    // so executeChangeRetainerStartDate / executeChangeRetainerEndDate can inspect current sheet values and handle row manipulation safely.
    const initialUpdates = normalizedUpdates.filter(u => {
      const colUp = u._coord.colLetters;
      if (isExistingRetainer) {
        if (startDateUpdate && (colUp === "AL" || colUp === "AM" || colUp === "F" || colUp === "G")) return false;
        if (endDateUpdate && (colUp === "AM" || colUp === "G")) return false;
      }
      return true;
    });

    const anRedirectRows = new Set();
    if (tabName === "Pipeline") {
      const anRowsToCheck = [...new Set(
        initialUpdates
          .filter(u => u._coord.colLetters === "AN" && Number.isInteger(u._coord.rowNum))
          .map(u => u._coord.rowNum)
      )];
      if (anRowsToCheck.length > 0) {
        try {
          const anBatch = await withRetry(() =>
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: sheetIdClean,
              ranges: anRowsToCheck.map(r => `Pipeline!AN${r}`),
              valueRenderOption: "FORMULA",
            })
          );
          const vRanges = anBatch.data?.valueRanges || [];
          anRowsToCheck.forEach((r, idx) => {
            if (isJobCostingColJLikelihoodFormula(vRanges[idx]?.values?.[0]?.[0])) {
              anRedirectRows.add(r);
            }
          });
        } catch (_) { }
      }
    }

    const preEditValuesRow = Array.isArray(preloadedGroup?.parentRow) ? [...preloadedGroup.parentRow] : [];
    let preEditFormulasRow = null;
    if (isJobCosting && targetRowNum) {
      try {
        const fResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${tabName}!A${targetRowNum}:AO${targetRowNum}`,
            valueRenderOption: "FORMULA",
          })
        );
        preEditFormulasRow = fResp.data?.values?.[0] || [];
      } catch (_) {
        preEditFormulasRow = null;
      }
    }
    const isBlankNewRow = [32, 33, 37, 38].every((idx) => {
      const fv = Array.isArray(preEditFormulasRow) ? preEditFormulasRow[idx] : "";
      const vv = preEditValuesRow[idx];
      return (
        (fv === undefined || fv === null || String(fv).trim() === "") &&
        (vv === undefined || vv === null || String(vv).trim() === "")
      );
    });
    const writtenColsParentLegacy = new Set();

    const initialBatchData = initialUpdates.map(u => {
      const colUp = u._coord.colLetters;
      const uRowNum = u._coord.rowNum;
      let v = u.value;
      if ((colUp === "AM" || colUp === "G") && (isNoEndDateSentinel(v) || (isSettingRetainer && !String(v || "").trim()))) {
        v = NO_END_DATE_SHEET_VALUE;
      } else if (colUp === "AN") {
        v = normalizeLikelihoodInput(v);
      } else if (isJobCosting && colUp === "T" && !(typeof v === "string" && v.trim().startsWith("="))) {
        const trimmedT = String(v ?? "").trim();
        if (trimmedT === "") {
          v = "";
        } else {
          let pVal = parseFloat(trimmedT.replace(/[%,\s]/g, ""));
          if (Number.isNaN(pVal)) {
            v = "";
          } else {
            if (pVal > 1) pVal = pVal / 100;
            v = pVal;
          }
        }
      }
      const isParentRowUpdate = !targetRowNum || uRowNum === targetRowNum;
      const { writeCol: resolvedCol } = resolveEffectiveJobWriteCol_({
        tabName,
        colLetters: colUp,
        rowOffset: isParentRowUpdate ? 0 : 1,
        valuesRow: isParentRowUpdate ? preEditValuesRow : null,
        formulasRow: isParentRowUpdate ? preEditFormulasRow : null,
        isJobCosting,
      });
      let writeCol = resolvedCol;
      if (tabName === "Pipeline" && colUp === "AN" && anRedirectRows.has(uRowNum)) {
        writeCol = "J";
      }
      if (isParentRowUpdate) {
        writtenColsParentLegacy.add(writeCol);
      }
      const writeColIdx0 = writeCol.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
      if (isProtectedJobColumn_(tabName, writeColIdx0)) {
        throw new Error(`Cannot overwrite protected formula column: ${writeCol}${uRowNum}`);
      }
      const targetCellRef = `${writeCol}${uRowNum}`;
      const safeVal = sanitizeFormulaInput(v);
      if (preloadedGroup) {
        const origColIdx0 = u._coord.colIdx0;
        if (Number.isFinite(uRowNum) && uRowNum >= 1 && writeColIdx0 >= 0) {
          if (!preloadedGroup.allRows[uRowNum - 1]) preloadedGroup.allRows[uRowNum - 1] = [];
          preloadedGroup.allRows[uRowNum - 1][writeColIdx0] = safeVal;
          if (origColIdx0 !== writeColIdx0 && origColIdx0 >= 0) preloadedGroup.allRows[uRowNum - 1][origColIdx0] = safeVal;
          if (uRowNum === preloadedGroup.parentRowNum && preloadedGroup.parentRow) {
            preloadedGroup.parentRow[writeColIdx0] = safeVal;
            if (origColIdx0 !== writeColIdx0 && origColIdx0 >= 0) preloadedGroup.parentRow[origColIdx0] = safeVal;
          }
        }
      }
      const TEXT_JOB_COLS_MULTI = new Set(["A", "B", "C", "E", "H", "V", "AB", "AE", "AI", "AJ", "AK"]);
      const sheetCellVal =
        TEXT_JOB_COLS_MULTI.has(writeCol) && !(typeof safeVal === "string" && safeVal.trim().startsWith("="))
          ? formatTextForSheetUserEntered(safeVal)
          : safeVal;
      return {
        range: `${tabName}!${targetCellRef}`,
        values: [[sheetCellVal]]
      };
    });
    if (isJobCosting && targetRowNum) {
      const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, targetRowNum, {
        hasExplicitContractorCosts: Boolean(writtenColsParentLegacy.has("K") && costUpdate && String(costUpdate.value || "").trim() !== "")
      });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        if (["AH", "M", "N", "O", "AO"].includes(fCol)) {
          const fIdx = fCol.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
          if (
            shouldStampJobCostingFormulaCol_({
              tabName,
              fCol,
              fIdx,
              writtenColsParent: writtenColsParentLegacy,
              valuesRow: preEditValuesRow,
              formulasRow: preEditFormulasRow,
              isBlankNewRow,
            })
          ) {
            initialBatchData.push({ range: `${tabName}!${fCol}${targetRowNum}`, values: [[fStr]] });
          }
        }
      }
    }

    // If Revenue (AG), Direct Costs (AH), Dates (AL, AM), or Type (AJ) change, synchronize placeholders or provision retainer rows
    let backgroundProvisioning = false;
    let invoiceSlotUpdates = [];
    let expenseSlotUpdates = [];
    let retainerTrimmed = 0;
    let retainerGrown = 0;
    let retainerTrimmedRowNums = [];
    let retainerAddedChildRows = [];
    let retainerShiftedExistingRows = false;

    let resolvedClient = req.body.clientName || "";
    if (!resolvedClient) {
      resolvedClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
    }
    const clientUpdate = findUpdateByCol(["A"]);
    const jobNameUpdate = findUpdateByCol(["B"]);
    const effectiveClient = clientUpdate ? String(clientUpdate.value || "") : (endClientName || "");
    const effectiveJobName = jobNameUpdate ? String(jobNameUpdate.value || "") : (jobName || "");

    const isRetainerStructuralOp =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      targetRowNum &&
      (isChangingToRetainer || (isExistingRetainer && (startDateUpdate || endDateUpdate)));

    let deferredSheetWrite = false;
    let pendingBatchDataToWrite = null;
    let removedJobFieldInvoiceNos = [];

    if (isRetainerStructuralOp) {
      if (initialBatchData.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: initialBatchData
          },
          _skipFormulaRecompute: true
        });
      }

      if (isChangingToRetainer) {
        await provisionRetainerChildRows_(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          clientName: resolvedClient,
          parentRowNum: targetRowNum,
          client: effectiveClient,
          jobName: effectiveJobName,
        });
      } else if (startDateUpdate) {
        const retStartResult = await executeChangeRetainerStartDate(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          client: effectiveClient,
          jobName: effectiveJobName,
          parentRowNum: targetRowNum,
          newStartDate: startDateUpdate.value,
          newEndDate: endDateUpdate ? endDateUpdate.value : undefined,
          noEndDate: endDateUpdate ? isNoEndDateSentinel(endDateUpdate.value) : undefined,
          newMonthlyAmount: revUpdate ? revUpdate.value : undefined,
          clientName: resolvedClient,
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          preloadedTolerances,
          isAdmin: isSysAdmin,
        });
        if (retStartResult && !retStartResult.success) {
          return res.status(200).json(retStartResult);
        }
        retainerTrimmed = retStartResult?.trimmed || 0;
        retainerGrown = retStartResult?.grown || 0;
        retainerShiftedExistingRows = Boolean(retStartResult?.shiftedExistingRows);
        if (Array.isArray(retStartResult?.trimmedRowNums)) retainerTrimmedRowNums = retStartResult.trimmedRowNums;
        if (Array.isArray(retStartResult?.addedChildRows)) retainerAddedChildRows = retStartResult.addedChildRows;
        if (Array.isArray(retStartResult?.updatedChildSlots)) {
          invoiceSlotUpdates.push(...retStartResult.updatedChildSlots);
        }
      } else if (endDateUpdate) {
        const retEndResult = await executeChangeRetainerEndDate(sheets, {
          clientSheetId: sheetIdClean,
          masterSheetId: resolvedMasterSheetId || req.body.masterSheetId,
          client: effectiveClient,
          jobName: effectiveJobName,
          parentRowNum: targetRowNum,
          newEndDate: endDateUpdate.value,
          noEndDate: isNoEndDateSentinel(endDateUpdate.value),
          clientName: resolvedClient,
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          preloadedTolerances,
          isAdmin: isSysAdmin,
        });
        if (retEndResult && !retEndResult.success) {
          return res.status(200).json(retEndResult);
        }
        retainerTrimmed = retEndResult?.trimmed || 0;
        retainerGrown = retEndResult?.grown || 0;
        if (Array.isArray(retEndResult?.trimmedRowNums)) retainerTrimmedRowNums = retEndResult.trimmedRowNums;
        if (Array.isArray(retEndResult?.addedChildRows)) retainerAddedChildRows = retEndResult.addedChildRows;
      }
    } else {
      const combinedBatchData = [...initialBatchData];

      // BATCH INVOICES & AUTOMATIC PLACEHOLDER SYNC
      if (hasInvoices && targetRowNum) {
        const parseMoneyField = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
        const activeInvoices = invoices.filter(inv =>
          !inv.isDeleted && (
            (inv.amount !== "" && parseMoneyField(inv.amount) > 0) ||
            (inv.ofWhichRechgd !== "" && parseMoneyField(inv.ofWhichRechgd) > 0) ||
            (inv.ref && String(inv.ref).trim() !== "") ||
            inv.sentDate
          )
        );
        const keptInvRefsLower = new Set(
          activeInvoices
            .filter((inv) => inv.ref && !isPlaceholderInvoice(inv.ref, inv.status))
            .map((inv) => String(inv.ref).trim().replace(/^#/, "").toLowerCase())
        );
        if (tabName === "Confirmed" && Array.isArray(preloadedGroup?.allRowNums) && Array.isArray(preloadedGroup?.allRows)) {
          for (const rNum of preloadedGroup.allRowNums) {
            const prevRow = preloadedGroup.allRows[rNum - 1] || [];
            for (const s of [1, 2, 3]) {
              const baseCol = s === 1 ? 41 : s === 2 ? 48 : 55;
              const prevRef = String(prevRow[baseCol + 1] || "").trim();
              const prevSt = String(prevRow[baseCol + 4] || "").trim();
              if (prevRef && !isPlaceholderInvoice(prevRef, prevSt)) {
                const normPrev = prevRef.replace(/^#/, "").toLowerCase();
                if (!keptInvRefsLower.has(normPrev)) {
                  removedJobFieldInvoiceNos.push(prevRef);
                }
              }
            }
          }
        }

        const effectiveRev = revUpdate
          ? parseMoneyField(revUpdate.value)
          : parseMoneyField(preloadedGroup?.parentRow?.[32]);
        const effectiveRechgd = tabName === "Confirmed"
          ? (rechUpdate ? parseMoneyField(rechUpdate.value) : parseMoneyField(preloadedGroup?.parentRow?.[17]))
          : 0;
        const effectiveBillable = Math.round((effectiveRev + effectiveRechgd) * 100) / 100;

        const totalInvoiced = activeInvoices.reduce((sum, inv) => sum + parseMoneyField(inv.amount), 0);
        const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
        const needsAutoPlaceholder = !isExistingRetainer && remainingUninvoiced > 0.01 && effectiveBillable > 0;
        const totalManualRechgd = activeInvoices.reduce((sum, inv) => sum + parseMoneyField(inv.ofWhichRechgd), 0);
        const remainingRechgd = tabName === "Confirmed"
          ? Math.max(0, Math.min(remainingUninvoiced, Math.round((effectiveRechgd - totalManualRechgd) * 100) / 100))
          : 0;

        const totalSlotsNeeded = activeInvoices.length + (needsAutoPlaceholder ? 1 : 0);
        const rowsNeeded = Math.max(1, Math.ceil(totalSlotsNeeded / 3));

        let allJobRowNums = preloadedGroup?.allRowNums ? [...preloadedGroup.allRowNums] : [targetRowNum];
        if (allJobRowNums.length === 0) allJobRowNums = [targetRowNum];

        // If more rows needed than currently exist, create child rows
        if (rowsNeeded > allJobRowNums.length && !isExistingRetainer) {
          for (let r = allJobRowNums.length; r < rowsNeeded; r++) {
            const lastRowNum = allJobRowNums[allJobRowNums.length - 1];
            const childResult = await insertChildJobRow_(
              sheets,
              sheetIdClean,
              lastRowNum,
              effectiveClient,
              effectiveJobName,
              { cachedAllRows: preloadedGroup?.allRows, deferValueWrites: true, tabName }
            );
            const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
            if (childResult?.valueUpdates) combinedBatchData.push(...childResult.valueUpdates);
            if (Array.isArray(preloadedGroup?.allRows) && Number.isInteger(newRowNum) && newRowNum >= 1) {
              preloadedGroup.allRows.splice(newRowNum - 1, 0, [effectiveClient || "", effectiveJobName || ""]);
            }
            allJobRowNums.push(newRowNum);
          }
        }

        const isConfTab = tabName === "Confirmed";
        const slotCols = {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" }
        };

        const daysToPayDefault = preloadedTolerances?.defaultDaysToPay || 30;
        const jobStartDate = preloadedGroup?.parentRow?.[37] ? parseSheetDate(preloadedGroup.parentRow[37]) : new Date();

        allJobRowNums.forEach((rNum, rowIdx) => {
          for (let s = 1; s <= 3; s++) {
            const slotGlobalIdx = rowIdx * 3 + (s - 1);
            const cols = slotCols[s];
            const writeRange = isConfTab
              ? `${tabName}!${cols.a}${rNum}:${cols.cm}${rNum}`
              : `${tabName}!${cols.a}${rNum}:${cols.st}${rNum}`;
            if (slotGlobalIdx < activeInvoices.length) {
              const inv = activeInvoices[slotGlobalIdx];
              const amt = parseMoneyField(inv.amount);
              // Manual invoices MUST have blank ref ("")!
              const ref = formatInvoiceRefForSheet(inv.ref || "");
              const sent = toSheetDateFormat(inv.sentDate) || "";
              const days = parseInt(inv.daysToPay, 10) || daysToPayDefault;
              const st = formatTextForSheetUserEntered(canonicalizeInvoiceStatus(inv.status) || "");
              if (isConfTab) {
                const rechAmtNum = Math.round(parseMoneyField(inv.ofWhichRechgd) * 100) / 100;
                const rechVal = rechAmtNum > 0 ? rechAmtNum : "";
                const cmVal = rechAmtNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
                combinedBatchData.push({
                  range: writeRange,
                  values: [[amt, ref, sent, days, st, rechVal, cmVal]]
                });
              } else {
                combinedBatchData.push({
                  range: writeRange,
                  values: [[amt, ref, sent, days, st]]
                });
              }
            } else if (needsAutoPlaceholder && slotGlobalIdx === activeInvoices.length) {
              // Write ONE automatic placeholder for the remaining gap
              const autoRef = generateAutoPlaceholderRef_("PLACE-INV");
              const sent = toSheetDateFormat(jobStartDate || new Date());
              if (isConfTab) {
                const rechVal = remainingRechgd > 0 ? remainingRechgd : "";
                combinedBatchData.push({
                  range: writeRange,
                  values: [[remainingUninvoiced, autoRef, sent, daysToPayDefault, "", rechVal, ""]]
                });
              } else {
                combinedBatchData.push({
                  range: writeRange,
                  values: [[remainingUninvoiced, autoRef, sent, daysToPayDefault, ""]]
                });
              }
            } else {
              // Clear unused slot
              combinedBatchData.push({
                range: writeRange,
                values: [isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""]]
              });
            }
          }
        });
      }

      if ((tabName === "Confirmed" || tabName === "Pipeline") && targetRowNum) {
        const adjustOpts = { preloadedGroup, preloadedTolerances, returnBatchDataOnly: true };
        if ((revUpdate || rechUpdate) && !hasInvoices) {
          const revNum = revUpdate
            ? parseFloat(String(revUpdate.value || "").replace(/[£$€,\s]/g, "")) || 0
            : (parseFloat(String(preloadedGroup?.parentRow?.[32] || "0").replace(/[£$€,\s]/g, "")) || 0);
          const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], revNum, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields revenue placeholder adjust failed:", e.message);
            return null;
          });
          if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
          if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        } else if (!isExistingRetainer && dateUpdate && !hasInvoices) {
          const invAdj = await adjustJobInvoicePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], undefined, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields date invoice placeholder adjust failed:", e.message);
            return null;
          });
          if (invAdj?.slotUpdates) invoiceSlotUpdates = invAdj.slotUpdates;
          if (invAdj?.batchData?.length) combinedBatchData.push(...invAdj.batchData);
        }

        if (costUpdate) {
          const costNum = costUpdate?._coord?.colLetters === "K" ? undefined : (parseFloat(String(costUpdate.value || "").replace(/[£$€,\s]/g, "")) || 0);
          const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], costNum, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields expense placeholder adjust failed:", e.message);
            return null;
          });
          if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
          if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
        } else if (!isExistingRetainer && dateUpdate) {
          const expAdj = await adjustJobExpensePlaceholders_(sheets, sheetIdClean, tabName, [targetRowNum], undefined, resolvedMasterSheetId, null, adjustOpts).catch(e => {
            console.warn("Job fields date expense placeholder adjust failed:", e.message);
            return null;
          });
          if (expAdj?.slotUpdates) expenseSlotUpdates = expAdj.slotUpdates;
          if (expAdj?.batchData?.length) combinedBatchData.push(...expAdj.batchData);
        }
      }

      if (combinedBatchData.length > 0) {
        const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null);
        const canDeferGoogleSheetWrite =
          Boolean(req.body.deferSheetWrite) &&
          sbCtx?.clientMode !== "supabase" &&
          !hasInvoices;

        if (canDeferGoogleSheetWrite) {
          deferredSheetWrite = true;
          pendingBatchDataToWrite = combinedBatchData;
        } else {
          await withRetry(() =>
            sheets.spreadsheets.values.batchUpdate({
              spreadsheetId: sheetIdClean,
              requestBody: {
                valueInputOption: "USER_ENTERED",
                data: combinedBatchData
              },
              _skipFormulaRecompute: true
            })
          );
        }
      }
    }

    const resolvedEndClient = effectiveClient || endClientName || "";
    const resolvedJobName = effectiveJobName || jobName || "";
    const jobIdentifier = resolvedEndClient && resolvedJobName ? `"${resolvedEndClient} - ${resolvedJobName}"` : `Row ${rowNum}`;
    const fieldSummary = updates.map(u => u.fieldName || u.colLetter).join(", ");
    const activityLogPayload = {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: resolvedClient,
      category: "JOB",
      action: "Job Fields Updated",
      summary: `Updated ${fieldSummary} for ${jobIdentifier}${legacyCrmOverrideUsed ? " (admin CRM override)" : ""}`,
      details: {
        tabName,
        rowNum,
        updates,
        endClient: resolvedEndClient,
        jobName: resolvedJobName,
        clientName: resolvedClient,
        isRetainer: isRetainerJob,
        trimmed: retainerTrimmed,
        grown: retainerGrown,
        ...(legacyCrmOverrideUsed ? { adminCrmOverride: true } : {}),
      }
    };

    if (tabName === "Confirmed" && resolvedClient && hasInvoices && removedJobFieldInvoiceNos.length > 0) {
      await reopenUnassignedAlertsInMemory(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: resolvedClient,
        clientSheetId: sheetIdClean,
        invoiceNos: removedJobFieldInvoiceNos,
      }).catch(() => { });
    }

    if (deferredSheetWrite && pendingBatchDataToWrite) {
      const pendingBatchId = await recordPendingJobFieldOverlay_(sheetIdClean, pendingBatchDataToWrite);
      waitUntil(
        (async () => {
          try {
            await withRetry(() =>
              sheets.spreadsheets.values.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: {
                  valueInputOption: "USER_ENTERED",
                  data: pendingBatchDataToWrite
                },
                _skipFormulaRecompute: true
              })
            );
          } catch (writeErr) {
            console.error("❌ Deferred update_job_fields Google Sheet write failed:", writeErr);
          } finally {
            await clearPendingJobFieldOverlay_(sheetIdClean, pendingBatchId).catch(() => { });
          }
          await Promise.all([
            invalidatePmaClientCache(sheetIdClean, resolvedMasterSheetId || req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(e =>
              console.warn("Cache invalidate failed in update_job_fields:", e.message)
            ),
            logPmaActivity(sheets, activityLogPayload).catch(e => console.error("PMA log failed:", e))
          ]);
        })()
      );
    } else {
      await Promise.all([
        flushImmediateAndScheduleBackgroundClientRecomputes(sheets, resolvedClient).catch(e =>
          console.warn("Immediate client recompute failed in update_job_fields:", e.message)
        ),
        invalidatePmaClientCache(sheetIdClean, resolvedMasterSheetId || req.body.masterSheetId, ["jobs", "invoices", "outgoings", "retainers", "cash"]).catch(e =>
          console.warn("Cache invalidate failed in update_job_fields:", e.message)
        ),
      ]);
      waitUntil(
        logPmaActivity(sheets, activityLogPayload).catch(e => console.error("PMA log failed:", e))
      );
    }

    return res.status(200).json({
      success: true,
      deferredSheetWrite,
      backgroundProvisioning,
      invoiceSlotUpdates,
      expenseSlotUpdates,
      trimmed: retainerTrimmed,
      grown: retainerGrown,
      trimmedRowNums: retainerTrimmedRowNums,
      addedChildRows: retainerAddedChildRows,
      shiftedExistingRows: retainerShiftedExistingRows,
      isRetainer: isRetainerJob
    });
  } catch (err) {
    console.error("❌ update_job_fields error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleCreateJobFromInvoice(req, res, sheets) {
  const { clientSheetId, jobName, projectCode, revenue, directCosts, vatYesNo, projectType, startDate, endDate, invoice } = req.body;
  if (!clientSheetId || !invoice) return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  const createFromInvDateCheck = validateDateRange(startDate, endDate, {
    allowNoEndDate: Boolean(String(projectType || "").trim().toLowerCase() === "retainer" && isNoEndDateSentinel(endDate)),
    requireStart: false,
    requireEnd: false,
  });
  if (!createFromInvDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: createFromInvDateCheck.error || "End date cannot be earlier than start date.",
    });
  }
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const startRow = 2;

    // Scan Confirmed tab across full width A1:CR5000 to find the true next available row
    const isRetainerReq = String(projectType || "").trim().toLowerCase() === "retainer";
    let targetMasterId = (req.body.masterSheetId || invoice.masterSheetId)
      ? (extractSheetIdFromUrl(req.body.masterSheetId || invoice.masterSheetId) || req.body.masterSheetId || invoice.masterSheetId)
      : null;

    if (!isRetainerReq) {
      const directCreateRes = await createJobFromInvoiceDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        masterSheetId: targetMasterId || "",
        jobName,
        projectCode,
        revenue,
        directCosts,
        vatYesNo,
        projectType,
        startDate,
        endDate,
        daysToPay: req.body.daysToPay,
        rechargedExpenses: req.body.rechargedExpenses,
        invoice,
      });
      if (directCreateRes?.handled) {
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directCreateRes.clientName || req.body.clientName || "";
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directCreateRes.newRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directCreateRes.newRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directCreateRes.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directCreateRes.newRowNum,
          jobUuid: directCreateRes.jobUuid,
          backgroundProvisioning: false,
        });
      }
    } else {
      const formatSheetDatePre = (dStr) => toSheetDateFormat(dStr);
      const rawInvRech = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
      const rawJobRech = Math.round((parseFloat(req.body.rechargedExpenses ?? invoice.ofWhichRechgd) || 0) * 100) / 100;
      const parsedRevPre = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
        ? (parseFloat(revenue) || 0)
        : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - rawInvRech) * 100) / 100);
      let preDaysToPay = undefined;
      const explicitDaysPre = req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay;
      const looksLikeDatePre = (val) => {
        if (!val) return false;
        const s = String(val).trim();
        return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) ||
          /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) ||
          /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) ||
          /[A-Za-z]{3,9}/.test(s);
      };
      if (explicitDaysPre !== undefined && explicitDaysPre !== null && explicitDaysPre !== "" && !looksLikeDatePre(explicitDaysPre)) {
        const parsedDaysPre = parseInt(String(explicitDaysPre).replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(parsedDaysPre) && parsedDaysPre >= 0 && parsedDaysPre <= 365) {
          preDaysToPay = Math.min(365, Math.max(0, parsedDaysPre));
        }
      } else if (invoice.sentDate && invoice.dueDate) {
        const sentPre = parseSheetDate(invoice.sentDate);
        const duePre = parseSheetDate(invoice.dueDate);
        if (sentPre && duePre) {
          const diffPre = Math.round((duePre.getTime() - sentPre.getTime()) / 86400000);
          if (!Number.isNaN(diffPre)) {
            if (diffPre > 0) preDaysToPay = Math.min(365, Math.max(0, diffPre));
            else if (invoice.status?.toLowerCase() === "paid") preDaysToPay = 0;
          }
        }
      }
      const directFixedCreate = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        projectCode: projectCode || "",
        monthlyRevenue: parsedRevPre,
        monthlyDirectCosts: parseFloat(directCosts) || 0,
        rechargedExpenses: rawJobRech,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDatePre(startDate || invoice.sentDate),
        endDate: (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
          ? formatSheetDatePre(endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!endDate || req.body.noEndDate || isNoEndDateSentinel(endDate)),
        invoiceSendDay: undefined,
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: sanitizeFormulaInput(stripSheetTextEscape(invoice.invoiceNo || "")),
            sentDate: formatSheetDatePre(invoice.sentDate),
            daysToPay: preDaysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: rawInvRech > 0 ? rawInvRech : "",
            costMonth: rawInvRech > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        useJobCostingCols: true,
      });
      if (directFixedCreate?.handled) {
        if (!directFixedCreate.success) {
          return res.status(directFixedCreate.statusCode || 400).json({ success: false, error: directFixedCreate.error || "Failed creating retainer job from invoice" });
        }
        const endClient = invoice?.client || "";
        const createdJob = jobName || invoice?.job || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedCreate.clientName || req.body.clientName || "";
        if (invoice?.invoiceNo) {
          await resolveAssignedAlertsInMemoryAndCache(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            invoiceNos: [invoice.invoiceNo],
            sessionId: req.body.sessionId || null,
          }).catch(() => { });
        }
        const logPromise = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Job Created from Invoice",
          summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${directFixedCreate.parentRowNum})`,
          details: {
            jobName: createdJob,
            endClient,
            clientName: tenantClient,
            invoiceNumber: invoice?.invoiceNo,
            amount: invoice?.amount,
            projectCode,
            revenue,
            row: directFixedCreate.parentRowNum,
          },
        }).catch(e => console.error("PMA log failed:", e));
        if (typeof waitUntil === "function") {
          try { waitUntil(logPromise); } catch (_) { }
        }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedCreate.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          newRowNum: directFixedCreate.parentRowNum,
          jobUuid: directFixedCreate.jobUuid || null,
          backgroundProvisioning: false,
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isRetainerReq
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : getSheetGid(sheets, sheetIdClean, "Confirmed").catch(() => null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = resolveEditableJobSheetMeta(metaResp?.data?.sheets || [], "confirmed");

    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasRech = hasNonZeroMoney_(row[17]);
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      for (let c = 41; c <= 61; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let newRow = Math.max(startRow, lastJobRow + 1);
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89].every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        newRow = r + 1; // 1-indexed
        break;
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Days to pay calculation and sanitisation:
    // MUST strictly be an integer number of days (defaulting to DataChgAlert!B52), NEVER a date string.
    let finalDaysToPay = clientDefaultDays;
    const explicitDays = req.body.daysToPay !== undefined ? req.body.daysToPay : invoice.daysToPay;

    const looksLikeDate = (val) => {
      if (!val) return false;
      const s = String(val).trim();
      return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) || // ISO YYYY-MM-DD
        /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) || // 15-Oct-26
        /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) || // 15/10/2026
        /[A-Za-z]{3,9}/.test(s); // contains month text
    };

    if (explicitDays !== undefined && explicitDays !== null && explicitDays !== "" && !looksLikeDate(explicitDays)) {
      const parsedDays = parseInt(String(explicitDays).replace(/[^\d-]/g, ""), 10);
      if (!isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365) {
        finalDaysToPay = parsedDays;
      }
    } else if (invoice.sentDate && invoice.dueDate) {
      const sent = parseSheetDate(invoice.sentDate);
      const due = parseSheetDate(invoice.dueDate);
      if (sent && due) {
        const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
        if (!isNaN(diff)) {
          finalDaysToPay = diff > 0 ? diff : (invoice.status?.toLowerCase() === "paid" ? 0 : clientDefaultDays);
        }
      }
    }

    finalDaysToPay = typeof finalDaysToPay === "number" && !isNaN(finalDaysToPay) ? Math.min(365, Math.max(0, finalDaysToPay)) : clientDefaultDays;

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const todayFormatted = formatSheetDate(new Date());
    const isRetainer = String(projectType || "").trim().toLowerCase() === "retainer";
    const resolvedRetainerEndDate = (endDate && !req.body.noEndDate && !isNoEndDateSentinel(endDate))
      ? formatSheetDate(endDate)
      : NO_END_DATE_SHEET_VALUE;

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const rawRechgd = req.body.rechargedExpenses ?? invoice.ofWhichRechgd;
    const parsedRechgd = Math.round((parseFloat(rawRechgd) || 0) * 100) / 100;
    const invRechgd = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
    const parsedRev = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
      ? (parseFloat(revenue) || 0)
      : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - invRechgd) * 100) / 100);
    const parsedDir = parseFloat(directCosts) || 0;
    const resolvedStartStr = formatSheetDate(startDate || invoice.sentDate);
    const resolvedEndStr = isRetainer ? resolvedRetainerEndDate : formatSheetDate(endDate || invoice.dueDate);

    const updateData = [
      { range: `Confirmed!A${newRow}`, values: [[sanitizeFormulaInput(invoice.client || "")]] },
      { range: `Confirmed!B${newRow}`, values: [[sanitizeFormulaInput(jobName || invoice.job || "")]] },
      { range: `Confirmed!C${newRow}`, values: [[sanitizeFormulaInput(projectCode || "")]] },
      { range: `Confirmed!D${newRow}`, values: [[todayFormatted]] },
      { range: `Confirmed!AI${newRow}`, values: [[sanitizeFormulaInput(vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"))]] },
      { range: `Confirmed!AJ${newRow}`, values: [[sanitizeFormulaInput(projectType || "Project")]] },
    ];
    if (parsedRechgd > 0) {
      updateData.push({ range: `Confirmed!R${newRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `Confirmed!AG${newRow}`, values: [[parsedRev]] },
        { range: `Confirmed!AL${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!AM${newRow}`, values: [[resolvedEndStr]] },
      );
      if (parsedDir > 0) {
        updateData.push({ range: `Confirmed!K${newRow}`, values: [[parsedDir]] });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newRow, { hasExplicitContractorCosts: parsedDir > 0 });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `Confirmed!${fCol}${newRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `Confirmed!AG${newRow}`, values: [[parsedRev]] },
        { range: `Confirmed!AH${newRow}`, values: [[parsedDir]] },
        { range: `Confirmed!AL${newRow}`, values: [[resolvedStartStr]] },
        { range: `Confirmed!AM${newRow}`, values: [[resolvedEndStr]] },
      );
    }

    let retainerPlan = null;
    if (isRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: newRow,
        client: invoice.client || "",
        jobName: jobName || invoice.job || "",
        monthlyRevenue: parsedRev,
        vat: vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"),
        startDate: formatSheetDate(startDate || invoice.sentDate),
        endDate: resolvedRetainerEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: [
          {
            amount: parseFloat(invoice.amount) || 0,
            ref: invoice.invoiceNo || "",
            sentDate: formatSheetDate(invoice.sentDate),
            daysToPay: finalDaysToPay,
            status: canonicalizeInvoiceStatus(invoice.status) || "",
            ofWhichRechgd: invRechgd > 0 ? invRechgd : "",
            costMonth: invRechgd > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "",
          },
        ],
        confirmedTabTitle: "Confirmed",
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    } else {
      updateData.push(
        { range: `Confirmed!AP${newRow}`, values: [[parseFloat(invoice.amount) || 0]] },
        { range: `Confirmed!AQ${newRow}`, values: [[formatInvoiceRefForSheet(invoice.invoiceNo || "")]] },
        { range: `Confirmed!AR${newRow}`, values: [[formatSheetDate(invoice.sentDate)]] },
        { range: `Confirmed!AS${newRow}`, values: [[finalDaysToPay]] },
        { range: `Confirmed!AT${newRow}`, values: [[formatTextForSheetUserEntered(canonicalizeInvoiceStatus(invoice.status) || "")]] },
        ...(invRechgd > 0 ? [
          { range: `Confirmed!AU${newRow}`, values: [[invRechgd]] },
          { range: `Confirmed!AV${newRow}`, values: [[sanitizeFormulaInput(String(invoice.costMonth || "").trim())]] },
        ] : []),
      );
    }

    // Format / group FIRST while sheet is idle (<1s), then write cell values SECOND so formatting never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    }
    if (!isRetainer) {
      await resetInvoiceSlotFormatting_(sheets, sheetIdClean, "Confirmed", newRow, 1);
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = invoice?.client || "";
    const createdJob = jobName || invoice?.job || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (invoice?.invoiceNo) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: [invoice.invoiceNo],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const logPromise = logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "INVOICES",
      action: "Job Created from Invoice",
      summary: `Created new job ${jobIdentifier} from invoice #${invoice?.invoiceNo} (£${invoice?.amount || 0}) (Row ${newRow})`,
      details: {
        jobName: createdJob,
        endClient,
        clientName: tenantClient,
        invoiceNumber: invoice?.invoiceNo,
        amount: invoice?.amount,
        projectCode,
        revenue,
        row: newRow
      }
    }).catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
    await invalidatePmaClientCache(
      sheetIdClean,
      targetMasterId,
      ["jobs", "invoices", "retainers", "cash"]
    ).catch(() => { });

    return res.status(200).json({ success: true, newRowNum: newRow, backgroundProvisioning: isRetainer });
  } catch (err) {
    console.error("❌ create_job_from_invoice error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAddNewJob(req, res, sheets) {
  const { clientSheetId, tabName, jobData } = req.body;
  if (!clientSheetId || !jobData || !jobData.jobName) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or required job data" });
  }
  const addJobDateCheck = validateDateRange(jobData.startDate, jobData.endDate, {
    allowNoEndDate: Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.noEndDate || isNoEndDateSentinel(jobData.endDate))
    ),
    requireStart: false,
    requireEnd: false,
  });
  if (!addJobDateCheck.valid) {
    return res.status(400).json({
      success: false,
      error: addJobDateCheck.error || "End date cannot be earlier than start date.",
    });
  }

  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const targetTab = (jobData.status || tabName || "Confirmed") === "Pipeline" ? "Pipeline" : "Confirmed";
    const creationOrigin = normalizeClientJobCreationOrigin(jobData?.creationOrigin, "manual");
    const startRow = 2;

    const isConfirmedRetainer =
      targetTab === "Confirmed" &&
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const parsedVarTag = parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
    const isVarRetainerMode = Boolean(
      String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer" &&
      (jobData.isVariableRetainer || String(jobData.retainerMode || "").toLowerCase() === "variable" || parsedVarTag)
    );

    if (isConfirmedRetainer && isVarRetainerMode) {
      const varRes = await createVariableRetainerSeries_(sheets, {
        clientSheetId: sheetIdClean,
        masterSheetId: jobData.masterSheetId || req.body.masterSheetId,
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: parsedVarTag?.seriesName || jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        baseRevenue: parsedVarTag?.baseRev ?? (parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0),
        baseDirectCosts: parsedVarTag?.baseDC ?? (parseFloat(jobData.directCosts) || 0),
        vat: jobData.vat || "Yes",
        startDate: jobData.startDate,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? parsedVarTag?.sendDay ?? null,
        setDateConf: true,
        dateConfirmedOverride: jobData.dateConfirmed ? toSheetDateFormat(jobData.dateConfirmed) : "",
        addedSource: creationOrigin,
      });
      if (!varRes.success) {
        return res.status(400).json({ success: false, error: varRes.error || "Failed to create variable retainer" });
      }
      const firstUi = varRes.createdRowsForUi?.[0] || {};
      return res.status(200).json({
        success: true,
        targetRow: varRes.firstRowNum,
        targetTab: "Confirmed",
        isVariableRetainer: true,
        childRowCount: varRes.monthCount,
        backgroundProvisioning: false,
        newJob: {
          id: `confirmed_${varRes.firstRowNum}`,
          tabName: "Confirmed",
          status: "Confirmed",
          client: jobData.client || "",
          jobName: firstUi.jobName || varRes.seriesName,
          projectCode: jobData.projectCode || "",
          addedAt: new Date().toISOString(),
          addedSource: creationOrigin,
          copiedToConf: null,
          note: "",
          isVariableRetainer: true,
          varRetainerMeta: parseVariableRetainerTag(firstUi.unevenSplit),
          rows: [firstUi],
        },
        createdRows: varRes.createdRowsForUi,
      });
    }

    if (!isConfirmedRetainer && isVarRetainerMode && !parsedVarTag) {
      jobData.unevenSplit = formatVariableRetainerTag({
        seriesName: jobData.jobName || "",
        baseRev: parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0,
        baseDC: parseFloat(jobData.directCosts) || 0,
        endDate: jobData.endDate,
        noEndDate: Boolean(jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        sendDay: jobData.invoiceSendDay || 28,
      });
    }

    let targetMasterId = (jobData.masterSheetId || req.body.masterSheetId)
      ? (extractSheetIdFromUrl(jobData.masterSheetId || req.body.masterSheetId) || jobData.masterSheetId || req.body.masterSheetId)
      : null;

    if (!isConfirmedRetainer) {
      let fastTols = null;
      try {
        if (!targetMasterId && sheetIdClean) {
          targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
        }
        fastTols = await getToleranceValues(sheets, targetMasterId || sheetIdClean);
      } catch { }
      const directNewJob = await addNewJobDirect({
        clientSheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        targetTab,
        jobData,
        defaultDaysToPay: parseInt(fastTols?.defaultDaysToPay, 10) || 30,
        tolerances: fastTols,
        addedSource: creationOrigin,
      });
      if (directNewJob?.handled) {
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const summaryAdditions = [];
        if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
        if (directNewJob.writtenInvoicesCount > 0) summaryAdditions.push(`${directNewJob.writtenInvoicesCount} invoice(s)`);
        if (directNewJob.writtenExpensesCount > 0) summaryAdditions.push(`${directNewJob.writtenExpensesCount} expense(s)`);
        const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directNewJob.clientName || req.body.clientName || "",
          category: "JOB",
          action: "Job Created",
          summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${directNewJob.targetRow})`,
          details: {
            tabName: targetTab,
            row: directNewJob.targetRow,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: jobData.likelihood,
            invoicesCount: directNewJob.writtenInvoicesCount,
            expensesCount: directNewJob.writtenExpensesCount,
            clientName: directNewJob.clientName || req.body.clientName || "",
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directNewJob.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          targetRow: directNewJob.targetRow,
          targetTab: directNewJob.targetTab,
          childRowCount: directNewJob.childRowCount || 0,
          jobUuid: directNewJob.jobUuid || null,
          backgroundProvisioning: false,
          newJob: directNewJob.newJob,
        });
      }
    } else if (isConfirmedRetainer && !isVarRetainerMode) {
      const revPre = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
      const dcPre = parseFloat(jobData.directCosts) || 0;
      const directFixedNew = await createFixedRetainerJobDirect({
        clientSheetId: sheetIdClean,
        masterSheetId: targetMasterId || "",
        clientName: req.body.clientName || "",
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        projectCode: jobData.projectCode || "",
        leadSource: jobData.leadSource || "",
        productLine: jobData.productLine || "",
        unevenSplit: jobData.unevenSplit || jobData.splitStr || "",
        dateConfirmed: jobData.dateConfirmed || jobData.dateAdded || new Date(),
        monthlyRevenue: revPre,
        monthlyDirectCosts: dcPre,
        rechargedExpenses: parseFloat(jobData.rechargedExpenses) || 0,
        vat: jobData.vat || "Yes",
        startDate: toSheetDateFormat(jobData.startDate),
        endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
          ? toSheetDateFormat(jobData.endDate)
          : NO_END_DATE_SHEET_VALUE,
        noEndDate: Boolean(!jobData.endDate || jobData.noEndDate || isNoEndDateSentinel(jobData.endDate)),
        invoiceSendDay: jobData.invoiceSendDay ?? sanitizeInheritedPlaceholderDefaults(jobData?.inheritedPlaceholderDefaults)?.invoiceSendDay ?? null,
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        initialExpenses: Array.isArray(jobData.expenses)
          ? jobData.expenses
          : (Array.isArray(jobData.directExpenses) ? jobData.directExpenses : []),
        useJobCostingCols: true,
        fixedVariable: jobData.fixedVariable,
        contractorCosts: jobData.contractorCosts,
        externalCosts: jobData.externalCosts,
        propSuccFeePct: jobData.propSuccFeePct,
        propSuccFeeRec: jobData.propSuccFeeRec,
        invNo: jobData.invNo,
        addedSource: creationOrigin,
      });
      if (directFixedNew?.handled) {
        if (!directFixedNew.success) {
          return res.status(directFixedNew.statusCode || 400).json({ success: false, error: directFixedNew.error || "Failed creating retainer job" });
        }
        const endClient = jobData.client || "";
        const createdJob = jobData.jobName || "Job";
        const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;
        const tenantClient = directFixedNew.clientName || req.body.clientName || "";
        const bgNewJobLog = logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "JOB",
          action: "Job Created",
          summary: `Created new Confirmed job ${jobIdentifier} (£${revPre}) (Row ${directFixedNew.parentRowNum})`,
          details: {
            tabName: "Confirmed",
            row: directFixedNew.parentRowNum,
            client: endClient,
            jobName: createdJob,
            projectCode: jobData.projectCode,
            revenue: jobData.revenue,
            directCosts: jobData.directCosts,
            vat: jobData.vat,
            projectRetainer: jobData.projectRetainer,
            productLine: jobData.productLine,
            leadSource: jobData.leadSource,
            startDate: jobData.startDate,
            endDate: jobData.endDate,
            likelihood: "100%",
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
        try { waitUntil(bgNewJobLog); } catch (_) { }
        memoryCache.del(`deleted_job_rows:${sheetIdClean}:confirmed`);
        await invalidatePmaClientCache(
          sheetIdClean,
          targetMasterId || directFixedNew.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
        const parentUiRow = {
          rowNum: directFixedNew.parentRowNum,
          isParent: true,
          tabName: "Confirmed",
          note: "",
          client: sanitizeFormulaInput(jobData.client || ""),
          jobName: sanitizeFormulaInput(jobData.jobName || ""),
          projectCode: sanitizeFormulaInput(jobData.projectCode || ""),
          dateConf: toSheetDateFormat(jobData.dateConfirmed || new Date()),
          leadSrc: sanitizeFormulaInput(jobData.leadSource || ""),
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          revenue: `£${revPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${dcPre.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: sanitizeFormulaInput(jobData.vat || "Yes"),
          projectRetainer: "Retainer",
          prodLine: sanitizeFormulaInput(jobData.productLine || ""),
          startDate: toSheetDateFormat(jobData.startDate),
          endDate: (jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate))
            ? toSheetDateFormat(jobData.endDate)
            : NO_END_DATE_SHEET_VALUE,
          likelihood: "100%",
          copiedToConf: null,
          leftToInvoice: "",
          costsOutstanding: "",
          invoiceSlots: [1, 2, 3].map(n => ({ slotNum: n, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" })),
          expenseSlots: [1, 2, 3].map(n => ({ slotNum: n, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false, note: "" })),
        };
        return res.status(200).json({
          success: true,
          targetRow: directFixedNew.parentRowNum,
          targetTab: "Confirmed",
          childRowCount: directFixedNew.childRowCount || 0,
          jobUuid: directFixedNew.jobUuid || null,
          backgroundProvisioning: false,
          newJob: {
            id: `confirmed_${directFixedNew.parentRowNum}`,
            jobUuid: directFixedNew.jobUuid || null,
            tabName: "Confirmed",
            status: "Confirmed",
            client: parentUiRow.client,
            jobName: parentUiRow.jobName,
            projectCode: parentUiRow.projectCode,
            addedAt: new Date().toISOString(),
            addedSource: creationOrigin,
            copiedToConf: null,
            note: "",
            rows: [parentUiRow, ...(directFixedNew.childRowsForUi || [])],
          },
        });
      }
    }

    const [resp, metaResp, tols] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A1:CR5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      isConfirmedRetainer
        ? sheets.spreadsheets
          .get(
            {
              spreadsheetId: sheetIdClean,
              fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
            },
            { timeout: 8000, retry: false }
          )
          .catch(() => null)
        : Promise.resolve(null),
      (async () => {
        try {
          if (!targetMasterId && sheetIdClean) {
            targetMasterId = await resolveMasterSheetIdForClient_(sheets, sheetIdClean, req.body.clientName || jobData.client);
          }
          return await getToleranceValues(sheets, targetMasterId || sheetIdClean);
        } catch (e) {
          return null;
        }
      })(),
    ]);
    const allRows = resp.data.values || [];
    const confirmedSheetMeta = (metaResp?.data?.sheets || []).find(
      s => s.properties?.title === targetTab || s.properties?.title === "Confirmed"
    ) || null;

    const isConfTarget = targetTab === "Confirmed";
    // Step 1: Find the last row with active job data
    let lastJobRow = startRow - 1;
    for (let i = startRow - 1; i < allRows.length; i++) {
      const row = allRows[i] || [];
      const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
      const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
      const hasRech = isConfTarget && hasNonZeroMoney_(row[17]);
      const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
      const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

      let hasSlotData = false;
      const maxInvCol = isConfTarget ? 61 : 59;
      for (let c = 41; c <= maxInvCol; c++) {
        if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
      }
      if (!hasSlotData) {
        for (let c = 75; c <= 95; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
      }

      if (hasA || hasB || hasRev || hasDates || hasSlotData || hasRech) {
        lastJobRow = i + 1; // 1-indexed
      }
    }

    // Step 2: Find the FIRST blank row beneath all existing jobs
    let targetRow = Math.max(startRow, lastJobRow + 1);
    const blankCheckCols = isConfTarget
      ? [0, 1, 2, 3, 4, 17, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 46, 47, 48, 55, 75, 82, 89]
      : [0, 1, 2, 3, 4, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 48, 55, 75, 82, 89];
    for (let r = lastJobRow; r < allRows.length; r++) {
      const row = allRows[r] || [];
      const isBlank = blankCheckCols.every(idx => {
        const v = row[idx];
        if (idx === 17) return !hasNonZeroMoney_(v);
        return v === undefined || v === null || String(v).trim() === "";
      });
      if (isBlank) {
        targetRow = r + 1; // 1-indexed
        break;
      }
    }

    const formatSheetDate = (dStr) => toSheetDateFormat(dStr);
    const isRetainerJob = String(jobData.projectRetainer || "").trim().toLowerCase() === "retainer";
    const resolvedEndDate = isRetainerJob
      ? ((jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate)) ? formatSheetDate(jobData.endDate) : NO_END_DATE_SHEET_VALUE)
      : (isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : formatSheetDate(jobData.endDate));

    const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
    const parsedRev = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
    const parsedDir = parseFloat(jobData.directCosts) || 0;
    const resolvedStartStr = formatSheetDate(jobData.startDate);

    const updateData = [
      { range: `${targetTab}!A${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.client || "")]] },
      { range: `${targetTab}!B${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.jobName || "")]] },
      { range: `${targetTab}!C${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.projectCode || "")]] },
      { range: `${targetTab}!D${targetRow}`, values: [[formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date())]] },
      { range: `${targetTab}!E${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.leadSource || "")]] },
      { range: `${targetTab}!AI${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.vat || "Yes")]] },
      { range: `${targetTab}!AJ${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.projectRetainer || "Project")]] },
      { range: `${targetTab}!AK${targetRow}`, values: [[formatTextForSheetUserEntered(jobData.productLine || "")]] },
    ];

    const parsedRechgd = isConfTarget ? (Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100) : 0;
    if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
      updateData.push({ range: `${targetTab}!R${targetRow}`, values: [[parsedRechgd]] });
    }

    if (isJobCosting) {
      updateData.push(
        { range: `${targetTab}!AG${targetRow}`, values: [[parsedRev]] },
        { range: `${targetTab}!AL${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!AM${targetRow}`, values: [[resolvedEndDate]] },
      );
      const hasExplicitContractor =
        (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
        (jobData.contractorCosts === undefined && parsedDir > 0);
      if (hasExplicitContractor) {
        const cVal = jobData.contractorCosts !== undefined
          ? (parseFloat(String(jobData.contractorCosts).replace(/[£$€,\s]/g, "")) || 0)
          : parsedDir;
        updateData.push({ range: `${targetTab}!K${targetRow}`, values: [[cVal]] });
      }
      if (jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== "") {
        updateData.push({
          range: `${targetTab}!Q${targetRow}`,
          values: [[parseFloat(String(jobData.externalCosts).replace(/[£$€,\s]/g, "")) || 0]],
        });
      }
      const jcFormulas = getJobCostingRowFormulasLetterMap(targetTab, targetRow, { hasExplicitContractorCosts: hasExplicitContractor });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        updateData.push({ range: `${targetTab}!${fCol}${targetRow}`, values: [[fStr]] });
      }
    } else {
      updateData.push(
        { range: `${targetTab}!AG${targetRow}`, values: [[parseFloat(jobData.revenue) || 0]] },
        { range: `${targetTab}!AH${targetRow}`, values: [[parsedDir]] },
        { range: `${targetTab}!AL${targetRow}`, values: [[resolvedStartStr]] },
        { range: `${targetTab}!AM${targetRow}`, values: [[resolvedEndDate]] },
      );
    }

    if (jobData.unevenSplit || jobData.splitStr) {
      const splitVal = sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || "");
      if (splitVal) {
        if (String(splitVal).trim().toLowerCase().startsWith("[split]")) {
          const splitAllowed = await isClientUnevenSplitEnabled_(sheets, sheetIdClean);
          if (!splitAllowed) {
            return res.status(400).json({
              success: false,
              error: "Uneven revenue splits are not enabled for this client.",
            });
          }
        }
        updateData.push({ range: `${targetTab}!AE${targetRow}`, values: [[splitVal]] });
      }
    }

    if (targetTab === "Pipeline" && jobData.likelihood !== undefined && jobData.likelihood !== null && jobData.likelihood !== "") {
      const normalizedL = normalizeLikelihoodInput(jobData.likelihood);
      if (normalizedL) {
        updateData.push({ range: `${targetTab}!AN${targetRow}`, values: [[normalizedL]] });
      }
    }

    // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
    let clientDefaultDays = 30;
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
      clientDefaultDays = b52Val;
    }

    // Invoice Slots - skipped on parent row for Confirmed Retainers (handled on child rows in background)
    const invoiceSlotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };
    const finalInvoicesList = [];
    let writtenInvoicesCount = 0;
    if (!isConfirmedRetainer && jobData.invoices && Array.isArray(jobData.invoices)) {
      jobData.invoices.forEach((inv, idx) => {
        const amt = parseFloat(inv.amount) || 0;
        const rechAmt = isConfTarget ? (Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100) : 0;
        const costMonth = (isConfTarget && rechAmt > 0) ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
        const ref = formatInvoiceRefForSheet(inv.invoiceNo || "");
        const sent = formatSheetDate(inv.sentDate);
        let days = clientDefaultDays;
        if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
          const sDays = String(inv.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
            const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) days = p;
          }
        }
        const st = formatTextForSheetUserEntered(canonicalizeInvoiceStatus(inv.status) || "");
        if (amt > 0 || rechAmt > 0 || ref || sent || st) {
          writtenInvoicesCount++;
          const rowOffset = inv.rowOffset !== undefined ? inv.rowOffset : Math.floor(idx / 3);
          const slotNum = inv.slotNum || ((idx % 3) + 1);
          finalInvoicesList.push({ rowOffset, slotNum, amt, ref, sent, days, st, ofWhichRechgd: rechAmt, costMonth });
        }
      });
    }

    const isPipelineFixedRetainer =
      !isConfTarget &&
      isRetainerJob &&
      !parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
    const inherited = sanitizeInheritedPlaceholderDefaults(jobData?.inheritedPlaceholderDefaults);

    const billableRev = Math.round(((parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0) + parsedRechgd) * 100) / 100;
    if (!isConfirmedRetainer && writtenInvoicesCount === 0 && billableRev > 0) {
      const feeRev = parseFloat(jobData.revenue ?? jobData.jobRevenue) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      if (isPipelineFixedRetainer) {
        const defaultInvDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
        const retInvDay = inherited?.invoiceSendDay || defaultInvDay;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let invDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retInvDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (invDate < curMonthStart) invDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: invDate, amt: feeRev }];
      } else {
        allocations = feeRev > 0
          ? calculateRevenueSplit(feeRev, tols?.invoiceLogicMode || "50-50", startDate, endDate, tols?.retainerInvoiceDay || 28, 0)
          : [{ date: endDate || startDate, amt: 0 }];
      }
      if (parsedRechgd > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = Math.round(((allocations[allocations.length - 1].amt || 0) + parsedRechgd) * 100) / 100;
      }

      const invDaysDefault = inherited?.invoiceDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        writtenInvoicesCount++;
        const autoRef = generateAutoPlaceholderRef_("PLACE-INV");
        const sent = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        const isLast = idx === allocations.length - 1;
        finalInvoicesList.push({
          rowOffset,
          slotNum,
          amt: alloc.amt,
          ref: autoRef,
          sent,
          days: invDaysDefault,
          st: "",
          ofWhichRechgd: (isConfTarget && isLast && parsedRechgd > 0) ? parsedRechgd : 0,
          costMonth: "",
        });
      });
    }

    // Expense / Direct Cost Slots
    const expenseSlotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };
    const finalExpensesList = [];
    let writtenExpensesCount = 0;
    if (jobData.expenses && Array.isArray(jobData.expenses)) {
      jobData.expenses.forEach((exp, idx) => {
        const desc = formatTextForSheetUserEntered(exp.description || "");
        const amt = parseFloat(exp.amount) || 0;
        const vatVal = formatTextForSheetUserEntered(exp.vat || "No");
        const dt = formatSheetDate(exp.date);
        let dp = clientDefaultDays;
        if (exp.daysToPay !== undefined && exp.daysToPay !== null && exp.daysToPay !== "") {
          const sDp = String(exp.daysToPay).trim();
          if (!/^[0-9]{4}[-/]/.test(sDp) && !/[A-Za-z]{3}/.test(sDp)) {
            const p = parseInt(sDp.replace(/[^\d-]/g, ""), 10);
            if (!isNaN(p) && p >= 0 && p <= 365) dp = p;
          }
        }
        const st = formatTextForSheetUserEntered(canonicalizeExpenseStatus(exp.status) || "");
        const txId = formatTextForSheetUserEntered(exp.transactionId || "");
        if (amt > 0 || desc || dt || txId) {
          writtenExpensesCount++;
          const rowOffset = exp.rowOffset !== undefined ? exp.rowOffset : Math.floor(idx / 3);
          const slotNum = exp.slotNum || ((idx % 3) + 1);
          finalExpensesList.push({ rowOffset, slotNum, desc, amt, vatVal, dt, dp, st, txId });
        }
      });
    }

    if (!isConfirmedRetainer && writtenExpensesCount === 0 && (parseFloat(jobData.directCosts) || 0) > 0) {
      const dc = parseFloat(jobData.directCosts) || 0;
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      let placeholderDesc = "Placeholder - Direct cost";
      if (isPipelineFixedRetainer) {
        const defaultExpDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
        const retExpDay = inherited?.expenseRecDay || defaultExpDay;
        const baseD = startDate instanceof Date && !isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let expDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retExpDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (expDate < curMonthStart) expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: expDate, amt: dc }];
        placeholderDesc = "Placeholder Entry - Retainer Direct Cost";
      } else {
        allocations = calculateRevenueSplit(dc, tols?.expenseLogicMode || "100 at start", startDate, endDate, tols?.retainerExpenseDay || 28, 0);
      }

      const expVatResolved = resolveDirectCostPlaceholderVat({
        directCostVatOverride: inherited?.directCostVat || "",
        defaultDirectCostVat: tols?.defaultDirectCostVat,
        jobVat: jobData.vat || "Yes",
      });
      const expDaysDefault = inherited?.expenseDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        writtenExpensesCount++;
        const autoId = generateAutoPlaceholderRef_("PLACE-EXP");
        const dt = toSheetDateFormat(alloc.date);
        const rowOffset = Math.floor(idx / 3);
        const slotNum = (idx % 3) + 1;
        finalExpensesList.push({ rowOffset, slotNum, desc: placeholderDesc, amt: alloc.amt, vatVal: sanitizeFormulaInput(expVatResolved), dt, dp: expDaysDefault, st: "", txId: autoId });
      });
    }

    // Determine child rows needed for overflow invoices/expenses (more than 3 of either)
    const maxInvRowOffset = finalInvoicesList.reduce((max, i) => Math.max(max, i.rowOffset), 0);
    const maxExpRowOffset = finalExpensesList.reduce((max, e) => Math.max(max, e.rowOffset), 0);
    const nonRetainerChildRowsCount = isConfirmedRetainer ? 0 : Math.max(maxInvRowOffset, maxExpRowOffset, 0);

    if (nonRetainerChildRowsCount > 0) {
      for (let c = 1; c <= nonRetainerChildRowsCount; c++) {
        const cRow = targetRow + c;
        updateData.push(
          { range: `${targetTab}!A${cRow}`, values: [[formatTextForSheetUserEntered(jobData.client || "")]] },
          { range: `${targetTab}!B${cRow}`, values: [[formatTextForSheetUserEntered(jobData.jobName || "")]] },
          { range: `${targetTab}!AI${cRow}`, values: [[formatTextForSheetUserEntered(jobData.vat || "Yes")]] }
        );
      }
    }

    for (const inv of finalInvoicesList) {
      const rNum = targetRow + inv.rowOffset;
      const sCols = invoiceSlotCols[inv.slotNum];
      if (sCols) {
        updateData.push(
          { range: `${targetTab}!${sCols.a}${rNum}`, values: [[inv.amt]] },
          { range: `${targetTab}!${sCols.ref}${rNum}`, values: [[inv.ref]] },
          { range: `${targetTab}!${sCols.sent}${rNum}`, values: [[inv.sent]] },
          { range: `${targetTab}!${sCols.days}${rNum}`, values: [[inv.days]] },
          { range: `${targetTab}!${sCols.st}${rNum}`, values: [[inv.st]] },
          ...(isConfTarget && inv.ofWhichRechgd > 0 ? [
            { range: `${targetTab}!${sCols.rech}${rNum}`, values: [[inv.ofWhichRechgd]] },
            { range: `${targetTab}!${sCols.cm}${rNum}`, values: [[inv.costMonth || ""]] },
          ] : []),
        );
      }
    }

    for (const exp of finalExpensesList) {
      const rNum = targetRow + exp.rowOffset;
      const eCols = expenseSlotCols[exp.slotNum];
      if (eCols) {
        updateData.push(
          { range: `${targetTab}!${eCols.d}${rNum}`, values: [[exp.desc]] },
          { range: `${targetTab}!${eCols.a}${rNum}`, values: [[exp.amt]] },
          { range: `${targetTab}!${eCols.v}${rNum}`, values: [[exp.vatVal]] },
          { range: `${targetTab}!${eCols.dt}${rNum}`, values: [[exp.dt]] },
          { range: `${targetTab}!${eCols.dp}${rNum}`, values: [[exp.dp]] },
          { range: `${targetTab}!${eCols.st}${rNum}`, values: [[exp.st]] },
          { range: `${targetTab}!${eCols.id}${rNum}`, values: [[exp.txId]] }
        );
      }
    }

    let retainerPlan = null;
    if (isConfirmedRetainer) {
      retainerPlan = buildRetainerChildRowsWritePlan({
        parentRowNum: targetRow,
        client: jobData.client || "",
        jobName: jobData.jobName || "",
        monthlyRevenue: parseFloat(jobData.revenue) || 0,
        vat: jobData.vat || "Yes",
        startDate: formatSheetDate(jobData.startDate),
        endDate: resolvedEndDate,
        b51TargetDay: tols?.retainerInvoiceDay || 28,
        defaultDaysToPay: clientDefaultDays,
        retainerDurationMode: tols?.retainerDurationMode || "Raw date rounding",
        initialInvoices: Array.isArray(jobData.invoices) ? jobData.invoices : [],
        confirmedTabTitle: targetTab,
      });
      if (retainerPlan.writeData.length > 0) {
        updateData.push(...retainerPlan.writeData);
      }
    }

    // Group FIRST while sheet is idle (<1s), then write cell values SECOND so grouping never waits behind formula recalculation
    if (retainerPlan?.rowsToCreate > 0) {
      await groupAndCollapseRetainerChildRows_(
        sheets,
        sheetIdClean,
        retainerPlan.startWriteRow,
        retainerPlan.endWriteRow,
        confirmedSheetMeta
      );
    } else if (nonRetainerChildRowsCount > 0) {
      try {
        await groupAndCollapseRetainerChildRows_(
          sheets,
          sheetIdClean,
          targetRow + 1,
          targetRow + nonRetainerChildRowsCount,
          confirmedSheetMeta
        );
      } catch (gErr) {
        console.warn("Non-retainer child row grouping warning:", gErr.message);
      }
    }
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    const endClient = jobData.client || "";
    const createdJob = jobData.jobName || "Job";
    const jobIdentifier = endClient ? `"${endClient} - ${createdJob}"` : `"${createdJob}"`;

    const summaryAdditions = [];
    if (jobData.unevenSplit || jobData.splitStr) summaryAdditions.push("custom revenue split");
    if (writtenInvoicesCount > 0) summaryAdditions.push(`${writtenInvoicesCount} invoice(s)`);
    if (writtenExpensesCount > 0) summaryAdditions.push(`${writtenExpensesCount} expense(s)`);
    const detailsExtra = summaryAdditions.length > 0 ? ` with ${summaryAdditions.join(" and ")}` : "";

    const logPromise = (async () => {
      let tenantClient = req.body.clientName || "";
      if (!tenantClient) {
        tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
      }
      await logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOB",
        action: "Job Created",
        summary: `Created new ${targetTab} job ${jobIdentifier} (£${parseFloat(jobData.revenue) || 0})${detailsExtra} (Row ${targetRow})`,
        details: {
          tabName: targetTab,
          row: targetRow,
          client: endClient,
          jobName: createdJob,
          projectCode: jobData.projectCode,
          revenue: jobData.revenue,
          directCosts: jobData.directCosts,
          vat: jobData.vat,
          projectRetainer: jobData.projectRetainer,
          productLine: jobData.productLine,
          leadSource: jobData.leadSource,
          startDate: jobData.startDate,
          endDate: jobData.endDate,
          likelihood: jobData.likelihood,
          invoicesCount: writtenInvoicesCount,
          expensesCount: writtenExpensesCount,
          clientName: tenantClient
        }
      });
    })().catch(e => console.error("PMA log failed:", e));
    if (typeof waitUntil === "function") {
      try { waitUntil(logPromise); } catch (_) { }
    }

    // Clear any deleted_job_rows tombstones and invalidate PMA job caches immediately so the new job is visible right away
    memoryCache.del(`deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`);
    await invalidatePmaClientCache(sheetIdClean, targetMasterId, ["jobs", "invoices", "retainers", "cash"]).catch(() => { });

    const formattedDateConf = formatSheetDate(jobData.dateConfirmed || jobData.dateAdded || new Date());
    const formattedStartDate = formatSheetDate(jobData.startDate);
    const formattedRev = parseFloat(jobData.revenue) || 0;
    const formattedDc = parseFloat(jobData.directCosts) || 0;
    const formattedVat = sanitizeFormulaInput(jobData.vat || "Yes");
    const formattedType = sanitizeFormulaInput(jobData.projectRetainer || "Project");
    const formattedProdLine = sanitizeFormulaInput(jobData.productLine || "");
    const formattedLeadSrc = sanitizeFormulaInput(jobData.leadSource || "");
    const formattedCode = sanitizeFormulaInput(jobData.projectCode || "");
    const formattedClient = sanitizeFormulaInput(jobData.client || "");
    const formattedJobName = sanitizeFormulaInput(jobData.jobName || "");
    const formattedLikelihood = targetTab === "Pipeline"
      ? (normalizeLikelihoodInput(jobData.likelihood) || "50%")
      : "100%";

    const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
    const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

    const nonRetainerRows = [];
    for (let rIdx = 0; rIdx <= nonRetainerChildRowsCount; rIdx++) {
      const thisRowNum = targetRow + rIdx;
      const isParent = rIdx === 0;

      const rowInvoices = finalInvoicesList.filter(i => i.rowOffset === rIdx);
      const rowExpenses = finalExpensesList.filter(e => e.rowOffset === rIdx);

      const invoiceSlots = [1, 2, 3].map(n => {
        const inv = rowInvoices.find(i => i.slotNum === n);
        return {
          slotNum: n,
          amount: inv?.amt ? `£${parseFloat(inv.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          ref: inv?.ref || "",
          sentDate: inv?.sent || "",
          daysToPay: inv?.days !== undefined ? String(inv.days) : "",
          status: inv?.st ? canonicalizeInvoiceStatus(inv.st) : "",
          ofWhichRechgd: isConfTarget && inv?.ofWhichRechgd > 0 ? `£${parseFloat(inv.ofWhichRechgd).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          costMonth: isConfTarget && inv?.ofWhichRechgd > 0 ? (inv?.costMonth || "") : "",
          highlighted: false,
          note: ""
        };
      });

      const expenseSlots = [1, 2, 3].map(n => {
        const exp = rowExpenses.find(e => e.slotNum === n);
        return {
          slotNum: n,
          description: exp?.desc || "",
          amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          vat: exp?.vatVal || "",
          date: exp?.dt || "",
          daysToPay: exp?.dp !== undefined ? String(exp.dp) : "",
          status: exp?.st ? canonicalizeExpenseStatus(exp.st) : "",
          transactionId: exp?.txId || "",
          highlighted: false,
          note: ""
        };
      });

      if (isParent) {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: true,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          dateConf: formattedDateConf,
          leadSrc: formattedLeadSrc,
          unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
          rechargedExpenses: isConfTarget && parsedRechgd > 0 ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
          revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: formattedVat,
          projectRetainer: formattedType,
          prodLine: formattedProdLine,
          startDate: formattedStartDate,
          endDate: resolvedEndDate,
          likelihood: formattedLikelihood,
          copiedToConf: targetTab === "Pipeline" ? "" : null,
          leftToInvoice: `£${Math.max(0, (formattedRev + parsedRechgd) - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          costsOutstanding: `£${Math.max(0, formattedDc - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          invoiceSlots,
          expenseSlots,
        });
      } else {
        nonRetainerRows.push({
          rowNum: thisRowNum,
          isParent: false,
          tabName: targetTab,
          note: "",
          client: formattedClient,
          jobName: formattedJobName,
          projectCode: formattedCode,
          vat: formattedVat,
          invoiceSlots,
          expenseSlots,
        });
      }
    }

    const newJob = {
      id: `${targetTab.toLowerCase()}_${targetRow}`,
      tabName: targetTab,
      status: targetTab,
      client: formattedClient,
      jobName: formattedJobName,
      projectCode: formattedCode,
      copiedToConf: targetTab === "Pipeline" ? "" : null,
      note: "",
      rows: isConfirmedRetainer
        ? [
          {
            rowNum: targetRow,
            isParent: true,
            tabName: targetTab,
            note: "",
            client: formattedClient,
            jobName: formattedJobName,
            projectCode: formattedCode,
            dateConf: formattedDateConf,
            leadSrc: formattedLeadSrc,
            unevenSplit: sanitizeFormulaInput(jobData.unevenSplit || jobData.splitStr || ""),
            revenue: `£${formattedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            directCosts: `£${formattedDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            vat: formattedVat,
            projectRetainer: formattedType,
            prodLine: formattedProdLine,
            startDate: formattedStartDate,
            endDate: resolvedEndDate,
            likelihood: formattedLikelihood,
            copiedToConf: targetTab === "Pipeline" ? "" : null,
            leftToInvoice: "",
            costsOutstanding: "",
            invoiceSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              amount: "",
              ref: "",
              sentDate: "",
              daysToPay: "",
              status: "",
              highlighted: false,
              note: ""
            })),
            expenseSlots: [1, 2, 3].map(n => ({
              slotNum: n,
              description: "",
              amount: "",
              vat: "",
              date: "",
              daysToPay: "",
              status: "",
              transactionId: "",
              highlighted: false,
              note: ""
            })),
          },
          ...(retainerPlan?.childRowsForUi || []),
        ]
        : nonRetainerRows
    };

    return res.status(200).json({
      success: true,
      targetRow,
      targetTab,
      childRowCount: retainerPlan?.rowsToCreate || 0,
      backgroundProvisioning: false,
      newJob,
    });
  } catch (err) {
    console.error("❌ add_new_job error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleMarkPipelineCopied(req, res, sheets) {
  const { clientSheetId: pipeClientSheetId, pipelineRow, jobUuid } = req.body;
  let parsedPipeRow = parseInt(pipelineRow, 10);
  if (!pipeClientSheetId || (!jobUuid && (!pipelineRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000))) {
    return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(pipeClientSheetId) || pipeClientSheetId;
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body?.clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: pipelineRow,
      });
      if (anchor?.resolved && anchor.parentRowNum) {
        parsedPipeRow = anchor.parentRowNum;
      }
    }
    if (!jobUuid && (!parsedPipeRow || isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000)) {
      return res.status(400).json({ success: false, error: "Missing or invalid clientSheetId or pipelineRow" });
    }

    const directPipeRes = await markPipelineCopiedDirect({
      clientSheetId: sheetIdClean,
      pipelineRow: parsedPipeRow,
      jobUuid: jobUuid || null,
      clientName: req.body?.clientName || "",
      endClientName: req.body?.endClientName || "",
      jobName: req.body?.jobName || "",
      projectCode: req.body?.projectCode || "",
    });
    if (directPipeRes?.handled) {
      await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);
      return res.status(200).json({ success: true });
    }
    if (Number.isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 1000000) {
      return res.status(404).json({ success: false, error: "Pipeline job not found." });
    }

    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Pipeline!DD${parsedPipeRow}`,
      valueInputOption: "RAW",
      requestBody: { values: [["Yes"]] },
    });

    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "cash"]);

    console.log(`  ✅ mark_pipeline_copied: wrote Yes to Pipeline!DD${parsedPipeRow}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ mark_pipeline_copied error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleDeleteDirectJob(req, res, sheets) {
  const { clientSheetId, tabName, rowNums, clientName, jobName, endClientName, jobUuid } = req.body;
  if (!clientSheetId || (!jobUuid && (!rowNums || !Array.isArray(rowNums) || rowNums.length === 0))) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
  }

  const targetTab = tabName ? String(tabName).trim() : "Confirmed";
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }
  const minJobRow = 2;
  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;

  const isSysAdminDel = Boolean(
    !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
  );
  const allowAdminCrmOverride = Boolean(isSysAdminDel && req.body?.crmOverride === true);

  try {
    const directDel = await deleteJobDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      targetTab,
      jobUuid: jobUuid || null,
      rowNum: Array.isArray(rowNums) && rowNums.length > 0 ? rowNums[0] : null,
      checkCrmGuard: !allowAdminCrmOverride,
      expectedEndClientName: endClientName || "",
      expectedJobName: jobName || "",
    });
    if (directDel?.blockedByCrmGuard) {
      const rawBlocked = directDel.error || "Cannot delete a CRM-linked job directly.";
      return res.status(directDel.statusCode || 409).json({
        success: false,
        error: isSysAdminDel ? rawBlocked : sanitizeSpreadsheetTerms(rawBlocked),
      });
    }
    if (directDel?.statusCode && !directDel?.success) {
      const rawErr = directDel.error || "Could not delete job.";
      return res.status(directDel.statusCode).json({
        success: false,
        error: isSysAdminDel ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      });
    }
    if (directDel?.handled) {
      const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
      const prevDel = memoryCache.get(delCacheKey) || [];
      const delClientLower = String(directDel.endClient || endClientName || "").trim().toLowerCase();
      const delJobLower = String(directDel.jobName || jobName || "").trim().toLowerCase();
      const newSigs = (directDel.rowsToClear || []).map((r) => `${Number(r)}:${delClientLower}:${delJobLower}`);
      memoryCache.set(delCacheKey, Array.from(new Set([...prevDel, ...newSigs])), 15);

      await invalidatePmaClientCache(
        sheetIdClean,
        directDel.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      if (targetTab === "Confirmed" && (directDel.clientName || clientName)) {
        const delInvNos = (directDel.unassignedInvoices || []).map((u) => u?.invoiceNo).filter(Boolean);
        const delExpIds = (directDel.unassignedExpenses || []).map((u) => u?.appId).filter(Boolean);
        if (delInvNos.length > 0 || delExpIds.length > 0) {
          await reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: directDel.clientName || clientName,
            clientSheetId: sheetIdClean,
            invoiceNos: delInvNos,
            expenseIds: delExpIds,
          }).catch(() => { });
        }
        try {
          waitUntil(
            recomputeClientComparisonsInSupabase(sheets, directDel.clientName || clientName).catch(() => { })
          );
        } catch (_) { }
      }

      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: directDel.clientName || clientName || "",
        category: "JOBS",
        action: "JOB_DELETED",
        summary: `Deleted job "${(directDel.endClient || endClientName) ? `${directDel.endClient || endClientName} - ` : ""}${directDel.jobName || jobName || "Job"}" from ${targetTab} (cleared ${directDel.clearedRowsCount} row${directDel.clearedRowsCount === 1 ? "" : "s"}: ${(directDel.rowsToClear || []).join(", ")})`,
        details: {
          jobName: directDel.jobName || jobName,
          endClientName: directDel.endClient || endClientName,
          tabName: targetTab,
          clearedRows: directDel.rowsToClear,
          jobUuid: directDel.jobUuid,
        },
      }).catch((e) => console.error("PMA log failed:", e));

      return res.status(200).json({ success: true, unassignedInvoices: directDel.unassignedInvoices });
    }

    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: Array.isArray(rowNums) ? rowNums[0] : null,
      })
      : null;
    const effectiveRowNums =
      anchor?.resolved && Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0
        ? anchor.rowNums
        : (Array.isArray(rowNums) ? rowNums : []);
    if (effectiveRowNums.length === 0) {
      return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNums" });
    }
    const unassignedInvoices = [];
    const unassignedExpenseIds = [];
    const validScanRows = effectiveRowNums.map(Number).filter(n => n >= minJobRow);
    const minR = validScanRows.length > 0 ? Math.min(...validScanRows) : minJobRow;
    const maxR = validScanRows.length > 0 ? Math.max(...validScanRows) : minJobRow;

    const [scanResp, metaResp] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetIdClean,
          ranges: [`${targetTab}!AP${minR}:${targetTab === "Confirmed" ? "CR" : "BH"}${maxR}`, `${targetTab}!A1:M1`],
          valueRenderOption: "UNFORMATTED_VALUE"
        })
      ).catch((e) => {
        console.warn("Pre-delete scan for real invoices failed (non-fatal):", e.message);
        return null;
      }),
      rowNums.length > 0
        ? withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties,rowGroups)",
          })
        ).catch(() => null)
        : Promise.resolve(null),
    ]);

    const scanData = scanResp?.data?.valueRanges?.[0]?.values || scanResp?.data?.values || [];
    const headerRow = scanResp?.data?.valueRanges?.[1]?.values?.[0] || [];
    const isJobCosting = isJobCostingStyle({ headers: headerRow });
    for (const rNum of validScanRows) {
      const rIdx = Number(rNum) - minR;
      const rowVals = scanData[rIdx] || [];
      for (let s = 1; s <= 3; s++) {
        const base = s === 1 ? 0 : s === 2 ? 7 : 14;
        const a = rowVals[base];
        const ref = String(rowVals[base + 1] || "").trim();
        const sent = rowVals[base + 2];
        const st = String(rowVals[base + 4] || "").trim();
        if (ref && !isPlaceholderInvoice(ref, st)) {
          unassignedInvoices.push({
            invoiceNo: ref,
            amount: parseFloat(a) || 0,
            sentDate: sent || "",
            status: st || "",
            slotNum: s,
            rowNum: rNum
          });
        }
      }
      if (targetTab === "Confirmed") {
        for (const base of [34, 41, 48]) {
          const extId = String(rowVals[base + 6] || "").trim();
          if (extId && !isPlaceholderExpense(extId, String(rowVals[base] || ""), String(rowVals[base + 5] || ""))) {
            unassignedExpenseIds.push(extId);
          }
        }
      }
    }

    // 1. Clean up dimension groups and unhide rows FIRST while the sheet is idle (<1s),
    // before values.batchClear triggers formula recalculation.
    if (rowNums.length > 0 && metaResp) {
      try {
        const sheetMetaList = metaResp.data?.sheets || [];
        const sheetObj = sheetMetaList.find(s => s.properties?.title === targetTab);
        if (sheetObj && sheetObj.properties?.sheetId !== undefined) {
          const sortedRows = [...rowNums].map(Number).sort((a, b) => a - b);
          const cleanupRequests = [];
          if (sortedRows.length > 1 && sheetObj.rowGroups) {
            const childStartIndex = sortedRows[1] - 1;
            const childEndIndex = sortedRows[sortedRows.length - 1];
            const matchingGroup = (sheetObj.rowGroups || []).find(
              g => g.range?.startIndex <= childStartIndex && g.range?.endIndex >= childEndIndex
            );
            if (matchingGroup) {
              cleanupRequests.push(
                {
                  deleteDimensionGroup: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                  },
                },
                {
                  updateDimensionProperties: {
                    range: {
                      sheetId: sheetObj.properties.sheetId,
                      dimension: "ROWS",
                      startIndex: matchingGroup.range.startIndex,
                      endIndex: matchingGroup.range.endIndex,
                    },
                    properties: { hiddenByUser: false },
                    fields: "hiddenByUser",
                  },
                }
              );
            }
          }
          for (const rNum of sortedRows) {
            cleanupRequests.push({
              updateDimensionProperties: {
                range: {
                  sheetId: sheetObj.properties.sheetId,
                  dimension: "ROWS",
                  startIndex: rNum - 1,
                  endIndex: rNum,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
          if (cleanupRequests.length > 0) {
            await withRetry(() =>
              sheets.spreadsheets.batchUpdate({
                spreadsheetId: sheetIdClean,
                requestBody: { requests: cleanupRequests },
                _skipFormulaRecompute: true,
              })
            );
          }
        }
      } catch (groupErr) {
        console.warn("⚠️ Group cleanup non-fatal warning in delete job:", groupErr.message);
      }
    }

    // 2. Clear cell data SECOND while preserving all formula columns (and restoring JobCosting row formulas when applicable)
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: targetTab,
      rowNums: validScanRows,
      isJobCosting,
      includeCopiedCol: true,
    });

    if (clearRanges.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: sheetIdClean,
          requestBody: { ranges: clearRanges },
        })
      );
    }
    if (restoreData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        })
      );
    }

    // Invalidate caches & record deleted row signatures briefly (15s) to avoid stale Sheets API read replicas
    // Scoped by row + client + jobName so a new job immediately created on the same blanked row is never suppressed
    const delCacheKey = `deleted_job_rows:${sheetIdClean}:${targetTab.toLowerCase()}`;
    const prevDel = memoryCache.get(delCacheKey) || [];
    const delClientLower = String(endClientName || "").trim().toLowerCase();
    const delJobLower = String(jobName || "").trim().toLowerCase();
    const newSigs = validScanRows.map(r => `${Number(r)}:${delClientLower}:${delJobLower}`);
    const updatedDel = Array.from(new Set([...prevDel, ...newSigs]));
    memoryCache.set(delCacheKey, updatedDel, 15); // 15s TTL

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    const sbCtx = tenantClient
      ? await resolveSupabaseSheetContext({ clientName: tenantClient, spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
    await invalidatePmaClientCache(sheetIdClean, sbCtx?.masterSheetId || null, ["jobs", "invoices", "retainers", "cash"]);
    if (targetTab === "Confirmed" && tenantClient) {
      const legacyDelInvNos = unassignedInvoices.map((u) => u?.invoiceNo).filter(Boolean);
      if (legacyDelInvNos.length > 0 || unassignedExpenseIds.length > 0) {
        await reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          invoiceNos: legacyDelInvNos,
          expenseIds: unassignedExpenseIds,
        }).catch(() => { });
      }
    }

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_DELETED",
      summary: `Deleted job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" from ${targetTab} (cleared ${validScanRows.length} row${validScanRows.length === 1 ? "" : "s"}: ${validScanRows.join(", ")})`,
      details: {
        jobName,
        endClientName,
        tabName: targetTab,
        clearedRows: validScanRows,
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true, unassignedInvoices });
  } catch (err) {
    console.error("❌ handleDeleteDirectJob error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isSysAdminDel ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed deleting job."),
    });
  }
}

export async function handleMarkPipelineAlreadyConfirmed(req, res, sheets) {
  const { clientSheetId, rowNum, clientName, jobName, endClientName, updates, jobUuid } = req.body;
  if (!clientSheetId || (!rowNum && !jobUuid)) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or rowNum" });
  }

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const parsedPRow = rowNum ? parseInt(rowNum, 10) : NaN;
  if (!jobUuid && (isNaN(parsedPRow) || parsedPRow < 2)) {
    return res.status(400).json({ success: false, error: "Invalid rowNum" });
  }

  try {
    const anchor = jobUuid
      ? await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: clientName || "",
        jobUuid,
        expectedTabName: "Pipeline",
        fallbackRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      })
      : null;
    const pRow = anchor?.resolved && anchor.rowNum ? anchor.rowNum : parsedPRow;
    if (!jobUuid && (isNaN(pRow) || pRow < 2)) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    const isSysAdmin = Boolean(
      !req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin")
    );
    const canOverrideCrm = canUserOverrideCrm(req._liveSessionUser) || Boolean(req.isSystemAuthorized);
    const allowAdminCrmOverride = Boolean((canOverrideCrm || isSysAdmin) && req.body?.crmOverride === true);
    const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
    const userEmail = req._liveSessionUser?.email || "PMA User";
    const userRole = req._liveSessionUser?.role || (isSysAdmin ? "Admin" : "");

    const directMarkConfRes = await markPipelineAlreadyConfirmedDirect({
      clientSheetId: sheetIdClean,
      clientName: clientName || "",
      rowNum: Number.isInteger(pRow) && pRow >= 2 ? pRow : null,
      originalRowNum: !isNaN(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      jobUuid: jobUuid || null,
      endClientName: endClientName || "",
      jobName: jobName || "",
      updates,
      isSysAdmin,
      canOverrideCrm,
      crmOverride: allowAdminCrmOverride,
      crmOverrideNote,
      userEmail,
      userRole,
    });
    if (directMarkConfRes?.handled) {
      const tenantClient = directMarkConfRes.clientName || clientName || "";
      await invalidatePmaClientCache(
        sheetIdClean,
        directMarkConfRes.masterSheetId || null,
        ["jobs", "retainers", "invoices", "cash"]
      ).catch(() => { });
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        category: "JOBS",
        action: "JOB_MARKED_ALREADY_CONFIRMED",
        summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${directMarkConfRes.rowNum}: Likelihood = 100%, Copied = Yes)${directMarkConfRes.crmOverrideUsed ? " (CRM override)" : ""}`,
        details: {
          jobName,
          endClientName,
          rowNum: directMarkConfRes.rowNum,
          ...(directMarkConfRes.crmOverrideUsed ? { crmOverride: true, ...(isSysAdmin ? { adminCrmOverride: true } : {}) } : {}),
        },
      }).catch(e => console.error("PMA log failed:", e));
      return res.status(200).json({ success: true, rowNum: directMarkConfRes.rowNum, jobUuid: directMarkConfRes.jobUuid });
    }
    const rowDelta = !isNaN(parsedPRow) && parsedPRow >= 2 ? pRow - parsedPRow : 0;
    let legacyCrmOverrideUsed = false;
    // Guard: Prevent manual promotion of CRM-originated pipeline deals (unless unlocked by admin)
    try {
      const codeResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Pipeline!C${pRow}`,
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const parentProjectCode = (codeResp.data?.values?.[0]?.[0] || "").trim();
      if (parentProjectCode) {
        let crmTool = "None";
        let crmDrives = "NA";
        try {
          const kiResp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: "KeyInfo!Q8:Q9",
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const kiRows = kiResp.data?.values || [];
          if (kiRows[0]?.[0]) crmTool = String(kiRows[0][0]).trim();
          if (kiRows[1]?.[0]) crmDrives = String(kiRows[1][0]).trim();
        } catch (kiErr) {
          if (redisClient?.isOpen && clientName) {
            try {
              const normKey = String(clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
              const rawCfg = await redisClient.get(`pulse:setup:${normKey}`);
              if (rawCfg) {
                const parsed = JSON.parse(rawCfg);
                if (parsed.crmTool) crmTool = parsed.crmTool;
                if (parsed.crmDrives) crmDrives = parsed.crmDrives;
              }
            } catch (e) { }
          }
        }

        if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
          if (allowAdminCrmOverride) {
            legacyCrmOverrideUsed = true;
          } else {
            return res.status(400).json({
              success: false,
              error: `Cannot manually confirm a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`,
            });
          }
        }
      }
    } catch (crmCheckErr) {
      console.warn("⚠️ CRM check warning in handleMarkPipelineAlreadyConfirmed:", crmCheckErr.message);
    }

    let likelihoodCol = "AN";
    let copiedStatusCol = "DD";
    let isJobCosting = false;
    try {
      const pHeaderResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Pipeline!1:1",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const rows = pHeaderResp.data?.values || [];
      isJobCosting = isJobCostingStyle({ headers: rows[0] || [] });
      const headerRow = rows[0] || [];
      const lIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s === "% likel." || s === "% likelihood" || s === "% likely" || s === "likelihood";
      });
      if (lIdx !== -1) likelihoodCol = colIndexToLetter(lIdx + 1);
      const cIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s.includes("copied") || s.includes("conf?");
      });
      if (cIdx !== -1) copiedStatusCol = colIndexToLetter(cIdx + 1);
    } catch (e) {
      console.warn("⚠️ Failed to detect pipeline header columns, falling back to AN & DD:", e.message);
    }

    const batchData = [
      {
        range: `Pipeline!${likelihoodCol}${pRow}`,
        values: [["100%"]],
      },
      {
        range: `Pipeline!${copiedStatusCol}${pRow}`,
        values: [["Yes"]],
      },
    ];

    if (Array.isArray(updates) && updates.length > 0) {
      const ALLOWED_UPDATE_COLS = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "Q", "R", "T", "V", "AB", "AE", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "DD"]);
      for (const u of updates) {
        const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})$/);
        const shiftedMatchRow = match ? parseInt(match[2], 10) + rowDelta : NaN;
        if (match && ALLOWED_UPDATE_COLS.has(match[1]) && shiftedMatchRow === pRow && u.value !== undefined) {
          let targetCol = match[1];
          if (isJobCosting) {
            if (targetCol === "AL") targetCol = "F";
            else if (targetCol === "AM") targetCol = "G";
            else if (targetCol === "AG") targetCol = "I";
            else if (targetCol === "AH") targetCol = "K";
          }
          const PIPE_TEXT_COLS = new Set(["A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK"]);
          const safeVal = typeof u.value === "number"
            ? (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(u.value) : u.value)
            : (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(String(u.value)) : sanitizeFormulaInput(String(u.value)));
          batchData.push({
            range: `Pipeline!${targetCol}${pRow}`,
            values: [[safeVal]],
          });
        }
      }
    }

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        _skipFormulaRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: batchData,
        },
      })
    );

    const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId));
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });

    // Invalidate caches after recomputes flush
    await invalidatePmaClientCache(sheetIdClean, null, ["jobs", "retainers", "invoices", "cash"]).catch(() => { });

    // Log activity
    logPmaActivity(sheets, {
      automationCommanderSheetId: req.body.automationCommanderSheetId,
      clientName: tenantClient,
      category: "JOBS",
      action: "JOB_MARKED_ALREADY_CONFIRMED",
      summary: `Marked job "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}" as already confirmed (Pipeline Row ${pRow}: Likelihood = 100%, Copied = Yes)${legacyCrmOverrideUsed ? " (CRM override)" : ""}`,
      details: {
        jobName,
        endClientName,
        rowNum: pRow,
        ...(legacyCrmOverrideUsed ? { adminCrmOverride: true } : {}),
      }
    }).catch(e => console.error("PMA log failed:", e));

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ handleMarkPipelineAlreadyConfirmed error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}

export async function handleGetDefaultDaysToPay(req, res, sheets) {
  const { clientSheetId, masterSheetId, clientName } = req.body || {};
  let sheetIdClean = clientSheetId ? (extractSheetIdFromUrl(clientSheetId) || clientSheetId) : null;
  let masterIdClean = masterSheetId ? (extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;

  if (!masterIdClean && (sheetIdClean || clientName)) {
    try {
      const sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: sheetIdClean || undefined,
        clientName: clientName || "",
      }).catch(() => null);
      if (sbCtx?.masterSheetId) {
        masterIdClean = extractSheetIdFromUrl(sbCtx.masterSheetId) || sbCtx.masterSheetId;
      }
      if (!masterIdClean) {
        const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
        const found = clientsArray?.find(c =>
          (sheetIdClean && (extractSheetIdFromUrl(c.clientSheetId) === sheetIdClean || extractSheetIdFromUrl(c.masterSheetId) === sheetIdClean)) ||
          (clientName && c.clientName?.toLowerCase() === clientName.toLowerCase())
        );
        if (found?.masterSheetId) {
          masterIdClean = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
        }
      }
    } catch (lookupErr) {
      console.warn("Could not resolve masterSheetId in handleGetDefaultDaysToPay:", lookupErr.message);
    }
  }

  try {
    const tols = await getToleranceValues(sheets, masterIdClean || sheetIdClean);
    const b52Val = parseInt(tols?.defaultDaysToPay, 10);
    const defaultDays = !isNaN(b52Val) && b52Val >= 0 && b52Val <= 365 ? b52Val : 30;
    const defaultDirectCostVat = parseDefaultDirectCostVat(tols?.defaultDirectCostVat, DEFAULT_DIRECT_COST_VAT);
    const retainerInvoiceDay = parseInt(tols?.retainerInvoiceDay, 10) > 0 ? parseInt(tols.retainerInvoiceDay, 10) : 28;
    const retainerExpenseDay = parseInt(tols?.retainerExpenseDay, 10) > 0 ? parseInt(tols.retainerExpenseDay, 10) : 28;
    return res.status(200).json({
      success: true,
      defaultDaysToPay: defaultDays,
      defaultDirectCostVat,
      retainerInvoiceDay,
      retainerExpenseDay,
    });
  } catch (err) {
    return res.status(200).json({
      success: true,
      defaultDaysToPay: 30,
      defaultDirectCostVat: DEFAULT_DIRECT_COST_VAT,
      retainerInvoiceDay: 28,
      retainerExpenseDay: 28,
    });
  }
}

export async function handleTidyJobLayout(req, res, sheets) {
  const {
    clientSheetId,
    masterSheetId,
    clientName,
    tabName = "Confirmed",
    confirmedRow,
    endClientName,
    jobName,
    automationCommanderSheetId,
  } = req.body || {};

  const rawClientSheetId = clientSheetId ? unwrapSheetId(clientSheetId) : "";
  const rawMasterSheetId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  if (
    rawClientSheetId === "__INVALID_WS_TOKEN__" ||
    rawClientSheetId === "__RAW_SHEET_ID_FORBIDDEN__" ||
    rawMasterSheetId === "__INVALID_WS_TOKEN__" ||
    rawMasterSheetId === "__RAW_SHEET_ID_FORBIDDEN__"
  ) {
    return res.status(403).json({ success: false, error: "Forbidden: Invalid or unauthorized workspace reference" });
  }

  let resolvedClientSheetId = (extractSheetIdFromUrl(rawClientSheetId) || rawClientSheetId || "").trim();
  let resolvedMasterSheetId = (extractSheetIdFromUrl(rawMasterSheetId) || rawMasterSheetId || "").trim();

  if (!resolvedClientSheetId && clientName) {
    resolvedClientSheetId = (await resolveClientSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedClientSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      resolvedClientSheetId = supaCtx?.clientSheetId || "";
      if (!resolvedMasterSheetId && supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }
  if (!resolvedMasterSheetId && clientName) {
    resolvedMasterSheetId = (await resolveMasterSheetIdByClientName(sheets, clientName).catch(() => "")) || "";
    if (!resolvedMasterSheetId) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) {
        resolvedMasterSheetId = supaCtx.masterSheetId;
      }
    }
  }

  if (!resolvedClientSheetId) {
    return res.status(400).json({ success: false, error: "Could not find client spreadsheet ID for this job." });
  }

  const sessionUser = req._liveSessionUser || getSessionUser(req);
  if (!req.isSystemAuthorized && !sessionUser?.isAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Admin privileges required for this action.",
    });
  }
  if (!req.isSystemAuthorized) {
    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      sheets,
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: binding.error || "Forbidden",
      });
    }
  }

  const targetTab = String(tabName || "Confirmed").trim();
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
    return res.status(400).json({ success: false, error: "Invalid tabName" });
  }

  try {
    const sheetIdClean = resolvedClientSheetId;
    const norm = (s) => String(s || "").trim().toLowerCase();
    const targetClient = norm(endClientName);
    const targetJob = norm(jobName);

    let seedRow = parseInt(confirmedRow, 10);
    if (isNaN(seedRow) || seedRow < 2) seedRow = 0;

    const tidySbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName: clientName || "",
    }).catch(() => null);

    if (
      tidySbCtx?.clientId &&
      tidySbCtx.clientMode === "supabase" &&
      tidySbCtx.jobsMode === "relational" &&
      tidySbCtx.jobsReadMode === "relational"
    ) {
      if (tidySbCtx.sheetBridgeMode === "off") {
        return res.status(200).json({
          success: true,
          skippedBridgeOff: true,
          changed: false,
          message: "Sheet layout tidy skipped — Google Sheet Bridge is off for this client.",
        });
      }
      const [{ repackClientBridgeLayoutMap }, { pushSupabaseClientToSheet }, { getSupabaseAdmin, fetchAllPagedRows }] =
        await Promise.all([
          import("./phase8BridgeLayoutService.js"),
          import("./clientSheetBridgeService.js"),
          import("./supabaseClient.js"),
        ]);
      const supabase = getSupabaseAdmin();
      const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
      const { data: tabJobs, error: jobsErr } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, sheet_row_num, customer_name, job_name, job_type, uneven_split")
          .eq("client_id", tidySbCtx.clientId)
          .eq("tab_type", tabType)
          .order("id", { ascending: true })
      );
      if (jobsErr) throw new Error(`Failed loading ${targetTab} jobs: ${jobsErr.message}`);

      const reqJobUuid = String(req.body?.jobUuid || "").trim();
      let matchedJob = reqJobUuid ? (tabJobs || []).find((j) => j.id === reqJobUuid) : null;
      if (!matchedJob && seedRow > 0) {
        const atSeed = (tabJobs || []).find((j) => Number(j.sheet_row_num) === seedRow);
        if (
          atSeed &&
          (!targetJob || norm(atSeed.job_name) === targetJob) &&
          (!targetClient || norm(atSeed.customer_name) === targetClient)
        ) {
          matchedJob = atSeed;
        }
      }
      if (!matchedJob && targetClient && targetJob) {
        matchedJob = (tabJobs || []).find(
          (j) => norm(j.customer_name) === targetClient && norm(j.job_name) === targetJob
        );
      }
      if (!matchedJob && targetJob) {
        matchedJob = (tabJobs || []).find((j) => norm(j.job_name) === targetJob);
      }
      if (!matchedJob) {
        return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
      }

      let normalizedInvoiceSlots = [];
      let normalizedExpenseSlots = [];
      let invoicePlaceholderAdjustment = null;
      let expensePlaceholderAdjustment = null;
      let clearedEmptyChildRows = [];
      let didSlotNormChange = false;

      const isFixedRet =
        targetTab === "Confirmed" &&
        String(matchedJob.job_type || "").trim().toLowerCase().includes("retainer") &&
        !parseVariableRetainerTag(matchedJob.uneven_split);
      if (!isFixedRet) {
        const { data: fullMatchedJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", matchedJob.id)
          .eq("client_id", tidySbCtx.clientId)
          .maybeSingle();
        if (fullMatchedJob?.id) {
          const slotReconc = await reconcileAndPersistJobSlotsDirect_({
            sbCtx: tidySbCtx.sheetBridgeMode === "live" ? { ...tidySbCtx, _suppressBridgeOutbound: true } : tidySbCtx,
            supabase,
            tabName: targetTab,
            job: fullMatchedJob,
            normalizeKind: "both",
            repackSlots: true,
            skipCommit: true,
            mutateProjectedGridFn: async () => ({ pruneEmptyChildRows: true }),
          }).catch(() => null);
          if (slotReconc?.handled) {
            const pRowResp = Number(slotReconc.job?.sheet_row_num) || seedRow || 2;
            const invNormR = slotReconc.normRes?.byKind?.invoice
              ? remapNormResForResponse_(slotReconc.normRes.byKind.invoice, pRowResp, 2)
              : null;
            const expNormR = slotReconc.normRes?.byKind?.expense
              ? remapNormResForResponse_(slotReconc.normRes.byKind.expense, pRowResp, 2)
              : null;
            normalizedInvoiceSlots = invNormR?.normalizedSlots || [];
            normalizedExpenseSlots = expNormR?.normalizedSlots || [];
            invoicePlaceholderAdjustment = invNormR?.placeholderAdjustment || null;
            expensePlaceholderAdjustment = expNormR?.placeholderAdjustment || null;
            clearedEmptyChildRows = slotReconc.normRes?.clearedEmptyChildRows || [];
            didSlotNormChange = Boolean(
              (slotReconc.normRes?.relocations || []).length > 0 ||
                invoicePlaceholderAdjustment ||
                expensePlaceholderAdjustment ||
                clearedEmptyChildRows.length > 0
            );
          }
        }
      }

      const repackRes = await repackClientBridgeLayoutMap(
        tidySbCtx.sheetBridgeMode === "live" ? { ...tidySbCtx, _suppressBridgeOutbound: true } : tidySbCtx,
        {
          tabNames: [targetTab],
          targetJobId: matchedJob.id,
          recompute: true,
          deferComparisonRecompute: true,
        }
      );
      const changed = Number(repackRes?.repackedJobs || 0) > 0 || didSlotNormChange;
      if (tidySbCtx.sheetBridgeMode === "live" && changed) {
        const bgPush = pushSupabaseClientToSheet(tidySbCtx.clientName, {
          tabNames: [targetTab],
          waitForLockMs: 15000,
        }).catch((err) => {
          console.warn(`[workspacesJobs] Live sheet bridge sync warning (${tidySbCtx.clientName}):`, err?.message);
        });
        try {
          if (typeof waitUntil === "function") waitUntil(bgPush);
        } catch { }
      }

      const resolvedJobLabel = `${String(matchedJob.customer_name || endClientName || "").trim()} - ${String(matchedJob.job_name || jobName || "").trim()}`.replace(/^ - | - $/g, "");
      const summary = changed
        ? `Tidied sheet layout for "${resolvedJobLabel || "Job"}"`
        : `Sheet layout for "${resolvedJobLabel || "Job"}" is already tidy`;

      await invalidatePmaClientCache(
        sheetIdClean,
        resolvedMasterSheetId || tidySbCtx.masterSheetId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      if (changed) {
        logPmaActivity(sheets, {
          automationCommanderSheetId,
          clientName: tidySbCtx.clientName || clientName || "",
          category: "JOBS",
          action: "Sheet layout tidied",
          summary,
          details: {
            endClient: matchedJob.customer_name || endClientName || "",
            jobName: matchedJob.job_name || jobName || "",
            tabName: targetTab,
            jobUuid: matchedJob.id,
            sheetBridgePushed: tidySbCtx.sheetBridgeMode === "live",
          },
        }).catch((logErr) => console.error("PMA log failed:", logErr));
      }

      return res.status(200).json({
        success: true,
        changed,
        summary,
        normalizedInvoiceSlots,
        normalizedExpenseSlots,
        invoicePlaceholderAdjustment,
        expensePlaceholderAdjustment,
        clearedEmptyChildRows,
      });
    }

    let group = seedRow
      ? await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [seedRow]).catch(() => null)
      : null;

    const groupClient = norm(group?.parentRow?.[0]);
    const groupJob = norm(group?.parentRow?.[1]);
    const matchesIdentity = Boolean(
      group &&
      (!targetJob || groupJob === targetJob) &&
      (!targetClient || groupClient === targetClient)
    );

    if (!matchesIdentity && (targetJob || targetClient)) {
      const scanResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A2:B5000`,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const rows = scanResp.data?.values || [];
      let foundRow = 0;
      for (let i = 0; i < rows.length; i++) {
        const c = norm(rows[i]?.[0]);
        const j = norm(rows[i]?.[1]);
        if (targetClient && targetJob && c === targetClient && j === targetJob) {
          foundRow = i + 2;
          break;
        }
        if (!foundRow && targetJob && j === targetJob) {
          foundRow = i + 2;
        }
      }
      if (foundRow) {
        group = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [foundRow]).catch(() => null);
      }
    }

    if (!group || !Array.isArray(group.allRowNums) || group.allRowNums.length === 0) {
      return res.status(404).json({ success: false, error: "Could not locate this job in Pulse." });
    }

    const resolvedMasterId = resolvedMasterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean, clientName).catch(() => ""));
    const preloadedTolerances = resolvedMasterId
      ? await getToleranceValues(sheets, resolvedMasterId).catch(() => null)
      : null;

    const invNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "invoice", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });
    const expNorm = await runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, group, "expense", {
      masterSheetId: resolvedMasterId,
      preloadedTolerances,
      skipUngroup: true,
    });

    const trailingEmptyChildRows = Array.from(
      new Set([...(invNorm.clearedEmptyChildRows || []), ...(expNorm.clearedEmptyChildRows || [])])
    ).sort((a, b) => a - b);

    const allWriteData = mergeSlotBatchWrites_(invNorm.batchData, expNorm.batchData);
    const hasTrailingRowCleanup = trailingEmptyChildRows.length > 0;
    const changed = Boolean(allWriteData.length > 0 || invNorm.changed || expNorm.changed);

    const supaCtx = hasTrailingRowCleanup
      ? await resolveSupabaseSheetContext({ spreadsheetId: sheetIdClean }).catch(() => null)
      : null;
    const isSupabaseClient = supaCtx?.clientMode === "supabase";

    if (hasTrailingRowCleanup && !isSupabaseClient) {
      await ungroupTrailingEmptyProjectRows_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
    }

    if (allWriteData.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetIdClean,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: allWriteData,
          },
        })
      );
    }

    const resolvedJobLabel = `${String(group.parentRow?.[0] || endClientName || "").trim()} - ${String(group.parentRow?.[1] || jobName || "").trim()}`.replace(/^ - | - $/g, "");
    const summary = changed
      ? `Tidied job layout for "${resolvedJobLabel || "Job"}"`
      : `Job layout for "${resolvedJobLabel || "Job"}" is already tidy`;

    const bgTasks = (async () => {
      if (hasTrailingRowCleanup && isSupabaseClient) {
        await ungroupClearedProjectRowsIfNeeded_(sheets, sheetIdClean, targetTab, trailingEmptyChildRows);
      }
      if (invNorm.relocations.length > 0 || expNorm.relocations.length > 0) {
        await Promise.all([
          invNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "invoice", invNorm.relocations)
            : Promise.resolve(),
          expNorm.relocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, group, "expense", expNorm.relocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, resolvedMasterId, ["jobs", "invoices", "outgoings", "retainers", "cash"]);
      } catch (_) { }
      if (changed) {
        try {
          const tenantClient = clientName || (await resolveClientNameBySheetId(sheets, sheetIdClean, automationCommanderSheetId));
          await logPmaActivity(sheets, {
            automationCommanderSheetId,
            clientName: tenantClient,
            category: "JOBS",
            action: "Job layout tidied",
            summary,
            details: {
              endClient: group.parentRow?.[0] || endClientName || "",
              jobName: group.parentRow?.[1] || jobName || "",
              tabName: targetTab,
              invoiceRelocations: invNorm.relocations.length,
              expenseRelocations: expNorm.relocations.length,
              ...(trailingEmptyChildRows.length > 0 ? { clearedEmptyChildRows: trailingEmptyChildRows } : {}),
            },
          });
        } catch (logErr) {
          console.error("PMA log failed:", logErr);
        }
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      changed,
      summary,
      normalizedInvoiceSlots: invNorm.normalizedSlots,
      normalizedExpenseSlots: expNorm.normalizedSlots,
      clearedEmptyChildRows: trailingEmptyChildRows,
    });
  } catch (err) {
    console.error("❌ handleTidyJobLayout error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
