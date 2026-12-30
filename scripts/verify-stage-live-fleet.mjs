/**
 * ============================================================================
 * PULSE STAGE GATE — LIVE FLEET INVARIANT & PARITY VERIFIER (READ-ONLY)
 * ============================================================================
 * Strictly 100% read-only (`--dry-run` default, 0 mutations).
 * Runs paginated SQL data-hygiene & 2nd-pass pure-relational calculation
 * idempotency sweeps across all active clients, catching recurring post-migration
 * failure modes BEFORE/AFTER stage cutover.
 *
 * Usage:
 *   node scripts/verify-stage-live-fleet.mjs
 *   node scripts/verify-stage-live-fleet.mjs --client "APPTEST"
 *   node scripts/verify-stage-live-fleet.mjs --full
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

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
  const opts = {
    client: null,
    full: false,
    dryRun: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) {
      opts.client = String(argv[++i]).trim();
    } else if (a === "--full") {
      opts.full = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const FORMULA_ERROR_TOKENS = ["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A"];

function findFormulaErrorToken(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") {
    return Number.isNaN(val) ? "NaN" : null;
  }
  const s = String(val).trim();
  if (!s) return null;
  const upper = s.toUpperCase();
  if (upper === "NAN") return "NaN";
  for (const tok of FORMULA_ERROR_TOKENS) {
    if (upper.includes(tok)) return tok;
  }
  return null;
}

function isEpoch1970TextOrDate(val, parseSheetDate) {
  if (val === null || val === undefined) return false;
  const str = String(val).trim();
  if (!str) return false;
  if (/\b1970\b|jan[-\/\s]70\b/i.test(str)) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.startsWith("1970-");
  }
  const parsed = parseSheetDate(str);
  return Boolean(parsed && !Number.isNaN(parsed.getTime()) && parsed.getUTCFullYear() === 1970);
}

function isStrictIsoDate(val) {
  return typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

/**
 * Bounded concurrency mapper preserving deterministic input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(items.length, Math.max(1, limit));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

function runChildStep(label, args) {
  console.log(`\n▶ Running ${label}: node ${args.join(" ")}`);
  const res = spawnSync(process.execPath, args, {
    cwd: process.cwd(),
    stdio: "inherit",
  });
  return {
    name: label,
    passed: res.status === 0,
    detail: res.status === 0 ? "exit 0" : `exit ${res.status ?? "null"}`,
  };
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { parseSheetDate },
    {
      DAG_VECTORS_VERSION,
      fetchPaginatedMetricSeriesByScopes,
      recalculateClientPureRelational,
      comparePureRelationalWithStored,
      runPureRelationalCalculation,
    },
    { detectClientDuplicateJobsAndCrmBurst },
    { verifyClientCashflowInvariants, verifyClientMetricSeriesVsBridgeTablesParity },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../utils/helpers.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/systemHealthWatchdog.js"),
    import("../services/cashflowInvariantsService.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const { data: allClients, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  let activeClients = (allClients || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "").trim().toLowerCase();
    return !INACTIVE_STATUSES.has(effStatus);
  });
  if (opts.client) {
    activeClients = activeClients.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
    );
  }
  if (activeClients.length === 0) {
    throw new Error(opts.client ? `Active client not found: ${opts.client}` : "No active clients found.");
  }

  const activeIds = activeClients.map((c) => c.id);
  const clientNameById = new Map(activeClients.map((c) => [c.id, c.client_name]));

  const pagedInActive = async (table, selectCols) => {
    const res = await fetchAllPagedRows(() =>
      sb.from(table).select(selectCols).in("client_id", activeIds).order("id", { ascending: true })
    );
    if (res.error) throw new Error(`${table} query failed: ${res.error.message}`);
    return res.data || [];
  };

  console.log(`\n🔍 Stage Live Fleet Sweep (${activeClients.length} active client(s), read-only --dry-run)`);

  const liveConcurrency = Math.max(1, Number(process.env.PULSE_LIVE_VERIFY_CONCURRENCY) || 5);

  const [
    jobs,
    invoices,
    expenses,
    retainerSeries,
    statements,
    cashRows,
    vatRows,
    rollupRows,
    contractorEntries,
  ] = await Promise.all([
    pagedInActive("pulse_jobs", "id, client_id, client_name, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, is_job_costing, jc_job_revenue, jc_start_date, jc_end_date, retainer_series_id, start_date, end_date, no_end_date, likelihood_pct"),
    pagedInActive("pulse_job_invoices", "id, client_id, job_id, row_offset, invoice_ref, send_date, status, amount"),
    pagedInActive("pulse_job_expenses", "id, client_id, job_id, row_offset, description, received_date, status, amount"),
    pagedInActive("pulse_retainer_series", "id, client_id, series_type, series_name"),
    pagedInActive("pulse_financial_statements", "id, client_id, statement_type, row_index, fy1_months, fy1_total, fy2_months, fy2_total, fy3_months, fy3_total"),
    pagedInActive("pulse_cashflow_lines", "id, client_id, row_index, monthly_values"),
    pagedInActive("pulse_vat_schedules", "id, client_id, row_index, fy1_months, fy2_months, fy3_months"),
    pagedInActive("pulse_job_monthly_rollups", "id, client_id, month_index, iso_month, confirmed_revenue, confirmed_net_income, confirmed_direct_costs, pipeline_revenue, pipeline_income, pipeline_direct_costs, confirmed_cash_in, pipeline_cash_in, confirmed_direct_costs_out, pipeline_direct_costs_out"),
    pagedInActive("pulse_contractor_entries", "id, client_id, period_ym, custom_formula"),
  ]);

  const checkResults = [];
  const recordCheck = (id, name, violations) => {
    checkResults.push({
      id,
      name,
      status: violations.length === 0 ? "PASS" : "FAIL",
      violations: violations.length,
      samples: violations.slice(0, 5),
    });
  };

  // 1. likelihood_pct bounds (0..1 or null)
  {
    const bad = [];
    for (const j of jobs) {
      if (j.likelihood_pct === null || j.likelihood_pct === undefined || j.likelihood_pct === "") continue;
      const n = Number(j.likelihood_pct);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        bad.push(`${clientNameById.get(j.client_id)} job ${j.id} (${j.job_name || j.sheet_row_num}): likelihood_pct=${j.likelihood_pct}`);
      }
    }
    recordCheck("L1", "pulse_jobs likelihood_pct in [0, 1]", bad);
  }

  // 2. Job date hygiene (1970/Jan-70 epoch or end_date < start_date on ISO dates)
  {
    const bad = [];
    for (const j of jobs) {
      if (isEpoch1970TextOrDate(j.start_date, parseSheetDate) || isEpoch1970TextOrDate(j.end_date, parseSheetDate)) {
        bad.push(`${clientNameById.get(j.client_id)} job ${j.id}: 1970 date (${j.start_date}..${j.end_date})`);
        continue;
      }
      if (!j.no_end_date && isStrictIsoDate(j.start_date) && isStrictIsoDate(j.end_date) && j.end_date < j.start_date) {
        bad.push(`${clientNameById.get(j.client_id)} job ${j.id}: end_date ${j.end_date} < start_date ${j.start_date}`);
      }
    }
    recordCheck("L2", "pulse_jobs date hygiene (no 1970 or inverted ISO range)", bad);
  }

  // 3. Invoice send_date & 7-digit coerced serial invoice_ref hygiene
  {
    const bad = [];
    for (const inv of invoices) {
      if (isEpoch1970TextOrDate(inv.send_date, parseSheetDate)) {
        bad.push(`${clientNameById.get(inv.client_id)} inv ${inv.id}: send_date=${inv.send_date}`);
      }
      const refStr = String(inv.invoice_ref || "").trim();
      if (/^\d{7}$/.test(refStr)) {
        bad.push(`${clientNameById.get(inv.client_id)} inv ${inv.id}: 7-digit coerced serial invoice_ref="${refStr}"`);
      }
    }
    recordCheck("L3", "pulse_job_invoices send_date & serial coercion check", bad);
  }

  // 4. Blank-row bloat (>100 unnamed jobs per client)
  {
    const blankCountByClient = new Map();
    for (const j of jobs) {
      const hasCust = Boolean(String(j.customer_name || "").trim());
      const hasJob = Boolean(String(j.job_name || "").trim());
      if (!hasCust && !hasJob) {
        blankCountByClient.set(j.client_id, (blankCountByClient.get(j.client_id) || 0) + 1);
      }
    }
    const bad = [];
    for (const [cid, count] of blankCountByClient.entries()) {
      if (count > 100) {
        bad.push(`${clientNameById.get(cid)}: ${count} blank pulse_jobs rows`);
      }
    }
    recordCheck("L4", "pulse_jobs blank-row bloat (<= 100 per client)", bad);
  }

  // 5. Formula error tokens across statements, cashflow, VAT, and rollups
  {
    const bad = [];
    const scanArr = (label, arr) => {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const tok = findFormulaErrorToken(arr[i]);
        if (tok) {
          bad.push(`${label}[${i}]=${tok}`);
          return;
        }
      }
    };
    for (const r of statements) {
      const cName = clientNameById.get(r.client_id);
      scanArr(`${cName} ${r.statement_type} R${r.row_index} fy1`, r.fy1_months);
      scanArr(`${cName} ${r.statement_type} R${r.row_index} fy2`, r.fy2_months);
      scanArr(`${cName} ${r.statement_type} R${r.row_index} fy3`, r.fy3_months);
      for (const [k, v] of [["fy1_total", r.fy1_total], ["fy2_total", r.fy2_total], ["fy3_total", r.fy3_total]]) {
        const tok = findFormulaErrorToken(v);
        if (tok) bad.push(`${cName} ${r.statement_type} R${r.row_index} ${k}=${tok}`);
      }
    }
    for (const r of cashRows) {
      scanArr(`${clientNameById.get(r.client_id)} Cash R${r.row_index}`, r.monthly_values);
    }
    for (const r of vatRows) {
      const cName = clientNameById.get(r.client_id);
      scanArr(`${cName} VAT R${r.row_index} fy1`, r.fy1_months);
      scanArr(`${cName} VAT R${r.row_index} fy2`, r.fy2_months);
      scanArr(`${cName} VAT R${r.row_index} fy3`, r.fy3_months);
    }
    const rollupNumCols = [
      "confirmed_revenue", "confirmed_net_income", "confirmed_direct_costs",
      "pipeline_revenue", "pipeline_income", "pipeline_direct_costs",
      "confirmed_cash_in", "pipeline_cash_in", "confirmed_direct_costs_out", "pipeline_direct_costs_out",
    ];
    for (const r of rollupRows) {
      const cName = clientNameById.get(r.client_id);
      for (const col of rollupNumCols) {
        const tok = findFormulaErrorToken(r[col]);
        if (tok) bad.push(`${cName} rollup m${r.month_index}.${col}=${tok}`);
      }
    }
    recordCheck("L5", "Persisted financial tables free of formula error tokens / NaN", bad);
  }

  // 6. Fixed-retainer master slot collision hygiene:
  //    Fail only when a multi-month fixed retainer master WITH populated child invoices/expenses (row_offset > 0)
  //    also has a populated invoice or expense on the master row itself (row_offset === 0).
  //    Empty £0 ghost row_offset=0 placeholders are logged as info; single-month retainers whose only
  //    populated invoice is on row_offset=0 (with empty trailing separator row) are valid.
  const ghostNotes = [];
  {
    const isPopulatedInvoice = (inv) =>
      Math.abs(Number(inv.amount) || 0) > 0.0001 ||
      Boolean(
        String(inv.invoice_ref || "").trim() ||
          String(inv.send_date || "").trim() ||
          String(inv.status || "").trim()
      );
    const isPopulatedExpense = (exp) =>
      Math.abs(Number(exp.amount) || 0) > 0.0001 ||
      Boolean(
        String(exp.description || "").trim() ||
          String(exp.received_date || "").trim() ||
          String(exp.status || "").trim()
      );

    const fixedSeriesIds = new Set(
      retainerSeries
        .filter((s) => String(s.series_type || "").toLowerCase() === "fixed")
        .map((s) => s.id)
    );
    const fixedMasterJobsById = new Map();
    for (const j of jobs) {
      if (j.retainer_series_id && fixedSeriesIds.has(j.retainer_series_id) && Number(j.sheet_child_row_count || 0) > 0) {
        fixedMasterJobsById.set(j.id, j);
      }
    }
    const mastersWithRealChildren = new Set();
    for (const inv of invoices) {
      if (Number(inv.row_offset) > 0 && fixedMasterJobsById.has(inv.job_id) && isPopulatedInvoice(inv)) {
        mastersWithRealChildren.add(inv.job_id);
      }
    }
    for (const exp of expenses) {
      if (Number(exp.row_offset) > 0 && fixedMasterJobsById.has(exp.job_id) && isPopulatedExpense(exp)) {
        mastersWithRealChildren.add(exp.job_id);
      }
    }

    const bad = [];
    for (const inv of invoices) {
      if (Number(inv.row_offset) === 0 && mastersWithRealChildren.has(inv.job_id)) {
        const mj = fixedMasterJobsById.get(inv.job_id);
        if (isPopulatedInvoice(inv)) {
          bad.push(`${clientNameById.get(inv.client_id)} fixed retainer master ${mj.id} (${mj.job_name}) has populated invoice ${inv.id} on row_offset=0 alongside child rows`);
        } else {
          ghostNotes.push(`${clientNameById.get(inv.client_id)} Row ${mj.sheet_row_num} (${mj.job_name}): benign empty £0 ghost row_offset=0 invoice (${inv.id})`);
        }
      }
    }
    for (const exp of expenses) {
      if (Number(exp.row_offset) === 0 && mastersWithRealChildren.has(exp.job_id)) {
        const mj = fixedMasterJobsById.get(exp.job_id);
        if (isPopulatedExpense(exp)) {
          bad.push(`${clientNameById.get(exp.client_id)} fixed retainer master ${mj.id} (${mj.job_name}) has populated expense ${exp.id} on row_offset=0 alongside child rows`);
        } else {
          ghostNotes.push(`${clientNameById.get(exp.client_id)} Row ${mj.sheet_row_num} (${mj.job_name}): benign empty £0 ghost row_offset=0 expense (${exp.id})`);
        }
      }
    }
    recordCheck("L6", "Fixed retainer masters free of populated row_offset=0 + child collisions", bad);
  }

  // 7. Contractor custom_formula raw '=' leak check
  {
    const bad = [];
    for (const ce of contractorEntries) {
      const f = String(ce.custom_formula || "").trim();
      if (f.startsWith("=")) {
        bad.push(`${clientNameById.get(ce.client_id)} contractor entry ${ce.id} (${ce.period_ym}) custom_formula starts with '='`);
      }
    }
    recordCheck("L7", "pulse_contractor_entries free of leaked raw '=' formulas", bad);
  }

  // 8. Pure-relational 2nd-pass recalculation idempotency across active pure_relational clients
  const cachedCalcByClientId = new Map();
  {
    const pureClients = activeClients;
    const outcomes = await mapWithConcurrency(pureClients, liveConcurrency, async (c) => {
      const logs = [];
      try {
        const { inputs, result } = await recalculateClientPureRelational({
          clientId: c.id,
          clientName: c.client_name,
          persist: false,
          useStoredRollupDate: true,
        });
        cachedCalcByClientId.set(c.id, { inputs, result });
        const cmp = comparePureRelationalWithStored({ inputs, result, tolerance: 0.01 });
        if (!cmp.ok) {
          const storedDagV = Number(inputs?._dagState?.domain_vectors?.v) || 0;
          const overflowJobs = result?.meta?.pipelineBridgeOverflowJobs || [];
          let verifiedPreCutoverBaseline = false;
          if (storedDagV < DAG_VECTORS_VERSION) {
            const useLegacy3Slot = storedDagV < 3 && overflowJobs.length > 0;
            const useLegacyGpRow49 = storedDagV < 4;
            const useLegacyRetainerSlot1 = storedDagV < 5;
            const resBaseline = runPureRelationalCalculation(inputs, {
              useStoredRollupDate: true,
              allowPipelineOverflow: !useLegacy3Slot,
              useLegacyGpByPlRow49: useLegacyGpRow49,
              useLegacyRetainerSlot1Only: useLegacyRetainerSlot1,
            });
            const cmpBaseline = comparePureRelationalWithStored({
              inputs,
              result: resBaseline,
              tolerance: 0.01,
            });
            const resFreshPass2 = runPureRelationalCalculation(inputs, {
              useStoredRollupDate: true,
              allowPipelineOverflow: true,
              useLegacyGpByPlRow49: false,
              useLegacyRetainerSlot1Only: false,
            });
            const deterministicFresh =
              JSON.stringify(result.vatResult?.rows) === JSON.stringify(resFreshPass2.vatResult?.rows) &&
              JSON.stringify(result.cashResult?.rows) === JSON.stringify(resFreshPass2.cashResult?.rows) &&
              JSON.stringify(result.gpByPlResult?.rows) === JSON.stringify(resFreshPass2.gpByPlResult?.rows);
            if (cmpBaseline.ok && deterministicFresh) {
              verifiedPreCutoverBaseline = true;
              const notes = [];
              if (useLegacy3Slot) {
                notes.push(`${overflowJobs.length} Pipeline >3 job(s) ready for Decision #1 1:N recalc`);
              }
              if (useLegacyGpRow49) {
                notes.push(`GPbyPL R19 ready for Decision #3 (R113) recalc`);
              }
              if (useLegacyRetainerSlot1) {
                notes.push(`Fixed-retainer multi-slot/credit-note recognition ready for v5 recalc`);
              }
              logs.push(
                `   ℹ️ [L8] ${c.client_name}: pre-cutover stored snapshot (dv.v=${storedDagV}) matches legacy baseline (0 drift); ${cmp.diffCount} cell(s) (${notes.join("; ")}).`
              );
            }
          }
          if (!verifiedPreCutoverBaseline) {
            const first = cmp.diffs[0];
            return {
              logs,
              error: `${c.client_name}: ${cmp.diffCount} cell drift(s) (first=${first.tab}!R${first.rowNum}@${first.period} exp=${first.expected} act=${first.actual})`,
            };
          }
        }
        return { logs, error: null };
      } catch (err) {
        return { logs, error: `${c.client_name}: recalc error: ${err?.message || String(err)}` };
      }
    });
    const bad = [];
    for (const o of outcomes) {
      for (const l of o.logs) console.log(l);
      if (o.error) bad.push(o.error);
    }
    recordCheck("L8", `Pure-relational 2nd-pass idempotency (${pureClients.length} client(s))`, bad);
  }

  // L9. Zero multi-UUID (>=3) duplicate job signatures across active clients
  {
    const jobsByClientId = new Map();
    for (const j of jobs) {
      if (!j?.client_id) continue;
      if (!jobsByClientId.has(j.client_id)) jobsByClientId.set(j.client_id, []);
      jobsByClientId.get(j.client_id).push(j);
    }
    const bad = [];
    for (const c of activeClients) {
      const cJobs = jobsByClientId.get(c.id) || [];
      const anomaly = detectClientDuplicateJobsAndCrmBurst({
        clientName: c.client_name,
        jobs: cJobs,
      });
      if (anomaly.hasDuplicates) {
        bad.push(
          `${c.client_name}: ${anomaly.duplicateGroupsCount} multi-UUID duplicate group(s) (max=${anomaly.maxDuplicateCopies}x, sample=${anomaly.duplicateSamples[0] || ""})`
        );
      }
    }
    recordCheck("L9", `Zero multi-UUID (>=3) duplicate job signatures (${activeClients.length} client(s))`, bad);
  }

  // L10. Cash compiler equivalence, zero-sum timing shifts & multi-FY roll-forward identities
  {
    const cashRowsByClientId = new Map();
    for (const r of cashRows) {
      if (!r?.client_id) continue;
      if (!cashRowsByClientId.has(r.client_id)) cashRowsByClientId.set(r.client_id, []);
      cashRowsByClientId.get(r.client_id).push(r);
    }
    const perClient = await mapWithConcurrency(activeClients, liveConcurrency, async (c) => {
      try {
        const cached = cachedCalcByClientId.get(c.id) || null;
        const invRes = await verifyClientCashflowInvariants({
          supabase: sb,
          clientId: c.id,
          clientName: c.client_name,
          inputs: cached?.inputs || null,
          calcResult: cached?.result || null,
          cashflowLineRows: cashRowsByClientId.get(c.id) || [],
          tolerance: 0.01,
        });
        return invRes.ok ? [] : invRes.violations;
      } catch (err) {
        return [`${c.client_name}: L10 error: ${err?.message || String(err)}`];
      }
    });
    const bad = perClient.flat();
    recordCheck("L10", `Cash compiler equivalence, zero-sum shifts & multi-FY identities (${activeClients.length} client(s))`, bad);
  }

  // L11. Master synthesizer lossless fidelity & crm_deals_raw vs CRMList alignment
  {
    const bad = [];
    try {
      const [{ auditPhase12Stage5MasterAndAutomatorsIntegrity }, mes, rms] = await Promise.all([
        import("../services/systemHealthWatchdog.js"),
        import("../services/masterEngineService.js"),
        import("../services/relationalMasterService.js"),
      ]);
      const s5Audit = await auditPhase12Stage5MasterAndAutomatorsIntegrity({ supabase: sb });
      if (!s5Audit.ok) {
        for (const iss of s5Audit.issues || []) {
          const parts = [];
          if (iss.missingTypedCreditNoteMetaCount > 0) parts.push(`missingCreditNoteMeta=${iss.missingTypedCreditNoteMetaCount}`);
          if (iss.invalidDiscrepancyCount > 0) parts.push(`invalidDisc=${iss.invalidDiscrepancyCount}`);
          if (iss.synthesizerDriftCount > 0) parts.push(`synthDrift=${iss.synthesizerDriftCount}`);
          if (iss.misalignedCrmDealsCount > 0) parts.push(`crmAlignDrift=${iss.misalignedCrmDealsCount}`);
          bad.push(`${iss.clientName}: ${parts.join(", ")}`);
        }
      }
      const l11PerClient = await mapWithConcurrency(activeClients, liveConcurrency, async (c) => {
        try {
          const ctx = await mes.resolveSupabaseSheetContext({ clientId: c.id, clientName: c.client_name });
          const bundle = await rms.preloadClientRelationalMasterBundle(ctx, { tables: ["crmDeals"] });
          if (!bundle?.crmDeals?.length) return null;
          const crmList = await rms.reconstructRelationalMasterTabFromBundle(bundle, "CRMList", ctx);
          const sortedDeals = [...bundle.crmDeals]
            .filter((d) => Array.isArray(d.raw_row) && d.raw_row.some((v) => v !== "" && v !== null && v !== undefined))
            .sort((a, b) => (a.sort_order ?? a.sheet_row_num ?? 0) - (b.sort_order ?? b.sheet_row_num ?? 0));
          let mismatchCount = 0;
          let sample = "";
          for (let i = 0; i < sortedDeals.length; i++) {
            const d = sortedDeals[i];
            const ao = (crmList?.[3 + i] || []).slice(0, 15);
            const aoRev = Number(ao[3]) || 0;
            const dRev = Number(d.revenue) || 0;
            const aoDeal = String(ao[1] ?? "").trim();
            const dDeal = String(d.deal_name ?? "").trim();
            const aoCode = String(ao[2] ?? "").trim();
            const dCode = String(d.project_code ?? "").trim();
            const aoComp = String(ao[0] ?? "").trim();
            const dComp = String(d.company_name ?? "").trim();
            if (Math.abs(aoRev - dRev) > 0.01 || aoDeal !== dDeal || aoCode !== dCode || aoComp !== dComp) {
              mismatchCount++;
              if (!sample) {
                sample = `row=${d.sheet_row_num} stored=(${dComp}|${dCode}|${dRev}) ao=(${aoComp}|${aoCode}|${aoRev})`;
              }
            }
          }
          if (mismatchCount > 0) {
            return `${c.client_name}: ${mismatchCount} crm_deals_raw vs CRMList mismatch(es) (${sample})`;
          }
          return null;
        } catch (err) {
          return `${c.client_name}: L11 CRMList parity error: ${err?.message || String(err)}`;
        }
      });
      for (const msg of l11PerClient) {
        if (msg) bad.push(msg);
      }
    } catch (err) {
      bad.push(`ALL: L11 fatal: ${err?.message || String(err)}`);
    }
    recordCheck("L11", `Master synthesizer fidelity & crm_deals_raw vs CRMList alignment (${activeClients.length} client(s))`, bad);
  }

  // L12. Full-row 3-FY Bridge SQL tables vs Portal pulse_metric_series parity
  {
    const bad = [];
    try {
      const stmtByClient = new Map();
      for (const r of statements) {
        if (!r?.client_id) continue;
        if (!stmtByClient.has(r.client_id)) stmtByClient.set(r.client_id, []);
        stmtByClient.get(r.client_id).push(r);
      }
      const vatByClient = new Map();
      for (const r of vatRows) {
        if (!r?.client_id) continue;
        if (!vatByClient.has(r.client_id)) vatByClient.set(r.client_id, []);
        vatByClient.get(r.client_id).push(r);
      }
      const cashByClient = new Map();
      for (const r of cashRows) {
        if (!r?.client_id) continue;
        if (!cashByClient.has(r.client_id)) cashByClient.set(r.client_id, []);
        cashByClient.get(r.client_id).push(r);
      }
      const l12PerClient = await mapWithConcurrency(activeClients, liveConcurrency, async (c) => {
        const cached = cachedCalcByClientId.get(c.id) || null;
        const bridgeCal = cached?.result?.bridgeFyCalendar || cached?.result?.fyCalendar || null;
        const yms = (Array.isArray(bridgeCal?.months) ? bridgeCal.months : [])
          .slice(0, 36)
          .map((m) => String(m?.ym || "").trim())
          .filter(Boolean);
        let msRows = [];
        try {
          msRows = await fetchPaginatedMetricSeriesByScopes(sb, c.id, {
            scenarioId: "base",
            scopes: ["performance", "dashboard", "gp_by_pl", "vat", "cashflow"],
            selectCols: "client_id, statement_scope, row_index, period_ym, numeric_value",
            extraFilterFn: yms.length > 0 ? (q) => q.in("period_ym", yms) : null,
          });
        } catch (msErr) {
          return [`${c.client_name}: pulse_metric_series query failed: ${msErr?.message || String(msErr)}`];
        }
        const res = verifyClientMetricSeriesVsBridgeTablesParity({
          clientName: c.client_name,
          bridgeFyCalendar: bridgeCal,
          statementsRows: stmtByClient.get(c.id) || [],
          cashflowLineRows: cashByClient.get(c.id) || [],
          vatScheduleRows: vatByClient.get(c.id) || [],
          metricSeriesRows: msRows,
          tolerance: 0.02,
        });
        return res.ok ? [] : res.violations;
      });
      for (const violations of l12PerClient) {
        for (const v of violations) bad.push(v);
      }
    } catch (err) {
      bad.push(`ALL: L12 fatal: ${err?.message || String(err)}`);
    }
    recordCheck("L12", `3-FY Bridge SQL tables vs Portal pulse_metric_series full-row parity (${activeClients.length} client(s))`, bad);
  }

  console.table(
    checkResults.map((r) => ({
      id: r.id,
      check: r.name,
      status: r.status,
      violations: r.violations,
      firstSample: r.samples[0] || "",
    }))
  );

  if (ghostNotes.length > 0) {
    console.log(`\nℹ️ [L6 info] ${ghostNotes.length} benign empty £0 ghost row_offset=0 row(s) on multi-month fixed retainers:`);
    for (const g of ghostNotes.slice(0, 10)) console.log(`   - ${g}`);
    if (ghostNotes.length > 10) console.log(`   ... and ${ghostNotes.length - 10} more`);
  }

  let anyFail = checkResults.some((r) => r.status !== "PASS");
  for (const r of checkResults) {
    if (r.violations > 0) {
      console.error(`\n❌ [${r.id}] ${r.name} (${r.violations} violation(s)):`);
      for (const s of r.samples) console.error(`   - ${s}`);
      if (r.violations > r.samples.length) {
        console.error(`   ... and ${r.violations - r.samples.length} more`);
      }
    }
  }

  if (opts.full) {
    const activeNamesCsv = activeClients.map((c) => c.client_name).join(",");
    const clientFlag = opts.client ? ["--client", opts.client] : [];
    const childSteps = [
      runChildStep("Phase 9A Parity", ["scripts/verify-phase9a-parity.mjs", "--stage", "all", ...clientFlag]),
      runChildStep("Phase 9B-1 Views Parity", ["scripts/verify-phase9b1-views-parity.mjs", "--clients", activeNamesCsv]),
      runChildStep(
        "Phase 9B-2 Parity",
        opts.client
          ? ["scripts/verify-phase9b2-parity.mjs", "--grid-clients", opts.client, "--recon-clients", opts.client]
          : ["scripts/verify-phase9b2-parity.mjs", "--all-active"]
      ),
      runChildStep("Live Google Sheets Parity", ["scripts/verify-live-sheets-parity.mjs", ...clientFlag]),
    ];
    console.table(childSteps);
    if (childSteps.some((s) => !s.passed)) anyFail = true;
  }

  if (anyFail) {
    process.exitCode = 1;
    console.error("\nSTAGE LIVE FLEET VERIFICATION FAILED.");
  } else {
    console.log(`\nALL STAGE LIVE FLEET CHECKS PASSED across ${activeClients.length} active client(s).`);
  }
}

run()
  .catch((err) => {
    console.error("verify-stage-live-fleet fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.quit) await redisClient.quit();
      else if (redisClient?.destroy) redisClient.destroy();
    } catch { }
    process.exit(process.exitCode || 0);
  });
