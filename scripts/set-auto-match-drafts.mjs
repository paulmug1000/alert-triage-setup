/**
 * ============================================================================
 * PULSE AUTOMATION SETTING BACKFILL: `autoMatchDrafts`
 * ============================================================================
 * Sets `tenant_key_info.automation_config.invoices.autoMatchDrafts` to:
 *   - "Exact match only" for Rascal Ventures
 *   - "Yes" for all other tenants
 *
 * Strictly `--dry-run` by default (0 DB writes). Pass `--apply` to persist.
 *
 * Usage:
 *   node scripts/set-auto-match-drafts.mjs
 *   node scripts/set-auto-match-drafts.mjs --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import { parseAutoMatchDrafts } from "../utils/helpers.js";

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

async function run() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");

  const url = String(process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !key) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
    process.exit(1);
  }

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const rows = [];
  const PAGE_SIZE = 500;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("tenant_key_info")
      .select("client_id, client_name, automation_config")
      .order("client_name", { ascending: true })
      .order("client_id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) {
      console.error("Failed loading tenant_key_info:", error.message);
      process.exit(1);
    }
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }

  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN"} | Tenants inspected: ${rows.length}`);
  const changes = [];

  for (const row of rows) {
    const clientName = String(row.client_name || "").trim();
    const targetVal =
      clientName.toLowerCase() === "rascal ventures" ? "Exact match only" : "Yes";
    const existingAuto =
      row.automation_config && typeof row.automation_config === "object"
        ? row.automation_config
        : {};
    const existingRaw = existingAuto?.invoices?.autoMatchDrafts;
    const currentVal = existingRaw !== undefined ? parseAutoMatchDrafts(existingRaw, null) : "(unset)";

    if (currentVal !== targetVal) {
      changes.push({
        clientId: row.client_id,
        clientName,
        from: currentVal,
        to: targetVal,
        nextAutomationConfig: {
          ...existingAuto,
          invoices: {
            ...(existingAuto.invoices && typeof existingAuto.invoices === "object"
              ? existingAuto.invoices
              : {}),
            autoMatchDrafts: targetVal,
          },
        },
      });
    }
  }

  if (changes.length === 0) {
    console.log("All tenants already have the target autoMatchDrafts setting. 0 updates needed.");
    return;
  }

  for (const ch of changes) {
    console.log(`  - ${ch.clientName}: ${ch.from} -> ${ch.to}`);
  }

  if (!apply) {
    console.log(`\nDry-run complete (${changes.length} tenant(s) would be updated). Re-run with --apply to write.`);
    return;
  }

  let updatedCount = 0;
  for (const ch of changes) {
    const { error } = await supabase
      .from("tenant_key_info")
      .update({ automation_config: ch.nextAutomationConfig })
      .eq("client_id", ch.clientId);
    if (error) {
      console.error(`Failed updating ${ch.clientName} (${ch.clientId}): ${error.message}`);
      process.exit(1);
    }
    updatedCount++;
  }
  console.log(`\nApplied autoMatchDrafts update to ${updatedCount} tenant(s).`);
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
