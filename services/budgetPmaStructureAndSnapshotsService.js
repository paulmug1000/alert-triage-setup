// Split module from services/budgetPmaService.js — verbatim extraction (no logic changes).

import crypto from "node:crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { applyNormalizedCellWrite_, hydrateEntityFormulasAndNotes_, loadClientYmLookups_, mergePreservedOutOfWindowYmMap_, parseDeliveryFraction_, parseNumericOrDefault_, resolveSemanticMonthlyColMap_ } from "./relationalWorkspaceService.js";
import { applyPlannedBonusesToLive } from "./employeeBonusesService.js";
import { convertColMapToYmMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { isMissingEmployeeBonusesSchemaError } from "./employeeBonusesSchemaStatus.js";
import { assertBudgetFyEditableFromRollups, ensurePerFyBudgetEnabledForClient, syncBudgetFySalariesFromLive } from "./budgetSalarySyncService.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import { matchBonusNameToEmployees } from "../utils/salaryBonusImport.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { sanitizeFormulaInput, stripSheetTextEscape, parseLocaleNumberInput } from "../utils/helpers.js";
import { filterSalaryIncreaseRulesForFy, formatBudgetDateDMmmYy, formatCleanFyLabel, isBudgetPerFyEnabled, isBudgetSalaryTemplateFormula, isExternalCommissionExpenseCategoryName, isPerFyBudgetSection, isSystemBudgetCommissionExpenseItem, normalizeAssumedDirectCostsByFy, normalizeBudgetCategoryName, normalizeBudgetCommissionsByFy, normalizeBudgetLocksByFy, normalizeBudgetPlannedBonuses, normalizeBudgetSalarySyncByFy, parseBudgetDateToSerial, parsePensionOptInFlag, resolveBudgetSalaryFields, resolveMakingUpCosPctForFy, shiftBudgetDateByYears } from "../utils/budgetCalcHelper.js";
import { normalizeBudgetNonOperatingByFy, normalizeCorpTaxConfig } from "../utils/corpTaxCalcHelper.js";
import { ISO_YM_RE, PROTOTYPE_KEYS as TARGET_PROTOTYPE_KEYS, computeDerivedNbA12Flag, normalizeTargetsConfig, parseFiniteTargetNumber } from "../utils/clientTargetsHelper.js";
import { MONTHLY_36_COLS, buildClearedBudgetRowPatch_, buildEmptyBudgetRowPayload, extractDashR88ByYmFromStmtRow_, fetchAllClientTableRows_, fetchBudgetItemsForClient, filterBudgetRowsForFy_, findFreeBudgetSlots_, hasOtherFyBudgetActivity_, hasResidualBudgetRowData_, loadBudgetPerFyContext_, persistBudgetItemUpdates, rebuildBudgetViewPayload, resolveBudgetContext, resolveBudgetFyContext_, round2 } from "./budgetPmaShared.js";
import { pruneBudgetSalaryRuleCells_ } from "./budgetPmaService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/budgetPmaStructureAndSnapshotsService.js must never run in browser code.");
}

/**
 * Adds a single new employee row into Budget salary rows 58..112.
 */
