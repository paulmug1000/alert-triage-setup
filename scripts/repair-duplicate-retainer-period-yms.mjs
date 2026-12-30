/**
 * ============================================================================
 * REPAIR DUPLICATE RETAINER `period_ym` CLI
 * (`scripts/repair-duplicate-retainer-period-yms.mjs`)
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly to update duplicate `pulse_retainer_periods.period_ym`
 * rows (and any baseline `pulse_retainer_rate_tiers.effective_from_ym` that
 * inherited a shifted month) using the contract-anchored schedule produced by
 * `extractFixedRetainerPeriodsForJob`.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/repair-duplicate-retainer-period-yms.mjs --dry-run
 *   node scripts/repair-duplicate-retainer-period-yms.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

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
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!process.env[k]) process.env[k] = v;
    }
    break;
  }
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

function parseYmFromDateText(val) {
  if (!val) return "";
  const s = String(val).trim();
  const iso = /^(\d{4})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const m = /^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/.exec(s);
  if (m) {
    const moIdx = months.indexOf(m[2].slice(0, 3).toLowerCase());
    let yr = parseInt(m[3], 10);
    if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
    if (moIdx >= 0) return `${yr}-${String(moIdx + 1).padStart(2, "0")}`;
  }
  return "";
}

async function main() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");
  const mode = apply ? "APPLY" : "DRY-RUN";

  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { extractFixedRetainerPeriodsForJob },
    { loadPureRelationalInputs, runPureRelationalCalculation, markClientRelationalInputsDirty },
    { recalculateClientPureRelational },
    { invalidatePmaClientCache },
    { pushSupabaseClientToSheet },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/phase8BridgeLayoutService.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/calcEngine/pureRelationalRecalcRunner.js"),
    import("../services/cacheService.js"),
    import("../services/clientSheetBridgeSyncAndParityService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable.");
    process.exit(1);
  }

  console.log(`\n[Repair Duplicate Retainer period_ym] mode=${mode}`);

  const { data: allPeriods, error: pErr } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_retainer_periods")
      .select("id, client_id, client_name, tab_type, job_id, retainer_series_id, period_index, period_ym, start_date, end_date, revenue, direct_costs, vat_applicable, job_type, product_line, rate_tier_id, period_status, is_manual_override, billing_group_key, metadata")
      .order("id", { ascending: true })
  );
  if (pErr) throw new Error(`Failed loading pulse_retainer_periods: ${pErr.message}`);

  const byJobId = new Map();
  for (const p of allPeriods || []) {
    if (!p?.job_id) continue;
    if (!byJobId.has(p.job_id)) byJobId.set(p.job_id, []);
    byJobId.get(p.job_id).push(p);
  }

  const duplicateJobIds = [];
  for (const [jobId, list] of byJobId.entries()) {
    const counts = new Map();
    for (const p of list) {
      const ym = String(p?.period_ym || "").trim();
      if (!ym) continue;
      counts.set(ym, (counts.get(ym) || 0) + 1);
    }
    const dups = [...counts.entries()].filter(([, c]) => c > 1);
    if (dups.length > 0) {
      duplicateJobIds.push({ jobId, dups });
    }
  }

  if (duplicateJobIds.length === 0) {
    console.log("  0 duplicate (job_id, period_ym) retainer jobs found.");
    process.exit(0);
  }

  const targetJobIds = duplicateJobIds.map((d) => d.jobId);
  const [jobsRes, invsRes, expsRes, clientsRes] = await Promise.all([
    supabase
      .from("pulse_jobs")
      .select("id, client_id, client_name, tab_type, retainer_series_id, customer_name, job_name, job_type, uneven_split, start_date, end_date, no_end_date, revenue, direct_costs, sheet_row_num, sheet_child_row_count")
      .in("id", targetJobIds),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, retainer_period_id, row_offset, slot_index, slot_order, amount, of_which_recharged, invoice_ref, send_date, status")
        .in("job_id", targetJobIds)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, job_id, retainer_period_id, row_offset, slot_index, slot_order, amount")
        .in("job_id", targetJobIds)
        .order("id", { ascending: true })
    ),
    supabase
      .from("clients")
      .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata"),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading pulse_jobs: ${jobsRes.error.message}`);
  if (invsRes.error) throw new Error(`Failed loading pulse_job_invoices: ${invsRes.error.message}`);
  if (expsRes.error) throw new Error(`Failed loading pulse_job_expenses: ${expsRes.error.message}`);
  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);

  const seriesIds = [...new Set((jobsRes.data || []).map((j) => j.retainer_series_id).filter(Boolean))];
  const [seriesRes, tiersRes] = seriesIds.length > 0
    ? await Promise.all([
        supabase
          .from("pulse_retainer_series")
          .select("id, client_id, series_type, start_date, end_date, no_end_date, billing_interval_months, base_revenue")
          .in("id", seriesIds),
        fetchAllPagedRows(() =>
          supabase
            .from("pulse_retainer_rate_tiers")
            .select("id, client_id, retainer_series_id, effective_from_ym, effective_to_ym")
            .in("retainer_series_id", seriesIds)
            .order("id", { ascending: true })
        ),
      ])
    : [{ data: [] }, { data: [] }];

  if (seriesRes.error) throw new Error(`Failed loading pulse_retainer_series: ${seriesRes.error.message}`);
  if (tiersRes.error) throw new Error(`Failed loading pulse_retainer_rate_tiers: ${tiersRes.error.message}`);

  const clientById = new Map((clientsRes.data || []).map((c) => [c.id, c]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
  const invsByJob = new Map();
  for (const i of invsRes.data || []) {
    if (!invsByJob.has(i.job_id)) invsByJob.set(i.job_id, []);
    invsByJob.get(i.job_id).push(i);
  }
  const expsByJob = new Map();
  for (const e of expsRes.data || []) {
    if (!expsByJob.has(e.job_id)) expsByJob.set(e.job_id, []);
    expsByJob.get(e.job_id).push(e);
  }

  const periodUpdates = [];
  const tierUpdates = [];
  const updatesByClientId = new Map();

  for (const job of jobsRes.data || []) {
    const existingPeriods = (byJobId.get(job.id) || []).sort((a, b) => Number(a.period_index) - Number(b.period_index));
    const extracted = extractFixedRetainerPeriodsForJob({
      job,
      seriesById,
      invoicesForJob: invsByJob.get(job.id) || [],
      expensesForJob: expsByJob.get(job.id) || [],
      existingPeriods,
    });
    const desiredByIdx = new Map((extracted.periods || []).map((p) => [Number(p.period_index), p]));
    const jobChanges = [];
    for (const ep of existingPeriods) {
      const target = desiredByIdx.get(Number(ep.period_index));
      const newYm = String(target?.period_ym || "").trim();
      if (newYm && newYm !== ep.period_ym) {
        const upd = {
          id: ep.id,
          client_id: job.client_id,
          job_id: job.id,
          period_index: ep.period_index,
          oldYm: ep.period_ym,
          newYm,
        };
        periodUpdates.push(upd);
        jobChanges.push(upd);
        if (!updatesByClientId.has(job.client_id)) updatesByClientId.set(job.client_id, { periodUpdates: [], tierUpdates: [] });
        updatesByClientId.get(job.client_id).periodUpdates.push(upd);
      }
    }

    // Check unique invariant on resulting schedule
    const finalYms = existingPeriods.map((ep) => desiredByIdx.get(Number(ep.period_index))?.period_ym || ep.period_ym).filter(Boolean);
    if (new Set(finalYms).size !== finalYms.length) {
      throw new Error(`Computed repair still contains duplicate period_ym for ${job.client_name} | ${job.customer_name} | ${job.job_name}: ${JSON.stringify(finalYms)}`);
    }

    console.log(`\n  ${job.client_name} | ${job.customer_name} | ${job.job_name} (job=${job.id})`);
    for (const c of jobChanges) {
      console.log(`    idx=${c.period_index} id=${c.id}: ${c.oldYm} -> ${c.newYm}`);
    }

    const earliestCanonicalYm = [...finalYms].sort()[0] || "";
    const startDateYm = parseYmFromDateText(job.start_date) || parseYmFromDateText(seriesById.get(job.retainer_series_id)?.start_date) || "";
    const anchorTierYm =
      earliestCanonicalYm && startDateYm
        ? (earliestCanonicalYm < startDateYm ? earliestCanonicalYm : startDateYm)
        : (startDateYm || earliestCanonicalYm);
    const jobTiers = (tiersRes.data || []).filter((t) => t.retainer_series_id === job.retainer_series_id);
    if (jobTiers.length === 1 && anchorTierYm && jobTiers[0].effective_from_ym > anchorTierYm) {
      const tu = {
        id: jobTiers[0].id,
        client_id: job.client_id,
        retainer_series_id: job.retainer_series_id,
        oldFrom: jobTiers[0].effective_from_ym,
        newFrom: anchorTierYm,
      };
      tierUpdates.push(tu);
      if (!updatesByClientId.has(job.client_id)) updatesByClientId.set(job.client_id, { periodUpdates: [], tierUpdates: [] });
      updatesByClientId.get(job.client_id).tierUpdates.push(tu);
      console.log(`    tier id=${tu.id}: effective_from_ym ${tu.oldFrom} -> ${tu.newFrom}`);
    }
  }

  // Zero-drift verification for live clients
  for (const [clientId, bundle] of updatesByClientId.entries()) {
    const client = clientById.get(clientId);
    if (!client || String(client.status || "").toLowerCase() !== "live") continue;
    const inputs = await loadPureRelationalInputs(supabase, clientId);
    const before = runPureRelationalCalculation({ ...inputs, _dagState: null, _dagStateStale: true });
    const pPatchMap = new Map(bundle.periodUpdates.map((u) => [u.id, u.newYm]));
    const tPatchMap = new Map(bundle.tierUpdates.map((u) => [u.id, u.newFrom]));
    const after = runPureRelationalCalculation({
      ...inputs,
      retainerPeriods: (inputs.retainerPeriods || []).map((p) => (pPatchMap.has(p.id) ? { ...p, period_ym: pPatchMap.get(p.id) } : p)),
      retainerRateTiers: (inputs.retainerRateTiers || []).map((t) => (tPatchMap.has(t.id) ? { ...t, effective_from_ym: tPatchMap.get(t.id) } : t)),
      _dagState: null,
      _dagStateStale: true,
    });
    const cmp = compareCalcResults(before, after);
    console.log(`\n  Zero-drift check (${client.client_name}): maxDiff=£${cmp.maxDiff.toFixed(2)} ok=${cmp.ok}${cmp.worstMetric ? ` [${cmp.worstMetric}]` : ""}`);
    if (!cmp.ok) {
      throw new Error(`Zero-drift check FAILED for live client ${client.client_name}: ${cmp.worstMetric}`);
    }
  }

  console.log(`\n  Summary: ${duplicateJobIds.length} retainer job(s), ${periodUpdates.length} period update(s), ${tierUpdates.length} tier update(s).`);

  if (!apply) {
    console.log("  DRY-RUN complete — no DB writes made. Pass --apply to commit.\n");
    process.exit(0);
  }

  for (const u of periodUpdates) {
    const { error } = await supabase
      .from("pulse_retainer_periods")
      .update({ period_ym: u.newYm })
      .eq("id", u.id)
      .eq("client_id", u.client_id)
      .eq("period_ym", u.oldYm);
    if (error) throw new Error(`Failed updating period ${u.id}: ${error.message}`);
  }
  for (const u of tierUpdates) {
    const { error } = await supabase
      .from("pulse_retainer_rate_tiers")
      .update({ effective_from_ym: u.newFrom })
      .eq("id", u.id)
      .eq("client_id", u.client_id)
      .eq("effective_from_ym", u.oldFrom);
    if (error) throw new Error(`Failed updating tier ${u.id}: ${error.message}`);
  }

  for (const clientId of updatesByClientId.keys()) {
    const client = clientById.get(clientId);
    if (!client) continue;
    await markClientRelationalInputsDirty(clientId);
    await recalculateClientPureRelational({
      clientId,
      clientName: client.client_name,
      persist: true,
    });
    if (String(client.status || "").toLowerCase() === "live") {
      await invalidatePmaClientCache(
        client.client_sheet_id || client.id,
        client.master_sheet_id || null,
        ["jobs", "retainers", "views"]
      ).catch(() => {});
    }
    if (String(client.metadata?.sheet_bridge_mode || "").toLowerCase() === "live" && client.client_sheet_id) {
      await pushSupabaseClientToSheet(client.client_name);
    }
  }

  console.log("  APPLY complete — caches invalidated.\n");
  process.exit(0);
}

main().catch((err) => {
  console.error("ERROR:", err?.message || err);
  process.exit(1);
});
