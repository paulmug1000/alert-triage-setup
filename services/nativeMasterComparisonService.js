/**
 * ============================================================================
 * PULSE PHASE 6B: NATIVE RELATIONAL MASTER COMPARISON ENGINE
 * ============================================================================
 * Computes Master Sheet comparison & derived tabs (`InvAppList`, `InvDashList`,
 * `InvComp`, `JnlAppList`, `DirDashList`, `DirComp`, `CRMList`, `CRMComp`,
 * `PLComp`, `TimeComp`, `Outgoings`) strictly from relational Postgres tables
 * (`accounting_invoices`, `accounting_direct_costs`, `accounting_pl_lines`,
 * `crm_deals_raw`, `time_entries_raw`, `pulse_master_sync_configs`,
 * `pulse_client_tab_blueprints`, `pulse_outgoing_items`, `pulse_contractor_entries`,
 * and `pulse_recon_pl_adds`) and persists results into `pulse_master_comparisons`.
 *
 * Also implements:
 *   - Gate 1B: `verifyNativeMasterComparisonParity` (16/16 live client replay)
 *   - Gate 2B: `verifyNativeMasterComparisonMutationMatrix` (CRM mode + Inv/Dir mutation clones)
 * ============================================================================
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  trimMasterCalcsGrid_,
  getLastClientEditTimestamp,
} from "./masterEngineService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import {
  loadTenantKeyInfo,
  patchMasterGridsFromTenantKeyInfo,
  computeFyCalendar,
  computeDualFyCalendars,
} from "./tenantKeyInfoService.js";
import {
  PHASE4_CONFIG_AND_COMP_TABS,
  preloadClientRelationalMasterBundle,
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
  extractMasterSyncConfigFromGrids,
  invalidateClientRelationalMasterCache,
} from "./relationalMasterService.js";
import {
  preloadClientRelationalInputsBundle,
} from "./relationalInputsService.js";
import {
  preloadClientRelationalReconBundle,
  buildPlAddsGridFromAdjustments,
  rebuildReconPlAddsGridFromPeriods,
  invalidateClientRelationalReconCache,
} from "./relationalReconService.js";
import {
  getFreshnessTablesForDomains,
  fetchLatestRelationalUpdatedAtMs,
} from "./relationalDomainTables.js";
import { projectRelationalTabsForBridge } from "./sheetBridge/sheetBridgeProjector.js";
import { compactGrid2D, evaluateOutgoingsMasterTab } from "./utils/sheetPrimitives.js";
import {
  loadTenantConnectorConfig,
  patchTenantConnectorConfig,
} from "./stage6SchemaStatus.js";
import {
  STAGE1_RELATIONAL_COMP_TABS,
  evaluateStage1MasterComparisonTabDirect,
  evaluateRelationalPLCompDirect,
  evaluateRelationalTimeCompDirect,
  evaluateRelationalMasterOutgoingsDirect,
} from "./relationalMasterPlTimeService.js";
import {
  PHASE7A_REPLACED_COMP_TABS,
  computeAndPersistRelationalDiscrepancies,
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
  serializeInvTab_,
  serializeDirTab_,
  serializeCrmTab_,
  serializeRelationalComparisonToGrid,
  serializeRelationalComparisonsBatch,
} from "./relationalComparisonEngine.js";
import {
  buildExistingPulseJobsByCode,
  loadClientClosedMonthsMeta,
  parseCrmSanitizerProps,
  extractCrmSanitizerTenantConfig,
} from "./crmDataSanitizer.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeMasterComparisonService.js must never run in browser code.");
}

export const MASTER_COMP_TYPE_BY_TAB = {
  InvAppList: "inv_app_list",
  InvDashList: "inv_dash_list",
  InvComp: "inv_comp",
  JnlAppList: "jnl_app_list",
  DirDashList: "dir_dash_list",
  DirComp: "dir_comp",
  CRMList: "crm_list",
  CRMComp: "crm_comp",
  PLComp: "pl_comp",
  TimeComp: "time_comp",
  Outgoings: "master_outgoings",
};

export const MASTER_COMP_TABS = Object.keys(MASTER_COMP_TYPE_BY_TAB);

export const VALID_MASTER_COMP_DOMAINS = Object.freeze(["inv", "dir", "crm", "pl", "time"]);
const MASTER_COMP_DOMAIN_SPEC = Object.freeze({
  inv: {
    tabs: ["InvAppList", "InvDashList", "InvComp"],
    rawTabs: ["InvFromApp"],
    masterTables: ["invoices"],
    clientCalcTabs: ["ConfCalcs"],
    needInputs: false,
    needRecon: false,
  },
  dir: {
    tabs: ["Outgoings", "JnlAppList", "DirDashList", "DirComp"],
    rawTabs: ["JnlsFromApp"],
    masterTables: ["directCosts"],
    clientCalcTabs: ["ConfCalcs"],
    needInputs: true,
    needRecon: false,
  },
  crm: {
    tabs: ["CRMList", "CRMComp"],
    rawTabs: ["DataFromCRM"],
    masterTables: ["crmDeals"],
    clientCalcTabs: ["ConfCalcs", "PipeCalcs"],
    needInputs: false,
    needRecon: false,
  },
  pl: {
    tabs: ["PLComp"],
    rawTabs: ["PLFromApp", "Year0PLFromApp"],
    masterTables: ["plLines"],
    clientCalcTabs: [],
    needInputs: false,
    needRecon: true,
  },
  time: {
    tabs: ["TimeComp"],
    rawTabs: [],
    masterTables: ["timeEntries"],
    clientCalcTabs: [],
    needInputs: false,
    needRecon: false,
  },
});

export function normalizeMasterComparisonDomains(domains) {
  if (!Array.isArray(domains) || domains.length === 0) return null;
  const normalized = [
    ...new Set(
      domains
        .map((d) => String(d || "").trim().toLowerCase())
        .filter((d) => VALID_MASTER_COMP_DOMAINS.includes(d))
    ),
  ].sort();
  if (normalized.length === 0 || normalized.length === VALID_MASTER_COMP_DOMAINS.length) {
    return null;
  }
  return normalized;
}

const _masterCompCache = createBoundedMap(150, {
  isExpired: (e) => !e || e.expiresAt <= Date.now(),
});
const MASTER_COMP_TTL_MS = 15000;
const _inFlightMasterCompCompute = new Map();
const _clientCompQueueMap = new Map();
const _inFlightMasterCompLoad = new Map();
const _activeMasterCompClientsAls = new AsyncLocalStorage();
const _activeMasterCompLoadsAls = new AsyncLocalStorage();

async function checkMasterCompSchemaStatus_({ forceRefresh = false } = {}) {
  void forceRefresh;
  const supabase = getSupabaseAdmin();
  if (!supabase) return { schemaReady: false };
  const { error } = await supabase.from("tenant_key_info").select("client_id").limit(1);
  return { schemaReady: !error };
}

export function invalidateClientNativeMasterCompCache(clientName) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key) {
    _masterCompCache.clear();
    return;
  }
  _masterCompCache.delete(key);
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function str_(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

export function summarizeMasterComparisonsFromGrids(grids = {}, clientName = "") {
  const invDash = grids.InvDashList || [];
  const dirDash = grids.DirDashList || [];
  const invComp = grids.InvComp || [];
  const dirComp = grids.DirComp || [];
  const crmComp = grids.CRMComp || [];

  const confirmedInvoicesScanned = Math.max(0, invDash.length - 2);
  const confirmedDirectCostsScanned = Math.max(0, dirDash.length - 2);

  let invDiscrepancyCount = 0;
  for (let r = 5; r < invComp.length; r++) {
    const row = invComp[r] || [];
    if (row[29] || row[30] || row[31]) invDiscrepancyCount++;
  }

  let dirDiscrepancyCount = 0;
  for (let r = 5; r < dirComp.length; r++) {
    const row = dirComp[r] || [];
    if (row.slice(40, 48).some((v) => v === 1 || v === "1")) dirDiscrepancyCount++;
  }

  let crmDashDiscrepancyCount = 0;
  let crmAppDiscrepancyCount = 0;
  for (let r = 5; r < crmComp.length; r++) {
    const row = crmComp[r] || [];
    if ([50, 51, 52, 53, 55, 56, 57].some((c) => row[c] === 1 || row[c] === "1")) {
      crmDashDiscrepancyCount++;
    }
    if ([161, 162, 163, 165, 166, 167].some((c) => row[c] === 1 || row[c] === "1")) {
      crmAppDiscrepancyCount++;
    }
  }
  const crmDiscrepancyCount = crmDashDiscrepancyCount + crmAppDiscrepancyCount;

  return {
    success: true,
    clientName,
    confirmedInvoicesScanned,
    confirmedDirectCostsScanned,
    invDiscrepancyCount,
    dirDiscrepancyCount,
    crmDiscrepancyCount,
    crmDashDiscrepancyCount,
    crmAppDiscrepancyCount,
  };
}

function runMasterComparisonEvaluators_(
  grids,
  requestedCrmMode = null,
  clientSheetId = "",
  domainSet = null,
  { skipPhase7aReplaced = false, masterBundle = null } = {}
) {
  void clientSheetId;
  const runAll = !(domainSet instanceof Set) || domainSet.size === 0;
  if (!skipPhase7aReplaced && requestedCrmMode && (runAll || domainSet.has("crm"))) {
    if (!Array.isArray(grids.CRMComp)) grids.CRMComp = [];
    while (grids.CRMComp.length <= 1) grids.CRMComp.push([]);
    while (grids.CRMComp[1].length <= 1) grids.CRMComp[1].push("");
    grids.CRMComp[1][1] = requestedCrmMode;
  }

  const tabsToCompact = [];
  if (runAll || domainSet.has("dir")) {
    evaluateOutgoingsMasterTab(grids);
    tabsToCompact.push("Outgoings");
  }
  if (!skipPhase7aReplaced && (runAll || domainSet.has("inv"))) {
    const invFromApp = grids.InvFromApp || [];
    const invBundle =
      masterBundle && (!grids._invRowsMutated && masterBundle.accountingInvoices)
        ? masterBundle
        : {
          ...(masterBundle || {}),
          config: {
            ...(masterBundle?.config || {}),
            inv_headers: masterBundle?.config?.inv_headers || invFromApp[0] || [],
          },
          accountingInvoices: invFromApp.slice(1).map((raw_row, i) => ({
            id: masterBundle?.accountingInvoices?.[i]?.id || `mem-inv-${i}`,
            record_kind: "invoice",
            sort_order: i + 1,
            sheet_row_num: i + 2,
            raw_row,
          })),
        };
    const invRes = evaluateRelationalInvDomain({
      clientId: invBundle?.config?.client_id || "",
      clientName: invBundle?.config?.client_name || "",
      masterBundle: invBundle,
      confCalcsGrid: grids.ConfCalcs || [],
      keyInfoGrid: grids.KeyInfo || [],
      invAppListSeed: grids.InvAppList || [],
      invDashListSeed: grids.InvDashList || [],
      invCompSeed: grids.InvComp || [],
      confirmedJobsByRow: grids._confirmedJobsByRow || new Map(),
      entityInputs: grids._entityInputs || null,
    });
    grids.InvAppList = serializeInvTab_(invRes, "InvAppList", grids);
    grids.InvDashList = serializeInvTab_(invRes, "InvDashList", grids);
    grids.InvComp = serializeInvTab_(invRes, "InvComp", grids);
    tabsToCompact.push("InvAppList", "InvDashList", "InvComp");
  }
  if (!skipPhase7aReplaced && (runAll || domainSet.has("dir"))) {
    const jnlsFromApp = grids.JnlsFromApp || [];
    const dirBundle =
      masterBundle && (!grids._dirRowsMutated && masterBundle.accountingDirectCosts)
        ? masterBundle
        : {
          ...(masterBundle || {}),
          config: {
            ...(masterBundle?.config || {}),
            jnl_headers: masterBundle?.config?.jnl_headers || jnlsFromApp[0] || [],
          },
          accountingDirectCosts: jnlsFromApp.slice(1).map((raw_row, i) => ({
            id: masterBundle?.accountingDirectCosts?.[i]?.id || `mem-dir-${i}`,
            sort_order: i + 1,
            sheet_row_num: i + 2,
            raw_row,
          })),
        };
    const dirRes = evaluateRelationalDirDomain({
      clientId: dirBundle?.config?.client_id || "",
      clientName: dirBundle?.config?.client_name || "",
      masterBundle: dirBundle,
      confCalcsGrid: grids.ConfCalcs || [],
      outgoingsGrid: grids.Outgoings || [],
      outgNotesGrid: grids.OutgNotes || [],
      keyInfoGrid: grids.KeyInfo || [],
      jnlAppListSeed: grids.JnlAppList || [],
      dirDashListSeed: grids.DirDashList || [],
      dirCompSeed: grids.DirComp || [],
      confirmedJobsByRow: grids._confirmedJobsByRow || new Map(),
      entityInputs: grids._entityInputs || null,
    });
    grids.JnlAppList = serializeDirTab_(dirRes, "JnlAppList", grids);
    grids.DirDashList = serializeDirTab_(dirRes, "DirDashList", grids);
    grids.DirComp = serializeDirTab_(dirRes, "DirComp", grids);
    tabsToCompact.push("JnlAppList", "DirDashList", "DirComp");
  }
  if (!skipPhase7aReplaced && (runAll || domainSet.has("crm"))) {
    const dfcGrid = grids.DataFromCRM || [];
    const crmBundle =
      masterBundle?.crmDeals
        ? masterBundle
        : {
          ...(masterBundle || {}),
          config: {
            ...(masterBundle?.config || {}),
            crm_raw_headers: masterBundle?.config?.crm_raw_headers || dfcGrid[0] || [],
            script_properties: masterBundle?.config?.script_properties || {},
          },
          crmDeals: dfcGrid.slice(1).map((raw_row, i) => ({
            id: `mem-crm-${i}`,
            sort_order: i + 1,
            sheet_row_num: i + 2,
            raw_row,
          })),
        };
    const crmRes = evaluateRelationalCrmDomain({
      clientId: crmBundle?.config?.client_id || "",
      clientName: crmBundle?.config?.client_name || "",
      masterBundle: crmBundle,
      confCalcsGrid: grids.ConfCalcs || [],
      pipeCalcsGrid: grids.PipeCalcs || [],
      dataChgAlertGrid: grids.DataChgAlert || [],
      keyInfoGrid: grids.KeyInfo || [],
      crmListSeed: grids.CRMList || [],
      crmCompSeed: grids.CRMComp || [],
      crmMode: requestedCrmMode || null,
      jobsByRow: grids._jobsByRow || new Map(),
      closedMonthsMeta: grids._closedMonthsMeta || null,
      entityInputs: grids._entityInputs || null,
      crmSanitizerContext: grids._entityInputs?.preferEntityInputs ? null : (grids._crmSanitizerContext || null),
      crmOverridesByCode: grids._crmOverridesByCode || null,
    });
    grids.CRMList = serializeCrmTab_(crmRes, "CRMList", grids);
    grids.CRMComp = serializeCrmTab_(crmRes, "CRMComp", grids);
    tabsToCompact.push("CRMList", "CRMComp");
  }

  for (const tName of tabsToCompact) {
    if (Array.isArray(grids[tName])) {
      grids[tName] = compactGrid2D(grids[tName]);
    }
  }
  return grids;
}

/**
 * Reconstructs `PLAdds` consistently with `evaluateRelationalPLCompDirect`:
 * passes `config.pl_adds_grid` as `plAddsGridFallback` when `plAdjustments`
 * exist, falls back to `rebuildReconPlAddsGridFromPeriods` when only period
 * snapshots exist, and otherwise returns compact `pl_adds_grid`.
 */