export async function addBudgetSalaryEmployee({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  name = "",
  equivSalary = 0,
  fteSalary = undefined,
  fte = undefined,
  pensionOptIn = true,
  startDate = "",
  endDate = "",
  deliveryPct = "0%",
  userEmail = "",
  thousandsSeparator = ",",
}) {
  const rawName = stripSheetTextEscape(String(name || "").trim());
  if (!rawName) throw new Error("Employee name is required.");
  if (rawName.length > 150) throw new Error("Employee name must be 150 characters or fewer.");

  const hasFte = fte !== undefined && fte !== null && String(fte).trim() !== "";
  const fteNum = hasFte ? Number(fte) : 1;
  if (!Number.isFinite(fteNum) || fteNum <= 0 || fteNum > 2) {
    throw new Error("FTE must be greater than 0 and at most 2.");
  }
  const cleanFte = Math.round(fteNum * 10000) / 10000;

  const hasFteSalary = fteSalary !== undefined && fteSalary !== null && String(fteSalary).trim() !== "";
  let cleanFteSalary = 0;
  let cleanSalary = 0;
  if (hasFteSalary) {
    const parsedFteSal = String(fteSalary).trim() === "" ? 0 : parseLocaleNumberInput(String(fteSalary), thousandsSeparator);
    const fteSalNum = parsedFteSal === null ? NaN : parsedFteSal;
    if (!Number.isFinite(fteSalNum) || fteSalNum < 0) {
      throw new Error("FTE salary must be a valid non-negative number.");
    }
    cleanFteSalary = round2(fteSalNum);
    cleanSalary = round2(cleanFteSalary * cleanFte);
  } else {
    const parsedSal = String(equivSalary ?? "") === "" || equivSalary === null || equivSalary === undefined
      ? 0
      : parseLocaleNumberInput(String(equivSalary), thousandsSeparator);
    const salaryNum = parsedSal === null ? NaN : parsedSal;
    if (!Number.isFinite(salaryNum) || salaryNum < 0) {
      throw new Error("Equivalent salary must be a valid non-negative number.");
    }
    cleanSalary = round2(salaryNum);
    cleanFteSalary = cleanFte > 0 ? round2(cleanSalary / cleanFte) : cleanSalary;
  }
  const cleanPensionOptIn = parsePensionOptInFlag(pensionOptIn, true);

  let startFormatted = "";
  if (String(startDate || "").trim() !== "") {
    if (parseBudgetDateToSerial(startDate) === null) {
      throw new Error("Start date must be a valid calendar date.");
    }
    startFormatted = formatBudgetDateDMmmYy(startDate);
  }

  let endFormatted = "";
  if (String(endDate || "").trim() !== "") {
    if (parseBudgetDateToSerial(endDate) === null) {
      throw new Error("End date must be a valid calendar date.");
    }
    endFormatted = formatBudgetDateDMmmYy(endDate);
  }

  const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(deliveryPct, 0)));
  const delPctNum = round2(delFrac * 100);

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx, paritySchema] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    checkBudgetSalaryParitySchemaStatus(supabase),
  ]);
  const salaryParitySchemaReady = Boolean(paritySchema?.schemaReady);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  for (const r of scopedSalaryRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
  }

  let targetRow = null;
  if (!fyCtx.isBeyondBridgeWindow) {
    for (let rn = 58; rn <= 112; rn++) {
      const ex = byRow.get(rn);
      if (!ex || (!String(ex.name || "").trim() && (Number(ex.equiv_salary) || 0) === 0)) {
        targetRow = rn;
        break;
      }
    }
  }
  const existing = targetRow !== null ? (byRow.get(targetRow) || null) : null;
  const r0 = targetRow !== null ? targetRow - 1 : 57;
  const overflowSalSortOrder =
    targetRow === null
      ? Math.max(
          113,
          ...scopedSalaryRows.map((r) => Number(r?.sort_order) || 0)
        ) + 1
      : targetRow;
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const monthlyValues = existing
    ? resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol)
    : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "budget_item",
    ymLookup: ymLookups.Budget,
  });

  const safeName = sanitizeFormulaInput(rawName);
  rawScalars._fteSalary = cleanFteSalary;
  rawScalars._fte = cleanFte;
  rawScalars._pensionOptIn = cleanPensionOptIn;
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, cleanSalary);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${delPctNum}%`);

  const colsToClear = perFyEnabled ? fyCtx.monthCols : MONTHLY_36_COLS;
  for (const mc of colsToClear) {
    const mk = String(mc);
    const fStr = customFormulas[mk];
    if (customFormulas[`fg:${mk}`] !== "" && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
      delete monthlyValues[mk];
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas || {},
      field_notes: existing?.field_notes || {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    section: "salary",
    sort_order: overflowSalSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    equiv_salary: cleanSalary,
    ...(salaryParitySchemaReady ? { fte_salary: cleanFteSalary, fte: cleanFte, pension_opt_in: cleanPensionOptIn } : {}),
    start_date: startFormatted,
    end_date: endFormatted,
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    monthly_values: monthlyValues,
    monthly_ym_values: mergePreservedOutOfWindowYmMap_(
      existing?.monthly_ym_values,
      convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
      ymLookups.Budget.ymToCol
    ),
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedSalId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedSalId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedSalId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "salary",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowSalSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employee Added",
    summary: `Added budget employee "${rawName}"`,
    details: { sheetRow: targetRow, userEmail },
  }).catch(() => {});

  return {
    success: true,
    sheetRow: targetRow,
    name: rawName,
    ...rebuilt,
  };
}

/**
 * Deletes an employee entry from Budget salary rows 58..112 and cleans up any linked salary increase rules.
 */
export async function deleteBudgetSalaryEmployee({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  sheetRow = null,
  budgetItemUuid = null,
  userEmail = "",
}) {
  const cleanUuid = String(budgetItemUuid || "").trim();
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (!cleanUuid && (!Number.isInteger(rn) || rn < 58 || rn > 112)) {
    throw new Error("Invalid employee entry selected for removal.");
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const scopedSalaryRows = filterBudgetRowsForFy_(existingRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  let target = null;
  if (cleanUuid) {
    target = existingRows.find((r) => r.id === cleanUuid && r.section === "salary") || null;
  }
  if (!target && Number.isInteger(rn) && rn >= 58 && rn <= 112) {
    const searchPool = perFyEnabled ? scopedSalaryRows : existingRows;
    target = searchPool.find((r) => Number(r.sheet_row_num) === rn && r.section === "salary") ||
      searchPool.find((r) => Number(r.sheet_row_num) === rn) ||
      null;
  }
  if (!target?.id) {
    throw new Error("Employee entry could not be found in budget.");
  }
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: String(target?.fy_start_ym || "").trim() || fyCtx.fyStartYm,
    touchesSalariesOrDividends: true,
  });
  const resolvedSheetRow = target.sheet_row_num != null ? Number(target.sheet_row_num) : rn;
  const targetFyYm = String(target.fy_start_ym || fyCtx.fyStartYm || "").trim();

  const deletedName = String(target.name || "").trim() || "Employee";
  const { error: delErr } = await supabase
    .from("pulse_budget_items")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("id", target.id);
  if (delErr) throw new Error(`Failed removing budget salary entry: ${delErr.message}`);

  // Clean up any salary increase rules and cached _salaryRuleCells targeting or excluding this employee
  const nbRow = perFyCtx?.nbRow || null;
  if (
    nbRow?.id &&
    (Array.isArray(nbRow.budget_rollups?.salaryIncreaseRules) ||
      (nbRow.budget_rollups?._salaryRuleCells && typeof nbRow.budget_rollups._salaryRuleCells === "object"))
  ) {
    const prevRules = Array.isArray(nbRow.budget_rollups.salaryIncreaseRules)
      ? nbRow.budget_rollups.salaryIncreaseRules
      : [];
    let rulesChanged = false;
    const nextRules = [];
    for (const r of prevRules) {
      if (!r || typeof r !== "object") continue;
      if (perFyEnabled && targetFyYm && String(r.fyStartYm || "").trim() !== targetFyYm) {
        nextRules.push(r);
        continue;
      }
      if (r.scope !== "all") {
        const matchId = Boolean(r.employeeId && r.employeeId === target.id);
        const matchRow = Number.isInteger(resolvedSheetRow) && Number(r.sheetRow) === resolvedSheetRow;
        if (matchId || matchRow) {
          rulesChanged = true;
          continue;
        }
        nextRules.push(r);
      } else {
        const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [];
        const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [];
        const nextExclIds = exclIds.filter((id) => id !== target.id);
        const nextExclRows = Number.isInteger(resolvedSheetRow)
          ? exclRows.filter((sr) => Number(sr) !== resolvedSheetRow)
          : exclRows;
        if (nextExclIds.length !== exclIds.length || nextExclRows.length !== exclRows.length) {
          rulesChanged = true;
          nextRules.push({ ...r, excludedEmployeeIds: nextExclIds, excludedSheetRows: nextExclRows });
        } else {
          nextRules.push(r);
        }
      }
    }
    const prunedCells = pruneBudgetSalaryRuleCells_(nbRow.budget_rollups, {
      monthCols: perFyEnabled ? fyCtx.monthCols : null,
      sheetRow: Number.isInteger(resolvedSheetRow) ? resolvedSheetRow : null,
    });
    if (rulesChanged || prunedCells.changed) {
      const nextRollups = {
        ...nbRow.budget_rollups,
        salaryIncreaseRules: nextRules,
        ...(prunedCells.changed
          ? {
              _salaryRuleCells: prunedCells.nextRuleCells,
              _prevSalaryRuleCells: prunedCells.nextPrevRuleCells,
            }
          : {}),
      };
      const { error: nbUpdErr } = await supabase
        .from("pulse_nb_to_find")
        .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
        .eq("id", nbRow.id)
        .eq("client_id", sbCtx.clientId);
      if (nbUpdErr) {
        throw new Error(`pulse_nb_to_find budget_rollups update failed: ${nbUpdErr.message}`);
      }
    }
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Employee Removed",
    summary: `Removed budget employee "${deletedName}"`,
    details: { budgetItemUuid: target.id, sheetRow: resolvedSheetRow, userEmail },
  }).catch(() => {});

  return {
    success: true,
    deletedName,
    ...rebuilt,
  };
}

/**
 * Adds a new contractor line into Budget rows 126..140.
 */
export async function addBudgetContractor({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  name = "",
  deliveryPct = "100%",
  userEmail = "",
}) {
  const rawName = stripSheetTextEscape(String(name || "").trim());
  if (!rawName) throw new Error("Contractor name is required.");
  if (rawName.length > 150) throw new Error("Contractor name must be 150 characters or fewer.");

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const txResult = await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx,
    fyStartYm: fyCtx.fyStartYm,
  });
  const scopedContractorRows = filterBudgetRowsForFy_(existingRows, {
    section: "contractor",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const byRow = new Map();
  const normTarget = normalizeBudgetCategoryName(rawName);
  for (const r of scopedContractorRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
    if (normalizeBudgetCategoryName(r.name) === normTarget) {
      throw new Error(`Contractor "${rawName}" already exists in the budget.`);
    }
  }

  const freeSlots = fyCtx.isBeyondBridgeWindow ? [] : findFreeBudgetSlots_(byRow, 126, 140, ymLookups);
  const chosenContrSlot = freeSlots[0] || null;
  const targetRow = chosenContrSlot ? chosenContrSlot.rowNum : null;
  const existing = chosenContrSlot ? chosenContrSlot.existing : null;
  const effContrRow = targetRow ?? 126;
  const overflowContrSortOrder =
    targetRow === null
      ? Math.max(
          144,
          ...scopedContractorRows.map((r) => Number(r?.sort_order) || 0)
        ) + 1
      : targetRow;

  const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(deliveryPct, 1)));
  const delPctNum = round2(delFrac * 100);
  const safeName = sanitizeFormulaInput(rawName);
  const rawScalars = {};
  const customFormulas = {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", effContrRow - 1, 0, safeName);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", effContrRow - 1, 4, `${delPctNum}%`);

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const patch = {
    ...(targetRow !== null ? buildClearedBudgetRowPatch_(targetRow, "contractor") : { monthly_values: {}, monthly_ym_values: {}, fy_totals: {}, cell_notes: {} }),
    sort_order: overflowContrSortOrder,
    sheet_row_num: targetRow,
    ...((perFyEnabled || fyCtx.isBeyondBridgeWindow) && fyCtx.fyStartYm ? { fy_start_ym: fyCtx.fyStartYm } : {}),
    name: stripSheetTextEscape(safeName),
    delivery_pct: delFrac,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let insertedContrId = existing?.id || null;
  if (existing?.id) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: [{ id: existing.id, patch }] });
  } else {
    insertedContrId = crypto.randomUUID();
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
      toInsert: [
        {
          id: insertedContrId,
          ...buildEmptyBudgetRowPayload(
            sbCtx,
            targetRow,
            "contractor",
            perFyEnabled || fyCtx.isBeyondBridgeWindow ? fyCtx.fyStartYm : null,
            overflowContrSortOrder
          ),
          ...patch,
        },
      ],
    });
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  return {
    sheetRow: targetRow,
    budgetItemUuid: insertedContrId,
    unpinned: targetRow === null,
    name: rawName,
    delPctNum,
  };
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Contractor Added",
    summary: `Added budget contractor "${rawName}" (${txResult.delPctNum}% delivery)`,
    details: { sheetRow: txResult.sheetRow, budgetItemUuid: txResult.budgetItemUuid, userEmail },
  }).catch(() => {});

  const { delPctNum: _delPctNum, ...publicResult } = txResult;
  return {
    success: true,
    ...publicResult,
    ...rebuilt,
  };
}

/**
 * Shared helper to clear either only the active FY's 12 monthly cells (preserving
 * other FYs when requested) or clear the entire Budget row in-place without shifting
 * sibling sheet_row_num coordinates (Google Sheet Bridge safety).
 */
async function clearBudgetSectionRow_({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  section = "expense",
  minRow = 149,
  maxRow = 251,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
  actionLabel = "Budget Expense Removed",
}) {
  const cleanUuid = String(budgetItemUuid || "").trim();
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (!cleanUuid && (!Number.isInteger(rn) || rn < minRow || rn > maxRow)) {
    const err = new Error(`Invalid ${section} row selected for deletion.`);
    err.statusCode = 400;
    throw err;
  }
  const cleanFyIdx = Number.isInteger(Number(fyIdx)) ? Number(fyIdx) : 0;
  if (cleanFyIdx < 0 || cleanFyIdx > 9) {
    const err = new Error("Invalid financial year index.");
    err.statusCode = 400;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanFyIdx, fyStartYm });
  const scopedSectionRows = filterBudgetRowsForFy_(existingRows, {
    section,
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  let target = null;
  if (cleanUuid) {
    target = existingRows.find((r) => r.id === cleanUuid && r.section === section) ||
      existingRows.find((r) => r.id === cleanUuid) ||
      null;
  }
  if (!target && Number.isInteger(rn) && rn >= minRow && rn <= maxRow) {
    const searchPool = perFyEnabled ? scopedSectionRows : existingRows;
    target = searchPool.find((r) => Number(r.sheet_row_num) === rn) || null;
  }
  const resolvedSheetRow = target?.sheet_row_num != null ? Number(target.sheet_row_num) : rn;
  const deletedName = String(target?.name || "").trim() || (section === "contractor" ? "Contractor" : "Expense");
  const startCol = fyCtx.isBeyondBridgeWindow ? null : fyCtx.startCol;
  const otherFyActive = perFyEnabled ? false : Boolean(target && hasOtherFyBudgetActivity_(target, cleanFyIdx, ymLookups));
  let clearedScope = perFyEnabled ? "fy" : "all";
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: cleanFyIdx,
    fyStartYm: String(target?.fy_start_ym || "").trim() || fyCtx.fyStartYm,
  });

  if (target?.id) {
    if (perFyEnabled) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", target.id);
      if (delErr) throw new Error(`Failed deleting budget ${section}: ${delErr.message}`);
    } else if (scope === "fy" && otherFyActive) {
      clearedScope = "fy";
      const monthlyValues = resolveSemanticMonthlyColMap_(
        target,
        "monthly_ym_values",
        "monthly_values",
        ymLookups.Budget.ymToCol
      );
      const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(target, {
        entityType: "budget_item",
        ymLookup: ymLookups.Budget,
      });
      const r0 = Number.isInteger(resolvedSheetRow) ? resolvedSheetRow - 1 : -1;
      if (!fyCtx.isBeyondBridgeWindow && startCol !== null) {
        for (let m = 0; m < 12; m++) {
          const cIdx = startCol + m;
          const cKey = String(cIdx);
          if (r0 >= 0) applyNormalizedCellWrite_(monthlyValues, customFormulas, cKey, "Budget", r0, cIdx, 0);
          delete monthlyValues[cKey];
          delete customFormulas[cKey];
          delete cellNotes[cKey];
        }
      }
      const nextMonthlyYm = { ...(target.monthly_ym_values || {}) };
      const nextFieldFormulas = { ...(target.field_formulas || {}) };
      const nextFieldNotes = { ...(target.field_notes || {}) };
      for (const ym of fyCtx.monthYms || []) {
        if (ym) {
          delete nextMonthlyYm[ym];
          delete nextFieldFormulas[`ym:${ym}`];
          delete nextFieldNotes[`ym:${ym}`];
        }
      }
      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: {
          custom_formulas: customFormulas,
          cell_notes: cellNotes,
          field_formulas: nextFieldFormulas,
          field_notes: nextFieldNotes,
        },
        tabName: "Budget",
        colToYm: ymLookups.Budget.colToYm,
      });
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toUpdate: [
          {
            id: target.id,
            patch: {
              monthly_values: monthlyValues,
              monthly_ym_values: nextMonthlyYm,
              custom_formulas: customFormulas,
              cell_notes: cellNotes,
              field_formulas: split.fieldFormulas,
              field_notes: split.fieldNotes,
            },
          },
        ],
      });
    } else if (!Number.isInteger(resolvedSheetRow)) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", target.id);
      if (delErr) throw new Error(`Failed deleting budget ${section}: ${delErr.message}`);
    } else {
      const patch = buildClearedBudgetRowPatch_(resolvedSheetRow, section);
      await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
        toUpdate: [{ id: target.id, patch }],
      });
    }
  }

await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: actionLabel,
    summary:
      clearedScope === "fy"
        ? `Cleared ${section} "${deletedName}" for FY${cleanFyIdx + 1}`
        : `Deleted budget ${section} "${deletedName}"`,
    details: { sheetRow: resolvedSheetRow, budgetItemUuid: target?.id || null, fyIdx: cleanFyIdx, scope: clearedScope, userEmail },
  }).catch(() => {});

  return {
    success: true,
    deletedName,
    sheetRow: resolvedSheetRow,
    clearedScope,
    otherFyActive,
    ...rebuilt,
  };
}

/**
 * Deletes an expense category row (Rows 149..251) or clears only its active FY values.
 */
export async function deleteBudgetExpenseCategory({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
}) {
  return clearBudgetSectionRow_({
    clientName,
    clientSheetId,
    masterSheetId,
    sheetRow,
    budgetItemUuid,
    section: "expense",
    minRow: 149,
    maxRow: 251,
    fyIdx,
    fyStartYm,
    scope,
    userEmail,
    actionLabel: "Budget Expense Deleted",
  });
}

/**
 * Deletes a contractor row (Rows 126..140, rejecting Row 142) or clears only its active FY values.
 */
export async function deleteBudgetContractor({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheetRow = null,
  budgetItemUuid = null,
  fyIdx = 0,
  fyStartYm = "",
  scope = "all",
  userEmail = "",
}) {
  const rn = sheetRow !== undefined && sheetRow !== null && sheetRow !== "" ? parseInt(sheetRow, 10) : null;
  if (rn === 142) {
    const err = new Error("Calculated target top-up rows cannot be deleted.");
    err.statusCode = 400;
    throw err;
  }
  return clearBudgetSectionRow_({
    clientName,
    clientSheetId,
    masterSheetId,
    sheetRow,
    budgetItemUuid,
    section: "contractor",
    minRow: 126,
    maxRow: 140,
    fyIdx,
    fyStartYm,
    scope,
    userEmail,
    actionLabel: "Budget Contractor Deleted",
  });
}

/**
 * Imports a parsed FY budget spreadsheet payload (Overview targets, Dividends, Contractors, Expenses).
 */
export async function importBudgetFySpreadsheet({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  mode = "overwrite",
  clearUnlisted = false,
  payload = {},
  canViewSalaries = false,
  userEmail = "",
}) {
  const cleanFyIdx = parseInt(String(fyIdx), 10);
  if (!Number.isInteger(cleanFyIdx) || cleanFyIdx < 0 || cleanFyIdx > 9) {
    const err = new Error("fyIdx must be between 0 and 9.");
    err.statusCode = 400;
    throw err;
  }

  const overwriteMode =
    mode === "fill_zeros_only"
      ? "fill_zeros_only"
      : mode === "replace"
        ? "replace"
        : "overwrite";
  const isStartFromScratch = overwriteMode === "replace";
  const inPayload = /** @type {Record<string, any>} */ (payload && typeof payload === "object" ? payload : {});
  const inContractors = Array.isArray(inPayload.contractors) ? inPayload.contractors : [];
  const inExpenses = Array.isArray(inPayload.expenses) ? inPayload.expenses : [];

  if (inContractors.length > 15 || inExpenses.length > 120) {
    const err = new Error("Import payload exceeds maximum allowed contractor (15) or expense (120) count.");
    err.statusCode = 400;
    throw err;
  }

  if (!canViewSalaries && Array.isArray(inPayload.dividendsMonths)) {
    const err = new Error("Forbidden: You do not have permission to modify dividend figures.");
    err.statusCode = 403;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanFyIdx, fyStartYm });
  assertBudgetFyEditableFromRollups({
    rollups: perFyCtx?.nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: cleanFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: Array.isArray(inPayload.dividendsMonths),
  });
  const scopedExistingRows = filterBudgetRowsForFy_(existingRows, {
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  });

  const startCol = fyCtx.startCol;
  const byRow = new Map();
  const contractorByNorm = new Map();
  const expenseByNorm = new Map();

  for (const r of scopedExistingRows) {
    const rn = Number(r.sheet_row_num);
    if (Number.isInteger(rn) && !byRow.has(rn)) byRow.set(rn, r);
    const norm = normalizeBudgetCategoryName(r.name);
    if (!norm) continue;
    if ((r.section === "contractor" || (rn >= 126 && rn <= 140)) && !contractorByNorm.has(norm)) {
      contractorByNorm.set(norm, r);
    } else if ((r.section === "expense" || (rn >= 149 && rn <= 251)) && !expenseByNorm.has(norm)) {
      expenseByNorm.set(norm, r);
    }
  }

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];
  const touchedRowNums = new Set();
  const summary = {
    overviewUpdated: 0,
    dividendsUpdated: 0,
    contractorsUpdated: 0,
    expensesUpdated: 0,
    clearedUnlisted: 0,
    removedExisting: 0,
  };

  const prepareRowWrite = ({
    targetRowNum,
    section,
    existing,
    reuseRowId = null,
    nameStr = null,
    delPctRaw = undefined,
    months12 = [],
  }) => {
    const r0 = targetRowNum - 1;
    const rawScalars =
      existing && existing.raw_scalars && typeof existing.raw_scalars === "object"
        ? { ...existing.raw_scalars }
        : {};
    const monthlyValues = existing
      ? resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol)
      : {};
    const { customFormulas, cellNotes } = existing
      ? hydrateEntityFormulasAndNotes_(existing, { entityType: "budget_item", ymLookup: ymLookups.Budget })
      : { customFormulas: {}, cellNotes: {} };

    let resolvedName = existing ? String(existing.name || "") : "";
    if (!existing || !resolvedName.trim()) {
      const cleanName = stripSheetTextEscape(String(nameStr || "").trim()).slice(0, 150);
      if (cleanName) {
        const safeName = sanitizeFormulaInput(cleanName);
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
        resolvedName = stripSheetTextEscape(safeName);
      }
    }

    let nextDelFrac = existing ? (existing.delivery_pct ?? (section === "contractor" ? 1 : 0)) : section === "contractor" ? 1 : 0;
    if (delPctRaw !== undefined && delPctRaw !== null && Number.isFinite(Number(delPctRaw))) {
      const frac = Math.max(0, Math.min(1, Number(delPctRaw) / 100));
      nextDelFrac = frac;
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(frac * 100)}%`);
    } else if (!existing && (section === "contractor" || section === "expense" || section === "dividend")) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, `${round2(nextDelFrac * 100)}%`);
    }

    for (let m = 0; m < 12; m++) {
      const cIdx = startCol + m;
      const curNum = parseNumericOrDefault_(monthlyValues[String(cIdx)], 0);
      if (existing && overwriteMode === "fill_zeros_only" && Math.abs(curNum) > 0.005) continue;
      const valNum = round2(parseNumericOrDefault_(months12[m], 0));
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, valNum);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing?.field_formulas || {},
        field_notes: existing?.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    const convertedYm = convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm);
    const targetFyTag = perFyEnabled && isPerFyBudgetSection(section, targetRowNum) ? fyCtx.fyStartYm : null;

    const patch = {
      ...(existing ? {} : buildClearedBudgetRowPatch_(targetRowNum, section)),
      section,
      sort_order: targetRowNum,
      sheet_row_num: targetRowNum,
      ...(targetFyTag ? { fy_start_ym: targetFyTag } : {}),
      name: resolvedName,
      delivery_pct: nextDelFrac,
      raw_scalars: rawScalars,
      monthly_values: monthlyValues,
      monthly_ym_values: existing
        ? mergePreservedOutOfWindowYmMap_(existing.monthly_ym_values, convertedYm, ymLookups.Budget.ymToCol)
        : convertedYm,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };

    touchedRowNums.add(targetRowNum);
    const targetUpdateId = existing?.id || reuseRowId || null;
    if (targetUpdateId) {
      toUpdate.push({ id: targetUpdateId, patch });
    } else {
      toInsert.push({ ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, section, targetFyTag), ...patch });
    }
  };

  const zeroRowActiveFyMonths_ = (r) => {
    if (!r?.id) return;
    const rn = Number(r.sheet_row_num);
    const monthlyValues = resolveSemanticMonthlyColMap_(
      r,
      "monthly_ym_values",
      "monthly_values",
      ymLookups.Budget.ymToCol
    );
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(r, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });
    const r0 = Number.isInteger(rn) ? rn - 1 : 148;
    for (let m = 0; m < 12; m++) {
      const cIdx = startCol + m;
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, 0);
    }
    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: r.field_formulas || {},
        field_notes: r.field_notes || {},
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    toUpdate.push({
      id: r.id,
      patch: {
        monthly_values: monthlyValues,
        monthly_ym_values: mergePreservedOutOfWindowYmMap_(
          r.monthly_ym_values,
          convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
          ymLookups.Budget.ymToCol
        ),
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      },
    });
  };

  const applyStartFromScratchSection_ = ({ section, incomingItems, allCandidateSlots, maxLabel }) => {
    const cleanItems = (incomingItems || [])
      .map((it) => ({
        ...it,
        cleanName: stripSheetTextEscape(String(it?.name || "").trim()),
      }))
      .filter((it) => Boolean(it.cleanName));
    if (cleanItems.length === 0) return;

    const sectionExistingRows = scopedExistingRows.filter((r) => {
      const rn = Number(r?.sheet_row_num);
      if (section === "contractor") return r?.section === "contractor" || (Number.isInteger(rn) && rn >= 126 && rn <= 140);
      return r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
    });

    if (perFyEnabled) {
      if (cleanItems.length > allCandidateSlots.length) {
        const err = new Error(`Not enough free ${maxLabel} remaining (maximum ${allCandidateSlots.length} ${maxLabel}).`);
        err.statusCode = 400;
        throw err;
      }
      for (const r of sectionExistingRows) {
        if (r?.id) {
          toDeleteIds.push(r.id);
          if (String(r.name || "").trim()) summary.removedExisting += 1;
        }
      }
      for (let i = 0; i < cleanItems.length; i++) {
        const item = cleanItems[i];
        prepareRowWrite({
          targetRowNum: allCandidateSlots[i],
          section,
          existing: null,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
        if (section === "contractor") summary.contractorsUpdated += 1;
        else summary.expensesUpdated += 1;
      }
      return;
    }

    const preservedRows = [];
    const replaceableByRow = new Map();
    const preservedByNorm = new Map();
    const reservedSlotNums = new Set();

    for (const r of sectionExistingRows) {
      const rn = Number(r?.sheet_row_num);
      if (hasOtherFyBudgetActivity_(r, cleanFyIdx, ymLookups)) {
        preservedRows.push(r);
        if (Number.isInteger(rn)) reservedSlotNums.add(rn);
        const norm = normalizeBudgetCategoryName(r.name);
        if (norm && !preservedByNorm.has(norm)) preservedByNorm.set(norm, r);
      } else if (Number.isInteger(rn) && !replaceableByRow.has(rn)) {
        replaceableByRow.set(rn, r);
      }
    }

    const freeSlotPool = allCandidateSlots
      .filter((rn) => !reservedSlotNums.has(rn))
      .map((rn) => ({ rowNum: rn, existing: replaceableByRow.get(rn) || null }));

    const preMatchedPreservedIds = new Set();
    let neededSlots = 0;
    for (const item of cleanItems) {
      const norm = normalizeBudgetCategoryName(item.cleanName);
      const preserved = norm ? preservedByNorm.get(norm) : null;
      if (preserved && preserved.id && !preMatchedPreservedIds.has(preserved.id)) {
        preMatchedPreservedIds.add(preserved.id);
      } else {
        neededSlots += 1;
      }
    }
    if (neededSlots > freeSlotPool.length) {
      const err = new Error(`Not enough free ${maxLabel} remaining (maximum ${allCandidateSlots.length} ${maxLabel}).`);
      err.statusCode = 400;
      throw err;
    }

    const matchedPreservedIds = new Set();
    let slotIdx = 0;
    for (const item of cleanItems) {
      const norm = normalizeBudgetCategoryName(item.cleanName);
      const preserved = norm ? preservedByNorm.get(norm) : null;
      if (preserved && preserved.id && !matchedPreservedIds.has(preserved.id)) {
        matchedPreservedIds.add(preserved.id);
        const preservedRn = preserved.sheet_row_num != null ? Number(preserved.sheet_row_num) : allCandidateSlots[0];
        prepareRowWrite({
          targetRowNum: preservedRn,
          section,
          existing: preserved,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
      } else {
        const slot = freeSlotPool[slotIdx++];
        if (slot.existing?.id && String(slot.existing.name || "").trim()) {
          summary.removedExisting += 1;
        }
        prepareRowWrite({
          targetRowNum: slot.rowNum,
          section,
          existing: null,
          reuseRowId: slot.existing?.id || null,
          nameStr: item.cleanName,
          delPctRaw: item?.deliveryPct,
          months12: Array.isArray(item?.months) ? item.months : [],
        });
      }
      if (section === "contractor") summary.contractorsUpdated += 1;
      else summary.expensesUpdated += 1;
    }

    for (const slot of freeSlotPool.slice(slotIdx)) {
      if (!slot.existing?.id) continue;
      const hadName = Boolean(String(slot.existing.name || "").trim());
      if (hadName || hasResidualBudgetRowData_(slot.existing, ymLookups)) {
        toUpdate.push({ id: slot.existing.id, patch: buildClearedBudgetRowPatch_(slot.rowNum, section) });
        if (hadName) summary.removedExisting += 1;
      }
    }

    for (const r of preservedRows) {
      if (!r?.id || matchedPreservedIds.has(r.id)) continue;
      zeroRowActiveFyMonths_(r);
      summary.clearedUnlisted += 1;
    }
  };

  if (Array.isArray(inPayload.overviewRevenueMonths)) {
    prepareRowWrite({
      targetRowNum: 5,
      section: "revenue",
      existing: byRow.get(5) || null,
      nameStr: byRow.get(5)?.name || "Revenue",
      months12: inPayload.overviewRevenueMonths,
    });
    if (isStartFromScratch) {
      for (const rn of [6, 7]) {
        const extraRevRow = byRow.get(rn);
        if (extraRevRow?.id) zeroRowActiveFyMonths_(extraRevRow);
      }
    }
    summary.overviewUpdated += 1;
  }

  if (Array.isArray(inPayload.overviewDirectCostsMonths)) {
    prepareRowWrite({
      targetRowNum: 13,
      section: "direct_cost",
      existing: byRow.get(13) || null,
      nameStr: byRow.get(13)?.name || "Direct costs",
      months12: inPayload.overviewDirectCostsMonths,
    });
    if (isStartFromScratch) {
      for (const rn of [14, 15]) {
        const extraDcRow = byRow.get(rn);
        if (extraDcRow?.id) zeroRowActiveFyMonths_(extraDcRow);
      }
    }
    summary.overviewUpdated += 1;
  }

  if (canViewSalaries && Array.isArray(inPayload.dividendsMonths)) {
    prepareRowWrite({
      targetRowNum: 119,
      section: "dividend",
      existing: byRow.get(119) || null,
      nameStr: byRow.get(119)?.name || "Div in lieu of salary",
      delPctRaw: inPayload.dividendsDeliveryPct,
      months12: inPayload.dividendsMonths,
    });
    summary.dividendsUpdated += 1;
  }

  if (isStartFromScratch) {
    applyStartFromScratchSection_({
      section: "contractor",
      incomingItems: inContractors,
      allCandidateSlots: Array.from({ length: 15 }, (_, i) => 126 + i),
      maxLabel: "contractors",
    });
    applyStartFromScratchSection_({
      section: "expense",
      incomingItems: inExpenses,
      allCandidateSlots: [...Array.from({ length: 102 }, (_, i) => 150 + i), 149],
      maxLabel: "expense categories",
    });
  } else {
    const freeContractorSlots = findFreeBudgetSlots_(byRow, 126, 140, ymLookups);
    let conSlotIdx = 0;
    for (const item of inContractors) {
      const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
      if (!cleanName) continue;
      const matched = contractorByNorm.get(normalizeBudgetCategoryName(cleanName)) || null;
      let targetRowNum = matched?.sheet_row_num != null ? Number(matched.sheet_row_num) : null;
      let targetExisting = matched;
      if (!targetExisting) {
        if (conSlotIdx >= freeContractorSlots.length) {
          const err = new Error("Not enough free contractor slots remaining (maximum 15 contractors).");
          err.statusCode = 400;
          throw err;
        }
        const slot = freeContractorSlots[conSlotIdx++];
        targetRowNum = slot.rowNum;
        targetExisting = slot.existing;
      }
      prepareRowWrite({
        targetRowNum,
        section: "contractor",
        existing: targetExisting,
        nameStr: cleanName,
        delPctRaw: item?.deliveryPct,
        months12: Array.isArray(item?.months) ? item.months : [],
      });
      summary.contractorsUpdated += 1;
    }

    const freeExpenseSlots = findFreeBudgetSlots_(byRow, 150, 251, ymLookups, [149]);
    let expSlotIdx = 0;
    for (const item of inExpenses) {
      const cleanName = stripSheetTextEscape(String(item?.name || "").trim());
      if (!cleanName) continue;
      const matched = expenseByNorm.get(normalizeBudgetCategoryName(cleanName)) || null;
      let targetRowNum = matched?.sheet_row_num != null ? Number(matched.sheet_row_num) : null;
      let targetExisting = matched;
      if (!targetExisting) {
        if (expSlotIdx < freeExpenseSlots.length) {
          const slot = freeExpenseSlots[expSlotIdx++];
          targetRowNum = slot.rowNum;
          targetExisting = slot.existing;
        } else {
          targetRowNum = null;
          targetExisting = null;
        }
      }
      prepareRowWrite({
        targetRowNum,
        section: "expense",
        existing: targetExisting,
        nameStr: cleanName,
        delPctRaw: item?.deliveryPct,
        months12: Array.isArray(item?.months) ? item.months : [],
      });
      summary.expensesUpdated += 1;
    }

    if (clearUnlisted && overwriteMode === "overwrite") {
      for (const r of scopedExistingRows) {
        const rn = Number(r.sheet_row_num);
        const isCon = r.section === "contractor" || (rn >= 126 && rn <= 140);
        const isExp = r.section === "expense" || (rn >= 149 && rn <= 251);
        if ((!isCon && !isExp) || !r.id || touchedRowNums.has(rn)) continue;
        if (!String(r.name || "").trim()) continue;
        zeroRowActiveFyMonths_(r);
        summary.clearedUnlisted += 1;
      }
    }
  }

  for (let i = 0; i < toDeleteIds.length; i += 100) {
    const slice = toDeleteIds.slice(i, i + 100);
    const { error: delErr } = await supabase
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", slice);
    if (delErr) throw new Error(`Failed clearing existing Budget rows before import: ${delErr.message}`);
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toInsert, toUpdate });
await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Spreadsheet Imported",
    summary: `Imported budget spreadsheet into ${resolveBudgetFyLabel_(cleanFyIdx, { fyStartYm: String(rebuilt?.fyStartYms?.[cleanFyIdx] || "").trim() })} (${summary.expensesUpdated} expense, ${summary.contractorsUpdated} contractor)`,
    details: { fyIdx: cleanFyIdx, mode: overwriteMode, clearUnlisted, ...summary, userEmail },
  }).catch(() => {});

  return {
    success: true,
    importSummary: summary,
    ...rebuilt,
  };
}

