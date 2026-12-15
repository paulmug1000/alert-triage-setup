/**
 * ============================================================================
 * PULSE CLI — PROTECT OUTBOUND-ONLY CLIENT GOOGLE SHEET TABS
 * ============================================================================
 * Idempotently applies Google Sheets protections across live paired Client
 * Google Sheets for all outbound-only Bridge tabs (`KeyInfo`, `Budget`,
 * `Delivered`).
 *
 * Safety & Hardening:
 *   - Defaults to `--dry-run` (0 Google Sheets mutations). Pass `--apply` to write.
 *   - Never touches templates unless `--include-template` is explicitly passed.
 *   - Preserves `Delivered!A5` (reporting month dropdown/input) editable on
 *     Beyond the Blueprint while locking the rest of `Delivered`.
 *
 * Usage:
 *   node scripts/protect-outbound-bridge-tabs.mjs
 *   node scripts/protect-outbound-bridge-tabs.mjs --client "APPTEST" --apply
 *   node scripts/protect-outbound-bridge-tabs.mjs --apply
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
const includeTemplate = args.includes("--include-template");
const clientFlagIdx = args.indexOf("--client");
const clientFilter =
  clientFlagIdx >= 0 && args[clientFlagIdx + 1]
    ? String(args[clientFlagIdx + 1]).trim().toLowerCase()
    : "";
const tabFlagIdx = args.indexOf("--tab");
const tabFilter =
  tabFlagIdx >= 0 && args[tabFlagIdx + 1]
    ? String(args[tabFlagIdx + 1]).trim()
    : "";

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const { getPrimaryRawGoogleClients } = await import("../services/sheetsClient.js");
const { isVirtualSupabaseSheetId } = await import("../services/masterEngineService.js");
const { ensureOutboundOnlyTabProtections } = await import(
  "../services/sheetBridge/sheetBridgeProtectionService.js"
);
const { redisClient } = await import("../services/redisClient.js");

async function main() {
  const supabase = getSupabaseAdmin();
  const { rawSheets } = getPrimaryRawGoogleClients();

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, metadata")
    .eq("status", "live")
    .order("client_name", { ascending: true })
    .range(0, 999);

  if (error) {
    throw new Error(`Failed loading live clients from Supabase: ${error.message}`);
  }

  const targets = (clients || []).filter((c) => {
    if (clientFilter && !String(c.client_name || "").toLowerCase().includes(clientFilter)) {
      return false;
    }
    return true;
  });

  if (includeTemplate && !clientFilter) {
    const { data: tplCfg } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    const tplId = tplCfg?.value?.clientTemplateId || tplCfg?.value?.client_template_id || "";
    if (tplId) {
      targets.push({
        id: "template",
        client_name: "[Client Template]",
        status: "template",
        client_sheet_id: tplId,
        metadata: {},
      });
    }
  }

  console.log(
    `\nOutbound-Only Tab Protection Sweep (${apply ? "APPLY" : "DRY-RUN"}) — ${targets.length} target(s)\n`
  );

  let totalPlanned = 0;
  let totalApplied = 0;
  let errorCount = 0;

  for (const c of targets) {
    const sid = String(c.client_sheet_id || "").trim();
    if (!sid || isVirtualSupabaseSheetId(sid)) {
      console.log(`- ${c.client_name}: skipped (virtual or no Google Sheet ID)`);
      continue;
    }

    try {
      const res = await ensureOutboundOnlyTabProtections(rawSheets, sid, {
        dryRun: !apply,
        ...(tabFilter ? { targetTabs: [tabFilter] } : {}),
      });
      totalPlanned += res.plannedCount;
      totalApplied += res.appliedCount;
      const tabDesc = res.tabSummaries
        .map((t) => `${t.tab}[existing=${t.existingCount}, +${t.added.length ? t.added.join("+") : "0"}]`)
        .join(" | ");
      console.log(
        `- ${c.client_name} (${sid}): planned=${res.plannedCount}, applied=${res.appliedCount} :: ${tabDesc}`
      );
    } catch (err) {
      errorCount++;
      console.error(`- ${c.client_name} (${sid}): ERROR -> ${err.message}`);
    }
  }

  console.log(
    `\nSummary: targets=${targets.length}, totalPlanned=${totalPlanned}, totalApplied=${totalApplied}, errors=${errorCount}\n`
  );

  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  if (errorCount > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error("Fatal error:", err);
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  process.exit(1);
});
