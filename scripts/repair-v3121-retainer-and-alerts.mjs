/**
 * ============================================================================
 * PULSE CLI — V3.131 RETAINER PARENT-ROW EXPANSION & FALSE-POSITIVE CLEANUP
 * ============================================================================
 * Performs targeted live data & alert-state cleanup accompanying v3.131:
 *   1. Expand `Thrive Recruitment Marketing` `Cedar Recruitment Ltd | SEO & AI
 *      Search Retainer` via `runPureRetainerAuditDirect` (removing the unbilled
 *      parent-row placeholder invoice and generating 6 monthly child rows).
 *   2. Trim stale leading/trailing whitespace on `pulse_jobs`
 *      (`customer_name`, `job_name`, `raw_scalars["0"]`, `raw_scalars["1"]`)
 *      across active non-`APPTEST` clients and sync any client whose
 *      `customer_name` / `job_name` changed via Google Sheet Bridge.
 *   3. Recompute relational discrepancies:
 *      - `Thrive Recruitment Marketing` (`inv`)
 *      - `Beyond the Blueprint` (`crm`)
 *      - `ANRPR` (`crm`)
 *   4. Restore `status = "accepted"` in lockstep across `alert_memory` and
 *      `pulse_alerts` on the 2 resurrected Nov-2026 `Rascal Ventures` draft
 *      invoice alerts (`RV-1229`, `RV-1232`).
 *   5. Run `runSingleClientTriageAndProactiveRefresh` sequentially for all 4
 *      affected clients so `alert_memory`, `pulse_alerts`, and Redis
 *      `triage_precomputed` update immediately.
 *
 * Defaults strictly to `--dry-run`. Pass `--apply` to mutate live state.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-v3121-retainer-and-alerts.mjs
 *   node --env-file=.env.local scripts/repair-v3121-retainer-and-alerts.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { runPureRetainerAuditDirect } from "../services/automators/pureInvoiceAutomatorService.js";
import { checkAndSyncClientSheetBridge } from "../services/clientSheetBridgeSyncAndParityService.js";
import { computeAndPersistRelationalDiscrepancies } from "../services/relationalComparisonEngine.js";
import { runSingleClientTriageAndProactiveRefresh } from "../services/triageFlagSweepRunnerService.js";
import { redisClient } from "../services/redisClient.js";
import { isActiveClientRow } from "../utils/helpers.js";

const THRIVE_CLIENT = "Thrive Recruitment Marketing";
const RASCAL_CLIENT = "Rascal Ventures";
const RASCAL_ACCEPTED_FPS = ["97e904ce4b650dd7", "e75310805518f16e"];
const REFRESH_CLIENTS = [
  "Thrive Recruitment Marketing",
  "Beyond the Blueprint",
  "ANRPR",
  "Rascal Ventures",
];

/**
 * @param {boolean} apply
 */
async function step1ExpandThriveCedarRetainer(apply) {
  console.log("\n--- Step 1: Run pure retainer audit on Thrive Recruitment Marketing ---");
  const thriveCtx = await resolveSupabaseSheetContext({ clientName: THRIVE_CLIENT });
  if (!thriveCtx) throw new Error(`Client context not found: ${THRIVE_CLIENT}`);
  const retRes = await runPureRetainerAuditDirect(thriveCtx, { dryRun: !apply });
  console.log(
    `  [${THRIVE_CLIENT}] retainer audit (${apply ? "APPLY" : "DRY-RUN"}): count=${retRes?.count ?? 0}, hasError=${Boolean(retRes?.hasError)}`
  );
  for (const line of retRes?.logs || []) {
    console.log(`    ${line}`);
  }
  if (retRes?.hasError) {
    throw new Error(`Retainer audit failed for ${THRIVE_CLIENT}: ${retRes.error || "unknown error"}`);
  }
  if (apply && (retRes?.count ?? 0) > 0) {
    const bridgeRes = await checkAndSyncClientSheetBridge(THRIVE_CLIENT, { direction: "both", force: true });
    console.log(`  [${THRIVE_CLIENT}] Sheet bridge synced: skipped=${Boolean(bridgeRes?.skipped)}`);
  }
  return thriveCtx;
}

