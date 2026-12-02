/**
 * ============================================================================
 * PULSE PHASE 7D: INCREMENTAL RELATIONAL ROLLUP & V2 BLUEPRINT ENGINE
 * ============================================================================
 * Replaces full 27-tab `clientFormulaEngine.js` workbook passes on interactive
 * PMA / sync writes with a scoped Financial Core pass (`CORE_FINANCIAL_CALC_TABS`)
 * that:
 *   - Skips the 9 heavy sheet-only presentation tabs (`Monthly`, `InvoicesSent`,
 *     `CashIncomingConf`, `CashIncomingPipe`, `ContrPayments`, `RevenueConf`,
 *     `RevenuePipe`, `Report`, `DataForReport`) while preserving verbatim
 *     `Outgoings!Row243` contractor payment schedules (evaluating the `Monthly`
 *     contractor slice `0..5` + `175..185` whenever `OutgNotes`/`KeyInfo` changes
 *     or `Outgoings!Row243` is blank).
 *   - Reuses `pulse_client_tab_blueprints` strictly as V2 compact formula/layout
 *     templates (`["__BP_V2__", ...]`) with redundant derived/formula cached
 *     values stripped, cutting fleet blueprint JSONB storage by >70%.
 *   - Lazily hydrates stripped derived tabs in RAM on demand for Google Sheet
 *     Bridge, EOM tools, management reporting, or Virtual Sheet Inspector.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  CORE_CLIENT_TABS,
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  compactClientTabForStorage_,
  expandClientTabFromStorage_,
} from "./masterEngineService.js";
import { recalculateClientGrids } from "./gasRuntime/clientFormulaEngine.js";
import {
  PHASE5_FINANCIAL_TABS,
  preloadClientRelationalFinancialsBundle,
  reconstructRelationalFinancialTabFromBundle,
  reconcileClientFinancialsFromGrids,
} from "./relationalFinancialsService.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
} from "./relationalReconService.js";
import {
  buildPortalPayloadFromGrids,
  buildPortalPerformanceFromGrids,
} from "./portalDataService.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalCalcService.js must never run in browser code.");
}

export const VALID_CALC_EXEC_MODES = Object.freeze(["grid_virtual", "shadow", "relational"]);

export const PHASE5_OUTPUT_TABS = Object.freeze([...PHASE5_FINANCIAL_TABS]);

export const CORE_FINANCIAL_CALC_TABS = Object.freeze([
  "KeyInfo",
  "Confirmed",
  "Pipeline",
  "Salaries",
  "Outgoings",
  "OutgNotes",
  "Budget",
  "NBtoFind",
  "ConfCalcs",
  "PipeCalcs",
  "Calcs",
  "ErrorCheck",
  "Performance",
  "Dashboard",
  "GPbyPL",
  "VAT",
  "Cash",
  "Year0Data",
]);

export const DERIVED_SHEET_ONLY_TABS = Object.freeze([
  "Monthly",
  "InvoicesSent",
  "CashIncomingConf",
  "CashIncomingPipe",
  "ContrPayments",
  "RevenueConf",
  "RevenuePipe",
  "Report",
  "DataForReport",
]);

export const PURE_FORMULA_DERIVED_TABS = new Set([
  "ConfCalcs",
  "PipeCalcs",
  "Monthly",
  "InvoicesSent",
  "CashIncomingConf",
  "CashIncomingPipe",
  "ContrPayments",
  "RevenueConf",
  "RevenuePipe",
]);

const NON_FORMULA_TABS = new Set(["Sessions", "AppLog", "Welcome"]);
const RELATIONAL_OVERLAY_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "Salaries",
  "Outgoings",
  "OutgNotes",
  "Budget",
  "NBtoFind",
  "Cash",
]);
const PHASE5_OUTPUT_SET = new Set(PHASE5_FINANCIAL_TABS);
const CORE_FINANCIAL_SET = new Set(CORE_FINANCIAL_CALC_TABS);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const CONTRACTOR_RECON_OUTG_COLS = [
  { rMin: 11, rMax: 110, cMin: 6, cMax: 47 },
];

let _cachedMigration0026Sql = null;
let _schema7dCache = { ready: null, modeColReady: false, bpColsReady: false, checkedAt: 0 };

export function readMigration0026Sql() {
  if (_cachedMigration0026Sql !== null) return _cachedMigration0026Sql;
  try {
    const candidates = [
      path.join(process.cwd(), "supabase", "migrations", "0026_phase7d_relational_calc.sql"),
      path.join(process.cwd(), "pulse-management-system", "supabase", "migrations", "0026_phase7d_relational_calc.sql"),
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../supabase/migrations/0026_phase7d_relational_calc.sql"),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    _cachedMigration0026Sql = found ? fs.readFileSync(found, "utf8") : "";
  } catch {
    _cachedMigration0026Sql = "";
  }
  return _cachedMigration0026Sql;
}

export async function checkPhase7dCalcSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _schema7dCache.ready !== null && now - _schema7dCache.checkedAt < 60000) {
    return {
      schemaReady: _schema7dCache.ready,
      modeColReady: _schema7dCache.modeColReady,
      bpColsReady: _schema7dCache.bpColsReady,
      migrationSql: readMigration0026Sql(),
    };
  }

  const supabase = getSupabaseAdmin();
  if (!isSupabaseConfigured() || !supabase) {
    return {
      schemaReady: false,
      modeColReady: false,
      bpColsReady: false,
      migrationSql: readMigration0026Sql(),
    };
  }

  const [clRes, bpRes] = await Promise.all([
    supabase.from("clients").select("calc_exec_mode").limit(1),
    supabase.from("pulse_client_tab_blueprints").select("blueprint_format_version, compacted_at").limit(1),
  ]);
  const modeColReady = !clRes.error;
  const bpColsReady = !bpRes.error;
  const schemaReady = modeColReady && bpColsReady;
  _schema7dCache = { ready: schemaReady, modeColReady, bpColsReady, checkedAt: now };
  return {
    schemaReady,
    modeColReady,
    bpColsReady,
    migrationSql: readMigration0026Sql(),
    ...(schemaReady ? {} : { reason: clRes.error?.message || bpRes.error?.message || "Migration 0026 required" }),
  };
}

export async function getPhase7dCalcOverviewStats() {
  const schema = await checkPhase7dCalcSchemaStatus();
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      ...schema,
      clientsOnRelational: 0,
      clientsOnShadow: 0,
      totalBlueprints: 0,
      v2Blueprints: 0,
    };
  }

  const [clRes, bpRows] = await Promise.all([
    schema.modeColReady
      ? supabase.from("clients").select("calc_exec_mode, metadata")
      : supabase.from("clients").select("metadata"),
    (async () => {
      const all = [];
      for (let from = 0; ; from += 1000) {
        const cols = schema.bpColsReady ? "id, blueprint_format_version" : "id";
        const { data, error } = await supabase
          .from("pulse_client_tab_blueprints")
          .select(cols)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        all.push(...data);
        if (data.length < 1000) break;
      }
      return all;
    })(),
  ]);

  const cls = clRes?.data || [];
  let clientsOnRelational = 0;
  let clientsOnShadow = 0;
  for (const cl of cls) {
    const mode = String(cl?.calc_exec_mode || cl?.metadata?.calc_exec_mode || "grid_virtual").trim().toLowerCase();
    if (mode === "relational") clientsOnRelational++;
    else if (mode === "shadow") clientsOnShadow++;
  }

  return {
    ...schema,
    clientsOnRelational,
    clientsOnShadow,
    totalBlueprints: bpRows.length,
    v2Blueprints: schema.bpColsReady
      ? bpRows.filter((b) => Number(b.blueprint_format_version) >= 2).length
      : 0,
  };
}

export async function setClientCalcExecMode(clientName, mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (!VALID_CALC_EXEC_MODES.includes(cleanMode)) {
    throw new Error(`Invalid calcExecMode "${mode}". Expected one of: ${VALID_CALC_EXEC_MODES.join(", ")}.`);
  }
  const schema = await checkPhase7dCalcSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0026 must be applied in Supabase SQL Editor before switching Phase 7D calc mode.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = getSupabaseAdmin();
  const { data: clRow, error: clErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", ctx.clientId)
    .maybeSingle();
  if (clErr) throw new Error(`Failed reading client metadata: ${clErr.message}`);

  const nextMeta = {
    ...(clRow?.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {}),
    calc_exec_mode: cleanMode,
  };

  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({
      calc_exec_mode: cleanMode,
      metadata: nextMeta,
    })
    .eq("id", ctx.clientId)
    .select("id, client_name, calc_exec_mode")
    .single();
  if (uErr) throw new Error(`Failed updating calc_exec_mode: ${uErr.message}`);

  invalidateMasterEngineCache(ctx.clientName, "client", null, { invalidateSheetContext: true });
  try {
    const { invalidateClientNativeCalcCache } = await import("./nativeClientCalcService.js");
    invalidateClientNativeCalcCache(ctx.clientName);
  } catch { }
  return upd;
}

// ============================================================================
// 1. PURE VALUE/FORMULA HELPERS
// ============================================================================

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function trimTrailingEmptyCells_(row) {
  if (!Array.isArray(row) || row.length === 0) return [];
  let end = row.length;
  while (end > 0) {
    const v = row[end - 1];
    if (v !== "" && v !== null && v !== undefined) break;
    end--;
  }
  const out = new Array(end);
  for (let i = 0; i < end; i++) {
    const v = row[i];
    out[i] = v === null || v === undefined ? "" : v;
  }
  return out;
}

function findLastActiveJobRow_(valuesGrid, minDefault = 295) {
  if (!Array.isArray(valuesGrid)) return minDefault;
  let last = 1;
  const maxScan = Math.min(valuesGrid.length - 1, 5050);
  for (let r = 1; r <= maxScan; r++) {
    const row = valuesGrid[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < Math.min(row.length, 108); c++) {
      const v = row[c];
      if (v !== "" && v !== null && v !== undefined && v !== 0 && v !== "0" && v !== false) {
        if (c < 40 || (c >= 41 && c < 60) || (c >= 75 && c < 96) || c === 107) {
          last = r;
          break;
        }
      }
    }
  }
  return Math.max(last + 2, minDefault);
}

function formulaRefsMissingSheetInSet_(f, currentTab, availableSet) {
  if (typeof f !== "string" || !f.includes("!")) return false;
  const stripped = f.replace(/"(?:""|[^"])*"/g, "");
  const matches = stripped.matchAll(/(?:'([^']+)'|([A-Za-z0-9_]+))!/g);
  for (const m of matches) {
    const refTab = m[1] || m[2];
    if (refTab && refTab !== currentTab && refTab !== "REF" && !availableSet.has(refTab)) {
      return true;
    }
  }
  return false;
}

function snapshotTabValuesForDiff_(tabName, vGrid) {
  if (!Array.isArray(vGrid)) return "";
  const limit =
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
      vGrid.length > 350
      ? Math.min(vGrid.length, findLastActiveJobRow_(vGrid, tabName.startsWith("Conf") ? 295 : 105) + 4)
      : vGrid.length;
  return JSON.stringify(vGrid.slice(0, limit));
}

function extractOutgoingsMonthlyRefCoords_(fGrid) {
  const coords = [];
  if (!Array.isArray(fGrid)) return coords;
  for (let r = 0; r < fGrid.length; r++) {
    const row = fGrid[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const f = row[c];
      if (typeof f === "string" && f.startsWith("=") && /Monthly!/i.test(f)) {
        coords.push([r, c]);
      }
    }
  }
  return coords;
}

function buildIncrementalAffectedState_(changedTabs, { includeMonthlyContractorSlice = false, alreadyEvaluatedTabs = null } = {}) {
  const changedSet = new Set(changedTabs || []);
  const unaffectedTabs = new Set();

  if (!changedSet.has("KeyInfo")) {
    unaffectedTabs.add("KeyInfo");
    if (!changedSet.has("Salaries")) unaffectedTabs.add("Salaries");
    if (!changedSet.has("Budget")) unaffectedTabs.add("Budget");
    if (!changedSet.has("Confirmed") && !changedSet.has("ConfCalcs")) {
      unaffectedTabs.add("Confirmed");
      unaffectedTabs.add("ConfCalcs");
    }
    if (!changedSet.has("Pipeline") && !changedSet.has("PipeCalcs")) {
      unaffectedTabs.add("Pipeline");
      unaffectedTabs.add("PipeCalcs");
    }
    if (
      unaffectedTabs.has("ConfCalcs") &&
      unaffectedTabs.has("PipeCalcs") &&
      !changedSet.has("Calcs") &&
      !changedSet.has("ErrorCheck")
    ) {
      unaffectedTabs.add("Calcs");
      unaffectedTabs.add("ErrorCheck");
      if (unaffectedTabs.has("Budget") && !changedSet.has("NBtoFind") && !changedSet.has("Dashboard")) {
        unaffectedTabs.add("NBtoFind");
      }
      if (
        unaffectedTabs.has("Salaries") &&
        unaffectedTabs.has("NBtoFind") &&
        !changedSet.has("Outgoings") &&
        !changedSet.has("OutgNotes") &&
        !changedSet.has("Monthly") &&
        !changedSet.has("Performance") &&
        !changedSet.has("Dashboard")
      ) {
        unaffectedTabs.add("Outgoings");
        unaffectedTabs.add("OutgNotes");
        unaffectedTabs.add("Monthly");
        unaffectedTabs.add("Performance");
        unaffectedTabs.add("Dashboard");
        unaffectedTabs.add("Year0Data");
        unaffectedTabs.add("VAT");
        unaffectedTabs.add("GPbyPL");
      }
    }
  }

  if (!includeMonthlyContractorSlice) {
    unaffectedTabs.add("Monthly");
  }
  if (alreadyEvaluatedTabs instanceof Set) {
    for (const t of alreadyEvaluatedTabs) unaffectedTabs.add(t);
  }
  return { changedSet, unaffectedTabs };
}

function isMonthlyContractorCol_(c) {
  return (c >= 0 && c <= 5) || (c >= 132 && c <= 140) || (c >= 175 && c <= 185);
}

async function extractReferencedReconGridsFromFormulas_(ctx, formulaGrids, { source = "db" } = {}) {
  const reconTabs = new Set();
  const rx = /IMPORTRANGE\s*\(\s*(?:KeyInfo!)?\$?G\$?1\s*,\s*"([^"]+)"/gi;
  for (const fGrid of formulaGrids || []) {
    if (!Array.isArray(fGrid)) continue;
    for (let r = 0; r < fGrid.length; r++) {
      const row = fGrid[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const f = row[c];
        if (typeof f !== "string" || !f.includes("!") || !/IMPORTRANGE/i.test(f)) continue;
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(f)) !== null) {
          const refRange = m[1] || "";
          const bang = refRange.indexOf("!");
          if (bang > 0) {
            const tabName = refRange.slice(0, bang).trim().replace(/^'|'$/g, "");
            if (tabName) reconTabs.add(tabName);
          }
        }
      }
    }
  }
  if (reconTabs.size === 0) return null;

  const out = Object.create(null);
  try {
    const bundle = await preloadClientRelationalReconBundle(ctx, {
      source: source === "db" ? "db" : "in_memory",
    });
    for (const t of reconTabs) {
      const rec = reconstructRelationalReconTabFromBundle(bundle, t);
      if (rec && Array.isArray(rec.values_grid)) {
        out[t] = { values: rec.values_grid };
      }
    }
  } catch {
    // Fallback empty
  }
  return Object.keys(out).length > 0 ? out : null;
}

// ============================================================================
// 2. INCREMENTAL RELATIONAL FINANCIAL CORE EVALUATOR
// ============================================================================

/**
 * Evaluates only `CORE_FINANCIAL_CALC_TABS` (plus `Monthly` cols `0..5` & `175..185`
 * strictly when `OutgNotes`/`KeyInfo` changed or `Outgoings!Row243` has blank cells).
 * Returns `{ grids, evaluatedTabs, changedPhase5Tabs, prevSnapshots, usedMonthlyContractorSlice, elapsedMs }`.
 */