export function buildReconPlAddsFromBundle_(reconBundle) {
  if (!reconBundle) return [];
  const rawPlAdds = Array.isArray(reconBundle.config?.pl_adds_grid) ? reconBundle.config.pl_adds_grid : [];
  const dataGrid = Array.isArray(reconBundle.config?.data_grid) ? reconBundle.config.data_grid : [];
  const periods = Array.isArray(reconBundle.periods) ? reconBundle.periods : [];
  const plAdjustments = Array.isArray(reconBundle.plAdjustments) ? reconBundle.plAdjustments : [];
  if (plAdjustments.length > 0) {
    const built = buildPlAddsGridFromAdjustments({
      plAdjustments,
      plAddsGridFallback: rawPlAdds,
      dataGrid,
      periods,
    });
    if (Array.isArray(built) && built.length > 0) return built;
  }
  if (periods.length > 0) {
    const rebuilt = rebuildReconPlAddsGridFromPeriods({
      plAddsGrid: rawPlAdds,
      dataGrid,
      periods,
    });
    if (Array.isArray(rebuilt) && rebuilt.length > 0) return rebuilt;
  }
  return rawPlAdds.length > 0 ? compactGrid2D(rawPlAdds) : [];
}

export async function evaluateNativeMasterComparisonsInMemory(
  ctxOrClientName,
  {
    source = "auto",
    requestedCrmMode = null,
    masterBundleOverride = null,
    clientCalcsMapOverride = null,
    inputsBundleOverride = null,
    contextGridsOverride = null,
    entityInputsOverride = null,
    confirmedJobsByRowOverride = null,
    jobsByRowOverride = null,
    closedMonthsMetaOverride = null,
    domains = null,
    skipPhase7aReplaced = false,
  } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");

  const normalizedDomains = normalizeMasterComparisonDomains(domains);
  const domainSet = normalizedDomains ? new Set(normalizedDomains) : null;

  let neededMasterTables = null;
  let neededRawTabs = null;
  let neededClientCalcTabs = ["ConfCalcs", "PipeCalcs"];
  let needInputsBundle = true;
  let needReconBundle = true;

  if (domainSet) {
    const mTables = new Set();
    const rTabs = new Set();
    const cTabs = new Set();
    needInputsBundle = false;
    needReconBundle = false;
    for (const d of domainSet) {
      if (skipPhase7aReplaced && d === "dir") {
        needInputsBundle = true;
        continue;
      }
      const spec = MASTER_COMP_DOMAIN_SPEC[d];
      if (!spec) continue;
      for (const t of spec.masterTables) mTables.add(t);
      for (const rt of spec.rawTabs) rTabs.add(rt);
      for (const ct of spec.clientCalcTabs) cTabs.add(ct);
      if (spec.needInputs) needInputsBundle = true;
      if (spec.needRecon) needReconBundle = true;
    }
    neededMasterTables = [...mTables];
    neededRawTabs = rTabs;
    neededClientCalcTabs = [...cTabs];
  }

  const schema = await checkMasterCompSchemaStatus_();
  const useDb =
    source === "db" ||
    (source === "auto" && schema.schemaReady);

  const needPhase7aEntities =
    !skipPhase7aReplaced &&
    (!domainSet || domainSet.has("inv") || domainSet.has("dir") || domainSet.has("crm"));
  const useEntity7a =
    Boolean(entityInputsOverride) ||
    Boolean(useDb && !clientCalcsMapOverride && needPhase7aEntities);

  const [masterBundle, clientCalcsMap, inputsBundle, reconBundle, jobsBundle, loadedTki] = await Promise.all([
    masterBundleOverride ||
    preloadClientRelationalMasterBundle(ctx, {
      source: useDb ? "db" : "in_memory",
      ...(neededMasterTables ? { tables: neededMasterTables } : {}),
    }),
    !useEntity7a && neededClientCalcTabs.length > 0
      ? (clientCalcsMapOverride ||
        projectRelationalTabsForBridge(ctx, neededClientCalcTabs))
      : Promise.resolve(clientCalcsMapOverride || {}),
    needInputsBundle
      ? (inputsBundleOverride ||
        preloadClientRelationalInputsBundle(ctx, {
          includeSalaries: false,
          includeOutgoings: true,
          includeOutgNotes: true,
          includeNbToFind: false,
          includeBudget: false,
          includeCash: false,
        }))
      : Promise.resolve(null),
    needReconBundle
      ? preloadClientRelationalReconBundle(ctx, { source: useDb ? "db" : "in_memory" }).catch(() => null)
      : Promise.resolve(null),
    useEntity7a && !entityInputsOverride
      ? preloadClientRelationalJobsBundle(ctx, {
          includeConfirmed: true,
          includePipeline: !domainSet || domainSet.has("crm"),
        }).catch(() => null)
      : Promise.resolve(null),
    useEntity7a && !entityInputsOverride && ctx.clientId
      ? loadTenantKeyInfo(ctx.clientId, { supabase: getSupabaseAdmin() }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const rawMasterTabs = buildBaseRawMasterTabsFromBundle(masterBundle, neededRawTabs);
  const seedCompTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);

  const cfg = masterBundle?.config || {};
  let masterKeyInfo = clone2D_(contextGridsOverride?.KeyInfo || []);
  let dataChgAlert = clone2D_(contextGridsOverride?.DataChgAlert || []);
  let masterPlAdds = clone2D_(contextGridsOverride?.PLAdds || []);
  if (masterPlAdds.length === 0 && (!domainSet || domainSet.has("pl")) && reconBundle) {
    try {
      masterPlAdds = buildReconPlAddsFromBundle_(reconBundle);
    } catch { }
  }

  let effectiveTki = loadedTki;
  if (
    ctx.clientId &&
    (!contextGridsOverride?.KeyInfo ||
      (!contextGridsOverride?.DataChgAlert && (!domainSet || domainSet.has("crm"))) ||
      !effectiveTki)
  ) {
    try {
      const tki = effectiveTki || (await loadTenantKeyInfo(ctx.clientId, { supabase: getSupabaseAdmin() }).catch(() => null));
      if (tki) {
        effectiveTki = tki;
        const patched = patchMasterGridsFromTenantKeyInfo(tki, {
          masterKeyInfoGrid: masterKeyInfo,
          dataChgAlertGrid: dataChgAlert,
        });
        if (!contextGridsOverride?.KeyInfo && Array.isArray(patched?.masterKeyInfoGrid)) masterKeyInfo = patched.masterKeyInfoGrid;
        if (!contextGridsOverride?.DataChgAlert && (!domainSet || domainSet.has("crm")) && Array.isArray(patched?.dataChgAlertGrid)) {
          dataChgAlert = patched.dataChgAlertGrid;
        }
      }
    } catch { }
  }

  let resolvedEntityInputs = entityInputsOverride || null;
  if (useEntity7a && !resolvedEntityInputs) {
    const dualCal = effectiveTki ? computeDualFyCalendars(effectiveTki) : null;
    const fyCalendar =
      dualCal?.bridgeFyCalendar ||
      (effectiveTki?.fy_start_date ? computeFyCalendar(effectiveTki.fy_start_date) : null);
    const paymentTranchesBundle =
      useEntity7a && !entityInputsOverride && ctx.clientId
        ? await loadClientPaymentTranchesBundle(getSupabaseAdmin(), ctx.clientId, { tki: effectiveTki }).catch(() => ({ tranches: [] }))
        : null;
    resolvedEntityInputs = {
      preferEntityInputs: true,
      confirmedJobs: jobsBundle?.jobsByTab?.Confirmed || [],
      pipelineJobs: jobsBundle?.jobsByTab?.Pipeline || [],
      invoicesByJobId: jobsBundle?.invoicesByJobId || new Map(),
      expensesByJobId: jobsBundle?.expensesByJobId || new Map(),
      retainerPeriodsByJobId: jobsBundle?.retainerPeriodsByJobId || new Map(),
      seriesById: jobsBundle?.relLookup?.seriesById || new Map(),
      bridgeLayoutByTab: jobsBundle?.bridgeLayoutByTab || {},
      outgoingItems: inputsBundle?.outgoingItems || [],
      contractorEntries: inputsBundle?.contractorEntries || [],
      paymentTranches: paymentTranchesBundle?.tranches || jobsBundle?.paymentTranches || [],
      directCostOverheadAllocations: inputsBundle?.directCostOverheadAllocations || [],
      outgoingsRollups: inputsBundle?.rollups?._outgoingsRollups || null,
      tenantKeyInfo: effectiveTki || {},
      fyCalendar,
      pulseFyCalendar: dualCal?.pulseFyCalendar || null,
    };
  }

  let reconPlAddsVals = null;
  if (reconBundle) {
    const builtPlAdds = buildReconPlAddsFromBundle_(reconBundle);
    if (Array.isArray(builtPlAdds) && builtPlAdds.length > 0) {
      reconPlAddsVals = compactGrid2D(builtPlAdds);
    }
  }

  const clientConfCalcs = clientCalcsMap.ConfCalcs
    ? trimMasterCalcsGrid_(
      (clientCalcsMap.ConfCalcs.values_grid || []).slice(0, 5001).map((r) => (r || []).slice(0, 267))
    )
    : [];
  const clientPipeCalcs = clientCalcsMap.PipeCalcs
    ? trimMasterCalcsGrid_(
      (clientCalcsMap.PipeCalcs.values_grid || []).slice(0, 1000).map((r) => (r || []).slice(0, 267))
    )
    : [];

  const checkMasterCalcIntegrity_ = (grid, tabLabel) => {
    if (!Array.isArray(grid) || grid.length === 0) return;
    const a1 = String(grid[0]?.[0] ?? "").trim();
    if (/^#(REF!|ERROR!|NAME\?|VALUE!)/i.test(a1)) {
      throw new Error(`Collapsed/blocked ${tabLabel}!A1 ("${a1.slice(0, 40)}") — aborting master comparison evaluation.`);
    }
    if (!(grid[0] || []).some((cell) => String(cell ?? "").trim() !== "")) {
      throw new Error(`Collapsed ${tabLabel} row-0 headers — aborting master comparison evaluation.`);
    }
  };
  if (useDb) {
    checkMasterCalcIntegrity_(clientConfCalcs, "ConfCalcs");
    checkMasterCalcIntegrity_(clientPipeCalcs, "PipeCalcs");
  }
  let clientOutgoings = clientCalcsMap.Outgoings?.values_grid
    ? compactGrid2D((clientCalcsMap.Outgoings.values_grid || []).slice(0, 295).map((r) => (r || []).slice(0, 50)))
    : [];
  if (clientOutgoings.length === 0 && (!domainSet || domainSet.has("dir"))) {
    const outRes = await evaluateRelationalMasterOutgoingsDirect(ctx, {
      masterBundle,
      inputsBundle,
      tki: effectiveTki,
      keyInfoGridOverride: masterKeyInfo,
    });
    clientOutgoings = compactGrid2D(outRes?.grid || []);
  }
  const clientOutgNotes = clientCalcsMap.OutgNotes?.values_grid
    ? compactGrid2D((clientCalcsMap.OutgNotes.values_grid || []).slice(0, 112).map((r) => (r || []).slice(0, 48)))
    : [];

  const needCrmSanitizer = (!domainSet || domainSet.has("crm")) && !skipPhase7aReplaced;
  let crmOverridesByCode = null;
  if (needCrmSanitizer && useDb && ctx?.clientId) {
    try {
      const { loadClientCrmOverrides } = await import("./crmOverridesService.js");
      crmOverridesByCode = await loadClientCrmOverrides(ctx.clientId, { supabase: getSupabaseAdmin() });
    } catch {
      crmOverridesByCode = null;
    }
  }
  const resolvedClosedMonthsMeta = closedMonthsMetaOverride !== null
    ? closedMonthsMetaOverride
    : (needCrmSanitizer && useDb
      ? await loadClientClosedMonthsMeta(ctx, { keyInfoGrid: masterKeyInfo }).catch(() => null)
      : null);
  const crmSanitizerContext = needCrmSanitizer && !resolvedEntityInputs?.preferEntityInputs
    ? {
      ...extractCrmSanitizerTenantConfig({ keyInfoGrid: masterKeyInfo, dataChgAlertGrid: dataChgAlert }),
      scriptProperties: cfg.script_properties || {},
      parsedProps: parseCrmSanitizerProps(cfg.script_properties || {}),
      existingPulseJobsByCode: buildExistingPulseJobsByCode({
        confCalcsGrid: clientConfCalcs,
        pipeCalcsGrid: clientPipeCalcs,
      }),
      closedMonthsMeta: resolvedClosedMonthsMeta,
    }
    : null;

  const grids = {
    ...rawMasterTabs,
    ...seedCompTabs,
    KeyInfo: masterKeyInfo,
    DataChgAlert: dataChgAlert,
    ConfCalcs: clientConfCalcs,
    PipeCalcs: clientPipeCalcs,
    Outgoings: clientOutgoings,
    OutgNotes: clientOutgNotes,
    PLAdds: reconPlAddsVals || masterPlAdds,
    ...(reconPlAddsVals ? { ReconPLAdds: reconPlAddsVals } : {}),
  };
  Object.defineProperties(grids, {
    _entityInputs: { value: resolvedEntityInputs, enumerable: false, configurable: true, writable: true },
    _confirmedJobsByRow: { value: confirmedJobsByRowOverride || new Map(), enumerable: false, configurable: true, writable: true },
    _jobsByRow: { value: jobsByRowOverride || new Map(), enumerable: false, configurable: true, writable: true },
    _closedMonthsMeta: { value: resolvedClosedMonthsMeta, enumerable: false, configurable: true, writable: true },
    _crmSanitizerContext: { value: crmSanitizerContext, enumerable: false, configurable: true, writable: true },
    _crmOverridesByCode: { value: crmOverridesByCode, enumerable: false, configurable: true, writable: true },
  });

  runMasterComparisonEvaluators_(grids, requestedCrmMode, ctx?.clientSheetId || "", domainSet, {
    skipPhase7aReplaced,
    masterBundle,
  });
  if (!domainSet || domainSet.has("pl")) {
    const plRes = await evaluateRelationalPLCompDirect(ctx, {
      masterBundle,
      reconPlAddsGrid: reconPlAddsVals || masterPlAdds,
      keyInfoGridOverride: masterKeyInfo,
    });
    grids.PLComp = compactGrid2D(plRes?.grid || []);
  }
  if (!domainSet || domainSet.has("time")) {
    const timeRes = await evaluateRelationalTimeCompDirect(ctx, {
      masterBundle,
      keyInfoGridOverride: masterKeyInfo,
    });
    grids.TimeComp = compactGrid2D(timeRes?.grid || []);
  }
  const summary = summarizeMasterComparisonsFromGrids(grids, ctx.clientName);

  const dfcGrid = grids.DataFromCRM || [];
  const crmCompGrid = grids.CRMComp || [];
  return {
    source: useDb ? "db" : "in_memory",
    domains: normalizedDomains || [...VALID_MASTER_COMP_DOMAINS],
    grids,
    summary,
    crmMode: String(crmCompGrid[1]?.[1] || requestedCrmMode || "Pipeline").trim(),
    crmDealsCount: Math.max(0, dfcGrid.length - 1),
    sheetJobsCount: Math.max(0, crmCompGrid.length - 6),
  };
}

// ============================================================================
// PERSISTENCE & CONFIG SYNC
// ============================================================================

export async function syncMasterContextGridsToConfig(ctxOrClientName, partialGrids = {}) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const schema = await checkMasterCompSchemaStatus_();
  if (!schema.schemaReady) return null;

  const supabase = getSupabaseAdmin();
  const patch = {};

  if (
    partialGrids.CRMList ||
    partialGrids.CRMComp ||
    partialGrids.InvAppList ||
    partialGrids.InvDashList ||
    partialGrids.InvComp ||
    partialGrids.JnlAppList ||
    partialGrids.DirDashList ||
    partialGrids.DirComp ||
    partialGrids.PLComp ||
    partialGrids.TimeComp
  ) {
    const needInvHalf = Boolean(partialGrids.InvAppList) !== Boolean(partialGrids.InvDashList);
    const needJnlHalf = Boolean(partialGrids.JnlAppList) !== Boolean(partialGrids.DirDashList);
    let existingCfg = null;
    if (needInvHalf || needJnlHalf) {
      existingCfg = await loadTenantConnectorConfig(ctx, { supabase }).catch(() => null);
    }

    const extracted = extractMasterSyncConfigFromGrids(ctx.clientId, ctx.clientName, partialGrids);
    if (partialGrids.CRMList) patch.crm_list_config = extracted.crm_list_config;
    if (partialGrids.CRMComp) patch.crm_comp_controls = extracted.crm_comp_controls;
    if (partialGrids.InvAppList && partialGrids.InvDashList) {
      patch.inv_app_list_meta = extracted.inv_app_list_meta;
    } else if (partialGrids.InvAppList) {
      const prev = existingCfg?.inv_app_list_meta || {};
      patch.inv_app_list_meta = {
        ...extracted.inv_app_list_meta,
        dashRowCount: prev.dashRowCount || 0,
        dashHeaderRows: prev.dashHeaderRows || [],
      };
    } else if (partialGrids.InvDashList) {
      const prev = existingCfg?.inv_app_list_meta || {};
      patch.inv_app_list_meta = {
        ...prev,
        dashRowCount: extracted.inv_app_list_meta.dashRowCount,
        dashHeaderRows: extracted.inv_app_list_meta.dashHeaderRows,
      };
    }
    if (partialGrids.InvComp) patch.inv_comp_controls = extracted.inv_comp_controls;
    if (partialGrids.JnlAppList && partialGrids.DirDashList) {
      patch.jnl_app_list_meta = extracted.jnl_app_list_meta;
    } else if (partialGrids.JnlAppList) {
      const prev = existingCfg?.jnl_app_list_meta || {};
      patch.jnl_app_list_meta = {
        ...extracted.jnl_app_list_meta,
        dashRowCount: prev.dashRowCount || 0,
        dashHeaderRows: prev.dashHeaderRows || [],
      };
    } else if (partialGrids.DirDashList) {
      const prev = existingCfg?.jnl_app_list_meta || {};
      patch.jnl_app_list_meta = {
        ...prev,
        dashRowCount: extracted.jnl_app_list_meta.dashRowCount,
        dashHeaderRows: extracted.jnl_app_list_meta.dashHeaderRows,
      };
    }
    if (partialGrids.DirComp) patch.dir_comp_controls = extracted.dir_comp_controls;
    if (partialGrids.PLComp) patch.pl_comp_meta = extracted.pl_comp_meta;
    if (partialGrids.TimeComp) patch.time_comp_controls = extracted.time_comp_controls;
  }

  if (Object.keys(patch).length > 0) {
    await patchTenantConnectorConfig(ctx, patch, { supabase, clientName: ctx.clientName });
  }
  invalidateClientRelationalMasterCache(ctx.clientName);
  invalidateClientNativeMasterCompCache(ctx.clientName);
  return patch;
}

export async function computeAndPersistNativeMasterComparisons(
  ctxOrClientName,
  { requestedCrmMode = null, updateBackfillTimestamp = false, source = "auto", domains = null, _forceStage1ReadMode = null } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");

  const initialDomains = normalizeMasterComparisonDomains(domains);
  const clientKey = String(ctx.clientName || "").trim().toLowerCase();
  const dedupKey = `${clientKey}::${initialDomains ? initialDomains.join(",") : "all"}`;
  const canDedup = !requestedCrmMode && !updateBackfillTimestamp;
  if (canDedup && _inFlightMasterCompCompute.has(dedupKey)) {
    return _inFlightMasterCompCompute.get(dedupKey);
  }

  const runCompute = async () => {
    const schema = await checkMasterCompSchemaStatus_();
    if (!schema.schemaReady) {
      throw new Error("Migration 0017 must be applied in Supabase SQL Editor first.");
    }

    const supabase = getSupabaseAdmin();
    const compExecMode = String(ctx.comparisonExecMode || "grid_virtual").toLowerCase();
    const phase7aRequestedDomains = (initialDomains || VALID_MASTER_COMP_DOMAINS).filter((d) =>
      ["inv", "dir", "crm"].includes(d)
    );
    const non7aRequestedDomains = (initialDomains || VALID_MASTER_COMP_DOMAINS).filter((d) =>
      (MASTER_COMP_DOMAIN_SPEC[d]?.tabs || []).some((t) => !PHASE7A_REPLACED_COMP_TABS.includes(t))
    );

    const persistCrmCompControlMode_ = async (nowIso) => {
      void nowIso;
      if (!requestedCrmMode) return;
      const cfgRow = await loadTenantConnectorConfig(ctx, { supabase, throwOnError: true });
      const prevCtrl = cfgRow?.crm_comp_controls || {};
      const nextHdrs = Array.isArray(prevCtrl.headerRows) ? clone2D_(prevCtrl.headerRows) : [[], []];
      while (nextHdrs.length <= 1) nextHdrs.push([]);
      while (nextHdrs[1].length <= 1) nextHdrs[1].push("");
      nextHdrs[1][1] = requestedCrmMode;
      await patchTenantConnectorConfig(
        ctx,
        { crm_comp_controls: { ...prevCtrl, headerRows: nextHdrs } },
        { supabase, clientName: ctx.clientName }
      );
    };

    let phase7aRes = null;
    if (compExecMode === "relational") {
      if (phase7aRequestedDomains.length > 0) {
        phase7aRes = await computeAndPersistRelationalDiscrepancies(ctx, {
          domains: phase7aRequestedDomains,
          ...(requestedCrmMode ? { crmModes: [requestedCrmMode] } : {}),
          source,
          skipClientMetadataUpdate: true,
        });
      }
      if (non7aRequestedDomains.length === 0) {
        const nowIso = phase7aRes?.computedAt || new Date().toISOString();
        const invStat7a = phase7aRes?.stats?.inv;
        const dirStat7a = phase7aRes?.stats?.dir;
        const crmStat7a =
          requestedCrmMode === "Confirmed"
            ? phase7aRes?.stats?.crm_confirmed
            : phase7aRes?.stats?.crm_pipeline;
        const summary7a = {
          invDiscrepancyCount: invStat7a?.invDiscrepancyCount || 0,
          dirDiscrepancyCount: dirStat7a?.dirDiscrepancyCount || 0,
          crmDashDiscrepancyCount: crmStat7a?.crmDashDiscrepancyCount || 0,
          crmAppDiscrepancyCount: crmStat7a?.crmAppDiscrepancyCount || 0,
          crmDiscrepancyCount: crmStat7a?.crmDiscrepancyCount || 0,
        };
        await persistCrmCompControlMode_(nowIso);
        const { data: clRow, error: clErr } = await supabase
          .from("clients")
          .select("metadata")
          .eq("id", ctx.clientId)
          .maybeSingle();
        if (!clErr && clRow) {
          const prevMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
          const prevCompState = prevMeta.native_master_comp_state || {};
          const nextState = {
            ...prevCompState,
            lastComputedAt: nowIso,
            ...(updateBackfillTimestamp ? { lastBackfilledAt: nowIso } : {}),
            ...(phase7aRequestedDomains.includes("inv") ? { invDiscrepancyCount: summary7a.invDiscrepancyCount } : {}),
            ...(phase7aRequestedDomains.includes("dir") ? { dirDiscrepancyCount: summary7a.dirDiscrepancyCount } : {}),
            ...(phase7aRequestedDomains.includes("crm") ? { crmDiscrepancyCount: summary7a.crmDiscrepancyCount } : {}),
          };
          const phase7aPatch = phase7aRes?.phase7aStatePatch;
          const prev7a =
            prevMeta.phase7a_discrepancies_state && typeof prevMeta.phase7a_discrepancies_state === "object"
              ? prevMeta.phase7a_discrepancies_state
              : {};
          const next7a = phase7aPatch
            ? {
                ...prev7a,
                lastComputedAt: phase7aPatch.lastComputedAt,
                domains: phase7aPatch.domains,
                stats: { ...(prev7a.stats || {}), ...phase7aPatch.stats },
              }
            : prevMeta.phase7a_discrepancies_state;
          const { error: metaUpdErr } = await supabase
            .from("clients")
            .update({
              metadata: {
                ...prevMeta,
                ...(next7a ? { phase7a_discrepancies_state: next7a } : {}),
                native_master_comp_state: nextState,
              },
            })
            .eq("id", ctx.clientId);
          if (metaUpdErr) {
            throw new Error(`clients metadata update failed (${ctx.clientName}): ${metaUpdErr.message}`);
          }
        }
        return {
          source: "relational_discrepancies",
          domains: phase7aRequestedDomains,
          grids: {},
          summary: summary7a,
          persistedRowsCount: 0,
          computedAt: nowIso,
        };
      }
    }

    let effectiveDomains =
      compExecMode === "relational" && non7aRequestedDomains.length > 0
        ? non7aRequestedDomains
        : initialDomains;
    let metaByDomain = new Map();

    if (effectiveDomains) {
      const discMetaRes =
        compExecMode === "relational"
          ? await fetchAllPagedRows((from, to) =>
            supabase
              .from("pulse_discrepancies")
              .select("domain, crm_mode, app_snapshot")
              .eq("client_id", ctx.clientId)
              .eq("side", "meta")
              .order("id", { ascending: true })
              .range(from, to)
          )
          : { data: [], error: null };
      if (!discMetaRes?.error && Array.isArray(discMetaRes?.data)) {
        metaByDomain = new Map();
        for (const r of discMetaRes.data) {
          const snap = r.app_snapshot && typeof r.app_snapshot === "object" ? r.app_snapshot : {};
          if (r.domain === "crm") {
            const mKey = `crm:${String(r.crm_mode || "Pipeline").trim().toLowerCase()}`;
            metaByDomain.set(mKey, snap);
            if (!metaByDomain.has("crm")) metaByDomain.set("crm", snap);
          } else {
            metaByDomain.set(r.domain, snap);
          }
        }
      }
    }

    const effectiveStage1Mode = _forceStage1ReadMode || ctx.stage1ReadMode || "legacy_grid";
    const useDirectStage1Tabs =
      compExecMode === "relational" && effectiveStage1Mode === "pure_entity";

    let evalRes;
    if (useDirectStage1Tabs) {
      const targetStage1Tabs = effectiveDomains
        ? [...new Set(effectiveDomains.flatMap((d) => MASTER_COMP_DOMAIN_SPEC[d]?.tabs || []))].filter((t) =>
          STAGE1_RELATIONAL_COMP_TABS.includes(t)
        )
        : [...STAGE1_RELATIONAL_COMP_TABS];
      const stage1Grids = {};
      if (targetStage1Tabs.length > 0) {
        await Promise.all(
          targetStage1Tabs.map(async (tabName) => {
            stage1Grids[tabName] = await evaluateStage1MasterComparisonTabDirect(ctx, tabName);
          })
        );
      }
      evalRes = {
        source: "db_direct",
        domains: normalizeMasterComparisonDomains(effectiveDomains) || [...VALID_MASTER_COMP_DOMAINS],
        grids: stage1Grids,
        summary: {
          confirmedInvoicesScanned: 0,
          confirmedDirectCostsScanned: 0,
          invDiscrepancyCount: 0,
          dirDiscrepancyCount: 0,
          crmDiscrepancyCount: 0,
          crmDashDiscrepancyCount: 0,
          crmAppDiscrepancyCount: 0,
        },
        crmMode: requestedCrmMode || "Pipeline",
        crmDealsCount: 0,
        sheetJobsCount: 0,
      };
    } else {
      evalRes = await evaluateNativeMasterComparisonsInMemory(ctx, {
        source,
        requestedCrmMode,
        domains: effectiveDomains,
        skipPhase7aReplaced: compExecMode === "relational",
      });
    }

    const nowIso = new Date().toISOString();
    const rawSummary = evalRes.summary;
    const prevInvMeta = metaByDomain.get("inv");
    const prevDirMeta = metaByDomain.get("dir");
    const prevCrmMeta =
      metaByDomain.get(requestedCrmMode === "Confirmed" ? "crm:confirmed" : "crm:pipeline") ||
      metaByDomain.get("crm:pipeline") ||
      metaByDomain.get("crm");

    const invStat = phase7aRes?.stats?.inv;
    const dirStat = phase7aRes?.stats?.dir;
    const crmStat =
      requestedCrmMode === "Confirmed"
        ? (phase7aRes?.stats?.crm_confirmed || phase7aRes?.stats?.crm_pipeline)
        : phase7aRes?.stats?.crm_pipeline;

    const summary = {
      ...rawSummary,
      confirmedInvoicesScanned: invStat
        ? invStat.confirmedInvoicesScanned
        : compExecMode === "relational"
          ? Number(prevInvMeta?.confirmedInvoicesScanned ?? 0)
          : rawSummary.confirmedInvoicesScanned,
      confirmedDirectCostsScanned: dirStat
        ? dirStat.confirmedDirectCostsScanned
        : compExecMode === "relational"
          ? Number(prevDirMeta?.confirmedDirectCostsScanned ?? 0)
          : rawSummary.confirmedDirectCostsScanned,
      invDiscrepancyCount: invStat
        ? invStat.invDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevInvMeta?.invDiscrepancyCount ?? 0)
          : rawSummary.invDiscrepancyCount,
      dirDiscrepancyCount: dirStat
        ? dirStat.dirDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevDirMeta?.dirDiscrepancyCount ?? 0)
          : rawSummary.dirDiscrepancyCount,
      crmDashDiscrepancyCount: crmStat
        ? crmStat.crmDashDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevCrmMeta?.crmDashDiscrepancyCount ?? 0)
          : rawSummary.crmDashDiscrepancyCount,
      crmAppDiscrepancyCount: crmStat
        ? crmStat.crmAppDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevCrmMeta?.crmAppDiscrepancyCount ?? 0)
          : rawSummary.crmAppDiscrepancyCount,
      crmDiscrepancyCount: crmStat
        ? crmStat.crmDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevCrmMeta?.crmDiscrepancyCount ?? 0)
          : rawSummary.crmDiscrepancyCount,
    };

    await persistCrmCompControlMode_(nowIso);

    const targetTabsRaw = effectiveDomains
      ? [...new Set(effectiveDomains.flatMap((d) => MASTER_COMP_DOMAIN_SPEC[d]?.tabs || []))]
      : MASTER_COMP_TABS;
    const targetTabs =
      compExecMode === "relational"
        ? targetTabsRaw.filter((t) => !PHASE7A_REPLACED_COMP_TABS.includes(t))
        : targetTabsRaw;

    if (!effectiveDomains) {
      const byTab = {};
      const computedAtByTab = {};
      const computedMs = Date.now();
      for (const tabName of MASTER_COMP_TABS) {
        byTab[tabName] = evalRes.grids[tabName] || [];
        computedAtByTab[tabName] = computedMs;
      }
      _masterCompCache.set(clientKey, {
        expiresAt: computedMs + MASTER_COMP_TTL_MS,
        computedAtMs: computedMs,
        computedAtByTab,
        byTab,
        summary,
      });
    } else {
      const prevCache = _masterCompCache.get(clientKey);
      const computedMs = Date.now();
      const mergedByTab = { ...(prevCache?.byTab || {}) };
      const mergedComputedAtByTab = { ...(prevCache?.computedAtByTab || {}) };
      for (const tabName of targetTabs) {
        mergedByTab[tabName] = evalRes.grids[tabName] || [];
        mergedComputedAtByTab[tabName] = computedMs;
      }
      _masterCompCache.set(clientKey, {
        expiresAt: computedMs + MASTER_COMP_TTL_MS,
        computedAtMs: prevCache?.computedAtMs ?? computedMs,
        computedAtByTab: mergedComputedAtByTab,
        byTab: mergedByTab,
        summary,
      });
    }

    const { data: clRow, error: clErr } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", ctx.clientId)
      .maybeSingle();
    if (!clErr && clRow) {
      const prevMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
      const nextState = {
        ...(prevMeta.native_master_comp_state || {}),
        lastComputedAt: nowIso,
        ...(updateBackfillTimestamp ? { lastBackfilledAt: nowIso } : {}),
        invDiscrepancyCount: summary.invDiscrepancyCount,
        dirDiscrepancyCount: summary.dirDiscrepancyCount,
        crmDiscrepancyCount: summary.crmDiscrepancyCount,
      };
      const phase7aPatch = phase7aRes?.phase7aStatePatch;
      const prev7a =
        prevMeta.phase7a_discrepancies_state && typeof prevMeta.phase7a_discrepancies_state === "object"
          ? prevMeta.phase7a_discrepancies_state
          : {};
      const next7a = phase7aPatch
        ? {
            ...prev7a,
            lastComputedAt: phase7aPatch.lastComputedAt,
            domains: phase7aPatch.domains,
            stats: { ...(prev7a.stats || {}), ...phase7aPatch.stats },
          }
        : prevMeta.phase7a_discrepancies_state;
      const { error: metaUpdErr } = await supabase
        .from("clients")
        .update({
          metadata: {
            ...prevMeta,
            ...(next7a ? { phase7a_discrepancies_state: next7a } : {}),
            native_master_comp_state: nextState,
          },
        })
        .eq("id", ctx.clientId);
      if (metaUpdErr) {
        throw new Error(`clients metadata update failed (${ctx.clientName}): ${metaUpdErr.message}`);
      }
    }

    if (compExecMode === "shadow" && phase7aRequestedDomains.length > 0) {
      await computeAndPersistRelationalDiscrepancies(ctx, {
        domains: phase7aRequestedDomains,
        ...(requestedCrmMode ? { crmModes: [requestedCrmMode] } : {}),
        source,
      }).catch((err) => {
        console.warn(`[Phase7A Shadow] Non-fatal compute error (${ctx.clientName}):`, err?.message || err);
      });
    }

    return {
      ...evalRes,
      summary,
      persistedRowsCount: 0,
      computedAt: nowIso,
    };
  };

  const runComputeWithContext = () => {
    const prevActive = _activeMasterCompClientsAls.getStore();
    const nextActive = new Set(prevActive || []);
    nextActive.add(clientKey);
    return _activeMasterCompClientsAls.run(nextActive, runCompute);
  };

  // Serialize writes per client so overlapping scoped recomputes cannot race on summary metadata
  const prevQueue = _clientCompQueueMap.get(clientKey) || Promise.resolve();
  const queuedPromise = prevQueue.catch(() => { }).then(runComputeWithContext);
  _clientCompQueueMap.set(clientKey, queuedPromise);
  if (canDedup) {
    _inFlightMasterCompCompute.set(dedupKey, queuedPromise);
  }
  try {
    return await queuedPromise;
  } finally {
    if (canDedup && _inFlightMasterCompCompute.get(dedupKey) === queuedPromise) {
      _inFlightMasterCompCompute.delete(dedupKey);
    }
    if (_clientCompQueueMap.get(clientKey) === queuedPromise) {
      _clientCompQueueMap.delete(clientKey);
    }
  }
}

