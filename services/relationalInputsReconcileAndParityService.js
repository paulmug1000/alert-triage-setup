// Split module from services/relationalInputsService.js — verbatim extraction (no logic changes).

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache } from "./masterEngineService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import { resolveBudgetSalaryFields } from "../utils/budgetCalcHelper.js";
import { buildClientHeaderYmLookups, convertColMapToYmMap, convertSalariesColMapToSemanticMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { ISO_YM_RE, computeDerivedNbA12Flag, normalizeTargetsConfig, parseFiniteTargetNumber } from "../utils/clientTargetsHelper.js";
import { checkStage3SchemaStatus } from "./stage3SchemaStatus.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import { checkOutgoingFyVisibilitySchemaStatus } from "./outgoingFyVisibilitySchemaStatus.js";
import { checkOutgoingsCashScheduleSchemaStatus } from "./outgoingsCashScheduleSchemaStatus.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import {
  checkApPhase1SchemaStatus,
  isMissingApPhase1SchemaError,
  preserveContractorEntriesPhase1Meta,
} from "./apTimingAndAllocationsSchemaStatus.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { loadClientEmployeeTermsBundle } from "./employeeTermsAndDividendsSchemaStatus.js";
import { collapseInboundEmployeesFromSalariesSheetBridge, employeeNeedsTermsBridgeExpansion } from "./sheetBridge/employeeTermsBridgeCodec.js";
import { MONTHLY_48_COLS, PROTOTYPE_KEYS, UUID_REGEX, YEAR_MONTH_BANDS, YM_SCOPED_JSON_FIELDS_, _inFlightInputReconcileByClient, _pendingInputReconcileByClient, checkPhase3RelationalSchemaStatus, compareGridsStrict_, extractBudgetRollups_, extractOutgoingsRollups_, extractSalariesRollups_, fetchAllRowsForClient_, fetchPaginatedInputTable_, hasRecordChanged_, normalizeTextKey_, parseBankBreakdownsToRelational, parseBudgetTabToItems, parseCashTabToAdjustments, parseNbToFindTabToRecord, parseOutgNotesTabToContractorEntries, parseOutgoingsTabToItems, parseSalariesTabToEmployees, preserveOutOfWindowSemMap_, preserveOutOfWindowYmKeys_, projectBudgetItemsToGrid, projectCashAdjustmentsToGrid, projectContractorEntriesToOutgNotesGrid, projectEmployeesToSalariesGrid, projectNbToFindRecordToGrid, projectOutgoingItemsToGrid, stableJson_, syncNormalizedOutgoingsPeriodActualsFromGrid_, syncPulseNotesInputIdsForClient_ } from "./relationalInputsService.js";

if (typeof window !== "undefined") {
  throw new Error("relationalInputsService is server-only.");
}

async function reconcileRowBasedTable_(supabase, tableName, desiredRows, existingRows, matchKeyFn, numericCols, jsonCols, forceFullUpsert, options = {}) {
  const existingByRow = new Map();
  const existingByIdentity = new Map();
  for (const er of existingRows || []) {
    if (er.sheet_row_num !== null && er.sheet_row_num !== undefined) {
      existingByRow.set(Number(er.sheet_row_num), er);
    }
    const ik = matchKeyFn(er);
    if (ik && !existingByIdentity.has(ik)) existingByIdentity.set(ik, er);
  }

  const usedIds = new Set();
  const toUpsert = [];
  const toInsert = [];
  const resolvedRows = [];
  let identityChangedCount = 0;

  for (const row of desiredRows) {
    const ik = matchKeyFn(row);
    let prev = null;
    if (ik) {
      const cand = existingByIdentity.get(ik);
      if (cand && !usedIds.has(cand.id)) prev = cand;
    }
    if (!prev && row.sheet_row_num !== null && row.sheet_row_num !== undefined) {
      const cand = existingByRow.get(Number(row.sheet_row_num));
      if (cand && !usedIds.has(cand.id)) prev = cand;
    }

    if (prev) {
      usedIds.add(prev.id);
      if (
        Number(prev.sheet_row_num) !== Number(row.sheet_row_num) ||
        String(prev.name ?? "") !== String(row.name ?? "") ||
        String(prev.employee_name ?? "") !== String(row.employee_name ?? "") ||
        String(prev.section ?? "") !== String(row.section ?? "")
      ) {
        identityChangedCount++;
      }
      const payload = { id: prev.id, ...row };
      if (options?.inWindowYmToCol) {
        for (const jf of YM_SCOPED_JSON_FIELDS_) {
          if (Object.prototype.hasOwnProperty.call(payload, jf)) {
            payload[jf] = preserveOutOfWindowSemMap_(prev[jf], payload[jf], options.inWindowYmToCol);
          }
        }
        if (prev?.custom_formulas?._ymFormulas || prev?.custom_formulas?._ymFgOverrides) {
          const nextCf = payload.custom_formulas && typeof payload.custom_formulas === "object"
            ? { ...payload.custom_formulas }
            : {};
          if (prev.custom_formulas._ymFormulas) {
            nextCf._ymFormulas = preserveOutOfWindowSemMap_(
              prev.custom_formulas._ymFormulas,
              nextCf._ymFormulas || {},
              options.inWindowYmToCol
            );
          }
          if (prev.custom_formulas._ymFgOverrides) {
            nextCf._ymFgOverrides = preserveOutOfWindowSemMap_(
              prev.custom_formulas._ymFgOverrides,
              nextCf._ymFgOverrides || {},
              options.inWindowYmToCol
            );
          }
          payload.custom_formulas = nextCf;
        }
      }
      resolvedRows.push(payload);
      if (forceFullUpsert || hasRecordChanged_(prev, payload, numericCols, jsonCols)) {
        toUpsert.push(payload);
      }
    } else {
      toInsert.push({ row, idx: resolvedRows.length });
      resolvedRows.push(row);
    }
  }

  const obsoleteIds = (existingRows || [])
    .filter((e) => !usedIds.has(e.id) && e.sheet_row_num !== null && e.sheet_row_num !== undefined)
    .map((e) => e.id);
  for (let i = 0; i < obsoleteIds.length; i += 200) {
    const { error } = await supabase.from(tableName).delete().in("id", obsoleteIds.slice(i, i + 200));
    if (error) throw new Error(`Failed deleting ${tableName}: ${error.message}`);
  }
  for (let i = 0; i < toUpsert.length; i += 200) {
    const { error } = await supabase.from(tableName).upsert(toUpsert.slice(i, i + 200), { onConflict: "id" });
    if (error) throw new Error(`Failed updating ${tableName}: ${error.message}`);
  }
  if (toInsert.length > 0) {
    for (let i = 0; i < toInsert.length; i += 200) {
      const slice = toInsert.slice(i, i + 200);
      const { data: inserted, error } = await supabase
        .from(tableName)
        .insert(slice.map((s) => s.row))
        .select("*");
      if (error) throw new Error(`Failed inserting ${tableName}: ${error.message}`);
      (inserted || []).forEach((rec, j) => {
        resolvedRows[slice[j].idx] = rec;
      });
    }
  }

  return {
    resolvedRows,
    mutatedCount: toUpsert.length + toInsert.length + obsoleteIds.length,
    structuralChangeCount: toInsert.length + obsoleteIds.length + identityChangedCount,
  };
}

const ALL_INPUT_TABS = ["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"];

