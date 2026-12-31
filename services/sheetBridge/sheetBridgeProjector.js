/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: DIRECT RELATIONAL GOOGLE SHEET BRIDGE PROJECTOR
 * ============================================================================
 * Projects all 10 synced Client Sheet tabs (`Confirmed`, `Pipeline`,
 * `Outgoings`, `OutgNotes`, `Salaries`, `NBtoFind`, `Budget`, `Cash`,
 * `Performance`, `KeyInfo`, `Delivered`) plus headline tabs (`Dashboard`,
 * `Year0Data`) directly from normalized PostgreSQL / Supabase tables.
 *
 * Strictly zero dependencies on:
 *   - `getOrLoadVirtualTabGrid_` / `saveVirtualTabGrid_`
 *   - `pulse_client_tab_blueprints`
 *   - `masterEngineService` `_gridMemoryCache`
 * ============================================================================
 */

import { getSupabaseAdmin } from "../supabaseClient.js";
import {
  preloadClientRelationalJobsBundle,
  projectPhase8ModelToTabGrid,
  buildCanonicalJobTabHeaderRow,
  isJobTabRowOccupied,
  parseNotesByRowCol_,
} from "../relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
  projectEmployeesToSalariesGrid,
  projectOutgoingItemsToGrid,
  projectContractorEntriesToOutgNotesGrid,
  projectNbToFindRecordToGrid,
  projectBudgetItemsToGrid,
  projectCashAdjustmentsToGrid,
  parseBudgetTabToItems,
} from "../relationalInputsService.js";
import { reconstructBridgeInputsTabFromBundle as reconstructRelationalTabFromBundle } from "./sheetBridgeTabReconstructor.js";
import {
  PHASE5_FINANCIAL_TABS,
  preloadClientRelationalFinancialsBundle,
  reconstructRelationalFinancialTabFromBundle,
  invalidateClientRelationalFinancialsCache,
} from "../relationalFinancialsService.js";
import {
  computeDualFyCalendars,
  loadTenantKeyInfo,
  projectTenantKeyInfoToClientKeyInfoGrid,
} from "../tenantKeyInfoService.js";
import { buildClientHeaderYmLookups, MONTHLY_48_COLS, SALARIES_SUBCOL_KEYS } from "../phase8BridgeLayoutService.js";
import {
  isCanonicalCashBlueprintFormula,
} from "../calcEngine/statementsCalc.js";
import { hasCustomOutgoingMonthlyCashOrVat } from "../../utils/outgoingsCashScheduleHelpers.js";
import { isOverridableJobCostingDefaultFormula_ } from "../formulaOverrideHelper.js";
import { isJobCostingStyle } from "../../utils/helpers.js";
import { isWave10DirectCostsV2Active } from "../calcEngine/wave10DirectCostsVersion.js";
import { isWave10DualDirectCostsHeader } from "./wave10SheetFormulas.js";
import { parseBtbConversationsCell, DEFAULT_BTB_CONVERSATIONS_CELL } from "../../utils/btbTasksHelpers.js";
import {
  getBudgetColFyIdx,
  getBudgetFyMetaCols,
  isBudgetPerFyEnabled,
  isBudgetSalaryTemplateFormula,
  isPerFyBudgetSection,
} from "../../utils/budgetCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeProjector.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
let _phase5Set = null;
function isPhase5Tab_(tabName) {
  if (!_phase5Set) _phase5Set = new Set(PHASE5_FINANCIAL_TABS);
  return _phase5Set.has(tabName);
}

const BUDGET_MANAGED_ROWS = new Set();
for (let r = 5; r <= 9; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 13; r <= 17; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 21; r <= 25; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 58; r <= 112; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 118; r <= 120; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 126; r <= 143; r++) BUDGET_MANAGED_ROWS.add(r);
for (let r = 149; r <= 251; r++) BUDGET_MANAGED_ROWS.add(r);

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function extractMetaOnlyNotes_(notesGrid) {
  if (!notesGrid || typeof notesGrid !== "object") return {};
  const out = {};
  if (notesGrid.__dateCells && typeof notesGrid.__dateCells === "object") {
    out.__dateCells = notesGrid.__dateCells;
  }
  if (notesGrid.__bg_colors && typeof notesGrid.__bg_colors === "object") {
    out.__bg_colors = notesGrid.__bg_colors;
  }
  if (notesGrid.__cashStaticOverrideCells && typeof notesGrid.__cashStaticOverrideCells === "object") {
    out.__cashStaticOverrideCells = notesGrid.__cashStaticOverrideCells;
  }
  return out;
}

function overlaySparseReconForValuesOnly_(projectedVals = [], projectedForms = [], reconVals = [], opts = {}) {
  const out = clone2D_(projectedVals);
  const authStaticRows = opts?.authoritativeStaticRows0 instanceof Set ? opts.authoritativeStaticRows0 : null;
  const authRowsPresent = opts?.authoritativeRowsPresent instanceof Set ? opts.authoritativeRowsPresent : null;
  const maxRows = Math.max(
    reconVals.length,
    authRowsPresent ? Math.max(-1, ...authRowsPresent) + 1 : 0
  );
  for (let r = 0; r < maxRows; r++) {
    const isAuthStatic = Boolean(authStaticRows && authStaticRows.has(r));
    const isAuthPresent = Boolean(authRowsPresent && authRowsPresent.has(r));
    const rRow = Array.isArray(reconVals[r]) ? reconVals[r] : [];
    if (rRow.length === 0 && !isAuthPresent) continue;
    while (out.length <= r) out.push([]);
    const pFormRow = projectedForms[r] || [];
    const maxC = isAuthPresent ? Math.max(out[r]?.length || 0, rRow.length) : rRow.length;
    for (let c = 0; c < maxC; c++) {
      const rv = rRow[c];
      const cur = out[r][c];
      const fStr = pFormRow[c];
      const isFormulaCell = typeof fStr === "string" && fStr.startsWith("=");
      const isCurEmpty = cur === "" || cur === null || cur === undefined;
      if (rv === "" || rv === null || rv === undefined) {
        if (isAuthPresent && !isFormulaCell && c >= 1 && !isCurEmpty) {
          out[r][c] = "";
        }
        continue;
      }
      if (isAuthStatic) {
        if (!isFormulaCell && (c >= 1 || isCurEmpty)) {
          while (out[r].length < c) out[r].push("");
          out[r][c] = rv;
        }
      } else if (isFormulaCell || isCurEmpty) {
        while (out[r].length < c) out[r].push("");
        out[r][c] = rv;
      }
    }
  }
  return out;
}

function budgetTemplateDefaultsForRow_(rowNum) {
  if (rowNum >= 58 && rowNum <= 112) return { col1: 0, col4: 1 };
  if (rowNum >= 126 && rowNum <= 143) return { col4: 1 };
  if (rowNum >= 149 && rowNum <= 251) return { col4: 0 };
  return {};
}

