// @ts-check
/**
 * ============================================================================
 * PHASE 5 (0077) — EFFECTIVE-DATED EMPLOYEE TERMS & UK DIRECTOR NI SERVICE
 * (`services/employeeTermsService.js`)
 * ============================================================================
 * Manages career & pay history (`pulse_employee_terms`), promotion / pay
 * review / FTE / delivery-% / pension / student-loan changes, and UK Director
 * cumulative NI settings (`director_annual` / `director_alternative` /
 * `ni_exempt`).
 *
 * Pre-migration safe: degrades cleanly to `pulse_employees.metadata._employeeTerms`
 * and `raw_scalars._niCalculationMethod` / `_directorAppointedDate` before `0077`
 * DDL is applied.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import {
  checkEmployeeTermsAndDividendsSchemaStatus,
  isMissingEmployeeTermsAndDividendsSchemaError,
  loadClientEmployeeTermsBundle,
} from "./employeeTermsAndDividendsSchemaStatus.js";
import { syncAlignedBudgetSalariesFromLive } from "./budgetSalarySyncService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { checkPhase12Stage2SchemaStatus } from "./phase12SchemaStatus.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  VALID_NI_METHODS,
  VALID_TERM_CHANGE_TYPES,
  normalizeEmployeeTerms,
  normalizeNiMethod,
  parseDeliveryFractionSafe,
  parseTermDateToIso,
  parseTermDateToSerial,
  serialToSheetDate,
} from "../utils/employeeTermsEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/employeeTermsService.js must never run in browser code."
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Shifts an ISO `YYYY-MM-DD` date string by `deltaDays` calendar days (UTC-safe).
 * @param {string} isoDate
 * @param {number} deltaDays
 * @returns {string}
 */
function shiftIsoDate(isoDate, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/**
 * @param {any} errMsg
 * @param {number} statusCode
 */
function makeErr_(errMsg, statusCode = 400) {
  const err = new Error(errMsg);
  /** @type {any} */ (err).statusCode = statusCode;
  return err;
}

/**
 * @param {{ clientId?: string, clientName?: string }} params
 */
async function resolveCtx_({ clientId = "", clientName = "" }) {
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: String(clientId || "").trim() || undefined,
    clientName: String(clientName || "").trim() || undefined,
  });
  if (!sbCtx?.clientId) {
    throw makeErr_("Client workspace not found.", 404);
  }
  return sbCtx;
}

/**
 * Loads all terms for a client keyed by `employee_id`.
 * @param {{ clientId: string, clientName?: string }} params
 */
export async function listClientEmployeeTerms({ clientId, clientName = "" }) {
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const phase12Status = await checkPhase12Stage2SchemaStatus({ supabase }).catch(() => ({
    employeesMetadataReady: false,
  }));
  const empSelectCols = phase12Status?.employeesMetadataReady
    ? "id, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, raw_scalars, metadata"
    : "id, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, raw_scalars";
  const { data: employees, error: empErr } = await supabase
    .from("pulse_employees")
    .select(empSelectCols)
    .eq("client_id", sbCtx.clientId)
    .order("sort_order", { ascending: true })
    .range(0, 999);
  if (empErr) throw makeErr_(`Failed loading employees: ${empErr.message}`, 500);

  const bundle = await loadClientEmployeeTermsBundle(supabase, sbCtx.clientId, {
    employees: employees || [],
  });

  /** @type {Record<string, any[]>} */
  const termsByEmployeeId = {};
  for (const emp of employees || []) {
    if (!emp?.id) continue;
    const raw = bundle.termsByEmployeeId.get(String(emp.id)) || [];
    termsByEmployeeId[String(emp.id)] = raw;
  }

  return {
    success: true,
    schemaReady: bundle.termsTableReady,
    employeeColsReady: bundle.employeeColsReady,
    termsByEmployeeId,
  };
}

/**
 * Resolves the currently active term as of today (or earliest term for future starters)
 * and builds the `pulse_employees` update patch so roster scalars remain synchronized.
 * @param {any} emp
 * @param {any[]} termRows
 * @param {boolean} employeeColsReady
 */
