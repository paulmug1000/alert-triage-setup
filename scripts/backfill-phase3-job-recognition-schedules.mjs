/**
 * ============================================================================
 * PULSE PHASE 3 (0075) — JOB RECOGNITION SCHEDULES FLEET BACKFILL CLI
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly ONLY after Migration 0075 SQL is executed in
 * Supabase and zero-drift simulation passes for every affected client.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/backfill-phase3-job-recognition-schedules.mjs --dry-run
 *   node scripts/backfill-phase3-job-recognition-schedules.mjs --dry-run --client "ANRPR"
 *   node scripts/backfill-phase3-job-recognition-schedules.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseLegacySplitStrToScheduleRows } from "../utils/jobRecognitionScheduleEngine.js";
import { parseVariableRetainerTag } from "../utils/helpers.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DRIFT_TOL = 0.01;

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

function parseArgs(argv) {
  const apply = argv.includes("--apply");
  let clientFilter = "";
  for (const arg of argv) {
    if (arg.startsWith("--client=")) clientFilter = arg.slice("--client=".length).trim();
  }
  const idx = argv.indexOf("--client");
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) {
    clientFilter = argv[idx + 1].trim();
  }
  return { apply, dryRun: !apply, clientFilter };
}

function compareCalcResults(before, after) {
  let maxDiff = 0;
  let worstMetric = "";

  const cmpVec = (label, a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b)) return;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const va = Number(a[i]) || 0;
      const vb = Number(b[i]) || 0;
      const d = Math.abs(va - vb);
      if (d > maxDiff) {
        maxDiff = d;
        worstMetric = `${label}[${i}]: ${va.toFixed(2)} -> ${vb.toFixed(2)}`;
      }
    }
  };

  for (const [scope, bObj, aObj] of [
    ["perf", before?.performanceResult?.rows || {}, after?.performanceResult?.rows || {}],
    ["dash", before?.dashboardResult?.rows || {}, after?.dashboardResult?.rows || {}],
    ["cash", before?.cashResult?.rows || {}, after?.cashResult?.rows || {}],
    ["vat", before?.vatResult?.rows || {}, after?.vatResult?.rows || {}],
    ["outg", before?.outgoingsResult || {}, after?.outgoingsResult || {}],
  ]) {
    for (const k of Object.keys({ ...bObj, ...aObj })) {
      if (Array.isArray(bObj[k]) && Array.isArray(aObj[k]) && typeof (bObj[k][0] ?? aObj[k][0]) !== "object") {
        cmpVec(`${scope}.${k}`, bObj[k], aObj[k]);
      }
    }
  }
  return { maxDiff: ROUND2(maxDiff), worstMetric, ok: maxDiff <= DRIFT_TOL };
}

async function main() {
  loadEnvLocalIfNeeded();
  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { checkJobRecognitionSchedulesSchemaStatus },
    {
      loadPureRelationalInputs,
      runPureRelationalCalculation,
      markClientRelationalInputsDirty,
      recalculateClientPureRelational,
    },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/jobRecognitionSchedulesSchemaStatus.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
  ]);
  const { apply, dryRun, clientFilter } = parseArgs(process.argv.slice(2));
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable.");
    process.exit(1);
  }

  const schemaStatus = await checkJobRecognitionSchedulesSchemaStatus({ supabase, bypassCache: true });
  console.log(
    `[Phase 3 / 0075 Backfill] mode=${dryRun ? "DRY-RUN" : "APPLY"} schemaReady=${schemaStatus.schemaReady} schedulesTableReady=${schemaStatus.schedulesTableReady} jobsModeColsReady=${schemaStatus.jobsModeColsReady}`
  );
  if (apply && !schemaStatus.schemaReady) {
    console.error(
      "ABORT: Migration 0075 schema is not live yet. Run supabase/migrations/0075_job_recognition_schedules_and_closed_locks.sql in Supabase SQL Editor first."
    );
    process.exit(1);
  }

  const { data: clientsRaw, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const activeClients = (clientsRaw || []).filter((c) => {
    if (!c || INACTIVE_STATUSES.has(String(c.status || "").trim().toLowerCase())) return false;
    if (clientFilter) return String(c.client_name || "").toLowerCase() === clientFilter.toLowerCase();
    return true;
  });

  let totalJobs = 0;
  let totalScheduleRows = 0;
  let anyDriftFail = false;

  for (const cl of activeClients) {
    const [inputs, existingSchedRes] = await Promise.all([
      loadPureRelationalInputs(supabase, cl.id),
      schemaStatus.schedulesTableReady
        ? fetchAllPagedRows((from, to) =>
            supabase
              .from("pulse_job_recognition_schedules")
              .select("job_id")
              .eq("client_id", cl.id)
              .order("job_id", { ascending: true })
              .range(from, to)
          )
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (existingSchedRes?.error) {
      throw new Error(`Failed loading pulse_job_recognition_schedules for ${cl.client_name}: ${existingSchedRes.error.message || existingSchedRes.error}`);
    }
    const jobsWithSched = new Set((existingSchedRes?.data || []).map((r) => r.job_id));
    const candidates = (inputs.jobs || []).filter((j) => {
      if (!j || jobsWithSched.has(j.id)) return false;
      if (parseVariableRetainerTag(j.uneven_split)) return false;
      if (String(j.job_type || "").toLowerCase() === "retainer") return false;
      return /^\[split\]/i.test(String(j.uneven_split || "").trim());
    });
    if (candidates.length === 0) continue;

    const plannedRows = [];
    const jobIdsToMark = [];
    for (const j of candidates) {
      const parsed = parseLegacySplitStrToScheduleRows({
        splitStr: j.uneven_split,
        startDateRaw: j.start_date,
        endDateRaw: j.end_date,
        totalRevenue: Number(j.revenue) || 0,
        totalDirectCosts: Number(j.direct_costs) || 0,
      });
      if (parsed.length === 0) continue;
      jobIdsToMark.push(j.id);
      for (const r of parsed) {
        plannedRows.push({
          id: crypto.randomUUID(),
          client_id: cl.id,
          client_name: cl.client_name || "",
          job_id: j.id,
          period_ym: r.periodYm,
          revenue_mode: r.revenueMode,
          revenue_amount: r.revenueAmount,
          milestone_pct: r.milestonePct || 0,
          milestone_label: r.milestoneLabel || "",
          direct_cost_mode: r.directCostMode || "follow_revenue",
          direct_cost_amount: r.directCostAmount || 0,
          locked_at: null,
          locked_by: "",
          notes: r.notes || "",
        });
      }
    }
    if (jobIdsToMark.length === 0) continue;

    const beforeCalc = runPureRelationalCalculation({ ...inputs, _dagState: null, _dagStateStale: true });
    const simInputs = {
      ...inputs,
      _dagState: null,
      _dagStateStale: true,
      jobRecognitionSchedules: [...(inputs.jobRecognitionSchedules || []), ...plannedRows],
      jobs: (inputs.jobs || []).map((j) =>
        jobIdsToMark.includes(j.id)
          ? { ...j, recognition_mode: "custom_schedule", direct_cost_phasing_mode: "follow_revenue" }
          : j
      ),
    };
    const afterCalc = runPureRelationalCalculation(simInputs);
    const cmp = compareCalcResults(beforeCalc, afterCalc);
    if (!cmp.ok) anyDriftFail = true;

    totalJobs += jobIdsToMark.length;
    totalScheduleRows += plannedRows.length;
    console.log(
      `  - ${cl.client_name}: splitJobs=${jobIdsToMark.length} scheduleRows=${plannedRows.length} | drift=maxAbsDiff=£${cmp.maxDiff.toFixed(2)}${cmp.worstMetric ? ` (${cmp.worstMetric})` : ""}`
    );

    if (apply) {
      if (!cmp.ok) {
        throw new Error(`Zero-drift guard FAILED for ${cl.client_name}: maxAbsDiff=£${cmp.maxDiff.toFixed(2)} (${cmp.worstMetric})`);
      }
      const { error: insErr } = await supabase
        .from("pulse_job_recognition_schedules")
        .upsert(plannedRows, { onConflict: "client_id,job_id,period_ym" });
      if (insErr) throw new Error(`Upsert schedules failed (${cl.client_name}): ${insErr.message}`);

      const { error: jobErr } = await supabase
        .from("pulse_jobs")
        .update({ recognition_mode: "custom_schedule", direct_cost_phasing_mode: "follow_revenue" })
        .eq("client_id", cl.id)
        .in("id", jobIdsToMark);
      if (jobErr) throw new Error(`Update pulse_jobs failed (${cl.client_name}): ${jobErr.message}`);

      await markClientRelationalInputsDirty(cl.id).catch(() => {});
      await recalculateClientPureRelational({ clientId: cl.id, clientName: cl.client_name, persist: true });
      console.log(`    -> APPLIED ${jobIdsToMark.length} job(s), ${plannedRows.length} schedule row(s).`);
    }
  }

  console.log(`\nSummary (${activeClients.length} active clients): splitJobs=${totalJobs} scheduleRows=${totalScheduleRows}`);
  if (anyDriftFail) {
    console.error("WARNING: Zero-drift simulation exceeded £0.01 on one or more clients.");
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Backfill CLI failed:", err);
  process.exit(1);
});