function resolveBudgetFyLabel_(fyIdx, { budHdrRow = null, cal = null, fyStartYm = "" } = {}) {
  const totalCol = fyIdx === 0 ? 19 : fyIdx === 1 ? 34 : 49;
  const rawHdr = budHdrRow ? formatCleanFyLabel(budHdrRow[String(totalCol)] || "", "") : "";
  if (rawHdr && !/^total$/i.test(rawHdr) && !/^fy[1-3]$/i.test(rawHdr)) {
    return rawHdr;
  }
  const cleanYm = String(fyStartYm || "").trim();
  if (/^\d{4}-\d{2}$/.test(cleanYm)) {
    const [y, m] = cleanYm.split("-").map(Number);
    if (Number.isInteger(y) && Number.isInteger(m) && m >= 1 && m <= 12) {
      const endDt = new Date(Date.UTC(y, m - 1 + 11, 1));
      return `FY${String(endDt.getUTCFullYear()).slice(-2)}`;
    }
  }
  const endYr = cal?.months?.[fyIdx * 12 + 11]?.year ?? null;
  if (endYr) return `FY${String(endYr).slice(-2)}`;
  return rawHdr || `FY${fyIdx + 1}`;
}

async function loadBudgetSectionCopySnapshot_({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
} = {}) {
  const cleanSection = String(section || "").trim().toLowerCase();
  if (!["salary", "contractor", "expense"].includes(cleanSection)) {
    const err = new Error("Section must be salary, contractor, or expense.");
    err.statusCode = 400;
    throw err;
  }

  const cleanTargetFyIdx = parseInt(String(targetFyIdx), 10);
  if (!Number.isInteger(cleanTargetFyIdx) || cleanTargetFyIdx < 0 || cleanTargetFyIdx > 9) {
    const err = new Error("targetFyIdx must be between 0 and 9.");
    err.statusCode = 400;
    throw err;
  }

  const rawSource =
    sourceFyIdx === null || sourceFyIdx === undefined || sourceFyIdx === ""
      ? cleanTargetFyIdx - 1
      : parseInt(sourceFyIdx, 10);
  if (!Number.isInteger(rawSource) || rawSource < 0 || rawSource > 9 || rawSource === cleanTargetFyIdx) {
    const err = new Error("sourceFyIdx must be a different valid financial year (0 to 9).");
    err.statusCode = 400;
    throw err;
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();

  const [existingRows, ymLookups, tki, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);

  const nbRow = perFyCtx?.nbRow || null;
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, nbRow?.budget_rollups || null);
  const tgtCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: cleanTargetFyIdx });
  const srcCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: rawSource });
  const fyStartYms = tgtCtx.fyStartYms.length >= srcCtx.fyStartYms.length ? tgtCtx.fyStartYms : srcCtx.fyStartYms;
  const fy0StartYm = fyStartYms[0] || "";
  const sourceFyStartYm = srcCtx.fyStartYm || "";
  const targetFyStartYm = tgtCtx.fyStartYm || "";
  if (!sourceFyStartYm || !targetFyStartYm) {
    const err = new Error("Financial year calendar is not configured for this client.");
    err.statusCode = 400;
    throw err;
  }

  const cal =
    tki?.bridgeFyCalendar ||
    tki?.fyCalendar ||
    (tki?.fy_start_date ? computeFyCalendar(tki.sheet_fy_start_date || tki.fy_start_date, { fyCount: 3 }) : null);
  const budHdrRow = nbRow?.budget_rollups?.rows?.["0"] || {};
  const sourceFyLabel = resolveBudgetFyLabel_(rawSource, { budHdrRow, cal, fyStartYm: sourceFyStartYm });
  const targetFyLabel = resolveBudgetFyLabel_(cleanTargetFyIdx, { budHdrRow, cal, fyStartYm: targetFyStartYm });

  const sectionNoun =
    cleanSection === "salary"
      ? "employees"
      : cleanSection === "contractor"
        ? "contractors"
        : "expense categories";

  const srcStartCol = srcCtx.startCol;
  const tgtStartCol = tgtCtx.startCol;

  // Compute virtual lazy-migrated view in memory first before making any DB mutations
  const lazyMigrationUpdates = [];
  const effectiveRows = (existingRows || []).map((r) => {
    const rn = Number(r?.sheet_row_num);
    if (!perFyEnabled && fy0StartYm && isPerFyBudgetSection(r?.section, Number.isInteger(rn) ? rn : null) && !String(r?.fy_start_ym || "").trim()) {
      if (r?.id) lazyMigrationUpdates.push({ id: r.id, patch: { fy_start_ym: fy0StartYm } });
      return { ...r, fy_start_ym: fy0StartYm };
    }
    return r;
  });

  const prevRollups = nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : { rowCount: 260, rows: {} };
  const rawPrevRules = Array.isArray(prevRollups.salaryIncreaseRules) ? prevRollups.salaryIncreaseRules : [];
  const migratedRules = rawPrevRules.map((r) => {
    if (!r || typeof r !== "object") return r;
    if (!perFyEnabled && fy0StartYm && !String(r.fyStartYm || "").trim()) {
      return { ...r, fyStartYm: fy0StartYm };
    }
    return r;
  });

  const isInSection = (r) => {
    const rn = Number(r?.sheet_row_num);
    if (cleanSection === "salary") return r?.section === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
    if (cleanSection === "contractor") return r?.section === "contractor" || (Number.isInteger(rn) && rn >= 126 && rn <= 140);
    return r?.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
  };

  const hasSectionItemContent = (r, checkStartCol = srcStartCol) => {
    if (String(r?.name || "").trim() !== "") return true;
    if (cleanSection === "salary") return Number(r?.equiv_salary) > 0;
    const mv = resolveSemanticMonthlyColMap_(r, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    for (let m = 0; m < 12; m++) {
      if (Math.abs(parseNumericOrDefault_(mv[String(checkStartCol + m)], 0)) > 0.005) return true;
    }
    return false;
  };

  const allSourceRows = effectiveRows
    .filter(
      (r) =>
        isInSection(r) &&
        !isSystemBudgetCommissionExpenseItem(r) &&
        String(r?.fy_start_ym || "").trim() === sourceFyStartYm &&
        hasSectionItemContent(r, srcStartCol)
    )
    .sort((a, b) => (Number(a?.sheet_row_num) || Number(a?.sort_order) || 999) - (Number(b?.sheet_row_num) || Number(b?.sort_order) || 999));

  const targetFyStartSerial =
    cal?.months?.[cleanTargetFyIdx * 12]?.startSerial ?? parseBudgetDateToSerial(`${targetFyStartYm}-01`);
  const targetFyStartDate = targetFyStartSerial !== null ? formatBudgetDateDMmmYy(targetFyStartSerial) : "";
  const isRowHistoricalLeaver = (r) => {
    if (cleanSection !== "salary" || targetFyStartSerial === null) return false;
    const endStr = String(r?.end_date || "").trim();
    if (!endStr) return false;
    const endSerial = parseBudgetDateToSerial(endStr);
    if (endSerial === null) return false;
    return endSerial < targetFyStartSerial;
  };

  const targetExistingRows = effectiveRows.filter(
    (r) => isInSection(r) && !isSystemBudgetCommissionExpenseItem(r) && String(r?.fy_start_ym || "").trim() === targetFyStartYm
  );
  const targetExistingWithContentCount = targetExistingRows.filter((r) =>
    hasSectionItemContent(r, tgtStartCol)
  ).length;
  const targetExistingNormsSet = new Set(
    targetExistingRows.map((r) => normalizeBudgetCategoryName(r?.name)).filter(Boolean)
  );
  const allCandidateSlots =
    cleanSection === "salary"
      ? Array.from({ length: 55 }, (_, i) => 58 + i)
      : cleanSection === "contractor"
        ? Array.from({ length: 15 }, (_, i) => 126 + i)
        : [...Array.from({ length: 102 }, (_, i) => 150 + i), 149];
  const targetRowsIncludingSystem = effectiveRows.filter(
    (r) => isInSection(r) && String(r?.fy_start_ym || "").trim() === targetFyStartYm
  );
  const occupiedTargetSlots = new Set(
    targetRowsIncludingSystem.map((r) => Number(r?.sheet_row_num)).filter(Number.isInteger)
  );
  const normTargetCommByFy = normalizeBudgetCommissionsByFy(prevRollups?.commissionsAssumptionsByFy);
  const targetFyHasBudgetCommissions = Boolean(
    cleanSection === "expense" && normTargetCommByFy[targetFyStartYm]?.enabled
  );
  const usedTargetSlotCount = allCandidateSlots.filter((rn) => occupiedTargetSlots.has(rn)).length;
  const targetExistingRuleCount =
    cleanSection === "salary"
      ? filterSalaryIncreaseRulesForFy(migratedRules, targetFyStartYm, true).length
      : 0;

  const availableSourceFys = [0, 1, 2]
    .filter((idx) => idx !== cleanTargetFyIdx)
    .map((idx) => {
      const fyYm = fyStartYms[idx] || "";
      const fySrcStartCol = idx === 0 ? 6 : idx === 1 ? 21 : 36;
      const itemCount = fyYm
        ? effectiveRows.filter(
            (r) => isInSection(r) && String(r?.fy_start_ym || "").trim() === fyYm && hasSectionItemContent(r, fySrcStartCol)
          ).length
        : 0;
      const ruleCount =
        cleanSection === "salary" && fyYm
          ? filterSalaryIncreaseRulesForFy(migratedRules, fyYm, true).length
          : 0;
      return {
        fyIdx: idx,
        fyStartYm: fyYm,
        label: resolveBudgetFyLabel_(idx, { budHdrRow, cal, fyStartYm: fyYm }),
        itemCount,
        ruleCount,
      };
    });

  // Build opaque preview items & rule matchers without exposing sheet coordinates
  const keyById = new Map();
  const keyByRow = new Map();
  const keysByNormName = new Map();
  const empNameByKey = new Map();
  const previewSourceItems = allSourceRows.map((r, idx) => {
    const sourceKey = r?.id ? String(r.id) : `src_${idx}`;
    const rawName = stripSheetTextEscape(String(r?.name || "").trim());
    const normName = normalizeBudgetCategoryName(rawName);
    if (r?.id) keyById.set(String(r.id), sourceKey);
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn)) keyByRow.set(rn, sourceKey);
    if (normName) {
      if (!keysByNormName.has(normName)) keysByNormName.set(normName, []);
      keysByNormName.get(normName).push(sourceKey);
    }
    empNameByKey.set(sourceKey, rawName);

    const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(r?.delivery_pct, cleanSection === "contractor" ? 1 : 0)));
    const deliveryPct = round2(delFrac * 100);
    const existsInTarget = Boolean(normName && targetExistingNormsSet.has(normName));

    if (cleanSection === "salary") {
      return {
        sourceKey,
        name: rawName,
        normName,
        equivSalary: round2(Number(r?.equiv_salary) || 0),
        startDate: r?.start_date ? formatBudgetDateDMmmYy(r.start_date) : "",
        endDate: r?.end_date ? formatBudgetDateDMmmYy(r.end_date) : "",
        deliveryPct,
        isHistoricalLeaver: isRowHistoricalLeaver(r),
        existsInTarget,
        annualTotal: 0,
        nonZeroMonthCount: 0,
      };
    }

    const srcMonthly = resolveSemanticMonthlyColMap_(r, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    let annualTotal = 0;
    let nonZeroMonthCount = 0;
    for (let m = 0; m < 12; m++) {
      const val = round2(parseNumericOrDefault_(srcMonthly[String(srcStartCol + m)], 0));
      if (Math.abs(val) > 0.005) {
        annualTotal = round2(annualTotal + val);
        nonZeroMonthCount++;
      }
    }
    return {
      sourceKey,
      name: rawName,
      normName,
      equivSalary: 0,
      startDate: "",
      endDate: "",
      deliveryPct,
      isHistoricalLeaver: false,
      existsInTarget,
      isCommissionLikeCategory: cleanSection === "expense" && isExternalCommissionExpenseCategoryName(rawName),
      annualTotal,
      nonZeroMonthCount,
    };
  });

  const previewSourceRules = [];
  if (cleanSection === "salary") {
    const yearDelta = cleanTargetFyIdx - rawSource;
    const sourceRules = filterSalaryIncreaseRulesForFy(migratedRules, sourceFyStartYm, true);
    for (const sr of sourceRules) {
      if (!sr || typeof sr !== "object") continue;
      const shiftedEffectiveDate = shiftBudgetDateByYears(sr.effectiveDate || "", yearDelta);
      if (sr.scope !== "all") {
        const idMatchKey = sr.employeeId ? keyById.get(String(sr.employeeId)) || "" : "";
        const rowMatchKey = Number.isInteger(Number(sr.sheetRow)) ? keyByRow.get(Number(sr.sheetRow)) || "" : "";
        const normEmpName = normalizeBudgetCategoryName(sr.employeeName);
        const nameMatchKeys = normEmpName ? [...(keysByNormName.get(normEmpName) || [])] : [];
        previewSourceRules.push({
          id: String(sr.id || ""),
          scope: "employee",
          label: String(sr.label || "").trim(),
          adjustmentType: sr.adjustmentType || "pct",
          value: Number(sr.value) || 0,
          effectiveDate: String(sr.effectiveDate || "").trim(),
          shiftedEffectiveDate,
          enabled: sr.enabled !== false,
          employeeName: String(sr.employeeName || "").trim(),
          idMatchKey,
          rowMatchKey,
          nameMatchKeys,
          excludedMatchers: [],
        });
      } else {
        const excludedMatchers = [];
        for (const eid of Array.isArray(sr.excludedEmployeeIds) ? sr.excludedEmployeeIds : []) {
          const mk = keyById.get(String(eid)) || "";
          excludedMatchers.push({
            idMatchKey: mk,
            rowMatchKey: "",
            nameMatchKeys: [],
            name: empNameByKey.get(mk) || "",
          });
        }
        for (const er of Array.isArray(sr.excludedSheetRows) ? sr.excludedSheetRows : []) {
          const mk = keyByRow.get(Number(er)) || "";
          excludedMatchers.push({
            idMatchKey: "",
            rowMatchKey: mk,
            nameMatchKeys: [],
            name: empNameByKey.get(mk) || "",
          });
        }
        for (const en of Array.isArray(sr.excludedEmployeeNames) ? sr.excludedEmployeeNames : []) {
          const normEx = normalizeBudgetCategoryName(en);
          excludedMatchers.push({
            idMatchKey: "",
            rowMatchKey: "",
            nameMatchKeys: normEx ? [...(keysByNormName.get(normEx) || [])] : [],
            name: String(en || "").trim(),
          });
        }
        previewSourceRules.push({
          id: String(sr.id || ""),
          scope: "all",
          label: String(sr.label || "").trim(),
          adjustmentType: sr.adjustmentType || "pct",
          value: Number(sr.value) || 0,
          effectiveDate: String(sr.effectiveDate || "").trim(),
          shiftedEffectiveDate,
          enabled: sr.enabled !== false,
          employeeName: "",
          idMatchKey: "",
          rowMatchKey: "",
          nameMatchKeys: [],
          excludedMatchers,
        });
      }
    }
  }

  return {
    sbCtx,
    cleanClientId,
    cleanMasterId,
    supabase,
    cleanSection,
    cleanTargetFyIdx,
    rawSource,
    nbRow,
    perFyEnabled,
    ymLookups,
    fy0StartYm,
    sourceFyStartYm,
    targetFyStartYm,
    sourceFyLabel,
    targetFyLabel,
    srcCtx, tgtCtx, systemTargetSlots: targetRowsIncludingSystem.filter((r) => isSystemBudgetCommissionExpenseItem(r)).map((r) => Number(r?.sheet_row_num)).filter(Number.isInteger),
    targetFyStartDate,
    sectionNoun,
    srcStartCol,
    tgtStartCol,
    lazyMigrationUpdates,
    prevRollups,
    migratedRules,
    allSourceRows,
    isRowHistoricalLeaver,
    targetExistingRows,
    targetExistingWithContentCount,
    targetExistingNormsSet,
    allCandidateSlots,
    usedTargetSlotCount,
    targetExistingRuleCount,
    targetFyHasBudgetCommissions,
    availableSourceFys,
    previewSourceItems,
    previewSourceRules,
  };
}

