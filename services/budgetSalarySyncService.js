/**
 * ============================================================================
 * BUDGET <-> LIVE SALARIES SYNCHRONIZATION SERVICE
 * (`services/budgetSalarySyncService.js`)
 * ============================================================================
 * Handles:
 *   1. Ensuring `perFyListsEnabled` before per-FY locking or live sync.
 *   2. Syncing an unlocked Budget FY (`Keep aligned with live salaries`) from
 *      Live Salaries:
 *        - Employees (`58..112`, excl. `_isSystemCommissionRow`)
 *        - Dividends (`Outgoings` R118 -> `Budget` R119 for that FY's 12 months)
 *        - Salary increase rules (`salaries_rollups.salaryIncreaseRules`)
 *        - One-off bonuses (`pulse_employee_bonuses` -> `plannedBonuses`)
 *        - Temporary salary adjustments / statutory leave (`pulse_employee_adjustments`)
 *   3. Fast-path auto-sync hook inside `recalculateClientPureRelational` when
 *      `"salaries"` or `"outgoings"` recalculates.
 *   4. Shared rule/employee name mapping helpers for bidirectional cross-apply.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { loadClientEmployeeTermsBundle } from "./employeeTermsAndDividendsSchemaStatus.js";
import { isMissingEmployeeBonusesSchemaError } from "./employeeBonusesSchemaStatus.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import {
  applyNormalizedCellWrite_,
  hydrateEntityFormulasAndNotes_,
  loadClientYmLookups_,
  mergePreservedOutOfWindowYmMap_,
  parseDeliveryFraction_,
  parseNumericOrDefault_,
  resolveSemanticMonthlyColMap_,
} from "./relationalWorkspaceService.js";
import { convertColMapToYmMap, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { sanitizeFormulaInput, stripSheetTextEscape } from "../utils/helpers.js";
import { matchBonusNameToEmployees } from "../utils/salaryBonusImport.js";
import { ADJUSTMENT_TYPES, validateAdjustmentDraft } from "../utils/salaryAdjustmentCore.js";
import {
  formatBudgetDateDMmmYy,
  isBudgetPerFyEnabled,
  isBudgetSalaryParityFy,
  isBudgetSalaryTemplateFormula,
  isPerFyBudgetSection,
  normalizeBudgetCategoryName,
  normalizeBudgetLocksByFy,
  normalizeBudgetPlannedBonuses,
  normalizeBudgetSalarySyncByFy,
  parseBudgetDateToSerial,
  parsePensionOptInFlag,
  resolveBudgetSalaryFields,
} from "../utils/budgetCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/budgetSalarySyncService.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_YM_RE = /^\d{4}-\d{2}$/;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function resolveBudFyStartYmsFromLookups_(ymLookups) {
  const out = [];
  const colToYm = ymLookups?.Budget?.colToYm;
  for (let fy = 0; fy < 15; fy++) {
    const c = 6 + fy * 15;
    const ym = colToYm ? String(colToYm.get(c) || "").trim() : "";
    if (ym) out.push(ym);
    else if (fy < 3) out.push("");
    else break;
  }
  return out;
}

export async function fetchAllClientBudgetRows_(supabase, clientId) {
  const { schemaReady } = await checkBudgetSalaryParitySchemaStatus(supabase);
  const selectCols = schemaReady
    ? "id, client_id, client_name, section, sort_order, sheet_row_num, fy_start_ym, name, equiv_salary, fte_salary, fte, pension_opt_in, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes"
    : "id, client_id, client_name, section, sort_order, sheet_row_num, fy_start_ym, name, equiv_salary, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes";
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_budget_items")
      .select(selectCols)
      .eq("client_id", clientId)
      .order("sheet_row_num", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed loading Budget items: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

/**
 * Lazily promotes a legacy shared-list client (`perFyListsEnabled = false`) to
 * per-FY budget lists by tagging existing `salary`/`contractor`/`expense` rows
 * onto FY1 and cloning them into FY2/FY3 so FY locking and live-salary sync stay
 * strictly isolated per financial year without altering historical values.
 */
