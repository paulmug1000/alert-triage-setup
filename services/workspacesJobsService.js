// Split module from workspaces.js (workspacesJobsService.js)

import { resolveZeroSafeDaysToPay } from "../utils/daysToPayHelpers.js";
import { waitUntil } from "@vercel/functions";
import { withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { isPlaceholderInvoice, isDraftInvoice, isPlaceholderExpense, formatInvoiceRefForSheet, formatTextForSheetUserEntered, toSheetDateFormat, parseSheetDate, validateDateRange, canonicalizeInvoiceStatus, canonicalizeExpenseStatus, hasActiveAccountingIntegration, hasActiveCrmIntegration, isCrmDrivenTab, getCrmDisplayName, NO_END_DATE_SHEET_VALUE, isNoEndDateSentinel, formatJobEndDateDisplay, isJobCostingStyle, isJobCostingColJLikelihoodFormula, getJobCostingRowFormulasLetterMap, formatLikelihood, normalizeLikelihoodInput, isVariableRetainerRow, parseVariableRetainerTag, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { sanitizeFormulaInput, resolveClientNameBySheetId, unwrapSheetId } from "./userPermissions.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveEffectiveJobWriteCol_, shouldStampJobCostingFormulaCol_ } from "./formulaOverrideHelper.js";
import { redisClient } from "./redisClient.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes, invalidateMasterEngineCache } from "./masterEngineService.js";
import { getClientRelationalJobsLookup, resolveAuthoritativeJobAnchor, preloadClientRelationalJobsBundle, buildRelationalFormattedTabRowsFromBundle, extractJobAddedMeta } from "./relationalJobsService.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import { updateJobFieldDirect, updateJobFieldsDirect, hasLockedInvoiceChangesForCrmDirect_ } from "./relationalWorkspaceService.js";
import { canUseRelationalFinancialViewReads, loadRelationalKeyInfoContext } from "./relationalFinancialViewHelper.js";
import { buildDirectCostsJobsDirectFromBundle, buildInvoiceJobsDirectFromBundle, buildAllClientJobsDirectFromBundle } from "./relationalJobReadService.js";
import { memoryCache, resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { reopenUnassignedAlertsInMemory } from "./alertState.js";
import { provisionRetainerChildRows_, executeChangeRetainerEndDate, executeChangeRetainerStartDate } from "./retainers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadClientCrmOverrides, serializeCrmOverridesForClient } from "./crmOverridesService.js";
import { canUserOverrideCrm, extractCrmFieldMappingsFromTki, resolveCrmFieldLocksForClient, resolveCrmTabFieldLocks, resolveCrmFieldKeyForCol } from "../utils/crmSyncPermissions.js";
import { getPendingJobFieldOverlay_, applyPendingJobFieldOverlayToJobs_, resolveMasterSheetIdForClient_, resolveFullJobRowGroup_, adjustJobInvoicePlaceholders_, adjustJobExpensePlaceholders_, insertChildJobRow_, generateAutoPlaceholderRef_, recordPendingJobFieldOverlay_, clearPendingJobFieldOverlay_ } from "./workspacesShared.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/workspacesJobsService.js must never run in browser code.");
}

// Split module from workspaces.js (workspacesJobsService.js)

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
        const hasAccountingIntegration = hasActiveAccountingIntegration(accountingTool);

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

            /** @type {any[]} */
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
          return db.getTime() - da.getTime();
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
        const hasAccountingIntegration = hasActiveAccountingIntegration(accountingTool);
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

function resolveValidatedJobEditCoord_(tabName, { cellRef = undefined, colLetter = undefined, fieldKey = undefined, rowNum = undefined, fallbackRowNum = undefined, allowNullRow = false } = {}) {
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

    /** @type {any} */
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
    /** @type {any} */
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

        const daysToPayDefault = resolveZeroSafeDaysToPay(preloadedTolerances?.defaultDaysToPay, 30);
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

export { isClientUnevenSplitEnabled_ };

export {
  handleAddNewJob,
  handleCreateJobFromInvoice,
  handleDeleteDirectJob,
  handleGetDefaultDaysToPay,
  handleMarkPipelineAlreadyConfirmed,
  handleMarkPipelineCopied,
  handleTidyJobLayout,
} from "./workspacesJobsCreationAndLifecycleService.js";
