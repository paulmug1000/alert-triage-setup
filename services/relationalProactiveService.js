/**
 * ============================================================================
 * PULSE PHASE 7C: TYPED RELATIONAL TRIAGE & PROACTIVE CHECKS ENGINE
 * ============================================================================
 * Eliminates virtual 2D Sheets grid reconstruction (`Confirmed!A1:CR5000`,
 * `Pipeline!A1:DD5000`, `Outgoings!A1:AZ350`, `Salaries!A1:JC203`, `InvComp`,
 * `PLComp`, `PLFromApp`, `AutoLog!A2:D200`, `KeyInfo`) on triage sweeps,
 * proactive checks, AutoLog placeholder filters, and cached option builders.
 *
 * Preloads typed normalized Postgres rows directly per client with strict
 * `client_id` isolation, 1000-row pagination, and 100% verbatim logic parity
 * gated behind `clients.proactive_exec_mode` (`grid_virtual | shadow | relational`).
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache } from "./masterEngineService.js";
import { getSheetsClient } from "./sheetsClient.js";
import { checkAllGASLocks } from "./sharedHelpers.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { DEFAULT_STALE_PUSH_DAYS, parseStalePushDays, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, formatInvoiceRefForDisplay } from "../utils/helpers.js";
import { buildPayrollOverrideSignature, computeStandingFutureSheetOverrideMap } from "../utils/salariesPeriodUtils.js";
import { buildInvCompLeftRows } from "./relationalComparisonEngine.js";
import { checkPhase12Stage2SchemaStatus, readEntityMetaField } from "./phase12SchemaStatus.js";
import { projectPhase8ModelToTabGrid, buildCanonicalJobTabHeaderRow, buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import {
  extractUncappedQuarantinedPlCategories_,
  buildOrderedPlFromAppColA_,
  isInvoicePlaceholderActiveFromEntities,
  isExpensePlaceholderActiveFromEntities,
} from "./proactiveEntityChecks.js";
import {
  loadTenantKeyInfo,
  computeFyCalendar,
  MONTHLY_36_BAND_COLS,
} from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  buildLegacyGasLocksRowFromFlags,
  readRelationalSequenceLocksForClient,
} from "./automators/sequenceLockService.js";
import {
  buildClientHeaderYmLookups,
  convertYmMapToColMap,
  convertSalariesSemanticMapToColMap,
} from "./phase8BridgeLayoutService.js";
import {
  checkRetainerInvoices_,
  checkCRMWipe_,
  checkCrmSyncBlocked_,
  checkCrmIllegalDataCorrections_,
  checkCrmOverrides_,
  checkRevenueMismatch_,
  checkDirectCostsMismatch_,
  checkPipelineConfirmedOverlap_,
  checkRetainerShrinkBlocked_,
  checkRetainerScheduleAnomalies_,
  checkCreditAdjustedRetainerInvoices_,
  checkSheetBridgeRetainerEdits_,
  checkDuplicateConfirmedJobs_,
  checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_,
  checkDeletedInvoices_,
  checkJobStructureErrors_,
  checkDeletedExpenses_,
  checkUnreceivedExpenses_,
  checkAutoLogErrors_,
  checkAutoLogInfiniteLoops_,
  checkStaleUnreconGapExpenses_,
  checkRetroactiveOutgoingsChanges_,
  checkQuarantinedPLCategories_,
  checkPartPaidBalances_,
  checkSalaryForecastInActualMonth_,
  checkExternalSheetSyncErrors_,
  checkAccountingCrossCheckDrift_,
  checkUnallocatedCreditNotes_,
  checkUnlinkedCommissionPayees_,
  checkPayableCommissionsOnClientPayment_,
  checkStaleCashReconCarryovers_,
  checkUnconfiguredInitialTaxPlaceholders_,
  checkSubZeroCashDips_,
  checkTaxPotShortfalls_,
  checkPendingYeJournals_,
  checkFixedDepreciationActuals_,
  checkClosedMonthDateChanges_,
  deduplicateProactiveJobAlerts_,
} from "./proactiveChecks.js";
import { hasActiveCrmIntegration, isActiveClientRow, isPlaceholderInvoice, isPlaceholderExpense } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalProactiveService.js must never run in browser code.");
}

export const VALID_PROACTIVE_EXEC_MODES = Object.freeze(["grid_virtual", "shadow", "relational"]);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INV_SLOT_DEFS = Object.freeze({
  Confirmed: [
    { startCol: 41, colCount: 7 },
    { startCol: 48, colCount: 7 },
    { startCol: 55, colCount: 7 },
  ],
  Pipeline: [
    { startCol: 41, colCount: 7 },
    { startCol: 48, colCount: 7 },
    { startCol: 55, colCount: 5 },
  ],
});
const EXP_SLOT_DEFS = Object.freeze([
  { startCol: 75, colCount: 7 },
  { startCol: 82, colCount: 7 },
  { startCol: 89, colCount: 7 },
]);
const OUTGOINGS_MONTHLY_COLS = Object.freeze([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

let _cachedMigration0025Sql = null;
let _phase7cSchemaCache = { value: null, expiresAt: 0 };

export function readMigration0025Sql() {
  if (_cachedMigration0025Sql !== null) return _cachedMigration0025Sql;
  try {
    const p = path.join(process.cwd(), "supabase", "migrations", "0025_phase7c_relational_proactive.sql");
    _cachedMigration0025Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0025Sql = "";
  }
  return _cachedMigration0025Sql;
}

export async function checkPhase7cProactiveSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _phase7cSchemaCache.value && now < _phase7cSchemaCache.expiresAt) {
    return _phase7cSchemaCache.value;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { schemaReady: false, modeColReady: false, migrationSql: readMigration0025Sql() };
  }

  const status = {
    schemaReady: true,
    modeColReady: true,
    migrationSql: readMigration0025Sql(),
  };
  _phase7cSchemaCache = { value: status, expiresAt: now + 30000 };
  return status;
}

export async function getPhase7cProactiveStatus() {
  const schema = await checkPhase7cProactiveSchemaStatus();
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      schemaReady: false,
      migrationSql: schema.migrationSql,
      totalClients: 0,
      relationalCount: 0,
      shadowCount: 0,
      gridVirtualCount: 0,
    };
  }

  const { data: clients } = await supabase
    .from("clients")
    .select("client_name, metadata");

  let relationalCount = 0;
  let shadowCount = 0;
  let gridVirtualCount = 0;
  for (const c of clients || []) {
    const mode = String(c?.metadata?.proactive_exec_mode || "relational")
      .trim()
      .toLowerCase();
    if (mode === "relational") relationalCount++;
    else if (mode === "shadow") shadowCount++;
    else gridVirtualCount++;
  }

  return {
    schemaReady: schema.schemaReady,
    migrationSql: schema.migrationSql,
    totalClients: (clients || []).length,
    relationalCount,
    shadowCount,
    gridVirtualCount,
  };
}

async function fetchAllPages_(buildQuery, pageSize = 1000) {
  const all = [];
  const seenIds = new Set();
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await buildQuery().range(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message || "Paginated query failed");
    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      if (row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      all.push(row);
    }
    if (rows.length < pageSize) break;
  }
  return all;
}

function getGridCell_(grid, r0, c0) {
  if (!Array.isArray(grid) || !Array.isArray(grid[r0])) return "";
  const v = grid[r0][c0];
  return v === null || v === undefined ? "" : v;
}

function isNonEmptyCell_(v) {
  return v !== "" && v !== null && v !== undefined;
}

function setSparseCell_(grid, r0, c0, val) {
  if (r0 < 0 || c0 < 0) return;
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val === null || val === undefined ? "" : val;
}

function trimGridRows_(grid) {
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r];
    if (!Array.isArray(row)) {
      grid[r] = [];
      continue;
    }
    let end = row.length;
    while (end > 0 && (row[end - 1] === "" || row[end - 1] === null || row[end - 1] === undefined)) {
      end--;
    }
    if (end !== row.length) grid[r] = row.slice(0, end);
  }
  while (
    grid.length > 0 &&
    (!Array.isArray(grid[grid.length - 1]) || grid[grid.length - 1].length === 0)
  ) {
    grid.pop();
  }
  return grid;
}

function buildJobsSparseGrid_({
  tabName,
  headerRow,
  jobs = [],
  invoicesByJobId,
  expensesByJobId,
  retainerPeriodsByJobId = null,
  seriesById = null,
  bridgeLayoutByEntityKey = null,
}) {
  const maxCols = tabName === "Pipeline" ? 108 : 96;
  const cleanHeader =
    Array.isArray(headerRow) && headerRow.length > 0
      ? headerRow.slice(0, maxCols).map((v) => (v === null || v === undefined ? "" : v))
      : ["Client", "Job name", "Project code"];

  const { valuesGrid } = projectPhase8ModelToTabGrid({
    tabName,
    jobs,
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    seriesById,
    bridgeLayoutByEntityKey,
    baseValuesGrid: [cleanHeader],
  });

  if (!Array.isArray(valuesGrid[0]) || valuesGrid[0].length === 0) {
    valuesGrid[0] = cleanHeader;
  } else {
    valuesGrid[0] = valuesGrid[0].slice(0, maxCols);
  }
  return trimGridRows_(valuesGrid);
}

function buildSeedMetaGrid_(headerRows = [], minRows = 0, extraCells = []) {
  const grid = Array.from({ length: Math.max(minRows, headerRows.length) }, () => []);
  for (let r = 0; r < headerRows.length; r++) {
    grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
  }
  for (const item of extraCells || []) {
    if (!item || typeof item.r !== "number" || typeof item.c !== "number") continue;
    while (grid.length <= item.r) grid.push([]);
    while (grid[item.r].length <= item.c) grid[item.r].push("");
    grid[item.r][item.c] = item.v;
  }
  return grid;
}

function addActiveInvRefVariants_(set, val) {
  const s = String(val ?? "").replace(/^'/, "").trim().toLowerCase();
  if (!s) return;
  set.add(s);
  const noHash = s.replace(/^#/, "");
  if (noHash) {
    set.add(noHash);
    if (/^\d+$/.test(noHash)) {
      const noZeros = noHash.replace(/^0+(?=\d)/, "");
      if (noZeros) set.add(noZeros);
    }
  }
}

/**
 * Builds both the date-windowed `InvComp` candidate rows and the full set of
 * active (non-deleted, non-voided) formatted & raw invoice references across
 * all `accounting_invoices` rows regardless of `InvComp!A2` lookback cutoff.
 */