export async function ensurePerFyBudgetEnabledForClient(
  supabase,
  sbCtx,
  { existingRows = null, nbRow = null, ymLookups = null } = {}
) {
  const [budRows, initialNb, lookups, paritySchema] = await Promise.all([
    Array.isArray(existingRows) ? Promise.resolve(existingRows) : fetchAllClientBudgetRows_(supabase, sbCtx.clientId),
    nbRow !== null && nbRow !== undefined
      ? Promise.resolve(nbRow)
      : supabase
          .from("pulse_nb_to_find")
          .select("id, budget_rollups, salaries_rollups")
          .eq("client_id", sbCtx.clientId)
          .maybeSingle()
          .then((r) => r?.data || null, () => null),
    ymLookups ? Promise.resolve(ymLookups) : loadClientYmLookups_(sbCtx, supabase),
    checkBudgetSalaryParitySchemaStatus(supabase),
  ]);

  let loadedNb = initialNb;
  const prevRollups =
    loadedNb?.budget_rollups && typeof loadedNb.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(loadedNb.budget_rollups))
      : { rowCount: 260, rows: {} };

  if (isBudgetPerFyEnabled(budRows, prevRollups)) {
    return {
      perFyEnabled: true,
      migrated: false,
      budRows,
      nbRow: loadedNb,
      ymLookups: lookups,
    };
  }

  const fyStartYms = resolveBudFyStartYmsFromLookups_(lookups);
  const fy0StartYm = fyStartYms[0] || "";
  if (!ISO_YM_RE.test(fy0StartYm)) {
    return {
      perFyEnabled: false,
      migrated: false,
      budRows,
      nbRow: loadedNb,
      ymLookups: lookups,
    };
  }

  const paritySchemaReady = Boolean(paritySchema?.schemaReady);
  const toUpdate = [];
  const toInsert = [];
  const clonedRowsAll = [];

  for (const r of budRows) {
    if (!r) continue;
    const rn = Number(r.sheet_row_num);
    if (!isPerFyBudgetSection(r.section, Number.isInteger(rn) ? rn : null)) continue;
    if (String(r.fy_start_ym || "").trim()) continue;
    if (r.id) {
      toUpdate.push({ id: r.id, patch: { fy_start_ym: fy0StartYm } });
    }
    r.fy_start_ym = fy0StartYm;
    for (let fyIdx = 1; fyIdx <= 2; fyIdx++) {
      const cloneFyYm = fyStartYms[fyIdx];
      if (!ISO_YM_RE.test(cloneFyYm)) continue;
      const newId = crypto.randomUUID();
      const rowPayload = {
        id: newId,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || r.client_name || "",
        section: r.section,
        sort_order: r.sort_order,
        sheet_row_num: r.sheet_row_num,
        fy_start_ym: cloneFyYm,
        name: r.name || "",
        equiv_salary: r.equiv_salary || 0,
        ...(paritySchemaReady
          ? {
              fte_salary: r.fte_salary ?? r.equiv_salary ?? 0,
              fte: r.fte ?? 1,
              pension_opt_in: r.pension_opt_in !== false,
            }
          : {}),
        start_date: r.start_date || "",
        end_date: r.end_date || "",
        delivery_pct: r.delivery_pct || 0,
        making_up_cos_pct: r.making_up_cos_pct || 0,
        monthly_values: r.monthly_values ? { ...r.monthly_values } : {},
        monthly_ym_values: r.monthly_ym_values ? { ...r.monthly_ym_values } : {},
        fy_totals: r.fy_totals ? { ...r.fy_totals } : {},
        raw_scalars: r.raw_scalars ? { ...r.raw_scalars } : {},
        custom_formulas: r.custom_formulas ? { ...r.custom_formulas } : {},
        cell_notes: r.cell_notes ? { ...r.cell_notes } : {},
        field_formulas: r.field_formulas ? { ...r.field_formulas } : {},
        field_notes: r.field_notes ? { ...r.field_notes } : {},
      };
      toInsert.push(rowPayload);
      clonedRowsAll.push(rowPayload);
    }
  }

  for (let i = 0; i < toUpdate.length; i += 25) {
    const slice = toUpdate.slice(i, i + 25);
    const res = await Promise.all(
      slice.map(({ id, patch }) =>
        supabase
          .from("pulse_budget_items")
          .update(patch)
          .eq("id", id)
          .eq("client_id", sbCtx.clientId)
      )
    );
    const failed = res.find((x) => x.error)?.error;
    if (failed) throw new Error(`Failed migrating Budget items to per-FY lists: ${failed.message}`);
  }
  if (toInsert.length > 0) {
    for (let i = 0; i < toInsert.length; i += 100) {
      const slice = toInsert.slice(i, i + 100);
      const { error: insErr } = await supabase.from("pulse_budget_items").insert(slice);
      if (insErr) throw new Error(`Failed cloning Budget items per FY: ${insErr.message}`);
    }
  }

  const prevRules = Array.isArray(prevRollups.salaryIncreaseRules) ? prevRollups.salaryIncreaseRules : [];
  const taggedRules = prevRules.map((rule) =>
    rule && typeof rule === "object" && !String(rule.fyStartYm || "").trim()
      ? { ...rule, fyStartYm: fy0StartYm }
      : rule
  );
  const nextRollups = {
    ...prevRollups,
    perFyListsEnabled: true,
    salaryIncreaseRules: taggedRules,
  };

  if (loadedNb?.id) {
    const { error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", loadedNb.id)
      .eq("client_id", sbCtx.clientId);
    if (nbErr) throw new Error(`Failed updating per-FY budget flag: ${nbErr.message}`);
    loadedNb.budget_rollups = nextRollups;
  } else {
    const { data: insertedNb, error: insNbErr } = await supabase
      .from("pulse_nb_to_find")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        use_targets: "No",
        use_budget_for_targets: "No",
        direct_costs_pct: "0%",
        budget_rollups: nextRollups,
      })
      .select("id, budget_rollups, salaries_rollups")
      .single();
    if (insNbErr) throw new Error(`Failed creating Budget config row: ${insNbErr.message}`);
    loadedNb = insertedNb;
  }

  return {
    perFyEnabled: true,
    migrated: true,
    budRows: [...budRows, ...clonedRowsAll],
    nbRow: loadedNb,
    ymLookups: lookups,
  };
}

/**
 * Maps salary increase rules from a source employee set (`live` or `budget`)
 * onto a target employee list by normalized employee name + alias fallback.
 */
