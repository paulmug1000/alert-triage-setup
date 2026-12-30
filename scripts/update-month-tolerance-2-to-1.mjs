/**
 * ============================================================================
 * PULSE CLI — UPDATE `monthTolerance` FROM "2" TO "1" (INVOICES & EXPENSES)
 * ============================================================================
 * Strictly defaults to `--dry-run` (zero DB writes).
 * Pass `--apply` explicitly to update `tenant_key_info.automation_config`
 * for active clients where `invoices.monthTolerance === "2"` and/or
 * `expenses.monthTolerance === "2"`, changing `"2"` -> `"1"`.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/update-month-tolerance-2-to-1.mjs --dry-run
 *   node scripts/update-month-tolerance-2-to-1.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[m[1]]) process.env[m[1]] = val;
    }
    break;
  }
}

async function main() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");

  const [{ getSupabaseAdmin }, { invalidatePmaClientCache }] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/cacheService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable.");
    process.exit(1);
  }

  console.log(`[Update monthTolerance 2 -> 1] mode=${apply ? "APPLY" : "DRY-RUN"}`);

  const [{ data: clients, error: clErr }, { data: tkis, error: tkiErr }] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, status, client_sheet_id, master_sheet_id")
      .order("client_name", { ascending: true }),
    supabase
      .from("tenant_key_info")
      .select("client_id, client_name, automation_config"),
  ]);
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);
  if (tkiErr) throw new Error(`Failed loading tenant_key_info: ${tkiErr.message}`);

  const tkiByCid = new Map((tkis || []).map((t) => [t.client_id, t]));
  const plan = [];
  let invCount = 0;
  let expCount = 0;

  for (const c of clients || []) {
    const st = String(c.status || "").trim().toLowerCase();
    if (INACTIVE_STATUSES.has(st)) continue;
    const tki = tkiByCid.get(c.id);
    if (!tki) continue;

    const cfg = tki.automation_config && typeof tki.automation_config === "object"
      ? JSON.parse(JSON.stringify(tki.automation_config))
      : {};
    const prevInv = String(cfg.invoices?.monthTolerance ?? "").trim();
    const prevExp = String(cfg.expenses?.monthTolerance ?? "").trim();
    const changeInv = prevInv === "2";
    const changeExp = prevExp === "2";

    if (!changeInv && !changeExp) continue;
    if (changeInv) {
      cfg.invoices = { ...(cfg.invoices || {}), monthTolerance: "1" };
      invCount++;
    }
    if (changeExp) {
      cfg.expenses = { ...(cfg.expenses || {}), monthTolerance: "1" };
      expCount++;
    }
    plan.push({
      clientId: c.id,
      clientName: c.client_name,
      clientSheetId: c.client_sheet_id || null,
      masterSheetId: c.master_sheet_id || null,
      invChange: changeInv ? "2 -> 1" : `${prevInv || "(unset)"} (unchanged)`,
      expChange: changeExp ? "2 -> 1" : `${prevExp || "(unset)"} (unchanged)`,
      nextConfig: cfg,
    });
  }

  if (plan.length === 0) {
    console.log("  No active clients currently have invoices.monthTolerance=2 or expenses.monthTolerance=2.");
    process.exit(0);
  }

  console.log(`  Affected clients: ${plan.length} (invoices: ${invCount}, expenses: ${expCount})`);
  for (const p of plan) {
    console.log(`    - ${p.clientName.padEnd(32)} | invoices: ${p.invChange.padEnd(18)} | expenses: ${p.expChange}`);
  }

  if (!apply) {
    console.log("\nDRY-RUN complete. Pass --apply to write changes.");
    process.exit(0);
  }

  for (const p of plan) {
    const { error: updErr } = await supabase
      .from("tenant_key_info")
      .update({ automation_config: p.nextConfig })
      .eq("client_id", p.clientId);
    if (updErr) {
      throw new Error(`Failed updating ${p.clientName} (${p.clientId}): ${updErr.message}`);
    }
    await invalidatePmaClientCache(p.clientSheetId || p.clientId, p.masterSheetId, ["settings", "jobs", "invoices", "expenses"]).catch(() => {});
    console.log(`    -> UPDATED ${p.clientName}`);
  }

  console.log(`\nDONE: Updated ${plan.length} active client(s) (invoices=${invCount}, expenses=${expCount}).`);
  process.exit(0);
}

main().catch((err) => {
  console.error("update-month-tolerance-2-to-1 failed:", err);
  process.exit(1);
});