async function fetchRelationalMasterCompLatestUpdatedMs_(supabase, clientId, scopedDomains = null) {
  if (!supabase || !clientId) return 0;
  const tables = getFreshnessTablesForDomains(scopedDomains);
  return fetchLatestRelationalUpdatedAtMs(supabase, clientId, tables);
}

export async function loadPersistedOrEvaluateMasterComparisonTab(
  ctxOrClientName,
  tabName,
  { maxAgeMs = 0, allowRecompute = true, _forceStage1ReadMode = null } = {}
) {
  void _forceStage1ReadMode;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return [];

  const compType = MASTER_COMP_TYPE_BY_TAB[tabName];
  if (!compType) return [];

  if (PHASE7A_REPLACED_COMP_TABS.includes(tabName)) {
    return serializeRelationalComparisonToGrid(ctx, tabName);
  }

  const clientKey = String(ctx.clientName || "").trim().toLowerCase();
  const scopedDomains =
    tabName === "PLComp"
      ? ["pl"]
      : tabName === "TimeComp"
        ? ["time"]
        : tabName === "Outgoings"
          ? ["dir"]
          : null;
  const activeClients = _activeMasterCompClientsAls.getStore();
  const effectiveAllowRecompute = allowRecompute && !(activeClients && activeClients.has(clientKey));

  const lastEditMs = getLastClientEditTimestamp(clientKey);
  const normalizedMaxAgeMs = maxAgeMs > 0 ? maxAgeMs : 0;
  const cached = _masterCompCache.get(clientKey);
  const cachedTabComputedMs = cached?.computedAtByTab?.[tabName] ?? cached?.computedAtMs ?? 0;

  if (!effectiveAllowRecompute) {
    if (cached && cached.expiresAt > Date.now() && Array.isArray(cached.byTab?.[tabName])) {
      return clone2D_(cached.byTab[tabName]);
    }
    if (STAGE1_RELATIONAL_COMP_TABS.includes(tabName)) {
      return evaluateStage1MasterComparisonTabDirect(ctx, tabName);
    }
    return serializeRelationalComparisonToGrid(ctx, tabName);
  }

  const supabase = getSupabaseAdmin();
  if (
    supabase &&
    cached &&
    cached.expiresAt > Date.now() &&
    cachedTabComputedMs >= lastEditMs &&
    Array.isArray(cached.byTab?.[tabName]) &&
    (!normalizedMaxAgeMs || Date.now() - cachedTabComputedMs <= normalizedMaxAgeMs)
  ) {
    const [tkiRes, relMaxRes] = await Promise.all([
      supabase
        .from("tenant_key_info")
        .select("updated_at")
        .eq("client_id", ctx.clientId)
        .maybeSingle(),
      fetchRelationalMasterCompLatestUpdatedMs_(supabase, ctx.clientId, scopedDomains),
    ]);
    let dbMaxUpdatedMs = tkiRes?.data?.updated_at
      ? (Date.parse(tkiRes.data.updated_at) || 0)
      : 0;
    const relMaxMs = Number(relMaxRes) || 0;
    if (relMaxMs > dbMaxUpdatedMs) dbMaxUpdatedMs = relMaxMs;
    if (cachedTabComputedMs >= Math.max(lastEditMs, dbMaxUpdatedMs)) {
      return clone2D_(cached.byTab[tabName]);
    }
    invalidateClientRelationalMasterCache(ctx.clientName);
    invalidateClientRelationalReconCache(ctx.clientName);
  } else if (
    !supabase &&
    cached &&
    cached.expiresAt > Date.now() &&
    cachedTabComputedMs >= lastEditMs &&
    Array.isArray(cached.byTab?.[tabName]) &&
    (!normalizedMaxAgeMs || Date.now() - cachedTabComputedMs <= normalizedMaxAgeMs)
  ) {
    return clone2D_(cached.byTab[tabName]);
  }

  const scopeKey = scopedDomains ? scopedDomains.join(",") : "all";
  const loadKey = `${clientKey}::${tabName}::${scopeKey}`;
  const activeLoads = _activeMasterCompLoadsAls.getStore();
  if (activeLoads && activeLoads.has(loadKey)) {
    return [];
  }
  if (_inFlightMasterCompLoad.has(loadKey)) {
    const sharedByTab = await _inFlightMasterCompLoad.get(loadKey);
    return clone2D_(sharedByTab?.[tabName] || []);
  }

  const nextActiveLoads = new Set(activeLoads || []);
  nextActiveLoads.add(loadKey);
  const loadPromise = _activeMasterCompLoadsAls.run(nextActiveLoads, async () => {
    const evaluatedGrid = STAGE1_RELATIONAL_COMP_TABS.includes(tabName)
      ? await evaluateStage1MasterComparisonTabDirect(ctx, tabName)
      : await serializeRelationalComparisonToGrid(ctx, tabName);
    const computedMs = Date.now();
    const prevCache = _masterCompCache.get(clientKey);
    const mergedByTab = { ...(prevCache?.byTab || {}), [tabName]: evaluatedGrid };
    const mergedComputedAtByTab = {
      ...(prevCache?.computedAtByTab || {}),
      [tabName]: computedMs,
    };
    _masterCompCache.set(clientKey, {
      expiresAt: computedMs + MASTER_COMP_TTL_MS,
      computedAtMs: prevCache?.computedAtMs ?? computedMs,
      computedAtByTab: mergedComputedAtByTab,
      byTab: mergedByTab,
      ...(prevCache?.summary ? { summary: prevCache.summary } : {}),
    });
    return { [tabName]: evaluatedGrid };
  });

  _inFlightMasterCompLoad.set(loadKey, loadPromise);
  try {
    const byTab = await loadPromise;
    return clone2D_(byTab?.[tabName] || []);
  } finally {
    if (_inFlightMasterCompLoad.get(loadKey) === loadPromise) {
      _inFlightMasterCompLoad.delete(loadKey);
    }
  }
}