function buildActiveEmployeeSyncPatch_(emp, termRows, employeeColsReady) {
  const normalized = normalizeEmployeeTerms(emp, termRows);
  if (normalized.length === 0) return null;
  const todayIso = new Date().toISOString().slice(0, 10);
  const todaySerial = parseTermDateToSerial(todayIso) || 0;
  let active = normalized.find(
    (t) =>
      t.startSerial <= todaySerial &&
      (t.effectiveEndSerial === null || t.effectiveEndSerial >= todaySerial)
  );
  if (!active) {
    active = [...normalized].reverse().find((t) => t.startSerial <= todaySerial) || normalized[0];
  }
  const latest = normalized[normalized.length - 1];
  const niMethod = latest.niCalculationMethod || active.niCalculationMethod || "standard";
  const dirAppointed = latest.directorAppointedDate || active.directorAppointedDate || "";

  const rawScalars =
    emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
  rawScalars["1"] = active.roleTitle || "";
  rawScalars["2"] = active.fteSalary;
  rawScalars["3"] = active.fte;
  rawScalars["6"] = active.deliveryPct;
  rawScalars["7"] = active.studentLoanPlan || "No";
  rawScalars["8"] = active.pensionPct || "Yes";
  if (niMethod !== "standard") {
    rawScalars._niCalculationMethod = niMethod;
  } else {
    delete rawScalars._niCalculationMethod;
  }
  if (dirAppointed) {
    rawScalars._directorAppointedDate = dirAppointed;
  } else {
    delete rawScalars._directorAppointedDate;
  }

  /** @type {Record<string, any>} */
  const patch = {
    role_title: active.roleTitle || "",
    fte_salary: active.fteSalary,
    fte: active.fte,
    delivery_pct: active.deliveryPct,
    student_loan_plan: active.studentLoanPlan || "No",
    pension_pct: active.pensionPct || "Yes",
    raw_scalars: rawScalars,
  };
  if (employeeColsReady) {
    patch.ni_calculation_method = niMethod;
    patch.director_appointed_date = dirAppointed;
  }
  return patch;
}

/**
 * Adds or updates an effective-dated term record on an employee.
 * Automatically seeds an initial baseline term if this is the first term change
 * recorded on a legacy employee so prior months retain historical pay.
 * @param {{
 *   clientId: string,
 *   clientName?: string,
 *   employeeId: string,
 *   termId?: string | null,
 *   termData: Record<string, any>,
 *   alsoSyncBudget?: boolean,
 *   sessionUser?: any,
 * }} params
 */
