/**
 * ============================================================================
 * PULSE: CLEAN UP VERIFIED LIVE DUPLICATE JOBS & VAT FLAG + RECALC TO DAG v6
 * ============================================================================
 * Targets verified during the 2026-12-22 distortion audit:
 *   1. Incredibble: delete 15 duplicate `Yondr | Editorial` rows 97..111
 *      (Apr 2027 - Jun 2028, PLACE-INV-Dec-26 split placeholders), keeping
 *      primary rows 58..72 intact.
 *   2. Thrive Recruitment Marketing: delete stale dummy `Paul Ingram` row 27
 *      (id `0fb9a967-d443-4e6c-9b7e-8b3d17be98e7`, ref `9999`), keeping real
 *      Xero row 111 (`1998-1`).
 *   3. Eleven: update `Kormotech LLC (DBA Optimeal)` row 371
 *      (id `4dc4bac8-727c-4776-9ade-ca528dde68c6`) `vat_applicable` Yes -> No
 *      to match its child rows (372..373) and follow-on contract (374).
 *   4. Outbound Sheet Bridge sync for the 3 modified clients + pure-relational
 *      recalculation to DAG_VECTORS_VERSION = 6 across all active clients.
 *
 * Strictly defaults to `--dry-run` (pass `--apply` to execute live writes).
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APPLY = process.argv.includes("--apply");

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}

async function main() {
  loadEnvLocalIfNeeded();
  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const { deleteJobDirect } = await import("../services/relationalWorkspaceCatalogService.js");
  const { recalculateClientPureRelational, comparePureRelationalWithStored, DAG_VECTORS_VERSION } = await import("../services/calcEngine/pureRelationalCalcEngine.js");
  const { checkAndSyncClientSheetBridge } = await import("../services/clientSheetBridgeService.js");
  const { invalidatePmaClientCache } = await import("../services/cacheService.js");

  const sb = getSupabaseAdmin();
  console.log(`\nMode: ${APPLY ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"} | DAG_VECTORS_VERSION=${DAG_VECTORS_VERSION}\n`);

  const { data: clients, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, status, metadata, client_sheet_id, master_sheet_id")
    .in("status", ["Active", "active", "Live", "live"])
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);
  const cByName = new Map((clients || []).map((c) => [c.client_name, c]));

  // 1. Incredibble duplicate Yondr rows 97..111
  const inc = cByName.get("Incredibble");
  if (!inc) throw new Error('Active client "Incredibble" not found in clients table.');
  const { data: incDupRows, error: incDupErr } = await sb
    .from("pulse_jobs")
    .select("id, sheet_row_num, customer_name, job_name, revenue, direct_costs, start_date, end_date")
    .eq("client_id", inc.id)
    .eq("tab_type", "confirmed")
    .gte("sheet_row_num", 97)
    .lte("sheet_row_num", 111)
    .order("sheet_row_num")
    .limit(100);
  if (incDupErr) throw new Error(`Failed loading Incredibble duplicate jobs: ${incDupErr.message}`);
  const { data: incInvs, error: incInvsErr } = await sb
    .from("pulse_job_invoices")
    .select("job_id, invoice_ref, status")
    .in("job_id", (incDupRows || []).map((r) => r.id))
    .limit(500);
  if (incInvsErr) throw new Error(`Failed loading Incredibble job invoices: ${incInvsErr.message}`);

  const verifiedIncToDelete = [];
  for (const j of incDupRows || []) {
    if (String(j.customer_name || "").trim() !== "Yondr | Editorial" || !String(j.job_name || "").startsWith("Editorial work -")) {
      throw new Error(`Unexpected Incredibble row ${j.sheet_row_num}: ${j.customer_name} | ${j.job_name}`);
    }
    const ji = (incInvs || []).filter((i) => i.job_id === j.id);
    if (ji.length === 0 || !ji.every((i) => String(i.invoice_ref || "").startsWith("PLACE-INV-"))) {
      throw new Error(`Aborting Incredibble row ${j.sheet_row_num}: contains non-placeholder invoice ${JSON.stringify(ji)}`);
    }
    verifiedIncToDelete.push(j);
  }
  console.log(`[1] Incredibble Yondr duplicates to delete: ${verifiedIncToDelete.length} (rows ${verifiedIncToDelete.map((x) => x.sheet_row_num).join(",")})`);

  // 2. Thrive Paul Ingram row 27 (dummy 9999)
  const thr = cByName.get("Thrive Recruitment Marketing");
  if (!thr) throw new Error('Active client "Thrive Recruitment Marketing" not found in clients table.');
  const thrTargetId = "0fb9a967-d443-4e6c-9b7e-8b3d17be98e7";
  const thrKeepId = "ae6c02b7-9792-42ec-8cc9-64edecf3468d";
  const { data: thrJobs, error: thrJobsErr } = await sb
    .from("pulse_jobs")
    .select("id, sheet_row_num, customer_name, job_name, revenue")
    .eq("client_id", thr.id)
    .in("id", [thrTargetId, thrKeepId])
    .limit(20);
  if (thrJobsErr) throw new Error(`Failed loading Thrive jobs: ${thrJobsErr.message}`);
  const { data: thrInvs, error: thrInvsErr } = await sb
    .from("pulse_job_invoices")
    .select("job_id, invoice_ref, status")
    .in("job_id", [thrTargetId, thrKeepId])
    .limit(100);
  if (thrInvsErr) throw new Error(`Failed loading Thrive job invoices: ${thrInvsErr.message}`);
  const thrDelJob = (thrJobs || []).find((j) => j.id === thrTargetId);
  const thrKeepJob = (thrJobs || []).find((j) => j.id === thrKeepId);
  if (!thrDelJob || !thrKeepJob) {
    console.log("[2] Thrive Paul Ingram target/keep already cleaned or missing; skipping.");
  } else {
    const delRefs = (thrInvs || []).filter((i) => i.job_id === thrTargetId).map((i) => i.invoice_ref);
    const keepRefs = (thrInvs || []).filter((i) => i.job_id === thrKeepId).map((i) => i.invoice_ref);
    if (!delRefs.every((r) => String(r || "").trim() === "9999")) {
      throw new Error(`Aborting Thrive delete: expected dummy ref 9999, got ${JSON.stringify(delRefs)}`);
    }
    if (!keepRefs.some((r) => String(r || "").trim() === "1998-1")) {
      throw new Error(`Aborting Thrive delete: expected keep ref 1998-1, got ${JSON.stringify(keepRefs)}`);
    }
    console.log(`[2] Thrive Paul Ingram to delete: row ${thrDelJob.sheet_row_num} (${delRefs.join(",")}), keeping row ${thrKeepJob.sheet_row_num} (${keepRefs.join(",")})`);
  }

  // 3. Eleven Kormotech row 371 VAT? Yes -> No
  const elv = cByName.get("Eleven");
  if (!elv) throw new Error('Active client "Eleven" not found in clients table.');
  const elvTargetId = "4dc4bac8-727c-4776-9ade-ca528dde68c6";
  const { data: elvJob, error: elvErr } = await sb
    .from("pulse_jobs")
    .select("id, sheet_row_num, customer_name, job_name, vat_applicable, raw_scalars")
    .eq("client_id", elv.id)
    .eq("id", elvTargetId)
    .maybeSingle();
  if (elvErr) throw new Error(`Failed loading Eleven Kormotech job: ${elvErr.message}`);
  console.log(`[3] Eleven Kormotech row ${elvJob?.sheet_row_num}: vat_applicable=${elvJob?.vat_applicable} -> No`);

  if (!APPLY) {
    console.log("\nDRY-RUN complete. No live changes made.\n");
    process.exit(0);
  }

  // Execute 1: Incredibble deletes
  for (const j of verifiedIncToDelete) {
    const res = await deleteJobDirect({
      clientSheetId: inc.client_sheet_id,
      clientName: inc.client_name,
      targetTab: "Confirmed",
      jobUuid: j.id,
      checkCrmGuard: false,
      expectedEndClientName: j.customer_name,
      expectedJobName: j.job_name,
    });
    if (!res?.handled || res?.statusCode >= 400) {
      throw new Error(`Failed deleting Incredibble row ${j.sheet_row_num}: ${JSON.stringify(res)}`);
    }
  }
  console.log(`  Deleted ${verifiedIncToDelete.length} Incredibble duplicate rows.`);

  // Execute 2: Thrive delete
  if (thrDelJob && thrKeepJob) {
    const res = await deleteJobDirect({
      clientSheetId: thr.client_sheet_id,
      clientName: thr.client_name,
      targetTab: "Confirmed",
      jobUuid: thrDelJob.id,
      checkCrmGuard: false,
      expectedEndClientName: thrDelJob.customer_name,
      expectedJobName: thrDelJob.job_name,
    });
    if (!res?.handled || res?.statusCode >= 400) {
      throw new Error(`Failed deleting Thrive row ${thrDelJob.sheet_row_num}: ${JSON.stringify(res)}`);
    }
    console.log(`  Deleted Thrive Paul Ingram dummy row ${thrDelJob.sheet_row_num}.`);
  }

  // Execute 3: Eleven Kormotech VAT? -> No
  if (elvJob && String(elvJob.vat_applicable || "").trim().toLowerCase() !== "no") {
    const nextRawScalars = elvJob.raw_scalars && typeof elvJob.raw_scalars === "object"
      ? { ...elvJob.raw_scalars, "34": "No" }
      : { "34": "No" };
    const { error: uErr } = await sb
      .from("pulse_jobs")
      .update({ vat_applicable: "No", raw_scalars: nextRawScalars, updated_at: new Date().toISOString() })
      .eq("id", elvTargetId)
      .eq("client_id", elv.id);
    if (uErr) throw new Error(`Failed updating Eleven Kormotech VAT: ${uErr.message}`);
    console.log("  Updated Eleven Kormotech row 371 vat_applicable -> No.");
  }

  // Invalidate caches & push outbound Bridge for the 3 modified clients
  for (const modClient of [inc, thr, elv]) {
    await invalidatePmaClientCache(modClient.client_sheet_id, modClient.master_sheet_id, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => {});
    const bRes = await checkAndSyncClientSheetBridge(modClient.client_name, { direction: "outbound" });
    console.log(`  Bridge outbound (${modClient.client_name}):`, bRes?.skipped ? `SKIPPED (${bRes.reason})` : bRes?.error ? `ERROR (${bRes.error})` : "OK");
  }

  // Recalculate & persist DAG_VECTORS_VERSION = 6 across all active clients (0 drift check)
  console.log(`\nRecalculating all ${clients.length} active clients to DAG_VECTORS_VERSION=${DAG_VECTORS_VERSION}...`);
  let failed = 0;
  for (const c of clients || []) {
    try {
      await recalculateClientPureRelational({ clientId: c.id, clientName: c.client_name, persist: true });
      const check = await recalculateClientPureRelational({
        clientId: c.id,
        clientName: c.client_name,
        persist: false,
        useStoredRollupDate: true,
      });
      const cmp = comparePureRelationalWithStored({ inputs: check.inputs, result: check.result, tolerance: 0.01 });
      if (!cmp.ok) {
        failed++;
        console.error(`  [DRIFT] ${c.client_name}: ${cmp.diffCount} drift(s)`);
      } else {
        console.log(`  [OK] ${c.client_name} (dv.v=${DAG_VECTORS_VERSION}, 0 drift)`);
      }
    } catch (err) {
      failed++;
      console.error(`  [ERROR] ${c.client_name}: ${err?.message || err}`);
    }
  }
  console.log(`\nDone: ${(clients?.length || 0) - failed}/${clients?.length || 0} ok.`);
  process.exit(failed > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
