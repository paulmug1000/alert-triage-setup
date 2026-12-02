/**
 * ============================================================================
 * RESYNC PHASE 7D SALARIES DERIVED DRIFT
 * ============================================================================
 * Audits all active Phase 7D clients (`inputs_read_mode === "relational"`) for
 * drift between stored `pulse_employees` / `pulse_nb_to_find.salaries_rollups`
 * (and downstream `Outgoings` salary rows 6..8) vs fresh evaluation via
 * `evaluateIncrementalFinancialCore(ctx, ["Salaries"], { source: "db" })`.
 *
 * Defaults to --dry-run. Pass --apply to persist corrections.
 * Optional --client="<Client Name>" to scope to a single tenant.
 *
 * Usage:
 *   cd c:\Code\pulse-ecosystem\pulse-management-system
 *   node --env-file=.env.local scripts/resync-salaries-phase7d-drift.mjs
 *   node --env-file=.env.local scripts/resync-salaries-phase7d-drift.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { syncPhase3OperatingInputsIfEnabled_, syncPhase5FinancialsIfEnabled_ } from "../services/masterEngineRecomputeService.js";
import { evaluateIncrementalFinancialCore, PHASE5_OUTPUT_TABS } from "../services/relationalCalcService.js";
import { preloadClientRelationalInputsBundle, reconstructRelationalTabFromBundle } from "../services/relationalInputsService.js";
import { invalidateSalariesCache } from "../services/salariesService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const clientFlag = args.find((a) => a.startsWith("--client="));
const CLIENT_FILTER = clientFlag ? clientFlag.slice("--client=".length).trim().toLowerCase() : "";

function normCell(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) / 100 : String(v);
  const s = String(v).trim();
  const n = Number(s);
  if (s !== "" && Number.isFinite(n)) return Math.round(n * 100) / 100;
  return s;
}

function diffBand(gridA, gridB, { startRow0, endRow0, startCol0, endCol0 = null }) {
  let diffs = 0;
  const samples = [];
  const maxR = Math.min(endRow0 + 1, Math.max(gridA.length, gridB.length));
  for (let r = startRow0; r < maxR; r++) {
    const ra = gridA[r] || [];
    const rb = gridB[r] || [];
    const maxC = endCol0 !== null ? endCol0 + 1 : Math.max(ra.length, rb.length);
    for (let c = startCol0; c < maxC; c++) {
      const va = normCell(ra[c]);
      const vb = normCell(rb[c]);
      if (va !== vb) {
        diffs++;
        if (samples.length < 4) {
          samples.push(`r${r + 1}c${c + 1}: stored=${JSON.stringify(va)} recalc=${JSON.stringify(vb)}`);
        }
      }
    }
  }
  return { diffs, samples };
}

async function main() {
  console.log(`Mode: ${APPLY ? "APPLY (will persist fixes)" : "DRY-RUN (read-only)"}`);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client not configured.");

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, inputs_mode, inputs_read_mode, calc_exec_mode, status")
    .order("client_name", { ascending: true });
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targets = (clients || []).filter((c) => {
    if (c.inputs_read_mode !== "relational") return false;
    if (CLIENT_FILTER && String(c.client_name || "").trim().toLowerCase() !== CLIENT_FILTER) return false;
    return true;
  });

  console.log(`Scanning ${targets.length} relational-input client(s)...`);
  let driftedCount = 0;
  let fixedCount = 0;

  for (const cl of targets) {
    const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
    if (!ctx?.clientId) {
      console.log(`- ${cl.client_name}: SKIP (context unavailable)`);
      continue;
    }

    const bundle = await preloadClientRelationalInputsBundle(ctx, {
      includeSalaries: true,
      includeOutgoings: true,
    });
    const storedSal = reconstructRelationalTabFromBundle(bundle, "Salaries").valuesGrid;
    const storedOut = reconstructRelationalTabFromBundle(bundle, "Outgoings").valuesGrid;

    const incRes = await evaluateIncrementalFinancialCore(ctx, ["Salaries"], { source: "db" });
    const recalcSal = incRes?.grids?.Salaries?.values || [];
    const recalcOut = incRes?.grids?.Outgoings?.values || [];

    const salFc = diffBand(storedSal, recalcSal, { startRow0: 153, endRow0: 202, startCol0: 11 });
    const salEff = diffBand(storedSal, recalcSal, { startRow0: 303, endRow0: 357, startCol0: 0 });
    const salSum = diffBand(storedSal, recalcSal, { startRow0: 54, endRow0: 77, startCol0: 11 });
    const outSal = diffBand(storedOut, recalcOut, { startRow0: 5, endRow0: 7, startCol0: 6, endCol0: 50 });

    const salDriftTotal = salFc.diffs + salEff.diffs + salSum.diffs;
    const totalDrift = salDriftTotal + outSal.diffs;

    if (totalDrift === 0) {
      console.log(`- ${cl.client_name}: CLEAN (0 diffs)`);
      continue;
    }

    driftedCount++;
    console.log(`- ${cl.client_name}: DRIFT DETECTED`);
    if (salFc.diffs) console.log(`    Salaries forecast (154..203, c>=12): ${salFc.diffs}`, salFc.samples);
    if (salEff.diffs) console.log(`    Salaries effective (304..358): ${salEff.diffs}`, salEff.samples);
    if (salSum.diffs) console.log(`    Salaries summary (55..78, c>=12): ${salSum.diffs}`, salSum.samples);
    if (outSal.diffs) console.log(`    Outgoings salary rows (6..8): ${outSal.diffs}`, outSal.samples);

    if (!APPLY) continue;

    await syncPhase3OperatingInputsIfEnabled_(ctx, ["Salaries"], incRes.grids, { throwOnError: true });

    if (outSal.diffs > 0) {
      await syncPhase3OperatingInputsIfEnabled_(ctx, ["Outgoings"], incRes.grids, { throwOnError: true });
      if (Array.isArray(incRes.changedPhase5Tabs) && incRes.changedPhase5Tabs.length > 0) {
        const preloadedPhase5 = {};
        for (const p5 of PHASE5_OUTPUT_TABS) {
          const g5 = incRes.grids[p5];
          if (g5?.values?.length) {
            preloadedPhase5[p5] = {
              values_grid: g5.values,
              formulas_grid: g5.formulas,
              notes_grid: g5.notes || {},
              updated_at: new Date().toISOString(),
            };
          }
        }
        await syncPhase5FinancialsIfEnabled_(ctx, incRes.changedPhase5Tabs, preloadedPhase5);
      }
    }

    await invalidateSalariesCache(ctx.masterSheetId, ctx.clientSheetId, { skipRecomputeFlush: true });
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId);
    fixedCount++;
    console.log(`    -> RESYNCED (${outSal.diffs > 0 ? "Salaries + Outgoings + Phase5" : "Salaries only"})`);
  }

  console.log(`\nSummary: ${driftedCount} drifted, ${fixedCount} resynced.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Fatal error:", err?.message || err);
    process.exit(1);
  });
