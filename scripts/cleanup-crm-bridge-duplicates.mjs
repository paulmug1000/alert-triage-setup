/**
 * ============================================================================
 * PULSE CLI — CRM BRIDGE DUPLICATE JOBS, JC CORRUPTION & AUTOLOG CLEANUP
 * ============================================================================
 * Strictly defaults to `--dry-run` (zero DB/Sheet/Redis writes). Pass `--apply`
 * explicitly to mutate Supabase, Paired Client Google Sheets, and Redis.
 *
 * Scope:
 *   1. Deduplicate overnight `pulse_jobs` duplicates minted when
 *      `loadConnectorContextState` omitted `crm_excel_bridge_grid` and
 *      `crm_google_bridge_grid` (strictly preserving all pre-incident jobs and
 *      any job with real invoices, real expenses, or Pulse Notes).
 *   2. Repair `Beyond the Blueprint` Job Costing jobs corrupted by the `"0:col"`
 *      parseInt bug (`customer_name` overwritten by col > 0 formula values,
 *      `custom_formulas["0:0"]` / `["0"]`, `semantic_formulas.customer_name`).
 *   3. Re-align `pulse_master_sync_configs` (`crm_excel_bridge_grid` /
 *      `crm_google_bridge_grid`) and `crm_deals_raw` back to surviving
 *      canonical `pulse_jobs.project_code` UUIDs, repack bridge layouts,
 *      recompute Pure Relational statements & Master comparisons, and sync
 *      paired Client Google Sheets (`Rule 17`).
 *   4. Remove/sanitize `fy_months_by_index` errors in `pulse_automation_logs`
 *      and auto-resolve stale `alert_memory` rows + refresh Redis triage cache.
 *
 * Usage:
 *   node --env-file=.env.local scripts/cleanup-crm-bridge-duplicates.mjs
 *   node --env-file=.env.local scripts/cleanup-crm-bridge-duplicates.mjs --client "Beyond the Blueprint"
 *   node --env-file=.env.local scripts/cleanup-crm-bridge-duplicates.mjs --apply
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "../services/masterEngineService.js";
import { loadTenantKeyInfo, projectTenantKeyInfoToClientKeyInfoGrid } from "../services/tenantKeyInfoService.js";
import { parseTabGridToRelationalModel } from "../services/relationalJobsService.js";
import {
  parseCrmDealsFromGrids,
  invalidateClientRelationalMasterCache,
  preloadClientRelationalMasterBundle,
  reconstructRelationalMasterTabFromBundle,
  syncMasterIngestionRowsAdaptive_,
} from "../services/relationalMasterService.js";
import {
  saveConnectorConfigPatch,
  readKeyInfoCellRaw,
} from "../services/nativeConnectorUtils.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../services/relationalJobFormulaSyncService.js";
import {
  repackClientBridgeLayoutMap,
  splitEntityFormulasAndNotes,
} from "../services/phase8BridgeLayoutService.js";
import {
  recalculateClientPureRelational,
} from "../services/calcEngine/pureRelationalCalcEngine.js";
import { invalidateClientRelationalFinancialsCache } from "../services/relationalFinancialsService.js";
import { computeAndPersistNativeMasterComparisons } from "../services/nativeMasterComparisonService.js";
import { pushSupabaseClientToSheet } from "../services/clientSheetBridgeService.js";
import { getSheetsClient, withRetry } from "../services/sheetsClient.js";
import { runBackgroundTriageRefresh } from "../services/triageSweepService.js";
import { invalidateAlertMemoryCache } from "../services/alertMemory.js";
import { redisClient } from "../services/redisClient.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
} from "../utils/helpers.js";

const DEFAULT_TARGET_CLIENTS = ["Beyond the Blueprint", "ANRPR", "APPTEST"];
const INCIDENT_START_ISO = "2026-12-06T10:00:00Z";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseCliArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const skipAutolog = argv.includes("--skip-autolog");
  const skipRefresh = argv.includes("--skip-refresh");
  const clients = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--client" && argv[i + 1]) {
      clients.push(String(argv[i + 1]).trim());
      i++;
    }
  }
  return {
    apply,
    dryRun: !apply,
    skipAutolog,
    skipRefresh,
    targetClients: clients.length > 0 ? clients : DEFAULT_TARGET_CLIENTS,
  };
}

function normText(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function fuzzyEntityName(v) {
  return String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/(ltd|limited|inc|llc|corp|company)$/g, "");
}

function normHead(h) {
  return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function parseMoney(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const cleaned = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function isCorruptedCustomerName(val) {
  const s = String(val ?? "").trim();
  if (!s) return true;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return true;
  if (s.startsWith("=")) return true;
  if (/^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i.test(s)) return true;
  return false;
}

function isJcFormulaCorruptedJob(job) {
  if (!job || !job.is_job_costing) return false;
  const cust = String(job.customer_name ?? "").trim();
  return (
    /^-?\d+(?:\.\d+)?$/.test(cust) ||
    cust.startsWith("=") ||
    Boolean(
      job.custom_formulas?.["0:0"] ||
        job.custom_formulas?.["0"] ||
        job.semantic_formulas?.customer_name ||
        job.field_formulas?.customer_name
    )
  );
}

function fetchAllPagedRows(buildQueryFn, pageSize = 1000) {
  return (async () => {
    const out = [];
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await buildQueryFn().order("id", { ascending: true }).range(from, from + pageSize - 1);
      if (error) throw new Error(`Paged query failed: ${error.message}`);
      if (Array.isArray(data) && data.length > 0) out.push(...data);
      if (!Array.isArray(data) || data.length < pageSize) break;
    }
    return out;
  })();
}

async function deleteByIdsInChunks(supabase, table, clientId, ids = [], chunkSize = 200) {
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    let q = supabase.from(table).delete().in("id", chunk);
    if (clientId) q = q.eq("client_id", clientId);
    const { error } = await q;
    if (error) throw new Error(`Failed deleting from ${table}: ${error.message}`);
  }
}

function resolveBridgeColIndices(headers = [], keyInfoGrid = [], tool = "excel") {
  const matchColsStr =
    tool === "excel"
      ? String(readKeyInfoCellRaw(keyInfoGrid, "X41", "")).trim()
      : String(readKeyInfoCellRaw(keyInfoGrid, "X13", "")).trim();
  const resolveByName = (colName) => {
    if (!colName || colName.toLowerCase() === "none" || colName.toLowerCase() === "n/a" || colName.toLowerCase() === "-- none / not in sheet --") {
      return -1;
    }
    const clean = normHead(colName);
    return headers.findIndex((h) => normHead(h) === clean);
  };
  let c = -1;
  let j = -1;
  let r = -1;
  let s = -1;
  let e = -1;
  let l = -1;
  if (matchColsStr) {
    const parts = matchColsStr.split(",").map((p) => p.trim());
    c = resolveByName(parts[0]);
    j = resolveByName(parts[1]);
    r = resolveByName(parts[2]);
    s = resolveByName(parts[3]);
    e = resolveByName(parts[4]);
    l = resolveByName(parts[5]);
  }
  if (c === -1) c = headers.findIndex((h) => /^(?:client|lead|org|company|customer)/i.test(normHead(h)));
  if (j === -1) j = headers.findIndex((h, i) => i !== c && /^(?:job|deal|opportunity|task|title|name|nature)/i.test(normHead(h)));
  if (r === -1) r = headers.findIndex((h) => /^(?:value|amount|revenue|total|deal|fee)/i.test(normHead(h)));
  if (s === -1) s = headers.findIndex((h) => /^(?:start|month|target|live|date)/i.test(normHead(h)));
  if (e === -1) e = headers.findIndex((h, i) => i !== s && /^(?:end|close|completion)/i.test(normHead(h)));
  if (l === -1) l = headers.findIndex((h) => /^(?:status|stage|milestone|prob|likelihood)/i.test(normHead(h)));
  const uuidIdx = headers.findIndex((h) => String(h || "").trim() === "System ID (Do Not Edit)");
  return { client: c, job: j, rev: r, start: s, end: e, like: l, uuid: uuidIdx };
}

function buildBlueprintCustomerResolvers(blueprints = [], clientId, clientName) {
  const byProjectCode = new Map();
  const byTabInvoiceRef = new Map();
  const byTabJobRev = new Map();
  const byTabJob = new Map();

  for (const bp of blueprints) {
    if (!Array.isArray(bp?.base_values_grid) || bp.base_values_grid.length === 0) continue;
    const tabName = bp.tab_name === "Pipeline" ? "Pipeline" : "Confirmed";
    const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
    const parsed = parseTabGridToRelationalModel({
      clientId,
      clientName,
      tabName,
      valuesGrid: bp.base_values_grid,
      formulasGrid: bp.base_values_grid,
      notesGrid: bp.notes_meta || {},
    });
    for (const pj of parsed.jobs || []) {
      const cust = String(pj.customer_name || "").trim();
      if (!cust || isCorruptedCustomerName(cust)) continue;
      for (const inv of pj.invoices || []) {
        const ref = normText(inv.invoice_ref);
        if (!ref || isPlaceholderInvoice(inv.invoice_ref, inv.status)) continue;
        const irKey = `${tabType}|${ref}`;
        if (!byTabInvoiceRef.has(irKey)) byTabInvoiceRef.set(irKey, new Set());
        byTabInvoiceRef.get(irKey).add(cust);
      }
      const jobNm = normText(pj.job_name);
      if (!jobNm) continue;
      const pc = String(pj.project_code || "").trim().toLowerCase();
      if (pc && !byProjectCode.has(pc)) byProjectCode.set(pc, cust);
      const rev = round2(pj.revenue || pj.jc_job_revenue || 0);
      const jrKey = `${tabType}|${jobNm}|${rev}`;
      if (!byTabJobRev.has(jrKey)) byTabJobRev.set(jrKey, new Set());
      byTabJobRev.get(jrKey).add(cust);
      const jKey = `${tabType}|${jobNm}`;
      if (!byTabJob.has(jKey)) byTabJob.set(jKey, new Set());
      byTabJob.get(jKey).add(cust);
    }
  }
  return { byProjectCode, byTabInvoiceRef, byTabJobRev, byTabJob };
}

function stripCorruptedCustomerFormulaFields(job) {
  let changed = false;
  const nextCustom = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  for (const k of ["0:0", "0", "fg:0:0", "fg:0"]) {
    if (Object.prototype.hasOwnProperty.call(nextCustom, k)) {
      delete nextCustom[k];
      changed = true;
    }
  }
  const nextFieldFormulas = job.field_formulas && typeof job.field_formulas === "object" ? { ...job.field_formulas } : {};
  if (Object.prototype.hasOwnProperty.call(nextFieldFormulas, "customer_name")) {
    delete nextFieldFormulas.customer_name;
    changed = true;
  }
  const nextSemantic = job.semantic_formulas && typeof job.semantic_formulas === "object" ? { ...job.semantic_formulas } : {};
  if (Object.prototype.hasOwnProperty.call(nextSemantic, "customer_name")) {
    delete nextSemantic.customer_name;
    changed = true;
  }
  if (nextSemantic._exact && typeof nextSemantic._exact === "object" && Object.prototype.hasOwnProperty.call(nextSemantic._exact, "customer_name")) {
    nextSemantic._exact = { ...nextSemantic._exact };
    delete nextSemantic._exact.customer_name;
    if (Object.keys(nextSemantic._exact).length === 0) delete nextSemantic._exact;
    changed = true;
  }
  if (nextSemantic._computed && typeof nextSemantic._computed === "object" && Object.prototype.hasOwnProperty.call(nextSemantic._computed, "customer_name")) {
    nextSemantic._computed = { ...nextSemantic._computed };
    delete nextSemantic._computed.customer_name;
    if (Object.keys(nextSemantic._computed).length === 0) delete nextSemantic._computed;
    changed = true;
  }
  return { changed, nextCustom, nextFieldFormulas, nextSemantic };
}

async function inspectOrCleanClient({ supabase, clientName, apply }) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  const clientId = ctx.clientId;
  const [
    jobs,
    invoices,
    expenses,
    retainerSeries,
    retainerPeriods,
    notes,
    crmDeals,
    layoutRows,
    accInvoices,
    tki,
    cfgRes,
    bpRes,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, client_id, client_name, tab_type, sort_order, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, retainer_series_id, revenue, direct_costs, start_date, end_date, likelihood_pct, copied_to_confirmed, is_job_costing, jc_job_revenue, raw_scalars, custom_formulas, field_formulas, semantic_formulas, extra_fields, cell_notes, field_notes, created_at, updated_at")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, client_id, job_id, invoice_ref, status, amount, is_placeholder, accounting_invoice_id, created_at")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, client_id, job_id, description, status, amount, external_app_id, is_placeholder, accounting_direct_cost_id, created_at")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_retainer_series")
        .select("id, client_id, tab_type, series_type, series_name, project_code, created_at")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_retainer_periods")
        .select("id, client_id, job_id, period_index")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_notes")
        .select("id, client_id, job_id")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("crm_deals_raw")
        .select("id, client_id, sheet_row_num")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("id, client_id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num, sheet_cell_formulas")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, client_id, invoice_number, contact_name")
        .eq("client_id", clientId)
    ),
    loadTenantKeyInfo(clientId, { supabase }),
    supabase
      .from("pulse_master_sync_configs")
      .select("master_key_info_grid, crm_google_bridge_grid, crm_excel_bridge_grid, crm_raw_headers")
      .eq("client_id", clientId)
      .maybeSingle(),
    supabase
      .from("pulse_client_tab_blueprints")
      .select("tab_name, base_values_grid, notes_meta")
      .eq("client_id", clientId)
      .in("tab_name", ["Confirmed", "Pipeline"]),
  ]);

  const invsByJob = new Map();
  for (const inv of invoices) {
    if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
    invsByJob.get(inv.job_id).push(inv);
  }
  const expsByJob = new Map();
  for (const exp of expenses) {
    if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
    expsByJob.get(exp.job_id).push(exp);
  }
  const periodsByJob = new Map();
  for (const p of retainerPeriods) {
    if (!periodsByJob.has(p.job_id)) periodsByJob.set(p.job_id, []);
    periodsByJob.get(p.job_id).push(p);
  }
  const notesByJob = new Set(notes.map((n) => n.job_id).filter(Boolean));
  const accInvContactById = new Map(accInvoices.map((ai) => [ai.id, String(ai.contact_name || "").trim()]));
  const accInvContactByNum = new Map(
    accInvoices
      .filter((ai) => ai.invoice_number && ai.contact_name)
      .map((ai) => [normText(ai.invoice_number), String(ai.contact_name || "").trim()])
  );

  const hasRealAttachment = (job) => {
    const ji = invsByJob.get(job.id) || [];
    const je = expsByJob.get(job.id) || [];
    const realInv = ji.some((x) => Boolean(x.accounting_invoice_id) || (!x.is_placeholder && !isPlaceholderInvoice(x.invoice_ref, x.status)));
    const realExp = je.some((x) => Boolean(x.accounting_direct_cost_id) || (!x.is_placeholder && !isPlaceholderExpense(x.external_app_id, x.description, x.status)));
    const hasNote = notesByJob.has(job.id);
    return { realInv, realExp, hasNote, any: realInv || realExp || hasNote };
  };

  // CRM bridge setup
  const keyInfoGrid =
    Array.isArray(cfgRes?.data?.master_key_info_grid) && cfgRes.data.master_key_info_grid.length > 0
      ? cfgRes.data.master_key_info_grid
      : projectTenantKeyInfoToClientKeyInfoGrid(tki || {}, []);
  const crmToolLower = String(tki?.crm_tool || "").trim().toLowerCase();
  const bridgeKind = crmToolLower.includes("excel")
    ? "excel"
    : crmToolLower.includes("google")
      ? "googlesheet"
      : "";
  const rawBridgeGrid =
    bridgeKind === "excel"
      ? cfgRes?.data?.crm_excel_bridge_grid || []
      : bridgeKind === "googlesheet"
        ? cfgRes?.data?.crm_google_bridge_grid || []
        : [];
  const bridgeCols =
    Array.isArray(rawBridgeGrid) && rawBridgeGrid.length > 0
      ? resolveBridgeColIndices(rawBridgeGrid[0], keyInfoGrid, bridgeKind)
      : null;

  // Build lookup tables for customer_name recovery (Beyond the Blueprint JC bug)
  const bpResolvers = buildBlueprintCustomerResolvers(bpRes?.data || [], clientId, ctx.clientName);
  const bridgeCustByJobRev = new Map();
  const bridgeCustByJob = new Map();
  if (bridgeCols && bridgeCols.job >= 0 && bridgeCols.client >= 0) {
    for (let r = 1; r < rawBridgeGrid.length; r++) {
      const row = rawBridgeGrid[r] || [];
      const cl = String(row[bridgeCols.client] ?? "").trim();
      const jb = normText(row[bridgeCols.job]);
      if (!cl || isCorruptedCustomerName(cl) || !jb) continue;
      if (!bridgeCustByJob.has(jb)) bridgeCustByJob.set(jb, new Set());
      bridgeCustByJob.get(jb).add(cl);
      if (bridgeCols.rev >= 0) {
        const rv = round2(parseMoney(row[bridgeCols.rev]));
        const jrKey = `${jb}|${rv}`;
        if (!bridgeCustByJobRev.has(jrKey)) bridgeCustByJobRev.set(jrKey, new Set());
        bridgeCustByJobRev.get(jrKey).add(cl);
      }
    }
  }
  const siblingCustByTabJob = new Map();
  for (const j of jobs) {
    const cl = String(j.customer_name || "").trim();
    const jb = normText(j.job_name);
    if (!cl || isCorruptedCustomerName(cl) || !jb) continue;
    const k = `${j.tab_type}|${jb}`;
    if (!siblingCustByTabJob.has(k)) siblingCustByTabJob.set(k, new Set());
    siblingCustByTabJob.get(k).add(cl);
  }

  // First determine forced survivors (pre-incident OR has real invoice/expense/note)
  const forcedSurvivors = [];
  const candidates = [];
  for (const j of jobs) {
    const att = hasRealAttachment(j);
    if (String(j.created_at || "") < INCIDENT_START_ISO || att.any) {
      forcedSurvivors.push({ job: j, att });
    } else {
      candidates.push({ job: j, att });
    }
  }

  // Helper to resolve effective (repaired) customer_name for Job Costing corrupted rows
  const resolveCleanCustomerName = (job) => {
    const raw = String(job.customer_name || "").trim();
    if (!isJcFormulaCorruptedJob(job) || !isCorruptedCustomerName(raw)) {
      return { customerName: raw, source: "clean" };
    }
    const pc = String(job.project_code || "").trim().toLowerCase();
    if (pc && bpResolvers.byProjectCode.has(pc)) {
      return { customerName: bpResolvers.byProjectCode.get(pc), source: "blueprint_uuid" };
    }
    for (const inv of invsByJob.get(job.id) || []) {
      const ref = normText(inv.invoice_ref);
      if (ref && !isPlaceholderInvoice(inv.invoice_ref, inv.status)) {
        const sInv = bpResolvers.byTabInvoiceRef.get(`${job.tab_type}|${ref}`);
        if (sInv && sInv.size === 1) {
          return { customerName: [...sInv][0], source: "blueprint_invoice_ref" };
        }
      }
    }
    const jb = normText(job.job_name);
    const rv = round2(job.revenue || job.jc_job_revenue || 0);
    if (jb) {
      const s1 = bpResolvers.byTabJobRev.get(`${job.tab_type}|${jb}|${rv}`);
      if (s1 && s1.size === 1) return { customerName: [...s1][0], source: "blueprint_job_rev" };
      const s2 = bpResolvers.byTabJob.get(`${job.tab_type}|${jb}`);
      if (s2 && s2.size === 1) return { customerName: [...s2][0], source: "blueprint_job" };
      const s3 = bridgeCustByJobRev.get(`${jb}|${rv}`);
      if (s3 && s3.size === 1) return { customerName: [...s3][0], source: "crm_bridge_rev" };
      const s4 = bridgeCustByJob.get(jb);
      if (s4 && s4.size === 1) return { customerName: [...s4][0], source: "crm_bridge_job" };
      const s5 = siblingCustByTabJob.get(`${job.tab_type}|${jb}`);
      if (s5 && s5.size === 1) return { customerName: [...s5][0], source: "sibling_row" };
      const otherTab = job.tab_type === "confirmed" ? "pipeline" : "confirmed";
      const s6 = bpResolvers.byTabJob.get(`${otherTab}|${jb}`);
      if (s6 && s6.size === 1) return { customerName: [...s6][0], source: "blueprint_other_tab" };
    }
    for (const inv of invsByJob.get(job.id) || []) {
      const c1 = accInvContactById.get(inv.accounting_invoice_id);
      if (c1 && !isCorruptedCustomerName(c1)) return { customerName: c1, source: "accounting_inv_id" };
      const c2 = accInvContactByNum.get(normText(inv.invoice_ref));
      if (c2 && !isCorruptedCustomerName(c2)) return { customerName: c2, source: "accounting_inv_ref" };
    }
    return { customerName: raw, source: "unresolved" };
  };

  // Index forcedSurvivors using clean customer names
  const survivingByTabAndFuzzyPair = new Map();
  const survivingByTabAndPc = new Map();
  const survivingByTabAndJob = new Map();
  const preIncidentConfirmedByPc = new Set();
  const preIncidentPipelinePromotedPairs = new Set();
  for (const item of forcedSurvivors) {
    const resolved = resolveCleanCustomerName(item.job);
    item.resolvedCustomerName = resolved.customerName;
    item.resolutionSource = resolved.source;
    const fk = `${item.job.tab_type}|${fuzzyEntityName(resolved.customerName)}|${fuzzyEntityName(item.job.job_name)}`;
    if (!survivingByTabAndFuzzyPair.has(fk)) survivingByTabAndFuzzyPair.set(fk, []);
    survivingByTabAndFuzzyPair.get(fk).push(item);

    const pc = String(item.job.project_code || "").trim().toLowerCase();
    if (pc) {
      const pck = `${item.job.tab_type}|${pc}`;
      if (!survivingByTabAndPc.has(pck)) survivingByTabAndPc.set(pck, []);
      survivingByTabAndPc.get(pck).push(item);
      if (item.job.tab_type === "confirmed" && String(item.job.created_at || "") < INCIDENT_START_ISO) {
        preIncidentConfirmedByPc.add(pc);
      }
    }
    const jk = `${item.job.tab_type}|${normText(item.job.job_name)}`;
    if (!survivingByTabAndJob.has(jk)) survivingByTabAndJob.set(jk, []);
    survivingByTabAndJob.get(jk).push(item);
  }
  for (const item of forcedSurvivors) {
    const j = item.job;
    const pc = String(j.project_code || "").trim().toLowerCase();
    if (
      j.tab_type === "pipeline" &&
      String(j.created_at || "") < INCIDENT_START_ISO &&
      String(j.copied_to_confirmed || "").trim().toLowerCase().startsWith("y") &&
      pc &&
      preIncidentConfirmedByPc.has(pc)
    ) {
      preIncidentPipelinePromotedPairs.add(
        `pipeline|${fuzzyEntityName(item.resolvedCustomerName)}|${fuzzyEntityName(j.job_name)}`
      );
    }
  }

  // Classify post-incident candidates (zero real attachments)
  const deleteJobs = [];
  const genuineNewCandidates = [];
  const seenNewSigSurvivor = new Map();

  // Sort oldest-first so if a genuine new post-incident deal exists, the oldest copy survives
  candidates.sort((a, b) => String(a.job.created_at).localeCompare(String(b.job.created_at)));

  for (const item of candidates) {
    const j = item.job;
    const resolved = resolveCleanCustomerName(j);
    item.resolvedCustomerName = resolved.customerName;
    item.resolutionSource = resolved.source;

    const pc = String(j.project_code || "").trim().toLowerCase();
    const fk = `${j.tab_type}|${fuzzyEntityName(resolved.customerName)}|${fuzzyEntityName(j.job_name)}`;
    const jk = `${j.tab_type}|${normText(j.job_name)}`;

    const matchesExistingPc = pc && survivingByTabAndPc.has(`${j.tab_type}|${pc}`);
    const matchesExistingPair = fuzzyEntityName(resolved.customerName) && fuzzyEntityName(j.job_name) && survivingByTabAndFuzzyPair.has(fk);
    const matchesAlreadyPromotedPipeline =
      j.tab_type === "confirmed" &&
      fuzzyEntityName(resolved.customerName) &&
      fuzzyEntityName(j.job_name) &&
      preIncidentPipelinePromotedPairs.has(
        `pipeline|${fuzzyEntityName(resolved.customerName)}|${fuzzyEntityName(j.job_name)}`
      );
    const isCorruptZeroSplitFragment =
      round2(j.revenue) === 0 &&
      round2(j.direct_costs) === 0 &&
      !pc &&
      (isCorruptedCustomerName(j.customer_name) || j.extra_fields?._addedMeta?.source !== "crm") &&
      survivingByTabAndJob.has(jk);
    // Also catch ANRPR promoted-duplicate Confirmed copies or BTB corrupt-customer CRM dupes matching existing Confirmed/Pipeline job by job name + rev
    const existingByJobSameTab = (survivingByTabAndJob.get(jk) || []).some((s) =>
      Math.abs(round2(s.job.revenue) - round2(j.revenue)) <= 0.05 ||
      (round2(j.revenue) === 0 && round2(j.direct_costs) === 0)
    );

    if (matchesExistingPc || matchesExistingPair || matchesAlreadyPromotedPipeline || isCorruptZeroSplitFragment || existingByJobSameTab) {
      deleteJobs.push(item);
      continue;
    }

    const sig = [
      j.tab_type,
      fuzzyEntityName(resolved.customerName),
      fuzzyEntityName(j.job_name),
      round2(j.revenue),
      String(j.start_date || "").trim(),
      String(j.end_date || "").trim(),
    ].join("|");
    if (seenNewSigSurvivor.has(sig)) {
      deleteJobs.push(item);
    } else {
      seenNewSigSurvivor.set(sig, item);
      genuineNewCandidates.push(item);
    }
  }

  const allSurvivors = [...forcedSurvivors, ...genuineNewCandidates];

  // Safety check: confirm ZERO deleted jobs carry real invoices, real expenses, or notes
  let unsafeDeleteCount = 0;
  let deleteInvoiceRowCount = 0;
  let deleteExpenseRowCount = 0;
  let deletePeriodRowCount = 0;
  const deleteJobIdSet = new Set();
  for (const item of deleteJobs) {
    deleteJobIdSet.add(item.job.id);
    if (item.att.any) unsafeDeleteCount++;
    deleteInvoiceRowCount += (invsByJob.get(item.job.id) || []).length;
    deleteExpenseRowCount += (expsByJob.get(item.job.id) || []).length;
    deletePeriodRowCount += (periodsByJob.get(item.job.id) || []).length;
  }

  // Orphaned retainer series created during incident with 0 surviving jobs
  const survivingSeriesIds = new Set(allSurvivors.map((s) => s.job.retainer_series_id).filter(Boolean));
  const deleteSeriesIds = retainerSeries
    .filter((sr) => String(sr.created_at || "") >= INCIDENT_START_ISO && !survivingSeriesIds.has(sr.id))
    .map((sr) => sr.id);

  // Repair audit on surviving jobs
  const jobRepairs = [];
  const unresolvedSurvivors = [];
  for (const item of allSurvivors) {
    const j = item.job;
    if (!isJcFormulaCorruptedJob(j)) continue;
    const cleanCust = item.resolvedCustomerName;
    const custWasCorrupted = isCorruptedCustomerName(j.customer_name);
    if (custWasCorrupted && isCorruptedCustomerName(cleanCust)) {
      unresolvedSurvivors.push({
        id: j.id,
        tab_type: j.tab_type,
        sheet_row_num: j.sheet_row_num,
        customer_name: j.customer_name,
        job_name: j.job_name,
      });
    }
    const stripped = stripCorruptedCustomerFormulaFields(j);
    const hasNumRawScalar0 =
      j.raw_scalars &&
      Object.prototype.hasOwnProperty.call(j.raw_scalars, "0") &&
      isCorruptedCustomerName(j.raw_scalars["0"]);

    if ((custWasCorrupted && !isCorruptedCustomerName(cleanCust)) || stripped.changed || hasNumRawScalar0) {
      const nextRawScalars = j.raw_scalars && typeof j.raw_scalars === "object" ? { ...j.raw_scalars } : {};
      if (!isCorruptedCustomerName(cleanCust)) {
        nextRawScalars["0"] = cleanCust;
      }
      jobRepairs.push({
        id: j.id,
        client_id: clientId,
        oldCustomerName: j.customer_name,
        nextCustomerName: !isCorruptedCustomerName(cleanCust) ? cleanCust : j.customer_name,
        resolutionSource: item.resolutionSource,
        raw_scalars: nextRawScalars,
        custom_formulas: stripped.nextCustom,
        field_formulas: stripped.nextFieldFormulas,
        semantic_formulas: stripped.nextSemantic,
      });
    }
  }

  // Layout map repairs (strip corrupted 0:0 / 0 from sheet_cell_formulas for surviving jobs)
  const layoutRepairs = [];
  for (const lm of layoutRows) {
    if (lm.entity_type === "job" && !deleteJobIdSet.has(lm.entity_id)) {
      const scf = lm.sheet_cell_formulas && typeof lm.sheet_cell_formulas === "object" ? { ...lm.sheet_cell_formulas } : null;
      if (scf && (Object.prototype.hasOwnProperty.call(scf, "0:0") || Object.prototype.hasOwnProperty.call(scf, "0") || Object.prototype.hasOwnProperty.call(scf, "fg:0:0"))) {
        delete scf["0:0"];
        delete scf["0"];
        delete scf["fg:0:0"];
        delete scf["fg:0"];
        layoutRepairs.push({ id: lm.id, sheet_cell_formulas: scf });
      }
    }
  }

  // Re-align CRM bridge grid UUIDs back to canonical surviving jobs
  const repairedCustomerByJobId = new Map(jobRepairs.map((r) => [r.id, r.nextCustomerName]));
  const getFinalCust = (j) => repairedCustomerByJobId.get(j.id) || String(j.customer_name || "").trim();

  const nextBridgeGrid = Array.isArray(rawBridgeGrid)
    ? rawBridgeGrid.map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  let bridgeRealignedCount = 0;
  let bridgeInactiveOrSpeculativeCount = 0;
  let bridgeActiveUnmatchedCount = 0;
  const matchedSurvivorIds = new Set();

  if (bridgeCols && bridgeCols.uuid >= 0 && bridgeCols.client >= 0 && bridgeCols.job >= 0) {
    // Score bridge rows against surviving jobs:
    // Priority: Pipeline surviving job with UUID project_code > Confirmed surviving job with UUID project_code > Pipeline w/o UUID
    for (let r = 1; r < nextBridgeGrid.length; r++) {
      const bRow = nextBridgeGrid[r];
      const bClient = String(bRow[bridgeCols.client] ?? "").trim();
      const bJob = String(bRow[bridgeCols.job] ?? "").trim();
      if (!bClient && !bJob) continue;
      const bRev = bridgeCols.rev >= 0 ? round2(parseMoney(bRow[bridgeCols.rev])) : 0;
      const bLike = bridgeCols.like >= 0 ? String(bRow[bridgeCols.like] ?? "").trim() : "";
      const curUuid = String(bRow[bridgeCols.uuid] ?? "").trim();

      let best = null;
      let bestScore = -1;

      for (const item of allSurvivors) {
        const j = item.job;
        if (matchedSurvivorIds.has(j.id)) continue;
        const jCust = getFinalCust(j);
        const jName = String(j.job_name || "").trim();
        const fBc = fuzzyEntityName(bClient);
        const fJc = fuzzyEntityName(jCust);
        const fBj = fuzzyEntityName(bJob);
        const fJj = fuzzyEntityName(jName);

        let score = 0;
        if (normText(bClient) === normText(jCust) && normText(bJob) === normText(jName)) {
          score += 100;
        } else if (fBc && fJc && fBc === fJc && fBj && fJj && fBj === fJj) {
          score += 80;
        } else if (fBc && fJc && fBc === fJc && (fJj.includes(fBj) || fBj.includes(fJj)) && fBj.length >= 4) {
          score += 40;
        } else {
          continue;
        }

        if (bridgeCols.rev >= 0 && Math.abs(round2(j.revenue || j.jc_job_revenue || 0) - bRev) <= 1) score += 20;
        if (j.tab_type === "pipeline") score += 15;
        if (UUID_RE.test(String(j.project_code || "").trim())) score += 10;
        if (curUuid && String(j.project_code || "").trim().toLowerCase() === curUuid.toLowerCase()) score += 30;
        // Deterministic tie-breaker: newest pre-incident copy if duplicated historically
        const tsSec = Math.floor((Date.parse(j.created_at || "") || 0) / 1000);
        const rowBonus = Math.min(9999, Number(j.sheet_row_num || 0)) / 100000;
        const composite = score + rowBonus + (tsSec > 0 ? 0.00001 : 0);
        if (composite > bestScore) {
          bestScore = composite;
          best = j;
        }
      }

      if (best) {
        matchedSurvivorIds.add(best.id);
        const targetUuid = UUID_RE.test(String(best.project_code || "").trim()) ? String(best.project_code).trim() : curUuid;
        if (targetUuid && curUuid !== targetUuid) {
          bRow[bridgeCols.uuid] = targetUuid;
          bridgeRealignedCount++;
        }
      } else {
        const isZeroOrInactive =
          !bJob ||
          (bridgeCols.like >= 0 &&
            (bLike === "" || bLike === "0" || bLike === "0%" || /^(?:0(?:\.0+)?%?)$/.test(bLike) || /lost|dead|archive|cancel/i.test(bLike)));
        if (isZeroOrInactive) {
          bridgeInactiveOrSpeculativeCount++;
        } else {
          bridgeActiveUnmatchedCount++;
        }
      }
    }
  }

  // Dry-run Google Sheet inspection (read-only) for live bridged clients
  let sheetInspectSummary = null;
  if (
    ctx.clientSheetId &&
    !isVirtualSupabaseSheetId(ctx.clientSheetId) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live"
  ) {
    try {
      const sheets = await getSheetsClient();
      const meta = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: ctx.clientSheetId,
          fields: "sheets.properties.title",
          _bypassSupabaseVirtualSheet: true,
        })
      );
      const titles = new Set((meta.data?.sheets || []).map((s) => s.properties?.title));
      const readTabs = ["Confirmed", "Pipeline"].filter((t) => titles.has(t));
      if (readTabs.length > 0) {
        const formRes = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: ctx.clientSheetId,
            ranges: readTabs.map((t) => `${t}!A1:DA1000`),
            valueRenderOption: "FORMULA",
            _bypassSupabaseVirtualSheet: true,
          })
        );
        const vRanges = formRes.data?.valueRanges || [];
        sheetInspectSummary = {};
        readTabs.forEach((t, idx) => {
          const grid = vRanges[idx]?.values || [];
          let colAFormulaCount = 0;
          let lastNonEmptyRow = 1;
          for (let r = 1; r < grid.length; r++) {
            const row = grid[r] || [];
            if (row.some((c) => c !== "" && c !== null && c !== undefined)) {
              lastNonEmptyRow = r + 1;
            }
            if (typeof row[0] === "string" && row[0].trim().startsWith("=")) {
              colAFormulaCount++;
            }
          }
          sheetInspectSummary[t] = {
            currentSheetLastRow: lastNonEmptyRow,
            colAFormulaCount,
          };
        });
      }
    } catch (sheetErr) {
      sheetInspectSummary = { error: sheetErr.message };
    }
  }

  const summary = {
    clientName: ctx.clientName,
    clientId,
    bridgeKind: bridgeKind || "none",
    totalJobsBefore: jobs.length,
    survivingJobsAfter: allSurvivors.length,
    forcedSurvivorsCount: forcedSurvivors.length,
    genuineNewPostIncidentSurvivors: genuineNewCandidates.length,
    duplicateJobsToDelete: deleteJobs.length,
    unsafeAttachmentsOnDelete: unsafeDeleteCount,
    cascadeDeleteRows: {
      invoices: deleteInvoiceRowCount,
      expenses: deleteExpenseRowCount,
      retainerPeriods: deletePeriodRowCount,
      retainerSeries: deleteSeriesIds.length,
    },
    corruptedJobRepairs: jobRepairs.length,
    unresolvedCorruptedCustomerNames: unresolvedSurvivors.length,
    unresolvedSamples: unresolvedSurvivors.slice(0, 5),
    layoutMapFormulaRepairs: layoutRepairs.length,
    crmBridgeRowsTotal: Math.max(0, nextBridgeGrid.length - 1),
    crmBridgeRowsRealigned: bridgeRealignedCount,
    crmBridgeInactiveOrSpeculativeRows: bridgeInactiveOrSpeculativeCount,
    crmBridgeActiveRowsUnmatched: bridgeActiveUnmatchedCount,
    existingCrmDealsCount: crmDeals.length,
    pairedGoogleSheetBefore: sheetInspectSummary,
  };

  if (!apply) {
    return { summary, applied: false };
  }

  // SAFETY ABORT BEFORE ANY WRITES
  if (unsafeDeleteCount > 0) {
    throw new Error(`SAFETY ABORT on ${ctx.clientName}: ${unsafeDeleteCount} job(s) slated for deletion carry real invoices/expenses/notes.`);
  }
  if (unresolvedSurvivors.length > 0) {
    throw new Error(`SAFETY ABORT on ${ctx.clientName}: ${unresolvedSurvivors.length} surviving job(s) still have unresolved corrupted customer_name.`);
  }

  // --- APPLY STEP A: Update repaired surviving pulse_jobs & layout_map first ---
  for (const rep of jobRepairs) {
    const { error } = await supabase
      .from("pulse_jobs")
      .update({
        customer_name: rep.nextCustomerName,
        raw_scalars: rep.raw_scalars,
        custom_formulas: rep.custom_formulas,
        field_formulas: rep.field_formulas,
        semantic_formulas: rep.semantic_formulas,
      })
      .eq("client_id", clientId)
      .eq("id", rep.id);
    if (error) throw new Error(`Failed repairing surviving job ${rep.id} (${ctx.clientName}): ${error.message}`);
  }
  for (const lr of layoutRepairs) {
    const { error } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .update({ sheet_cell_formulas: lr.sheet_cell_formulas })
      .eq("client_id", clientId)
      .eq("id", lr.id);
    if (error) throw new Error(`Failed repairing layout row ${lr.id} (${ctx.clientName}): ${error.message}`);
  }

  // --- APPLY STEP B: Delete duplicate pulse_jobs & orphan child records ---
  if (deleteJobIdSet.size > 0) {
    const delJobIds = [...deleteJobIdSet];
    const delInvIds = invoices.filter((x) => deleteJobIdSet.has(x.job_id)).map((x) => x.id);
    const delExpIds = expenses.filter((x) => deleteJobIdSet.has(x.job_id)).map((x) => x.id);
    const delPerIds = retainerPeriods.filter((x) => deleteJobIdSet.has(x.job_id)).map((x) => x.id);
    const delLmIds = layoutRows
      .filter((x) => deleteJobIdSet.has(x.entity_id) || deleteJobIdSet.has(x.parent_entity_id))
      .map((x) => x.id);

    await deleteByIdsInChunks(supabase, "pulse_job_invoices", clientId, delInvIds);
    await deleteByIdsInChunks(supabase, "pulse_job_expenses", clientId, delExpIds);
    await deleteByIdsInChunks(supabase, "pulse_retainer_periods", clientId, delPerIds);
    await deleteByIdsInChunks(supabase, "pulse_sheet_bridge_layout_map", clientId, delLmIds);
    await deleteByIdsInChunks(supabase, "pulse_jobs", clientId, delJobIds);
    await deleteByIdsInChunks(supabase, "pulse_retainer_series", clientId, deleteSeriesIds);
  }

  // --- APPLY STEP C: Sync formulas & repack bridge layout ---
  await syncRelationalJobCustomFormulasDirect_(supabase, ctx, ["Confirmed", "Pipeline"]).catch((e) => {
    console.warn(`[cleanup] custom formula sync warning (${ctx.clientName}):`, e.message);
  });
  await repackClientBridgeLayoutMap(
    { ...ctx, _suppressBridgeOutbound: true },
    { tabNames: ["Confirmed", "Pipeline"], recompute: false, forceForOffBridge: true }
  );

  // --- APPLY STEP D: Persist re-aligned CRM bridge grid & crm_deals_raw ---
  if (nextBridgeGrid.length > 0 && bridgeKind) {
    const crmPatch = {
      crm_raw_headers: nextBridgeGrid[0] || [],
    };
    if (bridgeKind === "excel") crmPatch.crm_excel_bridge_grid = nextBridgeGrid;
    if (bridgeKind === "googlesheet") crmPatch.crm_google_bridge_grid = nextBridgeGrid;
    await saveConnectorConfigPatch(ctx, crmPatch);

    let crmListGrid = [];
    const masterBundle = await preloadClientRelationalMasterBundle(ctx, {
      source: "db",
      tables: ["crmDeals"],
    }).catch(() => null);
    if (masterBundle) {
      const reconCrmList = await reconstructRelationalMasterTabFromBundle(masterBundle, "CRMList", ctx).catch(() => null);
      if (Array.isArray(reconCrmList)) crmListGrid = reconCrmList;
    }

    const parsedCrm = parseCrmDealsFromGrids({
      clientId,
      clientName: ctx.clientName,
      dataFromCrmGrid: nextBridgeGrid,
      crmListGrid,
    });
    await syncMasterIngestionRowsAdaptive_(supabase, {
      table: "crm_deals_raw",
      clientId,
      rows: parsedCrm.rows || [],
      semanticOnConflict: "client_id,source_record_key",
      legacyOnConflict: "client_id,sheet_row_num",
      staleKeyFnSemantic: (r) => r.source_record_key,
      staleKeyFnLegacy: (r) => String(r.sheet_row_num),
      selectColsSemantic: "id, source_record_key",
      selectColsLegacy: "id, sheet_row_num",
    });
  }

  // --- APPLY STEP E: Recompute Pure Relational financials ---
  invalidateClientRelationalFinancialsCache(ctx.clientName);
  invalidateClientRelationalMasterCache(ctx.clientName);
  await recalculateClientPureRelational({
    clientId,
    clientName: ctx.clientName,
    persist: true,
  });

  // --- APPLY STEP F: Clear corrupted/trailing Google Sheet cells & push clean state (Rule 17) ---
  if (
    ctx.clientSheetId &&
    !isVirtualSupabaseSheetId(ctx.clientSheetId) &&
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live"
  ) {
    const sheets = await getSheetsClient();
    const freshJobsAfter = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, sheet_child_row_count")
        .eq("client_id", clientId)
    );
    const maxRowByTab = { Confirmed: 2, Pipeline: 6 };
    for (const fj of freshJobsAfter) {
      const tName = fj.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const endRow = (Number(fj.sheet_row_num) || 0) + Math.max(0, Number(fj.sheet_child_row_count) || 0);
      if (endRow > maxRowByTab[tName]) maxRowByTab[tName] = endRow;
    }

    const rangesToClear = [];
    if (sheetInspectSummary?.Confirmed?.colAFormulaCount > 0) {
      rangesToClear.push("Confirmed!A2:A1000");
    }
    if (sheetInspectSummary?.Pipeline?.colAFormulaCount > 0) {
      rangesToClear.push("Pipeline!A6:A1000");
    }
    for (const [tName, maxSurvRow] of Object.entries(maxRowByTab)) {
      const prevLast = sheetInspectSummary?.[tName]?.currentSheetLastRow || 0;
      if (prevLast > maxSurvRow) {
        const startR = maxSurvRow + 1;
        const endR = prevLast + 20;
        // Clear ONLY editable input columns so canonical formula columns (M:O, U, AG:AH, AL:AM, AO, BW, DC) are never wiped
        rangesToClear.push(
          `${tName}!A${startR}:L${endR}`,
          `${tName}!P${startR}:T${endR}`,
          `${tName}!V${startR}:AF${endR}`,
          `${tName}!AI${startR}:AK${endR}`,
          `${tName}!AN${startR}:AN${endR}`,
          `${tName}!AP${startR}:BV${endR}`,
          `${tName}!BX${startR}:DB${endR}`
        );
      }
    }
    if (rangesToClear.length > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { ranges: rangesToClear },
          _bypassSupabaseVirtualSheet: true,
        })
      );
    }
    await pushSupabaseClientToSheet(ctx.clientName);
  }

  // --- APPLY STEP G: Recompute native Master comparisons ---
  await computeAndPersistNativeMasterComparisons(ctx, {
    domains: ["crm", "invoices", "expenses"],
  }).catch((e) => {
    console.warn(`[cleanup] native Master comparison warning (${ctx.clientName}):`, e.message);
  });

  return { summary, applied: true };
}

async function inspectOrCleanAutoLogsAndAlerts({ supabase, targetClients, apply }) {
  // 1. Find fy_months_by_index error rows in pulse_automation_logs
  const [detLogs, sumLogs] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_automation_logs")
        .select("id, client_id, client_name, category, summary, details, created_at")
        .ilike("details", "%fy_months_by_index%")
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_automation_logs")
        .select("id, client_id, client_name, category, summary, details, created_at")
        .ilike("summary", "%fy_months_by_index%")
    ),
  ]);

  const seenLogIds = new Map();
  for (const r of [...detLogs, ...sumLogs]) {
    if (r?.id && !seenLogIds.has(r.id)) seenLogIds.set(r.id, r);
  }
  const allFyLogs = [...seenLogIds.values()];
  const logIdsToDelete = [];
  const logRowsToSanitize = [];

  for (const log of allFyLogs) {
    const det = String(log.details || "");
    const nonErrorLines = det
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.includes("fy_months_by_index") && !/^Error:\s*(CRM|Invoice|Expenses)\s*Sequence\s*-/i.test(l));
    if (nonErrorLines.length === 0) {
      logIdsToDelete.push(log.id);
    } else {
      const nextDetails = nonErrorLines.join("\n");
      const nextSummary = String(log.summary || "")
        .replace(/^Error:\s*Invoice\s*Sequence.*$/i, "Invoice Updates Applied")
        .replace(/^Error:\s*Expenses\s*Sequence.*$/i, "Expense Updates Applied")
        .replace(/^Error:\s*CRM\s*Sequence.*$/i, "CRM Updates Applied");
      logRowsToSanitize.push({
        id: log.id,
        summary: nextSummary || "Automation Updated",
        details: nextDetails,
      });
    }
  }

  // 2. Find stale cached/pending_automation rows in alert_memory (never touch ignored/accepted)
  const targetClientSet = new Set(targetClients.map((n) => n.toLowerCase()));
  const activeAlertMem = await fetchAllPagedRows(() =>
    supabase
      .from("alert_memory")
      .select("id, client_name, alert_type, alert_summary, status, data_snapshot")
      .in("status", ["cached", "pending_automation"])
  );

  const staleTypesForCleanedClients = new Set([
    "crmPipeAppDiscr",
    "crmConfAppDiscr",
    "crmPipeDashDiscr",
    "autolog_error",
    "uninvoiced_revenue",
    "unreceived_expenses",
    "uninvoiced_new_job",
    "crm_data_auto_corrected",
  ]);
  const alertMemIdsToResolve = [];
  for (const am of activeAlertMem) {
    const snapStr = typeof am.data_snapshot === "string" ? am.data_snapshot : JSON.stringify(am.data_snapshot || "");
    const mentionsFyErr =
      String(am.alert_summary || "").includes("fy_months_by_index") ||
      snapStr.includes("fy_months_by_index");
    const isTargetStale =
      targetClientSet.has(String(am.client_name || "").trim().toLowerCase()) &&
      (staleTypesForCleanedClients.has(am.alert_type) ||
        String(am.alert_type || "").toLowerCase().includes("crm") ||
        String(am.alert_type || "").toLowerCase().includes("autolog"));
    if (mentionsFyErr || isTargetStale) {
      alertMemIdsToResolve.push(am.id);
    }
  }

  const summary = {
    fyMonthsAutoLogMatches: allFyLogs.length,
    fyMonthsAutoLogsToDelete: logIdsToDelete.length,
    fyMonthsAutoLogsToSanitize: logRowsToSanitize.length,
    alertMemoryRowsToAutoResolve: alertMemIdsToResolve.length,
  };

  if (!apply) {
    return { summary, applied: false };
  }

  await deleteByIdsInChunks(supabase, "pulse_automation_logs", null, logIdsToDelete);
  for (const row of logRowsToSanitize) {
    const { error } = await supabase
      .from("pulse_automation_logs")
      .update({ summary: row.summary, details: row.details })
      .eq("id", row.id);
    if (error) throw new Error(`Failed sanitizing log ${row.id}: ${error.message}`);
  }
  const nowIso = new Date().toISOString();
  for (let i = 0; i < alertMemIdsToResolve.length; i += 200) {
    const chunk = alertMemIdsToResolve.slice(i, i + 200);
    const { error } = await supabase
      .from("alert_memory")
      .update({ status: "auto_resolved", last_rechecked: nowIso })
      .in("id", chunk);
    if (error) throw new Error(`Failed auto-resolving alert_memory chunk: ${error.message}`);
  }
  await invalidateAlertMemoryCache();

  return { summary, applied: true };
}

async function main() {
  const opts = parseCliArgs();
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  console.log(
    `\n${opts.dryRun ? "🧪 DRY-RUN PREVIEW (zero writes)" : "🛠️ APPLYING CLEANUP MUTATIONS"} — Targets: ${opts.targetClients.join(", ")}`
  );

  const clientResults = [];
  for (const clientName of opts.targetClients) {
    const res = await inspectOrCleanClient({
      supabase,
      clientName,
      apply: opts.apply,
    });
    clientResults.push(res.summary);
  }

  let autologResult = null;
  if (!opts.skipAutolog) {
    autologResult = (
      await inspectOrCleanAutoLogsAndAlerts({
        supabase,
        targetClients: opts.targetClients,
        apply: opts.apply,
      })
    ).summary;
  }

  let refreshSummary = null;
  if (opts.apply && !opts.skipRefresh) {
    if (redisClient?.isOpen) {
      await redisClient.del("triage_precomputed").catch(() => {});
    }
    refreshSummary = await runBackgroundTriageRefresh({
      forceAll: true,
      forceProactive: true,
      bypassCooldown: true,
    });
  }

  console.log("\n=== Per-Client Summary ===");
  console.log(JSON.stringify(clientResults, null, 2));
  if (autologResult) {
    console.log("\n=== Fleet AutoLog & AlertMemory Summary ===");
    console.log(JSON.stringify(autologResult, null, 2));
  }
  if (refreshSummary) {
    console.log("\n=== Triage Refresh Summary ===");
    console.log(JSON.stringify(refreshSummary, null, 2));
  }

  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error("❌ Cleanup script failed:", err);
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
  process.exit(1);
});