/**
 * Read-only preview of copying employees, contractors, or other expenses from a source FY
 * into a target FY. Computes lazy migration purely in memory with zero database writes.
 */
export async function previewCopyBudgetSectionFromPrevFy({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
} = {}) {
  const snap = await loadBudgetSectionCopySnapshot_({
    clientName,
    clientSheetId,
    masterSheetId,
    section,
    targetFyIdx,
    sourceFyIdx,
  });

  return {
    success: true,
    section: snap.cleanSection,
    sourceFyIdx: snap.rawSource,
    targetFyIdx: snap.cleanTargetFyIdx,
    sourceFyStartYm: snap.sourceFyStartYm,
    targetFyStartYm: snap.targetFyStartYm,
    targetFyHasBudgetCommissions: snap.targetFyHasBudgetCommissions,
    sourceFyLabel: snap.sourceFyLabel,
    targetFyLabel: snap.targetFyLabel,
    targetFyStartDate: snap.targetFyStartDate,
    perFyListsEnabled: snap.perFyEnabled,
    slotCapacity: snap.allCandidateSlots.length,
    usedTargetSlotCount: snap.usedTargetSlotCount,
    targetExistingCount: snap.targetExistingWithContentCount,
    targetExistingRuleCount: snap.targetExistingRuleCount,
    targetExistingNorms: [...snap.targetExistingNormsSet],
    availableSourceFys: snap.availableSourceFys,
    sourceItems: snap.previewSourceItems,
    sourceRules: snap.previewSourceRules,
  };
}

/**
 * Copies employees, contractors, or other expenses from a source FY (typically the previous FY)
 * into a target FY under the independent per-FY model. Lazily tags any untagged legacy items
 * with FY1 if `perFyListsEnabled` is not yet enabled, without mutating DB if the source FY is empty.
 */
