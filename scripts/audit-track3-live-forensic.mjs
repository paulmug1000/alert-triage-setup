/**
 * ============================================================================
 * TRACK 3 — 100% READ-ONLY LIVE FORENSIC AUDIT (58 SQL TABLES + 13 CLIENTS)
 * ============================================================================
 * Strictly 100% read-only (`--dry-run` default; ZERO Supabase/Redis/Sheet writes).
 *
 * Audits across all 58 SQL tables and all 13 active clients (plus 12 bridged
 * paired Google Client Sheets):
 *   T3.1  All 58 SQL tables coverage, orphan FK integrity & retired backup URLs
 *   T3.2  Cold full recalc vs stored SQL tables, pulse_calc_dag_states,
 *         pulse_metric_series, pulse_job_period_recognitions, & rollover drift
 *   T3.3  Stored scalar vs stored formula evaluation audit across all input tables
 *   T3.4  Live paired Google Sheet full input-tab & full-output-tab parity +
 *         bridge baseline / layout-map health
 *   T3.5  Schedules, integrations & telemetry health
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/audit-track3-live-forensic.mjs
 *   node --env-file=.env.local scripts/audit-track3-live-forensic.mjs --client "APPTEST"
 *   node --env-file=.env.local scripts/audit-track3-live-forensic.mjs --skip-sheets
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { parseSupabaseMigrationsSchema } from "./lib/supabaseSchemaParser.mjs";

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
    skipSheets: false,
    outFile: path.resolve(process.cwd(), "scratch/track3-forensic-report.json"),
    mdFile: path.resolve(process.cwd(), "scratch/track3-forensic-report.md"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
    else if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--skip-sheets") opts.skipSheets = true;
    else if (a === "--out" && argv[i + 1]) opts.outFile = path.resolve(process.cwd(), argv[++i]);
    else if (a === "--md" && argv[i + 1]) opts.mdFile = path.resolve(process.cwd(), argv[++i]);
  }
  return opts;
}

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const FORMULA_ERR_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!|N\/A|DIV\/0!)/i;
const FORMULA_ERR_ANY_RE = /#(REF!|ERROR!|NAME\?|VALUE!|NUM!|DIV\/0!)/i;

function isBlank(v) {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

function toNumOrNull(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s === "-" || s === "—") return null;
  const isPct = s.endsWith("%");
  const negParen = s.startsWith("(") && s.endsWith(")");
  let clean = (negParen ? s.slice(1, -1) : s).replace(/[£$€,\s%]/g, "");
  if (!clean) return null;
  const n = Number(clean);
  if (!Number.isFinite(n)) return null;
  const signed = negParen ? -n : n;
  return isPct ? signed / 100 : signed;
}

async function fetchPaged(sb, table, selectCols = "*", filterFn = null, orderCol = "id") {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols);
    if (typeof filterFn === "function") q = filterFn(q);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    q = q.range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`fetchPaged(${table}) failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return { rows, error: null };
}

async function countTableRows(sb, table, clientId = null, hasClientId = false) {
  let q = sb.from(table).select("*", { count: "exact", head: true });
  if (hasClientId && clientId) q = q.eq("client_id", clientId);
  const { count, error } = await q;
  if (error) return { count: null, error: error.message };
  return { count: Number(count || 0), error: null };
}

function redactText(str) {
  return String(str || "")
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.iam\.gserviceaccount\.com/gi, "<sa-redacted>");
}

function compareVecs(label, expectedArr, actualArr, { tolerance = 0.02, len = null } = {}) {
  const diffs = [];
  const eArr = Array.isArray(expectedArr) ? expectedArr : [];
  const aArr = Array.isArray(actualArr) ? actualArr : [];
  const n = len ?? Math.max(eArr.length, aArr.length);
  for (let i = 0; i < n; i++) {
    const ev = eArr[i];
    const av = aArr[i];
    const eB = isBlank(ev);
    const aB = isBlank(av);
    if (eB && aB) continue;
    const en = toNumOrNull(ev);
    const an = toNumOrNull(av);
    if (en !== null && an !== null) {
      if (Math.abs(en - an) > tolerance) {
        diffs.push({ loc: `${label}[${i}]`, expected: en, actual: an, diff: Number(Math.abs(en - an).toFixed(4)) });
      }
    } else if (eB && an !== null && Math.abs(an) <= tolerance) {
      continue;
    } else if (aB && en !== null && Math.abs(en) <= tolerance) {
      continue;
    } else if (String(ev ?? "").trim() !== String(av ?? "").trim()) {
      diffs.push({ loc: `${label}[${i}]`, expected: String(ev ?? ""), actual: String(av ?? ""), diff: null });
    }
  }
  return diffs;
}

function isSheetErrToken(v) {
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  if (s.toUpperCase() === "NAN") return "NaN";
  if (s.startsWith("=")) {
    const m = s.match(FORMULA_ERR_ANY_RE);
    return m ? `#${m[1].toUpperCase()}` : null;
  }
  const m = s.match(FORMULA_ERR_RE);
  return m ? `#${m[1].toUpperCase()}` : null;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();

  const [
    { getSupabaseAdmin },
    { getPrimaryRawGoogleClients, withRetry },
    { resolveSupabaseSheetContext, isVirtualSupabaseSheetId, colIdx0ToLetter },
    {
      recalculateClientPureRelational,
      comparePureRelationalWithStored,
      unpackDomainVectorsFromStorage_,
      fetchPaginatedMetricSeriesByScopes,
    },
    { computeJobPeriodRecognitions },
    { evalSafeArithmeticFormula_ },
    { projectRelationalTabsForBridge },
    { getLatestBridgeSourceUpdatedAtMs_ },
    { isClientRecordInSetupMode },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/sheetsClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/calcEngine/jobVectors.js"),
    import("../services/calcEngine/outgoingsCalc.js"),
    import("../services/sheetBridge/sheetBridgeProjector.js"),
    import("../services/clientSheetBridgeService.js"),
    import("../services/masterSyncEngine.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const schema = parseSupabaseMigrationsSchema();
  const allTables = [...schema.tables.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  const [{ rows: allClients, error: cErr }, { rows: setupStates }] = await Promise.all([
    fetchPaged(sb, "clients", "*"),
    fetchPaged(sb, "client_setup_state", "*"),
  ]);
  if (cErr) throw new Error(`Failed loading clients: ${cErr}`);

  const setupByName = new Map((setupStates || []).map((s) => [String(s.client_name || "").trim().toLowerCase(), s]));
  let activeClients = (allClients || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "").trim().toLowerCase();
    return !INACTIVE_STATUSES.has(effStatus) && !isClientRecordInSetupMode(c, setupByName.get(String(c.client_name || "").trim().toLowerCase()));
  });
  activeClients.sort((a, b) => String(a.client_name || "").localeCompare(String(b.client_name || "")));
  if (opts.client) {
    activeClients = activeClients.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
    );
  }
  if (activeClients.length === 0) throw new Error("No active clients matched.");

  const activeIds = activeClients.map((c) => c.id);
  const activeIdSet = new Set(activeIds);
  const clientById = new Map(activeClients.map((c) => [c.id, c]));

  console.log(`\n🔎 Track 3 Forensic Audit starting (${allTables.length} SQL tables, ${activeClients.length} active client(s), skipSheets=${opts.skipSheets})...`);

  // -------------------------------------------------------------------------
  // T3.1: ALL 58 SQL TABLES COVERAGE & RETIRED BACKUP URL CHECK
  // -------------------------------------------------------------------------
  console.log("  [T3.1] Auditing all 58 SQL tables & global hygiene...");
  const tableCountsGlobal = {};
  const tableErrors = [];
  for (const [tbl, cols] of allTables) {
    const res = await countTableRows(sb, tbl, null, false);
    tableCountsGlobal[tbl] = res.count;
    if (res.error) tableErrors.push({ table: tbl, error: res.error });
  }

  // Retired backup URLs / IDs check across DB
  const retiredBackupRefs = [];
  for (const c of allClients || []) {
    const meta = c?.metadata || {};
    for (const k of ["backupSheetUrl", "backup_sheet_url", "backupSheetId", "backup_sheet_id"]) {
      if (meta[k]) retiredBackupRefs.push({ table: "clients.metadata", client: c.client_name, key: k });
    }
  }
  for (const s of setupStates || []) {
    const ov = s?.overview_data || {};
    if (ov.backupSheetUrl || ov.backup_sheet_url || ov.backupSheetId) {
      retiredBackupRefs.push({ table: "client_setup_state.overview_data", client: s.client_name, key: "backupSheetUrl" });
    }
  }
  {
    const { rows: tkiAll } = await fetchPaged(sb, "tenant_key_info", "client_id, client_name, key_info_extra", null, "client_id");
    for (const t of tkiAll || []) {
      const extra = t?.key_info_extra || {};
      if (extra.backupSheetUrl || extra.backup_sheet_url || extra.backupSheetId) {
        retiredBackupRefs.push({ table: "tenant_key_info.key_info_extra", client: t.client_name, key: "backupSheetUrl" });
      }
    }
    const { rows: eomRows } = await fetchPaged(sb, "eom_cycles_and_tasks", "id, work_month_key, client_name, record_type, tasks_payload, report_url");
    for (const e of eomRows || []) {
      const s = JSON.stringify({ tasks_payload: e.tasks_payload, report_url: e.report_url });
      if (/backupSheetUrl|backup_sheet_url|Backup Sheet/i.test(s)) {
        retiredBackupRefs.push({ table: "eom_cycles_and_tasks", client: e.client_name, key: `${e.work_month_key}:${e.record_type}` });
      }
    }
  }

  // Global telemetry & schedule checks (T3.5)
  const [{ rows: sysConfigs }, { rows: syncScheds }, { rows: integrations }] = await Promise.all([
    fetchPaged(sb, "system_config", "key, value, updated_at", null, "key"),
    fetchPaged(sb, "sync_schedules", "id, client_id, client_name, automation_enabled, inv_freq, last_inv_run, inv_status, crm_freq, last_crm_run, crm_status, exp_freq, last_exp_run, exp_status, flags, updated_at"),
    fetchPaged(sb, "tenant_integrations", "id, client_id, client_key, tool, status, tenant_org_name, updated_at"),
  ]);

  const telemetrySummary = {};
  for (const sc of sysConfigs || []) {
    if (
      [
        "system_integrity_telemetry",
        "phase9_burnin_parity_telemetry",
        "client_parity_monitor_state",
        "supabase_cron_clock",
        "api_error_telemetry",
      ].includes(sc.key)
    ) {
      telemetrySummary[sc.key] = { updated_at: sc.updated_at, value: sc.value };
    }
  }

  const scheduleIssues = [];
  const nowMs = Date.now();
  for (const s of syncScheds || []) {
    if (!activeIdSet.has(s.client_id)) continue;
    const flags = s.flags || {};
    const locks = flags.sequence_locks || {};
    for (const [dom, lk] of Object.entries(locks)) {
      if (lk?.locked === true || String(lk?.status || "").toUpperCase() === "YES") {
        const tsMs = Date.parse(lk.updatedAt || lk.lockedAt || "") || 0;
        const ageMins = tsMs ? Math.round((nowMs - tsMs) / 60000) : null;
        if (ageMins === null || ageMins > 30) {
          scheduleIssues.push(`${s.client_name}: stuck sequence_lock.${dom} (ageMins=${ageMins})`);
        }
      }
    }
    for (const [k, st] of [["inv_status", s.inv_status], ["crm_status", s.crm_status], ["exp_status", s.exp_status]]) {
      if (st && /error|fail|blocked/i.test(String(st))) {
        scheduleIssues.push(`${s.client_name}: ${k}=${st}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // PER-CLIENT DEEP AUDIT (T3.1 FKs, T3.2 Calc/DAG/MetricSeries/Recs, T3.3 Formulas, T3.4 Sheets)
  // -------------------------------------------------------------------------
  const { rawSheets, rawDrive } = opts.skipSheets ? { rawSheets: null, rawDrive: null } : getPrimaryRawGoogleClients();
  const clientReports = [];

  for (const client of activeClients) {
    const cid = client.id;
    const cname = client.client_name;
    console.log(`  -> Auditing ${cname}...`);

    const report = {
      clientName: cname,
      clientId: cid,
      orphanFks: [],
      t32_coldRecalcVsStored: { ok: true, diffCount: 0, samples: [] },
      t32_todayRolloverDrift: { ok: true, diffCount: 0, samples: [] },
      t32_dagStateHealth: { ok: true, issues: [], diffsCount: 0, samples: [] },
      t32_metricSeriesParity: { ok: true, storedCount: 0, expectedCount: 0, missing: 0, extra: 0, valueDiffs: 0, samples: [] },
      t32_jobRecognitionsParity: { ok: true, storedCount: 0, expectedCount: 0, missing: 0, extra: 0, valueDiffs: 0, samples: [] },
      t33_formulaScalarAudit: { ok: true, issuesCount: 0, samples: [] },
      t34_sheetParity: {
        skipped: opts.skipSheets || !client.client_sheet_id || isVirtualSupabaseSheetId(client.client_sheet_id),
        inputDiffs: 0,
        outputDiffs: 0,
        bridgeIssues: [],
        inputSamples: [],
        outputSamples: [],
      },
    };

    // Load client relational tables in parallel
    const [
      jobsRes,
      invRes,
      expRes,
      retSeriesRes,
      retPeriodsRes,
      empRes,
      outRes,
      contrRes,
      budRes,
      nbRes,
      cashAdjRes,
      notesRes,
      reconPeriodsRes,
      reconItemsRes,
      reconBreakdownsRes,
      discrepRes,
      crmOvRes,
      layoutMapRes,
      baselineRes,
    ] = await Promise.all([
      fetchPaged(sb, "pulse_jobs", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_job_invoices", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_job_expenses", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_retainer_series", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_retainer_periods", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_employees", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_outgoing_items", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_contractor_entries", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_budget_items", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_nb_to_find", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_cash_adjustments", "*", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_notes", "id, job_id, outgoing_item_id, contractor_entry_id, employee_id", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "bank_recon_periods", "id, month_key, iso_month, is_complete", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "bank_recon_items", "id, period_id, month_key, matched_entity_type, matched_entity_id", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_bank_recon_breakdowns", "id, period_id, month_key, matched_entity_type, matched_entity_id", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_discrepancies", "id, domain, entity_type, job_id, job_invoice_id, job_expense_id, outgoing_item_id, contractor_entry_id, retainer_period_id", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_crm_overrides", "id, job_id, project_code", (q) => q.eq("client_id", cid)),
      fetchPaged(sb, "pulse_sheet_bridge_layout_map", "id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num, row_offset, slot_index, needs_repack", (q) => q.eq("client_id", cid)),
      sb.from("pulse_sheet_bridge_baselines").select("*").eq("client_id", cid).maybeSingle(),
    ]);
    if (baselineRes?.error) {
      throw new Error(`Failed loading pulse_sheet_bridge_baselines for ${cname}: ${baselineRes.error.message}`);
    }

    const jobs = jobsRes.rows || [];
    const invoices = invRes.rows || [];
    const expenses = expRes.rows || [];
    const retSeries = retSeriesRes.rows || [];
    const retPeriods = retPeriodsRes.rows || [];
    const employees = empRes.rows || [];
    const outgoingItems = outRes.rows || [];
    const contractorEntries = contrRes.rows || [];
    const budgetItems = budRes.rows || [];
    const nbRows = nbRes.rows || [];
    const cashAdjustments = cashAdjRes.rows || [];

    // T3.1 Orphan FK checks
    const jobIds = new Set(jobs.map((j) => j.id));
    const seriesIds = new Set(retSeries.map((s) => s.id));
    const outIds = new Set(outgoingItems.map((o) => o.id));
    const invIds = new Set(invoices.map((i) => i.id));
    const expIds = new Set(expenses.map((e) => e.id));
    const empIds = new Set(employees.map((e) => e.id));
    const contrIds = new Set(contractorEntries.map((c) => c.id));
    const retPeriodIds = new Set(retPeriods.map((p) => p.id));
    const reconPeriodIds = new Set((reconPeriodsRes.rows || []).map((p) => p.id));

    const addOrphan = (msg) => report.orphanFks.push(msg);

    for (const inv of invoices) {
      if (inv.job_id && !jobIds.has(inv.job_id)) addOrphan(`pulse_job_invoices ${inv.id}: missing job_id ${inv.job_id}`);
    }
    for (const exp of expenses) {
      if (exp.job_id && !jobIds.has(exp.job_id)) addOrphan(`pulse_job_expenses ${exp.id}: missing job_id ${exp.job_id}`);
    }
    for (const rp of retPeriods) {
      if (rp.job_id && !jobIds.has(rp.job_id)) addOrphan(`pulse_retainer_periods ${rp.id}: missing job_id ${rp.job_id}`);
      if (rp.retainer_series_id && !seriesIds.has(rp.retainer_series_id)) addOrphan(`pulse_retainer_periods ${rp.id}: missing series_id ${rp.retainer_series_id}`);
    }
    for (const j of jobs) {
      if (j.retainer_series_id && !seriesIds.has(j.retainer_series_id)) addOrphan(`pulse_jobs ${j.id}: missing retainer_series_id ${j.retainer_series_id}`);
    }
    for (const ce of contractorEntries) {
      if (ce.outgoing_item_id && !outIds.has(ce.outgoing_item_id)) addOrphan(`pulse_contractor_entries ${ce.id}: missing outgoing_item_id ${ce.outgoing_item_id}`);
    }
    for (const n of notesRes.rows || []) {
      if (n.job_id && !jobIds.has(n.job_id)) addOrphan(`pulse_notes ${n.id}: missing job_id ${n.job_id}`);
      if (n.outgoing_item_id && !outIds.has(n.outgoing_item_id)) addOrphan(`pulse_notes ${n.id}: missing outgoing_item_id ${n.outgoing_item_id}`);
      if (n.contractor_entry_id && !contrIds.has(n.contractor_entry_id)) addOrphan(`pulse_notes ${n.id}: missing contractor_entry_id ${n.contractor_entry_id}`);
      if (n.employee_id && !empIds.has(n.employee_id)) addOrphan(`pulse_notes ${n.id}: missing employee_id ${n.employee_id}`);
    }
    for (const bri of reconItemsRes.rows || []) {
      if (bri.period_id && !reconPeriodIds.has(bri.period_id)) addOrphan(`bank_recon_items ${bri.id}: missing period_id ${bri.period_id}`);
    }
    for (const brb of reconBreakdownsRes.rows || []) {
      if (brb.period_id && !reconPeriodIds.has(brb.period_id)) addOrphan(`pulse_bank_recon_breakdowns ${brb.id}: missing period_id ${brb.period_id}`);
    }
    for (const ov of crmOvRes.rows || []) {
      if (ov.job_id && !jobIds.has(ov.job_id)) addOrphan(`pulse_crm_overrides ${ov.id}: missing job_id ${ov.job_id}`);
    }
    for (const d of discrepRes.rows || []) {
      if (d.job_id && !jobIds.has(d.job_id)) addOrphan(`pulse_discrepancies ${d.id}: missing job_id ${d.job_id}`);
      if (d.job_invoice_id && !invIds.has(d.job_invoice_id)) addOrphan(`pulse_discrepancies ${d.id}: missing job_invoice_id ${d.job_invoice_id}`);
      if (d.job_expense_id && !expIds.has(d.job_expense_id)) addOrphan(`pulse_discrepancies ${d.id}: missing job_expense_id ${d.job_expense_id}`);
      if (d.outgoing_item_id && !outIds.has(d.outgoing_item_id)) addOrphan(`pulse_discrepancies ${d.id}: missing outgoing_item_id ${d.outgoing_item_id}`);
      if (d.contractor_entry_id && !contrIds.has(d.contractor_entry_id)) addOrphan(`pulse_discrepancies ${d.id}: missing contractor_entry_id ${d.contractor_entry_id}`);
      if (d.retainer_period_id && !retPeriodIds.has(d.retainer_period_id)) addOrphan(`pulse_discrepancies ${d.id}: missing retainer_period_id ${d.retainer_period_id}`);
    }
    for (const lm of layoutMapRes.rows || []) {
      if (lm.entity_type === "job" && !jobIds.has(lm.entity_id)) {
        addOrphan(`pulse_sheet_bridge_layout_map ${lm.id} (job): missing entity_id ${lm.entity_id}`);
      } else if (lm.entity_type === "invoice" && !invIds.has(lm.entity_id)) {
        addOrphan(`pulse_sheet_bridge_layout_map ${lm.id} (invoice): missing entity_id ${lm.entity_id}`);
      } else if (lm.entity_type === "expense" && !expIds.has(lm.entity_id)) {
        addOrphan(`pulse_sheet_bridge_layout_map ${lm.id} (expense): missing entity_id ${lm.entity_id}`);
      }
    }

    // -----------------------------------------------------------------------
    // T3.2: Cold full recalc vs stored SQL, DAG state, metric_series, job_recognitions
    // -----------------------------------------------------------------------
    try {
      const [{ inputs, result: coldStoredDate }, { result: coldToday }] = await Promise.all([
        recalculateClientPureRelational({
          clientId: cid,
          clientName: cname,
          persist: false,
          rollingHorizon: true,
          useStoredRollupDate: true,
          dirtyDomains: null,
        }),
        recalculateClientPureRelational({
          clientId: cid,
          clientName: cname,
          persist: false,
          rollingHorizon: true,
          useStoredRollupDate: false,
          dirtyDomains: null,
        }),
      ]);

      // Compare cold (stored rollup date) vs stored SQL tables
      const cmpStored = comparePureRelationalWithStored({ inputs, result: coldStoredDate, tolerance: 0.01 });
      if (!cmpStored.ok) {
        report.t32_coldRecalcVsStored = {
          ok: false,
          diffCount: cmpStored.diffCount,
          samples: cmpStored.diffs.slice(0, 10),
        };
      }

      // Compare cold (today's date) vs stored SQL tables (detects un-rolled pipeline/horizon dates!)
      const cmpToday = comparePureRelationalWithStored({ inputs, result: coldToday, tolerance: 0.01 });
      if (!cmpToday.ok) {
        report.t32_todayRolloverDrift = {
          ok: false,
          diffCount: cmpToday.diffCount,
          samples: cmpToday.diffs.slice(0, 10),
        };
      }

      // Audit pulse_calc_dag_states
      const dag = inputs._dagState;
      if (!dag) {
        report.t32_dagStateHealth.ok = false;
        report.t32_dagStateHealth.issues.push("Missing pulse_calc_dag_states row");
      } else {
        const dv = unpackDomainVectorsFromStorage_(dag.domain_vectors);
        if (!dv) {
          report.t32_dagStateHealth.ok = false;
          report.t32_dagStateHealth.issues.push("Failed to unpack domain_vectors");
        } else {
          const dagDiffs = [];
          if (String(dv.fyStartIso || "") !== String(coldStoredDate.fyCalendar?.fyStartIso || "")) {
            dagDiffs.push({ loc: "fyStartIso", expected: coldStoredDate.fyCalendar?.fyStartIso, actual: dv.fyStartIso });
          }
          if (Number(dv.totalMonths || 0) !== Number(coldStoredDate.fyCalendar?.months?.length || 0)) {
            dagDiffs.push({ loc: "totalMonths", expected: coldStoredDate.fyCalendar?.months?.length, actual: dv.totalMonths });
          }
          // Check calcsRollups
          const calcsFields = [
            "confirmed_revenue", "confirmed_net_income", "confirmed_direct_costs",
            "pipeline_revenue", "pipeline_income", "pipeline_direct_costs",
            "confirmed_cash_in", "pipeline_cash_in", "confirmed_direct_costs_out", "pipeline_direct_costs_out",
          ];
          for (let m = 0; m < (coldStoredDate.calcsRollups?.length || 0); m++) {
            const exp = coldStoredDate.calcsRollups[m];
            const act = dv.calcsRollups?.[m];
            if (!act) {
              dagDiffs.push({ loc: `calcsRollups[${m}]`, expected: "present", actual: "missing" });
              continue;
            }
            for (const f of calcsFields) {
              if (Math.abs(Number(exp[f] || 0) - Number(act[f] || 0)) > 0.02) {
                dagDiffs.push({ loc: `calcsRollups[${m}].${f}`, expected: exp[f], actual: act[f] });
              }
            }
          }
          // Check statement & cash & vat rows in DAG vs cold
          for (const [label, expMap, actMap] of [
            ["perf", coldStoredDate.performanceResult?.rows, dv.performanceResult?.rows],
            ["dash", coldStoredDate.dashboardResult?.rows, dv.dashboardResult?.rows],
            ["gp", coldStoredDate.gpByPlResult?.rows, dv.gpByPlResult?.rows],
            ["vat", coldStoredDate.vatResult?.rows, dv.vatResult?.rows],
            ["cash", coldStoredDate.cashResult?.rows, dv.cashResult?.rows],
            ["year0", coldStoredDate.year0Result?.rows, dv.year0Result?.rows],
          ]) {
            const keys = new Set([...Object.keys(expMap || {}), ...Object.keys(actMap || {})]);
            for (const rk of keys) {
              if (!/^R\d+$/.test(rk)) continue;
              const d = compareVecs(`dag.${label}.${rk}`, expMap?.[rk], actMap?.[rk]);
              if (d.length > 0) dagDiffs.push(...d.slice(0, 5));
            }
          }
          // Check outgoings & salaries in DAG vs cold
          for (const [rk, expArr] of Object.entries(coldStoredDate.outgoingsResult || {})) {
            if (!/^R\d+$/.test(rk) || !Array.isArray(expArr)) continue;
            const d = compareVecs(`dag.outg.${rk}`, expArr, dv.outgoingsResult?.[rk]);
            if (d.length > 0) dagDiffs.push(...d.slice(0, 3));
          }
          if (dagDiffs.length > 0) {
            report.t32_dagStateHealth.ok = false;
            report.t32_dagStateHealth.diffsCount = dagDiffs.length;
            report.t32_dagStateHealth.samples = dagDiffs.slice(0, 10);
          }
        }
      }

      // Audit pulse_metric_series vs stored statements/cash/vat/year0 & cold recalc
      const scopes = ["performance", "dashboard", "gp_by_pl", "vat", "cashflow", "year0", "budget", "calcs"];
      const storedSeries = await fetchPaginatedMetricSeriesByScopes(sb, cid, {
        scenarioId: "base",
        scopes,
        selectCols: "id, statement_scope, metric_key, product_line_key, period_ym, row_index, numeric_value, text_value",
      });
      report.t32_metricSeriesParity.storedCount = storedSeries.length;
      const msMap = new Map();
      for (const r of storedSeries) {
        msMap.set(`${r.statement_scope}::${r.metric_key}::${r.product_line_key || ""}::${r.period_ym}`, r);
      }
      const fyMonths = coldStoredDate.fyCalendar?.months || [];
      const msDiffs = [];
      const checkScopeRows = (scope, rowsObj) => {
        for (const [rKey, arrN] of Object.entries(rowsObj || {})) {
          if (!/^R\d+$/.test(rKey) || !Array.isArray(arrN)) continue;
          for (let m = 0; m < fyMonths.length; m++) {
            const ym = fyMonths[m]?.ym;
            const v = arrN[m];
            if (!ym || isBlank(v)) continue;
            const k = `${scope}::${rKey}::::${ym}`;
            const sr = msMap.get(k);
            if (!sr) {
              report.t32_metricSeriesParity.missing++;
              if (msDiffs.length < 10) msDiffs.push({ loc: k, expected: v, actual: "<missing>" });
              continue;
            }
            const en = toNumOrNull(v);
            const an = sr.numeric_value !== null && sr.numeric_value !== undefined ? Number(sr.numeric_value) : null;
            if (en !== null && an !== null) {
              if (Math.abs(en - an) > 0.02) {
                report.t32_metricSeriesParity.valueDiffs++;
                if (msDiffs.length < 10) msDiffs.push({ loc: k, expected: en, actual: an });
              }
            } else if (en === null && String(v).trim() !== String(sr.text_value ?? "").trim()) {
              report.t32_metricSeriesParity.valueDiffs++;
              if (msDiffs.length < 10) msDiffs.push({ loc: k, expected: String(v), actual: String(sr.text_value ?? "") });
            }
          }
        }
      };
      checkScopeRows("performance", coldStoredDate.performanceResult?.rows);
      checkScopeRows("dashboard", coldStoredDate.dashboardResult?.rows);
      checkScopeRows("gp_by_pl", coldStoredDate.gpByPlResult?.rows);
      checkScopeRows("vat", coldStoredDate.vatResult?.rows);
      checkScopeRows("cashflow", coldStoredDate.cashResult?.rows);
      if (report.t32_metricSeriesParity.missing > 0 || report.t32_metricSeriesParity.valueDiffs > 0) {
        report.t32_metricSeriesParity.ok = false;
        report.t32_metricSeriesParity.samples = msDiffs;
      }

      // Audit pulse_job_period_recognitions vs computeJobPeriodRecognitions
      const { rows: storedRecs } = await fetchPaged(
        sb,
        "pulse_job_period_recognitions",
        "id, job_id, period_ym, tab_type, product_line_key, is_retainer, recognised_revenue, recognised_net_income, recognised_direct_cost, unweighted_revenue, booked_revenue, booked_income, recharged_amount, invoiced_raised, invoiced_cash, expense_cash, output_vat_invoiced, input_vat_cost_rec, output_vat_cash_in, input_vat_cost_paid",
        (q) => q.eq("client_id", cid).eq("scenario_id", "base")
      );
      const expectedRecs = computeJobPeriodRecognitions({
        confirmedVectors: coldStoredDate.confirmedVectors,
        pipelineVectors: coldStoredDate.pipelineVectors,
        confirmedJobs: inputs.jobs,
        confirmedInvoices: inputs.invoices,
        tenantKeyInfo: coldStoredDate.tenantKeyInfo,
        fyCalendar: coldStoredDate.fyCalendar,
      });
      report.t32_jobRecognitionsParity.storedCount = (storedRecs || []).length;
      report.t32_jobRecognitionsParity.expectedCount = expectedRecs.length;
      const storedRecMap = new Map((storedRecs || []).map((r) => [`${r.job_id}::${r.period_ym}`, r]));
      const expectedRecMap = new Map(expectedRecs.map((r) => [`${r.job_id}::${r.period_ym}`, r]));
      const recDiffs = [];
      for (const r of storedRecs || []) {
        if (r.job_id && !jobIds.has(r.job_id)) addOrphan(`pulse_job_period_recognitions ${r.id}: missing job_id ${r.job_id}`);
      }
      const REC_NUM_COLS = [
        "recognised_revenue", "recognised_net_income", "recognised_direct_cost", "unweighted_revenue",
        "booked_revenue", "booked_income", "recharged_amount", "invoiced_raised", "invoiced_cash",
        "expense_cash", "output_vat_invoiced", "input_vat_cost_rec", "output_vat_cash_in", "input_vat_cost_paid",
      ];
      for (const [k, exp] of expectedRecMap.entries()) {
        const act = storedRecMap.get(k);
        if (!act) {
          report.t32_jobRecognitionsParity.missing++;
          if (recDiffs.length < 10) recDiffs.push({ loc: k, issue: "missing_in_db" });
          continue;
        }
        for (const col of REC_NUM_COLS) {
          if (Math.abs(Number(exp[col] || 0) - Number(act[col] || 0)) > 0.02) {
            report.t32_jobRecognitionsParity.valueDiffs++;
            if (recDiffs.length < 10) recDiffs.push({ loc: `${k}.${col}`, expected: exp[col], actual: act[col] });
          }
        }
      }
      for (const k of storedRecMap.keys()) {
        if (!expectedRecMap.has(k)) {
          report.t32_jobRecognitionsParity.extra++;
          if (recDiffs.length < 10) recDiffs.push({ loc: k, issue: "extra_in_db" });
        }
      }
      if (
        report.t32_jobRecognitionsParity.missing > 0 ||
        report.t32_jobRecognitionsParity.extra > 0 ||
        report.t32_jobRecognitionsParity.valueDiffs > 0
      ) {
        report.t32_jobRecognitionsParity.ok = false;
        report.t32_jobRecognitionsParity.samples = recDiffs;
      }
    } catch (calcErr) {
      report.t32_coldRecalcVsStored = { ok: false, diffCount: 1, samples: [{ error: calcErr?.message || String(calcErr) }] };
    }

    // -----------------------------------------------------------------------
    // T3.3: Stored scalar vs stored formula evaluation audit
    // -----------------------------------------------------------------------
    const addFormulaIssue = (msg) => {
      report.t33_formulaScalarAudit.issuesCount++;
      report.t33_formulaScalarAudit.ok = false;
      if (report.t33_formulaScalarAudit.samples.length < 15) {
        report.t33_formulaScalarAudit.samples.push(msg);
      }
    };

    const scanFormulaMap = (label, mapObj) => {
      if (!mapObj || typeof mapObj !== "object") return;
      for (const [k, v] of Object.entries(mapObj)) {
        if (k.startsWith("fg:") || k === "_computed") continue;
        const tok = isSheetErrToken(v);
        if (tok) addFormulaIssue(`${label}[${k}] has ${tok}: ${String(v).slice(0, 80)}`);
      }
    };

    for (const j of jobs) {
      scanFormulaMap(`job(${j.tab_type}:${j.sheet_row_num || j.id.slice(0, 8)}).field_formulas`, j.field_formulas);
      scanFormulaMap(`job(${j.tab_type}:${j.sheet_row_num || j.id.slice(0, 8)}).custom_formulas`, j.custom_formulas);
      scanFormulaMap(`job(${j.tab_type}:${j.sheet_row_num || j.id.slice(0, 8)}).semantic_formulas`, j.semantic_formulas);
      if (j.is_job_costing && j.jc_job_revenue !== null && j.jc_job_revenue !== undefined) {
        const rev = Number(j.revenue || 0);
        const jcRev = Number(j.jc_job_revenue || 0);
        if (Math.abs(rev - jcRev) > 0.02 && !j.field_formulas?.revenue && !j.semantic_formulas?.revenue) {
          addFormulaIssue(`job ${j.id.slice(0, 8)} (${j.job_name}): revenue=${rev} !== jc_job_revenue=${jcRev}`);
        }
      }
    }
    for (const inv of invoices) {
      scanFormulaMap(`inv(${inv.id.slice(0, 8)}).field_formulas`, inv.field_formulas);
      if (typeof inv.invoice_ref === "string" && inv.invoice_ref.trim().startsWith("=")) {
        addFormulaIssue(`inv(${inv.id.slice(0, 8)}).invoice_ref leaked '=': ${inv.invoice_ref}`);
      }
    }
    for (const exp of expenses) {
      scanFormulaMap(`exp(${exp.id.slice(0, 8)}).field_formulas`, exp.field_formulas);
      if (typeof exp.description === "string" && exp.description.trim().startsWith("=")) {
        addFormulaIssue(`exp(${exp.id.slice(0, 8)}).description leaked '='`);
      }
    }
    for (const o of outgoingItems) {
      scanFormulaMap(`outgoing(${o.sheet_row_num || o.id.slice(0, 8)}).custom_formulas`, o.custom_formulas);
      scanFormulaMap(`outgoing(${o.sheet_row_num || o.id.slice(0, 8)}).field_formulas`, o.field_formulas);
      // Check arithmetic formulas vs stored monthly_ym_amounts / monthly_amounts
      const ff = o.field_formulas || {};
      const ymAmt = o.monthly_ym_amounts || {};
      for (const [fk, fStr] of Object.entries(ff)) {
        if (!fk.startsWith("ym:") || typeof fStr !== "string" || !fStr.trim().startsWith("=")) continue;
        const ym = fk.slice(3);
        const ev = evalSafeArithmeticFormula_(fStr);
        if (ev !== null && Object.prototype.hasOwnProperty.call(ymAmt, ym)) {
          const sv = toNumOrNull(ymAmt[ym]);
          if (sv !== null && Math.abs(ev - sv) > 0.02) {
            addFormulaIssue(`outgoing(${o.name}) ${ym}: formula=${fStr} eval=${ev} vs stored=${sv}`);
          }
        }
      }
    }
    for (const e of employees) {
      scanFormulaMap(`emp(${e.employee_name || e.id.slice(0, 8)}).custom_formulas`, e.custom_formulas);
      scanFormulaMap(`emp(${e.employee_name || e.id.slice(0, 8)}).field_formulas`, e.field_formulas);
    }
    for (const b of budgetItems) {
      scanFormulaMap(`budget(${b.name || b.id.slice(0, 8)}).custom_formulas`, b.custom_formulas);
      scanFormulaMap(`budget(${b.name || b.id.slice(0, 8)}).field_formulas`, b.field_formulas);
      const ff = b.field_formulas || {};
      const ymVals = b.monthly_ym_values || {};
      for (const [fk, fStr] of Object.entries(ff)) {
        if (!fk.startsWith("ym:") || typeof fStr !== "string" || !fStr.trim().startsWith("=")) continue;
        const ym = fk.slice(3);
        const ev = evalSafeArithmeticFormula_(fStr);
        if (ev !== null && Object.prototype.hasOwnProperty.call(ymVals, ym)) {
          const sv = toNumOrNull(ymVals[ym]);
          if (sv !== null && Math.abs(ev - sv) > 0.02) {
            addFormulaIssue(`budget(${b.name}) ${ym}: formula=${fStr} eval=${ev} vs stored=${sv}`);
          }
        }
      }
    }
    for (const nb of nbRows) {
      scanFormulaMap("nb_to_find.custom_formulas", nb.custom_formulas);
      scanFormulaMap("nb_to_find.field_formulas", nb.field_formulas);
    }
    for (const ce of contractorEntries) {
      if (ce.custom_formula && String(ce.custom_formula).trim().startsWith("=")) {
        addFormulaIssue(`contractor_entry(${ce.id.slice(0, 8)}).custom_formula starts with '='`);
      }
      if (ce.custom_formula && !String(ce.custom_formula).trim().startsWith("=")) {
        const ev = evalSafeArithmeticFormula_(`=${ce.custom_formula}`);
        if (ev !== null && Math.abs(ev - Number(ce.amount || 0)) > 0.02) {
          addFormulaIssue(`contractor_entry(${ce.id.slice(0, 8)}): expr=${ce.custom_formula} eval=${ev} vs amount=${ce.amount}`);
        }
      }
    }
    for (const ca of cashAdjustments) {
      const tok = isSheetErrToken(ca.formula);
      if (tok) addFormulaIssue(`cash_adj(R${ca.sheet_row_num} ${ca.period_ym}): ${tok} in formula`);
      if (typeof ca.formula === "string" && ca.formula.trim().startsWith("=")) {
        const ev = evalSafeArithmeticFormula_(ca.formula);
        if (ev !== null && ca.numeric_value !== null && ca.numeric_value !== undefined) {
          if (Math.abs(ev - Number(ca.numeric_value)) > 0.02) {
            addFormulaIssue(`cash_adj(R${ca.sheet_row_num} ${ca.period_ym}): formula=${ca.formula} eval=${ev} vs numeric_value=${ca.numeric_value}`);
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // T3.4: Live Paired Google Sheet Input-Tab & Full-Output-Tab Parity + Bridge Health
    // -----------------------------------------------------------------------
    const bl = baselineRes?.data || null;
    const bridgeState = client?.metadata?.sheet_bridge_state || {};
    const bridgeMode = String(client?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    if (!report.t34_sheetParity.skipped && bridgeMode === "live") {
      if (bridgeState.lastError) {
        report.t34_sheetParity.bridgeIssues.push(`bridge lastError: ${bridgeState.lastError}`);
      }
      const pendingOps = Array.isArray(bl?.tabs?.__pending_structural_ops) ? bl.tabs.__pending_structural_ops : [];
      if (pendingOps.length > 0) {
        report.t34_sheetParity.bridgeIssues.push(`${pendingOps.length} pending structural ops in baseline`);
      }
      const repackCount = (layoutMapRes.rows || []).filter((r) => r.needs_repack).length;
      if (repackCount > 0) {
        report.t34_sheetParity.bridgeIssues.push(`${repackCount} layout_map rows have needs_repack=true`);
      }

      try {
        const ctx = await resolveSupabaseSheetContext({ clientName: cname });
        const latestSourceMs = await getLatestBridgeSourceUpdatedAtMs_(sb, ctx);
        const lastOutMs = Math.max(
          Date.parse(bridgeState.lastOutboundAt || "") || 0,
          Date.parse(bridgeState.lastOutboundCheckedAt || "") || 0
        );
        const bridgePending =
          !bridgeState.lastError &&
          Number.isFinite(latestSourceMs) &&
          latestSourceMs > 0 &&
          (!Number.isFinite(lastOutMs) || latestSourceMs > lastOutMs + 60000);
        if (bridgePending) {
          report.t34_sheetParity.bridgeIssues.push(
            `outbound bridge pending (latestSource=${new Date(latestSourceMs).toISOString()} > lastOutbound=${lastOutMs ? new Date(lastOutMs).toISOString() : "none"})`
          );
        }

        // Check Drive version
        try {
          const dResp = await withRetry(
            () => rawDrive.files.get({ fileId: client.client_sheet_id, fields: "version", supportsAllDrives: true }),
            3
          );
          const liveVer = String(dResp?.data?.version || "");
          if (bl?.drive_version && liveVer && String(bl.drive_version) !== liveVer) {
            report.t34_sheetParity.bridgeIssues.push(`drive_version mismatch (baseline=${bl.drive_version}, live=${liveVer})`);
          }
        } catch {}

        const metaResp = await withRetry(
          () =>
            rawSheets.spreadsheets.get({
              spreadsheetId: client.client_sheet_id,
              fields: "sheets(properties(title,gridProperties(rowCount,columnCount)))",
            }),
          4
        );
        const tabProps = new Map();
        for (const s of metaResp?.data?.sheets || []) {
          const t = s?.properties?.title;
          if (t) {
            tabProps.set(t, {
              rows: Number(s.properties?.gridProperties?.rowCount || 1000),
              cols: Number(s.properties?.gridProperties?.columnCount || 50),
            });
          }
        }

        const tabsToCheck = [
          "Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind", "KeyInfo",
          "Performance", "Dashboard", "GPbyPL", "VAT", "Cash", "Year0Data",
        ].filter((t) => tabProps.has(t));
        const projected = await projectRelationalTabsForBridge(ctx, tabsToCheck, {
          includeNotes: false,
          valuesOnly: true,
        });

        const maxConfRow = Math.max(300, ...jobs.filter((j) => j.tab_type !== "pipeline").map((j) => Number(j.sheet_row_num || 0) + Number(j.sheet_child_row_count || 0) + 10));
        const maxPipeRow = Math.max(150, ...jobs.filter((j) => j.tab_type === "pipeline").map((j) => Number(j.sheet_row_num || 0) + Number(j.sheet_child_row_count || 0) + 10));
        const desiredRanges = {
          Confirmed: { maxR: Math.min(5000, maxConfRow), colLet: "DF", maxC: 110 },
          Pipeline: { maxR: Math.min(2000, maxPipeRow), colLet: "DF", maxC: 110 },
          Outgoings: { maxR: 305, colLet: "AX", maxC: 50 },
          Salaries: { maxR: 368, colLet: "JI", maxC: 269 },
          Budget: { maxR: 255, colLet: "AX", maxC: 50 },
          NBtoFind: { maxR: 26, colLet: "AX", maxC: 50 },
          KeyInfo: { maxR: 40, colLet: "R", maxC: 18 },
          Performance: { maxR: 83, colLet: "AX", maxC: 50 },
          Dashboard: { maxR: 54, colLet: "AX", maxC: 50 },
          GPbyPL: { maxR: 201, colLet: "AX", maxC: 50 },
          VAT: { maxR: 35, colLet: "AX", maxC: 50 },
          Cash: { maxR: 76, colLet: "AK", maxC: 37 },
          Year0Data: { maxR: 60, colLet: "T", maxC: 20 },
        };
        const ranges = tabsToCheck.map((t) => {
          const spec = desiredRanges[t];
          const p = tabProps.get(t);
          const rLim = Math.min(spec.maxR, p.rows);
          const cLim = Math.min(spec.maxC, p.cols);
          return `'${t}'!A1:${colIdx0ToLetter(cLim - 1)}${rLim}`;
        });

        const batchResp = await withRetry(
          () =>
            rawSheets.spreadsheets.values.batchGet({
              spreadsheetId: client.client_sheet_id,
              ranges,
              valueRenderOption: "UNFORMATTED_VALUE",
            }),
          4
        );
        const liveByTab = {};
        tabsToCheck.forEach((t, idx) => {
          liveByTab[t] = batchResp?.data?.valueRanges?.[idx]?.values || [];
        });

        const addSheetDiff = (isInput, tab, r1, c0, exp, act) => {
          const item = {
            kind: isInput ? "input" : "output",
            cell: `${tab}!${colIdx0ToLetter(c0)}${r1}`,
            sheet: exp,
            db: act,
          };
          if (isInput) {
            report.t34_sheetParity.inputDiffs++;
            if (report.t34_sheetParity.inputSamples.length < 20) {
              report.t34_sheetParity.inputSamples.push(item);
            }
          } else {
            report.t34_sheetParity.outputDiffs++;
            if (report.t34_sheetParity.outputSamples.length < 20) {
              report.t34_sheetParity.outputSamples.push(item);
            }
          }
        };

        const normDateLike = (v) => {
          if (typeof v === "number" && v > 30000 && v < 80000) {
            return Math.trunc(v);
          }
          if (typeof v === "string") {
            const s = v.trim();
            const m = s.match(/^(\d{1,2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}|\d{4})$/i);
            if (m) {
              const mons = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
              const mo = mons.indexOf(m[2].toLowerCase());
              let yr = Number(m[3]);
              if (yr < 100) yr += 2000;
              if (mo >= 0) return Math.round((Date.UTC(yr, mo, Number(m[1])) - Date.UTC(1899, 11, 30)) / 86400000);
            }
          }
          return null;
        };

        const cmpCells = (isInput, tab, sGrid, rGrid, row1List, col0List) => {
          for (const r1 of row1List) {
            const r0 = r1 - 1;
            const sRow = sGrid[r0] || [];
            const rRow = rGrid[r0] || [];
            for (const c0 of col0List) {
              const sv = sRow[c0];
              const rv = rRow[c0];
              if (isBlank(sv) && isBlank(rv)) continue;
              if (typeof sv === "string" && /^#DIV\/0!/i.test(sv.trim()) && (isBlank(rv) || toNumOrNull(rv) === 0)) continue;
              if (typeof sv !== "number" || typeof rv !== "number") {
                const sd = normDateLike(sv);
                const rd = normDateLike(rv);
                if (sd !== null && rd !== null) {
                  if (sd !== rd) addSheetDiff(isInput, tab, r1, c0, sv, rv);
                  continue;
                }
              }
              const sn = toNumOrNull(sv);
              const rn = toNumOrNull(rv);
              if (sn !== null && rn !== null) {
                if (Math.abs(sn - rn) > 0.02) addSheetDiff(isInput, tab, r1, c0, sn, rn);
              } else if (isBlank(sv) && rn !== null && Math.abs(rn) <= 0.02) {
                continue;
              } else if (isBlank(rv) && sn !== null && Math.abs(sn) <= 0.02) {
                continue;
              } else {
                const ss = String(sv ?? "").trim();
                const rs = String(rv ?? "").trim();
                if (ss !== rs) addSheetDiff(isInput, tab, r1, c0, ss, rs);
              }
            }
          }
        };

        const STMT_COLS = [];
        for (let fy = 0; fy < 3; fy++) {
          for (let m = 0; m < 12; m++) STMT_COLS.push(6 + fy * 15 + m);
        }
        STMT_COLS.push(19, 34, 49);

        // Input tabs parity:
        // 1. Confirmed & Pipeline key columns (A, B, C, G, K, L, M, AK, plus invoice/expense slot amounts)
        for (const jTab of ["Confirmed", "Pipeline"]) {
          if (!tabProps.has(jTab)) continue;
          const sG = liveByTab[jTab] || [];
          const rG = projected[jTab]?.values_grid || [];
          const maxR = Math.max(sG.length, rG.length);
          const checkCols = jTab === "Confirmed"
            ? [0, 1, 2, 6, 10, 11, 12, 36, 44, 49, 54, 59]
            : [0, 1, 2, 6, 10, 11, 12, 36, 42, 47, 52, 57];
          const activeRows = [];
          for (let r0 = 2; r0 < maxR; r0++) {
            if (!isBlank(sG[r0]?.[0]) || !isBlank(sG[r0]?.[1]) || !isBlank(rG[r0]?.[0]) || !isBlank(rG[r0]?.[1])) {
              activeRows.push(r0 + 1);
            }
          }
          cmpCells(true, jTab, sG, rG, activeRows, checkCols);
        }

        // 2. Outgoings (rows 13..226, cols A..E + 36 monthly cols + R243/R304/R305)
        if (tabProps.has("Outgoings")) {
          const sG = liveByTab.Outgoings || [];
          const rG = projected.Outgoings?.values_grid || [];
          const outCols = [0, 1, 2, 3, 4, ...STMT_COLS.filter((c) => c !== 19 && c !== 34 && c !== 49)];
          const outRows = [];
          for (let r1 = 13; r1 <= 226; r1++) {
            const r0 = r1 - 1;
            if (!isBlank(sG[r0]?.[0]) || !isBlank(rG[r0]?.[0])) outRows.push(r1);
          }
          outRows.push(243, 304, 305);
          cmpCells(true, "Outgoings", sG, rG, outRows, outCols);
        }

        // 3. Salaries (rows 4..53 A..I + effective R304..353 monthly base salary cols)
        if (tabProps.has("Salaries")) {
          const sG = liveByTab.Salaries || [];
          const rG = projected.Salaries?.values_grid || [];
          const empRows = [];
          const effRows = [];
          for (let r1 = 4; r1 <= 53; r1++) {
            const r0 = r1 - 1;
            if (!isBlank(sG[r0]?.[0]) || !isBlank(rG[r0]?.[0])) {
              empRows.push(r1);
              effRows.push(r1 + 300);
            }
          }
          cmpCells(true, "Salaries", sG, rG, empRows, [0, 1, 2, 3, 6]);
          const salEffCols = [];
          for (let m = 0; m < 36; m++) {
            const b = 11 + m * 7;
            salEffCols.push(b, b + 1, b + 2, b + 6);
          }
          cmpCells(true, "Salaries", sG, rG, effRows, salEffCols);
        }

        // 4. Budget (rows 5..251 A + monthly, excluding non-managed formula/subtotal rows 29, 40, 43, 115)
        if (tabProps.has("Budget")) {
          const sG = liveByTab.Budget || [];
          const rG = projected.Budget?.values_grid || [];
          const NON_MANAGED_BUDGET_ROWS = new Set([29, 40, 43, 115]);
          const budRows = [];
          for (let r1 = 5; r1 <= 251; r1++) {
            if (NON_MANAGED_BUDGET_ROWS.has(r1)) continue;
            const r0 = r1 - 1;
            if (!isBlank(sG[r0]?.[0]) || !isBlank(rG[r0]?.[0])) budRows.push(r1);
          }
          cmpCells(true, "Budget", sG, rG, budRows, [0, ...STMT_COLS]);
        }

        // 5. NBtoFind
        if (tabProps.has("NBtoFind")) {
          const sG = liveByTab.NBtoFind || [];
          const rG = projected.NBtoFind?.values_grid || [];
          cmpCells(true, "NBtoFind", sG, rG, [3, 5, 10, 12, 14, 18, 20, 23, 25], STMT_COLS);
        }

        // 6. KeyInfo core settings (col B rows 4..20, col Q rows 4, 8, 9, 14)
        if (tabProps.has("KeyInfo")) {
          const sG = liveByTab.KeyInfo || [];
          const rG = projected.KeyInfo?.values_grid || [];
          cmpCells(true, "KeyInfo", sG, rG, [4, 5, 6, 7, 10, 11, 12, 14, 18, 20], [1]);
          cmpCells(true, "KeyInfo", sG, rG, [4, 8, 9, 14], [16]);
        }

        // Full Output tabs parity (every data row, not just a subset!)
        const rangeArr = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
        if (tabProps.has("Performance")) {
          cmpCells(false, "Performance", liveByTab.Performance || [], projected.Performance?.values_grid || [], rangeArr(3, Math.min(83, tabProps.get("Performance").rows)), STMT_COLS);
        }
        if (tabProps.has("Dashboard")) {
          cmpCells(false, "Dashboard", liveByTab.Dashboard || [], projected.Dashboard?.values_grid || [], rangeArr(3, Math.min(54, tabProps.get("Dashboard").rows)), STMT_COLS);
        }
        if (tabProps.has("GPbyPL")) {
          cmpCells(false, "GPbyPL", liveByTab.GPbyPL || [], projected.GPbyPL?.values_grid || [], rangeArr(4, Math.min(201, tabProps.get("GPbyPL").rows)), STMT_COLS);
        }
        if (tabProps.has("VAT")) {
          cmpCells(false, "VAT", liveByTab.VAT || [], projected.VAT?.values_grid || [], rangeArr(3, Math.min(35, tabProps.get("VAT").rows)), STMT_COLS);
        }
        if (tabProps.has("Cash")) {
          cmpCells(false, "Cash", liveByTab.Cash || [], projected.Cash?.values_grid || [], rangeArr(4, Math.min(76, tabProps.get("Cash").rows)), rangeArr(1, 36));
        }
        if (tabProps.has("Year0Data")) {
          cmpCells(false, "Year0Data", liveByTab.Year0Data || [], projected.Year0Data?.values_grid || [], rangeArr(3, Math.min(60, tabProps.get("Year0Data").rows)), [...rangeArr(6, 17), 19]);
        }
      } catch (sheetErr) {
        report.t34_sheetParity.bridgeIssues.push(`sheet parity error: ${sheetErr?.message || String(sheetErr)}`);
      }
    }

    clientReports.push(report);
  }

  // Build summary
  const summary = {
    generatedAt: new Date().toISOString(),
    durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    readOnly: true,
    sqlTablesCount: allTables.length,
    tableErrors,
    tableCountsGlobal,
    retiredBackupRefs,
    telemetrySummary,
    scheduleIssues,
    clientsScanned: clientReports.length,
    clients: clientReports,
  };

  fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
  fs.writeFileSync(opts.outFile, redactText(JSON.stringify(summary, null, 2)), "utf8");
  const mdLines = [
    "# Track 3 — Live Forensic Audit Report",
    "",
    `- **Generated:** ${summary.generatedAt}`,
    `- **SQL tables checked:** ${allTables.length} (errors: ${tableErrors.length})`,
    `- **Retired backup sheet refs in DB:** ${retiredBackupRefs.length}`,
    `- **Sync schedule issues:** ${scheduleIssues.length}`,
    `- **Clients scanned:** ${clientReports.length}`,
    "",
    "| Client | Orphans | Cold diffs | Today diffs | DAG | MetricSeries | JobRecs | FormulaAudit | SheetIn | SheetOut | BridgeIssues |",
    "| --- | ---: | ---: | ---: | --- | --- | --- | --- | ---: | ---: | ---: |",
    ...clientReports.map((r) =>
      `| ${r.clientName} | ${r.orphanFks.length} | ${r.t32_coldRecalcVsStored.diffCount} | ${r.t32_todayRolloverDrift.diffCount} | ${r.t32_dagStateHealth.ok ? "OK" : "ERR"} | ${r.t32_metricSeriesParity.ok ? "OK" : "ERR"} | ${r.t32_jobRecognitionsParity.ok ? "OK" : "ERR"} | ${r.t33_formulaScalarAudit.ok ? "OK" : "WARN"} | ${r.t34_sheetParity.skipped ? "SKIP" : r.t34_sheetParity.inputDiffs} | ${r.t34_sheetParity.skipped ? "SKIP" : r.t34_sheetParity.outputDiffs} | ${r.t34_sheetParity.bridgeIssues.length} |`
    ),
    "",
  ];
  fs.writeFileSync(opts.mdFile, redactText(mdLines.join("\n")), "utf8");

  // Print concise console summary
  console.log("\n=== TRACK 3 LIVE FORENSIC AUDIT SUMMARY ===");
  console.log(`SQL tables checked: ${allTables.length} (errors=${tableErrors.length})`);
  console.log(`Retired backup sheet refs in DB: ${retiredBackupRefs.length}`);
  console.log(`Sync schedule issues: ${scheduleIssues.length}`);
  console.table(
    clientReports.map((r) => ({
      client: r.clientName,
      orphans: r.orphanFks.length,
      coldDiffs: r.t32_coldRecalcVsStored.diffCount,
      todayDiffs: r.t32_todayRolloverDrift.diffCount,
      dagOk: r.t32_dagStateHealth.ok ? "OK" : `ERR(${r.t32_dagStateHealth.diffsCount || r.t32_dagStateHealth.issues.length})`,
      metricSeriesOk: r.t32_metricSeriesParity.ok ? "OK" : `ERR(m=${r.t32_metricSeriesParity.missing},d=${r.t32_metricSeriesParity.valueDiffs})`,
      jobRecsOk: r.t32_jobRecognitionsParity.ok ? "OK" : `ERR(m=${r.t32_jobRecognitionsParity.missing},e=${r.t32_jobRecognitionsParity.extra},d=${r.t32_jobRecognitionsParity.valueDiffs})`,
      formulaAudit: r.t33_formulaScalarAudit.ok ? "OK" : `WARN(${r.t33_formulaScalarAudit.issuesCount})`,
      sheetInDiffs: r.t34_sheetParity.skipped ? "SKIP" : r.t34_sheetParity.inputDiffs,
      sheetOutDiffs: r.t34_sheetParity.skipped ? "SKIP" : r.t34_sheetParity.outputDiffs,
      bridgeIssues: r.t34_sheetParity.bridgeIssues.length,
    }))
  );
  console.log(`Report saved to: ${opts.outFile} and ${opts.mdFile}`);

  const hasIntegrityFailure =
    tableErrors.length > 0 ||
    retiredBackupRefs.length > 0 ||
    clientReports.some(
      (r) =>
        r.orphanFks.length > 0 ||
        !r.t32_coldRecalcVsStored.ok ||
        !r.t32_dagStateHealth.ok ||
        !r.t32_metricSeriesParity.ok ||
        !r.t32_jobRecognitionsParity.ok
    );
  if (hasIntegrityFailure) {
    process.exitCode = 1;
  }
}

run()
  .catch((err) => {
    console.error("Track 3 fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen && typeof redisClient.quit === "function") await redisClient.quit();
    } catch {}
    process.exit(process.exitCode || 0);
  });