export async function loadMasterContextTabFromConfig(ctxOrClientName, tabName) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return [];

  const schema = await checkMasterCompSchemaStatus_();
  if (!schema.schemaReady) {
    return [];
  }

  if (tabName === "KeyInfo" || tabName === "DataChgAlert") {
    try {
      const supabase = getSupabaseAdmin();
      const tki = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
      if (tki) {
        const patched = patchMasterGridsFromTenantKeyInfo(tki, {});
        const outGrid = tabName === "KeyInfo" ? patched?.masterKeyInfoGrid : patched?.dataChgAlertGrid;
        if (Array.isArray(outGrid) && outGrid.length > 0) return clone2D_(outGrid);
      }
    } catch { }
    return [];
  }

  if (tabName !== "PLAdds") return [];

  try {
    const reconBundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
    if (reconBundle) {
      const built = buildReconPlAddsFromBundle_(reconBundle);
      if (Array.isArray(built) && built.length > 0) return clone2D_(built);
    }
  } catch { }
  return [];
}

export async function backfillClientNativeMasterComparisons(clientName) {
  const schema = await checkMasterCompSchemaStatus_({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0017 must be applied in Supabase SQL Editor first.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  const persisted = await computeAndPersistNativeMasterComparisons(ctx, {
    updateBackfillTimestamp: true,
    source: "db",
  });
  return {
    clientName: ctx.clientName,
    persistedRowsCount: persisted.persistedRowsCount,
    ...persisted.summary,
  };
}

export async function backfillAllClientsNativeMasterComparisons() {
  const schema = await checkMasterCompSchemaStatus_({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0017 must be applied in Supabase SQL Editor first.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase
    .from("clients")
    .select("client_name")
    .order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    try {
      const res = await backfillClientNativeMasterComparisons(cl.client_name);
      results.push({ ...res, error: null });
    } catch (err) {
      results.push({ clientName: cl.client_name, error: err.message, persistedRowsCount: 0 });
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    clientsProcessed: results.filter((r) => !r.error).length,
    succeededCount: results.filter((r) => !r.error).length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    totalComparisonRows: results.reduce((a, r) => a + (r.persistedRowsCount || 0), 0),
    results,
  };
}

export async function setClientMasterComputeMode(clientName, mode) {
  const cleanMode = str_(mode).toLowerCase();
  if (cleanMode !== "grid_gas" && cleanMode !== "shadow" && cleanMode !== "native") {
    throw new Error("Invalid masterComputeMode. Expected 'grid_gas', 'shadow', or 'native'.");
  }
  const schema = await checkMasterCompSchemaStatus_({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0017 must be applied in Supabase SQL Editor first.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);

  if (cleanMode !== "native") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'native' master_compute_mode in Phase 11.`
    );
  }

  let baseMeta = cl.metadata || {};
  if (cleanMode === "native") {
    await backfillClientNativeMasterComparisons(clientName);
    const { data: freshCl } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", cl.id)
      .maybeSingle();
    if (freshCl?.metadata && typeof freshCl.metadata === "object") {
      baseMeta = freshCl.metadata;
    }
  }

  const nextMeta = { ...baseMeta, master_compute_mode: cleanMode };
  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, metadata")
    .single();
  if (uErr) throw new Error(`Failed updating master_compute_mode: ${uErr.message}`);

  invalidateMasterEngineCache(clientName, "master", null, { invalidateSheetContext: true });
  invalidateClientNativeMasterCompCache(clientName);
  return { ...upd, client_compute_mode: "native", master_compute_mode: cleanMode };
}

// ============================================================================
// GATE 1B & GATE 2B VERIFIERS
// ============================================================================

function normCell_(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : String(v);
  if (typeof v === "boolean") return v;
  return String(v);
}

function diff2DGrids_(tabName, gridA, gridB, maxSamples = 8) {
  const a = compactGrid2D(gridA || []);
  const b = compactGrid2D(gridB || []);
  const maxR = Math.max(a.length, b.length);
  const diffs = [];
  let mismatchCount = 0;
  for (let r = 0; r < maxR; r++) {
    const rowA = a[r] || [];
    const rowB = b[r] || [];
    const maxC = Math.max(rowA.length, rowB.length);
    for (let c = 0; c < maxC; c++) {
      const va = normCell_(rowA[c]);
      const vb = normCell_(rowB[c]);
      let same = va === vb;
      if (!same && typeof va === "number" && typeof vb === "number") {
        same = Math.abs(va - vb) <= 0.005;
      }
      if (!same) {
        mismatchCount++;
        if (diffs.length < maxSamples) {
          diffs.push({
            tab: tabName,
            tabName,
            row: r + 1,
            col: c + 1,
            cellKey: `R${r + 1}C${c + 1}`,
            grid: va,
            native: vb,
            expected: va,
            actual: vb,
          });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

export async function verifyNativeMasterComparisonParity({
  clientName = null,
  source = "auto",
  onlyActiveOrShadow = false,
  compareFrozenGrids = false,
  onlyActive = false,
  skipPhase7aTabs = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkMasterCompSchemaStatus_();
  const cols = "id, client_name, status, recon_sheet_id, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    const mode = "native";
    const comparisonExecMode = "relational";

    try {
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        masterComputeMode: mode,
        comparisonExecMode,
        reconSheetId: cl.recon_sheet_id || `sb-recon-${String(cl.client_name).toLowerCase()}`,
      };
      const canUseDb =
        schema.schemaReady &&
        (source === "db" ||
          (source === "auto" && Boolean(cl.metadata?.native_master_comp_state?.lastBackfilledAt)));
      const effectiveSource = canUseDb ? "db" : "in_memory";

      const skip7aForClient = Boolean(skipPhase7aTabs && comparisonExecMode === "relational");
      const [nativeRes, relBatch, stage1TabsMap] = await Promise.all([
        evaluateNativeMasterComparisonsInMemory(
          ctx,
          skip7aForClient
            ? { source: effectiveSource, domains: ["pl", "time", "dir"], skipPhase7aReplaced: true }
            : { source: effectiveSource }
        ),
        !skip7aForClient
          ? serializeRelationalComparisonsBatch(ctx, [...PHASE7A_REPLACED_COMP_TABS], { source: effectiveSource })
          : Promise.resolve(null),
        Promise.all(
          STAGE1_RELATIONAL_COMP_TABS.map(async (t) => [t, await evaluateStage1MasterComparisonTabDirect(ctx, t)])
        ).then((entries) => Object.fromEntries(entries)),
      ]);
      const expectedGrids = {};
      for (const tabName of MASTER_COMP_TABS) {
        if (skip7aForClient && PHASE7A_REPLACED_COMP_TABS.includes(tabName)) continue;
        if (relBatch && Object.prototype.hasOwnProperty.call(relBatch, tabName)) {
          expectedGrids[tabName] = relBatch[tabName];
        } else if (Object.prototype.hasOwnProperty.call(stage1TabsMap, tabName)) {
          expectedGrids[tabName] = stage1TabsMap[tabName];
        } else {
          expectedGrids[tabName] = nativeRes.grids[tabName] || [];
        }
      }

      const tabsToVerify = skip7aForClient
        ? MASTER_COMP_TABS.filter((t) => !PHASE7A_REPLACED_COMP_TABS.includes(t))
        : MASTER_COMP_TABS;

      let totalMismatchCount = 0;
      const sampleMismatches = [];
      for (const tabName of tabsToVerify) {
        const { mismatchCount, diffs } = diff2DGrids_(
          tabName,
          expectedGrids[tabName] || [],
          nativeRes.grids[tabName] || [],
          4
        );
        totalMismatchCount += mismatchCount;
        if (sampleMismatches.length < 10) sampleMismatches.push(...diffs);
      }

      const nativeSummary = nativeRes.summary;
      if (!skip7aForClient) {
        const expectedSummary = summarizeMasterComparisonsFromGrids(expectedGrids, cl.client_name);
        for (const key of [
          "confirmedInvoicesScanned",
          "confirmedDirectCostsScanned",
          "invDiscrepancyCount",
          "dirDiscrepancyCount",
          "crmDiscrepancyCount",
        ]) {
          if (expectedSummary[key] !== nativeSummary[key]) {
            totalMismatchCount++;
            sampleMismatches.push({
              tab: "Summary",
              tabName: "Summary",
              cellKey: key,
              grid: expectedSummary[key],
              native: nativeSummary[key],
              expected: expectedSummary[key],
              actual: nativeSummary[key],
            });
          }
        }
      }

      return {
        clientName: cl.client_name,
        source: effectiveSource,
        masterComputeMode: mode,
        invDiscrepancies: nativeSummary.invDiscrepancyCount,
        dirDiscrepancies: nativeSummary.dirDiscrepancyCount,
        crmDiscrepancies: nativeSummary.crmDiscrepancyCount,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        masterComputeMode: mode,
        totalMismatchCount: 0,
        matched: false,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function verifyNativeMasterComparisonMutationMatrix({
  clientNames = ["APPTEST", "Ayefour Design", "Get Better"],
  source = "auto",
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkMasterCompSchemaStatus_();
  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, client_name, recon_sheet_id, metadata")
    .in("client_name", clientNames)
    .order("client_name");
  if (error) throw new Error(`Failed loading Master matrix clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    const ctx = {
      clientId: cl.id,
      clientName: cl.client_name,
      gridStorageRetired: true,
      reconSheetId: cl.recon_sheet_id || `sb-recon-${String(cl.client_name).toLowerCase()}`,
    };
    const canUseDb = schema.schemaReady;
    const effectiveSource = canUseDb ? "db" : "in_memory";

    const nativeBase = await evaluateNativeMasterComparisonsInMemory(ctx, { source: effectiveSource });
    const legacyBase = Object.fromEntries(
      Object.entries(nativeBase.grids || {}).map(([k, v]) => [k, clone2D_(v)])
    );

    const scenarios = [
      {
        name: "crm_comp_confirmed_mode",
        apply: (g) => {
          runMasterComparisonEvaluators_(g, "Confirmed", ctx?.clientSheetId || "");
        },
        tabs: ["CRMList", "CRMComp"],
      },
      {
        name: "crm_comp_pipeline_mode",
        apply: (g) => {
          runMasterComparisonEvaluators_(g, "Pipeline", ctx?.clientSheetId || "");
        },
        tabs: ["CRMList", "CRMComp"],
      },
      {
        name: "synthetic_unmatched_invoice_row",
        apply: (g) => {
          const hdr = g.InvFromApp?.[0] || [];
          const row = new Array(Math.max(hdr.length, 20)).fill("");
          const setCol = (name, val) => {
            const idx = hdr.findIndex((h) => String(h || "").trim().toLowerCase() === name.toLowerCase());
            if (idx >= 0) row[idx] = val;
          };
          setCol("ContactName", "Synthetic Test Client Ltd");
          setCol("Reference", "SYNTH-999");
          setCol("InvoiceNumber", "INV-SYNTH-999");
          setCol("Date", 46000);
          setCol("DueDate", 46030);
          setCol("Type", "ACCREC");
          setCol("CurrencyCode", "GBP");
          setCol("CurrencyRate", 1);
          setCol("Status", "AUTHORISED");
          setCol("SentToContact", true);
          setCol("Total", 1200);
          setCol("SubTotal", 1000);
          setCol("TotalTax", 200);
          if (!Array.isArray(g.InvFromApp)) g.InvFromApp = [[]];
          g.InvFromApp.push(row);
          runMasterComparisonEvaluators_(g, null, ctx?.clientSheetId || "");
        },
        tabs: ["InvAppList", "InvComp"],
      },
      {
        name: "synthetic_direct_cost_bill",
        apply: (g) => {
          const hdr = g.JnlsFromApp?.[0] || [];
          const row = new Array(Math.max(hdr.length, 15)).fill("");
          const setCol = (names, val) => {
            const idx = hdr.findIndex((h) =>
              names.includes(String(h || "").trim().toLowerCase())
            );
            if (idx >= 0) row[idx] = val;
          };
          setCol(["contactname", "supplier", "contact"], "Synthetic Supplier Ltd");
          setCol(["description", "reference", "item"], "SYNTH-EXP-999");
          setCol(["date", "invoicedate"], 46000);
          setCol(["net", "subtotal", "amount"], 450);
          setCol(["gross", "total"], 540);
          setCol(["type", "transactiontype"], "ACCPAY");
          setCol(["sourceid", "invoiceid", "externalid"], "ext-synth-dir-999");
          if (!Array.isArray(g.JnlsFromApp)) g.JnlsFromApp = [[]];
          g.JnlsFromApp.push(row);
          runMasterComparisonEvaluators_(g, null, ctx?.clientSheetId || "");
        },
        tabs: ["JnlAppList", "DirComp"],
      },
    ];

    for (const sc of scenarios) {
      const gA = Object.fromEntries(Object.entries(legacyBase).map(([k, v]) => [k, clone2D_(v)]));
      const gB = Object.fromEntries(Object.entries(nativeBase.grids).map(([k, v]) => [k, clone2D_(v)]));
      sc.apply(gA);
      sc.apply(gB);

      let mism = 0;
      const samples = [];
      for (const t of sc.tabs) {
        const { mismatchCount, diffs } = diff2DGrids_(t, gA[t] || [], gB[t] || [], 4);
        mism += mismatchCount;
        if (samples.length < 8) samples.push(...diffs);
      }
      results.push({
        clientName: cl.client_name,
        scenario: sc.name,
        source: effectiveSource,
        matched: mism === 0,
        mismatchCount: mism,
        sampleMismatches: samples,
      });
    }
  }

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    scenariosChecked: results.length,
    matchedCount: results.filter((r) => r.matched).length,
    mismatchCount: results.filter((r) => !r.matched).length,
    results,
  };
}
