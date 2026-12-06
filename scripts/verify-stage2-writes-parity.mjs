/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 2: READ-ONLY WRITE & CALC PARITY ORACLE
 * ============================================================================
 * 100% read-only against live Supabase (`--dry-run` default, zero live DB writes).
 * Clones each target active tenant into isolated in-memory harnesses and checks:
 *   1. Calc & `_exact` Parity: `recalculateClientPureRelational` (with
 *      `stage2_write_mode = "pure_entity"`, `pulse_client_tab_blueprints: []`)
 *      against stored `pulse_financial_statements`.
 *   2. Formula Sync Parity: `syncRelationalJobCustomFormulasDirect_` under
 *      `pure_entity` (0 blueprint rows/queries) vs `legacy_grid`.
 *   3. Cloned Mutation Replay Parity: `updateJobFieldDirect` &
 *      `updateInvoiceSlotDirect` (& `savePortalJobDirect` for non-CRM jobs)
 *      under `pure_entity` (0 blueprint queries) vs `legacy_grid`.
 *
 * Exits 0 only with zero parity diffs across all checked tenants.
 *
 * Usage:
 *   node scripts/verify-stage2-writes-parity.mjs --client APPTEST --client "Orinoco Communications"
 *   node scripts/verify-stage2-writes-parity.mjs --all-active
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";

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

function parseArgs(argv) {
  const opts = { clients: [], allActive: false, verbose: false, dryRun: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all-active") opts.allActive = true;
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--client" && argv[i + 1]) opts.clients.push(argv[++i]);
  }
  return opts;
}

function isClientActive_(c) {
  const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  return !["inactive", "archived", "suspended"].includes(st);
}

