/**
 * ============================================================================
 * EMPLOYEE TEMPORARY ADJUSTMENTS & STATUTORY LEAVE SERVICE
 * (`services/employeeAdjustmentsService.js`)
 * ============================================================================
 * Manages dated temporary salary adjustments and UK statutory/enhanced leave
 * across both live `Salaries` (`scope = 'live'`) and `Budget` (`scope = 'budget'`),
 * client default maternity policy, Small Employers' Relief, and HMRC statutory
 * recovery actuals.
 *
 * Composes cleanly with permanent `salaryIncreaseRules`, `pulse_employee_bonuses`,
 * and Payroll Import actuals (never overwriting real payroll actuals).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import {
  checkEmployeeAdjustmentsSchemaStatus,
  isMissingEmployeeAdjustmentsSchemaError,
} from "./employeeAdjustmentsSchemaStatus.js";
import { logPmaActivity } from "./pmaLogger.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo, computeFyCalendar, computeDualFyCalendars } from "./tenantKeyInfoService.js";
import { assertBudgetFyEditableForClient } from "./budgetSalarySyncService.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import { convertSalariesColMapToSemanticMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  PROTOTYPE_KEYS,
  UUID_REGEX,
  applyNormalizedCellWrite_,
  mergePreservedOutOfWindowSalariesYmMap_,
  parseNumericOrDefault_,
} from "./relationalWorkspaceCore.js";
import {
  loadClientYmLookups_,
  resolveSemanticSalariesColMap_,
  hydrateEntityFormulasAndNotes_,
  readForecastOverrideMonths_,
  writeForecastOverrideMonths_,
  buildAutoCalculatedSalaryAmounts_,
  cloneSalariesLookupWithMonth_,
} from "./relationalWorkspaceInputsService.js";
import {
  isBudgetPerFyEnabled,
  normalizeBudgetCategoryName,
  resolveEffectiveSalaryForMonth,
} from "../utils/budgetCalcHelper.js";
import {
  ADJUSTMENT_TYPES,
  DEFAULT_MATERNITY_POLICY,
  computeEmployeeAdjustmentForMonth,
  describeAdjustmentShort,
  formatShortUkDate,
  normalizeAdjustmentConfig,
  normalizeMaternityPolicy,
  stripManagedAdjustmentNoteLines,
  mergeManagedAdjustmentNoteLines,
  validateAdjustmentDraft,
} from "../utils/salaryAdjustmentCore.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/employeeAdjustmentsService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const SALARIES_SUBCOL_KEYS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];
export const ADJUSTMENT_SELECT_COLS =
  "id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note, created_by, created_at, updated_at";
const EMPLOYEE_SELECT_COLS =
  "id, client_id, client_name, sort_order, sheet_row_num, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, monthly_forecasts, monthly_ym_forecasts, monthly_effective, monthly_ym_effective, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes";
const BUDGET_ITEM_SELECT_COLS =
  "id, client_id, sheet_row_num, section, fy_start_ym, name, equiv_salary, fte_salary, fte, pension_opt_in, start_date, end_date, delivery_pct, raw_scalars";

function round2_(val) {
  const r = Math.round((Number(val) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

export { stripManagedAdjustmentNoteLines, mergeManagedAdjustmentNoteLines };

async function fetchPagedList_(queryFactory, { ignoreMissingSchema = false } = {}) {
  const res = await fetchAllPagedRows(queryFactory);
  if (res?.error) {
    if (ignoreMissingSchema && isMissingEmployeeAdjustmentsSchemaError(res.error)) {
      return [];
    }
    throw new Error(res.error.message || "Failed loading adjustment records.");
  }
  return Array.isArray(res?.data) ? res.data : [];
}

function readClientStatutoryConfig_(tki) {
  const extra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const serRaw = String(
    extra.smallEmployersReliefEligible ?? tki?.small_employers_relief_eligible ?? "No"
  )
    .trim()
    .toLowerCase();
  return {
    smallEmployersReliefEligible: serRaw === "yes" || serRaw === "true" || serRaw === "1",
    defaultMaternityPolicy: normalizeMaternityPolicy(extra.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY),
  };
}

async function invalidateAdjustmentCaches_(sbCtx) {
  try {
    const { invalidateSalariesCache } = await import("./salariesService.js");
    await invalidateSalariesCache(sbCtx.masterSheetId, sbCtx.clientSheetId, { skipRecomputeFlush: true });
    await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, [
      "salaries",
      "budget",
      "outgoings",
      "views",
      "dashboard",
      "performance",
      "cash",
      "nbtofind",
    ]);
  } catch (err) {
    console.warn("Temporary adjustments cache invalidation warning:", err?.message);
  }
}

/**
 * Synchronizes all enabled `scope = 'live'` temporary adjustments onto `pulse_employees`
 * (7-column UK payroll taxes, `_forecastOverrideMonths`, and `[Temporary adjustment]` notes)
 * without overwriting real payroll actuals, manual base overrides, or one-off bonuses.
 */