export function buildInvCompCandidatesAndActiveRefs_(syncCfg, accountingInvoices = [], { tki = null } = {}) {
  if (!syncCfg || !Array.isArray(accountingInvoices) || accountingInvoices.length === 0) {
    return { invCompCandidateRows: [], activeAccountingInvRefs: new Set() };
  }
  const invAppMeta = syncCfg.inv_app_list_meta || {};
  const invCompCtrl = syncCfg.inv_comp_controls || {};
  const invAppListSeed = buildSeedMetaGrid_(invAppMeta.headerRows, invAppMeta.rowCount || 3, invAppMeta.extraCells);
  const invCompSeed = buildSeedMetaGrid_(invCompCtrl.headerRows, invCompCtrl.rowCount || 5, invCompCtrl.extraCells);

  const leftSide = buildInvCompLeftRows({
    masterBundle: {
      config: { inv_headers: Array.isArray(syncCfg.inv_headers) ? syncCfg.inv_headers : [] },
      accountingInvoices,
    },
    tenantKeyInfo: tki,
    invAppListSeed,
    invCompSeed,
  });

  const activeAccountingInvRefs = new Set();
  const dispRule = String(tki?.automation_config?.invoiceNumberFormatting || "").trim();
  for (const obj of leftSide.buSourceObjects || []) {
    const st = String(obj?.cells?.[9] ?? "").trim().toLowerCase();
    if (st === "deleted" || st === "voided") continue;
    addActiveInvRefVariants_(activeAccountingInvRefs, obj?.cells?.[5]);
    addActiveInvRefVariants_(activeAccountingInvRefs, obj?.rawInvoiceNo);
    if (dispRule && dispRule.toLowerCase() !== "full") {
      addActiveInvRefVariants_(
        activeAccountingInvRefs,
        formatInvoiceRefForDisplay(obj?.rawInvoiceNo || obj?.cells?.[5], dispRule)
      );
    }
  }

  if (leftSide.isOff || !Array.isArray(leftSide.leftBaseObjs)) {
    return { invCompCandidateRows: [], activeAccountingInvRefs };
  }
  const invCompCandidateRows = leftSide.leftBaseObjs.map((obj, rIdx) => {
    const row0 = 5 + rIdx;
    return (obj.mapped || []).map((v, cIdx) => {
      const formatted = formatCellForDisplay("master", "InvComp", row0, cIdx, v);
      return formatted === null || formatted === undefined ? "" : String(formatted);
    });
  });

  return { invCompCandidateRows, activeAccountingInvRefs };
}

function buildInvCompCandidateRows_(syncCfg, accountingInvoices = []) {
  return buildInvCompCandidatesAndActiveRefs_(syncCfg, accountingInvoices).invCompCandidateRows;
}

function buildOutgoingsRowData_(headerRow = [], outgoingItems = [], outLookup = null) {
  const rowCount = Math.max(2, outgoingItems.reduce((m, it) => Math.max(m, Number(it.sheet_row_num) || 0), 0));
  const rowData = Array.from({ length: Math.min(350, rowCount) }, () => ({ values: [] }));

  const setOutgCell = (r0, c0, formattedVal, noteVal = "") => {
    if (r0 < 0 || r0 >= 350 || c0 < 0 || c0 >= 52) return;
    while (rowData.length <= r0) rowData.push({ values: [] });
    const rowVals = rowData[r0].values;
    while (rowVals.length <= c0) rowVals.push({});
    const cellObj = {};
    if (formattedVal !== "" && formattedVal !== null && formattedVal !== undefined) {
      cellObj.formattedValue = String(formattedVal);
    }
    if (noteVal) cellObj.note = String(noteVal);
    rowVals[c0] = cellObj;
  };

  for (let c = 0; c < Math.min(52, (headerRow || []).length); c++) {
    const fVal = formatCellForDisplay("client", "Outgoings", 0, c, headerRow[c]);
    if (isNonEmptyCell_(fVal)) setOutgCell(0, c, fVal, "");
  }

  const pinnedRows = [];
  const unpinnedItems = [];
  const occupiedRows = new Set();
  for (const it of outgoingItems || []) {
    const r0 = it.sheet_row_num !== null && it.sheet_row_num !== undefined ? Number(it.sheet_row_num) - 1 : NaN;
    if (Number.isInteger(r0) && r0 >= 1 && r0 < 350) {
      occupiedRows.add(r0);
      pinnedRows.push({ it, r0 });
    } else if (it.sheet_row_num == null) {
      unpinnedItems.push(it);
    }
  }
  const sectionRanges = {
    contractor: [12, 109],
    making_up_cos: [110, 110],
    dividend: [117, 118],
    expense: [125, 223],
    non_op_income: [261, 271],
    non_op_expense: [281, 291],
  };
  const placedItems = [...pinnedRows];
  for (const it of unpinnedItems) {
    const sec = String(it.section || "expense").trim().toLowerCase();
    const [rMin, rMax] = sectionRanges[sec] || [125, 223];
    let slot = -1;
    for (let cand = rMin; cand <= rMax; cand++) {
      if (!occupiedRows.has(cand)) {
        slot = cand;
        break;
      }
    }
    if (slot !== -1) {
      occupiedRows.add(slot);
      placedItems.push({ it, r0: slot });
    }
  }

  for (const { it, r0 } of placedItems) {
    if (!Number.isInteger(r0) || r0 < 1 || r0 >= 350) continue;
    const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const semMonthly =
      it.monthly_ym_amounts &&
        typeof it.monthly_ym_amounts === "object" &&
        Object.keys(it.monthly_ym_amounts).length > 0 &&
        outLookup?.ymToCol
        ? convertYmMapToColMap(it.monthly_ym_amounts, outLookup.ymToCol)
        : null;
    const monthlyAmounts = {
      ...(it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {}),
      ...(semMonthly || {}),
    };
    const cellNotes = { ...(it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {}) };
    if (it.field_notes && typeof it.field_notes === "object") {
      if (it.field_notes.name && !cellNotes["0"]) cellNotes["0"] = String(it.field_notes.name);
      if (outLookup?.ymToCol) {
        for (const [fnKey, fnVal] of Object.entries(it.field_notes)) {
          if (!fnVal || PROTOTYPE_KEYS.has(fnKey)) continue;
          const ymKey = fnKey.startsWith("ym:") ? fnKey.slice(3) : null;
          const colIdx = ymKey ? outLookup.ymToCol.get(ymKey) : undefined;
          if (Number.isInteger(colIdx) && !cellNotes[String(colIdx)]) {
            cellNotes[String(colIdx)] = String(fnVal);
          }
        }
      }
    }

    const nameRaw = Object.prototype.hasOwnProperty.call(rawScalars, "0") ? rawScalars["0"] : it.name;
    if (isNonEmptyCell_(nameRaw) || cellNotes["0"]) {
      setOutgCell(r0, 0, nameRaw, cellNotes["0"] || "");
    }

    for (const c of OUTGOINGS_MONTHLY_COLS) {
      const k = String(c);
      if (PROTOTYPE_KEYS.has(k)) continue;
      const val = Object.prototype.hasOwnProperty.call(monthlyAmounts, k) ? monthlyAmounts[k] : "";
      const note = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (!isNonEmptyCell_(val) && !note) continue;
      const fmtVal = isNonEmptyCell_(val) ? formatCellForDisplay("client", "Outgoings", r0, c, val) : "";
      setOutgCell(r0, c, fmtVal, note);
    }
  }

  return rowData;
}

export function buildSalaryCheckData_({
  salHeaderRow = [],
  outgHeaderRow = [],
  employees = [],
  perfRows = [],
  outgoingItems = [],
  salLookup = null,
  outLookup = null,
}) {
  const employeesRows = Array.from({ length: 50 }, () => []);
  const actualsRows = Array.from({ length: 50 }, () => []);
  const salForecast = Array.from({ length: 50 }, () => []);
  const employeeMetaBySlot = Array.from({ length: 50 }, () => null);

  const pinnedEmps = [];
  const unpinnedEmps = [];
  for (const emp of employees || []) {
    const idx = emp.sheet_row_num !== null && emp.sheet_row_num !== undefined ? Number(emp.sheet_row_num) - 4 : NaN;
    if (Number.isInteger(idx) && idx >= 0 && idx < 50) {
      pinnedEmps.push({ emp, idx });
    } else {
      unpinnedEmps.push(emp);
    }
  }
  const usedSlots = new Set(pinnedEmps.map((p) => p.idx));
  const placedEmps = [...pinnedEmps];
  let nextSlot = 0;
  for (const emp of unpinnedEmps) {
    while (nextSlot < 50 && usedSlots.has(nextSlot)) nextSlot++;
    if (nextSlot >= 50) break;
    usedSlots.add(nextSlot);
    placedEmps.push({ emp, idx: nextSlot });
    nextSlot++;
  }

  /** @type {Map<string, Map<string, string>>} */
  const untaggedOverrideSigsByEmp = new Map();
  const placedEntries = [];
  const allSalYms =
    salLookup?.baseYmToCol instanceof Map ? Array.from(salLookup.baseYmToCol.keys()) : [];

  for (const { emp, idx } of placedEmps) {
    const rawRowNum = emp.sheet_row_num !== null && emp.sheet_row_num !== undefined ? Number(emp.sheet_row_num) : NaN;
    employeeMetaBySlot[idx] = {
      employeeUuid: emp.id || null,
      sheetRow: Number.isInteger(rawRowNum) && rawRowNum >= 4 && rawRowNum <= 53 ? rawRowNum : null,
    };

    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
    const semOverrides =
      emp.monthly_ym_overrides &&
        typeof emp.monthly_ym_overrides === "object" &&
        Object.keys(emp.monthly_ym_overrides).length > 0 &&
        salLookup
        ? convertSalariesSemanticMapToColMap(emp.monthly_ym_overrides, salLookup)
        : null;
    const semForecasts =
      emp.monthly_ym_forecasts &&
        typeof emp.monthly_ym_forecasts === "object" &&
        Object.keys(emp.monthly_ym_forecasts).length > 0 &&
        salLookup
        ? convertSalariesSemanticMapToColMap(emp.monthly_ym_forecasts, salLookup)
        : null;
    const monthlyOverrides = {
      ...(emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {}),
      ...(semOverrides || {}),
    };
    const monthlyForecasts = {
      ...(emp.monthly_forecasts && typeof emp.monthly_forecasts === "object" ? emp.monthly_forecasts : {}),
      ...(semForecasts || {}),
    };
    const hasNonMetaScalars = Object.keys(rawScalars).some((k) => !k.startsWith("_"));
    const useScalarFallback = !hasNonMetaScalars && Object.keys(monthlyOverrides).length === 0;

    const rawFcOv = readEntityMetaField(emp, "_forecastOverrideMonths");
    const fcOvMap = rawFcOv && typeof rawFcOv === "object" ? rawFcOv : null;
    const forecastOverrideCols = new Set();
    if (fcOvMap && salLookup?.baseYmToCol instanceof Map) {
      for (const ym of Object.keys(fcOvMap)) {
        if (PROTOTYPE_KEYS.has(ym)) continue;
        const baseCol = salLookup.baseYmToCol.get(ym);
        if (Number.isInteger(baseCol) && baseCol >= 11) {
          for (let sub = 0; sub < 7; sub++) {
            forecastOverrideCols.add(baseCol + sub);
          }
        }
      }
    }

    if (salLookup?.baseYmToCol instanceof Map) {
      const empSigMap = new Map();
      for (const [ym, baseCol] of salLookup.baseYmToCol.entries()) {
        if (!Number.isInteger(baseCol) || baseCol < 11) continue;
        if (fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, ym)) continue;
        const raw7 = [0, 1, 2, 3, 4, 5, 6].map((sub) => monthlyOverrides[String(baseCol + sub)]);
        if (raw7.some((v) => isNonEmptyCell_(v) && String(v).trim() !== "")) {
          empSigMap.set(ym, buildPayrollOverrideSignature(raw7));
        }
      }
      if (empSigMap.size > 0) untaggedOverrideSigsByEmp.set(`slot:${idx}`, empSigMap);
    }

    placedEntries.push({ emp, idx, rawScalars, useScalarFallback, monthlyOverrides, monthlyForecasts, forecastOverrideCols });
  }

  const inferredStandingFutureOverrides = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: untaggedOverrideSigsByEmp,
    allIsoMonths: allSalYms,
  });

  for (const { emp, idx, rawScalars, useScalarFallback, monthlyOverrides, monthlyForecasts, forecastOverrideCols } of placedEntries) {
    if (salLookup?.baseYmToCol instanceof Map) {
      for (const [ym, baseCol] of salLookup.baseYmToCol.entries()) {
        if (!Number.isInteger(baseCol) || baseCol < 11) continue;
        if (inferredStandingFutureOverrides.has(`slot:${idx}::${ym}`)) {
          for (let sub = 0; sub < 7; sub++) {
            forecastOverrideCols.add(baseCol + sub);
          }
        }
      }
    }

    const scalarFallback = {
      0: emp.employee_name || "",
      1: emp.role_title || "",
      2: emp.fte_salary ?? "",
      3: emp.fte ?? "",
      4: emp.start_date || "",
      5: emp.end_date || "",
      6: emp.delivery_pct ?? "",
      7: emp.student_loan_plan || "",
      8: emp.pension_pct || "",
    };

    const eRow = employeesRows[idx];
    for (let c = 0; c <= 8; c++) {
      const k = String(c);
      const val = Object.prototype.hasOwnProperty.call(rawScalars, k)
        ? rawScalars[k]
        : useScalarFallback
          ? scalarFallback[c]
          : "";
      eRow[c] = val === null || val === undefined ? "" : val;
    }

    const aRow = actualsRows[idx];
    for (const [k, v] of Object.entries(monthlyOverrides)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && c >= 11 && !forecastOverrideCols.has(c) && isNonEmptyCell_(v)) {
        aRow[c - 11] = v;
      }
    }

    const fRow = salForecast[idx];
    for (const [k, v] of Object.entries(monthlyForecasts)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && c >= 11 && isNonEmptyCell_(v)) {
        fRow[c - 11] = v;
      }
    }
  }

  const contractorsRows = Array.from({ length: 101 }, () => []);
  const pinnedContrItems = [];
  const unpinnedContrItems = [];
  const occupiedContrIdx = new Set();
  for (const it of outgoingItems || []) {
    const rIdx = it?.sheet_row_num !== null && it?.sheet_row_num !== undefined ? Number(it.sheet_row_num) - 12 : NaN;
    if (Number.isInteger(rIdx) && rIdx >= 1 && rIdx < 101) {
      occupiedContrIdx.add(rIdx);
      pinnedContrItems.push({ it, rIdx });
    } else if (it?.sheet_row_num == null && (String(it.section || "").toLowerCase() === "contractor" || String(it.section || "").toLowerCase() === "making_up_cos")) {
      unpinnedContrItems.push(it);
    }
  }
  const placedContr = [...pinnedContrItems];
  for (const it of unpinnedContrItems) {
    let freeIdx = -1;
    for (let cand = 1; cand <= 98; cand++) {
      if (!occupiedContrIdx.has(cand)) {
        freeIdx = cand;
        break;
      }
    }
    if (freeIdx !== -1) {
      occupiedContrIdx.add(freeIdx);
      placedContr.push({ it, rIdx: freeIdx });
    }
  }
  for (const { it, rIdx } of placedContr) {
    if (!Number.isInteger(rIdx) || rIdx < 0 || rIdx >= 101) continue;
    const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const semMonthly =
      it.monthly_ym_amounts &&
        typeof it.monthly_ym_amounts === "object" &&
        Object.keys(it.monthly_ym_amounts).length > 0 &&
        outLookup?.ymToCol
        ? convertYmMapToColMap(it.monthly_ym_amounts, outLookup.ymToCol)
        : null;
    const monthlyAmounts = {
      ...(it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {}),
      ...(semMonthly || {}),
    };
    const rowArr = contractorsRows[rIdx];
    rowArr[0] = Object.prototype.hasOwnProperty.call(rawScalars, "0") ? rawScalars["0"] : (it.name || "");
    for (const [k, v] of Object.entries(monthlyAmounts)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && c >= 0 && c < 52 && isNonEmptyCell_(v)) {
        rowArr[c] = v;
      }
    }
  }

  const row1 = perfRows.find((r) => Number(r.row_index) === 1);
  const row2 = perfRows.find((r) => Number(r.row_index) === 2);

  return {
    salHeaderRow: Array.isArray(salHeaderRow) ? salHeaderRow : [],
    employeesRows,
    actualsRows,
    salForecast,
    employeeMetaBySlot,
    perfHeaderRow: Array.isArray(row1?.raw_row) ? row1.raw_row : [],
    perfStatusRow: Array.isArray(row2?.raw_row) ? row2.raw_row : [],
    outgHeaderRow: Array.isArray(outgHeaderRow) ? outgHeaderRow : [],
    contractorsRows,
  };
}