export async function copyBudgetSectionFromPrevFy({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  section = "",
  targetFyIdx = 1,
  sourceFyIdx = null,
  copySalaryIncreaseRules = false,
  copyTemporaryAdjustments = false,
  copyPlannedBonuses = false,
  copyNonOperating = false,
  includeMonthlyAmounts = true,
  excludeHistoricalLeavers = true,
  replaceExisting = true,
  userEmail = "",
}) {
  if (String(section || "").trim().toLowerCase() === "non_operating") {
    const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
      clientName,
      clientSheetId,
      masterSheetId,
    });
    const supabase = getSupabaseAdmin();
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    const tgtCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: targetFyIdx });
    const srcIdxResolved =
      sourceFyIdx !== null && sourceFyIdx !== undefined && sourceFyIdx !== ""
        ? parseInt(sourceFyIdx, 10)
        : Math.max(0, tgtCtx.cleanFyIdx - 1);
    const srcCtx = resolveBudgetFyContext_(ymLookups, { fyIdx: srcIdxResolved });
    if (!ISO_YM_RE.test(tgtCtx.fyStartYm) || !ISO_YM_RE.test(srcCtx.fyStartYm)) {
      const err = new Error("Valid source and target financial years are required.");
      err.statusCode = 400;
      throw err;
    }
    const { nbRow } = await loadBudgetPerFyContext_(supabase, sbCtx, []);
    assertBudgetFyEditableFromRollups({
      rollups: nbRow?.budget_rollups || null,
      ymLookups,
      fyIdx: tgtCtx.cleanFyIdx,
      fyStartYm: tgtCtx.fyStartYm,
    });
    const allNonOp = normalizeBudgetNonOperatingByFy(nbRow?.budget_rollups?.nonOperatingByFy);
    const srcNonOp = allNonOp[srcCtx.fyStartYm];
    if (!srcNonOp) {
      const err = new Error(`No non-operating items found in ${srcCtx.fyStartYm} to copy.`);
      err.statusCode = 400;
      throw err;
    }
    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const existing = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
      return {
        ...prev,
        nonOperatingByFy: {
          ...existing,
          [tgtCtx.fyStartYm]: {
            ...srcNonOp,
            nonOpIncomeMonths: [...(srcNonOp.nonOpIncomeMonths || new Array(12).fill(0))],
            nonOpExpenseMonths: [...(srcNonOp.nonOpExpenseMonths || new Array(12).fill(0))],
          },
        },
      };
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
    logPmaActivity(null, {
      clientName: sbCtx.clientName,
      category: "BUDGET",
      action: "Budget Non-Operating Items Copied",
      summary: `Copied non-operating items from ${srcCtx.fyStartYm} to ${tgtCtx.fyStartYm}`,
      details: { sourceFyStartYm: srcCtx.fyStartYm, targetFyStartYm: tgtCtx.fyStartYm, userEmail },
    }).catch(() => {});
    return { success: true, section: "non_operating", ...rebuilt };
  }

  const snap = await loadBudgetSectionCopySnapshot_({
    clientName,
    clientSheetId,
    masterSheetId,
    section,
    targetFyIdx,
    sourceFyIdx,
  });

  const {
    sbCtx,
    cleanClientId,
    cleanMasterId,
    supabase,
    cleanSection,
    cleanTargetFyIdx,
    rawSource,
    nbRow,
    ymLookups,
    sourceFyStartYm,
    targetFyStartYm,
    sourceFyLabel,
    targetFyLabel,
    sectionNoun,
    srcStartCol, tgtStartCol, srcCtx, tgtCtx, systemTargetSlots = [],
    lazyMigrationUpdates, prevRollups, migratedRules,
    allSourceRows,
    isRowHistoricalLeaver,
    targetExistingRows,
    allCandidateSlots,
  } = snap;
  const txResult = await withDeferredClientCommit(sbCtx, async () => {
  assertBudgetFyEditableFromRollups({
    rollups: prevRollups,
    ymLookups,
    fyIdx: cleanTargetFyIdx,
    fyStartYm: targetFyStartYm,
    touchesSalariesOrDividends: cleanSection === "salary",
  });

  let sourceItems = allSourceRows;
  if (cleanSection === "salary" && excludeHistoricalLeavers) {
    sourceItems = sourceItems.filter((r) => !isRowHistoricalLeaver(r));
  }

  if (sourceItems.length === 0) {
    const err = new Error(`No ${sectionNoun} found in ${sourceFyLabel} to copy.`);
    err.statusCode = 400;
    throw err;
  }

  const existingTargetNorms = new Set(
    replaceExisting
      ? []
      : targetExistingRows.map((r) => normalizeBudgetCategoryName(r?.name)).filter(Boolean)
  );
  const usedTargetSlots = new Set(replaceExisting ? systemTargetSlots : [...systemTargetSlots, ...targetExistingRows.map((r) => Number(r?.sheet_row_num)).filter(Number.isInteger)]);
  const freeTargetSlots = allCandidateSlots.filter((rn) => !usedTargetSlots.has(rn));

  const itemsToClone = [];
  for (const src of sourceItems) {
    const norm = normalizeBudgetCategoryName(src?.name);
    if (!replaceExisting && norm && existingTargetNorms.has(norm)) continue;
    itemsToClone.push(src);
    if (norm) existingTargetNorms.add(norm);
  }

  const { schemaReady: copyParitySchemaReady } = await checkBudgetSalaryParitySchemaStatus(supabase);
  const toInsert = [];
  const oldIdToNew = new Map();
  const oldRowToNew = new Map();
  const normNameToNew = new Map();

  for (let i = 0; i < itemsToClone.length; i++) {
    const src = itemsToClone[i];
    const targetRowNum = i < freeTargetSlots.length ? freeTargetSlots[i] : null;
    const targetSortOrder = targetRowNum !== null ? targetRowNum : 1000 + i;
    const newId = crypto.randomUUID();
    const r0 = targetRowNum !== null ? targetRowNum - 1 : 0;
    const rawName = stripSheetTextEscape(String(src?.name || "").trim());
    const safeName = sanitizeFormulaInput(rawName);
    const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(src?.delivery_pct, cleanSection === "contractor" ? 1 : 0)));
    const delPctStr = `${round2(delFrac * 100)}%`;

    const rawScalars = {};
    const customFormulas = {};
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, safeName);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, delPctStr);

    if (cleanSection === "salary") {
      const srcFields = resolveBudgetSalaryFields(src);
      const equivSalary = round2(srcFields.equivSalary);
      const fteSalary = round2(srcFields.fteSalary);
      const fte = srcFields.fte;
      const pensionOptIn = srcFields.hasPension;
      rawScalars._fteSalary = fteSalary;
      rawScalars._fte = fte;
      rawScalars._pensionOptIn = pensionOptIn;
      const startFormatted = src?.start_date ? formatBudgetDateDMmmYy(src.start_date) : "";
      const endFormatted = src?.end_date ? formatBudgetDateDMmmYy(src.end_date) : "";
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, equivSalary);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);

      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, "salary", targetFyStartYm, targetSortOrder),
        id: newId,
        fy_start_ym: targetFyStartYm,
        name: rawName,
        equiv_salary: equivSalary,
        ...(copyParitySchemaReady ? { fte_salary: fteSalary, fte, pension_opt_in: pensionOptIn } : {}),
        start_date: startFormatted,
        end_date: endFormatted,
        delivery_pct: delFrac,
        raw_scalars: rawScalars,
      });

      const metaObj = { id: newId, sheetRow: targetRowNum, name: rawName };
      if (src?.id) oldIdToNew.set(String(src.id), metaObj);
      const srcRn = toPositiveRowNum(src?.sheet_row_num);
      if (srcRn !== null) oldRowToNew.set(srcRn, metaObj);
      const normName = normalizeBudgetCategoryName(rawName);
      if (normName && !normNameToNew.has(normName)) normNameToNew.set(normName, metaObj);
    } else {
      const tgtMonthly = {};
      const monthlyYm = {};
      if (includeMonthlyAmounts) {
        const srcYmMap = src?.monthly_ym_values && typeof src.monthly_ym_values === "object" ? src.monthly_ym_values : {};
        const srcMonthly = resolveSemanticMonthlyColMap_(src, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
        for (let m = 0; m < 12; m++) {
          const srcYm = srcCtx?.monthYms?.[m];
          const tgtYm = tgtCtx?.monthYms?.[m];
          const rawSrc = srcYm && Object.prototype.hasOwnProperty.call(srcYmMap, srcYm)
            ? srcYmMap[srcYm]
            : (srcCtx && !srcCtx.isBeyondBridgeWindow ? srcMonthly[String(srcCtx.monthCols[m])] : 0);
          const val = round2(parseNumericOrDefault_(rawSrc, 0));
          if (cleanSection === "expense" || Math.abs(val) > 0.005) {
            if (tgtYm) monthlyYm[tgtYm] = val;
            if (tgtCtx && !tgtCtx.isBeyondBridgeWindow && tgtCtx.monthCols[m] !== undefined) tgtMonthly[String(tgtCtx.monthCols[m])] = val;
          }
        }
      }

      toInsert.push({
        ...buildEmptyBudgetRowPayload(sbCtx, targetRowNum, cleanSection, targetFyStartYm, targetSortOrder),
        id: newId,
        fy_start_ym: targetFyStartYm,
        name: rawName,
        delivery_pct: delFrac,
        raw_scalars: rawScalars,
        monthly_values: tgtMonthly,
        monthly_ym_values: monthlyYm,
      });
    }
  }

  // Persist lazy migration updates (if any), replace-mode deletions, and new inserts
  if (replaceExisting && targetExistingRows.length > 0) {
    const delIds = targetExistingRows.map((r) => r.id).filter(Boolean);
    if (delIds.length > 0) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", delIds);
      if (delErr) throw new Error(`Failed replacing target FY ${sectionNoun}: ${delErr.message}`);
    }
  }

  await persistBudgetItemUpdates(supabase, sbCtx.clientId, {
    toInsert,
    toUpdate: lazyMigrationUpdates,
  });

  // Update budget_rollups.perFyListsEnabled and optionally copy & shift salary increase rules
  const yearDelta = cleanTargetFyIdx - rawSource;
  let nextRules = migratedRules;
  let copiedRulesCount = 0;

  if (cleanSection === "salary" && copySalaryIncreaseRules) {
    const sourceRules = filterSalaryIncreaseRulesForFy(migratedRules, sourceFyStartYm, true);
    const clonedRules = [];
    for (const sr of sourceRules) {
      if (!sr || typeof sr !== "object") continue;
      const shiftedDate = shiftBudgetDateByYears(sr.effectiveDate || "", yearDelta);
      if (sr.scope !== "all") {
        const mappedEmp =
          (sr.employeeId && oldIdToNew.get(String(sr.employeeId))) ||
          (toPositiveRowNum(sr.sheetRow) !== null && oldRowToNew.get(Number(sr.sheetRow))) ||
          (sr.employeeName && normNameToNew.get(normalizeBudgetCategoryName(sr.employeeName))) ||
          null;
        if (!mappedEmp) continue;
        clonedRules.push({
          ...sr,
          id: `inc_${crypto.randomUUID()}`,
          fyStartYm: targetFyStartYm,
          employeeId: mappedEmp.id,
          sheetRow: mappedEmp.sheetRow,
          employeeName: mappedEmp.name,
          effectiveDate: shiftedDate,
          createdAt: new Date().toISOString(),
        });
      } else {
        const nextExclIds = [];
        const nextExclRows = [];
        const nextExclNames = [];
        const addExcl = (emp) => {
          if (!emp) return;
          if (!nextExclIds.includes(emp.id)) nextExclIds.push(emp.id);
          const empSr = toPositiveRowNum(emp.sheetRow);
          if (empSr !== null && !nextExclRows.includes(empSr)) nextExclRows.push(empSr);
          if (!nextExclNames.includes(emp.name)) nextExclNames.push(emp.name);
        };
        for (const eid of Array.isArray(sr.excludedEmployeeIds) ? sr.excludedEmployeeIds : []) {
          addExcl(oldIdToNew.get(String(eid)));
        }
        for (const er of Array.isArray(sr.excludedSheetRows) ? sr.excludedSheetRows : []) {
          const erNum = toPositiveRowNum(er);
          if (erNum !== null) addExcl(oldRowToNew.get(erNum));
        }
        for (const en of Array.isArray(sr.excludedEmployeeNames) ? sr.excludedEmployeeNames : []) {
          addExcl(normNameToNew.get(normalizeBudgetCategoryName(en)));
        }
        clonedRules.push({
          ...sr,
          id: `inc_${crypto.randomUUID()}`,
          fyStartYm: targetFyStartYm,
          excludedEmployeeIds: nextExclIds,
          excludedSheetRows: nextExclRows,
          excludedEmployeeNames: nextExclNames,
          effectiveDate: shiftedDate,
          createdAt: new Date().toISOString(),
        });
      }
    }
    copiedRulesCount = clonedRules.length;
    if (replaceExisting) {
      nextRules = [
        ...migratedRules.filter((r) => String(r?.fyStartYm || "").trim() !== targetFyStartYm),
        ...clonedRules,
      ];
    } else {
      nextRules = [...migratedRules, ...clonedRules];
    }
  }

  const prevPlannedBonuses = normalizeBudgetPlannedBonuses(prevRollups.plannedBonuses);
  let nextPlannedBonuses = prevPlannedBonuses;
  if (cleanSection === "salary" && copyPlannedBonuses) {
    const shiftYmByMonths_ = (ymStr, deltaMonths) => {
      const m = String(ymStr || "").trim().match(/^(\d{4})-(\d{2})$/);
      if (!m) return "";
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + deltaMonths, 1));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    };
    const deltaMonths = yearDelta * 12;
    const sourceBonuses = prevPlannedBonuses.filter(
      (b) => String(b?.fyStartYm || "").trim() === sourceFyStartYm
    );
    const clonedBonuses = [];
    for (const sb of sourceBonuses) {
      const mappedEmp =
        (sb.budgetItemId && oldIdToNew.get(String(sb.budgetItemId))) ||
        (toPositiveRowNum(sb.sheetRow) !== null && oldRowToNew.get(Number(sb.sheetRow))) ||
        (sb.employeeName && normNameToNew.get(normalizeBudgetCategoryName(sb.employeeName))) ||
        null;
      const shiftedPeriodYm = shiftYmByMonths_(sb.periodYm, deltaMonths);
      if (!mappedEmp || !shiftedPeriodYm) continue;
      clonedBonuses.push({
        ...sb,
        id: `pb_${crypto.randomUUID()}`,
        fyStartYm: targetFyStartYm,
        periodYm: shiftedPeriodYm,
        budgetItemId: mappedEmp.id,
        sheetRow: mappedEmp.sheetRow,
        employeeName: mappedEmp.name,
      });
    }
    nextPlannedBonuses = replaceExisting
      ? [
          ...prevPlannedBonuses.filter((b) => String(b?.fyStartYm || "").trim() !== targetFyStartYm),
          ...clonedBonuses,
        ]
      : [...prevPlannedBonuses, ...clonedBonuses];
  }

  const prevNonOpMap = normalizeBudgetNonOperatingByFy(prevRollups.nonOperatingByFy);
  let nextNonOpMap = prevNonOpMap;
  if (copyNonOperating && sourceFyStartYm && targetFyStartYm && prevNonOpMap[sourceFyStartYm]) {
    nextNonOpMap = {
      ...prevNonOpMap,
      [targetFyStartYm]: {
        ...prevNonOpMap[sourceFyStartYm],
        nonOpIncomeMonths: [...(prevNonOpMap[sourceFyStartYm].nonOpIncomeMonths || new Array(12).fill(0))],
        nonOpExpenseMonths: [...(prevNonOpMap[sourceFyStartYm].nonOpExpenseMonths || new Array(12).fill(0))],
      },
    };
  }

  const nextRollups = {
    ...prevRollups,
    perFyListsEnabled: true,
    salaryIncreaseRules: nextRules,
    plannedBonuses: nextPlannedBonuses,
    nonOperatingByFy: nextNonOpMap,
  };
  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving per-FY budget configuration: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating per-FY budget configuration: ${insErr.message}`);
  }

  if (cleanSection === "salary" && copyTemporaryAdjustments) {
    const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
    if (adjStatus.schemaReady) {
      const { data: srcAdjs } = await Promise.resolve(
        supabase
          .from("pulse_employee_adjustments")
          .select("id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note")
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "budget")
          .eq("fy_start_ym", sourceFyStartYm)
          .range(0, 999)
      ).catch(() => ({ data: [] }));
      if (replaceExisting) {
        try {
          const { error: delAdjErr } = await supabase
            .from("pulse_employee_adjustments")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("scope", "budget")
            .eq("fy_start_ym", targetFyStartYm);
          if (delAdjErr) {
            console.warn("[budgetPmaStructureAndSnapshotsService] pulse_employee_adjustments delete warning:", delAdjErr.message || delAdjErr);
          }
        } catch (err) {
          console.warn("[budgetPmaStructureAndSnapshotsService] pulse_employee_adjustments delete warning:", err?.message || err);
        }
      }
      const clonedAdjs = [];
      for (const sa of srcAdjs || []) {
        const mappedEmp =
          (sa.budget_item_id && oldIdToNew.get(String(sa.budget_item_id))) ||
          (toPositiveRowNum(sa.sheet_row_num) !== null && oldRowToNew.get(Number(sa.sheet_row_num))) ||
          null;
        if (!mappedEmp?.id) continue;
        const shiftedStart = shiftBudgetDateByYears(sa.start_date || "", yearDelta);
        const shiftedEnd = shiftBudgetDateByYears(sa.end_date || "", yearDelta);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftedStart) || !/^\d{4}-\d{2}-\d{2}$/.test(shiftedEnd)) continue;
        clonedAdjs.push({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          scope: "budget",
          employee_id: null,
          budget_item_id: mappedEmp.id,
          sheet_row_num: mappedEmp.sheetRow ?? null,
          fy_start_ym: targetFyStartYm,
          adjustment_type: sa.adjustment_type,
          label: sa.label || "",
          start_date: shiftedStart,
          end_date: shiftedEnd,
          enabled: sa.enabled !== false,
          config: sa.config || {},
          note: sa.note || "",
          created_by: String(userEmail || "").slice(0, 120),
        });
      }
      if (clonedAdjs.length > 0) {
        try {
          const { error: insAdjErr } = await supabase
            .from("pulse_employee_adjustments")
            .insert(clonedAdjs);
          if (insAdjErr) {
            console.warn("[budgetPmaStructureAndSnapshotsService] pulse_employee_adjustments clone insert warning:", insAdjErr.message || insAdjErr);
          }
        } catch (err) {
          console.warn("[budgetPmaStructureAndSnapshotsService] pulse_employee_adjustments clone insert warning:", err?.message || err);
        }
      }
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  return {
    section: cleanSection,
    sectionNoun,
    sourceFyIdx: rawSource,
    targetFyIdx: cleanTargetFyIdx,
    sourceFyLabel,
    targetFyLabel,
    copiedCount: toInsert.length,
    copiedRulesCount,
  };
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Section Copied Across FY",
    summary: `Copied ${txResult.copiedCount} ${txResult.sectionNoun}${txResult.copiedRulesCount > 0 ? ` and ${txResult.copiedRulesCount} salary increase rule(s)` : ""} from ${txResult.sourceFyLabel} to ${txResult.targetFyLabel}`,
    details: {
      section: txResult.section,
      sourceFyIdx: txResult.sourceFyIdx,
      targetFyIdx: txResult.targetFyIdx,
      sourceFyLabel: txResult.sourceFyLabel,
      targetFyLabel: txResult.targetFyLabel,
      copiedCount: txResult.copiedCount,
      copiedRulesCount: txResult.copiedRulesCount,
      replaceExisting,
      includeMonthlyAmounts,
      excludeHistoricalLeavers,
      userEmail,
    },
  }).catch(() => {});

  const { sectionNoun: _sectionNoun, ...publicResult } = txResult;
  return {
    success: true,
    ...publicResult,
    ...rebuilt,
  };
}

/**
 * Saves per-FY client Targets (custom monthly values, spread annual total, or
 * "Use budget figures" toggle) into `pulse_nb_to_find` (`budget_rollups.targetsConfig`
 * + linked `NBtoFind` Row 10 / Cell A12) and recomputes `NBtoFind` + `Dashboard`
 * (EoM Management Reporting rows 88-90 & 93-95) without touching Google Sheet Dashboard.
 */
export async function saveClientTargets({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyStartYm = "",
  fyIdx = 0,
  useBudget = undefined,
  monthlyTargetsByYm = undefined,
  spreadAnnualTotal = undefined,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const cleanFyStartYm = String(fyStartYm || "").trim();
  if (!ISO_YM_RE.test(cleanFyStartYm)) {
    throw new Error("A valid financial year start month (YYYY-MM) is required.");
  }

  let [{ data: existingNb, error: nbErr }, dash88Res, ymLookups, tki] = await Promise.all([
    supabase.from("pulse_nb_to_find").select("*").eq("client_id", sbCtx.clientId).maybeSingle(),
    supabase
      .from("pulse_financial_statements")
      .select("fy1_months, fy2_months, fy3_months, fy_months_by_index, raw_row")
      .eq("client_id", sbCtx.clientId)
      .eq("statement_type", "dashboard")
      .eq("row_index", 88)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  if (nbErr) throw new Error(`Failed loading client targets: ${nbErr.message}`);
  if (!existingNb?.id) {
    const { ensureNbToFindRowDirect_ } = await import("./relationalWorkspaceCashService.js");
    existingNb = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  // Build 12 YYYY-MM keys for the target FY and resolve NBtoFind col mappings
  const [fyStartYear, fyStartMon] = cleanFyStartYm.split("-").map(Number);
  const targetFyMonthYms = [];
  for (let m = 0; m < 12; m++) {
    const d = new Date(Date.UTC(fyStartYear, fyStartMon - 1 + m, 1));
    targetFyMonthYms.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }

  const nbtfYmToCol = new Map(ymLookups?.NBtoFind?.ymToCol || []);
  const nbtfColToYm = new Map(ymLookups?.NBtoFind?.colToYm || []);
  if ((nbtfYmToCol.size < 36 || nbtfColToYm.size < 36) && tki) {
    const cal = tki.bridgeFyCalendar || tki.fyCalendar || (tki.fy_start_date ? computeFyCalendar(tki.sheet_fy_start_date || tki.fy_start_date) : null);
    if (Array.isArray(cal?.months)) {
      for (let i = 0; i < Math.min(36, cal.months.length); i++) {
        const ym = cal.months[i]?.ym;
        const c = MONTHLY_36_COLS[i];
        if (ym && Number.isInteger(c)) {
          if (!nbtfYmToCol.has(ym)) nbtfYmToCol.set(ym, c);
          if (!nbtfColToYm.has(c)) nbtfColToYm.set(c, ym);
        }
      }
    }
  }

  // bridge-36m-only: 3-FY Google Sheet Bridge NBtoFind columns (G/V/AK); cleanFyStartYm is appended below
  const activeFyStartYms = [6, 21, 36]
    .map((c) => nbtfColToYm.get(c))
    .filter((ym) => ym && ISO_YM_RE.test(ym));
  if (!activeFyStartYms.includes(cleanFyStartYm)) {
    activeFyStartYms.push(cleanFyStartYm);
  }

  const prevBudRollups =
    existingNb.budget_rollups && typeof existingNb.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(existingNb.budget_rollups))
      : {};
  const targetsConfig = normalizeTargetsConfig(prevBudRollups.targetsConfig);

  const rawCells = existingNb.raw_cells && typeof existingNb.raw_cells === "object" ? { ...existingNb.raw_cells } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existingNb, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });
  const incTargets = resolveSemanticMonthlyColMap_(
    existingNb,
    "ym_total_income_targets",
    "total_income_targets",
    nbtfYmToCol
  );
  const ymTotalIncomeTargets =
    existingNb.ym_total_income_targets && typeof existingNb.ym_total_income_targets === "object"
      ? { ...existingNb.ym_total_income_targets }
      : {};
  const fieldFormulas =
    existingNb.field_formulas && typeof existingNb.field_formulas === "object"
      ? { ...existingNb.field_formulas }
      : {};

  const setCustomMonthTarget = (ym, numVal) => {
    targetsConfig.customTargetsByYm[ym] = numVal;
    ymTotalIncomeTargets[ym] = numVal;
    const colIdx = nbtfYmToCol.get(ym);
    if (Number.isInteger(colIdx)) {
      applyNormalizedCellWrite_(rawCells, customFormulas, `9:${colIdx}`, "NBtoFind", 9, colIdx, numVal);
      incTargets[String(colIdx)] = numVal;
    } else {
      delete fieldFormulas[`total_income_targets:${ym}`];
      delete fieldFormulas[`total_income_targets:ym:${ym}`];
    }
  };

  const clearR10Month = (ym) => {
    delete ymTotalIncomeTargets[ym];
    const colIdx = nbtfYmToCol.get(ym);
    if (Number.isInteger(colIdx)) {
      delete rawCells[`9:${colIdx}`];
      delete incTargets[String(colIdx)];
      delete customFormulas[`9:${colIdx}`];
      delete customFormulas[`fg:9:${colIdx}`];
      delete customFormulas[`total_income_targets:${colIdx}`];
    }
    delete fieldFormulas[`total_income_targets:${ym}`];
    delete fieldFormulas[`total_income_targets:ym:${ym}`];
  };

  let activitySummary = "";
  if (spreadAnnualTotal !== undefined && spreadAnnualTotal !== null) {
    const cleanAnnual = parseFiniteTargetNumber(spreadAnnualTotal);
    if (cleanAnnual === null) {
      throw new Error("Invalid annual target amount provided for spread.");
    }
    const monthlyVal = Math.round(cleanAnnual / 12);
    targetsConfig.useBudgetByFy[cleanFyStartYm] = false;
    for (const ym of targetFyMonthYms) {
      setCustomMonthTarget(ym, monthlyVal);
    }
    activitySummary = `Spread annual target (${Math.round(cleanAnnual)}) evenly across ${targetFyMonthYms[0]}..${targetFyMonthYms[11]}`;
  } else if (useBudget === true) {
    targetsConfig.useBudgetByFy[cleanFyStartYm] = true;
    for (const ym of targetFyMonthYms) {
      clearR10Month(ym);
    }
    activitySummary = `Enabled "Use budget figures" for targets (${cleanFyStartYm})`;
  } else {
    targetsConfig.useBudgetByFy[cleanFyStartYm] = false;
    const incomingMap =
      monthlyTargetsByYm && typeof monthlyTargetsByYm === "object" && !Array.isArray(monthlyTargetsByYm)
        ? monthlyTargetsByYm
        : {};
    const incomingEntries = Object.entries(incomingMap);
    if (incomingEntries.length > 60) {
      throw new Error("Too many monthly target entries (max 60).");
    }

    // Build fallback lookup (existing custom -> Dashboard R88 -> Budget R26 -> 0) so unchecking never zeroes out months
    const all36Yms = MONTHLY_36_COLS.map((c) => nbtfColToYm.get(c) || "");
    const dashByYm = extractDashR88ByYmFromStmtRow_(dash88Res?.data || null, all36Yms, activeFyStartYms);
    const budR26Row = prevBudRollups?.rows?.["25"] || {};
    const budByYm = {};
    for (const c of MONTHLY_36_COLS) {
      const ym = nbtfColToYm.get(c);
      const v = parseFiniteTargetNumber(budR26Row[String(c)]);
      if (ym && v !== null) budByYm[ym] = v;
    }

    for (const [ym, rawV] of incomingEntries) {
      if (TARGET_PROTOTYPE_KEYS.has(ym) || !ISO_YM_RE.test(ym)) continue;
      const num = parseFiniteTargetNumber(rawV);
      if (num === null) {
        setCustomMonthTarget(ym, 0);
      } else {
        setCustomMonthTarget(ym, num);
      }
    }

    for (const ym of targetFyMonthYms) {
      if (Object.prototype.hasOwnProperty.call(incomingMap, ym)) continue;
      if (Object.prototype.hasOwnProperty.call(targetsConfig.customTargetsByYm, ym)) {
        setCustomMonthTarget(ym, targetsConfig.customTargetsByYm[ym]);
        continue;
      }
      const existingR10 = parseFiniteTargetNumber(ymTotalIncomeTargets[ym]);
      const fallback =
        existingR10 !== null
          ? existingR10
          : Object.prototype.hasOwnProperty.call(dashByYm, ym)
            ? dashByYm[ym]
            : Object.prototype.hasOwnProperty.call(budByYm, ym)
              ? budByYm[ym]
              : 0;
      setCustomMonthTarget(ym, fallback);
    }
    activitySummary = `Updated monthly targets for ${cleanFyStartYm}`;
  }

  const prevA12IsYes = String(existingNb.use_budget_for_targets || "").trim().toLowerCase() === "yes";
  const nextA12 = computeDerivedNbA12Flag({
    targetsConfig,
    fyStartYms: activeFyStartYms,
    prevLegacyUseBudget: existingNb.use_budget_for_targets || "No",
  });
  if (!prevA12IsYes && nextA12 === "Yes" && targetsConfig.defaultUseBudget === null) {
    targetsConfig.defaultUseBudget = false;
  }
  applyNormalizedCellWrite_(rawCells, customFormulas, "11:0", "NBtoFind", 11, 0, nextA12);

  prevBudRollups.targetsConfig = targetsConfig;

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: fieldFormulas,
      field_notes: existingNb.field_notes,
    },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const mergedYmTotalIncome = mergePreservedOutOfWindowYmMap_(
    ymTotalIncomeTargets,
    convertColMapToYmMap(incTargets, nbtfColToYm),
    nbtfYmToCol
  );
  // Ensure cleared months stay deleted if useBudget === true for cleanFyStartYm
  if (targetsConfig.useBudgetByFy[cleanFyStartYm] === true) {
    for (const ym of targetFyMonthYms) {
      delete mergedYmTotalIncome[ym];
    }
  }

  const { error: updErr } = await supabase
    .from("pulse_nb_to_find")
    .update({
      use_budget_for_targets: nextA12,
      total_income_targets: incTargets,
      ym_total_income_targets: mergedYmTotalIncome,
      budget_rollups: prevBudRollups,
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
      updated_at: new Date().toISOString(),
    })
    .eq("id", existingNb.id);
  if (updErr) throw new Error(`Failed saving client targets: ${updErr.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind", "Dashboard"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Targets Updated",
    summary: `${activitySummary} for ${sbCtx.clientName}`,
    details: { fyStartYm: cleanFyStartYm, fyIdx: Number(fyIdx) || 0, useBudget: targetsConfig.useBudgetByFy[cleanFyStartYm], userEmail },
  }).catch(() => {});

  return {
    success: true,
    clientTargets: rebuilt.clientTargets,
  };
}