export async function syncEmployeeTemporaryAdjustmentsToEmployees_({
  supabase = null,
  sbCtx,
  employees = null,
  adjustments = null,
  rules = null,
  ymLookups = null,
  tki = null,
  targetEmployeeIds = null,
  targetYms = null,
}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !sbCtx?.clientId) {
    return { updatedCount: 0, schemaReady: false, notesChanged: false, notesCleared: false };
  }

  const schemaStatus = await checkEmployeeAdjustmentsSchemaStatus(sb);
  if (!schemaStatus.schemaReady) {
    return { updatedCount: 0, schemaReady: false, notesChanged: false, notesCleared: false };
  }

  const targetEmpIdSet =
    Array.isArray(targetEmployeeIds) && targetEmployeeIds.length > 0
      ? new Set(targetEmployeeIds.map(String))
      : null;
  const targetYmSet =
    Array.isArray(targetYms) && targetYms.length > 0
      ? new Set(targetYms.map((y) => String(y || "").trim()).filter((y) => YM_RE.test(y)))
      : null;

  const [empList, resolvedLookups, resolvedTki, adjRows, resolvedRules] = await Promise.all([
    Array.isArray(employees)
      ? Promise.resolve(employees)
      : fetchPagedList_(() =>
          sb
            .from("pulse_employees")
            .select(EMPLOYEE_SELECT_COLS)
            .eq("client_id", sbCtx.clientId)
            .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        ),
    ymLookups ? Promise.resolve(ymLookups) : loadClientYmLookups_(sbCtx, sb),
    tki ? Promise.resolve(tki) : loadTenantKeyInfo(sbCtx.clientId, { supabase: sb }).catch(() => null),
    Array.isArray(adjustments)
      ? Promise.resolve(adjustments)
      : fetchPagedList_(
          () => {
            let q = sb
              .from("pulse_employee_adjustments")
              .select(ADJUSTMENT_SELECT_COLS)
              .eq("client_id", sbCtx.clientId)
              .eq("scope", "live")
              .eq("enabled", true)
              .order("start_date", { ascending: true });
            if (targetEmpIdSet && targetEmpIdSet.size === 1) {
              q = q.eq("employee_id", [...targetEmpIdSet][0]);
            }
            return q;
          },
          { ignoreMissingSchema: true }
        ),
    Array.isArray(rules)
      ? Promise.resolve(rules)
      : Promise.resolve(
          sb
            .from("pulse_nb_to_find")
            .select("salaries_rollups")
            .eq("client_id", sbCtx.clientId)
            .maybeSingle()
        ).then(
          (r) =>
            Array.isArray(r?.data?.salaries_rollups?.salaryIncreaseRules)
              ? r.data.salaries_rollups.salaryIncreaseRules
              : [],
          () => []
        ),
  ]);

  const fyCountFull = Math.max(
    3,
    Number(resolvedTki?.fy_count || resolvedTki?.key_info_extra?.fy_count || 3) || 3
  );
  const fyCalendar =
    computeDualFyCalendars(resolvedTki)?.pulseFyCalendar ||
    computeFyCalendar(resolvedTki?.fy_start_date, { fyCount: fyCountFull });
  let salLookup = resolvedLookups?.Salaries;
  if (!salLookup) {
    return { updatedCount: 0, schemaReady: true, notesChanged: false, notesCleared: false };
  }

  const { smallEmployersReliefEligible, defaultMaternityPolicy } = readClientStatutoryConfig_(resolvedTki);
  const adjByEmpId = new Map();
  for (const adj of adjRows || []) {
    if (!adj || adj.enabled === false) continue;
    if (String(adj.scope || "live").toLowerCase() !== "live") continue;
    if (!adj.employee_id) continue;
    const eid = String(adj.employee_id);
    if (targetEmpIdSet && !targetEmpIdSet.has(eid)) continue;
    if (!adjByEmpId.has(eid)) adjByEmpId.set(eid, []);
    adjByEmpId.get(eid).push(adj);
  }

  const nowIso = new Date().toISOString();
  let updatedCount = 0;
  let notesChanged = false;
  let notesCleared = false;
  const bonusResyncEmpIds = new Set();

  for (const emp of empList || []) {
    if (!emp?.id) continue;
    const empId = String(emp.id);
    if (targetEmpIdSet && !targetEmpIdSet.has(empId)) continue;
    if (emp.raw_scalars?._isSystemCommissionRow) continue;

    const empAdjustments = adjByEmpId.get(empId) || [];
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const forecastMap = readForecastOverrideMonths_(rawScalars);
    const hasExistingManaged = Object.values(forecastMap).some((m) => m && m.managedByTemporaryAdjustment);
    if (empAdjustments.length === 0 && !hasExistingManaged) continue;

    let monthlyOverrides = resolveSemanticSalariesColMap_(emp, "monthly_ym_overrides", "monthly_overrides", salLookup);
    const prevMonthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(emp, {
      entityType: "employee",
      ymLookup: salLookup,
    });
    const prevFieldNotes = emp.field_notes && typeof emp.field_notes === "object" ? { ...emp.field_notes } : {};

    const fteSalaryVal = parseNumericOrDefault_(emp.fte_salary ?? rawScalars["2"], 0);
    const fteVal = parseNumericOrDefault_(emp.fte ?? rawScalars["3"], 1);
    const startSerial = parseDateToExcelSerial(emp.start_date ?? rawScalars["4"]);
    const endSerial = parseDateToExcelSerial(emp.end_date ?? rawScalars["5"]);
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";
    const rowNum = Number(emp.sheet_row_num);
    const r0 = Number.isInteger(rowNum) && rowNum >= 4 && rowNum <= 53 ? rowNum - 1 : 3;

    const candidateYms = new Set();
    if (salLookup.baseYmToCol instanceof Map) {
      for (const ym of salLookup.baseYmToCol.keys()) {
        if (YM_RE.test(ym) && (!targetYmSet || targetYmSet.has(ym))) candidateYms.add(ym);
      }
    }
    for (const m of fyCalendar?.months || []) {
      if (m?.ym && YM_RE.test(m.ym) && (!targetYmSet || targetYmSet.has(m.ym))) candidateYms.add(m.ym);
    }
    for (const ym of Object.keys(forecastMap)) {
      if (forecastMap[ym]?.managedByTemporaryAdjustment && YM_RE.test(ym) && (!targetYmSet || targetYmSet.has(ym))) {
        candidateYms.add(ym);
      }
    }

    let empDirty = false;
    const outOfWindowSemUpdates = {};
    const outOfWindowSemDeletes = [];
    const outOfWindowNotes = {};

    for (const ym of [...candidateYms].sort()) {
      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      if (!mInfo) continue;

      const startColIdx =
        salLookup.baseYmToCol?.get(ym) ?? (Number.isInteger(mInfo?.index) ? 11 + mInfo.index * 7 : undefined);
      const inSheetWindow = Number.isInteger(startColIdx) && startColIdx >= 11 && startColIdx + 6 <= 263;
      if (inSheetWindow) {
        salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);
      }

      const curMeta = forecastMap[ym] || null;
      const hasExistingOv = inSheetWindow
        ? SALARIES_SUBCOL_KEYS.some((_, k) => {
            const colKey = String(startColIdx + k);
            const v = monthlyOverrides[colKey];
            const f = customFormulas[colKey];
            return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
          })
        : SALARIES_SUBCOL_KEYS.some((sk) => {
            const v = prevMonthlyYmOverrides[`${ym}:${sk}`];
            return v !== undefined && v !== null && String(v).trim() !== "";
          });

      // Never overwrite real payroll actuals or explicit manual base overrides
      if (hasExistingOv && !curMeta) continue;
      if (curMeta?.manualBaseSalary !== undefined && curMeta?.manualBaseSalary !== null) continue;
      if (curMeta?.hasOneOffBonus) {
        bonusResyncEmpIds.add(empId);
        continue;
      }

      let effectiveFteSalary = fteSalaryVal;
      if (Array.isArray(resolvedRules) && resolvedRules.length > 0 && fteSalaryVal !== 0) {
        const resRule = resolveEffectiveSalaryForMonth({
          baseEquivSalary: fteSalaryVal,
          employeeId: emp.id,
          sheetRow: Number.isInteger(rowNum) ? rowNum : null,
          monthStartSerial: mInfo.startSerial,
          rules: resolvedRules,
        });
        effectiveFteSalary = resRule.effectiveSalary;
      }

      const adjRes =
        empAdjustments.length > 0
          ? computeEmployeeAdjustmentForMonth({
              baseFteSalary: fteSalaryVal,
              effectiveFteSalary,
              fte: fteVal,
              empStartSerial: startSerial,
              empEndSerial: endSerial,
              monthMeta: mInfo,
              adjustments: empAdjustments,
              payrollTaxTables: resolvedTki?.payroll_tax_tables || {},
              smallEmployersReliefEligible,
              defaultMaternityPolicy,
            })
          : { hasAdjustment: false };

      if (adjRes?.hasAdjustment) {
        const amounts7 = buildAutoCalculatedSalaryAmounts_(
          adjRes.salary,
          { hasStudentLoan, hasPension, erPensionBaseSalary: adjRes.erPensionBaseSalary },
          resolvedTki?.payroll_tax_tables || {},
          mInfo.ukTaxYearCode || ""
        );
        const adjIds = (adjRes.activeAdjustments || []).map((a) => a.id).filter(Boolean);
        const adjTypes = (adjRes.activeAdjustments || []).map((a) => a.adjustment_type).filter(Boolean);
        const summaryLine =
          (adjRes.activeAdjustments || [])
            .map((a) => describeAdjustmentShort(a, defaultMaternityPolicy))
            .filter(Boolean)
            .join(", ") + (adjRes.phaseSummary ? ` — ${adjRes.phaseSummary}` : "");

        const prevNote = inSheetWindow
          ? String(cellNotes[String(startColIdx)] || prevFieldNotes[`ym:${ym}:salary`] || prevFieldNotes[`note:${ym}:salary`] || "")
          : String(prevFieldNotes[`ym:${ym}:salary`] || prevFieldNotes[`note:${ym}:salary`] || "");
        const nextNote = mergeManagedAdjustmentNoteLines(prevNote, summaryLine);

        const alreadyMatches =
          curMeta?.managedByTemporaryAdjustment === true &&
          JSON.stringify(curMeta?.adjustmentIds || []) === JSON.stringify(adjIds) &&
          String(curMeta?.phaseSummary || "") === String(adjRes.phaseSummary || "") &&
          Math.abs((Number(curMeta?.statutoryRecoveryAmount) || 0) - (adjRes.statutoryRecoveryAmount || 0)) <= 0.005 &&
          prevNote === nextNote &&
          amounts7.every((amt, k) => {
            const curV = inSheetWindow
              ? Number(monthlyOverrides[String(startColIdx + k)])
              : Number(prevMonthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`]);
            return Number.isFinite(curV) && Math.abs(curV - amt) <= 0.005;
          });

        if (!alreadyMatches) {
          if (inSheetWindow) {
            for (let k = 0; k < 7; k++) {
              const colIdx = startColIdx + k;
              applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
                preserveFormulaEscape: true,
              });
            }
            if (nextNote) cellNotes[String(startColIdx)] = nextNote;
            else delete cellNotes[String(startColIdx)];
          } else {
            for (let k = 0; k < 7; k++) {
              outOfWindowSemUpdates[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = amounts7[k];
            }
            outOfWindowNotes[`ym:${ym}:salary`] = nextNote;
            delete outOfWindowNotes[`note:${ym}:salary`];
          }
          if (nextNote !== prevNote) notesChanged = true;
          forecastMap[ym] = {
            salary: amounts7[0],
            managedByTemporaryAdjustment: true,
            adjustmentIds: adjIds,
            adjustmentTypes: adjTypes,
            phaseSummary: adjRes.phaseSummary || "",
            erPensionBaseSalary: adjRes.erPensionBaseSalary,
            statutoryRecoverableGross: adjRes.statutoryRecoverableGross || 0,
            statutoryRecoveryAmount: adjRes.statutoryRecoveryAmount || 0,
            updatedAt: nowIso,
          };
          empDirty = true;
        }
      } else if (curMeta?.managedByTemporaryAdjustment) {
        const prevNote = inSheetWindow
          ? String(cellNotes[String(startColIdx)] || prevFieldNotes[`ym:${ym}:salary`] || prevFieldNotes[`note:${ym}:salary`] || "")
          : String(prevFieldNotes[`ym:${ym}:salary`] || prevFieldNotes[`note:${ym}:salary`] || "");
        const cleanedNote = stripManagedAdjustmentNoteLines(prevNote);
        if (cleanedNote !== prevNote) {
          notesChanged = true;
          if (!cleanedNote) notesCleared = true;
        }
        if (inSheetWindow) {
          for (let k = 0; k < 7; k++) {
            const colIdx = startColIdx + k;
            applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, "", {
              preserveFormulaEscape: true,
            });
          }
          if (cleanedNote) cellNotes[String(startColIdx)] = cleanedNote;
          else delete cellNotes[String(startColIdx)];
        } else {
          for (const sk of SALARIES_SUBCOL_KEYS) {
            outOfWindowSemDeletes.push(`${ym}:${sk}`);
          }
          outOfWindowNotes[`ym:${ym}:salary`] = cleanedNote;
          delete outOfWindowNotes[`note:${ym}:salary`];
        }
        delete forecastMap[ym];
        empDirty = true;
      }
    }

    if (!empDirty) continue;

    writeForecastOverrideMonths_(rawScalars, forecastMap);
    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: emp.field_formulas,
        field_notes: emp.field_notes,
      },
      tabName: "Salaries",
      colToYm: salLookup.colToKey,
    });
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    for (const [nk, nv] of Object.entries(outOfWindowNotes)) {
      if (nv) nextFieldNotes[nk] = nv;
      else delete nextFieldNotes[nk];
    }
    let nextMonthlyYmOverrides = mergePreservedOutOfWindowSalariesYmMap_(
      emp.monthly_ym_overrides,
      convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
      salLookup.baseYmToCol
    );
    for (const delK of outOfWindowSemDeletes) {
      delete nextMonthlyYmOverrides[delK];
    }
    for (const [uk, uv] of Object.entries(outOfWindowSemUpdates)) {
      nextMonthlyYmOverrides[uk] = uv;
    }

    const { error: updErr } = await sb
      .from("pulse_employees")
      .update({
        monthly_overrides: monthlyOverrides,
        monthly_ym_overrides: nextMonthlyYmOverrides,
        raw_scalars: rawScalars,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: split.fieldFormulas,
        field_notes: nextFieldNotes,
      })
      .eq("id", emp.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) {
      throw new Error(`Failed syncing temporary adjustments for ${emp.employee_name || emp.id}: ${updErr.message}`);
    }
    updatedCount += 1;
  }

  return {
    updatedCount,
    schemaReady: true,
    notesChanged,
    notesCleared,
    bonusResyncEmpIds: [...bonusResyncEmpIds],
  };
}

async function resyncLiveEmployeeStack_(supabase, sbCtx, { targetEmployeeIds = null, targetYms = null } = {}) {
  const [{ data: nbMeta }, tki, ymLookups] = await Promise.all([
    Promise.resolve(
      supabase
        .from("pulse_nb_to_find")
        .select("salaries_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle()
    ).catch(() => ({ data: null })),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadClientYmLookups_(sbCtx, supabase),
  ]);
  const liveRules = Array.isArray(nbMeta?.salaries_rollups?.salaryIncreaseRules)
    ? nbMeta.salaries_rollups.salaryIncreaseRules
    : [];

  const { syncLiveSalaryIncreaseRulesToEmployees_ } = await import("./relationalWorkspaceInputsService.js");
  // syncLiveSalaryIncreaseRulesToEmployees_ runs salary rules -> temporary adjustments -> one-off bonuses
  const res = await syncLiveSalaryIncreaseRulesToEmployees_({
    supabase,
    sbCtx,
    rules: liveRules,
    ymLookups,
    tki,
    targetEmployeeIds,
  });

  // Ensure temporary adjustments also run for targetEmployeeIds even if liveRules is empty
  if (liveRules.length === 0) {
    const adjRes = await syncEmployeeTemporaryAdjustmentsToEmployees_({
      supabase,
      sbCtx,
      rules: [],
      ymLookups,
      tki,
      targetEmployeeIds,
      targetYms,
    });
    const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
    const bonusRes = await syncEmployeeOneOffBonusesToEmployees_({
      supabase,
      sbCtx,
      rules: [],
      ymLookups,
      tki,
      targetEmployeeIds,
      targetYms,
    });
    return {
      notesChanged: Boolean(adjRes?.notesChanged || bonusRes?.notesChanged),
      notesCleared: Boolean(adjRes?.notesCleared || bonusRes?.notesCleared),
    };
  }

  return {
    notesChanged: Boolean(res?.adjNotesChanged || res?.bonusNotesChanged),
    notesCleared: Boolean(res?.adjNotesCleared || res?.bonusNotesCleared),
  };
}

/**
 * Lists temporary salary adjustments + client statutory/maternity policy settings.
 */
export async function listClientEmployeeAdjustments({
  sbCtx,
  scope = "live",
  fyStartYm = "",
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !sbCtx?.clientId) {
    return {
      schemaReady: false,
      adjustments: [],
      smallEmployersReliefEligible: false,
      defaultMaternityPolicy: { ...DEFAULT_MATERNITY_POLICY },
      payrollTaxTables: {},
    };
  }

  const cleanScope = String(scope || "live").trim().toLowerCase() === "budget" ? "budget" : "live";
  const cleanFyYm = YM_RE.test(String(fyStartYm || "").trim()) ? String(fyStartYm).trim() : "";

  const [schemaStatus, tki] = await Promise.all([
    checkEmployeeAdjustmentsSchemaStatus(supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const { smallEmployersReliefEligible, defaultMaternityPolicy } = readClientStatutoryConfig_(tki);

  if (!schemaStatus.schemaReady) {
    return {
      schemaReady: false,
      adjustments: [],
      smallEmployersReliefEligible,
      defaultMaternityPolicy,
      payrollTaxTables: tki?.payroll_tax_tables || {},
    };
  }

  // Always return all adjustments for the requested scope so cross-FY temporary adjustments
  // stay visible and switching/saving on one FY never wipes other FYs' state in BudgetView.
  const rows = await fetchPagedList_(
    () =>
      supabase
        .from("pulse_employee_adjustments")
        .select(ADJUSTMENT_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("scope", cleanScope)
        .order("start_date", { ascending: true }),
    { ignoreMissingSchema: true }
  );

  let enrichedRows = rows;
  if (cleanScope === "budget" && rows.length > 0) {
    const budgetSalaryRows = await fetchPagedList_(
      () =>
        supabase
          .from("pulse_budget_items")
          .select("id, sheet_row_num, fy_start_ym, name")
          .eq("client_id", sbCtx.clientId)
          .eq("section", "salary"),
      { ignoreMissingSchema: true }
    );
    const nameById = new Map();
    const nameByFyRow = new Map();
    for (const b of budgetSalaryRows || []) {
      const bName = String(b?.name || "").trim();
      if (!bName) continue;
      if (b?.id) nameById.set(String(b.id), bName);
      const rNum = toPositiveRowNum(b?.sheet_row_num);
      if (rNum !== null) {
        nameByFyRow.set(`${String(b?.fy_start_ym || "").trim()}::${rNum}`, bName);
        if (!nameByFyRow.has(`::${rNum}`)) nameByFyRow.set(`::${rNum}`, bName);
      }
    }
    enrichedRows = rows.map((adj) => {
      const adjRn = toPositiveRowNum(adj.sheet_row_num);
      const resolvedName =
        (adj.budget_item_id && nameById.get(String(adj.budget_item_id))) ||
        (adjRn !== null
          ? nameByFyRow.get(`${String(adj.fy_start_ym || "").trim()}::${adjRn}`) ||
            nameByFyRow.get(`::${adjRn}`)
          : "") ||
        "";
      return resolvedName ? { ...adj, employee_name: resolvedName } : adj;
    });
  }

  return {
    schemaReady: true,
    adjustments: enrichedRows,
    smallEmployersReliefEligible,
    defaultMaternityPolicy,
    payrollTaxTables: tki?.payroll_tax_tables || {},
  };
}

/**
 * Creates or updates a single temporary salary adjustment (`live` or `budget`),
 * validates tenant ownership & overlap rules, syncs `pulse_employees` (for `live`),
 * recomputes the relational engine, and invalidates caches.
 */
export async function saveEmployeeAdjustment({
  sbCtx,
  scope = "live",
  adjustmentId = null,
  payload = /** @type {Record<string, any>} */ ({}),
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const schemaStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    const err = new Error(
      "Temporary salary adjustments database migration (0055) has not been applied yet."
    );
    err.statusCode = 503;
    throw err;
  }

  const cleanScope = String(scope || payload.scope || "live").trim().toLowerCase() === "budget" ? "budget" : "live";
  const adjType = String(payload.adjustmentType || payload.adjustment_type || "").trim();
  if (!Object.prototype.hasOwnProperty.call(ADJUSTMENT_TYPES, adjType)) {
    const err = new Error("Invalid temporary adjustment type.");
    err.statusCode = 400;
    throw err;
  }

  const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
  const { defaultMaternityPolicy } = readClientStatutoryConfig_(tki);

  const cleanId = adjustmentId && UUID_REGEX.test(String(adjustmentId).trim()) ? String(adjustmentId).trim() : null;
  const targetEmployeeId =
    cleanScope === "live"
      ? String(payload.employeeId || payload.employee_id || "").trim()
      : null;
  const targetBudgetItemId =
    cleanScope === "budget"
      ? String(payload.budgetItemId || payload.budget_item_id || "").trim()
      : null;

  if (cleanScope === "live" && !UUID_REGEX.test(targetEmployeeId || "")) {
    const err = new Error("A valid employee must be selected.");
    err.statusCode = 400;
    throw err;
  }
  if (cleanScope === "budget" && !UUID_REGEX.test(targetBudgetItemId || "")) {
    const err = new Error("A valid employee must be selected.");
    err.statusCode = 400;
    throw err;
  }

  // Ownership check + resolve sheet_row_num / fy_start_ym
  let resolvedSheetRow = null;
  let resolvedFyStartYm = YM_RE.test(String(payload.fyStartYm || payload.fy_start_ym || "").trim())
    ? String(payload.fyStartYm || payload.fy_start_ym).trim()
    : "";
  let targetName = "";

  if (cleanScope === "live") {
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, client_id, sheet_row_num, employee_name")
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetEmployeeId)
      .maybeSingle();
    if (empErr) throw new Error(`Failed verifying employee: ${empErr.message}`);
    if (!empRow?.id) {
      const err = new Error("Selected employee was not found for this client.");
      err.statusCode = 404;
      throw err;
    }
    resolvedSheetRow = toPositiveRowNum(empRow.sheet_row_num);
    targetName = String(empRow.employee_name || "").trim();
  } else {
    const { data: budRow, error: budErr } = await supabase
      .from("pulse_budget_items")
      .select("id, client_id, sheet_row_num, fy_start_ym, name")
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetBudgetItemId)
      .maybeSingle();
    if (budErr) throw new Error(`Failed verifying employee: ${budErr.message}`);
    if (!budRow?.id) {
      const err = new Error("Selected employee was not found for this client.");
      err.statusCode = 404;
      throw err;
    }
    resolvedSheetRow = toPositiveRowNum(budRow.sheet_row_num);
    if (!resolvedFyStartYm && YM_RE.test(String(budRow.fy_start_ym || "").trim())) {
      resolvedFyStartYm = String(budRow.fy_start_ym).trim();
    }
    targetName = String(budRow.name || "").trim();
    await assertBudgetFyEditableForClient(supabase, sbCtx, {
      fyStartYm: resolvedFyStartYm,
      touchesSalariesOrDividends: true,
    });
  }

  // Load existing adjustments for overlap validation
  const existingRows = await fetchPagedList_(() => {
    let q = supabase
      .from("pulse_employee_adjustments")
      .select(ADJUSTMENT_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("scope", cleanScope);
    if (cleanScope === "live") q = q.eq("employee_id", targetEmployeeId);
    else q = q.eq("budget_item_id", targetBudgetItemId);
    return q;
  });

  const normalizedConfig = normalizeAdjustmentConfig(adjType, payload.config || {}, defaultMaternityPolicy);
  const cleanLabel = sanitizeFormulaInput(String(payload.label || "").trim().slice(0, 120));
  const cleanNote = sanitizeFormulaInput(String(payload.note || "").trim().slice(0, 500));
  const startDate = String(payload.startDate || payload.start_date || "").trim();
  const endDate = String(payload.endDate || payload.end_date || "").trim();
  const enabled = payload.enabled !== false;

  const draft = {
    ...(cleanId ? { id: cleanId } : {}),
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || "",
    scope: cleanScope,
    employee_id: cleanScope === "live" ? targetEmployeeId : null,
    budget_item_id: cleanScope === "budget" ? targetBudgetItemId : null,
    sheet_row_num: resolvedSheetRow,
    fy_start_ym: cleanScope === "budget" ? resolvedFyStartYm : "",
    adjustment_type: adjType,
    label: cleanLabel || ADJUSTMENT_TYPES[adjType].label,
    start_date: startDate,
    end_date: endDate,
    enabled,
    config: normalizedConfig,
    note: cleanNote,
  };

  const validation = validateAdjustmentDraft(draft, existingRows);
  if (!validation.valid) {
    const err = new Error(validation.errors[0] || "Invalid temporary adjustment.");
    err.statusCode = 400;
    throw err;
  }

  let savedRow = null;
  if (cleanId) {
    const { data, error } = await supabase
      .from("pulse_employee_adjustments")
      .update({
        employee_id: draft.employee_id,
        budget_item_id: draft.budget_item_id,
        sheet_row_num: draft.sheet_row_num,
        fy_start_ym: draft.fy_start_ym,
        adjustment_type: draft.adjustment_type,
        label: draft.label,
        start_date: draft.start_date,
        end_date: draft.end_date,
        enabled: draft.enabled,
        config: draft.config,
        note: draft.note,
      })
      .eq("id", cleanId)
      .eq("client_id", sbCtx.clientId)
      .select(ADJUSTMENT_SELECT_COLS)
      .maybeSingle();
    if (error) throw new Error(`Failed updating temporary adjustment: ${error.message}`);
    if (!data?.id) {
      const err = new Error("Adjustment record not found.");
      err.statusCode = 404;
      throw err;
    }
    savedRow = data;
  } else {
    const { data, error } = await supabase
      .from("pulse_employee_adjustments")
      .insert({
        ...draft,
        created_by: String(sessionUser?.email || "").slice(0, 120),
      })
      .select(ADJUSTMENT_SELECT_COLS)
      .single();
    if (error) throw new Error(`Failed saving temporary adjustment: ${error.message}`);
    savedRow = data;
  }

  let notesChanged = false;
  let notesCleared = false;
  if (cleanScope === "live") {
    const affectedIds = [targetEmployeeId];
    const prevRow = cleanId ? existingRows.find((r) => r.id === cleanId) : null;
    if (prevRow?.employee_id && String(prevRow.employee_id) !== targetEmployeeId) {
      affectedIds.push(String(prevRow.employee_id));
    }
    const stackRes = await resyncLiveEmployeeStack_(supabase, sbCtx, { targetEmployeeIds: affectedIds });
    notesChanged = stackRes.notesChanged;
    notesCleared = stackRes.notesCleared;
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, [cleanScope === "budget" ? "Budget" : "Salaries"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    notesChangedTabs: notesChanged ? ["Salaries"] : [],
    ...(notesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: cleanScope === "budget" ? "BUDGET" : "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: cleanId ? "UPDATE_TEMP_ADJUSTMENT" : "CREATE_TEMP_ADJUSTMENT",
    summary: `${cleanId ? "Updated" : "Added"} ${ADJUSTMENT_TYPES[adjType].label.toLowerCase()} for ${targetName || "employee"} (${formatShortUkDate(startDate)} – ${formatShortUkDate(endDate)})`,
  }).catch(() => {});

  const listed = await listClientEmployeeAdjustments({
    sbCtx,
    scope: cleanScope,
    fyStartYm: cleanScope === "budget" ? resolvedFyStartYm : "",
  });

  return {
    success: true,
    adjustment: savedRow,
    ...listed,
  };
}

export async function toggleEmployeeAdjustment({
  sbCtx,
  adjustmentId,
  enabled,
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const cleanId = String(adjustmentId || "").trim();
  if (!UUID_REGEX.test(cleanId)) {
    const err = new Error("Valid adjustment identifier is required.");
    err.statusCode = 400;
    throw err;
  }

  const { data: existing, error: fetchErr } = await supabase
    .from("pulse_employee_adjustments")
    .select(ADJUSTMENT_SELECT_COLS)
    .eq("id", cleanId)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading adjustment: ${fetchErr.message}`);
  if (!existing?.id) {
    const err = new Error("Adjustment not found.");
    err.statusCode = 404;
    throw err;
  }

  if (existing.scope === "budget") {
    await assertBudgetFyEditableForClient(supabase, sbCtx, {
      fyStartYm: existing.fy_start_ym || "",
      touchesSalariesOrDividends: true,
    });
  }

  const nextEnabled = Boolean(enabled);
  if (nextEnabled) {
    const peers = await fetchPagedList_(() => {
      let q = supabase
        .from("pulse_employee_adjustments")
        .select(ADJUSTMENT_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("scope", existing.scope);
      if (existing.scope === "live") q = q.eq("employee_id", existing.employee_id);
      else q = q.eq("budget_item_id", existing.budget_item_id);
      return q;
    });
    const validation = validateAdjustmentDraft({ ...existing, enabled: true }, peers);
    if (!validation.valid) {
      const err = new Error(validation.errors[0] || "Cannot enable overlapping adjustment.");
      err.statusCode = 400;
      throw err;
    }
  }

  const { error: updErr } = await supabase
    .from("pulse_employee_adjustments")
    .update({ enabled: nextEnabled })
    .eq("id", cleanId)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed toggling adjustment: ${updErr.message}`);

  let notesChanged = false;
  let notesCleared = false;
  if (existing.scope === "live" && existing.employee_id) {
    const stackRes = await resyncLiveEmployeeStack_(supabase, sbCtx, {
      targetEmployeeIds: [String(existing.employee_id)],
    });
    notesChanged = stackRes.notesChanged;
    notesCleared = stackRes.notesCleared;
  }

  await commitDirectRelationalProjectionToEngine_(
    sbCtx,
    [existing.scope === "budget" ? "Budget" : "Salaries"],
    {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
      notesChangedTabs: notesChanged ? ["Salaries"] : [],
      ...(notesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
    }
  );
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: existing.scope === "budget" ? "BUDGET" : "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: "TOGGLE_TEMP_ADJUSTMENT",
    summary: `${nextEnabled ? "Enabled" : "Paused"} temporary adjustment "${existing.label || existing.adjustment_type}"`,
  }).catch(() => {});

  const listed = await listClientEmployeeAdjustments({
    sbCtx,
    scope: existing.scope,
    fyStartYm: existing.scope === "budget" ? existing.fy_start_ym : "",
  });
  return { success: true, ...listed };
}

export async function deleteEmployeeAdjustment({
  sbCtx,
  adjustmentId,
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const cleanId = String(adjustmentId || "").trim();
  if (!UUID_REGEX.test(cleanId)) {
    const err = new Error("Valid adjustment identifier is required.");
    err.statusCode = 400;
    throw err;
  }

  const { data: existing, error: fetchErr } = await supabase
    .from("pulse_employee_adjustments")
    .select(ADJUSTMENT_SELECT_COLS)
    .eq("id", cleanId)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading adjustment: ${fetchErr.message}`);
  if (!existing?.id) {
    const err = new Error("Adjustment not found.");
    err.statusCode = 404;
    throw err;
  }

  if (existing.scope === "budget") {
    await assertBudgetFyEditableForClient(supabase, sbCtx, {
      fyStartYm: existing.fy_start_ym || "",
      touchesSalariesOrDividends: true,
    });
  }

  const { error: delErr } = await supabase
    .from("pulse_employee_adjustments")
    .delete()
    .eq("id", cleanId)
    .eq("client_id", sbCtx.clientId);
  if (delErr) throw new Error(`Failed deleting adjustment: ${delErr.message}`);

  let notesChanged = false;
  let notesCleared = false;
  if (existing.scope === "live" && existing.employee_id) {
    const stackRes = await resyncLiveEmployeeStack_(supabase, sbCtx, {
      targetEmployeeIds: [String(existing.employee_id)],
    });
    notesChanged = stackRes.notesChanged;
    notesCleared = stackRes.notesCleared;
  }

  await commitDirectRelationalProjectionToEngine_(
    sbCtx,
    [existing.scope === "budget" ? "Budget" : "Salaries"],
    {
      skipPrimaryRelationalInputsSync: true,
      deferComparisonRecompute: true,
      notesChangedTabs: notesChanged ? ["Salaries"] : [],
      ...(notesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
    }
  );
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: existing.scope === "budget" ? "BUDGET" : "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: "DELETE_TEMP_ADJUSTMENT",
    summary: `Removed temporary adjustment "${existing.label || existing.adjustment_type}" (${formatShortUkDate(existing.start_date)} – ${formatShortUkDate(existing.end_date)})`,
  }).catch(() => {});

  const listed = await listClientEmployeeAdjustments({
    sbCtx,
    scope: existing.scope,
    fyStartYm: existing.scope === "budget" ? existing.fy_start_ym : "",
  });
  return { success: true, ...listed };
}

export async function saveClientDefaultMaternityPolicy({
  sbCtx,
  policy = {},
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const existingTki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
  const normalizedPolicy = normalizeMaternityPolicy(policy);
  const nextExtra = {
    ...(existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
      ? existingTki.key_info_extra
      : {}),
    defaultMaternityPolicy: normalizedPolicy,
  };

  const upRes = await upsertTenantKeyInfo(
    {
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || existingTki?.client_name || "",
      normalizedKey: existingTki?.normalized_key || "",
    },
    { key_info_extra: nextExtra },
    { supabase }
  );
  if (!upRes?.ok) {
    throw new Error(`Failed persisting default maternity policy (${upRes?.reason || "unknown"}).`);
  }

  // Resync any live adjustments using schemeMode === 'client_default'
  const stackRes = await resyncLiveEmployeeStack_(supabase, sbCtx, {});
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries", "Budget"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    notesChangedTabs: stackRes.notesChanged ? ["Salaries"] : [],
    ...(stackRes.notesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: "UPDATE_DEFAULT_MATERNITY_POLICY",
    summary: `Updated default maternity policy (${normalizedPolicy.schemeMode === "enhanced" ? `${normalizedPolicy.enhancedTiers.length} enhanced tier(s)` : "Statutory SMP"})`,
  }).catch(() => {});

  return {
    success: true,
    defaultMaternityPolicy: normalizedPolicy,
  };
}

export async function saveClientSmallEmployersRelief({
  sbCtx,
  eligible,
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const existingTki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
  const isSer = Boolean(eligible === true || String(eligible || "").trim().toLowerCase() === "yes");
  const nextExtra = {
    ...(existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
      ? existingTki.key_info_extra
      : {}),
    smallEmployersReliefEligible: isSer ? "Yes" : "No",
  };

  const upRes = await upsertTenantKeyInfo(
    {
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || existingTki?.client_name || "",
      normalizedKey: existingTki?.normalized_key || "",
    },
    { key_info_extra: nextExtra },
    { supabase }
  );
  if (!upRes?.ok) {
    throw new Error(`Failed persisting Small Employers' Relief setting (${upRes?.reason || "unknown"}).`);
  }

  const stackRes = await resyncLiveEmployeeStack_(supabase, sbCtx, {});
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries", "Budget"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
    notesChangedTabs: stackRes.notesChanged ? ["Salaries"] : [],
    ...(stackRes.notesCleared ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: "UPDATE_SMALL_EMPLOYERS_RELIEF",
    summary: `Set Small Employers' Relief eligibility to ${isSer ? "Yes (108.5%/109% recovery)" : "No (92% standard recovery)"}`,
  }).catch(() => {});

  return {
    success: true,
    smallEmployersReliefEligible: isSer,
  };
}

export async function saveStatutoryRecoveryActualDirect({
  sbCtx,
  monthKey,
  amount = 0,
  source = "manual",
  clear = false,
  sessionUser = null,
}) {
  const cleanYm = String(monthKey || "").trim();
  if (!YM_RE.test(cleanYm)) {
    const err = new Error("Invalid monthKey: expected YYYY-MM format.");
    err.statusCode = 400;
    throw err;
  }

  const isClearing = Boolean(clear);
  let numVal = 0;
  if (!isClearing) {
    /** @type {any} */
    const rawAmt = amount;
    if (rawAmt === "" || rawAmt === null || rawAmt === undefined) {
      const err = new Error("Statutory pay recovery amount is required (use 0 for none, or clear to revert to modelled).");
      err.statusCode = 400;
      throw err;
    }
    const cleaned = typeof rawAmt === "string" ? rawAmt.replace(/[£$€,\s]/g, "").trim() : rawAmt;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
      const err = new Error("Statutory pay recovery must be a valid amount between £0 and £1,000,000.");
      err.statusCode = 400;
      throw err;
    }
    numVal = round2_(parsed);
  }

  const supabase = getSupabaseAdmin();
  const { data: nbRow, error: nbLoadErr } = await supabase
    .from("pulse_nb_to_find")
    .select("id, salaries_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (nbLoadErr) {
    throw new Error(`Failed loading statutory recovery overrides: ${nbLoadErr.message}`);
  }

  const prevSalRollups =
    nbRow?.salaries_rollups && typeof nbRow.salaries_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRow.salaries_rollups))
      : { rowCount: 368, rows: {} };
  const prevMap =
    prevSalRollups.statutoryRecoveryActualsByYm && typeof prevSalRollups.statutoryRecoveryActualsByYm === "object"
      ? prevSalRollups.statutoryRecoveryActualsByYm
      : {};
  const nextMap = {};
  for (const [k, v] of Object.entries(prevMap)) {
    if (!PROTOTYPE_KEYS.has(k) && YM_RE.test(k)) {
      nextMap[k] = v;
    }
  }

  const cleanSource = String(source || "manual").trim().slice(0, 60) || "manual";
  if (isClearing) {
    delete nextMap[cleanYm];
  } else {
    nextMap[cleanYm] = {
      amount: numVal,
      source: cleanSource,
      updatedAt: new Date().toISOString(),
    };
  }
  prevSalRollups.statutoryRecoveryActualsByYm = nextMap;

  if (nbRow?.id) {
    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ salaries_rollups: prevSalRollups, updated_at: new Date().toISOString() })
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving statutory pay recovery actual: ${updErr.message}`);
  } else {
    const { error: upsErr } = await supabase
      .from("pulse_nb_to_find")
      .upsert(
        {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || "",
          salaries_rollups: prevSalRollups,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "client_id" }
      );
    if (upsErr) throw new Error(`Failed saving statutory pay recovery actual: ${upsErr.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: "SALARIES",
    userEmail: sessionUser?.email || "unknown",
    action: "SAVE_STATUTORY_RECOVERY_ACTUAL",
    summary: isClearing
      ? `Reverted statutory pay recovery for ${cleanYm} to modelled calculation`
      : `Saved actual statutory pay recovery (£${numVal.toFixed(2)}) for ${cleanYm}`,
  }).catch(() => {});

  return {
    success: true,
    monthKey: cleanYm,
    amount: isClearing ? null : numVal,
    cleared: isClearing,
    source: cleanSource,
    message: isClearing
      ? `Reverted statutory pay recovery for ${cleanYm} to modelled calculation.`
      : `Saved actual statutory pay recovery (£${numVal.toFixed(2)}) for ${cleanYm}.`,
  };
}