const RETAINER_PERIOD_SELECT_COLS =
  "id, client_id, client_name, tab_type, retainer_series_id, job_id, period_index, period_ym, customer_name, job_name, project_code, start_date, end_date, revenue, direct_costs, vat_applicable, job_type, product_line, likelihood_pct, field_formulas, field_notes, metadata, semantic_formulas";
const RETAINER_SERIES_SELECT_COLS =
  "id, client_id, client_name, tab_type, series_type, series_key, customer_name, series_name, project_code, lead_source, product_line, vat_applicable, base_revenue, base_direct_costs, billing_interval_months, invoice_send_day, start_date, end_date, no_end_date, metadata";
const PULSE_JOBS_SELECT_COLS =
  "id, tab_type, sort_order, retainer_series_id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, date_confirmed, lead_source, recharged_expenses, uneven_split, revenue, direct_costs, vat_applicable, job_type, product_line, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, is_job_costing, jc_start_date, jc_end_date, jc_fixed_variable, jc_job_revenue, jc_likelihood_input, jc_contractor_costs, jc_external_costs, jc_prop_succ_fee_pct, jc_prop_succ_fee_rec, jc_inv_no, raw_scalars, extra_fields, custom_formulas, field_formulas, cell_notes, field_notes";
const JOB_INVOICES_SELECT_COLS =
  "id, job_id, retainer_period_id, accounting_invoice_id, row_offset, slot_index, slot_order, is_placeholder, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, raw_cells, custom_formulas, field_formulas, cell_notes, field_notes";
const JOB_EXPENSES_SELECT_COLS =
  "id, job_id, retainer_period_id, row_offset, slot_index, slot_order, is_placeholder, description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, raw_cells, custom_formulas, field_formulas, cell_notes, field_notes";
const BRIDGE_LAYOUT_SELECT_COLS =
  "tab_name, entity_type, entity_id, sheet_row_num, row_offset, slot_index, child_row_count, sheet_cell_formulas, sheet_cell_notes";
const EMPLOYEES_SELECT_COLS =
  "id, sheet_row_num, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, monthly_forecasts, monthly_ym_forecasts, field_notes, raw_scalars";
const OUTGOING_ITEMS_SELECT_COLS =
  "id, sheet_row_num, section, name, raw_scalars, monthly_amounts, monthly_ym_amounts, cell_notes, field_notes";
const CONTRACTOR_ENTRIES_SELECT_COLS =
  "id, outgoing_item_id, entry_type, sheet_row_num, sheet_col_idx, period_ym, block_order, external_app_id, amount, status, received_date, payment_date, description, is_placeholder, raw_block";

/**
 * Preloads typed relational data for a single client across all proactive/triage
 * domains with zero full-tab blueprint downloads and zero virtual Sheets calls.
 */