export async function saveEmployeeTerm({
  clientId,
  clientName = "",
  employeeId,
  termId = null,
  termData = {},
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  if (!employeeId || !UUID_RE.test(String(employeeId))) {
    throw makeErr_("A valid employeeId is required.", 400);
  }
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();

  const { data: emp, error: empErr } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", employeeId)
    .maybeSingle();
  if (empErr) throw makeErr_(`Failed loading employee: ${empErr.message}`, 500);
  if (!emp) throw makeErr_("Employee not found in this client workspace.", 404);

  const fromIso = parseTermDateToIso(termData.effective_from_date ?? termData.effectiveFromDate);
  if (!fromIso || !/^\d{4}-\d{2}-\d{2}$/.test(fromIso)) {
    throw makeErr_("A valid effective from date (YYYY-MM-DD) is required.", 400);
  }
  const toIsoRaw = String(termData.effective_to_date ?? termData.effectiveToDate ?? "").trim();
  const toIso = toIsoRaw ? parseTermDateToIso(toIsoRaw) : "";
  if (toIsoRaw && !toIso) {
    throw makeErr_("Effective to date is invalid.", 400);
  }
  if (toIso && toIso < fromIso) {
    throw makeErr_("Effective to date cannot be before effective from date.", 400);
  }

  const fteSalary = Number(String(termData.fte_salary ?? termData.fteSalary ?? 0).replace(/[£$€,\s]/g, ""));
  if (!Number.isFinite(fteSalary) || fteSalary < 0 || fteSalary > 10_000_000) {
    throw makeErr_("FTE salary must be between 0 and 10,000,000.", 400);
  }
  const fte = Number(String(termData.fte ?? 1).replace(/[\s,]/g, ""));
  if (!Number.isFinite(fte) || fte <= 0 || fte > 2) {
    throw makeErr_("FTE must be between 0.01 and 2.00.", 400);
  }
  const deliveryPct = parseDeliveryFractionSafe(termData.delivery_pct ?? termData.deliveryPct, 0);
  const niMethodRaw = String(termData.ni_calculation_method ?? termData.niCalculationMethod ?? "standard")
    .trim()
    .toLowerCase();
  if (!VALID_NI_METHODS.has(niMethodRaw)) {
    throw makeErr_("Invalid NI calculation method.", 400);
  }
  const dirAppRaw = String(termData.director_appointed_date ?? termData.directorAppointedDate ?? "").trim();
  const dirAppIso = dirAppRaw ? parseTermDateToIso(dirAppRaw) : "";
  if (dirAppRaw && !dirAppIso) {
    throw makeErr_("Director appointed date is invalid.", 400);
  }
  const changeTypeRaw = String(termData.change_type ?? termData.changeType ?? "pay_review")
    .trim()
    .toLowerCase();
  const changeType = VALID_TERM_CHANGE_TYPES.has(changeTypeRaw) ? changeTypeRaw : "pay_review";
  const roleTitle = sanitizeFormulaInput(String(termData.role_title ?? termData.roleTitle ?? emp.role_title ?? "").trim()).slice(0, 150);
  const pensionPct = String(termData.pension_pct ?? termData.pensionPct ?? emp.pension_pct ?? "Yes").trim().slice(0, 40) || "Yes";
  const studentLoanPlan = String(termData.student_loan_plan ?? termData.studentLoanPlan ?? emp.student_loan_plan ?? "No").trim().slice(0, 40) || "No";
  const note = sanitizeFormulaInput(String(termData.note || "").trim()).slice(0, 500);
  const createdBy = String(sessionUser?.email || "user").trim().slice(0, 120);

  const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });
  const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
  const empStartIso =
    parseTermDateToIso(emp.start_date) ||
    parseTermDateToIso(tki?.fy_start_date) ||
    "2020-01-01";

  let savedTermId = termId ? String(termId) : null;
  let allTerms = [];

  if (schemaSt.termsTableReady) {
    const { data: existingTerms, error: exErr } = await supabase
      .from("pulse_employee_terms")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .order("effective_from_date", { ascending: true })
      .range(0, 499);
    if (exErr && !isMissingEmployeeTermsAndDividendsSchemaError(exErr)) {
      throw makeErr_(`Failed loading employee terms: ${exErr.message}`, 500);
    }
    const exList = Array.isArray(existingTerms) ? existingTerms : [];

    // Seed initial baseline term if adding a future term on an employee with no saved terms yet
    if (exList.length === 0 && fromIso > empStartIso) {
      const { error: seedErr } = await supabase.from("pulse_employee_terms").insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        employee_id: employeeId,
        effective_from_date: empStartIso,
        effective_to_date: "",
        role_title: String(emp.role_title || "").trim(),
        fte_salary: round2(Number(emp.fte_salary) || 0),
        fte: Number(emp.fte) || 1,
        delivery_pct: parseDeliveryFractionSafe(emp.delivery_pct, 0),
        pension_pct: String(emp.pension_pct || "Yes").trim() || "Yes",
        student_loan_plan: String(emp.student_loan_plan || "No").trim() || "No",
        ni_calculation_method: normalizeNiMethod(emp.ni_calculation_method ?? emp.raw_scalars?._niCalculationMethod ?? "standard"),
        director_appointed_date: parseTermDateToIso(emp.director_appointed_date ?? emp.raw_scalars?._directorAppointedDate ?? ""),
        change_type: "initial",
        note: "Initial terms",
        created_by: createdBy,
      });
      if (seedErr) throw makeErr_(`Failed seeding initial employee term: ${seedErr.message}`, 500);
    }

    const rowPayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      employee_id: employeeId,
      effective_from_date: fromIso,
      effective_to_date: toIso,
      role_title: roleTitle,
      fte_salary: round2(fteSalary),
      fte: Math.round(fte * 10000) / 10000,
      delivery_pct: Number(deliveryPct.toFixed(6)),
      pension_pct: pensionPct,
      student_loan_plan: studentLoanPlan,
      ni_calculation_method: niMethodRaw,
      director_appointed_date: dirAppIso,
      change_type: changeType,
      note,
      created_by: createdBy,
    };

    if (savedTermId && UUID_RE.test(savedTermId)) {
      const { error: updErr } = await supabase
        .from("pulse_employee_terms")
        .update(rowPayload)
        .eq("client_id", sbCtx.clientId)
        .eq("employee_id", employeeId)
        .eq("id", savedTermId);
      if (updErr) throw makeErr_(`Failed updating employee term: ${updErr.message}`, 500);
    } else {
      const { data: upserted, error: upsErr } = await supabase
        .from("pulse_employee_terms")
        .upsert(rowPayload, { onConflict: "client_id,employee_id,effective_from_date" })
        .select("id")
        .single();
      if (upsErr) throw makeErr_(`Failed saving employee term: ${upsErr.message}`, 500);
      savedTermId = upserted?.id || null;
    }

    const { data: reloaded, error: relErr } = await supabase
      .from("pulse_employee_terms")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .order("effective_from_date", { ascending: true })
      .range(0, 499);
    if (relErr) throw makeErr_(`Failed reloading employee terms: ${relErr.message}`, 500);
    allTerms = Array.isArray(reloaded) ? reloaded : [];
  } else {
    // Pre-0077 metadata fallback
    const prevMeta = emp.metadata && typeof emp.metadata === "object" ? { ...emp.metadata } : {};
    const prevList = Array.isArray(prevMeta._employeeTerms) ? [...prevMeta._employeeTerms] : [];
    if (prevList.length === 0 && fromIso > empStartIso) {
      prevList.push({
        id: crypto.randomUUID(),
        employee_id: employeeId,
        effective_from_date: empStartIso,
        effective_to_date: "",
        role_title: String(emp.role_title || "").trim(),
        fte_salary: round2(Number(emp.fte_salary) || 0),
        fte: Number(emp.fte) || 1,
        delivery_pct: parseDeliveryFractionSafe(emp.delivery_pct, 0),
        pension_pct: String(emp.pension_pct || "Yes").trim() || "Yes",
        student_loan_plan: String(emp.student_loan_plan || "No").trim() || "No",
        ni_calculation_method: normalizeNiMethod(emp.raw_scalars?._niCalculationMethod ?? "standard"),
        director_appointed_date: parseTermDateToIso(emp.raw_scalars?._directorAppointedDate ?? ""),
        change_type: "initial",
        note: "Initial terms",
      });
    }
    const nextItem = {
      id: savedTermId || crypto.randomUUID(),
      employee_id: employeeId,
      effective_from_date: fromIso,
      effective_to_date: toIso,
      role_title: roleTitle,
      fte_salary: round2(fteSalary),
      fte: Math.round(fte * 10000) / 10000,
      delivery_pct: Number(deliveryPct.toFixed(6)),
      pension_pct: pensionPct,
      student_loan_plan: studentLoanPlan,
      ni_calculation_method: niMethodRaw,
      director_appointed_date: dirAppIso,
      change_type: changeType,
      note,
      created_by: createdBy,
    };
    const matchIdx = prevList.findIndex(
      (t) => (savedTermId && t.id === savedTermId) || t.effective_from_date === fromIso
    );
    if (matchIdx >= 0) prevList[matchIdx] = nextItem;
    else prevList.push(nextItem);
    prevList.sort((a, b) => String(a.effective_from_date).localeCompare(String(b.effective_from_date)));
    savedTermId = nextItem.id;
    allTerms = prevList;
    prevMeta._employeeTerms = prevList;
    const { error: metaErr } = await supabase
      .from("pulse_employees")
      .update({ metadata: prevMeta })
      .eq("client_id", sbCtx.clientId)
      .eq("id", employeeId);
    if (metaErr) throw makeErr_(`Failed saving fallback employee term: ${metaErr.message}`, 500);
  }

  const syncPatch = buildActiveEmployeeSyncPatch_(emp, allTerms, schemaSt.employeeColsReady);
  if (syncPatch) {
    const { error: empUpdErr } = await supabase
      .from("pulse_employees")
      .update(syncPatch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", employeeId);
    if (empUpdErr) throw makeErr_(`Failed syncing employee scalars: ${empUpdErr.message}`, 500);
  }

  if (alsoSyncBudget) {
    await syncAlignedBudgetSalariesFromLive(supabase, sbCtx.clientId, {
      clientName: sbCtx.clientName,
      userEmail: createdBy,
    });
  }

  try {
    const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
    await syncEmployeeOneOffBonusesToEmployees_({
      supabase,
      sbCtx,
      targetEmployeeIds: [employeeId],
    });
  } catch (bonusErr) {
    console.warn(`[employeeTermsService] Bonus Employer NI resync warning: ${bonusErr?.message || bonusErr}`);
  }

  try {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
      deferComparisonRecompute: true,
    });
  } finally {
    await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, [
      "salaries",
      "outgoings",
      "budget",
      "views",
      "dashboard",
      "performance",
      "cash",
    ]).catch(() => null);
  }

  return {
    success: true,
    termId: savedTermId,
    terms: allTerms,
    message: "Employee terms saved.",
  };
}

