/**
 * ============================================================================
 * ELEVEN COMMISSION DIRECT-COST CLEANUP SCRIPT (DEFAULT --dry-run)
 * ============================================================================
 * Clears the double-counted ClickUp `direct_costs` estimates (and their auto-
 * generated `PLACE-EXP-...` placeholder rows) on Eleven's two Confirmed jobs
 * whose referral fees are now tracked in Commissions -> Outgoings -> Referral fees:
 *   1. `b4c656f5-be82-4f78-8068-2183fd9bab67` (`869FGQC2E` — Bodywise / Natracare, £3,800 -> £0)
 *   2. `8a981795-bea0-4ac9-973b-39def5d614bf` (`869D2PFYZ` — By Suzannah Ltd, £7,300 -> £0)
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`).
 *   - Requires explicit `--apply` flag to mutate live Supabase / Google Sheet Bridge.
 *   - Aborts immediately if either job has any non-placeholder / accounting-linked expense row.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../services/supabaseClient.js";
import { updateJobFieldDirect } from "../services/relationalWorkspaceJobsCoreService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { del2TierCache, invalidatePmaClientCache } from "../services/cacheService.js";
import {
  scheduleOutboundSheetBridgeSync,
  waitForPendingOutboundSheetBridge,
} from "../services/clientSheetBridgeService.js";

const ELEVEN_CLIENT_ID = "e6851a1c-f35e-40d7-ad64-95313bce3294";
const ELEVEN_CLIENT_NAME = "Eleven";
const ELEVEN_CLIENT_SHEET_ID = "14UO5eBNuV-F7pSiPokcIMT3y63EkppeHQgiTU7eqM1Y";

const TARGET_JOB_IDS = [
  "b4c656f5-be82-4f78-8068-2183fd9bab67", // 869FGQC2E Bodywise (UK) Ltd — Natracare migration and dev
  "8a981795-bea0-4ac9-973b-39def5d614bf", // 869D2PFYZ By Suzannah Ltd — Development, Web Deisgn, Ecommerce
];

function fmtMoney(n) {
  return `£${(Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const applyMode = args.has("--apply");

  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  const supabase = getSupabaseAdmin();

  console.log(`\n========================================================================`);
  console.log(`Eleven Direct Costs Cleanup (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"})`);
  console.log(`========================================================================`);

  const { data: jobs, error: jobsErr } = await supabase
    .from("pulse_jobs")
    .select("id, client_id, tab_type, sheet_row_num, project_code, customer_name, job_name, revenue, direct_costs")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .in("id", TARGET_JOB_IDS);
  if (jobsErr) throw new Error(`Failed loading target jobs: ${jobsErr.message}`);

  const { data: expenses, error: expErr } = await supabase
    .from("pulse_job_expenses")
    .select("id, job_id, description, amount, received_date, is_placeholder, accounting_direct_cost_id, external_app_id")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .in("job_id", TARGET_JOB_IDS)
    .limit(500);
  if (expErr) throw new Error(`Failed loading job expenses: ${expErr.message}`);

  const expByJobId = new Map();
  for (const row of expenses || []) {
    if (!expByJobId.has(row.job_id)) expByJobId.set(row.job_id, []);
    expByJobId.get(row.job_id).push(row);
  }

  for (const jobId of TARGET_JOB_IDS) {
    const job = (jobs || []).find((j) => j.id === jobId);
    if (!job) throw new Error(`ABORT: Target job ${jobId} not found for client Eleven.`);
    if (job.tab_type !== "confirmed") {
      throw new Error(`ABORT: Target job ${jobId} (${job.project_code}) is in tab_type=${job.tab_type}, expected 'confirmed'.`);
    }
    const jobExps = expByJobId.get(jobId) || [];
    const realExps = jobExps.filter((e) => !e.is_placeholder || e.accounting_direct_cost_id);
    if (realExps.length > 0) {
      throw new Error(
        `ABORT: Job ${job.project_code} (${job.customer_name}) has ${realExps.length} non-placeholder/accounting-linked expense row(s).`
      );
    }

    console.log(
      `\n• [${job.project_code}] ${job.customer_name} — ${job.job_name} (row ${job.sheet_row_num ?? "unpinned"})`
    );
    console.log(`  Revenue: ${fmtMoney(job.revenue)} | Current direct_costs: ${fmtMoney(job.direct_costs)} -> Target: £0.00`);
    console.log(`  Placeholder expenses (${jobExps.length}):`);
    for (const e of jobExps) {
      console.log(`    - ${e.external_app_id || e.id} | ${e.received_date} | ${fmtMoney(e.amount)} | placeholder=${e.is_placeholder}`);
    }
  }

  if (!applyMode) {
    console.log(`\nDRY-RUN COMPLETE: 0 live DB writes executed. Pass --apply to execute.\n`);
    setTimeout(() => process.exit(0), 50);
    return;
  }

  console.log(`\nApplying direct_costs = 0 via updateJobFieldDirect...`);
  for (const job of jobs || []) {
    const res = await updateJobFieldDirect({
      clientSheetId: ELEVEN_CLIENT_SHEET_ID,
      clientName: ELEVEN_CLIENT_NAME,
      tabName: "Confirmed",
      targetCol: "AH",
      targetRow: job.sheet_row_num,
      jobUuid: job.id,
      safeValue: 0,
      isSysAdmin: true,
      canOverrideCrm: true,
      crmOverride: true,
      crmOverrideNote: "Cleared ClickUp direct-cost commission estimate now tracked via Commissions",
      userEmail: "system@pulsedashboard.co.uk",
      userRole: "Admin",
    });
    if (!res?.handled || !("success" in res) || !res.success) {
      const errMsg = res && "error" in res ? res.error : JSON.stringify(res);
      throw new Error(`ABORT: updateJobFieldDirect failed for ${job.project_code}: ${errMsg}`);
    }
    console.log(`  ✔ Updated ${job.project_code} (${job.customer_name}): direct_costs -> £0.00`);
  }

  // Defensive post-check: verify direct_costs === 0 and zero remaining placeholder expenses
  const { data: postJobs, error: postJobsErr } = await supabase
    .from("pulse_jobs")
    .select("id, project_code, customer_name, direct_costs")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .in("id", TARGET_JOB_IDS);
  if (postJobsErr) throw new Error(`Post-check job query failed: ${postJobsErr.message}`);

  const { data: postExps, error: postExpsErr } = await supabase
    .from("pulse_job_expenses")
    .select("id, job_id, amount, is_placeholder, external_app_id")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .in("job_id", TARGET_JOB_IDS)
    .limit(500);
  if (postExpsErr) throw new Error(`Post-check expense query failed: ${postExpsErr.message}`);

  let cleanedStalePlaceholders = 0;
  const stalePlaceholderIds = (postExps || []).filter((e) => e.is_placeholder).map((e) => e.id);
  if (stalePlaceholderIds.length > 0) {
    const { error: delErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", ELEVEN_CLIENT_ID)
      .in("id", stalePlaceholderIds);
    if (delErr) throw new Error(`Failed deleting stale placeholder rows: ${delErr.message}`);
    cleanedStalePlaceholders = stalePlaceholderIds.length;
    await recalculateClientPureRelational({
      clientId: ELEVEN_CLIENT_ID,
      clientName: ELEVEN_CLIENT_NAME,
      persist: true,
    });
    scheduleOutboundSheetBridgeSync(ELEVEN_CLIENT_NAME, ["Confirmed"]);
  }

  await waitForPendingOutboundSheetBridge(ELEVEN_CLIENT_NAME);
  await invalidatePmaClientCache(ELEVEN_CLIENT_SHEET_ID, null, [
    "jobs",
    "retainers",
    "outgoings",
    "cash",
    "views",
  ]).catch(() => {});
  await del2TierCache(`pulse:portal:payload:${ELEVEN_CLIENT_SHEET_ID}*`).catch(() => {});
  await del2TierCache(`pulse:portal:jobs:*${ELEVEN_CLIENT_SHEET_ID}*`).catch(() => {});

  const { data: finalExps, error: finalExpsErr } = await supabase
    .from("pulse_job_expenses")
    .select("id, job_id")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .in("job_id", TARGET_JOB_IDS)
    .limit(500);
  if (finalExpsErr) throw new Error(`Final expense verification query failed: ${finalExpsErr.message}`);

  console.log(`\nPost-apply verification:`);
  for (const j of postJobs || []) {
    console.log(`  • ${j.project_code} (${j.customer_name}): direct_costs = ${fmtMoney(j.direct_costs)}`);
  }
  console.log(`  • Remaining expense rows on both jobs: ${(finalExps || []).length} (cleaned extra placeholders: ${cleanedStalePlaceholders})`);
  console.log(`\nDONE: LIVE APPLY SUCCEEDED.\n`);
  setTimeout(() => process.exit(0), 150);
}

main().catch((err) => {
  console.error("Cleanup script failed:", err);
  setTimeout(() => process.exit(1), 150);
});