export async function preloadClientRelationalProactiveBundle(
  ctxOrClientName,
  {
    includeMasterMeta = true,
    includeJobs = true,
    includeInputs = true,
    includeFinancials = true,
    includeInvoices = true,
    includePl = true,
  } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });

  if (!ctx?.clientId) {
    throw new Error(`Client "${String(ctxOrClientName || "")}" could not be resolved in Supabase.`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const isPureRel = ctx.phase9CalcMode === "pure_relational";

  let plCompLoadFailed = false;
  // Wave 1 (6 queries): master meta, schedules, logs, jobs & retainer periods
  const [
    syncCfgLoaded,
    schedRes,
    autoLogRes,
    jobsRows,
    retainerPeriodRows,
    seriesRowsRes,
  ] = await Promise.all([
    includeMasterMeta || includeInvoices
      ? loadTenantConnectorConfig(ctx, { supabase, throwOnError: true })
      : Promise.resolve(null),
    includeMasterMeta
      ? supabase
        .from("sync_schedules")
        .select("flags")
        .eq("client_id", ctx.clientId)
        .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    includeMasterMeta
      ? supabase
        .from("pulse_automation_logs")
        .select("raw_timestamp_cell, timestamp_display, category, summary, details")
        .eq("client_id", ctx.clientId)
        .order("sort_seq", { ascending: false })
        .order("id", { ascending: false })
        .limit(199)
      : Promise.resolve({ data: [], error: null }),
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_jobs")
          .select(PULSE_JOBS_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("sort_order", { ascending: true })
          .order("sheet_row_num", { ascending: true, nullsFirst: false })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_retainer_periods")
          .select(RETAINER_PERIOD_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("period_index", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_retainer_series")
          .select(RETAINER_SERIES_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
  ]);

  // Wave 2 (6 queries): job slots, layout map, employees, outgoings & contractor entries
  const [
    invRows,
    expRows,
    bridgeLayoutRows,
    empRows,
    outgRows,
    contrEntryRows,
    jobCommRows,
  ] = await Promise.all([
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_job_invoices")
          .select(JOB_INVOICES_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("slot_order", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_job_expenses")
          .select(JOB_EXPENSES_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("slot_order", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeJobs
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select(BRIDGE_LAYOUT_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("id", { ascending: true })
      ).catch(() => [])
      : Promise.resolve([]),
    includeFinancials
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_employees")
          .select(EMPLOYEES_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeInputs || includeFinancials
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_outgoing_items")
          .select(OUTGOING_ITEMS_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeInputs || includeFinancials
      ? fetchAllPages_(() =>
        supabase
          .from("pulse_contractor_entries")
          .select(CONTRACTOR_ENTRIES_SELECT_COLS)
          .eq("client_id", ctx.clientId)
          .order("block_order", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeJobs
      ? (async () => {
        try {
          return await fetchAllPages_(() =>
            supabase
              .from("pulse_job_commissions")
              .select("id, job_id, retainer_series_id, calc_basis, rate_pct, payee_display_name")
              .eq("client_id", ctx.clientId)
              .order("id", { ascending: true })
          );
        } catch {
          return [];
        }
      })()
      : Promise.resolve([]),
  ]);

  // Wave 3 (5 queries): rollups, statements, accounting invoices, P&L & KeyInfo
  const [
    nbRollupsRes,
    perfRowsRes,
    accInvRows,
    plLinesRows,
    tkiLoaded,
  ] = await Promise.all([
    includeInputs || includeFinancials
      ? supabase
        .from("pulse_nb_to_find")
        .select("reconciled_rollups, salaries_rollups, outgoings_rollups, budget_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    includeFinancials
      ? supabase
        .from("pulse_financial_statements")
        .select("row_index, raw_row")
        .eq("client_id", ctx.clientId)
        .eq("statement_type", "performance")
        .in("row_index", [1, 2])
      : Promise.resolve({ data: [], error: null }),
    includeInvoices
      ? (async () => {
        const p12Status = await checkPhase12Stage2SchemaStatus({ supabase }).catch(() => ({ creditNoteMetaReady: false }));
        const acctInvSelectCols = p12Status?.creditNoteMetaReady
          ? "id, external_id, sort_order, sheet_row_num, record_kind, invoice_type, contact_name, description, invoice_number, reference, amount_due, amount_paid, issue_date, due_date, status, sent_to_contact, fully_paid_date, total, sub_total, tax_total, currency_code, currency_rate, recharged_amount, line_items, credit_note_meta, raw_row"
          : "id, external_id, sort_order, sheet_row_num, record_kind, invoice_type, contact_name, description, invoice_number, reference, amount_due, amount_paid, issue_date, due_date, status, sent_to_contact, fully_paid_date, total, sub_total, tax_total, currency_code, currency_rate, recharged_amount, line_items, raw_row";
        return fetchAllPages_(() =>
          supabase
            .from("accounting_invoices")
            .select(acctInvSelectCols)
            .eq("client_id", ctx.clientId)
            .eq("record_kind", "invoice")
            .order("sort_order", { ascending: true, nullsFirst: false })
            .order("sheet_row_num", { ascending: true })
            .order("id", { ascending: true })
        );
      })()
      : Promise.resolve([]),
    includePl
      ? fetchAllPages_(() =>
        supabase
          .from("accounting_pl_lines")
          .select("id, sort_order, sheet_row_num, source_tab, row_kind, account_name, monthly_amounts, raw_row")
          .eq("client_id", ctx.clientId)
          .order("sort_order", { ascending: true, nullsFirst: false })
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      )
      : Promise.resolve([]),
    includeMasterMeta || includeJobs || includeInputs || includeFinancials
      ? loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (autoLogRes?.error) throw new Error(`Failed loading pulse_automation_logs: ${autoLogRes.error.message}`);
  if (/** @type {any} */ (empRows)?.error) throw new Error(`Failed loading pulse_employees: ${/** @type {any} */ (empRows).error.message}`);
  if (/** @type {any} */ (outgRows)?.error) throw new Error(`Failed loading pulse_outgoing_items: ${/** @type {any} */ (outgRows).error.message}`);
  if (perfRowsRes?.error) throw new Error(`Failed loading performance header rows: ${perfRowsRes.error.message}`);

  const syncCfg = syncCfgLoaded || null;
  const automationLogEntries = [];
  let masterMeta = null;
  if (includeMasterMeta) {
    const gasLocksRow = buildLegacyGasLocksRowFromFlags(schedRes?.data?.flags || {});
    const crmTool = String(tkiLoaded?.crm_tool || "").trim();
    const accountingTool = String(tkiLoaded?.accounting_tool || "").trim();
    const crmMode = String(tkiLoaded?.crm_drives || "").trim();
    const revFocus = String(tkiLoaded?.revenue_or_income_mode || "Revenue").trim() || "Revenue";
    const rawDcMode = String(tkiLoaded?.direct_costs_mode || "Contractors").trim() || "Contractors";
    const trackerStartRaw = String(tkiLoaded?.fy_start_date ?? "");
    const contractorsList = (Array.isArray(tkiLoaded?.contractor_categories) ? tkiLoaded.contractor_categories : [])
      .map((v) => String(v || "").trim())
      .filter(Boolean);
    const passThroughList = (Array.isArray(tkiLoaded?.passthrough_categories) ? tkiLoaded.passthrough_categories : [])
      .map((v) => String(v || "").trim())
      .filter(Boolean);
    const spObj = syncCfg?.script_properties && typeof syncCfg.script_properties === "object"
      ? syncCfg.script_properties
      : {};
    const gasScriptProps = [["Key", "Value"], ...Object.entries(spObj).map(([k, v]) => [k, String(v ?? "")])];
    const retMode = String(tkiLoaded?.date_adjustment_rules?.retainerDur || "Raw date rounding").trim() || "Raw date rounding";
    const autoLog = (autoLogRes?.data || []).map((row) => {
      const rawTs = row.raw_timestamp_cell;
      let tsVal = "";
      if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
        tsVal = String(formatCellForDisplay("master", "AutoLog", 1, 0, rawTs) ?? "");
      } else if (rawTs !== null && rawTs !== undefined && String(rawTs).trim() !== "") {
        const numTs = Number(rawTs);
        tsVal = !Number.isNaN(numTs) && /^\d+(\.\d+)?$/.test(String(rawTs).trim())
          ? String(formatCellForDisplay("master", "AutoLog", 1, 0, numTs) ?? "")
          : String(rawTs);
      } else {
        tsVal = String(row.timestamp_display || "");
      }
      automationLogEntries.push({
        timestampFormatted: tsVal,
        category: row.category || "",
        summary: row.summary || "",
        details: row.details || "",
      });
      return [tsVal, row.category || "", row.summary || "", row.details || ""];
    });

    const staleInvoicePushDays = parseStalePushDays(
      tkiLoaded?.automation_config?.invoices?.stalePushDays,
      DEFAULT_STALE_PUSH_DAYS
    );
    const staleExpensePushDays = parseStalePushDays(
      tkiLoaded?.automation_config?.expenses?.stalePushDays,
      DEFAULT_STALE_PUSH_DAYS
    );
    const postMonthEndAlertDays = parsePostMonthEndAlertDays(
      tkiLoaded?.automation_config?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );

    masterMeta = {
      gasLocks: [gasLocksRow],
      crmTool,
      accountingTool,
      crmMode,
      trackerStartRaw,
      expenseCategoryConfig: {
        directCostsMode: revFocus.toLowerCase() === "income"
          ? "Pass-through"
          : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
        contractorsList,
        passThroughList,
        trackerStartRaw,
      },
      scriptProperties: spObj,
      gasScriptProps,
      retainerDurationMode: retMode,
      staleInvoicePushDays,
      staleExpensePushDays,
      postMonthEndAlertDays,
      autoLog,
    };
  }

  const headerByTab = new Map();
  const isJobCostingTenant =
    String(tkiLoaded?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
    Boolean((jobsRows || []).some((j) => Boolean(j?.is_job_costing)));
  if (!headerByTab.has("Confirmed") && includeJobs) {
    headerByTab.set("Confirmed", buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isJobCostingTenant }));
  }
  if (!headerByTab.has("Pipeline") && includeJobs) {
    headerByTab.set("Pipeline", buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: isJobCostingTenant }));
  }
  if (includeInputs || includeFinancials) {
    const rowMapToArray_ = (obj) => {
      if (!obj || typeof obj !== "object") return [];
      const arr = [];
      for (const [k, v] of Object.entries(obj)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx < 400) arr[idx] = v;
      }
      return arr;
    };
    const buildMonthlyBandHeader_ = () => {
      const cal = tkiLoaded ? computeFyCalendar(tkiLoaded.fy_start_date) : null;
      if (!cal?.months?.length) return [];
      const arr = [];
      for (let i = 0; i < cal.months.length && i < MONTHLY_36_BAND_COLS.length; i++) {
        arr[MONTHLY_36_BAND_COLS[i]] = cal.months[i].startSerial;
      }
      return arr;
    };
    const buildSalariesBandHeader_ = () => {
      const cal = tkiLoaded ? computeFyCalendar(tkiLoaded.fy_start_date) : null;
      if (!cal?.months?.length) return [];
      const arr = [];
      for (let i = 0; i < cal.months.length && i < 36; i++) {
        arr[11 + i * 7] = cal.months[i].startSerial;
      }
      return arr;
    };
    if (!headerByTab.has("Outgoings")) {
      const outR0 = rowMapToArray_(nbRollupsRes?.data?.outgoings_rollups?.rows?.["0"]);
      headerByTab.set("Outgoings", outR0.length > 0 ? outR0 : buildMonthlyBandHeader_());
    }
    if (!headerByTab.has("Salaries") && includeFinancials) {
      const salR0 = rowMapToArray_(nbRollupsRes?.data?.salaries_rollups?.rows?.["0"]);
      headerByTab.set("Salaries", salR0.length > 0 ? salR0 : buildSalariesBandHeader_());
    }
  }

  let confJobs = [];
  let pipeJobs = [];
  const confirmedJobsByRow = new Map();
  const retainerPeriodsByJobId = new Map();
  let invoicesByJobId = new Map();
  const expensesByJobId = new Map();
  const seriesById = new Map();
  const bridgeByTab = { Confirmed: new Map(), Pipeline: new Map() };
  let outgoingItems = Array.isArray(outgRows) ? outgRows : /** @type {any} */ (outgRows)?.data || [];
  const employees = Array.isArray(empRows) ? empRows : /** @type {any} */ (empRows)?.data || [];
  const contractorEntries = Array.isArray(contrEntryRows) ? contrEntryRows : /** @type {any} */ (contrEntryRows)?.data || [];
  const contractorEntriesByItemId = new Map();
  for (const ce of contractorEntries) {
    if (!ce?.outgoing_item_id) continue;
    if (!contractorEntriesByItemId.has(ce.outgoing_item_id)) {
      contractorEntriesByItemId.set(ce.outgoing_item_id, []);
    }
    contractorEntriesByItemId.get(ce.outgoing_item_id).push(ce);
  }
  if (includeJobs) {
    for (const rp of retainerPeriodRows || []) {
      if (!rp?.job_id) continue;
      if (!retainerPeriodsByJobId.has(rp.job_id)) retainerPeriodsByJobId.set(rp.job_id, []);
      retainerPeriodsByJobId.get(rp.job_id).push(rp);
    }
    invoicesByJobId = new Map();
    for (const inv of invRows || []) {
      if (!inv?.job_id) continue;
      if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
      invoicesByJobId.get(inv.job_id).push(inv);
    }
    for (const exp of expRows || []) {
      if (!exp?.job_id) continue;
      if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
      expensesByJobId.get(exp.job_id).push(exp);
    }
    for (const ser of Array.isArray(seriesRowsRes) ? seriesRowsRes : []) {
      if (ser?.id) seriesById.set(ser.id, ser);
    }
    for (const pin of bridgeLayoutRows || []) {
      const t = pin?.tab_name === "Pipeline" ? "Pipeline" : "Confirmed";
      if (pin?.entity_type && pin?.entity_id) {
        bridgeByTab[t].set(`${pin.entity_type}:${pin.entity_id}`, pin);
      }
    }

    confJobs = (jobsRows || []).filter((j) => String(j.tab_type || "").toLowerCase() !== "pipeline");
    const placedConf = buildPhase8PlacedJobsList_({
      jobs: confJobs,
      invoicesByJobId,
      expensesByJobId,
      retainerPeriodsByJobId,
      seriesById,
      bridgeLayoutByEntityKey: bridgeByTab.Confirmed,
      tabName: "Confirmed",
    });
    for (const pj of placedConf) {
      if (!pj?.job) continue;
      const startR = pj.baseRow;
      const endR = pj.baseRow + Math.max(0, Number(pj.maxChild) || 0);
      for (let rn = startR; rn <= endR; rn++) {
        if (!confirmedJobsByRow.has(rn)) confirmedJobsByRow.set(rn, pj.job);
      }
    }
    pipeJobs = (jobsRows || []).filter((j) => String(j.tab_type || "").toLowerCase() === "pipeline");
  }

  let ymLookups = null;
  if (includeInputs || includeFinancials) {
    const nbRec = nbRollupsRes?.data || null;
    const baseRollups =
      nbRec?.reconciled_rollups && typeof nbRec.reconciled_rollups === "object"
        ? nbRec.reconciled_rollups
        : {};
    const combinedRollups = {
      ...baseRollups,
      ...(nbRec?.salaries_rollups && Object.keys(nbRec.salaries_rollups).length > 0 ? { _salariesRollups: nbRec.salaries_rollups } : {}),
      ...(nbRec?.outgoings_rollups && Object.keys(nbRec.outgoings_rollups).length > 0 ? { _outgoingsRollups: nbRec.outgoings_rollups } : {}),
      ...(nbRec?.budget_rollups && Object.keys(nbRec.budget_rollups).length > 0 ? { _budgetRollups: nbRec.budget_rollups } : {}),
    };
    if ((!combinedRollups._outgoingsRollups || !combinedRollups._salariesRollups) && tkiLoaded?.fy_start_date) {
      const cal = computeFyCalendar(tkiLoaded.fy_start_date);
      if (cal?.months?.length) {
        if (!combinedRollups._outgoingsRollups) {
          const outRow0 = {};
          for (let i = 0; i < cal.months.length && i < MONTHLY_36_BAND_COLS.length; i++) {
            outRow0[String(MONTHLY_36_BAND_COLS[i])] = cal.months[i].startSerial;
          }
          combinedRollups._outgoingsRollups = { rows: { "0": outRow0 } };
        }
        if (!combinedRollups._salariesRollups) {
          const salRow0 = {};
          for (let i = 0; i < cal.months.length && i < 36; i++) {
            salRow0[String(11 + i * 7)] = cal.months[i].startSerial;
          }
          combinedRollups._salariesRollups = { rows: { "0": salRow0 } };
        }
      }
    }
    ymLookups = buildClientHeaderYmLookups({ rollups: combinedRollups });
  }

  const invCompEval = includeInvoices
    ? buildInvCompCandidatesAndActiveRefs_(syncCfg, accInvRows || [], { tki: tkiLoaded })
    : null;
  const invCompCandidateRows = invCompEval ? invCompEval.invCompCandidateRows : null;
  const activeAccountingInvRefs = invCompEval ? invCompEval.activeAccountingInvRefs : null;

  const quarantinedPlCategories = includePl
    ? extractUncappedQuarantinedPlCategories_(syncCfg, tkiLoaded)
    : [];
  const orderedPlFromAppColA = includePl
    ? buildOrderedPlFromAppColA_(plLinesRows || [])
    : [];

  const commissionsByJobId = new Map();
  const commissionsBySeriesId = new Map();
  for (const c of Array.isArray(jobCommRows) ? jobCommRows : []) {
    if (!c) continue;
    if (c.job_id) {
      if (!commissionsByJobId.has(c.job_id)) commissionsByJobId.set(c.job_id, []);
      commissionsByJobId.get(c.job_id).push(c);
    }
    if (c.retainer_series_id) {
      if (!commissionsBySeriesId.has(c.retainer_series_id)) commissionsBySeriesId.set(c.retainer_series_id, []);
      commissionsBySeriesId.get(c.retainer_series_id).push(c);
    }
  }

  const bundleObj = {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    masterSheetId: ctx.masterSheetId,
    clientSheetId: ctx.clientSheetId,
    _phase8Meta: {
      clientMode: ctx.clientMode,
      sheetBridgeMode: ctx.sheetBridgeMode,
      phase8Mode: ctx.phase8Mode,
    },
    masterMeta,
    automationLogEntries,
    confirmedJobs: includeJobs ? confJobs : [],
    pipelineJobs: includeJobs ? pipeJobs : [],
    confirmedJobsByRow,
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    seriesById,
    commissionsByJobId,
    commissionsBySeriesId,
    bridgeByTab,
    employees,
    outgoingItems,
    contractorEntries,
    contractorEntriesByItemId,
    ymLookups,
    headerByTab,
    invCompCandidateRows,
    activeAccountingInvRefs,
    quarantinedPlCategories,
    orderedPlFromAppColA,
    plCompLoadFailed,
    tenantKeyInfo: tkiLoaded,
    connectorConfig: syncCfg,
    accountingInvoices: Array.isArray(accInvRows) ? accInvRows : [],
    accountingPlLines: plLinesRows || [],
    _loadedFlags: {
      includeMasterMeta: Boolean(includeMasterMeta),
      includeJobs: Boolean(includeJobs),
      includeInputs: Boolean(includeInputs),
      includeFinancials: Boolean(includeFinancials),
      includeInvoices: Boolean(includeInvoices),
      includePl: Boolean(includePl),
    },
  };

  // Lazy memoized 2D grid compatibility getters — NEVER triggered on pure-entity sweeps!
  let _lazyConfirmedData;
  let _lazyPipelineData;
  let _lazyOutgoingsData;
  let _lazySalaryCheckData;
  let _lazyPlCompQuarantineRows;
  let _lazyPlFromAppColA;

  Object.defineProperties(bundleObj, {
    confirmedData: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazyConfirmedData === undefined) {
          _lazyConfirmedData = includeJobs
            ? buildJobsSparseGrid_({
              tabName: "Confirmed",
              headerRow: headerByTab.get("Confirmed") || [],
              jobs: confJobs,
              invoicesByJobId,
              expensesByJobId,
              retainerPeriodsByJobId,
              seriesById,
              bridgeLayoutByEntityKey: bridgeByTab.Confirmed,
            })
            : [];
        }
        return _lazyConfirmedData;
      },
    },
    pipelineData: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazyPipelineData === undefined) {
          _lazyPipelineData = includeJobs
            ? buildJobsSparseGrid_({
              tabName: "Pipeline",
              headerRow: headerByTab.get("Pipeline") || [],
              jobs: pipeJobs,
              invoicesByJobId,
              expensesByJobId,
              retainerPeriodsByJobId,
              seriesById,
              bridgeLayoutByEntityKey: bridgeByTab.Pipeline,
            })
            : [];
        }
        return _lazyPipelineData;
      },
    },
    outgoingsData: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazyOutgoingsData === undefined) {
          _lazyOutgoingsData = includeInputs
            ? buildOutgoingsRowData_(headerByTab.get("Outgoings") || [], outgoingItems, ymLookups?.Outgoings || null)
            : null;
        }
        return _lazyOutgoingsData;
      },
    },
    salaryCheckData: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazySalaryCheckData === undefined) {
          _lazySalaryCheckData = includeFinancials
            ? buildSalaryCheckData_({
              salHeaderRow: headerByTab.get("Salaries") || [],
              outgHeaderRow: headerByTab.get("Outgoings") || [],
              employees,
              perfRows: perfRowsRes?.data || [],
              outgoingItems,
              salLookup: ymLookups?.Salaries || null,
              outLookup: ymLookups?.Outgoings || null,
            })
            : null;
        }
        return _lazySalaryCheckData;
      },
    },
    plCompQuarantineRows: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazyPlCompQuarantineRows === undefined) {
          if (!includePl) {
            _lazyPlCompQuarantineRows = null;
          } else {
            const byRow = new Map(quarantinedPlCategories.map((q) => [q.rowNum, q.name]));
            _lazyPlCompQuarantineRows = [];
            for (let rn = 180; rn <= 229; rn++) {
              _lazyPlCompQuarantineRows.push([byRow.get(rn) || ""]);
            }
          }
        }
        return _lazyPlCompQuarantineRows;
      },
    },
    plFromAppColA: {
      enumerable: true,
      configurable: true,
      get() {
        if (_lazyPlFromAppColA === undefined) {
          _lazyPlFromAppColA = includePl ? orderedPlFromAppColA : null;
        }
        return _lazyPlFromAppColA;
      },
    },
  });

  return bundleObj;
}

