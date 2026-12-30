/**
 * ============================================================================
 * PULSE CLI — V3.120 POST-AUDIT FALSE-POSITIVE ALERT ARTIFACT REPAIR
 * ============================================================================
 * Performs targeted live data & alert-state cleanup accompanying v3.120:
 *   1. Compact any non-contiguous `slot_index` gaps in `pulse_job_invoices`
 *      (specifically `Rascal Ventures` `Frekkel - Technical Staff Augmentation`
 *      `RV-1159`, `row_offset = 1`, `slot_index: 1 -> 0`) and sync the paired
 *      Google Sheet via the Sheet Bridge.
 *   2. Force a one-time Xero invoice pull + `inv` discrepancy recompute on
 *      `Rascal Ventures` and `Beyond the Blueprint` so `DRAFT` invoices
 *      (`RV-1241`, `RV-1211`, `INV-0106`) purged prior to v3.119 re-import.
 *   3. Force a one-time Excel CRM pull + `crm` discrepancy recompute on
 *      `Beyond the Blueprint` so trimmed strings (`"Channel 4"`) persist.
 *   4. Mark the one-off historical 13:40 UTC `Incredibble` Row 40 transition
 *      `autolog_error` (`fp = 4c2dba431087cf18`, `subject_key = key:73f8ce4e5ac125c4`)
 *      as `auto_resolved` in `alert_memory` and `pulse_alerts`.
 *   5. Run a full in-process Triage Flag Sweep (`forceAll`, `forceProactive`)
 *      so `alert_memory`, `pulse_alerts`, and Redis `triage_precomputed`
 *      reflect all v3.120 fixes immediately.
 *
 * Defaults strictly to `--dry-run`. Pass `--apply` to mutate live state.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-post-audit-alert-artifacts.mjs
 *   node --env-file=.env.local scripts/repair-post-audit-alert-artifacts.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext } from "../services/masterEngineService.js";
import { buildCompatRawCellsForInvoice } from "../services/domain/jobItemsDomainService.js";
import { syncJobBridgeLayoutAfterDirectWrite } from "../services/phase8BridgeRepackAndCutoverService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { checkAndSyncClientSheetBridge } from "../services/clientSheetBridgeSyncAndParityService.js";
import { pullNativeAccountingInvoices } from "../services/nativeAccountingPullService.js";
import { computeAndPersistRelationalDiscrepancies } from "../services/relationalComparisonEngine.js";
import { pullLiveCrmDealsToSupabaseNative } from "../services/masterSyncEngine.js";
import { handleRunFlagSweep } from "../services/triageFlagSweepRunnerService.js";
import { redisClient } from "../services/redisClient.js";
import { isActiveClientRow } from "../utils/helpers.js";

const XERO_REPULL_CLIENTS = ["Rascal Ventures", "Beyond the Blueprint"];
const XERO_CHECK_INVOICE_NOS = ["RV-1241", "RV-1211", "INV-0106"];
const CRM_REPULL_CLIENT = "Beyond the Blueprint";
const INCREDIBBLE_ERR_CLIENT = "Incredibble";
const INCREDIBBLE_ERR_FP = "4c2dba431087cf18";
const INCREDIBBLE_ERR_SUBJECT = "key:73f8ce4e5ac125c4";
const INCREDIBBLE_ERR_REASON =
  "One-off 0076 Row 40 transition guard; resolved after 15:14 UTC layout sync";

function createMockRes() {
  /** @type {number} */
  let statusCode = 200;
  /** @type {any} */
  let jsonBody = null;
  return {
    status(/** @type {number} */ code) {
      statusCode = code;
      return this;
    },
    json(/** @type {any} */ body) {
      jsonBody = body;
      return this;
    },
    getStatus() {
      return statusCode;
    },
    getBody() {
      return jsonBody;
    },
  };
}

/**
 * @param {any} supabase
 * @param {boolean} apply
 */
