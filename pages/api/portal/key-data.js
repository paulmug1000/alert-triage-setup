import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl, getSheetTitles } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, isPulseOnlyUser, isSysAdminUser } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache, memoryCache } from "../../../services/cacheService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { pickTypedOverRawValue } from "../../../services/utils/sheetPrimitives.js";
import { formatCellForDisplay } from "../../../services/utils/sheetValueUtils.js";
import { parseMoney, formatMoney, normalizeMakingUpCosText, normalizeContractorCashTransaction } from "../../../services/deepDiveHelper.js";
import {
  isPlaceholderExpense,
  isJobCostingStyle,
  hasActiveAccountingIntegration,
  hasActiveCrmIntegration,
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  DEFAULT_DIRECT_COST_VAT,
  parseDefaultDirectCostVat,
  getTodayLocalIsoDate,
} from "../../../utils/helpers.js";
import {
  deriveLegacyContractorCategories,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
} from "../../../utils/contractorCategoriesHelpers.js";
import {
  extractOutgoingFyVisibility,
  isCommissionPhasingOutgoingRow,
  isEmployeeCommissionOutgoingRow,
  isSystemManagedCommissionExpenseLabel,
  isSystemManagedCommissionOutgoingRow,
} from "../../../utils/outgoingFyVisibilityHelpers.js";
import { extractOutgoingCashSchedule } from "../../../utils/outgoingsCashScheduleHelpers.js";
import { resolveEffectiveTrancheDateYmd } from "../../../utils/paymentTranchesEngine.js";
import { extractCrmFieldMappingsFromTki, resolveCrmFieldLocksForClient } from "../../../utils/crmSyncPermissions.js";
import { resolveLeadSourceRelevant_, sanitizeCrmOverridesForPortalClient_, copyAllExternalSheetLinks_ } from "../../../services/portalJobsMetaHelpers.js";
import { loadTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { extractPayrollTaxTable } from "../../../utils/budgetCalcHelper.js";
import { loadClientCrmOverrides, serializeCrmOverridesForClient } from "../../../services/crmOverridesService.js";
import { getClients } from "../../../services/workspaces.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { loadClientContinuousMetricSeries, extendPortalKeyDataFromSeries } from "../../../services/metricSeriesService.js";
import { compactPortalKeyDataForWire } from "../../../utils/portalPayloadCompact.js";
import {
  getClientRelationalJobsLookup,
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  parsePortalJobsFromFormattedRows,
} from "../../../services/relationalJobsService.js";
import { buildPortalJobsDirectFromBundle } from "../../../services/relationalJobReadService.js";
import {
  enrichPortalJobsWithRetainerLifecycle,
  hydrateJobsRetainerLifecycleForSession,
} from "../../../services/retainerLifecyclePreloadHelper.js";
import {
  getClientRelationalInputsLookup,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  sliceRelationalTabValues,
} from "../../../services/relationalInputsService.js";
import { getExternalSheetLinksMapForClient, sanitizeExternalLinksForPortal, isClientExternalSheetLinkingEnabled } from "../../../services/externalSheetLinksService.js";
import { computeCurrentFyBounds } from "../../../utils/portalInvoicesHelpers.js";
import {
  canUseRelationalFinancialViewReads,
  loadRelationalKeyInfoContext,
} from "../../../services/relationalFinancialViewHelper.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
  getAvailableReconTabsFromBundle,
  sliceReconTabValues,
  isReconPeriodComplete,
} from "../../../services/relationalReconService.js";
import {
  buildPortalScenarioCommissionsModel,
  buildPortalCommissionExpenseBreakdown,
} from "../../../services/commissionsService.js";
import { normalizeClientCommissionsConfig } from "../../../services/commissionsScheduleEngine.js";
import { redactScenarioCommissionsForRestrictedUser } from "../../../services/scenarioCommissionsHelper.js";
import { redactCommissionExpenseDetailsForRestrictedUser } from "../../../utils/commissionExpenseFolding.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "../../../services/calcEngine/wave10DirectCostsVersion.js";

const KEYDATA_CACHE_TTL_SECS = 60; // 60s L1 fresh window
const KEYDATA_REDIS_TTL_SECS = 86400; // 24h Redis SWR retention

function parseMonthYear(str) {
  if (str === null || str === undefined || str === "") return null;
  if (typeof str === "number" && Number.isFinite(str) && str >= 30000 && str <= 80000) {
    const dt = new Date(Math.round((str - 25569) * 86400 * 1000));
    return Number.isNaN(dt.getTime()) ? null : new Date(dt.getUTCFullYear(), dt.getUTCMonth(), 1);
  }
  const s = String(str).trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial >= 30000 && serial <= 80000) {
      const dt = new Date(Math.round((serial - 25569) * 86400 * 1000));
      return Number.isNaN(dt.getTime()) ? null : new Date(dt.getUTCFullYear(), dt.getUTCMonth(), 1);
    }
  }
  const isoMatch = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const m0 = parseInt(isoMatch[2], 10) - 1;
    if (m0 >= 0 && m0 <= 11 && !Number.isNaN(yr)) {
      return new Date(yr, m0, 1);
    }
  }
  const match = s.match(/^([a-zA-Z]{3,9})[\s\-'\/]+(\d{2,4})$/);
  if (match) {
    const months = {
      jan: 0, january: 0,
      feb: 1, february: 1,
      mar: 2, march: 2,
      apr: 3, april: 3,
      may: 4,
      jun: 5, june: 5,
      jul: 6, july: 6,
      aug: 7, august: 7,
      sep: 8, sept: 8, september: 8,
      oct: 9, october: 9,
      nov: 10, november: 10,
      dec: 11, december: 11,
    };
    const m = months[match[1].toLowerCase()];
    let yr = parseInt(match[2], 10);
    if (yr < 100) yr += 2000;
    if (m !== undefined && !isNaN(yr)) {
      return new Date(yr, m, 1);
    }
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function parsePercentDecimal_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return 0;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal)) return 0;
    return Math.abs(rawVal) > 1 ? rawVal / 100 : rawVal;
  }
  const str = String(rawVal).trim();
  if (!str) return 0;
  const hasPct = str.includes("%");
  const num = parseFloat(str.replace(/[%,\s]/g, ""));
  if (!Number.isFinite(num)) return 0;
  return (hasPct || Math.abs(num) > 1) ? num / 100 : num;
}