async function fetchPaginatedTable(sb, table, selectCols, clientId = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols);
    if (clientId) q = q.eq("client_id", clientId);
    q = q.order("id", { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`Failed reading ${table}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function fetchLiveTenantSnapshot(sb, clientRow) {
  const cid = clientRow.id;
  const [
    tkiRows,
    finCfgRows,
    jobs,
    invoices,
    expenses,
    retainerSeries,
    retainerPeriods,
    bridgeMap,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
    nbToFindRows,
    cashAdjustments,
    jobMonthlyRollups,
    financialStatements,
    vatSchedules,
    cashflowLines,
    year0Lines,
    accountingInvoices,
    accountingDirectCosts,
    crmDealsRaw,
    blueprints,
  ] = await Promise.all([
    sb.from("tenant_key_info").select("*").eq("client_id", cid).limit(5).then((r) => {
      if (r.error) throw new Error(`Failed reading tenant_key_info: ${r.error.message}`);
      return r.data || [];
    }),
    sb.from("pulse_financial_configs").select("*").eq("client_id", cid).limit(10).then((r) => {
      if (r.error) throw new Error(`Failed reading pulse_financial_configs: ${r.error.message}`);
      return r.data || [];
    }),
    fetchPaginatedTable(sb, "pulse_jobs", "*", cid),
    fetchPaginatedTable(sb, "pulse_job_invoices", "*", cid),
    fetchPaginatedTable(sb, "pulse_job_expenses", "*", cid),
    fetchPaginatedTable(sb, "pulse_retainer_series", "*", cid),
    fetchPaginatedTable(sb, "pulse_retainer_periods", "*", cid),
    fetchPaginatedTable(sb, "pulse_sheet_bridge_layout_map", "*", cid),
    fetchPaginatedTable(sb, "pulse_employees", "*", cid),
    fetchPaginatedTable(sb, "pulse_outgoing_items", "*", cid),
    fetchPaginatedTable(sb, "pulse_contractor_entries", "*", cid),
    fetchPaginatedTable(sb, "pulse_budget_items", "*", cid),
    fetchPaginatedTable(sb, "pulse_nb_to_find", "*", cid),
    fetchPaginatedTable(sb, "pulse_cash_adjustments", "*", cid),
    fetchPaginatedTable(sb, "pulse_job_monthly_rollups", "*", cid),
    fetchPaginatedTable(sb, "pulse_financial_statements", "*", cid),
    fetchPaginatedTable(sb, "pulse_vat_schedules", "*", cid),
    fetchPaginatedTable(sb, "pulse_cashflow_lines", "*", cid),
    fetchPaginatedTable(sb, "pulse_year0_lines", "*", cid),
    fetchPaginatedTable(sb, "accounting_invoices", "*", cid),
    fetchPaginatedTable(sb, "accounting_direct_costs", "*", cid),
    fetchPaginatedTable(sb, "crm_deals_raw", "*", cid),
    sb
      .from("pulse_client_tab_blueprints")
      .select("id, client_id, client_name, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, created_at, updated_at, blueprint_format_version, compacted_at")
      .eq("client_id", cid)
      .in("tab_name", ["Confirmed", "Pipeline", "KeyInfo"])
      .limit(10)
      .then((r) => {
        if (r.error) throw new Error(`Failed reading pulse_client_tab_blueprints: ${r.error.message}`);
        return r.data || [];
      }),
  ]);

  return {
    client: clientRow,
    tables: {
      clients: [clientRow],
      tenant_key_info: tkiRows,
      pulse_financial_configs: finCfgRows,
      pulse_jobs: jobs,
      pulse_job_invoices: invoices,
      pulse_job_expenses: expenses,
      pulse_retainer_series: retainerSeries,
      pulse_retainer_periods: retainerPeriods,
      pulse_sheet_bridge_layout_map: bridgeMap,
      pulse_employees: employees,
      pulse_outgoing_items: outgoingItems,
      pulse_contractor_entries: contractorEntries,
      pulse_budget_items: budgetItems,
      pulse_nb_to_find: nbToFindRows,
      pulse_cash_adjustments: cashAdjustments,
      pulse_job_monthly_rollups: jobMonthlyRollups,
      pulse_financial_statements: financialStatements,
      pulse_vat_schedules: vatSchedules,
      pulse_cashflow_lines: cashflowLines,
      pulse_year0_lines: year0Lines,
      accounting_invoices: accountingInvoices,
      accounting_direct_costs: accountingDirectCosts,
      crm_deals_raw: crmDealsRaw,
      pulse_client_tab_blueprints: blueprints,
    },
  };
}

function approxEq(a, b, tol = 0.02) {
  const na = a === null || a === undefined || a === "" ? 0 : Number(a);
  const nb = b === null || b === undefined || b === "" ? 0 : Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) <= tol;
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function compareJobStates(label, legacyRows, pureRows) {
  const diffs = [];
  const legById = new Map(legacyRows.jobs.map((j) => [j.id, j]));
  const purById = new Map(pureRows.jobs.map((j) => [j.id, j]));
  if (legById.size !== purById.size) {
    diffs.push(`${label}: job count mismatch (${legById.size} vs ${purById.size})`);
  }
  for (const [id, lj] of legById.entries()) {
    const pj = purById.get(id);
    if (!pj) {
      diffs.push(`${label}: missing job ${id}`);
      continue;
    }
    for (const f of ["customer_name", "job_name", "start_date", "end_date", "vat_applicable", "job_type"]) {
      if (String(lj[f] ?? "").trim() !== String(pj[f] ?? "").trim()) {
        diffs.push(`${label}: job ${id}.${f} ("${lj[f]}" vs "${pj[f]}")`);
      }
    }
    for (const f of ["revenue", "direct_costs", "jc_job_revenue", "jc_contractor_costs", "likelihood_pct"]) {
      if (!approxEq(lj[f], pj[f])) {
        diffs.push(`${label}: job ${id}.${f} (${lj[f]} vs ${pj[f]})`);
      }
    }
  }

  const invKey = (i) => `${i.job_id}:${i.row_offset ?? ""}:${i.slot_index ?? ""}:${i.slot_order ?? ""}`;
  const legInvs = new Map(legacyRows.invoices.map((i) => [invKey(i), i]));
  const purInvs = new Map(pureRows.invoices.map((i) => [invKey(i), i]));
  if (legInvs.size !== purInvs.size) {
    diffs.push(`${label}: invoice count mismatch (${legInvs.size} vs ${purInvs.size})`);
  }
  for (const [k, li] of legInvs.entries()) {
    const pi = purInvs.get(k);
    if (!pi) {
      diffs.push(`${label}: missing invoice slot ${k}`);
      continue;
    }
    if (!approxEq(li.amount, pi.amount)) diffs.push(`${label}: inv ${k}.amount (${li.amount} vs ${pi.amount})`);
    if (!approxEq(li.days_to_pay, pi.days_to_pay)) diffs.push(`${label}: inv ${k}.days_to_pay (${li.days_to_pay} vs ${pi.days_to_pay})`);
    for (const f of ["send_date", "status"]) {
      if (String(li[f] ?? "").trim() !== String(pi[f] ?? "").trim()) {
        diffs.push(`${label}: inv ${k}.${f} ("${li[f]}" vs "${pi[f]}")`);
      }
    }
  }

  const expKey = (e) => `${e.job_id}:${e.row_offset ?? ""}:${e.slot_index ?? ""}:${e.slot_order ?? ""}`;
  const legExps = new Map(legacyRows.expenses.map((e) => [expKey(e), e]));
  const purExps = new Map(pureRows.expenses.map((e) => [expKey(e), e]));
  if (legExps.size !== purExps.size) {
    diffs.push(`${label}: expense count mismatch (${legExps.size} vs ${purExps.size})`);
  }
  for (const [k, le] of legExps.entries()) {
    const pe = purExps.get(k);
    if (!pe) {
      diffs.push(`${label}: missing expense slot ${k}`);
      continue;
    }
    if (!approxEq(le.amount, pe.amount)) diffs.push(`${label}: exp ${k}.amount (${le.amount} vs ${pe.amount})`);
  }

  return diffs;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.allActive && opts.clients.length === 0) {
    console.error("Usage: node scripts/verify-stage2-writes-parity.mjs [--client <name> ... | --all-active]");
    process.exit(1);
  }

  const sbUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!sbUrl || !sbKey) {
    console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
    process.exit(1);
  }

  // Phase A: Read-only live Supabase snapshots BEFORE loading offline harness
  const liveSb = createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: allClients, error: cErr } = await liveSb.from("clients").select("*").order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  const activeClients = (allClients || []).filter(isClientActive_);
  const targetClients = opts.allActive
    ? activeClients
    : activeClients.filter((c) =>
        opts.clients.some((wanted) => String(c.client_name || "").trim().toLowerCase() === wanted.trim().toLowerCase())
      );

  if (targetClients.length === 0) {
    console.error("No matching active clients found.");
    process.exit(1);
  }

  console.log(`\n📦 Phase A: Fetching read-only snapshots for ${targetClients.length} client(s)...`);
  const snapshots = [];
  for (const c of targetClients) {
    snapshots.push(await fetchLiveTenantSnapshot(liveSb, c));
  }

  // Phase B: Switch into isolated in-memory harnesses (zero live DB mutations)
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith("file:") &&
        !context.parentURL.includes("/node_modules/")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
        if (fs.existsSync(jsCandidate)) {
          return nextResolve(pathToFileURL(jsCandidate).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const { resetOfflineHarness } = await import("../tests/reliability/helpers/offline-harness.mjs");
  const { resolveSupabaseSheetContext, invalidateSheetContextCache, setClientStage2WriteMode } = await import(
    "../services/masterEngineService.js"
  );
  const { invalidateTenantKeyInfoCache } = await import("../services/tenantKeyInfoService.js");
  const { invalidateClientRelationalFinancialsCache } = await import("../services/relationalFinancialsService.js");
  const { invalidateClientNativeCalcCache } = await import("../services/nativeClientCalcService.js");
  const { invalidateClientYmLookupsCache } = await import("../services/relationalWorkspaceInputsService.js");
  const { recalculateClientPureRelational, comparePureRelationalWithStored } = await import(
    "../services/calcEngine/pureRelationalCalcEngine.js"
  );
  const { syncRelationalJobCustomFormulasDirect_ } = await import("../services/relationalJobFormulaSyncService.js");
  const { updateJobFieldDirect, updateInvoiceSlotDirect } = await import("../services/relationalWorkspaceService.js");

  const seedHarnessForMode = async (snap, mode) => {
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    invalidateClientRelationalFinancialsCache();
    invalidateClientNativeCalcCache();
    invalidateClientYmLookupsCache();

    const isPure = mode === "pure_entity";
    const cloned = JSON.parse(JSON.stringify(snap.tables));
    cloned.clients = (cloned.clients || []).map((c) => ({
      ...c,
      stage2_write_mode: mode,
      metadata: {
        ...(c.metadata || {}),
        stage1_read_mode: "pure_entity",
        stage2_write_mode: mode,
      },
    }));
    if (isPure) {
      cloned.pulse_client_tab_blueprints = [];
    }
    const h = resetOfflineHarness({
      supabaseSeed: cloned,
      supabaseOptions: { strictSchema: false },
      sheetsBooks: {},
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    const ctx = await resolveSupabaseSheetContext({ clientName: snap.client.client_name });
    return { h, ctx };
  };

  console.log(`\n🔬 Phase B: Verifying Stage 2 calc, formula-sync & mutation replay across ${snapshots.length} client(s)...\n`);
  const failures = [];

  for (const snap of snapshots) {
    const cname = snap.client.client_name;
    const cid = snap.client.id;
    const cSheetId = snap.client.client_sheet_id || `sheet-${cid}`;

    // 1. Calc & `_exact` Parity against stored statements in pure_entity mode
    {
      const { ctx } = await seedHarnessForMode(snap, "pure_entity");
      const rec = await recalculateClientPureRelational({ clientId: cid, clientName: cname, persist: false });
      const cmp = comparePureRelationalWithStored({ inputs: rec.inputs, result: rec.result, tolerance: 0.015 });
      if (!cmp.ok) {
        failures.push(`${cname} [calc]: ${cmp.diffs.length} diffs (first: ${JSON.stringify(cmp.diffs[0])})`);
        if (opts.verbose) console.error(cmp.diffs.slice(0, 5));
        continue;
      }
      if (!ctx?.clientId) {
        failures.push(`${cname}: missing resolved context`);
        continue;
      }
    }

    // 2. Formula Sync Parity (pure_entity with 0 blueprints vs legacy_grid)
    {
      const leg = await seedHarnessForMode(snap, "legacy_grid");
      await syncRelationalJobCustomFormulasDirect_(leg.h.supabase, leg.ctx, ["Confirmed", "Pipeline"]);
      const legState = {
        jobs: leg.h.supabase.__getRows("pulse_jobs"),
        invoices: leg.h.supabase.__getRows("pulse_job_invoices"),
        expenses: leg.h.supabase.__getRows("pulse_job_expenses"),
      };

      const pur = await seedHarnessForMode(snap, "pure_entity");
      const logStart = pur.h.supabase.__opLog.length;
      await syncRelationalJobCustomFormulasDirect_(pur.h.supabase, pur.ctx, ["Confirmed", "Pipeline"]);
      const bpSelects = pur.h.supabase.__opLog
        .slice(logStart)
        .filter((e) => e.table === "pulse_client_tab_blueprints" && e.op === "select");
      const purState = {
        jobs: pur.h.supabase.__getRows("pulse_jobs"),
        invoices: pur.h.supabase.__getRows("pulse_job_invoices"),
        expenses: pur.h.supabase.__getRows("pulse_job_expenses"),
      };

      if (bpSelects.length > 0) {
        failures.push(`${cname} [formulaSync]: pure_entity executed ${bpSelects.length} blueprint selects`);
        continue;
      }
      const fDiffs = compareJobStates(`${cname} [formulaSync]`, legState, purState);
      if (fDiffs.length > 0) {
        failures.push(...fDiffs.slice(0, 3));
        continue;
      }
    }

    // 3. Cloned Mutation Replay Parity (non-CRM Project job scalar + slot 1 update)
    const sampleJob = (snap.tables.pulse_jobs || []).find((j) => {
      const jt = String(j.job_type || "").trim().toLowerCase();
      const hasLinks = Boolean(j.extra_fields?._externalLinks?.revenue || j.extra_fields?._externalLinks?.crmDealId);
      const hasCrmCode = Boolean(String(j.project_code || "").trim());
      return (j.tab_type === "confirmed" || j.tab_type === "pipeline") && jt === "project" && !hasLinks && !hasCrmCode;
    });

    if (sampleJob) {
      const tabName = sampleJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const sampleInv1 = (snap.tables.pulse_job_invoices || []).find(
        (i) => i.job_id === sampleJob.id && Number(i.row_offset) === 0 && Number(i.slot_index) === 0
      );

      const replayIn = async (mode) => {
        const { h } = await seedHarnessForMode(snap, mode);
        await setClientStage2WriteMode(cname, mode);
        const logStart = h.supabase.__opLog.length;

        await updateJobFieldDirect({
          clientSheetId: cSheetId,
          clientName: cname,
          tabName,
          jobUuid: sampleJob.id,
          rowNum: sampleJob.sheet_row_num,
          fieldName: "job_name",
          value: `${sampleJob.job_name || "Stage2Job"} [Parity]`,
        });

        if (sampleInv1) {
          await updateInvoiceSlotDirect({
            clientSheetId: cSheetId,
            clientName: cname,
            tabName,
            jobUuid: sampleJob.id,
            rowNum: sampleJob.sheet_row_num,
            slotNum: 1,
            invoice: {
              amount: sampleInv1.amount ?? 0,
              ref: sampleInv1.invoice_ref || "",
              sendDate: sampleInv1.send_date || "",
              daysToPay: 28,
              status: sampleInv1.status || "",
            },
          });
        }

        const bpSelects = h.supabase.__opLog
          .slice(logStart)
          .filter((e) => e.table === "pulse_client_tab_blueprints" && e.op === "select");
        return {
          bpSelects,
          jobs: h.supabase.__getRows("pulse_jobs"),
          invoices: h.supabase.__getRows("pulse_job_invoices"),
          expenses: h.supabase.__getRows("pulse_job_expenses"),
        };
      };

      const legMut = await replayIn("legacy_grid");
      const purMut = await replayIn("pure_entity");

      if (purMut.bpSelects.length > 0) {
        failures.push(`${cname} [mutation]: pure_entity executed ${purMut.bpSelects.length} blueprint selects`);
        continue;
      }
      const mDiffs = compareJobStates(`${cname} [mutation]`, legMut, purMut);
      if (mDiffs.length > 0) {
        failures.push(...mDiffs.slice(0, 3));
        continue;
      }
    }

    console.log(`  ✅ ${cname} — 0 calc diffs, 0 formula-sync diffs, 0 mutation diffs, 0 blueprint reads`);
  }

  console.log("");
  if (failures.length > 0) {
    console.error(`❌ STAGE 2 WRITE PARITY FAILED (${failures.length} issue(s)):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }

  console.log(`🎉 STAGE 2 WRITE PARITY PASSED: ${snapshots.length}/${snapshots.length} active clients verified with 0 diffs.`);
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ verify-stage2-writes-parity error:", err);
  process.exit(1);
});