/**
 * Deletes an employee term record and resyncs active scalars on `pulse_employees`.
 * @param {{ clientId: string, clientName?: string, employeeId: string, termId: string, alsoSyncBudget?: boolean, sessionUser?: any }} params
 */
export async function deleteEmployeeTerm({
  clientId,
  clientName = "",
  employeeId,
  termId,
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  if (!employeeId || !UUID_RE.test(String(employeeId)) || !termId) {
    throw makeErr_("Valid employeeId and termId are required.", 400);
  }
  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const { data: emp, error: empErr } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", employeeId)
    .maybeSingle();
  if (empErr) throw makeErr_(`Failed loading employee: ${empErr.message}`, 500);
  if (!emp) throw makeErr_("Employee not found.", 404);

  const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });
  let remaining = [];

  if (schemaSt.termsTableReady) {
    const { data: existingTerms, error: exErr } = await supabase
      .from("pulse_employee_terms")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .range(0, 499);
    if (exErr) throw makeErr_(`Failed loading employee terms: ${exErr.message}`, 500);
    if ((existingTerms || []).length <= 1) {
      throw makeErr_("Cannot delete the sole remaining term record. Edit it instead.", 400);
    }
    const { error: delErr } = await supabase
      .from("pulse_employee_terms")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .eq("id", termId);
    if (delErr) throw makeErr_(`Failed deleting employee term: ${delErr.message}`, 500);
    const { data: reloaded, error: relErr } = await supabase
      .from("pulse_employee_terms")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .order("effective_from_date", { ascending: true })
      .range(0, 499);
    if (relErr) throw makeErr_(`Failed reloading employee terms: ${relErr.message}`, 500);
    remaining = Array.isArray(reloaded) ? reloaded : [];
  } else {
    const prevMeta = emp.metadata && typeof emp.metadata === "object" ? { ...emp.metadata } : {};
    const prevList = Array.isArray(prevMeta._employeeTerms) ? prevMeta._employeeTerms : [];
    if (prevList.length <= 1) {
      throw makeErr_("Cannot delete the sole remaining term record. Edit it instead.", 400);
    }
    remaining = prevList.filter((t) => String(t.id) !== String(termId));
    prevMeta._employeeTerms = remaining;
    const { error: updErr } = await supabase
      .from("pulse_employees")
      .update({ metadata: prevMeta })
      .eq("client_id", sbCtx.clientId)
      .eq("id", employeeId);
    if (updErr) throw makeErr_(`Failed updating fallback employee terms: ${updErr.message}`, 500);
  }

  const syncPatch = buildActiveEmployeeSyncPatch_(emp, remaining, schemaSt.employeeColsReady);
  if (syncPatch) {
    const { error: empUpdErr } = await supabase
      .from("pulse_employees")
      .update(syncPatch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", employeeId);
    if (empUpdErr) throw makeErr_(`Failed syncing employee scalars: ${empUpdErr.message}`, 500);
  }

  if (alsoSyncBudget) {
    await syncAlignedBudgetSalariesFromLive(supabase, sbCtx.clientId, {
      clientName: sbCtx.clientName,
      userEmail: String(sessionUser?.email || "user"),
    });
  }

  try {
    const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
    await syncEmployeeOneOffBonusesToEmployees_({
      supabase,
      sbCtx,
      targetEmployeeIds: [employeeId],
    });
  } catch (bonusErr) {
    console.warn(`[employeeTermsService] Bonus Employer NI resync warning: ${bonusErr?.message || bonusErr}`);
  }

  try {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
      deferComparisonRecompute: true,
    });
  } finally {
    await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, [
      "salaries",
      "outgoings",
      "budget",
      "views",
      "dashboard",
      "performance",
      "cash",
    ]).catch(() => null);
  }

  return {
    success: true,
    terms: remaining,
    message: "Employee term removed.",
  };
}

