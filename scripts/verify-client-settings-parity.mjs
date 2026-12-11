#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE STAGE 9B-2b: CLIENT SETTINGS PARITY VERIFIER (READ-ONLY)
 * ============================================================================
 * Compares `getClientSettings({ forceMode: "grid" })` vs
 * `getClientSettings({ forceMode: "relational" })` across all active
 * production/test clients without mutating any Supabase or Sheets rows.
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-client-settings-parity.mjs [--client="Rascal Ventures"]
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { getClientSettings } from "../services/clientSettingsService.js";
import { redisClient } from "../services/redisClient.js";
import { isActiveClientRow } from "../utils/helpers.js";

function findDiffs(a, b, prefix = "", out = []) {
  if (out.length >= 25) return out;
  if (Object.is(a, b)) return out;

  if (Array.isArray(a) && Array.isArray(b)) {
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i++) {
      if (out.length >= 25) break;
      if (i >= a.length || i >= b.length) {
        out.push({ path: `${prefix}[${i}]`, grid: i < a.length ? a[i] : "<missing>", relational: i < b.length ? b[i] : "<missing>" });
      } else {
        findDiffs(a[i], b[i], `${prefix}[${i}]`, out);
      }
    }
    return out;
  }

  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (out.length >= 25) break;
      if (k === "lastSyncedAt" || k === "fromCache") continue;
      const nextPath = prefix ? `${prefix}.${k}` : k;
      if (!(k in a) || !(k in b)) {
        out.push({ path: nextPath, grid: k in a ? a[k] : "<missing>", relational: k in b ? b[k] : "<missing>" });
      } else {
        findDiffs(a[k], b[k], nextPath, out);
      }
    }
    return out;
  }

  out.push({ path: prefix || "<root>", grid: a, relational: b });
  return out;
}

async function main() {
  const clientArg = process.argv.find((a) => a.startsWith("--client="));
  const targetFilter = clientArg ? clientArg.split("=").slice(1).join("=").trim().toLowerCase() : null;

  const sb = getSupabaseAdmin();
  if (!sb) {
    console.error("Missing Supabase admin credentials.");
    process.exitCode = 1;
    return;
  }

  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, normalized_key, master_sheet_id, client_sheet_id, status, metadata")
    .order("client_name", { ascending: true });

  if (error) {
    console.error(`Failed loading clients: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const activeClients = (clients || []).filter((row) => {
    if (!isActiveClientRow(row)) return false;
    if (targetFilter && String(row.client_name || "").trim().toLowerCase() !== targetFilter) return false;
    const mId = String(row.master_sheet_id || "").trim() || (row.normalized_key ? `sb-master-${row.normalized_key}` : "");
    return Boolean(mId);
  });

  console.log(`\nChecking client settings parity (grid vs relational) across ${activeClients.length} active client(s)...\n`);

  let passCount = 0;
  let failCount = 0;

  for (const row of activeClients) {
    const name = row.client_name;
    const masterSheetId =
      String(row.master_sheet_id || "").trim() ||
      (row.normalized_key ? `sb-master-${row.normalized_key}` : "");
    const clientSheetId =
      String(row.client_sheet_id || "").trim() ||
      (row.normalized_key ? `sb-client-${row.normalized_key}` : "");
    const isRetiredGrid =
      row.metadata?.grid_storage_retired === true ||
      row.metadata?.phase9_calc_mode === "pure_relational";
    try {
      if (isRetiredGrid) {
        const [relA, relB] = await Promise.all([
          getClientSettings({
            clientName: name,
            masterSheetId,
            clientSheetId,
            bypassCache: true,
            forceMode: "relational",
          }),
          getClientSettings({
            clientName: name,
            masterSheetId,
            clientSheetId,
            bypassCache: true,
            forceMode: "relational",
          }),
        ]);
        const diffs = findDiffs(relA, relB);
        const hasValidSettings = Boolean(relA && typeof relA === "object" && relA.accounting && relA.customisation);
        if (diffs.length === 0 && hasValidSettings) {
          passCount++;
          console.log(`PASS  | ${name.padEnd(28)} | 0 diffs (pure_relational determinism)`);
          continue;
        }
        failCount++;
        console.log(`FAIL  | ${name.padEnd(28)} | determinism check failed (${diffs.length} diffs)`);
        continue;
      }

      const [gridRes, relRes] = await Promise.all([
        getClientSettings({
          clientName: name,
          masterSheetId,
          clientSheetId,
          bypassCache: true,
          forceMode: "grid",
        }),
        getClientSettings({
          clientName: name,
          masterSheetId,
          clientSheetId,
          bypassCache: true,
          forceMode: "relational",
        }),
      ]);

      const diffs = findDiffs(gridRes, relRes);
      if (diffs.length === 0) {
        passCount++;
        console.log(`PASS  | ${name.padEnd(28)} | 0 diffs`);
      } else {
        failCount++;
        console.log(`DIFF  | ${name.padEnd(28)} | ${diffs.length}${diffs.length >= 25 ? "+" : ""} diff(s)`);
        const first = diffs[0];
        console.log(`      first diff @ ${first.path}: grid=${JSON.stringify(first.grid)} vs relational=${JSON.stringify(first.relational)}`);
        for (const d of diffs.slice(1, 5)) {
          console.log(`      diff       @ ${d.path}: grid=${JSON.stringify(d.grid)} vs relational=${JSON.stringify(d.relational)}`);
        }
      }
    } catch (err) {
      failCount++;
      console.log(`ERROR | ${name.padEnd(28)} | ${err.message}`);
    }
  }

  console.log(`\nSummary: ${passCount}/${activeClients.length} PASS, ${failCount} DIFF/ERROR.\n`);
  if (failCount > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}
