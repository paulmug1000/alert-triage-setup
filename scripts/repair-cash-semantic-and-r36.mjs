/**
 * ============================================================================
 * REPAIR CASH `semantic_formula` & MISSING ROW 36 (`Actual closing balance`)
 * ============================================================================
 * Scans active tenants in Supabase for:
 *   1. User-editable Cash adjustment rows (`[7,9,11,13,15,17,20,22,25,27,29,30,36]`)
 *      in `pulse_cash_adjustments` whose `formula` compiles cleanly via
 *      `compileA1FormulaToSemantic`, but stored `semantic_formula` is blank or stale.
 *   2. Months present in both `pulse_cash_bank_balances` (non-empty breakdown or
 *      total_balance) and the client's 36-month `fyCalendar`, that are missing
 *      their corresponding `pulse_cash_adjustments` Row 36 record.
 *
 * Defaults strictly to `--dry-run`. Pass `--apply` to persist repairs,
 * recalculate pure-relational statements (`recalculateClientPureRelational`),
 * and invalidate PMA client caches.
 *
 * Usage:
 *   node scripts/repair-cash-semantic-and-r36.mjs --dry-run
 *   node scripts/repair-cash-semantic-and-r36.mjs --client Eleven --dry-run
 *   node scripts/repair-cash-semantic-and-r36.mjs --client Eleven --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

for (const envFile of [".env.local", ".env"]) {
  const full = path.resolve(process.cwd(), envFile);
  if (fs.existsSync(full)) {
    for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
      }
    }
  }
}

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const {
  checkPhase9FoundationSchemaStatus,
  computeFyCalendar,
  loadTenantKeyInfo,
} = await import("../services/tenantKeyInfoService.js");
const { compileA1FormulaToSemantic } = await import("../services/semanticFormulaService.js");
const { isCanonicalCashBlueprintFormula } = await import("../services/calcEngine/statementsCalc.js");
const { buildRow36FormulaFromAccounts } = await import("../services/cashBankBreakdownService.js");
const { recalculateClientPureRelational } = await import("../services/calcEngine/pureRelationalCalcEngine.js");
const { invalidatePmaClientCache } = await import("../services/cacheService.js");
const { buildCashSemanticKeys_ } = await import("../services/relationalInputsService.js");
const { evaluateSafeArithmetic, isActiveClientRow } = await import("../utils/helpers.js");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const clientFlagIdx = args.findIndex((a) => a === "--client" || a.startsWith("--client="));
let CLIENT_FILTER = "";
if (clientFlagIdx >= 0) {
  CLIENT_FILTER = args[clientFlagIdx].startsWith("--client=")
    ? args[clientFlagIdx].slice("--client=".length).trim().toLowerCase()
    : String(args[clientFlagIdx + 1] || "").trim().toLowerCase();
}

const CASH_USER_ADJ_ROWS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);

async function fetchPaginatedRows_(supabase, table, selectCols, clientId) {
  const rows = [];
  for (let from = 0; ; from += 500) {
    let q = supabase.from(table).select(selectCols);
    if (clientId) q = q.eq("client_id", clientId);
    const { data, error } = await q.order("id", { ascending: true }).range(from, from + 499);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 500) break;
  }
  return rows;
}

async function run() {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const schema9 = await checkPhase9FoundationSchemaStatus({ supabase, forceRefresh: true });
  if (!schema9.cashSemanticFormulaReady) {
    throw new Error("Migration 0030 (`pulse_cash_adjustments.semantic_formula`) is not ready in Supabase.");
  }

  const allClients = await fetchPaginatedRows_(
    supabase,
    "clients",
    "id, client_name, status, client_sheet_id, master_sheet_id, phase9_calc_mode, metadata",
    null
  );

  const targets = allClients.filter((c) => {
    if (!isActiveClientRow(c)) return false;
    if (CLIENT_FILTER && String(c.client_name || "").trim().toLowerCase() !== CLIENT_FILTER) {
      return false;
    }
    return true;
  });

  console.log(
    `\n🔍 Cash semantic & Row 36 repair (${APPLY ? "APPLY MODE" : "DRY-RUN"}) — scanning ${targets.length} active client(s)\n`
  );

  let clientsNeedingRepair = 0;
  let totalSemUpdates = 0;
  let totalR36Inserts = 0;

  for (const c of targets) {
    const [adjs, bankBalances, tki] = await Promise.all([
      fetchPaginatedRows_(
        supabase,
        "pulse_cash_adjustments",
        "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, section_key, semantic_line_key, line_key, raw_value, numeric_value, formula, semantic_formula, cell_note",
        c.id
      ),
      fetchPaginatedRows_(
        supabase,
        "pulse_cash_bank_balances",
        "id, client_id, client_name, period_ym, total_balance, accounts, source, updated_at",
        c.id
      ),
      loadTenantKeyInfo(c.id, { supabase }).catch(() => null),
    ]);

    const fyCalendar = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null;
    if (!fyCalendar) {
      console.log(`⚠️ Skipping ${c.client_name}: missing fy_start_date in tenant_key_info`);
      continue;
    }
    const monthByYm = new Map((fyCalendar.months || []).map((m, idx) => [m.ym, idx]));

    // 1. Check user-adjustment formula rows for missing or stale semantic_formula
    const semUpdates = [];
    for (const adj of adjs) {
      const rn = Number(adj.sheet_row_num);
      if (!CASH_USER_ADJ_ROWS.has(rn)) continue;
      const f = String(adj.formula || "").trim();
      if (!f.startsWith("=") || f.toUpperCase().includes("IMPORTRANGE") || isCanonicalCashBlueprintFormula(f, rn)) {
        continue;
      }
      const comp = compileA1FormulaToSemantic(f, {
        contextTab: "Cash",
        fyCalendar,
        rowIndex1: rn,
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
        comp.unresolvedRefs.length === 0 &&
        String(adj.semantic_formula || "") !== comp.semanticFormula
      ) {
        semUpdates.push({
          id: adj.id,
          rowNum: rn,
          colIdx: Number(adj.sheet_col_idx),
          periodYm: adj.period_ym,
          formula: f,
          prevSemantic: adj.semantic_formula || "",
          nextSemantic: comp.semanticFormula,
        });
      }
    }

    // 2. Check pulse_cash_bank_balances missing from pulse_cash_adjustments Row 36
    const existingR36ByYm = new Set(
      adjs.filter((a) => Number(a.sheet_row_num) === 36).map((a) => String(a.period_ym || "").trim())
    );
    const existingR36ByCoord = new Set(
      adjs
        .filter((a) => Number(a.sheet_row_num) === 36)
        .map((a) => Number(a.sheet_col_idx))
    );

    const r36Inserts = [];
    for (const bk of bankBalances) {
      const ym = String(bk.period_ym || "").trim();
      if (!monthByYm.has(ym)) continue;
      const mIdx = monthByYm.get(ym);
      const colIdx = mIdx + 1;
      if (existingR36ByYm.has(ym) || existingR36ByCoord.has(colIdx)) continue;

      const accounts = Array.isArray(bk.accounts) ? bk.accounts : [];
      const hasAccounts = accounts.length > 0;
      const hasTotal = bk.total_balance !== null && bk.total_balance !== undefined && Number.isFinite(Number(bk.total_balance));
      if (!hasAccounts && !hasTotal) continue;

      const built = hasAccounts ? buildRow36FormulaFromAccounts(accounts) : Math.round(Number(bk.total_balance) * 100) / 100;
      const formula = typeof built === "string" && built.startsWith("=") ? built : "";
      let numericVal = null;
      if (formula) {
        const ev = evaluateSafeArithmetic(formula);
        numericVal = typeof ev === "number" && Number.isFinite(ev) ? Math.round(ev * 100) / 100 : null;
      } else if (typeof built === "number" && Number.isFinite(built)) {
        numericVal = Math.round(built * 100) / 100;
      }
      if (numericVal === null && hasTotal) {
        numericVal = Math.round(Number(bk.total_balance) * 100) / 100;
      }

      const sem = buildCashSemanticKeys_({
        rowNum: 36,
        colIdx,
        lineKey: "Actual closing balance",
        periodYm: ym,
      });

      r36Inserts.push({
        client_id: c.id,
        client_name: c.client_name,
        sheet_row_num: 36,
        sheet_col_idx: colIdx,
        section_key: sem.section_key,
        semantic_line_key: sem.semantic_line_key,
        period_ym: ym,
        line_key: "Actual closing balance",
        numeric_value: numericVal,
        raw_value: numericVal,
        formula,
        semantic_formula: formula,
        cell_note: "",
      });
    }

    if (semUpdates.length === 0 && r36Inserts.length === 0) {
      continue;
    }

    clientsNeedingRepair++;
    totalSemUpdates += semUpdates.length;
    totalR36Inserts += r36Inserts.length;

    console.log(`📋 ${c.client_name}: ${semUpdates.length} semantic_formula repair(s), ${r36Inserts.length} missing Row 36 insert(s)`);
    for (const su of semUpdates) {
      console.log(`   - R${su.rowNum} col ${su.colIdx} (${su.periodYm}): ${su.formula} -> ${su.nextSemantic}`);
    }
    for (const ri of r36Inserts) {
      console.log(`   + R36 col ${ri.sheet_col_idx} (${ri.period_ym}): ${ri.formula || ri.numeric_value} (= ${ri.numeric_value})`);
    }

    if (APPLY) {
      for (let i = 0; i < semUpdates.length; i += 25) {
        const slice = semUpdates.slice(i, i + 25);
        const results = await Promise.all(
          slice.map((u) =>
            supabase
              .from("pulse_cash_adjustments")
              .update({ semantic_formula: u.nextSemantic })
              .eq("id", u.id)
              .eq("client_id", c.id)
          )
        );
        const err = results.find((r) => r.error)?.error;
        if (err) throw new Error(`Failed updating semantic_formula for ${c.client_name}: ${err.message}`);
      }

      if (r36Inserts.length > 0) {
        const { error: insErr } = await supabase.from("pulse_cash_adjustments").insert(r36Inserts);
        if (insErr) throw new Error(`Failed inserting missing Row 36 rows for ${c.client_name}: ${insErr.message}`);
      }

      if (String(c.phase9_calc_mode || c.metadata?.phase9_mode || "").toLowerCase() === "pure_relational") {
        await recalculateClientPureRelational({
          clientId: c.id,
          clientName: c.client_name,
          persist: true,
        });
      }
      await invalidatePmaClientCache(c.client_sheet_id, c.master_sheet_id, ["cash", "views", "dashboard"]).catch(() => { });
      console.log(`   ✅ Applied repairs & recalculated ${c.client_name}`);
    }
  }

  console.log(
    `\nSummary: clientsNeedingRepair=${clientsNeedingRepair}, semanticUpdates=${totalSemUpdates}, r36Inserts=${totalR36Inserts}, applied=${APPLY}\n`
  );
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ Repair script failed:", err?.message || err);
    process.exit(1);
  });