/**
 * Updates UK National Insurance calculation method (`standard`, `director_annual`,
 * `director_alternative`, `ni_exempt`) and optional director appointed date on an
 * employee and their active/future terms.
 * @param {{
 *   clientId: string,
 *   clientName?: string,
 *   employeeId: string,
 *   niCalculationMethod: string,
 *   directorAppointedDate?: string,
 *   alsoSyncBudget?: boolean,
 *   sessionUser?: any,
 * }} params
 */
export async function saveEmployeeNiSettings({
  clientId,
  clientName = "",
  employeeId,
  niCalculationMethod,
  directorAppointedDate = "",
  alsoSyncBudget = true,
  sessionUser = null,
}) {
  if (!employeeId || !UUID_RE.test(String(employeeId))) {
    throw makeErr_("A valid employeeId is required.", 400);
  }
  const cleanMethod = String(niCalculationMethod || "standard").trim().toLowerCase();
  if (!VALID_NI_METHODS.has(cleanMethod)) {
    throw makeErr_("Invalid NI calculation method.", 400);
  }
  const cleanAppDate = directorAppointedDate ? parseTermDateToIso(directorAppointedDate) : "";
  if (directorAppointedDate && !cleanAppDate) {
    throw makeErr_("Invalid director appointed date.", 400);
  }

  const sbCtx = await resolveCtx_({ clientId, clientName });
  const supabase = getSupabaseAdmin();
  const { data: emp, error: empErr } = await supabase
    .from("pulse_employees")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", employeeId)
    .maybeSingle();
  if (empErr) throw makeErr_(`Failed loading employee: ${empErr.message}`, 500);
  if (!emp) throw makeErr_("Employee not found.", 404);

  const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });
  const rawScalars =
    emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
  if (cleanMethod !== "standard") rawScalars._niCalculationMethod = cleanMethod;
  else delete rawScalars._niCalculationMethod;
  if (cleanAppDate) rawScalars._directorAppointedDate = cleanAppDate;
  else delete rawScalars._directorAppointedDate;

  /** @type {Record<string, any>} */
  const empPatch = { raw_scalars: rawScalars };
  if (schemaSt.employeeColsReady) {
    empPatch.ni_calculation_method = cleanMethod;
    empPatch.director_appointed_date = cleanAppDate;
  }

  let nextTerms = [];
  const cutoffYmd = new Date().toISOString().slice(0, 10);
  if (schemaSt.termsTableReady) {
    const { data: exTermsLoaded, error: exErr } = await supabase
      .from("pulse_employee_terms")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("employee_id", employeeId)
      .order("effective_from_date", { ascending: true })
      .range(0, 499);
    if (exErr) throw makeErr_(`Failed loading employee terms: ${exErr.message}`, 500);
    if (Array.isArray(exTermsLoaded) && exTermsLoaded.length > 0) {
      const targetIds = [];
      for (let i = 0; i < exTermsLoaded.length; i++) {
        const t = exTermsLoaded[i];
        const nextT = exTermsLoaded[i + 1];
        const explicitEnd = String(t.effective_to_date || "").trim();
        const chainedEnd = explicitEnd || (nextT?.effective_from_date ? shiftIsoDate(nextT.effective_from_date, -1) : "");
        if (!chainedEnd || chainedEnd >= cutoffYmd) targetIds.push(t.id);
      }
      if (targetIds.length > 0) {
        const { error: updTermsErr } = await supabase
          .from("pulse_employee_terms")
          .update({
            ni_calculation_method: cleanMethod,
            director_appointed_date: cleanAppDate,
          })
          .eq("client_id", sbCtx.clientId)
          .eq("employee_id", employeeId)
          .in("id", targetIds);
        if (updTermsErr) throw makeErr_(`Failed updating term NI method: ${updTermsErr.message}`, 500);
      }
      const idSet = new Set(targetIds);
      nextTerms = exTermsLoaded.map((t) =>
        idSet.has(t.id)
          ? { ...t, ni_calculation_method: cleanMethod, director_appointed_date: cleanAppDate }
          : t
      );
    }
  } else if (Array.isArray(emp?.metadata?._employeeTerms)) {
    nextTerms = emp.metadata._employeeTerms.map((t) => {
      const effTo = String(t.effective_to_date || "").trim();
      const shouldUpdate = !effTo || effTo >= cutoffYmd;
      return shouldUpdate
        ? { ...t, ni_calculation_method: cleanMethod, director_appointed_date: cleanAppDate }
        : t;
    });
    empPatch.metadata = { ...(emp.metadata || {}), _employeeTerms: nextTerms };
  }

  const { error: empUpdErr } = await supabase
    .from("pulse_employees")
    .update(empPatch)
    .eq("client_id", sbCtx.clientId)
    .eq("id", employeeId);
  if (empUpdErr) throw makeErr_(`Failed saving NI settings: ${empUpdErr.message}`, 500);

  if (alsoSyncBudget) {
    await syncAlignedBudgetSalariesFromLive(supabase, sbCtx.clientId, {
      clientName: sbCtx.clientName,
      userEmail: String(sessionUser?.email || "user"),
    });
  }

  try {
    const { syncEmployeeOneOffBonusesToEmployees_ } = await import("./employeeBonusesService.js");
    await syncEmployeeOneOffBonusesToEmployees_({
      supabase,
      sbCtx,
      targetEmployeeIds: [employeeId],
    });
  } catch (bonusErr) {
    console.warn(`[employeeTermsService] Bonus Employer NI resync warning: ${bonusErr?.message || bonusErr}`);
  }

  try {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
      deferComparisonRecompute: true,
    });
  } finally {
    await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, [
      "salaries",
      "outgoings",
      "budget",
      "views",
      "dashboard",
      "performance",
      "cash",
    ]).catch(() => null);
  }

  return {
    success: true,
    niCalculationMethod: cleanMethod,
    directorAppointedDate: cleanAppDate,
    terms: nextTerms,
    message: "National Insurance settings updated.",
  };
}

