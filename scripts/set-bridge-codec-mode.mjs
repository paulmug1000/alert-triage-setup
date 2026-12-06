/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: CLIENT `bridge_codec_mode` CLI (Rule 15 Compliant)
 * ============================================================================
 * Inspects or toggles `bridge_codec_mode` (`legacy_virtual` | `shadow` | `direct_sql`)
 * across active clients. Strictly defaults to `--dry-run`; pass `--apply` to
 * persist mutations.
 *
 * Usage:
 *   node scripts/set-bridge-codec-mode.mjs --status
 *   node scripts/set-bridge-codec-mode.mjs --client APPTEST --client "Orinoco Communications" --mode direct_sql --dry-run
 *   node scripts/set-bridge-codec-mode.mjs --client APPTEST --client "Orinoco Communications" --mode direct_sql --apply
 *   node scripts/set-bridge-codec-mode.mjs --all-active --mode direct_sql --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";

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

function parseArgs(argv) {
  const opts = { status: false, dryRun: true, apply: false, clients: [], allActive: false, mode: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--status") opts.status = true;
    else if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
      opts.apply = false;
    } else if (a === "--all-active") {
      opts.allActive = true;
    } else if (a === "--client" && argv[i + 1]) {
      opts.clients.push(argv[++i]);
    } else if (a === "--mode" && argv[i + 1]) {
      opts.mode = String(argv[++i]).trim().toLowerCase();
    }
  }
  return opts;
}

function isClientActive_(c) {
  const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  return !["inactive", "archived", "suspended"].includes(st);
}

function resolveMatchedClient_(allClients, query) {
  const cleanQ = String(query || "").trim().toLowerCase();
  if (!cleanQ) return null;
  const exact = allClients.find((c) => String(c.client_name || "").trim().toLowerCase() === cleanQ);
  if (exact) return exact;
  const partial = allClients.filter((c) => String(c.client_name || "").trim().toLowerCase().includes(cleanQ));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(
      `Ambiguous client filter "${query}" matched ${partial.length} clients: ${partial.map((c) => c.client_name).join(", ")}`
    );
  }
  return null;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [{ getSupabaseAdmin }, { VALID_BRIDGE_CODEC_MODES, setClientBridgeCodecMode }, { redisClient }] =
    await Promise.all([
      import("../services/supabaseClient.js"),
      import("../services/clientSheetBridgeService.js"),
      import("../services/redisClient.js"),
    ]);

  try {
    const sb = getSupabaseAdmin();
    if (!sb) throw new Error("Supabase admin client unavailable.");

    let { data: allClients, error } = await sb
      .from("clients")
      .select("id, client_name, status, client_mode, phase9_calc_mode, bridge_codec_mode, metadata")
      .order("client_name", { ascending: true });
    if (error && String(error.message || "").includes("bridge_codec_mode")) {
      ({ data: allClients, error } = await sb
        .from("clients")
        .select("id, client_name, status, client_mode, phase9_calc_mode, metadata")
        .order("client_name", { ascending: true }));
    }
    if (error) throw new Error(`Failed loading clients: ${error.message}`);

    if (opts.status || (!opts.allActive && opts.clients.length === 0 && !opts.mode)) {
      console.table(
        (allClients || []).map((c) => ({
          client: c.client_name,
          status: String(c?.metadata?.statusOverride || c.status || "live").toLowerCase(),
          client_mode: c.client_mode,
          sheet_bridge: c.metadata?.sheet_bridge_mode || "off",
          phase9: c.phase9_calc_mode || "blueprint_ast",
          bridge_codec_mode: c.bridge_codec_mode || c.metadata?.bridge_codec_mode || "legacy_virtual",
        }))
      );
      return;
    }

    if (!opts.mode || !VALID_BRIDGE_CODEC_MODES.has(opts.mode)) {
      throw new Error(
        `Valid --mode is required (${[...VALID_BRIDGE_CODEC_MODES].join(" | ")}).`
      );
    }

    let targets = [];
    if (opts.allActive) {
      targets = (allClients || []).filter(isClientActive_);
    } else {
      for (const q of opts.clients) {
        const matched = resolveMatchedClient_(allClients || [], q);
        if (!matched) throw new Error(`Client "${q}" not found.`);
        if (!targets.some((t) => t.id === matched.id)) targets.push(matched);
      }
    }
    if (targets.length === 0) {
      throw new Error("Specify --client <name> (repeatable) or --all-active.");
    }

    if (!opts.apply) {
      console.log(
        `[DRY-RUN] Would set bridge_codec_mode="${opts.mode}" for ${targets.length} client(s). Pass --apply to persist.`
      );
      console.table(
        targets.map((c) => ({
          client: c.client_name,
          status: String(c?.metadata?.statusOverride || c.status || "live").toLowerCase(),
          from: c.bridge_codec_mode || c.metadata?.bridge_codec_mode || "legacy_virtual",
          to: opts.mode,
        }))
      );
      return;
    }

    const updated = [];
    for (const target of targets) {
      const res = await setClientBridgeCodecMode(target.client_name, opts.mode);
      updated.push({
        client: res.clientName,
        previous: target.bridge_codec_mode || target.metadata?.bridge_codec_mode || "legacy_virtual",
        bridge_codec_mode: res.bridgeCodecMode,
      });
    }
    console.table(updated);
    console.log(`Updated bridge_codec_mode -> "${opts.mode}" for ${updated.length} client(s).`);
  } finally {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch { }
  }
}

run().catch((err) => {
  console.error("[set-bridge-codec-mode] Error:", err?.message || err);
  process.exit(1);
});