async function step1CompactInvoiceSlotGaps(supabase, apply) {
  console.log("\n--- Step 1: Scan and compact pulse_job_invoices slot_index gaps ---");
  const { data: allClients, error: clientsErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true })
      .range(from, to)
  );
  if (clientsErr) throw new Error(`Failed loading clients: ${clientsErr.message}`);
  const activeClients = (allClients || []).filter(
    (c) =>
      isActiveClientRow(c) &&
      String(c.client_name || "").trim().toUpperCase() !== "APPTEST"
  );
  const activeClientIds = new Set(activeClients.map((c) => c.id));
  const clientNameById = new Map(activeClients.map((c) => [c.id, String(c.client_name || "")]));

  const { data: allJobs, error: jobsErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_jobs")
      .select("id, client_id, client_name, tab_type, customer_name, job_name, sheet_row_num")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (jobsErr) throw new Error(`Failed loading pulse_jobs: ${jobsErr.message}`);
  const jobById = new Map();
  for (const job of allJobs || []) {
    if (activeClientIds.has(job.client_id)) {
      jobById.set(job.id, job);
    }
  }

  const { data: allInvoices, error: invsErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_invoices")
      .select(
        "id, client_id, client_name, job_id, row_offset, slot_index, slot_order, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, semantic_formulas"
      )
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (invsErr) throw new Error(`Failed loading pulse_job_invoices: ${invsErr.message}`);

  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const inv of allInvoices || []) {
    if (!activeClientIds.has(inv.client_id) || !jobById.has(inv.job_id)) continue;
    const key = `${inv.job_id}::${Number(inv.row_offset) || 0}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(inv);
  }

  /** @type {Array<{ inv: any, job: any, fromSlot: number, toSlot: number }>} */
  const shifts = [];
  for (const [, list] of groups.entries()) {
    list.sort((a, b) => {
      const sDiff = (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
      if (sDiff !== 0) return sDiff;
      const oDiff = (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0);
      if (oDiff !== 0) return oDiff;
      return String(a.id).localeCompare(String(b.id));
    });
    for (let i = 0; i < list.length; i++) {
      const inv = list[i];
      const curSlot = Number(inv.slot_index) || 0;
      if (curSlot !== i) {
        shifts.push({
          inv,
          job: jobById.get(inv.job_id),
          fromSlot: curSlot,
          toSlot: i,
        });
      }
    }
  }

  console.log(`Found ${shifts.length} invoice slot_index shift(s) across ${activeClients.length} active clients.`);
  for (const sh of shifts) {
    const cName = clientNameById.get(sh.inv.client_id) || sh.inv.client_name;
    console.log(
      `  [${cName}] ${sh.job.customer_name} | ${sh.job.job_name} (row_offset=${sh.inv.row_offset}) ` +
        `invoice ${sh.inv.invoice_ref || sh.inv.id}: slot_index ${sh.fromSlot} -> ${sh.toSlot}`
    );
  }

  if (!apply || shifts.length === 0) return { shiftsCount: shifts.length, applied: false };

  /** @type {Map<string, { clientName: string, jobId: string, isConfTab: boolean }>} */
  const touchedJobs = new Map();
  for (const sh of shifts) {
    const isConfTab = String(sh.job.tab_type || "confirmed").toLowerCase() !== "pipeline";
    const updatedRawCells = buildCompatRawCellsForInvoice({ ...sh.inv, slot_index: sh.toSlot }, isConfTab);
    const { error: updErr } = await supabase
      .from("pulse_job_invoices")
      .update({
        slot_index: sh.toSlot,
        raw_cells: updatedRawCells,
      })
      .eq("id", sh.inv.id)
      .eq("client_id", sh.inv.client_id);
    if (updErr) {
      throw new Error(`Failed updating invoice ${sh.inv.id} slot_index: ${updErr.message}`);
    }
    const cName = clientNameById.get(sh.inv.client_id) || sh.inv.client_name;
    touchedJobs.set(`${cName}::${sh.job.id}`, {
      clientName: cName,
      jobId: sh.job.id,
      isConfTab,
    });
  }

  /** @type {Set<string>} */
  const touchedClients = new Set();
  for (const [, meta] of touchedJobs.entries()) {
    const ctx = await resolveSupabaseSheetContext({ clientName: meta.clientName });
    if (!ctx) throw new Error(`Context not found for ${meta.clientName}`);
    await syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
      tabName: meta.isConfTab ? "Confirmed" : "Pipeline",
      jobId: meta.jobId,
      repackSlots: false,
    });
    touchedClients.add(meta.clientName);
  }

  for (const cName of touchedClients) {
    const ctx = await resolveSupabaseSheetContext({ clientName: cName });
    if (!ctx) throw new Error(`Context not found for ${cName}`);
    await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      persist: true,
    });
    const bridgeRes = await checkAndSyncClientSheetBridge(cName, { direction: "both", force: true });
    console.log(
      `  Synced [${cName}] bridge after slot compaction: skipped=${Boolean(bridgeRes?.skipped)}`
    );
  }

  return { shiftsCount: shifts.length, applied: true };
}

/**
 * @param {any} supabase
 * @param {boolean} apply
 */
async function step2RepullXeroInvoices(supabase, apply) {
  console.log("\n--- Step 2: One-time Xero invoice re-pull + inv discrepancy recompute ---");
  for (const clientName of XERO_REPULL_CLIENTS) {
    if (!apply) {
      console.log(`  [dry-run] Would pull Xero invoices and recompute inv discrepancies for ${clientName}.`);
      continue;
    }
    const ctx = await resolveSupabaseSheetContext({ clientName });
    if (!ctx) throw new Error(`Client context not found: ${clientName}`);
    const pullRes = await pullNativeAccountingInvoices(ctx, { persistToDb: true });
    console.log(
      `  [${clientName}] Xero invoice pull: success=${Boolean(pullRes?.success)}, ` +
        `new=${pullRes?.newInvoices?.length ?? 0}, updated=${pullRes?.updatedInvoices?.length ?? 0}`
    );
    await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv"] });
    console.log(`  [${clientName}] Recomputed inv discrepancies.`);
  }

  const { data: checkRows, error: checkErr } = await supabase
    .from("accounting_invoices")
    .select("client_name, invoice_number, status, total")
    .in("client_name", XERO_REPULL_CLIENTS)
    .in("invoice_number", XERO_CHECK_INVOICE_NOS)
    .limit(20);
  if (checkErr) throw new Error(`Failed checking accounting_invoices: ${checkErr.message}`);
  console.log(
    `  Verification rows for [${XERO_CHECK_INVOICE_NOS.join(", ")}] (${(checkRows || []).length} found):`
  );
  for (const r of checkRows || []) {
    console.log(`    [${r.client_name}] ${r.invoice_number}: status=${r.status}, total=${r.total}`);
  }
}

/**
 * @param {boolean} apply
 */
async function step3RepullExcelCrm(apply) {
  console.log("\n--- Step 3: One-time Excel CRM re-pull + crm discrepancy recompute ---");
  if (!apply) {
    console.log(`  [dry-run] Would pull Excel CRM deals and recompute crm discrepancies for ${CRM_REPULL_CLIENT}.`);
    return;
  }
  const btbCtx = await resolveSupabaseSheetContext({ clientName: CRM_REPULL_CLIENT });
  if (!btbCtx) throw new Error(`Client context not found: ${CRM_REPULL_CLIENT}`);
  const crmRes = await pullLiveCrmDealsToSupabaseNative(null, btbCtx);
  console.log(
    `  [${CRM_REPULL_CLIENT}] CRM pull (${crmRes?.crmTool || "unknown"}): dealsPulled=${crmRes?.dealsPulled ?? 0}`
  );
  await computeAndPersistRelationalDiscrepancies(btbCtx, { domains: ["crm"] });
  console.log(`  [${CRM_REPULL_CLIENT}] Recomputed crm discrepancies.`);
}

/**
 * @param {any} supabase
 * @param {boolean} apply
 */
async function step4ResolveHistoricalIncredibbleError(supabase, apply) {
  console.log("\n--- Step 4: Acknowledge historical Incredibble Row 40 transition autolog_error ---");
  const { data: memRows, error: memErr } = await supabase
    .from("alert_memory")
    .select("id, client_name, alert_type, fingerprint_hash, status, alert_summary, data_snapshot")
    .eq("client_name", INCREDIBBLE_ERR_CLIENT)
    .eq("alert_type", "autolog_error")
    .eq("fingerprint_hash", INCREDIBBLE_ERR_FP)
    .limit(20);
  if (memErr) throw new Error(`Failed reading alert_memory: ${memErr.message}`);

  const { data: paRows, error: paErr } = await supabase
    .from("pulse_alerts")
    .select("id, client_name, alert_type, subject_key, status, alert_summary, payload")
    .eq("client_name", INCREDIBBLE_ERR_CLIENT)
    .eq("alert_type", "autolog_error")
    .eq("subject_key", INCREDIBBLE_ERR_SUBJECT)
    .limit(20);
  if (paErr) throw new Error(`Failed reading pulse_alerts: ${paErr.message}`);

  console.log(`  alert_memory matches: ${(memRows || []).length}`);
  for (const r of memRows || []) {
    console.log(`    [alert_memory] id=${r.id} status=${r.status} summary=${String(r.alert_summary || "").slice(0, 120)}`);
  }
  console.log(`  pulse_alerts matches: ${(paRows || []).length}`);
  for (const r of paRows || []) {
    console.log(`    [pulse_alerts] id=${r.id} status=${r.status} summary=${String(r.alert_summary || "").slice(0, 120)}`);
  }

  if (!apply) return;

  const nowIso = new Date().toISOString();
  for (const row of memRows || []) {
    if (!["cached", "auto_resolved"].includes(String(row.status || ""))) continue;
    /** @type {Record<string, any>} */
    let existingSnap = {};
    try {
      const parsed = JSON.parse(String(row.data_snapshot || "{}"));
      if (parsed && typeof parsed === "object") existingSnap = parsed;
    } catch {
      existingSnap = {};
    }
    const nextSnap = {
      ...existingSnap,
      actionedAt: nowIso,
      resolvedAt: nowIso,
      actionKind: "acknowledged",
      actionTaken: INCREDIBBLE_ERR_REASON,
    };
    const { error: memUpdErr } = await supabase
      .from("alert_memory")
      .update({
        status: "accepted",
        data_snapshot: JSON.stringify(nextSnap),
        updated_at: nowIso,
      })
      .eq("client_name", INCREDIBBLE_ERR_CLIENT)
      .eq("id", row.id);
    if (memUpdErr) throw new Error(`Failed updating alert_memory ${row.id}: ${memUpdErr.message}`);
  }

  for (const row of paRows || []) {
    if (!["active", "auto_resolved"].includes(String(row.status || ""))) continue;
    const basePayload =
      row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload : {};
    const nextPayload = {
      ...basePayload,
      actionedAt: nowIso,
      resolvedAt: nowIso,
      actionKind: "acknowledged",
      actionTaken: INCREDIBBLE_ERR_REASON,
    };
    const { error: paUpdErr } = await supabase
      .from("pulse_alerts")
      .update({
        status: "accepted",
        was_accepted: true,
        actioned_at: nowIso,
        action_kind: "acknowledged",
        action_taken: INCREDIBBLE_ERR_REASON,
        payload: nextPayload,
        updated_at: nowIso,
      })
      .eq("client_name", INCREDIBBLE_ERR_CLIENT)
      .eq("id", row.id);
    if (paUpdErr) throw new Error(`Failed updating pulse_alerts ${row.id}: ${paUpdErr.message}`);
  }

  console.log("  Marked historical Incredibble autolog_error as accepted (acknowledged) in lockstep.");
}

async function step5RunFullFlagSweep(/** @type {boolean} */ apply) {
  console.log("\n--- Step 5: In-process full Triage Flag Sweep ---");
  if (!apply) {
    console.log("  [dry-run] Would execute full handleRunFlagSweep (forceAll=true, forceProactive=true).");
    return;
  }
  const secret = String(process.env.CRON_SECRET || "").trim();
  if (!secret) throw new Error("CRON_SECRET is required for in-process flag sweep.");
  const acId = String(process.env.AUTOMATION_COMMANDER_SHEET_ID || "supabase-control-plane").trim();

  const sweepShared = {
    clientRows: null,
    activeLiveClientCount: 0,
    schedule: null,
    scheduleEnsured: false,
    freqRows: undefined,
    memoryEnsured: false,
    memoryRows: null,
  };

  let startIdx = 0;
  let priorClientsChecked = 0;
  let priorErrors = 0;
  /** @type {any[]} */
  let priorErrorDetails = [];
  let batchNum = 0;

  while (true) {
    batchNum++;
    const mockReq = {
      method: "POST",
      headers: {},
      _sweepShared: sweepShared,
      body: {
        secret,
        automationCommanderSheetId: acId,
        startIdx,
        forceAll: true,
        forceProactive: true,
        chain: false,
        priorClientsChecked,
        priorErrors,
        priorErrorDetails,
      },
    };
    const mockRes = createMockRes();
    await handleRunFlagSweep(mockReq, mockRes, null);
    const status = mockRes.getStatus();
    const payload = mockRes.getBody();
    if (status !== 200 || !payload?.success) {
      throw new Error(
        `Flag sweep batch ${batchNum} failed (HTTP ${status}): ${payload?.error || JSON.stringify(payload)}`
      );
    }
    const batchChecked = Number(payload.clientsChecked || 0);
    const batchErrors = Number(payload.errors || 0);
    priorClientsChecked += batchChecked;
    priorErrors += batchErrors;
    if (Array.isArray(payload.errorDetails)) {
      priorErrorDetails = payload.errorDetails.slice(0, 15);
    }
    console.log(
      `  Batch ${batchNum} (startIdx=${startIdx}): checked=${batchChecked}, flagsRaised=${payload.flagsRaised ?? 0}, ` +
        `errors=${batchErrors}, elapsed=${payload.elapsedSeconds ?? "?"}s, hasMore=${Boolean(payload.hasMore)}`
    );
    if (!payload.hasMore) break;
    const nextIdx = Number(payload.nextIdx);
    if (!Number.isFinite(nextIdx) || nextIdx <= startIdx) {
      throw new Error(`Flag sweep returned invalid nextIdx=${payload.nextIdx} after startIdx=${startIdx}`);
    }
    startIdx = nextIdx;
  }

  console.log(
    `  Full flag sweep complete: totalChecked=${priorClientsChecked}, totalErrors=${priorErrors}`
  );
  if (priorErrorDetails.length > 0) {
    console.log(`  Error details: ${JSON.stringify(priorErrorDetails)}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  console.log(`Post-audit alert artifact repair starting (${apply ? "APPLY" : "DRY-RUN"})...`);

  const supabase = getSupabaseAdmin();
  try {
    await step1CompactInvoiceSlotGaps(supabase, apply);
    await step2RepullXeroInvoices(supabase, apply);
    await step3RepullExcelCrm(apply);
    await step4ResolveHistoricalIncredibbleError(supabase, apply);
    await step5RunFullFlagSweep(apply);
    console.log(`\nDone (${apply ? "APPLY" : "DRY-RUN"}).`);
  } finally {
    await redisClient.quit().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Repair script failed:", err?.message || err);
  process.exit(1);
});