/**
 * Mirrors an inline roster table edit (`saveEmployeeDataDirect`) onto the active
 * `pulse_employee_terms` row when terms already exist for that employee.
 * @param {{ supabase: any, sbCtx: any, employeeRow: any }} params
 */
export async function syncActiveEmployeeTermFromRosterEdit_({ supabase, sbCtx, employeeRow }) {
  if (!supabase || !sbCtx?.clientId || !employeeRow?.id) return;
  const st = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase }).catch(() => ({
    termsTableReady: false,
  }));
  if (!st.termsTableReady) return;
  const { data: exTerms, error } = await supabase
    .from("pulse_employee_terms")
    .select("id, effective_from_date, effective_to_date")
    .eq("client_id", sbCtx.clientId)
    .eq("employee_id", employeeRow.id)
    .order("effective_from_date", { ascending: true })
    .range(0, 499);
  if (error || !Array.isArray(exTerms) || exTerms.length === 0) return;

  const todayIso = new Date().toISOString().slice(0, 10);
  // Compute chained effective_to_date and scan newest-first so superseded open-ended historical terms are never overwritten
  let target = null;
  for (let i = exTerms.length - 1; i >= 0; i--) {
    const t = exTerms[i];
    const nextT = exTerms[i + 1];
    const explicitEnd = String(t.effective_to_date || "").trim();
    const chainedEnd = explicitEnd || (nextT?.effective_from_date ? shiftIsoDate(nextT.effective_from_date, -1) : "");
    if (String(t.effective_from_date) <= todayIso && (!chainedEnd || chainedEnd >= todayIso)) {
      target = t;
      break;
    }
  }
  if (!target) {
    target = exTerms[exTerms.length - 1];
  }
  const { error: updErr } = await supabase
    .from("pulse_employee_terms")
    .update({
      role_title: String(employeeRow.role_title || "").trim(),
      fte_salary: round2(Number(employeeRow.fte_salary) || 0),
      fte: Number(employeeRow.fte) || 1,
      delivery_pct: parseDeliveryFractionSafe(employeeRow.delivery_pct, 0),
      pension_pct: String(employeeRow.pension_pct || "Yes").trim() || "Yes",
      student_loan_plan: String(employeeRow.student_loan_plan || "No").trim() || "No",
    })
    .eq("client_id", sbCtx.clientId)
    .eq("id", target.id);
  if (updErr) {
    console.warn(`[employeeTermsService] Roster term sync warning: ${updErr.message}`);
  }
}

void serialToSheetDate;