export async function evaluateIncrementalFinancialCore(
  ctx,
  changedTabs = [],
  {
    preloadedRecordsByTab = null,
    reconGridsOverride = null,
    alreadyEvaluatedTabs = null,
    forceFullMonthlyContractorEval = false,
    todaySerial = undefined,
    source = "db",
  } = {}
) {
  const startedAt = Date.now();
  const rawChanged = Array.isArray(changedTabs) ? changedTabs.filter((t) => t && !NON_FORMULA_TABS.has(t)) : [];
  if (rawChanged.length === 0) {
    return {
      grids: Object.create(null),
      evaluatedTabs: [],
      changedPhase5Tabs: [],
      prevSnapshots: {},
      usedMonthlyContractorSlice: false,
      elapsedMs: 0,
    };
  }

  const changedSet = new Set(rawChanged);
  const initialAffectedState = buildIncrementalAffectedState_(rawChanged, {
    includeMonthlyContractorSlice: true,
    alreadyEvaluatedTabs,
  });
  let needMonthlyContractorSlice =
    Boolean(forceFullMonthlyContractorEval) ||
    changedSet.has("KeyInfo") ||
    changedSet.has("OutgNotes") ||
    changedSet.has("Monthly") ||
    !initialAffectedState.unaffectedTabs.has("Outgoings") ||
    !initialAffectedState.unaffectedTabs.has("Dashboard");

  const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
  const loadedRecords = Object.create(null);

  if (preloadedRecordsByTab && typeof preloadedRecordsByTab === "object") {
    for (const [k, rec] of Object.entries(preloadedRecordsByTab)) {
      if (!PROTOTYPE_KEYS.has(k) && rec) loadedRecords[k] = rec;
    }
  }

  const missingCoreTabs = CORE_FINANCIAL_CALC_TABS.filter((t) => !loadedRecords[t]);
  if (needMonthlyContractorSlice && !loadedRecords.Monthly) {
    missingCoreTabs.push("Monthly");
  }

  if (missingCoreTabs.length > 0) {
    const batchLoaded = await loadNativeClientTabRecordsBatch(ctx, missingCoreTabs, {
      source,
      valuesOnly: false,
      includeNotes: true,
      skipDerivedHydration: true,
    });
    for (const [k, rec] of Object.entries(batchLoaded || {})) {
      if (!PROTOTYPE_KEYS.has(k) && rec) loadedRecords[k] = rec;
    }
  }

  // Auto-escalate to Monthly contractor slice if Outgoings!Row243 is affected AND any cell is blank
  const outgRec = loadedRecords.Outgoings;
  const outgMonthlyCoords = outgRec ? extractOutgoingsMonthlyRefCoords_(outgRec.formulas_grid) : [];
  const tempState = buildIncrementalAffectedState_(rawChanged, {
    includeMonthlyContractorSlice: needMonthlyContractorSlice,
    alreadyEvaluatedTabs,
  });

  if (
    !needMonthlyContractorSlice &&
    outgMonthlyCoords.length > 0 &&
    !tempState.unaffectedTabs.has("Outgoings")
  ) {
    const vOutg = outgRec?.values_grid || [];
    const hasBlankMonthlyRef = outgMonthlyCoords.some(([r, c]) => {
      const v = vOutg?.[r]?.[c];
      return v === "" || v === null || v === undefined;
    });
    if (hasBlankMonthlyRef) {
      needMonthlyContractorSlice = true;
      if (!loadedRecords.Monthly) {
        const mBatch = await loadNativeClientTabRecordsBatch(ctx, ["Monthly"], {
          source,
          valuesOnly: false,
          includeNotes: true,
          skipDerivedHydration: true,
        });
        if (mBatch?.Monthly) loadedRecords.Monthly = mBatch.Monthly;
      }
    }
  }

  const { unaffectedTabs } = buildIncrementalAffectedState_(rawChanged, {
    includeMonthlyContractorSlice: needMonthlyContractorSlice,
    alreadyEvaluatedTabs,
  });
  const effectiveAlreadyEvaluated =
    alreadyEvaluatedTabs instanceof Set ? new Set(alreadyEvaluatedTabs) : null;

  // If ANY tab that reads ConfCalcs/PipeCalcs (directly or transitively) needs recomputation
  // and ConfCalcs/PipeCalcs had derived values stripped (or lacks row-0 headers), re-spill them
  // from Confirmed/Pipeline so downstream tabs never evaluate against empty derived grids.
  const DOWNSTREAM_OF_JOB_CALCS = [
    "Calcs",
    "ErrorCheck",
    "Outgoings",
    "Performance",
    "Dashboard",
    "VAT",
    "Cash",
    "Monthly",
    "GPbyPL",
    "Year0Data",
    "Report",
    "DataForReport",
    "InvoicesSent",
    "CashIncomingConf",
    "CashIncomingPipe",
    "ContrPayments",
  ];
  const confCalcsUnhydrated = Boolean(
    loadedRecords.ConfCalcs?.notes_grid?.__derived_values_stripped ||
    !loadedRecords.ConfCalcs?.values_grid?.[0]?.[0]
  );
  const pipeCalcsUnhydrated = Boolean(
    loadedRecords.PipeCalcs?.notes_grid?.__derived_values_stripped ||
    !loadedRecords.PipeCalcs?.values_grid?.[0]?.[0]
  );
  const anyDownstreamAffected = DOWNSTREAM_OF_JOB_CALCS.some((t) => !unaffectedTabs.has(t));
  if (anyDownstreamAffected) {
    if (confCalcsUnhydrated) {
      unaffectedTabs.delete("Confirmed");
      unaffectedTabs.delete("ConfCalcs");
    }
    if (pipeCalcsUnhydrated) {
      unaffectedTabs.delete("Pipeline");
      unaffectedTabs.delete("PipeCalcs");
    }
  }
  // Whenever ConfCalcs/PipeCalcs will be evaluated, Confirmed/Pipeline MUST also evaluate
  // their own formula columns (e.g. col AG `=if(I25=0,"",I25)`) before ConfCalcs/PipeCalcs spill,
  // even if Confirmed/Pipeline were marked `alreadyEvaluatedTabs` via `markPersistedImmediate`.
  if (!unaffectedTabs.has("ConfCalcs")) {
    unaffectedTabs.delete("Confirmed");
    effectiveAlreadyEvaluated?.delete("Confirmed");
    effectiveAlreadyEvaluated?.delete("ConfCalcs");
  }
  if (!unaffectedTabs.has("PipeCalcs")) {
    unaffectedTabs.delete("Pipeline");
    effectiveAlreadyEvaluated?.delete("Pipeline");
    effectiveAlreadyEvaluated?.delete("PipeCalcs");
  }

  const activeScopeTabs = needMonthlyContractorSlice && loadedRecords.Monthly
    ? [...CORE_FINANCIAL_CALC_TABS, "Monthly"]
    : [...CORE_FINANCIAL_CALC_TABS];
  const activeScopeSet = new Set(activeScopeTabs);
  // Keep CORE_CLIENT_TABS reference awareness accurate so external tabs (`Monthly`, etc.) preserve
  const availableCoreSet = new Set([...CORE_CLIENT_TABS, "REF", "AppData", "FormCheck"]);

  const outgMonthlyCoordSet = new Set(outgMonthlyCoords.map(([r, c]) => `${r},${c}`));
  const prevSnapshots = Object.create(null);
  const grids = Object.create(null);
  const preservedFormulaValues = new Map();

  for (const tabName of activeScopeTabs) {
    const rec = loadedRecords[tabName];
    if (!rec) continue;
    const origVals = Array.isArray(rec.values_grid) ? rec.values_grid : [];
    const isUnaff = unaffectedTabs.has(tabName) || Boolean(effectiveAlreadyEvaluated?.has(tabName));

    if (isUnaff) {
      grids[tabName] = {
        values: origVals,
        formulas: rec.formulas_grid || [],
        notes: rec.notes_grid || {},
      };
      continue;
    }

    prevSnapshots[tabName] = snapshotTabValuesForDiff_(tabName, origVals);
    const vGrid = clone2D_(origVals);
    const fGrid =
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0
        ? clone2D_(rec.formulas_grid)
        : vGrid.map((r) => [...r]);

    const parentTabForWipe = tabName === "ConfCalcs" ? "Confirmed" : tabName === "PipeCalcs" ? "Pipeline" : tabName;
    const defaultMinRow = tabName.startsWith("Conf") ? 295 : 105;
    const maxWipeR =
      (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
        fGrid.length > 350
        ? Math.min(
          fGrid.length,
          Math.max(
            findLastActiveJobRow_(vGrid, defaultMinRow),
            findLastActiveJobRow_(loadedRecords[parentTabForWipe]?.values_grid, defaultMinRow)
          ) + 4
        )
        : fGrid.length;

    for (let r = 0; r < maxWipeR; r++) {
      const rowF = fGrid[r] || [];
      for (let c = 0; c < rowF.length; c++) {
        const f = rowF[c];
        if (typeof f !== "string" || !f.startsWith("=")) continue;

        if (tabName === "Monthly") {
          if (!isMonthlyContractorCol_(c)) continue;
        }

        const curV = vGrid[r]?.[c];
        if (typeof curV === "string" && curV.startsWith("#REF! (Array result was not expanded")) {
          continue;
        }

        // Preserve Outgoings!Row243 Monthly! values when Monthly wasn't triggered (OutgNotes unchanged)
        if (tabName === "Outgoings" && !needMonthlyContractorSlice && outgMonthlyCoordSet.has(`${r},${c}`)) {
          if (curV !== "" && curV !== null && curV !== undefined) {
            preservedFormulaValues.set(`Outgoings!${r},${c}`, curV);
          }
          continue;
        }

        const refsMissingExternal = formulaRefsMissingSheetInSet_(f, tabName, availableCoreSet);
        const hasImportRange = /IMPORTRANGE\s*\(/i.test(f);
        if (
          (refsMissingExternal || hasImportRange) &&
          curV !== "" &&
          curV !== null &&
          curV !== undefined &&
          !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
        ) {
          preservedFormulaValues.set(`${tabName}!${r},${c}`, curV);
        }
        if (refsMissingExternal) continue;

        if (tabName === "Calcs" && curV !== "" && curV !== undefined && curV !== null) {
          const refsPipe = f.includes("PipeCalcs");
          const refsConf = f.includes("ConfCalcs");
          if (refsPipe && !refsConf && unaffectedTabs.has("PipeCalcs")) continue;
          if (refsConf && !refsPipe && unaffectedTabs.has("ConfCalcs")) continue;
        }

        if (vGrid[r]) vGrid[r][c] = "";
      }
    }

    grids[tabName] = {
      values: vGrid,
      formulas: fGrid,
      notes: rec.notes_grid || {},
    };
  }

  const reconGrids = reconGridsOverride !== undefined
    ? reconGridsOverride
    : grids.Cash?.formulas && !unaffectedTabs.has("Cash")
      ? await extractReferencedReconGridsFromFormulas_(ctx, [grids.Cash.formulas], { source })
      : null;

  // Preserve Monthly cols that weren't in the contractor slice by temporarily stripping/restoring?
  // Passing `onlyTabs` ensures `recalculateClientGrids` only evaluates our loaded Financial Core + Monthly contractor cells.
  recalculateClientGrids(grids, {
    changedTabs: rawChanged,
    unaffectedTabs,
    alreadyEvaluatedTabs: effectiveAlreadyEvaluated || undefined,
    onlyTabs: activeScopeSet,
    monthlyContractorOnly: !changedSet.has("Monthly"),
    reconGrids,
    preservedFormulaValues,
    todaySerial,
  });

  const evaluatedTabs = [];
  const valueChangedTabs = [];
  const changedPhase5Tabs = [];
  for (const t of activeScopeTabs) {
    if (unaffectedTabs.has(t) || !grids[t]?.values?.length) continue;
    const valsChanged = snapshotTabValuesForDiff_(t, grids[t].values) !== prevSnapshots[t];
    if (valsChanged) valueChangedTabs.push(t);
    const changed = changedSet.has(t) || valsChanged;
    if (changed) {
      evaluatedTabs.push(t);
      if (PHASE5_OUTPUT_SET.has(t)) changedPhase5Tabs.push(t);
    }
  }

  // Ensure affected Phase 5 outputs impacted downstream are always persisted even if change matched previous length
  for (const p5 of PHASE5_FINANCIAL_TABS) {
    if (!unaffectedTabs.has(p5) && !changedPhase5Tabs.includes(p5) && grids[p5]?.values?.length) {
      if (snapshotTabValuesForDiff_(p5, grids[p5].values) !== prevSnapshots[p5]) {
        changedPhase5Tabs.push(p5);
      }
    }
  }

  return {
    grids,
    evaluatedTabs,
    valueChangedTabs,
    changedPhase5Tabs,
    unaffectedTabs,
    prevSnapshots,
    usedMonthlyContractorSlice: needMonthlyContractorSlice,
    elapsedMs: Date.now() - startedAt,
  };
}

export async function runShadowCalcCheck(ctx, changedTabs = [], referenceGrids = {}) {
  if (!ctx?.clientId) return null;
  try {
    const inc = await evaluateIncrementalFinancialCore(ctx, changedTabs, {
      alreadyEvaluatedTabs: null,
      source: "db",
    });
    const diffs = [];
    for (const p5 of PHASE5_FINANCIAL_TABS) {
      const refVals = referenceGrids?.[p5]?.values || [];
      const incVals = inc?.grids?.[p5]?.values || [];
      if (refVals.length === 0 && incVals.length === 0) continue;
      const maxR = Math.max(refVals.length, incVals.length);
      for (let r = 0; r < maxR; r++) {
        const ra = refVals[r] || [];
        const rb = incVals[r] || [];
        const maxC = Math.max(ra.length, rb.length);
        for (let c = 0; c < maxC; c++) {
          const va = ra[c] ?? "";
          const vb = rb[c] ?? "";
          if (typeof va === "number" && typeof vb === "number") {
            if (Math.abs(va - vb) > 1e-5) {
              diffs.push({ tab: p5, r, c, expected: va, actual: vb });
            }
          } else if (String(va) !== String(vb)) {
            diffs.push({ tab: p5, r, c, expected: va, actual: vb });
          }
        }
      }
    }
    if (diffs.length > 0) {
      console.warn(
        `[relationalCalcService] Phase 7D shadow diff on ${ctx.clientName}: ${diffs.length} cell(s):`,
        JSON.stringify(diffs.slice(0, 5))
      );
    }
    return { matched: diffs.length === 0, diffCount: diffs.length, sampleDiffs: diffs.slice(0, 8) };
  } catch (err) {
    console.warn(`[relationalCalcService] Shadow calc warning (${ctx.clientName}):`, err?.message);
    return { matched: false, error: err.message };
  }
}

// ============================================================================
// 3. ON-DEMAND LAZY HYDRATION FOR STRIPPED DERIVED TABS
// ============================================================================

function resolveHydrationClosureForTabs_(requestedDerivedTabs = []) {
  const closure = new Set(["KeyInfo"]);
  const targets = new Set();
  for (const t of requestedDerivedTabs) {
    if (!t) continue;
    targets.add(t);
    closure.add(t);
    if (t === "ConfCalcs") {
      closure.add("Confirmed");
    } else if (t === "PipeCalcs") {
      closure.add("Pipeline");
    } else if (t === "RevenueConf") {
      closure.add("Confirmed");
      closure.add("ConfCalcs");
    } else if (t === "RevenuePipe") {
      closure.add("Pipeline");
      closure.add("PipeCalcs");
    } else if (
      t === "Monthly" ||
      t === "InvoicesSent" ||
      t === "CashIncomingConf" ||
      t === "CashIncomingPipe" ||
      t === "ContrPayments"
    ) {
      for (const dep of [
        "Confirmed",
        "Pipeline",
        "ConfCalcs",
        "PipeCalcs",
        "Outgoings",
        "OutgNotes",
        "Dashboard",
        "Monthly",
      ]) {
        closure.add(dep);
      }
    } else if (t === "Report" || t === "DataForReport") {
      for (const dep of ["Dashboard", "Cash", "Report", "DataForReport"]) {
        closure.add(dep);
      }
    }
  }
  return { closureTabs: [...closure], evalTargetTabs: [...targets] };
}

/**
 * Computes live evaluated values for stripped pure-derived tabs (`ConfCalcs`,
 * `PipeCalcs`, `Monthly`, `InvoicesSent`, `CashIncomingConf`, `CashIncomingPipe`,
 * `ContrPayments`, `RevenueConf`, `RevenuePipe`) in RAM without writing back
 * derived cell blobs to `pulse_client_tab_blueprints`.
 */
const _inFlightDerivedHydrations = new Map();

export async function hydrateDerivedClientTabsOnDemand(
  ctxOrClientName,
  requestedDerivedTabs = [],
  {
    rawRecordsOverride = null,
    jobsBundleOverride = null,
    inputsBundleOverride = null,
    financialsBundleOverride = null,
    todaySerial = undefined,
    source = "db",
  } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return {};

  const targetList = [...new Set((Array.isArray(requestedDerivedTabs) ? requestedDerivedTabs : []).filter(Boolean))];
  if (targetList.length === 0) return {};

  const hasOverrides = Boolean(rawRecordsOverride || jobsBundleOverride || inputsBundleOverride || financialsBundleOverride);
  const coalesceKey = !hasOverrides
    ? `${ctx.clientId}::${source}::${todaySerial ?? "default"}::${targetList.slice().sort().join(",")}`
    : "";
  if (coalesceKey && _inFlightDerivedHydrations.has(coalesceKey)) {
    return _inFlightDerivedHydrations.get(coalesceKey);
  }

  const runHydrate = async () => {

  const { closureTabs } = resolveHydrationClosureForTabs_(targetList);
  const closureSet = new Set(closureTabs);
  const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");

  let baseRecords = Object.create(null);
  if (rawRecordsOverride && typeof rawRecordsOverride === "object") {
    for (const t of closureTabs) {
      if (rawRecordsOverride[t]) baseRecords[t] = rawRecordsOverride[t];
    }
  }
  const missing = closureTabs.filter((t) => !baseRecords[t]);
  if (missing.length > 0) {
    const loaded = await loadNativeClientTabRecordsBatch(ctx, missing, {
      source,
      valuesOnly: false,
      includeNotes: true,
      skipDerivedHydration: true,
      jobsBundleOverride,
      inputsBundleOverride,
      financialsBundleOverride,
    });
    for (const [k, rec] of Object.entries(loaded || {})) {
      if (!PROTOTYPE_KEYS.has(k) && rec) baseRecords[k] = rec;
    }
  }

  const preservedFormulaValues = new Map();
  const grids = Object.create(null);
  for (const t of closureTabs) {
    const rec = baseRecords[t];
    if (!rec) continue;
    const vGrid = clone2D_(rec.values_grid || []);
    const fGrid =
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0
        ? clone2D_(rec.formulas_grid)
        : vGrid.map((r) => [...r]);

    const shouldEval =
      targetList.includes(t) ||
      ((closureSet.has("ConfCalcs") || closureSet.has("Monthly")) && t === "Confirmed") ||
      ((closureSet.has("PipeCalcs") || closureSet.has("Monthly")) && t === "Pipeline") ||
      (closureSet.has("Monthly") &&
        (t === "ConfCalcs" || t === "PipeCalcs" || t === "OutgNotes" || t === "Monthly"));

    if (shouldEval) {
      const maxWipeR =
        (t === "Confirmed" || t === "ConfCalcs" || t === "Pipeline" || t === "PipeCalcs") && fGrid.length > 350
          ? Math.min(fGrid.length, findLastActiveJobRow_(vGrid, t.startsWith("Conf") ? 295 : 105) + 4)
          : fGrid.length;
      for (let r = 0; r < maxWipeR; r++) {
        const rowF = fGrid[r] || [];
        for (let c = 0; c < rowF.length; c++) {
          const f = rowF[c];
          if (typeof f === "string" && f.startsWith("=")) {
            const curV = vGrid[r]?.[c];
            if (typeof curV === "string" && curV.startsWith("#REF! (Array result was not expanded")) continue;
            if (t === "DataForReport" && (c === 6 || r === 2)) continue;
            const refsMissing = formulaRefsMissingSheetInSet_(f, t, closureSet);
            const hasImportRange = /IMPORTRANGE\s*\(/i.test(f);
            if (
              (refsMissing || hasImportRange) &&
              curV !== "" &&
              curV !== null &&
              curV !== undefined &&
              !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
            ) {
              preservedFormulaValues.set(`${t}!${r},${c}`, curV);
            }
            if (refsMissing) continue;
            if (vGrid[r]) vGrid[r][c] = "";
          }
        }
      }
    }

    grids[t] = {
      values: vGrid,
      formulas: fGrid,
      notes: rec.notes_grid || {},
    };
  }

  // Run evaluate across closure; ConfCalcs/PipeCalcs/Monthly dependencies propagate cleanly
  const evalChangedTabs = [];
  if (grids.Confirmed) evalChangedTabs.push("Confirmed");
  if (grids.Pipeline) evalChangedTabs.push("Pipeline");
  if (grids.OutgNotes || grids.Outgoings) evalChangedTabs.push("OutgNotes");
  if (grids.Dashboard) evalChangedTabs.push("Dashboard");
  for (const t of targetList) {
    if (!evalChangedTabs.includes(t)) evalChangedTabs.push(t);
  }

  recalculateClientGrids(grids, {
    changedTabs: evalChangedTabs,
    onlyTabs: closureSet,
    preservedFormulaValues,
    todaySerial,
  });

    const out = {};
    for (const t of targetList) {
      const g = grids[t];
      if (!g) continue;
      const baseRec = baseRecords[t] || {};
    const topLeftVal = String(g.values?.[0]?.[0] ?? "").trim();
    const isBlockedRef =
      (t === "ConfCalcs" || t === "PipeCalcs") &&
      (/^#(REF!|ERROR!|NAME\?|VALUE!)/i.test(topLeftVal) ||
        !(g.values?.[0] || []).some((h) => String(h || "").trim().toLowerCase() === "start month"));
    if (isBlockedRef) {
      console.warn(`[relationalCalcService] Post-hydration check flagged collapsed/blocked ${t} on ${ctx?.clientName || "unknown"} (A1="${topLeftVal.slice(0, 60)}").`);
    }
    const hydratedNotes = {
      ...(baseRec.notes_grid || g.notes || {}),
      _derivedHydrated: !isBlockedRef,
    };
    out[t] = {
      sheet_role: "client",
      tab_name: t,
      row_count: Math.max(Number(baseRec.row_count) || 0, g.values.length),
      col_count: Math.max(
        Number(baseRec.col_count) || 0,
        g.values.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
      ),
      values_grid: g.values,
      formulas_grid: g.formulas,
      notes_grid: hydratedNotes,
      updated_at: baseRec.updated_at || null,
      _derivedHydrated: !isBlockedRef,
      ...(isBlockedRef ? { _hydrationBlockedRef: true } : {}),
    };
  }
  return out;
  };

  if (!coalesceKey) {
    return runHydrate();
  }
  const p = runHydrate().finally(() => {
    _inFlightDerivedHydrations.delete(coalesceKey);
  });
  _inFlightDerivedHydrations.set(coalesceKey, p);
  return p;
}

// ============================================================================
// 4. V2 BLUEPRINT STORAGE SHRINKAGE & COMPACTION
// ============================================================================

function clearFormulaCellsFromValues_(valuesGrid, formulasGrid) {
  const vArr = Array.isArray(valuesGrid) ? valuesGrid : [];
  const fArr = Array.isArray(formulasGrid) ? formulasGrid : [];
  const out = [];
  for (let r = 0; r < vArr.length; r++) {
    const row = Array.isArray(vArr[r]) ? vArr[r] : [];
    const fRow = Array.isArray(fArr[r]) ? fArr[r] : [];
    const next = new Array(row.length);
    for (let c = 0; c < row.length; c++) {
      const f = fRow[c];
      next[c] = typeof f === "string" && f.startsWith("=") ? "" : (row[c] ?? "");
    }
    out.push(trimTrailingEmptyCells_(next));
  }
  while (out.length > 0 && out[out.length - 1].length === 0) out.pop();
  return out;
}

function stripOutgNotesContractorArea_(valuesGrid, formulasGrid) {
  const cleared = clearFormulaCellsFromValues_(valuesGrid, formulasGrid);
  for (const box of CONTRACTOR_RECON_OUTG_COLS) {
    for (let r = box.rMin; r <= box.rMax && r < cleared.length; r++) {
      const row = cleared[r];
      if (!Array.isArray(row)) continue;
      for (let c = box.cMin; c <= box.cMax && c < row.length; c++) {
        row[c] = "";
      }
      cleared[r] = trimTrailingEmptyCells_(row);
    }
  }
  while (cleared.length > 0 && cleared[cleared.length - 1].length === 0) cleared.pop();
  return cleared;
}

/**
 * Returns the minimal `base_values_grid` required for lossless reconstruction:
 *   - Phase 5 tabs: `[]` (reconstructed 100% from Phase 5 SQL tables)
 *   - ConfCalcs / PipeCalcs: non-formula static headers in row 0 outside A1:DD spill (cols >= 108)
 *   - Monthly / InvoicesSent / CashIncoming* / ContrPayments / Revenue*: non-formula static labels in rows 0..3 only
 *   - Confirmed / Pipeline: static header rows 0..1 only (`relationalProactiveService` selects `row0:base_values_grid->0`)
 *   - OutgNotes: strips formula cells + rows 11..110 cols 6..47 (`pulse_contractor_entries`)
 *   - Salaries / Outgoings / Budget / NBtoFind: strips all formula cells while keeping static row labels/headers
 *   - Non-relational static tabs (`AppLog`, `Sessions`, `Welcome`, `Report`, `DataForReport`): preserved as-is
 */
export function stripRedundantBlueprintBaseValues_(tabName, expandedVals, expandedForms, notesGrid = {}) {
  const nextNotes = notesGrid && typeof notesGrid === "object" ? { ...notesGrid } : {};
  const vals = Array.isArray(expandedVals) ? expandedVals : [];
  const forms = Array.isArray(expandedForms) ? expandedForms : [];

  if (PHASE5_OUTPUT_SET.has(tabName)) {
    delete nextNotes.__derived_values_stripped;
    return { strippedValues: [], notesGrid: nextNotes };
  }

  if (tabName === "ConfCalcs" || tabName === "PipeCalcs") {
    nextNotes.__derived_values_stripped = true;
    const r0Vals = Array.isArray(vals[0]) ? vals[0] : [];
    const r0Forms = Array.isArray(forms[0]) ? forms[0] : [];
    const headerRow = new Array(r0Vals.length).fill("");
    for (let c = 108; c < r0Vals.length; c++) {
      const f = r0Forms[c];
      if (typeof f === "string" && f.startsWith("=")) continue;
      const v = r0Vals[c];
      if (v !== "" && v !== null && v !== undefined) headerRow[c] = v;
    }
    const trimmed = trimTrailingEmptyCells_(headerRow);
    return { strippedValues: trimmed.length > 0 ? [trimmed] : [], notesGrid: nextNotes };
  }

  if (tabName === "Monthly") {
    nextNotes.__derived_values_stripped = true;
    // Detect variable-height month block headers (formulas in cols A..F) and TOTAL footer rows dynamically
    // so both standard 77-row and customized block heights keep 100% of static labels.
    const keepStaticRows = new Set([0, 1, 2, 3]);
    for (let r = 0; r < Math.max(vals.length, forms.length); r++) {
      const fRow = forms[r] || [];
      let hasHeaderFormula = false;
      for (let c = 0; c <= 5; c++) {
        const fc = fRow[c];
        if (typeof fc === "string" && fc.startsWith("=")) {
          hasHeaderFormula = true;
          break;
        }
      }
      if (hasHeaderFormula) {
        for (let dr = -3; dr <= 3; dr++) {
          if (r + dr >= 0) keepStaticRows.add(r + dr);
        }
      }
      const c0 = String(vals[r]?.[0] ?? "").trim().toUpperCase();
      const c1 = String(vals[r]?.[1] ?? "").trim().toUpperCase();
      if (c0 === "TOTAL:" || c1 === "TOTAL:" || c0.startsWith("TOTAL")) {
        keepStaticRows.add(r);
      }
    }
    const out = [];
    for (let r = 0; r < vals.length; r++) {
      const vRow = Array.isArray(vals[r]) ? vals[r] : [];
      if (keepStaticRows.has(r)) {
        out.push(clearFormulaCellsFromValues_([vRow], [forms[r] || []])[0] || []);
      } else {
        // Preserve any blocked-spill sentinel cell (`#REF! (Array result was not expanded...`) if present
        const refRow = [];
        for (let c = 0; c < vRow.length; c++) {
          const cv = vRow[c];
          if (typeof cv === "string" && cv.startsWith("#REF! (Array result was not expanded")) {
            while (refRow.length < c) refRow.push("");
            refRow[c] = cv;
          }
        }
        out.push(refRow);
      }
    }
    while (out.length > 0 && out[out.length - 1].length === 0) out.pop();
    return { strippedValues: out, notesGrid: nextNotes };
  }

  if (PURE_FORMULA_DERIVED_TABS.has(tabName)) {
    nextNotes.__derived_values_stripped = true;
    // Keep only non-formula static headers/labels in rows 0..3
    const headerRows = clearFormulaCellsFromValues_(vals.slice(0, 4), forms.slice(0, 4));
    return { strippedValues: headerRows, notesGrid: nextNotes };
  }

  // Keep full base_values_grid on all 7 bridge-synced relational input tabs
  // (`Confirmed`, `Pipeline`, `Salaries`, `Outgoings`, `OutgNotes`, `Budget`, `NBtoFind`)
  // so non-job static cells, template-tail cells, and evaluated formula totals stay 100% intact.
  delete nextNotes.__derived_values_stripped;
  return {
    strippedValues: vals.map((r) => trimTrailingEmptyCells_(r)),
    notesGrid: nextNotes,
  };
}

function assertFormulaGridsMatchExact_(tabName, expectedForms, actualForms) {
  const maxR = Math.max(expectedForms.length, actualForms.length);
  for (let r = 0; r < maxR; r++) {
    const er = expectedForms[r] || [];
    const ar = actualForms[r] || [];
    const maxC = Math.max(er.length, ar.length);
    for (let c = 0; c < maxC; c++) {
      const ef = typeof er[c] === "string" && er[c].startsWith("=") ? er[c] : "";
      const af = typeof ar[c] === "string" && ar[c].startsWith("=") ? ar[c] : "";
      if (ef !== af) {
        return {
          matched: false,
          tab: tabName,
          r,
          c,
          expected: ef.slice(0, 120),
          actual: af.slice(0, 120),
        };
      }
    }
  }
  return { matched: true };
}

/**
 * Compacts `pulse_client_tab_blueprints` rows to V2 sparse/RLE formulas + minimal
 * `base_values_grid`, validating 100% lossless formula round-trip before writing.
 * Defaults `dryRun = true` (`AGENTS.md` Rule 15).
 */
export async function compactClientTabBlueprints({
  clientName = null,
  onlyActive = false,
  dryRun = true,
} = {}) {
  const schema = await checkPhase7dCalcSchemaStatus();
  if (!dryRun && !schema.schemaReady) {
    throw new Error("Migration 0026 must be applied in Supabase SQL Editor before applying V2 blueprint compaction.");
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && String(c.client_name || "").toLowerCase() !== String(clientName).trim().toLowerCase()) {
      return false;
    }
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });
  if (targets.length === 0) {
    throw new Error(clientName ? `Client "${clientName}" was not found.` : "No matching clients found.");
  }

  const results = [];
  let totalOrigBytes = 0;
  let totalNewBytes = 0;
  let totalOrigBaseBytes = 0;
  let totalNewBaseBytes = 0;
  let totalOrigFormBytes = 0;
  let totalNewFormBytes = 0;
  let tabsProcessed = 0;
  let tabsUpdated = 0;
  let roundTripErrors = 0;

  for (const cl of targets) {
    const bps = [];
    for (let from = 0; ; from += 100) {
      const { data, error } = await supabase
        .from("pulse_client_tab_blueprints")
        .select("id, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta")
        .eq("client_id", cl.id)
        .order("id", { ascending: true })
        .range(from, from + 99);
      if (error) throw new Error(`Failed loading blueprints for ${cl.client_name}: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      bps.push(...data);
      if (data.length < 100) break;
    }

    let clOrigBytes = 0;
    let clNewBytes = 0;
    let clUpdated = 0;
    const clErrors = [];
    const nowIso = new Date().toISOString();

    for (const bp of bps) {
      tabsProcessed++;
      const tabName = bp.tab_name;
      const origBaseLen = JSON.stringify(bp.base_values_grid || []).length;
      const origFormLen = JSON.stringify(bp.formulas_blueprint || []).length;
      const origNotesLen = JSON.stringify(bp.notes_meta || {}).length;
      clOrigBytes += origBaseLen + origFormLen + origNotesLen;
      totalOrigBaseBytes += origBaseLen;
      totalOrigFormBytes += origFormLen;

      // Expand existing blueprint completely so we capture exact original formulas + metadata
      const origExpanded = expandClientTabFromStorage_(
        {
          tab_name: tabName,
          sheet_role: "client",
          row_count: Number(bp.row_count) || 0,
          col_count: Number(bp.col_count) || 0,
          values_grid: Array.isArray(bp.base_values_grid) ? bp.base_values_grid : [],
          formulas_grid: Array.isArray(bp.formulas_blueprint) ? bp.formulas_blueprint : [],
          notes_grid: bp.notes_meta && typeof bp.notes_meta === "object" ? { ...bp.notes_meta } : {},
        },
        tabName,
        { valuesOnly: false }
      );

      const origCompactMeta =
        bp.notes_meta && typeof bp.notes_meta === "object" && bp.notes_meta.__compact_meta
          ? bp.notes_meta.__compact_meta
          : null;

      const { strippedValues, notesGrid: nextNotes } = stripRedundantBlueprintBaseValues_(
        tabName,
        origExpanded.values_grid,
        origExpanded.formulas_grid,
        origExpanded.notes_grid
      );

      const compacted = compactClientTabForStorage_(
        tabName,
        strippedValues,
        origExpanded.formulas_grid,
        nextNotes,
        {
          useV2Formulas: true,
          compactMeta: origCompactMeta
            ? {
              totalRows: Math.max(Number(bp.row_count) || 0, origExpanded.formulas_grid.length),
              templateRowIdx: origCompactMeta.templateRowIdx,
            }
            : null,
        }
      );

      // MANDATORY ROUND-TRIP VERIFICATION: ensure 0 formula cells change after V2 expansion!
      const verifyExpanded = expandClientTabFromStorage_(
        {
          tab_name: tabName,
          sheet_role: "client",
          row_count: compacted.totalRows,
          col_count: Number(bp.col_count) || 0,
          values_grid: compacted.storedValues,
          formulas_grid: compacted.storedFormulas,
          notes_grid: { ...compacted.storedNotes },
        },
        tabName,
        { valuesOnly: false }
      );
      const rtCheck = assertFormulaGridsMatchExact_(
        tabName,
        origExpanded.formulas_grid,
        verifyExpanded.formulas_grid
      );

      if (!rtCheck.matched) {
        roundTripErrors++;
        clErrors.push(rtCheck);
        clNewBytes += origBaseLen + origFormLen + origNotesLen;
        totalNewBaseBytes += origBaseLen;
        totalNewFormBytes += origFormLen;
        continue;
      }

      const newBaseLen = JSON.stringify(compacted.storedValues).length;
      const newFormLen = JSON.stringify(compacted.storedFormulas).length;
      const newNotesLen = JSON.stringify(compacted.storedNotes || {}).length;
      clNewBytes += newBaseLen + newFormLen + newNotesLen;
      totalNewBaseBytes += newBaseLen;
      totalNewFormBytes += newFormLen;

      if (!dryRun) {
        const updatePayload = {
          row_count: compacted.totalRows,
          base_values_grid: compacted.storedValues,
          formulas_blueprint: compacted.storedFormulas,
          notes_meta: compacted.storedNotes || {},
          blueprint_format_version: 2,
          compacted_at: nowIso,
        };
        const { error: uErr } = await supabase
          .from("pulse_client_tab_blueprints")
          .update(updatePayload)
          .eq("id", bp.id)
          .eq("client_id", cl.id);
        if (uErr) throw new Error(`Failed updating blueprint ${cl.client_name}/${tabName}: ${uErr.message}`);
        clUpdated++;
        tabsUpdated++;
      }
    }

    totalOrigBytes += clOrigBytes;
    totalNewBytes += clNewBytes;

    if (!dryRun && clUpdated > 0) {
      invalidateMasterEngineCache(cl.client_name, "client", null, { invalidateSheetContext: false });
      try {
        const { invalidateClientNativeCalcCache } = await import("./nativeClientCalcService.js");
        invalidateClientNativeCalcCache(cl.client_name);
      } catch { }
    }

    results.push({
      clientName: cl.client_name,
      tabCount: bps.length,
      updatedCount: clUpdated,
      origMB: +(clOrigBytes / 1048576).toFixed(2),
      compactedMB: +(clNewBytes / 1048576).toFixed(2),
      savedPct: clOrigBytes > 0 ? +((1 - clNewBytes / clOrigBytes) * 100).toFixed(1) : 0,
      roundTripErrors: clErrors,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    dryRun: Boolean(dryRun),
    clientsProcessed: targets.length,
    tabsProcessed,
    tabsUpdated,
    roundTripErrors,
    origMB: +(totalOrigBytes / 1048576).toFixed(2),
    compactedMB: +(totalNewBytes / 1048576).toFixed(2),
    origBaseMB: +(totalOrigBaseBytes / 1048576).toFixed(2),
    compactedBaseMB: +(totalNewBaseBytes / 1048576).toFixed(2),
    origFormMB: +(totalOrigFormBytes / 1048576).toFixed(2),
    compactedFormMB: +(totalNewFormBytes / 1048576).toFixed(2),
    savedPct: totalOrigBytes > 0 ? +((1 - totalNewBytes / totalOrigBytes) * 100).toFixed(1) : 0,
    results,
  };
}

// ============================================================================
// 5. 16-CLIENT PHASE 7D PARITY VERIFIER (`verifyRelationalCalcParity`)
// ============================================================================

function compare2DCellValues_(tabName, expectedVals, actualVals, limit = 8, eps = 1e-5) {
  const diffs = [];
  let mismatchCount = 0;
  const maxR = Math.max(expectedVals.length, actualVals.length);
  for (let r = 0; r < maxR; r++) {
    const er = expectedVals[r] || [];
    const ar = actualVals[r] || [];
    const maxC = Math.max(er.length, ar.length);
    for (let c = 0; c < maxC; c++) {
      const a = er[c] ?? "";
      const b = ar[c] ?? "";
      let same = false;
      if (typeof a === "number" && typeof b === "number") {
        same = Math.abs(a - b) <= eps;
      } else {
        same = String(a) === String(b);
      }
      if (!same) {
        mismatchCount++;
        if (diffs.length < limit) {
          diffs.push({ tab: tabName, r, c, expected: a, actual: b });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

function wipeGridEntryFormulasFull_(entry, tabName, fullCoreSet) {
  const vGrid = clone2D_(entry.values || []);
  const fGrid = clone2D_(entry.formulas || []);
  const preserved = new Map();
  const maxWipeR =
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
      fGrid.length > 350
      ? Math.min(fGrid.length, findLastActiveJobRow_(vGrid, tabName.startsWith("Conf") ? 295 : 105) + 4)
      : fGrid.length;

  for (let r = 0; r < maxWipeR; r++) {
    const rowF = fGrid[r] || [];
    for (let c = 0; c < rowF.length; c++) {
      const f = rowF[c];
      if (typeof f !== "string" || !f.startsWith("=")) continue;
      const curV = vGrid[r]?.[c];
      if (typeof curV === "string" && curV.startsWith("#REF! (Array result was not expanded")) continue;
      if (tabName === "DataForReport" && (c === 6 || r === 2)) continue;
      const refsNonCore = formulaRefsMissingSheetInSet_(f, tabName, fullCoreSet);
      const hasImportRange = /IMPORTRANGE\s*\(/i.test(f);
      if (
        (refsNonCore || hasImportRange) &&
        curV !== "" &&
        curV !== null &&
        curV !== undefined &&
        !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
      ) {
        preserved.set(`${tabName}!${r},${c}`, curV);
      }
      if (refsNonCore) continue;
      if (vGrid[r]) vGrid[r][c] = "";
    }
  }
  return { values: vGrid, formulas: fGrid, preserved };
}

/**
 * Verifies Phase 7D parity per client across:
 *   1. Confirmed incremental pass (`£0.00` / `1e-5` across all 9 Phase 5 tabs + Portal KPIs)
 *   2. OutgNotes incremental pass (`Outgoings!Row243` contractor slice + `Cash` = `1e-5`)
 *   3. In-memory V2 compaction + stripped derived tab lazy hydration (`Monthly`)
 */
export async function verifyRelationalCalcParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, client_compute_mode, financials_read_mode, client_sheet_id")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && String(c.client_name || "").toLowerCase() !== String(clientName).trim().toLowerCase()) {
      return false;
    }
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
  const fullCoreSet = new Set([...CORE_CLIENT_TABS, "REF", "AppData", "FormCheck"]);
  const todaySerial = Math.floor((Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - Date.UTC(1899, 11, 30)) / 86400000);

  const results = await mapWithConcurrency(targets, 4, async (cl) => {
    const tClientStart = Date.now();
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing client context");

      // Load raw blueprint rows once for compaction sizing + stripped V2 simulation
      const bpRows = [];
      for (let from = 0; ; from += 100) {
        const { data: rows, error: bpErr } = await supabase
          .from("pulse_client_tab_blueprints")
          .select("id, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, updated_at")
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
          .range(from, from + 99);
        if (bpErr) throw new Error(bpErr.message);
        if (!Array.isArray(rows) || rows.length === 0) break;
        bpRows.push(...rows);
        if (rows.length < 100) break;
      }

      const [allCoreRecs, reconGrids, jobsBundle, inputsBundle, finBundle] = await Promise.all([
        loadNativeClientTabRecordsBatch(ctx, CORE_CLIENT_TABS, {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        }),
        preloadClientRelationalReconBundle(ctx, { source: "db" }).catch(() => null),
        import("./relationalJobsService.js").then(({ preloadClientRelationalJobsBundle }) =>
          preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true })
        ),
        import("./relationalInputsService.js").then(({ preloadClientRelationalInputsBundle }) =>
          preloadClientRelationalInputsBundle(ctx, {
            includeSalaries: true,
            includeOutgoings: true,
            includeOutgNotes: true,
            includeNbToFind: true,
            includeBudget: true,
            includeCash: true,
          })
        ),
        preloadClientRelationalFinancialsBundle(ctx, { source: "db", includeFormulas: false }),
      ]);

      let reconGridsForCash = null;
      if (reconGrids && allCoreRecs.Cash?.formulas_grid) {
        const cashForms = [allCoreRecs.Cash.formulas_grid];
        reconGridsForCash = await extractReferencedReconGridsFromFormulas_(ctx, cashForms, { source: "db" });
      }

      // 1. BASELINE FULL 27-TAB REPLAY
      const baselineGrids = Object.create(null);
      const basePreserved = new Map();
      for (const tabName of CORE_CLIENT_TABS) {
        const rec = allCoreRecs[tabName];
        if (!rec) continue;
        if (NON_FORMULA_TABS.has(tabName)) {
          baselineGrids[tabName] = {
            values: clone2D_(rec.values_grid || []),
            formulas: clone2D_(rec.formulas_grid || rec.values_grid || []),
            notes: { ...(rec.notes_grid || {}) },
          };
          continue;
        }
        // Start Monthly baseline from clean static headers (free of historical deleted-job spill ghosts)
        const baseRecValues =
          tabName === "Monthly"
            ? stripRedundantBlueprintBaseValues_(
              "Monthly",
              rec.values_grid || [],
              rec.formulas_grid || [],
              rec.notes_grid || {}
            ).strippedValues
            : rec.values_grid || [];
        const wiped = wipeGridEntryFormulasFull_(
          { values: baseRecValues, formulas: rec.formulas_grid || [] },
          tabName,
          fullCoreSet
        );
        for (const [k, v] of wiped.preserved.entries()) basePreserved.set(k, v);
        baselineGrids[tabName] = {
          values: wiped.values,
          formulas: wiped.formulas,
          notes: { ...(rec.notes_grid || {}) },
        };
      }

      const tBase0 = Date.now();
      recalculateClientGrids(baselineGrids, {
        changedTabs: CORE_CLIENT_TABS,
        reconGrids: reconGridsForCash,
        preservedFormulaValues: basePreserved,
        todaySerial,
      });
      const baselineMs = Date.now() - tBase0;

      // Baseline preloaded evaluated map for incremental passes (mirrors persisted Phase 5 values)
      const evaluatedAsStoredRecs = Object.create(null);
      for (const [t, g] of Object.entries(baselineGrids)) {
        evaluatedAsStoredRecs[t] = {
          sheet_role: "client",
          tab_name: t,
          row_count: g.values.length,
          col_count: g.values.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
          values_grid: clone2D_(g.values),
          formulas_grid: clone2D_(g.formulas),
          notes_grid: { ...(g.notes || {}) },
        };
      }

      // 2. PHASE 7D INCREMENTAL PASS A (Confirmed change -> Phase 5 parity)
      const incConf = await evaluateIncrementalFinancialCore(ctx, ["Confirmed"], {
        preloadedRecordsByTab: evaluatedAsStoredRecs,
        reconGridsOverride: reconGridsForCash,
        todaySerial,
      });

      // 3. PHASE 7D INCREMENTAL PASS B (OutgNotes change -> Monthly contractor slice -> Outgoings!Row243 -> Cash)
      const incOutg = await evaluateIncrementalFinancialCore(ctx, ["OutgNotes"], {
        preloadedRecordsByTab: evaluatedAsStoredRecs,
        reconGridsOverride: reconGridsForCash,
        todaySerial,
      });

      const sampleMismatches = [];
      let totalMismatches = 0;

      for (const p5 of PHASE5_FINANCIAL_TABS) {
        const expVals = baselineGrids[p5]?.values || [];
        const dA = compare2DCellValues_(`Conf:${p5}`, expVals, incConf.grids?.[p5]?.values || []);
        totalMismatches += dA.mismatchCount;
        if (sampleMismatches.length < 8) sampleMismatches.push(...dA.diffs);

        const dB = compare2DCellValues_(`Outg:${p5}`, expVals, incOutg.grids?.[p5]?.values || []);
        totalMismatches += dB.mismatchCount;
        if (sampleMismatches.length < 8) sampleMismatches.push(...dB.diffs);
      }

      // 4. PORTAL HOME & PERFORMANCE PARITY CHECK
      if (baselineGrids.Dashboard?.values && baselineGrids.KeyInfo?.values && baselineGrids.Year0Data?.values) {
        const cleanId = String(ctx.clientSheetId || cl.client_name);
        const portalBaseHome = buildPortalPayloadFromGrids({
          cleanClientId: cleanId,
          clientName: cl.client_name,
          keyInfoValues: baselineGrids.KeyInfo.values,
          dashboardValues: baselineGrids.Dashboard.values,
          year0Values: baselineGrids.Year0Data.values,
        });
        const portalIncHome = buildPortalPayloadFromGrids({
          cleanClientId: cleanId,
          clientName: cl.client_name,
          keyInfoValues: incConf.grids.KeyInfo?.values || [],
          dashboardValues: incConf.grids.Dashboard?.values || [],
          year0Values: incConf.grids.Year0Data?.values || [],
        });
        const portalBasePerf = buildPortalPerformanceFromGrids({
          keyInfoValues: baselineGrids.KeyInfo.values,
          dashboardValues: baselineGrids.Dashboard.values,
          year0Values: baselineGrids.Year0Data.values,
        });
        const portalIncPerf = buildPortalPerformanceFromGrids({
          keyInfoValues: incConf.grids.KeyInfo?.values || [],
          dashboardValues: incConf.grids.Dashboard?.values || [],
          year0Values: incConf.grids.Year0Data?.values || [],
        });
        if (JSON.stringify(portalBaseHome?.kpis) !== JSON.stringify(portalIncHome?.kpis)) {
          totalMismatches++;
          sampleMismatches.push({ tab: "PortalHomeKPIs", expected: portalBaseHome?.kpis, actual: portalIncHome?.kpis });
        }
        if (JSON.stringify(portalBasePerf?.rows) !== JSON.stringify(portalIncPerf?.rows)) {
          totalMismatches++;
          sampleMismatches.push({ tab: "PortalPerformance", expected: "matched", actual: "differs" });
        }
      }

      // 5. V2 COMPACTION SIMULATION + ON-DEMAND MONTHLY LAZY HYDRATION CHECK
      let clOrigBytes = 0;
      let clCompBytes = 0;
      const compactedSimulatedRecs = Object.create(null);

      for (const bp of bpRows) {
        clOrigBytes +=
          JSON.stringify(bp.base_values_grid || []).length +
          JSON.stringify(bp.formulas_blueprint || []).length +
          JSON.stringify(bp.notes_meta || {}).length;

        const origExpanded = expandClientTabFromStorage_(
          {
            tab_name: bp.tab_name,
            sheet_role: "client",
            row_count: Number(bp.row_count) || 0,
            col_count: Number(bp.col_count) || 0,
            values_grid: Array.isArray(bp.base_values_grid) ? bp.base_values_grid : [],
            formulas_grid: Array.isArray(bp.formulas_blueprint) ? bp.formulas_blueprint : [],
            notes_grid: bp.notes_meta && typeof bp.notes_meta === "object" ? { ...bp.notes_meta } : {},
          },
          bp.tab_name,
          { valuesOnly: false }
        );
        const origCompactMeta = bp.notes_meta?.__compact_meta || null;
        const { strippedValues, notesGrid: strippedNotes } = stripRedundantBlueprintBaseValues_(
          bp.tab_name,
          origExpanded.values_grid,
          origExpanded.formulas_grid,
          origExpanded.notes_grid
        );
        const compacted = compactClientTabForStorage_(
          bp.tab_name,
          strippedValues,
          origExpanded.formulas_grid,
          strippedNotes,
          {
            useV2Formulas: true,
            compactMeta: origCompactMeta
              ? {
                totalRows: Math.max(Number(bp.row_count) || 0, origExpanded.formulas_grid.length),
                templateRowIdx: origCompactMeta.templateRowIdx,
              }
              : null,
          }
        );

        clCompBytes +=
          JSON.stringify(compacted.storedValues).length +
          JSON.stringify(compacted.storedFormulas).length +
          JSON.stringify(compacted.storedNotes || {}).length;

        const expandedV2 = expandClientTabFromStorage_(
          {
            tab_name: bp.tab_name,
            sheet_role: "client",
            row_count: compacted.totalRows,
            col_count: Number(bp.col_count) || 0,
            values_grid: compacted.storedValues,
            formulas_grid: compacted.storedFormulas,
            notes_grid: { ...compacted.storedNotes },
            updated_at: bp.updated_at || null,
          },
          bp.tab_name,
          { valuesOnly: false }
        );
        const rtErr = assertFormulaGridsMatchExact_(bp.tab_name, origExpanded.formulas_grid, expandedV2.formulas_grid);
        if (!rtErr.matched) {
          totalMismatches++;
          if (sampleMismatches.length < 8) sampleMismatches.push(rtErr);
        }

        // Re-overlay Phase 5/Phase 2/Phase 3 relational records just like `loadNativeClientTabRecordsBatch`
        if (evaluatedAsStoredRecs[bp.tab_name]) {
          if (PURE_FORMULA_DERIVED_TABS.has(bp.tab_name) && bp.tab_name !== "ConfCalcs" && bp.tab_name !== "PipeCalcs") {
            compactedSimulatedRecs[bp.tab_name] = {
              ...expandedV2,
              values_grid: clone2D_(expandedV2.values_grid),
              formulas_grid: clone2D_(expandedV2.formulas_grid),
            };
          } else if (RELATIONAL_OVERLAY_TABS.has(bp.tab_name)) {
            // `assertFormulaGridsMatchExact_` above already verified lossless V2 blueprint round-trip.
            // Preserve the Phase 2/3 relational-overlaid formulas & notes (mirroring `loadNativeClientTabRecordsBatch`),
            // so stale pre-relational blueprint formulas (e.g. replaced cells in `OutgNotes`) cannot clobber live relational rows.
            compactedSimulatedRecs[bp.tab_name] = {
              ...evaluatedAsStoredRecs[bp.tab_name],
              formulas_grid: clone2D_(evaluatedAsStoredRecs[bp.tab_name].formulas_grid),
              notes_grid: {
                ...(expandedV2.notes_grid || {}),
                ...(evaluatedAsStoredRecs[bp.tab_name].notes_grid || {}),
              },
            };
          } else {
            compactedSimulatedRecs[bp.tab_name] = {
              ...evaluatedAsStoredRecs[bp.tab_name],
              formulas_grid: expandedV2.formulas_grid,
              notes_grid: expandedV2.notes_grid,
            };
          }
        }
      }

      // Lazy-hydrate stripped Monthly from compacted/relational inputs and verify against baseline Monthly!
      if (baselineGrids.Monthly && compactedSimulatedRecs.Monthly) {
        const hydrated = await hydrateDerivedClientTabsOnDemand(ctx, ["Monthly"], {
          rawRecordsOverride: compactedSimulatedRecs,
          jobsBundleOverride: jobsBundle,
          inputsBundleOverride: inputsBundle,
          financialsBundleOverride: finBundle,
          todaySerial,
          source: "db",
        });
        const dMonthly = compare2DCellValues_(
          "LazyMonthly",
          baselineGrids.Monthly.values,
          hydrated?.Monthly?.values_grid || []
        );
        totalMismatches += dMonthly.mismatchCount;
        if (sampleMismatches.length < 8) sampleMismatches.push(...dMonthly.diffs);
      }

      const savedPct = clOrigBytes > 0 ? +((1 - clCompBytes / clOrigBytes) * 100).toFixed(1) : 0;
      return {
        clientName: cl.client_name,
        matched: totalMismatches === 0,
        mismatchCount: totalMismatches,
        sampleMismatches,
        baselineMs,
        incrementalMs: incConf.elapsedMs,
        outgContractorMs: incOutg.elapsedMs,
        origMB: +(clOrigBytes / 1048576).toFixed(2),
        compactedMB: +(clCompBytes / 1048576).toFixed(2),
        savedPct,
        _origBytes: clOrigBytes,
        _compBytes: clCompBytes,
        totalMs: Date.now() - tClientStart,
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 1,
        sampleMismatches: [],
        error: err.message || String(err),
        totalMs: Date.now() - tClientStart,
      };
    }
  });

  const totalBaselineMs = results.reduce((a, r) => a + (r.baselineMs || 0), 0);
  const totalIncrementalMs = results.reduce((a, r) => a + (r.incrementalMs || 0), 0);
  const fleetOrigBytes = results.reduce((a, r) => a + (r._origBytes || 0), 0);
  const fleetCompBytes = results.reduce((a, r) => a + (r._compBytes || 0), 0);
  for (const r of results) {
    delete r._origBytes;
    delete r._compBytes;
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const mismatchClientsCount = results.filter((r) => !r.matched && !r.error).length;

  return {
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    totalBaselineMs,
    totalIncrementalMs,
    fleetOrigBlueprintMB: +(fleetOrigBytes / 1048576).toFixed(2),
    fleetCompactedBlueprintMB: +(fleetCompBytes / 1048576).toFixed(2),
    fleetSavedPct: fleetOrigBytes > 0 ? +((1 - fleetCompBytes / fleetOrigBytes) * 100).toFixed(1) : 0,
    results,
  };
}