/**
 * 100% verbatim zero-Sheets port of `isInvoicePlaceholderStillActive_` operating on
 * the preloaded relational proactive bundle.
 */
export function isInvoicePlaceholderActiveFromBundle(line, bundle) {
  if (bundle && Array.isArray(bundle.confirmedJobs)) {
    return isInvoicePlaceholderActiveFromEntities(line, bundle);
  }
  if (!line || !bundle?.clientSheetId) return true;
  if (!line.includes("[Confirmed]")) return true;

  const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Invoice\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
  if (!cMatch) return true;
  const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
  const clientName = cMatch[2].trim().toLowerCase();
  const rawJobName = cMatch[3].trim().toLowerCase();
  const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
  const slotNum = parseInt(cMatch[4], 10);
  if (!slotNum || slotNum < 1) return true;

  const confirmedRows = bundle.confirmedData || [];
  if (confirmedRows.length < 2) return true;

  const jobMatchesRow_ = (r) => {
    if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
    const cellJob = String(r[1] || "").trim().toLowerCase();
    return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
  };

  let targetRowIdx = -1;
  if (rowNum > 0 && rowNum <= confirmedRows.length) {
    const r = confirmedRows[rowNum - 1] || [];
    if (jobMatchesRow_(r)) {
      targetRowIdx = rowNum - 1;
    }
  }
  if (targetRowIdx === -1) {
    for (let i = 1; i < confirmedRows.length; i++) {
      const r = confirmedRows[i] || [];
      if (jobMatchesRow_(r)) {
        targetRowIdx = i;
        break;
      }
    }
  }
  if (targetRowIdx === -1) return false;

  // For overflow slots (> 3), resolve wrapped child row and 1..3 visual slot column block
  const wrapOff = Math.floor((slotNum - 1) / 3);
  const effectiveRowIdx = wrapOff > 0 && targetRowIdx + wrapOff < confirmedRows.length ? targetRowIdx + wrapOff : targetRowIdx;
  const effectiveSlotNum = wrapOff > 0 ? ((slotNum - 1) % 3) + 1 : slotNum;
  const targetRow = confirmedRows[effectiveRowIdx] || [];

  const headers = (confirmedRows[0] || []).map((h) => String(h || "").toLowerCase().trim());
  const findHeaderIdx = (patterns) => {
    for (const pat of patterns) {
      const idx = headers.indexOf(pat.toLowerCase().trim());
      if (idx !== -1) return idx;
    }
    return -1;
  };

  let colInvNo = findHeaderIdx([`inv ${effectiveSlotNum} no`, `inv. ${effectiveSlotNum} no`, `inv ${effectiveSlotNum} ref`, `inv. ${effectiveSlotNum} ref`, `invoice ${effectiveSlotNum} no`, `invoice ${effectiveSlotNum} ref`]);
  let colAmt = findHeaderIdx([`inv ${effectiveSlotNum} amt`, `inv. ${effectiveSlotNum} amt`, `inv ${effectiveSlotNum} amount`, `invoice ${effectiveSlotNum} amt`, `invoice ${effectiveSlotNum} amount`]);
  let colStat = findHeaderIdx([`inv ${effectiveSlotNum} status`, `inv. ${effectiveSlotNum} status`, `invoice ${effectiveSlotNum} status`]);

  const defaultCols = {
    1: { amt: 41, ref: 42, stat: 45 },
    2: { amt: 48, ref: 49, stat: 52 },
    3: { amt: 55, ref: 56, stat: 59 },
  }[effectiveSlotNum];

  if (colInvNo === -1 && defaultCols) colInvNo = defaultCols.ref;
  if (colAmt === -1 && defaultCols) colAmt = defaultCols.amt;
  if (colStat === -1 && defaultCols) colStat = defaultCols.stat;

  const currentRef = colInvNo !== -1 ? String(targetRow[colInvNo] || "").trim() : "";
  const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
  const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

  if (currentRef && !isPlaceholderInvoice(currentRef)) return false;
  if (currentStatus === "paid" || currentStatus === "sent") return false;
  if (!currentRef && (!currentAmt || currentAmt === "0" || currentAmt === "£0.00")) return false;

  return true;
}

