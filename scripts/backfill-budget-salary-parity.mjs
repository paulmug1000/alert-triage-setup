/**
 * ============================================================================
 * PULSE CLI — BACKFILL BUDGET SALARY PARITY METADATA
 * ============================================================================
 * Populates `fte_salary`, `fte`, and `pension_opt_in` (plus `raw_scalars`
 * mirrors `_fteSalary`, `_fte`, `_pensionOptIn` and updated `equiv_salary`)
 * on future-FY (`fy_start_ym >= '2027-01'`) `pulse_budget_items` salary rows by
 * matching each employee name against `pulse_employees`, and verifies pre-EA &
 * post-EA parity against `Salaries` rollups.
 *
 * Safety & Hardening:
 *   - Defaults to `--dry-run` (0 Supabase mutations). Pass `--apply` to write.
 *   - Automatically handles both pre-migration (`raw_scalars` only) and
 *     post-migration (`0054_budget_salary_parity.sql`) schemas.
 *   - Optional `--client "<client name>"` filter.
 *
 * Usage:
 *   node scripts/backfill-budget-salary-parity.mjs
 *   node scripts/backfill-budget-salary-parity.mjs --client "Get Better"
 *   node scripts/backfill-budget-salary-parity.mjs --apply
 *   node scripts/backfill-budget-salary-parity.mjs --client "Get Better" --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

loadEnvLocalIfNeeded();

const args = process.argv.slice(2);
const apply = args.includes("--apply") && !args.includes("--dry-run");
const clientFlagIdx = args.indexOf("--client");
const clientFilter =
  clientFlagIdx >= 0 && args[clientFlagIdx + 1]
    ? String(args[clientFlagIdx + 1]).trim().toLowerCase()
    : "";

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
  recalculateClientPureRelational,
} = await import("../services/calcEngine/pureRelationalCalcEngine.js");
const { checkBudgetSalaryParitySchemaStatus } = await import(
  "../services/budgetSalaryParitySchemaStatus.js"
);
const {
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  isBudgetSalaryParityFy,
  parsePensionOptInFlag,
  resolveBudgetSalaryFields,
} = await import("../utils/payrollCalcCore.js");
const { redisClient } = await import("../services/redisClient.js");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const fmtGbp = (n) => `£${(Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function main() {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable (check .env.local).");
    process.exit(1);
  }

  const paritySchema = await checkBudgetSalaryParitySchemaStatus(supabase);
  console.log(
    `Mode: ${apply ? "APPLY (LIVE WRITES ENABLED)" : "DRY-RUN (0 mutations)"} | Migration 0054 schemaReady=${paritySchema.schemaReady}`
  );
  if (!paritySchema.schemaReady) {
    console.log(
      "Note: Migration 0054 columns are not yet present; parity fields will be written to raw_scalars only unless 0054_budget_salary_parity.sql is applied first."
    );
  }

  const { data: rawClients, error: clientsErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .eq("status", "live")
    .order("client_name", { ascending: true })
    .range(0, 999);
  if (clientsErr) {
    throw new Error(`Failed loading active clients: ${clientsErr.message}`);
  }
  const allClients = (rawClients || []).map((c) => ({ clientId: c.id, clientName: c.client_name }));
  const targetClients = allClients.filter((c) => {
    if (!c?.clientId || !c?.clientName) return false;
    if (clientFilter && String(c.clientName).trim().toLowerCase() !== clientFilter) return false;
    return true;
  });

  if (targetClients.length === 0) {
    console.log(clientFilter ? `No matching client found for "${clientFilter}".` : "No active clients found.");
    return;
  }

  let totalRowsInspected = 0;
  let totalRowsUpdated = 0;
  let maxAbsDelta = 0;

  for (const client of targetClients) {
    const inputs = await loadPureRelationalInputs(supabase, client.clientId);
    const budgetItems = Array.isArray(inputs?.budgetItems) ? inputs.budgetItems : [];
    const employees = Array.isArray(inputs?.employees) ? inputs.employees : [];

    const minFyStartYm =
      inputs?.nbToFindRow?.budget_rollups?.salaryParityMinFyStartYm ||
      DEFAULT_SALARY_PARITY_MIN_FY_START_YM;
    const parityByFy = inputs?.nbToFindRow?.budget_rollups?.salaryParityByFy || null;

    const futureSalaryItems = budgetItems.filter(
      (b) =>
        b?.section === "salary" &&
        isBudgetSalaryParityFy(String(b?.fy_start_ym || "").trim(), { minFyStartYm, parityByFy })
    );

    if (futureSalaryItems.length === 0) {
      if (clientFilter) {
        console.log(`[${client.clientName}] No future-FY (>= ${minFyStartYm}) budget salary rows found.`);
      }
      continue;
    }

    console.log(`\n=== ${client.clientName} (${client.clientId}) ===`);
    console.log(`Future-FY salary rows: ${futureSalaryItems.length} (Employees table rows: ${employees.length})`);

    const empByName = new Map();
    for (const emp of employees) {
      const key = String(emp?.employee_name || "").trim().toLowerCase();
      if (!key) continue;
      if (!empByName.has(key)) empByName.set(key, emp);
    }

    const beforeCalc = runPureRelationalCalculation(inputs);
    const simulatedBudgetItems = budgetItems.map((b) => ({
      ...b,
      raw_scalars: b?.raw_scalars && typeof b.raw_scalars === "object" ? { ...b.raw_scalars } : {},
    }));
    const simById = new Map(simulatedBudgetItems.map((b) => [b.id, b]));
    const dbPatches = [];

    for (const bItem of futureSalaryItems) {
      totalRowsInspected += 1;
      const empNameKey = String(bItem.name || "").trim().toLowerCase();
      if (!empNameKey) continue;
      const matchedEmp = empByName.get(empNameKey) || null;
      const curResolved = resolveBudgetSalaryFields(bItem);

      let targetFteSalary = curResolved.fteSalary;
      let targetFte = curResolved.fte;
      let targetPensionOptIn = curResolved.hasPension;
      let targetEquiv = curResolved.equivSalary;

      if (matchedEmp) {
        const rawEmpSal = Number(matchedEmp.fte_salary);
        const rawEmpFte = Number(matchedEmp.fte);
        targetFteSalary = Number.isFinite(rawEmpSal) && rawEmpSal >= 0 ? round2(rawEmpSal) : curResolved.fteSalary;
        targetFte = Number.isFinite(rawEmpFte) && rawEmpFte > 0 ? round4(rawEmpFte) : 1;
        targetPensionOptIn = parsePensionOptInFlag(matchedEmp.pension_pct ?? matchedEmp.pension_opt_in, true);
        targetEquiv = round2(targetFteSalary * targetFte);
      }

      const simRow = simById.get(bItem.id);
      const nextRawScalars = {
        ...(simRow.raw_scalars || {}),
        1: targetEquiv,
        _fteSalary: targetFteSalary,
        _fte: targetFte,
        _pensionOptIn: targetPensionOptIn,
      };

      const needsScalarPatch =
        round2(bItem.raw_scalars?._fteSalary) !== targetFteSalary ||
        !Object.prototype.hasOwnProperty.call(bItem.raw_scalars || {}, "_fteSalary") ||
        round4(bItem.raw_scalars?._fte) !== targetFte ||
        !Object.prototype.hasOwnProperty.call(bItem.raw_scalars || {}, "_fte") ||
        parsePensionOptInFlag(bItem.raw_scalars?._pensionOptIn, true) !== targetPensionOptIn ||
        !Object.prototype.hasOwnProperty.call(bItem.raw_scalars || {}, "_pensionOptIn") ||
        round2(bItem.equiv_salary) !== targetEquiv;

      const needsColPatch =
        paritySchema.schemaReady &&
        (round2(bItem.fte_salary) !== targetFteSalary ||
          bItem.fte_salary == null ||
          round4(bItem.fte) !== targetFte ||
          bItem.fte == null ||
          bItem.pension_opt_in !== targetPensionOptIn);

      if (needsScalarPatch || needsColPatch) {
        totalRowsUpdated += 1;
        console.log(
          `  - Row ${bItem.sheet_row_num} (${bItem.fy_start_ym}) "${bItem.name}": ` +
            `FTE sal ${fmtGbp(curResolved.fteSalary)} -> ${fmtGbp(targetFteSalary)}, ` +
            `FTE ${curResolved.fte} -> ${targetFte}, ` +
            `Pension ${curResolved.hasPension ? "Yes" : "No"} -> ${targetPensionOptIn ? "Yes" : "No"}` +
            (matchedEmp ? " [matched pulse_employees]" : " [budget-only]")
        );

        simRow.equiv_salary = targetEquiv;
        simRow.raw_scalars = nextRawScalars;
        if (paritySchema.schemaReady) {
          simRow.fte_salary = targetFteSalary;
          simRow.fte = targetFte;
          simRow.pension_opt_in = targetPensionOptIn;
        }

        dbPatches.push({
          id: bItem.id,
          equiv_salary: targetEquiv,
          raw_scalars: nextRawScalars,
          ...(paritySchema.schemaReady
            ? { fte_salary: targetFteSalary, fte: targetFte, pension_opt_in: targetPensionOptIn }
            : {}),
        });
      }
    }

    const afterCalc = runPureRelationalCalculation({
      ...inputs,
      budgetItems: simulatedBudgetItems,
    });

    const months = afterCalc?.fyCalendar?.months || [];
    console.log("\n  Month    | Salaries Pre-EA | Budget Pre-EA | Salaries Post-EA | Budget Post-EA | Post-EA Delta");
    console.log("  ---------+-----------------+---------------+------------------+----------------+--------------");
    for (let m = 0; m < months.length; m++) {
      const mInfo = months[m];
      const fyStartYm = months[Math.floor(m / 12) * 12]?.ym || "";
      if (!isBudgetSalaryParityFy(fyStartYm, { minFyStartYm, parityByFy })) continue;

      const sr = afterCalc?.salariesResult?.monthlyRollups?.[m] || null;
      const salPreEa = Number(sr?.grossStaffCost) || 0;
      const salPostEa =
        (Number(sr?.netDeliveryStaffCost) || 0) + (Number(sr?.netNonDeliveryStaffCost) || 0);

      const bPreR113 = Number(beforeCalc?.budgetResult?.rows?.R113?.[m]) || 0;
      const bPreR114 = Number(beforeCalc?.budgetResult?.rows?.R114?.[m]) || 0;
      const bPreR115 = Number(beforeCalc?.budgetResult?.rows?.R115?.[m]) || 0;
      const beforePreEa = bPreR113 + bPreR114 + bPreR115;

      const aR113 = Number(afterCalc?.budgetResult?.rows?.R113?.[m]) || 0;
      const aR114 = Number(afterCalc?.budgetResult?.rows?.R114?.[m]) || 0;
      const aR115 = Number(afterCalc?.budgetResult?.rows?.R115?.[m]) || 0;
      const budPreEa = aR113 + aR114 + aR115;
      const budPostEa = aR113 + aR114;

      const deltaPostEa = round2(budPostEa - salPostEa);
      maxAbsDelta = Math.max(maxAbsDelta, Math.abs(deltaPostEa));

      console.log(
        `  ${String(mInfo.ym).padEnd(8)} | ${fmtGbp(salPreEa).padStart(15)} | ${fmtGbp(budPreEa).padStart(13)} | ${fmtGbp(salPostEa).padStart(16)} | ${fmtGbp(budPostEa).padStart(14)} | ${fmtGbp(deltaPostEa).padStart(13)}` +
          (Math.abs(beforePreEa - budPreEa) >= 0.01 ? ` (was ${fmtGbp(beforePreEa)})` : "")
      );
    }

    if (apply && dbPatches.length > 0) {
      for (const patch of dbPatches) {
        const { id, ...fields } = patch;
        const { error: upErr } = await supabase
          .from("pulse_budget_items")
          .update(fields)
          .eq("id", id)
          .eq("client_id", client.clientId);
        if (upErr) {
          throw new Error(`Failed updating budget item ${id}: ${upErr.message}`);
        }
      }
      await recalculateClientPureRelational({
        clientId: client.clientId,
        clientName: client.clientName,
        persist: true,
        dirtyDomains: ["budget"],
      });
      console.log(`  Applied ${dbPatches.length} patch(es) and recalculated rollups for ${client.clientName}.`);
    }
  }

  console.log(
    `\nSummary: inspected=${totalRowsInspected}, rowsNeedingBackfill=${totalRowsUpdated}, maxAbsPostEaDelta=${fmtGbp(maxAbsDelta)}, mode=${apply ? "APPLY" : "DRY-RUN"}`
  );
}

try {
  await main();
} finally {
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}
