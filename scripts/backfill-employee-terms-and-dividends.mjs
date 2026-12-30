// @ts-check
/**
 * ============================================================================
 * PHASE 5 (0077) — BACKFILL EMPLOYEE TERMS & DIRECTOR DIVIDEND SCHEDULES
 * (`scripts/backfill-employee-terms-and-dividends.mjs`)
 * ============================================================================
 * Defaults strictly to `--dry-run` (zero DB/Sheet writes).
 * Use `--apply` (and optional `--client="<name>"`) AFTER executing
 * `0077_effective_employee_terms_and_director_dividends.sql` in Supabase and
 * deploying `v3.106`.
 *
 * Guarantees `£0.00` financial drift (`maxAbsDiff < 0.005`) via in-memory
 * `runPureRelationalCalculation` before/after comparison before writing any row.
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const ENV_PATH = path.join(APP_ROOT, ".env.local");
if (fs.existsSync(ENV_PATH)) {
  const txt = fs.readFileSync(ENV_PATH, "utf8");
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const clientArg = args.find((a) => a.startsWith("--client="));
const ONLY_CLIENT = clientArg ? clientArg.slice("--client=".length).trim().toLowerCase() : "";

const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
const { checkEmployeeTermsAndDividendsSchemaStatus } = await import("../services/employeeTermsAndDividendsSchemaStatus.js");
const { loadPureRelationalInputs, runPureRelationalCalculation } = await import("../services/calcEngine/pureRelationalCalcEngine.js");
const { evalSafeArithmeticFormula_ } = await import("../services/calcEngine/outgoingsCalc.js");
const { parseTermDateToIso, parseDeliveryFractionSafe, compileDirectorDividendSchedules } = await import("../utils/employeeTermsEngine.js");

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** @param {any} a @param {any} b @param {string} label */
function maxDiffArr_(a, b, label) {
  let max = 0;
  let worst = "";
  const len = Math.max(Array.isArray(a) ? a.length : 0, Array.isArray(b) ? b.length : 0);
  for (let i = 0; i < len; i++) {
    const va = Number(a?.[i]) || 0;
    const vb = Number(b?.[i]) || 0;
    const d = Math.abs(va - vb);
    if (d > max) {
      max = d;
      worst = `${label}[${i}]: ${ROUND2(va)} -> ${ROUND2(vb)} (diff=${d.toFixed(6)})`;
    }
  }
  return { max, worst };
}

/** @param {any} before @param {any} after */
function compareCalcs_(before, after) {
  const checks = [
    ["Salaries.grossStaffCost", before.salariesResult?.monthlyRollups?.map((m) => m.grossStaffCost), after.salariesResult?.monthlyRollups?.map((m) => m.grossStaffCost)],
    ["Salaries.netDelivery", before.salariesResult?.monthlyRollups?.map((m) => m.netDeliveryStaffCost), after.salariesResult?.monthlyRollups?.map((m) => m.netDeliveryStaffCost)],
    ["Salaries.netNonDelivery", before.salariesResult?.monthlyRollups?.map((m) => m.netNonDeliveryStaffCost), after.salariesResult?.monthlyRollups?.map((m) => m.netNonDeliveryStaffCost)],
    ["Salaries.eaClaimed", before.salariesResult?.monthlyRollups?.map((m) => m.eaClaimed), after.salariesResult?.monthlyRollups?.map((m) => m.eaClaimed)],
    ["Salaries.hmrcPayable", before.salariesResult?.monthlyRollups?.map((m) => m.hmrcPayable), after.salariesResult?.monthlyRollups?.map((m) => m.hmrcPayable)],
    ["Salaries.totalCash", before.salariesResult?.monthlyRollups?.map((m) => m.totalSalariesCash), after.salariesResult?.monthlyRollups?.map((m) => m.totalSalariesCash)],
    ["Outgoings.R6", before.outgoingsResult?.R6, after.outgoingsResult?.R6],
    ["Outgoings.R7", before.outgoingsResult?.R7, after.outgoingsResult?.R7],
    ["Outgoings.R8", before.outgoingsResult?.R8, after.outgoingsResult?.R8],
    ["Outgoings.R118", before.outgoingsResult?.R118, after.outgoingsResult?.R118],
    ["Outgoings.R120", before.outgoingsResult?.R120, after.outgoingsResult?.R120],
    ["Outgoings.R121", before.outgoingsResult?.R121, after.outgoingsResult?.R121],
    ["Outgoings.R122", before.outgoingsResult?.R122, after.outgoingsResult?.R122],
    ["Outgoings.R123", before.outgoingsResult?.R123, after.outgoingsResult?.R123],
    ["Performance.R47", before.performanceResult?.rows?.R47, after.performanceResult?.rows?.R47],
    ["Cash.R8", before.cashResult?.rows?.R8, after.cashResult?.rows?.R8],
    ["Cash.R10", before.cashResult?.rows?.R10, after.cashResult?.rows?.R10],
    ["Cash.R34", before.cashResult?.rows?.R34, after.cashResult?.rows?.R34],
  ];
  let maxAbs = 0;
  let worst = "";
  for (const [label, a, b] of checks) {
    const res = maxDiffArr_(a, b, /** @type {string} */ (label));
    if (res.max > maxAbs) {
      maxAbs = res.max;
      worst = res.worst;
    }
  }
  return { maxAbs, worst };
}

