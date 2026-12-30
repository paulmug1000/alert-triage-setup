/**
 * ============================================================================
 * PULSE PHASE 4 (0076) — UNIFIED RETAINER TIERS BACKFILL &
 *                        [VarRetainer] CONSOLIDATION CLI
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly ONLY after Migration 0076 SQL is executed in
 * Supabase and zero-drift simulation passes for every affected client.
 *
 * Part A: Links unlinked Fixed Retainers (e.g. Ayefour Design) to
 *         `pulse_retainer_series` and seeds 1 baseline
 *         `pulse_retainer_rate_tiers` row for every Fixed series lacking tiers.
 * Part B: Consolidates multi-row Confirmed `[VarRetainer]` clusters
 *         (e.g. Incredibble, The Anteroom) into 1 canonical parent `pulse_jobs`
 *         row + `pulse_retainer_periods` (`unifiedPeriodAnchor: true`),
 *         atomically re-pointing invoices, expenses, notes, commissions,
 *         CRM links/overrides, discrepancies, and direct-cost allocations.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/consolidate-variable-retainers.mjs --dry-run
 *   node scripts/consolidate-variable-retainers.mjs --dry-run --client "Incredibble"
 *   node scripts/consolidate-variable-retainers.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseVariableRetainerTag, isNoEndDateSentinel } from "../utils/helpers.js";
import { parseJobDateToYmdParts } from "../utils/jobRecognitionScheduleEngine.js";
import { ymCompare } from "../utils/retainerLifecycleEngine.js";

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

function normKey(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function compareCalcResults(before, after, { maxMonthIdxInclusive = null } = {}) {
  let maxDiff = 0;
  let worstMetric = "";

  const cmpVec = (label, a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b)) return;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (maxMonthIdxInclusive !== null && i > maxMonthIdxInclusive) continue;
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

function ymIndexInFy(fyStartYm, targetYm) {
  if (!/^\d{4}-\d{2}$/.test(fyStartYm) || !/^\d{4}-\d{2}$/.test(targetYm)) return null;
  const [sy, sm] = fyStartYm.split("-").map(Number);
  const [ty, tm] = targetYm.split("-").map(Number);
  return (ty * 12 + tm) - (sy * 12 + sm);
}

async function main() {
  loadEnvLocalIfNeeded();
  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { checkRetainerLifecycleSchemaStatus },
    {
      loadPureRelationalInputs,
      runPureRelationalCalculation,
      markClientRelationalInputsDirty,
      recalculateClientPureRelational,
    },
    { resolveSupabaseSheetContext },
    { repackClientBridgeLayoutMap },
    { pushSupabaseClientToSheet, verifyBridgedClientsParity },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/retainerLifecycleSchemaStatus.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/masterEngineService.js"),
    import("../services/phase8BridgeLayoutService.js"),
    import("../services/clientSheetBridgeService.js"),
  ]);

  const { apply, dryRun, clientFilter } = parseArgs(process.argv.slice(2));
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable.");
    process.exit(1);
  }

  const schemaStatus = await checkRetainerLifecycleSchemaStatus({ supabase, bypassCache: true });
  console.log(
    `[Phase 4 / 0076 Consolidation] mode=${dryRun ? "DRY-RUN" : "APPLY"} schemaReady=${schemaStatus.schemaReady} rateTiersTableReady=${schemaStatus.rateTiersTableReady} periodColsReady=${schemaStatus.periodColsReady}`
  );
  if (apply && !schemaStatus.schemaReady) {
    console.error(
      "ABORT: Migration 0076 schema is not live yet. Run supabase/migrations/0076_unified_retainer_lifecycle_and_tiers.sql in Supabase SQL Editor first."
    );
    process.exit(1);
  }

  const { data: clientsRaw, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const activeClients = (clientsRaw || []).filter((c) => {
    if (!c || INACTIVE_STATUSES.has(String(c.status || "").trim().toLowerCase())) return false;
    if (clientFilter) return String(c.client_name || "").toLowerCase() === clientFilter.toLowerCase();
    return true;
  });

  let totalLinkedSeries = 0;
  let totalSeededTiers = 0;
  let totalVarClusters = 0;
  let totalVarJobsMerged = 0;
  let anyDriftFail = false;

  for (const cl of activeClients) {
    const [inputs, existingTiersRes] = await Promise.all([
      loadPureRelationalInputs(supabase, cl.id),
      schemaStatus.rateTiersTableReady
        ? fetchAllPagedRows((from, to) =>
            supabase
              .from("pulse_retainer_rate_tiers")
              .select("id, retainer_series_id, effective_from_ym")
              .eq("client_id", cl.id)
              .order("retainer_series_id", { ascending: true })
              .range(from, to)
          )
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (existingTiersRes?.error) {
      throw new Error(`Failed loading pulse_retainer_rate_tiers for ${cl.client_name}: ${existingTiersRes.error.message || existingTiersRes.error}`);
    }

    const existingTiersBySeries = new Set((existingTiersRes?.data || []).map((t) => t.retainer_series_id));
    const jobs = inputs.jobs || [];
    const series = inputs.retainerSeries || [];
    const periods = inputs.retainerPeriods || [];
    const invoices = inputs.invoices || [];
    const expenses = inputs.expenses || [];
    const tki = inputs.tenantKeyInfo || {};

    // Part A1: Identify unlinked Fixed Retainer jobs missing retainer_series_id
    const unlinkedFixedJobs = jobs.filter(
      (j) =>
        j &&
        String(j.job_type || "").toLowerCase().includes("retainer") &&
        !j.retainer_series_id &&
        !parseVariableRetainerTag(j.uneven_split)
    );
    const newSeriesPayloads = [];
    const linkJobUpdates = [];
    for (const j of unlinkedFixedJobs) {
      const tabType = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
      const sKey = `fr::j${String(j.id).slice(0, 8)}::${normKey(j.customer_name)}::${normKey(j.job_name)}`;
      const sId = crypto.randomUUID();
      newSeriesPayloads.push({
        id: sId,
        client_id: cl.id,
        client_name: cl.client_name || "",
        tab_type: tabType,
        series_type: "fixed",
        series_key: sKey,
        customer_name: String(j.customer_name || "").trim(),
        series_name: String(j.job_name || "").trim(),
        project_code: String(j.project_code || "").trim(),
        lead_source: String(j.lead_source || "").trim(),
        product_line: String(j.product_line || "").trim(),
        vat_applicable: String(j.vat_applicable || "Yes").trim() || "Yes",
        base_revenue: ROUND2(Number(j.revenue) || 0),
        base_direct_costs: ROUND2(Number(j.direct_costs) || 0),
        billing_interval_months: 1,
        invoice_send_day: 28,
        start_date: String(j.start_date || "").trim(),
        end_date: String(j.end_date || "").trim(),
        no_end_date: Boolean(j.no_end_date || isNoEndDateSentinel(j.end_date)),
        metadata: { source: "phase4_backfill_unlinked_fixed" },
      });
      linkJobUpdates.push({ jobId: j.id, seriesId: sId });
    }

    // Part B: Group Confirmed [VarRetainer] clusters
    const varSeriesById = new Map(
      series.filter((s) => String(s.series_type || "").toLowerCase() === "variable").map((s) => [s.id, s])
    );
    const varClusters = new Map();
    for (const j of jobs) {
      if (String(j.tab_type || "confirmed").toLowerCase() !== "confirmed") continue;
      const vrMeta = parseVariableRetainerTag(j.uneven_split);
      const isVar = Boolean(vrMeta) || (j.retainer_series_id && varSeriesById.has(j.retainer_series_id));
      if (!isVar) continue;
      const cKey = j.retainer_series_id || `vr::${normKey(j.customer_name)}::${normKey(vrMeta?.seriesName || j.job_name)}`;
      if (!varClusters.has(cKey)) varClusters.set(cKey, []);
      varClusters.get(cKey).push(j);
    }

    const simSeriesById = new Map(series.map((s) => [s.id, { ...s }]));
    const simJobsById = new Map(jobs.map((j) => [j.id, { ...j }]));
    const simPeriods = periods.map((p) => ({ ...p }));
    const simInvoices = invoices.map((i) => ({ ...i }));
    const simExpenses = expenses.map((e) => ({ ...e }));

    const tierPayloadsToInsert = [];
    const periodLinkUpdates = [];
    const varConsolidationPlans = [];
    let maxVarPeriodYm = "";
    let hasOpenEndedVarCliff = false;

    for (const ns of newSeriesPayloads) {
      simSeriesById.set(ns.id, ns);
    }
    for (const upd of linkJobUpdates) {
      const sj = simJobsById.get(upd.jobId);
      if (sj) sj.retainer_series_id = upd.seriesId;
    }

    // Part B simulation + DB plan
    for (const [cKey, clusterJobs] of varClusters.entries()) {
      const sorted = [...clusterJobs].sort((a, b) => {
        const ya = parseJobDateToYmdParts(a.start_date)?.ym || "9999-99";
        const yb = parseJobDateToYmdParts(b.start_date)?.ym || "9999-99";
        return ymCompare(ya, yb) || (Number(a.sheet_row_num) || 0) - (Number(b.sheet_row_num) || 0);
      });
      if (sorted.length === 0) continue;
      const canonical = sorted[0];
      const mergedIds = sorted.slice(1).map((j) => j.id);
      const ser = (canonical.retainer_series_id && varSeriesById.get(canonical.retainer_series_id)) || null;
      const vrMeta = parseVariableRetainerTag(canonical.uneven_split);
      const seriesName = ser?.series_name || vrMeta?.seriesName || String(canonical.job_name || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
      const baseRev = ROUND2(Number(ser?.base_revenue ?? vrMeta?.baseRev ?? canonical.revenue) || 0);
      const baseDc = ROUND2(Number(ser?.base_direct_costs ?? vrMeta?.baseDC ?? canonical.direct_costs) || 0);
      const noEnd = Boolean(ser?.no_end_date ?? vrMeta?.noEndDate ?? isNoEndDateSentinel(vrMeta?.endDate || canonical.end_date));
      const lastJob = sorted[sorted.length - 1];
      const seriesId = ser?.id || crypto.randomUUID();
      const startYm = parseJobDateToYmdParts(sorted[0].start_date)?.ym || "";
      const lastYm = parseJobDateToYmdParts(lastJob.start_date)?.ym || "";
      if (lastYm && (!maxVarPeriodYm || ymCompare(lastYm, maxVarPeriodYm) > 0)) maxVarPeriodYm = lastYm;
      if (noEnd) hasOpenEndedVarCliff = true;

      const baseTierId = crypto.randomUUID();
      const tierPayload = {
        id: baseTierId,
        client_id: cl.id,
        client_name: cl.client_name || "",
        retainer_series_id: seriesId,
        effective_from_ym: startYm || "2026-01",
        effective_to_ym: null,
        monthly_revenue: baseRev,
        monthly_direct_costs: baseDc,
        billing_interval_months: 1,
        billing_timing: "upfront",
        invoice_send_day: Math.max(1, Math.min(31, Number(ser?.invoice_send_day ?? vrMeta?.sendDay ?? 28) || 28)),
        tier_status: "active",
        product_line: String(ser?.product_line || canonical.product_line || "").trim(),
        change_reason: "Consolidated from variable retainer",
        created_by: "phase4_consolidation_cli",
      };
      if (!existingTiersBySeries.has(seriesId)) {
        tierPayloadsToInsert.push(tierPayload);
        existingTiersBySeries.add(seriesId);
      }

      const newPeriodsForCluster = [];
      const invUpdatesForCluster = [];
      const expUpdatesForCluster = [];
      let nextOff = 1;
      for (let i = 0; i < sorted.length; i++) {
        const mj = sorted[i];
        const mYm = parseJobDateToYmdParts(mj.start_date)?.ym || "";
        const mInvs = invoices.filter((inv) => inv.job_id === mj.id);
        const mExps = expenses.filter((exp) => exp.job_id === mj.id);
        const revOv = Math.abs((Number(mj.revenue) || 0) - baseRev) > 0.005;
        const dcOv = Math.abs((Number(mj.direct_costs) || 0) - baseDc) > 0.005;
        const isOv = revOv || dcOv;
        const pId = crypto.randomUUID();
        const pRow = {
          id: pId,
          client_id: cl.id,
          client_name: cl.client_name || "",
          tab_type: "confirmed",
          retainer_series_id: seriesId,
          job_id: canonical.id,
          period_index: i,
          period_ym: mYm,
          customer_name: String(canonical.customer_name || "").trim(),
          job_name: seriesName,
          project_code: String(canonical.project_code || "").trim(),
          start_date: String(mj.start_date || "").trim(),
          end_date: String(mj.end_date || "").trim(),
          revenue: ROUND2(Number(mj.revenue) || 0),
          direct_costs: ROUND2(Number(mj.direct_costs) || 0),
          vat_applicable: String(mj.vat_applicable || canonical.vat_applicable || "Yes").trim() || "Yes",
          job_type: "Retainer",
          product_line: String(mj.product_line || canonical.product_line || "").trim(),
          likelihood_pct: null,
          rate_tier_id: baseTierId,
          period_status: "active",
          is_manual_override: isOv,
          billing_group_key: "",
          field_formulas: {},
          field_notes: {},
          metadata: {
            sourceRowOffset: nextOff,
            childCols: {
              "0": String(canonical.customer_name || "").trim(),
              "1": seriesName,
              "34": String(mj.vat_applicable || canonical.vat_applicable || "Yes").trim() || "Yes",
            },
            unifiedPeriodAnchor: true,
            ...(revOv ? { revenueOverridden: true } : {}),
            ...(dcOv ? { directCostOverridden: true } : {}),
          },
        };
        newPeriodsForCluster.push(pRow);
        simPeriods.push(pRow);

        const rowSpan = Math.max(1, Math.ceil(Math.max(mInvs.length, mExps.length) / 3));
        mInvs.forEach((inv, idx) => {
          const ro = nextOff + Math.floor(idx / 3);
          const si = idx % 3;
          invUpdatesForCluster.push({ id: inv.id, job_id: canonical.id, retainer_period_id: pId, row_offset: ro, slot_index: si });
          const simI = simInvoices.find((x) => x.id === inv.id);
          if (simI) Object.assign(simI, { job_id: canonical.id, retainer_period_id: pId, row_offset: ro, slot_index: si });
        });
        mExps.forEach((exp, idx) => {
          const ro = nextOff + Math.floor(idx / 3);
          const si = idx % 3;
          expUpdatesForCluster.push({ id: exp.id, job_id: canonical.id, retainer_period_id: pId, row_offset: ro, slot_index: si });
          const simE = simExpenses.find((x) => x.id === exp.id);
          if (simE) Object.assign(simE, { job_id: canonical.id, retainer_period_id: pId, row_offset: ro, slot_index: si });
        });
        nextOff += rowSpan;
      }

      const nextScalars = { ...(canonical.raw_scalars && typeof canonical.raw_scalars === "object" ? canonical.raw_scalars : {}) };
      nextScalars["1"] = seriesName;
      nextScalars["30"] = "";
      nextScalars["32"] = baseRev;
      nextScalars["33"] = baseDc;
      nextScalars["37"] = String(sorted[0].start_date || "");
      nextScalars["38"] = noEnd ? "31-Dec-2050" : String(lastJob.end_date || "");
      const nextFormulas = { ...(canonical.custom_formulas && typeof canonical.custom_formulas === "object" ? canonical.custom_formulas : {}) };
      delete nextFormulas["0:37"];
      delete nextFormulas["0:38"];

      const canonicalPatch = {
        job_name: seriesName,
        uneven_split: "",
        revenue: baseRev,
        direct_costs: baseDc,
        start_date: String(sorted[0].start_date || ""),
        end_date: noEnd ? "31-Dec-2050" : String(lastJob.end_date || ""),
        no_end_date: noEnd,
        retainer_series_id: seriesId,
        sheet_child_row_count: nextOff - 1,
        raw_scalars: nextScalars,
        custom_formulas: nextFormulas,
      };
      Object.assign(simJobsById.get(canonical.id), canonicalPatch);
      for (const mId of mergedIds) simJobsById.delete(mId);
      const simSer = simSeriesById.get(seriesId);
      let newSeriesRow = null;
      if (simSer) {
        simSer.series_type = "fixed";
        simSer.metadata = { ...(simSer.metadata || {}), source: "phase4_consolidated_variable_retainer" };
      } else {
        newSeriesRow = {
          id: seriesId,
          client_id: cl.id,
          client_name: cl.client_name || "",
          tab_type: "confirmed",
          series_type: "fixed",
          series_key: `vr::${normKey(canonical.customer_name)}::${normKey(seriesName)}`,
          customer_name: String(canonical.customer_name || "").trim(),
          series_name: seriesName,
          project_code: String(canonical.project_code || "").trim(),
          lead_source: String(canonical.lead_source || "").trim(),
          product_line: String(canonical.product_line || "").trim(),
          vat_applicable: String(canonical.vat_applicable || "Yes").trim() || "Yes",
          base_revenue: baseRev,
          base_direct_costs: baseDc,
          billing_interval_months: 1,
          invoice_send_day: Math.max(1, Math.min(31, Number(vrMeta?.sendDay ?? 28) || 28)),
          start_date: String(sorted[0].start_date || "").trim(),
          end_date: noEnd ? "31-Dec-2050" : String(lastJob.end_date || "").trim(),
          no_end_date: noEnd,
          metadata: { source: "phase4_consolidated_variable_retainer" },
        };
        simSeriesById.set(seriesId, newSeriesRow);
      }

      varConsolidationPlans.push({
        cKey,
        seriesId,
        needsSeriesInsert: !ser,
        newSeriesRow,
        seriesName,
        customerName: canonical.customer_name,
        canonicalJobId: canonical.id,
        mergedJobIds: mergedIds,
        canonicalPatch,
        tierPayload,
        periods: newPeriodsForCluster,
        invUpdates: invUpdatesForCluster,
        expUpdates: expUpdatesForCluster,
        noEnd,
        lastYm,
      });
    }

    // Part A2: Seed baseline rate tier for every Fixed series lacking tiers
    for (const s of simSeriesById.values()) {
      if (String(s.series_type || "").toLowerCase() !== "fixed") continue;
      if (existingTiersBySeries.has(s.id)) continue;
      const sPeriods = simPeriods.filter((p) => p.retainer_series_id === s.id || jobs.some((j) => j.id === p.job_id && j.retainer_series_id === s.id));
      const earliestPeriodYm = sPeriods
        .map((p) => String(p.period_ym || "").trim())
        .filter((ym) => /^\d{4}-\d{2}$/.test(ym))
        .sort()[0] || "";
      const startDateYm = parseJobDateToYmdParts(s.start_date)?.ym || "";
      const fromYm =
        earliestPeriodYm && startDateYm
          ? (earliestPeriodYm < startDateYm ? earliestPeriodYm : startDateYm)
          : (startDateYm || earliestPeriodYm || "2026-01");
      const tId = crypto.randomUUID();
      tierPayloadsToInsert.push({
        id: tId,
        client_id: cl.id,
        client_name: cl.client_name || "",
        retainer_series_id: s.id,
        effective_from_ym: fromYm,
        effective_to_ym: null,
        monthly_revenue: ROUND2(Number(s.base_revenue) || 0),
        monthly_direct_costs: ROUND2(Number(s.base_direct_costs) || 0),
        billing_interval_months: [1, 2, 3, 6, 12].includes(Number(s.billing_interval_months))
          ? Number(s.billing_interval_months)
          : 1,
        billing_timing: "upfront",
        invoice_send_day: Math.max(1, Math.min(31, Number(s.invoice_send_day) || 28)),
        tier_status: "active",
        product_line: String(s.product_line || "").trim(),
        change_reason: "Baseline contract terms",
        created_by: "phase4_backfill_cli",
      });
      existingTiersBySeries.add(s.id);
      for (const sp of sPeriods) {
        if (!sp.rate_tier_id && sp.id) {
          periodLinkUpdates.push({
            id: sp.id,
            rate_tier_id: tId,
            is_manual_override: Boolean(sp.metadata?.revenueOverridden || sp.metadata?.directCostOverridden),
          });
        }
      }
    }

    if (
      newSeriesPayloads.length === 0 &&
      tierPayloadsToInsert.length === 0 &&
      varConsolidationPlans.length === 0 &&
      periodLinkUpdates.length === 0
    ) {
      continue;
    }

    const beforeCalc = runPureRelationalCalculation({ ...inputs, _dagState: null, _dagStateStale: true });
    const afterCalc = runPureRelationalCalculation({
      ...inputs,
      _dagState: null,
      _dagStateStale: true,
      jobs: [...simJobsById.values()],
      retainerSeries: [...simSeriesById.values()],
      retainerPeriods: simPeriods,
      retainerRateTiers: [...(inputs.retainerRateTiers || []), ...tierPayloadsToInsert],
      invoices: simInvoices,
      expenses: simExpenses,
    });

    let maxMonthIdxInclusive = null;
    if (hasOpenEndedVarCliff && maxVarPeriodYm) {
      const fyStartYm = parseJobDateToYmdParts(tki?.fy_start_date)?.ym || "";
      const idx = ymIndexInFy(fyStartYm, maxVarPeriodYm);
      if (idx !== null && idx >= 0 && idx < 35) {
        maxMonthIdxInclusive = idx;
      }
    }
    const cmp = compareCalcResults(beforeCalc, afterCalc, { maxMonthIdxInclusive });
    if (!cmp.ok) anyDriftFail = true;

    totalLinkedSeries += newSeriesPayloads.length;
    totalSeededTiers += tierPayloadsToInsert.length;
    totalVarClusters += varConsolidationPlans.length;
    totalVarJobsMerged += varConsolidationPlans.reduce((s, p) => s + p.mergedJobIds.length, 0);

    console.log(
      `  - ${cl.client_name}: linkFixed=${newSeriesPayloads.length} seedTiers=${tierPayloadsToInsert.length} periodLinks=${periodLinkUpdates.length} varClusters=${varConsolidationPlans.length} varMerged=${varConsolidationPlans.reduce((s, p) => s + p.mergedJobIds.length, 0)} | drift=maxAbsDiff=£${cmp.maxDiff.toFixed(2)}${maxMonthIdxInclusive !== null ? ` (checked months 0..${maxMonthIdxInclusive}; openEndedHorizonExtendedFrom=${maxVarPeriodYm})` : ""}${cmp.worstMetric ? ` [${cmp.worstMetric}]` : ""}`
    );

    if (apply) {
      if (!cmp.ok) {
        throw new Error(`Zero-drift guard FAILED for ${cl.client_name}: maxAbsDiff=£${cmp.maxDiff.toFixed(2)} (${cmp.worstMetric})`);
      }
      if (newSeriesPayloads.length > 0) {
        const { error: sErr } = await supabase.from("pulse_retainer_series").upsert(newSeriesPayloads, { onConflict: "id" });
        if (sErr) throw new Error(`Upsert unlinked fixed series failed (${cl.client_name}): ${sErr.message}`);
        for (const u of linkJobUpdates) {
          const { error: jErr } = await supabase.from("pulse_jobs").update({ retainer_series_id: u.seriesId }).eq("client_id", cl.id).eq("id", u.jobId);
          if (jErr) throw new Error(`Link fixed job series failed (${u.jobId}): ${jErr.message}`);
        }
      }
      for (const plan of varConsolidationPlans) {
        if (plan.needsSeriesInsert && plan.newSeriesRow) {
          const { error: nsErr } = await supabase
            .from("pulse_retainer_series")
            .upsert(plan.newSeriesRow, { onConflict: "id" });
          if (nsErr) throw new Error(`Insert consolidated var series failed (${plan.seriesName}): ${nsErr.message}`);
        }
      }
      for (let i = 0; i < tierPayloadsToInsert.length; i += 200) {
        const { error: tErr } = await supabase
          .from("pulse_retainer_rate_tiers")
          .upsert(tierPayloadsToInsert.slice(i, i + 200), { onConflict: "client_id,retainer_series_id,effective_from_ym" });
        if (tErr) throw new Error(`Upsert rate tiers failed (${cl.client_name}): ${tErr.message}`);
      }
      for (const u of periodLinkUpdates) {
        const { error: pErr } = await supabase
          .from("pulse_retainer_periods")
          .update({ rate_tier_id: u.rate_tier_id, is_manual_override: u.is_manual_override })
          .eq("client_id", cl.id)
          .eq("id", u.id);
        if (pErr) throw new Error(`Link period tier failed (${u.id}): ${pErr.message}`);
      }
      for (const plan of varConsolidationPlans) {
        const { error: vsErr } = await supabase
          .from("pulse_retainer_series")
          .update({ series_type: "fixed", metadata: { source: "phase4_consolidated_variable_retainer" } })
          .eq("client_id", cl.id)
          .eq("id", plan.seriesId);
        if (vsErr) throw new Error(`Update consolidated var series failed (${plan.seriesName}): ${vsErr.message}`);
        const { error: cjErr } = await supabase
          .from("pulse_jobs")
          .update(plan.canonicalPatch)
          .eq("client_id", cl.id)
          .eq("id", plan.canonicalJobId);
        if (cjErr) throw new Error(`Update canonical var job failed (${plan.canonicalJobId}): ${cjErr.message}`);

        const { error: cpErr } = await supabase
          .from("pulse_retainer_periods")
          .upsert(plan.periods, { onConflict: "job_id,period_index" });
        if (cpErr) throw new Error(`Insert consolidated periods failed (${plan.seriesName}): ${cpErr.message}`);

        for (const iu of plan.invUpdates) {
          const { error: iuErr } = await supabase
            .from("pulse_job_invoices")
            .update({ job_id: iu.job_id, retainer_period_id: iu.retainer_period_id, row_offset: iu.row_offset, slot_index: iu.slot_index })
            .eq("client_id", cl.id)
            .eq("id", iu.id);
          if (iuErr) throw new Error(`Re-link consolidated invoice failed (${iu.id}): ${iuErr.message}`);
        }
        for (const eu of plan.expUpdates) {
          const { error: euErr } = await supabase
            .from("pulse_job_expenses")
            .update({ job_id: eu.job_id, retainer_period_id: eu.retainer_period_id, row_offset: eu.row_offset, slot_index: eu.slot_index })
            .eq("client_id", cl.id)
            .eq("id", eu.id);
          if (euErr) throw new Error(`Re-link consolidated expense failed (${eu.id}): ${euErr.message}`);
        }
        if (plan.mergedJobIds.length > 0) {
          for (const [tbl, fk] of [
            ["pulse_notes", "job_id"],
            ["pulse_job_commissions", "job_id"],
            ["crm_deals_raw", "matched_job_id"],
            ["pulse_crm_overrides", "job_id"],
            ["pulse_discrepancies", "job_id"],
            ["pulse_alerts", "job_id"],
            ["pulse_alerts", "secondary_job_id"],
            ["pulse_job_recognition_schedules", "job_id"],
          ]) {
            const { error: fkErr } = await supabase
              .from(tbl)
              .update({ [fk]: plan.canonicalJobId })
              .eq("client_id", cl.id)
              .in(fk, plan.mergedJobIds);
            if (fkErr && fkErr.code !== "42P01") {
              throw new Error(`Re-link FK ${tbl}.${fk} failed (${plan.seriesName}): ${fkErr.message}`);
            }
          }
          const { error: lmErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .delete()
            .eq("client_id", cl.id)
            .in("entity_id", plan.mergedJobIds);
          if (lmErr && lmErr.code !== "42P01") {
            throw new Error(`Delete merged layout_map entries failed (${plan.seriesName}): ${lmErr.message}`);
          }
          const { error: delErr } = await supabase.from("pulse_jobs").delete().eq("client_id", cl.id).in("id", plan.mergedJobIds);
          if (delErr) throw new Error(`Delete merged sibling var jobs failed (${plan.seriesName}): ${delErr.message}`);
        }
      }

      if (varConsolidationPlans.length > 0) {
        const mergedConfirmedCount = varConsolidationPlans.reduce((sum, p) => sum + (p.mergedJobIds?.length || 0), 0);
        if (mergedConfirmedCount > 0) {
          const { data: pmRow } = await supabase
            .from("system_config")
            .select("value")
            .eq("key", "client_parity_monitor_state")
            .maybeSingle();
          const pmVal = pmRow?.value && typeof pmRow.value === "object" ? pmRow.value : null;
          const prevBase = pmVal?.baselines?.[cl.client_name];
          if (pmVal && prevBase && typeof prevBase === "object" && prevBase.confirmedJobsCount !== undefined) {
            const nextPmVal = {
              ...pmVal,
              baselines: {
                ...(pmVal.baselines || {}),
                [cl.client_name]: {
                  ...prevBase,
                  confirmedJobsCount: Math.max(0, (Number(prevBase.confirmedJobsCount) || 0) - mergedConfirmedCount),
                },
              },
            };
            const { error: pmUpsertErr } = await supabase
              .from("system_config")
              .upsert({ key: "client_parity_monitor_state", value: nextPmVal }, { onConflict: "key" });
            if (pmUpsertErr) {
              throw new Error(`Failed updating client_parity_monitor_state for ${cl.client_name}: ${pmUpsertErr.message}`);
            }
            console.log(`    -> Adjusted parity monitor confirmedJobsCount baseline for ${cl.client_name} by -${mergedConfirmedCount}.`);
          }
        }
        const sbCtx = await resolveSupabaseSheetContext({ clientId: cl.id, clientName: cl.client_name });
        if (sbCtx) {
          await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true }).catch(() => {});
        }
      }
      await markClientRelationalInputsDirty(cl.id).catch(() => {});
      await recalculateClientPureRelational({ clientId: cl.id, clientName: cl.client_name, persist: true });
      if (varConsolidationPlans.length > 0 && String(cl.metadata?.sheet_bridge_mode || "").toLowerCase() === "live") {
        await pushSupabaseClientToSheet(cl.client_name, {
          tabNames: ["Confirmed"],
          waitForLockMs: 30000,
        });
        const parity = await verifyBridgedClientsParity({ clientName: cl.client_name });
        console.log(
          `    -> Pushed Confirmed tab to live Google Sheet for ${cl.client_name} (matched=${parity.matchedClientsCount}/${parity.clientsChecked}, mismatches=${parity.mismatchClientsCount}, errors=${parity.errorClientsCount}).`
        );
      }
      console.log(`    -> APPLIED for ${cl.client_name}.`);
    }
  }

  console.log(
    `\nSummary (${activeClients.length} active clients): linkFixed=${totalLinkedSeries} seedTiers=${totalSeededTiers} varClusters=${totalVarClusters} varMerged=${totalVarJobsMerged}`
  );
  if (anyDriftFail) {
    console.error("WARNING: Zero-drift simulation exceeded £0.01 on one or more clients.");
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Phase 4 consolidation CLI failed:", err);
  process.exit(1);
});
