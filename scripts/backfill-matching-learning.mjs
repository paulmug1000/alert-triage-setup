// @ts-check
/**
 * ============================================================================
 * BACKFILL MATCHING & TRIAGE LEARNING AFFINITIES CLI
 * ============================================================================
 * Usage (from pulse-management-system/):
 *   node scripts/backfill-matching-learning.mjs                # dry-run (all active clients)
 *   node scripts/backfill-matching-learning.mjs --client="Foo" # dry-run (single client)
 *   node scripts/backfill-matching-learning.mjs --apply        # write to pulse_matching_affinities
 *   node scripts/backfill-matching-learning.mjs --replace-backfill --apply  # refresh unpinned backfill rows
 *   node scripts/backfill-matching-learning.mjs --include-disabled # include clients with smart matching off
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
  let replaceBackfill = false;
  let includeDisabled = false;
  let clientFilter = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || "");
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--replace-backfill") replaceBackfill = true;
    else if (arg === "--include-disabled") includeDisabled = true;
    else if (arg.startsWith("--client=")) {
      const v = arg.slice(9).replace(/^["']|["']$/g, "").trim();
      if (!v) throw new Error("--client= requires a non-empty client name.");
      clientFilter = v;
    } else if (arg === "--client") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--client requires a client name argument.");
      clientFilter = String(next).replace(/^["']|["']$/g, "").trim();
      if (!clientFilter) throw new Error("--client requires a non-empty client name.");
      i += 1;
    } else {
      throw new Error(`Unknown argument: "${arg}". Supported flags: --dry-run, --apply, --replace-backfill, --include-disabled, --client=<name>.`);
    }
  }
  return { apply, replaceBackfill, includeDisabled, clientFilter };
}

async function main() {
  loadEnvLocal();
  const { apply, replaceBackfill, includeDisabled, clientFilter } = parseArgs(process.argv.slice(2));
  const dryRun = !apply;

  const { getSupabaseAdmin, isSupabaseConfigured } = await import("../services/supabaseClient.js");
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Failed to initialize Supabase admin client.");

  const { seedClientMatchingAffinitiesFromHistory } = await import("../services/matchingLearningService.js");
  const { checkMatchingLearningSchemaStatus } = await import("../services/matchingLearningSchemaStatus.js");
  const { isSmartMatchingEnabled } = await import("../utils/matchingLearningEngine.js");

  const schema = await checkMatchingLearningSchemaStatus({ supabase, forceRefresh: true });
  if (!dryRun && !schema.affinitiesTableReady) {
    throw new Error("Migration 0099 (public.pulse_matching_affinities) must be applied before running with --apply.");
  }

  const clients = await loadActiveClientsForCli(supabase, { clientFilter });
  if (clientFilter && clients.length === 0) {
    throw new Error(`No active clients matched --client="${clientFilter}".`);
  }
  console.log(`\n=== Matching Learning Backfill (${dryRun ? "DRY-RUN" : "APPLY"}${replaceBackfill ? " + REPLACE-BACKFILL" : ""}) ===`);
  console.log(`Schema ready (Migration 0099): ${schema.affinitiesTableReady ? "YES" : "NO (read-only preview ok)"}`);
  console.log(`Target active clients: ${clients.length}\n`);

  const fleetByKind = Object.create(null);
  const fleetByTier = Object.create(null);
  let totalCandidates = 0;
  let totalUpserted = 0;
  let totalSkipped = 0;
  let totalDeleted = 0;
  let skippedDisabled = 0;
  let errorCount = 0;

  for (const client of clients) {
    const cid = String(client.id || "").trim();
    const cname = String(client.client_name || "").trim();
    if (!cid || !cname) continue;
    try {
      if (!includeDisabled) {
        const { data: tki } = await supabase
          .from("tenant_key_info")
          .select("automation_config")
          .eq("client_id", cid)
          .maybeSingle();
        if (tki && !isSmartMatchingEnabled(tki)) {
          skippedDisabled += 1;
          console.log(`  ${cname.padEnd(32)} skipped (smart matching disabled)`);
          continue;
        }
      }
      const res = await seedClientMatchingAffinitiesFromHistory(supabase, {
        clientId: cid,
        clientName: cname,
        dryRun,
        replaceUnpinnedBackfill: replaceBackfill,
        userEmail: "cli:backfill-matching-learning",
      });
      const count = Array.isArray(res.candidates) ? res.candidates.length : (Number(res.stats?.totalCandidates) || 0);
      totalCandidates += count;
      totalUpserted += Number(res.upsertedCount) || 0;
      totalSkipped += Number(res.skippedExisting) || 0;
      totalDeleted += Number(res.deletedStaleBackfill) || 0;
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
            (!dryRun ? `  deleted=${res.deletedStaleBackfill || 0} upserted=${res.upsertedCount} skipped=${res.skippedExisting}` : "")
        );
      }
    } catch (err) {
      errorCount += 1;
      console.error(`  [ERROR] ${cname}: ${err?.message || err}`);
    }
  }

  console.log("\n--- Fleet Totals ---");
  console.log(`Total candidate affinities: ${totalCandidates}`);
  if (!dryRun) {
    console.log(`Total stale deleted:        ${totalDeleted}`);
    console.log(`Total upserted:             ${totalUpserted}`);
    console.log(`Total skipped (pinned/ext): ${totalSkipped}`);
  }
  console.log(`By domain kind:             ${JSON.stringify(fleetByKind)}`);
  console.log(`By confidence tier:         ${JSON.stringify(fleetByTier)}`);
  console.log(`Skipped (disabled):         ${skippedDisabled}`);
  console.log(`Errors:                     ${errorCount}`);
  console.log(`Mode:                       ${dryRun ? "DRY-RUN (no writes performed)" : "APPLIED"}\n`);
  if (errorCount > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[backfill-matching-learning] fatal:", err?.message || err);
  process.exit(1);
});