function clearUnoccupiedBudgetInputs_(valuesGrid, formulasGrid, notesGrid, rowsToClear) {
  for (const rowNum of rowsToClear) {
    if (!BUDGET_MANAGED_ROWS.has(rowNum)) continue;
    const r0 = rowNum - 1;
    const defs = budgetTemplateDefaultsForRow_(rowNum);
    const defaultCell = (c) => {
      if (c === 1 && defs.col1 !== undefined) return defs.col1;
      if (c === 4 && defs.col4 !== undefined) return defs.col4;
      return "";
    };
    while (valuesGrid.length <= r0) valuesGrid.push([]);
    while (formulasGrid.length <= r0) formulasGrid.push([]);
    if (Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c <= 4; c++) {
        if (typeof formulasGrid?.[r0]?.[c] !== "string" || !formulasGrid[r0][c].startsWith("=")) {
          valuesGrid[r0][c] = defaultCell(c);
        }
      }
      for (const c of MONTHLY_48_COLS) {
        if (c < valuesGrid[r0].length) {
          if (typeof formulasGrid?.[r0]?.[c] !== "string" || !formulasGrid[r0][c].startsWith("=")) {
            valuesGrid[r0][c] = "";
          }
        }
      }
    }
    if (Array.isArray(formulasGrid?.[r0])) {
      for (let c = 0; c <= 4; c++) {
        if (typeof formulasGrid[r0][c] !== "string" || !formulasGrid[r0][c].startsWith("=")) {
          formulasGrid[r0][c] = defaultCell(c);
        }
      }
      for (const c of MONTHLY_48_COLS) {
        if (c < formulasGrid[r0].length) {
          if (typeof formulasGrid[r0][c] !== "string" || !formulasGrid[r0][c].startsWith("=")) {
            formulasGrid[r0][c] = "";
          }
        }
      }
    }
    if (notesGrid && typeof notesGrid === "object") {
      const prefix = `${r0}:`;
      for (const k of Object.keys(notesGrid)) {
        if (k.startsWith(prefix)) delete notesGrid[k];
      }
    }
  }
}

function buildDeliveredGridForBridge_(countVal, targetCoord = { row0: 80, col0: 3 }) {
  if (!targetCoord || !Number.isInteger(targetCoord.row0) || !Number.isInteger(targetCoord.col0)) {
    return [];
  }
  const valuesGrid = Array.from({ length: targetCoord.row0 + 1 }, () => []);
  valuesGrid[0] = [];
  if (countVal !== undefined && countVal !== null && countVal !== "") {
    const row = Array.from({ length: targetCoord.col0 }, () => "");
    row[targetCoord.col0] = Number.isFinite(Number(countVal)) ? Number(countVal) : countVal;
    valuesGrid[targetCoord.row0] = row;
  }
  return valuesGrid;
}

/**
 * Projects all requested Bridge tabs directly from normalized relational SQL
 * tables (0 blueprint reads, 0 `_gridMemoryCache` virtual-grid dependencies).
 */
