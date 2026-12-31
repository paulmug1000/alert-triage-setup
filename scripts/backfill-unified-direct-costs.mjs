/**
 * ============================================================================
 * PULSE CLI — BACKFILL UNIFIED DUAL DIRECT COSTS (WAVE 10 / MIGRATION 0096)
 * ============================================================================
 * Migrates active tenants from legacy `direct_costs_mode` / `job_costing_style`
 * to unified `use_direct_contractor_costs`, `use_direct_passthrough_costs`,
 * and high-precision `job_costing_pct` (`NUMERIC(12,8)`).
 *
 * Strictly defaults to `--dry-run` (0 Supabase writes, 0 Google Sheet writes).
 * Pass `--apply` only after Migration 0096 is applied in Supabase AND
 * approved by the user (`APPTEST` first per `AGENTS.md` Rule 8!).
 *
 * Approved 13-client matrix:
 *   - Beyond the Blueprint: Yes / Yes, job_costing_pct = 2000/2750 (0.72727273)
 *   - Ayefour Design: No / Yes, 0% (jobs & CRM -> pass-through)
 *   - Orinoco Communications (Option A): Yes / No, 0%, jobs & Capsule CRM ->
 *     contractor, clear "327 - Project Location Hire" from passthrough_categories,
 *     keep "Project Location Hire" in accounting_category_mappings.otherCostOfSale
 *   - Advance Online, Get Better, Measurable Marketing Consultancy: No / No, 0%
 *   - All other active clients with DC jobs: Yes / No, 0%
 *
 * Usage:
 *   node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs --all
 *   node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs --client "APPTEST" --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { classifyExpenseCostCategoryFromCoa } from "../utils/directCostCategoryHelper.js";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  for (const fp of [path.join(process.cwd(), ".env.local"), path.join(process.cwd(), "pulse-management-system", ".env.local")]) {
    if (!fs.existsSync(fp)) continue;
    for (const line of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[k]) process.env[k] = v;
    }
    break;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, all: false, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--all") opts.all = true;
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

const ZERO_DC_NO_NO_CLIENTS = new Set([
  "advance online",
  "get better",
  "measurable marketing consultancy",
]);

function planClientMigration(tki, jobs, exps, accDcById) {
  const nameLower = String(tki.client_name || "").trim().toLowerCase();
  const isLegacyJc = String(tki.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const isIncome = String(tki.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isLegacyPt = isIncome || String(tki.direct_costs_mode || "Contractors").trim().toLowerCase() === "pass-through";
  const dcJobs = jobs.filter((j) => Math.abs(Number(j.direct_costs) || 0) > 0.005 || Math.abs(Number(j.jc_contractor_costs) || 0) > 0.005 || Math.abs(Number(j.jc_external_costs) || 0) > 0.005);

  let useContr = "Yes";
  let usePt = "No";
  let jcPct = 0;
  let defaultJobBucket = "contractor";
  let note = "";

  if (isLegacyJc) {
    useContr = "Yes";
    usePt = "Yes";
    const std = Number(tki.standard_charge_out_rate || 0);
    const con = Number(tki.contractor_day_rate || 0);
    jcPct = std > 0 && con > 0 ? Math.round((con / std) * 1e8) / 1e8 : 0;
    note = `JobCosting -> dual Yes/Yes, pct=${con}/${std}`;
  } else if (nameLower === "orinoco communications") {
    useContr = "Yes";
    usePt = "No";
    jcPct = 0;
    defaultJobBucket = "contractor";
    note = "Option A: Yes/No, clear 327 from passthrough_categories, keep in otherCostOfSale, CRM -> directContractorCosts";
  } else if (isLegacyPt) {
    useContr = "No";
    usePt = "Yes";
    jcPct = 0;
    defaultJobBucket = "passthrough";
    note = "Pass-through -> No/Yes, jobs & CRM -> pass-through";
  } else if (ZERO_DC_NO_NO_CLIENTS.has(nameLower) || (dcJobs.length === 0 && (tki.passthrough_categories || []).length === 0)) {
    useContr = "No";
    usePt = "No";
    jcPct = 0;
    note = "0 DC jobs -> No/No (monthly Outgoings contractor_categories untouched)";
  } else {
    useContr = "Yes";
    usePt = "No";
    jcPct = 0;
    defaultJobBucket = "contractor";
    note = "Contractors -> Yes/No, 0%";
  }

  // Orinoco CoA cleanup
  let nextPtCats = Array.isArray(tki.passthrough_categories) ? [...tki.passthrough_categories] : [];
  let nextAccMappings = tki.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? JSON.parse(JSON.stringify(tki.accounting_category_mappings))
    : {};
  if (nameLower === "orinoco communications") {
    nextPtCats = nextPtCats.filter((c) => !/327\s*-\s*project location hire/i.test(String(c)));
    const otherCos = Array.isArray(nextAccMappings.otherCostOfSale) ? [...nextAccMappings.otherCostOfSale] : [];
    if (!otherCos.some((c) => /project location hire/i.test(String(c)))) {
      otherCos.push("Project Location Hire");
    }
    nextAccMappings.otherCostOfSale = otherCos;
  }

  // CRM mapping migration
  const rawCrm = tki.crm_field_mappings && typeof tki.crm_field_mappings === "object" ? { ...tki.crm_field_mappings } : {};
  let crmAction = "none";
  if (rawCrm.directCosts && typeof rawCrm.directCosts === "object" && String(rawCrm.directCosts.crmField || "").trim()) {
    const targetKey = defaultJobBucket === "passthrough" ? "directPassthroughCosts" : "directContractorCosts";
    rawCrm[targetKey] = { ...rawCrm.directCosts };
    crmAction = `directCosts ("${rawCrm.directCosts.crmField}") -> ${targetKey}`;
  }

  // Job row patches
  const jobPatches = [];
  for (const j of dcJobs) {
    if (isLegacyJc) continue; // preserve existing dual jc_contractor_costs + jc_external_costs
    const dc = Number(j.direct_costs) || 0;
    if (defaultJobBucket === "passthrough") {
      jobPatches.push({ id: j.id, jc_contractor_costs: 0, jc_external_costs: dc });
    } else {
      jobPatches.push({ id: j.id, jc_contractor_costs: dc, jc_external_costs: 0 });
    }
  }

  // Expense row category patches
  const expPatches = [];
  for (const ex of exps) {
    const acc = accDcById.get(ex.accounting_direct_cost_id);
    const cat = acc
      ? classifyExpenseCostCategoryFromCoa({
          accountName: acc.account_name || "",
          accountCode: acc.account_code || "",
          contractorCategories: tki.contractor_categories || [],
          passthroughCategories: nextPtCats,
          defaultCategory: defaultJobBucket,
        })
      : defaultJobBucket;
    expPatches.push({ id: ex.id, cost_category: cat });
  }

  return {
    clientName: tki.client_name,
    clientId: tki.client_id,
    useContr,
    usePt,
    jcPct,
    note,
    crmAction,
    dcJobsCount: dcJobs.length,
    jobPatchCount: jobPatches.length,
    expPatchCount: expPatches.length,
    ptCatsBefore: (tki.passthrough_categories || []).length,
    ptCatsAfter: nextPtCats.length,
    tkiUpdate: {
      use_direct_contractor_costs: useContr,
      use_direct_passthrough_costs: usePt,
      job_costing_pct: jcPct,
      passthrough_categories: nextPtCats,
      accounting_category_mappings: nextAccMappings,
      crm_field_mappings: rawCrm,
    },
    jobPatches,
    expPatches,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.client) {
    console.log("Usage: node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs (--all | --client <name>) [--apply]");
    process.exit(1);
  }

  const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
  const { checkDirectCostsV2SchemaStatus } = await import("../services/directCostsV2SchemaStatus.js");
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase not configured.");

  const schemaSt = await checkDirectCostsV2SchemaStatus({ supabase: sb, forceRefresh: true });
  if (opts.apply && !schemaSt.schemaReady) {
    console.error("REFUSING --apply: Migration 0096 columns are not yet applied in Supabase!", schemaSt);
    process.exit(1);
  }

  const { data: clients, error: clErr } = await sb
    .from("clients")
    .select("id, client_name, status")
    .neq("status", "archived")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(clErr.message);

  const selected = (clients || []).filter((c) => !opts.client || c.client_name === opts.client);
  console.log(`\nWave 10 Unified Direct Costs Backfill (${opts.apply ? "APPLY" : "DRY-RUN"}) — schemaReady=${schemaSt.schemaReady} — ${selected.length} client(s)\n`);

  for (const c of selected) {
    const [{ data: tki }, jobsRes, expsRes, accDcsRes] = await Promise.all([
      sb.from("tenant_key_info").select("client_id, client_name, revenue_or_income_mode, direct_costs_mode, job_costing_style, standard_charge_out_rate, contractor_day_rate, contractor_categories, passthrough_categories, accounting_category_mappings, crm_field_mappings").eq("client_id", c.id).single(),
      fetchAllPagedRows((from, to) => sb.from("pulse_jobs").select("id, direct_costs, jc_contractor_costs, jc_external_costs").eq("client_id", c.id).order("id", { ascending: true }).range(from, to)),
      fetchAllPagedRows((from, to) => sb.from("pulse_job_expenses").select("id, accounting_direct_cost_id").eq("client_id", c.id).order("id", { ascending: true }).range(from, to)),
      fetchAllPagedRows((from, to) => sb.from("accounting_direct_costs").select("id, account_name, account_code").eq("client_id", c.id).order("id", { ascending: true }).range(from, to)),
    ]);
    if (jobsRes.error) throw new Error(`Failed loading pulse_jobs for ${c.client_name}: ${jobsRes.error.message}`);
    if (expsRes.error) throw new Error(`Failed loading pulse_job_expenses for ${c.client_name}: ${expsRes.error.message}`);
    if (accDcsRes.error) throw new Error(`Failed loading accounting_direct_costs for ${c.client_name}: ${accDcsRes.error.message}`);
    const jobs = jobsRes.data || [];
    const exps = expsRes.data || [];
    const accDcs = accDcsRes.data || [];
    if (!tki) continue;
    const accDcById = new Map(accDcs.map((a) => [a.id, a]));
    const plan = planClientMigration(tki, jobs, exps, accDcById);
    console.log(
      `  [${plan.clientName}] ${plan.useContr}/${plan.usePt} jcPct=${plan.jcPct} | dcJobs=${plan.dcJobsCount} jobPatches=${plan.jobPatchCount} expPatches=${plan.expPatchCount} ptCats=${plan.ptCatsBefore}->${plan.ptCatsAfter} crm=${plan.crmAction}\n      ${plan.note}`
    );

    if (opts.apply) {
      const { error: tkiErr } = await sb.from("tenant_key_info").update(plan.tkiUpdate).eq("client_id", c.id);
      if (tkiErr) throw new Error(`Failed updating tenant_key_info for ${c.client_name}: ${tkiErr.message}`);
      for (const jp of plan.jobPatches) {
        const { error: jErr } = await sb.from("pulse_jobs").update({ jc_contractor_costs: jp.jc_contractor_costs, jc_external_costs: jp.jc_external_costs }).eq("client_id", c.id).eq("id", jp.id);
        if (jErr) throw new Error(`Failed updating job ${jp.id}: ${jErr.message}`);
      }
      for (const ep of plan.expPatches) {
        const { error: eErr } = await sb.from("pulse_job_expenses").update({ cost_category: ep.cost_category }).eq("client_id", c.id).eq("id", ep.id);
        if (eErr) throw new Error(`Failed updating expense ${ep.id}: ${eErr.message}`);
      }
      console.log(`      APPLIED cleanly for ${c.client_name}.`);
    }
  }
  console.log(`\nDone (${opts.apply ? "applied" : "dry-run only — 0 writes performed"}).\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FATAL:", err?.message || err);
    process.exit(1);
  });