/**
 * Previews pulling temporary salary adjustments from live Salaries (`scope = 'live'`)
 * into the active Budget FY (`scope = 'budget'`), matching employees by normalized name.
 */
export async function previewPullLiveTemporaryAdjustments({
  sbCtx,
  fyIdx = 0,
  fyStartYm = "",
}) {
  const supabase = getSupabaseAdmin();
  const schemaStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    return {
      success: true,
      schemaReady: false,
      candidates: [],
      fyStartYm: String(fyStartYm || "").trim(),
      existingBudgetCount: 0,
    };
  }

  const [tki, ymLookups, liveEmps, budItems, allAdjs, nbRes] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    loadClientYmLookups_(sbCtx, supabase),
    fetchPagedList_(() =>
      supabase
        .from("pulse_employees")
        .select("id, sheet_row_num, employee_name, raw_scalars")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchPagedList_(() =>
      supabase
        .from("pulse_budget_items")
        .select(BUDGET_ITEM_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchPagedList_(() =>
      supabase
        .from("pulse_employee_adjustments")
        .select(ADJUSTMENT_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .order("start_date", { ascending: true })
    ),
    Promise.resolve(
      supabase
        .from("pulse_nb_to_find")
        .select("budget_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle()
    ).catch(() => ({ data: null })),
  ]);

  // bridge-36m-only: primary lookup uses 3-FY bridge columns G/V/AK; falls back to fyCalendar for FY4+
  const fyStartYms = [6, 21, 36].map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const cleanIdx = Number.isInteger(Number(fyIdx)) ? Math.max(0, Math.min(9, Number(fyIdx))) : 0;

  const perFyEnabled = isBudgetPerFyEnabled(budItems, nbRes?.data?.budget_rollups || null);
  const prevFyCount = Math.max(3, Number(tki?.fy_count || tki?.key_info_extra?.fy_count || cleanIdx + 1 || 3) || 3);
  const fyCalendar =
    computeDualFyCalendars(tki)?.pulseFyCalendar ||
    computeFyCalendar(tki?.fy_start_date, { fyCount: prevFyCount });
  const resolvedFyStartYm =
    YM_RE.test(String(fyStartYm || "").trim())
      ? String(fyStartYm).trim()
      : fyStartYms[cleanIdx] || fyCalendar?.months?.[cleanIdx * 12]?.ym || "";
  const fyIdxInCal = resolvedFyStartYm
    ? (fyCalendar?.months || []).findIndex((m) => m.ym === resolvedFyStartYm)
    : cleanIdx * 12;
  const fyStartMonth = fyIdxInCal >= 0 ? fyCalendar?.months?.[fyIdxInCal] : null;
  const fyEndMonth = fyIdxInCal >= 0 ? fyCalendar?.months?.[fyIdxInCal + 11] : null;
  const fyStartIso = fyStartMonth ? `${fyStartMonth.ym}-01` : "";
  const fyEndIso = fyEndMonth
    ? `${fyEndMonth.ym}-${String(fyEndMonth.daysInMonth).padStart(2, "0")}`
    : "";

  const liveById = new Map();
  for (const e of liveEmps || []) {
    if (e?.id && !e?.raw_scalars?._isSystemCommissionRow) liveById.set(String(e.id), e);
  }

  const budgetSalaryByNormName = new Map();
  for (const b of budItems || []) {
    const rn = Number(b?.sheet_row_num);
    if (!(b?.section === "salary" || b?.section === "salaries" || (Number.isInteger(rn) && rn >= 58 && rn <= 112))) {
      continue;
    }
    if (perFyEnabled && resolvedFyStartYm && String(b?.fy_start_ym || "").trim() !== resolvedFyStartYm) {
      continue;
    }
    const nm = String(b?.name || "").trim();
    if (!nm) continue;
    const norm = normalizeBudgetCategoryName(nm);
    if (norm && !budgetSalaryByNormName.has(norm)) budgetSalaryByNormName.set(norm, b);
  }

  const liveAdjs = (allAdjs || []).filter((a) => String(a?.scope || "live").toLowerCase() === "live");
  const existingBudAdjs = (allAdjs || []).filter(
    (a) =>
      String(a?.scope || "").toLowerCase() === "budget" &&
      (!perFyEnabled || !resolvedFyStartYm || String(a?.fy_start_ym || "").trim() === resolvedFyStartYm)
  );

  const existingBudKeySet = new Set(
    existingBudAdjs.map(
      (a) => `${a.budget_item_id}::${a.adjustment_type}::${a.start_date}::${a.end_date}`
    )
  );

  const candidates = liveAdjs.map((adj) => {
    const liveEmp = adj.employee_id ? liveById.get(String(adj.employee_id)) : null;
    const empName = String(liveEmp?.employee_name || "").trim();
    const normName = empName ? normalizeBudgetCategoryName(empName) : "";
    const budMatch = normName ? budgetSalaryByNormName.get(normName) || null : null;
    const overlapsTargetFy =
      !fyStartIso || !fyEndIso ? true : adj.start_date <= fyEndIso && adj.end_date >= fyStartIso;
    const alreadyExists = Boolean(
      budMatch?.id &&
        existingBudKeySet.has(
          `${budMatch.id}::${adj.adjustment_type}::${adj.start_date}::${adj.end_date}`
        )
    );
    const canPull = Boolean(budMatch?.id && adj.enabled !== false);
    let reason = "";
    if (!budMatch?.id) reason = "Employee not found in this budget year";
    else if (adj.enabled === false) reason = "Paused in live salaries";
    else if (alreadyExists) reason = "Already in this budget year";
    else if (!overlapsTargetFy) reason = "Outside this financial year's date range";

    return {
      sourceAdjustmentId: adj.id,
      employeeName: empName || "Unnamed employee",
      budgetItemId: budMatch?.id || null,
      budgetSheetRow: toPositiveRowNum(budMatch?.sheet_row_num),
      adjustmentType: adj.adjustment_type,
      label: adj.label,
      startDate: adj.start_date,
      endDate: adj.end_date,
      enabled: adj.enabled !== false,
      overlapsTargetFy,
      alreadyExists,
      canPull,
      reason,
    };
  });

  return {
    success: true,
    schemaReady: true,
    fyStartYm: resolvedFyStartYm,
    existingBudgetCount: existingBudAdjs.length,
    candidates,
  };
}

export async function applyPullLiveTemporaryAdjustments({
  sbCtx,
  fyIdx = 0,
  fyStartYm = "",
  selectedIds = [],
  replaceExisting = false,
  sessionUser = null,
}) {
  const supabase = getSupabaseAdmin();
  const preview = await previewPullLiveTemporaryAdjustments({ sbCtx, fyIdx, fyStartYm });
  await assertBudgetFyEditableForClient(supabase, sbCtx, {
    fyIdx,
    fyStartYm: preview.fyStartYm || fyStartYm || "",
    touchesSalariesOrDividends: true,
  });
  if (!preview.schemaReady) {
    const err = new Error(
      "Temporary salary adjustments database migration (0055) has not been applied yet."
    );
    err.statusCode = 503;
    throw err;
  }

  const selectedSet = new Set(
    (Array.isArray(selectedIds) ? selectedIds : []).map((id) => String(id || "").trim()).filter(Boolean)
  );
  const allLiveAdjs = await fetchPagedList_(() =>
    supabase
      .from("pulse_employee_adjustments")
      .select(ADJUSTMENT_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "live")
  );
  const liveById = new Map((allLiveAdjs || []).map((a) => [String(a.id), a]));

  const targetFyYm = preview.fyStartYm || "";
  if (replaceExisting) {
    let delQ = supabase
      .from("pulse_employee_adjustments")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("scope", "budget");
    if (targetFyYm) delQ = delQ.eq("fy_start_ym", targetFyYm);
    const { error: delErr } = await delQ;
    if (delErr) throw new Error(`Failed clearing existing budget adjustments: ${delErr.message}`);
  }

  const existingBudgetPeers = replaceExisting
    ? []
    : await fetchPagedList_(() => {
        let q = supabase
          .from("pulse_employee_adjustments")
          .select(ADJUSTMENT_SELECT_COLS)
          .eq("client_id", sbCtx.clientId)
          .eq("scope", "budget");
        if (targetFyYm) q = q.eq("fy_start_ym", targetFyYm);
        return q;
      });

  const rowsToInsert = [];
  const skipped = [];
  for (const cand of preview.candidates || []) {
    if (!selectedSet.has(String(cand.sourceAdjustmentId))) continue;
    if (!cand.canPull || !cand.budgetItemId) {
      skipped.push({ employeeName: cand.employeeName, reason: cand.reason || "Cannot pull" });
      continue;
    }
    if (!replaceExisting && cand.alreadyExists) {
      skipped.push({ employeeName: cand.employeeName, reason: "Already present" });
      continue;
    }
    const src = liveById.get(String(cand.sourceAdjustmentId));
    if (!src) continue;
    const candidateDraft = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      scope: "budget",
      employee_id: null,
      budget_item_id: cand.budgetItemId,
      sheet_row_num: cand.budgetSheetRow,
      fy_start_ym: targetFyYm,
      adjustment_type: src.adjustment_type,
      label: src.label || ADJUSTMENT_TYPES[src.adjustment_type]?.label || "",
      start_date: src.start_date,
      end_date: src.end_date,
      enabled: true,
      config: src.config || {},
      note: src.note || "",
      created_by: String(sessionUser?.email || "").slice(0, 120),
    };
    const check = validateAdjustmentDraft(candidateDraft, [...existingBudgetPeers, ...rowsToInsert]);
    if (!check.valid) {
      skipped.push({ employeeName: cand.employeeName, reason: check.errors[0] || "Overlaps existing" });
      continue;
    }
    rowsToInsert.push(candidateDraft);
  }

  if (rowsToInsert.length > 0) {
    const { error: insErr } = await supabase.from("pulse_employee_adjustments").insert(rowsToInsert);
    if (insErr) throw new Error(`Failed pulling temporary adjustments: ${insErr.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  await invalidateAdjustmentCaches_(sbCtx);

  await logPmaActivity({
    clientName: sbCtx.clientName || "Client",
    category: "BUDGET",
    userEmail: sessionUser?.email || "unknown",
    action: "PULL_LIVE_TEMP_ADJUSTMENTS",
    summary: `Pulled ${rowsToInsert.length} temporary adjustment(s) from live salaries into budget${targetFyYm ? ` (${targetFyYm})` : ""}`,
  }).catch(() => {});

  const listed = await listClientEmployeeAdjustments({
    sbCtx,
    scope: "budget",
    fyStartYm: targetFyYm,
  });

  return {
    success: true,
    pulledCount: rowsToInsert.length,
    skipped,
    ...listed,
  };
}