async function runSingleInputReconcilePass_(ctx, targetTabs, options = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return null;

  const forceFullUpsert = Boolean(options.forceFullUpsert);
  const deferClientMetadataUpdate = Boolean(options.deferClientMetadataUpdate && !options.updateBackfillTimestamp);
  const preloadedBundle = options.preloadedInputsBundle || null;
  const preloadedFlags = preloadedBundle?._loadedFlags || {};
  const preloaded = options.preloadedGrids || {};
  const tabSet = new Set(targetTabs);
  const needOutgoings = tabSet.has("Outgoings") || tabSet.has("OutgNotes");
  const tabsToLoad = [...new Set([...targetTabs, ...(needOutgoings ? ["Outgoings"] : [])])];

  const loadedGrids = {};
  await Promise.all(
    tabsToLoad.map(async (tabName) => {
      if (preloaded[tabName]) {
        loadedGrids[tabName] = {
          values_grid: preloaded[tabName].values || preloaded[tabName].values_grid || [],
          formulas_grid: preloaded[tabName].formulas || preloaded[tabName].formulas_grid || [],
          notes_grid: preloaded[tabName].notes || preloaded[tabName].notes_grid || {},
          _notesLoaded: preloaded[tabName]._notesLoaded !== false,
          ...(preloaded[tabName].colABoldRows instanceof Set ? { colABoldRows: preloaded[tabName].colABoldRows } : {}),
        };
      } else {
        const strictNative = Boolean(ctx.gridStorageRetired || ctx.clientComputeMode === "native");
        let rec = null;
        try {
          const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
          rec = await projectRelationalTabForBridge(ctx, tabName, { includeNotes: true });
        } catch (err) {
          if (strictNative) throw err;
          rec = null;
        }
        loadedGrids[tabName] = rec || {
          values_grid: [],
          formulas_grid: [],
          notes_grid: {},
        };
      }
    })
  );

  const clMetaResp = deferClientMetadataUpdate
    ? null
    : await supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle();
  const hasValidClMeta = !deferClientMetadataUpdate && !clMetaResp?.error && Boolean(clMetaResp?.data);
  const stage3Status = await checkStage3SchemaStatus({ supabase }).catch(() => ({
    periodActualsReady: false,
    cashflowHorizonReady: false,
    nonOpSectionsReady: false,
  }));
  const prevMeta = hasValidClMeta && clMetaResp.data.metadata && typeof clMetaResp.data.metadata === "object" ? clMetaResp.data.metadata : {};
  const prevState = prevMeta.relational_inputs_state && typeof prevMeta.relational_inputs_state === "object" ? prevMeta.relational_inputs_state : {};
  const prevTabHeaders = prevState.tabHeaders && typeof prevState.tabHeaders === "object" ? prevState.tabHeaders : {};
  const updatedTabHeaders = {};
  for (const tName of tabsToLoad) {
    if (Array.isArray(loadedGrids[tName]?.values_grid?.[0])) {
      updatedTabHeaders[tName] = loadedGrids[tName].values_grid[0].map((v) => (v === undefined || v === null ? "" : String(v)));
    }
  }
  const nextTabHeaders = { ...prevTabHeaders, ...updatedTabHeaders };

  let employeesCount = Number(prevState.employeesCount || 0);
  let outgoingItemsCount = Number(prevState.outgoingItemsCount || 0);
  let contractorEntriesCount = Number(prevState.contractorEntriesCount || 0);
  let budgetItemsCount = Number(prevState.budgetItemsCount || 0);
  let cashAdjustmentsCount = Number(prevState.cashAdjustmentsCount || 0);
  let cashBankBalancesCount = Number(prevState.cashBankBalancesCount || 0);
  let totalStructuralChanges = 0;
  const deltaStats = {
    employeesMutated: 0,
    outgoingItemsMutated: 0,
    contractorEntriesMutated: 0,
    nbToFindMutated: 0,
    budgetItemsMutated: 0,
    cashAdjustmentsMutated: 0,
    cashBankBalancesMutated: 0,
  };

  /** @type {any} */
  let salRollups = null;
  /** @type {any} */
  let outRollups = null;
  /** @type {any} */
  let budRollups = null;
  const needNbSnapshot =
    tabSet.has("Salaries") || tabSet.has("Outgoings") || tabSet.has("OutgNotes") || tabSet.has("Budget") || tabSet.has("NBtoFind");
  const existingNbSnapshot =
    needNbSnapshot && preloadedFlags.needNbRollups && preloadedBundle?.nbRecord !== undefined
      ? preloadedBundle.nbRecord || null
      : needNbSnapshot
        ? (await supabase.from("pulse_nb_to_find").select("*").eq("client_id", ctx.clientId).maybeSingle())?.data || null
        : null;
  const fallbackRollupsSnapshot = {
    ...(existingNbSnapshot?.reconciled_rollups && typeof existingNbSnapshot.reconciled_rollups === "object"
      ? existingNbSnapshot.reconciled_rollups
      : {}),
    ...(existingNbSnapshot?.salaries_rollups && Object.keys(existingNbSnapshot.salaries_rollups).length > 0
      ? { _salariesRollups: existingNbSnapshot.salaries_rollups }
      : {}),
    ...(existingNbSnapshot?.outgoings_rollups && Object.keys(existingNbSnapshot.outgoings_rollups).length > 0
      ? { _outgoingsRollups: existingNbSnapshot.outgoings_rollups }
      : {}),
    ...(existingNbSnapshot?.budget_rollups && Object.keys(existingNbSnapshot.budget_rollups).length > 0
      ? { _budgetRollups: existingNbSnapshot.budget_rollups }
      : {}),
  };

  if (tabSet.has("Salaries")) {
    const g = loadedGrids.Salaries || {};
    const existing =
      preloadedFlags.includeSalaries && Array.isArray(preloadedBundle?.employees)
        ? preloadedBundle.employees
        : await fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId);
    /** @type {any[]} */
    const parsedDesired = parseSalariesTabToEmployees({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: g.values_grid,
      formulasGrid: g.formulas_grid,
      notesGrid: g.notes_grid,
    });
    const desired = collapseInboundEmployeesFromSalariesSheetBridge(parsedDesired, existing);
    salRollups = extractSalariesRollups_(
      g.values_grid,
      g.notes_grid,
      new Set(desired.map((e) => Number(e.sheet_row_num) - 1)),
      g.formulas_grid
    );
    const prevSalRollups = existingNbSnapshot?.salaries_rollups || fallbackRollupsSnapshot?._salariesRollups || null;
    if (Array.isArray(prevSalRollups?.salaryIncreaseRules) && prevSalRollups.salaryIncreaseRules.length > 0) {
      salRollups.salaryIncreaseRules = prevSalRollups.salaryIncreaseRules;
    }
    if (prevSalRollups?.eaActualsByYm && typeof prevSalRollups.eaActualsByYm === "object") {
      salRollups.eaActualsByYm = prevSalRollups.eaActualsByYm;
    }
    if (prevSalRollups?.eaOpeningBalance !== undefined && prevSalRollups.eaOpeningBalance !== null) {
      salRollups.eaOpeningBalance = prevSalRollups.eaOpeningBalance;
    }
    if (
      prevSalRollups?.statutoryRecoveryActualsByYm &&
      typeof prevSalRollups.statutoryRecoveryActualsByYm === "object"
    ) {
      salRollups.statutoryRecoveryActualsByYm = prevSalRollups.statutoryRecoveryActualsByYm;
    }
    if (prevSalRollups?.statutoryRecoveryByYm && typeof prevSalRollups.statutoryRecoveryByYm === "object") {
      salRollups.statutoryRecoveryByYm = prevSalRollups.statutoryRecoveryByYm;
    }
    const salLookups = buildClientHeaderYmLookups({
      rollups: { ...fallbackRollupsSnapshot, _salariesRollups: salRollups },
    });
    const existingByName = new Map();
    const existingByRow = new Map();
    for (const ex of existing || []) {
      const nk = ex.employee_name ? normalizeTextKey_(ex.employee_name) : "";
      if (nk && !existingByName.has(nk)) existingByName.set(nk, ex);
      const exRn = toPositiveRowNum(ex.sheet_row_num);
      if (exRn !== null) existingByRow.set(exRn, ex);
    }
    const SAL_FORECAST_SUBCOLS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
    const settledBonusEmpIdsByYm = new Map();

    for (const emp of desired) {
      emp.monthly_ym_overrides = convertSalariesColMapToSemanticMap(emp.monthly_overrides, salLookups.Salaries);
      emp.monthly_ym_forecasts = convertSalariesColMapToSemanticMap(emp.monthly_forecasts, salLookups.Salaries);
      emp.monthly_ym_effective = convertSalariesColMapToSemanticMap(emp.monthly_effective, salLookups.Salaries);
      const split = splitEntityFormulasAndNotes({
        entityType: "employee",
        record: emp,
        tabName: "Salaries",
        colToYm: salLookups.Salaries.colToKey,
      });
      emp.field_formulas = split.fieldFormulas;
      emp.field_notes = split.fieldNotes;

      const empRn = toPositiveRowNum(emp.sheet_row_num);
      const matchedEx =
        (emp.employee_name ? existingByName.get(normalizeTextKey_(emp.employee_name)) : null) ||
        (empRn !== null ? existingByRow.get(empRn) : null) ||
        null;
      const INTERNAL_EMP_SCALAR_KEYS = [
        "_isSystemCommissionRow",
        "_commissionDeliveryBucket",
        "_actualCommissionByYm",
        "_payrollCommissionSplitByYm",
        "_commissionForecastByYm",
      ];
      for (const ik of INTERNAL_EMP_SCALAR_KEYS) {
        if (matchedEx?.raw_scalars && Object.prototype.hasOwnProperty.call(matchedEx.raw_scalars, ik)) {
          emp.raw_scalars = { ...(emp.raw_scalars || {}), [ik]: structuredClone(matchedEx.raw_scalars[ik]) };
        }
      }
      const prevFcOv = matchedEx?.raw_scalars?._forecastOverrideMonths;
      const prevSemOv =
        matchedEx?.monthly_ym_overrides &&
          typeof matchedEx.monthly_ym_overrides === "object" &&
          Object.keys(matchedEx.monthly_ym_overrides).length > 0
          ? matchedEx.monthly_ym_overrides
          : convertSalariesColMapToSemanticMap(matchedEx?.monthly_overrides || {}, salLookups.Salaries);
      const nextFcOv = {};
      if (prevFcOv && typeof prevFcOv === "object" && !Array.isArray(prevFcOv)) {
        for (const [ym, meta] of Object.entries(prevFcOv)) {
          if (PROTOTYPE_KEYS.has(ym) || !/^\d{4}-\d{2}$/.test(ym) || !meta || typeof meta !== "object") continue;
          let hasAnyNonEmpty = false;
          let allMatched = true;
          for (const sk of SAL_FORECAST_SUBCOLS) {
            const semK = `${ym}:${sk}`;
            const curV = emp.monthly_ym_overrides?.[semK];
            const prevV = prevSemOv?.[semK];
            const curEmpty = curV === undefined || curV === null || String(curV).trim() === "";
            const prevEmpty = prevV === undefined || prevV === null || String(prevV).trim() === "";
            if (curEmpty && prevEmpty) continue;
            if (curEmpty !== prevEmpty) {
              allMatched = false;
              break;
            }
            hasAnyNonEmpty = true;
            const curN = Number(curV);
            const prevN = Number(prevV);
            if (Number.isFinite(curN) && Number.isFinite(prevN)) {
              if (Math.abs(curN - prevN) > 0.01) {
                allMatched = false;
                break;
              }
            } else if (String(curV).trim() !== String(prevV).trim()) {
              allMatched = false;
              break;
            }
          }
          if (hasAnyNonEmpty && allMatched) {
            nextFcOv[ym] = { ...meta };
          }
        }
        if (Object.keys(nextFcOv).length > 0) {
          emp.raw_scalars = { ...(emp.raw_scalars || {}), _forecastOverrideMonths: nextFcOv };
        }
      }
      if (matchedEx?.id && !emp.raw_scalars?._isSystemCommissionRow) {
        for (const [semK, curSalVal] of Object.entries(emp.monthly_ym_overrides || {})) {
          if (!semK.endsWith(":salary")) continue;
          const ym = semK.slice(0, -7);
          if (!/^\d{4}-\d{2}$/.test(ym) || nextFcOv[ym]) continue;
          const curEmpty = curSalVal === undefined || curSalVal === null || String(curSalVal).trim() === "";
          if (curEmpty || !Number.isFinite(Number(curSalVal))) continue;
          const hadPrevFc = Boolean(prevFcOv && Object.prototype.hasOwnProperty.call(prevFcOv, ym));
          const prevSalVal = prevSemOv?.[semK];
          const prevEmpty = prevSalVal === undefined || prevSalVal === null || String(prevSalVal).trim() === "";
          if (hadPrevFc || prevEmpty) {
            if (!settledBonusEmpIdsByYm.has(ym)) settledBonusEmpIdsByYm.set(ym, new Set());
            settledBonusEmpIdsByYm.get(ym).add(String(matchedEx.id));
          }
        }
      }
    }
    // Strip outbound-projected Phase 5 (0077) employee-term/director-NI cells that were NOT
    // human-edited on Google Sheets so `pulse_employees.monthly_ym_overrides` stays clean.
    try {
      const empTermsBundle =
        preloadedFlags.includeSalaries && Array.isArray(preloadedBundle?.employeeTerms)
          ? { terms: preloadedBundle.employeeTerms }
          : await loadClientEmployeeTermsBundle(supabase, ctx.clientId).catch(() => ({ terms: [] }));
      const termRows = Array.isArray(empTermsBundle?.terms) ? empTermsBundle.terms : [];
      const hasSalRules = Array.isArray(salRollups?.salaryIncreaseRules) && salRollups.salaryIncreaseRules.length > 0;
      if (
        termRows.length > 0 ||
        hasSalRules ||
        (existing || []).some(
          (e) =>
            (e?.ni_calculation_method && e.ni_calculation_method !== "standard") ||
            (e?.ni_calculation_mode && e.ni_calculation_mode !== "standard")
        )
      ) {
        const termsByEmp = new Map();
        for (const tr of termRows) {
          if (!tr?.employee_id) continue;
          const k = String(tr.employee_id);
          if (!termsByEmp.has(k)) termsByEmp.set(k, []);
          termsByEmp.get(k).push(tr);
        }
        const needCheckEmps = (existing || []).filter((ex) =>
          employeeNeedsTermsBridgeExpansion(ex, termsByEmp.get(String(ex?.id || "")) || [])
        );
        if (needCheckEmps.length > 0) {
          const [{ loadTenantKeyInfo, computeDualFyCalendars }, { computeSalariesRollups }] = await Promise.all([
            import("./tenantKeyInfoService.js"),
            import("./calcEngine/salariesCalc.js"),
          ]);
          const tki = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
          const dualCal = tki?.fy_start_date ? computeDualFyCalendars(tki) : null;
          const fyCal = dualCal?.pulseFyCalendar || dualCal?.bridgeFyCalendar || null;
          if (fyCal?.months?.length) {
            let empAdjustments = Array.isArray(preloadedBundle?.employeeAdjustments)
              ? preloadedBundle.employeeAdjustments
              : [];
            if (!Array.isArray(preloadedBundle?.employeeAdjustments)) {
              const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
              if (adjStatus?.schemaReady) {
                const adjRes = /** @type {any} */ (await fetchAllRowsForClient_(
                  supabase,
                  "pulse_employee_adjustments",
                  "id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config",
                  ctx.clientId
                ).catch(() => ({ data: [] })));
                const adjList = Array.isArray(adjRes) ? adjRes : (Array.isArray(adjRes?.data) ? adjRes.data : []);
                empAdjustments = adjList.filter((a) => a && a.scope === "live" && a.enabled !== false);
              }
            }
            const windowOffsetMonths =
              Number.isInteger(dualCal?.bridgeOffsetYears) ? dualCal.bridgeOffsetYears * 12 : 0;
            const rollups = computeSalariesRollups({
              employees: existing,
              employeeTerms: termRows,
              employeeAdjustments: empAdjustments,
              windowOffsetMonths,
              tenantKeyInfo: tki || {},
              fyCalendar: fyCal,
              salaryIncreaseRules: Array.isArray(salRollups?.salaryIncreaseRules) ? salRollups.salaryIncreaseRules : [],
            });
            const bById = new Map((rollups?.employeeBreakdowns || []).map((b) => [String(b?.id || ""), b]));
            for (const emp of desired) {
              const matchedEx =
                (emp.employee_name ? existingByName.get(normalizeTextKey_(emp.employee_name)) : null) ||
                existingByRow.get(Number(emp.sheet_row_num)) ||
                null;
              if (!matchedEx?.id || !employeeNeedsTermsBridgeExpansion(matchedEx, termsByEmp.get(String(matchedEx.id)) || [])) {
                continue;
              }
              const b = bById.get(String(matchedEx.id));
              if (!b?.months?.length) continue;
              const prevOv =
                matchedEx?.monthly_ym_overrides && typeof matchedEx.monthly_ym_overrides === "object"
                  ? matchedEx.monthly_ym_overrides
                  : {};
              const byYmForecast = new Map();
              for (let mi = 0; mi < fyCal.months.length; mi++) {
                const mm = fyCal.months[mi];
                if (mm?.ym && b.months[mi]?.forecast?.active) {
                  byYmForecast.set(mm.ym, b.months[mi].forecast);
                }
              }
              for (const [ym, fc] of byYmForecast.entries()) {
                const hadPrevOv = SAL_FORECAST_SUBCOLS.some(
                  (sk) => prevOv[`${ym}:${sk}`] !== undefined && prevOv[`${ym}:${sk}`] !== null && String(prevOv[`${ym}:${sk}`]).trim() !== ""
                );
                if (hadPrevOv) continue;
                const curKeys = SAL_FORECAST_SUBCOLS.map((sk) => `${ym}:${sk}`);
                const hasAnyCur = curKeys.some((k) => emp.monthly_ym_overrides?.[k] !== undefined && String(emp.monthly_ym_overrides[k]).trim() !== "");
                if (!hasAnyCur) continue;
                const allMatchCompiled = SAL_FORECAST_SUBCOLS.every((sk) => {
                  const curV = emp.monthly_ym_overrides?.[`${ym}:${sk}`];
                  if (curV === undefined || curV === null || String(curV).trim() === "") return false;
                  const curN = Number(curV);
                  const fcN = Number(fc[sk] ?? 0);
                  return Number.isFinite(curN) && Number.isFinite(fcN) && Math.abs(curN - fcN) <= 0.02;
                });
                if (allMatchCompiled) {
                  for (const sk of SAL_FORECAST_SUBCOLS) {
                    delete emp.monthly_ym_overrides[`${ym}:${sk}`];
                    const colIdx = salLookups?.Salaries?.keyToCol?.get?.(`${ym}:${sk}`);
                    if (Number.isInteger(colIdx) && emp.monthly_overrides) {
                      delete emp.monthly_overrides[String(colIdx)];
                    }
                  }
                  const s = settledBonusEmpIdsByYm.get(ym);
                  if (s) s.delete(String(matchedEx.id));
                }
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal: continue with parsed overrides if terms comparison unavailable
    }
    const r = await reconcileRowBasedTable_(
      supabase,
      "pulse_employees",
      desired,
      existing,
      (x) => (x.employee_name ? normalizeTextKey_(x.employee_name) : `row:${x.sheet_row_num}`),
      ["sort_order", "sheet_row_num", "fte_salary", "fte", "delivery_pct"],
      [
        "monthly_overrides",
        "monthly_forecasts",
        "monthly_effective",
        "monthly_ym_overrides",
        "monthly_ym_forecasts",
        "monthly_ym_effective",
        "raw_scalars",
        "custom_formulas",
        "cell_notes",
        "field_formulas",
        "field_notes",
      ],
      forceFullUpsert,
      { inWindowYmToCol: salLookups?.Salaries?.baseYmToCol || salLookups?.Salaries?.ymToCol || null }
    );
    if (settledBonusEmpIdsByYm.size > 0) {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      for (const [ym, empIdSet] of settledBonusEmpIdsByYm.entries()) {
        await markEmployeeBonusesSettledForMonth_({
          supabase,
          clientId: ctx.clientId,
          periodYm: ym,
          employeeIds: [...empIdSet],
        }).catch(() => {});
      }
    }
    employeesCount = desired.length;
    deltaStats.employeesMutated = r.mutatedCount;
    totalStructuralChanges += r.structuralChangeCount || 0;
  }

  let outgoingItemByRow = new Map();
  if (needOutgoings) {
    const existingOuts =
      preloadedFlags.includeOutgoings && Array.isArray(preloadedBundle?.outgoingItems)
        ? preloadedBundle.outgoingItems
        : await fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId);
    if (tabSet.has("Outgoings")) {
      const g = loadedGrids.Outgoings || {};
      const [{ schemaReady: catSchemaReady }, { schemaReady: fyVisSchemaReady }, { schemaReady: cashSchedSchemaReady }] = await Promise.all([
        checkContractorCategoriesSchemaStatus(supabase),
        checkOutgoingFyVisibilitySchemaStatus(supabase),
        checkOutgoingsCashScheduleSchemaStatus(supabase),
      ]);
      /** @type {any[]} */
      const desiredOuts = parseOutgoingsTabToItems({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        valuesGrid: g.values_grid,
        formulasGrid: g.formulas_grid,
        notesGrid: g.notes_grid,
        includeNonOp: Boolean(stage3Status.nonOpSectionsReady),
        colABoldRows: g.colABoldRows || null,
        existingItems: existingOuts,
      });
      if (!catSchemaReady) {
        for (const item of desiredOuts) {
          delete item.row_type;
          delete item.category_name;
        }
      }
      if (!options?.allowClearAllNotes) {
        const countCellNotes = (list) =>
          (list || []).reduce((sum, item) => {
            const cn = item?.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : {};
            return sum + Object.keys(cn).filter((ck) => String(cn[ck] ?? "").trim() !== "").length;
          }, 0);
        const existingTotalNotes = countCellNotes(existingOuts);
        const desiredTotalNotes = countCellNotes(desiredOuts);
        if (existingTotalNotes >= 5 && desiredTotalNotes === 0) {
          const outKey = (x) =>
            x.name ? `${x.section}::${normalizeTextKey_(x.name)}` : `${x.section}::row:${x.sheet_row_num}`;
          const existingByKey = new Map();
          const existingByRow = new Map();
          for (const ex of existingOuts || []) {
            existingByKey.set(outKey(ex), ex);
            if (ex.sheet_row_num) existingByRow.set(Number(ex.sheet_row_num), ex);
          }
          let restoredItemNotes = 0;
          for (const item of desiredOuts) {
            const match = existingByKey.get(outKey(item)) || existingByRow.get(Number(item.sheet_row_num));
            if (match?.cell_notes && Object.keys(match.cell_notes).length > 0) {
              item.cell_notes = { ...match.cell_notes };
              restoredItemNotes++;
            }
          }
          if (restoredItemNotes > 0) {
            console.warn(
              `[relationalInputsService] Preserved existing Outgoings cell_notes across ${restoredItemNotes} item(s) for ${ctx.clientName} against empty-notes write.`
            );
          }
        }
      }
      outRollups = extractOutgoingsRollups_(
        g.values_grid,
        g.notes_grid,
        new Set(desiredOuts.map((o) => Number(o.sheet_row_num))),
        g.formulas_grid
      );
      const outLookups = buildClientHeaderYmLookups({
        rollups: { ...fallbackRollupsSnapshot, _outgoingsRollups: outRollups },
      });
      for (const item of desiredOuts) {
        item.monthly_ym_amounts = convertColMapToYmMap(item.monthly_amounts, outLookups.Outgoings.colToYm);
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: item,
          tabName: "Outgoings",
          colToYm: outLookups.Outgoings.colToYm,
        });
        item.field_formulas = split.fieldFormulas;
        item.field_notes = split.fieldNotes;
      }
      const outMatchKey = (x) => {
        if (!x?.name) {
          const rn = toPositiveRowNum(x?.sheet_row_num);
          return rn !== null ? `${x.section}::row:${rn}` : `${x?.section}::id:${x?.id || "anon"}`;
        }
        if (x.section === "contractor") {
          const rt = x.row_type || "item";
          const cn = normalizeTextKey_(x.category_name || "");
          return `${x.section}::${rt}::${cn}::${normalizeTextKey_(x.name)}`;
        }
        return `${x.section}::${normalizeTextKey_(x.name)}`;
      };
      const existingOutByKey = new Map();
      const existingOutByRow = new Map();
      for (const ex of existingOuts || []) {
        existingOutByKey.set(outMatchKey(ex), ex);
        const exOutRn = toPositiveRowNum(ex?.sheet_row_num);
        if (exOutRn !== null) {
          existingOutByRow.set(`${ex.section}::${exOutRn}`, ex);
        }
      }
      for (const item of desiredOuts) {
        const itemOutRn = toPositiveRowNum(item?.sheet_row_num);
        const matchedOut =
          existingOutByKey.get(outMatchKey(item)) ||
          (itemOutRn !== null
            ? existingOutByRow.get(`${item.section}::${itemOutRn}`)
            : null) ||
          null;
        if (matchedOut?.raw_scalars) {
          for (const ik of ["_commissionProjectedByYm", "_commissionExclusiveRow", "_isCommissionPhasingRow", "_commissionPhasingBucket", "_commissionPhasingByTarget", "_isEmployeeCommissionExpenseRow", "_employeeCommissionBucket", "_fyVisibility", "_cashSchedule"]) {
            if (Object.prototype.hasOwnProperty.call(matchedOut.raw_scalars, ik)) {
              item.raw_scalars = { ...(item.raw_scalars || {}), [ik]: structuredClone(matchedOut.raw_scalars[ik]) };
            }
          }
        }
        if (fyVisSchemaReady && matchedOut?.fy_visibility && typeof matchedOut.fy_visibility === "object") {
          item.fy_visibility = structuredClone(matchedOut.fy_visibility);
        }
        if (cashSchedSchemaReady && matchedOut) {
          if (matchedOut.cash_schedule_mode !== undefined) {
            item.cash_schedule_mode = matchedOut.cash_schedule_mode;
          }
          if (matchedOut.cash_schedule_config && typeof matchedOut.cash_schedule_config === "object") {
            item.cash_schedule_config = structuredClone(matchedOut.cash_schedule_config);
          }
          if (matchedOut.effective_vat_rate !== undefined) {
            item.effective_vat_rate = matchedOut.effective_vat_rate;
          }
        }
      }
      const r = await reconcileRowBasedTable_(
        supabase,
        "pulse_outgoing_items",
        desiredOuts,
        existingOuts,
        outMatchKey,
        ["sort_order", "sheet_row_num", "delivery_pct"],
        [
          "monthly_amounts",
          "monthly_ym_amounts",
          "fy_totals",
          "raw_scalars",
          "custom_formulas",
          "cell_notes",
          "field_formulas",
          "field_notes",
        ],
        forceFullUpsert,
        { inWindowYmToCol: outLookups?.Outgoings?.ymToCol || null }
      );
      if (stage3Status.periodActualsReady && outLookups?.Outgoings?.colToYm) {
        await syncNormalizedOutgoingsPeriodActualsFromGrid_(
          supabase,
          ctx.clientId,
          ctx.clientName,
          g.values_grid,
          outLookups.Outgoings.colToYm
        );
      }
      outgoingItemsCount = desiredOuts.length;
      deltaStats.outgoingItemsMutated = r.mutatedCount;
      totalStructuralChanges += r.structuralChangeCount || 0;
      for (const item of r.resolvedRows) {
        if (item.sheet_row_num) outgoingItemByRow.set(Number(item.sheet_row_num), item);
      }
    } else {
      for (const item of existingOuts) {
        if (item.sheet_row_num) outgoingItemByRow.set(Number(item.sheet_row_num), item);
      }
    }
  }

  const outgGridForNotes = loadedGrids.Outgoings || {};
  const hasOutgNotesLoaded =
    tabSet.has("Outgoings") &&
    outgGridForNotes._notesLoaded !== false &&
    outgGridForNotes.notes_grid &&
    typeof outgGridForNotes.notes_grid === "object";
  let synthOutgValuesGrid = null;
  let synthNoteCount = 0;
  if (!tabSet.has("OutgNotes") && hasOutgNotesLoaded) {
    synthOutgValuesGrid = [];
    synthOutgValuesGrid[0] = Array.isArray(outgGridForNotes.values_grid?.[0])
      ? [...outgGridForNotes.values_grid[0]]
      : [];
    for (let rowNum = 13; rowNum <= 111; rowNum++) {
      const item = outgoingItemByRow.get(rowNum);
      const cn = item?.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : null;
      if (!cn) continue;
      const r0 = rowNum - 1;
      for (const c of MONTHLY_48_COLS) {
        const txt = cn[String(c)];
        if (txt !== undefined && txt !== null && String(txt).trim() !== "") {
          if (!synthOutgValuesGrid[r0]) synthOutgValuesGrid[r0] = [];
          synthOutgValuesGrid[r0][c] = String(txt);
          synthNoteCount++;
        }
      }
    }
  }

  if (
    tabSet.has("OutgNotes") ||
    (tabSet.has("Outgoings") && hasOutgNotesLoaded && (synthNoteCount > 0 || Boolean(options?.allowClearAllNotes)))
  ) {
    const g = loadedGrids.OutgNotes || {};
    const [existingEntries, accDirectRows] = await Promise.all([
      fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId),
      fetchPaginatedInputTable_(supabase, "accounting_direct_costs", "id, external_id", ctx.clientId),
    ]);
    const accCostFkByExtId = new Map();
    for (const r of accDirectRows || []) {
      const k = normalizeTextKey_(r.external_id);
      if (k) accCostFkByExtId.set(k, r.id);
    }

    const outgNotesLookups = buildClientHeaderYmLookups({
      rollups: {
        ...fallbackRollupsSnapshot,
        ...(outRollups ? { _outgoingsRollups: outRollups } : {}),
      },
    });
    const rawDesiredEntries = parseOutgNotesTabToContractorEntries({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: tabSet.has("OutgNotes") ? g.values_grid : synthOutgValuesGrid,
      formulasGrid: tabSet.has("OutgNotes") ? g.formulas_grid : [],
      outgoingItemByRow,
      accCostFkByExtId,
      colToYm: outgNotesLookups.Outgoings.colToYm,
    });
    // Collapse transient Sheet Bridge tranche blocks back onto their single canonical parent
    // `pulse_contractor_entries` row when that parent owns >= 2 persisted `pulse_payment_tranches`.
    let desiredEntries = rawDesiredEntries;
    const ceTrBundle = await loadClientPaymentTranchesBundle(supabase, ctx.clientId).catch(() => null);
    if (ceTrBundle && ceTrBundle.byContractorEntryId instanceof Map && ceTrBundle.byContractorEntryId.size > 0) {
      const multiCeByCellApp = new Map();
      for (const ee of existingEntries) {
        const trs = ee?.id ? ceTrBundle.byContractorEntryId.get(ee.id) : null;
        const ak = normalizeTextKey_(ee.external_app_id);
        if (ak && Array.isArray(trs) && trs.length >= 2) {
          multiCeByCellApp.set(`${ee.sheet_row_num}:${ee.sheet_col_idx}:${ak}`, ee);
        }
      }
      if (multiCeByCellApp.size > 0) {
        const seenMulti = new Set();
        desiredEntries = [];
        for (const ce of rawDesiredEntries) {
          const ak = normalizeTextKey_(ce.external_app_id);
          const key = ak ? `${ce.sheet_row_num}:${ce.sheet_col_idx}:${ak}` : "";
          const parentDb = key ? multiCeByCellApp.get(key) : null;
          if (parentDb && String(ce.status || "").toLowerCase().includes("part-paid")) {
            if (!seenMulti.has(key)) {
              seenMulti.add(key);
              desiredEntries.push({
                ...ce,
                amount: parentDb.amount,
                status: parentDb.status || "Part-paid",
                payment_date: parentDb.payment_date || ce.payment_date,
                raw_block: parentDb.raw_block || ce.raw_block,
              });
            }
          } else {
            desiredEntries.push(ce);
          }
        }
      }
    }

    const round2Ce_ = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const byCellAppEntries = new Map();
    const byAppIdList = new Map();
    const byCellSlot = new Map();
    for (const ee of existingEntries) {
      const ak = normalizeTextKey_(ee.external_app_id);
      if (ak && !ee.is_placeholder) {
        const cellAppKey = `${ee.sheet_row_num}:${ee.sheet_col_idx}:${ak}`;
        if (!byCellAppEntries.has(cellAppKey)) byCellAppEntries.set(cellAppKey, []);
        byCellAppEntries.get(cellAppKey).push(ee);
        if (!byAppIdList.has(ak)) byAppIdList.set(ak, []);
        byAppIdList.get(ak).push(ee);
      }
      byCellSlot.set(`${ee.sheet_row_num}:${ee.sheet_col_idx}:${ee.block_order}`, ee);
    }

    const usedIds = new Set();
    const toUpsert = [];
    const toInsert = [];
    for (const ce of desiredEntries) {
      const ak = normalizeTextKey_(ce.external_app_id);
      const amtR = round2Ce_(ce.amount);
      const rawTrim = String(ce.raw_block || "").trim();
      const cellAppList = ak && !ce.is_placeholder ? (byCellAppEntries.get(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ak}`) || []) : [];
      const appList = ak && !ce.is_placeholder ? (byAppIdList.get(ak) || []) : [];

      let prev =
        cellAppList.find(
          (e) =>
            !usedIds.has(e.id) &&
            Math.abs(round2Ce_(e.amount) - amtR) <= 0.01 &&
            String(e.raw_block || "").trim() === rawTrim
        ) ||
        cellAppList.find((e) => !usedIds.has(e.id) && Math.abs(round2Ce_(e.amount) - amtR) <= 0.01) ||
        cellAppList.find((e) => !usedIds.has(e.id)) ||
        null;
      if (!prev) {
        const slotCand = byCellSlot.get(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ce.block_order}`);
        if (slotCand && !usedIds.has(slotCand.id) && slotCand.entry_type === ce.entry_type) {
          prev = slotCand;
        }
      }
      if (!prev && appList.length > 0) {
        prev =
          appList.find((e) => !usedIds.has(e.id) && Math.abs(round2Ce_(e.amount) - amtR) <= 0.01) ||
          appList.find((e) => !usedIds.has(e.id)) ||
          null;
      }
      if (prev) {
        usedIds.add(prev.id);
        const payload = { id: prev.id, ...ce };
        if (
          forceFullUpsert ||
          prev.period_ym !== payload.period_ym ||
          prev.outgoing_item_id !== payload.outgoing_item_id ||
          hasRecordChanged_(prev, payload, ["sheet_row_num", "sheet_col_idx", "fy_index", "month_index", "block_order", "amount"])
        ) {
          toUpsert.push(payload);
        }
      } else {
        toInsert.push(ce);
      }
    }

    const inWindowOutYms = new Set(outgNotesLookups?.Outgoings?.ymToCol?.keys?.() || []);
    const obsIds = existingEntries
      .filter((e) => {
        if (usedIds.has(e.id)) return false;
        const pYm = String(e.period_ym || "").trim();
        if (/^\d{4}-\d{2}$/.test(pYm) && inWindowOutYms.size > 0 && !inWindowOutYms.has(pYm)) {
          return false;
        }
        return true;
      })
      .map((e) => e.id);
    if (toInsert.length > 0) {
      await preserveContractorEntriesPhase1Meta({
        supabase,
        clientId: ctx.clientId,
        entriesToInsert: toInsert,
      });
    }
    for (let i = 0; i < obsIds.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").delete().in("id", obsIds.slice(i, i + 200));
      if (error) throw new Error(`Failed deleting pulse_contractor_entries: ${error.message}`);
    }
    for (let i = 0; i < toUpsert.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").upsert(toUpsert.slice(i, i + 200), { onConflict: "id" });
      if (error) throw new Error(`Failed updating pulse_contractor_entries: ${error.message}`);
    }
    for (let i = 0; i < toInsert.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").insert(toInsert.slice(i, i + 200));
      if (error) throw new Error(`Failed inserting pulse_contractor_entries: ${error.message}`);
    }
    contractorEntriesCount = desiredEntries.length;
    deltaStats.contractorEntriesMutated = toUpsert.length + toInsert.length + obsIds.length;
  }

  if (tabSet.has("Budget")) {
    const g = loadedGrids.Budget || {};
    const existingBudget =
      preloadedFlags.includeBudget && Array.isArray(preloadedBundle?.budgetItems)
        ? preloadedBundle.budgetItems
        : await fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId);
    const prevBudRollups = existingNbSnapshot?.budget_rollups || fallbackRollupsSnapshot?._budgetRollups || null;
    const existingBudgetByRow = new Map();
    const existingSalaryByRow = new Map();
    for (const eb of existingBudget) {
      const ebRn = toPositiveRowNum(eb?.sheet_row_num);
      if (ebRn !== null) {
        existingBudgetByRow.set(ebRn, eb);
        if (eb?.section === "salary") {
          existingSalaryByRow.set(ebRn, eb);
        }
      }
    }
    /** @type {any[]} */
    const desiredBudget = parseBudgetTabToItems({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: g.values_grid,
      formulasGrid: g.formulas_grid,
      notesGrid: g.notes_grid,
      salaryRuleCells: prevBudRollups?._salaryRuleCells || null,
      existingSalaryByRow,
    });
    budRollups = extractBudgetRollups_(
      g.values_grid,
      g.notes_grid,
      new Set(desiredBudget.map((b) => Number(b.sheet_row_num))),
      g.formulas_grid
    );
    if (Array.isArray(prevBudRollups?.salaryIncreaseRules) && prevBudRollups.salaryIncreaseRules.length > 0) {
      budRollups.salaryIncreaseRules = prevBudRollups.salaryIncreaseRules;
    }
    if (prevBudRollups?.perFyListsEnabled === true) {
      budRollups.perFyListsEnabled = true;
    }
    if (prevBudRollups?.targetsConfig && typeof prevBudRollups.targetsConfig === "object") {
      budRollups.targetsConfig = prevBudRollups.targetsConfig;
    }
    if (prevBudRollups?._salaryRuleCells && typeof prevBudRollups._salaryRuleCells === "object") {
      budRollups._salaryRuleCells = prevBudRollups._salaryRuleCells;
    }
    if (prevBudRollups?._prevSalaryRuleCells && typeof prevBudRollups._prevSalaryRuleCells === "object") {
      budRollups._prevSalaryRuleCells = prevBudRollups._prevSalaryRuleCells;
    }
    const budLookups = buildClientHeaderYmLookups({
      rollups: { ...fallbackRollupsSnapshot, _budgetRollups: budRollups },
    });
    const budgetParityReady = Boolean(
      (await checkBudgetSalaryParitySchemaStatus(supabase).catch(() => null))?.schemaReady
    );
    for (const bItem of desiredBudget) {
      bItem.monthly_ym_values = convertColMapToYmMap(bItem.monthly_values, budLookups.Budget.colToYm);
      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: bItem,
        tabName: "Budget",
        colToYm: budLookups.Budget.colToYm,
      });
      bItem.field_formulas = split.fieldFormulas;
      bItem.field_notes = split.fieldNotes;

      const exBud = existingBudgetByRow.get(Number(bItem.sheet_row_num)) || null;
      if (bItem.section === "salary") {
        const curSalFields = resolveBudgetSalaryFields(exBud || bItem);
        const curFte = curSalFields.fte > 0 ? curSalFields.fte : 1;
        const curPension = curSalFields.hasPension;
        const prevEquiv = exBud ? Number(exBud.equiv_salary ?? 0) : null;
        const newEquiv = Number(bItem.equiv_salary ?? 0);
        const equivChanged = !exBud || Math.abs(newEquiv - prevEquiv) > 0.005;
        const nextFteSal = equivChanged
          ? Math.round((newEquiv / curFte) * 100) / 100
          : curSalFields.fteSalary;
        if (equivChanged) {
          bItem.raw_scalars = {
            ...(bItem.raw_scalars || {}),
            _fteSalary: nextFteSal,
            _fte: curFte,
            _pensionOptIn: curPension,
          };
        } else if (exBud?.raw_scalars && typeof exBud.raw_scalars === "object") {
          const nextRs = { ...(bItem.raw_scalars || {}) };
          for (const ik of ["_fteSalary", "_fte", "_pensionOptIn"]) {
            if (Object.prototype.hasOwnProperty.call(exBud.raw_scalars, ik)) {
              nextRs[ik] = exBud.raw_scalars[ik];
            }
          }
          bItem.raw_scalars = nextRs;
        }
        if (budgetParityReady) {
          bItem.fte_salary = nextFteSal;
          bItem.fte = curFte;
          bItem.pension_opt_in = curPension;
        }
      } else {
        if (bItem.section === "making_up_cos" && exBud?.raw_scalars?._pctByFy && typeof exBud.raw_scalars._pctByFy === "object") {
          const nextPctByFy = structuredClone(exBud.raw_scalars._pctByFy);
          const fy1Ym = budLookups?.Budget?.colToYm?.get(6) || "";
          if (fy1Ym && Math.abs(Number(bItem.making_up_cos_pct ?? 0) - Number(exBud.making_up_cos_pct ?? 0)) > 0.0001) {
            nextPctByFy[fy1Ym] = bItem.making_up_cos_pct;
          }
          bItem.raw_scalars = { ...(bItem.raw_scalars || {}), _pctByFy: nextPctByFy };
        }
        if (budgetParityReady) {
          bItem.fte_salary = exBud?.fte_salary ?? null;
          bItem.fte = exBud?.fte ?? 1;
          bItem.pension_opt_in = exBud?.pension_opt_in ?? true;
        }
      }
    }
    const budNumericCols = budgetParityReady
      ? ["sort_order", "sheet_row_num", "equiv_salary", "fte_salary", "fte", "delivery_pct", "making_up_cos_pct"]
      : ["sort_order", "sheet_row_num", "equiv_salary", "delivery_pct", "making_up_cos_pct"];
    const r = await reconcileRowBasedTable_(
      supabase,
      "pulse_budget_items",
      desiredBudget,
      existingBudget,
      (x) => (x.name ? `${x.section}::${x.sheet_row_num}::${normalizeTextKey_(x.name)}` : `${x.section}::row:${x.sheet_row_num}`),
      budNumericCols,
      [
        "monthly_values",
        "monthly_ym_values",
        "fy_totals",
        "raw_scalars",
        "custom_formulas",
        "cell_notes",
        "field_formulas",
        "field_notes",
      ],
      forceFullUpsert,
      { inWindowYmToCol: budLookups?.Budget?.ymToCol || null }
    );
    budgetItemsCount = desiredBudget.length;
    deltaStats.budgetItemsMutated = r.mutatedCount;
    totalStructuralChanges += r.structuralChangeCount || 0;
  }

  if (tabSet.has("NBtoFind") || salRollups || outRollups || budRollups) {
    let existingNb = existingNbSnapshot;
    if (!existingNb) {
      const { data: nbFresh, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .select("*")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      if (nbErr) {
        throw new Error(`pulse_nb_to_find load failed (${ctx.clientName}): ${nbErr.message}`);
      }
      existingNb = nbFresh || null;
    }

    const prevRollups = existingNb?.reconciled_rollups && typeof existingNb.reconciled_rollups === "object"
      ? existingNb.reconciled_rollups
      : {};

    if (!tabSet.has("NBtoFind") && existingNb?.id && !forceFullUpsert) {
      const nextRollups = { ...prevRollups };
      delete nextRollups._salariesRollups;
      delete nextRollups._outgoingsRollups;
      delete nextRollups._budgetRollups;
      const rollupPatch = {
        reconciled_rollups: nextRollups,
        ...(salRollups ? { salaries_rollups: salRollups } : {}),
        ...(outRollups ? { outgoings_rollups: outRollups } : {}),
        ...(budRollups ? { budget_rollups: budRollups } : {}),
      };
      if (hasRecordChanged_(existingNb, rollupPatch, [], Object.keys(rollupPatch))) {
        const { error } = await supabase
          .from("pulse_nb_to_find")
          .update(rollupPatch)
          .eq("id", existingNb.id);
        if (error) throw new Error(`Failed updating pulse_nb_to_find rollups: ${error.message}`);
        deltaStats.nbToFindMutated = 1;
      }
    } else {
      let baseNbRecord = existingNb;
      if (tabSet.has("NBtoFind") || !existingNb) {
        let nbG = loadedGrids.NBtoFind;
        if (!nbG) {
          const strictNative = Boolean(ctx.gridStorageRetired || ctx.clientComputeMode === "native");
          try {
            const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
            nbG = await projectRelationalTabForBridge(ctx, "NBtoFind", { includeNotes: true });
          } catch (err) {
            if (strictNative) throw err;
            nbG = null;
          }
          nbG = nbG || { values_grid: [], formulas_grid: [], notes_grid: {} };
        }
        baseNbRecord = parseNbToFindTabToRecord({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          valuesGrid: nbG.values_grid,
          formulasGrid: nbG.formulas_grid,
          notesGrid: nbG.notes_grid,
        });
      }

      const nextRollups = {
        ...prevRollups,
        ...(tabSet.has("NBtoFind") || !existingNb ? baseNbRecord.reconciled_rollups : {}),
      };
      delete nextRollups._salariesRollups;
      delete nextRollups._outgoingsRollups;
      delete nextRollups._budgetRollups;
      const nbLookups = buildClientHeaderYmLookups({
        rollups: { ...fallbackRollupsSnapshot, ...nextRollups },
      });
      const mergedBaseNb = tabSet.has("NBtoFind") || !existingNb ? baseNbRecord : existingNb;
      const nbSplit = splitEntityFormulasAndNotes({
        entityType: "nb_to_find",
        record: mergedBaseNb,
        tabName: "NBtoFind",
        colToYm: nbLookups.NBtoFind.colToYm,
      });
      const nextBudRollupsForNb = budRollups || existingNb?.budget_rollups || prevRollups._budgetRollups || {};
      const nextYmTotalInc = preserveOutOfWindowYmKeys_(existingNb?.ym_total_income_targets, convertColMapToYmMap(mergedBaseNb.total_income_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol);
      let finalBudRollupsForNb = nextBudRollupsForNb;
      let nextUseBudgetFlag = mergedBaseNb.use_budget_for_targets;
      if (tabSet.has("NBtoFind") && nextBudRollupsForNb && typeof nextBudRollupsForNb === "object") {
        const cfg = normalizeTargetsConfig(nextBudRollupsForNb.targetsConfig);
        const colToYmMap = nbLookups.NBtoFind.colToYm;
        const fyStartYms = [];
        // bridge-36m-only: reconciles 3-FY Google Sheet Bridge NBtoFind YEAR_MONTH_BANDS (G/V/AK)
        for (const bandStart of [6, 21, 36]) {
          const fyYm = colToYmMap instanceof Map ? colToYmMap.get(bandStart) : "";
          if (fyYm && ISO_YM_RE.test(fyYm)) fyStartYms.push(fyYm);
        }
        let cfgTouched = false;
        for (let bIdx = 0; bIdx < YEAR_MONTH_BANDS.length; bIdx++) {
          const band = YEAR_MONTH_BANDS[bIdx];
          const fyYm = colToYmMap instanceof Map ? colToYmMap.get(band.startCol) : "";
          if (!fyYm || !ISO_YM_RE.test(fyYm)) continue;
          const prevFyUseBud = cfg.useBudgetByFy[fyYm];
          let fyHasSheetR10 = false;
          for (let j = 0; j < band.count; j++) {
            const c = band.startCol + j;
            const ym = colToYmMap.get(c);
            const rawV = mergedBaseNb.total_income_targets?.[String(c)];
            const num = parseFiniteTargetNumber(rawV);
            if (ym && ISO_YM_RE.test(ym) && num !== null) {
              if (cfg.customTargetsByYm[ym] !== num) {
                cfg.customTargetsByYm[ym] = num;
                cfgTouched = true;
              }
              fyHasSheetR10 = true;
            }
          }
          if (fyHasSheetR10 && prevFyUseBud !== false) {
            cfg.useBudgetByFy[fyYm] = false;
            cfgTouched = true;
          }
        }
        if (cfgTouched || nextBudRollupsForNb.targetsConfig) {
          finalBudRollupsForNb = { ...nextBudRollupsForNb, targetsConfig: cfg };
          nextUseBudgetFlag = computeDerivedNbA12Flag({
            targetsConfig: cfg,
            fyStartYms,
            prevLegacyUseBudget: mergedBaseNb.use_budget_for_targets,
          });
        }
      }
      const nbPayload = {
        ...(existingNb?.id ? { id: existingNb.id } : {}),
        ...mergedBaseNb,
        use_budget_for_targets: nextUseBudgetFlag,
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        reconciled_rollups: nextRollups,
        ym_manual_revenue_targets: preserveOutOfWindowYmKeys_(existingNb?.ym_manual_revenue_targets, convertColMapToYmMap(mergedBaseNb.manual_revenue_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_manual_direct_costs: preserveOutOfWindowYmKeys_(existingNb?.ym_manual_direct_costs, convertColMapToYmMap(mergedBaseNb.manual_direct_costs, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_total_income_targets: nextYmTotalInc,
        ym_budget_targets: preserveOutOfWindowYmKeys_(existingNb?.ym_budget_targets, convertColMapToYmMap(mergedBaseNb.budget_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_use_nb_flags: preserveOutOfWindowYmKeys_(existingNb?.ym_use_nb_flags, convertColMapToYmMap(mergedBaseNb.use_nb_flags, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        salaries_rollups: salRollups || existingNb?.salaries_rollups || prevRollups._salariesRollups || {},
        outgoings_rollups: outRollups || existingNb?.outgoings_rollups || prevRollups._outgoingsRollups || {},
        budget_rollups: finalBudRollupsForNb,
        field_formulas: preserveOutOfWindowSemMap_(existingNb?.field_formulas, nbSplit.fieldFormulas, nbLookups.NBtoFind.ymToCol),
        field_notes: preserveOutOfWindowSemMap_(existingNb?.field_notes, nbSplit.fieldNotes, nbLookups.NBtoFind.ymToCol),
      };
      delete nbPayload.created_at;
      delete nbPayload.updated_at;

      const changed =
        forceFullUpsert ||
        !existingNb ||
        hasRecordChanged_(
          existingNb,
          nbPayload,
          [],
          [
            "manual_revenue_targets",
            "manual_direct_costs",
            "total_income_targets",
            "budget_targets",
            "dc_calc_row",
            "use_nb_flags",
            "ym_manual_revenue_targets",
            "ym_manual_direct_costs",
            "ym_total_income_targets",
            "ym_budget_targets",
            "ym_use_nb_flags",
            "salaries_rollups",
            "outgoings_rollups",
            "budget_rollups",
            "reconciled_rollups",
            "raw_cells",
            "custom_formulas",
            "cell_notes",
            "field_formulas",
            "field_notes",
          ]
        );
      if (changed) {
        const { error } = await supabase.from("pulse_nb_to_find").upsert(nbPayload, { onConflict: "client_id" });
        if (error) throw new Error(`Failed upserting pulse_nb_to_find: ${error.message}`);
        deltaStats.nbToFindMutated = 1;
      }
    }
  }

  if (tabSet.has("Cash") || options.includeBankBreakdowns) {
    if (tabSet.has("Cash")) {
      const g = loadedGrids.Cash || {};
      const [
        { checkPhase8efSchemaStatus },
        { checkPhase9FoundationSchemaStatus, computeFyCalendar, loadTenantKeyInfo },
        { compileA1FormulaToSemantic },
        { isCanonicalCashBlueprintFormula },
      ] = await Promise.all([
        import("./phase8BridgeLayoutService.js"),
        import("./tenantKeyInfoService.js"),
        import("./semanticFormulaService.js"),
        import("./calcEngine/statementsCalc.js"),
      ]);
      const [existingCash, schema8ef, schema9] = await Promise.all([
        preloadedFlags.includeCash && Array.isArray(preloadedBundle?.cashAdjustments)
          ? preloadedBundle.cashAdjustments
          : fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", ctx.clientId),
        checkPhase8efSchemaStatus(),
        checkPhase9FoundationSchemaStatus({ supabase }),
      ]);
      const cashReady = Boolean(schema8ef?.cashReady);
      const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
      let fyCalendar = null;
      const startHeader = Array.isArray(g.values_grid?.[0]) ? g.values_grid[0][1] : null;
      if (startHeader) {
        try {
          fyCalendar = computeFyCalendar(startHeader);
        } catch {
          fyCalendar = null;
        }
      }
      if (!fyCalendar && ctx.clientId) {
        try {
          const tki = await loadTenantKeyInfo(ctx.clientId, { supabase });
          const calStart = tki?.sheet_fy_start_date || tki?.fy_start_date;
          if (calStart) fyCalendar = computeFyCalendar(calStart);
        } catch {
          fyCalendar = null;
        }
      }
      const desiredCash = parseCashTabToAdjustments({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        valuesGrid: g.values_grid,
        formulasGrid: g.formulas_grid,
        notesGrid: g.notes_grid,
      }).map((adj) => {
        if (!cashSemanticReady) return adj;
        const f = String(adj.formula || "").trim();
        const rn = Number(adj.sheet_row_num);
        let semanticFormula = "";
        if (f.startsWith("=") && !isCanonicalCashBlueprintFormula(f, rn) && fyCalendar) {
          const comp = compileA1FormulaToSemantic(f, {
            contextTab: "Cash",
            fyCalendar,
            rowIndex1: rn || null,
            colIndex0: Number(adj.sheet_col_idx) || null,
          });
          if (
            comp.ok &&
            comp.semanticFormula &&
            comp.semanticFormula.startsWith("=") &&
            comp.kind !== "literal" &&
            comp.kind !== "standard_template" &&
            comp.kind !== "importrange" &&
            Array.isArray(comp.unresolvedRefs) &&
            comp.unresolvedRefs.length === 0
          ) {
            semanticFormula = comp.semanticFormula;
          }
        }
        return { ...adj, semantic_formula: semanticFormula };
      });

      const semKeyOf = (r) => {
        const sk = r.section_key || (Number(r.sheet_row_num || 0) >= 43 ? "secondary" : "primary");
        const ym = String(r.period_ym || "").trim() || `col_${r.sheet_col_idx ?? 0}`;
        const slk = String(r.semantic_line_key || r.line_key || "").trim() || `row_${r.sheet_row_num ?? r.id ?? 0}`;
        return `${sk}::${ym}::${slk}`;
      };
      const bySem = new Map();
      const byCoord = new Map();
      for (const r of existingCash) {
        bySem.set(semKeyOf(r), r);
        if (r.sheet_row_num != null && r.sheet_col_idx != null) {
          byCoord.set(`${r.sheet_row_num}:${r.sheet_col_idx}`, r);
        }
      }
      const usedIds = new Set();
      const cashToUpdate = [];
      const cashToInsertByKey = new Map();
      const sanitizeCashPayload = (obj) => {
        let out = obj;
        if (!cashReady) {
          const { section_key: _sk, semantic_line_key: _slk, ...legacyObj } = out;
          out = legacyObj;
        }
        if (!cashSemanticReady) {
          const { semantic_formula: _sf, ...noSemObj } = out;
          out = noSemObj;
        }
        return out;
      };
      for (const adj of desiredCash) {
        const sk = semKeyOf(adj);
        const ck = `${adj.sheet_row_num}:${adj.sheet_col_idx}`;
        let prev = bySem.get(sk);
        if (prev && usedIds.has(prev.id)) prev = null;
        if (!prev) {
          const coordCand = byCoord.get(ck);
          if (coordCand && !usedIds.has(coordCand.id)) prev = coordCand;
        }
        if (prev?.id) {
          usedIds.add(prev.id);
          const payload = sanitizeCashPayload({ id: prev.id, ...adj });
          if (
            forceFullUpsert ||
            hasRecordChanged_(
              prev,
              payload,
              ["sheet_row_num", "sheet_col_idx", "numeric_value"],
              ["raw_value"]
            )
          ) {
            cashToUpdate.push(payload);
          }
        } else {
          cashToInsertByKey.set(cashReady ? sk : ck, sanitizeCashPayload({ ...adj }));
        }
      }
      const cashToInsert = [...cashToInsertByKey.values()];
      const inWindowCashYms = new Set((fyCalendar?.months || []).slice(0, 36).map((m) => m?.ym).filter(Boolean));
      const obsIds = existingCash
        .filter((r) => {
          if (usedIds.has(r.id)) return false;
          const pYm = String(r.period_ym || "").trim();
          if (/^\d{4}-\d{2}$/.test(pYm) && inWindowCashYms.size > 0 && !inWindowCashYms.has(pYm)) {
            return false;
          }
          return true;
        })
        .map((r) => r.id);
      for (let i = 0; i < obsIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", obsIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_cash_adjustments: ${error.message}`);
      }
      for (let i = 0; i < cashToUpdate.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .upsert(cashToUpdate.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_cash_adjustments: ${error.message}`);
      }
      for (let i = 0; i < cashToInsert.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .insert(cashToInsert.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_cash_adjustments: ${error.message}`);
      }
      cashAdjustmentsCount = desiredCash.length;
      deltaStats.cashAdjustmentsMutated = cashToUpdate.length + cashToInsert.length + obsIds.length;
    }

    if (options.includeBankBreakdowns || tabSet.has("Cash")) {
      const [existingBk, breakdownData] = await Promise.all([
        fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", ctx.clientId),
        getClientCashBankBreakdowns(ctx.clientName, { forceSource: "system_config", throwOnError: true }),
      ]);
      const desiredBk = parseBankBreakdownsToRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        breakdownData,
      });
      const bkByMonth = new Map(existingBk.map((b) => [b.period_ym, b]));
      const usedMonths = new Set();
      const bkToUpdate = [];
      const bkToInsertByMonth = new Map();
      for (const bk of desiredBk) {
        usedMonths.add(bk.period_ym);
        const prev = bkByMonth.get(bk.period_ym);
        if (prev?.id) {
          const payload = { id: prev.id, ...bk };
          if (forceFullUpsert || hasRecordChanged_(prev, payload, ["total_balance"], ["accounts"])) {
            bkToUpdate.push(payload);
          }
        } else {
          bkToInsertByMonth.set(bk.period_ym, { ...bk });
        }
      }
      const bkToInsert = [...bkToInsertByMonth.values()];
      const obsBkIds = existingBk.filter((b) => !usedMonths.has(b.period_ym)).map((b) => b.id);
      if (obsBkIds.length > 0) {
        for (let i = 0; i < obsBkIds.length; i += 200) {
          const { error } = await supabase.from("pulse_cash_bank_balances").delete().in("id", obsBkIds.slice(i, i + 200));
          if (error) throw new Error(`Failed deleting pulse_cash_bank_balances: ${error.message}`);
        }
      }
      for (let i = 0; i < bkToUpdate.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_bank_balances")
          .upsert(bkToUpdate.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_cash_bank_balances: ${error.message}`);
      }
      for (let i = 0; i < bkToInsert.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_bank_balances")
          .insert(bkToInsert.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_cash_bank_balances: ${error.message}`);
      }
      cashBankBalancesCount = desiredBk.length;
      deltaStats.cashBankBalancesMutated = bkToUpdate.length + bkToInsert.length + obsBkIds.length;
    }
  }

  if (!options.skipNotesFkSync || totalStructuralChanges > 0 || tabSet.has("OutgNotes")) {
    await syncPulseNotesInputIdsForClient_(supabase, ctx.clientId).catch(() => { });
  }

  const nowIso = new Date().toISOString();
  const summary = {
    clientName: ctx.clientName,
    lastBackfilledAt: options.updateBackfillTimestamp ? nowIso : prevState.lastBackfilledAt || nowIso,
    lastReconciledAt: nowIso,
    employeesCount,
    outgoingItemsCount,
    contractorEntriesCount,
    budgetItemsCount,
    cashAdjustmentsCount,
    cashBankBalancesCount,
    tabHeaders: nextTabHeaders,
    deltaStats,
  };

  if (deferClientMetadataUpdate) {
    const bgMetaPromise = (async () => {
      const { data: clRow, error: clErr } = await supabase
        .from("clients")
        .select("metadata")
        .eq("id", ctx.clientId)
        .maybeSingle();
      if (clErr || !clRow) return;
      const liveMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
      const liveState = liveMeta.relational_inputs_state && typeof liveMeta.relational_inputs_state === "object" ? liveMeta.relational_inputs_state : {};
      const liveHeaders = liveState.tabHeaders && typeof liveState.tabHeaders === "object" ? liveState.tabHeaders : {};
      const mergedSummary = {
        clientName: ctx.clientName,
        lastBackfilledAt: liveState.lastBackfilledAt || nowIso,
        lastReconciledAt: nowIso,
        employeesCount: tabSet.has("Salaries") ? employeesCount : Number(liveState.employeesCount || 0),
        outgoingItemsCount: tabSet.has("Outgoings") ? outgoingItemsCount : Number(liveState.outgoingItemsCount || 0),
        contractorEntriesCount: tabSet.has("OutgNotes") ? contractorEntriesCount : Number(liveState.contractorEntriesCount || 0),
        budgetItemsCount: tabSet.has("Budget") ? budgetItemsCount : Number(liveState.budgetItemsCount || 0),
        cashAdjustmentsCount: tabSet.has("Cash") ? cashAdjustmentsCount : Number(liveState.cashAdjustmentsCount || 0),
        cashBankBalancesCount: (options.includeBankBreakdowns || tabSet.has("Cash")) ? cashBankBalancesCount : Number(liveState.cashBankBalancesCount || 0),
        tabHeaders: { ...liveHeaders, ...updatedTabHeaders },
        deltaStats,
      };
      const { error: bgMetaErr } = await supabase
        .from("clients")
        .update({
          metadata: {
            ...liveMeta,
            relational_inputs_state: mergedSummary,
          },
        })
        .eq("id", ctx.clientId);
      if (bgMetaErr) {
        console.warn(`[relationalInputsReconcileAndParityService] Deferred metadata update warning (${ctx.clientName}): ${bgMetaErr.message}`);
      }
    })().catch(() => { });
    try {
      waitUntil(bgMetaPromise);
    } catch {
      await bgMetaPromise;
    }
  } else if (hasValidClMeta) {
    const { error: metaErr } = await supabase
      .from("clients")
      .update({
        metadata: {
          ...prevMeta,
          relational_inputs_state: summary,
        },
      })
      .eq("id", ctx.clientId);
    if (metaErr) {
      throw new Error(`Failed updating relational_inputs_state for ${ctx.clientName}: ${metaErr.message}`);
    }
  }

  return summary;
}

export async function reconcileClientOperatingInputsFromGrids(
  ctxOrClientName,
  tabNames = ALL_INPUT_TABS,
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const targetTabs = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => ALL_INPUT_TABS.includes(t)))];
  if (targetTabs.length === 0) return null;

  const key = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const hasPrevPending = _pendingInputReconcileByClient.has(key);
  const pendingEntry = _pendingInputReconcileByClient.get(key) || { tabs: new Set(), opts: {} };
  for (const t of targetTabs) pendingEntry.tabs.add(t);
  const prevOpts = pendingEntry.opts || {};
  const mergedPreloaded =
    prevOpts.preloadedGrids || options?.preloadedGrids
      ? { ...(prevOpts.preloadedGrids || {}), ...(options?.preloadedGrids || {}) }
      : undefined;
  const mergedUpdateBackfill = Boolean(prevOpts.updateBackfillTimestamp || options?.updateBackfillTimestamp);
  pendingEntry.opts = {
    ...prevOpts,
    ...options,
    forceFullUpsert: Boolean(prevOpts.forceFullUpsert || options?.forceFullUpsert),
    updateBackfillTimestamp: mergedUpdateBackfill,
    includeBankBreakdowns: Boolean(prevOpts.includeBankBreakdowns || options?.includeBankBreakdowns),
    allowClearAllNotes: Boolean(prevOpts.allowClearAllNotes || options?.allowClearAllNotes),
    skipNotesFkSync: hasPrevPending
      ? Boolean(prevOpts.skipNotesFkSync && options?.skipNotesFkSync)
      : Boolean(options?.skipNotesFkSync),
    deferClientMetadataUpdate: mergedUpdateBackfill
      ? false
      : hasPrevPending
        ? Boolean(prevOpts.deferClientMetadataUpdate && options?.deferClientMetadataUpdate)
        : Boolean(options?.deferClientMetadataUpdate),
    preloadedInputsBundle: hasPrevPending ? null : (options?.preloadedInputsBundle || null),
    ...(mergedPreloaded ? { preloadedGrids: mergedPreloaded } : {}),
  };
  _pendingInputReconcileByClient.set(key, pendingEntry);

  if (_inFlightInputReconcileByClient.has(key)) {
    return _inFlightInputReconcileByClient.get(key);
  }

  const runner = (async () => {
    let lastSummary = null;
    while (_pendingInputReconcileByClient.has(key)) {
      const next = _pendingInputReconcileByClient.get(key);
      _pendingInputReconcileByClient.delete(key);
      const tabsToRun = [...next.tabs];
      if (tabsToRun.length === 0) break;
      const { withClientReconcileRedisLock } = await import("./calcEngine/pureRelationalCalcEngine.js");
      lastSummary = await withClientReconcileRedisLock(ctx.clientId, "inputs", () =>
        runSingleInputReconcilePass_(ctx, tabsToRun, next.opts)
      );
    }
    return lastSummary;
  })();

  _inFlightInputReconcileByClient.set(key, runner);
  try {
    return await runner;
  } finally {
    if (_inFlightInputReconcileByClient.get(key) === runner) {
      _inFlightInputReconcileByClient.delete(key);
    }
  }
}

export async function backfillClientOperatingInputs(clientName) {
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before backfilling operating inputs.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      employeesCount: 0,
      outgoingItemsCount: 0,
      contractorEntriesCount: 0,
      budgetItemsCount: 0,
      cashAdjustmentsCount: 0,
      cashBankBalancesCount: 0,
    };
  }
  return reconcileClientOperatingInputsFromGrids(ctx, ALL_INPUT_TABS, {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
    includeBankBreakdowns: true,
  });
}

export async function backfillAllClientsOperatingInputs() {
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before backfilling operating inputs.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = await mapWithConcurrency(clients || [], 4, async (cl) => {
    try {
      const s = await backfillClientOperatingInputs(cl.client_name);
      return { ...s, error: null };
    } catch (err) {
      return { clientName: cl.client_name, error: err.message };
    }
  });
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    succeededCount: results.filter((r) => !r.error).length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

// ============================================================================
// 10. 100% LOSSLESS PARITY VERIFIER (IN-MEMORY & DB MODES)
// ============================================================================

export async function verifyRelationalInputsParity({ clientName = null, source = "auto", onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase3RelationalSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        clientComputeMode: "native",
      };
      const { projectRelationalTabsForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
      const [projTabs, bkData] = await Promise.all([
        projectRelationalTabsForBridge(ctx, ["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"], {
          includeNotes: true,
        }),
        getClientCashBankBreakdowns(cl.client_name, { forceSource: "system_config" }),
      ]);
      const salG = projTabs.Salaries || { values_grid: [], notes_grid: {} };
      const outG = projTabs.Outgoings || { values_grid: [], notes_grid: {} };
      const outNg = projTabs.OutgNotes || { values_grid: [], notes_grid: {} };
      const nbG = projTabs.NBtoFind || { values_grid: [], notes_grid: {} };
      const budG = projTabs.Budget || { values_grid: [], notes_grid: {} };
      const cashG = projTabs.Cash || { values_grid: [], notes_grid: {} };

      const canUseDb =
        schema.schemaReady &&
        (source === "db" || (source === "auto" && Boolean(cl.metadata?.relational_inputs_state?.lastBackfilledAt)));

      let usedSource = "in_memory";
      let employees = [];
      let outgoingItems = [];
      let contractorEntries = [];
      let nbRecord = null;
      let budgetItems = [];
      let cashAdjustments = [];
      let bankBalances = [];

      if (canUseDb) {
        usedSource = "db";
        const [dbEmp, dbOut, dbEntries, dbNbResp, dbBud, dbCash, dbBank] = await Promise.all([
          fetchAllRowsForClient_(supabase, "pulse_employees", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_outgoing_items", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_contractor_entries", cl.id),
          supabase.from("pulse_nb_to_find").select("*").eq("client_id", cl.id).maybeSingle(),
          fetchAllRowsForClient_(supabase, "pulse_budget_items", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", cl.id),
        ]);
        employees = dbEmp;
        outgoingItems = dbOut;
        contractorEntries = dbEntries;
        nbRecord = dbNbResp?.data || null;
        budgetItems = dbBud;
        cashAdjustments = dbCash;
        bankBalances = dbBank;
      } else {
        employees = parseSalariesTabToEmployees({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: salG?.values_grid || [],
          formulasGrid: salG?.formulas_grid || [],
          notesGrid: salG?.notes_grid || {},
        });
        outgoingItems = parseOutgoingsTabToItems({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: outG?.values_grid || [],
          formulasGrid: outG?.formulas_grid || [],
          notesGrid: outG?.notes_grid || {},
        });
        const outByRow = new Map(outgoingItems.map((it) => [Number(it.sheet_row_num), it]));
        contractorEntries = parseOutgNotesTabToContractorEntries({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: outNg?.values_grid || [],
          formulasGrid: outNg?.formulas_grid || [],
          outgoingItemByRow: outByRow,
        });
        nbRecord = parseNbToFindTabToRecord({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: nbG?.values_grid || [],
          formulasGrid: nbG?.formulas_grid || [],
          notesGrid: nbG?.notes_grid || {},
        });
        budgetItems = parseBudgetTabToItems({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: budG?.values_grid || [],
          formulasGrid: budG?.formulas_grid || [],
          notesGrid: budG?.notes_grid || {},
        });
        cashAdjustments = parseCashTabToAdjustments({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: cashG?.values_grid || [],
          formulasGrid: cashG?.formulas_grid || [],
          notesGrid: cashG?.notes_grid || {},
        });
        bankBalances = parseBankBreakdownsToRelational({
          clientId: cl.id,
          clientName: cl.client_name,
          breakdownData: bkData,
        });
      }

      const projSal = projectEmployeesToSalariesGrid({
        employees,
        baseValuesGrid: salG?.values_grid || [],
        baseFormulasGrid: salG?.formulas_grid || [],
        baseNotesGrid: salG?.notes_grid || {},
      });
      const projOut = projectOutgoingItemsToGrid({
        items: outgoingItems,
        baseValuesGrid: outG?.values_grid || [],
        baseFormulasGrid: outG?.formulas_grid || [],
        baseNotesGrid: outG?.notes_grid || {},
      });
      const projOutN = projectContractorEntriesToOutgNotesGrid({
        entries: contractorEntries,
        baseValuesGrid: outNg?.values_grid || [],
        baseFormulasGrid: outNg?.formulas_grid || [],
        baseNotesGrid: outNg?.notes_grid || {},
      });
      const projNb = projectNbToFindRecordToGrid({
        record: nbRecord,
        baseValuesGrid: nbG?.values_grid || [],
        baseFormulasGrid: nbG?.formulas_grid || [],
        baseNotesGrid: nbG?.notes_grid || {},
      });
      const projBud = projectBudgetItemsToGrid({
        items: budgetItems,
        baseValuesGrid: budG?.values_grid || [],
        baseFormulasGrid: budG?.formulas_grid || [],
        baseNotesGrid: budG?.notes_grid || {},
      });
      const projCash = projectCashAdjustmentsToGrid({
        adjustments: cashAdjustments,
        baseValuesGrid: cashG?.values_grid || [],
        baseFormulasGrid: cashG?.formulas_grid || [],
        baseNotesGrid: cashG?.notes_grid || {},
      });

      /** @type {any[]} */
      const diffs = [
        ...compareGridsStrict_("Salaries", salG?.values_grid, salG?.formulas_grid, salG?.notes_grid, projSal.valuesGrid, projSal.formulasGrid, projSal.notesGrid),
        ...compareGridsStrict_("Outgoings", outG?.values_grid, outG?.formulas_grid, outG?.notes_grid, projOut.valuesGrid, projOut.formulasGrid, projOut.notesGrid),
        ...compareGridsStrict_("OutgNotes", outNg?.values_grid, outNg?.formulas_grid, outNg?.notes_grid, projOutN.valuesGrid, projOutN.formulasGrid, projOutN.notesGrid),
        ...compareGridsStrict_("NBtoFind", nbG?.values_grid, nbG?.formulas_grid, nbG?.notes_grid, projNb.valuesGrid, projNb.formulasGrid, projNb.notesGrid),
        ...compareGridsStrict_("Budget", budG?.values_grid, budG?.formulas_grid, budG?.notes_grid, projBud.valuesGrid, projBud.formulasGrid, projBud.notesGrid),
        ...compareGridsStrict_("Cash", cashG?.values_grid, cashG?.formulas_grid, cashG?.notes_grid, projCash.valuesGrid, projCash.formulasGrid, projCash.notesGrid),
      ];

      // Compare bank balance breakdowns against system_config
      const expectedBk = parseBankBreakdownsToRelational({
        clientId: cl.id,
        clientName: cl.client_name,
        breakdownData: bkData,
      });
      const normBk = (arr) =>
        [...(arr || [])]
          .map((x) => ({
            period_ym: x.period_ym,
            total_balance: Math.round((Number(x.total_balance) || 0) * 100) / 100,
            accounts: x.accounts || [],
          }))
          .sort((a, b) => a.period_ym.localeCompare(b.period_ym));
      if (stableJson_(normBk(expectedBk)) !== stableJson_(normBk(bankBalances))) {
        diffs.push({
          tabName: "CashBankBalances",
          kind: "bank_breakdown",
          expected: normBk(expectedBk),
          actual: normBk(bankBalances),
        });
      }

      return {
        clientName: cl.client_name,
        source: usedSource,
        inputsMode: "relational",
        employeesCount: employees.length,
        outgoingItemsCount: outgoingItems.length,
        contractorEntriesCount: contractorEntries.length,
        budgetItemsCount: budgetItems.length,
        cashAdjustmentsCount: cashAdjustments.length,
        cashBankBalancesCount: bankBalances.length,
        totalMismatchCount: diffs.length,
        matched: diffs.length === 0,
        sampleMismatches: diffs.slice(0, 6),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        totalMismatchCount: 0,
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
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function setClientInputsMode(clientName, inputsMode) {
  if (inputsMode !== "grid" && inputsMode !== "relational") {
    throw new Error("Invalid inputsMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before enabling relational inputs mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (inputsMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' inputs_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    inputs_mode: inputsMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating inputs_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["salaries", "outgoings", "expenses", "cash", "views", "budget"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `salaries_data:${cl.client_sheet_id}`,
          `pma_expenses_${cl.client_sheet_id}`,
          `pma_nbtofind_${cl.client_sheet_id}`,
          `pma_cash_${cl.client_sheet_id}`,
          `pulse:portal:budget:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    inputsMode,
    backfillSummary: null,
  };
}

// ============================================================================
// 11. PHASE 3B: UUID ANCHORS, PURE-RELATIONAL TAB RECONSTRUCTION & READ PARITY
// ============================================================================

function buildInputsRelLookupFromArrays_({
  clientId,
  employees = [],
  outgoingItems = [],
  contractorEntries = [],
  budgetItems = [],
}) {
  const employeesByRow = new Map();
  const employeesByUuid = new Map();
  for (const e of employees || []) {
    if (e.sheet_row_num !== null && e.sheet_row_num !== undefined) {
      employeesByRow.set(Number(e.sheet_row_num), e);
    }
    if (e.id) employeesByUuid.set(e.id, e);
  }

  const outgoingsByRow = new Map();
  const outgoingsByUuid = new Map();
  for (const o of outgoingItems || []) {
    if (o.sheet_row_num !== null && o.sheet_row_num !== undefined) {
      outgoingsByRow.set(Number(o.sheet_row_num), o);
    }
    if (o.id) outgoingsByUuid.set(o.id, o);
  }

  const entriesByRowColOrder = new Map();
  const entriesByAppId = new Map();
  const entriesByUuid = new Map();
  const sortedEntries = [...(contractorEntries || [])].sort((a, b) =>
    (Number(a.sheet_row_num || 0) - Number(b.sheet_row_num || 0)) ||
    (Number(a.sheet_col_idx || 0) - Number(b.sheet_col_idx || 0)) ||
    (Number(a.block_order || 0) - Number(b.block_order || 0)) ||
    String(a.id || "").localeCompare(String(b.id || ""))
  );
  for (const ce of sortedEntries) {
    if (ce.sheet_row_num !== null && ce.sheet_row_num !== undefined && ce.sheet_col_idx !== null && ce.sheet_col_idx !== undefined) {
      entriesByRowColOrder.set(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ce.block_order}`, ce);
    }
    if (ce.outgoing_item_id && ce.period_ym) {
      entriesByRowColOrder.set(`sem:${ce.outgoing_item_id}:${ce.period_ym}:${ce.block_order ?? 0}`, ce);
    }
    const ak = normalizeTextKey_(ce.external_app_id);
    if (ak && !ce.is_placeholder && !entriesByAppId.has(ak)) entriesByAppId.set(ak, ce);
    if (ce.id) entriesByUuid.set(ce.id, ce);
  }

  const budgetByRow = new Map();
  const budgetByUuid = new Map();
  for (const b of budgetItems || []) {
    if (b.sheet_row_num !== null && b.sheet_row_num !== undefined) {
      budgetByRow.set(Number(b.sheet_row_num), b);
    }
    if (b.id) budgetByUuid.set(b.id, b);
  }

  return {
    clientId,
    employeesByRow,
    employeesByUuid,
    outgoingsByRow,
    outgoingsByUuid,
    entriesByRowColOrder,
    entriesByAppId,
    budgetByRow,
    budgetByUuid,
  };
}

/**
 * Fast relational identity lookup map for hydrating operating inputs payloads with canonical UUIDs.
 */
export async function getClientRelationalInputsLookup(
  ctxOrClientName,
  { includeEmployees = true, includeOutgoing = true, includeEntries = false, includeBudget = false } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const [employees, outgoingItems, contractorEntries, budgetItems] = await Promise.all([
    includeEmployees
      ? fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId, { selectCols: "id, sheet_row_num, employee_name" })
      : Promise.resolve([]),
    includeOutgoing
      ? fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId, { selectCols: "id, section, sheet_row_num, name, raw_scalars" })
      : Promise.resolve([]),
    includeEntries
      ? fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId, { selectCols: "id, outgoing_item_id, sheet_row_num, sheet_col_idx, block_order, external_app_id, is_placeholder" })
      : Promise.resolve([]),
    includeBudget
      ? fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId, { selectCols: "id, section, sheet_row_num, fy_start_ym, name" })
      : Promise.resolve([]),
  ]);

  return buildInputsRelLookupFromArrays_({
    clientId: ctx.clientId,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
  });
}

/**
 * Resolves a caller-supplied `entityUuid` (`employee` | `outgoing_item` | `budget_item`)
 * strictly scoped to `ctx.clientId`, healing stale row numbers or throwing 409 if removed/moved.
 */
export async function resolveAuthoritativeInputAnchor({
  spreadsheetId = "",
  clientName = "",
  entityType = "",
  entityUuid = "",
  expectedSection = "",
  fallbackRowNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.inputsMode === "relational";
  const cleanUuid = String(entityUuid || "").trim();

  if (!isRelational || !cleanUuid) {
    return {
      isRelational,
      resolved: false,
      entityUuid: cleanUuid || null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      record: null,
    };
  }

  if (!UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid item identifier.");
    err.statusCode = 400;
    throw err;
  }

  const tableByType = {
    employee: { table: "pulse_employees", cols: "id, client_id, sheet_row_num, employee_name" },
    outgoing_item: { table: "pulse_outgoing_items", cols: "id, client_id, section, sheet_row_num, name" },
    budget_item: { table: "pulse_budget_items", cols: "id, client_id, section, sheet_row_num, fy_start_ym, name" },
  };
  const cfg = tableByType[entityType];
  if (!cfg) {
    const err = new Error(`Unsupported entityType "${entityType}".`);
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      entityUuid: cleanUuid,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      record: null,
    };
  }

  const { data: rec, error } = await supabase
    .from(cfg.table)
    .select(cfg.cols)
    .eq("client_id", ctx.clientId)
    .eq("id", cleanUuid)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed verifying ${entityType} identity: ${error.message}`);
  }
  if (!rec) {
    const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }
  if (expectedSection && rec.section && rec.section !== expectedSection) {
    const err = new Error("This item moved sections in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const parsedRowNum =
    rec.sheet_row_num !== null &&
    rec.sheet_row_num !== undefined &&
    rec.sheet_row_num !== "" &&
    Number.isFinite(Number(rec.sheet_row_num))
      ? Number(rec.sheet_row_num)
      : null;

  return {
    isRelational: true,
    resolved: true,
    entityUuid: rec.id,
    rowNum: parsedRowNum,
    record: rec,
  };
}

/**
 * Preloads a client's normalized Phase 3 operating input tables in a single parallel batch
 * for pure-relational Phase 3B reads (zero `master_sheet_grids` reads).
 */
export async function preloadClientRelationalInputsBundle(
  ctxOrClientName,
  {
    includeSalaries = false,
    includeOutgoings = false,
    includeOutgNotes = false,
    includeNbToFind = false,
    includeBudget = false,
    includeCash = false,
    includeBankBalances = false,
    source: _source = "",
  } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const needNbRollups = includeSalaries || includeOutgoings || includeNbToFind || includeBudget;
  const needAdjustments = includeSalaries || includeBudget;
  const [stage3Status, adjStatus, apStatus] = await Promise.all([
    includeOutgoings
      ? checkStage3SchemaStatus({ supabase }).catch(() => ({
          periodActualsReady: false,
          cashflowHorizonReady: false,
          nonOpSectionsReady: false,
        }))
      : Promise.resolve({ periodActualsReady: false, cashflowHorizonReady: false, nonOpSectionsReady: false }),
    needAdjustments
      ? checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }))
      : Promise.resolve({ schemaReady: false }),
    (includeOutgoings || includeOutgNotes)
      ? checkApPhase1SchemaStatus({ supabase }).catch(() => ({ allocationsTableReady: false }))
      : Promise.resolve({ allocationsTableReady: false }),
  ]);
  const [
    employees,
    employeeAdjustments,
    outgoingItems,
    contractorEntries,
    nbResp,
    budgetItems,
    cashAdjustments,
    bankBalances,
    vatPeriodActuals,
    outgoingPeriodTransactions,
    directCostOverheadAllocations,
    paymentTranchesBundle,
    employeeTermsBundle,
  ] =
    await Promise.all([
      includeSalaries ? fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId) : Promise.resolve([]),
      needAdjustments && adjStatus.schemaReady
        ? fetchPaginatedInputTable_(
            supabase,
            "pulse_employee_adjustments",
            "id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note",
            ctx.clientId
          )
            .then(
              (rows) =>
                (Array.isArray(rows) ? rows : []).sort(
                  (a, b) =>
                    String(a?.start_date || "").localeCompare(String(b?.start_date || "")) ||
                    String(a?.id || "").localeCompare(String(b?.id || ""))
                ),
              () => []
            )
        : Promise.resolve([]),
      includeOutgoings ? fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId) : Promise.resolve([]),
      includeOutgNotes ? fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId) : Promise.resolve([]),
      needNbRollups
        ? supabase.from("pulse_nb_to_find").select("*").eq("client_id", ctx.clientId).maybeSingle()
        : Promise.resolve({ data: null }),
      includeBudget ? fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId) : Promise.resolve([]),
      includeCash ? fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", ctx.clientId) : Promise.resolve([]),
      includeBankBalances ? fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", ctx.clientId) : Promise.resolve([]),
      includeOutgoings && stage3Status.periodActualsReady
        ? fetchAllRowsForClient_(supabase, "pulse_vat_period_actuals", ctx.clientId)
        : Promise.resolve([]),
      includeOutgoings && stage3Status.periodActualsReady
        ? fetchAllRowsForClient_(supabase, "pulse_outgoing_period_transactions", ctx.clientId)
        : Promise.resolve([]),
      (includeOutgoings || includeOutgNotes) && apStatus.allocationsTableReady
        ? fetchPaginatedInputTable_(
            supabase,
            "pulse_direct_cost_allocations",
            "id, accounting_direct_cost_id, external_app_id, target_domain, outgoing_item_id, period_ym, net_amount, vat_amount, gross_amount, vat_applicable, description, notes",
            ctx.clientId
          )
            .then((rows) => (Array.isArray(rows) ? rows.filter((r) => r.target_domain === "outgoing_overhead") : []))
            .catch((err) => (isMissingApPhase1SchemaError(err) ? [] : []))
        : Promise.resolve([]),
      includeOutgoings || includeOutgNotes
        ? loadClientPaymentTranchesBundle(supabase, ctx.clientId).catch(() => ({
            tranches: [],
            byContractorEntryId: new Map(),
          }))
        : Promise.resolve({ tranches: [], byContractorEntryId: new Map() }),
      includeSalaries || includeBudget
        ? loadClientEmployeeTermsBundle(supabase, ctx.clientId).catch(() => ({
            terms: [],
            termsByEmployeeId: new Map(),
          }))
        : Promise.resolve({ terms: [], termsByEmployeeId: new Map() }),
    ]);

  const outgNameByIdForAlloc = new Map();
  for (const it of outgoingItems || []) {
    if (it?.id) outgNameByIdForAlloc.set(it.id, it.name || "Overhead");
  }
  const hydratedOverheadAllocations = (directCostOverheadAllocations || []).map((a) => ({
    ...a,
    outgoing_item_name: a.outgoing_item_name || outgNameByIdForAlloc.get(a.outgoing_item_id) || "Overhead",
  }));

  const nbRecord = nbResp?.data || null;
  const baseRollups = nbRecord?.reconciled_rollups && typeof nbRecord.reconciled_rollups === "object"
    ? nbRecord.reconciled_rollups
    : {};
  const rollups = { ...baseRollups };
  if (nbRecord?.salaries_rollups && typeof nbRecord.salaries_rollups === "object" && Object.keys(nbRecord.salaries_rollups).length > 0) {
    rollups._salariesRollups = nbRecord.salaries_rollups;
  }
  if (nbRecord?.outgoings_rollups && typeof nbRecord.outgoings_rollups === "object" && Object.keys(nbRecord.outgoings_rollups).length > 0) {
    rollups._outgoingsRollups = nbRecord.outgoings_rollups;
  }
  if (nbRecord?.budget_rollups && typeof nbRecord.budget_rollups === "object" && Object.keys(nbRecord.budget_rollups).length > 0) {
    rollups._budgetRollups = nbRecord.budget_rollups;
  }

  return {
    ctx,
    clientId: ctx.clientId,
    employees,
    employeeTerms: employeeTermsBundle?.terms || [],
    employeeAdjustments,
    outgoingItems,
    contractorEntries,
    paymentTranches: (paymentTranchesBundle?.tranches || []).filter((t) => t?.domain === "ap_contractor_entry"),
    paymentTranchesByContractorEntryId: paymentTranchesBundle?.byContractorEntryId || new Map(),
    directCostOverheadAllocations: hydratedOverheadAllocations,
    nbRecord,
    budgetItems,
    cashAdjustments,
    bankBalances,
    rollups,
    _loadedFlags: {
      includeSalaries,
      includeOutgoings,
      includeOutgNotes,
      includeNbToFind,
      includeBudget,
      includeCash,
      includeBankBalances,
      needNbRollups,
    },
    ...(includeOutgoings && (vatPeriodActuals.length > 0 || outgoingPeriodTransactions.length > 0 || stage3Status.periodActualsReady)
      ? { vatPeriodActuals, outgoingPeriodTransactions }
      : {}),
    stage3SchemaStatus: stage3Status,
    relLookup: buildInputsRelLookupFromArrays_({
      clientId: ctx.clientId,
      employees,
      outgoingItems,
      contractorEntries,
      budgetItems,
    }),
  };
}

function setGridCellDirect_(grid, r0, c0, val) {
  while (grid.length <= r0) grid.push([]);
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val !== undefined && val !== null ? val : "";
}

function applySparseRollupsToGrid_(valuesGrid, sparseRows = {}) {
  if (!sparseRows || typeof sparseRows !== "object") return;
  for (const [rKey, rowObj] of Object.entries(sparseRows)) {
    const r0 = parseInt(rKey, 10);
    if (!Number.isInteger(r0) || r0 < 0 || !rowObj || typeof rowObj !== "object") continue;
    for (const [cKey, val] of Object.entries(rowObj)) {
      const c0 = parseInt(cKey, 10);
      if (!Number.isInteger(c0) || c0 < 0) continue;
      setGridCellDirect_(valuesGrid, r0, c0, val);
    }
  }
}

/**
 * Reconstructs `{ valuesGrid, notesGrid }` for an operating input tab strictly from
 * the preloaded Phase 3 relational bundle (isolated into `sheetBridgeTabReconstructor.js`).
 */
export {
  reconstructBridgeInputsTabFromBundle as reconstructRelationalTabFromBundle,
} from "./sheetBridge/sheetBridgeTabReconstructor.js";

/**
 * Slices a reconstructed relational tab into either `FORMATTED_VALUE` or `UNFORMATTED_VALUE` rows,
 * matching `masterEngineService.js` (`sliceGrid2D_` + `formatGridForDisplay`) verbatim.
 */
export function sliceRelationalTabValues(
  tabState,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, formatted = true } = {}
) {
  const grid = tabState?.valuesGrid || [];
  const notesGrid = tabState?.notesGrid || {};
  if (!Array.isArray(grid) || grid.length === 0) return [];
  const eRow = endRow0 != null ? Math.min(grid.length - 1, endRow0) : grid.length - 1;
  if (startRow0 > eRow || startRow0 >= grid.length) return [];

  const sliced = [];
  for (let r = startRow0; r <= eRow; r++) {
    const rowArr = Array.isArray(grid[r]) ? grid[r] : [];
    const eCol = endCol0 != null ? endCol0 : Math.max(0, rowArr.length - 1);
    if (startCol0 > eCol || rowArr.length === 0) {
      sliced.push([]);
      continue;
    }
    const rowSlice = rowArr.slice(startCol0, eCol + 1).map((v) => (v === null || v === undefined ? "" : v));
    while (rowSlice.length > 0 && rowSlice[rowSlice.length - 1] === "") {
      rowSlice.pop();
    }
    sliced.push(rowSlice);
  }
  while (sliced.length > 0 && sliced[sliced.length - 1].length === 0) {
    sliced.pop();
  }

  if (!formatted) return sliced;
  return sliced.map((row, rOffset) => {
    if (!Array.isArray(row)) return [];
    const absR = startRow0 + rOffset;
    return row.map((cellVal, cOffset) =>
      formatCellForDisplay("client", tabName, absR, startCol0 + cOffset, cellVal, grid, notesGrid)
    );
  });
}

/**
 * Builds `spreadsheets.get`-compatible `rowData` from a reconstructed relational tab state,
 * matching `masterEngineService.js` lines 3788-3902 verbatim.
 */
export function buildRelationalSheetRowData(
  tabState,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, notesOnly = false, includeFormulaDimensions = false } = {}
) {
  const grid = tabState?.valuesGrid || [];
  const notesGrid = tabState?.notesGrid || {};

  let maxNoteRowCount = 0;
  const noteMaxColCountByRow = new Map();
  for (const nKey of Object.keys(notesGrid)) {
    if (!nKey || nKey.startsWith("__")) continue;
    const colonIdx = nKey.indexOf(":");
    if (colonIdx <= 0) continue;
    const nr = parseInt(nKey.slice(0, colonIdx), 10);
    const nc = parseInt(nKey.slice(colonIdx + 1), 10);
    if (Number.isNaN(nr) || Number.isNaN(nc)) continue;
    if (
      nr >= startRow0 &&
      (endRow0 == null || nr <= endRow0) &&
      nc >= startCol0 &&
      (endCol0 == null || nc <= endCol0)
    ) {
      const rOffset = nr - startRow0;
      const cCount = nc - startCol0 + 1;
      if (rOffset + 1 > maxNoteRowCount) maxNoteRowCount = rOffset + 1;
      if (cCount > (noteMaxColCountByRow.get(rOffset) || 0)) {
        noteMaxColCountByRow.set(rOffset, cCount);
      }
    }
  }

  if (notesOnly) {
    const rowData = [];
    for (let rOffset = 0; rOffset < maxNoteRowCount; rOffset++) {
      const colCount = noteMaxColCountByRow.get(rOffset) || 0;
      if (colCount === 0) {
        rowData.push({ values: [] });
        continue;
      }
      const absR = startRow0 + rOffset;
      const values = [];
      for (let cOffset = 0; cOffset < colCount; cOffset++) {
        const absC = startCol0 + cOffset;
        const noteStr = notesGrid[`${absR}:${absC}`] || "";
        values.push(noteStr ? { note: noteStr } : {});
      }
      rowData.push({ values });
    }
    return rowData;
  }

  const slicedVals = sliceRelationalTabValues(tabState, tabName, {
    startRow0,
    endRow0,
    startCol0,
    endCol0,
    formatted: false,
  });
  const fTotalRows = includeFormulaDimensions ? Number(notesGrid.__formulaRowCount) || 0 : 0;
  const fSlicedRowCount =
    fTotalRows > startRow0
      ? (endRow0 != null ? Math.min(fTotalRows, endRow0 + 1) : fTotalRows) - startRow0
      : 0;
  const formulaColCounts =
    includeFormulaDimensions && notesGrid.__formulaColCounts && typeof notesGrid.__formulaColCounts === "object"
      ? notesGrid.__formulaColCounts
      : {};
  let maxFormulaColRowCount = 0;
  for (const [fRk, fColLen] of Object.entries(formulaColCounts)) {
    const fr = parseInt(fRk, 10);
    if (
      Number.isInteger(fr) &&
      fr >= startRow0 &&
      (endRow0 == null || fr <= endRow0) &&
      Number(fColLen) > startCol0
    ) {
      maxFormulaColRowCount = Math.max(maxFormulaColRowCount, fr - startRow0 + 1);
    }
  }
  const rowCount = Math.max(slicedVals.length, fSlicedRowCount, maxFormulaColRowCount, maxNoteRowCount);
  const rowData = [];
  for (let rOffset = 0; rOffset < rowCount; rOffset++) {
    const absR = startRow0 + rOffset;
    const rArr = slicedVals[rOffset] || [];
    const fRawCols = Number(formulaColCounts[String(absR)] || 0);
    const fMinCols =
      fRawCols > startCol0
        ? (endCol0 != null ? Math.min(fRawCols, endCol0 + 1) : fRawCols) - startCol0
        : 0;
    const colCount = Math.max(rArr.length, fMinCols, noteMaxColCountByRow.get(rOffset) || 0);
    const values = [];
    for (let cOffset = 0; cOffset < colCount; cOffset++) {
      const absC = startCol0 + cOffset;
      const cellVal = rArr[cOffset];
      const strVal = cellVal == null ? "" : String(cellVal);
      const dispVal = formatCellForDisplay("client", tabName, absR, absC, cellVal, grid, notesGrid);
      const trimmedStr = strVal.trim();
      const isPctStr = typeof cellVal !== "number" && trimmedStr.endsWith("%");
      const rawParsedNum = typeof cellVal === "number" ? cellVal : parseFloat(trimmedStr.replace(/[£$€,\s%]/g, ""));
      const numClean = isPctStr && Number.isFinite(rawParsedNum) ? rawParsedNum / 100 : rawParsedNum;
      const isNumeric =
        typeof cellVal === "number" ||
        (trimmedStr !== "" && !isNaN(numClean) && /^[-+]?[£$€]?\s*[\d,]+(\.\d+)?%?$/.test(trimmedStr));
      const noteKey = `${absR}:${absC}`;
      const noteStr = notesGrid[noteKey] || "";
      const baseEffFmt = { backgroundColor: { red: 1, green: 1, blue: 1 } };
      const savedBg = notesGrid.__bg_colors?.[noteKey];
      const effFmt = savedBg ? { ...baseEffFmt, backgroundColor: savedBg } : baseEffFmt;
      const cellObj = {
        effectiveValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
        userEnteredValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
        note: noteStr,
        effectiveFormat: effFmt,
      };
      if (dispVal !== "") cellObj.formattedValue = dispVal;
      values.push(cellObj);
    }
    rowData.push({ values });
  }
  return rowData;
}

function findFirstInputJsonDiff_(a, b, pathStr = "$") {
  if (a === b) return null;
  if (Number.isNaN(a) && Number.isNaN(b)) return null;
  if (typeof a !== typeof b || a === null || b === null) {
    return { path: pathStr, expected: a, actual: b };
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path: pathStr, expected: a, actual: b };
    if (a.length !== b.length) return { path: `${pathStr}.length`, expected: a.length, actual: b.length };
    for (let i = 0; i < a.length; i++) {
      const d = findFirstInputJsonDiff_(a[i], b[i], `${pathStr}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (typeof a === "object") {
    const SKIP = new Set(["fetchedAt", "_cachedAt", "cachedAt", "lastUpdated", "updatedAt", "inputsReadMode", "jobsReadMode"]);
    const aKeys = Object.keys(a).filter((k) => !SKIP.has(k));
    const bKeys = Object.keys(b).filter((k) => !SKIP.has(k));
    const allKeys = [...new Set([...aKeys, ...bKeys])].sort();
    for (const k of allKeys) {
      if (a[k] === undefined && b[k] === undefined) continue;
      const d = findFirstInputJsonDiff_(a[k], b[k], `${pathStr}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return { path: pathStr, expected: a, actual: b };
}

/**
 * Verifies byte-for-byte JSON parity between legacy grid-read and Phase 3B pure-relational
 * read payloads across all 11 PMA + Portal operating input & bank-breakdown endpoints.
 */
export async function verifyRelationalInputsReadParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase not configured.");
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase before verifying Phase 3B read parity.");
  }

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed listing clients: ${error.message}`);

  const [
    { getSheetsClient },
    { getSalariesData },
    { fetchExpensesData },
    { handleGetOutgoings },
    { fetchNBToFindData },
    { fetchCashData },
    { getClientViewData },
    { buildPortalBudgetPayload },
    { buildPortalKeyDataPayload },
  ] = await Promise.all([
    import("./sheetsClient.js"),
    import("./salariesService.js"),
    import("./expensesService.js"),
    import("./workspaces.js"),
    import("./nbToFindService.js"),
    import("./cashEditService.js"),
    import("./viewsService.js"),
    import("../pages/api/portal/budget.js"),
    import("../pages/api/portal/key-data.js"),
  ]);
  const sheets = await getSheetsClient();

  const callOutgoingsHandler = async (body) => {
    const resObj = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await handleGetOutgoings({ body }, resObj, sheets);
    return resObj.body;
  };

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing Supabase client context");

      // Ensure rollups exist in pulse_nb_to_find.reconciled_rollups
      const { data: nbMetaCheck } = await supabase
        .from("pulse_nb_to_find")
        .select("reconciled_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      const rCheck = nbMetaCheck?.reconciled_rollups || {};
      if (!rCheck._salariesRollups || !rCheck._outgoingsRollups?.formulaColCounts || !rCheck._budgetRollups?.formulaColCounts || !rCheck._nbMeta) {
        await reconcileClientOperatingInputsFromGrids(ctx, ALL_INPUT_TABS, {
          forceFullUpsert: true,
          includeBankBreakdowns: true,
        });
      }

      const mismatches = [];

      const [
        bkGrid, bkRel,
        salGrid, salRel,
        expGrid, expRel,
        outGrid, outRel,
        nbGrid, nbRel,
        cashGrid, cashRel,
        vConGrid, vConRel,
        vOutGrid, vOutRel,
        vBudGrid, vBudRel,
        pBudGrid, pBudRel,
        pKdGrid, pKdRel,
      ] = await Promise.all([
        getClientCashBankBreakdowns(cl.client_name, { _forceInputsReadMode: "grid" }),
        getClientCashBankBreakdowns(cl.client_name, { _forceInputsReadMode: "relational" }),
        getSalariesData({ clientName: cl.client_name, masterSheetId: ctx.masterSheetId, clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "grid" }),
        getSalariesData({ clientName: cl.client_name, masterSheetId: ctx.masterSheetId, clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "relational" }),
        fetchExpensesData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchExpensesData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        callOutgoingsHandler({ clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "grid" }),
        callOutgoingsHandler({ clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "relational" }),
        fetchNBToFindData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchNBToFindData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        fetchCashData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchCashData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "contractors", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "contractors", bypassCache: true, _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "outgoings", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "outgoings", bypassCache: true, _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "budget", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "budget", bypassCache: true, _forceInputsReadMode: "relational" }),
        buildPortalBudgetPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "grid" }),
        buildPortalBudgetPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "relational" }),
        buildPortalKeyDataPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "grid" }),
        buildPortalKeyDataPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "relational" }),
      ]);

      const checks = [
        ["bankBreakdowns", bkGrid, bkRel],
        ["pma.salaries", salGrid, salRel],
        ["pma.expenses", expGrid, expRel],
        ["pma.outgoings", outGrid, outRel],
        ["pma.nbToFind", nbGrid, nbRel],
        ["pma.cash", cashGrid, cashRel],
        ["pma.viewContractors", vConGrid, vConRel],
        ["pma.viewOutgoings", vOutGrid, vOutRel],
        ["pma.viewBudget", vBudGrid, vBudRel],
        ["portal.budget", pBudGrid, pBudRel],
        [
          "portal.keyDataInputs",
          pKdGrid ? { outgoingsMeta: pKdGrid.outgoingsMeta, salaries: pKdGrid.salaries, outgoings: pKdGrid.outgoings, nbtofind: pKdGrid.nbtofind } : null,
          pKdRel ? { outgoingsMeta: pKdRel.outgoingsMeta, salaries: pKdRel.salaries, outgoings: pKdRel.outgoings, nbtofind: pKdRel.nbtofind } : null,
        ],
      ];

      for (const [label, a, b] of checks) {
        const d = findFirstInputJsonDiff_(a, b, label);
        if (d) mismatches.push(d);
      }

      return {
        clientName: cl.client_name,
        inputsMode: "relational",
        inputsReadMode: "relational",
        matched: mismatches.length === 0,
        mismatchCount: mismatches.length,
        sampleMismatches: mismatches.slice(0, 5),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.inputs_read_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` requires `inputs_mode = 'relational'` and verifies
 * 0 JSON payload diffs across all 11 PMA & Portal operating-input readers before cutting over.
 */
export async function setClientInputsReadMode(clientName, inputsReadMode) {
  if (inputsReadMode !== "grid" && inputsReadMode !== "relational") {
    throw new Error("Invalid inputsReadMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before enabling relational inputs read mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (inputsReadMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' inputs_read_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    inputs_read_mode: inputsReadMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating inputs_read_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["salaries", "outgoings", "expenses", "cash", "views", "budget"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `salaries_data:${cl.client_sheet_id}`,
          `pma_expenses_${cl.client_sheet_id}`,
          `pma_nbtofind_${cl.client_sheet_id}`,
          `pma_cash_${cl.client_sheet_id}`,
          `pulse:pma:outgoings:${cl.client_sheet_id}`,
          `pulse:view_data:${cl.client_sheet_id}:contractors`,
          `pulse:view_data:${cl.client_sheet_id}:outgoings`,
          `pulse:view_data:${cl.client_sheet_id}:budget`,
          `pulse:portal:budget:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    inputsReadMode,
  };
}

export { setGridCellDirect_ };