/**
 * @param {any} supabase
 * @param {boolean} apply
 */
async function step2TrimPulseJobsWhitespace(supabase, apply) {
  console.log("\n--- Step 2: Scan and trim leading/trailing whitespace on pulse_jobs ---");
  const { data: allClients, error: cErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true })
      .range(from, to)
  );
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);
  const activeClients = (allClients || []).filter(
    (c) => isActiveClientRow(c) && String(c.client_name || "").trim().toUpperCase() !== "APPTEST"
  );
  const activeIds = new Set(activeClients.map((c) => c.id));
  const nameById = new Map(activeClients.map((c) => [c.id, String(c.client_name || "")]));

  const { data: allJobs, error: jErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_jobs")
      .select("id, client_id, client_name, tab_type, customer_name, job_name, raw_scalars")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (jErr) throw new Error(`Failed loading pulse_jobs: ${jErr.message}`);

  /** @type {Array<{ job: any, clientName: string, patch: Record<string, any>, bridgeNameChanged: boolean, changes: string[] }>} */
  const updates = [];
  for (const job of allJobs || []) {
    if (!activeIds.has(job.client_id)) continue;
    /** @type {Record<string, any>} */
    const patch = {};
    /** @type {string[]} */
    const changes = [];
    let bridgeNameChanged = false;

    const curCust = typeof job.customer_name === "string" ? job.customer_name : "";
    const trimCust = curCust.trim();
    if (curCust !== trimCust) {
      patch.customer_name = trimCust;
      bridgeNameChanged = true;
      changes.push(`customer_name: ${JSON.stringify(curCust)} -> ${JSON.stringify(trimCust)}`);
    }

    const curJob = typeof job.job_name === "string" ? job.job_name : "";
    const trimJob = curJob.trim();
    if (curJob !== trimJob) {
      patch.job_name = trimJob;
      bridgeNameChanged = true;
      changes.push(`job_name: ${JSON.stringify(curJob)} -> ${JSON.stringify(trimJob)}`);
    }

    const rawScalars =
      job.raw_scalars && typeof job.raw_scalars === "object" && !Array.isArray(job.raw_scalars)
        ? { ...job.raw_scalars }
        : null;
    let rawChanged = false;
    if (rawScalars) {
      if (typeof rawScalars["0"] === "string" && rawScalars["0"] !== rawScalars["0"].trim()) {
        const before = rawScalars["0"];
        rawScalars["0"] = rawScalars["0"].trim();
        rawChanged = true;
        changes.push(`raw_scalars["0"]: ${JSON.stringify(before)} -> ${JSON.stringify(rawScalars["0"])}`);
      }
      if (typeof rawScalars["1"] === "string" && rawScalars["1"] !== rawScalars["1"].trim()) {
        const before = rawScalars["1"];
        rawScalars["1"] = rawScalars["1"].trim();
        rawChanged = true;
        changes.push(`raw_scalars["1"]: ${JSON.stringify(before)} -> ${JSON.stringify(rawScalars["1"])}`);
      }
      if (rawChanged) {
        patch.raw_scalars = rawScalars;
        bridgeNameChanged = true;
      }
    }

    if (changes.length > 0) {
      updates.push({
        job,
        clientName: nameById.get(job.client_id) || String(job.client_name || ""),
        patch,
        bridgeNameChanged,
        changes,
      });
    }
  }

  console.log(`Found ${updates.length} pulse_jobs row(s) with leading/trailing whitespace.`);
  for (const u of updates) {
    console.log(`  [${u.clientName}] ${u.job.tab_type} ${u.job.id}: ${u.changes.join(", ")}`);
  }

  if (!apply || updates.length === 0) return;

  /** @type {Set<string>} */
  const bridgeClients = new Set();
  for (const u of updates) {
    const { error: updErr } = await supabase
      .from("pulse_jobs")
      .update(u.patch)
      .eq("id", u.job.id)
      .eq("client_id", u.job.client_id);
    if (updErr) throw new Error(`Failed updating pulse_jobs ${u.job.id}: ${updErr.message}`);
    if (u.bridgeNameChanged) bridgeClients.add(u.clientName);
  }

  for (const cName of bridgeClients) {
    const bridgeRes = await checkAndSyncClientSheetBridge(cName, { direction: "both", force: true });
    console.log(`  [${cName}] Sheet bridge synced after name trim: skipped=${Boolean(bridgeRes?.skipped)}`);
  }
}

