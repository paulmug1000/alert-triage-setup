// @ts-check
/**
 * ============================================================================
 * BACKFILL MATCHING & TRIAGE LEARNING AFFINITIES CLI
 * ============================================================================
 * Usage (from pulse-management-system/):
 *   node scripts/backfill-matching-learning.mjs                # dry-run (all active clients)
 *   node scripts/backfill-matching-learning.mjs --client="Foo" # dry-run (single client)
 *   node scripts/backfill-matching-learning.mjs --apply        # write to pulse_matching_affinities
 *
 * Defaults strictly to `--dry-run` (zero DB writes) per AGENTS.md Rule 15.
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { loadActiveClientsForCli } from "./lib/cliSafetyHarness.mjs";

function loadEnvLocal() {
  for (const fname of [".env.local", ".env"]) {
    const p = path.resolve(process.cwd(), fname);
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      if (process.env[key] !== undefined) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  let apply = false;
  let clientFilter = "";
  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg.startsWith("--client=")) clientFilter = arg.slice(9).replace(/^["']|["']$/g, "").trim();
  }
  return { apply, clientFilter };
}

async function main() {
  loadEnvLocal();
  const { apply, clientFilter } = parseArgs(process.argv.slice(2));
  const dryRun = !apply;

  const { getSupabaseAdmin, isSupabaseConfigured } = await import("../services/supabaseClient.js");
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Failed to initialize Supabase admin client.");

  const { seedClientMatchingAffinitiesFromHistory } = await import("../services/matchingLearningService.js");
  const { checkMatchingLearningSchemaStatus } = await import("../services/matchingLearningSchemaStatus.js");

  const schema = await checkMatchingLearningSchemaStatus({ supabase, forceRefresh: true });
  if (!dryRun && !schema.affinitiesTableReady) {
    throw new Error("Migration 0099 (public.pulse_matching_affinities) must be applied before running with --apply.");
  }

  const clients = await loadActiveClientsForCli(supabase, { clientFilter });
  console.log(`\n=== Matching Learning Backfill (${dryRun ? "DRY-RUN" : "APPLY"}) ===`);
  console.log(`Schema ready (Migration 0099): ${schema.affinitiesTableReady ? "YES" : "NO (read-only preview ok)"}`);
  console.log(`Target active clients: ${clients.length}\n`);

  const fleetByKind = Object.create(null);
  const fleetByTier = Object.create(null);
  let totalCandidates = 0;
  let totalUpserted = 0;
  let totalSkipped = 0;

  for (const client of clients) {
    const cid = String(client.id || "").trim();
    const cname = String(client.client_name || "").trim();
    if (!cid || !cname) continue;
    try {
      const res = await seedClientMatchingAffinitiesFromHistory(supabase, {
        clientId: cid,
        clientName: cname,
        dryRun,
        userEmail: "cli:backfill-matching-learning",
      });
      const count = Array.isArray(res.candidates) ? res.candidates.length : 0;
      totalCandidates += count;
      totalUpserted += Number(res.upsertedCount) || 0;
      totalSkipped += Number(res.skippedExisting) || 0;
      for (const [k, v] of Object.entries(res.stats?.byKind || {})) {
        fleetByKind[k] = (fleetByKind[k] || 0) + (Number(v) || 0);
      }
      for (const [t, v] of Object.entries(res.stats?.byTier || {})) {
        fleetByTier[t] = (fleetByTier[t] || 0) + (Number(v) || 0);
      }
      if (count > 0 || !dryRun) {
        console.log(
          `  ${cname.padEnd(32)} candidates=${String(count).padStart(4)}  ` +
            `byTier=${JSON.stringify(res.stats?.byTier || {})}` +
            (!dryRun ? `  upserted=${res.upsertedCount} skipped=${res.skippedExisting}` : "")
        );
      }
    } catch (err) {
      console.error(`  [ERROR] ${cname}: ${err?.message || err}`);
    }
  }

  console.log("\n--- Fleet Totals ---");
  console.log(`Total candidate affinities: ${totalCandidates}`);
  if (!dryRun) {
    console.log(`Total upserted:             ${totalUpserted}`);
    console.log(`Total skipped (pinned/ext): ${totalSkipped}`);
  }
  console.log(`By domain kind:             ${JSON.stringify(fleetByKind)}`);
  console.log(`By confidence tier:         ${JSON.stringify(fleetByTier)}`);
  console.log(`Mode:                       ${dryRun ? "DRY-RUN (no writes performed)" : "APPLIED"}\n`);
}

main().catch((err) => {
  console.error("[backfill-matching-learning] fatal:", err?.message || err);
  process.exit(1);
});
