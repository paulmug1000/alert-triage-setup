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
import { getSupabaseAdmin } from "./supabaseClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  trimMasterCalcsGrid_,
  getLastClientEditTimestamp,
  getOrLoadVirtualTabGrid_,
} from "./masterEngineService.js";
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
  reconstructRelationalTabFromBundle,
} from "./relationalInputsService.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
} from "./relationalReconService.js";
import {
  getFreshnessTablesForDomains,
  fetchLatestRelationalUpdatedAtMs,
} from "./relationalDomainTables.js";
import {
  loadNativeClientTabRecordsBatch,
  checkPhase6NativeComputeSchemaStatus,
  backfillClientNativeCalc,
} from "./nativeClientCalcService.js";
import {
  evaluateOutgoingsMasterTab,
  evaluateInvAppList,
  evaluateInvDashList,
  evaluateInvComp,
  evaluateJnlAppList,
  evaluateDirDashList,
  evaluateDirComp,
  evaluateCRMList,
  evaluateCRMComp,
  evaluateKeyInfoAndPLComp,
  evaluateTimeComp,
  compactGrid2D,
} from "./gasRuntime/masterFormulaEngine.js";
import {
  STAGE1_RELATIONAL_COMP_TABS,
  evaluateStage1MasterComparisonTabDirect,
} from "./relationalMasterPlTimeService.js";
import {
  PHASE7A_REPLACED_COMP_TABS,
  computeAndPersistRelationalDiscrepancies,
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
const MASTER_TAB_BY_COMP_TYPE = Object.fromEntries(
  Object.entries(MASTER_COMP_TYPE_BY_TAB).map(([tab, compType]) => [compType, tab])
);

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

const _masterCompCache = new Map();
const MASTER_COMP_TTL_MS = 15000;
const _inFlightMasterCompCompute = new Map();
const _clientCompQueueMap = new Map();
const _inFlightMasterCompLoad = new Map();
const _activeMasterCompClientsAls = new AsyncLocalStorage();
const _activeMasterCompLoadsAls = new AsyncLocalStorage();

function checkMasterCompSchemaStatus_({ forceRefresh = false } = {}) {
  return checkPhase6NativeComputeSchemaStatus({ forceRefresh, includeBlueprints: false });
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
  { skipPhase7aReplaced = false } = {}
) {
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
    evaluateInvAppList(grids);
    evaluateInvDashList(grids);
    evaluateInvComp(grids);
    tabsToCompact.push("InvAppList", "InvDashList", "InvComp");
  }
  if (!skipPhase7aReplaced && (runAll || domainSet.has("dir"))) {
    evaluateJnlAppList(grids);
    evaluateDirDashList(grids);
    evaluateDirComp(grids);
    tabsToCompact.push("JnlAppList", "DirDashList", "DirComp");
  }
  if (!skipPhase7aReplaced && (runAll || domainSet.has("crm"))) {
    evaluateCRMList(grids);
    evaluateCRMComp(grids);
    tabsToCompact.push("CRMList", "CRMComp");
  }
  if (runAll || domainSet.has("pl")) {
    evaluateKeyInfoAndPLComp(grids, { clientSheetId });
    tabsToCompact.push("PLComp");
  }
  if (runAll || domainSet.has("time")) {
    evaluateTimeComp(grids);
    tabsToCompact.push("TimeComp");
  }

  for (const tName of tabsToCompact) {
    if (Array.isArray(grids[tName])) {
      grids[tName] = compactGrid2D(grids[tName]);
    }
  }
  return grids;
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

  const [masterBundle, clientCalcsMap, inputsBundle, reconBundle] = await Promise.all([
    masterBundleOverride ||
    preloadClientRelationalMasterBundle(ctx, {
      source: useDb ? "db" : "in_memory",
      ...(neededMasterTables ? { tables: neededMasterTables } : {}),
    }),
    neededClientCalcTabs.length > 0
      ? (clientCalcsMapOverride ||
        loadNativeClientTabRecordsBatch(ctx, neededClientCalcTabs, {
          source: useDb ? "db" : "in_memory",
          valuesOnly: true,
          includeNotes: false,
        }))
      : Promise.resolve({}),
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
  ]);

  const rawMasterTabs = buildBaseRawMasterTabsFromBundle(masterBundle, neededRawTabs);
  const seedCompTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);

  const cfg = masterBundle?.config || {};
  let masterKeyInfo = clone2D_(contextGridsOverride?.KeyInfo || cfg.master_key_info_grid || []);
  let dataChgAlert = clone2D_(
    contextGridsOverride?.DataChgAlert || (!domainSet || domainSet.has("crm") ? cfg.data_chg_alert_grid : []) || []
  );
  let masterPlAdds = clone2D_(
    contextGridsOverride?.PLAdds || (!domainSet || domainSet.has("pl") ? cfg.master_pl_adds_grid : []) || []
  );

  if (
    !contextGridsOverride?.KeyInfo &&
    ctx.clientId &&
    (ctx.phase9CalcMode === "pure_relational" ||
      masterKeyInfo.length === 0 ||
      (!contextGridsOverride?.DataChgAlert && (!domainSet || domainSet.has("crm")) && dataChgAlert.length === 0))
  ) {
    try {
      const { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(ctx.clientId, { supabase: getSupabaseAdmin() }).catch(() => null);
      if (tki) {
        const patched = patchMasterGridsFromTenantKeyInfo(tki, {
          masterKeyInfoGrid: masterKeyInfo,
          dataChgAlertGrid: dataChgAlert,
        });
        if (Array.isArray(patched?.masterKeyInfoGrid)) masterKeyInfo = patched.masterKeyInfoGrid;
        if (!contextGridsOverride?.DataChgAlert && (!domainSet || domainSet.has("crm")) && Array.isArray(patched?.dataChgAlertGrid)) {
          dataChgAlert = patched.dataChgAlertGrid;
        }
      }
    } catch { }
  }

  if (masterKeyInfo.length === 0 && !useDb && ctx.phase9CalcMode !== "pure_relational") {
    const rec = await getOrLoadVirtualTabGrid_(ctx, "master", "KeyInfo", null, { valuesOnly: true }).catch(() => null);
    masterKeyInfo = clone2D_(rec?.values_grid || []);
  }
  if ((!domainSet || domainSet.has("crm")) && dataChgAlert.length === 0 && !useDb && ctx.phase9CalcMode !== "pure_relational") {
    const rec = await getOrLoadVirtualTabGrid_(ctx, "master", "DataChgAlert", null, { valuesOnly: true }).catch(() => null);
    dataChgAlert = clone2D_(rec?.values_grid || []);
  }
  if ((!domainSet || domainSet.has("pl")) && masterPlAdds.length === 0 && !useDb && ctx.phase9CalcMode !== "pure_relational") {
    const rec = await getOrLoadVirtualTabGrid_(ctx, "master", "PLAdds", null, { valuesOnly: true }).catch(() => null);
    masterPlAdds = clone2D_(rec?.values_grid || []);
  }

  const outRecon = inputsBundle ? reconstructRelationalTabFromBundle(inputsBundle, "Outgoings") : null;
  const outNotesRecon = inputsBundle ? reconstructRelationalTabFromBundle(inputsBundle, "OutgNotes") : null;
  const reconPlAddsRec = reconBundle ? reconstructRelationalReconTabFromBundle(reconBundle, "PLAdds") : null;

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
  const clientOutgoings = outRecon
    ? compactGrid2D((outRecon.valuesGrid || []).slice(0, 295).map((r) => (r || []).slice(0, 50)))
    : [];
  const clientOutgNotes = outNotesRecon
    ? compactGrid2D((outNotesRecon.valuesGrid || []).slice(0, 112).map((r) => (r || []).slice(0, 48)))
    : [];
  const reconPlAddsVals =
    Array.isArray(reconPlAddsRec?.values_grid) && reconPlAddsRec.values_grid.length > 0
      ? compactGrid2D(reconPlAddsRec.values_grid)
      : null;

  const needCrmSanitizer = (!domainSet || domainSet.has("crm")) && !skipPhase7aReplaced;
  const closedMonthsMeta = needCrmSanitizer && useDb
    ? await loadClientClosedMonthsMeta(ctx, { keyInfoGrid: masterKeyInfo }).catch(() => null)
    : null;
  const crmSanitizerContext = needCrmSanitizer
    ? {
      ...extractCrmSanitizerTenantConfig({ keyInfoGrid: masterKeyInfo, dataChgAlertGrid: dataChgAlert }),
      scriptProperties: cfg.script_properties || {},
      parsedProps: parseCrmSanitizerProps(cfg.script_properties || {}),
      existingPulseJobsByCode: buildExistingPulseJobsByCode({
        confCalcsGrid: clientConfCalcs,
        pipeCalcsGrid: clientPipeCalcs,
      }),
      closedMonthsMeta,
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
    ...(crmSanitizerContext ? { _crmSanitizerContext: crmSanitizerContext } : {}),
  };

  runMasterComparisonEvaluators_(grids, requestedCrmMode, ctx?.clientSheetId || "", domainSet, {
    skipPhase7aReplaced,
  });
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
  const patch = { updated_at: new Date().toISOString() };
  if (partialGrids.KeyInfo) patch.master_key_info_grid = compactGrid2D(partialGrids.KeyInfo);
  if (partialGrids.DataChgAlert) patch.data_chg_alert_grid = compactGrid2D(partialGrids.DataChgAlert);
  if (partialGrids.PLAdds) patch.master_pl_adds_grid = compactGrid2D(partialGrids.PLAdds);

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
      const { data: exRow } = await supabase
        .from("pulse_master_sync_configs")
        .select("inv_app_list_meta, jnl_app_list_meta")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      existingCfg = exRow || null;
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

  const { error } = await supabase
    .from("pulse_master_sync_configs")
    .upsert({ client_id: ctx.clientId, client_name: ctx.clientName, ...patch }, { onConflict: "client_id" });
  if (error) {
    throw new Error(`syncMasterContextGridsToConfig failed (${ctx.clientName}): ${error.message}`);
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
      if (!requestedCrmMode) return;
      const { data: cfgRow, error: cfgErr } = await supabase
        .from("pulse_master_sync_configs")
        .select("crm_comp_controls")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      if (cfgErr) {
        throw new Error(`Failed reading pulse_master_sync_configs (${ctx.clientName}): ${cfgErr.message}`);
      }
      const prevCtrl = cfgRow?.crm_comp_controls || {};
      const nextHdrs = Array.isArray(prevCtrl.headerRows) ? clone2D_(prevCtrl.headerRows) : [[], []];
      while (nextHdrs.length <= 1) nextHdrs.push([]);
      while (nextHdrs[1].length <= 1) nextHdrs[1].push("");
      nextHdrs[1][1] = requestedCrmMode;
      const { error: cfgUpdErr } = await supabase
        .from("pulse_master_sync_configs")
        .update({
          crm_comp_controls: { ...prevCtrl, headerRows: nextHdrs },
          updated_at: nowIso,
        })
        .eq("client_id", ctx.clientId);
      if (cfgUpdErr) {
        throw new Error(`Failed updating crm_comp_controls (${ctx.clientName}): ${cfgUpdErr.message}`);
      }
    };

    let phase7aRes = null;
    if (compExecMode === "relational") {
      if (phase7aRequestedDomains.length > 0) {
        phase7aRes = await computeAndPersistRelationalDiscrepancies(ctx, {
          domains: phase7aRequestedDomains,
          ...(requestedCrmMode ? { crmModes: [requestedCrmMode] } : {}),
          source,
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
          const { error: metaUpdErr } = await supabase
            .from("clients")
            .update({
              metadata: {
                ...prevMeta,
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
    let existingByType = new Map();
    let metaByDomain = new Map();

    if (effectiveDomains) {
      const [compExRes, discMetaRes] = await Promise.all([
        supabase
          .from("pulse_master_comparisons")
          .select("comparison_type, discrepancy_count, secondary_discrepancy_count, scanned_count")
          .eq("client_id", ctx.clientId),
        compExecMode === "relational"
          ? supabase
            .from("pulse_discrepancies")
            .select("domain, crm_mode, app_snapshot")
            .eq("client_id", ctx.clientId)
            .eq("side", "meta")
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (!compExRes.error && Array.isArray(compExRes.data)) {
        existingByType = new Map(compExRes.data.map((r) => [r.comparison_type, r]));
      }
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
      if (compExecMode !== "relational" && existingByType.size < MASTER_COMP_TABS.length) {
        // Bootstrap all 11 comparison rows when the client does not yet have a full persisted set
        effectiveDomains = null;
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
    const ranDomain = (d) => !effectiveDomains || effectiveDomains.includes(d);

    const prevInv = existingByType.get("inv_comp");
    const prevDir = existingByType.get("dir_comp");
    const prevCrm = existingByType.get("crm_comp");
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
          ? Number(prevInvMeta?.confirmedInvoicesScanned ?? prevInv?.scanned_count ?? 0)
          : ranDomain("inv")
            ? rawSummary.confirmedInvoicesScanned
            : Number(prevInv?.scanned_count || 0),
      confirmedDirectCostsScanned: dirStat
        ? dirStat.confirmedDirectCostsScanned
        : compExecMode === "relational"
          ? Number(prevDirMeta?.confirmedDirectCostsScanned ?? prevDir?.scanned_count ?? 0)
          : ranDomain("dir")
            ? rawSummary.confirmedDirectCostsScanned
            : Number(prevDir?.scanned_count || 0),
      invDiscrepancyCount: invStat
        ? invStat.invDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevInvMeta?.invDiscrepancyCount ?? prevInv?.discrepancy_count ?? 0)
          : ranDomain("inv")
            ? rawSummary.invDiscrepancyCount
            : Number(prevInv?.discrepancy_count || 0),
      dirDiscrepancyCount: dirStat
        ? dirStat.dirDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevDirMeta?.dirDiscrepancyCount ?? prevDir?.discrepancy_count ?? 0)
          : ranDomain("dir")
            ? rawSummary.dirDiscrepancyCount
            : Number(prevDir?.discrepancy_count || 0),
      crmDashDiscrepancyCount: crmStat
        ? crmStat.crmDashDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevCrmMeta?.crmDashDiscrepancyCount ?? prevCrm?.discrepancy_count ?? 0)
          : ranDomain("crm")
            ? rawSummary.crmDashDiscrepancyCount
            : Number(prevCrm?.discrepancy_count || 0),
      crmAppDiscrepancyCount: crmStat
        ? crmStat.crmAppDiscrepancyCount
        : compExecMode === "relational"
          ? Number(prevCrmMeta?.crmAppDiscrepancyCount ?? prevCrm?.secondary_discrepancy_count ?? 0)
          : ranDomain("crm")
            ? rawSummary.crmAppDiscrepancyCount
            : Number(prevCrm?.secondary_discrepancy_count || 0),
      crmDiscrepancyCount: crmStat
        ? crmStat.crmDiscrepancyCount
        : compExecMode === "relational"
          ? Number(
            prevCrmMeta?.crmDiscrepancyCount ??
            (Number(prevCrm?.discrepancy_count || 0) + Number(prevCrm?.secondary_discrepancy_count || 0))
          )
          : ranDomain("crm")
            ? rawSummary.crmDiscrepancyCount
            : Number(prevCrm?.discrepancy_count || 0) + Number(prevCrm?.secondary_discrepancy_count || 0),
    };

    await persistCrmCompControlMode_(nowIso);

    const targetTabsRaw = effectiveDomains
      ? [...new Set(effectiveDomains.flatMap((d) => MASTER_COMP_DOMAIN_SPEC[d]?.tabs || []))]
      : MASTER_COMP_TABS;
    const targetTabs =
      compExecMode === "relational"
        ? targetTabsRaw.filter((t) => !PHASE7A_REPLACED_COMP_TABS.includes(t))
        : targetTabsRaw;

    const upsertRows = targetTabs.map((tabName) => {
      const compType = MASTER_COMP_TYPE_BY_TAB[tabName];
      const grid = compactGrid2D(evalRes.grids[tabName] || []);
      let discrepancyCount = 0;
      let secondaryDiscrepancyCount = 0;
      let scannedCount = 0;
      let modeLabel = "";

      if (tabName === "InvComp") {
        discrepancyCount = summary.invDiscrepancyCount;
        scannedCount = summary.confirmedInvoicesScanned;
      } else if (tabName === "DirComp") {
        discrepancyCount = summary.dirDiscrepancyCount;
        scannedCount = summary.confirmedDirectCostsScanned;
      } else if (tabName === "CRMComp") {
        discrepancyCount = summary.crmDashDiscrepancyCount;
        secondaryDiscrepancyCount = summary.crmAppDiscrepancyCount;
        scannedCount = evalRes.sheetJobsCount;
        modeLabel = evalRes.crmMode;
      }

      return {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        comparison_type: compType,
        mode_label: modeLabel,
        discrepancy_count: discrepancyCount,
        secondary_discrepancy_count: secondaryDiscrepancyCount,
        scanned_count: scannedCount,
        rows_grid: grid,
        summary_meta: tabName === "InvComp" || tabName === "DirComp" || tabName === "CRMComp" ? summary : {},
        computed_at: nowIso,
        updated_at: nowIso,
      };
    });

    const targetTabSet = new Set(targetTabs);
    const untouchedCompTypes = MASTER_COMP_TABS
      .filter(
        (t) =>
          !targetTabSet.has(t) &&
          (compExecMode !== "relational" || !PHASE7A_REPLACED_COMP_TABS.includes(t))
      )
      .map((t) => MASTER_COMP_TYPE_BY_TAB[t]);

    if (upsertRows.length > 0) {
      const { error: uErr } = await supabase
        .from("pulse_master_comparisons")
        .upsert(upsertRows, { onConflict: "client_id,comparison_type" });
      if (uErr) {
        throw new Error(`pulse_master_comparisons upsert failed (${ctx.clientName}): ${uErr.message}`);
      }
    }

    // Do NOT bump computed_at on untouchedCompTypes — preserve true per-domain freshness.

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
      const { error: metaUpdErr } = await supabase
        .from("clients")
        .update({
          metadata: {
            ...prevMeta,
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
      persistedRowsCount: upsertRows.length,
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
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return [];

  const compType = MASTER_COMP_TYPE_BY_TAB[tabName];
  if (!compType) return [];

  if (
    String(ctx.comparisonExecMode || "grid_virtual").toLowerCase() === "relational" &&
    PHASE7A_REPLACED_COMP_TABS.includes(tabName)
  ) {
    return serializeRelationalComparisonToGrid(ctx, tabName);
  }

  const effectiveStage1Mode = _forceStage1ReadMode || ctx.stage1ReadMode || "legacy_grid";
  if (
    effectiveStage1Mode === "pure_entity" &&
    STAGE1_RELATIONAL_COMP_TABS.includes(tabName) &&
    _forceStage1ReadMode === "pure_entity"
  ) {
    return evaluateStage1MasterComparisonTabDirect(ctx, tabName);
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

  if (!effectiveAllowRecompute) {
    const cachedReadOnly = _masterCompCache.get(clientKey);
    if (cachedReadOnly && cachedReadOnly.expiresAt > Date.now() && Array.isArray(cachedReadOnly.byTab?.[tabName])) {
      return clone2D_(cachedReadOnly.byTab[tabName]);
    }
    const schemaRo = await checkMasterCompSchemaStatus_();
    if (!schemaRo.schemaReady) return [];
    const supabaseRo = getSupabaseAdmin();
    const { data: roRow, error: roErr } = await supabaseRo
      .from("pulse_master_comparisons")
      .select("rows_grid")
      .eq("client_id", ctx.clientId)
      .eq("comparison_type", compType)
      .maybeSingle();
    if (!roErr && Array.isArray(roRow?.rows_grid)) {
      return clone2D_(roRow.rows_grid);
    }
    return [];
  }

  const lastEditMs = getLastClientEditTimestamp(clientKey);
  const cached = _masterCompCache.get(clientKey);
  const cachedTabComputedMs = cached?.computedAtByTab?.[tabName] ?? cached?.computedAtMs ?? 0;
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    cachedTabComputedMs >= lastEditMs &&
    cached.byTab?.[tabName]
  ) {
    return clone2D_(cached.byTab[tabName]);
  }

  const normalizedMaxAgeMs = maxAgeMs > 0 ? maxAgeMs : 0;
  const scopeKey = scopedDomains ? scopedDomains.join(",") : "all";
  const loadKey = `${clientKey}::${scopeKey}::${normalizedMaxAgeMs}`;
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
    const schema = await checkMasterCompSchemaStatus_();
    if (!schema.schemaReady) {
      const prevActive = _activeMasterCompClientsAls.getStore();
      const nextActive = new Set(prevActive || []);
      nextActive.add(clientKey);
      const ev = await _activeMasterCompClientsAls.run(nextActive, () =>
        evaluateNativeMasterComparisonsInMemory(ctx, {
          source: "in_memory",
          ...(scopedDomains ? { domains: scopedDomains } : {}),
        })
      );
      return ev.grids || {};
    }

    const supabase = getSupabaseAdmin();
    const isPureRel = ctx.phase9CalcMode === "pure_relational";
    // Metadata-first staleness check avoids fetching 1+ MB of JSONB across all 11 tabs when stale
    const [metaRes, mSyncRes, rCfgRes, bpOrRelRes] = await Promise.all([
      supabase
        .from("pulse_master_comparisons")
        .select("comparison_type, computed_at")
        .eq("client_id", ctx.clientId),
      supabase
        .from("pulse_master_sync_configs")
        .select("updated_at, baseline_at:sheet_bridge_baseline->>updatedAt, prev_master_at:sheet_bridge_baseline->>prevMasterUpdatedAt")
        .eq("client_id", ctx.clientId)
        .maybeSingle(),
      supabase
        .from("pulse_recon_configs")
        .select("updated_at")
        .eq("client_id", ctx.clientId)
        .maybeSingle(),
      isPureRel
        ? fetchRelationalMasterCompLatestUpdatedMs_(supabase, ctx.clientId, scopedDomains)
        : supabase
          .from("pulse_client_tab_blueprints")
          .select("updated_at")
          .eq("client_id", ctx.clientId)
          .in("tab_name", [
            "Confirmed",
            "Pipeline",
            "Outgoings",
            "OutgNotes",
            "KeyInfo",
            "Performance",
            "Salaries",
            "Budget",
            "NBtoFind",
            "Cash",
            "ConfCalcs",
            "PipeCalcs",
            "Dashboard",
            "Year0Data",
          ]),
    ]);

    const isRelationalComp =
      String(ctx.comparisonExecMode || "grid_virtual").toLowerCase() === "relational";
    const expectedRowsCount = isRelationalComp
      ? MASTER_COMP_TABS.length - PHASE7A_REPLACED_COMP_TABS.length
      : MASTER_COMP_TABS.length;
    const metaRows = metaRes?.data;
    const requestedMeta = Array.isArray(metaRows) ? metaRows.find((r) => r.comparison_type === compType) : null;
    const hasRequestedType = Boolean(requestedMeta);
    if (!metaRes?.error && Array.isArray(metaRows) && metaRows.length >= expectedRowsCount && hasRequestedType) {
      const oldestMs = metaRows.reduce((m, r) => {
        const t = r.computed_at ? Date.parse(r.computed_at) : 0;
        if (!t) return 0;
        return m === 0 || t < m ? t : m;
      }, 0);
      const requestedComputedMs = requestedMeta?.computed_at ? Date.parse(requestedMeta.computed_at) || 0 : oldestMs;
      const newestMs = scopedDomains ? requestedComputedMs : Math.min(oldestMs, requestedComputedMs);

      let effectiveMasterSyncUpdatedMs = 0;
      if (mSyncRes?.data?.updated_at) {
        const syncU = Date.parse(mSyncRes.data.updated_at) || 0;
        const baseU = mSyncRes.data.baseline_at ? (Date.parse(mSyncRes.data.baseline_at) || 0) : 0;
        if (baseU > 0 && syncU === baseU && !mSyncRes.data.prev_master_at) {
          effectiveMasterSyncUpdatedMs = 0;
        } else {
          effectiveMasterSyncUpdatedMs = syncU;
        }
      }

      let dbMaxUpdatedMs = effectiveMasterSyncUpdatedMs;
      if (rCfgRes?.data?.updated_at) {
        const t = Date.parse(rCfgRes.data.updated_at) || 0;
        if (t > dbMaxUpdatedMs) dbMaxUpdatedMs = t;
      }
      if (isPureRel) {
        const relMaxMs = Number(bpOrRelRes) || 0;
        if (relMaxMs > dbMaxUpdatedMs) dbMaxUpdatedMs = relMaxMs;
      } else {
        for (const row of bpOrRelRes?.data || []) {
          const t = row?.updated_at ? Date.parse(row.updated_at) : 0;
          if (t > dbMaxUpdatedMs) dbMaxUpdatedMs = t;
        }
      }
      const effectiveLastEditMs = Math.max(lastEditMs, dbMaxUpdatedMs);
      const staleByClientEdit = effectiveLastEditMs > 0 && newestMs < effectiveLastEditMs;
      const staleByAge = normalizedMaxAgeMs > 0 && Date.now() - newestMs > normalizedMaxAgeMs;
      if (!staleByClientEdit && !staleByAge) {
        if (scopedDomains) {
          const { data: singleRow, error: singleErr } = await supabase
            .from("pulse_master_comparisons")
            .select("comparison_type, rows_grid, computed_at")
            .eq("client_id", ctx.clientId)
            .eq("comparison_type", compType)
            .maybeSingle();
          if (!singleErr && Array.isArray(singleRow?.rows_grid)) {
            const prevCache = _masterCompCache.get(clientKey);
            const mergedByTab = { ...(prevCache?.byTab || {}), [tabName]: singleRow.rows_grid };
            const mergedComputedAtByTab = {
              ...(prevCache?.computedAtByTab || {}),
              [tabName]: requestedComputedMs,
            };
            _masterCompCache.set(clientKey, {
              expiresAt: Date.now() + MASTER_COMP_TTL_MS,
              computedAtMs: prevCache?.computedAtMs ?? requestedComputedMs,
              computedAtByTab: mergedComputedAtByTab,
              byTab: mergedByTab,
              ...(prevCache?.summary ? { summary: prevCache.summary } : {}),
            });
            return { [tabName]: singleRow.rows_grid };
          }
        } else {
          const { data: allRows, error: allErr } = await supabase
            .from("pulse_master_comparisons")
            .select("comparison_type, rows_grid, computed_at")
            .eq("client_id", ctx.clientId);
          if (!allErr && Array.isArray(allRows) && allRows.length > 0) {
            const byTab = {};
            const computedAtByTab = {};
            for (const row of allRows) {
              const mappedTab = MASTER_TAB_BY_COMP_TYPE[row.comparison_type];
              if (mappedTab && Array.isArray(row.rows_grid)) {
                byTab[mappedTab] = row.rows_grid;
                computedAtByTab[mappedTab] = row.computed_at ? (Date.parse(row.computed_at) || newestMs) : newestMs;
              }
            }
            if (Array.isArray(byTab[tabName])) {
              _masterCompCache.set(clientKey, {
                expiresAt: Date.now() + MASTER_COMP_TTL_MS,
                computedAtMs: newestMs,
                computedAtByTab,
                byTab,
              });
              return byTab;
            }
          }
        }
      }
    }

    const persisted = await computeAndPersistNativeMasterComparisons(ctx, {
      source: "db",
      ...(scopedDomains ? { domains: scopedDomains } : {}),
    });
    return persisted.grids || {};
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
    const rec = await getOrLoadVirtualTabGrid_(ctx, "master", tabName, null).catch(() => null);
    return clone2D_(rec?.values_grid || []);
  }

  const colMap = {
    KeyInfo: "master_key_info_grid",
    DataChgAlert: "data_chg_alert_grid",
    PLAdds: "master_pl_adds_grid",
  };
  const col = colMap[tabName];
  if (!col) return [];

  const supabase = getSupabaseAdmin();
  const { data } = await supabase
    .from("pulse_master_sync_configs")
    .select(col)
    .eq("client_id", ctx.clientId)
    .maybeSingle();

  const grid = Array.isArray(data?.[col]) ? data[col] : [];
  if ((tabName === "KeyInfo" || tabName === "DataChgAlert") && (ctx.phase9CalcMode === "pure_relational" || grid.length === 0)) {
    try {
      const { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
      if (tki) {
        const patched = patchMasterGridsFromTenantKeyInfo(
          tki,
          tabName === "KeyInfo" ? { masterKeyInfoGrid: grid } : { dataChgAlertGrid: grid }
        );
        const outGrid = tabName === "KeyInfo" ? patched?.masterKeyInfoGrid : patched?.dataChgAlertGrid;
        if (Array.isArray(outGrid) && outGrid.length > 0) return clone2D_(outGrid);
      }
    } catch { }
  }
  if (grid.length > 0) return clone2D_(grid);

  if (ctx.gridStorageRetired || ctx.masterComputeMode === "native") {
    return [];
  }

  const fallback = await getOrLoadVirtualTabGrid_(ctx, "master", tabName, null).catch(() => null);
  return clone2D_(fallback?.values_grid || []);
}

export async function backfillClientNativeMasterComparisons(clientName) {
  const schema = await checkMasterCompSchemaStatus_({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0017 must be applied in Supabase SQL Editor first.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  if (!ctx.gridStorageRetired) {
    const supabase = getSupabaseAdmin();
    // Ensure client blueprints exist so ConfCalcs & PipeCalcs are present in pulse_client_tab_blueprints
    if (!ctx.metadata?.native_client_calc_state?.lastBackfilledAt) {
      await backfillClientNativeCalc(ctx.clientName);
    }

    const contextTabs = ["KeyInfo", "DataChgAlert", "PLAdds", ...PHASE4_CONFIG_AND_COMP_TABS];
    const { data: mRows, error: mErr } = await supabase
      .from("master_sheet_grids")
      .select("tab_name, values_grid")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "master")
      .in("tab_name", contextTabs);
    if (mErr) throw new Error(`Failed reading Master context grids (${ctx.clientName}): ${mErr.message}`);

    const gridMap = {};
    for (const r of mRows || []) {
      gridMap[r.tab_name] = compactGrid2D(r.values_grid || []);
    }
    if (Object.keys(gridMap).length > 0) {
      await syncMasterContextGridsToConfig(ctx, gridMap);
    }
  }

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
    .select("id, client_name, master_ingestion_mode, grid_storage_retired, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);

  if (cl.grid_storage_retired && cleanMode !== "native") {
    throw new Error(
      `Client "${clientName}" has retired grid storage and cannot be downgraded from 'native' master_compute_mode.`
    );
  }

  if (cleanMode === "native" && cl.master_ingestion_mode !== "relational") {
    throw new Error(
      `Client "${clientName}" must have master_ingestion_mode = 'relational' before enabling native master comparisons.`
    );
  }

  let baseMeta = cl.metadata || {};
  if (cleanMode === "shadow" || cleanMode === "native") {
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
    .update({ master_compute_mode: cleanMode, metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, client_compute_mode, master_compute_mode")
    .single();
  if (uErr) throw new Error(`Failed updating master_compute_mode: ${uErr.message}`);

  invalidateMasterEngineCache(clientName, "master", null, { invalidateSheetContext: true });
  invalidateClientNativeMasterCompCache(clientName);
  return upd;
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

async function evaluateFreshLegacyMasterComparisons_(supabase, ctx) {
  const rawTabs = [
    "KeyInfo",
    "DataChgAlert",
    "InvFromApp",
    "RevFromApp",
    "JnlsFromApp",
    "PLFromApp",
    "Year0PLFromApp",
    "DataFromCRM",
    "DataFromTime",
    "ProjectsFromTime",
    "CRMList",
    "CRMComp",
    "InvAppList",
    "InvDashList",
    "InvComp",
    "JnlAppList",
    "DirDashList",
    "DirComp",
    "PLComp",
    "TimeComp",
    "PLAdds",
  ];
  const [mRes, cRes, rRes] = await Promise.all([
    supabase
      .from("master_sheet_grids")
      .select("tab_name, values_grid")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "master")
      .in("tab_name", rawTabs),
    supabase
      .from("master_sheet_grids")
      .select("tab_name, sheet_role, values_grid")
      .eq("client_name", ctx.clientName)
      .in("sheet_role", ["client", "master"])
      .in("tab_name", [
        "ConfCalcs",
        "PipeCalcs",
        "Outgoings",
        "OutgNotes",
        "Client::ConfCalcs",
        "Client::PipeCalcs",
        "Client::Outgoings",
        "Client::OutgNotes",
      ]),
    supabase
      .from("master_sheet_grids")
      .select("tab_name, values_grid")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "recon")
      .eq("tab_name", "PLAdds")
      .maybeSingle(),
  ]);

  const grids = {};
  for (const r of mRes.data || []) {
    grids[r.tab_name] = clone2D_(r.values_grid || []);
  }
  const pickClient = (t) => {
    const cRows = cRes.data || [];
    const hit =
      cRows.find((x) => x.sheet_role === "client" && x.tab_name === t) ||
      cRows.find((x) => x.sheet_role === "master" && x.tab_name === `Client::${t}`);
    return hit?.values_grid || [];
  };
  grids.ConfCalcs = trimMasterCalcsGrid_(pickClient("ConfCalcs").slice(0, 5001).map((r) => (r || []).slice(0, 267)));
  grids.PipeCalcs = trimMasterCalcsGrid_(pickClient("PipeCalcs").slice(0, 1000).map((r) => (r || []).slice(0, 267)));
  grids.Outgoings = compactGrid2D(pickClient("Outgoings").slice(0, 295).map((r) => (r || []).slice(0, 50)));
  grids.OutgNotes = compactGrid2D(pickClient("OutgNotes").slice(0, 112).map((r) => (r || []).slice(0, 48)));
  if (Array.isArray(rRes.data?.values_grid) && rRes.data.values_grid.length > 0) {
    grids.ReconPLAdds = compactGrid2D(rRes.data.values_grid);
    grids.PLAdds = clone2D_(grids.ReconPLAdds);
  }

  runMasterComparisonEvaluators_(grids, null, ctx?.clientSheetId || "");
  return grids;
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
  const cols = schema.schemaReady
    ? "id, client_name, status, master_compute_mode, comparison_exec_mode, recon_sheet_id, metadata"
    : "id, client_name, status, recon_sheet_id, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  let { data: clients, error } = await query;
  if (error && String(error.message || "").includes("comparison_exec_mode")) {
    let fbQuery = supabase
      .from("clients")
      .select(
        schema.schemaReady
          ? "id, client_name, status, master_compute_mode, recon_sheet_id, metadata"
          : "id, client_name, status, recon_sheet_id, metadata"
      )
      .order("client_name");
    if (clientName) fbQuery = fbQuery.eq("client_name", clientName);
    ({ data: clients, error } = await fbQuery);
  }
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    const mode = cl.master_compute_mode || "grid_gas";
    if (onlyActiveOrShadow && mode !== "native" && mode !== "shadow") return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    const mode = cl.master_compute_mode || "grid_gas";
    const comparisonExecMode = String(cl.comparison_exec_mode || cl.metadata?.comparison_exec_mode || "grid_virtual").toLowerCase();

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
      let legacyGrids = null;
      let nativeRes = null;
      if (mode === "native" && effectiveSource === "db" && !compareFrozenGrids) {
        let compQuery = supabase
          .from("pulse_master_comparisons")
          .select("comparison_type, rows_grid")
          .eq("client_id", ctx.clientId);
        if (skip7aForClient) {
          compQuery = compQuery.in("comparison_type", ["pl_comp", "time_comp", "master_outgoings"]);
        }
        const [{ data: compRows, error: compErr }, freshNative, relBatch] = await Promise.all([
          compQuery,
          evaluateNativeMasterComparisonsInMemory(
            ctx,
            skip7aForClient
              ? { source: "db", domains: ["pl", "time", "dir"], skipPhase7aReplaced: true }
              : { source: "db" }
          ),
          !skip7aForClient && comparisonExecMode === "relational"
            ? serializeRelationalComparisonsBatch(ctx, PHASE7A_REPLACED_COMP_TABS, { source: "db" })
            : Promise.resolve(null),
        ]);
        if (compErr) throw new Error(`Failed loading pulse_master_comparisons: ${compErr.message}`);
        legacyGrids = {};
        for (const [tabName, cType] of Object.entries(MASTER_COMP_TYPE_BY_TAB)) {
          if (skip7aForClient && PHASE7A_REPLACED_COMP_TABS.includes(tabName)) continue;
          if (relBatch && Object.prototype.hasOwnProperty.call(relBatch, tabName)) {
            legacyGrids[tabName] = relBatch[tabName];
            continue;
          }
          const hit = (compRows || []).find((r) => r.comparison_type === cType);
          if (Array.isArray(hit?.rows_grid) && hit.rows_grid.length > 0) {
            legacyGrids[tabName] = hit.rows_grid;
          } else {
            legacyGrids[tabName] = [];
          }
        }
        nativeRes = freshNative;
      } else {
        const [frozenLegacy, freshNative] = await Promise.all([
          evaluateFreshLegacyMasterComparisons_(supabase, ctx),
          evaluateNativeMasterComparisonsInMemory(ctx, { source: effectiveSource }),
        ]);
        legacyGrids = frozenLegacy;
        nativeRes = freshNative;
      }

      const tabsToVerify = skip7aForClient
        ? MASTER_COMP_TABS.filter((t) => !PHASE7A_REPLACED_COMP_TABS.includes(t))
        : MASTER_COMP_TABS;

      let totalMismatchCount = 0;
      const sampleMismatches = [];
      for (const tabName of tabsToVerify) {
        const { mismatchCount, diffs } = diff2DGrids_(
          tabName,
          legacyGrids[tabName] || [],
          nativeRes.grids[tabName] || [],
          4
        );
        totalMismatchCount += mismatchCount;
        if (sampleMismatches.length < 10) sampleMismatches.push(...diffs);
      }

      const nativeSummary = nativeRes.summary;
      if (!skip7aForClient) {
        const legacySummary = summarizeMasterComparisonsFromGrids(legacyGrids, cl.client_name);
        for (const key of [
          "confirmedInvoicesScanned",
          "confirmedDirectCostsScanned",
          "invDiscrepancyCount",
          "dirDiscrepancyCount",
          "crmDiscrepancyCount",
        ]) {
          if (legacySummary[key] !== nativeSummary[key]) {
            totalMismatchCount++;
            sampleMismatches.push({
              tab: "Summary",
              tabName: "Summary",
              cellKey: key,
              grid: legacySummary[key],
              native: nativeSummary[key],
              expected: legacySummary[key],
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
    .select("id, client_name, recon_sheet_id, grid_storage_retired, metadata")
    .in("client_name", clientNames)
    .order("client_name");
  if (error) throw new Error(`Failed loading Master matrix clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    const ctx = {
      clientId: cl.id,
      clientName: cl.client_name,
      gridStorageRetired: Boolean(cl.grid_storage_retired),
      reconSheetId: cl.recon_sheet_id || `sb-recon-${String(cl.client_name).toLowerCase()}`,
    };
    const canUseDb =
      schema.schemaReady &&
      (cl.grid_storage_retired ||
        source === "db" ||
        (source === "auto" && Boolean(cl.metadata?.native_master_comp_state?.lastBackfilledAt)));
    const effectiveSource = canUseDb ? "db" : "in_memory";

    const nativeBase = await evaluateNativeMasterComparisonsInMemory(ctx, { source: effectiveSource });
    const legacyBase = cl.grid_storage_retired
      ? Object.fromEntries(Object.entries(nativeBase.grids || {}).map(([k, v]) => [k, clone2D_(v)]))
      : await evaluateFreshLegacyMasterComparisons_(supabase, ctx);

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