/**
 * @param {any} thriveCtx
 * @param {boolean} apply
 */
async function step3RecomputeDiscrepancies(thriveCtx, apply) {
  console.log("\n--- Step 3: Recompute relational discrepancies ---");
  if (!apply) {
    console.log("  [dry-run] Would recompute inv for Thrive Recruitment Marketing and crm for Beyond the Blueprint + ANRPR.");
    return;
  }
  await computeAndPersistRelationalDiscrepancies(thriveCtx, { domains: ["inv"] });
  console.log("  [Thrive Recruitment Marketing] Recomputed inv discrepancies.");
  await computeAndPersistRelationalDiscrepancies("Beyond the Blueprint", { domains: ["crm"] });
  console.log("  [Beyond the Blueprint] Recomputed crm discrepancies.");
  await computeAndPersistRelationalDiscrepancies("ANRPR", { domains: ["crm"] });
  console.log("  [ANRPR] Recomputed crm discrepancies.");
}

/**
 * @param {any} supabase
 * @param {boolean} apply
 */
async function step4RestoreRascalAcceptedDrafts(supabase, apply) {
  console.log("\n--- Step 4: Restore accepted status on resurrected Rascal Ventures Nov-2026 draft alerts ---");
  const { data: memRows, error: memErr } = await supabase
    .from("alert_memory")
    .select("id, client_name, alert_type, fingerprint_hash, status, alert_summary, data_snapshot")
    .eq("client_name", RASCAL_CLIENT)
    .in("fingerprint_hash", RASCAL_ACCEPTED_FPS)
    .limit(10);
  if (memErr) throw new Error(`Failed loading alert_memory: ${memErr.message}`);

  const { data: paRows, error: paErr } = await supabase
    .from("pulse_alerts")
    .select("id, client_name, alert_type, legacy_fingerprint_hash, subject_key, status, was_accepted, actioned_at, action_kind, action_taken, payload")
    .eq("client_name", RASCAL_CLIENT)
    .in("legacy_fingerprint_hash", RASCAL_ACCEPTED_FPS)
    .limit(10);
  if (paErr) throw new Error(`Failed loading pulse_alerts: ${paErr.message}`);

  /** @type {Map<string, any>} */
  const paByFp = new Map((paRows || []).map((r) => [String(r.legacy_fingerprint_hash || ""), r]));

  console.log(`  alert_memory matches: ${(memRows || []).length}`);
  for (const r of memRows || []) {
    console.log(`    [alert_memory] fp=${r.fingerprint_hash} status=${r.status} summary=${String(r.alert_summary || "").slice(0, 100)}`);
  }
  console.log(`  pulse_alerts matches: ${(paRows || []).length}`);
  for (const r of paRows || []) {
    console.log(`    [pulse_alerts] fp=${r.legacy_fingerprint_hash} status=${r.status} was_accepted=${r.was_accepted} actioned_at=${r.actioned_at}`);
  }

  if (!apply) return;

  const nowIso = new Date().toISOString();
  for (const row of memRows || []) {
    const fp = String(row.fingerprint_hash || "");
    const paRow = paByFp.get(fp);
    const origActionedAt = String(paRow?.actioned_at || nowIso);
    /** @type {Record<string, any>} */
    let snap = {};
    try {
      const parsed = JSON.parse(String(row.data_snapshot || "{}"));
      if (parsed && typeof parsed === "object") snap = parsed;
    } catch {
      snap = {};
    }
    const nextSnap = {
      ...snap,
      actionedAt: snap.actionedAt || origActionedAt,
      resolvedAt: snap.resolvedAt || origActionedAt,
      actionKind: snap.actionKind || "acknowledged",
      actionTaken: snap.actionTaken || "Restored prior 2026-11-08 acknowledgment after DRAFT re-import",
    };
    const { error: mUpdErr } = await supabase
      .from("alert_memory")
      .update({
        status: "accepted",
        data_snapshot: JSON.stringify(nextSnap),
        updated_at: nowIso,
      })
      .eq("client_name", RASCAL_CLIENT)
      .eq("id", row.id);
    if (mUpdErr) throw new Error(`Failed updating alert_memory ${row.id}: ${mUpdErr.message}`);
  }

  for (const row of paRows || []) {
    const origActionedAt = String(row.actioned_at || nowIso);
    const basePayload =
      row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload : {};
    const nextPayload = {
      ...basePayload,
      actionedAt: basePayload.actionedAt || origActionedAt,
      resolvedAt: basePayload.resolvedAt || origActionedAt,
      actionKind: basePayload.actionKind || "acknowledged",
      actionTaken: basePayload.actionTaken || "Restored prior 2026-11-08 acknowledgment after DRAFT re-import",
    };
    const { error: pUpdErr } = await supabase
      .from("pulse_alerts")
      .update({
        status: "accepted",
        was_accepted: true,
        actioned_at: origActionedAt,
        action_kind: row.action_kind || "acknowledged",
        action_taken: row.action_taken || "Restored prior 2026-11-08 acknowledgment after DRAFT re-import",
        payload: nextPayload,
        updated_at: nowIso,
      })
      .eq("client_name", RASCAL_CLIENT)
      .eq("id", row.id);
    if (pUpdErr) throw new Error(`Failed updating pulse_alerts ${row.id}: ${pUpdErr.message}`);
  }
  console.log("  Restored accepted status in lockstep across alert_memory and pulse_alerts.");
}

