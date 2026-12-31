#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE CLI — PURGE RETIRED `gp_by_pl` ROWS (POST-DEPLOY `v3.229`+)
 * ============================================================================
 * Removes residual dead `gp_by_pl` rows from:
 *   1. `public.pulse_metric_series` (`statement_scope = 'gp_by_pl'`)
 *   2. `public.pulse_financial_statements` (`statement_type = 'gp_by_pl'`)
 *
 * IMPORTANT: Run `--apply` ONLY AFTER Pulse `v3.229`+ is deployed to Vercel
 * so no live process writes new `gp_by_pl` rows during/after the purge.
 * Follow with `supabase/migrations/0095_retire_gp_by_pl.sql` to tighten the
 * database CHECK constraints.
 *
 * Usage:
 *   node --env-file=.env.local scripts/purge-retired-gp-by-pl-rows.mjs           # --dry-run (default)
 *   node --env-file=.env.local scripts/purge-retired-gp-by-pl-rows.mjs --apply   # Batched deletes (5,000 IDs/batch)
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../services/supabaseClient.js";

const BATCH_SIZE = 5000;
const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const DRY_RUN = !APPLY || args.has("--dry-run");

async function countRows(sb, table, col, value) {
  const { count, error } = await sb
    .from(table)
    .select("id", { count: "exact", head: true })
    .eq(col, value);
  if (error) throw new Error(`Count failed on ${table}.${col}='${value}': ${error.message}`);
  return Number(count) || 0;
}

async function deleteInBatches(sb, table, col, value) {
  let totalDeleted = 0;
  let batchNum = 0;
  for (;;) {
    const { data: batch, error: selErr } = await sb
      .from(table)
      .select("id")
      .eq(col, value)
      .limit(BATCH_SIZE);
    if (selErr) throw new Error(`Batch select failed on ${table}: ${selErr.message}`);
    const ids = (batch || []).map((r) => r.id).filter(Boolean);
    if (ids.length === 0) break;

    batchNum += 1;
    const { error: delErr } = await sb.from(table).delete().in("id", ids);
    if (delErr) throw new Error(`Batch delete #${batchNum} failed on ${table}: ${delErr.message}`);
    totalDeleted += ids.length;
    console.log(`  [purge] ${table}: batch #${batchNum} deleted ${ids.length} (total: ${totalDeleted})`);
  }
  return totalDeleted;
}

async function main() {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Failed to initialise Supabase admin client.");

  const modeLabel = DRY_RUN ? "DRY-RUN (read-only, no writes)" : "APPLY (deleting in batches of 5,000)";
  console.log(`=== Purge retired gp_by_pl rows — ${modeLabel} ===`);

  const msCountBefore = await countRows(sb, "pulse_metric_series", "statement_scope", "gp_by_pl");
  const stmtCountBefore = await countRows(sb, "pulse_financial_statements", "statement_type", "gp_by_pl");

  console.log(`  pulse_metric_series (statement_scope='gp_by_pl'): ${msCountBefore}`);
  console.log(`  pulse_financial_statements (statement_type='gp_by_pl'): ${stmtCountBefore}`);

  if (DRY_RUN) {
    console.log(`  Total rows eligible for purge: ${msCountBefore + stmtCountBefore}`);
    console.log("Dry run complete. Re-run with --apply AFTER deploying v3.229+ to Vercel.");
    return;
  }

  const msDeleted = await deleteInBatches(sb, "pulse_metric_series", "statement_scope", "gp_by_pl");
  const stmtDeleted = await deleteInBatches(sb, "pulse_financial_statements", "statement_type", "gp_by_pl");

  const msCountAfter = await countRows(sb, "pulse_metric_series", "statement_scope", "gp_by_pl");
  const stmtCountAfter = await countRows(sb, "pulse_financial_statements", "statement_type", "gp_by_pl");

  console.log(`=== Purge complete ===`);
  console.log(`  pulse_metric_series deleted=${msDeleted}, remaining=${msCountAfter}`);
  console.log(`  pulse_financial_statements deleted=${stmtDeleted}, remaining=${stmtCountAfter}`);
  if (msCountAfter !== 0 || stmtCountAfter !== 0) {
    throw new Error("Residual gp_by_pl rows remain — check whether an older deployment is still writing them.");
  }
  console.log("Next step: apply supabase/migrations/0095_retire_gp_by_pl.sql to tighten CHECK constraints.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FATAL:", err?.message || err);
    process.exit(1);
  });