export function mapSalaryIncreaseRulesToEmployees({
  rules = [],
  targetFyStartYm = "",
  sourceEmployeesById = new Map(),
  sourceEmployeesByRow = new Map(),
  targetEmployees = [],
  aliases = {},
  convertFteToEquiv = false,
  convertEquivToFte = false,
  newIds = true,
} = {}) {
  const targetByNorm = new Map();
  const targetMatchList = [];
  for (const t of targetEmployees || []) {
    if (!t) continue;
    const nm = String(t.name || t.employee_name || "").trim();
    if (!nm) continue;
    const norm = normalizeBudgetCategoryName(nm);
    const meta = {
      id: t.id ? String(t.id) : null,
      sheetRow: toPositiveRowNum(t.sheet_row_num),
      name: nm,
      fte: t.fte !== null && t.fte !== undefined && t.fte !== "" ? Number(t.fte) || 1 : 1,
    };
    if (norm && !targetByNorm.has(norm)) targetByNorm.set(norm, meta);
    targetMatchList.push({ id: meta.id, employee_name: nm, sheet_row_num: meta.sheetRow, _meta: meta });
  }
  const targetById = new Map(targetMatchList.filter((m) => m.id).map((m) => [m.id, m._meta]));

  const resolveTargetEmp = (srcEmp, fallbackName = "") => {
    const rawName = String(srcEmp?.employee_name || srcEmp?.name || fallbackName || "").trim();
    if (!rawName) return null;
    const norm = normalizeBudgetCategoryName(rawName);
    if (norm && targetByNorm.has(norm)) return targetByNorm.get(norm);
    const m = matchBonusNameToEmployees(rawName, targetMatchList, aliases || {});
    if (m?.matchedEmployeeId && targetById.has(String(m.matchedEmployeeId))) {
      return targetById.get(String(m.matchedEmployeeId));
    }
    return null;
  };

  const mapped = [];
  const unmatched = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || typeof r !== "object") continue;
    const scope = String(r.scope || "employee").trim().toLowerCase() === "all" ? "all" : "employee";
    const adjustmentType = String(r.adjustmentType || "pct").trim().toLowerCase();
    const rawVal = Number(r.value) || 0;
    const nextRule = {
      id: newIds ? crypto.randomUUID() : (String(r.id || "").trim() || crypto.randomUUID()),
      ...(targetFyStartYm ? { fyStartYm: targetFyStartYm } : {}),
      scope,
      employeeId: null,
      sheetRow: null,
      employeeName: "",
      excludedEmployeeIds: [],
      excludedSheetRows: [],
      excludedEmployeeNames: [],
      adjustmentType,
      value: rawVal,
      effectiveDate: String(r.effectiveDate || "").trim(),
      label: String(r.label || "").trim(),
      enabled: r.enabled !== false,
      createdAt: r.createdAt || new Date().toISOString(),
    };

    if (scope === "employee") {
      const srcEmp =
        (r.employeeId && sourceEmployeesById.get(String(r.employeeId))) ||
        (toPositiveRowNum(r.sheetRow) !== null && sourceEmployeesByRow.get(Number(r.sheetRow))) ||
        null;
      const srcName = String(srcEmp?.employee_name || srcEmp?.name || r.employeeName || "").trim();
      const target = resolveTargetEmp(srcEmp, r.employeeName);
      if (!target) {
        unmatched.push(srcName || "Unknown employee");
        continue;
      }
      const fte =
        srcEmp && srcEmp.fte !== null && srcEmp.fte !== undefined && srcEmp.fte !== ""
          ? Number(srcEmp.fte)
          : target.fte || 1;
      let val = rawVal;
      if (
        convertFteToEquiv &&
        (adjustmentType === "fixed" || adjustmentType === "target_salary") &&
        Number.isFinite(fte) &&
        fte > 0 &&
        Math.abs(fte - 1) > 1e-6
      ) {
        val = round2(rawVal * fte);
      } else if (
        convertEquivToFte &&
        (adjustmentType === "fixed" || adjustmentType === "target_salary") &&
        Number.isFinite(fte) &&
        fte > 0 &&
        Math.abs(fte - 1) > 1e-6
      ) {
        val = round2(rawVal / fte);
      }
      nextRule.employeeId = target.id;
      nextRule.sheetRow = target.sheetRow;
      nextRule.employeeName = target.name;
      nextRule.value = val;
      mapped.push(nextRule);
      continue;
    }

    const exclIds = [];
    const exclRows = [];
    const exclNames = [];
    const seenNorm = new Set();
    const tryAddExcl = (srcEmp, fallbackName = "") => {
      const nm = String(srcEmp?.employee_name || srcEmp?.name || fallbackName || "").trim();
      if (!nm) return;
      const norm = normalizeBudgetCategoryName(nm);
      if (seenNorm.has(norm)) return;
      seenNorm.add(norm);
      const t = resolveTargetEmp(srcEmp, fallbackName);
      if (t) {
        if (t.id && !exclIds.includes(t.id)) exclIds.push(t.id);
        if (Number.isInteger(t.sheetRow) && !exclRows.includes(t.sheetRow)) exclRows.push(t.sheetRow);
        if (!exclNames.includes(t.name)) exclNames.push(t.name);
      }
    };
    for (const eid of Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : []) {
      tryAddExcl(sourceEmployeesById.get(String(eid)));
    }
    for (const sr of Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : []) {
      const srNum = toPositiveRowNum(sr);
      if (srNum !== null) tryAddExcl(sourceEmployeesByRow.get(srNum));
    }
    for (const nm of Array.isArray(r.excludedEmployeeNames) ? r.excludedEmployeeNames : []) {
      tryAddExcl(null, nm);
    }
    nextRule.excludedEmployeeIds = exclIds;
    nextRule.excludedSheetRows = exclRows;
    nextRule.excludedEmployeeNames = exclNames;
    mapped.push(nextRule);
  }

  return { mapped, unmatched };
}

/**
 * Synchronizes an unlocked Budget FY (`employees`, `Dividends` row 119,
 * `salaryIncreaseRules`, `plannedBonuses`, and `temporaryAdjustments`)
 * directly from Live Salaries (`pulse_employees`, `Outgoings` R118,
 * `salaries_rollups`, `pulse_employee_bonuses`, `pulse_employee_adjustments`).
 */