export async function projectRelationalTabsForBridge(
  ctx,
  tabNames = [],
  {
    includeNotes = true,
    valuesOnly = false,
    bypassCache = false,
    jobsBundleOverride = null,
    inputsBundleOverride = null,
    financialsBundleOverride = null,
    tenantKeyInfoOverride = null,
    keyInfoBaselineGrid = null,
    fallbackDeliveredD81 = undefined,
    strictYmWindow: strictYmWindowOption = false,
  } = {}
) {
  if (!ctx?.clientId) {
    throw new Error("projectRelationalTabsForBridge: valid client context with clientId is required.");
  }

  const reqTabs = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter(Boolean))];
  if (reqTabs.length === 0) return {};

  if (bypassCache) {
    invalidateClientRelationalFinancialsCache(ctx.clientName);
  }

  const reqSet = new Set(reqTabs);
  const needConfJobs = reqSet.has("Confirmed");
  const needPipeJobs = reqSet.has("Pipeline");
  const needJobs = needConfJobs || needPipeJobs;
  const needSalaries = reqSet.has("Salaries");
  const needOutgoings = reqSet.has("Outgoings") || reqSet.has("OutgNotes") || reqSet.has("Cash");
  const needOutgNotes = reqSet.has("OutgNotes");
  const needNb = reqSet.has("NBtoFind");
  const needBudget = reqSet.has("Budget");
  const needCashAdj = reqSet.has("Cash");
  const needAnyInputs = needSalaries || needOutgoings || needOutgNotes || needNb || needBudget || needCashAdj;
  const needFin = reqTabs.some((t) => isPhase5Tab_(t)) || reqSet.has("KeyInfo");
  const needTki = reqSet.has("KeyInfo") || needJobs || needAnyInputs || needFin;
  const needDelivered = reqSet.has("Delivered");

  const supabase = getSupabaseAdmin();

  const [jobsBundle, inputsBundle, finBundle, tenantKeyInfo, deliveredMetaRes] = await Promise.all([
    needJobs && !jobsBundleOverride
      ? preloadClientRelationalJobsBundle(ctx, {
          includeConfirmed: needConfJobs,
          includePipeline: needPipeJobs,
        })
      : Promise.resolve(jobsBundleOverride),
    needAnyInputs && !inputsBundleOverride
      ? preloadClientRelationalInputsBundle(ctx, {
          includeSalaries: needSalaries,
          includeOutgoings: needOutgoings,
          includeOutgNotes: needOutgNotes,
          includeNbToFind: needNb,
          includeBudget: needBudget,
          includeCash: needCashAdj,
        })
      : Promise.resolve(inputsBundleOverride),
    needFin && !financialsBundleOverride
      ? preloadClientRelationalFinancialsBundle(ctx, { source: "db", includeFormulas: false })
      : Promise.resolve(financialsBundleOverride),
    needTki && !tenantKeyInfoOverride
      ? loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null)
      : Promise.resolve(tenantKeyInfoOverride),
    needDelivered && (bypassCache || ctx.metadata?.btb_conversations_count === undefined) && supabase
      ? supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle()
      : Promise.resolve({ data: { metadata: ctx.metadata || {} }, error: null }),
  ]);

  const dualCalendars = tenantKeyInfo?.fy_start_date
    ? computeDualFyCalendars(tenantKeyInfo)
    : null;
  const bridgeFyCalendar = dualCalendars?.bridgeFyCalendar || null;
  const bridgeOffsetYears = dualCalendars?.bridgeOffsetYears || 0;
  const strictYmWindow = Boolean(bridgeOffsetYears > 0 || strictYmWindowOption);

  const buildBridgeHeaderLookups_ = (bCal) => {
    if (!bCal?.months || bCal.months.length < 36) return null;
    const colToYm = new Map();
    const ymToCol = new Map();
    for (let bm = 0; bm < 36; bm++) {
      const c = MONTHLY_48_COLS[bm];
      const ym = bCal.months[bm]?.ym;
      if (Number.isInteger(c) && ym) {
        colToYm.set(c, ym);
        ymToCol.set(ym, c);
      }
    }
    const salColToKey = new Map();
    const salKeyToCol = new Map();
    const salBaseColToYm = new Map();
    const salBaseYmToCol = new Map();
    for (let bm = 0; bm < 36; bm++) {
      const c = 11 + bm * 7;
      const ym = bCal.months[bm]?.ym;
      if (!ym) continue;
      salBaseColToYm.set(c, ym);
      salBaseYmToCol.set(ym, c);
      for (let sub = 0; sub < 7; sub++) {
        const semKey = `${ym}:${SALARIES_SUBCOL_KEYS[sub] || `col${sub}`}`;
        salColToKey.set(c + sub, semKey);
        salKeyToCol.set(semKey, c + sub);
      }
    }
    return {
      Outgoings: { colToYm, ymToCol },
      Budget: { colToYm, ymToCol },
      NBtoFind: { colToYm, ymToCol },
      Salaries: { colToKey: salColToKey, keyToCol: salKeyToCol, baseColToYm: salBaseColToYm, baseYmToCol: salBaseYmToCol },
    };
  };

  const stampBridgeHeaders_ = (grid, tabName) => {
    if (!Array.isArray(grid) || !bridgeFyCalendar?.months || bridgeFyCalendar.months.length < 36) return;
    if (!Array.isArray(grid[0])) grid[0] = [];
    if (tabName === "Cash") {
      for (let bm = 0; bm < 36; bm++) {
        if (bridgeFyCalendar.months[bm]?.label) grid[0][1 + bm] = bridgeFyCalendar.months[bm].label;
      }
      return;
    }
    if (tabName === "Salaries") {
      for (let bm = 0; bm < 36; bm++) {
        if (bridgeFyCalendar.months[bm]?.label) grid[0][11 + bm * 7] = bridgeFyCalendar.months[bm].label;
      }
      return;
    }
    for (let bm = 0; bm < 36; bm++) {
      const c = MONTHLY_48_COLS[bm];
      if (Number.isInteger(c) && bridgeFyCalendar.months[bm]?.label) {
        grid[0][c] = bridgeFyCalendar.months[bm].label;
      }
    }
  };

  const inputsYmLookups =
    bridgeFyCalendar
      ? buildBridgeHeaderLookups_(bridgeFyCalendar)
      : inputsBundle
        ? buildClientHeaderYmLookups({ rollups: inputsBundle.rollups, inputsBundle })
        : null;

  const isWave10V2Tenant = isWave10DirectCostsV2Active(tenantKeyInfo);
  const isJobCostingTenant =
    isWave10V2Tenant ||
    String(tenantKeyInfo?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
    Boolean((jobsBundle?.jobsByTab?.Confirmed || []).some((j) => Boolean(j?.is_job_costing))) ||
    Boolean((jobsBundle?.jobsByTab?.Pipeline || []).some((j) => Boolean(j?.is_job_costing)));

  const invDisplayFormatRule = String(
    tenantKeyInfo?.automation_config?.invoiceNumberFormatting || "Full"
  ).trim() || "Full";

  const outByTab = {};

  for (const tabName of reqTabs) {
    if ((tabName === "Confirmed" || tabName === "Pipeline") && jobsBundle) {
      const jobs = tabName === "Pipeline" ? jobsBundle.jobsByTab?.Pipeline || [] : jobsBundle.jobsByTab?.Confirmed || [];
      const effBaseVals = [buildCanonicalJobTabHeaderRow(tabName, { isJobCosting: isJobCostingTenant, isWave10V2: isWave10V2Tenant })];
      const projected = projectPhase8ModelToTabGrid({
        tabName,
        jobs,
        invoicesByJobId: jobsBundle.invoicesByJobId,
        expensesByJobId: jobsBundle.expensesByJobId,
        retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
        bridgeLayoutByEntityKey: jobsBundle.bridgeLayoutByTab?.[tabName] || null,
        baseValuesGrid: effBaseVals,
        baseFormulasGrid: effBaseVals,
        baseNotesGrid: {},
        invDisplayFormatRule,
        expandPaymentTranchesForBridge: true,
        paymentTranches: jobsBundle.paymentTranches || [],
        seriesById: jobsBundle.seriesById || jobsBundle.relLookup?.seriesById || null,
        expandUnifiedRetainersForBridge: true,
        retainerRateTiersBySeriesId: jobsBundle.retainerRateTiersBySeriesId || null,
        tenantKeyInfo,
      });
      const finalVals = projected.valuesGrid;
      const finalForms = !valuesOnly ? projected.formulasGrid : [];
      const finalNotes = projected.notesGrid || {};
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: finalVals.length,
        col_count: finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: finalVals,
        formulas_grid: finalForms,
        notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "Salaries" && inputsBundle) {
      const { expandEmployeesForSalariesSheetBridge } = await import("./employeeTermsBridgeCodec.js");
      const bridgeEmployees = expandEmployeesForSalariesSheetBridge({
        employees: inputsBundle.employees || [],
        employeeTerms: inputsBundle.employeeTerms || [],
        tenantKeyInfo,
        fyCalendar: dualCalendars?.pulseFyCalendar || dualCalendars?.bridgeFyCalendar || null,
        windowOffsetMonths: dualCalendars?.pulseFyCalendar ? bridgeOffsetYears * 12 : 0,
        salaryIncreaseRules: Array.isArray(inputsBundle?.rollups?._salariesRollups?.salaryIncreaseRules)
          ? inputsBundle.rollups._salariesRollups.salaryIncreaseRules
          : [],
        employeeAdjustments: inputsBundle.employeeAdjustments || [],
        salLookup: inputsYmLookups?.Salaries || null,
      });
      const recon = reconstructRelationalTabFromBundle(
        { ...inputsBundle, employees: bridgeEmployees },
        "Salaries",
        {
          ymLookupsOverride: inputsYmLookups,
          strictYmWindow,
        }
      );
      const baseVals = clone2D_(recon?.valuesGrid || []);
      if (bridgeOffsetYears > 0) stampBridgeHeaders_(baseVals, "Salaries");
      /** @type {Record<string, any>} */
      const baseNotes = { ...(recon?.notesGrid || {}) };
      const projected = projectEmployeesToSalariesGrid({
        employees: bridgeEmployees,
        baseValuesGrid: baseVals,
        baseFormulasGrid: baseVals,
        baseNotesGrid: baseNotes,
        ymLookups: inputsYmLookups,
        strictYmWindow,
      });
      const salAuthStaticRows0 = new Set();
      if (inputsBundle?.rollups?._salariesRollups?.rows) {
        for (const k of Object.keys(inputsBundle.rollups._salariesRollups.rows)) {
          const r0 = Number(k);
          if (Number.isInteger(r0) && (r0 < 3 || r0 > 52) && !(bridgeOffsetYears > 0 && r0 === 0)) {
            salAuthStaticRows0.add(r0);
          }
        }
      }
      const finalVals =
        recon?.valuesGrid?.length > 0
          ? overlaySparseReconForValuesOnly_(
              projected.valuesGrid,
              projected.formulasGrid,
              recon.valuesGrid,
              salAuthStaticRows0.size > 0 ? { authoritativeStaticRows0: salAuthStaticRows0 } : undefined
            )
          : projected.valuesGrid;
      /** @type {Record<string, any>} */
      const finalNotes = {
        ...(recon?.notesGrid || {}),
        ...(projected.notesGrid || {}),
      };
      if (baseNotes.__dateCells || /** @type {any} */ (projected.notesGrid)?.__dateCells) {
        finalNotes.__dateCells = {
          ...(baseNotes.__dateCells || {}),
          ...(/** @type {any} */ (projected.notesGrid)?.__dateCells || {}),
        };
      }
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: finalVals.length,
        col_count: finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: finalVals,
        formulas_grid: !valuesOnly ? projected.formulasGrid : [],
        notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "Outgoings" && inputsBundle) {
      const recon = reconstructRelationalTabFromBundle(inputsBundle, "Outgoings", {
        ymLookupsOverride: inputsYmLookups,
        strictYmWindow,
      });
      const baseVals = clone2D_(recon?.valuesGrid || []);
      while (baseVals.length < 226) baseVals.push([]);
      if (bridgeOffsetYears > 0) stampBridgeHeaders_(baseVals, "Outgoings");
      /** @type {Record<string, any>} */
      const baseNotes = { ...(recon?.notesGrid || {}) };
      const projected = projectOutgoingItemsToGrid({
        items: inputsBundle.outgoingItems || [],
        baseValuesGrid: baseVals,
        baseFormulasGrid: baseVals,
        baseNotesGrid: baseNotes,
        ymLookups: inputsYmLookups,
        strictYmWindow,
      });
      const outRollupsRows = inputsBundle?.rollups?._outgoingsRollups?.rows;
      const authoritativeRowsPresent = new Set(
        [299, 303, 304].filter(
          (r0) => outRollupsRows && Object.prototype.hasOwnProperty.call(outRollupsRows, String(r0))
        )
      );
      const outAuthStaticRows0 = new Set([299, 303, 304]);
      if (outRollupsRows && typeof outRollupsRows === "object") {
        for (const k of Object.keys(outRollupsRows)) {
          const r0 = Number(k);
          if (
            Number.isInteger(r0) &&
            !(bridgeOffsetYears > 0 && r0 === 0) &&
            (r0 < 12 || r0 === 110 || (r0 >= 112 && r0 <= 116) || (r0 >= 119 && r0 <= 122) || (r0 >= 226 && r0 !== 237))
          ) {
            outAuthStaticRows0.add(r0);
          }
        }
      }
      const finalVals =
        recon?.valuesGrid?.length > 0 || authoritativeRowsPresent.size > 0
          ? overlaySparseReconForValuesOnly_(
              projected.valuesGrid,
              projected.formulasGrid,
              recon?.valuesGrid || [],
              { authoritativeStaticRows0: outAuthStaticRows0, authoritativeRowsPresent }
            )
          : projected.valuesGrid;
      /** @type {Record<string, any>} */
      const finalNotes = {
        ...(recon?.notesGrid || {}),
        ...(projected.notesGrid || {}),
      };
      if (baseNotes.__dateCells || /** @type {any} */ (projected.notesGrid)?.__dateCells) {
        finalNotes.__dateCells = {
          ...(baseNotes.__dateCells || {}),
          ...(/** @type {any} */ (projected.notesGrid)?.__dateCells || {}),
        };
      }
      const outgoingsHeaderRowNums = new Set();
      for (const it of inputsBundle.outgoingItems || []) {
        if (it?.section === "contractor" && it?.row_type === "header") {
          const rn = Number(it.sheet_row_num);
          if (Number.isInteger(rn) && rn >= 13 && rn <= 110) outgoingsHeaderRowNums.add(rn);
        }
      }
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: finalVals.length,
        col_count: finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: finalVals,
        formulas_grid: !valuesOnly ? projected.formulasGrid : [],
        notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
        outgoingsHeaderRowNums,
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "OutgNotes" && inputsBundle) {
      const outgNotesBaseVals = [];
      if (bridgeOffsetYears > 0) stampBridgeHeaders_(outgNotesBaseVals, "OutgNotes");
      const projected = projectContractorEntriesToOutgNotesGrid({
        entries: inputsBundle.contractorEntries || [],
        outgoingItems: inputsBundle.outgoingItems || [],
        paymentTranches: inputsBundle.paymentTranches || [],
        baseValuesGrid: outgNotesBaseVals,
        baseFormulasGrid: outgNotesBaseVals,
        baseNotesGrid: {},
        ymLookups: inputsYmLookups,
        strictYmWindow,
      });
      const finalOutgNotes = { ...(projected.notesGrid || {}) };
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: projected.valuesGrid.length,
        col_count: projected.valuesGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: projected.valuesGrid,
        formulas_grid: !valuesOnly ? projected.formulasGrid : [],
        notes_grid: includeNotes ? finalOutgNotes : extractMetaOnlyNotes_(finalOutgNotes),
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "NBtoFind" && inputsBundle) {
      const recon = reconstructRelationalTabFromBundle(inputsBundle, "NBtoFind", {
        ymLookupsOverride: inputsYmLookups,
        strictYmWindow,
      });
      const baseVals = clone2D_(recon?.valuesGrid || []);
      if (bridgeOffsetYears > 0) stampBridgeHeaders_(baseVals, "NBtoFind");
      /** @type {Record<string, any>} */
      const baseNotes = { ...(recon?.notesGrid || {}) };
      const projected = projectNbToFindRecordToGrid({
        record: inputsBundle.nbRecord || null,
        baseValuesGrid: baseVals,
        baseFormulasGrid: baseVals,
        baseNotesGrid: baseNotes,
        ymLookups: inputsYmLookups,
        strictYmWindow,
      });
      const nbAuthStaticRows0 = new Set();
      if (inputsBundle?.nbRecord?.reconciled_rollups) {
        for (const k of Object.keys(inputsBundle.nbRecord.reconciled_rollups)) {
          const r0 = Number(k);
          if (Number.isInteger(r0) && r0 >= 0 && !(bridgeOffsetYears > 0 && r0 === 0)) {
            nbAuthStaticRows0.add(r0);
          }
        }
      }
      const finalVals =
        recon?.valuesGrid?.length > 0
          ? overlaySparseReconForValuesOnly_(
              projected.valuesGrid,
              projected.formulasGrid,
              recon.valuesGrid,
              nbAuthStaticRows0.size > 0 ? { authoritativeStaticRows0: nbAuthStaticRows0 } : undefined
            )
          : projected.valuesGrid;
      /** @type {Record<string, any>} */
      const finalNotes = {
        ...(recon?.notesGrid || {}),
        ...(projected.notesGrid || {}),
      };
      if (baseNotes.__dateCells || /** @type {any} */ (projected.notesGrid)?.__dateCells) {
        finalNotes.__dateCells = {
          ...(baseNotes.__dateCells || {}),
          ...(/** @type {any} */ (projected.notesGrid)?.__dateCells || {}),
        };
      }
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: finalVals.length,
        col_count: finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: finalVals,
        formulas_grid: !valuesOnly ? projected.formulasGrid : [],
        notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "Budget" && inputsBundle) {
      const budItems = inputsBundle.budgetItems || [];
      const perFy = isBudgetPerFyEnabled(budItems, inputsBundle?.rollups?._budgetRollups);
      const fyStartYms = [
        String(inputsYmLookups?.Budget?.colToYm?.get(6) || "").trim(),
        String(inputsYmLookups?.Budget?.colToYm?.get(21) || "").trim(),
        String(inputsYmLookups?.Budget?.colToYm?.get(36) || "").trim(),
      ];
      const occupied = new Set(budItems.map((it) => Number(it.sheet_row_num)).filter(Number.isInteger));
      const occupiedPerFyRows = [new Set(), new Set(), new Set()];
      if (perFy) {
        for (const it of budItems) {
          const rn = Number(it?.sheet_row_num);
          if (!Number.isInteger(rn) || !isPerFyBudgetSection(it?.section, rn)) continue;
          const fIdx = fyStartYms.indexOf(String(it?.fy_start_ym || "").trim());
          if (fIdx >= 0 && fIdx <= 2) occupiedPerFyRows[fIdx].add(rn);
        }
      }
      const recon = reconstructRelationalTabFromBundle(inputsBundle, "Budget", {
        ymLookupsOverride: inputsYmLookups,
        strictYmWindow,
      });
      const cleanBaseVals = clone2D_(recon?.valuesGrid || []);
      const cleanBaseForms = clone2D_(recon?.valuesGrid || []);
      /** @type {Record<string, any>} */
      const cleanBaseNotes = { ...(recon?.notesGrid || {}) };
      const baseBudItems = parseBudgetTabToItems({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        valuesGrid: cleanBaseVals,
        formulasGrid: cleanBaseForms,
        notesGrid: cleanBaseNotes,
      });
      const rowsToClear = new Set(
        baseBudItems
          .map((it) => Number(it.sheet_row_num))
          .filter((rn) => Number.isInteger(rn) && (perFy ? !isPerFyBudgetSection(null, rn) && !occupied.has(rn) : !occupied.has(rn)))
      );
      if (rowsToClear.size > 0) {
        clearUnoccupiedBudgetInputs_(cleanBaseVals, cleanBaseForms, cleanBaseNotes, rowsToClear);
      }
      if (perFy) {
        const allPerFyCandidateRows = new Set();
        for (let r = 58; r <= 112; r++) allPerFyCandidateRows.add(r);
        for (let r = 126; r <= 141; r++) allPerFyCandidateRows.add(r);
        for (let r = 149; r <= 251; r++) allPerFyCandidateRows.add(r);
        for (let fIdx = 0; fIdx < 3; fIdx++) {
          const meta = getBudgetFyMetaCols(fIdx, true);
          const clearCols = [
            meta.nameCol,
            meta.equivCol,
            meta.startCol,
            meta.endCol,
            meta.delCol,
            ...Array.from({ length: 12 }, (_, m) => meta.monthStartCol + m),
          ];
          for (const rn of allPerFyCandidateRows) {
            if (occupiedPerFyRows[fIdx].has(rn)) continue;
            const r0 = rn - 1;
            for (const c of clearCols) {
              if (cleanBaseVals[r0] && c < cleanBaseVals[r0].length) {
                if (typeof cleanBaseForms?.[r0]?.[c] !== "string" || !cleanBaseForms[r0][c].startsWith("=")) {
                  cleanBaseVals[r0][c] = "";
                }
              }
              if (cleanBaseForms[r0] && c < cleanBaseForms[r0].length) {
                if (typeof cleanBaseForms[r0][c] !== "string" || !cleanBaseForms[r0][c].startsWith("=")) {
                  cleanBaseForms[r0][c] = "";
                }
              }
              delete cleanBaseNotes[`${r0}:${c}`];
            }
          }
        }
      }
      if (bridgeOffsetYears > 0) {
        stampBridgeHeaders_(cleanBaseVals, "Budget");
        stampBridgeHeaders_(cleanBaseForms, "Budget");
      }
      const projected = projectBudgetItemsToGrid({
        items: budItems,
        baseValuesGrid: cleanBaseVals,
        baseFormulasGrid: cleanBaseForms,
        baseNotesGrid: cleanBaseNotes,
        ymLookups: inputsYmLookups,
        strictYmWindow,
        perFyListsEnabled: perFy,
      });
      const budAuthStaticRows0 = new Set();
      if (inputsBundle?.rollups?._budgetRollups?.rows) {
        const isBudgetInputRow1 = (rn) =>
          (rn >= 5 && rn <= 9) ||
          (rn >= 13 && rn <= 17) ||
          (rn >= 21 && rn <= 25) ||
          (rn >= 58 && rn <= 112) ||
          (rn >= 118 && rn <= 120) ||
          (rn >= 126 && rn <= 143) ||
          (rn >= 149 && rn <= 251);
        for (const k of Object.keys(inputsBundle.rollups._budgetRollups.rows)) {
          const r0 = Number(k);
          if (Number.isInteger(r0) && r0 >= 0 && !isBudgetInputRow1(r0 + 1) && !(bridgeOffsetYears > 0 && r0 === 0)) {
            budAuthStaticRows0.add(r0);
          }
        }
      }
      const finalVals =
        recon?.valuesGrid?.length > 0
          ? overlaySparseReconForValuesOnly_(
              projected.valuesGrid,
              projected.formulasGrid,
              recon.valuesGrid,
              budAuthStaticRows0.size > 0 ? { authoritativeStaticRows0: budAuthStaticRows0 } : undefined
            )
          : projected.valuesGrid;
      const colIdxToLettersLocal = (c0) => {
        let n = c0 + 1;
        let out = "";
        while (n > 0) {
          const rem = (n - 1) % 26;
          out = String.fromCharCode(65 + rem) + out;
          n = Math.floor((n - 1) / 26);
        }
        return out;
      };
      if (!valuesOnly) {
        const monthly36Cols = [];
        for (const blk of [
          { start: 6, count: 12 },
          { start: 21, count: 12 },
          { start: 36, count: 12 },
        ]) {
          for (let i = 0; i < blk.count; i++) monthly36Cols.push(blk.start + i);
        }
        for (const bi of budItems) {
          const pinnedRn = bi?.sheet_row_num != null ? Number(bi.sheet_row_num) : NaN;
          const rn =
            bi?.sheet_row_num != null && Number.isInteger(pinnedRn)
              ? pinnedRn
              : projected.placedRowByItemId?.get(bi?.id);
          if (!Number.isInteger(rn) || rn < 58 || rn > 112) continue;
          const itemFyIdx = perFy ? fyStartYms.indexOf(String(bi?.fy_start_ym || "").trim()) : -1;
          if (perFy && (itemFyIdx < 0 || itemFyIdx > 2)) continue;
          const itemMeta = getBudgetFyMetaCols(perFy ? itemFyIdx : 0, perFy);
          const equivL = colIdxToLettersLocal(itemMeta.equivCol);
          const startL = colIdxToLettersLocal(itemMeta.startCol);
          const endL = colIdxToLettersLocal(itemMeta.endCol);
          const costL = colIdxToLettersLocal(itemMeta.costCol);
          const costColIdx = itemMeta.costCol;
          const r0 = rn - 1;
          const mv = bi?.monthly_values && typeof bi.monthly_values === "object" ? bi.monthly_values : {};
          const cf = bi?.custom_formulas && typeof bi.custom_formulas === "object" ? bi.custom_formulas : {};
          const curCostF = projected.formulasGrid?.[r0]?.[costColIdx];
          const hasCostFormula = typeof curCostF === "string" && curCostF.trim().startsWith("=");
          if (!hasCostFormula && cf["5"] !== "" && cf["fg:5"] !== "") {
            while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
            while (projected.formulasGrid[r0].length <= costColIdx) projected.formulasGrid[r0].push("");
            projected.formulasGrid[r0][costColIdx] = `=(${equivL}${rn}/12)+if(${equivL}${rn}="","",if(${equivL}${rn}/12<KeyInfo!$B$83,0,((${equivL}${rn}/12)-KeyInfo!$B$83)*KeyInfo!$C$84))+if((${equivL}${rn}/12)<KeyInfo!$B$90,0,if((${equivL}${rn}/12)>KeyInfo!$B$91,(KeyInfo!$B$91-KeyInfo!$B$90)*KeyInfo!$C$93,((${equivL}${rn}/12)-KeyInfo!$B$90)*KeyInfo!$C$93))`;
          }
          const targetMonthCols = perFy
            ? Array.from({ length: 12 }, (_, m) => itemMeta.monthStartCol + m)
            : monthly36Cols;
          for (const c0 of targetMonthCols) {
            if (cf[`fg:${c0}`] === "") continue;
            const curF = projected.formulasGrid?.[r0]?.[c0];
            const isTemplateCurF = typeof curF === "string" && isBudgetSalaryTemplateFormula(curF);
            const mvVal = mv[String(c0)];
            const hasStaticMv = mvVal !== undefined && mvVal !== null && String(mvVal).trim() !== "";
            if (hasStaticMv && !isTemplateCurF) continue;
            if (typeof curF === "string" && curF.trim().startsWith("=") && !isTemplateCurF) continue;
            const colL = colIdxToLettersLocal(c0);
            while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
            while (projected.formulasGrid[r0].length <= c0) projected.formulasGrid[r0].push("");
            projected.formulasGrid[r0][c0] = `=if($${equivL}${rn}=0,"", if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),$${costL}${rn},""))`;
          }
        }
        if (perFy) {
          for (const rn of [142, 143]) {
            const r0 = rn - 1;
            const srcVal = finalVals?.[r0]?.[4] ?? "";
            while (finalVals.length <= r0) finalVals.push([]);
            while (finalVals[r0].length <= 75) finalVals[r0].push("");
            finalVals[r0][70] = srcVal;
            finalVals[r0][75] = srcVal;
            while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
            while (projected.formulasGrid[r0].length <= 75) projected.formulasGrid[r0].push("");
            projected.formulasGrid[r0][70] = `=E${rn}`;
            projected.formulasGrid[r0][75] = `=E${rn}`;
          }
          // Rewrite legacy FY1 column refs ($B-$F / $B$142) inside FY2/FY3 projected formulas so supaFormulas match healed Sheet formulas.
          const perFySummaryRows0 = [112, 113, 141, 143, 144, 251, 252];
          for (const r0 of perFySummaryRows0) {
            const fRow = projected.formulasGrid?.[r0];
            if (!Array.isArray(fRow)) continue;
            for (let c0 = 21; c0 <= 47; c0++) {
              if (c0 > 32 && c0 < 36) continue;
              const f = fRow[c0];
              if (typeof f !== "string" || !f.trim().startsWith("=")) continue;
              const targetDelColL = c0 >= 36 ? "BX" : "BS";
              let nextF = f.replace(
                /(?<![A-Z0-9_!])(\$?)E(\$?(?:58|112|126|141|143|149|251)\b)/gi,
                (_, d1, rowPart) => `${d1}${targetDelColL}${rowPart}`
              );
              if (r0 === 141) {
                const targetPctColL = c0 >= 36 ? "BU" : "BP";
                nextF = nextF.replace(
                  /(?<![A-Z0-9_!])(\$?)B(\$?142\b)/gi,
                  (_, d1, rowPart) => `${d1}${targetPctColL}${rowPart}`
                );
              }
              if (nextF !== f) fRow[c0] = nextF;
            }
          }
          for (let r0 = 57; r0 <= 111; r0++) {
            const fRow = projected.formulasGrid?.[r0];
            if (!Array.isArray(fRow)) continue;
            const rNum = r0 + 1;
            const salRe = new RegExp(`(?<![A-Z0-9_!])(\\$?)([B-F])(\\$?${rNum}\\b)`, "gi");
            for (let c0 = 21; c0 <= 47; c0++) {
              if (c0 > 32 && c0 < 36) continue;
              const f = fRow[c0];
              if (typeof f !== "string" || !isBudgetSalaryTemplateFormula(f)) continue;
              const colMap = c0 >= 36
                ? { B: "BU", C: "BV", D: "BW", E: "BX", F: "BY" }
                : { B: "BP", C: "BQ", D: "BR", E: "BS", F: "BT" };
              const nextF = f.replace(salRe, (_, d1, colL, rowPart) => `${d1}${colMap[colL.toUpperCase()]}${rowPart}`);
              if (nextF !== f) fRow[c0] = nextF;
            }
          }
        }
      }
      const ruleCells = inputsBundle?.rollups?._budgetRollups?._salaryRuleCells;
      const parityCells = inputsBundle?.rollups?._budgetRollups?._salaryParityCells;
      const prevRuleCells = inputsBundle?.rollups?._budgetRollups?._prevSalaryRuleCells;
      const ruleFormulaMetaForCol_ = (c0) => {
        const fyOff = perFy ? (getBudgetColFyIdx(c0) ?? 0) : 0;
        const m = getBudgetFyMetaCols(fyOff, perFy);
        return {
          equivL: colIdxToLettersLocal(m.equivCol),
          startL: colIdxToLettersLocal(m.startCol),
          endL: colIdxToLettersLocal(m.endCol),
          costL: colIdxToLettersLocal(m.costCol),
        };
      };
      if (ruleCells && typeof ruleCells === "object") {
        for (const [rcKey, rcVal] of Object.entries(ruleCells)) {
          if (PROTOTYPE_KEYS.has(rcKey)) continue;
          const [rStr, cStr] = rcKey.split(":");
          const rn = Number(rStr);
          const c0 = Number(cStr);
          if (!Number.isInteger(rn) || rn < 58 || rn > 112 || !Number.isInteger(c0) || c0 < 6) continue;
          const r0 = rn - 1;
          while (finalVals.length <= r0) finalVals.push([]);
          while (finalVals[r0].length <= c0) finalVals[r0].push("");
          finalVals[r0][c0] = rcVal;
          if (!valuesOnly) {
            const numRc =
              rcVal !== undefined && rcVal !== null && String(rcVal).trim() !== "" ? Number(rcVal) : NaN;
            const colL = colIdxToLettersLocal(c0);
            const { equivL, startL, endL } = ruleFormulaMetaForCol_(c0);
            while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
            while (projected.formulasGrid[r0].length <= c0) projected.formulasGrid[r0].push("");
            projected.formulasGrid[r0][c0] = Number.isFinite(numRc)
              ? parityCells && Object.prototype.hasOwnProperty.call(parityCells, rcKey)
                ? `=if($${equivL}${rn}=0,"",${numRc})`
                : `=if($${equivL}${rn}=0,"", if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),${numRc},""))`
              : rcVal;
          }
        }
      }
      if (!valuesOnly && prevRuleCells && typeof prevRuleCells === "object") {
        const budItemByRow = new Map();
        const budItemByFyAndRow = new Map();
        for (const bi of budItems) {
          const brn = Number(bi?.sheet_row_num);
          if (!Number.isInteger(brn)) continue;
          if (!budItemByRow.has(brn)) budItemByRow.set(brn, bi);
          const fIdx = perFy ? fyStartYms.indexOf(String(bi?.fy_start_ym || "").trim()) : -1;
          if (fIdx >= 0) budItemByFyAndRow.set(`${fIdx}:${brn}`, bi);
        }
        for (const rcKey of Object.keys(prevRuleCells)) {
          if (PROTOTYPE_KEYS.has(rcKey)) continue;
          if (ruleCells && Object.prototype.hasOwnProperty.call(ruleCells, rcKey)) continue;
          const [rStr, cStr] = rcKey.split(":");
          const rn = Number(rStr);
          const c0 = Number(cStr);
          if (!Number.isInteger(rn) || rn < 58 || rn > 112 || !Number.isInteger(c0) || c0 < 6) continue;
          const fyOff = perFy ? getBudgetColFyIdx(c0) : null;
          const item =
            (perFy && Number.isInteger(fyOff) ? budItemByFyAndRow.get(`${fyOff}:${rn}`) : null) ||
            budItemByRow.get(rn);
          if (item?.custom_formulas?.[`fg:${c0}`] === "") continue;
          const r0 = rn - 1;
          const curF = projected.formulasGrid?.[r0]?.[c0];
          if (typeof curF === "string" && curF.trim().startsWith("=") && !isBudgetSalaryTemplateFormula(curF)) continue;
          const colL = colIdxToLettersLocal(c0);
          const { equivL, startL, endL, costL } = ruleFormulaMetaForCol_(c0);
          while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
          while (projected.formulasGrid[r0].length <= c0) projected.formulasGrid[r0].push("");
          projected.formulasGrid[r0][c0] = `=if($${equivL}${rn}=0,"", if(AND($${startL}${rn}<=${colL}$1,OR($${endL}${rn}>${colL}$1,$${endL}${rn}="")),$${costL}${rn},""))`;
        }
      }
      /** @type {Record<string, any>} */
      const finalNotes = {
        ...(recon?.notesGrid || {}),
        ...(projected.notesGrid || {}),
      };
      if (cleanBaseNotes.__dateCells || /** @type {any} */ (projected.notesGrid)?.__dateCells) {
        finalNotes.__dateCells = {
          ...(cleanBaseNotes.__dateCells || {}),
          ...(/** @type {any} */ (projected.notesGrid)?.__dateCells || {}),
        };
      }
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: finalVals.length,
        col_count: finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: finalVals,
        formulas_grid: !valuesOnly ? projected.formulasGrid : [],
        notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
        updated_at: new Date().toISOString(),
      };
      continue;
    }

    if (tabName === "KeyInfo" && tenantKeyInfo) {
      const baseKiGrid = Array.isArray(keyInfoBaselineGrid) && keyInfoBaselineGrid.length > 0
        ? keyInfoBaselineGrid
        : null;
      const kiGrid = projectTenantKeyInfoToClientKeyInfoGrid(
        tenantKeyInfo,
        baseKiGrid
      );
      const kiNotes = includeNotes
        ? (finBundle?.config?.tab_meta?.KeyInfo?.notes_grid || finBundle?.config?.client_key_info_notes || {})
        : {};
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: kiGrid.length,
        col_count: kiGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        values_grid: kiGrid,
        formulas_grid: !valuesOnly ? kiGrid : [],
        notes_grid: kiNotes && typeof kiNotes === "object" ? kiNotes : {},
        updated_at: tenantKeyInfo.updated_at || null,
      };
      continue;
    }

    if (isPhase5Tab_(tabName) && tabName !== "KeyInfo" && finBundle) {
      const finRec = reconstructRelationalFinancialTabFromBundle(finBundle, tabName, {
        includeFormulas: Boolean(!valuesOnly && tabName === "Cash"),
      });
      if (finRec) {
        let finalVals = (finRec.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
        let finalForms = !valuesOnly
          ? (finRec.formulas_grid || finRec.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : []))
          : [];
        /** @type {Record<string, any>} */
        let finalNotes = { ...(finRec.notes_grid || {}) };
        if (bridgeOffsetYears > 0) {
          stampBridgeHeaders_(finalVals, tabName);
          if (!valuesOnly) stampBridgeHeaders_(finalForms, tabName);
        }
        if (tabName === "Cash" && inputsBundle) {
          const projected = projectCashAdjustmentsToGrid({
            adjustments: inputsBundle.cashAdjustments || [],
            baseValuesGrid: finalVals,
            baseFormulasGrid: finalForms,
            baseNotesGrid: finalNotes,
            preferComputedFormulaValues: true,
            strictYmWindow,
            materializeImportrangeForBridge: true,
          });
          finalVals = projected.valuesGrid;
          if (!valuesOnly) finalForms = projected.formulasGrid;
          finalNotes = projected.notesGrid;
          const hasCustomOutgoingsCash = (inputsBundle.outgoingItems || []).some(
            (it) => it?.section === "expense" && !it?.is_hidden && hasCustomOutgoingMonthlyCashOrVat(it)
          );
          if (hasCustomOutgoingsCash) {
            const overrideMap =
              finalNotes.__cashStaticOverrideCells && typeof finalNotes.__cashStaticOverrideCells === "object"
                ? { ...finalNotes.__cashStaticOverrideCells }
                : {};
            for (const r0 of [15, 20, 62]) {
              const rNum = r0 + 1;
              for (let c0 = 1; c0 <= 36; c0++) {
                const curF = !valuesOnly ? finalForms?.[r0]?.[c0] : "";
                const hasCustomFormula =
                  typeof curF === "string" &&
                  curF.trim().startsWith("=") &&
                  !isCanonicalCashBlueprintFormula(curF, rNum);
                if (hasCustomFormula) continue;
                overrideMap[`${r0}:${c0}`] = true;
                if (!valuesOnly) {
                  while (finalForms.length <= r0) finalForms.push([]);
                  while (finalForms[r0].length <= c0) finalForms[r0].push("");
                  finalForms[r0][c0] = finalVals?.[r0]?.[c0] ?? 0;
                }
              }
            }
            finalNotes.__cashStaticOverrideCells = overrideMap;
          }
        }
        if (tabName === "Performance" && !valuesOnly) {
          const perfMetaFormulas = finBundle?.config?.tab_meta?.Performance?.formulas_grid;
          if (Array.isArray(perfMetaFormulas) && perfMetaFormulas.length > 0) {
            for (const rowNum of [2, 8, 9, 16, 17, 24, 25, 32, 42, 55, 72]) {
              const r0 = rowNum - 1;
              const metaRow = perfMetaFormulas[r0];
              if (!Array.isArray(metaRow)) continue;
              while (finalForms.length <= r0) finalForms.push([]);
              for (let c0 = 0; c0 < metaRow.length; c0++) {
                const fStr = typeof metaRow[c0] === "string" && metaRow[c0].trim().startsWith("=") ? metaRow[c0] : "";
                if (!fStr) continue;
                while (finalForms[r0].length <= c0) finalForms[r0].push("");
                finalForms[r0][c0] = fStr;
              }
            }
          }
        }
        outByTab[tabName] = {
          sheet_role: "client",
          tab_name: tabName,
          row_count: Math.max(finRec.row_count || 0, finalVals.length),
          col_count: Math.max(
            finRec.col_count || 0,
            finalVals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
          ),
          values_grid: finalVals,
          formulas_grid: finalForms,
          notes_grid: includeNotes ? finalNotes : extractMetaOnlyNotes_(finalNotes),
          updated_at: finRec.updated_at || null,
        };
        continue;
      }
    }

    if (tabName === "Delivered") {
      const meta = deliveredMetaRes?.data?.metadata || ctx.metadata || {};
      const parsedCell = parseBtbConversationsCell(meta.btb_conversations_cell || DEFAULT_BTB_CONVERSATIONS_CELL);
      const isDeliveredTabTarget = !parsedCell.ok || parsedCell.tabName === "Delivered";
      const targetCoord = isDeliveredTabTarget
        ? {
            row0: parsedCell.ok ? parsedCell.row0 : 80,
            col0: parsedCell.ok ? parsedCell.col0 : 3,
          }
        : null;
      const metaCount = meta.btb_conversations_count;
      const effectiveCount =
        metaCount !== undefined && metaCount !== null ? metaCount : fallbackDeliveredD81;
      const deliveredVals = buildDeliveredGridForBridge_(effectiveCount, targetCoord);
      outByTab[tabName] = {
        sheet_role: "client",
        tab_name: tabName,
        row_count: deliveredVals.length,
        col_count: targetCoord ? Math.max(4, targetCoord.col0 + 1) : 4,
        values_grid: deliveredVals,
        formulas_grid: !valuesOnly ? deliveredVals : [],
        notes_grid: {},
        updated_at: new Date().toISOString(),
      };
    }
  }

  return outByTab;
}