/**
 * 100% verbatim zero-Sheets port of `isExpensePlaceholderStillActive_` operating on
 * the preloaded relational proactive bundle.
 */
export function isExpensePlaceholderActiveFromBundle(line, bundle) {
  if (bundle && (Array.isArray(bundle.confirmedJobs) || Array.isArray(bundle.outgoingItems))) {
    return isExpensePlaceholderActiveFromEntities(line, bundle);
  }
  if (!line || !bundle?.clientSheetId) return true;

  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientName = cMatch[2].trim().toLowerCase();
    const rawJobName = cMatch[3].trim().toLowerCase();
    const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1) return true;

    const confirmedRows = bundle.confirmedData || [];
    if (confirmedRows.length < 2) return true;

    const jobMatchesRow_ = (r) => {
      if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
      const cellJob = String(r[1] || "").trim().toLowerCase();
      return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
    };

    const rowBelongsToJob_ = (idx) => {
      const r = confirmedRows[idx] || [];
      if (jobMatchesRow_(r)) return true;
      for (let up = idx - 1; up >= 1; up--) {
        const upR = confirmedRows[up] || [];
        if (String(upR[0] || "").trim() || String(upR[1] || "").trim()) {
          return jobMatchesRow_(upR);
        }
      }
      return false;
    };

    let targetRowIdx = -1;
    let matchedChildDirectly = false;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (jobMatchesRow_(r)) {
        targetRowIdx = rowNum - 1;
      } else if (!String(r[0] || "").trim() && !String(r[1] || "").trim() && rowBelongsToJob_(rowNum - 1)) {
        targetRowIdx = rowNum - 1;
        matchedChildDirectly = true;
      }
    }
    if (targetRowIdx === -1) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (jobMatchesRow_(r)) {
          targetRowIdx = i;
          break;
        }
      }
    }
    if (targetRowIdx === -1) return false;

    const wrapOff = Math.floor((slotNum - 1) / 3);
    const effectiveRowIdx = !matchedChildDirectly && wrapOff > 0 && targetRowIdx + wrapOff < confirmedRows.length
      ? targetRowIdx + wrapOff
      : targetRowIdx;
    const effectiveSlotNum = wrapOff > 0 ? ((slotNum - 1) % 3) + 1 : slotNum;
    const targetRow = confirmedRows[effectiveRowIdx] || [];

    const headers = (confirmedRows[0] || []).map((h) => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let colAppId = findHeaderIdx([`dir inv ${effectiveSlotNum} app id`, `dir inv. ${effectiveSlotNum} app id`, `direct inv ${effectiveSlotNum} app id`]);
    let colAmt = findHeaderIdx([`direct inv ${effectiveSlotNum} amt`, `direct inv ${effectiveSlotNum} amount`, `dir inv ${effectiveSlotNum} amt`]);
    let colStat = findHeaderIdx([`dir inv ${effectiveSlotNum} status`, `direct inv ${effectiveSlotNum} status`]);

    const defaultExpCols = {
      1: { amt: 76, stat: 80, ref: 81 },
      2: { amt: 83, stat: 87, ref: 88 },
      3: { amt: 90, stat: 94, ref: 95 },
    }[effectiveSlotNum];
    if (colAppId === -1 && defaultExpCols) colAppId = defaultExpCols.ref;
    if (colAmt === -1 && defaultExpCols) colAmt = defaultExpCols.amt;
    if (colStat === -1 && defaultExpCols) colStat = defaultExpCols.stat;

    const currentId = colAppId !== -1 ? String(targetRow[colAppId] || "").trim() : "";
    const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
    const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

    if (currentId && !isPlaceholderExpense(currentId)) return false;
    if (currentStatus === "received" || currentStatus === "paid") return false;
    if (!currentId && (!currentAmt || currentAmt === "0")) return false;

    return true;
  }

  if (line.includes("[Outgoings]")) {
    const oMatch = line.match(/\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i);
    if (!oMatch) return true;
    const monthLabel = (oMatch[1] || "").trim();
    const contractor = (oMatch[2] || oMatch[5] || "").trim().toLowerCase();
    const rowNum = parseInt(oMatch[3] || oMatch[4] || "0", 10);
    if (!contractor) return true;

    const hasPriorRec = /Rec:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    const hasPriorPay = /Pay:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    if ((/Rec:\s*->/i.test(line) || /Pay:\s*->/i.test(line)) && !hasPriorRec && !hasPriorPay) {
      return false;
    }

    const normMonthKey = (mStr) => {
      const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
      if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
      return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
    };

    const outgoingsData = bundle.outgoingsData || [];
    let actualRowNum = 0;
    if (rowNum > 0 && rowNum <= outgoingsData.length) {
      const cAtRow = String(outgoingsData[rowNum - 1]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
      if (cAtRow === contractor) actualRowNum = rowNum;
    }
    if (!actualRowNum) {
      for (let i = 0; i < outgoingsData.length; i++) {
        const c0 = String(outgoingsData[i]?.values?.[0]?.formattedValue || "").trim().toLowerCase();
        if (c0 === contractor) {
          actualRowNum = i + 1;
          break;
        }
      }
    }
    if (!actualRowNum || actualRowNum > outgoingsData.length) return false;

    const headerCells = outgoingsData[0]?.values || [];
    const rowCells = outgoingsData[actualRowNum - 1]?.values || [];

    let targetColIdx = -1;
    if (monthLabel) {
      const targetKey = normMonthKey(monthLabel);
      for (let c = 0; c < headerCells.length; c++) {
        const hVal = String(headerCells[c]?.formattedValue || "").trim();
        if (hVal && normMonthKey(hVal) === targetKey) {
          targetColIdx = c;
          break;
        }
      }
    }

    const cellsToInspect = targetColIdx !== -1 ? [rowCells[targetColIdx] || {}] : rowCells;
    let hasUnresolved = false;
    for (const cell of cellsToInspect) {
      const valNum = parseFloat(String(cell?.formattedValue || "").replace(/[^0-9.-]/g, ""));
      if (isNaN(valNum) || Math.abs(valNum) < 0.001) continue;
      const note = String(cell?.note || "");
      if (
        note.includes("PLACE-EXP") ||
        note.includes("MANUAL-EXP") ||
        note.includes("MANUAL-ENTRY") ||
        note.includes("UNRECON-GAP") ||
        note.includes("PLACE-GAP") ||
        note.includes("MANUAL-GAP")
      ) {
        const rawBlocks = note.split(/(?=\{App ID:)/i);
        for (const blk of rawBlocks) {
          if (
            blk.includes("PLACE-EXP") ||
            blk.includes("MANUAL-EXP") ||
            blk.includes("MANUAL-ENTRY") ||
            blk.includes("UNRECON-GAP") ||
            blk.includes("PLACE-GAP") ||
            blk.includes("MANUAL-GAP")
          ) {
            const statusMatch = blk.match(/\{Status:\s*(.*?)\}/i);
            const st = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
            if (st !== "paid" && st !== "complete") {
              hasUnresolved = true;
              break;
            }
          }
        }
        if (hasUnresolved) break;
      }
    }
    return hasUnresolved;
  }

  return true;
}

export function buildRelationalSharedDataFromBundle(bundle, gasLocks) {
  const failedProactiveTypes = new Set();
  if (bundle?.plCompLoadFailed) {
    failedProactiveTypes.add("unmapped_pl_category");
  }
  const shared = {
    autoLogData: bundle.masterMeta?.autoLog || [],
    gasScriptProps: bundle.masterMeta?.gasScriptProps || [],
    scriptProperties: bundle.masterMeta?.scriptProperties || {},
    crmMode: bundle.masterMeta?.crmMode || "",
    accountingTool: bundle.masterMeta?.accountingTool || "",
    baseCurrency:
      String(
        bundle?.tenantKeyInfo?.primary_currency ||
          bundle?.tenantKeyInfo?.currency_symbol ||
          "GBP"
      ).trim() || "GBP",
    accountingInvoices: Array.isArray(bundle?.accountingInvoices)
      ? bundle.accountingInvoices
      : [],
    gasLocks,
    retainerDurationMode: bundle.masterMeta?.retainerDurationMode || "Raw date rounding",
    postMonthEndAlertDays: parsePostMonthEndAlertDays(
      bundle.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    ),
    relationalBundle: bundle,
    _phase8Meta: bundle._phase8Meta || null,
    confirmedJobsByRow: bundle.confirmedJobsByRow || null,
    invoicesByJobId: bundle.invoicesByJobId || null,
    expensesByJobId: bundle.expensesByJobId || null,
    retainerPeriodsByJobId: bundle.retainerPeriodsByJobId || null,
    outgoingItems: bundle.outgoingItems || null,
    activeAccountingInvRefs: bundle.activeAccountingInvRefs || null,
    _failedProactiveTypes: failedProactiveTypes,
  };
  Object.defineProperties(shared, {
    confirmedData: {
      enumerable: true,
      configurable: true,
      get() {
        return bundle?.confirmedData || [];
      },
    },
    confirmedDataWide: {
      enumerable: true,
      configurable: true,
      get() {
        return bundle?.confirmedData || [];
      },
    },
    pipelineData: {
      enumerable: true,
      configurable: true,
      get() {
        return bundle?.pipelineData || [];
      },
    },
    outgoingsData: {
      enumerable: true,
      configurable: true,
      get() {
        return bundle?.outgoingsData || [];
      },
    },
  });
  return shared;
}

/**
 * Runs all 3 fast proactive checks + all 17 standard proactive checks for a client
 * against a preloaded relational bundle with ZERO virtual Sheets API round-trips.
 */
export async function runRelationalProactiveChecksForClient(
  ctx,
  { hasCRM = true, hasInvoice = true, hasExpense = true, gasLocks = null, bundle = null, sheets = null } = {}
) {
  const relBundle = bundle || (await preloadClientRelationalProactiveBundle(ctx));
  const resolvedLocks = gasLocks || (await readRelationalSequenceLocksForClient(ctx));
  const sharedData = buildRelationalSharedDataFromBundle(relBundle, resolvedLocks);

  const clientName = ctx.clientName;
  const clientSheetId = ctx.clientSheetId;
  const masterSheetId = ctx.masterSheetId;

  const [
    autoLogErrAlerts,
    infiniteLoopAlerts,
    crmSyncBlockedAlerts,
    crmCorrectionAlerts,
    crmOverrideAlerts,
    retainerInvAlerts,
    retainerCreditAdjustedAlerts,
    crmWipeAlerts,
    revMismatchAlerts,
    dirMismatchAlerts,
    overlapAlerts,
    shrinkAlerts,
    retainerSchedAlerts,
    bridgeRetainerEditAlerts,
    dupConfirmedJobAlerts,
    uninvoicedNewAlerts,
    uninvoicedRevAlerts,
    deletedInvAlerts,
    structureAlerts,
    deletedExpAlerts,
    unreceivedExpAlerts,
    staleGapAlerts,
    retroOutgAlerts,
    quarantinePlAlerts,
    partPaidAlerts,
    salForecastAlerts,
    extSheetSyncAlerts,
    crossCheckDriftAlerts,
    unallocCreditAlerts,
    unlinkedCommPayeeAlerts,
    payableCommAlerts,
    staleCarryoverAlerts,
    unconfTaxAlerts,
    subZeroCashAlerts,
    taxPotShortfallAlerts,
    pendingYeJournalAlerts,
    fixedDepActualsAlerts,
    closedMonthDateAlerts,
  ] = await Promise.all([
    checkAutoLogErrors_(clientName, masterSheetId, sharedData),
    checkAutoLogInfiniteLoops_(clientName, masterSheetId, sharedData),
    hasCRM ? checkCrmSyncBlocked_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    hasCRM ? checkCrmIllegalDataCorrections_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    hasCRM ? checkCrmOverrides_(clientName, masterSheetId, { clientId: ctx?.clientId, crmTool: relBundle?.tenantKeyInfo?.crm_tool || "", relBundle }) : Promise.resolve({ conflict: [], superseded: [], stale: [] }),
    checkRetainerInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets),
    hasCRM ? checkCRMWipe_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    checkRevenueMismatch_(clientName, clientSheetId, sharedData),
    checkDirectCostsMismatch_(clientName, clientSheetId, sharedData),
    checkPipelineConfirmedOverlap_(clientName, clientSheetId, sharedData),
    checkRetainerShrinkBlocked_(clientName, masterSheetId, sharedData),
    checkRetainerScheduleAnomalies_(clientName, masterSheetId, sharedData),
    checkCreditAdjustedRetainerInvoices_(clientName, masterSheetId, sharedData),
    checkSheetBridgeRetainerEdits_(clientName, masterSheetId, sharedData),
    checkDuplicateConfirmedJobs_(clientName, masterSheetId, sharedData),
    checkUninvoicedNewJobs_(clientName, clientSheetId, sharedData),
    checkUninvoicedRevenue_(clientName, clientSheetId, sharedData),
    hasInvoice ? checkDeletedInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkJobStructureErrors_(clientName, clientSheetId, sharedData),
    hasExpense ? checkDeletedExpenses_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkUnreceivedExpenses_(clientName, clientSheetId, sharedData),
    hasExpense ? checkStaleUnreconGapExpenses_(clientName, clientSheetId, sharedData, sheets) : Promise.resolve([]),
    checkRetroactiveOutgoingsChanges_(clientName, masterSheetId, sharedData),
    checkQuarantinedPLCategories_(clientName, masterSheetId, sharedData, sheets),
    (hasInvoice || hasExpense) ? checkPartPaidBalances_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkSalaryForecastInActualMonth_(clientName, clientSheetId, masterSheetId, sharedData, sheets),
    checkExternalSheetSyncErrors_(ctx?.clientId, clientName, clientSheetId, masterSheetId, { sharedData }),
    checkAccountingCrossCheckDrift_({ clientId: ctx?.clientId, clientName, sharedData }),
    hasInvoice ? checkUnallocatedCreditNotes_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkUnlinkedCommissionPayees_(ctx?.clientId, clientName, { sharedData }),
    checkPayableCommissionsOnClientPayment_(ctx?.clientId, clientName, { sharedData }),
    checkStaleCashReconCarryovers_(ctx?.clientId, clientName, { sharedData }),
    checkUnconfiguredInitialTaxPlaceholders_({ clientId: ctx?.clientId, clientName, sharedData }),
    checkSubZeroCashDips_({ clientId: ctx?.clientId, clientName, sharedData }),
    checkTaxPotShortfalls_({ clientId: ctx?.clientId, clientName, sharedData }),
    checkPendingYeJournals_({
      clientId: ctx?.clientId,
      clientName,
      tenantKeyInfo: relBundle.tenantKeyInfo,
      plLinesOverride: relBundle.accountingPlLines,
      outgoingItemsOverride: relBundle.outgoingItems,
      sharedData,
    }),
    checkFixedDepreciationActuals_({
      clientId: ctx?.clientId,
      clientName,
      tenantKeyInfo: relBundle.tenantKeyInfo,
      connectorConfig: relBundle.connectorConfig,
      plLinesOverride: relBundle.accountingPlLines,
      sharedData,
    }),
    checkClosedMonthDateChanges_({
      clientId: ctx?.clientId,
      clientName,
      relBundle,
      tenantKeyInfo: relBundle.tenantKeyInfo,
      sharedData,
    }),
  ]);

  const rawStandardAlerts = [
    ...retainerInvAlerts,
    ...retainerCreditAdjustedAlerts,
    ...crmWipeAlerts,
    ...revMismatchAlerts,
    ...dirMismatchAlerts,
    ...overlapAlerts,
    ...shrinkAlerts,
    ...retainerSchedAlerts,
    ...bridgeRetainerEditAlerts,
    ...dupConfirmedJobAlerts,
    ...uninvoicedNewAlerts,
    ...uninvoicedRevAlerts,
    ...deletedInvAlerts,
    ...structureAlerts,
    ...deletedExpAlerts,
    ...unreceivedExpAlerts,
    ...staleGapAlerts,
    ...retroOutgAlerts,
    ...quarantinePlAlerts,
    ...partPaidAlerts,
    ...salForecastAlerts,
    ...extSheetSyncAlerts,
    ...crossCheckDriftAlerts,
    ...unallocCreditAlerts,
    ...unlinkedCommPayeeAlerts,
    ...payableCommAlerts,
    ...staleCarryoverAlerts,
    ...unconfTaxAlerts,
    ...subZeroCashAlerts,
    ...taxPotShortfallAlerts,
    ...pendingYeJournalAlerts,
    ...fixedDepActualsAlerts,
    ...closedMonthDateAlerts,
  ];

  // Precedence rules: uninvoiced_revenue > uninvoiced_new_job and under-invoiced revenue_mismatch for the same job
  const standardAlerts = deduplicateProactiveJobAlerts_(rawStandardAlerts);

  const fastByType = {
    autolog_error: autoLogErrAlerts || [],
    infinite_loop: infiniteLoopAlerts || [],
    crm_sync_blocked: crmSyncBlockedAlerts || [],
    crm_data_auto_corrected: crmCorrectionAlerts || [],
    crm_override_conflict: crmOverrideAlerts?.conflict || [],
    crm_override_superseded: crmOverrideAlerts?.superseded || [],
    crm_override_stale: crmOverrideAlerts?.stale || [],
  };

  return {
    masterMeta: relBundle.masterMeta,
    gasLocks: resolvedLocks,
    sharedData,
    fastByType,
    standardAlerts,
    allAlerts: [
      ...autoLogErrAlerts,
      ...infiniteLoopAlerts,
      ...crmSyncBlockedAlerts,
      ...crmCorrectionAlerts,
      ...(crmOverrideAlerts?.conflict || []),
      ...(crmOverrideAlerts?.superseded || []),
      ...(crmOverrideAlerts?.stale || []),
      ...standardAlerts,
    ],
  };
}

