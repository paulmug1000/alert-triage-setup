/**
 * ============================================================================
 * CLI: ENABLE / DISABLE LEAD SOURCE, BOOKINGS & PIPELINE ANALYSIS
 * ============================================================================
 * Rule 15 §8 compliant:
 *   - Defaults strictly to --dry-run (zero DB/Redis writes unless --apply is passed).
 *   - Targets a single client (defaults to "Eleven").
 *
 * Usage:
 *   node --env-file=.env.local scripts/enable-lead-source-analysis.mjs
 *   node --env-file=.env.local scripts/enable-lead-source-analysis.mjs --apply
 *   node --env-file=.env.local scripts/enable-lead-source-analysis.mjs --client "Eleven" --value Yes --apply
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { redisClient, ensureRedisConnected } from "../services/redisClient.js";
import { invalidateTenantKeyInfoCache } from "../services/tenantKeyInfoService.js";

function parseArgs(argv) {
  const args = {
    apply: false,
    clientName: "Eleven",
    value: "Yes",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--dry-run") args.apply = false;
    else if (a === "--client" && argv[i + 1]) args.clientName = String(argv[++i]).trim();
    else if (a === "--value" && argv[i + 1]) args.value = String(argv[++i]).trim();
  }
  const vLower = args.value.toLowerCase();
  if (vLower !== "yes" && vLower !== "no") {
    throw new Error(`Invalid --value "${args.value}". Expected "Yes" or "No".`);
  }
  args.value = vLower === "yes" ? "Yes" : "No";
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured (.env.local missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }

  const { data: clients, error: clientErr } = await sb
    .from("clients")
    .select("id, client_name, normalized_key, client_sheet_id, status")
    .eq("client_name", args.clientName)
    .limit(2);

  if (clientErr) throw new Error(`Failed loading client "${args.clientName}": ${clientErr.message}`);
  if (!clients || clients.length === 0) {
    throw new Error(`Client "${args.clientName}" not found in public.clients.`);
  }
  if (clients.length > 1) {
    throw new Error(`Multiple client rows matched "${args.clientName}". Aborting.`);
  }
  const client = clients[0];

  const { data: tki, error: tkiErr } = await sb
    .from("tenant_key_info")
    .select("client_id, client_name, portal_feature_flags")
    .eq("client_id", client.id)
    .maybeSingle();

  if (tkiErr) throw new Error(`Failed loading tenant_key_info for "${client.client_name}": ${tkiErr.message}`);
  if (!tki) throw new Error(`No tenant_key_info row found for "${client.client_name}" (${client.id}).`);

  const beforeFlags = tki.portal_feature_flags && typeof tki.portal_feature_flags === "object"
    ? tki.portal_feature_flags
    : {};
  const afterFlags = {
    ...beforeFlags,
    showLeadSourceAnalysis: args.value,
  };

  console.log(JSON.stringify({
    mode: args.apply ? "APPLY" : "DRY_RUN",
    client: {
      id: client.id,
      clientName: client.client_name,
      normalizedKey: client.normalized_key,
      status: client.status,
    },
    beforePortalFeatureFlags: beforeFlags,
    afterPortalFeatureFlags: afterFlags,
  }, null, 2));

  if (!args.apply) {
    console.log("\nDry run complete. Re-run with --apply to persist this change.");
    return;
  }

  const { error: updErr } = await sb
    .from("tenant_key_info")
    .update({ portal_feature_flags: afterFlags })
    .eq("client_id", client.id);

  if (updErr) throw new Error(`Failed updating tenant_key_info: ${updErr.message}`);

  invalidateTenantKeyInfoCache(client.client_name, client.id);

  await ensureRedisConnected(1000).catch(() => {});
  if (redisClient?.isOpen) {
    const keys = [
      `pulse:client_settings:${client.normalized_key || String(client.client_name).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`,
    ];
    if (client.client_sheet_id) {
      keys.push(
        `pulse:portal:payload:${client.client_sheet_id}`,
        `pulse:portal:leadsource:${client.client_sheet_id}`
      );
    }
    await redisClient.del(keys).catch(() => {});
  }

  console.log(`\n✅ Updated showLeadSourceAnalysis = "${args.value}" for "${client.client_name}" and cleared portal/settings cache keys.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ Error:", err?.message || err);
    process.exit(1);
  });