function colToLetter(colIndex) {
  let temp, letter = "";
  let c = colIndex + 1;
  while (c > 0) {
    temp = (c - 1) % 26;
    letter = String.fromCharCode(65 + temp) + letter;
    c = Math.floor((c - temp - 1) / 26);
  }
  return letter;
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-key-data", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();
  const type = String(req.query.type || req.body?.type || "all").toLowerCase().trim();
  const bypassCache = (req.query.bypassCache === "true" || req.body?.bypassCache === true) && !sessionUser.isReadOnly;
  const isAutoRefresh = req.query.autoRefresh === "true" || req.body?.autoRefresh === true;

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  // Universal Fail-Closed Authorization Guard: Supabase-first, defer getSheetsClient() past cache hits
  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets,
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
  const clientSheetId = auth.clientSheetId;
  const liveGate = await assertClientPortalLive(sessionUser, auth.clientName || clientName, res);
  if (!liveGate.allowed) return;

  const isSeniorUser = Boolean(
    sessionUser.isSenior ||
    sessionUser.role === "Senior (Restricted)" ||
    String(sessionUser.role || "").toLowerCase().includes("senior")
  );

  // Directly block access to Salaries and Dividends datasets for Senior (Restricted) users
  // Matching webappserver.gs lines 3371-3372 and 3393-3395
  if (isSeniorUser && (type === "salaries" || type === "dividends")) {
    return res.status(403).json({
      success: false,
      error: `Permission Denied: ${type === "salaries" ? "Salaries" : "Dividends"}`,
    });
  }

  const sanitizeForUser = (data) => {
    if (!isSeniorUser || !data) return data;
    const restrictedPersonNames = new Set();
    const addRestrictedName = (raw) => {
      const norm = String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
      if (norm.length >= 4) restrictedPersonNames.add(norm);
      if (norm.includes(",")) {
        const parts = norm.split(",").map((p) => p.trim()).filter(Boolean);
        if (parts.length === 2) {
          const flipped = `${parts[1]} ${parts[0]}`.replace(/\s+/g, " ").trim();
          if (flipped.length >= 4) restrictedPersonNames.add(flipped);
        }
      }
    };
    for (const st of data.salaries?.staff || []) addRestrictedName(st?.name);
    for (const nm of data._restrictedStaffNames || []) addRestrictedName(nm);
    for (const dv of data.outgoings?.dividends || []) addRestrictedName(dv?.name || dv?.label);
    const matchesRestrictedPerson = (val) => {
      if (restrictedPersonNames.size === 0 || !val) return false;
      const norm = String(val).trim().toLowerCase().replace(/\s+/g, " ");
      if (norm.length < 4) return false;
      for (const name of restrictedPersonNames) {
        if (norm.includes(name)) return true;
      }
      return false;
    };
    const isRestrictedCat = (cat) => {
      const s = String(cat || "").toLowerCase();
      return (
        s.includes("salar") ||
        s.includes("divid") ||
        s.includes("payroll") ||
        s.includes("wages") ||
        s.includes("remuneration") ||
        s.includes("net pay") ||
        s.includes("director") ||
        s.includes("pension") ||
        s.includes("paye") ||
        /\bnic\b/.test(s)
      );
    };
    const isRestrictedTx = (tx) => {
      if (!tx || typeof tx !== "object") return false;
      return (
        isRestrictedCat(tx.c) ||
        isRestrictedCat(tx.category) ||
        isRestrictedCat(tx.pulseCategory) ||
        isRestrictedCat(tx.sheetCategory) ||
        isRestrictedCat(tx.r) ||
        isRestrictedCat(tx.s) ||
        isRestrictedCat(tx.d) ||
        isRestrictedCat(tx.payee) ||
        isRestrictedCat(tx.desc) ||
        isRestrictedCat(tx.description) ||
        matchesRestrictedPerson(tx.payee) ||
        matchesRestrictedPerson(tx.contact) ||
        matchesRestrictedPerson(tx.name) ||
        matchesRestrictedPerson(tx.s) ||
        matchesRestrictedPerson(tx.d) ||
        matchesRestrictedPerson(tx.desc) ||
        matchesRestrictedPerson(tx.description)
      );
    };
    const cleanTxByMonth = data.outgoings?.transactionsByMonth
      ? Object.fromEntries(
        Object.entries(data.outgoings.transactionsByMonth).map(([fy, fyData]) => [
          fy,
          Array.isArray(fyData)
            ? fyData.map((monthArr) =>
              Array.isArray(monthArr) ? monthArr.filter((tx) => !isRestrictedTx(tx)) : monthArr
            )
            : fyData && typeof fyData === "object"
              ? Object.fromEntries(
                Object.entries(fyData)
                  .filter(([cat]) => !isRestrictedCat(cat))
                  .map(([k, v]) => [k, Array.isArray(v) ? v.filter((tx) => !isRestrictedTx(tx)) : v])
              )
              : fyData,
        ])
      )
      : data.outgoings?.transactionsByMonth;
    const cleanReconMonths = data.outgoings?.reconMonths
      ? Object.fromEntries(
        Object.entries(data.outgoings.reconMonths).map(([m, rm]) => [
          m,
          rm && typeof rm === "object"
            ? {
              ...rm,
              bankOutgoings: Array.isArray(rm.bankOutgoings)
                ? rm.bankOutgoings.filter((tx) => !isRestrictedTx(tx))
                : rm.bankOutgoings,
              unreconciledItems: Array.isArray(rm.unreconciledItems)
                ? rm.unreconciledItems.filter((tx) => !isRestrictedTx(tx))
                : rm.unreconciledItems,
              categoryComparisons: Array.isArray(rm.categoryComparisons)
                ? rm.categoryComparisons.filter(
                  (cc) => !isRestrictedCat(cc?.category || cc?.name || cc?.label)
                )
                : rm.categoryComparisons,
            }
            : rm,
        ])
      )
      : data.outgoings?.reconMonths;
    const { _restrictedStaffNames: _rsn, ...dataWithoutRestrictedNames } = data;
    return {
      ...dataWithoutRestrictedNames,
      salaries: null,
      ...(data.scenarioCommissions
        ? {
          scenarioCommissions: redactScenarioCommissionsForRestrictedUser(
            data.scenarioCommissions,
            (name) => isRestrictedCat(name) || matchesRestrictedPerson(name)
          ),
        }
        : {}),
      outgoingsMeta: data.outgoingsMeta
        ? {
          ...data.outgoingsMeta,
          salariesDel: [],
          salariesNonDel: [],
        }
        : data.outgoingsMeta,
      outgoings: data.outgoings
        ? {
          ...data.outgoings,
          dividends: null,
          ...(Array.isArray(data.outgoings.expenses)
            ? {
              expenses: data.outgoings.expenses.filter(
                (exp) => !isRestrictedCat(exp?.name || exp?.category || exp?.label)
              ),
            }
            : {}),
          ...(data.outgoings.commissionExpenseDetails
            ? {
              commissionExpenseDetails: redactCommissionExpenseDetailsForRestrictedUser(
                data.outgoings.commissionExpenseDetails,
                (name) => isRestrictedCat(name) || matchesRestrictedPerson(name)
              ),
            }
            : {}),
          transactionsByMonth: cleanTxByMonth,
          reconMonths: cleanReconMonths,
        }
        : data.outgoings,
    };
  };

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const isJobsOnly = type === "jobs";
  const isOutgoingsOnly = type === "outgoings";
  const isNbToFindOnly = type === "nbtofind";
  const cacheKey = `pulse:portal:keydata:${clientSheetId}:${type}`;

  const hydrateStaffView = (data) => {
    if (!data || typeof data !== "object") return data;
    const isCmUser = !isPulseOnlyUser(sessionUser);
    const canManageExtPeriodLinks = Boolean(
      !sessionUser?.isReadOnly && (isSysAdminUser(sessionUser) || (isCmUser && sessionUser?.role === "ClientManager"))
    );
    if (!isSysAdminUser(sessionUser)) {
      const hasStaffPeriodLinks = Boolean(
        data.jobs &&
          [...(data.jobs.confirmed || []), ...(data.jobs.pipeline || [])].some(
            (j) => j && (j._staffExternalSheetLinks || j._staffRetainerPeriodExternalLinks)
          )
      );
      if (
        !Object.prototype.hasOwnProperty.call(data, "_staffCrmOverridesByCode") &&
        !Object.prototype.hasOwnProperty.call(data, "_staffClientMode") &&
        !Object.prototype.hasOwnProperty.call(data, "clientMode") &&
        !hasStaffPeriodLinks
      ) {
        return data;
      }
      const {
        _staffCrmOverridesByCode: _sc,
        _staffExistingClients: _ec,
        _staffClientMode: _cm,
        clientMode: _dropClientMode,
        ...rest
      } = data;
      const isCm = isCmUser;
      if (rest.jobs) {
        const stripStaffLinks = (arr) =>
          hydrateJobsRetainerLifecycleForSession(
            Array.isArray(arr)
              ? arr.map((j) => {
                  if (!j || !Object.prototype.hasOwnProperty.call(j, "_staffExternalSheetLinks")) return j;
                  const { _staffExternalSheetLinks: staffLinks, ...jr } = j;
                  return canManageExtPeriodLinks && staffLinks && Object.keys(staffLinks).length > 0 ? { ...jr, externalSheetLinks: staffLinks } : jr;
                })
              : arr,
            canManageExtPeriodLinks
          );
        const cleanConf = stripStaffLinks(rest.jobs.confirmed);
        const cleanPipe = stripStaffLinks(rest.jobs.pipeline);
        rest.jobs = {
          ...rest.jobs,
          confirmed: cleanConf,
          pipeline: cleanPipe,
          all: [...(cleanConf || []), ...(cleanPipe || [])],
        };
      }
      return isCm
        ? {
            ...rest,
            existingClients: Array.isArray(_ec) ? _ec : rest.existingClients,
            crmOverridesByCode: _sc !== undefined ? _sc : rest.crmOverridesByCode,
          }
        : { ...rest, crmOverridesByCode: _sc !== undefined ? sanitizeCrmOverridesForPortalClient_(_sc) : rest.crmOverridesByCode };
    }

    const {
      _staffCrmOverridesByCode,
      _staffExistingClients,
      _staffClientMode,
      ...rest
    } = data;
    const promoteStaffLinks = (arr) =>
      hydrateJobsRetainerLifecycleForSession(
        Array.isArray(arr)
          ? arr.map((j) => {
              if (!j || !Object.prototype.hasOwnProperty.call(j, "_staffExternalSheetLinks")) return j;
              const { _staffExternalSheetLinks, ...jr } = j;
              return _staffExternalSheetLinks && Object.keys(_staffExternalSheetLinks).length > 0
                ? { ...jr, externalSheetLinks: _staffExternalSheetLinks }
                : jr;
            })
          : arr,
        true
      );

    const promotedJobs = rest.jobs
      ? (() => {
          const pc = promoteStaffLinks(rest.jobs.confirmed);
          const pp = promoteStaffLinks(rest.jobs.pipeline);
          return {
            ...rest.jobs,
            confirmed: pc,
            pipeline: pp,
            all: [...(pc || []), ...(pp || [])],
          };
        })()
      : rest.jobs;

    return {
      ...rest,
      clientMode: _staffClientMode || rest.clientMode || "sheet",
      existingClients: Array.isArray(_staffExistingClients)
        ? _staffExistingClients
        : rest.existingClients,
      crmOverridesByCode:
        _staffCrmOverridesByCode !== undefined ? _staffCrmOverridesByCode : rest.crmOverridesByCode,
      ...(promotedJobs ? { jobs: promotedJobs } : {}),
    };
  };

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: KEYDATA_CACHE_TTL_SECS,
      redisTtlSecs: KEYDATA_REDIS_TTL_SECS,
      isValidPayload: (p) =>
        isJobsOnly
          ? Boolean(p && p._jobsOnlyV === 1 && p.jobs && Array.isArray(p.jobs.all) && p.clientInfo)
          : isOutgoingsOnly
            ? Boolean(p && p._sliceType === "outgoings" && p.outgoings && p.outgoingsMeta && p.clientInfo)
            : isNbToFindOnly
              ? Boolean(p && p._sliceType === "nbtofind" && p.nbtofind && p.clientInfo)
              : Boolean(
                  p &&
                  (p._horizonV === 3 || p._horizonV === 4) &&
                  p._salCashV === 2 &&
                  p._scenCommV === 3 &&
                  p.outgoingsMeta &&
                  (p.salaries === null ||
                    (Array.isArray(p.salaries?.salaryIncreaseRules) &&
                      Array.isArray(p.salaries?.temporaryAdjustments)))
                ),
      fetchFreshFn: () =>
        buildPortalKeyDataPayload({
          sheets,
          clientSheetId,
          clientName: auth.clientName || clientName,
          bypassCache,
          type,
        }),
    });

    let outData = hydrateStaffView(sanitizeForUser(result.data));
    // Legacy cache entries built before pre-cache staff enrichment fall back safely
    if (!isPulseOnlyUser(sessionUser) && outData?.jobs) {
      if (!Object.prototype.hasOwnProperty.call(result.data || {}, "_staffExistingClients")) {
      const sbCtxEnrich = await resolveSupabaseSheetContext({
        spreadsheetId: clientSheetId,
        clientName: auth.clientName || clientName,
      }).catch(() => null);
      const resolvedClientId = sbCtxEnrich?.clientId || auth.clientId || "";
      const [rawOverridesMap, rawExtLinksMap, extLinkingEnabled] = await Promise.all([
        resolvedClientId && hasActiveCrmIntegration(outData.crmTool || "None")
          ? loadClientCrmOverrides(resolvedClientId).catch(() => new Map())
          : Promise.resolve(new Map()),
        resolvedClientId
          ? getExternalSheetLinksMapForClient(resolvedClientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
          : Promise.resolve({ byJobId: {}, byTabRow: {} }),
        isClientExternalSheetLinkingEnabled({
          clientId: resolvedClientId || null,
          clientName: sbCtxEnrich?.clientName || auth.clientName || clientName,
          clientSheetId,
          sheets: sheets || null,
        }).catch(() => Boolean(outData?.externalSheetLinkingEnabled)),
      ]);

      const enrichJobWithFullExtLinks = (j, tabTitle) => {
        if (!j || typeof j !== "object") return j;
        const raw =
          (j.jobUuid && rawExtLinksMap?.byJobId?.[j.jobUuid]) ||
          rawExtLinksMap?.byTabRow?.[`${tabTitle}:${j.rowNumber}`] ||
          null;
        if (!raw) return { ...j };
        const fullLinks = copyAllExternalSheetLinks_(raw);
        return fullLinks ? { ...j, externalSheetLinks: fullLinks } : { ...j };
      };

      const isAdminEnrich = isSysAdminUser(sessionUser);
      const canManageExtLinksEnrich = Boolean(
        isAdminEnrich || (!sessionUser?.isReadOnly && sessionUser?.role === "ClientManager")
      );
      const enrichedConf = (outData.jobs.confirmed || []).map((j) => (canManageExtLinksEnrich ? enrichJobWithFullExtLinks(j, "Confirmed") : { ...j }));
      const enrichedPipe = (outData.jobs.pipeline || []).map((j) => (canManageExtLinksEnrich ? enrichJobWithFullExtLinks(j, "Pipeline") : { ...j }));
      const existingClients = Array.from(
        new Set(
          [...enrichedConf, ...enrichedPipe]
            .map((j) => String(j?.client || "").trim())
            .filter(Boolean)
        )
      ).sort((a, b) => a.localeCompare(b));

      const { clientMode: _dropCm, ...outWithoutCm } = outData;
      outData = {
        ...outWithoutCm,
        ...(isAdminEnrich ? { clientMode: sbCtxEnrich?.clientMode || outData.clientMode || "sheet" } : {}),
        externalSheetLinkingEnabled: Boolean(extLinkingEnabled),
        existingClients,
        crmOverridesByCode: serializeCrmOverridesForClient(rawOverridesMap, { isPortal: !canManageExtLinksEnrich }),
        jobs: {
          ...outData.jobs,
          confirmed: enrichedConf,
          pipeline: enrichedPipe,
          all: [...enrichedConf, ...enrichedPipe],
        },
      };
      }
    }

    const omitJobsParam = req.query.omitJobs === "1" || req.query.omitJobs === "true";
    if (omitJobsParam && type === "all" && outData && typeof outData === "object") {
      outData = { ...outData, jobs: null, _jobsOmitted: true };
    }

    if (outData && typeof outData === "object" && Object.prototype.hasOwnProperty.call(outData, "_restrictedStaffNames")) {
      const { _restrictedStaffNames: _dropRsn, ...cleanOutData } = outData;
      outData = cleanOutData;
    }

    return res.status(200).json({
      success: true,
      ...(auth.clientId ? { clientId: auth.clientId } : {}),
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      data: compactPortalKeyDataForWire(outData),
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/key-data error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}

export async function buildPortalKeyDataPayload({
  sheets: initialSheets = null,
  clientSheetId,
  clientName = "",
  bypassCache = false,
  type = "all",
  initialReconSheetId = null,
  _forceInputsReadMode = null,
  _forceFinancialsReadMode = null,
  _forceReconReadMode = null,
  _forceStage1ReadMode = null,
}) {
  let sheets = initialSheets || null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const normalizedType = String(type || "all").toLowerCase().trim();
  const isJobsOnlyMode = normalizedType === "jobs";
  const isOutgoingsOnlyMode = normalizedType === "outgoings";
  const isNbToFindOnlyMode = normalizedType === "nbtofind";
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId,
    clientName,
  }).catch(() => null);
  const effStage1ReadMode = _forceStage1ReadMode || sbCtx?.stage1ReadMode || "legacy_grid";
  if (!initialReconSheetId && sbCtx?.reconSheetId) {
    initialReconSheetId = extractSheetIdFromUrl(sbCtx.reconSheetId) || sbCtx.reconSheetId;
  }

  const useRelationalJobReads = Boolean(sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational" && sbCtx?.clientId);

  const forceInputMode =
    _forceInputsReadMode === "grid" || _forceInputsReadMode === "relational"
      ? _forceInputsReadMode
      : null;
  const forceFinMode =
    _forceFinancialsReadMode === "grid" || _forceFinancialsReadMode === "relational"
      ? _forceFinancialsReadMode
      : forceInputMode;
  const forceReconMode =
    _forceReconReadMode === "grid" || _forceReconReadMode === "relational"
      ? _forceReconReadMode
      : null;
  const isGridRetired = Boolean(sbCtx?.gridStorageRetired === true);
  const useRelationalInputReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceInputMode
      ? Boolean(forceInputMode === "relational" && sbCtx?.clientId)
      : Boolean(sbCtx?.inputsMode === "relational" && sbCtx?.inputsReadMode === "relational" && sbCtx?.clientId);
  const useRelFinReads = isGridRetired || canUseRelationalFinancialViewReads(sbCtx, forceFinMode);
  const useRelationalReconReads = isGridRetired
    ? Boolean(sbCtx?.clientId)
    : forceReconMode
      ? Boolean(forceReconMode === "relational" && sbCtx?.clientId)
      : Boolean(sbCtx?.reconMode === "relational" && sbCtx?.reconReadMode === "relational" && sbCtx?.clientId);

  // Fast pure-relational slice for NB to find (skips jobs, recon, and metric series)
  if (isNbToFindOnlyMode && useRelationalInputReads && sbCtx?.clientId) {
    const [kiCtxNb, nbInputsBundle] = await Promise.all([
      loadRelationalKeyInfoContext(sbCtx).catch(() => null),
      preloadClientRelationalInputsBundle(sbCtx, { includeNbToFind: true }).catch(() => null),
    ]);
    if (kiCtxNb && nbInputsBundle) {
      const nbState = reconstructRelationalTabFromBundle(nbInputsBundle, "NBtoFind");
      const nbRows = sliceRelationalTabValues(nbState, "NBtoFind", {
        startRow0: 0,
        endRow0: 49,
        startCol0: 0,
        endCol0: 49,
        formatted: true,
      });
      const nbCurrencySym = kiCtxNb.currencySymbol || "£";
      const nbThouSep = kiCtxNb.thousandsSeparator || ",";
      const nbVatRate = Number.isFinite(Number(kiCtxNb.vatRate)) ? Number(kiCtxNb.vatRate) : 0.2;
      const nbMode = kiCtxNb.revenueFocus || "Revenue";
      const nbDcMode = kiCtxNb.directCostsMode || "Contractors";
      const nbFmtMoney = (v) => {
        if (v === null || v === undefined || v === "" || v === 0 || v === "0") return `${nbCurrencySym}0`;
        return formatMoney(parseMoney(v, nbThouSep), 0, nbCurrencySym, nbThouSep);
      };
      const nbHeadersY1 = (nbRows[0] || []).slice(6, 18).map((h) => String(h || "").trim());
      const nbHeadersY2 = (nbRows[0] || []).slice(21, 33).map((h) => String(h || "").trim());
      const nbHeadersY3 = (nbRows[0] || []).slice(36, 48).map((h) => String(h || "").trim());
      const nbHdrToYm = (hdr) => {
        const dt = parseMonthYear(hdr);
        return dt ? `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}` : null;
      };
      const nbTargetRow =
        nbRows[17] || nbRows.find((r) => String(r?.[0] || "").toLowerCase().includes("figure to use")) || [];
      const nbDcRow =
        nbRows[22] || nbRows.find((r) => String(r?.[0] || "").toLowerCase().includes("direct costs to use")) || [];
      const nbY1 = nbTargetRow.length > 0 ? (nbTargetRow.slice(6, 18) || []).map(nbFmtMoney) : [];
      const nbY2 = nbTargetRow.length > 0 ? (nbTargetRow.slice(21, 33) || []).map(nbFmtMoney) : [];
      const nbY3 = nbTargetRow.length > 0 ? (nbTargetRow.slice(36, 48) || []).map(nbFmtMoney) : [];
      const nbDcY1 = nbDcRow.length > 0 ? (nbDcRow.slice(6, 18) || []).map(nbFmtMoney) : [];
      const nbDcY2 = nbDcRow.length > 0 ? (nbDcRow.slice(21, 33) || []).map(nbFmtMoney) : [];
      const nbDcY3 = nbDcRow.length > 0 ? (nbDcRow.slice(36, 48) || []).map(nbFmtMoney) : [];
      const sumNbArr = (arr) => (arr || []).reduce((acc, v) => acc + parseMoney(v, nbThouSep), 0);
      const nbToday = new Date();
      let nbCurrentYear = 1;
      for (const [yr, hdrs] of [[1, nbHeadersY1], [2, nbHeadersY2], [3, nbHeadersY3]]) {
        const first = hdrs[0] ? parseMonthYear(hdrs[0]) : null;
        if (first) {
          const end = new Date(first.getFullYear(), first.getMonth() + 12, 0, 23, 59, 59);
          if (nbToday >= first && nbToday <= end) { nbCurrentYear = yr; break; }
          if (nbToday > end) nbCurrentYear = yr;
        }
      }
      const nbCommEnabled = Boolean(kiCtxNb.tki?.key_info_extra?.commissions?.enabled);
      const nbHasAcct = hasActiveAccountingIntegration(kiCtxNb.accountingTool);
      return {
        _sliceType: "nbtofind",
        _cachedAt: new Date().toISOString(),
        clientMode: sbCtx?.clientMode || "sheet",
        mode: nbMode,
        directCostsMode: nbDcMode,
        currencySymbol: nbCurrencySym,
        thousandsSeparator: nbThouSep,
        vatRate: nbVatRate,
        accountingTool: kiCtxNb.accountingTool || "None",
        crmTool: kiCtxNb.crmTool || "None",
        crmDrives: kiCtxNb.crmDrives || "NA",
        isJobCosting: isJobCostingStyle({ keyInfoD11: kiCtxNb.jobCostingStyle || "", headers: [] }),
        jobCostingStyle: kiCtxNb.jobCostingStyle || "Standard",
        commissionsEnabled: nbCommEnabled,
        hasAccountingIntegration: nbHasAcct,
        nbtofind: {
          headers: { 1: nbHeadersY1, 2: nbHeadersY2, 3: nbHeadersY3 },
          fyLabels: {
            ...(String(nbRows[0]?.[19] || "").trim() ? { 1: String(nbRows[0]?.[19] || "").trim() } : {}),
            ...(String(nbRows[0]?.[34] || "").trim() ? { 2: String(nbRows[0]?.[34] || "").trim() } : {}),
            ...(String(nbRows[0]?.[49] || "").trim() ? { 3: String(nbRows[0]?.[49] || "").trim() } : {}),
          },
          monthYms: {
            1: nbHeadersY1.map(nbHdrToYm),
            2: nbHeadersY2.map(nbHdrToYm),
            3: nbHeadersY3.map(nbHdrToYm),
          },
          currentYear: nbCurrentYear,
          mode: nbMode,
          directCostsMode: nbDcMode,
          isRevenueMode: nbMode.toLowerCase() === "revenue",
          allocations: { 1: nbY1, 2: nbY2, 3: nbY3 },
          monthlyAllocations: nbCurrentYear === 2 ? nbY2 : (nbCurrentYear === 3 ? nbY3 : nbY1),
          totalTargets: { 1: sumNbArr(nbY1), 2: sumNbArr(nbY2), 3: sumNbArr(nbY3) },
          directCosts: { 1: nbDcY1, 2: nbDcY2, 3: nbDcY3 },
          monthlyDirectCosts: nbCurrentYear === 2 ? nbDcY2 : (nbCurrentYear === 3 ? nbDcY3 : nbDcY1),
          totalDirectCosts: { 1: sumNbArr(nbDcY1), 2: sumNbArr(nbDcY2), 3: sumNbArr(nbDcY3) },
          directContractorCostsPct: nbInputsBundle?.nbRecord?.direct_contractor_costs_pct ?? nbInputsBundle?.nbRecord?.field_notes?._directContractorCostsPct ?? "0%",
          directPassthroughCostsPct: nbInputsBundle?.nbRecord?.direct_passthrough_costs_pct ?? nbInputsBundle?.nbRecord?.field_notes?._directPassthroughCostsPct ?? "0%",
        },
        clientInfo: {
          currencySymbol: nbCurrencySym,
          thousandsSeparator: nbThouSep,
          vatRate: nbVatRate,
          accountingTool: kiCtxNb.accountingTool || "None",
          hasAccountingIntegration: nbHasAcct,
          isJobCosting: isJobCostingStyle({ keyInfoD11: kiCtxNb.jobCostingStyle || "", headers: [] }),
          jobCostingStyle: kiCtxNb.jobCostingStyle || "Standard",
          commissionsEnabled: nbCommEnabled,
        },
      };
    }
  }

  const canLoadSeriesEarly = Boolean(
    !isJobsOnlyMode &&
      !isNbToFindOnlyMode &&
      (useRelationalInputReads || useRelFinReads) &&
      sbCtx?.clientId &&
      (isGridRetired || (forceInputMode !== "grid" && forceFinMode !== "grid"))
  );
  const earlySeriesPromise = canLoadSeriesEarly
    ? loadClientContinuousMetricSeries(sbCtx, { includeInputs: true, bypassCache }).catch(() => null)
    : Promise.resolve(null);

  let existingSheetTitles = null;
  let preloadedReconTitles = null;
  let preloadedReconBundle = null;
  let preloadedKiCtx = null;
  let preloadedRelBundle = null;
  let preloadedRelInputsBundle = null;
  let preloadedExtLinksMap = null;

  // In outgoings-only mode we can safely skip loading 400+ jobs unless commissions breakdown needs them
  const skipJobsForOutgoingsSlice = isOutgoingsOnlyMode;
  if (useRelationalJobReads && sbCtx?.clientId && (isJobsOnlyMode || (useRelationalInputReads && useRelFinReads))) {
    const canFetchReconSheetTitles =
      !isJobsOnlyMode && !useRelationalReconReads && initialReconSheetId && !String(initialReconSheetId).startsWith("sb-");
    const [kiCtxRes, reconPrefetchRes, relBundleRes, relInputsBundleRes, extLinksRes] = await Promise.all([
      loadRelationalKeyInfoContext(sbCtx).catch(() => null),
      isJobsOnlyMode
        ? Promise.resolve(null)
        : useRelationalReconReads
          ? preloadClientRelationalReconBundle(sbCtx, {
              source: "db",
              periodsAndItemsOnly: forceReconMode !== "grid",
            }).catch(() => null)
          : canFetchReconSheetTitles
            ? ensureSheets().then((s) => getSheetTitles(s, initialReconSheetId)).catch(() => null)
            : Promise.resolve(null),
      skipJobsForOutgoingsSlice
        ? Promise.resolve(null)
        : preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true }).catch(() => null),
      isJobsOnlyMode
        ? Promise.resolve(null)
        : preloadClientRelationalInputsBundle(sbCtx, {
            includeSalaries: true,
            includeOutgoings: true,
            includeOutgNotes: true,
            includeNbToFind: !isOutgoingsOnlyMode,
          }).catch(() => null),
      skipJobsForOutgoingsSlice
        ? Promise.resolve({ byJobId: {}, byTabRow: {} })
        : getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} })),
    ]);
    preloadedKiCtx = kiCtxRes;
    if (useRelationalReconReads) {
      preloadedReconBundle = reconPrefetchRes;
      preloadedReconTitles = preloadedReconBundle
        ? new Set(getAvailableReconTabsFromBundle(preloadedReconBundle))
        : null;
    } else {
      preloadedReconTitles = reconPrefetchRes;
    }
    preloadedRelBundle = relBundleRes;
    preloadedRelInputsBundle = relInputsBundleRes;
    preloadedExtLinksMap = extLinksRes;
  }

  let hasConfirmed = false;
  let confirmedTitle = "Confirmed";
  let hasPipeline = false;
  let pipelineTitle = "Pipeline";
  let hasOutgoings = false;
  let hasOutgNotes = false;
  let hasSalaries = false;
  let hasNBtoFind = false;

  if (preloadedKiCtx && (skipJobsForOutgoingsSlice || preloadedRelBundle) && (isJobsOnlyMode || preloadedRelInputsBundle)) {
    if (!skipJobsForOutgoingsSlice && preloadedRelBundle) {
      hasConfirmed = Boolean(preloadedRelBundle.tabHeaders?.Confirmed || (preloadedRelBundle.jobsByTab?.Confirmed || []).length > 0);
      hasPipeline = Boolean(preloadedRelBundle.tabHeaders?.Pipeline || (preloadedRelBundle.jobsByTab?.Pipeline || []).length > 0);
    }
    if (!isJobsOnlyMode && preloadedRelInputsBundle) {
      hasSalaries = Boolean(preloadedRelInputsBundle.rollups?._salariesRollups);
      hasOutgoings = Boolean(preloadedRelInputsBundle.rollups?._outgoingsRollups);
      hasOutgNotes = hasOutgoings || Boolean(preloadedRelInputsBundle.tabBlueprints?.OutgNotes);
      hasNBtoFind = !isOutgoingsOnlyMode && Boolean(preloadedRelInputsBundle.nbRecord?.reconciled_rollups?._nbMeta);
    }
  } else {
    const sheetsClient = await ensureSheets();
    const [sheetTitlesRes, reconTitlesRes] = await Promise.all([
      getSheetTitles(sheetsClient, clientSheetId),
      isJobsOnlyMode || preloadedReconTitles !== null
        ? Promise.resolve(preloadedReconTitles)
        : (initialReconSheetId ? getSheetTitles(sheetsClient, initialReconSheetId).catch(() => null) : Promise.resolve(null)),
    ]);
    existingSheetTitles = sheetTitlesRes;
    preloadedReconTitles = reconTitlesRes;
    hasConfirmed = existingSheetTitles.has("Confirmed") || existingSheetTitles.has("ConfCalcs");
    confirmedTitle = existingSheetTitles.has("ConfCalcs") ? "ConfCalcs" : "Confirmed";
    hasPipeline = existingSheetTitles.has("Pipeline") || existingSheetTitles.has("PipeCalcs");
    pipelineTitle = existingSheetTitles.has("PipeCalcs") ? "PipeCalcs" : "Pipeline";
    if (!isJobsOnlyMode) {
      hasOutgoings = existingSheetTitles.has("Outgoings");
      hasOutgNotes = existingSheetTitles.has("OutgNotes");
      hasSalaries = existingSheetTitles.has("Salaries");
      hasNBtoFind = existingSheetTitles.has("NBtoFind");
    }
  }

  const targetConfMaxRow = 2500;
  const targetPipeMaxRow = 1000;

  const batchRanges = [];
  if (!useRelationalJobReads && hasConfirmed) batchRanges.push(`${confirmedTitle}!A1:JF${targetConfMaxRow}`);
  if (!useRelationalJobReads && hasPipeline) batchRanges.push(`${pipelineTitle}!A1:JF${targetPipeMaxRow}`);
  if (!isJobsOnlyMode && !useRelationalInputReads && hasSalaries) {
    batchRanges.push("Salaries!A1:I100");
    batchRanges.push("Salaries!A1:JC1");
    batchRanges.push("Salaries!A304:JC368");
  }
  if (!isJobsOnlyMode && !useRelationalInputReads && hasOutgoings) batchRanges.push("Outgoings!A1:AV306");
  if (!isJobsOnlyMode && !useRelationalInputReads && hasOutgNotes) batchRanges.push("OutgNotes!A1:AV112");
  if (!isJobsOnlyMode && !useRelationalInputReads && hasNBtoFind) batchRanges.push("NBtoFind!A1:AX50");

  const needProxyKeyInfo = !preloadedKiCtx;
  if (needProxyKeyInfo) {
    batchRanges.push("KeyInfo!G32:G75"); // Lead sources
    batchRanges.push("KeyInfo!C23:C26"); // Product lines
    batchRanges.push("KeyInfo!F11:F13"); // Profit share %, accrual switch, payment schedule
    batchRanges.push("KeyInfo!B15");     // Mode (Revenue vs Income)
    batchRanges.push("KeyInfo!D8");      // Direct costs mode (Contractors vs Pass-through)
    batchRanges.push("KeyInfo!B20");     // Contractor source
    batchRanges.push("KeyInfo!D15:D16"); // Split method (D15) & split enabled (D16)
    batchRanges.push("KeyInfo!G1");      // Recon Sheet URL on Client Sheet KeyInfo
    batchRanges.push("KeyInfo!C4:D5");   // Currency and thousands separator
    batchRanges.push("KeyInfo!Q4");      // Accounting tool
    batchRanges.push("KeyInfo!Q8:Q9");   // CRM tool (Q8) & CRM mode (Q9)
    batchRanges.push("KeyInfo!D11:D13"); // Job table style (D11), standard charge-out rate (D12), contractor day rate (D13)
    if (isJobsOnlyMode) {
      batchRanges.push("KeyInfo!B16");   // FY Start Date
    }
  }

  const [batchResp, outgoingsRawResp, relBundle, relInputsBundle, relInputsLookupDirect, extLinksMap] = await Promise.all([
    batchRanges.length > 0
      ? ensureSheets().then((s) =>
          withRetry(() =>
            s.spreadsheets.values.batchGet({
              spreadsheetId: clientSheetId,
              ranges: batchRanges,
              valueRenderOption: "FORMATTED_VALUE",
            })
          )
        )
      : Promise.resolve({ data: { valueRanges: [] } }),
    !isJobsOnlyMode && !useRelationalInputReads && hasOutgoings
      ? ensureSheets().then((s) =>
          withRetry(() =>
            s.spreadsheets.values.get({
              spreadsheetId: clientSheetId,
              range: "Outgoings!A1:AV306",
              valueRenderOption: "UNFORMATTED_VALUE",
            })
          ).catch(() => null)
        )
      : Promise.resolve(null),
    preloadedRelBundle
      ? Promise.resolve(preloadedRelBundle)
      : !skipJobsForOutgoingsSlice && useRelationalJobReads
        ? preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: hasConfirmed, includePipeline: hasPipeline }).catch(() => null)
        : Promise.resolve(null),
    isJobsOnlyMode
      ? Promise.resolve(null)
      : preloadedRelInputsBundle
        ? Promise.resolve(preloadedRelInputsBundle)
        : useRelationalInputReads
          ? preloadClientRelationalInputsBundle(sbCtx, {
            includeSalaries: hasSalaries,
            includeOutgoings: hasOutgoings,
            includeOutgNotes: hasOutgNotes,
            includeNbToFind: hasNBtoFind,
          }).catch(() => null)
          : Promise.resolve(null),
    isJobsOnlyMode
      ? Promise.resolve(null)
      : !useRelationalInputReads && sbCtx?.inputsMode === "relational"
        ? getClientRelationalInputsLookup(sbCtx, {
          includeEmployees: hasSalaries,
          includeOutgoing: hasOutgoings,
          includeEntries: hasOutgNotes,
        }).catch(() => null)
        : Promise.resolve(null),
    preloadedExtLinksMap
      ? Promise.resolve(preloadedExtLinksMap)
      : sbCtx?.clientId && (hasConfirmed || hasPipeline)
        ? getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} }))
        : Promise.resolve({ byJobId: {}, byTabRow: {} }),
  ]);

  let relLookup = relBundle?.relLookup || null;
  const isPureRelationalNoSheetFallback = Boolean(
    sbCtx?.gridStorageRetired ||
      sbCtx?.phase9CalcMode === "pure_relational" ||
      !clientSheetId ||
      String(clientSheetId).startsWith("sb-")
  );
  const usedRelationalJobReads = Boolean(
    useRelationalJobReads &&
    relBundle &&
    (!hasConfirmed ||
      Boolean(relBundle.tabHeaders?.Confirmed) ||
      (relBundle.jobsByTab?.Confirmed || []).length > 0 ||
      isPureRelationalNoSheetFallback) &&
    (!hasPipeline ||
      Boolean(relBundle.tabHeaders?.Pipeline) ||
      (relBundle.jobsByTab?.Pipeline || []).length > 0 ||
      isPureRelationalNoSheetFallback)
  );
  if (!usedRelationalJobReads && sbCtx?.jobsMode === "relational") {
    relLookup = await getClientRelationalJobsLookup(sbCtx).catch(() => null);
  }

  const usedRelationalInputReads = Boolean(
    useRelationalInputReads &&
    relInputsBundle &&
    (!hasSalaries || Boolean(relInputsBundle.rollups?._salariesRollups)) &&
    (!hasOutgoings || Boolean(relInputsBundle.rollups?._outgoingsRollups)) &&
    (!hasNBtoFind || Boolean(relInputsBundle.nbRecord?.reconciled_rollups?._nbMeta))
  );
  const relInputsLookup = usedRelationalInputReads
    ? relInputsBundle?.relLookup || null
    : relInputsLookupDirect || (sbCtx?.inputsMode === "relational" ? await getClientRelationalInputsLookup(sbCtx, { includeEmployees: hasSalaries, includeOutgoing: hasOutgoings, includeEntries: hasOutgNotes }).catch(() => null) : null);

  const valueRanges = batchResp.data.valueRanges || [];
  let outgoingsRawRows = outgoingsRawResp?.data?.values || [];
  let rangeIdx = 0;

  const useDirectEntityJobReads = Boolean(usedRelationalJobReads && effStage1ReadMode === "pure_entity");
  let confirmedRows = !useRelationalJobReads && hasConfirmed
    ? (valueRanges[rangeIdx++]?.values || [])
    : (usedRelationalJobReads && hasConfirmed && !useDirectEntityJobReads
      ? buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { useCalcsTab: true, maxColLimit: 265 }).rows
      : []);
  let pipelineRows = !useRelationalJobReads && hasPipeline
    ? (valueRanges[rangeIdx++]?.values || [])
    : (usedRelationalJobReads && hasPipeline && !useDirectEntityJobReads
      ? buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { useCalcsTab: true, maxColLimit: 265 }).rows
      : []);

  if (useRelationalJobReads && !usedRelationalJobReads && !isPureRelationalNoSheetFallback && (hasConfirmed || hasPipeline)) {
    const sheetsClient = await ensureSheets();
    const fallbackJobs = await withRetry(() =>
      sheetsClient.spreadsheets.values.batchGet({
        spreadsheetId: clientSheetId,
        ranges: [
          ...(hasConfirmed ? [`${confirmedTitle}!A1:JF${targetConfMaxRow}`] : []),
          ...(hasPipeline ? [`${pipelineTitle}!A1:JF${targetPipeMaxRow}`] : []),
        ],
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    let fi = 0;
    if (hasConfirmed) confirmedRows = fallbackJobs.data?.valueRanges?.[fi++]?.values || [];
    if (hasPipeline) pipelineRows = fallbackJobs.data?.valueRanges?.[fi++]?.values || [];
  }

  let salariesRows = [];
  let salariesHeadersRow = [];
  let salariesDeepDiveRows = [];
  let outgoingsRows = [];
  let outgNotesPreloadedRows = [];
  let nbtofindRows = [];

  if (!isJobsOnlyMode && !useRelationalInputReads) {
    salariesRows = hasSalaries ? (valueRanges[rangeIdx++]?.values || []) : [];
    salariesHeadersRow = hasSalaries ? (valueRanges[rangeIdx++]?.values?.[0] || []) : [];
    salariesDeepDiveRows = hasSalaries ? (valueRanges[rangeIdx++]?.values || []) : [];
    outgoingsRows = hasOutgoings ? (valueRanges[rangeIdx++]?.values || []) : [];
    outgNotesPreloadedRows = hasOutgNotes ? (valueRanges[rangeIdx++]?.values || []) : [];
    nbtofindRows = hasNBtoFind ? (valueRanges[rangeIdx++]?.values || []) : [];
  } else if (!isJobsOnlyMode && usedRelationalInputReads) {
    if (hasSalaries) {
      const salState = reconstructRelationalTabFromBundle(relInputsBundle, "Salaries");
      salariesRows = sliceRelationalTabValues(salState, "Salaries", { startRow0: 0, endRow0: 99, startCol0: 0, endCol0: 8, formatted: true });
      salariesHeadersRow = sliceRelationalTabValues(salState, "Salaries", { startRow0: 0, endRow0: 0, startCol0: 0, endCol0: 262, formatted: true })?.[0] || [];
      if (!isOutgoingsOnlyMode && !isNbToFindOnlyMode) {
        salariesDeepDiveRows = sliceRelationalTabValues(salState, "Salaries", { startRow0: 303, endRow0: 367, startCol0: 0, endCol0: 262, formatted: true });
        const liveSalCashRows = sliceRelationalTabValues(salState, "Salaries", { startRow0: 72, endRow0: 74, startCol0: 0, endCol0: 262, formatted: true });
        for (let idx = 0; idx < 3; idx++) {
          const liveRow = liveSalCashRows?.[idx];
          const hasLiveRow = Array.isArray(liveRow) && liveRow.slice(11).some((v) => v !== undefined && v !== null && String(v).trim() !== "");
          if (!hasLiveRow) continue;
          const targetIdx = 56 + idx;
          if (!Array.isArray(salariesDeepDiveRows[targetIdx])) salariesDeepDiveRows[targetIdx] = [];
          for (let c = 11; c < liveRow.length; c++) {
            salariesDeepDiveRows[targetIdx][c] = liveRow[c] ?? "";
          }
        }
      }
    }
    if (hasOutgoings) {
      const outState = reconstructRelationalTabFromBundle(relInputsBundle, "Outgoings");
      outgoingsRows = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 0, endRow0: 305, startCol0: 0, endCol0: 47, formatted: true });
      outgoingsRawRows = sliceRelationalTabValues(outState, "Outgoings", { startRow0: 0, endRow0: 305, startCol0: 0, endCol0: 47, formatted: false });
    }
    if (hasOutgNotes && !(Array.isArray(relInputsBundle?.contractorEntries) && forceInputMode !== "grid")) {
      const outNState = reconstructRelationalTabFromBundle(relInputsBundle, "OutgNotes");
      outgNotesPreloadedRows = sliceRelationalTabValues(outNState, "OutgNotes", { startRow0: 0, endRow0: 111, startCol0: 0, endCol0: 47, formatted: true });
    }
    if (hasNBtoFind) {
      const nbState = reconstructRelationalTabFromBundle(relInputsBundle, "NBtoFind");
      nbtofindRows = sliceRelationalTabValues(nbState, "NBtoFind", { startRow0: 0, endRow0: 49, startCol0: 0, endCol0: 49, formatted: true });
    }
  } else if (!isJobsOnlyMode && !isPureRelationalNoSheetFallback && (hasSalaries || hasOutgoings || hasOutgNotes || hasNBtoFind)) {
    const sheetsClient = await ensureSheets();
    const fallbackInputRanges = [];
    if (hasSalaries) {
      fallbackInputRanges.push("Salaries!A1:I100", "Salaries!A1:JC1", "Salaries!A304:JC368");
    }
    if (hasOutgoings) fallbackInputRanges.push("Outgoings!A1:AV306");
    if (hasOutgNotes) fallbackInputRanges.push("OutgNotes!A1:AV112");
    if (hasNBtoFind) fallbackInputRanges.push("NBtoFind!A1:AX50");
    const [fbInputs, fbOutRaw] = await Promise.all([
      withRetry(() =>
        sheetsClient.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: fallbackInputRanges,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
      hasOutgoings
        ? withRetry(() =>
          sheetsClient.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: "Outgoings!A1:AV306",
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        ).catch(() => null)
        : Promise.resolve(null),
    ]);
    const fbVr = fbInputs.data?.valueRanges || [];
    let fi = 0;
    if (hasSalaries) {
      salariesRows = fbVr[fi++]?.values || [];
      salariesHeadersRow = fbVr[fi++]?.values?.[0] || [];
      salariesDeepDiveRows = fbVr[fi++]?.values || [];
    }
    if (hasOutgoings) {
      outgoingsRows = fbVr[fi++]?.values || [];
      outgoingsRawRows = fbOutRaw?.data?.values || [];
    }
    if (hasOutgNotes) outgNotesPreloadedRows = fbVr[fi++]?.values || [];
    if (hasNBtoFind) nbtofindRows = fbVr[fi++]?.values || [];
  }

  const leadSourcesRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : (preloadedKiCtx?.leadSources || []).map((v) => [v]);
  const productLinesRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : (preloadedKiCtx?.productLines || []).map((v) => [v]);
  const profitShareRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.profitSharePctRaw || "0%"], [preloadedKiCtx?.profitShareSwitch || ""], [preloadedKiCtx?.profitSharePayment || "None"]];
  const modeRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.revenueFocus || "Revenue"]];
  const directCostsModeRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.directCostsMode || "Contractors"]];
  const contractorSourceRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.contractorsMethod || "Cell Values"]];
  const splitInfoRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.splitMethod || "Even By Month"], [preloadedKiCtx?.splitEnabled ? "Yes" : ""]];
  const reconUrlRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.reconSheetUrl || ""]];
  const currencyRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [["Tracker currency", preloadedKiCtx?.currencySymbol || "£"], ["Thous. separator", preloadedKiCtx?.thousandsSeparator || ","]];
  const accountingToolRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.accountingTool || "None"]];
  const crmToolRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [[preloadedKiCtx?.crmTool || "None"], [preloadedKiCtx?.crmDrives || "NA"]];
  const jobCostingRows = needProxyKeyInfo
    ? (valueRanges[rangeIdx++]?.values || [])
    : [
        [preloadedKiCtx?.jobCostingStyle || "Standard"],
        [String(preloadedKiCtx?.standardChargeOutRate || 0)],
        [String(preloadedKiCtx?.contractorDayRate || 0)],
      ];
  const fyStartDateRawFromSheet = (needProxyKeyInfo && isJobsOnlyMode)
    ? String(valueRanges[rangeIdx++]?.values?.[0]?.[0] || "").trim()
    : "";
  const effVatRate =
    Number.isFinite(Number(preloadedKiCtx?.vatRate)) && Number(preloadedKiCtx.vatRate) >= 0
      ? Number(preloadedKiCtx.vatRate)
      : 0.2;

  // Automatic overflow fetch if Confirmed or Pipeline has active job data reaching the initial cap (grid mode only)
  const overflowPromises = [];
  if (
    !usedRelationalJobReads &&
    hasConfirmed &&
    confirmedRows.length >= targetConfMaxRow &&
    Boolean(confirmedRows[targetConfMaxRow - 1]?.[0] || confirmedRows[targetConfMaxRow - 1]?.[1])
  ) {
    overflowPromises.push(
      ensureSheets()
        .then((s) =>
          withRetry(() =>
            s.spreadsheets.values.get({
              spreadsheetId: clientSheetId,
              range: `${confirmedTitle}!A${targetConfMaxRow + 1}:JF5000`,
              valueRenderOption: "FORMATTED_VALUE",
            })
          )
        )
        .then((r) => {
          if (r.data?.values?.length) confirmedRows = [...confirmedRows, ...r.data.values];
        })
        .catch(() => { })
    );
  }
  if (
    !usedRelationalJobReads &&
    hasPipeline &&
    pipelineRows.length >= targetPipeMaxRow &&
    Boolean(pipelineRows[targetPipeMaxRow - 1]?.[0] || pipelineRows[targetPipeMaxRow - 1]?.[1])
  ) {
    overflowPromises.push(
      ensureSheets()
        .then((s) =>
          withRetry(() =>
            s.spreadsheets.values.get({
              spreadsheetId: clientSheetId,
              range: `${pipelineTitle}!A${targetPipeMaxRow + 1}:JF5000`,
              valueRenderOption: "FORMATTED_VALUE",
            })
          )
        )
        .then((r) => {
          if (r.data?.values?.length) pipelineRows = [...pipelineRows, ...r.data.values];
        })
        .catch(() => { })
    );
  }
  if (overflowPromises.length > 0) {
    await Promise.all(overflowPromises);
  }

  const accountingTool = String(accountingToolRows?.[0]?.[0] || "None").trim();
  const crmTool = String(crmToolRows?.[0]?.[0] || "None").trim();
  const crmDrives = String(crmToolRows?.[1]?.[0] || "NA").trim();
  const hasAccountingIntegration = hasActiveAccountingIntegration(accountingTool);
  const commissionsEnabled = Boolean(
    preloadedRelBundle?.tenantKeyInfo?.key_info_extra?.commissions?.enabled ??
      preloadedKiCtx?.tki?.key_info_extra?.commissions?.enabled
  );
  const jobCostingStyleRaw = String(jobCostingRows?.[0]?.[0] || "").trim();
  const isJobCosting = isJobCostingStyle({
    keyInfoD11: jobCostingStyleRaw,
    headers: confirmedRows?.[0] || pipelineRows?.[0] || []
  });
  const jobCostingStyle = isJobCosting ? "JobCosting" : "Standard";
  const standardChargeOutRate = parseFloat(String(jobCostingRows?.[1]?.[0] || "0").replace(/[£$€,\s]/g, "")) || 0;
  const contractorDayRate = parseFloat(String(jobCostingRows?.[2]?.[0] || "0").replace(/[£$€,\s]/g, "")) || 0;

  const rawCurrencySymbol = String(currencyRows?.[0]?.[1] || (currencyRows?.[0]?.[0] && currencyRows?.[0]?.[0] !== "Tracker currency" ? currencyRows?.[0]?.[0] : "") || "£").trim() || "£";
  let currencySymbol = rawCurrencySymbol;
  if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
  else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
  else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";

  const rawThousandsSeparator = String(currencyRows?.[1]?.[1] || (currencyRows?.[1]?.[0] && currencyRows?.[1]?.[0] !== "Thous. separator" ? currencyRows?.[1]?.[0] : "") || "").trim();
  const thousandsSeparator = rawThousandsSeparator || (currencySymbol === "€" ? "." : ",");

  const leadSources = leadSourcesRows.flat().map((v) => String(v || "").trim()).filter(Boolean);
  const productLines = productLinesRows.flat().map((v) => String(v || "").trim()).filter(Boolean);
  const splitMethod = String(splitInfoRows[0]?.[0] || "Even By Month").trim();
  const splitEnabled = String(splitInfoRows[1]?.[0] || "").trim().toLowerCase() === "yes";

  const profitSharePctRaw = profitShareRows[0]?.[0] || "0%";
  const profitSharePct = parsePercentDecimal_(profitSharePctRaw);
  const profitShareSwitch = String(profitShareRows[1]?.[0] || "").trim();
  const profitSharePayment = String(profitShareRows[2]?.[0] || preloadedKiCtx?.profitSharePayment || "None").trim();
  const mode = String(modeRows[0]?.[0] || "Revenue").trim();
  const rawDirectCostsMode = String(directCostsModeRows[0]?.[0] || "Contractors").trim();
  const directCostsMode =
    mode.toLowerCase() === "income"
      ? "Pass-through"
      : rawDirectCostsMode === "Pass-through"
        ? "Pass-through"
        : "Contractors";
  const contractorSource = String(contractorSourceRows[0]?.[0] || "Cell Values").trim();
  const isNotesMode = contractorSource.toLowerCase().includes("notes");
  const reconUrlFromClientKeyInfo = String(reconUrlRows[0]?.[0] || "").trim();

  const attachPortalExtLinks_ = (list = [], tabTitle = "Confirmed") => {
    const byId = extLinksMap?.byJobId || {};
    const byTabRow = extLinksMap?.byTabRow || {};
    return (list || []).map((j) => {
      const raw = (j.jobUuid && byId[j.jobUuid]) || byTabRow[`${tabTitle}:${j.rowNumber}`] || null;
      const clean = sanitizeExternalLinksForPortal(raw);
      return clean ? { ...j, externalSheetLinks: clean } : j;
    });
  };
  const deletedSigsConfirmedList = memoryCache.get(`deleted_job_rows:${clientSheetId}:confirmed`) || [];
  const deletedSigsPipelineList = memoryCache.get(`deleted_job_rows:${clientSheetId}:pipeline`) || [];
  const deletedSigsConfirmed = Array.isArray(deletedSigsConfirmedList) && deletedSigsConfirmedList.length > 0 ? new Set(deletedSigsConfirmedList) : null;
  const deletedSigsPipeline = Array.isArray(deletedSigsPipelineList) && deletedSigsPipelineList.length > 0 ? new Set(deletedSigsPipelineList) : null;

  const confirmedJobs = useDirectEntityJobReads
    ? (hasConfirmed
      ? buildPortalJobsDirectFromBundle(relBundle, "Confirmed", { isJobCosting, extLinksMap, deletedSigsSet: deletedSigsConfirmed })
      : [])
    : attachPortalExtLinks_(
      parsePortalJobsFromFormattedRows({
        rows: confirmedRows,
        jobType: "Confirmed",
        isJobCosting,
        relLookup,
        deletedSigsSet: deletedSigsConfirmed,
        dateRules: preloadedKiCtx?.tki?.date_adjustment_rules || relBundle?.tenantKeyInfo?.date_adjustment_rules || null,
      }),
      "Confirmed"
    );
  const pipelineJobs = useDirectEntityJobReads
    ? (hasPipeline
      ? buildPortalJobsDirectFromBundle(relBundle, "Pipeline", { isJobCosting, extLinksMap, deletedSigsSet: deletedSigsPipeline })
      : [])
    : attachPortalExtLinks_(
      parsePortalJobsFromFormattedRows({
        rows: pipelineRows,
        jobType: "Pipeline",
        isJobCosting,
        relLookup,
        deletedSigsSet: deletedSigsPipeline,
        dateRules: preloadedKiCtx?.tki?.date_adjustment_rules || relBundle?.tenantKeyInfo?.date_adjustment_rules || null,
      }),
      "Pipeline"
    );
  if (usedRelationalJobReads && effStage1ReadMode === "shadow_entity") {
    try {
      const dirConf = hasConfirmed
        ? buildPortalJobsDirectFromBundle(relBundle, "Confirmed", { isJobCosting, extLinksMap, deletedSigsSet: deletedSigsConfirmed })
        : [];
      const dirPipe = hasPipeline
        ? buildPortalJobsDirectFromBundle(relBundle, "Pipeline", { isJobCosting, extLinksMap, deletedSigsSet: deletedSigsPipeline })
        : [];
      if (JSON.stringify(dirConf) !== JSON.stringify(confirmedJobs) || JSON.stringify(dirPipe) !== JSON.stringify(pipelineJobs)) {
        console.warn(`[Stage1 shadow] key-data portal jobs parity diff (${sbCtx?.clientName || clientName})`);
      }
    } catch { }
  }
  const allJobs = [...confirmedJobs, ...pipelineJobs];

  if (isJobsOnlyMode) {
    const [jobsCrmTki, jobsCrmOverridesMap, jobsExtLinkingEnabled] = sbCtx?.clientId
      ? await Promise.all([
          preloadedKiCtx?.tki ? Promise.resolve(preloadedKiCtx.tki) : loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null),
          hasActiveCrmIntegration(crmTool)
            ? loadClientCrmOverrides(sbCtx.clientId).catch(() => new Map())
            : Promise.resolve(new Map()),
          isClientExternalSheetLinkingEnabled({
            clientId: sbCtx.clientId,
            clientName: sbCtx?.clientName || clientName,
            clientSheetId: isGridRetired || sbCtx?.phase9CalcMode === "pure_relational" ? "" : clientSheetId,
            sheets: sheets || null,
          }).catch(() => Boolean(preloadedKiCtx?.externalSheetLinkingEnabled)),
        ])
      : [null, new Map(), Boolean(preloadedKiCtx?.externalSheetLinkingEnabled)];
    const jobsConfStaff = enrichPortalJobsWithRetainerLifecycle(confirmedJobs || [], relBundle).map((j) => {
      if (!j || typeof j !== "object") return j;
      const fl = copyAllExternalSheetLinks_((j.jobUuid && extLinksMap?.byJobId?.[j.jobUuid]) || extLinksMap?.byTabRow?.[`Confirmed:${j.rowNumber}`]);
      return fl ? { ...j, _staffExternalSheetLinks: fl } : j;
    });
    const jobsPipeStaff = enrichPortalJobsWithRetainerLifecycle(pipelineJobs || [], relBundle).map((j) => {
      if (!j || typeof j !== "object") return j;
      const fl = copyAllExternalSheetLinks_((j.jobUuid && extLinksMap?.byJobId?.[j.jobUuid]) || extLinksMap?.byTabRow?.[`Pipeline:${j.rowNumber}`]);
      return fl ? { ...j, _staffExternalSheetLinks: fl } : j;
    });
    const existingClientsPrecomputed = Array.from(
      new Set([...jobsConfStaff, ...jobsPipeStaff].map((j) => String(j?.client || "").trim()).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));
    const jobsCrmFieldLocks = resolveCrmFieldLocksForClient({
      crmTool,
      crmDrives,
      crmFieldMappings: extractCrmFieldMappingsFromTki(jobsCrmTki),
      crmRules: jobsCrmTki?.automation_config?.crm?.rules || null,
      isJobCosting,
    });
    const jobsCrmOverridesByCode = serializeCrmOverridesForClient(jobsCrmOverridesMap, { isPortal: true });
    const jobsAutoCfg = jobsCrmTki?.automation_config || {};
    const jobsPlaceholderDefaults = {
      invoiceLogicMode: String(jobsAutoCfg.invoices?.defaultProjectInvoiceDetails || "50-50").trim(),
      retainerInvoiceDay: parseInt(jobsAutoCfg.invoices?.defaultRetainerInvoiceDate, 10) || 28,
      defaultDaysToPay: (() => {
        const v = parseInt(jobsAutoCfg.invoices?.defaultDaysToPay, 10);
        return !Number.isNaN(v) && v >= 0 && v <= 365 ? v : 30;
      })(),
      expenseLogicMode: String(jobsAutoCfg.expenses?.defaultDirectCostDetails || "100 at start").trim(),
      retainerExpenseDay: parseInt(jobsAutoCfg.expenses?.defaultRetainerExpenseDate, 10) || 28,
      defaultDirectCostVat: parseDefaultDirectCostVat(
        jobsAutoCfg.expenses?.defaultDirectCostVat,
        DEFAULT_DIRECT_COST_VAT
      ),
    };
    const jobsCommEnabled = Boolean(
      preloadedRelBundle?.tenantKeyInfo?.key_info_extra?.commissions?.enabled ??
        jobsCrmTki?.key_info_extra?.commissions?.enabled
    );
    const todayYmd = getTodayLocalIsoDate();
    const rawFyStartDate = String(
      jobsCrmTki?.fy_start_date ||
      fyStartDateRawFromSheet ||
      ""
    ).trim();
    const { fyStartYmd, fyEndYmd } = computeCurrentFyBounds(rawFyStartDate, todayYmd);
    const resolvedVatRate = Number.isFinite(Number(jobsCrmTki?.vat_rate)) ? Number(jobsCrmTki.vat_rate) : effVatRate;
    const contractorCategories = Array.isArray(jobsCrmTki?.contractor_categories)
      ? jobsCrmTki.contractor_categories
      : [];
    const totalConfirmedRev = confirmedJobs.reduce((acc, j) => acc + (Number(j?.revNum) || 0), 0);
    const totalPipelineRev = pipelineJobs.reduce((acc, j) => acc + (Number(j?.revNum) || 0), 0);
    const weightedPipeRev = pipelineJobs.reduce((acc, j) => acc + (Number(j?.weightedRevenue) || 0), 0);
    const jobsWave10Tki = jobsCrmTki || preloadedRelBundle?.tenantKeyInfo || null;
    const jobsDcCfg = resolveDirectCostsSettings(jobsWave10Tki);
    const jobsIsV10 = isWave10DirectCostsV2Active(jobsWave10Tki);
    const jobsWave10Meta = { isDualDirectCostsV2: jobsIsV10, wave10DirectCostsActive: jobsIsV10, useDirectContractorCosts: jobsDcCfg.useDirectContractorCosts, useDirectPassthroughCosts: jobsDcCfg.useDirectPassthroughCosts, jobCostingPct: jobsDcCfg.jobCostingPct, revenueOrIncomeMode: String(jobsWave10Tki?.revenue_or_income_mode || mode || "Revenue").trim().toLowerCase() === "income" ? "Income" : "Revenue", customisation: { wave10DirectCostsActive: jobsIsV10, useDirectContractorCosts: jobsDcCfg.useDirectContractorCosts, useDirectPassthroughCosts: jobsDcCfg.useDirectPassthroughCosts, jobCostingPct: jobsDcCfg.jobCostingPct } };

    return {
      _jobsOnlyV: 1,
      _cachedAt: new Date().toISOString(),
      clientMode: sbCtx?.clientMode || "sheet",
      _staffClientMode: sbCtx?.clientMode || "sheet",
      _staffExistingClients: existingClientsPrecomputed,
      _staffCrmOverridesByCode: serializeCrmOverridesForClient(jobsCrmOverridesMap, { isPortal: false }),
      externalSheetLinkingEnabled: Boolean(jobsExtLinkingEnabled),
      todayYmd,
      fyStartDate: rawFyStartDate || fyStartYmd,
      fyStartYmd,
      fyEndYmd,
      mode,
      directCostsMode,
      jobsMode: sbCtx?.jobsMode || "grid",
      jobsReadMode: usedRelationalJobReads ? "relational" : "grid",
      isJobCosting,
      jobCostingStyle,
      ...jobsWave10Meta,
      standardChargeOutRate,
      contractorDayRate,
      commissionsEnabled: jobsCommEnabled,
      splitEnabled,
      splitMethod,
      revenueSpreadMethod: String(jobsCrmTki?.revenue_spread_method || splitMethod || "EvenByMonth").trim(),
      currencySymbol,
      thousandsSeparator,
      vatRate: resolvedVatRate,
      accountingTool,
      crmTool,
      crmDrives,
      crmFieldLocks: jobsCrmFieldLocks,
      crmOverridesByCode: jobsCrmOverridesByCode,
      hasAccountingIntegration,
      invoiceNumberFormatting: String(jobsAutoCfg.invoiceNumberFormatting || "Full").trim() || "Full",
      jobs: {
        all: [...jobsConfStaff, ...jobsPipeStaff],
        confirmed: jobsConfStaff,
        pipeline: jobsPipeStaff,
        totalRevenue: totalConfirmedRev,
        pipelineRevenue: totalPipelineRev,
        weightedPipelineRevenue: weightedPipeRev,
        totalJobsCount: allJobs.length,
        confirmedCount: confirmedJobs.length,
        pipelineCount: pipelineJobs.length,
      },
      salaries: null,
      outgoingsMeta: {
        revenueSpreadMethod: String(jobsCrmTki?.revenue_spread_method || splitMethod || "EvenByMonth").trim(),
        mode,
        directCostsMode,
      },
      formOptions: {
        leadSources,
        leadSourceRelevant: resolveLeadSourceRelevant_({ tki: jobsWave10Tki || preloadedKiCtx?.tki || null, crmTool, portalFeatureFlags: preloadedKiCtx?.portalFeatureFlags || null }),
        productLines,
        contractorCategories,
        splitEnabled,
        splitMethod,
        isJobCosting,
        jobCostingStyle,
        ...jobsWave10Meta,
        standardChargeOutRate,
        contractorDayRate,
        commissionsEnabled: jobsCommEnabled,
        placeholderDefaults: jobsPlaceholderDefaults,
      },
      clientInfo: {
        currencySymbol,
        thousandsSeparator,
        vatRate: resolvedVatRate,
        accountingTool,
        hasAccountingIntegration,
        invoiceNumberFormatting: String(jobsAutoCfg.invoiceNumberFormatting || "Full").trim() || "Full",
        isJobCosting,
        jobCostingStyle,
        ...jobsWave10Meta,
        standardChargeOutRate,
        contractorDayRate,
        commissionsEnabled: jobsCommEnabled,
        placeholderDefaults: jobsPlaceholderDefaults,
      },
    };
  }

  const formatMoneyVal = (v) => {
    if (v === null || v === undefined || v === "" || v === 0 || v === "0") return `${currencySymbol}0`;
    const num = parseMoney(v, thousandsSeparator);
    return formatMoney(num, 0, currencySymbol, thousandsSeparator);
  };

  // Helper: Parse Salaries
  const salariesList = [];
  if (salariesRows.length > 3) {
    for (let r = 3; r < salariesRows.length; r++) {
      const row = salariesRows[r];
      const name = String(row[0] || "").trim();
      if (!name) continue;
      const role = String(row[1] || "").trim();
      const fteSalaryNum = parseMoney(row[2], thousandsSeparator);
      const fteSalary = formatMoney(fteSalaryNum, 0, currencySymbol, thousandsSeparator);
      row[2] = fteSalary; // Normalize rawRows for salaries
      const fte = String(row[3] || "1.00").trim();
      const startDate = String(row[4] || "").trim();
      const endDate = String(row[5] || "").trim();
      const deliveryPct = String(row[6] || "").trim();
      const studentLoan = String(row[7] || "No").trim();
      const pension = String(row[8] || "No").trim();
      const relEmp = relInputsLookup?.employeesByRow?.get(r + 1) || null;
      const pensionPct = String(relEmp?.pension_pct ?? row[8] ?? "").trim();

      const fteNum = parseFloat(String(fte)) || 1.0;
      const actualAnnualCost = Math.round(fteSalaryNum * fteNum);
      const isDelivery = deliveryPct === "100%" || (parseFloat(deliveryPct) || 0) > 0;
      const employeeUuid = relEmp?.id || null;

      salariesList.push({
        id: employeeUuid || `sal-${r + 1}`,
        rowNumber: r + 1,
        employeeUuid,
        name,
        role,
        fteSalary,
        fteSalaryNum,
        fte,
        fteNum,
        actualAnnualCost,
        startDate,
        endDate,
        deliveryPct: deliveryPct || "0%",
        isDelivery,
        studentLoan: studentLoan || "No",
        pension: pension || "No",
        pensionPct: pensionPct || "0%",
        isSystemCommissionRow: Boolean(relEmp?.raw_scalars?._isSystemCommissionRow),
      });
    }
  }

  // Append overflow (sheet_row_num = null) employees when running relational inputs
  if (usedRelationalInputReads && Array.isArray(relInputsBundle?.employees)) {
    const seenEmpIds = new Set(salariesList.map((s) => s.employeeUuid).filter(Boolean));
    const overflowEmployees = relInputsBundle.employees
      .filter((e) => e && (e.sheet_row_num === null || e.sheet_row_num === undefined) && !seenEmpIds.has(e.id))
      .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    for (const emp of overflowEmployees) {
      const name = String(emp.employee_name || emp.name || "").trim();
      if (!name) continue;
      const fteSalaryNum = parseMoney(emp.fte_salary ?? emp.raw_scalars?.["2"] ?? 0, thousandsSeparator);
      const fteSalary = formatMoney(fteSalaryNum, 0, currencySymbol, thousandsSeparator);
      const fte = String(emp.fte ?? emp.raw_scalars?.["3"] ?? "1.00").trim() || "1.00";
      const deliveryNum = Number(emp.delivery_pct);
      const deliveryPct = Number.isFinite(deliveryNum)
        ? `${Math.round(deliveryNum * 100)}%`
        : String(emp.raw_scalars?.["6"] || "0%").trim();
      const fteNum = parseFloat(String(fte)) || 1.0;
      const actualAnnualCost = Math.round(fteSalaryNum * fteNum);
      const isDelivery = deliveryPct === "100%" || (parseFloat(deliveryPct) || 0) > 0;
      const studentLoan = String(emp.student_loan_plan ?? emp.student_loan ?? emp.raw_scalars?.["7"] ?? "No").trim() || "No";
      const pension = String(emp.pension ?? emp.raw_scalars?.["8"] ?? "No").trim() || "No";
      salariesList.push({
        id: emp.id,
        rowNumber: null,
        employeeUuid: emp.id,
        name,
        role: String(emp.role || emp.raw_scalars?.["1"] || "").trim(),
        fteSalary,
        fteSalaryNum,
        fte,
        fteNum,
        actualAnnualCost,
        startDate: String(emp.start_date || emp.raw_scalars?.["4"] || "").trim(),
        endDate: String(emp.end_date || emp.raw_scalars?.["5"] || "").trim(),
        deliveryPct: deliveryPct || "0%",
        isDelivery,
        studentLoan,
        pension,
        pensionPct: emp.pension_pct ?? emp.raw_scalars?.["8"] ?? "0%",
        isSystemCommissionRow: Boolean(emp?.raw_scalars?._isSystemCommissionRow),
      });
    }
  }

  const humanSalariesList = salariesList.filter((s) => !s.isSystemCommissionRow);
  const totalHeadcount = humanSalariesList.length;
  const deliveryHeadcount = humanSalariesList.filter((s) => s.isDelivery).length;
  const nonDeliveryHeadcount = totalHeadcount - deliveryHeadcount;
  const totalPayroll = salariesList.reduce((acc, s) => acc + s.actualAnnualCost, 0);

  // Helper: Parse Outgoings (Contractors, Expenses, Dividends) with 3 Years
  const outgoingsHeadersY1 = (outgoingsRows[0] || []).slice(6, 18).map((h) => String(h || "").trim());
  const outgoingsHeadersY2 = (outgoingsRows[0] || []).slice(21, 33).map((h) => String(h || "").trim());
  const outgoingsHeadersY3 = (outgoingsRows[0] || []).slice(36, 48).map((h) => String(h || "").trim());
  const headerToYm_ = (lbl) => {
    const dt = parseMonthYear(lbl);
    if (!dt) return null;
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
  };
  const outgoingsMonthYms = {
    1: outgoingsHeadersY1.map(headerToYm_),
    2: outgoingsHeadersY2.map(headerToYm_),
    3: outgoingsHeadersY3.map(headerToYm_),
  };
  const outgoingsFyStartYms = {
    1: outgoingsMonthYms[1]?.[0] || "",
    2: outgoingsMonthYms[2]?.[0] || "",
    3: outgoingsMonthYms[3]?.[0] || "",
  };

  const toNumericVal = (rawCell, fmtCell) => {
    if (typeof rawCell === "number" && Number.isFinite(rawCell)) return rawCell;
    return parseMoney(fmtCell, thousandsSeparator);
  };

  const parseOutgoingsSection = (startRow, endRow) => {
    const items = [];
    for (let r = startRow; r <= endRow && r < outgoingsRows.length; r++) {
      const row = outgoingsRows[r] || [];
      const rawRow = outgoingsRawRows[r] || [];
      const name = String(row[0] || "").trim();
      if (!name || name.toLowerCase() === "hide") continue;

      const vat = String(row[1] || "").trim();
      const invoiceTiming = String(row[2] || "").trim();
      const paymentTiming = String(row[3] || "").trim();
      const deliveryPct = String(row[4] || "").trim();

      const allocationsY1 = (row.slice(6, 18) || []).map(formatMoneyVal);
      const allocationsY2 = (row.slice(21, 33) || []).map(formatMoneyVal);
      const allocationsY3 = (row.slice(36, 48) || []).map(formatMoneyVal);

      const extractRawSlice = (startIdx, endIdx) => {
        const slice = [];
        for (let c = startIdx; c < endIdx; c++) {
          slice.push(toNumericVal(rawRow[c], row[c]));
        }
        return slice;
      };

      const rawAllocationsY1 = extractRawSlice(6, 18);
      const rawAllocationsY2 = extractRawSlice(21, 33);
      const rawAllocationsY3 = extractRawSlice(36, 48);

      const sumAllocations = (arr) =>
        Math.round(arr.reduce((acc, val) => acc + (typeof val === "number" ? val : parseMoney(val, thousandsSeparator)), 0) * 100) / 100;

      const totalY1 = sumAllocations(rawAllocationsY1);
      const totalY2 = sumAllocations(rawAllocationsY2);
      const totalY3 = sumAllocations(rawAllocationsY3);

      const relOut = relInputsLookup?.outgoingsByRow?.get(r + 1) || null;
      const isExpenseSection = startRow >= 125;
      const isCommPhasing = isExpenseSection ? isCommissionPhasingOutgoingRow(relOut || { name }) : false;
      const isEmpComm = isExpenseSection ? isEmployeeCommissionOutgoingRow(relOut || { name }) : false;
      items.push({
        rowNumber: r + 1,
        outgoingItemUuid: relOut?.id || null,
        name,
        vat,
        invoiceTiming,
        paymentTiming,
        deliveryPct,
        isDelivery: deliveryPct === "100%" || (parseFloat(deliveryPct) || 0) > 0,
        isSystemRow: r === 224 || r === 225 || isSystemManagedCommissionExpenseLabel(name),
        fyVisibility: extractOutgoingFyVisibility(relOut),
        ...(isExpenseSection ? extractOutgoingCashSchedule(relOut) : {}),
        ...(isExpenseSection
          ? {
              isCommissionPhasingRow: isCommPhasing,
              isEmployeeCommissionRow: isEmpComm,
              commissionExclusiveRow: Boolean(relOut?.raw_scalars?._commissionExclusiveRow),
              hasCommissionProjected: Boolean(
                relOut?.raw_scalars?._commissionProjectedByYm &&
                Object.keys(relOut.raw_scalars._commissionProjectedByYm).length > 0
              ),
              ...(isCommPhasing && relOut?.raw_scalars?._commissionPhasingByTarget
                ? { commissionPhasingByTarget: relOut.raw_scalars._commissionPhasingByTarget }
                : {}),
            }
          : {}),
        ...(relOut?.row_type !== undefined
          ? {
              rowType: relOut.row_type === "header" ? "header" : "item",
              isCategoryHeader: relOut.row_type === "header",
              categoryName: relOut.row_type === "header" ? "" : resolveContractorCategoryName(relOut),
            }
          : {}),
        allocations: {
          1: allocationsY1,
          2: allocationsY2,
          3: allocationsY3,
        },
        rawAllocations: {
          1: rawAllocationsY1,
          2: rawAllocationsY2,
          3: rawAllocationsY3,
        },
        totals: {
          1: totalY1,
          2: totalY2,
          3: totalY3,
        },
        monthlyAllocations: allocationsY1, // default to Year 1
        rawMonthlyAllocations: rawAllocationsY1,
        totalAnnual: totalY1,
      });
    }
    return items;
  };

  const appendOverflowOutgoingsSection = (sectionKey, targetList) => {
    if (!usedRelationalInputReads || !Array.isArray(relInputsBundle?.outgoingItems)) return;
    const hdrRow0 = outgoingsRows[0] || [];
    const resolveColYmLocal = (cIdx) => {
      const h = hdrRow0[cIdx];
      if (typeof h === "number" && h > 25000 && h < 90000) {
        const d = new Date(Math.round((h - 25569) * 86400 * 1000));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      }
      const s = String(h || "").trim();
      const m = /^([A-Za-z]{3})[\s-]+(\d{2,4})$/.exec(s);
      if (!m) return null;
      const mNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      const mi = mNames.indexOf(m[1].toLowerCase());
      if (mi < 0) return null;
      const yr = m[2].length === 2 ? 2000 + parseInt(m[2], 10) : parseInt(m[2], 10);
      return `${yr}-${String(mi + 1).padStart(2, "0")}`;
    };
    const overflowItems = relInputsBundle.outgoingItems
      .filter((it) => it && it.section === sectionKey && (it.sheet_row_num === null || it.sheet_row_num === undefined))
      .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    for (const oe of overflowItems) {
      const name = String(oe.name || "").trim();
      if (!name || name.toLowerCase() === "hide") continue;
      const ymAmts = oe.monthly_ym_amounts && typeof oe.monthly_ym_amounts === "object" ? oe.monthly_ym_amounts : {};
      const extractYmBand = (startIdx, endIdx) => {
        const rawSlice = [];
        for (let c = startIdx; c < endIdx; c++) {
          const ym = resolveColYmLocal(c);
          const v = ym && ymAmts[ym] !== undefined ? ymAmts[ym] : 0;
          rawSlice.push(toNumericVal(v, v));
        }
        return rawSlice;
      };
      const rawAllocationsY1 = extractYmBand(6, 18);
      const rawAllocationsY2 = extractYmBand(21, 33);
      const rawAllocationsY3 = extractYmBand(36, 48);
      const allocationsY1 = rawAllocationsY1.map(formatMoneyVal);
      const allocationsY2 = rawAllocationsY2.map(formatMoneyVal);
      const allocationsY3 = rawAllocationsY3.map(formatMoneyVal);
      const sumAlloc = (arr) => Math.round(arr.reduce((acc, v) => acc + (Number(v) || 0), 0) * 100) / 100;
      const totalY1 = sumAlloc(rawAllocationsY1);
      const totalY2 = sumAlloc(rawAllocationsY2);
      const totalY3 = sumAlloc(rawAllocationsY3);
      const delNum = Number(oe.delivery_pct);
      const deliveryPct = Number.isFinite(delNum) ? `${Math.round(delNum * 100)}%` : "0%";
      const isExpSecOverflow = sectionKey === "expense";
      const isCommPhasingOe = isExpSecOverflow ? isCommissionPhasingOutgoingRow(oe) : false;
      const isEmpCommOe = isExpSecOverflow ? isEmployeeCommissionOutgoingRow(oe) : false;
      targetList.push({
        rowNumber: null,
        outgoingItemUuid: oe.id || null,
        name,
        vat: String(oe.vat_applicable || "").trim(),
        invoiceTiming: String(oe.invoice_timing || "").trim(),
        paymentTiming: String(oe.payment_timing || "").trim(),
        deliveryPct,
        isDelivery: deliveryPct === "100%" || (parseFloat(deliveryPct) || 0) > 0,
        isSystemRow: Boolean(oe.is_system_row) || isSystemManagedCommissionOutgoingRow(oe),
        fyVisibility: extractOutgoingFyVisibility(oe),
        ...(isExpSecOverflow ? extractOutgoingCashSchedule(oe) : {}),
        ...(isExpSecOverflow
          ? {
              isCommissionPhasingRow: isCommPhasingOe,
              isEmployeeCommissionRow: isEmpCommOe,
              commissionExclusiveRow: Boolean(oe?.raw_scalars?._commissionExclusiveRow),
              hasCommissionProjected: Boolean(
                oe?.raw_scalars?._commissionProjectedByYm &&
                Object.keys(oe.raw_scalars._commissionProjectedByYm).length > 0
              ),
              ...(isCommPhasingOe && oe?.raw_scalars?._commissionPhasingByTarget
                ? { commissionPhasingByTarget: oe.raw_scalars._commissionPhasingByTarget }
                : {}),
            }
          : {}),
        ...(oe.row_type !== undefined
          ? {
              rowType: oe.row_type === "header" ? "header" : "item",
              isCategoryHeader: oe.row_type === "header",
              categoryName: oe.row_type === "header" ? "" : resolveContractorCategoryName(oe),
            }
          : {}),
        allocations: { 1: allocationsY1, 2: allocationsY2, 3: allocationsY3 },
        rawAllocations: { 1: rawAllocationsY1, 2: rawAllocationsY2, 3: rawAllocationsY3 },
        totals: { 1: totalY1, 2: totalY2, 3: totalY3 },
        monthlyAllocations: allocationsY1,
        rawMonthlyAllocations: rawAllocationsY1,
        totalAnnual: totalY1,
      });
    }
  };

  // Contractors: rows 13 to 110 (indices 12 to 109) + overflow sheet_row_num = null
  const rawContractorsList = parseOutgoingsSection(12, 109);
  appendOverflowOutgoingsSection("contractor", rawContractorsList);
  const hasExplicitContractorTypes = rawContractorsList.some((c) => c.rowType !== undefined);
  const contractorsList = hasExplicitContractorTypes
    ? rawContractorsList
    : deriveLegacyContractorCategories(rawContractorsList);
  const contractorCategories = contractorsList
    .filter(isContractorCategoryHeader)
    .map((h) => ({
      outgoingItemUuid: h.outgoingItemUuid || null,
      name: h.name,
      fyVisibility: h.fyVisibility || {},
    }));
  // Dividends: rows 118 to 121 (indices 117 to 120), strictly excluding summary/total rows as in original WebApp + overflow sheet_row_num = null
  const dividendsList = parseOutgoingsSection(117, 120).filter((item) => !item.name.toLowerCase().includes("total"));
  appendOverflowOutgoingsSection("dividend", dividendsList);
  // Expenses: rows 126 to 226 (indices 125 to 225; includes non-editable system rows 225 & 226 for reporting/deep-dive) + overflow sheet_row_num = null
  const expensesList = parseOutgoingsSection(125, 225);
  appendOverflowOutgoingsSection("expense", expensesList);

  // Extract Transaction Breakdown (Row 300) and Actual VAT (Rows 304 & 305) from Outgoings
  // Prefer direct typed SQL rows (`outgoingPeriodTransactions`, `vatPeriodActuals`) when present.
  // 0-indexed row indices: Row 300 -> 299, Row 304 -> 303, Row 305 -> 304
  const row300 = outgoingsRows[299] || [];
  const row304 = outgoingsRows[303] || [];
  const row305 = outgoingsRows[304] || [];

  const parseJsonCell = (cellVal) => {
    if (!cellVal) return [];
    try {
      const parsed = typeof cellVal === "string" ? JSON.parse(cellVal) : cellVal;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const parseYearRow = (row, sliceStart, sliceEnd, parser = (v) => v) => {
    return (row.slice(sliceStart, sliceEnd) || []).map(parser);
  };

  const transactionsByMonth = {
    1: parseYearRow(row300, 6, 18, parseJsonCell),
    2: parseYearRow(row300, 21, 33, parseJsonCell),
    3: parseYearRow(row300, 36, 48, parseJsonCell),
  };

  const vatCashByMonth = {
    1: parseYearRow(row304, 6, 18, formatMoneyVal),
    2: parseYearRow(row304, 21, 33, formatMoneyVal),
    3: parseYearRow(row304, 36, 48, formatMoneyVal),
  };

  const vatAccrualByMonth = {
    1: parseYearRow(row305, 6, 18, formatMoneyVal),
    2: parseYearRow(row305, 21, 33, formatMoneyVal),
    3: parseYearRow(row305, 36, 48, formatMoneyVal),
  };

  if (usedRelationalInputReads && forceInputMode !== "grid") {
    const outgYmToYrMonthIdx = new Map();
    for (const yr of [1, 2, 3]) {
      (outgoingsMonthYms[yr] || []).forEach((ym, idx) => {
        if (ym) outgYmToYrMonthIdx.set(ym, { yr, idx });
      });
    }
    if (Array.isArray(relInputsBundle?.outgoingPeriodTransactions) && relInputsBundle.outgoingPeriodTransactions.length > 0) {
      for (const txRow of relInputsBundle.outgoingPeriodTransactions) {
        const ym = String(txRow?.period_ym || "").trim();
        const loc = outgYmToYrMonthIdx.get(ym);
        if (!loc) continue;
        while (transactionsByMonth[loc.yr].length <= loc.idx) transactionsByMonth[loc.yr].push([]);
        const parsed = parseJsonCell(txRow?.transactions_json ?? txRow?.transactions);
        if (parsed.length > 0) {
          transactionsByMonth[loc.yr][loc.idx] = parsed;
        }
      }
    }
    if (Array.isArray(relInputsBundle?.vatPeriodActuals) && relInputsBundle.vatPeriodActuals.length > 0) {
      for (const va of relInputsBundle.vatPeriodActuals) {
        const ym = String(va?.period_ym || "").trim();
        const loc = outgYmToYrMonthIdx.get(ym);
        if (!loc) continue;
        if (va?.actual_vat_cash !== null && va?.actual_vat_cash !== undefined && va?.actual_vat_cash !== "") {
          while (vatCashByMonth[loc.yr].length <= loc.idx) vatCashByMonth[loc.yr].push("");
          vatCashByMonth[loc.yr][loc.idx] = formatMoneyVal(va.actual_vat_cash);
        }
        if (va?.actual_vat_accrual !== null && va?.actual_vat_accrual !== undefined && va?.actual_vat_accrual !== "") {
          while (vatAccrualByMonth[loc.yr].length <= loc.idx) vatAccrualByMonth[loc.yr].push("");
          vatAccrualByMonth[loc.yr][loc.idx] = formatMoneyVal(va.actual_vat_accrual);
        }
      }
    }
  }

  // Parse OutgNotes into contractor monthlyBlocks & lockedCells for all clients so
  // individual contractor expenses appear when expanded regardless of B20 mode,
  // while keeping Cashflow contractorTransactions gated on isNotesMode.
  let contractorTransactions = [];
  const contractorLockedMap = {};
  const contractorBlocksMap = {};

  if (clientSheetId && Array.isArray(outgNotesPreloadedRows) && outgNotesPreloadedRows.length > 0) {
    try {
      const notesRows = outgNotesPreloadedRows || [];

      const yearColRanges = [
        { yr: 1, start: 6, count: 12 },  // Year 1: cols G-R (indices 6-17)
        { yr: 2, start: 21, count: 12 }, // Year 2: cols V-AG (indices 21-32)
        { yr: 3, start: 36, count: 12 }, // Year 3: cols AK-AV (indices 36-47)
      ];

      // Loop rows 13 to 111 (0-indexed indices 12 to 110)
      // Row 111 (index 110) is "Making up CoS amount"
      for (let r = 12; r <= 110 && r < notesRows.length; r++) {
        const contractorRow = outgoingsRows[r] || [];
        const contractorName = normalizeMakingUpCosText(String(
          contractorRow[0] || (r === 110 ? "Making up CoS amount" : `Contractor ${r - 11}`)
        ).trim());
        if (!contractorName || contractorName.toLowerCase() === "hide") continue;

        // VAT setting from Col B of Outgoings (Row 111 VAT setting in Col B)
        const vatSetting = String(contractorRow[1] || "").trim();
        const isVat = vatSetting.toLowerCase() === "yes";

        const notesCells = notesRows[r] || [];

        // Track locked cells for this contractor row:
        // Only cells exclusively made up of placeholders should be editable. Any other cells should be locked.
        const locked = {
          1: new Array(12).fill(false),
          2: new Array(12).fill(false),
          3: new Array(12).fill(false),
        };

        const blocksForContractor = {
          1: Array.from({ length: 12 }, () => []),
          2: Array.from({ length: 12 }, () => []),
          3: Array.from({ length: 12 }, () => []),
        };

        for (const yrRange of yearColRanges) {
          for (let mIdx = 0; mIdx < yrRange.count; mIdx++) {
            const c = yrRange.start + mIdx;
            const cellText = notesCells[c];
            if (!cellText || !cellText.includes("{App ID:")) continue;

            const rawBlocks = cellText.split(/(?=\{App ID:)/).map((s) => s.trim()).filter(Boolean);
            const cellBlocks = [];
            for (const raw of rawBlocks) {
              if (!raw.includes("{App ID:")) continue;
              const getTag = (key) => {
                const m = raw.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
                return m ? m[1].trim() : "";
              };
              const appId = getTag("App ID");
              const amtStr = getTag("Amt");
              const netAmount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
              const status = getTag("Status");
              const recDate = getTag("Rec date");
              const payDate = getTag("Pay date");
              const rawDesc = getTag("Description");

              if (appId) {
                cellBlocks.push({ appId, netAmount, status, recDate, payDate, rawDesc });
              }
            }

            if (cellBlocks.length > 0) {
              const resolveEntryUuid = (b, bIdx) => {
                if (!relInputsLookup) return null;
                const bySlot = relInputsLookup.entriesByRowColOrder?.get(`${r + 1}:${c}:${bIdx}`);
                if (bySlot?.id) return bySlot.id;
                const ak = String(b.appId || "").trim().toLowerCase().replace(/\s+/g, " ");
                const byApp = ak && !isPlaceholderExpense(b.appId, b.rawDesc, b.status)
                  ? relInputsLookup.entriesByAppId?.get(ak)
                  : null;
                return byApp?.id || null;
              };

              blocksForContractor[yrRange.yr][mIdx] = cellBlocks.map((b, bIdx) => ({
                appId: b.appId,
                contractorEntryUuid: resolveEntryUuid(b, bIdx),
                amount: b.netAmount,
                status: b.status,
                recDate: b.recDate,
                payDate: b.payDate,
                description: normalizeMakingUpCosText(b.rawDesc),
                vat: isVat ? "Yes" : "No",
                colLetter: colToLetter(c),
                sheetRow: r + 1,
              }));

              // If ANY block in this cell is an actual accounting bill (not a placeholder) or paid,
              // then this cell is NOT exclusively made up of editable placeholders -> locked!
              const hasActualOrPaidBill = cellBlocks.some((b) => {
                if (!isPlaceholderExpense(b.appId, b.rawDesc, b.status)) return true;
                const st = String(b.status || "").trim().toLowerCase();
                return st === "paid" || st.includes("part-paid (paid)");
              });
              if (hasActualOrPaidBill) {
                locked[yrRange.yr][mIdx] = true;
              }

              // Add to contractorTransactions only in Notes metadata mode (preserves Cell Values cashflow behavior)
              if (isNotesMode) {
                cellBlocks.forEach((b, bIdx) => {
                  const normTx = normalizeContractorCashTransaction({
                    rowNumber: r + 1,
                    contractorName,
                    rawDesc: b.rawDesc,
                    appId: b.appId,
                  });

                  const vatAmount = isVat ? Math.round(b.netAmount * effVatRate * 100) / 100 : 0;
                  const grossAmount = Math.round((b.netAmount + vatAmount) * 100) / 100;

                  contractorTransactions.push({
                    appId: b.appId,
                    contractorEntryUuid: resolveEntryUuid(b, bIdx),
                    contractorKey: normTx.contractorKey,
                    isPlaceholder: normTx.isPlaceholder,
                    vendor: normTx.vendor,
                    itemDesc: normTx.itemDesc,
                    rawDesc: normTx.rawDesc,
                    contractorName,
                    netAmount: b.netAmount,
                    vatAmount,
                    grossAmount,
                    amount: -Math.abs(grossAmount),
                    vatSetting: isVat ? "Yes" : "No",
                    status: b.status,
                    recDate: b.recDate,
                    payDate: b.payDate,
                    rowNumber: r + 1,
                  });
                });
              }
            }
          }
        }

        const rowUuid = relInputsLookup?.outgoingsByRow?.get(r + 1)?.id || null;
        contractorLockedMap[r + 1] = locked;
        contractorBlocksMap[r + 1] = blocksForContractor;
        if (rowUuid) {
          contractorLockedMap[rowUuid] = locked;
          contractorBlocksMap[rowUuid] = blocksForContractor;
        }
      }
    } catch (notesErr) {
      console.warn("⚠️ Failed to fetch OutgNotes from master sheet:", notesErr.message);
    }
  }

  // Direct SQL hydration from `pulse_contractor_entries` across ALL contractors (pinned 13..111 + unpinned overflow)
  // Skips reconstructing the 2D `OutgNotes` tab when relational input reads are active.
  const usedDirectSqlContractorEntries = Boolean(
    usedRelationalInputReads &&
      Array.isArray(relInputsBundle?.contractorEntries) &&
      forceInputMode !== "grid"
  );
  if (usedDirectSqlContractorEntries) {
    const ymToYrMonthIdx = new Map();
    for (const yr of [1, 2, 3]) {
      (outgoingsMonthYms[yr] || []).forEach((ym, idx) => {
        if (ym) ymToYrMonthIdx.set(ym, { yr, idx });
      });
    }
    const colToYrMonthIdx = (colIdx) => {
      const c = Number(colIdx);
      if (!Number.isInteger(c)) return null;
      if (c >= 6 && c <= 17) return { yr: 1, idx: c - 6, colIdx: c };
      if (c >= 21 && c <= 32) return { yr: 2, idx: c - 21, colIdx: c };
      if (c >= 36 && c <= 47) return { yr: 3, idx: c - 36, colIdx: c };
      return null;
    };
    const outItemById = new Map();
    const outItemByRow = new Map();
    for (const oi of relInputsBundle?.outgoingItems || []) {
      if (!oi) continue;
      if (oi.id) outItemById.set(oi.id, oi);
      const rn = Number(oi.sheet_row_num);
      if (Number.isInteger(rn) && rn > 0) outItemByRow.set(rn, oi);
    }
    const ensureMaps = (key) => {
      if (key === null || key === undefined || key === "") return;
      if (!contractorLockedMap[key]) {
        contractorLockedMap[key] = {
          1: new Array(12).fill(false),
          2: new Array(12).fill(false),
          3: new Array(12).fill(false),
        };
      }
      if (!contractorBlocksMap[key]) {
        contractorBlocksMap[key] = {
          1: Array.from({ length: 12 }, () => []),
          2: Array.from({ length: 12 }, () => []),
          3: Array.from({ length: 12 }, () => []),
        };
      }
    };
    const sortedEntries = [...relInputsBundle.contractorEntries].sort((a, b) => {
      const ra = a?.sheet_row_num != null ? Number(a.sheet_row_num) : 999999;
      const rb = b?.sheet_row_num != null ? Number(b.sheet_row_num) : 999999;
      if (ra !== rb) return ra - rb;
      const ca = a?.sheet_col_idx != null ? Number(a.sheet_col_idx) : 999;
      const cb = b?.sheet_col_idx != null ? Number(b.sheet_col_idx) : 999;
      if (ca !== cb) return ca - cb;
      const ya = String(a?.period_ym || "");
      const yb = String(b?.period_ym || "");
      if (ya !== yb) return ya.localeCompare(yb);
      const oa = Number(a?.entry_order ?? a?.sort_order ?? 0);
      const ob = Number(b?.entry_order ?? b?.sort_order ?? 0);
      if (oa !== ob) return oa - ob;
      return String(a?.id || "").localeCompare(String(b?.id || ""));
    });
    for (const ent of sortedEntries) {
      if (!ent) continue;
      const oi =
        (ent.outgoing_item_id && outItemById.get(ent.outgoing_item_id)) ||
        (ent.sheet_row_num != null && outItemByRow.get(Number(ent.sheet_row_num))) ||
        null;
      const rowNumber =
        oi?.sheet_row_num != null
          ? Number(oi.sheet_row_num)
          : ent.sheet_row_num != null
            ? Number(ent.sheet_row_num)
            : null;
      const isPinned = Number.isInteger(rowNumber) && rowNumber >= 13 && rowNumber <= 111;
      const rawContractorName = String(
        oi?.name ||
          (rowNumber === 111 ? "Making up CoS amount" : rowNumber ? `Contractor ${rowNumber - 11}` : "")
      ).trim();
      const contractorName = normalizeMakingUpCosText(rawContractorName);
      if (!contractorName || contractorName.toLowerCase() === "hide") continue;

      const ym = String(ent.period_ym || "").trim();
      const loc =
        (isPinned && ent.sheet_col_idx != null ? colToYrMonthIdx(ent.sheet_col_idx) : null) ||
        (ym && ymToYrMonthIdx.get(ym)) ||
        colToYrMonthIdx(ent.sheet_col_idx);
      if (!loc) continue;
      const resolvedColIdx =
        loc.colIdx !== undefined
          ? loc.colIdx
          : loc.yr === 1
            ? 6 + loc.idx
            : loc.yr === 2
              ? 21 + loc.idx
              : 36 + loc.idx;
      const rowUuid = oi?.id || ent.outgoing_item_id || null;
      const primaryKey = isPinned ? rowNumber : rowUuid;
      if (primaryKey === null || primaryKey === undefined) continue;
      ensureMaps(primaryKey);
      if (rowUuid && rowUuid !== primaryKey) {
        contractorLockedMap[rowUuid] = contractorLockedMap[primaryKey];
        contractorBlocksMap[rowUuid] = contractorBlocksMap[primaryKey];
      }

      const rawDesc = String(ent.description || "").trim();
      const st = String(ent.status || "").trim();
      const appId = ent.external_app_id ?? ent.app_id ?? "";
      const netAmt = Number(ent.amount) || 0;
      const recDate = ent.received_date ?? ent.rec_date ?? "";
      const payDate = ent.payment_date ?? ent.pay_date ?? "";
      const vatSetting = String(oi?.vat_applicable || "").trim();
      const isItemVat = vatSetting.toLowerCase() === "yes";
      const isActualOrPaid =
        !isPlaceholderExpense(appId, rawDesc, st) ||
        st.toLowerCase() === "paid" ||
        st.toLowerCase().includes("part-paid (paid)");
      if (isActualOrPaid) {
        contractorLockedMap[primaryKey][loc.yr][loc.idx] = true;
      }

      contractorBlocksMap[primaryKey][loc.yr][loc.idx].push({
        appId,
        contractorEntryUuid: ent.id || null,
        amount: netAmt,
        status: st,
        recDate,
        payDate,
        description: normalizeMakingUpCosText(rawDesc),
        vat: isItemVat ? "Yes" : "No",
        ...(isPinned ? { colLetter: colToLetter(resolvedColIdx), sheetRow: rowNumber } : { periodYm: ym }),
      });

      if (isNotesMode) {
        const ceTranchesRaw = ent.id && Array.isArray(relInputsBundle?.paymentTranches)
          ? relInputsBundle.paymentTranches.filter(
              (t) => t && t.domain === "ap_contractor_entry" && t.contractor_entry_id === ent.id
            )
          : [];
        const ceTranches = ceTranchesRaw.length >= 2
          ? [...ceTranchesRaw].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
          : null;
        const emitConTx_ = (txNetAmt, txPayDate, txStatus, trIdx = null) => {
          const vatAmt = isItemVat ? Math.round(txNetAmt * effVatRate * 100) / 100 : 0;
          const grossAmt = Math.round((txNetAmt + vatAmt) * 100) / 100;
          const suffix = trIdx !== null ? ` (part ${trIdx + 1})` : "";
          if (isPinned) {
            const normTx = normalizeContractorCashTransaction({
              rowNumber,
              contractorName,
              rawDesc: `${rawDesc}${suffix}`,
              appId,
            });
            contractorTransactions.push({
              appId,
              contractorEntryUuid: ent.id || null,
              contractorKey: normTx.contractorKey,
              isPlaceholder: normTx.isPlaceholder,
              vendor: normTx.vendor,
              itemDesc: normTx.itemDesc,
              rawDesc: normTx.rawDesc,
              contractorName,
              netAmount: txNetAmt,
              vatAmount: vatAmt,
              grossAmount: grossAmt,
              amount: -Math.abs(grossAmt),
              vatSetting: isItemVat ? "Yes" : "No",
              status: txStatus,
              recDate,
              payDate: txPayDate,
              rowNumber,
            });
          } else {
            contractorTransactions.push({
              appId,
              contractorEntryUuid: ent.id || null,
              vendor: contractorName,
              itemDesc: `${rawDesc || "Contractor entry"}${suffix}`,
              rawDesc: `${rawDesc}${suffix}`,
              contractorName,
              netAmount: txNetAmt,
              vatAmount: vatAmt,
              grossAmount: grossAmt,
              amount: -Math.abs(grossAmt),
              vatSetting: isItemVat ? "Yes" : "No",
              status: txStatus,
              recDate,
              payDate: txPayDate,
              rowNumber: null,
              outgoingItemUuid: rowUuid,
              periodYm: ym,
            });
          }
        };
        if (ceTranches) {
          for (let ti = 0; ti < ceTranches.length; ti++) {
            const tr = ceTranches[ti];
            const tPay = resolveEffectiveTrancheDateYmd(tr) || payDate;
            emitConTx_(Number(tr.amount_net) || 0, tPay, tr.status || st, ti);
          }
        } else {
          emitConTx_(netAmt, payDate, st, null);
        }
      }
    }
  } else if (usedRelationalInputReads && Array.isArray(relInputsBundle?.contractorEntries)) {
    const ymToYrMonthIdx = new Map();
    for (const yr of [1, 2, 3]) {
      (outgoingsMonthYms[yr] || []).forEach((ym, idx) => {
        if (ym) ymToYrMonthIdx.set(ym, { yr, idx });
      });
    }
    const overflowContractorsById = new Map();
    for (const c of contractorsList) {
      if (c.outgoingItemUuid && (c.rowNumber === null || c.rowNumber === undefined)) {
        overflowContractorsById.set(c.outgoingItemUuid, c);
      }
    }
    for (const ent of relInputsBundle.contractorEntries) {
      const c = ent?.outgoing_item_id ? overflowContractorsById.get(ent.outgoing_item_id) : null;
      if (!c) continue;
      const ym = String(ent.period_ym || "").trim();
      const loc = ymToYrMonthIdx.get(ym);
      if (!loc) continue;
      if (!contractorLockedMap[c.outgoingItemUuid]) {
        contractorLockedMap[c.outgoingItemUuid] = {
          1: new Array(12).fill(false),
          2: new Array(12).fill(false),
          3: new Array(12).fill(false),
        };
      }
      if (!contractorBlocksMap[c.outgoingItemUuid]) {
        contractorBlocksMap[c.outgoingItemUuid] = {
          1: Array.from({ length: 12 }, () => []),
          2: Array.from({ length: 12 }, () => []),
          3: Array.from({ length: 12 }, () => []),
        };
      }
      const rawDesc = String(ent.description || "").trim();
      const st = String(ent.status || "").trim();
      const isActualOrPaid = !isPlaceholderExpense(ent.external_app_id ?? ent.app_id, rawDesc, st) || st.toLowerCase() === "paid" || st.toLowerCase().includes("part-paid (paid)");
      if (isActualOrPaid) {
        contractorLockedMap[c.outgoingItemUuid][loc.yr][loc.idx] = true;
      }
      const netAmt = Number(ent.amount) || 0;
      const appId = ent.external_app_id ?? ent.app_id ?? "";
      const recDate = ent.received_date ?? ent.rec_date ?? "";
      const payDate = ent.payment_date ?? ent.pay_date ?? "";
      const isItemVat = String(c.vat || "").toLowerCase() === "yes";
      const vatAmt = isItemVat ? Math.round(netAmt * effVatRate * 100) / 100 : 0;
      const grossAmt = Math.round((netAmt + vatAmt) * 100) / 100;
      contractorBlocksMap[c.outgoingItemUuid][loc.yr][loc.idx].push({
        appId,
        contractorEntryUuid: ent.id || null,
        amount: netAmt,
        status: st,
        recDate,
        payDate,
        description: rawDesc,
        vat: isItemVat ? "Yes" : "No",
        periodYm: ym,
      });
      if (isNotesMode) {
        contractorTransactions.push({
          appId,
          contractorEntryUuid: ent.id || null,
          vendor: c.name,
          itemDesc: rawDesc || "Contractor entry",
          rawDesc,
          contractorName: c.name,
          netAmount: netAmt,
          vatAmount: vatAmt,
          grossAmount: grossAmt,
          amount: -Math.abs(grossAmt),
          vatSetting: isItemVat ? "Yes" : "No",
          status: st,
          recDate,
          payDate,
          rowNumber: null,
          outgoingItemUuid: c.outgoingItemUuid,
          periodYm: ym,
        });
      }
    }
  }

  // Attach lockedCells state to each contractor in contractorsList
  contractorsList.forEach((c) => {
    const key = (c.outgoingItemUuid && contractorLockedMap[c.outgoingItemUuid])
      ? c.outgoingItemUuid
      : c.rowNumber;
    c.lockedCells = contractorLockedMap[key] || {
      1: new Array(12).fill(false),
      2: new Array(12).fill(false),
      3: new Array(12).fill(false),
    };
    c.monthlyBlocks = contractorBlocksMap[key] || {
      1: Array.from({ length: 12 }, () => []),
      2: Array.from({ length: 12 }, () => []),
      3: Array.from({ length: 12 }, () => []),
    };
  });

  // Fetch Recon Sheet bank transactions and CR2 "Month ready" gate
  const reconMonths = {};
  let reconSheetId =
    initialReconSheetId ||
    (reconUrlFromClientKeyInfo ? extractSheetIdFromUrl(reconUrlFromClientKeyInfo) || reconUrlFromClientKeyInfo : null);
  const canUseSqlRecon = Boolean(useRelationalReconReads && sbCtx?.clientId);
  const hasRealReconSheetId = Boolean(reconSheetId && !String(reconSheetId).startsWith("sb-"));

  if (canUseSqlRecon || hasRealReconSheetId) {
    try {
      let reconBundle = preloadedReconBundle;
      if (canUseSqlRecon && !reconBundle) {
        reconBundle = await preloadClientRelationalReconBundle(sbCtx, {
          source: "db",
          periodsAndItemsOnly: forceReconMode !== "grid",
        }).catch(() => null);
      }
      const useSqlReconData = Boolean(canUseSqlRecon && reconBundle);
      const reconTitlesSet = useSqlReconData
        ? new Set(getAvailableReconTabsFromBundle(reconBundle))
        : reconSheetId === initialReconSheetId && preloadedReconTitles
          ? preloadedReconTitles
          : hasRealReconSheetId
            ? await ensureSheets().then((s) => getSheetTitles(s, reconSheetId))
            : new Set();
      const allReconTabTitles = [...(reconTitlesSet || [])].filter((t) => /^\d{4}$/.test(t));

      // Get months across Outgoings headers (Year 1, 2, 3)
      const allOutgoingsMonthHeaders = [
        ...outgoingsHeadersY1,
        ...outgoingsHeadersY2,
        ...outgoingsHeadersY3,
      ].filter(Boolean);

      const targetTabNames = [];
      allOutgoingsMonthHeaders.forEach((h) => {
        const d = parseMonthYear(h);
        if (d) {
          const tabName = `${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}`;
          if (allReconTabTitles.includes(tabName) && !targetTabNames.includes(tabName)) {
            targetTabNames.push(tabName);
          }
        }
      });

      if (targetTabNames.length > 0) {
        let valueRanges = null;
        if (!useSqlReconData && hasRealReconSheetId) {
          const batchRanges = [];
          targetTabNames.forEach((t) => {
            batchRanges.push(`'${t}'!CR2`);
            batchRanges.push(`'${t}'!CD4:CN30`);
            batchRanges.push(`'${t}'!A3:Q200`);
          });

          const sheetsClient = await ensureSheets();
          const reconBatchResp = await withRetry(() =>
            sheetsClient.spreadsheets.values.batchGet({
              spreadsheetId: reconSheetId,
              ranges: batchRanges,
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          valueRanges = reconBatchResp.data.valueRanges || [];
        }

        for (let i = 0; i < targetTabNames.length; i++) {
          const tabName = targetTabNames[i];
          let isReconciled = false;
          let unrecRows = [];
          let bankRows = [];
          if (useSqlReconData && forceReconMode !== "grid") {
            const period = reconBundle?.periodByMonth?.get(tabName) || null;
            const periodItems = [...(reconBundle?.itemsByMonth?.get(tabName) || [])].sort(
              (a, b) => (Number(a?.row_index) || 0) - (Number(b?.row_index) || 0)
            );
            isReconciled = isReconPeriodComplete(period);
            const isQbPeriod = /quickbooks/i.test(String(period?.platform_tag || period?.accounting_platform || ""));
            const formatReconRow_ = (rawArr, r0, colOffset = 0) =>
              rawArr.map((val, cIdx) => {
                if (val === undefined || val === null || val === "") return "";
                if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
                const disp = formatCellForDisplay("recon", tabName, r0, colOffset + cIdx, val);
                return disp !== "" ? disp : val === "" ? "" : String(val);
              });
            for (const it of periodItems) {
              if (!it) continue;
              const r0 = Number(it.row_index) - 1;
              const hasRaw = Array.isArray(it.raw_row) && it.raw_row.length > 0;
              if (it.item_type === "unreconciled" && Number(it.row_index) >= 4) {
                const raw = hasRaw ? [...it.raw_row] : new Array(11).fill("");
                while (raw.length < 11) raw.push("");
                const overlay = (idx, typedVal, isDateCol = false) => {
                  if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
                    raw[idx] = pickTypedOverRawValue({
                      typedVal,
                      rawVal: raw[idx],
                      hasRaw: raw[idx] !== "" && raw[idx] != null,
                      isDateCol,
                    });
                  }
                };
                overlay(0, it.account_name);
                overlay(2, it.txn_date, true);
                overlay(3, it.payee);
                overlay(4, it.particulars);
                if (
                  (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) ||
                  (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) ||
                  !hasRaw
                ) {
                  raw[5] = isQbPeriod
                    ? (Number(it.out_amount) || 0) - (Number(it.in_amount) || 0)
                    : (Number(it.in_amount) || 0) - (Number(it.out_amount) || 0);
                }
                overlay(9, it.category);
                overlay(10, it.vat_applies || (!hasRaw ? "No" : ""));
                unrecRows.push(formatReconRow_(raw.slice(0, 11), r0, 81));
              } else if (it.item_type === "reconciled" && Number(it.row_index) >= 3) {
                const raw = hasRaw ? [...it.raw_row] : new Array(17).fill("");
                while (raw.length < 17) raw.push("");
                const overlay = (idx, typedVal, isDateCol = false) => {
                  if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
                    raw[idx] = pickTypedOverRawValue({
                      typedVal,
                      rawVal: raw[idx],
                      hasRaw: raw[idx] !== "" && raw[idx] != null,
                      isDateCol,
                    });
                  }
                };
                overlay(1, it.txn_date, true);
                overlay(2, it.account_name);
                overlay(3, it.payee);
                overlay(4, it.particulars);
                overlay(6, it.reference);
                if (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) raw[8] = Number(it.out_amount);
                else if (!hasRaw) raw[8] = "";
                if (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) raw[9] = Number(it.in_amount);
                else if (!hasRaw) raw[9] = "";
                overlay(16, it.category);
                bankRows.push(formatReconRow_(raw.slice(0, 17), r0, 0));
              }
            }
          } else if (useSqlReconData) {
            const tabRec = reconstructRelationalReconTabFromBundle(reconBundle, tabName);
            const cr2Val = sliceReconTabValues(tabRec, tabName, {
              startRow0: 1,
              endRow0: 1,
              startCol0: 95,
              endCol0: 95,
              formatted: true,
            })?.[0]?.[0];
            isReconciled = Boolean(cr2Val === true || String(cr2Val || "").trim().toUpperCase() === "TRUE");
            unrecRows = sliceReconTabValues(tabRec, tabName, {
              startRow0: 3,
              endRow0: 29,
              startCol0: 81,
              endCol0: 91,
              formatted: true,
            });
            bankRows = sliceReconTabValues(tabRec, tabName, {
              startRow0: 2,
              endRow0: 199,
              startCol0: 0,
              endCol0: 16,
              formatted: true,
            });
          } else {
            const cr2Val = valueRanges?.[i * 3]?.values?.[0]?.[0];
            isReconciled = Boolean(cr2Val === true || String(cr2Val || "").trim().toUpperCase() === "TRUE");
            unrecRows = valueRanges?.[i * 3 + 1]?.values || [];
            bankRows = valueRanges?.[i * 3 + 2]?.values || [];
          }

          const unreconciledItems = [];
          unrecRows.forEach((r) => {
            const dateVal = r[2]; // CF
            const payee = String(r[3] || "").trim(); // CG
            const desc = String(r[4] || "").trim(); // CH
            const rawAmt = parseFloat(String(r[5] || "0").replace(/[£$€,\s]/g, "")) || 0; // CI
            const amt = Math.abs(rawAmt);
            const cat = String(r[9] || "").trim(); // CK
            const vatApplies = String(r[10] || "").trim().toLowerCase() === "yes"; // CL

            // Credit card purchases are not cash account transactions: exclude them from cashflow
            const isCreditCard = /master\s*card|credit\s*card|visa\s*credit|amex/i.test(`${desc} ${payee}`);
            if (isCreditCard) return;

            if (amt > 0 && cat) {
              const vatAmt = vatApplies ? Math.round(amt * (effVatRate / (1 + effVatRate)) * 100) / 100 : 0;
              const netAmt = Math.round((amt - vatAmt) * 100) / 100;
              unreconciledItems.push({
                d: String(dateVal || ""),
                p: String(dateVal || ""),
                s: payee,
                c: cat,
                r: "UNRECON",
                n: netAmt,
                v: vatAmt,
                g: amt,
                u: true,
              });
            }
          });

          const isDateStr = (val) => {
            if (!val || typeof val !== "string") return false;
            const s = val.trim();
            if (/^\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}$/.test(s)) return true;
            if (/^\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2}$/.test(s)) return true;
            if (/^\d{1,2}[\s\-][A-Za-z]{3,}[\s\-]\d{2,4}$/.test(s)) return true;
            return false;
          };

          const isTypeStr = (val) =>
            /^(expense|payment|bill payment|debit|credit|transfer|check|dd|deb|fpo|fpi|bgc|so|bp|chq|tfr|obp|bacs|fps|card|cash)$/i.test(
              String(val || "").trim()
            );
          const isTaxRate = (val) =>
            /^(\d+(\.\d+)?%|no vat|zero|exempt)/i.test(String(val || "").trim()) ||
            /%/.test(String(val || ""));
          const isAccountStr = (val) =>
            /bank account|business account|revolut|starling|tide|barclays|hsbc|current account/i.test(
              String(val || "").trim()
            );

          const normCatKey = (s) =>
            String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          const knownExpenseCatSet = new Set(
            (expensesList || []).map((e) => normCatKey(e.name)).filter(Boolean)
          );
          const knownCategorySet = new Set(knownExpenseCatSet);
          [
            "debtors",
            "creditors",
            "freelancer",
            "net pay control",
            "dividend paid",
            "bank charges",
            "sales",
            "revenue",
          ].forEach((c) => knownCategorySet.add(c));

          const bankOutgoings = [];
          bankRows.forEach((r) => {
            const c = (idx) => String(r[idx] || "").trim();
            const outAmt = parseFloat(c(8).replace(/[£$€,\s]/g, "")) || 0;
            const inAmt = parseFloat(c(9).replace(/[£$€,\s]/g, "")) || 0;
            const catFormula = c(16);
            const catFormulaNorm = normCatKey(catFormula);

            if (catFormula.toLowerCase() === "outgoings" || knownExpenseCatSet.has(catFormulaNorm)) {
              // Collect non-empty cells across columns 0..7 with their column indices
              const cells = [];
              for (let i = 0; i <= 7; i++) {
                const val = c(i);
                if (val) cells.push({ col: i, val });
              }

              // 1. Identify Date: first cell matching isDateStr
              const dateCell = cells.find((item) => isDateStr(item.val));
              const date = dateCell ? dateCell.val : "";

              // 2. Filter out date, transaction types (Expense, Payment, DD, DEB, etc.), and tax rates
              const remaining = cells.filter((item) => {
                if (item === dateCell) return false;
                if (isDateStr(item.val)) return false;
                if (isTypeStr(item.val)) return false;
                if (isTaxRate(item.val)) return false;
                return true;
              });

              // 3. Identify Category only if it explicitly matches knownCategorySet
              let sheetCategory = "";
              const catIdx = remaining.findIndex((item) =>
                knownCategorySet.has(normCatKey(item.val))
              );
              let catCell = null;
              if (catIdx !== -1) {
                catCell = remaining[catIdx];
                sheetCategory = catCell.val;
              } else if (knownExpenseCatSet.has(catFormulaNorm)) {
                sheetCategory = catFormula;
              }

              // 4. Remaining cells after removing category
              const nonCat = remaining.filter((item) => item !== catCell);

              // 5. Account Name detection (col 2 is Account Name in standard Recon layout)
              let account = "";
              const accIdx = nonCat.findIndex((item) => isAccountStr(item.val));
              let accCell = null;
              if (accIdx !== -1 && nonCat.length > 1) {
                accCell = nonCat[accIdx];
                account = accCell.val;
              }

              // 6. Reference detection (Cols F/G = indices 5/6 in Recon layout, when not claimed as category/account)
              const rawRef5 = c(5);
              const rawRef6 = c(6);
              let ref = "";
              let refCell = null;
              if (rawRef6 && (!catCell || catCell.col !== 6) && !isDateStr(rawRef6)) {
                ref = rawRef6;
                refCell = nonCat.find((item) => item.col === 6) || null;
              } else if (rawRef5 && (!catCell || catCell.col !== 5) && !isDateStr(rawRef5)) {
                ref = rawRef5;
                refCell = nonCat.find((item) => item.col === 5) || null;
              }

              const payloadCells = nonCat.filter((item) => item !== accCell && item !== refCell);

              // 7. Payee and Description (prefer col 3 Payee and col 4 Particulars when present)
              const rawPayee = c(3);
              const rawParticulars = c(4);
              let payee = "";
              let desc = "";
              if (rawPayee && !isDateStr(rawPayee) && !isTypeStr(rawPayee) && (!catCell || catCell.col !== 3)) {
                payee = rawPayee;
                desc = (rawParticulars && (!catCell || catCell.col !== 4)) ? rawParticulars : "";
              } else if (rawParticulars && !isDateStr(rawParticulars) && !isTypeStr(rawParticulars) && (!catCell || catCell.col !== 4)) {
                payee = rawParticulars;
                desc = rawParticulars;
              } else if (payloadCells.length === 1) {
                payee = payloadCells[0].val;
              } else if (payloadCells.length >= 2) {
                payee = payloadCells[0].val;
                desc = payloadCells[1].val;
              }

              const netAmount = outAmt > 0 ? Math.abs(outAmt) : (inAmt > 0 ? -Math.abs(inAmt) : 0);
              if (netAmount !== 0) {
                bankOutgoings.push({
                  d: date,
                  account,
                  payee,
                  desc,
                  ref,
                  sheetCategory,
                  amount: netAmount,
                  isCredit: inAmt > 0 && outAmt === 0,
                });
              }
            }
          });

          reconMonths[tabName] = {
            isReconciled,
            unreconciledItems,
            bankOutgoings,
          };
        }
      }
    } catch (reconErr) {
      console.warn("⚠️ Failed to fetch Recon sheet tabs:", reconErr.message);
    }
  }

  const getFy = (headers, fallback) => {
    if (!headers || headers.length === 0) return fallback;
    const last = headers[headers.length - 1] || headers[0];
    const m = String(last).match(/(\d{2,4})/);
    return m ? `FY${m[1].slice(-2)}` : fallback;
  };
  const fyLabels = {
    1: getFy(outgoingsHeadersY1, "FY26"),
    2: getFy(outgoingsHeadersY2, "FY27"),
    3: getFy(outgoingsHeadersY3, "FY28"),
  };

  const today = new Date();
  let matchedCurrentYear = null;
  let fallbackYear = 1;
  const yearHeaders = {
    1: outgoingsHeadersY1,
    2: outgoingsHeadersY2,
    3: outgoingsHeadersY3,
  };

  // Calculate reconciledMonths across each FY: { 1: [bool x 12], 2: [bool x 12], 3: [bool x 12] }
  const reconciledMonths = {
    1: new Array(12).fill(false),
    2: new Array(12).fill(false),
    3: new Array(12).fill(false),
  };

  [1, 2, 3].forEach((yr) => {
    const hdrs = yearHeaders[yr] || [];
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      const h = hdrs[mIdx];
      if (h) {
        const d = parseMonthYear(h);
        if (d) {
          const tabName = `${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}`;
          if (reconMonths[tabName]) {
            reconciledMonths[yr][mIdx] = Boolean(reconMonths[tabName].isReconciled);
          } else if (Array.isArray(transactionsByMonth[yr]?.[mIdx]) && transactionsByMonth[yr][mIdx].length > 0) {
            reconciledMonths[yr][mIdx] = true;
          }
        }
      }
    }
  });

  for (const y of [1, 2, 3]) {
    const hdrs = yearHeaders[y] || [];
    if (hdrs.length > 0) {
      const first = parseMonthYear(hdrs[0]);
      if (first) {
        const start = new Date(first.getFullYear(), first.getMonth(), 1);
        const end = new Date(first.getFullYear(), first.getMonth() + 12, 0, 23, 59, 59);
        if (today >= start && today <= end) {
          matchedCurrentYear = y;
          break;
        }
        if (today > end) {
          fallbackYear = y;
        }
      }
    }
  }
  const currentOutgoingsYear = matchedCurrentYear ?? fallbackYear;

  // Helper: Parse NBtoFind with 3 Years
  const nbHeadersY1 = (nbtofindRows[0] || []).slice(6, 18).map((h) => String(h || "").trim());
  const nbHeadersY2 = (nbtofindRows[0] || []).slice(21, 33).map((h) => String(h || "").trim());
  const nbHeadersY3 = (nbtofindRows[0] || []).slice(36, 48).map((h) => String(h || "").trim());
  const nbMonthYms = {
    1: nbHeadersY1.map(headerToYm_),
    2: nbHeadersY2.map(headerToYm_),
    3: nbHeadersY3.map(headerToYm_),
  };

  // Row 18: NB to find figure to use (1-indexed Row 18 is 0-indexed index 17)
  const nbTargetRow = nbtofindRows[17] || nbtofindRows.find((r) => String(r[0] || "").toLowerCase().includes("figure to use")) || [];
  const nbY1 = nbTargetRow.length > 0 ? (nbTargetRow.slice(6, 18) || []).map(formatMoneyVal) : [];
  const nbY2 = nbTargetRow.length > 0 ? (nbTargetRow.slice(21, 33) || []).map(formatMoneyVal) : [];
  const nbY3 = nbTargetRow.length > 0 ? (nbTargetRow.slice(36, 48) || []).map(formatMoneyVal) : [];

  // Row 23: NB to find direct costs to use (1-indexed Row 23 is 0-indexed index 22)
  const nbDirectCostsRow = nbtofindRows[22] || nbtofindRows.find((r) => String(r[0] || "").toLowerCase().includes("direct costs to use")) || [];
  const nbDcY1 = nbDirectCostsRow.length > 0 ? (nbDirectCostsRow.slice(6, 18) || []).map(formatMoneyVal) : [];
  const nbDcY2 = nbDirectCostsRow.length > 0 ? (nbDirectCostsRow.slice(21, 33) || []).map(formatMoneyVal) : [];
  const nbDcY3 = nbDirectCostsRow.length > 0 ? (nbDirectCostsRow.slice(36, 48) || []).map(formatMoneyVal) : [];

  const sumNB = (arr) =>
    (arr || []).reduce((acc, v) => acc + parseMoney(v, thousandsSeparator), 0);

  const totalConfirmedRevenue = confirmedJobs.reduce((acc, j) => acc + j.revNum, 0);
  const totalPipelineRevenue = pipelineJobs.reduce((acc, j) => acc + j.revNum, 0);
  const weightedPipelineRevenue = pipelineJobs.reduce((acc, j) => acc + j.weightedRevenue, 0);

  // Extract Outgoings Metadata for Advanced Scenario Planning & Making up CoS matching webappserver.gs (lines 3227-3281)
  const yearBlocks = [
    { start: 6, count: 12 },   // Year 1: Cols G-R (indices 6-17)
    { start: 21, count: 12 },  // Year 2: Cols V-AG (indices 21-32)
    { start: 36, count: 12 },  // Year 3: Cols AK-AV (indices 36-47)
  ];

  const outgoingsMeta = {
    makingUpCosPct: 0,
    salariesDel: [],
    salariesNonDel: [],
    salaryDelRatio: [],
    directCostsAsContractors: [],
    makingUpCosBase: [],
    makingUpCosBaseConf: [],
    makingUpCosHardZero: [],
    profitShareBaseDel: [],
    profitShareBaseNonDel: [],
    profitShareCash: [],
    profitShareReleaseDel: [],
    profitShareReleaseNonDel: [],
    profitShareReleaseTotal: [],
    contractorSource: contractorSource || "Cell Values",
    isNotesMode,
    contractorTransactions,
    makingUpCosVat: "",
    makingUpCosInvTiming: "Curr",
    makingUpCosTiming: "Curr",
    makingUpCosDeliveryPct: 1,
    profitSharePct,
    profitShareSwitch,
    profitSharePayment,
    revenueSpreadMethod: splitMethod,
    mode,
    directCostsMode,
  };

  const makingUpCosPctRaw =
    (outgoingsRows[111]?.[0] !== undefined && outgoingsRows[111]?.[0] !== "" ? outgoingsRows[111][0] : null) ??
    outgoingsRawRows[111]?.[0] ??
    "0%";
  outgoingsMeta.makingUpCosPct = parsePercentDecimal_(makingUpCosPctRaw);
  const hasMakingUpCosCfg = Number(outgoingsMeta.makingUpCosPct) > 0;
  outgoingsMeta.makingUpCosVat = hasMakingUpCosCfg ? "Yes" : "No";
  outgoingsMeta.makingUpCosTiming = hasMakingUpCosCfg ? "Next" : "Curr";

  if (outgoingsRows[110]) {
    if (String(outgoingsRows[110][1] || "").trim()) outgoingsMeta.makingUpCosVat = String(outgoingsRows[110][1]).trim();
    if (String(outgoingsRows[110][2] || "").trim()) outgoingsMeta.makingUpCosInvTiming = String(outgoingsRows[110][2]).trim();
    if (String(outgoingsRows[110][3] || "").trim()) outgoingsMeta.makingUpCosTiming = String(outgoingsRows[110][3]).trim();
    if (String(outgoingsRows[110][4] || "").trim()) {
      const d111 = parsePercentDecimal_(outgoingsRows[110][4]);
      if (Number.isFinite(d111) && d111 >= 0 && d111 <= 1) {
        outgoingsMeta.makingUpCosDeliveryPct = d111;
      }
    }
  }

  const getOutgoingsNum = (rIdx, cIdx) => {
    if (!outgoingsRows[rIdx] && !outgoingsRawRows[rIdx]) return 0;
    const rawVal = outgoingsRawRows[rIdx]?.[cIdx];
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) return rawVal;
    return parseMoney(outgoingsRows[rIdx]?.[cIdx], thousandsSeparator);
  };

  for (let yi = 0; yi < yearBlocks.length; yi++) {
    const blk = yearBlocks[yi];
    const sDel = [], sNonDel = [], sDelRatio = [], dcContr = [], mCos = [], mCosConf = [], mCosHz = [], psDel = [], psNonDel = [];
    const psRelTot = [], psRelDel = [], psRelNonDel = [], psCash = [];
    const prevFyDelSum = yi > 0 ? (outgoingsMeta.profitShareBaseDel[yi - 1] || []).reduce((a, b) => a + b, 0) : 0;
    const prevFyNonDelSum = yi > 0 ? (outgoingsMeta.profitShareBaseNonDel[yi - 1] || []).reduce((a, b) => a + b, 0) : 0;
    const prevFyTot = prevFyDelSum + prevFyNonDelSum;
    for (let j = 0; j < blk.count; j++) {
      const cIdx = blk.start + j;
      const sDelVal = getOutgoingsNum(5, cIdx);
      const sNonDelVal = getOutgoingsNum(6, cIdx);
      sDel.push(sDelVal);
      sNonDel.push(sNonDelVal);
      sDelRatio.push(sDelVal + sNonDelVal > 0 ? sDelVal / (sDelVal + sNonDelVal) : null);
      dcContr.push(getOutgoingsNum(8, cIdx));
      mCos.push(getOutgoingsNum(110, cIdx));
      mCosConf.push(getOutgoingsNum(244, cIdx));
      const indicator = outgoingsRows[111] ? String(outgoingsRows[111][cIdx] || "").toUpperCase().trim() : "";
      mCosHz.push(indicator === "ZERO");
      psDel.push(getOutgoingsNum(234, cIdx));
      psNonDel.push(getOutgoingsNum(235, cIdx));
      const relVal = getOutgoingsNum(237, cIdx);
      psRelTot.push(relVal);
      if (Math.abs(relVal) > 1e-9) {
        const dRatio = Math.abs(prevFyTot) > 1e-9
          ? Math.max(0, Math.min(1, prevFyDelSum / prevFyTot))
          : (sDelVal + sNonDelVal > 0 ? Math.max(0, Math.min(1, sDelVal / (sDelVal + sNonDelVal))) : 1);
        const rDel = relVal * dRatio;
        psRelDel.push(rDel);
        psRelNonDel.push(relVal - rDel);
      } else {
        psRelDel.push(0);
        psRelNonDel.push(0);
      }
      psCash.push(0);
    }
    outgoingsMeta.salariesDel.push(sDel);
    outgoingsMeta.salariesNonDel.push(sNonDel);
    outgoingsMeta.salaryDelRatio.push(sDelRatio);
    outgoingsMeta.directCostsAsContractors.push(dcContr);
    outgoingsMeta.makingUpCosBase.push(mCos);
    outgoingsMeta.makingUpCosBaseConf.push(mCosConf);
    outgoingsMeta.makingUpCosHardZero.push(mCosHz);
    outgoingsMeta.profitShareBaseDel.push(psDel);
    outgoingsMeta.profitShareBaseNonDel.push(psNonDel);
    outgoingsMeta.profitShareReleaseTotal.push(psRelTot);
    outgoingsMeta.profitShareReleaseDel.push(psRelDel);
    outgoingsMeta.profitShareReleaseNonDel.push(psRelNonDel);
    outgoingsMeta.profitShareCash.push(psCash);
  }

  const showExpansionBreakdowns =
    String(preloadedKiCtx?.portalFeatureFlags?.showExpansionBreakdowns || "Yes")
      .trim()
      .toLowerCase() !== "no";

  const enrichStaffJobExtLinks_ = (list, tabTitle) => {
    const byId = extLinksMap?.byJobId || {};
    const byTabRow = extLinksMap?.byTabRow || {};
    return (list || []).map((j) => {
      if (!j || typeof j !== "object") return j;
      const raw = (j.jobUuid && byId[j.jobUuid]) || byTabRow[`${tabTitle}:${j.rowNumber}`] || null;
      if (!raw) return j;
      const fullLinks = copyAllExternalSheetLinks_(raw);
      return fullLinks ? { ...j, _staffExternalSheetLinks: fullLinks } : j;
    });
  };
  const confirmedJobsWithStaffLinks = enrichStaffJobExtLinks_(
    enrichPortalJobsWithRetainerLifecycle(confirmedJobs, relBundle),
    "Confirmed"
  );
  const pipelineJobsWithStaffLinks = enrichStaffJobExtLinks_(
    enrichPortalJobsWithRetainerLifecycle(pipelineJobs, relBundle),
    "Pipeline"
  );
  const existingClientsPrecomputed = Array.from(
    new Set(
      [...confirmedJobsWithStaffLinks, ...pipelineJobsWithStaffLinks]
        .map((j) => String(j?.client || "").trim())
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b));
  const extLinkingEnabledPromise = sbCtx?.clientId
    ? isClientExternalSheetLinkingEnabled({
        clientId: sbCtx.clientId,
        clientName: sbCtx?.clientName || clientName,
        clientSheetId: isGridRetired || sbCtx?.phase9CalcMode === "pure_relational" ? "" : clientSheetId,
        sheets: sheets || null,
      }).catch(() => Boolean(preloadedKiCtx?.externalSheetLinkingEnabled))
    : Promise.resolve(Boolean(preloadedKiCtx?.externalSheetLinkingEnabled));

  const crmSyncMetaPromise =
    sbCtx?.clientId && hasActiveCrmIntegration(crmTool)
      ? Promise.all([
          preloadedKiCtx?.tki
            ? Promise.resolve(preloadedKiCtx.tki)
            : loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null),
          loadClientCrmOverrides(sbCtx.clientId).catch(() => new Map()),
        ])
      : Promise.resolve([null, new Map()]);
  const [[crmTki, crmOverridesMap], extLinkingEnabledPrecomputed] = await Promise.all([
    crmSyncMetaPromise,
    extLinkingEnabledPromise,
  ]);
  const staffCrmOverridesByCode = serializeCrmOverridesForClient(crmOverridesMap, { isPortal: false });
  const portalSalTki =
    crmTki ||
    preloadedKiCtx?.tki ||
    (sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null) : null);
  const rawLiveSalRules = Array.isArray(relInputsBundle?.nbRecord?.salaries_rollups?.salaryIncreaseRules)
    ? relInputsBundle.nbRecord.salaries_rollups.salaryIncreaseRules
    : [];
  const portalSalaryIncreaseRules = rawLiveSalRules.map((r) => {
    if (!r || typeof r !== "object") return r;
    const { sheetRow: _sr, excludedSheetRows: _esr, ...safeRule } = r;
    return safeRule;
  });
  const portalPayrollTaxTable = extractPayrollTaxTable(portalSalTki?.payroll_tax_tables);
  const rawLiveAdjustments = Array.isArray(relInputsBundle?.employeeAdjustments)
    ? relInputsBundle.employeeAdjustments.filter((a) => a && (a.scope || "live") === "live")
    : [];
  const portalTemporaryAdjustments = rawLiveAdjustments.map((adj) => {
    const { sheet_row_num: _srn, ...safeAdj } = adj;
    return safeAdj;
  });
  const portalTemporaryAdjustmentsActiveCount = portalTemporaryAdjustments.filter(
    (a) => a && a.enabled !== false
  ).length;
  const crmFieldLocks = resolveCrmFieldLocksForClient({
    crmTool,
    crmDrives,
    crmFieldMappings: extractCrmFieldMappingsFromTki(crmTki),
    crmRules: crmTki?.automation_config?.crm?.rules || null,
    isJobCosting,
  });
  const crmOverridesByCode = serializeCrmOverridesForClient(crmOverridesMap, { isPortal: true });
  const autoCfg = portalSalTki?.automation_config || {};
  const placeholderDefaults = {
    invoiceLogicMode: String(autoCfg.invoices?.defaultProjectInvoiceDetails || "50-50").trim(),
    retainerInvoiceDay: parseInt(autoCfg.invoices?.defaultRetainerInvoiceDate, 10) || 28,
    defaultDaysToPay: (() => {
      const v = parseInt(autoCfg.invoices?.defaultDaysToPay, 10);
      return !Number.isNaN(v) && v >= 0 && v <= 365 ? v : 30;
    })(),
    expenseLogicMode: String(autoCfg.expenses?.defaultDirectCostDetails || "100 at start").trim(),
    retainerExpenseDay: parseInt(autoCfg.expenses?.defaultRetainerExpenseDate, 10) || 28,
    defaultDirectCostVat: parseDefaultDirectCostVat(
      autoCfg.expenses?.defaultDirectCostVat,
      DEFAULT_DIRECT_COST_VAT
    ),
  };

  const fallbackTki = portalSalTki || preloadedKiCtx?.tki || null;
  if (fallbackTki?.profit_share_payment) {
    outgoingsMeta.profitSharePayment = String(fallbackTki.profit_share_payment).trim();
  }
  if (fallbackTki?.revenue_spread_method) {
    outgoingsMeta.revenueSpreadMethod = String(fallbackTki.revenue_spread_method).trim();
  }
  const fallbackCorpTaxRaw = Number(fallbackTki?.key_info_extra?.corpTaxRate);
  const fallbackTaxMeta = {
    vatRate: Number.isFinite(Number(fallbackTki?.vat_rate)) ? Number(fallbackTki.vat_rate) : effVatRate,
    vatLagMonths: 2,
    vatQuarters: String(fallbackTki?.vat_quarters || preloadedKiCtx?.vatQuarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim(),
    vatPaymentScheme: String(fallbackTki?.vat_payment_scheme || preloadedKiCtx?.vatScheme || "Accrual").trim(),
    taxPaymentMethod: String(fallbackTki?.tax_payment_method || preloadedKiCtx?.taxPaymentMethod || "Standard").trim(),
    corpTaxRate: Number.isFinite(fallbackCorpTaxRaw) && fallbackCorpTaxRaw > 0 && fallbackCorpTaxRaw <= 1 ? fallbackCorpTaxRaw : 0.25,
    corpTaxPaymentMonthOffset: 9,
  };

  const rawCommCfg =
    preloadedRelBundle?.tenantKeyInfo?.key_info_extra?.commissions ??
    preloadedKiCtx?.tki?.key_info_extra?.commissions ??
    fallbackTki?.key_info_extra?.commissions ??
    null;
  const normCommCfg = normalizeClientCommissionsConfig(rawCommCfg);
  const outgoingsCommissionsMeta = {
    enabled: Boolean(rawCommCfg?.enabled),
    pnlRecognitionMode: normCommCfg.pnlRecognitionMode || "job_duration",
    defaultExpenseCategory: normCommCfg.defaultExpenseCategory || "Referral fees",
    deliveryExpenseItemId: normCommCfg.deliveryExpenseItemId || null,
    nonDeliveryExpenseItemId: normCommCfg.nonDeliveryExpenseItemId || null,
    leadSourceOutgoingItemIds: Array.from(
      new Set(
        (normCommCfg.leadSourceRules || [])
          .filter((r) => r && r.enabled !== false && r.payeeType === "contractor" && r.outgoingItemId)
          .map((r) => r.outgoingItemId)
      )
    ),
  };

  const fullWave10Tki = preloadedKiCtx?.tki || portalSalTki || null;
  const fullDcCfg = resolveDirectCostsSettings(fullWave10Tki);
  const fullIsV10 = isWave10DirectCostsV2Active(fullWave10Tki);
  const fullWave10Meta = { isDualDirectCostsV2: fullIsV10, wave10DirectCostsActive: fullIsV10, useDirectContractorCosts: fullDcCfg.useDirectContractorCosts, useDirectPassthroughCosts: fullDcCfg.useDirectPassthroughCosts, jobCostingPct: fullDcCfg.jobCostingPct, revenueOrIncomeMode: String(fullWave10Tki?.revenue_or_income_mode || mode || "Revenue").trim().toLowerCase() === "income" ? "Income" : "Revenue", customisation: { wave10DirectCostsActive: fullIsV10, useDirectContractorCosts: fullDcCfg.useDirectContractorCosts, useDirectPassthroughCosts: fullDcCfg.useDirectPassthroughCosts, jobCostingPct: fullDcCfg.jobCostingPct } };

  const keyDataPayload = /** @type {Record<string, any>} */ ({
    _horizonV: 3,
    _salCashV: 2,
    _scenCommV: 3,
    _cachedAt: new Date().toISOString(),
    showExpansionBreakdowns,
    externalSheetLinkingEnabled: Boolean(extLinkingEnabledPrecomputed),
    _staffClientMode: sbCtx?.clientMode || "sheet",
    _staffExistingClients: existingClientsPrecomputed,
    _staffCrmOverridesByCode: staffCrmOverridesByCode,
    taxMeta: fallbackTaxMeta,
    outgoingsMeta,
    jobs: {
      all: [...confirmedJobsWithStaffLinks, ...pipelineJobsWithStaffLinks],
      confirmed: confirmedJobsWithStaffLinks,
      pipeline: pipelineJobsWithStaffLinks,
      totalRevenue: totalConfirmedRevenue,
      pipelineRevenue: totalPipelineRevenue,
      weightedPipelineRevenue,
      totalJobsCount: allJobs.length,
      confirmedCount: confirmedJobs.length,
      pipelineCount: pipelineJobs.length,
    },
    salaries: {
      staff: salariesList,
      rawRows: salariesRows,
      headers: salariesRows[0] || [],
      monthHeaders: salariesHeadersRow,
      deepDive: salariesDeepDiveRows,
      totalHeadcount,
      deliveryHeadcount,
      nonDeliveryHeadcount,
      totalPayroll,
      averageSalary: totalHeadcount > 0 ? Math.round(totalPayroll / totalHeadcount) : 0,
      salaryIncreaseRules: portalSalaryIncreaseRules,
      temporaryAdjustments: portalTemporaryAdjustments,
      temporaryAdjustmentsActiveCount: portalTemporaryAdjustmentsActiveCount,
      payrollTaxTable: portalPayrollTaxTable,
      payrollTaxTables: portalSalTki?.payroll_tax_tables || null,
    },
    outgoings: {
      headers: {
        1: outgoingsHeadersY1,
        2: outgoingsHeadersY2,
        3: outgoingsHeadersY3,
      },
      monthYms: outgoingsMonthYms,
      fyStartYms: outgoingsFyStartYms,
      currentYear: currentOutgoingsYear,
      fyLabels,
      contractors: contractorsList,
      contractorCategories,
      expenses: expensesList,
      commissionsMeta: outgoingsCommissionsMeta,
      dividends: dividendsList,
      contractorSource: contractorSource || "Cell Values",
      isNotesMode,
      contractorTransactions,
      transactionsByMonth,
      reconMonths,
      reconciledMonths,
      vatCashByMonth,
      vatAccrualByMonth,
    },
    nbtofind: {
      headers: {
        1: nbHeadersY1,
        2: nbHeadersY2,
        3: nbHeadersY3,
      },
      fyLabels: {
        ...(String(nbtofindRows[0]?.[19] || "").trim() ? { 1: String(nbtofindRows[0]?.[19] || "").trim() } : {}),
        ...(String(nbtofindRows[0]?.[34] || "").trim() ? { 2: String(nbtofindRows[0]?.[34] || "").trim() } : {}),
        ...(String(nbtofindRows[0]?.[49] || "").trim() ? { 3: String(nbtofindRows[0]?.[49] || "").trim() } : {}),
      },
      monthYms: nbMonthYms,
      currentYear: currentOutgoingsYear,
      mode,
      directCostsMode,
      isRevenueMode: mode.toLowerCase() === "revenue",
      allocations: {
        1: nbY1,
        2: nbY2,
        3: nbY3,
      },
      monthlyAllocations: currentOutgoingsYear === 2 ? nbY2 : (currentOutgoingsYear === 3 ? nbY3 : nbY1),
      totalTargets: {
        1: sumNB(nbY1),
        2: sumNB(nbY2),
        3: sumNB(nbY3),
      },
      directCosts: {
        1: nbDcY1,
        2: nbDcY2,
        3: nbDcY3,
      },
      monthlyDirectCosts: currentOutgoingsYear === 2 ? nbDcY2 : (currentOutgoingsYear === 3 ? nbDcY3 : nbDcY1),
      totalDirectCosts: {
        1: sumNB(nbDcY1),
        2: sumNB(nbDcY2),
        3: sumNB(nbDcY3),
      },
      directContractorCostsPct: relInputsBundle?.nbRecord?.direct_contractor_costs_pct ?? relInputsBundle?.nbRecord?.field_notes?._directContractorCostsPct ?? "0%",
      directPassthroughCostsPct: relInputsBundle?.nbRecord?.direct_passthrough_costs_pct ?? relInputsBundle?.nbRecord?.field_notes?._directPassthroughCostsPct ?? "0%",
    },
    mode,
    directCostsMode,
    jobsMode: sbCtx?.jobsMode || "grid",
    jobsReadMode: usedRelationalJobReads ? "relational" : "grid",
    inputsMode: sbCtx?.inputsMode || "grid",
    inputsReadMode: usedRelationalInputReads ? "relational" : "grid",
    isJobCosting,
    jobCostingStyle,
    ...fullWave10Meta,
    standardChargeOutRate,
    contractorDayRate,
    commissionsEnabled,
    formOptions: {
      leadSources,
      leadSourceRelevant: resolveLeadSourceRelevant_({ tki: fullWave10Tki || preloadedKiCtx?.tki || null, crmTool, portalFeatureFlags: preloadedKiCtx?.portalFeatureFlags || null }),
      productLines,
      splitEnabled,
      splitMethod,
      isJobCosting,
      jobCostingStyle,
      ...fullWave10Meta,
      standardChargeOutRate,
      contractorDayRate,
      commissionsEnabled,
      placeholderDefaults,
    },
    splitEnabled,
    splitMethod,
    revenueSpreadMethod: String(outgoingsMeta.revenueSpreadMethod || splitMethod || "EvenByMonth").trim(),
    currencySymbol,
    thousandsSeparator,
    vatRate: effVatRate,
    accountingTool,
    crmTool,
    crmDrives,
    crmFieldLocks,
    crmOverridesByCode,
    hasAccountingIntegration,
    invoiceNumberFormatting:
      String((preloadedKiCtx?.tki || portalSalTki)?.automation_config?.invoiceNumberFormatting || "Full").trim() || "Full",
    clientInfo: {
      currencySymbol,
      thousandsSeparator,
      vatRate: effVatRate,
      accountingTool,
      hasAccountingIntegration,
      invoiceNumberFormatting:
        String((preloadedKiCtx?.tki || portalSalTki)?.automation_config?.invoiceNumberFormatting || "Full").trim() || "Full",
      isJobCosting,
      jobCostingStyle,
      ...fullWave10Meta,
      standardChargeOutRate,
      contractorDayRate,
      commissionsEnabled,
      placeholderDefaults,
    },
  });

  const series = await earlySeriesPromise;

  // Also ensure `OutgoingsView` / `ExpensesView` / `NBToFindView` use slim slices when full key-data isn't cached
  const commEnabledForOutgoings =
    preloadedKiCtx?.tki?.key_info_extra?.commissions?.enabled !== false &&
    Boolean(preloadedKiCtx?.tki?.key_info_extra?.commissions?.enabled);
  const rawCommCfgEnabled =
    portalSalTki?.key_info_extra?.commissions?.enabled ??
    preloadedKiCtx?.tki?.key_info_extra?.commissions?.enabled ??
    series?.tenantKeyInfo?.key_info_extra?.commissions?.enabled;
  const shouldLoadCommExpDetails =
    rawCommCfgEnabled !== false &&
    sbCtx?.clientId &&
    (!isOutgoingsOnlyMode || commEnabledForOutgoings);
  const [scenarioCommissions, commissionExpenseDetails] =
    shouldLoadCommExpDetails
      ? await Promise.all([
          !isOutgoingsOnlyMode && pipelineJobs.length > 0
            ? buildPortalScenarioCommissionsModel({
                clientId: sbCtx.clientId,
                clientName: sbCtx.clientName || clientName,
                portalPipelineJobs: pipelineJobs,
                tenantKeyInfo: portalSalTki || preloadedKiCtx?.tki || series?.tenantKeyInfo || null,
                relBundle,
                relInputsBundle,
                series,
                vatRate: effVatRate,
              }).catch(() => null)
            : Promise.resolve(null),
          buildPortalCommissionExpenseBreakdown({
            clientId: sbCtx.clientId,
            clientName: sbCtx.clientName || clientName,
            tenantKeyInfo: portalSalTki || preloadedKiCtx?.tki || series?.tenantKeyInfo || null,
            relBundle,
            relInputsBundle,
            series,
          }).catch(() => null),
        ])
      : [null, null];

  if (scenarioCommissions?.byJob) {
    for (const pj of pipelineJobs) {
      const sum = scenarioCommissions.byJob[String(pj.id)]?.summary;
      if (sum && sum.agreementCount > 0) {
        pj.commissionSummary = sum;
      }
    }
    for (const pj of pipelineJobsWithStaffLinks) {
      const sum = scenarioCommissions.byJob[String(pj.id)]?.summary;
      if (sum && sum.agreementCount > 0) {
        pj.commissionSummary = sum;
      }
    }
  }
  keyDataPayload.scenarioCommissions = scenarioCommissions;
  if (keyDataPayload.outgoings && commissionExpenseDetails) {
    keyDataPayload.outgoings.commissionExpenseDetails = commissionExpenseDetails;
  }

  const finalPayload = series
    ? extendPortalKeyDataFromSeries(series, keyDataPayload, {
        currencySymbol,
        thousandsSeparator,
        isSenior: false,
      })
    : keyDataPayload;

  if (isOutgoingsOnlyMode) {
    const _restrictedStaffNames = Array.from(
      new Set(
        (finalPayload.salaries?.staff || [])
          .map((st) => String(st?.name || "").trim())
          .filter(Boolean)
      )
    );
    const {
      jobs: _omittedJobs,
      salaries: _omittedSal,
      nbtofind: _omittedNb,
      scenarioCommissions: _omittedScenComm,
      _staffExistingClients: _omittedEc,
      ...outgoingsSlice
    } = finalPayload;
    return {
      ...outgoingsSlice,
      _sliceType: "outgoings",
      _restrictedStaffNames,
      jobs: null,
      salaries: null,
      nbtofind: null,
    };
  }

  return finalPayload;
}