export async function projectRelationalTabForBridge(ctx, tabName, options = {}) {
  const map = await projectRelationalTabsForBridge(ctx, [tabName], options);
  return map[tabName] || null;
}

/**
 * Compares all editable cell positions and notes on `tabName` between a
 * legacy projected tab record and a direct SQL projected tab record.
 * Used by `shadow` mode and Stage 0 parity gates.
 * @param {string} tabName
 * @param {any} [legacyRec]
 * @param {any} [directRec]
 * @param {{ isEditableCellFn?: (...args: any[]) => any, areEquivalentFn?: (...args: any[]) => any, isTextOnlyCellFn?: (...args: any[]) => any, isWithinNoteBoundsFn?: (...args: any[]) => any, noteTabs?: Set<string>, colToLetterFn?: (c: any) => string }} [opts]
 */
export function compareBridgeProjectedEditableCells(
  tabName,
  legacyRec = null,
  directRec = null,
  {
    /** @type {((...args: any[]) => any) | undefined} */
    isEditableCellFn = undefined,
    /** @type {((...args: any[]) => any) | undefined} */
    areEquivalentFn = undefined,
    /** @type {(...args: any[]) => any} */
    isTextOnlyCellFn = () => false,
    /** @type {(...args: any[]) => any} */
    isWithinNoteBoundsFn = () => true,
    noteTabs = new Set(["Confirmed", "Pipeline", "Outgoings", "Cash", "Salaries", "NBtoFind", "Budget"]),
    colToLetterFn = (c) => String(c),
  } = {}
) {
  const diffs = [];
  if (typeof isEditableCellFn !== "function" || typeof areEquivalentFn !== "function") {
    throw new Error("compareBridgeProjectedEditableCells requires isEditableCellFn and areEquivalentFn.");
  }

  const lVals = Array.isArray(legacyRec?.values_grid) ? legacyRec.values_grid : [];
  const dVals = Array.isArray(directRec?.values_grid) ? directRec.values_grid : [];
  const lForms = Array.isArray(legacyRec?.formulas_grid) ? legacyRec.formulas_grid : [];
  const dForms = Array.isArray(directRec?.formulas_grid) ? directRec.formulas_grid : [];

  const headerRow =
    (Array.isArray(lForms[0]) && lForms[0].length > 0 ? lForms[0] : null) ||
    (Array.isArray(lVals[0]) && lVals[0].length > 0 ? lVals[0] : null) ||
    (Array.isArray(dVals[0]) && dVals[0].length > 0 ? dVals[0] : []);
  const isJobCosting =
    tabName === "Confirmed" || tabName === "Pipeline"
      ? (isJobCostingStyle({ headers: headerRow }) || isWave10DualDirectCostsHeader(headerRow))
      : false;

  const isJobsTab = tabName === "Confirmed" || tabName === "Pipeline";
  const lNotesByRow = isJobsTab ? parseNotesByRowCol_(legacyRec?.notes_grid) : null;
  const dNotesByRow = isJobsTab ? parseNotesByRowCol_(directRec?.notes_grid) : null;

  const maxR = Math.max(lVals.length, dVals.length);
  for (let r = 0; r < maxR; r++) {
    const lr = Array.isArray(lVals[r]) ? lVals[r] : [];
    const dr = Array.isArray(dVals[r]) ? dVals[r] : [];
    const lfr = Array.isArray(lForms[r]) ? lForms[r] : [];
    const dfr = Array.isArray(dForms[r]) ? dForms[r] : [];
    if (
      isJobsTab &&
      r >= 1 &&
      !isJobTabRowOccupied(tabName, r, lr, lfr, lNotesByRow?.get(r), { isJobCosting }) &&
      !isJobTabRowOccupied(tabName, r, dr, dfr, dNotesByRow?.get(r), { isJobCosting })
    ) {
      continue;
    }
    const maxC = Math.max(lr.length, dr.length, lfr.length, dfr.length);

    for (let c = 0; c < maxC; c++) {
      if (!isEditableCellFn(tabName, r, c, { isJobCosting, headerRow })) continue;
      const lv = lr[c] ?? "";
      const dv = dr[c] ?? "";
      const lf = typeof lfr[c] === "string" && lfr[c].trim().startsWith("=") ? lfr[c].trim() : "";
      const df = typeof dfr[c] === "string" && dfr[c].trim().startsWith("=") ? dfr[c].trim() : "";
      const eqOpts = isTextOnlyCellFn(tabName, r, c) ? { strictText: true } : undefined;

      if (!areEquivalentFn(lv, dv, eqOpts)) {
        // Formula-only cell where value was not pre-evaluated symmetrically vs direct
        if (!(lf && df && lf === df)) {
          diffs.push({
            tabName,
            kind: "value",
            cellA1: `${colToLetterFn(c)}${r + 1}`,
            row0: r,
            col0: c,
            legacy: lv,
            direct: dv,
          });
        }
      }
      if (lf !== df) {
        const isTemplateOnlyFormula =
          !df &&
          Boolean(lf) &&
          areEquivalentFn(lv, dv, eqOpts) &&
          ((tabName === "Cash" && isCanonicalCashBlueprintFormula(lf, r + 1)) ||
            ((tabName === "Confirmed" || tabName === "Pipeline") &&
              (isOverridableJobCostingDefaultFormula_(tabName, c, lf, isJobCosting) ||
                (String(lv ?? "").trim() === "" && String(dv ?? "").trim() === ""))) ||
            (tabName === "Budget" &&
              r >= 57 &&
              r <= 111 &&
              String(lv ?? "").trim() === "" &&
              String(dv ?? "").trim() === ""));
        if (!isTemplateOnlyFormula) {
          diffs.push({
            tabName,
            kind: "formula",
            cellA1: `${colToLetterFn(c)}${r + 1}`,
            row0: r,
            col0: c,
            legacy: lf,
            direct: df,
          });
        }
      }
      if (diffs.length >= 25) return diffs;
    }
  }

  if (noteTabs.has(tabName)) {
    const lNotes = legacyRec?.notes_grid && typeof legacyRec.notes_grid === "object" ? legacyRec.notes_grid : {};
    const dNotes = directRec?.notes_grid && typeof directRec.notes_grid === "object" ? directRec.notes_grid : {};
    const noteKeys = new Set([
      ...Object.keys(lNotes).filter((k) => k && !k.startsWith("__") && !PROTOTYPE_KEYS.has(k)),
      ...Object.keys(dNotes).filter((k) => k && !k.startsWith("__") && !PROTOTYPE_KEYS.has(k)),
    ]);
    for (const k of noteKeys) {
      const colon = k.indexOf(":");
      if (colon <= 0) continue;
      const r0 = parseInt(k.slice(0, colon), 10);
      const c0 = parseInt(k.slice(colon + 1), 10);
      if (!Number.isInteger(r0) || !Number.isInteger(c0)) continue;
      if (!isWithinNoteBoundsFn(tabName, r0, c0)) continue;
      if (!isEditableCellFn(tabName, r0, c0, { isJobCosting, headerRow })) continue;
      const ln = String(lNotes[k] ?? "").trim();
      const dn = String(dNotes[k] ?? "").trim();
      if (ln !== dn) {
        diffs.push({
          tabName,
          kind: "note",
          cellA1: `${colToLetterFn(c0)}${r0 + 1}`,
          row0: r0,
          col0: c0,
          legacy: ln,
          direct: dn,
        });
        if (diffs.length >= 25) return diffs;
      }
    }
  }

  return diffs;
}