/**
 * @param {boolean} apply
 */
async function step5RefreshClientAlerts(apply) {
  console.log("\n--- Step 5: Refresh triage & proactive alerts on affected clients ---");
  for (const clientName of REFRESH_CLIENTS) {
    if (!apply) {
      console.log(`  [dry-run] Would refresh triage & proactive alerts for ${clientName}.`);
      continue;
    }
    const res = await runSingleClientTriageAndProactiveRefresh({
      clientName,
      triggerSource: "v3131_repair",
    });
    console.log(
      `  [${clientName}] refresh: success=${Boolean(res?.success)}, checked=${res?.clientsChecked ?? 0}, ` +
        `raised=${res?.flagsRaised ?? 0}, errors=${res?.errors ?? 0}`
    );
  }
}

async function main() {
  const apply = process.argv.slice(2).includes("--apply");
  console.log(`v3.131 retainer expansion & false-positive cleanup starting (${apply ? "APPLY" : "DRY-RUN"})...`);
  const supabase = getSupabaseAdmin();
  try {
    const thriveCtx = await step1ExpandThriveCedarRetainer(apply);
    await step2TrimPulseJobsWhitespace(supabase, apply);
    await step3RecomputeDiscrepancies(thriveCtx, apply);
    await step4RestoreRascalAcceptedDrafts(supabase, apply);
    await step5RefreshClientAlerts(apply);
    console.log(`\nDone (${apply ? "APPLY" : "DRY-RUN"}).`);
  } finally {
    await redisClient.quit().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Repair script failed:", err?.message || err);
  process.exit(1);
});