export function stampAndNormalizeAlertsForParity_(alerts = []) {
  return (alerts || [])
    .map((raw) => {
      const a = { ...raw };
      const fp = createHash("sha256").update(String(a.alertKey || "")).digest("hex").substring(0, 16);
      const legFp = a.legacyAlertKey
        ? createHash("sha256").update(String(a.legacyAlertKey)).digest("hex").substring(0, 16)
        : null;
      // Only unmapped_pl_category without an AutoLog entry synthesizes new Date().toISOString()
      const meta = a.metadata && typeof a.metadata === "object" ? { ...a.metadata } : {};
      if (a.alertType === "unmapped_pl_category" && !meta.logDetails) {
        delete a.timestamp;
        delete meta.timestamp;
      }
      if (a.alertType === "job_structure_error") {
        delete a.jobUuid;
        delete meta.jobUuid;
        delete a.scope;
        delete meta.scope;
        delete a.sheetBridgeMode;
        delete meta.sheetBridgeMode;
      }
      if (a.alertType === "part_paid_balance") {
        delete a.jobUuid;
        delete meta.jobUuid;
        delete a.invoiceUuid;
        delete meta.invoiceUuid;
        delete a.outgoingItemUuid;
        delete meta.outgoingItemUuid;
        delete a.periodYm;
        delete meta.periodYm;
      }
      if (a.alertType === "uninvoiced_revenue" || a.alertType === "revenue_mismatch") {
        delete a.jobUuid;
        delete meta.jobUuid;
      }
      if (meta && typeof meta === "object") {
        a.metadata = meta;
      }
      a._fingerprint = fp;
      if (legFp) a._legacyFingerprint = legFp;
      return a;
    })
    .sort((x, y) => {
      const k1 = `${x.alertType}|${x.alertKey}|${x._fingerprint}`;
      const k2 = `${y.alertType}|${y.alertKey}|${y._fingerprint}`;
      return k1 < k2 ? -1 : k1 > k2 ? 1 : 0;
    });
}