const supabase = getSupabaseAdmin();
const schemaSt = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase, bypassCache: true });
console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN"} | Schema 0077 ready:`, schemaSt);
if (APPLY && !schemaSt.schemaReady) {
  console.error("Aborting --apply: Migration 0077 DDL has not been executed in Supabase yet.");
  process.exit(1);
}

const { data: clients, error: clErr } = await supabase
  .from("clients")
  .select("id, client_name, status, metadata")
  .eq("status", "live")
  .order("client_name");
if (clErr) throw clErr;

let totalTermsToSeed = 0;
let totalSchedulesToSeed = 0;
let totalItemsToSeed = 0;
let driftFailures = 0;

for (const cl of clients || []) {
  if (ONLY_CLIENT && String(cl.client_name || "").toLowerCase() !== ONLY_CLIENT) continue;

  const inputs = await loadPureRelationalInputs(supabase, cl.id);
  const beforeCalc = runPureRelationalCalculation(inputs);

  const existingTermsRes = schemaSt.termsTableReady
    ? await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_employee_terms")
          .select("id, employee_id, effective_from_date")
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
          .range(from, to)
      )
    : { data: [], error: null };
  if (existingTermsRes?.error) {
    throw new Error(`[${cl.client_name}] Failed loading pulse_employee_terms: ${existingTermsRes.error.message || existingTermsRes.error}`);
  }
  const existingEmpIdsWithTerms = new Set(
    (existingTermsRes.data || []).map((t) => String(t.employee_id))
  );

  const fyStartIso = parseTermDateToIso(inputs.tenantKeyInfo?.fy_start_date) || "2020-01-01";
  const seedTerms = [];
  for (const emp of inputs.employees || []) {
    if (!emp?.id) continue;
    if (emp?.metadata?._isSystemCommissionRow ?? emp?.raw_scalars?._isSystemCommissionRow) continue;
    if (existingEmpIdsWithTerms.has(String(emp.id))) continue;
    const fromIso = parseTermDateToIso(emp.start_date) || fyStartIso;
    const toIso = parseTermDateToIso(emp.end_date) || "";
    seedTerms.push({
      id: crypto.randomUUID(),
      client_id: cl.id,
      client_name: cl.client_name,
      employee_id: emp.id,
      effective_from_date: fromIso,
      effective_to_date: toIso,
      role_title: String(emp.role_title || "").trim(),
      fte_salary: ROUND2(Number(emp.fte_salary) || 0),
      fte: Number(emp.fte) || 1,
      delivery_pct: Number(parseDeliveryFractionSafe(emp.delivery_pct, 0).toFixed(6)),
      pension_pct: String(emp.pension_pct || "Yes").trim() || "Yes",
      student_loan_plan: String(emp.student_loan_plan || "No").trim() || "No",
      ni_calculation_method: "standard",
      director_appointed_date: "",
      change_type: "initial",
      note: "Backfilled from employee baseline",
      created_by: "migration_0077_backfill",
    });
  }

  // Dividend schedules backfill
  const existingSchedsRes = schemaSt.dividendsTablesReady
    ? await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_director_dividend_schedules")
          .select("id")
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
          .range(from, to)
      )
    : { data: [], error: null };
  if (existingSchedsRes?.error) {
    throw new Error(`[${cl.client_name}] Failed loading pulse_director_dividend_schedules: ${existingSchedsRes.error.message || existingSchedsRes.error}`);
  }

  const seedSchedules = [];
  const seedItems = [];
  if ((existingSchedsRes.data || []).length === 0) {
    const divRows = (inputs.outgoingItems || []).filter((o) => {
      const rn = Number(o?.sheet_row_num);
      return rn === 118 || rn === 119 || String(o?.section || "").toLowerCase() === "dividend";
    });
    for (let idx = 0; idx < divRows.length; idx++) {
      const d = divRows[idx];
      const monthlyYm = d.monthly_ym_amounts && typeof d.monthly_ym_amounts === "object" ? d.monthly_ym_amounts : {};
      const fMap = d.field_formulas && typeof d.field_formulas === "object" ? d.field_formulas : {};
      /** @type {Record<string, string>} */
      const preservedFormulas = {};
      const itemDrafts = [];
      const nonZeroAmts = [];
      for (const [ym, rawV] of Object.entries(monthlyYm)) {
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        const fStr = fMap[`ym:${ym}`];
        let num = Number(String(rawV ?? 0).replace(/[£$€,\s]/g, ""));
        if (typeof fStr === "string" && fStr.trim().startsWith("=")) {
          const ev = evalSafeArithmeticFormula_(fStr);
          if (ev !== null) {
            num = ev;
            preservedFormulas[ym] = fStr.trim();
          }
        }
        if (!Number.isFinite(num) || Math.abs(num) < 1e-9) continue;
        nonZeroAmts.push(ROUND2(num));
        itemDrafts.push({ ym, amount: ROUND2(num) });
      }
      if (itemDrafts.length === 0) continue;
      const firstAmt = nonZeroAmts[0] || 0;
      const allSameAmt = nonZeroAmts.every((a) => Math.abs(a - firstAmt) < 0.01);
      const schedId = crypto.randomUUID();
      const delPct = Number(parseDeliveryFractionSafe(d.delivery_pct, 0).toFixed(6));
      const sortedYms = itemDrafts.map((x) => x.ym).sort();
      seedSchedules.push({
        id: schedId,
        client_id: cl.id,
        client_name: cl.client_name,
        director_name: String(d.name || "Div in lieu of salary").trim() || "Div in lieu of salary",
        employee_id: null,
        delivery_pct: delPct,
        frequency: allSameAmt ? "monthly" : "custom",
        default_amount: ROUND2(firstAmt),
        start_ym: sortedYms[0] || "",
        end_ym: sortedYms[sortedYms.length - 1] || "",
        is_active: true,
        sort_order: idx,
        notes: "Backfilled from Outgoings dividend row",
        metadata: Object.keys(preservedFormulas).length > 0 ? { _preservedFormulasByYm: preservedFormulas } : {},
        created_by: "migration_0077_backfill",
      });
      for (const idr of itemDrafts) {
        seedItems.push({
          id: crypto.randomUUID(),
          client_id: cl.id,
          client_name: cl.client_name,
          schedule_id: schedId,
          period_ym: idr.ym,
          amount: idr.amount,
          delivery_pct: delPct,
          status: "planned",
          notes: "",
        });
      }
    }
  }

  // Simulate post-backfill calculation in memory to guarantee £0.00 drift
  let simOutgoings = inputs.outgoingItems;
  if (seedSchedules.length > 0) {
    const compiled = compileDirectorDividendSchedules({
      schedules: seedSchedules,
      items: seedItems,
      horizonYms: beforeCalc.fyCalendar?.months?.map((m) => m.ym) || [],
    });
    simOutgoings = (inputs.outgoingItems || []).map((o) => {
      if (Number(o.sheet_row_num) === 118) {
        return {
          ...o,
          delivery_pct: compiled.row118.deliveryPct,
          monthly_ym_amounts: compiled.row118.monthlyYmAmounts,
          field_formulas: Object.fromEntries(
            Object.entries(compiled.row118.fieldFormulasByYm).map(([ym, f]) => [`ym:${ym}`, f])
          ),
        };
      }
      return o;
    });
  }

  const afterCalc = runPureRelationalCalculation({
    ...inputs,
    employeeTerms: [...(inputs.employeeTerms || []), ...seedTerms],
    outgoingItems: simOutgoings,
  });
  const diff = compareCalcs_(beforeCalc, afterCalc);
  const ok = diff.maxAbs < 0.005;
  if (!ok) driftFailures += 1;

  console.log(
    `[${cl.client_name}] terms=+${seedTerms.length} divSchedules=+${seedSchedules.length} divItems=+${seedItems.length} maxDiff=£${diff.maxAbs.toFixed(4)} ${ok ? "OK" : `DRIFT(${diff.worst})`}`
  );

  if (APPLY && ok) {
    if (seedTerms.length > 0) {
      const { error: tErr } = await supabase
        .from("pulse_employee_terms")
        .upsert(seedTerms, { onConflict: "client_id,employee_id,effective_from_date" });
      if (tErr) throw new Error(`[${cl.client_name}] Failed seeding pulse_employee_terms: ${tErr.message}`);
    }
    if (seedSchedules.length > 0) {
      const { error: sErr } = await supabase.from("pulse_director_dividend_schedules").insert(seedSchedules);
      if (sErr) throw new Error(`[${cl.client_name}] Failed seeding pulse_director_dividend_schedules: ${sErr.message}`);
    }
    if (seedItems.length > 0) {
      for (let i = 0; i < seedItems.length; i += 200) {
        const { error: iErr } = await supabase
          .from("pulse_director_dividend_items")
          .upsert(seedItems.slice(i, i + 200), { onConflict: "client_id,schedule_id,period_ym" });
        if (iErr) throw new Error(`[${cl.client_name}] Failed seeding pulse_director_dividend_items: ${iErr.message}`);
      }
    }
  }

  totalTermsToSeed += seedTerms.length;
  totalSchedulesToSeed += seedSchedules.length;
  totalItemsToSeed += seedItems.length;
}

console.log(
  `SUMMARY (${APPLY ? "APPLY" : "DRY-RUN"}): terms=${totalTermsToSeed} divSchedules=${totalSchedulesToSeed} divItems=${totalItemsToSeed} driftFailures=${driftFailures}`
);
process.exit(driftFailures > 0 ? 1 : 0);