// ============================================================================
// PHASE 2 BUDGET ASSUMPTIONS: ASSUMED DIRECT COSTS %, COMMISSIONS & BONUSES
// ============================================================================

function rejectFormulaField_(val, fieldLabel = "Value") {
  if (typeof val === "string" && val.trim().startsWith("=")) {
    const err = new Error(`Formulas are not allowed in ${fieldLabel}.`);
    err.statusCode = 400;
    throw err;
  }
}

async function persistBudgetRollupConfigPatch_(supabase, sbCtx, patchFn) {
  const { data: nbRow, error: nbErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbErr) throw new Error(`Failed loading Budget configuration: ${nbErr.message}`);

  const prevRollups =
    nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRow.budget_rollups))
      : { rowCount: 260, rows: {} };
  const nextRollups = patchFn(prevRollups);

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving Budget configuration: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      });
    if (insErr) throw new Error(`Failed creating Budget configuration: ${insErr.message}`);
  }
  return nextRollups;
}

/**
 * Persists per-FY Assumed Direct Costs (% of revenue + optional monthly % overrides)
 * into `pulse_nb_to_find.budget_rollups.assumedDirectCostsByFy` and recomputes Budget.
 */
export async function saveBudgetAssumedDirectCosts({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = /** @type {Record<string, any>} */ (config && typeof config === "object" && !Array.isArray(config) ? config : {});
  rejectFormulaField_(rawCfg.pctOfRevenue, "assumed direct costs %");
  if (rawCfg.monthlyPctOverrides && typeof rawCfg.monthlyPctOverrides === "object") {
    for (const v of Object.values(rawCfg.monthlyPctOverrides)) {
      rejectFormulaField_(v, "monthly direct costs %");
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeAssumedDirectCostsByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    pctOfRevenue: 0,
    monthlyPctOverrides: {},
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeAssumedDirectCostsByFy(prev.assumedDirectCostsByFy);
    return {
      ...prev,
      assumedDirectCostsByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Assumed Direct Costs Updated",
    summary: cleanSingle.enabled
      ? `Set assumed direct costs to ${cleanSingle.pctOfRevenue}% of revenue (${fyCtx.fyStartYm})`
      : `Disabled assumed direct costs % (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

/**
 * Persists per-FY Budget Commissions (Option A) configuration into
 * `pulse_nb_to_find.budget_rollups.commissionsAssumptionsByFy` and recomputes Budget.
 */
export async function saveBudgetCommissionsAssumptions({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = /** @type {Record<string, any>} */ (config && typeof config === "object" && !Array.isArray(config) ? config : {});
  rejectFormulaField_(rawCfg.pctRevenueWithCommission, "% of revenue with commission");
  rejectFormulaField_(rawCfg.commissionRatePct, "assumed commission rate %");
  rejectFormulaField_(rawCfg.employeeSharePct, "employee share %");
  rejectFormulaField_(rawCfg.deliveryPct, "delivery allocation %");
  if (rawCfg.monthlyOverrides && typeof rawCfg.monthlyOverrides === "object") {
    for (const mObj of Object.values(rawCfg.monthlyOverrides)) {
      if (mObj && typeof mObj === "object") {
        rejectFormulaField_(mObj.pctRevenueWithCommission, "monthly % revenue with commission");
        rejectFormulaField_(mObj.commissionRatePct, "monthly commission rate %");
      }
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeBudgetCommissionsByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    pctRevenueWithCommission: 0,
    commissionRatePct: 0,
    employeeSharePct: 100,
    deliveryPct: 100,
    includeEmployerPension: true,
    revenueBasis: "auto",
    monthlyOverrides: {},
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeBudgetCommissionsByFy(prev.commissionsAssumptionsByFy);
    return {
      ...prev,
      commissionsAssumptionsByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Commissions Updated",
    summary: cleanSingle.enabled
      ? `Updated budget commissions (${cleanSingle.pctRevenueWithCommission}% rev @ ${cleanSingle.commissionRatePct}%, ${cleanSingle.employeeSharePct}% employee, ${fyCtx.fyStartYm})`
      : `Disabled budget commissions (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

/**
 * Validates and saves planned one-off bonuses for the target FY in `budget_rollups.plannedBonuses`,
 * preserving bonuses for other FYs and healing stale `_salaryRuleCells` overrides.
 */
export async function saveBudgetPlannedBonuses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  bonuses = [],
  alsoApplyToLive = false,
  userEmail = "",
} = {}) {
  if (!Array.isArray(bonuses) || bonuses.length > 500) {
    const err = new Error("Planned bonuses must be an array of at most 500 entries.");
    err.statusCode = 400;
    throw err;
  }
  for (const b of bonuses) {
    if (!b || typeof b !== "object") {
      const err = new Error("Invalid planned bonus entry.");
      err.statusCode = 400;
      throw err;
    }
    rejectFormulaField_(b.amount, "bonus amount");
    rejectFormulaField_(b.label, "bonus label");
    const amt = Number(b.amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 10_000_000) {
      const err = new Error("Bonus amount must be greater than 0 and up to 10,000,000.");
      err.statusCode = 400;
      throw err;
    }
    if (!ISO_YM_RE.test(String(b.periodYm || "").trim())) {
      const err = new Error("Each planned bonus requires a valid month (YYYY-MM).");
      err.statusCode = 400;
      throw err;
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const [existingRows, ymLookups, perFyCtx] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
  ]);
  const perFyEnabled = isBudgetPerFyEnabled(existingRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }
  const fyMonthSet = new Set(fyCtx.monthYms.filter((y) => ISO_YM_RE.test(y)));

  const scopedInput = bonuses.map((b, idx) => ({
    ...b,
    id: String(b.id || "").trim() || `pb_${crypto.randomUUID()}`,
    fyStartYm: fyCtx.fyStartYm,
    sortOrder: idx,
  }));
  const cleanedForFy = normalizeBudgetPlannedBonuses(scopedInput);

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: true,
    });
    const existingAll = normalizeBudgetPlannedBonuses(prev.plannedBonuses);
    const keptOthers = existingAll.filter((b) => {
      if (b.fyStartYm && b.fyStartYm === fyCtx.fyStartYm) return false;
      if (!b.fyStartYm && fyMonthSet.has(b.periodYm)) return false;
      return true;
    });
    const pruned = pruneBudgetSalaryRuleCells_(prev, { monthCols: fyCtx.monthCols });
    const nextRollups = {
      ...prev,
      plannedBonuses: [...keptOthers, ...cleanedForFy],
    };
    if (pruned.changed) {
      nextRollups._salaryRuleCells = pruned.nextRuleCells;
      nextRollups._prevSalaryRuleCells = pruned.nextPrevRuleCells;
    }
    return nextRollups;
  });

  if (!perFyEnabled) {
    // Keep salary items untouched; recomputation rebuilds totals via pureRelationalCalcEngine
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  let liveAppliedCount = 0;
  let liveSkippedActuals = [];
  if (alsoApplyToLive && cleanedForFy.length > 0) {
    const liveRes = await applyPlannedBonusesToLive({
      sbCtx,
      bonuses: cleanedForFy,
      sessionUser: { email: userEmail },
    });
    liveAppliedCount = liveRes?.savedCount || 0;
    liveSkippedActuals = liveRes?.skippedActuals || [];
  }

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Planned Bonuses Updated",
    summary: `Saved ${cleanedForFy.length} planned one-off bonus(es) for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, bonusCount: cleanedForFy.length, liveAppliedCount, userEmail },
  }).catch(() => {});

  return { success: true, liveAppliedCount, liveSkippedActuals, ...rebuilt };
}

/**
 * Previews pulling `status = 'forecast'` one-off bonuses from Live Salaries (`pulse_employee_bonuses`)
 * into the target Budget FY, matching employees against Budget Salaries by normalized name.
 */
export async function previewPullLivePlannedBonuses({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
} = {}) {
  const { sbCtx } = await resolveBudgetContext({ clientName, clientSheetId, masterSheetId });
  const supabase = getSupabaseAdmin();

  const [budRows, ymLookups, perFyCtx, empRes, tki] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    loadBudgetPerFyContext_(supabase, sbCtx),
    fetchAllClientTableRows_(
      supabase,
      "pulse_employees",
      sbCtx.clientId,
      "id, employee_name, raw_scalars"
    ).catch(() => []),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  const perFyEnabled = isBudgetPerFyEnabled(budRows, perFyCtx?.nbRow?.budget_rollups || null);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  const fyMonthYms = fyCtx.monthYms.filter((y) => ISO_YM_RE.test(y));
  const salaryRows = filterBudgetRowsForFy_(budRows, {
    section: "salary",
    fyStartYm: fyCtx.fyStartYm,
    perFyEnabled,
  }).filter((r) => String(r?.name || "").trim());

  let liveBonuses = [];
  let schemaReady = true;
  if (fyMonthYms.length > 0) {
    const { data, error } = await supabase
      .from("pulse_employee_bonuses")
      .select("id, employee_id, period_ym, amount, label, status")
      .eq("client_id", sbCtx.clientId)
      .eq("status", "forecast")
      .in("period_ym", fyMonthYms)
      .range(0, 999);
    if (error) {
      if (isMissingEmployeeBonusesSchemaError(error)) {
        schemaReady = false;
      } else {
        throw new Error(`Failed loading live bonuses: ${error.message}`);
      }
    } else {
      liveBonuses = Array.isArray(data) ? data : [];
    }
  }

  const liveEmpById = new Map((empRes || []).map((e) => [String(e.id), e]));
  const budgetCandidateEmps = salaryRows.map((r) => ({
    id: r.id,
    employee_name: String(r.name || "").trim(),
    sheet_row_num: r.sheet_row_num,
  }));
  const budgetRowById = new Map(salaryRows.map((r) => [String(r.id), r]));
  const savedAliases =
    tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
      ? tki.key_info_extra.employeeNameAliases
      : {};

  const items = [];
  for (const lb of liveBonuses) {
    const liveEmp = liveEmpById.get(String(lb.employee_id || ""));
    const liveEmpName = String(liveEmp?.employee_name || "").trim();
    const match = liveEmpName
      ? matchBonusNameToEmployees(liveEmpName, budgetCandidateEmps, savedAliases)
      : { matchedEmployeeId: null, matchedEmployeeName: "", status: "unmatched" };
    const matchedBud = match.matchedEmployeeId ? budgetRowById.get(String(match.matchedEmployeeId)) : null;
    items.push({
      liveBonusId: lb.id,
      periodYm: lb.period_ym,
      amount: round2(lb.amount),
      label: String(lb.label || "").trim(),
      liveEmployeeName: liveEmpName || "Unknown employee",
      matchedBudgetItemId: matchedBud?.id || null,
      matchedBudgetSheetRow: matchedBud ? Number(matchedBud.sheet_row_num) : null,
      matchedEmployeeName: matchedBud ? String(matchedBud.name || "").trim() : "",
      matchStatus: matchedBud ? "matched" : match.status || "unmatched",
    });
  }

  return {
    success: true,
    schemaReady,
    fyStartYm: fyCtx.fyStartYm,
    items,
  };
}

/**
 * Validates and persists per-FY non-operating income and expense budgets into
 * `pulse_nb_to_find.budget_rollups.nonOperatingByFy` and recomputes Budget.
 */
export async function saveBudgetNonOperatingItems({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  config = {},
  userEmail = "",
} = {}) {
  const rawCfg = /** @type {Record<string, any>} */ (config && typeof config === "object" && !Array.isArray(config) ? config : {});
  rejectFormulaField_(rawCfg.incomeLabel, "non-operating income label");
  rejectFormulaField_(rawCfg.expenseLabel, "non-operating expense label");
  for (const arr of [rawCfg.nonOpIncomeMonths, rawCfg.nonOpExpenseMonths]) {
    if (Array.isArray(arr)) {
      for (const v of arr) {
        rejectFormulaField_(v, "non-operating monthly amount");
      }
    }
  }

  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const cleanSingle = normalizeBudgetNonOperatingByFy({ [fyCtx.fyStartYm]: rawCfg })[fyCtx.fyStartYm] || {
    enabled: false,
    nonOpIncomeMonths: new Array(12).fill(0),
    nonOpExpenseMonths: new Array(12).fill(0),
    incomeLabel: "Non-operating income",
    expenseLabel: "Non-operating expenses",
  };

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
    });
    const existing = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
    return {
      ...prev,
      nonOperatingByFy: {
        ...existing,
        [fyCtx.fyStartYm]: cleanSingle,
      },
    };
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget Non-Operating Items Updated",
    summary: cleanSingle.enabled
      ? `Updated budget non-operating items (${fyCtx.fyStartYm})`
      : `Disabled budget non-operating items (${fyCtx.fyStartYm})`,
    details: { fyStartYm: fyCtx.fyStartYm, ...cleanSingle, userEmail },
  }).catch(() => {});

  return { success: true, ...rebuilt };
}

function captureBudgetFyFrozenConfig_({ tki = null, budRows = [], fyStartYm = "", perFyEnabled = false } = {}) {
  const tkiExtra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const serRaw = String(tkiExtra.smallEmployersReliefEligible ?? tki?.small_employers_relief_eligible ?? "No")
    .trim()
    .toLowerCase();
  const corpCfg = normalizeCorpTaxConfig(tkiExtra.corpTaxConfig);
  const corpFyRaw = corpCfg?.byFy?.[fyStartYm] || null;

  const div119Row = (budRows || []).find(
    (r) => r && (r.section === "dividend" || r.section === "dividends" || Number(r.sheet_row_num) === 119)
  );
  const makingUp142Row = (budRows || []).find(
    (r) => r && (r.section === "making_up_cos" || Number(r.sheet_row_num) === 142)
  );

  return {
    payrollTaxTables: tki?.payroll_tax_tables ? JSON.parse(JSON.stringify(tki.payroll_tax_tables)) : {},
    eaEligible: String(tki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes",
    eaAmount: Number(tki?.employment_allowance_amount) || 0,
    eaOpeningBalance:
      tkiExtra.employmentAllowanceOpeningBalance ?? tki?.employment_allowance_opening_balance ?? null,
    smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
    defaultMaternityPolicy: normalizeMaternityPolicy(tkiExtra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
    profitSharePct: Number(tki?.profit_share_pct) || 0,
    profitShareNone: String(tki?.profit_share_accrual || "None").trim().toLowerCase() === "none",
    dividendDeliveryPct: div119Row ? Math.max(0, Math.min(1, parseDeliveryFraction_(div119Row.delivery_pct, 0))) : 0,
    makingUpCosPct: makingUp142Row ? resolveMakingUpCosPctForFy(makingUp142Row, fyStartYm, perFyEnabled) : 0,
    makingUpCosDeliveryPct: makingUp142Row
      ? Math.max(0, Math.min(1, parseDeliveryFraction_(makingUp142Row.delivery_pct, 0)))
      : 0,
    corpTaxFyConfig: corpFyRaw ? JSON.parse(JSON.stringify(corpFyRaw)) : null,
  };
}

function isSnapshotMapKeyForBudgetFy_(key, { monthColSet, totalCol, monthYmSet, fyStartYm }) {
  const k = String(key || "");
  if (!k) return false;
  if (fyStartYm && (k === `__pct_${fyStartYm}` || k.endsWith(`:${fyStartYm}`))) return true;
  for (const ym of monthYmSet) {
    if (k === ym || k.endsWith(`:${ym}`)) return true;
  }
  const colonIdx = k.lastIndexOf(":");
  const colPart = colonIdx >= 0 ? k.slice(colonIdx + 1) : k;
  if (/^\d+$/.test(colPart)) {
    const c = parseInt(colPart, 10);
    if (monthColSet.has(c) || c === totalCol) return true;
  }
  return false;
}

async function captureBudgetFyApprovedSnapshot_(supabase, sbCtx, { budRows = [], rollups = /** @type {Record<string, any>} */ ({}), fyCtx }) {
  const fyStartYm = fyCtx.fyStartYm;
  const monthCols = Array.isArray(fyCtx.monthCols) ? fyCtx.monthCols : [];
  const monthColSet = new Set(monthCols);
  const validMonthYms = (fyCtx.monthYms || []).filter((ym) => ISO_YM_RE.test(String(ym || "").trim()));
  const monthYmSet = new Set(validMonthYms);
  const totalCol = fyCtx.metaCols?.totalCol;

  const perFyRows = [];
  const sharedRowsSlice = [];

  for (const r of budRows || []) {
    if (!r) continue;
    const rFy = String(r.fy_start_ym || "").trim();
    if (rFy === fyStartYm) {
      perFyRows.push({
        id: r.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || r.client_name || "",
        section: r.section,
        sort_order: r.sort_order,
        sheet_row_num: r.sheet_row_num,
        fy_start_ym: fyStartYm,
        name: r.name ?? "",
        equiv_salary: r.equiv_salary ?? 0,
        ...(Object.prototype.hasOwnProperty.call(r, "fte_salary") ? { fte_salary: r.fte_salary ?? null } : {}),
        ...(Object.prototype.hasOwnProperty.call(r, "fte") ? { fte: r.fte ?? null } : {}),
        ...(Object.prototype.hasOwnProperty.call(r, "pension_opt_in") ? { pension_opt_in: r.pension_opt_in } : {}),
        start_date: r.start_date ?? "",
        end_date: r.end_date ?? "",
        delivery_pct: r.delivery_pct ?? 0,
        making_up_cos_pct: r.making_up_cos_pct ?? 0,
        monthly_values: r.monthly_values ? JSON.parse(JSON.stringify(r.monthly_values)) : {},
        monthly_ym_values: r.monthly_ym_values ? JSON.parse(JSON.stringify(r.monthly_ym_values)) : {},
        fy_totals: r.fy_totals ? JSON.parse(JSON.stringify(r.fy_totals)) : {},
        raw_scalars: r.raw_scalars ? JSON.parse(JSON.stringify(r.raw_scalars)) : {},
        custom_formulas: r.custom_formulas ? JSON.parse(JSON.stringify(r.custom_formulas)) : {},
        cell_notes: r.cell_notes ? JSON.parse(JSON.stringify(r.cell_notes)) : {},
        field_formulas: r.field_formulas ? JSON.parse(JSON.stringify(r.field_formulas)) : {},
        field_notes: r.field_notes ? JSON.parse(JSON.stringify(r.field_notes)) : {},
      });
    } else if (!rFy) {
      const monthValuesByCol = {};
      for (const c of monthCols) {
        monthValuesByCol[String(c)] = r.monthly_values?.[String(c)] ?? null;
      }
      const monthYmValuesByYm = {};
      for (const ym of validMonthYms) {
        monthYmValuesByYm[ym] = r.monthly_ym_values?.[ym] ?? null;
      }
      const pickFyEntries = (map) => {
        const picked = {};
        if (map && typeof map === "object") {
          for (const [k, v] of Object.entries(map)) {
            if (isSnapshotMapKeyForBudgetFy_(k, { monthColSet, totalCol, monthYmSet, fyStartYm })) {
              picked[k] = v;
            }
          }
        }
        return picked;
      };
      const rn = Number(r.sheet_row_num);
      const pctByFySrc =
        r.metadata?._pctByFy && typeof r.metadata._pctByFy === "object"
          ? r.metadata._pctByFy
          : r.raw_scalars?._pctByFy && typeof r.raw_scalars._pctByFy === "object"
            ? r.raw_scalars._pctByFy
            : null;
      const hasPctByFy = Boolean(
        pctByFySrc && Object.prototype.hasOwnProperty.call(pctByFySrc, fyStartYm)
      );
      sharedRowsSlice.push({
        id: r.id,
        sheet_row_num: Number.isInteger(rn) ? rn : null,
        section: r.section || "",
        ...(rn === 119 || rn === 142
          ? {
              delivery_pct: r.delivery_pct ?? 0,
              making_up_cos_pct: r.making_up_cos_pct ?? 0,
            }
          : {}),
        ...(hasPctByFy ? { pctByFyVal: pctByFySrc[fyStartYm] } : {}),
        monthValuesByCol,
        monthYmValuesByYm,
        fyTotal: r.fy_totals?.[String(totalCol)] ?? null,
        customFormulasForFy: pickFyEntries(r.custom_formulas),
        cellNotesForFy: pickFyEntries(r.cell_notes),
        fieldFormulasForFy: pickFyEntries(r.field_formulas),
        fieldNotesForFy: pickFyEntries(r.field_notes),
      });
    }
  }

  const allRules = Array.isArray(rollups?.salaryIncreaseRules) ? rollups.salaryIncreaseRules : [];
  const fyStartBounds = validMonthYms.length > 0 ? validMonthYms[0] : fyStartYm;
  const fyEndBounds = validMonthYms.length > 0 ? validMonthYms[validMonthYms.length - 1] : fyStartYm;
  const fyRules = allRules
    .filter((rule) => {
      if (!rule || typeof rule !== "object") return false;
      const rFy = String(rule.fyStartYm || "").trim();
      if (rFy) return rFy === fyStartYm;
      const effSer = parseBudgetDateToSerial(rule.effectiveDate);
      if (effSer === null) return true;
      const d = new Date(Date.UTC(1899, 11, 30) + effSer * 86400000);
      const effYm = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      return effYm >= fyStartBounds && effYm <= fyEndBounds;
    })
    .map((rule) => ({ ...JSON.parse(JSON.stringify(rule)), fyStartYm }));

  const allBonuses = normalizeBudgetPlannedBonuses(rollups?.plannedBonuses);
  const fyBonuses = allBonuses
    .filter((b) => {
      if (b.fyStartYm) return b.fyStartYm === fyStartYm;
      return monthYmSet.has(b.periodYm);
    })
    .map((b) => ({ ...b, fyStartYm }));

  const assumedDirectCosts =
    normalizeAssumedDirectCostsByFy(rollups?.assumedDirectCostsByFy)[fyStartYm] || null;
  const commissionsAssumptions =
    normalizeBudgetCommissionsByFy(rollups?.commissionsAssumptionsByFy)[fyStartYm] || null;
  const nonOperating =
    normalizeBudgetNonOperatingByFy(rollups?.nonOperatingByFy)[fyStartYm] || null;
  const salaryParity = rollups?.salaryParityByFy?.[fyStartYm] ?? null;

  let adjustments = [];
  const adjSt = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
  if (adjSt?.schemaReady) {
    const firstYmd = `${fyStartBounds}-01`;
    const [ly, lm] = fyEndBounds.split("-").map(Number);
    const lastDay = Number.isInteger(ly) && Number.isInteger(lm) ? new Date(Date.UTC(ly, lm, 0)).getUTCDate() : 28;
    const lastYmd = `${fyEndBounds}-${String(lastDay).padStart(2, "0")}`;
    const { data: adjData } = await supabase
      .from("pulse_employee_adjustments")
      .select("id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note, created_by")
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "budget")
      .range(0, 999)
      .then((r) => r, () => ({ data: [] }));
    adjustments = (Array.isArray(adjData) ? adjData : [])
      .filter((a) => {
        if (!a) return false;
        const aFy = String(a.fy_start_ym || "").trim();
        if (aFy) return aFy === fyStartYm;
        return String(a.end_date || "") >= firstYmd && String(a.start_date || "") <= lastYmd;
      })
      .map((a) => JSON.parse(JSON.stringify(a)));
  }

  return {
    capturedAt: new Date().toISOString(),
    fyStartYm,
    fyIdx: fyCtx.cleanFyIdx,
    perFyRows,
    sharedRowsSlice,
    rollups: {
      salaryIncreaseRules: fyRules,
      plannedBonuses: fyBonuses,
      assumedDirectCosts: assumedDirectCosts ? JSON.parse(JSON.stringify(assumedDirectCosts)) : null,
      commissionsAssumptions: commissionsAssumptions ? JSON.parse(JSON.stringify(commissionsAssumptions)) : null,
      nonOperating: nonOperating ? JSON.parse(JSON.stringify(nonOperating)) : null,
      salaryParity,
    },
    adjustments,
  };
}

/**
 * Locks or unlocks a Budget financial year, capturing an isolated per-FY
 * `frozenConfig` + `approvedSnapshot` on lock, and optionally absorbing the latest
 * live salaries/dividends/rules/bonuses/adjustments on unlock.
 */
export async function setBudgetFyLockState({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  locked = true,
  note = "",
  absorbLiveSalariesOnUnlock = false,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const perFyRes = await ensurePerFyBudgetEnabledForClient(supabase, sbCtx);
  const { budRows, nbRow, ymLookups } = perFyRes;
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const targetLock = Boolean(locked);
  const cleanNote = stripSheetTextEscape(String(note || "").trim()).slice(0, 300);
  const nowIso = new Date().toISOString();
  const cleanUser = String(userEmail || "").trim().slice(0, 160);

  if (targetLock) {
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const prevRollups =
      nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : {};
    const frozenConfig = captureBudgetFyFrozenConfig_({
      tki,
      budRows,
      fyStartYm: fyCtx.fyStartYm,
      perFyEnabled: true,
    });
    const approvedSnapshot = await captureBudgetFyApprovedSnapshot_(supabase, sbCtx, {
      budRows,
      rollups: prevRollups,
      fyCtx,
    });

    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const prevLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
      return {
        ...prev,
        perFyListsEnabled: true,
        budgetLocksByFy: {
          ...prevLocks,
          [fyCtx.fyStartYm]: {
            locked: true,
            lockedAt: nowIso,
            lockedBy: cleanUser,
            lastLockedAt: nowIso,
            lastLockedBy: cleanUser,
            note: cleanNote,
            frozenConfig,
            approvedSnapshot,
          },
        },
      };
    });
  } else {
    const absorb = Boolean(absorbLiveSalariesOnUnlock);
    await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
      const prevLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
      const prevEntry = prevLocks[fyCtx.fyStartYm] || {};
      const nextLocks = {
        ...prevLocks,
        [fyCtx.fyStartYm]: {
          ...prevEntry,
          locked: false,
          lockedAt: null,
          lockedBy: "",
          lastLockedAt: prevEntry.lastLockedAt || prevEntry.lockedAt || null,
          lastLockedBy: prevEntry.lastLockedBy || prevEntry.lockedBy || "",
          note: note !== undefined && note !== "" ? cleanNote : (prevEntry.note || ""),
          frozenConfig: prevEntry.frozenConfig || null,
          approvedSnapshot: prevEntry.approvedSnapshot || null,
        },
      };
      const prevSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
      if (!absorb && prevSyncs[fyCtx.fyStartYm]?.enabled) {
        prevSyncs[fyCtx.fyStartYm] = {
          ...prevSyncs[fyCtx.fyStartYm],
          enabled: false,
        };
      }
      return {
        ...prev,
        budgetLocksByFy: nextLocks,
        ...(Object.keys(prevSyncs).length > 0 ? { salarySyncByFy: prevSyncs } : {}),
      };
    });

    if (absorb) {
      await syncBudgetFySalariesFromLive({
        supabase,
        sbCtx,
        fyStartYm: fyCtx.fyStartYm,
        fyIdx: fyCtx.cleanFyIdx,
        userEmail: cleanUser,
        throwIfLocked: true,
        updateLastSyncedMeta: true,
      });
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: targetLock ? "Budget FY Locked" : "Budget FY Unlocked",
    summary: targetLock
      ? `Locked approved budget for ${fyCtx.fyStartYm}`
      : absorbLiveSalariesOnUnlock
        ? `Unlocked budget for ${fyCtx.fyStartYm} and absorbed latest live salaries`
        : `Unlocked budget for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, locked: targetLock, absorbLiveSalariesOnUnlock: Boolean(absorbLiveSalariesOnUnlock), userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: targetLock
      ? `Locked approved budget for ${fyCtx.fyStartYm}.`
      : absorbLiveSalariesOnUnlock
        ? `Unlocked ${fyCtx.fyStartYm} budget and synced latest live salaries.`
        : `Unlocked ${fyCtx.fyStartYm} budget.`,
    ...rebuilt,
  };
}