async function evaluateLegacyProactiveForClient_(sheets, ctx, { hasCRM, hasInvoice, hasExpense }) {
  const clientName = ctx.clientName;
  const masterSheetId = ctx.masterSheetId;
  const clientSheetId = ctx.clientSheetId;

  const [masterBatchResp, clientBatchResp] = await Promise.all([
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: masterSheetId,
      ranges: [
        "DataChgAlert!B4:I4",
        "KeyInfo!Q8:Q9",
        "AutoLog!A2:D200",
        "KeyInfo!B15",
        "KeyInfo!D8",
        "KeyInfo!AT4:AT22",
        "KeyInfo!AT24:AT40",
        "KeyInfo!B2",
        "GasScriptProps!A1:B100",
        "KeyInfo!F18",
        "KeyInfo!Q4",
      ],
    }),
    sheets.spreadsheets.values.batchGet({
      spreadsheetId: clientSheetId,
      ranges: ["Confirmed!A1:CR5000", "Pipeline!A1:DD5000"],
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
  ]);

  const mr = masterBatchResp.data.valueRanges || [];
  const gasLocksRaw = mr[0]?.values || [];
  const crmTool = String(mr[1]?.values?.[0]?.[0] || "").trim();
  const crmMode = String(mr[1]?.values?.[1]?.[0] || "").trim();
  const autoLog = mr[2]?.values || [];
  const revFocus = String(mr[3]?.values?.[0]?.[0] || "Revenue").trim();
  const rawDcMode = String(mr[4]?.values?.[0]?.[0] || "Contractors").trim();
  const contractorsList = (mr[5]?.values || []).map((r) => String(r?.[0] || "").trim()).filter(Boolean);
  const passThroughList = (mr[6]?.values || []).map((r) => String(r?.[0] || "").trim()).filter(Boolean);
  const trackerStartRaw = mr[7]?.values?.[0]?.[0] ?? "";
  const gasScriptProps = mr[8]?.values || [];
  const retainerDurationMode = String(mr[9]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";
  const accountingTool = String(mr[10]?.values?.[0]?.[0] || "").trim();

  const expenseCategoryConfig = {
    directCostsMode:
      revFocus.toLowerCase() === "income"
        ? "Pass-through"
        : rawDcMode === "Pass-through"
          ? "Pass-through"
          : "Contractors",
    contractorsList,
    passThroughList,
    trackerStartRaw,
  };

  const effHasCrm = hasCRM && hasActiveCrmIntegration(crmTool);
  const gasLocks = await checkAllGASLocks(sheets, masterSheetId, gasLocksRaw);

  let postMonthEndAlertDays = DEFAULT_POST_MONTH_END_ALERT_DAYS;
  let baseCurrency = "GBP";
  if (ctx?.clientId) {
    try {
      const tkiLeg = await loadTenantKeyInfo(ctx.clientId);
      postMonthEndAlertDays = parsePostMonthEndAlertDays(
        tkiLeg?.automation_config?.postMonthEndAlertDays,
        DEFAULT_POST_MONTH_END_ALERT_DAYS
      );
      baseCurrency =
        String(tkiLeg?.primary_currency || tkiLeg?.currency_symbol || "GBP").trim() || "GBP";
    } catch { /* fallback default */ }
  }

  const cr = clientBatchResp.data.valueRanges || [];
  const sharedData = {
    confirmedData: cr[0]?.values || [],
    pipelineData: cr[1]?.values || [],
    autoLogData: autoLog,
    gasScriptProps,
    gasLocks,
    retainerDurationMode,
    postMonthEndAlertDays,
    baseCurrency,
    accountingTool,
    _phase8Meta: {
      clientMode: ctx.clientMode,
      sheetBridgeMode: ctx.sheetBridgeMode,
      phase8Mode: ctx.phase8Mode,
    },
  };

  const results = await Promise.all([
    checkAutoLogErrors_(clientName, masterSheetId, sharedData),
    checkAutoLogInfiniteLoops_(clientName, masterSheetId, sharedData),
    effHasCrm ? checkCrmSyncBlocked_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    effHasCrm ? checkCrmIllegalDataCorrections_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    effHasCrm
      ? checkCrmOverrides_(clientName, masterSheetId, { clientId: ctx?.clientId, crmTool }).then((ov) => [
          ...(ov?.conflict || []),
          ...(ov?.superseded || []),
          ...(ov?.stale || []),
        ])
      : Promise.resolve([]),
    checkRetainerInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets),
    effHasCrm ? checkCRMWipe_(clientName, masterSheetId, sharedData) : Promise.resolve([]),
    checkRevenueMismatch_(clientName, clientSheetId, sharedData),
    checkDirectCostsMismatch_(clientName, clientSheetId, sharedData),
    checkPipelineConfirmedOverlap_(clientName, clientSheetId, sharedData),
    checkRetainerShrinkBlocked_(clientName, masterSheetId, sharedData),
    checkRetainerScheduleAnomalies_(clientName, masterSheetId, sharedData),
    checkCreditAdjustedRetainerInvoices_(clientName, masterSheetId, sharedData),
    checkSheetBridgeRetainerEdits_(clientName, masterSheetId, sharedData),
    checkDuplicateConfirmedJobs_(clientName, masterSheetId, sharedData),
    checkUninvoicedNewJobs_(clientName, clientSheetId, sharedData),
    checkUninvoicedRevenue_(clientName, clientSheetId, sharedData),
    hasInvoice ? checkDeletedInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkJobStructureErrors_(clientName, clientSheetId, sharedData),
    hasExpense ? checkDeletedExpenses_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkUnreceivedExpenses_(clientName, clientSheetId, sharedData),
    hasExpense ? checkStaleUnreconGapExpenses_(clientName, clientSheetId, sharedData, sheets) : Promise.resolve([]),
    checkRetroactiveOutgoingsChanges_(clientName, masterSheetId, sharedData),
    checkQuarantinedPLCategories_(clientName, masterSheetId, sharedData, sheets),
    (hasInvoice || hasExpense) ? checkPartPaidBalances_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkSalaryForecastInActualMonth_(clientName, clientSheetId, masterSheetId, sharedData, sheets),
    checkExternalSheetSyncErrors_(ctx?.clientId, clientName, clientSheetId, masterSheetId),
    checkAccountingCrossCheckDrift_(ctx?.clientId, clientName),
    hasInvoice ? checkUnallocatedCreditNotes_(clientName, clientSheetId, masterSheetId, sharedData, sheets) : Promise.resolve([]),
    checkUnlinkedCommissionPayees_(ctx?.clientId, clientName),
    checkPayableCommissionsOnClientPayment_(ctx?.clientId, clientName),
    checkStaleCashReconCarryovers_(ctx?.clientId, clientName),
    checkUnconfiguredInitialTaxPlaceholders_({ clientId: ctx?.clientId, clientName }),
    checkSubZeroCashDips_({ clientId: ctx?.clientId, clientName }),
    checkTaxPotShortfalls_({ clientId: ctx?.clientId, clientName }),
    checkPendingYeJournals_({ clientId: ctx?.clientId, clientName }),
    checkFixedDepreciationActuals_({ clientId: ctx?.clientId, clientName }),
    checkClosedMonthDateChanges_({ clientId: ctx?.clientId, clientName }),
  ]);

  const filtered = deduplicateProactiveJobAlerts_(results.flat());

  return {
    metaSummary: {
      crmTool,
      crmMode,
      retainerDurationMode,
      expenseCategoryConfig,
      autoLogLen: autoLog.length,
      locks: {
        invoice: Boolean(gasLocks.invoice?.locked),
        expense: Boolean(gasLocks.expense?.locked),
        crm: Boolean(gasLocks.crm?.locked),
      },
    },
    alerts: stampAndNormalizeAlertsForParity_(filtered),
  };
}

/**
 * Compares the legacy virtual-Sheets sweep + all 20 proactive checks against Phase 7C
 * direct relational queries across 1 or all clients. Works even pre-migration 0025.
 */
export async function verifyRelationalProactiveParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");
  const sheets = await getSheetsClient();

  let clQuery = supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clientName) clQuery = clQuery.eq("client_name", clientName);
  const { data: clients, error: clErr } = await clQuery;
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const { data: schedules } = await supabase
    .from("sync_schedules")
    .select("client_name, inv_freq, crm_freq, exp_freq");
  const schedByName = new Map();
  for (const s of schedules || []) {
    if (s?.client_name) schedByName.set(String(s.client_name).trim().toLowerCase(), s);
  }

  const targets = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = [];

  for (const cl of targets) {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing client context");

      const sched = schedByName.get(cl.client_name.trim().toLowerCase()) || {};
      const invFreq = String(sched.inv_freq || "15m").trim().toLowerCase();
      const crmFreq = String(sched.crm_freq || "15m").trim().toLowerCase();
      const expFreq = String(sched.exp_freq || "15m").trim().toLowerCase();
      const hasInvoice = !["none", "off", "disabled"].includes(invFreq);
      const hasCRM = !["none", "off", "disabled"].includes(crmFreq);
      const hasExpense = !["none", "off", "disabled"].includes(expFreq);

      const t0Leg = Date.now();
      const legacy = await evaluateLegacyProactiveForClient_(sheets, ctx, { hasCRM, hasInvoice, hasExpense });
      const legacyMs = Date.now() - t0Leg;

      const t0Rel = Date.now();
      const relBundle = await preloadClientRelationalProactiveBundle(ctx);
      const effHasCrmRel = hasCRM && hasActiveCrmIntegration(relBundle.masterMeta?.crmTool || "");
      const relLocks = await readRelationalSequenceLocksForClient(ctx);
      const relOut = await runRelationalProactiveChecksForClient(ctx, {
        hasCRM: effHasCrmRel,
        hasInvoice,
        hasExpense,
        gasLocks: relLocks,
        bundle: relBundle,
        sheets,
      });
      const relationalMs = Date.now() - t0Rel;

      const relMetaSummary = {
        crmTool: relOut.masterMeta?.crmTool || "",
        crmMode: relOut.masterMeta?.crmMode || "",
        retainerDurationMode: relOut.masterMeta?.retainerDurationMode || "Raw date rounding",
        expenseCategoryConfig: relOut.masterMeta?.expenseCategoryConfig || {},
        autoLogLen: (relOut.masterMeta?.autoLog || []).length,
        locks: {
          invoice: Boolean(relOut.gasLocks?.invoice?.locked),
          expense: Boolean(relOut.gasLocks?.expense?.locked),
          crm: Boolean(relOut.gasLocks?.crm?.locked),
        },
      };
      const relAlerts = stampAndNormalizeAlertsForParity_(relOut.allAlerts);

      const diffs = [];
      if (JSON.stringify(legacy.metaSummary) !== JSON.stringify(relMetaSummary)) {
        diffs.push({ kind: "masterMeta", legacy: legacy.metaSummary, relational: relMetaSummary });
      }
      if (legacy.alerts.length !== relAlerts.length) {
        const legKeys = new Set(legacy.alerts.map((a) => `${a.alertType}|${a.alertKey}`));
        const relKeys = new Set(relAlerts.map((a) => `${a.alertType}|${a.alertKey}`));
        diffs.push({
          kind: "alertCountMismatch",
          legacyCount: legacy.alerts.length,
          relationalCount: relAlerts.length,
          onlyInLegacy: [...legKeys].filter((k) => !relKeys.has(k)).slice(0, 5),
          onlyInRelational: [...relKeys].filter((k) => !legKeys.has(k)).slice(0, 5),
        });
      }
      const maxLen = Math.min(legacy.alerts.length, relAlerts.length);
      for (let i = 0; i < maxLen; i++) {
        const lStr = JSON.stringify(legacy.alerts[i]);
        const rStr = JSON.stringify(relAlerts[i]);
        if (lStr !== rStr && diffs.length < 10) {
          diffs.push({
            kind: "alertPayloadDiff",
            index: i,
            alertType: legacy.alerts[i].alertType,
            legacy: lStr.slice(0, 350),
            relational: rStr.slice(0, 350),
          });
        }
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        legacyAlertCount: legacy.alerts.length,
        relationalAlertCount: relAlerts.length,
        legacyMs,
        relationalMs,
        mismatchCount: diffs.length,
        sampleMismatches: diffs.slice(0, 5),
        error: null,
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        matched: false,
        legacyAlertCount: 0,
        relationalAlertCount: 0,
        legacyMs: 0,
        relationalMs: 0,
        mismatchCount: 1,
        sampleMismatches: [],
        error: err?.message || String(err),
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const mismatchClientsCount = results.filter((r) => !r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;

  return {
    success: errorClientsCount === 0,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}

export async function setClientProactiveExecMode(clientName, mode) {
  if (!VALID_PROACTIVE_EXEC_MODES.includes(mode)) {
    throw new Error(`Invalid proactive_exec_mode "${mode}". Expected one of ${VALID_PROACTIVE_EXEC_MODES.join(", ")}.`);
  }

  const schema = await checkPhase7cProactiveSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0025 must be applied in Supabase SQL Editor before enabling Phase 7C proactive_exec_mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);

  if (mode === "relational") {
    const parity = await verifyRelationalProactiveParity({ clientName: cl.client_name });
    const rec = parity.results?.[0];
    if (!rec || rec.error || !rec.matched) {
      throw new Error(
        `Phase 7C proactive parity gate failed for ${cl.client_name}: ${rec?.error || JSON.stringify(rec?.sampleMismatches || [])}`
      );
    }
  }

  const prevMeta = cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {};
  const { error: updErr } = await supabase
    .from("clients")
    .update({
      metadata: {
        ...prevMeta,
        proactive_exec_mode: mode,
      },
    })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating proactive_exec_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  return { success: true, clientName: cl.client_name, proactiveExecMode: mode };
}
