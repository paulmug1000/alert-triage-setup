/**
 * ============================================================================
 * CLI: Set Pulse Portal Taxes Visibility (`scripts/set-portal-taxes-visibility.mjs`)
 * ============================================================================
 * Sets `tenant_key_info.portal_feature_flags.showTaxes` to `"Yes"` for Eleven
 * and `"No"` for all other clients.
 *
 * Defaults to `--dry-run`. Pass `--apply` to persist changes and invalidate
 * affected Redis caches.
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { redisClient, ensureRedisConnected } from "../services/redisClient.js";

const APPLY = process.argv.includes("--apply");
const ENABLED_NAMES = new Set(["eleven"]);

async function main() {
  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client unavailable. Run with --env-file=.env.local.");
  }

  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("tenant_key_info")
      .select("client_id, client_name, portal_feature_flags")
      .order("client_name", { ascending: true })
      .range(from, from + 999);
    if (error) {
      throw new Error(`Failed to read tenant_key_info: ${error.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }

  const clientRows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: cErr } = await sb
      .from("clients")
      .select("id, client_sheet_id, normalized_key")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (cErr) {
      throw new Error(`Failed to read clients: ${cErr.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) break;
    clientRows.push(...data);
    if (data.length < 1000) break;
  }
  const clientById = new Map(clientRows.map((c) => [c.id, c]));

  const changes = [];
  for (const row of rows || []) {
    const cleanName = String(row.client_name || "").trim();
    const targetVal = ENABLED_NAMES.has(cleanName.toLowerCase()) ? "Yes" : "No";
    const flags = row.portal_feature_flags && typeof row.portal_feature_flags === "object"
      ? row.portal_feature_flags
      : {};
    const prevVal = flags.showTaxes ?? null;
    if (prevVal === targetVal) continue;
    changes.push({
      clientId: row.client_id,
      clientName: cleanName,
      prevVal,
      targetVal,
      nextFlags: { ...flags, showTaxes: targetVal },
    });
  }

  console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN"} | Total clients: ${(rows || []).length} | Pending updates: ${changes.length}`);
  for (const c of changes) {
    console.log(`  - ${c.clientName}: ${JSON.stringify(c.prevVal)} -> ${JSON.stringify(c.targetVal)}`);
  }

  if (!APPLY || changes.length === 0) {
    return;
  }

  const cacheKeysToDel = [];
  for (const c of changes) {
    const { error: upErr } = await sb
      .from("tenant_key_info")
      .update({ portal_feature_flags: c.nextFlags })
      .eq("client_id", c.clientId);
    if (upErr) {
      throw new Error(`Failed to update ${c.clientName}: ${upErr.message}`);
    }
    const cl = clientById.get(c.clientId);
    const normName = c.clientName.toLowerCase().trim();
    cacheKeysToDel.push(`client_settings:${normName}`);
    if (cl?.client_sheet_id) {
      cacheKeysToDel.push(`pma_vat_${cl.client_sheet_id}`);
      cacheKeysToDel.push(`portal_payload_${cl.client_sheet_id}`);
    }
    if (cl?.normalized_key) {
      cacheKeysToDel.push(`pma_vat_sb-client-${cl.normalized_key}`);
      cacheKeysToDel.push(`portal_payload_sb-client-${cl.normalized_key}`);
    }
  }

  try {
    await ensureRedisConnected(1000);
    if (redisClient?.isOpen && cacheKeysToDel.length > 0) {
      await redisClient.del(cacheKeysToDel);
      console.log(`Cleared ${cacheKeysToDel.length} Redis cache keys.`);
    }
  } catch (rErr) {
    console.warn("Redis cache clear skipped:", rErr?.message || rErr);
  }

  console.log(`Updated ${changes.length} client(s).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