export async function syncBudgetFySalariesFromLive({
  supabase = undefined,
  sbCtx = undefined,
  fyStartYm = "",
  fyIdx = null,
  userEmail = "",
  throwIfLocked = false,
  updateLastSyncedMeta = true,
} = {}) {
  const adminSb = supabase || getSupabaseAdmin();
  if (!adminSb || !sbCtx?.clientId) {
    throw new Error("Missing database or client context.");
  }

  const perFyRes = await ensurePerFyBudgetEnabledForClient(adminSb, sbCtx);
  const { budRows, nbRow, ymLookups } = perFyRes;
  const fyStartYms = resolveBudFyStartYmsFromLookups_(ymLookups);

  let cleanFyIdx = -1;
  const reqFyYm = String(fyStartYm || "").trim();
  if (ISO_YM_RE.test(reqFyYm) && fyStartYms.includes(reqFyYm)) {
    cleanFyIdx = fyStartYms.indexOf(reqFyYm);
  } else if (fyIdx !== null && fyIdx !== undefined && fyIdx !== "" && Number.isInteger(Number(fyIdx))) {
    const parsedIdx = parseInt(fyIdx, 10);
    if (parsedIdx >= 0 && parsedIdx <= 2) cleanFyIdx = parsedIdx;
  }
  if (cleanFyIdx < 0) cleanFyIdx = 0;

  const resolvedFyYm = fyStartYms[cleanFyIdx] || reqFyYm;
  if (!ISO_YM_RE.test(resolvedFyYm) || PROTOTYPE_KEYS.has(resolvedFyYm)) {
    const err = new Error("A valid financial year start month (YYYY-MM) is required.");
    err.statusCode = 400;
    throw err;
  }

  const rollups =
    nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object"
      ? JSON.parse(JSON.stringify(nbRow.budget_rollups))
      : { rowCount: 260, rows: {} };
  const locks = normalizeBudgetLocksByFy(rollups.budgetLocksByFy);
  if (locks[resolvedFyYm]?.locked) {
    if (throwIfLocked) {
      const err = new Error("This financial year's budget is locked. Unlock the budget first to sync from live salaries.");
      err.statusCode = 409;
      throw err;
    }
    return { ok: true, skippedLocked: true, changed: false, fyStartYm: resolvedFyYm };
  }

  const startCol = cleanFyIdx === 0 ? 6 : cleanFyIdx === 1 ? 21 : 36;
  const monthCols = Array.from({ length: 12 }, (_, m) => startCol + m);
  const monthYms = monthCols.map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
  const validFyMonthYms = monthYms.filter((y) => ISO_YM_RE.test(y));
  const fyMonthSet = new Set(validFyMonthYms);

  const [tki, empRes, divOutRes, bonusesRes, liveAdjRes, existingBudAdjRes, paritySchema, adjSchema, empTermsBundle] =
    await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId, { supabase: adminSb }).catch(() => null),
      adminSb
        .from("pulse_employees")
        .select("id, sheet_row_num, sort_order, employee_name, fte_salary, fte, pension_pct, start_date, end_date, delivery_pct, raw_scalars, metadata")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
        .range(0, 999),
      adminSb
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, section, name, delivery_pct, monthly_amounts, monthly_ym_amounts, raw_scalars, custom_formulas, field_formulas")
        .eq("client_id", sbCtx.clientId)
        .or("section.eq.dividend,section.eq.dividends,sheet_row_num.eq.118")
        .range(0, 20),
      validFyMonthYms.length > 0
        ? adminSb
            .from("pulse_employee_bonuses")
            .select("id, employee_id, period_ym, amount, label, status")
            .eq("client_id", sbCtx.clientId)
            .in("period_ym", validFyMonthYms)
            .range(0, 999)
            .then((r) => r, (e) => ({ data: [], error: e }))
        : Promise.resolve({ data: [], error: null }),
      checkEmployeeAdjustmentsSchemaStatus(adminSb).then(
        async (st) => {
          if (!st?.schemaReady) return { schemaReady: false, data: [] };
          const r = await adminSb
            .from("pulse_employee_adjustments")
            .select("id, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note")
            .eq("client_id", sbCtx.clientId)
            .eq("scope", "live")
            .eq("enabled", true)
            .range(0, 999);
          return { schemaReady: true, data: Array.isArray(r?.data) ? r.data : [] };
        },
        () => ({ schemaReady: false, data: [] })
      ),
      checkEmployeeAdjustmentsSchemaStatus(adminSb).then(
        async (st) => {
          if (!st?.schemaReady) return { schemaReady: false, data: [] };
          const r = await adminSb
            .from("pulse_employee_adjustments")
            .select("id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note")
            .eq("client_id", sbCtx.clientId)
            .eq("scope", "budget")
            .eq("fy_start_ym", resolvedFyYm)
            .range(0, 999);
          return { schemaReady: true, data: Array.isArray(r?.data) ? r.data : [] };
        },
        () => ({ schemaReady: false, data: [] })
      ),
      checkBudgetSalaryParitySchemaStatus(adminSb),
      checkEmployeeAdjustmentsSchemaStatus(adminSb),
      loadClientEmployeeTermsBundle(adminSb, sbCtx.clientId).catch(() => ({
        termsByEmployeeId: new Map(),
      })),
    ]);

  if (empRes.error) throw new Error(`Failed loading live employees: ${empRes.error.message}`);
  const paritySchemaReady = Boolean(paritySchema?.schemaReady);
  const savedAliases =
    tki?.key_info_extra?.employeeNameAliases && typeof tki.key_info_extra.employeeNameAliases === "object"
      ? tki.key_info_extra.employeeNameAliases
      : {};

  const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: 3 }) : null;
  const fyStartSerial =
    cal?.months?.[cleanFyIdx * 12]?.startSerial ??
    parseBudgetDateToSerial(validFyMonthYms[0] ? `${validFyMonthYms[0]}-01` : "");

  // 1. Filter Live employees active at some point during or after FY start (exclude system commissions & hide)
  const liveEmployeesRaw = (empRes.data || []).filter((e) => {
    if (!e || e?.raw_scalars?._isSystemCommissionRow) return false;
    const nm = String(e.employee_name || "").trim();
    if (!nm || nm.toLowerCase() === "hide") return false;
    const endSerial = e.end_date ? parseBudgetDateToSerial(e.end_date) : null;
    if (fyStartSerial !== null && endSerial !== null && endSerial < fyStartSerial) {
      return false;
    }
    return true;
  });

  // Decision / Stage 4C: lift 55-employee hard cap; rows 0..54 get pinned sheet_row_num 58..112, 55+ are unpinned (null)
  const existingBudSalaryRows = budRows.filter(
    (r) =>
      r &&
      (r.section === "salary" || (Number(r.sheet_row_num) >= 58 && Number(r.sheet_row_num) <= 112)) &&
      String(r.fy_start_ym || "").trim() === resolvedFyYm
  );
  const unmatchedExisting = [...existingBudSalaryRows];
  const takeExistingMatch = (liveName) => {
    const norm = normalizeBudgetCategoryName(liveName);
    const idx = unmatchedExisting.findIndex((b) => normalizeBudgetCategoryName(b.name) === norm);
    if (idx !== -1) return unmatchedExisting.splice(idx, 1)[0];
    return null;
  };

  const toInsert = [];
  const toUpdate = [];
  const syncedBudgetEmps = [];
  const liveToBudgetEmpMap = new Map();

  for (let i = 0; i < liveEmployeesRaw.length; i++) {
    const liveEmp = liveEmployeesRaw[i];
    const rowNum = i < 55 ? 58 + i : null;
    const sortOrder = 58 + i;
    const existing = takeExistingMatch(liveEmp.employee_name);
    const budgetItemId = existing?.id || crypto.randomUUID();
    const rawScalars =
      existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(
      existing || {},
      "monthly_ym_values",
      "monthly_values",
      ymLookups.Budget.ymToCol
    );
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });

    const cleanName = sanitizeFormulaInput(String(liveEmp.employee_name || "").trim());
    const fteVal =
      liveEmp.fte !== null && liveEmp.fte !== undefined && liveEmp.fte !== ""
        ? Math.max(0.01, Math.min(2, Number(liveEmp.fte) || 1))
        : 1;
    const fte = Math.round(fteVal * 10000) / 10000;
    const fteSalary = round2(Number(liveEmp.fte_salary) || 0);
    const equivSalary = round2(fteSalary * fte);
    const hasPensionRaw = liveEmp.raw_scalars?._pensionOptIn ?? liveEmp.pension_pct;
    const pensionOptIn =
      typeof hasPensionRaw === "boolean"
        ? hasPensionRaw
        : Number.isFinite(Number(liveEmp.pension_pct))
          ? Number(liveEmp.pension_pct) > 0
          : parsePensionOptInFlag(hasPensionRaw, true);
    const startFormatted = liveEmp.start_date ? formatBudgetDateDMmmYy(liveEmp.start_date) : "";
    const endFormatted = liveEmp.end_date ? formatBudgetDateDMmmYy(liveEmp.end_date) : "";
    const delFrac = Math.max(0, Math.min(1, parseDeliveryFraction_(liveEmp.delivery_pct, 0)));
    const delPctStr = `${round2(delFrac * 100)}%`;

    rawScalars._fteSalary = fteSalary;
    rawScalars._fte = fte;
    rawScalars._pensionOptIn = pensionOptIn;
    const empTermRows = liveEmp.id ? empTermsBundle?.termsByEmployeeId?.get(String(liveEmp.id)) || [] : [];
    const fallbackEmpTerms = Array.isArray(liveEmp?.metadata?._employeeTerms) ? liveEmp.metadata._employeeTerms : [];
    const resolvedTermsList = empTermRows.length > 0 ? empTermRows : fallbackEmpTerms;
    if (resolvedTermsList.length > 0) {
      rawScalars._employeeTerms = resolvedTermsList.map((t) => ({
        effective_from_date: t.effective_from_date,
        effective_to_date: t.effective_to_date || "",
        fte_salary: t.fte_salary,
        fte: t.fte,
        delivery_pct: t.delivery_pct,
        pension_pct: t.pension_pct,
        ni_calculation_method: t.ni_calculation_method || "standard",
        director_appointed_date: t.director_appointed_date || "",
      }));
    } else {
      delete rawScalars._employeeTerms;
    }
    const niMethod =
      liveEmp.raw_scalars?._niCalculationMethod ||
      (resolvedTermsList.length > 0 ? resolvedTermsList[resolvedTermsList.length - 1]?.ni_calculation_method : "standard") ||
      "standard";
    if (niMethod && niMethod !== "standard") {
      rawScalars._niCalculationMethod = niMethod;
      const appDate =
        liveEmp.raw_scalars?._directorAppointedDate ||
        (resolvedTermsList.length > 0 ? resolvedTermsList[resolvedTermsList.length - 1]?.director_appointed_date : "");
      if (appDate) rawScalars._directorAppointedDate = appDate;
    } else {
      delete rawScalars._niCalculationMethod;
      delete rawScalars._directorAppointedDate;
    }

    const r0 = rowNum !== null ? rowNum - 1 : 57;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Budget", r0, 0, cleanName);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, equivSalary);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Budget", r0, 2, startFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Budget", r0, 3, endFormatted);
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Budget", r0, 4, delPctStr);

    // Clear stale monthly cache/override values for salary rows so parity calculation owns the FY
    for (const mc of monthCols) {
      const mk = String(mc);
      const fStr = customFormulas[mk];
      const isStaticOv = customFormulas[`fg:${mk}`] === "";
      if (!isStaticOv && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
        delete monthlyValues[mk];
      }
      delete customFormulas[`fg:${mk}`];
      delete monthlyValues[mk];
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
      sort_order: sortOrder,
      sheet_row_num: rowNum,
      fy_start_ym: resolvedFyYm,
      name: stripSheetTextEscape(cleanName),
      equiv_salary: equivSalary,
      ...(paritySchemaReady ? { fte_salary: fteSalary, fte, pension_opt_in: pensionOptIn } : {}),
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

    if (existing?.id) {
      toUpdate.push({ id: existing.id, patch });
    } else {
      toInsert.push({
        id: budgetItemId,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        making_up_cos_pct: 0,
        fy_totals: {},
        ...patch,
      });
    }

    const syncedMeta = {
      id: budgetItemId,
      sheet_row_num: rowNum,
      name: patch.name,
      fte,
      equiv_salary: equivSalary,
    };
    syncedBudgetEmps.push(syncedMeta);
    if (liveEmp.id) liveToBudgetEmpMap.set(String(liveEmp.id), syncedMeta);
  }

  const removeBudIds = unmatchedExisting.map((r) => r.id).filter(Boolean);
  if (removeBudIds.length > 0) {
    const { error: delErr } = await adminSb
      .from("pulse_budget_items")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", removeBudIds);
    if (delErr) throw new Error(`Failed removing outdated synced budget salary rows: ${delErr.message}`);
  }
  if (toInsert.length > 0) {
    const { error: insErr } = await adminSb.from("pulse_budget_items").insert(toInsert);
    if (insErr) throw new Error(`Failed inserting synced budget salary rows: ${insErr.message}`);
  }
  for (let i = 0; i < toUpdate.length; i += 25) {
    const slice = toUpdate.slice(i, i + 25);
    const res = await Promise.all(
      slice.map(({ id, patch }) =>
        adminSb
          .from("pulse_budget_items")
          .update(patch)
          .eq("id", id)
          .eq("client_id", sbCtx.clientId)
      )
    );
    const failed = res.find((x) => x.error)?.error;
    if (failed) throw new Error(`Failed updating synced budget salary rows: ${failed.message}`);
  }

  // 2. Sync ALL Dividends (`Outgoings` section='dividend' -> `Budget` section='dividend' for `resolvedFyYm`)
  // Row 118 -> pinned row 119; any additional dividend rows -> unpinned (`sheet_row_num: null`).
  const liveDivList = (Array.isArray(divOutRes?.data) ? divOutRes.data : []).filter((r) => {
    if (!r) return false;
    const rn = Number(r?.sheet_row_num);
    if (rn === 117 || rn === 120 || rn === 121 || rn === 122 || rn === 123) return false;
    return rn === 118 || String(r?.section || "").toLowerCase().startsWith("dividend");
  });
  liveDivList.sort((a, b) => {
    const ra = Number(a?.sheet_row_num) === 118 ? 0 : 1;
    const rb = Number(b?.sheet_row_num) === 118 ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (Number(a?.sort_order) || 0) - (Number(b?.sort_order) || 0);
  });
  const budDivRows = budRows.filter((r) => {
    if (!r) return false;
    const rn = Number(r?.sheet_row_num);
    if (rn === 118 || rn === 120 || rn === 121 || rn === 122) return false;
    return rn === 119 || String(r?.section || "").toLowerCase().startsWith("dividend");
  });
  const unmatchedBudDivs = [...budDivRows];
  const takeBudDivMatch_ = (liveDiv, idx) => {
    if (idx === 0) {
      const pIdx = unmatchedBudDivs.findIndex((b) => Number(b?.sheet_row_num) === 119);
      if (pIdx !== -1) return unmatchedBudDivs.splice(pIdx, 1)[0];
    }
    const norm = normalizeBudgetCategoryName(liveDiv?.name || "");
    if (norm) {
      const nIdx = unmatchedBudDivs.findIndex((b) => normalizeBudgetCategoryName(b?.name || "") === norm);
      if (nIdx !== -1) return unmatchedBudDivs.splice(nIdx, 1)[0];
    }
    return unmatchedBudDivs.length > 0 ? unmatchedBudDivs.shift() : null;
  };

  for (let dIdx = 0; dIdx < liveDivList.length; dIdx++) {
    const liveDivRow = liveDivList[dIdx];
    const budDivRow = takeBudDivMatch_(liveDivRow, dIdx);
    const targetSheetRow = dIdx === 0 ? 119 : null;
    const liveDivColMap = resolveSemanticMonthlyColMap_(
      liveDivRow,
      "monthly_ym_amounts",
      "monthly_amounts",
      ymLookups?.Outgoings?.ymToCol
    );
    const budDivColMap = budDivRow
      ? resolveSemanticMonthlyColMap_(
          budDivRow,
          "monthly_ym_values",
          "monthly_values",
          ymLookups?.Budget?.ymToCol
        )
      : {};
    const nextBudDivColMap = { ...budDivColMap };
    const extraYmValues = {};
    for (let m = 0; m < 12; m++) {
      const ym = monthYms[m];
      const outCol = ym && ymLookups?.Outgoings?.ymToCol?.get(ym);
      const val =
        ym && liveDivRow.monthly_ym_amounts && Object.prototype.hasOwnProperty.call(liveDivRow.monthly_ym_amounts, ym)
          ? parseNumericOrDefault_(liveDivRow.monthly_ym_amounts[ym], 0)
          : outCol
            ? parseNumericOrDefault_(liveDivColMap[String(outCol)], 0)
            : 0;
      const mc = monthCols[m];
      if (Number.isInteger(mc) && mc >= 0) nextBudDivColMap[String(mc)] = round2(val);
      if (ym) extraYmValues[ym] = round2(val);
    }
    const nextBudDivYmMap = {
      ...mergePreservedOutOfWindowYmMap_(
        budDivRow?.monthly_ym_values,
        convertColMapToYmMap(nextBudDivColMap, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      ...extraYmValues,
    };
    const liveDivDel = Math.max(0, Math.min(1, parseDeliveryFraction_(liveDivRow.delivery_pct, 0.5)));
    const divScalars =
      budDivRow?.raw_scalars && typeof budDivRow.raw_scalars === "object" ? { ...budDivRow.raw_scalars } : {};
    const divFormulas =
      budDivRow?.custom_formulas && typeof budDivRow.custom_formulas === "object" ? { ...budDivRow.custom_formulas } : {};
    const divName = String(liveDivRow?.name || budDivRow?.name || "Dividends as salary").trim() || "Dividends as salary";
    divScalars["0"] = divName;
    divScalars["4"] = `${round2(liveDivDel * 100)}%`;

    if (budDivRow?.id) {
      const { error: divUpdErr } = await adminSb
        .from("pulse_budget_items")
        .update({
          name: divName,
          delivery_pct: liveDivDel,
          raw_scalars: divScalars,
          monthly_values: nextBudDivColMap,
          monthly_ym_values: nextBudDivYmMap,
          custom_formulas: divFormulas,
        })
        .eq("id", budDivRow.id)
        .eq("client_id", sbCtx.clientId);
      if (divUpdErr) throw new Error(`Failed syncing budget dividends row: ${divUpdErr.message}`);
    } else {
      const { error: divInsErr } = await adminSb.from("pulse_budget_items").insert({
        id: crypto.randomUUID(),
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        section: "dividend",
        sort_order: 119 + dIdx,
        sheet_row_num: targetSheetRow,
        fy_start_ym: null,
        name: divName,
        equiv_salary: 0,
        delivery_pct: liveDivDel,
        making_up_cos_pct: 0,
        raw_scalars: divScalars,
        monthly_values: nextBudDivColMap,
        monthly_ym_values: nextBudDivYmMap,
        fy_totals: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      });
      if (divInsErr) throw new Error(`Failed creating synced budget dividends row: ${divInsErr.message}`);
    }
  }
  // B02b-10: Delete obsolete Budget dividend rows removed from Live Salaries
  if (unmatchedBudDivs.length > 0) {
    const staleBudDivIds = unmatchedBudDivs.map((b) => b?.id).filter(Boolean);
    if (staleBudDivIds.length > 0) {
      const { error: delDivErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", staleBudDivIds);
      if (delDivErr) throw new Error(`Failed deleting removed budget dividends rows: ${delDivErr.message}`);
    }
  }

  // 3. Sync Salary increase rules + Planned one-off bonuses in `budget_rollups`
  const liveById = new Map(liveEmployeesRaw.filter((e) => e?.id).map((e) => [String(e.id), e]));
  const liveByRow = new Map(
    liveEmployeesRaw
      .filter((e) => toPositiveRowNum(e?.sheet_row_num) !== null)
      .map((e) => [Number(e.sheet_row_num), e])
  );
  const rawLiveRules = Array.isArray(nbRow?.salaries_rollups?.salaryIncreaseRules)
    ? nbRow.salaries_rollups.salaryIncreaseRules
    : [];
  const isTargetParityFy = isBudgetSalaryParityFy(resolvedFyYm, {
    minFyStartYm: rollups.salaryParityMinFyStartYm,
    parityByFy: rollups.salaryParityByFy,
  });
  const { mapped: mappedFyRules } = mapSalaryIncreaseRulesToEmployees({
    rules: rawLiveRules,
    targetFyStartYm: resolvedFyYm,
    sourceEmployeesById: liveById,
    sourceEmployeesByRow: liveByRow,
    targetEmployees: syncedBudgetEmps,
    aliases: savedAliases,
    convertFteToEquiv: !isTargetParityFy,
    newIds: true,
  });

  const existingAllRules = Array.isArray(rollups.salaryIncreaseRules) ? rollups.salaryIncreaseRules : [];
  const keptOtherRules = existingAllRules.filter(
    (r) => r && typeof r === "object" && String(r.fyStartYm || "").trim() !== resolvedFyYm
  );

  // Sync one-off bonuses (both `forecast` and `settled` in this FY)
  const rawLiveBonuses = !bonusesRes?.error || !isMissingEmployeeBonusesSchemaError(bonusesRes.error)
    ? (Array.isArray(bonusesRes?.data) ? bonusesRes.data : [])
    : [];
  const mappedFyBonuses = [];
  for (let i = 0; i < rawLiveBonuses.length; i++) {
    const lb = rawLiveBonuses[i];
    if (!lb || !fyMonthSet.has(String(lb.period_ym || "").trim())) continue;
    const amt = round2(lb.amount);
    if (amt <= 0) continue;
    const directBud = lb.employee_id ? liveToBudgetEmpMap.get(String(lb.employee_id)) || null : null;
    if (!directBud) continue;
    mappedFyBonuses.push({
      id: `pb_sync_${lb.id || i}`,
      fyStartYm: resolvedFyYm,
      periodYm: String(lb.period_ym).trim(),
      budgetItemId: directBud.id,
      sheetRow: directBud.sheet_row_num,
      employeeName: directBud.name,
      amount: amt,
      label: String(lb.label || "").trim(),
      source: "live_sync",
      enabled: true,
      sortOrder: i,
    });
  }
  const existingAllBonuses = normalizeBudgetPlannedBonuses(rollups.plannedBonuses);
  const keptOtherBonuses = existingAllBonuses.filter((b) => {
    if (b.fyStartYm && b.fyStartYm === resolvedFyYm) return false;
    if (!b.fyStartYm && fyMonthSet.has(b.periodYm)) return false;
    return true;
  });

  const nextSyncByFy = normalizeBudgetSalarySyncByFy(rollups.salarySyncByFy);
  if (updateLastSyncedMeta || nextSyncByFy[resolvedFyYm]) {
    nextSyncByFy[resolvedFyYm] = {
      enabled: nextSyncByFy[resolvedFyYm]?.enabled ?? true,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedBy: String(userEmail || nextSyncByFy[resolvedFyYm]?.lastSyncedBy || "system").slice(0, 160),
    };
  }

  const nextRollups = {
    ...rollups,
    perFyListsEnabled: true,
    salaryIncreaseRules: [...keptOtherRules, ...mappedFyRules],
    plannedBonuses: normalizeBudgetPlannedBonuses([...keptOtherBonuses, ...mappedFyBonuses]),
    salarySyncByFy: nextSyncByFy,
  };

  if (nbRow?.id) {
    const { error: updErr } = await adminSb
      .from("pulse_nb_to_find")
      .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
      .eq("id", nbRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed saving synced salary rules and bonuses: ${updErr.message}`);
  } else {
    const { error: insNbErr } = await adminSb.from("pulse_nb_to_find").insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || "",
      use_targets: "No",
      use_budget_for_targets: "No",
      direct_costs_pct: "0%",
      budget_rollups: nextRollups,
    });
    if (insNbErr) throw new Error(`Failed creating synced budget configuration: ${insNbErr.message}`);
  }

  // 4. Sync Temporary salary adjustments / statutory leave for `resolvedFyYm`
  if (adjSchema?.schemaReady) {
    const fyFirstYm = validFyMonthYms[0] || resolvedFyYm;
    const fyLastYm = validFyMonthYms[validFyMonthYms.length - 1] || fyFirstYm;
    const fyFirstYmd = `${fyFirstYm}-01`;
    const [ly, lm] = fyLastYm.split("-").map(Number);
    const fyLastDay = Number.isInteger(ly) && Number.isInteger(lm) ? new Date(Date.UTC(ly, lm, 0)).getUTCDate() : 28;
    const fyLastYmd = `${fyLastYm}-${String(fyLastDay).padStart(2, "0")}`;

    const existingBudAdjs = Array.isArray(existingBudAdjRes?.data) ? existingBudAdjRes.data : [];
    const existingBudIds = existingBudAdjs.map((a) => a.id).filter(Boolean);
    if (existingBudIds.length > 0) {
      const { error: delAdjErr } = await adminSb
        .from("pulse_employee_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", existingBudIds);
      if (delAdjErr) throw new Error(`Failed refreshing synced budget adjustments: ${delAdjErr.message}`);
    }

    const rowsToInsert = [];
    for (const src of Array.isArray(liveAdjRes?.data) ? liveAdjRes.data : []) {
      if (!src || src.enabled === false) continue;
      if (String(src.end_date || "") < fyFirstYmd || String(src.start_date || "") > fyLastYmd) continue;
      const targetBud = src.employee_id ? liveToBudgetEmpMap.get(String(src.employee_id)) || null : null;
      if (!targetBud) continue;
      const draft = {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        scope: "budget",
        employee_id: null,
        budget_item_id: targetBud.id,
        sheet_row_num: targetBud.sheet_row_num,
        fy_start_ym: resolvedFyYm,
        adjustment_type: src.adjustment_type,
        label: src.label || ADJUSTMENT_TYPES[src.adjustment_type]?.label || "",
        start_date: src.start_date,
        end_date: src.end_date,
        enabled: true,
        config: src.config || {},
        note: src.note || "",
        created_by: String(userEmail || "live_sync").slice(0, 120),
      };
      const chk = validateAdjustmentDraft(draft, rowsToInsert);
      if (chk.valid) {
        rowsToInsert.push(draft);
      }
    }
    if (rowsToInsert.length > 0) {
      const { error: insAdjErr } = await adminSb.from("pulse_employee_adjustments").insert(rowsToInsert);
      if (insAdjErr) throw new Error(`Failed inserting synced budget adjustments: ${insAdjErr.message}`);
    }
  }

  return {
    ok: true,
    skippedLocked: false,
    changed: true,
    fyStartYm: resolvedFyYm,
    employeeCount: syncedBudgetEmps.length,
    rulesCount: mappedFyRules.length,
    bonusesCount: mappedFyBonuses.length,
  };
}

/**
 * Fast-path orchestrator invoked inside `recalculateClientPureRelational` when
 * `"salaries"` or `"outgoings"` recalculates: checks if any Budget FY has
 * `salarySyncByFy[fyYm].enabled === true` (and is unlocked) and synchronizes
 * those FYs from Live Salaries automatically.
 */
export async function syncAlignedBudgetSalariesFromLive(
  supabase,
  clientId,
  { clientName = "", userEmail = "live_sync" } = {}
) {
  const adminSb = supabase || getSupabaseAdmin();
  if (!adminSb || !clientId) {
    return { ok: true, skipped: true, dirtyDomains: [] };
  }

  const { data: nbRow, error: nbErr } = await adminSb
    .from("pulse_nb_to_find")
    .select("id, client_name, budget_rollups")
    .eq("client_id", clientId)
    .maybeSingle();
  if (nbErr || !nbRow?.budget_rollups) {
    return { ok: true, skipped: true, dirtyDomains: [] };
  }

  const syncByFy = normalizeBudgetSalarySyncByFy(nbRow.budget_rollups.salarySyncByFy);
  const locksByFy = normalizeBudgetLocksByFy(nbRow.budget_rollups.budgetLocksByFy);
  const activeFys = Object.entries(syncByFy)
    .filter(([fyYm, cfg]) => cfg?.enabled === true && !locksByFy[fyYm]?.locked)
    .map(([fyYm]) => fyYm)
    .sort();

  if (activeFys.length === 0) {
    return { ok: true, skipped: true, dirtyDomains: [] };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    clientName: clientName || nbRow.client_name || "",
  });
  if (!sbCtx?.clientId) {
    return { ok: true, skipped: true, dirtyDomains: [] };
  }

  const syncedFys = [];
  for (const fyYm of activeFys) {
    const res = await syncBudgetFySalariesFromLive({
      supabase: adminSb,
      sbCtx,
      fyStartYm: fyYm,
      userEmail,
      throwIfLocked: false,
      updateLastSyncedMeta: true,
    });
    if (res?.changed) syncedFys.push(fyYm);
  }

  return {
    ok: true,
    skipped: false,
    syncedFys,
    dirtyDomains: syncedFys.length > 0 ? ["budget"] : [],
  };
}

/**
 * Resolves the target Budget FY start month (`YYYY-MM`) from explicit FY args,
 * column index, or ISO month.
 */
export function resolveBudgetFyStartYmForTarget({
  ymLookups = null,
  fyIdx = null,
  fyStartYm = "",
  colIdx = null,
  periodYm = "",
} = {}) {
  const cleanYm = String(fyStartYm || "").trim();
  if (ISO_YM_RE.test(cleanYm)) return cleanYm;
  const fyStartYms = resolveBudFyStartYmsFromLookups_(ymLookups);
  if (fyIdx !== null && fyIdx !== undefined && fyIdx !== "" && Number.isInteger(Number(fyIdx))) {
    const idx = Number(fyIdx);
    if (idx >= 0 && idx <= 2 && fyStartYms[idx]) return fyStartYms[idx];
  }
  const numCol = colIdx !== null && colIdx !== undefined && colIdx !== "" ? Number(colIdx) : NaN;
  if (Number.isInteger(numCol)) {
    const inferredIdx =
      numCol >= 6 && (numCol - 6) % 15 <= 11 ? Math.floor((numCol - 6) / 15)
      : numCol === 20 ? 1
      : numCol === 35 ? 2
      : (numCol >= 67 && numCol <= 70) ? 1
      : (numCol >= 72 && numCol <= 75) ? 2
      : (numCol >= 0 && numCol <= 4) ? 0
      : null;
    if (inferredIdx !== null && fyStartYms[inferredIdx]) return fyStartYms[inferredIdx];
  }
  const cleanPeriodYm = String(periodYm || "").trim();
  if (ISO_YM_RE.test(cleanPeriodYm)) {
    const mappedCol = ymLookups?.Budget?.ymToCol?.get(cleanPeriodYm);
    if (Number.isInteger(mappedCol) && mappedCol >= 6) {
      const mFyIdx = Math.floor((mappedCol - 6) / 15);
      if (fyStartYms[mFyIdx]) return fyStartYms[mFyIdx];
    }
    for (const fyStart of fyStartYms) {
      if (!ISO_YM_RE.test(fyStart)) continue;
      const [sy, sm] = fyStart.split("-").map(Number);
      const [py, pm] = cleanPeriodYm.split("-").map(Number);
      const diff = (py - sy) * 12 + (pm - sm);
      if (diff >= 0 && diff < 12) return fyStart;
    }
  }
  return fyStartYms[0] || "";
}

/**
 * Throws HTTP 409 if the target Budget FY is locked (or if salaries/dividends are
 * currently live-synced with Live Salaries when `touchesSalariesOrDividends` is set).
 */
export function assertBudgetFyEditableFromRollups({
  rollups = null,
  ymLookups = null,
  fyIdx = null,
  fyStartYm = "",
  colIdx = null,
  periodYm = "",
  touchesSalariesOrDividends = false,
} = {}) {
  const targetFyYm = resolveBudgetFyStartYmForTarget({ ymLookups, fyIdx, fyStartYm, colIdx, periodYm });
  if (!ISO_YM_RE.test(targetFyYm) || PROTOTYPE_KEYS.has(targetFyYm)) return "";
  const locks = normalizeBudgetLocksByFy(rollups?.budgetLocksByFy);
  if (locks[targetFyYm]?.locked) {
    const err = new Error("This financial year's budget is locked. Unlock the budget first to make changes.");
    err.statusCode = 409;
    throw err;
  }
  if (touchesSalariesOrDividends) {
    const syncs = normalizeBudgetSalarySyncByFy(rollups?.salarySyncByFy);
    if (syncs[targetFyYm]?.enabled) {
      const err = new Error(
        "Salaries and dividends for this financial year are synced with live salaries. Edit them in Salaries or turn off alignment first."
      );
      err.statusCode = 409;
      throw err;
    }
  }
  return targetFyYm;
}

/**
 * Async DB wrapper around `assertBudgetFyEditableFromRollups`.
 */
export async function assertBudgetFyEditableForClient(
  supabase,
  sbCtx,
  {
    fyIdx = null,
    fyStartYm = "",
    colIdx = null,
    periodYm = "",
    touchesSalariesOrDividends = false,
    nbRow = null,
    ymLookups = null,
  } = {}
) {
  const adminSb = supabase || getSupabaseAdmin();
  if (!adminSb || !sbCtx?.clientId) return "";
  const [loadedNb, lookups] = await Promise.all([
    nbRow !== null && nbRow !== undefined
      ? Promise.resolve(nbRow)
      : adminSb
          .from("pulse_nb_to_find")
          .select("id, budget_rollups")
          .eq("client_id", sbCtx.clientId)
          .maybeSingle()
          .then((r) => r?.data || null, () => null),
    ymLookups ? Promise.resolve(ymLookups) : loadClientYmLookups_(sbCtx, adminSb),
  ]);
  return assertBudgetFyEditableFromRollups({
    rollups: loadedNb?.budget_rollups || null,
    ymLookups: lookups,
    fyIdx,
    fyStartYm,
    colIdx,
    periodYm,
    touchesSalariesOrDividends,
  });
}