/**
 * Reverts an unlocked Budget financial year back to its last locked `approvedSnapshot`
 * (including rows, shared FY slices, assumptions, adjustments, and frozen config) and re-locks it.
 */
export async function revertBudgetFyToApprovedSnapshot({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const [existingRows, ymLookups, nbRes, paritySchema, adjSt] = await Promise.all([
    fetchBudgetItemsForClient(supabase, sbCtx.clientId),
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_nb_to_find")
      .select("id, budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    checkBudgetSalaryParitySchemaStatus(supabase),
    checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false })),
  ]);
  if (nbRes.error) throw new Error(`Failed loading Budget configuration: ${nbRes.error.message}`);

  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const prevRollups =
    nbRes.data?.budget_rollups && typeof nbRes.data.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRes.data.budget_rollups))
      : {};
  const locks = normalizeBudgetLocksByFy(prevRollups.budgetLocksByFy);
  const lockEntry = locks[fyCtx.fyStartYm] || null;
  if (lockEntry?.locked) {
    const err = new Error("This financial year's budget is already locked.");
    err.statusCode = 409;
    throw err;
  }
  const snap = lockEntry?.approvedSnapshot;
  if (!snap || typeof snap !== "object") {
    const err = new Error("No approved snapshot found to revert to for this financial year.");
    err.statusCode = 400;
    throw err;
  }

  // 1. Replace per-FY pulse_budget_items for fyCtx.fyStartYm
  const { error: delFyErr } = await supabase
    .from("pulse_budget_items")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("fy_start_ym", fyCtx.fyStartYm);
  if (delFyErr) throw new Error(`Failed clearing current FY rows during revert: ${delFyErr.message}`);

  const parityReady = Boolean(paritySchema?.schemaReady);
  const perFyInsertRows = (Array.isArray(snap.perFyRows) ? snap.perFyRows : []).map((row) => {
    const payload = {
      id: row.id || crypto.randomUUID(),
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || row.client_name || "",
      section: row.section,
      sort_order: row.sort_order ?? 0,
      sheet_row_num: row.sheet_row_num ?? null,
      fy_start_ym: fyCtx.fyStartYm,
      name: row.name ?? "",
      equiv_salary: row.equiv_salary ?? 0,
      start_date: row.start_date ?? "",
      end_date: row.end_date ?? "",
      delivery_pct: row.delivery_pct ?? 0,
      making_up_cos_pct: row.making_up_cos_pct ?? 0,
      monthly_values: row.monthly_values ? { ...row.monthly_values } : {},
      monthly_ym_values: row.monthly_ym_values ? { ...row.monthly_ym_values } : {},
      fy_totals: row.fy_totals ? { ...row.fy_totals } : {},
      raw_scalars: row.raw_scalars ? { ...row.raw_scalars } : {},
      custom_formulas: row.custom_formulas ? { ...row.custom_formulas } : {},
      cell_notes: row.cell_notes ? { ...row.cell_notes } : {},
      field_formulas: row.field_formulas ? { ...row.field_formulas } : {},
      field_notes: row.field_notes ? { ...row.field_notes } : {},
    };
    if (parityReady) {
      payload.fte_salary = row.fte_salary ?? row.equiv_salary ?? 0;
      payload.fte = row.fte ?? 1;
      payload.pension_opt_in = row.pension_opt_in !== false;
    }
    return payload;
  });
  for (let i = 0; i < perFyInsertRows.length; i += 100) {
    const slice = perFyInsertRows.slice(i, i + 100);
    const { error: insErr } = await supabase.from("pulse_budget_items").insert(slice);
    if (insErr) throw new Error(`Failed restoring approved FY budget rows: ${insErr.message}`);
  }

  // 2. Restore shared rows' FY slices (Revenue, Direct costs, Dividends R119, Making up CoS R142)
  const sharedById = new Map();
  const sharedByRowNum = new Map();
  for (const r of existingRows) {
    if (String(r?.fy_start_ym || "").trim()) continue;
    if (r?.id) sharedById.set(String(r.id), r);
    const rn = toPositiveRowNum(r?.sheet_row_num);
    if (rn !== null && !sharedByRowNum.has(rn)) sharedByRowNum.set(rn, r);
  }
  const monthCols = Array.isArray(fyCtx.monthCols) ? fyCtx.monthCols : [];
  const monthColSet = new Set(monthCols);
  const validMonthYms = (fyCtx.monthYms || []).filter((ym) => ISO_YM_RE.test(String(ym || "").trim()));
  const monthYmSet = new Set(validMonthYms);
  const totalCol = fyCtx.metaCols?.totalCol;

  const sharedUpdates = [];
  for (const sSnap of Array.isArray(snap.sharedRowsSlice) ? snap.sharedRowsSlice : []) {
    const cur =
      (sSnap?.id && sharedById.get(String(sSnap.id))) ||
      (toPositiveRowNum(sSnap?.sheet_row_num) !== null && sharedByRowNum.get(Number(sSnap.sheet_row_num))) ||
      null;
    if (!cur?.id) continue;

    const nextMonthlyValues = cur.monthly_values && typeof cur.monthly_values === "object" ? { ...cur.monthly_values } : {};
    for (const c of monthCols) {
      const ck = String(c);
      const val = sSnap.monthValuesByCol?.[ck];
      if (val === null || val === undefined) delete nextMonthlyValues[ck];
      else nextMonthlyValues[ck] = val;
    }

    const nextMonthlyYmValues =
      cur.monthly_ym_values && typeof cur.monthly_ym_values === "object" ? { ...cur.monthly_ym_values } : {};
    for (const ym of validMonthYms) {
      const val = sSnap.monthYmValuesByYm?.[ym];
      if (val === null || val === undefined) delete nextMonthlyYmValues[ym];
      else nextMonthlyYmValues[ym] = val;
    }

    const nextFyTotals = cur.fy_totals && typeof cur.fy_totals === "object" ? { ...cur.fy_totals } : {};
    if (sSnap.fyTotal === null || sSnap.fyTotal === undefined) delete nextFyTotals[String(totalCol)];
    else nextFyTotals[String(totalCol)] = sSnap.fyTotal;

    const mergeFyMap = (curMap, snapSubMap) => {
      const out = curMap && typeof curMap === "object" ? { ...curMap } : {};
      for (const k of Object.keys(out)) {
        if (isSnapshotMapKeyForBudgetFy_(k, { monthColSet, totalCol, monthYmSet, fyStartYm: fyCtx.fyStartYm })) {
          delete out[k];
        }
      }
      if (snapSubMap && typeof snapSubMap === "object") {
        for (const [k, v] of Object.entries(snapSubMap)) out[k] = v;
      }
      return out;
    };

    const nextRawScalars = cur.raw_scalars && typeof cur.raw_scalars === "object" ? { ...cur.raw_scalars } : {};
    if (Object.prototype.hasOwnProperty.call(sSnap, "pctByFyVal")) {
      const pctMap = nextRawScalars._pctByFy && typeof nextRawScalars._pctByFy === "object" ? { ...nextRawScalars._pctByFy } : {};
      pctMap[fyCtx.fyStartYm] = sSnap.pctByFyVal;
      nextRawScalars._pctByFy = pctMap;
    } else if (nextRawScalars._pctByFy && typeof nextRawScalars._pctByFy === "object") {
      const pctMap = { ...nextRawScalars._pctByFy };
      delete pctMap[fyCtx.fyStartYm];
      nextRawScalars._pctByFy = pctMap;
    }

    const patch = {
      monthly_values: nextMonthlyValues,
      monthly_ym_values: nextMonthlyYmValues,
      fy_totals: nextFyTotals,
      raw_scalars: nextRawScalars,
      custom_formulas: mergeFyMap(cur.custom_formulas, sSnap.customFormulasForFy),
      cell_notes: mergeFyMap(cur.cell_notes, sSnap.cellNotesForFy),
      field_formulas: mergeFyMap(cur.field_formulas, sSnap.fieldFormulasForFy),
      field_notes: mergeFyMap(cur.field_notes, sSnap.fieldNotesForFy),
    };
    const rn = Number(cur.sheet_row_num);
    if ((rn === 119 || rn === 142) && Object.prototype.hasOwnProperty.call(sSnap, "delivery_pct")) {
      patch.delivery_pct = sSnap.delivery_pct ?? 0;
    }
    if ((rn === 119 || rn === 142) && Object.prototype.hasOwnProperty.call(sSnap, "making_up_cos_pct")) {
      patch.making_up_cos_pct = sSnap.making_up_cos_pct ?? 0;
    }
    sharedUpdates.push({ id: cur.id, patch });
  }
  if (sharedUpdates.length > 0) {
    await persistBudgetItemUpdates(supabase, sbCtx.clientId, { toUpdate: sharedUpdates });
  }

  // 3. Restore budget_rollups slices, disable live sync for this FY, and re-lock
  const snapRollups = snap.rollups && typeof snap.rollups === "object" ? snap.rollups : {};
  const nowIso = new Date().toISOString();
  const cleanUser = String(userEmail || "").trim().slice(0, 160);

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    const existingAllRules = Array.isArray(prev.salaryIncreaseRules) ? prev.salaryIncreaseRules : [];
    const keptRules = existingAllRules.filter(
      (r) => r && typeof r === "object" && String(r.fyStartYm || "").trim() !== fyCtx.fyStartYm
    );
    const snapRules = Array.isArray(snapRollups.salaryIncreaseRules) ? snapRollups.salaryIncreaseRules : [];

    const existingBonuses = normalizeBudgetPlannedBonuses(prev.plannedBonuses);
    const keptBonuses = existingBonuses.filter((b) => {
      if (b.fyStartYm && b.fyStartYm === fyCtx.fyStartYm) return false;
      if (!b.fyStartYm && monthYmSet.has(b.periodYm)) return false;
      return true;
    });
    const snapBonuses = normalizeBudgetPlannedBonuses(snapRollups.plannedBonuses);

    const nextAssumedDc = normalizeAssumedDirectCostsByFy(prev.assumedDirectCostsByFy);
    if (snapRollups.assumedDirectCosts) nextAssumedDc[fyCtx.fyStartYm] = snapRollups.assumedDirectCosts;
    else delete nextAssumedDc[fyCtx.fyStartYm];

    const nextComm = normalizeBudgetCommissionsByFy(prev.commissionsAssumptionsByFy);
    if (snapRollups.commissionsAssumptions) nextComm[fyCtx.fyStartYm] = snapRollups.commissionsAssumptions;
    else delete nextComm[fyCtx.fyStartYm];

    const nextNonOp = normalizeBudgetNonOperatingByFy(prev.nonOperatingByFy);
    if (snapRollups.nonOperating) nextNonOp[fyCtx.fyStartYm] = snapRollups.nonOperating;
    else delete nextNonOp[fyCtx.fyStartYm];

    const nextSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
    if (nextSyncs[fyCtx.fyStartYm]) {
      nextSyncs[fyCtx.fyStartYm] = { ...nextSyncs[fyCtx.fyStartYm], enabled: false };
    }

    const nextLocks = normalizeBudgetLocksByFy(prev.budgetLocksByFy);
    const curLock = nextLocks[fyCtx.fyStartYm] || {};
    nextLocks[fyCtx.fyStartYm] = {
      ...curLock,
      locked: true,
      lockedAt: curLock.lastLockedAt || nowIso,
      lockedBy: curLock.lastLockedBy || cleanUser,
      lastLockedAt: curLock.lastLockedAt || nowIso,
      lastLockedBy: curLock.lastLockedBy || cleanUser,
    };

    const pruned = pruneBudgetSalaryRuleCells_(prev, { monthCols });
    const out = {
      ...prev,
      perFyListsEnabled: true,
      salaryIncreaseRules: [...keptRules, ...snapRules],
      plannedBonuses: normalizeBudgetPlannedBonuses([...keptBonuses, ...snapBonuses]),
      assumedDirectCostsByFy: nextAssumedDc,
      commissionsAssumptionsByFy: nextComm,
      nonOperatingByFy: nextNonOp,
      salarySyncByFy: nextSyncs,
      budgetLocksByFy: nextLocks,
    };
    if (pruned.changed) {
      out._salaryRuleCells = pruned.nextRuleCells;
      out._prevSalaryRuleCells = pruned.nextPrevRuleCells;
    }
    return out;
  });

  // 4. Restore budget temporary adjustments for this FY
  if (adjSt?.schemaReady) {
    const fyStartBounds = validMonthYms[0] || fyCtx.fyStartYm;
    const fyEndBounds = validMonthYms[validMonthYms.length - 1] || fyStartBounds;
    const firstYmd = `${fyStartBounds}-01`;
    const [ly, lm] = fyEndBounds.split("-").map(Number);
    const lastDay = Number.isInteger(ly) && Number.isInteger(lm) ? new Date(Date.UTC(ly, lm, 0)).getUTCDate() : 28;
    const lastYmd = `${fyEndBounds}-${String(lastDay).padStart(2, "0")}`;

    const { data: curAdjs } = await supabase
      .from("pulse_employee_adjustments")
      .select("id, fy_start_ym, start_date, end_date")
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "budget")
      .range(0, 999)
      .then((r) => r, () => ({ data: [] }));
    const toDeleteAdjIds = (Array.isArray(curAdjs) ? curAdjs : [])
      .filter((a) => {
        if (!a?.id) return false;
        const aFy = String(a.fy_start_ym || "").trim();
        if (aFy) return aFy === fyCtx.fyStartYm;
        return String(a.end_date || "") >= firstYmd && String(a.start_date || "") <= lastYmd;
      })
      .map((a) => a.id);
    if (toDeleteAdjIds.length > 0) {
      const { error: delAdjErr } = await supabase
        .from("pulse_employee_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteAdjIds);
      if (delAdjErr) {
        throw new Error(`pulse_employee_adjustments delete failed: ${delAdjErr.message}`);
      }
    }

    const snapAdjs = (Array.isArray(snap.adjustments) ? snap.adjustments : []).map((a) => ({
      id: a.id || crypto.randomUUID(),
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || a.client_name || "",
      scope: "budget",
      employee_id: null,
      budget_item_id: a.budget_item_id || null,
      sheet_row_num: a.sheet_row_num ?? null,
      fy_start_ym: fyCtx.fyStartYm,
      adjustment_type: a.adjustment_type,
      label: a.label || "",
      start_date: a.start_date,
      end_date: a.end_date,
      enabled: a.enabled !== false,
      config: a.config || {},
      note: a.note || "",
      created_by: a.created_by || cleanUser || "lock_revert",
    }));
    if (snapAdjs.length > 0) {
      const { error: insAdjErr } = await supabase.from("pulse_employee_adjustments").insert(snapAdjs);
      if (insAdjErr) throw new Error(`Failed restoring budget adjustments: ${insAdjErr.message}`);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: "Budget FY Reverted to Locked Snapshot",
    summary: `Reverted ${fyCtx.fyStartYm} budget to last locked snapshot and re-locked`,
    details: { fyStartYm: fyCtx.fyStartYm, userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: `Reverted ${fyCtx.fyStartYm} budget to the last locked snapshot and re-locked it.`,
    ...rebuilt,
  };
}

/**
 * Enables or disables per-FY Live Salaries synchronization (`Keep aligned with live salaries`).
 * When turning ON, immediately performs an initial full sync of employees, dividends,
 * salary increase rules, planned bonuses, and temporary adjustments for that FY.
 */
export async function setBudgetFySalaryLiveSync({
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  fyIdx = 0,
  fyStartYm = "",
  enabled = true,
  userEmail = "",
} = {}) {
  const { sbCtx, cleanClientId, cleanMasterId } = await resolveBudgetContext({
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const perFyRes = await ensurePerFyBudgetEnabledForClient(supabase, sbCtx);
  const { nbRow, ymLookups } = perFyRes;
  const fyCtx = resolveBudgetFyContext_(ymLookups, { fyIdx, fyStartYm });
  if (!ISO_YM_RE.test(fyCtx.fyStartYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  assertBudgetFyEditableFromRollups({
    rollups: nbRow?.budget_rollups || null,
    ymLookups,
    fyIdx: fyCtx.cleanFyIdx,
    fyStartYm: fyCtx.fyStartYm,
    touchesSalariesOrDividends: false,
  });

  const targetEnabled = Boolean(enabled);
  const cleanUser = String(userEmail || "").trim().slice(0, 160);
  const nowIso = new Date().toISOString();

  await persistBudgetRollupConfigPatch_(supabase, sbCtx, (prev) => {
    assertBudgetFyEditableFromRollups({
      rollups: prev,
      ymLookups,
      fyIdx: fyCtx.cleanFyIdx,
      fyStartYm: fyCtx.fyStartYm,
      touchesSalariesOrDividends: false,
    });
    const prevSyncs = normalizeBudgetSalarySyncByFy(prev.salarySyncByFy);
    const prevEntry = prevSyncs[fyCtx.fyStartYm] || {};
    return {
      ...prev,
      perFyListsEnabled: true,
      salarySyncByFy: {
        ...prevSyncs,
        [fyCtx.fyStartYm]: {
          enabled: targetEnabled,
          lastSyncedAt: targetEnabled ? nowIso : (prevEntry.lastSyncedAt || null),
          lastSyncedBy: targetEnabled ? cleanUser : (prevEntry.lastSyncedBy || ""),
        },
      },
    };
  });

  if (targetEnabled) {
    await syncBudgetFySalariesFromLive({
      supabase,
      sbCtx,
      fyStartYm: fyCtx.fyStartYm,
      fyIdx: fyCtx.cleanFyIdx,
      userEmail: cleanUser,
      throwIfLocked: true,
      updateLastSyncedMeta: true,
    });
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });

  const rebuilt = await rebuildBudgetViewPayload(sbCtx, cleanClientId, cleanMasterId);
  logPmaActivity(null, {
    clientName: sbCtx.clientName,
    category: "BUDGET",
    action: targetEnabled ? "Budget Live Salary Alignment Enabled" : "Budget Live Salary Alignment Disabled",
    summary: targetEnabled
      ? `Enabled live salary alignment for ${fyCtx.fyStartYm} and synced salaries/dividends`
      : `Disabled live salary alignment for ${fyCtx.fyStartYm}`,
    details: { fyStartYm: fyCtx.fyStartYm, enabled: targetEnabled, userEmail: cleanUser },
  }).catch(() => {});

  return {
    success: true,
    message: targetEnabled
      ? `Aligned ${fyCtx.fyStartYm} budget salaries, dividends, increases and bonuses with live salaries.`
      : `Turned off live salary alignment for ${fyCtx.fyStartYm}.`,
    ...rebuilt,
  };
}

export { resolveBudgetFyLabel_ };
